const dayMs = 86400000

export function shanghaiDate(at = new Date()) {
  const value = new Date(at)
  if (!Number.isFinite(value.getTime())) throw new Error('日期无效')
  return new Date(value.getTime() + 8 * 3600000).toISOString().slice(0, 10)
}

// 周四 00:00 至 下周三 23:59 为一周（北京时间）
export function topicWeekStart(at = new Date()) {
  const dateStr = typeof at === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(at) ? at : shanghaiDate(at)
  const date = new Date(dateStr + 'T00:00:00Z')
  const offset = (date.getUTCDay() + 3) % 7
  return new Date(date.getTime() - offset * dayMs).toISOString().slice(0, 10)
}

export function topicWeekEnd(start) {
  return new Date(Date.parse(start + 'T00:00:00Z') + 6 * dayMs).toISOString().slice(0, 10)
}

export function topicWeekLabel(start) {
  const end = topicWeekEnd(start)
  const startYear = start.slice(0, 4)
  const endYear = end.slice(0, 4)
  if (startYear !== endYear) return `${startYear}/${start.slice(5)} – ${endYear}/${end.slice(5)}`
  return `${startYear} · ${start.slice(5)} – ${end.slice(5)}`
}

export function itemCollectedDate(item) {
  if (item.collectedOn && /^\d{4}-\d{2}-\d{2}$/.test(item.collectedOn)) return item.collectedOn
  return shanghaiDate(item.createdAt || new Date())
}

export function itemWeekStart(item) {
  return topicWeekStart(itemCollectedDate(item))
}

export function itemMonth(item) {
  if (item.month && /^\d{4}-(0[1-9]|1[0-2])$/.test(item.month)) return item.month
  return itemCollectedDate(item).slice(0, 7)
}

export function isSystemTopicSourceType(sourceType) {
  return sourceType === 'browser-favorite' || sourceType === 'weekly-hot'
}

export function isWeeklyHotTopic(item) {
  return Boolean(item?.topicSource === 'weekly_hot')
}

const AI_MEMBER_ALIASES = new Set(['AI', '每周高赞', '海外高赞', '系统'])
const UNKNOWN_MEMBER_PLACEHOLDERS = new Set(['未知成员', '未知'])

export function normalizeTopicMemberName(rawName, { id = '', sourceType = '' } = {}) {
  const cleanId = typeof id === 'string' ? id.trim() : ''
  const cleanSource = typeof sourceType === 'string' ? sourceType.trim() : ''
  if (cleanId === 'weekly-hot' || cleanSource === 'weekly-hot') return 'AI'
  const clean = typeof rawName === 'string' ? rawName.trim() : ''
  if (!clean || UNKNOWN_MEMBER_PLACEHOLDERS.has(clean)) return ''
  if (AI_MEMBER_ALIASES.has(clean)) return 'AI'
  return clean
}

export function isAiProposedTopic(item) {
  if (!item) return false
  if (isWeeklyHotTopic(item)) return true
  if (normalizeTopicMemberName(item.owner?.name, { id: item.owner?.id }) === 'AI') return true
  if (Array.isArray(item.contributors) && item.contributors.some(c => normalizeTopicMemberName(c) === 'AI')) return true
  return Boolean((item.recommendations || []).some(rec =>
    rec && normalizeTopicMemberName(rec.author, { id: rec.accountId, sourceType: rec.sourceType }) === 'AI'
  ))
}

export function topicMemberNames(item) {
  if (!item) return []
  const out = []
  const pushName = name => {
    if (name && !out.includes(name)) out.push(name)
  }
  const ownerMember = normalizeTopicMemberName(item.owner?.name, { id: item.owner?.id })
  if (ownerMember) pushName(ownerMember)
  else if (isWeeklyHotTopic(item)) pushName('AI')

  if (Array.isArray(item.contributors)) {
    for (const c of item.contributors) {
      pushName(normalizeTopicMemberName(c))
    }
  }
  if (Array.isArray(item.recommendations)) {
    for (const rec of item.recommendations) {
      if (!rec) continue
      pushName(normalizeTopicMemberName(rec.author, { id: rec.accountId, sourceType: rec.sourceType }))
    }
  }
  return out
}

export function topicPrimaryMember(item) {
  return topicMemberNames(item)[0] || '未知成员'
}

export function humanTopicRecommenders(item) {
  return topicMemberNames(item).filter(name => name !== 'AI')
}

const SYSTEM_CHANNEL_PLACEHOLDER_KW_RE = /刷流|YouTube点赞收藏|GitHub每周星标榜|HelloGitHub相关精选|^(?:定点(?:追更)?|频道|博主):/i

export function meaningfulWeeklyKeywords(item) {
  if (!item || isFavoriteSyncTopic(item) || isOpenSourceTopic(item) || item.captureMode === 'target_watch') {
    return []
  }
  return topicWeeklyKeywords(item).filter(kw => !SYSTEM_CHANNEL_PLACEHOLDER_KW_RE.test(String(kw || '').trim()))
}

export function topicWeeklyKeywords(item) {
  if (!item) return []
  const list = Array.isArray(item.weeklyHotKeywords) && item.weeklyHotKeywords.length
    ? item.weeklyHotKeywords
    : (item.weeklyHotKeyword ? [item.weeklyHotKeyword] : [])
  return [...new Set(list.filter(Boolean))]
}

