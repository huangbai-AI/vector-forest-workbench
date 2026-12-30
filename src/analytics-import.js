import { dayFromNumber, dayNumber, todayDate } from './model.js'
import { workUrl } from './studio-links.js'

export const KNOWN_PLATFORMS = ['xhs', 'douyin', 'bilibili', 'channels']

const PLATFORM_ALIASES = [
  ['xhs', /^(?:xhs|xiaohongshu|red|redbook|小红书)$/i],
  ['douyin', /^(?:douyin|dy|tiktok_cn|抖音)$/i],
  ['bilibili', /^(?:bilibili|bili|b站|b\s*站|哔哩哔哩)$/i],
  ['channels', /^(?:channels|weixin|wechat|sph|视频号|微信视频号)$/i],
]

const PLATFORM_NAMES = {
  xhs: '小红书',
  douyin: '抖音',
  bilibili: 'B 站',
  channels: '视频号',
}

export function normalizePlatform(value) {
  if (typeof value !== 'string') return ''
  const clean = value.trim()
  if (!clean) return ''
  for (const [id, pattern] of PLATFORM_ALIASES) {
    if (pattern.test(clean)) return id
  }
  return ''
}

export function detectPlatformFromText(text = '') {
  const sample = String(text || '')
  if (/小红书|笔记标题|笔记ID|小眼睛|赞藏|creator\.xiaohongshu|xiaohongshu\.com|xhs|(?:^|[-_])red(?:[-_]|$)/i.test(sample)) return 'xhs'
  if (/视频号|channels\.weixin|微信视频号|公众号转发|(?:^|[-_])(?:channels|sph)(?:[-_]|$)/i.test(sample)) return 'channels'
  if (/bilibili|哔哩哔哩|b站|b\s*站|稿件|投币|弹幕|bvid|b23\.tv|(?:^|[-_])bili(?:[-_]|$)/i.test(sample)) return 'bilibili'
  if (/抖音|douyin|iesdouyin|完播率.*5s|抖音号|(?:^|[-_])dy(?:[-_]|$)/i.test(sample)) return 'douyin'
  return ''
}

export function normalizeDate(value) {
  if (value === null || value === undefined || value === '') return ''
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Excel serial date (1900 system: 1899-12-30 is day 0 -> Unix epoch 1970-01-01 is 25569)
    if (value > 30000 && value < 80000) {
      return validYmd(dayFromNumber(Math.floor(value - 25569)))
    }
    // Unix timestamp in seconds or milliseconds
    const ms = value > 1e11 ? value : value > 1e9 ? value * 1000 : NaN
    if (Number.isFinite(ms)) return validYmd(shanghaiYmdFromMs(ms))
    return ''
  }
  const raw = String(value).trim()
  if (!raw) return ''
  if (/^\d{5}(?:\.\d+)?$/.test(raw)) {
    const serial = Number(raw)
    if (serial > 30000 && serial < 80000) return validYmd(dayFromNumber(Math.floor(serial - 25569)))
  }
  if (/^\d{10,13}$/.test(raw)) {
    const num = Number(raw)
    const ms = raw.length === 13 ? num : num * 1000
    return validYmd(shanghaiYmdFromMs(ms))
  }
  const ymdMatch = raw.match(/(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})/)
  if (ymdMatch) {
    const [, y, m, d] = ymdMatch
    return validYmd(`${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`)
  }
  const compactMatch = raw.match(/^(\d{4})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/)
  if (compactMatch) {
    return validYmd(`${compactMatch[1]}-${compactMatch[2]}-${compactMatch[3]}`)
  }
  return ''
}

export function extractTime(value) {
  if (typeof value !== 'string') return ''
  const match = value.trim().match(/(?:T|\s)(\d{1,2}):(\d{2})/)
  if (!match) return ''
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return ''
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

function shanghaiYmdFromMs(ms) {
  const date = new Date(ms)
  if (!Number.isFinite(+date)) return ''
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date)
}

function validYmd(ymd) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return ''
  const parsed = new Date(ymd + 'T00:00:00Z')
  if (!Number.isFinite(+parsed) || parsed.toISOString().slice(0, 10) !== ymd) return ''
  return ymd
}

export function normalizeNumber(value, { percent = false, duration = false, integer = false } = {}) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null
    const scaled = percent && value > 0 && value < 1 && String(value).includes('.') ? Number((value * 100).toFixed(2)) : value
    return integer ? Math.round(scaled) : Number(scaled.toFixed(2))
  }
  let text = String(value).trim()
  if (!text || /^[-—–/\\暂无无nullNaN]+$/i.test(text)) return null

  if (duration) {
    const hms = text.match(/^(\d+):(\d{1,2}):(\d{1,2})(?:\.\d+)?$/)
    if (hms) return Number(hms[1]) * 3600 + Number(hms[2]) * 60 + Number(hms[3])
    const ms = text.match(/^(\d+):(\d{1,2})(?:\.\d+)?$/)
    if (ms) return Number(ms[1]) * 60 + Number(ms[2])
    const cnMinSec = text.match(/(?:(\d+(?:\.\d+)?)\s*分(?:钟)?)?\s*(\d+(?:\.\d+)?)\s*秒/)
    if (cnMinSec) return Math.round((Number(cnMinSec[1] || 0) * 60 + Number(cnMinSec[2])) * 10) / 10
    const secOnly = text.match(/^(-?\d+(?:\.\d+)?)\s*s$/i)
    if (secOnly) return Number(secOnly[1])
  }

  const hasPercentSymbol = text.endsWith('%') || text.endsWith('％')
  if (hasPercentSymbol) text = text.slice(0, -1).trim()

  let multiplier = 1
  if (/[亿]/.test(text)) {
    multiplier = 1e8
    text = text.replace(/亿/g, '').trim()
  } else if (/[万wW]/.test(text)) {
    multiplier = 1e4
    text = text.replace(/[万wW]/g, '').trim()
  } else if (/k$/i.test(text)) {
    multiplier = 1e3
    text = text.slice(0, -1).trim()
  }

  text = text.replace(/,/g, '').replace(/[人个次条篇秒元+]/g, '').trim()
  if (!/^[-+]?\d+(?:\.\d+)?$/.test(text)) return null
  const num = Number(text) * multiplier
  if (!Number.isFinite(num)) return null
  if (percent && !hasPercentSymbol && num > 0 && num <= 1 && text.includes('.') && /^0\.0*\d/.test(text)) {
    // Keep values like 0.45 as 0.45% only if already percent-formatted; Excel raw decimal 0.068 -> 6.8%
    const converted = Number((num * 100).toFixed(2))
    return integer ? Math.round(converted) : converted
  }
  return integer ? Math.round(num) : Number(num.toFixed(2))
}

