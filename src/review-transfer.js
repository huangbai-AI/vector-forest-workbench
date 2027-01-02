import { findMatchingUpload, finishVideoUpload, uploadEstimate, uploadTosDirect, uploadVideoParts, videoDigest } from './review-upload.js'

const api = '/api/workbench'
const delays = [1000, 2000, 4000, 8000, 15000]
const disconnected = () => Object.assign(new Error('连接中断'), { reconnect:true })

// A lost Wi-Fi connection doesn't always fire onerror. Count idle time, not the
// total duration of a part, so a slow connection that is advancing can finish.
function request(signal, { action, input, query, body, type, range, progress, statusText }) {
  return new Promise((resolve,reject) => {
    if (signal.aborted) return reject(signal.reason)
    const xhr = new XMLHttpRequest()
    xhr.open(action ? 'POST' : 'PUT', action ? api : api+'?'+query)
    xhr.setRequestHeader('Content-Type', type || 'application/json')
    if (range) xhr.setRequestHeader('Content-Range', range)
    xhr.responseType = 'json'
    let timer, notice, sent = 0
    const abort = () => xhr.abort()
    function watch() {
      clearTimeout(timer)
      clearTimeout(notice)
      if (progress) notice = setTimeout(() => statusText('正在等待服务器响应，连续 15 秒无进度将自动重连…'), 5000)
      timer = setTimeout(abort, action ? 25000 : 15000)
    }
    if (progress) xhr.upload.onprogress = event => {
      if (event.loaded <= sent) return
      sent = event.loaded
      watch()
      progress(sent)
    }
    xhr.onloadend = () => {
      clearTimeout(timer)
      clearTimeout(notice)
      signal.removeEventListener('abort',abort)
      window.removeEventListener('offline',abort)
    }
    xhr.onerror = xhr.ontimeout = xhr.onabort = () => reject(signal.aborted ? signal.reason : disconnected())
    xhr.onload = () => {
      const {status,response} = xhr
      if (status === 408 || status === 429 || status >= 500 || (!action && status === 409)) return reject(disconnected())
      if (status >= 400) return reject(Object.assign(new Error(response?.error || '上传未完成'), {
        status, code:response?.code, replaceVideoId:response?.replaceVideoId,
      }))
      const valid = action === 'video.begin' ? response?.id : action === 'video.commit' ? response?.stages :
        status === 201 || (status === 200 && response?.complete === false)
      if (!valid) return reject(disconnected())
      resolve(response)
    }
    signal.addEventListener('abort',abort)
    window.addEventListener('offline',abort)
    watch()
    xhr.send(action ? JSON.stringify({ action,input }) : body)
  })
}

function waitForNetwork(signal, delay) {
  return new Promise((resolve,reject) => {
    const timer = setTimeout(wake,delay)
    function wake() {
      clearTimeout(timer)
      window.removeEventListener('online',wake)
      signal.removeEventListener('abort',wake)
      if (signal.aborted) reject(signal.reason)
      else resolve()
    }
    signal.addEventListener('abort',wake)
    window.addEventListener('online',wake)
  })
}

const megabytes = n => (n / 1000000).toFixed(1) + ' MB'

function putPresignedChunk(signal, { url, body, type, progress, statusText }) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', url)
    if (type) xhr.setRequestHeader('Content-Type', type)
    let timer, notice, sent = 0
    const abort = () => xhr.abort()
    function watch() {
      clearTimeout(timer)
      clearTimeout(notice)
      if (progress) notice = setTimeout(() => statusText('正在等待对象存储响应，连续 20 秒无进度将自动重连…'), 6000)
      timer = setTimeout(abort, 20000)
    }
    if (progress) xhr.upload.onprogress = event => {
      if (event.loaded <= sent) return
      sent = event.loaded
      watch()
      progress(sent)
    }
    xhr.onloadend = () => {
      clearTimeout(timer)
      clearTimeout(notice)
      signal.removeEventListener('abort', abort)
      window.removeEventListener('offline', abort)
    }
    xhr.onerror = xhr.ontimeout = xhr.onabort = () => reject(signal.aborted ? signal.reason : disconnected())
    xhr.onload = () => {
      if (xhr.status === 408 || xhr.status === 429 || xhr.status >= 500) return reject(disconnected())
      if (xhr.status >= 400) return reject(new Error(`直传对象存储失败（HTTP ${xhr.status}）`))
      const etag = xhr.getResponseHeader?.('ETag') || xhr.getResponseHeader?.('etag') || ''
      resolve({ etag })
    }
    signal.addEventListener('abort', abort)
    window.addEventListener('offline', abort)
    watch()
    xhr.send(body)
  })
}

