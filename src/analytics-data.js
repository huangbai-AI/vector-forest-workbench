import { addDays, dayNumber, todayDate } from './model.js'
import { workKey } from './studio-links.js'
import { normalizeDate, normalizeSnapshot } from './analytics-import.js'

export const platforms = [
  { id: 'xhs', name: '小红书', color: 'var(--chart-1)', source: 'https://creator.xiaohongshu.com/statistics/account/v2?source=official' },
  { id: 'douyin', name: '抖音', color: 'var(--chart-3)', source: 'https://creator.douyin.com/creator-micro/data/stats/overview' },
  { id: 'bilibili', name: 'B 站', color: 'var(--chart-2)', source: 'https://member.bilibili.com/platform/data-up/index' },
  { id: 'channels', name: '视频号', color: 'var(--chart-4)', source: 'https://channels.weixin.qq.com/platform/statistic/Overview' },
]

export const metrics = [
  { id: 'views', label: '观看 / 阅读', short: '观看', unit: '次', description: '各平台后台上报的观看或阅读次数之和，未跨平台去重。' },
  { id: 'impressions', label: '曝光次数', short: '曝光', unit: '次', description: '内容展示次数，汇总已有曝光记录的账号。' },
  { id: 'engagement', label: '互动次数', short: '互动', unit: '次', description: '点赞、评论、收藏和分享的合计。缺少单项时按已有项累加并标注。' },
  { id: 'netFollowers', label: '净增粉丝', short: '净增粉', unit: '人', description: '各平台统计期内的净增粉丝之和，未跨平台去重。' },
  { id: 'published', label: '发布作品', short: '发布', unit: '条', description: '统计期内各账号的发布作品数量，同一作品在不同平台分别计数。' },
]

export const MILESTONE_LABELS = {
  d1: '首日',
  d3: '第 3 天',
  d7: '第 7 天',
  d14: '第 14 天',
  d30: '第 30 天',
}

const number = new Intl.NumberFormat('zh-CN')
const fraction = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 })
export const exactNumber = value => Number.isFinite(value) ? number.format(value) : '—'
export const metricNumber = value => {
  if (!Number.isFinite(value)) return '—'
  if (Math.abs(value) >= 100000000) return fraction.format(value / 100000000) + ' 亿'
  if (Math.abs(value) >= 10000) return fraction.format(value / 10000) + ' 万'
  return number.format(value)
}

export const formatDay = (date, showYear = false) => {
  const clean = normalizeDate(date)
  if (!clean) return '—'
  return showYear ? clean.replace(/-/g, '/') : clean.slice(5).replace('-', '/')
}

export function formatRangeLabel(range, currentYear = todayDate().slice(0, 4)) {
  if (!range) return '暂无统计周期'
  if (range.all) return '全部时间'
  const from = normalizeDate(range.from)
  const to = normalizeDate(range.to)
  if (!from || !to) return '暂无统计周期'
  const showYear = from.slice(0, 4) !== to.slice(0, 4) || to.slice(0, 4) !== currentYear
  return `${formatDay(from, showYear)} – ${formatDay(to, showYear)}`
}

export function snapshotLagDays(snapshot, referenceToday = todayDate()) {
  const end = normalizeDate(snapshot?.end || snapshot?.date)
  const today = normalizeDate(referenceToday)
  if (!end || !today) return 0
  return Math.max(0, Math.round(dayNumber(today) - dayNumber(end)))
}

export const dateWithin = (date, range) => {
  if (!range) return false
  if (range.all) return true
  const clean = normalizeDate(date)
  if (!clean || !range.from || !range.to) return false
  return clean >= range.from && clean <= range.to
}

export const addSeparate = numbers => {
  const known = numbers.filter(Number.isFinite)
  return known.length ? known.reduce((sum, n) => sum + n, 0) : null
}

const ENGAGEMENT_PARTS = [
  ['likes', '点赞'],
  ['comments', '评论'],
  ['saves', '收藏'],
  ['shares', '分享'],
]

