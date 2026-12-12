import React, { useEffect, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { Bell, Check, ChevronDown, Clapperboard, FileText, MessageSquare, Trash2, Upload, X } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { Card } from './components/ui/card.jsx'
import VideoReview, { usePreventWindowFileDrop, useVideoUpload, VideoUpload } from './VideoReview.jsx'
import { categories, projectStates, reviewKinds, todayDate } from './model.js'

export default function ReviewWorkspace({ projects, stages, members, refreshAuth, onUpdated, save, request, newProject, editStage, onContextChange, initialTarget, onTargetConsumed }) {
  const [projectId, setProjectId] = useState('')
  const [stageId, setStageId] = useState('')
  const [videoId, setVideoId] = useState('')
  const [uploadOpen, setUploadOpen] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [deletingId, setDeletingId] = useState('')
  const [syncError, setSyncError] = useState('')

  useEffect(() => {
    if (!initialTarget) return
    if (initialTarget.projectId) setProjectId(initialTarget.projectId)
    if (initialTarget.stageId) setStageId(initialTarget.stageId)
    if (initialTarget.videoId) setVideoId(initialTarget.videoId)
    onTargetConsumed?.()
  }, [initialTarget?.projectId, initialTarget?.stageId, initialTarget?.videoId])

  const pendingReviews = stages.flatMap(st => {
    const proj = projects.find(p => p.id === st.projectId)
    if (!proj) return []
    return (st.videos || [])
      .filter(v => v.review?.status === 'submitted')
      .map(v => ({ project: proj, stage: st, video: v }))
  }).sort((a, b) => (b.video.review?.submittedAt || '').localeCompare(a.video.review?.submittedAt || ''))
  const project = projects.find(item => item.id === projectId) || projects[0]
  const reviewStages = stages.filter(item => item.projectId === project?.id && (reviewKinds.includes(item.kind) || item.videos?.length))
  const stage = reviewStages.find(item => item.id === stageId) || reviewStages[0]
  const versions = stage?.videos || []
  const video = versions.find(item => item.id === videoId) || versions.at(-1)
  const owner = members.find(item => item.id === project?.ownerId)

  useEffect(() => {
    onContextChange?.(project ? {
      projectId: project.id,
      projectName: project.name,
      stageId: stage?.id || '',
      stageKind: stage?.kind || '',
      videoId: video?.id || '',
      videoName: video?.name || '',
    } : null)
  }, [project?.id, stage?.id, video?.id])

  useEffect(() => {
    const update = async () => {
      if (document.hidden || uploading) return
      try { await refreshAuth(); setSyncError('') }
      catch (error) { setSyncError(error.message) }
    }
    const timer = setInterval(update, 12000)
    addEventListener('focus', update)
    document.addEventListener('visibilitychange', update)
    return () => {
      clearInterval(timer)
      removeEventListener('focus', update)
      document.removeEventListener('visibilitychange', update)
    }
  }, [uploading])

  usePreventWindowFileDrop()

  function upload() {
    if (!project) newProject()
    else if (!stage) editStage(project)
    else setUploadOpen(true)
  }

  async function ensureStage(file) {
    if (stage) return stage
    if (!save) return null
    if (!project) {
      const name = (file?.name || '未命名视频').replace(/\.[^.]+$/, '').slice(0, 60) || '未命名视频'
      const next = await save('project.save', undefined, {
        name, month: todayDate().slice(0, 7), category: categories[0], status: projectStates[0],
        ownerId: '', start: '', end: '', platforms: [], link: '', note: '',
      })
      const createdProject = next.projects.at(-1)
      const createdStage = next.stages.find(item => item.projectId === createdProject.id && reviewKinds.includes(item.kind))
      setProjectId(createdProject.id)
      if (createdStage) setStageId(createdStage.id)
      return createdStage
    }
    const next = await save('stage.save', undefined, {
      projectId: project.id, kind: reviewKinds[0], name: reviewKinds[0], status: '进行中',
      start: '', end: '', ownerId: project.ownerId || '', link: '', reviewUrl: '',
    })
    const createdStage = next.stages.at(-1)
    setStageId(createdStage.id)
    return createdStage
  }

  function uploaded(next, targetStage = stage) {
    onUpdated(next)
    const updatedStage = next.stages.find(item => item.id === targetStage?.id)
    const latest = updatedStage?.videos?.at(-1)
    if (latest) setVideoId(latest.id)
    setUploadOpen(false)
  }

  async function removeVersion(item) {
    if (!stage || !request || deletingId) return
    if (!confirm(`删除「${item.name}」及对应的修改意见？删除后会移入归档记录。`)) return
    setDeletingId(item.id)
    setSyncError('')
    try {
      const next = await request('video.delete', { stageId: stage.id, videoId: item.id })
      onUpdated(next)
      const updatedStage = next.stages.find(entry => entry.id === stage.id)
      const remaining = updatedStage?.videos || []
      if (video?.id === item.id) setVideoId(remaining.at(-1)?.id || '')
    } catch (error) {
      setSyncError(error.message)
    } finally {
      setDeletingId('')
    }
  }

  const emptyUploader = useVideoUpload({ stage, ensureStage, onUploaded: uploaded, onBusy: setUploading })

  return <section className="review-workspace">
    {syncError && <p className="form-error" role="alert">{syncError}</p>}
    <div className="review-workspace-toolbar">
      <label className="review-project-select"><Clapperboard size={16}/><select aria-label="选择审片项目" value={project?.id || ''} onChange={event => { setProjectId(event.target.value); setStageId(''); setVideoId('') }}>
        {!projects.length && <option value="">选择项目</option>}{projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select><ChevronDown size={14}/></label>
      {reviewStages.length > 0 && <label className="review-stage-select"><select aria-label="选择审片阶段" value={stage.id} onChange={event => { setStageId(event.target.value); setVideoId('') }}>{reviewStages.map(item => <option key={item.id} value={item.id}>{item.kind}</option>)}</select><ChevronDown size={14}/></label>}
      <span className="review-workspace-owner">{owner && <><span className="topic-avatar" title={owner.name}>{owner.name.slice(-2)}</span>{owner.name.length > 2 && owner.name}</>}</span>
      {project?.link && <Button variant="outline" size="sm" asChild><a href={project.link} target="_blank" rel="noopener noreferrer"><FileText size={15}/>项目文档</a></Button>}
      {stage?.link && <Button variant="outline" size="sm" asChild><a href={stage.link} target="_blank" rel="noopener noreferrer">阶段资料</a></Button>}
      {stage?.reviewUrl && <Button variant="outline" size="sm" asChild><a href={stage.reviewUrl} target="_blank" rel="noopener noreferrer">外部审片</a></Button>}
      <Button size="sm" onClick={upload}><Upload size={15}/>{versions.length ? '上传新版本' : '上传视频'}</Button>
    </div>
    {pendingReviews.length > 0 && <div className="review-pending-bar" aria-label="待审片列表">
      <div className="review-pending-title"><Bell size={14}/><strong>待审片</strong><span>{pendingReviews.length}</span></div>
      <div className="review-pending-list">
        {pendingReviews.map(({ project: p, stage: s, video: v }) => {
          const active = p.id === project?.id && s.id === stage?.id && v.id === video?.id
          return <button key={v.id} type="button" className={'review-pending-chip' + (active ? ' is-active' : '')}
            onClick={() => { setProjectId(p.id); setStageId(s.id); setVideoId(v.id) }}>
            <strong>{p.name}</strong>
            <span>{s.kind} · {v.review?.submitter || '待审'}</span>
          </button>
        })}
      </div>
    </div>}
    {video ? <VideoReview key={video.id} embedded stage={stage} project={project} video={video}
      reworkOwner={members.find(item => item.id === video.review?.rework?.ownerId)?.name} refreshAuth={refreshAuth} onReviewUpdated={onUpdated} onVersionChange={setVideoId} onUploaded={uploaded} onUploadBusy={setUploading}/>
      : <div className="review-empty-layout">
        <section className="review-empty-left"><div className={'review-drop-area'+(emptyUploader.dragging ? ' is-dragging' : '')} {...emptyUploader.dropProps}>
          <span className="review-empty-film"><Clapperboard size={32} strokeWidth={1.2}/></span><h2>{emptyUploader.busy ? '正在上传视频…' : emptyUploader.dragging ? '松开立即上传视频' : '把作品放到这里'}</h2>
          {stage ? <VideoUpload stage={stage} dropzone uploader={emptyUploader} onUploaded={uploaded} onBusy={setUploading}/>
            : <>
              <p className="review-drop-hint">可直接从 Finder 拖入 MP4、MOV、M4V、WebM、MKV、AVI 视频，自动兼容转码并上传</p>
              {emptyUploader.busy && <div className="video-progress review-drop-progress"><progress max="100" value={emptyUploader.progress ?? 0}/><span>{emptyUploader.progress === 100 ? '正在生成链接…' : (emptyUploader.progress ?? 0)+'%'}</span></div>}
              {emptyUploader.problem && <p className="form-error" role="alert">{emptyUploader.problem}</p>}
              <Button disabled={emptyUploader.busy} onClick={upload}><Upload size={16}/>{project ? '添加审片阶段' : '新建项目并上传'}</Button>
            </>}
        </div><div className="review-empty-caption"><strong>{project?.name || '审片中台'}</strong><span>{stage?.kind || '拖入第一版视频，开始审片'}</span></div></section>
        <Card className="review-empty-notes panel"><div className="review-notes-heading"><h2>修改意见</h2><div className="review-summary"><span>共 <b>0</b> 条</span><span>待修改 <b>0</b> 条</span></div></div>
          <div className="review-status-tabs"><button aria-pressed="true">全部 <span>0</span></button><button disabled>待修改 <span>0</span></button><button disabled>已修改 <span>0</span></button></div>
          <div className="review-empty-comments"><MessageSquare size={25} strokeWidth={1.3}/><strong>暂无修改意见</strong></div>
          <div className="review-empty-composer"><textarea disabled aria-label="修改意见" placeholder="上传视频后，在这里写下修改意见"/><Button disabled><Check size={15}/>发送</Button></div>
        </Card>
      </div>}
    {versions.length > 0 && <details className="review-version-history" open={versions.length > 1}>
      <summary>历史版本 <span>{versions.length} / 3 版 · 超出自动归档旧版</span></summary>
      <div>
        {[...versions].reverse().map((item, index) => <div className={'review-version-row' + (item.id === video?.id ? ' is-active' : '')} key={item.id}>
          <button type="button" className="review-version-select" aria-pressed={item.id === video?.id} onClick={() => setVideoId(item.id)}>
            <span>V{versions.length - index}</span>
            <strong>{item.name}</strong>
            {item.id === video?.id && <Check size={15}/>}
          </button>
          <button type="button" className="review-version-delete" disabled={Boolean(deletingId)} aria-label={'删除版本 ' + item.name} onClick={() => removeVersion(item)}>
            <Trash2 size={14}/>{deletingId === item.id ? '删除中…' : '删除'}
          </button>
        </div>)}
        {(stage?.archivedVideos?.length || 0) > 0 && <p className="review-archive-note">已自动归档 / 清理旧版本：{stage.archivedVideos.length} 版</p>}
      </div>
    </details>}
    <Dialog.Root open={uploadOpen} onOpenChange={open => { if (!uploading) setUploadOpen(open) }}><Dialog.Portal><Dialog.Overlay className="dialog-overlay"/><Dialog.Content className="dialog-content">
      <div className="dialog-head"><Dialog.Title>上传审片视频</Dialog.Title><Dialog.Description>{project?.name} · {stage?.kind}</Dialog.Description></div>
      <Dialog.Close disabled={uploading} className="icon-button dialog-close" aria-label="关闭上传窗口"><X size={18}/></Dialog.Close>
      {stage && <VideoUpload stage={stage} onUploaded={uploaded} onBusy={setUploading}/>}
    </Dialog.Content></Dialog.Portal></Dialog.Root>
  </section>
}
