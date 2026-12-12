const dayMs = 86400000

export const MEMBER_ORDER = ['黄白', '正源', '豹朴', '奕伶']
export const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

export function shanghaiDate(at = new Date()) {
  const value = new Date(at)
  if (!Number.isFinite(value.getTime())) throw new Error('日期无效')
  return new Date(value.getTime() + 8 * 3600000).toISOString().slice(0, 10)
}

// 周四 00:00 至 下周三 23:59 为一周（北京时间）
export function topicWeekStart(at = new Date()) {
  const dateStr = typeof at === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(at) ? at : shanghaiDate(at)
  const date = new Date(dateStr + 'T00:00:00Z')
  const offset = (date.getUTCDay() + 3) % 7
  return new Date(date.getTime() - offset * dayMs).toISOString().slice(0, 10)
}

export function topicWeekEnd(start) {
  return new Date(Date.parse(start + 'T00:00:00Z') + 6 * dayMs).toISOString().slice(0, 10)
}

export function topicWeekDates(start) {
  const base = Date.parse(start + 'T00:00:00Z')
  return Array.from({ length: 7 }, (_, index) => new Date(base + index * dayMs).toISOString().slice(0, 10))
}

export function topicDateWeekday(dateStr) {
  const day = new Date(dateStr + 'T00:00:00Z').getUTCDay()
  return WEEKDAY_NAMES[day] || ''
}

export function topicWeekLabel(start) {
  const end = topicWeekEnd(start)
  return `${start.slice(5)} – ${end.slice(5)}`
}

export function itemCollectedDate(item) {
  if (item.collectedOn && /^\d{4}-\d{2}-\d{2}$/.test(item.collectedOn)) return item.collectedOn
  return shanghaiDate(item.createdAt || new Date())
}

export function itemWeekStart(item) {
  return topicWeekStart(itemCollectedDate(item))
}

export function itemMonth(item) {
  if (item.month && /^\d{4}-(0[1-9]|1[0-2])$/.test(item.month)) return item.month
  return itemCollectedDate(item).slice(0, 7)
}

export function topicCategoryLabel(category) {
  return category === '选题' ? '选题' : '参考视频'
}

export function sourceLabel(link) {
  try {
    const host = new URL(link).hostname.replace(/^www\./, '').toLowerCase()
    if (/(^|\.)douyin\.com$/.test(host)) return '抖音'
    if (/(^|\.)(xiaohongshu\.com|xhslink\.com)$/.test(host)) return '小红书'
    if (/(^|\.)(bilibili\.com|b23\.tv)$/.test(host)) return '哔哩哔哩'
    if (/(^|\.)(youtube\.com|youtu\.be)$/.test(host)) return 'YouTube'
    if (/(^|\.)instagram\.com$/.test(host)) return 'Instagram'
    if (/(^|\.)tiktok\.com$/.test(host)) return 'TikTok'
    if (/(^|\.)(x\.com|twitter\.com)$/.test(host)) return 'X'
    return host
  } catch {
    return '链接'
  }
}

export function extractVideoShare(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) return { url: '', title: '', sourceAuthor: '' }
  const match = text.match(/https?:\/\/[^\s"'<>，。！？）】》]+/i)
  const url = match ? match[0].replace(/[),.;:!?，。；：！？】》]+$/, '') : ''
  let title = ''
  let sourceAuthor = ''
  const bracket = text.match(/【([^【】]{2,200})】/)
  if (bracket) {
    const cleanBracket = bracket[1].replace(/\s*\|\s*(小红书|抖音|哔哩哔哩|bilibili|YouTube)[^|]*$/i, '').trim()
    const parts = cleanBracket.split(/\s+-\s+/)
    if (parts.length >= 2) {
      sourceAuthor = parts.pop().trim().slice(0, 80)
      title = parts.join(' - ').trim().slice(0, 200)
    } else {
      title = cleanBracket.slice(0, 200)
    }
  }
  return { url, title, sourceAuthor }
}

export function formatLikes(value) {
  if (value === null || value === undefined || value === '') return ''
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return ''
    if (!/^\d+$/.test(trimmed)) return trimmed
    value = Number(trimmed)
  }
  if (!Number.isFinite(value) || value < 0) return ''
  if (value >= 10000) return (value / 10000).toFixed(value >= 100000 ? 0 : 1).replace(/\.0$/, '') + '万'
  return String(Math.floor(value))
}

export function orderedMemberNames(members = [], items = []) {
  const names = new Set()
  for (const name of MEMBER_ORDER) names.add(name)
  for (const member of members) {
    if (member?.name) names.add(member.name)
  }
  for (const item of items) {
    if (item.owner?.name) names.add(item.owner.name)
    for (const rec of item.recommendations || []) {
      if (rec?.author) names.add(rec.author)
    }
  }
  return [...names]
}
