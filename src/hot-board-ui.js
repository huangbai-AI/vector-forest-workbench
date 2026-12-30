import { topicWeekEnd } from './topic-week.js'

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
  return work.title || work.topic || '未命名作品'
}

export function metricKeys(platform) {
  return platform === 'bilibili' ? ['views', 'likes', 'saves'] : ['likes', 'saves']
}

function mainMetric(work) {
  return metricKeys(work.platform).find(metric => isNumber(work[metric]))
}

// 各平台单独选代表作，不合计跨平台的互动量。
export function representatives(works) {
  return Object.keys(PLATFORMS).flatMap(platform => {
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
  const context = metric && work[metric] > 0 ? '这条在' + PLATFORMS[work.platform] + '有 ' + count(work[metric]) + ' 次' + METRICS[metric] + '，' : ''
  return context + '想参考它怎么把「' + subject + '」讲给观众，尤其是开头和画面演示。'
}

export function hasGain(author) {
  return !!author.authorId && !author.inferred && isNumber(author.startFollowers) && isNumber(author.endFollowers) && isNumber(author.gain)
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

export function indexBoard(board) {
  const works = new Map(board.works.map(work => [work.key, work]))
  const linked = item => item.workKeys.map(key => works.get(key)).filter(Boolean)
  const authors = board.authors.map(author => ({
    ...author, works: linked(author), trend: observedTrend(author, board),
    rate: hasGain(author) && author.startFollowers > 0 ? author.rate : null,
  }))
  const topics = board.topics.map(topic => ({ ...topic, key: topic.workKeys[0] || topic.topic, works: linked(topic) }))
  const platforms = Object.keys(PLATFORMS)
  const complete = authors.filter(hasGain)
  const firstPlatform = rows => platforms.find(platform => rows.some(row => row.platform === platform))
  const newWorks = board.works.filter(work => isNewWork(work, board) && mainMetric(work))
  return {
    authors, topics, byAuthor: new Map(authors.map(row => [row.key, row])),
    defaultTab: complete.length ? 'authors' : 'works',
    authorsPlatform: firstPlatform(complete) || firstPlatform(authors),
    worksPlatform: firstPlatform(newWorks) || firstPlatform(board.works),
  }
}

export function isNewWork(work, board) {
  return Boolean(work.publishedDay && work.publishedDay >= board.week && work.publishedDay <= board.asOf)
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
  const platform = state.platform || index[tab + 'Platform'] || 'douyin'
  if (tab === 'topics') {
    const rows = ranked(index.topics, 'authorCount', () => true, row => matches(query, row.topic))
    return { rows, missingIds: board.works.some(work => !work.authorId && isNewWork(work, board)) }
  }
  if (tab === 'authors') {
    const authors = index.authors.filter(row => row.platform === platform)
    const metric = state.sort || 'gain'
    const match = row => matches(query, row.author, row.authorId, ...row.works.map(workName))
    const rows = ranked(authors, metric, hasGain, match)
    // 未达排名条件的作者中，先展示有可比较记录的。
    const partialStart = rows.findIndex(row => !row.rank)
    if (partialStart >= 0) {
      const partial = rows.splice(partialStart)
      partial.sort((a, b) => b.item.trend.length - a.item.trend.length)
      rows.push(...partial)
    }
    return {
      rows, platform, metric, total: authors.length, complete: authors.filter(hasGain).length,
      missingIds: authors.some(row => !row.authorId),
    }
  }
  const works = board.works.filter(row => row.platform === platform)
  const available = metricKeys(platform).filter(metric => works.some(work => isNumber(work[metric])))
  const preferred = state.sorts?.[platform]
  const metric = available.includes(preferred) ? preferred : available.find(key => works.some(work => isNewWork(work, board) && isNumber(work[key]))) || available[0]
  const hasOfficial = works.some(official)
  const hasFollowers = works.some(work => isNumber(work.followers))
  const low = state.low && hasFollowers
  const onlyOfficial = state.official && hasOfficial
  const match = row => matches(query, row.author, row.title, row.topic)
    && (!low || (isNumber(row.followers) && row.followers < 10000))
    && (!onlyOfficial || official(row))
  const rows = ranked(works, metric, work => isNewWork(work, board), match)
  return { rows, platform, available, metric, hasOfficial, hasFollowers, low, onlyOfficial }
}
