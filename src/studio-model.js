export const roughKind = '口播粗剪'
export const fineKinds = ['视频初稿', '视频修改']
export const reviewChecks = {
  rough: [
    ['take', '比对了多遍录制，选取最佳口播，录音与表现可用'],
    ['roughCut', '语句完整、人物居中、句后留约 1–2 秒，未加美颜'],
    ['roughExport', '确认粗剪审核版可播放，色彩和声音正常'],
  ],
  fine: [
    ['clips', '逐个复合片段检查字幕、接缝、声音、美颜、录屏和动画'],
    ['timeline', '完整检查整体轨道的衔接、节奏、闪屏、黑帧和跳帧'],
    ['export', '60 帧工程，2K 30 帧导出并打开优化，文件名带版本号'],
    ['selfReview', '使用 Video Check 自审导出文件，返修后复查'],
    ['archive', '同一版本已放入剪映小组对应项目，并确认可播放'],
  ],
  roughDecision: [['roughPlayback', '完整查看口播粗剪并核对验收要求']],
  fineDecision: [
    ['overall', '第一遍完整检查内容、结构、开头与整体节奏'],
    ['technical', '第二遍逐秒核对字幕、声画、黑帧、安全区和录屏'],
  ],
}

export const workflowGroups = [
  { key: 'planning', label: '策划', items: [
    { key: 'topic', sync: '选题中台', label: '选题', help: '收集参考，确定这一期拍什么、给谁看；点「确认定题」后进入下游。', hint: '写下选题方向、切入角度或定题结论' },
    { key: 'demo', label: '跑 Demo', sources: ['topic'], ai: true, skippable: true, help: '留下可查看的成果和实测结论。', hint: '做出了什么？哪些效果值得放进大纲？' },
    { key: 'outline', label: '写大纲', deps: ['demo'], skippable: true, help: '黄白写稿会结合项目文档、选题和 Demo 起草大纲。' },
    { key: 'script', label: '写脚本', deps: ['outline'], help: '黄白写稿会把已确认的大纲细化成逐句口播和对应画面。' },
  ] },
  { key: 'production', label: '制作', items: [
    { key: 'materials', label: '素材与录制', deps: ['outline'], sources: ['script'], ai: true, skippable: true, help: '按段准备素材，记录录屏、拍摄和备用镜头的位置。' },
    { key: 'aroll', sync: '审片中台', label: roughKind, deps: ['script'], video: true, skippable: true, help: '选出最佳口播并保留剪辑余量。无口播项目可标为「本期跳过」。' },
    { key: 'fine', sync: '审片中台', label: '精剪与审片', deps: ['aroll'], sources: ['materials'], video: true, help: '作者完成两轮自审后提交全员审，处理好批注后再交给黄白终审。' },
    { key: 'cover', sync: '封面与文案', label: '封面与文案', deps: ['script'], sources: ['fine'], ai: true, skippable: true, help: '从脚本提炼封面看点，核对成图、标题和发布文案；外部做图也可在此补充链接并手动确认。', hint: '可补充外部封面图链接、定稿标题与发布正文' },
  ] },
  { key: 'operations', label: '运营', items: [
    { key: 'publish', sync: '发布排期与数据看板', label: '发布与分享', deps: ['fine', 'cover'], help: '核对版本、商单标识和分享资料，登记各平台发布链接并确认发布。', hint: '登记已发布的平台与作品链接，或补充发布备注' },
    { key: 'comments', label: '互动维护', sources: ['publish'], skippable: true, help: '汇总评论区和社群里的重要反馈、高频问题与回复。' },
    { key: 'retrospective', sync: '数据看板', label: '数据复盘', deps: ['comments'], sources: ['publish'], ai: true, skippable: true, help: '结合作品表现数据和评论反馈，记录下一条的改进方向。', hint: '记录本期数据亮点、不足与下期改进结论' },
  ] },
]

export const workflowSteps = Object.fromEntries(workflowGroups.flatMap(group => group.items.map(item => [item.key, item])))
export const mergedSteps = { collect: 'topic', record: 'materials', community: 'comments', copy: 'cover', brief: 'topic', share: 'publish' }
export const extras = {
  brief: { key: 'brief', label: '品牌 brief', help: '品牌要求、限制和交付物' },
  share: { key: 'share', label: '分享文档', sources: ['script', 'materials'], ai: true, help: '整理工具、素材和操作步骤' },
}
Object.assign(workflowSteps, extras)

