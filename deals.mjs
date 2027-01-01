import { randomUUID } from 'node:crypto'
import { cloud, fail, readJson, storagePrefix, writeJson } from './storage.mjs'
import { dealStates } from './src/model.js'

const path = storagePrefix + 'deals.json'
const empty = () => ({ revision: 0, items: [] })
let writes = Promise.resolve()

const clean = (value, max = 500) => typeof value === 'string' ? value.trim().slice(0, max) : ''

function checkedUrl(value) {
  const link = clean(value, 3000)
  if (!link) return ''
  try {
    if (['http:', 'https:'].includes(new URL(link).protocol)) return link
  } catch {}
  fail('请填写以 https:// 或 http:// 开头的客户资料链接')
}

function validOptionalDate(value) {
  const text = clean(value, 20)
  if (!text) return ''
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) fail('请填写有效的交付日期')
  const parsed = new Date(text + 'T00:00:00Z')
  if (!Number.isFinite(+parsed) || parsed.toISOString().slice(0, 10) !== text) fail('请填写有效的交付日期')
  return text
}

function runWrite(operation) {
  const update = async () => {
    const { data, etag } = await readJson(path, empty, true)
    data.items ??= []
    const result = await operation(data)
    data.revision = (data.revision || 0) + 1
    await writeJson(path, data, etag)
    return { revision: data.revision, items: data.items, ...result }
  }
  if (cloud) return update()
  const next = writes.then(update)
  writes = next.catch(() => {})
  return next
}

export async function readDeals() {
  const { data } = await readJson(path, empty)
  return { revision: data.revision || 0, items: (data.items || []).filter(item => !item.deletedAt) }
}

export async function findDealById(dealId) {
  const { data } = await readJson(path, empty)
  return (data.items || []).find(item => item.id === dealId && !item.deletedAt) || null
}

export function saveDeal(input = {}, actor, members = []) {
  const id = clean(input.id, 80)
  const client = clean(input.client, 120)
  if (!client) fail('请填写客户或品牌名称')
  const title = clean(input.title, 180) || client + '合作项目'
  const contact = clean(input.contact, 80)
  const brief = clean(input.brief, 8000)
  const briefLink = checkedUrl(input.briefLink)
  const deliveryDate = validOptionalDate(input.deliveryDate)
  const deliveryPeriod = input.deliveryPeriod === 'am' ? 'am' : 'pm'
  const proposal = clean(input.proposal, 8000)
  const feedback = clean(input.feedback, 4000)
  const status = dealStates.includes(input.status) ? input.status : dealStates[0]
  const hasOwnerInput = Object.hasOwn(input, 'ownerId')
  const ownerId = clean(input.ownerId, 80)
  const targetMember = ownerId && members.length ? members.find(member => member.id === ownerId) : null
  if (ownerId && members.length && !targetMember) {
    fail('请从团队成员中选择商单负责人')
  }
  const topicIds = Array.isArray(input.topicIds)
    ? [...new Set(input.topicIds.map(v => clean(v, 80)).filter(Boolean))].slice(0, 20)
    : undefined
  const projectId = input.projectId !== undefined ? clean(input.projectId, 80) : undefined

  return runWrite(async data => {
    const now = new Date().toISOString()
    if (id) {
      const existing = data.items.find(item => item.id === id && !item.deletedAt)
      if (!existing) fail('找不到这条商单记录', 404)
      if (input.baseUpdatedAt !== undefined && (existing.updatedAt || '') !== (input.baseUpdatedAt || '')) {
        fail('这条商单刚才已被同事修改，请关闭弹窗刷新核对后再保存', 409)
      }
      if (targetMember?.disabled && existing.ownerId !== ownerId) {
        fail('该成员已停用，请选择其他在职成员')
      }
      // Never accidentally wipe a linked projectId from an edit form unless explicitly unlinking.
      const nextProjectId = input.unlinkProject === true
        ? ''
        : (projectId ? projectId : (existing.projectId || ''))
      Object.assign(existing, {
        client,
        title,
        contact,
        brief,
        briefLink,
        deliveryDate,
        deliveryPeriod,
        proposal,
        feedback,
        status,
        ownerId,
        projectId: nextProjectId,
        ...(topicIds !== undefined ? { topicIds } : {}),
        updatedAt: now,
        updatedBy: { id: actor.id, name: actor.name },
      })
      return { savedId: existing.id, deal: existing, items: data.items.filter(item => !item.deletedAt) }
    }
    if (targetMember?.disabled) {
      fail('该成员已停用，请选择其他在职成员')
    }
    const created = {
      id: randomUUID(),
      client,
      title,
      contact,
      brief,
      briefLink,
      deliveryDate,
      deliveryPeriod,
      proposal,
      feedback,
      status,
      ownerId: hasOwnerInput ? ownerId : (actor?.id || ''),
      topicIds: topicIds || [],
      projectId: projectId || '',
      createdAt: now,
      updatedAt: now,
      createdBy: { id: actor.id, name: actor.name },
    }
    data.items.unshift(created)
    return { savedId: created.id, deal: created, items: data.items.filter(item => !item.deletedAt) }
  })
}

