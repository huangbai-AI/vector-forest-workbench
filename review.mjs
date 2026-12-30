import { reviewAuthorId } from './src/review-roles.js'
import { createReadStream, createWriteStream } from 'node:fs'
import { execFile, spawn } from 'node:child_process'
import { copyFile, mkdir, readdir, rename, rm, stat, statfs, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { pipeline } from 'node:stream/promises'
import { Readable, Transform } from 'node:stream'
import { createHash, randomUUID } from 'node:crypto'
import { BlobNotFoundError, del, get, head, list } from '@vercel/blob'
import { generateClientTokenFromReadWriteToken } from '@vercel/blob/client'
import { cloud, deleteJson, fail, getDataDirectory, listJsonKeys, readJson, storagePrefix, writeJson, writeJsonBatch } from './storage.mjs'
import { getMediaUsageSummary, removeMediaObjects, upsertMediaObject } from './db.mjs'
import {
  abortMultipartUpload,
  completeMultipartUpload,
  deleteObjects,
  downloadObjectToFile,
  headObject,
  initiateMultipartUpload,
  isTosEnabled,
  listUploadedParts,
  presignGetUrl,
  presignPutUrl,
  presignUploadPartUrl,
  tosConfig,
  uploadFileToObject,
} from './volc-tos.mjs'
import { reviewKinds, videoTypes, videoLimit, maxVideosPerStage, videoReplacementPrompt } from './src/model.js'
import { matchReviewUploadTarget } from './src/review-match.js'
import { removeVideoProposalsAndTokens } from './orca-review.mjs'
import { commentFileKey, downloadDisposition, storeCommentFile } from './review-attachments.mjs'
import { reviewCommentText } from './src/review-attachments.js'

export { matchReviewUploadTarget }
const repoRootDir = dirname(fileURLToPath(import.meta.url))
const transcriptScriptPath = join(repoRootDir, 'scripts', 'extract_transcript.py')

const runFile = promisify(execFile)
const mediaEnv = () => ({
  ...process.env,
  PYTHONDONTWRITEBYTECODE: '1',
  PATH: [process.env.HOME ? `${process.env.HOME}/.local/bin` : '', '/opt/homebrew/bin', '/usr/local/bin', process.env.PATH || ''].filter(Boolean).join(':'),
})

const validId = value => typeof value === 'string' && /^[A-Za-z0-9-]{1,72}$/.test(value)
const emptyComments = () => ({ revision: 0, items: [] })
const partSize = 8 * 1024 * 1024
const tosMultipartThreshold = 8 * 1024 * 1024
const maxPartSize = 32 * 1024 * 1024
const resumeLifetime = 24 * 60 * 60 * 1000
const uploadDirectory = () => join(getDataDirectory(), 'review-uploads')
const videosRootDirectory = () => join(getDataDirectory(), storagePrefix + 'review-videos')
const tosUploadsStoreKey = () => storagePrefix + 'review-tos-uploads.json'
const activeParts = new Map()
const activeTranscodes = new Map()
const activeTranscripts = new Map()
const inFlightTranscripts = new Set()
const cancelledVideoIds = new Set()
let transcodeQueue = Promise.resolve()
let transcriptQueue = Promise.resolve()
let tosUploadStoreWrites = Promise.resolve()

const partialVideo = (actor, stageId, id, extension, size) =>
  join(uploadDirectory(), [actor.id, stageId, id, extension, size, 'part'].join('.'))

export function tosRawVideoKey(stageId, videoId, extension) {
  if (!validId(stageId) || !validId(videoId) || !Object.hasOwn(videoTypes, extension)) fail('视频标识无效')
  return `${storagePrefix}review-videos/raw/${stageId}/${videoId}.${extension}`
}

export function tosSmoothVideoKey(stageId, videoId) {
  if (!validId(stageId) || !validId(videoId)) fail('视频标识无效')
  return `${storagePrefix}review-videos/smooth/${stageId}/${videoId}.mp4`
}

function runTosUploadStoreWrite(fn) {
  const op = tosUploadStoreWrites.then(fn)
  tosUploadStoreWrites = op.catch(() => {})
  return op
}

// ============================================================================
// 视频文件存储适配层（本地磁盘 / Vercel Blob，预留一键切换火山云 TOS 对象存储）
// 后续接入火山云 TOS 时，只需在此实现 tos 驱动的 stat / openStream / remove / beginTarget。
// ============================================================================
let storageStatsCache = { at: 0, value: null }

export function invalidateStorageStatsCache() {
  storageStatsCache = { at: 0, value: null }
}

async function sumDirectoryBytes(dirPath) {
  let bytes = 0
  let files = 0
  let entries
  try {
    entries = await readdir(dirPath, { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT') return { bytes: 0, files: 0 }
    throw error
  }
  for (const entry of entries) {
    const full = join(dirPath, entry.name)
    if (entry.isDirectory()) {
      const sub = await sumDirectoryBytes(full)
      bytes += sub.bytes
      files += sub.files
    } else if (entry.isFile()) {
      try {
        const info = await stat(full)
        bytes += info.size
        files += 1
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
    }
  }
  return { bytes, files }
}

async function readDiskCapacity(targetDir) {
  let probePath = targetDir
  for (let depth = 0; depth < 6; depth++) {
    try {
      const fsInfo = await statfs(probePath)
      const bsize = Number(fsInfo.bsize) || 4096
      const availBlocks = Number(fsInfo.bavail ?? fsInfo.bfree ?? 0)
      const totalBlocks = Number(fsInfo.blocks ?? 0)
      return {
        freeBytes: availBlocks * bsize,
        totalBytes: totalBlocks * bsize,
      }
    } catch (error) {
      if (error.code === 'ENOENT') {
        const parent = dirname(probePath)
        if (parent === probePath) break
        probePath = parent
        continue
      }
      break
    }
  }
  return { freeBytes: null, totalBytes: null }
}

export const videoStorage = {
  get driver() {
    if (cloud) return 'vercel-blob'
    return isTosEnabled() ? 'volc-tos' : 'local-disk'
  },
  isLocal: !cloud,

  async statMedia(relPath) {
    if (cloud) return head(relPath)
    if (isTosEnabled() && (relPath.startsWith(storagePrefix + 'review-videos/raw/') || relPath.startsWith(storagePrefix + 'review-videos/smooth/'))) {
      const info = await headObject(relPath)
      if (!info) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      return info
    }
    return stat(join(getDataDirectory(), relPath))
  },

  async removeMedia(relPaths, { tosKeys = [], throwOnError = false } = {}) {
    const local = relPaths.filter(Boolean)
    if (cloud) {
      try { if (local.length) await del(local) }
      catch (err) { if (!(err instanceof BlobNotFoundError) && throwOnError) throw err }
      return
    }
    if (tosKeys.length) {
      if (!isTosEnabled()) throw new Error('云存储未连接，保留审片记录等待重试')
      await deleteObjects(tosKeys)
    }
    for (const rel of local) {
      try { await unlink(join(getDataDirectory(), rel)) }
      catch (err) { if (err.code !== 'ENOENT') throw err }
    }
    removeMediaObjects([...new Set([...tosKeys, ...local])])
  },

  async openCloudStream(relPath, { start, end, hasRange, signal }) {
    return get(relPath, {
      access: 'private',
      abortSignal: signal,
      ...(hasRange ? { headers: { Range: `bytes=${start}-${end}` } } : {}),
    })
  },

  openLocalStream(absPath, { start, end }) {
    return createReadStream(absPath, { start, end })
  },

  async usageStats() {
    if (cloud) {
      return { mode: 'cloud', driver: 'vercel-blob', reviewBytes: null, tempBytes: null, fileCount: null, freeBytes: null, totalBytes: null }
    }
    const now = Date.now()
    const tosActive = isTosEnabled()
    if (storageStatsCache.value && storageStatsCache.tosActive === tosActive && now - storageStatsCache.at < 5000) {
      return storageStatsCache.value
    }
    const dataDir = getDataDirectory()
    const [videosUsage, tempUsage, disk] = await Promise.all([
      sumDirectoryBytes(videosRootDirectory()),
      sumDirectoryBytes(uploadDirectory()),
      readDiskCapacity(dataDir),
    ])
    if (tosActive) {
      const summary = getMediaUsageSummary()
      const rawCat = summary.byCategory['review-raw'] || { bytes: 0, files: 0 }
      const smoothCat = summary.byCategory['review-smooth'] || { bytes: 0, files: 0 }
      const tosReviewBytes = rawCat.bytes + smoothCat.bytes + (summary.byCategory['review-attachment']?.bytes || 0)
      const value = {
        mode: 'volc-tos',
        driver: 'volc-tos',
        tosEnabled: true,
        bucket: tosConfig()?.bucket || '',
        reviewBytes: tosReviewBytes,
        tosReviewBytes,
        tosTotalBytes: summary.totalBytes,
        tosByCategory: summary.byCategory,
        savedVideoBytes: tosReviewBytes,
        localReviewBytes: videosUsage.bytes + tempUsage.bytes,
        tempBytes: tempUsage.bytes,
        fileCount: rawCat.files + smoothCat.files,
        freeBytes: disk.freeBytes,
        totalBytes: disk.totalBytes,
      }
      storageStatsCache = { at: now, tosActive, value }
      return value
    }
    const value = {
      mode: 'local',
      driver: 'local-disk',
      tosEnabled: false,
      reviewBytes: videosUsage.bytes + tempUsage.bytes,
      savedVideoBytes: videosUsage.bytes,
      tempBytes: tempUsage.bytes,
      fileCount: videosUsage.files,
      freeBytes: disk.freeBytes,
      totalBytes: disk.totalBytes,
    }
    storageStatsCache = { at: now, tosActive, value }
    return value
  },
}

export function getReviewStorageStats() {
  return videoStorage.usageStats()
}

export function videoVersion(stage, video) {
  if (Number.isInteger(video?.version) && video.version > 0) return video.version
  const idx = (stage?.videos || []).findIndex(entry => entry.id === video?.id)
  if (idx >= 0) return idx + 1
  const archIdx = (stage?.archivedVideos || []).findIndex(entry => entry.id === video?.id)
  return archIdx >= 0 ? archIdx + 1 : 1
}

function assignNextStageVersion(stage) {
  const active = stage.videos || []
  active.forEach((entry, idx) => {
    if (!Number.isInteger(entry.version) || entry.version <= 0) entry.version = idx + 1
  })
  const maxActive = active.reduce((max, entry) => Math.max(max, entry.version || 0), 0)
  const maxArchived = (stage.archivedVideos || []).reduce((max, entry) => Math.max(max, Number(entry.version) || 0), 0)
  const legacyTotal = maxArchived === 0 && stage.archivedVideos?.length
    ? maxActive + stage.archivedVideos.length
    : 0
  const next = Math.max(Number(stage.nextVideoVersion) || 0, maxActive, maxArchived, legacyTotal) + 1
  stage.nextVideoVersion = next
  return next
}

async function partialFiles() {
  try {
    return await readdir(uploadDirectory())
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

async function resumeCandidates(actor, stageId, file, checkpoint) {
  const matches = []
  const upDir = uploadDirectory()
  for (const name of await partialFiles()) {
    const id = name.split('.')[2]
    const path = join(upDir, name)
    if (!validId(id) || path !== partialVideo(actor, stageId, id, file.extension, file.size)) continue
    if (checkpoint && id !== checkpoint.id) continue
    try {
      const { size, mtimeMs } = await stat(path)
      if (!size || size > file.size || Date.now() - mtimeMs > resumeLifetime) continue
      const start = checkpoint && Number.isSafeInteger(checkpoint.offset) && checkpoint.offset > 0 &&
        checkpoint.offset <= size ? checkpoint.offset : 0
      const hash = createHash('sha256')
      if (start < size) {
        for await (const chunk of createReadStream(path, { start, end: size - 1 })) hash.update(chunk)
      }
      matches.push({ id, start, offset: size, digest: hash.digest('hex') })
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  return matches.sort((a, b) => b.offset - a.offset)
}

export { maxVideosPerStage }
export const reviewCleanupMs = () => {
  const raw = Number(process.env.WORKBENCH_REVIEW_CLEANUP_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : 3 * 24 * 60 * 60 * 1000
}
let localCommentWrites = Promise.resolve()

function playbackPath(stageId, videoId) {
  if (!validId(stageId) || !validId(videoId)) fail('视频标识无效')
  return storagePrefix + 'review-videos/' + stageId + '/' + videoId + '.play.mp4'
}

function cancelPlaybackTranscode(videoId) {
  if (!videoId) return
  cancelledVideoIds.add(videoId)
  const running = activeTranscodes.get(videoId)
  if (running) {
    try { running.kill('SIGTERM') } catch {}
    activeTranscodes.delete(videoId)
  }
  const runningAsr = activeTranscripts.get(videoId)
  if (runningAsr) {
    try { runningAsr.kill('SIGTERM') } catch {}
    activeTranscripts.delete(videoId)
  }
  inFlightTranscripts.delete(videoId)
}

const transcriptPath = id => storagePrefix + 'review-transcripts/' + id + '.json'
const emptyTranscript = () => ({ status: 'none', source: '', updatedAt: '', segments: [] })

// C2：删除或过审满 3 天清理视频时，连同原片、流畅版、口播缓存、批注记录及未确认草稿一并彻底删除，不留冗余文件。
export async function removeVideoFiles(stageId, video, { removeComments = true, strict = false } = {}) {
  cancelPlaybackTranscode(video.id)
  const mediaPath = videoPath(stageId, video.id, video.extension)
  const playPath = playbackPath(stageId, video.id)
  const tosKeys = video.storageDriver === 'volc-tos' || video.rawKey
    ? [video.rawKey || tosRawVideoKey(stageId, video.id, video.extension),
       video.smoothKey || tosSmoothVideoKey(stageId, video.id)]
    : []
  await videoStorage.removeMedia([mediaPath, playPath], { tosKeys, throwOnError: strict })
  if (removeComments) {
    const { data } = await readJson(commentPath(video.id), emptyComments)
    await removeCommentFiles(data.items.flatMap(item => item.attachments || []))
    await deleteJson(commentPath(video.id))
    await deleteJson(transcriptPath(video.id)).catch(() => {})
  }
  await removeVideoProposalsAndTokens(video.id)
  invalidateStorageStatsCache()
}

function parseFrameRate(rawRate) {
  if (typeof rawRate !== 'string' || !rawRate.includes('/')) {
    const direct = Number(rawRate)
    return Number.isFinite(direct) && direct > 0 && direct <= 240 ? Math.round(direct * 100) / 100 : null
  }
  const [num, den] = rawRate.split('/').map(Number)
  if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0 || num <= 0) return null
  const fps = num / den
  return fps > 0 && fps <= 240 ? Math.round(fps * 100) / 100 : null
}

function runFfmpegSpawn(videoId, args, env, timeoutMs = 1800000) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn('ffmpeg', args, { env, stdio: ['ignore', 'ignore', 'pipe'] })
    activeTranscodes.set(videoId, child)
    let stderr = ''
    child.stderr?.on('data', chunk => {
      if (stderr.length < 2048) stderr += chunk.toString('utf8')
    })
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM') } catch {}
      rejectRun(Object.assign(new Error('ffmpeg timeout'), { code: 'ETIMEDOUT' }))
    }, timeoutMs)
    child.on('error', error => {
      clearTimeout(timer)
      activeTranscodes.delete(videoId)
      rejectRun(error)
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      activeTranscodes.delete(videoId)
      if (cancelledVideoIds.has(videoId)) {
        rejectRun(Object.assign(new Error('transcode cancelled'), { code: 'ECANCELLED' }))
      } else if (code === 0) {
        resolveRun()
      } else {
        rejectRun(Object.assign(new Error(stderr.trim() || `ffmpeg exited ${code}`), { code, signal }))
      }
    })
  })
}

export async function prepareLocalPlayback(stageId, video) {
  if (cloud) return { playbackState: 'original' }
  if (cancelledVideoIds.has(video.id)) return { playbackState: 'cancelled' }

  const useTos = isTosEnabled() && (video.storageDriver === 'volc-tos' || Boolean(video.rawKey))
  const rawKey = video.rawKey || tosRawVideoKey(stageId, video.id, video.extension)
  const smoothKey = video.smoothKey || tosSmoothVideoKey(stageId, video.id)
  const dataDir = getDataDirectory()
  const tempWorkDir = useTos ? join(tmpdir(), `vf-transcode-${video.id}-${randomUUID()}`) : ''
  const src = useTos ? join(tempWorkDir, `raw.${video.extension}`) : join(dataDir, videoPath(stageId, video.id, video.extension))
  const out = useTos ? join(tempWorkDir, 'smooth.mp4') : join(dataDir, playbackPath(stageId, video.id))
  const tmp = out + '.' + randomUUID() + '.tmp.mp4'
  const env = mediaEnv()

  try {
    if (useTos) {
      await mkdir(tempWorkDir, { recursive: true, mode: 0o700 })
      const ok = await downloadObjectToFile(rawKey, src)
      if (!ok) return { playbackState: 'original', playbackWarning: '未能从对象存储拉取原片进行流畅版转码' }
    }

    let probe
    try {
      const { stdout } = await runFile('ffprobe', [
        '-v', 'error',
        '-show_entries', 'stream=codec_type,codec_name,pix_fmt,width,height,bit_rate,time_base,avg_frame_rate,r_frame_rate:format=bit_rate,duration',
        '-of', 'json', src,
      ], { encoding: 'utf8', timeout: 10000, env })
      probe = JSON.parse(stdout)
    } catch (error) {
      const noTool = error?.code === 'ENOENT'
      return {
        playbackState: 'original',
        playbackWarning: noTool ? '' : '未能解析原片媒体头，当前直接加载原片（若画面异常请检查导出文件）',
      }
    }
    const streams = Array.isArray(probe?.streams) ? probe.streams : []
    const vStream = streams.find(s => s.codec_type === 'video')
    const aStream = streams.find(s => s.codec_type === 'audio')
    if (!vStream) {
      return {
        playbackState: 'original',
        playbackWarning: '该文件中未检测到有效视频画面流，请核对导出的原片',
      }
    }

    const width = Number(vStream.width) > 0 ? Number(vStream.width) : undefined
    const height = Number(vStream.height) > 0 ? Number(vStream.height) : undefined
    const rawDuration = Number(probe?.format?.duration)
    const duration = Number.isFinite(rawDuration) && rawDuration > 0 ? Math.round(rawDuration * 100) / 100 : undefined
    const fps = parseFrameRate(vStream.avg_frame_rate) || parseFrameRate(vStream.r_frame_rate) || undefined
    const meta = {
      ...(width && height ? { width, height } : {}),
      ...(duration ? { duration } : {}),
      ...(fps ? { fps } : {}),
    }

    const isWebSafeVideo = vStream.codec_name === 'h264' && (vStream.pix_fmt === 'yuv420p' || vStream.pix_fmt === 'yuvj420p')
    const keepAudio = aStream?.codec_name === 'aac' && Number(aStream.bit_rate) <= 192000
    const keepVideo = isWebSafeVideo && Number(probe.format?.bit_rate) <= 1800000 &&
      Math.max(vStream.width, vStream.height) <= 1080
    const codec = [vStream.codec_name, aStream?.codec_name].filter(Boolean).join('/')

    try {
      const args = [
        '-nostdin', '-v', 'error', '-y', '-i', src, '-map', '0:v:0', '-map', '0:a:0?',
        ...(keepVideo ? ['-c:v', 'copy'] : [
          '-vf', "scale='min(1080,iw)':'min(1080,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
          '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p',
          '-maxrate', '1550k', '-bufsize', '1550k', '-force_key_frames', 'expr:gte(t,n_forced*1)',
          '-fps_mode', 'passthrough', ...(vStream.time_base ? ['-enc_time_base:v', vStream.time_base] : []), '-threads', '2',
        ]),
        ...(keepAudio ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '128k', '-ac', '2']),
        '-movflags', '+faststart', tmp,
      ]
      await runFfmpegSpawn(video.id, args, env)
      // 转码中途若该版本已被删除，立即清理临时文件，防止残留幽灵大文件
      const srcStillExists = useTos
        ? Boolean(await headObject(rawKey).catch(() => null))
        : await stat(src).then(() => true).catch(() => false)
      if (cancelledVideoIds.has(video.id) || !srcStillExists) {
        await unlink(tmp).catch(() => {})
        if (!useTos) await unlink(out).catch(() => {})
        return { playbackState: 'cancelled' }
      }
      const info = await stat(tmp)
      if (info.size > 0) {
        if (useTos) {
          await uploadFileToObject(smoothKey, tmp, 'video/mp4')
          upsertMediaObject({
            objectKey: smoothKey,
            category: 'review-smooth',
            ownerId: video.uploadedBy?.id || '',
            sizeBytes: info.size,
            expireAfterAt: video.cleanupAt || '',
          })
        } else {
          await rename(tmp, out)
          upsertMediaObject({
            objectKey: playbackPath(stageId, video.id),
            category: 'review-smooth',
            ownerId: video.uploadedBy?.id || '',
            sizeBytes: info.size,
            expireAfterAt: video.cleanupAt || '',
          })
        }
        invalidateStorageStatsCache()
        return {
          playbackState: 'ready',
          codec,
          transcoded: !keepVideo || Boolean(aStream && !keepAudio),
          ...(useTos ? { smoothKey } : {}),
          ...meta,
        }
      }
    } catch (error) {
      await unlink(tmp).catch(() => {})
      if (error?.code === 'ECANCELLED' || cancelledVideoIds.has(video.id)) {
        if (!useTos) await unlink(out).catch(() => {})
        return { playbackState: 'cancelled' }
      }
      if (error?.code !== 'ENOENT') {
        console.error('Review playback preparation failed', video.id, error.code || error.signal)
      }
    }
    return {
      playbackState: 'original',
      codec,
      ...meta,
      ...(isWebSafeVideo ? {} : { playbackWarning: '流畅版转码未完成，当前直接播放原片（若浏览器无画面，建议导出为 H.264 MP4）' }),
    }
  } finally {
    if (tempWorkDir) {
      await rm(tempWorkDir, { recursive: true, force: true }).catch(() => {})
    }
  }
}

export function enqueueLocalPlayback(stageId, video, onFinished) {
  if (cloud) return Promise.resolve(null)
  cancelledVideoIds.delete(video.id)
  const task = transcodeQueue.then(async () => {
    if (cancelledVideoIds.has(video.id)) return null
    const result = await prepareLocalPlayback(stageId, video)
    if (result.playbackState === 'cancelled') return null
    await onFinished?.(result)
    return result
  })
  transcodeQueue = task.catch(() => {})
  return task
}

export function recoverPendingPlaybacks(data, onFinished) {
  if (cloud || !Array.isArray(data?.stages)) return
  for (const stage of data.stages) {
    for (const video of stage.videos || []) {
      if (video.playbackState === 'processing') {
        const snapshot = { ...video }
        void enqueueLocalPlayback(stage.id, snapshot, result => onFinished(stage.id, snapshot.id, result))
      }
    }
  }
}

function archiveVideoRecord(stage, video, reason, actor, { commentsRetained = false } = {}) {
  const archived = Array.isArray(stage.archivedVideos) ? stage.archivedVideos : []
  if (archived.some(entry => entry.id === video.id)) return
  const version = videoVersion(stage, video)
  const preservedReview = video.review
    ? (reason === 'deleted'
      // 主动删除时将原审核记录保存在 reviewHistory，不触发 isArchivedApproval 误当作仍有效的通过版
      ? { reviewHistory: structuredClone(video.review) }
      : { review: structuredClone(video.review) })
    : {}
  archived.push({
    id: video.id,
    version,
    name: video.name,
    extension: video.extension,
    size: video.size,
    createdAt: video.createdAt,
    ...(video.uploadedBy ? { uploadedBy: { id: video.uploadedBy.id, name: video.uploadedBy.name } } : {}),
    hasComments: commentsRetained ? Boolean(video.hasComments) : false,
    commentsRetained,
    archivedAt: new Date().toISOString(),
    reason,
    ...(video.selfReviews?.length ? { selfReviews: structuredClone(video.selfReviews) } : {}),
    ...preservedReview,
    ...(actor ? { archivedBy: { id: actor.id, name: actor.name } } : {}),
  })
  stage.archivedVideos = archived.slice(-60)
}

export function reopenLinkedRework(data, stage, video, { force = false } = {}) {
  if (!force && video.review?.status !== 'submitted') return
  for (const candidate of data.stages) {
    if (candidate.projectId !== stage.projectId) continue
    for (const previous of candidate.videos || []) {
      const rework = previous.review?.rework
      if (rework?.state !== 'resubmitted' || rework.resubmittedVideoId !== video.id) continue
      rework.state = 'open'
      delete rework.resubmittedVideoId
    }
  }
}

export function getReviewStage(data, id) {
  const stage = validId(id) && data.stages.find(row => row.id === id)
  if (!stage || (!reviewKinds.includes(stage.kind) && !stage.videos?.length && !stage.archivedVideos?.length)) {
    fail('找不到这个视频节点', 404)
  }
  return stage
}

function videoPath(stageId, videoId, extension) {
  if (!validId(stageId) || !validId(videoId) || !Object.hasOwn(videoTypes, extension)) fail('视频标识无效')
  return storagePrefix + 'review-videos/' + stageId + '/' + videoId + '.' + extension
}

function descriptor(input) {
  const raw = typeof input.name === 'string' ? input.name.trim() : ''
  const dotIndex = raw.lastIndexOf('.')
  const extension = dotIndex > 0 ? raw.slice(dotIndex + 1).toLowerCase() : ''
  const type = videoTypes[extension]
  if (!raw || !type) fail('请选择 MP4、MOV、M4V、WebM、MKV 或 AVI 视频')
  const maxBase = Math.max(1, 180 - extension.length - 1)
  const base = raw.slice(0, dotIndex).trim().slice(0, maxBase) || 'video'
  const name = `${base}.${extension}`
  const size = Number(input.size)
  if (!Number.isSafeInteger(size) || size <= 0 || size > videoLimit) fail('视频不能超过 1 GB')
  return { name, type, extension, size }
}

async function loadActiveTosUploads(forWrite = false) {
  const loaded = await readJson(tosUploadsStoreKey(), () => ({ items: [] }), forWrite)
  const now = Date.now()
  loaded.data.items = (loaded.data.items || []).filter(entry =>
    entry && entry.createdAt && (now - Date.parse(entry.createdAt)) < resumeLifetime
  )
  return loaded
}

export async function beginVideo(data, input, actor) {
  const stage = getReviewStage(data, input.stageId)
  const video = descriptor(input)
  if (!cloud && isTosEnabled()) {
    if (input.accountId && input.accountId !== actor.id) fail('账号已切换，请用原上传账号继续', 403)
    if (video.size <= tosMultipartThreshold) {
      const id = randomUUID()
      const rawKey = tosRawVideoKey(stage.id, id, video.extension)
      return {
        id,
        pathname: rawKey,
        rawKey,
        type: video.type,
        driver: 'volc-tos',
        uploadMode: 'single',
        uploadUrl: presignPutUrl(rawKey, { expiresIn: 3600 }),
      }
    }

    // 大视频（> 8MB）走 S3 V4 分片直传 + 24 小时云端断点续传
    const fileDigest = typeof input.fileDigest === 'string' && /^[a-f0-9]{64}$/.test(input.fileDigest)
      ? input.fileDigest : null
    let sessionEntry = null
    let uploadedParts = []
    const existingStore = (await loadActiveTosUploads(false)).data
    const candidates = existingStore.items.filter(item =>
      item.actorId === actor.id &&
      item.stageId === stage.id &&
      item.extension === video.extension &&
      item.size === video.size &&
      item.partSize === partSize &&
      (fileDigest ? item.fileDigest === fileDigest : !item.fileDigest && input.checkpoint?.id === item.id) &&
      (!input.checkpoint?.uploadId || input.checkpoint.uploadId === item.uploadId) &&
      (input.checkpoint?.id ? item.id === input.checkpoint.id : item.name === video.name)
    )
    for (const candidate of candidates) {
      const parts = await listUploadedParts(candidate.rawKey, candidate.uploadId).catch(() => [])
      if (parts.length > 0 || input.checkpoint?.id === candidate.id) {
        sessionEntry = candidate
        uploadedParts = parts
        break
      }
    }

    if (!sessionEntry) {
      const id = randomUUID()
      const rawKey = tosRawVideoKey(stage.id, id, video.extension)
      const { uploadId } = await initiateMultipartUpload(rawKey, video.type)
      sessionEntry = {
        id,
        uploadId,
        rawKey,
        actorId: actor.id,
        stageId: stage.id,
        name: video.name,
        extension: video.extension,
        size: video.size,
        fileDigest,
        partSize,
        createdAt: new Date().toISOString(),
      }
      await runTosUploadStoreWrite(async () => {
        const latest = await loadActiveTosUploads(true)
        latest.data.items.push(sessionEntry)
        await writeJson(tosUploadsStoreKey(), latest.data, latest.etag)
      })
    }

    const totalParts = Math.ceil(video.size / partSize)
    const partUrls = {}
    for (let pn = 1; pn <= totalParts; pn++) {
      partUrls[pn] = presignUploadPartUrl(sessionEntry.rawKey, {
        uploadId: sessionEntry.uploadId,
        partNumber: pn,
        expiresIn: 3600,
      })
    }

    return {
      id: sessionEntry.id,
      pathname: sessionEntry.rawKey,
      rawKey: sessionEntry.rawKey,
      type: video.type,
      driver: 'volc-tos',
      uploadMode: 'multipart',
      uploadId: sessionEntry.uploadId,
      fileDigest,
      partSize,
      totalParts,
      uploadedParts,
      partUrls,
    }
  }

  const id = randomUUID()
  const pathname = videoPath(stage.id, id, video.extension)
  if (!cloud) {
    const target = { id, pathname, type: video.type, local: true, partSize }
    if (input.resumable) {
      if (input.accountId && input.accountId !== actor.id) fail('账号已切换，请用原上传账号继续', 403)
      target.initialPartSize = 2 * 1024 * 1024
      target.minPartSize = 512 * 1024
      target.maxPartSize = maxPartSize
      target.resumes = await resumeCandidates(actor, stage.id, video, input.checkpoint)
    }
    return target
  }
  const token = await generateClientTokenFromReadWriteToken({
    pathname,
    allowedContentTypes: [video.type],
    maximumSizeInBytes: video.size,
    validUntil: Date.now() + 60 * 60 * 1000,
    addRandomSuffix: false,
    allowOverwrite: false,
  })
  return { id, pathname, type: video.type, token }
}

export async function commitVideo(data, input, actor) {
  const stage = getReviewStage(data, input.stageId)
  if (stage.videos?.some(video => video.id === input.videoId)) return false
  const file = descriptor(input)
  const useTos = !cloud && isTosEnabled()
  const rawKey = useTos ? tosRawVideoKey(stage.id, input.videoId, file.extension) : ''
  const smoothKey = useTos ? tosSmoothVideoKey(stage.id, input.videoId) : ''
  const pathname = useTos ? rawKey : videoPath(stage.id, input.videoId, file.extension)
  const dataDir = getDataDirectory()
  const finalTarget = join(dataDir, pathname)
  const partial = !cloud && !useTos && input.resumable && partialVideo(actor, stage.id, input.videoId, file.extension, file.size)
  let uploaded
  let fromPartial = false
  try {
    if (cloud) {
      uploaded = await videoStorage.statMedia(pathname)
    } else if (useTos) {
      uploaded = await headObject(rawKey)
      if (!uploaded) {
        const storedSession = (await loadActiveTosUploads(false)).data.items.find(s => s.id === input.videoId)
        const uploadId = input.uploadId || storedSession?.uploadId
        if (uploadId) {
          let parts = Array.isArray(input.parts) && input.parts.length && input.parts.every(p => p?.partNumber && p?.etag)
            ? input.parts
            : await listUploadedParts(rawKey, uploadId)
          if (!parts.length) fail('视频分片还未上传完成，请重试')
          await completeMultipartUpload(rawKey, uploadId, parts)
          await runTosUploadStoreWrite(async () => {
            const latest = await loadActiveTosUploads(true)
            latest.data.items = latest.data.items.filter(s => s.id !== input.videoId)
            await writeJson(tosUploadsStoreKey(), latest.data, latest.etag)
          }).catch(() => {})
          uploaded = await headObject(rawKey)
        }
      }
      if (!uploaded) fail('视频还未上传完成，请重试')
    } else if (partial) {
      try {
        uploaded = await stat(partial)
        fromPartial = true
      } catch (err) {
        if (err.code !== 'ENOENT') throw err
        // 若前一次提交已移动文件但保存 workbench.json 失败，回退读取正式目录文件，确保重试幂等
        uploaded = await stat(finalTarget)
      }
    } else {
      uploaded = await stat(finalTarget)
    }
  } catch (error) {
    if (error.status) throw error
    if (error instanceof BlobNotFoundError || error.code === 'ENOENT') fail('视频还未上传完成，请重试')
    throw error
  }
  if (uploaded.size !== file.size || (cloud && uploaded.contentType !== file.type)) fail('视频信息不匹配，请重新上传')
  if (stage.videos?.length > maxVideosPerStage) fail('历史版本数量超出限制，请先手动整理版本', 422)
  const replaced = stage.videos?.length === maxVideosPerStage ? stage.videos[0] : null
  if (replaced && replaced.id !== input.replaceVideoId) {
    throw Object.assign(new Error('版本列表已更新。' + videoReplacementPrompt(replaced)), {
      status: 409, code: 'VIDEO_REPLACEMENT_REQUIRED', replaceVideoId: replaced.id,
    })
  }
  if (fromPartial) {
    await mkdir(dirname(finalTarget), { recursive: true, mode: 0o700 })
    await rename(partial, finalTarget)
  }
  if (!cloud) {
    upsertMediaObject({
      objectKey: useTos ? rawKey : pathname,
      category: 'review-raw',
      ownerId: actor?.id || '',
      sizeBytes: file.size,
      createdAt: new Date().toISOString(),
    })
  }

  const nowIso = new Date().toISOString()
  const version = assignNextStageVersion(stage)

  // 同一作者在自审或全员修改期间换片，保留已做的自审。终审退回或通过后重新开始。
  const previous = stage.videos?.at(-1)
  const keepRounds = previous?.selfReviews?.length && actor?.id &&
    reviewAuthorId(previous, stage) === actor.id &&
    (!previous.review || previous.review.status === 'submitted')

  // C1：同阶段上传新版本后，自动将旧版的「待审核」状态关闭为「已被新版替代」，防止对旧版下矛盾结论
  for (const prev of stage.videos || []) {
    if (prev.review?.status === 'submitted') {
      reopenLinkedRework(data, stage, prev)
      prev.review = {
        ...prev.review,
        status: 'superseded',
        supersededAt: nowIso,
        supersededByVideoId: input.videoId,
        supersededByVersion: version,
      }
    }
  }

  // 若该阶段此前已完成，上传未审新版本后阶段状态回到进行中，保持三表一致
  if (stage.status === '已完成') {
    stage.status = '进行中'
  }

  cancelledVideoIds.delete(input.videoId)
  stage.videos = [...(stage.videos || []), {
    id: input.videoId,
    version,
    name: file.name,
    extension: file.extension,
    size: file.size,
    createdAt: nowIso,
    sopVersion: 'team-sop-v1',
    ...(keepRounds ? { selfReviews: previous.selfReviews } : {}),
    hasComments: false,
    ...(useTos ? { storageDriver: 'volc-tos', rawKey, smoothKey } : {}),
    ...(!cloud ? { playbackState: 'processing' } : {}),
  }]
  if (replaced) {
    stage.videos.shift()
    reopenLinkedRework(data, stage, replaced, { force: true })
    archiveVideoRecord(stage, replaced, 'exceeded_limit', actor)
  }
  invalidateStorageStatsCache()
  // 调用方在 workbench.json 持久化成功后再清理被顶掉的旧视频大文件
  return { replaced }
}

export async function deleteVideo(data, input, actor, { deferFileRemoval = false } = {}) {
  const stage = getReviewStage(data, input.stageId)
  const index = (stage.videos || []).findIndex(entry => entry.id === input.videoId)
  if (index < 0) fail('找不到这版视频', 404)
  // 固化已有版本的版本号，确保删除中间或早期版本后剩余版本的 V 号绝不漂移
  ;(stage.videos || []).forEach((entry, idx) => {
    if (!Number.isInteger(entry.version) || entry.version <= 0) entry.version = idx + 1
  })
  stage.nextVideoVersion = Math.max(
    Number(stage.nextVideoVersion) || 0,
    ...stage.videos.map(v => v.version || 0),
    ...(stage.archivedVideos || []).map(v => Number(v.version) || 0),
  )
  const [removed] = stage.videos.splice(index, 1)
  const hasNewerHandled = stage.videos.some(v => ['submitted', 'approved'].includes(v.review?.status))
  if (!hasNewerHandled) {
    reopenLinkedRework(data, stage, removed, { force: true })
  }
  archiveVideoRecord(stage, removed, 'deleted', actor)
  const hasApprovedLeft = stage.videos.some(v => v.review?.status === 'approved') ||
    (stage.archivedVideos || []).some(v => v.reason === 'auto_cleanup_3d' && v.review?.status === 'approved')
  if (stage.status === '已完成' && !hasApprovedLeft) {
    stage.status = stage.videos.length ? '进行中' : '未开始'
  }
  if (!deferFileRemoval) {
    await removeVideoFiles(stage.id, removed)
  }
  return removed
}

export async function acceptLocalVideo(data, request, query, actor) {
  const stage = getReviewStage(data, query.get('stage'))
  const extension = query.get('ext')
  const videoId = query.get('video')
  const pathname = videoPath(stage.id, videoId, extension)
  if (stage.videos?.some(video => video.id === videoId)) fail('该版本已上传，请刷新查看', 409)
  const size = Number(request.headers['content-length'])
  if (request.headers['content-type'] !== videoTypes[extension] || !Number.isSafeInteger(size) || size < 1 || size > videoLimit) fail('视频格式或大小无效')
  const dataDir = getDataDirectory()
  const target = join(dataDir, pathname)
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  const range = request.headers['content-range']
  if (range !== undefined) {
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range)
    if (!match) fail('视频分段范围无效')
    const [, start, end, total] = match.map(Number)
    const resumable = query.get('resume') === '1'
    if (total > videoLimit || end >= total || end - start + 1 !== size || size > (resumable ? maxPartSize : partSize)) fail('视频分段大小无效')
    const partial = partialVideo(actor, stage.id, videoId, extension, total)
    if (start === 0) await mkdir(uploadDirectory(), { recursive: true, mode: 0o700 })
    else {
      const saved = await stat(partial).catch(error => {
        if (error.code === 'ENOENT') fail('上传进度已失效，请重新选择视频', 409)
        throw error
      })
      if (resumable ? saved.size !== start : saved.size < start || saved.size > end + 1) fail('视频分段顺序不正确', 409)
    }
    const previous = activeParts.get(partial)
    if (previous) {
      previous.destroy()
      fail('正在切换上传连接，请重新核对断点', 409)
    }
    activeParts.set(partial, request)
    try {
      await pipeline(request, createWriteStream(partial, { flags: start ? 'r+' : 'w', start, mode: 0o600 }))
    } finally {
      activeParts.delete(partial)
    }
    if ((await stat(partial)).size !== end + 1) fail('该段未上传完整')
    invalidateStorageStatsCache()
    if (end + 1 !== total) return false
    if (!resumable) await rename(partial, target)
    return true
  }
  const temporary = target + '.' + randomUUID() + '.tmp'
  let received = 0
  const limiter = new Transform({ transform(chunk, encoding, callback) {
    received += chunk.length
    if (received > size) return callback(new Error('视频超过已声明大小'))
    callback(null, chunk)
  } })
  try {
    await pipeline(request, limiter, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }))
    if (received !== size) fail('视频上传未完成')
    await rename(temporary, target)
    invalidateStorageStatsCache()
    return true
  } finally {
    await unlink(temporary).catch(() => {})
  }
}