export function contentEngagementMeta(item) {
  if (!item || typeof item !== 'object') return { value: null, partial: false, present: [], missing: ['点赞', '评论', '收藏', '分享'] }
  const present = []
  const missing = []
  let sum = 0
  for (const [key, label] of ENGAGEMENT_PARTS) {
    if (Number.isFinite(item[key])) {
      present.push(label)
      sum += item[key]
    } else {
      missing.push(label)
    }
  }
  if (!present.length) return { value: null, partial: false, present, missing }
  return {
    value: sum,
    partial: missing.length > 0,
    present,
    missing,
  }
}

export const contentEngagement = item => contentEngagementMeta(item).value

export function contentInteractionRate(item) {
  const eng = contentEngagement(item)
  if (!Number.isFinite(eng) || !Number.isFinite(item?.views) || item.views <= 0) return null
  return Number(((eng / item.views) * 100).toFixed(1))
}

export const sourceState = (snapshot, platform) =>
  (snapshot?.accounts || []).some(account => account.platform === platform) ? '已读取快照' : '待接入'

export const emptySnapshot = { kind: 'empty', date: null, end: null, accounts: [], daily: [], summaries: [], contents: [] }

export function safeSnapshot(raw) {
  if (!raw || raw.kind === 'empty') return emptySnapshot
  if (raw.kind === 'sample' && Array.isArray(raw.accounts) && Array.isArray(raw.daily) && Array.isArray(raw.contents)) return raw
  return normalizeSnapshot(raw)
}

export function makeRange(days, end, customFrom = '', customTo = '') {
  const safeEnd = normalizeDate(end) || todayDate()
  if (days === 'all') {
    return { all: true, from: '', to: safeEnd }
  }
  if (days === 'custom') {
    const f = normalizeDate(customFrom) || addDays(safeEnd, -6)
    const t = normalizeDate(customTo) || safeEnd
    return f <= t ? { from: f, to: t } : { from: t, to: f }
  }
  const span = Number.isFinite(Number(days)) && Number(days) > 0 ? Math.round(Number(days)) : 7
  return { from: addDays(safeEnd, -span + 1), to: safeEnd }
}

export function previousRange(range) {
  if (!range || range.all || !range.from || !range.to) return null
  const span = Math.max(1, Math.round(dayNumber(range.to) - dayNumber(range.from) + 1))
  return { from: addDays(range.from, -span), to: addDays(range.to, -span) }
}

export function accountValues(snapshot, id, range) {
  if (!snapshot || !id || !range) {
    return { values: {}, comparisons: {}, approximate: [], dayCoverage: {}, details: null, detailsScope: null }
  }
  const summaries = Array.isArray(snapshot.summaries) ? snapshot.summaries : []
  const dailyList = Array.isArray(snapshot.daily) ? snapshot.daily : []
  const contentList = Array.isArray(snapshot.contents) ? snapshot.contents : []
  const account = (snapshot.accounts || []).find(a => a.id === id)

  const exact = !range.all
    ? summaries.find(row => row.accountId === id && row.from === range.from && row.to === range.to)
    : null

  const dailyByDay = new Map()
  for (const row of dailyList) {
    if (row?.accountId === id && dateWithin(row.day, range) && row.values) {
      dailyByDay.set(row.day, row.values)
    }
  }

  const spanDays = range.all
    ? Math.max(1, dailyByDay.size)
    : Math.max(1, Math.round(dayNumber(range.to) - dayNumber(range.from) + 1))

  const values = {}
  const approximateSet = new Set(Array.isArray(exact?.approximate) ? exact.approximate : [])
  const dayCoverage = {}

  for (const { id: key } of metrics) {
    if (exact?.values && Number.isFinite(exact.values[key])) {
      values[key] = exact.values[key]
      dayCoverage[key] = { reported: spanDays, total: spanDays }
      continue
    }
    const dailyParts = [...dailyByDay.values()].map(v => v[key]).filter(Number.isFinite)
    if (dailyParts.length > 0) {
      values[key] = addSeparate(dailyParts)
      dayCoverage[key] = { reported: dailyParts.length, total: spanDays }
      if (!range.all && dailyParts.length < spanDays) approximateSet.add(key)
      continue
    }
    if (key === 'published') {
      const accountWorks = contentList.filter(item => item.accountId === id && item.published)
      if (accountWorks.length > 0) {
        values[key] = accountWorks.filter(item => dateWithin(item.published, range)).length
        dayCoverage[key] = { reported: spanDays, total: spanDays, fromContents: true }
        continue
      }
    }
    values[key] = null
  }

  const comparisons = exact?.comparisons && typeof exact.comparisons === 'object' ? exact.comparisons : {}
  const details = exact?.details || account?.details || null
  const detailsScope = exact?.details ? 'range' : account?.details ? 'snapshot' : null

  return {
    values,
    comparisons,
    approximate: [...approximateSet],
    dayCoverage,
    details,
    detailsScope,
  }
}

