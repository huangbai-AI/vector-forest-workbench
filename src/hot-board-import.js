import { canonicalPostKey, redNoteUrl } from './favorite-rules.js'
import { normalizePlatformFilterValue, shanghaiDate, topicWeekStart } from './topic-week.js'

export const HOT_BOARD_MAX_BYTES = 1024 * 1024
export const HOT_BOARD_MAX_ROWS = 500
const required = {
  url: '作品链接', title: '作品标题', author: '作者', authorId: '作者号',
  publishedDay: '发布日期', day: '统计日期', topic: 'AI话题', source: '数据来源',
}
const numbers = {
  startFollowers: '期初粉丝', followers: '统计日粉丝', likes: '点赞', views: '播放',
  saves: '收藏', comments: '评论', shares: '分享',
}
const fields = { ...required, ...numbers, sourceUrl: '来源链接', official: '官方榜单', rank: '原榜名次' }
const maxColumns = Object.keys(fields).length + 1 // 允许另外保留一列「平台」。
export const HOT_BOARD_TEMPLATE = '\uFEFF' + Object.values(fields).join(',') + '\r\n'

const aliases = {
  平台: 'platform', 标题: 'title', 作者昵称: 'author', 作者ID: 'authorId', 作者编号: 'authorId',
  发布日: 'publishedDay', 统计日: 'day', 话题: 'topic', 来源: 'source',
  期末粉丝: 'followers', 日终粉丝: 'followers', 统计日日终粉丝: 'followers',
  点赞数: 'likes', 播放量: 'views', 收藏数: 'saves', 评论数: 'comments', 分享数: 'shares',
  数据来源链接: 'sourceUrl', 是否官方榜单: 'official', 名次: 'rank',
}
const headerKey = name => name.replace(/\s/g, '').toLowerCase()
const headers = new Map([
  ...Object.entries(fields).map(([key, label]) => [headerKey(label), key]),
  ...Object.entries(aliases).map(([label, key]) => [headerKey(label), key]),
])

function fail(line, message) {
  throw new Error('第' + line + '行，' + message)
}

// 从表头判断分隔符。保留原文件行号，带换行的标题仍算同一条作品。
function* readRows(input) {
  const text = input.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const first = text.match(/^[^\n]*\S[^\n]*/m)?.[0] || ''
  const delimiter = first.includes('\t') ? '\t' : ','
  let cells = [], value = '', quoted = false, closed = false
  let line = 1, start = 1
  for (let i = 0; i <= text.length; i++) {
    const ch = text[i] ?? '\n'
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        value += '"'
        i++
      } else if (ch === '"') {
        quoted = false
        closed = true
      } else {
        value += ch
        if (ch === '\n') line++
      }
    } else if (ch === delimiter || ch === '\n') {
      cells.push(value.trim())
      value = ''
      closed = false
      if (cells.length > maxColumns) fail(start, '列数过多，请检查逗号和各列位置。')
      if (ch === '\n') {
        if (cells.some(Boolean)) yield { line: start, cells }
        cells = []
        start = ++line
      }
    } else if (closed) {
      if (!/\s/.test(ch)) fail(start, '引号后多了内容，请检查分隔符。')
    } else if (ch === '"' && !value) {
      quoted = true
    } else {
      value += ch
    }
  }
  if (quoted) fail(start, '缺少结束的双引号。')
}

function readHeader(cells, line) {
  while (cells.at(-1) === '') cells.pop()
  const keys = cells.map((cell, i) => {
    const key = headers.get(headerKey(cell))
    if (!key) fail(line, '第' + (i + 1) + '列表头无法识别，请按模板填写。')
    return key
  })
  if (new Set(keys).size !== keys.length) fail(line, '表头有重复的列，请每项只保留一列。')
  const missing = Object.keys(required).filter(key => !keys.includes(key))
  if (missing.length) fail(line, '缺少表头「' + missing.map(key => required[key]).join('、') + '」。')
  return keys
}

function readUrl(value, line, source = false) {
  let url
  try { url = new URL(value) } catch {}
  if (!url || !/^https?:\/\//i.test(value) || /[\s\\]/.test(value) || url.username || url.password ||
      (source && url.protocol !== 'https:') || (!source && url.port)) {
    fail(line, source ? '来源链接请填完整的 https 网址，或留空。' : '请填写完整的作品链接。')
  }
  return url
}

// 仅从链接本身识别作品，重建指向平台作品页的地址，不保存分享者或跳转参数。
function readWork(value, line) {
  const link = readUrl(value, line)
  const key = canonicalPostKey(link.href)
  const platform = key.split(':')[0]
  const postId = key.slice(platform.length + 1)
  let url
  if (platform === 'douyin') {
    const kind = link.pathname.includes('/note/' + postId) ? 'note' : 'video'
    url = 'https://www.douyin.com/' + kind + '/' + postId
  } else if (platform === 'xiaohongshu') {
    url = redNoteUrl(postId, link.searchParams.get('xsec_token'), link.searchParams.get('xsec_source'))
  } else if (platform === 'bilibili' && /^\/video\/(BV[a-z0-9]{10}|av\d+)\/?$/i.test(link.pathname)) {
    const [video, page] = postId.split(':p')
    if (page && !Number.isSafeInteger(Number(page))) fail(line, 'B站作品分集编号无效。')
    url = 'https://www.bilibili.com/video/' + video + (page ? '?p=' + page : '')
  } else {
    fail(line, '无法识别作品，请复制抖音、小红书或 B站的作品页完整链接，短链接请先打开。')
  }
  return { platform, postId, url }
}

