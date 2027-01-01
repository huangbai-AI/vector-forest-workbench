import { emptySnapshot } from './analytics-data.js'
import { DEFAULT_COVER_PRELOAD_COUNT, preloadTopicCovers } from './topic-cover-preloader.js'

// One store per signed-in account. Expenses and attendance read the same snapshot.
export function createPageStore() {
  const entries = new Map()
  return function entry(key, initial = null) {
    if (!entries.has(key)) {
      const listeners = new Set()
      let value = initial
      let version = 0
      const record = {
        get version() {
          return version
        },
        read: () => value,
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        write(update) {
          const next = typeof update === 'function' ? update(value) : update
          if (Object.is(value, next)) return
          value = next
          // 本机 IndexedDB 旧快照回填仅作首屏占位展示，不递增真实写版本号，避免误杀已在飞行中的最新网络请求
          if (!record.hydrating) version++
          for (const listener of listeners) listener()
        },
      }
      entries.set(key, record)
    }
    return entries.get(key)
  }
}

const resources = { deals: 'deals', topics: 'topics', skills: 'skills', analytics: 'analytics', expenses: 'ops', attendance: 'ops', feedback: 'feedback', monitor: 'opsMonitor' }
export const PRELOAD_ORDER = ['topics', 'skills', 'ops', 'analytics', 'opsMonitor']

export function resourceKeyForPage(page) {
  return resources[page] || null
}

export function coldResource(store, page) {
  const key = resources[page]
  return key && store(key).read() === null ? key : null
}

export function pageResult(key, data) {
  if (key === 'skills') return Array.isArray(data.items) ? data.items : []
  if (key === 'ops') return { expenses: data.expenses || [], attendance: data.attendance || [] }
  if (key === 'opsMonitor') {
    return {
      revision: Number(data?.revision) || 0,
      canControlOps: Boolean(data?.canControlOps),
      unresolvedErrorCount: Number(data?.unresolvedErrorCount) || 0,
      hasUnresolvedError: Boolean(data?.unresolvedErrorCount > 0),
      warningCount: Number(data?.warningCount) || 0,
      hasWarning: Boolean(data?.warningCount > 0),
      warningSummary: data?.warningSummary || '',
      lastRunAt: data?.lastRunAt || null,
      lastSuccessAt: data?.lastSuccessAt || null,
      overdueAlert: data?.overdueAlert || null,
      workerOfflineAlert: data?.workerOfflineAlert || null,
      xhsAccountsAlert: data?.xhsAccountsAlert || null,
      douyinAccountAlert: data?.douyinAccountAlert || null,
      bilibiliAccountAlert: data?.bilibiliAccountAlert || null,
      xAccountAlert: data?.xAccountAlert || null,
      tiktokAccountAlert: data?.tiktokAccountAlert || null,
      instagramAccountAlert: data?.instagramAccountAlert || null,
      youtubeAccountAlert: data?.youtubeAccountAlert || null,
      worker: data?.worker || null,
      macminiHost: data?.macminiHost || null,
      standbyWorkers: Array.isArray(data?.standbyWorkers) ? data.standbyWorkers : [],
      toggleCatalog: Array.isArray(data?.toggleCatalog) ? data.toggleCatalog : [],
      deviceConfigs: data?.deviceConfigs && typeof data.deviceConfigs === 'object' ? data.deviceConfigs : {},
      clientDevices: Array.isArray(data?.clientDevices) ? data.clientDevices : [],
      agentDispatches: Array.isArray(data?.agentDispatches) ? data.agentDispatches : [],
      serverStatus: data?.serverStatus || null,
      storageStatus: data?.storageStatus || null,
      spaceInspection: data?.spaceInspection || null,
      queue: data?.queue || { paused: false, runningCount: 0, queuedCount: 0, finishedCount: 0, activeTask: null, tasks: [] },
      controlCommands: Array.isArray(data?.controlCommands) ? data.controlCommands : [],
      activeQrSnapshots: Array.isArray(data?.activeQrSnapshots) ? data.activeQrSnapshots : [],
      config: data?.config || null,
      activeDealsSummary: data?.activeDealsSummary ?? null,
      platforms: Array.isArray(data?.platforms) ? data.platforms : [],
      publicChannels: Array.isArray(data?.publicChannels) ? data.publicChannels : [],
      jobs: Array.isArray(data?.jobs) ? data.jobs : [],
      runs: Array.isArray(data?.runs) ? data.runs : [],
    }
  }
  if (key === 'analytics') return data?.kind === 'backend' && Array.isArray(data.accounts) && data.end ? data : emptySnapshot
  return data
}

