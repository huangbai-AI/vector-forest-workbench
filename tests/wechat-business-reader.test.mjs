import test from 'node:test'
import assert from 'node:assert/strict'
import { scanWechatBusiness } from '../wechat-business-reader.mjs'

const now = Date.parse('2027-01-02T00:30:00+08:00')
const recent = now / 1000 - 86400
const id = '789456123@chatroom'
const group = { username: id, chat_type: 'group', display_name: '星云合作群', last_timestamp: recent }
const chat = { username: 'wxid_test', chat_type: 'private', display_name: '小荷', last_timestamp: recent }
const msg = (text, local_id = 1, create_time = recent) => ({ local_id, create_time, text, kind_name: 'text' })

// 仿照本机 rion-wechat-cli 的返回结构，所有调用都由内存中的示例代替。
function fixture({ sessions = [group], messages = {}, announcements = [], members = [], override = {} } = {}) {
  const calls = []
  const replies = {
    'self-test': { passed: true },
    'access-plan': { state: 'ready', live_database_read_ok: true },
    doctor: { status: { status: { live_database_read_ok: true } } },
    sessions: { sessions },
    timeline: args => ({ query: { has_more: false }, messages: messages[args[1]] ?? [] }),
    announcements: { announcements },
    members: { members },
    ...override,
  }
  const run = async args => {
    calls.push(args)
    const command = args[0] === '--pretty' ? args[1] : args[0]
    const reply = replies[command]
    if (!reply) throw new Error('意外命令')
    const data = typeof reply === 'function' ? await reply(args) : reply
    return { ok: true, command, data }
  }
  return { calls, scan: () => scanWechatBusiness({ run, now }) }
}

test('只读通道检查失败或只有通知预览时，不扫描，不返回底层错误和路径', async () => {
  for (const override of [
    { 'self-test': { passed: false } },
    { 'access-plan': { live_database_read_ok: false } },
    { doctor: { status: { status: { notification_preview_ok: true, live_database_read_ok: false } } } },
    { doctor: () => { throw new Error('测试隐私数据') } },
  ]) {
    const { scan, calls } = fixture({ override })
    await assert.rejects(scan, error => {
      assert.equal(error.code, 'WECHAT_READER_UNAVAILABLE')
      assert.doesNotMatch(error.message, /测试隐私数据/)
      if (override.doctor?.status) assert.match(error.message, /通知预览/)
      return true
    })
    assert.ok(!calls.some(args => args[0] === 'sessions'))
  }
})

test('按实际命令顺序读取最近 20 天，保留跨年多节点，财务单列且不暴露原文和号码', async () => {
  const text = '品牌：星云，已确定合作，小红书、抖音、b站和视频号，12月31日下午大纲，1月3日上午脚本、初稿，1月5日发布。请开发票，水下应收和返点待核，税号913456789012345678，手机13812345678，私密备注abc'
  const { scan, calls } = fixture({ messages: { [id]: [msg(text), msg('提前到明天发稿', 2, recent - 20 * 86400), msg('提前到明天发稿', 3, now + 1)] } })
  const first = await scan()
  assert.deepEqual(calls.slice(0, 3), [['self-test'], ['access-plan', '--pretty'], ['--pretty', 'doctor']])
  const timeline = calls.find(args => args[0] === 'timeline')
  assert.equal(timeline[1], id)
  assert.equal(timeline[timeline.indexOf('--include-media-paths') + 1], 'false')
  assert.equal(+timeline[timeline.indexOf('--after') + 1], now / 1000 - 20 * 86400)
  assert.deepEqual(first.warnings, [])
  assert.deepEqual(first, await scan())
  assert.equal(first.items.length, 2)
  const confirmed = first.items.find(item => item.type === 'confirmed')
  assert.equal(confirmed.dateText, '12月31日下午 大纲；1月3日上午 脚本；1月3日上午 初稿；1月5日 发布')
  assert.equal(confirmed.time, '2026-12-31T16:30:00.000Z')
  assert.equal(confirmed.source, '群聊 · 星云合作群')
  assert.equal(confirmed.name, '星云')
  assert.deepEqual(confirmed.platforms, ['抖音', '小红书', 'B 站', '视频号'])
  const money = first.items.find(item => item.type === 'finance')
  assert.match(money.summary, /发票.*水下.*应收.*返点/)
  assert.equal(money.dateText, '')
  assert.notEqual(money.id, confirmed.id)
  assert.doesNotMatch(JSON.stringify(first), /chatroom|913456|138123|私密备注|测试隐私/)
})

