import React, { useEffect, useMemo, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import {
  ArrowUpRight,
  Check,
  Clock,
  FolderPlus,
  Mic,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Search,
  Square,
  Trash2,
  Tv,
  X,
} from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { Alert, Checkbox, Field, Input, Select, Textarea } from './components/ui/controls.jsx'
import { topicDecisions } from './model.js'
import {
  formatClockHm,
  formatElapsedTimer,
  hasPendingUnappliedReviews,
} from './topic-meetings-state.js'
import './topic-meeting.css'

function isComposingEnter(event) {
  if (event.key !== 'Enter') return false
  return Boolean(event.nativeEvent?.isComposing || event.isComposing || event.keyCode === 229)
}

function defaultTitlePlaceholder() {
  const fmt = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: 'numeric',
    day: 'numeric',
  }).format(new Date())
  return `${fmt} 选题会`
}

function formatOffsetLabel(secRaw) {
  const sec = Math.max(0, Math.round(Number(secRaw) || 0))
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  const mm = String(m).padStart(2, '0')
  const ss = String(s).padStart(2, '0')
  return h > 0 ? `${String(h).padStart(2, '0')}:${mm}:${ss}` : `${mm}:${ss}`
}

function formatDurationShort(secRaw) {
  const sec = Math.max(1, Math.round(Number(secRaw) || 0))
  if (sec < 60) return `${sec}秒`
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return s > 0 ? `${m}分${s}秒` : `${m}分钟`
}

function statusPillInfo(meeting) {
  if (!meeting) return { label: '', tone: 'muted' }
  if (meeting.status === 'live') return { label: '进行中', tone: 'live' }
  if (meeting.status === 'analyzing') return { label: '后台分析中', tone: 'info' }
  if (meeting.status === 'analysis_failed') return { label: '待重试分析', tone: 'danger' }
  if (meeting.status === 'analyzed') {
    return hasPendingUnappliedReviews(meeting)
      ? { label: '待回填结论', tone: 'warning' }
      : { label: '已归档', tone: 'success' }
  }
  return { label: '待关联妙记', tone: 'muted' }
}

export function TopicMeetingTopbarControl({ user, meetingState }) {
  const { activeMeeting, latestMeeting, hasAnalyzing, openDialog, claimPresenter } = meetingState
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [claiming, setClaiming] = useState(false)

  useEffect(() => {
    if (!activeMeeting) return
    setNowMs(Date.now())
    const timer = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [activeMeeting?.id, activeMeeting?.startedAt])

  if (!user) return null

  if (activeMeeting) {
    const isMePresenting = activeMeeting.presenterId === user.id
    const currentSeg = activeMeeting.currentTopicId
      ? [...(activeMeeting.segments || [])].reverse().find(s => s.topicId === activeMeeting.currentTopicId && !s.endedAt)
      : null
    const timerText = formatElapsedTimer(activeMeeting.startedAt, nowMs)
    const presenterShort = isMePresenting ? '我投屏' : `${activeMeeting.presenterName || '同事'}投屏`

    async function handleQuickClaim(event) {
      event.stopPropagation()
      if (claiming) return
      setClaiming(true)
      try {
        await claimPresenter(activeMeeting.id)
      } catch {
        openDialog(activeMeeting.id, event.currentTarget)
      } finally {
        setClaiming(false)
      }
    }

    return (
      <>
        {/* 桌面端宽屏展示完整红点计时与投屏接力胶囊 */}
        <div className="topbar-meeting-live-group" role="group" aria-label="进行中的选题会">
          <button
            type="button"
            className="topbar-meeting-live-trigger"
            onClick={e => openDialog(activeMeeting.id, e.currentTarget)}
            title={currentSeg ? `${presenterShort} · 正在讲：${currentSeg.topicTitle}` : `${presenterShort} · 点击打开选题会记录`}
          >
            <span className="tm-live-dot" aria-hidden="true"/>
            <span className="tm-live-clock">{timerText}</span>
            <span className="tm-live-summary">
              {presenterShort}
              {currentSeg?.topicTitle ? ` · ${currentSeg.topicTitle}` : ''}
            </span>
          </button>
          {!isMePresenting && (
            <button
              type="button"
              className="topbar-meeting-claim-btn"
              disabled={claiming}
              onClick={handleQuickClaim}
              title="接管电视投屏记录权，接下来你点开的视频将自动记入时间轴"
            >
              <Tv size={13}/>
              <span>{claiming ? '切换中' : '切我投屏'}</span>
            </button>
          )}
        </div>

        {/* 手机窄屏顶栏仅保留 32×32 纯图标红点入口，避免挤压页面标题与左上角品牌图标；计时与「切我投屏」放在选题列表顶部的通栏条 */}
        <button
          type="button"
          className="topbar-meeting-mobile-live-btn"
          aria-label={`选题会进行中 ${timerText}`}
          title={`${presenterShort} · 点击查看选题会记录`}
          onClick={e => openDialog(activeMeeting.id, e.currentTarget)}
        >
          <Mic size={15}/>
          <span className="tm-mobile-live-corner-dot" aria-hidden="true"/>
        </button>
      </>
    )
  }

  const pendingReview = hasPendingUnappliedReviews(latestMeeting)
  const pendingFeishu = latestMeeting?.status === 'ended' && (latestMeeting.segments?.length || 0) > 0

  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="topbar-meeting-btn"
      onClick={e => openDialog('', e.currentTarget)}
      aria-label="会议记录"
      title={hasAnalyzing ? '会议记录后台分析中' : pendingReview ? '选题会分析已完成，待确认写回结论' : '会议记录'}
    >
      {hasAnalyzing ? <RefreshCw size={15} className="spin"/> : <Mic size={15}/>}
      <span className="topbar-meeting-label">
        {hasAnalyzing ? '分析中' : '会议记录'}
      </span>
      {(pendingReview || pendingFeishu) && !hasAnalyzing && (
        <i
          className={'tm-topbar-dot' + (pendingReview ? ' is-ready' : '')}
          aria-hidden="true"
        />
      )}
    </Button>
  )
}

