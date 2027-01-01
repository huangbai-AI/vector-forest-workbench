import { useConfirm } from './components/ui/confirm.jsx'
import { Picker } from './components/ui/Picker.jsx'
import { FileDrop, fileDrop, singleFile } from './FileDrop.jsx'
import React, { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, ArrowUpRight, CalendarDays, Check, ChevronDown, ChevronRight, Clapperboard, FileText, FolderKanban, Link2, RotateCcw, Search, SkipForward, Sparkles, UserRound } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { assignableMembers, dateRange, halfLabel, stagePoint, isProjectClosed, isProjectOverdue, monthLabel, periodName, projectOwnerIds, videoReviewLink } from './model.js'
import { canSkipStep, extras, mergedSteps, latestStageVideo, linkedStage, releaseDeliverables, syncedOwner, stageTypesFor, upstreamUpdates, workflowBlockers, workflowGroups, workflowSteps } from './studio-model.js'
import { ReviewBadge } from './ReviewWorkflow.jsx'
import { VideoUpload } from './VideoReview.jsx'
import { acceptMaterials, readMaterial } from './project-material.js'
import { ProjectLinks } from './ProjectPlans.jsx'
import { StudioInputs, WritingTools, WritingTable, reply as resolveAssistReply } from './StudioTools.jsx'
import { StudioSources, useStudioProgress } from './StudioProgress.jsx'
import { hasNativeCliBridge } from './local-cli-bridge.js'
import './studio.css'
import './project-handover.css'
import ProductionPanel, { DeliveryList } from './ProductionPanel.jsx'
import { productionLabels, productionSnapshot } from './production-model.js'

const editingSopUrl = import.meta.env.VITE_WORKBENCH_EDITING_SOP_URL?.trim()

const handoverLabels = {
  topic: '填写选题', demo: '记录结果', outline: '写大纲', script: '写脚本',
  materials: '补充素材', aroll: '处理粗剪', fine: '处理精剪', cover: '核对封面与文案',
  publish: '登记发布', comments: '记录反馈', retrospective: '填写复盘',
}

function Status({ value, step, label }) {
  return <span className="studio-state" data-state={value}>
    {value === 'done' ? <Check size={13}/> : <i/>}
    {step === 'retrospective' && value === 'done' ? '已复盘' : label || productionLabels[value] || value}
  </span>
}

function RelatedLinks({ project, stages, step }) {
  const originals = [...new Set(stages.filter(stage => stageTypesFor(step.key).includes(stage.kind)).map(stage => stage.link).filter(link => link && link !== project.link))]
  return originals.length > 0 && <div className="studio-related">
    {originals.map((link, index) => <a key={link} href={link} target="_blank" rel="noreferrer"><Link2 size={14}/>{'阶段资料 ' + (index + 1)}<ArrowUpRight size={12}/></a>)}
  </div>
}

