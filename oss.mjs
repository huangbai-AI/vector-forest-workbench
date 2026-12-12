import { createHmac } from 'node:crypto'

export function ossConfig() {
  const bucket = process.env.OSS_BUCKET?.trim() || ''
  const region = process.env.OSS_REGION?.trim() || ''
  const accessKeyId = process.env.OSS_ACCESS_KEY_ID?.trim() || ''
  const accessKeySecret = process.env.OSS_ACCESS_KEY_SECRET?.trim() || ''
  const internal = process.env.OSS_INTERNAL === '1'
  if (!bucket || !region || !accessKeyId || !accessKeySecret) return null
  const endpoint = process.env.OSS_ENDPOINT?.trim() || `${region}${internal ? '-internal' : ''}.aliyuncs.com`
  return { bucket, region, accessKeyId, accessKeySecret, host: `${bucket}.${endpoint}` }
}

export const isOssEnabled = () => Boolean(ossConfig())

function signOss({ method, bucket, key, contentType = '', date, accessKeyId, accessKeySecret }) {
  const resource = `/${bucket}/${key.replace(/^\/+/, '')}`
  const canonical = `${method}\n\n${contentType}\n${date}\n${resource}`
  const signature = createHmac('sha1', accessKeySecret).update(canonical).digest('base64')
  return `OSS ${accessKeyId}:${signature}`
}

function ossUrl(cfg, key) {
  const cleanKey = key.replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/')
  return `https://${cfg.host}/${cleanKey}`
}

export async function ossPut(key, body, contentType = 'application/octet-stream') {
  const cfg = ossConfig()
  if (!cfg) throw new Error('Aliyun OSS 未配置')
  const date = new Date().toUTCString()
  const auth = signOss({ method: 'PUT', bucket: cfg.bucket, key, contentType, date, ...cfg })
  const res = await fetch(ossUrl(cfg, key), {
    method: 'PUT',
    headers: { Date: date, 'Content-Type': contentType, Authorization: auth },
    body,
    duplex: 'half',
    signal: AbortSignal.timeout(180000),
  })
  if (!res.ok) throw new Error(`OSS 上传失败（HTTP ${res.status}）`)
  return key
}

export async function ossHead(key) {
  const cfg = ossConfig()
  if (!cfg) return null
  const date = new Date().toUTCString()
  const auth = signOss({ method: 'HEAD', bucket: cfg.bucket, key, date, ...cfg })
  const res = await fetch(ossUrl(cfg, key), {
    method: 'HEAD',
    headers: { Date: date, Authorization: auth },
    signal: AbortSignal.timeout(15000),
  })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`OSS HEAD 失败（HTTP ${res.status}）`)
  return {
    size: Number(res.headers.get('content-length') || 0),
    contentType: res.headers.get('content-type') || 'application/octet-stream',
    etag: res.headers.get('etag') || '',
  }
}

export async function ossGet(key, { range = '', signal } = {}) {
  const cfg = ossConfig()
  if (!cfg) return null
  const date = new Date().toUTCString()
  const auth = signOss({ method: 'GET', bucket: cfg.bucket, key, date, ...cfg })
  const res = await fetch(ossUrl(cfg, key), {
    method: 'GET',
    headers: {
      Date: date,
      Authorization: auth,
      ...(range ? { Range: range } : {}),
    },
    signal,
  })
  if (res.status === 404) return null
  if (!res.ok && res.status !== 206) throw new Error(`OSS 读取失败（HTTP ${res.status}）`)
  return { stream: res.body, headers: res.headers, status: res.status }
}

export async function ossDelete(keys) {
  const cfg = ossConfig()
  if (!cfg) return
  const list = Array.isArray(keys) ? keys : [keys]
  await Promise.all(list.filter(Boolean).map(async key => {
    const date = new Date().toUTCString()
    const auth = signOss({ method: 'DELETE', bucket: cfg.bucket, key, date, ...cfg })
    await fetch(ossUrl(cfg, key), {
      method: 'DELETE',
      headers: { Date: date, Authorization: auth },
      signal: AbortSignal.timeout(15000),
    }).catch(() => {})
  }))
}
