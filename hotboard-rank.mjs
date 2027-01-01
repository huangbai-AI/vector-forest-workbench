import { topicWeekStart, topicWeekEnd, shanghaiDate, cleanScrapedTitleNoise } from './src/topic-week.js'
import { canonicalPostKey, isOwnAuthor } from './src/favorite-rules.js'
import { parseWeeklyLikes, parseWeeklyPublished, resolveWeeklyHotUrl } from './topics.mjs'

export const shiftDay = (date, n) => new Date(Date.parse(date) + n * 86400000).toISOString().slice(0, 10)
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null
const text = (value, limit) => typeof value === 'string' ? value.trim().slice(0, limit) : ''
const aiTerm = /(?:^|[^a-z])(?:ai(?![a-z])|aigc|llm|gpt|chatgpt|claude|codex|gemini|midjourney|deepseek|seedance|libtv|sora\b|comfyui|openai|nano[ -]?banana|qwen|grok\b|openclaw|kling\b)|人工智能|大模型|智能体|提示词|文生图|图生视频|文生视频|即梦|可灵|通义千问|豆包(?:大模型|视频|助手|生成|[\d ])|数字人/i
const topicRules = [
  [/seedance/i, 'Seedance'], [/chatgpt|openai|\bgpt/i, 'ChatGPT'], [/claude/i, 'Claude'],
  [/codex/i, 'Codex'], [/gemini/i, 'Gemini'], [/deepseek/i, 'DeepSeek'], [/comfyui/i, 'ComfyUI'],
  [/即梦/, '即梦'], [/可灵/, '可灵'], [/libtv/i, 'LibTV'], [/豆包/, '豆包'],
  [/提示词/, '提示词'], [/智能体|agent/i, '智能体'], [/漫剧|动画/, 'AI 动画'],
  [/电影|短片|视频|剪辑|打斗/, 'AI 视频'], [/摄影|修图|绘画|生图|插画/, 'AI 影像'],
  [/开发|编程|代码|vibe coding/i, 'AI 编程'], [/办公|表格|PPT/i, 'AI 办公'],
]