function safeUrl(value) {
  if (typeof value !== 'string') return ''
  const raw = value.trim()
  if (!raw) return ''
  const extracted = raw.match(/https?:\/\/[^\s，。；！？）】"'<>]+/i)?.[0] || raw
  try {
    const parsed = new URL(extracted)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.toString()
  } catch {}
  return ''
}

function stableHash(input) {
  let h = 2166136261
  const str = String(input)
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(36)
}

function extractPlatformContentId(url = '') {
  if (!url) return ''
  const normalized = workUrl(url)
  const match = normalized.match(/(?:xiaohongshu\.com\/item\/|douyin\.com\/video\/|bilibili\.com\/video\/)([A-Za-z0-9_-]+)/)
  return match ? match[1] : ''
}

const CONTENT_NUMERIC_FIELDS = [
  ['views', { integer: true }],
  ['impressions', { integer: true }],
  ['likes', { integer: true }],
  ['comments', { integer: true }],
  ['saves', { integer: true }],
  ['shares', { integer: true }],
  ['gained', { integer: true }],
  ['danmaku', { integer: true }],
  ['coins', { integer: true }],
  ['coverCtr', { percent: true }],
  ['completion', { percent: true }],
  ['averageWatch', { duration: true }],
]

const DAILY_NUMERIC_FIELDS = ['views', 'impressions', 'engagement', 'netFollowers', 'published', 'newFollowers', 'lostFollowers']
const DETAIL_NUMERIC_FIELDS = [
  ['coverCtr', { percent: true }],
  ['averageWatch', { duration: true }],
  ['completion', { percent: true }],
  ['profileVisitors', { integer: true }],
  ['newFollowers', { integer: true }],
  ['lostFollowers', { integer: true }],
]

const DETAIL_ALIASES = {
  coverCtr: ['coverCtr', 'ctr'],
  averageWatch: ['averageWatch', 'avgWatchSeconds', 'avgWatch'],
  completion: ['completion', 'completionRate'],
  profileVisitors: ['profileVisitors', 'visitors'],
  newFollowers: ['newFollowers', 'gainedFollowers'],
  lostFollowers: ['lostFollowers', 'unfollowed'],
}

function normalizeDetails(raw) {
  if (!raw || typeof raw !== 'object') return undefined
  const out = {}
  for (const [key, opts] of DETAIL_NUMERIC_FIELDS) {
    const candidates = DETAIL_ALIASES[key] || [key]
    let rawVal
    for (const alias of candidates) {
      if (raw[alias] !== undefined && raw[alias] !== null && raw[alias] !== '') {
        rawVal = raw[alias]
        break
      }
    }
    const val = normalizeNumber(rawVal, opts)
    if (Number.isFinite(val)) out[key] = val
  }
  return Object.keys(out).length ? out : undefined
}

const MILESTONE_BUCKETS = [
  ['d1', 1, 1],
  ['d3', 2, 4],
  ['d7', 6, 8],
  ['d14', 12, 16],
  ['d30', 27, 35],
]

export function milestoneBucketForAge(ageDays) {
  if (!Number.isFinite(ageDays) || ageDays < 0) return ''
  for (const [bucket, minAge, maxAge] of MILESTONE_BUCKETS) {
    if (ageDays >= minAge && ageDays <= maxAge) return bucket
  }
  return ''
}

function normalizeMilestones(rawMilestones) {
  if (!rawMilestones || typeof rawMilestones !== 'object') return undefined
  const out = {}
  for (const [bucket] of MILESTONE_BUCKETS) {
    const entry = rawMilestones[bucket]
    if (!entry || typeof entry !== 'object') continue
    const day = normalizeDate(entry.day ?? entry.date)
    const ageDays = normalizeNumber(entry.ageDays, { integer: true })
    const cleanEntry = {
      ...(day ? { day } : {}),
      ...(Number.isFinite(ageDays) && ageDays >= 0 ? { ageDays } : {}),
    }
    let hasMetric = false
    for (const field of ['views', 'impressions', 'likes', 'comments', 'saves', 'shares', 'gained']) {
      const rawFieldVal = field === 'gained' ? (entry.gained ?? entry.netFollowers ?? entry.newFollowers) : entry[field]
      const val = normalizeNumber(rawFieldVal, { integer: true })
      if (Number.isFinite(val)) {
        cleanEntry[field] = val
        hasMetric = true
      }
    }
    if (hasMetric) out[bucket] = cleanEntry
  }
  return Object.keys(out).length ? out : undefined
}

function attachCurrentMilestone(item, snapshotDate) {
  const pub = normalizeDate(item.published)
  const snapDay = normalizeDate(snapshotDate)
  if (!pub || !snapDay || snapDay < pub) return item
  const ageDays = Math.round(dayNumber(snapDay) - dayNumber(pub))
  const bucket = milestoneBucketForAge(ageDays)
  if (!bucket) return item
  const entry = { day: snapDay, ageDays }
  let hasMetric = false
  for (const field of ['views', 'impressions', 'likes', 'comments', 'saves', 'shares', 'gained']) {
    if (Number.isFinite(item[field])) {
      entry[field] = item[field]
      hasMetric = true
    }
  }
  if (!hasMetric) return item
  return {
    ...item,
    milestones: {
      ...(item.milestones || {}),
      [bucket]: { ...(item.milestones?.[bucket] || {}), ...entry },
    },
  }
}

function mergeContentRecord(prev, next) {
  const merged = { ...prev }
  for (const key of ['id', 'title', 'published', 'time', 'type', 'url', 'shareUrl', 'resolvedUrl', 'projectId', 'ownerId', 'ownerName']) {
    if (next[key] && (key !== 'title' || next.title !== '未命名作品' || !merged.title)) {
      merged[key] = next[key]
    }
  }
  if (!merged.title) merged.title = '未命名作品'
  for (const [field] of CONTENT_NUMERIC_FIELDS) {
    if (Number.isFinite(next[field])) merged[field] = next[field]
  }
  if (prev.milestones || next.milestones) {
    const combinedMilestones = { ...(prev.milestones || {}) }
    for (const [bucket, entry] of Object.entries(next.milestones || {})) {
      combinedMilestones[bucket] = { ...(combinedMilestones[bucket] || {}), ...entry }
    }
    if (Object.keys(combinedMilestones).length) merged.milestones = combinedMilestones
  }
  return merged
}

export function normalizeSnapshot(raw) {
  const empty = { kind: 'empty', date: null, end: null, accounts: [], daily: [], summaries: [], contents: [] }
  if (!raw || typeof raw !== 'object' || raw.kind === 'empty') return empty

  const kind = raw.kind === 'sample' ? 'sample' : 'backend'
  const accountMap = new Map()
  const aliasToAccountId = new Map()

  for (const item of Array.isArray(raw.accounts) ? raw.accounts : []) {
    if (!item || typeof item !== 'object') continue
    const platform = normalizePlatform(item.platform) || detectPlatformFromText(item.id || item.name || '')
    if (!platform) continue
    const id = String(item.id || `${platform}-main`).trim()
    if (!id) continue
    const name = String(item.name || PLATFORM_NAMES[platform] + '账号').trim()
    const followers = normalizeNumber(item.followers, { integer: true })
    const details = normalizeDetails(item.details)
    const existing = accountMap.get(id)
    const nextAcc = {
      ...(existing || {}),
      id,
      platform,
      name: name || existing?.name || PLATFORM_NAMES[platform] + '账号',
      ...(Number.isFinite(followers) ? { followers } : existing?.followers !== undefined ? { followers: existing.followers } : {}),
      ...(item.followersApproximate ? { followersApproximate: true } : {}),
      ...(item.ownerId ? { ownerId: String(item.ownerId) } : {}),
      ...(item.ownerName ? { ownerName: String(item.ownerName) } : {}),
      ...(details || existing?.details ? { details: { ...(existing?.details || {}), ...(details || {}) } } : {}),
    }
    accountMap.set(id, nextAcc)
    aliasToAccountId.set(`${platform}:${nextAcc.name.toLowerCase()}`, id)
  }

  function resolveAccountId(record) {
    const directId = String(record?.accountId || '').trim()
    if (directId && accountMap.has(directId)) return directId
    const platform = normalizePlatform(record?.platform) || detectPlatformFromText(directId || record?.accountName || record?.url || '')
    if (!platform) return ''
    const accName = String(record?.accountName || '').trim()
    if (accName) {
      const aliased = aliasToAccountId.get(`${platform}:${accName.toLowerCase()}`)
      if (aliased) return aliased
    }
    // Auto-create account if snapshot omitted top-level account entry for a valid platform
    const fallbackId = directId || `${platform}-main`
    if (!accountMap.has(fallbackId)) {
      const createdName = accName || PLATFORM_NAMES[platform] + '账号'
      accountMap.set(fallbackId, { id: fallbackId, platform, name: createdName })
      aliasToAccountId.set(`${platform}:${createdName.toLowerCase()}`, fallbackId)
    }
    return fallbackId
  }

  const dailyMap = new Map()
  let maxDay = ''
  for (const row of Array.isArray(raw.daily) ? raw.daily : []) {
    if (!row || typeof row !== 'object') continue
    const day = normalizeDate(row.day || row.date)
    const accountId = resolveAccountId(row)
    if (!day || !accountId) continue
    if (day > maxDay) maxDay = day
    const key = `${accountId}\0${day}`
    const prev = dailyMap.get(key) || { accountId, day, values: {} }
    const src = row.values && typeof row.values === 'object' ? row.values : row
    for (const metric of DAILY_NUMERIC_FIELDS) {
      const val = normalizeNumber(src[metric], { integer: true })
      if (Number.isFinite(val)) prev.values[metric] = val
    }
    dailyMap.set(key, prev)
  }

  const summaryMap = new Map()
  for (const row of Array.isArray(raw.summaries) ? raw.summaries : []) {
    if (!row || typeof row !== 'object') continue
    const from = normalizeDate(row.from)
    const to = normalizeDate(row.to)
    const accountId = resolveAccountId(row)
    if (!from || !to || from > to || !accountId) continue
    if (to > maxDay) maxDay = to
    const key = `${accountId}\0${from}\0${to}`
    const prev = summaryMap.get(key) || { accountId, from, to, values: {}, comparisons: {}, approximate: [] }
    const srcValues = row.values && typeof row.values === 'object' ? row.values : {}
    for (const metric of DAILY_NUMERIC_FIELDS) {
      const val = normalizeNumber(srcValues[metric], { integer: true })
      if (Number.isFinite(val)) prev.values[metric] = val
    }
    if (row.comparisons && typeof row.comparisons === 'object') {
      for (const [k, v] of Object.entries(row.comparisons)) {
        const num = normalizeNumber(v)
        if (Number.isFinite(num)) prev.comparisons[k] = num
      }
    }
    if (Array.isArray(row.approximate)) {
      prev.approximate = [...new Set([...prev.approximate, ...row.approximate.filter(x => typeof x === 'string')])]
    }
    const details = normalizeDetails(row.details)
    if (details) prev.details = { ...(prev.details || {}), ...details }
    summaryMap.set(key, prev)
  }

  const contentMap = new Map()
  const rawContentsList = [
    ...(Array.isArray(raw.contents) ? raw.contents : []),
    ...(Array.isArray(raw.works) ? raw.works : []),
    ...(Array.isArray(raw.notes) ? raw.notes : []),
    ...(Array.isArray(raw.videos) ? raw.videos : []),
    ...(Array.isArray(raw.accounts) ? raw.accounts.flatMap(acc => {
      if (!acc || typeof acc !== 'object') return []
      const nested = acc.contents || acc.works || acc.notes || acc.videos
      if (!Array.isArray(nested)) return []
      return nested.map(w => (w && typeof w === 'object' ? { accountId: acc.id, platform: acc.platform, accountName: acc.name, ...w } : null)).filter(Boolean)
    }) : []),
  ]
  for (const item of rawContentsList) {
    if (!item || typeof item !== 'object') continue
    const accountId = resolveAccountId(item)
    if (!accountId) continue
    const url = safeUrl(item.url || item.link)
    const shareUrl = safeUrl(item.shareUrl)
    const resolvedUrl = safeUrl(item.resolvedUrl)
    const rawPubSource = item.published ?? item.publishedAt ?? item.publishDate ?? item.publishTime ?? item.createdAt ?? item.createTime
    const published = normalizeDate(rawPubSource)
    const time = String(item.time || '').trim() || extractTime(String(rawPubSource || ''))
    if (published && published > maxDay) maxDay = published
    const title = String(item.title || item.name || '').trim() || '未命名作品'
    const rawId = String(item.id ?? '').trim() || extractPlatformContentId(url || resolvedUrl || shareUrl)
    const id = rawId || `auto-${stableHash(`${accountId}:${title}:${published}`)}`

    const normalizedItem = {
      id,
      accountId,
      title,
      published,
      ...(time ? { time } : {}),
      ...(item.type ? { type: /图/.test(String(item.type)) ? '图文' : /视|短片/.test(String(item.type)) ? '视频' : String(item.type).trim().slice(0, 12) } : {}),
      ...(url ? { url } : {}),
      ...(shareUrl ? { shareUrl } : {}),
      ...(resolvedUrl ? { resolvedUrl } : {}),
      ...(item.projectId ? { projectId: String(item.projectId).trim() } : {}),
      ...(item.ownerId ? { ownerId: String(item.ownerId).trim() } : {}),
      ...(item.ownerName ? { ownerName: String(item.ownerName).trim() } : {}),
    }
    const contentFieldSource = {
      ...item,
      gained: item.gained ?? item.netFollowers ?? item.newFollowers,
      completion: item.completion ?? item.completionRate,
      coverCtr: item.coverCtr ?? item.ctr,
      averageWatch: item.averageWatch ?? item.avgWatchSeconds ?? item.avgWatch,
    }
    for (const [field, opts] of CONTENT_NUMERIC_FIELDS) {
      const val = normalizeNumber(contentFieldSource[field], opts)
      if (Number.isFinite(val)) normalizedItem[field] = val
    }
    const existingMilestones = normalizeMilestones(item.milestones)
    if (existingMilestones) normalizedItem.milestones = existingMilestones
    const key = `${accountId}\0${id}`
    const prev = contentMap.get(key)
    contentMap.set(key, prev ? mergeContentRecord(prev, normalizedItem) : normalizedItem)
  }

  const accounts = [...accountMap.values()]
  const daily = [...dailyMap.values()].sort((a, b) => a.day.localeCompare(b.day))
  const summaries = [...summaryMap.values()]

  const explicitDate = raw.dateInferred ? '' : normalizeDate(raw.date)
  const explicitEnd = raw.dateInferred ? '' : normalizeDate(raw.end)
  const inferredMax = [maxDay, explicitDate].filter(Boolean).sort().at(-1) || ''
  const hasRealDate = Boolean(explicitEnd || inferredMax)
  const end = explicitEnd || inferredMax || todayDate()
  const date = explicitDate || end
  const contents = [...contentMap.values()].map(item => (kind === 'backend' && hasRealDate) ? attachCurrentMilestone(item, end) : item)

  if (!accounts.length && !contents.length && !daily.length) return empty

  return {
    kind,
    date,
    end,
    ...(hasRealDate ? {} : { dateInferred: true }),
    accounts,
    daily,
    summaries,
    contents,
  }
}

export function mergeSnapshots(existingRaw, incomingRaw) {
  const base = normalizeSnapshot(existingRaw)
  let seededIncoming = incomingRaw
  if (base.kind !== 'empty' && incomingRaw && typeof incomingRaw === 'object') {
    const incomingAccounts = Array.isArray(incomingRaw.accounts) ? incomingRaw.accounts : []
    const declaredIds = new Set(incomingAccounts.map(a => a?.id).filter(Boolean))
    const referencedIds = new Set([
      ...(Array.isArray(incomingRaw.contents) ? incomingRaw.contents.map(c => c?.accountId) : []),
      ...(Array.isArray(incomingRaw.daily) ? incomingRaw.daily.map(d => d?.accountId) : []),
      ...(Array.isArray(incomingRaw.summaries) ? incomingRaw.summaries.map(s => s?.accountId) : []),
    ].filter(Boolean))
    const inherited = base.accounts
      .filter(a => referencedIds.has(a.id) && !declaredIds.has(a.id))
      .map(a => ({ id: a.id, platform: a.platform, name: a.name }))
    if (inherited.length) {
      seededIncoming = { ...incomingRaw, accounts: [...inherited, ...incomingAccounts] }
    }
  }
  const next = normalizeSnapshot(seededIncoming)
  if (next.kind === 'empty') return base
  if (base.kind === 'empty' || base.kind === 'sample') return { ...next, kind: 'backend' }

  // Align incoming accounts to existing accounts if platform + name match (or single account per platform when incoming uses default id)
  const idRemap = new Map()
  const accountMap = new Map(base.accounts.map(acc => [acc.id, { ...acc, ...(acc.details ? { details: { ...acc.details } } : {}) }]))

  for (const inc of next.accounts) {
    let targetId = accountMap.has(inc.id) ? inc.id : ''
    if (!targetId) {
      const sameName = [...accountMap.values()].find(a => a.platform === inc.platform && a.name.toLowerCase() === inc.name.toLowerCase())
      if (sameName) targetId = sameName.id
      else if (inc.id === `${inc.platform}-main`) {
        const samePlatform = [...accountMap.values()].filter(a => a.platform === inc.platform)
        if (samePlatform.length === 1) targetId = samePlatform[0].id
      }
    }
    if (!targetId) {
      targetId = inc.id
      accountMap.set(targetId, { ...inc })
    } else {
      const prev = accountMap.get(targetId)
      const incomingIsDefaultName = inc.name === PLATFORM_NAMES[inc.platform] + '账号'
      accountMap.set(targetId, {
        ...prev,
        name: (!incomingIsDefaultName && inc.name) ? inc.name : prev.name,
        ...(Number.isFinite(inc.followers) ? { followers: inc.followers, followersApproximate: Boolean(inc.followersApproximate) } : {}),
        ...(inc.ownerId ? { ownerId: inc.ownerId } : {}),
        ...(inc.ownerName ? { ownerName: inc.ownerName } : {}),
        ...(prev.details || inc.details ? { details: { ...(prev.details || {}), ...(inc.details || {}) } } : {}),
      })
    }
    idRemap.set(inc.id, targetId)
  }

  const remapId = id => idRemap.get(id) || id

  // Merge daily records
  const dailyMap = new Map(base.daily.map(row => [`${row.accountId}\0${row.day}`, { ...row, values: { ...row.values } }]))
  for (const row of next.daily) {
    const accountId = remapId(row.accountId)
    const key = `${accountId}\0${row.day}`
    const prev = dailyMap.get(key)
    dailyMap.set(key, {
      accountId,
      day: row.day,
      values: { ...(prev?.values || {}), ...row.values },
    })
  }

  // Merge summaries
  const summaryMap = new Map(base.summaries.map(row => [`${row.accountId}\0${row.from}\0${row.to}`, {
    ...row,
    values: { ...row.values },
    comparisons: { ...row.comparisons },
    approximate: [...(row.approximate || [])],
    ...(row.details ? { details: { ...row.details } } : {}),
  }]))
  for (const row of next.summaries) {
    const accountId = remapId(row.accountId)
    const key = `${accountId}\0${row.from}\0${row.to}`
    const prev = summaryMap.get(key)
    summaryMap.set(key, {
      accountId,
      from: row.from,
      to: row.to,
      values: { ...(prev?.values || {}), ...row.values },
      comparisons: { ...(prev?.comparisons || {}), ...row.comparisons },
      approximate: [...new Set([...(prev?.approximate || []), ...(row.approximate || [])])],
      ...(prev?.details || row.details ? { details: { ...(prev?.details || {}), ...(row.details || {}) } } : {}),
    })
  }

  // Merge contents: match by (accountId, id), then by normalized URL, then by auto-id title+published match
  const contentMap = new Map(base.contents.map(item => [`${item.accountId}\0${item.id}`, { ...item }]))
  const urlIndex = new Map()
  for (const [key, item] of contentMap.entries()) {
    for (const u of [item.url, item.resolvedUrl, item.shareUrl]) {
      const nu = workUrl(u)
      if (nu) urlIndex.set(`${item.accountId}\0${nu}`, key)
    }
  }

  for (const rawItem of next.contents) {
    const accountId = remapId(rawItem.accountId)
    const item = { ...rawItem, accountId }
    let targetKey = `${accountId}\0${item.id}`

    if (!contentMap.has(targetKey)) {
      let matchedKey = ''
      for (const u of [item.url, item.resolvedUrl, item.shareUrl]) {
        const nu = workUrl(u)
        if (nu && urlIndex.has(`${accountId}\0${nu}`)) {
          matchedKey = urlIndex.get(`${accountId}\0${nu}`)
          break
        }
      }
      if (!matchedKey && item.title && item.title !== '未命名作品') {
        const incomingAuto = item.id.startsWith('auto-')
        const candidates = [...contentMap.entries()].filter(([, existing]) => {
          if (existing.accountId !== accountId) return false
          if (!incomingAuto && !existing.id.startsWith('auto-')) return false
          if (existing.title.trim() !== item.title.trim()) return false
          return !existing.published || !item.published || existing.published === item.published
        })
        if (candidates.length === 1) matchedKey = candidates[0][0]
      }
      if (matchedKey) {
        const prev = contentMap.get(matchedKey)
        // Upgrade auto-* id to real platform id if incoming has a real platform id
        const preferredId = prev.id.startsWith('auto-') && !item.id.startsWith('auto-') ? item.id : prev.id
        const newKey = `${accountId}\0${preferredId}`
        const merged = mergeContentRecord(prev, { ...item, id: preferredId })
        if (newKey !== matchedKey) contentMap.delete(matchedKey)
        contentMap.set(newKey, merged)
        for (const u of [merged.url, merged.resolvedUrl, merged.shareUrl]) {
          const nu = workUrl(u)
          if (nu) urlIndex.set(`${accountId}\0${nu}`, newKey)
        }
        continue
      }
    }

    const prev = contentMap.get(targetKey)
    const merged = prev ? mergeContentRecord(prev, item) : item
    contentMap.set(targetKey, merged)
    for (const u of [merged.url, merged.resolvedUrl, merged.shareUrl]) {
      const nu = workUrl(u)
      if (nu) urlIndex.set(`${accountId}\0${nu}`, targetKey)
    }
  }

  const baseHasRealDate = base.kind === 'backend' && !base.dateInferred
  const nextHasRealDate = !incomingRaw?.dateInferred && !next.dateInferred && Boolean(
    normalizeDate(incomingRaw?.date) ||
    normalizeDate(incomingRaw?.end) ||
    next.daily.length > 0 ||
    next.summaries.length > 0 ||
    next.contents.some(c => Boolean(c.published))
  )

  let end
  let date
  let dateInferred = false
  if (baseHasRealDate && nextHasRealDate) {
    end = [base.end, next.end].filter(Boolean).sort().at(-1) || todayDate()
    date = [base.date, next.date].filter(Boolean).sort().at(-1) || end
  } else if (baseHasRealDate) {
    end = base.end
    date = base.date || base.end
  } else if (nextHasRealDate) {
    end = next.end
    date = next.date || next.end
  } else {
    end = base.end || next.end || todayDate()
    date = base.date || next.date || end
    dateInferred = true
  }

  return normalizeSnapshot({
    kind: 'backend',
    date,
    end,
    ...(dateInferred ? { dateInferred: true } : {}),
    accounts: [...accountMap.values()],
    daily: [...dailyMap.values()],
    summaries: [...summaryMap.values()],
    contents: [...contentMap.values()],
  })
}

// ============================================================================
// CSV / TSV / XLSX / Douyin-CLI JSON Multi-Format Parser
// ============================================================================

export function decodeTextBuffer(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  if (u8.length >= 3 && u8[0] === 0xef && u8[1] === 0xbb && u8[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(u8.subarray(3))
  }
  if (u8.length >= 2 && u8[0] === 0xff && u8[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(u8.subarray(2))
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(u8)
  } catch {
    try {
      return new TextDecoder('gb18030').decode(u8)
    } catch {
      return new TextDecoder('utf-8').decode(u8)
    }
  }
}

export function parseDelimitedRows(text) {
  const clean = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  if (!clean.trim()) return []
  const sampleLines = clean.split('\n').slice(0, 10).filter(Boolean)
  const counts = [',', '\t', ';'].map(sep => ({
    sep,
    score: sampleLines.reduce((sum, line) => sum + (line.split(sep).length - 1), 0),
  }))
  counts.sort((a, b) => b.score - a.score)
  const delimiter = counts[0].score > 0 ? counts[0].sep : ','

  const rows = []
  let row = []
  let field = ''
  let inQuotes = false
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i]
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === delimiter) {
      row.push(field.trim())
      field = ''
    } else if (ch === '\n') {
      row.push(field.trim())
      if (row.some(cell => cell !== '')) rows.push(row)
      row = []
      field = ''
    } else {
      field += ch
    }
  }
  row.push(field.trim())
  if (row.some(cell => cell !== '')) rows.push(row)
  return rows
}

function decodeXmlEntities(str) {
  return str
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

function colRefToIndex(ref) {
  const letters = ref.match(/^[A-Z]+/i)?.[0]?.toUpperCase() || ''
  let idx = 0
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64)
  }
  return Math.max(0, idx - 1)
}

