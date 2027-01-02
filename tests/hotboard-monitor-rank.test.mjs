import test from 'node:test'
import assert from 'node:assert/strict'
import { asBoard, classifyMonitor, monitorRanks } from '../hotboard-monitor-rank.mjs'
import { MONITOR_CATEGORIES } from '../src/hot-monitor-options.js'
import { TOPIC_TYPE_TAGS } from '../src/topic-week.js'

const platform = 'douyin'
const now = '2027-01-07T08:00:00+08:00'
const ago = hours => new Date(Date.parse(now) - hours * 3600000).toISOString()
const sample = (overrides = {}) => ({
  platform, authorId: 'id-1', author: '同名', source: 'profile',
  observedAt: ago(1), ...overrides,
})
const work = (overrides = {}) => sample({
  postId: 'post-1', title: '画面生成教程', publishedAt: ago(4), likes: 25,
  categories: ['AIGC教程'], topics: ['手势控制游戏'], ...overrides,
})
const rank = (rows, other) => monitorRanks({ platform, now, rows, ...other })
const close = (date, followers, more = {}) => sample({
  cutoffAt: date + 'T23:59:59+08:00', observedAt: date + 'T23:59:59+08:00',
  followers, precision: 'exact', ...more,
})

test('原教程标签优先，按可见内容识别七类，工具名或成片不能冒充教程', () => {
  assert.deepEqual(classifyMonitor({ title: 'AI动画教程', typeTags: ['其他灵感', '设计教程', '无效'] }).categories, ['其他灵感', '设计教程'])
  for (const [title, tag] of [
    ['AI动画手把手教程', 'AIGC教程'], ['海报配色', '设计教程'], ['开发互动课件', 'VibeCoding教程'],
    ['生成汇报 PPT', 'AI办公教程'], ['AI生成周报', 'AI办公教程'], ['AI动画挑战赛参赛作品《回家》', 'AI内容'], ['模型横评', 'AI资讯'], ['创意转场', '其他灵感'],
  ]) assert.ok(classifyMonitor({ title }).categories.includes(tag))
  assert.deepEqual(classifyMonitor({ title: '照片合集', keyword: 'AI教程' }).categories, [])
  assert.deepEqual(classifyMonitor({ title: '手势控制游戏', topics: ['体感小游戏', 'hand tracking game'] }).topics, ['手势控制游戏'])
})

test('AI资讯按新闻、产品和模型动态识别，作者倾向不覆盖成片和教学', () => {
  assert.equal(TOPIC_TYPE_TAGS.length, 6)
  assert.deepEqual(MONITOR_CATEGORIES, [...TOPIC_TYPE_TAGS, 'AI资讯'])
  for (const title of [
    '本周人工智能新闻', 'AI 产品动态', 'OpenAI 发布 GPT-6', '即梦新功能上线', '大模型介绍',
    '可灵 AI 电影功能评测', '实测最新视频模型', 'AI工具推荐', 'Gemini model review',
  ]) assert.deepEqual(classifyMonitor({ title, typeTags: ['AI内容（非教程）'] }).categories, ['AI资讯'], title)
  for (const author of ['赛文乔伊', '朋克周']) {
    const tags = title => classifyMonitor({ title, author }).categories
    assert.deepEqual(tags('又一款 AI 工具来了'), ['AI资讯'])
    assert.deepEqual(tags('AI短片《海边》'), ['AI内容'])
    assert.deepEqual(tags('手把手教你用AI做一部电影'), ['AIGC教程'])
    assert.deepEqual(tags('今天随便聊聊'), [])
  }
})

test('AI内容只认叙事成片，泛AI、工具和教程即便有旧标签也不能入榜', () => {
  for (const title of [
    'AI原创短片《花》正式上线', 'AI电影《机器人》第一集更新', 'AI电影《归途》', '用AI拍的短剧第一集', '全AI生成剧集《岛》',
    'AI动画《出发》', 'AIGC漫剧 第一话', '用 Seedance 做了一部科幻电影', 'AI-generated short film',
  ]) assert.deepEqual(classifyMonitor({ title }).categories, ['AI内容'], title)
  for (const title of [
    'AI创作', '数字人', 'AI视频', 'AI工具', 'ChatGPT', '大模型', '提示词', '人工智能与我',
    'AI配音', '非AI动画', 'AI电影感照片', 'AI短片征集', 'AI电影行业的未来', 'AI动画工具',
    '用AI做短片教程', 'AI电影制作流程', 'AI动画制作方法', 'How to make an AI film',
  ]) {
    const tags = classifyMonitor({ title, categories: ['AI内容'] }).categories
    assert.ok(!tags.includes('AI内容') && !tags.includes('AI资讯'), title)
  }
  for (const title of ['AI电影创作幕后制作全流程', 'AI短剧制作分享', 'AI剪辑保姆级教程', '7分钟学会如何用AI自动剪视频！']) {
    assert.deepEqual(classifyMonitor({ title, categories: ['AI内容'] }).categories, ['AIGC教程'], title)
  }
  assert.deepEqual(classifyMonitor({ title: 'AI短片实操教程', categories: ['AI资讯'] }).categories, ['AIGC教程'])
})

