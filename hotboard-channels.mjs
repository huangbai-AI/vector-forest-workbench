// Public channels are kept apart from private author observations. One document per
// source keeps a failed refresh from clearing another source's last usable data.
import { readJson, writeJson, storagePrefix, fail } from './storage.mjs'
import { publicSources, fetchPublicSource } from './hotboard-public.mjs'

const hour = 3600000
const key = id => storagePrefix + 'hot-source-' + id + '.json'
const prefs = storagePrefix + 'hot-source-settings.json'
const blank = () => ({ rows: [], checkedAt: '', successAt: '', warning: '' })
const config = () => ({ revision: 0, options: {} })
const text = (s,n) => String(s ?? '').trim().slice(0,n)
const stamp = row => row.publishedAt || row.issueDay || ''
function clean(row, historical) {
  let url
  try { url = new URL(row.url) } catch { return null }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || !row.title) return null
  url.hash = ''
  const metrics = Object.fromEntries(Object.entries(row.metrics || {}).filter(([,v]) =>
    typeof v === 'number' || typeof v === 'string').slice(0,6).map(([k,v])=>[text(k,24),text(v,60)]))
  const publishedAt = Number.isFinite(Date.parse(row.publishedAt)) ? text(row.publishedAt,40) : ''
  return { title:text(row.title,240), url:url.href, summary:text(row.summary,420), metrics, publishedAt,
    issueDay: historical ? text(row.issueDay,10) : '', historical }
}

export function publicBoards({ sources=publicSources, load=fetchPublicSource, now=Date.now }={}) {
  const running = new Map()
  function requireSource(id) {
    const source = sources.find(s=>s.id===id)
    if (!source) fail('未知来源')
    return source
  }
  async function read(board) {
    if (!['products','news'].includes(board)) fail('未知榜单')
    const {data}=await readJson(prefs,config)
    const channels = await Promise.all(sources.filter(s=>s.board===board).map(async ({id,label})=>{
      const {data:state}=await readJson(key(id),blank)
      return {id,label,enabled:true,hours:6,...data.options[id],...state,refreshing:running.has(id)}
    }))
    return {board,channels,revision:data.revision}
  }
  async function save(body) {
    const {id,enabled,hours,revision}=body||{}
    requireSource(id)
    if(typeof enabled!=='boolean'||![1,3,6,12,24].includes(hours)) fail('请检查更新频率和开关')
    const {data,etag}=await readJson(prefs,config,true)
    if (data.revision!==revision) fail('来源配置已变更，刷新后重试',409)
    data.options[id]={enabled,hours}
    data.revision++
    await writeJson(prefs,data,etag)
    return {revision:data.revision}
  }
  async function store(id, rows, historical=false) {
    requireSource(id)
    const {data,etag}=await readJson(key(id),blank,true)
    const valid=rows.map(r=>clean(r,historical)).filter(Boolean)
    if (!valid.length) fail('未读取到可用内容')
    const items=new Map()
    for(const row of (historical ? [...data.rows,...valid] : [...valid,...data.rows])) {
      if (!items.has(row.url)) items.set(row.url,row)
    }
    data.rows=[...items.values()].sort((a,b)=>stamp(b).localeCompare(stamp(a))).slice(0,100)
    if (!historical) {
      data.checkedAt=data.successAt=new Date(now()).toISOString()
      data.warning=''
    }
    await writeJson(key(id),data,etag)
    return data.rows.length
  }
  async function refresh(id,manual=false) {
    requireSource(id)
    if (running.has(id)) return running.get(id)
    const pending=(async()=>{
      const {data}=await readJson(prefs,config)
      const {enabled=true,hours=6}=data.options[id]||{}
      if (!enabled) return
      const before=(await readJson(key(id),blank)).data
      if (Date.parse(before.checkedAt)+(manual ? 60000 : hours*hour)>now()) return
      try {
        await store(id,await load(id))
      } catch (err) {
        const {data,etag}=await readJson(key(id),blank,true)
        data.checkedAt=new Date(now()).toISOString()
        data.warning='本次未取到新数据'+(data.rows.length?'，保留上次结果':'')
        await writeJson(key(id),data,etag)
      }
    })().finally(()=>running.delete(id))
    running.set(id,pending)
    return pending
  }
  async function tick() {
    for(const s of sources) await refresh(s.id).catch(()=>console.warn('榜单来源更新失败',s.id))
  }
  function schedule(){
    void tick()
    return setInterval(tick,5*60000).unref()
  }
  return {read,save,store,refresh,schedule}
}
export const channels = publicBoards()
