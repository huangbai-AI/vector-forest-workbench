import { canonicalPostKey, extractUrlHandle, redNoteUrl, favoriteKey, favoriteTheme, instagramCode, isOwnAuthor, normalizeDouyinModalUrl, openSourceRepoSlug, screenFavorite } from './src/favorite-rules.js'
import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream, existsSync } from 'node:fs'
import { unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { cloud, fail, getDataDirectory, readJson, storagePrefix, writeJson, writeJsonBatch } from './storage.mjs'
import { inferTopicPlatform, kvReadRevision, queryTopicsIndex } from './db.mjs'
import { isTosEnabled, presignDailyCachedThumbUrl } from './volc-tos.mjs'
import {
  cleanScrapedTitleNoise, computeToggledTopicFavorites, extractVideoShare, hasMeaningfulChineseTitle,
  isPlaceholderShareTitle, isTopicFavorited, matchesAccount, mergeTopicFavoritePairLists, normalizeTopicMemberName,
  normalizeTopicTags, normalizeTopicTypeTag, normalizeTopicTypeTags, resolveDisplayTopicTitle,
  sanitizeTopicWording, shanghaiDate, topicDescriptionIssue, topicReasonIssue, topicWeekEnd, topicWeekStart,
} from './src/topic-week.js'
import { topicDecisions } from './src/model.js'
import {
  MAX_TOPIC_VIDEO_BYTES, buildSavedThumbPreviewMeta, buildThumbPreviewMeta,
  cacheRemoteTopicVideo, captureTopicThumbnail, cleanupOrphanTopicThumbs, clearStaleTopicThumbIndex,
  copyPersistedTopicThumb, ensureTosTopicThumbIndexed, favoriteCoverURL, fetchFavoriteCover, hasCustomCoverFetcher,
  hasPersistedTopicThumb, imageType, isSafePublicUrl, listLocalTopicThumbIds, listTosTopicThumbKeys,
  normalizeAndStoreTopicVideoFile, parseTopicMetadata, probeTosTopicThumbBytes, promoteTopicVideoProtection,
  readLocalTopicThumbBytes, readPersistedTopicThumbBytes, removeCorruptLocalTopicThumb, removeTopicMediaArtifacts,
  removeTopicVideoKeys, resolveTopicSignedMediaInfo, saveFavoriteCover, topicThumbObjectKey, topicVideoKey,
} from './topic-parser.mjs'
import { assertTaskAttemptActive, commitJobRunAtomic, inspectBatchBeforeWrite, isReservedOpsRunId, normalizePlatformKey, parseStrictBoolean, readWeeklyHotConfig } from './ops-monitor.mjs'

const path = storagePrefix + 'topics.json'
const empty = () => ({ revision: 0, items: [] })
const videoPlatformHost = /(?:^|\.)(xiaohongshu\.com|xhslink\.com|douyin\.com|iesdouyin\.com|bilibili\.com|b23\.tv|youtube\.com|youtu\.be|instagram\.com|tiktok\.com|x\.com|twitter\.com|github\.com|hellogithub\.com)$/i
const PARSING_TIMEOUT_MS = 45000
let writes = Promise.resolve()
const activeVideoCacheJobs = new Map()
const videoCacheQueue = []
let activeCacheWorkers = 0
const MAX_CACHE_WORKERS = 2

export function isTopicProjectProtected(item) {
  return Boolean(
    item?.promotedProjectId ||
    (Array.isArray(item?.promotedProjectIds) && item.promotedProjectIds.length > 0) ||
    (Array.isArray(item?.projectIds) && item.projectIds.length > 0)
  )
}

function collectLinkedReferenceTopicIds(items = [], excludeItemId = '') {
  const refs = new Set()
  for (const it of items) {
    if (!it || it.deletedAt || it.id === excludeItemId || !Array.isArray(it.referenceTopicIds)) continue
    for (const rid of it.referenceTopicIds) {
      if (rid) refs.add(rid)
    }
  }
  return refs
}

function isCardProtectedOrEdited(item, linkedProjectIds = new Set(), linkedRefIds = new Set()) {
  return Boolean(
    isTopicProjectProtected(item) ||
    linkedProjectIds.has(item?.id) ||
    linkedRefIds.has(item?.id) ||
    item?.category === '选题' ||
    item?.manuallyEditedAt ||
    (Number(item?.itemRevision) || 0) > 1 ||
    (item?.topicSource !== 'weekly_hot' && item?.owner?.id && item.owner.id !== 'weekly-hot') ||
    Boolean(item?.description || item?.angle || item?.meetingDecision || item?.meetingNote) ||
    (Array.isArray(item?.tags) && item.tags.length > 0) ||
    (Array.isArray(item?.referenceTopicIds) && item.referenceTopicIds.length > 0) ||
    (Array.isArray(item?.recommendations) && item.recommendations.some(r => r && r.sourceType !== 'weekly-hot' && r.accountId !== 'weekly-hot')) ||
    (Array.isArray(item?.comments) && item.comments.length > 0) ||
    (Array.isArray(item?.favorites) && item.favorites.length > 0) ||
    Boolean(item?.mediaProtected || item?.mediaUploadedBy)
  )
}

function remapTopicReferences(items = [], fromId = '', toId = '') {
  if (!fromId || !toId || fromId === toId) return
  for (const refOwner of items) {
    if (!refOwner || refOwner.id === fromId || !Array.isArray(refOwner.referenceTopicIds)) continue
    if (refOwner.referenceTopicIds.includes(fromId)) {
      refOwner.referenceTopicIds = [...new Set(
        refOwner.referenceTopicIds
          .map(rid => (rid === fromId ? toId : rid))
          .filter(rid => rid && rid !== refOwner.id)
      )]
    }
  }
}

function drainVideoCacheQueue() {
  while (activeCacheWorkers < MAX_CACHE_WORKERS && videoCacheQueue.length > 0) {
    const nextJob = videoCacheQueue.shift()
    activeCacheWorkers++
    nextJob().finally(() => {
      activeCacheWorkers--
      drainVideoCacheQueue()
    })
  }
}

export function enqueueTopicVideoCache(topicId, options = {}) {
  if (cloud || !topicId) return Promise.resolve(null)
  if (activeVideoCacheJobs.has(topicId)) return activeVideoCacheJobs.get(topicId)
  const expectedDir = getDataDirectory()
  const promise = new Promise(resolveJob => {
    videoCacheQueue.push(async () => {
      try {
        if (!existsSync(join(expectedDir, 'workbench.sqlite'))) return resolveJob(null)
        const res = await cacheTopicVideoById(topicId, { ...options, expectedDir })
        resolveJob(res)
      } catch {
        resolveJob(null)
      }
    })
    drainVideoCacheQueue()
  }).finally(() => {
    activeVideoCacheJobs.delete(topicId)
  })
  activeVideoCacheJobs.set(topicId, promise)
  return promise
}

function isNonVideoTopicItem(item) {
  return Boolean(item?.mediaType === 'image' || item?.mediaType === 'repo' || openSourceRepoSlug(item))
}

export async function cacheTopicVideoById(topicId, { force = false, expectedDir = '' } = {}) {
  const id = cleanText(topicId, 80)
  if (cloud || !id) return null
  if (expectedDir && expectedDir !== getDataDirectory()) return null
  const current = (await readJson(path, empty)).data
  const target = (current.items || []).find(row => row.id === id && !row.deletedAt)
  if (!target || !target.url || isNonVideoTopicItem(target)) return null
  if (!force && target.mediaStatus === 'ready' && target.mediaKey) return target

  const commit = commitTopicVideo(target, { expectedDir })
  const cached = await cacheRemoteTopicVideo(id, {
    pageUrl: target.resolvedUrl || target.url,
    videoUrl: target.videoUrl || '',
    needThumb: !target.hasThumb,
    commit,
  })
  return cached || commit(null)
}

// 下载、转码期间可能已立项、删卡或手动补档，落盘前按最新记录确定目标目录。
function commitTopicVideo(target, { actor, expectedDir } = {}) {
  return save => runWrite(async () => {
    if (expectedDir && (!existsSync(join(expectedDir, 'workbench.sqlite')) || expectedDir !== getDataDirectory())) return null
    const { data, etag } = await readJson(path, empty, true)
    const item = data.items.find(row => row.id === target.id && !row.deletedAt)
    if (!item) {
      if (actor) fail('找不到这条选题记录', 404)
      return null
    }
    if (!actor && (item.mediaCachedAt !== target.mediaCachedAt || item.url !== target.url)) return item
    if (save) {
      const protectedNow = isTopicProjectProtected(item) || (await projectSourceIds()).has(item.id)
      const stored = await save(protectedNow)
      item.mediaKey = stored.mediaKey
      item.mediaSize = stored.sizeBytes
      item.mediaStatus = 'ready'
      item.mediaCachedAt = new Date().toISOString()
      item.mediaProtected = protectedNow
      if (actor) {
        if (item.mediaType === 'image') delete item.mediaType
        item.mediaUploadedBy = { id: actor.id, name: actor.name }
        item.manuallyEditedAt = new Date().toISOString()
    if (actor?.id) item.manuallyEditedBy = { id: actor.id, name: actor.name }
    item.itemRevision = (item.itemRevision || 1) + 1
      }
      if (stored.duration && !item.duration) item.duration = stored.duration
      if (stored.hasThumb) {
        item.hasThumb = true
        if (stored.thumbKey) item.thumbKey = stored.thumbKey
        item.thumbUpdatedAt = Date.now()
      }
    } else {
      item.mediaStatus = item.mediaKey ? 'ready' : 'link_only'
    }
    data.revision++
    await writeJson(path, data, etag)
    return actor ? { ...libraryView(data), topic: item } : item
  })
}

const cleanText = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : ''

function runWrite(updater) {
  const attemptUpdate = async () => {
    const maxAttempts = cloud ? 3 : 1
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await updater()
      } catch (error) {
        if (cloud && error?.status === 409 && attempt < maxAttempts) continue
        throw error
      }
    }
  }
  const operation = writes.then(attemptUpdate)
  writes = operation.catch(() => {})
  return operation
}

function sanitizeStaleParsing(items = []) {
  const now = Date.now()
  let healed = false
  const next = items.map(item => {
    if (!item) return item
    let copy = item
    if (item.parseStatus === 'parsing') {
      const started = Date.parse(item.parsingStartedAt || item.createdAt || '')
      if (!Number.isFinite(started) || now - started > PARSING_TIMEOUT_MS) {
        healed = true
        copy = { ...copy, parseStatus: 'partial' }
        delete copy.parsingStartedAt
      }
    }
    if (Array.isArray(copy.typeTags) && copy.typeTags.some(t => typeof t === 'string' && normalizeTopicTypeTag(t) !== t)) {
      healed = true
      const mapped = [...new Set(copy.typeTags.map(t => (typeof t === 'string' ? normalizeTopicTypeTag(t) : t)).filter(Boolean))]
      copy = copy === item ? { ...item, typeTags: mapped } : { ...copy, typeTags: mapped }
    }
    return copy
  })
  return { items: healed ? next : items, healed }
}

// 对全量已入桶封面直接内联按天恒定（且随封面更新时间戳自动刷新）的 TOS 封面直链，配合低清预览 thumbPreview 实现打开即 0ms 出图与百张封面并发预加载；同时剥离已有落盘封面条目上的冗余大体积内嵌 base64 图。
function attachDirectThumbUrls(items = []) {
  if (cloud || !Array.isArray(items) || !items.length) return items
  const tosActive = isTosEnabled()
  return items.map(item => {
    if (!item) return item
    let out = item
    if ((item.hasThumb || item.thumbKey) && typeof item.thumbnail === 'string' && item.thumbnail.startsWith('data:image/')) {
      const { thumbnail: _inlineThumb, ...rest } = out
      out = { ...rest, hasThumb: true }
    }
    if (!tosActive || out.deletedAt || typeof out.thumbKey !== 'string' || !out.thumbKey.startsWith('topic-media/thumbs/')) {
      return out
    }
    const url = presignDailyCachedThumbUrl(out.thumbKey, out.thumbUpdatedAt)
    if (!url) return out
    return { ...out, thumbUrl: url }
  })
}

// 被排除的卡片只在服务端保留，供原帖去重和回退使用。
const libraryView = ({ revision, items }) => ({
  revision,
  items: attachDirectThumbUrls(sanitizeStaleParsing(items).items),
})
const ownMessage = '黄白本人发布的作品不收录到选题库'

function postKey(url) {
  return canonicalPostKey(url) || favoriteKey({ url })
}

function excludedPost(data, url, author, authorId) {
  const key = postKey(url)
  const platform = key.split(':')[0] || ''
  const urlHandle = extractUrlHandle(url)
  const profile = url.match(/^https?:\/\/(?:www\.)?(?:xiaohongshu|douyin)\.com\/user\/(?:profile\/)?([\w-]+)(?:[/?]|$)/i)?.[1]
  return (urlHandle.handle && isOwnAuthor(urlHandle.handle, '', urlHandle.platform || platform)) ||
    isOwnAuthor(author, authorId || profile, platform) ||
    Boolean(data.excluded?.some(item => item.url === url || (key && (item.sourcePostId === key || postKey(item.url || '') === key))))
}

function hasValidXsecToken(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.includes('xsec_token=')) return false
  try {
    const token = new URL(rawUrl).searchParams.get('xsec_token')
    return Boolean(token && /^[A-Za-z0-9_-]{12,256}={0,2}$/.test(token))
  } catch {
    return false
  }
}

export async function readTopicsRevision() {
  if (!cloud) {
    const rev = kvReadRevision(path)
    return rev.exists ? rev.revision : 0
  }
  const { data } = await readJson(path, empty)
  return Number(data.revision) || 0
}

export async function readTopicsWithMeta() {
  const { data, etag } = await readJson(path, empty, !cloud)
  const check = sanitizeStaleParsing(data.items)
  if (check.healed && !cloud) {
    void runWrite(async () => {
      const latest = await readJson(path, empty, true)
      const healedCheck = sanitizeStaleParsing(latest.data.items)
      if (!healedCheck.healed) return
      latest.data.items = healedCheck.items
      await writeJson(path, latest.data, latest.etag)
    }).catch(() => {})
  }
  return {
    topics: { revision: data.revision, items: attachDirectThumbUrls(check.items) },
    etag: etag || '',
  }
}

export async function readTopics() {
  return (await readTopicsWithMeta()).topics
}

async function projectSourceIds() {
  const { data } = await readJson(storagePrefix + 'workbench.json', () => ({ projects: [] }))
  return new Set((data.projects || []).flatMap(p => [p.sourceTopicId, ...(p.sourceTopicIds || [])]).filter(Boolean))
}

function retainedMediaKeys(data) {
  return new Set(data.items.map(row => row.mediaKey).filter(Boolean))
}

async function saveWithProtection(data, etag, items) {
  const oldKeys = new Set()
  for (const item of items) {
    if (!item.mediaKey) continue
    const source = item.mediaKey
    const key = await promoteTopicVideoProtection(item.id, source).catch(() => '')
    item.mediaProtected = Boolean(key)
    if (key) {
      item.mediaKey = key
      if (source !== key && source.startsWith('topic-media/videos/')) oldKeys.add(source)
    }
  }
  await writeJson(path, data, etag)
  if (oldKeys.size) {
    const retained = retainedMediaKeys(data)
    await removeTopicVideoKeys([...oldKeys].filter(key => !retained.has(key))).catch(() => {})
  }
}

export function cleanupTopicMedia({ detailed = false } = {}) {
  return runWrite(async () => {
    const { data, etag } = await readJson(path, empty, true)
    const linked = await projectSourceIds()
    const pending = data.items.filter(item => item.mediaKey && item.mediaKey !== topicVideoKey(item.id, true)
      && (isTopicProjectProtected(item) || linked.has(item.id)))
    if (pending.length && !cloud) {
      data.revision++
      await saveWithProtection(data, etag, pending)
    }
    const thumbKeepIds = new Set()
    const activeVideoKeepIds = new Set()
    for (const item of data.items) {
      if (!item?.id) continue
      thumbKeepIds.add(item.id)
      if (item.fallbackThumbOwnerId) thumbKeepIds.add(item.fallbackThumbOwnerId)
      if (!item.deletedAt || isTopicProjectProtected(item) || linked.has(item.id)) activeVideoKeepIds.add(item.id)
      // 合并后的卡片可能仍使用原卡片编号命名的视频。
      const owner = /^topic-media\/videos\/([\w-]+)\.mp4$/.exec(item.mediaKey || '')
      if (owner) activeVideoKeepIds.add(owner[1])
    }
    return cleanupOrphanTopicThumbs(thumbKeepIds, { activeVideoKeepIds, detailed })
  })
}

const topicItemLookupCache = new Map()
const MAX_TOPIC_LOOKUP_DIRS = 4

export async function findTopicById(topicId) {
  if (!topicId) return null
  if (!cloud) {
    const dataDir = getDataDirectory()
    const meta = kvReadRevision(path)
    if (!meta.exists) return null
    let cached = topicItemLookupCache.get(dataDir)
    if (!cached || cached.etag !== meta.etag) {
      const { data } = await readJson(path, empty)
      const byId = new Map()
      for (const item of data.items || []) {
        if (item?.id && !item.deletedAt) byId.set(item.id, item)
      }
      if (!topicItemLookupCache.has(dataDir) && topicItemLookupCache.size >= MAX_TOPIC_LOOKUP_DIRS) {
        const oldest = topicItemLookupCache.keys().next().value
        if (oldest !== undefined) topicItemLookupCache.delete(oldest)
      }
      cached = { etag: meta.etag, byId }
      topicItemLookupCache.set(dataDir, cached)
    }
    return cached.byId.get(topicId) || null
  }
  const { data } = await readJson(path, empty)
  return (data.items || []).find(item => item.id === topicId && !item.deletedAt) || null
}

// 只重排同步收藏占用的位置，保留手动收录和已删除卡片的顺序。
export function sortImportedFavorites(items) {
  const imported = item => item.favoriteTheme && !item.deletedAt
  const sorted = items.filter(imported).sort((a, b) =>
    b.publishedAt.localeCompare(a.publishedAt) || b.createdAt.localeCompare(a.createdAt))
  let i = 0
  return items.map(item => imported(item) ? sorted[i++] : item)
}

export function importFavorites(input, actor) {
  if (input.accountId !== actor.id) fail('工作台账号已切换，请重新读取收藏夹', 403)
  if (!Array.isArray(input.items) || !input.items.length || input.items.length > 40) fail('每次提交 1 至 40 条收藏')
  const options = { skipThemeFilter: Boolean(input.skipThemeFilter) }
  if (input.noDateLimit === true || input.publishWindow === 'all') {
    options.noDateLimit = true
  } else if ('sinceDate' in input && (input.sinceDate === '' || input.sinceDate === null)) {
    options.sinceDate = ''
    options.noDateLimit = true
  } else if (typeof input.sinceDate === 'string') {
    const cleanSince = input.sinceDate.trim()
    if (!isIsoCalendarDate(cleanSince)) fail('收藏发布起始日期格式无效')
    options.sinceDate = cleanSince
  } else if (typeof input.publishWindow === 'string' && ['3m', '30d', '7d'].includes(input.publishWindow)) {
    options.publishWindow = input.publishWindow
  }
  return collectFavorites(input.items, actor, options)
}

export function parseWeeklyLikes(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return { likes: Math.floor(raw), likesLabel: '' }
  }
  if (typeof raw !== 'string') return { likes: null, likesLabel: '' }
  const text = raw.trim()
  if (!text || /^(?:likes?\s*)?hidden$|^隐藏$|^未知$|^unknown$|^n\/a$|^-+$/i.test(text)) {
    return { likes: null, likesLabel: '' }
  }
  const upper = text.toUpperCase().replace(/,/g, '')
  const unitMatch = upper.match(/^(\d+(?:\.\d+)?)\s*([KMW万亿])$/)
  if (unitMatch) {
    const base = parseFloat(unitMatch[1])
    const unit = unitMatch[2]
    const mult = unit === 'K' ? 1000 : unit === 'M' ? 1000000 : unit === '亿' ? 100000000 : 10000
    return { likes: Math.round(base * mult), likesLabel: '' }
  }
  if (/^\d+$/.test(upper)) return { likes: Math.floor(Number(upper)), likesLabel: '' }
  return { likes: null, likesLabel: cleanText(text, 32) }
}

function hasValidLeadingCalendarDate(str) {
  const m = typeof str === 'string' ? str.match(/^(\d{4})([/-])(\d{1,2})\2(\d{1,2})(?:$|[T\s])/) : null
  if (!m) return true
  const y = Number(m[1])
  const mo = Number(m[3])
  const d = Number(m[4])
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false
  const check = new Date(Date.UTC(y, mo - 1, d))
  return check.getUTCFullYear() === y && check.getUTCMonth() === mo - 1 && check.getUTCDate() === d
}

function isIsoCalendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  return hasValidLeadingCalendarDate(value)
}

export function parseWeeklyPublished(rawPublishedAt, rawPublishedLabel) {
  const explicitLabel = cleanText(rawPublishedLabel, 48)
  if (typeof rawPublishedAt === 'number' && Number.isFinite(rawPublishedAt) && rawPublishedAt > 0) {
    const ms = rawPublishedAt > 1e12 ? rawPublishedAt : rawPublishedAt * 1000
    try { return { publishedAt: shanghaiDate(ms), publishedLabel: explicitLabel } } catch {}
  }
  if (typeof rawPublishedAt === 'string' && rawPublishedAt.trim()) {
    const trimmed = rawPublishedAt.trim()
    if (isIsoCalendarDate(trimmed)) {
      return { publishedAt: trimmed, publishedLabel: explicitLabel }
    }
    if (/^\d{4}[/-]\d{1,2}[/-]\d{1,2}(?:[T\s].*)?$/.test(trimmed)) {
      if (!hasValidLeadingCalendarDate(trimmed)) {
        return { publishedAt: '', publishedLabel: explicitLabel }
      }
      const ms = Date.parse(trimmed)
      if (Number.isFinite(ms)) {
        return { publishedAt: shanghaiDate(ms), publishedLabel: explicitLabel }
      }
    }
    return { publishedAt: '', publishedLabel: explicitLabel || cleanText(trimmed, 48) }
  }
  return { publishedAt: '', publishedLabel: explicitLabel }
}

function stripTrackingSearchParams(urlObj) {
  for (const key of [...urlObj.searchParams.keys()]) {
    if (/^utm_|^(fbclid|gclid|share_token|spm_id_from|vd_source|igsh|igshid|si|feature|xhsshare|share_source|share_from)$/.test(key)) {
      urlObj.searchParams.delete(key)
    }
  }
  urlObj.hash = ''
}

function inferPlatformFromUrlHost(rawUrl) {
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

export function resolveWeeklyHotUrl(row, platform) {
  const rawUrl = typeof row?.url === 'string' ? row.url.trim() : ''
  if (rawUrl) {
    const extracted = extractVideoShare(rawUrl)
    let parsed
    try { parsed = new URL(extracted.url || rawUrl) } catch { return '' }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.href.length > 4000 || !isSafePublicUrl(parsed.href)) {
      return ''
    }
    stripTrackingSearchParams(parsed)
    return normalizeDouyinModalUrl(parsed.href)
  }
  const key = canonicalPostKey({ platform, sourcePostId: row?.sourcePostId, postId: row?.postId || row?.post_id })
  if (!key) return ''
  const [plat, ...restParts] = key.split(':')
  const id = restParts.join(':')
  if (plat === 'xiaohongshu' && /^[a-f0-9]{24}$/.test(id)) {
    return redNoteUrl(id, row?.noteToken || row?.xsecToken)
  }
  if (plat === 'douyin' && /^\d{15,21}$/.test(id)) {
    return 'https://www.douyin.com/video/' + id
  }
  if (plat === 'bilibili' && id) {
    const [bvid, pageTag] = id.split(':p')
    return 'https://www.bilibili.com/video/' + bvid + (pageTag ? '?p=' + pageTag : '')
  }
  if (plat === 'x' && /^\d{10,24}$/.test(id)) {
    return 'https://x.com/i/status/' + id
  }
  if (plat === 'instagram' && /^[\w-]{5,24}$/.test(id)) {
    return 'https://www.instagram.com/reel/' + id + '/'
  }
  if (plat === 'tiktok' && /^\d{15,24}$/.test(id)) {
    const handle = String(row?.author || row?.sourceAuthor || '').trim().replace(/^@+/, '')
    return handle ? `https://www.tiktok.com/@${handle}/video/${id}` : `https://www.tiktok.com/video/${id}`
  }
  if (plat === 'youtube' && /^[A-Za-z0-9_-]{11}$/.test(id)) {
    return `https://www.youtube.com/watch?v=${id}`
  }
  if (plat === 'github' && /^[\w.-]+\/[\w.-]+$/.test(id)) {
    return `https://github.com/${id}`
  }
  if (plat === 'hellogithub' && /^([\w.-]+\/[\w.-]+|[\da-f]{16,40})$/i.test(id)) {
    return `https://hellogithub.com/repository/${id}`
  }
  return ''
}

