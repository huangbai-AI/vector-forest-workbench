import { execFile } from 'node:child_process'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import { cloud, directory, fail } from './storage.mjs'
import { shanghaiDate } from './src/topic-week.js'

const runFile = promisify(execFile)
const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
const DESKTOP_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

function formatTimestamp(msOrSec) {
  const num = Number(msOrSec)
  if (!Number.isFinite(num) || num <= 0) return ''
  const ms = num > 1e12 ? num : num * 1000
  try { return shanghaiDate(new Date(ms)) } catch { return '' }
}

function formatUploadDate(value) {
  if (typeof value === 'string' && /^\d{8}$/.test(value)) {
    return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`
  }
  return ''
}

function parseLikesNumber(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.floor(raw)
  if (typeof raw !== 'string') return null
  const text = raw.trim().toUpperCase().replace(/,/g, '')
  if (!text) return null
  if (text.endsWith('K')) return Math.round(parseFloat(text) * 1000)
  if (text.endsWith('M')) return Math.round(parseFloat(text) * 1000000)
  if (text.endsWith('W') || text.endsWith('万')) return Math.round(parseFloat(text) * 10000)
  const num = Number(text)
  return Number.isFinite(num) ? Math.floor(num) : null
}

async function resolveRedirect(url) {
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      headers: { 'User-Agent': MOBILE_UA },
      signal: AbortSignal.timeout(8000),
    })
    return res.url || url
  } catch {
    return url
  }
}

async function parseXiaohongshuHtml(url) {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': MOBILE_UA, 'Accept-Language': 'zh-CN,zh;q=0.9' },
      signal: AbortSignal.timeout(10000),
    })
    const html = await res.text()
    const likesRaw = html.match(/"likedCount"\s*:\s*"?([^",}\\]+)"?/)?.[1] || ''
    const timeRaw = html.match(/"time"\s*:\s*(\d{10,13})/)?.[1] || html.match(/"lastUpdateTime"\s*:\s*(\d{10,13})/)?.[1]
    const titleRaw = html.match(/"title"\s*:\s*"([^"\\]{2,200})"/)?.[1] || ''
    const videoKey = html.match(/"originVideoKey"\s*:\s*"([^"]+)"/)?.[1]
    const masterUrl = html.match(/"masterUrl"\s*:\s*"(https?:[^"]+)"/)?.[1]?.replace(/\\u002F/g, '/')
    return {
      likes: parseLikesNumber(likesRaw),
      likesLabel: likesRaw,
      publishedAt: formatTimestamp(timeRaw),
      title: titleRaw,
      videoUrl: masterUrl || (videoKey ? `https://sns-video-bd.xhscdn.com/${videoKey}` : ''),
    }
  } catch {
    return {}
  }
}

async function parseBilibili(url) {
  const bvid = url.match(/\/video\/(BV[A-Za-z0-9]+)/i)?.[1]
  if (!bvid) return {}
  const embedUrl = `https://player.bilibili.com/player.html?bvid=${encodeURIComponent(bvid)}&autoplay=1&danmaku=0`
  try {
    const res = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, {
      headers: { 'User-Agent': DESKTOP_UA },
      signal: AbortSignal.timeout(8000),
    })
    const payload = await res.json()
    const info = payload?.data
    if (!info) return { embedUrl }
    return {
      title: info.title || '',
      sourceAuthor: info.owner?.name || '',
      likes: Number.isFinite(info.stat?.like) ? info.stat.like : null,
      publishedAt: formatTimestamp(info.pubdate),
      thumbnail: info.pic || '',
      embedUrl,
    }
  } catch {
    return { embedUrl }
  }
}

function parseYouTubeEmbed(url) {
  try {
    const u = new URL(url)
    const host = u.hostname.replace(/^www\./, '').toLowerCase()
    let id = ''
    if (host === 'youtu.be') id = u.pathname.slice(1).split('/')[0]
    else if (u.pathname.startsWith('/shorts/')) id = u.pathname.split('/')[2]
    else if (u.pathname === '/watch') id = u.searchParams.get('v') || ''
    return /^[A-Za-z0-9_-]{11}$/.test(id) ? `https://www.youtube.com/embed/${id}?autoplay=1&rel=0` : ''
  } catch {
    return ''
  }
}

