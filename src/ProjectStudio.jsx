import React, { useState } from 'react'
import { ArrowUpRight, CalendarDays, Check, ChevronRight, Clapperboard, FileText, FolderKanban, Link2, Sparkles, UserRound } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { dateRange, monthLabel, videoReviewLink } from './model.js'
import { latestStageVideo, linkedStage, stageTypesFor, workflowBlockers, workflowGroups, workflowStatus, workflowSteps } from './studio-model.js'
import { ReviewBadge } from './ReviewWorkflow.jsx'
import './studio.css'

const editingSopUrl = import.meta.env.VITE_WORKBENCH_EDITING_SOP_URL?.trim()
const labels = { todo: '未开始', draft: '进行中', done: '已确认', review: '待审核', changes: '待修改' }

function Status({ value }) {
  return <span className="studio-state" data-state={value}>{value === 'done' ? <Check size={13}/> : <i/>}{labels[value]}</span>
}

function RelatedLinks({ project, stages, step }) {
  const originals = [...new Set([project.link, ...stages.filter(stage => stageTypesFor(step.key).includes(stage.kind)).map(stage => stage.link)].filter(Boolean))]
  return originals.length > 0 && <div className="studio-related">
    {originals.map((link, index) => <a key={link} href={link} target="_blank" rel="noreferrer"><Link2 size={14}/>{link === project.link ? '项目文档' : '阶段资料 ' + index}<ArrowUpRight size={12}/></a>)}
  </div>
}

function VideoLane({ project, stages, step, editStage }) {
  const active = latestStageVideo(stages, step.key)
  const rounds = stages.filter(stage => stageTypesFor(step.key).includes(stage.kind))
    .flatMap(stage => stage.videos || []).filter(video => video.review?.status === 'changes_requested').length
  return <div className="studio-video-lane">
    {active && <a className="studio-video-card" href={videoReviewLink(active.stage.id, active.video.id)}>
      <Clapperboard size={20}/><span><strong>{active.video.name}</strong><small>{active.stage.kind} · 当前版本</small></span><ReviewBadge review={active.video.review}/><ArrowUpRight size={15}/>
    </a>}
    {rounds >= 3 && <p className="studio-notice">已退回 {rounds} 轮。请先汇总剩余意见，再确定返修与最终验收安排。</p>}
    <div className="studio-video-actions">{stageTypesFor(step.key).map(kind => {
      const stage = stages.find(item => item.kind === kind)
      return <Button key={kind} size="sm" type="button" variant="outline" onClick={() => editStage(project, stage, kind)}>
        {stage ? (stage.videos?.length ? '管理' : '上传') + kind : '添加' + kind + '节点'}
      </Button>
    })}</div>
  </div>
}

