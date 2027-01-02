import { isProjectClosed, isTimelineNode, timelineKinds, timelineLabel, roughKind, fineKinds, linkedStepKey, linkedStage, latestStageVideo, workflowStageStatus, workflowStatus } from './studio-model.js'

export { isProjectClosed, isProjectFinished } from './studio-model.js'

export const categories = ['AIGC 类', '设计类', 'Coding 类', '办公类', '其他']

export function projectCategories(project) {
  if (!project) return []
  const list = Array.isArray(project.categories) && project.categories.length
    ? project.categories
    : (project.category ? [project.category] : [])
  const valid = [...new Set(list.filter(item => categories.includes(item)))]
  return valid.length ? valid : (project.category ? [project.category] : [])
}

export function projectOwnerIds(project) {
  if (!project) return []
  const list = Array.isArray(project.ownerIds)
    ? project.ownerIds
    : (project.ownerId ? [project.ownerId] : [])
  return [...new Set(list.filter(Boolean))]
}

export function assignableMembers(members = [], keepIds = []) {
  const keep = new Set((Array.isArray(keepIds) ? keepIds : [keepIds]).filter(Boolean))
  return (members || []).filter(member => member && (!member.disabled || keep.has(member.id)))
}

export const projectStates = ['未排期', '暂定', '已排期', '进行中', '已完成', '已发布', '已取消']
export const stageStates = ['未开始', '进行中', '已完成', '已停滞', '已跳过']
export const dealStates = ['待提案', '已发提案', '客户反馈中', '已定题', '已交付', '已终止']
export const topicDecisions = ['候选', '已定题', '暂缓', '放弃']
export const topicTypeTags = ['AIGC教程', '设计教程', 'VibeCoding教程', 'AI办公教程', 'AI内容', '其他灵感']
export const platforms = ['抖音', '小红书', 'B 站', '视频号', '全平台', '其他']
export const kinds = ['选题', '大纲审核', '脚本审核', roughKind, ...fineKinds, '发布／发稿']
export const defaultStageKinds = [...kinds]
export const release = kinds.at(-1)
export const colors = categories.map((_, index) => 'var(--chart-' + (index + 1) + ')')
export const stageColors = [...colors, 'var(--primary)']
export const msPerDay = 86400000
export const dayNumber = date => Date.parse(date + 'T00:00:00Z') / msPerDay
export const dayFromNumber = number => new Date(number * msPerDay).toISOString().slice(0, 10)
export const addDays = (date, days) => dayFromNumber(dayNumber(date) + days)
export const monthLabel = month => {
  if (!month || !month.includes('-')) return '未分月'
  const [year, number] = month.split('-')
  return year + ' 年 ' + Number(number) + ' 月'
}
export const shortDate = date => date ? date.slice(5).replace('-', '/') : '—'
export const dateRange = (start, end, startPeriod, endPeriod) => {
  if (!start && !end) return '待排期'
  const format = (date, period) => shortDate(date) + (period ? ' ' + periodName(period) : '')
  return start && end && (start !== end || startPeriod !== endPeriod)
    ? format(start, startPeriod) + ' – ' + format(end, endPeriod)
    : format(end || start, end ? endPeriod : startPeriod)
}
export const stageEnd = (stage, project) => stage.kind === release ? project?.end : stage.end || stage.start
export const stageStart = (stage, project) => stage.kind === release ? project?.end : stage.start || stage.end
export const todayDate = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())

export function stageLabel(stage) {
  if (!stage) return ''
  const name = (stage.name || '').trim()
  const kind = (stage.kind || '').trim()
  if (!name || name === kind) return kind || name
  if (!kinds.includes(kind)) return name
  return `${name}（${kind}）`
}

export function isProjectOverdue(project, today = todayDate()) {
  return Boolean(
    project &&
    project.end &&
    !isProjectClosed(project) &&
    project.end < today
  )
}

// 项目完结只收起排期待办，不能据此确认工作稿或通过审片。
export function milestoneStatus(project, stages, stage) {
  const key = linkedStepKey(stage.kind)
  let state = stage.status
  if (key && linkedStage(stages, key) === stage) {
    state = workflowStageStatus[workflowStatus(project, stages, key)] || state
  } else if (key && latestStageVideo(stages, key)?.stage === stage) {
    // 初稿和修改共用一个协作步骤，只有最新版本所属的排期点跟随当前审核。
    const progress = workflowStatus(project, stages, key)
    state = { review: '待审核', changes: '待修改' }[progress] || workflowStageStatus[progress] || state
  }
  if (state === '已跳过' || state === '已完成') return state
  if (isProjectClosed(project)) return '项目' + project.status
  return state
}