export async function parseXlsxSheets(bytes) {
  const { unzipSync } = await import('fflate')
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  const files = unzipSync(u8, {
    filter: entry => /^xl\/(?:sharedStrings\.xml|styles\.xml|workbook\.xml|_rels\/workbook\.xml\.rels|worksheets\/sheet\d+\.xml)$/i.test(entry.name) && entry.originalSize <= 35 * 1024 * 1024,
  })
  const dec = new TextDecoder('utf-8')

  // 1. Parse sharedStrings.xml
  const sharedStrings = []
  if (files['xl/sharedStrings.xml']) {
    const xml = dec.decode(files['xl/sharedStrings.xml'])
    const siRegex = /<si\b[^>]*>([\s\S]*?)<\/si>/g
    let m
    while ((m = siRegex.exec(xml)) !== null) {
      const inner = m[1]
      const parts = []
      const tRegex = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g
      let tm
      while ((tm = tRegex.exec(inner)) !== null) parts.push(decodeXmlEntities(tm[1]))
      sharedStrings.push(parts.join(''))
    }
  }

  // 2. Parse styles.xml to detect date cell styles
  const dateStyleIndices = new Set()
  if (files['xl/styles.xml']) {
    const xml = dec.decode(files['xl/styles.xml'])
    const customDateFmts = new Set()
    const fmtRegex = /<numFmt\b[^>]*numFmtId="(\d+)"[^>]*formatCode="([^"]*)"/g
    let fm
    while ((fm = fmtRegex.exec(xml)) !== null) {
      const code = fm[2].replace(/\[[^\]]*\]/g, '')
      if (/[ymd年月日]/i.test(code) && !/^[#0.,%]+$/.test(code)) customDateFmts.add(Number(fm[1]))
    }
    const xfsBlock = xml.match(/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/)?.[1] || ''
    const xfRegex = /<xf\b([^>]*)\/?>/g
    let xm
    let xfIdx = 0
    while ((xm = xfRegex.exec(xfsBlock)) !== null) {
      const fmtId = Number(xm[1].match(/numFmtId="(\d+)"/)?.[1] ?? -1)
      if ((fmtId >= 14 && fmtId <= 22) || (fmtId >= 27 && fmtId <= 36) || (fmtId >= 45 && fmtId <= 47) || customDateFmts.has(fmtId)) {
        dateStyleIndices.add(xfIdx)
      }
      xfIdx++
    }
  }

  // 3. Map sheet names via workbook.xml & workbook.xml.rels
  const relMap = new Map()
  if (files['xl/_rels/workbook.xml.rels']) {
    const relXml = dec.decode(files['xl/_rels/workbook.xml.rels'])
    const rRegex = /<Relationship\b[^>]*Id="([^"]+)"[^>]*Target="([^"]+)"/g
    let rm
    while ((rm = rRegex.exec(relXml)) !== null) {
      const target = rm[2].replace(/^\/+/, '').replace(/^(?!xl\/)/, 'xl/')
      relMap.set(rm[1], target)
    }
  }
  const sheetEntries = []
  if (files['xl/workbook.xml']) {
    const wbXml = dec.decode(files['xl/workbook.xml'])
    const sRegex = /<sheet\b[^>]*name="([^"]+)"[^>]*r:id="([^"]+)"/g
    let sm
    while ((sm = sRegex.exec(wbXml)) !== null) {
      const path = relMap.get(sm[2])
      if (path && files[path]) sheetEntries.push({ name: decodeXmlEntities(sm[1]), path })
    }
  }
  if (!sheetEntries.length) {
    for (const path of Object.keys(files).filter(k => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k)).sort()) {
      sheetEntries.push({ name: path.split('/').pop().replace(/\.xml$/i, ''), path })
    }
  }

  // 4. Extract rows from each sheet
  return sheetEntries.map(({ name, path }) => {
    const xml = dec.decode(files[path])
    const rows = []
    const rowRegex = /<row\b[^>]*>([\s\S]*?)<\/row>/g
    let rm
    while ((rm = rowRegex.exec(xml)) !== null) {
      const rowCells = []
      const cellRegex = /<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/g
      let cm
      let nextCol = 0
      while ((cm = cellRegex.exec(rm[1])) !== null) {
        const attrs = cm[1]
        const inner = cm[2] || ''
        const ref = attrs.match(/\br="([A-Z]+\d+)"/i)?.[1]
        const col = ref ? colRefToIndex(ref) : nextCol
        nextCol = col + 1
        const type = attrs.match(/\bt="([^"]+)"/)?.[1] || ''
        const styleIdx = Number(attrs.match(/\bs="(\d+)"/)?.[1] ?? -1)
        let val = ''
        if (type === 'inlineStr') {
          const parts = []
          const tRegex = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g
          let tm
          while ((tm = tRegex.exec(inner)) !== null) parts.push(decodeXmlEntities(tm[1]))
          val = parts.join('')
        } else {
          const rawV = inner.match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/)?.[1]
          if (rawV !== undefined) {
            const decoded = decodeXmlEntities(rawV).trim()
            if (type === 's') {
              val = sharedStrings[Number(decoded)] ?? ''
            } else if (type === 'str' || type === 'e') {
              val = decoded
            } else if (type === 'b') {
              val = decoded === '1' ? 'TRUE' : 'FALSE'
            } else if (dateStyleIndices.has(styleIdx) && /^-?\d+(?:\.\d+)?$/.test(decoded)) {
              const serial = Number(decoded)
              val = serial > 30000 && serial < 80000 ? dayFromNumber(Math.floor(serial - 25569)) : decoded
            } else {
              val = decoded
            }
          }
        }
        rowCells[col] = String(val ?? '').trim()
      }
      for (let i = 0; i < rowCells.length; i++) {
        if (rowCells[i] === undefined) rowCells[i] = ''
      }
      if (rowCells.some(c => c !== '')) rows.push(rowCells)
    }
    return { name, rows }
  })
}

