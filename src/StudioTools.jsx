import { useConfirm } from './components/ui/confirm.jsx'
import { FileDrop, fileDrop } from './FileDrop.jsx'
import React, { useLayoutEffect, useRef, useState } from 'react'
import { ArrowUpRight, Download, FileText, Play, Plus, Search, Sparkles, X } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { hasNativeCliBridge, runLocalCliChat } from './local-cli-bridge.js'
import { groupedRows, writingRows } from './studio-writing.js'
import { coverDocumentUrl } from './cover-draft.js'
import { extractVideoShare } from './topic-week.js'

export async function reply(result) {
  if (!result.prompt) return result.text
  const { reply: output } = await runLocalCliChat({ system: result.system, prompt: result.prompt })
  if (!output?.trim()) throw new Error('本机 AI 未返回正文')
  return output.trim()
}

function ReferenceVideo({ projectId, file, remove, active }) {
  const player = useRef(null)
  const [status, setStatus] = useState('ready')
  const url = '/api/workbench?' + new URLSearchParams({ projectId, studioFile: file.id })

  useLayoutEffect(() => {
    const media = player.current
    return () => media?.pause()
  }, [])

  function select(video) {
    if (active.current !== video) active.current?.pause()
    active.current = video
  }

  async function play() {
    const video = player.current
    select(video)
    setStatus('loading')
    video.src = url + '&preview=video'
    try {
      await video.play()
    } catch (error) {
      setStatus(error.name === 'AbortError' ? 'ready' : 'error')
    }
  }

  return <figure className="studio-reference">
    <div className="studio-reference-screen">
      <video ref={player} aria-label={file.name} poster={url + '&preview=poster'} playsInline preload="none"
        controls={status === 'started'} onPlay={e => select(e.currentTarget)}
        onPlaying={() => setStatus('started')} onError={() => setStatus('error')}/>
      {status !== 'started' && <button type="button" onClick={play} disabled={status === 'loading'}
        aria-label={(status === 'error' ? '重试播放 ' : '播放 ') + file.name}>
        {status === 'ready' ? <Play size={22} fill="currentColor"/> :
          <span role="status">{status === 'loading' ? '正在准备预览…' : '预览失败，点击重试或下载原片'}</span>}
      </button>}
    </div>
    <figcaption>
      <span title={file.name}>{file.name}</span>
      <a download={file.name} href={url} title="下载原片" aria-label={'下载原片 ' + file.name}><Download size={16}/></a>
      <Button type="button" variant="ghost" size="icon-sm" aria-label={'移除 ' + file.name} title="移除" onClick={remove}><X/></Button>
    </figcaption>
  </figure>
}

