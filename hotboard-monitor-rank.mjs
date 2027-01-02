import { subjectOf } from './hotboard-subjects.mjs'
import { MONITOR_CATEGORIES, sourceNames } from './src/hot-monitor-options.js'
import { favoriteTheme } from './src/favorite-rules.js'
import { normalizeTopicTypeTag, shanghaiDate, topicWeekStart, topicWeekEnd } from './src/topic-week.js'

const hour = 3600000
const day = 24 * hour
const shift = (date, n) => new Date(Date.parse(date) + n * day).toISOString().slice(0, 10)
const unique = items => [...new Set(items.filter(Boolean))]
const distinctTopics = names => [...new Map(names.map(name => [name.toLowerCase(), name])).values()]
const count = n => Number.isSafeInteger(n) && n >= 0
const descending = (a, b) => (b ?? -Infinity) - (a ?? -Infinity)
const byNewest = (a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt)

function group(list, key) {
  const groups = new Map()
  for (const item of list) {
    const id = key(item)
    if (!groups.has(id)) groups.set(id, [])
    groups.get(id).push(item)
  }
  return groups
}

const subjects = [
  [/AI\s*(?:自动|智能)?(?:视频)?剪辑|AI\s*剪视频|\bAI[ _-]?(?:video[ _-]?)?editing\b/i, 'AI 视频剪辑'],
  [/AI\s*(?:做|制作|生成)?动画|\bAI[ _-]?animation\b/i, 'AI 动画'],
  [/体感小游戏|手势控制游戏|hand[ -]?tracking game/i, '手势控制游戏'],
  [/可编辑.{0,6}PPT|截图还原.{0,3}PPT|image to editable slides/i, '可编辑 PPT'],
  [/课堂互动游戏|教学游戏|互动课件|interactive lesson/i, '课堂互动游戏'],
  [/AI备课|希沃课件|AI做课件/i, 'AI 做课件'],
  [/角色一致|character consistency/i, '角色一致性'],
  [/会议纪要|meeting minutes/i, '会议纪要'],
  [/海报配色|封面排版|海报设计/i, '海报与封面设计'],
  [/互动网页|互动网站|interactive website/i, '互动网站'],
  [/图生视频|image.to.video/i, '图生视频'],
  [/文生视频|text.to.video/i, '文生视频'],
  [/文生图|text.to.image/i, '文生图'],
  [/AI配音|voice cloning/i, 'AI 配音'],
  [/模型横评|模型对比|model comparison/i, '模型对比'],
]