export function isStageOverdue(stage, project, today = todayDate()) {
  if (!stage || ['已完成', '已跳过'].includes(stage.status)) return false
  if (isProjectClosed(project)) return false
  const due = stageEnd(stage, project)
  return Boolean(due && due < today)
}

export function isCarryoverProject(project, month) {
  return Boolean(
    month &&
    project?.month &&
    project.month < month &&
    !isProjectClosed(project)
  )
}

export function countCarryoverProjects(projects = [], month = '') {
  if (!month) return 0
  return (projects || []).filter(p => isCarryoverProject(p, month)).length
}

export function filterCollabProjects(projects = [], { month = '', includeCarryover = true, filters = {} } = {}) {
  const query = (filters.query || '').trim().toLowerCase()
  return (projects || []).filter(project => {
    const inMonth = !month || project.month === month || (includeCarryover && isCarryoverProject(project, month))
    if (!inMonth) return false
    if (filters.type && !projectCategories(project).includes(filters.type)) return false
    if (filters.status && project.status !== filters.status) return false
    if (filters.owner) {
      const ids = projectOwnerIds(project)
      if (filters.owner === 'unassigned' ? ids.length > 0 : !ids.includes(filters.owner)) return false
    }
    if (query) {
      const hay = [project.name, project.note, ...(project.platforms || []), ...projectCategories(project)].join(' ').toLowerCase()
      if (!hay.includes(query)) return false
    }
    return true
  }).sort((first, second) => (first.end || '9999').localeCompare(second.end || '9999'))
}

// 甘特图按连续日期浏览，不使用总览的月份范围。已结束项目放在后面，最近结束的在前。
export function timelineProjects(projects, filters, rows) {
  const selection = filters?.node
  return filterCollabProjects(projects, { filters }).filter(project => {
    if (!selection) return true
    const row = rows?.get(project.id)
    if (selection.startsWith('kind:')) return row?.current?.stage.kind === selection.slice(5)
    return row?.nodes.some(node => node.status === selection ||
      (selection === '已完成' && ['项目已完成', '项目已发布'].includes(node.status)))
  }).sort((a, b) => {
    if (isProjectClosed(a) !== isProjectClosed(b)) return isProjectClosed(a) ? 1 : -1
    return isProjectClosed(a) ? (b.end || '').localeCompare(a.end || '') : 0
  })
}

export function nodeLabel(stage) {
  return timelineKinds.includes(stage.kind) ? timelineLabel(stage.kind)
    : stage.name && stage.name !== stage.kind ? stage.name : timelineLabel(stage.kind)
}

export function currentTimelineNode(nodes) {
  const unfinished = nodes.filter(n => n.status !== '已完成')
  return unfinished.find(n => n.status !== '未开始') || unfinished[0]
}

// 排期点、展开列表和筛选使用完全相同的记录，隐藏或跳过不影响协作和审片。
export function timelineRows(projects, stages) {
  const rows = new Map(projects.map(project => [project.id, { stages: [], nodes: [] }]))
  for (const stage of stages) rows.get(stage.projectId)?.stages.push(stage)
  for (const project of projects) {
    const row = rows.get(project.id)
    for (const stage of row.stages) {
      if (!isTimelineNode(stage)) continue
      const status = milestoneStatus(project, row.stages, stage)
      if (status === '已跳过') continue
      const rank = timelineKinds.indexOf(stage.kind)
      row.nodes.push({ stage, status, order: rank < 0 ? timelineKinds.length : rank })
    }
    row.nodes.sort((a,b) => a.order - b.order)
    if (!isProjectClosed(project)) row.current = currentTimelineNode(row.nodes)
  }
  return rows
}

export function stageEffectiveOwnerIds(stage, project) {
  if (stage?.ownerId) return [stage.ownerId]
  return projectOwnerIds(project)
}