export function metricSummary(snapshot, accounts, range) {
  const prev = previousRange(range)
  const list = Array.isArray(accounts) ? accounts : []
  const source = list.map(account => ({
    account,
    ...accountValues(snapshot, account.id, range),
    before: prev ? accountValues(snapshot, account.id, prev) : { values: {} },
  }))

  return Object.fromEntries(metrics.map(({ id }) => {
    const rows = source.filter(item => Number.isFinite(item.values[id]))
    const value = addSeparate(rows.map(item => item.values[id]))

    const comparable = prev ? rows.filter(item => Number.isFinite(item.before.values[id])) : []
    const currentComparableSum = comparable.length ? addSeparate(comparable.map(item => item.values[id])) : null
    const beforeComparableSum = comparable.length ? addSeparate(comparable.map(item => item.before.values[id])) : null

    let comparison = null
    let deltaDiff = null

    if (rows.length === 1 && Number.isFinite(rows[0].comparisons?.[id])) {
      comparison = rows[0].comparisons[id]
    } else if (comparable.length > 0 && Number.isFinite(currentComparableSum) && Number.isFinite(beforeComparableSum)) {
      if (id === 'netFollowers' && beforeComparableSum <= 0) {
        deltaDiff = currentComparableSum - beforeComparableSum
      } else if (beforeComparableSum !== 0) {
        comparison = ((currentComparableSum - beforeComparableSum) / Math.abs(beforeComparableSum)) * 100
      } else if (id === 'published' || currentComparableSum !== 0) {
        deltaDiff = currentComparableSum - beforeComparableSum
      }
    }

    const partialDays = rows.some(row => row.dayCoverage?.[id] && row.dayCoverage[id].reported < row.dayCoverage[id].total)
    return [id, {
      value,
      comparison,
      deltaDiff,
      comparableCount: comparable.length,
      coverage: rows.length,
      partialDays,
      approximate: rows.some(row => row.approximate.includes(id)),
    }]
  }))
}

function shortWorkTitle(title = '') {
  const clean = String(title || '').split(/[｜|]/)[0].trim()
  const firstClause = clean.split(/[，,？?！!：:。]/)[0].trim() || clean
  return firstClause.length > 14 ? firstClause.slice(0, 13) + '…' : firstClause
}

