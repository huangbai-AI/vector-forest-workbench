import { execFileSync } from 'node:child_process'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { closeSync, existsSync, fstatSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { cpus, freemem, hostname, loadavg, totalmem, uptime as osUptime } from 'node:os'
import { join } from 'node:path'
import { getFastOpsStorageLedger, invalidateStorageSummaryCache, removeMediaObjects, resolveDataDirectory, upsertMediaObject } from './db.mjs'
import { readDeals } from './deals.mjs'
import { canonicalPostKey, favoriteKey, resolveFavoriteSinceDate } from './src/favorite-rules.js'
import { cloud, fail, getDataDirectory, readJson, storagePrefix, writeJson } from './storage.mjs'
import { isTosEnabled, listAllObjects } from './volc-tos.mjs'
import { readDeviceNodesSnapshot, readDutyDesiredToggles } from './device-nodes.mjs'
import { readPendingRemoteSpaceRequest, readSpaceInspectionSnapshot } from './weekly-space-inspection.mjs'

const monitorPath = storagePrefix + 'ops-monitor.json'
const configPath = storagePrefix + 'weekly-hot-config.json'
const emptyMonitor = () => ({
  revision: 0,
  runs: [],
  overdueAck: null,
  worker: null,
  workerOfflineAck: null,
  xhsDualBlockedAck: null,
  douyinOfflineAck: null,
  bilibiliOfflineAck: null,
  xOfflineAck: null,
  tiktokOfflineAck: null,
  instagramOfflineAck: null,
  youtubeOfflineAck: null,
  queue: { paused: false, tasks: [] },
  controlCommands: [],
})
const MAX_STORED_RUNS = 200
const MAX_STORED_QUEUE_TASKS = 80
const MAX_ACTIVE_CONTROL_COMMANDS = 12
const MAX_FINISHED_CONTROL_COMMANDS = 30
const MAX_STORED_CONTROL_COMMANDS = MAX_ACTIVE_CONTROL_COMMANDS + MAX_FINISHED_CONTROL_COMMANDS
const CONTROL_COMMAND_TTL_MS = 10 * 60 * 1000
const CONTROL_CLAIM_LEASE_MS = 75 * 1000
const DEFAULT_Returned_RUNS = 60
const DEFAULT_OVERDUE_DAYS = 8
const OVERDUE_RUN_ID = 'overdue:weekly_hot_topics'
export const WORKER_OFFLINE_RUN_ID = 'worker_offline:macmini'
export const XHS_DUAL_BLOCKED_RUN_ID = 'xhs_accounts:all_blocked'
export const DOUYIN_OFFLINE_RUN_ID = 'douyin_account:offline'
export const BILIBILI_OFFLINE_RUN_ID = 'bilibili_account:offline'
export const X_OFFLINE_RUN_ID = 'x_account:offline'
export const TIKTOK_OFFLINE_RUN_ID = 'tiktok_account:offline'
export const INSTAGRAM_OFFLINE_RUN_ID = 'instagram_account:offline'
export const YOUTUBE_OFFLINE_RUN_ID = 'youtube_account:offline'
export const RESERVED_OPS_RUN_IDS = new Set([
  OVERDUE_RUN_ID,
  WORKER_OFFLINE_RUN_ID,
  XHS_DUAL_BLOCKED_RUN_ID,
  DOUYIN_OFFLINE_RUN_ID,
  BILIBILI_OFFLINE_RUN_ID,
  X_OFFLINE_RUN_ID,
  TIKTOK_OFFLINE_RUN_ID,
  INSTAGRAM_OFFLINE_RUN_ID,
  YOUTUBE_OFFLINE_RUN_ID,
])

export function isReservedOpsRunId(rawId) {
  const clean = cleanIdentifier(rawId, 120, '')
  return RESERVED_OPS_RUN_IDS.has(clean)
}
const DEFAULT_XHS_SLOTS = ['default', 'xhs-backup']

export const VALID_SCHEDULE_MODES = new Set(['recurring', 'once'])
export const VALID_FREQUENCIES = new Set(['weekly', 'twice_weekly', 'every_3_days', 'daily', 'once'])
export const VALID_FAVORITE_PUBLISH_WINDOWS = new Set(['3m', '30d', '7d', 'all'])
export const VALID_RULE_MODES = new Set(['search', 'feed', 'favorites', 'trending', 'target', 'summary'])
export const VALID_SUMMARY_SCOPES = new Set(['current_week', 'recent_7d', 'recent_14d'])
export const DEFAULT_SUMMARY_CONFIG = {
  scope: 'current_week',
  includeHistoryRecall: true,
  proposalCount: 5,
}
export const ALL_ALLOWED_PLATFORMS = ['xiaohongshu', 'douyin', 'bilibili', 'x', 'tiktok', 'instagram', 'youtube', 'github', 'hellogithub']
export const SEARCH_ALLOWED_PLATFORMS = ['xiaohongshu', 'douyin', 'bilibili', 'x', 'youtube']
export const TRENDING_ALLOWED_PLATFORMS = ['github', 'hellogithub']
export const FEED_ALLOWED_PLATFORMS = ['x', 'tiktok', 'instagram', 'youtube']
export const FAVORITES_ALLOWED_PLATFORMS = ['xiaohongshu', 'douyin']
const LEGACY_COMPAT_FAVORITES_PLATFORMS = ['xiaohongshu', 'douyin', 'youtube']
export const TARGET_ALLOWED_PLATFORMS = ['xiaohongshu', 'douyin', 'bilibili', 'x', 'tiktok', 'instagram', 'youtube', 'github', 'hellogithub', 'website']
export const PUBLIC_COOKIE_FREE_PLATFORMS = new Set(['github', 'hellogithub', 'website'])
export const GENERAL_KEYWORD_SEARCH_PLATFORMS = new Set(['xiaohongshu', 'douyin', 'bilibili', 'youtube'])
export const OVERSEAS_PLATFORMS = new Set(['x', 'tiktok', 'instagram', 'youtube'])
const MAX_CAPTURE_RULES = 24
const ACTIVE_DEAL_STATUSES = new Set(['待提案', '已发提案', '客户反馈中', '已定题'])

export const DEFAULT_HUANGBAI_PROFILE_PROMPT = [
  '【账号定位】',
  '我是黄白，一个很会玩 AI 的设计师。面向对 AI 工具、设计与视觉创作、效率玩法感兴趣的普通创作者、设计师和 AI 玩家，做“前 3 秒一眼看懂惊艳成果、看完就能照做”的实操教程与高完成度案例。',
  '注意：我们最终产出以教程为主，但参考视频本身不一定非得是教程——只要它是一个非常出色的作品案例（case），适合拿来做我们视频的开头钩子、惊艳效果演示或创意改编参考，同样高度适合入选。',
  '',
  '【6 大类内容范围与默认偏好（具体生效权重、比例与门槛以结构化配置为准）】',
  '- 默认高权重（核心主菜）：AIGC教程、VibeCoding教程。包括 AI 视频/生图/3D/配音音效/角色一致/实拍转电影感与超现实/短剧与定格动画等新模型实战与惊艳案例，以及用 AI 写互动网页、小游戏、3D 视差网站、实用桌面或手机自动化小工具等直观可见的成品与交互。',
  '- 默认中权重：设计教程、AI办公教程、AI内容。包括普通照片变高级海报、配色与印刷质感、高点击封面、动效包装、Blender 与 AI 3D 结合；把真实工作或生活痛点变成自动化工作流或可复用技能；以及有强视觉反差、强情绪张力的 AI 创意短片和重磅新品实测。',
  '- 其他灵感（默认严格控量、仅选最优秀的）：挑最顶尖、视觉冲击力极强或创意巧思拉满的作品，用来作为我们教程的开头钩子或改编案例。',
  '',
  '【优先入选标准】',
  '- 教程与案例转化度高：既欢迎可直接拆成 3 步左右实操的教程，也欢迎本身不是教程、但效果极其炸裂、可直接拿来当黄白视频开头或示范 case 的好作品。',
  '- 结果可视化强：前 3 秒一眼看懂亮点，画面干净有审美、前后对比明显、有巧思或“邪修”捷径。',
  '- 有新意与时效：优先新工具、新玩法、反直觉创意与高完成度作品。',
].join('\n')

export const VALID_CATEGORY_WEIGHT_LEVELS = new Set(['high', 'medium', 'low'])
export const CURATION_CATEGORY_KEYS = ['AIGC教程', 'VibeCoding教程', '设计教程', 'AI办公教程', 'AI内容', '其他灵感']
export const DEFAULT_CATEGORY_WEIGHTS = {
  AIGC教程: 'high',
  VibeCoding教程: 'high',
  设计教程: 'medium',
  AI办公教程: 'medium',
  AI内容: 'medium',
  其他灵感: 'low',
}

export const DEFAULT_AI_CURATION = {
  enabled: true,
  model: 'gemini-3.1-pro-preview',
  profilePrompt: DEFAULT_HUANGBAI_PROFILE_PROMPT,
  keepPerRun: 10,
  hotSlots: 7,
  darkHorseSlots: 3,
  maxOtherInspiration: 2,
  otherInspirationMaxPercent: 20,
  otherInspirationMinScore: 4,
  minMatchScore: 3,
  categoryWeights: { ...DEFAULT_CATEGORY_WEIGHTS },
  skipFeedKeywordFilter: true,
  linkActiveDeals: true,
  dealWindowDays: 30,
}

export function normalizeAiCurationConfig(input = {}, base = DEFAULT_AI_CURATION, strict = false) {
  const fallback = {
    ...DEFAULT_AI_CURATION,
    ...(base && typeof base === 'object' ? base : {}),
    categoryWeights: {
      ...DEFAULT_CATEGORY_WEIGHTS,
      ...(base?.categoryWeights && typeof base.categoryWeights === 'object' ? base.categoryWeights : {}),
    },
  }
  const src = input && typeof input === 'object' ? input : {}

  const enabled = parseStrictBoolean(src.enabled, fallback.enabled, strict, 'AI 精筛与排序开关')
  const skipFeedKeywordFilter = parseStrictBoolean(
    src.skipFeedKeywordFilter,
    fallback.skipFeedKeywordFilter,
    strict,
    '刷流去掉死板词过滤开关',
  )
  const linkActiveDeals = parseStrictBoolean(
    src.linkActiveDeals,
    fallback.linkActiveDeals,
    strict,
    '联动待拍商单简报开关',
  )

  const rawModel = src.model !== undefined ? src.model : fallback.model
  const model = typeof rawModel === 'string'
    ? rawModel.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80)
    : fallback.model

  const rawPrompt = src.profilePrompt !== undefined ? src.profilePrompt : fallback.profilePrompt
  const normalizedRawPrompt = typeof rawPrompt === 'string'
    ? rawPrompt.replace(/\r\n/g, '\n').trim()
    : fallback.profilePrompt
  if (strict && typeof rawPrompt === 'string' && normalizedRawPrompt.length > 6000) {
    fail('黄白账号选品手册不能超过 6000 字')
  }
  const profilePrompt = normalizedRawPrompt.slice(0, 6000)

  const resolveInt = (field, min, max, label) => {
    const rawVal = src[field] !== undefined ? src[field] : fallback[field]
    if (strict && src[field] !== undefined) return parseBoundedInt(rawVal, min, max, label)
    const n = Number(rawVal)
    return Number.isFinite(n) && n >= min && n <= max ? Math.floor(n) : fallback[field]
  }

  const keepPerRun = resolveInt('keepPerRun', 1, 50, '单轮精筛保留条数')
  const hotSlots = resolveInt('hotSlots', 0, 50, '高热稳妥位名额')
  const darkHorseSlots = resolveInt('darkHorseSlots', 0, 50, '高匹配黑马位名额')
  const maxOtherInspiration = resolveInt('maxOtherInspiration', 0, 50, '其他灵感最多保留条数')
  const otherInspirationMaxPercent = resolveInt('otherInspirationMaxPercent', 0, 100, '其他灵感占比上限')
  const otherInspirationMinScore = resolveInt('otherInspirationMinScore', 1, 5, '其他灵感最低精选分')
  const minMatchScore = resolveInt('minMatchScore', 1, 5, '最低匹配分门槛')
  const dealWindowDays = resolveInt('dealWindowDays', 7, 90, '待拍商单提前匹配天数')

  const inWeights = src.categoryWeights && typeof src.categoryWeights === 'object' ? src.categoryWeights : {}
  const categoryWeights = {}
  for (const catKey of CURATION_CATEGORY_KEYS) {
    const rawLevel = inWeights[catKey] !== undefined ? inWeights[catKey] : fallback.categoryWeights[catKey]
    const cleanLevel = typeof rawLevel === 'string' ? rawLevel.trim().toLowerCase() : ''
    if (strict && inWeights[catKey] !== undefined && !VALID_CATEGORY_WEIGHT_LEVELS.has(cleanLevel)) {
      fail(`品类「${catKey}」的权重只能是高、中或低`)
    }
    categoryWeights[catKey] = VALID_CATEGORY_WEIGHT_LEVELS.has(cleanLevel)
      ? cleanLevel
      : DEFAULT_CATEGORY_WEIGHTS[catKey]
  }

  return {
    enabled,
    model: model || DEFAULT_AI_CURATION.model,
    profilePrompt: profilePrompt || DEFAULT_HUANGBAI_PROFILE_PROMPT,
    keepPerRun,
    hotSlots,
    darkHorseSlots,
    maxOtherInspiration,
    otherInspirationMaxPercent,
    otherInspirationMinScore,
    minMatchScore,
    categoryWeights,
    skipFeedKeywordFilter,
    linkActiveDeals,
    dealWindowDays,
  }
}

function formatShanghaiDateYmd(ms) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(ms))
  const byType = Object.fromEntries(parts.map(p => [p.type, p.value]))
  return `${byType.year}-${byType.month}-${byType.day}`
}

export function collectActiveDealsForCuration(dealsList = [], windowDays = 30, nowMs = Date.now()) {
  const safeDays = Math.max(7, Math.min(90, Number(windowDays) || 30))
  const todayStr = formatShanghaiDateYmd(nowMs)
  const [y, m, d] = todayStr.split('-').map(Number)
  const endDateUtc = new Date(Date.UTC(y, m - 1, d + safeDays))
  const endStr = endDateUtc.toISOString().slice(0, 10)

  const picked = []
  for (const deal of Array.isArray(dealsList) ? dealsList : []) {
    if (!deal || deal.deletedAt) continue
    if (!ACTIVE_DEAL_STATUSES.has(deal.status)) continue
    const client = sanitizeOpsText(deal.client || '', 80)
    const title = sanitizeOpsText(deal.title || '', 120)
    const brief = typeof deal.brief === 'string' ? deal.brief.replace(/\s+/g, ' ').trim().slice(0, 420) : ''
    if (!client && !title) continue

    const deliveryDate = typeof deal.deliveryDate === 'string' ? deal.deliveryDate.trim() : ''
    if (!/^\d{4}-\d{2}-\d{2}$/.test(deliveryDate)) continue
    const parsedMs = Date.parse(deliveryDate + 'T00:00:00Z')
    if (!Number.isFinite(parsedMs) || new Date(parsedMs).toISOString().slice(0, 10) !== deliveryDate) continue
    if (deliveryDate < todayStr || deliveryDate > endStr) continue

    picked.push({
      id: cleanIdentifier(deal.id || '', 80, ''),
      client,
      title: title || `${client}合作项目`,
      status: deal.status,
      deliveryDate,
      brief,
      hasBrief: Boolean(brief || deal.briefLink),
    })
  }

  picked.sort((a, b) => a.deliveryDate.localeCompare(b.deliveryDate))
  return picked.slice(0, 15)
}

async function resolveActiveDealsForRuntime(aiCuration, nowMs = Date.now()) {
  if (!aiCuration || aiCuration.linkActiveDeals === false) return []
  try {
    const dealsData = await readDeals()
    return collectActiveDealsForCuration(dealsData?.items || [], aiCuration.dealWindowDays, nowMs)
  } catch {
    return []
  }
}

async function attachRuntimeCurationToTask(task, config, nowMs = Date.now(), preloadedDeals = null) {
  if (!task || typeof task !== 'object') return task
  const effectiveAiCuration = normalizeAiCurationConfig(
    task.aiCuration,
    config?.aiCuration || DEFAULT_AI_CURATION,
    false,
  )
  const activeDeals = Array.isArray(preloadedDeals)
    ? preloadedDeals
    : await resolveActiveDealsForRuntime(effectiveAiCuration, nowMs)
  return {
    ...task,
    aiCuration: effectiveAiCuration,
    ...(activeDeals.length > 0 ? { activeDeals } : {}),
  }
}

export function defaultWeeklyHotConfig() {
  const base = {
    revision: 0,
    enabled: true,
    frequency: 'weekly',
    weekdays: [3],
    runTime: '09:00',
    scheduleJitterMinutes: 30,
    heartbeatIntervalMinutes: 60,
    heartbeatJitterMinutes: 10,
    platforms: ['xiaohongshu', 'douyin', 'bilibili'],
    keywords: ['AI', 'AI教程', 'AI工具', 'Coding', '编程', 'Vibe Coding', 'AI 视频', 'AI 视频教程', 'AIGC', 'AI 设计'],
    thresholds: {
      minLikes: {
        xiaohongshu: 2000,
        douyin: 2000,
        bilibili: 2000,
        x: 500,
        tiktok: 5000,
        instagram: 2000,
        youtube: 500,
        github: 200,
        hellogithub: 50,
      },
      publishWindowDays: 7,
      maxItemsPerKeyword: 10,
      maxItemsPerRun: 50,
      enforceMinLikes: true,
    },
    overseas: {
      autoBookmark: true,
      feedStepsPerPlatform: 25,
      xSearchKeywords: ['AI video', 'Vibe Coding', 'ComfyUI'],
    },
    aiCuration: { ...DEFAULT_AI_CURATION },
    updatedAt: null,
    updatedBy: null,
  }
  return {
    ...base,
    rules: deriveRulesFromLegacyConfig(base),
  }
}

export const MONITORED_PLATFORMS = [
  { key: 'xiaohongshu', label: '小红书' },
  { key: 'douyin', label: '抖音' },
  { key: 'bilibili', label: 'B站' },
  { key: 'x', label: 'X' },
  { key: 'tiktok', label: 'TikTok' },
  { key: 'instagram', label: 'Instagram' },
  { key: 'youtube', label: 'YouTube' },
]

export const PUBLIC_MONITORED_CHANNELS = [
  { key: 'github', label: 'GitHub 周榜', url: 'https://github.com/trending?since=weekly', desc: '每周新增 Star 最多的开源项目榜' },
  { key: 'hellogithub', label: 'HelloGitHub', url: 'https://hellogithub.com/', desc: 'HelloGitHub 中与 AI / 设计 / 编程相关的精选项目' },
]

const PLATFORM_LABELS = {
  xiaohongshu: '小红书',
  douyin: '抖音',
  bilibili: 'B站',
  x: 'X',
  tiktok: 'TikTok',
  instagram: 'Instagram',
  youtube: 'YouTube',
  github: 'GitHub 周榜',
  hellogithub: 'HelloGitHub',
  website: '特定网站',
}

export const PLATFORM_LOGIN_URLS = {
  xiaohongshu: 'https://www.xiaohongshu.com/explore',
  douyin: 'https://www.douyin.com/',
  bilibili: 'https://www.bilibili.com/',
  x: 'https://x.com/home',
  tiktok: 'https://www.tiktok.com/',
  instagram: 'https://www.instagram.com/',
  youtube: 'https://www.youtube.com/',
}

const PLATFORM_EXPECTED_HOSTS = {
  xiaohongshu: ['xiaohongshu.com'],
  douyin: ['douyin.com'],
  bilibili: ['bilibili.com'],
  x: ['x.com', 'twitter.com'],
  tiktok: ['tiktok.com'],
  instagram: ['instagram.com'],
  youtube: ['youtube.com'],
}

const GATE_OR_CAPTCHA_URL_RE = /\/website-login\/|\/captcha|\/login\b|\/accounts\/login|\/challenge(?:\/|$|\?)|\/suspended(?:\/|$|\?)|\/i\/flow\/login|\/account\/access|\/i\/challenges|\/ServiceLogin|\/v3\/signin|\/sorry\/index/i

function isTrustedPlatformHttpsFinalUrl(rawUrl, platform) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false
  const allowed = PLATFORM_EXPECTED_HOSTS[platform]
  if (!Array.isArray(allowed) || allowed.length === 0) return false
  try {
    const u = new URL(rawUrl.trim())
    if (u.protocol !== 'https:') return false
    const h = u.hostname.toLowerCase().replace(/^\.+/, '')
    if (!h) return false
    if (!allowed.some(dom => h === dom || h.endsWith('.' + dom))) return false
    if (GATE_OR_CAPTCHA_URL_RE.test(u.pathname)) return false
    return true
  } catch {
    return false
  }
}

const GENERIC_NON_NICKNAME_RE = /^(?:登录|立即登录|未登录|扫码登录|请登录|个人主页|主页|首页|我的|我|消息|通知|设置|发布|创作中心|创作服务|小红书|抖音|哔哩哔哩|B站|TikTok|Instagram|X|Twitter|YouTube|Log\s*in|Sign\s*in|Sign\s*up|Profile|Home|Explore|Settings|Notifications|Messages|More|Post)$/i
const RAW_DISALLOWED_NICK_RE = /<[a-z!/]|<\/[a-z]|https?:\/\/|data:image\/|[\{\}\[\]]|\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{3,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|\b(?:cookie|set-cookie|authorization|bearer|basic|x-vf-automation-key|api[-_]?key|access[-_]?token|refresh[-_]?token|csrf[-_]?token|web[-_]?session|sessionid(?:_ss)?|sid_tt|uid_tt|sessdata|bili_jct|auth_token|ct0|ds_user_id|csrftoken|workbench_account|password|passwd|secret|token)\b\s*[:=]/i
const SANITIZED_PLACEHOLDER_NICK_RE = /\[已过滤页面HTML\]|\[已脱敏凭据\]|\[已脱敏参数\]|\*\*\*REDACTED\*\*\*|\[REDACTED\]/i

export function sanitizeAccountNickname(raw) {
  if (typeof raw !== 'string') return ''
  const collapsed = raw.replace(/[\r\n\t]+/g, ' ').trim()
  if (!collapsed || collapsed.length > 80) return ''
  if (/[<>]/.test(collapsed) || RAW_DISALLOWED_NICK_RE.test(collapsed) || SANITIZED_PLACEHOLDER_NICK_RE.test(collapsed)) {
    return ''
  }
  const cleaned = sanitizeOpsText(collapsed, 48)
  if (!cleaned || RAW_DISALLOWED_NICK_RE.test(cleaned) || SANITIZED_PLACEHOLDER_NICK_RE.test(cleaned) || GENERIC_NON_NICKNAME_RE.test(cleaned)) return ''
  return cleaned
}

let lastCpuSample = null
let serverServicesUnitCache = null
const SERVER_SERVICES_CACHE_TTL_MS = 15_000
const infraStatusCache = new Map()
const tosBackupCalibrationState = new Map()
const INFRA_CACHE_TTL_MS = 4000
const TOS_BACKUP_CALIBRATE_TTL_MS = 5 * 60 * 1000
const TOS_BACKUP_ERROR_RETRY_MS = 2000
const DB_BACKUP_KEY_RE = /^backups\/db\/workbench-(\d{4}-\d{2}-\d{2})\.sqlite\.gz$/
const SKILL_BACKUP_KEY_RE = /^backups\/skills\/[a-zA-Z0-9_-]+\/(\d{13})-[a-f0-9]{64}\.zip$/

export function invalidateOpsInfraCache() {
  serverServicesUnitCache = null
  infraStatusCache.clear()
  invalidateStorageSummaryCache()
}

const SERVER_MONITORED_UNITS = [
  'vector-forest-workbench.service',
  'caddy.service',
  'video-download-web.service',
  'video-download-healthcheck.timer',
  'live-subtitles.service',
  'live-subtitles-cloudflared.service',
  'huangbai-ai.service',
  'huangbai-ai-tunnel.service',
  'huangbai-ai-rebind.timer',
  'huangbai-ai-login-monitor.timer',
]

export function buildServerServicesList({
  unitStates = {},
  hasVideoCleanupScript = false,
  backupState = 'unknown',
  latestBackupDay = '',
  tosEnabled = false,
  isLinuxSystemd = false,
  probeFailed = false,
} = {}) {
  const isActive = unit => unitStates[unit] === 'active'

  const caddySvc = !isLinuxSystemd
    ? { id: 'caddy', label: '网页入口转发', status: 'ready', detail: '线上域名与证书转发' }
    : probeFailed
      ? { id: 'caddy', label: '网页入口转发', status: 'ready', detail: '状态采样繁忙，稍后重试' }
      : isActive('caddy.service')
        ? { id: 'caddy', label: '网页入口转发', status: 'running', detail: 'work.huangbai.online / vload.huangbai.top' }
        : { id: 'caddy', label: '网页入口转发', status: 'error', detail: '转发服务未运行' }

  const vWeb = isActive('video-download-web.service')
  const vTimer = isActive('video-download-healthcheck.timer')
  const videoDownloadSvc = !isLinuxSystemd
    ? { id: 'video-download', label: '视频下载与清理', status: 'ready', detail: '2 分钟巡检 · 每日 04:20 清理旧片' }
    : probeFailed
      ? { id: 'video-download', label: '视频下载与清理', status: 'ready', detail: '状态采样繁忙，稍后重试' }
      : vWeb && vTimer
        ? {
            id: 'video-download',
            label: '视频下载与清理',
            status: 'running',
            detail: hasVideoCleanupScript ? '2 分钟巡检 · 每日 04:20 清理 14 天前旧片' : '5050 端口 · 每 2 分钟健康巡检',
          }
        : vWeb
          ? { id: 'video-download', label: '视频下载与清理', status: 'warning', detail: '主服务在线 · 健康巡检未启用' }
          : { id: 'video-download', label: '视频下载与清理', status: 'error', detail: '下载服务未运行' }

  const subMain = isActive('live-subtitles.service')
  const subTun = isActive('live-subtitles-cloudflared.service')
  const liveSubSvc = !isLinuxSystemd
    ? { id: 'live-subtitles', label: '团队实时字幕', status: 'ready', detail: '线上字幕中转与公网穿透' }
    : probeFailed
      ? { id: 'live-subtitles', label: '团队实时字幕', status: 'ready', detail: '状态采样繁忙，稍后重试' }
      : subMain && subTun
        ? { id: 'live-subtitles', label: '团队实时字幕', status: 'running', detail: '8788 端口 · 公网穿透在线' }
        : (subMain || subTun)
          ? {
              id: 'live-subtitles',
              label: '团队实时字幕',
              status: 'warning',
              detail: subMain ? '主服务在线 · 公网穿透未运行' : '穿透在线 · 主服务未运行',
            }
          : { id: 'live-subtitles', label: '团队实时字幕', status: 'error', detail: '未运行' }

  const aiMain = isActive('huangbai-ai.service')
  const aiTun = isActive('huangbai-ai-tunnel.service')
  const aiRebind = isActive('huangbai-ai-rebind.timer')
  const aiLoginMon = isActive('huangbai-ai-login-monitor.timer')
  const wechatAiSvc = !isLinuxSystemd
    ? { id: 'huangbai-ai', label: '微信自动回复助手', status: 'ready', detail: '线上微信回复与定时巡检' }
    : probeFailed
      ? { id: 'huangbai-ai', label: '微信自动回复助手', status: 'ready', detail: '状态采样繁忙，稍后重试' }
      : aiMain && aiTun && aiRebind && aiLoginMon
        ? { id: 'huangbai-ai', label: '微信自动回复助手', status: 'running', detail: '公网通道在线 · 1 分钟回调 / 3 分钟登录巡检' }
        : (aiMain && aiTun)
          ? { id: 'huangbai-ai', label: '微信自动回复助手', status: 'warning', detail: '主服务在线 · 部分定时巡检未开' }
          : (aiMain || aiTun)
            ? {
                id: 'huangbai-ai',
                label: '微信自动回复助手',
                status: 'warning',
                detail: aiMain ? '主服务在线 · 公网穿透未运行' : '穿透在线 · 主服务未运行',
              }
            : { id: 'huangbai-ai', label: '微信自动回复助手', status: 'error', detail: '未运行' }

  const backupPrefix = tosEnabled ? '每日自动上云' : '本地每日快照'
  const dbBackupSvc = backupState === 'backed_up_today'
    ? { id: 'db-backup', label: '数据库每日快照', status: 'running', detail: `${backupPrefix}${latestBackupDay ? ` · 最新 ${latestBackupDay}` : ''}` }
    : backupState === 'unknown'
      ? { id: 'db-backup', label: '数据库每日快照', status: 'ready', detail: '云端快照状态校准中' }
      : { id: 'db-backup', label: '数据库每日快照', status: 'warning', detail: latestBackupDay ? `上次快照 ${latestBackupDay}` : '暂无自动快照' }

  return [
    {
      id: 'workbench',
      label: '工作台主服务',
      status: 'running',
      detail: isLinuxSystemd && isActive('vector-forest-workbench.service') ? '4173 端口 · 常驻自启' : '当前实例运行中',
    },
    caddySvc,
    videoDownloadSvc,
    liveSubSvc,
    wechatAiSvc,
    dbBackupSvc,
  ]
}

export function applyServerServicesAlerts(serverStatus, services = [], isLinuxSystemd = false) {
  if (!serverStatus || !isLinuxSystemd || !Array.isArray(services)) return serverStatus
  for (const svc of services) {
    if (!svc || svc.id === 'db-backup' || svc.id === 'workbench') continue
    if (svc.status === 'error' || svc.status === 'stopped') {
      if (svc.id === 'caddy') {
        serverStatus.lamp = 'red'
      } else if (serverStatus.lamp === 'green') {
        serverStatus.lamp = 'yellow'
      }
      serverStatus.warnings.push(`后台服务未运行：${svc.label}`)
    } else if (svc.status === 'warning') {
      if (serverStatus.lamp === 'green') serverStatus.lamp = 'yellow'
      serverStatus.warnings.push(`后台服务需留意：${svc.label}（${svc.detail || '部分子项未运行'}）`)
    }
  }
  serverStatus.healthy = serverStatus.lamp !== 'red'
  return serverStatus
}

function collectServerServicesStatus({ backupState, latestBackupDay, tosEnabled, nowMs = Date.now() }) {
  const isLinuxSystemd = !cloud &&
    process.platform === 'linux' &&
    (existsSync('/bin/systemctl') || existsSync('/usr/bin/systemctl'))
  let unitStates = {}
  let hasVideoCleanupScript = false
  let probeFailed = false
  if (isLinuxSystemd) {
    if (
      serverServicesUnitCache &&
      nowMs >= serverServicesUnitCache.at &&
      (nowMs - serverServicesUnitCache.at) < SERVER_SERVICES_CACHE_TTL_MS
    ) {
      unitStates = serverServicesUnitCache.unitStates
      hasVideoCleanupScript = serverServicesUnitCache.hasVideoCleanupScript
    } else {
      const systemctlBin = existsSync('/bin/systemctl') ? '/bin/systemctl' : '/usr/bin/systemctl'
      let rawOut = ''
      let timedOut = false
      try {
        rawOut = execFileSync(systemctlBin, ['is-active', ...SERVER_MONITORED_UNITS], {
          encoding: 'utf8',
          timeout: 1500,
          stdio: ['ignore', 'pipe', 'ignore'],
        })
      } catch (err) {
        timedOut = Boolean(err?.killed || err?.code === 'ETIMEDOUT' || err?.signal === 'SIGTERM')
        rawOut = typeof err?.stdout === 'string'
          ? err.stdout
          : Buffer.isBuffer(err?.stdout)
            ? err.stdout.toString('utf8')
            : ''
      }
      const trimmed = String(rawOut || '').trim()
      const lines = trimmed ? trimmed.split(/\r?\n/).map(s => s.trim()).filter(Boolean) : []
      if (!timedOut && lines.length >= SERVER_MONITORED_UNITS.length) {
        const parsed = {}
        for (let i = 0; i < SERVER_MONITORED_UNITS.length; i++) {
          parsed[SERVER_MONITORED_UNITS[i]] = lines[i]
        }
        unitStates = parsed
        try {
          hasVideoCleanupScript = existsSync('/opt/video-download/scripts/cleanup_old_videos.sh')
        } catch {}
        serverServicesUnitCache = { at: nowMs, unitStates, hasVideoCleanupScript }
      } else if (serverServicesUnitCache) {
        // 瞬时采样超时不污染缓存，优先沿用上次有效采样结果
        unitStates = serverServicesUnitCache.unitStates
        hasVideoCleanupScript = serverServicesUnitCache.hasVideoCleanupScript
      } else {
        probeFailed = true
      }
    }
  }
  const services = buildServerServicesList({
    unitStates,
    hasVideoCleanupScript,
    backupState,
    latestBackupDay,
    tosEnabled,
    isLinuxSystemd,
    probeFailed,
  })
  return { services, isLinuxSystemd, probeFailed }
}

export async function calibrateTosDatabaseBackups(customDir, { force = false } = {}) {
  if (cloud || !isTosEnabled()) return { synced: false, skipped: true }
  const dataDir = resolveDataDirectory(customDir)
  const prev = tosBackupCalibrationState.get(dataDir)
  const nowMs = Date.now()
  if (!force && prev?.status === 'synced' && (nowMs - prev.lastSyncedAt) < TOS_BACKUP_CALIBRATE_TTL_MS) {
    return { synced: true, cached: true }
  }
  if (prev?.inflight) return prev.inflight

  const run = (async () => {
    try {
      const [dbPage, skillPage] = await Promise.all([
        listAllObjects('backups/db/workbench-', { pageSize: 1000, customDir: dataDir }),
        listAllObjects('backups/skills/', { pageSize: 1000, customDir: dataDir }),
      ])
      if (!dbPage.complete || !skillPage.complete) {
        throw new Error('云存储桶备份列表分页未完整返回，已中止差集清理并保留现有缓存索引')
      }
      const dbObjects = dbPage.items
      const skillObjects = skillPage.items
      const bucketDbMap = new Map()
      for (const obj of Array.isArray(dbObjects) ? dbObjects : []) {
        const key = typeof obj === 'string' ? obj : String(obj?.key || '')
        const m = key.match(DB_BACKUP_KEY_RE)
        if (!m) continue
        const day = m[1]
        const parsedMod = typeof obj?.lastModified === 'string' && Number.isFinite(Date.parse(obj.lastModified))
          ? new Date(Date.parse(obj.lastModified)).toISOString()
          : `${day}T00:00:00.000Z`
        bucketDbMap.set(key, {
          sizeBytes: Math.max(0, Number(obj?.size) || 0),
          lastModified: parsedMod,
        })
      }
      const bucketSkillMap = new Map()
      for (const obj of Array.isArray(skillObjects) ? skillObjects : []) {
        const key = typeof obj === 'string' ? obj : String(obj?.key || '')
        const sm = key.match(SKILL_BACKUP_KEY_RE)
        if (!sm) continue
        const stampMs = Number(sm[1])
        const fallbackIso = Number.isFinite(stampMs) && stampMs > 0
          ? new Date(stampMs).toISOString()
          : '2025-01-01T00:00:00.000Z'
        const parsedMod = typeof obj?.lastModified === 'string' && Number.isFinite(Date.parse(obj.lastModified))
          ? new Date(Date.parse(obj.lastModified)).toISOString()
          : fallbackIso
        bucketSkillMap.set(key, {
          sizeBytes: Math.max(0, Number(obj?.size) || 0),
          lastModified: parsedMod,
        })
      }

      const ledger = getFastOpsStorageLedger(new Date().toISOString(), dataDir)
      const indexedDbByKey = new Map()
      let changed = false
      for (const row of ledger.dbBackups || []) {
        indexedDbByKey.set(row.objectKey, row)
        if (!bucketDbMap.has(row.objectKey)) {
          removeMediaObjects([row.objectKey], { hardDelete: true, customDir: dataDir })
          changed = true
        }
      }
      for (const [key, meta] of bucketDbMap.entries()) {
        const existing = indexedDbByKey.get(key)
        const existingTs = existing?.updatedAt || existing?.createdAt || ''
        if (!existing || existing.sizeBytes !== meta.sizeBytes || existingTs !== meta.lastModified) {
          upsertMediaObject({
            objectKey: key,
            category: 'db-backup',
            sizeBytes: meta.sizeBytes,
            status: 'active',
            createdAt: meta.lastModified,
            updatedAt: meta.lastModified,
          }, dataDir)
          changed = true
        }
      }

      const indexedSkillByKey = new Map()
      for (const row of ledger.skillBackups || []) {
        indexedSkillByKey.set(row.objectKey, row)
        if (!bucketSkillMap.has(row.objectKey)) {
          removeMediaObjects([row.objectKey], { hardDelete: true, customDir: dataDir })
          changed = true
        }
      }
      for (const [key, meta] of bucketSkillMap.entries()) {
        const existing = indexedSkillByKey.get(key)
        const existingTs = existing?.updatedAt || existing?.createdAt || ''
        if (!existing || existing.sizeBytes !== meta.sizeBytes || existingTs !== meta.lastModified) {
          upsertMediaObject({
            objectKey: key,
            category: 'skill-backup',
            sizeBytes: meta.sizeBytes,
            status: 'active',
            createdAt: meta.lastModified,
            updatedAt: meta.lastModified,
          }, dataDir)
          changed = true
        }
      }

      invalidateStorageSummaryCache(dataDir)
      infraStatusCache.delete(dataDir)
      tosBackupCalibrationState.set(dataDir, {
        status: 'synced',
        lastSyncedAt: Date.now(),
        lastAttemptAt: Date.now(),
        inflight: null,
        lastError: '',
      })
      return { synced: true, count: bucketDbMap.size, skillCount: bucketSkillMap.size, changed }
    } catch (err) {
      infraStatusCache.delete(dataDir)
      tosBackupCalibrationState.set(dataDir, {
        status: 'error',
        lastSyncedAt: prev?.lastSyncedAt || 0,
        lastAttemptAt: Date.now(),
        inflight: null,
        lastError: err?.message || 'TOS 备份校准失败',
      })
      return { synced: false, error: err?.message || 'TOS 备份校准失败' }
    }
  })()

  tosBackupCalibrationState.set(dataDir, {
    status: prev?.status || 'uncalibrated',
    lastSyncedAt: prev?.lastSyncedAt || 0,
    lastAttemptAt: nowMs,
    inflight: run,
    lastError: prev?.lastError || '',
  })
  return run
}

function sampleHostCpuPercent(load1m, coreCount) {
  try {
    const list = cpus()
    if (!Array.isArray(list) || list.length === 0) return null
    let idle = 0
    let total = 0
    for (const core of list) {
      const t = core?.times || {}
      const cIdle = Number(t.idle) || 0
      const cTotal = (Number(t.user) || 0) + (Number(t.nice) || 0) + (Number(t.sys) || 0) + (Number(t.irq) || 0) + cIdle
      idle += cIdle
      total += cTotal
    }
    const prev = lastCpuSample
    lastCpuSample = { idle, total, at: Date.now() }
    if (prev && total > prev.total && (total - prev.total) >= 100) {
      const busyRatio = 1 - (idle - prev.idle) / (total - prev.total)
      return Math.max(0, Math.min(100, Math.round(busyRatio * 1000) / 10))
    }
  } catch {}
  if (typeof load1m === 'number' && Number.isFinite(load1m) && coreCount > 0) {
    return Math.max(0, Math.min(100, Math.round((load1m / coreCount) * 1000) / 10))
  }
  return null
}

function collectServerAndStorageStatus(nowMs = Date.now()) {
  const dataDir = resolveDataDirectory()
  const cached = infraStatusCache.get(dataDir)
  if (cached && nowMs >= cached.at && (nowMs - cached.at) < INFRA_CACHE_TTL_MS) {
    return { serverStatus: cached.serverStatus, storageStatus: cached.storageStatus }
  }

  const nowIso = new Date(nowMs).toISOString()
  let cpuCores = null
  try { cpuCores = cpus()?.length || null } catch {}
  let loadAvg1m = null
  let loadAvg5m = null
  try {
    const [l1, l5] = loadavg()
    if (Number.isFinite(l1)) loadAvg1m = Math.round(l1 * 100) / 100
    if (Number.isFinite(l5)) loadAvg5m = Math.round(l5 * 100) / 100
  } catch {}
  const cpuPercent = sampleHostCpuPercent(loadAvg1m, cpuCores || 1)

  let memTotalGb = null
  let memUsedGb = null
  let memPercent = null
  try {
    const tot = totalmem()
    const free = freemem()
    if (Number.isFinite(tot) && tot > 0 && Number.isFinite(free)) {
      const used = Math.max(0, tot - free)
      memTotalGb = Math.round((tot / (1024 ** 3)) * 10) / 10
      memUsedGb = Math.round((used / (1024 ** 3)) * 10) / 10
      memPercent = Math.max(0, Math.min(100, Math.round((used / tot) * 1000) / 10))
    }
  } catch {}

  let processRssMb = null
  try {
    processRssMb = Math.round((process.memoryUsage().rss || 0) / (1024 * 1024))
  } catch {}

  let diskFreeGb = null
  let diskTotalGb = null
  let diskUsedPercent = null
  try {
    mkdirSync(dataDir, { recursive: true })
    const fsStat = statfsSync(dataDir)
    const bsize = Number(fsStat.bsize) || Number(fsStat.frsize) || 4096
    const totalBytes = (Number(fsStat.blocks) || 0) * bsize
    const availBytes = (Number(fsStat.bavail ?? fsStat.bfree) || 0) * bsize
    if (totalBytes > 0) {
      diskTotalGb = Math.round((totalBytes / (1024 ** 3)) * 10) / 10
      diskFreeGb = Math.min(diskTotalGb, Math.round((Math.max(0, availBytes) / (1024 ** 3)) * 10) / 10)
      diskUsedPercent = Math.max(0, Math.min(100, Math.round(((totalBytes - Math.max(0, availBytes)) / totalBytes) * 1000) / 10))
    }
  } catch {}

  let hostUptimeSec = null
  try { hostUptimeSec = Math.max(0, Math.floor(osUptime())) } catch {}
  const processUptimeSec = Math.max(0, Math.floor(process.uptime()))

  const serverWarnings = []
  let serverLamp = 'green'
  if (diskFreeGb !== null && diskFreeGb < 3) {
    serverLamp = 'red'
    serverWarnings.push(`系统盘剩余不足 3 GB（仅剩 ${diskFreeGb} GB）`)
  } else if (diskFreeGb !== null && diskFreeGb < 6) {
    if (serverLamp === 'green') serverLamp = 'yellow'
    serverWarnings.push(`系统盘剩余偏少（剩 ${diskFreeGb} GB）`)
  }
  if (memPercent !== null && memPercent >= 92) {
    serverLamp = 'red'
    serverWarnings.push(`内存占用过高（${Math.round(memPercent)}%）`)
  } else if (memPercent !== null && memPercent >= 82) {
    if (serverLamp === 'green') serverLamp = 'yellow'
    serverWarnings.push(`内存占用较高（${Math.round(memPercent)}%）`)
  }
  if (cpuPercent !== null && cpuPercent >= 90) {
    serverLamp = 'red'
    serverWarnings.push(`CPU 占用过高（${Math.round(cpuPercent)}%）`)
  } else if (cpuPercent !== null && cpuPercent >= 75) {
    if (serverLamp === 'green') serverLamp = 'yellow'
    serverWarnings.push(`CPU 占用较高（${Math.round(cpuPercent)}%）`)
  }

  let serverHost = ''
  try { serverHost = sanitizeOpsText(hostname() || '', 80) } catch {}

  const serverStatus = {
    name: '火山云服务器',
    host: serverHost,
    lamp: serverLamp,
    healthy: serverLamp !== 'red',
    cpuCores,
    cpuPercent,
    loadAvg1m,
    loadAvg5m,
    memUsedGb,
    memTotalGb,
    memPercent,
    processRssMb,
    diskFreeGb,
    diskTotalGb,
    diskUsedPercent,
    uptimeSeconds: hostUptimeSec,
    processUptimeSeconds: processUptimeSec,
    warnings: serverWarnings,
    collectedAt: nowIso,
  }

  // 数据库与云存储状态采集
  let sqliteBytes = 0
  for (const fname of ['workbench.sqlite', 'workbench.sqlite-wal']) {
    try {
      const st = statSync(join(dataDir, fname))
      if (st.isFile()) sqliteBytes += st.size
    } catch {}
  }
  const sqliteSizeMb = Math.round((sqliteBytes / (1024 * 1024)) * 10) / 10

  let topicsIndexedCount = 0
  let expiredPendingBytes = 0
  let expiredPendingFiles = 0
  let mediaUsage = { totalBytes: 0, totalFiles: 0, byCategory: {} }
  let indexedDbBackups = []
  if (!cloud) {
    try {
      const ledger = getFastOpsStorageLedger(nowIso, dataDir)
      topicsIndexedCount = ledger.topicsIndexedCount
      expiredPendingFiles = ledger.expiredPendingFiles
      expiredPendingBytes = ledger.expiredPendingBytes
      mediaUsage = ledger.mediaUsage
      indexedDbBackups = ledger.dbBackups || []
    } catch {}
  }
  const byCat = mediaUsage.byCategory || {}
  const sumCatBytes = keys => keys.reduce((s, k) => s + (Number(byCat[k]?.bytes) || 0), 0)
  const sumCatFiles = keys => keys.reduce((s, k) => s + (Number(byCat[k]?.files) || 0), 0)
  const reviewBytes = sumCatBytes(['review-raw', 'review-smooth', 'review-video', 'review-videos', 'review'])
  const topicMediaBytes = sumCatBytes(['topic-video', 'topic-thumb', 'topic-media', 'topic-thumbs'])
  const coverBytes = sumCatBytes(['cover-final', 'cover-draft', 'cover', 'covers'])
  const studioBytes = sumCatBytes(['studio-temp', 'studio-preview', 'studio', 'studio-file', 'studio-files'])
  const backupBytes = sumCatBytes(['db-backup', 'skill-backup'])
  const backupFiles = sumCatFiles(['db-backup', 'skill-backup'])
  const ledgerTotalBytes = Number(mediaUsage.totalBytes) || 0
  const ledgerTotalFiles = Number(mediaUsage.totalFiles) || 0
  const activeMediaBytes = Math.max(0, ledgerTotalBytes - backupBytes)
  const activeMediaFiles = Math.max(0, ledgerTotalFiles - backupFiles)

  const tosEnabled = Boolean(isTosEnabled())
  let latestBackupDay = ''
  let latestBackupAt = null
  let backupCount = 0
  let backupKnown = true
  let cachedBackup = null
  const calInfo = tosBackupCalibrationState.get(dataDir)
  const backupSyncStatus = tosEnabled ? (calInfo?.status || 'uncalibrated') : 'local'

  if (tosEnabled) {
    const validIndexed = indexedDbBackups
      .map(row => {
        const m = row.objectKey.match(DB_BACKUP_KEY_RE)
        if (!m) return null
        const day = m[1]
        const rawTs = row.createdAt || row.updatedAt || ''
        const parsedIso = rawTs && Number.isFinite(Date.parse(rawTs))
          ? new Date(Date.parse(rawTs)).toISOString()
          : `${day}T00:00:00.000Z`
        return { day, at: parsedIso }
      })
      .filter(Boolean)
      .sort((a, b) => a.day.localeCompare(b.day) || (a.at || '').localeCompare(b.at || ''))
    const cachedCount = validIndexed.length
    const cachedLast = cachedCount > 0 ? validIndexed[cachedCount - 1] : null
    cachedBackup = {
      count: cachedCount,
      latestBackupDay: cachedLast ? cachedLast.day : null,
      latestBackupAt: cachedLast ? cachedLast.at : null,
      lastSyncedAt: calInfo?.lastSyncedAt ? new Date(calInfo.lastSyncedAt).toISOString() : null,
    }
    if (backupSyncStatus === 'synced') {
      backupKnown = true
      backupCount = cachedCount
      if (cachedLast) {
        latestBackupDay = cachedLast.day
        latestBackupAt = cachedLast.at
      }
    } else {
      backupKnown = false
      backupCount = 0
      latestBackupDay = ''
      latestBackupAt = null
      if (!calInfo?.inflight && (nowMs - (calInfo?.lastAttemptAt || 0)) >= TOS_BACKUP_ERROR_RETRY_MS) {
        void calibrateTosDatabaseBackups(dataDir).catch(() => {})
      }
    }
  } else {
    try {
      const backupDir = join(dataDir, 'backups', 'db')
      if (existsSync(backupDir)) {
        const files = readdirSync(backupDir).filter(f => /^workbench-\d{4}-\d{2}-\d{2}\.sqlite\.gz$/.test(f)).sort()
        backupCount = files.length
        if (files.length > 0) {
          const lastFile = files[files.length - 1]
          const m = lastFile.match(/^workbench-(\d{4}-\d{2}-\d{2})\.sqlite\.gz$/)
          if (m) latestBackupDay = m[1]
          try {
            latestBackupAt = new Date(statSync(join(backupDir, lastFile)).mtimeMs).toISOString()
          } catch {}
        }
      }
    } catch {}
  }

  const shanghaiToday = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(nowMs))
  const backedUpToday = backupKnown
    ? Boolean(latestBackupDay && latestBackupDay >= shanghaiToday)
    : null
  const backupState = !backupKnown
    ? 'unknown'
    : backupCount > 0
      ? (backedUpToday ? 'backed_up_today' : 'stale')
      : 'none'

  const storageWarnings = []
  let storageLamp = 'green'
  if (tosEnabled && backupSyncStatus === 'error') {
    storageLamp = 'yellow'
    storageWarnings.push('云存储桶备份状态校准失败，当前无法确认远端快照最新状态')
  } else if (backupKnown && backupCount > 0) {
    const ageHours = latestBackupAt ? (nowMs - Date.parse(latestBackupAt)) / 3600000 : NaN
    const dayDiff = latestBackupDay
      ? (Date.parse(`${shanghaiToday}T00:00:00.000Z`) - Date.parse(`${latestBackupDay}T00:00:00.000Z`)) / 86400000
      : 0
    if ((Number.isFinite(ageHours) && ageHours > 48) || (Number.isFinite(dayDiff) && dayDiff > 2)) {
      storageLamp = 'yellow'
      storageWarnings.push('数据库自动快照已超过 48 小时未更新')
    }
  }

  const storageStatus = {
    name: '数据库与云存储',
    cloud: Boolean(cloud),
    tosEnabled,
    storageMode: tosEnabled ? 'volc-tos' : (cloud ? 'vercel-blob' : 'local-disk'),
    lamp: storageLamp,
    healthy: storageLamp !== 'red',
    sqliteSizeBytes: sqliteBytes,
    sqliteSizeMb,
    topicsIndexedCount,
    mediaTotalBytes: activeMediaBytes,
    mediaTotalFiles: activeMediaFiles,
    ledgerTotalBytes,
    ledgerTotalFiles,
    reviewBytes,
    topicMediaBytes,
    coverBytes,
    studioBytes,
    backupBytes,
    backupFiles,
    expiredPendingBytes,
    expiredPendingFiles,
    latestBackupDay: latestBackupDay || null,
    latestBackupAt,
    backupCount,
    backupKnown,
    backupState,
    backupSyncStatus,
    backedUpToday,
    ...(cachedBackup ? { cachedBackup } : {}),
    warnings: storageWarnings,
    collectedAt: nowIso,
  }

  const svcProbe = collectServerServicesStatus({
    backupState,
    latestBackupDay,
    tosEnabled,
    nowMs,
  })
  serverStatus.services = svcProbe.services
  if (!svcProbe.probeFailed) {
    applyServerServicesAlerts(serverStatus, svcProbe.services, svcProbe.isLinuxSystemd)
  }

  if (infraStatusCache.size >= 16) infraStatusCache.clear()
  infraStatusCache.set(dataDir, { at: nowMs, serverStatus, storageStatus })
  return { serverStatus, storageStatus }
}

const VALID_EGO_SLOTS = new Set(['default', 'xhs-backup'])
const QR_SNAPSHOT_TTL_MS = 3 * 60 * 1000
const MAX_QR_IMAGE_CHARS = 750_000
const MAX_QR_CACHE_ENTRIES = 8
const MAX_QR_CACHE_TOTAL_CHARS = 3_500_000
const MAX_BURNED_QR_IDS = 200
const commandWaiters = new Set()
// 内存级「用完即焚」远程扫码截图暂存表（按 commandId 精确隔离，绑定发起人）：严禁写入磁盘 JSON 或日志，3 分钟自动销毁
const ephemeralQrSnapshots = new Map()
const latestQrCommandBySlot = new Map()
const burnedQrIds = new Map()
let qrGenerationCounter = 0

function allocateNextQrGenSeq(data) {
  let maxSeen = Math.max(qrGenerationCounter, Number(data?.nextQrGenSeq) || 0)
  if (Array.isArray(data?.controlCommands)) {
    for (const c of data.controlCommands) {
      if (Number.isFinite(c?.qrGenSeq) && c.qrGenSeq > maxSeen) {
        maxSeen = c.qrGenSeq
      }
    }
  }
  for (const s of ephemeralQrSnapshots.values()) {
    if (Number.isFinite(s?.qrGenSeq) && s.qrGenSeq > maxSeen) {
      maxSeen = s.qrGenSeq
    }
  }
  const nextSeq = maxSeen + 1
  qrGenerationCounter = nextSeq
  if (data && typeof data === 'object') {
    data.nextQrGenSeq = nextSeq
  }
  return nextSeq
}

function parseQrSessionClientTs(qrSessionId) {
  if (typeof qrSessionId !== 'string') return NaN
  const m = qrSessionId.match(/^qrs-([0-9a-z]+)-\d+$/i)
  if (!m) return NaN
  const ts = parseInt(m[1], 36)
  return Number.isFinite(ts) && ts > 1_000_000_000_000 ? ts : NaN
}

function recordBurnedQrId(id, nowMs = Date.now()) {
  if (!id || typeof id !== 'string') return
  burnedQrIds.set(id, nowMs)
  while (burnedQrIds.size > MAX_BURNED_QR_IDS) {
    const oldest = burnedQrIds.keys().next().value
    if (!oldest) break
    burnedQrIds.delete(oldest)
  }
}

function isQrIdBurned(id) {
  return Boolean(id && burnedQrIds.has(id))
}

function pruneExpiredQrSnapshots(nowMs = Date.now()) {
  for (const [cmdId, entry] of ephemeralQrSnapshots.entries()) {
    if (!entry || entry.expiresAt <= nowMs || isQrIdBurned(cmdId) || isQrIdBurned(entry.qrSessionId)) {
      if (entry) {
        recordBurnedQrId(cmdId, nowMs)
        if (entry.qrSessionId) recordBurnedQrId(entry.qrSessionId, nowMs)
      }
      ephemeralQrSnapshots.delete(cmdId)
      const slotKey = `${entry?.platform}:${entry?.slot}`
      if (latestQrCommandBySlot.get(slotKey) === cmdId) {
        latestQrCommandBySlot.delete(slotKey)
      }
    }
  }
  for (const [slotKey, cmdId] of latestQrCommandBySlot.entries()) {
    if (!ephemeralQrSnapshots.has(cmdId)) {
      latestQrCommandBySlot.delete(slotKey)
    }
  }
  for (const [bId, ts] of burnedQrIds.entries()) {
    if (nowMs - ts > CONTROL_COMMAND_TTL_MS) burnedQrIds.delete(bId)
  }
}

function validateLiveQrSnapshotForVerify({
  captureCommandId = '',
  qrSessionId = '',
  platform = '',
  slot = '',
  ownerAccountId = '',
  nowMs = Date.now(),
} = {}) {
  pruneExpiredQrSnapshots(nowMs)
  if (!captureCommandId || !qrSessionId || !platform || !slot) return false
  if (isQrIdBurned(captureCommandId) || isQrIdBurned(qrSessionId)) return false
  if (latestQrCommandBySlot.get(`${platform}:${slot}`) !== captureCommandId) return false
  const snap = ephemeralQrSnapshots.get(captureCommandId)
  if (!snap || snap.expiresAt <= nowMs) return false
  if (snap.platform !== platform || snap.slot !== slot) return false
  if (!snap.qrSessionId || snap.qrSessionId !== qrSessionId) return false
  if (ownerAccountId && snap.ownerAccountId && snap.ownerAccountId !== ownerAccountId) return false
  return true
}

setInterval(() => pruneExpiredQrSnapshots(), 30_000).unref()

function storeEphemeralQrSnapshot(entry, nowMs = Date.now()) {
  pruneExpiredQrSnapshots(nowMs)
  const slotKey = `${entry.platform}:${entry.slot}`
  // 先移除同槽位旧图，确保同一槽位只保留最新一次有效截图
  for (const [existingId, prev] of ephemeralQrSnapshots.entries()) {
    if (prev.platform === entry.platform && prev.slot === entry.slot && existingId !== entry.commandId) {
      recordBurnedQrId(existingId, nowMs)
      ephemeralQrSnapshots.delete(existingId)
    }
  }
  ephemeralQrSnapshots.set(entry.commandId, entry)
  latestQrCommandBySlot.set(slotKey, entry.commandId)

  // 容量与总字节数硬上限淘汰（FIFO）
  const totalChars = () => {
    let sum = 0
    for (const item of ephemeralQrSnapshots.values()) sum += (item.imageDataUrl?.length || 0)
    return sum
  }
  while (
    ephemeralQrSnapshots.size > MAX_QR_CACHE_ENTRIES ||
    (ephemeralQrSnapshots.size > 1 && totalChars() > MAX_QR_CACHE_TOTAL_CHARS)
  ) {
    const oldestKey = ephemeralQrSnapshots.keys().next().value
    if (!oldestKey || oldestKey === entry.commandId) break
    const victim = ephemeralQrSnapshots.get(oldestKey)
    ephemeralQrSnapshots.delete(oldestKey)
    if (victim && latestQrCommandBySlot.get(`${victim.platform}:${victim.slot}`) === oldestKey) {
      latestQrCommandBySlot.delete(`${victim.platform}:${victim.slot}`)
    }
  }
}

function burnSlotQrSnapshots(platform, slot, nowMs = Date.now(), {
  ownerAccountId = '',
  onlyCommandId = '',
  onlySessionId = '',
  maxCapturedAtMs = Infinity,
} = {}) {
  let removed = false
  for (const [cmdId, entry] of ephemeralQrSnapshots.entries()) {
    if (entry.platform !== platform || entry.slot !== slot) continue
    if (ownerAccountId && entry.ownerAccountId && entry.ownerAccountId !== ownerAccountId) continue
    if (onlyCommandId && cmdId !== onlyCommandId) continue
    if (onlySessionId && entry.qrSessionId !== onlySessionId) continue
    const capMs = Date.parse(entry.capturedAt || '')
    if (Number.isFinite(maxCapturedAtMs) && Number.isFinite(capMs) && capMs > maxCapturedAtMs) continue
    recordBurnedQrId(cmdId, nowMs)
    if (entry.qrSessionId) recordBurnedQrId(entry.qrSessionId, nowMs)
    ephemeralQrSnapshots.delete(cmdId)
    if (latestQrCommandBySlot.get(`${platform}:${slot}`) === cmdId) {
      latestQrCommandBySlot.delete(`${platform}:${slot}`)
    }
    removed = true
  }
  if (!onlyCommandId && !onlySessionId && !ownerAccountId && !Number.isFinite(maxCapturedAtMs)) {
    latestQrCommandBySlot.delete(`${platform}:${slot}`)
  }
  return removed
}

const heldSingleInstanceLocks = new Map()

export function assertSingleOpsInstance(customDir = getDataDirectory()) {
  if (cloud || process.env.VF_ALLOW_MULTI_INSTANCE === '1') return { ok: true, mode: 'multi-allowed' }
  const resolvedDir = String(customDir || getDataDirectory())
  const existingHeld = heldSingleInstanceLocks.get(resolvedDir)
  if (existingHeld && existingHeld.pid === process.pid) {
    return { ok: true, mode: 'single-instance', pid: process.pid }
  }
  mkdirSync(resolvedDir, { recursive: true })
  const pidPath = join(resolvedDir, '.ops-monitor-instance.pid')
  const reclaimMutexDir = pidPath + '.reclaim.lck'

  const publishAtomicPidFile = () => {
    const stagingPath = `${pidPath}.init.${process.pid}.${randomUUID().slice(0, 8)}`
    let fd = null
    try {
      writeFileSync(stagingPath, `${process.pid}\n`, { mode: 0o600 })
      fd = openSync(stagingPath, 'r')
      linkSync(stagingPath, pidPath)
    } catch (err) {
      if (fd !== null) {
        try { closeSync(fd) } catch {}
      }
      throw err
    } finally {
      try { rmSync(stagingPath, { force: true }) } catch {}
    }
    try {
      const fdIno = fstatSync(fd).ino
      const pathIno = statSync(pidPath).ino
      const diskPid = Number(readFileSync(pidPath, 'utf8').trim())
      if (fdIno !== pathIno || diskPid !== process.pid) {
        try { closeSync(fd) } catch {}
        throw new Error('单实例锁发布校验未通过（检测到并发覆盖）')
      }
    } catch (verifyErr) {
      try { closeSync(fd) } catch {}
      throw verifyErr
    }
    heldSingleInstanceLocks.set(resolvedDir, { fd, pid: process.pid, pidPath })
    const cleanup = () => {
      const cur = heldSingleInstanceLocks.get(resolvedDir)
      if (cur && cur.fd === fd) {
        heldSingleInstanceLocks.delete(resolvedDir)
        let heldIno = null
        try { heldIno = fstatSync(fd).ino } catch {}
        try { closeSync(fd) } catch {}
        try {
          const curStat = statSync(pidPath)
          const onDisk = Number(readFileSync(pidPath, 'utf8').trim())
          if (onDisk === process.pid && (heldIno === null || curStat.ino === heldIno)) {
            rmSync(pidPath, { force: true })
          }
        } catch {}
      }
    }
    process.once('exit', cleanup)
    return { ok: true, mode: 'single-instance', pid: process.pid }
  }

  try {
    return publishAtomicPidFile()
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err
  }

  // P2-23：通过先写完整 PID 再原子 linkSync 发布，锁文件在正常启动全过程（即使慢于数秒）绝不出现空文件窗口；
  // 存在历史锁文件时，先获取原子目录互斥锁再校验与接管，空/损坏的接管记录超 3 秒后经原子重命名互斥清理
  const isPidAlive = pidNum => {
    if (!Number.isInteger(pidNum) || pidNum <= 0) return false
    if (pidNum === process.pid) return true
    try {
      process.kill(pidNum, 0)
      return true
    } catch (killErr) {
      return killErr?.code === 'EPERM'
    }
  }

  let gotReclaimMutex = false
  const reclaimOwnerPath = join(reclaimMutexDir, 'owner.pid')
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      mkdirSync(reclaimMutexDir)
      gotReclaimMutex = true
      const ownerTmp = join(reclaimMutexDir, `owner.${process.pid}.${randomUUID().slice(0, 6)}.tmp`)
      try {
        writeFileSync(ownerTmp, `${process.pid}\n`, { mode: 0o600 })
        renameSync(ownerTmp, reclaimOwnerPath)
      } catch {
        try { rmSync(ownerTmp, { force: true }) } catch {}
      }
      break
    } catch {
      if (attempt === 0) {
        let reclaimDead = false
        let ownerPid = 0
        try {
          ownerPid = Number(readFileSync(reclaimOwnerPath, 'utf8').trim())
        } catch {
          ownerPid = 0
        }
        if (Number.isInteger(ownerPid) && ownerPid > 0) {
          if (!isPidAlive(ownerPid)) reclaimDead = true
        } else {
          try {
            const dirAge = Date.now() - statSync(reclaimMutexDir).mtimeMs
            let ownerAge = dirAge
            try {
              ownerAge = Math.min(dirAge, Date.now() - statSync(reclaimOwnerPath).mtimeMs)
            } catch {}
            if (dirAge >= 3000 && ownerAge >= 3000) reclaimDead = true
          } catch {}
        }
        if (reclaimDead) {
          const retiredDir = `${reclaimMutexDir}.stale.${process.pid}.${randomUUID().slice(0, 6)}`
          try {
            renameSync(reclaimMutexDir, retiredDir)
            rmSync(retiredDir, { recursive: true, force: true })
            continue
          } catch {}
        }
      }
      throw new Error('运维远控与内存扫码模块仅支持单实例运行（检测到并发实例正在启动或接管锁）')
    }
  }

  try {
    let existingPid = 0
    try {
      existingPid = Number(readFileSync(pidPath, 'utf8').trim())
    } catch {
      existingPid = 0
    }
    if (!Number.isInteger(existingPid) || existingPid <= 0) {
      let ageMs = 0
      try {
        ageMs = Date.now() - statSync(pidPath).mtimeMs
      } catch {
        ageMs = 0
      }
      if (ageMs < 2000) {
        throw new Error('运维远控与内存扫码模块仅支持单实例运行（检测到另一实例正在初始化锁文件）')
      }
    } else if (existingPid !== process.pid && isPidAlive(existingPid)) {
      throw new Error(`运维远控与内存扫码模块仅支持单实例运行（检测到同数据目录已有存活进程 PID ${existingPid}）`)
    }
    rmSync(pidPath, { force: true })
    return publishAtomicPidFile()
  } finally {
    if (gotReclaimMutex) {
      try { rmSync(reclaimMutexDir, { recursive: true, force: true }) } catch {}
    }
  }
}

const ADMIN_EMAIL_TOKEN_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])+)+$/i

function parseConfiguredOpsAdminEmails() {
  const configured = Object.hasOwn(process.env, 'VF_OPS_ADMIN_EMAILS') && process.env.VF_OPS_ADMIN_EMAILS !== undefined
  if (!configured) {
    return { configured: false, emails: new Set() }
  }
  const tokens = String(process.env.VF_OPS_ADMIN_EMAILS || '')
    .split(/[,;\s]+/)
    .map(s => s.trim().toLowerCase())
    .filter(s => s && ADMIN_EMAIL_TOKEN_RE.test(s))
  return { configured: true, emails: new Set(tokens) }
}

export function canControlOps(actor) {
  if (!actor?.id) return false
  const adminCfg = parseConfiguredOpsAdminEmails()
  if (adminCfg.configured) {
    const email = String(actor.username || '').trim().toLowerCase()
    return adminCfg.emails.size > 0 && Boolean(email) && adminCfg.emails.has(email)
  }
  return actor.isSuperAdmin === true || actor.role === 'admin' || actor.role === 'super_admin' || actor.roleId === 'admin'
}

export function assertOpsControlAccess(actor) {
  if (!actor?.id) fail('请先登录账号', 401)
  if (!canControlOps(actor)) {
    fail('你没有 Mac mini 运维远控操作权限', 403)
  }
}

export function canAccessOpsSystemAdmin(actor) {
  if (!actor?.id) return false
  const adminCfg = parseConfiguredOpsAdminEmails()
  if (adminCfg.configured) {
    const email = String(actor.username || '').trim().toLowerCase()
    return adminCfg.emails.size > 0 && Boolean(email) && adminCfg.emails.has(email)
  }
  return actor.isSuperAdmin === true || actor.role === 'admin' || actor.role === 'super_admin' || actor.roleId === 'admin'
}

export function assertOpsSystemAdminAccess(actor) {
  if (!actor?.id) fail('请先登录账号', 401)
  if (!canAccessOpsSystemAdmin(actor)) {
    fail('仅系统管理员可执行数据库备份与媒体清理操作', 403)
  }
}

function listActiveQrSnapshotMeta(nowMs = Date.now(), actorId = '') {
  pruneExpiredQrSnapshots(nowMs)
  return [...ephemeralQrSnapshots.values()]
    .filter(entry => !actorId || !entry.ownerAccountId || entry.ownerAccountId === actorId)
    .map(entry => ({
      key: `${entry.platform}:${entry.slot}`,
      platform: entry.platform,
      slot: entry.slot,
      commandId: entry.commandId,
      qrSessionId: entry.qrSessionId || '',
      capturedAt: entry.capturedAt,
      expiresAt: new Date(entry.expiresAt).toISOString(),
    }))
}

export function readQrSnapshot(input = {}, actor, nowMs = Date.now()) {
  assertOpsControlAccess(actor)
  pruneExpiredQrSnapshots(nowMs)
  const platform = normalizePlatformKey(input.platform)
  const slot = cleanIdentifier(input.slot, 40, 'default')
  const requestedCmdId = cleanIdentifier(input.commandId, 80, '')
  const requestedSessionId = cleanIdentifier(input.qrSessionId, 80, '')

  let entry = null
  if (requestedCmdId) {
    const byCmd = ephemeralQrSnapshots.get(requestedCmdId)
    if (byCmd && (!platform || byCmd.platform === platform) && (!slot || byCmd.slot === slot)) {
      entry = byCmd
    }
  } else {
    const latestId = latestQrCommandBySlot.get(`${platform}:${slot}`)
    if (latestId) entry = ephemeralQrSnapshots.get(latestId) || null
  }

  if (
    !entry ||
    (requestedSessionId && entry.qrSessionId && entry.qrSessionId !== requestedSessionId) ||
    (entry.ownerAccountId && entry.ownerAccountId !== actor.id)
  ) {
    return {
      ok: true,
      available: false,
      platform,
      slot,
      imageDataUrl: '',
      capturedAt: null,
      expiresAt: null,
      commandId: requestedCmdId || '',
    }
  }
  return {
    ok: true,
    available: true,
    platform: entry.platform,
    slot: entry.slot,
    commandId: entry.commandId,
    qrSessionId: entry.qrSessionId || '',
    ...(input.checkOnly ? {} : { imageDataUrl: entry.imageDataUrl }),
    capturedAt: entry.capturedAt,
    expiresAt: new Date(entry.expiresAt).toISOString(),
  }
}

export async function clearQrSnapshot(input = {}, actor, nowMs = Date.now()) {
  assertOpsControlAccess(actor)
  pruneExpiredQrSnapshots(nowMs)

  if (input?.all) {
    let cleared = 0
    for (const [cmdId, entry] of ephemeralQrSnapshots.entries()) {
      if (!entry.ownerAccountId || entry.ownerAccountId === actor.id) {
        recordBurnedQrId(cmdId, nowMs)
        if (entry.qrSessionId) recordBurnedQrId(entry.qrSessionId, nowMs)
        ephemeralQrSnapshots.delete(cmdId)
        if (latestQrCommandBySlot.get(`${entry.platform}:${entry.slot}`) === cmdId) {
          latestQrCommandBySlot.delete(`${entry.platform}:${entry.slot}`)
        }
        cleared++
      }
    }
    pruneExpiredQrSnapshots(nowMs)
    return { ok: true, burned: cleared > 0, cleared }
  }

  const platform = normalizePlatformKey(input?.platform)
  const slot = cleanIdentifier(input?.slot, 40, 'default')
  const targetCmdId = cleanIdentifier(input?.commandId, 80, '')
  const targetSessionId = cleanIdentifier(input?.qrSessionId, 80, '')
  const closeRemoteTab = Boolean(input?.closeRemoteTab)
  const burnOwnedSlot = Boolean(input?.burnOwnedSlot) || (!targetCmdId && !targetSessionId)

  // P0-05 & P1-1 & P1-13：严格核对所有权与会话代次边界——针对旧码 A（携带 commandId / qrSessionId）延迟到达的 burnOwnedSlot + closeRemoteTab，
  // 只能销毁 <= 目标代次（targetGenSeq / targetCreatedMs）的同槽旧图与旧指令，严禁误杀后续已重新签发的新码 B 或关闭 B 的远端扫码标签页！
  let foreignOwned = false
  let existed = false
  let shouldWake = false
  let burnedByCommandOwner = false

  if (targetCmdId || targetSessionId || ((closeRemoteTab || burnOwnedSlot) && platform)) {
    const nowIso = new Date(nowMs).toISOString()
    await queueMonitorWrite(async () => {
      const { data, etag } = await readJson(monitorPath, emptyMonitor, true)
      const { list, expiredChanged } = ensureControlCommands(data, nowMs)
      let mutated = expiredChanged
      let sawForeignCommand = false

      // 解析本次销毁请求对应的代次上界（仅当显式指定了 targetCmdId 或 targetSessionId 时限制上界；无 ID 的纯槽位清理不限上界）
      const hasExplicitTargetId = Boolean(targetCmdId || targetSessionId)
      let cutoffGenSeq = hasExplicitTargetId ? -1 : Infinity
      let cutoffCreatedMs = hasExplicitTargetId ? -1 : Infinity
      let foundTargetRecord = !hasExplicitTargetId

      if (hasExplicitTargetId) {
        for (const [cmdId, entry] of ephemeralQrSnapshots.entries()) {
          if ((targetCmdId && cmdId === targetCmdId) || (targetSessionId && entry.qrSessionId === targetSessionId)) {
            if (entry.ownerAccountId && entry.ownerAccountId !== actor.id) {
              foreignOwned = true
            } else {
              foundTargetRecord = true
              if (Number.isFinite(entry.qrGenSeq)) cutoffGenSeq = Math.max(cutoffGenSeq, entry.qrGenSeq)
              const cMs = Number(entry.createdMs) || Date.parse(entry.capturedAt || '')
              if (Number.isFinite(cMs)) cutoffCreatedMs = Math.max(cutoffCreatedMs, cMs)
            }
          }
        }
        for (const cmd of list) {
          if (!cmd) continue
          const isDirectTarget =
            (targetCmdId && (cmd.id === targetCmdId || cmd.captureCommandId === targetCmdId)) ||
            (targetSessionId && cmd.qrSessionId === targetSessionId)
          if (!isDirectTarget) continue
          if (cmd.createdBy?.id && cmd.createdBy.id !== actor.id) {
            sawForeignCommand = true
            foreignOwned = true
          } else {
            foundTargetRecord = true
            if (Number.isFinite(cmd.qrGenSeq)) cutoffGenSeq = Math.max(cutoffGenSeq, cmd.qrGenSeq)
            const cMs = Number(cmd.createdMs) || Date.parse(cmd.createdAt || '')
            if (Number.isFinite(cMs)) cutoffCreatedMs = Math.max(cutoffCreatedMs, cMs)
          }
        }
        for (const hist of Array.isArray(data.qrSessionHistory) ? data.qrSessionHistory : []) {
          if (!hist) continue
          const isHistMatch = (targetCmdId && hist.id === targetCmdId) || (targetSessionId && hist.qrSessionId === targetSessionId)
          if (!isHistMatch) continue
          if (hist.ownerId && hist.ownerId !== actor.id) {
            sawForeignCommand = true
            foreignOwned = true
          } else {
            foundTargetRecord = true
            if (Number.isFinite(hist.qrGenSeq)) cutoffGenSeq = Math.max(cutoffGenSeq, hist.qrGenSeq)
            if (Number.isFinite(hist.createdMs)) cutoffCreatedMs = Math.max(cutoffCreatedMs, hist.createdMs)
          }
        }
        // 若目标会话因 429 等原因从未入队（!targetCmdId && targetSessionId && !foundTargetRecord），回退使用客户端时间戳或当前销毁时刻清理该用户在同槽上的前序残留图；所有已入队历史会话均已持久化在 qrSessionHistory 中精确命中代次上界
        if (!foundTargetRecord && !foreignOwned && !targetCmdId && targetSessionId) {
          const parsedClientTs = parseQrSessionClientTs(targetSessionId)
          cutoffCreatedMs = Number.isFinite(parsedClientTs) ? parsedClientTs : nowMs
        }
      }

      const isEntryWithinCutoff = (itemGenSeq, itemCreatedMs, isExactIdMatch) => {
        if (isExactIdMatch) return true
        if (!burnOwnedSlot) return false
        if (!hasExplicitTargetId) return true
        if (cutoffGenSeq >= 0 && Number.isFinite(itemGenSeq) && itemGenSeq > 0) {
          return itemGenSeq <= cutoffGenSeq
        }
        if (cutoffCreatedMs >= 0 && Number.isFinite(itemCreatedMs) && itemCreatedMs > 0) {
          return itemCreatedMs <= cutoffCreatedMs
        }
        return false
      }

      if (!foreignOwned) {
        for (const [cmdId, entry] of ephemeralQrSnapshots.entries()) {
          const sameSlot = Boolean(burnOwnedSlot && platform && entry.platform === platform && entry.slot === slot)
          const idMatch = Boolean((targetCmdId && cmdId === targetCmdId) || (targetSessionId && entry.qrSessionId === targetSessionId))
          if (!sameSlot && !idMatch) continue
          if (entry.ownerAccountId && entry.ownerAccountId !== actor.id) {
            foreignOwned = true
            continue
          }
          const entryCreatedMs = Number(entry.createdMs) || Date.parse(entry.capturedAt || '')
          if (!isEntryWithinCutoff(entry.qrGenSeq, entryCreatedMs, idMatch)) {
            continue
          }
          recordBurnedQrId(cmdId, nowMs)
          if (entry.qrSessionId) recordBurnedQrId(entry.qrSessionId, nowMs)
          ephemeralQrSnapshots.delete(cmdId)
          if (latestQrCommandBySlot.get(`${entry.platform}:${entry.slot}`) === cmdId) {
            latestQrCommandBySlot.delete(`${entry.platform}:${entry.slot}`)
          }
          existed = true
        }
      }

      let targetWasClaimed = existed
      if (!foreignOwned) {
        for (const cmd of list) {
          if (!cmd || (cmd.command !== 'capture_login_qr' && cmd.command !== 'verify_login')) continue
          const idMatch = cmd.command === 'capture_login_qr'
            ? Boolean((targetCmdId && cmd.id === targetCmdId) || (targetSessionId && cmd.qrSessionId === targetSessionId))
            : Boolean((targetCmdId && cmd.captureCommandId === targetCmdId) || (targetSessionId && cmd.qrSessionId === targetSessionId))
          const sameSlotActive = Boolean(
            burnOwnedSlot &&
            platform &&
            cmd.platform === platform &&
            cmd.slot === slot &&
            ['pending', 'executing'].includes(cmd.status)
          )
          if (!idMatch && !sameSlotActive) continue
          if (cmd.createdBy?.id && cmd.createdBy.id !== actor.id) {
            sawForeignCommand = true
            continue
          }
          const cmdCreatedMs = Number(cmd.createdMs) || Date.parse(cmd.createdAt || '')
          if (!isEntryWithinCutoff(cmd.qrGenSeq, cmdCreatedMs, idMatch)) {
            continue
          }
          if (cmd.command === 'capture_login_qr' && (cmd.claimedAt || cmd.status === 'executing' || cmd.status === 'succeeded')) {
            targetWasClaimed = true
          }
          if (cmd.command === 'capture_login_qr') recordBurnedQrId(cmd.id, nowMs)
          if (cmd.captureCommandId) recordBurnedQrId(cmd.captureCommandId, nowMs)
          if (cmd.qrSessionId) recordBurnedQrId(cmd.qrSessionId, nowMs)
          burnedByCommandOwner = true
          if (['pending', 'executing'].includes(cmd.status)) {
            if (cmd.status === 'executing') {
              cmd.cancelRequestedAt = nowIso
              mutated = true
            } else {
              cmd.status = 'canceled'
              cmd.finishedAt = nowIso
              cmd.error = '扫码弹窗已关闭，本次操作请求已取消并销毁'
              mutated = true
            }
          }
        }
      }

      // 若本次是发起人自己尚未入表的新增取消（无他人所有权冲突），记录其指定会话作废以拦截在途截图回执
      if (!foreignOwned && !sawForeignCommand) {
        const anySlotForeignSnap = [...ephemeralQrSnapshots.values()].some(
          e => e.platform === platform && e.slot === slot && e.ownerAccountId && e.ownerAccountId !== actor.id
        )
        if (!anySlotForeignSnap) {
          if (targetCmdId) recordBurnedQrId(targetCmdId, nowMs)
          if (targetSessionId) recordBurnedQrId(targetSessionId, nowMs)
          if (!existed && !burnedByCommandOwner) {
            burnedByCommandOwner = Boolean(targetCmdId || targetSessionId)
          }
        }
      }

      if (!foreignOwned && !sawForeignCommand && closeRemoteTab && ALL_ALLOWED_PLATFORMS.includes(platform) && VALID_EGO_SLOTS.has(slot)) {
        const newerLiveSnapId = latestQrCommandBySlot.get(`${platform}:${slot}`)
        const newerSnapEntry = newerLiveSnapId ? ephemeralQrSnapshots.get(newerLiveSnapId) : null
        const anyRemainingSnapOnSlot = Boolean(newerSnapEntry) || [...ephemeralQrSnapshots.values()].some(
          e => e.platform === platform && e.slot === slot && e.expiresAt > nowMs
        )
        // P1-1 跨进程保护：即使新码 B 签发并驻留在另一工作进程内存中，持久化的 controlCommands 里也存在代数更新且未过期的已成功截图 B，严禁旧码 A 下发关页误杀 B
        const anyNewerLiveCaptureInDb = list.some(c => {
          if (!c || c.command !== 'capture_login_qr' || c.platform !== platform || c.slot !== slot) return false
          if (c.status !== 'succeeded' || c.cancelRequestedAt || isQrIdBurned(c.id) || (c.qrSessionId && isQrIdBurned(c.qrSessionId))) return false
          const finMs = Date.parse(c.finishedAt || c.createdAt || '')
          if (Number.isFinite(finMs) && (nowMs - finMs >= QR_SNAPSHOT_TTL_MS)) return false
          const cCreatedMs = Number(c.createdMs) || Date.parse(c.createdAt || '')
          return !isEntryWithinCutoff(c.qrGenSeq, cCreatedMs, false)
        })
        const hasNewerSessionSnap = anyRemainingSnapOnSlot || anyNewerLiveCaptureInDb
        const anyExecutingOnSlot = list.some(c =>
          c &&
          c.status === 'executing' &&
          ['capture_login_qr', 'verify_login', 'open_platform', 'close_login_tab'].includes(c.command) &&
          c.platform === platform &&
          c.slot === slot
        )
        const newerUncanceledPendingOnSlot = list.some(c =>
          c &&
          c.status === 'pending' &&
          !c.cancelRequestedAt &&
          ['capture_login_qr', 'verify_login', 'open_platform'].includes(c.command) &&
          c.platform === platform &&
          c.slot === slot
        )
        const alreadyClosing = list.some(c =>
          c && ['pending', 'executing'].includes(c.status) && c.command === 'close_login_tab' && c.platform === platform && c.slot === slot
        )
        if (!hasNewerSessionSnap && !newerUncanceledPendingOnSlot && !alreadyClosing) {
          // P1-13：若本次被取消的新刷新请求 B 尚未被节点认领（!targetWasClaimed），关页指令应指向该槽位最后一次被节点实际认领的会话（或无过滤关闭当前槽位扫码页），防止节点因仍持有旧 A 而误跳过关页
          const lastClaimedOnSlot = !targetWasClaimed
            ? list.find(c =>
              c &&
              c.command === 'capture_login_qr' &&
              c.platform === platform &&
              c.slot === slot &&
              Boolean(c.claimedAt) &&
              (!c.createdBy?.id || c.createdBy.id === actor.id)
            )
            : null
          const effCloseSessionId = targetWasClaimed ? targetSessionId : (lastClaimedOnSlot?.qrSessionId || '')
          const effCloseCaptureCmdId = targetWasClaimed ? targetCmdId : (lastClaimedOnSlot?.id || '')

          // P1-13：若同槽仍有正在设备执行中的旧截图/旧核验，或 12 条活动队列已满，一律登记到 pendingCloseLoginTabs 待旧操作结算或腾出容量后自动补投
          const activeNow = list.filter(c => c && (c.status === 'pending' || c.status === 'executing')).length
          if (!anyExecutingOnSlot && activeNow < MAX_ACTIVE_CONTROL_COMMANDS) {
            if (Array.isArray(data.pendingCloseLoginTabs)) {
              data.pendingCloseLoginTabs = data.pendingCloseLoginTabs.filter(item => !(item && item.platform === platform && item.slot === slot))
            }
            list.unshift({
              id: 'cmd-' + randomUUID().slice(0, 8),
              command: 'close_login_tab',
              platform,
              slot,
              targetUrl: '',
              ...(effCloseSessionId ? { qrSessionId: effCloseSessionId } : {}),
              ...(effCloseCaptureCmdId ? { captureCommandId: effCloseCaptureCmdId } : {}),
              title: `关闭 ${platformDisplayName(platform)}（${slot}）临时扫码标签页`,
              status: 'pending',
              attempts: 0,
              resultSummary: '',
              error: '',
              createdAt: nowIso,
              claimedAt: null,
              finishedAt: null,
              createdBy: { id: actor.id, name: actor.name },
            })
            trimControlCommands(data)
            mutated = true
            shouldWake = true
          } else {
            if (!Array.isArray(data.pendingCloseLoginTabs)) data.pendingCloseLoginTabs = []
            data.pendingCloseLoginTabs = [
              ...data.pendingCloseLoginTabs.filter(item => !(item && item.platform === platform && item.slot === slot)),
              {
                platform,
                slot,
                ...(effCloseSessionId ? { qrSessionId: effCloseSessionId } : {}),
                ...(effCloseCaptureCmdId ? { captureCommandId: effCloseCaptureCmdId } : {}),
                createdAt: nowIso,
                createdBy: { id: actor.id, name: actor.name },
              },
            ].slice(-12)
            mutated = true
          }
        }
      }
      if (mutated) {
        data.revision = (data.revision || 0) + 1
        await writeJson(monitorPath, data, etag)
      }
    })
  }
  if (shouldWake) wakeCommandWaiters()

  if (foreignOwned) {
    return { ok: true, burned: false, existed: false }
  }
  return { ok: true, burned: existed || burnedByCommandOwner, existed }
}

export function notifyWorkerTogglesUpdated() {
  wakeCommandWaiters()
}

function wakeCommandWaiters() {
  for (const notify of [...commandWaiters]) {
    commandWaiters.delete(notify)
    try { notify() } catch {}
  }
}

const VALID_STATUSES = new Set(['ok', 'blocked', 'failed', 'filter_failed', 'empty_or_failed', 'partial'])

let monitorWrites = Promise.resolve()
let configWrites = Promise.resolve()

function queueConfigWrite(updater) {
  const attempt = async () => {
    const maxAttempts = cloud ? 3 : 1
    for (let i = 1; i <= maxAttempts; i++) {
      try {
        return await updater()
      } catch (error) {
        if (cloud && error?.status === 409 && i < maxAttempts) continue
        throw error
      }
    }
  }
  const op = configWrites.then(attempt)
  configWrites = op.catch(() => {})
  return op
}

function parseKeywordsList(raw) {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[,，、;\n\r]+/)
      : []
  const out = []
  const seen = new Set()
  for (const entry of list) {
    if (typeof entry !== 'string') continue
    const clean = entry.trim().replace(/^#+/, '').trim().slice(0, 40)
    if (!clean) continue
    const lower = clean.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    out.push(clean)
    if (out.length >= 40) break
  }
  return out
}

function parseBoundedInt(raw, min, max, label) {
  const num = Number(raw)
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < min || num > max) {
    fail(`${label}需为 ${min} 到 ${max} 之间的整数`)
  }
  return num
}

export function parseStrictBoolean(raw, fallback, strict, label) {
  if (raw === undefined) return Boolean(fallback)
  if (typeof raw === 'boolean') return raw
  if (!strict) {
    if (typeof raw === 'number') {
      if (raw === 1) return true
      if (raw === 0) return false
    }
    if (typeof raw === 'string') {
      const clean = raw.trim().toLowerCase()
      if (clean === 'true' || clean === '1') return true
      if (clean === 'false' || clean === '0') return false
    }
  }
  if (strict) fail(`${label}必须为布尔值（true 或 false）`)
  return Boolean(fallback)
}

function inferTargetPlatformAndType(rawValue, rawPlat = '', rawType = '') {
  const val = String(rawValue || '').trim()
  const explicitPlat = normalizePlatformKey(rawPlat) || (String(rawPlat || '').trim().toLowerCase() === 'website' ? 'website' : '')
  if (/^https?:\/\//i.test(val)) {
    try {
      const host = new URL(val).hostname.replace(/^(?:www|m|mobile)\./i, '').toLowerCase()
      if (host === 'xiaohongshu.com' || host.endsWith('.xiaohongshu.com') || host === 'xhslink.com') return { platform: 'xiaohongshu', type: 'creator' }
      if (host === 'douyin.com' || host.endsWith('.douyin.com') || host === 'iesdouyin.com') return { platform: 'douyin', type: 'creator' }
      if (host === 'bilibili.com' || host.endsWith('.bilibili.com') || host === 'b23.tv') return { platform: 'bilibili', type: 'creator' }
      if (host === 'x.com' || host === 'twitter.com') return { platform: 'x', type: 'creator' }
      if (host === 'tiktok.com' || host.endsWith('.tiktok.com')) return { platform: 'tiktok', type: 'creator' }
      if (host === 'instagram.com' || host.endsWith('.instagram.com')) return { platform: 'instagram', type: 'creator' }
      if (host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be') return { platform: 'youtube', type: 'creator' }
      if (host === 'hellogithub.com' || host.endsWith('.hellogithub.com')) return { platform: 'hellogithub', type: 'website' }
      if (host === 'github.com' || host.endsWith('.github.com')) return { platform: 'github', type: 'website' }
    } catch {}
    return {
      platform: explicitPlat && explicitPlat !== 'website' ? explicitPlat : 'website',
      type: rawType === 'creator' || explicitPlat === 'youtube' || explicitPlat === 'x' ? 'creator' : 'website',
    }
  }
  const plat = explicitPlat && TARGET_ALLOWED_PLATFORMS.includes(explicitPlat) ? explicitPlat : 'x'
  return {
    platform: plat,
    type: (plat === 'website' || plat === 'github' || plat === 'hellogithub') ? 'website' : 'creator',
  }
}

export function parseRuleTargetsList(raw, strict = false) {
  const entries = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[\n\r,，;]+/).map(s => s.trim()).filter(Boolean)
      : []
  const out = []
  const seen = new Set()
  for (const item of entries) {
    const isObj = item && typeof item === 'object'
    const rawVal = isObj ? String(item.value || item.url || item.handle || '').trim() : String(item || '').trim()
    if (!rawVal) continue
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawVal) && !/^https?:\/\//i.test(rawVal)) {
      if (strict) fail('特定博主或网站链接仅支持 http:// 或 https:// 协议，或直接填写博主账号名')
      continue
    }
    if (/^https?:\/\//i.test(rawVal)) {
      try {
        const u = new URL(rawVal)
        if (u.protocol !== 'http:' && u.protocol !== 'https:') continue
      } catch {
        if (strict) fail(`无效的目标网址：${sanitizeOpsText(rawVal, 60)}`)
        continue
      }
    }
    const cleanValue = rawVal.slice(0, 360)
    const { platform, type } = inferTargetPlatformAndType(
      cleanValue,
      isObj ? item.platform : '',
      isObj ? item.type : '',
    )
    if (strict && ['xiaohongshu', 'douyin', 'bilibili', 'tiktok', 'instagram'].includes(platform)) {
      fail('特定博主与网站规则目前支持 X 博主、YouTube 频道及公开网站 / RSS 地址；其他平台请使用关键词检索或慢速刷流规则')
    }
    const dedupeKey = `${platform}::${cleanValue.toLowerCase()}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    const label = sanitizeOpsText((isObj ? item.label : '') || cleanValue, 80)
    const id = (isObj && typeof item.id === 'string' && cleanIdentifier(item.id, 48, '')) || `tgt-${out.length + 1}`
    out.push({ id, type, platform, value: cleanValue, label })
    if (out.length >= 40) break
  }
  return out
}

export function normalizeSummaryRuleConfig(input = {}, base = DEFAULT_SUMMARY_CONFIG, strict = false) {
  const fallback = {
    ...DEFAULT_SUMMARY_CONFIG,
    ...(base && typeof base === 'object' ? base : {}),
  }
  const src = input && typeof input === 'object' ? input : {}
  const rawScope = src.scope !== undefined ? String(src.scope || '').trim() : fallback.scope
  if (strict && src.scope !== undefined && !VALID_SUMMARY_SCOPES.has(rawScope)) {
    fail('请选择有效的总结分析范围（本周参考库、近 7 天或近 14 天）')
  }
  const scope = VALID_SUMMARY_SCOPES.has(rawScope) ? rawScope : (VALID_SUMMARY_SCOPES.has(fallback.scope) ? fallback.scope : 'current_week')
  const includeHistoryRecall = parseStrictBoolean(
    src.includeHistoryRecall,
    fallback.includeHistoryRecall ?? true,
    strict,
    '顺带召回历史相关参考开关',
  )
  const rawCount = src.proposalCount !== undefined ? src.proposalCount : fallback.proposalCount
  const proposalCount = (strict && src.proposalCount !== undefined)
    ? parseBoundedInt(rawCount, 2, 12, '每次生成选题提案数')
    : (Number.isFinite(Number(rawCount)) && Number(rawCount) >= 2 && Number(rawCount) <= 12
      ? Math.floor(Number(rawCount))
      : (Number.isFinite(Number(fallback.proposalCount)) ? Math.max(2, Math.min(12, Math.floor(Number(fallback.proposalCount)))) : 5))

  return {
    scope,
    includeHistoryRecall,
    proposalCount,
  }
}

function defaultRuleNameByMode(mode) {
  if (mode === 'feed') return '海外慢速刷流'
  if (mode === 'favorites') return '小红书与抖音收藏同步'
  if (mode === 'trending') return '开源榜单周精选'
  if (mode === 'target') return '特定博主与网站追更'
  if (mode === 'summary') return '本周选题分析总结'
  return '关键词高赞检索'
}

export function isRecurringScheduledRule(rule) {
  return Boolean(rule && typeof rule === 'object' && rule.scheduleMode !== 'once' && rule.frequency !== 'once')
}

export function buildWorkerDeliverableConfig(config) {
  if (!config || typeof config !== 'object') return config
  const rawRules = Array.isArray(config.rules) ? config.rules : []
  const recurringRules = rawRules.filter(isRecurringScheduledRule)
  const hasEnabledRecurring = recurringRules.some(r => r && r.enabled)
  return {
    ...config,
    enabled: Boolean(config.enabled && hasEnabledRecurring),
    rules: recurringRules,
  }
}

export function deriveRulesFromLegacyConfig(flatCfg = {}) {
  const baseThresh = flatCfg.thresholds || {
    minLikes: { xiaohongshu: 2000, douyin: 2000, bilibili: 2000, x: 500, tiktok: 5000, instagram: 2000, youtube: 500, github: 200, hellogithub: 50 },
    publishWindowDays: 7,
    maxItemsPerKeyword: 10,
    maxItemsPerRun: 50,
    enforceMinLikes: true,
  }
  const baseOverseas = flatCfg.overseas || {
    autoBookmark: true,
    feedStepsPerPlatform: 25,
    xSearchKeywords: ['AI video', 'Vibe Coding', 'ComfyUI'],
  }
  const plats = Array.isArray(flatCfg.platforms) ? flatCfg.platforms : ['xiaohongshu', 'douyin', 'bilibili']
  const kws = Array.isArray(flatCfg.keywords) ? flatCfg.keywords : []
  const xKws = Array.isArray(baseOverseas.xSearchKeywords) ? baseOverseas.xSearchKeywords : []
  const hasDomestic = plats.some(p => GENERAL_KEYWORD_SEARCH_PLATFORMS.has(p))
  const hasXSearch = plats.includes('x') && xKws.length > 0
  const searchPlats = plats.filter(p =>
    ['xiaohongshu', 'douyin', 'bilibili', 'x', 'youtube'].includes(p) && (p !== 'x' || hasXSearch)
  )
  const feedPlats = plats.filter(p => FEED_ALLOWED_PLATFORMS.includes(p))
  const trendingPlats = plats.filter(p => TRENDING_ALLOWED_PLATFORMS.includes(p))
  const hasFeedIntent = plats.some(p => p === 'tiktok' || p === 'instagram') || (plats.includes('x') && (!hasXSearch || plats.some(p => p === 'tiktok' || p === 'instagram') || !hasDomestic))

  const scheduleFields = {
    scheduleMode: 'recurring',
    frequency: (VALID_FREQUENCIES.has(flatCfg.frequency) && flatCfg.frequency !== 'once') ? flatCfg.frequency : 'weekly',
    weekdays: Array.isArray(flatCfg.weekdays) && flatCfg.weekdays.length > 0 ? [...flatCfg.weekdays] : [3],
    runTime: typeof flatCfg.runTime === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(flatCfg.runTime) ? flatCfg.runTime : '09:00',
    scheduleJitterMinutes: Number.isFinite(Number(flatCfg.scheduleJitterMinutes)) ? Number(flatCfg.scheduleJitterMinutes) : 30,
  }

  const searchRule = {
    id: 'rule-search-default',
    name: '关键词高赞检索',
    mode: 'search',
    enabled: Boolean(flatCfg.enabled !== false && searchPlats.length > 0),
    ...scheduleFields,
    platforms: searchPlats.length > 0 ? searchPlats : ['xiaohongshu', 'douyin', 'bilibili'],
    keywords: [...kws],
    targets: [],
    thresholds: JSON.parse(JSON.stringify(baseThresh)),
    overseas: {
      autoBookmark: Boolean(baseOverseas.autoBookmark ?? true),
      feedStepsPerPlatform: Number(baseOverseas.feedStepsPerPlatform) || 25,
      xSearchKeywords: [...xKws],
    },
  }

  const feedRule = {
    id: 'rule-feed-default',
    name: '海外慢速刷流',
    mode: 'feed',
    enabled: Boolean(flatCfg.enabled !== false && hasFeedIntent && feedPlats.length > 0),
    ...scheduleFields,
    platforms: feedPlats.length > 0 ? feedPlats : ['x', 'tiktok', 'instagram'],
    keywords: [],
    targets: [],
    thresholds: JSON.parse(JSON.stringify(baseThresh)),
    overseas: {
      autoBookmark: Boolean(baseOverseas.autoBookmark ?? true),
      feedStepsPerPlatform: Number(baseOverseas.feedStepsPerPlatform) || 25,
      xSearchKeywords: [],
    },
  }

  const trendingRule = {
    id: 'rule-trending-default',
    name: '开源榜单周精选',
    mode: 'trending',
    enabled: Boolean(flatCfg.enabled !== false && trendingPlats.length > 0),
    ...scheduleFields,
    runTime: '10:30',
    platforms: trendingPlats.length > 0 ? trendingPlats : ['github', 'hellogithub'],
    keywords: [],
    targets: [],
    thresholds: JSON.parse(JSON.stringify(baseThresh)),
    overseas: {
      autoBookmark: false,
      feedStepsPerPlatform: 25,
      xSearchKeywords: [],
    },
  }

  return [searchRule, feedRule, trendingRule]
}

export function normalizeCaptureRule(input = {}, base = null, strict = false) {
  const fallbackBase = base || deriveRulesFromLegacyConfig({})[0]
  const rawMode = typeof input.mode === 'string' ? input.mode.trim() : (fallbackBase.mode || 'search')
  if (strict && !VALID_RULE_MODES.has(rawMode)) {
    fail('请选择有效的规则类型（关键词检索、慢速刷流、点赞收藏、开源榜单、特定博主/网站或选题分析总结）')
  }
  const mode = VALID_RULE_MODES.has(rawMode) ? rawMode : 'search'
  const id = cleanIdentifier(input.id || fallbackBase.id || '', 64, '') || ('rule-' + randomUUID().slice(0, 8))
  const name = sanitizeOpsText(input.name ?? fallbackBase.name ?? '', 60) || defaultRuleNameByMode(mode)
  const enabled = parseStrictBoolean(input.enabled, fallbackBase.enabled ?? true, strict, `规则「${name}」开关`)

  const rawScheduleMode = typeof input.scheduleMode === 'string' ? input.scheduleMode.trim() : ''
  if (strict && rawScheduleMode && !VALID_SCHEDULE_MODES.has(rawScheduleMode)) {
    fail(`规则「${name}」：请选择有效的执行方式`)
  }
  const hasExplicitFreq = input.frequency !== undefined
  const rawFreq = typeof input.frequency === 'string' ? input.frequency.trim() : (fallbackBase.frequency || 'weekly')
  if (strict && hasExplicitFreq && !VALID_FREQUENCIES.has(rawFreq)) fail(`规则「${name}」：请选择有效的抓取频率`)
  const scheduleMode = rawScheduleMode === 'once' || (!rawScheduleMode && rawFreq === 'once')
    ? 'once'
    : rawScheduleMode === 'recurring'
      ? 'recurring'
      : ((fallbackBase.scheduleMode === 'once' || fallbackBase.frequency === 'once') ? 'once' : 'recurring')
  const fallbackRecurringFreq = (fallbackBase.frequency && fallbackBase.frequency !== 'once' && VALID_FREQUENCIES.has(fallbackBase.frequency))
    ? fallbackBase.frequency
    : 'weekly'
  const frequency = (rawFreq && rawFreq !== 'once' && VALID_FREQUENCIES.has(rawFreq)) ? rawFreq : fallbackRecurringFreq
  const mustValidateContent = enabled || scheduleMode === 'once'

  const rawWeekdays = Array.isArray(input.weekdays) ? input.weekdays : (fallbackBase.weekdays || [3])
  const weekdays = [...new Set(
    (Array.isArray(rawWeekdays) ? rawWeekdays : [])
      .map(d => Number(d))
      .filter(d => Number.isInteger(d) && d >= 1 && d <= 7)
  )].sort((a, b) => a - b)
  if (strict && scheduleMode !== 'once' && (frequency === 'weekly' || frequency === 'twice_weekly') && weekdays.length === 0) {
    fail(`规则「${name}」：请至少选择一个每周执行的星期`)
  }
  const finalWeekdays = weekdays.length > 0 ? weekdays : [3]

  const defaultTimeForMode = mode === 'summary' ? '20:30' : '09:00'
  const rawTime = typeof input.runTime === 'string' ? input.runTime.trim() : (base?.runTime || (mode === 'summary' ? '20:30' : fallbackBase.runTime) || defaultTimeForMode)
  if (strict && scheduleMode !== 'once' && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(rawTime)) {
    fail(`规则「${name}」：请填写有效的执行时间（格式 HH:mm，如 09:00）`)
  }
  const runTime = /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(rawTime) ? rawTime : defaultTimeForMode

  const defaultJitterForMode = mode === 'summary' ? 0 : 30
  const rawJitter = input.scheduleJitterMinutes !== undefined
    ? input.scheduleJitterMinutes
    : (base?.scheduleJitterMinutes ?? (mode === 'summary' ? 0 : (fallbackBase.scheduleJitterMinutes ?? 30)))
  const scheduleJitterMinutes = (strict && input.scheduleJitterMinutes !== undefined)
    ? parseBoundedInt(rawJitter, 0, 240, `规则「${name}」定时随机浮动分钟数`)
    : (Number.isFinite(Number(rawJitter)) && Number(rawJitter) >= 0 && Number(rawJitter) <= 240 ? Math.floor(Number(rawJitter)) : defaultJitterForMode)

  const targets = mode === 'target'
    ? parseRuleTargetsList(input.targets !== undefined ? input.targets : (fallbackBase.targets || []), strict)
    : []
  const summaryConfig = normalizeSummaryRuleConfig(input.summaryConfig, fallbackBase.summaryConfig, strict && mode === 'summary')

  const hasLegacyYoutubeFavBase = mode === 'favorites' && Array.isArray(base?.platforms) && base.platforms.includes('youtube')
  const allowedForMode = mode === 'feed'
    ? FEED_ALLOWED_PLATFORMS
    : mode === 'favorites'
      ? ((!strict || hasLegacyYoutubeFavBase) ? LEGACY_COMPAT_FAVORITES_PLATFORMS : FAVORITES_ALLOWED_PLATFORMS)
      : mode === 'trending'
        ? TRENDING_ALLOWED_PLATFORMS
        : mode === 'search'
          ? SEARCH_ALLOWED_PLATFORMS
          : mode === 'summary'
            ? []
            : ALL_ALLOWED_PLATFORMS

  let platforms = []
  if (mode === 'summary') {
    platforms = []
  } else if (mode === 'target') {
    const derivedTargetPlats = [...new Set(targets.map(t => t.platform).filter(p => ALL_ALLOWED_PLATFORMS.includes(p)))]
    platforms = derivedTargetPlats
    if (strict && mustValidateContent && targets.length === 0) {
      fail(`规则「${name}」：启用特定博主/网站规则时，请至少添加一个博主或网站地址`)
    }
  } else {
    const defaultModePlats = mode === 'feed'
      ? ['x', 'tiktok', 'instagram']
      : mode === 'favorites'
        ? ['xiaohongshu', 'douyin']
        : mode === 'trending'
          ? ['github', 'hellogithub']
          : ['xiaohongshu', 'douyin', 'bilibili']
    const rawPlats = Array.isArray(input.platforms)
      ? input.platforms
      : (base && base.mode === mode && Array.isArray(base.platforms) ? base.platforms : defaultModePlats)
    const platSet = new Set((Array.isArray(rawPlats) ? rawPlats : []).map(normalizePlatformKey).filter(p => allowedForMode.includes(p)))
    platforms = allowedForMode.filter(p => platSet.has(p))
    if (!strict && mode === 'favorites' && platforms.length === 0) {
      platforms = [...defaultModePlats]
    }
    if (strict && mustValidateContent && platforms.length === 0) {
      const modeVerb = mode === 'feed' ? '刷流' : mode === 'favorites' ? '收藏同步' : mode === 'trending' ? '榜单' : '检索'
      fail(`规则「${name}」：启用时请至少勾选一个${modeVerb}平台`)
    }
  }

  const hasGeneralKeywordInRule = mode === 'search' && platforms.some(p => GENERAL_KEYWORD_SEARCH_PLATFORMS.has(p))
  const keywords = (mode === 'search' && hasGeneralKeywordInRule)
    ? (input.keywords !== undefined ? parseKeywordsList(input.keywords) : parseKeywordsList(fallbackBase.keywords || []))
    : (mode === 'trending' && input.keywords !== undefined ? parseKeywordsList(input.keywords) : [])

  const inOverseas = (input.overseas && typeof input.overseas === 'object') ? input.overseas : {}
  const baseOverseas = (fallbackBase.overseas && typeof fallbackBase.overseas === 'object') ? fallbackBase.overseas : {
    autoBookmark: true,
    feedStepsPerPlatform: 25,
    xSearchKeywords: ['AI video', 'Vibe Coding', 'ComfyUI'],
  }
  const autoBookmark = parseStrictBoolean(inOverseas.autoBookmark, baseOverseas.autoBookmark ?? true, strict, '海外原站自动收藏开关')
  const skipThemeFilter = parseStrictBoolean(inOverseas.skipThemeFilter, baseOverseas.skipThemeFilter ?? false, strict, '收藏同步跳过主题词过滤开关')
  const clearCache = parseStrictBoolean(inOverseas.clearCache, baseOverseas.clearCache ?? false, strict, '清空已跳过记录重扫开关')
  const rawPubWin = typeof inOverseas.publishWindow === 'string'
    ? inOverseas.publishWindow.trim()
    : (typeof baseOverseas.publishWindow === 'string' ? baseOverseas.publishWindow.trim() : '3m')
  if (strict && inOverseas.publishWindow !== undefined && !VALID_FAVORITE_PUBLISH_WINDOWS.has(rawPubWin)) {
    fail(`规则「${name}」：请选择有效的收藏发布时间范围`)
  }
  const publishWindow = VALID_FAVORITE_PUBLISH_WINDOWS.has(rawPubWin) ? rawPubWin : '3m'
  const rawSteps = inOverseas.feedStepsPerPlatform !== undefined ? inOverseas.feedStepsPerPlatform : (baseOverseas.feedStepsPerPlatform ?? 25)
  const feedStepsPerPlatform = (strict && inOverseas.feedStepsPerPlatform !== undefined)
    ? parseBoundedInt(rawSteps, 3, 60, '海外单平台每次刷流条数')
    : (Number.isFinite(Number(rawSteps)) ? Math.max(3, Math.min(60, Math.floor(Number(rawSteps)))) : 25)
  const xSearchKeywords = mode === 'search' && platforms.includes('x')
    ? (inOverseas.xSearchKeywords !== undefined ? parseKeywordsList(inOverseas.xSearchKeywords) : parseKeywordsList(baseOverseas.xSearchKeywords || []))
    : []

  if (mode === 'search' && strict && mustValidateContent) {
    if (hasGeneralKeywordInRule && keywords.length === 0) {
      fail(`规则「${name}」：开启检索平台时，请至少添加一个搜索关键词`)
    }
    if (!hasGeneralKeywordInRule && platforms.includes('x') && xSearchKeywords.length === 0) {
      fail(`规则「${name}」：仅开启 X 关键词检索时，请至少添加一个 X 搜索词`)
    }
  }

  const isFreshFavorites = mode === 'favorites' && (!base || base.mode !== 'favorites')
  const defaultMinLikes = {
    xiaohongshu: isFreshFavorites ? 0 : 2000,
    douyin: isFreshFavorites ? 0 : 2000,
    bilibili: 2000,
    x: 500,
    tiktok: 5000,
    instagram: 2000,
    youtube: 500,
    github: 200,
    hellogithub: 50,
  }
  const baseThresh = fallbackBase.thresholds || { minLikes: defaultMinLikes, publishWindowDays: 7, maxItemsPerKeyword: 10, maxItemsPerRun: 50, enforceMinLikes: true }
  const inThresh = (input.thresholds && typeof input.thresholds === 'object') ? input.thresholds : {}
  const inMinLikes = (inThresh.minLikes && typeof inThresh.minLikes === 'object') ? inThresh.minLikes : {}
  const baseMinLikes = isFreshFavorites
    ? { ...defaultMinLikes, ...(baseThresh.minLikes || {}), xiaohongshu: 0, douyin: 0 }
    : { ...defaultMinLikes, ...(baseThresh.minLikes || {}) }

  const resolveLike = (plat, label) => {
    const rawVal = inMinLikes[plat] !== undefined ? inMinLikes[plat] : baseMinLikes[plat]
    if (strict && inMinLikes[plat] !== undefined) return parseBoundedInt(rawVal, 0, 10000000, `${label}最低点赞门槛`)
    const n = Number(rawVal)
    return Number.isFinite(n) && n >= 0 && n <= 10000000 ? Math.floor(n) : baseMinLikes[plat]
  }
  const minLikes = {
    xiaohongshu: resolveLike('xiaohongshu', '小红书'),
    douyin: resolveLike('douyin', '抖音'),
    bilibili: resolveLike('bilibili', 'B站'),
    x: resolveLike('x', 'X'),
    tiktok: resolveLike('tiktok', 'TikTok'),
    instagram: resolveLike('instagram', 'Instagram'),
    youtube: resolveLike('youtube', 'YouTube'),
    github: resolveLike('github', 'GitHub 周榜'),
    hellogithub: resolveLike('hellogithub', 'HelloGitHub'),
  }
  const resolveNum = (field, min, max, fallback, label) => {
    const rawVal = inThresh[field] !== undefined ? inThresh[field] : (baseThresh[field] ?? fallback)
    if (strict && inThresh[field] !== undefined) return parseBoundedInt(rawVal, min, max, label)
    const n = Number(rawVal)
    return Number.isFinite(n) && n >= min && n <= max ? Math.floor(n) : (baseThresh[field] ?? fallback)
  }

  return {
    id,
    name,
    mode,
    enabled,
    scheduleMode,
    frequency,
    weekdays: finalWeekdays,
    runTime,
    scheduleJitterMinutes,
    platforms,
    keywords,
    targets,
    summaryConfig,
    thresholds: {
      minLikes,
      publishWindowDays: resolveNum('publishWindowDays', 1, 365, 7, '发布时间范围（天）'),
      maxItemsPerKeyword: resolveNum('maxItemsPerKeyword', 1, 100, 10, '单关键词抓取上限'),
      maxItemsPerRun: resolveNum('maxItemsPerRun', 1, 500, 50, '单次总入库上限'),
      enforceMinLikes: parseStrictBoolean(inThresh.enforceMinLikes, baseThresh.enforceMinLikes ?? true, strict, '最低赞门槛开关'),
    },
    overseas: {
      autoBookmark,
      skipThemeFilter,
      clearCache,
      publishWindow,
      feedStepsPerPlatform,
      xSearchKeywords,
    },
  }
}

export function normalizeWeeklyHotConfig(input = {}, base = defaultWeeklyHotConfig(), strict = false) {
  const rawDefaults = defaultWeeklyHotConfig()
  const merged = { ...rawDefaults, ...base }

  const resolveTopInt = (field, min, max, fallback, label) => {
    const rawVal = input[field] !== undefined ? input[field] : (merged[field] ?? fallback)
    if (strict && input[field] !== undefined) return parseBoundedInt(rawVal, min, max, label)
    const n = Number(rawVal)
    return Number.isFinite(n) && n >= min && n <= max ? Math.floor(n) : fallback
  }

  const heartbeatIntervalMinutes = resolveTopInt('heartbeatIntervalMinutes', 5, 360, 60, '心跳间隔分钟数')
  const heartbeatJitterMinutes = resolveTopInt(
    'heartbeatJitterMinutes',
    0,
    Math.min(120, Math.floor(heartbeatIntervalMinutes / 2)),
    Math.min(10, Math.floor(heartbeatIntervalMinutes / 2)),
    '心跳浮动分钟数',
  )
  const aiCuration = normalizeAiCurationConfig(
    input.aiCuration,
    merged.aiCuration || rawDefaults.aiCuration,
    strict,
  )

  const hasExplicitRulesInput = input.rules !== undefined
  if (hasExplicitRulesInput && !Array.isArray(input.rules)) {
    if (strict) fail('rules 必须为规则数组')
  }

  if (Array.isArray(input.rules)) {
    if (strict && input.rules.length === 0) {
      fail('请至少保留一条任务规则（如需停用可将规则设为暂停）')
    }
    if (strict && input.rules.length > MAX_CAPTURE_RULES) {
      fail(`最多只能配置 ${MAX_CAPTURE_RULES} 条并行抓取规则`)
    }
    const baseRulesById = new Map(
      (Array.isArray(merged.rules) ? merged.rules : []).filter(r => r && r.id).map(r => [r.id, r])
    )
    const usedIds = new Set()
    const normalizedRules = []
    for (const rawRule of input.rules.slice(0, MAX_CAPTURE_RULES)) {
      if (!rawRule || typeof rawRule !== 'object') {
        if (strict) fail('规则项格式无效')
        continue
      }
      const prevRule = (rawRule.id && baseRulesById.get(rawRule.id)) || null
      const rule = normalizeCaptureRule(rawRule, prevRule, strict)
      if (usedIds.has(rule.id)) {
        rule.id = `${rule.id}-${randomUUID().slice(0, 4)}`
      }
      usedIds.add(rule.id)
      normalizedRules.push(rule)
    }

    const activeRules = normalizedRules.filter(r => r.enabled && isRecurringScheduledRule(r))
    const refRules = activeRules.length > 0 ? activeRules : normalizedRules
    const primaryRule = refRules.find(isRecurringScheduledRule) || refRules[0] || rawDefaults.rules[0]
    const searchRef = refRules.find(r => r.mode === 'search') || normalizedRules.find(r => r.mode === 'search') || primaryRule
    const feedRef = refRules.find(r => r.mode === 'feed') || normalizedRules.find(r => r.mode === 'feed') || primaryRule

    const unionPlatSet = new Set(activeRules.flatMap(r => r.platforms || []))
    const fallbackPlatSet = new Set(normalizedRules.flatMap(r => r.platforms || []))
    const derivedPlats = ALL_ALLOWED_PLATFORMS.filter(p => (activeRules.length > 0 ? unionPlatSet : fallbackPlatSet).has(p))

    const unionKeywords = parseKeywordsList(
      (activeRules.some(r => r.mode === 'search') ? activeRules : normalizedRules)
        .filter(r => r.mode === 'search')
        .flatMap(r => r.keywords || [])
    )
    const unionXKeywords = parseKeywordsList(
      (activeRules.some(r => r.mode === 'search') ? activeRules : normalizedRules)
        .filter(r => r.mode === 'search')
        .flatMap(r => r.overseas?.xSearchKeywords || [])
    )

    return {
      revision: Number(merged.revision) || 0,
      enabled: activeRules.length > 0,
      frequency: primaryRule.frequency,
      weekdays: primaryRule.weekdays,
      runTime: primaryRule.runTime,
      scheduleJitterMinutes: primaryRule.scheduleJitterMinutes,
      heartbeatIntervalMinutes,
      heartbeatJitterMinutes,
      platforms: derivedPlats,
      keywords: unionKeywords,
      thresholds: searchRef.thresholds || primaryRule.thresholds,
      overseas: {
        autoBookmark: Boolean(feedRef.overseas?.autoBookmark ?? true),
        feedStepsPerPlatform: Number(feedRef.overseas?.feedStepsPerPlatform) || 25,
        xSearchKeywords: unionXKeywords,
      },
      aiCuration,
      rules: normalizedRules,
      updatedAt: merged.updatedAt || null,
      updatedBy: merged.updatedBy || null,
    }
  }

  const enabled = parseStrictBoolean(input.enabled, merged.enabled, strict, '自动抓取开关')

  const rawFreq = typeof input.frequency === 'string' ? input.frequency.trim() : merged.frequency
  if (strict && !VALID_FREQUENCIES.has(rawFreq)) fail('请选择有效的抓取频率')
  const frequency = VALID_FREQUENCIES.has(rawFreq) ? rawFreq : 'weekly'

  const rawWeekdays = Array.isArray(input.weekdays) ? input.weekdays : merged.weekdays
  const weekdays = [...new Set(
    (Array.isArray(rawWeekdays) ? rawWeekdays : [])
      .map(d => Number(d))
      .filter(d => Number.isInteger(d) && d >= 1 && d <= 7)
  )].sort((a, b) => a - b)
  if (strict && (frequency === 'weekly' || frequency === 'twice_weekly') && weekdays.length === 0) {
    fail('请至少选择一个每周执行的星期')
  }
  const finalWeekdays = weekdays.length > 0 ? weekdays : [3]

  const rawTime = typeof input.runTime === 'string' ? input.runTime.trim() : merged.runTime
  if (strict && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(rawTime)) {
    fail('请填写有效的执行时间（格式 HH:mm，如 09:00）')
  }
  const runTime = /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(rawTime) ? rawTime : '09:00'

  const scheduleJitterMinutes = resolveTopInt('scheduleJitterMinutes', 0, 240, 30, '定时随机浮动分钟数')

  const rawPlats = Array.isArray(input.platforms) ? input.platforms : merged.platforms
  const allowedOrder = ALL_ALLOWED_PLATFORMS
  const platSet = new Set((Array.isArray(rawPlats) ? rawPlats : []).map(normalizePlatformKey).filter(p => allowedOrder.includes(p)))
  const platforms = allowedOrder.filter(p => platSet.has(p))
  const hasPlatformlessActiveRule = input.platforms === undefined &&
    Array.isArray(merged.rules) &&
    merged.rules.some(r => r && r.enabled && (r.mode === 'summary' || r.mode === 'target'))
  if (strict && enabled && platforms.length === 0 && !hasPlatformlessActiveRule) {
    fail('启用自动抓取时，请至少勾选一个抓取平台')
  }

  const hasDomesticSearchPlat = platforms.some(p => GENERAL_KEYWORD_SEARCH_PLATFORMS.has(p))
  const keywords = input.keywords !== undefined
    ? parseKeywordsList(input.keywords)
    : parseKeywordsList(merged.keywords)
  if (strict && enabled && hasDomesticSearchPlat && keywords.length === 0) {
    fail('启用国内搜索平台自动抓取时，请至少配置一个搜索关键词')
  }

  const inThresh = (input.thresholds && typeof input.thresholds === 'object') ? input.thresholds : {}
  const baseThresh = merged.thresholds || rawDefaults.thresholds
  const inMinLikes = (inThresh.minLikes && typeof inThresh.minLikes === 'object') ? inThresh.minLikes : {}
  const baseMinLikes = {
    ...rawDefaults.thresholds.minLikes,
    ...(baseThresh.minLikes || {}),
  }

  const resolveLike = (plat, label) => {
    const rawVal = inMinLikes[plat] !== undefined ? inMinLikes[plat] : baseMinLikes[plat]
    if (strict && inMinLikes[plat] !== undefined) return parseBoundedInt(rawVal, 0, 10000000, `${label}最低点赞门槛`)
    const n = Number(rawVal)
    return Number.isFinite(n) && n >= 0 && n <= 10000000 ? Math.floor(n) : baseMinLikes[plat]
  }

  const minLikes = {
    xiaohongshu: resolveLike('xiaohongshu', '小红书'),
    douyin: resolveLike('douyin', '抖音'),
    bilibili: resolveLike('bilibili', 'B站'),
    x: resolveLike('x', 'X'),
    tiktok: resolveLike('tiktok', 'TikTok'),
    instagram: resolveLike('instagram', 'Instagram'),
    youtube: resolveLike('youtube', 'YouTube'),
    github: resolveLike('github', 'GitHub 周榜'),
    hellogithub: resolveLike('hellogithub', 'HelloGitHub'),
  }

  const resolveNum = (field, min, max, label) => {
    const rawVal = inThresh[field] !== undefined ? inThresh[field] : baseThresh[field]
    if (strict) return parseBoundedInt(rawVal, min, max, label)
    const n = Number(rawVal)
    return Number.isFinite(n) && n >= min && n <= max ? Math.floor(n) : baseThresh[field]
  }

  const publishWindowDays = resolveNum('publishWindowDays', 1, 365, '发布时间范围（天）')
  const maxItemsPerKeyword = resolveNum('maxItemsPerKeyword', 1, 100, '单关键词抓取上限')
  const maxItemsPerRun = resolveNum('maxItemsPerRun', 1, 500, '单次总入库上限')
  const enforceMinLikes = parseStrictBoolean(inThresh.enforceMinLikes, baseThresh.enforceMinLikes ?? true, strict, '最低赞门槛开关')

  const baseOverseas = {
    ...rawDefaults.overseas,
    ...(merged.overseas && typeof merged.overseas === 'object' ? merged.overseas : {}),
  }
  const inOverseas = (input.overseas && typeof input.overseas === 'object') ? input.overseas : {}
  const autoBookmark = parseStrictBoolean(inOverseas.autoBookmark, baseOverseas.autoBookmark, strict, '海外原站自动收藏开关')
  const skipThemeFilter = parseStrictBoolean(inOverseas.skipThemeFilter, baseOverseas.skipThemeFilter ?? false, strict, '收藏同步跳过主题词过滤开关')
  const rawSteps = inOverseas.feedStepsPerPlatform !== undefined ? inOverseas.feedStepsPerPlatform : baseOverseas.feedStepsPerPlatform
  const feedStepsPerPlatform = (strict && inOverseas.feedStepsPerPlatform !== undefined)
    ? parseBoundedInt(rawSteps, 3, 60, '海外单平台每次刷流条数')
    : (Number.isFinite(Number(rawSteps)) ? Math.max(3, Math.min(60, Math.floor(Number(rawSteps)))) : (baseOverseas.feedStepsPerPlatform || 25))
  const xSearchKeywords = inOverseas.xSearchKeywords !== undefined
    ? parseKeywordsList(inOverseas.xSearchKeywords)
    : parseKeywordsList(baseOverseas.xSearchKeywords)

  const flatNormalized = {
    revision: Number(merged.revision) || 0,
    enabled,
    frequency,
    weekdays: finalWeekdays,
    runTime,
    scheduleJitterMinutes,
    heartbeatIntervalMinutes,
    heartbeatJitterMinutes,
    platforms,
    keywords,
    thresholds: {
      minLikes,
      publishWindowDays,
      maxItemsPerKeyword,
      maxItemsPerRun,
      enforceMinLikes,
    },
    overseas: {
      autoBookmark,
      skipThemeFilter,
      feedStepsPerPlatform,
      xSearchKeywords,
    },
    aiCuration,
    updatedAt: merged.updatedAt || null,
    updatedBy: merged.updatedBy || null,
  }

  const hasLegacyFlatEdits = Object.keys(input || {}).some(k =>
    k !== 'revision' && k !== 'updatedAt' && k !== 'updatedBy' && k !== 'heartbeatIntervalMinutes' && k !== 'heartbeatJitterMinutes' && k !== 'aiCuration'
  )
  const storedRules = !hasLegacyFlatEdits && Array.isArray(base?.rules) && base.rules.length > 0
    ? base.rules.map(r => normalizeCaptureRule(r, r, false))
    : deriveRulesFromLegacyConfig(flatNormalized)

  return {
    ...flatNormalized,
    rules: storedRules,
  }
}

export async function readWeeklyHotConfig() {
  const { data, exists } = await readJson(configPath, defaultWeeklyHotConfig)
  return normalizeWeeklyHotConfig(exists ? data : {}, exists ? data : defaultWeeklyHotConfig(), false)
}

export async function saveWeeklyHotConfig(input = {}, actor) {
  if (!actor?.id) fail('请先登录账号', 401)
  if (!input || typeof input !== 'object') fail('请提供有效的抓取配置')
  return queueConfigWrite(async () => {
    const { data, exists, etag } = await readJson(configPath, defaultWeeklyHotConfig, true)
    const current = normalizeWeeklyHotConfig(exists ? data : {}, exists ? data : defaultWeeklyHotConfig(), false)
    // 单独保存选品设置时沿用最新任务。不要把收藏、刷流等任务按旧版关键词检索表单校验。
    const onlyCuration = Object.keys(input).length === 1 && input.aiCuration !== undefined
    const next = onlyCuration
      ? { ...current, aiCuration: normalizeAiCurationConfig(input.aiCuration, current.aiCuration, true) }
      : normalizeWeeklyHotConfig(input, current, true)
    next.revision = (current.revision || 0) + 1
    next.updatedAt = new Date().toISOString()
    next.updatedBy = { id: actor.id, name: actor.name }
    await writeJson(configPath, next, etag)
    return next
  })
}

function queueMonitorWrite(updater) {
  const attempt = async () => {
    const maxAttempts = cloud ? 3 : 1
    for (let i = 1; i <= maxAttempts; i++) {
      try {
        return await updater()
      } catch (error) {
        if (cloud && error?.status === 409 && i < maxAttempts) continue
        throw error
      }
    }
  }
  const op = monitorWrites.then(attempt)
  monitorWrites = op.catch(() => {})
  return op
}

export function normalizePlatformKey(raw) {
  const clean = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (!clean) return ''
  if (clean === 'xiaohongshu' || clean === 'xhs' || clean === 'red' || clean === '小红书') return 'xiaohongshu'
  if (clean === 'douyin' || clean === 'dy' || clean === '抖音') return 'douyin'
  if (clean === 'bilibili' || clean === 'bili' || clean === 'b站' || clean === '哔哩哔哩') return 'bilibili'
  if (clean === 'x' || clean === 'twitter' || clean === '推特') return 'x'
  if (clean === 'tiktok' || clean === 'tt') return 'tiktok'
  if (clean === 'instagram' || clean === 'ins' || clean === 'ig') return 'instagram'
  if (clean === 'youtube' || clean === 'yt' || clean === '油管') return 'youtube'
  if (clean === 'github' || clean === 'gh' || clean === 'github周榜' || clean === 'github 周榜') return 'github'
  if (clean === 'hellogithub' || clean === 'hgh' || clean === 'hello-github') return 'hellogithub'
  if (clean === 'website' || clean === 'web' || clean === '网站' || clean === '特定网站') return 'website'
  const safe = clean.replace(/[^a-z0-9_-]/g, '').slice(0, 32)
  return safe
}

export function platformDisplayName(key) {
  const norm = normalizePlatformKey(key)
  return PLATFORM_LABELS[norm] || norm || '未知平台'
}

export function extractAutomationKey(request) {
  const custom = request?.headers?.['x-vf-automation-key']
  if (typeof custom === 'string' && custom.trim()) return custom.trim()
  const auth = request?.headers?.authorization
  if (typeof auth === 'string') {
    const matched = auth.match(/^Bearer\s+(.+)$/i)
    if (matched?.[1]?.trim()) return matched[1].trim()
  }
  return ''
}

export function hasAutomationHeader(request) {
  return Boolean(request?.headers?.['x-vf-automation-key'] || /^Bearer\s+/i.test(request?.headers?.authorization || ''))
}

export function verifyAutomationKey(request) {
  const expected = process.env.VF_AUTOMATION_API_KEY?.trim() || ''
  const provided = extractAutomationKey(request)
  if (!expected || !provided) {
    throw Object.assign(new Error('自动化任务鉴权失败：未配置或缺少 API Key'), {
      status: 401,
      code: 'AUTOMATION_AUTH_REQUIRED',
    })
  }
  const left = Buffer.from(provided)
  const right = Buffer.from(expected)
  if (left.length !== right.length || !timingSafeEqual(left, right)) {
    throw Object.assign(new Error('自动化任务鉴权失败：API Key 无效'), {
      status: 401,
      code: 'AUTOMATION_AUTH_INVALID',
    })
  }
  return {
    id: 'system-automation',
    username: 'automation@vector-forest.local',
    name: '每周高赞抓取',
  }
}

const SENSITIVE_FIELD_NAMES = '(?:set-cookie|cookie|cookies|authorization|x-vf-automation-key|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|csrf[-_]?token|passport[-_]?csrf[-_]?token|xsec[-_]?token|web[-_]?session|a1|websectiga|sec[-_]?poison[-_]?id|sessionid(?:_ss)?|sid_tt|uid_tt|odin_tt|sessdata|bili_jct|dedeuserid|buvid[34]|mstoken|ttwid|s_v_web_id|auth_token|ct0|ds_user_id|csrftoken|workbench_account|password|passwd|secret|token)'
const SENSITIVE_KEY_EXACT_RE = new RegExp(`^${SENSITIVE_FIELD_NAMES}$`, 'i')
const SENSITIVE_KV_PATTERN = new RegExp(`(?:^|[\\s,;?&"'({\\[])(${SENSITIVE_FIELD_NAMES}\\s*[:=]\\s*)(?:"[^"]*"|'[^']*'|[^\\s,;&"')}\\]]+)`, 'gi')
const SENSITIVE_JSON_KV_PATTERN = new RegExp(`(\\\\*["']?${SENSITIVE_FIELD_NAMES}\\\\*["']?\\s*:\\s*)(?:\\\\*"(?:\\\\.|[^"\\\\])*\\\\*"|\\\\*'(?:\\\\.|[^'\\\\])*\\\\*'|[^\\s,}\\]"']+)`, 'gi')
const SENSITIVE_COOKIE_OBJ_PATTERN = new RegExp(`(\\\\*["']?(?:name|key)\\\\*["']?\\s*:\\s*\\\\*["']${SENSITIVE_FIELD_NAMES}\\\\*["']\\s*,\\s*\\\\*["']?value\\\\*["']?\\s*:\\s*)(?:\\\\*"(?:\\\\.|[^"\\\\])*\\\\*"|\\\\*'(?:\\\\.|[^'\\\\])*\\\\*'|[^\\s,}\\]"']+)`, 'gi')

function sanitizeStructuredJsonValue(val, depth = 0) {
  if (depth > 5 || val === null || val === undefined) return val
  if (typeof val === 'string') {
    const trimmed = val.trim()
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        const parsed = JSON.parse(trimmed)
        return JSON.stringify(sanitizeStructuredJsonValue(parsed, depth + 1))
      } catch {}
    }
    return val
  }
  if (Array.isArray(val)) {
    return val.map(item => sanitizeStructuredJsonValue(item, depth + 1))
  }
  if (typeof val === 'object') {
    const candidateName = typeof val.name === 'string' ? val.name.trim() : (typeof val.key === 'string' ? val.key.trim() : '')
    const isSensitiveNameValueObj = candidateName && SENSITIVE_KEY_EXACT_RE.test(candidateName) && ('value' in val || 'val' in val)
    const out = {}
    for (const [k, v] of Object.entries(val)) {
      if (SENSITIVE_KEY_EXACT_RE.test(k.trim())) {
        out[k] = '[已脱敏凭据]'
      } else if (isSensitiveNameValueObj && (k === 'value' || k === 'val')) {
        out[k] = '[已脱敏凭据]'
      } else {
        out[k] = sanitizeStructuredJsonValue(v, depth + 1)
      }
    }
    return out
  }
  return val
}

// 严格脱敏：支持多层嵌套/转义 JSON 与 Cookie {name, value} 数组结构递归脱敏，严禁凭据落盘或返回前端。
export function sanitizeOpsText(raw, maxLength = 320) {
  if (typeof raw !== 'string') return ''
  let text = raw
  if (/<!doctype\s+html|<html[\s>]|<head[\s>]|<body[\s>]|<script[\s>]|<style[\s>]/i.test(text)) {
    return '[已过滤页面HTML]'
  }
  const trimmedRaw = text.trim()
  if ((trimmedRaw.startsWith('{') && trimmedRaw.endsWith('}')) || (trimmedRaw.startsWith('[') && trimmedRaw.endsWith(']'))) {
    try {
      const parsed = JSON.parse(trimmedRaw)
      text = JSON.stringify(sanitizeStructuredJsonValue(parsed, 0))
    } catch {}
  }
  if (/<\/?[a-z][\w:-]*(?:\s[^>]*)?>/i.test(text)) {
    text = text.replace(/<[^>]+>/g, ' ')
  }
  text = text.replace(/\b(?:Set-Cookie|Cookie|Authorization|X-VF-Automation-Key)\s*:\s*[^\r\n]+/gi, '[已脱敏凭据]')
  text = text.replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi, '[已脱敏凭据]')
  text = text.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[已脱敏凭据]')
  text = text.replace(SENSITIVE_COOKIE_OBJ_PATTERN, '$1"[已脱敏凭据]"')
  text = text.replace(SENSITIVE_JSON_KV_PATTERN, '$1"[已脱敏凭据]"')
  text = text.replace(SENSITIVE_KV_PATTERN, match => {
    const trimmed = match.trimStart()
    const lead = match.slice(0, match.length - trimmed.length)
    const punct = /^[,;?&({"\[]$/.test(trimmed[0]) ? trimmed[0] : ''
    return lead + punct + '[已脱敏凭据]'
  })
  text = text.replace(/([?&])(?:token|access_token|xsec_token|cookie|session|sessionid|key|api_key|secret|sig|signature|sessdata|bili_jct|mstoken|auth_token|ct0|ds_user_id|csrftoken)=[^&\s]+/gi, '$1[已脱敏参数]')
  text = text.replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[已脱敏凭据]')
  return text.replace(/\s+/g, ' ').trim().slice(0, maxLength)
}

function cleanIdentifier(raw, limit = 120, fallback = '') {
  if (typeof raw !== 'string') return fallback
  const safe = sanitizeOpsText(raw, limit).replace(/[^\w.:@-]/g, '-').replace(/-{2,}/g, '-').replace(/^-|-$/g, '')
  return safe.slice(0, limit) || fallback
}

function safeIsoTime(raw, fallbackIso) {
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw.trim())
    if (Number.isFinite(ms)) return new Date(ms).toISOString()
  }
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const ms = raw > 1e12 ? raw : raw * 1000
    return new Date(ms).toISOString()
  }
  return fallbackIso
}

function safeNonNegInt(raw, fallback = 0) {
  const num = Number(raw)
  return Number.isFinite(num) && num >= 0 ? Math.floor(num) : fallback
}

function defaultPlatformErrorText(platform, keyword, status, attempts) {
  const label = platformDisplayName(platform)
  const kwText = keyword ? `（关键词：${keyword}）` : ''
  if (status === 'blocked') return `${label}触发登录/验证码已停机${kwText}`
  if (status === 'filter_failed' || (status === 'failed' && attempts >= 10)) {
    return `${label}筛选校验失败（已重试 ${attempts || 10} 次）${kwText}`
  }
  if (status === 'empty_or_failed') return `${label}结果为空或页面校验失败${kwText}`
  if (status !== 'ok') return `${label}抓取任务执行失败${kwText}`
  return ''
}

function normalizePlatformResults(rawList, topLevel = {}) {
  const rows = Array.isArray(rawList) ? rawList : []
  const normalized = []
  for (const row of rows.slice(0, 120)) {
    if (!row || typeof row !== 'object') continue
    const platform = normalizePlatformKey(row.platform)
    const rawSlot = typeof row.slot === 'string' ? cleanIdentifier(row.slot, 40, '') : ''
    const slot = VALID_EGO_SLOTS.has(rawSlot) ? rawSlot : ''
    const keyword = sanitizeOpsText(row.keyword || '', 80)
    const found = safeNonNegInt(row.found, 0)
    const aboveThreshold = safeNonNegInt(row.aboveThreshold, 0)
    const filterVerifyAttempts = safeNonNegInt(row.filterVerifyAttempts, 0)
    let error = sanitizeOpsText(row.error || row.message || row.reason || '', 300)
    const rawStatus = typeof row.status === 'string' ? row.status.trim().toLowerCase() : ''
    const status = VALID_STATUSES.has(rawStatus)
      ? rawStatus
      : (error ? 'failed' : 'ok')
    if (status !== 'ok' && !error) {
      error = defaultPlatformErrorText(platform, keyword, status, filterVerifyAttempts)
    }
    normalized.push({
      platform: platform || 'unknown',
      ...(slot ? { slot } : {}),
      keyword,
      status,
      found,
      aboveThreshold,
      ...(row.added !== undefined ? { added: safeNonNegInt(row.added, 0) } : {}),
      ...(row.duplicates !== undefined ? { duplicates: safeNonNegInt(row.duplicates, 0) } : {}),
      filterVerifyAttempts,
      ...(error ? { error } : {}),
    })
  }
  // 兼容独立上报时直接在顶层传 platform + status/error
  if (!normalized.length && topLevel.platform) {
    const platform = normalizePlatformKey(topLevel.platform)
    if (platform) {
      const rawTopSlot = typeof topLevel.slot === 'string' ? cleanIdentifier(topLevel.slot, 40, '') : ''
      const slot = VALID_EGO_SLOTS.has(rawTopSlot) ? rawTopSlot : ''
      const keyword = sanitizeOpsText(topLevel.keyword || '', 80)
      const filterVerifyAttempts = safeNonNegInt(topLevel.filterVerifyAttempts, 0)
      const rawStatus = typeof topLevel.status === 'string' ? topLevel.status.trim().toLowerCase() : ''
      let error = sanitizeOpsText(topLevel.error || topLevel.message || topLevel.reason || '', 300)
      const status = VALID_STATUSES.has(rawStatus) ? rawStatus : (error ? 'failed' : 'ok')
      if (status !== 'ok' && !error) {
        error = defaultPlatformErrorText(platform, keyword, status, filterVerifyAttempts)
      }
      normalized.push({
        platform,
        ...(slot ? { slot } : {}),
        keyword,
        status,
        found: safeNonNegInt(topLevel.found, 0),
        aboveThreshold: safeNonNegInt(topLevel.aboveThreshold, 0),
        filterVerifyAttempts,
        ...(error ? { error } : {}),
      })
    }
  }
  return normalized
}

function buildRunRecord(input = {}, extraStats = {}) {
  const nowIso = new Date().toISOString()
  const runId = cleanIdentifier(input.runId, 120, '') || ('run-' + randomUUID())
  if (RESERVED_OPS_RUN_IDS.has(runId)) fail('该 runId 为系统保留标识')
  const jobName = cleanIdentifier(input.jobName, 80, 'weekly_hot_topics')
  const triggerSource = input.triggerSource === 'manual' ? 'manual' : 'schedule'
  const startedAt = safeIsoTime(input.startedAt, nowIso)
  const finishedAt = safeIsoTime(input.finishedAt, nowIso)
  const platformResults = normalizePlatformResults(input.platformResults, input)

  const rawPlatforms = Array.isArray(input.platforms) ? input.platforms : []
  const platforms = [...new Set([
    ...rawPlatforms.map(normalizePlatformKey).filter(Boolean),
    ...platformResults.map(r => r.platform).filter(p => p && p !== 'unknown'),
  ])]

  const topRawStatus = typeof input.status === 'string' ? input.status.trim().toLowerCase() : ''
  const topError = sanitizeOpsText(input.error || input.message || input.reason || '', 300)
  const errRows = platformResults.filter(r => r.status !== 'ok' || Boolean(r.error))
  const topIsError = Boolean(topRawStatus && topRawStatus !== 'ok') || Boolean(topError)
  // P1-2 精确切号兜底判定：仅当每一条受阻记录均为小红书带槽位与关键词的 blocked 记录，且在同一轮后续存在另一不同槽位对同一关键词的成功（ok）记录时，才视为当轮切号兜底成功
  const isPureXhsInRunFailover = !topIsError &&
    errRows.length > 0 &&
    errRows.every(errRow => {
      if (errRow.platform !== 'xiaohongshu' || errRow.status !== 'blocked') return false
      if (!errRow.slot || !errRow.keyword) return false
      const errIdx = platformResults.indexOf(errRow)
      return platformResults.some((laterRow, laterIdx) =>
        laterIdx > errIdx &&
        laterRow.platform === 'xiaohongshu' &&
        laterRow.status === 'ok' &&
        !laterRow.error &&
        Boolean(laterRow.slot) &&
        laterRow.slot !== errRow.slot &&
        laterRow.keyword === errRow.keyword
      )
    })
  const anyPlatformError = errRows.length > 0 && !isPureXhsInRunFailover
  const hasBlocked = !isPureXhsInRunFailover && (topRawStatus === 'blocked' || platformResults.some(r => r.status === 'blocked'))
  const hasFilterFailed = topRawStatus === 'filter_failed' || platformResults.some(r => r.status === 'filter_failed')
  const hasError = anyPlatformError || topIsError

  let status = 'ok'
  if (VALID_STATUSES.has(topRawStatus) && (topRawStatus !== 'ok' || !hasError)) {
    status = topRawStatus
  } else if (hasBlocked) {
    status = 'blocked'
  } else if (hasFilterFailed) {
    status = 'filter_failed'
  } else if (hasError) {
    const allErr = platformResults.length > 0 && platformResults.every(r => r.status !== 'ok')
    status = allErr || !platformResults.length ? 'failed' : 'partial'
  }

  const reasons = []
  if (topError) reasons.push(topError)
  for (const row of platformResults) {
    if (row.status === 'ok' && !row.error) continue
    const baseLabel = platformDisplayName(row.platform)
    const slotSuffix = row.platform === 'xiaohongshu' && row.slot
      ? (row.slot === 'xhs-backup' ? ' 2号' : ' 1号')
      : ''
    const label = `${baseLabel}${slotSuffix}`
    const errText = row.error || defaultPlatformErrorText(row.platform, row.keyword, row.status, row.filterVerifyAttempts)
    const alreadyHasSlotOrLabel = slotSuffix
      ? (errText.includes(label) || /xiaohongshu:(?:default|xhs-backup)|xhs-backup|默认槽|备用槽|[12]号/i.test(errText))
      : errText.includes(baseLabel)
    const formatted = alreadyHasSlotOrLabel ? errText : `${label}：${errText}`
    if (!reasons.includes(formatted)) reasons.push(formatted)
  }
  if (hasError && !reasons.length) {
    reasons.push(status === 'blocked' ? '触发平台风控或登录校验已停机' : status === 'filter_failed' ? '筛选校验重试超限失败' : '任务运行异常')
  }

  const totalFound = platformResults.reduce((sum, r) => sum + r.found, 0) || safeNonNegInt(input.found, 0)
  const totalAbove = platformResults.reduce((sum, r) => sum + r.aboveThreshold, 0) || safeNonNegInt(input.aboveThreshold, 0)
  const maxAttempts = Math.max(
    safeNonNegInt(input.filterVerifyAttempts, 0),
    ...platformResults.map(r => r.filterVerifyAttempts),
    0,
  )

  const ruleId = cleanIdentifier(input.ruleId, 64, '')
  const ruleName = sanitizeOpsText(input.ruleName || '', 80)
  const ruleMode = VALID_RULE_MODES.has(input.ruleMode) ? input.ruleMode : ''
  const summaryId = cleanIdentifier(extraStats.summaryId ?? input.summaryId, 80, '')
  const rawWeekStart = typeof (extraStats.weekStart ?? input.weekStart) === 'string'
    ? String(extraStats.weekStart ?? input.weekStart).trim()
    : ''
  const weekStart = /^\d{4}-\d{2}-\d{2}$/.test(rawWeekStart) ? rawWeekStart : ''
  const cleanTopicIdList = list => Array.isArray(list)
    ? [...new Set(list.map(v => cleanIdentifier(String(v || ''), 80, '')).filter(Boolean))].slice(0, 500)
    : []
  const addedTopicIds = cleanTopicIdList(extraStats.addedTopicIds ?? input.addedTopicIds)
  const addedIdSet = new Set(addedTopicIds)
  const duplicateTopicIds = cleanTopicIdList(extraStats.duplicateTopicIds ?? input.duplicateTopicIds)
    .filter(id => !addedIdSet.has(id))

  return {
    runId,
    jobName,
    triggerSource,
    ...(ruleId ? { ruleId } : {}),
    ...(ruleName ? { ruleName } : {}),
    ...(ruleMode ? { ruleMode } : {}),
    ...(summaryId ? { summaryId } : {}),
    ...(weekStart ? { weekStart } : {}),
    status,
    hasError,
    startedAt,
    finishedAt,
    updatedAt: nowIso,
    platforms,
    stats: {
      found: totalFound,
      aboveThreshold: totalAbove,
      added: safeNonNegInt(extraStats.added ?? input.added ?? input.stats?.added, 0),
      duplicates: safeNonNegInt(extraStats.duplicates ?? input.duplicates ?? input.stats?.duplicates, 0),
      skipped: safeNonNegInt(extraStats.skipped ?? input.skipped ?? input.stats?.skipped, 0),
      maxFilterVerifyAttempts: maxAttempts,
    },
    ...(addedTopicIds.length > 0 ? { addedTopicIds } : {}),
    ...(duplicateTopicIds.length > 0 ? { duplicateTopicIds } : {}),
    platformResults,
    errorReasons: reasons,
    errorSummary: reasons.join('；'),
    acknowledgedAt: null,
    acknowledgedBy: null,
  }
}

export async function inspectBatchBeforeWrite(runId, attemptId = '', batchId = '', batchDigest = '') {
  const cleanRunId = cleanIdentifier(runId, 120, '')
  const cleanBatchId = cleanIdentifier(batchId, 140, '')
  if (!cleanRunId || !cleanBatchId) return { duplicate: false, prevRun: null }
  const { data } = await readJson(monitorPath, emptyMonitor)
  const prevRun = (Array.isArray(data?.runs) ? data.runs : []).find(r => r && r.runId === cleanRunId) || null
  if (!prevRun) return { duplicate: false, prevRun: null }
  const receipts = prevRun.batchReceipts && typeof prevRun.batchReceipts === 'object' ? prevRun.batchReceipts : {}
  const prevReceipt = receipts[cleanBatchId]
  if (prevReceipt) {
    if (batchDigest && prevReceipt.digest && prevReceipt.digest !== batchDigest) {
      fail('同一批次编号（batchId）重复提交但内容不一致，已拒绝写入以保护统计与数据一致性', 409, 'BATCH_CONTENT_CONFLICT')
    }
    return { duplicate: true, receipt: prevReceipt, prevRun }
  }
  const prevBatchIds = Array.isArray(prevRun.appliedBatchIds) ? prevRun.appliedBatchIds : []
  if (prevBatchIds.includes(cleanBatchId)) {
    return { duplicate: true, receipt: { added: 0, duplicates: 0, skipped: 0 }, prevRun }
  }
  return { duplicate: false, prevRun }
}

export async function commitJobRunAtomic(input = {}, extraStats = {}, customCommit = null) {
  const hasExplicitPlatformLogs = typeof input?.hasCallerPlatformLogs === 'boolean'
    ? input.hasCallerPlatformLogs
    : Boolean(
      (Array.isArray(input?.platformLogs) && input.platformLogs.length > 0) ||
      (Array.isArray(input?.platformResults) && input.platformResults.length > 0)
    )
  const attemptId = cleanIdentifier(input?.attemptId, 120, '')
  const batchId = cleanIdentifier(input?.batchId, 140, '')
  const batchDigest = cleanIdentifier(input?.batchDigest, 64, '')
  const hasExplicitCounts =
    extraStats.added !== undefined ||
    extraStats.duplicates !== undefined ||
    extraStats.skipped !== undefined ||
    input.added !== undefined ||
    input.duplicates !== undefined ||
    input.skipped !== undefined ||
    input.stats !== undefined
  const baseBuilt = buildRunRecord(input, extraStats)
  const initialReceipt = batchId
    ? {
      [batchId]: {
        digest: batchDigest,
        attemptId,
        added: baseBuilt.stats.added,
        duplicates: baseBuilt.stats.duplicates,
        skipped: baseBuilt.stats.skipped,
      },
    }
    : {}
  const record = {
    ...baseBuilt,
    ...(attemptId ? { attemptId } : {}),
    hasExplicitPlatformLogs,
    stats: {
      ...baseBuilt.stats,
      cumulativeAdded: baseBuilt.stats.added,
      cumulativeDuplicates: baseBuilt.stats.duplicates,
      cumulativeSkipped: baseBuilt.stats.skipped,
      attemptCount: 1,
    },
    ...(batchId ? { appliedBatchIds: [batchId], batchReceipts: initialReceipt } : {}),
  }
  await queueMonitorWrite(async () => {
    const { data, etag } = await readJson(monitorPath, emptyMonitor, true)
    data.runs = Array.isArray(data.runs) ? data.runs : []
    const existingIdx = data.runs.findIndex(r => r.runId === record.runId)
    if (existingIdx >= 0) {
      const prev = data.runs[existingIdx]
      const prevBatchIds = Array.isArray(prev.appliedBatchIds) ? prev.appliedBatchIds : []
      const prevReceipts = (prev.batchReceipts && typeof prev.batchReceipts === 'object') ? { ...prev.batchReceipts } : {}
      if (batchId && prevReceipts[batchId]) {
        if (batchDigest && prevReceipts[batchId].digest && prevReceipts[batchId].digest !== batchDigest) {
          fail('同一批次编号（batchId）重复提交但内容不一致，已拒绝写入', 409, 'BATCH_CONTENT_CONFLICT')
        }
        return
      }
      if (batchId && prevBatchIds.includes(batchId)) {
        return
      }

      const isNewAttempt = Boolean(attemptId && prev.attemptId && attemptId !== prev.attemptId)
      const prevCumAdded = safeNonNegInt(prev.stats?.cumulativeAdded ?? prev.stats?.added, 0)
      const prevCumDuplicates = safeNonNegInt(prev.stats?.cumulativeDuplicates ?? prev.stats?.duplicates, 0)
      const prevCumSkipped = safeNonNegInt(prev.stats?.cumulativeSkipped ?? prev.stats?.skipped, 0)
      const prevAttemptCount = Math.max(1, safeNonNegInt(prev.stats?.attemptCount, 1))

      if (batchId) {
        prevReceipts[batchId] = {
          digest: batchDigest,
          attemptId,
          added: record.stats.added,
          duplicates: record.stats.duplicates,
          skipped: record.stats.skipped,
        }
      }
      const nextBatchIds = batchId ? [...new Set([...prevBatchIds, batchId])].slice(-64) : prevBatchIds
      const trimmedReceipts = Object.fromEntries(Object.entries(prevReceipts).slice(-64))

      if (isNewAttempt) {
        const nextStats = {
          found: record.stats.found,
          aboveThreshold: record.stats.aboveThreshold,
          added: record.stats.added,
          duplicates: record.stats.duplicates,
          skipped: record.stats.skipped,
          maxFilterVerifyAttempts: record.stats.maxFilterVerifyAttempts,
          cumulativeAdded: prevCumAdded + record.stats.added,
          cumulativeDuplicates: prevCumDuplicates + record.stats.duplicates,
          cumulativeSkipped: prevCumSkipped + record.stats.skipped,
          attemptCount: prevAttemptCount + 1,
        }
        const nextRunObj = {
          ...prev,
          ...record,
          attemptId,
          hasExplicitPlatformLogs,
          appliedBatchIds: nextBatchIds,
          batchReceipts: trimmedReceipts,
          stats: nextStats,
          acknowledgedAt: record.hasError ? null : prev.acknowledgedAt,
          acknowledgedBy: record.hasError ? null : prev.acknowledgedBy,
        }
        if (Array.isArray(record.addedTopicIds) && record.addedTopicIds.length > 0) {
          nextRunObj.addedTopicIds = record.addedTopicIds
        } else {
          delete nextRunObj.addedTopicIds
        }
        if (Array.isArray(record.duplicateTopicIds) && record.duplicateTopicIds.length > 0) {
          nextRunObj.duplicateTopicIds = record.duplicateTopicIds
        } else {
          delete nextRunObj.duplicateTopicIds
        }
        data.runs[existingIdx] = nextRunObj
      } else {
        const isAccumulate = Boolean(input?.accumulateBatch)
        const prevHadExplicitLogs = Boolean(prev.hasExplicitPlatformLogs)
        const mergedFound = isAccumulate
          ? (prevHadExplicitLogs && !hasExplicitPlatformLogs
            ? (prev.stats?.found || 0)
            : ((prev.stats?.found || 0) + (record.stats.found || 0)))
          : (record.stats.found || prev.stats?.found || 0)
        const mergedAbove = isAccumulate
          ? (prevHadExplicitLogs && !hasExplicitPlatformLogs
            ? (prev.stats?.aboveThreshold || 0)
            : ((prev.stats?.aboveThreshold || 0) + (record.stats.aboveThreshold || 0)))
          : (record.stats.aboveThreshold || prev.stats?.aboveThreshold || 0)
        const prevAdded = safeNonNegInt(prev.stats?.added, 0)
        const prevDuplicates = safeNonNegInt(prev.stats?.duplicates, 0)
        const prevSkipped = safeNonNegInt(prev.stats?.skipped, 0)
        const mergedAdded = isAccumulate
          ? (prevAdded + record.stats.added)
          : (hasExplicitCounts ? record.stats.added : prevAdded)
        const mergedDuplicates = isAccumulate
          ? (prevDuplicates + record.stats.duplicates)
          : (hasExplicitCounts ? record.stats.duplicates : prevDuplicates)
        const mergedSkipped = isAccumulate
          ? (prevSkipped + record.stats.skipped)
          : (hasExplicitCounts ? record.stats.skipped : prevSkipped)
        const deltaAdded = mergedAdded - prevAdded
        const deltaDuplicates = mergedDuplicates - prevDuplicates
        const deltaSkipped = mergedSkipped - prevSkipped
        const mergedStats = {
          found: mergedFound,
          aboveThreshold: mergedAbove,
          added: mergedAdded,
          duplicates: mergedDuplicates,
          skipped: mergedSkipped,
          maxFilterVerifyAttempts: Math.max(record.stats.maxFilterVerifyAttempts, prev.stats?.maxFilterVerifyAttempts || 0),
          cumulativeAdded: Math.max(mergedAdded, prevCumAdded + deltaAdded),
          cumulativeDuplicates: Math.max(mergedDuplicates, prevCumDuplicates + deltaDuplicates),
          cumulativeSkipped: Math.max(mergedSkipped, prevCumSkipped + deltaSkipped),
          attemptCount: prevAttemptCount,
        }
        const keepPrevLogs = (isAccumulate || !hasExplicitCounts) && prevHadExplicitLogs && !hasExplicitPlatformLogs
        const accumulateAutoPlatformResults = isAccumulate && !prevHadExplicitLogs && !hasExplicitPlatformLogs
        const applyChannelIngestDeltas = (baseRows, deltaByPlat) => {
          if (!deltaByPlat || typeof deltaByPlat !== 'object' || Object.keys(deltaByPlat).length === 0) return baseRows
          const cloned = (Array.isArray(baseRows) ? baseRows : []).map(r => (r && typeof r === 'object' ? { ...r } : r))
          for (const [rawKey, deltaObj] of Object.entries(deltaByPlat)) {
            const dAdd = safeNonNegInt(deltaObj?.added, 0)
            const dDup = safeNonNegInt(deltaObj?.duplicates, 0)
            if (dAdd === 0 && dDup === 0) continue
            const [pKey, slotKey = ''] = String(rawKey).split('::')
            let targetIdx = -1
            if (slotKey) {
              targetIdx = cloned.findIndex(r => r && r.platform === pKey && r.slot === slotKey && r.status === 'ok' && !r.error)
              if (targetIdx < 0) targetIdx = cloned.findIndex(r => r && r.platform === pKey && r.slot === slotKey)
            }
            if (targetIdx < 0) {
              targetIdx = cloned.findIndex(r => r && r.platform === pKey && r.status === 'ok' && !r.error && ((r.aboveThreshold || 0) > 0 || (r.found || 0) > 0))
            }
            if (targetIdx < 0) {
              targetIdx = cloned.findIndex(r => r && r.platform === pKey && r.status === 'ok' && !r.error)
            }
            if (targetIdx < 0) {
              targetIdx = cloned.findIndex(r => r && r.platform === pKey)
            }
            if (targetIdx >= 0) {
              cloned[targetIdx].added = safeNonNegInt(cloned[targetIdx].added, 0) + dAdd
              cloned[targetIdx].duplicates = safeNonNegInt(cloned[targetIdx].duplicates, 0) + dDup
            }
          }
          return cloned
        }
        const mergedPlatformResults = keepPrevLogs
          ? (isAccumulate
            ? applyChannelIngestDeltas(prev.platformResults, extraStats?.channelIngestByPlat)
            : prev.platformResults)
          : accumulateAutoPlatformResults
            ? (() => {
              const map = new Map()
              for (const row of [...(Array.isArray(prev.platformResults) ? prev.platformResults : []), ...(Array.isArray(record.platformResults) ? record.platformResults : [])]) {
                if (!row || typeof row !== 'object') continue
                const k = `${row.platform || 'unknown'}::${row.slot || ''}::${row.keyword || ''}`
                const cur = map.get(k)
                if (!cur) {
                  map.set(k, { ...row })
                } else {
                  cur.found = safeNonNegInt(cur.found, 0) + safeNonNegInt(row.found, 0)
                  cur.aboveThreshold = safeNonNegInt(cur.aboveThreshold, 0) + safeNonNegInt(row.aboveThreshold, 0)
                  if (cur.added !== undefined || row.added !== undefined) {
                    cur.added = safeNonNegInt(cur.added, 0) + safeNonNegInt(row.added, 0)
                  }
                  if (cur.duplicates !== undefined || row.duplicates !== undefined) {
                    cur.duplicates = safeNonNegInt(cur.duplicates, 0) + safeNonNegInt(row.duplicates, 0)
                  }
                  cur.filterVerifyAttempts = Math.max(safeNonNegInt(cur.filterVerifyAttempts, 0), safeNonNegInt(row.filterVerifyAttempts, 0))
                  if (row.status && row.status !== 'ok') cur.status = row.status
                  if (row.error && !cur.error) cur.error = row.error
                }
              }
              return [...map.values()]
            })()
            : record.platformResults
        const mergedPlatforms = isAccumulate
          ? [...new Set([...(Array.isArray(prev.platforms) ? prev.platforms : []), ...(Array.isArray(record.platforms) ? record.platforms : [])])]
          : (record.platforms?.length ? record.platforms : (prev.platforms || []))
        const mergedAddedIds = [...new Set([
          ...(Array.isArray(prev.addedTopicIds) ? prev.addedTopicIds : []),
          ...(Array.isArray(record.addedTopicIds) ? record.addedTopicIds : []),
        ])].slice(0, 500)
        const mergedAddedSet = new Set(mergedAddedIds)
        const mergedDuplicateIds = [...new Set([
          ...(Array.isArray(prev.duplicateTopicIds) ? prev.duplicateTopicIds : []),
          ...(Array.isArray(record.duplicateTopicIds) ? record.duplicateTopicIds : []),
        ])].filter(id => !mergedAddedSet.has(id)).slice(0, 500)
        const mergedHasError = (keepPrevLogs || accumulateAutoPlatformResults) ? Boolean(prev.hasError || record.hasError) : record.hasError
        data.runs[existingIdx] = {
          ...prev,
          ...record,
          platforms: mergedPlatforms,
          ...(record.ruleId || prev.ruleId ? { ruleId: record.ruleId || prev.ruleId } : {}),
          ...(record.ruleName || prev.ruleName ? { ruleName: record.ruleName || prev.ruleName } : {}),
          ...(record.ruleMode || prev.ruleMode ? { ruleMode: record.ruleMode || prev.ruleMode } : {}),
          ...(record.summaryId || prev.summaryId ? { summaryId: record.summaryId || prev.summaryId } : {}),
          ...(record.weekStart || prev.weekStart ? { weekStart: record.weekStart || prev.weekStart } : {}),
          ...(mergedAddedIds.length > 0 ? { addedTopicIds: mergedAddedIds } : {}),
          ...(mergedDuplicateIds.length > 0 ? { duplicateTopicIds: mergedDuplicateIds } : {}),
          attemptId: attemptId || prev.attemptId || undefined,
          hasExplicitPlatformLogs: prevHadExplicitLogs || hasExplicitPlatformLogs,
          appliedBatchIds: nextBatchIds,
          batchReceipts: trimmedReceipts,
          status: (keepPrevLogs || accumulateAutoPlatformResults) && prev.hasError && !record.hasError ? prev.status : record.status,
          hasError: mergedHasError,
          platformResults: mergedPlatformResults,
          errorReasons: (keepPrevLogs || accumulateAutoPlatformResults) && !record.errorReasons.length ? (prev.errorReasons || []) : record.errorReasons,
          errorSummary: (keepPrevLogs || accumulateAutoPlatformResults) && !record.errorSummary ? (prev.errorSummary || '') : record.errorSummary,
          stats: mergedStats,
          acknowledgedAt: mergedHasError ? null : prev.acknowledgedAt,
          acknowledgedBy: mergedHasError ? null : prev.acknowledgedBy,
        }
      }
    } else {
      data.runs.unshift(record)
    }
    data.runs.sort((a, b) => (b.finishedAt || b.startedAt || '').localeCompare(a.finishedAt || a.startedAt || ''))
    if (data.runs.length > MAX_STORED_RUNS) data.runs.length = MAX_STORED_RUNS
    // 只有定时任务（schedule）完整正常完成时，才自动清除旧的定时漏跑确认缓存（手动测试/补抓不掩盖定时漏跑）
    if (!record.hasError && record.status === 'ok' && record.triggerSource === 'schedule') {
      data.overdueAck = null
    }
    data.revision = (data.revision || 0) + 1
    if (typeof customCommit === 'function') {
      await customCommit({ monitorPath, monitorData: data, monitorEtag: etag, record })
    } else {
      await writeJson(monitorPath, data, etag)
    }
  })
  return record
}

export async function recordJobRun(input = {}, extraStats = {}) {
  return commitJobRunAtomic(input, extraStats, null)
}

export async function reportJobRun(input = {}) {
  if (!input || typeof input !== 'object') fail('请提供有效的任务运行状态数据')
  await assertTaskAttemptActive(input.runId || input.taskId, input.attemptId)
  const record = await recordJobRun(input)
  return {
    ok: true,
    runId: record.runId,
    status: record.status,
    hasError: record.hasError,
  }
}

function overdueDaysForFrequency(frequency) {
  if (frequency === 'daily') return 3
  if (frequency === 'every_3_days' || frequency === 'twice_weekly') return 5
  return DEFAULT_OVERDUE_DAYS
}

function evaluateOverdueAlert(data, nowMs = Date.now(), config = null) {
  const envEnabled = process.env.VF_WEEKLY_MONITOR_ENABLED?.trim().toLowerCase()
  if (envEnabled === '0' || envEnabled === 'false') {
    return { active: false, unresolved: false, thresholdDays: DEFAULT_OVERDUE_DAYS }
  }
  if (config && config.enabled === false && envEnabled !== '1' && envEnabled !== 'true') {
    return { active: false, unresolved: false, paused: true, thresholdDays: overdueDaysForFrequency(config.frequency) }
  }
  const rawDays = Number(process.env.VF_WEEKLY_MONITOR_MAX_DAYS)
  const fallbackDays = config ? overdueDaysForFrequency(config.frequency) : DEFAULT_OVERDUE_DAYS
  const thresholdDays = Number.isFinite(rawDays) && rawDays > 0 ? rawDays : fallbackDays
  const thresholdMs = thresholdDays * 86400 * 1000

  const runs = Array.isArray(data?.runs) ? data.runs : []
  const weeklyRuns = runs.filter(r => !r.jobName || r.jobName === 'weekly_hot_topics')
  const scheduledRuns = weeklyRuns.filter(r => r.triggerSource !== 'manual')
  const latestSuccess = scheduledRuns.find(r => !r.hasError && r.status === 'ok')
  const earliestRun = scheduledRuns.at(-1) || weeklyRuns.at(-1)
  const envSince = process.env.VF_WEEKLY_MONITOR_SINCE?.trim()
  const envSinceMs = envSince && Number.isFinite(Date.parse(envSince)) ? Date.parse(envSince) : null

  let referenceIso = ''
  if (latestSuccess) {
    referenceIso = latestSuccess.finishedAt || latestSuccess.startedAt || ''
  } else if (earliestRun) {
    referenceIso = earliestRun.finishedAt || earliestRun.startedAt || ''
  } else if ((envEnabled === '1' || envEnabled === 'true') && envSinceMs !== null) {
    referenceIso = new Date(envSinceMs).toISOString()
  }

  if (!referenceIso) {
    return { active: false, unresolved: false, thresholdDays }
  }
  const referenceMs = Date.parse(referenceIso)
  if (!Number.isFinite(referenceMs) || nowMs - referenceMs <= thresholdMs) {
    return { active: false, unresolved: false, thresholdDays, lastReferenceAt: referenceIso }
  }

  const daysSince = Math.floor((nowMs - referenceMs) / 86400000)
  const ack = data?.overdueAck
  const ackMs = ack?.acknowledgedAt ? Date.parse(ack.acknowledgedAt) : NaN
  const isAcked = Boolean(
    ack &&
    ack.referenceIso === referenceIso &&
    Number.isFinite(ackMs) &&
    nowMs - ackMs <= thresholdMs
  )

  return {
    runId: OVERDUE_RUN_ID,
    active: true,
    unresolved: !isAcked,
    thresholdDays,
    daysSinceLastSuccess: daysSince,
    lastReferenceAt: referenceIso,
    message: latestSuccess
      ? `每周抓取超时未执行（距上次成功已 ${daysSince} 天，超过 ${thresholdDays} 天阈值）`
      : `每周抓取超时未执行（连续 ${daysSince} 天无任何成功上报）`,
    acknowledgedAt: isAcked ? ack.acknowledgedAt : null,
    acknowledgedBy: isAcked ? ack.acknowledgedBy : null,
  }
}

function buildPlatformSummaries(runs = [], xhsHealth = null, douyinHealth = null, bilibiliHealth = null, overseasHealth = {}) {
  const singleHealthByKey = {
    douyin: douyinHealth,
    bilibili: bilibiliHealth,
    x: overseasHealth?.x || null,
    tiktok: overseasHealth?.tiktok || null,
    instagram: overseasHealth?.instagram || null,
    youtube: overseasHealth?.youtube || null,
  }
  return MONITORED_PLATFORMS.map(({ key, label }) => {
    let latestEntry = null
    let latestRun = null
    for (const run of runs) {
      const matches = (run.platformResults || []).filter(r => r.platform === key)
      if (matches.length > 0) {
        latestRun = run
        const errRow = matches.find(r => r.status === 'blocked')
          || matches.find(r => r.status !== 'ok' || r.error)
          || matches[0]
        const sumFound = matches.reduce((s, r) => s + (r.found || 0), 0)
        const sumAbove = matches.reduce((s, r) => s + (r.aboveThreshold || 0), 0)
        const maxAttempts = Math.max(...matches.map(r => r.filterVerifyAttempts || 0), 0)
        latestEntry = {
          status: errRow.status,
          error: errRow.error || '',
          found: sumFound,
          aboveThreshold: sumAbove,
          filterVerifyAttempts: maxAttempts,
        }
        break
      }
      if (Array.isArray(run.platforms) && run.platforms.includes(key)) {
        latestRun = run
        latestEntry = {
          status: run.hasError ? (run.status === 'ok' ? 'failed' : run.status) : 'ok',
          error: run.hasError ? (run.errorSummary || '') : '',
          found: 0,
          aboveThreshold: 0,
          filterVerifyAttempts: run.stats?.maxFilterVerifyAttempts || 0,
        }
        break
      }
    }

    const unresolvedForPlatform = runs.filter(run =>
      run.hasError && !run.acknowledgedAt && (
        (run.platformResults || []).some(r => r.platform === key && (r.status !== 'ok' || r.error)) ||
        (!(run.platformResults?.length) && Array.isArray(run.platforms) && run.platforms.includes(key))
      )
    ).length

    const singleHealth = singleHealthByKey[key]
    if (singleHealth?.level === 'error') {
      return {
        platform: key,
        label,
        status: 'blocked',
        healthy: false,
        lamp: 'red',
        acknowledged: !singleHealth.unresolved && unresolvedForPlatform === 0,
        lastRunAt: latestRun?.finishedAt || latestRun?.startedAt || null,
        lastRunId: latestRun?.runId || '',
        unresolvedErrors: unresolvedForPlatform + (singleHealth.unresolved ? 1 : 0),
        error: singleHealth.message || `${label}账号掉线或需重新登录验证`,
        found: latestEntry?.found || 0,
        aboveThreshold: latestEntry?.aboveThreshold || 0,
        filterVerifyAttempts: latestEntry?.filterVerifyAttempts || 0,
        accountSummary: singleHealth.summary,
      }
    }

    if (singleHealth?.level === 'warning' && unresolvedForPlatform === 0) {
      return {
        platform: key,
        label,
        status: singleHealth.autoRecovered ? 'recovered' : 'degraded',
        healthy: true,
        lamp: 'yellow',
        acknowledged: false,
        lastRunAt: latestRun?.finishedAt || latestRun?.startedAt || singleHealth.lastCheckedAt || null,
        lastRunId: latestRun?.runId || '',
        unresolvedErrors: 0,
        error: singleHealth.message || `${label}曾触发验证，现已自动复检恢复正常`,
        found: latestEntry?.found || 0,
        aboveThreshold: latestEntry?.aboveThreshold || 0,
        filterVerifyAttempts: latestEntry?.filterVerifyAttempts || 0,
        accountSummary: singleHealth.summary,
      }
    }

    if (key === 'xiaohongshu' && xhsHealth && xhsHealth.level !== 'idle') {
      if (xhsHealth.level === 'error') {
        return {
          platform: key,
          label,
          status: 'blocked',
          healthy: false,
          lamp: 'red',
          acknowledged: !xhsHealth.unresolved && unresolvedForPlatform === 0,
          lastRunAt: latestRun?.finishedAt || latestRun?.startedAt || null,
          lastRunId: latestRun?.runId || '',
          unresolvedErrors: unresolvedForPlatform + (xhsHealth.unresolved ? 1 : 0),
          error: `双小号均需验证（${xhsHealth.detail}）`,
          found: latestEntry?.found || 0,
          aboveThreshold: latestEntry?.aboveThreshold || 0,
          filterVerifyAttempts: latestEntry?.filterVerifyAttempts || 0,
          xhsSummary: xhsHealth.summary,
        }
      }
      if (xhsHealth.level === 'warning' && unresolvedForPlatform === 0) {
        return {
          platform: key,
          label,
          status: xhsHealth.autoRecoveredOnly ? 'recovered' : 'degraded',
          healthy: true,
          lamp: 'yellow',
          acknowledged: false,
          lastRunAt: latestRun?.finishedAt || latestRun?.startedAt || null,
          lastRunId: latestRun?.runId || '',
          unresolvedErrors: 0,
          error: xhsHealth.autoRecoveredOnly
            ? `${xhsHealth.summary}（曾触发验证，已自动复检恢复正常）`
            : `${xhsHealth.summary}（已自动切换健康小号分摊）`,
          found: latestEntry?.found || 0,
          aboveThreshold: latestEntry?.aboveThreshold || 0,
          filterVerifyAttempts: latestEntry?.filterVerifyAttempts || 0,
          xhsSummary: xhsHealth.summary,
        }
      }
    }

    if (!latestEntry) {
      if (key === 'xiaohongshu' && xhsHealth?.level === 'ok') {
        return {
          platform: key,
          label,
          status: 'ok',
          healthy: true,
          lamp: 'green',
          lastRunAt: null,
          unresolvedErrors: 0,
          error: '',
          found: 0,
          aboveThreshold: 0,
          filterVerifyAttempts: 0,
          xhsSummary: xhsHealth.summary,
        }
      }
      if (singleHealth?.level === 'ok') {
        return {
          platform: key,
          label,
          status: 'ok',
          healthy: true,
          lamp: 'green',
          lastRunAt: singleHealth.lastCheckedAt || null,
          unresolvedErrors: 0,
          error: '',
          found: 0,
          aboveThreshold: 0,
          filterVerifyAttempts: 0,
          accountSummary: `心跳在线（${singleHealth.slotLabel}）`,
        }
      }
      if (key === 'bilibili' && bilibiliHealth?.level === 'ok') {
        return {
          platform: key,
          label,
          status: 'ok',
          healthy: true,
          lamp: 'green',
          lastRunAt: bilibiliHealth.lastCheckedAt || null,
          unresolvedErrors: 0,
          error: '',
          found: 0,
          aboveThreshold: 0,
          filterVerifyAttempts: 0,
          accountSummary: '心跳在线',
        }
      }
      return {
        platform: key,
        label,
        status: 'idle',
        healthy: true,
        lamp: 'idle',
        lastRunAt: null,
        unresolvedErrors: 0,
        error: '',
        found: 0,
        aboveThreshold: 0,
        filterVerifyAttempts: 0,
      }
    }

    const isError = latestEntry.status !== 'ok' || Boolean(latestEntry.error)
    const hbSummary = !isError && singleHealth?.level === 'ok'
      ? '心跳在线'
      : (!isError && key === 'bilibili' && bilibiliHealth?.level === 'ok' ? '心跳在线' : '')
    return {
      platform: key,
      label,
      status: latestEntry.status,
      healthy: !isError && unresolvedForPlatform === 0,
      lamp: isError || unresolvedForPlatform > 0 ? 'red' : 'green',
      acknowledged: Boolean(isError && latestRun?.acknowledgedAt && unresolvedForPlatform === 0),
      lastRunAt: latestRun?.finishedAt || latestRun?.startedAt || null,
      lastRunId: latestRun?.runId || '',
      unresolvedErrors: unresolvedForPlatform,
      error: latestEntry.error,
      found: latestEntry.found,
      aboveThreshold: latestEntry.aboveThreshold,
      filterVerifyAttempts: latestEntry.filterVerifyAttempts,
      ...(key === 'xiaohongshu' && xhsHealth?.level === 'ok' ? { xhsSummary: xhsHealth.summary } : {}),
      ...(hbSummary ? { accountSummary: hbSummary } : {}),
    }
  })
}

function buildPublicChannelSummaries(runs = []) {
  return PUBLIC_MONITORED_CHANNELS.map(({ key, label, url, desc }) => {
    let latestEntry = null
    let latestRun = null
    for (const run of runs) {
      const matches = (run.platformResults || []).filter(r => r.platform === key)
      if (matches.length > 0) {
        latestRun = run
        const errRow = matches.find(r => r.status !== 'ok' || r.error) || matches[0]
        const sumFound = matches.reduce((s, r) => s + (Number(r.found) || 0), 0)
        const sumAbove = matches.reduce((s, r) => s + (Number(r.aboveThreshold) || 0), 0)
        const sumAdded = matches.reduce((s, r) => s + (Number(r.added) || 0), 0)
        latestEntry = {
          status: errRow.status || 'ok',
          error: errRow.error || '',
          found: sumFound,
          aboveThreshold: sumAbove,
          added: sumAdded,
        }
        break
      }
      if (Array.isArray(run.platforms) && run.platforms.includes(key)) {
        latestRun = run
        latestEntry = {
          status: run.hasError ? (run.status === 'ok' ? 'failed' : run.status) : 'ok',
          error: run.hasError ? (run.errorSummary || '') : '',
          found: 0,
          aboveThreshold: 0,
          added: 0,
        }
        break
      }
    }
    const unresolvedForChannel = runs.filter(run =>
      run.hasError && !run.acknowledgedAt && (
        (run.platformResults || []).some(r => r.platform === key && (r.status !== 'ok' || r.error)) ||
        (!(run.platformResults?.length) && Array.isArray(run.platforms) && run.platforms.includes(key))
      )
    ).length
    if (!latestEntry) {
      return {
        platform: key,
        label,
        url,
        desc,
        cookieFree: true,
        status: 'idle',
        healthy: true,
        lamp: 'idle',
        lastRunAt: null,
        lastRunId: '',
        unresolvedErrors: 0,
        error: '',
        found: 0,
        aboveThreshold: 0,
        added: 0,
      }
    }
    const isError = latestEntry.status !== 'ok' || Boolean(latestEntry.error)
    const isAcknowledged = Boolean(isError && unresolvedForChannel === 0)
    return {
      platform: key,
      label,
      url,
      desc,
      cookieFree: true,
      status: isAcknowledged ? 'idle' : latestEntry.status,
      healthy: !isError || isAcknowledged,
      lamp: unresolvedForChannel > 0 ? 'red' : (isError ? 'idle' : 'green'),
      acknowledged: isAcknowledged,
      lastRunAt: latestRun?.finishedAt || latestRun?.startedAt || null,
      lastRunId: latestRun?.runId || '',
      unresolvedErrors: unresolvedForChannel,
      error: isAcknowledged ? '' : latestEntry.error,
      lastAcknowledgedError: isAcknowledged ? latestEntry.error : '',
      found: latestEntry.found,
      aboveThreshold: latestEntry.aboveThreshold,
      added: latestEntry.added,
    }
  })
}

function buildJobsSummary(runs = [], overdueAlert) {
  const byJob = new Map()
  for (const run of runs) {
    const name = run.jobName || 'weekly_hot_topics'
    if (!byJob.has(name)) {
      byJob.set(name, {
        jobName: name,
        lastRunAt: run.finishedAt || run.startedAt || null,
        lastStatus: run.status,
        lastSuccessAt: null,
        totalRuns: 0,
        unresolvedErrorCount: 0,
      })
    }
    const entry = byJob.get(name)
    entry.totalRuns++
    if (!entry.lastSuccessAt && !run.hasError && run.status === 'ok') {
      entry.lastSuccessAt = run.finishedAt || run.startedAt || null
    }
    if (run.hasError && !run.acknowledgedAt) {
      entry.unresolvedErrorCount++
    }
  }
  if (!byJob.has('weekly_hot_topics')) {
    byJob.set('weekly_hot_topics', {
      jobName: 'weekly_hot_topics',
      lastRunAt: null,
      lastStatus: 'idle',
      lastSuccessAt: null,
      totalRuns: 0,
      unresolvedErrorCount: 0,
    })
  }
  if (overdueAlert?.unresolved) {
    const weekly = byJob.get('weekly_hot_topics')
    if (weekly) weekly.unresolvedErrorCount++
  }
  return [...byJob.values()]
}

function computeWorkerOfflineThresholdMinutes(config = null) {
  const interval = Number(config?.heartbeatIntervalMinutes) || 60
  const jitter = Number.isFinite(Number(config?.heartbeatJitterMinutes)) ? Number(config.heartbeatJitterMinutes) : 10
  return Math.max(interval * 2 + jitter * 2, interval + 30)
}

function ensureQueueStruct(data) {
  if (!data.queue || typeof data.queue !== 'object') {
    data.queue = { paused: false, tasks: [] }
  }
  if (!Array.isArray(data.queue.tasks)) data.queue.tasks = []
  data.queue.paused = Boolean(data.queue.paused)
  return data.queue
}

function orderedQueuedCandidates(tasks = []) {
  return tasks
    .filter(t => t && t.status === 'queued')
    .sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0) || (a.createdAt || '').localeCompare(b.createdAt || ''))
}

function formatQueueView(rawQueue) {
  const paused = Boolean(rawQueue?.paused)
  const rawTasks = Array.isArray(rawQueue?.tasks) ? rawQueue.tasks : []
  const runningTasks = rawTasks.filter(t => t && t.status === 'running')
  const queuedTasks = orderedQueuedCandidates(rawTasks).map((task, idx) => ({
    ...task,
    queuePosition: idx + 1,
  }))
  const finishedTasks = rawTasks
    .filter(t => t && t.status !== 'running' && t.status !== 'queued')
    .sort((a, b) => (b.finishedAt || b.updatedAt || b.createdAt || '').localeCompare(a.finishedAt || a.updatedAt || a.createdAt || ''))

  return {
    paused,
    runningCount: runningTasks.length,
    queuedCount: queuedTasks.length,
    finishedCount: finishedTasks.length,
    activeTask: runningTasks[0] || null,
    tasks: [...runningTasks, ...queuedTasks, ...finishedTasks],
  }
}

function maxIsoTime(...rawList) {
  let bestIso = ''
  let bestMs = -Infinity
  for (const raw of rawList) {
    const iso = safeIsoTime(raw, '')
    if (!iso) continue
    const ms = Date.parse(iso)
    if (Number.isFinite(ms) && ms > bestMs) {
      bestMs = ms
      bestIso = iso
    }
  }
  return bestIso
}

function makeRecoveryEventKey(fromBlockedIso, recoveredIso) {
  const b = safeIsoTime(fromBlockedIso, '')
  const r = safeIsoTime(recoveredIso, '')
  if (!b && !r) return ''
  return `${b || 'unknown'}|${r || 'unknown'}`
}

function sameIsoInstant(a, b) {
  const ia = safeIsoTime(a, '')
  const ib = safeIsoTime(b, '')
  if (!ia || !ib) return false
  return Date.parse(ia) === Date.parse(ib)
}

function inferRunRowSlotForAutoResolve(pr, run, platform) {
  if (pr && (pr.slot === 'default' || pr.slot === 'xhs-backup')) return pr.slot
  const isXhs = platform === 'xiaohongshu'
  const inferClause = txt => {
    const s = String(txt || '')
    if (!s) return ''
    const hasBackup = isXhs
      ? /xiaohongshu:xhs-backup\b|:xhs-backup\b|xhs-backup\b|备用槽|(?:^|[^\d])2\s*号|小号\s*2(?:\b|[^\d]|$)/i.test(s)
      : /:xhs-backup\b|\bxhs-backup\b|备用槽/i.test(s)
    const hasDefault = isXhs
      ? /xiaohongshu:default\b|:default\b|默认槽|(?:^|[^\d])1\s*号|小号\s*1(?:\b|[^\d]|$)/i.test(s)
      : /:default\b|\bdefault\s*槽|默认槽|\(default\)/i.test(s)
    if (hasDefault && !hasBackup) return 'default'
    if (hasBackup && !hasDefault) return 'xhs-backup'
    return ''
  }
  if (pr?.error) return inferClause(pr.error)
  const summary = String(run?.errorSummary || '')
  const clauses = summary.split(/[；;\r\n]+/).map(c => c.trim()).filter(Boolean)
  if (clauses.length === 1) return inferClause(clauses[0])
  return ''
}

function autoResolveCoveredAccountBlockedRuns(
  data,
  platform,
  resolvedIso,
  operatorName = '账号恢复自动消红',
  incidentStartOrOptions = '',
) {
  if (!data || !Array.isArray(data.runs) || !platform) return 0
  const resolvedMs = Date.parse(resolvedIso || '')
  const opts = (incidentStartOrOptions && typeof incidentStartOrOptions === 'object')
    ? incidentStartOrOptions
    : {
      recoveredSlots: { default: String(incidentStartOrOptions || ''), 'xhs-backup': String(incidentStartOrOptions || '') },
      healthySlots: null,
      allPlatformSlotsHealthy: true,
    }
  const recoveredSlots = opts.recoveredSlots && typeof opts.recoveredSlots === 'object' ? opts.recoveredSlots : {}
  const recoveredSlotNames = Object.keys(recoveredSlots)
  if (recoveredSlotNames.length === 0) return 0
  const healthySlotsSet = opts.healthySlots instanceof Set
    ? opts.healthySlots
    : (Array.isArray(opts.healthySlots) ? new Set(opts.healthySlots) : null)
  const allPlatformSlotsHealthy = opts.allPlatformSlotsHealthy !== undefined
    ? Boolean(opts.allPlatformSlotsHealthy)
    : (healthySlotsSet ? DEFAULT_XHS_SLOTS.every(sl => healthySlotsSet.has(sl)) : true)

  const MIXED_NON_AUTH_ERR_RE = /入库失败|执行异常|写入失败|数据库|磁盘|网络超时|异常退出/i
  let changed = 0
  for (const run of data.runs) {
    if (!run || !run.hasError || run.acknowledgedAt) continue
    if (run.status !== 'blocked') continue
    const runTimeMs = Date.parse(run.finishedAt || run.startedAt || '')
    if (Number.isFinite(resolvedMs) && Number.isFinite(runTimeMs) && runTimeMs > resolvedMs + 60_000) {
      continue
    }
    if (MIXED_NON_AUTH_ERR_RE.test(String(run.errorSummary || run.error || ''))) {
      continue
    }
    const pResults = Array.isArray(run.platformResults) ? run.platformResults : []
    const errRows = pResults.filter(pr => pr && (pr.status !== 'ok' || pr.error))
    const purePlatformBlocked = errRows.length > 0
      ? errRows.every(pr => pr.platform === platform && pr.status === 'blocked' && !MIXED_NON_AUTH_ERR_RE.test(String(pr.error || '')))
      : (Array.isArray(run.platforms) && run.platforms.length > 0 && run.platforms.every(p => p === platform))
    if (!purePlatformBlocked) continue

    // 按单槽实际恢复事件及时间窗口严格核对：仍处于红灯/待核验的另一槽记录绝不可提前消红，混合双槽记录须待涉及槽均已恢复健康
    const involvedSlots = new Set()
    let hasUnslottedRow = false
    if (errRows.length > 0) {
      for (const pr of errRows) {
        const sl = inferRunRowSlotForAutoResolve(pr, run, platform)
        if (sl) involvedSlots.add(sl)
        else hasUnslottedRow = true
      }
    } else {
      const sl = inferRunRowSlotForAutoResolve(null, run, platform)
      if (sl) involvedSlots.add(sl)
      else hasUnslottedRow = true
    }

    if (hasUnslottedRow) {
      if (
        platform === 'xiaohongshu' &&
        (!allPlatformSlotsHealthy || !healthySlotsSet || !healthySlotsSet.has('default') || !healthySlotsSet.has('xhs-backup'))
      ) {
        continue
      }
      // 无槽位旧记录要求发生在本次恢复槽位的故障起始时间窗口内
      const anyWindowCovers = recoveredSlotNames.some(sl => {
        const startMs = Date.parse(recoveredSlots[sl] || '')
        return !Number.isFinite(startMs) || !Number.isFinite(runTimeMs) || runTimeMs >= startMs - 60_000
      })
      if (!anyWindowCovers) continue
    }

    if (involvedSlots.size > 0) {
      // 1) 该记录涉及的每一个槽位当前都必须已处于健康 ok 态
      if (healthySlotsSet && ![...involvedSlots].every(sl => healthySlotsSet.has(sl))) {
        continue
      }
      // 2) 至少有一个涉及槽位属于本轮刚刚恢复的槽位
      const newlyRecoveredInvolved = [...involvedSlots].filter(sl => Object.prototype.hasOwnProperty.call(recoveredSlots, sl))
      if (newlyRecoveredInvolved.length === 0) {
        continue
      }
      // 3) 记录时间必须不早于对应恢复槽位的本次故障起点
      const windowMatched = newlyRecoveredInvolved.every(sl => {
        const startMs = Date.parse(recoveredSlots[sl] || '')
        return !Number.isFinite(startMs) || !Number.isFinite(runTimeMs) || runTimeMs >= startMs - 60_000
      })
      if (!windowMatched) continue
    }

    run.acknowledgedAt = resolvedIso || new Date().toISOString()
    run.acknowledgedBy = { id: 'system', name: operatorName }
    run.resolvedByAccountRecovery = true
    changed++
  }
  return changed
}

function parseValidatedSlotNicknameMap(rawMap) {
  if (rawMap === undefined || rawMap === null) {
    return { present: false, conflict: false, map: new Map() }
  }
  if (typeof rawMap !== 'object' || Array.isArray(rawMap)) {
    return { present: true, conflict: true, map: new Map() }
  }
  const map = new Map()
  const rawBySlot = new Map()
  for (const [k, v] of Object.entries(rawMap)) {
    const cs = cleanIdentifier(k, 40, '')
    if (!cs) return { present: true, conflict: true, map: new Map() }
    const nv = sanitizeAccountNickname(v)
    const rawTrimmed = typeof v === 'string' ? v.trim() : String(v ?? '')
    if (map.has(cs)) {
      if (map.get(cs) !== nv || rawBySlot.get(cs) !== rawTrimmed) {
        return { present: true, conflict: true, map: new Map() }
      }
      continue
    }
    map.set(cs, nv)
    rawBySlot.set(cs, rawTrimmed)
  }
  return { present: true, conflict: false, map }
}

function hasNicknamePayloadConflict({ targetPlatform, targetSlot, obj = null, envelope = null }) {
  if (!targetPlatform || !targetSlot || !VALID_EGO_SLOTS.has(targetSlot)) return true
  const slotFields = ['slot', 'accountNameSlot', 'verifiedSlot', 'verifiedAccountSlot']
  for (const carrier of [obj, envelope]) {
    if (!carrier || typeof carrier !== 'object' || Array.isArray(carrier)) continue
    if (carrier.platform !== undefined && carrier.platform !== '' && normalizePlatformKey(carrier.platform) !== targetPlatform) {
      return true
    }
    if (carrier.verifiedPlatform !== undefined && carrier.verifiedPlatform !== '' && normalizePlatformKey(carrier.verifiedPlatform) !== targetPlatform) {
      return true
    }
    for (const field of slotFields) {
      if (carrier[field] !== undefined && carrier[field] !== '') {
        if (cleanIdentifier(carrier[field], 40, '') !== targetSlot) return true
      }
    }
  }
  const candidates = [
    sanitizeAccountNickname(obj?.accountName),
    sanitizeAccountNickname(obj?.verifiedAccountName),
    sanitizeAccountNickname(envelope?.accountName),
    sanitizeAccountNickname(envelope?.verifiedAccountName),
  ].filter(Boolean)
  if (new Set(candidates).size > 1) {
    return true
  }
  const parsedObjMap = parseValidatedSlotNicknameMap(obj && typeof obj === 'object' && !Array.isArray(obj) ? obj.accountNamesBySlot : undefined)
  const parsedEnvMap = parseValidatedSlotNicknameMap(envelope && typeof envelope === 'object' && !Array.isArray(envelope) ? envelope.accountNamesBySlot : undefined)
  if (parsedObjMap.conflict || parsedEnvMap.conflict) {
    return true
  }
  if (parsedObjMap.present && parsedEnvMap.present) {
    for (const [cs, nv] of parsedEnvMap.map.entries()) {
      if (parsedObjMap.map.has(cs) && parsedObjMap.map.get(cs) !== nv) {
        return true
      }
    }
  }
  for (const parsed of [parsedObjMap, parsedEnvMap]) {
    if (!parsed.present) continue
    for (const cand of candidates) {
      if (parsed.map.has(targetSlot)) {
        if (parsed.map.get(targetSlot) !== cand) return true
      } else {
        const mappedToOtherSlot = [...parsed.map.entries()].some(
          ([cs, nv]) => cs !== targetSlot && nv === cand
        )
        if (mappedToOtherSlot) return true
      }
    }
  }
  return false
}

function resolveBoundSlotNickname({ targetPlatform, targetSlot, candidateName, obj = null, envelope = null }) {
  const nick = sanitizeAccountNickname(candidateName)
  if (!nick) return ''
  if (hasNicknamePayloadConflict({ targetPlatform, targetSlot, obj, envelope })) return ''
  return nick
}

function isConsistentRawXhsSlotEntry(expectedSlot, rawObj) {
  if (!expectedSlot || !rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) return false
  if (rawObj.platform !== undefined && rawObj.platform !== '' && normalizePlatformKey(rawObj.platform) !== 'xiaohongshu') {
    return false
  }
  if (rawObj.verifiedPlatform !== undefined && rawObj.verifiedPlatform !== '' && normalizePlatformKey(rawObj.verifiedPlatform) !== 'xiaohongshu') {
    return false
  }
  if (rawObj.slot !== undefined && rawObj.slot !== '' && cleanIdentifier(rawObj.slot, 40, '__invalid_slot__') !== expectedSlot) {
    return false
  }
  if (rawObj.verifiedSlot !== undefined && rawObj.verifiedSlot !== '' && cleanIdentifier(rawObj.verifiedSlot, 40, '__invalid_slot__') !== expectedSlot) {
    return false
  }
  return true
}

function parseRawXhsEntriesBatch(rawInput) {
  const validEntriesBySlot = {}
  const conflictedSlots = new Set()
  const slotOccurrences = {}
  let oversizedBatch = false
  let hasMalformedEntry = false

  if (!rawInput || typeof rawInput !== 'object') {
    return { validEntriesBySlot, conflictedSlots, oversizedBatch: false, hasBatchAnomaly: false }
  }

  const registerItem = (cleanSlot, entryObj) => {
    if (!cleanSlot || !entryObj) {
      hasMalformedEntry = true
      return
    }
    slotOccurrences[cleanSlot] = (slotOccurrences[cleanSlot] || 0) + 1
    const innerSlot = entryObj.slot !== undefined && entryObj.slot !== ''
      ? cleanIdentifier(entryObj.slot, 40, '__invalid_slot__')
      : ''
    const innerVerSlot = entryObj.verifiedSlot !== undefined && entryObj.verifiedSlot !== ''
      ? cleanIdentifier(entryObj.verifiedSlot, 40, '__invalid_slot__')
      : ''
    if (innerSlot && innerSlot !== cleanSlot) {
      conflictedSlots.add(cleanSlot)
      if (innerSlot !== '__invalid_slot__') {
        slotOccurrences[innerSlot] = (slotOccurrences[innerSlot] || 0) + 1
        conflictedSlots.add(innerSlot)
      }
    }
    if (innerVerSlot && innerVerSlot !== cleanSlot) {
      conflictedSlots.add(cleanSlot)
      if (innerVerSlot !== '__invalid_slot__') {
        slotOccurrences[innerVerSlot] = (slotOccurrences[innerVerSlot] || 0) + 1
        conflictedSlots.add(innerVerSlot)
      }
    }
    if (!isConsistentRawXhsSlotEntry(cleanSlot, entryObj)) {
      conflictedSlots.add(cleanSlot)
      return
    }
    validEntriesBySlot[cleanSlot] = entryObj
  }

  if (Array.isArray(rawInput)) {
    if (rawInput.length > 6) oversizedBatch = true
    rawInput.forEach((entry, idx) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        hasMalformedEntry = true
        return
      }
      const rawTarget = entry.slot || entry.id || entry.name || DEFAULT_XHS_SLOTS[idx] || `slot-${idx + 1}`
      const sl = cleanIdentifier(rawTarget, 40, '')
      registerItem(sl, entry)
    })
  } else {
    const entries = Object.entries(rawInput)
    if (entries.length > 6) oversizedBatch = true
    for (const [k, v] of entries) {
      const sl = cleanIdentifier(k, 40, '')
      const entryObj = typeof v === 'string' ? { status: v } : (v && typeof v === 'object' && !Array.isArray(v) ? v : null)
      registerItem(sl, entryObj)
    }
  }

  for (const [sl, cnt] of Object.entries(slotOccurrences)) {
    if (cnt > 1) conflictedSlots.add(sl)
  }
  for (const sl of conflictedSlots) {
    delete validEntriesBySlot[sl]
  }

  return {
    validEntriesBySlot,
    conflictedSlots,
    oversizedBatch,
    hasBatchAnomaly: oversizedBatch || conflictedSlots.size > 0 || hasMalformedEntry,
  }
}

function extractRawXhsReportedSlotsMap(rawInput) {
  return parseRawXhsEntriesBatch(rawInput).validEntriesBySlot
}

function rawReportHasBothXhsExplicitOk(rawXhsInput, normalizedXhsMap) {
  const parsed = parseRawXhsEntriesBatch(rawXhsInput)
  if (parsed.oversizedBatch || parsed.conflictedSlots.size > 0) return false
  const rawSlots = parsed.validEntriesBySlot
  return ['default', 'xhs-backup'].every(sl => {
    const rawObj = rawSlots[sl]
    if (!rawObj || typeof rawObj !== 'object') return false
    const rawSt = typeof rawObj.status === 'string' ? rawObj.status.trim().toLowerCase() : ''
    if (!['ok', 'healthy', 'normal'].includes(rawSt)) return false
    if (rawObj.readError === true || rawObj.probeUnknown === true || rawObj.pendingVerification === true) return false
    const normObj = normalizedXhsMap?.[sl]
    return Boolean(normObj && normObj.status === 'ok' && !normObj.pendingVerification)
  })
}

function syncXhsRecoveryWindowsAndAutoResolve(data, rawXhsInput, normalizedXhsMap, newlyRecoveredSlots, nowIso, operatorLabel) {
  const pending = (
    data.pendingXhsUnslottedRecoveryWindows &&
    typeof data.pendingXhsUnslottedRecoveryWindows === 'object' &&
    !Array.isArray(data.pendingXhsUnslottedRecoveryWindows)
  )
    ? { ...data.pendingXhsUnslottedRecoveryWindows }
    : {}
  for (const sl of ['default', 'xhs-backup']) {
    const cur = normalizedXhsMap?.[sl]
    if (cur?.status === 'blocked' || cur?.pendingVerification) {
      delete pending[sl]
    }
  }
  for (const [sl, startIso] of Object.entries(newlyRecoveredSlots || {})) {
    const existing = pending[sl]
    if (existing && Number.isFinite(Date.parse(existing)) && Number.isFinite(Date.parse(startIso || ''))) {
      pending[sl] = Date.parse(existing) <= Date.parse(startIso) ? existing : startIso
    } else {
      pending[sl] = startIso || existing || ''
    }
  }
  const healthyXhsSet = new Set(
    Object.entries(normalizedXhsMap || {})
      .filter(([, v]) => v?.status === 'ok' && !v?.pendingVerification)
      .map(([k]) => k)
  )
  const bothExplicitOkNow = rawReportHasBothXhsExplicitOk(rawXhsInput, normalizedXhsMap)
  if (newlyRecoveredSlots && Object.keys(newlyRecoveredSlots).length > 0) {
    autoResolveCoveredAccountBlockedRuns(data, 'xiaohongshu', nowIso, operatorLabel, {
      recoveredSlots: newlyRecoveredSlots,
      healthySlots: healthyXhsSet,
      allPlatformSlotsHealthy: bothExplicitOkNow,
    })
  }
  if (bothExplicitOkNow) {
    if (Object.keys(pending).length > 0) {
      autoResolveCoveredAccountBlockedRuns(data, 'xiaohongshu', nowIso, operatorLabel, {
        recoveredSlots: pending,
        healthySlots: healthyXhsSet,
        allPlatformSlotsHealthy: true,
      })
    }
    data.pendingXhsUnslottedRecoveryWindows = null
  } else {
    data.pendingXhsUnslottedRecoveryWindows = Object.keys(pending).length > 0 ? pending : null
  }
}

function normalizeXhsAccountsMap(rawInput, prevMap = {}, envelope = null, envelopeTargetSlot = '') {
  const merged = {}
  const copySlot = (slotKey, src, isSeedFromPrev = false) => {
    if (!slotKey || !src || typeof src !== 'object') return
    const cleanSlot = cleanIdentifier(slotKey, 40, '')
    if (!cleanSlot) return
    const prevSlot = prevMap?.[cleanSlot]
    const effEnv = (!isSeedFromPrev && envelope && (!envelopeTargetSlot || envelopeTargetSlot === cleanSlot)) ? envelope : null
    const incomingSlotField = src.slot !== undefined && src.slot !== '' ? cleanIdentifier(src.slot, 40, '') : ''
    const incomingVerifiedSlotField = src.verifiedSlot !== undefined && src.verifiedSlot !== '' ? cleanIdentifier(src.verifiedSlot, 40, '') : ''
    const slotMismatchForSlot = Boolean(
      (incomingSlotField && incomingSlotField !== cleanSlot) ||
      (incomingVerifiedSlotField && incomingVerifiedSlotField !== cleanSlot)
    )
    const incomingPlatField = src.platform !== undefined && src.platform !== '' ? normalizePlatformKey(src.platform) : ''
    const incomingVerPlatField = src.verifiedPlatform !== undefined && src.verifiedPlatform !== '' ? normalizePlatformKey(src.verifiedPlatform) : ''
    const platformMismatch = Boolean(
      (src.platform !== undefined && src.platform !== '' && incomingPlatField !== 'xiaohongshu') ||
      (src.verifiedPlatform !== undefined && src.verifiedPlatform !== '' && incomingVerPlatField !== 'xiaohongshu')
    )
    const incomingReqId = src.resetRequestId !== undefined && src.resetRequestId !== ''
      ? cleanIdentifier(src.resetRequestId, 80, '__invalid_inner__')
      : ''
    const envelopeReqId = effEnv && effEnv.resetRequestId !== undefined && effEnv.resetRequestId !== ''
      ? cleanIdentifier(effEnv.resetRequestId, 80, '__invalid_outer__')
      : ''
    const innerOuterReqConflict = Boolean(incomingReqId && envelopeReqId && incomingReqId !== envelopeReqId)
    const effIncomingReqId = incomingReqId || envelopeReqId
    const reqIdConflict = Boolean(
      innerOuterReqConflict ||
      (effIncomingReqId && prevSlot?.resetRequestId && effIncomingReqId !== prevSlot.resetRequestId)
    )
    const rawStatus = typeof src.status === 'string' ? src.status.trim().toLowerCase() : 'idle'
    const contradictoryOkSummary = !isSeedFromPrev &&
      (rawStatus === 'ok' || rawStatus === 'healthy' || rawStatus === 'normal') &&
      (src.readError === true || src.probeUnknown === true)
    if (!isSeedFromPrev && (slotMismatchForSlot || platformMismatch || innerOuterReqConflict || contradictoryOkSummary)) {
      return
    }
    let status = rawStatus === 'blocked' || rawStatus === 'verify_required' || rawStatus === 'error'
      ? 'blocked'
      : rawStatus === 'ok' || rawStatus === 'healthy' || rawStatus === 'normal'
        ? 'ok'
        : 'idle'
    const reqIdMismatchForPending = Boolean(prevSlot?.pendingVerification && prevSlot?.resetRequestId && effIncomingReqId !== prevSlot.resetRequestId)
    const incomingBlockedAt = status === 'blocked'
      ? safeIsoTime(src.blockedAt || src.checkedAt, '')
      : ''
    // 未知/idle 状态绝不能解除已处于 blocked 的拦截态（人工重置走 manageWorkerQueue 直接写入）
    if (status === 'idle' && prevSlot?.status === 'blocked') {
      status = 'blocked'
    }
    // 若管理员刚点击过恢复（status=idle 且带 pendingVerification + resetRequestedAt），核验失败回执也必须绑定本槽位与本次 requestId
    const verifyFailedIso = safeIsoTime(src.verifyFailedAt, '')
    // P1-3 & Round-4 P1-2 & Round-5 P1-2：当前同槽已处于自动恢复黄灯、人工核验绿灯、已确认恢复绿灯或后续读库未知 idle 态时，一律拒绝时间戳早于或等于该槽恢复/核验墙（含独立保存的 lastAutoRecoveredAt）的迟到旧红灯重放
    if (status === 'blocked' && prevSlot?.status !== 'blocked') {
      const okWallIso = maxIsoTime(prevSlot?.recoveredAt, prevSlot?.lastAutoRecoveredAt, prevSlot?.lastVerifiedOkAt)
      const prevRecFromBlockIso = safeIsoTime(prevSlot?.recoveredFromBlockedAt || prevSlot?.lastRecoveredFromBlockedAt, '')
      const incomingBlockWallIso = maxIsoTime(incomingBlockedAt, verifyFailedIso)
      const sameRecoveredBlock = Boolean(prevRecFromBlockIso && incomingBlockedAt && sameIsoInstant(incomingBlockedAt, prevRecFromBlockIso))
      if (
        (okWallIso || sameRecoveredBlock) &&
        (
          slotMismatchForSlot ||
          platformMismatch ||
          sameRecoveredBlock ||
          !incomingBlockWallIso ||
          (okWallIso && Date.parse(incomingBlockWallIso) <= Date.parse(okWallIso))
        )
      ) {
        status = prevSlot?.status === 'ok' ? 'ok' : 'idle'
      }
    }
    const isFreshVerifyFailure = Boolean(
      verifyFailedIso &&
      !slotMismatchForSlot &&
      !platformMismatch &&
      !reqIdConflict &&
      prevSlot?.resetRequestedAt &&
      Date.parse(verifyFailedIso) >= Date.parse(prevSlot.resetRequestedAt)
    )
    if (
      status === 'blocked' &&
      prevSlot?.status === 'idle' &&
      prevSlot?.resetRequestedAt &&
      (
        slotMismatchForSlot ||
        platformMismatch ||
        reqIdConflict ||
        (!isFreshVerifyFailure && (!incomingBlockedAt || Date.parse(incomingBlockedAt) <= Date.parse(prevSlot.resetRequestedAt)))
      )
    ) {
      status = 'idle'
    }
    // P0 #4 & P0-2：待核验槽位仅认可本平台、本槽位、匹配本次 requestId、非自动复检且严格晚于 resetRequestedAt / 原拦截与核验失败水位的 verifiedAt
    const explicitVerifiedIso = safeIsoTime(src.verifiedAt, '')
    const incomingRecAt = safeIsoTime(src.recoveredAt, '')
    const incomingFromBlockedAt = safeIsoTime(src.recoveredFromBlockedAt, '')
    const pendingSlotUnlockWallIso = maxIsoTime(
      prevSlot?.resetRequestedAt,
      prevSlot?.originalBlockedAt,
      prevSlot?.originalVerifyFailedAt,
    )
    if (
      status === 'ok' &&
      prevSlot?.pendingVerification &&
      (
        src.passiveProbe === true ||
        src.autoRecovered === true ||
        slotMismatchForSlot ||
        platformMismatch ||
        reqIdConflict ||
        reqIdMismatchForPending ||
        !explicitVerifiedIso ||
        (pendingSlotUnlockWallIso && Date.parse(explicitVerifiedIso) <= Date.parse(pendingSlotUnlockWallIso))
      )
    ) {
      status = 'idle'
    }
    const latestSlotBlockWallIso = maxIsoTime(
      prevSlot?.statusUpdatedAt,
      prevSlot?.verifyFailedAt,
      prevSlot?.originalVerifyFailedAt,
      prevSlot?.blockedAt,
      prevSlot?.originalBlockedAt,
    )
    const autoRecSourceMismatch = Boolean(
      src.autoRecovered === true &&
      prevSlot?.status === 'blocked' &&
      (
        !explicitVerifiedIso ||
        !incomingRecAt ||
        !incomingFromBlockedAt ||
        (prevSlot?.blockedAt && !sameIsoInstant(incomingFromBlockedAt, prevSlot.blockedAt)) ||
        (latestSlotBlockWallIso && (
          Date.parse(explicitVerifiedIso) <= Date.parse(latestSlotBlockWallIso) ||
          Date.parse(incomingRecAt) <= Date.parse(latestSlotBlockWallIso)
        ))
      )
    )
    if (
      status === 'ok' &&
      prevSlot?.status === 'blocked' &&
      (
        src.passiveProbe === true ||
        slotMismatchForSlot ||
        platformMismatch ||
        autoRecSourceMismatch ||
        !explicitVerifiedIso ||
        (latestSlotBlockWallIso && Date.parse(explicitVerifiedIso) <= Date.parse(latestSlotBlockWallIso))
      )
    ) {
      status = 'blocked'
    }
    // 服务端权威持有 pendingVerification，绝不采信客户端传入 pendingVerification=false 绕过核验
    let pendingVerification = Boolean(prevSlot?.pendingVerification || src.pendingVerification === true)
    if (status === 'ok' || status === 'blocked') {
      pendingVerification = false
    }
    const preservedSlotBlockedAt = (prevSlot?.status === 'blocked' && prevSlot?.blockedAt)
      ? prevSlot.blockedAt
      : ((isFreshVerifyFailure && prevSlot?.originalBlockedAt) || incomingBlockedAt || new Date().toISOString())
    const nextSlotUpdatedAt = status === 'blocked'
      ? (maxIsoTime(
        prevSlot?.status === 'blocked' ? prevSlot?.statusUpdatedAt : '',
        prevSlot?.status === 'blocked' ? prevSlot?.verifyFailedAt : '',
        !slotMismatchForSlot && !platformMismatch && !reqIdConflict ? verifyFailedIso : '',
        !slotMismatchForSlot && !platformMismatch && !reqIdConflict ? incomingBlockedAt : '',
        preservedSlotBlockedAt,
      ) || preservedSlotBlockedAt)
      : ''
    const nextCheckedAt = maxIsoTime(
      !platformMismatch && !slotMismatchForSlot ? src.checkedAt : '',
      !platformMismatch && !slotMismatchForSlot ? src.verifiedAt : '',
      !platformMismatch && !slotMismatchForSlot ? src.lastSuccessAt : '',
      prevSlot?.lastCheckedAt,
    )
    const prevAckedKeys = Array.isArray(prevSlot?.ackedRecoveryKeys)
      ? prevSlot.ackedRecoveryKeys.filter(k => typeof k === 'string' && k)
      : []
    const prevAckedAt = safeIsoTime(prevSlot?.recoveredAckedAt, '')
    const prevRecAt = safeIsoTime(prevSlot?.recoveredAt, '')
    const prevLastAutoRecAt = maxIsoTime(prevSlot?.lastAutoRecoveredAt, prevRecAt)
    const prevLastRecFromBlockedAt = safeIsoTime(prevSlot?.lastRecoveredFromBlockedAt || prevSlot?.recoveredFromBlockedAt, '')
    const prevLastVerifiedOkAt = safeIsoTime(prevSlot?.lastVerifiedOkAt, '')

    const explicitManualOk = Boolean(
      status === 'ok' &&
      !platformMismatch &&
      !slotMismatchForSlot &&
      !reqIdConflict &&
      src.readError !== true &&
      src.probeUnknown !== true &&
      src.autoRecovered !== true &&
      src.passiveProbe !== true &&
      explicitVerifiedIso &&
      (!prevLastAutoRecAt || Date.parse(explicitVerifiedIso) > Date.parse(prevLastAutoRecAt)) &&
      (!prevLastVerifiedOkAt || Date.parse(explicitVerifiedIso) >= Date.parse(prevLastVerifiedOkAt))
    )
    const strictlyNewerManualVerify = Boolean(
      explicitManualOk &&
      !isSeedFromPrev &&
      (!prevLastVerifiedOkAt || Date.parse(explicitVerifiedIso) > Date.parse(prevLastVerifiedOkAt))
    )
    const nextLastVerifiedOkAt = explicitManualOk
      ? maxIsoTime(prevLastVerifiedOkAt, explicitVerifiedIso)
      : prevLastVerifiedOkAt
    const nextAckedAt = (explicitManualOk && (prevLastAutoRecAt || prevAckedAt))
      ? maxIsoTime(prevAckedAt, prevLastAutoRecAt, explicitVerifiedIso)
      : prevAckedAt

    // 防止迟到的第一轮旧自动恢复心跳覆盖更新一轮恢复时间或把未确认的新黄灯洗绿
    const incomingAutoRecValid = Boolean(
      status === 'ok' &&
      !explicitManualOk &&
      !platformMismatch &&
      !slotMismatchForSlot &&
      src.autoRecovered === true &&
      (incomingRecAt || explicitVerifiedIso)
    )
    const incomingRecEffectiveAt = incomingRecAt || (incomingAutoRecValid ? explicitVerifiedIso : '')
    const isStaleIncomingRecovery = Boolean(
      incomingAutoRecValid &&
      (
        (prevLastAutoRecAt && incomingRecEffectiveAt && Date.parse(incomingRecEffectiveAt) < Date.parse(prevLastAutoRecAt)) ||
        (nextLastVerifiedOkAt && incomingRecEffectiveAt && Date.parse(incomingRecEffectiveAt) <= Date.parse(nextLastVerifiedOkAt))
      )
    )
    const useIncomingAutoRec = Boolean(incomingAutoRecValid && !isStaleIncomingRecovery)
    const keepPrevAutoRec = Boolean(
      status === 'ok' &&
      !explicitManualOk &&
      prevSlot?.status === 'ok' &&
      prevSlot?.autoRecovered === true
    )
    const rawAutoRecovered = useIncomingAutoRec || keepPrevAutoRec
    const effRecoveredAt = useIncomingAutoRec
      ? incomingRecEffectiveAt
      : (keepPrevAutoRec ? prevRecAt : '')
    const effRecoveredFromBlockedAt = useIncomingAutoRec
      ? (incomingFromBlockedAt || safeIsoTime(prevSlot?.blockedAt, '') || safeIsoTime(prevSlot?.recoveredFromBlockedAt, ''))
      : (keepPrevAutoRec ? safeIsoTime(prevSlot?.recoveredFromBlockedAt, '') : '')
    const effRecoveredKeyword = useIncomingAutoRec
      ? sanitizeOpsText(String(src.recoveredKeyword || prevSlot?.keyword || prevSlot?.recoveredKeyword || ''), 60)
      : (keepPrevAutoRec ? sanitizeOpsText(String(prevSlot?.recoveredKeyword || ''), 60) : '')
    const nextLastAutoRecoveredAt = useIncomingAutoRec
      ? maxIsoTime(prevLastAutoRecAt, incomingRecEffectiveAt, explicitVerifiedIso)
      : prevLastAutoRecAt
    const nextLastRecoveredFromBlockedAt = useIncomingAutoRec
      ? (effRecoveredFromBlockedAt || prevLastRecFromBlockedAt)
      : prevLastRecFromBlockedAt
    const effEventKey = makeRecoveryEventKey(effRecoveredFromBlockedAt, effRecoveredAt)
    const isRecoveryAcked = Boolean(
      (effEventKey && prevAckedKeys.includes(effEventKey)) ||
      (nextAckedAt && (!effRecoveredAt || Date.parse(effRecoveredAt) <= Date.parse(nextAckedAt)))
    )
    const finalAutoRecovered = Boolean(rawAutoRecovered && !isRecoveryAcked)
    const prevCleanSlotNick = sanitizeAccountNickname(prevSlot?.accountName)
    const latestXhsHbObsIso = maxIsoTime(explicitVerifiedIso, safeIsoTime(src.checkedAt, ''))
    const staleVerifiedHb = Boolean(
      !isSeedFromPrev &&
      prevCleanSlotNick &&
      explicitVerifiedIso &&
      prevLastVerifiedOkAt &&
      latestXhsHbObsIso &&
      Date.parse(latestXhsHbObsIso) < Date.parse(prevLastVerifiedOkAt)
    )
    const incomingNick = (!reqIdConflict && !staleVerifiedHb)
      ? resolveBoundSlotNickname({
        targetPlatform: 'xiaohongshu',
        targetSlot: cleanSlot,
        candidateName: src.accountName,
        obj: src,
        envelope: effEnv,
      })
      : ''
    const finalAccountName = incomingNick || sanitizeAccountNickname(prevSlot?.accountName)

    merged[cleanSlot] = {
      status,
      ...(finalAccountName ? { accountName: finalAccountName } : {}),
      ...(status === 'idle' && pendingVerification ? { pendingVerification: true } : {}),
      ...(status === 'idle' && prevSlot?.originalBlockedAt ? { originalBlockedAt: prevSlot.originalBlockedAt } : {}),
      ...(status === 'idle' && prevSlot?.originalVerifyFailedAt ? { originalVerifyFailedAt: prevSlot.originalVerifyFailedAt } : {}),
      ...(status === 'idle' && (prevSlot?.resetRequestId || incomingReqId)
        ? { resetRequestId: prevSlot?.resetRequestId || incomingReqId }
        : {}),
      ...(status === 'idle' && (prevSlot?.resetRequestedAt || src.resetRequestedAt)
        ? { resetRequestedAt: prevSlot?.resetRequestedAt || src.resetRequestedAt }
        : {}),
      ...(src.lastSuccessAt && !platformMismatch && !slotMismatchForSlot
        ? { lastSuccessAt: maxIsoTime(src.lastSuccessAt, prevSlot?.lastSuccessAt) || undefined }
        : (prevSlot?.lastSuccessAt ? { lastSuccessAt: prevSlot.lastSuccessAt } : {})),
      ...(nextCheckedAt ? { lastCheckedAt: nextCheckedAt } : {}),
      ...(nextAckedAt ? { recoveredAckedAt: nextAckedAt } : {}),
      ...(prevAckedKeys.length ? { ackedRecoveryKeys: prevAckedKeys.slice(-16) } : {}),
      ...(nextLastVerifiedOkAt ? { lastVerifiedOkAt: nextLastVerifiedOkAt } : {}),
      ...(nextLastAutoRecoveredAt ? { lastAutoRecoveredAt: nextLastAutoRecoveredAt } : {}),
      ...(nextLastRecoveredFromBlockedAt ? { lastRecoveredFromBlockedAt: nextLastRecoveredFromBlockedAt } : {}),
      ...(finalAutoRecovered
        ? {
          autoRecovered: true,
          ...(effRecoveredAt ? { recoveredAt: effRecoveredAt } : {}),
          ...(effRecoveredFromBlockedAt ? { recoveredFromBlockedAt: effRecoveredFromBlockedAt } : {}),
          ...(effRecoveredKeyword ? { recoveredKeyword: effRecoveredKeyword } : {}),
        }
        : {}),
      ...(status === 'blocked'
        ? {
          blockedAt: preservedSlotBlockedAt,
          statusUpdatedAt: nextSlotUpdatedAt,
          ...(verifyFailedIso ? { verifyFailedAt: verifyFailedIso } : (prevSlot?.verifyFailedAt ? { verifyFailedAt: prevSlot.verifyFailedAt } : {})),
        }
        : {}),
      ...(status === 'blocked' && (src.keyword || prevSlot?.keyword)
        ? { keyword: sanitizeOpsText(String(src.keyword || prevSlot?.keyword), 60) }
        : {}),
      ...(prevSlot?.lastCommandReceivedAt ? { lastCommandReceivedAt: prevSlot.lastCommandReceivedAt } : {}),
      ...(prevSlot?.recoveredAckedWallAt ? { recoveredAckedWallAt: prevSlot.recoveredAckedWallAt } : {}),
    }
    if (strictlyNewerManualVerify) {
      Object.defineProperty(merged[cleanSlot], '_acceptedManualVerifyIso', {
        value: explicitVerifiedIso,
        enumerable: false,
        configurable: true,
      })
    }
  }

  if (prevMap && typeof prevMap === 'object' && !Array.isArray(prevMap)) {
    for (const [k, v] of Object.entries(prevMap)) copySlot(k, v, true)
  }
  if (rawInput && typeof rawInput === 'object') {
    const parsedBatch = parseRawXhsEntriesBatch(rawInput)
    for (const [sl, obj] of Object.entries(parsedBatch.validEntriesBySlot).slice(0, 6)) {
      copySlot(sl, obj, false)
    }
  }
  return merged
}

function evaluateXhsAccounts(rawSlotsMap, data = null) {
  const map = rawSlotsMap && typeof rawSlotsMap === 'object' ? rawSlotsMap : {}
  const extraKeys = Object.keys(map).filter(k => !DEFAULT_XHS_SLOTS.includes(k)).slice(0, 4)
  const slotOrder = [...DEFAULT_XHS_SLOTS, ...extraKeys]

  const slots = slotOrder.map((slotKey, idx) => {
    const entry = map[slotKey] || {}
    const status = entry.status === 'blocked' ? 'blocked' : entry.status === 'ok' ? 'ok' : 'idle'
    const isAutoRecovered = Boolean(status === 'ok' && entry.autoRecovered === true)
    const num = idx + 1
    const shortLabel = `${num}号`
    const label = slotKey === 'default'
      ? '小号1（默认槽）'
      : slotKey === 'xhs-backup'
        ? '小号2（备用槽）'
        : `小号${num}（${slotKey}）`
    const statusText = status === 'blocked'
      ? '需验证'
      : isAutoRecovered
        ? '曾异常·已恢复'
        : status === 'ok'
          ? '正常'
          : entry.pendingVerification
            ? '待核验'
            : '待检测'
    return {
      slot: slotKey,
      index: num,
      shortLabel,
      label,
      accountName: sanitizeAccountNickname(entry.accountName),
      status,
      statusText,
      ...(entry.pendingVerification ? { pendingVerification: true, resetRequestedAt: entry.resetRequestedAt || null } : {}),
      ...(isAutoRecovered
        ? {
          autoRecovered: true,
          recoveredAt: entry.recoveredAt || null,
          recoveredFromBlockedAt: entry.recoveredFromBlockedAt || null,
          recoveredKeyword: entry.recoveredKeyword || '',
        }
        : {}),
      lamp: status === 'blocked' ? 'red' : isAutoRecovered ? 'yellow' : status === 'ok' ? 'green' : 'idle',
      lastSuccessAt: entry.lastSuccessAt || null,
      lastCheckedAt: entry.lastCheckedAt || entry.lastSuccessAt || null,
      blockedAt: entry.blockedAt || null,
      keyword: entry.keyword || '',
    }
  })

  const totalCount = slots.length
  const blockedCount = slots.filter(s => s.status === 'blocked').length
  const recoveredCount = slots.filter(s => s.status === 'ok' && s.autoRecovered).length
  const okCount = slots.filter(s => s.status === 'ok').length
  const detail = slots.map(s => `${s.shortLabel}${s.statusText}`).join(' / ')

  if (totalCount > 0 && blockedCount >= totalCount) {
    const fingerprint = slots.map(s => `${s.slot}:${s.blockedAt || 'blocked'}`).join('|')
    const ack = data?.xhsDualBlockedAck
    const isAcked = Boolean(ack && ack.fingerprint === fingerprint)
    return {
      runId: XHS_DUAL_BLOCKED_RUN_ID,
      level: 'error',
      lamp: 'red',
      summary: '双号均需验证',
      detail,
      message: `小红书双小号均触发登录/安全验证（${detail}），请在 Mac mini 独立小号窗口扫码恢复`,
      totalCount,
      blockedCount,
      recoveredCount,
      okCount,
      unresolved: !isAcked,
      warning: false,
      fingerprint,
      acknowledgedAt: isAcked ? ack.acknowledgedAt : null,
      acknowledgedBy: isAcked ? ack.acknowledgedBy : null,
      slots,
    }
  }

  if (blockedCount > 0) {
    return {
      runId: '',
      level: 'warning',
      lamp: 'yellow',
      summary: detail,
      detail,
      message: `小红书小号状态提醒：${detail}（已自动切换健康小号继续分摊抓取）`,
      totalCount,
      blockedCount,
      recoveredCount,
      okCount,
      unresolved: false,
      warning: true,
      autoRecoveredOnly: false,
      slots,
    }
  }

  if (recoveredCount > 0) {
    return {
      runId: '',
      level: 'warning',
      lamp: 'yellow',
      summary: detail,
      detail,
      message: `小红书小号曾触发验证，现已自动复检恢复正常（${detail}），确认知悉后可恢复绿灯`,
      totalCount,
      blockedCount: 0,
      recoveredCount,
      okCount,
      unresolved: false,
      warning: true,
      autoRecoveredOnly: true,
      slots,
    }
  }

  if (okCount > 0) {
    return {
      runId: '',
      level: 'ok',
      lamp: 'green',
      summary: detail,
      detail,
      message: '',
      totalCount,
      blockedCount: 0,
      okCount,
      unresolved: false,
      warning: false,
      slots,
    }
  }

  return {
    runId: '',
    level: 'idle',
    lamp: 'idle',
    summary: detail,
    detail,
    message: '',
    totalCount,
    blockedCount: 0,
    okCount: 0,
    unresolved: false,
    warning: false,
    slots,
  }
}

function extractSlotNicknamesMap(obj, expectedPlatform = '') {
  const map = {}
  if (!obj || typeof obj !== 'object') return map
  if (expectedPlatform && obj.platform !== undefined && normalizePlatformKey(obj.platform) !== expectedPlatform) {
    return map
  }
  if (obj.accountNamesBySlot && typeof obj.accountNamesBySlot === 'object' && !Array.isArray(obj.accountNamesBySlot)) {
    for (const [slKey, val] of Object.entries(obj.accountNamesBySlot)) {
      const cleanSl = cleanIdentifier(slKey, 40, '')
      if (!VALID_EGO_SLOTS.has(cleanSl)) continue
      const nick = sanitizeAccountNickname(val)
      if (nick) map[cleanSl] = nick
    }
  }
  const directNick = sanitizeAccountNickname(obj?.accountName)
  if (directNick) {
    const explicitNickSlot = obj?.accountNameSlot !== undefined && obj?.accountNameSlot !== ''
      ? cleanIdentifier(obj.accountNameSlot, 40, '')
      : ''
    const objSlot = obj?.slot !== undefined && obj?.slot !== ''
      ? cleanIdentifier(obj.slot, 40, '')
      : 'default'
    // 若显式携带了 accountNameSlot，必须与声明的 slot 无冲突，绝不把另一槽昵称拷入当前槽
    if (!explicitNickSlot || !obj?.slot || explicitNickSlot === objSlot) {
      const boundSlot = explicitNickSlot || objSlot || 'default'
      if (VALID_EGO_SLOTS.has(boundSlot) && !map[boundSlot]) {
        map[boundSlot] = directNick
      }
    }
  }
  return map
}

function normalizeSinglePlatformAccount(rawInput, prevObj = null, expectedPlatform = '', envelope = null) {
  if (rawInput === undefined || rawInput === null) return prevObj || null
  const src = typeof rawInput === 'string' ? { status: rawInput } : (typeof rawInput === 'object' ? rawInput : null)
  if (!src) return prevObj || null
  const rawStatus = typeof src.status === 'string' ? src.status.trim().toLowerCase() : 'idle'
  const contradictorySingleOk = ['ok', 'online', 'healthy', 'normal'].includes(rawStatus) &&
    (src.readError === true || src.probeUnknown === true)
  let status = ['blocked', 'offline', 'verify_required', 'login_required', 'error'].includes(rawStatus)
    ? 'blocked'
    : ['ok', 'online', 'healthy', 'normal'].includes(rawStatus)
      ? 'ok'
      : 'idle'
  const incomingSlot = src.slot ? cleanIdentifier(src.slot, 40, 'default') : ''
  const expectedSlot = cleanIdentifier(prevObj?.slot || 'default', 40, 'default')
  const effectiveClaimedSlot = incomingSlot || expectedSlot
  const slotMismatchForVerify = Boolean(incomingSlot && prevObj?.slot && incomingSlot !== expectedSlot)
  const verifiedSlotMismatch = Boolean(
    (src.verifiedSlot !== undefined && src.verifiedSlot !== '' && cleanIdentifier(src.verifiedSlot, 40, '__invalid_slot__') !== effectiveClaimedSlot) ||
    (envelope && envelope.verifiedSlot !== undefined && envelope.verifiedSlot !== '' && cleanIdentifier(envelope.verifiedSlot, 40, '__invalid_slot__') !== effectiveClaimedSlot) ||
    (envelope && envelope.slot !== undefined && envelope.slot !== '' && cleanIdentifier(envelope.slot, 40, '__invalid_slot__') !== effectiveClaimedSlot)
  )
  const platformMismatch = Boolean(
    expectedPlatform && (
      (src.platform !== undefined && src.platform !== '' && normalizePlatformKey(src.platform) !== expectedPlatform) ||
      (src.verifiedPlatform !== undefined && src.verifiedPlatform !== '' && normalizePlatformKey(src.verifiedPlatform) !== expectedPlatform) ||
      (envelope && envelope.platform !== undefined && envelope.platform !== '' && normalizePlatformKey(envelope.platform) !== expectedPlatform) ||
      (envelope && envelope.verifiedPlatform !== undefined && envelope.verifiedPlatform !== '' && normalizePlatformKey(envelope.verifiedPlatform) !== expectedPlatform)
    )
  )
  const incomingReqId = src.resetRequestId !== undefined && src.resetRequestId !== ''
    ? cleanIdentifier(src.resetRequestId, 80, '__invalid_inner__')
    : ''
  const envelopeReqId = envelope && envelope.resetRequestId !== undefined && envelope.resetRequestId !== ''
    ? cleanIdentifier(envelope.resetRequestId, 80, '__invalid_outer__')
    : ''
  const innerOuterReqConflict = Boolean(incomingReqId && envelopeReqId && incomingReqId !== envelopeReqId)
  if (platformMismatch || verifiedSlotMismatch || innerOuterReqConflict || contradictorySingleOk) {
    return prevObj ? { ...prevObj } : null
  }
  const effIncomingReqId = incomingReqId || envelopeReqId
  const reqIdConflict = Boolean(effIncomingReqId && prevObj?.resetRequestId && effIncomingReqId !== prevObj.resetRequestId)
  const reqIdMismatchForPending = Boolean(prevObj?.pendingVerification && prevObj?.resetRequestId && effIncomingReqId !== prevObj.resetRequestId)
  let slot = incomingSlot || expectedSlot
  // 未知/idle 状态绝不能解除已处于 blocked 的拦截态（人工重置走 manageWorkerQueue 直接写入）
  if (status === 'idle' && prevObj?.status === 'blocked') {
    status = 'blocked'
    slot = expectedSlot
  }
  const explicitBlockedIso = safeIsoTime(src.blockedAt || src.checkedAt, '')
  const verifyFailedIso = safeIsoTime(src.verifyFailedAt, '')
  // P1-3 & Round-4 P1-2 & Round-5 P1-2：同槽已处于自动恢复黄灯、人工核验绿灯、已确认恢复绿灯或后续读库未知 idle 态时，拒绝时间戳早于或等于恢复/核验墙（含独立保存的 lastAutoRecoveredAt）的迟到旧红灯重放
  const isSameSlotAsPrev = !incomingSlot || incomingSlot === expectedSlot
  if (status === 'blocked' && prevObj?.status !== 'blocked' && (prevObj?.status === 'ok' || isSameSlotAsPrev)) {
    const okWallIso = isSameSlotAsPrev
      ? maxIsoTime(prevObj?.recoveredAt, prevObj?.lastAutoRecoveredAt, prevObj?.lastVerifiedOkAt)
      : ''
    const prevRecFromBlockIso = isSameSlotAsPrev
      ? safeIsoTime(prevObj?.recoveredFromBlockedAt || prevObj?.lastRecoveredFromBlockedAt, '')
      : ''
    const incomingBlockWallIso = maxIsoTime(explicitBlockedIso, verifyFailedIso)
    const sameRecoveredBlock = Boolean(prevRecFromBlockIso && explicitBlockedIso && sameIsoInstant(explicitBlockedIso, prevRecFromBlockIso))
    if (
      (slotMismatchForVerify && prevObj?.status === 'ok') ||
      (
        (okWallIso || sameRecoveredBlock) &&
        (
          platformMismatch ||
          sameRecoveredBlock ||
          !incomingBlockWallIso ||
          (okWallIso && Date.parse(incomingBlockWallIso) <= Date.parse(okWallIso))
        )
      )
    ) {
      status = prevObj?.status === 'ok' ? 'ok' : 'idle'
      slot = expectedSlot
    }
  }
  const isFreshVerifyFailure = Boolean(
    verifyFailedIso &&
    !slotMismatchForVerify &&
    !platformMismatch &&
    !reqIdConflict &&
    prevObj?.resetRequestedAt &&
    Date.parse(verifyFailedIso) >= Date.parse(prevObj.resetRequestedAt)
  )
  if (
    status === 'blocked' &&
    prevObj?.status === 'idle' &&
    prevObj?.resetRequestedAt &&
    (
      slotMismatchForVerify ||
      platformMismatch ||
      reqIdConflict ||
      (!isFreshVerifyFailure && (!explicitBlockedIso || Date.parse(explicitBlockedIso) <= Date.parse(prevObj.resetRequestedAt)))
    )
  ) {
    status = 'idle'
    slot = expectedSlot
  }
  const explicitVerifiedIso = safeIsoTime(src.verifiedAt, '')
  const incomingRecAt = safeIsoTime(src.recoveredAt, '')
  const incomingFromBlockedAt = safeIsoTime(src.recoveredFromBlockedAt, '')
  const pendingUnlockWallIso = maxIsoTime(
    prevObj?.resetRequestedAt,
    prevObj?.originalBlockedAt,
    prevObj?.originalVerifyFailedAt,
  )
  if (
    status === 'ok' &&
    prevObj?.pendingVerification &&
    (
      src.passiveProbe === true ||
      src.autoRecovered === true ||
      slotMismatchForVerify ||
      platformMismatch ||
      reqIdConflict ||
      reqIdMismatchForPending ||
      !explicitVerifiedIso ||
      (pendingUnlockWallIso && Date.parse(explicitVerifiedIso) <= Date.parse(pendingUnlockWallIso))
    )
  ) {
    status = 'idle'
    slot = expectedSlot
  }
  const latestBlockWallIso = maxIsoTime(
    prevObj?.statusUpdatedAt,
    prevObj?.verifyFailedAt,
    prevObj?.originalVerifyFailedAt,
    prevObj?.blockedAt,
    prevObj?.originalBlockedAt,
  )
  const autoRecSourceMismatch = Boolean(
    src.autoRecovered === true &&
    prevObj?.status === 'blocked' &&
    (
      !explicitVerifiedIso ||
      !incomingRecAt ||
      !incomingFromBlockedAt ||
      (prevObj?.blockedAt && !sameIsoInstant(incomingFromBlockedAt, prevObj.blockedAt)) ||
      (latestBlockWallIso && (
        Date.parse(explicitVerifiedIso) <= Date.parse(latestBlockWallIso) ||
        Date.parse(incomingRecAt) <= Date.parse(latestBlockWallIso)
      ))
    )
  )
  if (
    status === 'ok' &&
    prevObj?.status === 'blocked' &&
    (
      src.passiveProbe === true ||
      slotMismatchForVerify ||
      platformMismatch ||
      autoRecSourceMismatch ||
      !explicitVerifiedIso ||
      (latestBlockWallIso && Date.parse(explicitVerifiedIso) <= Date.parse(latestBlockWallIso))
    )
  ) {
    status = 'blocked'
    slot = expectedSlot
  }
  // 同一连续掉线事件（含核验失败回到红灯）保持首次 blockedAt 不变以稳定消红指纹，同时用单调只前进不回退的 statusUpdatedAt 拦截迟到旧失败与中间旧 ok
  const preservedBlockedAt = (status === 'blocked' && (
    (prevObj?.status === 'blocked' && prevObj?.blockedAt)
      ? prevObj.blockedAt
      : (isFreshVerifyFailure ? prevObj?.originalBlockedAt : '')
  )) || explicitBlockedIso || new Date().toISOString()
  const nextStatusUpdatedAt = status === 'blocked'
    ? (maxIsoTime(
      prevObj?.status === 'blocked' ? prevObj?.statusUpdatedAt : '',
      prevObj?.status === 'blocked' ? prevObj?.verifyFailedAt : '',
      !slotMismatchForVerify && !platformMismatch && !reqIdConflict ? verifyFailedIso : '',
      !slotMismatchForVerify && !platformMismatch && !reqIdConflict ? explicitBlockedIso : '',
      preservedBlockedAt,
    ) || preservedBlockedAt)
    : ''
  // 服务端权威持有 pendingVerification，绝不采信客户端传入 pendingVerification=false 绕过核验
  let pendingVerification = Boolean(prevObj?.pendingVerification || src.pendingVerification === true)
  if (status === 'ok' || status === 'blocked') {
    pendingVerification = false
  }
  // 只有当入参尝试跨槽但被上述红灯/待核验守卫驳回（slot 回退为 expectedSlot !== incomingSlot）时才视为被拒绝的跨槽上报；
  // 当从已核验的默认槽合法切换到已核验的备用槽（slot === incomingSlot）时，允许同步更新新槽位的 verifiedAt、lastCheckedAt 与昵称
  const slotRejected = Boolean(incomingSlot && slot !== incomingSlot)
  const prevAckedKeys = Array.isArray(prevObj?.ackedRecoveryKeys)
    ? prevObj.ackedRecoveryKeys.filter(k => typeof k === 'string' && k)
    : []
  const prevAckedAt = safeIsoTime(prevObj?.recoveredAckedAt, '')
  const prevRecAt = safeIsoTime(prevObj?.recoveredAt, '')
  const prevLastAutoRecAt = isSameSlotAsPrev ? maxIsoTime(prevObj?.lastAutoRecoveredAt, prevRecAt) : ''
  const prevLastRecFromBlockedAt = isSameSlotAsPrev ? safeIsoTime(prevObj?.lastRecoveredFromBlockedAt || prevObj?.recoveredFromBlockedAt, '') : ''
  const prevLastVerifiedOkAt = isSameSlotAsPrev ? safeIsoTime(prevObj?.lastVerifiedOkAt, '') : ''

  const explicitManualOk = Boolean(
    status === 'ok' &&
    !platformMismatch &&
    !slotRejected &&
    !reqIdConflict &&
    src.readError !== true &&
    src.probeUnknown !== true &&
    src.autoRecovered !== true &&
    src.passiveProbe !== true &&
    explicitVerifiedIso &&
    (!prevLastAutoRecAt || Date.parse(explicitVerifiedIso) > Date.parse(prevLastAutoRecAt)) &&
    (!prevLastVerifiedOkAt || Date.parse(explicitVerifiedIso) >= Date.parse(prevLastVerifiedOkAt))
  )
  const strictlyNewerManualVerify = Boolean(
    explicitManualOk &&
    (!prevLastVerifiedOkAt || Date.parse(explicitVerifiedIso) > Date.parse(prevLastVerifiedOkAt))
  )
  const nextLastVerifiedOkAt = explicitManualOk
    ? maxIsoTime(prevLastVerifiedOkAt, explicitVerifiedIso)
    : prevLastVerifiedOkAt
  const nextAckedAt = (explicitManualOk && (prevLastAutoRecAt || prevAckedAt))
    ? maxIsoTime(prevAckedAt, prevLastAutoRecAt, explicitVerifiedIso)
    : prevAckedAt

  const incomingAutoRecValid = Boolean(
    status === 'ok' &&
    !explicitManualOk &&
    !platformMismatch &&
    !slotRejected &&
    src.autoRecovered === true &&
    (incomingRecAt || explicitVerifiedIso)
  )
  const incomingRecEffectiveAt = incomingRecAt || (incomingAutoRecValid ? explicitVerifiedIso : '')
  const isStaleIncomingRecovery = Boolean(
    incomingAutoRecValid &&
    (
      (prevLastAutoRecAt && incomingRecEffectiveAt && Date.parse(incomingRecEffectiveAt) < Date.parse(prevLastAutoRecAt)) ||
      (nextLastVerifiedOkAt && incomingRecEffectiveAt && Date.parse(incomingRecEffectiveAt) <= Date.parse(nextLastVerifiedOkAt))
    )
  )
  const useIncomingAutoRec = Boolean(incomingAutoRecValid && !isStaleIncomingRecovery)
  const keepPrevAutoRec = Boolean(
    status === 'ok' &&
    !explicitManualOk &&
    !slotMismatchForVerify &&
    prevObj?.status === 'ok' &&
    prevObj?.autoRecovered === true
  )
  const rawAutoRecovered = useIncomingAutoRec || keepPrevAutoRec
  const effRecoveredAt = useIncomingAutoRec
    ? incomingRecEffectiveAt
    : (keepPrevAutoRec ? prevRecAt : '')
  const effRecoveredFromBlockedAt = useIncomingAutoRec
    ? (incomingFromBlockedAt || safeIsoTime(prevObj?.blockedAt, '') || safeIsoTime(prevObj?.recoveredFromBlockedAt, ''))
    : (keepPrevAutoRec ? safeIsoTime(prevObj?.recoveredFromBlockedAt, '') : '')
  const effRecoveredReason = useIncomingAutoRec
    ? sanitizeOpsText(String(src.recoveredReason || prevObj?.reason || prevObj?.recoveredReason || ''), 100)
    : (keepPrevAutoRec ? sanitizeOpsText(String(prevObj?.recoveredReason || ''), 100) : '')
  const nextLastAutoRecoveredAt = useIncomingAutoRec
    ? maxIsoTime(prevLastAutoRecAt, incomingRecEffectiveAt, explicitVerifiedIso)
    : prevLastAutoRecAt
  const nextLastRecoveredFromBlockedAt = useIncomingAutoRec
    ? (effRecoveredFromBlockedAt || prevLastRecFromBlockedAt)
    : prevLastRecFromBlockedAt
  const effEventKey = makeRecoveryEventKey(effRecoveredFromBlockedAt, effRecoveredAt)
  const isRecoveryAcked = Boolean(
    (effEventKey && prevAckedKeys.includes(effEventKey)) ||
    (nextAckedAt && (!effRecoveredAt || Date.parse(effRecoveredAt) <= Date.parse(nextAckedAt)))
  )
  const finalAutoRecovered = Boolean(rawAutoRecovered && !isRecoveryAcked)
  const nextCheckedAt = maxIsoTime(
    !platformMismatch && !slotRejected ? src.checkedAt : '',
    !platformMismatch && !slotRejected ? src.verifiedAt : '',
    !platformMismatch && !slotRejected ? src.verifyFailedAt : '',
    !platformMismatch && !slotRejected ? src.lastSuccessAt : '',
    prevObj?.lastCheckedAt,
  )

  // Round-5 P1-4：先完整检查平台、全部显式槽位字段与昵称映射是否存在冲突；若有任何冲突，拒绝写入整批映射与直接昵称，严格回退至写入前可信旧值
  const trustedPrevNamesBySlot = extractSlotNicknamesMap(prevObj, expectedPlatform)
  const nextNamesBySlot = { ...trustedPrevNamesBySlot }
  const prevSingleSlotNick = sanitizeAccountNickname(trustedPrevNamesBySlot[slot])
  const latestSingleHbObsIso = maxIsoTime(explicitVerifiedIso, safeIsoTime(src.checkedAt, ''))
  const staleSingleVerifiedHb = Boolean(
    isSameSlotAsPrev &&
    prevSingleSlotNick &&
    explicitVerifiedIso &&
    prevLastVerifiedOkAt &&
    latestSingleHbObsIso &&
    Date.parse(latestSingleHbObsIso) < Date.parse(prevLastVerifiedOkAt)
  )
  const singleNickConflict = Boolean(
    slotRejected ||
    reqIdConflict ||
    staleSingleVerifiedHb ||
    hasNicknamePayloadConflict({
      targetPlatform: expectedPlatform || 'douyin',
      targetSlot: slot,
      obj: src,
      envelope,
    })
  )
  if (!singleNickConflict) {
    if (src.accountNamesBySlot && typeof src.accountNamesBySlot === 'object' && !Array.isArray(src.accountNamesBySlot)) {
      for (const [slKey, val] of Object.entries(src.accountNamesBySlot)) {
        const cleanSl = cleanIdentifier(slKey, 40, '')
        if (!VALID_EGO_SLOTS.has(cleanSl)) continue
        const nick = sanitizeAccountNickname(val)
        if (nick) nextNamesBySlot[cleanSl] = nick
      }
    }
    const incomingNick = resolveBoundSlotNickname({
      targetPlatform: expectedPlatform || 'douyin',
      targetSlot: slot,
      candidateName: src.accountName,
      obj: src,
    })
    if (incomingNick) {
      nextNamesBySlot[slot] = incomingNick
    }
  }
  const finalAccountName = nextNamesBySlot[slot] || ''

  const normalizedResult = {
    status,
    slot,
    ...(Object.keys(nextNamesBySlot).length > 0 ? { accountNamesBySlot: nextNamesBySlot } : {}),
    ...(finalAccountName ? { accountName: finalAccountName, accountNameSlot: slot } : {}),
    ...(status === 'idle' && pendingVerification ? { pendingVerification: true } : {}),
    ...(status === 'idle' && prevObj?.originalBlockedAt ? { originalBlockedAt: prevObj.originalBlockedAt } : {}),
    ...(status === 'idle' && prevObj?.originalVerifyFailedAt ? { originalVerifyFailedAt: prevObj.originalVerifyFailedAt } : {}),
    ...(status === 'idle' && (prevObj?.resetRequestId || incomingReqId)
      ? { resetRequestId: prevObj?.resetRequestId || incomingReqId }
      : {}),
    ...(status === 'idle' && (prevObj?.resetRequestedAt || src.resetRequestedAt)
      ? { resetRequestedAt: prevObj?.resetRequestedAt || src.resetRequestedAt }
      : {}),
    ...(nextCheckedAt ? { lastCheckedAt: nextCheckedAt } : {}),
    ...(nextAckedAt ? { recoveredAckedAt: nextAckedAt } : {}),
    ...(prevAckedKeys.length ? { ackedRecoveryKeys: prevAckedKeys.slice(-16) } : {}),
    ...(nextLastVerifiedOkAt ? { lastVerifiedOkAt: nextLastVerifiedOkAt } : {}),
    ...(nextLastAutoRecoveredAt ? { lastAutoRecoveredAt: nextLastAutoRecoveredAt } : {}),
    ...(nextLastRecoveredFromBlockedAt ? { lastRecoveredFromBlockedAt: nextLastRecoveredFromBlockedAt } : {}),
    ...(finalAutoRecovered
      ? {
        autoRecovered: true,
        ...(effRecoveredAt ? { recoveredAt: effRecoveredAt } : {}),
        ...(effRecoveredFromBlockedAt ? { recoveredFromBlockedAt: effRecoveredFromBlockedAt } : {}),
        ...(effRecoveredReason ? { recoveredReason: effRecoveredReason } : {}),
      }
      : {}),
    ...(status === 'blocked'
      ? {
        blockedAt: preservedBlockedAt,
        statusUpdatedAt: nextStatusUpdatedAt,
        ...(verifyFailedIso ? { verifyFailedAt: verifyFailedIso } : (prevObj?.verifyFailedAt ? { verifyFailedAt: prevObj.verifyFailedAt } : {})),
        ...(src.reason || src.keyword
          ? { reason: sanitizeOpsText(String(src.reason || src.keyword), 100) }
          : (prevObj?.reason ? { reason: prevObj.reason } : {})),
      }
      : {}),
    ...(isSameSlotAsPrev && prevObj?.lastCommandReceivedAt ? { lastCommandReceivedAt: prevObj.lastCommandReceivedAt } : {}),
    ...(isSameSlotAsPrev && prevObj?.recoveredAckedWallAt ? { recoveredAckedWallAt: prevObj.recoveredAckedWallAt } : {}),
  }
  if (strictlyNewerManualVerify) {
    Object.defineProperty(normalizedResult, '_acceptedManualVerifyIso', {
      value: explicitVerifiedIso,
      enumerable: false,
      configurable: true,
    })
  }
  return normalizedResult
}

const SINGLE_ACCOUNT_META = {
  douyin: { label: '抖音小号', runId: DOUYIN_OFFLINE_RUN_ID, ackField: 'douyinOfflineAck', workerField: 'douyinAccount' },
  bilibili: { label: 'B站通道', runId: BILIBILI_OFFLINE_RUN_ID, ackField: 'bilibiliOfflineAck', workerField: 'bilibiliAccount' },
  x: { label: 'X 账号', runId: X_OFFLINE_RUN_ID, ackField: 'xOfflineAck', workerField: 'xAccount' },
  tiktok: { label: 'TikTok 账号', runId: TIKTOK_OFFLINE_RUN_ID, ackField: 'tiktokOfflineAck', workerField: 'tiktokAccount' },
  instagram: { label: 'Instagram 账号', runId: INSTAGRAM_OFFLINE_RUN_ID, ackField: 'instagramOfflineAck', workerField: 'instagramAccount' },
  youtube: { label: 'YouTube 账号', runId: YOUTUBE_OFFLINE_RUN_ID, ackField: 'youtubeOfflineAck', workerField: 'youtubeAccount' },
}

function evaluateSinglePlatformAccount(platKey, rawAcc, data = null) {
  const meta = SINGLE_ACCOUNT_META[platKey] || SINGLE_ACCOUNT_META.douyin
  const activeSlot = rawAcc?.slot === 'xhs-backup' ? 'xhs-backup' : 'default'
  const slotNickMap = extractSlotNicknamesMap(rawAcc)
  const accountName = slotNickMap[activeSlot] || ''
  if (!rawAcc || !rawAcc.status || rawAcc.status === 'idle') {
    const isPending = Boolean(rawAcc?.pendingVerification)
    const slot = activeSlot
    return {
      platform: platKey,
      label: meta.label,
      accountName,
      accountNamesBySlot: slotNickMap,
      runId: '',
      level: 'idle',
      lamp: 'idle',
      status: 'idle',
      slot,
      slotLabel: slot === 'xhs-backup' ? '备用槽' : '默认槽',
      ...(isPending ? { pendingVerification: true, resetRequestedAt: rawAcc?.resetRequestedAt || null } : {}),
      summary: isPending ? '待核验' : '待检测',
      unresolved: false,
      lastCheckedAt: rawAcc?.lastCheckedAt || null,
    }
  }
  const slotLabel = rawAcc.slot === 'xhs-backup' ? '备用槽' : '默认槽'
  if (rawAcc.status === 'blocked') {
    const fingerprint = `${platKey}:${rawAcc.blockedAt || 'blocked'}`
    const ack = data?.[meta.ackField]
    const isAcked = Boolean(ack && ack.fingerprint === fingerprint)
    return {
      platform: platKey,
      label: meta.label,
      accountName,
      accountNamesBySlot: slotNickMap,
      runId: meta.runId,
      level: 'error',
      lamp: 'red',
      status: 'blocked',
      slot: rawAcc.slot || 'default',
      slotLabel,
      summary: '掉线 / 需验证',
      reason: rawAcc.reason || '',
      message: `${meta.label}掉线或触发验证（${slotLabel}${rawAcc.reason ? ' · ' + rawAcc.reason : ''}），请在 Mac mini 浏览器确认登录态`,
      fingerprint,
      unresolved: !isAcked,
      blockedAt: rawAcc.blockedAt || null,
      lastCheckedAt: rawAcc.lastCheckedAt || rawAcc.blockedAt || null,
      acknowledgedAt: isAcked ? ack.acknowledgedAt : null,
      acknowledgedBy: isAcked ? ack.acknowledgedBy : null,
    }
  }
  if (rawAcc.status === 'ok' && rawAcc.autoRecovered === true) {
    return {
      platform: platKey,
      label: meta.label,
      accountName,
      accountNamesBySlot: slotNickMap,
      runId: '',
      level: 'warning',
      lamp: 'yellow',
      status: 'ok',
      slot: rawAcc.slot || 'default',
      slotLabel,
      summary: '曾异常·已恢复',
      autoRecovered: true,
      recoveredAt: rawAcc.recoveredAt || null,
      recoveredFromBlockedAt: rawAcc.recoveredFromBlockedAt || null,
      recoveredReason: rawAcc.recoveredReason || '',
      message: `${meta.label}曾触发验证，现已自动复检恢复正常（${slotLabel}），确认知悉后可恢复绿灯`,
      unresolved: false,
      warning: true,
      lastCheckedAt: rawAcc.lastCheckedAt || null,
    }
  }
  return {
    platform: platKey,
    label: meta.label,
    accountName,
    accountNamesBySlot: slotNickMap,
    runId: '',
    level: 'ok',
    lamp: 'green',
    status: 'ok',
    slot: rawAcc.slot || 'default',
    slotLabel,
    summary: '在线正常',
    unresolved: false,
    warning: false,
    lastCheckedAt: rawAcc.lastCheckedAt || null,
  }
}

function evaluateDouyinAccount(rawDy, data = null) {
  return evaluateSinglePlatformAccount('douyin', rawDy, data)
}

function evaluateBilibiliAccount(rawBili, data = null) {
  return evaluateSinglePlatformAccount('bilibili', rawBili, data)
}

function safeMetricFloat(raw, min, max, digits = 1) {
  if (raw === undefined || raw === null || typeof raw === 'boolean') return null
  if (typeof raw === 'string' && !raw.trim()) return null
  const num = Number(raw)
  if (!Number.isFinite(num)) return null
  const clamped = Math.max(min, Math.min(max, num))
  const factor = 10 ** digits
  return Math.round(clamped * factor) / factor
}

function safeMetricNonNegInt(raw) {
  if (raw === undefined || raw === null || typeof raw === 'boolean') return null
  if (typeof raw === 'string' && !raw.trim()) return null
  const num = Number(raw)
  if (!Number.isFinite(num) || num < 0) return null
  return Math.floor(num)
}

export function normalizeSystemMetrics(rawInput, prevObj = null) {
  if (!rawInput || typeof rawInput !== 'object') return prevObj || null
  // 时间单调性保护：若新到指标明确带有更早的 collectedAt，不覆盖已保存的更新样本
  if (prevObj?.collectedAt && typeof rawInput.collectedAt === 'string' && rawInput.collectedAt.trim()) {
    const incomingMs = Date.parse(rawInput.collectedAt.trim())
    const prevMs = Date.parse(prevObj.collectedAt)
    if (Number.isFinite(incomingMs) && Number.isFinite(prevMs) && incomingMs < prevMs) {
      return prevObj
    }
  }
  const cpuPercent = safeMetricFloat(rawInput.cpuPercent, 0, 100, 1)
  const loadAvg1m = safeMetricFloat(rawInput.loadAvg1m, 0, 999, 2)
  const loadAvg5m = safeMetricFloat(rawInput.loadAvg5m, 0, 999, 2)
  const loadAvg15m = safeMetricFloat(rawInput.loadAvg15m, 0, 999, 2)
  const cpuCores = safeMetricFloat(rawInput.cpuCores, 1, 512, 0)
  const rawMemUsed = safeMetricFloat(rawInput.memUsedGb, 0, 4096, 2)
  const memTotalGb = safeMetricFloat(rawInput.memTotalGb, 0.1, 4096, 2)
  const memUsedGb = (rawMemUsed !== null && memTotalGb !== null) ? Math.min(rawMemUsed, memTotalGb) : rawMemUsed
  const explicitMemPct = safeMetricFloat(rawInput.memPercent, 0, 100, 1)
  const derivedMemPct = (memUsedGb !== null && memTotalGb)
    ? Math.max(0, Math.min(100, Math.round((memUsedGb / memTotalGb) * 1000) / 10))
    : null
  const memPercent = (derivedMemPct !== null && (explicitMemPct === null || Math.abs(explicitMemPct - derivedMemPct) > 2.5))
    ? derivedMemPct
    : explicitMemPct
  const rawDiskFree = safeMetricFloat(rawInput.diskFreeGb, 0, 1000000, 1)
  const diskTotalGb = safeMetricFloat(rawInput.diskTotalGb, 0.1, 1000000, 1)
  const diskFreeGb = (rawDiskFree !== null && diskTotalGb !== null) ? Math.min(rawDiskFree, diskTotalGb) : rawDiskFree
  const explicitDiskPct = safeMetricFloat(rawInput.diskUsedPercent ?? rawInput.diskPercent, 0, 100, 1)
  const derivedDiskPct = (diskFreeGb !== null && diskTotalGb)
    ? Math.max(0, Math.min(100, Math.round(((diskTotalGb - diskFreeGb) / diskTotalGb) * 1000) / 10))
    : null
  const diskUsedPercent = (derivedDiskPct !== null && (explicitDiskPct === null || Math.abs(explicitDiskPct - derivedDiskPct) > 2.5))
    ? derivedDiskPct
    : explicitDiskPct
  const rawNasStatus = typeof rawInput.nasStatus === 'string' ? rawInput.nasStatus.trim().toLowerCase() : ''
  const nasMounted = rawNasStatus === 'optional' || rawInput.nasMounted === null
    ? null
    : typeof rawInput.nasMounted === 'boolean'
      ? rawInput.nasMounted
      : rawInput.nasMounted === 1
        ? true
        : rawInput.nasMounted === 0
          ? false
          : (prevObj?.nasMounted ?? null)
  const nasStatus = ['mounted', 'unmounted', 'timeout', 'access_error', 'optional'].includes(rawNasStatus)
    ? rawNasStatus
    : (nasMounted === true ? 'mounted' : nasMounted === false ? 'unmounted' : (prevObj?.nasStatus || 'unknown'))
  const nasName = sanitizeOpsText(String(rawInput.nasName || prevObj?.nasName || 'SANDISK ELE'), 60) || 'SANDISK ELE'
  const rawNasFree = nasMounted === false ? null : safeMetricFloat(rawInput.nasFreeGb, 0, 1000000, 1)
  const nasTotalGb = nasMounted === false ? null : safeMetricFloat(rawInput.nasTotalGb, 0.1, 1000000, 1)
  const nasFreeGb = (rawNasFree !== null && nasTotalGb !== null) ? Math.min(rawNasFree, nasTotalGb) : rawNasFree
  const parsedUptime = safeMetricNonNegInt(rawInput.uptimeSeconds)
  const uptimeSeconds = parsedUptime !== null ? parsedUptime : (rawInput.uptimeSeconds === undefined ? (prevObj?.uptimeSeconds ?? null) : null)
  const parsedEgoProcs = safeMetricNonNegInt(rawInput.egoProcessCount)
  const egoProcessCount = parsedEgoProcs !== null ? parsedEgoProcs : (rawInput.egoProcessCount === undefined ? (prevObj?.egoProcessCount ?? null) : null)
  const parsedEgoMem = safeMetricNonNegInt(rawInput.egoMemMb)
  const egoMemMb = parsedEgoMem !== null ? parsedEgoMem : (rawInput.egoMemMb === undefined ? (prevObj?.egoMemMb ?? null) : null)
  const batteryPercent = safeMetricFloat(rawInput.batteryPercent, 0, 100, 0)
  const batteryCharging = typeof rawInput.batteryCharging === 'boolean'
    ? rawInput.batteryCharging
    : (rawInput.batteryCharging === undefined ? (prevObj?.batteryCharging ?? null) : null)
  const chargeLimitPercent = safeMetricFloat(rawInput.chargeLimitPercent, 10, 100, 0)
  const screenLocked = typeof rawInput.screenLocked === 'boolean'
    ? rawInput.screenLocked
    : (rawInput.screenLocked === undefined ? (prevObj?.screenLocked ?? null) : null)

  const hasAnyValidMetric = [
    cpuPercent, loadAvg1m, memUsedGb, memTotalGb, memPercent, diskFreeGb, diskTotalGb, nasMounted, uptimeSeconds, egoProcessCount, batteryPercent, screenLocked,
  ].some(v => v !== null)
  if (!hasAnyValidMetric) return prevObj || null

  const collectedAt = safeIsoTime(rawInput.collectedAt, new Date().toISOString())

  return {
    cpuPercent,
    loadAvg1m,
    loadAvg5m,
    loadAvg15m,
    cpuCores,
    memUsedGb,
    memTotalGb,
    memPercent,
    diskFreeGb,
    diskTotalGb,
    diskUsedPercent,
    nasMounted,
    nasStatus,
    nasName,
    nasFreeGb,
    nasTotalGb,
    uptimeSeconds,
    egoProcessCount,
    egoMemMb,
    ...(batteryPercent !== null ? { batteryPercent } : {}),
    ...(batteryCharging !== null ? { batteryCharging } : {}),
    ...(chargeLimitPercent !== null ? { chargeLimitPercent } : {}),
    ...(screenLocked !== null ? { screenLocked } : {}),
    collectedAt,
  }
}

export function evaluateSystemMetrics(rawMetrics) {
  if (!rawMetrics || typeof rawMetrics !== 'object') return null
  const hasEvaluableLoadAvg =
    typeof rawMetrics.loadAvg1m === 'number' &&
    Number.isFinite(rawMetrics.loadAvg1m) &&
    typeof rawMetrics.cpuCores === 'number' &&
    rawMetrics.cpuCores > 0
  const hasHostLoad =
    hasEvaluableLoadAvg ||
    [rawMetrics.cpuPercent, rawMetrics.memPercent, rawMetrics.diskFreeGb]
      .some(v => typeof v === 'number' && Number.isFinite(v))
  const hasNasAlert = rawMetrics.nasStatus === 'timeout' || rawMetrics.nasStatus === 'access_error' || rawMetrics.nasMounted === false
  if (!hasHostLoad && !hasNasAlert) {
    return { ...rawMetrics, level: 'unknown', lamp: 'idle', warnings: [] }
  }

  const warnings = []
  let level = hasHostLoad ? 'normal' : 'unknown'

  if (typeof rawMetrics.cpuPercent === 'number') {
    if (rawMetrics.cpuPercent >= 85) {
      level = 'high'
      warnings.push(`CPU 占用偏高（${Math.round(rawMetrics.cpuPercent)}%）`)
    } else if (rawMetrics.cpuPercent >= 70) {
      if (level === 'normal' || level === 'unknown') level = 'warning'
      warnings.push(`CPU 占用较高（${Math.round(rawMetrics.cpuPercent)}%）`)
    }
  } else if (hasEvaluableLoadAvg) {
    if (rawMetrics.loadAvg1m >= rawMetrics.cpuCores * 1.5) {
      level = 'high'
      warnings.push(`系统负载偏高（1m 均值 ${rawMetrics.loadAvg1m} / ${rawMetrics.cpuCores} 核）`)
    } else if (rawMetrics.loadAvg1m >= rawMetrics.cpuCores) {
      if (level === 'normal' || level === 'unknown') level = 'warning'
      warnings.push(`系统负载较高（1m 均值 ${rawMetrics.loadAvg1m} / ${rawMetrics.cpuCores} 核）`)
    }
  }
  if (typeof rawMetrics.memPercent === 'number') {
    if (rawMetrics.memPercent >= 88) {
      level = 'high'
      warnings.push(`内存占用偏高（${Math.round(rawMetrics.memPercent)}%）`)
    } else if (rawMetrics.memPercent >= 78) {
      if (level === 'normal' || level === 'unknown') level = 'warning'
      warnings.push(`内存占用较高（${Math.round(rawMetrics.memPercent)}%）`)
    }
  }
  if (typeof rawMetrics.diskFreeGb === 'number' && rawMetrics.diskFreeGb < 10) {
    level = 'high'
    warnings.push(`本机磁盘空间不足（仅剩 ${rawMetrics.diskFreeGb} GB）`)
  }
  if (rawMetrics.nasStatus === 'timeout') {
    if (level === 'normal' || level === 'unknown') level = 'warning'
    warnings.push(`外接素材盘 ${rawMetrics.nasName || 'SANDISK ELE'} 访问超时`)
  } else if (rawMetrics.nasStatus === 'access_error') {
    if (level === 'normal' || level === 'unknown') level = 'warning'
    warnings.push(`外接素材盘 ${rawMetrics.nasName || 'SANDISK ELE'} 读取受限`)
  } else if (rawMetrics.nasMounted === false) {
    if (level === 'normal' || level === 'unknown') level = 'warning'
    warnings.push(`外接素材盘 ${rawMetrics.nasName || 'SANDISK ELE'} 未挂载`)
  }

  return {
    ...rawMetrics,
    level,
    lamp: level === 'high' ? 'red' : level === 'warning' ? 'yellow' : level === 'normal' ? 'green' : 'idle',
    warnings,
  }
}

function evaluateWorkerStatus(data, nowMs = Date.now(), config = null) {
  const thresholdMinutes = computeWorkerOfflineThresholdMinutes(config)
  const intervalMinutes = Number(config?.heartbeatIntervalMinutes) || 60
  const jitterMinutes = Number.isFinite(Number(config?.heartbeatJitterMinutes)) ? Number(config.heartbeatJitterMinutes) : 10
  const rawWorker = data?.worker
  const queueView = formatQueueView(data?.queue)
  const xhsAccounts = evaluateXhsAccounts(rawWorker?.xhsAccounts, data)
  const douyinAccount = evaluateSinglePlatformAccount('douyin', rawWorker?.douyinAccount, data)
  const bilibiliAccount = evaluateBilibiliAccount(rawWorker?.bilibiliAccount, data)
  const xAccount = evaluateSinglePlatformAccount('x', rawWorker?.xAccount, data)
  const tiktokAccount = evaluateSinglePlatformAccount('tiktok', rawWorker?.tiktokAccount, data)
  const instagramAccount = evaluateSinglePlatformAccount('instagram', rawWorker?.instagramAccount, data)
  const youtubeAccount = evaluateSinglePlatformAccount('youtube', rawWorker?.youtubeAccount, data)
  const overseasAccounts = { x: xAccount, tiktok: tiktokAccount, instagram: instagramAccount, youtube: youtubeAccount }
  const systemMetrics = evaluateSystemMetrics(rawWorker?.systemMetrics)
  const workerServices = Array.isArray(rawWorker?.services) && rawWorker.services.length > 0
    ? rawWorker.services
    : DEFAULT_PRIMARY_WORKER_SERVICES

  if (!rawWorker || !rawWorker.lastHeartbeatAt) {
    return {
      worker: {
        workerId: 'macmini',
        name: 'Mac mini 抓取节点',
        host: '',
        status: 'never_connected',
        lamp: 'idle',
        healthy: true,
        lastHeartbeatAt: null,
        nextExpectedHeartbeatAt: null,
        nextScheduledRunAt: null,
        minutesSinceHeartbeat: null,
        heartbeatIntervalMinutes: intervalMinutes,
        heartbeatJitterMinutes: jitterMinutes,
        offlineThresholdMinutes: thresholdMinutes,
        currentTaskId: null,
        currentStep: '',
        lastAlert: '',
        systemMetrics: null,
        services: DEFAULT_PRIMARY_WORKER_SERVICES,
        xhsAccounts,
        douyinAccount,
        bilibiliAccount,
        xAccount,
        tiktokAccount,
        instagramAccount,
        youtubeAccount,
      },
      offlineAlert: {
        runId: WORKER_OFFLINE_RUN_ID,
        active: false,
        unresolved: false,
        thresholdMinutes,
      },
      xhsAccounts,
      douyinAccount,
      bilibiliAccount,
      xAccount,
      tiktokAccount,
      instagramAccount,
      youtubeAccount,
      overseasAccounts,
      queue: queueView,
    }
  }

  const hbMs = Date.parse(rawWorker.lastHeartbeatAt)
  const elapsedMs = Number.isFinite(hbMs) ? Math.max(0, nowMs - hbMs) : 0
  const minutesSince = Math.floor(elapsedMs / 60000)
  const isOffline = Number.isFinite(hbMs) && elapsedMs > thresholdMinutes * 60000

  let offlineAlert = {
    runId: WORKER_OFFLINE_RUN_ID,
    active: false,
    unresolved: false,
    thresholdMinutes,
    lastHeartbeatAt: rawWorker.lastHeartbeatAt,
  }

  if (isOffline) {
    const ack = data?.workerOfflineAck
    const isAcked = Boolean(ack && ack.lastHeartbeatAt === rawWorker.lastHeartbeatAt)
    const hoursText = minutesSince >= 60
      ? `${Math.floor(minutesSince / 60)} 小时 ${minutesSince % 60} 分钟`
      : `${minutesSince} 分钟`
    offlineAlert = {
      runId: WORKER_OFFLINE_RUN_ID,
      active: true,
      unresolved: !isAcked,
      thresholdMinutes,
      minutesSinceHeartbeat: minutesSince,
      lastHeartbeatAt: rawWorker.lastHeartbeatAt,
      message: `${rawWorker.name || 'Mac mini'} 已掉线（距上次心跳 ${hoursText}，超过 ${Math.round(thresholdMinutes / 60 * 10) / 10} 小时阈值）`,
      acknowledgedAt: isAcked ? ack.acknowledgedAt : null,
      acknowledgedBy: isAcked ? ack.acknowledgedBy : null,
    }
  }

  const singleAccounts = [douyinAccount, bilibiliAccount, xAccount, tiktokAccount, instagramAccount, youtubeAccount]
  const anySingleError = singleAccounts.some(a => a.level === 'error')
  const anySingleWarning = singleAccounts.some(a => a.level === 'warning')
  const activeTask = queueView.activeTask
  const isBusy = !isOffline && (Boolean(activeTask) || rawWorker.state === 'busy')
  const status = isOffline ? 'offline' : (isBusy ? 'online_busy' : 'online_idle')
  const lamp = isOffline
    ? 'red'
    : isBusy
      ? 'blue'
      : (xhsAccounts.level === 'error' || anySingleError)
        ? 'red'
        : (xhsAccounts.level === 'warning' || anySingleWarning)
          ? 'yellow'
          : 'green'

  return {
    worker: {
      workerId: rawWorker.workerId || 'macmini',
      name: rawWorker.name || 'Mac mini 抓取节点',
      host: rawWorker.host || '',
      status,
      lamp,
      healthy: !isOffline && xhsAccounts.level !== 'error' && !anySingleError,
      lastHeartbeatAt: rawWorker.lastHeartbeatAt,
      nextExpectedHeartbeatAt: rawWorker.nextExpectedHeartbeatAt || null,
      nextScheduledRunAt: rawWorker.nextScheduledRunAt || null,
      minutesSinceHeartbeat: minutesSince,
      heartbeatIntervalMinutes: intervalMinutes,
      heartbeatJitterMinutes: jitterMinutes,
      offlineThresholdMinutes: thresholdMinutes,
      currentTaskId: activeTask?.id || rawWorker.currentTaskId || null,
      currentStep: activeTask?.progress || rawWorker.currentStep || '',
      lastAlert: rawWorker.lastAlert || '',
      systemMetrics,
      services: workerServices,
      xhsAccounts,
      douyinAccount,
      bilibiliAccount,
      xAccount,
      tiktokAccount,
      instagramAccount,
      youtubeAccount,
    },
    offlineAlert,
    xhsAccounts,
    douyinAccount,
    bilibiliAccount,
    xAccount,
    tiktokAccount,
    instagramAccount,
    youtubeAccount,
    overseasAccounts,
    queue: queueView,
  }
}

function doesTaskRequireYoutubeLogin(taskOrRule) {
  if (!taskOrRule || typeof taskOrRule !== 'object') return false
  const rm = String(taskOrRule.ruleMode || taskOrRule.mode || '').trim()
  const kd = String(taskOrRule.kind || '').trim()
  if (kd === 'youtube_favorites') return true
  const plats = Array.isArray(taskOrRule.platforms) ? taskOrRule.platforms : []
  if (!plats.includes('youtube') && (rm === 'favorites' || kd === 'favorite_sync')) return false
  return rm === 'feed' || rm === 'favorites' || kd === 'overseas_feed' || kd === 'youtube_favorites'
}

function doesTaskUseKnownYoutubeIds(task) {
  if (!task || typeof task !== 'object') return false
  const plats = Array.isArray(task.platforms) ? task.platforms : []
  if (plats.includes('youtube') && doesTaskRequireYoutubeLogin(task)) return true
  if (task.kind === 'youtube_favorites') return true
  return Array.isArray(task.knownIds) && task.knownIds.length > 0
}

async function collectKnownYoutubeVideoIds() {
  try {
    const { data } = await readJson(storagePrefix + 'topics.json', () => ({ items: [], excluded: [] }))
    const ids = []
    const seen = new Set()
    const rows = [
      ...(Array.isArray(data?.items) ? data.items : []),
      ...(Array.isArray(data?.excluded) ? data.excluded : []),
    ]
    for (const item of rows) {
      if (!item || typeof item !== 'object') continue
      const key = favoriteKey(item) || canonicalPostKey(item)
      if (typeof key === 'string' && key.startsWith('youtube:')) {
        const yid = key.slice('youtube:'.length).trim()
        if (/^[A-Za-z0-9_-]{11}$/.test(yid) && !seen.has(yid)) {
          seen.add(yid)
          ids.push(yid)
        }
      }
    }
    return ids
  } catch {
    return []
  }
}

function isPlatformBlockedOnWorker(plat, worker, data = null, taskContext = null) {
  if (PUBLIC_COOKIE_FREE_PLATFORMS.has(plat)) return false
  if (plat === 'youtube' && !doesTaskRequireYoutubeLogin(taskContext)) return false
  if (!worker) return false
  if (plat === 'xiaohongshu') {
    const map = worker.xhsAccounts && typeof worker.xhsAccounts === 'object' ? worker.xhsAccounts : {}
    const slotKeys = [...new Set([...DEFAULT_XHS_SLOTS, ...Object.keys(map)])]
    const anyReported = slotKeys.some(k => map[k] && typeof map[k] === 'object')
    if (!anyReported) return false
    const hasUsableSlot = slotKeys.some(k => {
      const entry = map[k]
      if (!entry || typeof entry !== 'object') return true
      return entry.status !== 'blocked' && !entry.pendingVerification
    })
    return !hasUsableSlot
  }
  const meta = SINGLE_ACCOUNT_META[plat]
  if (meta) {
    const rawAcc = worker[meta.workerField]
    if (rawAcc?.pendingVerification) return true
    return evaluateSinglePlatformAccount(plat, rawAcc, data).level === 'error'
  }
  return false
}

function claimFirstQueuedTask(queue, worker, nowIso, data = null) {
  if (queue.paused) return null
  const alreadyRunning = queue.tasks.find(t => t && t.status === 'running')
  if (alreadyRunning) return null
  const activeRecycle = Array.isArray(data?.controlCommands) && data.controlCommands.some(c =>
    c && (c.status === 'pending' || c.status === 'executing') && c.command === 'recycle_browsers'
  )
  if (activeRecycle) return null
  const candidates = orderedQueuedCandidates(queue.tasks)
  let next = null
  let runnablePlats = []
  let skippedBlockedPlats = []
  for (const cand of candidates) {
    const reqPlats = Array.isArray(cand.platforms) ? cand.platforms : []
    const blockedPlats = reqPlats.filter(p => isPlatformBlockedOnWorker(p, worker, data, cand))
    if (reqPlats.length > 0 && blockedPlats.length >= reqPlats.length) {
      const names = blockedPlats.map(platformDisplayName).join(' / ')
      cand.progress = `暂停领单：${names} 当前处于掉线/待核验状态，核验恢复登录后将自动解锁执行`
      continue
    }
    next = cand
    runnablePlats = reqPlats.filter(p => !blockedPlats.includes(p))
    skippedBlockedPlats = blockedPlats
    break
  }
  if (!next) return null
  const nextAttempt = (Number(next.attempt) || 0) + 1
  next.attempt = nextAttempt
  next.attemptId = `${next.id}-att${nextAttempt}-${randomUUID().slice(0, 6)}`
  if (skippedBlockedPlats.length > 0 && runnablePlats.length > 0) {
    next.platforms = runnablePlats
    next.skippedBlockedPlatforms = skippedBlockedPlats
  }
  next.status = 'running'
  next.startedAt = nowIso
  next.updatedAt = nowIso
  const skipHint = skippedBlockedPlats.length > 0
    ? `（已自动剔除风控/待核验平台：${skippedBlockedPlats.map(platformDisplayName).join(' / ')}）`
    : ''
  next.progress = `Mac mini 已领单，正在启动执行…${skipHint}`
  next.progressPercent = 5
  if (worker) {
    worker.state = 'busy'
    worker.currentTaskId = next.id
    worker.currentStep = next.progress
  }
  return { ...next }
}

export async function assertTaskAttemptActive(runId, attemptId = '') {
  if (!runId || typeof runId !== 'string' || !runId.startsWith('qtask-')) return
  const cleanAttempt = cleanIdentifier(attemptId, 120, '')
  const { data } = await readJson(monitorPath, emptyMonitor)
  const task = (data?.queue?.tasks || []).find(t => t && t.id === runId)
  if (!task) {
    fail('该队列任务不存在或已结束清理，已拦截迟到写入', 409, 'TASK_ATTEMPT_INACTIVE')
  }
  if (task.status === 'canceled') {
    fail('该队列任务已取消，已拦截迟到写入', 409, 'TASK_ATTEMPT_INACTIVE')
  }
  if (task.status === 'queued') {
    fail('该任务处于重试待领单状态，已拦截上一轮迟到写入', 409, 'TASK_ATTEMPT_INACTIVE')
  }
  if (task.status !== 'running') {
    fail('该队列任务已结束，已拦截重复或迟到写入', 409, 'TASK_ATTEMPT_INACTIVE')
  }
  if (!cleanAttempt || !task.attemptId || cleanAttempt !== task.attemptId) {
    fail('缺少有效执行尝试编号或该任务已进入新一轮重试尝试，已拦截写入', 409, 'TASK_ATTEMPT_INACTIVE')
  }
}

function recordTerminatedTaskTombstones(queue, removedTasks, nowIso = new Date().toISOString()) {
  if (!Array.isArray(removedTasks) || removedTasks.length === 0) return
  const prev = Array.isArray(queue.terminatedTasks) ? queue.terminatedTasks : []
  const byId = new Map(prev.filter(x => x && x.id).map(x => [x.id, x]))
  for (const t of removedTasks) {
    if (!t || !t.id) continue
    byId.set(t.id, {
      id: t.id,
      status: t.status || 'canceled',
      attemptId: t.attemptId || '',
      terminatedAt: t.finishedAt || nowIso,
    })
  }
  queue.terminatedTasks = [...byId.values()].slice(-200)
}

function trimQueueTasks(queue) {
  const active = queue.tasks.filter(t => t && (t.status === 'running' || t.status === 'queued'))
  const done = queue.tasks
    .filter(t => t && t.status !== 'running' && t.status !== 'queued')
    .sort((a, b) => (b.finishedAt || b.updatedAt || b.createdAt || '').localeCompare(a.finishedAt || a.updatedAt || a.createdAt || ''))
  const maxDone = Math.max(10, MAX_STORED_QUEUE_TASKS - active.length)
  const overflowDone = done.slice(maxDone)
  if (overflowDone.length > 0) {
    recordTerminatedTaskTombstones(queue, overflowDone)
  }
  queue.tasks = [...active, ...done.slice(0, maxDone)]
}

function pruneResolvedAccountResets(data) {
  if (!Array.isArray(data?.pendingAccountResets) || data.pendingAccountResets.length === 0) {
    return []
  }
  data.pendingAccountResets = data.pendingAccountResets.filter(item => {
    if (!item || !item.platform) return false
    if (item.platform === 'xiaohongshu') {
      const sl = item.slot || 'default'
      const entry = data.worker?.xhsAccounts?.[sl]
      return Boolean(entry?.pendingVerification)
    }
    const meta = SINGLE_ACCOUNT_META[item.platform]
    if (!meta) return false
    return Boolean(data.worker?.[meta.workerField]?.pendingVerification)
  })
  return [...data.pendingAccountResets]
}

export async function workerHeartbeat(input = {}, nowMs = Date.now()) {
  const nowIso = new Date(nowMs).toISOString()
  const config = await readWeeklyHotConfig()

  return queueMonitorWrite(async () => {
    const { data, etag } = await readJson(monitorPath, emptyMonitor, true)
    data.runs = Array.isArray(data.runs) ? data.runs : []
    const queue = ensureQueueStruct(data)

    const workerId = cleanIdentifier(input.workerId, 60, 'macmini')
    const name = sanitizeOpsText(input.workerName || input.name || data.worker?.name || 'Mac mini 抓取节点', 60) || 'Mac mini 抓取节点'
    const host = sanitizeOpsText(input.host || data.worker?.host || '', 80)
    const effectiveDutyId = (host.toLowerCase().includes('huangmokebukepo') || host.toLowerCase().includes('huangmourendemakebukepo'))
      ? 'huangremote'
      : workerId
    const desiredToggles = await readDutyDesiredToggles(effectiveDutyId).catch(() => null)
    const isDemotedWhileOtherActive = Boolean(
      desiredToggles?.scraperWorker === false &&
      data.worker?.workerId &&
      data.worker.workerId !== effectiveDutyId
    )
    if (isDemotedWhileOtherActive) {
      if (effectiveDutyId === 'macmini') {
        const prevMac = data.macminiHost || {}
        const snapMetrics = normalizeSystemMetrics(input.systemMetrics, prevMac.systemMetrics)
        const snapServices = normalizeStandbyServices(input.services, prevMac.services)
        data.macminiHost = {
          workerId: 'macmini',
          name: 'Mac mini',
          host: host || prevMac.host || '',
          lastHeartbeatAt: nowIso,
          ...(snapMetrics ? { systemMetrics: snapMetrics } : {}),
          ...(snapServices.length > 0 ? { services: snapServices } : {}),
        }
      }
      data.revision = (data.revision || 0) + 1
      await writeJson(monitorPath, data, etag)
      const view = evaluateWorkerStatus(data, nowMs, config)
      return {
        ok: true,
        serverTime: nowIso,
        queuePaused: queue.paused,
        config: buildWorkerDeliverableConfig(config),
        claimedTask: null,
        ...(desiredToggles ? { desiredToggles } : {}),
        worker: view.worker,
      }
    }
    const isErrorReport = input.state === 'error'
    const rawState = input.state === 'busy' ? 'busy' : isErrorReport ? (data.worker?.state || 'idle') : 'idle'
    const reportedTaskId = cleanIdentifier(input.currentTaskId, 80, '')
    const reportedStep = sanitizeOpsText(input.progress || input.currentStep || '', 200)
    const lastAlert = isErrorReport
      ? sanitizeOpsText(input.alert || input.lastError || '', 300)
      : (input.alert || input.lastError ? sanitizeOpsText(input.alert || input.lastError, 300) : '')
    const prevXhsRaw = data.worker?.xhsAccounts && typeof data.worker.xhsAccounts === 'object' ? data.worker.xhsAccounts : {}
    const prevSingleRecoverInfo = {
      douyin: {
        active: data.worker?.douyinAccount?.status === 'blocked' || Boolean(data.worker?.douyinAccount?.pendingVerification),
        slot: cleanIdentifier(data.worker?.douyinAccount?.slot || 'default', 40, 'default'),
        startIso: safeIsoTime(data.worker?.douyinAccount?.originalBlockedAt || data.worker?.douyinAccount?.blockedAt, ''),
      },
      bilibili: {
        active: data.worker?.bilibiliAccount?.status === 'blocked' || Boolean(data.worker?.bilibiliAccount?.pendingVerification),
        slot: cleanIdentifier(data.worker?.bilibiliAccount?.slot || 'default', 40, 'default'),
        startIso: safeIsoTime(data.worker?.bilibiliAccount?.originalBlockedAt || data.worker?.bilibiliAccount?.blockedAt, ''),
      },
      x: {
        active: data.worker?.xAccount?.status === 'blocked' || Boolean(data.worker?.xAccount?.pendingVerification),
        slot: cleanIdentifier(data.worker?.xAccount?.slot || 'default', 40, 'default'),
        startIso: safeIsoTime(data.worker?.xAccount?.originalBlockedAt || data.worker?.xAccount?.blockedAt, ''),
      },
      tiktok: {
        active: data.worker?.tiktokAccount?.status === 'blocked' || Boolean(data.worker?.tiktokAccount?.pendingVerification),
        slot: cleanIdentifier(data.worker?.tiktokAccount?.slot || 'default', 40, 'default'),
        startIso: safeIsoTime(data.worker?.tiktokAccount?.originalBlockedAt || data.worker?.tiktokAccount?.blockedAt, ''),
      },
      instagram: {
        active: data.worker?.instagramAccount?.status === 'blocked' || Boolean(data.worker?.instagramAccount?.pendingVerification),
        slot: cleanIdentifier(data.worker?.instagramAccount?.slot || 'default', 40, 'default'),
        startIso: safeIsoTime(data.worker?.instagramAccount?.originalBlockedAt || data.worker?.instagramAccount?.blockedAt, ''),
      },
      youtube: {
        active: data.worker?.youtubeAccount?.status === 'blocked' || Boolean(data.worker?.youtubeAccount?.pendingVerification),
        slot: cleanIdentifier(data.worker?.youtubeAccount?.slot || 'default', 40, 'default'),
        startIso: safeIsoTime(data.worker?.youtubeAccount?.originalBlockedAt || data.worker?.youtubeAccount?.blockedAt, ''),
      },
    }
    const xhsAccountsMap = normalizeXhsAccountsMap(input.xhsAccounts, data.worker?.xhsAccounts)
    const douyinAccount = normalizeSinglePlatformAccount(input.douyinAccount, data.worker?.douyinAccount, 'douyin')
    const bilibiliAccount = normalizeSinglePlatformAccount(input.bilibiliAccount, data.worker?.bilibiliAccount, 'bilibili')
    const xAccount = normalizeSinglePlatformAccount(input.xAccount, data.worker?.xAccount, 'x')
    const tiktokAccount = normalizeSinglePlatformAccount(input.tiktokAccount, data.worker?.tiktokAccount, 'tiktok')
    const instagramAccount = normalizeSinglePlatformAccount(input.instagramAccount, data.worker?.instagramAccount, 'instagram')
    const youtubeAccount = normalizeSinglePlatformAccount(input.youtubeAccount, data.worker?.youtubeAccount, 'youtube')
    const systemMetrics = normalizeSystemMetrics(input.systemMetrics, data.worker?.systemMetrics)
    const services = normalizeStandbyServices(input.services, data.worker?.services)

    const defaultNextSec = Math.max(5, (config.heartbeatIntervalMinutes || 60) * 60)
    const nextSecRaw = Number(input.nextHeartbeatInSeconds)
    const nextSec = Number.isFinite(nextSecRaw) && nextSecRaw >= 5 && nextSecRaw <= 86400 ? Math.floor(nextSecRaw) : defaultNextSec
    const explicitNextHbIso = safeIsoTime(input.nextExpectedHeartbeatAt, '')
    const nextExpectedHeartbeatAt = explicitNextHbIso
      || (input.nextHeartbeatInSeconds !== undefined || !data.worker?.nextExpectedHeartbeatAt
        ? new Date(nowMs + nextSec * 1000).toISOString()
        : data.worker.nextExpectedHeartbeatAt)
    const nextScheduledRunAt = input.nextScheduledRunAt === undefined
      ? (data.worker?.nextScheduledRunAt || null)
      : (input.nextScheduledRunAt ? (safeIsoTime(input.nextScheduledRunAt, '') || null) : null)

    data.worker = {
      workerId: effectiveDutyId,
      name,
      host,
      state: rawState,
      lastHeartbeatAt: nowIso,
      nextExpectedHeartbeatAt,
      nextScheduledRunAt,
      currentTaskId: reportedTaskId || (isErrorReport ? data.worker?.currentTaskId || null : null),
      currentStep: reportedStep || (isErrorReport ? data.worker?.currentStep || '' : ''),
      lastAlert,
      ...(systemMetrics ? { systemMetrics } : {}),
      ...(services.length > 0 ? { services } : {}),
      xhsAccounts: xhsAccountsMap,
      ...(douyinAccount ? { douyinAccount } : {}),
      ...(bilibiliAccount ? { bilibiliAccount } : {}),
      ...(xAccount ? { xAccount } : {}),
      ...(tiktokAccount ? { tiktokAccount } : {}),
      ...(instagramAccount ? { instagramAccount } : {}),
      ...(youtubeAccount ? { youtubeAccount } : {}),
    }
    if (effectiveDutyId === 'macmini') {
      data.macminiHost = {
        workerId: 'macmini',
        name: 'Mac mini',
        host,
        lastHeartbeatAt: nowIso,
        ...(systemMetrics ? { systemMetrics } : {}),
        ...(services.length > 0 ? { services } : (Array.isArray(data.macminiHost?.services) ? { services: data.macminiHost.services } : {})),
      }
    }
    // 收到新心跳后自动清除旧的掉线确认状态；按每个具体恢复槽位与故障时间窗口精确消除对应纯登录拦截 run（未恢复槽位的拦截记录保持未处理）
    data.workerOfflineAck = null
    const xhsEval = evaluateXhsAccounts(xhsAccountsMap, data)
    const recoveredXhsSlots = {}
    for (const [slKey, curSlObj] of Object.entries(xhsAccountsMap || {})) {
      const prevSlObj = prevXhsRaw?.[slKey]
      if ((prevSlObj?.status === 'blocked' || prevSlObj?.pendingVerification) && curSlObj?.status === 'ok') {
        recoveredXhsSlots[slKey] = safeIsoTime(prevSlObj?.originalBlockedAt || prevSlObj?.blockedAt, '')
      }
    }
    syncXhsRecoveryWindowsAndAutoResolve(
      data,
      input.xhsAccounts,
      xhsAccountsMap,
      recoveredXhsSlots,
      nowIso,
      '小红书账号恢复自动消红',
    )
    for (const [pKey, accObj] of [
      ['douyin', douyinAccount],
      ['bilibili', bilibiliAccount],
      ['x', xAccount],
      ['tiktok', tiktokAccount],
      ['instagram', instagramAccount],
      ['youtube', youtubeAccount],
    ]) {
      if (prevSingleRecoverInfo[pKey]?.active && accObj?.status === 'ok') {
        const curSlot = cleanIdentifier(accObj.slot || prevSingleRecoverInfo[pKey].slot || 'default', 40, 'default')
        autoResolveCoveredAccountBlockedRuns(data, pKey, nowIso, `${SINGLE_ACCOUNT_META[pKey]?.label || pKey}恢复自动消红`, {
          recoveredSlots: { [curSlot]: prevSingleRecoverInfo[pKey].startIso },
          healthySlots: new Set([curSlot]),
          allPlatformSlotsHealthy: true,
        })
      }
    }
    if (xhsEval.level !== 'error') {
      data.xhsDualBlockedAck = null
    }
    if (evaluateSinglePlatformAccount('douyin', douyinAccount, data).level !== 'error') data.douyinOfflineAck = null
    if (evaluateSinglePlatformAccount('bilibili', bilibiliAccount, data).level !== 'error') data.bilibiliOfflineAck = null
    if (evaluateSinglePlatformAccount('x', xAccount, data).level !== 'error') data.xOfflineAck = null
    if (evaluateSinglePlatformAccount('tiktok', tiktokAccount, data).level !== 'error') data.tiktokOfflineAck = null
    if (evaluateSinglePlatformAccount('instagram', instagramAccount, data).level !== 'error') data.instagramOfflineAck = null
    if (evaluateSinglePlatformAccount('youtube', youtubeAccount, data).level !== 'error') data.youtubeOfflineAck = null

    // 检查是否有遗留 running 任务与 Mac mini 实际空闲状态不一致（error 上报或爬虫收尾子进程心跳时不误杀正在收尾的任务）
    const runningTask = queue.tasks.find(t => t && t.status === 'running')
    if (runningTask && !isErrorReport) {
      if (reportedTaskId === runningTask.id) {
        if (reportedStep) runningTask.progress = reportedStep
        if (Number.isFinite(Number(input.progressPercent))) {
          runningTask.progressPercent = Math.max(0, Math.min(100, Math.floor(Number(input.progressPercent))))
        }
        runningTask.updatedAt = nowIso
        data.worker.state = 'busy'
        data.worker.currentTaskId = runningTask.id
      } else if (rawState === 'idle' && !reportedTaskId && input.claimNext !== false) {
        runningTask.status = 'failed'
        runningTask.finishedAt = nowIso
        runningTask.updatedAt = nowIso
        runningTask.error = 'Mac mini 重启或连接恢复时该任务已中断，可点击重试'
        runningTask.progress = runningTask.error
      }
    }

    // P0-04：领抓取任务前在同一写锁内先结算过期的控制指令（防止已过期的 recycle_browsers 阻断心跳领单）
    ensureControlCommands(data, nowMs)

    let claimedTask = null
    if (!isErrorReport && input.claimNext !== false && rawState === 'idle' && desiredToggles?.scraperWorker !== false) {
      claimedTask = claimFirstQueuedTask(queue, data.worker, nowIso, data)
    }

    const accountResets = pruneResolvedAccountResets(data)

    data.revision = (data.revision || 0) + 1
    await writeJson(monitorPath, data, etag)

    const effectiveConfigCuration = normalizeAiCurationConfig(
      config?.aiCuration,
      DEFAULT_AI_CURATION,
      false,
    )
    const runtimeActiveDeals = await resolveActiveDealsForRuntime(effectiveConfigCuration, nowMs)
    const deliveredClaimedTask = claimedTask
      ? await attachRuntimeCurationToTask(
        claimedTask,
        config,
        nowMs,
        claimedTask.aiCuration ? null : runtimeActiveDeals,
      )
      : null

    const knownYoutubeIds = await collectKnownYoutubeVideoIds()
    if (deliveredClaimedTask && doesTaskUseKnownYoutubeIds(deliveredClaimedTask)) {
      const mergedKnownIds = [...new Set([
        ...(Array.isArray(deliveredClaimedTask.knownIds) ? deliveredClaimedTask.knownIds : []),
        ...knownYoutubeIds,
      ])]
      if (mergedKnownIds.length > 0) {
        deliveredClaimedTask.knownIds = mergedKnownIds
      }
    }
    const view = evaluateWorkerStatus(data, nowMs, config)
    return {
      ok: true,
      serverTime: nowIso,
      queuePaused: queue.paused,
      config: buildWorkerDeliverableConfig(config),
      activeDeals: runtimeActiveDeals,
      ...(knownYoutubeIds.length > 0 ? { knownYoutubeIds } : {}),
      claimedTask: deliveredClaimedTask,
      ...(accountResets.length > 0 ? { accountResets } : {}),
      ...(desiredToggles ? { desiredToggles } : {}),
      worker: view.worker,
    }
  })
}

export async function updateWorkerTask(input = {}, nowMs = Date.now()) {
  if (!input || typeof input !== 'object') fail('请提供有效的任务进度数据')
  const taskId = cleanIdentifier(input.taskId || input.id, 80, '')
  if (!taskId) fail('缺少 taskId')
  const nowIso = new Date(nowMs).toISOString()
  const config = await readWeeklyHotConfig()

  return queueMonitorWrite(async () => {
    const { data, etag } = await readJson(monitorPath, emptyMonitor, true)
    data.runs = Array.isArray(data.runs) ? data.runs : []
    const queue = ensureQueueStruct(data)
    const task = queue.tasks.find(t => t && t.id === taskId)
    if (!task) {
      const tombstone = (Array.isArray(queue.terminatedTasks) ? queue.terminatedTasks : []).find(x => x && x.id === taskId)
      if (tombstone) {
        return {
          ok: true,
          ignoredTerminalUpdate: true,
          canceled: tombstone.status === 'canceled',
          staleAttempt: false,
          notFound: false,
          cleanedTerminal: true,
          task: { id: tombstone.id, status: tombstone.status },
          nextTask: null,
          queuePaused: queue.paused,
        }
      }
      return {
        ok: true,
        ignoredTerminalUpdate: true,
        canceled: false,
        staleAttempt: false,
        notFound: true,
        task: null,
        nextTask: null,
        queuePaused: queue.paused,
      }
    }

    const rawStatus = typeof input.status === 'string' ? input.status.trim().toLowerCase() : task.status
    if (!['running', 'succeeded', 'failed'].includes(rawStatus)) {
      fail('任务状态无效')
    }

    const incomingAttemptId = cleanIdentifier(input.attemptId, 120, '')
    const missingOrMismatchAttempt = Boolean(task.attemptId && (!incomingAttemptId || incomingAttemptId !== task.attemptId))

    // 严格先验任务运行态与本次 attemptId：任何已取消、已结单、重试排队中、缺少或过期 attemptId 的回报均立即无副作用拒绝（绝不修改心跳、平台状态、确认缓存，也不派发下一单）
    if (task.status !== 'running' || missingOrMismatchAttempt) {
      return {
        ok: true,
        ignoredTerminalUpdate: true,
        canceled: task.status === 'canceled' || task.status === 'queued',
        staleAttempt: missingOrMismatchAttempt,
        task,
        nextTask: null,
        queuePaused: queue.paused,
      }
    }

    // 确认属于当前有效活跃尝试后，再刷新节点活跃心跳时间与附带的健康指标
    if (data.worker) {
      data.worker.lastHeartbeatAt = nowIso
      data.workerOfflineAck = null
      if (input.xhsAccounts) {
        data.worker.xhsAccounts = normalizeXhsAccountsMap(input.xhsAccounts, data.worker.xhsAccounts)
        if (evaluateXhsAccounts(data.worker.xhsAccounts, data).level !== 'error') {
          data.xhsDualBlockedAck = null
        }
      }
      if (input.douyinAccount) {
        data.worker.douyinAccount = normalizeSinglePlatformAccount(input.douyinAccount, data.worker.douyinAccount, 'douyin')
        if (evaluateDouyinAccount(data.worker.douyinAccount, data).level !== 'error') {
          data.douyinOfflineAck = null
        }
      }
      if (input.bilibiliAccount) {
        data.worker.bilibiliAccount = normalizeSinglePlatformAccount(input.bilibiliAccount, data.worker.bilibiliAccount, 'bilibili')
      }
      if (input.systemMetrics) {
        data.worker.systemMetrics = normalizeSystemMetrics(input.systemMetrics, data.worker.systemMetrics)
      }
      if (typeof input.screenLocked === 'boolean') {
        data.worker.systemMetrics = {
          ...(data.worker.systemMetrics && typeof data.worker.systemMetrics === 'object' ? data.worker.systemMetrics : {}),
          screenLocked: input.screenLocked,
        }
      }
      if ((!data.worker.workerId || data.worker.workerId === 'macmini') && data.macminiHost && data.worker.systemMetrics) {
        data.macminiHost.systemMetrics = data.worker.systemMetrics
      }
      if (Array.isArray(input.services)) {
        const nextSvcs = normalizeStandbyServices(input.services, data.worker.services)
        if (nextSvcs.length > 0) data.worker.services = nextSvcs
      }
      for (const [pKey, meta] of Object.entries(SINGLE_ACCOUNT_META)) {
        if (pKey === 'douyin') continue
        if (input[meta.workerField]) {
          data.worker[meta.workerField] = normalizeSinglePlatformAccount(input[meta.workerField], data.worker[meta.workerField], pKey)
          if (evaluateSinglePlatformAccount(pKey, data.worker[meta.workerField], data).level !== 'error') {
            data[meta.ackField] = null
          }
        }
      }
      pruneResolvedAccountResets(data)
    }

    const progress = sanitizeOpsText(input.progress || '', 220)
    const resultSummary = sanitizeOpsText(input.resultSummary || '', 260)
    const errorText = sanitizeOpsText(input.error || '', 300)
    const linkedRunId = cleanIdentifier(input.linkedRunId || input.runId, 120, '')

    // 判断是否为「纯单小红书小号遇验证但已成功切另一健康小号兜底」（必须确有一号 blocked + 另一号 ok，且文本明确指向风控/验证切号，严禁入库失败/执行异常/超时误转为成功）
    const xhsEvalNow = evaluateXhsAccounts(data.worker?.xhsAccounts, data)
    const linkedRunObj = linkedRunId ? data.runs.find(r => r && r.runId === linkedRunId) : null
    const linkedRunHasNonAuthFail = Boolean(
      linkedRunObj && (
        linkedRunObj.status === 'failed' ||
        /入库失败|执行异常|写入失败|超时|timeout/i.test(String(linkedRunObj.errorSummary || linkedRunObj.error || ''))
      )
    )
    const otherPlatformMentioned = /\[(?:douyin|bilibili|x|tiktok|instagram|youtube)(?::[^\]]+)?\]|(?:抖音|B站|TikTok|Instagram|YouTube|X\s*账号)/i.test(errorText)
    const isRealExecFailure = /超时|timeout|异常退出|执行异常|入库失败|写入失败|守护进程调用异常|进程响应异常|连接.*失败|网络异常|HTTP\s*[45]\d\d|数据库|磁盘/i.test(errorText)
    const isXhsAuthRiskText = /验证|风控|登录|滑块|安全|blocked|验证码/i.test(errorText)
    const isSingleXhsFailover =
      rawStatus === 'failed' &&
      xhsEvalNow.level === 'warning' &&
      !xhsEvalNow.autoRecoveredOnly &&
      xhsEvalNow.blockedCount > 0 &&
      xhsEvalNow.okCount > 0 &&
      /\[xiaohongshu:[^\]]+\]/.test(errorText) &&
      isXhsAuthRiskText &&
      !otherPlatformMentioned &&
      !isRealExecFailure &&
      !linkedRunHasNonAuthFail &&
      !errorText.includes('均处于需验证')

    const effectiveStatus = isSingleXhsFailover ? 'succeeded' : rawStatus

    task.status = effectiveStatus
    task.updatedAt = nowIso
    if (!task.startedAt) task.startedAt = nowIso
    if (progress) task.progress = progress
    if (Number.isFinite(Number(input.progressPercent))) {
      task.progressPercent = Math.max(0, Math.min(100, Math.floor(Number(input.progressPercent))))
    }
    if (linkedRunId || task.id) {
      const targetRun = data.runs.find(r => r && (r.runId === task.id || (linkedRunId && r.runId === linkedRunId)))
      if (targetRun) {
        if (task.ruleId && !targetRun.ruleId) targetRun.ruleId = task.ruleId
        if (task.ruleName && !targetRun.ruleName) targetRun.ruleName = task.ruleName
        if (task.ruleMode && !targetRun.ruleMode) targetRun.ruleMode = task.ruleMode
      }
    }
    if (linkedRunId) task.linkedRunId = linkedRunId
    if (resultSummary) task.resultSummary = resultSummary

    let nextTask = null
    if (effectiveStatus === 'running') {
      if (data.worker) {
        data.worker.state = 'busy'
        data.worker.currentTaskId = task.id
        data.worker.currentStep = task.progress || '正在执行任务…'
      }
    } else {
      task.finishedAt = nowIso
      if (effectiveStatus === 'succeeded') {
        task.progressPercent = 100
        task.error = ''
        if (isSingleXhsFailover) {
          const note = `已完成（小红书 ${xhsEvalNow.summary}，已自动切健康小号完成抓取）`
          task.resultSummary = note
          task.progress = note
        } else if (!progress && resultSummary) {
          task.progress = resultSummary
        } else if (!progress) {
          task.progress = '执行完成'
        }
      } else if (effectiveStatus === 'failed') {
        task.error = errorText || '任务执行失败'
        if (!progress) task.progress = task.error
        const anyPlatformAccountBlocked =
          (xhsEvalNow.level === 'error' && /xiaohongshu/.test(task.error)) ||
          Object.entries(SINGLE_ACCOUNT_META).some(([pKey, meta]) =>
            evaluateSinglePlatformAccount(pKey, data.worker?.[meta.workerField], data).level === 'error' &&
            new RegExp(`\\[${pKey}(?::|\\])`, 'i').test(task.error)
          )
        const alreadyRecordedForTask = data.runs.some(r =>
          r && (r.runId === task.id || (linkedRunId && r.runId === linkedRunId))
        )
        if (!alreadyRecordedForTask && input.reportRunError !== false && !anyPlatformAccountBlocked) {
          const errRun = buildRunRecord({
            runId: task.id,
            triggerSource: task.triggerSource || 'manual',
            startedAt: task.startedAt,
            finishedAt: nowIso,
            platforms: task.platforms || [],
            status: input.errorKind === 'blocked' || /验证|登录/.test(task.error) ? 'blocked' : 'failed',
            error: `${task.title}：${task.error}`,
          })
          data.runs.unshift(errRun)
          if (data.runs.length > MAX_STORED_RUNS) data.runs.length = MAX_STORED_RUNS
        }
      }
      if (data.worker && data.worker.currentTaskId === task.id) {
        data.worker.currentTaskId = null
        data.worker.state = 'idle'
        data.worker.currentStep = ''
      }
      // 串行续领：当前任务跑完后如队列还有等待任务且当前主节点未被切换待命，直接接着领下一条
      if (input.claimNext === true) {
        const curDutyId = data.worker?.workerId || 'macmini'
        const curToggles = await readDutyDesiredToggles(curDutyId).catch(() => null)
        if (curToggles?.scraperWorker !== false) {
          nextTask = claimFirstQueuedTask(queue, data.worker, nowIso, data)
        }
      }
    }

    trimQueueTasks(queue)
    data.revision = (data.revision || 0) + 1
    await writeJson(monitorPath, data, etag)

    const deliveredNextTask = nextTask
      ? await attachRuntimeCurationToTask(nextTask, config, nowMs)
      : null
    if (deliveredNextTask && doesTaskUseKnownYoutubeIds(deliveredNextTask)) {
      const latestKnownYtIds = await collectKnownYoutubeVideoIds()
      const mergedNextKnown = [...new Set([
        ...(Array.isArray(deliveredNextTask.knownIds) ? deliveredNextTask.knownIds : []),
        ...latestKnownYtIds,
      ])]
      if (mergedNextKnown.length > 0) {
        deliveredNextTask.knownIds = mergedNextKnown
      }
    }

    return {
      ok: true,
      task,
      nextTask: deliveredNextTask,
      queuePaused: queue.paused,
    }
  })
}

export async function enqueueWorkerTask(input = {}, actor, nowMs = Date.now()) {
  if (!actor?.id) fail('请先登录账号', 401)
  const config = await readWeeklyHotConfig()
  const nowIso = new Date(nowMs).toISOString()

  const requestedRuleId = cleanIdentifier(input.ruleId, 64, '')
  const matchedRule = requestedRuleId
    ? (Array.isArray(config.rules) ? config.rules.find(r => r && r.id === requestedRuleId) : null)
    : null
  if (requestedRuleId && !matchedRule) {
    fail('找不到指定的抓取规则，请刷新后重试')
  }

  // 单独派发 YouTube 且未显式指定模式或搜索词时，若全局仅配置了 YouTube 频道定点规则且无检索规则，自动复用该频道定点目标
  const hasExplicitInputRuleMode = VALID_RULE_MODES.has(input.ruleMode)
  const hasExplicitInputPlats = Array.isArray(input.platforms) && input.platforms.length > 0
  const isSingleYoutubeQuickDispatch = (
    !matchedRule &&
    !hasExplicitInputRuleMode &&
    hasExplicitInputPlats &&
    input.platforms.length === 1 &&
    normalizePlatformKey(input.platforms[0]) === 'youtube' &&
    !(input.keywords !== undefined && (Array.isArray(input.keywords) ? input.keywords.length > 0 : String(input.keywords).trim()))
  )
  const configuredRulesList = Array.isArray(config.rules) ? config.rules.filter(Boolean) : []
  const ytSearchRule = isSingleYoutubeQuickDispatch
    ? (configuredRulesList.find(r => r.enabled && r.mode === 'search' && (r.platforms || []).includes('youtube') && (r.keywords || []).length > 0)
      || configuredRulesList.find(r => r.mode === 'search' && (r.platforms || []).includes('youtube') && (r.keywords || []).length > 0))
    : null
  const ytTargetRule = (isSingleYoutubeQuickDispatch && !ytSearchRule && (!Array.isArray(config.keywords) || config.keywords.length === 0))
    ? (configuredRulesList.find(r => r.enabled && r.mode === 'target' && (r.targets || []).some(t => t && t.platform === 'youtube'))
      || configuredRulesList.find(r => r.mode === 'target' && (r.targets || []).some(t => t && t.platform === 'youtube')))
    : null

  const rawRuleMode = matchedRule
    ? matchedRule.mode
    : ytTargetRule
      ? 'target'
      : (hasExplicitInputRuleMode ? input.ruleMode : (input.kind === 'topic_summary' ? 'summary' : ''))
  const ruleMode = rawRuleMode
  const ruleId = matchedRule ? matchedRule.id : (ytTargetRule ? ytTargetRule.id : '')
  const ruleName = matchedRule ? matchedRule.name : (ytTargetRule ? ytTargetRule.name : sanitizeOpsText(input.ruleName || '', 80))

  const isLegacyYoutubeFavRequest = input.kind === 'youtube_favorites' || (
    matchedRule?.mode === 'favorites' &&
    Array.isArray(matchedRule.platforms) &&
    matchedRule.platforms.length > 0 &&
    matchedRule.platforms.every(p => p === 'youtube')
  )
  const defaultKind = ruleMode === 'feed'
    ? 'overseas_feed'
    : ruleMode === 'favorites'
      ? (isLegacyYoutubeFavRequest ? 'youtube_favorites' : 'favorite_sync')
      : ruleMode === 'target'
        ? 'target_watch'
        : ruleMode === 'summary'
          ? 'topic_summary'
          : 'weekly_hot'
  const kind = ytTargetRule
    ? 'target_watch'
    : ruleMode === 'summary'
      ? 'topic_summary'
      : cleanIdentifier(input.kind, 40, defaultKind)
  const isSummaryTask = ruleMode === 'summary' || kind === 'topic_summary'
  const summaryConfig = isSummaryTask
    ? normalizeSummaryRuleConfig(input.summaryConfig, matchedRule?.summaryConfig || DEFAULT_SUMMARY_CONFIG, Boolean(input.summaryConfig))
    : null
  const allowedOrder = ALL_ALLOWED_PLATFORMS

  const targets = (!isSummaryTask && (ruleMode === 'target' || kind === 'target_watch'))
    ? (matchedRule
      ? matchedRule.targets
      : ytTargetRule
        ? (ytTargetRule.targets || []).filter(t => t && t.platform === 'youtube')
        : parseRuleTargetsList(input.targets, true))
    : []
  if ((ruleMode === 'target' || kind === 'target_watch') && targets.length === 0) {
    fail('请至少添加一个要抓取的特定博主或网站地址')
  }

  const defaultPlats = isSummaryTask
    ? []
    : matchedRule
      ? matchedRule.platforms
      : kind === 'youtube_favorites'
        ? ['youtube']
        : (kind === 'favorite_sync' || ruleMode === 'favorites')
          ? ['xiaohongshu', 'douyin']
          : (kind === 'overseas_feed' || ruleMode === 'feed')
            ? ['x', 'tiktok', 'instagram']
            : ruleMode === 'trending'
              ? ['github', 'hellogithub']
              : (ruleMode === 'target' || kind === 'target_watch')
                ? [...new Set(targets.map(t => t.platform).filter(p => allowedOrder.includes(p)))]
                : config.platforms
  const rawPlats = isSummaryTask ? [] : (hasExplicitInputPlats ? input.platforms : defaultPlats)
  const modeAllowedPlats = isSummaryTask
    ? []
    : ruleMode === 'feed'
      ? FEED_ALLOWED_PLATFORMS
      : (ruleMode === 'favorites' || kind === 'youtube_favorites' || kind === 'favorite_sync')
        ? ((kind === 'youtube_favorites' || matchedRule?.platforms?.includes('youtube')) ? LEGACY_COMPAT_FAVORITES_PLATFORMS : FAVORITES_ALLOWED_PLATFORMS)
        : ruleMode === 'trending'
          ? TRENDING_ALLOWED_PLATFORMS
          : ruleMode === 'search'
            ? [...SEARCH_ALLOWED_PLATFORMS, ...TRENDING_ALLOWED_PLATFORMS]
            : allowedOrder
  const platSet = new Set(rawPlats.map(normalizePlatformKey).filter(p => modeAllowedPlats.includes(p)))
  const platforms = allowedOrder.filter(p => platSet.has(p))
  if (!isSummaryTask && (kind === 'weekly_hot' || kind === 'overseas_feed' || kind === 'youtube_favorites' || kind === 'favorite_sync') && ruleMode !== 'target' && platforms.length === 0) {
    fail('请至少选择一个要执行的平台')
  }

  const hasGeneralKeywordPlat = platforms.some(p => GENERAL_KEYWORD_SEARCH_PLATFORMS.has(p))
  const hasExplicitKeywords = input.keywords !== undefined && (Array.isArray(input.keywords) ? input.keywords.length > 0 : String(input.keywords).trim())
  let baseKeywords = matchedRule ? matchedRule.keywords : (ytSearchRule ? ytSearchRule.keywords : config.keywords)
  if (
    (!Array.isArray(baseKeywords) || baseKeywords.length === 0) &&
    platforms.length > 0 &&
    platforms.every(p => p === 'youtube') &&
    !matchedRule
  ) {
    const xKws = Array.isArray(config.overseas?.xSearchKeywords) ? config.overseas.xSearchKeywords : []
    baseKeywords = xKws.length > 0 ? xKws : ['AI video tutorial', 'Vibe Coding', 'AI workflow']
  }
  const keywords = isSummaryTask || ruleMode === 'feed' || ruleMode === 'favorites' || kind === 'youtube_favorites' || kind === 'favorite_sync' || ruleMode === 'target' || ruleMode === 'trending'
    ? (ruleMode === 'trending' && hasExplicitKeywords ? parseKeywordsList(input.keywords) : [])
    : (hasExplicitKeywords ? parseKeywordsList(input.keywords) : (hasGeneralKeywordPlat ? baseKeywords : []))
  if (!isSummaryTask && kind === 'weekly_hot' && ruleMode !== 'feed' && ruleMode !== 'favorites' && ruleMode !== 'target' && ruleMode !== 'trending' && hasGeneralKeywordPlat && keywords.length === 0) {
    fail('包含检索平台时，请至少配置一个搜索关键词')
  }

  // 对入队的 thresholds / overseas 覆盖项执行与保存规则一致的归一化校验
  const sourceThresh = matchedRule ? matchedRule.thresholds : (ytSearchRule ? ytSearchRule.thresholds : (ytTargetRule ? ytTargetRule.thresholds : config.thresholds))
  const sourceOverseas = matchedRule ? matchedRule.overseas : config.overseas
  const taskOverseasBase = { ...sourceOverseas }
  if (ruleMode === 'feed' || ruleMode === 'trending') {
    taskOverseasBase.xSearchKeywords = []
  } else if (hasExplicitKeywords && platforms.includes('x') && (!input.overseas || input.overseas.xSearchKeywords === undefined)) {
    taskOverseasBase.xSearchKeywords = keywords
  }
  const normalizedTaskCfg = normalizeWeeklyHotConfig({
    enabled: false,
    platforms,
    keywords,
    thresholds: {
      ...sourceThresh,
      ...(input.thresholds && typeof input.thresholds === 'object' ? input.thresholds : {}),
    },
    overseas: {
      ...taskOverseasBase,
      ...(input.overseas && typeof input.overseas === 'object' ? input.overseas : {}),
    },
  }, { ...config, thresholds: sourceThresh, overseas: taskOverseasBase }, false)

  if (
    kind === 'weekly_hot' &&
    ruleMode === 'search' &&
    !hasGeneralKeywordPlat &&
    platforms.includes('x') &&
    keywords.length === 0 &&
    (normalizedTaskCfg.overseas?.xSearchKeywords || []).length === 0
  ) {
    fail('仅勾选 X 关键词检索时，请至少填写一个搜索关键词')
  }

  const allFeedOverseasOnly = platforms.length > 0 && platforms.every(p => ['x', 'tiktok', 'instagram'].includes(p))
  const allTrendingOnly = platforms.length > 0 && platforms.every(p => TRENDING_ALLOWED_PLATFORMS.includes(p))
  const platText = platforms.map(platformDisplayName).join(' / ')
  const summaryScopeText = summaryConfig
    ? (summaryConfig.scope === 'recent_14d' ? '近 14 天参考' : summaryConfig.scope === 'recent_7d' ? '近 7 天参考' : '本周参考')
    : ''
  let defaultTitle = 'Mac mini 调度任务'
  if (isSummaryTask) {
    defaultTitle = `${matchedRule?.name || '本周选题分析总结'}（${summaryScopeText} · ${summaryConfig.proposalCount} 个提案）`
  } else if (matchedRule) {
    defaultTitle = `${matchedRule.name}${platText ? `（${platText}）` : (targets.length ? `（${targets.length} 个目标）` : '')}`
  } else if (ruleMode === 'target' || kind === 'target_watch') {
    defaultTitle = `定点抓取（${targets.length} 个博主/网站目标）`
  } else if (ruleMode === 'favorites' || kind === 'youtube_favorites' || kind === 'favorite_sync') {
    defaultTitle = kind === 'youtube_favorites' ? 'YouTube 点赞与稍后观看同步' : `收藏同步（${platText}）`
  } else if (ruleMode === 'trending' || allTrendingOnly) {
    defaultTitle = `开源榜单抓取（${platText}）`
  } else if (kind === 'overseas_feed' || ruleMode === 'feed' || (allFeedOverseasOnly && !ruleMode)) {
    defaultTitle = `低频个性化刷流与收藏（${platText}）`
  } else if (kind === 'weekly_hot') {
    defaultTitle = `高赞抓取（${platText}${hasGeneralKeywordPlat ? ` · ${keywords.length} 个词` : ''}）`
  }
  const title = sanitizeOpsText(input.title || '', 120) || defaultTitle

  return queueMonitorWrite(async () => {
    const { data, etag } = await readJson(monitorPath, emptyMonitor, true)
    const queue = ensureQueueStruct(data)

    const maxPriority = queue.tasks
      .filter(t => t && t.status === 'queued')
      .reduce((max, t) => Math.max(max, Number(t.priority) || 0), 0)
    const priority = input.prioritize ? maxPriority + 1 : 0

    const knownYtIds = (
      platforms.includes('youtube') &&
      (ruleMode === 'feed' || ruleMode === 'favorites' || kind === 'overseas_feed' || kind === 'youtube_favorites')
    )
      ? await collectKnownYoutubeVideoIds()
      : []

    const isFavTask = ruleMode === 'favorites' || kind === 'favorite_sync' || kind === 'youtube_favorites'
    const rawFavWindow = typeof input.overseas?.publishWindow === 'string'
      ? input.overseas.publishWindow.trim()
      : (typeof sourceOverseas?.publishWindow === 'string' ? sourceOverseas.publishWindow.trim() : '3m')
    const favPublishWindow = VALID_FAVORITE_PUBLISH_WINDOWS.has(rawFavWindow) ? rawFavWindow : '3m'
    const favSinceDate = isFavTask ? resolveFavoriteSinceDate(formatShanghaiDateYmd(nowMs), { publishWindow: favPublishWindow }) : ''

    const task = {
      id: 'qtask-' + randomUUID().slice(0, 8),
      kind,
      ...(ruleId ? { ruleId } : {}),
      ...(ruleName ? { ruleName } : {}),
      ...(ruleMode ? { ruleMode } : {}),
      title,
      triggerSource: input.triggerSource === 'schedule' ? 'schedule' : 'manual',
      platforms,
      keywords,
      ...(targets.length > 0 ? { targets } : {}),
      ...(knownYtIds.length > 0 ? { knownIds: knownYtIds } : {}),
      ...(summaryConfig ? { summaryConfig } : {}),
      ...(typeof input.weekStart === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.weekStart.trim())
        ? { weekStart: input.weekStart.trim() }
        : {}),
      thresholds: normalizedTaskCfg.thresholds,
      overseas: {
        ...normalizedTaskCfg.overseas,
        ...(input.overseas?.skipThemeFilter !== undefined || sourceOverseas?.skipThemeFilter !== undefined
          ? { skipThemeFilter: parseStrictBoolean(input.overseas?.skipThemeFilter, sourceOverseas?.skipThemeFilter ?? false, false, '') }
          : {}),
        ...(isFavTask
          ? {
              publishWindow: favPublishWindow,
              sinceDate: favSinceDate,
              noDateLimit: favPublishWindow === 'all',
              clearCache: parseStrictBoolean(input.overseas?.clearCache, sourceOverseas?.clearCache ?? false, false, ''),
            }
          : {}),
      },
      aiCuration: normalizeAiCurationConfig(input.aiCuration, config?.aiCuration || DEFAULT_AI_CURATION, false),
      priority,
      status: 'queued',
      progress: queue.paused ? '已入队（当前队列已暂停接单）' : '排队等待 Mac mini 领单',
      progressPercent: 0,
      linkedRunId: '',
      resultSummary: '',
      error: '',
      createdAt: nowIso,
      startedAt: null,
      finishedAt: null,
      updatedAt: nowIso,
      createdBy: { id: actor.id, name: actor.name },
    }

    queue.tasks.push(task)
    trimQueueTasks(queue)
    data.revision = (data.revision || 0) + 1
    await writeJson(monitorPath, data, etag)

    const monitor = await formatMonitorView(data, { nowMs, config, actorId: actor.id, actor })
    const queuedView = monitor.queue.tasks.find(t => t.id === task.id) || task
    if (!queue.paused) {
      queueMicrotask(() => wakeCommandWaiters())
    }
    return {
      ok: true,
      task: queuedView,
      monitor,
    }
  })
}

export async function manageWorkerQueue(input = {}, actor, nowMs = Date.now()) {
  if (!actor?.id) fail('请先登录账号', 401)
  const op = typeof input.operation === 'string' ? input.operation.trim() : ''
  if (!['pause', 'resume', 'prioritize', 'cancel', 'retry', 'clearFinished', 'resetXhsSlot', 'resetDouyinAccount', 'resetPlatformAccount', 'ackRecoveredAccount'].includes(op)) {
    fail('不支持的队列管理操作')
  }
  if (['resetXhsSlot', 'resetDouyinAccount', 'resetPlatformAccount', 'ackRecoveredAccount'].includes(op)) {
    assertOpsControlAccess(actor)
  }
  const taskId = cleanIdentifier(input.taskId || input.id, 80, '')
  const nowIso = new Date(nowMs).toISOString()
  const config = await readWeeklyHotConfig()

  let shouldWakeWaiters = false
  const result = await queueMonitorWrite(async () => {
    const { data, etag } = await readJson(monitorPath, emptyMonitor, true)
    const queue = ensureQueueStruct(data)

    if (op === 'pause') {
      queue.paused = true
    } else if (op === 'resume') {
      queue.paused = false
      if (queue.tasks.some(t => t && t.status === 'queued')) shouldWakeWaiters = true
    } else if (op === 'clearFinished') {
      const removed = queue.tasks.filter(t => t && t.status !== 'running' && t.status !== 'queued')
      recordTerminatedTaskTombstones(queue, removed, nowIso)
      queue.tasks = queue.tasks.filter(t => t && (t.status === 'running' || t.status === 'queued'))
    } else if (op === 'resetDouyinAccount' || op === 'resetPlatformAccount') {
      const targetPlat = op === 'resetDouyinAccount' ? 'douyin' : normalizePlatformKey(input.platform)
      const meta = SINGLE_ACCOUNT_META[targetPlat]
      if (!meta) fail('不支持重置该平台账号状态')
      const prevAcc = data.worker?.[meta.workerField] || null
      // P1-8：迟到的单平台重置请求命中当前已恢复正常（ok）的槽位时，不将其打回待核验
      if (prevAcc?.status === 'ok') {
        // 已恢复健康，跳过重置
      } else {
        const targetSlot = cleanIdentifier(input.slot || prevAcc?.slot || 'default', 40, 'default')
        const resetReqId = 'rst-' + randomUUID().slice(0, 8)
        if (data.worker) {
          const baseAcc = prevAcc || { slot: targetSlot }
          const slotNames = extractSlotNicknamesMap(baseAcc)
          const targetSlotNick = slotNames[targetSlot] || ''
          const preservedOrigBlockedAt = baseAcc.originalBlockedAt || baseAcc.blockedAt || null
          const preservedOrigVerifyFailedAt = maxIsoTime(
            baseAcc.originalVerifyFailedAt,
            baseAcc.verifyFailedAt,
            baseAcc.statusUpdatedAt,
          ) || null
          // 先置为 idle + pendingVerification（待节点核验前按禁用保护处理，仅本轮匹配核验成功后自动解锁）
          const resetRec = {
            ...baseAcc,
            status: 'idle',
            pendingVerification: true,
            slot: targetSlot,
            resetRequestedAt: nowIso,
            resetRequestId: resetReqId,
            ...(preservedOrigBlockedAt ? { originalBlockedAt: preservedOrigBlockedAt } : {}),
            ...(preservedOrigVerifyFailedAt ? { originalVerifyFailedAt: preservedOrigVerifyFailedAt } : {}),
            lastCheckedAt: nowIso,
          }
          delete resetRec.accountName
          delete resetRec.accountNameSlot
          delete resetRec.accountNamesBySlot
          if (Object.keys(slotNames).length > 0) resetRec.accountNamesBySlot = slotNames
          if (targetSlotNick) {
            resetRec.accountName = targetSlotNick
            resetRec.accountNameSlot = targetSlot
          }
          delete resetRec.blockedAt
          delete resetRec.statusUpdatedAt
          delete resetRec.verifyFailedAt
          delete resetRec.reason
          data.worker[meta.workerField] = resetRec
          data[meta.ackField] = null
        }
        if (!Array.isArray(data.pendingAccountResets)) data.pendingAccountResets = []
        data.pendingAccountResets = [
          ...data.pendingAccountResets.filter(r => !(r.platform === targetPlat && r.slot === targetSlot)),
          { platform: targetPlat, slot: targetSlot, requestedAt: nowIso, requestId: resetReqId },
        ].slice(-16)
        shouldWakeWaiters = true
      }
    } else if (op === 'ackRecoveredAccount') {
      const targetPlat = normalizePlatformKey(input.platform) || 'xiaohongshu'
      if (targetPlat === 'xiaohongshu') {
        const targetSlot = cleanIdentifier(input.slot, 40, 'all')
        const slotsToAck = targetSlot === 'all' ? ['default', 'xhs-backup'] : [targetSlot]
        if (data.worker && data.worker.xhsAccounts && typeof data.worker.xhsAccounts === 'object') {
          for (const sl of slotsToAck) {
            const curObj = data.worker.xhsAccounts[sl]
            if (!curObj || typeof curObj !== 'object') continue
            if (curObj.status !== 'ok' || curObj.autoRecovered !== true) continue
            const ackedEventAt = maxIsoTime(curObj.recoveredAt, curObj.lastAutoRecoveredAt, curObj.verifiedAt, curObj.lastVerifiedOkAt, curObj.recoveredAckedAt)
            const preservedLastAutoRec = maxIsoTime(curObj.lastAutoRecoveredAt, curObj.recoveredAt)
            const preservedLastRecFrom = safeIsoTime(curObj.recoveredFromBlockedAt || curObj.lastRecoveredFromBlockedAt, '')
            const evKey = makeRecoveryEventKey(curObj.recoveredFromBlockedAt, curObj.recoveredAt)
            const prevKeys = Array.isArray(curObj.ackedRecoveryKeys) ? curObj.ackedRecoveryKeys.filter(k => typeof k === 'string' && k) : []
            const nextKeys = evKey && !prevKeys.includes(evKey) ? [...prevKeys, evKey].slice(-16) : prevKeys.slice(-16)
            data.worker.xhsAccounts[sl] = {
              ...curObj,
              ...(ackedEventAt ? { recoveredAckedAt: ackedEventAt } : {}),
              recoveredAckedWallAt: nowIso,
              ...(preservedLastAutoRec ? { lastAutoRecoveredAt: preservedLastAutoRec } : {}),
              ...(preservedLastRecFrom ? { lastRecoveredFromBlockedAt: preservedLastRecFrom } : {}),
              ...(nextKeys.length ? { ackedRecoveryKeys: nextKeys } : {}),
            }
            delete data.worker.xhsAccounts[sl].autoRecovered
            delete data.worker.xhsAccounts[sl].recoveredAt
            delete data.worker.xhsAccounts[sl].recoveredFromBlockedAt
            delete data.worker.xhsAccounts[sl].recoveredKeyword
          }
        }
      } else {
        const meta = SINGLE_ACCOUNT_META[targetPlat]
        if (!meta) fail('不支持确认该平台自动恢复状态')
        const curObj = data.worker?.[meta.workerField]
        const reqSlot = input.slot !== undefined && input.slot !== '' ? cleanIdentifier(input.slot, 40, '') : ''
        const curSlot = cleanIdentifier(curObj?.slot || 'default', 40, 'default')
        if (
          curObj &&
          typeof curObj === 'object' &&
          curObj.status === 'ok' &&
          curObj.autoRecovered === true &&
          (!reqSlot || reqSlot === curSlot)
        ) {
          const ackedEventAt = maxIsoTime(curObj.recoveredAt, curObj.lastAutoRecoveredAt, curObj.verifiedAt, curObj.lastVerifiedOkAt, curObj.recoveredAckedAt)
          const preservedLastAutoRec = maxIsoTime(curObj.lastAutoRecoveredAt, curObj.recoveredAt)
          const preservedLastRecFrom = safeIsoTime(curObj.recoveredFromBlockedAt || curObj.lastRecoveredFromBlockedAt, '')
          const evKey = makeRecoveryEventKey(curObj.recoveredFromBlockedAt, curObj.recoveredAt)
          const prevKeys = Array.isArray(curObj.ackedRecoveryKeys) ? curObj.ackedRecoveryKeys.filter(k => typeof k === 'string' && k) : []
          const nextKeys = evKey && !prevKeys.includes(evKey) ? [...prevKeys, evKey].slice(-16) : prevKeys.slice(-16)
          data.worker[meta.workerField] = {
            ...curObj,
            ...(ackedEventAt ? { recoveredAckedAt: ackedEventAt } : {}),
            recoveredAckedWallAt: nowIso,
            ...(preservedLastAutoRec ? { lastAutoRecoveredAt: preservedLastAutoRec } : {}),
            ...(preservedLastRecFrom ? { lastRecoveredFromBlockedAt: preservedLastRecFrom } : {}),
            ...(nextKeys.length ? { ackedRecoveryKeys: nextKeys } : {}),
          }
          delete data.worker[meta.workerField].autoRecovered
          delete data.worker[meta.workerField].recoveredAt
          delete data.worker[meta.workerField].recoveredFromBlockedAt
          delete data.worker[meta.workerField].recoveredReason
        }
      }
    } else if (op === 'resetXhsSlot') {
      const targetSlot = cleanIdentifier(input.slot, 40, 'all')
      const rawSlotsMap = data.worker && data.worker.xhsAccounts && typeof data.worker.xhsAccounts === 'object'
        ? data.worker.xhsAccounts
        : {}
      // P1-8：在写锁内仅筛选当前确非 ok 的槽位；若全部或指定目标槽位已恢复健康（ok），直接跳过不将其打回待核验
      const candidateSlots = targetSlot === 'all' ? ['default', 'xhs-backup'] : [targetSlot]
      const slotsToReset = candidateSlots.filter(sl => rawSlotsMap[sl]?.status !== 'ok')
      if (slotsToReset.length > 0) {
        const resetIdsBySlot = {}
        const slotsToResetSet = new Set(slotsToReset)
        for (const sl of slotsToReset) {
          resetIdsBySlot[sl] = 'rst-' + randomUUID().slice(0, 8)
        }
        if (data.worker && data.worker.xhsAccounts && typeof data.worker.xhsAccounts === 'object') {
          for (const [slotKey, val] of Object.entries(data.worker.xhsAccounts)) {
            if (slotsToResetSet.has(slotKey)) {
              const prevObj = val && typeof val === 'object' ? val : {}
              const preservedOrig = prevObj.originalBlockedAt || prevObj.blockedAt || null
              const preservedOrigFail = maxIsoTime(
                prevObj.originalVerifyFailedAt,
                prevObj.verifyFailedAt,
                prevObj.statusUpdatedAt,
              ) || null
              data.worker.xhsAccounts[slotKey] = {
                ...prevObj,
                status: 'idle',
                pendingVerification: true,
                resetRequestedAt: nowIso,
                resetRequestId: resetIdsBySlot[slotKey] || ('rst-' + randomUUID().slice(0, 8)),
                ...(preservedOrig ? { originalBlockedAt: preservedOrig } : {}),
                ...(preservedOrigFail ? { originalVerifyFailedAt: preservedOrigFail } : {}),
              }
              delete data.worker.xhsAccounts[slotKey].blockedAt
              delete data.worker.xhsAccounts[slotKey].statusUpdatedAt
              delete data.worker.xhsAccounts[slotKey].verifyFailedAt
              delete data.worker.xhsAccounts[slotKey].keyword
              delete data.worker.xhsAccounts[slotKey].lastSuccessAt
            }
          }
          data.xhsDualBlockedAck = null
        }
        if (!Array.isArray(data.pendingAccountResets)) data.pendingAccountResets = []
        for (const sl of slotsToReset) {
          data.pendingAccountResets = [
            ...data.pendingAccountResets.filter(r => !(r.platform === 'xiaohongshu' && r.slot === sl)),
            { platform: 'xiaohongshu', slot: sl, requestedAt: nowIso, requestId: resetIdsBySlot[sl] },
          ].slice(-16)
        }
        shouldWakeWaiters = true
      }
    } else {
      if (!taskId) fail('请指定要操作的队列任务')
      const task = queue.tasks.find(t => t && t.id === taskId)
      if (!task) fail('找不到该队列任务', 404)

      if (op === 'prioritize') {
        if (task.status !== 'queued') fail('只能对排队等待中的任务执行插队')
        const maxPriority = queue.tasks
          .filter(t => t && t.status === 'queued')
          .reduce((max, t) => Math.max(max, Number(t.priority) || 0), 0)
        task.priority = maxPriority + 1
        task.updatedAt = nowIso
      } else if (op === 'cancel') {
        if (task.status !== 'queued' && task.status !== 'running') {
          fail('该任务已结束，无需取消')
        }
        task.status = 'canceled'
        task.finishedAt = nowIso
        task.updatedAt = nowIso
        const existingRun = (Array.isArray(data.runs) ? data.runs : []).find(r =>
          r && (r.runId === task.id || (task.linkedRunId && r.runId === task.linkedRunId))
        )
        if (existingRun && !existingRun.hasError) {
          const confirmedAdded = safeNonNegInt(existingRun.stats?.added, 0)
          existingRun.status = confirmedAdded > 0 ? 'canceled_partial' : 'canceled'
          existingRun.updatedAt = nowIso
          task.progress = confirmedAdded > 0
            ? `已由 ${actor.name} 取消（已保留取消前入库 ${confirmedAdded} 条）`
            : `已由 ${actor.name} 取消`
        } else {
          task.progress = `已由 ${actor.name} 取消`
        }
        if (data.worker && data.worker.currentTaskId === task.id) {
          data.worker.currentTaskId = null
          data.worker.state = 'idle'
          data.worker.currentStep = ''
        }
      } else if (op === 'retry') {
        if (!['failed', 'canceled'].includes(task.status)) {
          fail('只能重试失败或已取消的任务')
        }
        if (Array.isArray(queue.terminatedTasks)) {
          queue.terminatedTasks = queue.terminatedTasks.filter(x => x && x.id !== task.id)
        }
        task.status = 'queued'
        task.attemptId = null
        task.startedAt = null
        task.finishedAt = null
        task.updatedAt = nowIso
        task.error = ''
        task.resultSummary = ''
        task.linkedRunId = ''
        task.progressPercent = 0
        task.progress = `已由 ${actor.name} 重新加入排队`
        if (!queue.paused) shouldWakeWaiters = true
      }
    }

    trimQueueTasks(queue)
    const { list } = ensureControlCommands(data, nowMs)
    let materializedDeferredClose = false
    if (materializeDeferredCloseLoginTabs(data, list, nowMs, nowIso)) {
      materializedDeferredClose = true
    }
    trimControlCommands(data)
    data.revision = (data.revision || 0) + 1
    await writeJson(monitorPath, data, etag)
    // 任意指令执行结束（含被标记取消的旧截图/旧核验结算）均立即唤醒等待队列，使排队中的下一条同槽指令或补投关页即时执行
    queueMicrotask(() => wakeCommandWaiters())
    return await formatMonitorView(data, { nowMs, config, actorId: actor.id, actor })
  })
  if (shouldWakeWaiters) wakeCommandWaiters()
  return result
}

function trimControlCommands(data) {
  if (!Array.isArray(data.controlCommands)) {
    data.controlCommands = []
    return
  }
  const active = data.controlCommands.filter(c => c && (c.status === 'pending' || c.status === 'executing'))
  const finished = data.controlCommands
    .filter(c => c && c.status !== 'pending' && c.status !== 'executing')
    .slice(0, MAX_FINISHED_CONTROL_COMMANDS)
  data.controlCommands = [...active, ...finished]
}

function isCommandCancellationRequested(cmd, nowMs = Date.now()) {
  if (!cmd) return false
  if (cmd.cancelRequestedAt) return true
  if (cmd.command === 'capture_login_qr') {
    return isQrIdBurned(cmd.id) || Boolean(cmd.qrSessionId && isQrIdBurned(cmd.qrSessionId))
  }
  if (cmd.command === 'verify_login') {
    return !validateLiveQrSnapshotForVerify({
      captureCommandId: cmd.captureCommandId,
      qrSessionId: cmd.qrSessionId,
      platform: cmd.platform,
      slot: cmd.slot,
      ownerAccountId: cmd.createdBy?.id || '',
      nowMs,
    })
  }
  return false
}

function projectControlCommand(cmd, nowMs = Date.now()) {
  if (!cmd || typeof cmd !== 'object') return cmd
  if (cmd.status === 'pending' || cmd.status === 'executing') {
    const createdMs = Date.parse(cmd.createdAt || '')
    const leaseMs = cmd.status === 'executing' && cmd.leaseExpiresAt ? Date.parse(cmd.leaseExpiresAt) : NaN
    const ttlExpired = Number.isFinite(createdMs) && (nowMs - createdMs > CONTROL_COMMAND_TTL_MS)
    if (Number.isFinite(leaseMs) && nowMs > leaseMs && isCommandCancellationRequested(cmd, nowMs)) {
      return {
        ...cmd,
        status: 'canceled',
        finishedAt: cmd.finishedAt || new Date(nowMs).toISOString(),
        error: cmd.error || '指令已取消且原执行租约已结束',
      }
    }
    const leaseExpiredTerminal = Number.isFinite(leaseMs) && nowMs > leaseMs && (cmd.command === 'recycle_browsers' || (cmd.attempts || 1) >= 2)
    if (ttlExpired || leaseExpiredTerminal) {
      return {
        ...cmd,
        status: 'expired',
        finishedAt: cmd.finishedAt || new Date(nowMs).toISOString(),
        error: cmd.error || 'Mac mini 超时未响应，请检查节点是否在线',
      }
    }
  }
  return { ...cmd }
}

function ensureControlCommands(data, nowMs = Date.now()) {
  if (!Array.isArray(data.controlCommands)) data.controlCommands = []
  pruneExpiredQrSnapshots(nowMs)
  let expiredChanged = false
  const nowIso = new Date(nowMs).toISOString()
  for (const cmd of data.controlCommands) {
    if (!cmd || (cmd.status !== 'pending' && cmd.status !== 'executing')) continue
    const createdMs = Date.parse(cmd.createdAt || '')
    if (Number.isFinite(createdMs) && nowMs - createdMs > CONTROL_COMMAND_TTL_MS) {
      cmd.status = cmd.cancelRequestedAt ? 'canceled' : 'expired'
      cmd.finishedAt = nowIso
      cmd.error = cmd.cancelRequestedAt ? '指令已取消' : 'Mac mini 超时未响应，请检查节点是否在线'
      expiredChanged = true
      continue
    }
    if (cmd.status === 'executing' && cmd.leaseExpiresAt) {
      const leaseMs = Date.parse(cmd.leaseExpiresAt)
      if (Number.isFinite(leaseMs) && nowMs > leaseMs) {
        // P1-13：已被标记取消或对应二维码已销毁/过期的指令，在租约到期时直接进入 canceled 终态，绝不回退为 pending 重领
        if (isCommandCancellationRequested(cmd, nowMs)) {
          cmd.status = 'canceled'
          cmd.leaseExpiresAt = null
          cmd.finishedAt = nowIso
          cmd.error = '指令已取消且原执行租约已结束'
        } else if (cmd.command !== 'recycle_browsers' && (cmd.attempts || 1) < 2) {
          cmd.status = 'pending'
          cmd.claimedAt = null
          cmd.leaseExpiresAt = null
          cmd.claimId = null
          cmd.claimedByWorkerId = null
        } else {
          cmd.status = 'expired'
          cmd.finishedAt = nowIso
          cmd.error = 'Mac mini 执行回执超时，已中止重试'
        }
        expiredChanged = true
      }
    }
  }
  if (materializeDeferredCloseLoginTabs(data, data.controlCommands, nowMs, nowIso)) {
    expiredChanged = true
  }
  trimControlCommands(data)
  return { list: data.controlCommands, expiredChanged }
}

export async function readControlCommand(commandId, actor, nowMs = Date.now()) {
  assertOpsControlAccess(actor)
  const cleanId = cleanIdentifier(commandId, 80, '')
  if (!cleanId) fail('缺少 commandId')
  const { data } = await readJson(monitorPath, emptyMonitor)
  const rawList = Array.isArray(data?.controlCommands) ? data.controlCommands : []
  const found = rawList.find(c => c && c.id === cleanId)
  if (!found) fail('找不到对应的远程控制指令', 404)
  const workerBusy = Boolean(
    data?.worker?.state === 'busy' ||
    (Array.isArray(data?.queue?.tasks) && data.queue.tasks.some(t => t && t.status === 'running'))
  )
  return { ok: true, command: projectControlCommand(found, nowMs), workerBusy }
}

export async function sendWorkerCommand(input = {}, actor, nowMs = Date.now()) {
  assertOpsControlAccess(actor)
  if (!input || typeof input !== 'object') fail('请提供有效的控制指令参数')
  const rawCmd = typeof input.command === 'string' ? input.command.trim() : ''
  if (!['open_platform', 'capture_login_qr', 'verify_login', 'close_login_tab', 'recycle_browsers', 'refresh_metrics'].includes(rawCmd)) {
    fail('不支持的远程控制指令')
  }

  let platform = ''
  let slot = ''
  let targetUrl = ''
  let title = '立即刷新 Mac mini 负载与全平台登录态'
  let dedupWindowMs = 5_000
  const qrSessionId = cleanIdentifier(input.qrSessionId, 80, '')
  const captureCommandId = cleanIdentifier(input.captureCommandId, 80, '')

  if (['open_platform', 'capture_login_qr', 'verify_login', 'close_login_tab'].includes(rawCmd)) {
    platform = normalizePlatformKey(input.platform)
    if (!PLATFORM_LOGIN_URLS[platform]) {
      fail('请选择有效且支持登录态管理的目标平台')
    }
    slot = cleanIdentifier(input.slot, 40, 'default')
    if (!VALID_EGO_SLOTS.has(slot)) {
      fail('不支持的浏览器账号槽位')
    }
    const slotLabel = slot === 'xhs-backup'
      ? '小号2 · 备用槽'
      : (platform === 'xiaohongshu' ? '小号1 · 默认槽' : '默认槽')
    targetUrl = rawCmd === 'close_login_tab' ? '' : PLATFORM_LOGIN_URLS[platform]
    if (rawCmd === 'open_platform') {
      title = `在 Mac mini 打开${platformDisplayName(platform)}（${slotLabel}）`
      dedupWindowMs = 30_000
    } else if (rawCmd === 'capture_login_qr') {
      if (!qrSessionId) fail('缺少扫码会话编号 qrSessionId')
      title = `获取${platformDisplayName(platform)}（${slotLabel}）远程扫码截图`
      dedupWindowMs = 4_000
    } else if (rawCmd === 'verify_login') {
      if (!captureCommandId) fail('缺少对应的扫码截图指令编号 captureCommandId')
      if (!qrSessionId) fail('缺少扫码会话编号 qrSessionId')
      title = `核验${platformDisplayName(platform)}（${slotLabel}）扫码登录状态`
      dedupWindowMs = 4_000
    } else {
      title = `关闭${platformDisplayName(platform)}（${slotLabel}）临时扫码标签页`
      dedupWindowMs = 4_000
    }
  } else if (rawCmd === 'recycle_browsers') {
    title = '温和重启空闲 Ego Lite 浏览器释放内存'
    dedupWindowMs = 15_000
  }

  const nowIso = new Date(nowMs).toISOString()
  const config = await readWeeklyHotConfig()

  const result = await queueMonitorWrite(async () => {
    const { data, etag } = await readJson(monitorPath, emptyMonitor, true)
    const queue = ensureQueueStruct(data)
    const { list, expiredChanged } = ensureControlCommands(data, nowMs)

    if (rawCmd === 'recycle_browsers') {
      const hasRunningTask = queue.tasks.some(t => t && t.status === 'running') || data.worker?.state === 'busy'
      if (hasRunningTask) {
        fail('Mac mini 当前正在执行抓取任务，请等当前任务完成后再释放浏览器内存', 409)
      }
      const hasActiveLoginFlow =
        listActiveQrSnapshotMeta(nowMs).length > 0 ||
        list.some(c => c && ['pending', 'executing'].includes(c.status) && ['open_platform', 'capture_login_qr', 'verify_login'].includes(c.command))
      if (hasActiveLoginFlow) {
        fail('当前有正在进行的远程扫码或打开登录页操作，请完成后再释放浏览器内存', 409)
      }
    }

    // P0-05：同槽位跨账号并发扫码与开窗隔离——包含 open_platform 在内，任何会操作同一登录窗口的入口均检查当前槽位持有者
    if (['open_platform', 'capture_login_qr', 'verify_login', 'close_login_tab'].includes(rawCmd)) {
      pruneExpiredQrSnapshots(nowMs)
      const foreignSnap = [...ephemeralQrSnapshots.values()].find(
        e => e.platform === platform && e.slot === slot && e.ownerAccountId && e.ownerAccountId !== actor.id
      )
      const foreignCmd = list.find(c =>
        c &&
        ['pending', 'executing'].includes(c.status) &&
        ['open_platform', 'capture_login_qr', 'verify_login'].includes(c.command) &&
        c.platform === platform &&
        c.slot === slot &&
        c.createdBy?.id &&
        c.createdBy.id !== actor.id
      )
      if (foreignSnap || foreignCmd) {
        fail('该账号槽位正由另一名成员进行扫码登录操作，请稍后再试', 409)
      }
    }

    // P0-01：发起核验前统一强制要求当前存在且未过期的同一张二维码截图，严格核对发起人、平台、槽位、qrSessionId 与 captureCommandId
    if (rawCmd === 'verify_login') {
      const liveOk = validateLiveQrSnapshotForVerify({
        captureCommandId,
        qrSessionId,
        platform,
        slot,
        ownerAccountId: actor.id,
        nowMs,
      })
      if (!liveOk) {
        fail('当前没有有效未过期的对应二维码截图可供核验，请点击「刷新二维码截图」获取新码后再核验', 409)
      }
    }

    if (rawCmd === 'capture_login_qr' && isQrIdBurned(qrSessionId)) {
      fail('该扫码会话已关闭或超时撤销，请重新点击刷新获取新二维码', 409)
    }

    const duplicate = list.find(c => {
      if (!c || (c.status !== 'pending' && c.status !== 'executing')) return false
      if (c.command !== rawCmd || (c.platform || '') !== platform || (c.slot || '') !== slot) return false
      if (c.createdBy?.id && c.createdBy.id !== actor.id) return false
      if (rawCmd === 'capture_login_qr') {
        if (isQrIdBurned(c.id) || (c.qrSessionId && isQrIdBurned(c.qrSessionId))) return false
        if ((c.qrSessionId || '') !== qrSessionId) return false
      }
      if (rawCmd === 'verify_login' && (c.captureCommandId || '') !== captureCommandId) {
        return false
      }
      return Number.isFinite(Date.parse(c.createdAt)) && (nowMs - Date.parse(c.createdAt)) < dedupWindowMs
    })

    if (duplicate) {
      if (expiredChanged) {
        data.revision = (data.revision || 0) + 1
        await writeJson(monitorPath, data, etag)
      }
      return {
        ok: true,
        deduplicated: true,
        command: projectControlCommand(duplicate, nowMs),
        monitor: await formatMonitorView(data, { nowMs, config, actorId: actor.id, actor }),
      }
    }

    // P1-13：先校验队列容量，只有确认本次新请求能够成功入队后，才销毁同槽旧截图与旧请求，避免 429 拒绝入队却已提前删掉旧图
    const preActiveCount = list.filter(c => c && (c.status === 'pending' || c.status === 'executing')).length
    const replaceablePendingCount = rawCmd === 'capture_login_qr'
      ? list.filter(prev =>
        prev &&
        prev.status === 'pending' &&
        (prev.command === 'capture_login_qr' || prev.command === 'verify_login') &&
        prev.platform === platform &&
        prev.slot === slot
      ).length
      : 0
    if (preActiveCount - replaceablePendingCount >= MAX_ACTIVE_CONTROL_COMMANDS) {
      fail('当前排队中的远程控制指令较多，请等待节点响应后再试', 429)
    }

    if (rawCmd === 'capture_login_qr') {
      burnSlotQrSnapshots(platform, slot, nowMs, { ownerAccountId: actor.id })
      if (Array.isArray(data.pendingCloseLoginTabs)) {
        data.pendingCloseLoginTabs = data.pendingCloseLoginTabs.filter(item => !(item && item.platform === platform && item.slot === slot))
      }
      for (const prev of list) {
        if (
          prev &&
          (prev.status === 'pending' || prev.status === 'executing') &&
          (prev.command === 'capture_login_qr' || prev.command === 'verify_login') &&
          prev.platform === platform &&
          prev.slot === slot
        ) {
          recordBurnedQrId(prev.id, nowMs)
          if (prev.qrSessionId) recordBurnedQrId(prev.qrSessionId, nowMs)
          if (prev.captureCommandId) recordBurnedQrId(prev.captureCommandId, nowMs)
          // P1-13：若旧截图或旧核验正在设备执行中（status==='executing'），仅标记 cancelRequestedAt 等待设备确认返回或租约结束后结算为 canceled，绝不在旧调用未结束前并领新指令
          if (prev.status === 'executing') {
            prev.cancelRequestedAt = nowIso
          } else {
            prev.status = 'canceled'
            prev.finishedAt = nowIso
            prev.error = '已被新的二维码刷新请求取代'
          }
        }
      }
    }

    const activeCount = list.filter(c => c && (c.status === 'pending' || c.status === 'executing')).length
    if (activeCount >= MAX_ACTIVE_CONTROL_COMMANDS) {
      fail('当前排队中的远程控制指令较多，请等待节点响应后再试', 429)
    }

    const allocatedQrGenSeq = (rawCmd === 'capture_login_qr' || rawCmd === 'verify_login')
      ? allocateNextQrGenSeq(data)
      : undefined
    const curSlotForResetBind = ['open_platform', 'capture_login_qr', 'verify_login'].includes(rawCmd)
      ? (
        platform === 'xiaohongshu'
          ? data.worker?.xhsAccounts?.[slot]
          : (SINGLE_ACCOUNT_META[platform] ? data.worker?.[SINGLE_ACCOUNT_META[platform].workerField] : null)
      )
      : null
    const boundResetRequestId = cleanIdentifier(curSlotForResetBind?.resetRequestId, 80, '')
    const commandRecord = {
      id: 'cmd-' + randomUUID().slice(0, 8),
      command: rawCmd,
      platform,
      slot,
      targetUrl,
      title,
      ...(qrSessionId ? { qrSessionId } : {}),
      ...(captureCommandId ? { captureCommandId } : {}),
      ...(allocatedQrGenSeq !== undefined ? { qrGenSeq: allocatedQrGenSeq } : {}),
      ...(boundResetRequestId ? { boundResetRequestId } : {}),
      createdMs: nowMs,
      status: 'pending',
      attempts: 0,
      resultSummary: '',
      error: '',
      createdAt: nowIso,
      claimedAt: null,
      leaseExpiresAt: null,
      finishedAt: null,
      createdBy: { id: actor.id, name: actor.name },
    }
    list.unshift(commandRecord)
    if (allocatedQrGenSeq !== undefined) {
      const prevHist = Array.isArray(data.qrSessionHistory) ? data.qrSessionHistory : []
      data.qrSessionHistory = [
        {
          id: commandRecord.id,
          qrSessionId: qrSessionId || '',
          qrGenSeq: allocatedQrGenSeq,
          createdMs: nowMs,
          ownerId: actor.id,
        },
        ...prevHist,
      ].slice(0, 500)
    }
    let materializedDeferredClose = false
    if (materializeDeferredCloseLoginTabs(data, list, nowMs, nowIso)) {
      materializedDeferredClose = true
    }
    trimControlCommands(data)
    data.revision = (data.revision || 0) + 1
    await writeJson(monitorPath, data, etag)
    // 任意指令执行结束（含被标记取消的旧截图/旧核验结算）均立即唤醒等待队列，使排队中的下一条同槽指令或补投关页即时执行
    queueMicrotask(() => wakeCommandWaiters())

    return {
      ok: true,
      deduplicated: false,
      command: commandRecord,
      monitor: await formatMonitorView(data, { nowMs, config, actorId: actor.id, actor }),
    }
  })

  wakeCommandWaiters()
  return result
}

function hasClaimableQueuedScrapingTask(data) {
  const queue = data?.queue
  if (!queue || queue.paused) return false
  if ((queue.tasks || []).some(t => t && t.status === 'running')) return false
  const candidates = orderedQueuedCandidates(queue.tasks || [])
  return candidates.some(cand => {
    const reqPlats = Array.isArray(cand.platforms) ? cand.platforms : []
    const blockedPlats = reqPlats.filter(p => isPlatformBlockedOnWorker(p, data?.worker, data, cand))
    return !(reqPlats.length > 0 && blockedPlats.length >= reqPlats.length)
  })
}

function materializeDeferredCloseLoginTabs(data, list, nowMs, nowIso) {
  if (!Array.isArray(data.pendingCloseLoginTabs) || data.pendingCloseLoginTabs.length === 0) {
    return false
  }
  pruneExpiredQrSnapshots(nowMs)
  let changed = false
  let activeNow = list.filter(c => c && (c.status === 'pending' || c.status === 'executing')).length
  const remaining = []
  for (const item of data.pendingCloseLoginTabs) {
    if (!item || !item.platform || !item.slot) {
      changed = true
      continue
    }
    const itemCreatedMs = Date.parse(item.createdAt || '')
    const newerSnapId = latestQrCommandBySlot.get(`${item.platform}:${item.slot}`)
    const hasNewerSnap = Boolean(
      newerSnapId &&
      ephemeralQrSnapshots.has(newerSnapId) &&
      (!item.captureCommandId || newerSnapId !== item.captureCommandId)
    )
    const hasNewerTakeoverCmd = list.some(c => {
      if (!c || !['pending', 'executing'].includes(c.status) || c.cancelRequestedAt) return false
      if (!['capture_login_qr', 'verify_login', 'open_platform'].includes(c.command)) return false
      if (c.platform !== item.platform || c.slot !== item.slot) return false
      if (item.captureCommandId && (c.id === item.captureCommandId || c.captureCommandId === item.captureCommandId)) return false
      if (item.qrSessionId && c.qrSessionId && c.qrSessionId === item.qrSessionId) return false
      const cMs = Date.parse(c.createdAt || '')
      return !Number.isFinite(itemCreatedMs) || !Number.isFinite(cMs) || cMs >= itemCreatedMs
    })
    const alreadyClosing = list.some(c =>
      c && ['pending', 'executing'].includes(c.status) && c.command === 'close_login_tab' && c.platform === item.platform && c.slot === item.slot
    )
    if (hasNewerSnap || hasNewerTakeoverCmd || alreadyClosing) {
      changed = true
      continue
    }
    // P1-13：若旧的在途 executing 指令尚未回报完成，继续保留待关页记录，等其回报或租约结束后立即补投
    const hasInFlightExecutingOnSlot = list.some(c =>
      c &&
      c.status === 'executing' &&
      ['capture_login_qr', 'verify_login', 'open_platform', 'close_login_tab'].includes(c.command) &&
      c.platform === item.platform &&
      c.slot === item.slot
    )
    if (!hasInFlightExecutingOnSlot && activeNow < MAX_ACTIVE_CONTROL_COMMANDS) {
      list.unshift({
        id: 'cmd-' + randomUUID().slice(0, 8),
        command: 'close_login_tab',
        platform: item.platform,
        slot: item.slot,
        targetUrl: '',
        ...(item.qrSessionId ? { qrSessionId: item.qrSessionId } : {}),
        ...(item.captureCommandId ? { captureCommandId: item.captureCommandId } : {}),
        title: `关闭 ${platformDisplayName(item.platform)}（${item.slot}）临时扫码标签页`,
        status: 'pending',
        attempts: 0,
        resultSummary: '',
        error: '',
        createdAt: nowIso,
        claimedAt: null,
        finishedAt: null,
        createdBy: item.createdBy || { id: 'system', name: '自动清理' },
      })
      activeNow++
      changed = true
    } else {
      remaining.push(item)
    }
  }
  data.pendingCloseLoginTabs = remaining
  if (changed) trimControlCommands(data)
  return changed
}

async function claimPendingControlCommands(nowMs = Date.now(), signal = null, workerId = '', onlyReadOnly = false) {
  if (signal?.aborted) return { commands: [], hasQueuedTask: false, accountResets: [] }
  const cleanWorkerId = cleanIdentifier(workerId, 60, '')
  const desiredToggles = cleanWorkerId ? await readDutyDesiredToggles(cleanWorkerId).catch(() => null) : null
  if (desiredToggles?.scraperWorker === false) {
    return {
      commands: [],
      hasQueuedTask: false,
      accountResets: [],
      hasUnnotifiedReset: false,
      desiredToggles,
      demoted: true,
    }
  }
  return queueMonitorWrite(async () => {
    if (signal?.aborted) return { commands: [], hasQueuedTask: false, accountResets: [] }
    const { data, etag } = await readJson(monitorPath, emptyMonitor, true)
    if (signal?.aborted) return { commands: [], hasQueuedTask: false, accountResets: [] }
    const queue = ensureQueueStruct(data)
    const { list, expiredChanged } = ensureControlCommands(data, nowMs)
    const hasQueuedTask = hasClaimableQueuedScrapingTask(data)
    const nowIso = new Date(nowMs).toISOString()
    let mutated = expiredChanged

    // P1-14：抓取持锁期间仅轮询只读命令（onlyReadOnly=true），绝不提前消费 accountResets 或领取浏览器类控制指令导致忙碌失败
    const accountResets = onlyReadOnly ? [] : pruneResolvedAccountResets(data)
    let hasUnnotifiedReset = false
    if (!onlyReadOnly) {
      for (const r of (data.pendingAccountResets || [])) {
        if (r && !r.notifiedPollAt) {
          r.notifiedPollAt = nowIso
          hasUnnotifiedReset = true
          mutated = true
        }
      }
      if (materializeDeferredCloseLoginTabs(data, list, nowMs, nowIso)) {
        mutated = true
      }
    }

    // P1-13：同一真实串行节点（带 workerId）在已有 executing 指令未回执前不再并发领取下一条（只读 refresh_metrics 除外）
    if (
      !onlyReadOnly &&
      cleanWorkerId &&
      list.some(c => c && c.status === 'executing' && c.claimedByWorkerId === cleanWorkerId)
    ) {
      if (mutated) {
        data.revision = (data.revision || 0) + 1
        await writeJson(monitorPath, data, etag)
      }
      return {
        commands: [],
        hasQueuedTask,
        accountResets,
        hasUnnotifiedReset,
        ...(desiredToggles ? { desiredToggles } : {}),
      }
    }

    // 按创建先后顺序逐条检查，单次最多认领 1 条，确保串行节点确认一条再领下一条且断线不会卷走整批指令
    const pendingOrdered = list.filter(c => c && c.status === 'pending').reverse()
    let chosen = null
    for (const cand of pendingOrdered) {
      if (onlyReadOnly && cand.command !== 'refresh_metrics') {
        continue
      }
      if (cand.cancelRequestedAt) {
        cand.status = 'canceled'
        cand.finishedAt = nowIso
        cand.error = cand.error || '指令已在领取前被取消'
        mutated = true
        continue
      }
      // P1-13：同平台同槽位仍有任何正在设备执行中的浏览器控制指令（含已请求取消但尚未收到设备回执的旧截图或旧核验）时，绝不提前并领下一条同槽浏览器指令
      if (
        ['capture_login_qr', 'verify_login', 'open_platform', 'close_login_tab'].includes(cand.command) &&
        list.some(c =>
          c &&
          c.id !== cand.id &&
          c.status === 'executing' &&
          ['capture_login_qr', 'verify_login', 'open_platform', 'close_login_tab'].includes(c.command) &&
          c.platform === cand.platform &&
          c.slot === cand.slot
        )
      ) {
        continue
      }
      if (cand.command === 'verify_login') {
        const liveOk = validateLiveQrSnapshotForVerify({
          captureCommandId: cand.captureCommandId,
          qrSessionId: cand.qrSessionId,
          platform: cand.platform,
          slot: cand.slot,
          ownerAccountId: cand.createdBy?.id || '',
          nowMs,
        })
        if (!liveOk) {
          cand.status = 'canceled'
          cand.finishedAt = nowIso
          cand.error = '对应二维码已过期、已刷新或已关闭，核验请求已自动取消'
          mutated = true
          continue
        }
      }
      if (cand.command === 'recycle_browsers') {
        const isBusyNow = queue.tasks.some(t => t && t.status === 'running') || data.worker?.state === 'busy'
        const hasLoginFlowNow =
          listActiveQrSnapshotMeta(nowMs).length > 0 ||
          list.some(c => c && c.id !== cand.id && ['pending', 'executing'].includes(c.status) && ['open_platform', 'capture_login_qr', 'verify_login'].includes(c.command))
        if (isBusyNow || hasLoginFlowNow) {
          cand.status = 'canceled'
          cand.finishedAt = nowIso
          cand.error = '节点正处于任务执行或扫码登录中，已自动跳过本次释放浏览器内存'
          mutated = true
          continue
        }
      }
      chosen = cand
      break
    }

    if (!chosen) {
      if (mutated) {
        data.revision = (data.revision || 0) + 1
        await writeJson(monitorPath, data, etag)
      }
      return {
        commands: [],
        hasQueuedTask,
        accountResets,
        hasUnnotifiedReset,
        ...(desiredToggles ? { desiredToggles } : {}),
      }
    }

    chosen.status = 'executing'
    chosen.claimedAt = nowIso
    chosen.leaseExpiresAt = new Date(nowMs + CONTROL_CLAIM_LEASE_MS).toISOString()
    chosen.attempts = (chosen.attempts || 0) + 1
    chosen.claimId = 'clm-' + randomUUID().slice(0, 8)
    if (cleanWorkerId) chosen.claimedByWorkerId = cleanWorkerId
    data.revision = (data.revision || 0) + 1
    await writeJson(monitorPath, data, etag)
    return {
      commands: [{ ...chosen }],
      hasQueuedTask,
      accountResets,
      hasUnnotifiedReset,
      ...(desiredToggles ? { desiredToggles } : {}),
    }
  })
}

export async function releaseClaimedControlCommands(commandIds = [], nowMs = Date.now()) {
  const ids = new Set((Array.isArray(commandIds) ? commandIds : []).map(id => cleanIdentifier(id, 80, '')).filter(Boolean))
  if (ids.size === 0) return { ok: true, released: 0 }
  let released = 0
  await queueMonitorWrite(async () => {
    const { data, etag } = await readJson(monitorPath, emptyMonitor, true)
    const { list } = ensureControlCommands(data, nowMs)
    for (const cmd of list) {
      if (cmd && ids.has(cmd.id) && cmd.status === 'executing') {
        if (isCommandCancellationRequested(cmd, nowMs)) {
          cmd.status = 'canceled'
          cmd.leaseExpiresAt = null
          cmd.finishedAt = new Date(nowMs).toISOString()
          cmd.error = '指令已取消'
        } else {
          cmd.status = 'pending'
          cmd.claimedAt = null
          cmd.leaseExpiresAt = null
          cmd.claimId = null
          cmd.claimedByWorkerId = null
          cmd.attempts = Math.max(0, (cmd.attempts || 1) - 1)
        }
        released++
      }
    }
    if (released > 0) {
      data.revision = (data.revision || 0) + 1
      await writeJson(monitorPath, data, etag)
    }
  })
  if (released > 0) wakeCommandWaiters()
  return { ok: true, released }
}

export async function pollWorkerCommands(input = {}, { signal = null, nowMs = Date.now() } = {}) {
  if (signal?.aborted) {
    return { ok: true, commands: [], hasQueuedTask: false, accountResets: [] }
  }
  const pollWorkerId = cleanIdentifier(input?.workerId, 60, '')
  const onlyReadOnly = Boolean(input?.onlyReadOnly)
  const firstClaim = await claimPendingControlCommands(nowMs, signal, pollWorkerId, onlyReadOnly)
  const firstSpaceReq = onlyReadOnly ? null : await readPendingRemoteSpaceRequest(nowMs).catch(() => null)
  if (firstClaim.demoted || firstClaim.commands.length > 0 || firstClaim.hasQueuedTask || firstClaim.hasUnnotifiedReset || firstSpaceReq) {
    return {
      ok: true,
      commands: firstClaim.commands,
      hasQueuedTask: firstClaim.hasQueuedTask,
      ...(firstClaim.accountResets.length > 0 ? { accountResets: firstClaim.accountResets } : {}),
      ...(firstClaim.desiredToggles ? { desiredToggles: firstClaim.desiredToggles } : {}),
      ...(firstClaim.demoted ? { demoted: true } : {}),
      ...(firstSpaceReq ? { spaceInspectionRequest: firstSpaceReq } : {}),
    }
  }
  const waitMs = Math.max(0, Math.min(25000, safeNonNegInt(input?.waitMs, 0)))
  if (waitMs <= 0 || signal?.aborted) {
    return {
      ok: true,
      commands: [],
      hasQueuedTask: firstClaim.hasQueuedTask,
      accountResets: [],
      ...(firstClaim.desiredToggles ? { desiredToggles: firstClaim.desiredToggles } : {}),
    }
  }

  await new Promise(resolve => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      commandWaiters.delete(finish)
      signal?.removeEventListener?.('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, waitMs)
    commandWaiters.add(finish)
    signal?.addEventListener?.('abort', finish, { once: true })
  })

  if (signal?.aborted) {
    return { ok: true, commands: [], hasQueuedTask: false, accountResets: [] }
  }
  const secondNowMs = Date.now()
  const secondClaim = await claimPendingControlCommands(secondNowMs, signal, pollWorkerId, onlyReadOnly)
  const secondSpaceReq = onlyReadOnly ? null : await readPendingRemoteSpaceRequest(secondNowMs).catch(() => null)
  return {
    ok: true,
    commands: secondClaim.commands,
    hasQueuedTask: secondClaim.hasQueuedTask,
    ...(secondClaim.accountResets.length > 0 ? { accountResets: secondClaim.accountResets } : {}),
    ...(secondClaim.desiredToggles ? { desiredToggles: secondClaim.desiredToggles } : {}),
    ...(secondClaim.demoted ? { demoted: true } : {}),
    ...(secondSpaceReq ? { spaceInspectionRequest: secondSpaceReq } : {}),
  }
}

export async function reportWorkerCommand(input = {}, nowMs = Date.now()) {
  if (!input || typeof input !== 'object') fail('请提供有效的控制指令回执')
  const commandId = cleanIdentifier(input.commandId || input.id, 80, '')
  if (!commandId) fail('缺少 commandId')
  const rawStatus = typeof input.status === 'string' ? input.status.trim().toLowerCase() : ''
  if (!['succeeded', 'failed'].includes(rawStatus)) {
    fail('控制指令回执状态无效或缺少明确 status')
  }
  const nowIso = new Date(nowMs).toISOString()

  return queueMonitorWrite(async () => {
    const { data, etag } = await readJson(monitorPath, emptyMonitor, true)
    const { list, expiredChanged } = ensureControlCommands(data, nowMs)
    const cmd = list.find(c => c && c.id === commandId)
    if (!cmd) fail('找不到对应的远程控制指令', 404)

    // 严格终态状态机保护：已进入终态（succeeded / failed / expired / canceled）的指令不允许被迟到回执篡改状态或覆盖新指标
    if (['succeeded', 'failed', 'expired', 'canceled'].includes(cmd.status)) {
      if (expiredChanged) {
        data.revision = (data.revision || 0) + 1
        await writeJson(monitorPath, data, etag)
      }
      return {
        ok: true,
        ...(cmd.status === rawStatus ? { idempotent: true } : { ignoredTerminalUpdate: true }),
        command: projectControlCommand(cmd, nowMs),
      }
    }

    // P1-12：拒绝尚未被认领（pending）的直接回执，以及租约换轮后旧轮次（claimId 不匹配）的迟到回执
    if (cmd.status !== 'executing') {
      fail('该控制指令尚未处于执行认领状态，拒绝直接写入回执', 409)
    }
    const incomingClaimId = cleanIdentifier(input.claimId, 80, '')
    if (cmd.claimId && ((cmd.attempts || 1) >= 2 || incomingClaimId) && incomingClaimId !== cmd.claimId) {
      if (expiredChanged) {
        data.revision = (data.revision || 0) + 1
        await writeJson(monitorPath, data, etag)
      }
      return {
        ok: true,
        ignoredStaleClaim: true,
        command: projectControlCommand(cmd, nowMs),
      }
    }

    const qrPlat = normalizePlatformKey(cmd.platform || input.platform)
    const qrSlot = cleanIdentifier(cmd.slot || input.slot, 40, 'default')
    const rawQr = typeof input.qrImageDataUrl === 'string' ? input.qrImageDataUrl.trim() : ''
    let pendingQrSnapshotToPublish = null

    let effectiveStatus = rawStatus
    let resultSummary = sanitizeOpsText(input.resultSummary || input.message || '', 240)
    let errorText = rawStatus === 'failed'
      ? sanitizeOpsText(input.error || input.message || 'Mac mini 执行远程指令失败', 240)
      : ''

    const targetSummaryObj = (() => {
      if (!qrPlat || !qrSlot) return null
      if (qrPlat === 'xiaohongshu') {
        if (!input.xhsAccounts || typeof input.xhsAccounts !== 'object' || Array.isArray(input.xhsAccounts)) return null
        const slotObj = input.xhsAccounts[qrSlot]
        if (!slotObj || typeof slotObj !== 'object' || Array.isArray(slotObj)) return null
        return slotObj
      }
      const field = SINGLE_ACCOUNT_META[qrPlat]?.workerField
      const accObj = (field && input[field] && typeof input[field] === 'object' && !Array.isArray(input[field])) ? input[field] : null
      return accObj
    })()

    const prevTargetStateObj = (() => {
      if (!data.worker || !qrPlat) return null
      if (qrPlat === 'xiaohongshu') return data.worker.xhsAccounts?.[qrSlot] || null
      const field = SINGLE_ACCOUNT_META[qrPlat]?.workerField
      return field ? (data.worker[field] || null) : null
    })()

    const targetSummaryVerifiedIso = safeIsoTime(targetSummaryObj?.verifiedAt || input.verifiedAt, '')
    const prevTargetIsSameSlot = qrPlat === 'xiaohongshu'
      ? Boolean(prevTargetStateObj)
      : Boolean(prevTargetStateObj && cleanIdentifier(prevTargetStateObj.slot || 'default', 40, 'default') === qrSlot)
    const prevSameSlotLastVerifiedIso = prevTargetIsSameSlot
      ? safeIsoTime(prevTargetStateObj?.lastVerifiedOkAt, '')
      : ''
    const prevTargetWallIso = maxIsoTime(
      prevTargetStateObj?.statusUpdatedAt,
      prevTargetStateObj?.verifyFailedAt,
      prevTargetStateObj?.originalVerifyFailedAt,
      prevTargetStateObj?.blockedAt,
      prevTargetStateObj?.originalBlockedAt,
      prevTargetStateObj?.resetRequestedAt,
      prevTargetIsSameSlot ? prevTargetStateObj?.recoveredAt : '',
      prevTargetIsSameSlot ? prevTargetStateObj?.lastAutoRecoveredAt : '',
      prevSameSlotLastVerifiedIso,
    )
    const summaryFreshAgainstPrev = !prevTargetWallIso || (
      Boolean(targetSummaryVerifiedIso) && Date.parse(targetSummaryVerifiedIso) > Date.parse(prevTargetWallIso)
    )
    const activeResetReqId = cleanIdentifier(prevTargetStateObj?.resetRequestId, 80, '')
    const cmdBoundResetReqId = cleanIdentifier(cmd.boundResetRequestId, 80, '')
    const explicitResetReqIds = [
      input.resetRequestId !== undefined && input.resetRequestId !== '' ? cleanIdentifier(input.resetRequestId, 80, '__invalid__') : '',
      targetSummaryObj?.resetRequestId !== undefined && targetSummaryObj.resetRequestId !== '' ? cleanIdentifier(targetSummaryObj.resetRequestId, 80, '__invalid__') : '',
    ].filter(Boolean)
    const hasExplicitResetReqConflict =
      new Set(explicitResetReqIds).size > 1 ||
      (activeResetReqId ? explicitResetReqIds.some(id => id !== activeResetReqId) : false)
    const verifyResetCycleMatched = !hasExplicitResetReqConflict && (
      !prevTargetStateObj?.pendingVerification || (
        (!prevTargetStateObj?.resetRequestedAt || !cmd.createdAt || Date.parse(cmd.createdAt) >= Date.parse(prevTargetStateObj.resetRequestedAt)) &&
        (!activeResetReqId || (
          cmdBoundResetReqId === activeResetReqId &&
          explicitResetReqIds.every(id => id === activeResetReqId)
        ))
      )
    )
    const verifyFreshAgainstPrev = Boolean(targetSummaryVerifiedIso) &&
      summaryFreshAgainstPrev &&
      verifyResetCycleMatched

    const hasCommandTargetIdentityConflict = (() => {
      if (!qrPlat || !qrSlot) return false
      for (const pVal of [input.platform, input.verifiedPlatform, targetSummaryObj?.platform, targetSummaryObj?.verifiedPlatform]) {
        if (pVal !== undefined && pVal !== null && String(pVal).trim() !== '' && normalizePlatformKey(pVal) !== qrPlat) {
          return true
        }
      }
      for (const sVal of [input.slot, input.verifiedSlot, targetSummaryObj?.slot, targetSummaryObj?.verifiedSlot]) {
        if (sVal !== undefined && sVal !== null && String(sVal).trim() !== '' && cleanIdentifier(sVal, 40, '__invalid_slot__') !== qrSlot) {
          return true
        }
      }
      if (qrPlat === 'xiaohongshu' && input.xhsAccounts) {
        const parsedXhs = parseRawXhsEntriesBatch(input.xhsAccounts)
        if (parsedXhs.conflictedSlots.has(qrSlot)) return true
      }
      return false
    })()

    const targetSummaryExplicitOk = (() => {
      if (!qrPlat || !qrSlot || !targetSummaryObj || hasCommandTargetIdentityConflict) return false
      if (String(targetSummaryObj.status || '').trim().toLowerCase() !== 'ok') return false
      if (
        targetSummaryObj.passiveProbe === true ||
        targetSummaryObj.pendingVerification === true ||
        targetSummaryObj.autoRecovered === true ||
        targetSummaryObj.readError === true ||
        targetSummaryObj.probeUnknown === true ||
        input.readError === true ||
        input.probeUnknown === true
      ) {
        return false
      }
      if (targetSummaryObj.blockedAt || targetSummaryObj.verifyFailedAt) return false
      if (qrPlat === 'xiaohongshu') {
        const parsedXhs = parseRawXhsEntriesBatch(input.xhsAccounts)
        return Boolean(parsedXhs.validEntriesBySlot[qrSlot] && !parsedXhs.conflictedSlots.has(qrSlot))
      }
      const reportedAccSlot = targetSummaryObj.slot !== undefined && targetSummaryObj.slot !== ''
        ? cleanIdentifier(targetSummaryObj.slot, 40, '')
        : (qrSlot === 'default' ? 'default' : '')
      return reportedAccSlot === qrSlot
    })()
    const reportedFinalUrl = typeof input.finalUrl === 'string' ? input.finalUrl.trim() : ''
    const finalUrlIsGateOrCaptcha = GATE_OR_CAPTCHA_URL_RE.test(reportedFinalUrl)
    const trustedNonGateFinalUrl = isTrustedPlatformHttpsFinalUrl(reportedFinalUrl, qrPlat)

    // P0-3 & Round-7 P1-1：open_platform 实时自报已登录必须同时满足无任何内外层平台/核验槽位/重置请求号冲突、受信任 HTTPS 非验证页 finalUrl、新鲜 verifiedAt 与权威 ok 摘要
    const openPlatformAutoLoginOk = Boolean(
      cmd.command === 'open_platform' &&
      effectiveStatus === 'succeeded' &&
      input.alreadyLoggedIn === true &&
      !hasCommandTargetIdentityConflict &&
      !hasExplicitResetReqConflict &&
      trustedNonGateFinalUrl &&
      !finalUrlIsGateOrCaptcha &&
      targetSummaryExplicitOk &&
      Boolean(targetSummaryVerifiedIso) &&
      summaryFreshAgainstPrev &&
      (!prevTargetStateObj?.pendingVerification || !prevTargetStateObj?.resetRequestId)
    )
    if (openPlatformAutoLoginOk) {
      cmd.alreadyLoggedIn = true
    }

    if (cmd.command === 'capture_login_qr') {
      const wasBurned = Boolean(cmd.cancelRequestedAt) || isQrIdBurned(cmd.id) || (cmd.qrSessionId && isQrIdBurned(cmd.qrSessionId))
      if (wasBurned) {
        effectiveStatus = 'canceled'
        resultSummary = ''
        errorText = '扫码窗口已关闭或已刷新，迟到截图已直接丢弃'
      } else if (effectiveStatus === 'succeeded') {
        if (!rawQr) {
          // P0-05 & P0-02 & P0-3 & Round-7 P1-1：截图阶段自报 alreadyLoggedIn=true 统一校验内外层全部显式平台与核验槽位无冲突
          if (
            input.alreadyLoggedIn === true &&
            !hasCommandTargetIdentityConflict &&
            !hasExplicitResetReqConflict &&
            trustedNonGateFinalUrl &&
            !finalUrlIsGateOrCaptcha &&
            targetSummaryExplicitOk &&
            Boolean(targetSummaryVerifiedIso) &&
            summaryFreshAgainstPrev &&
            (!prevTargetStateObj?.pendingVerification || !prevTargetStateObj?.resetRequestId)
          ) {
            cmd.alreadyLoggedIn = true
          } else {
            effectiveStatus = 'failed'
            errorText = finalUrlIsGateOrCaptcha
              ? '检测到页面跳入安全验证或登录页，未确认有效登录态，请点击刷新获取二维码'
              : (!trustedNonGateFinalUrl && input.alreadyLoggedIn === true
                ? '登录态复核缺少受信任的平台 HTTPS 落地地址，已拒绝自动解除挂起'
                : (resultSummary || '未获取到有效的二维码截图画面或登录态复核未通过'))
          }
        } else if (rawQr.length > MAX_QR_IMAGE_CHARS) {
          effectiveStatus = 'failed'
          errorText = `远程截图体积超出安全上限（${Math.round(rawQr.length / 1024)} KB），请重新截取`
        } else if (!/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]{20,}$/.test(rawQr)) {
          effectiveStatus = 'failed'
          errorText = '远程截图格式校验未通过'
        } else if (qrPlat) {
          pendingQrSnapshotToPublish = {
            key: `${qrPlat}:${qrSlot}`,
            commandId: cmd.id,
            qrSessionId: cmd.qrSessionId || '',
            qrGenSeq: Number.isFinite(cmd.qrGenSeq) ? cmd.qrGenSeq : allocateNextQrGenSeq(data),
            createdMs: Number(cmd.createdMs) || Date.parse(cmd.createdAt || '') || nowMs,
            ownerAccountId: cmd.createdBy?.id || '',
            platform: qrPlat,
            slot: qrSlot,
            imageDataUrl: rawQr,
            capturedAt: nowIso,
            expiresAt: nowMs + QR_SNAPSHOT_TTL_MS,
          }
          cmd.hasQrSnapshot = true
        }
      }
    }

    // P0-01 & P0-02：核验回执到达时，原二维码必须仍处于未过期、未被销毁且未被新会话取代的有效存活状态；同时显式校验全部 6 项证据及槽位内部一致性
    const liveVerifySnapOk = cmd.command === 'verify_login'
      ? validateLiveQrSnapshotForVerify({
        captureCommandId: cmd.captureCommandId,
        qrSessionId: cmd.qrSessionId,
        platform: qrPlat,
        slot: qrSlot,
        ownerAccountId: cmd.createdBy?.id || '',
        nowMs,
      })
      : false
    const isSupersededVerify = cmd.command === 'verify_login' && (Boolean(cmd.cancelRequestedAt) || !liveVerifySnapOk)
    if (isSupersededVerify) {
      effectiveStatus = 'canceled'
      resultSummary = ''
      errorText = '该核验对应的二维码已过期、已刷新或已关闭，已忽略迟到核验结果'
    }

    const explicitVerifyPlat = typeof input.verifiedPlatform === 'string' ? normalizePlatformKey(input.verifiedPlatform) : ''
    const explicitVerifySlot = typeof input.verifiedSlot === 'string' ? cleanIdentifier(input.verifiedSlot, 40, '') : ''
    const explicitCapId = typeof input.captureCommandId === 'string' ? cleanIdentifier(input.captureCommandId, 80, '') : ''

    let isVerifiedLogin = cmd.command === 'verify_login'
      ? Boolean(
        !isSupersededVerify &&
        liveVerifySnapOk &&
        !hasCommandTargetIdentityConflict &&
        !hasExplicitResetReqConflict &&
        !finalUrlIsGateOrCaptcha &&
        (!reportedFinalUrl || trustedNonGateFinalUrl) &&
        effectiveStatus === 'succeeded' &&
        input.verified === true &&
        Boolean(qrPlat) &&
        explicitVerifyPlat === qrPlat &&
        explicitVerifySlot === qrSlot &&
        Boolean(cmd.captureCommandId) &&
        explicitCapId === cmd.captureCommandId &&
        targetSummaryExplicitOk &&
        Boolean(targetSummaryVerifiedIso) &&
        verifyFreshAgainstPrev
      )
      : undefined
    if (cmd.command === 'verify_login' && effectiveStatus === 'succeeded' && !isVerifiedLogin && !errorText) {
      resultSummary = !verifyFreshAgainstPrev || !targetSummaryVerifiedIso
        ? '核验时间戳早于当前槽位最新拦截或核验失败记录，已拒绝旧核验回执改灯'
        : '核验证据不完整、存在冲突或尚未检测到有效登录态，已保留原二维码与待验证状态'
    }

    cmd.status = effectiveStatus
    cmd.leaseExpiresAt = null
    cmd.finishedAt = nowIso
    cmd.resultSummary = resultSummary
    cmd.error = errorText
    if (typeof input.screenLocked === 'boolean') {
      cmd.screenLocked = input.screenLocked
    }
    if (isVerifiedLogin !== undefined) {
      cmd.verified = isVerifiedLogin
    }

    if (
      !data.worker &&
      (
        input.systemMetrics ||
        input.xhsAccounts ||
        input.host ||
        Object.values(SINGLE_ACCOUNT_META).some(m => Boolean(input[m.workerField]))
      )
    ) {
      data.worker = {
        workerId: cleanIdentifier(input.workerId, 60, 'macmini'),
        name: sanitizeOpsText(input.workerName || 'Mac mini 抓取节点', 60) || 'Mac mini 抓取节点',
        host: sanitizeOpsText(input.host || '', 80),
        state: 'idle',
        lastHeartbeatAt: nowIso,
        nextExpectedHeartbeatAt: null,
        nextScheduledRunAt: null,
        currentTaskId: null,
        currentStep: '',
        lastAlert: '',
        xhsAccounts: {},
      }
    }
    if (data.worker) {
      data.worker.lastHeartbeatAt = nowIso
      data.workerOfflineAck = null
      if (input.host) data.worker.host = sanitizeOpsText(input.host, 80)
      if (input.systemMetrics) {
        data.worker.systemMetrics = normalizeSystemMetrics(input.systemMetrics, data.worker.systemMetrics)
      }
      if (typeof input.screenLocked === 'boolean') {
        data.worker.systemMetrics = {
          ...(data.worker.systemMetrics && typeof data.worker.systemMetrics === 'object' ? data.worker.systemMetrics : {}),
          screenLocked: input.screenLocked,
        }
      }
      if ((!data.worker.workerId || data.worker.workerId === 'macmini') && data.macminiHost && data.worker.systemMetrics) {
        data.macminiHost.systemMetrics = data.worker.systemMetrics
      }
      if (Array.isArray(input.services)) {
        const nextSvcs = normalizeStandbyServices(input.services, data.worker.services)
        if (nextSvcs.length > 0) data.worker.services = nextSvcs
      }
      const isConfirmedCaptureAutoLogin = (cmd.command === 'capture_login_qr' || cmd.command === 'open_platform') &&
        effectiveStatus === 'succeeded' &&
        cmd.alreadyLoggedIn === true &&
        !hasCommandTargetIdentityConflict &&
        !hasExplicitResetReqConflict &&
        trustedNonGateFinalUrl &&
        !finalUrlIsGateOrCaptcha &&
        targetSummaryExplicitOk &&
        Boolean(targetSummaryVerifiedIso) &&
        summaryFreshAgainstPrev &&
        (!prevTargetStateObj?.pendingVerification || !prevTargetStateObj?.resetRequestId)
      const disallowImplicitRecovery = (effectiveStatus !== 'succeeded') ||
        hasExplicitResetReqConflict ||
        hasCommandTargetIdentityConflict ||
        (cmd.command === 'verify_login' && isVerifiedLogin !== true) ||
        (cmd.command === 'capture_login_qr' && !isConfirmedCaptureAutoLogin) ||
        (cmd.command === 'open_platform' && !isConfirmedCaptureAutoLogin) ||
        (cmd.command === 'close_login_tab')
      if (input.xhsAccounts) {
        const prevSlotObj = data.worker.xhsAccounts?.[qrSlot]
        const prevSlotWasBlockedOrPending = Boolean(prevSlotObj?.status === 'blocked' || prevSlotObj?.pendingVerification)
        const prevSlotIncidentStart = safeIsoTime(prevSlotObj?.originalBlockedAt || prevSlotObj?.blockedAt, '')
        const patchedXhsInput = (
          cmd.command === 'verify_login' &&
          isVerifiedLogin === true &&
          verifyResetCycleMatched &&
          qrPlat === 'xiaohongshu' &&
          prevSlotObj?.pendingVerification &&
          prevSlotObj?.resetRequestId &&
          input.xhsAccounts?.[qrSlot] &&
          typeof input.xhsAccounts[qrSlot] === 'object' &&
          !input.xhsAccounts[qrSlot].resetRequestId
        )
          ? {
            ...input.xhsAccounts,
            [qrSlot]: {
              ...input.xhsAccounts[qrSlot],
              resetRequestId: prevSlotObj.resetRequestId,
            },
          }
          : input.xhsAccounts
        const nextXhs = normalizeXhsAccountsMap(patchedXhsInput, data.worker.xhsAccounts, input, qrPlat === 'xiaohongshu' ? qrSlot : '')
        // P0-02 & P0-05 & P1-7 & Round-6/7/8 P1-1：当目标指令未通过严格核验/登录确认或存在请求号/平台/核验槽位冲突或迟到旧核验时，禁止对目标槽位写入状态变更；冲突或迟到旧核验同样禁止推进检测时间
        const isStaleVerifiedReceipt = Boolean(targetSummaryVerifiedIso && !summaryFreshAgainstPrev)
        const hasTargetProbeErrorFlag = Boolean(
          targetSummaryObj?.readError === true ||
          targetSummaryObj?.probeUnknown === true ||
          input.readError === true ||
          input.probeUnknown === true
        )
        if (disallowImplicitRecovery && qrPlat === 'xiaohongshu') {
          const rawTargetSlot = input.xhsAccounts?.[qrSlot] && typeof input.xhsAccounts[qrSlot] === 'object' && !Array.isArray(input.xhsAccounts[qrSlot])
            ? input.xhsAccounts[qrSlot]
            : null
          const trustedTargetChecked = (
            !hasExplicitResetReqConflict &&
            !hasCommandTargetIdentityConflict &&
            !isStaleVerifiedReceipt &&
            !hasTargetProbeErrorFlag &&
            rawTargetSlot &&
            isConsistentRawXhsSlotEntry(qrSlot, rawTargetSlot)
          )
            ? safeIsoTime(rawTargetSlot.checkedAt, '')
            : ''
          if (prevSlotObj) {
            const refreshedCheckedAt = maxIsoTime(prevSlotObj.lastCheckedAt, trustedTargetChecked)
            nextXhs[qrSlot] = {
              ...prevSlotObj,
              ...(refreshedCheckedAt ? { lastCheckedAt: refreshedCheckedAt } : {}),
            }
          } else {
            delete nextXhs[qrSlot]
          }
        } else if ((cmd.command === 'verify_login' && isVerifiedLogin === true || isConfirmedCaptureAutoLogin) && qrPlat === 'xiaohongshu') {
          const xhsAcceptedFreshVerify = Boolean(
            nextXhs[qrSlot]?.status === 'ok' &&
            nextXhs[qrSlot]?.autoRecovered !== true &&
            !nextXhs[qrSlot]?.pendingVerification &&
            targetSummaryVerifiedIso &&
            nextXhs[qrSlot]?._acceptedManualVerifyIso &&
            sameIsoInstant(nextXhs[qrSlot]._acceptedManualVerifyIso, targetSummaryVerifiedIso)
          )
          if (xhsAcceptedFreshVerify) {
            // Round-8 P1-2：事件先后严格仅使用真实核验时间，服务端接收时间独立保存至 lastCommandReceivedAt，严禁用 nowIso 抬高 lastVerifiedOkAt / recoveredAckedAt 吞没中间真实故障
            const verEventAt = maxIsoTime(
              targetSummaryVerifiedIso,
              prevSlotObj?.recoveredAt,
              prevSlotObj?.lastAutoRecoveredAt,
              prevSlotObj?.lastVerifiedOkAt,
            ) || targetSummaryVerifiedIso
            const ackEventAt = maxIsoTime(verEventAt, prevSlotObj?.recoveredAckedAt)
            const rawSlotIn = input.xhsAccounts?.[qrSlot] && typeof input.xhsAccounts[qrSlot] === 'object' ? input.xhsAccounts[qrSlot] : {}
            const xhsNickConflict = hasNicknamePayloadConflict({
              targetPlatform: 'xiaohongshu',
              targetSlot: qrSlot,
              obj: rawSlotIn,
              envelope: input,
            })
            const trustedPrevXhsNick = sanitizeAccountNickname(prevSlotObj?.accountName)
            let preservedXhsNick = trustedPrevXhsNick
            if (!xhsNickConflict) {
              const hasExplicitVerSlot = Boolean(input.verifiedAccountSlot || input.verifiedSlot)
              const verifiedNick = hasExplicitVerSlot
                ? resolveBoundSlotNickname({
                  targetPlatform: 'xiaohongshu',
                  targetSlot: qrSlot,
                  candidateName: input.verifiedAccountName,
                  obj: rawSlotIn,
                  envelope: input,
                })
                : ''
              const slotObjNick = resolveBoundSlotNickname({
                targetPlatform: 'xiaohongshu',
                targetSlot: qrSlot,
                candidateName: rawSlotIn.accountName,
                obj: rawSlotIn,
                envelope: input,
              })
              preservedXhsNick = verifiedNick || slotObjNick || trustedPrevXhsNick
            }
            nextXhs[qrSlot] = {
              status: 'ok',
              lastSuccessAt: maxIsoTime(targetSummaryVerifiedIso, nextXhs[qrSlot]?.lastSuccessAt) || targetSummaryVerifiedIso || nowIso,
              lastCheckedAt: maxIsoTime(targetSummaryVerifiedIso, nextXhs[qrSlot]?.lastCheckedAt) || targetSummaryVerifiedIso || nowIso,
              ...(ackEventAt ? { recoveredAckedAt: ackEventAt } : {}),
              lastVerifiedOkAt: verEventAt,
              lastCommandReceivedAt: nowIso,
              ...(prevSlotObj?.lastAutoRecoveredAt ? { lastAutoRecoveredAt: prevSlotObj.lastAutoRecoveredAt } : {}),
              ...(prevSlotObj?.lastRecoveredFromBlockedAt ? { lastRecoveredFromBlockedAt: prevSlotObj.lastRecoveredFromBlockedAt } : {}),
              ...(preservedXhsNick ? { accountName: preservedXhsNick } : {}),
              ...(Array.isArray(prevSlotObj?.ackedRecoveryKeys) && prevSlotObj.ackedRecoveryKeys.length
                ? { ackedRecoveryKeys: prevSlotObj.ackedRecoveryKeys.slice(-16) }
                : {}),
            }
          } else {
            if (prevSlotObj) nextXhs[qrSlot] = { ...prevSlotObj }
            else delete nextXhs[qrSlot]
            if (cmd.command === 'verify_login') {
              isVerifiedLogin = false
              cmd.verified = false
              cmd.resultSummary = '状态机归一化驳回了过期或冲突的核验回执，已维持当前槽位原状态'
            } else if (cmd.command === 'open_platform' || cmd.command === 'capture_login_qr') {
              cmd.alreadyLoggedIn = false
            }
          }
        }
        data.worker.xhsAccounts = nextXhs
        const nextXhsEval = evaluateXhsAccounts(data.worker.xhsAccounts, data)
        if (nextXhsEval.level !== 'error') {
          data.xhsDualBlockedAck = null
        }
        const newlyRecoveredInCmd = (prevSlotWasBlockedOrPending && qrPlat === 'xiaohongshu' && !disallowImplicitRecovery && nextXhs[qrSlot]?.status === 'ok')
          ? { [qrSlot]: prevSlotIncidentStart }
          : {}
        const rawXhsForSync = (disallowImplicitRecovery && qrPlat === 'xiaohongshu' && input.xhsAccounts && typeof input.xhsAccounts === 'object' && !Array.isArray(input.xhsAccounts))
          ? Object.fromEntries(Object.entries(input.xhsAccounts).filter(([k]) => cleanIdentifier(k, 40, '') !== qrSlot))
          : (disallowImplicitRecovery && qrPlat === 'xiaohongshu' ? null : input.xhsAccounts)
        syncXhsRecoveryWindowsAndAutoResolve(
          data,
          rawXhsForSync,
          nextXhs,
          newlyRecoveredInCmd,
          nowIso,
          '小红书核验恢复自动消红',
        )
      }
      for (const [pKey, meta] of Object.entries(SINGLE_ACCOUNT_META)) {
        if (input[meta.workerField]) {
          const prevAcc = data.worker[meta.workerField]
          const prevAccIncidentStart = safeIsoTime(prevAcc?.originalBlockedAt || prevAcc?.blockedAt, '')
          const rawFieldInput = input[meta.workerField]
          const patchedFieldInput = (
            cmd.command === 'verify_login' &&
            isVerifiedLogin === true &&
            verifyResetCycleMatched &&
            qrPlat === pKey &&
            prevAcc?.pendingVerification &&
            prevAcc?.resetRequestId &&
            rawFieldInput &&
            typeof rawFieldInput === 'object' &&
            !rawFieldInput.resetRequestId
          )
            ? {
              ...rawFieldInput,
              resetRequestId: prevAcc.resetRequestId,
            }
            : rawFieldInput
          const nextAcc = normalizeSinglePlatformAccount(patchedFieldInput, prevAcc, pKey, qrPlat === pKey ? input : null)
          if (disallowImplicitRecovery && qrPlat === pKey) {
            const isStaleSingleReceipt = Boolean(targetSummaryVerifiedIso && !summaryFreshAgainstPrev)
            const hasSingleProbeErrorFlag = Boolean(
              targetSummaryObj?.readError === true ||
              targetSummaryObj?.probeUnknown === true ||
              input.readError === true ||
              input.probeUnknown === true
            )
            const rawFieldObj = rawFieldInput && typeof rawFieldInput === 'object' && !Array.isArray(rawFieldInput) ? rawFieldInput : null
            const rawPlatSlotConsistent = Boolean(
              rawFieldObj &&
              (!rawFieldObj.platform || normalizePlatformKey(rawFieldObj.platform) === pKey) &&
              (!rawFieldObj.verifiedPlatform || normalizePlatformKey(rawFieldObj.verifiedPlatform) === pKey) &&
              (!rawFieldObj.slot || cleanIdentifier(rawFieldObj.slot, 40, '__invalid_slot__') === cleanIdentifier(prevAcc?.slot || qrSlot || 'default', 40, 'default')) &&
              (!rawFieldObj.verifiedSlot || cleanIdentifier(rawFieldObj.verifiedSlot, 40, '__invalid_slot__') === cleanIdentifier(prevAcc?.slot || qrSlot || 'default', 40, 'default'))
            )
            const trustedChecked = (
              !hasExplicitResetReqConflict &&
              !hasCommandTargetIdentityConflict &&
              !isStaleSingleReceipt &&
              !hasSingleProbeErrorFlag &&
              rawPlatSlotConsistent
            )
              ? safeIsoTime(rawFieldObj.checkedAt, '')
              : ''
            if (prevAcc) {
              const refreshedCheckedAt = maxIsoTime(prevAcc.lastCheckedAt, trustedChecked)
              data.worker[meta.workerField] = {
                ...prevAcc,
                ...(refreshedCheckedAt ? { lastCheckedAt: refreshedCheckedAt } : {}),
              }
            }
          } else if ((cmd.command === 'verify_login' && isVerifiedLogin === true || isConfirmedCaptureAutoLogin) && qrPlat === pKey) {
            const singleAcceptedFreshVerify = Boolean(
              nextAcc?.status === 'ok' &&
              nextAcc?.autoRecovered !== true &&
              !nextAcc?.pendingVerification &&
              targetSummaryVerifiedIso &&
              nextAcc?._acceptedManualVerifyIso &&
              sameIsoInstant(nextAcc._acceptedManualVerifyIso, targetSummaryVerifiedIso)
            )
            if (singleAcceptedFreshVerify) {
              const prevSameSl = Boolean(prevAcc && cleanIdentifier(prevAcc.slot || 'default', 40, 'default') === qrSlot)
              const verEventAt = maxIsoTime(
                targetSummaryVerifiedIso,
                prevSameSl ? prevAcc?.recoveredAt : '',
                prevSameSl ? prevAcc?.lastAutoRecoveredAt : '',
                prevSameSl ? prevAcc?.lastVerifiedOkAt : '',
              ) || targetSummaryVerifiedIso
              const ackEventAt = maxIsoTime(verEventAt, prevSameSl ? prevAcc?.recoveredAckedAt : '')
              const rawFieldObj = rawFieldInput && typeof rawFieldInput === 'object' ? rawFieldInput : {}
              // P1-3 & Round-4 P1-4 & Round-5 P1-4：先完整校验全部显式槽位、平台及映射归属；任何冲突均拒绝整批映射与昵称写入，回退至写入前可信旧值
              const trustedPrevSlotNames = extractSlotNicknamesMap(prevAcc, pKey)
              const slotNames = { ...trustedPrevSlotNames }
              const singleCmdNickConflict = hasNicknamePayloadConflict({
                targetPlatform: pKey,
                targetSlot: qrSlot,
                obj: rawFieldObj,
                envelope: input,
              })
              if (!singleCmdNickConflict) {
                if (rawFieldObj.accountNamesBySlot && typeof rawFieldObj.accountNamesBySlot === 'object' && !Array.isArray(rawFieldObj.accountNamesBySlot)) {
                  for (const [slKey, val] of Object.entries(rawFieldObj.accountNamesBySlot)) {
                    const cleanSl = cleanIdentifier(slKey, 40, '')
                    if (!VALID_EGO_SLOTS.has(cleanSl)) continue
                    const nick = sanitizeAccountNickname(val)
                    if (nick) slotNames[cleanSl] = nick
                  }
                }
                const hasExplicitVerSlot = Boolean(input.verifiedAccountSlot || input.verifiedSlot)
                const explicitVerNick = hasExplicitVerSlot
                  ? resolveBoundSlotNickname({
                    targetPlatform: pKey,
                    targetSlot: qrSlot,
                    candidateName: input.verifiedAccountName,
                    obj: rawFieldObj,
                    envelope: input,
                  })
                  : ''
                if (explicitVerNick) {
                  slotNames[qrSlot] = explicitVerNick
                } else {
                  const hasExplicitFieldNickSlot = Boolean(rawFieldObj.accountNameSlot !== undefined && rawFieldObj.accountNameSlot !== '')
                  const directFieldNick = hasExplicitFieldNickSlot
                    ? resolveBoundSlotNickname({
                      targetPlatform: pKey,
                      targetSlot: qrSlot,
                      candidateName: rawFieldObj.accountName,
                      obj: rawFieldObj,
                      envelope: input,
                    })
                    : ''
                  if (directFieldNick) {
                    slotNames[qrSlot] = directFieldNick
                  }
                }
              }
              const preservedNick = slotNames[qrSlot] || ''
              data.worker[meta.workerField] = {
                status: 'ok',
                slot: qrSlot,
                lastCheckedAt: maxIsoTime(targetSummaryVerifiedIso, nextAcc?.lastCheckedAt) || targetSummaryVerifiedIso || nowIso,
                ...(ackEventAt ? { recoveredAckedAt: ackEventAt } : {}),
                lastVerifiedOkAt: verEventAt,
                lastCommandReceivedAt: nowIso,
                ...(prevSameSl && prevAcc?.lastAutoRecoveredAt ? { lastAutoRecoveredAt: prevAcc.lastAutoRecoveredAt } : {}),
                ...(prevSameSl && prevAcc?.lastRecoveredFromBlockedAt ? { lastRecoveredFromBlockedAt: prevAcc.lastRecoveredFromBlockedAt } : {}),
                ...(Object.keys(slotNames).length > 0 ? { accountNamesBySlot: slotNames } : {}),
                ...(preservedNick ? { accountName: preservedNick, accountNameSlot: qrSlot } : {}),
                ...(prevSameSl && Array.isArray(prevAcc?.ackedRecoveryKeys) && prevAcc.ackedRecoveryKeys.length
                  ? { ackedRecoveryKeys: prevAcc.ackedRecoveryKeys.slice(-16) }
                  : {}),
              }
            } else {
              if (prevAcc) data.worker[meta.workerField] = { ...prevAcc }
              else delete data.worker[meta.workerField]
              if (cmd.command === 'verify_login') {
                isVerifiedLogin = false
                cmd.verified = false
                cmd.resultSummary = '状态机归一化驳回了过期或冲突的核验回执，已维持当前槽位原状态'
              } else if (cmd.command === 'open_platform' || cmd.command === 'capture_login_qr') {
                cmd.alreadyLoggedIn = false
              }
            }
          } else {
            data.worker[meta.workerField] = nextAcc
          }
          if (evaluateSinglePlatformAccount(pKey, data.worker[meta.workerField], data).level !== 'error') {
            data[meta.ackField] = null
            if ((prevAcc?.status === 'blocked' || prevAcc?.pendingVerification) && data.worker[meta.workerField]?.status === 'ok') {
              const curPlatSlot = cleanIdentifier(data.worker[meta.workerField]?.slot || qrSlot || 'default', 40, 'default')
              autoResolveCoveredAccountBlockedRuns(data, pKey, nowIso, `${meta.label}核验恢复自动消红`, {
                recoveredSlots: { [curPlatSlot]: prevAccIncidentStart },
                healthySlots: new Set([curPlatSlot]),
                allPlatformSlotsHealthy: true,
              })
            }
          }
        }
      }
    }

    let materializedDeferredClose = false
    if (materializeDeferredCloseLoginTabs(data, list, nowMs, nowIso)) {
      materializedDeferredClose = true
    }
    trimControlCommands(data)
    data.revision = (data.revision || 0) + 1
    await writeJson(monitorPath, data, etag)
    // 任意指令执行结束（含被标记取消的旧截图/旧核验结算）均立即唤醒等待队列，使排队中的下一条同槽指令或补投关页即时执行
    queueMicrotask(() => wakeCommandWaiters())

    // 待持久化成功后再发布或仅销毁与本次核验绑定的对应截图（严禁旧核验误删同槽后续刷出的新图）
    if (pendingQrSnapshotToPublish) {
      storeEphemeralQrSnapshot(pendingQrSnapshotToPublish, nowMs)
    }
    if (cmd.command === 'verify_login' && isVerifiedLogin === true && qrPlat) {
      burnSlotQrSnapshots(qrPlat, qrSlot, nowMs, {
        ...(cmd.createdBy?.id ? { ownerAccountId: cmd.createdBy.id } : {}),
        ...(cmd.captureCommandId ? { onlyCommandId: cmd.captureCommandId } : { maxCapturedAtMs: Date.parse(cmd.createdAt || nowIso) }),
      })
    }

    return { ok: true, command: projectControlCommand(cmd, nowMs) }
  })
}

function isRunCoveredByActiveAccountAlert(run, unresolvedAccountPlatforms) {
  if (!run || !run.hasError || run.acknowledgedAt) return false
  if (run.status !== 'blocked' || unresolvedAccountPlatforms.size === 0) return false
  const pResults = Array.isArray(run.platformResults) ? run.platformResults : []
  const errPlats = pResults
    .filter(pr => pr && (pr.status !== 'ok' || pr.error))
    .map(pr => pr.platform)
    .filter(Boolean)
  const targetPlats = errPlats.length > 0 ? errPlats : (Array.isArray(run.platforms) ? run.platforms : [])
  if (targetPlats.length === 0) return false
  const allBlockedOnly = pResults.length === 0 || pResults.every(pr => !pr || pr.status === 'ok' || pr.status === 'blocked')
  return allBlockedOnly && targetPlats.every(p => unresolvedAccountPlatforms.has(p))
}

function buildUnresolvedAccountPlatformSet(xhsHealth, douyinHealth, bilibiliHealth, xHealth, tiktokHealth, instagramHealth, youtubeHealth = null) {
  const set = new Set()
  if (xhsHealth?.unresolved) set.add('xiaohongshu')
  if (douyinHealth?.unresolved) set.add('douyin')
  if (bilibiliHealth?.unresolved) set.add('bilibili')
  if (xHealth?.unresolved) set.add('x')
  if (tiktokHealth?.unresolved) set.add('tiktok')
  if (instagramHealth?.unresolved) set.add('instagram')
  if (youtubeHealth?.unresolved) set.add('youtube')
  return set
}

function evaluateMacminiHostView(data, workerView, nowMs = Date.now(), config = null) {
  if (!data?.worker?.workerId || data.worker.workerId === 'macmini') {
    return workerView
  }
  const rawMac = data?.macminiHost || data?.standbyHostSnapshots?.macmini || null
  const services = Array.isArray(rawMac?.services) && rawMac.services.length > 0
    ? rawMac.services
    : DEFAULT_PRIMARY_WORKER_SERVICES
  if (!rawMac || !rawMac.lastHeartbeatAt) {
    return {
      workerId: 'macmini',
      name: 'Mac mini',
      host: rawMac?.host || '',
      status: 'never_connected',
      lamp: 'idle',
      lastHeartbeatAt: null,
      systemMetrics: null,
      services,
    }
  }
  const thresholdMinutes = computeWorkerOfflineThresholdMinutes(config)
  const hbMs = Date.parse(rawMac.lastHeartbeatAt)
  const elapsedMs = Number.isFinite(hbMs) ? Math.max(0, nowMs - hbMs) : 0
  const isOffline = Number.isFinite(hbMs) && elapsedMs > thresholdMinutes * 60000
  const systemMetrics = evaluateSystemMetrics(rawMac.systemMetrics)
  return {
    workerId: 'macmini',
    name: 'Mac mini',
    host: rawMac.host || '',
    status: isOffline ? 'offline' : 'online_idle',
    lamp: isOffline ? 'idle' : (systemMetrics?.lamp === 'red' ? 'red' : systemMetrics?.lamp === 'yellow' ? 'yellow' : 'green'),
    lastHeartbeatAt: rawMac.lastHeartbeatAt,
    systemMetrics,
    services,
  }
}

async function formatMonitorView(data, { limit = DEFAULT_Returned_RUNS, nowMs = Date.now(), config = null, actorId = '', actor = null, activeDealsSummary = null } = {}) {
  const canControl = canControlOps(actor)
  const [deviceNodes, spaceInspection] = await Promise.all([
    readDeviceNodesSnapshot(nowMs),
    readSpaceInspectionSnapshot({ canManage: canControl, nowMs }),
  ])
  const runs = Array.isArray(data?.runs) ? data.runs : []
  const overdueAlert = evaluateOverdueAlert(data, nowMs, config)
  const workerState = evaluateWorkerStatus(data, nowMs, config)
  const macminiHost = evaluateMacminiHostView(data, workerState.worker, nowMs, config)
  const xhsHealth = workerState.xhsAccounts
  const douyinHealth = workerState.douyinAccount
  const bilibiliHealth = workerState.bilibiliAccount
  const xHealth = workerState.xAccount
  const tiktokHealth = workerState.tiktokAccount
  const instagramHealth = workerState.instagramAccount
  const youtubeHealth = workerState.youtubeAccount
  const unresolvedAccountPlats = buildUnresolvedAccountPlatformSet(
    xhsHealth, douyinHealth, bilibiliHealth, xHealth, tiktokHealth, instagramHealth, youtubeHealth,
  )
  const unresolvedRunErrors = runs.filter(r =>
    r.hasError && !r.acknowledgedAt && !isRunCoveredByActiveAccountAlert(r, unresolvedAccountPlats)
  ).length
  const unresolvedErrorCount =
    unresolvedRunErrors +
    (overdueAlert.unresolved ? 1 : 0) +
    (workerState.offlineAlert.unresolved ? 1 : 0) +
    (xhsHealth.unresolved ? 1 : 0) +
    (douyinHealth.unresolved ? 1 : 0) +
    (bilibiliHealth.unresolved ? 1 : 0) +
    (xHealth.unresolved ? 1 : 0) +
    (tiktokHealth.unresolved ? 1 : 0) +
    (instagramHealth.unresolved ? 1 : 0) +
    (youtubeHealth.unresolved ? 1 : 0)
  const warningParts = []
  if (xhsHealth.warning) warningParts.push(`小红书双小号：${xhsHealth.summary}`)
  for (const acc of [douyinHealth, bilibiliHealth, xHealth, tiktokHealth, instagramHealth, youtubeHealth]) {
    if (acc?.warning) warningParts.push(`${acc.label}：${acc.summary}`)
  }
  const warningCount = warningParts.length
  const warningSummary = warningParts.join(' · ')
  const latestRun = runs[0] || null
  const latestSuccess = runs.find(r => !r.hasError && r.status === 'ok') || null
  const { serverStatus, storageStatus: baseStorageStatus } = collectServerAndStorageStatus(nowMs)
  const storageStatus = {
    ...baseStorageStatus,
    canManage: canAccessOpsSystemAdmin(actor),
  }

  return {
    revision: (Number(data?.revision) || 0) + (Number(deviceNodes?.revision) || 0) + (Number(spaceInspection?.revision) || 0),
    canControlOps: canControl,
    unresolvedErrorCount,
    hasUnresolvedError: unresolvedErrorCount > 0,
    warningCount,
    hasWarning: warningCount > 0,
    warningSummary,
    lastRunAt: latestRun ? (latestRun.finishedAt || latestRun.startedAt || null) : null,
    lastSuccessAt: latestSuccess ? (latestSuccess.finishedAt || latestSuccess.startedAt || null) : null,
    overdueAlert,
    workerOfflineAlert: workerState.offlineAlert,
    xhsAccountsAlert: xhsHealth,
    douyinAccountAlert: douyinHealth,
    bilibiliAccountAlert: bilibiliHealth,
    xAccountAlert: xHealth,
    tiktokAccountAlert: tiktokHealth,
    instagramAccountAlert: instagramHealth,
    youtubeAccountAlert: youtubeHealth,
    worker: workerState.worker,
    macminiHost,
    standbyWorkers: evaluateStandbyWorkers(data, nowMs),
    toggleCatalog: deviceNodes.toggleCatalog,
    deviceConfigs: deviceNodes.deviceConfigs,
    clientDevices: deviceNodes.clientDevices,
    agentDispatches: deviceNodes.agentDispatches,
    serverStatus,
    storageStatus,
    spaceInspection,
    queue: workerState.queue,
    controlCommands: (Array.isArray(data?.controlCommands) ? data.controlCommands : [])
      .slice(0, MAX_STORED_CONTROL_COMMANDS)
      .map(cmd => projectControlCommand(cmd, nowMs)),
    activeQrSnapshots: listActiveQrSnapshotMeta(nowMs, actorId || actor?.id || ''),
    deploymentMode: 'single-instance',
    ...(config ? { config } : {}),
    ...(activeDealsSummary ? { activeDealsSummary } : {}),
    platforms: buildPlatformSummaries(runs, xhsHealth, douyinHealth, bilibiliHealth, workerState.overseasAccounts),
    publicChannels: buildPublicChannelSummaries(runs),
    jobs: buildJobsSummary(runs, overdueAlert),
    runs: runs.slice(0, Math.max(1, Math.min(200, limit))),
  }
}

export async function findOpsRunById(rawRunId) {
  const cleanId = cleanIdentifier(rawRunId, 120, '')
  if (!cleanId) return null
  const { data } = await readJson(monitorPath, emptyMonitor)
  const runs = Array.isArray(data?.runs) ? data.runs : []
  return runs.find(r => r && r.runId === cleanId) || null
}

const DEFAULT_PRIMARY_WORKER_SERVICES = [
  { id: 'vf-worker', label: '向量森林抓片机器人', status: 'ready', detail: '自动抓取与远程扫码' },
  { id: 'cloudflared-ssh', label: '独立外网通道', status: 'ready', detail: 'macmini-ssh.huangbai.top' },
  { id: 'keepawake', label: '防休眠守护', status: 'ready', detail: '常驻防休眠' },
  { id: 'terminal-autoclose', label: '空闲终端清理', status: 'ready', detail: '10 分钟无操作自动关窗' },
  { id: 'nas-backup', label: '外接盘索引备份', status: 'ready', detail: '每日 03:30 同步总索引' },
  { id: 'tailscale', label: '异地组网直连', status: 'ready', detail: '等待节点上报' },
  { id: 'vf-desktop', label: '向量森林桌面端', status: 'ready', detail: '桌面后台服务' },
]

const DEFAULT_STANDBY_WORKERS = [
  {
    workerId: 'huangremote',
    name: 'MacBook Pro 备用机',
    host: 'huangremote · 100.101.80.100',
    model: '2019 16 寸 MacBook Pro (i7 / 16GB)',
    sshAlias: 'ssh huangremote',
    optionalOnline: true,
    services: [
      { id: 'tailscale', label: '异地组网直连', status: 'ready', detail: '等待首次心跳' },
      { id: 'cloudflared-ssh', label: '独立外网通道', status: 'ready', detail: 'huangremote-ssh.huangbai.top' },
      { id: 'keepawake', label: '防休眠守护', status: 'ready', detail: '插电防休眠' },
      { id: 'terminal-autoclose', label: '空闲终端清理', status: 'ready', detail: '10 分钟自动关窗' },
      { id: 'vf-worker', label: '向量森林抓取程序', status: 'ready', detail: '已预备待命（不抢主队列）' },
      { id: 'aldente', label: '电池锁电保护', status: 'ready', detail: '锁电 60%' },
    ],
  },
]

const STANDBY_OFFLINE_THRESHOLD_MINUTES = 10

function normalizeStandbyServices(rawList, prevList = []) {
  const fallback = Array.isArray(prevList) ? prevList : []
  if (!Array.isArray(rawList)) return fallback
  const allowedStatus = new Set(['running', 'ready', 'stopped', 'warning', 'error'])
  const out = []
  const seen = new Set()
  for (const item of rawList.slice(0, 16)) {
    if (!item || typeof item !== 'object') continue
    const id = cleanIdentifier(item.id || item.label, 48, '')
    const label = sanitizeOpsText(item.label || id, 48)
    if (!id || !label || seen.has(id)) continue
    seen.add(id)
    const rawSt = String(item.status || '').trim().toLowerCase()
    const status = allowedStatus.has(rawSt) ? rawSt : 'ready'
    const detail = sanitizeOpsText(item.detail || '', 120)
    out.push({ id, label, status, detail })
  }
  return out.length > 0 ? out : fallback
}

function evaluateStandbyWorkers(data, nowMs = Date.now()) {
  const storedMap = data?.standbyWorkers && typeof data.standbyWorkers === 'object' ? data.standbyWorkers : {}
  const orderedIds = []
  const defaultsById = new Map()
  for (const preset of DEFAULT_STANDBY_WORKERS) {
    orderedIds.push(preset.workerId)
    defaultsById.set(preset.workerId, preset)
  }
  for (const key of Object.keys(storedMap)) {
    const cleanId = cleanIdentifier(key, 60, '')
    if (cleanId && !orderedIds.includes(cleanId)) orderedIds.push(cleanId)
  }

  return orderedIds.map(workerId => {
    const preset = defaultsById.get(workerId) || {}
    const raw = storedMap[workerId] && typeof storedMap[workerId] === 'object' ? storedMap[workerId] : null
    const systemMetrics = evaluateSystemMetrics(raw?.systemMetrics)
    const services = Array.isArray(raw?.services) && raw.services.length > 0
      ? raw.services
      : (Array.isArray(preset.services) ? preset.services : [])
    const name = raw?.name || preset.name || workerId
    const host = raw?.host || preset.host || ''
    const model = raw?.model || preset.model || ''
    const sshAlias = raw?.sshAlias || preset.sshAlias || ''
    const optionalOnline = raw?.optionalOnline !== false
    const lastHeartbeatAt = raw?.lastHeartbeatAt || null

    if (!lastHeartbeatAt) {
      return {
        workerId,
        name,
        host,
        model,
        sshAlias,
        role: 'standby',
        optionalOnline,
        status: 'offline',
        lamp: 'idle',
        online: false,
        lastHeartbeatAt: null,
        minutesSinceHeartbeat: null,
        systemMetrics: null,
        services,
      }
    }

    const hbMs = Date.parse(lastHeartbeatAt)
    const elapsedMs = Number.isFinite(hbMs) ? Math.max(0, nowMs - hbMs) : 0
    const minutesSince = Math.floor(elapsedMs / 60000)
    const thresholdMin = Math.max(STANDBY_OFFLINE_THRESHOLD_MINUTES, Number(raw?.offlineThresholdMinutes) || STANDBY_OFFLINE_THRESHOLD_MINUTES)
    const isOffline = !Number.isFinite(hbMs) || elapsedMs > thresholdMin * 60000
    const status = isOffline ? 'offline' : 'online_standby'
    const lamp = isOffline
      ? 'idle'
      : systemMetrics?.lamp === 'red' || systemMetrics?.lamp === 'yellow'
        ? 'yellow'
        : 'green'

    return {
      workerId,
      name,
      host,
      model,
      sshAlias,
      role: 'standby',
      optionalOnline,
      status,
      lamp,
      online: !isOffline,
      lastHeartbeatAt,
      minutesSinceHeartbeat: minutesSince,
      systemMetrics,
      services,
    }
  })
}

export async function standbyWorkerHeartbeat(input = {}, nowMs = Date.now()) {
  const nowIso = new Date(nowMs).toISOString()
  return queueMonitorWrite(async () => {
    const { data, etag } = await readJson(monitorPath, emptyMonitor, true)
    if (!data.standbyWorkers || typeof data.standbyWorkers !== 'object') {
      data.standbyWorkers = {}
    }
    const workerId = cleanIdentifier(input.workerId || 'huangremote', 60, 'huangremote')
    const prev = data.standbyWorkers[workerId] && typeof data.standbyWorkers[workerId] === 'object'
      ? data.standbyWorkers[workerId]
      : {}
    const preset = DEFAULT_STANDBY_WORKERS.find(p => p.workerId === workerId) || {}
    const name = sanitizeOpsText(input.name || input.workerName || prev.name || preset.name || workerId, 60) || workerId
    const host = sanitizeOpsText(input.host || prev.host || preset.host || '', 100)
    const model = sanitizeOpsText(input.model || prev.model || preset.model || '', 80)
    const sshAlias = sanitizeOpsText(input.sshAlias || prev.sshAlias || preset.sshAlias || '', 80)
    const systemMetrics = normalizeSystemMetrics(input.systemMetrics, prev.systemMetrics)
    const services = normalizeStandbyServices(input.services, prev.services || preset.services || [])
    const nextSecRaw = Number(input.nextHeartbeatInSeconds)
    const nextSec = Number.isFinite(nextSecRaw) && nextSecRaw >= 30 && nextSecRaw <= 3600 ? Math.floor(nextSecRaw) : 120
    const offlineThresholdMinutes = Math.max(STANDBY_OFFLINE_THRESHOLD_MINUTES, Math.ceil((nextSec * 3.5) / 60))

    data.standbyWorkers[workerId] = {
      workerId,
      name,
      host,
      model,
      sshAlias,
      role: 'standby',
      optionalOnline: input.optionalOnline !== false,
      lastHeartbeatAt: nowIso,
      offlineThresholdMinutes,
      ...(systemMetrics ? { systemMetrics } : {}),
      services,
    }

    // 控制备用节点总数，防止被脏数据无限膨胀
    const allKeys = Object.keys(data.standbyWorkers)
    if (allKeys.length > 12) {
      const sorted = allKeys.sort((a, b) =>
        (data.standbyWorkers[b]?.lastHeartbeatAt || '').localeCompare(data.standbyWorkers[a]?.lastHeartbeatAt || '')
      )
      for (const dropKey of sorted.slice(12)) {
        if (!DEFAULT_STANDBY_WORKERS.some(p => p.workerId === dropKey)) {
          delete data.standbyWorkers[dropKey]
        }
      }
    }

    data.revision = (data.revision || 0) + 1
    await writeJson(monitorPath, data, etag)
    const standbyWorkers = evaluateStandbyWorkers(data, nowMs)
    const current = standbyWorkers.find(item => item.workerId === workerId) || null
    const desiredToggles = await readDutyDesiredToggles(workerId).catch(() => null)
    return {
      ok: true,
      serverTime: nowIso,
      standbyWorker: current,
      standbyWorkers,
      ...(desiredToggles ? { desiredToggles } : {}),
    }
  })
}

export async function readOpsMonitor(options = {}) {
  if (!cloud && isTosEnabled()) {
    const dataDir = resolveDataDirectory()
    const cal = tosBackupCalibrationState.get(dataDir)
    const nowMs = Date.now()
    const needsSync = !cal ||
      (cal.status === 'synced'
        ? (nowMs - cal.lastSyncedAt) >= TOS_BACKUP_CALIBRATE_TTL_MS
        : (nowMs - (cal.lastAttemptAt || 0)) >= TOS_BACKUP_ERROR_RETRY_MS)
    if (needsSync) {
      await Promise.race([
        calibrateTosDatabaseBackups(dataDir),
        new Promise(r => setTimeout(r, 1500)),
      ]).catch(() => {})
    }
  }
  const [{ data }, config, dealsRes] = await Promise.all([
    readJson(monitorPath, emptyMonitor),
    readWeeklyHotConfig(),
    readDeals().catch(() => ({ items: [] })),
  ])
  const curWindowDays = config?.aiCuration?.dealWindowDays || DEFAULT_AI_CURATION.dealWindowDays
  const activeDeals = collectActiveDealsForCuration(dealsRes?.items || [], curWindowDays, Date.now())
  const activeDealsSummary = {
    enabled: config?.aiCuration?.linkActiveDeals !== false,
    windowDays: curWindowDays,
    count: activeDeals.length,
    items: activeDeals.map(d => ({
      id: d.id,
      client: d.client,
      title: d.title,
      status: d.status,
      deliveryDate: d.deliveryDate,
      hasBrief: d.hasBrief,
    })),
  }
  return await formatMonitorView(data, { ...options, config, activeDealsSummary })
}

export async function readOpsAlertSummary(nowMs = Date.now()) {
  const [{ data }, config] = await Promise.all([
    readJson(monitorPath, emptyMonitor),
    readWeeklyHotConfig(),
  ])
  const runs = Array.isArray(data?.runs) ? data.runs : []
  const overdueAlert = evaluateOverdueAlert(data, nowMs, config)
  const workerState = evaluateWorkerStatus(data, nowMs, config)
  const xhsHealth = workerState.xhsAccounts
  const douyinHealth = workerState.douyinAccount
  const bilibiliHealth = workerState.bilibiliAccount
  const xHealth = workerState.xAccount
  const tiktokHealth = workerState.tiktokAccount
  const instagramHealth = workerState.instagramAccount
  const youtubeHealth = workerState.youtubeAccount
  const unresolvedAccountPlats = buildUnresolvedAccountPlatformSet(
    xhsHealth, douyinHealth, bilibiliHealth, xHealth, tiktokHealth, instagramHealth, youtubeHealth,
  )
  const unresolvedRunErrors = runs.filter(r =>
    r.hasError && !r.acknowledgedAt && !isRunCoveredByActiveAccountAlert(r, unresolvedAccountPlats)
  ).length
  const unresolvedErrorCount =
    unresolvedRunErrors +
    (overdueAlert.unresolved ? 1 : 0) +
    (workerState.offlineAlert.unresolved ? 1 : 0) +
    (xhsHealth.unresolved ? 1 : 0) +
    (douyinHealth.unresolved ? 1 : 0) +
    (bilibiliHealth.unresolved ? 1 : 0) +
    (xHealth.unresolved ? 1 : 0) +
    (tiktokHealth.unresolved ? 1 : 0) +
    (instagramHealth.unresolved ? 1 : 0) +
    (youtubeHealth.unresolved ? 1 : 0)
  const warningParts = []
  if (xhsHealth.warning) warningParts.push(`小红书双小号：${xhsHealth.summary}`)
  for (const acc of [douyinHealth, bilibiliHealth, xHealth, tiktokHealth, instagramHealth, youtubeHealth]) {
    if (acc?.warning) warningParts.push(`${acc.label}：${acc.summary}`)
  }
  const warningCount = warningParts.length
  return {
    unresolvedErrorCount,
    hasUnresolvedError: unresolvedErrorCount > 0,
    warningCount,
    hasWarning: warningCount > 0,
    warningSummary: warningParts.join(' · '),
  }
}

export async function acknowledgeOpsErrors(input = {}, actor, nowMs = Date.now()) {
  if (!actor?.id) fail('请先登录账号', 401)
  const ackAll = Boolean(input?.all)
  const targetIds = new Set([
    ...(typeof input?.runId === 'string' && input.runId.trim() ? [input.runId.trim()] : []),
    ...(Array.isArray(input?.runIds) ? input.runIds.filter(v => typeof v === 'string' && v.trim()).map(v => v.trim()) : []),
  ])
  if (!ackAll && targetIds.size === 0) {
    fail('请指定要处理的 runId 或选择全部标为已处理')
  }
  const nowIso = new Date(nowMs).toISOString()
  const operator = { id: actor.id, name: actor.name }
  const config = await readWeeklyHotConfig()

  return queueMonitorWrite(async () => {
    const { data, etag } = await readJson(monitorPath, emptyMonitor, true)
    data.runs = Array.isArray(data.runs) ? data.runs : []
    const overdue = evaluateOverdueAlert(data, nowMs, config)
    const workerState = evaluateWorkerStatus(data, nowMs, config)
    const xhsHealth = workerState.xhsAccounts
    const douyinHealth = workerState.douyinAccount
    let changed = 0

    for (const run of data.runs) {
      if (!run.hasError || run.acknowledgedAt) continue
      if (ackAll || targetIds.has(run.runId)) {
        run.acknowledgedAt = nowIso
        run.acknowledgedBy = operator
        changed++
      }
    }

    if (overdue.active && (ackAll || targetIds.has(OVERDUE_RUN_ID))) {
      if (overdue.unresolved) changed++
      data.overdueAck = {
        referenceIso: overdue.lastReferenceAt,
        acknowledgedAt: nowIso,
        acknowledgedBy: operator,
      }
    }

    if (workerState.offlineAlert.active && (ackAll || targetIds.has(WORKER_OFFLINE_RUN_ID))) {
      if (workerState.offlineAlert.unresolved) changed++
      data.workerOfflineAck = {
        lastHeartbeatAt: workerState.offlineAlert.lastHeartbeatAt,
        acknowledgedAt: nowIso,
        acknowledgedBy: operator,
      }
    }

    const ackedPlatforms = new Set()
    if (xhsHealth.level === 'error' && (ackAll || targetIds.has(XHS_DUAL_BLOCKED_RUN_ID))) {
      if (xhsHealth.unresolved) changed++
      ackedPlatforms.add('xiaohongshu')
      data.xhsDualBlockedAck = {
        fingerprint: xhsHealth.fingerprint,
        acknowledgedAt: nowIso,
        acknowledgedBy: operator,
      }
    }

    for (const [pKey, meta] of Object.entries(SINGLE_ACCOUNT_META)) {
      const pHealth = workerState[meta.workerField]
      if (pHealth?.level === 'error' && (ackAll || targetIds.has(meta.runId))) {
        if (pHealth.unresolved) changed++
        ackedPlatforms.add(pKey)
        data[meta.ackField] = {
          fingerprint: pHealth.fingerprint,
          acknowledgedAt: nowIso,
          acknowledgedBy: operator,
        }
      }
    }

    if (ackedPlatforms.size > 0 && !ackAll) {
      for (const run of data.runs) {
        if (!run.hasError || run.acknowledgedAt) continue
        if (isRunCoveredByActiveAccountAlert(run, ackedPlatforms)) {
          run.acknowledgedAt = nowIso
          run.acknowledgedBy = operator
        }
      }
    }

    if (changed > 0) {
      data.revision = (data.revision || 0) + 1
      await writeJson(monitorPath, data, etag)
    }
    return {
      ...(await formatMonitorView(data, { nowMs, config, actorId: actor.id, actor })),
      acknowledgedCount: changed,
    }
  })
}