export function filterTaskPairs(stages = [], allProjects = [], { month = '', includeCarryover = true, filters = {}, stageStatus = '', onlyMineId = '' } = {}) {
  const query = (filters?.query || '').trim().toLowerCase()
  const candidateProjects = (allProjects || []).filter(project => {
    const inMonth = !month || project.month === month || (includeCarryover && isCarryoverProject(project, month))
    if (!inMonth) return false
    if (filters.type && !projectCategories(project).includes(filters.type)) return false
    if (filters.status && project.status !== filters.status) return false
    return true
  }).sort((first, second) => (first.end || '9999').localeCompare(second.end || '9999'))

  const projectById = new Map(candidateProjects.map(project => [project.id, project]))
  const pairs = (stages || [])
    .filter(stage => projectById.has(stage.projectId))
    .map(stage => [stage, projectById.get(stage.projectId)])
    .filter(([stage, project]) => {
      const execIds = stageEffectiveOwnerIds(stage, project)
      if (onlyMineId && !execIds.includes(onlyMineId)) return false
      if (filters.owner) {
        if (filters.owner === 'unassigned' ? execIds.length > 0 : !execIds.includes(filters.owner)) return false
      }
      if (query) {
        const hay = [project.name, project.note, stage.name, stage.kind, ...(project.platforms || []), ...projectCategories(project)].filter(Boolean).join(' ').toLowerCase()
        if (!hay.includes(query)) return false
      }
      return true
    })

  pairs.sort(([a, pa], [b, pb]) => {
    const pDiff = candidateProjects.indexOf(pa) - candidateProjects.indexOf(pb)
    if (pDiff !== 0) return pDiff
    const ka = kinds.indexOf(a.kind)
    const kb = kinds.indexOf(b.kind)
    return (ka >= 0 ? ka : 99) - (kb >= 0 ? kb : 99)
  })

  const visible = pairs.filter(([stage]) => !stageStatus || stage.status === stageStatus)
  return { pairs, visible }
}

export const periodName = period => period === 'am' ? '上午' : '下午'
export const halfNumber = (date, period) => date ? dayNumber(date) * 2 + (period === 'pm' ? 1 : 0) : null
export const halfDate = slot => dayFromNumber(Math.floor(slot / 2))
export const halfPeriod = slot => slot % 2 === 0 ? 'am' : 'pm'
export const halfLabel = (slot, short = false) => (short ? shortDate(halfDate(slot)) : halfDate(slot)) + ' ' + periodName(halfPeriod(slot))
export const projectFirst = project => project.start ? halfNumber(project.start, project.startPeriod || 'am') : projectLast(project)
export const projectLast = project => project.end ? halfNumber(project.end, project.endPeriod || 'pm') : halfNumber(project.start, project.startPeriod || 'am')
export const stagePoint = (stage, project) => stage.kind === release ? halfNumber(project?.end, project?.endPeriod || 'pm') : stage.end ? halfNumber(stage.end, stage.endPeriod || 'pm') : halfNumber(stage.start, stage.startPeriod || 'am')
export const stagePeriod = (stage, project, atStart) => {
  if (stage.kind === release) return project?.endPeriod
  if (atStart) return stage.start ? stage.startPeriod : stage.endPeriod
  return stage.end ? stage.endPeriod : stage.startPeriod
}

export function stageSlotRange(stage, project) {
  if (!stage) return null
  if (stage.kind === release) {
    const pt = halfNumber(project?.end, project?.endPeriod || 'pm')
    return pt === null ? null : [pt, pt]
  }
  const first = stage.start ? halfNumber(stage.start, stage.startPeriod || 'am') : null
  const last = stage.end ? halfNumber(stage.end, stage.endPeriod || 'pm') : null
  if (first === null && last === null) return null
  const a = first ?? last
  const b = last ?? first
  return [Math.min(a, b), Math.max(a, b)]
}

function rangesOverlap(a, b) {
  return Boolean(a && b && a[0] <= b[1] && b[0] <= a[1])
}

function formatSlotRange(range) {
  if (!range) return '待排期'
  return range[0] === range[1]
    ? `${halfDate(range[0])} ${periodName(halfPeriod(range[0]))}`
    : `${halfDate(range[0])} ${periodName(halfPeriod(range[0]))} – ${halfDate(range[1])} ${periodName(halfPeriod(range[1]))}`
}

export function shiftClock(value, period) {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value || '')) return ''
  const hour = Number(value.slice(0,2)) % 12 + (period === 'pm' ? 12 : 0)
  return String(hour).padStart(2,'0') + value.slice(2)
}

export function nodeTime(stage, project, slot = stagePoint(stage, project), short = false) {
  if (slot == null) return '待排期'
  const clock = stage.kind === release ? project.endTime : stage.endTime
  if (!clock) return halfLabel(slot, short)
  const date = halfDate(slot)
  return (short ? shortDate(date) : date) + ' ' + shiftClock(clock, halfPeriod(slot))
}

