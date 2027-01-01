import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nodeTime, release, shiftClock, shiftStageSlots } from '../src/model.js'
import { isTimelineNode } from '../src/studio-model.js'

test('跨半天保留分钟，跨日进退可还原，旧排期不补时间', () => {
  const stage = { kind: '脚本审核', end: '2027-01-31', endPeriod: 'pm', endTime: '23:59' }
  const moved = shiftStageSlots(stage, 1)
  assert.equal(nodeTime(moved), '2027-02-01 11:59')
  assert.deepEqual(shiftStageSlots(moved, -1), stage)
  assert.equal(nodeTime(shiftStageSlots(stage, 2)), '2027-02-01 23:59')
  assert.equal(shiftClock('00:05', 'pm'), '12:05')
  assert.equal(shiftClock('12:00', 'am'), '00:00')
  assert.equal(nodeTime({ kind: '脚本审核', end: stage.end }), '2027-01-31 下午')
})

test('项目和节点排期保存并回读', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-minute-'))
  const email = 'minute@vf.test'
  const password = 'timeline-pass-2027'
  const env = {
    WORKBENCH_DATA: directory, VERCEL: '0', FEISHU_APP_ID: '', FEISHU_APP_SECRET: '',
    WORKBENCH_TEAM_ACCOUNTS: JSON.stringify([[email, '排期测试员', password, 'admin']]),
  }
  const previous = { ...process.env }
  Object.assign(process.env, env)
  let server
  t.after(async () => {
    if (server?.listening) await new Promise(resolve => server.close(resolve))
    for (const key of Object.keys(env)) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
    await rm(directory, { recursive: true, force: true })
  })
  const { api } = await import('../server.mjs')
  server = createServer(api)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const endpoint = `http://127.0.0.1:${server.address().port}/api/workbench`
  let cookie = ''
  let revision
  async function request(action, input, id, expected = 200) {
    const res = await fetch(endpoint, {
      headers: { cookie, 'Content-Type': 'application/json' },
      ...(action && { method: 'POST', body: JSON.stringify({ action, input, id, revision }) }),
    })
    const data = await res.json()
    assert.equal(res.status, expected, `${action || '读取项目'} ${data.error || res.status}`)
    cookie = res.headers.get('set-cookie')?.split(';')[0] || cookie
    revision = data.revision ?? revision
    return data
  }
  await request('account.signIn', { email, password })
  await request()
  const created = await request('project.save', {
    name: '排期精确到分钟', category: '设计类', month: '2027-01', status: '进行中',
    start: '2027-01-03', end: '2027-01-15', endTime: '09:18', ownerIds: [], platforms: [],
  })
  const id = created.projects.at(-1).id
  const project = ws => ws.projects.find(p => p.id === id)
  const stage = (ws, kind) => ws.stages.find(s => s.projectId === id && s.kind === kind)

  await t.test('发布只读写项目时间，旧版改状态不丢分钟，旧版本不能覆盖', async () => {
    const initial = project(created)
    const publish = stage(created, release)
    assert.equal(initial.endPeriod, 'am')
    assert.equal(nodeTime(publish, initial), '2027-01-15 09:18')
    const input = { ...publish, end: initial.end, endPeriod: 'am', baseProjectUpdatedAt: initial.updatedAt }
    await request('stage.save', { ...input, endTime: '12:00' }, publish.id)
    const saved = await request()
    assert.equal(project(saved).endPeriod, 'pm')
    assert.equal(project(saved).endTime, '12:00')
    assert.ok(!stage(saved, release).endTime)
    await request('stage.save', { ...input, endTime: '15:00' }, publish.id, 409)
    await request('stage.save', { ...stage(saved, release), end: initial.end, endPeriod: 'pm', status: '进行中' }, publish.id)
    const refreshed = await request()
    assert.equal(project(refreshed).endTime, '12:00')
    await request('stage.save', { ...stage(refreshed, release), end: initial.end, endTime: '' }, publish.id)
    assert.equal(project(await request()).endTime, '')
  })

  await t.test('自动排期不标记为手选，手选复用原记录，隐藏和恢复不重置状态', async () => {
    const original = stage(created, '口播粗剪')
    await request('stage.save', { ...original, status: '进行中', link: 'https://vf.test/video' }, original.id)
    const update = async patch => {
      const current = stage(await request(), original.kind)
      await request('stage.save', { ...current, milestone: true, baseUpdatedAt: current.updatedAt, ...patch }, current.id)
      const saved = await request()
      const result = stage(saved, original.kind)
      assert.equal(result.id, original.id)
      assert.equal(result.status, '进行中')
      assert.equal(result.link, 'https://vf.test/video')
      return result
    }
    const auto = await update({ end: '2027-01-05', endPeriod: 'pm' })
    assert.equal(isTimelineNode(auto), false)
    const selected = await update({ timelineVisible: true, status: '未开始', endTime: '08:34' })
    assert.equal(isTimelineNode(selected), true)
    assert.equal(selected.endPeriod, 'am')
    assert.equal((await update({ endTime: undefined })).endTime, '08:34')
    const hidden = await update({ timelineVisible: false })
    assert.equal(isTimelineNode(hidden), false)
    assert.equal(hidden.endTime, '08:34')
    assert.equal(isTimelineNode(await update({ timelineVisible: true })), true)
  })

  await t.test('旧自定义节点按原编号恢复显示，清空时间回到半天', async () => {
    const kind = '游戏链接'
    const legacy = await request('stage.save', { projectId: id, kind, name: '发给客户', end: '2027-01-09', status: '已完成' })
    const record = stage(legacy, kind)
    assert.equal(isTimelineNode(record), false)
    await request('stage.save', { ...record, timelineVisible: true, milestone: true, endTime: '00:15' }, record.id)
    const restored = stage(await request(), kind)
    assert.equal(nodeTime(restored), '2027-01-09 00:15')
    await request('stage.save', { ...restored, timelineVisible: undefined, endTime: '' }, record.id)
    const matches = (await request()).stages.filter(s => s.projectId === id && s.kind === kind)
    assert.equal(matches.length, 1)
    assert.equal(matches[0].id, record.id)
    assert.equal(matches[0].name, record.name)
    assert.equal(matches[0].status, record.status)
    assert.equal(isTimelineNode(matches[0]), true)
    assert.equal(nodeTime(matches[0]), '2027-01-09 上午')
  })

  await t.test('整个项目平移半天，项目与阶段同步，清空日期后不残留时间', async () => {
    const p = project(await request())
    await request('project.save', { ...p, endTime: '19:21' }, id)
    const next = project(await request())
    await request('project.save', { ...next, endPeriod: 'am', endTime: '07:21', shiftStagesDelta: -1 }, id)
    const moved = await request()
    assert.equal(nodeTime(stage(moved, release), project(moved)), '2027-01-15 07:21')
    const rough = stage(moved, '口播粗剪')
    assert.equal(nodeTime(rough), '2027-01-04 20:34')
    await request('stage.save', { ...rough, end: '' }, rough.id)
    await request('project.save', { ...project(moved), end: '' }, id)
    const cleared = await request()
    assert.equal(stage(cleared, '口播粗剪').endTime, '')
    assert.equal(project(cleared).endTime, '')
  })

  await t.test('非法时间不能写入，校准时段后检查起止顺序', async () => {
    const script = stage(created, '脚本审核')
    const end = '2027-01-09'
    for (const endTime of ['24:00', '11:60', '9:00', '08:45:10']) {
      await request('stage.save', { ...script, end, endTime }, script.id, 400)
    }
    await request('stage.save', { ...script, start: end, startPeriod: 'pm', end, endTime: '11:59' }, script.id, 400)
    assert.equal(stage(await request(), script.kind).end, '')
  })
})
