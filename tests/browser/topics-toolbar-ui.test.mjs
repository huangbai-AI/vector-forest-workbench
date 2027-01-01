// Run on macOS from the repo root with node --test tests/browser/topics-toolbar-ui.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { build } from 'vite'

const run = promisify(execFile)
const user = { id: 'u1', name: '黄白', username: 'hb@example.org', role: 'admin', isSuperAdmin: true }
const memberUser = { id: 'u2', name: '林溪', username: 'member@example.org', role: 'member', isSuperAdmin: false }
const now = new Date().toISOString()
const items = [
  {
    id: '1', url: 'https://x.com/FredrikGateh/status/1', createdAt: now, category: '参考',
    title: '海外刷流高赞案例 Seedance 实测', owner: user, sourcePlatform: 'x', sourceAuthor: 'FredrikGateh',
    sourceType: 'overseas_feed', sourceChannel: 'overseas_feed', sourceBookmarked: true, likes: 1000,
    weeklyKeywords: ['刷流推荐'], typeTags: ['AIGC教程'], comments: [],
    recommendations: [{ author: '系统', text: '每周高赞自动收录', sourceType: 'overseas_feed' }],
  },
  {
    id: '2', url: 'http://xhslink.com/a/ShortBridge02', sourcePostId: 'xiaohongshu:67a000000000000000000398', createdAt: now, category: '参考',
    title: '设计教程短链参考', owner: user, sourcePlatform: 'xiaohongshu',
    sourceType: 'weekly_hot', sourceChannel: 'weekly_hot', likes: 5200,
    typeTags: ['设计教程'], comments: [],
    recommendations: [{ author: '系统', text: '每周高赞自动收录', sourceType: 'weekly_hot' }],
  },
  {
    id: '4', url: 'https://v.douyin.com/iYShortBridge01/', sourcePostId: 'douyin:8300000000000000399', createdAt: now, category: '参考',
    title: '抖音短链已入库参考', owner: user, sourcePlatform: 'douyin',
    sourceType: 'weekly_hot', sourceChannel: 'weekly_hot', likes: 4600,
    typeTags: ['VibeCoding教程'], comments: [],
    recommendations: [{ author: '系统', text: '每周高赞自动收录', sourceType: 'weekly_hot' }],
  },
  {
    id: '3', url: 'https://www.bilibili.com/video/BV1', createdAt: now, category: '选题',
    title: '正式选题案例', description: '完整测试选题描述内容', owner: user, sourcePlatform: 'bilibili',
    likes: 12000, typeTags: ['AI办公教程'], comments: [], recommendations: [],
  },
]

let serveAsMember = false

function serve(req, res, files) {
  const { pathname, searchParams } = new URL(req.url, 'http://localhost')
  const activeUser = serveAsMember ? memberUser : user
  res.setHeader('Cache-Control', 'no-store')
  if (pathname !== '/api/workbench') {
    const file = files.get(pathname === '/' ? 'index.html' : pathname.slice(1))
    if (!file) { res.writeHead(404).end(); return }
    res.setHeader('Content-Type', pathname.endsWith('.js') ? 'application/javascript'
      : pathname.endsWith('.css') ? 'text/css' : 'text/html; charset=utf-8')
    return res.end(file.code ?? file.source)
  }
  res.setHeader('Content-Type', 'application/json')
  if (req.method === 'POST') {
    let rawBody = ''
    req.on('data', chunk => { rawBody += chunk })
    req.on('end', () => {
      let parsed = {}
      try { parsed = JSON.parse(rawBody || '{}') } catch {}
      if (parsed.action === 'ops.enqueueTask' && parsed.input?.overseas?.skipThemeFilter === true) {
        res.writeHead(500)
        res.end(JSON.stringify({ error: '模拟节点队列繁忙' }))
        return
      }
      res.end(JSON.stringify({ ok: true, task: { id: 'qtask-web-yt-1', kind: 'youtube_favorites' } }))
    })
    return
  }
  if (searchParams.has('account')) return res.end(JSON.stringify({ user: activeUser, policy: {} }))
  if (searchParams.has('topics')) return res.end(JSON.stringify({ items, revision: 1 }))
  if (searchParams.has('opsMonitor')) return res.end(JSON.stringify({ unresolvedErrorCount: 0, hasUnresolvedError: false, platforms: [], jobs: [], runs: [] }))
  if (searchParams.size) return res.end('{"items":[]}')
  res.end(JSON.stringify({ currentAccount: activeUser, members: [user, memberUser], projects: [], stages: [], revision: 1 }))
}

