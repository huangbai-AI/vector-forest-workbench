import React, {useId,useRef,useState} from 'react'
import {RotateCcw,Check} from 'lucide-react'
import {Button} from './components/ui/button.jsx'
import {Input,Field,Select,Switch,Textarea} from './components/ui/controls.jsx'
import {amountFields,editAmount,DEFAULT_AI_CURATION as defaults,inspirationLimit,AI_MODEL_PRESETS} from './curation-settings.js'

const presets=Object.fromEntries(AI_MODEL_PRESETS.map(p=>[p.value,p.label]))

export const sections=[
  {id:'ranking',label:'选品与排序'},
  {id:'weights',label:'品类偏好'},
  {id:'deals',label:'商单联动'},
  {id:'manual',label:'选品手册'},
  {id:'model',label:'模型设置'},
]

function Amount({field,draft,update}){
  const {label,min,max=draft.keepPerRun,unit='条'}=amountFields[field]
  const start=useRef(draft)
  const errorId=useId()
  const raw=draft.invalidAmounts?.[field]
  const invalid=raw!==undefined
  return <span className="sc-amount">
    <Input type="number" inputMode="numeric" min={min} max={max} value={raw??draft[field]}
      name={field} aria-label={label} aria-invalid={invalid} aria-describedby={invalid?errorId:undefined}
      onFocus={()=>{start.current=draft}}
      onChange={e=>update(editAmount(draft,field,e.target.value,start.current))}
      onKeyDown={e=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing){e.preventDefault();e.currentTarget.blur()}}}/>
    <span>{unit}</span>
    {invalid&&<small id={errorId} role="alert">请输入 {min}–{max} 的整数</small>}
  </span>
}

function Score({label,value,onChange}){
  return <span className="sc-scores" role="group" aria-label={label}>
    {[1,2,3,4,5].map(n=><button type="button" key={n} aria-label={label+n+' 分'} aria-pressed={value===n}
      onClick={()=>onChange(n)}>{n}</button>)}
  </span>
}

function Ranking({draft:d,update}){
  const ratio=Math.min(1,d.hotSlots/d.keepPerRun)
  const pct=Math.round(100*ratio)
  const balanced=d.hotSlots+d.darkHorseSlots===d.keepPerRun
  const amount=field=><Amount field={field} draft={d} update={update}/>
  const score=(label,key)=><Score label={label} value={d[key]} onChange={n=>update({[key]:n})}/>
  return <div className="sc-ranking">
    <div className="sc-row"><h4>每轮保留</h4>{amount('keepPerRun')}</div>
    <div className="sc-split">
      <div className="sc-legend">
        <span>高热稳妥 <b>{balanced?pct+'%':d.hotSlots+' 条'}</b></span><span>高匹配黑马 <b>{balanced?100-pct+'%':d.darkHorseSlots+' 条'}</b></span>
      </div>
      <input type="range" aria-label="分配高热与黑马名额" aria-valuetext={'高热 '+d.hotSlots+' 条，黑马 '+d.darkHorseSlots+' 条'}
        min="0" max={d.keepPerRun} value={Math.min(d.keepPerRun,d.hotSlots)} style={{'--split':100*ratio+'%'}}
        onChange={e=>update(editAmount(d,'hotSlots',e.target.value))}/>
      <div className="sc-row">{amount('hotSlots')}{amount('darkHorseSlots')}</div>
      {!balanced&&<p>原有名额与总数不一致，调整名额或总数时会自动补齐。</p>}
      <p>高热优先看点赞数，黑马优先看教程价值、账号匹配度和品类偏好。</p>
    </div>
    <div className="sc-row"><h4>最低账号匹配分</h4>{score('最低账号匹配分','minMatchScore')}</div>
    <div className="sc-divider sc-row"><h4>其他灵感</h4><span className="sc-limit" role="status">满 {d.keepPerRun} 条时最多 {inspirationLimit(d)} 条</span></div>
    <div className="sc-limits">
      <div className="sc-row">占比上限{amount('otherInspirationMaxPercent')}</div>
      <div className="sc-row">条数上限{amount('maxOtherInspiration')}</div>
    </div>
    <div className="sc-row">最低精选分{score('最低精选分','otherInspirationMinScore')}</div>
  </div>
}

