import { periodName, projectOwnerIds, shortDate } from './model.js'
import { videoVersion } from './review-list.js'
import { isProjectClosed, latestStageVideo, linkedStepKey, workflowGroups, workflowStatus, workflowSteps } from './studio-model.js'
import { isFinalReviewer, reviewAuthorId } from './review-roles.js'

const STORAGE_PREFIX = 'workbench-notifications-v1:'
const MAX_HISTORY_KEYS = 500

const timeFormatter = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

export function formatNotificationTime(isoString) {
  if (!isoString) return ''
  const ms = Date.parse(isoString)
  if (!Number.isFinite(ms)) return ''
  return timeFormatter.format(new Date(ms))
}

export function formatReworkDeadline(rework) {
  if (!rework?.dueDate) return ''
  return `${shortDate(rework.dueDate)} ${periodName(rework.duePeriod || 'pm')}`
}

export function isSelfTriggered(item, user) {
  if (!item || !user) return false
  // 黄白自己的视频也需要单独完成终审。
  if (item.type === 'final') return false
  if (item.actorId && user.id) return item.actorId === user.id
  if (!item.actorId && item.actorName && user.name) return item.actorName === user.name
  return false
}

const productionSteps = workflowGroups.flatMap(group => group.items)

function nextStep(project, stages, key) {
  if (isProjectClosed(project)) return null
  const index = productionSteps.findIndex(step => step.key === key)
  if (index < 0) return null
  for (const step of productionSteps.slice(index + 1)) {
    const status = workflowStatus(project, stages, step.key)
    if (status === 'skipped' || (key === 'fine' && step.key === 'cover' && status === 'done')) continue
    return status === 'done' ? null : step
  }
  return null
}

function nextStepNote(step) {
  if (step?.key === 'fine') return '下一步，跟进精剪与审片'
  if (step?.key === 'cover') return '下一步，核对封面与文案'
  if (step?.key === 'publish') return '下一步，核对发布排期与分享资料'
  return step ? `下一步，跟进「${step.label}」` : ''
}

// 项目生产动态仅推给有协作权限的项目负责人和相关步骤执行人。
function addProductionNotifications(items, project, stages, userId, approvals) {
  const steps = project.workflow?.steps || {}
  const owner = projectOwnerIds(project).includes(userId)
  const assigned = key => Boolean(key && (steps[key]?.ownerId === userId ||
    stages.some(stage => linkedStepKey(stage.kind) === key && stage.ownerId === userId)))
  const base = {
    projectId: project.id,
    projectName: project.name || '未命名项目',
    studioStep: 'production',
    productionOnly: true,
    videoAvailable: false,
    isPending: false,
    isToastValid: true,
    superseded: false,
  }

  for (const key of ['aroll', 'fine']) {
    const active = latestStageVideo(stages, key)
    if (!active?.video?.id || active.video.archivedAt) continue
    const { stage, video } = active
    const involved = owner || stage.ownerId === userId || steps[key]?.ownerId === userId ||
      (stage.reviewerId || project.reviewerId) === userId || video.uploadedBy?.id === userId
    if (video.review?.status === 'approved') {
      const next = nextStep(project, stages, key)
      const approval = approvals.get(video)
      if (approval && (involved || assigned(next?.key) || video.review.submittedBy?.id === userId)) {
        approval.studioStep = 'production'
        approval.productionStep = key
        approval.nextNote = nextStepNote(next)
      }
    } else if (!video.review && video.createdAt && involved) {
      items.push({
        ...base, productionStep: key,
        key: `uploaded:${stage.id}:${video.id}`,
        type: 'uploaded',
        tone: 'info',
        title: key === 'aroll' ? '粗剪已同步到项目' : '精剪已同步到项目',
        stageKind: stage.kind,
        videoName: `第 ${videoVersion(stage, video)} 版 · ${video.name || '新视频'}`,
        statusLabel: '已同步',
        actionVerb: '上传了新版本',
        actorId: video.uploadedBy?.id || '',
        actorName: video.uploadedBy?.name || '',
        timestamp: video.createdAt,
        nextNote: video.selfReviews?.length === 2 ? '下一步，提交全员审片' : '下一步，完成两轮自审后提交全员审片',
      })
    }
  }

  for (const result of project.workflow?.returns || []) {
    const key = result?.stepKey
    if (!result?.id || !result.at || (!owner && !assigned(key))) continue
    items.push({
      ...base, productionStep: key,
      key: `returned:${project.id}:${result.id}`,
      type: 'returned',
      tone: 'success',
      title: '成果已同步到项目',
      stageKind: workflowSteps[key]?.label || '项目生产',
      videoName: result.title || '项目成果',
      statusLabel: '已回传',
      actionVerb: '回传了成果',
      actorName: result.actorName || '',
      timestamp: result.at,
      nextNote: '请在项目中核对回传成果',
    })
  }

  for (const [key, entry] of Object.entries(steps)) {
    const step = workflowSteps[key]
    if (!step || step.video || entry?.status !== 'done' || !entry.confirmedAt) continue
    const next = nextStep(project, stages, key)
    if (!owner && !assigned(key) && !assigned(next?.key)) continue
    items.push({
      ...base, productionStep: key,
      key: `confirmed:${project.id}:${key}:${entry.confirmedAt}`,
      type: 'confirmed',
      tone: 'success',
      title: '项目步骤已确认',
      stageKind: step.label,
      statusLabel: '已确认',
      actionVerb: '确认了交付',
      actorName: entry.confirmedBy || '',
      timestamp: entry.confirmedAt,
      nextNote: nextStepNote(next),
    })
  }
}