const COLUMN_PATTERNS = {
  platform: /^(?:平台|所属平台|渠道|分发平台|platform)$/i,
  accountName: /^(?:账号|账号名|账号名称|昵称|创作者|达人昵称|作者|account|account_name)$/i,
  accountId: /^(?:账号id|账号编号|account_id|uid)$/i,
  contentId: /^(?:作品id|笔记id|视频id|内容id|稿件id|动态id|对象id|item_id|bvid|note_id|video_id|aweme_id|id|编号)$/i,
  title: /^(?:作品名称|作品标题|笔记标题|视频标题|内容标题|稿件标题|标题|作品描述|内容描述|笔记内容|动态内容|视频描述|描述|文案|title|desc)$/i,
  published: /^(?:发布时间|首发日期|发布日期|发表时间|投稿时间|创建时间|上线时间|published|publish_time|create_time)$/i,
  day: /^(?:日期|统计日期|时间|数据日期|day|date)$/i,
  type: /^(?:体裁|笔记类型|作品类型|内容类型|内容形式|稿件类型|类型|type)$/i,
  url: /^(?:作品链接|笔记链接|视频链接|稿件链接|内容链接|原帖链接|分享链接|链接|网址|url|link|share_url)$/i,
  views: /^(?:播放量|观看量|阅读量|观看次数|播放次数|阅读次数|观看\s*\/\s*阅读|小眼睛|总播放量|阅读数|播放数|观看人数|播放|观看|阅读|views|play_count)$/i,
  impressions: /^(?:曝光量|曝光次数|展现量|展示量|展示次数|总曝光|推荐量|笔记曝光量|作品曝光|曝光|impressions)$/i,
  likes: /^(?:点赞量|点赞数|喜欢数|获赞数|获赞|点赞次数|赞|点赞|likes|digg_count)$/i,
  comments: /^(?:评论量|评论数|评论次数|评论|comments|comment_count)$/i,
  saves: /^(?:收藏量|收藏数|收藏次数|收藏|saves|collect_count|fav_count)$/i,
  shares: /^(?:分享量|分享数|转发量|转发数|分享次数|转发次数|分享|转发|shares|share_count)$/i,
  engagement: /^(?:互动量|互动数|互动次数|总互动|互动总数|互动|engagement)$/i,
  gained: /^(?:作品涨粉|涨粉量|涨粉数|带动涨粉|直接涨粉|单篇涨粉|笔记涨粉|粉丝增量|新增粉丝|涨粉|gained)$/i,
  netFollowers: /^(?:净增粉丝|粉丝净增|净涨粉|净增关注|净增粉|net_followers|netfollowers)$/i,
  newFollowers: /^(?:新增关注|新增粉丝数|涨粉人数|新关注|new_followers)$/i,
  lostFollowers: /^(?:取消关注|取关人数|掉粉数|掉粉|流失粉丝|lost_followers)$/i,
  followers: /^(?:粉丝总数|总粉丝数|粉丝数|当前粉丝|累计粉丝|followers|follower_count)$/i,
  publishedCount: /^(?:发布作品数|发布作品|发布数|投稿数|发稿数|笔记发布数|published_count)$/i,
  coverCtr: /^(?:封面点击率|曝光点击率|点击率|图文点击率|ctr|cover_ctr)$/i,
  averageWatch: /^(?:人均观看时长|平均观看时长|平均播放时长|单次观看时长|平均停留时长|观看时长|average_watch|avg_watch)$/i,
  completion: /^(?:完播率|视频完播率|播放完成率|5s完播率|completion|completion_rate)$/i,
  danmaku: /^(?:弹幕数|弹幕量|弹幕|danmaku)$/i,
  coins: /^(?:投币数|硬币数|投币|coins)$/i,
  profileVisitors: /^(?:主页访客|主页访问量|个人主页访客|访客数|profile_visitors)$/i,
}