function buildResourceUrl(store, key, allowIncremental = false) {
  const base = '/api/workbench?' + key + '=1'
  if (!allowIncremental) return base
  const entry = store(key)
  if (entry.needsFullRefresh) return base
  const cur = entry.read()
  if (cur === null || cur === undefined) return base
  if (key === 'topics' && Array.isArray(cur?.items) && Number.isFinite(cur.revision)) {
    const cfgRev = Number(cur.weeklyHotConfig?.revision) || 0
    const sumRev = Number(cur.summariesRevision) || 0
    return `${base}&sinceRevision=${cur.revision}&sinceConfigRevision=${cfgRev}&sinceSummariesRevision=${sumRev}`
  }
  if (key === 'deals' && Array.isArray(cur?.items) && Number.isFinite(cur.revision)) {
    return `${base}&sinceRevision=${cur.revision}`
  }
  if (key === 'skills' && Array.isArray(cur)) {
    const metaRev = store('skills.meta').read()?.revision
    if (Number.isFinite(metaRev) && metaRev > 0) return `${base}&sinceRevision=${metaRev}`
  }
  return base
}

function snapshotReadVersions(store, key) {
  return {
    startVersion: store(key).version,
    startMetaVersion: key === 'skills' ? store('skills.meta').version : undefined,
    startModeVersion: key === 'analytics' ? store('analytics.mode').version : undefined,
  }
}

export function mergeMonotonicWeeklyConfig(currentConfig, incomingConfig) {
  if (!incomingConfig || typeof incomingConfig !== 'object') return currentConfig || null
  if (!currentConfig || typeof currentConfig !== 'object') return incomingConfig
  const curRev = Number(currentConfig.revision)
  const nextRev = Number(incomingConfig.revision)
  if (Number.isFinite(curRev) && Number.isFinite(nextRev) && curRev > nextRev) {
    return currentConfig
  }
  return incomingConfig
}