test('成片复核保留并列标签，资讯措辞与制作教程分开', () => {
  const typeTags = ['AI内容', '其他灵感']
  assert.deepEqual(classifyMonitor({ title: 'AI原创短片《星海》', typeTags }).categories.sort(), [...typeTags].sort())
  assert.deepEqual(classifyMonitor({ title: 'AI工具', typeTags }).categories, ['其他灵感'])
  assert.deepEqual(classifyMonitor({ title: 'GPT-6 发布会深度评测拆解' }).categories, ['AI资讯'])
  assert.deepEqual(classifyMonitor({ title: 'OpenAI 发布新模型，如何第一时间体验', typeTags: ['AI资讯'] }).categories, ['AI资讯'])
  assert.deepEqual(classifyMonitor({ title: 'OpenAI 发布新模型，手把手教你制作AI短片', typeTags: ['AI资讯'] }).categories, ['AIGC教程'])
})

test('七类筛选随作品合并和去重，作者跨类，旧AI内容标签按实际题材重判', () => {
  const rows = [
    work({ postId: 'a', categories: TOPIC_TYPE_TAGS.slice(0, 2) }),
    work({ postId: 'a', source: 'search', categories: TOPIC_TYPE_TAGS.slice(1, 3) }),
    work({ postId: 'b', source: 'library', categories: ['AI办公教程', '其他灵感'], followers: 11000, precision: 'rounded' }),
    work({ postId: 'film', title: 'AI电影《山海》', categories: ['AI内容'] }),
    work({ postId: 'news', title: 'AI模型横评', categories: ['AI内容'] }),
    work({ postId: 'c', authorId: 'id-2', title: '照片合集', topics: [], categories: [], followers: 18000, precision: 'exact' }),
  ]
  const posts = ['a', 'a', 'a', 'b', 'film', 'b', 'news']
  for (const [i, category] of MONITOR_CATEGORIES.entries()) {
    const data = asBoard(rank(rows, { category }), rows, Date.parse(now))
    assert.equal(data.authors.length, 1)
    const [author] = data.authors
    assert.deepEqual(new Set(author.categories), new Set(MONITOR_CATEGORIES))
    assert.equal(author.authorId, 'id-1')
    assert.equal(author.workCount, 1)
    assert.equal(author.matches[0].category, category)
    assert.equal(author.matches[0].count, 1)
    assert.equal(author.matchRatio, 0.25)
    assert.equal(author.isNew, true)
    assert.deepEqual(author.workKeys, [platform + ':' + posts[i]])
    assert.deepEqual(data.topics[0].workKeys, author.workKeys)
  }
})

test('一万粉门槛只限制未关注作者，约一万和缺数不推断达标，保留手动关注、作品和话题', () => {
  const rows = [
    ['low', 9999, 'exact'], ['exact', 10000, 'exact'], ['border', 10000, 'rounded'],
    ['rounded', 11000, 'rounded'], ['missing', null, 'missing'], ['unknown', 20000, 'missing'],
    ['manual', 100, 'exact'], ['removed', 50, 'exact'],
  ].map(([authorId, followers, precision]) => work({ authorId, postId: authorId, followers, precision }))
  const authors = ['manual', 'manual-missing', 'removed'].map(authorId => ({
    platform, authorId, following: authorId !== 'removed', firstSeen: ago(5),
  }))
  const data = asBoard(rank(rows, { authors }), rows, Date.parse(now))
  assert.deepEqual(data.authors.filter(a => a.isNew).map(a => a.authorId).sort(), ['exact', 'rounded'])
  assert.deepEqual(data.authors.filter(a => !a.isNew).map(a => a.authorId).sort(), ['manual', 'manual-missing'])
  assert.equal(data.works.length, rows.length)
  assert.equal(data.topics[0].authorCount, rows.length)
  const low = data.works.find(w => w.authorId === 'low')
  assert.equal(low.followers, 9999)
  assert.equal(low.authorKey, '')
  assert.equal(data.works.find(w => w.authorId === 'manual').authorKey, platform + ':manual')
})