function deriveBilibiliEmbedUrl(key) {
  if (typeof key !== 'string') return ''
  if (key.startsWith('youtube:')) {
    const ytId = key.slice('youtube:'.length)
    return /^[A-Za-z0-9_-]{11}$/.test(ytId) ? `https://www.youtube.com/embed/${ytId}?autoplay=1&rel=0` : ''
  }
  if (!key.startsWith('bilibili:BV')) return ''
  const rest = key.slice('bilibili:'.length)
  const [bvid, pagePart] = rest.split(':p')
  if (!/^BV[A-Za-z0-9]{10}$/.test(bvid)) return ''
  const page = Number(pagePart) || 1
  return `https://player.bilibili.com/player.html?bvid=${encodeURIComponent(bvid)}${page > 1 ? `&page=${page}` : ''}&autoplay=1&danmaku=0`
}

function normalizeWeeklyCover(rawCover) {
  if (typeof rawCover !== 'string' || !rawCover.trim()) return {}
  const trimmed = rawCover.trim()
  if (trimmed.startsWith('data:image/')) {
    if (trimmed.length > 524288) return {}
    const match = trimmed.match(/^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i)
    if (!match) return {}
    const bytes = Buffer.from(match[2], 'base64')
    const mime = imageType(bytes)
    if (!mime || bytes.length < 32) return {}
    return { dataUrl: `data:${mime};base64,${match[2]}`, bytes }
  }
  if (trimmed.length <= 2048 && isSafePublicUrl(trimmed)) {
    const normalized = /^http:\/\/[a-z\d.-]+\.(?:xhscdn\.com|douyinpic\.com|douyincdn\.com|byteimg\.com|hdslb\.com|bilivideo\.com|twimg\.com|cdninstagram\.com|tiktokcdn\.com|tiktokcdn-us\.com|ytimg\.com|githubassets\.com|githubusercontent\.com)\//i.test(trimmed)
      ? trimmed.replace(/^http:/i, 'https:')
      : trimmed
    return { coverUrl: normalized }
  }
  return {}
}

function parseStrictOptionalIsoTimestamp(rawVal, label = '采集时间') {
  if (rawVal === undefined || rawVal === null) return { present: false, ms: NaN, iso: '' }
  if (typeof rawVal !== 'string') fail(`${label}字段类型无效，必须为字符串`)
  const trimmed = rawVal.trim()
  if (!trimmed) return { present: false, ms: NaN, iso: '' }
  if (/^\d{4}[/-]/.test(trimmed) && !hasValidLeadingCalendarDate(trimmed)) {
    fail(`${label}包含不存在的日历日期`)
  }
  const ms = Date.parse(trimmed)
  if (!Number.isFinite(ms)) fail(`${label}时间格式无效`)
  return { present: true, ms, iso: new Date(ms).toISOString() }
}

function resolveEffectiveRowCapturedIso(row, inputFinishedAt, fallbackIso = '') {
  const p1 = parseStrictOptionalIsoTimestamp(row?.capturedAt, 'capturedAt')
  const p2 = parseStrictOptionalIsoTimestamp(row?.captured_at, 'captured_at')
  if (p1.present && p2.present) {
    if (p1.ms !== p2.ms) fail('单条记录的 capturedAt 与 captured_at 时间冲突')
    return p1.iso
  }
  if (p1.present) return p1.iso
  if (p2.present) return p2.iso
  const pf = parseStrictOptionalIsoTimestamp(inputFinishedAt, 'finishedAt')
  if (pf.present) return pf.iso
  return fallbackIso
}