function validDay(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value
}

function readNumber(value, key, line) {
  if (!value) return null
  const number = Number(value.replaceAll(',', ''))
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(value) || !Number.isSafeInteger(number)) {
    fail(line, '「' + fields[key] + '」请填非负整数，没有数据请留空。')
  }
  if (key === 'rank' && number === 0) fail(line, '原榜名次从 1 开始。')
  return number
}

function parseRecord(raw, line, today) {
  for (const [key, label] of Object.entries(required)) {
    if (!raw[key]) fail(line, '请填写「' + label + '」。')
  }
  const { title, author, authorId, publishedDay, day, topic, source } = raw
  const work = readWork(raw.url, line)
  if (raw.platform && normalizePlatformFilterValue(raw.platform.replace(/\s/g, '')) !== normalizePlatformFilterValue(work.platform)) {
    fail(line, '平台与作品链接不一致。')
  }
  if (!/[\p{L}\p{N}]/u.test(authorId) || /[\s/\\?#]/.test(authorId) ||
      /^(?:未知|暂无|未获取|null|undefined|\d+(?:\.\d+)?e[+-]?\d+)$/i.test(authorId)) {
    fail(line, '请将作者号设为文本，再复制完整的账号编号。')
  }
  if (!/\p{L}/u.test(topic) || /^(?:AI|人工智能|AI相关|其他|未知|暂无)$/i.test(topic)) {
    fail(line, '请写具体的 AI 话题，如「视频生成」。')
  }
  if (!/[\p{L}\p{N}]/u.test(source) || /^(?:未知|暂无)$/.test(source)) fail(line, '请填写数据来源名称。')
  if (!validDay(publishedDay) || !validDay(day)) fail(line, '发布日期和统计日期请填有效日期，格式为 YYYY-MM-DD。')
  if (day < publishedDay) fail(line, '统计日期不能早于发布日期。')
  if (day > today) fail(line, '统计日期不能晚于今天。')
  const metrics = Object.fromEntries(Object.keys(numbers).map(key => [key, readNumber(raw[key], key, line)]))
  if (metrics.followers !== null && day === today) fail(line, '今天还没结束，统计日粉丝请留空或改填昨天及以前的数据。')
  if (raw.official && !/^(是|否|1|0|true|false)$/i.test(raw.official)) fail(line, '「官方榜单」请填是或否，或留空。')
  return {
    ...work, title, author, authorId, publishedDay, day, ...metrics, topic, source,
    sourceUrl: raw.sourceUrl ? readUrl(raw.sourceUrl, line, true).href : '',
    official: /^(是|1|true)$/i.test(raw.official), rank: readNumber(raw.rank, 'rank', line),
  }
}

export function parseHotBoardImport(text, today = shanghaiDate()) {
  if (typeof text !== 'string') fail(1, '请选择 CSV 文件或粘贴带表头的表格。')
  if (text.length > HOT_BOARD_MAX_BYTES || new TextEncoder().encode(text).length > HOT_BOARD_MAX_BYTES) {
    fail(1, '表格超过 1 MB，请分批导入。')
  }
  const rows = [], works = new Map(), samples = new Map(), fans = new Map()
  let columns, width
  for (const { line, cells } of readRows(text)) {
    if (!columns) {
      width = cells.length
      columns = readHeader(cells, line)
      continue
    }
    if (rows.length >= HOT_BOARD_MAX_ROWS) fail(line, '每次最多导入 500 行数据，请分批导入。')
    if (cells.length > width || cells.slice(columns.length).some(Boolean)) {
      fail(line, '数据列多于表头，请检查标题、数字中的逗号和各列位置。')
    }
    const raw = Object.fromEntries(columns.map((key, i) => [key, cells[i] || '']))
    const row = parseRecord(raw, line, today)
    const { platform, postId, authorId, publishedDay, day, source, startFollowers, followers } = row
    const key = platform + ':' + postId
    const previous = works.get(key)
    if (previous && (previous.authorId !== authorId || previous.publishedDay !== publishedDay)) {
      fail(line, '同一作品的作者号或发布日期与第' + previous.line + '行不一致。')
    }
    works.set(key, { authorId, publishedDay, line })
    const sample = JSON.stringify([key, day, source])
    if (samples.has(sample)) fail(line, '与第' + samples.get(sample) + '行重复，同一作品、日期和来源只填一行。')
    samples.set(sample, line)

    // 也核对相邻两周共用的周三，避免一周的期末值和下一周的期初值矛盾。
    const before = new Date(Date.parse(topicWeekStart(publishedDay)) - 86400000).toISOString().slice(0, 10)
    for (const [date, count] of [[before, startFollowers], [day, followers]]) {
      if (count === null) continue
      const id = JSON.stringify([platform, authorId, date])
      const saved = fans.get(id)
      if (saved && saved.count !== count) fail(line, '该作者 ' + date + ' 的日终粉丝数与第' + saved.line + '行不一致。')
      fans.set(id, { count, line })
    }
    rows.push(row)
  }
  if (!rows.length) fail(columns ? 2 : 1, columns ? '请在表头下方填写作品数据。' : '请粘贴表头和作品数据。')
  return rows
}