test('按最新有效粉丝读数判断门槛，后补旧数据与冲突高值不能覆盖低粉事实', () => {
  const high = sample({ followers: 14000, precision: 'exact' })
  const low = sample({ followers: 9900, precision: 'exact' })
  assert.equal(rank([high, low]).authors.length, 0)
  assert.equal(rank([low, high]).authors.length, 0)
  assert.equal(rank([low, { ...high, observedAt: ago(0), cutoffAt: ago(5) }]).authors.length, 0)
  assert.equal(rank([high, { ...low, observedAt: ago(0) }]).authors.length, 0)
  assert.equal(rank([high, { ...low, observedAt: ago(2) }, work({ observedAt: ago(0) })]).authors.length, 1)
})

test('北京周四回看完整周。按同平台稳定编号区分重名作者，无新作也保留，零基线、掉粉、冲突分别处理', () => {
  const rows = [
    close('2026-12-30', 10030), close('2027-01-06', 10028), close('2027-01-05', 10029),
    close('2026-12-30', 0, { authorId: 'id-2' }), close('2027-01-06', 10008, { authorId: 'id-2' }),
    close('2027-01-06', 800, { platform: 'x' }), close('2027-01-06', 500, { authorId: '' }),
  ]
  const authors = [{ platform, authorId: 'id-3', following: true, firstSeen: ago(55) }]
  const board = rank(rows, { authors })
  assert.equal(board.week, '2026-12-31')
  assert.equal(board.asOf, '2027-01-06')
  assert.equal(board.authors.length, 3)
  const [up, down, missed] = board.authors
  assert.equal(up.gain, 10008)
  assert.equal(up.rate, null)
  assert.equal(down.gain, -2)
  assert.equal(down.dailyGain, -1)
  assert.equal(missed.following, true)
  assert.equal(missed.gain, null)
  const conflict = rank([...rows, close('2027-01-06', 10055, { source: 'search' })]).authors.find(a => a.authorId === 'id-1')
  assert.equal(conflict.gain, null)
  assert.equal(conflict.conflict, true)
})

test('周中仅比较相同完整天数，禁止不同来源、缺值和约数生成正式净增', () => {
  const rows = [close('2026-12-23', 1), close('2026-12-25', 3), close('2026-12-30', 10000), close('2027-01-01', 20000)]
  const options = { now: '2027-01-02T09:00:00+08:00' }
  const author = rank(rows, options).authors[0]
  assert.equal(author.gain, 10000)
  assert.equal(author.previousGain, 2)
  assert.equal(author.rate, 100)
  for (const bad of [{ source: 'radar' }, { followers: null }, { precision: 'rounded' }, { cutoffAt: '' }]) {
    assert.equal(rank([...rows.slice(0,-1), { ...rows.at(-1), ...bad }], options).authors[0].gain, null)
  }
})

test('同刻变化和正式榜分离；缺失不补零，同一时点重复采集不叠加', () => {
  const rows = [sample({ observedAt: ago(169), followers: 10010, precision: 'exact' }),
    sample({ observedAt: ago(25), followers: 10029, precision: 'exact' }),
    sample({ followers: 10025, precision: 'exact' })]
  const author = rank([...rows, rows.at(-1)]).authors[0]
  assert.equal(author.gain, null)
  assert.equal(author.observedGain, 15)
  assert.equal(author.observedDays, 7)
  assert.equal(author.dailyGain, -4)
  assert.equal(author.rollingGain, 15)
  for (const bad of [{ observedAt: ago(1.5) }, { source: 'search' }, { precision: 'rounded' }]) {
    const changed = rank([rows[0], { ...rows.at(-1), ...bad }]).authors[0]
    assert.equal(changed.observedGain, null)
    assert.equal(changed.rollingGain, null)
  }
})