async function runYtDlp(url) {
  const env = {
    ...process.env,
    PATH: [process.env.HOME ? `${process.env.HOME}/.local/bin` : '', '/opt/homebrew/bin', '/usr/local/bin', process.env.PATH || ''].filter(Boolean).join(':'),
  }
  try {
    const { stdout } = await runFile('yt-dlp', ['--dump-single-json', '--no-download', '--no-warnings', url], {
      encoding: 'utf8',
      timeout: 18000,
      maxBuffer: 8 * 1024 * 1024,
      env,
    })
    const info = JSON.parse(stdout)
    const formats = Array.isArray(info.formats) ? info.formats : []
    const bestMp4 = formats.find(f => f.ext === 'mp4' && f.vcodec !== 'none' && f.acodec !== 'none' && f.url)
      || formats.find(f => f.ext === 'mp4' && f.url)
    return {
      title: typeof info.title === 'string' ? info.title.trim() : '',
      sourceAuthor: typeof (info.uploader || info.channel) === 'string' ? (info.uploader || info.channel).trim() : '',
      likes: Number.isFinite(info.like_count) ? Math.floor(info.like_count) : null,
      publishedAt: formatUploadDate(info.upload_date) || formatTimestamp(info.timestamp),
      duration: Number.isFinite(info.duration) ? Math.round(info.duration) : null,
      thumbnail: typeof info.thumbnail === 'string' ? info.thumbnail : '',
      videoUrl: bestMp4?.url || (typeof info.url === 'string' && info.url.startsWith('http') ? info.url : ''),
    }
  } catch {
    return {}
  }
}

export async function parseTopicMetadata(rawUrl) {
  let finalUrl = rawUrl
  if (/xhslink\.com|v\.douyin\.com|b23\.tv|youtu\.be/i.test(rawUrl)) {
    finalUrl = await resolveRedirect(rawUrl)
  }
  const host = (() => { try { return new URL(finalUrl).hostname.toLowerCase() } catch { return '' } })()
  const result = { resolvedUrl: finalUrl }

  if (host.includes('xiaohongshu.com')) {
    const [xhs, ytdlp] = await Promise.all([parseXiaohongshuHtml(finalUrl), runYtDlp(finalUrl)])
    Object.assign(result, {
      title: ytdlp.title || xhs.title || '',
      sourceAuthor: ytdlp.sourceAuthor || '',
      likes: xhs.likes ?? ytdlp.likes ?? null,
      likesLabel: xhs.likesLabel || '',
      publishedAt: xhs.publishedAt || ytdlp.publishedAt || '',
      duration: ytdlp.duration ?? null,
      thumbnail: ytdlp.thumbnail || '',
      videoUrl: ytdlp.videoUrl || xhs.videoUrl || '',
    })
  } else if (host.includes('bilibili.com')) {
    const [bili, ytdlp] = await Promise.all([parseBilibili(finalUrl), runYtDlp(finalUrl)])
    Object.assign(result, {
      title: bili.title || ytdlp.title || '',
      sourceAuthor: bili.sourceAuthor || ytdlp.sourceAuthor || '',
      likes: bili.likes ?? ytdlp.likes ?? null,
      publishedAt: bili.publishedAt || ytdlp.publishedAt || '',
      duration: ytdlp.duration ?? null,
      thumbnail: bili.thumbnail || ytdlp.thumbnail || '',
      videoUrl: ytdlp.videoUrl || '',
      embedUrl: bili.embedUrl || '',
    })
  } else if (host.includes('youtube.com') || host.includes('youtu.be')) {
    const ytdlp = await runYtDlp(finalUrl)
    Object.assign(result, {
      ...ytdlp,
      embedUrl: parseYouTubeEmbed(finalUrl),
    })
  } else {
    const ytdlp = await runYtDlp(finalUrl)
    Object.assign(result, ytdlp)
  }

  return result
}

const thumbFile = id => join(directory, 'topic-thumbs', `${id}.jpg`)