export function mergeTopicsLibrarySnapshot(current, incoming, { forceFull = false, fallbackConfig = null } = {}) {
  if (!incoming || typeof incoming !== 'object') return current
  const baseCurCfg = mergeMonotonicWeeklyConfig(current?.weeklyHotConfig, fallbackConfig)
  const bestWeeklyHotConfig = mergeMonotonicWeeklyConfig(baseCurCfg, incoming.weeklyHotConfig)
  const hasFullItems = Array.isArray(incoming.items) && Number.isFinite(incoming.revision)
  const curSumRev = Number(current?.summariesRevision) || 0
  const nextSumRev = Number(incoming.summariesRevision) || 0
  const hasNewerSummaries = Array.isArray(incoming.weeklySummaries) && (
    nextSumRev > curSumRev || !Array.isArray(current?.weeklySummaries)
  )
  const bestSummaries = hasNewerSummaries
    ? incoming.weeklySummaries
    : (Array.isArray(current?.weeklySummaries) ? current.weeklySummaries : (Array.isArray(incoming.weeklySummaries) ? incoming.weeklySummaries : []))
  const bestSumRev = Math.max(curSumRev, nextSumRev)

  if (!current) {
    return {
      ...incoming,
      ...(bestWeeklyHotConfig ? { weeklyHotConfig: bestWeeklyHotConfig } : {}),
      weeklySummaries: bestSummaries,
      summariesRevision: bestSumRev,
    }
  }
  if (incoming.compact && incoming.item?.id && Array.isArray(current.items)) {
    const curRev = Number(current.revision) || 0
    const incRev = Number(incoming.revision)
    if (Number.isFinite(incRev) && incRev < curRev) return current
    const idx = current.items.findIndex(it => it?.id === incoming.item.id)
    const nextItems = idx >= 0
      ? current.items.map((it, i) => (i === idx ? { ...it, ...incoming.item } : it))
      : current.items
    const nextRev = Number.isFinite(incRev) && incRev === curRev + 1 ? incRev : curRev
    return {
      ...current,
      items: nextItems,
      revision: nextRev,
      ...(bestWeeklyHotConfig ? { weeklyHotConfig: bestWeeklyHotConfig } : {}),
      weeklySummaries: bestSummaries,
      summariesRevision: bestSumRev,
    }
  }
  if (hasFullItems) {
    if (current.revision < incoming.revision || hasNewerSummaries || (forceFull && current.revision === incoming.revision)) {
      return {
        ...incoming,
        ...(bestWeeklyHotConfig ? { weeklyHotConfig: bestWeeklyHotConfig } : {}),
        weeklySummaries: bestSummaries,
        summariesRevision: bestSumRev,
      }
    }
  }
  if ((bestWeeklyHotConfig && bestWeeklyHotConfig !== current.weeklyHotConfig) || hasNewerSummaries) {
    return {
      ...current,
      ...(bestWeeklyHotConfig ? { weeklyHotConfig: bestWeeklyHotConfig } : {}),
      weeklySummaries: bestSummaries,
      summariesRevision: bestSumRev,
    }
  }
  return current
}

const OPS_PLATFORM_LABELS = {
  xiaohongshu: '小红书',
  douyin: '抖音',
  bilibili: 'B站',
  x: 'X',
  tiktok: 'TikTok',
  instagram: 'Instagram',
  youtube: 'YouTube',
  github: 'GitHub 周榜',
  hellogithub: 'HelloGitHub',
}

const opsShanghaiPartsFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

function extractShanghaiParts(ms) {
  const out = { year: '', month: '', day: '', hour: '', minute: '' }
  for (const p of opsShanghaiPartsFmt.formatToParts(new Date(ms))) {
    if (p.type in out) out[p.type] = p.value
  }
  if (out.hour === '24') out.hour = '00'
  return out
}

export function formatOpsTime(iso, short = false, nowMs = Date.now()) {
  if (!iso) return '暂无记录'
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return '暂无记录'
  const p = extractShanghaiParts(ms)
  const nowYear = extractShanghaiParts(Number.isFinite(nowMs) ? nowMs : Date.now()).year
  const monthNum = Number(p.month)
  const dayNum = Number(p.day)
  const includeYear = !short && p.year !== nowYear ? true : p.year !== nowYear
  if (includeYear) {
    return `${p.year}年${monthNum}月${dayNum}日 ${p.hour}:${p.minute}`
  }
  return `${monthNum}月${dayNum}日 ${p.hour}:${p.minute}`
}

function formatOpsShortTime(iso) {
  return formatOpsTime(iso, true)
}

function opsHistoryStatusLabel(status) {
  if (status === 'ok') return '正常'
  if (status === 'recovered') return '曾异常·已恢复'
  if (status === 'degraded') return '单号需验证'
  if (status === 'blocked') return '需验证'
  if (status === 'filter_failed') return '筛选校验失败'
  if (status === 'empty_or_failed') return '空结果 / 校验异常'
  if (status === 'partial') return '部分异常'
  if (status === 'failed') return '执行报错'
  if (status === 'canceled_partial') return '已取消（部分入库）'
  if (status === 'canceled') return '已取消'
  return '待运行'
}