// 自审不通知。全员审片与终审分别计入未读，进入终审后撤下全员待办。
export function deriveNotifications(data, options) {
  // 兼容原先直接传入账号的调用，生产动态需明确授予项目协作权限。
  const { currentUser, canViewStudio } = options?.id ? { currentUser: options } : options || {}
  if (!data || !Array.isArray(data.stages)) return []
  const projectMap = new Map((data.projects || []).map(project => [project.id, project]))
  const memberMap = new Map((data.members || []).map(member => [member.id, member]))
  const items = []
  const approvals = new Map()
  const byProject = new Map()

  for (const stage of data.stages) {
    const project = projectMap.get(stage.projectId)
    if (!project) continue
    if (!byProject.has(project.id)) byProject.set(project.id, [])
    byProject.get(project.id).push(stage)
    const activeIds = new Set()

    for (const video of stage.videos || []) {
      if (!video?.id) continue
      activeIds.add(video.id)
      const review = video.review
      if (!review?.status) continue

      const base = {
        projectId: project.id,
        projectName: project.name || '未命名项目',
        stageId: stage.id,
        stageKind: stage.kind || '审片节点',
        videoId: video.id,
        videoName: video.name || '未命名视频',
        videoAvailable: true,
        archived: false,
      }

      if (review.status === 'submitted') {
        const final = review.phase === 'final'
        if (final && (!isFinalReviewer(currentUser) ||
          (review.finalReviewerId && review.finalReviewerId !== currentUser.id))) continue
        const actor = (final && review.finalSubmittedBy) || review.submittedBy
        const actorId = actor?.id || reviewAuthorId(video, stage, project)
        const actorName = actor?.name || review.submitter || memberMap.get(actorId)?.name || ''
        const type = final ? 'final' : 'submitted'
        const submittedAt = (final && review.finalSubmittedAt) || review.submittedAt
        items.push({
          ...base,
          key: `${type}:${stage.id}:${video.id}:${submittedAt || ''}`,
          type,
          tone: 'info',
          title: final ? '视频待终审' : '邀请全员审片',
          statusLabel: final ? '待终审' : '全员审片',
          actionVerb: final ? '提交了终审' : '邀请大家审片',
          actorId,
          actorName,
          timestamp: submittedAt || video.createdAt || '',
          reason: '',
          rework: null,
          reworkState: '',
          deadlineLabel: '',
          reworkOwnerName: '',
          isPending: true,
          isToastValid: true,
          superseded: false,
        })
      } else if (review.status === 'changes_requested') {
        const rework = review.rework || null
        const reworkOpen = rework?.state !== 'resubmitted'
        const pendingLabel = currentUser?.id && rework?.ownerId
          ? (currentUser.id === rework.ownerId ? '待我修改' : '团队待改')
          : '待修改'
        const reworkOwnerName = rework?.ownerId ? (memberMap.get(rework.ownerId)?.name || '') : ''
        const deadlineLabel = formatReworkDeadline(rework)
        const actorName = review.decidedBy?.name || ''

        items.push({
          ...base,
          key: `changes_requested:${stage.id}:${video.id}:${review.decidedAt || ''}`,
          type: 'changes_requested',
          tone: 'warning',
          title: '视频退回修改',
          statusLabel: reworkOpen ? pendingLabel : '已重提新版本',
          actionVerb: '退回修改',
          actorId: review.decidedBy?.id || '',
          actorName,
          timestamp: review.decidedAt || review.submittedAt || video.createdAt || '',
          reason: review.reason || '',
          rework,
          reworkState: rework?.state || 'open',
          deadlineLabel,
          reworkOwnerName,
          isPending: reworkOpen,
          isToastValid: reworkOpen,
          superseded: false,
        })

        if (review.submittedAt) {
          items.push({
            ...base,
            key: `submitted:${stage.id}:${video.id}:${review.submittedAt}`,
            type: 'submitted',
            tone: 'muted',
            title: '视频提审记录',
            statusLabel: '曾提审 · 已退回',
            actionVerb: '提交了视频审核',
            actorId: review.submittedBy?.id || '',
            actorName: review.submittedBy?.name || review.submitter || '',
            timestamp: review.submittedAt,
            reason: '',
            rework: null,
            reworkState: '',
            deadlineLabel: '',
            reworkOwnerName: '',
            isPending: false,
            isToastValid: false,
            superseded: true,
          })
        }
      } else if (review.status === 'approved') {
        const actorName = review.decidedBy?.name || ''
        items.push({
          ...base,
          key: `approved:${stage.id}:${video.id}:${review.decidedAt || ''}`,
          type: 'approved',
          tone: 'success',
          title: '视频审核通过',
          statusLabel: '已通过',
          actionVerb: '审核通过',
          actorId: review.decidedBy?.id || '',
          actorName,
          timestamp: review.decidedAt || review.submittedAt || video.createdAt || '',
          reason: review.reason || '',
          rework: null,
          reworkState: '',
          deadlineLabel: '',
          reworkOwnerName: '',
          isPending: false,
          isToastValid: true,
          superseded: false,
        })
        approvals.set(video, items.at(-1))

        if (review.submittedAt) {
          items.push({
            ...base,
            key: `submitted:${stage.id}:${video.id}:${review.submittedAt}`,
            type: 'submitted',
            tone: 'muted',
            title: '视频提审记录',
            statusLabel: '曾提审 · 已通过',
            actionVerb: '提交了视频审核',
            actorId: review.submittedBy?.id || '',
            actorName: review.submittedBy?.name || review.submitter || '',
            timestamp: review.submittedAt,
            reason: '',
            rework: null,
            reworkState: '',
            deadlineLabel: '',
            reworkOwnerName: '',
            isPending: false,
            isToastValid: false,
            superseded: true,
          })
        }
      }
    }

    for (const archived of stage.archivedVideos || []) {
      if (!archived?.id || activeIds.has(archived.id)) continue
      if (archived.review?.status !== 'approved') continue
      items.push({
        projectId: project.id,
        projectName: project.name || '未命名项目',
        stageId: stage.id,
        stageKind: stage.kind || '审片节点',
        videoId: archived.id,
        videoName: archived.name || '历史归档版本',
        videoAvailable: false,
        archived: true,
        key: `approved:${stage.id}:${archived.id}:${archived.review.decidedAt || ''}`,
        type: 'approved',
        tone: 'success',
        title: '视频审核通过',
        statusLabel: '已通过 · 已归档',
        actionVerb: '审核通过',
        actorId: archived.review.decidedBy?.id || '',
        actorName: archived.review.decidedBy?.name || '',
        timestamp: archived.review.decidedAt || archived.archivedAt || archived.createdAt || '',
        reason: archived.review.reason || '',
        rework: null,
        reworkState: '',
        deadlineLabel: '',
        reworkOwnerName: '',
        isPending: false,
        isToastValid: false,
        superseded: false,
      })
    }
  }

  if (canViewStudio && currentUser?.id) {
    for (const project of projectMap.values()) {
      addProductionNotifications(items, project, byProject.get(project.id) || [], currentUser.id, approvals)
    }
  }

  return items.sort((a, b) => {
    const cmp = (b.timestamp || '').localeCompare(a.timestamp || '')
    if (cmp !== 0) return cmp
    if (a.superseded !== b.superseded) return a.superseded ? 1 : -1
    return a.key.localeCompare(b.key)
  })
}

