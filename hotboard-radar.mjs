import { shanghaiDate } from './src/topic-week.js'

const base = 'https://lab.ytdeepsea.com/radar'
const maxBytes = 2 * 1024 * 1024
const platforms = new Map([
  ['抖音', { platform: 'douyin', path: /^\/video\/(\d{15,21})\/?$/ }],
  ['小红书', { platform: 'xiaohongshu', path: /^\/(?:explore|discovery\/item)\/([a-f0-9]{24})\/?$/i }],
  ['B站', { platform: 'bilibili', path: /^\/video\/(BV[A-Za-z0-9]{10}|av\d+)\/?$/ }],
])

function validDay(day) {
  return typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) &&
    Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day
}

function epochMillis(value) {
  if (!Number.isFinite(value) || value <= 0 || value >= 1e13) return null
  return value < 1e11 ? value * 1000 : value
}

function issueTime(brief, day) {
  const epoch = epochMillis(brief.generated_at)
  if (epoch && shanghaiDate(epoch) === day) return new Date(epoch).toISOString()
  const bj = brief.generated_bj
  if (typeof bj !== 'string' || bj.slice(0, 10) !== day || !/^ ([01]\d|2[0-3]):[0-5]\d$/.test(bj.slice(10))) return ''
  return new Date(bj.replace(' ', 'T') + ':00+08:00').toISOString()
}

function publishedDay(sample, day) {
  const epoch = epochMillis(sample.published_at)
  if (epoch) {
    const date = shanghaiDate(epoch)
    return date <= day ? date : ''
  }
  // 站方通常只给北京时间的月日和时分。跨年按出刊日往前找，缺失时不拿出刊日或估计时长代填。
  if (typeof sample.published !== 'string') return ''
  const match = /^(?:(\d{4})-)?(\d\d-\d\d)(?: ([01]\d|2[0-3]):[0-5]\d)?$/.exec(sample.published)
  if (!match) return ''
  const year = match[1] || Number(day.slice(0, 4)) - (match[2] > day.slice(5) ? 1 : 0)
  const date = year + '-' + match[2]
  return validDay(date) && date <= day ? date : ''
}

function count(value) {
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  return Number.isSafeInteger(number) && number >= 0 ? number : null
}

function authorId(sample) {
  const id = sample.author_id ?? sample.user_id ?? sample.sec_uid
  if (Number.isSafeInteger(id) && id > 0) return String(id)
  return typeof id === 'string' && /^[\w-]{1,128}$/.test(id) && !/^(?:0|null|undefined|unknown)$/i.test(id) ? id : ''
}