// 只判断作品本身，不把作者名称、内部点评或搜索词当成 AI 证据。
export function fromCandidate(row, today, library = false) {
  if (!row || row.deletedAt || (library && row.category !== '参考')) return
  if (row.captureMode === 'favorite_sync' || row.topicSource === 'favorite_sync' || row.favoriteTheme) return
  const title = cleanScrapedTitleNoise(text(row.title || row.aiTitle, 300))
  const description = text(row.sourceDescription || (!library && row.description), 1200)
  const content = (title + ' ' + description).replace(/#[^#\s]+/g, ' ').trim()
  const explicit = content.match(aiTerm)
  if (!title || !explicit) return
  const key = canonicalPostKey(row)
  if (!/^(douyin:\d{15,21}|xiaohongshu:[a-f\d]{24}|bilibili:(?:BV[\w]{10}|av\d+)(?::p\d+)?)$/.test(key)) return
  const [platform, ...ids] = key.split(':')
  const url = resolveWeeklyHotUrl({ ...row, url: row.resolvedUrl || row.url }, platform)
  if (!url || canonicalPostKey(url) !== key) return
  const author = text(row.sourceAuthor || row.author, 120).replace(/\s*·\s*\d+(?:小时|天|分钟)前$/, '')
  const authorId = text(row.authorId || row.sourceAuthorId, 140)
  if (isOwnAuthor(author, authorId, platform)) return
  const captured = row.capturedAt || row.createdAt || row.collectedOn
  const observedAt = Number.isFinite(Date.parse(captured)) ? new Date(captured).toISOString() : ''
  const day = observedAt ? shanghaiDate(observedAt) : today
  const { publishedAt } = parseWeeklyPublished(row.publishedAt, row.publishedLabel)
  if (day > today || publishedAt > today || (!publishedAt && library && !observedAt)) return
  const topic = topicRules.find(([rule]) => rule.test(content))?.[1] || text((row.toolsMentioned || [])[0], 60) || 'AI 应用'
  const feed = row.captureMode === 'feed_scroll' || /刷流/.test(row.keyword || row.weeklyHotKeyword)
  const source = feed ? '刷流发现' : !library || row.topicSource === 'weekly_hot' ? '关键词搜索' : '团队参考库'
  return {
    kind: library ? 'library' : 'search', platform, postId: ids.join(':'), author, authorId, title,
    url, publishedDay: publishedAt, observedAt, day, topic, evidence: description !== title ? description.slice(0, 160) : '',
    source, sourceUrl: url, likes: parseWeeklyLikes(row.likes ?? row.likesLabel).likes,
    views: count(row.sourceViews ?? row.views), comments: count(row.sourceComments ?? row.comments),
    saves: count(row.saves), shares: count(row.shares), followers: count(row.followers),
  }
}

export const workKey = row => row.platform + ':' + row.postId
const authorKey = row => row.authorId ? row.platform + ':id:' + row.authorId : 'work:' + workKey(row)
const byDate = (a, b) => a.day.localeCompare(b.day) || (a.observedAt || '').localeCompare(b.observedAt || '')
const priority = { sheet: 4, radar: 3, search: 2, library: 1 }
const latest = (a, b) => byDate(b, a) || priority[b.kind] - priority[a.kind]
const metrics = ['likes', 'views', 'saves', 'comments', 'shares', 'followers']

function group(rows, key) {
  const grouped = new Map()
  for (const row of rows) {
    const id = key(row)
    if (!grouped.has(id)) grouped.set(id, [])
    grouped.get(id).push(row)
  }
  return grouped
}

// 日报可能缺少作者编号。同名本身不合并，需同一期精确粉丝数也匹配，且其他重叠日没有矛盾。
// 这只影响当期的作品归组，不创建长期身份，不能补全日终涨粉。
function linkObservedWorks(works, groups, asOf) {
  const anonymous = works.filter(w => !w.authorId && w.publishedDay && w.author !== '未知作者')
  for (const sameName of group(anonymous, w => w.platform + ':' + w.author).values()) {
    if (sameName.length < 2) continue
    const values = new Map()
    const seen = new Map()
    let conflict = false
    for (const work of sameName) {
      for (const row of groups.get(work.key)) {
        if (row.kind !== 'radar' || row.day > asOf || !row.followers || row.author !== work.author) continue
        if (values.has(row.day) && values.get(row.day) !== row.followers) conflict = true
        values.set(row.day, row.followers)
        if (!seen.has(row.day)) seen.set(row.day, new Set())
        seen.get(row.day).add(work)
      }
    }
    if (conflict) continue
    for (const matching of seen.values()) {
      if (matching.size < 2) continue
      const keys = new Set([...matching].map(w => w.authorKey))
      const joined = [...keys].sort()[0]
      for (const work of sameName) {
        if (!keys.has(work.authorKey)) continue
        work.authorKey = joined
        work.inferred = true
      }
    }
  }
}

function collectWorks(rows, week, asOf, library) {
  const works = []
  const groups = group(rows, workKey)
  for (const [key, records] of groups) {
    records.sort(latest)
    const ordered = [...records].sort((a, b) => priority[b.kind] - priority[a.kind])
    const primary = ordered[0]
    const publishedDay = ordered.find(r => r.publishedDay)?.publishedDay || ''
    const date = publishedDay || primary.day
    if (date < week || date > asOf) continue
    // 当周新发作品可以在之后发现，指标使用可核查的采样值，不冒充周内累计。
    const sample = records.find(r => r.day <= asOf) || records.at(-1)
    const usable = records.filter(r => r.day <= sample.day)
    const authorId = ordered.find(r => r.authorId)?.authorId || ''
    const ref = library.get(key)
    const topicId = primary.kind === 'radar' && primary.sourceUrl?.match(/#t-\d+$/)?.[0]
    const work = {
      key, platform: primary.platform, postId: primary.postId, title: primary.title,
      url: primary.url, author: ordered.find(r => r.author)?.author || '未知作者', authorId,
      authorKey: authorKey({ ...primary, authorId }), publishedDay, day: sample.day,
      observedAt: sample.observedAt || '', inLibrary: Boolean(ref),
      cover: ref?.cover || records.find(r => r.cover)?.cover || '',
      topic: primary.topic, topicId: topicId || primary.topic, evidence: primary.evidence || '',
      sources: [...group(records, r => r.source + '|' + r.day + '|' + (r.sourceUrl || '')).values()]
        .map(([r]) => ({ name: r.source, url: r.sourceUrl || '', day: r.day, rank: r.rank ?? null, official: Boolean(r.official) })),
    }
    for (const metric of metrics) work[metric] = usable.find(r => r[metric] != null)?.[metric] ?? null
    works.push(work)
  }
  linkObservedWorks(works, groups, asOf)
  return { works, groups }
}

function authorsFor(works, groups, previous, week, asOf) {
  const start = shiftDay(week, -1)
  const authors = []
  const before = group(previous.filter(row => row.kind === 'sheet' && row.day === start && row.authorId), authorKey)
  for (const [key, list] of group(works.filter(w => w.publishedDay), w => w.authorKey)) {
    const records = list.flatMap(w => groups.get(w.key)).concat(before.get(key) || []).sort(byDate)
    const samples = new Map()
    const closes = new Map()
    // 日报是采样时刻，不能用清晨快照替代日终，也不能用同名账号补齐周初。
    for (const row of records) {
      if (row.day >= start && row.day <= asOf && row.followers != null) samples.set(row.day, row.followers)
      if (row.kind !== 'sheet' || !row.authorId || authorKey(row) !== key) continue
      if (row.followers != null && row.day >= start && row.day <= asOf) closes.set(row.day, row.followers)
      if (row.startFollowers != null && topicWeekStart(row.publishedDay) === week) closes.set(start, row.startFollowers)
    }
    for (const [day, followers] of closes) samples.set(day, followers)
    const trend = [...samples].map(([day, followers]) => ({ day, followers })).sort(byDate)
    const startFollowers = closes.get(start) ?? null
    const endFollowers = closes.get(asOf) ?? null
    const gain = startFollowers != null && endFollowers != null ? endFollowers - startFollowers : null
    const rate = gain != null && startFollowers > 0 ? gain * 100 / startFollowers : null
    const { platform, author, authorId } = list[0]
    authors.push({ key, platform, author, authorId, inferred: Boolean(list[0].inferred), startFollowers, endFollowers, gain, rate,
      followers: trend.at(-1)?.followers ?? null, trend, workKeys: list.map(w => w.key) })
  }
  return authors
}

function topicStats(works) {
  const result = new Map()
  for (const [id, groupWorks] of group(works.filter(w => w.publishedDay), w => w.topicId)) {
    result.set(id, {
      topic: groupWorks.sort((a, b) => b.day.localeCompare(a.day))[0].topic,
      authorCount: new Set(groupWorks.map(w => w.authorKey)).size,
      workKeys: groupWorks.map(w => w.key),
    })
  }
  return result
}

export function rankWeek({ week, today, rows, previous = [], library = new Map() }) {
  const end = topicWeekEnd(week)
  const asOf = end < today ? end : shiftDay(today, -1)
  const { works, groups } = collectWorks(rows, week, asOf, library)
  const authors = authorsFor(works, groups, previous, week, asOf)
  const prev = topicStats(collectWorks(previous, shiftDay(week, -7), shiftDay(asOf, -7), new Map()).works)
  const topics = [...topicStats(works)].map(([id, item]) => ({
    ...item, previousCount: prev.size ? prev.get(id)?.authorCount ?? 0 : null,
  }))
  return { week, end, asOf, works, authors, topics }
}
