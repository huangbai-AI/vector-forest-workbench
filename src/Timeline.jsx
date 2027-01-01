import { useConfirm } from './components/ui/confirm.jsx'
import { Picker } from './components/ui/Picker.jsx'
import { Tooltip } from './components/ui/controls.jsx'
import { Card } from './components/ui/card.jsx'
import { Button } from './components/ui/button.jsx'
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowUpRight, CalendarDays, CalendarRange, Check, ChevronRight, FolderKanban, Layers3, Link2, Link2Off, Plus } from 'lucide-react'
import { addDays, timelineProjects, halfDate, halfLabel, halfNumber, halfPeriod, isProjectClosed, isProjectFinished, isProjectOverdue, isStageOverdue, milestoneStatus, monthLabel, projectFirst, projectLast, projectOwnerIds, release, stageColors, kinds, stageEnd, stageLabel, stagePoint, stageSlotRange, todayDate } from './model.js'
import { CollabBadge } from './CollabViews.jsx'
import { timelineKinds, timelineLabel } from './studio-model.js'
import './studio.css'
import './timeline-nodes.css'

const nodeLabel = stage => stage.name && stage.name !== stage.kind ? stageLabel(stage) : timelineLabel(stage.kind)
const columns = { '半天': 34, '天': 20, '周': 12 }
const weekday = ['日', '一', '二', '三', '四', '五', '六']
const slotStyle = (slot, base, width, edge = false) => ({ left: (slot - base) * width + (edge ? 0 : width / 2) })
const rangeFields = (start, end) => ({ start: halfDate(start), startPeriod: halfPeriod(start), end: halfDate(end), endPeriod: halfPeriod(end) })

// 只绘制日期轴的一段，临近两端时平移窗口，保留屏幕上原来的日期和像素偏移。
const windowDays = 252
const sideDays = windowDays / 2

// 悬停只更新当前行，避免跨过每个半天都重新计算全部项目的节点。
function TrackBody({ children, pointerSlot, base, width, onPointerMove, ...props }) {
  const [hover, setHover] = useState(null)
  const viewport = hover?.viewport
  useEffect(() => {
    if (!viewport) return
    const clear = () => setHover(null)
    viewport.addEventListener('scroll', clear)
    return () => viewport.removeEventListener('scroll', clear)
  }, [viewport])

  function trackPointer(event) {
    onPointerMove(event)
    if (event.pointerType === 'touch' || event.buttons || event.target.closest('button')) {
      setHover(null)
      return
    }
    const slot = pointerSlot(event)
    if (slot === hover?.slot) return
    const viewport = event.currentTarget.closest('.timeline-scroll')
    setHover({ slot, viewport, left: viewport.scrollLeft })
  }

  return <div {...props} onPointerMove={trackPointer} onPointerDownCapture={() => setHover(null)} onPointerLeave={() => setHover(null)}>
    {children}
    {hover && <div aria-hidden className="timeline-slot-hover" style={{
      ...slotStyle(hover.slot, base, width, true),
      '--view-start': (hover.left - (hover.slot - base) * width) + 'px',
    }}>
      <span className="timeline-slot-hint">{halfLabel(hover.slot, true)}<span>双击添加节点</span></span>
    </div>}
  </div>
}