function StepEditor({ step, project, members, current, draft, onDraft, blockers, request, save }) {
  const [work, setWork] = useState('')
  const [derived, setDerived] = useState('')
  const [problem, setProblem] = useState('')
  const [source, setSource] = useState(null)
  const [showAssist, setShowAssist] = useState(false)
  const [instruction, setInstruction] = useState('')
  const projectLink = current.link || project.link
  const documentLink = draft.link || projectLink
  const canRead = /\/\b(?:docx|wiki)\//.test(documentLink || '')
  const isMobileNoAi = typeof window !== 'undefined' && !window.webkit?.messageHandlers?.localCli && window.matchMedia?.('(max-width: 860px)').matches

  async function act(kind, task) {
    setWork(kind)
    setProblem('')
    try { await task() } catch (error) { setProblem(error.message || '操作失败，请稍后重试') }
    finally { setWork('') }
  }

  function update(value) { onDraft({ ...draft, ...value }) }

  return <form className="studio-form" onSubmit={event => event.preventDefault()}>
    <div className="studio-fields">
      <label>执行人<select value={draft.ownerId || ''} onChange={event => update({ ownerId: event.target.value })}>
        <option value="">沿用项目负责人</option>{members.map(member => <option key={member.id} value={member.id}>{member.name}</option>)}
      </select></label>
      <label>节点资料链接<input type="url" placeholder="粘贴文档或素材链接" value={draft.link || ''} onChange={event => update({ link: event.target.value })}/></label>
    </div>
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
        const result = await request('content.assist', { projectId: project.id, key: step.key, instruction, text: source?.text || draft.text || '' })
        setDerived(result.text)
      })}><Sparkles size={14}/>{work === 'ai' ? '正在起草…' : '生成草稿'}</Button>
      {source?.truncated && <small>文档较长。本次使用读取到的前段正文。</small>}
      {derived && <div className="studio-ai-result"><label>AI 草稿<textarea value={derived} onChange={event => setDerived(event.target.value)} rows={8}/></label>
        <Button size="sm" variant="outline" type="button" onClick={() => { update({ text: [draft.text, derived].filter(Boolean).join('\n\n').slice(0, 36000) }); setDerived(''); setShowAssist(false) }}>追加到工作稿</Button>
      </div>}
    </div>}
    <label>工作稿<textarea value={draft.text || ''} onChange={event => update({ text: event.target.value })} maxLength={36000} rows={8} placeholder={step.hint || step.help}/></label>
    {blockers.length > 0 && <p className="studio-notice">确认交付前，请先确认 {blockers.map(key => workflowSteps[key].label).join('、')}。</p>}
    {problem && <p role="alert" className="form-error">{problem}</p>}
    <div className="studio-save">
      {current.confirmedAt && <small>已确认版本 · 修改后请重新确认</small>}
      <Button size="sm" type="button" variant="outline" disabled={Boolean(work)} onClick={() => act('save', () => save('workflow.step', project.id, { ...draft, key: step.key }))}>{work === 'save' ? '保存中…' : '保存草稿'}</Button>
      <Button size="sm" type="button" disabled={Boolean(work) || blockers.length > 0} onClick={() => act('confirm', () => save('workflow.step', project.id, { ...draft, key: step.key, confirm: true }))}>{work === 'confirm' ? '确认中…' : '确认交付'}</Button>
    </div>
  </form>
}