export async function importWeeklyHot(input = {}) {
  const runId = cleanText(input?.runId || input?.taskId, 120)
  if (!runId) fail('请提供有效的 runId 或 taskId')
  if (isReservedOpsRunId(runId)) fail('该 runId 为系统保留标识')
  await assertTaskAttemptActive(runId, input?.attemptId)
  if (input.items !== undefined && !Array.isArray(input.items)) fail('items 必须为数组')
  const rows = Array.isArray(input.items) ? input.items : []
  if (rows.length > 500) fail('单次最多导入 500 条每周高赞记录')

  const cleanAttemptId = cleanText(input?.attemptId, 120)
  const rawBatchTag = cleanText(input?.batchId, 100) || (input?.accumulateBatch ? 'acc' : 'b0')
  const effectiveBatchId = cleanAttemptId
    ? (rawBatchTag.startsWith(`${cleanAttemptId}:`) ? rawBatchTag : `${cleanAttemptId}:${rawBatchTag}`)
    : (rawBatchTag.startsWith(`${runId}:`) ? rawBatchTag : `${runId}:${rawBatchTag}`)
  const batchDigest = createHash('sha256')
    .update(JSON.stringify({
      items: rows.map(r => {
        if (!r || typeof r !== 'object') return null
        const rawCover = String(r.cover || r.thumbnail || r.coverUrl || r.cover_url || '')
        const coverSig = rawCover.length > 96
          ? createHash('sha256').update(rawCover).digest('hex').slice(0, 16)
          : rawCover
        return [
          r.platform || '',
          r.url || '',
          r.sourcePostId || '',
          r.postId || r.post_id || '',
          r.title || '',
          r.author || r.sourceAuthor || '',
          r.authorId || '',
          r.likes ?? r.likesLabel ?? null,
          r.publishedAt || '',
          r.publishedLabel || '',
          resolveEffectiveRowCapturedIso(r, input?.finishedAt, ''),
          r.keyword || '',
          r.sourceDescription || r.description || '',
          r.longDescription || r.long_description || '',
          r.whatItDoes || r.what_it_does || '',
          r.whatItTeaches || r.what_it_teaches || '',
          r.whyItsGood || r.why_its_good || '',
          r.spokenAndVisualNotes || r.spoken_and_visual_notes || '',
          r.aiTitle || r.ai_title || '',
          Array.isArray(r.typeTags || r.type_tags) ? (r.typeTags || r.type_tags) : [],
          Array.isArray(r.toolsMentioned || r.tools_mentioned) ? (r.toolsMentioned || r.tools_mentioned) : [],
          Array.isArray(r.hashtags) ? r.hashtags : [],
          r.duration ?? r.duration_sec ?? null,
          r.analysisStatus || r.analysis_status || '',
          r.analysisBasis || r.analysis_basis || '',
          Boolean(parseStrictBoolean(r.bookmarked, false, false, '')),
          Boolean(parseStrictBoolean(r.alreadyBookmarked ?? r.already_bookmarked, false, false, '')),
          Boolean(parseStrictBoolean(r.newlyBookmarked ?? r.newly_bookmarked, false, false, '')),
          r.captureMode || r.capture_mode || '',
          r.appDeeplink || r.app_deeplink || '',
          r.permanentSearchUrl || r.permanent_search_url || '',
          r.filterVerifyAttempts ?? null,
          coverSig,
        ]
      }),
      finishedAt: input?.finishedAt || '',
      logs: Array.isArray(input?.platformLogs) ? input.platformLogs : (Array.isArray(input?.platformResults) ? input.platformResults : []),
    }))
    .digest('hex')
    .slice(0, 24)

  const hotConfig = await readWeeklyHotConfig()
  const enforceMinLikes = Boolean(hotConfig?.thresholds?.enforceMinLikes)
  const minLikesByPlatform = hotConfig?.thresholds?.minLikes || {}
  const publishWindowDays = Number(hotConfig?.thresholds?.publishWindowDays) || 0
  const maxItemsPerRun = Number(hotConfig?.thresholds?.maxItemsPerRun) || 500

  const pendingBase64Covers = []
  const pendingUrlCovers = []
  const pendingThumbCopies = []
  const pendingEnrichIds = []
  const addedVideoIds = []
  const acceptedRowsForAutoStats = []
  const confirmedExistingCoverIds = new Set()
  const postKeyByTopicId = new Map()

  const txResult = await runWrite(async () => {
    // P0 #5：在同一串行写锁内完成任务活跃校验、批次幂等/冲突查重、选题写盘与批次凭据登记，彻底阻断并发同批号竞态双写
    await assertTaskAttemptActive(runId, input?.attemptId)
    const preBatchCheck = await inspectBatchBeforeWrite(runId, cleanAttemptId, effectiveBatchId, batchDigest)
    if (preBatchCheck.duplicate) {
      return {
        duplicateBatch: true,
        added: 0,
        duplicates: 0,
        skipped: 0,
        runRecord: preBatchCheck.prevRun,
      }
    }

    const linkedProjectTopicIds = await projectSourceIds()
    const { data, etag } = await readJson(path, empty, true)
    const linkedReferenceTopicIds = collectLinkedReferenceTopicIds(data.items)
    const isProtectedOrManualCard = item => isCardProtectedOrEdited(item, linkedProjectTopicIds, linkedReferenceTopicIds)
    const knownByKey = new Map()
    const knownByUrl = new Map()
    const knownByRepoSlug = new Map()
    for (const item of data.items) {
      if (!item?.deletedAt) continue
      const k = canonicalPostKey(item)
      if (k) knownByKey.set(k, item)
      const slug = openSourceRepoSlug(item)
      if (slug) knownByRepoSlug.set(slug, item)
      if (item.url) knownByUrl.set(item.url, item)
      if (item.resolvedUrl) knownByUrl.set(item.resolvedUrl, item)
      if (item.permanentSearchUrl && /^https?:\/\/(?:www\.)?github\.com\//i.test(item.permanentSearchUrl)) {
        knownByUrl.set(item.permanentSearchUrl, item)
      }
      if (Array.isArray(item.aliasUrls)) {
        for (const au of item.aliasUrls) if (au) knownByUrl.set(au, item)
      }
    }
    for (const item of data.items) {
      if (!item || item.deletedAt) continue
      const k = canonicalPostKey(item)
      if (k) knownByKey.set(k, item)
      const slug = openSourceRepoSlug(item)
      if (slug) knownByRepoSlug.set(slug, item)
      if (item.url) knownByUrl.set(item.url, item)
      if (item.resolvedUrl) knownByUrl.set(item.resolvedUrl, item)
      if (item.permanentSearchUrl && /^https?:\/\/(?:www\.)?github\.com\//i.test(item.permanentSearchUrl)) {
        knownByUrl.set(item.permanentSearchUrl, item)
      }
      if (Array.isArray(item.aliasUrls)) {
        for (const au of item.aliasUrls) if (au) knownByUrl.set(au, item)
      }
    }

    // 预建同批短链 -> 规范作品主键映射，确保「无号短链 -> 长链 -> 短链补号」等任意顺序均合并为单卡
    const batchUrlToKey = new Map()
    for (const preRow of rows) {
      if (!preRow || typeof preRow !== 'object') continue
      const preDeclPlat = normalizePlatformKey(preRow.platform)
      const preUrl = resolveWeeklyHotUrl(preRow, preDeclPlat)
      if (!preUrl) continue
      const preHostPlat = inferPlatformFromUrlHost(preUrl)
      const preKey = canonicalPostKey({
        platform: preHostPlat || preDeclPlat,
        sourcePostId: preRow.sourcePostId,
        postId: preRow.postId || preRow.post_id,
        url: preUrl,
      })
      if (preKey) batchUrlToKey.set(preUrl, preKey)
    }
    for (const [mappedUrl, mappedKey] of batchUrlToKey.entries()) {
      if (!mappedKey || knownByKey.has(mappedKey)) continue
      const existingUrlCard = knownByUrl.get(mappedUrl)
      if (existingUrlCard && !existingUrlCard.deletedAt) {
        knownByKey.set(mappedKey, existingUrlCard)
      }
    }

    const now = new Date().toISOString()
    const collectedOn = shanghaiDate(now)
    const weekStart = topicWeekStart(collectedOn)
    const weekEnd = topicWeekEnd(weekStart)
    const addedItems = []
    const duplicateMatchedIds = []
    const channelIngestStats = new Map()
    const recordChannelIngest = (platKey, slotKey, kindKey) => {
      const cleanPlat = platKey || 'unknown'
      const cleanSlot = (slotKey === 'default' || slotKey === 'xhs-backup') ? slotKey : ''
      const k = cleanSlot ? `${cleanPlat}::${cleanSlot}` : cleanPlat
      const cur = channelIngestStats.get(k) || { added: 0, duplicates: 0 }
      cur[kindKey] = (cur[kindKey] || 0) + 1
      channelIngestStats.set(k, cur)
    }
    const addedItemSourceIndex = new WeakMap()
    let duplicates = 0
    let skipped = 0
    let mutatedExisting = false

    for (let rowIdx = 0; rowIdx < rows.length; rowIdx++) {
      const row = rows[rowIdx]
      if (!row || typeof row !== 'object') { skipped++; continue }
      const declaredPlat = normalizePlatformKey(row.platform)
      const url = resolveWeeklyHotUrl(row, declaredPlat)
      if (!url) { skipped++; continue }

      const hostPlat = inferPlatformFromUrlHost(url)
      const effectivePlatHint = hostPlat || declaredPlat
      const directKey = canonicalPostKey({
        platform: effectivePlatHint,
        sourcePostId: row.sourcePostId,
        postId: row.postId || row.post_id,
        url,
      })
      const key = directKey || batchUrlToKey.get(url) || ''
      const keyPlat = key ? key.split(':')[0] : ''
      const platform = hostPlat || keyPlat || declaredPlat
      const rawTitle = cleanScrapedTitleNoise(cleanText(row.title, 300))
      const aiTitle = cleanScrapedTitleNoise(cleanText(row.aiTitle || row.ai_title, 300))
      const preferredTitle = (aiTitle && hasMeaningfulChineseTitle(aiTitle))
        ? aiTitle
        : (rawTitle && !isPlaceholderShareTitle(rawTitle) ? rawTitle : '')
      const title = preferredTitle
      const urlHandleInfo = extractUrlHandle(url)
      const author = cleanText(row.author || row.sourceAuthor || urlHandleInfo.handle, 120)

      if (isOwnAuthor(author, row.authorId, platform) || excludedPost(data, url, author, row.authorId)) {
        skipped++
        continue
      }

      const parsedPrimaryLikes = parseWeeklyLikes(row.likes ?? row.likesLabel ?? row.likes_label)
      const likes = parsedPrimaryLikes.likes
      const rawExplicitLikesLabel = cleanText(row.likesLabel ?? row.likes_label, 48)
      const likesLabel = rawExplicitLikesLabel && rawExplicitLikesLabel !== String(likes ?? '')
        ? rawExplicitLikesLabel
        : parsedPrimaryLikes.likesLabel
      const { publishedAt, publishedLabel } = parseWeeklyPublished(row.publishedAt, row.publishedLabel)
      const keyword = cleanText(row.keyword, 80)
      const postId = cleanText(
        (key ? key.split(':').slice(1).join(':') : '') || row.postId || row.post_id,
        120,
      )
      const appDeeplink = cleanText(row.appDeeplink || row.app_deeplink, 500)
      const rawPermUrl = cleanText(row.permanentSearchUrl || row.permanent_search_url, 1500)
      const permanentSearchUrl = rawPermUrl && isSafePublicUrl(rawPermUrl) ? rawPermUrl : ''
      const rawDescCandidate = cleanText(row.sourceDescription || row.description || (rawTitle && rawTitle !== title ? rawTitle : ''), 2000)
      const sourceDescription = rawDescCandidate && rawDescCandidate !== title ? rawDescCandidate : ''
      const typeTags = normalizeTopicTypeTags(row.typeTags || row.type_tags)
      const longDescription = sanitizeTopicWording(cleanText(row.longDescription || row.long_description, 3000))
      const whatItDoes = sanitizeTopicWording(cleanText(row.whatItDoes || row.what_it_does, 1000))
      const whatItTeaches = sanitizeTopicWording(cleanText(row.whatItTeaches || row.what_it_teaches, 1000))
      const whyItsGood = sanitizeTopicWording(cleanText(row.whyItsGood || row.why_its_good, 1000))
      const spokenAndVisualNotes = sanitizeTopicWording(cleanText(row.spokenAndVisualNotes || row.spoken_and_visual_notes, 2000))
      const rawTools = row.toolsMentioned ?? row.tools_mentioned
      const toolsMentioned = Array.isArray(rawTools)
        ? [...new Set(rawTools.map(t => cleanText(String(t || ''), 48)).filter(Boolean))].slice(0, 16)
        : []
      const rawHashtags = row.hashtags
      const hashtags = Array.isArray(rawHashtags)
        ? [...new Set(rawHashtags.map(h => cleanText(String(h || ''), 60)).filter(Boolean))].slice(0, 20)
        : []
      const rawDur = Number(row.duration ?? row.duration_sec)
      const duration = Number.isFinite(rawDur) && rawDur > 0 ? Math.round(rawDur) : null
      const rawViews = Number(row.sourceViews ?? row.views)
      const sourceViews = Number.isFinite(rawViews) && rawViews >= 0 ? Math.floor(rawViews) : null
      const rawComments = Number(row.sourceComments ?? row.comments)
      const sourceComments = Number.isFinite(rawComments) && rawComments >= 0 ? Math.floor(rawComments) : null
      const rawMediaType = cleanText(row.mediaType || row.media_type, 24)
      const isOpenSourceRepoPlatform = platform === 'github' || platform === 'hellogithub'
      const mediaType = ['video', 'image', 'repo'].includes(rawMediaType)
        ? rawMediaType
        : (isOpenSourceRepoPlatform ? 'repo' : '')
      const rawAnalysisStatus = cleanText(row.analysisStatus || row.analysis_status, 32)
      const analysisStatus = ['analyzed', 'pending', 'unavailable', 'failed'].includes(rawAnalysisStatus)
        ? rawAnalysisStatus
        : (longDescription ? 'analyzed' : '')
      const analysisBasis = cleanText(row.analysisBasis || row.analysis_basis, 48)
      const bookmarkedOnSource = parseStrictBoolean(row.bookmarked, false, false, '')
      const alreadyBookmarkedOnSource = parseStrictBoolean(row.alreadyBookmarked ?? row.already_bookmarked, false, false, '')
      const newlyBookmarkedOnSource = parseStrictBoolean(row.newlyBookmarked ?? row.newly_bookmarked, false, false, '')
      const sourceBookmarkType = newlyBookmarkedOnSource
        ? 'new'
        : alreadyBookmarkedOnSource
          ? 'existing'
          : ''
      const rawCapMode = cleanText(row.captureMode || row.capture_mode, 32)
      const rawSrcChannel = cleanText(row.sourceChannel || row.source_channel, 40)
      const isOverseasPlatform = platform === 'x' || platform === 'tiktok' || platform === 'instagram' || platform === 'youtube'
      const captureMode = rawCapMode || (
        isOpenSourceRepoPlatform
          ? 'trending_weekly'
          : (isOverseasPlatform ? (/刷流/.test(keyword) ? 'feed_scroll' : (/点赞|收藏/.test(keyword) ? 'favorite_sync' : 'weekly_search')) : 'weekly_search')
      )
      const resolvedSourceChannel = rawSrcChannel || (
        platform === 'youtube'
          ? (captureMode === 'favorite_sync'
            ? 'youtube_favorites'
            : (captureMode === 'feed_scroll' || captureMode === 'overseas_feed')
              ? 'youtube_feed'
              : captureMode === 'target_watch'
                ? 'youtube_target'
                : 'youtube_search')
          : isOpenSourceRepoPlatform
            ? 'open_source'
            : (captureMode === 'feed_scroll' || captureMode === 'overseas_feed')
              ? 'overseas_feed'
              : isOverseasPlatform
                ? 'overseas_hot'
                : 'weekly_hot'
      )
      const capturedAt = resolveEffectiveRowCapturedIso(row, input?.finishedAt, now)
      const attemptsNum = Number(row.filterVerifyAttempts)
      const filterVerifyAttempts = Number.isFinite(attemptsNum) && attemptsNum >= 0 ? Math.floor(attemptsNum) : null
      const coverInfo = normalizeWeeklyCover(row.cover || row.thumbnail || row.coverUrl || row.cover_url)
      const embedUrl = deriveBilibiliEmbedUrl(key)

      const requiredMinLikes = platform && Number.isFinite(minLikesByPlatform[platform]) ? minLikesByPlatform[platform] : 0
      const passesLikesThreshold = !enforceMinLikes || requiredMinLikes <= 0 || (likes !== null && likes >= requiredMinLikes)
      let passesPublishWindow = true
      if (!isOpenSourceRepoPlatform && captureMode !== 'favorite_sync' && publishWindowDays > 0 && publishedAt) {
        const refDateStr = shanghaiDate(Date.parse(capturedAt) || Date.now())
        const cutoffDateStr = new Date(Date.parse(refDateStr + 'T00:00:00Z') - publishWindowDays * 86400 * 1000).toISOString().slice(0, 10)
        if (publishedAt < cutoffDateStr) {
          passesPublishWindow = false
        }
      }
      const rowQualifiesThreshold = passesLikesThreshold && passesPublishWindow

      const repoSlug = openSourceRepoSlug({
        url,
        permanentSearchUrl,
        sourcePostId: key || row.sourcePostId,
        postId,
        platform,
      })
      const byKey = key ? knownByKey.get(key) : null
      const byUrl = knownByUrl.get(url) || (repoSlug ? knownByRepoSlug.get(repoSlug) : null) || null
      let existing = byKey || byUrl
      if (byKey && byUrl && byKey !== byUrl && !byKey.deletedAt && !byUrl.deletedAt) {
        const keyProtected = isProtectedOrManualCard(byKey)
        const urlProtected = isProtectedOrManualCard(byUrl)
        if (keyProtected && urlProtected) {
          // 两张卡均含立项关联或人工内容时绝不自动删除任一卡片，保留两条并各自补齐基础别名
          existing = byUrl
          if (key && !byUrl.sourcePostId) byUrl.sourcePostId = key
          mutatedExisting = true
        } else {
          // 严格保留已立项/人工选题卡片及其原始 ID；同等保护下优先保留库内既有旧卡片 ID，被合并的新增候选补记重复
          const chooseWinner = () => {
            if (urlProtected && !keyProtected) return byUrl
            if (keyProtected && !urlProtected) return byKey
            const urlIsNew = addedItemSourceIndex.has(byUrl)
            const keyIsNew = addedItemSourceIndex.has(byKey)
            if (!urlIsNew && keyIsNew) return byUrl
            if (!keyIsNew && urlIsNew) return byKey
            const urlIdx = data.items.indexOf(byUrl)
            const keyIdx = data.items.indexOf(byKey)
            if (urlIdx >= 0 && keyIdx >= 0 && urlIdx !== keyIdx) {
              return urlIdx > keyIdx ? byUrl : byKey
            }
            return byKey
          }
          const winner = chooseWinner()
          const donor = winner === byUrl ? byKey : byUrl
          const prevWinnerUrl = winner.url
          if (!winner.sourcePostId && (donor.sourcePostId || key)) winner.sourcePostId = donor.sourcePostId || key
          if (!winner.postId && donor.postId) winner.postId = donor.postId
          if (!winner.sourcePlatform && donor.sourcePlatform) winner.sourcePlatform = donor.sourcePlatform
          if (!winner.appDeeplink && donor.appDeeplink) winner.appDeeplink = donor.appDeeplink
          if (!winner.permanentSearchUrl && donor.permanentSearchUrl) winner.permanentSearchUrl = donor.permanentSearchUrl
          if (
            platform === 'tiktok' &&
            winner.url &&
            donor.url &&
            (!/\/@[\w.-]+\/video\//.test(winner.url)) &&
            /\/@[\w.-]+\/video\//.test(donor.url)
          ) {
            winner.url = donor.url
          }
          const mergedAliases = [...new Set([
            ...(winner.aliasUrls || []),
            ...(donor.aliasUrls || []),
            prevWinnerUrl,
            donor.url,
            donor.resolvedUrl,
            url,
          ].filter(u => u && u !== winner.url))].slice(0, 12)
          if (mergedAliases.length > 0) winner.aliasUrls = mergedAliases
          if (donor.sourceBookmarked && !winner.sourceBookmarked) winner.sourceBookmarked = true
          if (donor.sourceBookmarkType && !winner.sourceBookmarkType) winner.sourceBookmarkType = donor.sourceBookmarkType
          if (!winner.mediaType && donor.mediaType) winner.mediaType = donor.mediaType
          if ((winner.likes === null || winner.likes === undefined) && donor.likes != null) winner.likes = donor.likes
          if (!winner.likesLabel && donor.likesLabel) winner.likesLabel = donor.likesLabel
          if ((winner.sourceViews === null || winner.sourceViews === undefined) && donor.sourceViews != null) winner.sourceViews = donor.sourceViews
          if ((winner.sourceComments === null || winner.sourceComments === undefined) && donor.sourceComments != null) winner.sourceComments = donor.sourceComments
          if (!winner.publishedAt && donor.publishedAt) winner.publishedAt = donor.publishedAt
          if (!winner.sourceAuthor && donor.sourceAuthor) winner.sourceAuthor = donor.sourceAuthor
          if (!winner.description && donor.description) winner.description = donor.description
          if (!winner.longDescription && donor.longDescription) winner.longDescription = donor.longDescription
          if (!winner.whatItDoes && donor.whatItDoes) winner.whatItDoes = donor.whatItDoes
          if (!winner.whatItTeaches && donor.whatItTeaches) winner.whatItTeaches = donor.whatItTeaches
          if (!winner.whyItsGood && donor.whyItsGood) winner.whyItsGood = donor.whyItsGood
          if (!winner.spokenAndVisualNotes && donor.spokenAndVisualNotes) winner.spokenAndVisualNotes = donor.spokenAndVisualNotes
          if (!winner.analysisStatus && donor.analysisStatus) winner.analysisStatus = donor.analysisStatus
          if (!winner.analysisBasis && donor.analysisBasis) winner.analysisBasis = donor.analysisBasis
          if ((!Array.isArray(winner.toolsMentioned) || !winner.toolsMentioned.length) && Array.isArray(donor.toolsMentioned) && donor.toolsMentioned.length) {
            winner.toolsMentioned = [...donor.toolsMentioned]
          }
          if ((!Array.isArray(winner.hashtags) || !winner.hashtags.length) && Array.isArray(donor.hashtags) && donor.hashtags.length) {
            winner.hashtags = [...donor.hashtags]
          }
          if (!winner.sourceDescription && donor.sourceDescription) winner.sourceDescription = donor.sourceDescription
          if (!winner.angle && donor.angle) winner.angle = donor.angle
          if (!winner.meetingDecision && donor.meetingDecision) winner.meetingDecision = donor.meetingDecision
          if (!winner.meetingNote && donor.meetingNote) winner.meetingNote = donor.meetingNote
          if ((!winner.mediaKey || winner.mediaStatus !== 'ready') && donor.mediaKey) {
            winner.mediaKey = donor.mediaKey
            winner.mediaStatus = donor.mediaStatus || 'ready'
            if (donor.mediaSize !== undefined) winner.mediaSize = donor.mediaSize
            if (donor.mediaCachedAt) winner.mediaCachedAt = donor.mediaCachedAt
            if (donor.mediaProtected) winner.mediaProtected = true
            if (!winner.mediaUploadedBy && donor.mediaUploadedBy) winner.mediaUploadedBy = donor.mediaUploadedBy
          }
          if (!winner.hasThumb && (donor.hasThumb || donor.fallbackThumbOwnerId)) {
            const srcThumbId = donor.fallbackThumbOwnerId || donor.id
            winner.fallbackThumbOwnerId = srcThumbId
            pendingThumbCopies.push({ fromId: srcThumbId, toId: winner.id })
          }
          if (!winner.thumbnail && donor.thumbnail) {
            winner.thumbnail = donor.thumbnail
          }
          if (Array.isArray(donor.tags) && donor.tags.length > 0) {
            winner.tags = [...new Set([...(winner.tags || []), ...donor.tags])].slice(0, 12)
          }
          if (Array.isArray(donor.typeTags) && donor.typeTags.length > 0) {
            winner.typeTags = normalizeTopicTypeTags([...(winner.typeTags || []), ...donor.typeTags])
          }
          if (Array.isArray(donor.referenceTopicIds) && donor.referenceTopicIds.length > 0) {
            winner.referenceTopicIds = [...new Set([...(winner.referenceTopicIds || []), ...donor.referenceTopicIds].filter(id => id && id !== winner.id))].slice(0, 20)
          }
          if (Array.isArray(donor.recommendations) && donor.recommendations.length > 0) {
            const winRecs = Array.isArray(winner.recommendations) ? [...winner.recommendations] : []
            for (const dRec of donor.recommendations) {
              if (!dRec) continue
              if (!winRecs.some(r => r && (r.id === dRec.id || (r.sourceType === dRec.sourceType && r.text === dRec.text)))) {
                winRecs.push(dRec)
              }
            }
            winner.recommendations = winRecs
          }
          if (Array.isArray(donor.comments) && donor.comments.length > 0) {
            const winComments = Array.isArray(winner.comments) ? [...winner.comments] : []
            for (const dc of donor.comments) {
              if (dc && !winComments.some(c => c && c.id === dc.id)) winComments.push(dc)
            }
            winner.comments = winComments
          }
          const mergedKws = [...new Set([
            ...(winner.weeklyHotKeywords || []),
            winner.weeklyHotKeyword,
            ...(donor.weeklyHotKeywords || []),
            donor.weeklyHotKeyword,
          ].filter(Boolean))].slice(0, 12)
          if (mergedKws.length > 0) winner.weeklyHotKeywords = mergedKws
          for (const refOwner of data.items) {
            if (!refOwner || refOwner === donor || !Array.isArray(refOwner.referenceTopicIds)) continue
            if (refOwner.referenceTopicIds.includes(donor.id)) {
              refOwner.referenceTopicIds = [...new Set(
                refOwner.referenceTopicIds
                  .map(rid => (rid === donor.id ? winner.id : rid))
                  .filter(rid => rid && rid !== refOwner.id)
              )]
            }
          }
          const idxInData = data.items.indexOf(donor)
          if (idxInData >= 0) data.items.splice(idxInData, 1)
          const idxInAdded = addedItems.indexOf(donor)
          if (idxInAdded >= 0) {
            addedItems.splice(idxInAdded, 1)
            duplicates++
          }
          for (const pc of pendingBase64Covers) {
            if (pc.id === donor.id) pc.id = winner.id
          }
          for (const pu of pendingUrlCovers) {
            if (pu.id === donor.id) pu.id = winner.id
          }
          if (key) knownByKey.set(key, winner)
          if (repoSlug) knownByRepoSlug.set(repoSlug, winner)
          for (const [uKey, target] of knownByUrl.entries()) {
            if (target === donor) knownByUrl.set(uKey, winner)
          }
          for (const [sKey, target] of knownByRepoSlug.entries()) {
            if (target === donor) knownByRepoSlug.set(sKey, winner)
          }
          if (winner.url) knownByUrl.set(winner.url, winner)
          for (const au of (winner.aliasUrls || [])) knownByUrl.set(au, winner)
          mutatedExisting = true
          existing = winner
        }
      }
      const rowSlot = typeof row.slot === 'string' && (row.slot === 'default' || row.slot === 'xhs-backup') ? row.slot : ''
      if (existing) {
        duplicates++
        recordChannelIngest(platform, rowSlot, 'duplicates')
        acceptedRowsForAutoStats.push({ platform, keyword, passed: rowQualifiesThreshold })
        if (!existing.deletedAt) {
          if (existing.id) duplicateMatchedIds.push(existing.id)
          const nextRecentRunIds = [...new Set([runId, ...(Array.isArray(existing.recentWeeklyHotRunIds) ? existing.recentWeeklyHotRunIds : [])])].slice(0, 20)
          if (nextRecentRunIds.length !== (existing.recentWeeklyHotRunIds?.length || 0) || existing.recentWeeklyHotRunIds?.[0] !== runId) {
            existing.recentWeeklyHotRunIds = nextRecentRunIds
            mutatedExisting = true
          }
          const prevPrimaryUrl = existing.url
          if (key) {
            if (!existing.sourcePostId) {
              existing.sourcePostId = key
              mutatedExisting = true
            }
            knownByKey.set(key, existing)
          }
          if (key.startsWith('xiaohongshu:') && !hasValidXsecToken(existing.resolvedUrl || existing.url) && hasValidXsecToken(url)) {
            const parsedUrl = new URL(url)
            existing.resolvedUrl = redNoteUrl(key.split(':')[1], parsedUrl.searchParams.get('xsec_token'), parsedUrl.searchParams.get('xsec_source') || '')
            knownByUrl.set(existing.resolvedUrl, existing)
            mutatedExisting = true
          }
          if (
            platform === 'tiktok' &&
            existing.url &&
            (!/\/@[\w.-]+\/video\//.test(existing.url)) &&
            /\/@[\w.-]+\/video\//.test(url)
          ) {
            existing.url = url
            mutatedExisting = true
          }
          const nextAliases = [...new Set([
            ...(existing.aliasUrls || []),
            prevPrimaryUrl,
            url,
          ].filter(u => u && u !== existing.url))].slice(0, 12)
          if (nextAliases.length !== (existing.aliasUrls?.length || 0)) {
            existing.aliasUrls = nextAliases
            mutatedExisting = true
          }
          for (const au of nextAliases) knownByUrl.set(au, existing)
          if (existing.url) knownByUrl.set(existing.url, existing)
          if (repoSlug) {
            knownByRepoSlug.set(repoSlug, existing)
            if (!existing.permanentSearchUrl && /^https?:\/\/(?:www\.)?hellogithub\.com\//i.test(existing.url || '') && /^https?:\/\/(?:www\.)?github\.com\//i.test(url)) {
              existing.permanentSearchUrl = url
              mutatedExisting = true
            }
          }
          if (mediaType && !existing.mediaType) {
            existing.mediaType = mediaType
            if (mediaType === 'repo' && existing.mediaStatus === 'pending') existing.mediaStatus = 'none'
            mutatedExisting = true
          }
          if (
            title &&
            existing.category !== '选题' &&
            !existing.manuallyEditedBy &&
            !existing.manuallyEditedAt &&
            (!existing.title || isPlaceholderShareTitle(existing.title))
          ) {
            existing.title = title
            mutatedExisting = true
          } else if (
            title &&
            hasMeaningfulChineseTitle(title) &&
            !existing.manuallyEditedBy &&
            !existing.manuallyEditedAt &&
            existing.category !== '选题' &&
            !hasMeaningfulChineseTitle(existing.title)
          ) {
            if (existing.title && !existing.sourceDescription) {
              existing.sourceDescription = cleanScrapedTitleNoise(existing.title)
            }
            existing.title = title
            mutatedExisting = true
          }
          if (
            aiTitle &&
            hasMeaningfulChineseTitle(aiTitle) &&
            !existing.aiTitle &&
            existing.category !== '选题' &&
            !existing.manuallyEditedBy &&
            !existing.manuallyEditedAt
          ) {
            existing.aiTitle = aiTitle
            mutatedExisting = true
          }
          if (author && !existing.sourceAuthor) {
            existing.sourceAuthor = author
            mutatedExisting = true
          }
          const existingManuallyEdited = Boolean(existing.manuallyEditedBy) || Boolean(existing.manuallyEditedAt)
          let likesIncreased = false
          if (likes !== null && (existing.likes === null || existing.likes === undefined || (existing.category !== '选题' && !existingManuallyEdited && likes > existing.likes))) {
            likesIncreased = existing.likes != null && likes > existing.likes
            existing.likes = likes
            mutatedExisting = true
          }
          if (likesLabel) {
            if (!existing.likesLabel || (existing.category !== '选题' && !existingManuallyEdited && (likesIncreased || existing.likesLabel !== likesLabel))) {
              existing.likesLabel = likesLabel
              mutatedExisting = true
            }
          } else if (likesIncreased && existing.likesLabel) {
            delete existing.likesLabel
            mutatedExisting = true
          }
          if (sourceViews !== null && (existing.sourceViews === null || existing.sourceViews === undefined || (existing.category !== '选题' && !existingManuallyEdited && sourceViews > existing.sourceViews))) {
            existing.sourceViews = sourceViews
            mutatedExisting = true
          }
          if (sourceComments !== null && (existing.sourceComments === null || existing.sourceComments === undefined || (existing.category !== '选题' && !existingManuallyEdited && sourceComments > existing.sourceComments))) {
            existing.sourceComments = sourceComments
            mutatedExisting = true
          }
          if (publishedAt && !existing.publishedAt) {
            existing.publishedAt = publishedAt
            mutatedExisting = true
          }
          if (publishedLabel && !existing.publishedAt && !existing.publishedLabel) {
            existing.publishedLabel = publishedLabel
            mutatedExisting = true
          }
          if (embedUrl && !existing.embedUrl) {
            existing.embedUrl = embedUrl
            mutatedExisting = true
          }
          if (postId && !existing.postId) {
            existing.postId = postId
            mutatedExisting = true
          }
          if (appDeeplink && !existing.appDeeplink) {
            existing.appDeeplink = appDeeplink
            mutatedExisting = true
          }
          if (permanentSearchUrl && !existing.permanentSearchUrl) {
            existing.permanentSearchUrl = permanentSearchUrl
            mutatedExisting = true
          }
          if (sourceDescription && !existing.sourceDescription && existing.category !== '选题') {
            existing.sourceDescription = sourceDescription
            mutatedExisting = true
          }
          if (existing.category !== '选题') {
            const hadExistingLong = Boolean(String(existing.longDescription || '').trim())
            const hasExplicitExistingManualTags = existingManuallyEdited && Array.isArray(existing.typeTags)
            const canUpgradeExistingSeededTags = Boolean(existing.favoriteTheme && !hadExistingLong && !existingManuallyEdited)
            if (typeTags.length > 0 && !hasExplicitExistingManualTags && (!Array.isArray(existing.typeTags) || existing.typeTags.length === 0 || canUpgradeExistingSeededTags)) {
              existing.typeTags = typeTags
              mutatedExisting = true
            }
            if (longDescription && !existing.longDescription) {
              existing.longDescription = longDescription
              mutatedExisting = true
            }
            if (whatItDoes && !existing.whatItDoes) {
              existing.whatItDoes = whatItDoes
              mutatedExisting = true
            }
            if (whatItTeaches && !existing.whatItTeaches) {
              existing.whatItTeaches = whatItTeaches
              mutatedExisting = true
            }
            if (whyItsGood && !existing.whyItsGood) {
              existing.whyItsGood = whyItsGood
              mutatedExisting = true
            }
            if (spokenAndVisualNotes && !existing.spokenAndVisualNotes) {
              existing.spokenAndVisualNotes = spokenAndVisualNotes
              mutatedExisting = true
            }
            if (toolsMentioned.length > 0 && (!Array.isArray(existing.toolsMentioned) || existing.toolsMentioned.length === 0)) {
              existing.toolsMentioned = toolsMentioned
              mutatedExisting = true
            }
            if (hashtags.length > 0 && (!Array.isArray(existing.hashtags) || existing.hashtags.length === 0)) {
              existing.hashtags = hashtags
              mutatedExisting = true
            }
            if (analysisStatus && (!existing.analysisStatus || existing.analysisStatus === 'pending')) {
              existing.analysisStatus = analysisStatus
              mutatedExisting = true
            }
            if (analysisBasis && !existing.analysisBasis) {
              existing.analysisBasis = analysisBasis
              mutatedExisting = true
            }
          }
          if (duration !== null && !existing.duration) {
            existing.duration = duration
            mutatedExisting = true
          }
          if (bookmarkedOnSource && !existing.sourceBookmarked) {
            existing.sourceBookmarked = true
            const autoRec = (existing.recommendations || []).find(r => r && r.sourceType === 'weekly-hot')
            if (autoRec && typeof autoRec.text === 'string' && !autoRec.text.includes('已同步原站收藏')) {
              autoRec.text = autoRec.text.replace(/(海外(?:低频刷流|每周高赞)收录)/, '$1（已同步原站收藏）')
            }
            mutatedExisting = true
          }
          if (sourceBookmarkType && !existing.sourceBookmarkType) {
            existing.sourceBookmarkType = sourceBookmarkType
            mutatedExisting = true
          }
          if (captureMode && !existing.captureMode) {
            existing.captureMode = captureMode
            mutatedExisting = true
          }
          const existingPostKey = existing.sourcePostId || key || canonicalPostKey(existing) || ''
          if (existingPostKey) postKeyByTopicId.set(existing.id, existingPostKey)
          // 若历史卡片尚未真正持久化出可读的本地/桶内封面，允许用新传入的内嵌或外链封面刷新重试（写盘成功后再标 hasThumb 与 done）
          const hasReadableExistingThumb = cloud
            ? Boolean(existing.hasThumb)
            : (Boolean(existing.hasThumb) && await hasPersistedTopicThumb(existing.id))
          if (hasReadableExistingThumb && coverInfo.bytes) {
            confirmedExistingCoverIds.add(existing.id)
          }
          if (!hasReadableExistingThumb) {
            if (existing.hasThumb && !cloud) {
              existing.hasThumb = false
              delete existing.thumbKey
              mutatedExisting = true
            }
            if (coverInfo.bytes) {
              if (cloud) {
                existing.thumbnail = coverInfo.dataUrl
                existing.hasThumb = true
                delete existing.fallbackThumbOwnerId
                if (isTosEnabled()) existing.thumbKey = topicThumbObjectKey(existing.id)
                confirmedExistingCoverIds.add(existing.id)
                const hasCoreExisting = Boolean(existing.title && existing.sourceAuthor && (existing.likes != null || existing.publishedAt || existing.publishedLabel))
                if (hasCoreExisting && existing.parseStatus === 'partial') existing.parseStatus = 'done'
                mutatedExisting = true
              } else {
                pendingBase64Covers.push({ id: existing.id, bytes: coverInfo.bytes, postKey: existingPostKey })
              }
            } else if (coverInfo.coverUrl) {
              existing.thumbnail = coverInfo.coverUrl
              pendingUrlCovers.push({ id: existing.id, coverUrl: coverInfo.coverUrl })
              mutatedExisting = true
            }
          }
          if (keyword && existing.topicSource === 'weekly_hot') {
            const mergedKw = [...new Set([...(existing.weeklyHotKeywords || []), existing.weeklyHotKeyword, keyword].filter(Boolean))]
            if (mergedKw.length !== (existing.weeklyHotKeywords?.length || 0)) {
              existing.weeklyHotKeywords = mergedKw.slice(0, 12)
              if (!existing.weeklyHotKeyword) existing.weeklyHotKeyword = keyword
              mutatedExisting = true
            }
          }
        }
        continue
      }

      if (addedItems.length >= maxItemsPerRun || !rowQualifiesThreshold) {
        skipped++
        acceptedRowsForAutoStats.push({ platform, keyword, passed: false })
        continue
      }

      acceptedRowsForAutoStats.push({ platform, keyword, passed: true })
      const id = randomUUID()
      let shouldAutoParse = false
      try {
        shouldAutoParse = videoPlatformHost.test(new URL(url).hostname)
      } catch {}
      const hasPersistedCoverNow = Boolean(cloud && coverInfo.bytes)
      const hasAnyCover = Boolean(coverInfo.bytes || coverInfo.coverUrl)
      const hasCoreFields = Boolean(title && author && (likes !== null || publishedAt || publishedLabel))

      const isFeedMode = captureMode === 'feed_scroll' || captureMode === 'overseas_feed'
      const rawMatchedDeals = Array.isArray(row.matchedDeals) ? row.matchedDeals : []
      const matchedDeals = rawMatchedDeals
        .filter(d => d && typeof d === 'object' && (d.client || d.dealId))
        .slice(0, 5)
        .map(d => ({
          dealId: cleanText(d.dealId || '', 80),
          client: cleanText(d.client || '', 80),
          angle: cleanText(d.angle || '', 180),
        }))
      const parseOptionalScore = v => {
        const n = Number(v)
        return Number.isInteger(n) && n >= 1 && n <= 5 ? n : null
      }
      const aiMatchScore = parseOptionalScore(row.aiMatchScore)
      const aiTutorialScore = parseOptionalScore(row.aiTutorialScore)
      const aiViralScore = parseOptionalScore(row.aiViralScore)
      const aiCurationSlot = ['deal_match', 'hot', 'dark_horse'].includes(row.aiCurationSlot) ? row.aiCurationSlot : ''
      const aiCurationReason = cleanText(row.aiCurationReason || '', 240)
      const dealSuffix = matchedDeals.length > 0
        ? ` · 适配商单：${matchedDeals.map(d => d.client || d.dealId).filter(Boolean).join(' / ')}`
        : ''
      const slotSuffix = aiCurationSlot === 'dark_horse'
        ? ' · 黑马推荐'
        : aiCurationSlot === 'hot'
          ? ' · 高热精选'
          : ''
      const isFavoriteSyncMode = captureMode === 'favorite_sync'
      const derivedFavTheme = isFavoriteSyncMode
        ? (typeTags[0] || favoriteTheme(`${title} ${sourceDescription}`) || '其他灵感')
        : ''
      const recBadge = (platform === 'github'
        ? `GitHub 每周星标榜自动收录${likesLabel ? ` · ${likesLabel}` : ''}`
        : platform === 'hellogithub'
          ? `HelloGitHub 相关精选自动收录${likesLabel ? ` · ${likesLabel}` : ''}`
          : platform === 'youtube'
            ? (isFavoriteSyncMode
              ? `YouTube 点赞/收藏自动收录${derivedFavTheme ? ` · ${derivedFavTheme}` : ''}`
              : isFeedMode
                ? `YouTube 首页刷流收录${bookmarkedOnSource ? '（已加入稍后观看）' : ''}`
                : `${captureMode === 'target_watch' ? 'YouTube 频道追更收录' : 'YouTube 每周高赞收录'}${keyword ? ` · 「${keyword}」` : ''}`)
            : isOverseasPlatform
              ? `${isFeedMode ? '海外低频刷流收录' : '海外每周高赞收录'}${bookmarkedOnSource ? '（已同步原站收藏）' : ''}${keyword ? ` · 「${keyword}」` : ''}`
              : (keyword ? `每周高赞自动收录 · 命中关键词「${keyword}」` : '每周高赞自动收录')) + slotSuffix + dealSuffix

      const item = {
        id,
        url,
        ...(key ? { sourcePostId: key } : {}),
        ...(postId ? { postId } : {}),
        ...(appDeeplink ? { appDeeplink } : {}),
        ...(permanentSearchUrl ? { permanentSearchUrl } : {}),
        category: '参考',
        topicSource: isFavoriteSyncMode ? 'favorite_sync' : 'weekly_hot',
        ...(resolvedSourceChannel ? { sourceChannel: resolvedSourceChannel } : {}),
        ...(derivedFavTheme ? { favoriteTheme: derivedFavTheme } : {}),
        ...(mediaType ? { mediaType } : {}),
        ...(isOverseasPlatform ? { isOverseasHot: true } : {}),
        ...(captureMode ? { captureMode } : {}),
        ...(bookmarkedOnSource ? { sourceBookmarked: true } : {}),
        ...(sourceBookmarkType ? { sourceBookmarkType } : {}),
        ...(platform ? { sourcePlatform: platform } : {}),
        ...(title ? { title } : {}),
        ...(aiTitle && hasMeaningfulChineseTitle(aiTitle) ? { aiTitle } : {}),
        ...(author ? { sourceAuthor: author } : {}),
        ...(sourceDescription ? { sourceDescription } : {}),
        ...(typeTags.length > 0 ? { typeTags } : {}),
        ...(longDescription ? { longDescription } : {}),
        ...(whatItDoes ? { whatItDoes } : {}),
        ...(whatItTeaches ? { whatItTeaches } : {}),
        ...(whyItsGood ? { whyItsGood } : {}),
        ...(spokenAndVisualNotes ? { spokenAndVisualNotes } : {}),
        ...(toolsMentioned.length > 0 ? { toolsMentioned } : {}),
        ...(hashtags.length > 0 ? { hashtags } : {}),
        ...(duration !== null ? { duration } : {}),
        ...(sourceViews !== null ? { sourceViews } : {}),
        ...(sourceComments !== null ? { sourceComments } : {}),
        ...(analysisStatus ? { analysisStatus } : {}),
        ...(analysisBasis ? { analysisBasis } : {}),
        ...(aiMatchScore !== null ? { aiMatchScore } : {}),
        ...(aiTutorialScore !== null ? { aiTutorialScore } : {}),
        ...(aiViralScore !== null ? { aiViralScore } : {}),
        ...(aiCurationSlot ? { aiCurationSlot } : {}),
        ...(aiCurationReason ? { aiCurationReason } : {}),
        ...(matchedDeals.length > 0 ? { matchedDeals } : {}),
        ...(likes !== null ? { likes } : {}),
        ...(likesLabel ? { likesLabel } : {}),
        ...(publishedAt ? { publishedAt } : {}),
        ...(publishedLabel ? { publishedLabel } : {}),
        ...(keyword ? { weeklyHotKeyword: keyword, weeklyHotKeywords: [keyword] } : {}),
        capturedAt,
        weeklyHotRunId: runId,
        ...(filterVerifyAttempts !== null ? { filterVerifyAttempts } : {}),
        ...(embedUrl ? { embedUrl } : {}),
        parseStatus: hasCoreFields && hasPersistedCoverNow ? 'done' : 'partial',
        mediaStatus: mediaType === 'repo' ? 'none' : (embedUrl ? 'link_only' : 'pending'),
        owner: { id: 'weekly-hot', name: 'AI' },
        collectedOn,
        weekStart,
        weekEnd,
        month: collectedOn.slice(0, 7),
        createdAt: now,
        recommendations: [{
          id: randomUUID(),
          accountId: 'weekly-hot',
          username: 'automation',
          author: 'AI',
          sourceType: 'weekly-hot',
          text: recBadge,
          createdAt: now,
        }],
        favorites: [],
        comments: [],
      }

      if (key) postKeyByTopicId.set(id, key)
      if (coverInfo.bytes) {
        if (cloud) {
          item.thumbnail = coverInfo.dataUrl
          item.hasThumb = true
          if (isTosEnabled()) item.thumbKey = topicThumbObjectKey(id)
          confirmedExistingCoverIds.add(id)
        } else {
          pendingBase64Covers.push({ id, bytes: coverInfo.bytes, postKey: key || '' })
        }
      } else if (coverInfo.coverUrl) {
        item.thumbnail = coverInfo.coverUrl
        pendingUrlCovers.push({ id, coverUrl: coverInfo.coverUrl })
      }

      if (shouldAutoParse && (!hasCoreFields || !hasAnyCover)) {
        pendingEnrichIds.push(id)
      }
      if (!isOpenSourceRepoPlatform && mediaType !== 'image' && mediaType !== 'repo') {
        addedVideoIds.push(id)
      }

      if (key) knownByKey.set(key, item)
      if (repoSlug) knownByRepoSlug.set(repoSlug, item)
      knownByUrl.set(url, item)
      if (permanentSearchUrl && /^https?:\/\/(?:www\.)?github\.com\//i.test(permanentSearchUrl)) {
        knownByUrl.set(permanentSearchUrl, item)
      }
      addedItemSourceIndex.set(item, rowIdx)
      addedItems.push(item)
      recordChannelIngest(platform, rowSlot, 'added')
    }

    const topicsChanged = addedItems.length > 0 || mutatedExisting
    if (topicsChanged) {
      if (addedItems.length > 0) data.items = [...addedItems, ...data.items]
      data.revision++
    }

    const derivedTrigger = input?.triggerSource === 'manual'
      ? 'manual'
      : input?.triggerSource === 'schedule'
        ? 'schedule'
        : (runId.startsWith('sched-') ? 'schedule' : (input?.source === 'macmini_worker' ? 'manual' : 'schedule'))
    let platformResults = Array.isArray(input?.platformResults) && input.platformResults.length > 0
      ? input.platformResults
      : null
    const hasCallerPlatformLogs = Boolean(
      platformResults ||
      (Array.isArray(input?.platformLogs) && input.platformLogs.length > 0)
    )
    if (!platformResults && Array.isArray(input?.platformLogs) && input.platformLogs.length > 0) {
      platformResults = input.platformLogs.map(logRow => ({
        platform: logRow?.platform,
        ...(logRow?.slot ? { slot: logRow.slot } : {}),
        keyword: logRow?.keyword,
        status: logRow?.status || 'ok',
        found: logRow?.found ?? logRow?.kept ?? 0,
        aboveThreshold: logRow?.aboveThreshold ?? logRow?.kept ?? 0,
        filterVerifyAttempts: logRow?.filterVerifyAttempts ?? 1,
        ...(logRow?.error ? { error: logRow.error } : {}),
      }))
    }
    if (!platformResults && rows.length > 0) {
      const grouped = new Map()
      for (const stRow of acceptedRowsForAutoStats) {
        const p = stRow.platform || 'unknown'
        const kw = stRow.keyword || ''
        const gKey = `${p}::${kw}`
        const cur = grouped.get(gKey) || { platform: p, keyword: kw, status: 'ok', found: 0, aboveThreshold: 0, filterVerifyAttempts: 1 }
        cur.found += 1
        if (stRow.passed) cur.aboveThreshold += 1
        grouped.set(gKey, cur)
      }
      platformResults = [...grouped.values()]
    }
    const channelIngestByPlat = Object.fromEntries(channelIngestStats.entries())
    if (Array.isArray(platformResults) && platformResults.length > 0 && channelIngestStats.size > 0) {
      const clonedResults = platformResults.map(pr => (pr && typeof pr === 'object' ? { ...pr } : pr))
      for (const [statKey, ch] of channelIngestStats.entries()) {
        const [pKey, slotKey = ''] = statKey.split('::')
        const normP = normalizePlatformKey(pKey) || pKey || 'unknown'
        let bestIdx = -1
        if (slotKey) {
          bestIdx = clonedResults.findIndex(pr => pr && (normalizePlatformKey(pr.platform) || pr.platform) === normP && pr.slot === slotKey && (pr.status || 'ok') === 'ok' && !pr.error)
          if (bestIdx < 0) bestIdx = clonedResults.findIndex(pr => pr && (normalizePlatformKey(pr.platform) || pr.platform) === normP && pr.slot === slotKey)
        }
        if (bestIdx < 0) {
          bestIdx = clonedResults.findIndex(pr =>
            pr &&
            (normalizePlatformKey(pr.platform) || pr.platform) === normP &&
            (pr.status || 'ok') === 'ok' &&
            !pr.error &&
            ((Number(pr.aboveThreshold) || 0) > 0 || (Number(pr.found) || 0) > 0)
          )
        }
        if (bestIdx < 0) {
          bestIdx = clonedResults.findIndex(pr =>
            pr &&
            (normalizePlatformKey(pr.platform) || pr.platform) === normP &&
            (pr.status || 'ok') === 'ok' &&
            !pr.error
          )
        }
        if (bestIdx < 0) {
          bestIdx = clonedResults.findIndex(pr => pr && (normalizePlatformKey(pr.platform) || pr.platform) === normP)
        }
        if (bestIdx >= 0) {
          const targetRow = clonedResults[bestIdx]
          targetRow.added = (Number(targetRow.added) || 0) + (ch.added || 0)
          targetRow.duplicates = (Number(targetRow.duplicates) || 0) + (ch.duplicates || 0)
        }
      }
      platformResults = clonedResults
    }
    const addedTopicIds = addedItems.map(it => it.id).filter(Boolean)
    const addedIdSet = new Set(addedTopicIds)
    const duplicateTopicIds = [...new Set(duplicateMatchedIds.filter(id => id && !addedIdSet.has(id)))]
    const normalizedRunInput = {
      ...input,
      runId,
      attemptId: cleanAttemptId,
      batchId: effectiveBatchId,
      batchDigest,
      hasCallerPlatformLogs,
      triggerSource: derivedTrigger,
      ...(platformResults ? { platformResults } : {}),
    }
    const counts = {
      added: addedItems.length,
      duplicates,
      skipped,
      ...(addedTopicIds.length > 0 ? { addedTopicIds } : {}),
      ...(duplicateTopicIds.length > 0 ? { duplicateTopicIds } : {}),
      ...(channelIngestStats.size > 0 ? { channelIngestByPlat } : {}),
    }
    const addedIndices = addedItems.map(it => addedItemSourceIndex.get(it)).filter(Number.isInteger)
    const addedKeys = addedItems.map(it => it.sourcePostId || it.url || it.id).filter(Boolean)
    const runRecord = await commitJobRunAtomic(
      normalizedRunInput,
      counts,
      async ({ monitorPath, monitorData, monitorEtag }) => {
        if (topicsChanged) {
          await writeJsonBatch([
            { path, data, etag },
            { path: monitorPath, data: monitorData, etag: monitorEtag },
          ])
        } else {
          await writeJson(monitorPath, monitorData, monitorEtag)
        }
      },
    )
    return { duplicateBatch: false, ...counts, addedIndices, addedKeys, runRecord }
  })

  const wantAddedKeys = Boolean(input?.includeAddedKeys)
  const wantCoverReceipts = Boolean(input?.includeCoverReceipts || input?.includeAddedKeys)
  if (txResult.duplicateBatch) {
    return {
      ok: true,
      runId,
      duplicateBatch: true,
      added: 0,
      duplicates: 0,
      skipped: 0,
      ...(wantAddedKeys ? { addedIndices: [], addedKeys: [] } : {}),
      ...(wantCoverReceipts ? { savedCoverIds: [], savedCoverPostIds: [], failedCoverIds: [], failedCoverPostIds: [] } : {}),
      hasError: Boolean(txResult.runRecord?.hasError),
    }
  }

  const counts = { added: txResult.added, duplicates: txResult.duplicates, skipped: txResult.skipped }
  const runRecord = txResult.runRecord
  const finalSavedCoverIds = new Set(confirmedExistingCoverIds)
  const attemptedBase64CoverIds = new Set(pendingBase64Covers.map(c => c.id))

  if (!cloud && (pendingBase64Covers.length > 0 || pendingThumbCopies.length > 0)) {
    const savedCoverMetaById = new Map()
    await Promise.all([
      ...pendingBase64Covers.map(async ({ id, bytes, postKey: pk }) => {
        if (pk) postKeyByTopicId.set(id, pk)
        try {
          await saveFavoriteCover(id, bytes)
          if (await hasPersistedTopicThumb(id)) {
            const meta = await buildSavedThumbPreviewMeta(id, bytes)
            savedCoverMetaById.set(id, meta)
          }
        } catch {}
      }),
      ...pendingThumbCopies.map(async ({ fromId, toId }) => {
        try {
          if (await hasPersistedTopicThumb(toId)) {
            const meta = await buildSavedThumbPreviewMeta(toId)
            savedCoverMetaById.set(toId, meta)
            return
          }
          if (await copyPersistedTopicThumb(fromId, toId)) {
            const meta = await buildSavedThumbPreviewMeta(toId)
            savedCoverMetaById.set(toId, meta)
          }
        } catch {}
      }),
    ])
    if (savedCoverMetaById.size > 0) {
      for (const sid of savedCoverMetaById.keys()) finalSavedCoverIds.add(sid)
      await runWrite(async () => {
        const latest = await readJson(path, empty, true)
        let changed = false
        for (const [id, meta] of savedCoverMetaById.entries()) {
          const target = latest.data.items.find(row => row.id === id)
          if (target) {
            if (!target.hasThumb) {
              target.hasThumb = true
              if (isTosEnabled()) target.thumbKey = topicThumbObjectKey(id)
              target.thumbUpdatedAt = Date.now()
              changed = true
            }
            if (meta?.thumbPreview && target.thumbPreview !== meta.thumbPreview) {
              target.thumbPreview = meta.thumbPreview
              delete target.thumbPreviewUnrecoverable
              changed = true
            }
            if (meta?.thumbAspect && target.thumbAspect !== meta.thumbAspect) {
              target.thumbAspect = meta.thumbAspect
              changed = true
            }
            if (target.fallbackThumbOwnerId) {
              delete target.fallbackThumbOwnerId
              changed = true
            }
            if (typeof target.thumbnail === 'string' && !target.thumbnail.startsWith('data:')) {
              delete target.thumbnail
              changed = true
            }
            const hasCoreNow = Boolean(target.title && target.sourceAuthor && (target.likes != null || target.publishedAt || target.publishedLabel))
            if (hasCoreNow && target.parseStatus === 'partial') {
              target.parseStatus = 'done'
              changed = true
            }
          }
        }
        if (changed) {
          latest.data.revision++
          await writeJson(path, latest.data, latest.etag)
        }
      })
    }
  }

  const allowAsyncCoverFetch =
    process.env.VF_DISABLE_ASYNC_ENRICH !== '1' ||
    process.env.VF_ALLOW_TEST_COVER_FETCH === '1' ||
    hasCustomCoverFetcher()

  if (!cloud && ((allowAsyncCoverFetch && pendingUrlCovers.length > 0) || (process.env.VF_DISABLE_ASYNC_ENRICH !== '1' && (pendingEnrichIds.length > 0 || isTosEnabled() || process.env.WORKBENCH_AUTO_CACHE_FAVORITES === '1')))) {
    void (async () => {
      const downloadedMetaById = new Map()
      if (allowAsyncCoverFetch) {
        for (let i = 0; i < pendingUrlCovers.length; i += 4) {
          await Promise.all(pendingUrlCovers.slice(i, i + 4).map(async ({ id, coverUrl }) => {
            const ok = await captureTopicThumbnail(id, { thumbnail: coverUrl, videoUrl: '' }).catch(() => false)
            if (ok && await hasPersistedTopicThumb(id)) {
              downloadedMetaById.set(id, await buildSavedThumbPreviewMeta(id))
            }
          }))
        }
      }
      if (downloadedMetaById.size > 0) {
        await runWrite(async () => {
          const latest = await readJson(path, empty, true)
          let changed = false
          for (const [id, meta] of downloadedMetaById.entries()) {
            const target = latest.data.items.find(row => row.id === id)
            if (target) {
              if (!target.hasThumb) {
                target.hasThumb = true
                if (isTosEnabled()) target.thumbKey = topicThumbObjectKey(id)
                target.thumbUpdatedAt = Date.now()
                changed = true
              }
              if (meta?.thumbPreview && target.thumbPreview !== meta.thumbPreview) {
                target.thumbPreview = meta.thumbPreview
                delete target.thumbPreviewUnrecoverable
                changed = true
              }
              if (meta?.thumbAspect && target.thumbAspect !== meta.thumbAspect) {
                target.thumbAspect = meta.thumbAspect
                changed = true
              }
              if (typeof target.thumbnail === 'string' && !target.thumbnail.startsWith('data:')) {
                delete target.thumbnail
                changed = true
              }
              const hasCoreNow = Boolean(target.title && target.sourceAuthor && (target.likes != null || target.publishedAt || target.publishedLabel))
              if (hasCoreNow && target.parseStatus === 'partial') {
                target.parseStatus = 'done'
                changed = true
              }
            }
          }
          if (changed) {
            latest.data.revision++
            await writeJson(path, latest.data, latest.etag)
          }
        }).catch(() => {})
      }
      if (process.env.VF_DISABLE_ASYNC_ENRICH !== '1') {
        for (const id of pendingEnrichIds.slice(0, 20)) {
          await enrichTopic({ id, preserveVerified: true }).catch(() => {})
        }
        if (isTosEnabled() || process.env.WORKBENCH_AUTO_CACHE_FAVORITES === '1') {
          for (const id of addedVideoIds) {
            void enqueueTopicVideoCache(id)
          }
        }
      }
    })().catch(() => {})
  }

  const savedCoverIdsList = [...finalSavedCoverIds]
  const savedCoverPostIdsList = [...new Set(savedCoverIdsList.map(id => postKeyByTopicId.get(id)).filter(Boolean))]
  const failedCoverIdsList = [...attemptedBase64CoverIds].filter(id => !finalSavedCoverIds.has(id))
  const failedCoverPostIdsList = [...new Set(failedCoverIdsList.map(id => postKeyByTopicId.get(id)).filter(Boolean))]

  return {
    ok: true,
    runId: runRecord.runId,
    added: counts.added,
    duplicates: counts.duplicates,
    skipped: counts.skipped,
    ...(wantAddedKeys ? { addedIndices: txResult.addedIndices || [], addedKeys: txResult.addedKeys || [] } : {}),
    ...(wantCoverReceipts
      ? {
          savedCoverIds: savedCoverIdsList,
          savedCoverPostIds: savedCoverPostIdsList,
          failedCoverIds: failedCoverIdsList,
          failedCoverPostIds: failedCoverPostIdsList,
        }
      : {}),
    hasError: runRecord.hasError,
  }
}

async function collectFavorites(rows, actor, options = {}) {
  const added = []
  const result = await runWrite(async () => {
    const { data, etag } = await readJson(path, empty, true)
    const known = new Map()
    for (const item of data.items) {
      if (!item) continue
      const key = favoriteKey(item) || canonicalPostKey(item)
      if (!key) continue
      if (!known.has(key) || (known.get(key)?.deletedAt && !item.deletedAt)) {
        known.set(key, item)
      }
    }
    const excluded = new Set(
      (data.excluded || [])
        .map(item => favoriteKey(item) || canonicalPostKey(item))
        .filter(Boolean)
    )
    const now = new Date().toISOString()
    const collectedOn = shanghaiDate(now)
    const weekStart = topicWeekStart(collectedOn)
    let duplicates = 0, repaired = 0, repairRows = 0
    for (const row of rows) {
      if (row?.repair) {
        repairRows++
        const item = known.get(row.sourcePostId)
        if (item && !item.deletedAt && /^xiaohongshu:[a-f0-9]{24}$/.test(row.sourcePostId)) {
          const id = row.sourcePostId.split(':')[1]
          const link = redNoteUrl(id, row.noteToken)
          if (hasValidXsecToken(link) && !hasValidXsecToken(item.resolvedUrl || item.url)) {
            item.resolvedUrl = link
            repaired++
          }
        }
        continue
      }
      const screened = screenFavorite(row, collectedOn, options)
      const { theme, mediaType, likes: screenedLikes } = screened
      if (!theme || excluded.has(row.sourcePostId)) continue
      const { sourcePostId } = row
      if (known.has(sourcePostId)) { duplicates++; continue }
      const [platform, id] = sourcePostId.split(':')
      const dy = platform === 'douyin'
      const yt = platform === 'youtube'
      const url = yt
        ? (row.isShorts ? 'https://www.youtube.com/shorts/' + id : 'https://www.youtube.com/watch?v=' + id)
        : dy
          ? 'https://www.douyin.com/video/' + id
          : redNoteUrl(id, row.noteToken)
      const desc = cleanText(row.description, 1000)
      const inlineCover = normalizeWeeklyCover(row.coverDataUrl || '')
      const item = {
        id: randomUUID(), url, sourcePostId, category: '参考', title: cleanText(row.title, 300),
        sourcePlatform: platform,
        sourceChannel: yt ? 'youtube_favorites' : 'favorite_sync',
        captureMode: 'favorite_sync',
        ...(yt ? { embedUrl: `https://www.youtube.com/embed/${id}?autoplay=1&rel=0`, isOverseasHot: true } : {}),
        sourceAuthor: cleanText(row.author, 100),
        ...(desc ? { sourceDescription: desc } : {}),
        ...(mediaType === 'image' ? { mediaType: 'image' } : {}),
        ...(Number.isFinite(screenedLikes) && screenedLikes >= 0 ? { likes: screenedLikes } : {}),
        ...(Number.isFinite(Number(row.views)) && Number(row.views) > 0 ? { sourceViews: Math.floor(Number(row.views)) } : {}),
        typeTags: [theme],
        publishedAt: row.publishedAt, favoriteTheme: theme,
        owner: { id: actor.id, name: actor.name }, collectedOn, weekStart, weekEnd: topicWeekEnd(weekStart),
        month: collectedOn.slice(0, 7), createdAt: now,
        parseStatus: Number.isFinite(screenedLikes) ? 'done' : 'partial',
        mediaStatus: mediaType === 'image' ? 'none' : 'pending',
        recommendations: [{
          id: randomUUID(), accountId: actor.id, username: actor.username, author: actor.name,
          sourceType: 'browser-favorite',
          text: yt
            ? `YouTube 点赞/收藏自动收录 · ${theme}`
            : `收藏夹自动收录${mediaType === 'image' ? '（图文）' : ''} · ${theme}`,
          createdAt: now,
        }],
        favorites: [], comments: [],
      }
      if (inlineCover.dataUrl) {
        item.thumbnail = inlineCover.dataUrl
      } else {
        const cover = favoriteCoverURL(row.cover)
        if (cover) item.thumbnail = cover
      }
      known.set(sourcePostId, item)
      added.push(item)
    }
    if (added.length || repaired) {
      if (added.length) data.items = sortImportedFavorites([...added, ...data.items])
      data.revision++
      await writeJson(path, data, etag)
    }
    const normalRows = rows.length - repairRows
    return {
      added: added.length,
      duplicates,
      skipped: Math.max(0, normalRows - added.length - duplicates),
      ...(repaired ? { repaired } : {}),
    }
  })
  // 网络读取不阻塞团队对选题的编辑。保存失败的封面在首次查看时再从原站取。
  if (!cloud) {
    const covers = added.filter(item => item.thumbnail)
    const favSavedMeta = new Map()
    for (let i = 0; i < covers.length; i += 4) {
      await Promise.all(covers.slice(i, i + 4).map(async item => {
        try {
          const bytes = (typeof item.thumbnail === 'string' && item.thumbnail.startsWith('data:image/'))
            ? normalizeWeeklyCover(item.thumbnail).bytes
            : await fetchFavoriteCover(item.thumbnail)
          if (!bytes) return
          await saveFavoriteCover(item.id, bytes)
          if (await hasPersistedTopicThumb(item.id)) {
            favSavedMeta.set(item.id, await buildSavedThumbPreviewMeta(item.id, bytes))
          }
        } catch (error) {
          console.warn('收藏封面暂未保存', item.id, error.message)
        }
      }))
    }
    if (favSavedMeta.size > 0) {
      await runWrite(async () => {
        const latest = await readJson(path, empty, true)
        let changed = false
        const nowMs = Date.now()
        for (const [id, meta] of favSavedMeta.entries()) {
          const target = latest.data.items.find(row => row.id === id)
          if (!target) continue
          target.hasThumb = true
          if (isTosEnabled()) target.thumbKey = topicThumbObjectKey(id)
          target.thumbUpdatedAt = nowMs
          if (meta?.thumbPreview) {
            target.thumbPreview = meta.thumbPreview
            delete target.thumbPreviewUnrecoverable
          }
          if (meta?.thumbAspect) target.thumbAspect = meta.thumbAspect
          if (typeof target.thumbnail === 'string' && target.thumbnail.startsWith('data:')) {
            delete target.thumbnail
          }
          changed = true
        }
        if (changed) {
          latest.data.revision++
          await writeJson(path, latest.data, latest.etag)
        }
      }).catch(() => {})
    }
    if (isTosEnabled() || process.env.WORKBENCH_AUTO_CACHE_FAVORITES === '1') {
      for (const item of added) {
        if (item.url && item.mediaType !== 'image') {
          void enqueueTopicVideoCache(item.id)
        }
      }
    }
  }
  return result
}

function upsertOrPushRecommendation(existing, entry, actor, upsertOwn) {
  existing.recommendations = Array.isArray(existing.recommendations) ? existing.recommendations : []
  if (!upsertOwn) {
    existing.recommendations.push(entry)
    return
  }
  const ownIndices = []
  existing.recommendations.forEach((rec, idx) => {
    if (matchesAccount(rec.accountId, rec.author, actor)) ownIndices.push(idx)
  })
  if (!ownIndices.length) {
    existing.recommendations.push(entry)
    return
  }
  const primaryIdx = ownIndices[0]
  existing.recommendations[primaryIdx] = {
    ...existing.recommendations[primaryIdx],
    text: entry.text,
    author: actor.name,
    accountId: actor.id,
    username: actor.username,
    createdAt: entry.createdAt,
  }
  delete existing.recommendations[primaryIdx].sourceType
  // 若历史存在同一成员重复提交的多条记录，合并收敛为 1 条个人推荐理由
  if (ownIndices.length > 1) {
    const drop = new Set(ownIndices.slice(1))
    existing.recommendations = existing.recommendations.filter((_, idx) => !drop.has(idx))
  }
}

function mergeDuplicateItems(primary, secondary) {
  const existingRecIds = new Set((primary.recommendations || []).map(r => r.id))
  for (const rec of secondary.recommendations || []) {
    if (!rec || existingRecIds.has(rec.id)) continue
    if (rec.sourceType === 'browser-favorite' && (primary.recommendations || []).some(r => matchesAccount(r.accountId, r.author, { id: rec.accountId, name: rec.author }))) {
      continue
    }
    primary.recommendations ??= []
    primary.recommendations.push(rec)
  }
  const existingCommentIds = new Set((primary.comments || []).map(c => c.id))
  for (const comment of secondary.comments || []) {
    if (comment && !existingCommentIds.has(comment.id)) {
      primary.comments ??= []
      primary.comments.push(comment)
    }
  }
  if (secondary.tags?.length) {
    primary.tags = [...new Set([...(primary.tags || []), ...secondary.tags])].slice(0, 12)
  }
  if (secondary.typeTags?.length) {
    primary.typeTags = normalizeTopicTypeTags([...(primary.typeTags || []), ...secondary.typeTags])
  }
  if (secondary.toolsMentioned?.length) {
    primary.toolsMentioned = [...new Set([...(primary.toolsMentioned || []), ...secondary.toolsMentioned])].slice(0, 16)
  }
  if (secondary.hashtags?.length) {
    primary.hashtags = [...new Set([...(primary.hashtags || []), ...secondary.hashtags])].slice(0, 16)
  }
  if (secondary.contributors?.length) {
    primary.contributors = [...new Set([...(primary.contributors || []), ...secondary.contributors])]
  }
  if (secondary.months?.length) {
    primary.months = [...new Set([...(primary.months || []), ...secondary.months])].sort()
  }
  if (!primary.longDescription && secondary.longDescription) primary.longDescription = secondary.longDescription
  if (!primary.whatItDoes && secondary.whatItDoes) primary.whatItDoes = secondary.whatItDoes
  if (!primary.whatItTeaches && secondary.whatItTeaches) primary.whatItTeaches = secondary.whatItTeaches
  if (!primary.whyItsGood && secondary.whyItsGood) primary.whyItsGood = secondary.whyItsGood
  if (!primary.spokenAndVisualNotes && secondary.spokenAndVisualNotes) primary.spokenAndVisualNotes = secondary.spokenAndVisualNotes
  if (primary.sourceComments == null && secondary.sourceComments != null) primary.sourceComments = secondary.sourceComments
  if (primary.sourceViews == null && secondary.sourceViews != null) primary.sourceViews = secondary.sourceViews
  if (!primary.postId && secondary.postId) primary.postId = secondary.postId
  if (!primary.appDeeplink && secondary.appDeeplink) primary.appDeeplink = secondary.appDeeplink
  if (!primary.permanentSearchUrl && secondary.permanentSearchUrl) primary.permanentSearchUrl = secondary.permanentSearchUrl
  if (!primary.analysisStatus && secondary.analysisStatus) primary.analysisStatus = secondary.analysisStatus
  if (!primary.analysisBasis && secondary.analysisBasis) primary.analysisBasis = secondary.analysisBasis
  if (secondary.projectIds?.length) {
    primary.projectIds = [...new Set([...(primary.projectIds || []), ...secondary.projectIds])]
  }
  if (secondary.promotedProjectIds?.length) {
    primary.promotedProjectIds = [...new Set([...(primary.promotedProjectIds || []), ...secondary.promotedProjectIds])]
  }
  if (secondary.favorites?.length || secondary.favoriteIds?.length) {
    const mergedFavs = mergeTopicFavoritePairLists(primary, secondary)
    primary.favorites = mergedFavs.favorites
    if (mergedFavs.favoriteIds) primary.favoriteIds = mergedFavs.favoriteIds
  }
  if (!primary.sourcePostId && secondary.sourcePostId) primary.sourcePostId = secondary.sourcePostId
  if (!primary.sourcePlatform && secondary.sourcePlatform) primary.sourcePlatform = secondary.sourcePlatform
  if (secondary.sourceBookmarked && !primary.sourceBookmarked) primary.sourceBookmarked = true
  if (secondary.sourceBookmarkType && !primary.sourceBookmarkType) primary.sourceBookmarkType = secondary.sourceBookmarkType
  const mergedAliases = [...new Set([
    ...(primary.aliasUrls || []),
    ...(secondary.aliasUrls || []),
    secondary.url,
    secondary.resolvedUrl,
  ].filter(u => u && u !== primary.url))].slice(0, 12)
  if (mergedAliases.length > 0) primary.aliasUrls = mergedAliases
  const mergedHotKws = [...new Set([
    ...(primary.weeklyHotKeywords || []),
    primary.weeklyHotKeyword,
    ...(secondary.weeklyHotKeywords || []),
    secondary.weeklyHotKeyword,
  ].filter(Boolean))].slice(0, 12)
  if (mergedHotKws.length > 0) {
    primary.weeklyHotKeywords = mergedHotKws
    if (!primary.weeklyHotKeyword) primary.weeklyHotKeyword = mergedHotKws[0]
  }
  if (!primary.description && secondary.description) primary.description = secondary.description
  if (!primary.angle && secondary.angle) primary.angle = secondary.angle
  if (!primary.meetingDecision && secondary.meetingDecision) primary.meetingDecision = secondary.meetingDecision
  if (!primary.meetingNote && secondary.meetingNote) primary.meetingNote = secondary.meetingNote
  if (!primary.mediaKey && secondary.mediaKey) {
    primary.mediaKey = secondary.mediaKey
    primary.mediaStatus = secondary.mediaStatus || 'ready'
    primary.mediaSize = secondary.mediaSize
    primary.mediaCachedAt = secondary.mediaCachedAt
    if (secondary.mediaProtected) primary.mediaProtected = true
    if (!primary.mediaUploadedBy && secondary.mediaUploadedBy) primary.mediaUploadedBy = secondary.mediaUploadedBy
  }
}

export function addTopic(input, actor) {
  const rawCategory = input?.category === '参考视频' ? '参考' : input?.category
  if (!['参考', '选题'].includes(rawCategory)) fail('请选择选题分类')
  const rawUrl = typeof input?.url === 'string' ? input.url.trim() : ''

  let description = ''
  let recommendation = ''
  if (rawCategory === '选题') {
    if (input?.description !== undefined) {
      const descIssue = topicDescriptionIssue(input.description, input.url, input.title)
      if (descIssue) fail(descIssue)
      description = cleanText(input.description, 3000)
      if (typeof input.recommendation === 'string' && input.recommendation.trim()) {
        const recIssue = topicReasonIssue(input.recommendation, input.url, input.title)
        if (recIssue) fail(recIssue)
        recommendation = input.recommendation.trim().slice(0, 2000)
      } else {
        recommendation = description.slice(0, 2000)
      }
    } else {
      // 兼容旧工具入口（如 add_topic）：仍校验有效描述并同步写入 description
      const reasonIssue = topicReasonIssue(input?.recommendation, input?.url, input?.title)
      if (reasonIssue) fail(reasonIssue)
      recommendation = input.recommendation.trim().slice(0, 2000)
      description = recommendation
    }
  } else {
    const reasonIssue = topicReasonIssue(input?.recommendation, input?.url, input?.title)
    if (reasonIssue) fail(reasonIssue)
    recommendation = input.recommendation.trim().slice(0, 2000)
  }

  const tags = normalizeTopicTags(input.tags)
  const typeTags = normalizeTopicTypeTags(input.typeTags)
  // 参考视频不保存隐藏残留的切入角度
  const angle = rawCategory === '选题' ? cleanText(input.angle, 300) : ''
  const meetingDecision = topicDecisions.includes(input.meetingDecision) ? input.meetingDecision : ''
  const meetingNote = cleanText(input.meetingNote, 2000)
  const upsertOwn = Boolean(input.upsertOwnRecommendation)

  // 无外链原创选题卡（需明确为「选题」且填写标题与选题描述）
  if (!rawUrl && rawCategory === '选题') {
    const title = cleanText(input.title, 300)
    if (!title) fail('无外链原创选题请填写标题')
    return runWrite(async () => {
      const { data, etag } = await readJson(path, empty, true)
      const now = new Date().toISOString()
      const collectedOn = shanghaiDate(now)
      const weekStart = topicWeekStart(collectedOn)
      const weekEnd = topicWeekEnd(weekStart)
      const existing = data.items.find(item => !item.deletedAt && !item.url && item.title === title)
        || data.items.find(item => Boolean(item.deletedAt) && !item.url && item.title === title)
      const wasDeleted = Boolean(existing?.deletedAt)
      const entry = {
        id: randomUUID(),
        text: recommendation,
        author: actor.name,
        accountId: actor.id,
        username: actor.username,
        createdAt: now,
      }
      const activeIdSet = new Set(data.items.filter(it => it && !it.deletedAt).map(it => it.id))
      const validRefIds = Array.isArray(input.referenceTopicIds)
        ? [...new Set(input.referenceTopicIds.map(v => cleanText(v, 80)).filter(v => v && activeIdSet.has(v)))].slice(0, 20)
        : []
      const validRefSet = new Set(validRefIds)
      const validRefNotes = Array.isArray(input.referenceNotes)
        ? input.referenceNotes
          .filter(n => n && typeof n === 'object' && validRefSet.has(cleanText(n.topicId, 80)))
          .map(n => ({
            topicId: cleanText(n.topicId, 80),
            role: cleanText(n.role, 32) || '参考',
            borrowPoint: sanitizeTopicWording(cleanText(n.borrowPoint, 240)),
          }))
          .slice(0, 12)
        : []
      const validContributors = Array.isArray(input.contributors)
        ? [...new Set(input.contributors.map(c => normalizeTopicMemberName(c)).filter(Boolean))].slice(0, 8)
        : []
      const matchedDeal = input.matchedDeal && typeof input.matchedDeal === 'object' && (input.matchedDeal.client || input.matchedDeal.dealId)
        ? {
          dealId: cleanText(input.matchedDeal.dealId, 80),
          client: cleanText(input.matchedDeal.client, 80),
          title: cleanText(input.matchedDeal.title, 120),
        }
        : null
      const aiSummaryId = cleanText(input.aiSummaryId, 80)
      const aiProposalId = cleanText(input.aiProposalId, 80)
      const explicitWeek = typeof input.targetWeekStart === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.targetWeekStart.trim())
        ? topicWeekStart(input.targetWeekStart.trim())
        : weekStart
      const explicitWeekEnd = topicWeekEnd(explicitWeek)

      let targetId = existing?.id
      if (existing) {
        if (wasDeleted) delete existing.deletedAt
        upsertOrPushRecommendation(existing, entry, actor, upsertOwn)
        if (description && !existing.description) existing.description = description
        if (tags.length) existing.tags = [...new Set([...(existing.tags || []), ...tags])].slice(0, 12)
        if (typeTags.length) existing.typeTags = normalizeTopicTypeTags([...(existing.typeTags || []), ...typeTags])
        if (angle && !existing.angle) existing.angle = angle
        if (meetingDecision) existing.meetingDecision = meetingDecision
        if (meetingNote) existing.meetingNote = meetingNote
        if (validRefIds.length) {
          existing.referenceTopicIds = [...new Set([...(existing.referenceTopicIds || []), ...validRefIds].filter(rid => rid && rid !== existing.id))].slice(0, 20)
        }
        if (validRefNotes.length && !Array.isArray(existing.referenceNotes)) {
          existing.referenceNotes = validRefNotes
        }
        if (validContributors.length) {
          existing.contributors = [...new Set([...(existing.contributors || []), ...validContributors])].slice(0, 8)
        }
        if (matchedDeal && !existing.matchedDeal) existing.matchedDeal = matchedDeal
        if (aiSummaryId && !existing.aiSummaryId) existing.aiSummaryId = aiSummaryId
        if (aiProposalId && !existing.aiProposalId) existing.aiProposalId = aiProposalId
        if (existing.itemRevision) existing.itemRevision++
      } else {
        targetId = randomUUID()
        data.items.unshift({
          id: targetId,
          url: '',
          isOriginal: true,
          category: '选题',
          title,
          description,
          ...(tags.length ? { tags } : {}),
          ...(typeTags.length ? { typeTags } : {}),
          ...(angle ? { angle } : {}),
          ...(meetingDecision ? { meetingDecision } : {}),
          ...(meetingNote ? { meetingNote } : {}),
          ...(validRefIds.length ? { referenceTopicIds: validRefIds } : {}),
          ...(validRefNotes.length ? { referenceNotes: validRefNotes } : {}),
          ...(validContributors.length ? { contributors: validContributors } : {}),
          ...(matchedDeal ? { matchedDeal } : {}),
          ...(aiSummaryId ? { aiSummaryId } : {}),
          ...(aiProposalId ? { aiProposalId } : {}),
          owner: { id: actor.id, name: actor.name },
          collectedOn,
          weekStart: explicitWeek,
          weekEnd: explicitWeekEnd,
          month: explicitWeek.slice(0, 7),
          createdAt: now,
          recommendations: [entry],
          favorites: [],
          comments: [],
        })
      }
      if (input.projectId) {
        const item = existing || data.items[0]
        item.projectIds = [...new Set([...(item.projectIds || []), input.projectId])]
      }
      data.revision++
      await writeJson(path, data, etag)
      return { ...libraryView(data), collectedId: targetId, duplicate: Boolean(existing && !wasDeleted), restored: wasDeleted }
    })
  }

  const extracted = extractVideoShare(input.url)
  let url
  try { url = new URL(extracted.url || input.url) } catch { fail('请填写完整的视频链接') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 4000 || !isSafePublicUrl(url.href)) {
    fail('请使用有效的公开 http 或 https 链接')
  }
  for (const key of [...url.searchParams.keys()]) {
    if (/^utm_|^(fbclid|gclid|share_token|spm_id_from|vd_source|igsh|igshid|si|feature|xhsshare|share_source|share_from)$/.test(key)) {
      url.searchParams.delete(key)
    }
  }
  url.hash = ''
  const preNormalizedHref = url.href
  const normalizedModalHref = normalizeDouyinModalUrl(preNormalizedHref)
  if (normalizedModalHref !== preNormalizedHref) {
    try { url = new URL(normalizedModalHref) } catch {}
  }
  const userProvidedTitle = cleanText(input.title, 300)
  const title = userProvidedTitle && !isPlaceholderShareTitle(userProvidedTitle) ? userProvidedTitle : extracted.title
  const shareAuthor = extracted.sourceAuthor || String(input.url).match(/看看【([^【】]+?)的作品】/)?.[1]
  const sourceAuthor = cleanText(input.sourceAuthor, 120) || shareAuthor
  const shouldAutoParse = videoPlatformHost.test(url.hostname)

  return runWrite(async () => {
    const { data, etag } = await readJson(path, empty, true)
    const now = new Date().toISOString()
    const collectedOn = shanghaiDate(now)
    const weekStart = topicWeekStart(collectedOn)
    const weekEnd = topicWeekEnd(weekStart)
    if (isOwnAuthor(shareAuthor) || excludedPost(data, url.href, sourceAuthor)) fail(ownMessage)
    const key = canonicalPostKey({ url: url.href })
    const incomingRepoSlug = openSourceRepoSlug({ url: url.href, sourcePostId: key })
    const matchesTarget = item =>
      item.url === url.href ||
      item.resolvedUrl === url.href ||
      (item.permanentSearchUrl && item.permanentSearchUrl === url.href) ||
      (Array.isArray(item.aliasUrls) && item.aliasUrls.includes(url.href)) ||
      (key && canonicalPostKey(item) === key) ||
      Boolean(incomingRepoSlug && openSourceRepoSlug(item) === incomingRepoSlug)
    const existing = data.items.find(item => !item.deletedAt && matchesTarget(item))
      || data.items.find(item => Boolean(item.deletedAt) && matchesTarget(item))
    const wasDeleted = Boolean(existing?.deletedAt)
    const entry = {
      id: randomUUID(),
      text: recommendation,
      author: actor.name,
      accountId: actor.id,
      username: actor.username,
      createdAt: now,
    }
    let targetId = existing?.id
    if (existing) {
      if (wasDeleted) delete existing.deletedAt
      if (url.href && url.href !== existing.url) {
        existing.aliasUrls = [...new Set([...(existing.aliasUrls || []), url.href].filter(u => u && u !== existing.url))].slice(0, 12)
        if (incomingRepoSlug && !existing.permanentSearchUrl && /^https?:\/\/(?:www\.)?hellogithub\.com\//i.test(existing.url || '') && /^https?:\/\/(?:www\.)?github\.com\//i.test(url.href)) {
          existing.permanentSearchUrl = url.href
        }
      }
      if (key.startsWith('xiaohongshu:') && !hasValidXsecToken(existing.resolvedUrl || existing.url) && url.searchParams.has('xsec_token')) {
        existing.resolvedUrl = redNoteUrl(key.split(':')[1], url.searchParams.get('xsec_token'), url.searchParams.get('xsec_source') || '')
      }
      // 严禁自动把「参考视频」升级为「选题」，保留原卡片分类，必须由人工点「转为选题」并填写选题描述
      upsertOrPushRecommendation(existing, entry, actor, upsertOwn)
      if (title && (!existing.title || isPlaceholderShareTitle(existing.title))) existing.title = title
      if (sourceAuthor && !existing.sourceAuthor) existing.sourceAuthor = sourceAuthor
      if (existing.category === '选题' && description && !existing.description) existing.description = description
      if (tags.length) existing.tags = [...new Set([...(existing.tags || []), ...tags])].slice(0, 12)
      if (typeTags.length) existing.typeTags = normalizeTopicTypeTags([...(existing.typeTags || []), ...typeTags])
      if (existing.category === '选题' && angle && !existing.angle) existing.angle = angle
      if (meetingDecision) existing.meetingDecision = meetingDecision
      if (meetingNote) existing.meetingNote = meetingNote
      if (existing.itemRevision) existing.itemRevision++
    } else {
      targetId = randomUUID()
      const preIsRepo = Boolean(incomingRepoSlug)
      data.items.unshift({
        id: targetId,
        url: url.href,
        ...(preNormalizedHref !== url.href ? { aliasUrls: [preNormalizedHref] } : {}),
        ...(key ? { sourcePostId: key } : {}),
        ...(preIsRepo ? { mediaType: 'repo' } : {}),
        ...(preIsRepo && /^https?:\/\/(?:www\.)?hellogithub\.com\//i.test(url.href) ? { permanentSearchUrl: `https://github.com/${incomingRepoSlug}` } : {}),
        category: rawCategory,
        ...(rawCategory === '选题' && description ? { description } : {}),
        ...(title ? { title } : {}),
        ...(sourceAuthor ? { sourceAuthor } : {}),
        ...(tags.length ? { tags } : {}),
        ...(typeTags.length ? { typeTags } : {}),
        ...(angle ? { angle } : {}),
        ...(meetingDecision ? { meetingDecision } : {}),
        ...(meetingNote ? { meetingNote } : {}),
        ...(shouldAutoParse ? { parseStatus: 'parsing', parsingStartedAt: now, mediaStatus: preIsRepo ? 'none' : 'pending' } : {}),
        owner: { id: actor.id, name: actor.name },
        collectedOn,
        weekStart,
        weekEnd,
        month: collectedOn.slice(0, 7),
        createdAt: now,
        recommendations: [entry],
        favorites: [],
        comments: [],
      })
    }
    if (input.projectId) {
      const item = existing || data.items[0]
      item.projectIds = [...new Set([...(item.projectIds || []), input.projectId])]
    }
    data.revision++
    await writeJson(path, data, etag)
    if (
      process.env.VF_DISABLE_ASYNC_ENRICH !== '1' &&
      shouldAutoParse &&
      targetId &&
      (!existing || (incomingRepoSlug ? !existing.hasThumb : (!existing.videoUrl || existing.mediaStatus !== 'ready')))
    ) {
      void enrichTopic({ id: targetId }).catch(() => {})
    }
    return {
      ...libraryView(data),
      collectedId: targetId,
      duplicate: Boolean(existing && !wasDeleted),
      restored: wasDeleted,
      keptReferenceCategory: Boolean(existing && existing.category === '参考' && rawCategory === '选题'),
    }
  })
}

export async function enrichTopic(input) {
  const id = cleanText(input?.id, 80)
  if (!id) fail('缺少选题标识')
  const force = Boolean(input?.force)
  const preserveVerified = Boolean(input?.preserveVerified)
  const current = (await readJson(path, empty)).data
  const target = current.items.find(row => row.id === id && !row.deletedAt)
  if (!target) fail('找不到这条记录', 404)
  if (!target.url || !isSafePublicUrl(target.resolvedUrl || target.url)) fail('这条记录没有可解析的公开链接')

  let meta = {}
  let resolved = target.url
  let excluded = false
  let hasThumb = false
  try {
    meta = await parseTopicMetadata(target.resolvedUrl || target.url, url => excludedPost(current, url))
    resolved = meta.resolvedUrl || target.url
    excluded = excludedPost(current, resolved, meta.sourceAuthor, meta.authorId)
    if (!excluded) {
      hasThumb = await captureTopicThumbnail(id, {
        thumbnail: meta.thumbnail || target.thumbnail || '',
        videoUrl: meta.videoUrl || target.videoUrl || '',
      })
    }
  } catch {
    meta = {}
  }
  const enrichedThumbMeta = (!cloud && hasThumb) ? await buildSavedThumbPreviewMeta(id).catch(() => null) : null

  let shouldQueueVideoCache = false
  let cleanupArtifactsForId = ''
  let cleanupMediaKey = ''

  const resultView = await runWrite(async () => {
    const { data, etag } = await readJson(path, empty, true)
    const item = data.items.find(row => row.id === id)
    if (!item || item.deletedAt) return libraryView(data)
    const linked = await projectSourceIds()
    const linkedRefs = collectLinkedReferenceTopicIds(data.items)
    const protectedTopic = isCardProtectedOrEdited(item, linked, linkedRefs)
    delete item.parsingStartedAt
    if (excluded && !protectedTopic) {
      cleanupArtifactsForId = id
      cleanupMediaKey = item.mediaKey || ''
      item.sourcePostId = postKey(resolved) || item.sourcePostId
      if (meta.sourceAuthor) item.sourceAuthor = meta.sourceAuthor
      data.items = data.items.filter(row => row.id !== id)
      data.excluded ??= []
      data.excluded.push(item)
      data.revision++
      await writeJson(path, data, etag)
      return { ...libraryView(data), excludedOwn: true, excludedId: id }
    }
    const resolvedKey = canonicalPostKey({ url: resolved })
    const resolvedRepoSlug = openSourceRepoSlug({ url: resolved, permanentSearchUrl: meta.permanentSearchUrl, sourcePostId: resolvedKey })
    // 短链解开或跨站识别同一开源仓库后若发现库内已有同源卡片：两卡均受保护/人工编辑/被引用时保留两卡；仅单卡受保护时保留受保护卡并迁移引用
    if (resolvedKey || resolvedRepoSlug) {
      const existingSame = data.items.find(row =>
        row.id !== id &&
        !row.deletedAt &&
        ((resolvedKey && canonicalPostKey(row) === resolvedKey) || (resolvedRepoSlug && openSourceRepoSlug(row) === resolvedRepoSlug))
      )
      if (existingSame) {
        const existingProtected = isCardProtectedOrEdited(existingSame, linked, linkedRefs)
        if (!(protectedTopic && existingProtected)) {
          const winner = protectedTopic && !existingProtected ? item : existingSame
          const donor = winner === item ? existingSame : item
          const adoptedMedia = !winner.mediaKey && Boolean(donor.mediaKey)
          const needCopyThumb = !cloud && (!winner.hasThumb || !(await hasPersistedTopicThumb(winner.id))) && Boolean(donor.hasThumb || donor.fallbackThumbOwnerId)
          mergeDuplicateItems(winner, donor)
          if (needCopyThumb) {
            const srcThumbId = donor.fallbackThumbOwnerId || donor.id
            if (await copyPersistedTopicThumb(srcThumbId, winner.id)) {
              winner.hasThumb = true
              delete winner.fallbackThumbOwnerId
              if (isTosEnabled()) winner.thumbKey = topicThumbObjectKey(winner.id)
            } else {
              winner.hasThumb = false
              winner.fallbackThumbOwnerId = srcThumbId
            }
          }
          if (!winner.resolvedUrl && /^https?:\/\/(?:xhslink\.com|v\.douyin\.com|b23\.tv)\//i.test(winner.url || '')) {
            winner.resolvedUrl = resolved
          }
          remapTopicReferences(data.items, donor.id, winner.id)
          const unresolvedRefsRemain = collectLinkedReferenceTopicIds(data.items, donor.id).has(donor.id)
          if (!unresolvedRefsRemain) {
            if (!adoptedMedia) {
              cleanupArtifactsForId = donor.id
              cleanupMediaKey = donor.mediaKey || ''
            }
            data.items = data.items.filter(row => row.id !== donor.id)
            if (winner === existingSame) {
              data.revision++
              const protectMerged = isTopicProjectProtected(winner) || linked.has(winner.id)
              await saveWithProtection(data, etag, protectMerged ? [winner] : [])
              return { ...libraryView(data), mergedIntoId: winner.id }
            }
          }
        }
      }
    }
    if (meta.title && (!item.title || isPlaceholderShareTitle(item.title))) item.title = meta.title.slice(0, 300)
    if (meta.sourceAuthor && !item.sourceAuthor) item.sourceAuthor = meta.sourceAuthor.slice(0, 120)
    if (meta.sourceDescription && !item.sourceDescription) item.sourceDescription = meta.sourceDescription.slice(0, 1000)
    if (meta.mediaType && (!preserveVerified || !item.mediaType)) item.mediaType = meta.mediaType
    if (meta.permanentSearchUrl && isSafePublicUrl(meta.permanentSearchUrl) && (!preserveVerified || !item.permanentSearchUrl)) {
      item.permanentSearchUrl = meta.permanentSearchUrl
    }
    if (meta.likes !== null && meta.likes !== undefined && (!preserveVerified || item.likes == null)) item.likes = meta.likes
    if (meta.likesLabel && (!preserveVerified || !item.likesLabel)) item.likesLabel = meta.likesLabel
    const originalKey = resolvedKey || favoriteKey({ url: resolved })
    if (originalKey) {
      if (!preserveVerified || !item.sourcePostId) item.sourcePostId = originalKey
      if (/^https?:\/\/(?:xhslink\.com|v\.douyin\.com|b23\.tv)\//i.test(item.url)) item.resolvedUrl = resolved
    }
    if (meta.publishedAt && !item.favoriteTheme && (!preserveVerified || !item.publishedAt)) item.publishedAt = meta.publishedAt
    if (meta.duration && (!preserveVerified || !item.duration)) item.duration = meta.duration
    if (meta.thumbnail && (!preserveVerified || !item.thumbnail)) item.thumbnail = meta.thumbnail
    if (hasThumb) {
      item.hasThumb = true
      if (isTosEnabled()) item.thumbKey = topicThumbObjectKey(id)
      if (force || !item.thumbUpdatedAt) item.thumbUpdatedAt = Date.now()
      if (enrichedThumbMeta?.thumbPreview) {
        item.thumbPreview = enrichedThumbMeta.thumbPreview
        delete item.thumbPreviewUnrecoverable
      }
      if (enrichedThumbMeta?.thumbAspect) item.thumbAspect = enrichedThumbMeta.thumbAspect
    }
    if (meta.videoUrl && (!preserveVerified || !item.videoUrl)) {
      item.videoUrl = meta.videoUrl
      item.videoUrlFetchedAt = new Date().toISOString()
    } else if (force && !preserveVerified && item.videoUrl) {
      // 手动重新读取时若原帖已无法返回新直链，清掉已过期的旧直链避免播放器死循环请求失效地址
      delete item.videoUrl
      delete item.videoUrlFetchedAt
    }
    if (meta.embedUrl && (!preserveVerified || !item.embedUrl)) item.embedUrl = meta.embedUrl
    if (isNonVideoTopicItem(item)) {
      item.mediaStatus = 'none'
    } else if (item.mediaKey && !force) {
      item.mediaStatus = 'ready'
    } else {
      item.mediaStatus = 'pending'
      shouldQueueVideoCache = true
    }
    item.parseStatus = (item.likes != null || item.publishedAt || item.videoUrl || item.embedUrl || hasThumb) ? 'done' : 'partial'
    data.revision++
    await writeJson(path, data, etag)
    return libraryView(data)
  })

  if (cleanupArtifactsForId) {
    await runWrite(async () => {
      const { data } = await readJson(path, empty)
      await removeTopicMediaArtifacts(cleanupArtifactsForId, { mediaKey: cleanupMediaKey, retainedKeys: retainedMediaKeys(data) }).catch(() => {})
    })
  } else if (shouldQueueVideoCache && !cloud) {
    void enqueueTopicVideoCache(id, { force })
  }
  return resultView
}

// 本机只回传当前原帖的可见字段与封面，不接收登录信息、视频直链或任意抓取地址。全员平级均可补充。
async function applyInstagramPost(data, item, post) {
  if (!post.code || post.code !== instagramCode(item.url)) fail('读取结果与原帖不一致')
  if (typeof post.author !== 'string' || !/^[\w.]{1,30}$/.test(post.author) ||
      !Number.isSafeInteger(post.timestamp) || post.timestamp < 1262304000 || post.timestamp > Date.now() / 1000 + 300) {
    fail('未能核实 Instagram 作者或发布日期')
  }
  if (isOwnAuthor(post.author, '', 'instagram')) {
    item.sourcePostId = 'instagram:' + post.code
    item.sourceAuthor = post.author
    data.items = data.items.filter(row => row.id !== item.id)
    data.excluded ??= []
    data.excluded.push(item)
    return { excludedOwn: true }
  }
  const caption = cleanText(post.title, 300)
  if (!item.title && caption) item.title = caption
  item.sourceAuthor = post.author
  item.publishedAt = shanghaiDate(post.timestamp * 1000)
  if (Number.isSafeInteger(post.likes) && post.likes >= 0) {
    item.likes = post.likes
    delete item.likesLabel
  }
  if (Number.isFinite(post.duration) && post.duration > 0) item.duration = Math.round(post.duration)
  if (post.cover) {
    if (typeof post.cover !== 'string' || post.cover.length > 245760) fail('原帖封面过大')
    const bytes = Buffer.from(post.cover, 'base64')
    const mime = imageType(bytes)
    if (bytes.length < 512 || !mime) fail('无效的原帖封面')
    if (cloud) {
      item.thumbnail = `data:${mime};base64,${post.cover}`
      item.hasThumb = true
    } else {
      await saveFavoriteCover(item.id, bytes)
      item.hasThumb = true
      if (isTosEnabled()) item.thumbKey = topicThumbObjectKey(item.id)
      const igMeta = await buildSavedThumbPreviewMeta(item.id, bytes).catch(() => null)
      if (igMeta?.thumbPreview) {
        item.thumbPreview = igMeta.thumbPreview
        delete item.thumbPreviewUnrecoverable
      }
      if (igMeta?.thumbAspect) item.thumbAspect = igMeta.thumbAspect
    }
  }
  item.parseStatus = 'done'
  return { excludedOwn: false }
}

export function updateTopic(input, actor) {
  const id = cleanText(input?.id, 80)
  if (!id) fail('缺少选题标识')
  const rawCategory = input.category === '参考视频' ? '参考' : input.category
  if (rawCategory && !['参考', '选题'].includes(rawCategory)) fail('请选择有效分类')

  return runWrite(async () => {
    const { data, etag } = await readJson(path, empty, true)
    const item = data.items.find(row => row.id === id && !row.deletedAt)
    if (!item) fail('找不到这条记录', 404)
    if (input.instagram) {
      if (isOwnAuthor(input.instagram.author, '', 'instagram') && (isTopicProjectProtected(item) || (await projectSourceIds()).has(id))) {
        fail('该记录仍关联项目，无法自动排除', 409)
      }
      const prevMediaKey = item.mediaKey || ''
      const igRes = await applyInstagramPost(data, item, input.instagram)
      data.revision++
      await writeJson(path, data, etag)
      if (igRes.excludedOwn) {
        await removeTopicMediaArtifacts(id, { keepThumb: false, mediaKey: prevMediaKey, retainedKeys: retainedMediaKeys(data) }).catch(() => {})
      }
      return igRes.excludedOwn ? { ...libraryView(data), excludedOwn: true, excludedId: id } : libraryView(data)
    }

    // 并发编辑版本核对，防止两人同时打开编辑框后静默覆盖对方的修改
    if (input.expectedItemRevision !== undefined && (item.itemRevision || 1) !== Number(input.expectedItemRevision)) {
      fail('其他成员刚刚更新了这条记录，已为你刷新最新内容，请确认后再保存', 409)
    }

    const nextCategory = rawCategory || item.category
    const nextTitle = typeof input.title === 'string' ? cleanText(input.title, 300) : (item.title || '')
    if (!item.url && nextCategory === '参考') {
      fail('无外链的原创选题不能改为参考视频')
    }
    if (!item.url && !nextTitle) {
      fail('无外链的原创选题必须保留标题')
    }

    // 从「参考视频库」转为正式「选题」或修改正式选题描述时，必须填写有效的选题描述
    const convertingToTopic = item.category !== '选题' && nextCategory === '选题'
    if (convertingToTopic || (nextCategory === '选题' && typeof input.description === 'string')) {
      const candidateDesc = typeof input.description === 'string' ? input.description : (item.description || '')
      const descIssue = topicDescriptionIssue(candidateDesc, item.url, nextTitle)
      if (descIssue) fail(convertingToTopic && !candidateDesc.trim() ? '从参考视频转为正式选题时，必须填写一段选题描述' : descIssue)
      item.description = cleanText(candidateDesc, 3000)
    } else if (typeof input.description === 'string') {
      item.description = cleanText(input.description, 3000)
    }

    if (input.projectId) {
      const ids = new Set(item.projectIds)
      if (input.detach) ids.delete(input.projectId)
      else ids.add(input.projectId)
      item.projectIds = [...ids]
    }
    if (input.detachPromotedProjectId) {
      const removeId = cleanText(input.detachPromotedProjectId, 80)
      item.promotedProjectIds = (item.promotedProjectIds || []).filter(pid => pid !== removeId)
      if (item.promotedProjectId === removeId) item.promotedProjectId = item.promotedProjectIds[0] || ''
      if (!item.promotedProjectId) delete item.promotedProjectId
      item.projectIds = (item.projectIds || []).filter(pid => pid !== removeId)
    }
    if (rawCategory) item.category = rawCategory
    if (typeof input.title === 'string') item.title = nextTitle
    if (input.tags !== undefined) item.tags = normalizeTopicTags(input.tags)
    if (input.typeTags !== undefined) item.typeTags = normalizeTopicTypeTags(input.typeTags)
    if (typeof input.longDescription === 'string') item.longDescription = cleanText(input.longDescription, 3000)
    if (typeof input.angle === 'string') item.angle = cleanText(input.angle, 300)
    if (typeof input.meetingDecision === 'string') {
      if (input.meetingDecision && !topicDecisions.includes(input.meetingDecision)) fail('请选择有效的选题会结论')
      item.meetingDecision = input.meetingDecision
      item.decidedAt = new Date().toISOString()
      item.decidedBy = { id: actor.id, name: actor.name }
    }
    if (typeof input.meetingNote === 'string') item.meetingNote = cleanText(input.meetingNote, 2000)
    if (Array.isArray(input.referenceTopicIds)) {
      item.referenceTopicIds = [...new Set(input.referenceTopicIds.map(v => cleanText(v, 80)).filter(v => v && v !== id))].slice(0, 20)
    }
    if (typeof input.sourceAuthor === 'string') {
      if (isOwnAuthor(input.sourceAuthor) && item.sourceAuthor !== input.sourceAuthor) fail(ownMessage)
      item.sourceAuthor = cleanText(input.sourceAuthor, 120)
    }
    if (input.removeRecommendation === true) {
      item.recommendations = (item.recommendations || []).filter(rec => !matchesAccount(rec.accountId, rec.author, actor))
    } else if (typeof input.recommendation === 'string') {
      const nextText = cleanText(input.recommendation, 2000)
      const issue = topicReasonIssue(input.recommendation, item.url, nextTitle)
      if (issue) fail(issue)
      const now = new Date().toISOString()
      upsertOrPushRecommendation(item, {
        id: randomUUID(),
        text: nextText,
        author: actor.name,
        accountId: actor.id,
        username: actor.username,
        createdAt: now,
      }, actor, true)
    }
    if (input.deleteCommentId) {
      const cid = cleanText(input.deleteCommentId, 80)
      item.comments = (item.comments || []).filter(c => c.id !== cid)
    }
    item.manuallyEditedAt = new Date().toISOString()
    if (actor?.id) item.manuallyEditedBy = { id: actor.id, name: actor.name }
    item.itemRevision = (item.itemRevision || 1) + 1
    data.revision++
    await saveWithProtection(data, etag, isTopicProjectProtected(item) ? [item] : [])
    return libraryView(data)
  })
}

export function markTopicPromoted(topicId, projectId, meetingNote = '', actor = null, options = {}) {
  const id = cleanText(topicId, 80)
  if (!id) fail('缺少选题标识')
  return runWrite(async () => {
    const { data, etag } = await readJson(path, empty, true)
    const item = data.items.find(row => row.id === id && !row.deletedAt)
    if (!item) fail('找不到这条选题', 404)
    const snapshot = structuredClone(item)
    item.category = '选题'
    if (!item.description) {
      const manualRec = (item.recommendations || []).find(r => r.sourceType !== 'browser-favorite' && r.sourceType !== 'weekly-hot')?.text
      item.description = cleanText(meetingNote || manualRec || item.title || '定题立项选题', 3000)
    }
    item.meetingDecision = '已定题'
    const prevPromoted = [
      ...(Array.isArray(item.promotedProjectIds) ? item.promotedProjectIds : []),
      ...(item.promotedProjectId ? [item.promotedProjectId] : []),
    ].filter(Boolean)
    item.promotedProjectIds = [...new Set([...prevPromoted, projectId])]
    item.promotedProjectId = projectId
    item.projectIds = [...new Set([...(item.projectIds || []), projectId])]
    if (options.hasMeetingNote) {
      item.meetingNote = cleanText(meetingNote, 2000)
    } else if (meetingNote && (!options.preserveExistingNote || !item.meetingNote)) {
      item.meetingNote = cleanText(meetingNote, 2000)
    }
    item.decidedAt = new Date().toISOString()
    if (actor) item.decidedBy = { id: actor.id, name: actor.name }
    item.manuallyEditedAt = new Date().toISOString()
    if (actor?.id) item.manuallyEditedBy = { id: actor.id, name: actor.name }
    item.itemRevision = (item.itemRevision || 1) + 1
    data.revision++
    await saveWithProtection(data, etag, [item])
    if (snapshot.mediaKey && item.mediaProtected) {
      snapshot.mediaKey = item.mediaKey
      snapshot.mediaProtected = true
    }

    const rollback = () => runWrite(async () => {
      const latest = await readJson(path, empty, true)
      const idx = latest.data.items.findIndex(row => row.id === id)
      if (idx >= 0) {
        latest.data.items[idx] = snapshot
        latest.data.revision++
        await writeJson(path, latest.data, latest.etag)
      }
    })
    return { ...libraryView(data), topic: item, rollback }
  })
}

export function applyMeetingDecisionsToTopics(entries, actor = null) {
  if (!Array.isArray(entries) || !entries.length) fail('请至少勾选一条要写回的选题结论')
  if (entries.length > 100) fail('单次最多写回 100 条选题结论')
  const normalized = []
  for (const raw of entries) {
    if (!raw || typeof raw !== 'object') continue
    const topicId = cleanText(raw.topicId, 80)
    if (!topicId) continue
    const decision = typeof raw.meetingDecision === 'string' ? raw.meetingDecision.trim() : ''
    if (decision && !topicDecisions.includes(decision)) {
      fail('请选择有效的选题会结论（候选 / 已定题 / 暂缓 / 放弃）')
    }
    const hasNote = typeof raw.meetingNote === 'string'
    const note = hasNote ? cleanText(raw.meetingNote, 2000) : undefined
    if (!decision && !note) continue
    normalized.push({ topicId, decision, hasNote, note })
  }
  if (!normalized.length) fail('没有可写回的结论或会议备注')

  return runWrite(async () => {
    const { data, etag } = await readJson(path, empty, true)
    const now = new Date().toISOString()
    const updatedIds = []
    const toProtect = []
    for (const entry of normalized) {
      const item = data.items.find(row => row.id === entry.topicId && !row.deletedAt)
      if (!item) continue
      if (entry.decision) {
        item.meetingDecision = entry.decision
        item.decidedAt = now
        if (actor?.id) item.decidedBy = { id: actor.id, name: actor.name }
      }
      if (entry.hasNote && entry.note !== undefined) {
        item.meetingNote = entry.note
      }
      item.manuallyEditedAt = now
      if (actor?.id) item.manuallyEditedBy = { id: actor.id, name: actor.name }
      item.itemRevision = (item.itemRevision || 1) + 1
      updatedIds.push(item.id)
      if (isTopicProjectProtected(item)) toProtect.push(item)
    }
    if (!updatedIds.length) fail('所选卡片已不存在或已被移入回收站', 404)
    data.revision++
    await saveWithProtection(data, etag, toProtect)
    return {
      updatedCount: updatedIds.length,
      updatedIds,
      library: libraryView(data),
    }
  })
}

export function toggleTopicFavorite(input, actor) {
  const explicitFavorited = typeof input?.favorited === 'boolean' ? input.favorited : undefined
  const compact = input?.compact === true

  if (Array.isArray(input?.ids)) {
    const batchIds = [...new Set(input.ids.map(v => cleanText(v, 80)).filter(Boolean))]
    if (!batchIds.length) fail('缺少选题标识')
    if (batchIds.length > 500) fail('单次批量操作最多 500 条')
    const idSet = new Set(batchIds)

    return runWrite(async () => {
      const { data, etag } = await readJson(path, empty, true)
      const matched = data.items.filter(row => row && !row.deletedAt && idSet.has(row.id))
      if (!matched.length) fail('找不到选中的记录', 404)

      const targetFavorited = explicitFavorited !== undefined
        ? explicitFavorited
        : !matched.every(row => isTopicFavorited(row, actor))

      for (const item of matched) {
        const next = computeToggledTopicFavorites(item, actor, targetFavorited)
        item.favorites = next.favorites
        if (next.favoriteIds !== undefined) {
          item.favoriteIds = next.favoriteIds
        } else {
          delete item.favoriteIds
        }
        item.itemRevision = (item.itemRevision || 1) + 1
      }
      data.revision++
      await writeJson(path, data, etag)

      return {
        ...libraryView(data),
        favorited: targetFavorited,
        updatedCount: matched.length,
        ids: matched.map(row => row.id),
      }
    })
  }

  const id = cleanText(input?.id, 80)
  if (!id) fail('缺少选题标识')

  return runWrite(async () => {
    const { data, etag } = await readJson(path, empty, true)
    const item = data.items.find(row => row.id === id && !row.deletedAt)
    if (!item) fail('找不到这条记录', 404)

    const next = computeToggledTopicFavorites(item, actor, explicitFavorited)
    item.favorites = next.favorites
    if (next.favoriteIds !== undefined) {
      item.favoriteIds = next.favoriteIds
    } else {
      delete item.favoriteIds
    }
    item.itemRevision = (item.itemRevision || 1) + 1
    data.revision++
    await writeJson(path, data, etag)

    const singleItem = attachDirectThumbUrls(sanitizeStaleParsing([item]).items)[0]
    if (compact) {
      return {
        ok: true,
        compact: true,
        id: item.id,
        favorited: next.favorited,
        item: singleItem,
        revision: data.revision,
      }
    }
    return {
      ...libraryView(data),
      favorited: next.favorited,
      item: singleItem,
    }
  })
}

export function addTopicComment(input, actor) {
  const id = cleanText(input.id, 80)
  const text = cleanText(input.text, 2000)
  if (!id) fail('缺少选题标识')
  if (!text) fail('请输入评论内容')

  return runWrite(async () => {
    const { data, etag } = await readJson(path, empty, true)
    const item = data.items.find(row => row.id === id && !row.deletedAt)
    if (!item) fail('找不到这条记录', 404)
    const comments = Array.isArray(item.comments) ? item.comments : []
    comments.push({
      id: randomUUID(),
      text,
      author: actor.name,
      accountId: actor.id,
      createdAt: new Date().toISOString(),
    })
    item.comments = comments
    data.revision++
    await writeJson(path, data, etag)
    return libraryView(data)
  })
}

async function applyTopicDeleteState(data, id, { restore, purge, actor, linked, toProtect, mediaToCleanList }) {
  const item = data.items.find(row => row.id === id)
  if (!item) return false
  const linkedRefs = collectLinkedReferenceTopicIds(data.items)
  const projectLinked = isTopicProjectProtected(item) || linked.has(id)
  const protectedTopic = isCardProtectedOrEdited(item, linked, linkedRefs)

  if (restore) {
    if (!item.deletedAt) return false
    delete item.deletedAt
    delete item.deletedBy
    item.itemRevision = (item.itemRevision || 1) + 1
    const key = item.url ? canonicalPostKey(item) : ''
    const duplicateActive = data.items.find(other =>
      other.id !== id && !other.deletedAt && (
        (!item.url && !other.url && item.title && other.title === item.title) ||
        (item.url && (
          other.url === item.url ||
          (Array.isArray(other.aliasUrls) && other.aliasUrls.includes(item.url)) ||
          (Array.isArray(item.aliasUrls) && item.aliasUrls.includes(other.url)) ||
          (key && canonicalPostKey(other) === key)
        ))
      )
    )
    if (duplicateActive) {
      const dupProtected = isCardProtectedOrEdited(duplicateActive, linked, linkedRefs)
      // 两卡均受立项/人工编辑/选题反向引用保护时，完整保留两卡；仅单卡受保护时保留受保护卡并迁移引用
      if (!(protectedTopic && dupProtected)) {
        const winner = protectedTopic && !dupProtected ? item : duplicateActive
        const donor = winner === item ? duplicateActive : item
        const adoptedMedia = !winner.mediaKey && Boolean(donor.mediaKey)
        const needCopyThumb = !cloud && (!winner.hasThumb || !(await hasPersistedTopicThumb(winner.id))) && Boolean(donor.hasThumb || donor.fallbackThumbOwnerId)
        let keepDonorThumbOnFail = false
        mergeDuplicateItems(winner, donor)
        if (needCopyThumb) {
          const srcThumbId = donor.fallbackThumbOwnerId || donor.id
          if (await copyPersistedTopicThumb(srcThumbId, winner.id)) {
            winner.hasThumb = true
            delete winner.fallbackThumbOwnerId
            if (isTosEnabled()) winner.thumbKey = topicThumbObjectKey(winner.id)
          } else {
            winner.hasThumb = false
            winner.fallbackThumbOwnerId = srcThumbId
            keepDonorThumbOnFail = true
          }
        }
        remapTopicReferences(data.items, donor.id, winner.id)
        const unresolvedRefsRemain = collectLinkedReferenceTopicIds(data.items, donor.id).has(donor.id)
        if (!unresolvedRefsRemain) {
          if (isTopicProjectProtected(winner) || linked.has(winner.id)) toProtect.push(winner)
          if (!adoptedMedia) mediaToCleanList.push({ id: donor.id, keepThumb: keepDonorThumbOnFail, mediaKey: donor.mediaKey || '' })
          data.items = data.items.filter(other => other.id !== donor.id)
        }
      }
    }
    return true
  }

  if (purge) {
    if (projectLinked) fail('该记录仍关联项目，请先解除关联再彻底删除', 409)
    if (!item.deletedAt) fail('请先将记录移入回收站', 409)
    mediaToCleanList.push({ id, keepThumb: false, mediaKey: item.mediaKey || '' })
    data.items = data.items.filter(other => other.id !== id)
    return true
  }

  item.deletedAt = new Date().toISOString()
  if (actor) item.deletedBy = { id: actor.id, name: actor.name }
  item.itemRevision = (item.itemRevision || 1) + 1
  if (!projectLinked && item.mediaKey) {
    mediaToCleanList.push({ id, keepThumb: true, mediaKey: item.mediaKey })
    delete item.mediaKey
    delete item.mediaSize
    delete item.mediaCachedAt
    item.mediaStatus = item.url && !isNonVideoTopicItem(item) ? 'link_only' : 'none'
  }
  return true
}

// 团队平级共享（G1）：任何登录成员均可删除或从回收站恢复选题；恢复时自动与同源有效卡合并防重。支持单条 id 与批量 ids 原子写入。
export function setTopicDeleted(input, actor) {
  const restore = Boolean(input?.restore)
  const purge = Boolean(input?.purge)

  if (Array.isArray(input?.ids)) {
    const batchIds = [...new Set(input.ids.map(v => cleanText(v, 80)).filter(Boolean))]
    if (!batchIds.length) fail('缺少选题标识')
    if (batchIds.length > 500) fail('单次批量操作最多 500 条')

    return runWrite(async () => {
      const { data, etag } = await readJson(path, empty, true)
      const linked = await projectSourceIds()
      const toProtect = []
      const mediaToCleanList = []
      const affectedIds = []

      if (purge) {
        for (const targetId of batchIds) {
          const item = data.items.find(row => row.id === targetId)
          if (!item) continue
          if (isTopicProjectProtected(item) || linked.has(targetId)) {
            fail('所选记录中含有关联项目条目，请先解除关联再彻底删除', 409)
          }
          if (!item.deletedAt) fail('请先将记录移入回收站', 409)
        }
      }

      for (const targetId of batchIds) {
        const changed = await applyTopicDeleteState(data, targetId, {
          restore,
          purge,
          actor,
          linked,
          toProtect,
          mediaToCleanList,
        })
        if (changed) affectedIds.push(targetId)
      }

      if (!affectedIds.length) fail('找不到选中的记录', 404)
      data.revision++
      await saveWithProtection(data, etag, toProtect)
      for (const mediaToClean of mediaToCleanList) {
        await removeTopicMediaArtifacts(mediaToClean.id, {
          keepThumb: mediaToClean.keepThumb,
          mediaKey: mediaToClean.mediaKey,
          retainedKeys: retainedMediaKeys(data),
        }).catch(() => {})
      }
      return {
        ...libraryView(data),
        updatedCount: affectedIds.length,
        ids: affectedIds,
      }
    })
  }

  const id = cleanText(input?.id, 80)
  if (!id) fail('缺少选题标识')

  return runWrite(async () => {
    const { data, etag } = await readJson(path, empty, true)
    const item = data.items.find(row => row.id === id)
    if (!item) fail('找不到这条记录', 404)
    const linked = await projectSourceIds()
    const toProtect = []
    const mediaToCleanList = []
    await applyTopicDeleteState(data, id, {
      restore,
      purge,
      actor,
      linked,
      toProtect,
      mediaToCleanList,
    })
    data.revision++
    await saveWithProtection(data, etag, toProtect)
    for (const mediaToClean of mediaToCleanList) {
      await removeTopicMediaArtifacts(mediaToClean.id, {
        keepThumb: mediaToClean.keepThumb,
        mediaKey: mediaToClean.mediaKey,
        retainedKeys: retainedMediaKeys(data),
      }).catch(() => {})
    }
    return libraryView(data)
  })
}

export async function uploadTopicLocalVideo(request, query, actor) {
  if (cloud) fail('请在团队服务器上传补档视频', 501)
  const id = cleanText(query.get('id'), 80)
  if (!id) fail('缺少选题标识')
  const size = Number(request.headers['content-length'])
  if (!Number.isInteger(size) || size < 1 || size > MAX_TOPIC_VIDEO_BYTES) {
    fail('视频不能为空且单条不超过 150 MB', 413)
  }

  const current = (await readJson(path, empty)).data
  const existing = (current.items || []).find(row => row.id === id && !row.deletedAt)
  if (!existing) fail('找不到这条选题记录', 404)

  const tmpPath = join(tmpdir(), `vf-topic-manual-${id}-${randomUUID()}.tmp`)
  let received = 0
  const limiter = new Transform({
    transform(chunk, _enc, cb) {
      received += chunk.length
      if (received > MAX_TOPIC_VIDEO_BYTES) {
        cb(Object.assign(new Error('上传视频超过 150 MB 上限'), { status: 413 }))
        return
      }
      cb(null, chunk)
    },
  })

  try {
    await pipeline(request, limiter, createWriteStream(tmpPath, { flags: 'wx', mode: 0o600 }))
    if (received !== size) fail('视频上传未完成，请重试')

    return await normalizeAndStoreTopicVideoFile(id, tmpPath, {
      needThumb: !existing.hasThumb,
      commit: commitTopicVideo(existing, { actor }),
    })
  } finally {
    await unlink(tmpPath).catch(() => {})
  }
}

export function getTopicsAgentIndex(searchParams) {
  const getParam = name => (searchParams?.get ? (searchParams.get(name) || '') : (searchParams?.[name] || ''))
  const libraryKind = getParam('libraryKind') || getParam('category')
  const month = getParam('month')
  const member = getParam('member')
  const platform = getParam('platform')
  const typeTag = getParam('typeTag') || getParam('tag')
  const analysisStatus = getParam('analysisStatus') || getParam('status')
  const rawMinLikes = getParam('minLikes')
  const minLikes = rawMinLikes && Number.isFinite(Number(rawMinLikes)) ? Number(rawMinLikes) : undefined
  const q = getParam('q') || getParam('keyword')
  const rawCached = getParam('hasCachedVideo')
  const hasCachedVideo = rawCached === '1' || rawCached === 'true'
    ? true
    : (rawCached === '0' || rawCached === 'false' ? false : undefined)
  const limit = Math.max(1, Math.min(Math.trunc(Number(getParam('limit'))) || 5000, 20000))
  const start = Number(getParam('offset'))
  const offset = Number.isSafeInteger(start) && start > 0 ? start : 0

  const { rows, total } = queryTopicsIndex({
    paginate: true,
    offset,
    libraryKind,
    month,
    member,
    platform,
    typeTag,
    analysisStatus,
    minLikes,
    q,
    hasCachedVideo,
    limit,
  })

  const hasMore = offset + rows.length < total
  return {
    total, offset, limit, hasMore,
    nextOffset: hasMore ? offset + rows.length : null,
    generatedAt: new Date().toISOString(),
    items: rows.map(row => ({
      id: row.id,
      libraryKind: row.libraryKind,
      title: resolveDisplayTopicTitle(row) || row.title,
      rawTitle: row.title,
      platform: row.platform,
      postId: row.postId,
      appDeeplink: row.appDeeplink,
      permanentSearchUrl: row.permanentSearchUrl,
      author: row.author,
      likes: row.likes,
      sourceComments: row.sourceComments,
      sourceViews: row.sourceViews,
      publishedAt: row.publishedAt,
      collectedOn: row.collectedOn,
      month: row.month,
      months: row.months,
      contributors: row.contributors,
      typeTags: row.typeTags,
      longDescription: sanitizeTopicWording(row.longDescription || ''),
      whatItDoes: sanitizeTopicWording(row.whatItDoes || ''),
      whatItTeaches: sanitizeTopicWording(row.whatItTeaches || ''),
      whyItsGood: sanitizeTopicWording(row.whyItsGood || ''),
      spokenAndVisualNotes: sanitizeTopicWording(row.spokenAndVisualNotes || ''),
      toolsMentioned: row.toolsMentioned,
      hashtags: row.hashtags,
      analysisStatus: row.analysisStatus,
      sourceDescription: sanitizeTopicWording(row.sourceDescription || ''),
      topicDescription: sanitizeTopicWording(row.topicDescription || ''),
      reasons: Array.isArray(row.reasons) ? row.reasons.map(r => sanitizeTopicWording(String(r || ''))) : row.reasons,
      tags: row.tags,
      linkedProjectIds: row.linkedProjectIds,
      hasCachedVideo: row.hasCachedVideo,
      mediaStatus: row.mediaStatus,
      url: row.url,
    })),
  }
}

export async function getTopicMediaUrlPayload(topicId, requestOrigin = '') {
  const id = cleanText(topicId, 80)
  if (!id) fail('缺少选题标识')
  const item = await findTopicById(id)
  if (!item) fail('找不到这条选题记录', 404)

  const mediaInfo = await resolveTopicSignedMediaInfo(item, requestOrigin)
  const linkedProjectIds = [...new Set([
    ...(Array.isArray(item.promotedProjectIds) ? item.promotedProjectIds : []),
    item.promotedProjectId,
    ...(Array.isArray(item.projectIds) ? item.projectIds : []),
  ].filter(Boolean))]
  const reasons = Array.isArray(item.recommendations)
    ? item.recommendations.map(r => {
        if (!r?.text) return ''
        const normalizedAuthor = normalizeTopicMemberName(r.author, { id: r.accountId, sourceType: r.sourceType }) || (typeof r.author === 'string' ? r.author.trim() : '')
        return normalizedAuthor ? `${normalizedAuthor}：${r.text}` : r.text
      }).filter(Boolean)
    : []

  return {
    id: item.id,
    hasCachedVideo: mediaInfo.hasCachedVideo,
    mediaStatus: mediaInfo.hasCachedVideo ? 'ready' : (item.mediaStatus || (item.url ? 'link_only' : 'none')),
    downloadUrl: mediaInfo.downloadUrl,
    thumbUrl: mediaInfo.thumbUrl,
    expiresIn: mediaInfo.expiresIn,
    sizeBytes: mediaInfo.sizeBytes,
    sourceUrl: item.resolvedUrl || item.url || '',
    appDeeplink: item.appDeeplink || '',
    permanentSearchUrl: item.permanentSearchUrl || '',
    fallbackVideoUrl: item.videoUrl || '',
    embedUrl: item.embedUrl || '',
    metadata: {
      libraryKind: item.category === '选题' ? 'topic' : 'reference',
      category: item.category,
      title: resolveDisplayTopicTitle(item) || item.title || '',
      rawTitle: item.title || '',
      platform: inferTopicPlatform(item),
      sourcePostId: item.sourcePostId || '',
      postId: item.postId || '',
      author: item.sourceAuthor || '',
      likes: item.likes ?? null,
      sourceComments: item.sourceComments ?? null,
      sourceViews: item.sourceViews ?? null,
      publishedAt: item.publishedAt || '',
      collectedOn: item.collectedOn || '',
      month: item.month || '',
      months: Array.isArray(item.months) ? item.months : [],
      contributors: Array.isArray(item.contributors)
        ? [...new Set(item.contributors.map(c => (typeof c === 'string' ? normalizeTopicMemberName(c) : '')).filter(Boolean))]
        : [],
      duration: item.duration ?? null,
      mediaType: item.mediaType || (item.url ? 'video' : 'original'),
      typeTags: Array.isArray(item.typeTags)
        ? [...new Set(item.typeTags.map(t => normalizeTopicTypeTag(t)).filter(Boolean))]
        : [],
      longDescription: sanitizeTopicWording(item.longDescription || ''),
      whatItDoes: sanitizeTopicWording(item.whatItDoes || ''),
      whatItTeaches: sanitizeTopicWording(item.whatItTeaches || ''),
      whyItsGood: sanitizeTopicWording(item.whyItsGood || ''),
      spokenAndVisualNotes: sanitizeTopicWording(item.spokenAndVisualNotes || ''),
      toolsMentioned: Array.isArray(item.toolsMentioned) ? item.toolsMentioned : [],
      hashtags: Array.isArray(item.hashtags) ? item.hashtags : [],
      analysisStatus: item.analysisStatus || '',
      sourceDescription: sanitizeTopicWording(item.sourceDescription || ''),
      topicDescription: sanitizeTopicWording(item.description || ''),
      angle: sanitizeTopicWording(item.angle || ''),
      meetingDecision: item.meetingDecision || '',
      reasons: reasons.map(r => sanitizeTopicWording(r)),
      tags: Array.isArray(item.tags) ? item.tags : [],
      linkedProjectIds,
    },
  }
}

export async function listPendingTopicEnrichments(input = {}) {
  const maxAttempts = Math.max(1, Math.min(10, Math.trunc(Number(input?.maxAttempts)) || 3))
  const limit = Math.max(1, Math.min(300, Math.trunc(Number(input?.limit)) || 25))
  const includeUnavailable = Boolean(input?.includeUnavailable)
  const includeTopics = Boolean(input?.includeTopics)
  const includeLegacyPendingXhs = Boolean(input?.includeLegacyPendingXhs)
  const onlyMissingSummary = Boolean(input?.onlyMissingSummary)
  const onlyMissingCover = Boolean(input?.onlyMissingCover)
  const onlyNonChineseTitle = Boolean(input?.onlyNonChineseTitle)
  const idFilter = Array.isArray(input?.ids) && input.ids.length > 0
    ? new Set(input.ids.map(v => String(v || '').trim()).filter(Boolean))
    : null

  const { data } = await readJson(path, empty)
  const active = (data.items || []).filter(it => it && !it.deletedAt)

  const ordered = [...active].sort((a, b) => {
    const aw = a.topicSource === 'weekly_hot' ? 1 : 0
    const bw = b.topicSource === 'weekly_hot' ? 1 : 0
    if (aw !== bw) return bw - aw
    return String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
  })

  const candidates = []
  for (const item of ordered) {
    if (idFilter && !idFilter.has(item.id) && !idFilter.has(item.sourcePostId || '')) continue
    if (!includeUnavailable && item.analysisStatus === 'unavailable') continue

    const platform = inferTopicPlatform(item)
    const rawEffectiveUrl = item.resolvedUrl || item.url || ''
    const effectiveUrl = normalizeDouyinModalUrl(rawEffectiveUrl)
    const isNoTokenXhs = platform === 'xiaohongshu' && !hasValidXsecToken(effectiveUrl)
    const isLegacyParkedXhs = isNoTokenXhs && item.analysisStatus === 'pending' && item.topicSource !== 'weekly_hot'
    const canRecoverNoTokenXhsCover = isNoTokenXhs &&
      Boolean(cleanScrapedTitleNoise(item.title || '')) &&
      (item.topicSource === 'weekly_hot' || String(item.collectedOn || '') >= '2026-11-01' || Boolean(input?.includeNoTokenXhs))

    const hasReadableThumb = cloud
      ? Boolean(item.hasThumb || (typeof item.thumbnail === 'string' && item.thumbnail.startsWith('data:image/')))
      : (Boolean(item.hasThumb) && await hasPersistedTopicThumb(item.id))

    const needCover = !hasReadableThumb &&
      Boolean(effectiveUrl) &&
      (!isNoTokenXhs || canRecoverNoTokenXhsCover) &&
      (Number(item.coverFetchAttempts) || 0) < maxAttempts

    const needSummary = (includeTopics || item.category !== '选题') &&
      !String(item.longDescription || '').trim() &&
      item.analysisStatus !== 'failed' &&
      (!isLegacyParkedXhs || includeLegacyPendingXhs) &&
      (Number(item.aiAnalyzeAttempts) || 0) < maxAttempts &&
      Boolean(effectiveUrl || item.title || item.sourceDescription)

    const rawTitle = String(item.title || '')
    const hasTitleNoise = rawTitle !== cleanScrapedTitleNoise(rawTitle)
    const needChineseTitle = (includeTopics || item.category !== '选题') &&
      !item.manuallyEditedBy &&
      !item.manuallyEditedAt &&
      item.analysisStatus !== 'failed' &&
      (Number(item.aiAnalyzeAttempts) || 0) < maxAttempts &&
      (Number(item.titleAnalyzeAttempts) || 0) < maxAttempts &&
      (!hasMeaningfulChineseTitle(rawTitle) || hasTitleNoise) &&
      Boolean(item.longDescription || item.whatItDoes || effectiveUrl || item.sourceDescription)

    let match = needCover || needSummary || needChineseTitle
    if (onlyMissingSummary) match = needSummary
    else if (onlyMissingCover) match = needCover
    else if (onlyNonChineseTitle) match = needChineseTitle
    if (!match) continue

    candidates.push({
      id: item.id,
      sourcePostId: item.sourcePostId || canonicalPostKey(item) || '',
      postId: item.postId || '',
      platform,
      category: item.category,
      topicSource: item.topicSource || '',
      url: item.url || '',
      resolvedUrl: effectiveUrl !== (item.url || '') ? effectiveUrl : (item.resolvedUrl || ''),
      permanentSearchUrl: item.permanentSearchUrl || '',
      collectedOn: item.collectedOn || '',
      title: item.title || '',
      aiTitle: item.aiTitle || '',
      author: item.sourceAuthor || '',
      sourceDescription: item.sourceDescription || '',
      longDescription: item.longDescription || '',
      whatItDoes: item.whatItDoes || '',
      whatItTeaches: item.whatItTeaches || '',
      whyItsGood: item.whyItsGood || '',
      likes: item.likes ?? null,
      publishedAt: item.publishedAt || '',
      hasThumb: hasReadableThumb,
      needCover,
      needSummary,
      needChineseTitle,
    })
  }

  return {
    ok: true,
    totalPending: candidates.length,
    items: candidates.slice(0, limit),
  }
}

export async function applyBatchTopicEnrichments(input = {}) {
  if (!Array.isArray(input?.items) || input.items.length === 0 || input.items.length > 100) {
    fail('每次请提交 1 至 100 条补全记录')
  }
  const incomingRows = input.items
  const preparedCovers = new Map()
  for (let i = 0; i < incomingRows.length; i++) {
    const row = incomingRows[i]
    if (!row || typeof row !== 'object') continue
    const cov = normalizeWeeklyCover(row.cover || row.thumbnail || row.coverUrl || row.cover_url)
    if (cov.bytes || cov.coverUrl) {
      preparedCovers.set(i, cov)
    }
  }

  const pendingDiskCovers = []
  const pendingUrlFetches = []
  const postKeyByTopicId = new Map()
  const alreadyConfirmedCoverIds = new Set()
  const unmatchedKeys = []

  const writeRes = await runWrite(async () => {
    const { data, etag } = await readJson(path, empty, true)
    const byId = new Map()
    const byPostKey = new Map()
    for (const it of data.items || []) {
      if (!it || it.deletedAt) continue
      byId.set(it.id, it)
      const k = it.sourcePostId || canonicalPostKey(it)
      if (k && !byPostKey.has(k)) byPostKey.set(k, it)
    }

    let updated = 0
    let titlesUpdated = 0
    let summariesUpdated = 0
    let cloudCoversSaved = 0
    let skipped = 0
    const updatedIds = []
    const matchedIds = new Set()

    for (let idx = 0; idx < incomingRows.length; idx++) {
      const row = incomingRows[idx]
      if (!row || typeof row !== 'object') { skipped++; continue }
      const rowId = cleanText(row.id, 80)
      const rowKey = cleanText(row.sourcePostId || row.source_post_id, 160)
      const item = (rowId && byId.get(rowId)) || (rowKey && byPostKey.get(rowKey)) || null
      if (!item || item.deletedAt) {
        if (rowId) unmatchedKeys.push(rowId)
        if (rowKey) unmatchedKeys.push(rowKey)
        skipped++
        continue
      }
      matchedIds.add(item.id)
      const itemPostKey = item.sourcePostId || canonicalPostKey(item) || rowKey || ''
      if (itemPostKey) postKeyByTopicId.set(item.id, itemPostKey)

      let itemChanged = false
      const forceTitle = Boolean(row.forceTitle)
      const forceSummary = Boolean(row.forceSummary)
      const isFormalTopic = item.category === '选题'
      const isManuallyEdited = Boolean(item.manuallyEditedBy) || Boolean(item.manuallyEditedAt)
      const isProtectedTitle = isFormalTopic || isManuallyEdited
      const allowTopicEnrichment = Boolean(row.allowTopicEnrichment)

      const candResolved = normalizeDouyinModalUrl(cleanText(row.resolvedUrl || row.resolved_url, 2048))
      if (candResolved && isSafePublicUrl(candResolved) && candResolved !== item.resolvedUrl) {
        const candKey = canonicalPostKey({ url: candResolved })
        const curKey = item.sourcePostId || canonicalPostKey(item)
        const curHostPlat = inferPlatformFromUrlHost(item.resolvedUrl || item.url || '') || inferTopicPlatform(item)
        const candHostPlat = inferPlatformFromUrlHost(candResolved)
        const keyMatchesStrictly = curKey
          ? (Boolean(candKey) && candKey === curKey)
          : (Boolean(candHostPlat) && Boolean(curHostPlat) && candHostPlat === curHostPlat)
        if (keyMatchesStrictly) {
          item.resolvedUrl = candResolved
          itemChanged = true
        }
      }

      // 1) 始终清理非受保护参考卡片标题尾部的“查看翻译”等采集噪音
      if (typeof item.title === 'string' && !isProtectedTitle) {
        const cleanedExisting = cleanScrapedTitleNoise(item.title)
        if (cleanedExisting !== item.title) {
          item.title = cleanedExisting
          itemChanged = true
        }
      }

      // 2) 中文标题升级（严格保护正式选题与人工编辑过的标题，即使传 forceTitle 也绝不越权改写 title 或 aiTitle）
      const candidateTitle = cleanScrapedTitleNoise(cleanText(row.title || row.aiTitle || row.ai_title, 300))
      if (!isProtectedTitle && candidateTitle && hasMeaningfulChineseTitle(candidateTitle)) {
        if (item.aiTitle !== candidateTitle) {
          item.aiTitle = candidateTitle
          itemChanged = true
        }
        const canUpgradeTitle = forceTitle || !item.title || isPlaceholderShareTitle(item.title) || !hasMeaningfulChineseTitle(item.title)
        if (canUpgradeTitle && item.title !== candidateTitle) {
          const prevTitle = cleanScrapedTitleNoise(item.title || '')
          if (prevTitle && !isPlaceholderShareTitle(prevTitle) && !item.sourceDescription) {
            item.sourceDescription = prevTitle
          }
          item.title = candidateTitle
          titlesUpdated++
          itemChanged = true
        }
      }

      // 3) 原帖文案与时长补齐（正式选题默认不注入参考原帖 AI 拆解字段，仅补齐时长与封面）
      if (!isFormalTopic || allowTopicEnrichment) {
        const nextSrcDesc = sanitizeTopicWording(cleanText(row.sourceDescription || row.source_description, 2000))
        if (nextSrcDesc && !item.sourceDescription && nextSrcDesc !== item.title) {
          item.sourceDescription = nextSrcDesc
          itemChanged = true
        }
      }
      const rawDur = Number(row.duration ?? row.duration_sec)
      if (Number.isFinite(rawDur) && rawDur > 0 && !item.duration) {
        item.duration = Math.round(rawDur)
        itemChanged = true
      }

      // 4) AI 看片一段话总结与三段拆解、标签、工具词（正式选题默认拒绝自动覆写/污染，除非显式传 allowTopicEnrichment: true）
      if (!isFormalTopic || allowTopicEnrichment) {
        const nextLong = sanitizeTopicWording(cleanText(row.longDescription || row.long_description, 3000))
        const nextWhatDoes = sanitizeTopicWording(cleanText(row.whatItDoes || row.what_it_does, 1000))
        const nextWhatTeaches = sanitizeTopicWording(cleanText(row.whatItTeaches || row.what_it_teaches, 1000))
        const nextWhyGood = sanitizeTopicWording(cleanText(row.whyItsGood || row.why_its_good, 1000))
        const nextNotes = sanitizeTopicWording(cleanText(row.spokenAndVisualNotes || row.spoken_and_visual_notes, 2000))
        const nextTypeTags = normalizeTopicTypeTags(row.typeTags || row.type_tags)
        const rawTools = row.toolsMentioned ?? row.tools_mentioned
        const nextTools = Array.isArray(rawTools)
          ? [...new Set(rawTools.map(t => cleanText(String(t || ''), 48)).filter(Boolean))].slice(0, 16)
          : []
        const rawHashtags = row.hashtags
        const nextHashtags = Array.isArray(rawHashtags)
          ? [...new Set(rawHashtags.map(h => cleanText(String(h || ''), 60)).filter(Boolean))].slice(0, 20)
          : []

        const hadLongBefore = Boolean(String(item.longDescription || '').trim())
        if (nextLong && (forceSummary || !item.longDescription)) {
          item.longDescription = nextLong
          summariesUpdated++
          itemChanged = true
        }
        if (nextWhatDoes && (forceSummary || !item.whatItDoes)) {
          item.whatItDoes = nextWhatDoes
          itemChanged = true
        }
        if (nextWhatTeaches && (forceSummary || !item.whatItTeaches)) {
          item.whatItTeaches = nextWhatTeaches
          itemChanged = true
        }
        if (nextWhyGood && (forceSummary || !item.whyItsGood)) {
          item.whyItsGood = nextWhyGood
          itemChanged = true
        }
        if (nextNotes && (forceSummary || !item.spokenAndVisualNotes)) {
          item.spokenAndVisualNotes = nextNotes
          itemChanged = true
        }
        const hasExplicitManualTags = isManuallyEdited && Array.isArray(item.typeTags)
        const canUpgradeSeededFavoriteTags = Boolean(item.favoriteTheme && !hadLongBefore && !isManuallyEdited)
        if (nextTypeTags.length > 0 && !hasExplicitManualTags && (forceSummary || !Array.isArray(item.typeTags) || item.typeTags.length === 0 || canUpgradeSeededFavoriteTags)) {
          item.typeTags = nextTypeTags
          itemChanged = true
        }
        if (nextTools.length > 0) {
          const mergedTools = [...new Set([...(item.toolsMentioned || []), ...nextTools])].slice(0, 16)
          if (mergedTools.length !== (item.toolsMentioned?.length || 0)) {
            item.toolsMentioned = mergedTools
            itemChanged = true
          }
        }
        if (nextHashtags.length > 0) {
          const mergedHt = [...new Set([...(item.hashtags || []), ...nextHashtags])].slice(0, 20)
          if (mergedHt.length !== (item.hashtags?.length || 0)) {
            item.hashtags = mergedHt
            itemChanged = true
          }
        }

        const rawStatus = cleanText(row.analysisStatus || row.analysis_status, 32)
        const effectiveStatus = item.longDescription
          ? 'analyzed'
          : (['analyzed', 'pending', 'unavailable', 'failed'].includes(rawStatus) ? rawStatus : '')
        if (effectiveStatus && item.analysisStatus !== effectiveStatus) {
          item.analysisStatus = effectiveStatus
          itemChanged = true
        }
        const nextBasis = cleanText(row.analysisBasis || row.analysis_basis, 48)
        if (nextBasis && (forceSummary || !item.analysisBasis)) {
          item.analysisBasis = nextBasis
          itemChanged = true
        }

        if (item.longDescription && item.aiAnalyzeAttempts) {
          delete item.aiAnalyzeAttempts
          itemChanged = true
        } else if (row.aiAnalyzeFailed === true && !item.longDescription) {
          item.aiAnalyzeAttempts = (Number(item.aiAnalyzeAttempts) || 0) + 1
          itemChanged = true
        }

        if (!isProtectedTitle) {
          if (hasMeaningfulChineseTitle(item.title || '') && item.titleAnalyzeAttempts) {
            delete item.titleAnalyzeAttempts
            itemChanged = true
          } else if ((row.titleAnalyzeFailed === true || row.aiAnalyzeFailed === true) && !hasMeaningfulChineseTitle(item.title || '')) {
            item.titleAnalyzeAttempts = (Number(item.titleAnalyzeAttempts) || 0) + 1
            itemChanged = true
          }
        }
      }

      // 5) 封面补齐（DataURL 或有效公网 URL）
      const cov = preparedCovers.get(idx)
      const forceCover = Boolean(row.forceCover)
      const hasReadableNow = cloud
        ? Boolean(item.hasThumb)
        : (Boolean(item.hasThumb) && await hasPersistedTopicThumb(item.id))
      let scheduledAsyncCover = false
      if (cov && hasReadableNow && !forceCover) {
        alreadyConfirmedCoverIds.add(item.id)
      }
      if (cov && (forceCover || !hasReadableNow)) {
        if (cov.bytes) {
          if (cloud) {
            item.thumbnail = cov.dataUrl
            item.hasThumb = true
            item.thumbUpdatedAt = Date.now()
            delete item.coverFetchAttempts
            if (isTosEnabled()) item.thumbKey = topicThumbObjectKey(item.id)
            alreadyConfirmedCoverIds.add(item.id)
            cloudCoversSaved++
            itemChanged = true
          } else {
            pendingDiskCovers.push({ id: item.id, bytes: cov.bytes })
            scheduledAsyncCover = true
          }
        } else if (cov.coverUrl) {
          if (cloud) {
            item.thumbnail = cov.coverUrl
            alreadyConfirmedCoverIds.add(item.id)
            cloudCoversSaved++
            itemChanged = true
          } else {
            pendingUrlFetches.push({ id: item.id, coverUrl: cov.coverUrl })
            scheduledAsyncCover = true
          }
        }
      } else if (row.coverFetchFailed === true && !hasReadableNow) {
        item.coverFetchAttempts = (Number(item.coverFetchAttempts) || 0) + 1
        itemChanged = true
      }

      if (itemChanged) {
        updated++
        updatedIds.push(item.id)
      } else if (!scheduledAsyncCover) {
        skipped++
      }
    }

    if (updated > 0) {
      data.revision++
      await writeJson(path, data, etag)
    }
    return { updated, titlesUpdated, summariesUpdated, cloudCoversSaved, skipped, updatedIds }
  })

  let coversSaved = 0
  let asyncCoverOnlyFailures = 0
  const finalUpdatedIds = new Set(writeRes.updatedIds)
  const finalSavedCoverIds = new Set(alreadyConfirmedCoverIds)
  const finalFailedCoverIds = []
  if (!cloud && (pendingDiskCovers.length > 0 || pendingUrlFetches.length > 0)) {
    const savedCoverMetaById = new Map()
    const attemptedDiskIds = new Set(pendingDiskCovers.map(x => x.id))
    const attemptedUrlIds = new Set(pendingUrlFetches.map(x => x.id))
    const attemptedCoverIds = new Set([...attemptedDiskIds, ...attemptedUrlIds])
    for (let i = 0; i < pendingDiskCovers.length; i += 6) {
      await Promise.all(pendingDiskCovers.slice(i, i + 6).map(async ({ id, bytes }) => {
        try {
          await saveFavoriteCover(id, bytes)
          if (await hasPersistedTopicThumb(id)) {
            savedCoverMetaById.set(id, await buildSavedThumbPreviewMeta(id, bytes))
          }
        } catch {}
      }))
    }
    for (let i = 0; i < pendingUrlFetches.length; i += 4) {
      await Promise.all(pendingUrlFetches.slice(i, i + 4).map(async ({ id, coverUrl }) => {
        try {
          const ok = await captureTopicThumbnail(id, { thumbnail: coverUrl, videoUrl: '' })
          if (ok && await hasPersistedTopicThumb(id)) {
            savedCoverMetaById.set(id, await buildSavedThumbPreviewMeta(id))
          }
        } catch {}
      }))
    }
    const uniqueIds = [...savedCoverMetaById.keys()]
    const savedSet = new Set(uniqueIds)
    for (const id of uniqueIds) finalSavedCoverIds.add(id)
    const failedCoverIds = [...attemptedCoverIds].filter(id => !savedSet.has(id))
    finalFailedCoverIds.push(...failedCoverIds)
    const failedUrlOnlyIds = [...attemptedUrlIds].filter(id => !savedSet.has(id) && !attemptedDiskIds.has(id))
    asyncCoverOnlyFailures = failedCoverIds.filter(id => !finalUpdatedIds.has(id)).length
    coversSaved = uniqueIds.length
    for (const id of uniqueIds) finalUpdatedIds.add(id)

    if (uniqueIds.length > 0 || failedUrlOnlyIds.length > 0) {
      await runWrite(async () => {
        const latest = await readJson(path, empty, true)
        let changed = false
        const nowMs = Date.now()
        for (const id of uniqueIds) {
          const target = latest.data.items.find(r => r.id === id && !r.deletedAt)
          if (!target) continue
          const meta = savedCoverMetaById.get(id)
          target.hasThumb = true
          if (isTosEnabled()) target.thumbKey = topicThumbObjectKey(id)
          target.thumbUpdatedAt = nowMs
          if (meta?.thumbPreview) {
            target.thumbPreview = meta.thumbPreview
            delete target.thumbPreviewUnrecoverable
          }
          if (meta?.thumbAspect) target.thumbAspect = meta.thumbAspect
          delete target.fallbackThumbOwnerId
          delete target.coverFetchAttempts
          if (typeof target.thumbnail === 'string' && !target.thumbnail.startsWith('data:')) {
            delete target.thumbnail
          }
          const hasCoreNow = Boolean(target.title && target.sourceAuthor && (target.likes != null || target.publishedAt || target.publishedLabel))
          if (hasCoreNow && target.parseStatus === 'partial') {
            target.parseStatus = 'done'
          }
          changed = true
        }
        // 仅外链下载失败计入 coverFetchAttempts；客户端已抓到 DataURL 但服务端存储瞬断时不扣减重试额度，交由重传队列持续回传
        for (const failId of failedUrlOnlyIds) {
          const target = latest.data.items.find(r => r.id === failId && !r.deletedAt)
          if (!target || target.hasThumb) continue
          target.coverFetchAttempts = (Number(target.coverFetchAttempts) || 0) + 1
          changed = true
        }
        if (changed) {
          latest.data.revision++
          await writeJson(path, latest.data, latest.etag)
        }
      })
    }
  }

  const savedCoverIdsList = [...finalSavedCoverIds]
  const savedCoverPostIdsList = [...new Set(savedCoverIdsList.map(id => postKeyByTopicId.get(id)).filter(Boolean))]
  const failedCoverPostIdsList = [...new Set(finalFailedCoverIds.map(id => postKeyByTopicId.get(id)).filter(Boolean))]

  return {
    ok: true,
    updated: finalUpdatedIds.size,
    titlesUpdated: writeRes.titlesUpdated,
    summariesUpdated: writeRes.summariesUpdated,
    coversSaved: writeRes.cloudCoversSaved + coversSaved,
    skipped: writeRes.skipped + asyncCoverOnlyFailures,
    savedCoverIds: savedCoverIdsList,
    savedCoverPostIds: savedCoverPostIdsList,
    failedCoverIds: finalFailedCoverIds,
    failedCoverPostIds: failedCoverPostIdsList,
    ...(unmatchedKeys.length > 0 ? { unmatchedKeys: [...new Set(unmatchedKeys)] } : {}),
  }
}

export async function healTopicCoversAndPreviews(input = {}) {
  if (cloud) return { ok: true, scanned: 0, updated: 0, migratedToTos: 0, healedHasThumb: 0, clearedGhostThumbs: 0, previewsGenerated: 0, remaining: 0 }
  const limit = Math.max(1, Math.min(500, Math.trunc(Number(input?.limit)) || 150))
  const migrateLocalToTos = input?.migrateLocalToTos !== false
  const generatePreviews = input?.generatePreviews !== false
  const tosActive = isTosEnabled()

  const [{ data }, localThumbIds, actualTosKeys] = await Promise.all([
    readJson(path, empty),
    listLocalTopicThumbIds(),
    tosActive ? listTosTopicThumbKeys() : Promise.resolve(null),
  ])
  const active = (data.items || []).filter(it => it && !it.deletedAt)

  function classifyHealNeed(it, localSet, tosSet) {
    const hasLocalFile = Boolean(it?.id && localSet.has(it.id))
    const hasInlineData = typeof it?.thumbnail === 'string' && it.thumbnail.startsWith('data:image/')
    const expectedTosKey = it?.id ? topicThumbObjectKey(it.id) : ''
    const existsInTosNow = Boolean(tosActive && tosSet && expectedTosKey && tosSet.has(expectedTosKey))
    const isGhostInTos = Boolean(
      tosActive &&
      tosSet &&
      !hasLocalFile &&
      !hasInlineData &&
      (it.hasThumb || it.thumbKey) &&
      !existsInTosNow
    )
    if (isGhostInTos) return { item: it, priority: 0 }
    const needsTosFlagHeal = Boolean(
      existsInTosNow && (!it.hasThumb || it.thumbKey !== expectedTosKey)
    )
    const needsMigration = migrateLocalToTos && (
      (hasLocalFile && (!it.hasThumb || (tosActive && (!it.thumbKey || (tosSet && !existsInTosNow))))) ||
      hasInlineData
    )
    const hasPotentialCover = Boolean(
      (tosActive && tosSet ? existsInTosNow : (it.hasThumb || it.thumbKey)) ||
      hasLocalFile ||
      hasInlineData
    )
    const needsPreview = generatePreviews &&
      hasPotentialCover &&
      !it.thumbPreviewUnrecoverable &&
      (!it.thumbPreview || !it.thumbAspect)
    if (!needsTosFlagHeal && !needsMigration && !needsPreview) return null
    return { item: it, priority: (needsMigration || needsTosFlagHeal) ? 0 : 1 }
  }

  const candidates = []
  for (const it of active) {
    const entry = classifyHealNeed(it, localThumbIds, actualTosKeys)
    if (entry) candidates.push(entry)
  }
  candidates.sort((a, b) => a.priority - b.priority || String(b.item.createdAt || '').localeCompare(String(a.item.createdAt || '')))
  const slice = candidates.slice(0, limit).map(x => x.item)

  const patches = new Map()
  let migratedToTos = 0
  let healedHasThumb = 0
  let clearedGhostThumbs = 0
  let previewsGenerated = 0

  for (let i = 0; i < slice.length; i += 6) {
    await Promise.all(slice.slice(i, i + 6).map(async it => {
      const id = it.id
      const expectedTosKey = topicThumbObjectKey(id)
      const existsInTosNow = Boolean(tosActive && actualTosKeys && actualTosKeys.has(expectedTosKey))
      const needsPreviewNow = Boolean(
        generatePreviews && (!it.thumbPreview || !it.thumbAspect) && !it.thumbPreviewUnrecoverable
      )
      let bytes = null
      let migratedNow = false
      let confirmedPersisted = false
      let authoritativeGhost = false
      let forcePreviewUnrecoverable = false
      let stripInlineData = false

      const hadLocalFileEntry = localThumbIds.has(id)
      const localBytes = hadLocalFileEntry ? await readLocalTopicThumbBytes(id) : null
      if (hadLocalFileEntry && !localBytes) {
        await removeCorruptLocalTopicThumb(id)
        localThumbIds.delete(id)
      }
      if (localBytes) {
        bytes = localBytes
        if (tosActive) {
          const alreadyInTos = actualTosKeys ? actualTosKeys.has(expectedTosKey) : await hasPersistedTopicThumb(id)
          if (!alreadyInTos || !it.thumbKey) {
            try {
              await saveFavoriteCover(id, localBytes)
              if (await hasPersistedTopicThumb(id)) {
                actualTosKeys?.add(expectedTosKey)
                migratedNow = true
                confirmedPersisted = true
              }
            } catch {}
          } else {
            ensureTosTopicThumbIndexed(id, localBytes.length)
            confirmedPersisted = true
          }
        } else {
          confirmedPersisted = true
        }
      } else {
        if (typeof it.thumbnail === 'string' && it.thumbnail.startsWith('data:image/')) {
          const cov = normalizeWeeklyCover(it.thumbnail)
          if (cov.bytes) {
            bytes = cov.bytes
            try {
              await saveFavoriteCover(id, cov.bytes)
              confirmedPersisted = await hasPersistedTopicThumb(id)
              if (confirmedPersisted) {
                actualTosKeys?.add(expectedTosKey)
                stripInlineData = true
                if (tosActive && !it.thumbKey) migratedNow = true
              }
            } catch {}
          } else {
            patches.set(id, { _deleteInlineThumb: true, thumbPreviewUnrecoverable: true })
            return
          }
        }
        if (!bytes && (it.hasThumb || it.thumbKey || existsInTosNow)) {
          if (tosActive) {
            if (actualTosKeys) {
              if (!existsInTosNow) {
                // 仅当完整列举成功且权威确认桶内不存在该对象、同时无本地文件与内联图时，才判定为幽灵封面
                confirmedPersisted = false
                authoritativeGhost = true
              } else {
                confirmedPersisted = true
                ensureTosTopicThumbIndexed(id)
                if (needsPreviewNow) {
                  const probe = await probeTosTopicThumbBytes(id)
                  if (probe.status === 'ok') {
                    bytes = probe.bytes
                    ensureTosTopicThumbIndexed(id, bytes.length)
                  } else if (probe.status === 'corrupt') {
                    forcePreviewUnrecoverable = true
                  }
                }
              }
            } else {
              // 列举失败/503/截断降级模式下保守保护现有 hasThumb/thumbKey，绝不因网络瞬断误清正常封面
              confirmedPersisted = Boolean(it.hasThumb || it.thumbKey)
              if (needsPreviewNow) {
                const probe = await probeTosTopicThumbBytes(id)
                if (probe.status === 'ok') {
                  bytes = probe.bytes
                  confirmedPersisted = true
                  ensureTosTopicThumbIndexed(id, bytes.length)
                } else if (probe.status === 'corrupt') {
                  forcePreviewUnrecoverable = true
                }
              }
            }
          } else {
            // 纯本地磁盘模式：上方已确认无合法本地缩略图文件，属于悬空标记
            confirmedPersisted = false
            authoritativeGhost = true
          }
        }
      }

      if (authoritativeGhost && !confirmedPersisted && !bytes) {
        if (it.hasThumb || it.thumbKey) {
          clearStaleTopicThumbIndex(id)
          clearedGhostThumbs++
          patches.set(id, {
            hasThumb: false,
            _deleteThumbKey: true,
            _deleteThumbPreview: true,
            _resetCoverAttempts: true,
          })
        }
        return
      }

      let meta = null
      let previewAttempted = false
      if (generatePreviews && bytes && (!it.thumbPreview || !it.thumbAspect)) {
        previewAttempted = true
        meta = await buildThumbPreviewMeta(bytes).catch(() => null)
      }

      const patch = {}
      if (stripInlineData) patch._deleteInlineThumb = true
      if (confirmedPersisted && !it.hasThumb) {
        patch.hasThumb = true
        if (!it.thumbUpdatedAt) patch.thumbUpdatedAt = Date.now()
        healedHasThumb++
      }
      if (confirmedPersisted && tosActive && it.thumbKey !== expectedTosKey) {
        patch.thumbKey = expectedTosKey
      }
      if (migratedNow) {
        patch.thumbUpdatedAt = Date.now()
        migratedToTos++
      }
      if (meta?.thumbPreview && it.thumbPreview !== meta.thumbPreview) {
        patch.thumbPreview = meta.thumbPreview
        patch._clearUnrecoverable = true
        previewsGenerated++
      } else if ((previewAttempted || forcePreviewUnrecoverable) && !it.thumbPreview && !meta?.thumbPreview) {
        patch.thumbPreviewUnrecoverable = true
      }
      if (meta?.thumbAspect && it.thumbAspect !== meta.thumbAspect) {
        patch.thumbAspect = meta.thumbAspect
      }
      if (Object.keys(patch).length > 0) {
        patches.set(id, patch)
      }
    }))
  }

  if (patches.size > 0) {
    await runWrite(async () => {
      const latest = await readJson(path, empty, true)
      let changed = false
      for (const [id, patch] of patches.entries()) {
        const target = latest.data.items.find(r => r.id === id && !r.deletedAt)
        if (!target) continue
        const {
          _deleteInlineThumb,
          _deleteThumbKey,
          _deleteThumbPreview,
          _resetCoverAttempts,
          _clearUnrecoverable,
          ...restPatch
        } = patch
        Object.assign(target, restPatch)
        if (_deleteThumbKey) delete target.thumbKey
        if (_deleteThumbPreview) {
          delete target.thumbPreview
          delete target.thumbAspect
          delete target.thumbPreviewUnrecoverable
        }
        if (_resetCoverAttempts) delete target.coverFetchAttempts
        if (_clearUnrecoverable) delete target.thumbPreviewUnrecoverable
        if (_deleteInlineThumb && typeof target.thumbnail === 'string' && target.thumbnail.startsWith('data:')) {
          delete target.thumbnail
        }
        if (target.hasThumb) {
          delete target.coverFetchAttempts
          if (typeof target.thumbnail === 'string' && target.thumbnail.startsWith('data:')) {
            delete target.thumbnail
          }
          const hasCoreNow = Boolean(target.title && target.sourceAuthor && (target.likes != null || target.publishedAt || target.publishedLabel))
          if (hasCoreNow && target.parseStatus === 'partial') {
            target.parseStatus = 'done'
          }
        }
        changed = true
      }
      if (changed) {
        latest.data.revision++
        await writeJson(path, latest.data, latest.etag)
      }
    })
  }

  let remaining = 0
  const [{ data: afterData }, afterLocalIds] = await Promise.all([
    readJson(path, empty),
    listLocalTopicThumbIds(),
  ])
  for (const it of (afterData.items || [])) {
    if (!it || it.deletedAt) continue
    if (classifyHealNeed(it, afterLocalIds, actualTosKeys)) remaining++
  }

  return {
    ok: true,
    scanned: slice.length,
    updated: patches.size,
    migratedToTos,
    healedHasThumb,
    clearedGhostThumbs,
    previewsGenerated,
    remaining,
  }
}
