import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { milestoneStatus, shiftStageSlots, timelineProjects, filterCollabProjects } from '../src/model.js'
import { timelineKinds, timelineLabel, milestoneKinds, workflowStatus } from '../src/studio-model.js'

test('排期与项目协作双向同步', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-timeline-'))
  const email = 'timeline@vf.test'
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
  async function request(action, input, id) {
    const res = await fetch(endpoint, {
      headers: { cookie, 'Content-Type': 'application/json' },
      ...(action && { method: 'POST', body: JSON.stringify({ action, input, id, revision }) }),
    })
    const data = await res.json()
    assert.equal(res.status, 200, `${action || '读取项目'} ${data.error || res.status}`)
    cookie = res.headers.get('set-cookie')?.split(';')[0] || cookie
    revision = data.revision
    return data
  }
  const { user } = await request('account.signIn', { email, password })
  await request()
  const created = await request('project.save', {
    name: '镜头测试', category: '设计类', month: '2027-01', status: '进行中',
    start: '2027-01-03', end: '2027-01-15', ownerIds: [], platforms: ['B 站'],
  })
  const projectId = created.projects.at(-1).id
  const project = ws => ws.projects.find(p => p.id === projectId)
  function stage(ws, kind) {
    const matches = ws.stages.filter(s => s.projectId === projectId && s.kind === kind)
    assert.equal(matches.length, 1, `${kind}应只有一个阶段`)
    return matches[0]
  }
  const step = input => request('workflow.step', input, projectId)
  const original = stage(created, '大纲审核')
  await request('stage.save', {
    ...original, name: '开场大纲', link: 'https://vf.test/notes', reviewUrl: 'https://vf.test/review',
    baseUpdatedAt: original.updatedAt,
  }, original.id)
  await step({ key: 'demo', text: '已试录屏幕', confirm: true })
  await step({ key: 'outline', ownerId: user.id, text: '先看成片，再演示录屏', link: 'https://vf.test/outline', confirm: true })

  await t.test('已确认的大纲按原阶段排完成点，再拖动半天保留交付和执行人', async () => {
    let ws = await request()
    const outline = project(ws).workflow.steps.outline
    assert.equal(outline.status, 'done')
    assert.equal(outline.ownerId, user.id)
    assert.equal(outline.link, 'https://vf.test/outline')
    for (const period of ['am', 'pm']) {
      const current = stage(ws, '大纲审核')
      const point = period === 'am'
        ? { ...current, end: '2027-01-05', endPeriod: 'am', milestone: true }
        : { ...shiftStageSlots(current, 1), milestone: true }
      await request('stage.save', { ...point, baseUpdatedAt: current.updatedAt, checkScheduleImpact: true }, original.id)
      ws = await request()
      const saved = stage(ws, '大纲审核')
      assert.equal(saved.id, original.id)
      assert.equal(saved.name, '开场大纲')
      assert.equal(saved.link, 'https://vf.test/notes')
      assert.equal(saved.reviewUrl, 'https://vf.test/review')
      assert.equal(saved.start, '')
      assert.equal(saved.end, '2027-01-05')
      assert.equal(saved.endPeriod, period)
      assert.equal(saved.status, '已完成')
      assert.equal(saved.ownerId, user.id)
      assert.deepEqual(project(ws).workflow.steps.outline, outline)
    }
  })

  await t.test('项目完结再重开，保留脚本工作稿与粗剪在审状态', async () => {
    const draft = await step({ key: 'script', text: '录屏演示工作稿', fromWriting: true })
    const script = project(draft).workflow.steps.script
    assert.equal(script.status, 'draft')
    // 只预置本地视频元数据，自审、提审与项目修改均走实际接口。
    const { readJson, writeJson } = await import('../storage.mjs')
    const { data } = await readJson('workbench.json')
    const rough = stage(data, '口播粗剪')
    const videoId = randomUUID()
    rough.videos = [{ id: videoId, name: '口播.mp4', extension: 'mp4', size: 1024, createdAt: new Date().toISOString(), uploadedBy: user }]
    data.revision++
    await writeJson('workbench.json', data)
    const target = { stageId: rough.id, videoId }
    for (const round of [1, 2]) await request('review.self', { ...target, round, note: '已核对字幕' })
    let ws = await request('review.submit', target)
    for (const status of ['已完成', '进行中']) {
      const current = project(ws)
      await request('project.save', { ...current, status, baseUpdatedAt: current.updatedAt }, projectId)
      ws = await request()
      assert.equal(project(ws).status, status)
      const publish = stage(ws, '发布／发稿')
      assert.equal(milestoneStatus(project(ws), ws.stages, publish), status === '已完成' ? '项目已完成' : '未开始')
      assert.equal(publish.status, '未开始')
      assert.equal(milestoneStatus(project(ws), ws.stages, stage(ws, '大纲审核')), '已完成')
      assert.deepEqual(project(ws).workflow.steps.script, script)
      const video = stage(ws, '口播粗剪').videos.at(-1)
      assert.equal(video.id, videoId)
      assert.equal(video.review.status, 'submitted')
      assert.equal(workflowStatus(project(ws), ws.stages, 'aroll'), 'review')
    }
  })

  await t.test('先确认素材与录制，再排完成点继承已完成，改稿后同步为进行中', async () => {
    const kind = '素材与录制'
    const done = await step({ key: 'materials', text: '录屏和补拍已齐', ownerId: user.id, confirm: true })
    const materials = project(done).workflow.steps.materials
    assert.equal(materials.status, 'done')
    await request('stage.save', {
      projectId, kind, status: '未开始', ownerId: user.id, end: '2027-01-08', endPeriod: 'pm',
      milestone: true, checkScheduleImpact: true,
    })
    const scheduled = await request()
    const saved = stage(scheduled, kind)
    assert.equal(saved.status, '已完成')
    assert.deepEqual(project(scheduled).workflow.steps.materials, materials)
    await step({ key: 'materials', text: '还需补录结尾', baseUpdatedAt: materials.updatedAt })
    const edited = await request()
    const current = stage(edited, kind)
    assert.equal(current.id, saved.id)
    assert.equal(current.status, '进行中')
    assert.equal(current.end, '2027-01-08')
    assert.equal(current.endPeriod, 'pm')
    assert.equal(workflowStatus(project(edited), edited.stages, 'materials'), 'draft')
  })
})