test('群公告独立读取，未命名群显示昵称，相关私聊按群内对接人识别', async () => {
  const { scan, calls } = fixture({
    sessions: [
      { ...group, display_name: id }, chat,
      { ...chat, username: 'wxid_other', display_name: '朋友' },
      { ...group, username: '222@chatroom', display_name: '同学交流群' },
      { ...group, username: '333@chatroom', last_timestamp: recent - 20 * 86400 },
    ],
    messages: {
      [id]: [{ ...msg('合作已确认'), sender_wxid: chat.username }],
      [chat.username]: [msg('品牌：飞球，选题通过，先预留档期')],
    },
    announcements: [
      { chatroom_id: id, announcement: '脚本 1月3日上午，发布 1月5日下午，视频号', publish_time: recent + 10 },
      { chatroom_id: id, announcement: '1月8日发布', publish_time: recent - 20 * 86400 },
    ],
    members: [{ display_name: '小白' }, { nick_name: '小荷' }, { display_name: 'wxid_secret' }],
  })
  const { items } = await scan()
  assert.equal(items.length, 3)
  assert.equal(items[0].source, '群聊 · 未命名群（小白、小荷）')
  assert.equal(items[0].type, 'schedule')
  assert.match(items[0].summary, /群公告/)
  assert.equal(items[0].dateText, '1月3日上午 脚本；1月5日下午 发布')
  assert.equal(items.find(i => i.type === 'intent').source, '私聊 · 小荷')
  assert.deepEqual(calls.filter(args => args[0] === 'timeline').map(args => args[1]), [id, chat.username])
})

test('排期改动只给新日期，按实际节点输出，不把未知节点猜成发布', async () => {
  const { items } = await fixture({ messages: { [id]: [
    msg('原定12月31日发布，改到1月6日下午', 1, recent + 30),
    msg('脚本从1月4日改为1月7日上午', 2, recent + 20),
    msg('排期改到1月8日', 3, recent + 10),
    msg('发布延期了', 4),
  ] } }).scan()
  assert.deepEqual(items.map(i => i.dateText), ['1月6日下午 发布', '1月7日上午 脚本', '1月8日 排期', ''])
  assert.ok(items.every(i => i.type === 'schedule'))
})

test('未确定、追问、拒绝、取消与收尾不算已确认，保留单独的发票线索', async () => {
  const { items } = await fixture({ messages: { [id]: [
    msg('已确认合作', 1, recent - 50), msg('项目已取消', 2, recent - 45),
    msg('还未确定合作', 3), msg('确定合作了吗？', 4), msg('是否确定合作', 5),
    msg('已拒绝，不合作了', 6), msg('已发布，麻烦开票', 7, recent - 40),
    msg('报价已发请查收', 8), msg('<msg>已下单</msg>', 9),
  ] } }).scan()
  assert.deepEqual(items.map(i => i.type), ['finance'])
})

test('私聊按商务备注和最近消息筛选，翻页、超限及部分失败均可见', async () => {
  const chats = Array.from({ length: 7 }, (_, i) => ({ ...chat, username: 'wxid_' + i, display_name: '商务' + i }))
  let active = 0
  let peak = 0
  const { scan, calls } = fixture({
    sessions: [...chats, { ...chat, summary: '确认合作' }],
    override: {
      timeline: async args => {
        peak = Math.max(peak, ++active)
        await new Promise(resolve => setTimeout(resolve, 2))
        active--
        if (args[1] === 'wxid_0') throw new Error('测试隐私')
        if (args[1] !== chat.username) return { messages: [] }
        if (args.includes('300') && +args[args.indexOf('--offset') + 1]) return { messages: [msg('返点', 999, recent - 500)] }
        return { query: { has_more: true }, messages: Array.from({ length: 205 }, (_, i) => msg('开票', i + 1, recent - i)) }
      },
    },
  })
  const { items, warnings } = await scan()
  assert.equal(peak, 3)
  assert.equal(items.length, 200)
  assert.equal(new Set(items.map(i => i.id)).size, 200)
  assert.equal(calls.filter(args => args[1] === chat.username).length, 2)
  assert.match(warnings.join(''), /读取失败.*200/)
  assert.doesNotMatch(JSON.stringify(warnings), /测试隐私/)
  for (const item of items) {
    assert.match(item.id, /^[a-zA-Z0-9_:-]{1,128}$/)
    assert.ok(Object.values(item).every(value => value.length <= 240))
  }
})

test('普通多人群的日常下单、未参与合作的群成员不会触发私聊读取', async () => {
  const other = { ...group, username: '456@chatroom', display_name: '周末团购' }
  const { scan, calls } = fixture({
    sessions: [group, other, chat, { ...chat, username: 'wxid_member' }],
    messages: {
      [id]: [{ ...msg('确定合作，1月3日发布') }, { ...msg('大家好', 2), sender_wxid: 'wxid_member' }],
      [other.username]: [{ ...msg('已下单水果'), sender_wxid: chat.username }],
    },
  })
  const { items } = await scan()
  assert.equal(items.length, 1)
  assert.deepEqual(calls.filter(args => args[0] === 'timeline').map(args => args[1]), [id, other.username])
})

test('未确认和举例排期不会被当成确定的发布日，保留明确节点', async () => {
  const { items } = await fixture({ messages: { [id]: [
    msg('确定合作，1月3日上午脚本，暂定1月8日发布，1月4日初稿已作废，示例1月9日发布'),
    msg('没确认合作', 2), msg('确定合作了吗', 3), msg('暂不发布，原定1月6日发布已取消', 4),
  ] } }).scan()
  assert.equal(items.length, 1)
  assert.equal(items[0].type, 'confirmed')
  assert.equal(items[0].dateText, '1月3日上午 脚本')
})
