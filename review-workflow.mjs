import { reviewAuthorId, isFinalReviewer } from './src/review-roles.js'
import { fail } from './storage.mjs'
import { lookupVideo, reopenLinkedRework } from './review.mjs'
import { projectOwnerIds } from './src/model.js'
import { fineKinds, reviewChecks, roughKind, workflowStatus } from './src/studio-model.js'

const pending = () => ({ state: 'pending' })
const dueTimestamp = (date, period) => Date.parse(date + (period === 'am' ? 'T12:00:00+08:00' : 'T18:00:00+08:00'))

function verifiedChecks(keys, expected, message) {
  const ids = expected.map(([key]) => key)
  if (!Array.isArray(keys) || !ids.every(key => keys.includes(key))) fail(message, 422)
  return ids
}

function reworkDeadline(input, stage, project, validDate, now) {
  const date = validDate(input.dueDate)
  if (input.duePeriod && !['am', 'pm'].includes(input.duePeriod)) fail('请选择上午或下午')
  if (date) {
    const duePeriod = input.duePeriod || 'pm'
    if (dueTimestamp(date, duePeriod) < +now) {
      fail('改稿截止时间不能早于当前时间，请调整日期或时段', 422)
    }
    return { dueDate: date, duePeriod }
  }

  const candidates = [
    [stage.end, stage.endPeriod || 'pm'],
    [stage.start, stage.startPeriod || 'am'],
    [project.end, project.endPeriod || 'pm'],
  ]
  const next = candidates.find(([day, period]) => day && dueTimestamp(day, period) >= +now)
  return { dueDate: next?.[0] || '', duePeriod: next?.[1] || 'pm' }
}

function resolveReworkOwner(data, project, stage, video, currentReview, input, actor) {
  const members = Array.isArray(data.members) ? data.members : []
  const candidates = [
    input.reworkOwnerId,
    stage.ownerId,
    ...projectOwnerIds(project),
    currentReview?.submittedBy?.id,
    video?.uploadedBy?.id,
    actor?.id,
  ].filter(Boolean)

  for (const id of candidates) {
    const found = members.find(member => member.id === id)
    if (found) return found
  }
  if (actor?.id) return { id: actor.id, name: actor.name || '团队成员' }
  return members[0] || null
}