const browserScript = `
const sleep = ms => new Promise(r => setTimeout(r, ms))
const issues = []
while (!document.querySelector('.topic-toolbar')) await sleep(25)
await sleep(40)
const refTab = Array.from(document.querySelectorAll('.topic-library-tabs [role=tab]')).find(b => b.textContent.includes('参考库'))
refTab?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
await sleep(60)

// 1. 校验冗余筛选器与旧拆散按钮已彻底移除
for (const obsolete of [
  '.topic-weekly-filter-btn',
  '.topic-sync-filter-btn',
  '.favorite-sync-gear',
  'select[aria-label="拆解状态筛选"]',
  'select[aria-label="最低点赞筛选"]',
]) {
  if (document.querySelector(obsolete)) issues.push('obsolete control still rendered: ' + obsolete)
}
if (document.querySelector('.topic-collect-foot')) {
  issues.push('idle collector card should not render extra footer row')
}

// 2. 校验切库、添加内容、读取收藏夹、抓取规则在顶栏同排，录入表单默认收起
const quickAdd = document.querySelector('.topic-library-head')
const addBtn = quickAdd?.querySelector('button[aria-controls="topic-entry"]')
if (!addBtn || addBtn.getAttribute('aria-expanded') !== 'false' || document.querySelector('.topic-url-field')?.getBoundingClientRect().height) {
  issues.push('expected collapsed entry form')
}
const ruleIconLink = quickAdd?.querySelector('a.topic-ops-rule-link[href="#monitor"]')
const favBtn = quickAdd?.querySelector('.favorite-sync-btn')
if (!ruleIconLink) issues.push('missing rule icon button in .topic-library-head')
if (!favBtn) issues.push('missing favorite-sync-btn in .topic-library-head')
if (window.innerWidth >= 1024 && ruleIconLink && favBtn) {
  const addR = addBtn.getBoundingClientRect()
  const favR = favBtn.getBoundingClientRect()
  const ruleR = ruleIconLink.getBoundingClientRect()
  if (Math.abs(addR.top - favR.top) > 1 || Math.abs(addR.top - ruleR.top) > 1) {
    issues.push('desktop quick-add controls not on same row')
  }
}

// 3. 校验网页端模式（无 vfFavoriteReader 桥接）与桌面桥接模式弹窗文案、无效开关隐藏、成功/失败提示样式与防重复渲染
delete window.vfFavoriteReader
favBtn?.click()
await sleep(60)
let webModal = document.querySelector('.vf-modal[role="dialog"]')
if (!webModal) {
  issues.push('web mode clicking favorite-sync-btn did not open modal')
} else {
  const webText = webModal.innerText || ''
  if (webText.includes('读取本机 Ego Lite')) {
    issues.push('web modal description should not hardcode 读取本机 Ego Lite')
  }
  if (webText.includes('清空本机已跳过记录')) {
    issues.push('web modal should hide non-functional clearCache checkbox')
  }
  const ytRadio = webModal.querySelector('[role="radio"][aria-checked="true"]')
  if (!ytRadio?.textContent.includes('YouTube') || webModal.querySelectorAll('[role="radio"]:disabled').length !== 2) {
    issues.push('web must default to YouTube with desktop-only choices disabled')
  }
  const ytModalText = webModal.innerText || ''
  if (ytModalText.includes('近 3 个月') || ytModalText.includes('小红书图文')) {
    issues.push('YouTube scope skipThemeFilter label has mismatched 3-month/XHS copy: ' + ytModalText)
  }
  if (ytModalText.includes('点击右下角「同步到参考库」')) {
    issues.push('YouTube scope alert redundantly repeats primary button text')
  }
  // 3a. 关闭主题筛选 触发模拟派发失败：仅在弹窗内展示 error Alert，弹窗背后不重复渲染 .favorite-report
  const skipCheck = webModal.querySelector('.vf-checkbox')
  skipCheck?.click()
  await sleep(30)
  const dispatchBtn = Array.from(webModal.querySelectorAll('button')).find(b => b.textContent.includes('同步到参考库'))
  dispatchBtn?.click()
  for (let i = 0; i < 80 && !webModal.querySelector('.vf-alert[data-tone="error"]'); i++) await sleep(25)
  if (!webModal.querySelector('.vf-alert[data-tone="error"]')) {
    issues.push('dispatch error should render Alert[data-tone=error] inside modal')
  }
  if (document.querySelector('.favorite-report')) {
    issues.push('dispatch error should not duplicate in background .favorite-report while modal is open')
  }
  // 3b. 恢复主题筛选 触发成功派发：弹窗自动关闭、主界面出现 .favorite-report；重开弹窗不出现红字 .form-error 且不内外重复渲染
  skipCheck?.click()
  await sleep(30)
  dispatchBtn?.click()
  for (let i = 0; i < 80 && !document.querySelector('.favorite-report'); i++) await sleep(25)
  if (document.querySelector('.vf-modal[role="dialog"]')) {
    issues.push('modal should close after successful YouTube remote dispatch')
  }
  if (!document.querySelector('.favorite-report')?.innerText.includes('已派发 Mac mini')) {
    issues.push('main page should show YouTube dispatch report banner after modal closes')
  }
  favBtn?.click()
  await sleep(60)
  webModal = document.querySelector('.vf-modal[role="dialog"]')
  if (webModal?.querySelector('.form-error') || webModal?.querySelector('.vf-alert[data-tone="error"]')) {
    issues.push('reopening modal after successful dispatch must not render error/red text')
  }
  if (document.querySelector('.favorite-report')) {
    issues.push('background .favorite-report must not duplicate while modal is open')
  }
  Array.from(webModal?.querySelectorAll('button') || []).find(b => b.textContent.trim() === '取消')?.click()
  await sleep(50)
  document.querySelector('.favorite-report button[aria-label="关闭同步结果"]')?.click()
  await sleep(30)
}

// 3c. 桌面桥接模式（window.vfFavoriteReader）：显示「清空本机已跳过记录」复选框，启动同步出现 .favorite-report 时规则图标仍稳居原行
let postedBridgePayload = null
window.vfFavoriteReader = { postMessage(msg) { postedBridgePayload = msg } }
favBtn?.click()
await sleep(60)
const favModal = document.querySelector('.vf-modal[role="dialog"]')
if (!favModal || !favModal.innerText.includes('同步收藏夹') || !favModal.innerText.includes('同步平台')) {
  issues.push('clicking favorite-sync-btn did not open settings modal')
}
if (!favModal?.innerText.includes('清空本机已跳过记录')) {
  issues.push('desktop bridge modal should render clearCache checkbox')
}
const ruleTopBeforeSync = ruleIconLink?.getBoundingClientRect().top
const startSyncBtn = Array.from(favModal?.querySelectorAll('button') || []).find(b => b.textContent.includes('同步到参考库'))
startSyncBtn?.click()
await sleep(60)
if (!postedBridgePayload?.known?.includes('douyin:8300000000000000399') || !postedBridgePayload?.known?.includes('xiaohongshu:67a000000000000000000398')) {
  issues.push('bridge known payload missed short-link items with sourcePostId: ' + JSON.stringify(postedBridgePayload?.known))
}
if (!postedBridgePayload?.repair?.includes('xiaohongshu:67a000000000000000000398')) {
  issues.push('bridge repair payload missed short-link xiaohongshu item without xsec_token: ' + JSON.stringify(postedBridgePayload?.repair))
}
const reportBanner = document.querySelector('.favorite-report')
if (!reportBanner) {
  issues.push('starting sync did not render .favorite-report')
} else if (ruleIconLink) {
  const favTopDuring = favBtn.getBoundingClientRect().top
  const ruleTopDuring = ruleIconLink.getBoundingClientRect().top
  const repTop = reportBanner.getBoundingClientRect().top
  if (Math.abs(favTopDuring - ruleTopDuring) > 1 || Math.abs(ruleTopBeforeSync - ruleTopDuring) > 1 || repTop <= ruleTopDuring) {
    issues.push('ruleIconLink pushed below favorite-report: fav=' + favTopDuring + ' rule=' + ruleTopDuring + ' rep=' + repTop)
  }
}
window.__vfFavorites?.(btoa(JSON.stringify({ done: true, stopped: true })))
await sleep(40)
document.querySelector('.favorite-report button[aria-label="关闭同步结果"]')?.click()
await sleep(30)
delete window.vfFavoriteReader

// 4. 展开收录区后校验全部下拉框均包裹在标准 .vf-select 内，且右侧箭头留出标准边距
addBtn?.click()
await sleep(40)
if (!document.querySelector('.topic-url-field input')?.getBoundingClientRect().height) issues.push('missing expanded entry form')
document.querySelector('.topic-primary-filters > button[aria-expanded="false"]')?.click()
await sleep(40)
for (const sel of document.querySelectorAll('.topic-workspace select')) {
  const wrap = sel.closest('.vf-select')
  if (!wrap) {
    issues.push('raw select without .vf-select: ' + (sel.getAttribute('aria-label') || sel.className))
    continue
  }
  const wr = wrap.getBoundingClientRect()
  if (!wr.width || !wr.height) continue
  const arrow = wrap.querySelector(':scope > svg')
  if (!arrow) {
    issues.push('missing chevron svg in .vf-select: ' + sel.getAttribute('aria-label'))
    continue
  }
  const ar = arrow.getBoundingClientRect()
  const rightGap = Math.round(wr.right - ar.right)
  if (rightGap < 7 || rightGap > 12) {
    issues.push('unexpected arrow right gap ' + rightGap + 'px on ' + sel.getAttribute('aria-label'))
  }
  const displayEl = wrap.querySelector('.vf-input') || sel
  const padRight = parseFloat(getComputedStyle(displayEl).paddingRight)
  if (padRight < 28) {
    issues.push('insufficient padding-right ' + padRight + 'px on ' + sel.getAttribute('aria-label'))
  }
}

// 5. 校验精简后的 3 个下拉框 + 搜索框高度一致、<=860px 字号一致、桌面端单行对齐、手机端通栏搜索+双列网格且无横向溢出
const toolbar = document.querySelector('.topic-primary-filters')
if (!document.querySelector('.topic-result-bar select[aria-label="排序方式"]')) issues.push('missing sort beside result count')
if (!document.querySelector('.topic-more-filters select[aria-label="平台筛选"]')) issues.push('missing advanced platform filter')
const tr = toolbar.getBoundingClientRect()
const searchBox = toolbar.querySelector('.topic-search')
const selects = Array.from(toolbar.querySelectorAll(':scope > .vf-select'))
if (selects.length !== 3) {
  issues.push('expected 3 selects in reference toolbar, got ' + selects.length)
}
if (window.innerWidth <= 860) {
  const memberFont = getComputedStyle(toolbar.querySelector('.topic-member-display')).fontSize
  const selectFont = getComputedStyle(selects[0].querySelector('select')).fontSize
  if (memberFont !== selectFont) {
    issues.push('member font ' + memberFont + ' != select font ' + selectFont + ' at ' + window.innerWidth)
  }
}
const sr = searchBox.getBoundingClientRect()
const heights = [sr, ...selects.map(s => s.getBoundingClientRect())].map(r => Math.round(r.height))
if (new Set(heights).size > 1) {
  issues.push('inconsistent toolbar control heights: ' + heights.join(','))
}
if (window.innerWidth >= 1200) {
  const tops = [sr, ...selects.map(s => s.getBoundingClientRect())].map(r => Math.round(r.top))
  if (new Set(tops).size > 1) {
    issues.push('desktop 3 filters and search should sit on one single row, got tops: ' + tops.join(','))
  }
}
if (window.innerWidth <= 430 && Math.abs(sr.width - tr.width) > 2) {
  issues.push('mobile search should span full toolbar width: ' + sr.width + ' vs ' + tr.width)
}
for (const el of [searchBox, ...selects]) {
  const r = el.getBoundingClientRect()
  if (Math.round(r.right - tr.right) > 1 || Math.round(tr.left - r.left) > 1) {
    issues.push('control overflows toolbar at width ' + window.innerWidth)
  }
}

// 6. 打开并关闭详情弹窗验证无未捕获异常
let runtimeErr = ''
const onErr = e => { runtimeErr = String(e.error || e.message || 'error') }
window.addEventListener('error', onErr)
document.querySelector('.topic-row')?.click()
await sleep(50)
document.querySelector('.topic-detail .dialog-close')?.click()
await sleep(40)
window.removeEventListener('error', onErr)
if (runtimeErr) issues.push('detail dialog close error: ' + runtimeErr)

if (document.documentElement.scrollWidth > window.innerWidth + 1) {
  issues.push('document horizontal overflow at width ' + window.innerWidth)
}
window.navigationIssues = issues
`