function matchColumnKey(rawHeader) {
  const clean = String(rawHeader || '')
    .replace(/\([^)]*\)|（[^）]*）|\[[^\]]*\]/g, '')
    .replace(/\s+/g, '')
    .trim()
  if (!clean) return ''
  for (const [key, regex] of Object.entries(COLUMN_PATTERNS)) {
    if (regex.test(clean)) return key
  }
  // Fuzzy fallback for composite headers like "总播放量(次)" or "笔记阅读量"
  if (/(?:播放|观看|阅读)(?:量|数|次数)$/.test(clean) && !/时长|完成|完播|率|人均|平均/.test(clean)) return 'views'
  if (/(?:曝光|展现|展示)(?:量|数|次数)$/.test(clean) && !/率/.test(clean)) return 'impressions'
  if (/点赞(?:量|数|次数)$/.test(clean)) return 'likes'
  if (/评论(?:量|数|次数)$/.test(clean)) return 'comments'
  if (/收藏(?:量|数|次数)$/.test(clean)) return 'saves'
  if (/(?:分享|转发)(?:量|数|次数)$/.test(clean)) return 'shares'
  if (/点击率$/.test(clean)) return 'coverCtr'
  if (/完播率$/.test(clean)) return 'completion'
  if (/(?:观看|播放|停留)时长$/.test(clean)) return 'averageWatch'
  if (/净增粉/.test(clean)) return 'netFollowers'
  if (/涨粉/.test(clean)) return 'gained'
  if (/(?:作品|笔记|视频|稿件)标题$/.test(clean)) return 'title'
  if (/发布(?:时间|日期)$/.test(clean)) return 'published'
  return ''
}

