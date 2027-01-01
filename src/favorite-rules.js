// 按北京时间的自然月计算，十月从七月一日开始。
export function favoriteStart(today) {
  const [year, month] = today.split('-').map(Number)
  return new Date(Date.UTC(year, month - 4, 1)).toISOString().slice(0, 10)
}

export function normalizeDouyinModalUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return rawUrl || ''
  try {
    const url = new URL(rawUrl.trim())
    if (/(^|\.)(?:ies)?douyin\.com$/i.test(url.hostname) && !/\/(?:video|note)\/\d+(?:\/|$)/i.test(url.pathname)) {
      const modalId = url.searchParams.get('modal_id')
      if (/^\d{15,21}$/.test(modalId || '')) {
        return `https://www.douyin.com/video/${modalId}`
      }
    }
  } catch {}
  return rawUrl.trim()
}

export function favoriteKey(item) {
  if (!item) return ''
  for (const raw of [item.resolvedUrl, item.url]) {
    if (!raw) continue
    let url
    try { url = new URL(raw) } catch { continue }
    const host = url.hostname.replace(/^(?:www|m|mobile)\./i, '').toLowerCase()
    if (/(^|\.)(?:ies)?douyin\.com$/.test(url.hostname)) {
      const id = url.pathname.match(/\/(?:video|note)\/(\d+)(?:\/|$)/)?.[1] || url.searchParams.get('modal_id')
      if (/^\d{15,21}$/.test(id)) return 'douyin:' + id
    }
    if (/(^|\.)xiaohongshu\.com$/.test(url.hostname)) {
      const id = url.pathname.match(/^\/(?:explore|discovery\/item|search_result|note|user\/profile\/[^/]+)\/([a-f0-9]{24})(?:\/|$)/i)?.[1]
      if (id) return 'xiaohongshu:' + id.toLowerCase()
    }
    if (host === 'youtu.be') {
      const id = url.pathname.match(/^\/([A-Za-z0-9_-]{11})(?:\/|$)/)?.[1]
      if (id) return 'youtube:' + id
    }
    if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
      const id = url.searchParams.get('v') || url.pathname.match(/^\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})(?:\/|$)/)?.[1]
      if (id && /^[A-Za-z0-9_-]{11}$/.test(id)) return 'youtube:' + id
    }
  }
  let detectedUrlPlat = ''
  let hasNonMatchingUrlHost = false
  for (const raw of [item.resolvedUrl, item.url]) {
    if (typeof raw !== 'string' || !raw.trim()) continue
    let parsedHost = ''
    try { parsedHost = new URL(raw).hostname } catch { continue }
    if (!parsedHost) continue
    const plat = inferKnownUrlPlatform(raw)
    if (!plat) {
      hasNonMatchingUrlHost = true
      break
    }
    if (!detectedUrlPlat) detectedUrlPlat = plat
    else if (detectedUrlPlat !== plat) {
      hasNonMatchingUrlHost = true
      break
    }
  }
  if (!hasNonMatchingUrlHost && typeof item.sourcePostId === 'string') {
    const matched = item.sourcePostId.trim().match(/^(douyin:\d{15,21}|xiaohongshu:[\da-f]{24}|youtube:[A-Za-z0-9_-]{11})$/i)?.[1]
    if (matched) {
      const idx = matched.indexOf(':')
      const spPlat = matched.slice(0, idx).toLowerCase()
      const spId = spPlat === 'xiaohongshu' ? matched.slice(idx + 1).toLowerCase() : matched.slice(idx + 1)
      if (!detectedUrlPlat || detectedUrlPlat === spPlat) {
        return `${spPlat}:${spId}`
      }
    }
  }
  if (!hasNonMatchingUrlHost && detectedUrlPlat) {
    const fallbackRaw = typeof item.sourcePostId === 'string' && item.sourcePostId.trim() && !item.sourcePostId.includes(':')
      ? item.sourcePostId.trim()
      : (typeof item.postId === 'string' ? item.postId.trim() : '')
    if (detectedUrlPlat === 'douyin' && /^\d{15,21}$/.test(fallbackRaw)) return 'douyin:' + fallbackRaw
    if (detectedUrlPlat === 'xiaohongshu' && /^[\da-f]{24}$/i.test(fallbackRaw)) return 'xiaohongshu:' + fallbackRaw.toLowerCase()
    if (detectedUrlPlat === 'youtube' && /^[A-Za-z0-9_-]{11}$/.test(fallbackRaw)) return 'youtube:' + fallbackRaw
  }
  return ''
}