export function canSkipStep(key) {
  return Boolean(workflowSteps[key] && key !== 'publish' && !extras[key])
}

// 排期沿用旧项目的阶段名，新增节点按协作页的顺序和名称选择。
const stageTypes = {
  topic: ['选题'], demo: ['跑 Demo'], outline: ['大纲审核'], script: ['脚本审核'],
  materials: ['素材与录制'], aroll: [roughKind], fine: fineKinds, cover: ['封面与文案'],
  publish: ['发布／发稿'], comments: ['互动维护'], retrospective: ['数据复盘'],
}
export const milestoneKinds = Object.values(stageTypes).flat()

const timelineLabels = { 大纲审核: '大纲', 脚本审核: '脚本', 视频初稿: '初稿', '发布／发稿': '发布' }
export const timelineKinds = Object.keys(timelineLabels)
// 旧项目中，排过日期、上传视频和完成协作都不代表用户手动选了这个节点。
export const isTimelineNode = stage => stage.timelineVisible ?? timelineKinds.includes(stage.kind)
export const timelineLabel = kind => Object.hasOwn(timelineLabels, kind) ? timelineLabels[kind] : milestoneName(kind)

export function stageTypesFor(key) {
  return Object.hasOwn(stageTypes, key) ? stageTypes[key] : key === 'collect' ? stageTypes.topic : []
}

export function linkedStage(stages, key) {
  const kind = !workflowSteps[key]?.video && stageTypesFor(key)[0]
  if (!kind || key === 'collect') return undefined
  const matches = stages.filter(stage => stage.kind === kind)
  return matches.find(stage => stage.end || stage.start) || matches[0]
}

export function linkedStepKey(kind) {
  return Object.keys(stageTypes).find(key => stageTypes[key].includes(kind))
}

export function milestoneName(kind) {
  const key = linkedStepKey(kind)
  return key && key !== 'fine' ? workflowSteps[key].label : kind
}

export const workflowStageStatus = { done: '已完成', draft: '进行中', todo: '未开始', paused: '已停滞', skipped: '已跳过' }

const isArchivedApproval = video => video.reason === 'auto_cleanup_3d' && video.review?.status === 'approved'

export function stageReviewLocks(stage) {
  const videos = stage?.videos || []
  const retainedApproval = (stage?.archivedVideos || []).some(isArchivedApproval)
  return {
    kindLocked: retainedApproval || videos.length > 0,
    statusLocked: retainedApproval || videos.some(video => video.review),
  }
}

export function latestStageVideo(stages, key) {
  const types = stageTypesFor(key)
  return stages.filter(stage => types.includes(stage.kind)).flatMap(stage => {
    const approvals = (stage.archivedVideos || []).filter(isArchivedApproval)
    return [...(stage.videos || []), ...approvals].map(video => ({ stage, video }))
  })
    .sort((a, b) => (b.video.createdAt || '').localeCompare(a.video.createdAt || ''))[0]
}

