import { createReadStream } from 'node:fs'
import { Zip, ZipPassThrough } from 'fflate'
import { fail } from './storage.mjs'

function filePart(value, length) {
  const safe = String(value ?? '').toWellFormed()
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\\/:*?"<>|]+/gu, '-')
    .replace(/\.{2,}/gu, '-')
  return [...safe].slice(0, length).join('').replace(/^[.\s]+|[.\s]+$/gu, '')
}

export function expenseDisposition(name, ext, download = true) {
  // 文件扩展名来自入库时校验的类型，不信任用户上传的文件名。
  const base = filePart(name, 60).replace(/\.[a-z0-9]+$/i, '') || '报销凭证'
  const encoded = encodeURIComponent(`${base}.${ext}`).replace(/['()*]/g, ch => '%' + ch.charCodeAt(0).toString(16))
  return `${download ? 'attachment' : 'inline'}; filename="expenses.${ext}"; filename*=UTF-8''${encoded}`
}

function csvCell(value) {
  const text = String(value ?? '').replace(/^[\s\x00-\x1f]*[=+@-]/u, "'$&")
  return '"' + text.replaceAll('"', '""') + '"'
}

const textFile = (path, text) => {
  const body = Buffer.from('\uFEFF' + text)
  return { path, body, size: body.length }
}

export function expenseArchive(files) {
  const columns = ['报销人', '消费日期', '物品名称', '购买原因', '购买用途', '金额（元）', '报销状态', '凭证类型', '原文件名', '凭证路径', '报销单号']
  const rows = [columns]
  const parts = []
  for (const [i, { entry, ext, filePath, size }] of files.entries()) {
    const member = entry.submitter?.name || '成员'
    const folder = [String(i + 1).padStart(4, '0'), filePart(member, 16), filePart(entry.date, 10), filePart(entry.item, 24)].join('_')
    const kind = entry.mode === 'invoice' ? '发票' : '交易截图'
    const path = `${folder}/${kind}.${ext}`
    const amount = entry.amount == null ? '' : Number(entry.amount).toFixed(2)
    const row = [member, entry.date, entry.item, entry.reason, entry.purpose, amount, entry.status, kind, entry.attachment.name, path, entry.id]
    rows.push(row)
    parts.push({ path, filePath, size })
    const description = columns.map((column, index) => `${column}　${row[index] || '未填写'}`).join('\r\n')
    parts.push(textFile(`${folder}/报销说明.txt`, description))
  }
  parts.unshift(textFile('报销明细.csv', rows.map(row => row.map(csvCell).join(',')).join('\r\n')))

  // fflate 的无压缩流每项有 30 字节本地头、16 字节描述符和 46 字节目录项，两处都含 UTF-8 文件名。
  const size = parts.reduce((total, part) => total + part.size + 30 + 16 + 46 + 2 * Buffer.byteLength(part.path), 22)
  if (parts.length >= 0xffff || size >= 0xffffffff) fail('报销附件超出 ZIP 格式容量，请分批下载', 413)
  return { size, stream: () => streamArchive(parts) }
}

async function* streamArchive(parts) {
  // 按顺序向 HTTP 管道输出，不将团队所有原件载入内存。
  const pending = []
  const zip = new Zip((error, chunk) => {
    if (error) throw error
    pending.push(chunk)
  })
  for (const part of parts) {
    const file = new ZipPassThrough(part.path)
    zip.add(file)
    if (part.filePath) {
      for await (const chunk of createReadStream(part.filePath)) {
        file.push(chunk, false)
        yield* pending.splice(0)
      }
    }
    file.push(part.body || new Uint8Array(), true)
    yield* pending.splice(0)
  }
  zip.end()
  yield* pending
}
