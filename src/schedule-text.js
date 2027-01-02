import { release, shiftClock } from './model.js'
import { milestoneKinds, timelineKinds, timelineLabel } from './studio-model.js'

// 先匹配所有协作阶段，再取四个默认节点，避免“选题 1.1，大纲 1.2”把选题日期记到大纲上。
const names = Object.fromEntries(milestoneKinds.flatMap(kind => [[kind.normalize('NFKC'), kind], [timelineLabel(kind), kind]]))
Object.assign(names, { 发稿: release, 上线: release, 发布与分享: release })
const day = String.raw`(?<![\d.])(?:(?:20\d{2})[年./-])?\d{1,2}[月./-]\d{1,2}(?![\d.])(?:日|号)?(?:\s*(?:上午|下午|晚上|中午))?(?:\s*(?:[01]?\d|2[0-3]):[0-5]\d)?`
const stageNames = [...Object.keys(names), '拍摄', '录制', '剪辑', '粗剪', '精剪', '封面', '修改']
const kind = '(?:' + stageNames.sort((a, b) => b.length - a.length).join('|') + ')'
const sep = '[ \\t:：|，,]*(?:计划|提交|完成|交付|时间|日期|截止|前|交|出|审|定稿|确认)*[ \\t:：|]*'
const pairs = new RegExp('(' + day + ')' + sep + '(' + kind + ')|(' + kind + ')' + sep + '(' + day + ')', 'gu')

// 没有年份时，以项目归属月为中心推断跨年，例如一月项目的十二月大纲。
export function readSchedule(text, month) {
  const [year, m] = month.split('-').map(Number)
  const result = []
  for (const row of String(text || '').normalize('NFKC').split(/[\n；;]/)) {
    if (/取消|作废|待定|仅举例|示例|暂不/.test(row)) continue
    for (const match of row.matchAll(pairs)) {
      const matchedKind = names[match[2] || match[3]]
      if (!timelineKinds.includes(matchedKind)) continue
      const raw = match[1] || match[4]
      const clock = raw.match(/(\d{1,2}):(\d{2})$/)
      const numbers = raw.slice(0, clock?.index).match(/\d+/g).map(Number)
      const d = numbers.pop(), mo = numbers.pop()
      const y = numbers.pop() || year + (mo - m > 6 ? -1 : m - mo > 6 ? 1 : 0)
      const date = [y, mo, d].map(n => String(n).padStart(2, '0')).join('-')
      if (!Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) continue
      const period = raw.includes('上午') ? 'am' : /下午|晚上|中午/.test(raw) ? 'pm' : ''
      let time = clock && clock[0].padStart(5, '0')
      if (time && period) time = shiftClock(time, period)
      result.push({ kind: matchedKind, date, period: time ? (time < '12:00' ? 'am' : 'pm') : period, ...(time && { endTime: time }) })
    }
  }
  return result
}
