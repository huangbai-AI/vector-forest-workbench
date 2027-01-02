// 工作台以北京时间确定当天，日期运算统一用 UTC，避免浏览器时区和夏令时造成偏移。
export function dateValue(type, raw) {
  const text = raw.trim()
  if (type === 'time') {
    const match = text.match(/^(\d{1,2}):?(\d{2})$/)
    return match && +match[1] < 24 && +match[2] < 60 ? match[1].padStart(2, '0') + ':' + match[2] : ''
  }
  const pattern = type === 'month' ? /^(\d{4})-?(\d{2})$/ : /^(\d{4})-?(\d{2})-?(\d{2})$/
  const match = text.match(pattern)
  if (!match || +match[1] === 0) return ''
  const value = match.slice(1).join('-')
  const day = type === 'month' ? value + '-01' : value
  const date = new Date(day + 'T00:00:00Z')
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(day) ? value : ''
}

export function monthDays(month) {
  const date = new Date(month + '-01T00:00:00Z')
  const offset = (date.getUTCDay() + 6) % 7
  date.setUTCMonth(date.getUTCMonth() + 1, 0)
  return { offset, count: date.getUTCDate() }
}

export function shiftMonth(month, step) {
  const date = new Date(month + '-01T00:00:00Z')
  date.setUTCMonth(date.getUTCMonth() + step)
  return date.getUTCFullYear() >= 1 && date.getUTCFullYear() <= 9999 ? date.toISOString().slice(0, 7) : ''
}
