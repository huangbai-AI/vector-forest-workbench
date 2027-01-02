import { createHash } from 'node:crypto'
import { fail } from './storage.mjs'
import { readProjectDocument } from './content-sources.mjs'
import { coverDocumentUrl } from './src/cover-draft.js'
import { halfDate, nodeTime, shiftClock, halfPeriod, isProjectClosed, release, stagePoint, projectStates } from './src/model.js'
import { isTimelineNode, milestoneKinds, timelineKinds, timelineLabel, workflowStatus, linkedStepKey } from './src/studio-model.js'
import { projectTitleIcon, syncProjectTitle } from './studio-feishu-title.mjs'

// 先匹配所有协作阶段，再取四个默认节点，避免“选题 1.1，大纲 1.2”把选题日期记到大纲上。
const names = Object.fromEntries(milestoneKinds.flatMap(kind => [[kind.normalize('NFKC'), kind], [timelineLabel(kind), kind]]))
Object.assign(names, { 发稿: release, 上线: release, 发布与分享: release })
const day = String.raw`(?<![\d.])(?:(?:20\d{2})[年./-])?\d{1,2}[月./-]\d{1,2}(?![\d.])(?:日|号)?(?:\s*(?:上午|下午|晚上|中午))?(?:\s*(?:[01]?\d|2[0-3]):[0-5]\d)?`
const stageNames = [...Object.keys(names), '拍摄', '录制', '剪辑', '粗剪', '精剪', '封面', '修改']
const kind = '(?:' + stageNames.sort((a, b) => b.length - a.length).join('|') + ')'
const sep = '[ \\t:：|，,]*(?:计划|提交|完成|交付|时间|日期|截止|前|交|出|审|定稿|确认)*[ \\t:：|]*'
const pairs = new RegExp('(' + day + ')' + sep + '(' + kind + ')|(' + kind + ')' + sep + '(' + day + ')', 'gu')

// 没有年份时，以项目归属月为中心推断跨年，例如一月项目的十二月大纲。
export function readSchedule(text, month) {
  const [year, m] = month.split('-').map(Number)
  const result = []
  for (const row of String(text || '').normalize('NFKC').split(/[\n；;]/)) {
    if (/取消|作废|待定|仅举例|示例|暂不/.test(row)) continue
    for (const match of row.matchAll(pairs)) {
      const kind = names[match[2] || match[3]]
      if (!timelineKinds.includes(kind)) continue
      const raw = match[1] || match[4]
      const clock = raw.match(/(\d{1,2}):(\d{2})$/)
      const numbers = raw.slice(0, clock?.index).match(/\d+/g).map(Number)
      const d = numbers.pop(), mo = numbers.pop()
      const y = numbers.pop() || year + (mo - m > 6 ? -1 : m - mo > 6 ? 1 : 0)
      const date = [y, mo, d].map(n => String(n).padStart(2, '0')).join('-')
      if (!Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0,10) !== date) continue
      const period = raw.includes('上午') ? 'am' : /下午|晚上|中午/.test(raw) ? 'pm' : ''
      let time = clock && clock[0].padStart(5, '0')
      if (time && period) time = shiftClock(time, period)
      result.push({ kind, date, period: time ? (time < '12:00' ? 'am' : 'pm') : period, ...(time && { endTime:time }) })
    }
  }
  return result
}

const token = url => coverDocumentUrl(url).split('/').at(-1)
export function internalDocument(project, deal) {
  const link = coverDocumentUrl(project.link)
  if (!link || link.includes('/docs/') || /(^|\.)doubao\.com$/.test(new URL(link).hostname)) return ''
  const brief = project.workflow?.steps?.brief
  if ([deal?.briefLink, project.briefLink, brief?.link, ...(brief?.links || [])].some(url => token(url) === token(link))) return ''
  return link
}

export function syncVersion(project, stages, deal) {
  return createHash('sha256').update(JSON.stringify([project, stages, deal])).digest('hex')
}

function canSyncNode(project, stages, kind, matches) {
  if (matches.length > 1) return false
  const stage = matches[0]
  if (stage && (!isTimelineNode(stage) || stage.status === '已跳过')) return false
  return workflowStatus(project, stages, linkedStepKey(kind)) !== 'skipped'
}