function VideoLane({ stages, step, progress, stepState, onToggleSkip, busySkip }) {
  const active = latestStageVideo(stages, step.key)
  const targetStage = active?.stage || stages.find(stage => stageTypesFor(step.key).includes(stage.kind))
  const review = active?.video.review
  const comments = progress?.reviews?.[step.key]
  const rounds = stages.filter(stage => stageTypesFor(step.key).includes(stage.kind))
    .flatMap(stage => stage.videos || []).filter(video => video.review?.status === 'changes_requested').length

  if (stepState === 'skipped' && !active) {
    return <div className="studio-video-lane">
      <div className="studio-notice studio-skip-banner">
        <span>本期已跳过「{step.label}」，不阻塞下游制作环节。</span>
        {onToggleSkip && <Button type="button" size="xs" variant="outline" disabled={busySkip} onClick={() => onToggleSkip(false)}><RotateCcw size={13}/>恢复此步骤</Button>}
      </div>
    </div>
  }

  return <div className="studio-video-lane">
    {!active && <p className="studio-step-help">可直接在此上传{step.key === 'aroll' ? '口播粗剪' : '精剪视频（初稿与修改版均在此多版本流转）'}，或前往审片中台查看。</p>}
    {active?.video.archivedAt ? <div className="studio-video-card">
      <Clapperboard size={20}/><span><strong>{active.video.name}</strong><small>{active.stage.kind} · 视频已自动清理，审核结果已保留</small></span><ReviewBadge review={active.video.review}/>
    </div> : active && <a className="studio-video-card" href={videoReviewLink(active.stage.id, active.video.id)}>
      <Clapperboard size={20}/><span><strong>{active.video.name}</strong><small>{active.stage.kind} · 当前最新版本{active.video.uploadedBy?.name && ' · ' + active.video.uploadedBy.name}</small></span><ReviewBadge review={active.video.review} selfReviews={active.video.selfReviews}/><ArrowUpRight size={15}/>
    </a>}
    {rounds >= 3 && <p className="studio-notice">已退回 {rounds} 轮。请先汇总剩余意见，再确定返修与最终验收安排。</p>}
    {comments && comments.id === active?.video.id && <small>共 {comments.total} 条批注 · {comments.open} 条待处理 · {comments.total - comments.open} 条已解决</small>}
    {review?.status === 'changes_requested' && <p className="studio-notice">退回原因　{review.reason}
      {review.rework?.dueDate && <small>　请于 {review.rework.dueDate} {periodName(review.rework.duePeriod)} 前修改</small>}</p>}
    {targetStage && <VideoUpload stage={targetStage} dropzone onUploaded={() => window.dispatchEvent(new Event('focus'))}/>}
    <div className="studio-AI-tools">
      <Button asChild size="sm" variant="outline"><a href="#review"><Clapperboard size={14}/>打开审片中台<ArrowUpRight size={13}/></a></Button>
      {canSkipStep(step.key) && !active && onToggleSkip && (
        <Button type="button" size="sm" variant="ghost" disabled={busySkip} onClick={() => onToggleSkip(true)}>
          <SkipForward size={14}/>本期跳过（无口播）
        </Button>
      )}
    </div>
  </div>
}