const OTHER_PLATFORM_CLAUSE_TAG_BY_PLAT = {
  xiaohongshu: /\[(?:douyin|bilibili|x|tiktok|instagram|youtube)(?::[^\]]+)?\]|(?:抖音|哔哩哔哩|B站|TikTok|Instagram|YouTube|X\s*账号)/i,
  douyin: /\[(?:xiaohongshu|bilibili|x|tiktok|instagram|youtube)(?::[^\]]+)?\]|(?:小红书|哔哩哔哩|B站|TikTok|Instagram|YouTube|X\s*账号)/i,
  bilibili: /\[(?:xiaohongshu|douyin|x|tiktok|instagram|youtube)(?::[^\]]+)?\]|(?:小红书|抖音|TikTok|Instagram|YouTube|X\s*账号)/i,
  x: /\[(?:xiaohongshu|douyin|bilibili|tiktok|instagram|youtube)(?::[^\]]+)?\]|(?:小红书|抖音|哔哩哔哩|B站|TikTok|Instagram|YouTube)/i,
  tiktok: /\[(?:xiaohongshu|douyin|bilibili|x|instagram|youtube)(?::[^\]]+)?\]|(?:小红书|抖音|哔哩哔哩|B站|Instagram|YouTube|X\s*账号)/i,
  instagram: /\[(?:xiaohongshu|douyin|bilibili|x|tiktok|youtube)(?::[^\]]+)?\]|(?:小红书|抖音|哔哩哔哩|B站|TikTok|YouTube|X\s*账号)/i,
  youtube: /\[(?:xiaohongshu|douyin|bilibili|x|tiktok|instagram)(?::[^\]]+)?\]|(?:小红书|抖音|哔哩哔哩|B站|TikTok|Instagram|X\s*账号)/i,
}

const OWN_PLATFORM_MENTION_BY_PLAT = {
  xiaohongshu: /\[xiaohongshu(?::[^\]]+)?\]|小红书|小号\s*[12]|[12]\s*号/i,
  douyin: /\[douyin(?::[^\]]+)?\]|抖音/i,
  bilibili: /\[bilibili(?::[^\]]+)?\]|哔哩哔哩|B站/i,
  x: /\[x(?::[^\]]+)?\]|X\s*账号|\bX\b|Twitter/i,
  tiktok: /\[tiktok(?::[^\]]+)?\]|TikTok/i,
  instagram: /\[instagram(?::[^\]]+)?\]|Instagram/i,
  youtube: /\[youtube(?::[^\]]+)?\]|YouTube|油管/i,
}

function inferSingleClauseSlot(clause, isXhs) {
  const mentionsBackup = isXhs
    ? /xiaohongshu:xhs-backup\b|:xhs-backup\b|xhs-backup\b|备用槽|(?:^|[^\d])2\s*号|小号\s*2(?:\b|[^\d]|$)/i.test(clause)
    : /:xhs-backup\b|\bxhs-backup\b|备用槽/i.test(clause)
  const mentionsDefault = isXhs
    ? /xiaohongshu:default\b|:default\b|默认槽|(?:^|[^\d])1\s*号|小号\s*1(?:\b|[^\d]|$)/i.test(clause)
    : /:default\b|\bdefault\s*槽|默认槽|\(default\)/i.test(clause)
  if (mentionsDefault && !mentionsBackup) return 'default'
  if (mentionsBackup && !mentionsDefault) return 'xhs-backup'
  return ''
}

export function inferSlotFromLegacyText(rawText, platform = '', { requireOwnPlatformWhenMulti = false } = {}) {
  const s = String(rawText || '')
  if (!s) return ''
  const isXhs = !platform || platform === 'xiaohongshu'
  const otherRe = platform ? OTHER_PLATFORM_CLAUSE_TAG_BY_PLAT[platform] : null
  const ownRe = platform ? OWN_PLATFORM_MENTION_BY_PLAT[platform] : null
  const clauses = s.split(/[；;\r\n]+/).map(c => c.trim()).filter(Boolean)
  const hasMultipleClauses = clauses.length > 1
  const foundSlots = new Set()

  for (const clause of clauses) {
    if (otherRe && otherRe.test(clause)) {
      continue
    }
    if ((requireOwnPlatformWhenMulti || hasMultipleClauses) && ownRe && !ownRe.test(clause)) {
      continue
    }
    const sl = inferSingleClauseSlot(clause, isXhs)
    if (sl) foundSlots.add(sl)
  }
  if (foundSlots.size === 1) return [...foundSlots][0]
  return ''
}