export function syncVideoCompletion(stage, videoId, completed, now = Date.now()) {
  const video = stage?.videos?.find(entry => entry.id === videoId)
  if (!video) return false
  const syncLedgerExpiry = expireAfterAt => {
    if (cloud) return
    const rawKey = video.rawKey || (stage?.id && video.extension ? videoPath(stage.id, video.id, video.extension) : '')
    const smoothKey = video.smoothKey || (stage?.id ? playbackPath(stage.id, video.id) : '')
    if (rawKey) {
      upsertMediaObject({
        objectKey: rawKey,
        category: 'review-raw',
        ownerId: video.uploadedBy?.id || '',
        sizeBytes: video.size || 0,
        expireAfterAt,
      })
    }
    if (smoothKey && video.playbackState === 'ready') {
      upsertMediaObject({
        objectKey: smoothKey,
        category: 'review-smooth',
        ownerId: video.uploadedBy?.id || '',
        expireAfterAt,
      })
    }
  }
  if (completed) {
    const approval = video.review?.status === 'approved' ? video.review.decidedAt || '' : ''
    if (video.completedAt && video.cleanupAt && approval <= video.completedAt) return false
    const completedAt = new Date(now).toISOString()
    video.completedAt = completedAt
    video.cleanupAt = new Date(now + reviewCleanupMs()).toISOString()
    syncLedgerExpiry(video.cleanupAt)
    return true
  }
  if (!video.completedAt && !video.cleanupAt) return false
  delete video.completedAt
  delete video.cleanupAt
  syncLedgerExpiry('')
  return true
}