export function StudioInputs({ compact, project, step, current, draft, update, act, work, save, request }) {
  const topic = step.key === 'topic'
  const [result, setResult] = useState()
  const activeVideo = useRef(null)
  const files = draft.files || []
  const links = draft.links || []
  const topicRefs = draft.topicRefs || []
  const projectId = project.id

  function record(fields) {
    return act('record', () => save('workflow.step', projectId, {
      ...draft,
      ...fields,
      key: step.key,
      baseUpdatedAt: current.updatedAt || '',
    }))
  }

  // A4: Adding a reference only marks the step as 'draft' (进行中), never auto-completing 'done'.
  function addTopicReference(item) {
    const refEntry = { id: item.id || '', title: item.title || '', url: item.url || '' }
    const exists = topicRefs.some(r => (r.id && r.id === refEntry.id) || (r.url && r.url === refEntry.url))
    const nextRefs = exists ? topicRefs : [...topicRefs, refEntry]
    return record({ topicRefs: nextRefs, adopted: false })
  }

  function removeTopicReference(target) {
    const nextRefs = topicRefs.filter(r =>
      (target.id ? r.id !== target.id : true) &&
      (target.url ? r.url !== target.url : (target.id ? true : r.title !== target.title))
    )
    return record({ topicRefs: nextRefs, adopted: false })
  }

  function insertSuggestionToDraft(text) {
    const next = [draft.text, text].filter(Boolean).join('\n\n')
    if (next.length > 36000) return act('record', () => { throw new Error('选题内容已超过 36000 字') })
    update({ text: next })
  }

  function changeLink(value, index) {
    const changes = {}
    if (topic) {
      const share = extractVideoShare(value)
      if (share.url) {
        if (!draft.text && share.title) changes.text = share.title
        value = share.url
      }
    } else if (/^(localhost|127\.0\.0\.1|\[::1\])[:/]/i.test(value)) value = 'http://' + value
    if (index < 0) changes.link = value
    else changes.links = links.map((link, i) => i === index ? value : link)
    setResult(null)
    update(changes)
  }

  async function attach(list) {
    if (files.length + list.length > 30) throw new Error('每个节点最多添加 30 个文件')
    const next = [...files]
    let baseVer = current.updatedAt || ''
    for (const file of list) {
      const query = new URLSearchParams({ studioFile: '', projectId, key: step.key, name: file.name })
      const response = await fetch('/api/workbench?' + query, { method: 'PUT', body: file })
      const uploaded = await response.json()
      if (!response.ok) throw new Error(uploaded.error || '上传失败')
      next.push(uploaded)
      update({ files: [...next] })
      // Immediately persist each uploaded file so partial batch failures never leave orphan invisible files.
      const saved = await save('workflow.step', projectId, {
        ...draft,
        files: [...next],
        key: step.key,
        baseUpdatedAt: baseVer,
      })
      const savedProj = saved?.projects?.find(p => p.id === projectId)
      baseVer = savedProj?.workflow?.steps?.[step.key]?.updatedAt || baseVer
    }
  }

  async function search(ai) {
    setResult(null)
    const found = await request('studio.search', {
      projectId, link: draft.link, text: draft.text, local: hasNativeCliBridge(), ai, videoId: files.at(-1)?.id,
    })
    setResult(found)
    if (ai) setResult({ ...found, text: await reply(found) })
  }

  const pickFiles = picked => act('upload', () => attach(picked))
  const inputs = <>
    {[draft.link || '', ...links].map((link, i) => {
      const valid = /^https?:\/\//i.test(link)
      const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])([:/?#]|$)/i.test(link)
      return <div key={i} className="studio-resource">
        <input type="text" inputMode="url" aria-label={(topic ? '参考链接' : 'Demo 链接') + (i + 1)} value={link} onChange={e => changeLink(e.target.value, i - 1)}
          placeholder={topic ? '粘贴参考视频链接或整段分享口令' : '本地或线上网址，如 localhost:3000'}/>
        {topic && i === 0 && link !== (current.link || '') && <Button type="button" size="sm" variant="outline" onClick={() => record({ link })}>{link ? '保存链接' : '移除链接'}</Button>}
        {valid && <a href={link} target="_blank" rel="noreferrer">{local ? '本机打开' : '打开'}<ArrowUpRight size={14}/></a>}
        {i > 0 && <Button type="button" variant="ghost" size="icon-sm" aria-label="移除链接" onClick={() => update({ links: links.filter((_, n) => n !== i - 1) })}><X/></Button>}
        {local && <small>本机地址仅在运行该网站的设备上可用。</small>}
      </div>
    })}
    {topic && topicRefs.length > 0 && <div className="studio-ref-pills" aria-label="已加入的参考选题">
      {topicRefs.map(ref => <div key={ref.id || ref.url || ref.title} className="studio-ref-pill">
        {ref.url ? <a href={ref.url} target="_blank" rel="noreferrer">{ref.title || ref.url}<ArrowUpRight size={12}/></a>
          : <span>{ref.title || '原创选题参考'}</span>}
        <Button type="button" size="icon-xs" variant="ghost" aria-label={'移除参考 ' + (ref.title || ref.url)} title="移除参考" onClick={() => removeTopicReference(ref)}><X size={13}/></Button>
      </div>)}
    </div>}
    {topic && current.files?.length > 0 && <div className="studio-references">
      {current.files.map(file => <ReferenceVideo key={file.id} projectId={projectId} file={file} active={activeVideo}
        remove={() => record({ files: files.filter(item => item.id !== file.id) })}/>)}
    </div>}
    {!topic && files.map(file => <div className="studio-resource studio-file" key={file.id}>
      <a download={file.name} href={'/api/workbench?' + new URLSearchParams({ projectId, studioFile: file.id })}>
        <Download size={14}/>{file.name}</a>
      <span>{file.size < 1048576 ? Math.ceil(file.size / 1024) + ' KB' : (file.size / 1048576).toFixed(2) + ' MB'}</span>
      <Button type="button" variant="ghost" size="icon-sm" aria-label={'移除 ' + file.name} onClick={() => record({ files: files.filter(item => item.id !== file.id) })}><X/></Button>
    </div>)}
    <div className="studio-AI-tools">
      <Button type="button" size="sm" variant="outline" onClick={() => update({ links: [...links, ''] })}><Plus/>{topic ? '添加补充链接' : '添加网址'}</Button>
    </div>
    <FileDrop label={topic ? '上传参考视频' : '上传 Demo 文件'} multiple accept={topic ? 'video/*' : undefined}
      hint={work === 'upload' ? '正在上传…' : (topic ? '点击或拖入视频' : '点击或拖入视频、图片、文档等文件') + ' · 单个 ≤ 500 MB'}
      disabled={Boolean(work)} onFiles={pickFiles}/>
    {topic && <>
      <div className="studio-AI-tools">
        <Button type="button" size="sm" variant="outline" onClick={() => act('find', () => search(false))}><Search/>{work === 'find' ? '正在搜索…' : '一键搜相似选题'}</Button>
        {hasNativeCliBridge() && <Button type="button" size="sm" variant="outline" onClick={() => act('idea', () => search(true))}><Sparkles/>{work === 'idea' ? '正在找选题…' : '本机 AI 找选题'}</Button>}
        <a className="studio-source" href="#topics">打开选题中台<ArrowUpRight size={14}/></a>
      </div>
      {result && <div className="studio-assist" aria-live="polite">
        {result.problem && <small role="alert">{result.problem}</small>}
        {result.title && <small>参考视频 · {result.title}</small>}
        {result.missingTitle && <small>暂未读到视频标题，已按项目资料检索。</small>}
        {result.text && <div className="studio-suggestion"><p>{result.text}</p><Button type="button" size="xs" variant="outline" onClick={() => insertSuggestionToDraft(result.text)}>填入工作稿</Button></div>}
        <strong>选题中台 · {result.matches.length ? '相似参考（加入参考后仍为进行中，定稿请点下方确认定题）' : '暂无匹配，试试补充选题方向'}</strong>
        {result.matches.map(item => {
          const alreadyAdded = topicRefs.some(r => r.id === item.id || (item.url && r.url === item.url))
          return <div key={item.id} className="studio-suggestion">
            <div>
              {item.url ? <a href={item.url} target="_blank" rel="noreferrer">{item.title || item.url} <ArrowUpRight size={12}/></a>
                : <strong>{item.title || '原创选题'}</strong>}
              <small>{item.reason}</small>
            </div>
            <Button type="button" size="xs" variant="outline" disabled={alreadyAdded} onClick={() => addTopicReference(item)}>
              {alreadyAdded ? '已加参考' : '加入参考'}
            </Button>
          </div>
        })}
      </div>}
    </>}
  </>
  return compact ? <details className="studio-extra" {...fileDrop(pickFiles, Boolean(work))}>
    <summary>拖入参考视频或查找相似选题</summary>
    <div className="studio-extra-body">{inputs}</div>
  </details> : inputs
}

