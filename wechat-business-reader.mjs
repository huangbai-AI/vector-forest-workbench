// 桌面端独立复制此文件。只调用已安装的微信只读工具，不保存聊天记录。
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const runFile = promisify(execFile)
const reader = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'skills/wechat-cli/scripts/reader.sh')
const day = 86400000
const limit = 200
const sessionLimit = 600
const pageSize = 300

async function runLocal(args, timeout) {
  const { stdout } = await runFile(reader, args, { timeout, maxBuffer: 12 * 1024 * 1024 })
  return JSON.parse(stdout)
}

function unavailable(message) {
  return Object.assign(new Error(message), { code: 'WECHAT_READER_UNAVAILABLE' })
}

function timestamp(value) {
  const number = Number(value)
  return Number.isFinite(number) ? (number < 1e12 ? number * 1000 : number) : Date.parse(value)
}

function label(value, id) {
  if (!value || value === id) return ''
  return String(value).normalize('NFKC')
    .replace(/(?:https?:\/\/|www\.)\S+|[\w.+-]+@[\w.-]+|wxid_[\w-]+|[\w-]+@chatroom/gi, '')
    .replace(/(?:微信号?|电话|手机|联系方式|联系我|税号|账号|卡号|邮箱)\s*[:：]?\s*[\w@.+-]+/gi, '')
    .replace(/(?:\d[\s-]*){5,}|[a-z0-9_-]{16,}/gi, '')
    .replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 72)
}

const platformPatterns = [
  ['抖音', /抖音|星图/], ['小红书', /小红书|小红薯|\bxhs\b|蒲公英/i],
  ['B 站', /b\s*站|哔哩哔哩|bilibili|花火/i], ['视频号', /视频号/], ['全平台', /全平台/],
]
const business = /商务|商单|品牌方|品牌合作|合作群|合作沟通|询单|合作邀约|投放|达人合作|广告主|报备|排竞|锁档|下单合作|黄大贝|(?:^|[^a-z])pr(?:$|[^a-z])/i
const dealEvidence = /合作(?:已|确认|确定|敲定)|(?:确定|确认|敲定|品牌|商务|项目)(?:了)?合作|推广合作|品牌推广|商务报价|水下应收|达人报价|商务询单|下单合作|报价.*档期|档期.*报价/
const community = /交流群|讨论群|粉丝群|会员群|报名群|学习群|创作者群|内测群|社群|闲聊群|家人群|业主群|福利群|内部群/
const confirmed = /(?:确认|确定|敲定|已定)(?:了)?(?:这次|本次)?合作|合作(?:已经|已)?(?:确认|确定|敲定|定了|定下来了)|已(?:经)?(?:下单|签约|签署合同|锁档)|下单(?:了|成功|完成)|合同(?:已签|签好了)|正式开工|确定接单|已接单/
const tentative = /还没|没(?:有)?(?:最终)?(?:确认|确定|敲定|下单|签约)|未(?:能|最终|正式)?(?:确认|确定|敲定|下单|签约)|待(?:客户|品牌方)?(?:确认|确定|下单)|不(?:确定|确认|下单)|尚未|暂定|如果|假如|能否|是否|可以吗|合作(?:了)?吗|下单(?:了)?吗|[?？]/
const intent = /预留(?:一下|下|个)?(?:档期|排期)|留个档期|有档期|档期(?:还有|空|可以|方便)|锁档|排竞|选题(?:已经|已)?(?:过了|通过|确认)|通过选题|准备下单|走合同|发(?:了|下)?电子签|意向合作|合作意向|询单|确认报价|预算(?:已过|通过|已批)|入选|中选/
const cancelledProject = /不(?:再|能|想|会|考虑|方便)?(?:接单|接了|合作|做了|推进|投放)|婉拒|谈崩|没谈成|取消(?:了)?(?:合作|订单|项目|投放)|(?:合作|项目|订单|投放)(?:已|先)?取消|已结案|已发布|已经发布|发布完了|没选上/
const refused = /拒绝|未通过|不接(?:这单|这个|啦|哈|$)|不需要预留|不用预留|没有档期|不予合作/
const changed = /调整到?|改(?:到|成|为|期)|顺延|延后|延期|推迟|提前到?|挪到|变更/
const nodePattern = /选题|大纲|脚本|文案|视频初稿|初稿|初版|拍摄|粗剪|样片|成片|终稿|交稿|交付|过审|上线|发布|发稿|发片|排期|档期|定档|提交|返稿|修改稿|定稿|审稿|送审|提审|分发|报备/g
const datePattern = /(?<!\d)(?:(?:20\d{2}[年.\/-])?(?:1[0-2]|0?[1-9])[月.\/-](?:3[01]|[12]\d|0?[1-9])[号日]?|(?:3[01]|[12]\d|0?[1-9])[日号]|今[天晚]|明[天早晚]|后天|大后天|(?:本|这|下下?)?(?:周|星期)[一二三四五六日天])(?![\d.%万千元折])\s*(?:凌晨|早上|上午|中午|下午|傍晚|晚上)?/g
const finance = /发票|开票|开具专票|开具普票|开专票|开普票|返点|返款|返佣|回款|收款|结款|尾款|应收|打款|到账|水下(?!拍摄|相机|镜头|摄影|世界|运动)/g