export function isNotificationUnread(item, readKeys, currentUser) {
  if (!item || item.superseded) return false
  const readSet = readKeys instanceof Set ? readKeys : new Set(readKeys || [])
  if (readSet.has(item.key)) return false
  if (isSelfTriggered(item, currentUser)) return false
  return true
}

export function countUnreadNotifications(items, readKeys, currentUser) {
  const readSet = readKeys instanceof Set ? readKeys : new Set(readKeys || [])
  return (items || []).reduce((count, item) => count + (isNotificationUnread(item, readSet, currentUser) ? 1 : 0), 0)
}

export function countPendingNotifications(items) {
  return (items || []).reduce((count, item) => count + (item.isPending ? 1 : 0), 0)
}

export function filterNotifications(items, tab, readKeys, currentUser) {
  const list = items || []
  if (tab === 'unread') {
    const readSet = readKeys instanceof Set ? readKeys : new Set(readKeys || [])
    return list.filter(item => isNotificationUnread(item, readSet, currentUser))
  }
  if (tab === 'pending') {
    return list.filter(item => item.isPending)
  }
  return list
}

export function emptyNotificationState() {
  return {
    initialized: false,
    productionInitialized: false,
    seenKeys: [],
    readKeys: [],
    dismissedKeys: [],
    activeToastKeys: [],
  }
}