export function WritingTable({ text }) {
  const rows = text && writingRows(text)
  if (!rows) return null
  return <div className="studio-table"><table><thead><tr><th>阶段</th><th>内容（口播文案）</th><th>画面说明参考</th></tr></thead>
    <tbody>{groupedRows(rows).map(({ stage, lines }, i) => lines.map(([line, shot], j) => <tr key={i + '-' + j}>
      {!j && <th rowSpan={lines.length}>{stage}</th>}<td>{line}</td><td>{shot}</td>
    </tr>))}</tbody></table></div>
}

export function WritingTools({ step, project, draft, current, work, act, request, save, update, blockers }) {
  const ask = useConfirm(project.id)
  const [instruction, setInstruction] = useState('')
  const [notice, setNotice] = useState('')
  const [proposal, setProposal] = useState('')
  const key = step.key
  const script = key === 'script'
  const name = script ? '脚本' : '大纲'
  const stepDoc = coverDocumentUrl(draft.link) || coverDocumentUrl(current.link)
  const doc = stepDoc || coverDocumentUrl(project.link)
  const targetLink = (draft.link && coverDocumentUrl(draft.link) ? draft.link : (current.link && coverDocumentUrl(current.link) ? current.link : project.link)) || ''
  const args = { projectId: project.id, key }

  async function persist(text, syncToFeishu) {
    if (text.length > 36000) throw new Error('工作稿超过 36000 字，请先精简')
    update({ text })
    const saved = await save('workflow.step', project.id, {
      ...draft,
      key,
      text,
      fromWriting: true,
      baseUpdatedAt: current.updatedAt || '',
    })
    setProposal('')
    setNotice('工作稿已保存到工作台')
    if (syncToFeishu && doc) {
      const entry = saved.projects.find(p => p.id === project.id).workflow.steps[key]
      setNotice('工作稿已保存，正在同步到飞书文档…')
      try {
        await request('studio.sync', { ...args, projectLink: targetLink, updatedAt: entry.updatedAt })
        setNotice('工作稿已保存，飞书已回读核对一致')
      } catch (error) {
        setNotice('工作稿已保存在工作台，飞书同步未完成')
        throw error
      }
    }
  }

  // A2 / G2: Always preview generated AI drafts first; never auto-write into Feishu without explicit user confirmation.
  async function generate() {
    setNotice('')
    const result = await request('studio.draft', {
      ...args,
      link: draft.link || current.link || '',
      instruction,
      text: draft.text,
      local: hasNativeCliBridge(),
    })
    const text = (await reply(result)).trim()
    setNotice('已参考「' + result.source + '」生成预览稿，请核对后选择保存或写入飞书')
    setProposal(text)
  }

  return <>
    <div className="studio-writing">
      <div className="studio-AI-tools">
        <Button type="button" size="sm" disabled={script && blockers.length > 0} onClick={() => act('draft', generate)}>
          <Sparkles/>{work === 'draft' ? '正在起草…' : script ? '根据大纲写脚本' : '起草大纲'}
        </Button>
        {doc && <Button type="button" size="sm" variant="outline" onClick={() => act('read', async () => {
          const result = await request('studio.import', { ...args, link: draft.link || current.link || '' })
          if (draft.text?.trim() && draft.text !== result.text && !await ask({
            title: '替换当前' + name + '？',
            description: '将读入飞书中的' + name + '。保存前不会修改已存工作稿。',
            action: '替换正文',
          })) return
          update({ text: result.text })
          setNotice('已从「' + result.title + '」读入' + name + '，请核对后保存或确认')
        })}><FileText/>{work === 'read' ? '正在读取…' : '读入飞书' + name}</Button>}
        {doc && draft.text?.trim() && <Button type="button" size="sm" variant="outline" onClick={() => act('sync', () => persist(draft.text, true))}>{work === 'sync' ? '同步中…' : '保存并写入飞书'}</Button>}
      </div>
      <input value={instruction} aria-label="给黄白写稿的补充要求" placeholder="补充写作要求（可选）" maxLength={800} onChange={event => setInstruction(event.target.value)}/>
      <small>{doc ? '起草后先在下方预览，点「保存并写入飞书」后才会追加到飞书文档。' : '当前仅保存到项目。在编辑项目或当前节点填写内部飞书链接即可同步。'}</small>
      {notice && <small role="status">{notice}</small>}
    </div>
    {proposal && <div className="studio-assist">
      <label>新稿预览（确认前不会改动原工作稿与飞书文档）<textarea rows={7} value={proposal} onChange={e => setProposal(e.target.value)}/></label>
      <WritingTable text={proposal}/>
      <div className="studio-AI-tools">
        <Button type="button" size="sm" variant={doc ? 'outline' : 'default'} onClick={() => act('save', () => persist(proposal, false))}>
          {current.text || draft.text ? '仅替换工作台草稿' : '保存到工作台'}
        </Button>
        {doc && <Button type="button" size="sm" onClick={() => act('sync', () => persist(proposal, true))}>
          {current.text || draft.text ? '替换草稿并写入飞书' : '保存并写入飞书'}
        </Button>}
        <Button type="button" size="sm" variant="ghost" onClick={() => setProposal('')}>放弃预览稿</Button>
      </div>
    </div>}
  </>
}
