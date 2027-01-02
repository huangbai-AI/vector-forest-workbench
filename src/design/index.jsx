import {BrandMark,BrandWordmark} from '../components/BrandMark.jsx'
import Inspection from './Inspection.jsx'
import pickStyles from '../components/ui/picker.css?raw'
import dateStyles from '../components/ui/date-input.css?raw'
import confirmStyles from '../components/ui/confirm.css?raw'
import React,{useEffect,useState,useRef,useLayoutEffect} from 'react'
import {createRoot} from 'react-dom/client'
import {Download,Layers,Search,Boxes,PanelLeft,Palette,Type,Ruler,MousePointer2,TextCursorInput,SquareCheck,ChevronDown,ChevronRight,ChevronLeft,Copy,Check,Sun,Moon,Monitor,Table2,CalendarDays,Clapperboard,PanelTop,Tags,SquareDashed,MessageSquare,SlidersHorizontal,GalleryHorizontalEnd,LayoutGrid,ArrowUpRight,X,RotateCcw,Folder,Clock3,Film,Inbox,Play,Plus,BookOpen,Keyboard,BringToFront,Shapes,SquareMenu} from 'lucide-react'
import '../theme.css'
import '../components/ui/orca.css'
import {Button} from '../components/ui/button.jsx'
import {Tabs,Alert,Progress} from '../components/ui/controls.jsx'
import * as demos from './Examples.jsx'
import * as pages from './Patterns.jsx'
import examples from './Examples.jsx?raw'
import patterns from './Patterns.jsx?raw'
import tokens from '../components/ui/orca.css?raw'
import controls from '../components/ui/controls.css?raw'
import './docs.css'

