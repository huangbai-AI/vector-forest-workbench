import { useConfirm } from './components/ui/confirm.jsx'
import React, { useEffect, useEffectEvent, useRef, useState } from 'react'
import { ArrowUpRight, Film, Image as ImageIcon, Layers, RefreshCw, Upload, Volume2 } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { playbackPost } from './topic-playback.js'
import { isOpenSourceTopic } from './topic-week.js'

const MAX_MANUAL_TOPIC_VIDEO_BYTES = 150 * 1024 * 1024

export function uploadTopicSupplementVideo(topicId, file, onProgress) {
  if (!file || !file.size) return Promise.reject(new Error('请选择有效的本地视频文件'))
  if (file.size > MAX_MANUAL_TOPIC_VIDEO_BYTES) {
    return Promise.reject(new Error('参考视频补档单条上限为 150 MB'))
  }
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    const query = new URLSearchParams({
      topicVideo: '1',
      id: topicId,
      name: file.name || 'supplement.mp4',
    })
    xhr.open('PUT', `/api/workbench?${query}`)
    xhr.setRequestHeader('Content-Type', file.type || 'video/mp4')
    xhr.responseType = 'json'
    xhr.upload.onprogress = e => {
      if (e.lengthComputable && onProgress) {
        onProgress(Math.min(99, Math.round(e.loaded * 100 / e.total)))
      }
    }
    xhr.onerror = () => reject(new Error('网络中断，视频补档未完成'))
    xhr.onload = () => {
      if (xhr.status >= 400) {
        reject(new Error(xhr.response?.error || `上传失败（HTTP ${xhr.status}）`))
        return
      }
      resolve(xhr.response)
    }
    xhr.send(file)
  })
}

const reader = () => window.webkit?.messageHandlers?.topicPlayback
// 搜索得到的分享参数仅在当前卡片上复用，不传回团队聊天。
const foundLinks = new WeakMap()
async function read(item, open = false) {
  const result = await reader().postMessage({ url: foundLinks.get(item) || item.resolvedUrl || item.url, title: item.title || '', open })
  if (result?.link) foundLinks.set(item, result.link)
  return result
}

export function OriginalTopicLink({ item, children, onTrackOpen, ...props }) {
  const ask = useConfirm(item.id)
  const [busy, setBusy] = useState(false)
  if (!item.url && !item.resolvedUrl) {
    return <span {...props}>原创选题</span>
  }
  const post = playbackPost(item.resolvedUrl || item.url)
  const red = post?.platform === 'xiaohongshu'
  const search = red && !post.hasToken && (item.permanentSearchUrl || item.title)
  const href = search
    ? (item.permanentSearchUrl || ('https://www.xiaohongshu.com/search_result?keyword=' + encodeURIComponent(item.title)))
    : red ? post.link : item.url
  async function open(event) {
    event.stopPropagation()
    onTrackOpen?.(item)
    if (!red || !reader()) return
    event.preventDefault()
    if (busy) return
    setBusy(true)
    try {
      const result = await read(item, true)
      if (result?.error) await ask({ title: '无法打开原帖', description: result.error })
    } catch (error) { await ask({ title: '无法打开原帖', description: error.message }) }
    finally { setBusy(false) }
  }
  return <a {...props} href={href} target="_blank" rel="noopener noreferrer" onClick={open}
    title={search && !reader() ? '原帖缺少分享参数，按标题在小红书查找' : '打开原帖'}>
    {busy ? '正在打开原帖…' : children}
  </a>
}

function Video({ src, onFail, onReady }) {
  const ref = useRef(null)
  const [muted, setMuted] = useState(false)
  const [loading, setLoading] = useState(true)
  const stalled = useEffectEvent(onFail)
  useEffect(() => {
    const el = ref.current
    el.play().catch(error => {
      if (el !== ref.current || error.name !== 'NotAllowedError') return
      el.muted = true
      setMuted(true)
      el.play().catch(() => {}) // 保留系统播放控件，用户可手动开始。
    })
    return () => el.pause()
  }, [])
  useEffect(() => {
    if (!loading) return
    const timer = setTimeout(stalled, 30000)
    return () => clearTimeout(timer)
  }, [loading])
  return <>
    <video ref={ref} src={src} referrerPolicy="no-referrer" playsInline controls autoPlay onError={onFail}
      onLoadedData={() => setLoading(false)} onPlaying={onReady}/>
    {loading && <span className="topic-buffer"><RefreshCw size={17} className="spin"/>正在加载视频…</span>}
    {muted && !loading && <button type="button" className="topic-unmute-btn" onClick={() => {
      ref.current.muted = false
      setMuted(false)
    }}><Volume2 size={14}/>点击开启声音</button>}
  </>
}

