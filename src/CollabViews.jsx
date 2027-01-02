import { Picker } from './components/ui/Picker.jsx'
import React, { useMemo, useState } from 'react'
import { AlertTriangle, ArrowUpRight, CalendarDays, ChevronDown, ChevronRight, CircleCheck, FolderKanban, Layers3, LayoutGrid, List, ListFilter, Pencil, Plus, Search, Users, X } from 'lucide-react'
import { Card } from './components/ui/card.jsx'
import { Button } from './components/ui/button.jsx'
import { Badge as UIBadge } from './components/ui/badge.jsx'
import { MemberAvatar } from './components/MemberAvatar.jsx'
import { VideoDropButton } from './VideoReview.jsx'
import { ExternalLink, OwnerOptions, options, projectFieldLabels } from './editors.jsx'
import { linkedStepKey, isTimelineNode, timelineKinds, timelineLabel } from './studio-model.js'
import {
  categories, colors, countCarryoverProjects, dateRange, filterCollabProjects, filterTaskPairs,
  isCarryoverProject, isProjectFinished, isProjectOverdue, isStageOverdue,
  kinds, monthLabel, projectCategories, projectOwnerIds, projectStates,
  reviewKinds, shortDate, stageEffectiveOwnerIds, stageEnd, stageLabel, stagePeriod, stageStart,
  stageStates, todayDate, videoReviewLink,
} from './model.js'
import './studio.css'
import './project-overview.css'

export { countCarryoverProjects, filterCollabProjects, filterTaskPairs, stageEffectiveOwnerIds }

const statusStyle = { '已排期': 'secondary', '已完成': 'secondary', '已发布': 'secondary', '进行中': 'secondary', '推进中': 'secondary', '已跳过': 'outline' }
const statusTone = {
  '已完成': 'success',
  '已发布': 'success',
  '进行中': 'info',
  '推进中': 'info',
  '已排期': 'info',
  '暂定': 'warning',
  '已停滞': 'warning',
  '已取消': 'cancelled',
}

export function CollabBadge({ value }) {
  return <UIBadge variant={statusStyle[value] || 'outline'} className={'status-badge ' + (statusTone[value] || '')}><i/>{value}</UIBadge>
}

export function CollabAvatar({ member }) {
  const name = typeof member === 'string' ? member : (member?.name || '')
  return <MemberAvatar name={name} showUnassigned/>
}

export function CollabOwners({ members }) {
  const list = (members || []).filter(Boolean)
  if (!list.length) return <CollabAvatar member={null}/>
  if (list.length === 1) return <CollabAvatar member={list[0]}/>
  return <span className="owners-list" title={list.map(member => member.name).join('、')}>
    {list.map(member => <CollabAvatar key={member.id} member={member}/>)}
  </span>
}