export function dailyPoints(snapshot, accounts, range, metric) {
  const list = Array.isArray(accounts) ? accounts : []
  if (!snapshot || !list.length || !range) return []
  const selected = new Set(list.map(account => account.id))
  const accountMap = Object.fromEntries(list.map(account => [account.id, account]))
  const dailyList = Array.isArray(snapshot.daily) ? snapshot.daily : []
  const contentList = Array.isArray(snapshot.contents) ? snapshot.contents : []

  // Collect published works by day for release-day attribution markers on trend charts
  const worksByDay = new Map()
  for (const item of contentList) {
    if (!item || !selected.has(item.accountId) || !item.published || !dateWithin(item.published, range)) continue
    const arr = worksByDay.get(item.published) || []
    if (!arr.some(w => w.id === item.id && w.accountId === item.accountId)) {
      arr.push({
        id: item.id,
        accountId: item.accountId,
        platform: accountMap[item.accountId]?.platform || '',
        title: item.title || '未命名作品',
        shortTitle: shortWorkTitle(item.title || '未命名作品'),
      })
      worksByDay.set(item.published, arr)
    }
  }

  const grouped = new Map()
  const reporting = new Set()

  for (const row of dailyList) {
    if (!row || !selected.has(row.accountId) || !dateWithin(row.day, range)) continue
    const val = row.values?.[metric]
    if (!Number.isFinite(val)) continue
    reporting.add(row.accountId)
    const perDay = grouped.get(row.day) || new Map()
    perDay.set(row.accountId, val)
    grouped.set(row.day, perDay)
  }

  if (metric === 'published') {
    const accountsWithDailyPub = new Set(reporting)
    for (const item of contentList) {
      if (!item || !selected.has(item.accountId) || accountsWithDailyPub.has(item.accountId)) continue
      if (!item.published || !dateWithin(item.published, range)) continue
      reporting.add(item.accountId)
      const perDay = grouped.get(item.published) || new Map()
      perDay.set(item.accountId, (perDay.get(item.accountId) || 0) + 1)
      grouped.set(item.published, perDay)
    }
  }

  if (grouped.size === 0) return []

  let fromDay = range.from
  let toDay = range.to
  if (range.all || !fromDay || !toDay) {
    const days = [...grouped.keys()].sort()
    fromDay = days[0]
    toDay = days.at(-1)
  }
  const size = Math.max(1, Math.min(400, Math.round(dayNumber(toDay) - dayNumber(fromDay) + 1)))
  return Array.from({ length: size }, (_, index) => {
    const day = addDays(fromDay, index)
    const perDay = grouped.get(day)
    const value = perDay && perDay.size > 0 ? addSeparate([...perDay.values()]) : null
    return {
      day,
      value,
      reportedCount: perDay ? perDay.size : 0,
      totalAccounts: list.length,
      partial: Boolean(perDay && perDay.size > 0 && perDay.size < list.length),
      publishedWorks: worksByDay.get(day) || [],
    }
  })
}

export function accountSparkline(snapshot, accountId, end, days = 30) {
  if (!snapshot || !accountId) return []
  const safeEnd = normalizeDate(end || snapshot.end) || todayDate()
  const range = makeRange(days, safeEnd)
  const rows = (snapshot.daily || [])
    .filter(r => r?.accountId === accountId && dateWithin(r.day, range))
    .sort((a, b) => a.day.localeCompare(b.day))
  if (rows.length < 3) return []

  for (const metric of ['views', 'netFollowers', 'engagement', 'impressions']) {
    const series = rows
      .filter(r => Number.isFinite(r.values?.[metric]))
      .map(r => ({ day: r.day, value: r.values[metric], metric }))
    if (series.length >= 3) return series
  }
  return []
}

/**
 * 单作品同天数（T+1 / T+3 / T+7）与同账号基准对比
 * 优先拿同一账号上一条作品在相同发布天数的里程碑对比，避免刚发 1 天的新视频跟攒了 30 天的老视频硬比吃亏。
 */
export function computeWorkBenchmark(item, allContents, snapshotEnd = '') {
  if (!item || !Number.isFinite(item.views) || item.views < 0) return null
  const peers = (Array.isArray(allContents) ? allContents : [])
    .filter(other => other && other.accountId === item.accountId && other.id !== item.id && Number.isFinite(other.views) && other.views > 0)

  const refEnd = normalizeDate(snapshotEnd) || todayDate()
  const pub = normalizeDate(item.published)
  const ageDays = pub && refEnd >= pub ? Math.round(dayNumber(refEnd) - dayNumber(pub)) : null

  // 1. Try same-age milestone comparison against the most recent prior work on the same account
  if (item.milestones && pub) {
    const priorWorks = peers
      .filter(other => other.published && other.published < pub && other.milestones)
      .sort((a, b) => b.published.localeCompare(a.published))

    const bucketOrder = ageDays !== null && ageDays <= 2
      ? ['d1', 'd3', 'd7', 'd14', 'd30']
      : ageDays !== null && ageDays <= 5
        ? ['d3', 'd1', 'd7', 'd14', 'd30']
        : ['d7', 'd3', 'd1', 'd14', 'd30']

    for (const bucket of bucketOrder) {
      const curM = item.milestones[bucket]
      if (!curM || !Number.isFinite(curM.views) || curM.views <= 0) continue
      const matchedPrior = priorWorks.find(p => Number.isFinite(p.milestones?.[bucket]?.views) && p.milestones[bucket].views > 0)
      if (matchedPrior) {
        const baseViews = matchedPrior.milestones[bucket].views
        const ratio = Number((curM.views / baseViews).toFixed(2))
        return {
          kind: 'same-age',
          bucket,
          ageLabel: MILESTONE_LABELS[bucket] || bucket,
          ratio,
          currentViews: curM.views,
          baselineViews: baseViews,
          baselineTitle: matchedPrior.title || '上一期',
        }
      }
    }
  }

  // 2. Fallback: compare against same-account peer average (do not penalize brand-new <=2d works below average)
  if (peers.length >= 1) {
    const avgViews = peers.reduce((sum, p) => sum + p.views, 0) / peers.length
    if (avgViews > 0) {
      const ratio = Number((item.views / avgViews).toFixed(2))
      if (ageDays !== null && ageDays <= 2 && ratio < 1) {
        return { kind: 'climbing', ageDays, currentViews: item.views, baselineViews: Math.round(avgViews) }
      }
      if (peers.length >= 2) {
        return {
          kind: 'peer-avg',
          ratio,
          currentViews: item.views,
          baselineViews: Math.round(avgViews),
        }
      }
    }
  }
  return null
}

