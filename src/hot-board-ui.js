import { networks } from './hot-monitor-options.js'
import { favoriteTheme } from './favorite-rules.js'
import { normalizeTopicTypeTags, topicWeekEnd } from './topic-week.js'

export const PLATFORMS = { douyin: '抖音', xiaohongshu: '小红书', bilibili: 'B站' }
export const METRICS = { likes: '点赞', views: '播放', saves: '收藏', comments: '评论', shares: '分享' }
export const isNumber = Number.isFinite
export const shortDay = day => day ? day.slice(5).replace('-', '.') : ''
export const weekLabel = start => shortDay(start) + ' – ' + shortDay(topicWeekEnd(start))
export const prevDay = day => new Date(Date.parse(day + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10)

export function stamp(value) {
  if (!value) return ''
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time + 8 * 3600000).toISOString().slice(0, 16).replace('T', ' ') : ''
}

export function count(n, signed = false) {
  if (!isNumber(n)) return '—'
  const unit = Math.abs(n) >= 1e8 ? 1e8 : Math.abs(n) >= 1e4 ? 1e4 : 1
  const value = unit === 1 ? String(n) : Number((n / unit).toFixed(2)) + (unit === 1e8 ? '亿' : '万')
  return (signed && n > 0 ? '+' : '') + value
}

export function percent(n) {
  if (!isNumber(n)) return '—'
  if (n && Math.abs(n) < 0.01) return n > 0 ? '<0.01%' : '>−0.01%'
  return Number(n.toFixed(2)) + '%'
}

export function externalLink(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return ''
  try { return new URL(value).href } catch { return '' }
}