export function CollabToolbar({ month, setMonth, months = [], members = [], filters, onFilter, onClearFilters, includeCarryover = true, onToggleCarryover, carryoverCount = 0, searchRef, page, stages = [] }) {
  const [filtersOpen, setFiltersOpen] = useState(false)
  const overview = page === 'overview'
  const timeline = page === 'timeline'
  const nodeKinds = useMemo(() => timeline ? [...new Set([...timelineKinds,
    ...stages.filter(stage => isTimelineNode(stage) && stage.status !== '已跳过').map(stage => stage.kind),
  ])] : [], [timeline, stages])
  const filterCount = [filters.owner, filters.type, filters.status, timeline && filters.node].filter(Boolean).length
  const filteredBy = Boolean(filterCount || filters.query)
  const ownerLabel = page === 'tasks' ? '全部执行人' : '全部负责人'
  return <div className={overview ? 'toolbar overview-toolbar' : 'toolbar'}>
    {page !== 'timeline' && <>
      <div className="select-box month-select">
        <CalendarDays size={15}/>
        <Picker aria-label="月度筛选" value={month || ''} onChange={event => setMonth(event.target.value)}>
          <option value="">全部月度</option>
          {months.map(item => <option key={item} value={item}>{monthLabel(item)}</option>)}
        </Picker>
        <ChevronDown size={14}/>
      </div>
      {month && carryoverCount > 0 && (
        <button type="button" className={'studio-carryover-chip' + (includeCarryover ? ' is-active' : '')}
          aria-pressed={includeCarryover} onClick={() => onToggleCarryover?.(!includeCarryover)}
          title="显示前序月份尚未完结的跨月项目">
          含跨月未完结 ({carryoverCount})
        </button>
      )}
    </>}
    {overview && <Button type="button" variant="outline" className="overview-filter-toggle" aria-expanded={filtersOpen}
      aria-controls="overview-filters" onClick={() => setFiltersOpen(open => !open)}>
      <ListFilter size={15}/>筛选{filterCount > 0 && ' ' + filterCount}<ChevronDown size={14}/>
    </Button>}
    {page !== 'timeline' && <div className="filter-divider"/>}
    <div id={overview ? 'overview-filters' : undefined} className="collab-selects" data-expanded={filtersOpen}>
      <label className="select-box">
        <Users size={15}/>
        <Picker aria-label={page === 'tasks' ? '执行人筛选' : '负责人筛选'} value={filters.owner} onChange={event => onFilter('owner', event.target.value)}>
          <OwnerOptions members={members} empty={ownerLabel}/>
          <option value="unassigned">待分配</option>
        </Picker>
        <ChevronDown size={14}/>
      </label>
      <label className="select-box hide-icon-mobile">
        <LayoutGrid size={15}/>
        <Picker aria-label="类型筛选" value={filters.type} onChange={event => onFilter('type', event.target.value)}>
          <option value="">全部类型</option>
          {options(categories)}
        </Picker>
        <ChevronDown size={14}/>
      </label>
      <label className="select-box hide-icon-mobile">
        <ListFilter size={15}/>
        <Picker aria-label="项目状态筛选" value={timeline && filters.node ? 'node:' + filters.node : filters.status}
          onChange={({ target: { value } }) => value.startsWith('node:') ? onFilter('node', value.slice(5)) : onFilter('status', value)}>
          <option value="">全部状态</option>
          {timeline ? <>
            <optgroup label="当前节点">
              {nodeKinds.map(kind => <option key={kind} value={'node:kind:' + kind}>{timelineLabel(kind)}</option>)}
            </optgroup>
            <optgroup label="节点状态">
              {['未开始','进行中','待审核','待修改','已停滞','已完成'].map(state =>
                <option key={state} value={'node:' + state}>节点{state}</option>)}
            </optgroup>
            <optgroup label="项目状态">{options(projectStates)}</optgroup>
          </> : options(projectStates)}
        </Picker>
        <ChevronDown size={14}/>
      </label>
    </div>
    {filteredBy && <Button variant="ghost" size="icon-sm" className="icon-button clear-button" aria-label="清空筛选" onClick={onClearFilters}><X size={16}/></Button>}
    <label className="search">
      <Search size={15}/>
      <input ref={searchRef} aria-label="搜索项目" placeholder="搜索项目…" value={filters.query} onChange={event => onFilter('query', event.target.value)}/>
      <kbd>⌘ K</kbd>
    </label>
  </div>
}

function StatCard({ icon: Icon, title, compactTitle, number, detail, danger = false }) {
  return <Card className="stat panel">
    <div className="stat-label"><span className="stat-icon"><Icon size={17}/></span><span className="overview-stat-full">{title}</span><span className="overview-stat-short" title={title}>{compactTitle || title}</span></div>
    <strong style={danger && number > 0 ? { color: 'var(--destructive)' } : undefined}>{number}</strong>
    <small>{detail}</small>
  </Card>
}

