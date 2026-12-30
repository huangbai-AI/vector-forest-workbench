import { randomUUID } from 'node:crypto'
import { put } from '@vercel/blob'
import { cloud, fail, storagePrefix } from './storage.mjs'
import { putObject } from './volc-tos.mjs'
import { upsertMediaObject } from './db.mjs'
import { reviewAttachmentError, reviewAttachmentLimit, reviewAttachmentType } from './src/review-attachments.js'

const maxBody = reviewAttachmentLimit + 256 * 1024

async function* boundedBody(request) {
  let bytes = 0
  for await (const chunk of request) {
    bytes += chunk.length
    if (bytes > maxBody) fail('批注附件合计不能超过 64 MB', 413)
    yield chunk
  }
}

// 浏览器和剪贴板可能给出不同 MIME；以支持的格式和文件头为准，禁止将任意网页作为附件内嵌。
function matchesHeader(bytes, type) {
  const tag = bytes.toString('latin1')
  switch (type) {
    case 'image/png': return tag.startsWith('\x89PNG\r\n\x1a\n')
    case 'image/jpeg': return tag.startsWith('\xff\xd8\xff')
    case 'image/gif': return /^GIF8[79]a/.test(tag)
    case 'image/webp': return tag.startsWith('RIFF') && tag.slice(8, 12) === 'WEBP'
    case 'video/webm': return tag.startsWith('\x1a\x45\xdf\xa3') && tag.includes('webm')
    default: return ['ftyp', 'moov', 'mdat', 'wide', 'free'].includes(tag.slice(4, 8))
  }
}

export async function parseCommentUpload(request) {
  const contentType = request.headers['content-type'] || ''
  if (!/^multipart\/form-data;/i.test(contentType)) fail('请使用表单发送批注附件', 415)
  if (Number(request.headers['content-length']) > maxBody) fail('批注附件合计不能超过 64 MB', 413)
  let input, files
  try {
    const body = new Response(boundedBody(request), { headers: { 'Content-Type': contentType } })
    const form = await body.formData()
    input = JSON.parse(form.get('input'))
    files = form.getAll('files')
  } catch (error) {
    if (error.status) throw error
    fail('无法读取批注附件，请重新选择文件')
  }
  if (input?.operation !== 'add' || !files.length || files.some(file => !(file instanceof File))) {
    fail('请选择要添加到新批注的图片或视频')
  }
  const issue = reviewAttachmentError(files)
  if (issue) fail(issue)
  for (const file of files) {
    const header = Buffer.from(await file.slice(0, 128).arrayBuffer())
    if (!matchesHeader(header, reviewAttachmentType(file))) fail('附件内容与文件格式不符，请重新选择')
  }
  return { input, files }
}

export const commentFileKey = file => storagePrefix + 'review-videos/attachments/' + file.id

export function downloadDisposition(name, fallback) {
  const safe = (name || fallback).toWellFormed().replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, '-')
  const encoded = encodeURIComponent(safe).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`
}

export async function storeCommentFile(file, input, actor, storageDriver) {
  const type = reviewAttachmentType(file)
  const ext = file.name.includes('.') ? file.name.split('.').pop().toLowerCase()
    : ({ 'video/quicktime': 'mov', 'video/x-m4v': 'm4v' }[type] || type.split('/')[1])
  const id = randomUUID() + '.' + ext
  const base = file.name.replace(/\.[^.]*$/, '').replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, '-').trim().slice(0, 140)
  const name = (base || '批注附件') + '.' + ext
  const url = '/api/workbench?' + new URLSearchParams({ commentFile: id, stage: input.stageId, video: input.videoId })
  const attachment = { id, name, type, size: file.size, url, storageDriver }
  const key = commentFileKey(attachment)
  if (cloud) {
    await put(key, file, { access: 'private', addRandomSuffix: false, contentType: type })
  } else {
    await putObject(key, storageDriver === 'volc-tos' ? await file.bytes() : file.stream(), type)
    upsertMediaObject({ objectKey: key, category: 'review-attachment', ownerId: actor.id, sizeBytes: file.size })
  }
  return attachment
}