export function workflowStatus(project, stages, key, progress) {
  const steps = project?.workflow?.steps
  const stepEntry = steps?.[key]
  if (!workflowSteps[key]?.video) {
    const stage = linkedStage(stages, key)
    const scheduled = { 已完成: 'done', 进行中: 'draft', 已停滞: 'paused', 已跳过: 'skipped' }[stage?.status]
    if (stepEntry?.status === 'skipped' || scheduled === 'skipped') return 'skipped'
    if (stepEntry?.status === 'done' || scheduled === 'done') return 'done'
    const status = workflowSteps[key].sync ? scheduled || stepEntry?.status : stepEntry?.status || scheduled
    if (key === 'cover') {
      if (progress?.cover?.finalWithCopy) return 'done'
      if (progress?.cover || project?.workflow?.artifacts || project?.workflow?.copyDraft || stepEntry?.text || stepEntry?.link) return status === 'paused' ? 'paused' : 'draft'
    }
    if (key === 'topic') {
      const confirmedTopic = progress?.topics?.some(item =>
        item.category === '选题' && (!item.meetingDecision || item.meetingDecision === '已定题')
      )
      if (confirmedTopic || stepEntry?.adopted) return 'done'
      if (progress?.topics?.length || stepEntry?.topicRefs?.length || stepEntry?.files?.length || stepEntry?.text || stepEntry?.link || stage?.link) {
        return status === 'paused' ? 'paused' : 'draft'
      }
    }
    const rows = progress?.metrics?.rows
    if (key === 'publish') {
      if (rows?.some(row => row.published)) return 'done'
      if (rows?.length || stepEntry?.text || stepEntry?.link || stage?.link) return status === 'paused' ? 'paused' : 'draft'
    }
    if (key === 'retrospective') {
      if (rows?.length) {
        const hasNumbers = rows.some(row => ['views', 'likes', 'comments', 'saves', 'shares', 'gained', 'impressions'].some(field => Number.isFinite(row[field])))
        return hasNumbers ? 'done' : 'draft'
      }
      if (stepEntry?.text || stepEntry?.link) return status === 'paused' ? 'paused' : 'draft'
    }
    if (status) return status
    return Object.keys(mergedSteps).some(old => !extras[old] && mergedSteps[old] === key && steps?.[old]) ? 'draft' : 'todo'
  }

  const video = latestStageVideo(stages, key)?.video
  const matchingStages = stages.filter(stage => stageTypesFor(key).includes(stage.kind))
  if (!video) {
    if (stepEntry?.status === 'skipped' || (matchingStages.length > 0 && matchingStages.every(s => s.status === '已跳过'))) {
      return 'skipped'
    }
    if (matchingStages.some(s => s.status === '已停滞')) return 'paused'
    return 'todo'
  }
  const decision = { approved: 'done', submitted: 'review', changes_requested: 'changes' }[video.review?.status]
  if (decision) return decision
  if (stepEntry?.status === 'skipped') return 'skipped'
  const comments = progress?.reviews?.[key]
  return comments?.id === video.id && comments.open ? 'changes' : 'draft'
}

// Show assigned owners first. Source authors are fallbacks, never new assignments.
export function syncedOwner(project, stages, members, key, progress) {
  const member = id => members.find(item => item.id === id)?.name
  const active = workflowSteps[key].video && latestStageVideo(stages, key)
  const stage = active?.stage || (workflowSteps[key].video
    ? stages.find(item => stageTypesFor(key).includes(item.kind) && item.ownerId)
    : linkedStage(stages, key) || (key === 'retrospective' && linkedStage(stages, 'publish')))
  const assigned = member(active?.video.review?.rework?.ownerId) || member(stage?.ownerId) || member(project.workflow?.steps?.[key]?.ownerId)
  if (assigned) return assigned
  const names = list => [...new Set(list?.map(item => item.owner).filter(Boolean))].join('、')
  const cover = progress?.cover
  const source = key === 'topic' ? names(progress?.topics) || project.workflow?.steps?.topic?.author
    : key === 'cover' ? cover?.final?.author || cover?.latest?.author || cover?.copy?.author || project.workflow?.artifacts?.author
    : active ? active.video.uploadedBy?.name
    : ['publish', 'retrospective'].includes(key) ? names(progress?.metrics?.rows) : ''
  const fallbackOwners = (Array.isArray(project.ownerIds) && project.ownerIds.length ? project.ownerIds : (project.ownerId ? [project.ownerId] : [])).map(member).filter(Boolean).join('、')
  return source || fallbackOwners || '未分配'
}

export function workflowBlockers(project, stages, key, progress) {
  return (workflowSteps[key]?.deps || []).filter(dep => !['done', 'skipped'].includes(workflowStatus(project, stages, dep, progress)))
}

export function upstreamUpdates(project, key) {
  const step = workflowSteps[key]
  const steps = project?.workflow?.steps
  const target = steps?.[key]
  if (!step || !target?.confirmedAt || target.status !== 'done') return []
  const baseline = Math.max(
    Date.parse(target.confirmedAt) || 0,
    Date.parse(target.upstreamAckAt || '') || 0
  )
  if (!baseline) return []
  const upstreamKeys = [...new Set([...(step.deps || []), ...(step.sources || [])])]
  return upstreamKeys.flatMap(upKey => {
    const upEntry = steps?.[upKey]
    const changedAt = Date.parse(upEntry?.contentUpdatedAt || '') || 0
    if (changedAt > baseline) {
      return [{ key: upKey, label: workflowSteps[upKey]?.label || upKey, changedAt: upEntry.contentUpdatedAt }]
    }
    return []
  })
}