export function updateReview(data, action, input, validDate, now = new Date(), actor = null, finalReviewerId = '') {
  const { stage, video } = lookupVideo(data, input.stageId, input.videoId)
  const project = data.projects.find(item => item.id === stage.projectId)
  if (!project) fail('找不到这版视频所属的项目', 404)
  const current = video.review
  const strictChecks = Boolean(input.requireChecks || process.env.WORKBENCH_STRICT_REVIEW_CHECKS === '1')

  if (action === 'review.sync') {
    if (!current) fail('请先提交审核', 409)
    return { changed: false }
  }

  if (['review.self', 'review.submit', 'review.final', 'review.withdraw'].includes(action)) {
    const authorId = reviewAuthorId(video, stage, project)
    if (!actor?.id || (authorId && actor.id !== authorId)) fail('只有作者可以自审、提审或撤回', 403)
    if (stage.videos.at(-1)?.id !== video.id) fail('请切换到最新上传的视频', 409)
  }

  if (action === 'review.self') {
    if (current && current.status !== 'superseded') fail('此版本已提审，不能重复自审', 409)
    const rounds = video.selfReviews || []
    if (rounds.length >= 2 || input.round !== rounds.length + 1) fail('自审轮次已更新，请刷新后再操作', 409)
    const note = typeof input.note === 'string' ? input.note.trim() : ''
    if (!note || note.length > 500) fail('请填写 1 到 500 字的自审意见，或确认本轮检查无修改', 422)
    video.selfReviews = [...rounds, {
      note, at: now.toISOString(), by: { id: actor.id, name: actor.name }, videoId: video.id,
    }]
    return { changed: true }
  }

  if (action === 'review.final') {
    if (current?.status !== 'submitted') fail('请先提交全员审片', 409)
    if (current.phase === 'final') return { changed: false }
    if (video.openCommentCount > 0) fail('请先处理本版所有待改批注，再提交终审', 422)
    current.phase = 'final'
    current.finalSubmittedAt = now.toISOString()
    current.finalSubmittedBy = { id: actor.id, name: actor.name }
    if (finalReviewerId) current.finalReviewerId = finalReviewerId
    current.notifications ??= {}
    current.notifications.final = pending()
    return { changed: true }
  }

  if (action === 'review.withdraw') {
    if (!current) return { changed: false }
    if (current.status !== 'submitted') fail('只能撤回待审核状态的提交', 409)
    reopenLinkedRework(data, stage, video)
    delete video.review
    return { changed: true }
  }

  if (action === 'review.submit') {
    if (current?.status === 'submitted') return { changed: false }
    if (current && current.status !== 'superseded') {
      fail('此版本已经审核，请上传新版本后重新提审', 409)
    }
    if (video.selfReviews?.length !== 2) fail('请先完成两轮自审，再提交全员审片', 422)

    // C3：未上传过粗剪视频时允许直接提审精剪；传过粗剪但未通过时才拦截
    if (strictChecks && fineKinds.includes(stage.kind)) {
      const roughStages = data.stages.filter(item => item.projectId === project.id && item.kind === roughKind)
      const hasPendingRough = roughStages.some(item => (item.videos?.length || 0) > 0) &&
        workflowStatus(project, data.stages.filter(item => item.projectId === project.id), 'aroll') !== 'done'
      if (hasPendingRough) {
        fail('该项目已有口播粗剪视频尚未通过审核，请先通过「口播粗剪」后再提审精剪', 422)
      }
    }

    const expectedSelf = stage.kind === roughKind ? reviewChecks.rough : reviewChecks.fine
    const selfChecks = (strictChecks || input.selfChecks !== undefined)
      ? verifiedChecks(input.selfChecks, expectedSelf, '请先逐项勾选提审自检清单后再提交审核')
      : undefined

    const submitter = typeof input.submitter === 'string' ? input.submitter.trim().slice(0, 50) : ''
    video.review = {
      status: 'submitted',
      phase: 'team',
      submittedAt: now.toISOString(),
      submitter,
      notifications: { submitted: pending() },
      ...(selfChecks ? { selfChecks } : {}),
    }
    stage.status = '进行中'

    // 认领并归口本项目同阶段（或从视频初稿转入视频修改）此前所有未完结的退回待办
    const eligibleStages = data.stages.filter(item => item.projectId === project.id &&
      (item.id === stage.id || (stage.kind === '视频修改' && item.kind === '视频初稿')))
    const openReturned = eligibleStages
      .flatMap(item => item.videos || [])
      .filter(item =>
        item.id !== video.id &&
        item.review?.rework?.state === 'open' &&
        (!video.createdAt || !item.createdAt || video.createdAt >= item.createdAt)
      )
    for (const returned of openReturned) {
      returned.review.rework.state = 'resubmitted'
      returned.review.rework.resubmittedVideoId = video.id
    }
    return { changed: true }
  }

  if (action !== 'review.decide') fail('不支持的审核操作', 400)
  if (!isFinalReviewer(actor)) fail('只有超级管理员可以终审', 403)
  const { decision } = input
  if (!['approved', 'changes_requested'].includes(decision)) fail('请选择通过或退回修改')
  if (current?.status === decision) return { changed: false }
  if (current?.status === 'superseded') {
    fail('此版本已被新上传的视频版本替代，请切换到最新版本进行审核', 409)
  }
  if (current?.status !== 'submitted') fail('只能审核待审核的视频版本', 409)

  if (current.phase !== 'final') fail('请等待作者提交终审', 409)
  current.notifications ??= {}

  const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
  if (reason.length > 500) fail('审核意见不能超过 500 字')

  if (decision === 'approved' && (strictChecks || input.reviewerChecks !== undefined)) {
    const expectedDecision = stage.kind === roughKind ? reviewChecks.roughDecision : reviewChecks.fineDecision
    current.reviewerChecks = verifiedChecks(input.reviewerChecks, expectedDecision, '请先完成审核核对清单后再点击通过')
  } else if (Array.isArray(input.reviewerChecks) && input.reviewerChecks.length) {
    current.reviewerChecks = input.reviewerChecks
  }

  if (decision === 'changes_requested') {
    if (!reason) fail('请填写退回原因')
    const owner = resolveReworkOwner(data, project, stage, video, current, input, actor)
    if (!owner) fail('请先为节点或项目选择团队负责人', 422)
    current.rework = {
      state: 'open',
      ownerId: owner.id,
      ...(owner.name ? { ownerName: owner.name } : {}),
      ...reworkDeadline(input, stage, project, validDate, now),
    }
    current.notifications.task = pending()
  }

  Object.assign(current, { status: decision, decidedAt: now.toISOString(), reason })
  if (stage.videos.at(-1)?.id === video.id) {
    stage.status = decision === 'approved' ? '已完成' : '进行中'
    // 若在「视频修改」阶段审核通过，仅当「视频初稿」没有待审、待返修或晚上传的未提审新初稿时，才同步标为已完成
    if (decision === 'approved' && stage.kind === '视频修改') {
      const modCreatedMs = Date.parse(video.createdAt || '')
      for (const draftStage of data.stages) {
        if (draftStage.projectId === project.id && draftStage.kind === '视频初稿' && draftStage.status === '进行中') {
          const drafts = draftStage.videos || []
          const hasActiveOrNewerUnsubmittedDraft = drafts.some(v => {
            if (v.review?.status === 'submitted' || v.review?.rework?.state === 'open') return true
            if (!v.review) {
              const draftMs = Date.parse(v.createdAt || '')
              if (!Number.isFinite(modCreatedMs) || !Number.isFinite(draftMs) || draftMs >= modCreatedMs || drafts.at(-1)?.id === v.id) {
                return true
              }
            }
            return false
          })
          if (!hasActiveOrNewerUnsubmittedDraft) draftStage.status = '已完成'
        }
      }
    }
  }
  current.notifications.decision = pending()
  return { changed: true }
}

export function reviewDueTimestamp({ dueDate, duePeriod }) {
  return dueDate && String(dueTimestamp(dueDate, duePeriod))
}
