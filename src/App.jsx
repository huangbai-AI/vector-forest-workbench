import './theme.css'
import './style.css'
import { Badge as UIBadge } from './components/ui/badge.jsx'
import { Card } from './components/ui/card.jsx'
import { Button } from './components/ui/button.jsx'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import * as Dialog from '@radix-ui/react-dialog'
import { BarChart3, Bell, Blocks, BookOpen, Bot, CalendarDays, Check, ChevronDown, ChevronRight, CircleCheck, Clapperboard, Clock, Download, FolderKanban, GitBranch, Layers3, LayoutGrid, List, ListFilter, Menu, MoreHorizontal, Pencil, Plus, Receipt, Search, Share, Smartphone, UserRound, Users, WandSparkles, X } from 'lucide-react'
import { categories, colors, dateRange, kinds, monthLabel, projectStates, shortDate, stageEnd, stagePeriod, stageStart, stageStates, todayDate, reviewKinds, videoReviewLink } from './model.js'
import { Editor, ExternalLink, options, OwnerOptions, projectFieldLabels } from './editors.jsx'
import Timeline from './Timeline.jsx'
import VideoReview from './VideoReview.jsx'
import { CoverWorkspace } from './Creation.jsx'
import TopicLibrary from './TopicLibrary.jsx'
import ReviewWorkspace from './ReviewWorkspace.jsx'
import { AccountControl, AccountProvider, useAccount } from './Account.jsx'
import Analytics from './Analytics.jsx'
import ProjectStudio from './ProjectStudio.jsx'
import AgentDock from './AgentDock.jsx'
import { AttendanceWorkspace, ExpensesWorkspace } from './TeamOps.jsx'
import SkillLibrary from './SkillLibrary.jsx'

const pages = [
  ['studio', '项目协作', FolderKanban, '按项目交接选题、脚本、视频、封面和发布资料。'],
  ['overview', '项目总览', LayoutGrid, '按月查看项目分布、排期状态与负责人。'],
  ['timeline', '排期甘特图', GitBranch, '一条时间条看总排期，菱形标出已安排的阶段。'],
  ['tasks', '任务进展', Layers3, '查看各项目阶段、执行人和完成情况。'],
  ['review', '审片中台', Clapperboard, ''],
  ['topics', '选题中台', BookOpen, '查看团队选题和参考视频。'],
  ['cover', '封面与文案', WandSparkles, '使用项目脚本、飞书文档或自备内容制作封面和文案。'],
  ['skills', 'Skill', Blocks, '管理团队共享 Skill，支持上传自动解析用途、重新上传或读取 GitHub 仓库更新。'],
  ['analytics', '数据看板', BarChart3, '查看各平台的整体表现、账号增长和作品数据。'],
  ['expenses', '报销', Receipt, '提交有发票或无发票报销，随时查看报销进度。'],
  ['attendance', '请假加班', Clock, ''],
]
const statusStyle = { '已排期':'secondary', '已完成':'default', '进行中':'secondary' }
const statusTone = { '暂定':'warning', '已停滞':'warning', '已取消':'cancelled' }
const emptyFilters = { owner:'', type:'', status:'', query:'' }
const currentRoute = () => {
  const route = location.hash.slice(1)
  return pages.some(page => page[0] === route.split('/')[0]) ? route : 'studio'
}

function Badge({ value }) {
  return <UIBadge variant={statusStyle[value] || 'outline'} className={'status-badge ' + (statusTone[value] || '')}><i/>{value}</UIBadge>
}

function Avatar({ member }) {
  const name = member?.name || ''
  if (!name || name === '待分配') return <span className="owner"><span aria-hidden className="avatar">—</span>待分配</span>
  return <span className="owner" title={name}><span className="avatar">{name.slice(-2)}</span>{name.length > 2 && name}</span>
}

function Stat({ icon: Icon, title, number, detail }) {
  return <Card className="stat panel"><div className="stat-label"><span className="stat-icon"><Icon size={17}/></span>{title}</div><strong>{number}</strong><small>{detail}</small></Card>
}

function TypeChart({ projects, onFilter, selection }) {
  const counts = categories.map(category => projects.filter(project => project.category === category).length)
  let offset = 0
  return <Card className="panel chart-panel">
    <div className="panel-head"><div><h2>项目类型分布</h2><p>按归属月份统计</p></div><span className="panel-icon"><LayoutGrid size={17}/></span></div>
    <div className="type-chart">
      <div className="chart-ring" aria-label={projects.length + ' 个项目'}>
        <svg viewBox="0 0 140 140" aria-hidden>
          <circle cx="70" cy="70" r="54" stroke="var(--muted)" fill="none" strokeWidth="14"/>
          {counts.map((count,index) => {
            if (!count) return null
            const percent = count/projects.length*100
            const before = offset
            offset += percent
            return <circle key={index} cx="70" cy="70" r="54" pathLength="100" stroke={colors[index]} fill="none" strokeWidth="14" transform="rotate(-90 70 70)" strokeDashoffset={-before} strokeDasharray={(percent === 100 ? 100 : percent-0.9) + ' 100'}/>
          })}
        </svg>
        <div><strong>{projects.length}</strong><small>项目总数</small></div>
      </div>
      <div className="type-legend">{categories.map((category,index) => <button key={category} className={selection === category ? 'highlight' : ''} onClick={() => onFilter(selection === category ? '' : category)}><i style={{background:colors[index]}}/><span>{category}</span><strong>{counts[index]}</strong></button>)}</div>
    </div>
  </Card>
}

