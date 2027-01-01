import {
  isProjectClosed, latestStageVideo, linkedStage, nextHandoverActions, syncedOwner, upstreamUpdates,
  workflowBlockers, workflowStatus, workflowSteps, stageTypesFor,
} from './studio-model.js'
import { reviewAuthorId } from './review-roles.js'
import { reviewStatusLabel, videoVersion } from './review-list.js'

export const productionSkills = {
  topic: 'huangbai-topic-library / huangbai-script',
  brief: 'huangbai-business',
  demo: 'huangbai-broll-maker',
  outline: 'huangbai-script',
  script: 'huangbai-script',
  materials: 'huangbai-broll-maker / screenstudio',
  aroll: 'huangbai-aroll-maker',
  fine: 'huangbai-video-editor / huangbai-videocheck',
  share: 'huangbai-text-tutorial',
  cover: 'huangbai-cover-and-copy',
  publish: 'huangbai-guoshen / huangbai-publish',
  comments: '',
  retrospective: 'huangbai-topic-library',
}

export const productionLabels = {
  todo: '未开始', draft: '进行中', changes: '待修改', review: '待审核', paused: '已停滞',
  done: '已完成', skipped: '已跳过', delivered: '待核对', uploaded: '待提审',
}

export const productionGroups = [
  ['策划', ['topic', 'brief', 'demo', 'outline', 'script']],
  ['制作', ['materials', 'aroll', 'fine', 'share', 'cover']],
  ['运营', ['publish', 'comments', 'retrospective']],
]

export const deliverables = {
  topic: '参考案例、选题方向与来源链接',
  brief: '整理品牌要求、交付时间和禁区',
  demo: '可复现的样例、操作步骤与实测限制',
  outline: '大纲、分段时长和素材需求',
  script: '逐句口播、画面说明和演示步骤',
  materials: '按脚本段落交回素材、来源链接及缺失清单',
  aroll: '净口播、剪映工程和逐句切点，保留句尾余量',
  fine: '精剪版本、工程位置和逐条修改结果',
  share: '与成片一致的教程、案例和工具链接',
  cover: '各画幅封面、候选标题及发布文案',
  publish: '各平台的发布前检查结果，等待人工确认',
  comments: '评论区和社群高频问题、拟回复内容',
  retrospective: '结合数据和反馈提出可复用的经验与新选题',
}

const byTime = (a, b) => (b.at || '').localeCompare(a.at || '')
const inProgress = state => !['done', 'skipped', 'paused'].includes(state)