export function OverviewTypeChart({ projects, onFilter, selection }) {
  const counts = categories.map(category => projects.filter(project => projectCategories(project).includes(category)).length)
  const totalTags = counts.reduce((sum, count) => sum + count, 0)
  const ringTotal = totalTags || 1
  let offset = 0
  return <Card className="panel chart-panel">
    <div className="panel-head">
      <div>
        <h2>项目类型分布</h2>
        {totalTags > projects.length && <p>共 {projects.length} 个项目（多标签累计 {totalTags} 项次）</p>}
      </div>
      <span className="panel-icon"><LayoutGrid size={17}/></span>
    </div>
    <div className="type-chart">
      <div className="chart-ring" aria-label={projects.length + ' 个项目'}>
        <svg viewBox="0 0 140 140" aria-hidden>
          <circle cx="70" cy="70" r="54" stroke="var(--muted)" fill="none" strokeWidth="14"/>
          {counts.map((count, index) => {
            if (!count) return null
            const percent = count / ringTotal * 100
            const before = offset
            offset += percent
            return <circle key={index} cx="70" cy="70" r="54" pathLength="100" stroke={colors[index]} fill="none" strokeWidth="14" transform="rotate(-90 70 70)" strokeDashoffset={-before} strokeDasharray={(percent === 100 ? 100 : percent - 0.9) + ' 100'}/>
          })}
        </svg>
        <div><strong>{projects.length}</strong><small>项目总数</small></div>
      </div>
      <div className="type-legend">{categories.map((category, index) => <button key={category} className={selection === category ? 'highlight' : ''} onClick={() => onFilter(selection === category ? '' : category)}><i style={{ background: colors[index] }}/><span>{category}</span><strong>{counts[index]}</strong></button>)}</div>
    </div>
  </Card>
}

export function OverviewOwnerChart({ projects, members, onFilter, selection }) {
  const owners = [...members, { id: '', name: '待分配' }].map(member => ({
    ...member,
    count: projects.filter(project => {
      const ids = projectOwnerIds(project)
      return member.id ? ids.includes(member.id) : ids.length === 0
    }).length,
  })).filter(member => member.count).sort((a, b) => b.count - a.count)
  return <Card className="panel chart-panel">
    <div className="panel-head"><div><h2>负责人分布</h2></div><span className="panel-icon"><Users size={17}/></span></div>
    {owners.length ? <div className="owner-chart">{owners.map(member => <button key={member.id} className={'owner-row' + (selection === (member.id || 'unassigned') ? ' highlight' : '')} onClick={() => { const id = member.id || 'unassigned'; onFilter(selection === id ? '' : id) }}>
      <CollabAvatar member={member}/><span className="bar-track"><i style={{ width: member.count / owners[0].count * 100 + '%' }}/></span><strong>{member.count}</strong>
    </button>)}</div> : <div className="empty">当前暂无项目</div>}
  </Card>
}