export function releaseDeliverables(project, stages, progress) {
  const fineDone = ['done', 'skipped'].includes(workflowStatus(project, stages, 'fine', progress))
  const shareStep = project?.workflow?.steps?.share
  const shareDone = Boolean(shareStep?.status === 'done' || shareStep?.text?.trim() || shareStep?.link?.trim())
  const coverStep = project?.workflow?.steps?.cover
  const manualCoverConfirmed = Boolean(coverStep?.status === 'done' && coverStep?.confirmedAt)
  const coverDone = Boolean(
    progress?.cover?.final ||
    manualCoverConfirmed ||
    project?.workflow?.artifacts?.coverFinalized
  )
  const hasSavedTitleAndPost = Boolean(
    project?.workflow?.artifacts?.post?.trim() &&
    Array.isArray(project?.workflow?.artifacts?.titles) &&
    project.workflow.artifacts.titles.some(title => typeof title === 'string' && title.trim())
  )
  const copyDone = Boolean(
    progress?.cover?.finalWithCopy ||
    hasSavedTitleAndPost ||
    (manualCoverConfirmed && coverStep?.text?.trim())
  )
  return [
    { key: 'fine', label: '已通过精剪成片', ready: fineDone },
    { key: 'cover', label: '定稿封面', ready: coverDone },
    { key: 'copy', label: '标题与发布文案', ready: copyDone },
    { key: 'share', label: '分享文档（可选）', ready: shareDone, optional: true },
  ]
}

export function isProjectFinished(project) {
  return project?.status === '已完成' || project?.status === '已发布'
}

export function isProjectClosed(project) {
  return isProjectFinished(project) || project?.status === '已取消'
}

export function nextHandoverActions(project, stages, members, progress) {
  if (!project || isProjectClosed(project)) return []
  const memberName = id => members.find(item => item.id === id)?.name
  const actions = []
  const allItems = workflowGroups.flatMap(group => group.items)

  for (const item of allItems) {
    const state = workflowStatus(project, stages, item.key, progress)
    if (['done', 'skipped', 'paused'].includes(state)) continue

    const activeVideo = item.video ? latestStageVideo(stages, item.key) : null
    const matchedStage = activeVideo?.stage || linkedStage(stages, item.key) || stages.find(s => stageTypesFor(item.key).includes(s.kind))
    if (matchedStage?.status === '已停滞' || matchedStage?.status === '已跳过') continue
    const dueDate = item.key === 'publish' ? project.end : (matchedStage?.end || matchedStage?.start || '')
    const duePeriod = item.key === 'publish' ? (project.endPeriod || 'pm') : (matchedStage?.end ? (matchedStage.endPeriod || 'pm') : (matchedStage?.startPeriod || 'am'))

    // Video review / rework actions always surface even if an upstream optional step (like aroll) wasn't marked done.
    if (item.video && activeVideo?.video?.review?.status === 'submitted') {
      const final = activeVideo.video.review.phase === 'final'
      actions.push({
        stepKey: item.key,
        kind: 'review',
        who: final ? '黄白' : '全员',
        what: final ? `终审「${item.label}」最新视频` : `查看「${item.label}」最新视频并提出意见`,
        when: dueDate ? `${dueDate} ${duePeriod === 'am' ? '上午' : '下午'}` : '待排期',
      })
      continue
    }
    if (item.video && activeVideo?.video?.review?.status === 'changes_requested') {
      const rework = activeVideo.video.review.rework
      const reworkWho = memberName(rework?.ownerId) || syncedOwner(project, stages, members, item.key, progress)
      actions.push({
        stepKey: item.key,
        kind: 'rework',
        who: reworkWho,
        what: `按退回意见修改「${item.label}」并重传`,
        when: rework?.dueDate ? `${rework.dueDate} ${rework.duePeriod === 'am' ? '上午' : '下午'}` : (dueDate ? `${dueDate} ${duePeriod === 'am' ? '上午' : '下午'}` : '尽快'),
      })
      continue
    }

    const blockers = workflowBlockers(project, stages, item.key, progress)
    if (blockers.length > 0) continue
    if (item.key === 'demo' && !['done', 'skipped'].includes(workflowStatus(project, stages, 'topic', progress))) continue
    if (item.key === 'comments' && !['done', 'skipped'].includes(workflowStatus(project, stages, 'publish', progress))) continue

    actions.push({
      stepKey: item.key,
      kind: 'work',
      who: syncedOwner(project, stages, members, item.key, progress),
      what: `交付「${item.label}」`,
      when: dueDate ? `${dueDate} ${duePeriod === 'am' ? '上午' : '下午'}` : '待排期',
    })
  }
  return actions
}
