import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

export function formatElapsedTimer(startedAt, nowMs = Date.now()) {
  const startMs = Date.parse(startedAt)
  if (!Number.isFinite(startMs)) return '00:00'
  const sec = Math.max(0, Math.floor((nowMs - startMs) / 1000))
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  const mm = String(m).padStart(2, '0')
  const ss = String(s).padStart(2, '0')
  return h > 0 ? `${String(h).padStart(2, '0')}:${mm}:${ss}` : `${mm}:${ss}`
}

export function formatClockHm(iso, includeSec = false) {
  if (!iso) return ''
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return ''
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    ...(includeSec ? { second: '2-digit' } : {}),
    hourCycle: 'h23',
  }).format(new Date(ms))
}

export function hasPendingUnappliedReviews(meeting) {
  if (!meeting || meeting.status !== 'analyzed') return false
  const list = Array.isArray(meeting.topicReviews) ? meeting.topicReviews : []
  return list.some(r => (r.suggestedDecision || r.suggestedNote) && !r.appliedAt)
}

export function useTopicMeetingsState({ user, active, recordsPage, onOpenTopics, refreshAuth, onTopicsUpdated, onNotify }) {
  const [meetingsState, setMeetingsState] = useState({ revision: 0, activeMeetingId: '', items: [] })
  const [readStatus, setReadStatus] = useState('loading')
  const [dialogOpen, setDialogOpen] = useState(false)
  const [selectedMeetingId, setSelectedMeetingId] = useState('')
  const [creatingNew, setCreatingNew] = useState(false)
  const [pendingPromote, setPendingPromote] = useState(null)
  const [pendingOpenTopicId, setPendingOpenTopicId] = useState('')
  const [lastAppliedTopics, setLastAppliedTopics] = useState(null)
  const revRef = useRef(-1)
  const inflightFetchRef = useRef(null)
  const lastAutoFocusKeyRef = useRef('')
  const openerElementRef = useRef(null)
  const suppressRestoreFocusRef = useRef(false)
  const callbacksRef = useRef({ refreshAuth, onTopicsUpdated, onNotify, onOpenTopics })
  callbacksRef.current = { refreshAuth, onTopicsUpdated, onNotify, onOpenTopics }

  // 账号切换时重置状态
  useEffect(() => {
    revRef.current = -1
    lastAutoFocusKeyRef.current = ''
    setReadStatus('loading')
    setMeetingsState({ revision: 0, activeMeetingId: '', items: [] })
    setDialogOpen(false)
    setSelectedMeetingId('')
    setCreatingNew(false)
  }, [user?.id])

  const commitState = useCallback(payload => {
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.items)) return
    const nextRev = Number(payload.revision) || 0
    const nextActiveId = payload.activeMeetingId || (payload.items.find(m => m?.status === 'live')?.id || '')
    setMeetingsState(prev => {
      if (revRef.current === nextRev && prev.activeMeetingId === nextActiveId && prev.items.length === payload.items.length) {
        return prev
      }
      return {
        revision: nextRev,
        activeMeetingId: nextActiveId,
        items: payload.items,
      }
    })
    revRef.current = nextRev
  }, [])

  const fetchMeetings = useCallback(async ({ force = false, signal = null } = {}) => {
    if (!user?.id) return null
    if (inflightFetchRef.current && !force) return inflightFetchRef.current
    const query = !force && revRef.current >= 0
      ? `/api/workbench?topicMeetings=1&sinceRevision=${revRef.current}`
      : '/api/workbench?topicMeetings=1'
    const run = (async () => {
      try {
        const res = await fetch(query, signal ? { signal } : undefined)
        if (res.status === 401) {
          await callbacksRef.current.refreshAuth?.()
          return null
        }
        const json = await res.json().catch(() => null)
        if (signal?.aborted) return null
        if (!res.ok || !json) throw new Error('读取会议记录失败')
        setReadStatus('ready')
        if (json.unchanged) return null
        commitState(json)
        return json
      } catch {
        if (!signal?.aborted) setReadStatus('error')
        return null
      } finally {
        if (inflightFetchRef.current === run) inflightFetchRef.current = null
      }
    })()
    inflightFetchRef.current = run
    return run
  }, [user?.id, commitState])

  const activeMeeting = useMemo(
    () => meetingsState.items.find(m => m && m.status === 'live') || null,
    [meetingsState.items],
  )
  const hasAnalyzing = useMemo(
    () => meetingsState.items.some(m => m && m.status === 'analyzing'),
    [meetingsState.items],
  )
  const latestMeeting = meetingsState.items[0] || null

  // 切入选题中台、会议记录或打开弹窗时立即同步
  useEffect(() => {
    if (!user?.id || (!active && !dialogOpen)) return
    const ctrl = new AbortController()
    void fetchMeetings({ signal: ctrl.signal, force: true })
    return () => ctrl.abort()
  }, [user?.id, active, dialogOpen, recordsPage, fetchMeetings])

  // 开会中、后台分析中或弹窗打开时每 2.6 秒轻量轮询版本号，平时不轮询
  const shouldFastPoll = Boolean(user?.id && (active || dialogOpen) && (activeMeeting || hasAnalyzing || dialogOpen || recordsPage))
  useEffect(() => {
    if (!shouldFastPoll) return
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return
      void fetchMeetings()
    }, 2600)
    const onVis = () => {
      if (typeof document !== 'undefined' && !document.hidden) void fetchMeetings()
    }
    document.addEventListener('visibilitychange', onVis)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [shouldFastPoll, fetchMeetings])

  const postMeetingAction = useCallback(async (action, input = {}) => {
    const res = await fetch('/api/workbench', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, input }),
    })
    if (res.status === 401) {
      await callbacksRef.current.refreshAuth?.()
      throw new Error('登录状态已过期，请重新登录')
    }
    const payload = await res.json().catch(() => ({}))
    if (!res.ok) {
      throw new Error(payload?.error || '操作未能完成，请重试')
    }
    if (Array.isArray(payload?.items)) {
      commitState(payload)
    }
    if (payload?.topics && Array.isArray(payload.topics.items)) {
      setLastAppliedTopics(payload.topics)
      callbacksRef.current.onTopicsUpdated?.(payload.topics)
    }
    return payload
  }, [commitState])

  const openDialog = useCallback((targetId = '', triggerEl = null) => {
    if (typeof document !== 'undefined') {
      const candidate = triggerEl instanceof HTMLElement ? triggerEl : document.activeElement
      if (candidate instanceof HTMLElement && candidate !== document.body) {
        openerElementRef.current = candidate
      }
    }
    suppressRestoreFocusRef.current = false
    setCreatingNew(false)
    if (targetId) {
      setSelectedMeetingId(targetId)
    } else if (activeMeeting) {
      setSelectedMeetingId(activeMeeting.id)
    } else if (latestMeeting) {
      setSelectedMeetingId(latestMeeting.id)
    } else {
      setCreatingNew(true)
    }
    setDialogOpen(true)
  }, [activeMeeting, latestMeeting])

  const startMeeting = useCallback(async (title = '') => {
    const res = await postMeetingAction('topicMeetings.start', { title })
    lastAutoFocusKeyRef.current = ''
    setCreatingNew(false)
    if (res?.meeting?.id) setSelectedMeetingId(res.meeting.id)
    callbacksRef.current.onNotify?.(res?.alreadyLive ? '已接入当前正在进行的选题会' : '已开启选题会记录')
    return res
  }, [postMeetingAction])

  const claimPresenter = useCallback(async (meetingId = '') => {
    const res = await postMeetingAction('topicMeetings.claimPresenter', { meetingId })
    lastAutoFocusKeyRef.current = ''
    callbacksRef.current.onNotify?.('已切换为当前投屏主讲')
    return res
  }, [postMeetingAction])

  const focusTopic = useCallback(async (topicItem, trigger = 'detail', options = {}) => {
    if (!topicItem?.id || !user?.id) return null
    if (!activeMeeting || activeMeeting.status !== 'live') return null
    if (trigger !== 'manual' && activeMeeting.presenterId !== user.id) return null

    const dedupeKey = `${activeMeeting.id}:${user.id}:${activeMeeting.currentTopicId || ''}:${topicItem.id}`
    if (trigger !== 'manual' && (activeMeeting.currentTopicId === topicItem.id || lastAutoFocusKeyRef.current === dedupeKey)) {
      return null
    }
    lastAutoFocusKeyRef.current = dedupeKey
    try {
      const res = await postMeetingAction('topicMeetings.focusTopic', {
        meetingId: activeMeeting.id,
        topicId: topicItem.id,
        topicTitle: topicItem.title || topicItem.description?.slice(0, 48) || '',
        topicCategory: topicItem.category || '参考',
        topicUrl: topicItem.url || '',
        trigger,
        claimPresenter: Boolean(options.claimPresenter),
      })
      if (trigger === 'manual' && !res?.ignored) {
        callbacksRef.current.onNotify?.('已将该条内容记为当前讨论')
      }
      return res
    } catch (err) {
      lastAutoFocusKeyRef.current = ''
      if (trigger === 'manual') callbacksRef.current.onNotify?.(err.message, true)
      return null
    }
  }, [activeMeeting, user?.id, postMeetingAction])

  const pauseTopic = useCallback(async (meetingId = '') => {
    const res = await postMeetingAction('topicMeetings.pauseTopic', { meetingId })
    lastAutoFocusKeyRef.current = ''
    return res
  }, [postMeetingAction])

  const removeSegment = useCallback(async (meetingId, segmentId) => {
    return await postMeetingAction('topicMeetings.removeSegment', { meetingId, segmentId })
  }, [postMeetingAction])

  const endMeeting = useCallback(async (meetingId = '') => {
    const res = await postMeetingAction('topicMeetings.end', { meetingId })
    lastAutoFocusKeyRef.current = ''
    if (res?.meeting?.id) setSelectedMeetingId(res.meeting.id)
    callbacksRef.current.onNotify?.('已结束本次选题会，可关联飞书妙记后台提炼结论')
    return res
  }, [postMeetingAction])

  const deleteMeeting = useCallback(async meetingId => {
    const res = await postMeetingAction('topicMeetings.delete', { meetingId })
    const remaining = res?.items || []
    if (selectedMeetingId === meetingId) {
      setSelectedMeetingId(remaining[0]?.id || '')
      if (!remaining.length) setCreatingNew(true)
    }
    callbacksRef.current.onNotify?.('已删除该场选题会记录')
    return res
  }, [postMeetingAction, selectedMeetingId])

  const discoverFeishu = useCallback(async meetingId => {
    return await postMeetingAction('topicMeetings.discoverFeishu', { meetingId })
  }, [postMeetingAction])

  const analyzeMeeting = useCallback(async ({ meetingId, minuteUrl, manualTranscript, skipAi = false }) => {
    const res = await postMeetingAction('topicMeetings.analyze', {
      meetingId,
      minuteUrl,
      manualTranscript,
      skipAi,
    })
    return res
  }, [postMeetingAction])

  const cancelAnalysis = useCallback(async meetingId => {
    return await postMeetingAction('topicMeetings.cancelAnalysis', { meetingId })
  }, [postMeetingAction])

  const refreshMediaUrl = useCallback(async meetingId => {
    return await postMeetingAction('topicMeetings.refreshMedia', { meetingId })
  }, [postMeetingAction])

  const saveDraft = useCallback(async ({ meetingId, title, items }) => {
    return await postMeetingAction('topicMeetings.saveDraft', { meetingId, title, items })
  }, [postMeetingAction])

  const applyDecisions = useCallback(async ({ meetingId, items }) => {
    const res = await postMeetingAction('topicMeetings.applyDecisions', { meetingId, items })
    callbacksRef.current.onNotify?.(`已将 ${res.updatedCount || 0} 条选题会结论写回卡片`)
    return res
  }, [postMeetingAction])

  const requestPromoteTopic = useCallback((topicId, meetingNote = '') => {
    callbacksRef.current.onOpenTopics?.()
    suppressRestoreFocusRef.current = true
    setDialogOpen(false)
    setPendingPromote({ topicId, meetingNote, ts: Date.now() })
  }, [])

  const consumePendingPromote = useCallback(() => {
    setPendingPromote(null)
  }, [])

  const requestOpenTopicDetail = useCallback(topicId => {
    callbacksRef.current.onOpenTopics?.()
    suppressRestoreFocusRef.current = true
    setDialogOpen(false)
    setPendingOpenTopicId(topicId)
  }, [])

  const consumePendingOpenTopic = useCallback(() => {
    setPendingOpenTopicId('')
  }, [])

  return {
    readStatus,
    meetings: meetingsState.items,
    revision: meetingsState.revision,
    activeMeeting,
    latestMeeting,
    hasAnalyzing,
    dialogOpen,
    setDialogOpen,
    openDialog,
    selectedMeetingId,
    setSelectedMeetingId,
    creatingNew,
    setCreatingNew,
    fetchMeetings,
    startMeeting,
    claimPresenter,
    focusTopic,
    pauseTopic,
    removeSegment,
    endMeeting,
    deleteMeeting,
    discoverFeishu,
    analyzeMeeting,
    cancelAnalysis,
    refreshMediaUrl,
    saveDraft,
    applyDecisions,
    openerElementRef,
    suppressRestoreFocusRef,
    pendingPromote,
    requestPromoteTopic,
    consumePendingPromote,
    pendingOpenTopicId,
    requestOpenTopicDetail,
    consumePendingOpenTopic,
    lastAppliedTopics,
  }
}