export function instagramCode(url) {
  if (typeof url !== 'string' || !url) return undefined
  return url.match(/^https?:\/\/(?:(?:www|m)\.)?instagram\.com\/(?:[\w.]+\/)?(?:reels?|p|tv)\/([\w-]{5,24})(?:[/?#]|$)/i)?.[1]
}

function normalizeBilibiliVideoId(rawId) {
  if (typeof rawId !== 'string' || !rawId) return ''
  const [vid, pagePart] = rawId.trim().split(':')
  const pageSuffix = pagePart && /^p([2-9]|\d{2,})$/i.test(pagePart) ? ':p' + pagePart.slice(1) : ''
  if (/^bv[A-Za-z0-9]{10}$/i.test(vid)) return 'BV' + vid.slice(2) + pageSuffix
  if (/^av\d+$/i.test(vid)) return 'av' + vid.slice(2) + pageSuffix
  return ''
}

function stripRepoGitSuffix(rawSlug) {
  return String(rawSlug || '').trim().replace(/\/+$/, '').replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase()
}

// 统一提取开源项目 owner/repo 跨渠道唯一标识（支持 GitHub 与 HelloGitHub 跨站识别同一仓库）。
export function openSourceRepoSlug(input) {
  const item = typeof input === 'string' ? { url: input } : input
  if (!item || typeof item !== 'object') return ''
  const reservedGh = new Set(['trending', 'topics', 'search', 'explore', 'orgs', 'settings', 'login', 'signup', 'marketplace', 'features', 'notifications', 'pulls', 'issues', 'sponsors', 'collections', 'events', 'about', 'pricing'])
  for (const raw of [item.resolvedUrl, item.url, item.permanentSearchUrl]) {
    if (typeof raw !== 'string' || !raw) continue
    let u
    try { u = new URL(raw) } catch { continue }
    const host = u.hostname.replace(/^(?:www|m|mobile)\./i, '').toLowerCase()
    if (host === 'github.com') {
      const segs = u.pathname.split('/').filter(Boolean)
      if (segs.length >= 2 && !reservedGh.has(segs[0].toLowerCase())) {
        const owner = segs[0].toLowerCase()
        const repo = stripRepoGitSuffix(segs[1])
        if (/^[\w.-]+$/.test(owner) && /^[\w.-]+$/.test(repo)) return `${owner}/${repo}`
      }
    }
    if (host === 'hellogithub.com' || host.endsWith('.hellogithub.com')) {
      const m = u.pathname.match(/^\/repository\/([\w.-]+)\/([\w.-]+)(?:\/|$)/i)
      if (m) {
        const owner = m[1].toLowerCase()
        const repo = stripRepoGitSuffix(m[2])
        if (/^[\w.-]+$/.test(owner) && /^[\w.-]+$/.test(repo)) return `${owner}/${repo}`
      }
    }
  }
  for (const rawId of [item.sourcePostId, item.postId]) {
    if (typeof rawId !== 'string' || !rawId.trim()) continue
    const m = rawId.trim().match(/^(?:(?:github|hellogithub):)?([\w.-]+)\/([\w.-]+)\/?$/i)
    if (m) {
      const plat = normalizePlatformAlias(item.platform || item.sourcePlatform || (rawId.includes(':') ? rawId.split(':')[0] : ''))
      if (rawId.toLowerCase().startsWith('github:') || rawId.toLowerCase().startsWith('hellogithub:') || plat === 'github' || plat === 'hellogithub') {
        const owner = m[1].toLowerCase()
        const repo = stripRepoGitSuffix(m[2])
        if (/^[\w.-]+$/.test(owner) && /^[\w.-]+$/.test(repo)) return `${owner}/${repo}`
      }
    }
  }
  return ''
}

function normalizePlatformAlias(raw) {
  const clean = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (clean === 'xiaohongshu' || clean === 'xhs' || clean === 'red' || clean === '小红书') return 'xiaohongshu'
  if (clean === 'douyin' || clean === 'dy' || clean === '抖音') return 'douyin'
  if (clean === 'bilibili' || clean === 'bili' || clean === 'b站' || clean === '哔哩哔哩') return 'bilibili'
  if (clean === 'x' || clean === 'twitter' || clean === '推特') return 'x'
  if (clean === 'tiktok' || clean === 'tt') return 'tiktok'
  if (clean === 'instagram' || clean === 'ins' || clean === 'ig') return 'instagram'
  if (clean === 'youtube' || clean === 'yt' || clean === '油管') return 'youtube'
  if (clean === 'github' || clean === 'gh' || clean === 'github周榜') return 'github'
  if (clean === 'hellogithub' || clean === 'hgh' || clean === 'hello-github') return 'hellogithub'
  return clean
}

function inferKnownUrlPlatform(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return ''
  try {
    const host = new URL(rawUrl).hostname.replace(/^(?:www|m|mobile)\./i, '').toLowerCase()
    if (host === 'x.com' || host.endsWith('.x.com') || host === 'twitter.com' || host.endsWith('.twitter.com') || host === 't.co') return 'x'
    if (host === 'tiktok.com' || host.endsWith('.tiktok.com')) return 'tiktok'
    if (host === 'instagram.com' || host.endsWith('.instagram.com') || host === 'instagr.am') return 'instagram'
    if (host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be') return 'youtube'
    if (host === 'hellogithub.com' || host.endsWith('.hellogithub.com')) return 'hellogithub'
    if (host === 'github.com' || host.endsWith('.github.com')) return 'github'
    if (host === 'xiaohongshu.com' || host.endsWith('.xiaohongshu.com') || host === 'xhslink.com' || host.endsWith('.xhslink.com')) return 'xiaohongshu'
    if (host === 'douyin.com' || host.endsWith('.douyin.com') || host === 'iesdouyin.com' || host.endsWith('.iesdouyin.com')) return 'douyin'
    if (host === 'bilibili.com' || host.endsWith('.bilibili.com') || host === 'b23.tv' || host.endsWith('.b23.tv')) return 'bilibili'
  } catch {}
  return ''
}

// 跨平台统一提取原帖唯一标识，始终以真实链接域名与路径编号为最高优先级，防止跨平台编号伪造。
export function canonicalPostKey(input) {
  const item = typeof input === 'string' ? { url: input } : input
  if (!item) return ''
  const fav = favoriteKey(item)
  if (fav) return fav

  let detectedUrlHostPlat = ''
  let hasNonMatchingUrlHost = false
  for (const raw of [item.resolvedUrl, item.url]) {
    if (typeof raw !== 'string' || !raw.trim()) continue
    let url
    try { url = new URL(raw) } catch { continue }
    if (!url.hostname) continue
    const hostPlat = inferKnownUrlPlatform(raw)
    if (!hostPlat) {
      hasNonMatchingUrlHost = true
      continue
    }
    if (!detectedUrlHostPlat) detectedUrlHostPlat = hostPlat
    else if (detectedUrlHostPlat !== hostPlat) {
      hasNonMatchingUrlHost = true
    }
    const ig = instagramCode(raw)
    if (ig) return 'instagram:' + ig
    const host = url.hostname.replace(/^(?:www|m|mobile)\./i, '').toLowerCase()
    if (host === 'bilibili.com' || host.endsWith('.bilibili.com')) {
      const rawVid = url.pathname.match(/\/video\/(BV[A-Za-z0-9]{10}|av\d+)/i)?.[1]
        || url.pathname.match(/\/video\/(BV[A-Za-z0-9]+)/i)?.[1]
      if (rawVid) {
        const normVid = normalizeBilibiliVideoId(rawVid) || rawVid
        const page = Number(url.searchParams.get('p')) || 1
        return 'bilibili:' + normVid + (page > 1 ? ':p' + page : '')
      }
    }
    if (host === 'youtu.be') {
      const id = url.pathname.slice(1).split('/')[0]
      if (/^[A-Za-z0-9_-]{11}$/.test(id)) return 'youtube:' + id
    }
    if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
      const id = url.pathname === '/watch'
        ? url.searchParams.get('v')
        : url.pathname.match(/^\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{11})(?:\/|$)/)?.[1]
      if (/^[A-Za-z0-9_-]{11}$/.test(id || '')) return 'youtube:' + id
    }
    if (host === 'x.com' || host === 'twitter.com') {
      const id = url.pathname.match(/\/status\/(\d{10,22})(?:\/|$)/)?.[1]
      if (id) return 'x:' + id
    }
    if (host === 'tiktok.com' || host.endsWith('.tiktok.com')) {
      const id = url.pathname.match(/\/(?:@[\w.-]+\/)?(?:video|photo)\/(\d{15,24})(?:\/|$)/)?.[1]
      if (id) return 'tiktok:' + id
    }
    if (host === 'hellogithub.com' || host.endsWith('.hellogithub.com')) {
      const repoMatch = url.pathname.match(/^\/repository\/([\w.-]+\/[\w.-]+|[\da-f]{16,40})(?:\/|$)/i)?.[1]
      if (repoMatch) return 'hellogithub:' + stripRepoGitSuffix(repoMatch)
    }
    if (host === 'github.com') {
      const segs = url.pathname.split('/').filter(Boolean)
      const reserved = new Set(['trending', 'topics', 'search', 'explore', 'orgs', 'settings', 'login', 'signup', 'marketplace', 'features', 'notifications', 'pulls', 'issues', 'sponsors', 'collections', 'events', 'about', 'pricing'])
      if (segs.length >= 2 && !reserved.has(segs[0].toLowerCase()) && /^[\w.-]+$/.test(segs[0]) && /^[\w.-]+$/.test(segs[1])) {
        const cleanRepo = stripRepoGitSuffix(segs[1])
        return 'github:' + segs[0].toLowerCase() + '/' + cleanRepo
      }
    }
  }

  if (hasNonMatchingUrlHost) return ''

  if (typeof item.sourcePostId === 'string') {
    const prefixed = item.sourcePostId.trim().match(/^(douyin|xiaohongshu|instagram|bilibili|youtube|x|tiktok|github|hellogithub):([\w./:-]+)$/i)
    if (prefixed) {
      const plat = prefixed[1].toLowerCase()
      const rest = prefixed[2]
      if (!detectedUrlHostPlat || detectedUrlHostPlat === plat) {
        if (plat === 'xiaohongshu' && /^[\da-f]{24}$/i.test(rest)) return 'xiaohongshu:' + rest.toLowerCase()
        if (plat === 'bilibili') {
          const normBili = normalizeBilibiliVideoId(rest)
          return 'bilibili:' + (normBili || rest)
        }
        if (plat === 'github' || plat === 'hellogithub') {
          return plat + ':' + stripRepoGitSuffix(rest)
        }
        return plat + ':' + rest
      }
    }
  }

  const rawSourceTrimmed = typeof item.sourcePostId === 'string' ? item.sourcePostId.trim() : ''
  const rawPostTrimmed = typeof item.postId === 'string' ? item.postId.trim() : ''
  const usableSourceTrimmed = rawSourceTrimmed && !/^(douyin|xiaohongshu|instagram|bilibili|youtube|x|tiktok|github|hellogithub):/i.test(rawSourceTrimmed)
    ? rawSourceTrimmed
    : ''
  const fallbackIdRaw = usableSourceTrimmed || rawPostTrimmed
  if (fallbackIdRaw) {
    const rawId = fallbackIdRaw
    const plat = detectedUrlHostPlat || normalizePlatformAlias(item.platform)
    if ((plat === 'xiaohongshu' || !plat) && /^[a-f0-9]{24}$/i.test(rawId)) {
      return 'xiaohongshu:' + rawId.toLowerCase()
    }
    if ((plat === 'douyin' || !plat) && /^\d{15,21}$/.test(rawId)) {
      return 'douyin:' + rawId
    }
    if (plat === 'bilibili' || (!detectedUrlHostPlat && /^BV[A-Za-z0-9]{10}(?::p\d+)?$/i.test(rawId))) {
      const normBili = normalizeBilibiliVideoId(rawId)
      if (normBili) return 'bilibili:' + normBili
    }
    if (plat === 'youtube' && /^[A-Za-z0-9_-]{11}$/.test(rawId)) {
      return 'youtube:' + rawId
    }
    if (plat === 'github' && /^[\w.-]+\/[\w.-]+\/?$/.test(rawId)) {
      return 'github:' + stripRepoGitSuffix(rawId)
    }
    if (plat === 'hellogithub' && /^([\w.-]+\/[\w.-]+|[\da-f]{16,40})\/?$/i.test(rawId)) {
      return 'hellogithub:' + stripRepoGitSuffix(rawId)
    }
    if (plat === 'x' && /^\d{10,24}$/.test(rawId)) {
      return 'x:' + rawId
    }
    if (plat === 'tiktok' && /^\d{15,24}$/.test(rawId)) {
      return 'tiktok:' + rawId
    }
    if (plat === 'instagram' && /^[\w-]{5,24}$/.test(rawId)) {
      return 'instagram:' + rawId
    }
  }
  return ''
}

// 采用「平台账号编号 + 本人昵称清单」双保险排除黄白本人作品，并过滤空环境变量避免空字符串误拦普通链接。
const authorSettings = globalThis.process?.env || {}
const splitEnvList = value => (value || '').split(',').map(s => s.trim()).filter(Boolean)
const douyinIds = splitEnvList(authorSettings.WORKBENCH_DOUYIN_IDS)
const redUids = splitEnvList(authorSettings.WORKBENCH_RED_UID)
const biliUids = [...splitEnvList(authorSettings.WORKBENCH_BILIBILI_UID), ...splitEnvList(authorSettings.WORKBENCH_BILI_UID)]
const authorHandles = splitEnvList(authorSettings.WORKBENCH_AUTHOR_HANDLE)
  .map(s => s.toLowerCase().replace(/^[@＠]+\s*/, ''))
  .filter(Boolean)
const baseOwnAuthorNames = [
  '黄白',
  '黃白',
  '黄白aigc',
  '黃白aigc',
  '设计师黄白',
  '设计师黃白',
  '黄白ai',
  '黃白ai',
  'huangbaiaigc',
]

// 海外平台（X / TikTok / Instagram）本人 handle 集合，避免在国内平台（如 B站）误拦拼音同名 UP 主
const baseOverseasOwnHandles = new Set([
  'huangbai_',
  'huangbai',
  'huangbaiaigc',
])

export function extractUrlHandle(url) {
  if (typeof url !== 'string' || !url) return { platform: '', handle: '' }
  try {
    const u = new URL(url)
    const host = u.hostname.replace(/^(?:www|m|mobile)\./i, '').toLowerCase()
    if (host === 'x.com' || host === 'twitter.com') {
      const h = u.pathname.match(/^\/([\w]+)\/status\/\d+/i)?.[1] || ''
      return { platform: 'x', handle: h && h.toLowerCase() !== 'i' ? h.toLowerCase() : '' }
    }
    if (host === 'tiktok.com' || host.endsWith('.tiktok.com')) {
      const h = u.pathname.match(/^\/@([\w.-]+)\/(?:video|photo)\/\d+/i)?.[1] || ''
      return { platform: 'tiktok', handle: h.toLowerCase() }
    }
    if (host === 'instagram.com' || host.endsWith('.instagram.com')) {
      const h = u.pathname.match(/^\/([\w.]+)\/(?:reels?|p|tv)\/[\w-]+/i)?.[1] || ''
      if (h && !['reel', 'reels', 'p', 'tv', 'explore', 'stories'].includes(h.toLowerCase())) {
        return { platform: 'instagram', handle: h.toLowerCase() }
      }
      return { platform: 'instagram', handle: '' }
    }
    if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
      const h = u.pathname.match(/^\/@([\w.-]+)/i)?.[1] || ''
      return { platform: 'youtube', handle: h.toLowerCase() }
    }
    if (host === 'github.com') {
      const segs = u.pathname.split('/').filter(Boolean)
      if (segs.length >= 2) return { platform: 'github', handle: segs[0].toLowerCase() }
    }
    if (host === 'hellogithub.com' || host.endsWith('.hellogithub.com')) {
      const h = u.pathname.match(/^\/repository\/([\w.-]+)\/[\w.-]+/i)?.[1] || ''
      return { platform: 'hellogithub', handle: h.toLowerCase() }
    }
  } catch {}
  return { platform: '', handle: '' }
}

export function isOwnAuthor(author, authorId, platform) {
  const env = globalThis.process?.env || {}
  const activeDouyinIds = env.WORKBENCH_DOUYIN_IDS ? [...new Set([...douyinIds, ...splitEnvList(env.WORKBENCH_DOUYIN_IDS)])] : douyinIds
  const activeRedUids = env.WORKBENCH_RED_UID ? [...new Set([...redUids, ...splitEnvList(env.WORKBENCH_RED_UID)])] : redUids
  const activeBiliUids = (env.WORKBENCH_BILIBILI_UID || env.WORKBENCH_BILI_UID)
    ? [...new Set([...biliUids, ...splitEnvList(env.WORKBENCH_BILIBILI_UID), ...splitEnvList(env.WORKBENCH_BILI_UID)])]
    : biliUids
  const activeHandles = env.WORKBENCH_AUTHOR_HANDLE
    ? [...new Set([...authorHandles, ...splitEnvList(env.WORKBENCH_AUTHOR_HANDLE).map(s => s.toLowerCase().replace(/^[@＠]+\s*/, '')).filter(Boolean)])]
    : authorHandles
  const normPlatform = normalizePlatformAlias(platform)
  const isOverseasPlat = normPlatform === 'x' || normPlatform === 'tiktok' || normPlatform === 'instagram' || normPlatform === 'youtube'

  const cleanId = authorId !== null && authorId !== undefined ? String(authorId).trim() : ''
  const normIdHandle = cleanId.normalize('NFKC').replace(/[\u200b-\u200d\ufeff]/g, '').trim().replace(/^[@＠]+\s*/, '').toLowerCase()
  if (cleanId) {
    if ((!normPlatform || normPlatform === 'douyin') && activeDouyinIds.includes(cleanId)) return true
    if ((!normPlatform || normPlatform === 'xiaohongshu') && activeRedUids.includes(cleanId)) return true
    if ((!normPlatform || normPlatform === 'bilibili') && activeBiliUids.includes(cleanId)) return true
    if (normIdHandle && activeHandles.includes(normIdHandle)) return true
    if (normIdHandle && (isOverseasPlat || !normPlatform) && baseOverseasOwnHandles.has(normIdHandle)) return true
    if (normIdHandle && baseOwnAuthorNames.includes(normIdHandle)) return true
  }
  const name = typeof author === 'string'
    ? author.normalize('NFKC').replace(/[\u200b-\u200d\ufeff]/g, '').trim().replace(/^[@＠]+\s*/, '').toLowerCase()
    : ''
  if (!name) return false
  if (baseOwnAuthorNames.includes(name) || activeHandles.includes(name)) return true
  if ((isOverseasPlat || !normPlatform) && baseOverseasOwnHandles.has(name)) return true
  return false
}

export const FAVORITE_MIN_LIKES = {
  douyin: 0,
  xiaohongshu: 0,
}

export const FAVORITE_PUBLISH_WINDOW_OPTIONS = [
  { value: '3m', label: '近 3 个月（默认）', shortLabel: '近 3 个月' },
  { value: '30d', label: '近 30 天', shortLabel: '近 30 天' },
  { value: '7d', label: '近 7 天', shortLabel: '近 7 天' },
  { value: 'all', label: '不限发布时间', shortLabel: '不限发布时间' },
]

export function resolveFavoriteSinceDate(today, options = {}) {
  if (!options || typeof options !== 'object') return favoriteStart(today)
  if (options.noDateLimit === true || options.publishWindow === 'all') return ''
  if ('sinceDate' in options && (options.sinceDate === '' || options.sinceDate === null)) {
    return ''
  }
  if (typeof options.sinceDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(options.sinceDate.trim())) {
    return options.sinceDate.trim()
  }
  if (options.publishWindow === '7d') {
    const [y, m, d] = today.split('-').map(Number)
    return new Date(Date.UTC(y, m - 1, d - 7)).toISOString().slice(0, 10)
  }
  if (options.publishWindow === '30d') {
    const [y, m, d] = today.split('-').map(Number)
    return new Date(Date.UTC(y, m - 1, d - 30)).toISOString().slice(0, 10)
  }
  return favoriteStart(today)
}

export function parseFavoriteLikes(raw) {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return null
    const out = Math.floor(raw) || 0
    return Number.isSafeInteger(out) && out <= 1e11 ? out : null
  }
  if (typeof raw !== 'string') return null
  const clean = raw.normalize('NFKC').trim().replace(/,/g, '').replace(/\+$/g, '')
  if (!clean) return null
  if (/^(?:赞|点赞|首赞|抢首赞)$/.test(clean)) return 0
  const m = clean.match(/^(\d+(?:\.\d+)?)\s*([万w千k百万m亿])?$/i)
  if (!m) return null
  let val = parseFloat(m[1])
  if (!Number.isFinite(val) || val < 0) return null
  const unit = (m[2] || '').toLowerCase()
  if (unit === '亿') val *= 100000000
  else if (unit === '百万' || unit === 'm') val *= 1000000
  else if (unit === '万' || unit === 'w') val *= 10000
  else if (unit === '千' || unit === 'k') val *= 1000
  if (!Number.isFinite(val)) return null
  const out = Math.round(val) || 0
  return Number.isSafeInteger(out) && out >= 0 && out <= 1e11 ? out : null
}

