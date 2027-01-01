import { reviewKinds } from './model.js'

export function videoVersion(stage, video, fallbackIndex = -1) {
  if (Number.isInteger(video?.version) && video.version > 0) return video.version
  if (fallbackIndex >= 0) return fallbackIndex + 1
  const idx = (stage?.videos || []).findIndex(entry => entry.id === video?.id)
  if (idx >= 0) return idx + 1
  const archIdx = (stage?.archivedVideos || []).findIndex(entry => entry.id === video?.id)
  return archIdx >= 0 ? archIdx + 1 : 1
}

export function stageDisplayLabel(stage) {
  if (!stage) return ''
  return stage.name && stage.name !== stage.kind ? `${stage.kind}（${stage.name}）` : stage.kind
}

export const reviewStatusLabels = {
  submitted: '全员审',
  approved: '已通过',
  changes_requested: '已退回',
  superseded: '已被新版替代',
}

export function reviewStatusLabel(video) {
  if (video?.review?.status === 'submitted' && video.review.phase === 'final') return '待黄白终审'
  if (!video?.review && video?.selfReviews?.length) {
    return video.selfReviews.length >= 2 ? '待提交全员审' : '自审 1/2'
  }
  return reviewStatusLabels[video?.review?.status] || '未提审'
}

export function teamReviewVideos(projects, stages) {
  const byId = new Map(projects.map(project => [project.id, project]))
  return stages.flatMap(stage => {
    const project = byId.get(stage.projectId)
    if (!project) return []
    return (stage.videos || []).map((video, index) => ({
      project,
      stage,
      video,
      version: videoVersion(stage, video, index),
    }))
  }).sort((a, b) => (b.video.createdAt || '').localeCompare(a.video.createdAt || '') || b.version - a.version)
}

// 筛选只决定候选版本，不改变播放器的选中项。
export function reviewCandidates(videos, { query, scope, projectId, videoId }) {
  const keyword = query.trim().toLowerCase()
  const matches = keyword ? videos.filter(({ project, stage, video }) =>
    [project.name, stage.kind, stage.name, video.name, video.uploadedBy?.name]
      .filter(Boolean).join(' ').toLowerCase().includes(keyword)
  ) : videos
  const submitted = matches.filter(row => row.video.review?.status === 'submitted')
  const rows = scope === 'submitted' ? submitted
    : scope === 'returned' ? matches.filter(row => row.video.review?.status === 'changes_requested')
    : scope === 'project' && projectId ? matches.filter(row => row.project.id === projectId)
    : matches
  const pending = rows.filter(row => row.video.review?.status === 'submitted')
    .sort((a, b) => (b.video.review.finalSubmittedAt || b.video.review.submittedAt || '')
      .localeCompare(a.video.review.finalSubmittedAt || a.video.review.submittedAt || ''))
  return {
    rows, pending, allCount: matches.length, submittedCount: submitted.length,
    selectedId: rows.some(row => row.video.id === videoId) ? videoId : '',
  }
}

export function reviewSelection(projects, stages, videos, target) {
  const requestedProject = target?.projectId ? projects.find(p => p.id === target.projectId) : null
  const missingProject = Boolean(target?.projectId && !requestedProject)
  const project = requestedProject || (missingProject ? null : (videos[0]?.project || projects[0]))
  const reviewStages = project
    ? stages.filter(s => s.projectId === project.id && (reviewKinds.includes(s.kind) || s.videos?.length || s.archivedVideos?.length))
    : []
  const requestedStage = target?.stageId ? reviewStages.find(s => s.id === target.stageId) : null
  const missingStage = Boolean(project && target?.stageId && !requestedStage)
  const stage = requestedStage || videos.find(row => row.project === project)?.stage || reviewStages[0]
  const versions = stage?.videos || []

  let video = target?.videoId ? versions.find(v => v.id === target.videoId) : undefined
  let archivedVideo = null
  let missingNotice = ''

  if (missingProject) {
    missingNotice = '找不到指定的项目（可能已删除或归档），请在上方选择其他在用项目。'
  } else if (missingStage) {
    missingNotice = '原审片节点已不存在，已切换到当前项目的可用审片节点。'
  }

  if (!video && target?.videoId && stage) {
    const foundArchived = (stage.archivedVideos || []).find(v => v.id === target.videoId)
    if (foundArchived) {
      archivedVideo = foundArchived
      const reasonLabel = foundArchived.reason === 'auto_cleanup_3d'
        ? '已过 3 天保留期自动清理视频与批注'
        : foundArchived.reason === 'exceeded_limit'
          ? '因超出 3 版上限已自动清理'
          : '已被删除清理'
      missingNotice = `第 ${videoVersion(stage, foundArchived)} 版「${foundArchived.name}」${reasonLabel}。`
    } else {
      video = versions.at(-1)
      missingNotice = versions.length
        ? '你刚才打开的视频版本已被移除，已定位到本节点最新在用版本，请核对版本号后再审阅。'
        : '你刚才打开的视频版本已被移除，当前节点暂无可播放视频。'
    }
  } else if (!video && !archivedVideo) {
    video = versions.at(-1)
  }

  return { project, reviewStages, stage, versions, video, archivedVideo, missingProject, missingNotice }
}

export const reviewDate = value => value && new Date(value).toLocaleString('zh-CN', {
  timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
})

export function formatCleanupCountdown(cleanupAt, now = Date.now()) {
  if (!cleanupAt) return ''
  const due = Date.parse(cleanupAt)
  if (!Number.isFinite(due)) return ''
  const diffMs = due - now
  if (diffMs <= 0) return '即将自动清理视频与批注'
  const totalHours = Math.ceil(diffMs / 3600000)
  if (totalHours < 24) return `${totalHours} 小时后自动清理视频与批注`
  const days = Math.floor(totalHours / 24)
  const hours = totalHours % 24
  return `${days} 天${hours ? ` ${hours} 小时` : ''}后自动清理视频与批注`
}

export function formatStorageBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024 * 1024) return Math.max(0, Math.round(bytes / 1024)) + ' KB'
  if (bytes < 1024 ** 3) return (bytes / (1024 ** 2)).toFixed(1) + ' MB'
  return (bytes / (1024 ** 3)).toFixed(1) + ' GB'
}

export function reviewVideoLabel({ video, project, stage, version }, currentProjectId) {
  const name = project.name + (project.id === currentProjectId ? '（当前项目）' : '')
  const status = reviewStatusLabel(video)
  const openCount = Number(video.openCommentCount)
  const noteTag = openCount > 0 ? `待改 ${openCount} 条` : (video.hasComments ? '有批注' : '')
  return [`【${status}】${video.name}`, noteTag, video.uploadedBy?.name, name, stageDisplayLabel(stage) + ' V' + version, reviewDate(video.createdAt)]
    .filter(Boolean).join(' · ')
}