export async function cooperationPreview(project, stages, deal, read = readProjectDocument) {
  const steps = project.workflow?.steps || {}
  const link = internalDocument(project, deal)
  const warnings = []
  const sources = [
    ['项目备注', project.note], ['商单', [deal?.brief,deal?.proposal,deal?.feedback].filter(Boolean).join('\n')],
    ['品牌需求', steps.brief?.text],
  ]
  let title = ''
  if (link) {
    try {
      const doc = await read(link, 36000)
      title = doc.title
      sources.push(['飞书', [doc.title, doc.text].join('\n')])
      if (doc.warning) warnings.push(doc.warning)
    } catch (error) { warnings.push('飞书读取失败，' + error.message) }
  } else if (project.link) warnings.push('仅支持内部飞书云文档，客户需求链接不能回写。')
  const dates = sources.flatMap(([source, text]) => readSchedule(text, project.month).map(x => ({ ...x, source })))
  const changes = []
  for (const kind of timelineKinds) {
    const targets = stages.filter(st => st.kind === kind)
    if (!canSyncNode(project, stages, kind, targets)) continue
    const target = targets[0]
    const current = target || kind === release ? stagePoint(target || { kind }, project) : null
    const entries = dates.filter(item => item.kind === kind)
    if (!entries.length) continue
    if (new Set(entries.map(item => item.date)).size > 1 || new Set(entries.map(item => item.period).filter(Boolean)).size > 1 ||
        new Set(entries.map(item => item.endTime).filter(Boolean)).size > 1) {
      warnings.push(timelineLabel(kind) + '有多个日期或时段，已跳过，请核对原文。')
      continue
    }
    const entry = entries.find(item => item.endTime) || entries.find(item => item.period) || entries[0]
    const period = entry.period || (current === null ? 'pm' : halfPeriod(current))
    const oldTime = (kind === release ? project : target)?.endTime
    const endTime = entry.endTime || shiftClock(oldTime, period)
    if (current !== null && entry.date === halfDate(current) && period === halfPeriod(current) && endTime === (oldTime || '')) continue
    changes.push({ kind, date: entry.date, period, source: entry.source, label: timelineLabel(kind),
      ...(endTime && { endTime }), before: current === null ? '' : nodeTime(target || { kind }, project), selected: current === null && !isProjectClosed(project) })
  }
  // 没有开始日时给出可取消的建议，让已知节点落在总排期条内。
  const first = changes.filter(item => item.kind !== release && item.selected).sort((a,b) => a.date.localeCompare(b.date))[0]
  const end = changes.find(item => item.kind === release && item.selected)?.date || project.end
  if (!project.start && first && first.date <= end) {
    changes.unshift({ kind:'start', label:'开始', date:first.date, period:'am', source:'最早节点推算', selected:true })
  }
  const published = workflowStatus(project, stages, 'publish') === 'done' ||
    Object.values(project.workflow?.workSnapshots || {}).some(item => item?.published)
  const started = ['outline','script','fine','aroll'].some(key => ['draft','done','review','changes'].includes(workflowStatus(project, stages, key)))
  const explicit = sources.flatMap(([source, text]) => [...String(text || '').matchAll(/(?:项目|合作|排期)状态\s*[:：]\s*(已发布|已完成|进行中|已排期|暂定|已取消)/g)]
    .map(match => ({ status:match[1], source })))
  const statuses = new Set(explicit.map(item => item.status))
  if (statuses.size > 1) warnings.push('多处合作状态不一致，请核对。')
  let status
  if (published && project.status !== '已取消') status = { status: '已发布', source: '发布记录' }
  else if (deal?.status === '已交付' && !isProjectClosed(project)) status = { status: '已完成', source: '商单已交付' }
  else if (deal?.status === '已终止') status = { status: '已取消', source: '商单已终止' }
  else if (statuses.size === 1) status = explicit[0]
  else if (!statuses.size && !isProjectClosed(project) && project.status !== '进行中') {
    if (started) status = { status: '进行中', source: '协作进度' }
    else if (project.end || changes.some(item => item.kind === release)) status = { status:'已排期', source:'发布排期' }
  }
  if (status && status.status !== project.status) {
    changes.unshift({ ...status, before: project.status, label:'状态', kind:'status',
      selected: !isProjectClosed(project) && status.status !== '已取消' && (!explicit.includes(status) || projectStates.indexOf(status.status) > projectStates.indexOf(project.status)) })
  }
  return { id: project.id, name: project.name, status: project.status, link, title, changes, warnings,
    auto: Boolean(link && project.syncTitleLink === link), version: syncVersion(project, stages, deal), icons:
      Object.fromEntries(projectStates.map(status => [status, projectTitleIcon({ ...project, status }, stages)])) }
}