export default function ProjectStudio({ project, projects, stages, members, stepKey, onProject, onStep, editProject, editStage, request, save, newProject }) {
  const [drafts, setDrafts] = useState({})
  if (!project) return <div className="panel studio-blank"><FolderKanban size={28}/><h2>开始一个内容项目</h2><Button onClick={newProject}>新建项目</Button></div>

  const projectStages = stages.filter(stage => stage.projectId === project.id)
  const group = workflowGroups.find(entry => entry.items.some(item => item.key === stepKey)) || workflowGroups[0]
  const step = group.items.find(item => item.key === stepKey) || group.items.find(item => workflowStatus(project, projectStages, item.key) !== 'done') || group.items[0]
  const status = key => workflowStatus(project, projectStages, key)
  const count = items => items.filter(item => status(item.key) === 'done').length
  const scheduleNode = linkedStage(projectStages, step.key)
  const current = project.workflow?.steps?.[step.key] || { ownerId: scheduleNode?.ownerId || '', link: scheduleNode?.link || '' }
  const draftKey = project.id + '/' + step.key
  const draft = drafts[draftKey] || current
  const blockers = workflowBlockers(project, projectStages, step.key)
  const artifacts = project.workflow?.artifacts
  const owner = members.find(member => member.id === project.ownerId)
  const stepOwner = members.find(member => member.id === (latestStageVideo(projectStages, step.key)?.stage.ownerId || current.ownerId || project.ownerId))

  return <section className="studio">
    <header className="studio-project">
      <div className="studio-project-context">
        <label className="studio-project-picker"><FolderKanban size={16}/><select aria-label="当前协作项目" value={project.id} onChange={event => onProject(event.target.value)}>
          {projects.map(row => <option key={row.id} value={row.id}>{row.name} · {monthLabel(row.month)}</option>)}
        </select></label>
        <Button variant="outline" size="sm" onClick={() => editProject(project)}>编辑项目</Button>
      </div>
      <h2>{project.name}</h2>
      <div className="studio-project-meta"><span><UserRound size={14}/>{owner?.name || '负责人待分配'}</span>
        <span><CalendarDays size={14}/>{dateRange(project.start, project.end, project.startPeriod, project.endPeriod)}</span>
        {project.platforms?.length > 0 && <span>{project.platforms.join(' · ')}</span>}
        {project.link && <a href={project.link} target="_blank" rel="noreferrer"><Link2 size={14}/>飞书或项目文档<ArrowUpRight size={12}/></a>}
      </div>
    </header>
    <div className="studio-phases" aria-label="制作阶段">{workflowGroups.map(item => <button key={item.key} type="button" aria-pressed={item.key === group.key} onClick={() => onStep((item.items.find(candidate => status(candidate.key) !== 'done') || item.items[0]).key)}>
      <strong>{item.label}</strong><span>{count(item.items)}/{item.items.length}</span><progress value={count(item.items)} max={item.items.length} aria-label={item.label + '完成进度'}/>
    </button>)}</div>
    <div className="studio-detail">
      <div className="studio-steps" aria-label={group.label + '节点'}>{group.items.map(item => <button type="button" key={item.key} aria-pressed={item.key === step.key} onClick={() => onStep(item.key)}>
        <span>{item.label}</span><Status value={status(item.key)}/><ChevronRight size={14}/>
      </button>)}</div>
      <article className="studio-step-card">
        <div className="studio-step-title"><h3>{step.label}</h3><Status value={status(step.key)}/></div>
        <p className="studio-step-help">{step.help}</p>
        {(step.deps?.length || step.sources?.length) > 0 && <div className="studio-deps" aria-label="上游节点">{[...new Set([...(step.deps || []), ...(step.sources || [])])].map(key =>
          <button key={key} type="button" onClick={() => onStep(key)}>{status(key) === 'done' && <Check size={13}/>} {workflowSteps[key].label}</button>)}</div>}
        <RelatedLinks project={project} stages={projectStages} step={step}/>
        {step.video && editingSopUrl?.startsWith("https://") && <div className="studio-related"><a href={editingSopUrl} target="_blank" rel="noreferrer">剪辑与审核标准<ArrowUpRight size={12}/></a></div>}
        {step.key === 'collect' && <Button className="studio-shortcut" size="sm" variant="outline" asChild><a href="#topics">打开选题中台<ArrowUpRight size={14}/></a></Button>}
        {['cover', 'copy'].includes(step.key) && <div className="studio-cover">
          {step.key === 'cover' && artifacts?.coverImageUrl && <img src={artifacts.coverImageUrl} alt="项目已保存的封面"/>}
          <div>{artifacts?.coverTitle && <strong>{artifacts.coverTitle}</strong>}
            {step.key === 'copy' && artifacts?.post && <><p>{artifacts.titles?.join(' · ')}</p><Button size="sm" variant="ghost" onClick={() => setDrafts(previous => ({ ...previous, [draftKey]: { ...draft, text: [...(artifacts.titles || []), artifacts.post].join('\n') } }))}>用封面工作室生成的文案</Button></>}
            <Button size="sm" variant="outline" asChild><a href={'#cover/' + project.id}>打开封面与文案<ArrowUpRight size={14}/></a></Button>
          </div>
        </div>}
        {step.video ? <VideoLane project={project} stages={projectStages} step={step} editStage={editStage}/> :
          <StepEditor key={draftKey} step={step} project={project} members={members} current={current} draft={draft}
            onDraft={next => setDrafts(previous => ({ ...previous, [draftKey]: next }))} blockers={blockers} request={request} save={async (...args) => {
              await save(...args)
              setDrafts(previous => { const { [draftKey]: removed, ...remaining } = previous; return remaining })
            }}/>}
        {step.video && stepOwner && <p className="studio-step-help studio-video-owner">项目负责人　{stepOwner.name}</p>}
      </article>
    </div>
  </section>
}
