import React, { useEffect, useMemo, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import {
  AlertTriangle, ArrowUp, ArrowUpRight, Check, CheckCheck, ChevronRight, Database, ExternalLink,
  Eye, Film, Flame, Heart, Image as ImageIcon, Layers, Link2, Pause, Play, Plus, QrCode, RefreshCw, RotateCcw, Star, Trash2, X, Zap,
} from 'lucide-react'
import { Card } from './components/ui/card.jsx'
import { Button } from './components/ui/button.jsx'
import { MemberAvatarGroup } from './components/MemberAvatar.jsx'
import { COVER_RETRY_DELAYS_MS, resolveCoverAttemptUrl, resolveTopicCoverSources } from './topic-cover-preloader.js'
import { useAccount, usePageState } from './Account.jsx'
import {
  buildAccountHistory, formatOpsTime, inferSlotFromLegacyText, inferXhsSlotFromLegacyText,
  mergeMonotonicWeeklyConfig, pageResult, resolvePlatformRowSlot,
  resolvePlatformRowSlotTargets, resolveXhsRowSlot,
} from './page-data.js'
import { watchRefresh } from './background-refresh.js'
import WeeklyHotConfigPanel, {
  FAVORITES_PLATFORM_OPTIONS, FEED_PLATFORM_OPTIONS, SEARCH_PLATFORM_OPTIONS, TRENDING_PLATFORM_OPTIONS, formatRuleSchedule, formatRuleScopeBrief, normalizeFrontendRules,
} from './WeeklyHotConfigPanel.jsx'
import { FAVORITE_PUBLISH_WINDOW_OPTIONS } from './favorite-rules.js'
import TopicPlayer, { OriginalTopicLink } from './TopicPlayer.jsx'
import TeamDevicesSection from './TeamDevicesSection.jsx'
import WeeklySpaceInspectionSection from './WeeklySpaceInspectionSection.jsx'
import RoleAccessSection from './RoleAccessSection.jsx'
import { isUserSuperAdmin } from './modules.js'
import { syncLocalDeviceNow } from './local-device-bridge.js'
import {
  cleanScrapedTitleNoise, displayCardTypeTags, formatLikes,
  isGenericSystemRecommendationText, isOpenSourceTopic, isPlayableTopicMedia,
  meaningfulWeeklyKeywords, resolveDisplayTopicTitle, resolveTopicAiSummary,
  sanitizeTopicWording, sourceLabel, topicMemberNames, topicPrimaryMember, topicSourceOriginLabel,
} from './topic-week.js'
import './ops-monitor.css'

const PLATFORM_NAMES = {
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

const PUBLIC_CHANNEL_DEFAULTS = [
  { platform: 'github', label: 'GitHub 周榜', url: 'https://github.com/trending?since=weekly', desc: '每周新增 Star 最多的开源项目榜' },
  { platform: 'hellogithub', label: 'HelloGitHub', url: 'https://hellogithub.com/', desc: 'HelloGitHub 中与 AI / 设计 / 编程相关的精选项目' },
]

const PUBLIC_CHANNEL_KEY_SET = new Set(['website', 'github', 'hellogithub'])

const resolveTopicCardOwnerDisplay = topicPrimaryMember

function formatMonitorTime(iso, short = false) {
  return formatOpsTime(iso, short)
}

function statusLabel(status) {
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

function triggerLabel(triggerSource, isSummary = false) {
  if (triggerSource === 'manual') return '手动触发'
  return isSummary ? '定时总结' : '定时抓取'
}

function formatUptime(seconds) {
  const sec = Number(seconds)
  if (!Number.isFinite(sec) || sec <= 0) return '待采集'
  const days = Math.floor(sec / 86400)
  const hours = Math.floor((sec % 86400) / 3600)
  const mins = Math.floor((sec % 3600) / 60)
  if (days > 0) return `${days} 天 ${hours} 小时`
  if (hours > 0) return `${hours} 小时 ${mins} 分钟`
  return `${Math.max(1, mins)} 分钟`
}

function formatBytesCompact(bytes) {
  const b = Number(bytes)
  if (!Number.isFinite(b) || b <= 0) return '0 MB'
  const gb = b / (1024 ** 3)
  if (gb >= 1) return `${Math.round(gb * 10) / 10} GB`
  const mb = b / (1024 ** 2)
  if (mb >= 0.1) return `${Math.round(mb * 10) / 10} MB`
  return `${Math.max(1, Math.round(b / 1024))} KB`
}

function formatStorageGbOrTb(gbVal) {
  const g = Number(gbVal)
  if (!Number.isFinite(g) || g < 0) return '--'
  if (g >= 1024) return `${Math.round((g / 1024) * 100) / 100} TB`
  return `${Math.round(g * 10) / 10} GB`
}

function metricBarTone(percent, warnAt = 75, highAt = 88) {
  const p = Number(percent)
  if (!Number.isFinite(p)) return 'is-idle'
  if (p >= highAt) return 'is-red'
  if (p >= warnAt) return 'is-yellow'
  return 'is-green'
}

function lampToDotClass(lamp) {
  if (lamp === 'red' || lamp === 'is-red') return 'is-red'
  if (lamp === 'yellow' || lamp === 'is-yellow') return 'is-yellow'
  if (lamp === 'blue' || lamp === 'is-blue') return 'is-blue'
  if (lamp === 'green' || lamp === 'is-green') return 'is-green'
  return 'is-idle'
}

function aggregateRunChannelRows(pResults, accountMatrix, runErrStr) {
  if (!Array.isArray(pResults) || pResults.length === 0) return []
  const map = new Map()
  for (const row of pResults) {
    if (!row || typeof row !== 'object') continue
    const slotTargets = resolvePlatformRowSlotTargets(row, accountMatrix, runErrStr)
    const targetAcc = slotTargets.primary
    const basePLabel = PLATFORM_NAMES[row.platform] || row.platform
    const isPublicChannel = PUBLIC_CHANNEL_KEY_SET.has(row.platform)
    const pLabel = isPublicChannel
      ? basePLabel
      : (targetAcc ? targetAcc.title : `${basePLabel}（历史未标槽位）`)
    const channelKey = isPublicChannel
      ? `${row.platform}:public`
      : (targetAcc ? targetAcc.id : `${row.platform}:${row.slot || 'legacy'}`)
    const rowErr = row.status !== 'ok' || Boolean(row.error)

    let group = map.get(channelKey)
    if (!group) {
      group = {
        channelKey,
        platform: row.platform,
        slot: targetAcc?.slot || row.slot || '',
        pLabel,
        accountName: targetAcc?.accountName || '',
        targetAcc,
        slotTargets,
        found: 0,
        aboveThreshold: 0,
        added: 0,
        hasAddedField: false,
        duplicates: 0,
        hasDuplicatesField: false,
        keywords: [],
        errors: [],
        hasError: false,
        rows: [],
      }
      map.set(channelKey, group)
    }
    group.found += Number(row.found) || 0
    group.aboveThreshold += Number(row.aboveThreshold) || 0
    if (row.added !== undefined) {
      group.hasAddedField = true
      group.added += Number(row.added) || 0
    }
    if (row.duplicates !== undefined) {
      group.hasDuplicatesField = true
      group.duplicates += Number(row.duplicates) || 0
    }
    if (row.keyword && !group.keywords.includes(row.keyword)) {
      group.keywords.push(row.keyword)
    }
    if (rowErr) {
      group.hasError = true
      const errMsg = row.error || statusLabel(row.status)
      if (errMsg && !group.errors.includes(errMsg)) group.errors.push(errMsg)
    }
    group.rows.push(row)
  }
  return [...map.values()]
}

function RunTopicThumb({ item, onPlay }) {
  const isImageNote = item?.mediaType === 'image'
  const isRepoNote = item?.mediaType === 'repo' || isOpenSourceTopic(item)
  const sp = String(item?.sourcePlatform || item?.sourcePostId || '').toLowerCase()
  const u = String(item?.url || '').toLowerCase()
  const defaultAspect = (item?.thumbAspect === 'portrait' || item?.thumbAspect === 'landscape' || item?.thumbAspect === 'square')
    ? item.thumbAspect
    : ((
      sp.startsWith('bilibili') || sp.startsWith('youtube') || sp.startsWith('github') || sp.startsWith('hellogithub') ||
      u.includes('bilibili.com') || u.includes('b23.tv') || u.includes('youtube.com') || u.includes('youtu.be') ||
      u.includes('github.com') || u.includes('hellogithub.com')
    )
      ? 'landscape'
      : 'portrait')
  const sources = useMemo(
    () => resolveTopicCoverSources(item),
    [item?.id, item?.hasThumb, item?.thumbKey, item?.thumbUrl, item?.thumbnail, item?.thumbPreview, item?.thumbUpdatedAt],
  )
  const [aspect, setAspect] = useState(defaultAspect)
  const [attempt, setAttempt] = useState(0)
  const [hdLoaded, setHdLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  const retryTimerRef = useRef(null)
  const src = resolveCoverAttemptUrl(sources, attempt)
  const canTryHighRes = Boolean(sources.hasHighResCandidate && src && !failed)
  const playable = isPlayableTopicMedia(item)

  useEffect(() => {
    setAspect(defaultAspect)
  }, [item?.id, defaultAspect])

  useEffect(() => {
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current)
      retryTimerRef.current = null
    }
    setAttempt(0)
    setHdLoaded(false)
    setFailed(false)
    return () => {
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current)
        retryTimerRef.current = null
      }
    }
  }, [item?.id, sources.directSrc, sources.fallbackSrc])

  const handleImgRef = el => {
    if (el && el.complete && el.naturalWidth > 0) {
      if (el.naturalWidth >= 24 && el.naturalHeight >= 24) {
        const r = el.naturalWidth / el.naturalHeight
        setAspect(r >= 1.14 ? 'landscape' : r >= 0.88 ? 'square' : 'portrait')
      }
      if (!hdLoaded) setHdLoaded(true)
    }
  }

  return (
    <div
      className={`topic-row-thumb is-${aspect}` + (playable ? ' is-clickable-thumb' : '')}
      onClick={e => {
        if (playable && onPlay) {
          e.stopPropagation()
          onPlay(item)
        }
      }}
      title={playable ? '点击预览播放' : undefined}
    >
      {sources.previewSrc && (
        <span
          className={'topic-thumb-lqip' + (hdLoaded ? ' is-hidden' : '')}
          style={{ backgroundImage: `url("${sources.previewSrc}")` }}
        />
      )}
      {canTryHighRes ? (
        <img
          key={`${item?.id || 'run'}:${attempt}`}
          ref={handleImgRef}
          className={'topic-thumb-hd' + ((hdLoaded || !sources.previewSrc) ? ' is-loaded' : '')}
          src={src}
          alt={item?.title || '封面'}
          loading="eager"
          decoding="async"
          onLoad={e => {
            const w = e.currentTarget.naturalWidth
            const h = e.currentTarget.naturalHeight
            if (w >= 24 && h >= 24) {
              const r = w / h
              setAspect(r >= 1.14 ? 'landscape' : r >= 0.88 ? 'square' : 'portrait')
            }
            setHdLoaded(true)
          }}
          onError={() => {
            if (retryTimerRef.current) clearTimeout(retryTimerRef.current)
            if (attempt < COVER_RETRY_DELAYS_MS.length) {
              const nextAttempt = attempt + 1
              const delay = COVER_RETRY_DELAYS_MS[attempt]
              retryTimerRef.current = setTimeout(() => {
                retryTimerRef.current = null
                setAttempt(nextAttempt)
              }, delay)
            } else {
              setFailed(true)
            }
          }}
        />
      ) : !sources.previewSrc ? (
        <div className="topic-thumb-placeholder">
          {isImageNote ? <ImageIcon size={18}/> : isRepoNote ? <Layers size={18}/> : <Film size={18}/>}
        </div>
      ) : null}
      <span className="topic-thumb-kind">{isImageNote ? '图文' : isRepoNote ? '开源' : '视频'}</span>
    </div>
  )
}

export {
  buildAccountHistory, inferSlotFromLegacyText, inferXhsSlotFromLegacyText,
  resolvePlatformRowSlot, resolvePlatformRowSlotTargets, resolveXhsRowSlot,
}