export function linkDealToProject(dealId, projectId, actor, completed = false) {
  const id = clean(dealId, 80)
  if (!id) fail('缺少商单编号')
  return runWrite(async data => {
    const existing = data.items.find(item => item.id === id && !item.deletedAt)
    if (!existing) fail('找不到这条商单记录', 404)
    const clashing = projectId && data.items.find(item => !item.deletedAt && item.id !== id && item.projectId === projectId)
    if (clashing) fail(`该项目已关联商单「${clashing.client}」，商单与项目为一对一绑定`, 409)
    existing.projectId = projectId
    if (completed && existing.status !== '已终止') {
      existing.status = '已交付'
    } else if (['待提案', '已发提案', '客户反馈中'].includes(existing.status)) {
      existing.status = '已定题'
    }
    existing.updatedAt = new Date().toISOString()
    if (actor) existing.updatedBy = { id: actor.id, name: actor.name }
    return { deal: existing, items: data.items.filter(item => !item.deletedAt) }
  })
}

export function syncDealFromProject(dealId, patch = {}, actor = null) {
  const id = clean(dealId, 80)
  if (!id) return Promise.resolve(null)
  return runWrite(async data => {
    const existing = data.items.find(item => item.id === id && !item.deletedAt)
    if (!existing) return { deal: null, items: data.items.filter(item => !item.deletedAt) }
    let changed = false
    if (patch.completed && existing.status !== '已终止' && existing.status !== '已交付') {
      existing.status = '已交付'
      changed = true
    }
    if (patch.deliveryDate !== undefined) {
      const nextDate = validOptionalDate(patch.deliveryDate)
      const nextPeriod = patch.deliveryPeriod === 'am' ? 'am' : 'pm'
      if (existing.deliveryDate !== nextDate || existing.deliveryPeriod !== nextPeriod) {
        existing.deliveryDate = nextDate
        existing.deliveryPeriod = nextPeriod
        changed = true
      }
    }
    if (changed) {
      existing.updatedAt = new Date().toISOString()
      if (actor) existing.updatedBy = { id: actor.id, name: actor.name }
    }
    return { deal: existing, items: data.items.filter(item => !item.deletedAt) }
  })
}

export function unlinkProjectFromDeals(projectId, actor = null) {
  const pid = clean(projectId, 80)
  if (!pid) return Promise.resolve(null)
  return runWrite(async data => {
    const now = new Date().toISOString()
    for (const item of data.items) {
      if (item.deletedAt || item.projectId !== pid) continue
      item.projectId = ''
      if (item.status === '已定题') item.status = '客户反馈中'
      item.updatedAt = now
      if (actor) item.updatedBy = { id: actor.id, name: actor.name }
    }
    return { items: data.items.filter(item => !item.deletedAt) }
  })
}

export function deleteDeal(input = {}, actor) {
  const id = clean(input.id, 80)
  if (!id) fail('缺少商单编号')
  return runWrite(async data => {
    const existing = data.items.find(item => item.id === id && !item.deletedAt)
    if (!existing) fail('找不到这条商单记录', 404)
    const linkedProjectId = existing.projectId || ''
    existing.projectId = ''
    existing.deletedAt = new Date().toISOString()
    existing.deletedBy = { id: actor.id, name: actor.name }
    return { deletedId: id, linkedProjectId, items: data.items.filter(item => !item.deletedAt) }
  })
}