// 只保留日期和白名单节点。按语序分别处理“脚本 3 日”和“3 日脚本”。
function scheduleText(text) {
  const entries = new Set()
  let previousNodes = []
  let previousDate = ''
  for (const part of text.split(/[，,。！!？?；;\n]+/)) {
    if (/作废|待定|暂定|仅举例|示例|暂不|待确认|不发布|不发稿|不再上线/.test(part)) continue
    let dates = [...part.matchAll(datePattern)]
    let nodes = [...new Set(part.match(nodePattern))]
    const change = part.search(changed)
    if (change >= 0 && dates.some(date => date.index > change)) dates = dates.filter(date => date.index > change)
    else if (/取消/.test(part)) continue
    if (!dates.length) {
      if (nodes.length) previousNodes = nodes
      continue
    }
    if (change >= 0 && !nodes.length) nodes = previousNodes
    const prefix = part.search(nodePattern) >= 0 && part.search(nodePattern) < dates[0].index
    dates.forEach((date, i) => {
      const section = prefix
        ? part.slice(i ? dates[i - 1].index + dates[i - 1][0].length : 0, date.index)
        : part.slice(date.index + date[0].length, dates[i + 1]?.index)
      const matched = dates.length === 1 ? nodes : [...new Set(section.match(nodePattern))]
      const when = date[0].replace(/\s/g, '')
      if (!matched.length && !changed.test(part) && !/档期|排期|定档/.test(part)) return
      if (change >= 0 && previousDate) {
        for (const node of matched) entries.delete(previousDate + ' ' + node)
      }
      if (!matched.length) entries.add(when)
      for (const node of matched) entries.add(when + ' ' + node)
      previousDate = when
      previousNodes = matched
    })
  }
  return [...entries].join('；').slice(0, 240)
}

function projectName(text, groupName) {
  const explicit = text.match(/(?:品牌|产品|项目)(?:名称|名)?\s*[:：]\s*([\p{L}\d._+\- ]{1,36})(?=$|[，,。；;、\n])/u)?.[1]
  if (explicit) return label(explicit)
  if (!groupName || /未命名群|商务群|询单群/.test(groupName)) return ''
  return groupName.replace(/(?:黄白|对接群|沟通群|合作群|项目群|商务合作|商务群|执行群|推广群)/g, '')
    .replace(/^[\s+_×|·-]+|[\s+_×|·-]+$/g, '').trim()
}