const groups=[
 ['开始使用',['overview','组件总览',LayoutGrid],['inspection','筛选与弹窗',SlidersHorizontal],['usage','接入指南',BookOpen]],
 ['基础样式',['color','色彩',Palette],['type','字体排版',Type],['size','间距与圆角',Ruler],['icons','图标',Shapes],['access','键盘与动效',Keyboard]],
 ['组件',
  ['buttons','按钮',MousePointer2,'Buttons','每组操作只保留一个主按钮。点击「新建项目」体验等待和完成状态。','Button · variant / size / disabled / asChild'],
  ['badges','标签',Tags,'Badges','用短文字传达状态。红色只用于需要立即处理的情况。','Badge · default / secondary / outline / destructive'],
  ['fields','输入框',TextCursorInput,'Fields','标签常驻。清空项目名称可检查错误提示和输入框的关联。','Field · label / hint / error　 Input / Textarea · 原生属性'],
  ['options','下拉选择',ChevronDown,'Options','选项互斥且空间有限时使用。选择后同步更新说明。','Select · value / onChange / disabled'],
  ['choices','复选框与开关',SquareCheck,'Choices','独立设置用开关，多项选择用复选框。关闭提醒会停用下级选项。','Switch / Checkbox · label / checked / onCheckedChange'],
  ['tabs','选项卡',GalleryHorizontalEnd,'TabExample','同一上下文内切换内容。聚焦后可用左右方向键选择。','Tabs · items / value / onValueChange'],
  ['menu','操作菜单与提示',SquareMenu,'Menus','常用操作直接显示，低频操作放入菜单。悬停或聚焦加号可查看工具提示。','ActionMenu · trigger / items　 Tooltip · label / side'],
  ['loading','加载占位',Boxes,'Loading','保留即将出现的标题和正文位置，数据就绪后替换内容。','Skeleton · width / height'],
  ['cards','卡片',PanelTop,'Cards','把同一项目的名称、状态和下一步操作放在一起。','Card · className / children'],
  ['upload','进度条',SlidersHorizontal,'Upload','有确定进度时显示百分比，等待响应时省略数值。','Progress · value / max / aria-label'],
  ['messages','提示信息',MessageSquare,'Messages','说明发生了什么、影响和下一步。重要信息同时使用图标和文字。','Alert · tone / title / children'],
  ['empty','空状态',SquareDashed,'Empty','区分暂无数据、筛选无结果和加载失败。提供相关的下一步。','EmptyState · icon / title / action'],
  ['dialog','对话框',BringToFront,'DialogExample','确认前说明操作对象和结果。Esc 关闭后焦点回到原按钮。','Modal · open / onOpenChange / title / description / footer']
 ],
 ['页面示例',['projects','项目协作',Table2,'Projects','搜索、筛选、新建或编辑项目。'],['schedule','排期甘特图',CalendarDays,'Schedule','选择项目，查看并调整交付时间。'],['review','视频审片',Clapperboard,'Review','跳转时间点，记录修改意见并核对处理状态。']]
]
const list=groups.flatMap(([group,...items])=>items.map(([id,label,Icon,component,desc,api])=>({group,id,label,Icon,component,desc,api})))
const byId=id=>list.find(i=>i.id===id)||list[0]
function CopyButton({text,label='复制代码'}){
 const [state,set]=useState('')
 async function copy(){
  try{await navigator.clipboard.writeText(text);set('已复制')}
  catch{const t=document.createElement('textarea');t.value=text;document.body.append(t);t.select();set(document.execCommand('copy')?'已复制':'请手动复制');t.remove()}
  setTimeout(()=>set(''),1600)
 }
 return <Button size="xs" variant="ghost" onClick={copy} aria-live="polite">{state==='已复制'?<Check/>:<Copy/>}{state||label}</Button>
}
function Code({text,title='使用示例'}){
 return <div className="ds-code"><div><span>{title}</span><CopyButton text={text}/></div><pre tabIndex={0}>{text}</pre></div>
}
function ExportStyles(){
 return <Button size="sm" variant="outline" asChild><a download="orca.css" href={'data:text/css;charset=utf-8,'+encodeURIComponent([tokens,controls,pickStyles,dateStyles,confirmStyles].join("\n"))}><Download/>导出样式</a></Button>
}
function Overview(){
 return <>
  <div className="ds-heading"><div><h1>组件总览</h1><p>向量森林工作台的界面规范与交互示例。所有示例仅在本页生效。</p></div><ExportStyles/></div>
  <div className="ds-overview">{['buttons','choices','fields','upload','badges','tabs'].map(id=>{
   const item=byId(id),Demo=demos[item.component]
   return <section key={id} className={'ds-tile tile-'+id}><a href={'#'+id}>{item.label}<ArrowUpRight/></a><div className="ds-preview"><Demo/></div></section>
  })}</div>
  <h2>页面示例</h2><div className="ds-links">{list.slice(-3).map(({id,label,Icon})=><a key={id} href={'#'+id}><Icon/>{label}<ChevronRight/></a>)}</div>
 </>
}
function sourceFor(name){
 const parts=examples.split('export function')
 const body='export function'+parts.slice(1).find(x=>x.trimStart().startsWith(name+'('))
 const imports=parts[0].trim().split('\n').map(line=>line.replace(/\{([^}]+)\}/,(_,names)=>{
   const used=names.split(',').filter(k=>new RegExp('\\b'+k.trim()+'\\b').test(body))
   return used.length?'{ '+used.join(', ')+' }':''
 })).filter(line=>!line.startsWith('import  from')).map(line=>line.replace('React, from','React from'))
 return imports.join('\n')+'\n\n'+body.trim()
}
function ComponentPage({item}){
 const [mode,set]=useState('preview'),[key,reset]=useState(0)
 const pattern=!!pages[item.component],Demo=pages[item.component]||demos[item.component]
 const snippet=pattern?patterns:sourceFor(item.component)
 return <><h1>{item.label}</h1><p>{item.desc}{pattern?' 数据仅供演示，不会写入团队工作台。':''}</p>
 <div className="ds-tools"><Tabs value={mode} onValueChange={set} items={[{value:'preview',label:'预览'},{value:'source',label:'代码'}]}/>
 {mode==='preview'&&<Button variant="ghost" size="xs" onClick={()=>reset(k=>k+1)}><RotateCcw/>重置示例</Button>}</div>
 {mode==='source'&&<Code text={snippet} title={pattern?'Patterns.jsx · 三个示例共用同一份数据':'Examples.jsx'}/> }
 <div hidden={mode!=='preview'}><div key={key} className={pattern?'ds-business':'ds-preview ds-large'}><Demo/></div></div>
 {item.api&&<><h2>组件参数</h2><code className="ds-api">{item.api}</code></>}
 {item.id==='buttons'&&<><h2>大小与状态</h2><div className="ds-row">{['xs','sm','default','lg'].map((s,i)=><Button key={s} size={s} variant="outline" onClick={()=>set('source')}>{[26,32,36,40][i]} px</Button>)}<Button disabled>不可用</Button></div></>}
 {item.id==='upload'&&<><h2>等待响应</h2><Progress value={null}/></>}
 </>
}
const iconList={Layers,Folder,CalendarDays,Film,Clock3,Inbox,Play,Check,Plus,Search,Table2,SlidersHorizontal,Clapperboard,Copy,RotateCcw,ArrowUpRight,MessageSquare,PanelLeft,Moon,Sun}
const colorGroups=[['表面与文字','background:页面','foreground:正文','sidebar:侧栏','card:卡片','muted:次级背景','muted-foreground:辅助文字'],['操作与边界','primary:主操作','primary-foreground:按钮文字','accent:悬停','border:分隔线','input:输入框','ring:焦点'],['业务状态','vf-success:成功','vf-warning:提醒','vf-danger:错误']]
function Foundations({id,dark}){
 const value=k=>getComputedStyle(document.documentElement).getPropertyValue('--'+k).trim()
 if(id==='color')return <><div className="ds-heading"><h1>色彩</h1><ExportStyles/></div><p>当前为{dark?'深':'浅'}色。使用语义变量，切换主题后颜色会自动更新。</p>
 {colorGroups.map(([label,...keys])=><section key={label}><h2>{label}</h2><div className="ds-colors">{keys.map(str=>{const [k,name]=str.split(':');return <div key={k}><i style={{background:'var(--'+k+')'}}/><b>{name}</b><code>--{k}</code><CopyButton text={'var(--'+k+')'} label={value(k)}/></div>})}</div></section>)}</>
 if(id==='type')return <><h1>字体排版</h1><p>西文使用 Inter，中文跟随系统字体。数字时间码用等宽字体，便于逐行对齐。</p>{[['页面标题',18,650],['区域标题',16,650],['正文与操作',14,450],['辅助说明',12,400],['导航分组',12,500]].map(([name,size,weight])=><div className="ds-spec" key={name}><code>{name} · {size} / {weight}</code><span style={{fontSize:size,fontWeight:weight}}>森林影像计划　Take 02</span></div>)}<div className="ds-spec"><code>时间码 · 12 / 400</code><code>00:01:24.08</code></div></>
 if(id==='size')return <><h1>间距与圆角</h1><p>相邻控件从 4 px 起步，区块之间留出更大的空白。</p>{[4,8,12,16,24,32].map((n,i)=><div className="ds-spec" key={n}><code>--vf-{n/4} · {n}px</code><div className="ds-row"><i style={{width:n,height:14,background:'var(--foreground)'}}/>{['图标和文字','相邻控件','表单字段','内容边距','相邻区块','页面分组'][i]}</div></div>)}<h2>圆角</h2><div className="ds-row">{[4,6,8,12].map((n,i)=><span className="ds-radius" key={n} style={{borderRadius:n}}>{['标签','按钮','卡片','对话框'][i]} · {n}px</span>)}</div></>
 if(id==='icons')return <><h1>图标</h1><p>侧栏用 16 px 线性图标，按钮内用 15 px。只有图标的按钮须提供可读名称。</p><div className="ds-icons">{Object.entries(iconList).map(([name,Icon])=><div key={name}><Icon size={16}/><CopyButton text={'<'+name+' size={16} strokeWidth={1.75} />'} label={name}/></div>)}</div></>
 if(id==='access')return <><h1>键盘与动效</h1><p>在本页试用下列操作。系统开启减少动态效果后，关闭非必要动画。</p>{[['⌘ K / Ctrl K','搜索规范与组件'],['Tab / Shift Tab','顺序移动焦点，应用清晰的焦点轮廓'],['← / →','切换选项卡'],['空格','切换开关和复选框'],['Esc','关闭弹窗，返回触发位置'],['100 ms','悬停、文字和边框颜色变化'],['160 ms','进度条等连续变化']].map(([a,b])=><div className="ds-spec" key={a}><code>{a}</code>{b}</div>)}<h2>键盘演示</h2><demos.Choices/></>
 return <><h1>接入指南</h1><p>在工作台项目中使用同一套组件和样式。下方路径相对于 src/design 目录。</p><h2>1　引入基础样式</h2><Code text={"import '../theme.css'\nimport '../components/ui/orca.css'"} title="入口文件"/><h2>2　组合组件</h2><Code text={sourceFor('Fields')}/><h2>3　检查交互</h2><p>用键盘走完操作，核对深浅色、禁用、错误和空状态。完成后用窄屏检查长文本与表格滚动。</p><Alert title="主题来源">定制版从 Orca 读取当前配色和字体。这份独立预览使用本机 Orca 1.4.315 默认配色。</Alert></>
}
function App(){
 const [route,routeTo]=useState(location.hash.slice(1)),[query,search]=useState(''),[drawer,showDrawer]=useState(false)
 const [theme,change]=useState(()=>{try{return localStorage.vfTheme||'system'}catch{return 'system'}})
 const media=matchMedia('(prefers-color-scheme: dark)')
 const [night,system]=useState(media.matches),dark=theme==='system'?night:theme==='dark'
 const field=useRef(),title=useRef(),focusOnRoute=useRef(false)
 useLayoutEffect(()=>{
  if(focusOnRoute.current){
    title.current?.focus({preventScroll:true})
    focusOnRoute.current=false
  }
 },[route])
 useLayoutEffect(()=>{
  document.querySelector('.ds-sidebar [aria-current=page]')?.scrollIntoView({block:'nearest'})
 },[route,drawer])
 const item=byId(route),at=list.indexOf(item)
 useEffect(()=>{
   function track(){focusOnRoute.current=true;routeTo(location.hash.slice(1));showDrawer(false);search('');window.scrollTo(0,0)}
   function key(e){
    if(e.isComposing||e.keyCode===229)return
    if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='k'&&!document.querySelector('[role=dialog], [role=alertdialog], .vf-menu')){
      e.preventDefault();showDrawer(true);requestAnimationFrame(()=>{field.current?.focus();field.current?.select()})
    }
    if(e.key==='Escape'){if(query)search('');else showDrawer(false)}
   }
   const follow=e=>system(e.matches)
   media.addEventListener('change',follow);window.addEventListener('hashchange',track);window.addEventListener('keydown',key)
   return ()=>{media.removeEventListener('change',follow);window.removeEventListener('keydown',key);window.removeEventListener('hashchange',track)}
 },[query])
 useEffect(()=>{document.title=item.label+' · 向量森林设计系统'},[item])
 document.documentElement.classList.toggle('dark',dark)
 const results=list.filter(x=>[x.label,x.component,x.id,x.api,x.group,x.desc].join(' ').toLowerCase().includes(query.trim().toLowerCase()))
 return <div className={'ds-shell'+(drawer?' ds-open':'')}>
 <a href="#main" className="ds-skip" onClick={e=>{e.preventDefault();title.current.focus()}}>跳转到内容</a>
 {drawer&&<button className="ds-shade" aria-label="关闭菜单" onClick={()=>showDrawer(false)}/>}
 <aside className="ds-sidebar">
  <a className="ds-brand" href="#overview"><BrandMark size={26}/><BrandWordmark height={15}/><small>设计系统</small></a>
  <div className="ds-search"><Search/><input aria-label="查找组件" placeholder="查找组件…" ref={field} value={query} onChange={e=>search(e.target.value)} onKeyDown={e=>{
    if(e.nativeEvent.isComposing||e.keyCode===229)return
    if(e.key==='Enter'&&results[0]){
      e.preventDefault()
      if(location.hash==='#'+results[0].id)title.current?.focus({preventScroll:true})
      else location.hash=results[0].id
      search('');showDrawer(false)
    }
    if(e.key==='ArrowDown')document.querySelector('.ds-sidebar nav a')?.focus()
  }}/>{query?<button aria-label="清空搜索" onClick={()=>search('')}><X/></button>:<kbd>⌘ K</kbd>}</div>
  <nav aria-label="设计系统目录">{groups.map(([group])=>{
    const items=results.filter(x=>x.group===group)
    return items.length?<div key={group}><h2>{group}</h2>{items.map(({id,label,Icon})=><a key={id} href={'#'+id} aria-current={id===item.id?'page':undefined} onClick={()=>{search('');showDrawer(false)}}><Icon/>{label}</a>)}</div>:null
  })}{!results.length&&<p>没有匹配的项目</p>}</nav>
  <footer><span className="ds-dot"/>Orca 1.4.315</footer>
 </aside>
 <div className="ds-body">
 <header className="ds-bar"><button aria-label="打开目录" className="ds-menu" onClick={()=>showDrawer(true)}><PanelLeft/></button>
 <span>{item.group}</span><ChevronRight/>{item.label}
 <div className="ds-theme" role="group" aria-label="外观">{[['light','浅色',Sun],['dark','深色',Moon],['system','跟随系统',Monitor]].map(([v,name,Icon])=>
 <button key={v} title={name} aria-label={name} aria-pressed={theme===v} onClick={()=>{change(v);try{localStorage.vfTheme=v}catch{}}}><Icon/></button>)}</div>
 </header>
 <main className="ds-main" ref={title} tabIndex="-1" id="main" key={item.id}>
 {item.id==='overview'?<Overview/>:item.id==='inspection'?<Inspection/>:item.component?<ComponentPage item={item}/>:<Foundations id={item.id} dark={dark}/>}
 <footer className="ds-pager">{at>0&&<a href={'#'+list[at-1].id}><ChevronLeft/>{list[at-1].label}</a>}{at<list.length-1&&<a href={'#'+list[at+1].id}>{list[at+1].label}<ChevronRight/></a>}</footer>
 </main></div>
 </div>
}
createRoot(document.getElementById('root')).render(<App/>)