import React, { useEffect, useState } from 'react'
import { ArrowUpRight, RefreshCw, Settings2 } from 'lucide-react'
import { Alert, EmptyState, Field, Input, Modal, Select, Switch } from './components/ui/controls.jsx'
import { Button } from './components/ui/button.jsx'
import { stamp } from './hot-board-ui.js'
import { intervals } from './hot-monitor-options.js'

const post = data => ({method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)})

export default function HotChannels({board,request,canImport,tabs}){
  const [data,setData]=useState(null)
  const [selected,select]=useState('')
  const [filter,search]=useState('')
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const [draft,edit]=useState(null)
  const [success,setSuccess]=useState('')
  const [reload,refresh]=useState(0)
  const api='hotChannels='+board
  useEffect(()=>{
    let stopped=false
    setBusy(true)
    request(api).then(next=>{if(!stopped){setData(next); setError('')}})
      .catch(err=>{if(!stopped)setError(err.message)})
      .finally(()=>{if(!stopped)setBusy(false)})
    return ()=>{stopped=true}
  },[api,reload])
  const sources=data?.channels||[]
  const current=sources.find(s=>s.id===selected)||sources.find(s=>s.rows.length)||sources[0]
  const rows=current?.rows.filter(r=>(r.title+' '+r.summary).toLowerCase().includes(filter.trim().toLowerCase()))||[]
  async function save(){
    setBusy(true)
    try{
      await request(api,post(draft))
      edit(null)
      setSuccess(current.label+' 设置已保存')
      refresh(n=>n+1)
    }catch(err){setError(err.message);setBusy(false)}
  }
  async function check(){
    setBusy(true)
    setSuccess('')
    if(canImport && current?.enabled){
      try{await request(api,post({refresh:true,id:current.id}))}
      catch(err){setError(err.message);setBusy(false);return}
    }
    refresh(n=>n+1)
  }
  return <>
    <div className="hb-head">{tabs}
      <div className="hb-management">
        <button className="hb-refresh" aria-label="刷新当前渠道" title="刷新当前渠道" disabled={busy} onClick={check}>
          <RefreshCw size={15} className={busy?'is-spinning':''}/>
        </button>
        {canImport&&current&&<button title="当前渠道设置" aria-label="当前渠道设置" disabled={busy} onClick={()=>{
          setError('');setSuccess('');edit({id:current.id,hours:current.hours,enabled:current.enabled,revision:data.revision})
        }}><Settings2 size={16}/></button>}
      </div>
    </div>
    {error&&!draft&&<Alert tone="error">{error}</Alert>}
    {success&&!error&&<Alert tone="success">{success}</Alert>}
    {!data&&!error&&<div className="hb-loading" role="status">正在读取渠道…</div>}
    {current&&<>
      <div className="hb-controls">
        <div className="hb-platforms hc-platforms" role="group" aria-label="来源渠道">
          {sources.map(s=><button key={s.id} aria-pressed={s===current} onClick={()=>{select(s.id);search('');setSuccess('')}}>{s.label}</button>)}
        </div>
        <div className="hb-search">
          <Input value={filter} onChange={e=>search(e.target.value)} placeholder="搜索当前渠道" aria-label="搜索当前渠道"/>
          {filter&&<button onClick={()=>search('')} aria-label="清空搜索">×</button>}
        </div>
      </div>
      <div className="hb-scope"><span>{rows.length} 条 · {current.enabled?'每 '+current.hours+' 小时更新':'已暂停'}
        {current.successAt?' · 更新于 '+stamp(current.successAt):current.rows.length?' · 历史收录':' · 暂无更新'}
      </span></div>
      {current.warning&&<Alert tone="warning">{current.warning}</Alert>}
      {rows.length?<ol className="hc-posts">{rows.map((item,i)=><li key={item.url}>
        <span className="hb-number">{String(i+1).padStart(2,'0')}</span>
        <div><a href={item.url} target="_blank" rel="noreferrer noopener">{item.title} <ArrowUpRight size={15}/></a>
          {item.summary&&item.summary!==item.title&&<p>{item.summary}</p>}
          <div className="hc-meta">
            <span>{item.publishedAt?(item.publishedAt.length===10?item.publishedAt:stamp(item.publishedAt))+' 发布':item.issueDay?item.issueDay+' 收录':'发布时间待核'}</span>
            {item.historical&&<span>历史样本</span>}
            {Object.entries(item.metrics).map(([key,value])=><span key={key}>{key} {value}</span>)}
          </div>
        </div>
      </li>)}</ol>:<EmptyState title={filter?'没有匹配的结果':'该渠道暂无数据'}>{filter?<button onClick={()=>search('')}>清空搜索</button>:'可切换其他来源查看。'}</EmptyState>}
    </>}
    {draft&&<Modal open title={current.label+' · 来源设置'} onOpenChange={()=>{if(!busy){edit(null);setError('')}}}
      footer={<><Button variant="outline" disabled={busy} onClick={()=>{edit(null);setError('')}}>取消</Button>
      <Button disabled={busy} onClick={save}>保存设置</Button></>}>
      {error&&<Alert tone="error">{error}</Alert>}
      <div className="hc-prefs">
        <Switch label="自动更新" checked={draft.enabled} onCheckedChange={enabled=>edit({...draft,enabled})}/>
        <Field label="更新频率"><Select aria-label="更新频率" value={draft.hours} onChange={e=>edit({...draft,hours:Number(e.target.value)})}>
          {intervals.map(n=><option key={n} value={n}>每 {n} 小时</option>)}
        </Select></Field>
        {current.checkedAt&&<span>上次尝试　{stamp(current.checkedAt)}　{current.warning||'成功'}</span>}
      </div>
    </Modal>}
  </>
}