function classify(record, chat, source) {
  const { text, time, notice } = record
  const name = projectName(text, chat.group ? chat.name : '')
  const platforms = platformPatterns.filter(([, pattern]) => pattern.test(text)).map(([platform]) => platform)
  const dateText = scheduleText(text)
  const inScope = chat.business || business.test(text) || intent.test(text) ||
    /合作|合同|下单|报价|脚本|大纲|开票|返点|发票|水下应收/.test(text)
  const items = []
  function add(type, description, dates = '') {
    const id = createHash('sha256').update(JSON.stringify([chat.id, type, time, record.key])).digest('hex')
    const summary = [notice && '群公告', description, platforms.join('、'), dates].filter(Boolean).join(' · ').slice(0, 240)
    items.push({ id, type, source, time: new Date(time).toISOString(), summary, name, dateText: dates, platforms })
  }
  const money = [...new Set(text.match(finance))]
  if (money.length && (inScope || /返点|返佣|开票|发票|水下应收/.test(text))) add('finance', '待核对' + money.join('、'))
  if (refused.test(text) || cancelledProject.test(text)) return items
  const strong = (chat.business || /合作|签约|合同|商单|报备|品牌|接单/.test(text)) &&
    text.split(/[，,。！!；;\n]/).some(line => confirmed.test(line) && !tentative.test(line))
  const lead = text.match(intent)?.[0] || (/报价|预算|询价/.test(text) && /档期|排期|合作|投放|报备/.test(text) ? '询价与合作条件' : '')
  if (strong) add('confirmed', '已确认合作', dateText)
  else if (lead && !/不需要|不考虑/.test(text)) add('intent', '跟进' + lead, dateText)
  else if (inScope && (dateText || (changed.test(text) && text.search(nodePattern) >= 0))) {
    add('schedule', changed.test(text) ? '排期有调整' : '核对排期', dateText)
  }
  return items
}

function target(session, cutoff) {
  const id = session.username || session.talker_id
  if (typeof id !== 'string' || !id || id.startsWith('-') || !(timestamp(session.last_timestamp || session.last_message_time) >= cutoff)) return null
  const name = label(session.display_name, id)
  const group = session.chat_type === 'group' || id.endsWith('@chatroom')
  if (group && community.test(name) && !business.test(name)) return null
  if (!group && !['private', 'corp_im'].includes(session.chat_type || session.type)) return null
  return { id, name, group, business: business.test(name) || /合作|对接群|执行群|项目群|推广群/.test(name),
    related: dealEvidence.test(session.summary) || /商务邀约|请问.*档期|合作意向|品牌投放/.test(session.summary) }
}