// 对账时才知道哪些通知已退场。保留仍在列表内的状态，避免超过 500 条后旧记录反复弹出。
function notificationKeys(values, current) {
  const keys = [...new Set((values || []).filter(Boolean))]
  if (!current || keys.length <= MAX_HISTORY_KEYS) return keys
  return keys.filter((key, index) => index >= keys.length - MAX_HISTORY_KEYS || current.has(key))
}

export function loadNotificationState(userId, storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  if (!userId || !storage) return emptyNotificationState()
  try {
    const raw = storage.getItem(STORAGE_PREFIX + userId)
    if (!raw) return emptyNotificationState()
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return emptyNotificationState()
    return {
      initialized: Boolean(parsed.initialized),
      productionInitialized: Boolean(parsed.productionInitialized),
      seenKeys: notificationKeys(parsed.seenKeys),
      readKeys: notificationKeys(parsed.readKeys),
      dismissedKeys: notificationKeys(parsed.dismissedKeys),
      activeToastKeys: notificationKeys(parsed.activeToastKeys),
    }
  } catch {
    return emptyNotificationState()
  }
}

export function saveNotificationState(userId, state, storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  if (!userId || !storage || !state) return
  try {
    storage.setItem(STORAGE_PREFIX + userId, JSON.stringify({
      initialized: Boolean(state.initialized),
      productionInitialized: Boolean(state.productionInitialized),
      seenKeys: notificationKeys(state.seenKeys),
      readKeys: notificationKeys(state.readKeys),
      dismissedKeys: notificationKeys(state.dismissedKeys),
      activeToastKeys: notificationKeys(state.activeToastKeys),
    }))
  } catch {}
}