export function OverviewProjectTable({ projects, month, owner, edit, onReset, syncControl }) {
  const today = todayDate()
  const ownersOf = project => projectOwnerIds(project).map(owner).filter(Boolean)
  return <Card className="panel overview-project-list">
    <div className="panel-head">
      <div>
        <h2>项目信息 <span className="count-tag">{projects.length}</span></h2>
        <p className="desktop-only-hint">点击字段即可单独修改。</p>
      </div>
      {syncControl}
    </div>
    {projects.length ? <>
      <div className="table-scroll desktop-only-table"><table className="project-table">
        <thead><tr>{['项目名称', '类型', '负责人', '排期', '分发平台', '状态', '文档', '备注'].map(item => <th key={item}>{item}</th>)}</tr></thead>
        <tbody>{projects.map(project => {
          const cats = projectCategories(project)
          const projectOwners = ownersOf(project)
          const overdue = isProjectOverdue(project, today)
          const carryover = isCarryoverProject(project, month)
          const cell = (field, children, title = '') => <button type="button" className="project-cell" aria-label={'编辑「' + project.name + '」的' + projectFieldLabels[field]} title={title || '编辑' + projectFieldLabels[field]} onClick={() => edit(project, field)}>{children}</button>
          return <tr key={project.id}>
            <td><div className="project-name-cell">
              <a className="project-link" href={'#studio/' + project.id}>{project.name}</a>
              {carryover && <span className="studio-carryover-tag">{project.month}</span>}
              {overdue && <span className="studio-overdue-pill">已逾期</span>}
              <Button type="button" variant="ghost" size="icon-xs" className="icon-button project-edit-icon" onClick={() => edit(project)} aria-label={'编辑项目「' + project.name + '」'} title="编辑"><Pencil size={13}/></Button>
            </div></td>
            <td>{cell('category', <span className="project-tags">{cats.map(cat => <CollabBadge key={cat} value={cat}/>)}</span>, cats.join('、'))}</td>
            <td>{cell('ownerId', <CollabOwners members={projectOwners}/>, projectOwners.map(m => m.name).join('、') || '待分配')}</td>
            <td className="numeric">{cell('date', dateRange(project.start, project.end, project.startPeriod, project.endPeriod), [project.start, project.end].filter(Boolean).join(' 至 '))}</td>
            <td>{cell('platforms', <span className="platforms">{project.platforms.length ? project.platforms.map(platform => <span key={platform}>{platform}</span>) : '添加'}</span>)}</td>
            <td>{cell('status', <CollabBadge value={project.status}/>)}</td>
            <td>{project.link ? <div className="project-document-cell"><ExternalLink href={project.link}>打开</ExternalLink>{cell('link', <Pencil size={13}/>)}</div> : cell('link', '添加')}</td>
            <td className="note">{cell('note', <span className="project-note-value">{project.note || '添加'}</span>, project.note)}</td>
          </tr>
        })}</tbody>
      </table></div>
      <div className="mobile-card-list">
        {projects.map(project => {
          const cats = projectCategories(project)
          const projectOwners = ownersOf(project)
          const overdue = isProjectOverdue(project, today)
          const carryover = isCarryoverProject(project, month)
          return <div className="mobile-data-card" key={project.id}>
            <div className="mobile-data-card-top">
              <a className="mobile-data-card-title" href={'#studio/' + project.id}>{project.name}<ChevronRight size={15}/></a>
              <div className="overview-project-status">
                {carryover && <span className="studio-carryover-tag">{project.month}</span>}
                {overdue && <span className="studio-overdue-pill">已逾期</span>}
                <CollabBadge value={project.status}/>
              </div>
            </div>
            <div className="mobile-data-card-meta">
              <span className="project-tags">{cats.map(cat => <CollabBadge key={cat} value={cat}/>)}</span>
              <CollabOwners members={projectOwners}/>
              <span className="numeric">{dateRange(project.start, project.end, project.startPeriod, project.endPeriod)}</span>
            </div>
            {project.platforms.length > 0 && <div className="platforms">{project.platforms.map(p => <span key={p}>{p}</span>)}</div>}
            {project.note && <p className="mobile-data-card-note">{project.note}</p>}
            <div className="mobile-data-card-foot">
              {project.link ? <ExternalLink href={project.link}>项目文档</ExternalLink> : <span/>}
              <Button type="button" variant="ghost" size="icon-xs" className="icon-button project-edit-icon" onClick={() => edit(project)} aria-label={'编辑项目「' + project.name + '」'} title="编辑"><Pencil size={14}/></Button>
            </div>
          </div>
        })}
      </div>
    </> : <div className="empty"><FolderKanban size={25}/><p>{onReset ? '当前筛选下没有项目' : '暂无项目'}</p>
      {onReset && <Button type="button" variant="outline" onClick={onReset}>清空筛选</Button>}</div>}
  </Card>
}