export function workName(work) {
  const title = work.title || work.topic || '未命名作品'
  return title.replace(/&#(?:x27|39);|&apos;/gi, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&')
}

// 列表只省略首尾独立的话题标签。纯标签标题保留原文。
export function listTitle(title) {
  const words = title.trim().split(/\s+/u)
  const tag = word => word?.startsWith('#') && word.length > 1
  let start = 0
  let end = words.length
  while (start < end && tag(words[start])) start++
  while (end > start && tag(words[end - 1])) end--
  return words.slice(start, end).join(' ') || title
}

export function metricKeys(platform) {
  return ['bilibili', 'tiktok', 'youtube'].includes(platform) ? ['views', 'likes', 'saves'] : ['likes', 'saves']
}

function mainMetric(work) {
  return metricKeys(work.platform).find(metric => isNumber(work[metric]))
}

// 各平台单独选代表作，不合计跨平台的互动量。
export function representatives(works) {
  return Object.keys(networks).flatMap(platform => {
    const [first] = works.filter(work => work.platform === platform)
      .sort((a, b) => {
        for (const metric of metricKeys(platform)) {
          const diff = (b[metric] ?? -1) - (a[metric] ?? -1)
          if (diff) return diff
        }
        return 0
      })
    return first ? [first] : []
  })
}

export function recommendation(work) {
  const subject = (work.topic || workName(work)).slice(0, 32)
  const metric = mainMetric(work)
  const context = metric && work[metric] > 0 ? '这条在' + networks[work.platform] + '有 ' + count(work[metric]) + ' 次' + METRICS[metric] + '，' : ''
  return context + '想参考它怎么把「' + subject + '」讲给观众，尤其是开头和画面演示。'
}

export function hasGain(author) {
  return !!author.authorId && !author.inferred && isNumber(author.startFollowers) && isNumber(author.endFollowers) && isNumber(author.gain)
}

export function canRankAuthor(author, board) {
  return hasGain(author) && (board.recent || author.works.some(work => isNewWork(work, board)))
}

// 一般采样只画实测点。是否能算整周涨粉由日终记录决定，不从首尾采样值推断。
function observedTrend(author, board) {
  const from = prevDay(board.week)
  const series = new Map()
  for (const point of author.trend || []) {
    if (point.day >= from && point.day <= board.asOf && isNumber(point.followers)) {
      series.set(point.day, point.followers)
    }
  }
  if (isNumber(author.startFollowers)) series.set(from, author.startFollowers)
  if (isNumber(author.endFollowers)) series.set(board.asOf, author.endFollowers)
  return Array.from(series, ([day, followers]) => ({ day, followers })).sort((a, b) => a.day.localeCompare(b.day))
}

// 原标签优先。缺标签时沿用选题中台的内容识别规则，仅用于当前页面筛选。
function workTags(work) {
  const tags = normalizeTopicTypeTags(work.typeTags)
  if (tags.length) return tags
  const title = work.title || ''
  if (/代码视频|用代码|写代码|[Vv]ibe\s*[Cc]oding/.test(title)) return ['VibeCoding教程']
  if (/文献阅读|会议纪要|办公自动化|数据报表/.test(title)) return ['AI办公教程']
  if (/教你|怎么|如何|教程|技巧/.test(title)) {
    if (/画风|产品动画|粉笔画|排版|海报|字体设计/.test(title)) return ['设计教程']
    if (/AI|生成|剪辑/.test(title)) return ['AIGC教程']
  }
  const text = [title, work.evidence].filter(Boolean).join(' ')
  const theme = favoriteTheme(text) || favoriteTheme(work.topic)
  // “AI 动画挑战赛”等成片不应仅因带有 AI 动画标签而进入教程。
  if (theme === 'AIGC教程' && !/教程|教你|怎么|如何|制作方法|技巧|实操|入门|手把手|工作流|流程|教学|指南|详解/.test(text)) return ['AI内容']
  return theme ? [theme] : []
}

// 图片只按平台与原作编号关联。同名作者、不同平台之间不共用头像。
function boardImage(value) {
  if (typeof value !== 'string') return ''
  if (/^data:image\/(?:jpeg|png|webp|avif);base64,/i.test(value)) return value
  if (/^\/[^/\\]/.test(value)) return value
  return externalLink(value)
}

export function indexBoard(board, images = {}) {
  const works = new Map(board.works.map(work => {
    const base = './hot-board-media/' + work.platform + '-' + work.postId
    // 原帖海报优先于参考库的视频缩略图，缺海报时仍可展示原作品。
    const cover = images[base + '-poster.webp'] || boardImage(work.cover) || boardImage(work.thumbnail) || images[base + '-cover.jpg']
    const avatar = boardImage(work.authorAvatar) || boardImage(work.avatar) || images[base + '-avatar.jpg']
    return [work.key, { ...work, cover, avatar, tags: board.recent ? work.categories : workTags(work) }]
  }))
  const linked = item => item.workKeys.map(key => works.get(key)).filter(Boolean)
  const authors = board.authors.map(author => ({
    ...author, works: linked(author), trend: board.recent ? author.trend : observedTrend(author, board),
    rate: hasGain(author) && author.startFollowers > 0 ? author.rate : null,
  }))
  const byAuthor = new Map(authors.map(row => [row.key, row]))
  // 缺发布日期的笔记没有对应的周榜作者，仍允许从作品查看作者，仅供观察。
  for (const work of works.values()) {
    if (work.publishedDay || !work.author || work.author === '未知作者' || !work.authorKey) continue
    let candidate = byAuthor.get(work.authorKey)
    if (!candidate) {
      candidate = { key: work.authorKey, platform: work.platform, author: work.author, authorId: work.authorId,
        undated: true, works: [], trend: [] }
      authors.push(candidate)
      byAuthor.set(work.authorKey, candidate)
    }
    if (candidate.undated) candidate.works.push(work)
  }
  for (const author of authors) {
    const avatar = boardImage(author.avatar) || boardImage(author.authorAvatar) || author.works.find(w => w.avatar)?.avatar
    author.avatar = avatar
  }
  for (const work of works.values()) {
    const author = byAuthor.get(work.authorKey)
    if (!work.avatar && author && !author.inferred && author.platform === work.platform) work.avatar = author.avatar
  }
  const topics = board.topics.map(topic => {
    if (board.recent) return { ...topic, works: linked(topic) }
    const items = linked(topic).filter(work => isNewWork(work, board))
    return { ...topic, key: topic.workKeys[0] || topic.topic, works: items,
      previousCount: items.length === topic.workKeys.length ? topic.previousCount : null }
  }).filter(topic => topic.works.length)
  const platforms = Object.keys(PLATFORMS)
  const complete = authors.filter(row => canRankAuthor(row, board))
  const firstPlatform = rows => platforms.find(platform => rows.some(row => row.platform === platform))
  const newWorks = board.works.filter(work => isNewWork(work, board) && mainMetric(work))
  return {
    authors, topics, byAuthor, works: [...works.values()],
    defaultTab: complete.length ? 'authors' : 'works',
    authorsPlatform: firstPlatform(complete) || firstPlatform(authors),
    worksPlatform: firstPlatform(newWorks) || firstPlatform(board.works),
  }
}

export function isNewWork(work, board) {
  return Boolean(work.publishedDay && work.publishedDay >= board.week && work.publishedDay <= board.asOf && (!work.day || work.day <= board.asOf))
}

const matches = (query, ...fields) => !query || fields.join(' ').toLowerCase().includes(query)
const official = work => work.sources?.some(source => source.official)

// 先排本期榜，再搜索和筛选。只看一位作者时依然显示其实际名次。
function ranked(rows, metric, eligible, match) {
  const ordered = []
  const others = []
  for (const row of rows) {
    if (eligible(row) && isNumber(row[metric])) ordered.push(row)
    else if (match(row)) others.push({ item: row, rank: null })
  }
  ordered.sort((a, b) => b[metric] - a[metric])
  return ordered.map((item, index) => ({ item, rank: index + 1 }))
    .filter(({ item }) => match(item)).concat(others)
}

export function boardView(board, index, tab, state) {
  const query = state.query?.trim().toLowerCase() || ''
  const platform = board.recent ? board.platform : state.platform || index[tab + 'Platform'] || 'douyin'
  if (tab === 'topics') {
    if (board.recent) {
      const rows = index.topics.slice().sort((a,b) => b.authorCount - a.authorCount || (b.newCount || 0) - (a.newCount || 0))
        .map((item, i) => ({ item, rank: item.authorCount ? i + 1 : null })).filter(({item}) => matches(query, item.topic))
      return { rows, platform }
    }
    const scope = state.platform || 'all'
    const topics = index.topics.map(topic => {
      const works = scope === 'all' ? topic.works : topic.works.filter(w => w.platform === scope)
      return { ...topic, works, authorCount: new Set(works.map(w => w.authorKey)).size,
        previousCount: scope === 'all' ? topic.previousCount : null }
    }).filter(topic => topic.works.length)
    topics.sort((a, b) => b.works.length - a.works.length)
    const rows = ranked(topics, 'authorCount', () => true, row => matches(query, row.topic))
    const undated = board.works.filter(w => !w.publishedDay && (scope === 'all' || scope === w.platform)).length
    return { rows, platform: scope, undated, missingIds: rows.some(({ item }) => item.works.some(w => !w.authorId)) }
  }
  const inCategory = work => board.recent || !state.category || work.tags.includes(state.category)
  if (tab === 'authors') {
    const authors = index.authors.filter(row => row.platform === platform)
      .map(row => state.category && !board.recent ? { ...row, works: row.works.filter(inCategory) } : row)
      .filter(row => board.recent || row.works.length)
      .filter(row => !board.recent || !state.scope || (state.scope === 'following' ? row.following : row.isNew))
    const metric = state.sort || 'gain'
    const match = row => matches(query, row.author, row.authorId, ...row.works.map(workName))
    const eligible = row => canRankAuthor(row, board)
    const rows = ranked(authors, metric, eligible, match)
    // 未达排名条件的作者中，先展示有可比较记录的。
    const partialStart = rows.findIndex(row => !row.rank)
    if (partialStart >= 0) {
      const partial = rows.splice(partialStart)
      partial.sort((a, b) => b.item.trend.length - a.item.trend.length)
      rows.push(...partial)
    }
    return {
      rows, platform, metric, total: authors.length, complete: authors.filter(eligible).length,
      missingIds: authors.some(row => !row.authorId),
    }
  }
  const works = index.works.filter(row => row.platform === platform && inCategory(row))
  const overseas = board.recent && ['x','instagram','youtube','tiktok'].includes(platform)
  const available = metricKeys(platform).filter(metric => works.some(work => isNumber(work[metric])))
  if (overseas && !available.includes('likes')) available.unshift('likes')
  const preferred = state.sorts?.[platform] || (overseas ? 'likes' : undefined)
  const metric = available.includes(preferred) ? preferred : available.find(key => works.some(work => isNewWork(work, board) && isNumber(work[key]))) || available[0]
  const hasOfficial = works.some(official)
  const hasFollowers = works.some(work => isNumber(work.followers))
  const low = state.low && hasFollowers
  const onlyOfficial = state.official && hasOfficial
  const match = row => matches(query, row.author, workName(row), row.topic)
    && (!board.recent || platform !== 'x' || !board.minLikes || row.likes >= board.minLikes)
    && (!low || (isNumber(row.followers) && row.followers < 10000))
    && (!onlyOfficial || official(row))
  const rows = ranked(works, metric, work => board.recent ? !!work.publishedDay && !work.status?.startsWith('旧作') : isNewWork(work, board), match)
  return { rows, platform, available, metric, hasOfficial, hasFollowers, low, onlyOfficial }
}
