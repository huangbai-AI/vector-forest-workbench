import { createReadStream } from 'node:fs'
import { mkdir, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { directory, fail, readJson, storagePrefix, writeJson } from './storage.mjs'

const opsFile = storagePrefix + 'team-ops.json'
const emptyOps = () => ({ expenses: [], attendance: [] })
const fileDir = () => join(directory, 'ops-files')
let opsWrites = Promise.resolve()

const allowedMime = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
}
const extToMime = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', pdf: 'application/pdf' }
const maxAttachmentBytes = 10 * 1024 * 1024
const clean = (value, limit = 200) => typeof value === 'string' ? value.trim().slice(0, limit) : ''

function queueWrite(fn) {
  const op = opsWrites.then(fn)
  opsWrites = op.catch(() => {})
  return op
}

function decodeAttachment(dataUrl) {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) return null
  const comma = dataUrl.indexOf(',')
  if (comma < 0) return null
  const header = dataUrl.slice(5, comma)
  const match = /^([a-zA-Z0-9/+.-]+);base64$/i.exec(header)
  if (!match) fail('附件格式不支持，请上传 JPG、PNG、WebP 或 PDF 文件')
  const mime = match[1].toLowerCase()
  const ext = allowedMime[mime]
  if (!ext) fail('附件仅支持 JPG、PNG、WebP 或 PDF 格式')
  const bytes = Buffer.from(dataUrl.slice(comma + 1), 'base64')
  if (!bytes.length || bytes.length > maxAttachmentBytes) fail('附件大小不能超过 10 MB')
  return { bytes, mime, ext }
}

async function saveAttachment(dataUrl, rawName) {
  const decoded = decodeAttachment(dataUrl)
  if (!decoded) return null
  const id = `${randomUUID()}.${decoded.ext}`
  await mkdir(fileDir(), { recursive: true, mode: 0o700 })
  await writeFile(join(fileDir(), id), decoded.bytes, { mode: 0o600 })
  return {
    id,
    name: clean(rawName, 140) || `attachment.${decoded.ext}`,
    mime: decoded.mime,
    size: decoded.bytes.length,
    url: `/api/workbench?opsFile=${id}`,
  }
}

export async function readTeamOps() {
  const { data } = await readJson(opsFile, emptyOps)
  return {
    expenses: Array.isArray(data.expenses) ? data.expenses : [],
    attendance: Array.isArray(data.attendance) ? data.attendance : [],
  }
}

export async function addExpense(input, actor) {
  const mode = input?.mode === 'no-invoice' ? 'no-invoice' : 'invoice'
  const item = clean(input?.item, 120)
  const purpose = clean(input?.purpose, 1000)
  const date = /^\d{4}-\d{2}-\d{2}$/.test(clean(input?.date, 20)) ? clean(input.date, 20) : new Date().toISOString().slice(0, 10)
  const rawAmount = input?.amount === '' || input?.amount == null ? null : Number(input.amount)
  const amount = rawAmount != null && Number.isFinite(rawAmount) && rawAmount >= 0 && rawAmount <= 10000000
    ? Math.round(rawAmount * 100) / 100
    : null
  if (!item) fail('请填写报销物品名称')
  if (!purpose) fail('请填写用途说明')
  if (!input?.fileDataUrl) fail(mode === 'invoice' ? '请上传发票文件（图片或 PDF）' : '请上传交易截图')
  const attachment = await saveAttachment(input.fileDataUrl, input.fileName)
  const record = {
    id: randomUUID(),
    mode,
    item,
    purpose,
    amount,
    date,
    attachment,
    status: '待报销',
    submitter: { id: actor.id, name: actor.name, username: actor.username },
    createdAt: new Date().toISOString(),
  }
  return queueWrite(async () => {
    const { data, etag } = await readJson(opsFile, emptyOps, true)
    data.expenses = [record, ...(Array.isArray(data.expenses) ? data.expenses : [])]
    data.attendance = Array.isArray(data.attendance) ? data.attendance : []
    await writeJson(opsFile, data, etag)
    return data
  })
}

export async function updateExpenseStatus(input, actor) {
  const id = clean(input?.id, 72)
  const status = clean(input?.status, 20)
  if (!['待报销', '已报销', '已驳回'].includes(status)) fail('报销状态无效')
  return queueWrite(async () => {
    const { data, etag } = await readJson(opsFile, emptyOps, true)
    const target = (data.expenses || []).find(entry => entry.id === id)
    if (!target) fail('找不到这条报销记录', 404)
    target.status = status
    target.updatedBy = { id: actor.id, name: actor.name }
    target.updatedAt = new Date().toISOString()
    await writeJson(opsFile, data, etag)
    return data
  })
}