/**
 * 确定性人话运营洞察（纯规则计算，零云端依赖，没有足够数据支撑的条目自动省略）
 */
export function generateAnalyticsInsights(snapshot, accounts, contents, range) {
  if (!snapshot || !Array.isArray(accounts) || !accounts.length || !range) return []
  const platformNameMap = Object.fromEntries(platforms.map(p => [p.id, p.name]))
  const accountMap = Object.fromEntries(accounts.map(a => [a.id, a]))
  const insights = []

  // 1. 涨粉主力平台
  const fanByPlat = platforms.map(plat => {
    const platAccounts = accounts.filter(a => a.platform === plat.id)
    const vals = platAccounts.map(a => accountValues(snapshot, a.id, range).values.netFollowers).filter(Number.isFinite)
    return vals.length ? { id: plat.id, name: plat.name, value: vals.reduce((s, v) => s + v, 0) } : null
  }).filter(Boolean).sort((a, b) => b.value - a.value)

  if (fanByPlat.length > 0 && fanByPlat[0].value > 0) {
    const posTotal = fanByPlat.filter(x => x.value > 0).reduce((s, x) => s + x.value, 0)
    const sharePct = fanByPlat.length > 1 && posTotal > 0 ? Math.round((fanByPlat[0].value / posTotal) * 100) : null
    insights.push({
      id: 'fan-leader',
      tag: '涨粉主力',
      tone: 'positive',
      text: `${range.all ? '累计' : '当前周期'}涨粉最多的是 ${fanByPlat[0].name}（+${exactNumber(fanByPlat[0].value)} 人）${
        sharePct && sharePct < 100 ? `，贡献了正向涨粉总量的 ${sharePct}%` : ''
      }。`,
    })
  }

  // 2. 发布日带粉归因（哪一期发出去当天带来了额外涨粉）
  const fanTrend = dailyPoints(snapshot, accounts, range, 'netFollowers').filter(p => Number.isFinite(p.value))
  if (fanTrend.length >= 4) {
    const pubDays = fanTrend.filter(p => p.publishedWorks?.length > 0)
    const quietDays = fanTrend.filter(p => !p.publishedWorks?.length)
    const quietAvg = quietDays.length >= 2
      ? quietDays.reduce((s, p) => s + p.value, 0) / quietDays.length
      : fanTrend.reduce((s, p) => s + p.value, 0) / fanTrend.length

    if (pubDays.length > 0 && quietAvg > 0) {
      const bestPubDay = [...pubDays].sort((a, b) => b.value - a.value)[0]
      const mult = bestPubDay.value / quietAvg
      const workLabel = bestPubDay.publishedWorks[0].shortTitle
      const extraCount = bestPubDay.publishedWorks.length > 1 ? `等 ${bestPubDay.publishedWorks.length} 条` : ''
      if (mult >= 1.25) {
        insights.push({
          id: 'release-lift',
          tag: '发片带粉',
          tone: 'positive',
          text: `${formatDay(bestPubDay.day)} 发布「${workLabel}」${extraCount}当天净增 +${exactNumber(bestPubDay.value)} 人，是平日日均（+${exactNumber(Math.round(quietAvg))} 人）的 ${mult.toFixed(1)} 倍，明显带动涨粉。`,
        })
      } else {
        insights.push({
          id: 'release-lift',
          tag: '发片带粉',
          tone: 'neutral',
          text: `发片日最高单日净增 +${exactNumber(bestPubDay.value)} 人（${formatDay(bestPubDay.day)}「${workLabel}」），与平日日均（+${exactNumber(Math.round(quietAvg))} 人）接近，近期涨粉偏长尾自然流入。`,
        })
      }
    }
  }

  // 3. 跨平台互动效率差 & 4. 干货收藏率
  const platContentStats = platforms.map(plat => {
    const items = (contents || []).filter(item => accountMap[item.accountId]?.platform === plat.id && Number.isFinite(item.views) && item.views > 0)
    if (!items.length) return null
    const views = items.reduce((s, i) => s + i.views, 0)
    if (views < 100) return null
    const engParts = items.map(i => contentEngagement(i)).filter(Number.isFinite)
    const savesParts = items.map(i => i.saves).filter(Number.isFinite)
    return {
      id: plat.id,
      name: plat.name,
      views,
      rate: engParts.length ? (engParts.reduce((s, v) => s + v, 0) / views) * 100 : null,
      savePer100: savesParts.length ? (savesParts.reduce((s, v) => s + v, 0) / views) * 100 : null,
    }
  }).filter(Boolean)

  const byRate = platContentStats.filter(p => Number.isFinite(p.rate) && p.rate > 0).sort((a, b) => b.rate - a.rate)
  if (byRate.length >= 2) {
    const top = byRate[0]
    const low = byRate.at(-1)
    const diff = top.rate / Math.max(0.1, low.rate)
    if (diff >= 1.15 && top.rate - low.rate >= 0.3) {
      insights.push({
        id: 'interaction-gap',
        tag: '互动效率',
        tone: 'info',
        text: `作品互动率最高的是 ${top.name}（${top.rate.toFixed(1)}%），最低的是 ${low.name}（${low.rate.toFixed(1)}%），相差 ${diff.toFixed(1)} 倍。`,
      })
    }
  }

  const bySave = platContentStats.filter(p => Number.isFinite(p.savePer100) && p.savePer100 > 0).sort((a, b) => b.savePer100 - a.savePer100)
  if (bySave.length > 0 && bySave[0].savePer100 >= 0.5) {
    insights.push({
      id: 'save-habit',
      tag: '干货收藏',
      tone: 'info',
      text: `${bySave[0].name} 每 100 次观看就有 ${bySave[0].savePer100.toFixed(1)} 人点收藏，观众最爱把这类内容当干货存下来。`,
    })
  }

  // 5. 本期领跑作品与同天数/同号对比
  const rankedWorks = [...(contents || [])].filter(i => Number.isFinite(i.views) && i.views > 0).sort((a, b) => b.views - a.views)
  if (rankedWorks.length > 0) {
    const champion = rankedWorks[0]
    const acc = accountMap[champion.accountId]
    const platLabel = platformNameMap[acc?.platform] || acc?.name || ''
    const bench = computeWorkBenchmark(champion, snapshot.contents || contents, snapshot.end)
    let benchSuffix = ''
    if (bench?.kind === 'same-age' && bench.ratio >= 1.1) {
      benchSuffix = `，${bench.ageLabel}表现是上一期的 ${bench.ratio.toFixed(1)} 倍`
    } else if (bench?.kind === 'peer-avg' && bench.ratio >= 1.15) {
      benchSuffix = `，是同账号平均表现的 ${bench.ratio.toFixed(1)} 倍`
    }
    insights.push({
      id: 'top-work',
      tag: '领跑作品',
      tone: 'positive',
      text: `范围内观看最高的是 ${platLabel}「${shortWorkTitle(champion.title)}」（${metricNumber(champion.views)} 观看${benchSuffix}）。`,
    })
  }

  return insights.slice(0, 5)
}

