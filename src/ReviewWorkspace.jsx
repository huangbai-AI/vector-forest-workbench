import { useConfirm } from './components/ui/confirm.jsx'
import { ReviewProjectPicker, ReviewStagePicker } from './ReviewPickers.jsx'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { Archive, Ellipsis, Check, Clapperboard, FileText, Plus, Trash2, Upload, X } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { Popover } from 'radix-ui'
import './review-focus.css'
import VideoReview, { OriginalDownload, VideoDropButton, useVideoUpload, VideoUpload } from './VideoReview.jsx'
import { ReviewBadge } from './ReviewWorkflow.jsx'
import { useAccount } from './Account.jsx'
import { categories, maxVideosPerStage, projectOwnerIds, projectStates, reviewKinds, todayDate } from './model.js'
import { fineKinds, roughKind, workflowStatus } from './studio-model.js'
import {
  formatCleanupCountdown, reviewDate,
  reviewSelection, reviewStatusLabel, stageDisplayLabel, teamReviewVideos, videoVersion,
} from './review-list.js'
import { matchReviewUploadTarget } from './review-match.js'

export default function ReviewWorkspace({
  projects,
  stages,
  members,
  refreshAuth,
  onUpdated,
  save,
  request,
  newProject,
  editStage,
  onContextChange,
  initialTarget,
  onTargetConsumed,
  refreshProblem,
}) {
  const { user } = useAccount()
  const [selection, setSelection] = useState(null)
  const [uploadOpen, setUploadOpen] = useState(false)
  const projectTrigger = useRef(null)
  const stageTrigger = useRef(null)
  const localFilesRef = useRef(new Map())
  const [, bumpLocalFiles] = useState(0)
  const [uploading, setUploading] = useState(false)
  const [deletingId, setDeletingId] = useState('')
  const [creatingKind, setCreatingKind] = useState('')
  const [syncError, setSyncError] = useState('')
  const [dismissedNotice, setDismissedNotice] = useState('')

  const teamVideos = useMemo(() => teamReviewVideos(projects, stages), [projects, stages])
  const activeTarget = initialTarget || selection
  const {
    project, reviewStages, stage, versions, video, archivedVideo, missingProject, missingNotice,
  } = reviewSelection(projects, stages, teamVideos, activeTarget)
  const ask = useConfirm(stage?.id)
  const archivedVersions = stage?.archivedVideos || []
  const viewingVideo = archivedVideo || video
  const isViewingArchived = Boolean(archivedVideo && !video)

  const owners = projectOwnerIds(project).map(id => members.find(item => item.id === id)).filter(Boolean)

  function selectVideo(videoId, targetStage = stage) {
    if (!targetStage) return
    setDismissedNotice('')
    setSelection({ projectId: targetStage.projectId, stageId: targetStage.id, videoId })
  }

  // 自动打开后固定版本，其他人上传新片不会打断当前播放或批注；若目标失效则保留提示信息
  useEffect(() => {
    if (initialTarget) {
      setDismissedNotice('')
      onTargetConsumed()
      if (video) selectVideo(video.id)
      else setSelection(initialTarget)
      return
    }
    if (video && !archivedVideo && video.id !== selection?.videoId) {
      selectVideo(video.id)
    }
  }, [initialTarget, video?.id, archivedVideo?.id])

  useEffect(() => {
    onContextChange?.(project ? {
      projectId: project.id,
      projectName: project.name,
      stageId: stage?.id || '',
      stageKind: stage?.kind || '',
      videoId: viewingVideo?.id || '',
      videoName: viewingVideo?.name || '',
    } : null)
  }, [project?.id, stage?.id, viewingVideo?.id])

  async function quickCreateReviewStage(kind = reviewKinds[0]) {
    if (!project || !save || creatingKind) return null
    setCreatingKind(kind)
    setSyncError('')
    try {
      const next = await save('stage.save', undefined, {
        projectId: project.id,
        kind,
        name: kind,
        status: '进行中',
        start: '',
        end: '',
        ownerId: project.ownerId || user?.id || '',
        link: '',
        reviewUrl: '',
      })
      const createdStage = next.stages.at(-1)
      if (createdStage) selectVideo('', createdStage)
      return createdStage
    } catch (error) {
      setSyncError(error.message)
      return null
    } finally {
      setCreatingKind('')
    }
  }

  function openUploadModal() {
    if (!project) newProject()
    else if (!stage) void quickCreateReviewStage(reviewKinds[0])
    else setUploadOpen(true)
  }

  async function ensureStage(file) {
    if (stage) return stage
    if (!save) return null
    if (!project) {
      if (projects.length > 0) {
        const matched = matchReviewUploadTarget({ projects, stages }, { fileName: file?.name || '' })
        if (!matched.matched) {
          throw new Error(matched.message || '未能从文件名识别对应的已有项目，请先在上方选择目标项目后再上传')
        }
        if (matched.stage?.id) {
          const foundStage = stages.find(item => item.id === matched.stage.id)
          if (foundStage) {
            setSelection({ projectId: matched.project.id, stageId: foundStage.id })
            return foundStage
          }
        }
        const kind = matched.inferredStageKind || reviewKinds[0]
        const targetProj = projects.find(p => p.id === matched.project.id)
        const next = await save('stage.save', undefined, {
          projectId: matched.project.id,
          kind,
          name: kind,
          status: '进行中',
          start: '',
          end: '',
          ownerId: targetProj?.ownerId || user?.id || '',
          link: '',
          reviewUrl: '',
        })
        const createdStage = next.stages.filter(item => item.projectId === matched.project.id && item.kind === kind).at(-1)
        if (createdStage) setSelection({ projectId: matched.project.id, stageId: createdStage.id })
        return createdStage || null
      }
      const name = (file?.name || '未命名视频').replace(/\.[^.]+$/, '').slice(0, 60) || '未命名视频'
      const ownerId = user?.id || ''
      const next = await save('project.save', undefined, {
        name,
        month: todayDate().slice(0, 7),
        category: categories[0],
        categories: [categories[0]],
        status: projectStates[0],
        ownerId,
        ownerIds: ownerId ? [ownerId] : [],
        start: '',
        end: '',
        platforms: [],
        link: '',
        note: '',
      })
      const createdProject = next.projects.at(-1)
      const createdStage = next.stages.find(item => item.projectId === createdProject.id && reviewKinds.includes(item.kind))
      setSelection({ projectId: createdProject.id, stageId: createdStage?.id })
      return createdStage
    }
    return quickCreateReviewStage(reviewKinds[0])
  }

  function uploaded(next, targetStage = stage, local) {
    if (local?.id && local?.file) {
      localFilesRef.current.set(local.id, local.file)
      bumpLocalFiles(v => v + 1)
    }
    onUpdated(next)
    const updatedStage = next.stages.find(item => item.id === targetStage?.id)
    const targetVideo = updatedStage?.videos?.find(v => v.id === local?.id) || updatedStage?.videos?.at(-1)
    if (targetVideo) selectVideo(targetVideo.id, updatedStage)
    setUploadOpen(false)
  }

  async function removeVersion(item) {
    if (!stage || !request || deletingId) return
    const ver = videoVersion(stage, item)
    if (!await ask({
      title: `删除第 ${ver} 版？`,
      description: `将从服务器删除「${item.name}」及该版批注，立即释放磁盘空间。后续上传的版本号仍会递增。`,
      action: '删除版本', destructive: true,
    })) return
    setDeletingId(item.id)
    setSyncError('')
    try {
      const next = await request('video.delete', { stageId: stage.id, videoId: item.id })
      localFilesRef.current.delete(item.id)
      onUpdated(next)
      const updatedStage = next.stages.find(entry => entry.id === stage.id)
      const remaining = updatedStage?.videos || []
      if (viewingVideo?.id === item.id) selectVideo(remaining.at(-1)?.id || '', updatedStage)
    } catch (error) {
      setSyncError(error.message)
    } finally {
      setDeletingId('')
    }
  }

  // 全页面共享唯一上传器，消除多入口状态割裂与并发双传
  const sharedUploader = useVideoUpload({ stage, ensureStage, onUploaded: uploaded, onBusy: setUploading })

  // C1：计算当前版本之前的最近一条退回待改要求，在新版尚未提审前持续展示供剪辑核对
  const previousReturn = useMemo(() => {
    if (!project || !stage || !video || video.review) return null
    const relatedStages = stages.filter(s =>
      s.projectId === project.id &&
      (s.id === stage.id || (stage.kind === '视频修改' && s.kind === '视频初稿'))
    )
    const myVer = videoVersion(stage, video)
    const candidates = relatedStages.flatMap(st => {
      const active = (st.videos || []).filter(v => v.id !== video.id && (st.id !== stage.id || videoVersion(st, v) < myVer))
      const arch = (st.archivedVideos || []).filter(v => v.reason !== 'deleted')
      return [...active, ...arch].map(v => ({ st, v, rev: v.review || v.reviewHistory }))
    }).filter(entry => entry.rev?.status === 'changes_requested' && entry.rev?.reason)
      .sort((a, b) => (b.rev.decidedAt || '').localeCompare(a.rev.decidedAt || ''))

    const hit = candidates[0]
    if (!hit) return null
    const ownerName = members.find(m => m.id === hit.rev.rework?.ownerId)?.name || hit.rev.rework?.ownerName || ''
    return {
      version: videoVersion(hit.st, hit.v),
      videoName: hit.v.name,
      reason: hit.rev.reason,
      dueDate: hit.rev.rework?.dueDate || '',
      duePeriod: hit.rev.rework?.duePeriod || 'pm',
      reworkOwnerName: ownerName,
    }
  }, [project, stage, video, stages, members])

  // C3：精剪阶段检测是否已有口播粗剪视频但尚未通过，提前给出清晰提示与跳转入口
  const { pendingRoughWarning, roughStageToJump } = useMemo(() => {
    if (!project || !stage || !fineKinds.includes(stage.kind)) return { pendingRoughWarning: '', roughStageToJump: null }
    const projectStages = stages.filter(s => s.projectId === project.id)
    const roughWithVideos = projectStages.find(s => s.kind === roughKind && (s.videos?.length || 0) > 0)
    if (!roughWithVideos) return { pendingRoughWarning: '', roughStageToJump: null }
    const roughDone = workflowStatus(project, projectStages, 'aroll') === 'done'
    if (roughDone) return { pendingRoughWarning: '', roughStageToJump: null }
    return {
      pendingRoughWarning: '本项目已上传「口播粗剪」但尚未通过审核，请先通过口播粗剪后再提审精剪（未上传粗剪的项目可直接提审精剪）。',
      roughStageToJump: roughWithVideos,
    }
  }, [project, stage, stages])

  const visibleMissingNotice = missingNotice && missingNotice !== dismissedNotice ? missingNotice : ''

  function renderToolbar(copyButton, exportButtons) {
    const disabled = uploading || sharedUploader.busy
    return <div className="review-workspace-toolbar review-focus">
      {(project || missingProject) && <ReviewProjectPicker
        triggerRef={projectTrigger} projects={projects} project={project} teamVideos={teamVideos} video={video} disabled={disabled}
        onSelect={target => {
          setDismissedNotice('')
          setSelection(target)
        }}
      />}
      {stage && <ReviewStagePicker
        triggerRef={stageTrigger} stages={reviewStages} stage={stage} video={viewingVideo} archived={isViewingArchived}
        disabled={disabled} onSelect={selectVideo}
      />}
      <div className="review-focus-actions">
        {project && <Popover.Root>
          <Popover.Trigger asChild><Button variant="ghost" aria-label="更多操作" title="更多操作"><Ellipsis size={18}/></Button></Popover.Trigger>
          <Popover.Portal><Popover.Content align="end" sideOffset={6} collisionPadding={12} className="review-info" aria-label="更多操作">
            <strong>{project.name}</strong>
            {owners.length > 0 && <span>负责人 · {owners.map(person => person.name).join('、')}</span>}
            {viewingVideo && <span>{viewingVideo.name} · {reviewStatusLabel(viewingVideo)}</span>}
            {project?.link && <Button variant="outline" size="sm" asChild><a href={project.link} target="_blank" rel="noopener noreferrer"><FileText size={15}/>项目文档</a></Button>}
            {stage?.link && <Button variant="outline" size="sm" asChild><a href={stage.link} target="_blank" rel="noopener noreferrer">阶段资料</a></Button>}
            {stage?.reviewUrl && <Button variant="outline" size="sm" asChild><a href={stage.reviewUrl} target="_blank" rel="noopener noreferrer">外部审片</a></Button>}
            {video && !isViewingArchived && <OriginalDownload stage={stage} video={video}/>}
            {exportButtons}
          </Popover.Content></Popover.Portal>
        </Popover.Root>}
        {copyButton}
        {project && stage && (video || archivedVideo) && (
          <VideoDropButton key={stage.id} version stage={stage} uploader={sharedUploader} onClick={openUploadModal} disabled={uploading} onBusy={setUploading} onUploaded={uploaded}/>
        )}
      </div>
    </div>
  }

  return <section className="review-workspace">
    {(syncError || refreshProblem) && <p className="form-error" role="alert">{syncError || refreshProblem}</p>}

    {visibleMissingNotice && <div className="review-missing-banner" role="status">
      <span>{visibleMissingNotice}</span>
      <Button type="button" size="xs" variant="ghost" onClick={() => setDismissedNotice(missingNotice)}>知道了</Button>
    </div>}

    {!(viewingVideo && project && stage) && renderToolbar()}

    {missingProject ? (
      <section className="review-drop-area">
        <span className="review-empty-film"><Clapperboard size={32} strokeWidth={1.2}/></span>
        <h2>找不到指定的项目</h2>
        <p className="review-drop-hint">该项目可能已被删除或归档。为避免误改其他项目，系统未自动跳转，请在上方项目下拉框手动选择要审阅的项目。</p>
      </section>
    ) : viewingVideo && project && stage ? (
      <VideoReview
        key={`${viewingVideo.id}:${isViewingArchived ? 'archived' : 'active'}`}
        localFile={!isViewingArchived ? (localFilesRef.current.get(viewingVideo.id) || null) : null}
        embedded
        renderToolbar={renderToolbar}
        stage={stage}
        project={project}
        video={viewingVideo}
        members={members}
        reworkOwner={members.find(item => item.id === (viewingVideo.review || viewingVideo.reviewHistory)?.rework?.ownerId)?.name}
        previousReturn={previousReturn}
        pendingRoughWarning={pendingRoughWarning}
        onJumpRough={roughStageToJump ? () => selectVideo(roughStageToJump.videos?.at(-1)?.id || '', roughStageToJump) : undefined}
        archivedOnly={isViewingArchived}
        onOpenLatestActive={isViewingArchived && versions.length > 0 ? () => selectVideo(versions.at(-1).id, stage) : undefined}
        refreshAuth={refreshAuth}
        onReviewUpdated={onUpdated}
        onVersionChange={selectVideo}
        onUploaded={uploaded}
        onUploadBusy={setUploading}
        uploading={uploading}
        uploader={sharedUploader}
      />
    ) : (
      <section className={'review-drop-area' + (sharedUploader.dragging ? ' is-dragging' : '')} {...sharedUploader.dropProps}>
        <span className="review-empty-film"><Clapperboard size={32} strokeWidth={1.2}/></span>
        <h2>
          {sharedUploader.busy
            ? '正在上传视频…'
            : sharedUploader.dragging
              ? '松开立即上传视频'
              : stage
                ? (archivedVersions.length ? '在用视频文件已清理，拖入可上传新版本' : '拖入视频，开始审片')
                : project
                  ? '添加审片阶段'
                  : '新建项目，开始审片'}
        </h2>
        {stage ? (
          <VideoUpload stage={stage} dropzone uploader={sharedUploader} onUploaded={uploaded} onBusy={setUploading}/>
        ) : (
          <>
            <p className="review-drop-hint">
              {project
                ? '点击下方按钮创建审片阶段，或把视频拖入此处自动创建阶段并上传。'
                : projects.length > 0
                  ? '拖入视频将自动匹配已有项目与审片阶段（未命中时会提示选择，不会乱建新项目）。'
                  : '当前尚无项目，请先新建项目后再上传审片视频。'}
            </p>
            {sharedUploader.busy && (
              <div className="video-progress review-drop-progress">
                <progress max="100" value={sharedUploader.progress ?? 0}/>
                <span>{sharedUploader.progress === 100 ? '正在同步到团队…' : (sharedUploader.progress ?? 0) + '%'}</span>
              </div>
            )}
            {sharedUploader.problem && <p className="form-error" role="alert">{sharedUploader.problem}</p>}
            {project ? (
              <div className="review-quick-stages">
                {reviewKinds.map(kind => (
                  <Button key={kind} variant={kind === reviewKinds[0] ? 'default' : 'outline'} disabled={sharedUploader.busy || Boolean(creatingKind)} onClick={() => quickCreateReviewStage(kind)}>
                    <Plus size={15}/>{creatingKind === kind ? '创建中…' : `添加「${kind}」`}
                  </Button>
                ))}
                {editStage && <Button variant="ghost" size="sm" disabled={sharedUploader.busy || Boolean(creatingKind)} onClick={() => editStage(project, { kind: reviewKinds[0] })}>自定义阶段排期…</Button>}
              </div>
            ) : (
              <Button disabled={sharedUploader.busy} onClick={openUploadModal}><Upload size={16}/>新建项目</Button>
            )}
          </>
        )}
      </section>
    )}

    {(versions.length > 0 || archivedVersions.length > 0) && (
      <details className="review-version-history" open={versions.length === 0 && archivedVersions.length > 0 ? true : undefined}>
        <summary>
          版本与审片记录
          <span>
            当前文件 {versions.length} / {maxVideosPerStage} 版
            {archivedVersions.length > 0 ? ` · 已清理历史版本 ${archivedVersions.length} 版` : ' · 过审只存 3 天，到期自动清理视频与批注'}
          </span>
        </summary>
        <div>
          {[...versions].reverse().map((item, revIdx) => {
            const ver = videoVersion(stage, item, versions.length - 1 - revIdx)
            const cleanupText = formatCleanupCountdown(item.cleanupAt)
            return <div className={'review-version-row' + (item.id === viewingVideo?.id ? ' is-active' : '')} key={item.id}>
              <button type="button" className="review-version-select" disabled={uploading} aria-pressed={item.id === viewingVideo?.id} onClick={() => selectVideo(item.id)}>
                <span>V{ver}</span>
                <strong>{item.name}</strong>
                <ReviewBadge review={item.review} selfReviews={item.selfReviews} openCommentCount={item.openCommentCount}/>
                {cleanupText && <small className="review-version-meta">{cleanupText}</small>}
                {item.id === viewingVideo?.id && <Check size={15}/>}
              </button>
              <OriginalDownload stage={stage} video={item}/>
              <button type="button" className="review-version-delete" disabled={uploading || Boolean(deletingId)} aria-label={'删除版本 ' + item.name} onClick={() => removeVersion(item)}>
                <Trash2 size={14}/>{deletingId === item.id ? '清理中…' : '删视频文件'}
              </button>
            </div>
          })}

          {archivedVersions.length > 0 && <>
            <div className="review-archive-group-title">已清理的历史版本记录（仅保留版号与审核结论）</div>
            {[...archivedVersions].reverse().map(arch => {
              const ver = videoVersion(stage, arch)
              const archRev = arch.review || arch.reviewHistory
              const reasonText = arch.reason === 'auto_cleanup_3d' ? '满3天自动清理视频与批注' : arch.reason === 'exceeded_limit' ? '超3版上限清理' : '手动删除清理'
              return <div className={'review-version-row is-archived' + (arch.id === viewingVideo?.id ? ' is-active' : '')} key={arch.id}>
                <button type="button" className="review-version-select" disabled={uploading} aria-pressed={arch.id === viewingVideo?.id} onClick={() => selectVideo(arch.id)}>
                  <span>V{ver}</span>
                  <strong><Archive size={12} style={{ display: 'inline', verticalAlign: '-1px', marginRight: '5px' }}/>{arch.name}</strong>
                  {archRev && <ReviewBadge review={archRev}/>}
                  <small className="review-version-meta">{reasonText} · {reviewDate(arch.archivedAt || arch.createdAt)}</small>
                  {arch.id === viewingVideo?.id && <Check size={15}/>}
                </button>
              </div>
            })}
          </>}
        </div>
      </details>
    )}

    <Dialog.Root open={uploadOpen} onOpenChange={open => { if (!uploading) setUploadOpen(open) }}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay"/>
        <Dialog.Content className="dialog-content">
          <div className="dialog-head">
            <Dialog.Title>上传审片视频</Dialog.Title>
            <Dialog.Description>{project?.name} · {stageDisplayLabel(stage)}</Dialog.Description>
          </div>
          <Dialog.Close disabled={uploading} className="icon-button dialog-close" aria-label="关闭上传窗口"><X size={18}/></Dialog.Close>
          {stage && <VideoUpload stage={stage} uploader={sharedUploader} onUploaded={uploaded} onBusy={setUploading}/>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  </section>
}