function isStrictlyLaterSameStageVersion(stage, laterRecord, targetVideo) {
  if (!laterRecord || !targetVideo || laterRecord.id === targetVideo.id) return false
  const targetCreatedMs = Date.parse(targetVideo.createdAt || '')
  const laterCreatedMs = Date.parse(laterRecord.createdAt || '')
  if (Number.isFinite(targetCreatedMs) && Number.isFinite(laterCreatedMs) && laterCreatedMs < targetCreatedMs) {
    return false
  }
  const laterDecidedMs = Date.parse(laterRecord.review?.decidedAt || '')
  if (Number.isFinite(targetCreatedMs) && Number.isFinite(laterDecidedMs) && laterDecidedMs < targetCreatedMs) {
    return false
  }
  const hasExplicitVersions = Number.isInteger(laterRecord.version) && laterRecord.version > 0 &&
    Number.isInteger(targetVideo.version) && targetVideo.version > 0
  if (hasExplicitVersions) {
    return laterRecord.version > targetVideo.version
  }
  const activeList = stage?.videos || []
  const laterIdx = activeList.findIndex(entry => entry.id === laterRecord.id)
  const targetIdx = activeList.findIndex(entry => entry.id === targetVideo.id)
  if (laterIdx >= 0 && targetIdx >= 0) {
    return laterIdx > targetIdx
  }
  const archivedVer = Number(laterRecord.version) || 0
  const myVer = Number.isInteger(targetVideo.version) && targetVideo.version > 0 ? targetVideo.version : 0
  if (archivedVer > 0 && myVer > 0) {
    return archivedVer > myVer
  }
  return Number.isFinite(targetCreatedMs) && Number.isFinite(laterCreatedMs) && laterCreatedMs > targetCreatedMs
}

