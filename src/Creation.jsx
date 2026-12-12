import React, { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowUpRight, Check, Copy, Download, FileText, ImagePlus, Image as ImageIcon, LoaderCircle, RefreshCw, WandSparkles, X } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { Card } from './components/ui/card.jsx'
import CoverLayout from './CoverLayout.jsx'
import { callNativeCli, hasNativeCliBridge } from './local-cli-bridge.js'
import './creation.css'

const coverKey='workbench-cover-projects-v1'
const generalKey='general'
const sourceLimit=10000
const sourceTabs=[
  ['title', '视频标题'],
  ['copy', '视频文案'],
  ['script', '飞书脚本'],
]
const presetFaces=[
  { id:'portrait', label:'真人半身', src:'/cover-faces/portrait.jpg', contain:false },
  { id:'cutout', label:'真人头像', src:'/cover-faces/cutout.png', contain:true },
  { id:'cartoon', label:'3D 卡通', src:'/cover-faces/cartoon.jpg', contain:true },
]
const initialDraft={
  script:'', focus:'', highlight:'', creativeIdea:'', directions:[], faceMode:'default', facePreset:'portrait',
  titles:[], selectedTitleIndex:-1, copies:[], selectedCopyIndex:-1,
}
const directionOptions=[
  { id:'subject', label:'突出主体', prompt:'突出主体：放大前景核心主体与关键结果道具，画面焦点一眼锁定。' },
  { id:'perspective', label:'强透视效果', prompt:'强透视效果：使用广角、近大远小纵深或仰拍/俯拍机位，强化空间冲击力。' },
  { id:'funny', label:'搞笑抽象', prompt:'搞笑抽象：加入反差幽默、夸张表情或脑洞视觉隐喻，制造一眼发笑的记忆点。' },
  { id:'composition', label:'强调构图', prompt:'强调构图：突出画面几何秩序、视觉引导线、前后层次或左右对比张力。' },
]

function loadDrafts() {
  try { return JSON.parse(localStorage.getItem(coverKey)||'{}') || {} }
  catch { return {} }
}

function saveDraft(key,value) {
  try { localStorage.setItem(coverKey,JSON.stringify({ ...loadDrafts(),[key]:value })) }
  catch {}
}

function readFile(file) {
  return new Promise((resolve,reject)=>{
    const reader=new FileReader()
    reader.onload=()=>resolve(reader.result)
    reader.onerror=()=>reject(new Error('无法读取本次参考图'))
    reader.readAsDataURL(file)
  })
}

function feishuLink(text) {
  try {
    const url=new URL(text.trim())
    return url.protocol==='https:' && !url.username && !url.password && !url.port &&
      (url.hostname.endsWith('.feishu.cn') || url.hostname.endsWith('.larksuite.com')) && /^\/(docx|wiki)\/[A-Za-z0-9]+\/?$/.test(url.pathname)
  } catch { return false }
}

export function CoverWorkspace({ projects, refreshAuth, workspaceProjectId, onProjectChange, workflow, onSaveOutput }) {
  const [mode,setMode]=useState('ai')
  const [standaloneProject,setStandaloneProject]=useState('')
  const documentCache=useRef(new Map())
  const projectId=(workspaceProjectId ?? standaloneProject) || generalKey
  const project=projects.find(item=>item.id===projectId)
  function switchProject(id) {
    const next=id===generalKey ? '' : id
    if (onProjectChange) onProjectChange(next)
    else setStandaloneProject(next)
  }
  return <div className="cover-modes">
    <div className="tabs cover-mode-tabs">
      <button className={mode==='ai'?'active':''} aria-pressed={mode==='ai'} onClick={()=>setMode('ai')}>AI 生成</button>
      <button className={mode==='layout'?'active':''} aria-pressed={mode==='layout'} onClick={()=>setMode('layout')}>上传图片排版</button>
    </div>
    <div hidden={mode!=='ai'}><AICoverWorkspace key={projectId} projectId={projectId} projects={projects} project={project}
      workflow={workflow} refreshAuth={refreshAuth} switchProject={switchProject} documentCache={documentCache.current} onSaveOutput={onSaveOutput}/></div>
    <div hidden={mode!=='layout'}><CoverLayout/></div>
  </div>
}