async function sendFile(job, signal, progress, status) {
  const { file, descriptor, transfer } = job
  const checkpoint = transfer?.target?.driver === 'volc-tos'
    ? { id: descriptor.videoId, uploadId: transfer.target.uploadId, offset: transfer.offset }
    : (transfer?.target.resumes && { id:descriptor.videoId, offset:transfer.offset })
  // 只有超过云端单次上传上限的原片才需要跨会话匹配分片。
  if (file.size > 8 * 1024 * 1024 && !descriptor.fileDigest) {
    status('正在核对原片内容…')
    descriptor.fileDigest = await videoDigest(file, signal, percent => status('正在核对原片内容 ' + percent + '%'))
  }
  status('正在确认服务器进度…')
  const target = await request(signal, { action:'video.begin', input:{ ...descriptor, resumable:true, checkpoint } })
  if (target.driver === 'volc-tos') {
    descriptor.videoId = target.id
    const sameUpload = target.uploadId && transfer?.target?.uploadId === target.uploadId
    const prevParts = sameUpload ? (transfer.completedParts || []) : []
    if (!sameUpload && (!descriptor.fileDigest || target.fileDigest !== descriptor.fileDigest)) {
      target.uploadedParts = []
    }
    const reusedBytes = (target.uploadedParts || []).reduce((sum, p) => sum + (Number(p.size) || 0), 0)
    job.transfer = { file, target, offset: reusedBytes, completedParts: prevParts }
    const started = performance.now()
    const saved = reusedBytes > 0 ? '已复用云端分片 ' + megabytes(reusedBytes) : ''
    status(saved || '正在直传火山云上海存储桶…')
    const uploadedMeta = await uploadTosDirect(
      job.transfer,
      (url, body, type, onChunkProgress) => putPresignedChunk(signal, { url, body, type, progress: onChunkProgress, statusText: status }),
      (percent, sent) => {
        progress(percent)
        const rate = uploadEstimate(Math.max(0, sent - reusedBytes), file.size - sent, performance.now() - started)
        const amount = megabytes(sent) + ' / ' + megabytes(file.size)
        status([saved, amount, rate].filter(Boolean).join(' · '))
      },
    )
    if (uploadedMeta.uploadId) descriptor.uploadId = uploadedMeta.uploadId
    if (uploadedMeta.parts?.length) descriptor.parts = uploadedMeta.parts
    return
  }
  if (!target.local) {
    const { put } = await import('@vercel/blob/client')
    try {
      await put(target.pathname, file, {
        access: 'private', token: target.token, contentType: target.type, multipart: file.size > 8 * 1024 * 1024,
        abortSignal: signal, onUploadProgress: ({ percentage }) => progress(Math.round(percentage)),
      })
    } catch (error) {
      if (signal.aborted || error?.status === 401 || error?.status === 403) throw error
      throw disconnected()
    }
    descriptor.videoId = target.id
    return
  }

  let resumed
  if (target.resumes?.length) {
    status('正在核对断点…')
    resumed = await findMatchingUpload(file,target.resumes,signal,percent => status('正在核对断点 ' + percent + '%'))
  }
  if (checkpoint?.offset && !resumed) throw new Error('原进度已过期或内容不一致，请重新选择原片。')
  descriptor.videoId = resumed?.id || target.id
  descriptor.resumable = Boolean(target.resumes)
  const initial = resumed?.offset || 0
  job.transfer = { file, target, offset:initial }
  const query = new URLSearchParams({
    upload:'1', stage:descriptor.stageId, video:descriptor.videoId, ext:file.name.split('.').at(-1).toLowerCase(),
  })
  if (descriptor.resumable) query.set('resume','1')
  const started = performance.now()
  const saved = initial ? '已复用 ' + megabytes(initial) : ''
  progress(Math.floor(initial * 100 / file.size))
  status(saved || '正在发送原片…')
  const send = (body,range,progress) => request(signal,{query,type:target.type,body,range,progress,statusText:status})
  await uploadVideoParts(job.transfer, send, (percent, sent) => {
    progress(percent)
    const rate = uploadEstimate(sent - initial, file.size - sent, performance.now() - started)
    const amount = megabytes(sent) + ' / ' + megabytes(file.size)
    status([saved, amount, rate].filter(Boolean).join(' · '))
  })
}

// Keep the same File through reconnects. After the final PUT only repeat the
// idempotent commit, including when its successful response was lost.
export async function runVideoUpload(job, signal, progress, status, confirmReplacement) {
  let failures = 0
  let lastOffset = job.transfer?.offset || 0
  for (;;) {
    try {
      if (!job.ready) {
        await sendFile(job,signal,progress,status)
        job.ready = true
      }
      progress(100)
      status('')
      return await finishVideoUpload(job.descriptor,
        input => request(signal,{action:'video.commit',input}), confirmReplacement)
    } catch (error) {
      if (signal.aborted || !error.reconnect) throw error
      const offset = job.transfer?.offset || 0
      if (offset > lastOffset) failures = 0
      lastOffset = offset
      if (failures === delays.length) throw new Error('暂时连不上工作台，网络恢复后请点「' + (job.ready ? '重试同步' : '继续上传') + '」。')
      progress(job.ready ? 100 : Math.floor(offset * 100 / job.file.size))
      const offline = !navigator.onLine
      status(offline ? '网络已断开，恢复后自动续传' : '连接中断，正在自动重连（' + (failures+1) + '/' + delays.length + '）')
      await waitForNetwork(signal, offline ? 60000 : delays[failures])
      failures++
    }
  }
}
