#!/usr/bin/env node
/**
 * 向量森林工作台 · 数据看板每日 12:30 低频防风控同步脚本模板
 *
 * 设计红线（严格防风控）：
 * 1. 默认每日中午 12:30 触发后先随机等待 0~15 分钟（--jitter-minutes 15），避免整点卡秒机器特征。
 * 2. 抖音优先调用本机官方 `douyin-open-cli`（若凭证过期仅输出扫码续期提醒，绝不回退网页强爬）。
 * 3. 小红书 / 视频号 / B 站支持从本地导出的创作者后台表格目录（--export-dir）或 huangremote 小号公开快照文件（--public-json）读取，
 *    严禁任何脚本高频访问 www.xiaohongshu.com 消费者主站或自动刷帖。
 * 4. 所有数据推送至 `POST /api/workbench?analyticsPush=1`，由服务端按「账号 + 作品编号」增量合并，保留历史作品与深层指标。
 *
 * 用法示例：
 *   # 本地预览（不推送、不等待随机延迟）：
 *   node scripts/analytics-daily-sync.mjs --dry-run --no-jitter --export-dir ~/Downloads/creator-exports
 *
 *   # 正式定时任务（建议 crontab: 30 12 * * *）：
 *   WORKBENCH_ORIGIN="https://your-workbench.example.com" \
 *   WORKBENCH_ANALYTICS_KEY="your-secret-key" \
 *   node scripts/analytics-daily-sync.mjs --douyin-cli --export-dir ~/Downloads/creator-exports
 */

import { execFile } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { todayDate } from '../src/model.js'
import { mergeSnapshots, normalizeSnapshot, parseAnalyticsBuffer } from '../src/analytics-import.js'
import { collectCreatorAnalyticsViaEgoLite } from './analytics-egolite-collector.mjs'

const execFileAsync = promisify(execFile)

export function parseSyncArgs(argv = process.argv.slice(2)) {
  const options = {
    origin: process.env.WORKBENCH_ORIGIN?.trim() || 'http://127.0.0.1:4180',
    key: process.env.WORKBENCH_ANALYTICS_KEY?.trim() || process.env.WORKBENCH_IMPORT_KEY?.trim() || '',
    jitterMinutes: 15,
    noJitter: false,
    dryRun: false,
    douyinCli: false,
    egolite: false,
    egolitePlatforms: ['xhs', 'douyin', 'bilibili', 'channels'],
    douyinCount: 20,
    douyinAccountName: process.env.WORKBENCH_DOUYIN_NAME?.trim() || '',
    exportDir: '',
    publicJson: '',
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--no-jitter') options.noJitter = true
    else if (arg === '--douyin-cli') options.douyinCli = true
    else if (arg === '--egolite') options.egolite = true
    else if (arg === '--platforms' && argv[i + 1]) options.egolitePlatforms = argv[++i].split(',').map(s => s.trim()).filter(Boolean)
    else if (arg === '--jitter-minutes' && argv[i + 1]) options.jitterMinutes = Math.max(0, Number(argv[++i]) || 0)
    else if (arg === '--douyin-count' && argv[i + 1]) options.douyinCount = Math.min(30, Math.max(1, Number(argv[++i]) || 20))
    else if (arg === '--export-dir' && argv[i + 1]) options.exportDir = resolve(argv[++i])
    else if (arg === '--public-json' && argv[i + 1]) options.publicJson = resolve(argv[++i])
    else if (arg === '--origin' && argv[i + 1]) options.origin = argv[++i].trim().replace(/\/+$/, '')
  }
  return options
}

export const humanPause = (minMs = 4000, maxMs = 10000) =>
  new Promise(r => setTimeout(r, Math.round(minMs + Math.random() * Math.max(0, maxMs - minMs))))

async function readDouyinOpenCli({ count = 20, accountName = '' } = {}) {
  const home = process.env.HOME || ''
  const bin = process.env.DOUYIN_OPEN_CLI_BIN || (home ? join(home, '.local', 'bin', 'douyin-open-cli') : 'douyin-open-cli')
  let statusOut
  try {
    const { stdout } = await execFileAsync(bin, ['auth', 'status', '--output', 'json'], { timeout: 15000 })
    statusOut = JSON.parse(stdout)
  } catch (err) {
    return { skipped: true, reason: `未检测到可用的 douyin-open-cli 或状态查询失败：${err.message}` }
  }
  if (!statusOut?.data?.logged_in) {
    const reason = statusOut?.data?.reauthorization_reason || '未登录或授权已过期'
    return { skipped: true, reason: `抖音官方 CLI 当前需重新扫码授权（${reason}），已安全跳过，不触发任何网页抓取` }
  }

  const { stdout } = await execFileAsync(bin, ['video', 'list', '--count', String(count), '--output', 'json'], { timeout: 25000 })
  const parsed = await parseAnalyticsBuffer(Buffer.from(stdout, 'utf8'), {
    fileName: 'douyin-open-cli.json',
    defaultPlatform: 'douyin',
    defaultAccountName: accountName,
  })
  const today = todayDate()
  const snapshot = parsed.kind === 'backend' ? normalizeSnapshot({ ...parsed, date: today, end: today }) : parsed
  return { skipped: false, snapshot }
}