export async function captureTopicThumbnail(id, { thumbnail, videoUrl }) {
  if (cloud || !id) return Boolean(thumbnail)
  const target = thumbFile(id)
  await mkdir(join(directory, 'topic-thumbs'), { recursive: true, mode: 0o700 })
  const isDegradedPreview = typeof thumbnail === 'string' && /!nd_prv_/i.test(thumbnail)
  if (thumbnail && !isDegradedPreview && /^https?:\/\//i.test(thumbnail)) {
    try {
      const res = await fetch(thumbnail, { headers: { 'User-Agent': DESKTOP_UA }, signal: AbortSignal.timeout(10000) })
      if (res.ok) {
        const buf = Buffer.from(await res.arrayBuffer())
        if (buf.length > 512) {
          await writeFile(target, buf, { mode: 0o600 })
          return true
        }
      }
    } catch {}
  }
  if (videoUrl && /^https?:\/\//i.test(videoUrl)) {
    const env = {
      ...process.env,
      PATH: [process.env.HOME ? `${process.env.HOME}/.local/bin` : '', '/opt/homebrew/bin', '/usr/local/bin', process.env.PATH || ''].filter(Boolean).join(':'),
    }
    for (const seek of ['00:00:00.2', '00:00:01', '00:00:00']) {
      try {
        await runFile('ffmpeg', ['-y', '-ss', seek, '-i', videoUrl, '-frames:v', '1', '-update', '1', '-q:v', '2', target], {
          timeout: 15000,
          env,
        })
        const info = await stat(target)
        if (info.size > 512) return true
      } catch {}
    }
  }
  if (thumbnail && /^https?:\/\//i.test(thumbnail)) {
    try {
      const res = await fetch(thumbnail, { headers: { 'User-Agent': DESKTOP_UA }, signal: AbortSignal.timeout(10000) })
      if (res.ok) {
        const buf = Buffer.from(await res.arrayBuffer())
        if (buf.length > 512) {
          await writeFile(target, buf, { mode: 0o600 })
          return true
        }
      }
    } catch {}
  }
  return Boolean(thumbnail)
}

export async function sendTopicThumb(item, response) {
  if (!cloud && item?.id) {
    try {
      const buf = await readFile(thumbFile(item.id))
      response.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=3600' })
      response.end(buf)
      return
    } catch {}
  }
  if (item?.thumbnail && /^https?:\/\//i.test(item.thumbnail)) {
    try {
      const res = await fetch(item.thumbnail, { headers: { 'User-Agent': DESKTOP_UA }, signal: AbortSignal.timeout(10000) })
      if (res.ok) {
        const buf = Buffer.from(await res.arrayBuffer())
        response.writeHead(200, { 'Content-Type': res.headers.get('content-type') || 'image/jpeg', 'Cache-Control': 'private, max-age=3600' })
        response.end(buf)
        return
      }
    } catch {}
  }
  fail('暂无视频封面', 404)
}

export async function proxyTopicMedia(videoUrl, request, response) {
  if (!videoUrl || !/^https?:\/\//i.test(videoUrl)) fail('该视频暂无可内置播放的直链', 404)
  const headers = {
    'User-Agent': DESKTOP_UA,
    ...(request.headers.range ? { Range: request.headers.range } : {}),
  }
  const controller = new AbortController()
  response.once('close', () => controller.abort())
  let upstream
  try {
    upstream = await fetch(videoUrl, { headers, signal: controller.signal })
  } catch {
    fail('视频流加载失败，请重试或在原平台查看', 502)
  }
  if (!upstream.ok && upstream.status !== 206) {
    fail('视频播放链接已过期，请点击刷新重试', upstream.status === 403 || upstream.status === 404 ? 410 : 502)
  }
  const outHeaders = {
    'Content-Type': upstream.headers.get('content-type') || 'video/mp4',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-store',
  }
  for (const key of ['content-length', 'content-range']) {
    const val = upstream.headers.get(key)
    if (val) outHeaders[key] = val
  }
  response.writeHead(upstream.status, outHeaders)
  if (request.method === 'HEAD' || !upstream.body) {
    response.end()
    return
  }
  try {
    await pipeline(Readable.fromWeb(upstream.body), response)
  } catch (error) {
    if (!controller.signal.aborted && error.code !== 'ERR_STREAM_PREMATURE_CLOSE') throw error
  }
}