test('视频已上传、提审、退回和通过时排期与协作同步，初稿和修改各自保留审核记录', () => {
  const project = { status: '进行中' }
  const video = { id: 'v2', createdAt: '2027-01-02' }
  const draft = { kind: '视频初稿', status: '已完成', videos: [{ id: 'v1', createdAt: '2027-01-01', review: { status: 'approved' } }] }
  const revision = { kind: '视频修改', status: '未开始', videos: [video] }
  const stages = [draft, revision]
  for (const [status, expected] of [[null, '进行中'], ['submitted', '待审核'], ['changes_requested', '待修改'], ['approved', '已完成']]) {
    if (status) video.review = { status }
    assert.equal(milestoneStatus(project, stages, draft), '已完成')
    assert.equal(milestoneStatus(project, stages, revision), expected)
  }
})

test('甘特图默认四个常用节点，不删其他协作阶段', () => {
  assert.deepEqual(timelineKinds, ['大纲审核', '脚本审核', '视频初稿', '发布／发稿'])
  assert.deepEqual(timelineKinds.map(timelineLabel), ['大纲', '脚本', '初稿', '发布'])
  assert.ok([...timelineKinds, '口播粗剪', '视频修改'].every(kind => milestoneKinds.includes(kind)))
})

test('甘特图跨年保留已完成项目与其他筛选，总览仍可单月查看', () => {
  const projects = [
    { name: '十二月', month: '2026-12', end: '2026-12-28', status: '已完成', ownerId: 'a' },
    { name: '一月', month: '2027-01', end: '2027-01-09', status: '进行中', ownerId: 'a' },
    { name: '二月', month: '2027-02', end: '2027-02-01', status: '已排期', ownerId: 'b' },
  ]
  assert.deepEqual(timelineProjects(projects, { owner: 'a' }).map(p => p.name), ['一月', '十二月'])
  assert.deepEqual(timelineProjects(projects, { query: '二月', status: '已排期' }), [projects[2]])
  assert.deepEqual(filterCollabProjects(projects, { month: '2027-01' }), [projects[1]])
})
