import { fail } from './storage.mjs'
import { workflowSteps } from './src/studio-model.js'

export function productionStep(key) {
  if (typeof key !== 'string' || !Object.hasOwn(workflowSteps, key)) fail('请选择有效的项目节点')
  return workflowSteps[key]
}

const privateValue = /vfd_|\.vf-dispatch-auth|(?:claimToken|x-vf-dispatch-token|dispatchToken)\s*[:=]/i
const urlPattern = /(https?:\/\/[^\s<>"'，。；、（）【】]+)/gi

export function productionLink(raw) {
  if (typeof raw !== 'string') return ''
  const link = raw.trim()
  if (link.length > 2048 || !/^https?:\/\//i.test(link) || /[\s\\]/.test(link)) return ''
  try {
    const url = new URL(link)
    const decoded = decodeURIComponent(link)
    if (url.username || url.password || privateValue.test(decoded)) return ''
    if (/file:\/\/|[=?#]\/(?:Users|Volumes|home|private|var|tmp)\//i.test(decoded)) return ''
    if (/^(?:localhost|127\..*|0\.0\.0\.0|\[::1\])$/i.test(url.hostname)) return ''
    return link
  } catch {
    return ''
  }
}

// 保留可分享的网址，避免本机目录、任务凭证跟着完成摘要进入团队项目。
export function productionText(value, limit) {
  if (typeof value !== 'string') return ''
  return value.split(urlPattern).map((part, index) => {
    if (index % 2) return productionLink(part) || '[链接已隐藏]'
    return part.replace(/(?:file:\/\/|[a-z]:[\\/]|\\\\|~\/|\/(?:Users|Volumes|private|home|root|var|tmp|mnt|opt|etc|Applications|Library)\/|(?<![\p{L}\d_/])\/(?=\S))[^\n，。；、）】"'<>]*/giu, '[本机文件]')
  }).join('')
    .replace(/vfd_[\w.-]*|\.vf-dispatch-auth(?:\.json)?|(?:Bearer|Basic)\s+[\w.~+/=-]+/gi, '[凭证已隐藏]')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .trim().slice(0, limit)
}

export function dispatchReturn(dispatch) {
  const summary = dispatch.resultSummary || '本地智能体执行完成'
  const files = Array.isArray(dispatch.outputFiles) ? dispatch.outputFiles : []
  const candidates = [...files, ...(summary.match(urlPattern) || []).map(url => url.replace(/[.);\]]+$/, ''))]
  return {
    id: dispatch.id, stepKey: dispatch.stepKey, title: dispatch.title, summary,
    link: candidates.map(productionLink).find(Boolean) || '',
    actorName: dispatch.createdByName, at: dispatch.finishedAt,
  }
}

export function appendProductionReturn(project, entry) {
  productionStep(entry.stepKey)
  if (!entry.id || privateValue.test(entry.id)) fail('请填写有效的成果编号')
  const delivery = {
    id: entry.id, stepKey: entry.stepKey,
    title: productionText(entry.title, 120),
    summary: productionText(entry.summary, 8000),
    link: productionLink(entry.link),
    actorName: productionText(entry.actorName, 48),
    at: entry.at || new Date().toISOString(),
  }
  if (!delivery.title || !delivery.summary) fail('请填写成果标题和摘要')
  if (entry.link && !delivery.link) fail('请填写可以分享的网页链接')
  const workflow = project.workflow ??= { steps: {} }
  workflow.steps ??= {}
  const returns = workflow.returns ??= []
  const previous = returns.find(item => item.id === delivery.id)
  if (previous) {
    if (['stepKey', 'title', 'summary', 'link'].some(key => previous[key] !== delivery[key])) {
      fail('这个成果编号已用于其他内容，请为新成果使用新的编号', 409)
    }
    return previous
  }
  returns.unshift(delivery)
  return delivery
}