export function applyCooperation(data, input, deal, actor, changeData) {
  const project = data.projects.find(p => p.id === input.projectId)
  if (!project) fail('项目不存在',404)
  const stages = data.stages.filter(s => s.projectId === project.id)
  if (syncVersion(project, stages, deal) !== input.version) fail('项目或商单已更新，请重新读取后再同步',409)
  const link = internalDocument(project, deal)
  if (input.auto && !link) fail('请先绑定内部飞书文档')
  const impacts = []
  function patch(action, id, fields, checkScheduleImpact = true) {
    const body = { action, id, revision:data.revision, input: {
      ...fields, checkScheduleImpact, confirmScheduleImpact: input.confirmScheduleImpact === true,
    } }
    try {
      changeData(data, body, actor)
    } catch (error) {
      if (!error.scheduleImpact) throw error
      // 只在未落库的副本上继续校验，以便一次展示所有节点冲突。
      impacts.push(error.scheduleImpact)
      body.input.confirmScheduleImpact = true
      changeData(data, body, actor)
    }
  }
  const changes = input.changes
  if (!Array.isArray(changes) || changes.length > timelineKinds.length + 2) fail('请重新读取合作排期')
  const status = changes.find(c => c.kind === 'status')?.status
  const start = changes.find(c => c.kind === 'start')
  const publishing = changes.find(c => c.kind === release)
  if (status || start) patch('project.save', project.id, {
    ...project, status:status || project.status,
    ...(start && { start:start.date, startPeriod:start.period }),
    ...(start && publishing && { end:publishing.date, endPeriod:publishing.period, endTime:publishing.endTime }),
  }, Boolean(start))
  // 先更新发布日，使后续阶段的越界检查依据新范围。
  for (const kind of [release, ...timelineKinds.filter(k => k !== release)]) {
    const item = changes.find(c => c.kind === kind)
    if (!item) continue
    const matching = stages.filter(s => s.kind === kind)
    if (!item.date || !canSyncNode(project, stages, kind, matching)) fail('节点已变更，请重新核对')
    const stage = matching[0]
    patch('stage.save',stage?.id,{ projectId:project.id, kind, name:kind, status:'未开始', ...stage,
      end:item.date, endPeriod:item.period, endTime:item.endTime, milestone:true })
  }
  if (impacts.length) {
    const scheduleImpact = {}
    for (const key of ['ownerConflicts', 'outOfRangeStages', 'affectedStages']) {
      scheduleImpact[key] = [...new Map(impacts.flatMap(x => x[key]).map(v => [JSON.stringify(v), v])).values()]
    }
    throw Object.assign(new Error('排期有冲突或影响已有阶段，请核对'), {
      status:409, code:'SCHEDULE_IMPACT_CONFIRM_REQUIRED', scheduleImpact,
    })
  }
  const next = input.auto ? link : ''
  if ((project.syncTitleLink || '') !== next) {
    project.syncTitleLink = next
    project.updatedAt = new Date().toISOString()
    data.revision++
  }
  return project
}

// 同一项目按顺序回写。排队期间已解绑、换文档或再次改状态的旧请求直接略过。
const pending = new Map()
export function updateBoundTitle(project, loadData, findDeal, write = syncProjectTitle) {
  if (!project?.syncTitleLink) return Promise.resolve()
  const id = project.id
  const op = (pending.get(id) || Promise.resolve()).then(async () => {
    const { data } = await loadData()
    const current = data.projects.find(item => item.id === id)
    if (current?.syncTitleLink !== project.syncTitleLink || current.status !== project.status) return
    const deal = current.dealId ? await findDeal(current.dealId) : null
    if (internalDocument(current, deal) !== current.syncTitleLink) return '请检查内部飞书文档绑定'
    try { await write({ ...current, dealBriefLink: deal?.briefLink }, data.stages) } catch (error) { return error.message || '飞书标题未同步' }
  }).catch(() => '飞书标题未同步，请重试').finally(() => { if (pending.get(id) === op) pending.delete(id) })
  pending.set(id, op)
  return op
}
