import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { build } from 'vite'

import {
  TOPIC_SOURCE_FILTER_OPTIONS,
  classifyTopicSourceMethod,
  computeToggledTopicFavorites,
  isTopicFavorited,
  matchesTopicSourceChannel,
  mergeTopicFavoritePairLists,
  normalizePlatformFilterValue,
  normalizeTopicSourceFilterValue,
  sortPlatformFilterOptions,
  sourceLabel,
  topicPlatformFilterLabel,
  topicWeekStart,
} from '../src/topic-week.js'
import { mergeTopicsLibrarySnapshot } from '../src/page-data.js'

const run = promisify(execFile)

test('平台筛选合并（GitHub/HelloGitHub 与 小红书视频/图文）及 5 类入库来源正交映射与旧值兼容', () => {
  const ghCard = {
    url: 'https://github.com/vercel/ai',
    sourcePlatform: 'github',
    mediaType: 'repo',
    topicSource: 'weekly_hot',
    captureMode: 'trending_weekly',
    sourceChannel: 'open_source',
  }
  const hgCard = {
    url: 'https://hellogithub.com/repository/demo/repo',
    sourcePlatform: 'hellogithub',
    mediaType: 'repo',
    topicSource: 'weekly_hot',
    captureMode: 'trending_weekly',
    sourceChannel: 'open_source',
  }
  const xhsVideoCard = {
    url: 'https://www.xiaohongshu.com/explore/67a000000000000000000001',
    sourcePlatform: 'xiaohongshu',
    topicSource: 'weekly_hot',
    captureMode: 'weekly_search',
  }
  const xhsImageCard = {
    url: 'https://www.xiaohongshu.com/explore/67a000000000000000000002',
    sourcePlatform: '小红书图文',
    mediaType: 'image',
    favoriteTheme: 'AI工作流',
    topicSource: 'favorite_sync',
    captureMode: 'favorite_sync',
  }
  const ytFavCard = {
    url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    sourcePlatform: 'youtube',
    topicSource: 'favorite_sync',
    captureMode: 'favorite_sync',
    sourceChannel: 'youtube_favorites',
  }
  const ytFeedCard = {
    url: 'https://www.youtube.com/watch?v=abc12345678',
    sourcePlatform: 'youtube',
    topicSource: 'weekly_hot',
    captureMode: 'feed_scroll',
    sourceChannel: 'youtube_feed',
  }
  const ovFeedCard = {
    url: 'https://www.instagram.com/reel/AbCdEf12/',
    sourcePlatform: 'instagram',
    topicSource: 'weekly_hot',
    captureMode: 'overseas_feed',
    sourceChannel: 'overseas_feed',
  }
  const manualCard = {
    url: 'https://www.bilibili.com/video/BV1demo12345',
    sourcePlatform: 'bilibili',
    recommendations: [{ author: '黄白', text: '开头节奏很有借鉴意义' }],
  }

  // 1) 平台筛选归并：HelloGitHub 与 GitHub 均归为 GitHub（卡片角标仍保留 HelloGitHub 具体出处）；小红书图文与视频均归为 小红书
  assert.equal(sourceLabel(hgCard.url, hgCard), 'HelloGitHub')
  assert.equal(sourceLabel(ghCard.url, ghCard), 'GitHub')
  assert.equal(topicPlatformFilterLabel(hgCard), 'GitHub')
  assert.equal(topicPlatformFilterLabel(ghCard), 'GitHub')
  assert.equal(sourceLabel(xhsImageCard.url, xhsImageCard), '小红书')
  assert.equal(topicPlatformFilterLabel(xhsVideoCard), '小红书')
  assert.equal(topicPlatformFilterLabel(xhsImageCard), '小红书')
  assert.equal(normalizePlatformFilterValue('HelloGitHub'), 'GitHub')
  assert.equal(normalizePlatformFilterValue('GitHub 周榜'), 'GitHub')
  assert.equal(normalizePlatformFilterValue('小红书图文'), '小红书')
  assert.equal(normalizePlatformFilterValue('小红书视频'), '小红书')
  assert.deepEqual(
    sortPlatformFilterOptions(['HelloGitHub', 'GitHub', '小红书图文', '小红书', 'YouTube']),
    ['小红书', 'YouTube', 'GitHub'],
  )

  // 2) 入库来源 5 类纯净方式精确互斥划分
  assert.deepEqual(
    TOPIC_SOURCE_FILTER_OPTIONS.map(o => o.label),
    ['关键词搜索', '推荐流刷流', '点赞与收藏', '榜单与定点追更', '人工收录'],
  )
  assert.equal(classifyTopicSourceMethod(xhsVideoCard), 'keyword_search')
  assert.equal(classifyTopicSourceMethod(ytFeedCard), 'feed_browse')
  assert.equal(classifyTopicSourceMethod(ovFeedCard), 'feed_browse')
  assert.equal(classifyTopicSourceMethod(xhsImageCard), 'favorites')
  assert.equal(classifyTopicSourceMethod(ytFavCard), 'favorites')
  assert.equal(classifyTopicSourceMethod(ghCard), 'leaderboard_watch')
  assert.equal(classifyTopicSourceMethod(hgCard), 'leaderboard_watch')
  assert.equal(classifyTopicSourceMethod(manualCard), 'manual')

  // 3) 旧值 URL / 状态平滑映射
  assert.equal(normalizeTopicSourceFilterValue('weekly_hot'), 'keyword_search')
  assert.equal(normalizeTopicSourceFilterValue('overseas_hot'), 'keyword_search')
  assert.equal(normalizeTopicSourceFilterValue('domestic_hot'), 'keyword_search')
  assert.equal(normalizeTopicSourceFilterValue('youtube_search'), 'keyword_search')
  assert.equal(normalizeTopicSourceFilterValue('overseas_feed'), 'feed_browse')
  assert.equal(normalizeTopicSourceFilterValue('youtube_feed'), 'feed_browse')
  assert.equal(normalizeTopicSourceFilterValue('favorite_sync'), 'favorites')
  assert.equal(normalizeTopicSourceFilterValue('youtube_favorites'), 'favorites')
  assert.equal(normalizeTopicSourceFilterValue('open_source'), 'leaderboard_watch')
  assert.equal(normalizeTopicSourceFilterValue('youtube_target'), 'leaderboard_watch')
  assert.equal(normalizeTopicSourceFilterValue('manual'), 'manual')
  assert.equal(normalizeTopicSourceFilterValue('unknown_legacy_value'), '')

  // 4) 正交组合筛选（如 平台：YouTube + 来源：点赞与收藏 仅命中 ytFavCard）
  const all = [ghCard, hgCard, xhsVideoCard, xhsImageCard, ytFavCard, ytFeedCard, ovFeedCard, manualCard]
  const ytFavFiltered = all.filter(it => topicPlatformFilterLabel(it) === 'YouTube' && matchesTopicSourceChannel(it, 'favorites'))
  assert.deepEqual(ytFavFiltered, [ytFavCard])
  const ghFiltered = all.filter(it => topicPlatformFilterLabel(it) === 'GitHub')
  assert.deepEqual(ghFiltered, [ghCard, hgCard])
  const leaderboardFiltered = all.filter(it => matchesTopicSourceChannel(it, 'leaderboard_watch'))
  assert.deepEqual(leaderboardFiltered, [ghCard, hgCard])
})

