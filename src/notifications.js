import { periodName, shortDate } from './model.js'
import { isFinalReviewer, reviewAuthorId } from './review-roles.js'

const STORAGE_PREFIX = 'workbench-notifications-v1:'
const MAX_STORED_KEYS = 500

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

// 自审不通知。全员审片与终审分别计入未读，进入终审后撤下全员待办。
export function deriveNotifications(data, currentUser) {
  if (!data || !Array.isArray(data.stages)) return []
  const projectMap = new Map((data.projects || []).map(project => [project.id, project]))
  const memberMap = new Map((data.members || []).map(member => [member.id, member]))
  const items = []

  for (const stage of data.stages) {
    const project = projectMap.get(stage.projectId)
    if (!project) continue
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
    seenKeys: [],
    readKeys: [],
    dismissedKeys: [],
    activeToastKeys: [],
  }
}

function capList(values, limit = MAX_STORED_KEYS) {
  const unique = [...new Set((values || []).filter(Boolean))]
  return unique.length > limit ? unique.slice(unique.length - limit) : unique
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
      seenKeys: capList(parsed.seenKeys),
      readKeys: capList(parsed.readKeys),
      dismissedKeys: capList(parsed.dismissedKeys),
      activeToastKeys: capList(parsed.activeToastKeys),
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
      seenKeys: capList(state.seenKeys),
      readKeys: capList(state.readKeys),
      dismissedKeys: capList(state.dismissedKeys),
      activeToastKeys: capList(state.activeToastKeys),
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
export function reconcileNotificationState(prevState, notifications, currentUser) {
  const prev = prevState || emptyNotificationState()
  const list = notifications || []
  const byKey = new Map(list.map(item => [item.key, item]))

  if (!prev.initialized) {
    const seenKeys = capList(list.map(item => item.key))
    const initialRead = capList([
      ...prev.readKeys,
      ...list.filter(item => !item.isPending && !item.superseded).map(item => item.key),
    ])
    const nextState = {
      initialized: true,
      seenKeys,
      readKeys: initialRead,
      dismissedKeys: capList(prev.dismissedKeys),
      activeToastKeys: [],
    }
    return {
      state: nextState,
      activeToasts: [],
      newlyArrived: [],
      changed: true,
    }
  }

  const seenSet = new Set(prev.seenKeys)
  const readSet = new Set(prev.readKeys)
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
  const nextSeenKeys = capList([...seenSet])
  const changed = !sameArray(nextActiveKeys, prev.activeToastKeys) || !sameArray(nextSeenKeys, prev.seenKeys)

  const nextState = changed
    ? {
        initialized: true,
        seenKeys: nextSeenKeys,
        readKeys: prev.readKeys,
        dismissedKeys: prev.dismissedKeys,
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
    seenKeys: capList([...prev.seenKeys, key]),
    dismissedKeys: capList([...prev.dismissedKeys, key]),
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
    seenKeys: capList([...prev.seenKeys, ...targets]),
    dismissedKeys: capList([...prev.dismissedKeys, ...targets]),
    activeToastKeys: prev.activeToastKeys.filter(item => !removeSet.has(item)),
  }
}

export function markNotificationRead(prevState, key) {
  const prev = prevState || emptyNotificationState()
  if (!key) return prev
  return {
    ...prev,
    initialized: true,
    seenKeys: capList([...prev.seenKeys, key]),
    readKeys: capList([...prev.readKeys, key]),
    dismissedKeys: capList([...prev.dismissedKeys, key]),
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
    seenKeys: capList([...prev.seenKeys, ...keys]),
    readKeys: capList([...prev.readKeys, ...keys]),
    dismissedKeys: capList([...prev.dismissedKeys, ...keys, ...prev.activeToastKeys]),
    activeToastKeys: [],
  }
}