function StepEditor({ step, project, members, current, draft, hasLocalDraft, onDraft, onDiscardDraft, blockers, request, save, expanded, linkedTopics, stepState }) {
  const ask = useConfirm(project.id)
  const [work, setWork] = useState('')
  const [derived, setDerived] = useState('')
  const [problem, setProblem] = useState('')
  const [source, setSource] = useState(null)
  const [showAssist, setShowAssist] = useState(false)
  const [instruction, setInstruction] = useState('')
  const writing = ['outline', 'script'].includes(step.key)
  const topic = step.key === 'topic'
  const assets = step.key === 'demo'
  const extra = extras[step.key]
  const projectLink = current.link || project.link
  const documentLink = draft.link || projectLink
  const canRead = /\/\b(?:docx|wiki)\//.test(documentLink || '')
  const isMobileNoAi = typeof window !== 'undefined' && !hasNativeCliBridge() && window.matchMedia?.('(max-width: 860px)').matches
  const visibleMembers = assignableMembers(members, draft.ownerId ? [draft.ownerId] : [])
  const remoteChanged = Boolean(hasLocalDraft && draft.baseUpdatedAt !== undefined && (current.updatedAt || '') !== (draft.baseUpdatedAt || ''))

  async function act(kind, task) {
    setWork(kind)
    setProblem('')
    try { await task() } catch (error) { setProblem(error.message || '操作失败，请稍后重试') }
    finally { setWork('') }
  }

  function update(value) {
    const baseUpdatedAt = hasLocalDraft && draft.baseUpdatedAt !== undefined ? draft.baseUpdatedAt : (current.updatedAt || '')
    onDraft({ ...draft, baseUpdatedAt, ...value })
  }

  function payloadForSave(extraFields = {}) {
    return {
      ...draft,
      key: step.key,
      baseUpdatedAt: hasLocalDraft && draft.baseUpdatedAt !== undefined ? draft.baseUpdatedAt : (current.updatedAt || ''),
      ...extraFields,
    }
  }

  const tools = { step, project, current, draft, update, act, work, save, request, blockers }
  const pickBrief = singleFile(file => act('import', async () => {
    const text = await readMaterial(file)
    if (draft.text && draft.text !== text && !await ask({
      title: '替换品牌资料？',
      description: '文件正文将覆盖现有品牌资料并保存到项目。',
      action: '替换并保存', destructive: true,
    })) return
    await save('workflow.step', project.id, payloadForSave({ text }))
  }), setProblem)

  if (!extra && stepState === 'skipped') {
    return <div className="studio-notice studio-skip-banner">
      <span>本期已跳过「{step.label}」，不阻塞后续节点。</span>
      <Button type="button" size="xs" variant="outline" disabled={Boolean(work)} onClick={() => act('skip', () => save('workflow.skip', project.id, { key: step.key, skip: false }))}>
        <RotateCcw size={13}/>恢复此步骤
      </Button>
    </div>
  }

  const confirmLabel = topic ? '确认定题' : step.key === 'publish' ? '确认已发布' : step.key === 'retrospective' ? '确认完成复盘' : '确认交付'

  const form = <fieldset className="studio-form" disabled={Boolean(work)} aria-busy={Boolean(work)}>
    {remoteChanged && <div role="alert" className="studio-notice studio-conflict-banner">
      <span><AlertTriangle size={14}/> 同事刚才更新了此节点内容，保存前请先核对避免覆盖。</span>
      <Button type="button" size="xs" variant="outline" onClick={onDiscardDraft}>放弃本地草稿并载入最新内容</Button>
    </div>}
    <div className={extra ? '' : 'studio-fields'}>
      {!extra && <label>执行人<Picker value={draft.ownerId || ''} onChange={event => update({ ownerId: event.target.value })}>
        <option value="">沿用项目负责人</option>
        {visibleMembers.map(member => <option key={member.id} value={member.id}>{member.name}{member.disabled ? '（已停用）' : ''}</option>)}
      </Picker></label>}
      {!assets && !topic && (!writing || draft.link || !project.link) && <label>{extra ? extra.label + '链接' : step.key === 'publish' ? '已发布作品链接' : '节点资料链接'}
        <input type="url" placeholder={step.key === 'publish' ? '粘贴已发布的小红书/抖音/B站作品链接' : '粘贴文档或素材链接'} value={draft.link || ''} onChange={event => update({ link: event.target.value })}/>
      </label>}
    </div>
    {(topic || assets) && <StudioInputs {...tools} compact={topic && linkedTopics && !current.link && !current.files?.length && !current.topicRefs?.length}/>}
    {writing && <WritingTools {...tools}/>}
    {step.key === 'brief' && <FileDrop label="上传 brief 文件" hint={work === 'import' ? '正在读取…' : '点击或拖入 DOCX、TXT、MD、SRT，自动推荐选题'}
      accept={acceptMaterials} disabled={Boolean(work)} onFiles={pickBrief}/>}
    {step.ai && (!isMobileNoAi || canRead || source) && <div className="studio-AI-tools">
      {!isMobileNoAi && <Button size="sm" type="button" variant="outline" disabled={Boolean(work)} onClick={() => setShowAssist(value => !value)}><Sparkles size={15}/>AI 起草</Button>}
      {canRead && <Button size="sm" type="button" variant="ghost" disabled={Boolean(work)} onClick={() => act('read', async () => {
        setSource(await request('content.read', { projectId: project.id, url: documentLink }))
      })}><FileText size={15}/>{work === 'read' ? '正在读取飞书…' : source ? '重新读取飞书' : '读取飞书资料'}</Button>}
      {source && <a href={source.sourceUrl} target="_blank" rel="noreferrer" className="studio-source"><Check size={14}/>{source.title || '已读取飞书正文'}<ArrowUpRight size={12}/></a>}
    </div>}
    {showAssist && <div className="studio-assist">
      <label>给 AI 的重点<input value={instruction} placeholder="可选，例如保留原脚本中的产品名和已实测结论" maxLength={800} onChange={event => setInstruction(event.target.value)}/></label>
      <Button size="sm" type="button" disabled={Boolean(work)} onClick={() => act('ai', async () => {
        const result = await request('content.assist', {
          projectId: project.id,
          key: step.key,
          instruction,
          text: source?.text || draft.text || '',
          local: hasNativeCliBridge(),
        })
        setDerived(await resolveAssistReply(result))
      })}><Sparkles size={14}/>{work === 'ai' ? '正在起草…' : '生成草稿'}</Button>
      {source?.truncated && <small>文档较长。本次使用读取到的前段正文。</small>}
      {derived && <div className="studio-ai-result"><label>AI 草稿预览<textarea value={derived} onChange={event => setDerived(event.target.value)} rows={8}/></label>
        <Button size="sm" variant="outline" type="button" onClick={() => { update({ text: [draft.text, derived].filter(Boolean).join('\n\n').slice(0, 36000) }); setDerived(''); setShowAssist(false) }}>{extra ? '追加到分享资料' : '追加到工作稿'}</Button>
      </div>}
    </div>}
    <DeliveryList items={(project.workflow?.returns || []).filter(item => item.stepKey === step.key)}
      onUse={item => {
        const text = [draft.text, item.summary, item.link && draft.link && draft.link !== item.link ? item.link : ''].filter(Boolean).join('\n\n')
        if (text.length > 36000) return setProblem('追加后将超过 36000 字，请选取需要的部分复制。')
        update({ text, link: draft.link || item.link || '' })
      }}/>
    <label>{extra ? extra.label + '正文' : topic ? '选题方向与定题结论' : step.key === 'retrospective' ? '复盘结论与下期改进方向' : '工作稿'}
      <textarea value={draft.text || ''} onChange={event => update({ text: event.target.value })} maxLength={36000} rows={assets || extra || topic ? 4 : 8} placeholder={step.hint || step.help}/>
    </label>
    {writing && <WritingTable text={draft.text}/>}
    {blockers.length > 0 && <p className="studio-notice">确认前，请先完成或跳过上游节点：{blockers.map(key => workflowSteps[key].label).join('、')}。</p>}
    {problem && <p role="alert" className="form-error">{problem}</p>}
    <div className="studio-save">
      {extra ? <Button size="sm" type="button" onClick={() => act('save', () => save('workflow.step', project.id, payloadForSave()))}>更新资料</Button> : <>
        {current.confirmedAt && <small>已确认版本 · 修改后请重新确认</small>}
        {canSkipStep(step.key) && <Button size="sm" type="button" variant="ghost" disabled={Boolean(work)} onClick={() => act('skip', () => save('workflow.skip', project.id, { key: step.key, skip: true }))}>
          <SkipForward size={14}/>本期跳过
        </Button>}
        <Button size="sm" type="button" variant="outline" disabled={Boolean(work)} onClick={() => act('save', () => save('workflow.step', project.id, payloadForSave()))}>
          {work === 'save' ? '保存中…' : '保存草稿'}
        </Button>
        <Button size="sm" type="button" disabled={Boolean(work) || blockers.length > 0} onClick={() => act('confirm', () => save('workflow.step', project.id, payloadForSave({ confirm: true })))}>
          {work === 'confirm' ? '确认中…' : confirmLabel}
        </Button>
      </>}
    </div>
  </fieldset>
  if (!extra) return form
  const brief = step.key === 'brief'
  return <details className="studio-extra" data-extra={step.key} open={expanded} {...(brief ? fileDrop(pickBrief, Boolean(work)) : {})}>
    <summary>{extra.label}{brief ? '（可拖入文件）' : '（可选）'}</summary>
    {form}
  </details>
}

