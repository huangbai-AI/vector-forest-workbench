import React, { useEffect, useRef, useState } from 'react'
import { ArrowLeft, Check, ChevronDown, ChevronUp, CircleHelp, Clapperboard, Clock3, Copy, Download, Maximize, MessageSquare, Pause, Play, Upload, Volume2, VolumeX } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { Card } from './components/ui/card.jsx'
import { videoLimit, videoReviewLink, videoTypes } from './model.js'
import ReviewWorkflow, { ReviewBadge } from './ReviewWorkflow.jsx'
import './video-review.css'
import { useAccount } from './Account.jsx'

const api = '/api/workbench'
const safeFileName = name => name.replace(/[\\/:*?"<>|]/g,'-')
const timecode = seconds => {
  const hundredths = Math.max(0,Math.floor((seconds || 0)*100))
  const remaining = Math.floor(hundredths/100)
  const hours = Math.floor(remaining/3600)
  const pair = value => String(value).padStart(2,'0')
  return (hours ? pair(hours)+':' : '') + pair(Math.floor(remaining/60)%60)+':'+pair(remaining%60)+'.'+pair(hundredths%100)
}

async function parse(response) {
  const result = await response.json().catch(() => ({}))
  if (!response.ok) throw Object.assign(new Error(result.error || '暂时无法完成，请重试'), { status:response.status })
  return result
}

function post(action,input) {
  return fetch(api,{ method:'POST',headers:{'Content-Type':'application/json'}, body:JSON.stringify({ action,input }) }).then(parse)
}

const hasFiles = event => Array.from(event.dataTransfer?.types || []).includes('Files')

export function usePreventWindowFileDrop() {
  useEffect(() => {
    const prevent = event => { if (hasFiles(event)) event.preventDefault() }
    window.addEventListener('dragover', prevent)
    window.addEventListener('drop', prevent)
    return () => {
      window.removeEventListener('dragover', prevent)
      window.removeEventListener('drop', prevent)
    }
  }, [])
}

export function useVideoUpload({ stage, ensureStage, onUploaded, onBusy }) {
  const [busy,setBusy] = useState(false)
  const [progress,setProgress] = useState(null)
  const [pending,setPending] = useState(null)
  const [problem,setProblem] = useState('')
  const [dragging,setDragging] = useState(false)

  async function store(file, retry = pending) {
    if ((!stage && !ensureStage) || busy) return
    const name = retry?.name || file?.name
    const size = retry?.size ?? file?.size
    if (!name) return
    const extension = name.split('.').at(-1)?.toLowerCase()
    if (!Object.hasOwn(videoTypes,extension) || !size || size > videoLimit) {
      setProblem('请选择 1 GB 以内的 MP4、MOV、M4V、WebM、MKV 或 AVI 视频')
      return
    }
    setBusy(true)
    onBusy?.(true)
    setProgress(retry ? 100 : 0)
    setProblem('')
    try {
      const targetStage = retry ? { id: retry.stageId } : (stage || await ensureStage(file))
      if (!targetStage) return
      const descriptor = retry || { stageId:targetStage.id, name, size }
      let uploaded = retry
      if (!uploaded) {
        const target = await post('video.begin',descriptor)
        if (target.local) {
          const query = new URLSearchParams({ upload:'1',stage:targetStage.id,video:target.id,ext:extension })
          await fetch(api+'?'+query,{ method:'PUT',headers:{'Content-Type':target.type},body:file }).then(parse)
        } else {
          const { put } = await import('@vercel/blob/client')
          await put(target.pathname,file,{
            access:'private', token:target.token, contentType:target.type, multipart:file.size > 8*1024*1024,
            onUploadProgress:({percentage})=>setProgress(Math.round(percentage)),
          })
        }
        uploaded = { ...descriptor, videoId:target.id }
        setPending(uploaded)
      }
      setProgress(100)
      let result
      for (let attempt=0; attempt<3; attempt++) {
        try {
          result = await post('video.commit',uploaded)
          break
        } catch (error) {
          if (error.status !== 409 || attempt === 2) throw error
          await new Promise(resolve => setTimeout(resolve,250*(attempt+1)))
        }
      }
      setPending(null)
      onUploaded(result, targetStage)
    } catch (error) {
      setProblem(error.message || '上传失败，请重试')
    } finally {
      setBusy(false)
      onBusy?.(false)
      setProgress(null)
    }
  }

  const dropProps = (stage || ensureStage) ? {
    onDragEnter(event) {
      if (!hasFiles(event)) return
      event.preventDefault()
      event.stopPropagation()
      if (!busy) setDragging(true)
    },
    onDragOver(event) {
      if (!hasFiles(event)) return
      event.preventDefault()
      event.stopPropagation()
      event.dataTransfer.dropEffect = busy ? 'none' : 'copy'
      if (!busy) setDragging(true)
    },
    onDragLeave(event) {
      if (!event.currentTarget.contains(event.relatedTarget)) setDragging(false)
    },
    onDrop(event) {
      if (!hasFiles(event) && !event.dataTransfer?.files?.length) return
      event.preventDefault()
      event.stopPropagation()
      setDragging(false)
      const file = event.dataTransfer?.files?.[0]
      if (!busy && file) store(file, null)
    },
  } : {}

  return { busy, progress, pending, problem, setProblem, dragging, store, dropProps }
}

export function VideoUpload({ stage, onUploaded, onBusy, dropzone = false, uploader }) {
  const picker = useRef(null)
  const local = useVideoUpload({ stage: uploader ? null : stage, onUploaded, onBusy })
  const { busy, progress, pending, problem, dragging, store, dropProps } = uploader || local
  const videos = stage.videos || []

  return <section className={'video-upload'+(dropzone ? ' video-upload-dropzone' : '')+(!uploader && dragging ? ' is-dragging' : '')} {...(uploader ? {} : dropProps)}>
    <div className="video-upload-head">
      <div><strong>{dropzone ? '拖入视频，或点击上传' : '审片视频'}</strong><small>支持 MP4、MOV、M4V、WebM、MKV、AVI（多编码自动兼容）· 最大 1 GB</small></div>
      <input ref={picker} type="file" accept="video/*,.mp4,.mov,.m4v,.webm,.mkv,.avi" aria-label={stage.kind+'视频文件'} className="sr-only" tabIndex={-1} onChange={event=>{
        const file = event.target.files[0]
        event.target.value=''
        if (file) store(file,null)
      }}/>
      <Button variant="outline" size="sm" type="button" disabled={busy} onClick={()=>pending ? store(null) : picker.current?.click()}>
        <Upload size={15}/>{busy ? '正在上传' : pending ? '重试生成链接' : videos.length ? '上传新版本' : '上传视频'}
      </Button>
    </div>
    {busy && <div className="video-progress"><progress max="100" value={progress ?? 0}/><span>{progress === 100 ? '正在生成链接…' : progress+'%'}</span></div>}
    {problem && <p className="form-error" role="alert">{problem}</p>}
    {[...videos].reverse().map((video,index) => <div className="uploaded-video" key={video.id}>
      <Clapperboard size={16}/><span title={video.name}>第 {videos.length-index} 版 · {video.name}</span>
      <ReviewBadge review={video.review}/>
      <Button size="sm" variant="outline" type="button" asChild><a href={videoReviewLink(stage.id,video.id)}>打开审片</a></Button>
    </div>)}
  </section>
}

export default function VideoReview({ stage, project, video, reworkOwner, refreshAuth, onReviewUpdated, embedded = false, onVersionChange, onUploaded, onUploadBusy }) {
  const { user, openAccount } = useAccount()
  const player=useRef(null)
  const screen=useRef(null)
  const note=useRef(null)
  const editBox=useRef(null)
  const command=useRef(null)
  const draftId=useRef(null)
  const draftKey='workbench-review:'+user.id+':'+video.id
  const q=new URLSearchParams({ stage:stage.id,video:video.id })
  const [sourceVersion,setSourceVersion]=useState(0)
  const retryCount=useRef(0)
  const prevPlayback=useRef(video.playbackState)
  const [current,setCurrent]=useState(0)
  const [duration,setDuration]=useState(0)
  const [playing,setPlaying]=useState(false)
  const [muted,setMuted]=useState(false)
  const [mediaError,setMediaError]=useState(false)
  const [pinned,setPinned]=useState(null)
  const [collapsed,setCollapsed]=useState(false)
  const [comments,setComments]=useState(null)
  const [filter,setFilter]=useState('all')
  const [text,setText]=useState(()=>localStorage.getItem(draftKey)||'')
  const author=user.name
  const [editing,setEditing]=useState(null)
  const [editText,setEditText]=useState('')
  const [busy,setBusy]=useState(false)
  const [problem,setProblem]=useState('')
  const [notice,setNotice]=useState('')
  usePreventWindowFileDrop()
  const uploader = useVideoUpload({
    stage,
    onBusy: onUploadBusy,
    onUploaded(next) {
      if (onUploaded) onUploaded(next)
      else {
        onReviewUpdated(next)
        const latest = next.stages.find(item => item.id === stage.id)?.videos?.at(-1)
        if (latest) {
          if (onVersionChange) onVersionChange(latest.id)
          else location.hash = videoReviewLink(stage.id, latest.id)
        }
      }
    },
  })
  const time=pinned??current

  async function refreshComments(signal) {
    try {
      const result=await fetch(api+'?comments=1&'+q,{ signal }).then(parse)
      setComments(current=>current && current.revision > result.revision ? current : result)
      return result
    } catch (error) {
      if (error.name === 'AbortError') return
      if (error.status === 401) await refreshAuth()
      else setProblem(error.message)
    }
  }

  useEffect(()=>{
    const controller=new AbortController()
    refreshComments(controller.signal)
    const refresh=()=>{ if (!document.hidden) refreshComments(controller.signal) }
    const timer=setInterval(refresh,12000)
    addEventListener('focus',refresh)
    document.addEventListener('visibilitychange',refresh)
    return ()=>{
      controller.abort()
      clearInterval(timer)
      removeEventListener('focus',refresh)
      document.removeEventListener('visibilitychange',refresh)
    }
  },[video.id])

  useEffect(() => {
    if (video.playbackState !== 'processing') {
      if (prevPlayback.current === 'processing') {
        retryCount.current = 0
        setMediaError(false)
        setSourceVersion(v => v + 1)
      }
      prevPlayback.current = video.playbackState
      return
    }
    prevPlayback.current = 'processing'
    const timer = setInterval(() => { if (!document.hidden) refreshAuth?.() }, 2500)
    return () => clearInterval(timer)
  }, [video.id, video.playbackState])

  function handleMediaError() {
    if (video.playbackState === 'processing') return
    if (retryCount.current < 2) {
      retryCount.current += 1
      const delay = retryCount.current * 900
      setTimeout(() => { setMediaError(false); setSourceVersion(v => v + 1) }, delay)
      return
    }
    setMediaError(true)
  }

  useEffect(()=>{ localStorage.setItem(draftKey,text) },[draftKey,text])

  function seek(value) {
    const element=player.current
    if (!element || !Number.isFinite(element.duration)) return
    const next=Math.max(0,Math.min(element.duration,value))
    element.currentTime=next
    setCurrent(next)
    setPinned(null)
  }

  function toggle() {
    const element=player.current
    if (!element) return
    if (element.paused) element.play().catch(()=>setMediaError(true))
    else element.pause()
  }

  function pin(focus=false) {
    if (!duration) return
    const element=player.current
    element.pause()
    setPinned(element.currentTime)
    if (focus) { setCollapsed(false); requestAnimationFrame(()=>note.current?.focus()) }
  }

  async function update(input) {
    if (busy || !comments) return false
    setBusy(true)
    setProblem('')
    try {
      const result=await post('comments.update',{
        ...input, stageId:stage.id,videoId:video.id,revision:comments.revision,
      })
      setComments(current=>current && current.revision > result.revision ? current : result)
      return true
    } catch (error) {
      if (error.status === 401) await refreshAuth()
      if (error.status === 409) await refreshComments()
      setProblem(error.message)
      return false
    } finally { setBusy(false) }
  }

  async function add() {
    if (!text.trim() || !duration || busy || !comments) return
    draftId.current ||= crypto.randomUUID()
    if (await update({ operation:'add',id:draftId.current,text,time })) {
      draftId.current=null
      setText('')
      setPinned(null)
    }
  }

  async function saveEdit() {
    if (!editing || !editText.trim() || busy || !comments) return
    if (await update({ operation:'edit',id:editing.id,text:editText,time:editing.time })) {
      setEditing(null)
      setEditText('')
    }
  }

  const isPlainEnter = event =>
    event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229

  async function updateReview(action, input) {
    try {
      const result = await post(action, { ...input, stageId: stage.id, videoId: video.id })
      onReviewUpdated(result)
    } catch (error) {
      if (error.status === 401 || error.status === 409) await refreshAuth().catch(() => {})
      throw error
    }
  }

  function edit(comment) {
    seek(comment.time)
    player.current?.pause()
    setEditing(comment)
    setEditText(comment.text)
    requestAnimationFrame(()=>{
      const element = editBox.current
      if (!element) return
      element.focus()
      element.setSelectionRange(element.value.length, element.value.length)
    })
  }

  command.current = event => {
    if (event.target.closest?.('.review-workflow')) return
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      if (event.target === editBox.current) saveEdit()
      else add()
      return
    }
    if (event.metaKey || event.ctrlKey || event.altKey || /INPUT|TEXTAREA|SELECT|BUTTON|VIDEO/.test(event.target.tagName) || event.target.isContentEditable) return
    if (event.code === 'Space') { event.preventDefault(); toggle() }
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault(); seek((player.current?.currentTime||0)+(event.key === 'ArrowLeft' ? -5 : 5))
    } else if (event.key.toLowerCase() === 'c') { event.preventDefault(); pin(true) }
  }
  useEffect(()=>{
    const keydown=event=>command.current?.(event)
    addEventListener('keydown',keydown)
    return ()=>removeEventListener('keydown',keydown)
  },[])

  const items=[...(comments?.items||[])].sort((a,b)=>a.time-b.time || a.createdAt.localeCompare(b.createdAt))
  const openItems=items.filter(item=>!item.resolved)
  const resolvedItems=items.filter(item=>item.resolved)
  const complete=resolvedItems.length
  const shown=filter==='all' ? items : filter==='open' ? openItems : resolvedItems
  const version=(stage.videos||[]).findIndex(item=>item.id===video.id)+1

  const renderComment = item => <article className={'footage-comment'+(item.resolved?' is-resolved':'')} key={item.id}>
    <div><span className="topic-avatar" title={item.author}>{item.author.slice(-2)}</span>{item.author.length > 2 && <strong>{item.author}</strong>}<div className="footage-comment-time"><button className="review-seek" aria-label={'跳转到 '+timecode(item.time)} onClick={()=>seek(item.time)}>跳转</button><span className="footage-time">{timecode(item.time)}</span></div></div>
    {editing?.id === item.id ? <div className="footage-inline-edit">
      <textarea ref={editBox} value={editText} maxLength={4000} rows={2} aria-label="编辑修改意见"
        onChange={event=>setEditText(event.target.value)}
        onKeyDown={event=>{
          if (isPlainEnter(event)) { event.preventDefault(); saveEdit() }
          else if (event.key === 'Escape') { event.preventDefault(); setEditing(null); setEditText('') }
        }}/>
      <div className="footage-inline-edit-actions">
        <Button size="sm" type="button" variant="ghost" disabled={busy} onClick={()=>{setEditing(null);setEditText('')}}>取消</Button>
        <Button size="sm" type="button" disabled={busy||!editText.trim()||!comments} onClick={saveEdit}><Check size={14}/>{busy?'正在保存…':'保存'}</Button>
      </div>
    </div> : <p>{item.text}</p>}
    <footer>
      <button disabled={busy} onClick={()=>edit(item)}>编辑</button>
      <button disabled={busy} onClick={()=>{ if(confirm('删除这条批注？')) { if (editing?.id === item.id) { setEditing(null); setEditText('') } update({ operation:'delete',id:item.id }) } }}>删除</button>
      <div className="review-comment-status" role="group" aria-label="修改状态"><button disabled={busy} aria-pressed={!item.resolved} onClick={()=>{if(item.resolved) update({ operation:'status',id:item.id,resolved:false })}}>待修改</button><button disabled={busy} aria-pressed={item.resolved} onClick={()=>{if(!item.resolved) update({ operation:'status',id:item.id,resolved:true })}}><Check size={12}/>已修改</button></div>
    </footer>
  </article>

  function download() {
    const csv=cell=>'"'+String(cell).replaceAll('"','""').replace(/^[=+@-]/,"'$&")+'"'
    const lines=[['时间','署名','状态','批注'],...items.map(c=>[timecode(c.time),c.author,c.resolved?'已修改':'未修改',c.text])]
    const url=URL.createObjectURL(new Blob(['\uFEFF'+lines.map(row=>row.map(csv).join(',')).join('\r\n')],{type:'text/csv;charset=utf-8'}))
    const link=document.createElement('a')
    link.href=url
    link.download=safeFileName(project.name+'-'+stage.kind+'-第'+version+'版-批注.csv')
    link.click()
    setTimeout(()=>URL.revokeObjectURL(url),1000)
  }

  return <div className={'footage-review'+(embedded ? ' footage-embedded' : '')}>
    <header className="footage-header">
      {!embedded && <Button variant="outline" size="sm" asChild><a href="#review"><ArrowLeft size={15}/>审片中台</a></Button>}
      <div className="footage-title"><p>{project.name} / {stage.kind} / 第 {version} 版</p><h1>{video.name}</h1></div>
      {(stage.videos?.length || 0)>1 && <label className="footage-version">版本<select aria-label="审片版本" value={video.id} onChange={event=>{if (onVersionChange) onVersionChange(event.target.value); else location.hash=videoReviewLink(stage.id,event.target.value)}}>
        {stage.videos.map((item,index)=><option key={item.id} value={item.id}>第 {index+1} 版</option>)}
      </select></label>}
      {!embedded && user && <button type="button" className="mobile-account-pill" onClick={openAccount} aria-label={`账号：${user.name}`}>
        <span className="mobile-account-avatar">{user.name.slice(-2)}</span>
      </button>}
    </header>
    {notice && <p className="footage-notice" role="status">{notice}</p>}
    <div className="footage-layout">
      <section className="footage-left">
        <div className={'footage-player'+(uploader.dragging ? ' is-dragging' : '')} ref={screen} {...uploader.dropProps}>
          <div className="footage-screen">
            <video key={sourceVersion} ref={player} src={api+'?media=1&'+q+'&retry='+sourceVersion} preload="auto" playsInline aria-label="待审阅视频"
              onLoadedMetadata={event=>{retryCount.current=0;setDuration(event.currentTarget.duration);setMediaError(false)}} onTimeUpdate={event=>setCurrent(event.currentTarget.currentTime)}
              onPlay={()=>setPlaying(true)} onPause={()=>setPlaying(false)} onEnded={()=>setPlaying(false)} onError={handleMediaError} onClick={toggle}/>
            {!playing && !mediaError && video.playbackState !== 'processing' && !uploader.dragging && !uploader.busy && <button className="footage-play" onClick={toggle} aria-label="播放视频"><Play size={25} fill="currentColor"/></button>}
            {video.playbackState === 'processing' && !uploader.dragging && !uploader.busy && <div className="footage-error" role="status"><p>正在自动优化视频编码与加载速度，请稍候…</p></div>}
            {mediaError && video.playbackState !== 'processing' && !uploader.dragging && !uploader.busy && <div className="footage-error"><p>视频加载遇到波动，可点击重新加载。</p><button onClick={()=>{retryCount.current=0;setMediaError(false);setSourceVersion(value=>value+1)}}>重新加载视频</button></div>}
            {(uploader.dragging || uploader.busy) && <div className="footage-drop-overlay" role="status">
              <Upload size={26}/>
              <strong>{uploader.busy ? (uploader.progress === 100 ? '正在生成新版本链接…' : '正在上传新版本 ' + (uploader.progress ?? 0) + '%') : '松开上传为新版本'}</strong>
              <small>支持 MP4、MOV、M4V、WebM、MKV、AVI（多编码自动兼容）· 最大 1 GB</small>
              {uploader.busy && <progress max="100" value={uploader.progress ?? 0}/>}
            </div>}
          </div>
          <div className="footage-controls">
            <input type="range" min="0" max={duration} step="0.01" value={Math.min(current,duration)} disabled={!duration} onChange={event=>seek(Number(event.target.value))} aria-label="视频进度"/>
            <div className="footage-markers">{duration>0&&items.map(item=><button key={item.id} style={{ left:Math.min(item.time/duration*100,100)+'%' }} title={item.text}
              aria-label={'跳到批注 '+timecode(item.time)} onClick={()=>seek(item.time)}/>)}</div>
            <div className="footage-control-row">
              <button onClick={toggle} aria-label={playing?'暂停':'播放'}>{playing?<Pause size={18}/>:<Play size={18}/>}</button>
              <button onClick={()=>seek(current-5)} aria-label="后退五秒">−5 秒</button>
              <button onClick={()=>seek(current+5)} aria-label="前进五秒">+5 秒</button>
              <span>{timecode(current)} <i>/</i> {timecode(duration)}</span>
              <label className="footage-speed"><select aria-label="播放速度" defaultValue="1" onChange={event=>{player.current.playbackRate=Number(event.target.value)}}>
                {[0.5,0.75,1,1.25,1.5,2].map(speed=><option value={speed} key={speed}>{speed} 倍</option>)}
              </select></label>
              <button onClick={()=>{ const value=!player.current.muted; player.current.muted=value;setMuted(value) }} aria-label={muted?'开启声音':'静音'}>{muted?<VolumeX size={17}/>:<Volume2 size={17}/>}</button>
              <button onClick={()=>{ if (document.fullscreenElement) document.exitFullscreen(); else if(screen.current.requestFullscreen) screen.current.requestFullscreen().catch(()=>{}); else player.current.webkitEnterFullscreen?.() }} aria-label="全屏"><Maximize size={17}/></button>
            </div>
          </div>
        </div>
        {uploader.problem && <div className="footage-upload-error" role="alert"><span>{uploader.problem}</span>{uploader.pending && <Button size="sm" variant="outline" onClick={()=>uploader.store(null)}>重试生成链接</Button>}<button type="button" onClick={()=>uploader.setProblem('')}>关闭</button></div>}
        <div className="footage-hints"><span><CircleHelp size={15}/> <kbd>空格</kbd>播放 / 暂停 <kbd>←</kbd><kbd>→</kbd> 前后 5 秒 <kbd>C</kbd> 暂停并批注</span><Button size="sm" variant="ghost" onClick={download} disabled={!items.length}><Download size={15}/>导出批注</Button></div>
      </section>
      <Card className="footage-notes">
        <div className="review-notes-heading"><h2>修改意见</h2><div className="review-summary" role="status"><span>共 <b>{items.length}</b> 条</span><span>待修改 <b>{items.length-complete}</b> 条</span><span>已修改 <b>{complete}</b> 条</span></div></div>
        <div className="footage-filters" aria-label="批注状态">
          {[['all','全部',items.length],['open','待修改',items.length-complete],['resolved','已修改',complete]].map(([key,label,count])=><button key={key} aria-pressed={filter===key} onClick={()=>setFilter(key)}>{label} <span>{count}</span></button>)}
        </div>
        <div className="footage-comment-list" aria-live="polite">
          {!comments ? <div className="footage-empty">{problem?'暂时无法读取批注':'正在读取批注…'}{problem&&<Button size="sm" variant="outline" onClick={()=>refreshComments()}>重试</Button>}</div>
            : shown.length===0 ? <div className="footage-empty"><MessageSquare size={25}/><strong>{items.length?'此状态暂无批注':'停在这里，说说怎么改'}</strong>{!items.length&&<span>播放到需要修改的位置，在下方写下意见。</span>}</div>
            : filter==='all' ? <>
              {openItems.map(renderComment)}
              {resolvedItems.length > 0 && <section className="footage-resolved-section" aria-label="已修改">
                <div className="footage-resolved-heading"><span><Check size={12}/>已修改</span><small>{resolvedItems.length} 条</small></div>
                {resolvedItems.map(renderComment)}
              </section>}
            </> : shown.map(renderComment)}
        </div>
        <form className="footage-composer" onSubmit={event=>{event.preventDefault();add()}}>
          <div className="footage-composer-head"><strong>写修改意见</strong>
            <button className="review-seek" type="button" onClick={()=>seek(time)} disabled={!duration}>跳转</button>
            <button className="footage-time" type="button" onClick={()=>pin()} disabled={!duration} title="取视频当前时间"><Clock3 size={13}/>{timecode(time)}</button>
            <button type="button" className="footage-collapse" aria-label={collapsed?'展开输入框':'收起输入框'} aria-expanded={!collapsed} onClick={()=>setCollapsed(value=>!value)}>{collapsed?<ChevronDown size={17}/>:<ChevronUp size={17}/>}</button>
          </div>
          {!collapsed && <>
            <textarea ref={note} value={text} maxLength={4000} onChange={event=>setText(event.target.value)} onFocus={()=>{if(pinned===null) pin()}} onKeyDown={event=>{if (isPlainEnter(event)) { event.preventDefault(); add() }}} aria-label="修改意见" placeholder="这里需要怎么改？回车发送，Shift + 回车换行"/>
            <div className="footage-composer-actions">
              <span className="account-composer-person" title={user.name}><span className="topic-avatar">{user.name.slice(-2)}</span>{user.name.length > 2 && user.name}</span>
              <Button size="sm" disabled={busy||!text.trim()||!duration||!comments}><Check size={15}/>{busy?'正在保存…':'发送'}</Button>
            </div>
          </>}
          {problem && <p role="alert" className="form-error">{problem}</p>}
        </form>
      </Card>
    </div>
    <ReviewWorkflow video={video} kind={stage.kind} latest={stage.videos?.at(-1)?.id === video.id} reworkOwner={reworkOwner}
      initialSubmitter={author} onAction={updateReview} onRefresh={refreshAuth}/>
  </div>
}