export function inferXhsSlotFromLegacyText(rawText) {
  return inferSlotFromLegacyText(rawText, 'xiaohongshu')
}

export function resolvePlatformRowSlot(row, runErrorSummary = '') {
  if (!row || typeof row !== 'object') return ''
  if (row.slot === 'default' || row.slot === 'xhs-backup') return row.slot
  const plat = row.platform || ''
  // P1-2 补强：单条明细已自带 error 文本时，仅从本平台该条明细自身解析槽位，严禁从混合多平台的 runErrorSummary 跨平台借槽！
  const ownRowText = String(row.error || '').trim()
  if (ownRowText) {
    return inferSlotFromLegacyText(ownRowText, plat)
  }
  return inferSlotFromLegacyText(runErrorSummary, plat, { requireOwnPlatformWhenMulti: true })
}

export function resolveXhsRowSlot(row, runErrorSummary = '') {
  return resolvePlatformRowSlot(row, runErrorSummary)
}

export function resolvePlatformRowSlotTargets(row, accountMatrix = [], runErrorSummary = '') {
  if (!row || typeof row !== 'object') {
    return { primary: null, candidates: [], ambiguous: false, resolvedSlot: '' }
  }
  const resolvedSlot = resolvePlatformRowSlot(row, runErrorSummary)
  if (row.platform !== 'xiaohongshu') {
    const found = accountMatrix.find(a => a && a.platform === row.platform) || null
    const baseTitle = OPS_PLATFORM_LABELS[row.platform] || row.platform || '平台'
    const makeSlotTarget = sl => {
      if (found && found.slot === sl) return found
      const bySlot = found?.accountNamesBySlot && typeof found.accountNamesBySlot === 'object' ? found.accountNamesBySlot : {}
      const slotLabel = sl === 'xhs-backup' ? '备用槽' : '默认槽'
      return {
        ...(found || {}),
        id: `${row.platform}:${sl}`,
        platform: row.platform,
        slot: sl,
        title: `${baseTitle}（${slotLabel}）`,
        accountName: bySlot[sl] || '',
        isBlocked: true,
      }
    }
    if (resolvedSlot === 'default' || resolvedSlot === 'xhs-backup') {
      const target = makeSlotTarget(resolvedSlot)
      return { primary: target, candidates: [target], ambiguous: false, resolvedSlot }
    }
    const hasBackupTrace = Boolean(
      found && (
        found.slot === 'xhs-backup' ||
        (found.accountNamesBySlot && found.accountNamesBySlot['xhs-backup'])
      )
    )
    if (hasBackupTrace) {
      const cands = [makeSlotTarget('default'), makeSlotTarget('xhs-backup')]
      return { primary: null, candidates: cands, ambiguous: true, resolvedSlot: '' }
    }
    return { primary: found, candidates: found ? [found] : [], ambiguous: false, resolvedSlot: found?.slot || 'default' }
  }
  const slot1 = accountMatrix.find(a => a && a.id === 'xiaohongshu:default') || null
  const slot2 = accountMatrix.find(a => a && a.id === 'xiaohongshu:xhs-backup') || null
  if (resolvedSlot === 'default') {
    return { primary: slot1, candidates: slot1 ? [slot1] : [], ambiguous: false, resolvedSlot: 'default' }
  }
  if (resolvedSlot === 'xhs-backup') {
    return { primary: slot2, candidates: slot2 ? [slot2] : [], ambiguous: false, resolvedSlot: 'xhs-backup' }
  }
  const candidates = [slot1, slot2].filter(Boolean)
  return { primary: null, candidates, ambiguous: true, resolvedSlot: '' }
}

