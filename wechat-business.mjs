import { isDeepStrictEqual } from 'node:util'
import { cloud, fail, readJson, storagePrefix, writeJsonBatch } from './storage.mjs'
import { scanWechatBusiness } from './wechat-business-reader.mjs'
import { planWechat, projectKey } from './src/wechat-plan.js'
import { release, platforms } from './src/model.js'
import { timelineLabel } from './src/studio-model.js'

const privatePath = actor => storagePrefix + 'wechat-business/' + actor.id + '.json'
const empty = () => ({ saved:[] })

export async function readSavedWechat(actor) {
  return (await readJson(privatePath(actor), empty)).data.saved
}

// 仅本机运行的工作台可直接使用自己的只读工具。远端部署由桌面客户端在本机读取。
let scanning = false
export async function scanLocalWechat(request) {
  const local = ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(request.socket?.remoteAddress)
  const host = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(request.headers.host || '')
  if (cloud || !local || !host || request.headers['x-forwarded-for'] || request.headers.forwarded) {
    fail('请用支持微信读取的新版向量森林 Mac 客户端，或在微信所在电脑打开本地工作台。', 403)
  }
  if (scanning) fail('本机正在读取微信，请稍后再试', 409)
  scanning = true
  try {
    return await scanWechatBusiness()
  } catch (error) {
    fail(error.code === 'WECHAT_READER_UNAVAILABLE' ? error.message : '微信读取失败，请检查本机只读工具', 503)
  } finally {
    scanning = false
  }
}

function cleanItem(value) {
  if (!value || !['confirmed','intent','finance','schedule'].includes(value.type) ||
      typeof value.id !== 'string' || !/^[a-zA-Z0-9:_-]{1,128}$/.test(value.id) ||
      !Number.isFinite(Date.parse(value.time))) fail('微信线索格式无效，请重新读取')
  const text = key => typeof value[key] === 'string' ? value[key].trim().slice(0,240) : ''
  if (!text('summary') || !text('source')) fail('线索缺少摘要或来源')
  return {
    id:value.id, type:value.type, source:text('source'), time:new Date(value.time).toISOString(),
    summary:text('summary'), name:text('name'), dateText:text('dateText'),
    platforms:Array.isArray(value.platforms) ? [...new Set(value.platforms.filter(x => platforms.includes(x)))] : [],
  }
}

// 使用同一个写入队列和数据库事务，预览过期、排期冲突或单条无效时不保存半批数据。
export async function saveWechat({ actor, input, loadData, blobPath, changeData }) {
  if (input.confirmed !== true || !Array.isArray(input.entries) || !input.entries.length || input.entries.length > 200) {
    fail('请勾选并确认要保存的微信线索')
  }
  const { data, etag } = await loadData(true)
  const ledger = await readJson(privatePath(actor), empty, true)
  const saved = ledger.data.saved
  const known = new Set(saved.map(x => x.id))
  const revision = data.revision
  const changes = new Map()
  const result = { created:0, updated:0, skipped:0, privateCount:0 }
  const records = []
  for (const entry of input.entries) {
    const item = cleanItem(entry?.item)
    if (known.has(item.id)) { result.skipped++; continue }
    known.add(item.id)
    const edit = entry.plan
    if (!edit || typeof edit.name !== 'string' || edit.name.length > 240) fail('请重新核对同步内容')
    const plan = planWechat(item, data.projects, data.stages, edit)
    if (plan.error || !isDeepStrictEqual(plan, edit)) fail(plan.error || '项目或排期已变化，请重新读取后核对', 409)
    const record = { ...item, name:plan.name, savedAt:new Date().toISOString() }
    records.push(record)
    if (plan.privateOnly || (plan.projectId && !plan.changes.length)) {
      result.privateCount++
      if (plan.projectId) record.projectId = plan.projectId
      continue
    }
    const key = plan.projectId || plan.month + ':' + projectKey(plan.name)
    if (!changes.has(key)) changes.set(key, { plan, dates:new Map(), records:[] })
    const group = changes.get(key)
    group.records.push(record)
    for (const node of plan.changes) {
      const earlier = group.dates.get(node.kind)
      if (earlier && !isDeepStrictEqual(earlier, node)) {
        fail('同一项目的' + timelineLabel(node.kind) + '时间不一致，请只勾选最新一条。', 409)
      }
      group.dates.set(node.kind, node)
    }
  }

  const impacts = []
  function patch(action, id, fields) {
    const body = { action, id, revision:data.revision, input:{
      ...fields, checkScheduleImpact:true, confirmScheduleImpact:input.confirmScheduleImpact === true,
    } }
    try { changeData(data, body, actor) }
    catch (error) {
      if (!error.scheduleImpact) throw error
      impacts.push(error.scheduleImpact)
      body.input.confirmScheduleImpact = true
      changeData(data, body, actor)
    }
  }
  for (const { plan, dates, records:group } of changes.values()) {
    let projectId = plan.projectId
    if (!projectId) {
      const end = dates.get(release)
      patch('project.save', null, {
        name:plan.name, month:plan.month, category:'其他', ownerIds:[], platforms:plan.platforms,
        start:plan.start || '', end:end?.date || '', endPeriod:end?.period, status:end ? '已排期' : '暂定',
      })
      projectId = data.projects.at(-1).id
      result.created++
    } else result.updated++
    for (const record of group) record.projectId = projectId
    // 发布节点使用项目结束时间。先处理发布，其他阶段按新边界检查。
    for (const node of [...dates.values()].sort((a,b) => Number(b.kind === release) - Number(a.kind === release))) {
      if (!plan.projectId && node.kind === release) continue
      const stage = data.stages.find(s => s.projectId === projectId && s.kind === node.kind)
      patch('stage.save', stage?.id, {
        projectId, kind:node.kind, name:node.kind, status:'未开始', ...stage,
        end:node.date, endPeriod:node.period, milestone:true,
      })
    }
  }
  if (impacts.length) {
    const scheduleImpact = {}
    for (const key of ['ownerConflicts','outOfRangeStages','affectedStages']) {
      scheduleImpact[key] = [...new Map(impacts.flatMap(x => x[key]).map(v => [JSON.stringify(v),v])).values()]
    }
    throw Object.assign(new Error('排期有冲突或影响已有节点，请核对后再保存'), {
      status:409, code:'SCHEDULE_IMPACT_CONFIRM_REQUIRED', scheduleImpact,
    })
  }

  if (records.length) {
    saved.unshift(...records)
    const writes = [{ path:privatePath(actor), data:{ saved }, etag:ledger.etag }]
    if (data.revision !== revision) writes.unshift({ path:blobPath, data, etag })
    await writeJsonBatch(writes)
  }
  return { ...result, saved }
}