// run 与 now 仅供本机测试注入，桌面入口无参数调用，不传入页面请求。
export async function scanWechatBusiness({ run = runLocal, now = Date.now() } = {}) {
  const end = Number(now)
  const cutoff = end - 20 * day
  const deadline = Date.now() + 145000
  const warnings = new Set()
  const items = new Map()
  const contacts = new Set()
  const windowArgs = ['--after', String(Math.floor(cutoff / 1000)), '--before', String(Math.floor(end / 1000))]
  async function read(args, field) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw unavailable('扫描超时，请稍后重试。')
    const result = await run(args, Math.min(20000, remaining))
    if (!result?.ok || !result.data || (field && !Array.isArray(result.data[field]))) throw unavailable('微信读取异常。')
    return result.data
  }
  let plan, doctor
  try {
    const check = await read(['self-test'])
    if (!check.passed) throw unavailable('微信只读工具自检失败。')
    plan = await read(['access-plan', '--pretty'])
    doctor = await read(['--pretty', 'doctor'])
  } catch {
    throw unavailable('微信只读工具检查失败，请确认本机已安装并配置微信读取工具后重试。')
  }
  const state = doctor.status?.status ?? doctor.status ?? doctor
  if (state.live_database_read_ok !== true || plan.live_database_read_ok !== true) {
    throw unavailable(state.notification_preview_ok
      ? '本机只能读取通知预览，请先完成微信聊天记录的只读配置。'
      : '本机微信聊天记录尚不可读，请检查当前账号的只读配置。')
  }
  let sessions
  try {
    sessions = (await read(['sessions', '--limit', String(sessionLimit)], 'sessions')).sessions
  } catch {
    throw unavailable('微信会话列表读取失败，请检查本机微信后重试。')
  }
  if (sessions.length >= sessionLimit) warnings.add('仅检查最近 600 个会话，可能遗漏部分合作。')
  const targets = sessions.map(session => target(session, cutoff)).filter(Boolean)
  const groups = targets.filter(chat => chat.group)
  const notices = new Map()
  if (groups.length) {
    try {
      const data = await read(['announcements', ...windowArgs, '--limit', String(sessionLimit)], 'announcements')
      for (const notice of data.announcements) {
        if (!notices.has(notice.chatroom_id)) notices.set(notice.chatroom_id, [])
        notices.get(notice.chatroom_id).push(notice)
      }
    } catch {
      warnings.add('未能读取群公告，请在微信核对公告中的排期。')
    }
  }
  let scanned = 0
  async function scan(chat) {
    const records = []
    function collect(message, notice) {
      const time = timestamp(message.publish_time || message.timestamp || message.create_time || message.time)
      if (!(time >= cutoff && time <= end)) return
      const text = String(message.announcement || message.text || message.content || message.display_content || '').trim()
      if (!text || text.startsWith('<')) return
      records.push({ time, text, notice, key: notice ? 'notice' : message.local_id || message.server_id || text,
        sender: !message.from_me && message.sender_wxid })
    }
    for (const notice of notices.get(chat.id) || []) collect(notice, true)
    try {
      for (let offset = 0; ; offset += pageSize) {
        const data = await read(['timeline', chat.id, ...windowArgs, '--limit', String(pageSize), '--offset', String(offset),
          '--kind-name', 'text', '--display-order', 'asc', '--include-media-paths', 'false'], 'messages')
        for (const message of data.messages) collect(message, false)
        if (!data.query?.has_more || !data.messages.length) break
        if (offset + pageSize >= 1500) {
          warnings.add('消息较多的会话只检查了最近 1500 条文字消息。')
          break
        }
      }
      scanned++
    } catch {
      warnings.add('部分会话读取失败，结果可能不完整。')
    }
    if (!records.length) return
    if (chat.related || contacts.has(chat.id) || records.some(({ text }) => business.test(text) || dealEvidence.test(text))) chat.business = true
    let source = (chat.group ? '群聊 · ' : '私聊 · ') + (chat.name || (chat.group ? '未命名群' : '未命名联系人'))
    if (chat.group && !chat.name) {
      try {
        const { members } = await read(['members', chat.id, '--limit', '12'], 'members')
        const names = members.map(m => label(m.display_name || m.nick_name || m.nickname, m.username)).filter(Boolean).slice(0, 3)
        if (names.length) source += '（' + names.join('、') + '）'
      } catch {
        warnings.add('部分未命名群无法显示成员昵称。')
      }
    }
    const cancelled = new Set()
    for (const record of records.sort((a, b) => b.time - a.time)) {
      const project = projectName(record.text, chat.group ? chat.name : '')
      if (cancelledProject.test(record.text) && (chat.group || project)) cancelled.add(chat.group ? '*' : project)
      const found = classify(record, chat, source)
      // 只关联亲自参与商务沟通的对接人，不按群成员名单扩展私聊。
      if (chat.group && record.sender && (dealEvidence.test(record.text) ||
        (chat.business && found.some(item => item.type === 'confirmed' || item.type === 'intent')))) contacts.add(record.sender)
      for (const item of found) {
        if (item.type !== 'finance' && cancelled.has(chat.group ? '*' : item.name)) continue
        items.set(item.id, item)
      }
    }
  }
  async function batch(chats) {
    const queue = chats.values()
    await Promise.all(Array.from({ length: 3 }, async () => {
      for (const chat of queue) {
        if (Date.now() >= deadline) {
          warnings.add('本次扫描到达时限，部分会话尚未检查。')
          break
        }
        await scan(chat)
      }
    }))
  }
  await batch(groups)
  const privateChats = targets.filter(chat => !chat.group && (chat.business || chat.related || contacts.has(chat.id)))
  await batch(privateChats)
  if (groups.length + privateChats.length && !scanned && !items.size) {
    throw unavailable('未能读取微信聊天记录，请检查本机微信后重试。')
  }
  if (items.size > limit) warnings.add('线索较多，仅显示最新 200 条。')
  const sorted = [...items.values()].sort((a, b) => b.time.localeCompare(a.time) || a.id.localeCompare(b.id))
  return { items: sorted.slice(0, limit), warnings: [...warnings] }
}