export function OverviewWorkspace({ projects, month, members, filters, onFilter, owner, editProject, onReset, syncControl }) {
  const [chartsOpen, setChartsOpen] = useState(false)
  const today = todayDate()
  const activeScheduled = projects.filter(p => ['已排期', '进行中'].includes(p.status)).length
  const inProgress = projects.filter(p => p.status === '进行中').length
  const needsPlan = projects.filter(p => ['未排期', '暂定'].includes(p.status)).length
  const finished = projects.filter(isProjectFinished).length
  const published = projects.filter(p => p.status === '已发布').length
  const overdueCount = projects.filter(p => isProjectOverdue(p, today)).length
  return <>
    <div className="stats overview-stats">
      <StatCard title="项目总数" compactTitle="总数" icon={FolderKanban} number={projects.length} detail={month ? monthLabel(month) : '全部月度'}/>
      <StatCard title="推进中 / 已排期" compactTitle="推进中" icon={CalendarDays} number={activeScheduled} detail={inProgress > 0 ? `含 ${inProgress} 个进行中` : '排期已确认'}/>
      {overdueCount > 0
        ? <StatCard title="已逾期未完结" compactTitle="已逾期" icon={AlertTriangle} number={overdueCount} detail="已过计划发布日" danger/>
        : <StatCard title="待确认排期" compactTitle="待排期" icon={ListFilter} number={needsPlan} detail="未排期及暂定"/>}
      <StatCard title="已完成" icon={CircleCheck} number={finished} detail={`其中 ${published} 个已发布`}/>
    </div>
    <button type="button" className="overview-charts-toggle" aria-expanded={chartsOpen} aria-controls="overview-charts" onClick={() => setChartsOpen(open => !open)}>
      {chartsOpen ? '收起分布' : '查看分布'}<span>项目类型、负责人</span><ChevronDown size={14}/>
    </button>
    <div className="charts overview-charts" id="overview-charts" data-expanded={chartsOpen}>
      <OverviewTypeChart projects={projects} selection={filters.type} onFilter={value => onFilter('type', value)}/>
      <OverviewOwnerChart projects={projects} members={members} selection={filters.owner} onFilter={value => onFilter('owner', value)}/>
    </div>
    <OverviewProjectTable syncControl={syncControl} projects={projects} month={month} owner={owner} edit={editProject} onReset={month || Object.values(filters).some(Boolean) ? onReset : undefined}/>
  </>
}