// 严格对齐中台 6 大 AI 选题方向（AIGC教程、设计教程、VibeCoding教程、AI办公教程、AI内容、其他灵感），剔除无 AI 关联的泛娱乐与纯影视剧影评。
const themes = [
  ['VibeCoding教程', /编程|写代码|代码生成|程序开发|开发者工具|网页开发|网站开发|前端开发|后端开发|全栈开发|开发网页|开发网站|做网站|做网页|搭建网站|搭建网页|互动网页|视差网站|网页设计|交互设计|独立开发|(?:做|写|搭|开发)(?:一个|个|出|了)?[^\n，。！？]{0,8}(?:网页|网站|小程序|小游戏|桌面工具|小工具|浏览器插件)|(?:web|网站|网页|小程序|小游戏|游戏|应用|app|桌面工具)开发|web\s*(?:design|dev)|claude\s*code|\b(?:coding|vibecoding|vibe\s*coding|webcoding|programming|javascript|typescript|python|three\.js|webgl|react(?:\.js)?|vue(?:\.js)?|next\.js|html5?|css3?|codex|cursor|trae|qoder|windsurf|lovable|bolt\.new)\b/i],
  ['AI办公教程', /AI\s*办公|AI\s*效率|自动化工作流|办公自动化|自动开发票|批量发票|会议纪要|录音纪要|录音转写|知识库搭建|智能体工作流|飞书自动化|AI\s*(?:PPT|Excel|表格|文档|笔记|纪要|助理)|扣子|\b(?:coze|dify|n8n|rpa|plaud|zapier|notebooklm)\b/i],
  ['AIGC教程', /文生图|图生图|图生视频|文生视频|首尾帧|角色一致|分镜生成|数字人|AI\s*(?:教程|配音|音效|音乐|3D|建模|绘画|生图|视频|短剧|动画|特效|换装|修图)|定格动画|实拍转\s*AI|提示词|节点工作流|工作流拆解|即梦|可灵|通义万相|海螺\s*AI|(?:^|[^a-z])aitutorial(?![a-z])|\b(?:seedance|seedream|kling|libtv|comfyui|midjourney|flux|nanobanana|nano\s*banana|stable\s*diffusion|sora|veo|runway(?:ml)?|luma|vidu|hailuo|wan2(?:\.\d+)?|suno|elevenlabs|minimax)\b/i],
  ['设计教程', /AI\s*设计|海报设计|封面设计|版式设计|排版设计|配色教程|印刷质感|纸张质感|网点质感|字体设计|品牌视觉|MG\s*动画|动效设计|动效包装|UI\s*设计|UX\s*设计|视觉特效|视频特效|特效合成|电影分镜|镜头语言|运镜技巧|调色教程|达芬奇调色|布光教程|三维动画|(?:^|[^a-z])aidesign(?![a-z])|\b(?:figma|blender|c4d|cinema\s*4d|after\s*effects|premiere\s*pro|cinematography|vfx)\b/i],
  ['其他灵感', /AI\s*(?:灵感|创意|玩法|脑洞)|邪修(?:技巧|玩法|教程)/i],
  ['AI内容', /人工智能|生成式|大模型|多模态|智能体|机器学习|深度学习|通义千问|豆包(?:模型|助手|生成|视频)|AI\s*(?:工具|短片|电影|广告|实测|硬件|模型|产品)|(?:^|[^a-z])(?:ai(?:gc)?|chatgpt|gpt|openai|claude|gemini|deepseek|qwen|llm|copilot|kimi|grok|aiagent|aivideo|aitools?)(?![a-z])/i],
]

