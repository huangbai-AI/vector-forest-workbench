import { createReadStream } from 'node:fs'
import { open, mkdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { directory, fail, readJson, storagePrefix, writeJson } from './storage.mjs'
import { todayDate } from './src/model.js'
import { attendanceInterval, isCalendarDate } from './team-ops-time.mjs'
import { expenseArchive, expenseDisposition } from './expense-download.mjs'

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

function decodeAttachment(dataUrl, mode) {
  const match = typeof dataUrl === 'string' && /^data:([a-zA-Z0-9/+.-]+);base64,/i.exec(dataUrl)
  if (!match) fail('附件格式不支持，请上传 JPG、PNG、WebP 或 PDF 文件')
  const mime = match[1].toLowerCase()
  const ext = allowedMime[mime]
  if (!ext) fail('附件仅支持 JPG、PNG、WebP 或 PDF 格式')
  if (mode === 'no-invoice' && ext === 'pdf') fail('交易截图仅支持 JPG、PNG 或 WebP 格式')
  const encoded = dataUrl.slice(match[0].length)
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.length > maxAttachmentBytes) fail('附件大小不能超过 10 MB')
  if (!bytes.length || bytes.toString('base64') !== encoded) fail('附件数据不完整，请重新上传')
  return { bytes, mime, ext }
}

async function saveAttachment(dataUrl, rawName, mode) {
  const decoded = decodeAttachment(dataUrl, mode)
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
  const reason = clean(input?.reason, 500)
  const purpose = clean(input?.purpose, 1000)
  const date = clean(input?.date, 20) || todayDate()
  const rawAmount = typeof input?.amount === 'string' ? input.amount.trim() : input?.amount
  const amount = rawAmount === '' || rawAmount == null ? null : Number(rawAmount)
  if (!item) fail('请填写报销物品名称')
  if (!purpose) fail('请填写用途说明')
  if (!isCalendarDate(date)) fail('请选择有效的消费日期')
  if (amount !== null && (!['string', 'number'].includes(typeof rawAmount) || !Number.isFinite(amount) || amount < 0 || amount > 10000000)) {
    fail('报销金额应在 0 到 10000000 元之间')
  }
  if (!input?.fileDataUrl) fail(mode === 'invoice' ? '请上传发票文件（图片或 PDF）' : '请上传交易截图')
  const attachment = await saveAttachment(input.fileDataUrl, input.fileName, mode)
  const record = {
    id: randomUUID(),
    mode,
    item,
    reason,
    purpose,
    amount: amount === null ? null : Math.round(amount * 100) / 100,
    date,
    attachment,
    status: '待报销',
    submitter: { id: actor.id, name: actor.name, username: actor.username },
    createdAt: new Date().toISOString(),
  }
  try {
    return await queueWrite(async () => {
      const { data, etag } = await readJson(opsFile, emptyOps, true)
      data.expenses = [record, ...(Array.isArray(data.expenses) ? data.expenses : [])]
      data.attendance = Array.isArray(data.attendance) ? data.attendance : []
      await writeJson(opsFile, data, etag)
      return data
    })
  } catch (error) {
    await unlink(join(fileDir(), attachment.id)).catch(() => {})
    throw error
  }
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
  const interval = attendanceInterval(startDate, startTime, endDate, endTime)
  if (interval.error) fail(interval.error)
  const roundedHours = Math.round(hours * 100) / 100
  if (!Number.isFinite(hours) || roundedHours <= 0 || hours > 744) fail('实际时长应大于 0 且不超过 744 小时')
  if (roundedHours > interval.hours) fail('实际时长不能超过起止时间的间隔')
  const record = {
    id: randomUUID(),
    kind,
    reportType,
    startDate,
    startTime,
    endDate,
    endTime,
    hours: roundedHours,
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

async function checkExpenseFile(entry) {
  const id = entry.attachment?.id
  if (!/^[a-f0-9-]{36}\.(jpg|jpeg|png|webp|pdf)$/.test(id || '')) fail('找不到该附件', 404)
  const filePath = join(fileDir(), id)
  try {
    const file = await open(filePath, 'r')
    try {
      const info = await file.stat()
      if (!info.isFile() || !info.size || (entry.attachment.size != null && entry.attachment.size !== info.size)) {
        fail('报销附件损坏或不完整，请核对原件', 409)
      }
      return { entry, filePath, size: info.size, ext: id.split('.').at(-1) }
    } finally {
      await file.close()
    }
  } catch (error) {
    if (error.code === 'ENOENT') fail('找不到该附件', 404)
    throw error
  }
}

export async function sendOpsFile(response, id, method, download = false) {
  const { expenses } = await readTeamOps()
  const archive = download && id === 'all.zip'
  let source, mime, size, disposition
  if (archive) {
    if (!expenses.length) fail('暂无可下载的报销单', 404)
    const files = []
    for (const entry of expenses) files.push(await checkExpenseFile(entry))
    const pack = expenseArchive(files)
    size = pack.size
    source = pack.stream
    mime = 'application/zip'
    disposition = expenseDisposition(`团队报销-${todayDate()}`, 'zip')
  } else {
    const entry = expenses.find(record => record.attachment?.id === id)
    if (!entry) fail('找不到该附件', 404)
    const file = await checkExpenseFile(entry)
    size = file.size
    source = () => createReadStream(file.filePath)
    mime = extToMime[file.ext]
    // 浏览器从预览中另存时也沿用报销人的文件名。
    const member = entry.submitter?.name || '成员'
    disposition = expenseDisposition(`${member}_${entry.attachment.name}`, file.ext, download)
  }
  response.writeHead(200, {
    'Content-Type': mime,
    'Content-Length': size,
    'Content-Disposition': disposition,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  if (method === 'HEAD') { response.end(); return }
  await pipeline(source(), response)
}