function normalizeSubject(name) {
  if (typeof name !== 'string') return ''
  const cleaned = name.normalize('NFKC').replace(/^#+/, '').trim().replace(/\s+/g, ' ').slice(0, 80)
  if (/^(?:ai|aigc|教程|热门|fyp|viral|reels|shorts|trending|推荐|人工智能|foryou(?:page)?|viralvideo|上热门|抖音精选.*|抖音.*(?:计划|大赏)|创作阶梯计划|ai新星计划|小红书成长笔记|流量扶持计划)$/i.test(cleaned)) return ''
  return subjects.find(([rule]) => rule.test(cleaned))?.[1] || subjectOf(cleaned) || cleaned
}

function monitorTags(raw) {
  const tags = typeof raw === 'string' ? raw.split(/[,，、;|#\n]+/) : Array.isArray(raw) ? raw : []
  return unique(tags.map(normalizeTopicTypeTag).filter(tag => MONITOR_CATEGORIES.includes(tag)))
}

const aiSubject = /(?:^|[^a-z])ai(?:gc)?(?![a-z])|人工智能|大模型|多模态|智能体|文生图|图生视频|文生视频|即梦|可灵|通义|豆包|智谱|千问|ChatGPT|OpenAI|GPT[- ]?\d|Claude|Codex|Gemini|DeepSeek|Qwen|Seedance|Seedream|Midjourney|Kling|LibTV|Sora|Veo\d?|Nano[ -]?Banana|\bLLM\b/i
const news = /资讯|新闻|快讯|速递|(?:AI|行业|科技|模型|智能)\s*(?:日报|周报|早报)|动态(?!图|海报)|行业解读|新功能|新版本|上线|上新|更新|升级|开源|官宣|推出|发布会|发布了?新|新(?:一代)?\s*(?:AI\s*)?(?:产品|工具|模型)来了|实测|测评|评测|横评|对比|介绍|工具推荐|抢先体验|首发体验|\b(?:news|updates?|launch(?:es|ed)?|releases?|reviews?|comparison|announc(?:es|ed))\b/i
const tutorial = /教程|教你|教会|如何|怎么|技巧|实操|流程|攻略|教学|零基础|学会|保姆级|方法分享|经验分享|制作分享|制作案例|制作过程|创作过程|幕后制作|复刻同款|指南|入门|手把手|制作方法|拆解|tutorial|how to|step.by.step|workflow|guide/i
const narrative = /短片|电影(?!感)|短剧|剧集|动画|漫剧|连续剧|番剧|\b(?:film|movie|series|animation)\b/i

function isAiFilm(text) {
  if (!narrative.test(text) || /功能|新闻|资讯|实测|测评|评测|横评|介绍|非\s*AI|未使用\s*AI|工具|模型|技术|制作软件|征集|招募|报名|影评|解说|盘点|行业|发展|趋势/i.test(text)) return false
  const genre = /(?:^|[^a-z])(?:AI(?:GC)?|人工智能)\s*(?:原创|科幻|奇幻|悬疑|剧情|微|系列|首部|\s){0,3}(?:短片|电影(?!感)|短剧|剧集|动画|漫剧|连续剧|番剧)|\bAI[ -](?:generated[ -])?(?:short[ -])?(?:film|movie|series|animation)\b/i
  const produced = /(?:即梦|可灵|Seedance|AI(?:GC)?|人工智能)\s*(?:拍摄|拍了|拍的|做的|制作|做出|做了|生成|创作)|用\s*(?:即梦|可灵|Seedance|AI).{0,12}(?:拍|做|制作|生成)/i
  return genre.test(text) || produced.test(text)
}

// 原库的“AI内容”曾覆盖泛 AI，读榜时也要复核。只看作品信息，不把搜索词当作证据。
function monitorCategories(text, tags, author) {
  const ai = aiSubject.test(text)
  // 发布和评测中的“如何体验”“深度拆解”也可能只是资讯标题。
  const releaseReview = ai && /发布会|发布.{0,8}(?:新模型|新产品|新版本)|深度评测|产品评测|模型评测/.test(text)
  const teaching = tutorial.test(releaseReview ? text.replace(/拆解|如何.{0,5}体验/g, '') : text)
  const categories = tags.filter(tag => tag !== 'AI内容' && (tag !== 'AI资讯' || !teaching))
  if (!teaching && ai && isAiFilm(text) && tags.includes('AI内容')) return [...categories, 'AI内容']
  if (categories.length) return categories
  const theme = favoriteTheme(text)
  if (!teaching) {
    if (ai && isAiFilm(text)) return ['AI内容']
    const modelNews = /模型(?:横评|对比|实测|测评|评测|介绍|发布|动态)|(?:介绍|实测|评测|发布).{0,8}模型|model (?:comparison|review)/i.test(text)
    const productNews = /(?:模型|产品|工具|版本|OpenAI|GPT|Gemini|Claude|DeepSeek|Seedance|即梦|可灵)[\d.\s-]*发布|发布.{0,12}(?:模型|产品|工具|版本|GPT|Gemini|Claude|DeepSeek|Seedance)/i.test(text)
    if (modelNews || (ai && (news.test(text) || productNews))) return ['AI资讯']
    // 资讯作者只在作品本身有 AI 线索且未明确属于教程、成片时作为辅助判断。
    if (ai && /^(赛文乔伊|朋克周|产品经)$/.test(author)) return ['AI资讯']
  }
  if (/体感小游戏|手势控制游戏|互动课件|互动网页|教学游戏|vibe\s*coding|hand.tracking game|interactive website/i.test(text)) categories.push('VibeCoding教程')
  if (/封面排版|海报配色|动效包装|海报设计|版式设计|动效设计|视觉设计|字体设计|poster design/i.test(text)) categories.push('设计教程')
  if (/会议纪要|自动批改|汇报\s*PPT|办公自动化|生成周报|AI\s*(?:做|生成)?(?:课件|PPT)|可编辑.{0,6}PPT|image to editable slides/i.test(text)) categories.push('AI办公教程')
  if (/创意转场|互动简历|反常识开头/.test(text)) categories.push('其他灵感')
  if (teaching && ((ai && (narrative.test(text) || /剪辑|剪视频|做视频/.test(text))) || /角色一致|实拍转动画|AI\s*(?:配音|修图|生图|视频)|文生图|图生视频|image.to.video|text.to.image|AI video/i.test(text))) categories.push('AIGC教程')
  if (theme && theme !== 'AI内容' && (!theme.endsWith('教程') || teaching)) categories.push(theme)
  return unique(categories)
}

export function classifyMonitor(row) {
  const text = [row.title, row.description, row.evidence, row.transcript].filter(Boolean).join(' ').normalize('NFKC')
  const original = monitorTags(row.typeTags)
  const supplied = Array.isArray(row.topics) ? row.topics : []
  const categories = monitorCategories([text, row.topic, ...supplied].filter(Boolean).join(' '),
    original.length ? original : monitorTags(row.categories), row.author)
  const topics = distinctTopics([
    ...supplied.map(normalizeSubject), normalizeSubject(row.topic), subjectOf(text),
    ...subjects.filter(([rule]) => rule.test(text)).map(([, topic]) => topic),
    ...Array.from(text.matchAll(/#([\p{L}\p{N}_-]+)/gu), match => normalizeSubject(match[1])),
  ].filter(Boolean)).slice(0, 12)
  if (!topics.length) {
    const label = text.match(/(?:\b(?:ChatGPT|OpenAI|Claude|Codex|Gemini|DeepSeek|Seedance|ComfyUI|Midjourney|Kling|LibTV|Nano[ -]?Banana|Vibe[ -]?Coding)\b|即梦|可灵|AI\s*(?:修图|动画|短片|生图|视频|办公|设计|产品|新闻|资讯|模型)|提示词|数字人|智能体)/i)
    if (label) topics.push(label[0].replace(/^AI\s*/i, 'AI '))
  }
  return { categories, topics }
}

// 百分位是严格低于本项的有效样本占比，并列同分。少于 20 个可比值不判前 20%。
function positions(items, key) {
  const sorted = items.map(item => item[key]).filter(Number.isFinite).sort((a, b) => a - b)
  const scores = new Map()
  if (sorted.length >= 20) sorted.forEach((n, i) => {
    if (!scores.has(n)) scores.set(n, 100 * i / sorted.length)
  })
  return scores
}

function scoreGroup(items, weights) {
  const keys = Object.keys(weights).filter(key => items.some(item => Number.isFinite(item[key])))
  const total = keys.reduce((sum, key) => sum + weights[key], 0)
  if (!total || items.length < 20) return
  const ranks = new Map(keys.map(key => [key, positions(items, key)]))
  for (const item of items) {
    // 个别缺项不重新分权。只有整组缺失的指标才移除，并记录公式版本与实际参与项。
    if (!keys.every(key => ranks.get(key).has(item[key]))) continue
    item.score = Math.round(keys.reduce((sum, key) => sum + weights[key] * ranks.get(key).get(item[key]), 0) / total * 100) / 100
    item.scoreVersion = 'v1:' + keys.join('+')
  }
}

// 历史库也可能混有二手来源。三榜、趋势和原帖信息都只用平台原始记录与授权日终数据。
function platformRows(rows, platform, time) {
  return rows.filter(r => r.platform === platform && Date.parse(r.observedAt) <= time &&
    r.source !== 'feed' && Object.hasOwn(sourceNames, r.source))
}

export function meetsFollowerThreshold({ followers, precision }) {
  // “约 1 万”可能由不足一万取整而来，不能据此列为候选。
  return count(followers) && (precision === 'exact' ? followers >= 10000 : precision === 'rounded' && followers > 10000)
}

function latestFollowers(rows) {
  // 补录日终按统计时点排序。同刻有不同读数时，不能仅凭其中一个较高的数字晋级。
  let latest, time = -Infinity
  for (const row of rows) {
    if (!count(row.followers) || !['rounded', 'exact'].includes(row.precision)) continue
    const at = Date.parse(row.cutoffAt || row.observedAt)
    if (!Number.isFinite(at) || at > Date.parse(row.observedAt)) continue
    if (at > time || (at === time && meetsFollowerThreshold(latest) && !meetsFollowerThreshold(row))) {
      latest = row
      time = at
    }
  }
  return latest
}

function followerStats(rows, asOf, start, youtube) {
  const latest = latestFollowers(rows)
  const exact = rows.filter(r => r.precision === 'exact' && count(r.followers))
  const closes = new Map()
  const samples = new Map()
  for (const row of exact) {
    const time = Date.parse(row.cutoffAt || row.observedAt)
    if (!Number.isFinite(time) || time > Date.parse(row.observedAt)) continue
    const local = new Date(time + 8 * hour).toISOString()
    const date = local.slice(0, 10)
    // 截止时间必须来自日终数据；页面在深夜读到的数字也只属于普通观测。
    if (row.cutoffAt) {
      if (local.slice(11, 16) === '23:59' || row.cutoffAt === date) {
        if (!closes.has(date)) closes.set(date, { values: new Set(), sources: new Set() })
        closes.get(date).values.add(row.followers)
        closes.get(date).sources.add(row.source)
      }
    } else {
      const key = [row.source, local.slice(11, 16), date].join('|')
      if (!samples.has(key)) samples.set(key, row.followers)
      else if (samples.get(key) !== row.followers) samples.set(key, null)
    }
  }
  function closeChange(from, to) {
    const left = closes.get(from), right = closes.get(to)
    if (left?.values.size !== 1 || right?.values.size !== 1 || ![...left.sources].some(s => right.sources.has(s))) return null
    const [a] = left.values, [b] = right.values
    return { gain: b - a, rate: a ? (b - a) * 100 / a : null }
  }
  const current = youtube ? null : closeChange(start, asOf)
  const previous = youtube ? null : closeChange(shift(start, -7), shift(asOf, -7))
  const result = {
    followers: latest?.followers ?? null, precision: latest?.precision || 'missing',
    observedAt: latest?.cutoffAt || latest?.observedAt || rows[0]?.observedAt || '', source: latest?.source || rows[0]?.source || '',
    gain: current?.gain ?? null, rate: current?.rate ?? null, previousGain: previous?.gain ?? null,
    dailyGain: closeChange(shift(asOf, -1), asOf)?.gain ?? null,
    rollingGain: closeChange(shift(asOf, -7), asOf)?.gain ?? null,
    observedGain: null, observedDays: null,
    conflict: [start, asOf].some(date => closes.get(date)?.values.size > 1),
  }
  if (!latest || latest.cutoffAt || latest.precision !== 'exact') return result
  const local = new Date(Date.parse(latest.observedAt) + 8 * hour).toISOString()
  const date = local.slice(0, 10)
  const prefix = latest.source + '|' + local.slice(11, 16) + '|'
  const last = samples.get(prefix + date)
  if (last == null) return result
  const change = n => {
    const value = samples.get(prefix + shift(date, -n))
    return value == null ? null : last - value
  }
  result.dailyGain ??= change(1)
  result.rollingGain ??= change(7)
  for (const [key, value] of samples) {
    if (!key.startsWith(prefix) || value == null) continue
    const days = (Date.parse(date) - Date.parse(key.slice(-10))) / day
    if (days > (result.observedDays || 0)) {
      result.observedDays = days
      result.observedGain = last - value
    }
  }
  return result
}

const ageBand = hours => hours >= 0 ? [6, 24, 72, 168, Infinity].find(end => hours <= end) : null
const mainMetric = platform => ['bilibili', 'youtube', 'tiktok'].includes(platform) ? 'views' : 'likes'
const comparable = (row, metric) => count(row[metric]) && row[metric + 'Precision'] !== 'rounded'
const workGroup = (work, category) => [category || work.categories[0], work.format, work.metric, work.band].join('|')

function summarizeWork(ordered, now, platform) {
  const primary = ordered[0]
  const profile = ordered.find(row => row.source === 'profile')
  const ids = unique(ordered.map(row => row.authorId))
  const published = ordered.find(r => r.publishedAt?.includes('T') && Date.parse(r.publishedAt) <= now)
  const publishedAt = published?.publishedAt || ''
  const publishedDay = publishedAt ? shanghaiDate(publishedAt)
    : ordered.map(r => r.publishedDay || r.publishedAt).find(date => /^\d{4}-\d{2}-\d{2}$/.test(date) &&
        Number.isFinite(Date.parse(date)) && shanghaiDate(date) === date && date <= shanghaiDate(now)) || ''
  const definitelyOld = publishedDay && publishedDay < shanghaiDate(now - 6 * day)
  const age = (now - Date.parse(publishedAt)) / hour
  const topics = distinctTopics(ordered.flatMap(r => [...(r.topics || []).map(normalizeSubject), subjectOf(r.title)]).filter(Boolean))
  const tags = unique(ordered.flatMap(r => monitorTags(r.categories)))
  const titles = unique(ordered.map(r => r.title))
  const categories = monitorCategories([...titles, ...topics].join(' ').normalize('NFKC'), tags, primary.author)
  const metric = mainMetric(platform)
  const sample = ordered.find(row => count(row[metric]))
  const time = Date.parse(sample?.observedAt)
  const prior = until => ordered.find(row => row.source === sample.source &&
    Date.parse(row.observedAt) >= Date.parse(publishedAt) && Date.parse(row.observedAt) < until && comparable(row, metric))
  const before = publishedAt && sample && comparable(sample, metric) && prior(time)
  const older = before && prior(Date.parse(before.observedAt))
  const previousSpeed = older ? (before[metric] - older[metric]) * hour /
    (Date.parse(before.observedAt) - Date.parse(older.observedAt)) : null
  const speed = before ? (sample[metric] - before[metric]) * hour / (time - Date.parse(before.observedAt)) : null
  const recent = before && now - Date.parse(before.observedAt) <= day
  let status = age <= 6 ? '刚发布' : '近期新作'
  if (!publishedAt) status = definitelyOld ? '旧作' : publishedDay ? '仅知发布日期' : '发布日期待核'
  else if (age > 168) status = recent && speed > 0 ? '旧作复热' : '旧作'
  else if (recent && previousSpeed > 0 && speed > previousSpeed) status = '持续加速'
  const work = {
    platform, postId: primary.postId, url: primary.url, title: primary.title, authorId: ids.length === 1 ? ids[0] : '',
    author: primary.author, profileUrl: primary.profileUrl, publishedAt, publishedDay, pinned: Boolean(profile?.pinned ?? primary.pinned),
    categories, topics, sources: unique(ordered.map(r => r.source)), source: sample?.source || primary.source,
    observedAt: sample?.observedAt || primary.observedAt, format: primary.format || primary.type || '',
    metric, value: sample?.[metric] ?? null, speed, previousSpeed, multiple: null, status, score: null, fast: false,
    band: ageBand((time - Date.parse(publishedAt)) / hour),
  }
  for (const key of ['likes', 'views', 'comments', 'saves', 'shares', 'coins', 'impressions', 'reposts']) {
    const reading = ordered.find(r => count(r[key]))
    work[key] = reading?.[key] ?? null
    work[key + 'Precision'] = reading ? reading[key + 'Precision'] || 'exact' : 'missing'
    if (reading && reading.source !== work.source) work[key + 'Source'] = reading.source
  }
  work.valuePrecision = work[metric + 'Precision']
  return work
}

function scoreWorks(works, observations, category) {
  // 历史基线用每个旧作品在相同年龄段的一次实测值，同条内容不重复投票。
  const history = new Map()
  for (const work of works) {
    if (!work.authorId || !work.publishedAt || !work.categories.length) continue
    const published = Date.parse(work.publishedAt)
    const bands = new Set()
    for (const row of observations.get(work.postId)) {
      const band = ageBand((Date.parse(row.observedAt) - published) / hour)
      if (!band || band === Infinity || bands.has(band) || !comparable(row, work.metric)) continue
      bands.add(band)
      const key = work.authorId + '|' + workGroup({ ...work, band }, category)
      if (!history.has(key)) history.set(key, [])
      history.get(key).push({ published, value: row[work.metric] })
    }
  }
  const eligible = works.filter(w => w.categories.length && w.valuePrecision === 'exact' && w.band && w.band !== Infinity &&
    w.status !== '旧作' && w.status !== '旧作复热')
  for (const work of eligible) {
    const key = work.authorId + '|' + workGroup(work, category)
    const earlier = history.get(key)?.filter(r => r.published < Date.parse(work.publishedAt)).map(r => r.value).sort((a,b) => a - b)
    if (!earlier || earlier.length < 5) continue
    const mid = Math.floor(earlier.length / 2)
    const median = earlier.length % 2 ? earlier[mid] : (earlier[mid - 1] + earlier[mid]) / 2
    if (median) work.multiple = work.value / median
  }
  for (const list of group(eligible, w => workGroup(w, category)).values()) {
    const positionsBySpeed = positions(list, 'speed')
    for (const work of list) {
      work.fast = work.speed > 0 && positionsBySpeed.get(work.speed) >= 80
      if (work.fast && work.status === '刚发布') work.status = '新作起量'
    }
    scoreGroup(list, { speed: 45, value: 30, multiple: 25 })
  }
}

function rankAuthors({ authors, records, works, category, asOf, start, now, platform }) {
  const byAuthor = group(works.filter(w => w.authorId), w => w.authorId)
  const rowsById = group(records.filter(r => r.authorId), r => r.authorId)
  const accounts = new Map(authors.filter(a => a.platform === platform && a.authorId).map(a => [a.authorId, a]))
  for (const [authorId, list] of rowsById) {
    if (!accounts.has(authorId)) {
      const { author, profileUrl } = list[0]
      accounts.set(authorId, { platform, authorId, author, profileUrl, following: null, firstSeen: list.at(-1).observedAt })
    }
  }
  const ranked = []
  for (const account of accounts.values()) {
    const list = byAuthor.get(account.authorId) || []
    const selected = category ? list.filter(w => w.categories.includes(category)) : list
    if (category && !selected.length) continue
    const samples = rowsById.get(account.authorId) || []
    const stats = followerStats(samples, asOf, start, platform === 'youtube')
    const following = account.following == null ? null : Boolean(account.following)
    const breakout = list.some(w => w.likes >= 3000 && w.publishedDay && !w.status.startsWith('旧作'))
    if (!following && !meetsFollowerThreshold(stats) && !breakout) continue
    const categories = unique(list.flatMap(w => w.categories))
    const last12 = list.filter(w => !w.pinned && w.publishedDay)
      .sort((a, b) => b.publishedDay.localeCompare(a.publishedDay) || descending(Date.parse(a.publishedAt), Date.parse(b.publishedAt))).slice(0, 12)
    const matches = (category ? [category] : categories).map(tag => {
      const subset = last12.filter(w => w.categories.includes(tag))
      return { category: tag, count: subset.length, days: new Set(subset.map(w => w.publishedDay)).size }
    }).sort((a, b) => b.count - a.count || b.days - a.days)
    const consistent = matches.some(match => match.count >= 3 && match.days >= 2)
    const active = selected.filter(w => now - Date.parse(w.publishedAt) <= 7 * day)
    const speeds = active.map(w => w.speed).filter(Number.isFinite)
    const firstSeen = account.firstSeen || samples.at(-1)?.observedAt || ''
    ranked.push({
      platform, authorId: account.authorId, author: account.author, profileUrl: account.profileUrl, firstSeen,
      following,
      isNew: !following && Date.parse(firstSeen) <= now && now - Date.parse(firstSeen) <= 14 * day,
      ...stats,
      categories, matches, workCount: selected.length,
      tracking: consistent ? '持续跟踪' : selected.length >= 2 ? '观察' : selected.length ? '单篇' : '待核',
      matchRatio: last12.length && matches.length ? matches[0].count / last12.length : null,
      fastRatio: speeds.length ? active.filter(w => w.fast).length / speeds.length : null,
      bestSpeed: speeds.length ? Math.max(...speeds) : null,
      score: null,
    })
  }
  if (platform !== 'youtube') {
    const eligible = ranked.filter(a => a.matches.length && (a.gain != null || a.isNew))
    for (const list of group(eligible, a => [a.matches[0].category, a.gain == null].join('|')).values()) {
      scoreGroup(list, list[0].gain == null ? { bestSpeed: 60, matchRatio: 25 }
        : { gain: 40, rate: 25, fastRatio: 20, matchRatio: 15 })
    }
  }
  return ranked.sort((a,b) => descending(a.gain,b.gain) || descending(a.score,b.score) ||
    descending(Date.parse(a.firstSeen), Date.parse(b.firstSeen)))
}

function inTopicWindow(work, now) {
  if (work.publishedAt) return now - Date.parse(work.publishedAt) < 6 * day
  return !work.publishedDay || work.publishedDay >= shanghaiDate(now - 6 * day)
}

function rankTopics(works, now, complete, platform, category) {
  const topics = new Map()
  for (const work of works) {
    if (!inTopicWindow(work, now)) continue
    for (const topic of work.topics) {
      const id = topic.toLowerCase()
      if (!topics.has(id)) topics.set(id, { topic, list: [] })
      topics.get(id).list.push(work)
    }
  }
  const result = []
  for (const { topic, list } of topics.values()) {
    const recent = list.filter(w => now - Date.parse(w.publishedAt) < 3 * day)
    const previous = list.filter(w => now - Date.parse(w.publishedAt) >= 3 * day)
    const authors = items => new Set(items.map(w => w.authorId).filter(Boolean))
    const current = authors(recent)
    const before = authors(previous)
    const fastCount = authors(recent.filter(w => w.fast)).size
    const todayCount = authors(recent.filter(w => now - Date.parse(w.publishedAt) < day)).size
    const authorCount = current.size
    const newCount = complete ? [...current].filter(id => !before.has(id)).length : null
    const status = authorCount >= 3 && fastCount >= 2 ? '正在扩散' : todayCount >= 2 ? '刚冒头'
      : !authorCount && !before.size ? '待核' : complete && authorCount < before.size ? '热度回落'
      : complete && !before.size && authorCount ? '新出现' : '观察中'
    const lead = recent[0] || list[0]
    result.push({
      platform, topic, authorCount, workCount: recent.length, previousCount: complete ? before.size : null,
      newCount, fastCount, fastRatio: authorCount ? fastCount / authorCount : null, status,
      title: lead.title, url: lead.url, categories: unique(list.flatMap(w => w.categories)),
      searchTrend: null, score: null,
    })
  }
  if (platform !== 'youtube') {
    const eligible = result.filter(item => item.categories.length && item.authorCount)
    for (const list of group(eligible, item => category || item.categories[0]).values()) {
      scoreGroup(list, { authorCount: 40, newCount: 30, fastRatio: 20, searchTrend: 10 })
    }
  }
  return result.sort((a, b) => descending(a.score, b.score) || b.authorCount - a.authorCount || b.workCount - a.workCount)
}

export function monitorRanks({ authors = [], rows = [], now, platform, category = '', complete = false }) {
  const time = typeof now === 'number' ? now : Date.parse(now)
  const asOf = shift(shanghaiDate(time), -1)
  const week = topicWeekStart(asOf)
  const records = platformRows(rows, platform, time).sort(byNewest)
  const observations = group(records.filter(r => r.postId && !r.repost && !r.duplicateOf), r => r.postId)
  const all = Array.from(observations.values(), list => summarizeWork(list, time, platform))
  const works = category ? all.filter(w => w.categories.includes(category)) : [...all]
  if (platform !== 'youtube') scoreWorks(works, observations, category)
  works.sort((a,b) => descending(a.score, b.score) || descending(a.speed, b.speed) ||
    descending(a.value, b.value) || byNewest(a,b))
  return {
    platform, category, asOf, week, complete, works,
    authors: rankAuthors({ authors, records, works: all, category, asOf, start: shift(week, -1), now: time, platform }),
    topics: rankTopics(works, time, complete, platform, category),
  }
}

// 仅在读取时转换为线上三榜的字段。周档、导入表和采集库各自保存。
export function asBoard(data, rows, time) {
  const { platform, week, asOf } = data
  const direct = platformRows(rows, platform, time)
  const records = group(direct.filter(r => r.postId), r => r.postId)
  const daily = group(direct.filter(r => r.authorId && count(r.followers)), r => r.authorId)
  const accounts = new Map(data.authors.map(a => [a.authorId, a]))
  const audience = new Map(Array.from(daily, ([id, samples]) => [id, latestFollowers(samples)]))
  const key = id => platform + ':' + id
  const works = data.works.map(work => {
    const author = accounts.get(work.authorId)
    const samples = records.get(work.postId) || []
    const sources = [work.source, ...work.sources.filter(s => s !== work.source)].map(s => {
      const row = samples.findLast(r => r.source === s)
      return { name: sourceNames[s], day: row ? shanghaiDate(row.observedAt) : '', url: row?.url }
    })
    const reading = author || audience.get(work.authorId)
    return { ...work, key: key(work.postId), authorKey: author ? key(work.authorId) : '',
      author: work.author || author?.author, followers: reading?.followers, precision: reading?.precision,
      day: shanghaiDate(work.observedAt), topic: work.topics.join('、'), typeTags: work.categories, sources,
      inLibrary: samples.some(r => r.inLibrary) }
  })
  const byAuthor = group(works, w => w.authorId)
  const authors = data.authors.map(a => {
    const points = new Map()
    for (const row of daily.get(a.authorId) || []) {
      if (row.precision !== 'exact') continue
      const day = shanghaiDate(row.cutoffAt || row.observedAt)
      if (day < shift(week, -1) || points.get(day)?.closing) continue
      points.set(day, { day, followers: row.followers, closing: !!row.cutoffAt })
    }
    return { ...a, key: key(a.authorId), author: a.author || a.authorId,
      startFollowers: a.gain == null ? null : points.get(shift(week,-1))?.followers,
      endFollowers: a.gain == null ? null : points.get(asOf)?.followers,
      trend: [...points.values()].sort((a,b) => a.day.localeCompare(b.day)),
      workKeys: (byAuthor.get(a.authorId) || []).map(w => w.key) }
  })
  const related = new Map()
  for (const work of works) {
    if (!inTopicWindow(work, time)) continue
    for (const topic of work.topics) {
      const id = topic.toLowerCase()
      if (!related.has(id)) related.set(id, [])
      related.get(id).push(work.key)
    }
  }
  const topics = data.topics.map(t => ({ ...t, key: key(t.topic), workKeys: related.get(t.topic.toLowerCase()) || [] }))
  return { ...data, recent: true, end: topicWeekEnd(week), works, authors, topics }
}