function parseRowsToPartialSnapshot(rows, { fileName = '', sheetName = '', defaultPlatform = '', defaultAccountName = '' } = {}) {
  if (!Array.isArray(rows) || rows.length < 2) return null

  // Scan first 12 rows to locate the true header row
  let bestHeaderIdx = -1
  let bestMapping = []
  let bestScore = 0
  for (let i = 0; i < Math.min(12, rows.length); i++) {
    const mapped = rows[i].map(matchColumnKey)
    const recognized = mapped.filter(Boolean)
    const uniqueScore = new Set(recognized).size
    if (uniqueScore > bestScore) {
      bestScore = uniqueScore
      bestHeaderIdx = i
      bestMapping = mapped
    }
  }
  if (bestHeaderIdx < 0 || bestScore < 2) return null

  const headerText = rows.slice(0, bestHeaderIdx + 1).map(r => r.join(' ')).join(' ')
  const inferredPlatform = normalizePlatform(defaultPlatform)
    || detectPlatformFromText(`${fileName} ${sheetName} ${headerText}`)

  const keySet = new Set(bestMapping.filter(Boolean))
  const isContentTable = keySet.has('title') || keySet.has('contentId') || keySet.has('url')
  const isDailyTable = !isContentTable && (keySet.has('day') || keySet.has('published'))

  if (!isContentTable && !isDailyTable) return null

  const accounts = new Map()
  const contents = []
  const daily = []
  const followerByAccountDay = new Map()

  for (let r = bestHeaderIdx + 1; r < rows.length; r++) {
    const cells = rows[r]
    if (!cells || !cells.some(c => String(c).trim() !== '')) continue
    const record = {}
    for (let c = 0; c < bestMapping.length; c++) {
      const key = bestMapping[c]
      if (!key) continue
      const val = cells[c]
      if (val !== undefined && val !== '' && record[key] === undefined) record[key] = val
    }

    // Skip summary/footer rows such as "合计 / 总计 / 平均"
    const firstLabel = String(record.title || record.day || cells[0] || '').trim()
    if (/^(?:合计|总计|汇总|平均|均值|total|summary)$/i.test(firstLabel)) continue

    const rowPlatform = normalizePlatform(record.platform) || detectPlatformFromText(record.url || '') || inferredPlatform
    if (!rowPlatform) {
      return { needsPlatform: true, fileName, sheetName }
    }

    const accountName = String(defaultAccountName || record.accountName || '').trim() || (PLATFORM_NAMES[rowPlatform] + '账号')
    const accountId = String(record.accountId || '').trim() || `${rowPlatform}-${stableHash(accountName.toLowerCase())}`
    if (!accounts.has(accountId)) {
      accounts.set(accountId, { id: accountId, platform: rowPlatform, name: accountName })
    }
    const acc = accounts.get(accountId)

    const rowFollowers = normalizeNumber(record.followers, { integer: true })
    if (Number.isFinite(rowFollowers)) {
      acc.followers = rowFollowers
    }

    if (isContentTable) {
      const title = String(record.title || '').trim()
      const url = safeUrl(record.url)
      const contentId = String(record.contentId || '').trim() || extractPlatformContentId(url)
      if (!title && !contentId && !url) continue
      const published = normalizeDate(record.published || record.day)
      const time = extractTime(String(record.published || ''))
      contents.push({
        id: contentId || `auto-${stableHash(`${accountId}:${title}:${published}`)}`,
        accountId,
        platform: rowPlatform,
        title: title || '未命名作品',
        published,
        ...(time ? { time } : {}),
        ...(record.type ? { type: record.type } : {}),
        ...(url ? { url } : {}),
        views: record.views,
        impressions: record.impressions,
        likes: record.likes,
        comments: record.comments,
        saves: record.saves,
        shares: record.shares,
        gained: record.gained ?? record.netFollowers ?? record.newFollowers,
        coverCtr: record.coverCtr,
        averageWatch: record.averageWatch,
        completion: record.completion,
        danmaku: record.danmaku,
        coins: record.coins,
      })
    } else if (isDailyTable) {
      const day = normalizeDate(record.day || record.published)
      if (!day) continue
      const likes = normalizeNumber(record.likes, { integer: true })
      const comments = normalizeNumber(record.comments, { integer: true })
      const saves = normalizeNumber(record.saves, { integer: true })
      const shares = normalizeNumber(record.shares, { integer: true })
      const parts = [likes, comments, saves, shares].filter(Number.isFinite)
      const engagement = normalizeNumber(record.engagement, { integer: true }) ?? (parts.length ? parts.reduce((a, b) => a + b, 0) : null)
      const newF = normalizeNumber(record.newFollowers, { integer: true })
      const lostF = normalizeNumber(record.lostFollowers, { integer: true })
      const netFollowers = normalizeNumber(record.netFollowers ?? record.gained, { integer: true })
        ?? (Number.isFinite(newF) && Number.isFinite(lostF) ? newF - lostF : null)

      if (Number.isFinite(rowFollowers)) {
        const list = followerByAccountDay.get(accountId) || []
        list.push({ day, followers: rowFollowers })
        followerByAccountDay.set(accountId, list)
      }

      daily.push({
        accountId,
        platform: rowPlatform,
        day,
        values: {
          views: record.views,
          impressions: record.impressions,
          engagement,
          netFollowers,
          published: record.publishedCount,
          newFollowers: newF,
          lostFollowers: lostF,
        },
      })

      // Update account-level details if present
      const rowDetails = normalizeDetails(record)
      if (rowDetails) acc.details = { ...(acc.details || {}), ...rowDetails }
    }
  }

  // Fill latest followers & derive daily netFollowers from total follower series when missing
  for (const [accountId, series] of followerByAccountDay.entries()) {
    series.sort((a, b) => a.day.localeCompare(b.day))
    const acc = accounts.get(accountId)
    if (acc && series.length) acc.followers = series.at(-1).followers
    for (let i = 1; i < series.length; i++) {
      const target = daily.find(d => d.accountId === accountId && d.day === series[i].day)
      if (target && !Number.isFinite(normalizeNumber(target.values.netFollowers))) {
        target.values.netFollowers = series[i].followers - series[i - 1].followers
      }
    }
  }

  return {
    snapshot: normalizeSnapshot({
      kind: 'backend',
      accounts: [...accounts.values()],
      daily,
      contents,
    }),
  }
}