function OwnerChart({ projects, members, onFilter, selection }) {
  const owners = [...members, { id:'', name:'待分配' }].map(member => ({ ...member, count:projects.filter(project => project.ownerId === member.id).length })).filter(member => member.count).sort((a,b) => b.count-a.count)
  return <Card className="panel chart-panel">
    <div className="panel-head"><div><h2>负责人分布</h2><p>按项目负责人统计</p></div><span className="panel-icon"><Users size={17}/></span></div>
    {owners.length ? <div className="owner-chart">{owners.map((member) => <button key={member.id} className={'owner-row'+(selection === (member.id || 'unassigned') ? ' highlight' : '')} onClick={() => { const id = member.id || 'unassigned'; onFilter(selection === id ? '' : id) }}>
      <Avatar member={member}/><span className="bar-track"><i style={{width:member.count/owners[0].count*100+'%'}}/></span><strong>{member.count}</strong>
    </button>)}</div> : <div className="empty">当前暂无项目</div>}
  </Card>
}

function Empty({ children }) {
  return <div className="empty"><FolderKanban size={25}/><p>{children}</p></div>
}

function ProjectTable({ projects, owner, edit }) {
  return <Card className="panel">
    <div className="panel-head"><div><h2>项目信息 <span className="count-tag">{projects.length}</span></h2><p>点击字段可修改，也可点「编辑」修改整条项目信息。</p></div></div>
    {projects.length ? <>
      <div className="table-scroll desktop-only-table"><table className="project-table">
        <thead><tr>{['项目名称','类型','负责人','排期','分发平台','状态','文档','备注'].map(item => <th key={item}>{item}</th>)}</tr></thead>
        <tbody>{projects.map(project => {
          const cell = (field, children, title = '') => <button type="button" className="project-cell" aria-label={'编辑「' + project.name + '」的' + projectFieldLabels[field]} title={title || '编辑' + projectFieldLabels[field]} onClick={() => edit(project,field)}>{children}</button>
          return <tr key={project.id}>
            <td><div className="project-name-cell">
              <a className="project-link" href={'#studio/' + project.id}>{project.name}</a>
              <Button type="button" variant="outline" size="xs" onClick={() => edit(project)} aria-label={'编辑项目「' + project.name + '」'}><Pencil size={12}/>编辑</Button>
            </div></td>
            <td>{cell('category',<Badge value={project.category}/>)}</td>
            <td>{cell('ownerId',<Avatar member={owner(project.ownerId)}/>)}</td>
            <td className="numeric">{cell('date',dateRange(project.start,project.end,project.startPeriod,project.endPeriod),[project.start,project.end].filter(Boolean).join(' 至 '))}</td>
            <td>{cell('platforms',<span className="platforms">{project.platforms.length ? project.platforms.map(platform => <span key={platform}>{platform}</span>) : '添加'}</span>)}</td>
            <td>{cell('status',<Badge value={project.status}/>)}</td>
            <td>{project.link ? <div className="project-document-cell"><ExternalLink href={project.link}>打开</ExternalLink>{cell('link',<Pencil size={13}/>)}</div> : cell('link','添加')}</td>
            <td className="note">{cell('note',<span className="project-note-value">{project.note || '添加'}</span>,project.note)}</td>
          </tr>
        })}</tbody>
      </table></div>
      <div className="mobile-card-list">
        {projects.map(project => (
          <div className="mobile-data-card" key={project.id}>
            <div className="mobile-data-card-top">
              <a className="mobile-data-card-title" href={'#studio/' + project.id}>{project.name}<ChevronRight size={15}/></a>
              <Badge value={project.status}/>
            </div>
            <div className="mobile-data-card-meta">
              <Badge value={project.category}/>
              <Avatar member={owner(project.ownerId)}/>
              <span className="numeric">{dateRange(project.start,project.end,project.startPeriod,project.endPeriod)}</span>
            </div>
            {project.platforms.length > 0 && <div className="platforms">{project.platforms.map(p => <span key={p}>{p}</span>)}</div>}
            {project.note && <p className="mobile-data-card-note">{project.note}</p>}
            <div className="mobile-data-card-foot">
              {project.link ? <ExternalLink href={project.link}>项目文档</ExternalLink> : <span/>}
              <Button type="button" variant="outline" size="xs" onClick={() => edit(project)}><Pencil size={12}/>编辑</Button>
            </div>
          </div>
        ))}
      </div>
    </> : <Empty>当前筛选下没有项目</Empty>}
  </Card>
}

