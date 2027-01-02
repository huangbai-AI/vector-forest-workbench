import { useConfirm } from './components/ui/confirm.jsx'
import { Picker } from './components/ui/Picker.jsx'
import { fileDrop, hasFiles } from './FileDrop.jsx'
import { copyPlainText } from './clipboard.js'
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { watchRefresh } from './background-refresh.js'
import {
  Archive, ArrowLeft, Captions, Check, ChevronDown, ChevronUp, CircleHelp,
  Clapperboard, Clock3, Copy, Download, Maximize, MessageSquare,
  Pause, Play, RefreshCw, SkipBack, SkipForward, Upload, Volume2, VolumeX, X,
} from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { MemberAvatar } from './components/MemberAvatar.jsx'
import { Card } from './components/ui/card.jsx'
import { maxVideosPerStage, projectOwnerIds, videoLimit, videoReplacementPrompt, videoReviewLink, videoTypes } from './model.js'
import { runVideoUpload } from './review-transfer.js'
import { formatStorageBytes, reviewDate, stageDisplayLabel, videoVersion } from './review-list.js'
import ReviewWorkflow, { ReviewBadge } from './ReviewWorkflow.jsx'
import { reviewAuthorId } from './review-roles.js'
import './video-review.css'
import { ReviewAttachmentPicker, ReviewAttachments } from './ReviewAttachments.jsx'
import { reviewAttachmentError, reviewAttachmentType, reviewCommentText } from './review-attachments.js'
import { useAccount } from './Account.jsx'

const api = '/api/workbench'
const pendingUploadsStorageKey = 'workbench-pending-review-uploads'
const resumeTTL = 24 * 60 * 60 * 1000

export const timecode = seconds => {
  const hundredths = Math.max(0, Math.floor((Number(seconds) || 0) * 100))
  const remaining = Math.floor(hundredths / 100)
  const hours = Math.floor(remaining / 3600)
  const pair = value => String(value).padStart(2, '0')
  return (hours ? pair(hours) + ':' : '') + pair(Math.floor(remaining / 60) % 60) + ':' + pair(remaining % 60) + '.' + pair(hundredths % 100)
}

function parseTimecodeInput(raw, fallback = 0) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.max(0, Math.round(raw * 100) / 100)
  const str = String(raw ?? '').trim()
  if (!str) return fallback
  if (/^\d+(\.\d+)?$/.test(str)) return Math.max(0, Math.round(Number(str) * 100) / 100)
  const parts = str.split(':').map(s => s.trim())
  if (parts.length < 2 || parts.length > 3 || parts.some(p => !/^\d+(\.\d+)?$/.test(p))) return null
  const nums = parts.map(Number)
  const total = nums.length === 3
    ? nums[0] * 3600 + nums[1] * 60 + nums[2]
    : nums[0] * 60 + nums[1]
  return Number.isFinite(total) && total >= 0 ? Math.round(total * 100) / 100 : null
}

function describeChange(change) {
  const details = []
  if (change.previousTime !== undefined) details.push('原时间 ' + timecode(change.previousTime))
  if (change.previousText !== undefined) details.push('原文「' + change.previousText + '」')
  const action = details.length
    ? '编辑了意见（' + details.join('，') + '）'
    : (change.resolved ? '标为已修改' : '改回待修改')
  return reviewDate(change.at) + ' · ' + change.by + ' ' + action
}

const safeFileName = name => name.replace(/[\\/:*?"<>|]/g, '-')

function matchSpokenSegment(segments, seconds) {
  if (!Array.isArray(segments) || !segments.length) return null
  const t = Math.max(0, Number(seconds) || 0)
  const exactIdx = segments.findIndex(seg => t >= seg.start && t < seg.end)
  if (exactIdx >= 0) return { index: exactIdx, ...segments[exactIdx] }
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i]
    if (t >= seg.end && t - seg.end <= 0.85) return { index: i, ...seg }
  }
  const upcomingIdx = segments.findIndex(seg => seg.start > t && seg.start - t <= 0.35)
  if (upcomingIdx >= 0) return { index: upcomingIdx, ...segments[upcomingIdx] }
  return null
}

function readSavedUploadMap() {
  try {
    const raw = JSON.parse(localStorage.getItem(pendingUploadsStorageKey) || '{}')
    return raw && typeof raw === 'object' ? raw : {}
  } catch {
    return {}
  }
}

function writeSavedUploadEntry(accountId, stageId, entry) {
  if (!accountId || !stageId) return
  try {
    const map = readSavedUploadMap()
    const now = Date.now()
    for (const [k, v] of Object.entries(map)) {
      if (!v?.updatedAt || now - v.updatedAt > resumeTTL) delete map[k]
    }
    const key = `${accountId}:${stageId}`
    if (entry) map[key] = { ...entry, accountId, stageId, updatedAt: now }
    else delete map[key]
    localStorage.setItem(pendingUploadsStorageKey, JSON.stringify(map))
  } catch {}
}

export function readSavedUploadCheckpoint(accountId, stage) {
  if (!accountId || !stage?.id) return null
  const map = readSavedUploadMap()
  const entry = map[`${accountId}:${stage.id}`]
  if (!entry || !entry.updatedAt || Date.now() - entry.updatedAt > resumeTTL) return null
  const alreadyCommitted = (stage.videos || []).some(v => v.name === entry.name && v.size === entry.size)
  if (alreadyCommitted) {
    writeSavedUploadEntry(accountId, stage.id, null)
    return null
  }
  return entry
}

function loadCommentDraft(v2Key, legacyKey) {
  try {
    const raw = localStorage.getItem(v2Key)
    if (raw) {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object') {
        return {
          text: typeof parsed.text === 'string' ? parsed.text : '',
          pinned: Number.isFinite(parsed.pinned) && parsed.pinned >= 0 ? parsed.pinned : null,
        }
      }
    }
    const legacy = localStorage.getItem(legacyKey)
    if (legacy) return { text: legacy, pinned: null }
  } catch {}
  return { text: '', pinned: null }
}

async function parse(response) {
  const result = await response.json().catch(() => ({}))
  if (!response.ok) throw Object.assign(new Error(result.error || '暂时无法完成，请重试'), {
    status: response.status, code: result.code, replaceVideoId: result.replaceVideoId, commentsRevision: result.commentsRevision,
  })
  return result
}

function post(action, input) {
  return fetch(api, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, input }) }).then(parse)
}

function commentAttempt(previous, text, time, attachments) {
  // 回包丢失时仅重试原草稿。每次选图都有独立编号，即便文件同名也能区分。
  const key = JSON.stringify([text, time, attachments.map(item => item.id)])
  return previous?.key === key ? previous : { key, id: crypto.randomUUID() }
}

function postComment(input, attachments) {
  if (!attachments?.length) return post('comments.update', input)
  const body = new FormData()
  body.append('input', JSON.stringify(input))
  for (const { file } of attachments) body.append('files', file)
  return fetch(api + '?commentUpload=1', { method: 'POST', body }).then(parse)
}

let activeUploads = 0
export const resumeLabel = pending => pending?.ready ? '重试同步' : '继续上传'

function productionSynced(stage, message) {
  if (!stage?.projectId) return
  window.dispatchEvent(new CustomEvent('vf-production-sync', { detail: { projectId: stage.projectId, stageKind: stage.kind, message } }))
}