export function chartTicks(minValue, maxValue) {
  const low = Math.min(0, Number.isFinite(minValue) ? minValue : 0)
  const high = Math.max(1, Number.isFinite(maxValue) ? maxValue : 1)
  const span = high - low

  if (span <= 4) {
    const topInt = Math.ceil(high)
    const botInt = Math.floor(low)
    const step = Math.max(1, Math.ceil((topInt - botInt) / 4))
    const ticks = []
    for (let v = topInt; v >= botInt; v -= step) ticks.push(v)
    if (ticks.at(-1) !== botInt) ticks.push(botInt)
    if (botInt < 0 && !ticks.includes(0)) ticks.push(0)
    return [...new Set(ticks)].sort((a, b) => b - a)
  }

  const rawStep = span / 4
  const magnitude = 10 ** Math.floor(Math.log10(rawStep))
  const residual = rawStep / magnitude
  const niceFactor = residual <= 1 ? 1 : residual <= 2 ? 2 : residual <= 2.5 ? 2.5 : residual <= 5 ? 5 : 10
  const step = Math.max(1, Math.round(niceFactor * magnitude))
  const niceBottom = low < 0 ? -Math.ceil(Math.abs(low) / step) * step : 0
  const niceTop = Math.max(step, Math.ceil(high / step) * step)
  const count = Math.min(6, Math.max(2, Math.round((niceTop - niceBottom) / step)))
  const actualStep = (niceTop - niceBottom) / count
  const ticks = Array.from({ length: count + 1 }, (_, i) => Math.round(niceTop - actualStep * i))
  return [...new Set(ticks)].sort((a, b) => b - a)
}

