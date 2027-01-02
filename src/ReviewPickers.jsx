import React, { useRef, useState } from 'react'
import { DropdownMenu, Popover } from 'radix-ui'
import { Check, ChevronDown, ChevronRight, Search } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { Input, Tabs } from './components/ui/controls.jsx'
import { reviewCandidates, reviewDate, reviewStatusLabel, reviewVideoLabel, stageDisplayLabel, videoVersion } from './review-list.js'
import './review-pickers.css'

export function ReviewProjectPicker({ triggerRef, projects, project, teamVideos, video, disabled, onSelect }) {
  const [open, setOpen] = useState(false)
  const pending = teamVideos.filter(row => row.video.review?.status === 'submitted').length
  const label = '选择审片项目 · ' + (project?.name || '搜索项目或视频')

  return <Popover.Root open={open && !disabled} onOpenChange={setOpen}>
    <Popover.Trigger asChild ref={triggerRef}>
      <Button type="button" variant="outline" className="review-project-picker" disabled={disabled} aria-label={label} title={label}
        onKeyDown={event => {
          if (event.key === 'ArrowDown') { event.preventDefault(); setOpen(true) }
        }}>
        <Search size={15} aria-hidden="true"/>
        <span className="review-project-prefill">{project?.name || '搜索项目或视频'}</span>
        {pending > 0 && <small>待审 {pending}</small>}
        <ChevronDown size={14} aria-hidden="true"/>
      </Button>
    </Popover.Trigger>
    <Popover.Portal container={document.fullscreenElement || undefined}>
      <Popover.Content align="start" sideOffset={5} collisionPadding={8} className="vf-menu review-choices review-project-picker-menu"
        aria-label={label} onKeyDown={event => event.stopPropagation()}
        onCloseAutoFocus={() => {
          // 切换视频会重建播放器和工具栏，旧按钮已经卸载。
          if (document.activeElement === document.body) triggerRef.current?.focus({ preventScroll: true })
        }}>
        <ProjectOptions {...{ projects, project, teamVideos, video, onSelect }}/>
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>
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
    : scope === 'returned' ? '暂无已退回视频' : '暂无项目'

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

// 阶段与版本采用各自独立的二级级联菜单：悬停阶段时在旁侧展开自适应高度的版本子菜单。
export function ReviewStagePicker({ triggerRef, stages, stage, video, archived, disabled, onSelect }) {
  const [open, setOpen] = useState(false)
  const version = video && '第 ' + videoVersion(stage, video) + ' 版' + (archived ? '（已清理）' : '')
  const label = [stageDisplayLabel(stage), version].filter(Boolean).join(' · ')
  const portalContainer = typeof document !== 'undefined' ? (document.fullscreenElement || undefined) : undefined

  return <DropdownMenu.Root open={open && !disabled} onOpenChange={setOpen}>
    <DropdownMenu.Trigger asChild ref={triggerRef}>
      <Button type="button" variant="outline" className="review-stage-picker" disabled={disabled} aria-label={'选择审片阶段和版本 · ' + label} title={'选择审片阶段和版本 · ' + label}>
        <span>{stageDisplayLabel(stage)}</span>
        {version && <em>· {version}</em>}
        <ChevronDown size={14} aria-hidden="true"/>
      </Button>
    </DropdownMenu.Trigger>
    <DropdownMenu.Portal container={portalContainer}>
      <DropdownMenu.Content align="start" sideOffset={5} collisionPadding={8}
        className="vf-menu review-stage-menu" aria-label="选择审片阶段"
        onKeyDown={event => event.stopPropagation()}
        onCloseAutoFocus={() => {
          // 切换视频会重建播放器和工具栏，旧按钮已经卸载。
          if (document.activeElement === document.body) triggerRef.current?.focus({ preventScroll: true })
        }}>
        {stages.map(item => {
          const versions = item.videos || []
          const isCurrentStage = item.id === stage.id
          return <DropdownMenu.Sub key={item.id}>
            <DropdownMenu.SubTrigger className="vf-menu-item review-stage-subtrigger" data-current={isCurrentStage || undefined}>
              <span>{stageDisplayLabel(item)}</span>
              <ChevronRight aria-hidden="true"/>
            </DropdownMenu.SubTrigger>
            <DropdownMenu.Portal container={portalContainer}>
              <DropdownMenu.SubContent sideOffset={6} alignOffset={-5} collisionPadding={8}
                className="vf-menu review-stage-submenu" aria-label={stageDisplayLabel(item) + ' · 版本列表'}
                onKeyDown={event => event.stopPropagation()}>
                {versions.length > 0 ? [...versions].reverse().map(entry => {
                  const isCurrentVideo = entry.id === video?.id
                  return <DropdownMenu.Item key={entry.id} className="vf-menu-item review-version-item"
                    data-current={isCurrentVideo || undefined}
                    onSelect={() => onSelect(entry.id, item)}>
                    <span>第 {videoVersion(item, entry)} 版<small>{reviewStatusLabel(entry)}</small></span>
                    {isCurrentVideo && <Check aria-hidden="true"/>}
                  </DropdownMenu.Item>
                }) : (
                  <DropdownMenu.Item className="vf-menu-item review-version-item"
                    onSelect={() => onSelect('', item)}>
                    <span>进入阶段<small>暂无视频</small></span>
                  </DropdownMenu.Item>
                )}
              </DropdownMenu.SubContent>
            </DropdownMenu.Portal>
          </DropdownMenu.Sub>
        })}
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  </DropdownMenu.Root>
}
