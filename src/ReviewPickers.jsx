import React, { useRef, useState } from 'react'
import { Popover } from 'radix-ui'
import { Check, ChevronDown, ChevronRight, Search } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { Input, Tabs } from './components/ui/controls.jsx'
import { reviewCandidates, reviewDate, reviewStatusLabel, reviewVideoLabel, stageDisplayLabel, videoVersion } from './review-list.js'
import './review-pickers.css'

function ReviewPicker({ triggerRef, name, label, disabled, children, menu }) {
  const [open, setOpen] = useState(false)
  return <Popover.Root open={open && !disabled} onOpenChange={setOpen}>
    <Popover.Trigger asChild ref={triggerRef}>
      <Button type="button" variant="outline" className={name} disabled={disabled} aria-label={label} title={label}
        onKeyDown={event => {
          if (event.key === 'ArrowDown') { event.preventDefault(); setOpen(true) }
        }}>
        {children}<ChevronDown size={14} aria-hidden="true"/>
      </Button>
    </Popover.Trigger>
    <Popover.Portal container={document.fullscreenElement || undefined}>
      <Popover.Content align="start" sideOffset={5} collisionPadding={8} className={'vf-menu review-choices ' + name + '-menu'}
        aria-label={label} onKeyDown={event => event.stopPropagation()}
        onCloseAutoFocus={() => {
          // 切换视频会重建播放器和工具栏，旧按钮已经卸载。
          if (document.activeElement === document.body) triggerRef.current?.focus({ preventScroll: true })
        }}
        onOpenAutoFocus={event => {
          const selected = event.currentTarget.querySelector('button[aria-pressed=true]')
          if (!selected) return
          event.preventDefault()
          selected.focus({ preventScroll: true })
          selected.scrollIntoView({ block: 'nearest' })
        }}>
        {menu}
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>
}

export function ReviewProjectPicker({ triggerRef, projects, project, teamVideos, video, disabled, onSelect }) {
  const pending = teamVideos.filter(row => row.video.review?.status === 'submitted').length
  return <ReviewPicker triggerRef={triggerRef} name="review-project-picker" label={'选择审片项目 · ' + (project?.name || '搜索项目或视频')}
    disabled={disabled} menu={<ProjectOptions {...{ projects, project, teamVideos, video, onSelect }}/>}>
    <Search size={15} aria-hidden="true"/>
    <span>{project?.name || '搜索项目或视频'}</span>
    {pending > 0 && <small>待审 {pending}</small>}
  </ReviewPicker>
}

// 未搜索时按项目选择，搜索时直接定位匹配的版本；没有视频的项目也能选中后上传。
function ProjectOptions({ projects, project, teamVideos, video, onSelect }) {
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState('all')
  const input = useRef(null)
  const results = useRef(null)
  const keyword = query.trim().toLowerCase()
  const { rows, pending, submittedCount, selectedId } = reviewCandidates(teamVideos, {
    scope, query, projectId: project?.id, videoId: video?.id,
  })
  const byProject = scope === 'all' && !keyword
  const latest = new Map()
  for (const row of teamVideos) {
    if (!latest.has(row.project.id)) latest.set(row.project.id, row)
  }
  const entries = byProject ? [...latest.values()] : scope === 'submitted' ? pending : rows
  const emptyProjects = scope === 'all' ? projects.filter(item =>
    !latest.has(item.id) && item.name.toLowerCase().includes(keyword)
  ) : []
  const emptyText = keyword ? '没有匹配的项目或视频' : scope === 'submitted' ? '暂无待审视频'
    : scope === 'returned' ? '暂无已退回视频' : scope === 'project' ? '当前项目暂无视频' : '暂无项目'

  function handleSearch(event) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const list = results.current
      const button = event.key === 'ArrowDown' ? list.firstElementChild : list.lastElementChild
      if (button?.matches('button')) button.focus()
    }
    if (event.key === 'Enter' && keyword) {
      event.preventDefault()
      results.current.querySelector('button')?.click()
    }
  }

  return <>
    <Input ref={input} type="search" value={query} onChange={event => setQuery(event.target.value)}
      placeholder="搜索项目、文件名或上传人" aria-label="搜索项目、文件名或上传人" onKeyDown={handleSearch}/>
    <Tabs value={scope} onValueChange={setScope} aria-label="筛选视频" items={[
      { value: 'all', label: '全部' },
      ...(project ? [{ value: 'project', label: '当前项目' }] : []),
      { value: 'submitted', label: '待审 ' + submittedCount },
      { value: 'returned', label: '已退回' },
    ]}/>
    <div ref={results} className="review-choice-list" key={scope + ':' + query} onKeyDown={event => moveInList(event, input)}>
      {entries.map(row => {
        const current = byProject ? row.project.id === project?.id : row.video.id === selectedId
        const details = [row.video.name, row.video.uploadedBy?.name, row.video.review?.submitter, reviewDate(row.video.createdAt),
          row.video.openCommentCount > 0 ? '待改 ' + row.video.openCommentCount + ' 条' : row.video.hasComments && '有批注']
        return <Popover.Close asChild key={row.video.id}>
          <button type="button" className="vf-menu-item" aria-current={current} aria-label={reviewVideoLabel(row, project?.id)}
            onClick={() => onSelect({ projectId: row.project.id, stageId: row.stage.id, videoId: row.video.id })}>
            <span><b>{row.project.name}</b>
              <small>{byProject && '最新 · '}{stageDisplayLabel(row.stage)} · 第 {row.version} 版 · {reviewStatusLabel(row.video)}</small>
              {!byProject && <small>{[...new Set(details.filter(Boolean))].join(' · ')}</small>}
            </span>
            {current && <Check aria-hidden="true"/>}
          </button>
        </Popover.Close>
      })}
      {emptyProjects.map(item => <Popover.Close asChild key={item.id}>
        <button type="button" className="vf-menu-item" aria-current={item.id === project?.id} onClick={() => onSelect({ projectId: item.id })}>
          <span>{item.name}<small>暂无视频</small></span>
          {item.id === project?.id && <Check aria-hidden="true"/>}
        </button>
      </Popover.Close>)}
      {!entries.length && !emptyProjects.length && <div className="review-choice-empty">
        <p role="status">{emptyText}</p>
        {(keyword || scope !== 'all') && <Button type="button" variant="link" onClick={() => {
          setScope('all')
          setQuery('')
          input.current.focus()
        }}>清空筛选</Button>}
      </div>}
    </div>
  </>
}

