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
const refTab = Array.from(document.querySelectorAll('.topic-library-tab')).find(b => b.textContent.includes('参考库'))
refTab?.click()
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

// 2. 校验分区切换、新增、同步和自动抓取规则图标紧凑同排
const quickAdd = document.querySelector('.topic-quick-add')
const ruleIconLink = quickAdd?.querySelector('a.topic-ops-rule-link[href="#monitor"]')
const favBtn = quickAdd?.querySelector('.favorite-sync-btn')
if (!ruleIconLink) issues.push('missing rule icon button in .topic-quick-add')
if (!favBtn) issues.push('missing favorite-sync-btn in .topic-quick-add')
const addBtn = quickAdd?.querySelector('[aria-controls="topic-entry"]')
if (document.querySelector('.topic-url-field') || addBtn?.textContent.trim() !== '添加参考' || favBtn?.textContent.trim() !== '同步收藏夹') {
  issues.push('expected collapsed collector and distinct add/sync actions')
}
if (window.innerWidth >= 1024 && ruleIconLink && favBtn && addBtn) {
  const controls = [quickAdd.querySelector('.topic-library-tabs'), addBtn, favBtn, ruleIconLink]
  const rects = controls.map(el => el.getBoundingClientRect())
  if (rects.some(r => Math.abs(r.top - rects[0].top) > 1 || Math.abs(r.height - 36) > 1)) {
    issues.push('desktop quick-add controls should align at 36px')
  }
}

// 3. 校验网页端模式（无 vfFavoriteReader 桥接）与桌面桥接模式：仅保留抖音/小红书 3 个平台选项、4 档发布时间范围、不出现 YouTube 与 2000 赞门槛描述、网页端引导 Mac 桌面端使用 Ego Lite
delete window.vfFavoriteReader
favBtn?.click()
for (let i = 0; i < 60 && !document.querySelector('.vf-modal[role="dialog"]'); i++) await sleep(25)
let webModal = document.querySelector('.vf-modal[role="dialog"]')
if (!webModal) {
  issues.push('web mode clicking favorite-sync-btn did not open modal')
} else {
  const webText = webModal.innerText || ''
  if (webText.includes('读取本机 Ego Lite')) {
    issues.push('web modal description should not hardcode 读取本机 Ego Lite')
  }
  if (webText.includes('2000') || webText.includes('YouTube') || webText.includes('派发节点')) {
    issues.push('web modal should not mention 2000 likes threshold or YouTube dispatch: ' + webText)
  }
  if (!webText.includes('不限点赞数') || !webText.includes('Mac 桌面端') || !webText.includes('Ego Lite')) {
    issues.push('web modal missing no-like-limit copy or Mac desktop Ego Lite hint: ' + webText)
  }
  if (!webText.includes('不过滤主题关键词（同步所选时间范围内全部收藏视频与小红书图文）')) {
    issues.push('web modal missing unified skipThemeFilter copy: ' + webText)
  }
  if (webText.includes('清空本机已跳过记录')) {
    issues.push('web modal should hide non-functional clearCache checkbox')
  }
  const radioLabels = Array.from(webModal.querySelectorAll('[aria-label="选择同步平台"] button[role="radio"]')).map(b => b.textContent.trim())
  if (JSON.stringify(radioLabels) !== JSON.stringify(['抖音 + 小红书', '仅抖音', '仅小红书'])) {
    issues.push('unexpected platform radios in FavoriteSync modal: ' + JSON.stringify(radioLabels))
  }
  const windowLabels = Array.from(webModal.querySelectorAll('[aria-label="选择发布时间范围"] button[role="radio"]')).map(b => b.textContent.trim())
  if (JSON.stringify(windowLabels) !== JSON.stringify(['近 3 个月（默认）', '近 30 天', '近 7 天', '不限发布时间'])) {
    issues.push('unexpected publish window options in FavoriteSync modal: ' + JSON.stringify(windowLabels))
  }
  const webStartBtn = Array.from(webModal.querySelectorAll('button')).find(b => b.textContent.includes('开始同步'))
  if (!webStartBtn || !webStartBtn.disabled) {
    issues.push('web modal 开始同步 button should be disabled when bridge is absent')
  }
  Array.from(webModal.querySelectorAll('button')).find(b => b.textContent.trim() === '取消')?.click()
  await sleep(50)
}