test('作品原帖去重后用实际间隔，不混用来源或指标；无发布时间不进入扩散人数', () => {
  const board = rank([
    work({ observedAt: ago(3), likes: 5 }), work({ source: 'search', observedAt: ago(2), likes: 15 }), work(),
    work({ authorId: 'id-2', postId: 'post-2', publishedAt: '' }),
    work({ authorId: '', postId: 'post-3', topics: ['hand tracking game'] }),
    work({ postId: 'post-4', publishedAt: ago(225), likes: 2, observedAt: ago(22) }),
    work({ postId: 'post-4', publishedAt: ago(225), likes: 4 }),
  ])
  assert.equal(board.works.length, 4)
  const lead = board.works.find(w => w.postId === 'post-1')
  assert.deepEqual(lead.sources, ['profile', 'search'])
  assert.equal(lead.speed, 10)
  assert.equal(lead.value, 25)
  assert.equal(board.works.find(w => w.postId === 'post-2').speed, null)
  assert.equal(board.works.find(w => w.postId === 'post-4').status, '旧作复热')
  assert.equal(board.topics[0].authorCount, 1)
  assert.equal(board.topics[0].workCount, 2)
  const bili = rank([work({ platform: 'bilibili', views: 400, likes: 8 })], { platform: 'bilibili' })
  assert.equal(bili.works[0].value, 400)
})

test('近12条非置顶跨日跟踪，作者按分类展示，黑马至少五个同龄历史作品且中位数非零', () => {
  const earlier = Array.from({ length: 5 }, (_, i) => work({
    postId: 'old-' + i, publishedAt: ago(30 * (i + 1)), observedAt: ago(30 * (i + 1) - 2), likes: (i + 1) * 5,
  }))
  const current = work({ likes: 75, categories: ['AIGC教程', '设计教程'], followers: 10000, precision: 'exact' })
  const rows = [current, ...earlier]
  assert.equal(rank(rows).authors[0].tracking, '持续跟踪')
  assert.equal(rank(rows, { category: '设计教程' }).authors[0].tracking, '单篇')
  assert.equal(rank(rows, { category: 'AI内容' }).authors.length, 0)
  assert.equal(rank(rows).works.find(w => w.postId === current.postId).multiple, 5)
  assert.equal(rank(rows.slice(0,-1)).works.find(w => w.postId === current.postId).multiple, null)
  assert.equal(rank([current, ...earlier.map(row => ({...row, likes: 0}))]).works.find(w => w.postId === current.postId).multiple, null)
  assert.notEqual(rank([current, ...earlier.map(row => ({ ...row, pinned: true }))]).authors[0].tracking, '持续跟踪')
})

test('72小时只算不同账号，忽略重复来源和转发。漏采不判回落', () => {
  const rows = [
    work({ postId: 'earlier1', publishedAt: ago(77) }),
    work({ postId: 'earlier2', authorId: 'id-2', publishedAt: ago(99) }),
    work({ postId: 'earlier3', authorId: 'id-3', publishedAt: ago(95) }),
    work(), work({ source: 'search' }),
    work({ authorId: 'id-4', postId: 'p4', publishedAt: ago(45) }),
    work({ authorId: 'id-5', postId: 'p5', repost: true }),
  ]
  const topic = rank(rows, { complete: true }).topics[0]
  assert.equal(topic.authorCount, 2)
  assert.equal(topic.newCount, 1)
  assert.equal(topic.previousCount, 3)
  assert.equal(topic.status, '热度回落')
  assert.equal(rank(rows).topics[0].previousCount, null)
  assert.notEqual(rank(rows).topics[0].status, '热度回落')
})

test('20条以上才给同组位置分，同速并列，缺项不加分，YouTube 仅原始指标', () => {
  const rows = Array.from({ length: 20 }, (_, i) => {
    const base = { authorId: 'id' + i, postId: 'p' + i, followers: 10000, precision: 'exact' }
    return [work({ ...base, observedAt: ago(2), likes: 0 }), work({ ...base, likes: Math.max(1,i) })]
  }).flat()
  const board = rank(rows)
  assert.equal(board.works[0].score, 95)
  assert.equal(board.authors[0].scoreVersion, 'v1:bestSpeed+matchRatio')
  assert.equal(board.works.at(-1).score, board.works.at(-2).score)
  assert.equal(board.topics[0].fastCount, 4)
  assert.equal(board.topics[0].status, '正在扩散')
  assert.equal(rank(rows.slice(2)).works[0].score, null)
  assert.equal(rank([...rows, work({ postId: 'no-speed', likes: 123 })]).works.find(w => w.postId === 'no-speed').score, null)
  const youtube = rank(rows.map(row => ({ ...row, platform: 'youtube', views: row.likes })), { platform: 'youtube' })
  assert.equal(youtube.works[0].speed, 19)
  assert.ok([...youtube.authors, ...youtube.works, ...youtube.topics].every(item => item.score === null))
})