export default function OpsMonitorWorkspace({ active = true, refreshAuth, onAlertCountChange, onWarningStateChange }) {
  const { user: currentUser, pages: pageStore } = useAccount()
  const [snapshot, setSnapshot, refreshOnShow] = usePageState('opsMonitor', null)
  const data = snapshot ?? {
    revision: 0,
    unresolvedErrorCount: 0,
    hasUnresolvedError: false,
    warningCount: 0,
    hasWarning: false,
    warningSummary: '',
    lastRunAt: null,
    lastSuccessAt: null,
    overdueAlert: null,
    workerOfflineAlert: null,
    xhsAccountsAlert: null,
    douyinAccountAlert: null,
    bilibiliAccountAlert: null,
    xAccountAlert: null,
    tiktokAccountAlert: null,
    instagramAccountAlert: null,
    youtubeAccountAlert: null,
    worker: null,
    standbyWorkers: [],
    toggleCatalog: [],
    deviceConfigs: {},
    clientDevices: [],
    agentDispatches: [],
    serverStatus: null,
    storageStatus: null,
    queue: { paused: false, runningCount: 0, queuedCount: 0, finishedCount: 0, activeTask: null, tasks: [] },
    controlCommands: [],
    activeQrSnapshots: [],
    config: null,
    activeDealsSummary: null,
    platforms: [],
    publicChannels: [],
    jobs: [],
    runs: [],
  }

  // 渐进式露出视图状态：设备列表默认全部收起，设备内后台程序默认单行收起（仅异常时自动展开）
  const [openInfraKeys, setOpenInfraKeys] = useState(() => new Set())
  const [svcGroupOverrides, setSvcGroupOverrides] = useState({})
  const autoExpandedAlarmsRef = useRef(new Set())
  const [listTab, setListTab] = useState('queue')
  const [openQueueIds, setOpenQueueIds] = useState(() => new Set())
  const [showFinishedQueueHistory, setShowFinishedQueueHistory] = useState(false)
  const [openRunIds, setOpenRunIds] = useState(() => new Set())
  const [selectedAccountId, setSelectedAccountId] = useState('')
  const [selectedPublicChannelKey, setSelectedPublicChannelKey] = useState('')
  const [dispatchDialogOpen, setDispatchDialogOpen] = useState(false)

  const [loading, setLoading] = useState(!snapshot)
  useEffect(() => {
    if (snapshot !== null) setLoading(false)
  }, [snapshot])
  const [refreshing, setRefreshing] = useState(false)
  const [roleRefreshTick, setRoleRefreshTick] = useState(0)
  const [onlyErrors, setOnlyErrors] = useState(false)
  const [ackingId, setAckingId] = useState('')
  const [queueBusyKey, setQueueBusyKey] = useState('')
  const [cmdBusyKey, setCmdBusyKey] = useState('')
  const [infraBusyKey, setInfraBusyKey] = useState('')
  const [toggleBusyKey, setToggleBusyKey] = useState('')
  const [cmdNotice, setCmdNotice] = useState('')
  const [cardCmdFeedback, setCardCmdFeedback] = useState({})
  const [qrCleanupNotice, setQrCleanupNotice] = useState('')
  const [qrModal, setQrModal] = useState(null)
  const [qrSnapshot, setQrSnapshot] = useState(null)
  const [qrImageDecoded, setQrImageDecoded] = useState(false)
  const [qrCaptureError, setQrCaptureError] = useState('')
  const [qrVerifying, setQrVerifying] = useState(false)
  const [qrFeedback, setQrFeedback] = useState('')
  const [qrAutoCatchup, setQrAutoCatchup] = useState(true)
  const [dispatchModeTab, setDispatchModeTab] = useState('search')
  const [dispatchPlats, setDispatchPlats] = useState(['xiaohongshu', 'douyin', 'bilibili'])
  const [dispatchFeedPlats, setDispatchFeedPlats] = useState(['x', 'tiktok', 'instagram', 'youtube'])
  const [dispatchTrendingPlats, setDispatchTrendingPlats] = useState(['github', 'hellogithub'])
  const [dispatchFavPlats, setDispatchFavPlats] = useState(['xiaohongshu', 'douyin'])
  const [dispatchFavWindow, setDispatchFavWindow] = useState('3m')
  const [dispatchFavSkipTheme, setDispatchFavSkipTheme] = useState(false)
  const [dispatchFavClearCache, setDispatchFavClearCache] = useState(false)
  const [dispatchKeywords, setDispatchKeywords] = useState('')
  const [dispatchPrioritize, setDispatchPrioritize] = useState(false)
  const [detailModalRunId, setDetailModalRunId] = useState('')
  const [detailChannelFilter, setDetailChannelFilter] = useState('all')
  const [detailMatchFilter, setDetailMatchFilter] = useState('all')
  const [runTopicsState, setRunTopicsState] = useState({ runId: '', loading: false, error: '', items: [] })
  const [previewPlayingItem, setPreviewPlayingItem] = useState(null)
  const runMediaCacheRef = useRef(new Map())
  const [error, setError] = useState('')

  const readVersion = useRef(0)
  const latestRevisionRef = useRef(Number(snapshot?.revision) || 0)
  const latestConfigRef = useRef(snapshot?.config || null)
  const isVisibleRef = useRef(active)
  const fastPollTimers = useRef([])
  const qrSessionSeqRef = useRef(0)
  const qrAbortRef = useRef(null)
  const qrModalRef = useRef(null)
  const qrSnapshotRef = useRef(null)
  const qrCaptureErrorRef = useRef('')
  const qrAutoCloseTimerRef = useRef(null)
  const qrExpiryTimerRef = useRef(null)
  const qrDialogRef = useRef(null)
  const lastFocusElRef = useRef(null)
  const loadAbortRef = useRef(null)
  const latestWorkerBusyRef = useRef(false)
  const [qrWaitStage, setQrWaitStage] = useState('capturing')

  isVisibleRef.current = active
  qrModalRef.current = qrModal
  qrSnapshotRef.current = qrSnapshot
  qrCaptureErrorRef.current = qrCaptureError
  latestWorkerBusyRef.current = (data.worker?.status === 'online_busy') || ((data.queue?.runningCount || 0) > 0)

  function toggleInfra(key) {
    setOpenInfraKeys(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  function toggleQueueRow(id) {
    setOpenQueueIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function toggleRunRow(id) {
    setOpenRunIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function abortActiveQrRequests() {
    if (qrAbortRef.current) {
      try { qrAbortRef.current.abort() } catch {}
      qrAbortRef.current = null
    }
  }

  function abortInFlightMonitorLoad() {
    if (loadAbortRef.current) {
      try { loadAbortRef.current.abort() } catch {}
      loadAbortRef.current = null
    }
  }

  async function safeRefreshAuthBounded() {
    if (!refreshAuth) return
    await Promise.race([
      Promise.resolve().then(() => refreshAuth()),
      new Promise(r => setTimeout(r, 5000)),
    ]).catch(() => {})
  }

  async function fetchJsonWithDeadline(url, init, deadlineMs, parentSignal) {
    const remainingMs = deadlineMs - Date.now()
    if (remainingMs <= 0) throw new Error('DEADLINE_EXCEEDED')
    const ac = new AbortController()
    const onParentAbort = () => ac.abort()
    if (parentSignal) {
      if (parentSignal.aborted) throw new Error('SESSION_ABORTED')
      parentSignal.addEventListener('abort', onParentAbort, { once: true })
    }
    const timer = setTimeout(() => ac.abort(), Math.max(80, remainingMs))
    try {
      const res = await fetch(url, { ...init, signal: ac.signal })
      const rawText = await res.text()
      let json = null
      if (rawText) {
        try { json = JSON.parse(rawText) } catch { json = null }
      }
      return { res, json }
    } catch (err) {
      if (Date.now() >= deadlineMs) throw new Error('DEADLINE_EXCEEDED')
      throw err
    } finally {
      clearTimeout(timer)
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort)
    }
  }

  function clearFastPollTimers() {
    for (const t of fastPollTimers.current) clearTimeout(t)
    fastPollTimers.current = []
  }

  function syncTopicsConfigStore(bestConfig) {
    if (!bestConfig || typeof bestConfig !== 'object') return
    try {
      const topicsEntry = pageStore?.('topics')
      const curTopics = topicsEntry?.read?.()
      if (curTopics && typeof curTopics === 'object') {
        const mergedCfg = mergeMonotonicWeeklyConfig(curTopics.weeklyHotConfig, bestConfig)
        if (mergedCfg !== curTopics.weeklyHotConfig) {
          topicsEntry.write({ ...curTopics, weeklyHotConfig: mergedCfg })
        }
      }
    } catch {}
  }

  function applySnapshot(next) {
    if (!next || typeof next !== 'object') return false
    const rawRev = Number(next.revision)
    const hasPosRev = Number.isFinite(rawRev) && rawRev > 0
    if (latestRevisionRef.current > 0 && (!hasPosRev || rawRev < latestRevisionRef.current)) {
      return false
    }
    if (hasPosRev && rawRev > latestRevisionRef.current) {
      latestRevisionRef.current = rawRev
    }
    const normalized = pageResult('opsMonitor', next)
    const curTopicsCfg = pageStore?.('topics')?.read?.()?.weeklyHotConfig || null
    const bestConfig = mergeMonotonicWeeklyConfig(
      mergeMonotonicWeeklyConfig(latestConfigRef.current, mergeMonotonicWeeklyConfig(snapshot?.config, curTopicsCfg)),
      normalized.config,
    )
    if (bestConfig) {
      latestConfigRef.current = bestConfig
      normalized.config = bestConfig
      syncTopicsConfigStore(bestConfig)
    }
    if (next.activeDealsSummary === undefined && snapshot?.activeDealsSummary) {
      normalized.activeDealsSummary = snapshot.activeDealsSummary
    }
    setSnapshot(normalized)
    onAlertCountChange?.(normalized.unresolvedErrorCount || 0)
    onWarningStateChange?.(normalized.warningCount || 0, normalized.warningSummary || '')
    return true
  }

  async function load({ manual = false, silentError = false } = {}) {
    const version = ++readVersion.current
    abortInFlightMonitorLoad()
    const loadCtrl = new AbortController()
    loadAbortRef.current = loadCtrl
    if (manual) setRefreshing(true)
    try {
      const { res, json: parsedJson } = await fetchJsonWithDeadline(
        '/api/workbench?opsMonitor=1',
        {},
        Date.now() + 8000,
        loadCtrl.signal
      )
      const json = parsedJson || {}
      if (version !== readVersion.current || loadCtrl.signal.aborted) return
      if (res.status === 401) {
        await safeRefreshAuthBounded()
        return
      }
      if (!res.ok) throw new Error(json.error || '无法读取运维监控状态')
      applySnapshot(json)
      setError('')
    } catch (err) {
      if (loadCtrl.signal.aborted || version !== readVersion.current) return
      if (!silentError) {
        setError(err?.message === 'DEADLINE_EXCEEDED' ? '刷新运维监控数据超时，请稍后点击刷新重试' : (err?.message || '读取失败'))
      }
    } finally {
      if (loadAbortRef.current === loadCtrl) loadAbortRef.current = null
      if (manual) setRefreshing(false)
      if (version === readVersion.current) setLoading(false)
    }
  }

  useEffect(() => {
    if (snapshot && typeof snapshot.unresolvedErrorCount === 'number') {
      onAlertCountChange?.(snapshot.unresolvedErrorCount)
      onWarningStateChange?.(snapshot.warningCount || 0, snapshot.warningSummary || '')
    }
  }, [snapshot?.unresolvedErrorCount, snapshot?.warningCount, snapshot?.warningSummary])

  useEffect(() => {
    refreshOnShow(() => load())
    const stop = watchRefresh(() => {
      if (isVisibleRef.current) load()
    }, 15000)
    const onRouteLeaveMonitor = () => {
      if (typeof window === 'undefined') return
      const hashPage = (window.location.hash || '').replace(/^#\/?/, '').split('/')[0]
      if (hashPage && hashPage !== 'monitor') {
        isVisibleRef.current = false
        clearFastPollTimers()
        if (qrModalRef.current) {
          void closeAndBurnQrModal({ closeRemoteTab: true, restoreFocus: false })
        }
      }
    }
    window.addEventListener('hashchange', onRouteLeaveMonitor)
    window.addEventListener('popstate', onRouteLeaveMonitor)
    return () => {
      window.removeEventListener('hashchange', onRouteLeaveMonitor)
      window.removeEventListener('popstate', onRouteLeaveMonitor)
      readVersion.current++
      clearFastPollTimers()
      abortInFlightMonitorLoad()
      abortActiveQrRequests()
      if (qrAutoCloseTimerRef.current) clearTimeout(qrAutoCloseTimerRef.current)
      if (qrExpiryTimerRef.current) clearTimeout(qrExpiryTimerRef.current)
      if (qrModalRef.current) {
        void burnServerQrWithRetry(qrModalRef.current, true, { burnOwnedSlot: true })
      }
      stop()
    }
  }, [])

  function expireActiveQrSnapshot(reasonMsg, targetOverride = null) {
    const modalNow = qrModalRef.current
    const snapNow = qrSnapshotRef.current
    const burnTarget = targetOverride || (modalNow ? {
      platform: modalNow.platform,
      slot: modalNow.slot,
      ...(snapNow?.commandId || modalNow.commandId ? { commandId: snapNow?.commandId || modalNow.commandId } : {}),
      ...(snapNow?.qrSessionId || modalNow.qrSessionId ? { qrSessionId: snapNow?.qrSessionId || modalNow.qrSessionId } : {}),
    } : null)
    qrSessionSeqRef.current++
    abortActiveQrRequests()
    if (qrExpiryTimerRef.current) {
      clearTimeout(qrExpiryTimerRef.current)
      qrExpiryTimerRef.current = null
    }
    setQrVerifying(false)
    setQrSnapshot(null)
    qrSnapshotRef.current = null
    setQrImageDecoded(false)
    setQrFeedback('')
    setCmdBusyKey(cur => (cur.startsWith('qr:') || cur.startsWith('verify:') ? '' : cur))
    qrCaptureErrorRef.current = reasonMsg
    setQrCaptureError(reasonMsg)
    if (modalNow) {
      const resetModal = { ...modalNow, commandId: '' }
      qrModalRef.current = resetModal
      setQrModal(resetModal)
    }
    if (burnTarget && burnTarget.platform) {
      void burnServerQrWithRetry(burnTarget, true, { burnOwnedSlot: true })
    }
  }

  // 独立到期硬定时器：二维码满 3 分钟有效期立即清图、取消核验轮询并同步向服务端发送销毁与关页指令
  useEffect(() => {
    if (qrExpiryTimerRef.current) {
      clearTimeout(qrExpiryTimerRef.current)
      qrExpiryTimerRef.current = null
    }
    if (!qrSnapshot?.available || !qrSnapshot?.expiresAt) return undefined
    const expMs = Date.parse(qrSnapshot.expiresAt)
    if (!Number.isFinite(expMs)) return undefined
    const targetForExpiry = {
      platform: qrSnapshot.platform || qrModalRef.current?.platform || '',
      slot: qrSnapshot.slot || qrModalRef.current?.slot || 'default',
      ...(qrSnapshot.commandId ? { commandId: qrSnapshot.commandId } : {}),
      ...(qrSnapshot.qrSessionId || qrModalRef.current?.qrSessionId
        ? { qrSessionId: qrSnapshot.qrSessionId || qrModalRef.current?.qrSessionId }
        : {}),
    }
    const delayMs = Math.max(0, expMs - Date.now())
    qrExpiryTimerRef.current = setTimeout(() => {
      expireActiveQrSnapshot('该二维码临时截图已到期自动销毁，请点击「刷新二维码」获取新码', targetForExpiry)
    }, delayMs)
    return () => {
      if (qrExpiryTimerRef.current) {
        clearTimeout(qrExpiryTimerRef.current)
        qrExpiryTimerRef.current = null
      }
    }
  }, [qrSnapshot?.commandId, qrSnapshot?.expiresAt, qrSnapshot?.available])

  useEffect(() => {
    if (!active) {
      clearFastPollTimers()
      setSelectedAccountId('')
      setDispatchDialogOpen(false)
      setDetailModalRunId('')
      setPreviewPlayingItem(null)
      if (qrModalRef.current) {
        void closeAndBurnQrModal({ closeRemoteTab: true, restoreFocus: false })
      }
    }
  }, [active])

  useEffect(() => {
    if (!detailModalRunId) return undefined
    let cancelled = false
    setRunTopicsState({ runId: detailModalRunId, loading: true, error: '', items: [], weeklySummary: null })
    ;(async () => {
      try {
        const res = await fetch('/api/workbench?opsRunTopics=' + encodeURIComponent(detailModalRunId))
        const json = await res.json().catch(() => ({}))
        if (cancelled) return
        if (res.status === 401) {
          await safeRefreshAuthBounded()
          return
        }
        if (!res.ok) throw new Error(json.error || '读取该次运行内容详情失败')
        setRunTopicsState({
          runId: detailModalRunId,
          loading: false,
          error: '',
          items: Array.isArray(json.items) ? json.items : [],
          weeklySummary: json.weeklySummary || null,
        })
      } catch (err) {
        if (cancelled) return
        setRunTopicsState({
          runId: detailModalRunId,
          loading: false,
          error: err?.message || '读取失败',
          items: [],
          weeklySummary: null,
        })
      }
    })()
    return () => { cancelled = true }
  }, [detailModalRunId])

  const [adoptingPropId, setAdoptingPropId] = useState('')
  async function adoptSummaryProposalFromOps(summaryId, proposalId) {
    if (!summaryId || !proposalId || adoptingPropId) return
    setAdoptingPropId(proposalId)
    setError('')
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'topics.adoptSummaryProposal',
          input: { summaryId, proposalId },
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) {
        await safeRefreshAuthBounded()
        return
      }
      if (!res.ok) throw new Error(json.error || '采纳候选选题失败')
      try {
        const topicsStore = pageStore?.('topics')
        if (topicsStore) {
          topicsStore.needsFullRefresh = true
        }
      } catch {}
      setRunTopicsState(cur => {
        if (!cur.weeklySummary || cur.weeklySummary.id !== summaryId) return cur
        const updatedSum = (Array.isArray(json.weeklySummaries) ? json.weeklySummaries.find(s => s && s.id === summaryId) : null) || {
          ...cur.weeklySummary,
          proposals: (cur.weeklySummary.proposals || []).map(p =>
            p.id === proposalId ? { ...p, adoptedTopicId: json.collectedId || 'adopted' } : p
          ),
        }
        return { ...cur, weeklySummary: updatedSum }
      })
      setCmdNotice(`已采纳进正式选题库：「${json.topic?.title || '新选题'}」`)
    } catch (err) {
      setError(err.message)
    } finally {
      setAdoptingPropId('')
    }
  }

  function openRunDetailModal(runObj, initialChannelKey = 'all') {
    if (!runObj?.runId) return
    setDetailChannelFilter(initialChannelKey || 'all')
    setDetailMatchFilter('all')
    setDetailModalRunId(runObj.runId)
  }

  function jumpToReferenceLibrary() {
    try {
      pageStore?.('topics.partition')?.write?.('参考')
    } catch {}
    setDetailModalRunId('')
    if (typeof window !== 'undefined') {
      window.location.hash = '#topics'
    }
  }

  // 设备与云服务平时默认全收起；仅当某一项首次出现红灯严重异常时自动展开该项提醒
  const macOfflineOrRed = data.worker?.status === 'offline' || data.worker?.systemMetrics?.lamp === 'red'
  const volcRed = data.serverStatus?.lamp === 'red'
  const dbRed = data.storageStatus?.lamp === 'red'
  useEffect(() => {
    const toOpen = []
    if (macOfflineOrRed && !autoExpandedAlarmsRef.current.has('mac')) {
      autoExpandedAlarmsRef.current.add('mac')
      toOpen.push('mac')
    } else if (!macOfflineOrRed) {
      autoExpandedAlarmsRef.current.delete('mac')
    }
    if (volcRed && !autoExpandedAlarmsRef.current.has('volc')) {
      autoExpandedAlarmsRef.current.add('volc')
      toOpen.push('volc')
    } else if (!volcRed) {
      autoExpandedAlarmsRef.current.delete('volc')
    }
    if (dbRed && !autoExpandedAlarmsRef.current.has('db')) {
      autoExpandedAlarmsRef.current.add('db')
      toOpen.push('db')
    } else if (!dbRed) {
      autoExpandedAlarmsRef.current.delete('db')
    }
    if (toOpen.length > 0) {
      setOpenInfraKeys(prev => {
        const next = new Set(prev)
        for (const k of toOpen) next.add(k)
        return next
      })
    }
  }, [macOfflineOrRed, volcRed, dbRed])

  async function acknowledge(input, busyKey) {
    if (ackingId) return
    setAckingId(busyKey)
    setError('')
    try {
      readVersion.current++
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'ops.acknowledgeErrors', input }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) {
        await safeRefreshAuthBounded()
        return
      }
      if (!res.ok) throw new Error(json.error || '更新报错状态失败')
      applySnapshot(json)
    } catch (err) {
      setError(err.message)
    } finally {
      setAckingId('')
    }
  }

  async function enqueueTask(mode = 'default', customPlatforms = null, ruleId = '') {
    if (queueBusyKey) return
    const key = mode === 'rule'
      ? `rule:${ruleId}`
      : mode === 'single'
        ? `single:${(customPlatforms || [])[0] || ''}`
        : (mode === 'overseas' ? 'enqueue_overseas' : 'enqueue')
    setQueueBusyKey(key)
    setError('')
    try {
      readVersion.current++
      let input
      if (mode === 'rule' && ruleId) {
        input = {
          ruleId,
          prioritize: dispatchPrioritize,
        }
      } else if (mode === 'single' && Array.isArray(customPlatforms) && customPlatforms.length > 0) {
        const p = customPlatforms[0]
        const isOverseasFeed = p === 'tiktok' || p === 'instagram'
        const isTrendingBoard = p === 'github' || p === 'hellogithub'
        input = {
          kind: isOverseasFeed ? 'overseas_feed' : 'weekly_hot',
          ...(isTrendingBoard ? { ruleMode: 'trending' } : {}),
          platforms: [p],
          prioritize: true,
        }
      } else if (mode === 'single_feed' && Array.isArray(customPlatforms) && customPlatforms.length > 0) {
        input = {
          kind: 'overseas_feed',
          ruleMode: 'feed',
          platforms: [customPlatforms[0]],
          prioritize: true,
        }
      } else if (mode === 'youtube_feed_single') {
        input = {
          kind: 'overseas_feed',
          ruleMode: 'feed',
          platforms: ['youtube'],
          prioritize: true,
        }
      } else if (mode === 'single_favorites' && Array.isArray(customPlatforms) && customPlatforms.length > 0) {
        input = {
          kind: 'favorite_sync',
          ruleMode: 'favorites',
          platforms: [customPlatforms[0]],
          prioritize: true,
        }
      } else if (mode === 'custom_favorites') {
        input = {
          kind: 'favorite_sync',
          ruleMode: 'favorites',
          platforms: dispatchFavPlats,
          overseas: {
            skipThemeFilter: Boolean(dispatchFavSkipTheme),
            publishWindow: dispatchFavWindow,
            clearCache: Boolean(dispatchFavClearCache),
          },
          prioritize: dispatchPrioritize,
        }
      } else if (mode === 'youtube_favorites_single') {
        input = {
          kind: 'youtube_favorites',
          ruleMode: 'favorites',
          platforms: ['youtube'],
          prioritize: true,
        }
      } else if (mode === 'custom_summary') {
        input = {
          kind: 'topic_summary',
          ruleMode: 'summary',
          prioritize: dispatchPrioritize,
        }
      } else if (mode === 'custom_trending') {
        input = {
          kind: 'weekly_hot',
          ruleMode: 'trending',
          platforms: dispatchTrendingPlats,
          prioritize: dispatchPrioritize,
        }
      } else if (mode === 'custom_feed') {
        input = {
          kind: 'overseas_feed',
          ruleMode: 'feed',
          platforms: dispatchFeedPlats,
          prioritize: dispatchPrioritize,
        }
      } else if (mode === 'custom') {
        input = {
          kind: 'weekly_hot',
          ruleMode: 'search',
          platforms: dispatchPlats,
          ...(dispatchKeywords.trim() ? { keywords: dispatchKeywords } : {}),
          prioritize: dispatchPrioritize,
        }
      } else if (mode === 'overseas') {
        input = { kind: 'overseas_feed', platforms: ['x', 'tiktok', 'instagram'], prioritize: dispatchPrioritize }
      } else {
        input = { kind: 'weekly_hot', prioritize: dispatchPrioritize }
      }
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'ops.enqueueTask', input }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) {
        await safeRefreshAuthBounded()
        return false
      }
      if (!res.ok) throw new Error(json.error || '派发任务失败')
      if (json.monitor) applySnapshot(json.monitor)
      else await load()
      setDispatchDialogOpen(false)
      if (mode === 'custom') {
        setDispatchKeywords('')
        setDispatchPrioritize(false)
      }
      setListTab('queue')
      setCmdNotice(`已加入排队：${json.task?.title || '抓取任务'}`)
      return true
    } catch (err) {
      setError(err.message)
      return false
    } finally {
      setQueueBusyKey('')
    }
  }

  async function manageQueue(operation, taskId = '', extraInput = {}) {
    const busyKey = `${operation}:${taskId || extraInput.slot || extraInput.platform || ''}`
    if (queueBusyKey) return
    setQueueBusyKey(busyKey)
    setError('')
    try {
      readVersion.current++
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'ops.manageQueue',
          input: { operation, ...(taskId ? { taskId } : {}), ...extraInput },
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) {
        await safeRefreshAuthBounded()
        return
      }
      if (!res.ok) throw new Error(json.error || '队列操作失败')
      applySnapshot(json)
    } catch (err) {
      setError(err.message)
    } finally {
      setQueueBusyKey('')
    }
  }

  async function runStorageAction(actionName, label) {
    if (infraBusyKey) return
    setInfraBusyKey(actionName)
    setError('')
    try {
      readVersion.current++
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: actionName, input: {} }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) {
        await safeRefreshAuthBounded()
        return
      }
      if (!res.ok) throw new Error(json.error || `${label}失败`)
      if (json.monitor) applySnapshot(json.monitor)
      else await load()
      if (actionName === 'ops.backupDatabase') {
        setCmdNotice(json.backup?.skipped ? '当前数据库为空，无需生成快照' : '已完成一次数据库在线快照备份')
      } else {
        const c = json.cleanup || {}
        const total = typeof c.totalCleaned === 'number'
          ? c.totalCleaned
          : ((c.reviewCleaned || 0) + (c.coverCleaned || 0) + (c.studioCleaned || 0) + (c.topicThumbsCleaned || 0))
        const rem = Number(c.remainingExpiredFiles) || 0
        if (c.partialFailure) {
          const scopeText = Array.isArray(c.errors) && c.errors.length > 0
            ? c.errors.map(e => `${e.label || e.scope}：${e.message || '执行失败'}`).join('；')
            : `${c.failedItemsCount || 1} 项文件未能完成删除`
          const remSuffix = rem > 0 ? `（仍剩 ${rem} 项到期文件待重试）` : ''
          setError(total > 0
            ? `已清理 ${total} 项到期媒体，但部分子项失败（${scopeText}）${remSuffix}`
            : `清理到期媒体遇到失败（${scopeText}）${remSuffix}`)
        } else if (total > 0) {
          setCmdNotice(rem > 0
            ? `已清理 ${total} 项到期临时媒体文件（另有 ${rem} 项因审阅或引用保护暂保留）`
            : `已清理 ${total} 项到期临时媒体文件`)
        } else if (rem > 0) {
          setCmdNotice(`巡检完成，当前有 ${rem} 项到期记录处于保护状态暂不删除`)
        } else {
          setCmdNotice('巡检完成，当前没有待清理的到期媒体')
        }
      }
    } catch (err) {
      setError(err.message)
    } finally {
      setInfraBusyKey('')
    }
  }

  function scheduleFastFollowupLoads() {
    clearFastPollTimers()
    if (!isVisibleRef.current || (typeof document !== 'undefined' && document.hidden)) return
    fastPollTimers.current = [1500, 3800, 7500].map(delay => setTimeout(() => {
      if (isVisibleRef.current && (typeof document === 'undefined' || !document.hidden)) {
        load()
      }
    }, delay))
  }

  function buildDispatchNoticeText(cmdTitle, deduplicated) {
    const wStatus = data.worker?.status || 'never_connected'
    const isBusy = wStatus === 'online_busy' || (data.queue?.runningCount || 0) > 0
    if (deduplicated) return `指令已在队列等待响应：${cmdTitle}`
    if (wStatus === 'offline' || wStatus === 'never_connected') {
      return `指令已入队（${cmdTitle}）：等待 Mac mini 上线后执行（保留 10 分钟）`
    }
    if (isBusy) {
      return `指令已入队（${cmdTitle}）：当前抓取完成后自动执行`
    }
    return `已发送给 Mac mini：${cmdTitle}`
  }

  async function sendControlCommand(input, busyKey, { silentNotice = false, deadlineMs = 0, signal = null } = {}) {
    if (cmdBusyKey) return null
    setCmdBusyKey(busyKey)
    setError('')
    if (!silentNotice) setCmdNotice('')
    try {
      readVersion.current++
      const effDeadline = deadlineMs > 0 ? deadlineMs : (Date.now() + 20_000)
      const { res, json: parsedJson } = await fetchJsonWithDeadline(
        '/api/workbench',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'ops.sendWorkerCommand', input }),
        },
        effDeadline,
        signal
      )
      const json = parsedJson || {}
      if (res.status === 401) {
        const authMsg = '登录会话已失效，请重新登录工作台后再试'
        if (isVisibleRef.current && !silentNotice) setError(authMsg)
        await safeRefreshAuthBounded()
        return { __dispatchError: authMsg, __unauthorized: true }
      }
      if (!res.ok) {
        const httpErr = new Error(json.error || '发送远程控制指令失败')
        httpErr.status = res.status
        httpErr.httpRejected = true
        throw httpErr
      }
      if (json.monitor && isVisibleRef.current) applySnapshot(json.monitor)
      const cmdTitle = json.command?.title || '远程指令'
      if (!silentNotice && isVisibleRef.current) {
        setCmdNotice(buildDispatchNoticeText(cmdTitle, json.deduplicated))
      }
      if (isVisibleRef.current) scheduleFastFollowupLoads()
      return json
    } catch (err) {
      if (signal?.aborted) return null
      const msg = err?.message === 'DEADLINE_EXCEEDED' ? '发送远程控制指令超时，请检查网络连接后重试' : (err?.message || '发送指令失败')
      if (isVisibleRef.current && !silentNotice) setError(msg)
      return { __dispatchError: msg, __status: err?.status || 0, __httpRejected: Boolean(err?.httpRejected) }
    } finally {
      setCmdBusyKey(cur => (cur === busyKey ? '' : cur))
    }
  }

  async function handleOpenPlatformOnNode(acc, busyOpenKey) {
    setCardCmdFeedback(cur => ({
      ...cur,
      [acc.id]: { tone: 'pending', text: '正在唤醒 Mac mini 对应浏览器窗口…' },
    }))
    const sent = await sendControlCommand(
      { command: 'open_platform', platform: acc.platform, slot: acc.slot },
      busyOpenKey
    )
    const cmdId = sent?.command?.id || ''
    if (!cmdId) {
      if (isVisibleRef.current) {
        setCardCmdFeedback(cur => ({
          ...cur,
          [acc.id]: { tone: 'err', text: sent?.__dispatchError || '发送打开窗口指令失败，请重试' },
        }))
      }
      return
    }
    const deadline = Date.now() + 18_000
    while (Date.now() < deadline && isVisibleRef.current) {
      await new Promise(r => setTimeout(r, 900))
      if (!isVisibleRef.current) return
      try {
        const { res, json } = await fetchJsonWithDeadline(
          '/api/workbench?opsCommand=' + encodeURIComponent(cmdId),
          {},
          Math.min(deadline, Date.now() + 5000),
          null
        )
        if (!res.ok || !json?.command) continue
        const c = json.command
        if (c.status === 'pending' || c.status === 'executing') continue
        if (c.status === 'succeeded') {
          const okText = c.resultSummary || `已在 Mac mini 弹出 ${acc.title} 窗口`
          const isLockedNotice = Boolean(c.screenLocked && !c.alreadyLoggedIn) || /锁屏/.test(okText)
          setCardCmdFeedback(cur => ({ ...cur, [acc.id]: { tone: isLockedNotice ? 'warn' : 'ok', text: okText } }))
          setCmdNotice(okText)
          void load({ silentError: true })
        } else {
          const errText = c.error || 'Mac mini 打开浏览器窗口失败，请检查节点是否在线'
          setCardCmdFeedback(cur => ({ ...cur, [acc.id]: { tone: 'err', text: errText } }))
          setError(errText)
          void load({ silentError: true })
        }
        return
      } catch {}
    }
    if (isVisibleRef.current) {
      setCardCmdFeedback(cur => ({
        ...cur,
        [acc.id]: { tone: 'err', text: '等待 Mac mini 打开窗口回执超时，请检查节点在线状态' },
      }))
    }
  }

  async function burnServerQrWithRetry(modalTarget, closeRemoteTab = true, { burnOwnedSlot = false } = {}) {
    if (!modalTarget) return
    const payload = {
      action: 'ops.clearQrSnapshot',
      input: {
        platform: modalTarget.platform,
        slot: modalTarget.slot,
        ...(modalTarget.commandId ? { commandId: modalTarget.commandId } : {}),
        ...(modalTarget.qrSessionId ? { qrSessionId: modalTarget.qrSessionId } : {}),
        ...(burnOwnedSlot ? { burnOwnedSlot: true } : {}),
        closeRemoteTab: Boolean(closeRemoteTab),
      },
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const { res } = await fetchJsonWithDeadline(
          '/api/workbench',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          },
          Date.now() + 8000,
          null
        )
        if (res.ok) return
        if (res.status === 401) {
          setQrCleanupNotice('登录会话已失效，服务端将在 3 分钟到期后自动销毁临时扫码截图')
          void safeRefreshAuthBounded()
          return
        }
      } catch {}
      if (attempt === 0) await new Promise(r => setTimeout(r, 600))
    }
    setQrCleanupNotice('清理远端临时扫码截图时网络波动，服务端将在到期后自动销毁')
  }

  async function requestQrCapture(acc, triggerEl = null) {
    const target = acc || qrModalRef.current
    if (!target) return
    setSelectedAccountId('')
    if (triggerEl instanceof HTMLElement) {
      lastFocusElRef.current = triggerEl
    } else if (!qrModalRef.current && typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
      lastFocusElRef.current = document.activeElement
    }

    if (qrAutoCloseTimerRef.current) {
      clearTimeout(qrAutoCloseTimerRef.current)
      qrAutoCloseTimerRef.current = null
    }
    abortActiveQrRequests()
    const sessionAbort = new AbortController()
    qrAbortRef.current = sessionAbort

    const prevModal = qrModalRef.current
    const mySeq = ++qrSessionSeqRef.current
    const qrSessionId = `qrs-${Date.now().toString(36)}-${mySeq}`

    setQrSnapshot(null)
    qrSnapshotRef.current = null
    setQrImageDecoded(false)
    setQrFeedback('')
    setQrCleanupNotice('')
    qrCaptureErrorRef.current = ''
    setQrCaptureError('')
    setQrVerifying(false)
    if (!prevModal) {
      setQrAutoCatchup(Boolean(target.isBlocked))
    }

    if (prevModal && (prevModal.platform !== target.platform || prevModal.slot !== target.slot)) {
      void burnServerQrWithRetry(prevModal, true, { burnOwnedSlot: true })
    }

    const workerNowStatus = data.worker?.status || 'never_connected'
    const workerInitiallyBusy = workerNowStatus === 'online_busy' || (data.queue?.runningCount || 0) > 0
    setQrWaitStage(workerInitiallyBusy ? 'queued_busy' : (workerNowStatus === 'offline' || workerNowStatus === 'never_connected' ? 'queued_offline' : 'capturing'))

    const captureDeadline = Date.now() + 32_000
    const queueTtlDeadline = Date.now() + 10 * 60 * 1000
    setQrModal({
      sessionSeq: mySeq,
      qrSessionId,
      commandId: '',
      captureDeadline,
      queueTtlDeadline,
      workerInitiallyBusy,
      platform: target.platform,
      slot: target.slot,
      title: target.title,
      accountName: target.accountName || '',
      isBlocked: Boolean(target.isBlocked),
    })

    const sent = await sendControlCommand(
      { command: 'capture_login_qr', platform: target.platform, slot: target.slot, qrSessionId },
      `qr:${target.platform}:${target.slot}`,
      { silentNotice: true, deadlineMs: captureDeadline, signal: sessionAbort.signal }
    )

    if (qrSessionSeqRef.current !== mySeq) {
      void burnServerQrWithRetry({
        platform: target.platform,
        slot: target.slot,
        ...(sent?.command?.id ? { commandId: sent.command.id } : {}),
        qrSessionId,
      }, true)
      return
    }

    if (!sent?.command?.id) {
      const errMsg = sent?.__dispatchError || '发送远程截图指令失败，请检查连接后点击「刷新二维码」重试'
      qrCaptureErrorRef.current = errMsg
      setQrCaptureError(errMsg)
      if (!sent?.__unauthorized && !sent?.__httpRejected) {
        void burnServerQrWithRetry({
          platform: target.platform,
          slot: target.slot,
          qrSessionId,
        }, true)
      }
      return
    }

    setQrModal(cur => (cur && cur.sessionSeq === mySeq ? { ...cur, commandId: sent.command.id } : cur))
  }

  async function closeAndBurnQrModal({ closeRemoteTab = true, restoreFocus = true } = {}) {
    const current = qrModalRef.current
    qrSessionSeqRef.current++
    abortActiveQrRequests()
    if (qrAutoCloseTimerRef.current) {
      clearTimeout(qrAutoCloseTimerRef.current)
      qrAutoCloseTimerRef.current = null
    }
    if (qrExpiryTimerRef.current) {
      clearTimeout(qrExpiryTimerRef.current)
      qrExpiryTimerRef.current = null
    }
    setQrModal(null)
    qrModalRef.current = null
    setQrSnapshot(null)
    qrSnapshotRef.current = null
    setQrImageDecoded(false)
    qrCaptureErrorRef.current = ''
    setQrCaptureError('')
    setQrFeedback('')
    setQrVerifying(false)
    setCmdBusyKey(cur => (cur.startsWith('qr:') || cur.startsWith('verify:') ? '' : cur))

    if (restoreFocus && lastFocusElRef.current && typeof lastFocusElRef.current.focus === 'function') {
      const el = lastFocusElRef.current
      lastFocusElRef.current = null
      setTimeout(() => { try { el.focus() } catch {} }, 0)
    }

    if (current) {
      await burnServerQrWithRetry(current, closeRemoteTab, { burnOwnedSlot: true })
    }
  }

  async function verifyScannedQrLogin() {
    const currentModal = qrModalRef.current
    const currentSnap = qrSnapshotRef.current
    if (!currentModal || !currentModal.commandId || qrVerifying) return
    if (!currentSnap?.available || currentSnap.commandId !== currentModal.commandId || !qrImageDecoded) {
      setQrFeedback('请等待当前最新二维码画面加载并解码完成后再核验')
      return
    }
    const expMs = Date.parse(currentSnap.expiresAt || '')
    if (Number.isFinite(expMs) && Date.now() >= expMs) {
      expireActiveQrSnapshot('该二维码临时截图已到期自动销毁，请点击「刷新二维码」获取新码')
      return
    }

    const mySeq = currentModal.sessionSeq
    const shouldAutoCatchup = qrAutoCatchup
    const targetPlat = currentModal.platform
    const sessionSignal = qrAbortRef.current?.signal
    const deadline = Date.now() + 22_000
    setQrVerifying(true)
    setQrFeedback('正在通知 Mac mini 实时核验登录态…')
    try {
      const sent = await sendControlCommand(
        {
          command: 'verify_login',
          platform: currentModal.platform,
          slot: currentModal.slot,
          captureCommandId: currentModal.commandId,
          ...(currentModal.qrSessionId ? { qrSessionId: currentModal.qrSessionId } : {}),
        },
        `verify:${currentModal.platform}:${currentModal.slot}`,
        { silentNotice: true, deadlineMs: deadline, signal: sessionSignal }
      )
      if (qrSessionSeqRef.current !== mySeq || sessionSignal?.aborted) return
      const verifyCmdId = sent?.command?.id || ''
      if (!verifyCmdId) {
        setQrFeedback(sent?.__dispatchError || '核验指令发送失败，请检查网络或刷新二维码后重试')
        return
      }

      let finished = false
      let hadNetworkError = false
      while (Date.now() < deadline && qrSessionSeqRef.current === mySeq && !sessionSignal?.aborted) {
        const waitSlice = Math.min(1100, Math.max(0, deadline - Date.now()))
        if (waitSlice <= 0) break
        await new Promise(r => setTimeout(r, waitSlice))
        if (qrSessionSeqRef.current !== mySeq || sessionSignal?.aborted || Date.now() >= deadline) break
        try {
          const { res, json } = await fetchJsonWithDeadline(
            '/api/workbench?opsCommand=' + encodeURIComponent(verifyCmdId),
            {},
            deadline,
            sessionSignal
          )
          if (qrSessionSeqRef.current !== mySeq || sessionSignal?.aborted) return
          if (res.status === 401) {
            setQrFeedback('登录会话已过期，请重新登录工作台后再试')
            await safeRefreshAuthBounded()
            return
          }
          if (!res.ok || !json?.command) {
            hadNetworkError = true
            continue
          }
          hadNetworkError = false
          const vCmd = json.command
          if (vCmd.status === 'pending' || vCmd.status === 'executing') continue
          finished = true
          if (vCmd.status === 'succeeded' && vCmd.verified === true) {
            setQrVerifying(false)
            setQrSnapshot(null)
            qrSnapshotRef.current = null
            setQrImageDecoded(false)
            setQrFeedback(shouldAutoCatchup
              ? '扫码核验通过！已自动恢复正常并派发补抓，内存截图已销毁。'
              : '扫码核验通过！登录态已恢复正常，内存截图已销毁。')
            if (shouldAutoCatchup && targetPlat) {
              void enqueueTask('single', [targetPlat])
            } else {
              void load({ silentError: true })
            }
            qrAutoCloseTimerRef.current = setTimeout(() => {
              if (qrSessionSeqRef.current === mySeq && isVisibleRef.current) {
                void closeAndBurnQrModal({ closeRemoteTab: false })
              }
            }, 900)
          } else {
            setQrFeedback(vCmd.error || vCmd.resultSummary || '暂未检测到目标槽位有效登录会话，请确认手机端已点确认登录')
          }
          break
        } catch (err) {
          if (sessionSignal?.aborted) return
          if (err?.message === 'DEADLINE_EXCEEDED' || Date.now() >= deadline) break
          hadNetworkError = true
        }
      }

      if (!finished && qrSessionSeqRef.current === mySeq && !sessionSignal?.aborted) {
        setQrFeedback(hadNetworkError
          ? '核验过程中网络连接异常或超时，请检查网络后重试'
          : '等待 Mac mini 核验响应超时（22 秒），请确认节点在线后重试')
      }
    } finally {
      if (qrSessionSeqRef.current === mySeq) {
        setQrVerifying(false)
      }
    }
  }

  useEffect(() => {
    if (!qrModal) return undefined
    const dlg = qrDialogRef.current
    if (dlg) {
      const closeBtn = dlg.querySelector('.ops-qr-close-btn')
      if (closeBtn instanceof HTMLElement) closeBtn.focus()
    }
    const onKeyDown = e => {
      if (e.key === 'Escape') {
        e.preventDefault()
        void closeAndBurnQrModal()
        return
      }
      if (e.key === 'Tab' && qrDialogRef.current) {
        const focusables = Array.from(
          qrDialogRef.current.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])')
        )
        if (focusables.length === 0) return
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault()
          last.focus()
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault()
          first.focus()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [Boolean(qrModal)])

  useEffect(() => {
    if (!qrModal || !qrModal.commandId || !active) return undefined
    const { sessionSeq, commandId, qrSessionId, platform, slot } = qrModal
    const sessionSignal = qrAbortRef.current?.signal
    let cancelled = false

    async function runLoop() {
      let execDeadline = qrModal.captureDeadline || (Date.now() + 32_000)
      const queueTtlDeadline = qrModal.queueTtlDeadline || (Date.now() + 10 * 60 * 1000)
      let hasSeenExecuting = false
      let stayQueuedForBusyWorker = Boolean(qrModal.workerInitiallyBusy)

      const abortAndBurnOnTimeout = msg => {
        qrCaptureErrorRef.current = msg
        setQrCaptureError(msg)
        void burnServerQrWithRetry({ platform, slot, commandId, qrSessionId }, true)
      }

      while (!cancelled && qrSessionSeqRef.current === sessionSeq && isVisibleRef.current && !sessionSignal?.aborted) {
        if (qrCaptureErrorRef.current) return
        const currentSnap = qrSnapshotRef.current
        if (currentSnap && currentSnap.commandId === commandId && currentSnap.available) {
          const expMs = Date.parse(currentSnap.expiresAt || '')
          if (Number.isFinite(expMs) && Date.now() >= expMs) {
            expireActiveQrSnapshot('该二维码临时截图已满 3 分钟自动销毁，请点击「刷新二维码」获取新码', {
              platform,
              slot,
              commandId,
              qrSessionId,
            })
            return
          }
          await new Promise(r => setTimeout(r, 3000))
          if (cancelled || qrSessionSeqRef.current !== sessionSeq || !isVisibleRef.current || sessionSignal?.aborted || qrCaptureErrorRef.current) return
          try {
            const checkQ = new URLSearchParams({
              opsQrSnapshot: '1',
              checkOnly: '1',
              platform,
              slot,
              commandId,
              qrSessionId,
            })
            const { res: chkRes, json: chkJson } = await fetchJsonWithDeadline('/api/workbench?' + checkQ.toString(), {}, Date.now() + 5000, sessionSignal)
            if (cancelled || qrSessionSeqRef.current !== sessionSeq || sessionSignal?.aborted) return
            if (chkRes.status === 401) {
              setQrSnapshot(null)
              qrSnapshotRef.current = null
              setQrImageDecoded(false)
              qrCaptureErrorRef.current = '登录会话已失效，请重新登录工作台'
              setQrCaptureError(qrCaptureErrorRef.current)
              await safeRefreshAuthBounded()
              return
            }
            if (chkRes.ok && chkJson && !chkJson.available) {
              expireActiveQrSnapshot('临时二维码截图已被销毁或到期失效，如需继续扫码请点击「刷新二维码」', {
                platform,
                slot,
                commandId,
                qrSessionId,
              })
              return
            }
          } catch {}
          continue
        }

        if (qrCaptureErrorRef.current) return
        const activeDeadline = (stayQueuedForBusyWorker && !hasSeenExecuting) ? queueTtlDeadline : execDeadline
        if (Date.now() >= activeDeadline) {
          abortAndBurnOnTimeout(
            stayQueuedForBusyWorker && !hasSeenExecuting
              ? '扫码排队等待已超过 10 分钟有效期，已自动撤销请求，请点击「刷新二维码」重试'
              : '等待 Mac mini 回传二维码截图超时（32 秒），已同步撤销本次请求，请检查节点在线后点击「刷新二维码」重试'
          )
          return
        }

        const pollReqDeadline = Math.min(activeDeadline, Date.now() + 8000)
        try {
          const q = new URLSearchParams({
            opsQrSnapshot: '1',
            platform,
            slot,
            commandId,
            qrSessionId,
          })
          const [snapOut, cmdOut] = await Promise.all([
            fetchJsonWithDeadline('/api/workbench?' + q.toString(), {}, pollReqDeadline, sessionSignal),
            fetchJsonWithDeadline('/api/workbench?opsCommand=' + encodeURIComponent(commandId), {}, pollReqDeadline, sessionSignal),
          ])
          if (cancelled || qrSessionSeqRef.current !== sessionSeq || sessionSignal?.aborted || qrCaptureErrorRef.current) return
          if (snapOut.res.status === 401 || cmdOut.res.status === 401) {
            qrCaptureErrorRef.current = '登录会话已过期，请重新登录后重试'
            setQrCaptureError(qrCaptureErrorRef.current)
            await safeRefreshAuthBounded()
            return
          }
          const snapJson = snapOut.json
          const cmdJson = cmdOut.json

          if (snapOut.res.ok && snapJson?.available && snapJson.commandId === commandId && snapJson.imageDataUrl) {
            setQrWaitStage('capturing')
            setQrImageDecoded(false)
            setQrSnapshot(snapJson)
            qrSnapshotRef.current = snapJson
            qrCaptureErrorRef.current = ''
            setQrCaptureError('')
            continue
          }

          const cmdState = cmdJson?.command
          if (cmdState?.status === 'executing' && !hasSeenExecuting) {
            hasSeenExecuting = true
            stayQueuedForBusyWorker = false
            execDeadline = Date.now() + 32_000
            setQrWaitStage('capturing')
          } else if (cmdState?.status === 'pending') {
            const liveBusy = Boolean(cmdJson?.workerBusy) || latestWorkerBusyRef.current
            if (liveBusy) {
              stayQueuedForBusyWorker = true
              setQrWaitStage('queued_busy')
            }
          }

          if (cmdState?.alreadyLoggedIn) {
            setQrFeedback(cmdState.resultSummary || '检测到该账号已处于有效登录态，已自动恢复正常！')
            void load({ silentError: true })
            qrAutoCloseTimerRef.current = setTimeout(() => {
              if (qrSessionSeqRef.current === sessionSeq && isVisibleRef.current) {
                void closeAndBurnQrModal({ closeRemoteTab: false })
              }
            }, 900)
            return
          }
          if (cmdState && ['failed', 'expired', 'canceled'].includes(cmdState.status)) {
            setQrSnapshot(null)
            qrSnapshotRef.current = null
            setQrImageDecoded(false)
            qrCaptureErrorRef.current = cmdState.error || 'Mac mini 截取二维码画面失败，请点击「刷新二维码」重试'
            setQrCaptureError(qrCaptureErrorRef.current)
            return
          }
        } catch {
          if (sessionSignal?.aborted) return
          const nextBoundary = (stayQueuedForBusyWorker && !hasSeenExecuting) ? queueTtlDeadline : execDeadline
          if (Date.now() >= nextBoundary) {
            abortAndBurnOnTimeout('等待 Mac mini 回传二维码截图超时（32 秒），已同步撤销本次请求，请点击「刷新二维码」重试')
            return
          }
        }

        const postBoundary = (stayQueuedForBusyWorker && !hasSeenExecuting) ? queueTtlDeadline : execDeadline
        if (Date.now() >= postBoundary) {
          abortAndBurnOnTimeout('等待 Mac mini 回传二维码截图超时（32 秒），已同步撤销本次请求，请点击「刷新二维码」重试')
          return
        }
        const pollGap = (stayQueuedForBusyWorker && !hasSeenExecuting) ? 1800 : 1200
        const sleepSlice = Math.min(pollGap, Math.max(50, postBoundary - Date.now()))
        await new Promise(r => setTimeout(r, sleepSlice))
      }
    }

    void runLoop()
    return () => { cancelled = true }
  }, [qrModal?.sessionSeq, qrModal?.commandId, active])

  // 数据汇总
  const runs = Array.isArray(data.runs) ? data.runs : []
  const configuredRules = useMemo(() => normalizeFrontendRules(data.config), [data.config])
  const detailModalRun = useMemo(
    () => (detailModalRunId ? runs.find(r => r.runId === detailModalRunId) || null : null),
    [runs, detailModalRunId],
  )
  const errorRunsCount = useMemo(() => runs.filter(r => r.hasError).length, [runs])
  const unresolvedRunCount = useMemo(() => runs.filter(r => r.hasError && !r.acknowledgedAt).length, [runs])
  const visibleRuns = useMemo(() => (onlyErrors ? runs.filter(r => r.hasError) : runs), [runs, onlyErrors])
  const unresolvedCount = Number(data.unresolvedErrorCount) || 0
  const overdue = data.overdueAlert
  const workerOffline = data.workerOfflineAlert
  const xhsAlert = data.xhsAccountsAlert || data.worker?.xhsAccounts || null
  const xhsSlots = Array.isArray(xhsAlert?.slots) ? xhsAlert.slots : []
  const douyinAlert = data.douyinAccountAlert || data.worker?.douyinAccount || null
  const bilibiliAlert = data.bilibiliAccountAlert || data.worker?.bilibiliAccount || null
  const xAlert = data.xAccountAlert || data.worker?.xAccount || null
  const tiktokAlert = data.tiktokAccountAlert || data.worker?.tiktokAccount || null
  const instagramAlert = data.instagramAccountAlert || data.worker?.instagramAccount || null
  const youtubeAlert = data.youtubeAccountAlert || data.worker?.youtubeAccount || null
  const worker = data.worker || {}
  const metrics = worker.systemMetrics || null
  const serverStatus = data.serverStatus || null
  const storageStatus = data.storageStatus || null
  const controlCommands = Array.isArray(data.controlCommands) ? data.controlCommands : []
  const queue = data.queue || { paused: false, runningCount: 0, queuedCount: 0, finishedCount: 0, tasks: [] }
  const queueTasks = Array.isArray(queue.tasks) ? queue.tasks : []

  const xhsSlot1 = xhsSlots.find(s => s.slot === 'default') || xhsSlots[0] || {
    slot: 'default', shortLabel: '1号', accountName: '', status: 'idle', lamp: 'idle',
  }
  const xhsSlot2 = xhsSlots.find(s => s.slot === 'xhs-backup') || xhsSlots[1] || {
    slot: 'xhs-backup', shortLabel: '2号', accountName: '', status: 'idle', lamp: 'idle',
  }

  const buildXhsCard = (slotObj, id, slot, title) => {
    const isBlocked = slotObj.status === 'blocked'
    const isAutoRecovered = Boolean(slotObj.status === 'ok' && slotObj.autoRecovered)
    const lamp = isBlocked ? 'red' : isAutoRecovered ? 'yellow' : slotObj.status === 'ok' ? 'green' : 'idle'
    const hbTime = slotObj.lastCheckedAt || slotObj.lastSuccessAt
    const checkedSuffix = hbTime ? ` · 最近检测：${formatMonitorTime(hbTime)}` : ''
    const detail = isBlocked
      ? `${slotObj.keyword ? `在关键词「${slotObj.keyword}」触发验证` : '触发登录或安全验证'}，请扫码恢复${checkedSuffix}`
      : slotObj.pendingVerification
        ? `等待 Mac mini 实时核验会话${checkedSuffix}`
        : isAutoRecovered
          ? `曾异常·已恢复（自动恢复于 ${formatMonitorTime(slotObj.recoveredAt || hbTime)}）${checkedSuffix}`
          : (hbTime ? `最近检测：${formatMonitorTime(hbTime)}` : '等待节点首次检测')
    return {
      id,
      platform: 'xiaohongshu',
      slot,
      title,
      accountName: slotObj.accountName || '',
      lamp,
      statusText: isBlocked ? '需验证' : slotObj.pendingVerification ? '待核验' : isAutoRecovered ? '曾异常·已恢复' : slotObj.status === 'ok' ? '正常' : '待检测',
      detail,
      isBlocked,
      isAutoRecovered,
      pendingVerification: Boolean(slotObj.pendingVerification),
      lastCheckedAt: hbTime || null,
      recoveredAt: slotObj.recoveredAt || null,
      onRecover: () => manageQueue('resetXhsSlot', '', { slot }),
      onAckRecovered: () => manageQueue('ackRecoveredAccount', '', { platform: 'xiaohongshu', slot }),
    }
  }

  const buildSingleCard = (platform, title, alertObj) => {
    const isBlocked = alertObj?.status === 'blocked'
    const isAutoRecovered = Boolean(alertObj?.status === 'ok' && alertObj?.autoRecovered)
    const slot = alertObj?.slot || 'default'
    const lamp = isBlocked ? 'red' : isAutoRecovered ? 'yellow' : (alertObj?.lamp || 'idle')
    const hbTime = alertObj?.lastCheckedAt || null
    const checkedSuffix = hbTime ? ` · 最近检测：${formatMonitorTime(hbTime)}` : ''
    const detail = isBlocked
      ? `${alertObj.reason || '未检测到有效会话或触发验证，请扫码恢复'}${checkedSuffix}`
      : alertObj?.pendingVerification
        ? `等待 Mac mini 实时核验会话${checkedSuffix}`
        : isAutoRecovered
          ? `曾异常·已恢复（自动恢复于 ${formatMonitorTime(alertObj.recoveredAt || hbTime)}）${checkedSuffix}`
          : (hbTime ? `最近检测：${formatMonitorTime(hbTime)}` : '等待节点首次检测')
    return {
      id: `${platform}:${slot}`,
      platform,
      slot,
      title,
      accountName: alertObj?.accountName || '',
      accountNamesBySlot: alertObj?.accountNamesBySlot || {},
      lamp,
      statusText: isBlocked ? '掉线 / 需验证' : alertObj?.pendingVerification ? '待核验' : isAutoRecovered ? '曾异常·已恢复' : alertObj?.status === 'ok' ? '正常' : '待检测',
      detail,
      isBlocked,
      isAutoRecovered,
      pendingVerification: Boolean(alertObj?.pendingVerification),
      lastCheckedAt: hbTime,
      recoveredAt: alertObj?.recoveredAt || null,
      onRecover: () => manageQueue('resetPlatformAccount', '', { platform, slot }),
      onAckRecovered: () => manageQueue('ackRecoveredAccount', '', { platform, slot }),
    }
  }

  const accountMatrix = useMemo(() => {
    const raw = [
      buildXhsCard(xhsSlot1, 'xiaohongshu:default', 'default', '小红书 1号'),
      buildXhsCard(xhsSlot2, 'xiaohongshu:xhs-backup', 'xhs-backup', '小红书 2号'),
      buildSingleCard('douyin', '抖音', douyinAlert),
      buildSingleCard('bilibili', 'B站', bilibiliAlert),
      buildSingleCard('x', 'X', xAlert),
      buildSingleCard('tiktok', 'TikTok', tiktokAlert),
      buildSingleCard('instagram', 'Instagram', instagramAlert),
      buildSingleCard('youtube', 'YouTube', youtubeAlert),
    ]
    const rank = lamp => (lamp === 'red' ? 0 : lamp === 'yellow' ? 1 : lamp === 'green' ? 2 : 3)
    return [...raw].sort((a, b) => rank(a.lamp) - rank(b.lamp))
  }, [xhsSlot1, xhsSlot2, douyinAlert, bilibiliAlert, xAlert, tiktokAlert, instagramAlert, youtubeAlert])

  const selectedAccount = useMemo(
    () => accountMatrix.find(a => a.id === selectedAccountId) || null,
    [accountMatrix, selectedAccountId]
  )

  const selectedAccountHistory = useMemo(
    () => (selectedAccount ? buildAccountHistory(selectedAccount, runs) : []),
    [selectedAccount, runs]
  )

  const publicChannelsList = useMemo(() => {
    const incoming = Array.isArray(data.publicChannels) ? data.publicChannels : []
    const byPlat = new Map(incoming.filter(c => c && c.platform).map(c => [c.platform, c]))
    return PUBLIC_CHANNEL_DEFAULTS.map(def => {
      const live = byPlat.get(def.platform) || null
      const lamp = live?.lamp || 'idle'
      const lastAt = live?.lastRunAt || null
      const statusSummary = lamp === 'red'
        ? (live?.error || '最近抓取异常')
        : live?.acknowledged
          ? '上次异常已处理'
          : lastAt
            ? `最近抓取 ${formatMonitorTime(lastAt, true)}`
            : '免登录直连'
      return {
        ...def,
        ...(live || {}),
        lamp,
        lastRunAt: lastAt,
        statusSummary,
      }
    })
  }, [data.publicChannels])

  const selectedPublicChannel = useMemo(
    () => publicChannelsList.find(c => c.platform === selectedPublicChannelKey) || null,
    [publicChannelsList, selectedPublicChannelKey]
  )

  const selectedPublicChannelHistory = useMemo(
    () => (selectedPublicChannel ? buildAccountHistory({ id: `${selectedPublicChannel.platform}:public`, platform: selectedPublicChannel.platform, slot: 'default' }, runs) : []),
    [selectedPublicChannel, runs]
  )

  const toggleCatalog = Array.isArray(data.toggleCatalog) ? data.toggleCatalog : []
  const deviceConfigs = data.deviceConfigs && typeof data.deviceConfigs === 'object' ? data.deviceConfigs : {}
  const macHost = data.macminiHost || worker
  const macMetrics = macHost?.systemMetrics || null
  const macIsPrimaryScraper = deviceConfigs?.macmini?.toggles?.scraperWorker !== false

  // 设备与云服务外层一行极简摘要（Mac mini 始终绑定 Mac mini 物理本机状态，不受切主到备用机影响）
  const macDot = macHost.status === 'offline' || macMetrics?.lamp === 'red'
    ? (macIsPrimaryScraper ? 'is-red' : 'is-idle')
    : macHost.status === 'online_busy' && macIsPrimaryScraper
      ? 'is-blue'
      : macMetrics?.lamp === 'yellow'
        ? 'is-yellow'
        : macHost.lastHeartbeatAt
          ? 'is-green'
          : 'is-idle'

  const macSummaryText = useMemo(() => {
    if (macHost.status === 'offline') return macIsPrimaryScraper ? '已掉线' : '离线待命'
    if (!macHost.lastHeartbeatAt) return '待心跳接入'
    const parts = []
    if (!macIsPrimaryScraper) parts.push('在线待命')
    if (macMetrics?.screenLocked === true) parts.push('已锁屏')
    if (typeof macMetrics?.memPercent === 'number') parts.push(`内存 ${Math.round(macMetrics.memPercent)}%`)
    if (macMetrics?.nasStatus === 'timeout') parts.push('素材盘超时')
    else if (macMetrics?.nasStatus === 'access_error') parts.push('素材盘受限')
    else if (macMetrics?.nasMounted === true) parts.push('素材盘已挂载')
    else if (macMetrics?.nasMounted === false) parts.push('素材盘未挂载')
    return parts.join(' · ') || '在线'
  }, [macHost.status, macHost.lastHeartbeatAt, macMetrics, macIsPrimaryScraper])

  const volcDot = lampToDotClass(serverStatus?.lamp || 'green')
  const volcSummaryText = typeof serverStatus?.diskFreeGb === 'number'
    ? `系统盘剩 ${serverStatus.diskFreeGb} GB`
    : '运行中'

  const SERVICE_ID_TO_TOGGLE = {
    'vf-worker': 'scraperWorker',
    'keepawake': 'keepawake',
    'terminal-autoclose': 'terminalAutoclose',
    'nas-backup': 'nasBackup',
    'cloudflared-ssh': 'dutyAutostart',
    'vf-task-receiver': 'taskReceiver',
  }

  async function updateDeviceToggle(targetId, toggleId, nextVal) {
    const busyId = `${targetId}:${toggleId}`
    if (toggleBusyKey) return
    setToggleBusyKey(busyId)
    setError('')
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'ops.updateDeviceConfig',
          input: { targetId, toggles: { [toggleId]: Boolean(nextVal) } },
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) {
        await safeRefreshAuthBounded()
        return
      }
      if (!res.ok) throw new Error(json.error || '更新后台程序开关失败')
      if (json.monitor) applySnapshot(json.monitor)
      if (json.notice) setCmdNotice(json.notice)
      void syncLocalDeviceNow({ triggerAutoAccept: false })
    } catch (err) {
      setError(err?.message || '更新开关失败')
    } finally {
      setToggleBusyKey('')
    }
  }

  const renderNodeServicesGrid = (groupKey, services, isNodeOnline = true, offlineLabel = '待机', toggleCtx = null) => {
    if (!Array.isArray(services) || services.length === 0) return null
    let runningCount = 0
    let readyCount = 0
    let stoppedCount = 0
    const alertItems = []
    for (const svc of services) {
      if (!svc) continue
      if (svc.status === 'running') runningCount++
      else if (svc.status === 'ready') readyCount++
      else if (svc.status === 'error' || svc.status === 'warning') {
        if (isNodeOnline) alertItems.push(svc)
        else stoppedCount++
      } else {
        stoppedCount++
      }
    }
    const hasCrashedError = isNodeOnline && alertItems.some(s => s.status === 'error')
    const isOpen = svcGroupOverrides[groupKey] !== undefined ? svcGroupOverrides[groupKey] : hasCrashedError

    let summaryText = ''
    if (!isNodeOnline) {
      summaryText = `共 ${services.length} 项 · ${offlineLabel}`
    } else if (alertItems.length > 0) {
      summaryText = `${alertItems.length} 项需关注（${alertItems.slice(0, 2).map(s => s.label).join('、')}${alertItems.length > 2 ? '等' : ''}）`
    } else {
      const parts = []
      if (runningCount > 0) parts.push(`${runningCount} 项运行中`)
      if (readyCount > 0) parts.push(`${readyCount} 项待命`)
      if (stoppedCount > 0) parts.push(`${stoppedCount} 项未启用`)
      summaryText = parts.join(' · ') || `共 ${services.length} 项`
    }

    const resolveDotAndLabel = svc => {
      if (!isNodeOnline) return { dot: 'is-idle', text: offlineLabel }
      if (svc.status === 'running') return { dot: 'is-green', text: '运行中' }
      if (svc.status === 'ready') return { dot: 'is-blue', text: '已预备' }
      if (svc.status === 'error') return { dot: 'is-red', text: '已停止' }
      if (svc.status === 'warning') return { dot: 'is-yellow', text: '需留意' }
      return { dot: 'is-idle', text: '未运行' }
    }

    // 补充没有独立进程项但属于可配开关的能力（例如「空闲自动接单」）
    const extraToggleRows = []
    if (toggleCtx?.catalog && toggleCtx.toggles) {
      const coveredToggleIds = new Set(services.map(s => SERVICE_ID_TO_TOGGLE[s?.id]).filter(Boolean))
      for (const spec of toggleCtx.catalog) {
        if (!coveredToggleIds.has(spec.id) && Array.isArray(spec.scopes) && spec.scopes.includes(toggleCtx.scope)) {
          extraToggleRows.push(spec)
        }
      }
    }

    return (
      <div className={'ops-svc-collapse' + (isOpen ? ' is-open' : '')}>
        <button
          type="button"
          className="ops-svc-summary-bar"
          aria-expanded={isOpen}
          onClick={() => setSvcGroupOverrides(prev => ({ ...prev, [groupKey]: !isOpen }))}
        >
          <span className="ops-svc-summary-left">
            <span className="ops-svc-summary-title">后台程序</span>
            <span className="ops-svc-dots" aria-hidden="true">
              {services.map(svc => {
                const { dot } = resolveDotAndLabel(svc)
                return <i key={svc.id} className={'ops-lamp-dot is-mini ' + dot}/>
              })}
            </span>
            <span className="ops-svc-summary-text numeric">{summaryText}</span>
          </span>
          <span className="ops-svc-summary-right numeric">
            <span>{isOpen ? '收起' : `${toggleCtx ? '明细与开关' : '明细'} (${services.length})`}</span>
            <ChevronRight size={13} className="ops-fold-arrow"/>
          </span>
        </button>

        {isOpen && (
          <div className="ops-svc-compact-list">
            {services.map(svc => {
              const { dot, text } = resolveDotAndLabel(svc)
              const mappedToggleId = toggleCtx ? SERVICE_ID_TO_TOGGLE[svc.id] : ''
              const hasToggle = Boolean(
                toggleCtx &&
                mappedToggleId &&
                typeof toggleCtx.toggles?.[mappedToggleId] === 'boolean' &&
                (!toggleCtx.catalog?.length || toggleCtx.catalog.some(c => c.id === mappedToggleId))
              )
              const checked = hasToggle ? Boolean(toggleCtx.toggles[mappedToggleId]) : false
              const rowBusy = toggleCtx?.busyKey === `${toggleCtx?.targetId}:${mappedToggleId}`
              return (
                <div key={svc.id} className="ops-svc-compact-row" title={svc.detail ? `${svc.label}：${svc.detail}` : svc.label}>
                  <i className={'ops-lamp-dot ' + dot} aria-hidden="true"/>
                  <span className="ops-svc-compact-name">{svc.label}</span>
                  {svc.detail && <span className="ops-svc-compact-detail">{svc.detail}</span>}
                  <span className={'ops-svc-compact-state is-' + (isNodeOnline ? svc.status : 'offline')}>{text}</span>
                  {hasToggle && (
                    <button
                      type="button"
                      role="switch"
                      aria-checked={checked}
                      aria-label={`${svc.label}开关`}
                      disabled={!toggleCtx.canEdit || Boolean(toggleCtx.busyKey)}
                      className={'ops-mini-switch' + (checked ? ' is-on' : '') + (rowBusy ? ' is-busy' : '')}
                      onClick={() => toggleCtx.onToggle?.(toggleCtx.targetId, mappedToggleId, !checked)}
                    >
                      <span className="ops-mini-switch-thumb"/>
                    </button>
                  )}
                </div>
              )
            })}
            {extraToggleRows.map(spec => {
              const checked = Boolean(toggleCtx.toggles?.[spec.id])
              const rowBusy = toggleCtx?.busyKey === `${toggleCtx?.targetId}:${spec.id}`
              return (
                <div key={`toggle:${spec.id}`} className="ops-svc-compact-row" title={spec.desc}>
                  <i className={'ops-lamp-dot ' + (checked ? 'is-green' : 'is-idle')} aria-hidden="true"/>
                  <span className="ops-svc-compact-name">{spec.label}</span>
                  <span className="ops-svc-compact-detail">{spec.desc}</span>
                  <span className="ops-svc-compact-state">{checked ? '已开启' : '未开启'}</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={checked}
                    aria-label={`${spec.label}开关`}
                    disabled={!toggleCtx.canEdit || Boolean(toggleCtx.busyKey)}
                    className={'ops-mini-switch' + (checked ? ' is-on' : '') + (rowBusy ? ' is-busy' : '')}
                    onClick={() => toggleCtx.onToggle?.(toggleCtx.targetId, spec.id, !checked)}
                  >
                    <span className="ops-mini-switch-thumb"/>
                  </button>
                </div>
              )
            })}
          </div>
        )}
      </div>
    )
  }

  const dbDot = lampToDotClass(storageStatus?.lamp || 'green')
  const dbSummaryText = useMemo(() => {
    if (!storageStatus) return '读取中'
    const parts = []
    if (storageStatus.backupState === 'unknown') parts.push('云端快照待校准')
    else if (storageStatus.backedUpToday) parts.push('今日已备份')
    else if (storageStatus.latestBackupDay) parts.push(`备份 ${storageStatus.latestBackupDay}`)
    else if (storageStatus.backupState === 'none') parts.push('暂无备份快照')
    else if (typeof storageStatus.sqliteSizeMb === 'number') parts.push(`本地库 ${storageStatus.sqliteSizeMb} MB`)
    const storagePrefixLabel = storageStatus.tosEnabled ? '云存储' : '本地媒体'
    if (storageStatus.mediaTotalBytes > 0) {
      parts.push(`${storagePrefixLabel} ${formatBytesCompact(storageStatus.mediaTotalBytes)}`)
    }
    return parts.join(' · ') || `本地库 ${storageStatus.sqliteSizeMb ?? 0} MB`
  }, [storageStatus])

  // 合并抓取队列与远程控制指令流：所有在途任务与在途远控完整保留并按队列顺位排序，仅已完成历史默认折叠
  const { activeQueueStream, finishedQueueStream } = useMemo(() => {
    const activeItems = []
    const finishedItems = []
    for (const task of queueTasks) {
      if (!task) continue
      const isRunning = task.status === 'running'
      const isQueued = task.status === 'queued'
      const isFailed = task.status === 'failed'
      const isCanceled = task.status === 'canceled'
      const dot = isRunning ? 'is-blue' : isFailed ? 'is-red' : isQueued ? 'is-idle' : isCanceled ? 'is-idle' : 'is-green'
      const qPos = Number(task.queuePosition) || 999999
      const rightText = isRunning
        ? `${Math.max(5, Number(task.progressPercent) || 5)}%`
        : isQueued
          ? `排第 ${Number(task.queuePosition) || 1} 位`
          : isFailed
            ? '失败'
            : isCanceled
              ? '已取消'
              : '已完成'
      const entry = {
        uid: `task:${task.id}`,
        kind: 'task',
        orderGroup: isRunning ? 0 : isQueued ? 1 : 3,
        queuePosition: qPos,
        createdTime: task.createdAt || '',
        sortTime: task.finishedAt || task.updatedAt || task.createdAt || '',
        dot,
        title: task.title || '抓取任务',
        rightText,
        progressPercent: isRunning ? Math.max(5, Number(task.progressPercent) || 5) : null,
        rawTask: task,
      }
      if (isRunning || isQueued) activeItems.push(entry)
      else finishedItems.push(entry)
    }

    for (const cmd of controlCommands) {
      if (!cmd) continue
      const activeCmd = cmd.status === 'pending' || cmd.status === 'executing'
      const finishedMs = Date.parse(cmd.finishedAt || cmd.createdAt || '')
      if (!activeCmd && cmd.command === 'refresh_metrics' && Number.isFinite(finishedMs) && (Date.now() - finishedMs > 60_000)) {
        continue
      }
      if (!activeCmd && Number.isFinite(finishedMs) && (Date.now() - finishedMs > 30 * 60_000)) {
        continue
      }
      const isFailed = cmd.status === 'failed' || cmd.status === 'expired'
      const dot = cmd.status === 'executing'
        ? 'is-blue'
        : cmd.status === 'pending'
          ? 'is-yellow'
          : isFailed
            ? 'is-red'
            : 'is-green'
      const rightText = cmd.status === 'executing'
        ? '执行中'
        : cmd.status === 'pending'
          ? '等待响应'
          : cmd.status === 'succeeded'
            ? (cmd.command === 'verify_login' && cmd.verified === false ? '未登录' : '已执行')
            : cmd.status === 'expired'
              ? '超时'
              : cmd.status === 'canceled'
                ? '已取消'
                : '失败'
      const entry = {
        uid: `cmd:${cmd.id}`,
        kind: 'cmd',
        orderGroup: cmd.status === 'executing' ? 0.3 : (activeCmd ? 0.5 : 3.5),
        queuePosition: 0,
        createdTime: cmd.createdAt || '',
        sortTime: cmd.finishedAt || cmd.createdAt || '',
        dot,
        title: cmd.title || '远程控制指令',
        rightText,
        progressPercent: null,
        rawCmd: cmd,
      }
      if (activeCmd) activeItems.push(entry)
      else finishedItems.push(entry)
    }

    activeItems.sort((a, b) => {
      if (a.orderGroup !== b.orderGroup) return a.orderGroup - b.orderGroup
      if (a.orderGroup === 1) {
        return (a.queuePosition - b.queuePosition) || (a.createdTime || '').localeCompare(b.createdTime || '')
      }
      return (a.createdTime || '').localeCompare(b.createdTime || '')
    })
    finishedItems.sort((a, b) => (b.sortTime || '').localeCompare(a.sortTime || ''))
    return { activeQueueStream: activeItems, finishedQueueStream: finishedItems }
  }, [queueTasks, controlCommands])

  const unifiedQueueStream = useMemo(
    () => (showFinishedQueueHistory ? [...activeQueueStream, ...finishedQueueStream] : activeQueueStream),
    [activeQueueStream, finishedQueueStream, showFinishedQueueHistory],
  )

  const activeQueueCount = (queue.runningCount || 0) + (queue.queuedCount || 0) +
    controlCommands.filter(c => c && (c.status === 'pending' || c.status === 'executing')).length

  return (
    <section className="ops-monitor-workspace">
      {/* 极简顶栏（不重复主标题） */}
      <div className="ops-clean-topbar">
        <div className="ops-clean-topbar-left">
          <span className="ops-clean-section-label">设备与服务</span>
          {overdue?.active && overdue.unresolved && (
            <span className="ops-inline-overdue">
              <i className="ops-lamp-dot is-red" aria-hidden="true"/>
              <span>定时抓取已超期</span>
              <button type="button" disabled={Boolean(ackingId)}
                onClick={() => acknowledge({ runId: overdue.runId }, overdue.runId)}>
                标为已处理
              </button>
            </span>
          )}
        </div>
        <button type="button" className="ops-monitor-refresh-btn" disabled={refreshing}
          onClick={() => {
            setRoleRefreshTick(t => t + 1)
            void load({ manual: true })
          }} title="刷新全部状态">
          <RefreshCw size={13} className={refreshing ? 'spin' : ''}/>
          <span>刷新</span>
        </button>
      </div>

      {error && <p className="ops-monitor-error" role="alert">{error}</p>}
      {qrCleanupNotice && (
        <div className="ops-cmd-notice" role="alert">
          <span>{qrCleanupNotice}</span>
          <button type="button" onClick={() => setQrCleanupNotice('')} aria-label="关闭清理提示"><X size={13}/></button>
        </div>
      )}
      {cmdNotice && (
        <div className="ops-cmd-notice" role="status">
          <span>{cmdNotice}</span>
          <button type="button" onClick={() => setCmdNotice('')} aria-label="关闭提示"><X size={13}/></button>
        </div>
      )}

      {/* 1. 设备与云服务折叠卡片（Mac mini + 火山云服务器 + 数据库与云存储，默认全部收起） */}
      <Card className="ops-fold-card">
        {/* Mac mini */}
        <div className={'ops-fold-row' + (openInfraKeys.has('mac') ? ' is-open' : '')}>
          <button type="button" className="ops-fold-trigger"
            aria-expanded={openInfraKeys.has('mac')}
            onClick={() => toggleInfra('mac')}>
            <span className="ops-fold-left">
              <i className={'ops-lamp-dot ' + macDot} aria-hidden="true"/>
              <strong>Mac mini</strong>
              {!macIsPrimaryScraper && <span className="ops-standby-badge">待命</span>}
            </span>
            <span className="ops-fold-right numeric">
              <span>{macSummaryText}</span>
              <ChevronRight size={14} className="ops-fold-arrow"/>
            </span>
          </button>

          {openInfraKeys.has('mac') && (
            <div className="ops-fold-body">
              {macIsPrimaryScraper && workerOffline?.active && (
                <div className="ops-fold-inline-alert" role="alert">
                  <span>{workerOffline.message}</span>
                  {workerOffline.unresolved && (
                    <Button type="button" size="xs" variant="outline"
                      disabled={Boolean(ackingId)}
                      onClick={() => acknowledge({ runId: workerOffline.runId }, workerOffline.runId)}>
                      <Check size={12}/>标为已处理
                    </Button>
                  )}
                </div>
              )}

              <div className="ops-mini-stats-grid numeric">
                <div className="ops-mini-stat">
                  <div className="ops-mini-stat-top">
                    <span>CPU</span>
                    <strong>{typeof macMetrics?.cpuPercent === 'number' ? `${macMetrics.cpuPercent}%` : '--'}</strong>
                  </div>
                  <div className="ops-metric-bar-track">
                    <div className={'ops-metric-bar-fill ' + metricBarTone(macMetrics?.cpuPercent, 70, 85)}
                      style={{ width: `${typeof macMetrics?.cpuPercent === 'number' ? Math.max(4, Math.min(100, macMetrics.cpuPercent)) : 0}%` }}/>
                  </div>
                  <small>
                    {macMetrics?.loadAvg1m !== null && macMetrics?.loadAvg1m !== undefined
                      ? `均值 ${macMetrics.loadAvg1m}${macMetrics.cpuCores ? ` / ${macMetrics.cpuCores} 核` : ''}`
                      : '等待上报'}
                  </small>
                </div>

                <div className="ops-mini-stat">
                  <div className="ops-mini-stat-top">
                    <span>内存</span>
                    <strong>
                      {typeof macMetrics?.memUsedGb === 'number' && macMetrics?.memTotalGb
                        ? `${macMetrics.memUsedGb} / ${macMetrics.memTotalGb} GB`
                        : (typeof macMetrics?.memPercent === 'number' ? `${macMetrics.memPercent}%` : '--')}
                    </strong>
                  </div>
                  <div className="ops-metric-bar-track">
                    <div className={'ops-metric-bar-fill ' + metricBarTone(macMetrics?.memPercent, 78, 88)}
                      style={{ width: `${typeof macMetrics?.memPercent === 'number' ? Math.max(4, Math.min(100, macMetrics.memPercent)) : 0}%` }}/>
                  </div>
                  <small>
                    {macMetrics?.egoMemMb !== null && macMetrics?.egoMemMb !== undefined
                      ? `浏览器驻留 ${macMetrics.egoMemMb} MB`
                      : '内存与浏览器占用'}
                  </small>
                </div>

                <div className="ops-mini-stat">
                  <div className="ops-mini-stat-top">
                    <span>本机磁盘</span>
                    <strong>{typeof macMetrics?.diskFreeGb === 'number' ? `剩 ${macMetrics.diskFreeGb} GB` : '--'}</strong>
                  </div>
                  <div className="ops-metric-bar-track">
                    <div className={'ops-metric-bar-fill ' + metricBarTone(macMetrics?.diskUsedPercent, 80, 92)}
                      style={{ width: `${typeof macMetrics?.diskUsedPercent === 'number' ? Math.max(4, Math.min(100, macMetrics.diskUsedPercent)) : 0}%` }}/>
                  </div>
                  <small>{macMetrics?.diskTotalGb ? `总计 ${macMetrics.diskTotalGb} GB` : '系统磁盘'}</small>
                </div>

                <div className="ops-mini-stat">
                  <div className="ops-mini-stat-top">
                    <span>外接素材盘</span>
                    <strong>
                      {macMetrics?.nasMounted === true
                        ? `剩 ${formatStorageGbOrTb(macMetrics.nasFreeGb)}`
                        : macMetrics?.nasStatus === 'timeout'
                          ? '访问超时'
                          : macMetrics?.nasStatus === 'optional'
                            ? '本机暂存'
                            : macMetrics?.nasMounted === false
                              ? '未挂载'
                              : '--'}
                    </strong>
                  </div>
                  <div className="ops-metric-bar-track">
                    <div className={'ops-metric-bar-fill ' + (macMetrics?.nasMounted === true ? 'is-green' : macMetrics?.nasMounted === false ? 'is-yellow' : 'is-idle')}
                      style={{
                        width: macMetrics?.nasMounted === true && macMetrics?.nasTotalGb && typeof macMetrics?.nasFreeGb === 'number'
                          ? `${Math.max(4, Math.min(100, Math.round(((macMetrics.nasTotalGb - macMetrics.nasFreeGb) / macMetrics.nasTotalGb) * 100)))}%`
                          : '0%',
                      }}/>
                  </div>
                  <small>{macMetrics?.nasName || 'SANDISK ELE'}</small>
                </div>
              </div>

              {renderNodeServicesGrid(
                'mac',
                macHost?.services,
                Boolean(macHost?.lastHeartbeatAt && macHost?.status !== 'offline' && macHost?.status !== 'never_connected'),
                macHost?.status === 'offline' ? '离线' : '待上报',
                deviceConfigs?.macmini ? {
                  targetId: 'macmini',
                  scope: 'duty',
                  toggles: deviceConfigs.macmini.toggles,
                  catalog: toggleCatalog.filter(c => c.id !== 'taskReceiver' && c.id !== 'autoAcceptTasks'),
                  canEdit: Boolean(data.canControlOps),
                  onToggle: updateDeviceToggle,
                  busyKey: toggleBusyKey,
                } : null,
              )}

              <div className="ops-fold-foot numeric">
                <span>
                  上次心跳 {formatMonitorTime(macHost.lastHeartbeatAt, true)}
                  {macMetrics?.uptimeSeconds ? ` · 连续运行 ${formatUptime(macMetrics.uptimeSeconds)}` : ''}
                </span>
                {macIsPrimaryScraper ? (
                  <div className="ops-fold-foot-btns">
                    <Button type="button" size="xs" variant="outline"
                      disabled={Boolean(cmdBusyKey) || queue.runningCount > 0 || worker.status === 'online_busy'}
                      onClick={() => sendControlCommand({ command: 'recycle_browsers' }, 'recycle_browsers')}>
                      <Zap size={12}/>
                      {cmdBusyKey === 'recycle_browsers' ? '释放中…' : '释放浏览器内存'}
                    </Button>
                    <Button type="button" size="xs" variant="outline"
                      disabled={Boolean(cmdBusyKey)}
                      onClick={() => sendControlCommand({ command: 'refresh_metrics' }, 'refresh_metrics')}>
                      <RefreshCw size={12} className={cmdBusyKey === 'refresh_metrics' ? 'spin' : ''}/>
                      {cmdBusyKey === 'refresh_metrics' ? '采样中…' : '实时采样'}
                    </Button>
                  </div>
                ) : (
                  <span className="ops-standby-hint">当前已切换为待命 · 不抢占主节点抓取队列</span>
                )}
              </div>
            </div>
          )}
        </div>

        {/* 备用机节点（可选在线，离线时不触发主告警） */}
        {(Array.isArray(data.standbyWorkers) ? data.standbyWorkers : []).map(sb => {
          const foldKey = `standby:${sb.workerId}`
          const sbOpen = openInfraKeys.has(foldKey)
          const sbMetrics = sb.systemMetrics || null
          const sbIsPrimaryScraper = Boolean(deviceConfigs?.[sb.workerId]?.toggles?.scraperWorker)
          const sbDot = sb.online
            ? (sb.lamp === 'yellow' ? 'is-yellow' : 'is-green')
            : 'is-idle'
          const sbSummaryParts = []
          if (!sb.online) {
            sbSummaryParts.push(sb.lastHeartbeatAt ? '离线待命' : '离线待命 · 未接入')
          } else {
            sbSummaryParts.push(sbIsPrimaryScraper ? '主抓片中' : '在线待命')
            if (typeof sbMetrics?.memPercent === 'number') sbSummaryParts.push(`内存 ${Math.round(sbMetrics.memPercent)}%`)
            if (typeof sbMetrics?.batteryPercent === 'number') sbSummaryParts.push(`电量 ${Math.round(sbMetrics.batteryPercent)}%`)
          }
          const sbServices = Array.isArray(sb.services) ? sb.services : []
          return (
            <div key={sb.workerId} className={'ops-fold-row' + (sbOpen ? ' is-open' : '')}>
              <button type="button" className="ops-fold-trigger"
                aria-expanded={sbOpen}
                onClick={() => toggleInfra(foldKey)}>
                <span className="ops-fold-left">
                  <i className={'ops-lamp-dot ' + sbDot} aria-hidden="true"/>
                  <strong>{sb.name || sb.workerId}</strong>
                  <span className="ops-standby-badge">{sbIsPrimaryScraper ? '主抓片中' : '备用'}</span>
                </span>
                <span className="ops-fold-right numeric">
                  <span>{sbSummaryParts.join(' · ')}</span>
                  <ChevronRight size={14} className="ops-fold-arrow"/>
                </span>
              </button>

              {sbOpen && (
                <div className="ops-fold-body">
                  {sb.online && sbMetrics?.warnings?.length > 0 && (
                    <div className="ops-fold-inline-alert" role="status">
                      <span>{sbMetrics.warnings.join('；')}</span>
                    </div>
                  )}

                  <div className="ops-mini-stats-grid numeric">
                    <div className="ops-mini-stat">
                      <div className="ops-mini-stat-top">
                        <span>CPU</span>
                        <strong>{sb.online && typeof sbMetrics?.cpuPercent === 'number' ? `${sbMetrics.cpuPercent}%` : '--'}</strong>
                      </div>
                      <div className="ops-metric-bar-track">
                        <div className={'ops-metric-bar-fill ' + (sb.online ? metricBarTone(sbMetrics?.cpuPercent, 75, 90) : 'is-idle')}
                          style={{ width: `${sb.online && typeof sbMetrics?.cpuPercent === 'number' ? Math.max(4, Math.min(100, sbMetrics.cpuPercent)) : 0}%` }}/>
                      </div>
                      <small>
                        {sb.online && sbMetrics?.loadAvg1m !== null && sbMetrics?.loadAvg1m !== undefined
                          ? `均值 ${sbMetrics.loadAvg1m}${sbMetrics.cpuCores ? ` / ${sbMetrics.cpuCores} 核` : ''}`
                          : (sb.model || '备用节点 CPU')}
                      </small>
                    </div>

                    <div className="ops-mini-stat">
                      <div className="ops-mini-stat-top">
                        <span>内存</span>
                        <strong>
                          {sb.online && typeof sbMetrics?.memUsedGb === 'number' && sbMetrics?.memTotalGb
                            ? `${sbMetrics.memUsedGb} / ${sbMetrics.memTotalGb} GB`
                            : (sb.online && typeof sbMetrics?.memPercent === 'number' ? `${sbMetrics.memPercent}%` : '--')}
                        </strong>
                      </div>
                      <div className="ops-metric-bar-track">
                        <div className={'ops-metric-bar-fill ' + (sb.online ? metricBarTone(sbMetrics?.memPercent, 80, 90) : 'is-idle')}
                          style={{ width: `${sb.online && typeof sbMetrics?.memPercent === 'number' ? Math.max(4, Math.min(100, sbMetrics.memPercent)) : 0}%` }}/>
                      </div>
                      <small>{sb.online ? '备用机内存占用' : '节点当前离线'}</small>
                    </div>

                    <div className="ops-mini-stat">
                      <div className="ops-mini-stat-top">
                        <span>本机磁盘</span>
                        <strong>{sb.online && typeof sbMetrics?.diskFreeGb === 'number' ? `剩 ${sbMetrics.diskFreeGb} GB` : '--'}</strong>
                      </div>
                      <div className="ops-metric-bar-track">
                        <div className={'ops-metric-bar-fill ' + (sb.online ? metricBarTone(sbMetrics?.diskUsedPercent, 80, 92) : 'is-idle')}
                          style={{ width: `${sb.online && typeof sbMetrics?.diskUsedPercent === 'number' ? Math.max(4, Math.min(100, sbMetrics.diskUsedPercent)) : 0}%` }}/>
                      </div>
                      <small>{sbMetrics?.diskTotalGb ? `总计 ${sbMetrics.diskTotalGb} GB` : '系统磁盘'}</small>
                    </div>

                    <div className="ops-mini-stat">
                      <div className="ops-mini-stat-top">
                        <span>电池与锁电</span>
                        <strong>{sb.online && typeof sbMetrics?.batteryPercent === 'number' ? `${Math.round(sbMetrics.batteryPercent)}%` : '--'}</strong>
                      </div>
                      <div className="ops-metric-bar-track">
                        <div className={'ops-metric-bar-fill ' + (sb.online ? 'is-green' : 'is-idle')}
                          style={{ width: `${sb.online && typeof sbMetrics?.batteryPercent === 'number' ? Math.max(4, Math.min(100, sbMetrics.batteryPercent)) : 0}%` }}/>
                      </div>
                      <small>
                        {!sb.online
                          ? '节点当前离线'
                          : typeof sbMetrics?.chargeLimitPercent === 'number'
                            ? `锁电上限 ${Math.round(sbMetrics.chargeLimitPercent)}%${sbMetrics?.batteryCharging ? ' · 外接供电' : ''}`
                            : (sbMetrics?.batteryCharging ? '外接电源供电' : '笔记本电池护航')}
                      </small>
                    </div>
                  </div>

                  {renderNodeServicesGrid(
                    foldKey,
                    sbServices,
                    sb.online,
                    '待机',
                    deviceConfigs?.[sb.workerId] ? {
                      targetId: sb.workerId,
                      scope: 'duty',
                      toggles: deviceConfigs[sb.workerId].toggles,
                      catalog: toggleCatalog.filter(c => c.id !== 'taskReceiver' && c.id !== 'autoAcceptTasks' && c.id !== 'nasBackup'),
                      canEdit: Boolean(data.canControlOps),
                      onToggle: updateDeviceToggle,
                      busyKey: toggleBusyKey,
                    } : null,
                  )}

                  <div className="ops-fold-foot numeric">
                    <span>
                      {sb.lastHeartbeatAt
                        ? `上次心跳 ${formatMonitorTime(sb.lastHeartbeatAt, true)}`
                        : '暂未收到心跳（离线不告警）'}
                      {sb.online && sbMetrics?.uptimeSeconds ? ` · 连续运行 ${formatUptime(sbMetrics.uptimeSeconds)}` : ''}
                      {sb.sshAlias ? ` · 入口 ${sb.sshAlias}` : ''}
                    </span>
                    {sbIsPrimaryScraper ? (
                      <div className="ops-fold-foot-btns">
                        <Button type="button" size="xs" variant="outline"
                          disabled={Boolean(cmdBusyKey) || queue.runningCount > 0 || worker.status === 'online_busy'}
                          onClick={() => sendControlCommand({ command: 'recycle_browsers' }, 'recycle_browsers')}>
                          <Zap size={12}/>
                          {cmdBusyKey === 'recycle_browsers' ? '释放中…' : '释放浏览器内存'}
                        </Button>
                        <Button type="button" size="xs" variant="outline"
                          disabled={Boolean(cmdBusyKey)}
                          onClick={() => sendControlCommand({ command: 'refresh_metrics' }, 'refresh_metrics')}>
                          <RefreshCw size={12} className={cmdBusyKey === 'refresh_metrics' ? 'spin' : ''}/>
                          {cmdBusyKey === 'refresh_metrics' ? '采样中…' : '实时采样'}
                        </Button>
                      </div>
                    ) : (
                      <span className="ops-standby-hint">可选在线 · 不抢占主节点抓取队列</span>
                    )}
                  </div>
                </div>
              )}
            </div>
          )
        })}

        {/* 火山云服务器 */}
        <div className={'ops-fold-row' + (openInfraKeys.has('volc') ? ' is-open' : '')}>
          <button type="button" className="ops-fold-trigger"
            aria-expanded={openInfraKeys.has('volc')}
            onClick={() => toggleInfra('volc')}>
            <span className="ops-fold-left">
              <i className={'ops-lamp-dot ' + volcDot} aria-hidden="true"/>
              <strong>火山云服务器</strong>
            </span>
            <span className="ops-fold-right numeric">
              <span>{volcSummaryText}</span>
              <ChevronRight size={14} className="ops-fold-arrow"/>
            </span>
          </button>

          {openInfraKeys.has('volc') && (
            <div className="ops-fold-body">
              {serverStatus?.warnings?.length > 0 && (
                <div className="ops-fold-inline-alert" role="status">
                  <span>{serverStatus.warnings.join('；')}</span>
                </div>
              )}

              <div className="ops-mini-stats-grid numeric">
                <div className="ops-mini-stat">
                  <div className="ops-mini-stat-top">
                    <span>CPU</span>
                    <strong>{typeof serverStatus?.cpuPercent === 'number' ? `${serverStatus.cpuPercent}%` : '--'}</strong>
                  </div>
                  <div className="ops-metric-bar-track">
                    <div className={'ops-metric-bar-fill ' + metricBarTone(serverStatus?.cpuPercent, 75, 90)}
                      style={{ width: `${typeof serverStatus?.cpuPercent === 'number' ? Math.max(4, Math.min(100, serverStatus.cpuPercent)) : 0}%` }}/>
                  </div>
                  <small>
                    {serverStatus?.loadAvg1m !== null && serverStatus?.loadAvg1m !== undefined
                      ? `均值 ${serverStatus.loadAvg1m}${serverStatus.cpuCores ? ` / ${serverStatus.cpuCores} 核` : ''}`
                      : '线上主机 CPU'}
                  </small>
                </div>

                <div className="ops-mini-stat">
                  <div className="ops-mini-stat-top">
                    <span>内存</span>
                    <strong>
                      {typeof serverStatus?.memUsedGb === 'number' && serverStatus?.memTotalGb
                        ? `${serverStatus.memUsedGb} / ${serverStatus.memTotalGb} GB`
                        : '--'}
                    </strong>
                  </div>
                  <div className="ops-metric-bar-track">
                    <div className={'ops-metric-bar-fill ' + metricBarTone(serverStatus?.memPercent, 82, 92)}
                      style={{ width: `${typeof serverStatus?.memPercent === 'number' ? Math.max(4, Math.min(100, serverStatus.memPercent)) : 0}%` }}/>
                  </div>
                  <small>{serverStatus?.processRssMb ? `工作台进程 ${serverStatus.processRssMb} MB` : '线上主机内存'}</small>
                </div>

                <div className="ops-mini-stat">
                  <div className="ops-mini-stat-top">
                    <span>系统盘</span>
                    <strong>{typeof serverStatus?.diskFreeGb === 'number' ? `剩 ${serverStatus.diskFreeGb} GB` : '--'}</strong>
                  </div>
                  <div className="ops-metric-bar-track">
                    <div className={'ops-metric-bar-fill ' + metricBarTone(serverStatus?.diskUsedPercent, 82, 92)}
                      style={{ width: `${typeof serverStatus?.diskUsedPercent === 'number' ? Math.max(4, Math.min(100, serverStatus.diskUsedPercent)) : 0}%` }}/>
                  </div>
                  <small>{serverStatus?.diskTotalGb ? `总计 ${serverStatus.diskTotalGb} GB` : '服务器磁盘'}</small>
                </div>
              </div>

              {renderNodeServicesGrid('volc', serverStatus?.services, true, '离线')}

              <div className="ops-fold-foot numeric">
                <span>
                  {serverStatus?.host ? `${serverStatus.host} · ` : ''}
                  连续在线 {formatUptime(serverStatus?.uptimeSeconds)}
                </span>
              </div>
            </div>
          )}
        </div>

        {/* 数据库与云存储 */}
        <div className={'ops-fold-row' + (openInfraKeys.has('db') ? ' is-open' : '')}>
          <button type="button" className="ops-fold-trigger"
            aria-expanded={openInfraKeys.has('db')}
            onClick={() => toggleInfra('db')}>
            <span className="ops-fold-left">
              <i className={'ops-lamp-dot ' + dbDot} aria-hidden="true"/>
              <strong>数据库与云存储</strong>
            </span>
            <span className="ops-fold-right numeric">
              <span>{dbSummaryText}</span>
              <ChevronRight size={14} className="ops-fold-arrow"/>
            </span>
          </button>

          {openInfraKeys.has('db') && (
            <div className="ops-fold-body">
              {storageStatus?.warnings?.length > 0 && (
                <div className="ops-fold-inline-alert" role="status">
                  <span>{storageStatus.warnings.join('；')}</span>
                </div>
              )}

              <div className="ops-mini-stats-grid numeric">
                <div className="ops-mini-stat">
                  <div className="ops-mini-stat-top">
                    <span>本地数据库</span>
                    <strong>{storageStatus?.sqliteSizeMb ?? 0} MB</strong>
                  </div>
                  <small>
                    选题索引 {storageStatus?.topicsIndexedCount ?? 0} 条
                    {storageStatus?.latestBackupDay ? ` · 快照 ${storageStatus.latestBackupDay}` : ''}
                  </small>
                </div>

                <div className="ops-mini-stat">
                  <div className="ops-mini-stat-top">
                    <span>审片视频存储</span>
                    <strong>{formatBytesCompact(storageStatus?.reviewBytes)}</strong>
                  </div>
                  <small>
                    {storageStatus?.expiredPendingFiles > 0
                      ? `待清理到期媒体 ${formatBytesCompact(storageStatus.expiredPendingBytes)}`
                      : '过审满 3 天自动清理'}
                  </small>
                </div>

                <div className="ops-mini-stat">
                  <div className="ops-mini-stat-top">
                    <span>参考视频存储</span>
                    <strong>{formatBytesCompact(storageStatus?.topicMediaBytes)}</strong>
                  </div>
                  <small>{storageStatus?.tosEnabled ? '火山云对象存储桶已启用' : '当前使用服务器本地目录'}</small>
                </div>

                <div className="ops-mini-stat">
                  <div className="ops-mini-stat-top">
                    <span>封面与协作附件</span>
                    <strong>{formatBytesCompact((storageStatus?.coverBytes || 0) + (storageStatus?.studioBytes || 0))}</strong>
                  </div>
                  <small>
                    {storageStatus?.tosEnabled ? '云端媒体' : '本地媒体'} {storageStatus?.mediaTotalFiles ?? 0} 个
                    {(storageStatus?.backupBytes || 0) > 0 ? ` · 备份归档 ${formatBytesCompact(storageStatus.backupBytes)}` : ''}
                  </small>
                </div>
              </div>

              <div className="ops-fold-foot numeric">
                <span>
                  {storageStatus?.backupState === 'unknown'
                    ? `云端备份快照状态未知（待与存储桶校准${storageStatus?.cachedBackup?.latestBackupDay ? ` · 上次缓存 ${storageStatus.cachedBackup.latestBackupDay}` : ''}）`
                    : storageStatus?.backupCount > 0
                      ? `已保留 ${storageStatus.backupCount} 份${storageStatus?.tosEnabled ? '云端' : '本地'}快照`
                      : '暂未生成数据库快照（每日自动保留近 14 份）'}
                </span>
                {!storageStatus?.cloud && storageStatus?.canManage && (
                  <div className="ops-fold-foot-btns">
                    <Button type="button" size="xs" variant="outline"
                      disabled={Boolean(infraBusyKey)}
                      onClick={() => runStorageAction('ops.backupDatabase', '数据库备份')}>
                      <Database size={12}/>
                      {infraBusyKey === 'ops.backupDatabase' ? '备份中…' : '立即备份'}
                    </Button>
                    <Button type="button" size="xs" variant="outline"
                      disabled={Boolean(infraBusyKey)}
                      onClick={() => runStorageAction('ops.cleanupExpiredMedia', '清理到期媒体')}>
                      <Trash2 size={12}/>
                      {infraBusyKey === 'ops.cleanupExpiredMedia' ? '清理中…' : '清理到期媒体'}
                    </Button>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </Card>

      {/* 1.5 团队工作电脑与本地智能体派单（接入向量森林客户端的个人电脑，离线不报警） */}
      <TeamDevicesSection
        currentUser={currentUser}
        canAdminOps={Boolean(data.canControlOps || isUserSuperAdmin(currentUser))}
        clientDevices={data.clientDevices}
        toggleCatalog={toggleCatalog}
        agentDispatches={data.agentDispatches}
        formatMonitorTime={formatMonitorTime}
        formatUptime={formatUptime}
        renderServicesBar={renderNodeServicesGrid}
        onToggleDeviceConfig={updateDeviceToggle}
        toggleBusyKey={toggleBusyKey}
        onApplyMonitor={applySnapshot}
        onNotice={msg => setCmdNotice(msg)}
      />

      {/* 1.6 每周空间与飞书清理巡检（本机磁盘/剪映缓存/大文件只读盘点 + 飞书空间配额与瘦身清单） */}
      <WeeklySpaceInspectionSection
        spaceInspection={data.spaceInspection}
        canAdminOps={Boolean(data.canControlOps)}
        formatMonitorTime={formatMonitorTime}
        onApplyMonitor={applySnapshot}
        onNotice={msg => setCmdNotice(msg)}
      />

      {/* 1.8 身份与可见模块配置（仅超级管理员可见与配置，控制各身份可访问的工作台模块） */}
      <RoleAccessSection
        currentUser={currentUser}
        refreshTick={roleRefreshTick}
        onNotice={msg => setCmdNotice(msg)}
        onRefreshAuth={refreshAuth}
      />

      {/* 2. 监控平台矩阵：8 个登录账号平台 + 2 个免登录开源渠道统一同款卡片方格 */}
      <Card className="panel ops-clean-accounts-card">
        <div className="ops-clean-section-head">
          <h3>监控平台</h3>
          <small className="ops-clean-hint">点击查看记录或管理</small>
        </div>

        <div className="ops-clean-acc-grid">
          {accountMatrix.map(acc => {
            const dotCls = lampToDotClass(acc.lamp)
            return (
              <button
                key={acc.id}
                type="button"
                title={acc.detail}
                className={'ops-clean-acc-tile' + (acc.lamp === 'red' ? ' is-err' : acc.lamp === 'yellow' ? ' is-warn' : '')}
                onClick={e => {
                  lastFocusElRef.current = e.currentTarget
                  setError('')
                  setSelectedAccountId(acc.id)
                }}>
                <span className="ops-clean-acc-title">
                  <i className={'ops-lamp-dot ' + dotCls} aria-hidden="true"/>
                  <strong>{acc.title}</strong>
                </span>
                <span className="ops-clean-acc-nick">
                  {acc.accountName || '待同步昵称'}
                </span>
              </button>
            )
          })}

          {publicChannelsList.map(ch => {
            const dotCls = lampToDotClass(ch.lamp)
            const isErr = ch.lamp === 'red'
            return (
              <button
                key={ch.platform}
                type="button"
                title={`${ch.label}：${ch.desc}（${ch.statusSummary}）`}
                className={'ops-clean-pub-tile' + (isErr ? ' is-err' : '')}
                onClick={() => setSelectedPublicChannelKey(ch.platform)}>
                <span className="ops-clean-acc-title">
                  <i className={'ops-lamp-dot ' + dotCls} aria-hidden="true"/>
                  <strong>{ch.label}</strong>
                </span>
                <span className={'ops-clean-acc-nick' + (isErr ? ' is-err' : '')}>
                  {isErr ? '无需登录 · 抓取异常' : '无需登录'}
                </span>
              </button>
            )
          })}
        </div>
      </Card>

      {/* 3. 任务设置：外层默认折叠，展开为结构化分列规则清单，标题栏右侧合并选品标准入口 */}
      <Card className="ops-clean-rule-card">
        <WeeklyHotConfigPanel
          variant="ops-minimal"
          config={data.config}
          activeDealsSummary={data.activeDealsSummary}
          refreshAuth={refreshAuth}
          onSaved={nextConfig => {
            readVersion.current++
            abortInFlightMonitorLoad()
            const bestCfg = mergeMonotonicWeeklyConfig(latestConfigRef.current, nextConfig)
            latestConfigRef.current = bestCfg
            setSnapshot(cur => cur ? { ...cur, config: bestCfg } : cur)
            syncTopicsConfigStore(bestCfg)
            void load({ silentError: true })
          }}
          onEnqueued={(nextMonitor, onceRule) => {
            if (nextMonitor) applySnapshot(nextMonitor)
            else void load({ silentError: true })
            setListTab('queue')
            if (onceRule) {
              setCmdNotice(`一次性任务「${onceRule.name}」已保存并立即加入执行队列`)
            }
          }}
        />
      </Card>

      {/* 4. 排队中 & 运行记录：外层单行极简列表，点击某行展开详情 */}
      <Card className="ops-clean-stream-card">
        <div className="ops-clean-stream-head">
          <div className="ops-clean-subtabs" role="tablist" aria-label="队列与记录切换">
            <button type="button" role="tab"
              className={'ops-clean-subtab' + (listTab === 'queue' ? ' is-active' : '')}
              aria-selected={listTab === 'queue'}
              onClick={() => setListTab('queue')}>
              <span>排队中</span>
              <span className="ops-clean-count numeric">{activeQueueCount}</span>
            </button>
            <button type="button" role="tab"
              className={'ops-clean-subtab' + (listTab === 'runs' ? ' is-active' : '')}
              aria-selected={listTab === 'runs'}
              onClick={() => setListTab('runs')}>
              <span>运行记录</span>
              {unresolvedRunCount > 0 && (
                <span className="ops-clean-alert-count numeric">{unresolvedRunCount}</span>
              )}
            </button>
          </div>

          <div className="ops-clean-stream-actions">
            {listTab === 'queue' && queue.paused && (
              <Button type="button" size="xs" variant="outline"
                disabled={Boolean(queueBusyKey)}
                onClick={() => manageQueue('resume')}>
                <Play size={12}/>恢复接单
              </Button>
            )}
            {listTab === 'runs' && errorRunsCount > 0 && (
              <Button type="button" size="xs" variant={onlyErrors ? 'default' : 'ghost'}
                onClick={() => setOnlyErrors(v => !v)}>
                仅看异常 ({errorRunsCount})
              </Button>
            )}
            {listTab === 'runs' && unresolvedCount > 0 && (
              <Button type="button" size="xs" variant="outline"
                disabled={Boolean(ackingId)}
                onClick={() => acknowledge({ all: true }, 'all')}>
                <CheckCheck size={12}/>全部标为已处理
              </Button>
            )}
            <Button type="button" size="xs"
              onClick={() => setDispatchDialogOpen(true)}>
              <Plus size={13}/>派发抓取
            </Button>
          </div>
        </div>

        {listTab === 'queue' ? (
          <div className="ops-clean-lines">
            {unifiedQueueStream.length === 0 ? (
              <div className="ops-clean-empty">
                当前没有排队任务，节点将按自动抓取时间表运行
              </div>
            ) : unifiedQueueStream.map(item => {
              const isOpen = openQueueIds.has(item.uid)
              const task = item.rawTask
              const cmd = item.rawCmd
              const platLabels = task
                ? (task.platforms || []).map(p => PLATFORM_NAMES[p] || p).join(' / ')
                : (cmd?.platform ? (PLATFORM_NAMES[cmd.platform] || cmd.platform) : '')
              return (
                <div key={item.uid} className={'ops-line-row' + (isOpen ? ' is-open' : '')}>
                  <button type="button" className="ops-line-summary"
                    aria-expanded={isOpen}
                    onClick={() => toggleQueueRow(item.uid)}>
                    <span className="ops-line-left">
                      <i className={'ops-lamp-dot ' + item.dot} aria-hidden="true"/>
                      <span className="ops-line-title">{item.title}</span>
                    </span>
                    <span className="ops-line-right numeric">
                      {item.progressPercent !== null && (
                        <span className="ops-mini-progress">
                          <i style={{ width: `${item.progressPercent}%` }}/>
                        </span>
                      )}
                      <span>{item.rightText}</span>
                      <ChevronRight size={13} className="ops-fold-arrow"/>
                    </span>
                  </button>

                  {isOpen && (
                    <div className="ops-line-detail">
                      <div className="ops-line-detail-main">
                        <div className="ops-line-detail-text">
                          {platLabels && <strong>{platLabels} · </strong>}
                          <span>
                            {task
                              ? (task.error || task.resultSummary || task.progress || '等待执行')
                              : (cmd?.error || cmd?.resultSummary || '等待 Mac mini 响应')}
                          </span>
                          {task && Array.isArray(task.keywords) && task.keywords.length > 0 && (
                            <small>关键词：{task.keywords.slice(0, 6).join('、')}{task.keywords.length > 6 ? ` 等 ${task.keywords.length} 个` : ''}</small>
                          )}
                          <small className="numeric">
                            {(task?.createdBy?.name || cmd?.createdBy?.name || '系统')} · {formatMonitorTime(task?.startedAt || task?.createdAt || cmd?.finishedAt || cmd?.createdAt)}
                          </small>
                        </div>

                        {task && (
                          <div className="ops-line-detail-btns">
                            {task.status === 'queued' && (task.queuePosition || 1) > 1 && (
                              <Button type="button" size="xs" variant="outline"
                                disabled={Boolean(queueBusyKey)}
                                onClick={() => manageQueue('prioritize', task.id)}>
                                <ArrowUp size={12}/>插队
                              </Button>
                            )}
                            {(task.status === 'queued' || task.status === 'running') && (
                              <Button type="button" size="xs" variant="outline"
                                disabled={Boolean(queueBusyKey)}
                                onClick={() => manageQueue('cancel', task.id)}>
                                <X size={12}/>取消
                              </Button>
                            )}
                            {(task.status === 'failed' || task.status === 'canceled') && (
                              <Button type="button" size="xs" variant="outline"
                                disabled={Boolean(queueBusyKey)}
                                onClick={() => manageQueue('retry', task.id)}>
                                <RotateCcw size={12}/>重新排队
                              </Button>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )
            })}
            {finishedQueueStream.length > 0 && (
              <div className="ops-queue-history-toggle-wrap">
                <button
                  type="button"
                  className="ops-queue-history-toggle"
                  onClick={() => setShowFinishedQueueHistory(v => !v)}>
                  {showFinishedQueueHistory
                    ? `收起已结束记录 (${finishedQueueStream.length})`
                    : `展开已结束记录 (${finishedQueueStream.length})`}
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="ops-clean-lines">
            {loading ? (
              <div className="ops-clean-empty">正在读取运行记录…</div>
            ) : visibleRuns.length === 0 ? (
              <div className="ops-clean-empty">{onlyErrors ? '当前没有异常记录' : '暂无抓取运行记录'}</div>
            ) : visibleRuns.map(run => {
              const isOpen = openRunIds.has(run.runId)
              const isUnresolved = Boolean(run.hasError && !run.acknowledgedAt)
              const isCanceled = !run.hasError && (run.status === 'canceled' || run.status === 'canceled_partial')
              const dot = isUnresolved ? 'is-red' : (run.hasError || isCanceled) ? 'is-idle' : 'is-green'
              const stats = run.stats || {}
              const addedNum = stats.cumulativeAdded > (stats.added ?? 0) ? stats.cumulativeAdded : (stats.added ?? 0)
              const pResults = Array.isArray(run.platformResults) ? run.platformResults : []
              const runErrStr = String(run.errorSummary || (Array.isArray(run.errorReasons) ? run.errorReasons.join('；') : '') || '')
              const channelGroups = aggregateRunChannelRows(pResults, accountMatrix, runErrStr)
              const errPlatCount = channelGroups.filter(g => g.hasError).length
              const reasons = Array.isArray(run.errorReasons) && run.errorReasons.length
                ? run.errorReasons
                : (run.errorSummary ? [run.errorSummary] : [])

              const isSummaryRun = run.ruleMode === 'summary' || run.jobName === 'weekly_topic_summary'
              const rightSummary = isCanceled
                ? statusLabel(run.status)
                : isUnresolved
                  ? (isSummaryRun ? statusLabel(run.status) : `入库 ${addedNum} · ${errPlatCount > 0 ? `${errPlatCount} 个渠道异常` : statusLabel(run.status)}`)
                  : (isSummaryRun ? `生成 ${addedNum} 个提案` : `入库 ${addedNum}`)

              return (
                <div key={run.runId} className={'ops-line-row' + (isOpen ? ' is-open' : '')}>
                  <button type="button" className="ops-line-summary"
                    aria-expanded={isOpen}
                    onClick={() => toggleRunRow(run.runId)}>
                    <span className="ops-line-left">
                      <i className={'ops-lamp-dot ' + dot} aria-hidden="true"/>
                      <span className="ops-line-title numeric">
                        {formatMonitorTime(run.finishedAt || run.startedAt, true)} · {triggerLabel(run.triggerSource, isSummaryRun)}
                        {run.ruleName ? ` · ${run.ruleName}` : (isSummaryRun ? ' · 本周选题分析总结' : '')}
                      </span>
                    </span>
                    <span className={'ops-line-right numeric' + (isUnresolved ? ' is-err' : '')}>
                      <span>{rightSummary}</span>
                      <ChevronRight size={13} className="ops-fold-arrow"/>
                    </span>
                  </button>

                  {isOpen && (
                    <div className="ops-line-detail">
                      <div className="ops-run-detail-bar numeric">
                        {isSummaryRun ? (
                          <span>分析参考 <b>{stats.found ?? 0}</b> · 历史补充 <b>{stats.aboveThreshold ?? 0}</b> · 生成提案 <b>{addedNum}</b> · 排重对照 <b>{stats.duplicates ?? 0}</b></span>
                        ) : (
                          <span>发现 <b>{stats.found ?? 0}</b> · 达标 <b>{stats.aboveThreshold ?? 0}</b> · 入库 <b>{addedNum}</b> · 去重 <b>{stats.duplicates ?? 0}</b></span>
                        )}
                        <div className="ops-run-detail-bar-actions">
                          <Button type="button" size="xs" variant="outline"
                            onClick={() => openRunDetailModal(run, 'all')}>
                            <Eye size={12}/>查看详情
                          </Button>
                          {isUnresolved ? (
                            <Button type="button" size="xs" variant="outline"
                              disabled={Boolean(ackingId)}
                              onClick={() => acknowledge({ runId: run.runId }, run.runId)}>
                              <Check size={12}/>标为已处理
                            </Button>
                          ) : run.acknowledgedAt ? (
                            <small>{run.acknowledgedBy?.name || '管理员'} 已处理</small>
                          ) : null}
                        </div>
                      </div>

                      {reasons.length > 0 && channelGroups.length === 0 && (
                        <div className="ops-run-reason-list">
                          {reasons.map((r, i) => <p key={i}>{r}</p>)}
                        </div>
                      )}

                      {channelGroups.length > 0 && (
                        <div className="ops-plat-breakdown">
                          {channelGroups.map(group => {
                            const rowErr = group.hasError
                            const targetAcc = group.targetAcc
                            const slotTargets = group.slotTargets
                            const kwBrief = group.keywords.length === 1
                              ? `关键词「${group.keywords[0]}」 · `
                              : group.keywords.length > 1
                                ? `${group.keywords.length} 项检索/刷流 · `
                                : ''
                            const countBrief = `抓取 ${group.found} · 达标 ${group.aboveThreshold}` +
                              (group.hasAddedField ? ` · 入库 ${group.added}` : '') +
                              (group.hasDuplicatesField && group.duplicates > 0 ? ` · 去重 ${group.duplicates}` : '')
                            return (
                              <div key={group.channelKey} className={'ops-plat-breakdown-row' + (rowErr ? ' is-err' : '')}>
                                <div className="ops-plat-breakdown-left">
                                  <i className={'ops-lamp-dot ' + (rowErr ? 'is-red' : 'is-green')} aria-hidden="true"/>
                                  <strong>{group.pLabel}{group.accountName ? `（${group.accountName}）` : ''}</strong>
                                  <span>
                                    {kwBrief}
                                    {rowErr ? group.errors.join('；') : countBrief}
                                  </span>
                                </div>
                                <div className="ops-plat-breakdown-btns">
                                  {rowErr && (
                                    <>
                                      {targetAcc ? (
                                        <Button type="button" size="xs"
                                          disabled={Boolean(cmdBusyKey)}
                                          onClick={e => requestQrCapture(targetAcc, e.currentTarget)}>
                                          扫码恢复
                                        </Button>
                                      ) : slotTargets.ambiguous && slotTargets.candidates.length > 0 ? (
                                        slotTargets.candidates.map(cand => (
                                          <Button key={cand.id} type="button" size="xs" variant="outline"
                                            disabled={Boolean(cmdBusyKey)}
                                            onClick={e => requestQrCapture(cand, e.currentTarget)}>
                                            {group.platform === 'xiaohongshu'
                                              ? `扫码 ${cand.slot === 'xhs-backup' ? '2号' : '1号'}`
                                              : `扫码 ${cand.slot === 'xhs-backup' ? '备用槽' : '默认槽'}`}
                                          </Button>
                                        ))
                                      ) : null}
                                      {(() => {
                                        const kws = Array.isArray(group.keywords) ? group.keywords : []
                                        const isTargetRetry = run.ruleMode === 'target' || group.platform === 'website' || kws.some(k => /^(?:定点|频道|博主):/.test(k))
                                        const isFavRetry = run.ruleMode === 'favorites' || kws.some(k => /点赞|收藏/.test(k))
                                        const isFeedRetry = run.ruleMode === 'feed' || group.platform === 'tiktok' || group.platform === 'instagram' || kws.some(k => /刷流/.test(k))
                                        if (isTargetRetry) {
                                          return run.ruleId ? (
                                            <Button type="button" size="xs" variant="outline"
                                              disabled={Boolean(queueBusyKey)}
                                              onClick={() => enqueueTask('rule', null, run.ruleId)}>
                                              重抓
                                            </Button>
                                          ) : null
                                        }
                                        return (
                                          <Button type="button" size="xs" variant="outline"
                                            disabled={Boolean(queueBusyKey)}
                                            onClick={() => {
                                              if (isFavRetry && (group.platform === 'xiaohongshu' || group.platform === 'douyin')) {
                                                void enqueueTask('single_favorites', [group.platform])
                                              } else if (isFavRetry && group.platform === 'youtube') {
                                                void enqueueTask('youtube_favorites_single')
                                              } else if (isFeedRetry) {
                                                void enqueueTask('single_feed', [group.platform])
                                              } else {
                                                void enqueueTask('single', [group.platform])
                                              }
                                            }}>
                                            重抓
                                          </Button>
                                        )
                                      })()}
                                    </>
                                  )}
                                  <Button type="button" size="xs" variant="ghost"
                                    onClick={() => openRunDetailModal(run, group.channelKey)}>
                                    查看详情
                                  </Button>
                                </div>
                              </div>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </Card>

      {/* 弹窗 A：点击账号卡片查看历史记录与扫码/开窗操作 */}
      <Dialog.Root open={Boolean(selectedAccount)} onOpenChange={open => { if (!open) { setSelectedAccountId(''); setError('') } }}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay"/>
          <Dialog.Content className="dialog-content ops-acc-detail-dialog">
            {selectedAccount && (
              <>
                <div className="ops-acc-dialog-head">
                  <div>
                    <Dialog.Title className="ops-acc-dialog-title">
                      <i className={'ops-lamp-dot ' + lampToDotClass(selectedAccount.lamp)} aria-hidden="true"/>
                      <span>{selectedAccount.title}</span>
                      <span className={'ops-acc-status is-' + selectedAccount.lamp}>{selectedAccount.statusText}</span>
                    </Dialog.Title>
                    <Dialog.Description className={'ops-acc-dialog-nick' + (selectedAccount.lamp === 'red' ? ' is-err' : selectedAccount.lamp === 'yellow' ? ' is-warn' : '')}>
                      {selectedAccount.accountName && selectedAccount.accountName + ' · '}{selectedAccount.detail}
                    </Dialog.Description>
                  </div>
                  <Dialog.Close asChild>
                    <button type="button" className="ops-dialog-close" aria-label="关闭"><X size={16}/></button>
                  </Dialog.Close>
                </div>

                <div className="ops-acc-connection">
                  <h3>账号连接</h3>
                  <div className="ops-acc-dialog-actions">
                    <Button type="button"
                      variant={selectedAccount.isBlocked || selectedAccount.lamp === 'idle' ? 'default' : 'outline'}
                      disabled={Boolean(cmdBusyKey)}
                      onClick={() => requestQrCapture(selectedAccount, lastFocusElRef.current)}>
                      <QrCode size={13}/>
                      {cmdBusyKey === `qr:${selectedAccount.platform}:${selectedAccount.slot}` ? '截图中…' : '隔空扫码'}
                    </Button>

                    <Button type="button" variant="outline"
                      disabled={Boolean(cmdBusyKey)}
                      onClick={() => handleOpenPlatformOnNode(selectedAccount, `open:${selectedAccount.platform}:${selectedAccount.slot}`)}>
                      <ExternalLink size={13}/>
                      {cmdBusyKey === `open:${selectedAccount.platform}:${selectedAccount.slot}` ? '唤醒中…' : '在 Mac mini 打开窗口'}
                    </Button>

                    {selectedAccount.isBlocked && selectedAccount.onRecover && (
                      <Button type="button" variant="ghost"
                        disabled={Boolean(queueBusyKey)}
                        onClick={selectedAccount.onRecover}>
                        <Check size={13}/>已登录恢复
                      </Button>
                    )}

                    {selectedAccount.isAutoRecovered && selectedAccount.onAckRecovered && (
                      <Button type="button" variant="outline"
                        disabled={Boolean(queueBusyKey)}
                        onClick={selectedAccount.onAckRecovered}>
                        <Check size={13}/>确认恢复绿灯
                      </Button>
                    )}
                  </div>
                </div>

                {error && <p className="ops-monitor-error" role="alert">{error}</p>}

                {worker?.systemMetrics?.screenLocked === true && !cardCmdFeedback[selectedAccount.id]?.text && (
                  <p className="ops-acc-feedback warn" role="status">
                    Mac mini 当前已锁屏：点「打开窗口」会在后台备好页面，需连远程桌面（如 ToDesk）或解锁屏幕查看；纯扫码可直接点「隔空扫码」。
                  </p>
                )}

                {cardCmdFeedback[selectedAccount.id]?.text && (
                  <p className={'ops-acc-feedback ' + (cardCmdFeedback[selectedAccount.id].tone || '')} role="status">
                    {cardCmdFeedback[selectedAccount.id].text}
                  </p>
                )}

                <div className="ops-acc-collection">
                  <h3>采集任务</h3>
                  {selectedAccount.platform === 'youtube' ? [
                    ['single', RefreshCw, '关键词检索', '抓取高赞作品'],
                    ['youtube_feed_single', Flame, '首页推荐流', '抓取推荐视频'],
                  ].map(([mode, Icon, title, action]) => (
                    <Button key={mode} type="button" variant="ghost" className="ops-acc-task"
                      disabled={Boolean(queueBusyKey)}
                      onClick={async () => {
                        if (await enqueueTask(mode, mode === 'single' ? [selectedAccount.platform] : null)) {
                          setSelectedAccountId('')
                        }
                      }}>
                      <Icon/><span>{title}</span><small>{action}</small><ChevronRight/>
                    </Button>
                  )) : (
                    <Button type="button" variant="outline"
                      disabled={Boolean(queueBusyKey)}
                      onClick={async () => {
                        if (await enqueueTask('single', [selectedAccount.platform])) setSelectedAccountId('')
                      }}>
                      <RefreshCw/>单独补抓
                    </Button>
                  )}
                </div>

                <div className="ops-acc-history-section">
                  <span className="ops-acc-history-label">近期记录</span>
                  {selectedAccountHistory.length === 0 ? (
                    <div className="ops-acc-history-empty">暂无该账号的抓取或报错记录</div>
                  ) : (
                    <div className="ops-acc-history-list">
                      {selectedAccountHistory.map(item => (
                        <div key={item.id} className={'ops-acc-history-row' + (item.err ? ' is-err' : '')}>
                          <span className="ops-acc-history-main">
                            <i className={'ops-lamp-dot ' + (item.err ? 'is-red' : 'is-green')} aria-hidden="true"/>
                            <span>{item.text}</span>
                          </span>
                          <time className="numeric">{item.time}</time>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* 弹窗 A2：点击免登录公开渠道查看说明、单独抓取与近期记录 */}
      <Dialog.Root open={Boolean(selectedPublicChannel)} onOpenChange={open => { if (!open) setSelectedPublicChannelKey('') }}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay"/>
          <Dialog.Content className="dialog-content ops-acc-detail-dialog ops-pub-channel-dialog">
            {selectedPublicChannel && (
              <>
                <div className="ops-acc-dialog-head">
                  <div>
                    <Dialog.Title className="ops-acc-dialog-title">
                      <i className={'ops-lamp-dot ' + lampToDotClass(selectedPublicChannel.lamp)} aria-hidden="true"/>
                      <span>{selectedPublicChannel.label}</span>
                      <span className="ops-pub-free-text">免扫码直连</span>
                    </Dialog.Title>
                    <Dialog.Description className={'ops-acc-dialog-nick' + (selectedPublicChannel.lamp === 'red' ? ' is-err' : '')}>
                      {selectedPublicChannel.desc} · {selectedPublicChannel.statusSummary}
                    </Dialog.Description>
                  </div>
                  <Dialog.Close asChild>
                    <button type="button" className="ops-dialog-close" aria-label="关闭"><X size={16}/></button>
                  </Dialog.Close>
                </div>

                <div className="ops-acc-dialog-actions">
                  <Button type="button" size="sm"
                    disabled={Boolean(queueBusyKey)}
                    onClick={async () => {
                      if (await enqueueTask('single', [selectedPublicChannel.platform])) {
                        setSelectedPublicChannelKey('')
                      }
                    }}>
                    <RefreshCw size={13}/>单独立即抓取
                  </Button>

                  {selectedPublicChannel.url && (
                    <Button asChild size="sm" variant="outline">
                      <a href={selectedPublicChannel.url} target="_blank" rel="noopener noreferrer">
                        <ExternalLink size={13}/>打开原站查看
                      </a>
                    </Button>
                  )}
                </div>

                {error && <p className="ops-monitor-error" role="alert">{error}</p>}

                <div className="ops-acc-history-section">
                  <span className="ops-acc-history-label">近期记录</span>
                  {selectedPublicChannelHistory.length === 0 ? (
                    <div className="ops-acc-history-empty">暂无该公开渠道的抓取记录，点击上方「单独立即抓取」即可运行</div>
                  ) : (
                    <div className="ops-acc-history-list">
                      {selectedPublicChannelHistory.map(item => (
                        <div key={item.id} className={'ops-acc-history-row' + (item.err ? ' is-err' : '')}>
                          <span className="ops-acc-history-main">
                            <i className={'ops-lamp-dot ' + (item.err ? 'is-red' : 'is-green')} aria-hidden="true"/>
                            <span>{item.text}</span>
                          </span>
                          <time className="numeric">{item.time}</time>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* 弹窗 B：派发抓取任务（唯一保留的派发入口，可直接选已配置规则，也可发起临时检索/刷流） */}
      <Dialog.Root open={dispatchDialogOpen} onOpenChange={setDispatchDialogOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay"/>
          <Dialog.Content className="dialog-content ops-dispatch-dialog">
            <div className="ops-acc-dialog-head">
              <div>
                <Dialog.Title className="ops-acc-dialog-title">派发抓取任务</Dialog.Title>
                <Dialog.Description className="ops-acc-dialog-nick">
                  选择已配置的任务规则立即运行，或发起一次性临时抓取（单机串行排队防验证）
                </Dialog.Description>
              </div>
              <Dialog.Close asChild>
                <button type="button" className="ops-dialog-close" aria-label="关闭"><X size={16}/></button>
              </Dialog.Close>
            </div>

            {configuredRules.length > 0 && (
              <div className="ops-dispatch-presets">
                <span className="ops-acc-history-label">按任务设置中的规则派发</span>
                {configuredRules.map(rule => {
                  const modeBadge = rule.mode === 'feed'
                    ? '慢速刷流'
                    : rule.mode === 'favorites'
                      ? '点赞/收藏'
                      : rule.mode === 'trending'
                        ? '开源榜单'
                        : rule.mode === 'target'
                          ? '特定博主/网站'
                          : rule.mode === 'summary'
                            ? '选题总结'
                            : '关键词检索'
                  const disabledRule = Boolean(queueBusyKey) ||
                    (rule.mode === 'summary'
                      ? false
                      : rule.mode === 'target'
                        ? (rule.targets || []).length === 0
                        : (rule.platforms || []).length === 0)
                  return (
                    <button key={rule.id} type="button" className="ops-dispatch-preset-btn"
                      disabled={disabledRule}
                      onClick={() => enqueueTask('rule', null, rule.id)}>
                      <div className="ops-dispatch-preset-top">
                        <strong>{rule.name}</strong>
                        <span className={'ops-rule-mode-badge is-' + rule.mode}>{modeBadge}</span>
                      </div>
                      <span>{formatRuleScopeBrief(rule)} · 定时：{formatRuleSchedule(rule)}</span>
                    </button>
                  )
                })}
              </div>
            )}

            <div className="ops-dispatch-custom-box">
              <div className="ops-dispatch-custom-head">
                <span className="ops-acc-history-label">
                  {dispatchModeTab === 'summary' ? '临时一次性总结（不改动长期配置）' : '临时一次性抓取（不改动长期配置）'}
                </span>
                <div className="ops-dispatch-mini-tabs" role="tablist">
                  <button type="button" role="tab"
                    aria-selected={dispatchModeTab === 'search'}
                    className={'ops-dispatch-mini-tab' + (dispatchModeTab === 'search' ? ' is-active' : '')}
                    onClick={() => setDispatchModeTab('search')}>
                    关键词检索
                  </button>
                  <button type="button" role="tab"
                    aria-selected={dispatchModeTab === 'feed'}
                    className={'ops-dispatch-mini-tab' + (dispatchModeTab === 'feed' ? ' is-active' : '')}
                    onClick={() => setDispatchModeTab('feed')}>
                    慢速刷流
                  </button>
                  <button type="button" role="tab"
                    aria-selected={dispatchModeTab === 'favorites'}
                    className={'ops-dispatch-mini-tab' + (dispatchModeTab === 'favorites' ? ' is-active' : '')}
                    onClick={() => setDispatchModeTab('favorites')}>
                    点赞/收藏
                  </button>
                  <button type="button" role="tab"
                    aria-selected={dispatchModeTab === 'trending'}
                    className={'ops-dispatch-mini-tab' + (dispatchModeTab === 'trending' ? ' is-active' : '')}
                    onClick={() => setDispatchModeTab('trending')}>
                    开源榜单
                  </button>
                  <button type="button" role="tab"
                    aria-selected={dispatchModeTab === 'summary'}
                    className={'ops-dispatch-mini-tab' + (dispatchModeTab === 'summary' ? ' is-active' : '')}
                    onClick={() => setDispatchModeTab('summary')}>
                    选题总结
                  </button>
                </div>
              </div>

              {dispatchModeTab === 'summary' ? (
                <p style={{ margin: '6px 0 10px', fontSize: 12.5, color: 'var(--muted-foreground)', lineHeight: 1.55 }}>
                  汇总本周参考库素材，自动与正式选题库排重并生成本周选题总结简报。
                </p>
              ) : dispatchModeTab === 'search' ? (
                <>
                  <div className="ops-custom-plat-checks">
                    {SEARCH_PLATFORM_OPTIONS.map(p => {
                      const checked = dispatchPlats.includes(p.key)
                      return (
                        <label key={p.key} className={'ops-plat-check' + (checked ? ' is-checked' : '')}>
                          <input type="checkbox" checked={checked}
                            onChange={() => setDispatchPlats(cur => checked ? cur.filter(k => k !== p.key) : [...cur, p.key])}/>
                          <span>{PLATFORM_NAMES[p.key] || p.label}</span>
                        </label>
                      )
                    })}
                  </div>
                  <input type="text" className="ops-custom-kw-input"
                    placeholder="可选：临时指定搜索关键词（逗号分隔，留空则沿用规则词）"
                    value={dispatchKeywords}
                    onChange={e => setDispatchKeywords(e.target.value)}/>
                </>
              ) : dispatchModeTab === 'favorites' ? (
                <>
                  <div className="ops-custom-plat-checks">
                    {FAVORITES_PLATFORM_OPTIONS.map(p => {
                      const checked = dispatchFavPlats.includes(p.key)
                      return (
                        <label key={p.key} className={'ops-plat-check' + (checked ? ' is-checked' : '')}>
                          <input type="checkbox" checked={checked}
                            onChange={() => setDispatchFavPlats(cur => checked ? cur.filter(k => k !== p.key) : [...cur, p.key])}/>
                          <span>{PLATFORM_NAMES[p.key] || p.label} 收藏</span>
                        </label>
                      )
                    })}
                    {FAVORITE_PUBLISH_WINDOW_OPTIONS.map(opt => {
                      const checked = dispatchFavWindow === opt.value
                      return (
                        <label key={opt.value} className={'ops-plat-check' + (checked ? ' is-checked' : '')}>
                          <input type="radio" name="dispatchFavWindow" checked={checked}
                            onChange={() => setDispatchFavWindow(opt.value)}/>
                          <span>{opt.shortLabel}</span>
                        </label>
                      )
                    })}
                  </div>
                  <div className="ops-custom-plat-checks" style={{ marginTop: 6 }}>
                    <label className="ops-plat-check">
                      <input type="checkbox" checked={dispatchFavSkipTheme}
                        onChange={e => setDispatchFavSkipTheme(e.target.checked)}/>
                      <span>不过滤主题关键词</span>
                    </label>
                    <label className="ops-plat-check">
                      <input type="checkbox" checked={dispatchFavClearCache}
                        onChange={e => setDispatchFavClearCache(e.target.checked)}/>
                      <span>清空已跳过记录重新完整扫描</span>
                    </label>
                  </div>
                </>
              ) : dispatchModeTab === 'trending' ? (
                <div className="ops-custom-plat-checks">
                  {TRENDING_PLATFORM_OPTIONS.map(p => {
                    const checked = dispatchTrendingPlats.includes(p.key)
                    return (
                      <label key={p.key} className={'ops-plat-check' + (checked ? ' is-checked' : '')}>
                        <input type="checkbox" checked={checked}
                          onChange={() => setDispatchTrendingPlats(cur => checked ? cur.filter(k => k !== p.key) : [...cur, p.key])}/>
                        <span>{p.label}</span>
                      </label>
                    )
                  })}
                </div>
              ) : (
                <div className="ops-custom-plat-checks">
                  {FEED_PLATFORM_OPTIONS.map(p => {
                    const checked = dispatchFeedPlats.includes(p.key)
                    return (
                      <label key={p.key} className={'ops-plat-check' + (checked ? ' is-checked' : '')}>
                        <input type="checkbox" checked={checked}
                          onChange={() => setDispatchFeedPlats(cur => checked ? cur.filter(k => k !== p.key) : [...cur, p.key])}/>
                        <span>{PLATFORM_NAMES[p.key] || p.label} 推荐流</span>
                      </label>
                    )
                  })}
                </div>
              )}

              <div className="ops-dispatch-custom-foot">
                <label className="ops-plat-check">
                  <input type="checkbox" checked={dispatchPrioritize}
                    onChange={e => setDispatchPrioritize(e.target.checked)}/>
                  <span>优先插队到第 1 位</span>
                </label>
                <Button type="button" size="sm"
                  disabled={Boolean(queueBusyKey) || (
                    dispatchModeTab === 'summary'
                      ? false
                      : dispatchModeTab === 'search'
                        ? dispatchPlats.length === 0
                        : dispatchModeTab === 'favorites'
                          ? dispatchFavPlats.length === 0
                          : dispatchModeTab === 'trending'
                            ? dispatchTrendingPlats.length === 0
                            : dispatchFeedPlats.length === 0
                  )}
                  onClick={() => enqueueTask(
                    dispatchModeTab === 'summary'
                      ? 'custom_summary'
                      : dispatchModeTab === 'feed'
                        ? 'custom_feed'
                        : dispatchModeTab === 'favorites'
                          ? 'custom_favorites'
                          : dispatchModeTab === 'trending'
                            ? 'custom_trending'
                            : 'custom'
                  )}>
                  确认入队
                </Button>
              </div>
            </div>

            {error && <p className="ops-monitor-error" role="alert">{error}</p>}

            <div className="ops-dispatch-maint-foot">
              <Button type="button" size="xs" variant="ghost"
                disabled={Boolean(queueBusyKey)}
                onClick={() => manageQueue(queue.paused ? 'resume' : 'pause')}>
                {queue.paused ? <><Play size={12}/>恢复队列接单</> : <><Pause size={12}/>暂停队列接单</>}
              </Button>
              {queue.finishedCount > 0 && (
                <Button type="button" size="xs" variant="ghost"
                  disabled={Boolean(queueBusyKey)}
                  onClick={() => manageQueue('clearFinished')}>
                  <Trash2 size={12}/>清理已结束记录 ({queue.finishedCount})
                </Button>
              )}
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* 弹窗 D：运行记录 · 查看详情大弹窗（按渠道筛选 + 选题中台同款视频卡片样式） */}
      <Dialog.Root open={Boolean(detailModalRun)} onOpenChange={open => { if (!open) { setDetailModalRunId(''); setPreviewPlayingItem(null) } }}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay"/>
          <Dialog.Content className="dialog-content ops-run-detail-modal">
            {detailModalRun && (() => {
              const mStats = detailModalRun.stats || {}
              const mAddedNum = mStats.cumulativeAdded > (mStats.added ?? 0) ? mStats.cumulativeAdded : (mStats.added ?? 0)
              const mPResults = Array.isArray(detailModalRun.platformResults) ? detailModalRun.platformResults : []
              const mErrStr = String(detailModalRun.errorSummary || (Array.isArray(detailModalRun.errorReasons) ? detailModalRun.errorReasons.join('；') : '') || '')
              const mChannels = aggregateRunChannelRows(mPResults, accountMatrix, mErrStr)
              const selectedChannelGroup = detailChannelFilter === 'all'
                ? null
                : (mChannels.find(ch => ch.channelKey === detailChannelFilter) || null)
              const filterPlat = selectedChannelGroup ? selectedChannelGroup.platform : ''
              const allFetchedItems = runTopicsState.runId === detailModalRun.runId ? runTopicsState.items : []
              const platScopedItems = !selectedChannelGroup
                ? allFetchedItems
                : allFetchedItems.filter(it => {
                  if (selectedChannelGroup.slot && it.slot && it.slot !== selectedChannelGroup.slot) {
                    return false
                  }
                  const sp = String(it.sourcePlatform || (it.sourcePostId || '').split(':')[0] || '').toLowerCase()
                  if (sp && ['xiaohongshu', 'douyin', 'bilibili', 'x', 'tiktok', 'instagram', 'youtube', 'github', 'hellogithub', 'website'].includes(sp)) {
                    return sp === filterPlat
                  }
                  const lbl = sourceLabel(it.url, it)
                  if (filterPlat === 'xiaohongshu') return lbl.includes('小红书')
                  if (filterPlat === 'douyin') return lbl.includes('抖音')
                  if (filterPlat === 'bilibili') return lbl.includes('哔哩')
                  if (filterPlat === 'x') return lbl === 'X'
                  if (filterPlat === 'tiktok') return lbl === 'TikTok'
                  if (filterPlat === 'instagram') return lbl === 'Instagram'
                  if (filterPlat === 'youtube') return lbl === 'YouTube'
                  if (filterPlat === 'github') return lbl === 'GitHub'
                  if (filterPlat === 'hellogithub') return lbl === 'HelloGitHub'
                  if (filterPlat === 'website') return !['小红书', '小红书图文', '抖音', '哔哩哔哩', 'X', 'TikTok', 'Instagram', 'YouTube', 'GitHub', 'HelloGitHub'].includes(lbl)
                  return true
                })
              const addedItemsCount = platScopedItems.filter(it => it.runMatchType !== 'duplicate').length
              const dupItemsCount = platScopedItems.length - addedItemsCount
              const visibleTopicCards = detailMatchFilter === 'added'
                ? platScopedItems.filter(it => it.runMatchType !== 'duplicate')
                : detailMatchFilter === 'duplicate'
                  ? platScopedItems.filter(it => it.runMatchType === 'duplicate')
                  : platScopedItems
              const visibleSubRows = selectedChannelGroup ? selectedChannelGroup.rows : mPResults

              const isSummaryModalRun = detailModalRun.ruleMode === 'summary' || detailModalRun.jobName === 'weekly_topic_summary' || Boolean(runTopicsState.weeklySummary)
              const modalSummary = runTopicsState.runId === detailModalRun.runId ? runTopicsState.weeklySummary : null

              return (
                <>
                  <div className="ops-acc-dialog-head">
                    <div className="ops-dialog-head-main">
                      <Dialog.Title className="ops-acc-dialog-title">
                        <span>
                          {isSummaryModalRun ? '选题总结运行详情' : '抓取运行详情'} · {formatMonitorTime(detailModalRun.finishedAt || detailModalRun.startedAt, true)} · {triggerLabel(detailModalRun.triggerSource, isSummaryModalRun)}
                          {detailModalRun.ruleName ? ` · ${detailModalRun.ruleName}` : ''}
                        </span>
                      </Dialog.Title>
                      <Dialog.Description className="ops-acc-dialog-nick ops-run-stats-desc">
                        {isSummaryModalRun
                          ? `分析参考 ${mStats.found ?? 0} 条 · 历史补充 ${mStats.aboveThreshold ?? 0} 条 · 生成提案 ${mAddedNum} 个 · 排重对照 ${mStats.duplicates ?? 0} 题`
                          : `发现 ${mStats.found ?? 0} · 达标 ${mStats.aboveThreshold ?? 0} · 新增入库 ${mAddedNum} · 库内去重 ${mStats.duplicates ?? 0}`}
                      </Dialog.Description>
                    </div>
                    <Dialog.Close asChild>
                      <button type="button" className="ops-dialog-close" aria-label="关闭运行详情"><X size={17}/></button>
                    </Dialog.Close>
                  </div>

                  {modalSummary && (
                    <div className="weekly-brief-ops-box">
                      <div className="weekly-brief-trend">
                        <div className="weekly-brief-trend-top">
                          <strong>{modalSummary.weekLabel || modalSummary.weekStart} · 本周热点与选题风向</strong>
                          <Button type="button" size="xs" variant="outline" onClick={() => {
                            try { pageStore?.('topics.partition')?.write?.('选题') } catch {}
                            setDetailModalRunId('')
                            if (typeof window !== 'undefined') window.location.hash = '#topics'
                          }}>
                            去选题中台查看<ArrowUpRight size={12}/>
                          </Button>
                        </div>
                        <p>{sanitizeTopicWording(modalSummary.trendOverview || '')}</p>
                        {Array.isArray(modalSummary.hotKeywords) && modalSummary.hotKeywords.length > 0 && (
                          <div className="weekly-brief-hot-tags">
                            {modalSummary.hotKeywords.map(kw => <span key={kw} className="topic-keyword-chip">#{kw}</span>)}
                          </div>
                        )}
                      </div>

                      <div className="weekly-brief-proposals">
                        {(modalSummary.proposals || []).map(prop => {
                          const isAdopted = Boolean(prop.adoptedTopicId)
                          return (
                            <div key={prop.id} className={'weekly-brief-proposal-card' + (isAdopted ? ' is-adopted' : '')}>
                              <div className="weekly-brief-prop-head">
                                <div className="weekly-brief-prop-badges">
                                  {prop.track === 'deal_match' && prop.matchedDeal?.client ? (
                                    <span className="weekly-brief-track-badge is-deal">商单匹配 · {prop.matchedDeal.client}</span>
                                  ) : (
                                    <span className="weekly-brief-track-badge">常规自媒体</span>
                                  )}
                                  {(prop.typeTags || []).map(t => <span key={t} className="topic-type-chip">{t}</span>)}
                                  {isAdopted && <span className="weekly-brief-adopted-chip"><Check size={11}/>已入选题库</span>}
                                </div>
                                {!isAdopted && (
                                  <Button type="button" size="xs"
                                    disabled={adoptingPropId === prop.id}
                                    onClick={() => void adoptSummaryProposalFromOps(modalSummary.id, prop.id)}>
                                    <Check size={12}/>{adoptingPropId === prop.id ? '采纳中…' : '采纳进选题库'}
                                  </Button>
                                )}
                              </div>
                              <h4>{sanitizeTopicWording(prop.title)}</h4>
                              {prop.angle && <p className="weekly-brief-prop-angle"><strong>切入角度：</strong>{sanitizeTopicWording(prop.angle)}</p>}
                              <p className="weekly-brief-prop-desc">{sanitizeTopicWording(prop.description)}</p>
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  )}

                  {/* 渠道与入库状态筛选栏 */}
                  {!isSummaryModalRun && (
                  <div className="ops-run-modal-filters">
                    <div className="ops-run-modal-pills" role="group" aria-label="按渠道筛选">
                      <button
                        type="button"
                        className={'ops-run-filter-pill' + (detailChannelFilter === 'all' ? ' is-active' : '')}
                        onClick={() => setDetailChannelFilter('all')}
                      >
                        全部渠道 ({allFetchedItems.length})
                      </button>
                      {mChannels.map(ch => (
                        <button
                          key={ch.channelKey}
                          type="button"
                          className={'ops-run-filter-pill' + (detailChannelFilter === ch.channelKey ? ' is-active' : '')}
                          onClick={() => setDetailChannelFilter(ch.channelKey)}
                        >
                          <i className={'ops-lamp-dot ' + (ch.hasError ? 'is-red' : 'is-green')} aria-hidden="true"/>
                          <span>{ch.pLabel}{ch.accountName ? `（${ch.accountName}）` : ''}</span>
                        </button>
                      ))}
                    </div>

                    {dupItemsCount > 0 && addedItemsCount > 0 && (
                      <div className="ops-run-modal-pills">
                        <button type="button"
                          className={'ops-run-filter-pill' + (detailMatchFilter === 'all' ? ' is-active' : '')}
                          onClick={() => setDetailMatchFilter('all')}>
                          全部 ({platScopedItems.length})
                        </button>
                        <button type="button"
                          className={'ops-run-filter-pill' + (detailMatchFilter === 'added' ? ' is-active' : '')}
                          onClick={() => setDetailMatchFilter('added')}>
                          新增入库 ({addedItemsCount})
                        </button>
                        <button type="button"
                          className={'ops-run-filter-pill' + (detailMatchFilter === 'duplicate' ? ' is-active' : '')}
                          onClick={() => setDetailMatchFilter('duplicate')}>
                          库内已有 ({dupItemsCount})
                        </button>
                      </div>
                    )}
                  </div>
                  )}

                  {/* 细分关键词/刷流步骤明细（可按需展开） */}
                  {visibleSubRows.length > 0 && (
                    <details className="ops-run-subrows-details" open={allFetchedItems.length === 0}>
                      <summary>
                        渠道执行细分明细（共 {visibleSubRows.length} 项步骤）
                      </summary>
                      <div className="ops-run-subrows-list numeric">
                        {visibleSubRows.map((sr, i) => {
                          const srErr = sr.status !== 'ok' || Boolean(sr.error)
                          return (
                            <div key={i} className={'ops-run-subrow-item' + (srErr ? ' is-err' : '')}>
                              <span>
                                <strong>{PLATFORM_NAMES[sr.platform] || sr.platform}</strong>
                                {sr.keyword ? ` · 「${sr.keyword}」` : ''}
                              </span>
                              <span>
                                {srErr ? (sr.error || statusLabel(sr.status)) : `扫描 ${sr.found ?? 0} · 达标 ${sr.aboveThreshold ?? 0}`}
                              </span>
                            </div>
                          )
                        })}
                      </div>
                    </details>
                  )}

                  {/* 抓取到的视频/图文卡片列表（参考库同款样式） */}
                  <div className="ops-run-topics-scroll">
                    {runTopicsState.loading ? (
                      <div className="ops-clean-empty">正在读取本次抓取的视频与图文列表…</div>
                    ) : runTopicsState.error ? (
                      <div className="ops-clean-empty">{runTopicsState.error}</div>
                    ) : visibleTopicCards.length === 0 ? (
                      <div className="ops-clean-empty">
                        {detailModalRun.hasError
                          ? (detailModalRun.errorSummary || '本次运行遇到异常，未产生新的入库记录')
                          : '本次抓取暂无符合筛选条件的入库视频记录'}
                      </div>
                    ) : (
                      <div className="topic-feed ops-run-topic-feed">
                        {visibleTopicCards.map(item => {
                          const likesText = item.likesLabel || formatLikes(item.likes)
                          const weeklyKeywords = meaningfulWeeklyKeywords(item)
                          const cardMembers = topicMemberNames(item)
                          const cardTypeTags = displayCardTypeTags(item.typeTags)
                          const displayTitle = resolveDisplayTopicTitle(item) || cleanScrapedTitleNoise(item.sourceDescription || '').slice(0, 60) || '无标题参考内容'
                          const aiSummary = resolveTopicAiSummary(item)
                          const rawRecText = sanitizeTopicWording(item.recommendations?.[0]?.text || '')
                          const summaryLine = aiSummary
                            || cleanScrapedTitleNoise(item.sourceDescription || '')
                            || (!isGenericSystemRecommendationText(rawRecText, item) ? rawRecText : '')
                          const isDup = item.runMatchType === 'duplicate'
                          const playable = isPlayableTopicMedia(item)

                          return (
                            <Card key={item.id} className="topic-row panel ops-run-topic-card">
                              <RunTopicThumb item={item} onPlay={target => setPreviewPlayingItem(target)}/>

                              <div className="topic-row-main">
                                <div className="topic-row-meta">
                                  <span className={'ops-run-match-chip ' + (isDup ? 'is-dup' : 'is-added')}>
                                    {isSummaryModalRun ? (isDup ? '参与分析' : '提案引用') : (isDup ? '库内已有' : '新增入库')}
                                  </span>
                                  <MemberAvatarGroup
                                    names={cardMembers.length ? cardMembers : ['未知']}
                                    avatarClassName="topic-avatar"
                                    className="topic-owner-chip"
                                    titlePrefix="推荐人："
                                  />
                                  <span className="topic-platform-chip">{sourceLabel(item.url, item)}</span>
                                  <span className="topic-stat-chip">来源：{topicSourceOriginLabel(item)}</span>
                                  {item.sourceAuthor && <span className="topic-author-chip">@{String(item.sourceAuthor).replace(/^@+/, '')}</span>}
                                  {likesText && <span className="topic-stat-chip is-hot-likes">{isOpenSourceTopic(item) ? <Star size={11}/> : <Heart size={11}/>}{likesText}</span>}
                                  {cardTypeTags.map(t => <span key={t} className="topic-type-chip">{t}</span>)}
                                  {weeklyKeywords.slice(0, 2).map(kw => <span key={kw} className="topic-keyword-chip">关键词：{kw}</span>)}
                                </div>

                                <h3 className="topic-row-title">{displayTitle}</h3>

                                {summaryLine && <p className={aiSummary ? 'topic-row-long is-clamped' : 'topic-row-summary'}>{summaryLine}</p>}

                                <div className="topic-row-foot">
                                  {item.url ? (
                                    <OriginalTopicLink className="topic-row-link" item={item}>
                                      <Link2 size={12}/><span>打开原帖</span><ArrowUpRight size={12}/>
                                    </OriginalTopicLink>
                                  ) : <span className="topic-row-link">无原帖外链</span>}
                                </div>
                              </div>

                              <div className="topic-row-side">
                                {playable && (
                                  <button type="button" className="topic-side-btn" onClick={() => setPreviewPlayingItem(item)}>
                                    <Play size={13}/>预览视频
                                  </button>
                                )}
                                <button type="button" className="topic-side-btn is-convert" onClick={jumpToReferenceLibrary}>
                                  <ArrowUpRight size={13}/>去参考库
                                </button>
                              </div>
                            </Card>
                          )
                        })}
                      </div>
                    )}
                  </div>
                </>
              )
            })()}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* 弹窗 E：在运行记录详情内直接预览播放抓取到的视频 */}
      <Dialog.Root open={Boolean(previewPlayingItem)} onOpenChange={open => { if (!open) setPreviewPlayingItem(null) }}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay topic-player-overlay"/>
          <Dialog.Content className="topic-player-dialog" aria-describedby={undefined}>
            {previewPlayingItem && (
              <div className="topic-player-layout">
                <div className="topic-player-stage">
                  <TopicPlayer
                    key={previewPlayingItem.id}
                    item={previewPlayingItem}
                    cache={runMediaCacheRef}
                  />
                </div>
                <aside className="topic-player-sidebar">
                  <div className="topic-player-side-head">
                    <div>
                      <Dialog.Title>{resolveDisplayTopicTitle(previewPlayingItem) || '抓取视频预览'}</Dialog.Title>
                      <div className="topic-player-stats">
                        <span>{resolveTopicCardOwnerDisplay(previewPlayingItem)}</span>
                        <span>{sourceLabel(previewPlayingItem.url, previewPlayingItem)}</span>
                        {previewPlayingItem.sourceAuthor && <span>@{String(previewPlayingItem.sourceAuthor).replace(/^@+/, '')}</span>}
                        {(previewPlayingItem.likesLabel || formatLikes(previewPlayingItem.likes)) && (
                          <span>{isOpenSourceTopic(previewPlayingItem) ? <Star size={12}/> : <Heart size={12}/>}{previewPlayingItem.likesLabel || formatLikes(previewPlayingItem.likes)}</span>
                        )}
                      </div>
                    </div>
                    <Dialog.Close className="topic-player-side-close" aria-label="关闭播放窗"><X size={17}/></Dialog.Close>
                  </div>
                  <div className="topic-player-side-toolbar">
                    <OriginalTopicLink item={previewPlayingItem} className="topic-player-tool-btn">
                      原帖<ArrowUpRight size={13}/>
                    </OriginalTopicLink>
                    <button type="button" className="topic-player-tool-btn is-accent" onClick={() => { setPreviewPlayingItem(null); jumpToReferenceLibrary() }}>
                      在参考库操作<ArrowUpRight size={13}/>
                    </button>
                  </div>
                </aside>
              </div>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* 弹窗 C：纯内存用完即焚远程隔空扫码 */}
      {active && qrModal && (
        <div className="ops-qr-backdrop" role="dialog" aria-modal="true" aria-label={`隔空扫码 · ${qrModal.title}`}
          onClick={e => { if (e.target === e.currentTarget) void closeAndBurnQrModal() }}>
          <div className="ops-qr-dialog" ref={qrDialogRef}>
            <div className="ops-qr-head">
              <div className="ops-qr-head-main">
                <div className="ops-qr-title-row">
                  <QrCode size={16}/>
                  <strong>隔空扫码 · {qrModal.title}</strong>
                  {qrModal.accountName && <span className="ops-qr-acc-sub">{qrModal.accountName}</span>}
                </div>
                <small className="ops-qr-burn-tag">
                  纯内存截取 · 关闭弹窗或满 3 分钟立即销毁
                </small>
              </div>
              <button type="button" className="ops-qr-close-btn" onClick={() => void closeAndBurnQrModal()} aria-label="关闭并销毁截图">
                <X size={16}/>
              </button>
            </div>

            <div className="ops-qr-body">
              {qrSnapshot?.available && qrSnapshot.commandId === qrModal.commandId && qrSnapshot.imageDataUrl ? (
                <div className="ops-qr-preview-wrap">
                  <img
                    src={qrSnapshot.imageDataUrl}
                    alt={`${qrModal.title} 远程登录截图`}
                    className="ops-qr-image"
                    onLoad={e => {
                      const valid = e.currentTarget.naturalWidth > 0 && e.currentTarget.naturalHeight > 0
                      setQrImageDecoded(valid)
                      if (!valid) {
                        setQrSnapshot(null)
                        qrSnapshotRef.current = null
                        qrCaptureErrorRef.current = '远程二维码截图尺寸异常，请点击「刷新二维码」重试'
                        setQrCaptureError(qrCaptureErrorRef.current)
                      }
                    }}
                    onError={() => {
                      setQrImageDecoded(false)
                      setQrSnapshot(null)
                      qrSnapshotRef.current = null
                      qrCaptureErrorRef.current = '远程二维码图片解码失败，请点击「刷新二维码」重试'
                      setQrCaptureError(qrCaptureErrorRef.current)
                    }}
                  />
                  <small className="ops-qr-time numeric">
                    截取于 {formatMonitorTime(qrSnapshot.capturedAt, true)} · 手机扫码确认登录后点击「我已扫码，立即核验」
                  </small>
                </div>
              ) : qrCaptureError ? (
                <div className="ops-qr-waiting is-error" role="alert">
                  <AlertTriangle size={22}/>
                  <strong>{qrCaptureError}</strong>
                  <small>点击左下角「刷新二维码」可重新向 Mac mini 请求实时画面。</small>
                </div>
              ) : qrFeedback ? null : (
                <div className="ops-qr-waiting">
                  <RefreshCw size={22} className="spin"/>
                  {qrWaitStage === 'queued_busy' ? (
                    <>
                      <strong>Mac mini 正在执行抓取任务，扫码请求已排队等待…</strong>
                      <small>当前抓取完成后节点将自动认领并回传二维码画面，也可随时关闭取消。</small>
                    </>
                  ) : qrWaitStage === 'queued_offline' ? (
                    <>
                      <strong>Mac mini 当前离线或未连接，等待节点响应中…</strong>
                      <small>若 32 秒内节点未上线认领将自动终止并撤销本次请求。</small>
                    </>
                  ) : (
                    <>
                      <strong>正在唤醒 Mac mini 对应小号窗口并纯内存截取画面…</strong>
                      <small>约 2～5 秒自动回传二维码（最长等待 32 秒）。</small>
                    </>
                  )}
                </div>
              )}

              {qrFeedback && (
                <div className={'ops-qr-feedback' + (qrFeedback.includes('核验通过') || qrFeedback.includes('恢复正常') ? ' is-ok' : '')} role="status">
                  {qrFeedback}
                </div>
              )}

              <label className="ops-qr-auto-catchup">
                <input type="checkbox" checked={qrAutoCatchup} onChange={e => setQrAutoCatchup(e.target.checked)}/>
                <span>核验通过后自动派发一次该平台补抓任务</span>
              </label>
            </div>

            <div className="ops-qr-foot">
              <Button type="button" size="sm" variant="outline"
                disabled={Boolean(cmdBusyKey) || qrVerifying}
                onClick={() => void requestQrCapture(qrModal)}>
                <RefreshCw size={13} className={cmdBusyKey === `qr:${qrModal.platform}:${qrModal.slot}` ? 'spin' : ''}/>
                刷新二维码
              </Button>

              <div className="ops-qr-foot-right">
                <Button type="button" size="sm" variant="ghost"
                  disabled={qrVerifying}
                  onClick={() => void closeAndBurnQrModal()}>
                  关闭
                </Button>
                <Button type="button" size="sm"
                  disabled={qrVerifying || !qrImageDecoded || !qrSnapshot?.available || qrSnapshot.commandId !== qrModal.commandId}
                  onClick={() => void verifyScannedQrLogin()}>
                  <Check size={13}/>
                  {qrVerifying ? '核验中…' : '我已扫码，立即核验'}
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}