export function useVideoUpload({ stage, ensureStage, onUploaded, onBusy }) {
  const ask = useConfirm(stage?.id)
  const [busy, setBusy] = useState(false)
  const { user } = useAccount()
  const controller = useRef(null)
  const pause = () => controller.current?.abort()
  const [progress, setProgress] = useState(null)
  const [estimate, setEstimate] = useState('')
  const [pendingUpload, setPending] = useState(null)
  const [failure, setFailure] = useState(null)
  const [dismissedSavedKey, setDismissedSavedKey] = useState('')

  const pending = pendingUpload?.descriptor.stageId === stage?.id ? pendingUpload : null
  const paused = pending && failure?.paused
  const problem = failure && failure.stageId === stage?.id ? failure.message : ''
  const setProblem = (message, stageId = stage?.id, isPaused = false) =>
    setFailure(message ? { message, stageId, paused: isPaused } : null)
  const [dragging, setDragging] = useState(false)

  const rawSaved = !pending && !busy ? readSavedUploadCheckpoint(user?.id, stage) : null
  const savedKey = rawSaved ? `${stage?.id}:${rawSaved.name}:${rawSaved.updatedAt}` : ''
  const savedCheckpoint = rawSaved && savedKey !== dismissedSavedKey ? rawSaved : null

  function dismissSavedCheckpoint() {
    if (stage?.id && user?.id) writeSavedUploadEntry(user.id, stage.id, null)
    if (savedKey) setDismissedSavedKey(savedKey)
  }

  const confirmReplacement = description => ask({
    title: '替换最早的版本？', description,
    action: '继续上传', destructive: true,
  })

  async function store(file, retry = pending) {
    if ((!stage && !ensureStage) || busy) return
    const { name, size } = retry?.descriptor || file || {}
    if (!name) return
    const extension = name.split('.').at(-1)?.toLowerCase()
    if (!Object.hasOwn(videoTypes, extension) || !size || size > videoLimit) {
      setProblem('请选择 1 GB 以内的 MP4、MOV、M4V、WebM、MKV 或 AVI 视频')
      return
    }
    let replaceVideoId = retry?.descriptor.replaceVideoId
    if (!retry && stage?.videos?.length >= maxVideosPerStage) {
      const oldest = stage.videos[0]
      if (!await confirmReplacement(videoReplacementPrompt(oldest))) return
      replaceVideoId = oldest.id
    }
    const control = new AbortController()
    controller.current = control
    const bridge = window.webkit?.messageHandlers?.reviewUpload
    if (++activeUploads === 1) bridge?.postMessage(true)
    setBusy(true)
    onBusy?.(true)
    const initialPct = retry?.ready ? 100 : Math.floor((retry?.transfer?.offset || 0) * 100 / size)
    setProgress(initialPct)
    setEstimate('')
    setProblem('')
    let targetStage = stage
    try {
      if (!targetStage) targetStage = await ensureStage(file)
      if (!targetStage) return
      const job = retry || { file, descriptor: { stageId: targetStage.id, name, size, replaceVideoId, accountId: user.id } }
      setPending(job)
      writeSavedUploadEntry(user.id, targetStage.id, { name, size, percent: initialPct })
      const onPct = pct => {
        setProgress(pct)
        if (pct > 0 && pct < 100) writeSavedUploadEntry(user.id, targetStage.id, { name, size, percent: pct })
      }
      const result = await runVideoUpload(job, control.signal, onPct, setEstimate, confirmReplacement)
      setPending(null)
      writeSavedUploadEntry(user.id, targetStage.id, null)
      onUploaded(result, targetStage, { id: job.descriptor.videoId, file: job.file })
      productionSynced(targetStage, '已上传并同步项目，请先完成两轮自审')
    } catch (error) {
      const savedPct = jobFromOffsetPct(retry || pendingUpload, size)
      if (targetStage?.id && savedPct > 0) {
        writeSavedUploadEntry(user.id, targetStage.id, { name, size, percent: savedPct })
      }
      if (control.signal.aborted) setProblem('上传已暂停，可直接点击「继续上传」或稍后重选原片续传。', targetStage?.id, true)
      else setProblem(error.message || '上传失败，请重试', targetStage?.id)
    } finally {
      if (--activeUploads === 0) bridge?.postMessage(false)
      controller.current = null
      setBusy(false)
      onBusy?.(false)
      setProgress(null)
    }
  }

  const dropProps = (stage || ensureStage) ? {
    onDragEnter(event) {
      if (!hasFiles(event)) return
      event.preventDefault()
      event.stopPropagation()
      if (!busy) setDragging(true)
    },
    onDragOver(event) {
      if (!hasFiles(event)) return
      event.preventDefault()
      event.stopPropagation()
      event.dataTransfer.dropEffect = busy ? 'none' : 'copy'
      if (!busy) setDragging(true)
    },
    onDragLeave(event) {
      // 全屏意见框嵌在播放器里，拖到这里时也要撤掉“上传新版本”的提示。
      if (!event.currentTarget.contains(event.relatedTarget) || event.relatedTarget?.closest?.('.footage-fs-composer')) setDragging(false)
    },
    onDrop(event) {
      if (!hasFiles(event) && !event.dataTransfer?.files?.length) return
      event.preventDefault()
      event.stopPropagation()
      setDragging(false)
      if (busy) return
      if (event.dataTransfer.files.length > 1) return setProblem('每次只可上传一版视频')
      if (event.dataTransfer.files.length) store(event.dataTransfer.files[0], null)
    },
  } : {}

  return {
    busy, progress, estimate, pending, paused, problem, setProblem,
    dragging, store, pause, dropProps, savedCheckpoint, dismissSavedCheckpoint,
  }
}

function jobFromOffsetPct(job, fallbackSize) {
  if (!job) return 0
  if (job.ready) return 100
  const size = job.descriptor?.size || fallbackSize || 0
  const offset = job.transfer?.offset || 0
  return size > 0 ? Math.floor(offset * 100 / size) : 0
}

export function VideoDropButton({ stage, onUploaded, onClick, onBusy, disabled, version = false, uploader: sharedUploader }) {
  const local = useVideoUpload({ stage: sharedUploader ? null : stage, onUploaded, onBusy })
  const { dropProps, busy, dragging, progress, estimate, problem, pending, paused, store, pause } = sharedUploader || local
  return <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
    <Button type="button" size="sm" variant={version ? 'default' : 'ghost'} disabled={busy || disabled} onClick={onClick}
      className={'video-drop-trigger' + (dragging ? ' is-dragging' : '')} title="点击或拖入视频" {...(disabled ? {} : dropProps)}>
      {version && <Upload size={15}/>}{busy ? '上传中 ' + (progress || 0) + '%' : dragging ? '松开上传' : version ? '上传新版本' : '上传视频'}
    </Button>
    {busy && !pending?.ready && <Button type="button" size="sm" variant="ghost" onClick={pause}>暂停上传</Button>}
    {busy && estimate && <small className="video-transfer-rate" role="status">{estimate}</small>}
    {problem && !sharedUploader && <small role={paused ? 'status' : 'alert'} className={paused ? 'video-paused' : 'form-error'}>{problem} {pending && <button type="button" disabled={disabled} onClick={() => store(null)}>{resumeLabel(pending)}</button>}</small>}
  </span>
}

export function OriginalDownload({ stage, video }) {
  const query = new URLSearchParams({ media: '1', stage: stage.id, video: video.id, download: '1' })
  return <Button variant="outline" size="sm" asChild>
    <a className="footage-download" href={api + '?' + query} download={safeFileName(video.name || '审片原片.' + video.extension)}
      title={`下载第 ${videoVersion(stage, video)} 版原片 · ${video.name}`}>
      <Download size={15}/>下载原片
    </a>
  </Button>
}

export function VideoUpload({ stage, onUploaded, onBusy, dropzone = false, uploader, displayedVideoId }) {
  const picker = useRef(null)
  const local = useVideoUpload({ stage: uploader ? null : stage, onUploaded, onBusy })
  const {
    busy, progress, estimate, pending, paused, problem, dragging,
    store, pause, dropProps, savedCheckpoint, dismissSavedCheckpoint,
  } = uploader || local
  const videos = stage.videos || []

  return <section className={'video-upload' + (dropzone ? ' video-upload-dropzone' : '') + (!uploader && dragging ? ' is-dragging' : '')} {...(uploader ? {} : dropProps)}>
    {savedCheckpoint && !busy && !pending && <div className="video-resume-banner" role="status">
      <div>
        <strong>检测到未传完原片：{savedCheckpoint.name}</strong>
        <small>（上次已传约 {savedCheckpoint.percent || 0}% · {formatStorageBytes(savedCheckpoint.size)}，重新选择同一文件即可从断点续传）</small>
      </div>
      <div style={{ display: 'inline-flex', gap: '6px' }}>
        <Button type="button" size="xs" variant="outline" onClick={() => picker.current?.click()}>选原片续传</Button>
        <Button type="button" size="xs" variant="ghost" onClick={dismissSavedCheckpoint}>忽略</Button>
      </div>
    </div>}
    <div className="video-upload-head">
      <div>{!dropzone && <strong>审片视频</strong>}
        <small>点击或拖入 MP4、MOV、M4V、WebM、MKV、AVI · 最大 1 GB</small>
        <small>换网会自动重连。中断后 24 小时内，用原账号重选原片可继续上传。</small>
      </div>
      <input ref={picker} type="file" accept="video/*,.mp4,.mov,.m4v,.webm,.mkv,.avi" aria-label={stage.kind + '视频文件'} className="sr-only" tabIndex={-1} onChange={event => {
        const file = event.target.files[0]
        event.target.value = ''
        if (file) store(file, null)
      }}/>
      <div className="video-upload-actions">
        {busy && !pending?.ready && <Button type="button" variant="ghost" size="sm" onClick={pause}>暂停上传</Button>}
        {pending && !busy && <Button variant="ghost" size="sm" type="button" onClick={() => picker.current?.click()}>重新选择</Button>}
        <Button variant="outline" size="sm" type="button" disabled={busy} onClick={() => pending ? store(null) : picker.current?.click()}>
          <Upload size={15}/>{busy ? '正在上传' : pending ? resumeLabel(pending) : videos.length ? '上传新版本' : '上传视频'}
        </Button>
      </div>
    </div>
    {busy && <div className="video-progress"><progress max="100" value={progress ?? 0}/><span>{progress === 100 ? '正在同步到团队…' : (progress ?? 0) + '%'}</span></div>}
    {busy && estimate && <small className="video-transfer-rate" role="status">{estimate}</small>}
    {problem && <p className={paused ? 'video-paused' : 'form-error'} role={paused ? 'status' : 'alert'}>{problem}</p>}
    {[...videos].reverse().map((item, index) => {
      if (item.id === displayedVideoId) return null
      const ver = videoVersion(stage, item, videos.length - 1 - index)
      return <div className="uploaded-video" key={item.id}>
        <Clapperboard size={16}/><span title={item.name}>第 {ver} 版 · {item.name}</span>
        <ReviewBadge review={item.review} selfReviews={item.selfReviews} openCommentCount={item.openCommentCount}/>
        <OriginalDownload stage={stage} video={item}/>
        <Button size="sm" variant="outline" type="button" asChild><a href={videoReviewLink(stage.id, item.id)}>打开审片</a></Button>
      </div>
    })}
  </section>
}