function inferHostPlatform(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return ''
  try {
    const host = new URL(rawUrl).hostname.replace(/^(?:www|m|mobile)\./i, '').toLowerCase()
    if (host === 'x.com' || host === 'twitter.com') return 'x'
    if (host === 'tiktok.com' || host.endsWith('.tiktok.com')) return 'tiktok'
    if (host === 'instagram.com' || host.endsWith('.instagram.com')) return 'instagram'
    if (host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be') return 'youtube'
    if (host === 'hellogithub.com' || host.endsWith('.hellogithub.com')) return 'hellogithub'
    if (host === 'github.com' || host.endsWith('.github.com')) return 'github'
    if (host === 'xiaohongshu.com' || host.endsWith('.xiaohongshu.com') || host === 'xhslink.com') return 'xiaohongshu'
    if (host === 'douyin.com' || host.endsWith('.douyin.com') || host === 'iesdouyin.com') return 'douyin'
    if (host === 'bilibili.com' || host.endsWith('.bilibili.com') || host === 'b23.tv') return 'bilibili'
  } catch {}
  return ''
}

export function isOpenSourceTopic(item) {
  if (!item) return false
  if (item.mediaType === 'repo') return true
  const hostPlat = inferHostPlatform(item.resolvedUrl || item.url)
  if (hostPlat === 'github' || hostPlat === 'hellogithub') return true
  const sp = String(item.sourcePlatform || item.sourcePostId || '').toLowerCase()
  return sp === 'github' || sp.startsWith('github:') || sp === 'hellogithub' || sp.startsWith('hellogithub:')
}

export function isYoutubeTopic(item) {
  if (!item) return false
  const hostPlat = inferHostPlatform(item.resolvedUrl || item.url)
  if (hostPlat) return hostPlat === 'youtube'
  const sp = String(item.sourcePlatform || item.sourcePostId || '').toLowerCase()
  return sp === 'youtube' || sp.startsWith('youtube:')
}

export function isFavoriteSyncTopic(item) {
  if (!item) return false
  return Boolean(item.favoriteTheme) || item.topicSource === 'favorite_sync' || item.captureMode === 'favorite_sync'
}

export function isYoutubeFeedTopic(item) {
  if (!isYoutubeTopic(item)) return false
  if (item.captureMode === 'weekly_search' || item.captureMode === 'target_watch' || isFavoriteSyncTopic(item)) return false
  if (item.sourceChannel === 'youtube_feed' || item.captureMode === 'feed_scroll' || item.captureMode === 'overseas_feed') return true
  return /刷流/.test(String(item.weeklyHotKeyword || ''))
}

export function isYoutubeFavoritesTopic(item) {
  if (!isYoutubeTopic(item)) return false
  return item.sourceChannel === 'youtube_favorites' || isFavoriteSyncTopic(item)
}

export function isYoutubeSearchOrTargetTopic(item) {
  if (!isYoutubeTopic(item)) return false
  if (isYoutubeFeedTopic(item) || isYoutubeFavoritesTopic(item)) return false
  return isWeeklyHotTopic(item) || item.sourceChannel === 'youtube_search' || item.sourceChannel === 'youtube_target'
}

export function isOverseasTopic(item) {
  if (!item) return false
  const hostPlat = inferHostPlatform(item.resolvedUrl || item.url)
  if (hostPlat) {
    return hostPlat === 'x' || hostPlat === 'tiktok' || hostPlat === 'instagram' || hostPlat === 'youtube'
  }
  if (item.isOverseasHot) return true
  const sp = String(item.sourcePlatform || item.sourcePostId || '').toLowerCase()
  return sp === 'x' || sp.startsWith('x:') || sp.startsWith('tiktok') || sp.startsWith('instagram') || sp.startsWith('youtube')
}

export function isOverseasFeedTopic(item) {
  if (!isOverseasTopic(item)) return false
  if (item.captureMode === 'weekly_search' || item.captureMode === 'target_watch' || isFavoriteSyncTopic(item)) return false
  if (item.captureMode === 'feed_scroll' || item.captureMode === 'overseas_feed' || item.sourceChannel === 'youtube_feed') return true
  const kw = String(item.weeklyHotKeyword || '')
  return /刷流/.test(kw)
}

export function topicSourceOriginLabel(item) {
  if (!item) return '人工收录'
  if (isYoutubeFeedTopic(item)) return 'YouTube 首页刷流'
  if (isYoutubeFavoritesTopic(item)) return 'YouTube 点赞与收藏'
  if (isYoutubeTopic(item) && (item.captureMode === 'target_watch' || item.sourceChannel === 'youtube_target')) return 'YouTube 频道追更'
  if (isYoutubeSearchOrTargetTopic(item)) return 'YouTube 关键词高赞'
  if (isOpenSourceTopic(item) && isWeeklyHotTopic(item)) {
    const hp = inferHostPlatform(item.resolvedUrl || item.url) || String(item.sourcePlatform || '').toLowerCase()
    return hp === 'hellogithub' ? 'HelloGitHub 相关精选' : 'GitHub 每周星标榜'
  }
  if (isOverseasFeedTopic(item)) return '海外刷流推荐'
  if (isWeeklyHotTopic(item) && isOverseasTopic(item)) return '海外关键词高赞'
  if (isWeeklyHotTopic(item)) return item.captureMode === 'target_watch' ? '定点追更抓取' : '国内搜索高赞'
  if (isFavoriteSyncTopic(item)) return '收藏夹同步'
  return '人工收录'
}

export const TOPIC_SOURCE_FILTER_OPTIONS = [
  { value: 'keyword_search', label: '关键词搜索' },
  { value: 'feed_browse', label: '推荐流刷流' },
  { value: 'favorites', label: '点赞与收藏' },
  { value: 'leaderboard_watch', label: '榜单与定点追更' },
  { value: 'manual', label: '人工收录' },
]

export function classifyTopicSourceMethod(item) {
  if (!item) return 'manual'
  if (
    isFavoriteSyncTopic(item) ||
    item.sourceChannel === 'youtube_favorites' ||
    item.sourceChannel === 'favorite_sync'
  ) {
    return 'favorites'
  }
  if (
    item.captureMode === 'trending_weekly' ||
    item.captureMode === 'target_watch' ||
    item.sourceChannel === 'open_source' ||
    item.sourceChannel === 'youtube_target' ||
    item.sourceChannel === 'target_watch' ||
    (isOpenSourceTopic(item) && (isWeeklyHotTopic(item) || Boolean(item.sourceChannel) || Boolean(item.captureMode) || isAiProposedTopic(item))) ||
    (isWeeklyHotTopic(item) && /^(?:定点(?:追更)?|频道|博主):/i.test(String(item.weeklyHotKeyword || '')))
  ) {
    return 'leaderboard_watch'
  }
  if (
    item.captureMode === 'feed_scroll' ||
    item.captureMode === 'overseas_feed' ||
    item.sourceChannel === 'youtube_feed' ||
    item.sourceChannel === 'overseas_feed' ||
    item.sourceType === 'overseas_feed' ||
    isYoutubeFeedTopic(item) ||
    isOverseasFeedTopic(item)
  ) {
    return 'feed_browse'
  }
  if (
    isWeeklyHotTopic(item) ||
    item.captureMode === 'weekly_search' ||
    item.sourceChannel === 'weekly_hot' ||
    item.sourceChannel === 'overseas_hot' ||
    item.sourceChannel === 'domestic_hot' ||
    item.sourceChannel === 'youtube_search' ||
    item.sourceType === 'weekly_hot'
  ) {
    return 'keyword_search'
  }
  return 'manual'
}

export function normalizeTopicSourceFilterValue(raw) {
  const clean = typeof raw === 'string' ? raw.trim() : ''
  if (!clean || clean === 'all') return ''
  if (
    clean === 'keyword_search' ||
    clean === 'weekly_hot' ||
    clean === 'overseas_hot' ||
    clean === 'domestic_hot' ||
    clean === 'youtube_search'
  ) {
    return 'keyword_search'
  }
  if (
    clean === 'feed_browse' ||
    clean === 'overseas_feed' ||
    clean === 'youtube_feed' ||
    clean === 'feed_scroll'
  ) {
    return 'feed_browse'
  }
  if (
    clean === 'favorites' ||
    clean === 'favorite_sync' ||
    clean === 'youtube_favorites'
  ) {
    return 'favorites'
  }
  if (
    clean === 'leaderboard_watch' ||
    clean === 'open_source' ||
    clean === 'youtube_target' ||
    clean === 'target_watch' ||
    clean === 'trending_weekly'
  ) {
    return 'leaderboard_watch'
  }
  if (clean === 'manual') return 'manual'
  return ''
}

export function matchesTopicSourceChannel(item, channel) {
  if (!channel || channel === 'all') return true
  if (
    channel === 'keyword_search' ||
    channel === 'feed_browse' ||
    channel === 'favorites' ||
    channel === 'leaderboard_watch' ||
    channel === 'manual'
  ) {
    return classifyTopicSourceMethod(item) === channel
  }
  if (channel === 'weekly_hot') return isWeeklyHotTopic(item)
  if (channel === 'youtube_all') return isYoutubeTopic(item)
  if (channel === 'youtube_feed') return isYoutubeFeedTopic(item)
  if (channel === 'youtube_favorites') return isYoutubeFavoritesTopic(item)
  if (channel === 'youtube_search') return isYoutubeSearchOrTargetTopic(item)
  if (channel === 'open_source') return isOpenSourceTopic(item)
  if (channel === 'overseas_hot') return isWeeklyHotTopic(item) && isOverseasTopic(item)
  if (channel === 'overseas_feed') return (isWeeklyHotTopic(item) && isOverseasFeedTopic(item)) || isYoutubeFeedTopic(item)
  if (channel === 'domestic_hot') return isWeeklyHotTopic(item) && !isOverseasTopic(item) && !isOpenSourceTopic(item)
  if (channel === 'favorite_sync') return isFavoriteSyncTopic(item)
  return true
}

// 本周重新推荐的历史视频也会进入对应推荐周的选题会列表，避免周四开会漏看。
export function itemActiveWeeks(item) {
  const weeks = new Set([itemWeekStart(item)])
  for (const rec of item.recommendations || []) {
    if (!rec || isSystemTopicSourceType(rec.sourceType) || !rec.createdAt) continue
    try { weeks.add(topicWeekStart(shanghaiDate(rec.createdAt))) } catch {}
  }
  return [...weeks]
}

export const TOPIC_TYPE_TAGS = [
  'AIGC教程',
  '设计教程',
  'VibeCoding教程',
  'AI办公教程',
  'AI内容',
  '其他灵感',
]

const LEGACY_TOPIC_TYPE_TAG_ALIASES = {
  'AI内容（非教程）': 'AI内容',
  'AI内容(非教程)': 'AI内容',
}

export function normalizeTopicTypeTag(rawTag) {
  const clean = typeof rawTag === 'string' ? rawTag.trim() : ''
  if (!clean) return ''
  return LEGACY_TOPIC_TYPE_TAG_ALIASES[clean] || clean
}

export function normalizeTopicTypeTags(raw) {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[,，、;|#\n]+/)
      : []
  const allowed = new Set(TOPIC_TYPE_TAGS)
  const out = []
  for (const entry of list) {
    const clean = normalizeTopicTypeTag(entry)
    if (clean && allowed.has(clean) && !out.includes(clean)) out.push(clean)
  }
  return out
}

export function displayCardTypeTags(raw, activeFilterTag = '') {
  const tags = normalizeTopicTypeTags(raw)
  if (tags.length <= 1) return tags
  const normalizedActive = normalizeTopicTypeTag(activeFilterTag)
  if (normalizedActive === '其他灵感') return tags.slice(0, 2)
  const specific = tags.filter(t => t !== '其他灵感')
  return (specific.length ? specific : tags).slice(0, 2)
}

export function itemActiveMonths(item) {
  const months = new Set([itemMonth(item)])
  if (Array.isArray(item?.months)) {
    for (const m of item.months) {
      if (typeof m === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(m.trim())) months.add(m.trim())
    }
  }
  for (const rec of item.recommendations || []) {
    if (!rec || isSystemTopicSourceType(rec.sourceType) || !rec.createdAt) continue
    try { months.add(shanghaiDate(rec.createdAt).slice(0, 7)) } catch {}
  }
  return [...months]
}

export function isAutoSyncedTopic(item) {
  if (!item || item.category === '选题') return false
  if (!isFavoriteSyncTopic(item) && item.sourceChannel !== 'youtube_favorites' && item.sourceChannel !== 'favorite_sync') {
    return false
  }
  return !(item.recommendations || []).some(rec => rec && !isSystemTopicSourceType(rec.sourceType))
}

export function isOldAutoSyncedTopic(item, referenceWeekStart = '') {
  if (!isAutoSyncedTopic(item)) return false
  const pub = typeof item?.publishedAt === 'string' ? item.publishedAt.trim() : ''
  if (!/^\d{4}-\d{2}-\d{2}$/.test(pub)) return true
  const cutoffWeek = /^\d{4}-\d{2}-\d{2}$/.test(referenceWeekStart)
    ? referenceWeekStart
    : itemWeekStart(item)
  return pub < cutoffWeek
}

const playableHostPattern = /(?:^|\.)(xiaohongshu\.com|xhslink\.com|douyin\.com|iesdouyin\.com|bilibili\.com|b23\.tv|youtube\.com|youtu\.be|instagram\.com|tiktok\.com|x\.com|twitter\.com)$/i

export function isPlayableTopicMedia(item) {
  if (!item || item.mediaType === 'image') return false
  if (item.mediaStatus === 'ready' || item.mediaKey) return true
  if (item.mediaType === 'repo' || isOpenSourceTopic(item)) {
    return Boolean(item.videoUrl || item.embedUrl)
  }
  if (!item.url) return false
  if (item.videoUrl || item.embedUrl) return true
  try {
    const host = new URL(item.resolvedUrl || item.url).hostname.toLowerCase()
    return playableHostPattern.test(host)
  } catch {
    return false
  }
}

// 旧记录可能只有署名。只要存有账号 ID，就不能再用同名匹配。
export function matchesAccount(id, name, user) {
  if (!user) return false
  return id && user.id ? id === user.id : (!id && Boolean(name && name === user.name))
}

export function isTopicOwner(item, user) {
  const first = item.recommendations?.[0]
  return matchesAccount(item.owner?.id || first?.accountId, item.owner?.name || first?.author, user)
}

export function ownManualRecommendation(item, user) {
  if (!user || !Array.isArray(item?.recommendations)) return undefined
  const matches = item.recommendations.filter(rec => !isSystemTopicSourceType(rec.sourceType) && matchesAccount(rec.accountId, rec.author, user))
  return matches.at(-1)
}

export function ownRecommendation(item, user) {
  return ownManualRecommendation(item, user) || item?.recommendations?.find(rec => matchesAccount(rec.accountId, rec.author, user))
}

export function normalizeTopicFavoritePairs(item) {
  const rawNames = Array.isArray(item?.favorites) ? item.favorites : []
  const hasIds = Array.isArray(item?.favoriteIds)
  const rawIds = hasIds ? item.favoriteIds : []
  const len = Math.max(rawNames.length, rawIds.length)
  const out = []
  const seen = new Set()
  for (let i = 0; i < len; i++) {
    const id = typeof rawIds[i] === 'string' ? rawIds[i].trim() : ''
    const name = typeof rawNames[i] === 'string' ? rawNames[i].trim() : ''
    if (!id && !name) continue
    const dedupeKey = id ? `id:${id}` : `name:${name}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    out.push({ id, name })
  }
  return out
}

export function isTopicFavorited(item, userOrName, explicitId = '') {
  const name = typeof userOrName === 'object' ? String(userOrName?.name || '').trim() : String(userOrName || '').trim()
  const id = typeof userOrName === 'object' ? String(userOrName?.id || '').trim() : String(explicitId || '').trim()
  if (!id && !name) return false
  const pairs = normalizeTopicFavoritePairs(item)
  for (const pair of pairs) {
    if (pair.id) {
      if (id && pair.id === id) return true
    } else if (name && pair.name === name) {
      return true
    }
  }
  return false
}

export function computeToggledTopicFavorites(item, actor, explicitFavorited = undefined) {
  const memberId = typeof actor === 'object' ? String(actor?.id || '').trim() : ''
  const memberName = typeof actor === 'object' ? String(actor?.name || '').trim() : String(actor || '').trim()
  const currentlyFavorited = isTopicFavorited(item, { id: memberId, name: memberName })
  const nextFavorited = typeof explicitFavorited === 'boolean' ? explicitFavorited : !currentlyFavorited

  const pairs = normalizeTopicFavoritePairs(item).filter(pair => {
    if (memberId && pair.id === memberId) return false
    if (!pair.id && memberName && pair.name === memberName) return false
    return true
  })

  if (nextFavorited && (memberId || memberName)) {
    pairs.push({ id: memberId, name: memberName || memberId })
  }

  const favorites = pairs.map(p => p.name)
  const shouldKeepIds = Boolean(memberId || Array.isArray(item?.favoriteIds) || pairs.some(p => p.id))
  const favoriteIds = shouldKeepIds ? pairs.map(p => p.id || '') : undefined
  return {
    favorited: nextFavorited,
    favorites,
    ...(favoriteIds !== undefined ? { favoriteIds } : {}),
  }
}

export function mergeTopicFavoritePairLists(primary, secondary) {
  const combined = [
    ...normalizeTopicFavoritePairs(primary),
    ...normalizeTopicFavoritePairs(secondary),
  ]
  const out = []
  const seen = new Set()
  for (const pair of combined) {
    const key = pair.id ? `id:${pair.id}` : `name:${pair.name}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(pair)
  }
  const hasAnyId = Boolean(Array.isArray(primary?.favoriteIds) || Array.isArray(secondary?.favoriteIds) || out.some(p => p.id))
  return {
    favorites: out.map(p => p.name),
    ...(hasAnyId ? { favoriteIds: out.map(p => p.id || '') } : {}),
  }
}

export function normalizeTopicTags(raw) {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[,，、;#\n]+/)
      : []
  const cleaned = list
    .map(tag => typeof tag === 'string' ? tag.trim().replace(/^#+/, '').slice(0, 24) : '')
    .filter(Boolean)
  return [...new Set(cleaned)].slice(0, 12)
}

export function topicEditDraft(item, user) {
  const own = ownManualRecommendation(item, user)
  const typeTags = normalizeTopicTypeTags(item.typeTags)
  const rawTitle = cleanScrapedTitleNoise(item.title || '')
  const initialTitle = (rawTitle && hasMeaningfulChineseTitle(rawTitle))
    ? (item.title || '')
    : (cleanScrapedTitleNoise(item.aiTitle || '') || item.title || '')
  const original = {
    category: item.category,
    title: initialTitle,
    description: item.description || '',
    longDescription: item.longDescription || '',
    typeTagsKey: typeTags.join('|'),
    tagsText: (item.tags || []).join('、'),
    angle: item.angle || '',
    meetingDecision: item.meetingDecision || '',
    meetingNote: item.meetingNote || '',
  }
  if (own) original.recommendation = own.text
  return {
    id: item.id,
    url: item.url || '',
    itemRevision: item.itemRevision || 1,
    typeTags,
    ...original,
    original,
  }
}

export function topicEditChanges({ id, url, itemRevision, original, typeTags, ...values }) {
  const input = { id }
  const nextTypeTags = normalizeTopicTypeTags(typeTags)
  values.typeTagsKey = nextTypeTags.join('|')
  for (const key of Object.keys(original)) {
    if (values[key] !== original[key]) {
      if (key === 'tagsText') input.tags = normalizeTopicTags(values.tagsText)
      else if (key === 'typeTagsKey') input.typeTags = nextTypeTags
      else input[key] = values[key]
    }
  }
  return input
}

export function matchesTopicMember(item, name, members = []) {
  if (!name || name === 'all') return true
  const targetMember = members.find(m => m?.id === name || m?.name === name)
  const targetId = targetMember?.id || ''
  const rawTargetName = targetMember?.name || name
  const targetName = normalizeTopicMemberName(rawTargetName, { id: targetId }) || String(rawTargetName).trim()
  if (targetName === 'AI') return topicMemberNames(item).includes('AI')
  if (targetId && item?.owner?.id) {
    if (item.owner.id === targetId) return true
  } else if (normalizeTopicMemberName(item?.owner?.name, { id: item?.owner?.id }) === targetName) {
    return true
  }
  const matchedRec = Boolean(item?.recommendations?.some(rec => {
    if (!rec) return false
    const recMember = normalizeTopicMemberName(rec.author, { id: rec.accountId, sourceType: rec.sourceType })
    if (recMember === 'AI') return false
    return (targetId && rec.accountId) ? rec.accountId === targetId : recMember === targetName
  }))
  if (matchedRec) return true
  if (Array.isArray(item?.contributors) && item.contributors.some(c => normalizeTopicMemberName(c) === targetName)) {
    if (targetId) {
      const sameNameBoundToOtherId =
        (item.owner?.id && item.owner.id !== targetId && normalizeTopicMemberName(item.owner?.name, { id: item.owner.id }) === targetName) ||
        Boolean(item.recommendations?.some(rec =>
          rec?.accountId && rec.accountId !== targetId &&
          normalizeTopicMemberName(rec.author, { id: rec.accountId, sourceType: rec.sourceType }) === targetName
        ))
      if (sameNameBoundToOtherId) return false
    }
    return true
  }
  return false
}

export function matchesTopicScope(item, period, member, currentUserName, currentUserId = '', members = []) {
  if (period.mode === 'deleted') return Boolean(item.deletedAt) && matchesTopicMember(item, member, members)
  if (item.deletedAt) return false
  if (period.mode === 'favorites') {
    if (member === 'team') return Boolean((item.favoriteIds?.length || 0) > 0 || (item.favorites?.length || 0) > 0)
    if (member === 'all') return isTopicFavorited(item, currentUserName, currentUserId)
    const targetMember = members.find(m => m?.name === member || m?.id === member)
    return isTopicFavorited(item, targetMember?.name || member, targetMember?.id || '')
  }
  if (!matchesTopicMember(item, member, members)) return false
  if (period.mode === 'month') return period.month === 'all' || itemActiveMonths(item).includes(period.month)
  return period.week === 'all' || itemActiveWeeks(item).includes(period.week)
}

export function topicCategoryLabel(category) {
  return category === '选题' ? '选题' : '参考视频'
}

const PLATFORM_FILTER_CANONICAL_ORDER = [
  '小红书',
  '抖音',
  '哔哩哔哩',
  'YouTube',
  'X',
  'TikTok',
  'Instagram',
  'GitHub',
  '原创选题',
]

export function normalizePlatformFilterValue(raw) {
  const clean = typeof raw === 'string' ? raw.trim() : ''
  if (!clean) return ''
  const lower = clean.toLowerCase()
  if (lower === 'github' || lower === 'github周榜' || lower === 'github 周榜' || lower === 'hellogithub') {
    return 'GitHub'
  }
  if (
    lower === '小红书' ||
    lower === '小红书图文' ||
    lower === '小红书视频' ||
    lower === 'xiaohongshu' ||
    lower === 'xhs'
  ) {
    return '小红书'
  }
  if (lower === '抖音' || lower === 'douyin') return '抖音'
  if (lower === '哔哩哔哩' || lower === 'b站' || lower === 'bilibili') return '哔哩哔哩'
  if (lower === 'youtube') return 'YouTube'
  if (lower === 'x' || lower === 'twitter') return 'X'
  if (lower === 'tiktok') return 'TikTok'
  if (lower === 'instagram' || lower === 'ig') return 'Instagram'
  return clean
}

export function sortPlatformFilterOptions(values = []) {
  const unique = [...new Set(values.map(v => normalizePlatformFilterValue(v)).filter(Boolean))]
  return unique.sort((a, b) => {
    const ia = PLATFORM_FILTER_CANONICAL_ORDER.indexOf(a)
    const ib = PLATFORM_FILTER_CANONICAL_ORDER.indexOf(b)
    if (ia >= 0 && ib >= 0) return ia - ib
    if (ia >= 0) return -1
    if (ib >= 0) return 1
    return a.localeCompare(b, 'zh-CN')
  })
}

export function sourceLabel(link, item = null) {
  const sp = String(item?.sourcePlatform || item?.platform || (item?.sourcePostId || '').split(':')[0] || '').trim().toLowerCase()
  if (sp === 'hellogithub') return 'HelloGitHub'
  if (sp === 'github' || sp === 'github周榜' || sp === 'github 周榜') return 'GitHub'
  if (!link) {
    if (sp === 'xiaohongshu' || sp === 'xhs' || sp.startsWith('小红书')) return '小红书'
    if (sp === 'douyin' || sp === '抖音') return '抖音'
    if (sp === 'bilibili' || sp === 'b站' || sp === '哔哩哔哩') return '哔哩哔哩'
    if (sp === 'youtube') return 'YouTube'
    if (sp === 'instagram' || sp === 'ig') return 'Instagram'
    if (sp === 'tiktok') return 'TikTok'
    if (sp === 'x' || sp === 'twitter') return 'X'
    return '原创选题'
  }
  try {
    const host = new URL(link).hostname.replace(/^www\./, '').toLowerCase()
    if (/(^|\.)(douyin\.com|iesdouyin\.com)$/.test(host)) return '抖音'
    if (/(^|\.)(xiaohongshu\.com|xhslink\.com)$/.test(host)) return '小红书'
    if (/(^|\.)(bilibili\.com|b23\.tv)$/.test(host)) return '哔哩哔哩'
    if (/(^|\.)(youtube\.com|youtu\.be)$/.test(host)) return 'YouTube'
    if (/(^|\.)hellogithub\.com$/.test(host)) return 'HelloGitHub'
    if (/(^|\.)github\.com$/.test(host)) return 'GitHub'
    if (/(^|\.)instagram\.com$/.test(host)) return 'Instagram'
    if (/(^|\.)tiktok\.com$/.test(host)) return 'TikTok'
    if (/(^|\.)(x\.com|twitter\.com)$/.test(host)) return 'X'
    return host
  } catch {
    return normalizePlatformFilterValue(sp) || '链接'
  }
}

export function topicPlatformFilterLabel(item) {
  if (!item) return ''
  if (isOpenSourceTopic(item)) return 'GitHub'
  return normalizePlatformFilterValue(sourceLabel(item.resolvedUrl || item.url, item))
}

const platformBoilerplateTitles = /^(?:小红书|抖音|哔哩哔哩|bilibili|快手|视频号|YouTube|Instagram|TikTok)(?:App)?$/i

export function sanitizeTopicWording(raw) {
  if (typeof raw !== 'string' || !raw) return ''
  return raw
    .replaceAll('完全接得住', '完全搞得定')
    .replaceAll('接得住', '完全搞得定')
    .replaceAll('不会串', '一直保持一致')
}

const TRAILING_UI_TITLE_NOISE_ONLY_RE = /^(?:查看翻译|See\s+translation|Translate\s+post|展开全文|展开|收起|…\s*更多|\.\.\.\s*more)$/iu
const TRAILING_UI_TITLE_NOISE_SUFFIX_RE = /(?:(?<=[^\p{Script=Han}])(?:查看翻译|展开全文)|(?<=[^A-Za-z])(?:See\s+translation|Translate\s+post)|…\s*更多|\.\.\.\s*more)\s*$/iu

export function cleanScrapedTitleNoise(rawTitle) {
  if (typeof rawTitle !== 'string') return ''
  let s = sanitizeTopicWording(rawTitle)
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  for (let i = 0; i < 6 && s; i++) {
    if (TRAILING_UI_TITLE_NOISE_ONLY_RE.test(s)) return ''
    const next = s.replace(TRAILING_UI_TITLE_NOISE_SUFFIX_RE, '').trim()
    if (next === s) break
    s = next
  }
  return s
}

export function isPlaceholderShareTitle(title) {
  const clean = cleanScrapedTitleNoise(title)
  if (!clean) return true
  if (platformBoilerplateTitles.test(clean) || /^[^【】\s]{1,40}的作品$/.test(clean)) return true
  if (/^(?:Video|Reel|Post)\s+by\s+@?[\w.-]+$/i.test(clean)) return true
  return false
}

export function hasMeaningfulChineseTitle(rawTitle) {
  const clean = cleanScrapedTitleNoise(rawTitle)
  if (!clean || isPlaceholderShareTitle(clean)) return false
  const hanCount = (clean.match(/\p{Script=Han}/gu) || []).length
  if (hanCount === 0) return false
  const latinCount = (clean.match(/[A-Za-z]/g) || []).length
  if (hanCount <= 3 && latinCount >= 18) return false
  return true
}

export function extractConciseChineseTitleFromSummary(rawText, maxLen = 44) {
  let text = cleanScrapedTitleNoise(rawText)
  if (!text || !hasMeaningfulChineseTitle(text)) return ''
  const strippedLead = text.replace(
    /^(?:这是)?一条(?:在\s*[A-Za-z0-9\u4e00-\u9fa5_-]+\s*(?:上|平台)?)?(?:斩获|获得|获|狂揽|拿下|收获|累计)[^，。；：！？\n]{2,28}?(?:的|：)\s*/u,
    '',
  )
  if (strippedLead && (strippedLead.match(/\p{Script=Han}/gu) || []).length >= 6) {
    text = strippedLead
  }
  const firstSentence = text.split(/[。！？；\n]+/)[0].trim().replace(/[，、：；。]+$/, '')
  if (!firstSentence) return ''
  if (firstSentence.length <= maxLen) return firstSentence
  const clauses = firstSentence.split(/[，：——]+/).map(s => s.trim()).filter(Boolean)
  let acc = ''
  for (const cl of clauses) {
    const joined = acc ? `${acc}，${cl}` : cl
    if (joined.length <= maxLen) {
      acc = joined
    } else {
      break
    }
  }
  if (acc.length >= 12 && hasMeaningfulChineseTitle(acc)) return acc
  return firstSentence.slice(0, Math.max(16, maxLen - 1)).replace(/[，、：；\s]+$/, '') + '…'
}

export function deriveChineseSummaryTitle(item) {
  if (!item) return ''
  if (hasMeaningfulChineseTitle(item.aiTitle)) {
    return cleanScrapedTitleNoise(item.aiTitle).slice(0, 80)
  }
  const candidates = [
    item.whatItDoes,
    item.longDescription,
    item.whyItsGood,
    item.whatItTeaches,
    item.teamTopicSuggestion,
  ]
  for (const cand of candidates) {
    const derived = extractConciseChineseTitleFromSummary(cand)
    if (derived) return derived
  }
  if (Array.isArray(item.recommendations)) {
    for (const rec of item.recommendations) {
      if (!rec?.text || isSystemTopicSourceType(rec.sourceType)) continue
      if (/^(?:收藏夹自动收录|每周高赞自动收录|海外(?:低频刷流|每周高赞)收录|原帖(?:摘要|文案)\s*·|团队(?:参考库精选|选题总库合并)收录)/.test(rec.text)) continue
      const derived = extractConciseChineseTitleFromSummary(rec.text)
      if (derived) return derived
    }
  }
  return ''
}

export function resolveDisplayTopicTitle(item) {
  if (!item) return ''
  const clean = cleanScrapedTitleNoise(item.title || '')
  if ((item.manuallyEditedBy || item.manuallyEditedAt) && clean && !isPlaceholderShareTitle(clean)) {
    return clean
  }
  if (item.category === '选题') {
    if (clean && !isPlaceholderShareTitle(clean)) {
      return clean
    }
    return deriveChineseSummaryTitle(item) || extractConciseChineseTitleFromSummary(item.description || '') || clean
  }
  if (hasMeaningfulChineseTitle(clean)) return clean
  const derived = deriveChineseSummaryTitle(item)
  if (derived) return derived
  if (clean && !isPlaceholderShareTitle(clean)) return clean
  const plat = sourceLabel(item.url, item)
  const author = item.sourceAuthor ? ` @${String(item.sourceAuthor).replace(/^@+/, '')}` : ''
  return `${plat}${author} ${isOpenSourceTopic(item) ? '开源项目' : '参考视频'}`.trim()
}

export function resolveTopicAiSummary(item) {
  if (!item) return ''
  const longText = sanitizeTopicWording(String(item.longDescription || '').trim())
  if (longText) return longText
  const parts = [item.whatItDoes, item.whatItTeaches, item.whyItsGood]
    .map(s => sanitizeTopicWording(String(s || '').trim()))
    .filter(Boolean)
  if (!parts.length) return ''
  return parts
    .map(p => /[。！？.!?]$/.test(p) ? p : `${p}。`)
    .join('')
}

export function isGenericSystemRecommendationText(rawText, item = null) {
  const t = typeof rawText === 'string' ? rawText.trim() : ''
  if (!t) return true
  if (/^(?:收藏夹自动收录|每周高赞自动收录|海外(?:低频刷流|每周高赞)收录|YouTube\s*(?:每周高赞|频道追更|首页刷流|点赞\/收藏自动)收录|GitHub\s*每周星标榜自动收录|HelloGitHub\s*相关精选自动收录|原帖(?:摘要|文案)\s*·|团队(?:参考库精选|选题总库合并)收录)/.test(t)) {
    return true
  }
  if (item) {
    const exactFields = [
      item.longDescription,
      item.whyItsGood,
      item.whatItDoes,
      item.whatItTeaches,
      item.teamTopicSuggestion,
      item.sourceDescription,
      item.title,
    ]
    for (const f of exactFields) {
      if (typeof f === 'string' && f.trim() && sanitizeTopicWording(t) === sanitizeTopicWording(f.trim())) return true
    }
    if (t.length >= 36) {
      for (const longField of [item.longDescription, item.sourceDescription]) {
        if (typeof longField === 'string' && longField.trim() && sanitizeTopicWording(longField.trim()).startsWith(sanitizeTopicWording(t))) {
          return true
        }
      }
    }
  }
  return false
}

export function extractVideoShare(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) return { url: '', title: '', sourceAuthor: '' }
  const match = text.match(/https?:\/\/[^\s"'<>，。；：！？、（）【】《》「」『』]+/i)
  let url = match ? match[0] : ''
  if (url) {
    // 剥离紧贴在短链后面未加空格的中文分享提示语（如“https://v.douyin.com/xxx/复制此链接”）
    url = url
      .replace(/(?:复制(?:本条信息|此链接|打开)|打开(?:抖音|小红书|哔哩哔哩)).*$/i, '')
      .replace(/^((?:https?:\/\/)(?:v\.douyin\.com|xhslink\.com|b23\.tv|youtu\.be)\/[A-Za-z0-9/_-]+)[\p{Script=Han}].*$/u, '$1')
      .replace(/[),.;:!?，。；：！？】》]+$/, '')
  }
  let title = ''
  let sourceAuthor = ''

  // 抖音分享口令常见格式：“9.48 复制打开抖音，看看【小王的作品】这才是视频标题 https://v.douyin.com/xxx/”
  const douyinAuthorWork = text.match(/看看【([^【】]{1,80}?)的作品】\s*([^]*?)(?=https?:\/\/|$)/i)
  if (douyinAuthorWork) {
    sourceAuthor = douyinAuthorWork[1].trim().slice(0, 80)
    const afterWork = douyinAuthorWork[2]
      .replace(/\s+\d{2}\/\d{2}\s+[A-Za-z0-9@._:/-]+.*$/i, '')
      .replace(/#[^\s#]+/g, entry => entry)
      .trim()
    if (afterWork) title = afterWork.slice(0, 200)
    return { url, title, sourceAuthor }
  }

  const brackets = [...text.matchAll(/【([^【】]{2,200})】/g)].map(m => m[1].trim())
  for (const rawBracket of brackets) {
    if (platformBoilerplateTitles.test(rawBracket)) continue
    const cleanBracket = rawBracket.replace(/\s*\|\s*(小红书|抖音|哔哩哔哩|bilibili|YouTube)[^|]*$/i, '').trim()
    if (!cleanBracket || platformBoilerplateTitles.test(cleanBracket)) continue
    const parts = cleanBracket.split(/\s+-\s+/)
    if (parts.length >= 2) {
      sourceAuthor = parts.pop().trim().slice(0, 80)
      title = parts.join(' - ').trim().slice(0, 200)
    } else if (!/^[^【】\s]{1,40}的作品$/.test(cleanBracket)) {
      title = cleanBracket.slice(0, 200)
    }
    if (title || sourceAuthor) break
  }
  return { url, title, sourceAuthor }
}

function normalizeCheckText(value) {
  return typeof value === 'string'
    ? value.replace(/[\u200b-\u200d\ufeff]/g, '').replace(/\s+/g, ' ').trim()
    : ''
}

function looksLikeRawShareCopy(text) {
  const withoutUrls = text.replace(/https?:\/\/[^\s，。！？]+/gi, '').trim()
  if (!/[\p{L}\p{N}]/u.test(withoutUrls)) return true
  if (/https?:\/\//i.test(text) && /(?:复制本条信息|复制此链接|复制打开抖音|打开【?小红书】?App|快来看吧)/.test(text)) {
    return true
  }
  return false
}

// A pasted share or its title is source material, not a recommendation.
export function topicReasonIssue(reason, share, title) {
  const text = normalizeCheckText(reason)
  if (!text) return '请填写推荐理由'
  if (String(reason).trim().length > 2000) return '推荐理由最多 2000 字'
  const extracted = extractVideoShare(share)
  if (text === normalizeCheckText(share) ||
      (extracted.url && text === normalizeCheckText(extracted.url)) ||
      (title && text === normalizeCheckText(title)) ||
      (extracted.title && text === normalizeCheckText(extracted.title)) ||
      looksLikeRawShareCopy(text)) {
    return '请用自己的话说明为什么适合我们的账号'
  }
  return ''
}

// 正式选题（新建或从参考视频库转入）必须人工填写一段选题描述。
export function topicDescriptionIssue(description, share = '', title = '') {
  const text = normalizeCheckText(description)
  if (!text) return '请填写选题描述，写明这期准备拍什么或切入方向'
  if (String(description).trim().length > 3000) return '选题描述最多 3000 字'
  const extracted = extractVideoShare(share)
  if ((share && text === normalizeCheckText(share)) ||
      (extracted.url && text === normalizeCheckText(extracted.url)) ||
      (title && text === normalizeCheckText(title)) ||
      (extracted.title && text === normalizeCheckText(extracted.title)) ||
      looksLikeRawShareCopy(text)) {
    return '请用自己的话描述选题方向与准备拍的内容，不要只贴链接或原标题'
  }
  return ''
}

export function formatLikes(value) {
  if (value === null || value === undefined || value === '') return ''
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return ''
    if (!/^\d+$/.test(trimmed)) return trimmed
    value = Number(trimmed)
  }
  if (!Number.isFinite(value) || value < 0) return ''
  if (value >= 10000) return (value / 10000).toFixed(value >= 100000 ? 0 : 1).replace(/\.0$/, '') + '万'
  return String(Math.floor(value))
}

export function orderedMemberNames(members = [], items = []) {
  const names = new Set()
  for (const member of members) {
    const clean = normalizeTopicMemberName(member?.name, { id: member?.id })
    if (clean && clean !== 'AI') names.add(clean)
  }
  let hasAiMember = members.some(member => normalizeTopicMemberName(member?.name, { id: member?.id }) === 'AI')
  for (const item of items) {
    for (const memberName of topicMemberNames(item)) {
      if (memberName === 'AI') hasAiMember = true
      else names.add(memberName)
    }
  }
  if (hasAiMember) names.add('AI')
  return [...names]
}