// 3c. 桌面桥接模式（window.vfFavoriteReader）：显式下发 minLikesByPlatform: { douyin: 0, xiaohongshu: 0 } 与时间范围，双勾选项与 4 档时间窗口完整可用
let postedBridgePayload = null
window.vfFavoriteReader = { postMessage(msg) { postedBridgePayload = msg } }
favBtn?.click()
for (let i = 0; i < 60 && !document.querySelector('.vf-modal[role="dialog"]'); i++) await sleep(25)
const favModal = document.querySelector('.vf-modal[role="dialog"]')
if (!favModal || !favModal.innerText.includes('同步收藏夹') || !favModal.innerText.includes('同步平台') || !favModal.innerText.includes('发布时间范围')) {
  issues.push('clicking favorite-sync-btn did not open settings modal with platform & time window sections')
}
if (!favModal?.innerText.includes('清空本机已跳过记录，重新完整扫描') || !favModal?.innerText.includes('不过滤主题关键词（同步所选时间范围内全部收藏视频与小红书图文）')) {
  issues.push('desktop bridge modal should render both unified skipThemeFilter and clearCache checkboxes')
}
if (favModal?.innerText.includes('2000') || favModal?.innerText.includes('YouTube')) {
  issues.push('desktop bridge modal should not show 2000 threshold or YouTube: ' + favModal?.innerText)
}
if (favModal && favModal.scrollWidth > favModal.clientWidth + 1) {
  issues.push('FavoriteSync modal horizontal overflow at ' + window.innerWidth + ': ' + favModal.scrollWidth + ' > ' + favModal.clientWidth)
}
const ruleTopBeforeSync = ruleIconLink?.getBoundingClientRect().top
const startSyncBtn = Array.from(favModal?.querySelectorAll('button') || []).find(b => b.textContent.includes('开始同步'))
startSyncBtn?.click()
await sleep(60)
if (JSON.stringify(postedBridgePayload?.platforms) !== JSON.stringify(['douyin', 'xiaohongshu'])) {
  issues.push('expected default bridge platforms [douyin, xiaohongshu], got ' + JSON.stringify(postedBridgePayload?.platforms))
}
if (JSON.stringify(postedBridgePayload?.minLikesByPlatform) !== JSON.stringify({ douyin: 0, xiaohongshu: 0 })) {
  issues.push('expected explicit minLikesByPlatform {douyin:0, xiaohongshu:0}, got ' + JSON.stringify(postedBridgePayload?.minLikesByPlatform))
}
if (postedBridgePayload?.publishWindow !== '3m' || !/^\\d{4}-\\d{2}-\\d{2}$/.test(postedBridgePayload?.sinceDate || '') || postedBridgePayload?.noDateLimit !== false) {
  issues.push('expected default 3m publishWindow with YYYY-MM-DD sinceDate, got ' + JSON.stringify({
    publishWindow: postedBridgePayload?.publishWindow,
    sinceDate: postedBridgePayload?.sinceDate,
    noDateLimit: postedBridgePayload?.noDateLimit,
  }))
}
if (!postedBridgePayload?.known?.includes('douyin:8300000000000000399') || !postedBridgePayload?.known?.includes('xiaohongshu:67a000000000000000000398')) {
  issues.push('bridge known payload missed short-link items with sourcePostId: ' + JSON.stringify(postedBridgePayload?.known))
}
if (!postedBridgePayload?.repair?.includes('xiaohongshu:67a000000000000000000398')) {
  issues.push('bridge repair payload missed short-link xiaohongshu item without xsec_token: ' + JSON.stringify(postedBridgePayload?.repair))
}
const reportBanner = document.querySelector('.favorite-report')
if (!reportBanner) {
  issues.push('starting sync did not render .favorite-report')
} else {
  if (reportBanner.innerText.includes('2000') || reportBanner.innerText.includes('YouTube')) {
    issues.push('favorite-report should not show 2000 threshold or YouTube: ' + reportBanner.innerText)
  }
  if (ruleIconLink) {
    const favTopDuring = favBtn.getBoundingClientRect().top
    const ruleTopDuring = ruleIconLink.getBoundingClientRect().top
    const repTop = reportBanner.getBoundingClientRect().top
    if (Math.abs(favTopDuring - ruleTopDuring) > 1 || Math.abs(ruleTopBeforeSync - ruleTopDuring) > 1 || repTop <= ruleTopDuring) {
      issues.push('ruleIconLink pushed below favorite-report: fav=' + favTopDuring + ' rule=' + ruleTopDuring + ' rep=' + repTop)
    }
  }
}
window.__vfFavorites?.(btoa(JSON.stringify({ done: true, stopped: true })))
await sleep(40)
document.querySelector('.favorite-report button[aria-label="关闭同步结果"]')?.click()
await sleep(30)