export function shiftStageSlots(stage, delta) {
  if (!delta || !stage || stage.kind === release) return stage
  const first = stage.start ? halfNumber(stage.start, stage.startPeriod || 'am') : null
  const last = stage.end ? halfNumber(stage.end, stage.endPeriod || 'pm') : null
  if (first === null && last === null) return stage
  return {
    ...stage,
    ...(first === null ? {} : { start: halfDate(first + delta), startPeriod: halfPeriod(first + delta) }),
    ...(last === null ? {} : { end: halfDate(last + delta), endPeriod: halfPeriod(last + delta) }),
    ...(last !== null && stage.endTime ? { endTime: shiftClock(stage.endTime, halfPeriod(last + delta)) } : {}),
  }
}

export function analyzeScheduleImpact(
  data,
  projectId,
  nextEnd,
  nextEndPeriod = 'pm',
  nextOwnerIds,
  nextStart,
  nextStartPeriod = 'am',
  options = {}
) {
  const project = projectId ? (data?.projects || []).find(item => item.id === projectId) : null
  const effStart = nextStart !== undefined ? (nextStart || '') : (project?.start || '')
  const effStartPeriod = nextStart !== undefined ? (nextStartPeriod || 'am') : (project?.startPeriod || 'am')
  const effEnd = nextEnd || ''
  const effEndPeriod = nextEndPeriod || 'pm'

  if (!effEnd && !effStart) {
    return { releaseChanged: false, requiresConfirm: false, affectedStages: [], outOfRangeStages: [], ownerConflicts: [] }
  }

  const prevEnd = project?.end || ''
  const prevEndPeriod = project?.endPeriod || 'pm'
  const prevStart = project?.start || ''
  const prevStartPeriod = project?.startPeriod || 'am'
  const effectiveProjectOwners = nextOwnerIds !== undefined
    ? (Array.isArray(nextOwnerIds) ? [...new Set(nextOwnerIds.filter(Boolean))] : (nextOwnerIds ? [nextOwnerIds] : []))
    : projectOwnerIds(project)
  const prevOwners = projectOwnerIds(project)

  const releaseChanged = Boolean(effEnd) && (prevEnd !== effEnd || prevEndPeriod !== effEndPeriod)
  const startChanged = prevStart !== effStart || (Boolean(effStart) && prevStartPeriod !== effStartPeriod)
  const ownersChanged = nextOwnerIds !== undefined && (
    prevOwners.length !== effectiveProjectOwners.length ||
    prevOwners.some(id => !effectiveProjectOwners.includes(id))
  )

  if (project && !releaseChanged && !startChanged && !ownersChanged && !options.shiftStagesDelta) {
    return { releaseChanged: false, requiresConfirm: false, affectedStages: [], outOfRangeStages: [], ownerConflicts: [] }
  }

  const memberName = id => (data?.members || []).find(m => m.id === id)?.name || '待分配'
  const memberNames = ids => ids.length ? ids.map(memberName).join('、') : '待分配'
  const nextStartSlot = effStart ? halfNumber(effStart, effStartPeriod) : null
  const nextEndSlot = effEnd ? halfNumber(effEnd, effEndPeriod) : null
  const delta = Number(options.shiftStagesDelta) || 0

  const rawStages = project ? (data?.stages || []).filter(stage => stage.projectId === projectId) : []
  const projectStages = rawStages.map(stage => (
    delta && stage.kind !== release && !['已完成', '已跳过'].includes(stage.status)
      ? shiftStageSlots(stage, delta)
      : stage
  ))

  const virtualProject = {
    ...(project || {}),
    start: effStart,
    startPeriod: effStartPeriod,
    end: effEnd,
    endPeriod: effEndPeriod,
  }

  const affectedStages = projectStages
    .filter(stage => !['已完成', '已跳过'].includes(stage.status))
    .map(stage => {
      const assignedIds = stage.ownerId ? [stage.ownerId] : effectiveProjectOwners
      const assignedId = assignedIds[0] || ''
      return {
        id: stage.id,
        kind: stage.kind,
        name: stageLabel(stage),
        status: stage.status,
        ownerId: assignedId,
        ownerIds: assignedIds,
        ownerName: memberNames(assignedIds),
        end: stage.kind === release ? effEnd : (stage.end || stage.start || ''),
        endPeriod: stage.kind === release ? effEndPeriod : (stage.end ? (stage.endPeriod || 'pm') : (stage.startPeriod || 'am')),
      }
    })

  const outOfRangeStages = projectStages
    .filter(stage => stage.kind !== release && !['已完成', '已跳过'].includes(stage.status) && (stage.end || stage.start))
    .flatMap(stage => {
      const range = stageSlotRange(stage, virtualProject)
      if (!range) return []
      const beforeStart = nextStartSlot !== null && range[0] < nextStartSlot
      const afterEnd = nextEndSlot !== null && range[1] > nextEndSlot
      if (!beforeStart && !afterEnd) return []
      return [{
        id: stage.id,
        kind: stage.kind,
        name: stageLabel(stage),
        date: stage.end || stage.start,
        period: stage.end ? (stage.endPeriod || 'pm') : (stage.startPeriod || 'am'),
        ownerName: memberNames(stage.ownerId ? [stage.ownerId] : effectiveProjectOwners),
        reason: beforeStart ? '早于项目开始时间' : '晚于项目发布时间',
      }]
    })

  // Check interval overlaps per stage's actual responsible owners (including the release milestone).
  const checkWindows = []
  const activeStagesWithDates = projectStages.filter(st => !['已完成', '已跳过'].includes(st.status) && stageSlotRange(st, virtualProject))
  if (activeStagesWithDates.length > 0) {
    for (const st of activeStagesWithDates) {
      const range = stageSlotRange(st, virtualProject)
      const owners = (st.ownerId ? [st.ownerId] : effectiveProjectOwners).filter(Boolean)
      if (range && owners.length) checkWindows.push({ kind: st.kind, range, owners })
    }
  } else if (effectiveProjectOwners.length) {
    const fallbackRange = nextEndSlot !== null
      ? [nextStartSlot ?? nextEndSlot, nextEndSlot]
      : (nextStartSlot !== null ? [nextStartSlot, nextStartSlot] : null)
    if (fallbackRange) checkWindows.push({ kind: release, range: fallbackRange, owners: effectiveProjectOwners })
  }

  const ownerConflicts = []
  const seenConflictKeys = new Set()
  for (const otherProject of (data?.projects || [])) {
    if ((projectId && otherProject.id === projectId) || isProjectClosed(otherProject)) continue
    const otherStages = (data?.stages || []).filter(s => s.projectId === otherProject.id && !['已完成', '已跳过'].includes(s.status))
    const otherProjectOwners = projectOwnerIds(otherProject)
    for (const st of otherStages) {
      const otherRange = stageSlotRange(st, otherProject)
      if (!otherRange) continue
      const stOwners = (st.ownerId ? [st.ownerId] : otherProjectOwners).filter(Boolean)
      for (const win of checkWindows) {
        if (!rangesOverlap(win.range, otherRange)) continue
        const overlapStart = Math.max(win.range[0], otherRange[0])
        for (const stOwner of stOwners) {
          if (!win.owners.includes(stOwner)) continue
          const dedupeKey = `${otherProject.id}:${st.id || st.kind}:${stOwner}`
          if (seenConflictKeys.has(dedupeKey)) continue
          seenConflictKeys.add(dedupeKey)
          ownerConflicts.push({
            projectId: otherProject.id,
            projectName: otherProject.name,
            stageKind: stageLabel(st),
            myStageKind: win.kind,
            ownerId: stOwner,
            ownerName: memberName(stOwner),
            date: halfDate(overlapStart),
            period: halfPeriod(overlapStart),
            rangeText: formatSlotRange(otherRange),
          })
        }
      }
    }
  }

  const hadPreviousRelease = Boolean(prevEnd)
  const requiresConfirm = outOfRangeStages.length > 0 ||
    ownerConflicts.length > 0 ||
    (hadPreviousRelease && releaseChanged && affectedStages.some(s => s.kind !== release && s.end))

  return {
    releaseChanged: releaseChanged || (!hadPreviousRelease && Boolean(effEnd)),
    previousRelease: prevEnd ? `${prevEnd} ${periodName(prevEndPeriod)}` : '未排期',
    nextRelease: effEnd ? `${effEnd} ${periodName(effEndPeriod)}` : '待排期',
    affectedStages,
    outOfRangeStages,
    ownerConflicts,
    requiresConfirm,
  }
}