export function buildAccountHistory(acc, runs = []) {
  const history = []
  if (!acc || !acc.platform) return history
  const isXhs = acc.platform === 'xiaohongshu'
  const hasMultiSlotContext = isXhs || acc.slot === 'xhs-backup' || Boolean(acc.accountNamesBySlot?.['xhs-backup'])

  for (const run of runs) {
    if (!run || typeof run !== 'object') continue
    const rawPlatRows = Array.isArray(run.platformResults)
      ? run.platformResults.filter(r => r && r.platform === acc.platform)
      : []
    const inPlats = Array.isArray(run.platforms) && run.platforms.includes(acc.platform)
    if (rawPlatRows.length === 0 && !inPlats) continue

    const time = formatOpsShortTime(run.finishedAt || run.startedAt)
    const errSummary = String(run.errorSummary || (Array.isArray(run.errorReasons) ? run.errorReasons.join('；') : '') || '')

    if (rawPlatRows.length > 0) {
      const matchedRows = []
      let ambiguousErrorRow = null
      for (const r of rawPlatRows) {
        const rSlot = resolvePlatformRowSlot(r, errSummary)
        const rErr = r.status !== 'ok' || Boolean(r.error)
        if (rSlot === acc.slot || (!rSlot && !hasMultiSlotContext)) {
          matchedRows.push(r)
        } else if (!rSlot && rErr && !ambiguousErrorRow) {
          ambiguousErrorRow = r
        }
      }
      if (matchedRows.length > 0) {
        const sumFound = matchedRows.reduce((s, r) => s + (Number(r.found) || 0), 0)
        const sumAbove = matchedRows.reduce((s, r) => s + (Number(r.aboveThreshold) || 0), 0)
        const errRow = matchedRows.find(r => r.status !== 'ok' || Boolean(r.error))
        if (errRow) {
          const kwPart = errRow.keyword ? `关键词「${errRow.keyword}」` : ''
          const reasonPart = errRow.error || opsHistoryStatusLabel(errRow.status)
          history.push({
            id: `${run.runId}:${acc.id}`,
            time,
            err: true,
            text: `${kwPart}${kwPart ? ' · ' : ''}${reasonPart}`,
          })
        } else {
          history.push({
            id: `${run.runId}:${acc.id}`,
            time,
            err: false,
            text: `抓取 ${sumFound} 条 · 达标 ${sumAbove} 条`,
          })
        }
      } else if (ambiguousErrorRow) {
        const kwPart = ambiguousErrorRow.keyword ? `关键词「${ambiguousErrorRow.keyword}」` : ''
        const reasonPart = ambiguousErrorRow.error || opsHistoryStatusLabel(ambiguousErrorRow.status)
        history.push({
          id: `${run.runId}:${acc.id}:ambig`,
          time,
          err: true,
          text: `[历史记录未标槽位] ${kwPart}${kwPart ? ' · ' : ''}${reasonPart}`,
        })
      }
      if (history.length >= 10) break
      continue
    }

    const inferredRunSlot = inferSlotFromLegacyText(errSummary, acc.platform)
    if (inferredRunSlot && inferredRunSlot !== acc.slot) continue
    const isErr = Boolean(run.hasError)
    if (isXhs && !isErr) continue
    const prefix = (isErr && !inferredRunSlot && hasMultiSlotContext) ? '[历史记录未标槽位] ' : ''
    history.push({
      id: `${run.runId}:${acc.id}`,
      time,
      err: isErr,
      text: isErr ? `${prefix}${errSummary || opsHistoryStatusLabel(run.status)}` : `运行完成（入库 ${run.stats?.added ?? 0} 条）`,
    })
    if (history.length >= 10) break
  }
  return history
}