function hasEnteredDraftReviewFlow(draftVideo) {
  const status = draftVideo?.review?.status
  if (status === 'superseded' || status === 'approved') return true
  if (status === 'changes_requested' && draftVideo.review?.rework?.state !== 'open') return true
  return false
}

function isModApprovedAfterDraft(modRecord, draftVideo) {
  if (!modRecord || modRecord.review?.status !== 'approved' || !draftVideo) return false
  const draftCreatedMs = Date.parse(draftVideo.createdAt || '')
  const modCreatedMs = Date.parse(modRecord.createdAt || '')
  const modDecidedMs = Date.parse(modRecord.review?.decidedAt || '')

  // 硬性时间先后：修改版自身的上传时间绝不能早于该版初稿的上传时间（防止“旧修改版在晚上传的新初稿之后才点通过”误删新初稿）
  if (Number.isFinite(draftCreatedMs) && Number.isFinite(modCreatedMs) && modCreatedMs < draftCreatedMs) {
    return false
  }
  if (Number.isFinite(draftCreatedMs) && Number.isFinite(modDecidedMs) && modDecidedMs < draftCreatedMs) {
    return false
  }

  // 若初稿的返修单明确指向这一版过审修改稿（且返修单已闭合），因果关系直接成立
  if (draftVideo.review?.rework?.resubmittedVideoId &&
      draftVideo.review.rework.resubmittedVideoId === modRecord.id &&
      draftVideo.review.rework.state !== 'open') {
    return true
  }

  // 多轮修改间接覆盖时，要求修改版的上传创建时间严格晚于初稿创建时间
  return Number.isFinite(draftCreatedMs) && Number.isFinite(modCreatedMs) && modCreatedMs > draftCreatedMs
}