test('只知道发布日期的作品保留日期，可判旧作，不推断小时速度或近72小时参与人数', () => {
  const partial = work({ publishedAt: '', publishedDay: '2027-01-06' })
  const board = rank([
    partial, { ...partial, observedAt: ago(3), likes: 10 },
    work({ postId: 'old', publishedAt: '', publishedDay: '2026-12-30' }),
  ])
  const current = board.works.find(w => w.postId === partial.postId)
  assert.equal(current.publishedAt, '')
  assert.equal(current.publishedDay, '2027-01-06')
  assert.equal(current.speed, null)
  assert.equal(current.band, null)
  assert.equal(board.works.find(w => w.postId === 'old').status, '旧作')
  assert.equal(board.topics[0].authorCount, 0)
})

test('旧日报和其他二手来源不参与三榜、补缺、趋势或原帖关联', () => {
  const direct = work({ observedAt: ago(2), author: '原作者', followers: 19000, precision: 'exact', likesPrecision: 'rounded' })
  const radar = work({ source: 'radar', author: '错误作者', publishedAt: ago(1000),
    categories: ['设计教程'], followers: 30000, precision: 'exact', likes: 4000, comments: 7, inLibrary: true })
  const rows = [direct, radar, { ...radar, observedAt: ago(27) },
    { ...radar, authorId: 'id-2', postId: 'post-2' }, { ...radar, source: 'other', postId: 'post-3' }]
  const data = rank(rows)
  assert.deepEqual(data, rank([direct]))
  const view = asBoard(data, rows, Date.parse(now))
  assert.deepEqual(view, asBoard(data, [direct], Date.parse(now)))
  const { works: [item], authors: [author] } = data
  assert.equal(item.author, '原作者')
  assert.equal(item.observedAt, direct.observedAt)
  assert.equal(item.publishedAt, direct.publishedAt)
  assert.deepEqual(item.categories, direct.categories)
  assert.equal(item.value, 25)
  assert.equal(item.valuePrecision, 'rounded')
  assert.equal(item.likesPrecision, 'rounded')
  assert.equal(item.savesPrecision, 'missing')
  assert.equal(item.comments, null)
  assert.deepEqual(item.sources, ['profile'])
  assert.equal(author.followers, 19000)
  assert.equal(author.precision, 'exact')
  assert.equal(author.author, '原作者')
})

test('单帖同义和大小写重复标签只算一次，同来源三次记录才判断加速，取整互动不计算速度', () => {
  const rows = [
    work({ observedAt: ago(3), likes: 10, pinned: true }),
    work({ observedAt: ago(2), likes: 14, pinned: true }),
    work({ topics: ['ChatGPT', 'chatgpt', '#ChatGPT'], likes: 29, pinned: true }),
  ]
  const board = rank(rows)
  assert.equal(board.topics.find(t => t.topic.toLowerCase() === 'chatgpt').workCount, 1)
  assert.equal(board.works[0].status, '持续加速')
  assert.equal(board.works[0].previousSpeed, 4)
  assert.equal(rank([...rows, work({ source: 'search', observedAt: ago(0) })]).works[0].pinned, true)
  assert.equal(rank([...rows, work({ observedAt: ago(0), likesPrecision: 'rounded' })]).works[0].speed, null)
})

test('同任务双语合并且低粉爆款可观察，推荐流不计', () => {
  const rows = [
    work({postId:'a',title:'截图转可编辑PPT',topics:[],likes:3500,followers:840,precision:'exact'}),
    work({postId:'b',title:'image to editable slides',topics:[],authorId:'id-2'}),
    work({postId:'c',title:'image to editable slides',topics:[],authorId:'id-3',source:'feed'}),
  ].map(row=>({...row,...classifyMonitor(row)}))
  const result = monitorRanks({rows,platform,now,complete:true})
  assert.equal(result.works.length,2)
  assert.equal(result.authors.length,1)
  const topic=result.topics.find(t=>t.topic==='可编辑 PPT')
  assert.equal(topic.authorCount,2)
  assert.equal(topic.newCount,2)
  assert.equal(topic.status,'刚冒头')
})

test('平台活动不占话题榜，AI剪辑中英文合并到一个主题并按作者去重', () => {
  const result = rank([
    work({postId:'one',topics:['抖音精选','AI新星计划','创作阶梯计划','AI剪辑','AI视频剪辑']}),
    work({postId:'two',topics:['AIVideoEditing','foryoupage'],authorId:'id-2'}),
    work({postId:'three',topics:['抖音前沿科技首发计划','AI 视频剪辑']}),
  ])
  assert.deepEqual(result.topics.map(t=>[t.topic,t.workCount,t.authorCount]),[['AI 视频剪辑',3,2]])
})