export function TopicMeetingMobileBanner({ user, meetingState }) {
  const activeMeeting = meetingState?.activeMeeting
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [claiming, setClaiming] = useState(false)

  useEffect(() => {
    if (!activeMeeting || activeMeeting.status !== 'live') return
    setNowMs(Date.now())
    const timer = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [activeMeeting?.id, activeMeeting?.status, activeMeeting?.startedAt])

  if (!user || !activeMeeting || activeMeeting.status !== 'live') return null

  const isMePresenting = activeMeeting.presenterId === user.id
  const currentSeg = activeMeeting.currentTopicId
    ? [...(activeMeeting.segments || [])].reverse().find(s => s.topicId === activeMeeting.currentTopicId && !s.endedAt)
    : null
  const timerText = formatElapsedTimer(activeMeeting.startedAt, nowMs)
  const presenterShort = isMePresenting ? '我正在投屏' : `${activeMeeting.presenterName || '同事'}投屏`

  async function handleMobileClaim() {
    if (claiming) return
    setClaiming(true)
    try {
      await meetingState.claimPresenter(activeMeeting.id)
    } catch {
      meetingState.openDialog(activeMeeting.id)
    } finally {
      setClaiming(false)
    }
  }

  return (
    <div className="tm-mobile-live-banner" role="region" aria-label="进行中的选题会状态栏">
      <button
        type="button"
        className="tm-mobile-banner-info"
        onClick={e => meetingState.openDialog(activeMeeting.id, e.currentTarget)}
      >
        <span className="tm-live-dot" aria-hidden="true"/>
        <span className="tm-live-clock">{timerText}</span>
        <span className="tm-mobile-banner-text">
          {presenterShort}
          {currentSeg?.topicTitle ? ` · ${currentSeg.topicTitle}` : ''}
        </span>
      </button>
      <div className="tm-mobile-banner-actions">
        {!isMePresenting && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={claiming}
            onClick={handleMobileClaim}
          >
            <Tv size={13}/>{claiming ? '切换中' : '切我投屏'}
          </Button>
        )}
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={e => meetingState.openDialog(activeMeeting.id, e.currentTarget)}
        >
          记录
        </Button>
      </div>
    </div>
  )
}