function AICoverWorkspace({ projectId, projects, project, workflow, refreshAuth, switchProject, documentCache, onSaveOutput }) {
  const [draft,setDraft]=useState(()=>({ ...initialDraft,...loadDrafts()[projectId]?.draft }))
  const [results,setResults]=useState(()=>loadDrafts()[projectId]?.results || [])
  const [selected,setSelected]=useState('')
  const [face,setFace]=useState(null)
  const [facePreview,setFacePreview]=useState('')
  const [busy,setBusy]=useState(false)
  const [saving,setSaving]=useState(false)
  const [finalizing,setFinalizing]=useState(false)
  const [adapting,setAdapting]=useState(false)
  const [problem,setProblem]=useState('')
  const [feedback,setFeedback]=useState('')
  const [view,setView]=useState(()=>results[0]?.imageUrl ? 'image' : results.length ? 'copy' : 'image')
  const [contentTab,setContentTab]=useState('script')
  const [packaging,setPackaging]=useState(false)
  const [packageError,setPackageError]=useState('')
  const [documentLink,setDocumentLink]=useState(null)
  const [documentData,setDocumentData]=useState(null)
  const [documentStatus,setDocumentStatus]=useState('')
  const [documentError,setDocumentError]=useState('')
  const input=useRef(null)
  const lastRead=useRef(null)
  const authRefresh=useRef(refreshAuth)
  authRefresh.current=refreshAuth
  const result=results.find(item=>item.id===selected) || results[0]
  const projectUrl=project?.link || ''
  const shownLink=documentLink ?? (feishuLink(projectUrl) ? projectUrl : '')
  const projectScript=project ? workflow?.steps?.script?.text || '' : ''
  const scriptText=(documentData?.text || draft.script || projectScript || '').slice(0,sourceLimit)
  const titles=Array.isArray(draft.titles) ? draft.titles : []
  const copies=Array.isArray(draft.copies) ? draft.copies : []
  const activeTitleIndex=Number.isInteger(draft.selectedTitleIndex) && draft.selectedTitleIndex>=0 && draft.selectedTitleIndex<titles.length ? draft.selectedTitleIndex : -1
  const activeCopyIndex=Number.isInteger(draft.selectedCopyIndex) && draft.selectedCopyIndex>=0 && draft.selectedCopyIndex<copies.length ? draft.selectedCopyIndex : -1
  const confirmedTitle=activeTitleIndex>=0 ? titles[activeTitleIndex]?.text || '' : ''
  const confirmedCopy=activeCopyIndex>=0 ? copies[activeCopyIndex]?.text || '' : ''
  const sourceText=scriptText || confirmedCopy || confirmedTitle || copies[0]?.text || titles[0]?.text || ''
  const isMobileNoAi=typeof window !== 'undefined' && !hasNativeCliBridge() && window.matchMedia?.('(max-width: 860px)').matches

  useEffect(()=>{
    if (!face) { setFacePreview(''); return }
    const url=URL.createObjectURL(face)
    setFacePreview(url)
    return ()=>URL.revokeObjectURL(url)
  },[face])

  function patchDraft(partial) {
    setDraft(prev => {
      const next = { ...prev, ...partial }
      saveDraft(projectId, { draft: next, results })
      return next
    })
  }

  const analyzeScript=useCallback(async (rawScript)=>{
    const clean=(rawScript || '').trim()
    if (clean.length < 10) {
      setPackageError('脚本内容不足 10 字，请先同步飞书脚本或输入内容')
      return
    }
    setPackaging(true)
    setPackageError('')
    try {
      let data = null
      if (hasNativeCliBridge()) {
        const stripEmoji = s => String(s || '').replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, '').replace(/\s{2,}/g, ' ').trim()
        const sys = [
          '你是“设计师黄白”的视频标题与小红书文案助手。只返回一个 JSON 对象，不要 markdown 代码块或额外解释：',
          '- titles：长度 6 的数组，每项 {"text":"16-26字纯文字标题，严禁任何emoji或图形符号"}，覆盖：极速看懂型、拆解步数型、对比盘点型、轻悬念反差型、结果冲击型、第一人称实测型。',
          '- copies：长度 2 的数组，每项 {"label":"干货拆解版/轻口播分享版","text":"150-240字小红书发布文案，末尾带3-5个#标签"}。',
        ].join('\n')
        for (const provider of ['codex-cli', 'antigravity-cli']) {
          try {
            const res = await callNativeCli({ op: 'chat', provider, system: sys, prompt: clean.slice(0, 12000), model: 'default' })
            const parsed = JSON.parse((res.reply || '').match(/\{[\s\S]*\}/)?.[0] || '{}')
            const titles = (Array.isArray(parsed.titles) ? parsed.titles : []).map(t => ({ text: stripEmoji(typeof t === 'string' ? t : t?.text) })).filter(t => t.text).slice(0, 6)
            const copies = (Array.isArray(parsed.copies) ? parsed.copies : []).map((c, i) => ({ label: (typeof c === 'object' && c?.label) || (i === 0 ? '干货拆解版' : '轻口播分享版'), text: String(typeof c === 'string' ? c : c?.text || '').trim() })).filter(c => c.text).slice(0, 2)
            if (titles.length && copies.length) { data = { titles, copies }; break }
          } catch {}
        }
      }
      if (!data) {
        const response=await fetch('/api/workbench',{
          method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({ action:'content.package', input:{ script:clean } }),
        })
        data=await response.json().catch(()=>({}))
        if (response.status===401) await authRefresh.current?.()
        if (!response.ok) throw new Error(data.error || 'AI 分析脚本失败，请重试')
      }
      patchDraft({
        titles: data.titles || [],
        selectedTitleIndex: -1,
        copies: data.copies || [],
        selectedCopyIndex: -1,
      })
      setContentTab('title')
    } catch (error) {
      setPackageError(error.message || 'AI 分析脚本失败，请重试')
    } finally {
      setPackaging(false)
    }
  },[projectId, results])

  const syncDocument=useCallback(async (rawLink, useCache, autoAnalyze)=>{
    const url=rawLink.trim()
    if (!feishuLink(url)) {
      setDocumentError('请填写飞书文档或知识库文档链接')
      return
    }
    lastRead.current?.abort()
    const cacheKey=projectId+'\n'+url.split(/[?#]/,1)[0]
    const existing=useCache && documentCache.get(cacheKey)
    setDocumentError('')
    if (existing) {
      setDocumentData(existing)
      setDocumentStatus('ready')
      patchDraft({ script: existing.text })
      if (autoAnalyze) await analyzeScript(existing.text)
      return
    }
    const controller=new AbortController()
    lastRead.current=controller
    setDocumentStatus('loading')
    try {
      const response=await fetch('/api/workbench',{
        method:'POST',headers:{'Content-Type':'application/json'},signal:controller.signal,
        body:JSON.stringify({ action:'content.read',input:{ projectId:projectId===generalKey ? '' : projectId,url } }),
      })
      const data=await response.json().catch(()=>({}))
      if (controller.signal.aborted) return
      if (response.status===401) await authRefresh.current?.()
      if (controller.signal.aborted) return
      if (!response.ok) throw new Error(data.error || '飞书正文暂时无法读取')
      if (typeof data.text!=='string' || !data.text.trim()) throw new Error('这份飞书文档没有可用于生成的正文')
      documentCache.set(cacheKey,data)
      setDocumentData(data)
      setDocumentStatus('ready')
      patchDraft({ script: data.text })
      if (autoAnalyze) await analyzeScript(data.text)
    } catch (error) {
      if (controller.signal.aborted) return
      setDocumentStatus('failed')
      setDocumentError(error.message || '同步失败，请检查飞书文档权限后再试')
    }
  },[documentCache,projectId,analyzeScript])

  useEffect(()=>{
    if (feishuLink(projectUrl)) syncDocument(projectUrl,true,false)
    return ()=>lastRead.current?.abort()
  },[projectUrl,syncDocument])

  useEffect(()=>{
    let cancelled=false
    const loadHistory=()=>{
      if (document.hidden) return
      const params=new URLSearchParams({ coverHistory:'1', projectId })
      if (feishuLink(shownLink)) params.set('docUrl', shownLink.trim())
      fetch('/api/workbench?'+params.toString())
        .then(r=>r.ok ? r.json() : null)
        .then(data=>{
          if (cancelled || !data?.items) return
          if (data.items.length) {
            setResults(data.items)
            const finalItem=data.items.find(i=>i.isFinal)
            setSelected(prev=>data.items.some(i=>i.id===prev) ? prev : (finalItem?.id || data.items[0].id))
          }
        })
        .catch(()=>{})
    }
    loadHistory()
    const timer=setInterval(loadHistory, 15000)
    addEventListener('focus', loadHistory)
    document.addEventListener('visibilitychange', loadHistory)
    return ()=>{
      cancelled=true
      clearInterval(timer)
      removeEventListener('focus', loadHistory)
      document.removeEventListener('visibilitychange', loadHistory)
    }
  },[projectId, shownLink])

  function updateDraft(key,value) {
    const next={ ...draft,[key]:value }
    setDraft(next)
    saveDraft(projectId,{draft:next,results})
  }

  async function generate(event) {
    event.preventDefault()
    if (busy) return
    setProblem('')
    setFeedback('')
    if (sourceText.trim().length < 20) { setProblem('请至少输入 20 字脚本或文案'); return }
    if (draft.faceMode==='custom' && !face) { setProblem('请先上传本次使用的人脸参考图'); return }
    setBusy(true)
    try {
      const selectedDirs = Array.isArray(draft.directions) ? draft.directions : []
      const directionPrompt = directionOptions.filter(opt => selectedDirs.includes(opt.id)).map(opt => opt.prompt).join(' ')
      const body={
        script:sourceText,
        docUrl:feishuLink(shownLink) ? shownLink.trim() : '',
        docTitle:documentData?.title || project?.name || '',
        projectId:projectId===generalKey ? '' : projectId,
        focus:draft.focus,
        creative:{
          firstSight:draft.focus || '',
          highlight:draft.highlight || '',
          idea:draft.creativeIdea || '',
        },
        directions:selectedDirs,
        direction:directionPrompt,
        faceMode:draft.faceMode,
        ...(draft.faceMode==='default' ? { facePreset:draft.facePreset || 'portrait' } : {}),
        ...(draft.faceMode==='custom' ? { face:await readFile(face) } : {}) }
      const response=await fetch('/api/workbench?cover=1',{
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),
      })
      const item=await response.json().catch(()=>({}))
      if (response.status===401) await refreshAuth?.()
      if (!response.ok) throw new Error(item.error||'生成暂时失败，请稍后重试')
      const updated=[item,...results.filter(r=>r.id!==item.id)].slice(0,24)
      saveDraft(projectId,{ draft,results:updated })
      setResults(updated)
      setSelected(item.id)
      setView(item.imageUrl?'image':'copy')
    } catch (error) { setProblem(error.message) }
    finally { setBusy(false) }
  }

  async function selectFinalCover(item) {
    if (!item || finalizing) return
    setFinalizing(true)
    setFeedback('')
    try {
      const response=await fetch('/api/workbench',{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({ action:'cover.finalize', input:{ id:item.id, docKey:item.docKey || '' } }),
      })
      const data=await response.json().catch(()=>({}))
      if (response.status===401) await refreshAuth?.()
      if (!response.ok) throw new Error(data.error || '设置最终封面失败')
      if (Array.isArray(data.items) && data.items.length) {
        setResults(data.items)
        saveDraft(projectId,{ draft,results:data.items })
      }
      setFeedback('已确认最终封面，同文档其他旧版本将在 2 天后自动清理')
    } catch (error) { setFeedback(error.message) }
    finally { setFinalizing(false) }
  }

  async function generateHorizontal(item) {
    if (!item || adapting) return
    setAdapting(true)
    setFeedback('')
    try {
      const response=await fetch('/api/workbench',{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({ action:'cover.adaptHorizontal', input:{ id:item.id, docKey:item.docKey || '' } }),
      })
      const data=await response.json().catch(()=>({}))
      if (response.status===401) await refreshAuth?.()
      if (!response.ok) throw new Error(data.error || '生成横版封面失败')
      if (Array.isArray(data.items) && data.items.length) {
        setResults(data.items)
        saveDraft(projectId,{ draft,results:data.items })
      }
      setFeedback('已基于最终封面生成 16:9 和 4:3 横版封面')
    } catch (error) { setFeedback(error.message) }
    finally { setAdapting(false) }
  }

  async function saveOutput() {
    if (!project || !result || !onSaveOutput || saving) return
    setSaving(true)
    setFeedback('')
    try {
      await onSaveOutput(project.id,{
        ...(result.imageUrl ? { coverImageUrl:result.imageUrl } : {}),
        ...(result.coverTitle ? { coverTitle:result.coverTitle } : {}),
        post:result.post || '',titles:result.titles || [],
      })
      setFeedback('已保存到「'+project.name+'」')
    } catch (error) { setFeedback(error.message || '无法保存，请稍后重试') }
    finally { setSaving(false) }
  }

  async function copy(text) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
      } else {
        const ta = document.createElement('textarea')
        ta.value = text
        ta.style.cssText = 'position:fixed;left:-9999px;top:0'
        document.body.appendChild(ta)
        ta.select()
        if (!document.execCommand('copy')) throw new Error('copy failed')
        document.body.removeChild(ta)
      }
      setFeedback('已复制')
    } catch { setFeedback('无法访问剪贴板，可选择文字后复制') }
  }

  function changeFile(file) {
    if (file && (!['image/jpeg','image/png','image/webp'].includes(file.type) || file.size>2*1024*1024)) {
      setProblem('参考图需为 2 MB 以内的 JPG、PNG 或 WebP')
      return
    }
    setProblem('')
    setFace(file)
  }

  return <div className={'cover-workspace' + (isMobileNoAi ? ' is-mobile-no-ai' : '')}>
    <Card className="panel cover-panel cover-form-card">
      <div className="panel-head">
        <div className="cover-panel-title">
          <h2>封面与文案</h2>
          {isMobileNoAi
            ? <span className="cover-skill-badge">与桌面端实时同步</span>
            : <>
              <span className="cover-skill-badge">内置 · 黄白封面 Skill</span>
              <span className="cover-skill-badge">生图 · LibTV CLI</span>
            </>}
        </div>
      </div>
      <form className="cover-form" onSubmit={generate}>
        <label>关联项目<select value={projectId} onChange={event=>switchProject(event.target.value)} disabled={busy||saving}>
          <option value={generalKey}>暂不关联</option>{projects.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>
        <div className="cover-document">
          <label htmlFor="cover-document-link">飞书文档</label>
          <div className="cover-document-row">
            <input id="cover-document-link" inputMode="url" value={shownLink} maxLength={3000} placeholder="粘贴脚本或项目文档的飞书链接"
              onChange={event=>{setDocumentLink(event.target.value);setDocumentError('')}} disabled={busy}
              onKeyDown={event=>{
                if (event.key!=='Enter' || event.nativeEvent.isComposing) return
                event.preventDefault()
                if (shownLink.trim() && documentStatus!=='loading') syncDocument(shownLink,false,true)
              }}/>
            <Button type="button" size="sm" variant="outline" disabled={busy||documentStatus==='loading'||!shownLink.trim()}
              onClick={()=>syncDocument(shownLink,false,true)}>
              {documentStatus==='loading'?<LoaderCircle size={14} className="cover-spinning"/>:<RefreshCw size={14}/>}
              {documentStatus==='loading'?'同步中…':documentData?'重新同步':'同步正文'}
            </Button>
          </div>
          {documentData && <div className="cover-document-source" role="status">
            <FileText size={14}/><span>{documentData.title || '已读取飞书正文'}</span>
            {feishuLink(documentData.sourceUrl || '') && <a href={documentData.sourceUrl} target="_blank" rel="noreferrer">查看原文<ArrowUpRight size={13}/></a>}
          </div>}
          {documentError && <p className="form-error" role="alert">{documentError}</p>}
        </div>
        <div className="cover-source">
          <div className="cover-source-head">
            <div className="tabs cover-source-tabs" aria-label="内容区切换">
              {sourceTabs.map(([key,label])=><button key={key} type="button" className={contentTab===key?'active':''}
                aria-pressed={contentTab===key} disabled={busy}
                onClick={()=>setContentTab(key)}>
                {label}
                {key==='title' && titles.length>0 && <em>{titles.length}</em>}
                {key==='copy' && copies.length>0 && <em>{copies.length}</em>}
              </button>)}
            </div>
            {!isMobileNoAi && <Button type="button" size="xs" variant="outline" disabled={busy||packaging||scriptText.trim().length<10}
              onClick={()=>analyzeScript(scriptText)}>
              {packaging ? <LoaderCircle size={13} className="cover-spinning"/> : <WandSparkles size={13}/>}
              {packaging ? 'AI 分析中…' : titles.length ? '重新生成' : 'AI 生成标题与文案'}
            </Button>}
          </div>

          {packaging && <p className="cover-packaging-status" role="status"><LoaderCircle size={14} className="cover-spinning"/>AI 正在读取飞书脚本，生成 6 个视频标题和 2 个视频文案…</p>}
          {packageError && <p className="form-error" role="alert">{packageError}</p>}

          {contentTab==='title' && (titles.length > 0 ? <div className="cover-title-grid">
            {titles.map((item, idx) => {
              const confirmed = idx === activeTitleIndex
              const dimmed = activeTitleIndex >= 0 && !confirmed
              return <div key={idx} className={'cover-title-option' + (confirmed ? ' is-confirmed' : '') + (dimmed ? ' is-dimmed' : '')}>
                <input value={item.text} maxLength={120} aria-label={'视频标题 ' + (idx + 1)}
                  onChange={e => {
                    const next = titles.map((t, i) => i === idx ? { ...t, text: e.target.value } : t)
                    patchDraft({ titles: next })
                  }}/>
                <div className="cover-option-actions">
                  <button type="button" className="cover-option-copy" onClick={() => copy(item.text)} title="复制标题" aria-label="复制标题"><Copy size={13}/></button>
                  <button type="button" className={'cover-option-check' + (confirmed ? ' is-checked' : '')}
                    aria-pressed={confirmed}
                    title={confirmed ? '已确认此标题（点击取消）' : '确认使用此标题'}
                    aria-label={confirmed ? '已确认此标题' : '确认使用此标题'}
                    onClick={() => patchDraft({ selectedTitleIndex: confirmed ? -1 : idx })}>
                    <Check size={14}/>
                  </button>
                </div>
              </div>
            })}
          </div> : <div className="cover-tab-empty">
            <p>{isMobileNoAi ? '在电脑端生成标题后会自动同步到这里，也可切到「飞书脚本」同步查看正文。' : '粘贴飞书链接并点「同步正文」，AI 会自动生成 6 个视频标题供选择。'}</p>
            {!isMobileNoAi && scriptText.trim().length >= 10 && <Button type="button" size="sm" variant="outline" disabled={packaging} onClick={() => analyzeScript(scriptText)}><WandSparkles size={14}/>立即根据当前脚本生成</Button>}
          </div>)}

          {contentTab==='copy' && (copies.length > 0 ? <div className="cover-copy-list">
            {copies.map((item, idx) => {
              const confirmed = idx === activeCopyIndex
              const dimmed = activeCopyIndex >= 0 && !confirmed
              return <div key={idx} className={'cover-copy-option' + (confirmed ? ' is-confirmed' : '') + (dimmed ? ' is-dimmed' : '')}>
                <textarea rows={6} maxLength={4000} aria-label={'视频文案 ' + (idx + 1)}
                  value={item.text || ''}
                  onChange={e => {
                    const next = copies.map((c, i) => i === idx ? { ...c, text: e.target.value } : c)
                    patchDraft({ copies: next })
                  }}/>
                <div className="cover-option-actions cover-option-actions-col">
                  <button type="button" className={'cover-option-check' + (confirmed ? ' is-checked' : '')}
                    aria-pressed={confirmed}
                    title={confirmed ? '已确认此文案（点击取消）' : '确认使用此文案'}
                    aria-label={confirmed ? '已确认此文案' : '确认使用此文案'}
                    onClick={() => patchDraft({ selectedCopyIndex: confirmed ? -1 : idx })}>
                    <Check size={14}/>
                  </button>
                  <button type="button" className="cover-option-copy" onClick={() => copy(item.text || '')} title="复制文案" aria-label="复制文案"><Copy size={13}/></button>
                </div>
              </div>
            })}
          </div> : <div className="cover-tab-empty">
            <p>{isMobileNoAi ? '在电脑端生成文案后会自动同步到这里，可随时一键复制发布。' : '同步飞书脚本后，AI 会自动生成 2 个视频文案供选择。'}</p>
            {!isMobileNoAi && scriptText.trim().length >= 10 && <Button type="button" size="sm" variant="outline" disabled={packaging} onClick={() => analyzeScript(scriptText)}><WandSparkles size={14}/>立即根据当前脚本生成</Button>}
          </div>)}

          {contentTab==='script' && <>
            <textarea id="cover-source-content" value={scriptText} maxLength={sourceLimit} rows={7}
              placeholder="点击上方「同步正文」自动读取飞书脚本，也可直接粘贴脚本正文…"
              onChange={event => {
                setDocumentData(null)
                updateDraft('script', event.target.value)
              }} disabled={busy}/>
            {(documentData?.truncated || scriptText.length >= sourceLimit) &&
              <small>长文仅使用开头 {sourceLimit.toLocaleString('zh-CN')} 字。</small>}
          </>}
        </div>
        {!isMobileNoAi && <>
        <fieldset className="cover-creative">
          <legend>封面创意 <small>可选，填得越具体出图越准</small></legend>
          <label>希望观众第一眼看到什么？
            <input value={draft.focus || ''} maxLength={240} onChange={event=>updateDraft('focus',event.target.value)} placeholder="例如：手机里的 3D 角色跳出屏幕 / 前后对比的惊艳结果" disabled={busy}/>
          </label>
          <label>这个视频最有意思的点在哪里？
            <input value={draft.highlight || ''} maxLength={240} onChange={event=>updateDraft('highlight',event.target.value)} placeholder="例如：3 分钟手搓出来的黑客松作品直接惊呆评委" disabled={busy}/>
          </label>
          <label>这个封面的创意点在哪里？
            <input value={draft.creativeIdea || ''} maxLength={240} onChange={event=>updateDraft('creativeIdea',event.target.value)} placeholder="例如：人物拿着放大镜/魔法道具，把枯燥流程变成戏谑视觉隐喻" disabled={busy}/>
          </label>
        </fieldset>
        <fieldset className="cover-directions">
          <legend>构图方向 <small>可多选，不选则由系统自动匹配</small></legend>
          <div className="cover-direction-grid" role="group" aria-label="构图方向（可多选）">
            {directionOptions.map(opt => {
              const list = Array.isArray(draft.directions) ? draft.directions : []
              const active = list.includes(opt.id)
              return <button key={opt.id} type="button" className={'cover-direction-chip' + (active ? ' is-active' : '')}
                aria-pressed={active} disabled={busy}
                onClick={() => {
                  const next = active ? list.filter(id => id !== opt.id) : [...list, opt.id]
                  updateDraft('directions', next)
                }}>
                {active && <Check size={13}/>}
                <span>{opt.label}</span>
              </button>
            })}
          </div>
        </fieldset>
        <fieldset className="cover-face">
          <legend>人物参考</legend>
          <div className="cover-face-presets" role="radiogroup" aria-label="内置人物参考图">
            {presetFaces.map(preset => {
              const active = draft.faceMode === 'default' && (draft.facePreset || 'portrait') === preset.id
              return <button key={preset.id} type="button" className={'cover-preset-card' + (active ? ' is-active' : '')}
                aria-pressed={active} disabled={busy}
                onClick={() => {
                  const next = { ...draft, faceMode: 'default', facePreset: preset.id }
                  setDraft(next)
                  saveDraft(projectId, { draft: next, results })
                }}>
                <span className={'cover-preset-thumb' + (preset.contain ? ' is-contain' : '')}>
                  <img src={preset.src} alt={preset.label}/>
                  {active && <span className="cover-preset-check"><Check size={12}/></span>}
                </span>
                <strong>{preset.label}</strong>
              </button>
            })}
          </div>
          <div className="cover-face-extra">
            <input ref={input} type="file" accept="image/jpeg,image/png,image/webp" tabIndex={-1} className="sr-only" aria-label="人脸参考图文件" onChange={event => {
              const file = event.target.files[0] || null
              event.target.value = ''
              if (file) {
                changeFile(file)
                updateDraft('faceMode', 'custom')
              }
            }}/>
            <Button type="button" size="sm" variant={draft.faceMode === 'custom' ? 'default' : 'outline'} disabled={busy}
              onClick={() => input.current?.click()}>
              <ImagePlus size={14}/>{draft.faceMode === 'custom' && face ? '更换上传图' : '上传'}
            </Button>
            <Button type="button" size="sm" variant={draft.faceMode === 'none' ? 'default' : 'outline'} disabled={busy}
              onClick={() => updateDraft('faceMode', 'none')}>
              不使用参考
            </Button>
          </div>
          {draft.faceMode === 'custom' && facePreview && <div className="cover-reference cover-reference-card">
            <div className="cover-reference-photo"><img src={facePreview} alt="本次上传的人脸参考"/></div>
            <div><strong>已上传参考图</strong><small>{face?.name || '将作为本次生成的人物参考'}</small></div>
            <Button type="button" variant="ghost" size="icon-sm" aria-label="清除参考图" onClick={() => { changeFile(null); updateDraft('faceMode', 'default') }} disabled={busy}><X size={15}/></Button>
          </div>}
        </fieldset>
        {problem && <p className="form-error" role="alert">{problem}</p>}
        <div className="cover-submit">
          <Button type="submit" disabled={busy || sourceText.trim().length<20 || (draft.faceMode==='custom' && !face)}>
            {busy?<LoaderCircle className="cover-spinning" size={16}/>:<WandSparkles size={16}/>}
            {busy?'生成中…':results.length?'再生成一版':'生成封面与文案'}
          </Button>
          {busy && <small role="status">正在生成，请保持此页面打开。</small>}
        </div>
        </>}
      </form>
    </Card>
    <Card className="panel cover-panel cover-result-card">
      <div className="panel-head"><div><h2>生成结果</h2>{(result?.style || result?.engine) && <p>{[result.style, result.engine].filter(Boolean).join(' · ')}</p>}</div>
        {result && <div className="tabs"><button type="button" className={view==='image'?'active':''} aria-pressed={view==='image'} onClick={()=>setView('image')}>封面</button><button type="button" className={view==='copy'?'active':''} aria-pressed={view==='copy'} onClick={()=>setView('copy')}>文案</button></div>}
      </div>
      {results.length>1 && <div className="cover-versions">{results.map((item,index)=><Button key={item.id} size="sm" disabled={saving} variant={result.id===item.id?'secondary':'ghost'} onClick={()=>{setSelected(item.id);setFeedback('');setView(item.imageUrl?'image':'copy')}}>
        {item.isFinal && <Check size={12}/>}
        第 {results.length-index} 版{item.isFinal ? ' · 最终版' : item.expiresAt ? ' · 待清理' : ''}
      </Button>)}</div>}
      {!result ? <div className="cover-empty"><ImageIcon size={29}/><p>生成后的封面和文案会显示在这里。</p></div> : <div className="cover-result">
        {result.warning && <p className="cover-warning" role="status">{result.warning}</p>}
        {view==='image' ? result.imageUrl ? <>
          <div className="cover-preview"><img src={result.imageUrl} alt="生成的封面" referrerPolicy="no-referrer"/></div>
          <div className="cover-result-actions">
            <Button type="button" size="sm" variant={result.isFinal ? 'default' : 'outline'} disabled={finalizing || adapting}
              onClick={() => selectFinalCover(result)}>
              <Check size={14}/>{result.isFinal ? '已选定为最终封面' : finalizing ? '确认中…' : '设为最终封面'}
            </Button>
            {result.isFinal && <Button type="button" size="sm" variant="outline" disabled={adapting || finalizing}
              onClick={() => generateHorizontal(result)}>
              {adapting ? <LoaderCircle size={14} className="cover-spinning"/> : <WandSparkles size={14}/>}
              {adapting ? '正在延展双横版…' : (result.variants?.['16:9'] || result.variants?.['4:3']) ? '重新生成 16:9 / 4:3' : '延展 16:9 与 4:3 横版'}
            </Button>}
            <Button asChild size="sm" variant="outline">{result.imageUrl.startsWith('/')?
              <a href={result.imageUrl} download={(project?.name||'短视频')+'-封面-3x4.'+result.imageUrl.split('.').at(-1)}><Download size={15}/> 下载 3:4 原图</a>:
              <a href={result.imageUrl} target="_blank" rel="noopener noreferrer"><ArrowUpRight size={15}/> 打开原图</a>}
            </Button>
            {result.canvasUrl && <Button asChild size="sm" variant="outline">
              <a href={result.canvasUrl} target="_blank" rel="noopener noreferrer"><ArrowUpRight size={15}/> 在 LibTV 画布中打开</a>
            </Button>}
          </div>
          {result.expiresAt && !result.isFinal && <p className="cover-cleanup-note">未选为最终版，将于 2 天后自动从历史记录中清理。</p>}
          {(result.variants?.['16:9']?.imageUrl || result.variants?.['4:3']?.imageUrl) && <div className="cover-variants-grid">
            {['16:9', '4:3'].map(ratio => {
              const v = result.variants?.[ratio]
              if (!v?.imageUrl) return null
              return <div key={ratio} className="cover-variant-card">
                <div className="cover-variant-head">
                  <strong>{ratio} 横版</strong>
                  <a href={v.imageUrl} download={(project?.name||'短视频')+'-封面-'+ratio.replace(':','x')+'.'+v.imageUrl.split('.').at(-1)}><Download size={13}/>下载</a>
                </div>
                <img src={v.imageUrl} alt={ratio + ' 横版封面'} referrerPolicy="no-referrer"/>
              </div>
            })}
          </div>}
        </> : <div className="cover-empty"><ImageIcon size={24}/><p>本次没有返回封面图。</p></div> : <>
          {result.titles?.length>0 && <section className="cover-copy"><h3>标题候选</h3>
            {result.titles.map((title,index)=><div key={index}><p>{title}</p><Button size="xs" variant="ghost" onClick={()=>copy(title)} aria-label={'复制标题 '+(index+1)}><Copy size={13}/>复制</Button></div>)}
          </section>}
          {result.post && <section className="cover-copy"><div><h3>发布正文</h3><Button size="xs" variant="ghost" onClick={()=>copy(result.post)}><Copy size={13}/>复制</Button></div><p className="cover-post">{result.post}</p></section>}
        </>}
        {project && onSaveOutput && <div className="cover-save">
          <Button type="button" size="sm" variant="outline" onClick={saveOutput} disabled={busy||saving}>
            {saving?'正在保存…':result.imageUrl?'采用并存到项目':'把文案存到项目'}
          </Button>
        </div>}
        {feedback && <p role="status">{feedback}</p>}
      </div>}
    </Card>
  </div>
}