// Project, review and assistant all read the same saved evidence. Never infer approvals from a file or message.
export function productionSnapshot(project, stages, members, progress) {
  const projectStages = stages.filter(s => s.projectId === project.id)
  const events = []
  const flow = project.workflow || {}
  const returns = [...(flow.returns || [])].sort(byTime)
  const steps = productionGroups.flatMap(([, keys]) => keys).map(key => {
    const { label, video } = workflowSteps[key]
    const entry = flow.steps?.[key]
    const active = video && latestStageVideo(projectStages, key)
    const latest = active?.video
    const comments = progress?.reviews?.[key]
    const open = latest && comments?.id === latest.id ? comments.open : latest?.openCommentCount || 0
    const received = returns.filter(item => item.stepKey === key)
    const owner = syncedOwner(project, projectStages, members, key, progress)
    let status = workflowStatus(project, projectStages, key, progress)
    if (['brief','share'].includes(key) && (entry?.link || entry?.text)) status = 'done'
    if (latest && !latest.review && !open) status = 'uploaded'
    const newDelivery = !latest && received.length > 0 &&
      received[0].at > (entry?.updatedAt || entry?.confirmedAt || entry?.contentUpdatedAt || '')
    if (newDelivery && inProgress(status)) status = 'delivered'

    const record = (at, title, actorName, extra) => {
      if (at) events.push({ stepKey: key, at, title, actorName: actorName || '系统记录', ...extra })
    }
    if (entry?.confirmedAt) record(entry.confirmedAt, label + '已确认', entry.confirmedBy || owner)
    else if (entry?.contentUpdatedAt) record(entry.contentUpdatedAt, label + '已更新', entry.author)
    for (const item of received) record(item.at, item.title, item.actorName, { delivery: item })
    if (video) {
      for (const stage of projectStages.filter(s => stageTypesFor(key).includes(s.kind))) {
        const retained = (stage.archivedVideos || []).filter(v => v.reason === 'auto_cleanup_3d' && v.review?.status === 'approved')
        for (const item of [...(stage.videos || []), ...retained]) {
          const prefix = stage.kind + ' · 第 ' + videoVersion(stage, item) + ' 版'
          const review = item.review
          const ref = item.archivedAt || retained.includes(item) ? {} : { stageId: stage.id, videoId: item.id }
          record(item.createdAt, prefix + '已上传', item.uploadedBy?.name, ref)
          for (const [i, round] of (item.selfReviews || []).entries()) {
            record(round.at, prefix + '完成第 ' + (i + 1) + ' 轮自审', round.by?.name, ref)
          }
          record(review?.finalSubmittedAt, prefix + '已提交黄白终审', review?.finalSubmittedBy?.name, ref)
          record(review?.submittedAt, prefix + '已提交全员审片', review?.submittedBy?.name || review?.submitter, ref)
          if (review?.status === 'approved' || review?.status === 'changes_requested') {
            record(review.decidedAt, prefix + (review.status === 'approved' ? '审核通过' : '已退回'), review.decidedBy?.name, ref)
          }
        }
      }
    }
    const stage = active?.stage || linkedStage(projectStages, key)
    const authorId = latest && reviewAuthorId(latest, stage, project)
    const statusLabel = status === 'review' || (status === 'uploaded' && latest?.selfReviews?.length)
      ? reviewStatusLabel(latest) : productionLabels[status]
    return {
      key, label, owner, status, statusLabel, skill: productionSkills[key], open, newDelivery,
      ...(latest && {
        selfReviewCount: latest.selfReviews?.length || 0,
        reviewPhase: latest.review?.phase,
        author: members.find(m => m.id === authorId)?.name || latest.uploadedBy?.name || owner,
      }),
      reason: latest?.review?.status === 'changes_requested' ? latest.review.reason || '' : '',
      blockers: workflowBlockers(project, projectStages, key, progress),
      updates: upstreamUpdates(project, key), received,
      stageId: stage?.id, videoId: latest?.id, videoName: latest?.name, archived: !!latest?.archivedAt,
      version: latest && videoVersion(stage, latest), kind: stage?.kind,
    }
  })
  const index = Object.fromEntries(steps.map(s => [s.key, s]))
  const actions = []
  if (!isProjectClosed(project)) {
    const schedule = nextHandoverActions(project, projectStages, members, progress)
    const add = (step, what, who, kind = 'work') => {
      const scheduled = schedule.find(x => x.stepKey === step.key)
      actions.push({ stepKey: step.key, kind, what, who: who || step.owner, when: scheduled?.when || '' })
    }
    for (const step of [index.fine, index.aroll]) {
      const scheduled = schedule.find(x => x.stepKey === step.key)
      if (step.status === 'review') {
        if (step.open && step.reviewPhase !== 'final') {
          add(step, '处理 ' + step.open + ' 条修改意见后提交终审', step.author, 'rework')
        } else {
          const final = step.reviewPhase === 'final'
          add(step, (final ? '终审' : '查看并反馈') + step.label, final ? '黄白' : '全员', 'review')
        }
      } else if (step.status === 'changes') {
        const what = step.open ? '处理 ' + step.open + ' 条修改意见' : '按退回意见改片并重传'
        add(step, what, step.reason ? scheduled?.who : step.author, 'rework')
      } else if (step.status === 'uploaded') {
        add(step, step.selfReviewCount >= 2 ? '提交全员审片' : step.label + ' · 完成第 ' + (step.selfReviewCount + 1) + ' 轮自审', step.author)
      }
    }
    for (const step of steps) {
      if (step.status === 'delivered') add(step, workflowSteps[step.key].video ? '核对回传并上传审核版' : '核对' + step.label + '成果')
      else if (step.newDelivery && step.status === 'done') add(step, '核对' + step.label + '的新成果')
      else if (step.updates.length && step.status === 'done') add(step, '上游有更新，复核' + step.label)
    }
    // Projects can enter the workstation at an advanced stage, without imported earlier records.
    // Never send an editor back to idea collection just because previous records are absent.
    const editing = index.fine.videoId || index.aroll.videoId
    const published = index.publish.status === 'done'
    if (published) {
      for (const key of ['comments','retrospective']) {
        if (!['skipped','done'].includes(index[key].status)) {
          if (inProgress(index[key].status)) add(index[key], key === 'comments' ? '汇总评论和社群反馈' : '整理复盘结论')
          break
        }
      }
    } else if (editing) {
      if (index.aroll.status === 'done' && !index.fine.videoId && inProgress(index.fine.status)) add(index.fine, '开始精剪并交回初稿')
      if (index.fine.status === 'done') {
        if (inProgress(index.cover.status)) add(index.cover, '核对封面与发布文案')
        else if (['done','skipped'].includes(index.cover.status) && inProgress(index.publish.status)) add(index.publish, '核对发布资料')
      }
    } else {
      for (const action of schedule) actions.push(action)
    }
  }
  return {
    steps, events: events.sort(byTime),
    actions: actions.filter((a, i) => actions.findIndex(b => b.stepKey === a.stepKey) === i),
  }
}