// C2：本版或同阶段/前序初稿的后续版本审核通过后，才启动 3 天自动清理倒计时
// 严格校验因果链、版本与上传时间先后：未提审且无后续已审版本的初稿绝不因「视频修改」过审而被跨阶段误删。
export function isVideoEligibleForApprovalCleanup(data, stage, video) {
  if (!stage || !video) return false
  if (video.review?.status === 'approved') return true
  if (video.review?.status === 'submitted' || video.review?.rework?.state === 'open') return false

  const sameStageHasLaterApproved = (stage.videos || []).some(other =>
    other.review?.status === 'approved' &&
    isStrictlyLaterSameStageVersion(stage, other, video)
  ) || (stage.archivedVideos || []).some(arch =>
    arch.reason === 'auto_cleanup_3d' &&
    arch.review?.status === 'approved' &&
    isStrictlyLaterSameStageVersion(stage, arch, video)
  )
  if (sameStageHasLaterApproved) return true

  if (stage.kind === '视频初稿' && Array.isArray(data?.stages)) {
    const modStages = data.stages.filter(s => s.projectId === stage.projectId && s.kind === '视频修改')
    const approvedMods = modStages.flatMap(s => [
      ...(s.videos || []).filter(v => v.review?.status === 'approved'),
      ...(s.archivedVideos || []).filter(v => v.reason === 'auto_cleanup_3d' && v.review?.status === 'approved'),
    ])
    if (!approvedMods.length) return false

    // 情况 A：本版初稿自身已经历过提审（退回并已提交修改，或被同阶段后续版替代），且存在上传于本初稿之后的过审修改版
    if (hasEnteredDraftReviewFlow(video) && approvedMods.some(mod => isModApprovedAfterDraft(mod, video))) {
      return true
    }

    // 情况 B：本版初稿是未提审的早期废稿，但同阶段在它之后已有更新的初稿进入了审核链并被后续过审修改版覆盖
    const laterReviewedDrafts = (stage.videos || []).filter(other =>
      isStrictlyLaterSameStageVersion(stage, other, video) && hasEnteredDraftReviewFlow(other)
    )
    if (laterReviewedDrafts.some(laterDraft => approvedMods.some(mod => isModApprovedAfterDraft(mod, laterDraft)))) {
      return true
    }
  }
  return false
}

export function syncApprovedStageCleanups(data, stage, approvedVideo, now = Date.now()) {
  let changed = syncVideoCompletion(stage, approvedVideo.id, true, now)
  const relatedStages = Array.isArray(data?.stages)
    ? data.stages.filter(s => s.projectId === stage.projectId && (s.id === stage.id || (stage.kind === '视频修改' && s.kind === '视频初稿')))
    : [stage]
  for (const st of relatedStages) {
    for (const candidate of st.videos || []) {
      if (candidate.id === approvedVideo.id) continue
      if (candidate.review?.status === 'submitted' || candidate.review?.rework?.state === 'open') continue
      if (!isVideoEligibleForApprovalCleanup(data, st, candidate)) continue
      if (!candidate.cleanupAt) {
        if (syncVideoCompletion(st, candidate.id, true, now)) changed = true
      }
    }
  }
  return changed
}

export async function cleanupExpiredReviewVideos(data, now = Date.now(), { deferFileRemoval = false } = {}) {
  if (!cloud) {
    const upDir = uploadDirectory()
    for (const name of await partialFiles()) {
      if (!name.endsWith('.part')) continue
      const path = join(upDir, name)
      try {
        if (now - (await stat(path)).mtimeMs > resumeLifetime) {
          await unlink(path).catch(() => {})
          invalidateStorageStatsCache()
        }
      } catch (err) {
        if (err.code !== 'ENOENT') throw err
      }
    }
    if (isTosEnabled()) {
      await runTosUploadStoreWrite(async () => {
        const loaded = await readJson(tosUploadsStoreKey(), () => ({ items: [] }), true)
        const expired = []
        const active = []
        for (const item of loaded.data.items || []) {
          if (!item?.createdAt || (now - Date.parse(item.createdAt)) >= resumeLifetime) expired.push(item)
          else active.push(item)
        }
        if (expired.length) {
          await Promise.all(expired.map(s => abortMultipartUpload(s.rawKey, s.uploadId).catch(() => {})))
          loaded.data.items = active
          await writeJson(tosUploadsStoreKey(), loaded.data, loaded.etag)
        }
      }).catch(() => {})
    }
  }
  let cleanedCount = 0
  let repairedCount = 0
  let failedCount = await retryCommentFileCleanup().catch(() => 1)
  const removals = []
  const pending = new Set((data.stages || []).flatMap(stage => Array.isArray(stage.videos)
    ? stage.videos.filter(video => video.review?.status === 'submitted').map(video => video.id) : []))
  for (const stage of data.stages || []) {
    if (!Array.isArray(stage.videos) || !stage.videos.length) continue
    stage.videos.forEach((entry, idx) => {
      if (!Number.isInteger(entry.version) || entry.version <= 0) entry.version = idx + 1
    })
    const kept = []
    for (const video of stage.videos) {
      const dueAt = video.cleanupAt ? Date.parse(video.cleanupAt) : NaN
      const rework = video.review?.rework
      if (pending.has(video.id) || rework?.state === 'open' || pending.has(rework?.resubmittedVideoId)) {
        kept.push(video)
        continue
      }
      // 安全护栏：任何不在审核流转中、且不符合过审清理资格的视频，即使残留了旧 cleanupAt 也绝不删除，并自动清除错误倒计时
      if ((video.cleanupAt || video.completedAt) && !isVideoEligibleForApprovalCleanup(data, stage, video)) {
        delete video.cleanupAt
        delete video.completedAt
        repairedCount++
        kept.push(video)
        continue
      }
      if (!Number.isFinite(dueAt) || dueAt > now) {
        kept.push(video)
        continue
      }
      const { data: comments } = await readJson(commentPath(video.id), emptyComments)
      if (comments.items.some(item => !item.resolved && (item.updatedAt || item.createdAt || '') >= (video.completedAt || ''))) {
        kept.push(video)
        continue
      }
      if (!deferFileRemoval) {
        // 先严格删除物理文件；若磁盘/对象存储删除失败则保留在 stage.videos，不标记为已清理，等待下次自动重试
        try {
          await removeVideoFiles(stage.id, video, { removeComments: true, strict: true })
        } catch {
          failedCount++
          kept.push(video)
          continue
        }
      } else {
        removals.push([stage.id, video])
      }
      video.hasComments = false
      archiveVideoRecord(stage, video, 'auto_cleanup_3d', null, { commentsRetained: false })
      cleanedCount++
    }
    stage.videos = kept
  }
  const removeFilesNow = async () => {
    if (removals.length) {
      await Promise.all(removals.map(([stageId, video]) => removeVideoFiles(stageId, video, { removeComments: true, strict: true })))
    }
  }
  if (!deferFileRemoval) {
    return { cleanedCount, repairedCount, failedCount }
  }
  return { cleanedCount, repairedCount, failedCount, removeFilesNow }
}

export function lookupVideo(data, stageId, videoId) {
  const stage = getReviewStage(data, stageId)
  const video = stage.videos?.find(entry => entry.id === videoId)
  if (!video) fail('找不到这版视频', 404)
  return { stage, video }
}

