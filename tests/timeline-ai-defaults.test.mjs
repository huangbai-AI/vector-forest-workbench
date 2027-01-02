import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agentProjectStages, agentScheduleRule } from '../src/agent-schedule.js'
import { timelineKinds, workflowGroups } from '../src/studio-model.js'

const note = '选题 1.1，大纲审核 1.2上午，脚本审核 1.3，口播粗剪 1.4，剪辑 1.4，视频初稿 1.5，视频修改 1.6，发布／发稿 1.7下午'
const kinds = entries => entries.map(entry => entry.kind)

test('助手建项、同步合作和重新读取排期共用四个默认节点', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vf-ai-schedule-'))
  const email = 'schedule@vf.test', password = 'test-password-2027'
  Object.assign(process.env, {
    WORKBENCH_DATA: dir, VERCEL: '0',
    WORKBENCH_TEAM_ACCOUNTS: JSON.stringify([[email, '排期测试', password, 'admin']]),
  })
  const { api } = await import('../server.mjs')
  const server = createServer(api)
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const endpoint = 'http://127.0.0.1:' + server.address().port + '/api/workbench'
  let cookie = '', revision
  async function request(action, input, id) {
    const response = await fetch(endpoint, {
      headers: { cookie, 'Content-Type': 'application/json' },
      ...(action && { method: 'POST', body: JSON.stringify({ action, input, id, revision }) }),
    })
    const result = await response.json()
    assert.equal(response.status, 200, action + ' ' + result.error)
    cookie = response.headers.get('set-cookie')?.split(';')[0] || cookie
    revision = result.revision ?? revision
    return result
  }
  await request('account.signIn', { email, password })
  const tool = async (name, args = {}) => (await request('agent.tool', { name, args })).result
  const { created } = await tool('create_project', { name: '同步合作测试', month: '2027-01', note })
  const projectId = created.id
  const listed = async () => (await tool('list_projects')).projects[0].stages
  const preview = () => request('cooperation.preview', { projectId })
  const apply = (row, confirmScheduleImpact = false) => request('cooperation.apply', { projectId, version: row.version, changes: row.changes, confirmScheduleImpact })
  const stage = (ws, kind) => ws.stages.find(s => s.kind === kind)
  const save = (ws, kind, fields) => request('stage.save', { ...stage(ws, kind), ...fields }, stage(ws, kind).id)

  assert.match(agentScheduleRule, /大纲、脚本、初稿、发布/)
  assert.deepEqual(kinds(await listed()), timelineKinds)
  const row = await preview()
  const changes = row.changes.filter(item => !['status', 'start'].includes(item.kind))
  assert.deepEqual(kinds(changes), timelineKinds)
  assert.deepEqual(changes.map(item => item.date), ['2027-01-02', '2027-01-03', '2027-01-05', '2027-01-07'])
  await apply(row)
  let ws = await request()
  assert.equal(ws.projects[0].end, '2027-01-07')
  assert.equal(stage(ws, '大纲审核').endPeriod, 'am')
  assert.equal(stage(ws, '口播粗剪').end, '')
  assert.equal(stage(ws, '视频修改').end, '')
  assert.equal(workflowGroups.flatMap(group => group.items).length, 11)

  // 审片仍保留全阶段，旧项目已有的日期不会自动把其他阶段变成排期点。
  ws = await save(ws, '视频修改', { end: '2027-01-06' })
  assert.deepEqual(kinds(await listed()), timelineKinds)
  assert.deepEqual(agentProjectStages(ws.stages, ws.projects[0], { page: 'review' }), ws.stages)
  ws = await save(ws, '口播粗剪', { timelineVisible: true, end: '2027-01-03', endTime: '09:15' })
  ws = await save(ws, '脚本审核', { timelineVisible: false, end: '2027-01-04' })
  ws = await save(ws, '大纲审核', { endTime: '20:45' })
  ws = await save(ws, '发布／发稿', { end: '2027-01-07', endTime: '09:30' })
  const next = await preview()
  assert.deepEqual(kinds(next.changes), ['大纲审核', '发布／发稿'])
  await apply(next, true)
  const saved = await request()
  assert.deepEqual(stage(saved, '口播粗剪'), stage(ws, '口播粗剪'))
  assert.deepEqual(stage(saved, '脚本审核'), stage(ws, '脚本审核'))
  assert.equal(stage(saved, '大纲审核').endTime, '08:45')
  assert.equal(saved.projects[0].endTime, '21:30')
  const visible = await listed()
  assert.deepEqual(kinds(visible), ['大纲审核', '视频初稿', '发布／发稿', '口播粗剪'])
  assert.equal(visible[2].endTime, '21:30')
  assert.deepEqual((await preview()).changes, [])
  await tool('update_stage', { stageId: visible[3].id, end: '2027-01-04' })
  const edited = (await listed()).find(stage => stage.id === visible[3].id)
  assert.equal(edited.endTime, '09:15')
  assert.equal(edited.end, '2027-01-04')

  const stageId = visible[2].id
  const { proposal } = await request('agent.tool', {
    name:'update_stage', proposeOnly:true, args:{ stageId, endTime:'09:18' },
  })
  assert.match(proposal.afterLabel, /09:18/)
  assert.equal((await request()).projects[0].endTime, '21:30')
  await tool('update_stage', proposal.args)
  const earlier = (await request()).projects[0]
  assert.equal(earlier.end, '2027-01-07')
  assert.equal(earlier.endTime, '09:18')
  assert.equal(earlier.endPeriod, 'am')
  await tool('update_stage', { stageId, end:'2027-01-06' })
  await tool('update_stage', { stageId, status:'进行中' })
  const moved = (await request()).projects[0]
  assert.equal(moved.end, '2027-01-06')
  assert.equal(moved.endTime, '09:18')
  assert.equal(moved.start, saved.projects[0].start)
})