test('WebKit 多宽度校验：精简筛选栏单行自适应、顶栏单行整合自动抓取图标、收藏夹弹窗化不乱跳外部应用', { skip: process.platform !== 'darwin' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workbench-topics-toolbar-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const runner = join(dir, 'runner')
  const scriptPath = join(dir, 'check.js')
  await writeFile(scriptPath, browserScript)
  const toolsSDK = '/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk'
  const sdk = process.env.SDKROOT || (existsSync(toolsSDK) ? toolsSDK : (await run('xcrun', ['--show-sdk-path'])).stdout.trim())
  await run('clang', ['-isysroot', sdk, '-fobjc-arc', '-framework', 'Cocoa', '-framework', 'WebKit', 'tests/browser/WebKit.m', '-o', runner])
  const { output } = await build({ logLevel: 'error', publicDir: false, build: { write: false } })
  const files = new Map(output.map(file => [file.fileName, file]))
  const server = createServer((req, res) => serve(req, res, files))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())

  for (const width of [1440, 1024, 780, 390, 320]) {
    const url = 'http://127.0.0.1:' + server.address().port + '/#topics'
    const { stdout } = await run(runner, [url, scriptPath, String(width)])
    assert.deepEqual(JSON.parse(stdout), [], 'width ' + width + ': ' + stdout)
  }

  // 普通团队成员（无 monitor 权限，有 topics 权限）在网页端直接点击「同步到参考库」正常可用
  serveAsMember = true
  const memberScriptPath = join(dir, 'check-member.js')
  await writeFile(memberScriptPath, `
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const issues = []
    while (!document.querySelector('.topic-toolbar')) await sleep(25)
    await sleep(40)
    if (document.querySelector('a.topic-ops-rule-link[href="#monitor"]')) {
      issues.push('non-admin member should not see ops monitor rule link')
    }
    document.querySelector('.favorite-sync-btn')?.click()
    await sleep(60)
    let modal = document.querySelector('.vf-modal[role="dialog"]')
    const dispatchBtn = Array.from(modal?.querySelectorAll('button') || []).find(b => b.textContent.includes('同步到参考库'))
    if (!dispatchBtn || dispatchBtn.disabled) {
      issues.push('member with topics access should have enabled 同步到参考库 button')
    }
    dispatchBtn?.click()
    for (let i = 0; i < 80 && !document.querySelector('.favorite-report'); i++) await sleep(25)
    if (document.querySelector('.vf-modal[role="dialog"]')) {
      issues.push('member YouTube dispatch should close modal on 200')
    }
    if (!document.querySelector('.favorite-report')?.innerText.includes('已派发 Mac mini')) {
      issues.push('member YouTube dispatch should show confirmation banner')
    }
    window.navigationIssues = issues
  `)
  const memberUrl = 'http://127.0.0.1:' + server.address().port + '/#topics'
  const { stdout: memberStdout } = await run(runner, [memberUrl, memberScriptPath, '1440'])
  assert.deepEqual(JSON.parse(memberStdout), [], 'member check: ' + memberStdout)
})