function parseDouyinCliJson(parsed, { defaultAccountName = '' } = {}) {
  // Adapter for `douyin-open-cli video list` JSON output
  const root = parsed?.data || parsed
  const list = Array.isArray(root?.list) ? root.list
    : Array.isArray(root?.video_list) ? root.video_list
    : Array.isArray(root?.items) && root.items.some(x => x?.item_id || x?.statistics) ? root.items
    : null
  if (!list) return null

  const accountName = defaultAccountName.trim() || String(root?.nickname || root?.author_name || '抖音账号').trim()
  const accountId = `douyin-${stableHash(accountName.toLowerCase())}`
  const followers = normalizeNumber(root?.follower_count ?? root?.fans_count, { integer: true })
  const contents = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const id = String(item.item_id || item.video_id || item.aweme_id || item.id || '').trim()
    const title = String(item.title || item.desc || item.caption || '').trim() || '抖音作品'
    const published = normalizeDate(item.create_time ?? item.publish_time ?? item.published)
    const stats = item.statistics || item.stats || item
    const url = safeUrl(item.share_url || item.url) || (/^\d{15,22}$/.test(id) ? `https://www.douyin.com/video/${id}` : '')
    contents.push({
      id: id || `auto-${stableHash(`${accountId}:${title}:${published}`)}`,
      accountId,
      title,
      published,
      type: item.media_type === 2 || item.is_image ? '图文' : '视频',
      ...(url ? { url } : {}),
      views: stats.play_count ?? stats.view_count ?? stats.views,
      impressions: stats.impression_count ?? stats.impressions,
      likes: stats.digg_count ?? stats.like_count ?? stats.likes,
      comments: stats.comment_count ?? stats.comments,
      saves: stats.collect_count ?? stats.favourite_count ?? stats.saves,
      shares: stats.share_count ?? stats.forward_count ?? stats.shares,
      gained: stats.new_fans ?? stats.gained,
    })
  }
  return normalizeSnapshot({
    kind: 'backend',
    ...(parsed?.date ? { date: parsed.date } : {}),
    ...(parsed?.end ? { end: parsed.end } : {}),
    accounts: [{ id: accountId, platform: 'douyin', name: accountName, ...(Number.isFinite(followers) ? { followers } : {}) }],
    contents,
  })
}