const entities = { lt: '<', gt: '>', quot: '"', '#39': "'", amp: '&', nbsp: ' ' }
function clean(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/&(lt|gt|quot|#39|amp|nbsp);/g, (_, code) => entities[code])
    .replace(/[\s\u0000-\u001f\u007f\u200b]+/g, ' ').trim()
}

function invalidTitle(title) {
  return !/[\p{L}\p{N}]/u.test(title) ||
    /^(?:无标题|未知|广告|推广|加载中|404(?: not found)?|登录后查看|(?:该)?(?:视频|内容|笔记|作品|页面)(?:已删除|不存在|已失效|无法播放|不可用))[。.!！…]*$/i.test(title) ||
    /^(?:https?:\/\/|【(?:广告|商业推广)】)|加(?:微信|微|V)领取|私信(?:领取|报名|购买)|点击(?:下方)?链接(?:下载|购买)|限时抢购/i.test(title)
}

function httpsUrl(raw) {
  if (typeof raw !== 'string' || !URL.canParse(raw)) return null
  const url = new URL(raw)
  return url.protocol === 'https:' && !url.port && !url.username && !url.password ? url : null
}

function coverUrl(raw) {
  const url = httpsUrl(raw)
  if (!url) return ''
  return url.hostname === 'scout.ytdeepsea.com' || /\.(?:hdslb|xhscdn|byteimg)\.com$/.test(url.hostname) ? url.href : ''
}

function normalizeSample(sample, context, overseas) {
  let target = platforms.get(sample?.platform)
  if (overseas && sample?.platform === 'TikTok') target = { platform: 'tiktok', path: /^\/@[\w.]+\/video\/(\d{15,21})\/?$/ }
  if (overseas && ['YouTube','YouTube Shorts'].includes(sample?.platform)) target = { platform: 'youtube', path: /^\/shorts\/([\w-]{11})\/?$/ }
  if (!target || sample.is_ad || sample.sponsored) return
  const { platform, path } = target
  const url = httpsUrl(sample.url)
  if (!url || url.hostname.replace(/^(?:www|m)\./, '') !== platform + '.com') return
  // 小红书通常没有 video_id。按原帖路径取号，保留公开分享链接中打开原帖所需的参数。
  const postId = platform === 'youtube' && url.pathname === '/watch'
    ? /^[\w-]{11}$/.exec(url.searchParams.get('v'))?.[0] : path.exec(url.pathname)?.[1]
  if (!postId || (sample.video_id && sample.video_id !== postId)) return
  const title = clean(sample.title).replace(/^(《[^》]{1,80}》)\s*\1/, '$1')
  if (invalidTitle(title)) return
  return {
    platform, postId, url: url.href, title, author: clean(sample.author), authorId: authorId(sample),
    ...(platform==='tiktok' && {profileUrl:url.origin+'/'+url.pathname.split('/')[1]}),
    ...(platform==='youtube' && {format:sample.platform==='YouTube Shorts'?'短视频':'长视频'}),
    ...context, publishedDay: publishedDay(sample, context.day),
    likes: count(sample.likes), views: count(sample.views), comments: count(sample.comments),
    saves: count(sample.saves), shares: count(sample.shares), followers: count(sample.followers),
    cover: coverUrl(sample.thumb),
  }
}

async function readIssue(response) {
  if (!response.ok) {
    await response.body?.cancel()
    throw Object.assign(new Error('深海 AI 情报站获取失败（' + response.status + '）'), { status: response.status })
  }
  if (!response.body) throw new Error('深海 AI 情报站响应为空')
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body.cancel()
    throw new Error('深海 AI 情报站数据过大')
  }
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > maxBytes) throw new Error('深海 AI 情报站数据过大')
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new Error('深海 AI 情报站数据格式无效')
  }
}

// https://lab.ytdeepsea.com/radar/agent.md
// 仅取当期视频题材下的入选样本。排除溯源搜索结果、热搜、题材汇总量等非作品数据。
// day 和 observedAt 分别表示出刊日和快照生成时间，作品自身的日期见 publishedDay。
export async function fetchRadarDay(day, { fetchImpl = globalThis.fetch, overseas = false } = {}) {
  if (!validDay(day)) throw new Error('深海 AI 情报站日期无效')
  const response = await fetchImpl(base + '/data/' + day + '.json', {
    signal: AbortSignal.timeout(8_000), redirect: 'error', headers: { Accept: 'application/json' },
  })
  const issue = await readIssue(response)
  const brief = issue?.brief
  const topics = brief?.sections?.video
  if (issue?.day !== day || (brief?.day && brief.day !== day) || !Array.isArray(topics)) {
    throw new Error('深海 AI 情报站期次或视频数据不匹配')
  }
  const observedAt = issueTime(brief, day)
  const rows = []
  for (const item of topics) {
    if (!Array.isArray(item?.samples)) throw new Error('深海 AI 情报站视频样本格式无效')
    const topic = clean(item.name)
    if (invalidTitle(topic) || item.is_ad || (item.ai_relevance != null && item.ai_relevance <= 0)) continue
    const thread = count(item.thread_id)
    const context = {
      day, observedAt, topic, evidence: clean(item.summary), source: '深海 AI 情报站',
      sourceUrl: base + '/' + day + '/' + (thread ? '#t-' + thread : ''),
    }
    for (const sample of item.samples) {
      const row = normalizeSample(sample, context, overseas)
      if (row) rows.push(row)
    }
  }
  return rows
}
