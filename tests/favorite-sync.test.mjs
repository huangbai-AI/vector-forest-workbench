import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  FAVORITE_MIN_LIKES,
  FAVORITE_PUBLISH_WINDOW_OPTIONS,
  canonicalPostKey,
  favoriteKey,
  favoriteStart,
  favoriteTheme,
  parseFavoriteLikes,
  resolveFavoriteSinceDate,
  screenFavorite,
} from '../src/favorite-rules.js'
import { shanghaiDate } from '../src/topic-week.js'

const dy = '8000000000000000004'
const xhs = '000000000000000000000003'
const xhsImg = '000000000000000000000008'
const row = { sourcePostId: 'douyin:' + dy, type: 'video', likes: 3600, title: '用 Claude 做一个会动的网页', publishedAt: '2026-07-01' }

test('D3：个人主动收藏不设点赞数门槛，按原帖发布日期与6大AI分类筛选，放开小红书图文笔记并支持“不过滤主题关键词”开关', () => {
  assert.deepEqual(FAVORITE_MIN_LIKES, { douyin: 0, xiaohongshu: 0 })
  assert.equal(parseFavoriteLikes('1.2M'), 1200000)
  assert.equal(parseFavoriteLikes('赞'), 0)
  assert.equal(parseFavoriteLikes('抢首赞'), 0)
  assert.equal(parseFavoriteLikes(0), 0)
  assert.equal(parseFavoriteLikes('1,999'), 1999)
  assert.equal(parseFavoriteLikes('2000+'), 2000)
  assert.equal(parseFavoriteLikes('0.2万'), 2000)
  assert.equal(parseFavoriteLikes('1.2万+'), 12000)
  assert.equal(parseFavoriteLikes(-5), null)
  assert.ok(Object.is(parseFavoriteLikes(-0), 0))
  assert.equal(parseFavoriteLikes('1'.repeat(308) + '万'), null)
  assert.equal(parseFavoriteLikes(1e20), null)
  assert.equal(parseFavoriteLikes(NaN), null)
  assert.equal(parseFavoriteLikes('unknown'), null)

  assert.equal(favoriteStart('2026-10-29'), '2026-07-01')
  assert.equal(favoriteStart('2027-01-01'), '2026-10-01')
  assert.deepEqual(FAVORITE_PUBLISH_WINDOW_OPTIONS.map(o => o.value), ['3m', '30d', '7d', 'all'])
  assert.equal(resolveFavoriteSinceDate('2026-10-29'), '2026-07-01')
  assert.equal(resolveFavoriteSinceDate('2026-10-29', { publishWindow: '3m' }), '2026-07-01')
  assert.equal(resolveFavoriteSinceDate('2026-10-29', { publishWindow: '30d' }), '2026-09-29')
  assert.equal(resolveFavoriteSinceDate('2026-10-29', { publishWindow: '7d' }), '2026-10-22')
  assert.equal(resolveFavoriteSinceDate('2026-10-29', { publishWindow: 'all' }), '')
  assert.equal(resolveFavoriteSinceDate('2026-10-29', { noDateLimit: true }), '')
  assert.equal(resolveFavoriteSinceDate('2026-10-29', { sinceDate: '' }), '')
  assert.equal(resolveFavoriteSinceDate('2026-10-29', { sinceDate: null }), '')
  assert.equal(resolveFavoriteSinceDate('2026-10-29', { sinceDate: '2025-01-15' }), '2025-01-15')
  const screen = (changes, opts) => screenFavorite({ ...row, ...changes }, '2026-10-29', opts)
  assert.ok(screen({}).theme)
  // 支持自定义发布时间范围与 minLikesByPlatform: { douyin: 0, xiaohongshu: 0 }
  assert.equal(screen({ publishedAt: '2026-06-30' }, { publishWindow: 'all', minLikesByPlatform: { douyin: 0, xiaohongshu: 0 }, likes: 0 }).theme, 'VibeCoding教程')
  assert.equal(screen({ publishedAt: '2025-03-10' }, { sinceDate: '', likes: 0 }).theme, 'VibeCoding教程')
  assert.equal(screen({ publishedAt: '2026-10-10' }, { publishWindow: '7d' }).skip, 'old')
  assert.equal(screen({ publishedAt: '2026-10-24' }, { publishWindow: '7d' }).theme, 'VibeCoding教程')
  assert.equal(screen({ likes: 50 }, { minLikesByPlatform: { douyin: 100, xiaohongshu: 0 } }).skip, 'low_likes')
  assert.equal(screen({ likes: 0 }, { minLikes: 2000, minLikesByPlatform: { douyin: 0, xiaohongshu: 0 } }).likes, 0)
  // 个人主动收藏默认不卡点赞数（含 0 赞、低赞及未返回点赞数）
  assert.equal(screen({ likes: 0 }).likes, 0)
  assert.equal(screen({ likes: '赞' }).likes, 0)
  assert.equal(screen({ likes: 15 }).likes, 15)
  assert.equal(screen({ likes: 1999 }).likes, 1999)
  assert.equal(screen({ likes: undefined }).theme, 'VibeCoding教程')
  assert.equal(screen({ likes: null }).theme, 'VibeCoding教程')
  assert.equal(screen({ likes: '1'.repeat(308) + '万' }).likes, undefined)
  // 显式指定 minLikes > 0 时仍支持按门槛校验
  assert.equal(screen({ likes: 1999 }, { minLikes: 2000 }).skip, 'low_likes')
  assert.equal(screen({ likes: undefined }, { minLikes: 2000 }).skip, 'unknown')
  assert.ok(screen({ publishedAt: '2026-10-29' }).theme)
  assert.equal(screen({ publishedAt: '2026-06-30' }).skip, 'old')
  for (const publishedAt of ['2026-10-30', '2026-09-31', undefined, '']) {
    assert.equal(screen({ publishedAt, collectedOn: '2026-10-28' }).skip, 'unknown')
  }
  // 抖音仍要求视频；小红书允许 normal / image 图文笔记（含低赞图文）
  assert.equal(screen({ type: 'normal' }).skip, 'invalid')
  const redImageNote = screen({ sourcePostId: 'xiaohongshu:' + xhsImg, type: 'normal', title: 'ComfyUI 工作流排版拆解图', likes: '68' })
  assert.equal(redImageNote.theme, 'AIGC教程')
  assert.equal(redImageNote.mediaType, 'image')
  assert.equal(redImageNote.likes, 68)
  assert.equal(screen({ likes: '2000+' }).likes, 2000)

  // 严格覆盖全部 6 大分类命中
  assert.equal(favoriteTheme('Seedance 2.5 首尾帧文生视频教程'), 'AIGC教程')
  assert.equal(favoriteTheme('普通照片变高级印刷质感海报设计'), '设计教程')
  assert.equal(favoriteTheme('用 Claude Code 写一个 3D 视差网站'), 'VibeCoding教程')
  assert.equal(favoriteTheme('飞书自动化工作流批量整理发票与会议纪要'), 'AI办公教程')
  assert.equal(favoriteTheme('OpenAI 最新大模型智能体实测'), 'AI内容')
  assert.equal(favoriteTheme('分享一个反直觉的 AI 创意邪修玩法'), '其他灵感')

  // 开启 skipThemeFilter 时，非六大固定词的个人收藏（不限点赞数）归入 其他灵感
  assert.equal(screen({ title: '极简桌面灯光布置灵感', likes: 12 }).skip, 'unrelated')
  assert.equal(screen({ title: '极简桌面灯光布置灵感', likes: 12 }, { skipThemeFilter: true }).theme, '其他灵感')
  assert.equal(screen({ sourcePostId: 'x:' + dy }).skip, 'invalid')
})