// 3d. 验证选择「不限发布时间」时下发 sinceDate: ""、publishWindow: "all"、noDateLimit: true 与 minLikesByPlatform: { douyin: 0, xiaohongshu: 0 }
postedBridgePayload = null
favBtn?.click()
for (let i = 0; i < 60 && !document.querySelector('.vf-modal[role="dialog"]'); i++) await sleep(25)
const favModal2 = document.querySelector('.vf-modal[role="dialog"]')
favModal2?.querySelector('[aria-label="选择发布时间范围"] button[data-window="all"]')?.click()
await sleep(25)
Array.from(favModal2?.querySelectorAll('button') || []).find(b => b.textContent.includes('开始同步'))?.click()
await sleep(50)
if (postedBridgePayload?.publishWindow !== 'all' || postedBridgePayload?.sinceDate !== '' || postedBridgePayload?.noDateLimit !== true ||
    JSON.stringify(postedBridgePayload?.minLikesByPlatform) !== JSON.stringify({ douyin: 0, xiaohongshu: 0 })) {
  issues.push('unexpected all-time bridge payload: ' + JSON.stringify(postedBridgePayload))
}
if (!document.querySelector('.favorite-report')?.innerText.includes('不限发布时间')) {
  issues.push('favorite-report did not reflect 不限发布时间: ' + document.querySelector('.favorite-report')?.innerText)
}
window.__vfFavorites?.(btoa(JSON.stringify({ done: true, stopped: true })))
await sleep(40)
document.querySelector('.favorite-report button[aria-label="关闭同步结果"]')?.click()
await sleep(30)
delete window.vfFavoriteReader

// 4. 展开收录区后校验全部下拉框均包裹在标准 .vf-select 内，且右侧箭头留出标准边距
addBtn?.click()
await sleep(80)
if (!document.querySelector('.topic-url-field input') || document.querySelector('select[aria-label="入库目标"]')?.value !== '参考') {
  issues.push('missing reference collector after opening')
}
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

// 5. 校验精简后的 4 个下拉框 + 搜索框高度一致、<=860px 字号一致、桌面端单行对齐、手机端通栏搜索+双列网格且无横向溢出
const toolbar = document.querySelector('.topic-toolbar')
const tr = toolbar.getBoundingClientRect()
const searchBox = toolbar.querySelector('.topic-search')
const selects = Array.from(toolbar.querySelectorAll(':scope > .vf-select'))
if (selects.length !== 4) {
  issues.push('expected 4 selects in reference toolbar, got ' + selects.length)
}
if (window.innerWidth <= 860) {
  const memberFont = getComputedStyle(toolbar.querySelector('.topic-member-display')).fontSize
  const selectFont = getComputedStyle(selects[1].querySelector('select')).fontSize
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
    issues.push('desktop 4 filters and search should sit on one single row, got tops: ' + tops.join(','))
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
  t.after(() => new Promise(resolve => {
    server.closeAllConnections?.()
    server.close(resolve)
  }))

  for (const width of [1440, 1024, 780, 390, 320]) {
    const url = 'http://127.0.0.1:' + server.address().port + '/#topics'
    const { stdout } = await run(runner, [url, scriptPath, String(width)])
    assert.deepEqual(JSON.parse(stdout), [], 'width ' + width + ': ' + stdout)
  }

  // 普通团队成员在网页端打开「同步收藏夹」：仅展示抖音/小红书选项与桌面端 Ego Lite 提示，无远程派发 YouTube 按钮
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
    for (let i = 0; i < 60 && !document.querySelector('.vf-modal[role="dialog"]'); i++) await sleep(25)
    let modal = document.querySelector('.vf-modal[role="dialog"]')
    const modalText = modal?.innerText || ''
    if (modalText.includes('YouTube') || modalText.includes('派发节点')) {
      issues.push('member web modal should not show YouTube or remote dispatch: ' + modalText)
    }
    const startBtn = Array.from(modal?.querySelectorAll('button') || []).find(b => b.textContent.includes('开始同步'))
    if (!startBtn || !startBtn.disabled) {
      issues.push('member web modal 开始同步 should be disabled without desktop bridge')
    }
    window.navigationIssues = issues
  `)
  const memberUrl = 'http://127.0.0.1:' + server.address().port + '/#topics'
  const { stdout: memberStdout } = await run(runner, [memberUrl, memberScriptPath, '1440'])
  assert.deepEqual(JSON.parse(memberStdout), [], 'member check: ' + memberStdout)
})
