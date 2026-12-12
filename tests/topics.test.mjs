import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extractVideoShare, topicWeekStart, topicWeekEnd } from '../src/topic-week.js'

test('支持从带文字的各平台分享口令中提取视频链接、标题和作者', () => {
  const xhs = extractVideoShare('52 【直接封神❗️一人公司必备的超强AI员工❗️ - 师兄Rocky | 小红书 - 你的生活兴趣社区】 😆 ikFjF4LVbVAOA7P 😆 https://www.xiaohongshu.com/discovery/item/6b06a36c000000002a01e559?source=webshare&xhsshare=pc_web&xsec_token=ABZZ87zsonIQZi_3ba9iFE2xUQujTMBege0dn18EjpgUU=&xsec_source=pc_share')
  assert.equal(xhs.url, 'https://www.xiaohongshu.com/discovery/item/6b06a36c000000002a01e559?source=webshare&xhsshare=pc_web&xsec_token=ABZZ87zsonIQZi_3ba9iFE2xUQujTMBege0dn18EjpgUU=&xsec_source=pc_share')
  assert.equal(xhs.title, '直接封神❗️一人公司必备的超强AI员工❗️')
  assert.equal(xhs.sourceAuthor, '师兄Rocky')

  const douyin = extractVideoShare('9.48 复制打开抖音，看看【AI工作流实战】 https://v.douyin.com/iRNBho6/')
  assert.equal(douyin.url, 'https://v.douyin.com/iRNBho6/')
  assert.equal(douyin.title, 'AI工作流实战')
})

test('选题周表按周四至下周三划分（北京时间）', () => {
  // 2026-12-08（周二）与 2026-12-09（周三）同属 2026-12-03（周四）至 2026-12-09（周三）
  assert.equal(topicWeekStart('2026-12-08'), '2026-12-03')
  assert.equal(topicWeekStart('2026-12-09'), '2026-12-03')
  assert.equal(topicWeekEnd('2026-12-03'), '2026-12-09')
  // 2026-12-10（周四）开启新的一周：2026-12-10 至 2026-12-16
  assert.equal(topicWeekStart('2026-12-10'), '2026-12-10')
  assert.equal(topicWeekEnd('2026-12-10'), '2026-12-16')
})

test('选题通过共享接口持久保存，重复链接追加推荐', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-topics-'))
  process.env.WORKBENCH_DATA = directory
  const { api } = await import('../server.mjs')
  const server = createServer(api)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  })
  const endpoint = 'http://127.0.0.1:' + server.address().port + '/api/workbench'
  async function account(username, name) {
    const response = await fetch(endpoint, { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({action:'account.register',input:{email:username+'@example.com',name,password:'topic-password-2026'}}) })
    assert.equal(response.status,200)
    return response.headers.get('set-cookie').split(';')[0]
  }
  const cookie = await account('huangbai', '黄白')
  const otherCookie = await account('member', '团队成员')
  async function getTopics() { return fetch(endpoint + '?topics=1', {headers:{cookie}}).then(response=>response.json()) }
  async function post(input, session = cookie) {
    const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', cookie:session }, body: JSON.stringify({ action: 'topics.add', input }) })
    return { status: response.status, data: await response.json() }
  }
  const input = { url: 'https://example.com/video?id=12&utm_source=share#start', category: '参考', author: '黄白', recommendation: '开头用结果引入，值得参考。' }

  await t.test('收集后可从另一次请求及磁盘读取', async () => {
    const result = await post(input)
    assert.equal(result.status, 200)
    assert.equal(result.data.items.length, 1)
    assert.equal(result.data.items[0].url, 'https://example.com/video?id=12')
    const data = await getTopics()
    assert.equal(data.items[0].recommendations[0].text, input.recommendation)
    const saved = JSON.parse(await readFile(join(directory, 'topics.json'), 'utf8'))
    assert.deepEqual(saved, { revision: data.revision, items: data.items })
  })
  await t.test('同一链接保留多人的推荐理由', async () => {
    const result = await post({ ...input, author: '冒用署名', url: 'https://example.com/video?id=12', recommendation: '可以参考它的剪辑节奏。' }, otherCookie)
    assert.equal(result.data.duplicate, true)
    assert.equal(result.data.items.length, 1)
    assert.deepEqual(result.data.items[0].recommendations.map(item => item.author), ['黄白', '团队成员'])
  })
  await t.test('两人同时提交不会覆盖另一条推荐', async () => {
    const results = await Promise.all([post(input), post(input, otherCookie)])
    assert.ok(results.every(result => result.status === 200))
    const data = await getTopics()
    assert.equal(data.items[0].recommendations.length, 4)
    assert.equal(data.revision, 4)
  })
  await t.test('拒绝无效链接和空推荐，署名来自登录账号', async () => {
    for (const invalid of [{ url: 'javascript:alert(1)' }, { url: 'https://name:password@example.com' }, { recommendation: ' ' }, { category: '其他' }]) {
      assert.equal((await post({ ...input, ...invalid })).status, 400)
    }
    const data = await getTopics()
    assert.equal(data.revision, 4)
  })
  await t.test('支持切换参考视频/选题、星标收藏、团队评论与删除恢复', async () => {
    const before = await getTopics()
    const id = before.items[0].id
    const postAction = async (action, payload, session = cookie) => {
      const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', cookie: session }, body: JSON.stringify({ action, input: payload }) })
      return { status: response.status, data: await response.json() }
    }
    const updated = await postAction('topics.update', { id, category: '选题', title: '开场钩子拆解' })
    assert.equal(updated.status, 200)
    assert.equal(updated.data.items[0].category, '选题')
    assert.equal(updated.data.items[0].title, '开场钩子拆解')

    const fav = await postAction('topics.favorite', { id, memberName: '黄白' })
    assert.equal(fav.status, 200)
    assert.deepEqual(fav.data.items[0].favorites, ['黄白'])

    const comment = await postAction('topics.comment', { id, text: '这期可以下周拍' }, otherCookie)
    assert.equal(comment.status, 200)
    assert.equal(comment.data.items[0].comments[0].author, '团队成员')

    const forbidden = await postAction('topics.delete', { id }, otherCookie)
    assert.equal(forbidden.status, 403)

    const deleted = await postAction('topics.delete', { id }, cookie)
    assert.equal(deleted.status, 200)
    assert.ok(deleted.data.items[0].deletedAt)

    const restored = await postAction('topics.delete', { id, restore: true }, cookie)
    assert.equal(restored.status, 200)
    assert.equal(restored.data.items[0].deletedAt, undefined)
  })
})