export function deduplicateContents(contents) {
  const seen = new Map()
  for (const item of Array.isArray(contents) ? contents : []) {
    if (!item || typeof item !== 'object') continue
    const key = item.accountId && item.id ? workKey(item) : JSON.stringify([item.accountId || '', item.title || '', item.published || ''])
    seen.set(key, seen.has(key) ? { ...seen.get(key), ...item } : item)
  }
  return [...seen.values()]
}

export function groupContentsByProject(contents, accounts, projects, ownerMap) {
  const accountMap = Object.fromEntries((accounts || []).map(a => [a.id, a]))
  const projectMap = Object.fromEntries((projects || []).map(p => [p.id, p]))
  const groups = new Map()

  for (const item of contents) {
    const key = workKey(item)
    const ownerEntry = ownerMap?.get(key)
    const projectId = typeof ownerEntry === 'string' ? ownerEntry : ownerEntry?.owner
    if (!projectId || !projectMap[projectId]) continue
    const proj = projectMap[projectId]
    const account = accountMap[item.accountId] || (item.archivedFromSnapshot ? {
      id: item.accountId,
      platform: item.archivedPlatform || '',
      name: item.archivedAccountName || item.accountId,
    } : undefined)
    const platformId = account?.platform || item.archivedPlatform || ''
    if (!groups.has(projectId)) {
      groups.set(projectId, {
        projectId,
        project: proj,
        items: [],
        byPlatform: {},
      })
    }
    const group = groups.get(projectId)
    group.items.push({ item, account })
    if (platformId) {
      group.byPlatform[platformId] ??= []
      group.byPlatform[platformId].push({ item, account })
    }
  }

  return [...groups.values()].map(group => {
    const allItems = group.items.map(x => x.item)
    const views = addSeparate(allItems.map(x => x.views))
    const impressions = addSeparate(allItems.map(x => x.impressions))
    const engagement = addSeparate(allItems.map(x => contentEngagement(x)))
    const gained = addSeparate(allItems.map(x => x.gained))
    const latestPublished = allItems.map(x => x.published).filter(Boolean).sort().at(-1) || ''
    return {
      ...group,
      views,
      impressions,
      engagement,
      gained,
      latestPublished,
      platformCount: Object.keys(group.byPlatform).length,
    }
  }).sort((a, b) => (b.views ?? -1) - (a.views ?? -1))
}