export function lookupVideoOrArchived(data, stageId, videoId) {
  const stage = getReviewStage(data, stageId)
  const active = stage.videos?.find(entry => entry.id === videoId)
  if (active) return { stage, video: active, archived: false }
  const archived = stage.archivedVideos?.find(entry => entry.id === videoId)
  if (archived) return { stage, video: archived, archived: true }
  fail('找不到这版视频', 404)
}

export async function sendVideo(data, request, response, query) {
  const { stage, video } = lookupVideo(data, query.get('stage'), query.get('video'))
  const download = query.get('download') === '1'
  const disposition = download ? downloadDisposition(video.name, 'review.' + video.extension) : ''
  const wantOriginal = download || query.get('quality') === 'original'
  const useTos = !cloud && isTosEnabled() && (video.storageDriver === 'volc-tos' || Boolean(video.rawKey))

  if (useTos) {
    const rawKey = video.rawKey || tosRawVideoKey(stage.id, video.id, video.extension)
    const smoothKey = video.smoothKey || tosSmoothVideoKey(stage.id, video.id)
    let chosenKey = rawKey
    let chosenType = videoTypes[video.extension] || 'video/mp4'
    if (!wantOriginal && video.playbackState === 'ready') {
      const smoothExists = await headObject(smoothKey).catch(() => null)
      if (smoothExists) {
        chosenKey = smoothKey
        chosenType = 'video/mp4'
      }
    }
    if (chosenKey === rawKey) {
      const rawExists = await headObject(rawKey).catch(() => null)
      if (!rawExists) fail('视频文件未找到或已到期清理', 404)
    }
    const signedUrl = presignGetUrl(chosenKey, {
      expiresIn: 3600,
      responseContentType: chosenType,
      responseContentDisposition: disposition,
    })
    if (query.get('urlOnly') === '1') {
      const body = JSON.stringify({
        url: signedUrl,
        quality: chosenKey === smoothKey ? 'smooth' : 'original',
        expiresIn: 3600,
      })
      response.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'private, no-store',
      })
      return response.end(request.method === 'HEAD' ? undefined : body)
    }
    response.writeHead(302, {
      Location: signedUrl,
      'Cache-Control': 'private, no-store',
      Vary: 'Cookie',
    })
    return response.end()
  }

  const dataDir = getDataDirectory()
  const rawPathname = videoPath(stage.id, video.id, video.extension)
  let path = join(dataDir, rawPathname)
  let contentType = videoTypes[video.extension] || 'video/mp4'
  let file
  if (!cloud && !wantOriginal) {
    const preview = join(dataDir, playbackPath(stage.id, video.id))
    try {
      file = await stat(preview)
      path = preview
      contentType = 'video/mp4'
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  return streamReviewFile(request, response, video, rawPathname, path, file, contentType, disposition)
}

async function streamReviewFile(request, response, media, rawPathname, path, file, contentType, disposition) {
  if (!cloud && !file) file = await stat(path)
  const size = cloud ? media.size : file.size
  const etag = !cloud && '"' + media.id + '-' + size + '-' + file.mtimeMs + '"'
  const cache = cloud ? { 'Cache-Control': 'private, no-store' } :
    { 'Cache-Control': 'private, no-cache', ETag: etag, Vary: 'Cookie' }
  if (etag && request.headers['if-none-match'] === etag) {
    response.writeHead(304, cache)
    return response.end()
  }
  const range = etag && request.headers['if-range'] && request.headers['if-range'] !== etag ? null : request.headers.range
  const bytes = /^bytes=(\d*)-(\d*)$/.exec(range || '')
  const start = bytes ? (bytes[1] ? Number(bytes[1]) : Math.max(0, size - Number(bytes[2]))) : 0
  const requestedEnd = bytes?.[1] && bytes[2] ? Math.min(size - 1, Number(bytes[2])) : size - 1
  const end = cloud && bytes ? Math.min(requestedEnd, start + 4 * 1024 * 1024 - 1) : requestedEnd
  if (range && (!bytes || (!bytes[1] && !bytes[2]) || start > end || start >= size)) {
    response.writeHead(416, { 'Content-Range': 'bytes */' + size })
    return response.end()
  }
  const headers = {
    'Content-Type': contentType, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1,
    ...cache, 'X-Content-Type-Options': 'nosniff',
    ...(disposition ? { 'Content-Disposition': disposition } : {}),
    ...(bytes ? { 'Content-Range': 'bytes ' + start + '-' + end + '/' + size } : {}),
  }
  if (request.method === 'HEAD') {
    response.writeHead(bytes ? 206 : 200, headers)
    return response.end()
  }
  if (cloud) {
    const controller = new AbortController()
    response.once('close', () => controller.abort())
    try {
      const result = await videoStorage.openCloudStream(rawPathname, {
        start, end, hasRange: Boolean(bytes), signal: controller.signal,
      })
      if (!result?.stream) fail('视频文件未找到', 404)
      if (bytes && !result.headers.get('content-range')) {
        await result.stream.cancel()
        fail('暂时无法定位视频进度，请重试', 502)
      }
      response.writeHead(bytes ? 206 : 200, headers)
      await pipeline(Readable.fromWeb(result.stream), response)
    } catch (error) {
      if (controller.signal.aborted || error.code === 'ERR_STREAM_PREMATURE_CLOSE') return
      throw error
    }
    return
  }
  response.writeHead(bytes ? 206 : 200, headers)
  try { await pipeline(videoStorage.openLocalStream(path, { start, end }), response) }
  catch (error) { if (error.code !== 'ERR_STREAM_PREMATURE_CLOSE') throw error }
}

const commentPath = id => storagePrefix + 'review-comments/' + id + '.json'

export async function readComments(data, stage, video) {
  lookupVideoOrArchived(data, stage, video)
  return (await readJson(commentPath(video), emptyComments)).data
}

async function removeCommentFiles(attachments) {
  if (!attachments.length) return
  const local = [], tosKeys = []
  for (const file of attachments) {
    const target = file.storageDriver === 'volc-tos' ? tosKeys : local
    target.push(commentFileKey(file))
  }
  await videoStorage.removeMedia(local, { tosKeys, throwOnError: true })
  invalidateStorageStatsCache()
}

const cleanupPrefix = storagePrefix + 'review-attachment-cleanup/'

async function deleteCommentWithFiles(path, comments, etag, files) {
  const key = cleanupPrefix + randomUUID() + '.json'
  const pending = files.map(({ id, storageDriver }) => ({ id, storageDriver }))
  // 本地和对象存储共用数据库，删除批注时原子记录待清理文件。云端独立存储只在删除失败时补记。
  if (cloud) await writeJson(path, comments, etag)
  else await writeJsonBatch([{ path, data: comments, etag }, { path: key, data: pending }])
  try {
    await removeCommentFiles(pending)
    if (!cloud) await deleteJson(key)
  } catch (error) {
    if (cloud) await writeJson(key, pending).catch(err => console.error('记录待清理批注附件失败', err))
    console.warn('批注已删除，附件将在下次清理时重试', error.message)
  }
}

async function retryCommentFileCleanup() {
  const keys = cloud
    ? (await list({ prefix: cleanupPrefix })).blobs.map(blob => blob.pathname)
    : await listJsonKeys(cleanupPrefix)
  let failed = 0
  for (const key of keys) {
    try {
      const { data } = await readJson(key, () => [])
      await removeCommentFiles(data)
      await deleteJson(key)
    } catch { failed++ }
  }
  return failed
}

// 先写附件再排队提交批注，避免上传期间占用工作台写队列。仅已提交的批注能读取附件。
export async function uploadCommentFiles(data, input, files, actor, save) {
  lookupVideo(data, input.stageId, input.videoId)
  const attachments = []
  let committed = false
  try {
    for (const file of files) {
      attachments.push(await storeCommentFile(file, input, actor, videoStorage.driver))
    }
    invalidateStorageStatsCache()
    return await save(attachments, () => { committed = true })
  } finally {
    if (!committed) await removeCommentFiles(attachments)
  }
}

export async function sendCommentFile(data, request, response, query) {
  const { video } = lookupVideo(data, query.get('stage'), query.get('video'))
  const { data: comments } = await readJson(commentPath(video.id), emptyComments)
  const attachment = comments.items.flatMap(item => item.attachments || []).find(file => file.id === query.get('commentFile'))
  if (!attachment) fail('找不到该批注附件', 404)
  const key = commentFileKey(attachment)
  const disposition = query.get('download') === '1'
    ? downloadDisposition(attachment.name, 'attachment.' + attachment.id.split('.').pop()) : ''
  if (attachment.storageDriver === 'volc-tos') {
    if (!isTosEnabled()) fail('附件存储暂时不可用', 503)
    const url = presignGetUrl(key, { responseContentType: attachment.type, responseContentDisposition: disposition })
    response.writeHead(302, { Location: url, 'Cache-Control': 'private, no-store', Vary: 'Cookie' })
    return response.end()
  }
  return streamReviewFile(request, response, attachment, key, join(getDataDirectory(), key), null, attachment.type, disposition)
}

function formatCsvTimecode(seconds) {
  const hundredths = Math.max(0, Math.floor((seconds || 0) * 100))
  const remaining = Math.floor(hundredths / 100)
  const hours = Math.floor(remaining / 3600)
  const pair = value => String(value).padStart(2, '0')
  return (hours ? pair(hours) + ':' : '') + pair(Math.floor(remaining / 60) % 60) + ':' + pair(remaining % 60) + '.' + pair(hundredths % 100)
}

function formatCsvDate(value) {
  return value ? new Date(value).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }) : ''
}

function describeHistoryItem(change) {
  const parts = []
  if (change.previousTime !== undefined) parts.push(`原时间 ${formatCsvTimecode(change.previousTime)}`)
  if (change.previousText !== undefined) parts.push(`原文「${change.previousText}」`)
  const action = parts.length
    ? `编辑了意见（${parts.join('，')}）`
    : (change.resolved ? '标为已修改' : '改回待修改')
  return `${formatCsvDate(change.at)} · ${change.by} ${action}`
}