export default function Timeline({ data, filters, owner, editProject, editStage, save, notify, syncControl }) {
  const ask = useConfirm()
  const projects = useMemo(() => timelineProjects(data.projects, filters), [data.projects, filters])
  const [zoom, setZoom] = useState('半天')
  const [show, setShow] = useState('')
  const [choosing, setChoosing] = useState(false)
  const [picked, setPicked] = useState('')
  const [preview, setPreview] = useState(null)
  const dragging = Boolean(preview)
  const [shiftChildren, setShiftChildren] = useState(true)
  const [focusedProjectId, setFocusedProjectId] = useState('')
  const scroll = useRef(null)
  const active = useRef(null)
  const openingRow = useRef(null)
  const pendingSlot = useRef(null)
  const positioned = useRef(false)
  const width = columns[zoom]
  const today = todayDate()

  // 从其他页面跳转时，即使有筛选也能定位到目标项目。
  useEffect(() => {
    const checkFocus = () => {
      try {
        const raw = sessionStorage.getItem('workbench-focus-project')
        if (!raw) return
        sessionStorage.removeItem('workbench-focus-project')
        const parsed = JSON.parse(raw)
        if (parsed?.projectId) {
          setFocusedProjectId(parsed.projectId)
          setShow(parsed.projectId)
        }
      } catch {}
    }
    checkFocus()
    window.addEventListener('hashchange', checkFocus)
    return () => window.removeEventListener('hashchange', checkFocus)
  }, [projects.length])

  const visibleProjects = useMemo(() => {
    if (!focusedProjectId || projects.some(p => p.id === focusedProjectId)) return projects
    const extra = (data?.projects || []).find(p => p.id === focusedProjectId)
    return extra ? [extra, ...projects] : projects
  }, [projects, data?.projects, focusedProjectId])

  const stageByProject = useMemo(() => {
    const groups = new Map(visibleProjects.map(project => [project.id, []]))
    for (const stage of data.stages) groups.get(stage.projectId)?.push(stage)
    return groups
  }, [data.stages, visibleProjects])

  const [base, setBase] = useState(() => halfNumber(today, 'am') - sideDays * 2)
  const start = halfDate(base)
  const days = useMemo(() => Array.from({ length: windowDays }, (_, index) => addDays(start, index)), [start])
  const todaySlot = halfNumber(today, 'am')
  const firstSaturday = (6 - new Date(start + 'T00:00:00Z').getUTCDay()) * 2

  const months = useMemo(() => days.reduce((runs, day) => {
    const key = day.slice(0, 7)
    if (runs.at(-1)?.month === key) runs.at(-1).days++
    else runs.push({ month: key, days: 1 })
    return runs
  }, []), [days])

  const weeks = useMemo(() => {
    if (zoom !== '周') return []
    const runs = []
    for (const day of days) {
      const dow = new Date(day + 'T00:00:00Z').getUTCDay()
      if (!runs.length || dow === 1) {
        runs.push({ first: day, last: day, days: 1, hasToday: day === today })
      } else {
        const cur = runs.at(-1)
        cur.last = day
        cur.days++
        if (day === today) cur.hasToday = true
      }
    }
    return runs
  }, [days, zoom, today])

  const fit = windowDays * width * 2
  const trackWidth = () => scroll.current.clientWidth - (scroll.current.querySelector('.timeline-fixed')?.offsetWidth || 0)
  function jumpTo(slot) {
    if (!scroll.current || slot === null) return
    const left = Math.floor(slot / 2) * 2 - Math.round(trackWidth() / (width * 6)) * 2
    if (left < base || (left - base) * width + trackWidth() > fit) {
      pendingSlot.current = left
      setBase(Math.floor(slot / 2) * 2 - sideDays * 2)
    } else {
      scroll.current.scrollLeft = (left - base) * width
    }
  }

  function extendAxis(event) {
    const el = event.currentTarget
    if (active.current || pendingSlot.current !== null || !el.clientWidth) return
    const margin = width * 42
    if (el.scrollLeft >= margin && el.scrollWidth - el.clientWidth - el.scrollLeft >= margin) return
    const left = base + el.scrollLeft / width
    const nextBase = Math.floor((left + trackWidth() / width / 2) / 2) * 2 - sideDays * 2
    if (nextBase !== base) {
      pendingSlot.current = left
      setBase(nextBase)
    }
  }

  const hasRows = visibleProjects.length > 0
  useLayoutEffect(() => {
    if (!scroll.current) {
      positioned.current = false
      return
    }
    if (pendingSlot.current !== null) {
      scroll.current.scrollLeft = (pendingSlot.current - base) * width
      pendingSlot.current = null
    } else if (!positioned.current) {
      jumpTo(todaySlot)
    }
    positioned.current = true
  }, [hasRows, base, width])

  useEffect(() => {
    if (!focusedProjectId || !scroll.current) return
    const proj = visibleProjects.find(p => p.id === focusedProjectId)
    if (!proj) return
    jumpTo(projectLast(proj))
    document.getElementById('timeline-row-' + focusedProjectId)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  }, [focusedProjectId, hasRows])

  function changeZoom(nextZoom) {
    if (nextZoom === zoom) return
    if (scroll.current) {
      const half = trackWidth() / 2
      pendingSlot.current = base + (scroll.current.scrollLeft + half) / width - half / columns[nextZoom]
    }
    setZoom(nextZoom)
  }

  function begin(event, details) {
    if (event.button !== 0) return
    event.stopPropagation()
    event.currentTarget.setPointerCapture(event.pointerId)
    active.current = { ...details, x: event.clientX, delta: 0, moved: false }
  }

  function move(event) {
    if (!active.current) return
    const shift = event.clientX - active.current.x
    if (Math.abs(shift) > 5) active.current.moved = true
    if (!active.current.moved) return
    active.current.delta = Math.round(shift / width)
    setPreview({ ...active.current })
  }

  function cancel() {
    setPreview(null)
    active.current = null
  }

  function projectRange(project, details) {
    const hasStart = Boolean(project.start)
    const hasEnd = Boolean(project.end)
    const first = projectFirst(project)
    const last = projectLast(project)
    if (details?.project.id !== project.id) return [first, last]
    const { mode, delta, stage, origin } = details
    if (mode === 'new') return [Math.min(origin, origin + delta), Math.max(origin, origin + delta)]
    // #43 Fix: When project only has an end date (start is empty), allow dragging end/release freely backward or forward!
    if ((mode === 'end' || stage?.kind === release) && !hasStart && hasEnd) {
      const movedEnd = last + delta
      return [movedEnd, movedEnd]
    }
    if (mode === 'start' && hasStart && !hasEnd) {
      const movedStart = first + delta
      return [movedStart, movedStart]
    }
    if (mode === 'end' || stage?.kind === release) return [first, Math.max(first, last + delta)]
    if (mode === 'start') return [Math.min(last, first + delta), last]
    if (!stage) return [first + delta, last + delta]
    return [first, last]
  }

  function confirmImpact(imp, heading) {
    const description = [
      heading,
      imp.outOfRangeStages?.length ? `• 超出项目排期范围：${imp.outOfRangeStages.map(s => `${s.name}（${s.ownerName} · ${s.date}${s.reason ? ' · ' + s.reason : ''}）`).join('、')}` : '',
      imp.ownerConflicts?.length ? `• 人员时间冲突：${imp.ownerConflicts.map(c => `${c.ownerName} 同时段有「${c.projectName} · ${c.stageKind}」（${c.rangeText || c.date}）`).join('；')}` : '',
      imp.affectedStages?.length ? `• 涉及未完成节点：${imp.affectedStages.map(s => `${s.name}（${s.ownerName}）`).join('、')}` : '',
    ].filter(Boolean).join('\n')
    return ask({
      title: '继续保存这次排期调整？', description,
      action: '继续保存',
    })
  }

  async function finish(event) {
    event.stopPropagation()
    const details = active.current
    if (!details) return
    cancel()
    const { project, stage, mode, delta, moved } = details
    if (!moved) {
      if (stage) editStage(project, stage)
      return
    }
    if (!delta && mode !== 'new') return
    try {
      if (stage && stage.kind !== release) {
        const first = stage.start ? halfNumber(stage.start, stage.startPeriod || 'am') : null
        const last = stage.end ? halfNumber(stage.end, stage.endPeriod || 'pm') : null
        const stagePayload = {
          ...stage,
          ...(first === null ? {} : { start: halfDate(first + delta), startPeriod: halfPeriod(first + delta) }),
          ...(last === null ? {} : { end: halfDate(last + delta), endPeriod: halfPeriod(last + delta) }),
          milestone: true,
          baseUpdatedAt: stage.updatedAt || '',
          checkScheduleImpact: true,
        }
        try {
          await save('stage.save', stage.id, stagePayload)
        } catch (err) {
          if (err.scheduleImpact) {
            if (await confirmImpact(err.scheduleImpact, `调整阶段「${stageLabel(stage)}」日期：`)) {
              await save('stage.save', stage.id, { ...stagePayload, confirmScheduleImpact: true })
            }
          } else {
            throw err
          }
        }
      } else {
        const [first, last] = projectRange(project, details)
        const fields = rangeFields(first, last)
        if ((mode === 'end' || stage?.kind === release) && !project.start) {
          fields.start = ''
          fields.startPeriod = project.startPeriod || 'am'
        } else if (mode === 'end' || stage?.kind === release) {
          fields.start = project.start
          fields.startPeriod = project.startPeriod
        } else if (mode === 'shift' && !project.start) {
          fields.start = ''
          fields.startPeriod = project.startPeriod || 'am'
        } else if (mode === 'shift' && !project.end) {
          fields.end = ''
          fields.endPeriod = project.endPeriod || 'pm'
        }
        const shouldShiftChildren = mode === 'shift' && shiftChildren && delta !== 0
        const payload = {
          ...project,
          ...fields,
          status: mode === 'new' && project.status === '未排期' ? '已排期' : project.status,
          baseUpdatedAt: project.updatedAt || '',
          ...(shouldShiftChildren ? { shiftStagesDelta: delta } : {}),
          checkScheduleImpact: true,
        }
        try {
          await save('project.save', project.id, payload)
        } catch (err) {
          if (err.scheduleImpact) {
            const imp = err.scheduleImpact
            const heading = imp.releaseChanged
              ? `将发布排期从 ${imp.previousRelease} 调整为 ${imp.nextRelease}：`
              : `调整项目「${project.name}」排期：`
            if (await confirmImpact(imp, heading)) {
              await save('project.save', project.id, { ...payload, confirmScheduleImpact: true })
            }
          } else {
            throw err
          }
        }
      }
    } catch (error) {
      notify(error.message, true)
    }
  }

  const gesture = details => ({ onPointerDown: event => begin(event, details), onPointerUp: finish, onPointerCancel: cancel })
  const pointerSlot = event => base + Math.max(0, Math.min(windowDays * 2 - 1, Math.floor((event.clientX - event.currentTarget.getBoundingClientRect().left) / width)))
  function calendarGesture(event, project) {
    if (project.start || project.end) return
    begin(event, { project, origin: pointerSlot(event), mode: 'new' })
  }

  function openAddOrScheduleStage(project, date, period) {
    setChoosing(false)
    editStage(project, undefined, date, period)
  }

  useLayoutEffect(() => {
    if (!show || openingRow.current !== show || !scroll.current) return
    openingRow.current = null
    const row = document.getElementById('timeline-row-' + show)
    const details = document.getElementById('timeline-nodes-' + show)
    if (!row || !details) return
    // 收起上一个项目后，新选中行可能移到日期栏上方。只调纵向位置，保留当前日期。
    const axis = scroll.current.querySelector('.axis')
    const top = axis.getBoundingClientRect().bottom
    const bottom = scroll.current.getBoundingClientRect().top + scroll.current.clientHeight
    const rowTop = row.getBoundingClientRect().top
    const detailBottom = details.getBoundingClientRect().bottom
    scroll.current.scrollTop += Math.min(rowTop - top, Math.max(0, detailBottom - bottom))
    const actionBottom = details.querySelector('.panel-head').getBoundingClientRect().bottom
    if (actionBottom > window.innerHeight - 80) {
      window.scrollBy(0, Math.max(0, Math.min(actionBottom - window.innerHeight + 120, row.getBoundingClientRect().top - 80)))
    }
  }, [show])

  function addNode() {
    const project = visibleProjects.find(item => item.id === show) || (visibleProjects.length === 1 ? visibleProjects[0] : null)
    if (project) openAddOrScheduleStage(project)
    else setChoosing(current => !current)
  }

  return <>
    <Card className="panel timeline-panel">
      <div className="panel-head timeline-head">
        <div>
          <h2>项目时间线</h2>
          <p>
            {visibleProjects.length} 个项目
            {focusedProjectId && !projects.some(p => p.id === focusedProjectId) && '（含定位项目）'}
          </p>
        </div>
        <div className="panel-actions">
          <div className="tabs" aria-label="时间线缩放">{Object.keys(columns).map(item => <button key={item} aria-pressed={item === zoom} className={item === zoom ? 'active' : ''} onClick={() => changeZoom(item)}>{item}</button>)}</div>
          <Tooltip label={shiftChildren ? '联动已开启，拖动总排期时未完成节点一起移动' : '联动已关闭，拖动时只移动总排期'}>
            <Button variant="outline" size="icon" className="timeline-shift-toggle" aria-label="拖动总排期时联动平移未完成阶段" aria-pressed={shiftChildren} onClick={() => setShiftChildren(value => !value)}>
              {shiftChildren ? <Link2 size={16}/> : <Link2Off size={16}/>}
            </Button>
          </Tooltip>
          {syncControl?.(show && stageByProject.has(show) ? visibleProjects.filter(p => p.id === show) : visibleProjects)}
          <Button variant="outline" onClick={() => jumpTo(todaySlot)}><CalendarDays size={15}/> 今天</Button>
          <Button variant={show && stageByProject.has(show) ? 'outline' : 'default'} onClick={addNode} disabled={!visibleProjects.length} aria-expanded={choosing}><Plus size={16}/> 添加节点</Button>
        </div>
      </div>
      {choosing && visibleProjects.length > 0 && <form className="timeline-picker" onSubmit={event => {
        event.preventDefault()
        const project = visibleProjects.find(item => item.id === picked)
        if (!project) return
        setChoosing(false)
        openAddOrScheduleStage(project)
      }}>
        <label>选择项目<Picker required value={visibleProjects.some(project => project.id === picked) ? picked : ''} onChange={event => setPicked(event.target.value)}>
          <option value="">请选择项目</option>{visibleProjects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
        </Picker></label><Button size="sm" type="submit">继续</Button>
      </form>}
      {visibleProjects.length ? <div className={'timeline-scroll' + (dragging ? ' dragging' : '')} ref={scroll} onScroll={extendAxis}>
        <div className="timeline-grid" style={{ '--half-width': width + 'px', '--date-width': width * 2 + 'px', '--axis-width': fit + 'px', '--weekend-start': firstSaturday * width + 'px' }}>
          <div className="timeline-row axis">
            <div className="timeline-fixed">项目 / 状态</div>
            <div className="timeline-track">
              <div className="months">{months.map(item => <span key={item.month} style={{ width: item.days * width * 2 }}><b>{monthLabel(item.month).replaceAll(' ', '')}</b></span>)}</div>
              {zoom === '周' ? (
                <div className="days timeline-weeks">{weeks.map(w => (
                  <span key={w.first} style={{ flex: `0 0 ${w.days * width * 2}px` }} className={w.hasToday ? 'today' : ''}>
                    <b>{w.days >= 3 ? `${w.first.slice(5).replace('-', '/')} – ${w.last.slice(5).replace('-', '/')}` : Number(w.first.slice(-2))}</b>
                  </span>
                ))}</div>
              ) : (
                <div className="days">{days.map(date => {
                  const week = new Date(date + 'T00:00:00Z').getUTCDay()
                  return <span key={date} className={(week % 6 === 0 ? 'weekend' : '') + (date === today ? ' today' : '')}>
                    <b>{Number(date.slice(-2))}{zoom === '半天' && ' 周' + weekday[week]}</b>
                  </span>
                })}</div>
              )}
            </div>
          </div>
          {visibleProjects.map(project => {
            const stages = stageByProject.get(project.id) || []
            const [first, last] = projectRange(project, preview)
            const shiftingWholeProject = preview?.project.id === project.id && preview.mode === 'shift' && shiftChildren && preview.delta !== 0
            const complete = isProjectFinished(project)
            const closed = isProjectClosed(project)
            const markers = stages.flatMap(stage => {
              const status = milestoneStatus(project, stages, stage)
              if (status === '已跳过') return []
              const isRelease = stage.kind === release
              const originalRange = stageSlotRange(stage, project)
              const original = stagePoint(stage, project)
              if (original === null && !(isRelease && preview?.project.id === project.id && preview.mode === 'new')) return []
              const stageDelta = isRelease
                ? 0
                : (preview?.stage?.id === stage.id ? preview.delta : (shiftingWholeProject && stage.status !== '已完成' ? preview.delta : 0))
              const date = isRelease ? last : original + stageDelta
              if (date === null) return []
              const spanStart = isRelease ? date : (originalRange ? originalRange[0] + stageDelta : date)
              const spanEnd = isRelease ? date : (originalRange ? originalRange[1] + stageDelta : date)
              return [{ stage, status, isRelease, date, spanStart, spanEnd }]
            }).sort((a, b) => a.date - b.date)
            // 相邻图标重叠时错行，始终对准原来的半天。
            const lanes = []
            for (const marker of markers) {
              const free = lanes.findIndex(prev => (marker.date - prev) * width >= 20)
              marker.stack = free < 0 ? lanes.length : free
              lanes[marker.stack] = marker.date
            }
            const bandWidth = first !== null && last !== null ? (last - first + 1) * width : 0
            const offset = Math.max(0, lanes.length - 1) * 22
            const draggingHere = preview?.project.id === project.id
            const draggedPoint = markers.find(marker => marker.stage.id === preview?.stage?.id)
            const dragLabel = draggingHere && (draggedPoint ? halfLabel(draggedPoint.date, true)
              : halfLabel(first, true) + ' – ' + halfLabel(last, true))
            const projOverdue = isProjectOverdue(project, today)
            const isFocused = focusedProjectId === project.id
            const nodes = show === project.id ? stages.filter(stage =>
              timelineKinds.includes(stage.kind) || stagePoint(stage, project) !== null || !kinds.includes(stage.kind) || stage.videos?.length || stage.status !== '未开始'
            ) : []
            return <React.Fragment key={project.id}>
              <div id={'timeline-row-' + project.id} className={'timeline-row' + (isFocused ? ' studio-focused-row' : '')} style={{ minHeight: 74 + offset, '--offset': offset + 'px', '--lane': '22px' }}>
                <div className="timeline-fixed">
                  <button className={'timeline-project' + (show === project.id ? ' selected' : '')} onClick={() => {
                    const open = show !== project.id
                    setChoosing(false)
                    openingRow.current = open ? project.id : null
                    setShow(open ? project.id : '')
                    if (open && first !== null && scroll.current) {
                      const left = base + scroll.current.scrollLeft / width
                      if (last < left || first >= left + trackWidth() / width) jumpTo(last)
                    }
                  }} aria-expanded={show === project.id}
                    aria-controls={show === project.id ? 'timeline-nodes-' + project.id : undefined}>
                    <span title={project.name}>
                      <ChevronRight size={14} aria-hidden/>{project.name}
                      {projOverdue && <em className="studio-overdue-dot" title="项目已过计划发布日仍未完成">逾期</em>}
                    </span>
                    {dragLabel ? <output>{dragLabel}</output> : <small><CollabBadge value={project.status}/><span>{projectOwnerIds(project).map(id => owner(id)?.name).filter(Boolean).join('、') || '待分配'}</span></small>}
                  </button>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '2px', flexShrink: 0 }}>
                    <a className="icon-button timeline-studio-jump" href={'#studio/' + project.id} title={'打开「' + project.name + '」项目协作'} aria-label={'打开「' + project.name + '」项目协作'}>
                      <ArrowUpRight size={14}/>
                    </a>
                    <Button variant="ghost" size="icon-sm" className="icon-button" title="排期或添加节点" aria-label={'为 ' + project.name + ' 添加节点'} onClick={() => openAddOrScheduleStage(project)}><Plus size={15}/></Button>
                  </div>
                </div>
                <TrackBody pointerSlot={pointerSlot} base={base} width={width} className={'timeline-track track-body' + (first === null ? ' unscheduled' : '')} onPointerDown={event => calendarGesture(event, project)} onPointerMove={move} onPointerUp={finish} onPointerCancel={cancel} onDoubleClick={event => {
                  if (event.target.closest('button')) return
                  const slot = pointerSlot(event)
                  openAddOrScheduleStage(project, halfDate(slot), halfPeriod(slot))
                }}>
                  {todaySlot >= base && todaySlot < base + windowDays * 2 && <div className="day-stripes" aria-hidden>
                    <i style={slotStyle(todaySlot, base, width, true)} className="current-day"/>
                  </div>}
                  {first !== null && last !== null ? <div role="group" aria-label={project.name + ' 总排期'} className={'schedule-bar' + (projOverdue ? ' is-overdue' : complete ? ' is-done' : closed ? ' is-cancelled' : '')} aria-description={project.status + ' · ' + halfLabel(first) + ' 至 ' + halfLabel(last)} style={{ ...slotStyle(first, base, width, true), width: bandWidth }} {...gesture({ project, mode: 'shift' })}>
                    <button className="resize-handle start" aria-label="拖动项目开始日期" {...gesture({ project, mode: 'start' })}/>
                    <button className="resize-handle end" aria-label="拖动项目结束日期" {...gesture({ project, mode: 'end' })}/>
                  </div> : !closed && !markers.length && <span className="no-date">拖动创建排期</span>}
                  {markers.map(({ stage, status, isRelease, date, spanStart, spanEnd, stack }) => {
                    const label = nodeLabel(stage)
                    const stDone = complete || status === '已完成'
                    const stOverdue = !stDone && isStageOverdue(stage, project, today)
                    const spanSlots = spanEnd - spanStart
                    return <React.Fragment key={stage.id}>
                      {!isRelease && spanSlots >= 1 && (
                        <i aria-hidden className={'timeline-stage-span' + (stDone ? ' is-done' : '') + (stOverdue ? ' is-overdue' : '')}
                          style={{
                            left: (spanStart - base) * width + width * 0.25,
                            width: spanSlots * width + width * 0.5,
                            '--stack': stack,
                          }}/>
                      )}
                      <Tooltip label={`${label} · ${spanSlots >= 1 ? halfLabel(spanStart, true) + ' – ' : ''}${halfLabel(date, true)} · ${status}${stOverdue ? ' · 已逾期' : ''}`}>
                        <button className={'milestone' + (isRelease ? ' release' : '') + (stDone ? ' is-done' : '') + (stOverdue ? ' is-overdue' : '')}
                          style={{ ...slotStyle(date, base, width), '--dot': stageColors[kinds.indexOf(stage.kind)] || 'var(--primary)', '--stack': stack }}
                          aria-label={project.name + ' ' + label + ' ' + halfLabel(date) + ' ' + status}
                          onClick={event => { if (event.detail === 0) editStage(project, stage) }}
                          {...gesture({ project, stage, mode: 'point' })}>
                          <i>{stDone && <Check size={11} strokeWidth={3}/>}</i>
                        </button>
                      </Tooltip>
                    </React.Fragment>
                  })}
                </TrackBody>
              </div>
              {show === project.id && <section className="timeline-nodes" aria-label={project.name + ' 项目节点'} id={'timeline-nodes-' + project.id}>
                <div className="panel-head">
                  <div>
                    <h2>项目节点<span className="count-tag">{nodes.length}</span></h2>
                    <p>{project.name}</p>
                  </div>
                  <div className="panel-actions">
                    <Button asChild variant="outline" size="sm"><a href={'#studio/' + project.id}><FolderKanban size={14}/>项目协作</a></Button>
                    <Button variant="outline" size="sm" onClick={() => editProject(project)}>编辑项目</Button>
                    <Button size="sm" onClick={() => openAddOrScheduleStage(project)}><Plus size={15}/>添加节点</Button>
                  </div>
                </div>
                {nodes.length ? <div className="stage-chips">{nodes.map(stage => {
                  const status = milestoneStatus(project, stages, stage)
                  const done = status === '已完成' || (complete && status !== '已跳过')
                  const overdue = !done && isStageOverdue(stage, project, today)
                  return <button key={stage.id} className={'stage-chip' + (overdue ? ' is-overdue' : '') + (done ? ' is-done' : '')} onClick={() => editStage(project, stage)}>
                    <Layers3 size={16}/>
                    <span>
                      {nodeLabel(stage)}
                      <small>
                        {status}{overdue ? ' · 已逾期' : ''}{stageEnd(stage, project) ? ' · ' + halfLabel(stagePoint(stage, project)) : done || status === '已跳过' || project.status === '已取消' ? '' : ' · 待排期'}
                      </small>
                    </span>
                  </button>
                })}</div> : <p className="timeline-no-nodes">还没有节点</p>}
              </section>}
            </React.Fragment>
          })}
        </div>
      </div> : <div className="empty"><CalendarRange size={24}/><p>当前筛选下没有项目</p></div>}
    </Card>
  </>
}