function moveInList(event, input) {
  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
  event.preventDefault()
  const target = event.target
  const up = event.key === 'ArrowUp'
  const next = up ? target.previousElementSibling || input?.current : target.nextElementSibling
  next?.focus()
}

export function ReviewStagePicker({ triggerRef, stages, stage, video, archived, disabled, onSelect }) {
  const version = video && '第 ' + videoVersion(stage, video) + ' 版' + (archived ? '（已清理）' : '')
  const label = [stageDisplayLabel(stage), version].filter(Boolean).join(' · ')
  return <ReviewPicker triggerRef={triggerRef} name="review-stage-picker" label={'选择审片阶段和版本 · ' + label}
    disabled={disabled} menu={<StageOptions {...{ stages, stage, video, onSelect }}/>}>
    <span>{stageDisplayLabel(stage)}</span>
    {version && <em>· {version}</em>}
  </ReviewPicker>
}

function StageOptions({ stages, stage, video, onSelect }) {
  const [previewId, setPreviewId] = useState(stage.id)
  const preview = stages.find(item => item.id === previewId) || stage
  const versions = preview.videos || []
  const left = useRef(null)
  const right = useRef(null)

  function focusColumn(event, column) {
    event.preventDefault()
    const list = column.current
    const target = list.querySelector('[aria-pressed=true], [aria-current=true]') || list.firstElementChild
    target?.focus()
  }

  return <>
    <div ref={left} className="review-choice-list" role="group" aria-label="审片阶段"
      onKeyDown={event => event.key === 'ArrowRight' ? focusColumn(event, right) : moveInList(event)}>
      {stages.map(item => <button type="button" key={item.id} className="vf-menu-item" aria-pressed={item.id === preview.id}
        onFocus={() => setPreviewId(item.id)} onClick={() => setPreviewId(item.id)}>
        <span>{stageDisplayLabel(item)}</span><ChevronRight aria-hidden="true"/>
      </button>)}
    </div>
    <div ref={right} className="review-choice-list" role="group" aria-label="审片版本" key={preview.id}
      onKeyDown={event => event.key === 'ArrowLeft' ? focusColumn(event, left) : moveInList(event)}>
      {[...versions].reverse().map(item => <Popover.Close asChild key={item.id}>
        <button type="button" className="vf-menu-item" aria-current={item.id === video?.id}
          onClick={() => onSelect(item.id, preview)}>
          <span>第 {videoVersion(preview, item)} 版<small>{reviewStatusLabel(item)}</small></span>
          {item.id === video?.id && <Check aria-hidden="true"/>}
        </button>
      </Popover.Close>)}
      {!versions.length && <Popover.Close asChild>
        <button type="button" className="vf-menu-item" onClick={() => onSelect('', preview)}>
          <span>进入阶段<small>暂无视频</small></span>
        </button>
      </Popover.Close>}
    </div>
  </>
}