function Tasks({ projects, data, owner, edit, startNew }) {
  const [mode, setMode] = useState('table')
  const [status, setStatus] = useState('')
  const projectById = new Map(projects.map(project => [project.id, project]))
  const pairs = data.stages.filter(stage => projectById.has(stage.projectId)).map(stage => [stage,projectById.get(stage.projectId)])
  pairs.sort(([a,pa],[b,pb]) => projects.indexOf(pa)-projects.indexOf(pb) || kinds.indexOf(a.kind)-kinds.indexOf(b.kind))
  const visible = pairs.filter(([stage]) => !status || stage.status === status)
  return <Card className="panel task-panel">
    <div className="panel-head"><div><h2>项目阶段 <span className="count-tag">{visible.length}</span></h2><p>{pairs.filter(([stage]) => stage.status === '已完成').length} 个阶段已完成</p></div>
      <div className="panel-actions">
        <div className="select-box"><ListFilter size={15}/><select aria-label="阶段状态" value={status} onChange={event => setStatus(event.target.value)}><option value="">所有阶段状态</option>{options(stageStates)}</select><ChevronDown size={14}/></div>
        <div className="tabs"><button className={mode==='table'?'active':''} aria-label="表格" onClick={() => setMode('table')}><List size={17}/></button><button className={mode==='board'?'active':''} aria-label="看板" onClick={() => setMode('board')}><LayoutGrid size={17}/></button></div>
      </div>
    </div>
    {!visible.length ? <Empty>当前筛选下没有阶段</Empty> : mode === 'table' ? <>
      <div className="table-scroll desktop-only-table"><table>
        <thead><tr>{['项目','阶段','状态','执行人','排期','资料'].map(item => <th key={item}>{item}</th>)}</tr></thead>
        <tbody>{visible.map(([stage,project],index) => <tr key={stage.id}>
          <td>{index === 0 || visible[index-1][1].id !== project.id ? <div className="task-project">{project.name}<Button variant="ghost" size="icon-sm" className="icon-button small" aria-label={'为 ' + project.name + ' 添加阶段'} title="添加阶段" onClick={() => startNew(project)}><Plus size={14}/></Button></div> : null}</td>
          <td><button className="project-link" title={stage.name} onClick={() => edit(project,stage)}>{stage.kind}<ChevronRight size={14}/></button></td>
          <td><Badge value={stage.status}/></td>
          <td><Avatar member={owner(stage.ownerId || project.ownerId)}/></td>
          <td className="numeric">{dateRange(stageStart(stage,project),stageEnd(stage,project),stagePeriod(stage,project,true),stagePeriod(stage,project,false))}</td>
          <td>{stage.link && <ExternalLink href={stage.link}>阶段资料</ExternalLink>}
            {stage.videos?.length ? <a className="text-button" href={videoReviewLink(stage.id, stage.videos.at(-1).id)}>打开审片</a>
              : reviewKinds.includes(stage.kind) ? <button className="text-button" onClick={()=>edit(project,stage)}>上传视频</button> : !stage.link && '—'}</td>
        </tr>)}</tbody>
      </table></div>
      <div className="mobile-card-list">
        {visible.map(([stage, project]) => (
          <div className="mobile-data-card" key={stage.id} onClick={() => edit(project, stage)}>
            <div className="mobile-data-card-top">
              <strong className="mobile-data-card-title">{stage.kind}</strong>
              <Badge value={stage.status}/>
            </div>
            <small className="mobile-data-card-sub">{project.name}</small>
            <div className="mobile-data-card-meta">
              <Avatar member={owner(stage.ownerId || project.ownerId)}/>
              <span className="numeric">{dateRange(stageStart(stage,project),stageEnd(stage,project),stagePeriod(stage,project,true),stagePeriod(stage,project,false))}</span>
            </div>
            {(stage.link || stage.videos?.length || reviewKinds.includes(stage.kind)) && (
              <div className="mobile-data-card-foot" onClick={e => e.stopPropagation()}>
                {stage.link ? <ExternalLink href={stage.link}>阶段资料</ExternalLink> : <span/>}
                {stage.videos?.length ? <a className="text-button" href={videoReviewLink(stage.id, stage.videos.at(-1).id)}>打开审片 →</a>
                  : reviewKinds.includes(stage.kind) ? <Button size="xs" variant="outline" onClick={() => edit(project, stage)}>上传视频</Button> : null}
              </div>
            )}
          </div>
        ))}
      </div>
    </> : <div className="board">
      {stageStates.filter(label => !status || label === status).map(label => <div className="board-column" key={label}>
        <div className="board-heading"><Badge value={label}/><span>{visible.filter(([stage]) => stage.status === label).length}</span></div>
        {visible.filter(([stage]) => stage.status === label).map(([stage,project]) => <button key={stage.id} className="board-card" onClick={() => edit(project,stage)}><strong>{stage.kind}</strong><small>{project.name}</small><span>{shortDate(stageEnd(stage,project))}　{owner(stage.ownerId || project.ownerId)?.name || '待分配'}</span></button>)}
      </div>)}
    </div>}
  </Card>
}

const mobilePrimaryTabs = [
  ['studio', '协作', FolderKanban],
  ['review', '审片', Clapperboard],
  ['topics', '选题', BookOpen],
  ['overview', '总览', LayoutGrid],
]
const mobileSecondaryLabels = {
  timeline: '甘特图',
  tasks: '任务',
  cover: '封面',
  skills: 'Skill',
  analytics: '看板',
  expenses: '报销',
  attendance: '请假加班',
}

function isRunningStandalone() {
  if (typeof window === 'undefined') return false
  return Boolean(
    window.WorkbenchMobileApp ||
    window.navigator?.standalone ||
    window.matchMedia?.('(display-mode: standalone)').matches ||
    window.webkit?.messageHandlers?.localCli
  )
}