export default function TopicMeetingDialog({ user, meetingState }) {
  const {
    meetings,
    activeMeeting,
    dialogOpen,
    setDialogOpen,
    selectedMeetingId,
    setSelectedMeetingId,
    creatingNew,
    setCreatingNew,
    startMeeting,
    claimPresenter,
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
    requestPromoteTopic,
    requestOpenTopicDetail,
  } = meetingState

  const [newTitle, setNewTitle] = useState('')
  const [busyAction, setBusyAction] = useState('')
  const [actionError, setActionError] = useState('')
  const [nowMs, setNowMs] = useState(() => Date.now())

  const [minuteUrlInput, setMinuteUrlInput] = useState('')
  const [manualTranscriptInput, setManualTranscriptInput] = useState('')
  const [reanalyzeOpen, setReanalyzeOpen] = useState(false)
  const [discoverNotice, setDiscoverNotice] = useState('')
  const [discoverCandidates, setDiscoverCandidates] = useState([])
  const [lastSubmittedManualTx, setLastSubmittedManualTx] = useState('')

  const [draftEdits, setDraftEdits] = useState({})
  const [checkedIds, setCheckedIds] = useState(() => new Set())
  const [confirmDeleteId, setConfirmDeleteId] = useState('')
  const [seekLabel, setSeekLabel] = useState('')
  const [mediaRefreshing, setMediaRefreshing] = useState(false)
  const videoPlayerRef = useRef(null)
  const mediaRetriedForRef = useRef('')

  const currentMeeting = useMemo(() => {
    if (creatingNew) return null
    if (selectedMeetingId) {
      const hit = meetings.find(m => m.id === selectedMeetingId)
      if (hit) return hit
    }
    return activeMeeting || meetings[0] || null
  }, [creatingNew, selectedMeetingId, meetings, activeMeeting])

  useEffect(() => {
    if (!dialogOpen) {
      setActionError('')
      setConfirmDeleteId('')
      setReanalyzeOpen(false)
      setDiscoverNotice('')
      return
    }
    if (!creatingNew && !currentMeeting && !meetings.length) {
      setCreatingNew(true)
    }
  }, [dialogOpen, creatingNew, currentMeeting, meetings.length])

  useEffect(() => {
    if (!dialogOpen || currentMeeting?.status !== 'live') return
    setNowMs(Date.now())
    const timer = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [dialogOpen, currentMeeting?.id, currentMeeting?.status])

  useEffect(() => {
    setActionError('')
    setConfirmDeleteId('')
    setReanalyzeOpen(false)
    setDiscoverNotice('')
    setDiscoverCandidates([])
    setSeekLabel('')
    if (!currentMeeting) return
    setMinuteUrlInput(currentMeeting.feishu?.minuteUrl || '')
    setManualTranscriptInput('')
    const reviews = Array.isArray(currentMeeting.topicReviews) ? currentMeeting.topicReviews : []
    const nextEdits = {}
    const nextChecked = new Set()
    for (const r of reviews) {
      nextEdits[r.topicId] = {
        decision: r.suggestedDecision || '',
        note: r.suggestedNote || '',
      }
      if ((r.suggestedDecision || r.suggestedNote) && !r.appliedAt) {
        nextChecked.add(r.topicId)
      }
    }
    if (!nextChecked.size && reviews.length) {
      for (const r of reviews) {
        if (r.suggestedDecision || r.suggestedNote) nextChecked.add(r.topicId)
      }
    }
    setDraftEdits(nextEdits)
    setCheckedIds(nextChecked)
  }, [currentMeeting?.id, currentMeeting?.analyzedAt])

  function handleDialogCloseAutoFocus(event) {
    if (suppressRestoreFocusRef?.current) {
      suppressRestoreFocusRef.current = false
      return
    }
    if (typeof document === 'undefined') return
    event.preventDefault()
    const saved = openerElementRef?.current
    if (saved && saved.isConnected && saved.offsetWidth > 0 && saved.offsetHeight > 0) {
      saved.focus({ preventScroll: true })
      return
    }
    const fallback = Array.from(
      document.querySelectorAll('.topbar-meeting-mobile-live-btn, .topbar-meeting-live-trigger, .topbar-meeting-btn')
    ).find(el => el.offsetWidth > 0 && el.offsetHeight > 0)
    fallback?.focus({ preventScroll: true })
  }

  async function handleStartMeeting(event) {
    event.preventDefault()
    if (busyAction) return
    setBusyAction('start')
    setActionError('')
    try {
      await startMeeting(newTitle.trim())
      setNewTitle('')
    } catch (err) {
      setActionError(err.message)
    } finally {
      setBusyAction('')
    }
  }

  async function handleClaim() {
    if (!currentMeeting || busyAction) return
    setBusyAction('claim')
    setActionError('')
    try {
      await claimPresenter(currentMeeting.id)
    } catch (err) {
      setActionError(err.message)
    } finally {
      setBusyAction('')
    }
  }

  async function handlePauseTopic() {
    if (!currentMeeting || busyAction) return
    setBusyAction('pause')
    setActionError('')
    try {
      await pauseTopic(currentMeeting.id)
    } catch (err) {
      setActionError(err.message)
    } finally {
      setBusyAction('')
    }
  }

  async function handleEndMeeting() {
    if (!currentMeeting || busyAction) return
    setBusyAction('end')
    setActionError('')
    try {
      await endMeeting(currentMeeting.id)
    } catch (err) {
      setActionError(err.message)
    } finally {
      setBusyAction('')
    }
  }

  async function handleRemoveSegment(segmentId) {
    if (!currentMeeting || busyAction) return
    setBusyAction('seg:' + segmentId)
    setActionError('')
    try {
      await removeSegment(currentMeeting.id, segmentId)
    } catch (err) {
      setActionError(err.message)
    } finally {
      setBusyAction('')
    }
  }

  async function handleDiscoverFeishu() {
    if (!currentMeeting || busyAction) return
    setBusyAction('discover')
    setActionError('')
    setDiscoverNotice('')
    try {
      const res = await discoverFeishu(currentMeeting.id)
      const list = Array.isArray(res?.candidates) ? res.candidates : []
      setDiscoverCandidates(list)
      if (list.length === 1 && list[0].url && !minuteUrlInput.trim()) {
        setMinuteUrlInput(list[0].url)
        setDiscoverNotice(`已找到今日飞书妙记「${list[0].title}」，可直接点击开始分析。`)
      } else if (!list.length) {
        setDiscoverNotice(res?.message || '暂未检索到同日飞书妙记，请直接粘贴飞书妙记链接到上方链接框。')
      }
    } catch (err) {
      setActionError(err.message)
    } finally {
      setBusyAction('')
    }
  }

  async function handleAnalyze(event, { forceTranscriptOnly = false, skipAi = false } = {}) {
    event?.preventDefault()
    if (!currentMeeting || busyAction) return
    const urlVal = forceTranscriptOnly ? '' : minuteUrlInput.trim()
    const txVal = manualTranscriptInput.trim() || lastSubmittedManualTx
    if (!urlVal && !txVal) {
      setActionError('请粘贴飞书会议妙记链接，或展开下方粘贴会议逐字稿')
      return
    }
    if (manualTranscriptInput.trim()) {
      setLastSubmittedManualTx(manualTranscriptInput.trim())
    }
    setBusyAction('analyze')
    setActionError('')
    try {
      await analyzeMeeting({
        meetingId: currentMeeting.id,
        minuteUrl: urlVal,
        manualTranscript: txVal,
        skipAi,
      })
      setReanalyzeOpen(false)
    } catch (err) {
      setActionError(err.message)
    } finally {
      setBusyAction('')
    }
  }

  async function handleCancelAnalyzing() {
    if (!currentMeeting || busyAction) return
    setBusyAction('cancel')
    setActionError('')
    try {
      await cancelAnalysis(currentMeeting.id)
    } catch (err) {
      setActionError(err.message)
    } finally {
      setBusyAction('')
    }
  }

  async function handleFastRuleArchive() {
    if (!currentMeeting || busyAction) return
    const urlVal = currentMeeting.feishu?.minuteUrl || minuteUrlInput.trim()
    const txVal = manualTranscriptInput.trim() || lastSubmittedManualTx
    if (!urlVal && !txVal) {
      await handleCancelAnalyzing()
      return
    }
    setBusyAction('fast-archive')
    setActionError('')
    try {
      await analyzeMeeting({
        meetingId: currentMeeting.id,
        minuteUrl: urlVal,
        manualTranscript: txVal,
        skipAi: true,
      })
    } catch (err) {
      setActionError(err.message)
    } finally {
      setBusyAction('')
    }
  }

  function updateLocalReviewField(topicId, field, value) {
    setDraftEdits(prev => ({
      ...prev,
      [topicId]: {
        decision: prev[topicId]?.decision ?? '',
        note: prev[topicId]?.note ?? '',
        [field]: value,
      },
    }))
    if (value) {
      setCheckedIds(prev => {
        if (prev.has(topicId)) return prev
        const next = new Set(prev)
        next.add(topicId)
        return next
      })
    }
  }

  async function persistSingleDraft(topicId, overridePatch = null) {
    if (!currentMeeting) return
    const cur = overridePatch || draftEdits[topicId]
    if (!cur) return
    try {
      await saveDraft({
        meetingId: currentMeeting.id,
        items: [{
          topicId,
          suggestedDecision: cur.decision || '',
          suggestedNote: cur.note || '',
        }],
      })
    } catch {}
  }

  async function handleApplySelected() {
    if (!currentMeeting || busyAction) return
    const reviews = Array.isArray(currentMeeting.topicReviews) ? currentMeeting.topicReviews : []
    const payloadItems = reviews
      .filter(r => checkedIds.has(r.topicId))
      .map(r => {
        const draft = draftEdits[r.topicId] || { decision: r.suggestedDecision || '', note: r.suggestedNote || '' }
        return {
          topicId: r.topicId,
          meetingDecision: draft.decision || '',
          meetingNote: draft.note || '',
        }
      })
      .filter(item => item.meetingDecision || item.meetingNote)

    if (!payloadItems.length) {
      setActionError('请至少为一条已勾选的选题填写结论或会议备注')
      return
    }

    setBusyAction('apply')
    setActionError('')
    try {
      await applyDecisions({
        meetingId: currentMeeting.id,
        items: payloadItems,
      })
    } catch (err) {
      setActionError(err.message)
    } finally {
      setBusyAction('')
    }
  }

  async function handleDeleteConfirmed(meetingId) {
    if (busyAction) return
    setBusyAction('delete')
    setActionError('')
    try {
      await deleteMeeting(meetingId)
      setConfirmDeleteId('')
    } catch (err) {
      setActionError(err.message)
    } finally {
      setBusyAction('')
    }
  }

  function seekToSeconds(secRaw, labelText = '') {
    const sec = Math.max(0, Number(secRaw) || 0)
    const el = videoPlayerRef.current
    if (el) {
      try {
        el.currentTime = sec
        el.play().catch(() => {})
        el.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
        setSeekLabel(`已跳转至 ${formatOffsetLabel(sec)}${labelText ? ` · ${labelText}` : ''}`)
        return
      } catch {}
    }
    if (currentMeeting?.feishu?.minuteUrl) {
      window.open(currentMeeting.feishu.minuteUrl, '_blank', 'noopener,noreferrer')
    }
  }

  async function handleMediaError() {
    if (!currentMeeting?.feishu?.minuteToken || mediaRefreshing) return
    if (mediaRetriedForRef.current === currentMeeting.id) return
    mediaRetriedForRef.current = currentMeeting.id
    setMediaRefreshing(true)
    try {
      await refreshMediaUrl(currentMeeting.id)
    } catch {}
    finally {
      setMediaRefreshing(false)
    }
  }

  const isLive = currentMeeting?.status === 'live'
  const isMePresenter = Boolean(isLive && user && currentMeeting?.presenterId === user.id)
  const segments = Array.isArray(currentMeeting?.segments) ? currentMeeting.segments : []
  const reviews = Array.isArray(currentMeeting?.topicReviews) ? currentMeeting.topicReviews : []
  const showConnectForm = Boolean(
    currentMeeting && (
      currentMeeting.status === 'ended' ||
      currentMeeting.status === 'analysis_failed' ||
      (currentMeeting.status === 'analyzed' && reanalyzeOpen)
    )
  )
  const hasPlayableOrExternalMedia = Boolean(
    currentMeeting?.feishu?.mediaUrl || currentMeeting?.feishu?.minuteUrl
  )
  const isManualTranscriptSource =
    currentMeeting?.analysisSourceKind === 'manual_transcript' ||
    currentMeeting?.feishu?.fetchedVia === 'manual_transcript'
  const showFooter = Boolean(!creatingNew && currentMeeting)

  return (
    <Dialog.Root open={dialogOpen} onOpenChange={setDialogOpen}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay"/>
        <Dialog.Content
          className="dialog-content dialog-page topic-meeting-dialog"
          aria-describedby={undefined}
          onCloseAutoFocus={handleDialogCloseAutoFocus}
        >
          <div className="dialog-head tm-dialog-head">
            <Dialog.Title>选题会记录</Dialog.Title>
            <Dialog.Close asChild>
              <Button size="icon-sm" variant="ghost" className="dialog-close" aria-label="关闭选题会记录">
                <X/>
              </Button>
            </Dialog.Close>
          </div>

          {meetings.length > 0 && (
            <div className="tm-session-bar" role="tablist" aria-label="选题会场次">
              <div className="tm-session-pills">
                {meetings.map(item => {
                  const pill = statusPillInfo(item)
                  const selected = !creatingNew && currentMeeting?.id === item.id
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      className={'tm-session-pill' + (selected ? ' is-selected' : '')}
                      onClick={() => {
                        setCreatingNew(false)
                        setSelectedMeetingId(item.id)
                      }}
                    >
                      <span className="tm-session-name">{item.title}</span>
                      <em className={`tm-status-tag is-${pill.tone}`}>{pill.label}</em>
                    </button>
                  )
                })}
              </div>
              {!activeMeeting && (
                <Button
                  type="button"
                  size="sm"
                  variant={creatingNew ? 'secondary' : 'outline'}
                  className="tm-new-session-btn"
                  onClick={() => setCreatingNew(true)}
                >
                  <Plus size={14}/>新开选题会
                </Button>
              )}
            </div>
          )}

          <div className="tm-dialog-body">
            {actionError && (
              <Alert tone="error" className="tm-alert">
                {actionError}
              </Alert>
            )}

            {(creatingNew || !currentMeeting) ? (
              <form className="tm-start-card" onSubmit={handleStartMeeting}>
                <Field label="会议名称">
                  <Input
                    value={newTitle}
                    maxLength={120}
                    placeholder={defaultTitlePlaceholder()}
                    onChange={e => setNewTitle(e.target.value)}
                    onKeyDown={e => { if (isComposingEnter(e)) e.preventDefault() }}
                  />
                </Field>
                <p className="tm-workflow-note">
                  飞书会议开启录制收音；当前投屏人在工作台点开视频、详情或原帖自动记入时间轴，换人投屏点右上角「切我投屏」。
                </p>
                <div className="tm-start-actions">
                  {meetings.length > 0 && (
                    <Button type="button" variant="ghost" onClick={() => setCreatingNew(false)}>
                      返回历史记录
                    </Button>
                  )}
                  <Button type="submit" disabled={busyAction === 'start'}>
                    <Mic size={15}/>{busyAction === 'start' ? '正在开启…' : '开始选题会'}
                  </Button>
                </div>
              </form>
            ) : (
              <>
                {/* 1. 进行中状态面板 */}
                {isLive && (
                  <section className="tm-live-panel" aria-label="实时会议控制台">
                    <div className="tm-live-toolbar">
                      <div className="tm-live-status-main">
                        <span className="tm-live-badge">
                          <i className="tm-live-dot" aria-hidden="true"/>
                          <span>{formatElapsedTimer(currentMeeting.startedAt, nowMs)}</span>
                        </span>
                        <div className="tm-live-who">
                          <strong>
                            当前投屏：{isMePresenter ? `${currentMeeting.presenterName}（我）` : currentMeeting.presenterName}
                          </strong>
                          <span>
                            {isMePresenter
                              ? '点开视频、详情或原帖自动记入时间轴（10 秒内划过不计）'
                              : '台下浏览不影响主记录，轮到你投屏时点「切我投屏」'}
                          </span>
                        </div>
                      </div>
                      <div className="tm-live-controls">
                        {!isMePresenter && (
                          <Button
                            type="button"
                            variant="outline"
                            disabled={Boolean(busyAction)}
                            onClick={handleClaim}
                          >
                            <Tv size={15}/>{busyAction === 'claim' ? '切换中…' : '切我投屏'}
                          </Button>
                        )}
                        {isMePresenter && currentMeeting.currentTopicId && (
                          <Button
                            type="button"
                            variant="outline"
                            disabled={Boolean(busyAction)}
                            onClick={handlePauseTopic}
                            title="中场自由讨论、未针对具体某条视频时可暂停记题"
                          >
                            <Pause size={15}/>暂停记题
                          </Button>
                        )}
                        <Button
                          type="button"
                          variant="destructive"
                          disabled={Boolean(busyAction)}
                          onClick={handleEndMeeting}
                        >
                          <Square size={14}/>{busyAction === 'end' ? '正在结束…' : '结束选题会'}
                        </Button>
                      </div>
                    </div>

                    <div className="tm-segments-box">
                      <div className="tm-section-head">
                        <strong>已记录讲题时间轴（{segments.length} 段）</strong>
                        <span>开会起始 {formatClockHm(currentMeeting.startedAt, true)}</span>
                      </div>
                      {segments.length === 0 ? (
                        <div className="tm-empty-segments">
                          等待投屏主讲人在选题中台点开第一条视频或选题详情…
                        </div>
                      ) : (
                        <ol className="tm-segment-list">
                          {segments.map((seg, index) => {
                            const activeSeg = !seg.endedAt && currentMeeting.currentTopicId === seg.topicId
                            return (
                              <li key={seg.id} className={'tm-segment-row' + (activeSeg ? ' is-active' : '')}>
                                <span className="tm-seg-index">{index + 1}</span>
                                <span className="tm-seg-clock">
                                  {formatClockHm(seg.startedAt, true)} - {seg.endedAt ? formatClockHm(seg.endedAt, true) : '正在讲'}
                                </span>
                                <button
                                  type="button"
                                  className="tm-seg-title-btn"
                                  onClick={() => requestOpenTopicDetail(seg.topicId)}
                                >
                                  {seg.topicTitle}
                                </button>
                                <span className="tm-seg-meta">
                                  {seg.topicCategory}{seg.topicPlatform ? ` · ${seg.topicPlatform}` : ''} · {seg.presenterName}投屏
                                </span>
                                <button
                                  type="button"
                                  className="tm-seg-remove"
                                  aria-label={`移除片段：${seg.topicTitle}`}
                                  title="移除误记片段"
                                  disabled={busyAction === 'seg:' + seg.id}
                                  onClick={() => handleRemoveSegment(seg.id)}
                                >
                                  <Trash2 size={14}/>
                                </button>
                              </li>
                            )
                          })}
                        </ol>
                      )}
                    </div>
                  </section>
                )}

                {/* 2. 会议结束后：关联飞书妙记或粘贴逐字稿 */}
                {showConnectForm && (
                  <section className="tm-connect-panel" aria-label="联通飞书会议妙记">
                    <div className="tm-ended-meta-bar">
                      <div>
                        <strong>{currentMeeting.title}</strong>
                        <span>
                          {formatClockHm(currentMeeting.startedAt)} - {formatClockHm(currentMeeting.endedAt) || '已结束'}
                          {' · '}共记录 {segments.length} 段讲题
                        </span>
                      </div>
                      {currentMeeting.status === 'analyzed' && reanalyzeOpen && (
                        <Button type="button" variant="ghost" size="sm" onClick={() => setReanalyzeOpen(false)}>
                          取消重新分析
                        </Button>
                      )}
                    </div>

                    {currentMeeting.status === 'analysis_failed' && currentMeeting.analysisError && (
                      <Alert tone="error" title="上次分析未完成">
                        {currentMeeting.analysisError}
                      </Alert>
                    )}

                    <form className="tm-feishu-form" onSubmit={e => handleAnalyze(e, { forceTranscriptOnly: false })}>
                      <Field label="飞书会议妙记链接">
                        <Input
                          value={minuteUrlInput}
                          placeholder="https://xxx.feishu.cn/minutes/obcn..."
                          onChange={e => setMinuteUrlInput(e.target.value)}
                          onKeyDown={e => { if (isComposingEnter(e)) e.preventDefault() }}
                        />
                      </Field>
                      <div className="tm-feishu-actions">
                        <Button type="submit" disabled={Boolean(busyAction)}>
                          <RefreshCw size={15} className={busyAction === 'analyze' ? 'spin' : ''}/>
                          {busyAction === 'analyze' ? '正在提交后台分析…' : '读取飞书音视频并开始分析'}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          disabled={Boolean(busyAction)}
                          onClick={handleDiscoverFeishu}
                        >
                          <Search size={15}/>
                          {busyAction === 'discover' ? '查找中…' : '查找同日飞书妙记'}
                        </Button>
                      </div>
                    </form>

                    {discoverNotice && (
                      <Alert tone="info">{discoverNotice}</Alert>
                    )}

                    {discoverCandidates.length > 0 && (
                      <div className="tm-candidate-list">
                        {discoverCandidates.map(cand => (
                          <button
                            key={cand.minuteToken}
                            type="button"
                            className="tm-candidate-btn"
                            onClick={() => setMinuteUrlInput(cand.url)}
                          >
                            <strong>{cand.title}</strong>
                            <span>填入链接</span>
                          </button>
                        ))}
                      </div>
                    )}

                    <details className="tm-manual-details">
                      <summary>直接粘贴会议文字逐字稿分析（无飞书链接时可用）</summary>
                      <div className="tm-manual-body">
                        <Textarea
                          rows={5}
                          value={manualTranscriptInput}
                          placeholder={'支持带时间戳或纯文字逐字稿，例如：\n黄白 00:01:15\n这条视频开头节奏很好，定下来下周拍，重点测人物一致性。'}
                          onChange={e => setManualTranscriptInput(e.target.value)}
                        />
                        <div className="tm-manual-actions">
                          <Button
                            type="button"
                            variant="outline"
                            disabled={Boolean(busyAction) || !manualTranscriptInput.trim()}
                            onClick={e => handleAnalyze(e, { forceTranscriptOnly: true })}
                          >
                            按逐字稿开始分析
                          </Button>
                        </div>
                      </div>
                    </details>

                    {segments.length > 0 && (
                      <details className="tm-manual-details">
                        <summary>核对本次记录的 {segments.length} 段讲题时间轴</summary>
                        <ol className="tm-segment-list is-compact">
                          {segments.map((seg, index) => (
                            <li key={seg.id} className="tm-segment-row">
                              <span className="tm-seg-index">{index + 1}</span>
                              <span className="tm-seg-clock">
                                {formatClockHm(seg.startedAt, true)} - {formatClockHm(seg.endedAt, true)}
                              </span>
                              <span className="tm-seg-title-static">{seg.topicTitle}</span>
                              <span className="tm-seg-meta">{seg.presenterName}投屏</span>
                              <button
                                type="button"
                                className="tm-seg-remove"
                                aria-label={`移除片段：${seg.topicTitle}`}
                                onClick={() => handleRemoveSegment(seg.id)}
                              >
                                <Trash2 size={14}/>
                              </button>
                            </li>
                          ))}
                        </ol>
                      </details>
                    )}
                  </section>
                )}

                {/* 3. 后台异步分析中状态 */}
                {currentMeeting.status === 'analyzing' && (
                  <section className="tm-analyzing-panel" role="status" aria-live="polite">
                    <RefreshCw size={24} className="spin"/>
                    <strong>
                      {isManualTranscriptSource
                        ? '正在按时间轴对齐会议发言并提炼每条选题结论…'
                        : '正在读取飞书会议记录并按时间轴提炼每条选题结论…'}
                    </strong>
                    <p>可先关闭此窗口继续看题，后台整理完成后会自动保存并在右上角提示确认回填。</p>
                    <div className="tm-analyzing-actions">
                      {(currentMeeting.feishu?.minuteUrl || minuteUrlInput.trim() || manualTranscriptInput.trim() || lastSubmittedManualTx) && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={Boolean(busyAction)}
                          onClick={handleFastRuleArchive}
                        >
                          {busyAction === 'fast-archive' ? '正在快速归档…' : '改用时间轴快速归档'}
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={Boolean(busyAction)}
                        onClick={handleCancelAnalyzing}
                      >
                        取消返回修改
                      </Button>
                    </div>
                  </section>
                )}

                {/* 4. 分析完成：视频回放 + 逐条核对与一键写回卡片 */}
                {currentMeeting.status === 'analyzed' && !reanalyzeOpen && (
                  <section className="tm-analyzed-panel" aria-label="选题会纪要与结论回填">
                    <div className="tm-summary-banner">
                      <div className="tm-summary-main">
                        <div className="tm-summary-tags">
                          {currentMeeting.feishu?.alignmentNote && (
                            <span className="tm-align-badge">{currentMeeting.feishu.alignmentNote}</span>
                          )}
                          {currentMeeting.feishu?.utteranceCount > 0 && (
                            <span className="tm-meta-chip">共解析 {currentMeeting.feishu.utteranceCount} 段发言</span>
                          )}
                        </div>
                        {currentMeeting.overviewSummary && (
                          <p className="tm-overview-text">{currentMeeting.overviewSummary}</p>
                        )}
                      </div>
                      <div className="tm-summary-links">
                        {currentMeeting.feishu?.minuteUrl && (
                          <Button asChild variant="outline" size="sm">
                            <a href={currentMeeting.feishu.minuteUrl} target="_blank" rel="noopener noreferrer">
                              打开飞书妙记<ArrowUpRight size={13}/>
                            </a>
                          </Button>
                        )}
                        <Button type="button" variant="ghost" size="sm" onClick={() => setReanalyzeOpen(true)}>
                          重新关联分析
                        </Button>
                      </div>
                    </div>

                    {currentMeeting.feishu?.mediaUrl && (
                      <div className="tm-media-player-card">
                        <div className="tm-media-head">
                          <strong>飞书会议原片回放（{currentMeeting.feishu.title || currentMeeting.title}）</strong>
                          <span>{seekLabel || '点击下方每条选题的时间段可直接跳转至对应讨论画面与原声'}</span>
                        </div>
                        <video
                          ref={videoPlayerRef}
                          src={currentMeeting.feishu.mediaUrl}
                          controls
                          playsInline
                          preload="metadata"
                          className="tm-video-el"
                          onError={handleMediaError}
                        />
                      </div>
                    )}

                    {reviews.length === 0 ? (
                      <div className="tm-empty-segments">
                        本次选题会期间没有记录到点开的具体视频卡片，可点击上方「重新关联分析」或查看飞书原妙记。
                      </div>
                    ) : (
                      <div className="tm-review-list">
                        {reviews.map((rev, idx) => {
                          const edit = draftEdits[rev.topicId] || {
                            decision: rev.suggestedDecision || '',
                            note: rev.suggestedNote || '',
                          }
                          const isChecked = checkedIds.has(rev.topicId)
                          const rangesList = rev.ranges?.length
                            ? rev.ranges
                            : [{ offsetStartSec: rev.offsetStartSec, offsetEndSec: rev.offsetEndSec, label: `${formatOffsetLabel(rev.offsetStartSec)} - ${formatOffsetLabel(rev.offsetEndSec)}` }]
                          return (
                            <article key={rev.topicId} className={'tm-review-card' + (isChecked ? ' is-checked' : '')}>
                              <div className="tm-review-top">
                                <div className="tm-review-title-wrap">
                                  <Checkbox
                                    checked={isChecked}
                                    aria-label={`勾选回填：${rev.topicTitle}`}
                                    onCheckedChange={val => {
                                      setCheckedIds(prev => {
                                        const next = new Set(prev)
                                        if (val) next.add(rev.topicId)
                                        else next.delete(rev.topicId)
                                        return next
                                      })
                                    }}
                                  />
                                  <span className="tm-review-num">#{idx + 1}</span>
                                  <button
                                    type="button"
                                    className="tm-review-title-btn"
                                    onClick={() => requestOpenTopicDetail(rev.topicId)}
                                  >
                                    {rev.topicTitle}
                                  </button>
                                </div>
                                <div className="tm-review-badges">
                                  {rangesList.map((rg, rIdx) => (
                                    hasPlayableOrExternalMedia ? (
                                      <button
                                        key={rIdx}
                                        type="button"
                                        className="tm-seek-pill"
                                        onClick={() => seekToSeconds(rg.offsetStartSec, rev.topicTitle)}
                                        title={currentMeeting.feishu?.mediaUrl ? '跳转播放这段会议音视频' : '打开飞书妙记查看该时段'}
                                      >
                                        <Play size={11}/>
                                        <span>{rg.label}</span>
                                      </button>
                                    ) : (
                                      <span key={rIdx} className="tm-time-pill">
                                        <Clock size={11}/>
                                        <span>{rg.label}</span>
                                      </span>
                                    )
                                  ))}
                                  <span className="tm-meta-chip">
                                    {rev.topicCategory}{rev.topicPlatform ? ` · ${rev.topicPlatform}` : ''}
                                  </span>
                                  {rev.presenters?.length > 0 && (
                                    <span className="tm-meta-chip">{rev.presenters.join('、')}投屏 · {formatDurationShort(rev.totalDurationSec)}</span>
                                  )}
                                  {rev.appliedAt && (
                                    <span className="tm-applied-chip">
                                      <Check size={11}/>已写回{rev.appliedDecision ? `：${rev.appliedDecision}` : ''}
                                    </span>
                                  )}
                                </div>
                              </div>

                              <div className="tm-review-controls-row">
                                <div className="tm-decision-select-wrap">
                                  <Select
                                    aria-label={`${rev.topicTitle} 选题会结论`}
                                    value={edit.decision}
                                    onChange={e => {
                                      const val = e.target.value
                                      const nextPatch = { ...edit, decision: val }
                                      updateLocalReviewField(rev.topicId, 'decision', val)
                                      void persistSingleDraft(rev.topicId, nextPatch)
                                    }}
                                  >
                                    <option value="">不修改结论（仅存备注）</option>
                                    {topicDecisions.map(d => (
                                      <option key={d} value={d}>会议结论：{d}</option>
                                    ))}
                                  </Select>
                                </div>
                                <Button
                                  type="button"
                                  variant="outline"
                                  onClick={() => requestPromoteTopic(rev.topicId, edit.note)}
                                >
                                  <FolderPlus size={15}/>定题立项
                                </Button>
                              </div>

                              <Textarea
                                rows={3}
                                aria-label={`${rev.topicTitle} 会议备注`}
                                value={edit.note}
                                maxLength={2000}
                                placeholder="补充或微调讨论重点、切入角度与决定原因…"
                                onChange={e => updateLocalReviewField(rev.topicId, 'note', e.target.value)}
                                onBlur={() => void persistSingleDraft(rev.topicId)}
                              />

                              {rev.matchedUtterances?.length > 0 && (
                                <details className="tm-utterances-details">
                                  <summary>
                                    {isManualTranscriptSource
                                      ? `查看该时段会议发言原话（${rev.matchedUtterances.length} 句）`
                                      : `查看该时段飞书发言原话（${rev.matchedUtterances.length} 句）`}
                                  </summary>
                                  <ul className="tm-utterance-list">
                                    {rev.matchedUtterances.map((u, uIdx) => (
                                      <li key={uIdx}>
                                        {hasPlayableOrExternalMedia ? (
                                          <button
                                            type="button"
                                            className="tm-utt-time"
                                            onClick={() => seekToSeconds(u.offsetSec, u.speaker)}
                                          >
                                            {u.timeLabel}
                                          </button>
                                        ) : (
                                          <span className="tm-utt-time-static">{u.timeLabel}</span>
                                        )}
                                        <strong>{u.speaker}：</strong>
                                        <span>{u.text}</span>
                                      </li>
                                    ))}
                                  </ul>
                                </details>
                              )}
                            </article>
                          )
                        })}
                      </div>
                    )}
                  </section>
                )}
              </>
            )}
          </div>

          {/* 固定常驻底部操作栏：打开弹窗无需滚动到底部即可一键写回卡片 */}
          {showFooter && (
            <div className="tm-dialog-foot">
              <div className="tm-foot-left">
                {confirmDeleteId === currentMeeting.id ? (
                  <div className="tm-delete-confirm">
                    <span>确认删除这场会议记录？（已写回选题卡片的结论不受影响）</span>
                    <Button
                      type="button"
                      size="sm"
                      variant="destructive"
                      disabled={busyAction === 'delete'}
                      onClick={() => handleDeleteConfirmed(currentMeeting.id)}
                    >
                      确认删除
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => setConfirmDeleteId('')}
                    >
                      取消
                    </Button>
                  </div>
                ) : (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="tm-delete-trigger"
                    onClick={() => setConfirmDeleteId(currentMeeting.id)}
                  >
                    <Trash2 size={14}/>删除此记录
                  </Button>
                )}
              </div>

              {currentMeeting.status === 'analyzed' && !reanalyzeOpen && reviews.length > 0 && (
                <div className="tm-foot-right">
                  <span className="tm-selected-count">已选 {checkedIds.size} / {reviews.length} 条</span>
                  <Button
                    type="button"
                    disabled={busyAction === 'apply' || checkedIds.size === 0}
                    onClick={handleApplySelected}
                  >
                    <Check size={15}/>
                    {busyAction === 'apply' ? '正在写回…' : '一键写回选题卡片'}
                  </Button>
                </div>
              )}
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
