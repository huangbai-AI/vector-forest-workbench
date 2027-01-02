import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { build } from 'vite'

import {
  TOPIC_TYPE_TAGS,
  computeToggledTopicFavorites,
  isAutoSyncedTopic,
  isOldAutoSyncedTopic,
  isTopicFavorited,
  topicWeekStart,
} from '../src/topic-week.js'

const run = promisify(execFile)

async function pickFreePort() {
  const srv = createServer()
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve))
  const { port } = srv.address()
  await new Promise(resolve => srv.close(resolve))
  return port
}

test('老视频自动同步判定：精准识别非当周发布或缺失发布日的收藏夹同步卡，不误伤当周新片、手写推荐与高赞抓取', () => {
  const curWk = '2026-12-31'

  const oldSyncedXhs = {
    id: 'fav-old-1',
    category: '参考',
    favoriteTheme: 'AIGC教程',
    topicSource: 'favorite_sync',
    captureMode: 'favorite_sync',
    publishedAt: '2026-10-18',
    collectedOn: '2027-01-01',
    recommendations: [{ id: 'r1', author: '黄白', sourceType: 'browser-favorite', text: '收藏夹自动收录 · AIGC教程' }],
  }
  assert.equal(isAutoSyncedTopic(oldSyncedXhs), true)
  assert.equal(isOldAutoSyncedTopic(oldSyncedXhs, curWk), true)

  const ytSyncedNoPubDate = {
    id: 'fav-yt-2',
    category: '参考',
    topicSource: 'favorite_sync',
    captureMode: 'favorite_sync',
    sourceChannel: 'youtube_favorites',
    publishedAt: '',
    collectedOn: '2027-01-01',
    recommendations: [{ id: 'r2', author: 'AI', sourceType: 'weekly-hot', text: 'YouTube 点赞/收藏自动收录' }],
  }
  assert.equal(isAutoSyncedTopic(ytSyncedNoPubDate), true)
  assert.equal(isOldAutoSyncedTopic(ytSyncedNoPubDate, curWk), true)

  const freshThisWeekFav = {
    id: 'fav-fresh-3',
    category: '参考',
    favoriteTheme: 'VibeCoding教程',
    topicSource: 'favorite_sync',
    publishedAt: '2027-01-01',
    collectedOn: '2027-01-01',
    recommendations: [{ id: 'r3', author: '黄白', sourceType: 'browser-favorite', text: '收藏夹自动收录 · VibeCoding教程' }],
  }
  assert.equal(isAutoSyncedTopic(freshThisWeekFav), true)
  assert.equal(isOldAutoSyncedTopic(freshThisWeekFav, curWk), false, '本周刚发布的新视频不应被老视频开关误隐藏')

  const manuallyRecommendedFav = {
    ...oldSyncedXhs,
    id: 'fav-manual-4',
    recommendations: [
      ...oldSyncedXhs.recommendations,
      { id: 'r4', accountId: 'u2', author: '林溪', text: '这条开头三秒反差非常适合下期开场借鉴' },
    ],
  }
  assert.equal(isAutoSyncedTopic(manuallyRecommendedFav), false)
  assert.equal(isOldAutoSyncedTopic(manuallyRecommendedFav, curWk), false, '已有团队成员手写推荐理由的卡片必须保留')

  const weeklyHotOldPub = {
    id: 'hot-5',
    category: '参考',
    topicSource: 'weekly_hot',
    captureMode: 'weekly_search',
    publishedAt: '2026-11-20',
    collectedOn: '2027-01-01',
    recommendations: [{ id: 'r5', author: 'AI', sourceType: 'weekly-hot', text: '每周高赞自动收录' }],
  }
  assert.equal(isAutoSyncedTopic(weeklyHotOldPub), false)
  assert.equal(isOldAutoSyncedTopic(weeklyHotOldPub, curWk), false)
})