export async function exportCommentsCsv(data, stageId, videoId, filter = 'all') {
  const { stage, video } = lookupVideoOrArchived(data, stageId, videoId)
  const project = data.projects?.find(p => p.id === stage.projectId)
  const comments = (await readJson(commentPath(videoId), emptyComments)).data
  const sorted = [...(comments.items || [])].sort((a, b) => a.time - b.time || (a.createdAt || '').localeCompare(b.createdAt || ''))
  const filtered = filter === 'open'
    ? sorted.filter(item => !item.resolved)
    : filter === 'resolved'
      ? sorted.filter(item => item.resolved)
      : sorted
  const csvCell = cell => '"' + String(cell ?? '').replaceAll('"', '""').replace(/^[=+@-]/, "'$&") + '"'
  const lines = [
    ['时间', '署名', '状态', '批注', '评论时间', '修改记录'],
    ...filtered.map(c => [
      formatCsvTimecode(c.time),
      c.author,
      c.resolved ? '已修改' : '待修改',
      reviewCommentText(c),
      formatCsvDate(c.createdAt),
      c.history?.map(describeHistoryItem).join('\n') || '',
    ]),
  ]
  const body = '\uFEFF' + lines.map(row => row.map(csvCell).join(',')).join('\r\n')
  const version = videoVersion(stage, video)
  const filterSuffix = filter === 'open' ? '-待修改' : filter === 'resolved' ? '-已修改' : ''
  const rawName = `${project?.name || '审片'}-${stage.kind}-第${version}版-批注${filterSuffix}.csv`
  const safeName = rawName.replace(/[\\/:*?"<>|]/g, '-')
  return { body, filename: safeName }
}

function checkedCommentTime(rawTime, video, explicitDuration) {
  const numeric = Number(rawTime)
  if (!Number.isFinite(numeric) || numeric < 0 || numeric > 86400) fail('批注时间无效')
  const maxDur = Number(explicitDuration) > 0 ? Number(explicitDuration) : (Number(video?.duration) > 0 ? Number(video.duration) : 0)
  if (maxDur > 0 && numeric > Math.ceil(maxDur * 100) / 100 + 0.25) {
    fail('批注时间不能超过视频总时长')
  }
  return Math.round(numeric * 100) / 100
}

export function updateComments(data, input, actor, attachments = [], onCommitted) {
  const { video } = lookupVideo(data, input.stageId, input.videoId)
  const path = commentPath(input.videoId)
  const update = async () => {
    const { data: comments, etag } = await readJson(path, emptyComments, true)
    const existing = comments.items.find(item => item.id === input.id)
    if (input.operation === 'add' && existing) return comments
    // 多人同时新增各自批注或 Agent 按 ID 批量回标状态时互不冲突；编辑/单条手工操作则校验防并发覆盖
    if (input.operation !== 'add' && input.operation !== 'batchStatus' && !input.skipRevisionCheck) {
      if (input.operation === 'edit' && input.expectedPreviousText !== undefined) {
        if (!existing) fail('这条批注已被删除', 409)
        if (existing.text !== input.expectedPreviousText ||
            (input.expectedPreviousTime !== undefined && Math.abs((existing.time || 0) - Number(input.expectedPreviousTime)) > 0.01)) {
          fail('这条批注刚刚已被他人修改，已刷新最新内容，请核对后再保存', 409)
        }
      } else if (input.revision !== comments.revision) {
        fail('批注已更新，请再提交一次', 409)
      }
    }
    const at = new Date().toISOString()
    const change = { at, by: actor.name, accountId: actor.id }
    if (input.operation === 'add' || input.operation === 'edit') {
      const text = typeof input.text === 'string' ? input.text.trim() : ''
      const hasFiles = input.operation === 'add' ? attachments.length : existing?.attachments?.length
      if ((!text && !hasFiles) || text.length > 4000) fail('请填写 4000 字以内的修改意见或添加附件')
      if (input.operation === 'edit') {
        if (!existing) fail('批注已找不到', 404)
        const nextTime = input.time !== undefined
          ? checkedCommentTime(input.time, video, input.duration)
          : existing.time
        const textChanged = existing.text !== text
        const timeChanged = Math.abs((existing.time || 0) - nextTime) >= 0.01
        if (!textChanged && !timeChanged) return comments
        existing.history ??= []
        existing.history.push({
          ...change,
          ...(textChanged ? { previousText: existing.text } : {}),
          ...(timeChanged ? { previousTime: existing.time } : {}),
        })
        existing.text = text
        existing.time = nextTime
      } else {
        if (comments.items.length >= 2000) fail('这版视频的批注数量已达上限')
        if (!validId(input.id)) fail('批注标识无效')
        const time = checkedCommentTime(input.time, video, input.duration)
        comments.items.push({
          id: input.id,
          text,
          ...(attachments.length ? { attachments } : {}),
          author: actor.name,
          accountId: actor.id,
          username: actor.username,
          time,
          resolved: false,
          createdAt: at,
        })
      }
    } else if (input.operation === 'status' && existing && typeof input.resolved === 'boolean') {
      if (existing.resolved === input.resolved) return comments
      existing.history ??= []
      existing.history.push({ ...change, resolved: input.resolved })
      existing.resolved = input.resolved
    } else if (input.operation === 'batchStatus' && typeof input.resolved === 'boolean') {
      const targetIds = Array.isArray(input.ids) ? input.ids.filter(Boolean) : (input.id ? [input.id] : [])
      const idSet = new Set(targetIds)
      const targets = input.allOpen
        ? comments.items.filter(item => Boolean(item.resolved) !== input.resolved)
        : comments.items.filter(item => idSet.has(item.id))
      if (!input.allOpen && !targets.length) fail('找不到指定的审片批注', 404)
      let touched = 0
      for (const item of targets) {
        if (Boolean(item.resolved) === input.resolved) continue
        item.history ??= []
        item.history.push({ ...change, resolved: input.resolved })
        item.resolved = input.resolved
        item.updatedBy = actor
        item.updatedAt = at
        touched++
      }
      if (!touched) return comments
      comments.revision++
      await writeJson(path, comments, etag)
      return comments
    } else if (input.operation === 'delete' && existing) {
      comments.items = comments.items.filter(item => item.id !== existing.id)
    } else fail('找不到该批注操作', 404)
    const changed = comments.items.find(item => item.id === input.id)
    if (changed) { changed.updatedBy = actor; changed.updatedAt = at }
    comments.revision++
    if (input.operation === 'delete' && existing.attachments?.length) {
      await deleteCommentWithFiles(path, comments, etag, existing.attachments)
    } else {
      await writeJson(path, comments, etag)
    }
    onCommitted?.()
    return comments
  }
  if (cloud) return update()
  const operation = localCommentWrites.then(update)
  localCommentWrites = operation.catch(() => {})
  return operation
}

function parseSubtitleTimestamp(raw = '') {
  const m = String(raw || '').trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{2})[,.](\d{1,3})$/)
  if (!m) return null
  const hours = Number(m[1] || 0)
  const mins = Number(m[2] || 0)
  const secs = Number(m[3] || 0)
  const ms = Number(String(m[4] || '0').padEnd(3, '0'))
  return hours * 3600 + mins * 60 + secs + ms / 1000
}

function cleanSubtitleLine(text = '') {
  return String(text || '')
    .replace(/\{\\[^}]*\}/g, '')
    .replace(/<\/?[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export function parseTranscriptInput(raw) {
  if (!raw) return []
  let list = raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return []
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed)
        list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.segments) ? parsed.segments : null)
      } catch {
        list = null
      }
    } else {
      list = null
    }
    if (!list) {
      // 解析 SRT / WebVTT 字幕格式
      const blocks = trimmed
        .replace(/^\uFEFF/, '')
        .replace(/^WEBVTT[^\n]*\n+/i, '')
        .replace(/\r\n/g, '\n')
        .split(/\n{2,}/)
      const parsedSrt = []
      for (const block of blocks) {
        const lines = block.split('\n').map(l => l.trim()).filter(Boolean)
        if (!lines.length) continue
        const arrowIdx = lines.findIndex(l => l.includes('-->'))
        if (arrowIdx < 0) continue
        const [startStr, endPart] = lines[arrowIdx].split('-->')
        const endStr = (endPart || '').trim().split(/\s+/)[0]
        const start = parseSubtitleTimestamp(startStr)
        const end = parseSubtitleTimestamp(endStr)
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue
        const text = cleanSubtitleLine(lines.slice(arrowIdx + 1).join(' '))
        if (!text) continue
        parsedSrt.push({
          start: Math.round(start * 100) / 100,
          end: Math.round(end * 100) / 100,
          text,
        })
      }
      return parsedSrt.sort((a, b) => a.start - b.start).slice(0, 5000)
    }
  }
  if (!Array.isArray(list)) return []
  return list
    .map(item => {
      if (!item || typeof item !== 'object') return null
      const start = Number(item.start)
      const end = Number(item.end)
      const text = cleanSubtitleLine(item.text)
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || !text) return null
      return {
        start: Math.round(start * 100) / 100,
        end: Math.round(end * 100) / 100,
        text: text.slice(0, 500),
      }
    })
    .filter(Boolean)
    .sort((a, b) => a.start - b.start)
    .slice(0, 5000)
}

export function findSpokenSegmentAt(segments, seconds) {
  if (!Array.isArray(segments) || !segments.length) return null
  const t = Math.max(0, Number(seconds) || 0)
  const exactIdx = segments.findIndex(seg => t >= seg.start && t < seg.end)
  if (exactIdx >= 0) return { index: exactIdx, ...segments[exactIdx] }
  // 暂停反应缓冲：说话刚结束 0.85 秒内仍命中刚才那句口播，方便一键复制
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i]
    if (t >= seg.end && t - seg.end <= 0.85) {
      return { index: i, ...seg }
    }
  }
  const upcomingIdx = segments.findIndex(seg => seg.start > t && seg.start - t <= 0.35)
  if (upcomingIdx >= 0) return { index: upcomingIdx, ...segments[upcomingIdx] }
  return null
}

function runTranscriptProcess(videoId, cmd, args, env, timeoutMs = 420000) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
    activeTranscripts.set(videoId, child)
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', chunk => {
      if (stdout.length < 2 * 1024 * 1024) stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', chunk => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8')
    })
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM') } catch {}
      rejectRun(Object.assign(new Error('transcript timeout'), { code: 'ETIMEDOUT' }))
    }, timeoutMs)
    child.on('error', err => {
      clearTimeout(timer)
      activeTranscripts.delete(videoId)
      rejectRun(err)
    })
    child.on('close', code => {
      clearTimeout(timer)
      activeTranscripts.delete(videoId)
      if (cancelledVideoIds.has(videoId)) {
        rejectRun(Object.assign(new Error('transcript cancelled'), { code: 'ECANCELLED' }))
      } else {
        resolveRun({ code: code ?? 1, stdout, stderr })
      }
    })
  })
}