export function analyzeStageImpact(data, project, stageId, stageInput) {
  if (!project || !stageInput || ['已完成', '已跳过'].includes(stageInput.status)) {
    return { requiresConfirm: false, outOfRangeStages: [], ownerConflicts: [], affectedStages: [] }
  }
  if (stageInput.kind === release) {
    const end = stageInput.end || stageInput.start || ''
    const endPeriod = stageInput.end ? (stageInput.endPeriod || 'pm') : (stageInput.startPeriod || 'pm')
    return analyzeScheduleImpact(data, project.id, end, endPeriod)
  }
  const range = stageSlotRange(stageInput, project)
  if (!range) {
    return { requiresConfirm: false, outOfRangeStages: [], ownerConflicts: [], affectedStages: [] }
  }
  const memberName = id => (data?.members || []).find(m => m.id === id)?.name || '待分配'
  const memberNames = ids => ids.length ? ids.map(memberName).join('、') : '待分配'
  const projectOwners = projectOwnerIds(project)
  const assignedOwners = (stageInput.ownerId ? [stageInput.ownerId] : projectOwners).filter(Boolean)

  const outOfRangeStages = []
  const projStartSlot = project.start ? halfNumber(project.start, project.startPeriod || 'am') : null
  const projEndSlot = project.end ? halfNumber(project.end, project.endPeriod || 'pm') : null
  const beforeStart = projStartSlot !== null && range[0] < projStartSlot
  const afterEnd = projEndSlot !== null && range[1] > projEndSlot
  if (beforeStart || afterEnd) {
    outOfRangeStages.push({
      id: stageId || '',
      kind: stageInput.kind,
      name: stageLabel(stageInput),
      date: stageInput.end || stageInput.start,
      period: stageInput.end ? (stageInput.endPeriod || 'pm') : (stageInput.startPeriod || 'am'),
      ownerName: memberNames(assignedOwners),
      reason: beforeStart ? '早于项目开始时间' : '晚于项目发布时间',
    })
  }

  const ownerConflicts = []
  const seen = new Set()
  if (assignedOwners.length) {
    for (const otherProject of (data?.projects || [])) {
      if (isProjectClosed(otherProject)) continue
      const otherProjectOwners = projectOwnerIds(otherProject)
      const stages = (data?.stages || []).filter(s =>
        s.projectId === otherProject.id &&
        s.id !== stageId &&
        !['已完成', '已跳过'].includes(s.status) &&
        // Within the same project, only flag distinct non-release stages assigned to the same person overlapping
        (otherProject.id !== project.id || s.kind !== release)
      )
      for (const st of stages) {
        if (otherProject.id === project.id) continue
        const otherRange = stageSlotRange(st, otherProject)
        if (!rangesOverlap(range, otherRange)) continue
        const stOwners = (st.ownerId ? [st.ownerId] : otherProjectOwners).filter(Boolean)
        const overlapStart = Math.max(range[0], otherRange[0])
        for (const ownerId of stOwners) {
          if (!assignedOwners.includes(ownerId)) continue
          const key = `${otherProject.id}:${st.id || st.kind}:${ownerId}`
          if (seen.has(key)) continue
          seen.add(key)
          ownerConflicts.push({
            projectId: otherProject.id,
            projectName: otherProject.name,
            stageKind: stageLabel(st),
            ownerId,
            ownerName: memberName(ownerId),
            date: halfDate(overlapStart),
            period: halfPeriod(overlapStart),
            rangeText: formatSlotRange(otherRange),
          })
        }
      }
    }
  }

  return {
    releaseChanged: false,
    previousRelease: formatSlotRange(stageId ? stageSlotRange((data?.stages || []).find(s => s.id === stageId), project) : null),
    nextRelease: formatSlotRange(range),
    affectedStages: [],
    outOfRangeStages,
    ownerConflicts,
    requiresConfirm: outOfRangeStages.length > 0 || ownerConflicts.length > 0,
  }
}

export const reviewKinds = [roughKind, ...fineKinds]
export const videoTypes = {
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  m4v: 'video/x-m4v',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  avi: 'video/x-msvideo',
}
export const maxVideosPerStage = 3
export function videoReplacementPrompt(oldest) {
  const warning = oldest.review?.status === 'submitted' || oldest.review?.rework?.state === 'open'
    ? '这版仍有未完成的审核或改稿。' : ''
  return `此阶段最多保留 ${maxVideosPerStage} 版。上传成功后会删除最早的「${oldest.name}」和对应批注，只保留归档记录。${warning}确定继续上传吗？`
}
export const videoLimit = 1024 ** 3
export const videoReviewLink = (stageId, videoId) => '#review/' + stageId + '/' + videoId
