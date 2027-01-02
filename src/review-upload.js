import { createSHA256 } from 'hash-wasm'

function readBlock(chunk, signal) {
  if (!signal || typeof FileReader === 'undefined') return chunk.arrayBuffer()
  return new Promise((resolve,reject) => {
    const reader = new FileReader()
    const abort = () => reader.abort()
    const timer = setTimeout(abort,15000)
    signal.addEventListener('abort',abort)
    reader.onloadend = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort',abort)
      if (reader.result) resolve(reader.result)
      else reject(new Error('原片读取中断，请确认文件仍在本机并重新选择。'))
    }
    reader.readAsArrayBuffer(chunk)
  })
}

// The team desktop app also runs over HTTP, where crypto.subtle isn't available.
export async function videoDigest(file, signal, onCheck, start = 0, end = file.size) {
  const hash = await createSHA256()
  const block = 8 * 1024 * 1024
  for (let pos = start; pos < end; pos += block) {
    if (signal?.aborted) throw signal.reason
    const chunk = file.slice(pos, Math.min(pos + block, end))
    hash.update(new Uint8Array(await readBlock(chunk, signal)))
    onCheck?.(Math.round((pos + chunk.size) * 100 / end))
  }
  return hash.digest('hex')
}

export async function findMatchingUpload(file, candidates, signal, onCheck) {
  for (const candidate of candidates) {
    const digest = await videoDigest(file, signal, onCheck, candidate.start, candidate.offset)
    if (digest === candidate.digest) return candidate
  }
}

export function uploadEstimate(sent, remaining, elapsedMs) {
  if (elapsedMs < 1000 || sent <= 0 || remaining <= 0) return ''
  const rate = sent * 1000 / elapsedMs
  const seconds = Math.ceil(remaining / rate)
  const speed = rate >= 1000000 ? (rate / 1000000).toFixed(1) + ' MB/s' : Math.ceil(rate / 1000) + ' KB/s'
  const eta = seconds < 60 ? seconds + ' 秒' : Math.ceil(seconds / 60) + ' 分钟'
  return speed + ' · 剩余约 ' + eta
}

// Match the server's negotiated part size. Older team servers accept a single PUT.
export async function uploadVideoParts(transfer, send, onProgress) {
  const { file, target } = transfer
  let step = target.initialPartSize || target.partSize || file.size
  const useRange = target.resumes !== undefined || file.size > step
  while (transfer.offset < file.size) {
    const start = transfer.offset
    const end = Math.min(file.size, start + step)
    const range = useRange ? `bytes ${start}-${end - 1}/${file.size}` : ''
    const started = performance.now()
    await send(file.slice(start, end), range, loaded => {
      onProgress(Math.min(99, Math.floor((start + loaded) * 100 / file.size)), start + loaded)
    })
    transfer.offset = end
    if (target.maxPartSize) {
      const elapsed = performance.now() - started
      if (elapsed < 7000) step = Math.min(step * 2, target.maxPartSize)
      else if (elapsed > 16000) step = Math.max(Math.floor(step / 2), target.minPartSize || target.partSize)
    }
  }
}

// Direct upload to Volcengine Shanghai TOS via S3 V4 presigned single or multipart URLs.
export async function uploadTosDirect(transfer, putDirect, onProgress) {
  const { file, target } = transfer
  if (target.uploadMode === 'single') {
    await putDirect(target.uploadUrl, file, target.type, loaded => {
      onProgress(Math.min(99, Math.floor(loaded * 100 / file.size)), loaded)
    })
    transfer.offset = file.size
    return { parts: [] }
  }

  const partSize = target.partSize || (8 * 1024 * 1024)
  const totalParts = target.totalParts || Math.ceil(file.size / partSize)
  const completed = new Map()
  for (const p of target.uploadedParts || []) {
    if (p?.partNumber && p?.etag) completed.set(Number(p.partNumber), String(p.etag))
  }
  for (const p of transfer.completedParts || []) {
    if (p?.partNumber && p?.etag) completed.set(Number(p.partNumber), String(p.etag))
  }

  let uploadedBytes = 0
  for (let pn = 1; pn <= totalParts; pn++) {
    if (completed.has(pn)) {
      const start = (pn - 1) * partSize
      const end = Math.min(file.size, pn * partSize)
      uploadedBytes += (end - start)
    }
  }
  transfer.offset = uploadedBytes
  onProgress(Math.min(99, Math.floor(uploadedBytes * 100 / file.size)), uploadedBytes)

  for (let pn = 1; pn <= totalParts; pn++) {
    const start = (pn - 1) * partSize
    const end = Math.min(file.size, pn * partSize)
    if (completed.has(pn)) continue
    const url = target.partUrls?.[pn]
    if (!url) throw new Error(`缺少第 ${pn} 分片预签名上传地址`)
    const res = await putDirect(url, file.slice(start, end), target.type, loaded => {
      const totalLoaded = uploadedBytes + loaded
      onProgress(Math.min(99, Math.floor(totalLoaded * 100 / file.size)), totalLoaded)
    })
    if (res?.etag) {
      completed.set(pn, res.etag)
    }
    uploadedBytes += (end - start)
    transfer.offset = uploadedBytes
    transfer.completedParts = [...completed.entries()].map(([partNumber, etag]) => ({ partNumber, etag }))
  }

  return {
    uploadId: target.uploadId,
    parts: [...completed.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([partNumber, etag]) => ({ partNumber, etag })),
  }
}

// Retry a metadata conflict without re-uploading the media. Never apply an
// earlier confirmation to a different video when two editors upload together.
export async function finishVideoUpload(uploaded, commit, confirmReplacement) {
  let input = uploaded
  for (let attempt = 0; ; attempt++) {
    try {
      return await commit(input)
    } catch (error) {
      if (error.status !== 409 || attempt >= 2) throw error
      if (error.code === 'VIDEO_REPLACEMENT_REQUIRED') {
        if (!error.replaceVideoId) throw error
        if (!await confirmReplacement?.(error.message)) {
          throw new Error('已保留原有版本。要继续上传这份视频，请点击「重试同步」。')
        }
        input = { ...input, replaceVideoId: error.replaceVideoId }
      } else {
        await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)))
      }
    }
  }
}