export default function VideoReview({
  stage,
  project,
  video,
  localFile: propLocalFile = null,
  members = [],
  reworkOwner,
  previousReturn = null,
  pendingRoughWarning = '',
  onJumpRough,
  archivedOnly = false,
  onOpenLatestActive,
  refreshAuth,
  onReviewUpdated,
  embedded = false,
  renderToolbar,
  onVersionChange,
  onUploaded,
  onUploadBusy,
  uploading = false,
  uploader: sharedUploader = null,
}) {
  const ask = useConfirm(video?.id)
  const { user, openAccount } = useAccount()
  const standaloneLocalFiles = useRef(new Map())
  const standalonePicker = useRef(null)
  const localFile = propLocalFile || standaloneLocalFiles.current.get(video.id) || null

  const player = useRef(null)
  const screen = useRef(null)
  const note = useRef(null)
  const fsNote = useRef(null)
  const editBox = useRef(null)
  const command = useRef(null)
  const lastAttempt = useRef(null)

  const draftKey = `workbench-review-v2:${user.id}:${video.id}`
  const legacyDraftKey = `workbench-review:${user.id}:${video.id}`
  const loadedKeyRef = useRef(draftKey)
  const q = new URLSearchParams({ stage: stage.id, video: video.id })

  const [sourceVersion, setSourceVersion] = useState(0)
  const retryCount = useRef(0)
  const retryTimer = useRef(null)
  const resumeAt = useRef(null)

  const [preferred, setPreferred] = useState(localFile ? 'original' : 'smooth')
  const [localFailed, setLocalFailed] = useState(false)
  const [buffering, setBuffering] = useState(false)
  const [playbackRate, setPlaybackRate] = useState(1)
  const [mediaSize, setMediaSize] = useState(() =>
    video.width && video.height ? { w: Number(video.width), h: Number(video.height) } : null
  )
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [fsComposeOpen, setFsComposeOpen] = useState(false)

  const processing = !archivedOnly && video.playbackState === 'processing'
  const ready = !archivedOnly && video.playbackState === 'ready'
  // 非上传者正在播放原片期间若后台流畅版刚转完，不强行掐断画面，待暂停或手动切画质时再平滑切换
  const [playing, setPlaying] = useState(false)
  const [activeQuality, setActiveQuality] = useState(() => (ready ? preferred : 'original'))
  useEffect(() => {
    const desired = ready ? preferred : 'original'
    if (!playing && desired !== activeQuality) {
      setActiveQuality(desired)
    }
  }, [ready, preferred, playing, activeQuality])
  const quality = activeQuality
  const file = !archivedOnly && quality === 'original' && !localFailed ? localFile : null
  const remoteSource = api + '?media=1&' + q + '&quality=' + quality + '&retry=' + sourceVersion

  const [current, setCurrent] = useState(0)
  const [duration, setDuration] = useState(() => (Number(video.duration) > 0 ? Number(video.duration) : 0))
  const [muted, setMuted] = useState(false)
  const [mediaError, setMediaError] = useState(false)
  const [processingDecodeWait, setProcessingDecodeWait] = useState(false)

  const initialDraft = loadCommentDraft(draftKey, legacyDraftKey)
  const [pinned, setPinned] = useState(initialDraft.pinned)
  const [text, setText] = useState(initialDraft.text)
  const [attachments, setAttachments] = useState([])
  const hasDraft = Boolean(text.trim() || attachments.length)
  const [composerCollapsed, setComposerCollapsed] = useState(false)
  const [editComposerCollapsed, setEditComposerCollapsed] = useState(true)

  const [comments, setComments] = useState(null)
  const [transcript, setTranscript] = useState(null)
  const transcriptReadyRef = useRef(false)
  const srtPicker = useRef(null)
  const [copiedSpoken, setCopiedSpoken] = useState(false)
  const [copiedLink, setCopiedLink] = useState(false)
  const [proposals, setProposals] = useState([])
  const proposalsRevRef = useRef(-1)
  const [proposalsCollapsed, setProposalsCollapsed] = useState(false)
  const [proposalDrafts, setProposalDrafts] = useState({})
  const [proposalTimeDrafts, setProposalTimeDrafts] = useState({})

  const [filter, setFilter] = useState('all')

  const [editing, setEditing] = useState(null)
  const [editText, setEditText] = useState('')
  const [editTimeInput, setEditTimeInput] = useState('')

  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const [notice, setNotice] = useState('')
  const noticeTimer = useRef()

  const version = videoVersion(stage, video)
  const frameStep = 1 / (Number(video.fps) > 0 ? Number(video.fps) : 30)
  const isPortrait = Boolean(mediaSize && mediaSize.h > mediaSize.w * 1.05)
  const isSquare = Boolean(mediaSize && !isPortrait && mediaSize.h > mediaSize.w * 0.82)

  useEffect(() => () => clearTimeout(noticeTimer.current), [])

  useEffect(() => {
    const onFsChange = () => {
      const fs = Boolean(document.fullscreenElement)
      setIsFullscreen(fs)
      if (!fs) setFsComposeOpen(false)
    }
    document.addEventListener('fullscreenchange', onFsChange)
    return () => document.removeEventListener('fullscreenchange', onFsChange)
  }, [])

  // 修复 #10：当登录账号或视频切换导致 draftKey 改变时，先加载对应账号的草稿并清理跨账号状态，绝不把旧账号草稿写进新账号
  useEffect(() => {
    if (loadedKeyRef.current === draftKey) return
    const nextDraft = loadCommentDraft(draftKey, legacyDraftKey)
    loadedKeyRef.current = draftKey
    lastAttempt.current = null
    setAttachments([])
    setText(nextDraft.text)
    setPinned(nextDraft.pinned)
    setEditing(null)
    setEditText('')
    setEditTimeInput('')
  }, [draftKey, legacyDraftKey])

  useEffect(() => {
    if (loadedKeyRef.current !== draftKey) return
    try {
      if (!text && pinned === null) localStorage.removeItem(draftKey)
      else localStorage.setItem(draftKey, JSON.stringify({ text, pinned }))
      localStorage.removeItem(legacyDraftKey)
    } catch {}
  }, [draftKey, legacyDraftKey, text, pinned])

  const reviewUrl = new URL(videoReviewLink(stage.id, video.id), location.href).href
  const linkInput = useRef(null)
  const [manualCopy, setManualCopy] = useState(false)
  useEffect(() => { if (manualCopy) linkInput.current?.select() }, [manualCopy])

  function showNotice(msg, ms = 2600) {
    clearTimeout(noticeTimer.current)
    setNotice(msg)
    if (ms > 0) noticeTimer.current = setTimeout(() => setNotice(''), ms)
  }

  async function copyReviewLink() {
    try {
      await copyPlainText(reviewUrl)
      setManualCopy(false)
      setCopiedLink(true)
      setTimeout(() => setCopiedLink(false), 1800)
      showNotice('已复制当前版本的审片链接')
    } catch {
      if (renderToolbar) setManualCopy(true)
      linkInput.current?.select()
      showNotice('自动复制受限，已选中链接，请按 ⌘C / Ctrl+C 复制')
    }
  }

  const internalUploader = useVideoUpload({
    stage: sharedUploader ? null : stage,
    onBusy: onUploadBusy,
    onUploaded(next, targetStage, local) {
      if (local?.id && local?.file) standaloneLocalFiles.current.set(local.id, local.file)
      if (onUploaded) {
        onUploaded(next, targetStage, local)
      } else {
        onReviewUpdated(next)
        const updatedStage = next.stages.find(item => item.id === stage.id)
        const target = updatedStage?.videos?.find(v => v.id === local?.id) || updatedStage?.videos?.at(-1)
        if (target) {
          if (onVersionChange) onVersionChange(target.id)
          else location.hash = videoReviewLink(stage.id, target.id)
        }
      }
    },
  })
  const uploader = sharedUploader || internalUploader
  const time = pinned ?? current

  const [syncingNotes, setSyncingNotes] = useState(false)
  async function refreshComments(signal, manual = false) {
    if (manual) setSyncingNotes(true)
    try {
      const needTranscript = !transcriptReadyRef.current || manual
      const endpoint = archivedOnly
        ? `${api}?comments=1&${needTranscript ? 'includeTranscript=1&' : ''}${q}`
        : `${api}?comments=1&includeProposals=1&${needTranscript ? 'includeTranscript=1&' : ''}${q}`
      const result = await fetch(endpoint, { signal }).then(parse)
      setComments(cur => {
        // 严格单调版本号保护：慢网络下早先发出的旧轮询若晚于刚提交的新版本返回，绝不回滚覆盖刚提交的批注
        if (cur && Number.isFinite(cur.revision) && Number.isFinite(result.revision) && cur.revision >= result.revision) {
          return cur
        }
        if (cur && Array.isArray(result.items) && result.items.length > (cur.items?.length || 0)) {
          const prevIds = new Set((cur.items || []).map(i => i.id))
          const peerAdded = result.items.filter(i => !prevIds.has(i.id) && i.accountId && i.accountId !== user?.id)
          if (peerAdded.length > 0) {
            showNotice(`已从云端同步 ${peerAdded[0].author || '同事'} 新增的 ${peerAdded.length} 条批注`, 3000)
          }
        }
        return {
          revision: result.revision,
          items: result.items || [],
        }
      })
      if (result.transcript) {
        setTranscript(result.transcript)
        if (['ready', 'empty', 'unavailable'].includes(result.transcript.status)) {
          transcriptReadyRef.current = true
        }
      }
      if (!archivedOnly && result.proposals) {
        const nextRev = Number(result.proposals.revision) || 0
        if (nextRev >= proposalsRevRef.current) {
          proposalsRevRef.current = nextRev
          setProposals(Array.isArray(result.proposals.items) ? result.proposals.items : [])
        }
      }
      return result
    } catch (error) {
      if (error.name === 'AbortError') return
      if (error.status === 401) await refreshAuth()
      else setProblem(error.message)
    } finally {
      if (manual) setSyncingNotes(false)
    }
  }

  async function importSubtitleFile(file) {
    if (!file || archivedOnly) return
    try {
      const content = await file.text()
      const res = await post('review.saveTranscript', {
        stageId: stage.id,
        videoId: video.id,
        srt: content,
      })
      if (res.transcript) {
        setTranscript(res.transcript)
        transcriptReadyRef.current = true
        showNotice(`已导入 ${res.transcript.segments?.length || 0} 句时间轴口播`)
      }
    } catch (error) {
      if (error.status === 401) await refreshAuth()
      else setProblem(error.message || '导入字幕未成功，请检查 SRT/VTT 格式')
    }
  }

  async function handleProposalDecision(proposal, decision) {
    if (busy) return
    const editedText = (proposalDrafts[proposal.id] ?? proposal.text).trim()
    const rawTimeStr = proposalTimeDrafts[proposal.id]
    const parsedTime = rawTimeStr !== undefined ? parseTimecodeInput(rawTimeStr, null) : proposal.time
    if (decision === 'confirm') {
      if (parsedTime === null) {
        setProblem('待确认意见的时间格式无效，请输入秒数（如 12.5）或 分:秒（如 01:12）')
        return
      }
      if (duration > 0 && parsedTime > duration + 0.25) {
        setProblem(`待确认意见的时间点（${timecode(parsedTime)}）超出视频总时长（${timecode(duration)}），请先调整时间点`)
        return
      }
    }
    setBusy(true)
    setProblem('')
    try {
      const res = await post('orca.decideProposal', {
        stageId: stage.id,
        videoId: video.id,
        proposalId: proposal.id,
        decision,
        ...(decision === 'confirm' ? {
          text: editedText,
          time: parsedTime,
          ...(duration > 0 ? { duration } : {}),
          expectedRevision: comments?.revision ?? proposal.baseRevision,
        } : {}),
      })
      if (res.comments) {
        setComments(cur => cur && cur.revision > res.comments.revision ? cur : res.comments)
      }
      if (Array.isArray(res.proposals)) {
        if (Number.isInteger(res.proposalsRevision)) proposalsRevRef.current = res.proposalsRevision
        setProposals(res.proposals)
      }
      setProposalDrafts(cur => { const { [proposal.id]: _, ...rest } = cur; return rest })
      setProposalTimeDrafts(cur => { const { [proposal.id]: _, ...rest } = cur; return rest })
      showNotice(decision === 'confirm' ? `已确认写入批注（提交人：${user.name}）` : '已取消该条待确认意见，未写入正式记录', 3200)
    } catch (error) {
      if (error.status === 401) await refreshAuth()
      else if (error.code === 'PROPOSAL_REVISION_CHANGED') {
        await refreshComments()
        setProblem(error.message)
      } else {
        setProblem(error.message)
      }
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    proposalsRevRef.current = -1
    transcriptReadyRef.current = false
    setTranscript(null)
    const controller = new AbortController()
    refreshComments(controller.signal)
    if (archivedOnly) return () => controller.abort()
    // 多人共同审片时每 2.5 秒自动从云端拉取最新批注，不影响本人正在输入的草稿
    const stop = watchRefresh(() => refreshComments(controller.signal), 2500)
    return () => {
      controller.abort()
      stop()
    }
  }, [video.id, archivedOnly])

  useLayoutEffect(() => {
    if (archivedOnly) return
    const media = player.current
    if (!media) return
    return () => {
      clearTimeout(retryTimer.current)
      media.pause()
      if (resumeAt.current) resumeAt.current.play = false
    }
  }, [archivedOnly])

  useLayoutEffect(() => {
    if (archivedOnly) return
    const media = player.current
    if (!media) return
    if (!file && media.getAttribute('src') === remoteSource) return
    clearTimeout(retryTimer.current)
    const source = file ? URL.createObjectURL(file) : remoteSource
    resumeAt.current ??= { time: media.currentTime, play: !media.paused && !media.ended }
    setMediaError(false)
    setProcessingDecodeWait(false)
    setBuffering(false)
    media.src = source
    media.defaultPlaybackRate = playbackRate
    media.playbackRate = playbackRate
    if (resumeAt.current.play) play(media)
    if (file) return () => URL.revokeObjectURL(source)
  }, [file, remoteSource, archivedOnly])

  // 当后台流畅版转码完成（ready 变为 true）且此前因原片编码不兼容正等待流畅版时，自动加载流畅版
  useEffect(() => {
    if (ready && processingDecodeWait) {
      setProcessingDecodeWait(false)
      setMediaError(false)
      setPreferred('smooth')
      setActiveQuality('smooth')
      setSourceVersion(v => v + 1)
    }
  }, [ready, processingDecodeWait])

  function loaded(media) {
    const restore = resumeAt.current
    resumeAt.current = null
    if (media.videoWidth > 0 && media.videoHeight > 0) {
      setMediaSize({ w: media.videoWidth, h: media.videoHeight })
    }
    media.defaultPlaybackRate = playbackRate
    media.playbackRate = playbackRate
    if (restore?.time && Number.isFinite(media.duration)) {
      media.currentTime = Math.min(restore.time, media.duration)
    }
    if (Number.isFinite(media.duration) && media.duration > 0) {
      setDuration(media.duration)
    }
    setMediaError(false)
    setProcessingDecodeWait(false)
  }

  function handleMediaError() {
    const media = player.current
    if (!media?.error) return
    resumeAt.current ??= { time: media.currentTime || current, play: playing }
    setBuffering(false)
    if (file) setLocalFailed(true)
    if (quality === 'original' && (file || ready)) {
      setPreferred('smooth')
      if (ready) setActiveQuality('smooth')
      return
    }
    if (processing) {
      setPlaying(false)
      setProcessingDecodeWait(true)
      return
    }
    if (retryCount.current < 2) {
      retryCount.current += 1
      retryTimer.current = setTimeout(() => setSourceVersion(v => v + 1), retryCount.current * 900)
      return
    }
    setPlaying(false)
    setMediaError(true)
  }

  function seek(value, { keepPinned = true } = {}) {
    const element = player.current
    const maxDur = Number.isFinite(element?.duration) ? element.duration : duration
    if (!element || !maxDur) return
    const next = Math.max(0, Math.min(maxDur, value))
    element.currentTime = next
    setCurrent(next)
    // 文字和纯附件草稿都保留锁定的画面时间。
    if (!keepPinned || !hasDraft) setPinned(null)
  }

  function jumpToCommentTime(targetSeconds, { revealPlayer = true } = {}) {
    if (archivedOnly) return
    const element = player.current
    if (element && !element.paused) element.pause()
    seek(targetSeconds, { keepPinned: hasDraft })
    if (revealPlayer && screen.current) {
      const rect = screen.current.getBoundingClientRect()
      if (rect.top < 0 || rect.bottom > window.innerHeight || window.innerWidth <= 860) {
        screen.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      }
    }
  }

  function stepFrame(deltaFrames) {
    const element = player.current
    if (!element) return
    if (!element.paused) element.pause()
    seek((element.currentTime || current) + deltaFrames * frameStep)
  }

  function play(media) {
    media.play().catch(error => {
      if (error.name === 'AbortError' || media.error) return
      setPlaying(false)
      setBuffering(false)
      if (error.name !== 'NotAllowedError') setMediaError(true)
    })
  }

  function toggle() {
    const element = player.current
    if (!element) return
    if (element.paused) play(element)
    else element.pause()
  }

  function pin(focus = false) {
    const element = player.current
    const nowTime = element ? element.currentTime : current
    element?.pause()
    setPinned(Math.max(0, Math.round((nowTime || 0) * 100) / 100))
    if (focus) {
      if (isFullscreen) {
        setFsComposeOpen(true)
        requestAnimationFrame(() => fsNote.current?.focus())
      } else {
        setCollapsed(false)
        requestAnimationFrame(() => note.current?.focus())
      }
    }
  }

  function pinDraft() {
    if (pinned === null) pin()
  }

  function attachFiles(files) {
    if (busy) return
    const error = reviewAttachmentError([...attachments.map(item => item.file), ...files])
    setProblem(error)
    if (error) return
    pinDraft()
    const additions = files.map(file => ({
      id: crypto.randomUUID(), file, name: file.name, size: file.size, type: reviewAttachmentType(file),
    }))
    setAttachments([...attachments, ...additions])
    const input = isFullscreen ? fsNote : note
    if (!isFullscreen && collapsed) {
      setCollapsed(false)
      requestAnimationFrame(() => input.current?.focus())
    } else input.current?.focus()
  }

  function pasteAttachments(event) {
    const data = event.clipboardData
    if (!data) return
    const files = data.files?.length ? Array.from(data.files)
      : Array.from(data.items || []).filter(item => item.kind === 'file').map(item => item.getAsFile()).filter(Boolean)
    if (!files.length) return
    event.preventDefault()
    attachFiles(files)
  }

  const pauseForPreview = () => player.current?.pause()
  const draftAttachments = <ReviewAttachments items={attachments} busy={busy} onPreview={pauseForPreview}
    onRemove={id => {
      setAttachments(prev => prev.filter(item => item.id !== id))
      setProblem('')
    }}/>

  async function update(input, files) {
    if (busy || !comments || archivedOnly) return false
    setBusy(true)
    setProblem('')
    try {
      const result = await postComment({
        ...input,
        stageId: stage.id,
        videoId: video.id,
        revision: comments.revision,
        ...(duration > 0 ? { duration } : {}),
      }, files)
      setComments(cur => cur && cur.revision > result.revision ? cur : result)
      const prevOpen = comments.items.filter(i => !i.resolved).length
      const nextOpen = result.items.filter(i => !i.resolved).length
      if (embedded && (Boolean(result.items.length) !== Boolean(comments.items.length) || prevOpen !== nextOpen)) {
        refreshAuth().catch(error => setProblem(error.message))
      }
      return true
    } catch (error) {
      if (error.status === 401) await refreshAuth()
      if (error.status === 409) await refreshComments()
      setProblem(error.message)
      return false
    } finally {
      setBusy(false)
    }
  }

  async function add() {
    const trimmed = text.trim()
    if (!hasDraft || busy || !comments || archivedOnly) return
    const targetTime = Math.max(0, Math.min(duration > 0 ? duration : 86400, time || 0))
    const snapshotText = text
    lastAttempt.current = commentAttempt(lastAttempt.current, trimmed, targetTime, attachments)
    if (await update({ operation: 'add', id: lastAttempt.current.id, text: trimmed, time: targetTime }, attachments)) {
      lastAttempt.current = null
      setAttachments([])
      setText(cur => cur === snapshotText ? '' : cur.startsWith(snapshotText) ? cur.slice(snapshotText.length) : '')
      setPinned(null)
      if (isFullscreen) setFsComposeOpen(false)
      if (filter === 'resolved') {
        setFilter('all')
        showNotice('新批注已发送，已为你切回「全部」视图查看')
      }
    }
  }

  async function saveEdit() {
    if (!editing || (!editText.trim() && !editing.attachments?.length) || busy || !comments) return
    const parsedTime = parseTimecodeInput(editTimeInput, null)
    if (parsedTime === null) {
      setProblem('时间格式无效，请输入秒数（如 12.5）或 分:秒（如 01:12.50）')
      return
    }
    if (duration > 0 && parsedTime > duration + 0.25) {
      setProblem(`时间点（${timecode(parsedTime)}）不能超过视频总时长（${timecode(duration)}）`)
      return
    }
    if (await update({
      operation: 'edit',
      id: editing.id,
      text: editText,
      time: parsedTime,
      expectedPreviousText: editing.text,
      expectedPreviousTime: editing.time,
    })) {
      setEditing(null)
      setEditText('')
      setEditTimeInput('')
    }
  }

  const isPlainEnter = event =>
    event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.nativeEvent.isComposing && event.keyCode !== 229

  async function updateReview(action, input) {
    try {
      const result = await post(action, { ...input, stageId: stage.id, videoId: video.id })
      onReviewUpdated(result)
      const message = action === 'review.self' ? '第 ' + input.round + ' 轮自审已同步项目'
        : action === 'review.final' ? '已提交黄白终审并同步项目'
        : action === 'review.submit' ? '已提交全员审片并同步项目'
        : action === 'review.withdraw' ? '已撤回并同步项目'
        : action === 'review.decide' ? (input.decision === 'approved' ? '审核通过，已同步项目' : '已同步退回意见和修改待办') : ''
      if (message) productionSynced(stage, message)
    } catch (error) {
      if (error.status === 401 || error.status === 409) await refreshAuth().catch(() => {})
      if (action === 'review.final') await refreshComments()
      throw error
    }
  }

  // 修复 #33：切换筛选或隐藏 Activity 恢复挂载时 editBox.current 可能为 null，必须空安全保护防崩溃
  useLayoutEffect(() => {
    if (!editing) return
    const element = editBox.current
    if (!element) return
    element.focus({ preventScroll: true })
    element.setSelectionRange(element.value.length, element.value.length)
    // 手机上为固定底栏和输入框随文字增高留出空间。
    element.closest('.footage-inline-edit')?.scrollIntoView({
      block: window.innerWidth <= 860 ? 'center' : 'nearest',
    })
  }, [editing])

  function edit(comment) {
    if (archivedOnly) return
    jumpToCommentTime(comment.time, { revealPlayer: false })
    setEditComposerCollapsed(true)
    setEditing(comment)
    setEditText(comment.text)
    setEditTimeInput(timecode(comment.time))
  }

  // 修复 #7：⌘/Ctrl + Enter 仅在焦点位于本组件的批注输入框或批注编辑框时才触发，绝不劫持右侧助手或弹窗输入框
  command.current = event => {
    if (archivedOnly) return
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      if (event.target === editBox.current) {
        event.preventDefault()
        saveEdit()
      } else if (event.target === note.current || event.target === fsNote.current) {
        event.preventDefault()
        add()
      }
      return
    }
    if (event.metaKey || event.ctrlKey || event.altKey && !['ArrowLeft', 'ArrowRight'].includes(event.key)) return
    if (/INPUT|TEXTAREA|SELECT|BUTTON|VIDEO/.test(event.target.tagName) || event.target.isContentEditable) return
    if (event.target.closest?.('.review-workflow, [role="dialog"], [role="alertdialog"]')) return

    if (event.code === 'Space') {
      event.preventDefault()
      toggle()
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      const step = (event.altKey || event.shiftKey) ? 1 : 5
      seek((player.current?.currentTime || 0) + (event.key === 'ArrowLeft' ? -step : step))
    } else if (event.key === ',' || event.key === '<') {
      event.preventDefault()
      stepFrame(-1)
    } else if (event.key === '.' || event.key === '>') {
      event.preventDefault()
      stepFrame(1)
    } else if (event.key.toLowerCase() === 'c') {
      event.preventDefault()
      pin(true)
    }
  }

  useEffect(() => {
    const keydown = event => command.current?.(event)
    addEventListener('keydown', keydown)
    return () => removeEventListener('keydown', keydown)
  }, [])

  const items = [...(comments?.items || [])].sort((a, b) => a.time - b.time || (a.createdAt || '').localeCompare(b.createdAt || ''))
  const openItems = items.filter(item => !item.resolved)
  const resolvedItems = items.filter(item => item.resolved)
  const complete = resolvedItems.length
  const shown = filter === 'all' ? items : filter === 'open' ? openItems : resolvedItems
  // 编辑时给正文腾出空间，退出或筛掉该评论后恢复新批注框原来的展开状态。
  const editingVisible = editing && shown.some(item => item.id === editing.id)
  const collapsed = editingVisible ? editComposerCollapsed : composerCollapsed
  const setCollapsed = editingVisible ? setEditComposerCollapsed : setComposerCollapsed
  const markerItems = filter === 'open' ? openItems : filter === 'resolved' ? resolvedItems : items

  const defaultReworkOwnerId =
    video.review?.rework?.ownerId ||
    stage.ownerId ||
    projectOwnerIds(project)[0] ||
    video.review?.submittedBy?.id ||
    video.uploadedBy?.id ||
    user?.id ||
    ''

  const spokenSegments = transcript?.segments || []
  const activeSpokenSeconds = playing ? current : (pinned ?? current)
  const currentSpoken = matchSpokenSegment(spokenSegments, activeSpokenSeconds)

  async function copySpokenText(sentence) {
    if (!sentence) return
    try {
      await copyPlainText(sentence)
      setCopiedSpoken(true)
      setTimeout(() => setCopiedSpoken(false), 1800)
      showNotice('已复制当前口播文字')
    } catch {
      showNotice('自动复制受限，请直接选中文字按 ⌘C / Ctrl+C 复制')
    }
  }

  async function copyAgentEditBrief() {
    const targetNotes = openItems.length ? openItems : items
    if (!targetNotes.length) return
    const lines = [
      `【审片改片清单】${project.name} · ${stageDisplayLabel(stage)}（第 ${version} 版）`,
      `定位标识：projectId=${project.id} | stageId=${stage.id} | videoId=${video.id}`,
      `审片链接：${reviewUrl}`,
      '',
      ...targetNotes.map((c, idx) => {
        const seg = matchSpokenSegment(spokenSegments, c.time)
        const spokenPart = seg ? `\n   对应口播：「${seg.text}」（${timecode(seg.start)}–${timecode(seg.end)}）` : ''
        return `${idx + 1}. [${c.resolved ? '已修改' : '待修改'}] ${timecode(c.time)}（id=${c.id}，${c.author}）：${reviewCommentText(c)}${spokenPart}`
      }),
      '',
      `改完后可调用 set_review_comment_status（或 node scripts/review-agent.mjs resolve --stage-id ${stage.id} --video-id ${video.id} --all）标为已修改，并调用 upload_review_video 上传新版本。`,
    ]
    try {
      await copyPlainText(lines.join('\n'))
      showNotice(`已复制 ${targetNotes.length} 条改片指令（含时间码、口播与批注 ID，可直接发给 Agent 改片）`)
    } catch {
      showNotice('复制受限，请重试')
    }
  }

  const renderComment = item => {
    const matchedSeg = matchSpokenSegment(spokenSegments, item.time)
    return <article
      className={'footage-comment' + (item.resolved ? ' is-resolved' : '')}
      key={item.id}
      data-comment-id={item.id}
      data-status={item.resolved ? 'resolved' : 'open'}
    >
      <div className="footage-comment-head">
        <MemberAvatar name={item.author} avatarClassName="topic-avatar" boldLongName/>
        <div className="footage-comment-time">
          {archivedOnly ? <span className="footage-time">{timecode(item.time)}</span> :
            <button type="button" className="footage-time" title="跳转到此处" aria-label={'跳转到 ' + timecode(item.time)} onClick={() => jumpToCommentTime(item.time)}>
              <Clock3 size={13}/>{timecode(item.time)}
            </button>}
        </div>
      </div>
      {editing?.id === item.id ? <div className="footage-inline-edit">
        <div className="footage-inline-edit-time">
          <span>时间点</span>
          <input aria-label="批注时间点" value={editTimeInput} onChange={e => setEditTimeInput(e.target.value)} placeholder="00:00.00"/>
          <button type="button" className="review-seek" onClick={() => setEditTimeInput(timecode(current))}>取当前画面 ({timecode(current)})</button>
        </div>
        <textarea ref={editBox} value={editText} maxLength={4000} rows={5} aria-label="编辑修改意见"
          onChange={event => setEditText(event.target.value)}
          onKeyDown={event => {
            if (isPlainEnter(event)) { event.preventDefault(); saveEdit() }
            else if (event.key === 'Escape') { event.preventDefault(); setEditing(null); setEditText(''); setEditTimeInput('') }
          }}/>
        <div className="footage-inline-edit-actions">
          <Button size="sm" type="button" variant="ghost" disabled={busy} onClick={() => { setEditing(null); setEditText(''); setEditTimeInput('') }}>取消</Button>
          <Button size="sm" type="button" disabled={busy || (!editText.trim() && !item.attachments?.length) || !comments} onClick={saveEdit}><Check size={14}/>{busy ? '正在保存…' : '保存'}</Button>
        </div>
      </div> : item.text && <p>{item.text}</p>}
      <ReviewAttachments items={item.attachments} onPreview={pauseForPreview}/>
      {matchedSeg?.text && (
        <button
          type="button"
          className="footage-comment-quote"
          title="点击复制这句口播"
          onClick={() => void copySpokenText(matchedSeg.text)}
        >
          <span>{matchedSeg.text}</span>
          <Copy size={11} aria-hidden="true"/>
        </button>
      )}
      {item.history?.length > 0
        ? <details className="review-note-history">
            <summary>修改记录 · {item.history.length}</summary>
            <div>{reviewDate(item.createdAt)} · {item.author} 提出意见</div>
            {item.history.map((change, i) => <div key={i}>{describeChange(change)}</div>)}
          </details>
        : <div className="review-note-history">{reviewDate(item.createdAt)}</div>}
      {!archivedOnly && editing?.id !== item.id && <footer>
        <button type="button" disabled={busy} onClick={() => edit(item)}>编辑</button>
        <button type="button" disabled={busy} onClick={async () => {
          if (await ask({
            title: '删除这条批注？',
            description: `${timecode(item.time)} · ${item.text || '附件批注'}`,
            action: '删除批注', destructive: true,
          })) {
            update({ operation: 'delete', id: item.id })
          }
        }}>删除</button>
        <div className="review-comment-status" role="group" aria-label="修改状态">
          <button
            type="button"
            data-action="mark-open"
            aria-label={`将 ${timecode(item.time)} 的批注标为待修改`}
            disabled={busy}
            aria-pressed={!item.resolved}
            onClick={() => { if (item.resolved) update({ operation: 'status', id: item.id, resolved: false }) }}
          >待修改</button>
          <button
            type="button"
            data-action="mark-resolved"
            aria-label={`将 ${timecode(item.time)} 的批注标为已修改`}
            disabled={busy}
            aria-pressed={item.resolved}
            onClick={() => { if (!item.resolved) update({ operation: 'status', id: item.id, resolved: true }) }}
          ><Check size={12}/>已修改</button>
        </div>
      </footer>}
    </article>
  }

  // 修复 #36：兼容安卓客户端 WebView（通过单次签名 HTTP 链接下载）与桌面端原地导出
  async function downloadCsv(exportFilter = 'all') {
    if (typeof window !== 'undefined' && window.WorkbenchMobileApp) {
      try {
        const { token } = await post('review.issueCsvToken', { stageId: stage.id, videoId: video.id, filter: exportFilter })
        location.href = `${api}?commentsCsv=1&stage=${encodeURIComponent(stage.id)}&video=${encodeURIComponent(video.id)}&filter=${encodeURIComponent(exportFilter)}&dlToken=${encodeURIComponent(token)}`
        return
      } catch (err) {
        setProblem(err.message || '导出失败，请重试')
        return
      }
    }
    const targetList = exportFilter === 'open' ? openItems : exportFilter === 'resolved' ? resolvedItems : items
    const csv = cell => '"' + String(cell ?? '').replaceAll('"', '""').replace(/^[=+@-]/, "'$&") + '"'
    const lines = [
      ['时间', '署名', '状态', '批注', '评论时间', '修改记录'],
      ...targetList.map(c => [
        timecode(c.time),
        c.author,
        c.resolved ? '已修改' : '待修改',
        reviewCommentText(c),
        reviewDate(c.createdAt),
        c.history?.map(describeChange).join('\n') || '',
      ]),
    ]
    const url = URL.createObjectURL(new Blob(['\uFEFF' + lines.map(row => row.map(csv).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' }))
    const link = document.createElement('a')
    link.href = url
    const suffix = exportFilter === 'open' ? '-待修改' : exportFilter === 'resolved' ? '-已修改' : ''
    link.download = safeFileName(`${project.name}-${stage.kind}-第${version}版-批注${suffix}.csv`)
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  const exportButtons = items.length > 0 && <>
    {filter !== 'all' && shown.length > 0 && (
      <Button size="sm" variant={renderToolbar ? 'outline' : 'ghost'} onClick={() => downloadCsv(filter)}>
        <Download size={14}/>导出当前筛选 ({shown.length})
      </Button>
    )}
    <Button size="sm" variant={renderToolbar ? 'outline' : 'ghost'} onClick={() => downloadCsv('all')}>
      <Download size={15}/>导出全部批注
    </Button>
  </>
  const versionPicker = !renderToolbar && (stage.videos?.length || 0) >= 1 && !archivedOnly && (
          <label className="footage-version-select">
            <Picker aria-label="审片版本" disabled={uploading || uploader.busy} value={video.id} onChange={event => {
              if (onVersionChange) onVersionChange(event.target.value)
              else location.hash = videoReviewLink(stage.id, event.target.value)
            }}>
              {stage.videos.map((item, index) => <option key={item.id} value={item.id}>第 {videoVersion(stage, item, index)} 版</option>)}
            </Picker>
            <ChevronDown size={14} aria-hidden="true"/>
          </label>
        )
  const copyButton = !archivedOnly && (
    <Button type="button" variant="outline" onClick={copyReviewLink} aria-label="复制审片链接" title="复制审片链接">
      {copiedLink ? <Check size={15}/> : <Copy size={15}/>}
      <span>{copiedLink ? '已复制' : '复制链接'}</span>
    </Button>
  )

  return <div className={'footage-review' + (embedded ? ' footage-embedded' : '')}>
    {renderToolbar ? renderToolbar(copyButton, exportButtons) : <header className="footage-header">
      {!embedded && <Button variant="outline" size="sm" className="footage-back-btn" asChild><a href="#review"><ArrowLeft size={15}/>审片中台</a></Button>}
      <div className="footage-title">
        <h1>{project.name} · {stageDisplayLabel(stage)}{archivedOnly ? '（已清理）' : ''}</h1>
      </div>
      <div className="footage-header-controls">
        {versionPicker}
        {!archivedOnly && <OriginalDownload stage={stage} video={video}/>}
        {!embedded && !archivedOnly && <>
          <input ref={standalonePicker} type="file" accept="video/*,.mp4,.mov,.m4v,.webm,.mkv,.avi" className="sr-only" tabIndex={-1} onChange={event => {
            const f = event.target.files?.[0]
            event.target.value = ''
            if (f) uploader.store(f, null)
          }}/>
          <Button type="button" size="sm" className="footage-upload-btn" disabled={uploading || uploader.busy} onClick={() => uploader.pending ? uploader.store(null) : standalonePicker.current?.click()}>
            <Upload size={14}/>{uploader.busy ? `上传中 ${uploader.progress ?? 0}%` : uploader.pending ? resumeLabel(uploader.pending) : '上传新版本'}
          </Button>
        </>}
        {!archivedOnly && <div className="footage-link-box" role="group" aria-label="审片链接">
          <input ref={linkInput} aria-label="当前审片链接" readOnly value={reviewUrl} onFocus={event => event.target.select()}/>
          <button type="button" className="footage-link-copy" onClick={copyReviewLink}>
            {copiedLink ? <Check size={13}/> : <Copy size={13}/>}
            <span>{copiedLink ? '已复制' : '复制审片链接'}</span>
          </button>
        </div>}
        {!embedded && user && <button type="button" className="footage-account-btn" onClick={openAccount} aria-label={`账号：${user.name}`} title={`${user.name} · 账号与操作记录`}>
          <MemberAvatar name={user.name} avatarClassName="topic-avatar"/>
        </button>}
      </div>
    </header>}
    {renderToolbar && manualCopy && <input ref={linkInput} aria-label="当前审片链接" readOnly value={reviewUrl} onFocus={e => e.target.select()}/>}

    {notice && <p className="footage-notice" role="status">{notice}</p>}

    <div className={'footage-layout' + (isPortrait && !archivedOnly ? ' is-portrait' : '')}>
      <div className="footage-stage-cell">
        {archivedOnly ? <div className="footage-archived-stage">
          <Archive size={30}/>
          <strong>第 {version} 版已清理</strong>
          <p>
            {video.reason === 'auto_cleanup_3d'
              ? '该版本通过审核已满 3 天，视频文件已按规则自动清理以释放空间。'
              : video.reason === 'exceeded_limit'
                ? '该节点上传新版本超出 3 版上限，此旧版视频文件已自动清理。'
                : '该版本的视频文件已被手动删除清理。'}
          </p>
          {onOpenLatestActive && <Button type="button" size="sm" variant="outline" onClick={onOpenLatestActive}>返回当前最新可播放版本</Button>}
        </div> : <div className={'footage-player' + (uploader.dragging ? ' is-dragging' : '')} ref={screen} {...uploader.dropProps}>
          <div className={'footage-screen' + (isPortrait ? ' is-portrait' : isSquare ? ' is-square' : '')}>
            <video ref={player} preload="metadata" playsInline aria-label="待审阅视频"
              onLoadedMetadata={event => loaded(event.currentTarget)}
              onTimeUpdate={event => setCurrent(event.currentTarget.currentTime)}
              onWaiting={() => setBuffering(true)}
              onPlaying={() => { retryCount.current = 0; setBuffering(false); setPlaying(true) }}
              onPlay={() => setPlaying(true)}
              onPause={() => { setPlaying(false); setBuffering(false) }}
              onEnded={() => setPlaying(false)}
              onError={handleMediaError}
              onClick={toggle}/>
            {!playing && !mediaError && !processingDecodeWait && !uploader.dragging && !uploader.busy && (
              <button type="button" className="footage-play" onClick={toggle} aria-label="播放视频"><Play size={25} fill="currentColor"/></button>
            )}
            {playing && buffering && <span className="footage-buffering" role="status">正在缓冲…</span>}
            {processingDecodeWait && !uploader.dragging && !uploader.busy && <div className="footage-error" role="status">
              <p>原片格式暂不支持在当前浏览器直接解码，后台正在转码生成兼容流畅版，完成后将自动加载画面。</p>
              <button type="button" onClick={() => { setProcessingDecodeWait(false); setSourceVersion(v => v + 1) }}>立即重试</button>
            </div>}
            {mediaError && !processingDecodeWait && !uploader.dragging && !uploader.busy && <div className="footage-error">
              <p>{video.playbackWarning || '视频加载遇到波动或文件编码不支持当前浏览器，可点击重新加载；若持续黑屏请导出为 H.264 MP4 后重传。'}</p>
              <button type="button" onClick={() => { retryCount.current = 0; setMediaError(false); setSourceVersion(value => value + 1) }}>重新加载视频</button>
            </div>}
            {(uploader.dragging || uploader.busy) && <div className="footage-drop-overlay" role="status">
              <Upload size={26}/>
              <strong>{uploader.busy ? (uploader.progress === 100 ? '正在同步到团队…' : '正在上传新版本 ' + (uploader.progress ?? 0) + '%') : '松开上传为新版本'}</strong>
              <small>{uploader.busy ? uploader.estimate : '支持 MP4、MOV、M4V、WebM、MKV、AVI · 最大 1 GB'}</small>
              {uploader.busy && !uploader.pending?.ready && <Button type="button" variant="outline" size="sm" onClick={uploader.pause}>暂停上传</Button>}
              {uploader.busy && <progress max="100" value={uploader.progress ?? 0}/>}
            </div>}
          </div>

          {isFullscreen && fsComposeOpen && <form className="footage-fs-composer" {...fileDrop(attachFiles, busy)} onSubmit={e => { e.preventDefault(); add() }}>
            {draftAttachments}
            <span className="footage-time"><Clock3 size={12}/>{timecode(time)}</span>
            <ReviewAttachmentPicker compact disabled={busy} onPick={pinDraft} onFiles={attachFiles}/>
            <input ref={fsNote} value={text} readOnly={busy} maxLength={4000} onPaste={pasteAttachments} onChange={e => setText(e.target.value)} placeholder="写意见或拖入附件，回车发送…"/>
            <Button size="xs" disabled={busy || !hasDraft || !comments}>{busy ? '保存中…' : '发送'}</Button>
            <Button type="button" size="xs" variant="ghost" onClick={() => setFsComposeOpen(false)}>收起</Button>
            {problem && <p role="alert" className="form-error">{problem}</p>}
          </form>}

          <div className="footage-controls">
            <input type="range" min="0" max={duration || 0} step="0.01" value={Math.min(current, duration || 0)} disabled={!duration} onChange={event => seek(Number(event.target.value))} aria-label="视频进度"/>
            <div className="footage-markers">
              {duration > 0 && markerItems.map(item => (
                <button
                  type="button"
                  key={item.id}
                  className={item.resolved ? 'is-resolved' : ''}
                  style={{ left: Math.min(item.time / duration * 100, 100) + '%' }}
                  title={`${timecode(item.time)} · ${item.author}：${reviewCommentText(item)}`}
                  aria-label={'跳到批注 ' + timecode(item.time)}
                  onClick={() => jumpToCommentTime(item.time)}
                />
              ))}
            </div>
            <div className="footage-control-row">
              <button type="button" onClick={toggle} aria-label={playing ? '暂停' : '播放'}>{playing ? <Pause size={18}/> : <Play size={18}/>}</button>
              <button type="button" onClick={() => seek(current - 5)} aria-label="后退五秒">−5s</button>
              <button type="button" className="footage-step-btn" onClick={() => stepFrame(-1)} title="后退一帧（快捷键 ,）" aria-label="后退一帧"><SkipBack size={12}/> 1帧</button>
              <button type="button" className="footage-step-btn" onClick={() => stepFrame(1)} title="前进一帧（快捷键 .）" aria-label="前进一帧">1帧 <SkipForward size={12}/></button>
              <button type="button" onClick={() => seek(current + 5)} aria-label="前进五秒">+5s</button>
              <span>{timecode(current)} <i>/</i> {timecode(duration)}</span>
              <div className="footage-settings">
                {isFullscreen && <button type="button" className="footage-step-btn" onClick={() => pin(true)}>+ 批注 (C)</button>}
                <label className="footage-player-select">
                  <Picker aria-label="播放速度" value={playbackRate} onChange={event => {
                    const nextRate = Number(event.target.value)
                    setPlaybackRate(nextRate)
                    if (player.current) player.current.defaultPlaybackRate = player.current.playbackRate = nextRate
                  }}>
                    {[0.5, 0.75, 1, 1.25, 1.5, 2].map(speed => <option value={speed} key={speed}>{speed} 倍</option>)}
                  </Picker>
                  <ChevronDown size={12} aria-hidden="true"/>
                </label>
                {ready && <label className="footage-player-select">
                  <Picker className="footage-quality" aria-label="播放画质" value={quality} onChange={event => {
                    retryCount.current = 0
                    const val = event.target.value
                    setPreferred(val)
                    setActiveQuality(val)
                  }}>
                    <option value="smooth">流畅版</option>
                    <option value="original">{localFile && !localFailed ? '本机原片' : '原片'}</option>
                  </Picker>
                  <ChevronDown size={12} aria-hidden="true"/>
                </label>}
                {processing && <span className="footage-preparing">{file ? '本机原片（流畅版转码中）' : '流畅版准备中'}</span>}
                <button type="button" onClick={() => {
                  if (!player.current) return
                  const value = !player.current.muted
                  player.current.muted = value
                  setMuted(value)
                }} aria-label={muted ? '开启声音' : '静音'}>{muted ? <VolumeX size={17}/> : <Volume2 size={17}/>}</button>
                <button type="button" onClick={() => {
                  if (document.fullscreenElement) document.exitFullscreen()
                  else if (screen.current?.requestFullscreen) screen.current.requestFullscreen().catch(() => {})
                  else player.current?.webkitEnterFullscreen?.()
                }} aria-label="全屏"><Maximize size={17}/></button>
              </div>
            </div>
          </div>
        </div>}
      </div>

      <div className="footage-notes-cell">
        <Card className="footage-notes">
          <div className="review-notes-heading">
            <h2>{archivedOnly ? '历史记录' : '修改意见'}</h2>
            <div className="review-notes-tools">
              {!archivedOnly && items.length > 0 && (
                <button
                  type="button"
                  className="footage-agent-copy-btn"
                  onClick={() => void copyAgentEditBrief()}
                  title="复制带时间码、对应口播与批注 ID 的结构化改片清单，方便直接交给 Agent 改片并自动标为已修改"
                >
                  <Copy size={11}/>
                  <span>复制改片清单</span>
                </button>
              )}
              {!archivedOnly && (
                <button
                  type="button"
                  className="text-button review-sync-btn"
                  onClick={() => void refreshComments(undefined, true)}
                  title="多人同时看片提意见时，每 2.5 秒自动与云端同步，点击可立即刷新"
                >
                  <RefreshCw size={12} className={syncingNotes ? 'spin' : ''}/>
                  <span className="sr-only">{syncingNotes ? '同步中…' : '自动同步'}</span>
                </button>
              )}
            </div>
            <div className="sr-only" role="status"><span>共 <b>{items.length}</b> 条</span><span>待修改 <b>{items.length - complete}</b> 条</span><span>已修改 <b>{complete}</b> 条</span></div>
          </div>
          {items.length > 0 && <div className="footage-filters" aria-label="批注状态">
            {[['all', '全部', items.length], ['open', '待修改', items.length - complete], ['resolved', '已修改', complete]].map(([key, label, count]) => (
              <button type="button" key={key} aria-pressed={filter === key} onClick={() => setFilter(key)}>{label} <span>{count}</span></button>
            ))}
          </div>}

          {!archivedOnly && proposals.length > 0 && <section className="footage-proposals" aria-label="待确认助手补充意见">
            <button type="button" className="footage-proposals-head" aria-expanded={!proposalsCollapsed} onClick={() => setProposalsCollapsed(v => !v)}>
              <span>待确认新增意见（{proposals.length} 条 · 确认后写入第 {version} 版）</span>
              {proposalsCollapsed ? <ChevronDown size={15}/> : <ChevronUp size={15}/>}
            </button>
            {!proposalsCollapsed && <div className="footage-proposals-list">
              {proposals.map(prop => {
                const curText = proposalDrafts[prop.id] ?? prop.text
                const curTime = proposalTimeDrafts[prop.id] ?? timecode(prop.time)
                return <article key={prop.id} className="footage-proposal-card">
                  <div className="footage-proposal-top">
                    <div className="footage-proposal-time-edit">
                      <button type="button" className="review-seek" onClick={() => jumpToCommentTime(parseTimecodeInput(curTime, prop.time) ?? prop.time)}>
                        <Clock3 size={11} style={{ display: 'inline', verticalAlign: '-1px' }}/> 核对
                      </button>
                      <input aria-label="编辑待确认意见时间点" value={curTime}
                        onChange={e => setProposalTimeDrafts(cur => ({ ...cur, [prop.id]: e.target.value }))}/>
                      <button type="button" className="review-seek" onClick={() => setProposalTimeDrafts(cur => ({ ...cur, [prop.id]: timecode(current) }))}>取当前</button>
                    </div>
                    <span>来自：{prop.proposedBy?.name || '助手草稿'}</span>
                  </div>
                  <textarea rows={2} maxLength={4000} aria-label="编辑待确认补充意见"
                    value={curText}
                    onChange={e => setProposalDrafts(cur => ({ ...cur, [prop.id]: e.target.value }))}/>
                  <div className="footage-proposal-actions">
                    <Button type="button" size="xs" variant="ghost" disabled={busy} onClick={() => handleProposalDecision(prop, 'cancel')}>取消</Button>
                    <Button type="button" size="xs" disabled={busy || !curText.trim()} onClick={() => handleProposalDecision(prop, 'confirm')}><Check size={12}/>确认写入批注</Button>
                  </div>
                </article>
              })}
            </div>}
          </section>}

          <div className="footage-comment-list" aria-live="polite">
            {!comments ? <div className="footage-empty">{problem ? '暂时无法读取批注' : '正在读取批注…'}{problem && <Button size="sm" variant="outline" onClick={() => refreshComments()}>重试</Button>}</div>
              : shown.length === 0 ? <div className="footage-empty">
                  <MessageSquare size={25}/>
                  <strong>{items.length ? '此筛选下暂无批注' : archivedOnly ? '该版本未留下批注' : '停在需要调整的画面，写下修改意见'}</strong>
                  {!items.length && !archivedOnly && <span>按 C 键或点击下方输入框自动锁定当前画面秒数。</span>}
                </div>
              : filter === 'all' ? <>
                  {openItems.map(renderComment)}
                  {resolvedItems.length > 0 && <section className="footage-resolved-section" aria-label="已修改">
                    <div className="footage-resolved-heading"><span><Check size={12}/>已修改</span><small>{resolvedItems.length} 条</small></div>
                    {resolvedItems.map(renderComment)}
                  </section>}
                </> : shown.map(renderComment)}
          </div>

          {!archivedOnly && (
            <section className="footage-spoken-bar" aria-label="当前所在句子口播">
              <div className="footage-spoken-head">
                <span className="footage-spoken-label">
                  <Captions size={13}/>
                  <strong>当前口播</strong>
                  {currentSpoken && (
                    <small>
                      {currentSpoken.index + 1}/{spokenSegments.length} · {timecode(currentSpoken.start)}–{timecode(currentSpoken.end)}
                    </small>
                  )}
                </span>
                <span className="footage-spoken-actions">
                  {currentSpoken?.text && <>
                    <button
                      type="button"
                      className="footage-spoken-btn"
                      onClick={() => void copySpokenText(currentSpoken.text)}
                    >
                      {copiedSpoken ? <Check size={12}/> : <Copy size={12}/>}
                      <span>{copiedSpoken ? '已复制' : '复制口播'}</span>
                    </button>
                    <button
                      type="button"
                      className="footage-spoken-btn is-subtle"
                      onClick={() => {
                        setCollapsed(false)
                        if (pinned === null) pin()
                        setText(prev => prev ? `${prev}${prev.endsWith('\n') ? '' : ' '}「${currentSpoken.text}」` : `「${currentSpoken.text}」`)
                        requestAnimationFrame(() => note.current?.focus())
                      }}
                    >引用</button>
                  </>}
                  <input
                    ref={srtPicker}
                    type="file"
                    accept=".srt,.vtt,.json,text/plain"
                    className="sr-only"
                    tabIndex={-1}
                    onChange={e => {
                      const f = e.target.files?.[0]
                      e.target.value = ''
                      if (f) void importSubtitleFile(f)
                    }}
                  />
                  {(!spokenSegments.length && transcript?.status !== 'processing') && (
                    <button
                      type="button"
                      className="footage-spoken-btn is-subtle"
                      onClick={() => srtPicker.current?.click()}
                      title="导入 .srt / .vtt 字幕文件"
                    >导入字幕</button>
                  )}
                </span>
              </div>
              <p className={'footage-spoken-text' + (currentSpoken?.text ? '' : ' is-placeholder')}>
                {currentSpoken?.text
                  ? currentSpoken.text
                  : transcript?.status === 'processing' || !transcript
                    ? '正在自动提取视频口播台词…'
                    : spokenSegments.length > 0
                      ? '当前时间点暂无口播台词'
                      : '暂未识别到口播台词，可导入 .srt 字幕'}
              </p>
            </section>
          )}

          {!archivedOnly && <form className="footage-composer" {...fileDrop(attachFiles, busy)} onSubmit={event => { event.preventDefault(); add() }}>
            <div className="footage-composer-head">
              <strong>写修改意见</strong>
              {pinned !== null && Math.abs(current - pinned) >= 0.08 && <button className="review-seek" type="button" onClick={() => jumpToCommentTime(time)}>跳转</button>}
              <button className="footage-time" type="button" onClick={() => pin()} title="锁定为视频当前画面时间">
                <Clock3 size={13}/>{timecode(time)}
              </button>
              {pinned !== null && Math.abs(current - pinned) >= 0.08 && (
                <button type="button" className="footage-time-sync" onClick={() => pin()}>
                  更新为 {timecode(current)}
                </button>
              )}
              <button type="button" className="footage-collapse" aria-label={collapsed ? '展开输入框' : '收起输入框'} aria-expanded={!collapsed} onClick={() => setCollapsed(value => !value)}>
                {collapsed ? <ChevronDown size={17}/> : <ChevronUp size={17}/>}
              </button>
            </div>
            {!collapsed && <>
              {draftAttachments}
              <textarea
                ref={note}
                value={text}
                readOnly={busy}
                maxLength={4000}
                onChange={event => setText(event.target.value)}
                onFocus={pinDraft}
                onPaste={pasteAttachments}
                onKeyDown={event => { if (isPlainEnter(event)) { event.preventDefault(); add() } }}
                aria-label="修改意见"
                placeholder="可粘贴图片或拖入附件。回车发送，Shift + 回车换行"
              />
              <div className="footage-composer-actions">
                <span className="account-composer-person" title={user.name}>
                  <MemberAvatar name={user.name} avatarClassName="topic-avatar"/>
                </span>
                <ReviewAttachmentPicker disabled={busy} onPick={pinDraft} onFiles={attachFiles}/>
                <Button size="sm" disabled={busy || !hasDraft || !comments}><Check size={15}/>{busy ? '正在保存…' : '发送'}</Button>
              </div>
            </>}
            {problem && <p role="alert" className="form-error">{problem}</p>}
          </form>}
        </Card>
      </div>

      <div className="footage-under-player">
        {!archivedOnly && uploader.problem && <div className={'footage-upload-error' + (uploader.paused ? ' video-paused' : '')} role={uploader.paused ? 'status' : 'alert'}>
          <span>{uploader.problem}</span>
          {uploader.pending && <Button size="sm" variant="outline" onClick={() => uploader.store(null)}>{resumeLabel(uploader.pending)}</Button>}
          <button type="button" onClick={() => uploader.setProblem('')}>关闭</button>
        </div>}

        <div className="footage-hints">
          {!archivedOnly ? <span className="footage-hints-keys">
            <CircleHelp size={14}/> <kbd>空格</kbd>播放/暂停 <kbd>←</kbd><kbd>→</kbd>±5秒 <kbd>,</kbd><kbd>.</kbd>逐帧 <kbd>C</kbd>暂停并批注
          </span> : <span>共保留 {items.length} 条历史批注</span>}
          {!renderToolbar && exportButtons && <span className="footage-hints-actions">{exportButtons}</span>}
        </div>
      </div>
    </div>

    <ReviewWorkflow
      key={user.id}
      video={video}
      user={user}
      authorId={reviewAuthorId(video, stage, project)}
      kind={stage.kind}
      latest={!archivedOnly && stage.videos?.at(-1)?.id === video.id}
      reworkOwner={reworkOwner}
      members={members}
      defaultReworkOwnerId={defaultReworkOwnerId}
      openCommentCount={comments ? openItems.length : video.openCommentCount}
      commentsPending={!comments || busy}
      previousReturn={previousReturn}
      pendingRoughWarning={pendingRoughWarning}
      onJumpRough={onJumpRough}
      onAction={updateReview}
      onRefresh={refreshAuth}
      readOnlyArchived={archivedOnly}
      hasVersionHistory={Boolean(renderToolbar)}
    />
  </div>
}