function sameArray(a, b) {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * 根据最新工作台通知列表对账常驻 Toast 队列与已见集合：
 * - 首次在当前设备登录时建立基线（历史已完结记录不乱弹旧弹窗，待处理事项保留未读角标）；
 * - 后续轮询或刷新时：多条新动态同时到达全部进入常驻 Toast 队列（不漏报、不自动消失）；
 * - 已被审核处理、撤回、重提或删除的过时 Toast 自动从队列移除；
 * - 已手动关闭（dismissedKeys）或已读（readKeys）的提醒刷新页面绝不重复弹出。
 */
export function reconcileNotificationState(prevState, notifications, currentUser, canViewStudio = true) {
  const prev = prevState || emptyNotificationState()
  const list = notifications || []
  const byKey = new Map(list.map(item => [item.key, item]))

  if (!prev.initialized) {
    const seenKeys = [...byKey.keys()]
    const initialRead = notificationKeys([
      ...prev.readKeys,
      ...list.filter(item => !item.isPending && !item.superseded).map(item => item.key),
    ], byKey)
    const nextState = {
      initialized: true,
      productionInitialized: canViewStudio,
      seenKeys,
      readKeys: initialRead,
      dismissedKeys: notificationKeys(prev.dismissedKeys, byKey),
      activeToastKeys: [],
    }
    return {
      state: nextState,
      activeToasts: [],
      newlyArrived: [],
      changed: true,
    }
  }

  // 旧版已登录账号初次收到生产数据时，只补记历史，不影响同轮新增的审片待办。
  const baseline = []
  for (const item of list) {
    if (!item.productionOnly) continue
    // 提审和上传可能在同一轮到达，撤回提审后不能把同一版本当作新上传。
    const videoKey = item.type === 'uploaded' && item.key.slice('uploaded:'.length) + ':'
    if (!prev.productionInitialized || (videoKey && prev.seenKeys.some(key =>
      key.startsWith('submitted:' + videoKey) || key.startsWith('final:' + videoKey)))) {
      baseline.push(item.key)
    }
  }
  const seenSet = new Set([...prev.seenKeys, ...baseline])
  const readSet = new Set([...prev.readKeys, ...baseline])
  const dismissedSet = new Set(prev.dismissedKeys)

  // 保留仍然有效且未被关闭/已读的常驻 Toast
  const keptActiveKeys = prev.activeToastKeys.filter(key => {
    if (dismissedSet.has(key) || readSet.has(key)) return false
    const item = byKey.get(key)
    return Boolean(item && item.isToastValid && !item.superseded)
  })
  const activeSet = new Set(keptActiveKeys)

  // 检测本轮所有新增通知（支持多条同时到达，按最新在前插入队列）
  const newlyArrived = []
  for (const item of list) {
    if (seenSet.has(item.key)) continue
    seenSet.add(item.key)
    if (item.superseded || !item.isToastValid) continue
    if (dismissedSet.has(item.key) || readSet.has(item.key)) continue
    if (isSelfTriggered(item, currentUser)) continue
    newlyArrived.push(item)
  }

  const nextActiveKeys = [
    ...newlyArrived.map(item => item.key).filter(key => !activeSet.has(key)),
    ...keptActiveKeys,
  ]
  const nextSeenKeys = notificationKeys([...seenSet], byKey)
  const nextReadKeys = notificationKeys([...readSet], byKey)
  const nextDismissedKeys = notificationKeys(prev.dismissedKeys, byKey)
  const changed = prev.productionInitialized !== canViewStudio ||
    !sameArray(nextReadKeys, prev.readKeys) || !sameArray(nextDismissedKeys, prev.dismissedKeys) ||
    !sameArray(nextActiveKeys, prev.activeToastKeys) || !sameArray(nextSeenKeys, prev.seenKeys)

  const nextState = changed
    ? {
        initialized: true,
        productionInitialized: canViewStudio,
        seenKeys: nextSeenKeys,
        readKeys: nextReadKeys,
        dismissedKeys: nextDismissedKeys,
        activeToastKeys: nextActiveKeys,
      }
    : prev

  return {
    state: nextState,
    activeToasts: nextActiveKeys.map(key => byKey.get(key)).filter(Boolean),
    newlyArrived,
    changed,
  }
}

export function dismissToastNotification(prevState, key) {
  const prev = prevState || emptyNotificationState()
  if (!key) return prev
  return {
    ...prev,
    initialized: true,
    seenKeys: notificationKeys([...prev.seenKeys, key]),
    dismissedKeys: notificationKeys([...prev.dismissedKeys, key]),
    activeToastKeys: prev.activeToastKeys.filter(item => item !== key),
  }
}

export function dismissAllToastNotifications(prevState, keys) {
  const prev = prevState || emptyNotificationState()
  const targets = (keys || prev.activeToastKeys || []).filter(Boolean)
  if (!targets.length) return prev
  const removeSet = new Set(targets)
  return {
    ...prev,
    initialized: true,
    seenKeys: notificationKeys([...prev.seenKeys, ...targets]),
    dismissedKeys: notificationKeys([...prev.dismissedKeys, ...targets]),
    activeToastKeys: prev.activeToastKeys.filter(item => !removeSet.has(item)),
  }
}

export function markNotificationRead(prevState, key) {
  const prev = prevState || emptyNotificationState()
  if (!key) return prev
  return {
    ...prev,
    initialized: true,
    seenKeys: notificationKeys([...prev.seenKeys, key]),
    readKeys: notificationKeys([...prev.readKeys, key]),
    dismissedKeys: notificationKeys([...prev.dismissedKeys, key]),
    activeToastKeys: prev.activeToastKeys.filter(item => item !== key),
  }
}

export function markAllNotificationsRead(prevState, notifications) {
  const prev = prevState || emptyNotificationState()
  const keys = (notifications || []).filter(item => !item.superseded).map(item => item.key)
  if (!keys.length && !prev.activeToastKeys.length) return prev
  return {
    ...prev,
    initialized: true,
    seenKeys: notificationKeys([...prev.seenKeys, ...keys]),
    readKeys: notificationKeys([...prev.readKeys, ...keys]),
    dismissedKeys: notificationKeys([...prev.dismissedKeys, ...keys, ...prev.activeToastKeys]),
    activeToastKeys: [],
  }
}