async function persistTranscriptRecord(videoId, nextRecord, { preserveManual = true } = {}) {
  const path = transcriptPath(videoId)
  const loaded = await readJson(path, emptyTranscript, true)
  if (preserveManual && loaded.data?.source === 'manual' && loaded.data?.segments?.length) {
    return loaded.data
  }
  const merged = {
    status: nextRecord.status || 'empty',
    source: nextRecord.source || '',
    updatedAt: new Date().toISOString(),
    ...(nextRecord.updatedBy ? { updatedBy: nextRecord.updatedBy } : {}),
    segments: Array.isArray(nextRecord.segments) ? nextRecord.segments : [],
  }
  await writeJson(path, merged, loaded.etag)
  return merged
}

export async function prepareVideoTranscript(stageId, video) {
  if (cloud || process.env.WORKBENCH_DISABLE_TRANSCRIPT === '1') {
    return { status: 'unavailable', source: '', segments: [] }
  }
  if (!video?.id || cancelledVideoIds.has(video.id)) {
    return { status: 'cancelled', source: '', segments: [] }
  }

  const existing = (await readJson(transcriptPath(video.id), emptyTranscript)).data
  if (existing?.status === 'ready' || (existing?.source === 'manual' && existing.segments?.length)) {
    return existing
  }

  await persistTranscriptRecord(video.id, { status: 'processing', source: '', segments: [] })

  const useTos = isTosEnabled() && (video.storageDriver === 'volc-tos' || Boolean(video.rawKey))
  const rawKey = video.rawKey || tosRawVideoKey(stageId, video.id, video.extension)
  const smoothKey = video.smoothKey || tosSmoothVideoKey(stageId, video.id)
  const dataDir = getDataDirectory()
  const tempWorkDir = join(tmpdir(), `vf-transcript-${video.id}-${randomUUID()}`)
  const env = mediaEnv()

  try {
    await mkdir(tempWorkDir, { recursive: true, mode: 0o700 })
    let src = ''
    if (useTos) {
      const localMedia = join(tempWorkDir, `media.${video.extension}`)
      const pulledSmooth = video.playbackState === 'ready'
        ? await downloadObjectToFile(smoothKey, localMedia).catch(() => false)
        : false
      const pulled = pulledSmooth || await downloadObjectToFile(rawKey, localMedia).catch(() => false)
      if (!pulled) {
        return await persistTranscriptRecord(video.id, { status: 'empty', source: 'missing-media', segments: [] })
      }
      src = localMedia
    } else {
      const rawLocal = join(dataDir, videoPath(stageId, video.id, video.extension))
      const smoothLocal = join(dataDir, playbackPath(stageId, video.id))
      const hasRaw = await stat(rawLocal).then(() => true).catch(() => false)
      const hasSmooth = !hasRaw && await stat(smoothLocal).then(() => true).catch(() => false)
      if (!hasRaw && !hasSmooth) {
        return await persistTranscriptRecord(video.id, { status: 'empty', source: 'missing-media', segments: [] })
      }
      src = hasRaw ? rawLocal : smoothLocal
    }

    let probe
    try {
      const { stdout } = await runFile('ffprobe', [
        '-v', 'error',
        '-show_entries', 'stream=index,codec_type,codec_name',
        '-of', 'json', src,
      ], { encoding: 'utf8', timeout: 10000, env })
      probe = JSON.parse(stdout)
    } catch {
      return await persistTranscriptRecord(video.id, { status: 'empty', source: 'unprobeable', segments: [] })
    }

    const streams = Array.isArray(probe?.streams) ? probe.streams : []
    const subStream = streams.find(s =>
      s.codec_type === 'subtitle' &&
      ['subrip', 'srt', 'mov_text', 'ass', 'ssa', 'webvtt', 'text'].includes(String(s.codec_name || '').toLowerCase())
    )
    const audioStream = streams.find(s => s.codec_type === 'audio')

    if (subStream) {
      try {
        const subOut = await runTranscriptProcess(video.id, 'ffmpeg', [
          '-nostdin', '-v', 'error', '-i', src, '-map', `0:${subStream.index}`, '-f', 'srt', '-',
        ], env, 30000)
        if (subOut.code === 0 && subOut.stdout.trim()) {
          const subSegments = parseTranscriptInput(subOut.stdout)
          if (subSegments.length > 0) {
            return await persistTranscriptRecord(video.id, {
              status: 'ready',
              source: 'subtitle-track',
              segments: subSegments,
            })
          }
        }
      } catch {}
    }

    if (!audioStream) {
      return await persistTranscriptRecord(video.id, { status: 'empty', source: 'no-audio', segments: [] })
    }

    const wavPath = join(tempWorkDir, 'speech.wav')
    const wavOut = await runTranscriptProcess(video.id, 'ffmpeg', [
      '-nostdin', '-v', 'error', '-y', '-i', src,
      '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wavPath,
    ], env, 120000)
    if (wavOut.code !== 0 || !(await stat(wavPath).then(i => i.size > 256).catch(() => false))) {
      return await persistTranscriptRecord(video.id, { status: 'empty', source: 'no-audio', segments: [] })
    }

    const runners = [
      ['python3', [transcriptScriptPath, '--audio', wavPath], { ...env, WORKBENCH_OFFLINE_ASR: '1' }],
      ['uv', ['run', '--offline', '--with', 'faster-whisper', 'python3', transcriptScriptPath, '--audio', wavPath], { ...env, WORKBENCH_OFFLINE_ASR: '1' }],
    ]
    if (process.env.WORKBENCH_ALLOW_ONLINE_ASR === '1') {
      runners.push(['uv', ['run', '--with', 'faster-whisper', 'python3', transcriptScriptPath, '--audio', wavPath], env])
    }

    for (const [cmd, args, runnerEnv] of runners) {
      if (cancelledVideoIds.has(video.id)) return { status: 'cancelled', source: '', segments: [] }
      try {
        const res = await runTranscriptProcess(video.id, cmd, args, runnerEnv, 360000)
        const lastLine = res.stdout.trim().split('\n').filter(Boolean).at(-1) || ''
        if (lastLine.startsWith('{')) {
          const payload = JSON.parse(lastLine)
          if (payload.ok && Array.isArray(payload.segments)) {
            const cleaned = parseTranscriptInput(payload.segments)
            return await persistTranscriptRecord(video.id, {
              status: cleaned.length ? 'ready' : 'empty',
              source: payload.source || 'faster-whisper',
              segments: cleaned,
            })
          }
        }
      } catch (err) {
        if (err?.code === 'ECANCELLED') return { status: 'cancelled', source: '', segments: [] }
      }
    }

    return await persistTranscriptRecord(video.id, { status: 'unavailable', source: 'asr-unavailable', segments: [] })
  } finally {
    await rm(tempWorkDir, { recursive: true, force: true }).catch(() => {})
  }
}

export function enqueueVideoTranscript(stageId, video) {
  if (cloud || process.env.WORKBENCH_DISABLE_TRANSCRIPT === '1' || !video?.id) {
    return Promise.resolve(null)
  }
  if (inFlightTranscripts.has(video.id)) return transcriptQueue
  inFlightTranscripts.add(video.id)
  const snapshot = { ...video }
  const task = transcriptQueue.then(async () => {
    try {
      if (cancelledVideoIds.has(snapshot.id)) return null
      return await prepareVideoTranscript(stageId, snapshot)
    } finally {
      inFlightTranscripts.delete(snapshot.id)
    }
  })
  transcriptQueue = task.catch(() => {})
  return task
}

export async function readVideoTranscript(data, stageId, videoId, { autoEnqueue = false } = {}) {
  const { stage, video, archived } = lookupVideoOrArchived(data, stageId, videoId)
  const loaded = (await readJson(transcriptPath(videoId), emptyTranscript)).data
  if (loaded.status === 'none' && !archived && autoEnqueue && !cloud && process.env.WORKBENCH_DISABLE_TRANSCRIPT !== '1') {
    void enqueueVideoTranscript(stage.id, video)
    return { status: 'processing', source: '', updatedAt: '', segments: [] }
  }
  return loaded
}

export async function saveVideoTranscript(data, input, actor) {
  lookupVideo(data, input.stageId, input.videoId)
  if (input.clear === true) {
    return persistTranscriptRecord(input.videoId, {
      status: 'empty',
      source: 'manual',
      updatedBy: { id: actor.id, name: actor.name },
      segments: [],
    }, { preserveManual: false })
  }
  const rawPayload = input.segments ?? input.srt ?? input.text ?? ''
  const segments = parseTranscriptInput(rawPayload)
  if (!segments.length) fail('未识别到有效的时间轴口播，请提供 SRT/VTT 字幕或带 start/end/text 的分段数据')
  return persistTranscriptRecord(input.videoId, {
    status: 'ready',
    source: 'manual',
    updatedBy: { id: actor.id, name: actor.name },
    segments,
  }, { preserveManual: false })
}

export async function stageLocalVideoFileForCommit(stageId, localFilePath) {
  if (cloud) fail('云端无状态环境不支持直接读取本机磁盘路径，请通过分段上传接口提交', 400)
  if (!validId(stageId)) fail('视频阶段标识无效')
  const rawPath = typeof localFilePath === 'string' ? localFilePath.trim() : ''
  if (!rawPath) fail('请提供要上传的本地视频文件路径')
  const absPath = resolve(rawPath)
  const fileName = basename(absPath)
  const dotIdx = fileName.lastIndexOf('.')
  const extension = dotIdx > 0 ? fileName.slice(dotIdx + 1).toLowerCase() : ''
  const mimeType = videoTypes[extension]
  if (!mimeType) fail('仅支持上传 MP4、MOV、M4V、WebM、MKV 或 AVI 格式的视频文件')

  let info
  try {
    info = await stat(absPath)
  } catch (err) {
    if (err.code === 'ENOENT') fail(`找不到本地视频文件：${absPath}`, 404)
    throw err
  }
  if (!info.isFile()) fail('指定的路径不是有效的文件')
  if (info.size <= 0 || info.size > videoLimit) fail('视频文件大小必须在 1 字节到 1 GB 之间')

  const file = descriptor({ name: fileName, size: info.size })
  const videoId = randomUUID()
  if (isTosEnabled()) {
    const rawKey = tosRawVideoKey(stageId, videoId, file.extension)
    await uploadFileToObject(rawKey, absPath, file.type)
  } else {
    const dest = join(getDataDirectory(), videoPath(stageId, videoId, file.extension))
    await mkdir(dirname(dest), { recursive: true, mode: 0o700 })
    await copyFile(absPath, dest)
  }
  return {
    videoId,
    name: file.name,
    extension: file.extension,
    size: file.size,
  }
}
