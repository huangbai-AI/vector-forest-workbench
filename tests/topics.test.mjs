import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extractVideoShare, topicWeekEnd, topicWeekLabel, topicWeekStart } from '../src/topic-week.js'

test('支持从带文字的各平台分享口令中提取视频链接、标题和作者，不误吞汉字或假标题', () => {
  const xhs = extractVideoShare('52 【直接封神❗️一人公司必备的超强AI员工❗️ - 师兄Rocky | 小红书 - 你的生活兴趣社区】 😆 ikFjF4LVbVAOA7P 😆 https://www.xiaohongshu.com/discovery/item/6b06a36c000000002a01e559?source=webshare&xhsshare=pc_web&xsec_token=ABZZ87zsonIQZi_3ba9iFE2xUQujTMBege0dn18EjpgUU=&xsec_source=pc_share')
  assert.equal(xhs.url, 'https://www.xiaohongshu.com/discovery/item/6b06a36c000000002a01e559?source=webshare&xhsshare=pc_web&xsec_token=ABZZ87zsonIQZi_3ba9iFE2xUQujTMBege0dn18EjpgUU=&xsec_source=pc_share')
  assert.equal(xhs.title, '直接封神❗️一人公司必备的超强AI员工❗️')
  assert.equal(xhs.sourceAuthor, '师兄Rocky')

  // 小红书手机端分享口令不把【小红书】误当成标题，且剥离紧贴短链的中文
  const xhsMobile = extractVideoShare('49 设计师阿泽发布了一篇小红书笔记，快来看吧！ 😆 AbCdEf 😆 http://xhslink.com/a/xyz123复制本条信息，打开【小红书】App查看精彩内容！')
  assert.equal(xhsMobile.url, 'http://xhslink.com/a/xyz123')
  assert.equal(xhsMobile.title, '')

  // 抖音带“看看【某某的作品】真标题”口令准确分离作者与真标题
  const douyinWork = extractVideoShare('9.48 复制打开抖音，看看【小王的作品】用三步做出电影级转场 https://v.douyin.com/iRNBho6/复制此链接')
  assert.equal(douyinWork.url, 'https://v.douyin.com/iRNBho6/')
  assert.equal(douyinWork.sourceAuthor, '小王')
  assert.equal(douyinWork.title, '用三步做出电影级转场')

  const douyin = extractVideoShare('9.48 复制打开抖音，看看【AI工作流实战】 https://v.douyin.com/iRNBho6/')
  assert.equal(douyin.url, 'https://v.douyin.com/iRNBho6/')
  assert.equal(douyin.title, 'AI工作流实战')
})

test('选题周表按周四至下周三划分（北京时间）并清晰展示跨年年份', () => {
  assert.equal(topicWeekStart('2026-12-08'), '2026-12-03')
  assert.equal(topicWeekStart('2026-12-09'), '2026-12-03')
  assert.equal(topicWeekEnd('2026-12-03'), '2026-12-09')
  assert.equal(topicWeekStart('2026-12-10'), '2026-12-10')
  assert.equal(topicWeekEnd('2026-12-10'), '2026-12-16')
  assert.equal(topicWeekLabel('2026-12-03'), '2026 · 12-03 – 12-09')
  assert.equal(topicWeekLabel('2026-12-31'), '2026/12-31 – 2027/01-06')
})