function PlatformPlayer({ embed, title, onFail }) {
  const frame = useRef(null)
  useEffect(() => {
    if (!embed.startsWith('https://www.tiktok.com/player/')) return
    function status(event) {
      if (event.source !== frame.current?.contentWindow || event.origin !== 'https://www.tiktok.com') return
      if (['onPlayerError', 'onError'].includes(event.data?.type)) onFail()
    }
    window.addEventListener('message', status)
    return () => window.removeEventListener('message', status)
  }, [embed, onFail])
  return <iframe ref={frame} src={embed} title={title || '视频播放'}
    referrerPolicy="strict-origin-when-cross-origin"
    allow="autoplay; fullscreen; encrypted-media; picture-in-picture"
    allowFullScreen/>
}

export default function TopicPlayer({ item, cache, onRefreshMedia, onMediaUploaded }) {
  const [attempt, retry] = useState(0)
  const [result, setResult] = useState(null)
  const [index, setIndex] = useState(0)
  const [refreshingServer, setRefreshingServer] = useState(false)
  const [uploadingVideo, setUploadingVideo] = useState(false)
  const [uploadPct, setUploadPct] = useState(0)
  const [uploadError, setUploadError] = useState('')
  const [draggingFile, setDraggingFile] = useState(false)
  const filePickerRef = useRef(null)
  const autoFetchedRef = useRef('')

  const post = playbackPost(item.resolvedUrl || item.url)
  const native = Boolean(post && reader())
  const embed = item.embedUrl || post?.embed
  const [embedFailed, setEmbedFailed] = useState(false)
  const hasCachedBucketVideo = item.mediaStatus === 'ready' || Boolean(item.mediaKey) || Boolean(item.hasCachedVideo)
  const serverMediaUrl = (hasCachedBucketVideo || item.videoUrl)
    ? '/api/workbench?topicMedia=1&id=' + encodeURIComponent(item.id) + '&v=' + attempt + '&t=' + encodeURIComponent(item.mediaCachedAt || item.videoUrlFetchedAt || '')
    : ''

  const isRepoCard = item.mediaType === 'repo' || isOpenSourceTopic(item)

  useEffect(() => {
    if (item.mediaType === 'image') {
      setResult({ sources: [], isImageNote: true })
      return
    }
    if (isRepoCard && !hasCachedBucketVideo && !item.videoUrl && !embed) {
      setResult({ sources: [], isRepoNote: true })
      return
    }
    let closed = false
    const cached = cache.current.get(item.id)
    async function load() {
      // 已转存入上海存储桶的视频一律优先走桶内签名直链站内秒播，免去本机网页抓取与平台风控等待
      if (hasCachedBucketVideo && serverMediaUrl) {
        return { sources: [serverMediaUrl], bucketCached: true }
      }
      if (native) {
        if (!attempt && cached) {
          const backups = serverMediaUrl && serverMediaUrl !== cached ? [serverMediaUrl] : []
          return { sources: [cached, ...backups], cached: true }
        }
        try {
          const nativeRes = await read(item)
          const nativeSources = Array.isArray(nativeRes?.sources) ? nativeRes.sources : []
          if (nativeSources.length) {
            return {
              ...nativeRes,
              sources: serverMediaUrl ? [...nativeSources, serverMediaUrl] : nativeSources,
            }
          }
          if (serverMediaUrl) return { sources: [serverMediaUrl], nativeFallback: true, error: nativeRes?.error }
          return nativeRes || { sources: [] }
        } catch (err) {
          if (serverMediaUrl) return { sources: [serverMediaUrl], nativeFallback: true, error: err.message }
          return { error: err.message, sources: [] }
        }
      }
      if (serverMediaUrl) return { sources: [serverMediaUrl] }
      // 收藏同步进来的视频尚未抓播放直链时，在网页和手机端点播自动触发一次后台解析
      if (onRefreshMedia && !embed && item.url && autoFetchedRef.current !== item.id) {
        autoFetchedRef.current = item.id
        setRefreshingServer(true)
        try {
          const refreshed = await onRefreshMedia(item)
          if (refreshed?.mediaStatus === 'ready' || refreshed?.mediaKey || refreshed?.videoUrl) {
            return {
              sources: ['/api/workbench?topicMedia=1&id=' + encodeURIComponent(item.id) + '&v=' + (attempt + 1) + '&t=' + encodeURIComponent(refreshed.mediaCachedAt || refreshed.videoUrlFetchedAt || 'fresh')],
            }
          }
        } catch (err) {
          return { sources: [], error: err.message }
        } finally {
          if (!closed) setRefreshingServer(false)
        }
      }
      return { sources: [] }
    }
    load().then(
      data => { if (!closed) setResult(data) },
      error => { if (!closed) setResult({ error: error.message, sources: [] }) }
    )
    return () => { closed = true }
  }, [item.id, item.resolvedUrl, item.url, item.videoUrl, item.videoUrlFetchedAt, item.mediaStatus, item.mediaKey, item.mediaCachedAt, item.mediaType, hasCachedBucketVideo, native, attempt, cache, serverMediaUrl, embed])

  async function reload(forceServer = true) {
    cache.current.delete(item.id)
    setEmbedFailed(false)
    setResult(null)
    setIndex(0)
    if (forceServer && onRefreshMedia && item.url) {
      setRefreshingServer(true)
      try { await onRefreshMedia(item) } catch {}
      finally { setRefreshingServer(false) }
    }
    retry(n => n + 1)
  }

  async function handleSupplementFile(file) {
    if (!file || uploadingVideo) return
    setUploadingVideo(true)
    setUploadPct(0)
    setUploadError('')
    try {
      const uploaded = await uploadTopicSupplementVideo(item.id, file, setUploadPct)
      onMediaUploaded?.(uploaded)
      cache.current.delete(item.id)
      setIndex(0)
      retry(n => n + 1)
    } catch (err) {
      setUploadError(err.message || '视频补档失败')
    } finally {
      setUploadingVideo(false)
    }
  }

  if (item.mediaType === 'image') {
    return <div className="topic-player-fallback">
      <ImageIcon size={28}/>
      <p>这是一篇图文笔记，没有视频流，可直接打开原帖查看完整多图与正文。</p>
      <div className="topic-player-fallback-actions">
        <OriginalTopicLink item={item} className="topic-source-btn">打开图文原帖<ArrowUpRight size={14}/></OriginalTopicLink>
      </div>
    </div>
  }

  if (isRepoCard && !hasCachedBucketVideo && !item.videoUrl && !embed) {
    return <div className="topic-player-fallback">
      <Layers size={28}/>
      <p>这是一个开源项目卡片，可直接打开项目主页查看完整功能介绍、在线演示与仓库源码。</p>
      <div className="topic-player-fallback-actions">
        <OriginalTopicLink item={item} className="topic-source-btn">打开项目主页<ArrowUpRight size={14}/></OriginalTopicLink>
        {item.permanentSearchUrl && item.permanentSearchUrl !== item.url && (
          <a href={item.permanentSearchUrl} target="_blank" rel="noopener noreferrer" className="topic-source-btn">
            GitHub 仓库<ArrowUpRight size={14}/>
          </a>
        )}
      </div>
    </div>
  }

  if (refreshingServer || !result || (!native && !result.sources?.length && !embed && item.parseStatus === 'parsing')) {
    return <div className="topic-player-fallback">
      <RefreshCw size={22} className="spin"/>
      <p>{refreshingServer ? '正在抓取并转存视频…' : native ? '正在通过本机 ego lite 读取视频…' : '正在获取视频…'}</p>
    </div>
  }

  const src = result.sources?.[index]
  if (src) return <Video key={src} src={src}
    onReady={() => { if (native && !src.startsWith('/api/workbench')) cache.current.set(item.id, src) }}
    onFail={() => {
      cache.current.delete(item.id)
      if (index + 1 < (result.sources?.length || 0)) setIndex(index + 1)
      else if (result.cached) void reload(false)
      else setIndex(index + 1)
    }}/>

  if (embed && !embedFailed) return <PlatformPlayer embed={embed} title={item.title} onFail={() => setEmbedFailed(true)}/>

  return <div
    className={'topic-player-fallback' + (draggingFile ? ' is-dragging' : '')}
    onDragOver={e => { e.preventDefault(); if (!uploadingVideo) setDraggingFile(true) }}
    onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget)) setDraggingFile(false) }}
    onDrop={e => {
      e.preventDefault()
      setDraggingFile(false)
      const f = e.dataTransfer?.files?.[0]
      if (f) void handleSupplementFile(f)
    }}
  >
    <Film size={26}/>
    <p>{uploadingVideo
      ? `正在上传并封装视频入桶（${uploadPct}%）…`
      : draggingFile
        ? '松开鼠标即可上传本地视频完成补档'
        : (result.error || (native || embedFailed
          ? '该帖需要原平台登录态或播放直链已过期，可点击「重新读取」或直接拖入本地视频补档。'
          : post
            ? '当前未自动抓到视频流，可直接把本地下载的视频拖入此处补档，永久站内秒播。'
            : '这条卡片暂无在线视频流，可拖入本地参考视频补档。'))}</p>
    {uploadError && <p className="form-error" role="alert">{uploadError}</p>}
    <input
      ref={filePickerRef}
      type="file"
      accept="video/*,.mp4,.mov,.m4v,.webm"
      className="sr-only"
      tabIndex={-1}
      onChange={e => {
        const f = e.target.files?.[0]
        e.target.value = ''
        if (f) void handleSupplementFile(f)
      }}
    />
    <div className="topic-player-fallback-actions">
      <Button size="sm" variant="outline" disabled={uploadingVideo || refreshingServer} onClick={() => filePickerRef.current?.click()}>
        <Upload size={13}/>{uploadingVideo ? `补档中 ${uploadPct}%` : '拖入或选本地视频补档'}
      </Button>
      {Boolean(item.url) && <Button size="sm" variant="outline" disabled={refreshingServer || uploadingVideo} onClick={() => void reload(true)}>
        <RefreshCw size={13}/>重新读取新地址
      </Button>}
      <OriginalTopicLink item={item} className="topic-source-btn">打开原帖<ArrowUpRight size={14}/></OriginalTopicLink>
    </div>
  </div>
}