export function TasksWorkspace({ allProjects, filteredProjects, data, month, includeCarryover = true, filters = {}, currentUserId = '', owner, edit, startNew, onUploaded }) {
  const [mode, setMode] = useState('table')
  const [status, setStatus] = useState('')
  const [onlyMine, setOnlyMine] = useState(false)
  const today = todayDate()

  const { pairs, visible } = useMemo(() => {
    if (allProjects) {
      return filterTaskPairs(data.stages, allProjects, {
        month,
        includeCarryover,
        filters,
        stageStatus: status,
        onlyMineId: onlyMine ? currentUserId : '',
      })
    }
    const baseProjects = filteredProjects || []
    const projectById = new Map(baseProjects.map(p => [p.id, p]))
    const list = data.stages.filter(s => projectById.has(s.projectId)).map(s => [s, projectById.get(s.projectId)])
      .filter(([s, p]) => !onlyMine || !currentUserId || stageEffectiveOwnerIds(s, p).includes(currentUserId))
    list.sort(([a, pa], [b, pb]) => baseProjects.indexOf(pa) - baseProjects.indexOf(pb) || kinds.indexOf(a.kind) - kinds.indexOf(b.kind))
    return { pairs: list, visible: list.filter(([s]) => !status || s.status === status) }
  }, [allProjects, filteredProjects, data.stages, month, includeCarryover, filters, status, onlyMine, currentUserId])

  const completedInVisible = visible.filter(([stage]) => ['已完成', '已跳过'].includes(stage.status)).length
  const totalCompletedInPairs = pairs.filter(([stage]) => ['已完成', '已跳过'].includes(stage.status)).length
  const distinctProjectsInFilter = useMemo(() => [...new Map(pairs.map(([, p]) => [p.id, p])).values()], [pairs])

  const studioHrefForStage = (project, stage) => {
    const step = linkedStepKey(stage.kind)
    return '#studio/' + project.id + (step ? '/' + step : '')
  }

  return <Card className="panel task-panel">
    <div className="panel-head">
      <div>
        <h2>项目阶段 <span className="count-tag">{visible.length}</span></h2>
        <p>
          {status
            ? `当前状态共 ${visible.length} 个阶段（全部阶段已完成 ${totalCompletedInPairs}/${pairs.length}）`
            : `${completedInVisible} / ${visible.length} 个阶段已完成或跳过`}
        </p>
      </div>
      <div className="panel-actions" style={{ flexWrap: 'wrap' }}>
        {currentUserId && (
          <Button type="button" size="sm" variant={onlyMine ? 'default' : 'outline'} aria-pressed={onlyMine} onClick={() => setOnlyMine(v => !v)}>
            只看我的任务
          </Button>
        )}
        {distinctProjectsInFilter.length === 1 && (
          <Button type="button" size="sm" variant="outline" onClick={() => startNew(distinctProjectsInFilter[0])}>
            <Plus size={14}/>添加阶段
          </Button>
        )}
        <div className="select-box">
          <ListFilter size={15}/>
          <Picker aria-label="阶段状态" value={status} onChange={event => setStatus(event.target.value)}>
            <option value="">所有阶段状态</option>
            {options(stageStates)}
          </Picker>
          <ChevronDown size={14}/>
        </div>
        <div className="tabs">
          <button className={mode === 'table' ? 'active' : ''} aria-label="表格" onClick={() => setMode('table')}><List size={17}/></button>
          <button className={mode === 'board' ? 'active' : ''} aria-label="看板" onClick={() => setMode('board')}><LayoutGrid size={17}/></button>
        </div>
      </div>
    </div>
    {!visible.length ? <div className="empty"><Layers3 size={25}/><p>当前筛选下没有阶段任务</p></div> : mode === 'table' ? <>
      <div className="table-scroll desktop-only-table"><table>
        <thead><tr>{['项目', '阶段', '状态', '执行人', '排期', '资料与协作'].map(item => <th key={item}>{item}</th>)}</tr></thead>
        <tbody>{visible.map(([stage, project], index) => {
          const overdue = isStageOverdue(stage, project, today)
          const label = stageLabel(stage)
          return <tr key={stage.id}>
            <td>{index === 0 || visible[index - 1][1].id !== project.id ? <div className="task-project">
              <a className="project-link" href={'#studio/' + project.id}>{project.name}</a>
              <Button variant="ghost" size="icon-sm" className="icon-button small" aria-label={'为 ' + project.name + ' 添加阶段'} title="添加阶段" onClick={() => startNew(project)}><Plus size={14}/></Button>
            </div> : null}</td>
            <td>
              <button className="project-link" title="点击编辑阶段排期与状态" onClick={() => edit(project, stage)}>
                {label}<Pencil size={12}/>
              </button>
            </td>
            <td>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                <CollabBadge value={stage.status}/>
                {overdue && <span className="studio-overdue-pill">已逾期</span>}
              </span>
            </td>
            <td><CollabOwners members={stage.ownerId ? [owner(stage.ownerId)] : projectOwnerIds(project).map(owner)}/></td>
            <td className="numeric">{dateRange(stageStart(stage, project), stageEnd(stage, project), stagePeriod(stage, project, true), stagePeriod(stage, project, false))}</td>
            <td>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                <a className="text-button" href={studioHrefForStage(project, stage)}>去协作<ArrowUpRight size={12}/></a>
                {stage.link && <ExternalLink href={stage.link}>阶段资料</ExternalLink>}
                {stage.videos?.length ? <a className="text-button" href={videoReviewLink(stage.id, stage.videos.at(-1).id)}>打开审片</a>
                  : reviewKinds.includes(stage.kind) ? <VideoDropButton stage={stage} onUploaded={onUploaded} onClick={() => edit(project, stage)}/> : null}
              </div>
            </td>
          </tr>
        })}</tbody>
      </table></div>
      <div className="mobile-card-list">
        {visible.map(([stage, project]) => {
          const overdue = isStageOverdue(stage, project, today)
          const label = stageLabel(stage)
          return <div className="mobile-data-card" key={stage.id}>
            <div className="mobile-data-card-top">
              <div>
                <button type="button" className="mobile-data-card-title" style={{ border: 0, background: 'transparent', padding: 0, textAlign: 'left' }} onClick={() => edit(project, stage)}>
                  {label} <Pencil size={13}/>
                </button>
                <a className="mobile-data-card-sub" href={'#studio/' + project.id} style={{ display: 'block', marginTop: '2px' }}>{project.name} ↗</a>
              </div>
              <div style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
                {overdue && <span className="studio-overdue-pill">已逾期</span>}
                <CollabBadge value={stage.status}/>
              </div>
            </div>
            <div className="mobile-data-card-meta">
              <CollabOwners members={stage.ownerId ? [owner(stage.ownerId)] : projectOwnerIds(project).map(owner)}/>
              <span className="numeric">{dateRange(stageStart(stage, project), stageEnd(stage, project), stagePeriod(stage, project, true), stagePeriod(stage, project, false))}</span>
            </div>
            <div className="mobile-data-card-foot">
              <div style={{ display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' }}>
                <a className="text-button" href={studioHrefForStage(project, stage)}>去协作 ↗</a>
                {stage.link && <ExternalLink href={stage.link}>阶段资料</ExternalLink>}
                {stage.videos?.length ? <a className="text-button" href={videoReviewLink(stage.id, stage.videos.at(-1).id)}>打开审片 →</a>
                  : reviewKinds.includes(stage.kind) ? <VideoDropButton stage={stage} onUploaded={onUploaded} onClick={() => edit(project, stage)}/> : null}
              </div>
              <div style={{ display: 'flex', gap: '4px' }}>
                <Button type="button" size="xs" variant="ghost" onClick={() => startNew(project)} aria-label={'为 ' + project.name + ' 添加阶段'} title="添加阶段"><Plus size={13}/>阶段</Button>
                <Button type="button" size="xs" variant="ghost" onClick={() => edit(project, stage)} aria-label={'编辑 ' + label}><Pencil size={13}/>编辑</Button>
              </div>
            </div>
          </div>
        })}
      </div>
    </> : <div className="board">
      {stageStates.filter(label => !status || label === status).map(label => <div className="board-column" key={label}>
        <div className="board-heading"><CollabBadge value={label}/><span>{visible.filter(([stage]) => stage.status === label).length}</span></div>
        {visible.filter(([stage]) => stage.status === label).map(([stage, project]) => {
          const overdue = isStageOverdue(stage, project, today)
          return <div key={stage.id} className="board-card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '6px' }}>
              <button type="button" style={{ border: 0, background: 'transparent', padding: 0, textAlign: 'left', fontWeight: 600 }} onClick={() => edit(project, stage)}>
                {stageLabel(stage)}
              </button>
              {overdue && <span className="studio-overdue-pill">逾期</span>}
            </div>
            <small><a href={'#studio/' + project.id} className="text-button">{project.name}</a></small>
            <span>{shortDate(stageEnd(stage, project))}　{(stage.ownerId ? owner(stage.ownerId)?.name : projectOwnerIds(project).map(id => owner(id)?.name).filter(Boolean).join('、')) || '待分配'}</span>
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', marginTop: '6px', paddingTop: '6px', borderTop: '1px solid var(--border)' }}>
              <a className="text-button" href={studioHrefForStage(project, stage)} style={{ fontSize: '11px' }}>去协作 ↗</a>
              {stage.link && <ExternalLink href={stage.link}>资料</ExternalLink>}
              {stage.videos?.length > 0 && <a className="text-button" href={videoReviewLink(stage.id, stage.videos.at(-1).id)} style={{ fontSize: '11px' }}>审片</a>}
              <button type="button" className="text-button" style={{ fontSize: '11px', marginLeft: 'auto' }} onClick={() => startNew(project)} title={'为 ' + project.name + ' 添加阶段'}>＋阶段</button>
            </div>
          </div>
        })}
      </div>)}
    </div>}
  </Card>
}
