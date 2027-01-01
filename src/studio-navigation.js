import { linkedStepKey, mergedSteps, workflowSteps } from './studio-model.js'

// 旧进度页的 /production/:step 和工作区的 /:step 指向同一个任务。
// brief、share 本身可以编辑，先匹配正式任务再处理已合并的旧键。
export function studioStepKey(step, legacyStep) {
  const key = step === 'production' ? legacyStep : step
  if (Object.hasOwn(workflowSteps, key)) return key
  return Object.hasOwn(mergedSteps, key) ? mergedSteps[key] : undefined
}

export function studioRoute(projectId, step) {
  if (!projectId) return 'studio'
  const key = studioStepKey(step)
  return 'studio/' + projectId + (key ? '/' + key : '')
}

export function notificationStudioRoute({ projectId, studioStep, productionStep, stageKind }) {
  return studioRoute(projectId, studioStepKey(studioStep, productionStep) || linkedStepKey(stageKind))
}

// 显式项目不存在时不能打开其他项目，只有未指定项目时才允许回退。
export function studioProjectForRoute(projects, routeId, previousId, monthProjects) {
  const project = projects.find(item => item.id === (routeId || previousId))
  return routeId ? project : project || monthProjects[0] || projects[0]
}

// #studio can show the default project before its first step is selected.
export function isStudioStepChange(previous, next) {
  const [from, project, step] = previous.split('/')
  const [to, nextProject, nextStep] = next.split('/')
  return from === 'studio' && to === 'studio' && Boolean(step || nextStep)
    && (!project || !nextProject || project === nextProject)
}
