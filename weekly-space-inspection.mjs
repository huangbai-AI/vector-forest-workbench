import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { fail, readJson, storagePrefix, writeJson } from './storage.mjs'

const execFileAsync = promisify(execFile)
const __dirname = dirname(fileURLToPath(import.meta.url))
const INSPECTOR_SCRIPT_PATH = join(__dirname, 'scripts', 'vf-space-cleanup-inspector.py')
const spaceInspectionPath = storagePrefix + 'ops-space-inspection.json'

const SHANGHAI_OFFSET_MS = 8 * 3600 * 1000
const MAX_STORED_SPACE_RUNS = 16
const WEEKLY_CATCHUP_WINDOW_MS = 36 * 3600 * 1000
const REMOTE_REQUEST_TTL_MS = 15 * 60 * 1000

export const ALLOWED_SAFE_CACHE_TARGETS = new Set(['jianying_cache', 'app_cache'])
export const DAY_OF_WEEK_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

export const DEFAULT_SPACE_INSPECTION_CONFIG = {
  enabled: true,
  dayOfWeek: 0, // 默认每周日
  runTime: '22:00', // 默认晚间 22:00
  autoCleanSafeCache: false,
  largeFileThresholdMb: 500,
  diskWarnFreeGb: 30,
  feishuWarnPercent: 80,
}

const emptySpaceInspection = () => ({
  revision: 0,
  config: { ...DEFAULT_SPACE_INSPECTION_CONFIG },
  lastScheduledSlotKey: '',
  pendingRemoteRequest: null,
  runs: [],
})

let spaceWriteChain = Promise.resolve()
let activeLocalExecution = null
let schedulerTimer = null

function queueSpaceWrite(task) {
  const next = spaceWriteChain.then(task, task)
  spaceWriteChain = next.catch(() => {})
  return next
}

function sanitizeText(raw, maxLen = 280) {
  if (raw === null || raw === undefined) return ''
  return String(raw)
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen)
}