test('后端原子批量接口：topics.favorite 与 topics.delete 支持 ids 单事务批量标星、取消、移入回收站与恢复且多成员隔离', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'vf-t01-batch-api-'))
  const port = await pickFreePort()
  const serverPath = join(process.cwd(), 'server.mjs')
  const child = spawn(process.execPath, [serverPath], {
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      PORT: String(port),
      WORKBENCH_DATA: dataDir,
      VF_DISABLE_ASYNC_ENRICH: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(async () => {
    child.kill('SIGTERM')
    await new Promise(resolve => child.once('exit', resolve))
    await rm(dataDir, { recursive: true, force: true })
  })

  const baseUrl = `http://127.0.0.1:${port}`
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${baseUrl}/api/workbench?account=1`)
      if (r.ok || r.status === 401) break
    } catch {}
    await new Promise(r => setTimeout(r, 60))
  }

  async function registerAccount(name, email, password) {
    const res = await fetch(`${baseUrl}/api/workbench`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'account.register', input: { name, email, password } }),
    })
    assert.equal(res.status, 200)
    const setCookie = res.headers.get('set-cookie') || ''
    return setCookie.split(';')[0]
  }

  const adminCookie = await registerAccount('黄白', 'hb@test.local', 'Password123!')

  async function post(action, input, cookie = adminCookie) {
    const res = await fetch(`${baseUrl}/api/workbench`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ action, input }),
    })
    return { status: res.status, json: await res.json() }
  }

  // 创建第 2 位成员验证多成员收藏互不覆盖
  const memberCookie = await registerAccount('林溪', 'linxi@test.local', 'Password123!')

  const c1 = await post('topics.add', {
    url: 'https://www.bilibili.com/video/BV1aa411c701',
    title: '批量测试参考视频一',
    category: '参考',
    recommendation: '开头节奏非常紧凑值得拆解镜头切换',
  })
  const c2 = await post('topics.add', {
    url: 'https://www.bilibili.com/video/BV1bb411c702',
    title: '批量测试参考视频二',
    category: '参考',
    recommendation: '信息密度很高适合参考字幕动效编排',
  })
  const c3 = await post('topics.add', {
    url: 'https://www.bilibili.com/video/BV1cc411c703',
    title: '批量测试参考视频三',
    category: '参考',
    recommendation: '实操对比案例直观清晰适合做教程参考',
  })
  assert.equal(c1.status, 200)
  assert.equal(c2.status, 200)
  assert.equal(c3.status, 200)
  const id1 = c1.json.collectedId
  const id2 = c2.json.collectedId
  const id3 = c3.json.collectedId
  const revBefore = c3.json.revision

  // 林溪先单独收藏第 1 条
  const memberFav = await post('topics.favorite', { id: id1, favorited: true, compact: true }, memberCookie)
  assert.equal(memberFav.status, 200)
  const revAfterMemberFav = memberFav.json.revision
  assert.equal(revAfterMemberFav, revBefore + 1)

  // 黄白单事务批量收藏 3 条：revision 只自增 1 次
  const batchFavOn = await post('topics.favorite', { ids: [id1, id2, id3], favorited: true })
  assert.equal(batchFavOn.status, 200)
  assert.equal(batchFavOn.json.favorited, true)
  assert.equal(batchFavOn.json.updatedCount, 3)
  assert.equal(batchFavOn.json.revision, revAfterMemberFav + 1, '批量收藏应在单个写事务中完成，仅递增一次版本号')
  for (const targetId of [id1, id2, id3]) {
    const row = batchFavOn.json.items.find(x => x.id === targetId)
    assert.ok(row.favorites.includes('黄白'))
  }
  assert.ok(batchFavOn.json.items.find(x => x.id === id1).favorites.includes('林溪'), '批量收藏不应覆盖其他成员收藏')

  // 黄白单事务批量取消收藏前 2 条：林溪在第 1 条上的收藏依然完好保留
  const batchFavOff = await post('topics.favorite', { ids: [id1, id2], favorited: false })
  assert.equal(batchFavOff.status, 200)
  assert.equal(batchFavOff.json.favorited, false)
  assert.equal(batchFavOff.json.updatedCount, 2)
  assert.equal(batchFavOff.json.revision, batchFavOn.json.revision + 1)
  const row1AfterOff = batchFavOff.json.items.find(x => x.id === id1)
  assert.equal(row1AfterOff.favorites.includes('黄白'), false)
  assert.equal(row1AfterOff.favorites.includes('林溪'), true)
  assert.equal(batchFavOff.json.items.find(x => x.id === id3).favorites.includes('黄白'), true)

  // 批量删除归档（移入已删除回收站）：单事务递增 1 次 revision
  const batchDel = await post('topics.delete', { ids: [id1, id2], restore: false })
  assert.equal(batchDel.status, 200)
  assert.equal(batchDel.json.updatedCount, 2)
  assert.equal(batchDel.json.revision, batchFavOff.json.revision + 1)
  assert.ok(batchDel.json.items.find(x => x.id === id1).deletedAt)
  assert.ok(batchDel.json.items.find(x => x.id === id2).deletedAt)
  assert.equal(Boolean(batchDel.json.items.find(x => x.id === id3).deletedAt), false)

  // 批量从回收站恢复
  const batchRestore = await post('topics.delete', { ids: [id1, id2], restore: true })
  assert.equal(batchRestore.status, 200)
  assert.equal(batchRestore.json.updatedCount, 2)
  assert.equal(batchRestore.json.revision, batchDel.json.revision + 1)
  assert.equal(Boolean(batchRestore.json.items.find(x => x.id === id1).deletedAt), false)
  assert.equal(Boolean(batchRestore.json.items.find(x => x.id === id2).deletedAt), false)

  // 空数组参数返回 400
  const emptyErr = await post('topics.favorite', { ids: [] })
  assert.equal(emptyErr.status, 400)
})

test('WebKit 多尺寸真机校验：双栏保留、6类胶囊平铺、已选条件标签条、老视频隐藏开关、勾选批量操作与播放窗层级修复', { skip: process.platform !== 'darwin' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vf-t01-webkit-batch-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const user = { id: 'u1', name: '黄白', username: 'hb@example.org', role: 'admin', isSuperAdmin: true }
  const member2 = { id: 'u2', name: '林溪', username: 'linxi@example.org', role: 'member', isSuperAdmin: false }
  const nowIso = new Date().toISOString()
  const todayStr = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)
  const curWk = topicWeekStart(new Date())

  const makeInitialItems = () => [
    {
      id: 'topic-1',
      url: 'https://www.bilibili.com/video/BV1TopicFormal01',
      sourcePlatform: 'bilibili',
      category: '选题',
      title: '正式选题：多模态工作流实测',
      description: '实测三套本地与云端协作方案的成片效率与稳定性',
      typeTags: ['AIGC教程'],
      meetingDecision: '',
      owner: user,
      createdAt: nowIso,
      collectedOn: todayStr,
      weekStart: curWk,
      favorites: [],
      favoriteIds: [],
      comments: [],
      recommendations: [],
    },
    {
      id: 'ref-playable-1',
      url: 'https://www.bilibili.com/video/BV1PlayableRef01',
      embedUrl: 'about:blank',
      mediaStatus: 'ready',
      mediaKey: 'topic-media/videos/ref-playable-1.mp4',
      sourcePlatform: 'bilibili',
      category: '参考',
      topicSource: 'weekly_hot',
      captureMode: 'weekly_search',
      title: '可播放参考视频：Seedance 镜头运动控制拆解',
      longDescription: '详细拆解了运镜提示词与音效节奏卡点技巧。',
      typeTags: ['AIGC教程'],
      likes: 18500,
      publishedAt: todayStr,
      owner: { id: 'weekly-hot', name: 'AI' },
      createdAt: nowIso,
      collectedOn: todayStr,
      weekStart: curWk,
      favorites: [],
      favoriteIds: [],
      comments: [],
      recommendations: [{ id: 'rec-1', author: 'AI', sourceType: 'weekly-hot', text: '每周高赞自动收录' }],
    },
    {
      id: 'ref-gh-2',
      url: 'https://github.com/vercel/ai',
      sourcePlatform: 'github',
      mediaType: 'repo',
      category: '参考',
      topicSource: 'weekly_hot',
      captureMode: 'trending_weekly',
      sourceChannel: 'open_source',
      title: 'GitHub 开源项目：统一多模型前端工具包',
      longDescription: '支持结构化输出与流式工具调用的开源开发套件。',
      typeTags: ['VibeCoding教程'],
      likes: 14200,
      publishedAt: todayStr,
      owner: { id: 'weekly-hot', name: 'AI' },
      createdAt: nowIso,
      collectedOn: todayStr,
      weekStart: curWk,
      favorites: [],
      favoriteIds: [],
      comments: [],
      recommendations: [{ id: 'rec-2', author: 'AI', sourceType: 'weekly-hot', text: 'GitHub 每周星标榜' }],
    },
    {
      id: 'ref-old-fav-3',
      url: 'https://www.xiaohongshu.com/explore/67a000000000000000000201',
      sourcePlatform: 'xiaohongshu',
      category: '参考',
      favoriteTheme: '设计教程',
      topicSource: 'favorite_sync',
      captureMode: 'favorite_sync',
      title: '十月老收藏：复古海报排版配色拆解',
      longDescription: '收藏夹同步进来的历史老教程，用于测试周四开会一键隐藏防刷屏。',
      typeTags: ['设计教程'],
      likes: 9200,
      publishedAt: '2026-10-12',
      owner: user,
      createdAt: nowIso,
      collectedOn: todayStr,
      weekStart: curWk,
      favorites: [],
      favoriteIds: [],
      comments: [],
      recommendations: [{ id: 'rec-3', accountId: 'u1', author: '黄白', sourceType: 'browser-favorite', text: '收藏夹自动收录 · 设计教程' }],
    },
    {
      id: 'ref-fresh-fav-4',
      url: 'https://www.xiaohongshu.com/explore/67a000000000000000000202',
      sourcePlatform: 'xiaohongshu',
      category: '参考',
      favoriteTheme: 'AIGC教程',
      topicSource: 'favorite_sync',
      captureMode: 'favorite_sync',
      title: '本周新发收藏：最新人物一致性工作流',
      longDescription: '虽然来自收藏夹同步，但属于本周刚发布的新视频，开启隐藏老视频后仍应保留。',
      typeTags: ['AIGC教程'],
      likes: 7600,
      publishedAt: todayStr,
      owner: user,
      createdAt: nowIso,
      collectedOn: todayStr,
      weekStart: curWk,
      favorites: [],
      favoriteIds: [],
      comments: [],
      recommendations: [{ id: 'rec-4', accountId: 'u1', author: '黄白', sourceType: 'browser-favorite', text: '收藏夹自动收录 · AIGC教程' }],
    },
  ]

  let serverItems = makeInitialItems()
  let rev = 1

  const { output } = await build({ logLevel: 'error', publicDir: false, build: { write: false } })
  const files = new Map(output.map(f => [f.fileName, f]))

  const server = createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://127.0.0.1')
    res.setHeader('Cache-Control', 'no-store')
    if (pathname === '/api/topic-video') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.end(JSON.stringify({ url: '', embedUrl: 'about:blank' }))
      return
    }
    if (pathname !== '/api/workbench') {
      const file = files.get(pathname === '/' ? 'index.html' : pathname.slice(1))
      if (!file) { res.writeHead(404).end(); return }
      res.setHeader('Content-Type', pathname.endsWith('.js') ? 'application/javascript' : pathname.endsWith('.css') ? 'text/css' : 'text/html; charset=utf-8')
      res.end(file.code ?? file.source)
      return
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    if (req.method === 'POST') {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const body = JSON.parse(raw || '{}')
        if (body.action === 'topics.favorite') {
          const ids = Array.isArray(body.input?.ids) ? body.input.ids : [body.input?.id].filter(Boolean)
          const matched = serverItems.filter(x => ids.includes(x.id) && !x.deletedAt)
          const targetFav = typeof body.input?.favorited === 'boolean'
            ? body.input.favorited
            : !matched.every(x => isTopicFavorited(x, user))
          for (const item of matched) {
            const next = computeToggledTopicFavorites(item, user, targetFav)
            item.favorites = next.favorites
            item.favoriteIds = next.favoriteIds || []
            item.itemRevision = (item.itemRevision || 1) + 1
          }
          rev++
          if (body.input?.compact && matched.length === 1) {
            res.end(JSON.stringify({ ok: true, compact: true, id: matched[0].id, favorited: targetFav, item: matched[0], revision: rev }))
            return
          }
          res.end(JSON.stringify({ items: serverItems, favorited: targetFav, updatedCount: matched.length, revision: rev }))
          return
        }
        if (body.action === 'topics.delete') {
          const ids = Array.isArray(body.input?.ids) ? body.input.ids : [body.input?.id].filter(Boolean)
          const restore = Boolean(body.input?.restore)
          for (const item of serverItems) {
            if (!ids.includes(item.id)) continue
            if (restore) {
              delete item.deletedAt
            } else {
              item.deletedAt = new Date().toISOString()
            }
            item.itemRevision = (item.itemRevision || 1) + 1
          }
          rev++
          res.end(JSON.stringify({ items: serverItems, updatedCount: ids.length, revision: rev }))
          return
        }
        res.end(JSON.stringify({ ok: true, items: serverItems, revision: rev }))
      })
      return
    }
    if (searchParams.has('account')) return res.end(JSON.stringify({ user, policy: {} }))
    if (searchParams.has('topics')) return res.end(JSON.stringify({ items: serverItems, revision: rev }))
    if (searchParams.has('opsMonitor')) return res.end(JSON.stringify({ unresolvedErrorCount: 0, platforms: [], jobs: [], runs: [] }))
    if (searchParams.size) return res.end('{"items":[]}')
    res.end(JSON.stringify({ currentAccount: user, members: [user, member2], projects: [], stages: [], revision: 1 }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())

  const runner = join(dir, 'runner')
  const toolsSDK = '/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk'
  const sdk = process.env.SDKROOT || (existsSync(toolsSDK) ? toolsSDK : (await run('xcrun', ['--show-sdk-path'])).stdout.trim())
  await run('clang', ['-isysroot', sdk, '-fobjc-arc', '-framework', 'Cocoa', '-framework', 'WebKit', 'tests/browser/WebKit.m', '-o', runner])

  const checkScript = join(dir, 'check-batch-chips.js')
  await writeFile(checkScript, `
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const issues = []
    const waitForBatch = async () => {
      for (let i = 0; i < 80; i++) {
        await sleep(25)
        if (!document.querySelector('.topic-batch-bar[data-has-selection], .vf-modal[role="dialog"]')) break
      }
    }
    const setNativeValue = (el, val) => {
      const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
      setter.call(el, val)
      el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
    }

    while (!document.querySelector('.topic-toolbar') || !document.querySelector('.topic-row')) await sleep(25)
    await sleep(60)

    // 1. 核验双栏布局与两大主库切换、新增入口、左侧周表导航完整保留
    const mainTabs = document.querySelectorAll('.topic-library-tabs .topic-library-tab')
    if (mainTabs.length < 2) issues.push('missing two main partition cards')
    if (document.querySelector('.topic-url-field') || !document.querySelector('.topic-quick-add [aria-expanded="false"]')) issues.push('collector should be collapsed')
    if (!document.querySelector('.topic-period-nav')) issues.push('missing left period navigation')

    // 切入参考库
    const refTab = Array.from(mainTabs).find(b => b.textContent.includes('参考库'))
    refTab?.click()
    await sleep(60)

    // 2. 核验 6 类内容方向胶囊常驻一排平铺展示 + 参考库「隐藏收藏夹老视频」快捷开关存在
    const typePills = Array.from(document.querySelectorAll('.topic-type-pills-group .topic-type-pill'))
    if (typePills.length !== ${TOPIC_TYPE_TAGS.length + 1}) {
      issues.push('expected 7 type pills (全部类型 + 6 directions), got ' + typePills.length)
    }
    const hideOldSwitch = document.querySelector('#topic-hide-old-sync-switch')
    if (!hideOldSwitch) {
      issues.push('missing #topic-hide-old-sync-switch in 参考库')
    }
    if (document.querySelectorAll('.topic-feed .topic-row').length !== 4) {
      issues.push('expected 4 reference rows initially, got ' + document.querySelectorAll('.topic-feed .topic-row').length)
    }

    // 3. 开启「隐藏收藏夹老视频」：仅隐藏十月老收藏（ref-old-fav-3），保留本周新发收藏与高赞卡片，并同步展示已选条件标签
    hideOldSwitch?.click()
    await sleep(60)
    if (document.querySelectorAll('.topic-feed .topic-row').length !== 3) {
      issues.push('expected 3 rows after hiding old synced favorites, got ' + document.querySelectorAll('.topic-feed .topic-row').length)
    }
    if (document.getElementById('topic-ref-old-fav-3')) {
      issues.push('old synced favorite ref-old-fav-3 should be hidden when switch is ON')
    }
    if (!document.getElementById('topic-ref-fresh-fav-4')) {
      issues.push('fresh current-week favorite ref-fresh-fav-4 should remain visible when switch is ON')
    }
    let appliedRegion = document.querySelector('.topic-applied-filters')
    if (!appliedRegion || !appliedRegion.textContent.includes('已隐藏收藏夹老视频')) {
      issues.push('applied filter chips missing 已隐藏收藏夹老视频')
    }

    // 4. 叠加平台、入库来源、内容方向、关键词多条件筛选，逐颗验证已选条件标签 × 移除与「清空全部」
    const platSel = document.querySelector('select[aria-label="平台筛选"]')
    setNativeValue(platSel, '小红书')
    await sleep(40)
    const srcSel = document.querySelector('select[aria-label="入库来源筛选"]')
    setNativeValue(srcSel, 'favorites')
    await sleep(40)
    const aigcPill = typePills.find(b => b.textContent.includes('AIGC教程'))
    aigcPill?.click()
    await sleep(40)
    const searchInput = document.querySelector('.topic-search input')
    setNativeValue(searchInput, '一致性')
    await sleep(50)

    const chipBtns = Array.from(document.querySelectorAll('.topic-applied-chip'))
    if (chipBtns.length !== 5) {
      issues.push('expected 5 applied chips (关键词/平台/入库来源/内容方向/老视频开关), got ' + chipBtns.length + ': ' + chipBtns.map(b => b.textContent).join('|'))
    }
    // 单独点 × 移除关键词芯片
    const kwChip = chipBtns.find(b => (b.getAttribute('aria-label') || '').includes('移除关键词'))
    if (!kwChip) {
      issues.push('missing keyword removal chip')
    } else {
      kwChip.click()
      await sleep(40)
      if (searchInput.value !== '') issues.push('clicking keyword chip × did not clear search input')
    }

    // 输入不存在关键词触发空状态「清空全部筛选」按钮并恢复全部 4 条参考
    setNativeValue(searchInput, '不存在的检索词XYZ')
    await sleep(45)
    const emptyClearBtn = Array.from(document.querySelectorAll('.topic-empty button')).find(b => b.textContent.includes('清空全部筛选'))
    if (!emptyClearBtn) {
      issues.push('empty state missing 清空全部筛选 button')
    } else {
      emptyClearBtn.click()
      await sleep(50)
    }
    if (document.querySelector('.topic-applied-filters')) {
      issues.push('applied filters bar should disappear after 清空全部')
    }
    if (document.querySelectorAll('.topic-feed .topic-row').length !== 4) {
      issues.push('expected all 4 reference rows restored after 清空全部, got ' + document.querySelectorAll('.topic-feed .topic-row').length)
    }

    // 5. 勾选单卡不误触详情弹窗、半选 indeterminate、全选当前列表、批量标星收藏与批量取消收藏
    const firstCardCheck = document.querySelector('#topic-ref-playable-1 .topic-row-select .vf-checkbox')
    firstCardCheck?.click()
    await sleep(45)
    if (document.querySelector('.topic-detail')) {
      issues.push('clicking card checkbox must NOT open detail modal')
    }
    const selectAllBox = document.querySelector('#topic-select-all')
    if (selectAllBox?.getAttribute('data-state') !== 'indeterminate') {
      issues.push('expected select-all data-state=indeterminate on partial selection, got ' + selectAllBox?.getAttribute('data-state'))
    }
    if (!document.querySelector('.topic-batch-count')?.textContent.includes('已选 1 条')) {
      issues.push('batch count did not reflect 已选 1 条')
    }

    // 点击全选当前列表 -> 已选 4 条
    selectAllBox?.click()
    await sleep(45)
    if (selectAllBox?.getAttribute('data-state') !== 'checked') {
      issues.push('expected select-all data-state=checked after click')
    }
    if (!document.querySelector('.topic-batch-count')?.textContent.includes('已选 4 条')) {
      issues.push('expected 已选 4 条 after select-all, got ' + document.querySelector('.topic-batch-count')?.textContent)
    }

    // 执行批量标星收藏
    const batchFavBtn = Array.from(document.querySelectorAll('.topic-batch-actions button')).find(b => b.textContent.includes('批量标星收藏'))
    if (!batchFavBtn) {
      issues.push('missing 批量标星收藏 button')
    } else {
      batchFavBtn.click()
      await waitForBatch()
    }
    const pressedFavBtns = document.querySelectorAll('.topic-feed .topic-row-side .topic-side-btn.is-fav[aria-pressed="true"]')
    if (pressedFavBtns.length !== 4) {
      issues.push('expected 4 cards favorited after batch star, got ' + pressedFavBtns.length)
    }

    // 再次全选后按钮应自动切换为「批量取消收藏」
    document.querySelector('#topic-select-all')?.click()
    await sleep(40)
    const batchUnfavBtn = Array.from(document.querySelectorAll('.topic-batch-actions button')).find(b => b.textContent.includes('批量取消收藏'))
    if (!batchUnfavBtn) {
      issues.push('expected 批量取消收藏 when all selected cards are already favorited')
    } else {
      batchUnfavBtn.click()
      await waitForBatch()
    }
    if (document.querySelectorAll('.topic-feed .topic-row-side .topic-side-btn.is-fav[aria-pressed="true"]').length !== 0) {
      issues.push('expected 0 cards favorited after batch unstar')
    }

    // 6. 勾选 2 条执行「批量删除归档」确认弹窗 -> 移入已删除回收站 -> 切到已删除执行「批量恢复」
    document.querySelector('#topic-ref-gh-2 .topic-row-select .vf-checkbox')?.click()
    await sleep(30)
    document.querySelector('#topic-ref-old-fav-3 .topic-row-select .vf-checkbox')?.click()
    await sleep(40)
    const batchDelBtn = Array.from(document.querySelectorAll('.topic-batch-actions button')).find(b => b.textContent.includes('批量删除归档'))
    batchDelBtn?.click()
    await sleep(50)
    const confirmModal = document.querySelector('.vf-modal[role="dialog"]')
    if (!confirmModal || !confirmModal.textContent.includes('确认批量删除归档')) {
      issues.push('clicking 批量删除归档 did not open confirmation modal')
    } else {
      const confirmBtn = Array.from(confirmModal.querySelectorAll('button')).find(b => b.textContent.includes('确认移入回收站'))
      confirmBtn?.click()
      await waitForBatch()
    }
    if (document.querySelectorAll('.topic-feed .topic-row').length !== 2) {
      issues.push('expected 2 active rows remaining after batch delete of 2 items, got ' + document.querySelectorAll('.topic-feed .topic-row').length)
    }

    // 窄屏下展开左侧导航进入「已删除」回收站做批量恢复
    const mobileToggle = document.querySelector('.topic-period-mobile-toggle')
    if (mobileToggle && getComputedStyle(mobileToggle).display !== 'none' && !document.querySelector('.topic-period-nav.is-mobile-open')) {
      mobileToggle.click()
      await sleep(40)
    }
    const deletedNavBtn = Array.from(document.querySelectorAll('.topic-period-extra .topic-period-item')).find(b => b.textContent.includes('已删除'))
    deletedNavBtn?.click()
    await sleep(60)
    if (document.querySelectorAll('.topic-feed .topic-row').length !== 2) {
      issues.push('expected 2 rows in 已删除 recycle bin, got ' + document.querySelectorAll('.topic-feed .topic-row').length)
    }
    document.querySelector('#topic-select-all')?.click()
    await sleep(40)
    const batchRestoreBtn = Array.from(document.querySelectorAll('.topic-batch-actions button')).find(b => b.textContent.includes('批量恢复'))
    if (!batchRestoreBtn) {
      issues.push('missing 批量恢复 button in recycle bin')
    } else {
      batchRestoreBtn.click()
      await waitForBatch()
    }
    const weekTabBtn = Array.from(document.querySelectorAll('.topic-period-modes button')).find(b => b.textContent.includes('按周表'))
    weekTabBtn?.click()
    await sleep(60)
    if (document.querySelectorAll('.topic-feed .topic-row').length !== 4) {
      issues.push('expected 4 rows restored after batch restore, got ' + document.querySelectorAll('.topic-feed .topic-row').length)
    }

    // 7. 核验视频播放窗 .topic-player-dialog 层级高于 .topic-player-overlay（不被毛玻璃遮罩盖在底下）
    document.querySelector('#topic-ref-playable-1')?.click()
    await sleep(60)
    const playInDetailBtn = Array.from(document.querySelectorAll('.topic-detail button')).find(b => b.textContent.includes('播放已存视频') || b.textContent.includes('站内预览播放'))
    if (!playInDetailBtn) {
      issues.push('missing play button in detail modal for playable card')
    } else {
      playInDetailBtn.click()
      await sleep(70)
      const playerDialog = document.querySelector('.topic-player-dialog')
      const playerOverlay = document.querySelector('.topic-player-overlay')
      if (!playerDialog || !playerOverlay) {
        issues.push('player dialog or overlay did not render')
      } else {
        const dz = Number(getComputedStyle(playerDialog).zIndex) || 0
        const oz = Number(getComputedStyle(playerOverlay).zIndex) || 0
        if (!(dz > oz)) {
          issues.push('topic-player-dialog z-index (' + dz + ') must be strictly greater than overlay z-index (' + oz + ')')
        }
        const closeBtn = playerDialog.querySelector('.topic-player-side-close')
        const sidebarEl = playerDialog.querySelector('.topic-player-sidebar')
        for (const targetEl of [closeBtn, sidebarEl].filter(Boolean)) {
          const r = targetEl.getBoundingClientRect()
          const hit = document.elementFromPoint(Math.round(r.left + r.width / 2), Math.round(r.top + Math.min(24, r.height / 2)))
          if (!hit || !playerDialog.contains(hit)) {
            issues.push('topic-player-dialog interactive control occluded by overlay: ' + (hit?.className || hit?.tagName))
          }
        }
        closeBtn?.click()
        await sleep(50)
      }
    }

    if (document.documentElement.scrollWidth > window.innerWidth + 1) {
      issues.push('horizontal overflow detected at width ' + window.innerWidth + ': scrollW=' + document.documentElement.scrollWidth)
    }
    window.navigationIssues = issues
  `)

  for (const width of [1440, 1200, 1024, 390, 320]) {
    serverItems = makeInitialItems()
    rev = 1
    const url = `http://127.0.0.1:${server.address().port}/#topics`
    const { stdout } = await run(runner, [url, checkScript, String(width)])
    assert.deepEqual(JSON.parse(stdout), [], `width ${width} failed: ${stdout}`)
  }
})