function Weights({draft,update}){
  const levels={high:'高',medium:'中',low:'低'}
  return <>
    <p className="sc-note">权重会影响黑马排序，高热位在点赞相同时才比较权重。</p>
    <div className="sc-matrix" role="group" aria-label="六大品类偏好">
      <div aria-hidden="true"><span>内容品类</span>{Object.values(levels).map(level=><span key={level}>{level}</span>)}</div>
      {Object.entries(draft.categoryWeights).map(([category,current])=><div key={category}>
        <span>{category}</span>
        {Object.entries(levels).map(([key,label])=><button type="button" key={key} aria-label={category+' · '+label+'权重'} aria-pressed={current===key}
          onClick={()=>update({categoryWeights:{...draft.categoryWeights,[category]:key}})}>
          <span>{current===key&&<Check/>}</span>
        </button>)}
      </div>)}
    </div>
    <Button type="button" variant="outline" disabled={Object.keys(defaults.categoryWeights).every(key=>draft.categoryWeights[key]===defaults.categoryWeights[key])} onClick={()=>update({categoryWeights:defaults.categoryWeights})}><RotateCcw/>恢复默认权重</Button>
  </>
}

function Manual({draft,update,problem}){
  const [before,setBefore]=useState(null)
  return <div className="sc-manual">
    <div className="sc-row">
      <span>{draft.profilePrompt.length} / 6000 字</span>
      {before!==null?<Button type="button" variant="ghost" onClick={()=>{update({profilePrompt:before});setBefore(null)}}>撤销恢复</Button>:
        <Button type="button" variant="ghost" disabled={draft.profilePrompt===defaults.profilePrompt}
          onClick={()=>{setBefore(draft.profilePrompt);update({profilePrompt:defaults.profilePrompt})}}><RotateCcw/>恢复默认</Button>}
    </div>
    {problem?.field==='profilePrompt'&&<p className="sc-error" role="alert">{problem.message}</p>}
    <Textarea name="profilePrompt" aria-invalid={problem?.field==='profilePrompt'} aria-label="黄白账号选品手册" value={draft.profilePrompt} maxLength={6000}
      onChange={e=>{setBefore(null);update({profilePrompt:e.target.value})}}/>
  </div>
}

export function Strategy({draft,update,section,deals,problem}){
  if(section==='ranking')return <Ranking draft={draft} update={update}/>
  if(section==='weights')return <Weights draft={draft} update={update}/>
  if(section==='manual')return <Manual problem={problem} draft={draft} update={update}/>
  if(section==='deals')return <div className="sc-stack">
    <Switch label="联动待拍商单" checked={draft.linkActiveDeals} onCheckedChange={linkActiveDeals=>update({linkActiveDeals})}/>
    {draft.linkActiveDeals&&<>
      <div className="sc-row">提前匹配未来商单<Amount field="dealWindowDays" draft={draft} update={update}/></div>
      <p className="sc-note">优先保留匹配商单的案例。任务有入库上限时，商单会先占用名额。</p>
      {deals}
    </>}
  </div>
  return <div className="sc-stack">
    <Field label="精筛模型">
      <Select value={Object.hasOwn(presets,draft.model)?draft.model:'custom'}
        onChange={e=>update({model:e.target.value==='custom'?'':e.target.value})}>
        {Object.entries(presets).map(([value,name])=><option key={value} value={value}>{name}</option>)}
        <option value="custom">自定义模型</option>
      </Select>
    </Field>
    {!Object.hasOwn(presets,draft.model)&&<Field label="模型名称" error={problem?.field==='model'?problem.message:null}><Input name="model" maxLength={80} placeholder="请输入模型名称" value={draft.model} onChange={e=>update({model:e.target.value})}/></Field>}
    <div className="sc-divider">
      <Field label="刷流初筛方式">
        <Select value={draft.skipFeedKeywordFilter?'likes':'keywords'} onChange={e=>update({skipFeedKeywordFilter:e.target.value==='likes'})}>
          <option value="likes">仅按最低点赞数</option><option value="keywords">结合关键词筛选</option>
        </Select>
      </Field>
    </div>
  </div>
}