function isStaleAgainstCurrent(store, key, raw, versions) {
  const entry = store(key)
  if (versions?.startVersion !== undefined && entry.version !== versions.startVersion) {
    return true
  }
  const cur = entry.read()
  if (!raw?.unchanged && (key === 'topics' || key === 'deals' || key === 'opsMonitor') && Number.isFinite(cur?.revision) && Number.isFinite(raw?.revision)) {
    if (raw.revision < cur.revision) return true
    if (key === 'topics' && raw.revision === cur.revision) {
      const curCfgRev = Number(cur.weeklyHotConfig?.revision) || 0
      const nextCfgRev = Number(raw.weeklyHotConfig?.revision) || 0
      if (nextCfgRev < curCfgRev) return true
    }
    if (key === 'opsMonitor' && raw.revision === cur.revision) {
      const curCfgRev = Number(cur.config?.revision) || 0
      const nextCfgRev = Number(raw.config?.revision) || 0
      if (nextCfgRev < curCfgRev) return true
    }
  }
  if (key === 'skills') {
    const curMeta = store('skills.meta').read()
    if (Number.isFinite(curMeta?.revision) && Number.isFinite(raw?.revision) && raw.revision < curMeta.revision) {
      return true
    }
  }
  return false
}

function commitPagePayload(store, key, raw, { markPrepared = true, versions } = {}) {
  if (isStaleAgainstCurrent(store, key, raw, versions)) return false
  const entry = store(key)
  if (key === 'skills' && raw && typeof raw === 'object' && ('revision' in raw || 'canManage' in raw)) {
    const metaEntry = store('skills.meta')
    if (versions?.startMetaVersion === undefined || metaEntry.version === versions.startMetaVersion) {
      metaEntry.write({
        revision: raw.revision || 0,
        canManage: raw.canManage !== false,
        deletedBuiltinCount: raw.deletedBuiltinCount || 0,
      })
    }
  }
  entry.needsFullRefresh = false
  if (raw?.unchanged) {
    entry.fromCache = false
    entry.preloaded = true
    if (markPrepared) entry.prepared = true
    if (key === 'topics') {
      const existingTopics = entry.read()
      if (Array.isArray(existingTopics?.items)) {
        preloadTopicCovers(existingTopics.items, { maxCount: DEFAULT_COVER_PRELOAD_COUNT })
      }
    }
    return true
  }
  let result = pageResult(key, raw)
  if (key === 'opsMonitor' && result && typeof result === 'object') {
    const curMonCfg = entry.read()?.config || null
    const curTopicsCfg = store('topics').read()?.weeklyHotConfig || null
    const bestCfg = mergeMonotonicWeeklyConfig(mergeMonotonicWeeklyConfig(curMonCfg, curTopicsCfg), result.config)
    if (bestCfg !== result.config) {
      result = { ...result, config: bestCfg }
    }
  } else if (key === 'topics' && result && typeof result === 'object') {
    const curTopicsCfg = entry.read()?.weeklyHotConfig || null
    const curMonCfg = store('opsMonitor').read()?.config || null
    const bestCfg = mergeMonotonicWeeklyConfig(mergeMonotonicWeeklyConfig(curTopicsCfg, curMonCfg), result.weeklyHotConfig)
    if (bestCfg && bestCfg !== result.weeklyHotConfig) {
      result = { ...result, weeklyHotConfig: bestCfg }
    }
  }
  entry.fromCache = false
  entry.preloaded = true
  entry.write(result)
  if (key === 'topics' && Array.isArray(result?.items)) {
    preloadTopicCovers(result.items, { maxCount: DEFAULT_COVER_PRELOAD_COUNT })
  }
  if (key === 'analytics') {
    const modeEntry = store('analytics.mode')
    if (modeEntry.read() === null || versions?.startModeVersion === undefined || modeEntry.version === versions.startModeVersion) {
      modeEntry.write(result.kind === 'backend' ? 'backend' : 'sample')
    }
  }
  if (markPrepared) entry.prepared = true
  return true
}