function clampInt(raw, min, max, fallback) {
  const n = typeof raw === 'number' ? raw : (typeof raw === 'string' && raw.trim() ? Number(raw) : NaN)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

export function normalizeSpaceInspectionConfig(raw = {}, prev = DEFAULT_SPACE_INSPECTION_CONFIG) {
  const base = { ...DEFAULT_SPACE_INSPECTION_CONFIG, ...(prev && typeof prev === 'object' ? prev : {}) }
  if (!raw || typeof raw !== 'object') return base
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : Boolean(base.enabled)
  const dayOfWeek = clampInt(raw.dayOfWeek, 0, 6, base.dayOfWeek)
  let runTime = base.runTime
  if (typeof raw.runTime === 'string' && /^\d{1,2}:\d{2}$/.test(raw.runTime.trim())) {
    const [hhRaw, mmRaw] = raw.runTime.trim().split(':').map(Number)
    if (hhRaw >= 0 && hhRaw <= 23 && mmRaw >= 0 && mmRaw <= 59) {
      runTime = `${String(hhRaw).padStart(2, '0')}:${String(mmRaw).padStart(2, '0')}`
    }
  }
  const autoCleanSafeCache = typeof raw.autoCleanSafeCache === 'boolean'
    ? raw.autoCleanSafeCache
    : Boolean(base.autoCleanSafeCache)
  const largeFileThresholdMb = clampInt(raw.largeFileThresholdMb, 10, 20480, base.largeFileThresholdMb)
  const diskWarnFreeGb = clampInt(raw.diskWarnFreeGb, 5, 500, base.diskWarnFreeGb)
  const feishuWarnPercent = clampInt(raw.feishuWarnPercent, 50, 99, base.feishuWarnPercent)
  return {
    enabled,
    dayOfWeek,
    runTime,
    autoCleanSafeCache,
    largeFileThresholdMb,
    diskWarnFreeGb,
    feishuWarnPercent,
  }
}

function parseRunTimeParts(runTime = '22:00') {
  const m = /^(\d{2}):(\d{2})$/.exec(String(runTime || '22:00'))
  if (!m) return { hour: 22, minute: 0 }
  return { hour: Number(m[1]), minute: Number(m[2]) }
}

function shanghaiSlotToEpochMs(year, monthIndex, day, hour, minute) {
  return Date.UTC(year, monthIndex, day, hour, minute, 0, 0) - SHANGHAI_OFFSET_MS
}

function formatSlotKeyFromShanghaiEpoch(epochMs) {
  const sh = new Date(epochMs + SHANGHAI_OFFSET_MS)
  const y = sh.getUTCFullYear()
  const mo = String(sh.getUTCMonth() + 1).padStart(2, '0')
  const d = String(sh.getUTCDate()).padStart(2, '0')
  const hh = String(sh.getUTCHours()).padStart(2, '0')
  const mm = String(sh.getUTCMinutes()).padStart(2, '0')
  return `${y}-${mo}-${d}T${hh}:${mm}`
}

export function computeWeeklySpaceSchedule(rawConfig = {}, lastScheduledSlotKey = '', nowMs = Date.now()) {
  const config = normalizeSpaceInspectionConfig(rawConfig)
  const { hour, minute } = parseRunTimeParts(config.runTime)
  const scheduleLabel = `每周${DAY_OF_WEEK_LABELS[config.dayOfWeek]?.slice(1) || '日'} ${config.runTime}`
  if (!config.enabled) {
    return {
      enabled: false,
      scheduleLabel,
      due: false,
      dueSlotKey: '',
      nextScheduledAt: null,
    }
  }

  const shNow = new Date(nowMs + SHANGHAI_OFFSET_MS)
  const curDow = shNow.getUTCDay()
  const year = shNow.getUTCFullYear()
  const monthIdx = shNow.getUTCMonth()
  const date = shNow.getUTCDate()

  // 计算本周目标星期几对应的北京时间时刻
  const diffDays = config.dayOfWeek - curDow
  const thisWeekEpochMs = shanghaiSlotToEpochMs(year, monthIdx, date + diffDays, hour, minute)
  const candidatePastEpochMs = thisWeekEpochMs <= nowMs
    ? thisWeekEpochMs
    : thisWeekEpochMs - 7 * 24 * 3600 * 1000
  const candidatePastSlotKey = formatSlotKeyFromShanghaiEpoch(candidatePastEpochMs)

  const elapsedSinceSlot = nowMs - candidatePastEpochMs
  const due = elapsedSinceSlot >= 0 &&
    elapsedSinceSlot <= WEEKLY_CATCHUP_WINDOW_MS &&
    candidatePastSlotKey !== String(lastScheduledSlotKey || '')

  const nextEpochMs = due
    ? candidatePastEpochMs
    : (thisWeekEpochMs > nowMs ? thisWeekEpochMs : thisWeekEpochMs + 7 * 24 * 3600 * 1000)

  return {
    enabled: true,
    scheduleLabel,
    due,
    dueSlotKey: due ? candidatePastSlotKey : '',
    nextScheduledAt: new Date(nextEpochMs).toISOString(),
  }
}

export function canExecuteSpaceInspectionLocally() {
  if (process.env.VF_FORCE_REMOTE_SPACE_INSPECT === '1') return false
  if (process.env.VF_SPACE_SCAN_ROOT && String(process.env.VF_SPACE_SCAN_ROOT).trim()) return true
  return process.platform === 'darwin'
}

function normalizeCategories(rawCats) {
  if (!Array.isArray(rawCats)) return []
  return rawCats.slice(0, 8).map(cat => {
    const key = sanitizeText(cat?.key, 48)
    const cleanPolicy = ['safe_whitelist', 'protected', 'manual_review'].includes(cat?.cleanPolicy)
      ? cat.cleanPolicy
      : 'manual_review'
    const items = Array.isArray(cat?.items)
      ? cat.items.slice(0, 15).map(it => ({
        name: sanitizeText(it?.name, 140) || '未命名项',
        path: sanitizeText(it?.path, 260),
        sizeBytes: Math.max(0, Number(it?.sizeBytes) || 0),
        fileCount: Number.isFinite(Number(it?.fileCount)) ? Math.max(0, Math.round(Number(it.fileCount))) : undefined,
        updatedAt: sanitizeText(it?.updatedAt, 40) || undefined,
        cleanPolicy: ['safe_whitelist', 'protected', 'manual_review'].includes(it?.cleanPolicy)
          ? it.cleanPolicy
          : cleanPolicy,
        isRawMedia: Boolean(it?.isRawMedia),
        note: sanitizeText(it?.note, 180),
      }))
      : []
    return {
      key,
      label: sanitizeText(cat?.label || key, 80),
      cleanPolicy,
      canCleanNow: Boolean(cat?.canCleanNow && ALLOWED_SAFE_CACHE_TARGETS.has(key)),
      sizeBytes: Math.max(0, Number(cat?.sizeBytes) || 0),
      reclaimableBytes: ALLOWED_SAFE_CACHE_TARGETS.has(key) ? Math.max(0, Number(cat?.reclaimableBytes) || 0) : 0,
      percentOfDisk: Number.isFinite(Number(cat?.percentOfDisk)) ? Math.max(0, Math.round(Number(cat.percentOfDisk) * 100) / 100) : 0,
      summary: sanitizeText(cat?.summary, 200),
      items,
    }
  })
}

function normalizeFeishuSnapshot(rawFeishu, prevFeishu = null) {
  if (!rawFeishu || typeof rawFeishu !== 'object') return prevFeishu || null
  const authStatus = ['ok', 'needs_auth', 'keychain_locked', 'cli_missing', 'error'].includes(rawFeishu.authStatus)
    ? rawFeishu.authStatus
    : 'error'
  const rawUser = rawFeishu.userQuota && typeof rawFeishu.userQuota === 'object' ? rawFeishu.userQuota : null
  const userUsed = rawUser ? Math.max(0, Number(rawUser.usedBytes) || 0) : 0
  const rawLimitVal = rawUser ? Number(rawUser.limitBytes) : 0
  const userUnlimited = Boolean(rawUser?.unlimited) || !Number.isFinite(rawLimitVal) || rawLimitVal <= 0 || rawLimitVal >= 1e16
  const userLimit = userUnlimited ? null : Math.round(rawLimitVal)
  const userPct = userLimit
    ? Math.round((userUsed / userLimit) * 1000) / 10
    : (rawUser && !userUnlimited && Number.isFinite(Number(rawUser.usedPercent)) ? Math.round(Number(rawUser.usedPercent) * 10) / 10 : null)
  const rawTenant = rawFeishu.tenantQuota && typeof rawFeishu.tenantQuota === 'object' ? rawFeishu.tenantQuota : {}
  const bizBreakdown = Array.isArray(rawFeishu.bizBreakdown)
    ? rawFeishu.bizBreakdown.slice(0, 8).map(b => ({
      key: sanitizeText(b?.key, 32) || 'other',
      label: sanitizeText(b?.label, 48) || '其他',
      usedBytes: Math.max(0, Number(b?.usedBytes) || 0),
      unlimited: Boolean(b?.unlimited),
      readOnly: b?.key !== 'ccm',
      note: sanitizeText(b?.note, 160),
    }))
    : []
  const candidates = Array.isArray(rawFeishu.candidates)
    ? rawFeishu.candidates.slice(0, 20).map(c => ({
      token: sanitizeText(c?.token, 80),
      title: sanitizeText(c?.title, 160) || '未命名文档',
      location: sanitizeText(c?.location, 180) || '我的云空间',
      url: sanitizeText(c?.url, 320),
      docType: sanitizeText(c?.docType, 32) || 'docx',
      sizeBytes: typeof c?.sizeBytes === 'number' && Number.isFinite(c.sizeBytes) && c.sizeBytes >= 0
        ? Math.round(c.sizeBytes)
        : null,
      sizeNote: sanitizeText(c?.sizeNote, 180),
      suggestedMode: sanitizeText(c?.suggestedMode, 100) || '离线归档后核验原件',
      backupStatus: sanitizeText(c?.backupStatus, 120) || '待选定本地备份盘并校验 SHA-256',
      blocker: sanitizeText(c?.blocker, 200) || '只读盘点候选，需备份核验后再人工处理',
    }))
    : []

  return {
    authStatus,
    statusMessage: sanitizeText(rawFeishu.statusMessage, 240),
    accountName: sanitizeText(rawFeishu.accountName, 80),
    openId: sanitizeText(rawFeishu.openId, 80),
    tenantQuota: {
      isExceeded: typeof rawTenant.isExceeded === 'boolean' ? rawTenant.isExceeded : null,
      statusLabel: sanitizeText(rawTenant.statusLabel, 140) || '组织总量与个人用量分开统计',
      note: sanitizeText(rawTenant.note, 180) || '不把个人用量当作组织总用量',
    },
    userQuota: rawUser
      ? {
        usedBytes: userUsed,
        limitBytes: userLimit,
        unlimited: userUnlimited,
        usedPercent: userPct,
        quotaType: clampInt(rawUser.quotaType, 0, 10, 0),
      }
      : null,
    ...(rawFeishu.departmentQuota && typeof rawFeishu.departmentQuota === 'object'
      ? {
        departmentQuota: {
          usedBytes: Math.max(0, Number(rawFeishu.departmentQuota.usedBytes) || 0),
          limitBytes: Number(rawFeishu.departmentQuota.limitBytes) > 0
            ? Math.round(Number(rawFeishu.departmentQuota.limitBytes))
            : null,
        },
      }
      : {}),
    bizBreakdown,
    candidates,
  }
}

function normalizeCleanupResult(rawClean) {
  if (!rawClean || typeof rawClean !== 'object') return null
  const targets = Array.isArray(rawClean.targets)
    ? rawClean.targets.map(t => sanitizeText(t, 40)).filter(t => ALLOWED_SAFE_CACHE_TARGETS.has(t))
    : []
  return {
    cleanedAt: sanitizeText(rawClean.cleanedAt, 40) || new Date().toISOString(),
    targets,
    jianyingRunning: Boolean(rawClean.jianyingRunning),
    freedBytes: Math.max(0, Number(rawClean.freedBytes) || 0),
    removedEntries: Math.max(0, Math.round(Number(rawClean.removedEntries) || 0)),
    skippedReasons: Array.isArray(rawClean.skippedReasons)
      ? rawClean.skippedReasons.map(s => sanitizeText(s, 180)).filter(Boolean).slice(0, 6)
      : [],
    details: Array.isArray(rawClean.details)
      ? rawClean.details.slice(0, 16).map(d => ({
        target: sanitizeText(d?.target, 40),
        name: sanitizeText(d?.name, 100),
        path: sanitizeText(d?.path, 220),
        freedBytes: Math.max(0, Number(d?.freedBytes) || 0),
        removedEntries: Math.max(0, Math.round(Number(d?.removedEntries) || 0)),
      }))
      : [],
  }
}

function normalizeRunRecord(rawPayload, meta = {}, prevLatestRun = null) {
  const nowIso = meta.finishedAt || sanitizeText(rawPayload?.inspectedAt, 40) || new Date().toISOString()
  const rawDisk = rawPayload?.disk && typeof rawPayload.disk === 'object' ? rawPayload.disk : {}
  const totalBytes = Math.max(0, Number(rawDisk.totalBytes) || 0)
  const freeBytes = Math.max(0, Number(rawDisk.freeBytes) || 0)
  const usedBytes = totalBytes > 0 ? Math.max(0, totalBytes - freeBytes) : Math.max(0, Number(rawDisk.usedBytes) || 0)
  const usedPercent = totalBytes > 0
    ? Math.round((usedBytes / totalBytes) * 1000) / 10
    : (Number.isFinite(Number(rawDisk.usedPercent)) ? Math.round(Number(rawDisk.usedPercent) * 10) / 10 : 0)

  const categories = normalizeCategories(rawPayload?.categories)
  const reclaimableSafeBytes = categories.reduce((sum, c) => sum + (c.reclaimableBytes || 0), 0)
  const nonDownloadLargeBytes = (categories.find(c => c.key === 'large_files')?.items || [])
    .filter(it => !String(it?.path || '').startsWith('~/Downloads/'))
    .reduce((sum, it) => sum + (it.sizeBytes || 0), 0)
  const protectedAndReviewBytes = categories
    .filter(c => !ALLOWED_SAFE_CACHE_TARGETS.has(c.key) && c.key !== 'large_files')
    .reduce((sum, c) => sum + (c.sizeBytes || 0), 0) +
    nonDownloadLargeBytes +
    categories
      .filter(c => ALLOWED_SAFE_CACHE_TARGETS.has(c.key))
      .reduce((sum, c) => sum + Math.max(0, (c.sizeBytes || 0) - (c.reclaimableBytes || 0)), 0)

  // 若本次仅执行了本地缓存清理（mode === 'clean'），沿用上一次体检中的飞书只读盘点快照
  const feishu = normalizeFeishuSnapshot(rawPayload?.feishu, prevLatestRun?.feishu || null)
  const cleanupResult = normalizeCleanupResult(rawPayload?.cleanupResult)

  return {
    id: sanitizeText(meta.runId, 64) || `sp-${randomUUID().slice(0, 8)}`,
    trigger: ['scheduled', 'manual', 'clean'].includes(meta.trigger) ? meta.trigger : 'manual',
    slotKey: sanitizeText(meta.slotKey, 32) || '',
    triggeredBy: sanitizeText(meta.triggeredBy, 64) || '系统定时巡检',
    inspectedAt: nowIso,
    durationMs: Math.max(1, Math.round(Number(rawPayload?.durationMs) || 1)),
    host: sanitizeText(rawPayload?.host, 100) || prevLatestRun?.host || '',
    jianyingRunning: Boolean(rawPayload?.jianyingRunning),
    jianyingDedupedAliases: Array.isArray(rawPayload?.jianyingDedupedAliases)
      ? rawPayload.jianyingDedupedAliases.slice(0, 4).map(a => ({
        aliasPath: sanitizeText(a?.aliasPath, 200),
        canonicalPath: sanitizeText(a?.canonicalPath, 200),
      }))
      : [],
    disk: {
      totalBytes,
      freeBytes,
      usedBytes,
      usedPercent,
      reclaimableSafeBytes,
      protectedAndReviewBytes,
    },
    categories,
    feishu,
    ...(cleanupResult ? { cleanupResult } : {}),
  }
}

function compactHistoricalRun(run, index) {
  if (index === 0) return run
  return {
    id: run.id,
    trigger: run.trigger,
    slotKey: run.slotKey || '',
    triggeredBy: run.triggeredBy,
    inspectedAt: run.inspectedAt,
    durationMs: run.durationMs,
    host: run.host,
    jianyingRunning: Boolean(run.jianyingRunning),
    disk: run.disk,
    feishuSummary: run.feishu
      ? {
        authStatus: run.feishu.authStatus,
        isTenantExceeded: run.feishu.tenantQuota?.isExceeded ?? null,
        userUsedBytes: run.feishu.userQuota?.usedBytes ?? null,
        userLimitBytes: run.feishu.userQuota?.limitBytes ?? null,
        userUsedPercent: run.feishu.userQuota?.usedPercent ?? null,
        candidateCount: Array.isArray(run.feishu.candidates) ? run.feishu.candidates.length : 0,
      }
      : null,
    ...(run.cleanupResult ? { cleanupResult: run.cleanupResult } : {}),
  }
}

async function runPythonSpaceInspector({ mode = 'inspect', targets = [], autoCleanSafeCache = false, largeFileThresholdMb = 500 } = {}) {
  const args = [INSPECTOR_SCRIPT_PATH, '--mode', mode, '--large-file-mb', String(largeFileThresholdMb)]
  if (mode === 'clean') {
    args.push('--targets', targets.join(','))
  } else if (autoCleanSafeCache) {
    args.push('--auto-clean-safe')
  }
  const { stdout } = await execFileAsync('python3', args, {
    timeout: 45_000,
    maxBuffer: 8 * 1024 * 1024,
    env: process.env,
  })
  const parsed = JSON.parse(String(stdout || '').trim())
  if (!parsed || parsed.ok !== true) {
    throw new Error(parsed?.error || '空间巡检脚本未返回有效结果')
  }
  return parsed
}

function pruneExpiredRemoteRequest(data, nowMs = Date.now()) {
  const req = data?.pendingRemoteRequest
  if (!req || typeof req !== 'object') return null
  const reqMs = Date.parse(req.requestedAt || '')
  if (!Number.isFinite(reqMs) || nowMs - reqMs > REMOTE_REQUEST_TTL_MS) {
    data.pendingRemoteRequest = null
    return null
  }
  return req
}

export function evaluateSpaceInspectionView(rawData, { canManage = false, nowMs = Date.now() } = {}) {
  const data = rawData && typeof rawData === 'object' ? rawData : emptySpaceInspection()
  const config = normalizeSpaceInspectionConfig(data.config)
  const schedule = computeWeeklySpaceSchedule(config, data.lastScheduledSlotKey, nowMs)
  const runs = Array.isArray(data.runs) ? data.runs : []
  const latest = runs[0] || null
  const prev = runs[1] || null

  const pendingRemote = data.pendingRemoteRequest &&
    Number.isFinite(Date.parse(data.pendingRemoteRequest.requestedAt || '')) &&
    (nowMs - Date.parse(data.pendingRemoteRequest.requestedAt)) <= REMOTE_REQUEST_TTL_MS
    ? data.pendingRemoteRequest
    : null

  const activeJob = activeLocalExecution
    ? { ...activeLocalExecution }
    : (pendingRemote
      ? {
        mode: pendingRemote.mode,
        startedAt: pendingRemote.requestedAt,
        triggeredBy: pendingRemote.requestedBy || '管理员',
        waitingWorker: true,
      }
      : null)

  const warnings = []
  let lamp = latest ? 'green' : 'idle'
  const promoteLamp = next => {
    const rank = { idle: 0, green: 1, yellow: 2, red: 3 }
    if ((rank[next] || 0) > (rank[lamp] || 0)) lamp = next
  }

  if (latest?.disk?.totalBytes > 0) {
    const freeGb = latest.disk.freeBytes / (1024 ** 3)
    const criticalGb = Math.max(5, Math.round(config.diskWarnFreeGb * 0.5))
    if (freeGb < criticalGb) {
      promoteLamp('red')
      warnings.push({
        level: 'error',
        scope: 'disk',
        text: `本机磁盘剩余仅 ${freeGb.toFixed(1)} GB（低于紧急线 ${criticalGb} GB），建议立即清理白名单缓存并人工归档大素材`,
      })
    } else if (freeGb < config.diskWarnFreeGb) {
      promoteLamp('yellow')
      warnings.push({
        level: 'warning',
        scope: 'disk',
        text: `本机磁盘剩余 ${freeGb.toFixed(1)} GB（低于预警线 ${config.diskWarnFreeGb} GB）`,
      })
    }
  }

  if (latest?.feishu) {
    const fsSnap = latest.feishu
    if (fsSnap.tenantQuota?.isExceeded === true) {
      promoteLamp('red')
      warnings.push({
        level: 'error',
        scope: 'feishu',
        text: '飞书组织总配额已超限，请按待归档瘦身清单优先完成离线归档与核验',
      })
    }
    const uPct = fsSnap.userQuota?.usedPercent
    if (typeof uPct === 'number') {
      if (uPct >= 95) {
        promoteLamp('red')
        warnings.push({
          level: 'error',
          scope: 'feishu',
          text: `飞书个人空间已用 ${uPct}%，接近上限`,
        })
      } else if (uPct >= config.feishuWarnPercent) {
        promoteLamp('yellow')
        warnings.push({
          level: 'warning',
          scope: 'feishu',
          text: `飞书个人空间已用 ${uPct}%（超过预警线 ${config.feishuWarnPercent}%）`,
        })
      }
    }
  }

  let trend = null
  if (latest && prev) {
    const prevFeishuBytes = prev.feishu?.userQuota?.usedBytes ?? prev.feishuSummary?.userUsedBytes ?? null
    const curFeishuBytes = latest.feishu?.userQuota?.usedBytes ?? null
    trend = {
      previousInspectedAt: prev.inspectedAt,
      diskFreeDeltaBytes: (latest.disk?.freeBytes ?? 0) - (prev.disk?.freeBytes ?? 0),
      reclaimableDeltaBytes: (latest.disk?.reclaimableSafeBytes ?? 0) - (prev.disk?.reclaimableSafeBytes ?? 0),
      feishuUsedDeltaBytes: typeof curFeishuBytes === 'number' && typeof prevFeishuBytes === 'number'
        ? curFeishuBytes - prevFeishuBytes
        : null,
    }
  }

  return {
    revision: Number(data.revision) || 0,
    canManage: Boolean(canManage),
    lamp,
    config,
    schedule: {
      enabled: schedule.enabled,
      label: schedule.scheduleLabel,
      lastRunAt: latest?.inspectedAt || null,
      lastTrigger: latest?.trigger || null,
      nextRunAt: schedule.nextScheduledAt,
      lastScheduledSlotKey: data.lastScheduledSlotKey || '',
    },
    activeJob,
    warnings,
    trend,
    latestRun: latest,
    history: runs.slice(0, 10).map((r, idx) => ({
      id: r.id,
      trigger: r.trigger,
      triggeredBy: r.triggeredBy,
      inspectedAt: r.inspectedAt,
      durationMs: r.durationMs,
      host: r.host,
      diskFreeBytes: r.disk?.freeBytes ?? 0,
      diskTotalBytes: r.disk?.totalBytes ?? 0,
      diskUsedPercent: r.disk?.usedPercent ?? 0,
      reclaimableSafeBytes: r.disk?.reclaimableSafeBytes ?? 0,
      feishuAuthStatus: idx === 0 ? (r.feishu?.authStatus || null) : (r.feishuSummary?.authStatus || r.feishu?.authStatus || null),
      feishuUsedBytes: idx === 0 ? (r.feishu?.userQuota?.usedBytes ?? null) : (r.feishuSummary?.userUsedBytes ?? null),
      feishuCandidateCount: idx === 0
        ? (Array.isArray(r.feishu?.candidates) ? r.feishu.candidates.length : 0)
        : (r.feishuSummary?.candidateCount ?? 0),
      freedBytes: r.cleanupResult?.freedBytes ?? 0,
      skippedReasons: r.cleanupResult?.skippedReasons || [],
    })),
  }
}

export async function readSpaceInspectionSnapshot({ canManage = false, nowMs = Date.now() } = {}) {
  const { data } = await readJson(spaceInspectionPath, emptySpaceInspection)
  return evaluateSpaceInspectionView(data, { canManage, nowMs })
}

export async function readPendingRemoteSpaceRequest(nowMs = Date.now()) {
  const { data } = await readJson(spaceInspectionPath, emptySpaceInspection)
  const req = data?.pendingRemoteRequest
  if (!req || typeof req !== 'object') return null
  const reqMs = Date.parse(req.requestedAt || '')
  if (!Number.isFinite(reqMs) || nowMs - reqMs > REMOTE_REQUEST_TTL_MS) return null
  return req
}

export async function saveSpaceInspectionConfig(input = {}, actor, { nowMs = Date.now() } = {}) {
  if (!actor?.id) fail('请先登录账号', 401)
  return queueSpaceWrite(async () => {
    const { data, etag } = await readJson(spaceInspectionPath, emptySpaceInspection, true)
    const prevCfg = normalizeSpaceInspectionConfig(data.config)
    const nextCfg = normalizeSpaceInspectionConfig(input, prevCfg)
    // 保存配置时若当前正好落在修改后的周时间点过去 36 小时内且此前未跑过，避免因刚改时间立刻意外误跑：仅允许未来时间点自动触发
    const previewSched = computeWeeklySpaceSchedule(nextCfg, data.lastScheduledSlotKey, nowMs)
    if (previewSched.due && previewSched.dueSlotKey) {
      data.lastScheduledSlotKey = previewSched.dueSlotKey
    }
    data.config = nextCfg
    data.revision = (Number(data.revision) || 0) + 1
    await writeJson(spaceInspectionPath, data, etag)
    return evaluateSpaceInspectionView(data, { canManage: true, nowMs })
  })
}

async function appendCompletedRun(rawPayload, meta = {}, nowMs = Date.now()) {
  return queueSpaceWrite(async () => {
    const { data, etag } = await readJson(spaceInspectionPath, emptySpaceInspection, true)
    data.config = normalizeSpaceInspectionConfig(data.config)
    const prevRuns = Array.isArray(data.runs) ? data.runs : []
    const prevLatest = prevRuns[0] || null
    const record = normalizeRunRecord(rawPayload, meta, prevLatest)
    const merged = [record, ...prevRuns].slice(0, MAX_STORED_SPACE_RUNS).map(compactHistoricalRun)
    data.runs = merged
    if (meta.slotKey) {
      data.lastScheduledSlotKey = sanitizeText(meta.slotKey, 32)
    }
    if (data.pendingRemoteRequest && (!meta.requestId || data.pendingRemoteRequest.requestId === meta.requestId)) {
      data.pendingRemoteRequest = null
    }
    data.revision = (Number(data.revision) || 0) + 1
    await writeJson(spaceInspectionPath, data, etag)
    return {
      record,
      view: evaluateSpaceInspectionView(data, { canManage: true, nowMs }),
    }
  })
}

export async function triggerSpaceInspection(
  input = {},
  actor,
  { nowMs = Date.now(), onWakeWorker = null, trigger = 'manual', slotKey = '' } = {},
) {
  if (trigger === 'manual' && !actor?.id) fail('请先登录账号', 401)
  if (activeLocalExecution) {
    fail('当前正在执行空间巡检或安全缓存清理，请稍候查看结果', 409)
  }

  const { data: currentData } = await readJson(spaceInspectionPath, emptySpaceInspection)
  const cfg = normalizeSpaceInspectionConfig(currentData.config)
  const triggeredBy = actor?.name ? sanitizeText(actor.name, 48) : '每周定时巡检'
  const autoClean = trigger === 'scheduled'
    ? Boolean(cfg.autoCleanSafeCache)
    : Boolean(input?.autoCleanSafeCache)

  if (canExecuteSpaceInspectionLocally()) {
    activeLocalExecution = {
      mode: 'inspect',
      startedAt: new Date(nowMs).toISOString(),
      triggeredBy,
    }
    try {
      const payload = await runPythonSpaceInspector({
        mode: 'inspect',
        autoCleanSafeCache: autoClean,
        largeFileThresholdMb: cfg.largeFileThresholdMb,
      })
      const finishedMs = Date.now()
      const saved = await appendCompletedRun(payload, {
        trigger,
        slotKey,
        triggeredBy,
        finishedAt: new Date(finishedMs).toISOString(),
      }, finishedMs)
      return {
        ok: true,
        executedLocally: true,
        run: saved.record,
        spaceInspection: saved.view,
      }
    } finally {
      activeLocalExecution = null
    }
  }

  // 云端 Linux 实例：登记远程巡检请求并立即唤醒值班 Mac mini 执行上报
  const queuedView = await queueSpaceWrite(async () => {
    const { data, etag } = await readJson(spaceInspectionPath, emptySpaceInspection, true)
    const existing = pruneExpiredRemoteRequest(data, nowMs)
    if (existing) {
      fail('已向值班 Mac 发送巡检指令，正在等待节点回传结果', 409)
    }
    data.pendingRemoteRequest = {
      requestId: `spreq-${randomUUID().slice(0, 8)}`,
      mode: 'inspect',
      targets: [],
      autoCleanSafeCache: autoClean,
      largeFileThresholdMb: cfg.largeFileThresholdMb,
      trigger,
      slotKey: sanitizeText(slotKey, 32),
      requestedAt: new Date(nowMs).toISOString(),
      requestedBy: triggeredBy,
    }
    data.revision = (Number(data.revision) || 0) + 1
    await writeJson(spaceInspectionPath, data, etag)
    return evaluateSpaceInspectionView(data, { canManage: true, nowMs })
  })
  onWakeWorker?.()
  return {
    ok: true,
    executedLocally: false,
    queuedRemote: true,
    spaceInspection: queuedView,
  }
}

export async function executeSafeCacheCleanup(
  input = {},
  actor,
  { nowMs = Date.now(), onWakeWorker = null } = {},
) {
  if (!actor?.id) fail('请先登录账号', 401)
  if (input?.confirmed !== true) {
    fail('请先确认安全白名单缓存清理范围后再执行', 400)
  }
  if (!Array.isArray(input?.targets) || input.targets.length === 0) {
    fail('请至少勾选一项安全白名单缓存', 400)
  }
  const cleanTargets = []
  for (const item of input.targets) {
    const key = String(item || '').trim()
    if (!ALLOWED_SAFE_CACHE_TARGETS.has(key)) {
      fail('仅允许清理安全白名单缓存（剪映缓存与应用白名单缓存），拒绝清理原片、活跃工程、下载目录或未确认文件', 400)
    }
    if (!cleanTargets.includes(key)) cleanTargets.push(key)
  }
  if (cleanTargets.length === 0) {
    fail('请至少勾选一项安全白名单缓存', 400)
  }
  if (activeLocalExecution) {
    fail('当前正在执行空间巡检或安全缓存清理，请稍候再试', 409)
  }

  const { data: currentData } = await readJson(spaceInspectionPath, emptySpaceInspection)
  const cfg = normalizeSpaceInspectionConfig(currentData.config)
  const triggeredBy = sanitizeText(actor.name || '管理员', 48)

  if (canExecuteSpaceInspectionLocally()) {
    activeLocalExecution = {
      mode: 'clean',
      startedAt: new Date(nowMs).toISOString(),
      triggeredBy,
    }
    try {
      const payload = await runPythonSpaceInspector({
        mode: 'clean',
        targets: cleanTargets,
        largeFileThresholdMb: cfg.largeFileThresholdMb,
      })
      const finishedMs = Date.now()
      const saved = await appendCompletedRun(payload, {
        trigger: 'clean',
        triggeredBy,
        finishedAt: new Date(finishedMs).toISOString(),
      }, finishedMs)
      return {
        ok: true,
        executedLocally: true,
        cleanupResult: saved.record.cleanupResult || null,
        run: saved.record,
        spaceInspection: saved.view,
      }
    } finally {
      activeLocalExecution = null
    }
  }

  const queuedView = await queueSpaceWrite(async () => {
    const { data, etag } = await readJson(spaceInspectionPath, emptySpaceInspection, true)
    const existing = pruneExpiredRemoteRequest(data, nowMs)
    if (existing) {
      fail('已向值班 Mac 发送空间操作指令，请等待当前指令回传完成', 409)
    }
    data.pendingRemoteRequest = {
      requestId: `spreq-${randomUUID().slice(0, 8)}`,
      mode: 'clean',
      targets: cleanTargets,
      autoCleanSafeCache: false,
      largeFileThresholdMb: cfg.largeFileThresholdMb,
      trigger: 'clean',
      slotKey: '',
      requestedAt: new Date(nowMs).toISOString(),
      requestedBy: triggeredBy,
    }
    data.revision = (Number(data.revision) || 0) + 1
    await writeJson(spaceInspectionPath, data, etag)
    return evaluateSpaceInspectionView(data, { canManage: true, nowMs })
  })
  onWakeWorker?.()
  return {
    ok: true,
    executedLocally: false,
    queuedRemote: true,
    spaceInspection: queuedView,
  }
}

export async function reportRemoteSpaceInspection(input = {}, { nowMs = Date.now() } = {}) {
  if (!input || typeof input !== 'object') fail('缺少空间巡检上报数据', 400)
  const requestId = sanitizeText(input.requestId, 64)
  const trigger = ['scheduled', 'manual', 'clean'].includes(input.trigger) ? input.trigger : 'scheduled'
  const slotKey = sanitizeText(input.slotKey, 32)
  const triggeredBy = sanitizeText(input.triggeredBy, 48) || (trigger === 'scheduled' ? '每周定时巡检' : 'Mac mini 节点')
  const saved = await appendCompletedRun(input, {
    requestId,
    trigger,
    slotKey,
    triggeredBy,
    finishedAt: new Date(nowMs).toISOString(),
  }, nowMs)
  return {
    ok: true,
    run: saved.record,
    spaceInspection: saved.view,
  }
}

export async function checkAndRunDueWeeklySpaceInspection({ nowMs = Date.now(), onWakeWorker = null } = {}) {
  if (activeLocalExecution) return { triggered: false, reason: 'busy' }
  const { data } = await readJson(spaceInspectionPath, emptySpaceInspection)
  const config = normalizeSpaceInspectionConfig(data.config)
  const sched = computeWeeklySpaceSchedule(config, data.lastScheduledSlotKey, nowMs)
  if (!sched.due || !sched.dueSlotKey) {
    return { triggered: false, schedule: sched }
  }
  if (data.pendingRemoteRequest) {
    const reqMs = Date.parse(data.pendingRemoteRequest.requestedAt || '')
    if (Number.isFinite(reqMs) && nowMs - reqMs <= REMOTE_REQUEST_TTL_MS) {
      return { triggered: false, reason: 'remote_pending' }
    }
  }
  const res = await triggerSpaceInspection(
    {},
    null,
    {
      nowMs,
      onWakeWorker,
      trigger: 'scheduled',
      slotKey: sched.dueSlotKey,
    },
  )
  return {
    triggered: true,
    slotKey: sched.dueSlotKey,
    ...res,
  }
}

export function startWeeklySpaceInspectionScheduler({ intervalMs = 60_000, onWakeWorker = null } = {}) {
  if (process.env.VF_DISABLE_SPACE_SCHEDULER === '1') return null
  if (schedulerTimer) return schedulerTimer
  const tick = () => {
    void checkAndRunDueWeeklySpaceInspection({ nowMs: Date.now(), onWakeWorker }).catch(err => {
      console.warn('每周空间定时巡检调度略过:', err?.message || err)
    })
  }
  // 启动后延迟 8 秒做一次到期检查，随后每分钟轮询周计划槽位
  setTimeout(tick, 8_000).unref()
  schedulerTimer = setInterval(tick, Math.max(15_000, intervalMs))
  schedulerTimer.unref()
  return schedulerTimer
}