export function makeSample(end = addDays(todayDate(), -1)) {
  const safeEnd = normalizeDate(end) || addDays(todayDate(), -1)
  const accountList = [
    { id: 'demo-xhs', platform: 'xhs', name: '示例创作账号', followers: 128400, weight: 1, details: { coverCtr: 6.8, averageWatch: 34, completion: 5.7, profileVisitors: 22470, newFollowers: 1640, lostFollowers: 210 } },
    { id: 'demo-douyin', platform: 'douyin', name: '示例视频账号', followers: 118500, weight: 0.86, details: { averageWatch: 24, completion: 11.3, newFollowers: 1420, lostFollowers: 195 } },
    { id: 'demo-bilibili', platform: 'bilibili', name: '示例教程账号', followers: 64200, weight: 0.61, details: { coverCtr: 8.2, averageWatch: 94, completion: 24.2, newFollowers: 830, lostFollowers: 88 } },
    { id: 'demo-channels', platform: 'channels', name: '示例分享账号', followers: 38200, weight: 0.41, details: { averageWatch: 27, completion: 14.6, newFollowers: 510, lostFollowers: 62 } },
  ]
  const platformRates = [
    { like: 0.056, comment: 0.006, save: 0.046, share: 0.012 }, // 小红书：高赞藏干货属性
    { like: 0.038, comment: 0.004, save: 0.018, share: 0.009 }, // 抖音：大播放基数
    { like: 0.062, comment: 0.009, save: 0.039, share: 0.015 }, // B 站：深度长视频高互动
    { like: 0.031, comment: 0.003, save: 0.014, share: 0.024 }, // 视频号：熟人转发属性高
  ]
  const titles = ['从草稿到一支完整短片', '把随手拍变成一张杂志封面', '一个能复用的个人网站', '有参考图以后，镜头会更稳吗', '新手也能看懂的动态排版', '同一个脚本做三种开头', '把电脑里的素材整理成作品集', '给一段 15 秒视频重新配色']
  const contents = accountList.flatMap((account, i) => {
    const pr = platformRates[i] || platformRates[0]
    return titles.map((title, j) => {
      const views = Math.round((18500 + (titles.length - j) * 9900 + (j * 1913 + i * 1157) % 25000) * account.weight)
      const published = addDays(safeEnd, -j * 3 - i % 2)
      const age = Math.round(dayNumber(safeEnd) - dayNumber(published))
      const milestones = {}
      if (age >= 1) milestones.d1 = { day: addDays(published, 1), ageDays: 1, views: Math.round(views * 0.42), likes: Math.round(views * pr.like * 0.42), saves: Math.round(views * pr.save * 0.42) }
      if (age >= 3) milestones.d3 = { day: addDays(published, 3), ageDays: 3, views: Math.round(views * 0.71), likes: Math.round(views * pr.like * 0.71), saves: Math.round(views * pr.save * 0.71) }
      if (age >= 7) milestones.d7 = { day: addDays(published, 7), ageDays: 7, views: Math.round(views * 0.91), likes: Math.round(views * pr.like * 0.91), saves: Math.round(views * pr.save * 0.91) }
      return {
        id: account.id + '-' + j, accountId: account.id, title,
        published, type: j % 5 === 3 ? '图文' : '视频', views,
        impressions: Math.round(views * 2.4), likes: Math.round(views * pr.like), comments: Math.round(views * pr.comment),
        saves: Math.round(views * pr.save), shares: Math.round(views * pr.share),
        gained: Math.round(views * 0.006),
        coverCtr: i === 0 || i === 2 ? Number((4.4 + j * 0.47).toFixed(1)) : null,
        averageWatch: j % 5 === 3 ? null : 22 + j * 3,
        completion: j % 5 === 3 ? null : Number((12.5 + j * 1.8 + i * 2.1).toFixed(1)),
        ...(Object.keys(milestones).length ? { milestones } : {}),
      }
    })
  })
  const daily = accountList.flatMap((account, index) => Array.from({ length: 120 }, (_, i) => {
    const day = addDays(safeEnd, i - 119)
    const wave = (1 + Math.sin(i * 0.43 + index)) / 2
    const beat = (i * 37 + index * 17) % 19 / 19
    const published = contents.filter(item => item.accountId === account.id && item.published === day).length
    const views = Math.round((4860 + 6500 * wave + 4000 * beat + i * 71 + published * 6800) * account.weight)
    return {
      day,
      accountId: account.id,
      values: {
        views,
        impressions: Math.round(views * (2.1 + wave * 0.5)),
        engagement: Math.round(views * (0.043 + beat * 0.041)),
        netFollowers: Math.round(views * (0.004 + 0.003 * wave) + published * 95 * account.weight),
        published,
      },
    }
  }))
  return { kind: 'sample', date: safeEnd, end: safeEnd, accounts: accountList, daily, summaries: [], contents }
}