export async function preparePage(store, key, signal) {
  const entry = store(key)
  if (entry.inflight) {
    let abortWait
    const abortPromise = new Promise(resolve => {
      abortWait = () => resolve('caller-aborted')
      if (signal?.aborted) abortWait()
      else signal?.addEventListener('abort', abortWait, { once: true })
    })
    const status = await Promise.race([entry.inflight, abortPromise])
    signal?.removeEventListener?.('abort', abortWait)
    if (signal?.aborted || status === 'caller-aborted') return
    if (status === 0) {
      if (entry.read() !== null) entry.prepared = true
      return
    }
    if (status !== 'aborted') return status
  }
  const versions = snapshotReadVersions(store, key)
  const response = await fetch(buildResourceUrl(store, key, false), { signal })
  if (signal?.aborted || !response.ok) return response.status
  const raw = await response.json()
  if (signal?.aborted) return
  commitPagePayload(store, key, raw, { markPrepared: true, versions })
}

// 后台空闲预加载预先填好 store 实现点击 0ms 秒切；成功返回 0，中止返回 'aborted'，失败返回 HTTP 状态码或 -1。
export function preloadPage(store, key, sessionSignal) {
  if (!key || typeof store !== 'function') return Promise.resolve(0)
  if (sessionSignal?.aborted) return Promise.resolve('aborted')
  const entry = store(key)
  if (entry.inflight) return entry.inflight

  const task = (async () => {
    try {
      const versions = snapshotReadVersions(store, key)
      const response = await fetch(buildResourceUrl(store, key, true), sessionSignal ? { signal: sessionSignal } : undefined)
      if (sessionSignal?.aborted) return 'aborted'
      if (!response.ok) return response.status
      const raw = await response.json()
      if (sessionSignal?.aborted) return 'aborted'
      commitPagePayload(store, key, raw, { markPrepared: false, versions })
      return 0
    } catch (err) {
      if (err?.name === 'AbortError' || sessionSignal?.aborted) return 'aborted'
      return -1
    } finally {
      if (entry.inflight === task) entry.inflight = null
    }
  })()

  entry.inflight = task
  return task
}

function waitIdle(ms, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) { resolve(); return }
    let settled = false
    let idleId = null
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      if (idleId !== null && typeof cancelIdleCallback === 'function') cancelIdleCallback(idleId)
      resolve()
    }, ms)
    if (typeof requestIdleCallback === 'function') {
      idleId = requestIdleCallback(() => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve()
      }, { timeout: Math.max(ms, 180) })
    }
    signal?.addEventListener('abort', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (idleId !== null && typeof cancelIdleCallback === 'function') cancelIdleCallback(idleId)
      resolve()
    }, { once: true })
  })
}

export function scheduleIdlePreload(store, { activePage = '', allowedPages = null, signal } = {}) {
  const activeKey = resourceKeyForPage(activePage)
  const allowedKeys = Array.isArray(allowedPages)
    ? new Set(allowedPages.map(p => resourceKeyForPage(p)).filter(Boolean))
    : null
  ;(async () => {
    if (store?._hydratedPromise) {
      await store._hydratedPromise.catch(() => {})
    }
    if (signal?.aborted) return
    let first = true
    for (const key of PRELOAD_ORDER) {
      if (signal?.aborted) return
      if (allowedKeys && !allowedKeys.has(key)) continue
      const entry = store(key)
      if (entry.prepared || entry.preloaded || entry.inflight) continue
      if (key === activeKey && entry.read() !== null && !entry.needsFullRefresh) continue
      await waitIdle(first ? 60 : 140, signal)
      first = false
      if (signal?.aborted || entry.prepared || entry.preloaded || entry.inflight) continue
      const status = await preloadPage(store, key, signal)
      if (status === 'aborted' || status === 401) return
    }
  })()
}
