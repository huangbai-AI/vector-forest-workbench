// Run on macOS from the repo root with node --test tests/browser/ops-weekly-space-ui.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { build } from 'vite'

const run = promisify(execFile)

async function writeSized(path, bytes) {
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, Buffer.alloc(bytes, 0x62))
}

test('WebKit 全栈验证：空间与飞书清理巡检（36px 工具栏对齐、4->2x2->1 指标卡、详情三页签、弹窗保存清理、深浅色与 320-1440 零溢出）', { skip: process.platform !== 'darwin' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workbench-space-ui-'))
  const fakeHome = join(dir, 'fake-home')
  const feishuFixture = join(dir, 'feishu-ui.json')

  process.env.WORKBENCH_DATA = join(dir, 'data')
  process.env.VF_SPACE_SCAN_ROOT = fakeHome
  process.env.VF_FEISHU_INSPECT_FIXTURE = feishuFixture
  process.env.VF_DISABLE_SPACE_SCHEDULER = '1'
  process.env.VF_FAKE_JIANYING_RUNNING = '0'
  process.env.VF_AUTOMATION_API_KEY = 'vf-space-ui-secret'
  process.env.VF_DISABLE_ASYNC_ENRICH = '1'
  process.env.WORKBENCH_DISABLE_BUILTIN_SKILLS = '1'
  process.env.WORKBENCH_SKIP_AI_CLI = '1'

  let server
  t.after(async () => {
    delete process.env.VF_SPACE_SCAN_ROOT
    delete process.env.VF_FEISHU_INSPECT_FIXTURE
    delete process.env.VF_DISABLE_SPACE_SCHEDULER
    delete process.env.VF_FAKE_JIANYING_RUNNING
    delete process.env.VF_AUTOMATION_API_KEY
    delete process.env.VF_DISABLE_ASYNC_ENRICH
    delete process.env.WORKBENCH_DISABLE_BUILTIN_SKILLS
    delete process.env.WORKBENCH_SKIP_AI_CLI
    if (server) {
      server.closeAllConnections?.()
      await new Promise(resolve => server.close(resolve))
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})
  })

  await writeSized(join(fakeHome, 'Movies', 'JianyingPro', 'User Data', 'Cache', 'thumb.bin'), 2 * 1024 * 1024)
  await writeSized(join(fakeHome, 'Movies', 'JianyingPro', 'User Data', 'Projects', 'draft01', 'draft_content.json'), 4 * 1024 * 1024)
  await writeSized(join(fakeHome, 'Library', 'Caches', 'Homebrew', 'archive.tar.gz'), 1024 * 1024)
  await writeSized(join(fakeHome, 'Downloads', '客户采访原片_超长路径名称用于测试窄屏折行表现_4K60fps.mov'), 15 * 1024 * 1024)

  await writeFile(feishuFixture, JSON.stringify({
    authStatus: 'ok',
    statusMessage: '已只读盘点飞书账号「黄白」实时空间配额与候选瘦身清单',
    accountName: '黄白',
    openId: 'ou_ui_huangbai',
    tenantQuota: {
      isExceeded: false,
      statusLabel: '组织总配额正常（未超限）',
      note: '组织总量与个人用量分开统计，绝不把个人用量当作组织总用量',
    },
    userQuota: {
      usedBytes: 9800000000,
      limitBytes: null,
      unlimited: true,
      usedPercent: null,
      quotaType: 1,
    },
    bizBreakdown: [
      { key: 'ccm', label: '云文档', usedBytes: 9100000000, unlimited: true, readOnly: false, note: '可按归档或原生副本瘦身' },
      { key: 'im', label: '聊天文件', usedBytes: 200000000, unlimited: true, readOnly: true, note: '按规范不自动清理聊天文件' },
      { key: 'vc', label: '视频会议', usedBytes: 500000000, unlimited: true, readOnly: true, note: '按规范不自动清理会议文件' },
    ],
    candidates: [
      {
        token: 'filcnUiDemo01',
        title: '2026双十一宣传片多机位工程汇总包_超长标题测试折行.zip',
        location: '我的云空间 / 历史商单素材库',
        url: 'https://hcnbsg6ttb3t.feishu.cn/file/filcnUiDemo01',
        docType: 'file (zip)',
        sizeBytes: 1288490188,
        sizeNote: '',
        suggestedMode: '离线归档后核验原件',
        backupStatus: '待选定本地备份盘并校验 SHA-256',
        blocker: '只读盘点候选，需下载原始文件校验 SHA-256 并核查引用后再人工处理',
      },
    ],
  }), 'utf8')

  const { api } = await import('../../server.mjs')
  const runner = join(dir, 'runner')
  const runnerSrc = join(dir, 'WebKitRunner.m')
  const webkitSrc = (await readFile('tests/browser/WebKit.m', 'utf8')).replace(
    '[window orderBack:nil];',
    'window.alphaValue = 0.01; window.ignoresMouseEvents = YES; [window orderFront:nil];',
  )
  await writeFile(runnerSrc, webkitSrc, 'utf8')
  const toolsSDK = '/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk'
  const sdk = process.env.SDKROOT || (existsSync(toolsSDK) ? toolsSDK : (await run('xcrun', ['--show-sdk-path'])).stdout.trim())
  await run('clang', ['-isysroot', sdk, '-fobjc-arc', '-framework', 'Cocoa', '-framework', 'WebKit', runnerSrc, '-o', runner])

  const { output } = await build({ logLevel: 'error', publicDir: false, build: { write: false } })
  const files = new Map(output.map(file => [file.fileName, file]))

  let testSessionCookie = ''
  server = createServer((req, res) => {
    if (testSessionCookie && !req.headers.cookie) {
      req.headers.cookie = testSessionCookie
    }
    if (req.url?.startsWith('/api/')) return api(req, res)
    const { pathname } = new URL(req.url, 'http://localhost')
    const key = pathname === '/' ? 'index.html' : pathname.slice(1)
    const file = files.get(key) || (!pathname.includes('.') ? files.get('index.html') : null)
    if (!file) { res.writeHead(404).end(); return }
    res.setHeader('Content-Type', pathname.endsWith('.js') ? 'application/javascript' :
      pathname.endsWith('.css') ? 'text/css' : 'text/html; charset=utf-8')
    res.end(file.code ?? file.source)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`

  const regRes = await fetch(base + '/api/workbench', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'account.register',
      input: { name: '黄白', email: 'space-ui@example.com', password: 'password123' },
    }),
  })
  testSessionCookie = (regRes.headers.get('set-cookie') || '').split(';')[0]

  // 1. 桌面端全流程交互验证：立即体检 -> 36px 工具栏高度 -> 三页签切换 -> 巡检设置保存 -> 安全缓存确认清理
  const flowScriptFile = join(dir, 'verify-flow.js')
  await writeFile(flowScriptFile, `
    const issues = []
    const frame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
    const until = async (fn, label, timeout = 12000) => {
      const start = Date.now()
      while (Date.now() - start < timeout) {
        const val = fn()
        if (val) return val
        await new Promise(r => setTimeout(r, 40))
      }
      issues.push('timeout: ' + label)
      return null
    }
    const findBtn = (root, text) => Array.from((root || document).querySelectorAll('button')).find(b => b.textContent.includes(text))

    const card = await until(() => document.querySelector('.ops-space-card'), '空间与飞书清理巡检卡片渲染')
    if (card) {
      // BLK-SPACE-02 回归：校验卡片四周内边距与状态圆点不贴边
      const cs = getComputedStyle(card)
      const padLeft = parseFloat(cs.paddingLeft) || 0
      const padRight = parseFloat(cs.paddingRight) || 0
      const padTop = parseFloat(cs.paddingTop) || 0
      if (padLeft < 14 || padRight < 14 || padTop < 12) {
        issues.push('卡片内边距不足: ' + cs.padding)
      }
      const dot = card.querySelector('.ops-lamp-dot')
      if (dot) {
        const cardRect = card.getBoundingClientRect()
        const dotRect = dot.getBoundingClientRect()
        if (dotRect.left - cardRect.left < 12 || dotRect.top - cardRect.top < 10) {
          issues.push('状态灯点贴近卡片边线: leftOffset=' + (dotRect.left - cardRect.left))
        }
      }
      if (!card.textContent.includes('每周日 22:00')) {
        issues.push('默认计划文案未显示每周日 22:00: ' + card.textContent)
      }
      const inspectBtn = findBtn(card, '立即体检')
      if (!inspectBtn) {
        issues.push('缺少立即体检主按钮')
      } else {
        inspectBtn.click()
        await until(() => card.querySelectorAll('.ops-space-metric').length === 4, '体检完成后渲染 4 张指标卡')
      }

      // 校验工具栏三颗按钮高度统一为 36px（--vf-control），且只有 1 个实色主按钮
      const toolbarBtns = Array.from(card.querySelectorAll('.ops-space-toolbar button'))
      if (toolbarBtns.length !== 3) {
        issues.push('期望工具栏有 3 个按钮（巡检设置 / 清理安全缓存 / 立即体检），实际 ' + toolbarBtns.length)
      }
      const primaryBtns = toolbarBtns.filter(b => b.dataset.variant === 'default')
      if (primaryBtns.length !== 1) {
        issues.push('同一任务区实色主按钮数量必须为 1，实际 ' + primaryBtns.length)
      }
      for (const b of toolbarBtns) {
        const h = Math.round(b.getBoundingClientRect().height)
        if (h !== 36) {
          issues.push('工具栏按钮高度未对齐 36px (' + b.textContent.trim() + '): ' + h)
        }
      }

      // 校验三页签（电脑缓存与大文件 / 飞书瘦身清单（只读） / 巡检记录）
      const feishuTab = Array.from(card.querySelectorAll('[role="tab"]')).find(t => t.textContent.includes('飞书瘦身清单'))
      if (!feishuTab) {
        issues.push('未找到飞书瘦身清单页签')
      } else {
        feishuTab.click()
        await frame()
        if (!card.textContent.includes('组织配额状态') || !card.textContent.includes('2026双十一宣传片多机位工程汇总包')) {
          issues.push('飞书瘦身清单页签未展示组织配额或候选文件')
        }
      }

      const histTab = Array.from(card.querySelectorAll('[role="tab"]')).find(t => t.textContent.includes('巡检记录'))
      if (histTab) {
        histTab.click()
        await frame()
        if (!card.textContent.includes('手动体检')) {
          issues.push('巡检记录页签未显示手动体检历史')
        }
      }

      // 打开「巡检设置」弹窗并修改时间保存，校验关闭后焦点回到触发按钮
      const setBtn = findBtn(card, '巡检设置')
      setBtn.focus()
      setBtn.click()
      const setModal = await until(() => document.querySelector('.vf-modal'), '打开巡检设置弹窗')
      if (setModal) {
        const saveBtn = findBtn(setModal, '保存设置')
        saveBtn.click()
        await until(() => !document.querySelector('.vf-modal'), '保存后关闭巡检设置弹窗')
        await frame()
        if (document.activeElement !== setBtn) {
          issues.push('关闭巡检设置弹窗后焦点未恢复至触发按钮')
        }
      }

      // 打开「清理安全缓存」确认弹窗并执行清理
      const cleanBtn = findBtn(card, '清理安全缓存')
      if (!cleanBtn || cleanBtn.disabled) {
        issues.push('存在 3MB 白名单缓存时清理安全缓存按钮不应禁用')
      } else {
        cleanBtn.click()
        const cleanModal = await until(() => document.querySelector('.vf-modal'), '打开确认清理弹窗')
        if (cleanModal) {
          if (!cleanModal.textContent.includes('严格保护不触碰的范围')) {
            issues.push('清理确认弹窗缺少保护范围提示')
          }
          const confirmBtn = findBtn(cleanModal, '确认清理')
          confirmBtn.click()
          await until(() => !document.querySelector('.vf-modal'), '清理完成后关闭弹窗')
          await until(() => findBtn(card, '安全缓存已净')?.disabled === true, '清理完成后可清理缓存归零')
        }
      }
    }
    window.navigationIssues = issues
  `, 'utf8')

  const flowRes = await run(runner, [base + '/#monitor', flowScriptFile, '1280'])
  assert.deepEqual(JSON.parse(flowRes.stdout), [], `Flow issues: ${flowRes.stdout}`)

  // 2. 多视口（320 / 360 / 390 / 768 / 1024 / 1440）及深浅色切换零溢出 + 4->2x2->1 列数断言
  const respScriptFile = join(dir, 'verify-responsive.js')
  await writeFile(respScriptFile, `
    const issues = []
    const frame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
    const until = async (fn, label, timeout = 8000) => {
      const start = Date.now()
      while (Date.now() - start < timeout) {
        const val = fn()
        if (val) return val
        await new Promise(r => setTimeout(r, 35))
      }
      issues.push('timeout: ' + label)
      return null
    }

    const card = await until(() => document.querySelector('.ops-space-card'), '空间巡检卡片加载')
    if (card) {
      const foldBtn = card.querySelector('.ops-space-fold-btn')
      if (foldBtn && foldBtn.getAttribute('aria-expanded') !== 'true') {
        foldBtn.click()
        await frame()
      }
      // 校验指标卡列数：>960 为 4 列，561~960 为 2 列（2x2），<=560 为 1 列，严禁出现 3+1
      const metrics = Array.from(card.querySelectorAll('.ops-space-metric'))
      if (metrics.length === 4) {
        const tops = new Set(metrics.map(m => Math.round(m.getBoundingClientRect().top)))
        const w = window.innerWidth
        // 注意左侧侧栏在桌面展开时内容区仍对应 @media (max-width) 视口断点
        if (w > 960 && tops.size !== 1) {
          issues.push('width ' + w + ' 期望 4 张指标卡单行 4 列，实际行数 ' + tops.size)
        } else if (w > 560 && w <= 960 && tops.size !== 2) {
          issues.push('width ' + w + ' 期望 4 张指标卡 2x2 双行，实际行数 ' + tops.size)
        } else if (w <= 560 && tops.size !== 4) {
          issues.push('width ' + w + ' 期望 4 张指标卡单列 4 行，实际行数 ' + tops.size)
        }
      }

      for (const theme of ['light', 'dark']) {
        document.documentElement.dataset.vfTheme = theme
        document.documentElement.classList.toggle('dark', theme === 'dark')
        await frame()
        if (document.documentElement.scrollWidth > window.innerWidth + 1) {
          issues.push(theme + ' 主题下整页横向溢出 @' + window.innerWidth + ': ' + document.documentElement.scrollWidth)
        }
        if (card.scrollWidth > card.clientWidth + 1.5) {
          issues.push(theme + ' 主题下巡检卡片内部溢出 @' + window.innerWidth + ': ' + card.scrollWidth + ' > ' + card.clientWidth)
        }
        const feishuTab = Array.from(card.querySelectorAll('[role="tab"]')).find(t => t.textContent.includes('飞书瘦身清单'))
        if (feishuTab) {
          feishuTab.click()
          await frame()
          if (card.scrollWidth > card.clientWidth + 1.5) {
            issues.push(theme + ' 主题飞书瘦身清单溢出 @' + window.innerWidth + ': ' + card.scrollWidth + ' > ' + card.clientWidth)
          }
        }
      }
    }
    window.navigationIssues = issues
  `, 'utf8')

  for (const width of ['320', '360', '390', '768', '1024', '1440']) {
    const res = await run(runner, [base + '/#monitor', respScriptFile, width])
    assert.deepEqual(JSON.parse(res.stdout), [], `Responsive/dark issues at ${width}px: ${res.stdout}`)
  }
})
