import { roughKind, fineKinds } from './studio-model.js'

export const categories = ['AIGC 类', '设计类', 'Coding 类', '办公类', '其他']
export const projectStates = ['未排期', '暂定', '已排期', '已完成', '已取消']
export const stageStates = ['未开始', '进行中', '已完成', '已停滞']
export const platforms = ['抖音', '小红书', 'B 站', '视频号', '全平台', '其他']
export const kinds = ['选题', '大纲审核', '脚本审核', roughKind, ...fineKinds, '发布／发稿']
export const release = kinds.at(-1)
export const colors = categories.map((_, index) => 'var(--chart-' + (index + 1) + ')')
export const stageColors = [...colors, 'var(--primary)']
export const msPerDay = 86400000
export const dayNumber = date => Date.parse(date + 'T00:00:00Z') / msPerDay
export const dayFromNumber = number => new Date(number * msPerDay).toISOString().slice(0, 10)
export const addDays = (date, days) => dayFromNumber(dayNumber(date) + days)
export const monthLabel = month => {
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
export const stageEnd = (stage, project) => stage.kind === release ? project.end : stage.end || stage.start
export const stageStart = (stage, project) => stage.kind === release ? project.end : stage.start || stage.end
export const todayDate = () => new Intl.DateTimeFormat('sv-SE', {timeZone:'Asia/Shanghai', year:'numeric', month:'2-digit', day:'2-digit'}).format(new Date())

export const periodName = period => period === 'am' ? '上午' : '下午'
export const halfNumber = (date, period) => date ? dayNumber(date)*2 + (period === 'pm' ? 1 : 0) : null
export const halfDate = slot => dayFromNumber(Math.floor(slot/2))
export const halfPeriod = slot => slot % 2 === 0 ? 'am' : 'pm'
export const halfLabel = (slot, short = false) => (short ? shortDate(halfDate(slot)) : halfDate(slot)) + ' ' + periodName(halfPeriod(slot))
export const projectFirst = project => project.start ? halfNumber(project.start, project.startPeriod || 'am') : projectLast(project)
export const projectLast = project => project.end ? halfNumber(project.end, project.endPeriod || 'pm') : halfNumber(project.start, project.startPeriod || 'am')
export const stagePoint = (stage, project) => stage.kind === release ? halfNumber(project.end,project.endPeriod || 'pm') : stage.end ? halfNumber(stage.end,stage.endPeriod || 'pm') : halfNumber(stage.start,stage.startPeriod || 'am')
export const stagePeriod = (stage, project, atStart) => {
  if (stage.kind === release) return project.endPeriod
  if (atStart) return stage.start ? stage.startPeriod : stage.endPeriod
  return stage.end ? stage.endPeriod : stage.startPeriod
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
export const videoLimit = 1024 ** 3
export const videoReviewLink = (stageId, videoId) => '#review/' + stageId + '/' + videoId