export async function parseAnalyticsBuffer(bytes, { fileName = '', defaultPlatform = '', defaultAccountName = '' } = {}) {
  const lower = String(fileName || '').toLowerCase()
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  if (!u8.length) throw new Error('文件内容为空，请选择有效的导出表格或快照文件')

  // Detect ZIP/XLSX by PK\x03\x04 magic bytes or .xlsx extension
  const isZip = u8.length >= 4 && u8[0] === 0x50 && u8[1] === 0x4b && u8[2] === 0x03 && u8[3] === 0x04
  if (isZip || lower.endsWith('.xlsx')) {
    if (/\.xls$/i.test(lower) && !isZip) {
      throw new Error('暂不支持旧版 .xls 二进制格式，请在表格软件中另存为 .xlsx 或 .csv 后再导入')
    }
    let sheets
    try {
      sheets = await parseXlsxSheets(u8)
    } catch {
      throw new Error(`无法解析 Excel 文件「${fileName || '未命名'}」，请确认它是有效的 .xlsx 表格`)
    }
    let combined = normalizeSnapshot(null)
    let needsPlatform = false
    let recognizedSheets = 0
    for (const sheet of sheets) {
      const res = parseRowsToPartialSnapshot(sheet.rows, {
        fileName,
        sheetName: sheet.name,
        defaultPlatform,
        defaultAccountName,
      })
      if (!res) continue
      if (res.needsPlatform) {
        needsPlatform = true
        continue
      }
      if (res.snapshot.kind === 'backend') {
        combined = mergeSnapshots(combined, res.snapshot)
        recognizedSheets++
      }
    }
    if (recognizedSheets === 0) {
      if (needsPlatform) {
        const err = new Error(`未能从文件「${fileName}」自动识别所属平台，请在导入栏先选择平台后再试`)
        err.code = 'PLATFORM_REQUIRED'
        throw err
      }
      throw new Error(`在「${fileName}」中未找到可识别的平台数据列（需包含标题/日期与观看、曝光、点赞等指标列）`)
    }
    return combined
  }

  const text = decodeTextBuffer(u8).trim()
  if (!text) throw new Error('文件没有可读取的内容')

  if (lower.endsWith('.json') || text.startsWith('{') || text.startsWith('[')) {
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new Error(`JSON 文件「${fileName || '未命名'}」格式有误，无法解析`)
    }
    if (Array.isArray(parsed)) {
      const platform = normalizePlatform(defaultPlatform) || detectPlatformFromText(fileName)
      const wrapped = normalizeSnapshot({
        kind: 'backend',
        contents: parsed.map(item => ({ ...item, platform: item?.platform || platform, accountName: item?.accountName || defaultAccountName })),
      })
      if (wrapped.kind === 'empty') throw new Error('JSON 数组中未找到有效作品或平台信息，请先选择所属平台')
      return wrapped
    }
    const douyin = parseDouyinCliJson(parsed, { defaultAccountName })
    if (douyin && douyin.kind === 'backend') return douyin
    const snap = normalizeSnapshot({ ...parsed, kind: 'backend' })
    if (snap.kind === 'empty') throw new Error('JSON 文件中未找到有效的账号、逐日数据或作品记录')
    return snap
  }

  // CSV / TSV
  const rows = parseDelimitedRows(text)
  const res = parseRowsToPartialSnapshot(rows, { fileName, defaultPlatform, defaultAccountName })
  if (!res) {
    throw new Error(`在表格「${fileName || '未命名'}」中未找到可识别的数据表头（请上传平台后台导出的原始 CSV / XLSX 表格）`)
  }
  if (res.needsPlatform) {
    const err = new Error(`未能从表格「${fileName}」自动识别所属平台，请在导入栏先选择对应平台后再上传`)
    err.code = 'PLATFORM_REQUIRED'
    throw err
  }
  if (res.snapshot.kind === 'empty') {
    throw new Error(`表格「${fileName}」中没有读取到有效的数据行`)
  }
  return res.snapshot
}