export async function deleteExpense(input) {
  const id = clean(input?.id, 72)
  return queueWrite(async () => {
    const { data, etag } = await readJson(opsFile, emptyOps, true)
    const idx = (data.expenses || []).findIndex(entry => entry.id === id)
    if (idx < 0) fail('找不到这条报销记录', 404)
    const [removed] = data.expenses.splice(idx, 1)
    await writeJson(opsFile, data, etag)
    if (removed?.attachment?.id) await unlink(join(fileDir(), removed.attachment.id)).catch(() => {})
    return data
  })
}

export async function addAttendance(input, actor) {
  const reportType = clean(input?.reportType, 40)
  if (!reportType) fail('请选择上报项目')
  const kind = /加班/.test(reportType) ? '加班' : '休假'
  const startDate = clean(input?.startDate, 20)
  const startTime = clean(input?.startTime, 10)
  const endDate = clean(input?.endDate, 20) || startDate
  const endTime = clean(input?.endTime, 10)
  const hours = Number(input?.hours)
  const note = clean(input?.note, 1000)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) fail('请选择开始日期')
  if (!/^\d{2}:\d{2}$/.test(startTime)) fail('请选择开始时间（时:分）')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(endDate) || endDate < startDate) fail('结束日期不能早于开始日期')
  if (!/^\d{2}:\d{2}$/.test(endTime)) fail('请选择结束时间（时:分）')
  if (endDate === startDate && endTime <= startTime) fail('结束时间应晚于开始时间')
  if (!Number.isFinite(hours) || hours <= 0 || hours > 744) fail('请填写大于 0 的实际时长（小时）')
  const record = {
    id: randomUUID(),
    kind,
    reportType,
    startDate,
    startTime,
    endDate,
    endTime,
    hours: Math.round(hours * 100) / 100,
    note,
    status: '待确认',
    submitter: { id: actor.id, name: actor.name, username: actor.username },
    createdAt: new Date().toISOString(),
  }
  return queueWrite(async () => {
    const { data, etag } = await readJson(opsFile, emptyOps, true)
    data.expenses = Array.isArray(data.expenses) ? data.expenses : []
    data.attendance = [record, ...(Array.isArray(data.attendance) ? data.attendance : [])]
    await writeJson(opsFile, data, etag)
    return data
  })
}

export async function updateAttendanceStatus(input, actor) {
  const id = clean(input?.id, 72)
  const status = clean(input?.status, 20)
  if (!['待确认', '已通过', '已驳回'].includes(status)) fail('审批状态无效')
  return queueWrite(async () => {
    const { data, etag } = await readJson(opsFile, emptyOps, true)
    const target = (data.attendance || []).find(entry => entry.id === id)
    if (!target) fail('找不到这条记录', 404)
    target.status = status
    target.updatedBy = { id: actor.id, name: actor.name }
    target.updatedAt = new Date().toISOString()
    await writeJson(opsFile, data, etag)
    return data
  })
}

export async function deleteAttendance(input) {
  const id = clean(input?.id, 72)
  return queueWrite(async () => {
    const { data, etag } = await readJson(opsFile, emptyOps, true)
    const idx = (data.attendance || []).findIndex(entry => entry.id === id)
    if (idx < 0) fail('找不到这条记录', 404)
    data.attendance.splice(idx, 1)
    await writeJson(opsFile, data, etag)
    return data
  })
}

export async function sendOpsFile(response, id, method) {
  if (!/^[a-f0-9-]{36}\.(jpg|jpeg|png|webp|pdf)$/.test(id || '')) fail('找不到该附件', 404)
  const ext = id.split('.').at(-1)
  const filePath = join(fileDir(), id)
  let size
  try { size = (await stat(filePath)).size }
  catch (error) { if (error.code === 'ENOENT') fail('找不到该附件', 404); throw error }
  response.writeHead(200, {
    'Content-Type': extToMime[ext] || 'application/octet-stream',
    'Content-Length': size,
    'Cache-Control': 'private, max-age=300',
    'X-Content-Type-Options': 'nosniff',
  })
  if (method === 'HEAD') { response.end(); return }
  await pipeline(createReadStream(filePath), response)
}
