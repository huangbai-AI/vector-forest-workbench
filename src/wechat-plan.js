import { halfLabel, halfNumber, halfPeriod, isProjectClosed, periodName, platforms, release, stagePoint } from './model.js'
import { linkedStepKey, timelineLabel, workflowStatus } from './studio-model.js'
import { readSchedule } from './schedule-text.js'

export async function pullWechat(user, request) {
  if (!user?.id || user.isSuperAdmin !== true) throw new Error('仅超级管理员可读取微信商务')
  const auth = await request('wechat.authorize', {})
  if (!auth.ok || auth.actorId !== user.id) throw new Error('登录账号已变更，请刷新后重试')
  const bridge = globalThis.window?.webkit?.messageHandlers?.wechatBusiness || globalThis.window?.vfWechatBusiness
  const result = bridge
    ? await bridge.postMessage({ actorId: user.id })
    : await request('wechat.scan', { actorId: user.id })
  if (!result?.ok) throw new Error(result?.error || '无法读取本机微信，请检查桌面端配置')
  const { actorId, saved } = await request('wechat.saved', {})
  if (actorId !== user.id) throw new Error('登录账号已变更，请刷新后重试')
  return { ...result, saved }
}

// 以消息的北京时间推算相对日期和跨年节点，不用打开工作台当天的日期。
function schedule(item) {
  const day = new Date(Date.parse(item.time) + 8 * 3600000)
  const month = day.toISOString().slice(0, 7)
  const offset = n => new Date(day.getTime() + n * 86400000).toISOString().slice(0,10)
  const raw = (item.dateText || '').normalize('NFKC')
    .replace(/明早/g, '明天上午').replace(/今晚/g, '今天晚上').replace(/明晚/g, '明天晚上')
    .replace(/今天|明天|大后天|后天/g, word => offset(['今天','明天','后天','大后天'].indexOf(word)))
    .replace(/(本|这|下下?)?(?:周|星期)([一二三四五六日天])/g, (_, week, weekday) => {
      const target = '一二三四五六日'.indexOf(weekday === '天' ? '日' : weekday)
      const delta = target - (day.getUTCDay() + 6) % 7
      return offset(delta + (week === '下下' ? 14 : week === '下' || (!week && delta < 0) ? 7 : 0))
    })
    .replace(/(?<![\d月./-])(\d{1,2})[日号]/g, (_, d) => month + '-' + d.padStart(2,'0'))
    .replace(/早上|凌晨/g,'上午').replace(/傍晚/g,'下午')
    .replace(/发片/g,'发布').replace(/初版/g,'初稿')
  const dates = readSchedule(raw, month)
  const end = dates.find(x => x.kind === release)?.date
  return { dates, month: (end || dates.at(-1)?.date || month).slice(0,7) }
}

export const projectKey = name => String(name || '').normalize('NFKC').toLowerCase()
  .replace(/[\s·—_【】()（）\[\]-]/gu, '').replace(/(?:商务|合作|对接|项目|沟通|执行|视频|群)+$/u, '')

export function planWechat(item, projects, stages, edit = {}) {
  const privateOnly = ['finance','intent'].includes(item.type)
  const name = (edit.name ?? item.name ?? '').trim()
  const fields = []
  if (privateOnly) {
    fields.push(item.type === 'finance' ? '保存财务线索，不登记为已开票或已收款' : '保存高意向询单，不创建项目')
    return { name, fields, privateOnly:true, error:'' }
  }
  const timing = schedule(item)
  const month = edit.month ?? timing.month
  const key = projectKey(name)
  const matches = projects.filter(p => key && p.month === month && projectKey(p.name) === key)
  const projectId = edit.projectId ?? (matches.length === 1 ? matches[0].id : '')
  const project = projects.find(p => p.id === projectId)
  const plan = { name, month, projectId, fields, error:'', changes:[], platforms:[], version:project?.updatedAt || '' }
  const stop = error => ({ ...plan, error })
  if (projectId && !project) return stop('项目已变更，请重新读取')
  if (project && isProjectClosed(project)) return stop('项目已完结或取消，不能直接改期')
  if (!project && item.type === 'schedule') return stop('请选择要改期的项目')
  if (!project && (!key || name.length > 100)) return stop('请填写项目名称，最多 100 字')
  if (!project && !/^20\d\d-(0[1-9]|1[0-2])$/.test(month)) return stop('请选择项目月份')
  if (!project && matches.length) return stop('同月已有同名项目，请选择关联项目')
  if (!project && projects.some(p => p.month === month && key.length >= 2 && projectKey(p.name).length >= 2 &&
    (projectKey(p.name).includes(key) || key.includes(projectKey(p.name))))) {
    return stop('同月有相似项目，请关联已有项目或补全不同的项目名')
  }

  const list = project ? stages.filter(s => s.projectId === project.id) : []
  const unique = new Map()
  for (const entry of timing.dates) {
    const old = unique.get(entry.kind)
    if (old && (old.date !== entry.date || (old.period && entry.period && old.period !== entry.period))) {
      return stop(timelineLabel(entry.kind) + '有多个时间，请在甘特图手动核对')
    }
    if (!old || entry.period) unique.set(entry.kind, entry)
  }
  if (item.type === 'schedule' && !unique.size) return stop('缺少明确的节点或日期，请核实后手动排期')
  if (!project) {
    plan.platforms = [...new Set((item.platforms || []).filter(x => platforms.includes(x)))]
    plan.status = unique.has(release) ? '已排期' : '暂定'
    fields.push('新建项目 · ' + name + ' · ' + month + ' · ' + plan.status)
    if (plan.platforms.length) fields.push('分发平台 · ' + plan.platforms.join('、'))
    const first = [...unique.values()].map(x => x.date).sort()[0]
    if (first && first < unique.get(release)?.date) {
      plan.start = first
      fields.push('开始 · ' + first + ' 上午（按首个节点推算）')
    }
  } else fields.push('已有项目 · ' + project.name + ' · ' + project.month)
  for (const [kind, entry] of unique) {
    const targets = list.filter(s => s.kind === kind)
    const label = timelineLabel(kind)
    if (targets.length > 1) return stop(label + '有多个同名阶段，请手动核对')
    const stage = targets[0]
    if (project && workflowStatus(project, list, linkedStepKey(kind)) === 'skipped') {
      fields.push(label + ' · 本期已跳过，不调整')
      continue
    }
    const point = stage || kind === release ? stagePoint(stage || { kind }, project) : null
    const period = entry.period || (point == null ? 'pm' : halfPeriod(point))
    const next = halfNumber(entry.date, period)
    if (point === next) continue
    if (point != null && item.type === 'confirmed') {
      fields.push(label + ' · 保留已有排期 ' + halfLabel(point))
      continue
    }
    if (stage?.start && next < halfNumber(stage.start,stage.startPeriod || 'am')) return stop(label + '早于阶段开始时间，请手动调整')
    if (kind === release && project?.start && next < halfNumber(project.start,project.startPeriod || 'am')) return stop('发布日早于项目开始时间')
    plan.changes.push({ kind, date:entry.date, period, version:stage?.updatedAt || '' })
    fields.push(label + ' · ' + (point == null ? '' : halfLabel(point) + ' → ') + entry.date + ' ' + periodName(period))
  }
  if (project && !plan.changes.length) fields.push('排期不变，仅保存私密线索')
  return plan
}
