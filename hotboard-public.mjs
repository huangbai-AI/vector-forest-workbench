// Public, fixed destinations only. No caller-provided URLs or credentials.
const product = (id,label,url) => ({id,label,url,board:'products'})
const news = (id,label,url) => ({id,label,url,board:'news'})
export const publicSources = [
  product('producthunt','Product Hunt','https://www.producthunt.com/feed'),
  product('github','GitHub','https://api.github.com/search/repositories?q=topic:artificial-intelligence+stars:%3E30&sort=updated&per_page=25'),
  product('huggingface','Hugging Face 模型','https://huggingface.co/api/models?sort=trendingScore&limit=25'),
  product('hfspaces','Spaces 应用','https://huggingface.co/api/spaces?sort=trendingScore&limit=25'),
  product('codex','Codex 版本','https://api.github.com/repos/openai/codex/releases?per_page=15'),
  product('claude','Claude Code 版本','https://api.github.com/repos/anthropics/claude-code/releases?per_page=15'),
  news('aihot','AI HOT','https://aihot.news/feed.xml'),
  news('qbitai','量子位','https://www.qbitai.com/feed'),
  news('openai','OpenAI','https://openai.com/news/rss.xml'),
  news('hackernews','Hacker News','https://hn.algolia.com/api/v1/search_by_date?query=AI&tags=story&hitsPerPage=35')
]
function plain(text) {
  return String(text||'').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,'$1')
    .replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/<[^>]*>/g,' ').replace(/&amp;/g,'&')
    .replace(/&quot;/g,'"').replace(/&#(?:39|x27);|&apos;/g,"'").replace(/&nbsp;/g,' ').replace(/\s+/g,' ').trim()
}
function syndication(xml){
  return Array.from(xml.matchAll(/<(entry|item)\b[^>]*>([\s\S]*?)<\/\1>/gi),([,,block])=>{
    const read = name => plain(block.match(new RegExp('<'+name+'\\b[^>]*>([\\s\\S]*?)</'+name+'>','i'))?.[1])
    const href = [...block.matchAll(/<link\b[^>]*?href=["']([^"']+)["'][^>]*>/gi)].find(([s])=>!s.includes('rel="self"'))
    return {title:read('title'),url:href?.[1]?.replace(/&amp;/g,'&') || read('link'),summary:read('description')||read('summary')||read('content'),
      publishedAt:read('pubDate')||read('published')||read('updated')}
  })
}
export async function fetchPublicSource(id,{fetchImpl=fetch}={}) {
  const source=publicSources.find(s=>s.id===id)
  if (!source) throw Error('渠道无效')
  const res=await fetchImpl(source.url,{signal:AbortSignal.timeout(14000),headers:{'user-agent':'VectorForest/1.0 public board'}})
  if (!res.ok) throw Error('HTTP '+res.status)
  const chunks=[]
  let size=0
  for await (const chunk of res.body) {
    if ((size+=chunk.length)>6*1024*1024) throw Error('来源文件过大')
    chunks.push(chunk)
  }
  const input=Buffer.concat(chunks).toString('utf8')
  let rows
  if(id==='github') rows=JSON.parse(input).items.map(r=>({title:r.full_name,url:r.html_url,summary:r.description,publishedAt:r.created_at,metrics:{星标:r.stargazers_count,语言:r.language}}))
  else if(id==='huggingface'||id==='hfspaces') rows=JSON.parse(input).map(r=>({title:r.id,url:'https://huggingface.co/'+(id==='hfspaces'?'spaces/':'')+r.id,summary:r.pipeline_tag||r.sdk,publishedAt:r.createdAt,metrics:{点赞:r.likes,下载:r.downloads}}))
  else if(id==='hackernews') rows=JSON.parse(input).hits.map(r=>({title:r.title,url:'https://news.ycombinator.com/item?id='+r.objectID,publishedAt:r.created_at,metrics:{分数:r.points,评论:r.num_comments}}))
  else if(id==='codex'||id==='claude') rows=JSON.parse(input).map(r=>({title:r.name||r.tag_name,url:r.html_url,summary:r.body,publishedAt:r.published_at}))
  else rows=syndication(input)
  const seen=new Set(), results=[]
  for (const r of rows) {
    if(!r.title||!r.url||seen.has(r.url)) continue
    let u
    try {u=new URL(r.url)} catch {continue}
    if(!['http:','https:'].includes(u.protocol)||u.username||u.password) continue
    seen.add(r.url)
    const date=Date.parse(r.publishedAt)
    results.push({...r,id:r.url,summary:plain(r.summary).slice(0,220),publishedAt:Number.isFinite(date)?new Date(date).toISOString():''})
  }
  if (!results.length) throw Error('无可用数据')
  return results.sort((a,b)=>b.publishedAt.localeCompare(a.publishedAt)).slice(0,40)
}