export function favoriteTheme(text) {
  const normalized = String(text || '').normalize('NFKC').replace(/[\u200b-\u200d\ufeff]/g, '')
  const content = normalized.replace(/(?:AI换脸)?免责声明[：:].*|(?:本作品|本视频|本内容)?(?:不含|未使用|不涉及|非)\s*AI(?:生成|制作|合成|创作)?(?:内容)?|#(?:即梦)?AI创作者成长计划|(?:内容|画面|视频)(?:由|为)AI生成/gi, '')
  return themes.find(([, pattern]) => pattern.test(content))?.[0] || ''
}

export function screenFavorite(row, today, options = {}) {
  if (!row || typeof row.sourcePostId !== 'string' || typeof row.title !== 'string' || !row.title.trim() ||
      !/^(douyin:\d{15,21}|xiaohongshu:[0-9a-f]{24}|youtube:[A-Za-z0-9_-]{11})$/.test(row.sourcePostId)) return { skip: 'invalid' }
  const platform = row.sourcePostId.split(':')[0]
  const allowedTypes = platform === 'xiaohongshu' ? ['video', 'normal', 'image'] : ['video']
  if (!allowedTypes.includes(row.type)) return { skip: 'invalid' }
  if (isOwnAuthor(row.author, row.authorId, platform)) return { skip: 'own' }
  const byPlatMin = options?.minLikesByPlatform && typeof options.minLikesByPlatform === 'object'
    ? options.minLikesByPlatform[platform]
    : undefined
  const minLikes = Number.isFinite(byPlatMin)
    ? byPlatMin
    : (Number.isFinite(options?.minLikes) ? options.minLikes : (FAVORITE_MIN_LIKES[platform] ?? 0))
  const parsedLikes = parseFavoriteLikes(row.likes)
  if (minLikes > 0) {
    if (parsedLikes === null) return { skip: 'unknown' }
    if (parsedLikes < minLikes) return { skip: 'low_likes' }
  }
  const day = row.publishedAt
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) ||
      new Date(day).toISOString().slice(0, 10) !== day || day > today) return { skip: 'unknown' }
  const sinceDate = resolveFavoriteSinceDate(today, options)
  if (platform !== 'youtube' && sinceDate && day < sinceDate) return { skip: 'old' }
  const matched = favoriteTheme(row.title.slice(0, 300) + ' ' + String(row.description || '').slice(0, 1000))
  const theme = matched || (options?.skipThemeFilter ? '其他灵感' : '')
  if (!theme) return { skip: 'unrelated' }
  const mediaType = row.type === 'video' ? 'video' : 'image'
  return { theme, mediaType, ...(parsedLikes !== null ? { likes: parsedLikes } : {}) }
}

// 只保留笔记本身的分享参数，不保存收藏者主页、追踪参数或浏览器登录信息。
export function redNoteUrl(id, token, source = 'pc_user') {
  const base = 'https://www.xiaohongshu.com/explore/' + id
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{12,256}={0,2}$/.test(token)) return base
  const params = new URLSearchParams({ xsec_token: token })
  if (/^pc_[a-z_]{1,32}$/.test(source)) params.set('xsec_source', source)
  return base + '?' + params
}