test('选题双库规则、手动转选题必填描述、平级协作与一条选题关联多个立项项目', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-topics-'))
  process.env.WORKBENCH_DATA = directory
  const { api } = await import('../server.mjs')
  const { kvReadRaw } = await import('../db.mjs')
  const server = createServer(api)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  })
  const endpoint = 'http://127.0.0.1:' + server.address().port + '/api/workbench'
  async function account(username, name) {
    const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'account.register', input: { email: username + '@example.com', name, password: 'topic-password-2026' } }) })
    assert.equal(response.status, 200)
    return response.headers.get('set-cookie').split(';')[0]
  }
  const cookie = await account('huangbai', '黄白')
  const otherCookie = await account('member', '团队成员')
  async function getTopics() { return fetch(endpoint + '?topics=1', { headers: { cookie } }).then(response => response.json()) }
  async function postAction(action, payload, session = cookie) {
    const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', cookie: session }, body: JSON.stringify({ action, input: payload }) })
    return { status: response.status, data: await response.json() }
  }
  const post = (input, session = cookie) => postAction('topics.add', input, session)
  const input = { url: 'https://example.com/video?id=12&utm_source=share#start', category: '参考', author: '黄白', recommendation: '开头用结果引入，值得参考。' }

  await t.test('收集后可从另一次请求及磁盘读取', async () => {
    const result = await post(input)
    assert.equal(result.status, 200)
    assert.equal(result.data.items.length, 1)
    assert.equal(result.data.items[0].url, 'https://example.com/video?id=12')
    const data = await getTopics()
    assert.equal(data.items[0].recommendations[0].text, input.recommendation)
    const saved = JSON.parse(kvReadRaw('topics.json', directory).payload)
    assert.equal(saved.items[0].recommendations[0].username, 'huangbai@example.com')
    const shared = await fetch(endpoint + '?topics=1', { headers: { cookie: otherCookie } }).then(r => r.json())
    assert.equal(shared.items[0].recommendations[0].username, undefined)
    delete saved.items[0].recommendations[0].username
    assert.deepEqual(saved, { revision: data.revision, items: data.items })
  })

  await t.test('同一链接保留多人的推荐理由，且严禁把参考视频自动升级为选题', async () => {
    const result = await post({ ...input, category: '选题', description: '试图自动升级', author: '冒用署名', url: 'https://example.com/video?id=12', recommendation: '可以参考它的剪辑节奏。' }, otherCookie)
    assert.equal(result.data.duplicate, true)
    assert.equal(result.data.keptReferenceCategory, true)
    assert.equal(result.data.items.length, 1)
    assert.equal(result.data.items[0].category, '参考')
    assert.deepEqual(result.data.items[0].recommendations.map(item => item.author), ['黄白', '团队成员'])
  })

  await t.test('两人同时提交不会覆盖另一条推荐', async () => {
    const results = await Promise.all([post(input), post(input, otherCookie)])
    assert.ok(results.every(result => result.status === 200))
    const data = await getTopics()
    assert.equal(data.items[0].recommendations.length, 4)
    assert.equal(data.revision, 4)
  })

  await t.test('拒绝无效链接、内网地址、空推荐及无选题描述的新建选题', async () => {
    for (const invalid of [
      { url: 'javascript:alert(1)' },
      { url: 'https://name:password@example.com' },
      { url: 'http://127.0.0.1:8080/internal' },
      { url: 'http://localhost/private' },
      { url: 'http://169.254.169.254/latest/meta-data' },
      { recommendation: ' ' },
      { category: '其他' },
      { url: '', title: '无描述选题', category: '选题', description: '   ' },
    ]) {
      assert.equal((await post({ ...input, ...invalid })).status, 400)
    }
    const data = await getTopics()
    assert.equal(data.revision, 4)
  })

  await t.test('参考和选题都要独立填写理由，重复推荐也不能只粘贴分享口令', async () => {
    const url = '【一盏灯拍人像】 https://example.com/video?id=12'
    for (const category of ['参考', '选题']) {
      for (const recommendation of [undefined, '\u200b', '   ', '。', 'https://example.com/video?id=12', url, '一盏灯拍人像']) {
        assert.equal((await post({ url, category, recommendation })).status, 400)
      }
    }
    assert.equal((await getTopics()).revision, 4)
  })

  await t.test('手动转为选题必须填写选题描述，团队全员平级可收藏、评论、删除与恢复', async () => {
    const before = await getTopics()
    const id = before.items[0].id

    // 未填选题描述时拒绝从参考视频转为正式选题
    const missingDesc = await postAction('topics.update', { id, category: '选题', title: '开场钩子拆解' })
    assert.equal(missingDesc.status, 400)

    const updated = await postAction('topics.update', {
      id,
      category: '选题',
      title: '开场钩子拆解',
      description: '用三条真实爆款视频的前三秒做同屏对比，拆解结果前置的拍法。',
    })
    assert.equal(updated.status, 200)
    assert.equal(updated.data.items[0].category, '选题')
    assert.equal(updated.data.items[0].title, '开场钩子拆解')
    assert.match(updated.data.items[0].description, /前三秒做同屏对比/)

    const fav = await postAction('topics.favorite', { id })
    assert.equal(fav.status, 200)
    assert.deepEqual(fav.data.items[0].favorites, ['黄白'])

    const comment = await postAction('topics.comment', { id, text: '这期可以下周拍' }, otherCookie)
    assert.equal(comment.status, 200)
    assert.equal(comment.data.items[0].comments[0].author, '团队成员')

    // G1：团队全员平级，任何登录成员都可以删除并从回收站恢复
    const deleted = await postAction('topics.delete', { id }, otherCookie)
    assert.equal(deleted.status, 200)
    assert.ok(deleted.data.items[0].deletedAt)

    const restored = await postAction('topics.delete', { id, restore: true }, otherCookie)
    assert.equal(restored.status, 200)
    assert.equal(restored.data.items[0].deletedAt, undefined)
  })

  await t.test('D6：同一条选题可以正式立项与关联多个项目，负责人留空即为待分配并同步选题稿', async () => {
    const { items: [topic] } = await getTopics()
    const firstProj = await postAction('topic.promote', {
      topicId: topic.id,
      promoteKey: 'pk-1',
      name: '开场钩子拆解（上期）',
      month: '2026-12',
      categories: ['AIGC 类'],
      platforms: ['抖音', '小红书'],
      ownerIds: [],
      meetingNote: '拆成上下两期连发',
    })
    assert.equal(firstProj.status, 200)
    assert.equal(firstProj.data.created, true)
    assert.deepEqual(firstProj.data.project.ownerIds, [])
    assert.equal(firstProj.data.project.ownerId, '')
    assert.deepEqual(firstProj.data.project.platforms, ['抖音', '小红书'])

    // 同一个 promoteKey 重复双击不会误建重复项目
    const retrySameClick = await postAction('topic.promote', {
      topicId: topic.id,
      promoteKey: 'pk-1',
      allowMultiple: true,
      name: '双击误触',
    })
    assert.equal(retrySameClick.status, 200)
    assert.equal(retrySameClick.data.created, false)
    assert.equal(retrySameClick.data.projectId, firstProj.data.projectId)

    // 明确新增第二期立项项目（allowMultiple: true）
    const secondProj = await postAction('topic.promote', {
      topicId: topic.id,
      promoteKey: 'pk-2',
      allowMultiple: true,
      name: '开场钩子拆解（下期）',
      month: '2027-01',
      categories: ['设计类'],
      platforms: ['B 站'],
      ownerIds: [],
      meetingNote: '',
    })
    assert.equal(secondProj.status, 200)
    assert.equal(secondProj.data.created, true)
    assert.notEqual(secondProj.data.projectId, firstProj.data.projectId)
    assert.deepEqual(secondProj.data.topics.topic.promotedProjectIds, [firstProj.data.projectId, secondProj.data.projectId])
    // 清空会议备注可真正清空，不会死灰复燃
    assert.equal(secondProj.data.topics.topic.meetingNote, '')

    // 再关联一个已有独立项目时，同步将选题描述写入该项目的选题步骤并标记选题阶段完成
    const standalone = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({
        action: 'project.save',
        revision: secondProj.data.workspace.revision,
        input: { name: '年度合集特辑', month: '2027-01', category: 'AIGC 类', status: '未排期', platforms: ['全平台'], ownerIds: [] },
      }),
    }).then(r => r.json())
    const thirdId = standalone.projects.find(p => p.name === '年度合集特辑').id

    const linkedExisting = await postAction('topic.promote', {
      topicId: topic.id,
      existingProjectId: thirdId,
    })
    assert.equal(linkedExisting.status, 200)
    assert.equal(linkedExisting.data.created, false)
    assert.match(linkedExisting.data.project.workflow.steps.topic.text, /前三秒做同屏对比/)
    const thirdTopicStage = linkedExisting.data.workspace.stages.find(s => s.projectId === thirdId && s.kind === '选题')
    assert.equal(thirdTopicStage.status, '已完成')
    assert.equal(linkedExisting.data.topics.topic.promotedProjectIds.length, 3)
  })
})