test('仅允许明确 AI 六大方向的标题、标签和正文，剔除纯影视剧、泛娱乐与免责声明误命中', () => {
  for (const title of ['ＡＩ设计', 'AI工具', 'AIGC', '电影分镜', 'Web Coding', 'VibeCoding', '小程序开发', 'AI教程', 'ComfyUI 节点', 'Blender 材质']) {
    assert.ok(favoriteTheme(title), title)
  }
  for (const title of ['咖啡拉花教程', 'rainy day', 'Taiwan', '旅行日常', '普通设计教程', '春节档电影影评', '悬疑电视剧解说', '霸总短剧推荐', 'AI换脸免责声明：本作品不含AI生成内容']) {
    assert.equal(favoriteTheme(title), '', title)
  }
  assert.ok(screenFavorite({ ...row, title: '实战记录', description: '#视频特效' }, '2026-10-02').theme)
})

test('不同链接、多平台分享参数统一为原帖唯一 ID', () => {
  for (const path of ['explore/', 'user/profile/alice/', 'discovery/item/', 'search_result/']) {
    assert.equal(favoriteKey({ url: 'https://www.xiaohongshu.com/' + path + xhs + '?xsec_token=secret' }), 'xiaohongshu:' + xhs)
  }
  assert.equal(favoriteKey({ url: 'https://www.douyin.com/?modal_id=' + dy }), row.sourcePostId)
  assert.equal(favoriteKey({ resolvedUrl: 'https://www.iesdouyin.com/share/video/' + dy + '/', url: 'https://v.douyin.com/abc' }), row.sourcePostId)
  assert.equal(favoriteKey({ url: 'https://v.douyin.com/iYShortProbe01/', sourcePostId: 'douyin:' + dy }), row.sourcePostId)
  assert.equal(favoriteKey({ url: 'http://xhslink.com/a/ShortProbe02', sourcePostId: 'xiaohongshu:' + xhs.toUpperCase() }), 'xiaohongshu:' + xhs)
  assert.equal(favoriteKey({ url: 'https://v.douyin.com/iYShortProbe01/', postId: dy }), row.sourcePostId)
  assert.equal(favoriteKey({ url: 'https://notdouyin.com/video/' + dy }), '')
  assert.equal(favoriteKey({ url: 'https://notdouyin.com/video/' + dy, sourcePostId: 'douyin:' + dy }), '')
  assert.equal(favoriteKey({ url: 'https://x.com/openai/status/1800000000000000001', sourcePostId: 'douyin:' + dy }), '')
  assert.equal(canonicalPostKey({ url: 'https://notdouyin.com/video/' + dy, sourcePostId: 'douyin:' + dy }), '')
  assert.equal(canonicalPostKey({ url: 'https://evil-site.example.com/explore/' + xhs, sourcePostId: 'xiaohongshu:' + xhs }), '')
  assert.equal(canonicalPostKey({ url: 'https://notdouyin.com/video/' + dy, resolvedUrl: 'https://v.douyin.com/abc/', sourcePostId: 'douyin:' + dy }), '')
  assert.equal(canonicalPostKey({ url: 'https://x.com/openai/status/1800000000000000777', sourcePostId: 'youtube:YtSpoofed77' }), 'x:1800000000000000777')
  assert.equal(favoriteKey({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=LL' }), 'youtube:dQw4w9WgXcQ')
  assert.equal(favoriteKey({ url: 'https://youtu.be/dQw4w9WgXcQ?si=abc' }), 'youtube:dQw4w9WgXcQ')
  assert.equal(canonicalPostKey('https://www.bilibili.com/video/BV1xx411c7mD/?spm_id_from=333.1007'), 'bilibili:BV1xx411c7mD')
  assert.equal(canonicalPostKey('https://www.bilibili.com/video/BV1xx411c7mD?p=3'), 'bilibili:BV1xx411c7mD:p3')
  assert.equal(canonicalPostKey('https://youtu.be/dQw4w9WgXcQ?si=abc'), 'youtube:dQw4w9WgXcQ')
  assert.equal(canonicalPostKey('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=12s'), 'youtube:dQw4w9WgXcQ')
  assert.equal(canonicalPostKey('https://twitter.com/openai/status/1800000000000000001?s=20'), 'x:1800000000000000001')
})

test('同批和跨账号去重、个人收藏不限赞数入库且后台抓取保持2000赞门槛、六大分类落盘，不复活已删除卡片', async t => {
  process.env.WORKBENCH_DATA = await mkdtemp(join(tmpdir(), 'vf-fav-'))
  t.after(() => rm(process.env.WORKBENCH_DATA, { recursive: true, force: true }))
  const { applyBatchTopicEnrichments, importFavorites, importWeeklyHot, readTopics, setTopicDeleted, updateTopic } = await import('../topics.mjs')
  const { readWeeklyHotConfig } = await import('../ops-monitor.mjs')
  const { writeJson } = await import('../storage.mjs')

  // 机器后台抓取任务的默认高赞门槛保持 2000 赞原样不动
  const defaultHotCfg = await readWeeklyHotConfig()
  assert.equal(defaultHotCfg.thresholds.minLikes.xiaohongshu, 2000)
  assert.equal(defaultHotCfg.thresholds.minLikes.douyin, 2000)

  const existing = { id: 'legacy', url: 'https://www.xiaohongshu.com/discovery/item/' + xhs, category: '选题', recommendations: [{ text: '成员建议' }] }
  await writeJson('topics.json', { revision: 5, items: [existing] })
  const a = { id: 'one', name: '甲' }, b = { id: 'two', name: '乙' }
  const fresh = { ...row, likes: 4200, owner: b, publishedAt: shanghaiDate(), url: 'https://www.douyin.com/?private=secret', cover: 'https://example.com/cover' }
  const lowLikeDy = { ...row, sourcePostId: 'douyin:8000000000000000099', likes: 35, publishedAt: shanghaiDate() }
  const missingLikeDy = { sourcePostId: 'douyin:8000000000000000098', type: 'video', title: '用 Claude 做网页未返回点赞数也可入库', publishedAt: shanghaiDate() }
  const redImg = { sourcePostId: 'xiaohongshu:' + xhsImg, type: 'normal', likes: '18', title: '极简杂志排版参考', publishedAt: shanghaiDate() }
  const input = { accountId: a.id, items: [fresh, fresh, lowLikeDy, missingLikeDy, { ...fresh, sourcePostId: 'xiaohongshu:' + xhs }, { ...fresh, title: '一日三餐' }, { ...fresh, publishedAt: '' }] }
  assert.throws(() => importFavorites(input, b), { status: 403 })
  assert.deepEqual(await importFavorites(input, a), { added: 3, duplicates: 2, skipped: 2 })

  // 开启 skipThemeFilter 同步小红书低赞图文笔记，归入参考视频库并标记 mediaType === 'image'、likes 与 typeTags
  const imgRes = await importFavorites({ accountId: a.id, skipThemeFilter: true, items: [redImg] }, a)
  assert.equal(imgRes.added, 1)

  // 验证 importFavorites 自定义时间范围：未传时拦截一年前老帖，传 sinceDate: "" 或 publishWindow: "all" 时放行老帖
  const yearAgoPost = {
    sourcePostId: 'douyin:8000000000000000777',
    type: 'video',
    likes: 0,
    title: '用 Claude Code 写交互网页老收藏',
    publishedAt: '2024-05-20',
  }
  const defaultWindowOldRes = await importFavorites({ accountId: a.id, items: [yearAgoPost] }, a)
  assert.deepEqual(defaultWindowOldRes, { added: 0, duplicates: 0, skipped: 1 })
  const noLimitOldRes = await importFavorites({ accountId: a.id, sinceDate: '', publishWindow: 'all', items: [yearAgoPost] }, a)
  assert.deepEqual(noLimitOldRes, { added: 1, duplicates: 0, skipped: 0 })

  const { items } = await readTopics()
  const savedImg = items.find(i => i.sourcePostId === 'xiaohongshu:' + xhsImg)
  assert.equal(savedImg.mediaType, 'image')
  assert.equal(savedImg.category, '参考')
  assert.equal(savedImg.likes, 18)
  assert.deepEqual(savedImg.typeTags, ['其他灵感'])

  const savedLowDy = items.find(i => i.sourcePostId === 'douyin:8000000000000000099')
  assert.equal(savedLowDy.likes, 35)
  assert.deepEqual(savedLowDy.typeTags, ['VibeCoding教程'])

  const savedMissingLikeDy = items.find(i => i.sourcePostId === 'douyin:8000000000000000098')
  assert.equal(savedMissingLikeDy.likes, undefined)
  assert.deepEqual(savedMissingLikeDy.typeTags, ['VibeCoding教程'])

  const savedDy = items.find(i => i.sourcePostId === 'douyin:' + dy)
  assert.deepEqual(savedDy.owner, a)
  assert.equal(savedDy.category, '参考')
  assert.equal(savedDy.likes, 4200)
  assert.deepEqual(savedDy.typeTags, ['VibeCoding教程'])
  assert.equal(savedDy.url, 'https://www.douyin.com/video/' + dy)
  assert.equal(savedDy.thumbnail, undefined)
  assert.equal(savedDy.recommendations[0].accountId, a.id)

  // 首次多模态 AI 看片分析完成后，允许把收藏初筛的关键词标签精细化升级为实际看片分类
  await applyBatchTopicEnrichments({
    items: [{
      id: savedDy.id,
      longDescription: '视频前3秒直接展示了用 Claude Code 与 Three.js 生成的 3D 视差交互网页成品，随后拆解了提示词结构与组件优化方法。',
      typeTags: ['VibeCoding教程', '设计教程'],
    }],
  })
  const afterAi = (await readTopics()).items.find(i => i.id === savedDy.id)
  assert.deepEqual(afterAi.typeTags, ['VibeCoding教程', '设计教程'])

  // P1-1: 人工编辑清空标签为 [] 或改为其他标签后，即使 forceSummary: true 也绝不被看片回填覆盖
  await updateTopic({ id: savedImg.id, typeTags: [] }, a)
  await applyBatchTopicEnrichments({
    items: [{ id: savedImg.id, longDescription: '测试总结', typeTags: ['AIGC教程'], forceSummary: true }],
  })
  assert.deepEqual((await readTopics()).items.find(i => i.id === savedImg.id).typeTags, [])

  // P2-1: importWeeklyHot 交叉命中尚未看片的收藏夹初筛卡片时，同步将初筛单标签升级为多模态看片标签
  const crossId = '000000000000000000000055'
  await importFavorites({
    accountId: a.id,
    items: [{ sourcePostId: 'xiaohongshu:' + crossId, type: 'video', likes: 2500, title: 'AI 创作案例', publishedAt: shanghaiDate() }],
  }, a)
  await importWeeklyHot({
    runId: 'fav-cross-upgrade',
    items: [{
      platform: 'xiaohongshu',
      url: 'https://www.xiaohongshu.com/explore/' + crossId + '?xsec_token=ValidCrossToken123456',
      title: 'AI 创作案例',
      author: '作者甲',
      likes: 4800,
      longDescription: '完整多模态看片拆解长总结。',
      typeTags: ['AIGC教程', '设计教程'],
    }],
  })
  const crossSaved = (await readTopics()).items.find(i => i.sourcePostId === 'xiaohongshu:' + crossId)
  assert.equal(crossSaved.likes, 4800)
  assert.deepEqual(crossSaved.typeTags, ['AIGC教程', '设计教程'])

  await setTopicDeleted({ id: savedDy.id }, a)
  const before = await readTopics()
  assert.equal((await importFavorites({ ...input, accountId: b.id }, b)).added, 0)
  assert.deepEqual(await readTopics(), before)
})

test('收藏夹本机读取防风控与筛选：个人收藏不卡点赞门槛（0赞/低赞/无赞均可入库）、暂不读取YouTube、连续12条历史重复自动停止、Mac mini 同款低频冷却', async () => {
  const { readFile } = await import('node:fs/promises')
  const vm = await import('node:vm')
  const rulesSrc = (await readFile(new URL('../src/favorite-rules.js', import.meta.url), 'utf8')).replace(/^export /gm, '')
  const readerSrc = await readFile(new URL('../macos-app/favorite-reader.js', import.meta.url), 'utf8')

  const sandbox = {
    Buffer,
    URL,
    URLSearchParams,
    Set,
    Map,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    JSON,
    RegExp,
    Error,
    Promise,
    console: { log() {}, warn() {} },
    globalThis: { process: { env: {} } },
  }
  vm.createContext(sandbox)
  vm.runInContext(`${rulesSrc}\n${readerSrc}\nthis.__readList = readList;`, sandbox)

  // 0) 传入 youtube 平台时 readList 直接忽略不导航
  let ytNavigated = false
  await sandbox.__readList(
    { async goto() { ytNavigated = true } },
    'youtube',
    new Set(),
    new Set(),
    () => {},
    () => false,
    new Set(),
    {}
  )
  assert.equal(ytNavigated, false)

  // 1) 抖音默认增量模式：顶部即使夹了 14 条非 AI 日常新帖，也不会误触发历史重复早停；低赞（120赞）与高赞（3.5k赞）AI 收藏均正常入库；随后遇到连续 12 条上次已同步的历史记录立即停止
  const makeDyRow = (n, likesRaw, title = `用 Claude 做交互网页案例 ${n}`, desc = '#VibeCoding') => ({
    id: String(8100000000000000000n + BigInt(n)),
    time: Date.now(),
    likesRaw,
    title,
    description: desc,
    author: '路人创作者',
    authorId: 'u_' + n,
  })
  const newUnrelated = Array.from({ length: 14 }, (_, i) => makeDyRow(i + 1, 850, `露营日常 ${i + 1}`, '#生活记录'))
  const newLowLikeAiHit = makeDyRow(15, 120, '用 Claude Code 做 3D 网页低赞宝藏教程')
  const newNoLikeAiHit = makeDyRow(16, null, 'Seedance 2.5 分镜提示词隐藏赞数案例', '#AIGC')
  const oldKnown = Array.from({ length: 18 }, (_, i) => makeDyRow(20 + i, 5000))
  const screens = [
    [...newUnrelated.slice(0, 8)],
    [...newUnrelated.slice(8), newLowLikeAiHit, newNoLikeAiHit, ...oldKnown.slice(0, 3)],
    [...oldKnown.slice(3, 12)],
    [...oldKnown.slice(12, 18)],
  ]
  const knownIds = new Set(oldKnown.map(r => 'douyin:' + r.id))
  const dyCache = new Set()

  let scrollCount = 0
  const waits = []
  const reports = []
  const mockDyPage = {
    async goto() {},
    async waitForTimeout(ms) { waits.push(ms) },
    async evaluate(fn) {
      const src = String(fn)
      if (src.includes('请完成安全验证')) return false
      if (src.includes('scrollTop')) {
        scrollCount++
        return
      }
      const visible = screens.slice(0, scrollCount + 1).flat()
      return { rows: visible, end: false }
    },
  }

  await sandbox.__readList(
    mockDyPage,
    'douyin',
    new Set(knownIds),
    dyCache,
    payload => reports.push(payload),
    () => false,
    new Set(),
    { fullScan: false }
  )

  assert.equal(scrollCount, 2)
  assert.equal(reports.at(-1).message, '已读完')
  assert.equal(reports.at(-1).added, 2)
  const collectedItems = reports.flatMap(r => r.items || [])
  assert.equal(collectedItems.length, 2)
  assert.equal(collectedItems[0].likes, 120)
  assert.equal(collectedItems[1].likes, undefined)
  assert.equal(dyCache.size, 14)
  assert.ok([...dyCache].every(entry => entry.startsWith('theme:douyin:')))
  const totalWaitMs = waits.reduce((acc, v) => acc + v, 0)
  assert.ok(totalWaitMs >= 13000, `滚屏总等待应 >= 13000ms，实际 ${totalWaitMs}ms`)

  // 2) 小红书个人收藏不卡点赞门槛：0赞（“赞”）、680赞视频、1999赞图文及 1.2万赞笔记均正常打开详情入库，每次详情点击保持 >=10s 低频冷却，本人作品 0 点击跳过，随后遇到连续历史重复自动停止
  let detailClicks = 0
  let cacheSaves = 0
  const redWaits = []
  const redReports = []
  const redHistory = [10, 11, 12, 13].map(n => ({
    id: String(n).padStart(24, 'b'),
    type: 'video',
    token: 'xsec_valid_token_123456',
    likesRaw: '5000',
    title: `历史已同步 ${n}`,
    author: '测试博主',
    authorId: 'red_h_' + n,
  }))
  const redDetailById = new Map([
    ['0'.padStart(24, 'a'), { noteType: 'video', likesRaw: '赞', title: '零赞ComfyUI节点拆解', description: '#ComfyUI', author: '零', authorId: 'u0' }],
    ['1'.padStart(24, 'a'), { noteType: 'normal', likesRaw: '68', title: '68赞AI海报排版图文', description: '#AI设计 #海报设计', author: '甲', authorId: 'u1' }],
    ['3'.padStart(24, 'a'), { noteType: 'video', likesRaw: '1.2万', title: 'Seedance 2.5 分镜教程', description: '#AIGC #即梦', author: '丙', authorId: 'u3' }],
  ])
  const redRows = [
    { id: '2'.padStart(24, 'a'), type: 'video', token: 'xsec_valid_token_123456', likesRaw: '5600', title: '本人作品不点详情', author: '设计师黄白', authorId: 'u_own' },
    { id: '0'.padStart(24, 'a'), type: 'video', token: 'xsec_valid_token_123456', likesRaw: '赞', title: '零赞ComfyUI节点拆解', author: '零', authorId: 'u0' },
    { id: '1'.padStart(24, 'a'), type: 'normal', token: 'xsec_valid_token_123456', likesRaw: '68', title: '68赞AI海报排版图文', author: '甲', authorId: 'u1' },
    { id: '3'.padStart(24, 'a'), type: 'video', token: 'xsec_valid_token_123456', likesRaw: '1.2万', title: 'Seedance 2.5 分镜教程', author: '丙', authorId: 'u3' },
    ...redHistory,
  ]
  const redCache = new Set(redHistory.map(r => 'xiaohongshu:' + r.id))
  const mockRedPage = {
    async goto() {},
    async waitForFunction() {},
    async press() {},
    async waitForTimeout(ms) { redWaits.push(ms) },
    async evaluate(fn, arg) {
      const src = String(fn)
      if (src.includes('innerText.trim() === \'我\'')) return '/user/profile/abcdef0123456789abcdef01'
      if (src.includes('请完成安全验证')) return false
      if (src.includes('note-detail-mask')) return false
      if (src.includes('link.click()')) {
        detailClicks++
        return true
      }
      if (typeof arg === 'string' && /^[a-f0-9]{24}$/.test(arg)) {
        const meta = redDetailById.get(arg)
        return {
          id: arg,
          time: Date.now(),
          ...meta,
        }
      }
      return { rows: redRows, end: false }
    },
  }

  await sandbox.__readList(
    mockRedPage,
    'xiaohongshu',
    new Set(),
    redCache,
    payload => redReports.push(payload),
    () => false,
    new Set(),
    { fullScan: false, repeatStopStreak: 4, saveCache: () => { cacheSaves++ } }
  )

  assert.equal(detailClicks, 3)
  assert.ok(cacheSaves >= 3)
  assert.equal(redReports.at(-1).message, '已读完')
  const redCollected = redReports.flatMap(r => r.items || [])
  assert.equal(redCollected.length, 3)
  assert.deepEqual(redCollected.map(x => x.likes), [0, 68, 12000])
  assert.equal(redCollected[1].type, 'normal')
  assert.ok(redCache.has('xiaohongshu:' + '2'.padStart(24, 'a')))
  assert.equal(redCache.has('xiaohongshu:' + '0'.padStart(24, 'a')), false)
  assert.equal(redCache.has('xiaohongshu:' + '1'.padStart(24, 'a')), false)
  const totalRedWaitMs = redWaits.reduce((acc, v) => acc + v, 0)
  assert.ok(totalRedWaitMs >= 32600, `小红书 3 张卡低频点卡总等待应 >= 32600ms，实际 ${totalRedWaitMs}ms`)

  // 3) P1-2: 开启 skipThemeFilter: true 时，theme: 前缀缓存重新放行，而硬性缓存（低赞/超期）仍 0 点击跳过并正常累计连续历史重复早停
  let skipModeDetailClicks = 0
  const themeSkippedId = '9'.padStart(24, 'c')
  const hardOldIds = [1, 2, 3, 4].map(n => String(n).padStart(24, 'd'))
  const mixedCache = new Set(['theme:xiaohongshu:' + themeSkippedId, ...hardOldIds.map(id => 'xiaohongshu:' + id)])
  const skipModeRows = [
    { id: themeSkippedId, type: 'normal', token: 'xsec_valid_token_123456', likesRaw: '3600', title: '极简空间构图灵感', author: '丁', authorId: 'u4' },
    ...hardOldIds.map((id, idx) => ({ id, type: 'video', token: 'xsec_valid_token_123456', likesRaw: '8000', title: `半年前老帖 ${idx}`, author: '老', authorId: 'u_old' })),
  ]
  const skipModeReports = []
  const mockSkipModePage = {
    async goto() {},
    async waitForFunction() {},
    async press() {},
    async waitForTimeout() {},
    async evaluate(fn, arg) {
      const src = String(fn)
      if (src.includes('innerText.trim() === \'我\'')) return '/user/profile/abcdef0123456789abcdef01'
      if (src.includes('请完成安全验证')) return false
      if (src.includes('note-detail-mask')) return false
      if (src.includes('link.click()')) {
        skipModeDetailClicks++
        return true
      }
      if (typeof arg === 'string' && /^[a-f0-9]{24}$/.test(arg)) {
        return { id: arg, noteType: 'normal', time: Date.now(), likesRaw: '3600', title: '极简空间构图灵感', description: '纯构图', author: '丁', authorId: 'u4' }
      }
      return { rows: skipModeRows, end: false }
    },
  }
  await sandbox.__readList(
    mockSkipModePage,
    'xiaohongshu',
    new Set(),
    mixedCache,
    payload => skipModeReports.push(payload),
    () => false,
    new Set(),
    { skipThemeFilter: true, fullScan: false, repeatStopStreak: 4 }
  )
  assert.equal(skipModeDetailClicks, 1)
  assert.equal(skipModeReports.at(-1).message, '已读完')
  assert.equal(skipModeReports.flatMap(r => r.items || []).length, 1)
  assert.equal(mixedCache.has('theme:xiaohongshu:' + themeSkippedId), false)
})

test('T05 QA R1 回归：短链先入库跨通道去重、已删/无sourcePostId/超400条YouTube已知ID实时刷新、普通成员网页派发权限隔离与节点12条早停一致性', async t => {
  const { createServer } = await import('node:http')
  const { readFile } = await import('node:fs/promises')
  const { execFileSync } = await import('node:child_process')

  process.env.WORKBENCH_DATA = await mkdtemp(join(tmpdir(), 'vf-t05-r1-'))
  process.env.VF_DISABLE_ASYNC_ENRICH = '1'
  process.env.VF_AUTOMATION_API_KEY = 't05-r1-worker-test-key'
  t.after(async () => {
    delete process.env.VF_DISABLE_ASYNC_ENRICH
    delete process.env.VF_AUTOMATION_API_KEY
    await rm(process.env.WORKBENCH_DATA, { recursive: true, force: true })
  })

  const { api } = await import('../server.mjs')
  const { writeJson, readJson } = await import('../storage.mjs')
  const server = createServer(api)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => {
    server.closeAllConnections?.()
    server.close(resolve)
  }))
  const baseUrl = `http://127.0.0.1:${server.address().port}`

  function makeClient() {
    let cookie = ''
    return async (actionOrQuery, input, opts = {}) => {
      const isGet = actionOrQuery.startsWith('?')
      const headers = {}
      if (opts.asWorker) headers['X-VF-Automation-Key'] = 't05-r1-worker-test-key'
      else if (cookie) headers.Cookie = cookie
      const res = isGet
        ? await fetch(`${baseUrl}/api/workbench${actionOrQuery}`, { headers })
        : await fetch(`${baseUrl}/api/workbench`, {
            method: 'POST',
            headers: { ...headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: actionOrQuery, input }),
          })
      const setCookie = res.headers.get('set-cookie')
      if (setCookie && !opts.asWorker) cookie = setCookie.split(';')[0]
      const data = await res.json().catch(() => ({}))
      return { status: res.status, data }
    }
  }

  const adminCall = makeClient()
  const memberCall = makeClient()
  const noTopicsCall = makeClient()

  const adminReg = await adminCall('account.register', { name: '超管甲', email: 't05-admin@example.org', password: 'password123' })
  assert.equal(adminReg.status, 200)
  const adminUser = adminReg.data.user

  const memberReg = await memberCall('account.register', { name: '成员乙', email: 't05-member@example.org', password: 'password123' })
  assert.equal(memberReg.status, 200)
  const memberUser = memberReg.data.user

  const noTopicsReg = await noTopicsCall('account.register', { name: '无选题成员丙', email: 't05-notopics@example.org', password: 'password123' })
  assert.equal(noTopicsReg.status, 200)
  const noTopicsUser = noTopicsReg.data.user

  // 创建一个不含 topics 权限的自定义角色并赋给丙
  const roleRes = await adminCall('account.saveRole', {
    name: '仅项目总览',
    description: '不含选题中台权限',
    visibleModules: ['overview'],
  })
  assert.equal(roleRes.status, 200)
  const customRoleId = roleRes.data.role?.id
  assert.ok(customRoleId)
  const assignRes = await adminCall('account.assignRole', { accountId: noTopicsUser.id, roleId: customRoleId })
  assert.equal(assignRes.status, 200)

  const today = shanghaiDate()

  // 1) T05-R1-01：短链携带 sourcePostId 先入库，再同步收藏夹时准确识别重复（added: 0, duplicates: 2）
  const shortHot = await adminCall('topics.importWeeklyHot', {
    runId: 't05-shortlink-hot',
    platforms: ['douyin', 'xiaohongshu'],
    items: [
      {
        platform: 'douyin',
        url: 'https://v.douyin.com/iYShortProbe01/',
        sourcePostId: 'douyin:8300000000000000301',
        postId: '8300000000000000301',
        title: '短链先入库的 AI 视频工作流教程',
        author: '创作者G',
        likes: 4500,
        publishedAt: today,
      },
      {
        platform: 'xiaohongshu',
        url: 'http://xhslink.com/a/ShortProbe02',
        sourcePostId: 'xiaohongshu:67a000000000000000000302',
        postId: '67a000000000000000000302',
        title: '短链先入库的小红书 AI 海报设计教程',
        author: '创作者H',
        likes: 3800,
        publishedAt: today,
      },
    ],
  }, { asWorker: true })
  assert.equal(shortHot.status, 200)
  assert.equal(shortHot.data.added, 2)

  const favDedup = await memberCall('topics.importFavorites', {
    accountId: memberUser.id,
    items: [
      { sourcePostId: 'douyin:8300000000000000301', type: 'video', likes: 4500, title: '短链先入库的 AI 视频工作流教程', publishedAt: today, author: '创作者G' },
      { sourcePostId: 'xiaohongshu:67a000000000000000000302', type: 'video', likes: 3800, title: '短链先入库的小红书 AI 海报设计教程', publishedAt: today, author: '创作者H' },
    ],
  })
  assert.equal(favDedup.status, 200)
  assert.deepEqual(favDedup.data, { added: 0, duplicates: 2, skipped: 0 })

  // 1b) T05-R2-01：外站未知域名配伪造 sourcePostId 及跨站 X 链接配伪造 youtube:ID 绝不污染 known / knownIds，不误拦真实收藏入库
  const preSpoofDoc = (await readJson('topics.json', () => ({ revision: 1, items: [] }))).data
  preSpoofDoc.items.push(
    {
      id: 'forged-external-xhs',
      url: 'https://evil-site.example.com/explore/67a000000000000000000999',
      sourcePostId: 'xiaohongshu:67a000000000000000000999',
      category: '参考',
      title: '外站未知域名伪造小红书 sourcePostId',
      createdAt: new Date().toISOString(),
    },
    {
      id: 'forged-x-as-yt',
      url: 'https://x.com/openai/status/1800000000000000777',
      sourcePostId: 'youtube:YtSpoofed77',
      category: '参考',
      title: 'X 链接伪造 YouTube sourcePostId',
      createdAt: new Date().toISOString(),
    },
  )
  preSpoofDoc.revision = (preSpoofDoc.revision || 0) + 1
  await writeJson('topics.json', preSpoofDoc)

  const realAfterSpoof = await memberCall('topics.importFavorites', {
    accountId: memberUser.id,
    items: [
      { sourcePostId: 'xiaohongshu:67a000000000000000000999', type: 'video', likes: 3600, title: '真实小红书 AI 教程不应被外站伪造卡误判重复', publishedAt: today, author: '真实作者' },
    ],
  })
  assert.equal(realAfterSpoof.status, 200)
  assert.deepEqual(realAfterSpoof.data, { added: 1, duplicates: 0, skipped: 0 })

  // 2) T05-R1-02：超过 400 条历史 YouTube + 无 sourcePostId 仅含 url 的卡片 + 已软删除卡片 + 领单前新入库卡片，全部纳入 claimedTask.knownIds
  const topicsDoc = (await readJson('topics.json', () => ({ revision: 1, items: [] }))).data
  const bulkYtItems = Array.from({ length: 420 }, (_, idx) => {
    const vid = 'YtBulk' + String(idx).padStart(5, '0')
    return {
      id: 'bulk-yt-' + idx,
      url: 'https://www.youtube.com/watch?v=' + vid,
      sourcePostId: 'youtube:' + vid,
      category: '参考',
      title: '历史 YouTube ' + idx,
      createdAt: new Date().toISOString(),
    }
  })
  bulkYtItems.push(
    {
      id: 'deleted-yt-card',
      url: 'https://www.youtube.com/watch?v=YtDeleted01',
      sourcePostId: 'youtube:YtDeleted01',
      category: '参考',
      title: '已软删除的高赞旧 YouTube 视频',
      deletedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    },
    {
      id: 'url-only-yt-card',
      url: 'https://youtu.be/YtUrlOnly02?si=share123',
      category: '参考',
      title: '早期无 sourcePostId 的 YouTube 视频',
      createdAt: new Date().toISOString(),
    },
  )
  topicsDoc.items.push(...bulkYtItems)
  topicsDoc.revision = (topicsDoc.revision || 0) + 1
  await writeJson('topics.json', topicsDoc)

  // 3) T05-R1-03：普通成员（拥有 topics 权限）派发 youtube_favorites 成功返回 200 且不泄露 monitor；越权派发其他抓取任务或无 topics 权限成员返回 403
  const memberYtDispatch = await memberCall('ops.enqueueTask', {
    kind: 'youtube_favorites',
    ruleMode: 'favorites',
    platforms: ['youtube'],
    title: 'YouTube 点赞与稍后观看同步',
    overseas: { skipThemeFilter: true },
  })
  assert.equal(memberYtDispatch.status, 200)
  assert.equal(memberYtDispatch.data.ok, true)
  assert.equal(memberYtDispatch.data.task.kind, 'youtube_favorites')
  assert.equal(memberYtDispatch.data.task.overseas.skipThemeFilter, true)
  assert.equal(memberYtDispatch.data.monitor, undefined)

  // 入队时的 knownIds 已完整包含 420 + 已软删除 + 仅 URL 卡片（共 422 条，无 400 硬截断）
  const enqueuedKnown = memberYtDispatch.data.task.knownIds || []
  assert.ok(enqueuedKnown.length >= 422, `expected >= 422 knownIds, got ${enqueuedKnown.length}`)
  assert.ok(enqueuedKnown.includes('YtDeleted01'))
  assert.ok(enqueuedKnown.includes('YtUrlOnly02'))
  assert.ok(enqueuedKnown.includes('YtBulk00000'))
  assert.ok(enqueuedKnown.includes('YtBulk00419'))
  assert.equal(enqueuedKnown.includes('YtSpoofed77'), false, '跨站伪造 youtube:YtSpoofed77 绝不能进入 task.knownIds')

  // 普通成员尝试派发 weekly_hot 或携带特权参数必须被 403 拒绝
  const memberForbiddenWeekly = await memberCall('ops.enqueueTask', {
    kind: 'weekly_hot',
    platforms: ['xiaohongshu'],
    keywords: ['AI'],
  })
  assert.equal(memberForbiddenWeekly.status, 403)

  const memberForbiddenOverride = await memberCall('ops.enqueueTask', {
    kind: 'youtube_favorites',
    ruleMode: 'favorites',
    platforms: ['youtube'],
    prioritize: true,
  })
  assert.equal(memberForbiddenOverride.status, 403)

  // 无 topics 权限的成员派发 youtube_favorites 也被 403 拒绝
  const noTopicsForbidden = await noTopicsCall('ops.enqueueTask', {
    kind: 'youtube_favorites',
    ruleMode: 'favorites',
    platforms: ['youtube'],
  })
  assert.equal(noTopicsForbidden.status, 403)

  // 任务排队等待期间，库内又新收录并软删除了一条 YouTube 视频 YtQueuedNew -> workerHeartbeat 领单时应实时刷新进 claimedTask.knownIds
  const addWhileQueued = await adminCall('topics.importFavorites', {
    accountId: adminUser.id,
    items: [
      { sourcePostId: 'youtube:YtQueuedNew', type: 'video', likes: 900, title: 'Claude Code 排队期间新入库教程', publishedAt: '2025-05-01', author: 'CreatorQ' },
    ],
  })
  assert.equal(addWhileQueued.data.added, 1)
  const snapMid = await adminCall('?topics=1')
  const queuedCard = snapMid.data.items.find(i => i.sourcePostId === 'youtube:YtQueuedNew')
  await adminCall('topics.delete', { id: queuedCard.id, deleted: true })

  const hbClaim = await adminCall('ops.workerHeartbeat', {
    workerId: 'macmini',
    state: 'idle',
    youtubeAccount: { status: 'ok', slot: 'default' },
    claimNext: true,
  }, { asWorker: true })
  assert.equal(hbClaim.status, 200)
  assert.equal(hbClaim.data.claimedTask?.id, memberYtDispatch.data.task.id)
  assert.ok(hbClaim.data.claimedTask.knownIds.includes('YtDeleted01'))
  assert.ok(hbClaim.data.claimedTask.knownIds.includes('YtUrlOnly02'))
  assert.ok(hbClaim.data.claimedTask.knownIds.includes('YtQueuedNew'))
  assert.equal(hbClaim.data.claimedTask.knownIds.includes('YtSpoofed77'), false)

  // 4) T05-R1-04：校验节点端 vf_overseas_collector.py 连续已知停止阈值全部对齐为 12 条且语法编译通过
  const pySrc = await readFile(new URL('../scripts/vf_overseas_collector.py', import.meta.url), 'utf8')
  const streakMatches = [...pySrc.matchAll(/consecutiveKnown\s*>=\s*(\d+)/g)].map(m => Number(m[1]))
  assert.deepEqual(streakMatches, [12, 12])
  execFileSync('python3', ['-m', 'py_compile', 'scripts/vf_overseas_collector.py'], {
    cwd: new URL('..', import.meta.url),
  })
})