async function scanExportDirectory(dirPath) {
  const entries = await readdir(dirPath).catch(() => [])
  const supported = entries.filter(name => /\.(xlsx|csv|tsv|json)$/i.test(name) && !name.startsWith('~$'))
  let combined = normalizeSnapshot(null)
  const filesRead = []

  for (const name of supported.sort()) {
    const full = join(dirPath, name)
    const info = await stat(full).catch(() => null)
    if (!info?.isFile() || info.size === 0 || info.size > 15 * 1024 * 1024) continue
    const buf = await readFile(full)
    try {
      const parsed = await parseAnalyticsBuffer(buf, { fileName: name })
      if (parsed.kind === 'backend') {
        combined = mergeSnapshots(combined, parsed)
        filesRead.push({ name, ext: extname(name), accounts: parsed.accounts.length, contents: parsed.contents.length, daily: parsed.daily.length })
      }
    } catch (err) {
      console.warn(`[跳过文件] ${name}: ${err.message}`)
    }
  }
  return { snapshot: combined, filesRead }
}

export async function pushSnapshotToWorkbench(snapshot, { origin, key }) {
  if (!key) throw new Error('正式推送需要配置环境变量 WORKBENCH_ANALYTICS_KEY（或使用 --dry-run 本地预览）')
  const url = `${origin.replace(/\/+$/, '')}/api/workbench?analyticsPush=1`
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-workbench-analytics-key': key,
    },
    body: JSON.stringify({ snapshot, mode: 'merge' }),
  })
  const result = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new Error(result.error || `推送失败（HTTP ${response.status}）`)
  }
  return result
}

async function main() {
  const opts = parseSyncArgs()
  if (opts.help) {
    console.log([
      '用法: node scripts/analytics-daily-sync.mjs [选项]',
      '  --dry-run              仅本地预览解析与合并结果，不推送服务端、不等待随机延迟',
      '  --no-jitter            跳过 0~15 分钟随机防风控等待',
      '  --export-dir <目录>    扫描并合并本地后台导出的 .xlsx / .csv / .json 文件',
      '  --public-json <文件>   合并远程公开快照 JSON 文件',
      '  --douyin-cli           读取本机已授权的抖音官方 CLI 作品数据',
      '  --egolite              调用本机已登录 Ego Lite 低频只读同步创作者后台',
      '  --platforms <列表>     指定 Ego Lite 同步平台（默认 xhs,douyin,bilibili,channels）',
      '  --origin <地址>        工作台服务端地址（默认 http://127.0.0.1:4180）',
    ].join('\n'))
    return
  }
  if (!opts.noJitter && !opts.dryRun && opts.jitterMinutes > 0) {
    const waitMs = Math.round(Math.random() * opts.jitterMinutes * 60 * 1000)
    console.log(`[防风控随机延迟] 等待 ${Math.round(waitMs / 1000)} 秒后开始执行…`)
    await new Promise(r => setTimeout(r, waitMs))
  }

  let merged = normalizeSnapshot(null)
  const notes = []

  if (opts.douyinCli) {
    const dy = await readDouyinOpenCli({ count: opts.douyinCount, accountName: opts.douyinAccountName })
    if (dy.skipped) notes.push(dy.reason)
    else {
      merged = mergeSnapshots(merged, dy.snapshot)
      notes.push(`抖音官方 CLI：读取 ${dy.snapshot.contents.length} 条作品`)
    }
  }

  if (opts.egolite) {
    const egoRes = await collectCreatorAnalyticsViaEgoLite({ platforms: opts.egolitePlatforms })
    if (egoRes.snapshot.kind === 'backend') {
      merged = mergeSnapshots(merged, egoRes.snapshot)
    }
    for (const item of egoRes.report) {
      notes.push(`Ego Lite · ${item.message}`)
    }
  }

  if (opts.publicJson) {
    const buf = await readFile(opts.publicJson)
    const pub = await parseAnalyticsBuffer(buf, { fileName: opts.publicJson })
    merged = mergeSnapshots(merged, pub)
    notes.push(`远程小号公开快照：读取 ${pub.accounts.length} 个账号、${pub.contents.length} 条作品`)
  }

  if (opts.exportDir) {
    const scanned = await scanExportDirectory(opts.exportDir)
    merged = mergeSnapshots(merged, scanned.snapshot)
    notes.push(`本地后台导出目录：合并 ${scanned.filesRead.length} 个表格文件`)
  }

  for (const line of notes) console.log('•', line)

  if (merged.kind === 'empty') {
    console.log('本次未收集到新的有效平台数据，无需推送。')
    return
  }

  if (opts.dryRun) {
    console.log(`[本地预览 --dry-run] 准备就绪：${merged.accounts.length} 个账号、${merged.contents.length} 条作品、${merged.daily.length} 条逐日记录（截止日 ${merged.end}）`)
    return
  }

  const pushed = await pushSnapshotToWorkbench(merged, { origin: opts.origin, key: opts.key })
  console.log(`[推送完成] 服务端现存：${pushed.stats.accounts} 个账号、${pushed.stats.contents} 条作品、${pushed.stats.daily} 条逐日记录`)
}

const isDirectCliRun = (() => {
  if (!process.argv[1]) return false
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
      || import.meta.url === pathToFileURL(resolve(process.argv[1])).href
  } catch {
    return import.meta.url === pathToFileURL(resolve(process.argv[1])).href
  }
})()

if (isDirectCliRun) {
  main().catch(err => {
    console.error('[同步中止]', err.message)
    process.exitCode = 1
  })
}
