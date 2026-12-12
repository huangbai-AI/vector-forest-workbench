import { createReadStream, createWriteStream } from 'node:fs'
import { execFile } from 'node:child_process'
import { mkdir, rename, stat, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { pipeline } from 'node:stream/promises'
import { Readable, Transform } from 'node:stream'
import { randomUUID } from 'node:crypto'
import { BlobNotFoundError, del, get, head } from '@vercel/blob'
import { generateClientTokenFromReadWriteToken } from '@vercel/blob/client'
import { cloud, directory, fail, readJson, storagePrefix, writeJson } from './storage.mjs'
import { reviewKinds, videoTypes, videoLimit } from './src/model.js'

const runFile = promisify(execFile)
const mediaEnv = () => ({
  ...process.env,
  PATH: [process.env.HOME ? `${process.env.HOME}/.local/bin` : '', '/opt/homebrew/bin', '/usr/local/bin', process.env.PATH || ''].filter(Boolean).join(':'),
})

const validId = value => typeof value === 'string' && /^[A-Za-z0-9-]{1,72}$/.test(value)
const typeFromName = name => videoTypes[name.split('.').at(-1)?.toLowerCase()]
const emptyComments = () => ({ revision: 0, items: [] })
export const maxVideosPerStage = 3
export const reviewCleanupMs = () => {
  const raw = Number(process.env.WORKBENCH_REVIEW_CLEANUP_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : 3 * 24 * 60 * 60 * 1000
}
let localCommentWrites = Promise.resolve()

function playbackPath(stageId, videoId) {
  if (!validId(stageId) || !validId(videoId)) fail('视频标识无效')
  return storagePrefix + 'review-videos/' + stageId + '/' + videoId + '.play.mp4'
}

async function removeVideoFiles(stageId, video) {
  const mediaPath = videoPath(stageId, video.id, video.extension)
  const playPath = playbackPath(stageId, video.id)
  const notesPath = commentPath(video.id)
  if (cloud) {
    await del([mediaPath, playPath, notesPath]).catch(() => {})
    return
  }
  await Promise.all([
    unlink(join(directory, mediaPath)).catch(() => {}),
    unlink(join(directory, playPath)).catch(() => {}),
    unlink(join(directory, notesPath)).catch(() => {}),
  ])
}

export async function prepareLocalPlayback(stageId, video) {
  if (cloud) return { playbackState: 'original' }
  const src = join(directory, videoPath(stageId, video.id, video.extension))
  const out = join(directory, playbackPath(stageId, video.id))
  const tmp = out + '.' + randomUUID() + '.tmp.mp4'
  const env = mediaEnv()
  let probe
  try {
    const { stdout } = await runFile('ffprobe', [
      '-v', 'error', '-show_entries', 'stream=codec_type,codec_name,pix_fmt,width,height', '-of', 'json', src,
    ], { encoding: 'utf8', timeout: 10000, env })
    probe = JSON.parse(stdout)
  } catch {
    return { playbackState: 'original' }
  }
  const streams = Array.isArray(probe?.streams) ? probe.streams : []
  const vStream = streams.find(s => s.codec_type === 'video')
  const aStream = streams.find(s => s.codec_type === 'audio')
  if (!vStream) return { playbackState: 'original' }

  const isWebSafeVideo = vStream.codec_name === 'h264' && (vStream.pix_fmt === 'yuv420p' || vStream.pix_fmt === 'yuvj420p')
  const isWebSafeAudio = !aStream || aStream.codec_name === 'aac'
  const codec = [vStream.codec_name, aStream?.codec_name].filter(Boolean).join('/')

  try {
    const args = isWebSafeVideo && isWebSafeAudio
      ? ['-y', '-i', src, '-map', '0:v:0', ...(aStream ? ['-map', '0:a:0'] : []), '-c', 'copy', '-movflags', '+faststart', tmp]
      : [
          '-y', '-i', src,
          '-map', '0:v:0', ...(aStream ? ['-map', '0:a:0'] : []),
          '-vf', (vStream.height > 1080 ? 'scale=-2:1080' : 'scale=trunc(iw/2)*2:trunc(ih/2)*2'),
          '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p',
          ...(aStream ? ['-c:a', 'aac', '-b:a', '128k', '-ac', '2'] : ['-an']),
          '-movflags', '+faststart', tmp,
        ]
    await runFile('ffmpeg', args, { timeout: 180000, env })
    const info = await stat(tmp)
    if (info.size > 0) {
      await rename(tmp, out)
      return { playbackState: 'ready', codec, transcoded: !(isWebSafeVideo && isWebSafeAudio) }
    }
  } catch {
    await unlink(tmp).catch(() => {})
  }
  return { playbackState: 'original', codec }
}

function archiveVideoRecord(stage, video, reason, actor) {
  const archived = Array.isArray(stage.archivedVideos) ? stage.archivedVideos : []
  archived.push({
    id: video.id,
    name: video.name,
    size: video.size,
    createdAt: video.createdAt,
    archivedAt: new Date().toISOString(),
    reason,
    ...(actor ? { archivedBy: { id: actor.id, name: actor.name } } : {}),
  })
  stage.archivedVideos = archived.slice(-20)
}

export function getReviewStage(data, id) {
  const stage = validId(id) && data.stages.find(row => row.id === id)
  if (!stage || (!reviewKinds.includes(stage.kind) && !stage.videos?.length)) fail('找不到这个视频节点', 404)
  return stage
}

function videoPath(stageId, videoId, extension) {
  if (!validId(stageId) || !validId(videoId) || !Object.hasOwn(videoTypes,extension)) fail('视频标识无效')
  return storagePrefix + 'review-videos/' + stageId + '/' + videoId + '.' + extension
}

function descriptor(input) {
  const name = typeof input.name === 'string' ? input.name.trim().slice(0,180) : ''
  const type = typeFromName(name)
  if (!name || !type) fail('请选择 MP4、MOV、M4V、WebM、MKV 或 AVI 视频')
  const extension = name.split('.').at(-1).toLowerCase()
  const size = Number(input.size)
  if (!Number.isSafeInteger(size) || size <= 0 || size > videoLimit) fail('视频不能超过 1 GB')
  return { name, type, extension, size }
}

export async function beginVideo(data, input) {
  const stage = getReviewStage(data,input.stageId)
  const video = descriptor(input)
  const id = randomUUID()
  const pathname = videoPath(stage.id,id,video.extension)
  if (!cloud) return { id, pathname, type: video.type, local: true }
  const token = await generateClientTokenFromReadWriteToken({
    pathname,
    allowedContentTypes: [video.type],
    maximumSizeInBytes: video.size,
    validUntil: Date.now() + 60*60*1000,
    addRandomSuffix: false,
    allowOverwrite: false,
  })
  return { id, pathname, type: video.type, token }
}

export async function commitVideo(data, input) {
  const stage = getReviewStage(data,input.stageId)
  if (stage.videos?.some(video => video.id === input.videoId)) return false
  const file = descriptor(input)
  const pathname = videoPath(stage.id,input.videoId,file.extension)
  let uploaded
  try {
    uploaded = cloud ? await head(pathname) : await stat(join(directory,pathname))
  } catch (error) {
    if (error instanceof BlobNotFoundError || error.code === 'ENOENT') fail('视频还未上传完成，请重试')
    throw error
  }
  if (uploaded.size !== file.size || (cloud && uploaded.contentType !== file.type)) fail('视频信息不匹配，请重新上传')
  stage.videos = [...(stage.videos || []), {
    id: input.videoId, name: file.name, extension: file.extension, size: file.size, createdAt: new Date().toISOString(),
    sopVersion: 'team-sop-v1',
    ...(!cloud ? { playbackState: 'processing' } : {}),
  }]
  const overflow = []
  while (stage.videos.length > maxVideosPerStage) {
    const oldest = stage.videos.shift()
    archiveVideoRecord(stage, oldest, 'exceeded_limit')
    overflow.push(oldest)
  }
  await Promise.all(overflow.map(video => removeVideoFiles(stage.id, video)))
  return true
}

export async function deleteVideo(data, input, actor) {
  const stage = getReviewStage(data, input.stageId)
  const index = (stage.videos || []).findIndex(entry => entry.id === input.videoId)
  if (index < 0) fail('找不到这版视频', 404)
  const [removed] = stage.videos.splice(index, 1)
  archiveVideoRecord(stage, removed, 'deleted', actor)
  await removeVideoFiles(stage.id, removed)
  return removed
}

export async function acceptLocalVideo(data, request, query) {
  const stage = getReviewStage(data,query.get('stage'))
  const extension = query.get('ext')
  const pathname = videoPath(stage.id,query.get('video'),extension)
  const size = Number(request.headers['content-length'])
  if (request.headers['content-type'] !== videoTypes[extension] || !Number.isSafeInteger(size) || size < 1 || size > videoLimit) fail('视频格式或大小无效')
  const target = join(directory,pathname)
  const temporary = target+'.'+randomUUID()+'.tmp'
  await mkdir(dirname(target),{recursive:true,mode:0o700})
  let received = 0
  const limiter = new Transform({ transform(chunk,encoding,callback) {
    received += chunk.length
    if (received > size) return callback(new Error('视频超过已声明大小'))
    callback(null,chunk)
  } })
  try {
    await pipeline(request,limiter,createWriteStream(temporary,{ flags:'wx',mode:0o600 }))
    if (received !== size) fail('视频上传未完成')
    await rename(temporary,target)
  } finally {
    await unlink(temporary).catch(() => {})
  }
}

export function syncVideoCompletion(stage, videoId, completed, now = Date.now()) {
  const video = stage?.videos?.find(entry => entry.id === videoId)
  if (!video) return false
  if (completed) {
    if (video.completedAt && video.cleanupAt) return false
    const completedAt = new Date(now).toISOString()
    video.completedAt = completedAt
    video.cleanupAt = new Date(now + reviewCleanupMs()).toISOString()
    return true
  }
  if (!video.completedAt && !video.cleanupAt) return false
  delete video.completedAt
  delete video.cleanupAt
  return true
}

export async function cleanupExpiredReviewVideos(data, now = Date.now()) {
  let cleanedCount = 0
  const removals = []
  for (const stage of data.stages || []) {
    if (!Array.isArray(stage.videos) || !stage.videos.length) continue
    const kept = []
    for (const video of stage.videos) {
      const dueAt = video.cleanupAt ? Date.parse(video.cleanupAt) : NaN
      if (Number.isFinite(dueAt) && dueAt <= now) {
        archiveVideoRecord(stage, video, 'auto_cleanup_3d')
        removals.push(removeVideoFiles(stage.id, video))
        cleanedCount++
      } else {
        kept.push(video)
      }
    }
    stage.videos = kept
  }
  if (removals.length) await Promise.all(removals)
  return { cleanedCount }
}

export function lookupVideo(data, stageId, videoId) {
  const stage = getReviewStage(data,stageId)
  const video = stage.videos?.find(entry => entry.id === videoId)
  if (!video) fail('找不到这版视频',404)
  return { stage, video }
}

export async function sendVideo(data, request, response, query) {
  const { stage, video } = lookupVideo(data,query.get('stage'),query.get('video'))
  const rawPathname = videoPath(stage.id,video.id,video.extension)
  const playPathname = playbackPath(stage.id,video.id)
  let path = join(directory,rawPathname)
  let contentType = videoTypes[video.extension] || 'video/mp4'
  if (!cloud) {
    try {
      await stat(join(directory, playPathname))
      path = join(directory, playPathname)
      contentType = 'video/mp4'
    } catch {}
  }
  const pathname = rawPathname
  const size = cloud ? video.size : (await stat(path)).size
  const bytes = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range || '')
  const start = bytes ? (bytes[1] ? Number(bytes[1]) : Math.max(0,size-Number(bytes[2]))) : 0
  const requestedEnd = bytes?.[1] && bytes[2] ? Math.min(size-1,Number(bytes[2])) : size-1
  const end = cloud && bytes ? Math.min(requestedEnd,start + 4*1024*1024-1) : requestedEnd
  if (request.headers.range && (!bytes || start > end || start >= size)) {
    response.writeHead(416,{ 'Content-Range':'bytes */'+size })
    return response.end()
  }
  const headers = {
    'Content-Type': contentType, 'Accept-Ranges':'bytes', 'Content-Length':end-start+1,
    'Cache-Control':'private, no-store', 'X-Content-Type-Options':'nosniff',
    ...(bytes ? { 'Content-Range':'bytes '+start+'-'+end+'/'+size } : {}),
  }
  if (request.method === 'HEAD') {
    response.writeHead(bytes ? 206 : 200,headers)
    return response.end()
  }
  if (cloud) {
    const controller = new AbortController()
    response.once('close',()=>controller.abort())
    try {
      const result = await get(pathname,{
        access:'private', abortSignal:controller.signal,
        ...(bytes ? { headers:{ Range:'bytes='+start+'-'+end } } : {}),
      })
      if (!result?.stream) fail('视频文件未找到',404)
      if (bytes && !result.headers.get('content-range')) {
        await result.stream.cancel()
        fail('暂时无法定位视频进度，请重试',502)
      }
      response.writeHead(bytes ? 206 : 200,headers)
      await pipeline(Readable.fromWeb(result.stream),response)
    } catch (error) {
      if (controller.signal.aborted || error.code === 'ERR_STREAM_PREMATURE_CLOSE') return
      throw error
    }
    return
  }
  response.writeHead(bytes ? 206 : 200,headers)
  try { await pipeline(createReadStream(path,{start,end}),response) }
  catch (error) { if (error.code !== 'ERR_STREAM_PREMATURE_CLOSE') throw error }

}

const commentPath = id => storagePrefix + 'review-comments/' + id + '.json'

export async function readComments(data, stage, video) {
  lookupVideo(data,stage,video)
  return (await readJson(commentPath(video),emptyComments)).data
}

export function updateComments(data, input, actor) {
  lookupVideo(data,input.stageId,input.videoId)
  const path = commentPath(input.videoId)
  const update = async () => {
    const { data:comments, etag } = await readJson(path,emptyComments,true)
    const existing = comments.items.find(item => item.id === input.id)
    if (input.operation === 'add' && existing) return comments
    if (input.revision !== comments.revision) fail('批注已更新，请再提交一次',409)
    if (input.operation === 'add' || input.operation === 'edit') {
      const text = typeof input.text === 'string' ? input.text.trim() : ''
      if (!text || text.length > 4000) fail('请填写 4000 字以内的修改意见')
      if (input.operation === 'edit') {
        if (!existing) fail('批注已找不到',404)
        existing.text = text
      } else {
        if (comments.items.length >= 2000) fail('这版视频的批注数量已达上限')
        if (!validId(input.id) || !Number.isFinite(input.time) || input.time < 0 || input.time > 86400) fail('批注时间无效')
        comments.items.push({ id:input.id, text, author:actor.name, accountId:actor.id, username:actor.username, time:Math.round(input.time*100)/100, resolved:false, createdAt:new Date().toISOString() })
      }
    } else if (input.operation === 'status' && existing && typeof input.resolved === 'boolean') {
      existing.resolved = input.resolved
    } else if (input.operation === 'delete' && existing) {
      comments.items = comments.items.filter(item => item.id !== existing.id)
    } else fail('找不到该批注操作',404)
    const changed = comments.items.find(item => item.id === input.id)
    if (changed) { changed.updatedBy = actor; changed.updatedAt = new Date().toISOString() }
    comments.revision++
    await writeJson(path,comments,etag)
    return comments
  }
  if (cloud) return update()
  const operation = localCommentWrites.then(update)
  localCommentWrites = operation.catch(() => {})
  return operation
}
