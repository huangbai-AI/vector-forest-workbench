import { release, stageEnd, stagePeriod, stageStart, timelineRows } from './model.js'
import { timelineKinds, timelineLabel } from './studio-model.js'

export const agentScheduleRule = '生成或同步排期时只安排' + timelineKinds.map(timelineLabel).join('、') + '，忽略已隐藏或已跳过的节点。其他节点只有用户点名时才修改。'

// 审片页需要查看各版视频。其他页面只给助手当前甘特图上的节点，避免把协作步骤当作待排期事项。
export function agentProjectStages(stages, project, context) {
  if (context?.page === 'review') return stages.filter(stage => stage.projectId === project.id)
  return timelineRows([project], stages).get(project.id).nodes.map(({ stage, status }) => ({ ...stage, status }))
}

export function agentStageInfo(stage, project) {
  const endTime = (stage.kind === release ? project : stage).endTime
  return {
    id: stage.id, kind: stage.kind, status: stage.status,
    ...(stage.name && stage.name !== stage.kind && { name: stage.name }),
    start: stageStart(stage, project) || '',
    end: stageEnd(stage, project) || '',
    startPeriod: stagePeriod(stage, project, true),
    endPeriod: stagePeriod(stage, project, false),
    ...(endTime && { endTime }),
  }
}