function App() {
  const { user, setUser, openAccount } = useAccount()
  const [data, setData] = useState(null)
  const [problem, setProblem] = useState('')
  const [route, setRoute] = useState(currentRoute)
  const [page, reviewStageId, reviewVideoId] = route.split('/')
  const [studioProjectId, setStudioProjectId] = useState('')
  const [month, setMonth] = useState(null)
  const [filters, setFilters] = useState(emptyFilters)
  const [editor, setEditor] = useState(null)
  const [toast, setToast] = useState(null)
  const [agentOpen, setAgentOpen] = useState(false)
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  const [installOpen, setInstallOpen] = useState(false)
  const [installPrompt, setInstallPrompt] = useState(null)
  const [standalone, setStandalone] = useState(isRunningStandalone)
  const [agentWidth, setAgentWidth] = useState(() => {
    const saved = Number(localStorage.getItem('workbench-agent-width'))
    return Number.isFinite(saved) && saved >= 300 && saved <= 760 ? saved : 370
  })
  const [reviewContext, setReviewContext] = useState(null)
  const [reviewTarget, setReviewTarget] = useState(null)
  const [reviewAlert, setReviewAlert] = useState(null)
  const writing = useRef(false)
  const seenReviews = useRef(null)
  const toastTimer = useRef()
  const search = useRef()
  const monthOnce = useRef(null)

  function updateData(next) {
    setData(current => current && current.revision > next.revision ? current : next)
  }

  async function refresh() {
    const response = await fetch('/api/workbench')
    if (response.status === 401) {
      setData(null)
      setUser(null)
      return null
    }
    if (!response.ok) throw new Error('暂时无法读取工作台')
    const next = await response.json()
    setUser(next.currentAccount)
    updateData(next)
    if (!monthOnce.current) {
      const current = todayDate().slice(0,7)
      const months = [...new Set(next.projects.map(project => project.month))].sort()
      monthOnce.current = months.includes(current) ? current : months.at(-1) || current
      setMonth(monthOnce.current)
    }
    setProblem('')
    return next
  }

  useEffect(() => {
    const changePage = () => {
      setRoute(currentRoute())
      setEditor(null)
      setMobileNavOpen(false)
      window.scrollTo(0, 0)
    }
    const focusSearch = event => {
      if (event.key === 'Escape' && mobileNavOpen) {
        setMobileNavOpen(false)
        return
      }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setAgentOpen(value => !value)
        return
      }
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === 'k' && search.current) {
        event.preventDefault()
        search.current.focus()
      }
    }
    const syncOnWake = () => {
      if (!document.hidden) refresh().catch(error => setProblem(error.message))
    }
    const onBeforeInstall = event => {
      event.preventDefault()
      setInstallPrompt(event)
    }
    const onInstalled = () => {
      setInstallPrompt(null)
      setStandalone(true)
      setInstallOpen(false)
    }
    addEventListener('hashchange',changePage)
    addEventListener('keydown',focusSearch)
    addEventListener('focus',syncOnWake)
    document.addEventListener('visibilitychange',syncOnWake)
    addEventListener('beforeinstallprompt',onBeforeInstall)
    addEventListener('appinstalled',onInstalled)
    return () => {
      removeEventListener('hashchange',changePage)
      removeEventListener('keydown',focusSearch)
      removeEventListener('focus',syncOnWake)
      document.removeEventListener('visibilitychange',syncOnWake)
      removeEventListener('beforeinstallprompt',onBeforeInstall)
      removeEventListener('appinstalled',onInstalled)
      clearTimeout(toastTimer.current)
    }
  },[mobileNavOpen])

  useEffect(() => {
    setData(null)
    setEditor(null)
    seenReviews.current = null
    setReviewAlert(null)
    refresh().catch(error => setProblem(error.message))
  },[user?.id])

  useEffect(() => {
    if (!user?.id) return
    const timer = setInterval(() => {
      if (!document.hidden && !writing.current) refresh().catch(() => {})
    }, 8000)
    return () => clearInterval(timer)
  }, [user?.id])

  useEffect(() => {
    if (!data || !user) return
    const submitted = data.stages.flatMap(stage => {
      const project = data.projects.find(p => p.id === stage.projectId)
      if (!project) return []
      return (stage.videos || [])
        .filter(v => v.review?.status === 'submitted')
        .map(v => ({
          key: `${v.id}:${v.review.submittedAt || ''}`,
          projectId: project.id,
          projectName: project.name,
          stageId: stage.id,
          stageKind: stage.kind,
          videoId: v.id,
          videoName: v.name,
          submitter: v.review.submitter || '',
          submittedById: v.review.submittedBy?.id || '',
        }))
    })
    if (seenReviews.current === null) {
      seenReviews.current = new Set(submitted.map(item => item.key))
      return
    }
    const fresh = submitted.find(item => !seenReviews.current.has(item.key))
    for (const item of submitted) seenReviews.current.add(item.key)
    if (fresh && fresh.submittedById !== user.id && fresh.submitter !== user.name) {
      setReviewAlert(fresh)
      const title = '有一条视频待审'
      const body = `${fresh.submitter ? fresh.submitter + ' 提交了 ' : ''}「${fresh.projectName} · ${fresh.stageKind}」`
      try {
        window.webkit?.messageHandlers?.notify?.postMessage({ title, body })
      } catch {}
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        new Notification(title, { body })
      } else if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
        Notification.requestPermission().then(perm => {
          if (perm === 'granted') new Notification(title, { body })
        }).catch(() => {})
      }
    }
  }, [data?.revision, user?.id])

  useEffect(() => {
    if (!user) return
    request('activity.visit', { route }).catch(error => notify(error.message, true))
  },[route, user?.id])

  function notify(message, danger = false) {
    clearTimeout(toastTimer.current)
    setToast({message,danger})
    toastTimer.current = setTimeout(() => setToast(null),4500)
  }

  async function save(action, id, input) {
    if (writing.current) throw new Error('上一项修改正在保存，请稍后重试')
    writing.current = true
    try {
      let currentRevision = data.revision
      let response = await fetch('/api/workbench', {
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ action,id,input,revision:currentRevision }),
      })
      let next = await response.json()
      if (response.status === 409) {
        const latest = await refresh()
        if (!id && latest && Number.isFinite(latest.revision)) {
          response = await fetch('/api/workbench', {
            method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ action,id,input,revision:latest.revision }),
          })
          next = await response.json()
        }
      } else if (response.status === 401) {
        await refresh()
      }
      if (!response.ok) throw new Error(next.error || '暂时无法保存')
      updateData(next)
      if (action === 'project.save' && !id && month && month !== input.month) setMonth(input.month)
      if (action === 'project.save' && !id && page === 'studio') location.hash = '#studio/' + next.projects.at(-1).id
      notify({ 'project.save': '项目已保存', 'stage.save': '阶段已保存', 'workflow.cover': '已保存到项目' }[action] || (input.confirm ? '节点已确认交付' : '草稿已保存'))
      return next
    } finally {
      writing.current = false
    }
  }

  async function request(action, input) {
    const response = await fetch('/api/workbench', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, input }) })
    const result = await response.json()
    if (response.status === 401) await refresh()
    if (!response.ok) throw new Error(result.error || '操作失败，请稍后重试')
    return result
  }

  const months = useMemo(() => [...new Set([month,...(data?.projects || []).map(project => project.month)].filter(Boolean))].sort().reverse(), [data,month])
  const projectsForMonth = useMemo(() => (data?.projects || []).filter(project => !month || project.month === month),[data,month])
  const filtered = useMemo(() => projectsForMonth.filter(project =>
    (!filters.type || project.category === filters.type) && (!filters.status || project.status === filters.status) &&
    (!filters.owner || project.ownerId === (filters.owner === 'unassigned' ? '' : filters.owner)) &&
    (!filters.query.trim() || [project.name,project.note,...project.platforms].join(' ').toLowerCase().includes(filters.query.trim().toLowerCase()))
  ).sort((first,second) => (first.end || '9999').localeCompare(second.end || '9999')), [projectsForMonth, filters])
  const owner = id => {
    const index = data?.members.findIndex(member => member.id === id)
    return index >= 0 ? data.members[index] : null
  }
  const filter = (key,value) => setFilters(current => ({...current,[key]:value}))
  const editProject = (record, field) => setEditor({ type:'project', record, field, month:month || todayDate().slice(0,7) })
  const editStage = (project, record, date, period) => setEditor({ type:'stage', project, record, date, period })
  const editStudioStage = (project, record, kind) => setEditor({ type:'stage', project, record, kind })
  const activePage = pages.find(item => item[0] === page)
  const planned = filtered.filter(project => project.status === '已排期').length
  const needsPlan = filtered.filter(project => ['未排期','暂定'].includes(project.status)).length
  const finished = filtered.filter(project => project.status === '已完成').length
  const filteredBy = Object.values(filters).some(Boolean)
  const selectedStudio = data?.projects.find(project => project.id === (reviewStageId || studioProjectId)) || projectsForMonth[0] || data?.projects[0]
  const selectedCoverId = reviewStageId === '~' ? '' : reviewStageId || studioProjectId
  const pendingReviewCount = useMemo(() => (data?.stages || []).reduce((sum, st) =>
    sum + (st.videos || []).filter(v => v.review?.status === 'submitted').length, 0), [data?.stages])
  const isSecondaryMobilePage = !mobilePrimaryTabs.some(([key]) => key === page)
  const sections = [['协作', ['studio', 'overview', 'timeline', 'tasks', 'review']], ['内容工具', ['topics', 'cover', 'skills']], ['复盘', ['analytics']], ['行政', ['expenses', 'attendance']]]
  function selectProject(id, tab) {
    setStudioProjectId(id)
    location.hash = '#' + tab + (id ? '/' + id : tab === 'cover' ? '/~' : '')
  }

  function triggerInstall() {
    setMobileNavOpen(false)
    setInstallOpen(true)
  }

  async function confirmNativeInstall() {
    if (!installPrompt) return
    installPrompt.prompt()
    const choice = await installPrompt.userChoice.catch(() => null)
    if (choice?.outcome === 'accepted') {
      setInstallPrompt(null)
      setInstallOpen(false)
    }
  }

  const navHref = key => '#' + key + (
    key === 'cover' && page === 'studio' && selectedStudio ? '/' + selectedStudio.id
      : key === 'studio' && page === 'cover' && selectedCoverId ? '/' + selectedCoverId
        : ''
  )

  if (page === 'review' && reviewStageId && data && user) {
    const stage=data.stages.find(item=>item.id===reviewStageId)
    const video=stage?.videos?.find(item=>item.id===reviewVideoId)
    const project=stage && data.projects.find(item=>item.id===stage.projectId)
    if (stage && video && project) return <><VideoReview key={video.id} stage={stage} project={project} video={video}
      reworkOwner={owner(video.review?.rework?.ownerId)?.name} refreshAuth={refresh} onReviewUpdated={updateData}/><AccountControl floating/></>
    return <div className="sign-in"><Card className="sign-in-card"><h1>找不到这版视频</h1><Button asChild><a href="#review">返回审片中台</a></Button></Card></div>
  }

  const agentContext = {
    page,
    pageTitle: activePage[1],
    projectId: page === 'review' ? (reviewContext?.projectId || '') : (selectedStudio?.id || ''),
    projectName: page === 'review' ? (reviewContext?.projectName || '') : (selectedStudio?.name || ''),
    ...(page === 'review' && reviewContext ? {
      stageId: reviewContext.stageId,
      stageKind: reviewContext.stageKind,
      videoId: reviewContext.videoId,
      videoName: reviewContext.videoName,
    } : {}),
    summary: [
      activePage[1],
      page === 'studio' && selectedStudio?.name ? `项目「${selectedStudio.name}」` : '',
      page === 'review' && reviewContext?.projectName ? `项目「${reviewContext.projectName}」` : '',
      page === 'review' && reviewContext?.videoName ? `视频「${reviewContext.videoName}」` : '',
      month && !['studio', 'review', 'topics', 'cover', 'skills', 'analytics', 'expenses', 'attendance'].includes(page) ? `月份 ${month}` : '',
    ].filter(Boolean).join(' · '),
  }

  function changeAgentWidth(nextWidth) {
    const max = Math.max(360, Math.min(760, Math.floor(window.innerWidth * 0.5)))
    const clamped = Math.max(300, Math.min(max, Math.round(nextWidth)))
    setAgentWidth(clamped)
    localStorage.setItem('workbench-agent-width', String(clamped))
  }

  const showMobileNewProject = ['studio', 'overview', 'timeline', 'tasks'].includes(page)

  return <div className={'workspace' + (agentOpen && user ? ' has-agent-dock' : '') + (mobileNavOpen ? ' is-mobile-nav-open' : '')}
    style={agentOpen && user ? { '--agent-dock-width': agentWidth + 'px' } : undefined} key={user?.id || 'guest'}>
    <aside className="sidebar">
      <div className="sidebar-head">
        <a className="brand" href="#studio"><span className="brand-mark"><Layers3 size={21}/></span><span><strong>向量森林</strong><small>项目工作台</small></span></a>
      </div>
      <nav aria-label="工作台">
        {sections.map(([section, keys]) => <React.Fragment key={section}>
          <span className="studio-nav-group">{section}</span>
          {pages.filter(([key]) => keys.includes(key)).map(([key,label,Icon]) => <a key={key}
            href={navHref(key)}
            aria-current={page === key ? 'page' : undefined} className={'navitem'+(page === key ? ' active' : '')}>
            <Icon size={18}/><span>{label}</span>
            {key === 'review' && pendingReviewCount > 0 && <em className="nav-badge">{pendingReviewCount}</em>}
            {page === key && <i/>}
          </a>)}
        </React.Fragment>)}
      </nav>
      {!standalone && <button type="button" className="sidebar-download-entry" onClick={triggerInstall}>
        <Smartphone size={15}/><span>下载手机 / 电脑客户端</span>
      </button>}
      <AccountControl/>
    </aside>
    <div className="main">
      <div className="topbar">
        <div className="topbar-lead">
          <span className="mobile-app-brand" aria-hidden="true"><Layers3 size={16}/></span>
          <div className="breadcrumbs"><span className="breadcrumbs-root">项目工作台</span><ChevronRight className="breadcrumbs-sep" size={14}/><strong>{activePage[1]}</strong></div>
        </div>
        <div className="topbar-actions">
          {user && <Button variant={agentOpen ? 'default' : 'outline'} size="sm" className="topbar-agent-btn" onClick={() => setAgentOpen(value => !value)} title="打开云端 Agent 侧栏 (⌘⇧K)"><Bot size={16}/><span>云端 Agent</span></Button>}
          <Button size="sm" className={'topbar-new-btn' + (!showMobileNewProject ? ' hide-on-mobile' : '')} onClick={() => editProject()} disabled={!data || !user}><Plus size={16}/><span className="hide-text-xs">新建项目</span><span className="show-text-xs">新建</span></Button>
          <button type="button" className="mobile-account-pill" onClick={openAccount} aria-label={user ? `账号：${user.name}` : '登录账号'}>
            {user ? <span className="mobile-account-avatar">{user.name.slice(-2)}</span> : <UserRound size={16}/>}
          </button>
        </div>
      </div>
      <main className={'content' + (page === 'review' ? ' is-review-page' : '')}>
        <header className="page-heading"><h1>{activePage[1]}</h1>{activePage[3] && <p>{activePage[3]}</p>}</header>
        {user === null ? <Card className="panel account-welcome"><h2>登录后开始协作</h2><p>你的选题、修改意见和操作记录会自动保留姓名与账号，手机与电脑端同时在线同步。</p><div className="account-welcome-actions"><Button onClick={openAccount}>登录账号</Button>{!standalone && <Button variant="outline" onClick={triggerInstall}><Download size={15}/>下载客户端</Button>}</div></Card>
        : data ? (page==='studio' ? <ProjectStudio project={selectedStudio} projects={data.projects} stages={data.stages} members={data.members}
          stepKey={reviewVideoId} onProject={id => selectProject(id, 'studio')} onStep={key => { location.hash = '#studio/' + selectedStudio.id + '/' + key }}
          editProject={editProject} editStage={editStudioStage} request={request} save={save} newProject={() => editProject()}/>
        : page==='topics' ? <TopicLibrary members={data.members} refreshAuth={refresh}/>
        : page==='review' ? <ReviewWorkspace projects={data.projects} stages={data.stages} members={data.members} refreshAuth={refresh} onUpdated={updateData} save={save} request={request} newProject={() => editProject()} editStage={editStage} onContextChange={setReviewContext} initialTarget={reviewTarget} onTargetConsumed={() => setReviewTarget(null)}/>
        : page==='cover' ? <CoverWorkspace projects={data.projects} refreshAuth={refresh}
          workspaceProjectId={selectedCoverId} workflow={data.projects.find(project => project.id === selectedCoverId)?.workflow}
          onProjectChange={id => selectProject(id, 'cover')} onSaveOutput={(id, artifacts) => save('workflow.cover', id, artifacts)}/>
        : page==='skills' ? <SkillLibrary refreshAuth={refresh}/>
        : page==='analytics' ? <Analytics/>
        : page==='expenses' ? <ExpensesWorkspace members={data.members} refreshAuth={refresh}/>
        : page==='attendance' ? <AttendanceWorkspace members={data.members} refreshAuth={refresh}/> : <>
          <div className="toolbar">
            <div className="select-box month-select"><CalendarDays size={17}/><select aria-label="月度筛选" value={month || ''} onChange={event => setMonth(event.target.value)}><option value="">全部月度</option>{months.map(item => <option key={item} value={item}>{monthLabel(item)}</option>)}</select><ChevronDown size={15}/></div>
            <div className="filter-divider"/>
            <label className="select-box"><Users size={15}/><select aria-label="负责人筛选" value={filters.owner} onChange={event => filter('owner',event.target.value)}><OwnerOptions members={data.members} empty="全部负责人"/><option value="unassigned">待分配</option></select><ChevronDown size={14}/></label>
            <label className="select-box hide-icon-mobile"><LayoutGrid size={15}/><select aria-label="类型筛选" value={filters.type} onChange={event => filter('type',event.target.value)}><option value="">全部类型</option>{options(categories)}</select><ChevronDown size={14}/></label>
            <label className="select-box hide-icon-mobile"><ListFilter size={15}/><select aria-label="项目状态筛选" value={filters.status} onChange={event => filter('status',event.target.value)}><option value="">全部状态</option>{options(projectStates)}</select><ChevronDown size={14}/></label>
            {filteredBy && <Button variant="ghost" size="icon-sm" className="icon-button clear-button" aria-label="清空筛选" onClick={() => setFilters(emptyFilters)}><X size={17}/></Button>}
            <label className="search"><Search size={17}/><input ref={search} aria-label="搜索项目" placeholder="搜索项目…" value={filters.query} onChange={event => filter('query',event.target.value)}/><kbd>⌘ K</kbd></label>
          </div>
          {page === 'overview' && <>
            <div className="stats">
              <Stat title="项目总数" icon={FolderKanban} number={filtered.length} detail={month ? monthLabel(month) : '全部月度'}/>
              <Stat title="已排期" icon={CalendarDays} number={planned} detail="排期已确认"/>
              <Stat title="待确认排期" icon={ListFilter} number={needsPlan} detail="未排期及暂定"/>
              <Stat title="已完成" icon={CircleCheck} number={finished} detail="项目已完成"/>
            </div>
            <div className="charts">
              <TypeChart projects={filtered} selection={filters.type} onFilter={value => filter('type',value)}/>
              <OwnerChart projects={filtered} members={data.members} selection={filters.owner} onFilter={value => filter('owner',value)}/>
            </div>
            <ProjectTable projects={filtered} owner={owner} edit={editProject}/>
          </>}
          {page === 'timeline' && <Timeline data={data} projects={filtered} month={month} owner={owner} editProject={editProject} editStage={editStage} save={save} notify={notify}/>}
          {page === 'tasks' && <Tasks data={data} projects={filtered} owner={owner} edit={editStage} startNew={editStage}/>}
        </>) : <Card className="panel empty">{problem ? <><p>{problem}</p><Button variant="outline" onClick={() => refresh().catch(error => setProblem(error.message))}>重新读取</Button></> : '正在读取项目…'}</Card>}
      </main>
    </div>
    <div className={'mobile-sheet-backdrop' + (mobileNavOpen ? ' is-open' : '')} aria-hidden={!mobileNavOpen} onClick={() => setMobileNavOpen(false)}/>
    <section className={'mobile-app-sheet' + (mobileNavOpen ? ' is-open' : '')} aria-label="全部功能面板" aria-hidden={!mobileNavOpen}>
      <div className="mobile-sheet-grabber" aria-hidden="true"/>
      <div className="mobile-sheet-head">
        <strong>工作台全部功能</strong>
        <button type="button" className="icon-button" aria-label="收起面板" onClick={() => setMobileNavOpen(false)}><X size={18}/></button>
      </div>
      <div className="mobile-sheet-grid">
        {pages.map(([key, label, Icon]) => (
          <a key={key} href={navHref(key)} onClick={() => setMobileNavOpen(false)}
            className={'mobile-app-tile' + (page === key ? ' active' : '')}>
            <span className="mobile-app-tile-icon">
              <Icon size={20}/>
              {key === 'review' && pendingReviewCount > 0 && <em>{pendingReviewCount}</em>}
            </span>
            <span>{label}</span>
          </a>
        ))}
      </div>
      <div className="mobile-sheet-foot">
        <button type="button" className="mobile-sheet-action" onClick={() => { setMobileNavOpen(false); openAccount() }}>
          <span className="mobile-account-avatar">{user ? user.name.slice(-2) : <UserRound size={15}/>}</span>
          <span>{user ? `${user.name} · 账号与记录` : '登录账号'}</span>
        </button>
        {!standalone && <button type="button" className="mobile-sheet-action is-outline" onClick={triggerInstall}>
          <Download size={15}/><span>下载独立安装包</span>
        </button>}
      </div>
    </section>
    <nav className="mobile-bottom-nav" aria-label="手机快捷导航">
      {mobilePrimaryTabs.map(([key, label, Icon]) => (
        <a key={key} href={navHref(key)} aria-current={page === key ? 'page' : undefined}
          className={'mobile-tab' + (page === key ? ' active' : '')}
          onClick={() => setMobileNavOpen(false)}>
          <span className="mobile-tab-icon">
            <Icon size={20}/>
            {key === 'review' && pendingReviewCount > 0 && <em className="mobile-tab-badge">{pendingReviewCount}</em>}
          </span>
          <span>{label}</span>
        </a>
      ))}
      <button type="button" className={'mobile-tab' + (mobileNavOpen || isSecondaryMobilePage ? ' active' : '')}
        aria-expanded={mobileNavOpen} onClick={() => setMobileNavOpen(v => !v)}>
        <span className="mobile-tab-icon"><Layers3 size={20}/></span>
        <span>{isSecondaryMobilePage ? (mobileSecondaryLabels[page] || '工作台') : '工作台'}</span>
      </button>
    </nav>
    {editor && <Editor editor={editor} data={data} close={() => setEditor(null)} save={save} onUploaded={setData}/>}
    {user && <AgentDock open={agentOpen} width={agentWidth} onResize={changeAgentWidth} onClose={() => setAgentOpen(false)} context={agentContext} request={request} onDataChanged={refresh}/>}
    <Dialog.Root open={installOpen} onOpenChange={setInstallOpen}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay"/>
        <Dialog.Content className="dialog-content install-guide-dialog">
          <div className="dialog-head">
            <Dialog.Title>下载「向量森林」独立客户端</Dialog.Title>
            <Dialog.Description>支持安卓、苹果 iPhone 与 Mac 独立安装，数据实时同步，同一账号可多端同时登录。</Dialog.Description>
          </div>
          <Dialog.Close className="icon-button dialog-close" aria-label="关闭安装窗口"><X size={18}/></Dialog.Close>
          <div className="install-guide-steps">
            <div className="install-guide-card">
              <strong>安卓手机独立安装包（Android APK）</strong>
              <p className="install-card-desc">原生壳独立 App，支持相册上传视频/发票、持久登录与全屏手势。</p>
              <Button asChild size="sm"><a href="/downloads/workbench-android.apk" download="向量森林工作台-安卓版.apk"><Download size={15}/>下载安卓安装包 (.apk)</a></Button>
            </div>
            <div className="install-guide-card">
              <strong>苹果手机独立安装包（iPhone / iPad）</strong>
              <p className="install-card-desc">点击下载安装描述文件后，打开系统「设置 → 已下载描述文件 → 安装」，即生成全屏独立桌面 App。</p>
              <Button asChild size="sm" variant="outline"><a href="/downloads/workbench-ios.mobileconfig"><Download size={15}/>下载苹果安装包 (.mobileconfig)</a></Button>
            </div>
            <div className="install-guide-card">
              <strong>macOS 桌面客户端（Apple / Intel 通用）</strong>
              <p className="install-card-desc">内置本机 ChatGPT / 反重力 / LibTV CLI 零费用桥接。</p>
              <Button asChild size="sm" variant="outline"><a href="/downloads/workbench-macos.dmg" download="向量森林工作台-线上团队版.dmg"><Download size={15}/>下载 Mac 客户端 (.dmg)</a></Button>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
    {reviewAlert && <div className="review-alert-popup" role="alertdialog" aria-label="新视频待审提醒">
      <div className="review-alert-head"><Bell size={16}/><strong>有一条视频待审</strong><button type="button" className="icon-button" aria-label="关闭提醒" onClick={() => setReviewAlert(null)}><X size={15}/></button></div>
      <p>{reviewAlert.submitter ? `${reviewAlert.submitter} 提交了 ` : ''}「{reviewAlert.projectName} · {reviewAlert.stageKind}」</p>
      <div className="review-alert-actions">
        <Button size="sm" variant="ghost" onClick={() => setReviewAlert(null)}>稍后</Button>
        <Button size="sm" onClick={() => {
          setReviewTarget({ projectId: reviewAlert.projectId, stageId: reviewAlert.stageId, videoId: reviewAlert.videoId })
          setReviewAlert(null)
          location.hash = '#review'
        }}>立即去审片</Button>
      </div>
    </div>}
    {toast && <div className={'toast'+(toast.danger ? ' alert':'')} role="status">{toast.danger ? <X size={17}/> : <Check size={17}/>} {toast.message}</div>}
  </div>
}

createRoot(document.querySelector('#root')).render(<AccountProvider><App/></AccountProvider>)