test('收藏切换修复：兼容历史错位空 favoriteIds、幂等目标态、轻量 compact 回执合并与真实落盘持久化', async () => {
  const actorHb = { id: 'u-hb-real', name: '黄白' }
  const actorZy = { id: 'u-zy-real', name: '正源' }
  const actorSameName = { id: 'u-other-hb', name: '黄白' }

  // 1) 历史迁移错位数据（favorites 含名字但 favoriteIds 为空数组 [] 或空占位 ['']）必须能被正常识别并成功取消收藏
  const desyncedCard = { id: 'c1', favorites: ['黄白'], favoriteIds: [] }
  assert.equal(isTopicFavorited(desyncedCard, actorHb), true)
  const unfavRes = computeToggledTopicFavorites(desyncedCard, actorHb)
  assert.equal(unfavRes.favorited, false)
  assert.deepEqual(unfavRes.favorites, [])
  assert.deepEqual(unfavRes.favoriteIds, [])
  assert.equal(isTopicFavorited({ ...desyncedCard, ...unfavRes }, actorHb), false)

  // 2) 同名不同账号 ID 严格隔离，合并卡片不破坏索引对齐
  const favByHb = computeToggledTopicFavorites({ id: 'c2', favorites: [] }, actorHb, true)
  assert.equal(isTopicFavorited(favByHb, actorHb), true)
  assert.equal(isTopicFavorited(favByHb, actorSameName), false)
  const mergedPairs = mergeTopicFavoritePairLists(
    { favorites: ['黄白'], favoriteIds: [''] },
    { favorites: ['正源'], favoriteIds: ['u-zy-real'] },
  )
  assert.equal(mergedPairs.favorites.length, mergedPairs.favoriteIds.length)
  assert.equal(isTopicFavorited(mergedPairs, actorHb), true)
  assert.equal(isTopicFavorited(mergedPairs, actorZy), true)

  // 3) mergeTopicsLibrarySnapshot 支持 compact 单卡增量更新
  const snap0 = {
    revision: 10,
    items: [
      { id: 'c1', title: '卡一', favorites: [], favoriteIds: [] },
      { id: 'c2', title: '卡二', favorites: [], favoriteIds: [] },
    ],
  }
  const snap1 = mergeTopicsLibrarySnapshot(snap0, {
    ok: true,
    compact: true,
    id: 'c1',
    favorited: true,
    item: { id: 'c1', title: '卡一', favorites: ['黄白'], favoriteIds: ['u-hb-real'], itemRevision: 2 },
    revision: 11,
  })
  assert.equal(snap1.revision, 11)
  assert.equal(isTopicFavorited(snap1.items[0], actorHb), true)
  assert.equal(isTopicFavorited(snap1.items[1], actorHb), false)

  // 4) 真实服务端 HTTP 落盘与二次读取验证
  const dataDir = await mkdtemp(join(tmpdir(), 'vf-t01-fav-srv-'))
  const prevEnv = {
    WORKBENCH_DATA: process.env.WORKBENCH_DATA,
    VF_DISABLE_ASYNC_ENRICH: process.env.VF_DISABLE_ASYNC_ENRICH,
  }
  process.env.WORKBENCH_DATA = dataDir
  process.env.VF_DISABLE_ASYNC_ENRICH = '1'
  const { api } = await import('../server.mjs')
  const { closeDatabase } = await import('../db.mjs')
  const server = createServer((req, res) => api(req, res))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`

  try {
    const reg = await fetch(`${base}/api/workbench`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'account.register',
        input: { name: '黄白', email: 't01-fav@test.local', password: 'password123' },
      }),
    })
    assert.equal(reg.status, 200)
    const cookie = (reg.headers.get('set-cookie') || '').split(';')[0]
    const post = async (action, input) => {
      const r = await fetch(`${base}/api/workbench`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ action, input }),
      })
      return { status: r.status, body: await r.json() }
    }

    const added = await post('topics.add', {
      category: '参考',
      url: 'https://www.bilibili.com/video/BV1t01FavTest',
      title: '收藏持久化实测卡片',
      recommendation: '开头视觉很有冲击力',
    })
    assert.equal(added.status, 200)
    const cardId = added.body.collectedId

    const favOn = await post('topics.favorite', { id: cardId, favorited: true, compact: true })
    assert.equal(favOn.status, 200)
    assert.equal(favOn.body.compact, true)
    assert.equal(favOn.body.favorited, true)
    assert.equal(favOn.body.items, undefined, 'compact 模式不应返回全量 items 大包')
    assert.deepEqual(favOn.body.item.favorites, ['黄白'])

    // 幂等重复点击 favorited: true 保持已收藏不回弹
    const favOnRepeat = await post('topics.favorite', { id: cardId, favorited: true, compact: true })
    assert.equal(favOnRepeat.body.favorited, true)

    // 模拟刷新页面重新 GET /api/workbench?topics=1 验证持久化
    const reloaded = await (await fetch(`${base}/api/workbench?topics=1`, { headers: { Cookie: cookie } })).json()
    const reloadedCard = reloaded.items.find(x => x.id === cardId)
    assert.deepEqual(reloadedCard.favorites, ['黄白'])

    const favOff = await post('topics.favorite', { id: cardId, favorited: false, compact: true })
    assert.equal(favOff.body.favorited, false)
    assert.deepEqual(favOff.body.item.favorites, [])
  } finally {
    await new Promise(resolve => server.close(resolve))
    closeDatabase(dataDir)
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    await rm(dataDir, { recursive: true, force: true }).catch(() => {})
  }
})

test('WebKit 多宽度实机校验：时间下拉框与筛选展开、平台与来源合并正交筛选、右侧详情/编辑合一弹窗及收藏即时联动', { skip: process.platform !== 'darwin' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vf-t01-webkit-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const user = { id: 'u-hb', name: '黄白', username: 'hb@vf.test', role: 'admin', isSuperAdmin: true }
  const nowIso = new Date().toISOString()
  const curWk = topicWeekStart(new Date())

  let serverItems = [
    {
      id: 'ref-gh-1',
      url: 'https://github.com/vercel/ai',
      sourcePlatform: 'github',
      mediaType: 'repo',
      category: '参考',
      topicSource: 'weekly_hot',
      captureMode: 'trending_weekly',
      sourceChannel: 'open_source',
      title: 'Vercel AI SDK 开源工具包',
      longDescription: '提供统一多模型流式调用与结构化输出能力。',
      likes: 12800,
      owner: { id: 'weekly-hot', name: 'AI' },
      createdAt: nowIso,
      weekStart: curWk,
      favorites: [],
      favoriteIds: [],
      comments: [],
      recommendations: [],
    },
    {
      id: 'ref-hg-2',
      url: 'https://hellogithub.com/repository/demo/cool-tool',
      sourcePlatform: 'hellogithub',
      mediaType: 'repo',
      category: '参考',
      topicSource: 'weekly_hot',
      captureMode: 'trending_weekly',
      sourceChannel: 'open_source',
      title: 'HelloGitHub 精选开源桌面效率神器',
      longDescription: '轻量跨平台快捷启动器，开箱即用。',
      likes: 5600,
      owner: { id: 'weekly-hot', name: 'AI' },
      createdAt: nowIso,
      weekStart: curWk,
      favorites: [],
      favoriteIds: [],
      comments: [],
      recommendations: [],
    },
    {
      id: 'ref-xhs-vid-3',
      url: 'https://www.xiaohongshu.com/explore/67a000000000000000000101',
      sourcePlatform: 'xiaohongshu',
      category: '参考',
      topicSource: 'weekly_hot',
      captureMode: 'weekly_search',
      title: '小红书视频：三分钟讲清分镜光线控制',
      longDescription: '通过三组实拍与生成画面对比讲解侧逆光提示词写法。',
      likes: 8900,
      owner: { id: 'weekly-hot', name: 'AI' },
      createdAt: nowIso,
      weekStart: curWk,
      favorites: [],
      favoriteIds: [],
      comments: [],
      recommendations: [],
    },
    {
      id: 'ref-xhs-img-4',
      url: 'https://www.xiaohongshu.com/explore/67a000000000000000000102',
      sourcePlatform: '小红书图文',
      mediaType: 'image',
      category: '参考',
      favoriteTheme: 'AI提示词',
      topicSource: 'favorite_sync',
      captureMode: 'favorite_sync',
      title: '小红书图文：十组超实用写实人像光影词卡',
      longDescription: '整理了室内自然光与柔和侧光的十组可直接套用词卡。',
      likes: 15200,
      owner: user,
      createdAt: nowIso,
      weekStart: curWk,
      favorites: [],
      favoriteIds: [],
      comments: [],
      recommendations: [],
    },
    {
      id: 'ref-yt-fav-5',
      url: 'https://www.youtube.com/watch?v=ytFavDemo001',
      sourcePlatform: 'youtube',
      category: '参考',
      topicSource: 'favorite_sync',
      captureMode: 'favorite_sync',
      sourceChannel: 'youtube_favorites',
      title: 'YouTube 收藏长视频：完整三维场景搭建拆解',
      longDescription: '从零演示三维资产导入与镜头推进节奏设计。',
      likes: 23000,
      owner: { id: 'weekly-hot', name: 'AI' },
      createdAt: nowIso,
      weekStart: curWk,
      favorites: [],
      favoriteIds: [],
      comments: [],
      recommendations: [],
    },
  ]
  let rev = 1

  const { output } = await build({ logLevel: 'error', publicDir: false, build: { write: false } })
  const files = new Map(output.map(f => [f.fileName, f]))

  const server = createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://127.0.0.1')
    res.setHeader('Cache-Control', 'no-store')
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
          const target = serverItems.find(x => x.id === body.input?.id)
          const next = computeToggledTopicFavorites(target, user, body.input?.favorited)
          target.favorites = next.favorites
          target.favoriteIds = next.favoriteIds || []
          target.itemRevision = (target.itemRevision || 1) + 1
          rev++
          res.end(JSON.stringify({ ok: true, compact: true, id: target.id, favorited: next.favorited, item: target, revision: rev }))
          return
        }
        if (body.action === 'topics.update') {
          const target = serverItems.find(x => x.id === body.input?.id)
          Object.assign(target, body.input)
          target.itemRevision = (target.itemRevision || 1) + 1
          rev++
          res.end(JSON.stringify({ items: serverItems, revision: rev }))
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
    res.end(JSON.stringify({ currentAccount: user, members: [user], projects: [], stages: [], revision: 1 }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())

  const runner = join(dir, 'runner')
  const toolsSDK = '/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk'
  const sdk = process.env.SDKROOT || (existsSync(toolsSDK) ? toolsSDK : (await run('xcrun', ['--show-sdk-path'])).stdout.trim())
  await run('clang', ['-isysroot', sdk, '-fobjc-arc', '-framework', 'Cocoa', '-framework', 'WebKit', 'tests/browser/WebKit.m', '-o', runner])

  const checkScript = join(dir, 'check-t01.js')
  await writeFile(checkScript, `
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const issues = []
    while (!document.querySelector('.topic-toolbar')) await sleep(25)
    await sleep(60)

    // 时间与收藏统一入口；默认只显示本周选择，不占用侧栏。
    const periodSelect = document.querySelector('.topic-period-select')
    const periodOptions = Array.from(periodSelect?.options || []).map(o => o.value)
    if (!periodSelect?.selectedOptions[0]?.textContent.includes('本周') ||
        !['week:all','month:all','favorites','deleted'].every(value => periodOptions.includes(value))) {
      issues.push('missing current week or archive options: ' + JSON.stringify(periodOptions))
    }
    const periodRect = periodSelect?.getBoundingClientRect()
    if (!periodRect || periodRect.width < 100 || periodRect.right > window.innerWidth + 1) {
      issues.push('time picker is clipped or too narrow')
    }
    if (document.querySelector('.topic-collect-form')?.getBoundingClientRect().height ||
        document.querySelector('.weekly-brief-card')) issues.push('entry and brief must start collapsed')
    if (!document.querySelector('.topic-result-bar')?.textContent.includes('共 5 条')) {
      issues.push('initial result count must include all five references')
    }

    // 2. 核验卡片底部不再有零散的「详情」「编辑」按钮，统一移入右侧 .topic-row-side
    if (document.querySelector('.topic-row-foot .topic-icon-btn, .topic-row-actions')) {
      issues.push('scattered bottom 详情/编辑 buttons still rendered in .topic-row-foot')
    }
    const firstRow = document.querySelector('.topic-row')
    const sideDetailBtn = firstRow?.querySelector('.topic-row-side .topic-side-btn.is-detail')
    if (!sideDetailBtn || !sideDetailBtn.textContent.includes('详情 / 编辑')) {
      issues.push('missing unified 详情 / 编辑 button in .topic-row-side')
    }

    // 3. 核验「平台筛选」已合并 GitHub/HelloGitHub -> GitHub，小红书视频/图文 -> 小红书
    const filtersBtn = document.querySelector('.topic-primary-filters > button[aria-expanded]')
    if (filtersBtn?.getAttribute('aria-expanded') !== 'false') issues.push('secondary filters should start closed')
    filtersBtn?.click()
    await sleep(40)
    const platSel = document.querySelector('select[aria-label="平台筛选"]')
    const platValues = Array.from(platSel?.options || []).map(o => o.value)
    if (!platValues.includes('GitHub') || platValues.includes('HelloGitHub')) {
      issues.push('platform filter failed to merge HelloGitHub into GitHub: ' + JSON.stringify(platValues))
    }
    if (!platValues.includes('小红书') || platValues.includes('小红书图文') || platValues.includes('小红书视频')) {
      issues.push('platform filter failed to merge Xiaohongshu variants: ' + JSON.stringify(platValues))
    }

    // 4. 核验「入库来源筛选」精简为 5 类纯净入库方式 + 正交组合筛选
    const srcSel = document.querySelector('select[aria-label="入库来源筛选"]')
    const srcValues = Array.from(srcSel?.options || []).map(o => o.value)
    if (JSON.stringify(srcValues) !== JSON.stringify(['', 'keyword_search', 'feed_browse', 'favorites', 'leaderboard_watch', 'manual'])) {
      issues.push('source filter options mismatch: ' + JSON.stringify(srcValues))
    }
    platSel.value = 'GitHub'
    platSel.dispatchEvent(new Event('change', { bubbles: true }))
    await sleep(40)
    if (document.querySelectorAll('.topic-row').length !== 2) {
      issues.push('GitHub platform filter should show 2 cards (GitHub + HelloGitHub), got ' + document.querySelectorAll('.topic-row').length)
    }
    platSel.value = '小红书'
    platSel.dispatchEvent(new Event('change', { bubbles: true }))
    await sleep(40)
    if (document.querySelectorAll('.topic-row').length !== 2) {
      issues.push('小红书 platform filter should show 2 cards (video + image), got ' + document.querySelectorAll('.topic-row').length)
    }
    platSel.value = 'YouTube'
    platSel.dispatchEvent(new Event('change', { bubbles: true }))
    srcSel.value = 'favorites'
    srcSel.dispatchEvent(new Event('change', { bubbles: true }))
    await sleep(40)
    if (document.querySelectorAll('.topic-row').length !== 1) {
      issues.push('orthogonal YouTube + 点赞与收藏 filter should show 1 card, got ' + document.querySelectorAll('.topic-row').length)
    }
    filtersBtn.click()
    await sleep(40)
    if (!filtersBtn.textContent.includes('1') || document.querySelector('.topic-more-filters')) {
      issues.push('active secondary filter count should remain visible when closed')
    }
    const clearBtn = Array.from(document.querySelectorAll('.topic-result-bar button')).find(b => b.textContent.includes('清空筛选'))
    clearBtn?.click()
    await sleep(40)
    if (srcSel.value !== '' || document.querySelectorAll('.topic-row').length !== 5) {
      issues.push('clear filters must restore all five references')
    }

    // 5. 仅在 1440px 下执行有状态写操作（收藏点击即时切换 + 我的收藏库计数同步 + 右侧「详情 / 编辑」同一弹窗内切换编辑并保存）
    if (window.innerWidth === 1440) {
      const favCount = () => Number(document.querySelector('.topic-period-select option[value="favorites"]')?.textContent.split('·').at(-1))
      const beforeFavCount = favCount()
      const favBtn = document.querySelector('.topic-row .topic-row-side .topic-side-btn[aria-pressed]')
      if (!favBtn || favBtn.getAttribute('aria-pressed') !== 'false') {
        issues.push('initial favorite button state unexpected')
      } else {
        favBtn.click()
        await sleep(80)
        const updatedBtn = document.querySelector('.topic-row .topic-row-side .topic-side-btn[aria-pressed]')
        if (updatedBtn?.getAttribute('aria-pressed') !== 'true' || !updatedBtn.textContent.includes('已收藏')) {
          issues.push('clicking favorite button did not switch to 已收藏')
        }
        const afterFavCount = favCount()
        if (afterFavCount !== beforeFavCount + 1) {
          issues.push('我的收藏库 count did not increment: ' + beforeFavCount + ' -> ' + afterFavCount)
        }
      }

      // 点击右侧「详情 / 编辑」打开合一弹窗 -> 切换「编辑信息」修改标题并保存 -> 自动回到同一弹窗详情态且无第二个弹窗叠加
      document.querySelector('.topic-row .topic-row-side .topic-side-btn.is-detail')?.click()
      await sleep(60)
      const modal = document.querySelector('.topic-detail')
      if (!modal) {
        issues.push('clicking 详情 / 编辑 did not open .topic-detail modal')
      } else {
        const h2Rect = modal.querySelector('.dialog-head h2')?.getBoundingClientRect()
        const closeRect = modal.querySelector('.dialog-close')?.getBoundingClientRect()
        if (h2Rect && closeRect && parseFloat(getComputedStyle(modal.querySelector('.dialog-head h2')).paddingRight) < 30) {
          issues.push('detail dialog h2 missing right padding guard for close button')
        }
        const editTab = Array.from(modal.querySelectorAll('.topic-detail-mode-tabs button[role="tab"]'))
          .find(b => b.textContent.includes('编辑信息'))
        if (!editTab) {
          issues.push('missing 编辑信息 tab inside unified .topic-detail modal')
        } else {
          editTab.click()
          await sleep(40)
          if (document.querySelectorAll('[role="dialog"]').length !== 1) {
            issues.push('editing should stay inside single unified dialog, found ' + document.querySelectorAll('[role="dialog"]').length)
          }
          const form = modal.querySelector('form.topic-edit-form')
          const titleInput = form?.querySelector('input')
          if (!titleInput) {
            issues.push('missing title input inside unified modal edit form')
          } else {
            const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
            nativeSetter.call(titleInput, '已合并弹窗内直接编辑保存的新标题')
            titleInput.dispatchEvent(new Event('input', { bubbles: true }))
            await sleep(30)
            form.querySelector('button[type="submit"]')?.click()
            await sleep(80)
            if (!modal.innerText.includes('已合并弹窗内直接编辑保存的新标题') || !modal.innerText.includes('修改已保存')) {
              issues.push('unified modal did not reflect saved title immediately in detail view')
            }
          }
        }
        modal.querySelector('.dialog-close')?.click()
        await sleep(40)
      }
    }

    if (document.documentElement.scrollWidth > window.innerWidth + 1) {
      issues.push('horizontal overflow at width ' + window.innerWidth)
    }
    window.navigationIssues = issues
  `)

  const port = server.address().port
  for (const width of [1440, 1200, 1024, 390, 320]) {
    const { stdout } = await run(runner, [`http://127.0.0.1:${port}/#topics`, checkScript, String(width)])
    assert.deepEqual(JSON.parse(stdout), [], `width ${width}: ${stdout}`)
  }

  // 验证服务端内存持久化的数据确实保留了收藏与标题编辑（刷新后依然生效）
  assert.deepEqual(serverItems[0].favorites, ['黄白'])
  assert.equal(serverItems[0].title, '已合并弹窗内直接编辑保存的新标题')
})