export default function ProjectStudio({ productionStep, project, projects, stages, members, stepKey, onProject, onStep: selectStep, editProject, request, save, newProject, canViewReview }) {
  const detail = useRef(null)
  const previousTop = useRef(null)
  const handoverTarget = useRef(null)
  function focusTask() {
    const extra = Object.hasOwn(extras, stepKey) ? detail.current?.querySelector('[data-extra="' + stepKey + '"]') : null
    if (extra) extra.open = true
    const card = extra?.querySelector('summary') || detail.current?.querySelector('.studio-step-card')
    card?.focus({ preventScroll: true })
    card?.scrollIntoView({ block: 'start' })
  }
  useLayoutEffect(() => {
    if (Object.hasOwn(extras, stepKey) || (handoverTarget.current && handoverTarget.current === stepKey)) {
      previousTop.current = null
      handoverTarget.current = null
      focusTask()
      return
    }
    if (previousTop.current === null || !detail.current) return
    // WebKit can shift the pane during layout. Restore its position before paint.
    const offset = detail.current.getBoundingClientRect().top - previousTop.current
    if (offset) window.scrollBy(0, offset)
    previousTop.current = null
  }, [stepKey])
  const [drafts, setDrafts] = useState({})
  const [projectQuery, setProjectQuery] = useState('')
  const [busyAction, setBusyAction] = useState('')
  const progress = useStudioProgress(project)
  const production = stepKey === 'production'
  const previousSteps = useRef(new Map())
  React.useEffect(() => {
    if (project && !production) previousSteps.current.set(project.id, stepKey || 'topic')
  }, [project?.id, stepKey, production])
  const snapshot = useMemo(() => project && productionSnapshot(project, stages, members, progress), [project, stages, members, progress])

  const groupedProjects = useMemo(() => {
    const q = projectQuery.trim().toLowerCase()
    const list = [...(projects || [])].reverse().filter(row => {
      if (row.id === project?.id) return true
      if (!q) return true
      return [row.name, row.month, row.status, row.note].filter(Boolean).join(' ').toLowerCase().includes(q)
    })
    const active = list.filter(row => !isProjectClosed(row))
      .sort((a, b) => (b.month || '').localeCompare(a.month || ''))
    const archived = list.filter(isProjectClosed)
      .sort((a, b) => (b.month || '').localeCompare(a.month || ''))
    return { active, archived }
  }, [projects, project?.id, projectQuery])

  if (!project) return <div className="panel studio-blank"><FolderKanban size={28}/><h2>开始一个内容项目</h2><Button onClick={newProject}>新建项目</Button></div>

  const projectStages = stages.filter(stage => stage.projectId === project.id)
  const selected = mergedSteps[stepKey] || stepKey || 'topic'
  const group = workflowGroups.find(entry => entry.items.some(item => item.key === selected)) || workflowGroups[0]
  const step = group.items.find(item => item.key === selected) || group.items[0]
  const status = key => snapshot.steps.find(item => item.key === key)?.status
  const count = items => items.filter(item => ['done', 'skipped'].includes(status(item.key))).length
  const scheduleNode = linkedStage(projectStages, step.key)
  const current = project.workflow?.steps?.[step.key] || { ownerId: scheduleNode?.ownerId || '', link: scheduleNode?.link || '' }
  const draftKey = project.id + '/' + step.key
  const hasLocalDraft = Object.hasOwn(drafts, draftKey)
  const draft = hasLocalDraft ? drafts[draftKey] : current
  const blockers = workflowBlockers(project, projectStages, step.key, progress)
  const staleUpstreams = upstreamUpdates(project, step.key)
  const artifacts = project.workflow?.artifacts
  const extra = step.key === 'topic' ? extras.brief : step.key === 'publish' ? extras.share : null
  const projectOwners = projectOwnerIds(project).map(id => members.find(member => member.id === id)).filter(Boolean)
  const owner = projectOwners[0] || null
  const ownerNames = projectOwners.map(member => member.name).join('、')
  const stepOwner = syncedOwner(project, projectStages, members, step.key, progress)
  const overdue = isProjectOverdue(project)

  const handovers = snapshot.actions
  function openHandover(key) {
    if (key === stepKey || (key === step.key && !extras[stepKey])) return focusTask()
    handoverTarget.current = key
    selectStep(key)
  }

  function onStep(key) {
    if (!production && key === step.key && !extras[key]) return
    if (production) handoverTarget.current = key
    if (detail.current) {
      const top = detail.current.getBoundingClientRect().top
      detail.current.style.minHeight = window.scrollY ? Math.ceil(window.innerHeight - top) + 'px' : ''
      previousTop.current = top
    }
    selectStep(key)
  }

  function discardDraft(key) {
    setDrafts(previous => { const { [project.id + '/' + key]: removed, ...remaining } = previous; return remaining })
  }

  const inputs = {}
  for (const key of ['script', 'brief']) {
    const input = drafts[project.id + '/' + key]
    if (input?.text?.trim() || input?.link?.trim()) inputs[key] = input
  }
  async function syncSource(key) {
    const input = inputs[key]
    if (!input) return save('workflow.sync', project.id, { key })
    await save('workflow.step', project.id, { ...input, key })
    discardDraft(key)
  }

  async function detachLinkedTopic(item) {
    setBusyAction('detach-' + item.id)
    try {
      if (item.linkedByProjectId) {
        await request('topics.update', { id: item.id, projectId: project.id, detach: true })
      }
      const existingRefs = project.workflow?.steps?.topic?.topicRefs || []
      const existingLinks = project.workflow?.steps?.topic?.links || []
      const existingLink = project.workflow?.steps?.topic?.link || ''
      const nextRefs = existingRefs.filter(r => r.id !== item.id && (!item.url || r.url !== item.url))
      const nextLinks = item.url ? existingLinks.filter(u => u !== item.url) : existingLinks
      const nextLink = item.url && existingLink === item.url ? '' : existingLink
      if (nextRefs.length !== existingRefs.length || nextLinks.length !== existingLinks.length || nextLink !== existingLink) {
        await save('workflow.step', project.id, {
          ...(project.workflow?.steps?.topic || {}),
          key: 'topic',
          link: nextLink,
          links: nextLinks,
          topicRefs: nextRefs,
          adopted: false,
          baseUpdatedAt: project.workflow?.steps?.topic?.updatedAt || '',
        })
        discardDraft('topic')
      }
      window.dispatchEvent(new Event('focus'))
    } finally {
      setBusyAction('')
    }
  }

  async function toggleVideoStepSkip(skip) {
    setBusyAction('skip-' + step.key)
    try {
      await save('workflow.skip', project.id, { key: step.key, skip })
    } finally {
      setBusyAction('')
    }
  }

  async function acknowledgeUpstream() {
    setBusyAction('ack-' + step.key)
    try {
      await save('workflow.ackUpstream', project.id, { key: step.key })
    } finally {
      setBusyAction('')
    }
  }

  function editor(item, entry, value, localFlag, blocked) {
    const id = project.id + '/' + item.key
    const autoOpenExtra = item.key === 'brief' && (stepKey === 'brief' || Boolean(project.dealId) || Boolean(entry?.text?.trim() || entry?.link?.trim()))
    return <StepEditor key={id} expanded={stepKey === item.key || autoOpenExtra} linkedTopics={Boolean(progress?.topics?.length)}
      step={item} stepState={item === extra ? 'todo' : status(item.key)} project={project} members={members}
      current={entry} draft={value} hasLocalDraft={localFlag}
      onDraft={next => setDrafts(previous => ({ ...previous, [id]: next }))}
      onDiscardDraft={() => discardDraft(item.key)}
      blockers={blocked} request={request} save={async (...args) => {
        const saved = await save(...args)
        discardDraft(item.key)
        return saved
      }}/>
  }

  const formatOptionLabel = row => `${row.name} · ${monthLabel(row.month)}${isProjectOverdue(row) ? ' · 已逾期' : row.status ? ' · ' + row.status : ''}`

  return <section className="studio">
    <header className="studio-project">
      <div className="studio-project-context">
        <div className="studio-project-switcher">
          <h2 className="studio-project-title">
            <label className="studio-project-picker">
              <span>{project.name}</span><ChevronDown size={16} aria-hidden/>
              <Picker aria-label="当前协作项目" value={project.id} onChange={event => { onProject(event.target.value); setProjectQuery('') }}>
                {groupedProjects.active.length > 0 && <optgroup label={`推进中项目 (${groupedProjects.active.length})`}>
                  {groupedProjects.active.map(row => <option key={row.id} value={row.id}>{formatOptionLabel(row)}</option>)}
                </optgroup>}
                {groupedProjects.archived.length > 0 && <optgroup label={`已完结 / 已取消 (${groupedProjects.archived.length})`}>
                  {groupedProjects.archived.map(row => <option key={row.id} value={row.id}>{formatOptionLabel(row)}</option>)}
                </optgroup>}
              </Picker>
            </label>
          </h2>
          <span className="studio-month">{monthLabel(project.month)}</span>
          {project.status && <span className="studio-project-status">{project.status}</span>}
          {overdue && <span className="studio-overdue-pill">已逾期</span>}
          {projects.length > 6 && (
            <label className="studio-project-filter">
              <Search size={13}/>
              <input type="search" value={projectQuery} onChange={e => setProjectQuery(e.target.value)} placeholder="筛选项目…" aria-label="筛选切换项目"/>
            </label>
          )}
        </div>
        <Button variant="outline" onClick={() => editProject(project)}>编辑项目</Button>
      </div>
      {!production && handovers.length > 0 && <div className="studio-handovers" aria-label="当前接棒任务">
        {handovers.map(({ stepKey: key, who, what, when, kind }, index) =>
          <div className="studio-handover" key={key}>
            <div>
              <span>当前轮到</span>
              <strong>{who} · {kind === 'work' && what.startsWith('交付「') ? workflowSteps[key].label : what}</strong>
              <span>{when}</span>
            </div>
            <Button type="button" variant={index === 0 ? 'default' : 'outline'} onClick={() => openHandover(key)}>
              {kind === 'review' ? '查看视频' : kind === 'rework' ? '查看退回意见' : handoverLabels[key] || '打开任务'}
            </Button>
          </div>
        )}
      </div>}
      <div className="studio-project-meta"><span><UserRound size={14}/>{ownerNames || '负责人待分配'}</span>
        {project.reviewerId && <span>审核：{members.find(m => m.id === project.reviewerId)?.name || '已指定'}</span>}
        {(project.start || project.end) && <span><CalendarDays size={14}/>{dateRange(project.start, project.end, project.startPeriod, project.endPeriod)}</span>}
        {project.platforms?.length > 0 && <span>{project.platforms.join(' · ')}</span>}
        {project.sourceTopicId && <a href="#topics"><Link2 size={14}/>来源选题<ArrowUpRight size={12}/></a>}
        {project.link && <a href={project.link} target="_blank" rel="noreferrer"><Link2 size={14}/>内部写稿飞书文档<ArrowUpRight size={12}/></a>}
      </div>
      <div className="prod-tabs" role="group" aria-label="项目视图">
        <button type="button" aria-pressed={!production} onClick={() => production && selectStep(previousSteps.current.get(project.id) || 'topic')}>项目工作区</button>
        <button type="button" aria-pressed={production} onClick={() => !production && selectStep('production')}>生产进度</button>
      </div>
      {!production && <>
      <ProjectLinks key={project.id} project={project} drafts={inputs} syncSource={syncSource} progress={progress}/>
      <div className="studio-track" aria-label="项目进度">
        {['aroll', 'fine', 'retrospective'].map(key => <button key={key} type="button" onClick={() => onStep(key)}>
          {workflowSteps[key].label}<Status label={snapshot.steps.find(s => s.key === key)?.statusLabel} value={status(key)} step={key}/>
          {key === 'retrospective' && progress?.metrics?.rows.length > 0 && <small>{progress.metrics.rows.length} 条作品</small>}
          {progress?.reviews?.[key]?.open > 0 && <small>{progress.reviews[key].open} 条待处理</small>}
        </button>)}
      </div>
      </>}
      {progress?.problem && <small role="alert">{progress.problem}</small>}
    </header>
    {production ? <ProductionPanel key={project.id + '/' + (productionStep || '')} initialStep={productionStep} project={project} snapshot={snapshot} onStep={onStep} request={request} canViewReview={canViewReview}/> : <>
    <div className="studio-phases" aria-label="制作阶段">{workflowGroups.map(item => <button key={item.key} type="button" aria-pressed={item.key === group.key} onClick={() => onStep((item.items.find(candidate => !['done', 'skipped'].includes(status(candidate.key))) || item.items[0]).key)}>
      <strong>{item.label}</strong><span>{count(item.items)}/{item.items.length}</span><progress value={count(item.items)} max={item.items.length} aria-label={item.label + '完成进度'}/>
    </button>)}</div>
    <div className="studio-detail" key={project.id} ref={detail}>
      <div className="studio-steps" aria-label={group.label + '节点'}>{group.items.map(item => {
        const hasStale = upstreamUpdates(project, item.key).length > 0
        const deadlines = projectStages.filter(stage => stageTypesFor(item.key).includes(stage.kind) && stage.status !== '已跳过')
          .map(stage => ({ stage, slot: stagePoint(stage, project) })).filter(item => item.slot !== null)
        return <button type="button" key={item.key} aria-pressed={item.key === step.key} onClick={() => onStep(item.key)}>
          <span>{item.label}{hasStale && <em className="studio-stale-dot" title="上游内容有更新，待核对">待核对</em>}
            {deadlines.map(({ stage, slot }) => <small key={stage.id} className="studio-step-deadline">{deadlines.length > 1 ? stage.name || stage.kind : '计划'} {halfLabel(slot, true)}</small>)}
          </span>
          <Status label={snapshot.steps.find(s => s.key === item.key)?.statusLabel} value={status(item.key)} step={item.key}/><ChevronRight size={14}/>
        </button>
      })}</div>
      <article className="studio-step-card" tabIndex={-1} aria-label={step.label}>
        <div className="studio-step-title"><h3>{step.label}</h3><Status label={snapshot.steps.find(s => s.key === step.key)?.statusLabel} value={status(step.key)} step={step.key}/></div>
        {staleUpstreams.length > 0 && (
          <div role="status" className="studio-notice studio-upstream-banner">
            <span><AlertTriangle size={14}/> 上游「{staleUpstreams.map(u => u.label).join('、')}」有更新，请核对当前内容是否需要同步调整。</span>
            <Button type="button" size="xs" variant="outline" disabled={busyAction === 'ack-' + step.key} onClick={acknowledgeUpstream}>
              <Check size={13}/>已核对无误
            </Button>
          </div>
        )}
        {step.sync ? <div className="studio-sync-meta">
          <span><UserRound size={14}/>负责人　{stepOwner}</span>
          <span>{step.sync} · 支持联动与手动确认</span>
        </div> : <p className="studio-step-help">{step.help}</p>}
        {step.sync && <p className="studio-step-help">{step.help}</p>}
        {(step.deps?.length || step.sources?.length) > 0 && <div className="studio-deps" aria-label="上游节点">{[...new Set([...(step.deps || []), ...(step.sources || [])])].map(key =>
          <button key={key} type="button" onClick={() => onStep(key)}>{['done', 'skipped'].includes(status(key)) && <Check size={13}/>} {workflowSteps[key].label}</button>)}</div>}
        <RelatedLinks project={project} stages={projectStages} step={step}/>
        {step.video && editingSopUrl?.startsWith('https://') && <div className="studio-related"><a href={editingSopUrl} target="_blank" rel="noreferrer">剪辑与审核标准<ArrowUpRight size={12}/></a></div>}
        {step.sync && <StudioSources step={step.key} progress={progress} artifacts={artifacts} onRemoveTopic={busyAction ? null : detachLinkedTopic}/>}
        {step.key === 'cover' && <div className="studio-related">
          <a href={'#cover/' + project.id}>打开封面与文案工具<ArrowUpRight size={14}/></a>
          {progress && !progress.cover && !artifacts && <small>可在封面与文案工具中生成定稿，也可在下方登记外部封面链接后手动确认交付。</small>}
        </div>}
        {step.key === 'publish' && <div className="studio-sources" aria-label="发布前四项定稿清单">
          <div style={{ fontSize: '13px' }}>
            <strong>发布前四项核对提醒（仅供发布前自检，不强制锁死发布）：</strong>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', marginTop: '6px' }}>
              {releaseDeliverables(project, projectStages, progress).map(d => <span key={d.key} style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', color: d.ready ? 'var(--foreground)' : 'var(--muted-foreground)' }}>
                {d.ready ? <Check size={14}/> : '○'} {d.label}
              </span>)}
            </div>
          </div>
        </div>}
        {Object.keys(mergedSteps).filter(key => !extras[key] && mergedSteps[key] === step.key && project.workflow?.steps?.[key]).map(key => {
          const old = project.workflow.steps[key]
          return <details key={key} className="studio-extra"><summary>原{{ collect: '收集选题', record: '录制素材', copy: '标题与文案', community: '社群维护' }[key]}记录 · {members.find(m => m.id === old.ownerId)?.name || owner?.name}</summary>
            <p>{old.text}</p>{old.link && <a href={old.link} target="_blank" rel="noreferrer">{old.link}</a>}
            {!step.video && <Button type="button" variant="outline" size="sm" onClick={() => setDrafts(previous => ({
              ...previous,
              [draftKey]: {
                ...draft,
                baseUpdatedAt: hasLocalDraft && draft.baseUpdatedAt !== undefined ? draft.baseUpdatedAt : (current.updatedAt || ''),
                text: [draft.text, old.text].filter(Boolean).join('\n'),
                link: draft.link || old.link,
                ownerId: draft.ownerId || old.ownerId,
              },
            }))}>并入工作稿</Button>}
          </details>
        })}
        {step.video && <DeliveryList items={(project.workflow?.returns || []).filter(d => d.stepKey === step.key)}/>}
        {step.video
          ? <VideoLane stages={projectStages} step={step} progress={progress} stepState={status(step.key)} onToggleSkip={toggleVideoStepSkip} busySkip={busyAction === 'skip-' + step.key}/>
          : editor(step, current, draft, hasLocalDraft, blockers)}
        {extra && editor(
          extra,
          project.workflow?.steps?.[extra.key] || {},
          Object.hasOwn(drafts, project.id + '/' + extra.key) ? drafts[project.id + '/' + extra.key] : (project.workflow?.steps?.[extra.key] || {}),
          Object.hasOwn(drafts, project.id + '/' + extra.key),
          []
        )}
      </article>
    </div>
    </>}
  </section>
}
