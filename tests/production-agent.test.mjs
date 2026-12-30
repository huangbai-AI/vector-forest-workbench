import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = await mkdtemp(join(tmpdir(), 'vf-production-agent-'))
Object.assign(process.env, { WORKBENCH_DATA: dir, WORKBENCH_ORIGIN: '', VERCEL: '0' })
test.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
const { api } = await import('../server.mjs')
const { executeWorkbenchTool, toolSpecsForActor } = await import('../agents.mjs')
const { readJson, writeJson } = await import('../storage.mjs')
const { updateComments } = await import('../review.mjs')
const read = 'get_project_production'
const report = 'report_project_delivery'

test('没有项目协作权限时，工具列表不展示，直接调用也拒绝', async () => {
  const actor = { id: 'reviewer', visibleModules: ['review', 'overview'] }
  const tools = toolSpecsForActor(actor).map(tool => tool.name)
  assert.ok(tools.includes('list_projects'))
  for (const name of [read, report]) {
    assert.ok(!tools.includes(name))
    await assert.rejects(executeWorkbenchTool(name, { projectId: 'p' }, { actor }), { status: 403 })
  }
})

test('按确切 ID 读取联动进度与材料，回传可重试且不更改工作稿和审核状态', async t => {
  const server = createServer(api)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const origin = 'http://127.0.0.1:' + server.address().port
  const url = origin + '/api/workbench'
  let cookie = ''
  const post = async (action, input) => {
    const response = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ action, input }),
    })
    cookie = response.headers.get('set-cookie')?.split(';')[0] || cookie
    return { status: response.status, body: await response.json() }
  }
  const tool = (name, args) => post('agent.tool', { name, args })
  const login = await post('account.register', { name: '小林', email: 'production@example.org', password: 'password123' })
  assert.equal(login.status, 200)
  const actor = login.body.user
  const specs = (await (await fetch(url + '?agent_tools=1', { headers: { cookie } })).json()).tools
  assert.ok(specs.some(spec => spec.name === read))
  assert.ok(specs.find(spec => spec.name === report).parameters.required.includes('deliveryId'))

  const projectId = randomUUID()
  const video = { id: randomUUID(), name: '精剪.mp4', createdAt: '2026-12-25', review: { status: 'changes_requested' } }
  const stage = { id: randomUUID(), projectId, kind: '视频初稿', videos: [video], ownerId: actor.id, status: '进行中' }
  const steps = {
    script: { text: '已确认的原稿', status: 'done', link: 'https://example.org/script' },
    demo: { files: [{ id: randomUUID(), name: '效果.mp4' }] },
  }
  const artifacts = { coverImageUrl: '/api/workbench?coverImage=' + randomUUID() + '.png', post: '发布正文' }
  const project = { id: projectId, name: '产品演示', ownerId: actor.id, status: '进行中', workflow: { steps, artifacts } }
  const other = { id: randomUUID(), name: project.name, note: '另一份资料' }
  const data = {
    projects: [project, other], members: [actor], revision: 20,
    stages: [stage, { ...stage, id: randomUUID(), projectId: other.id, videos: [{ id: randomUUID(), name: '其他项目.mp4' }] }],
  }
  const current = await readJson('workbench.json', () => null, true)
  await writeJson('workbench.json', data, current.etag)
  await updateComments(data, {
    operation: 'add', id: randomUUID(), text: '修正错字', time: 2, videoId: video.id, stageId: stage.id, revision: 0,
  }, actor)
  assert.equal((await tool(read, { projectHint: project.name })).status, 400)
  assert.equal((await tool(read, { projectId: project.name })).status, 404)
  const queried = await tool(read, { projectId })
  assert.equal(queried.status, 200)
  assert.equal(queried.body.dataChanged, false)
  const result = queried.body.result
  assert.equal(result.project.owner, actor.name)
  assert.equal(result.steps.find(item => item.key === 'fine').status, 'changes')
  assert.ok(result.actions.some(item => item.stepKey === 'fine' && item.who === actor.name))
  assert.equal(result.materials.find(item => item.key === 'script').text, steps.script.text)
  assert.equal(result.materials.find(item => item.key === 'script').link, steps.script.link)
  assert.ok(result.materials.find(item => item.key === 'demo').files[0].link.includes(steps.demo.files[0].id))
  assert.equal(result.cover.saved.imageUrl, origin + artifacts.coverImageUrl)
  assert.equal(result.cover.saved.post, artifacts.post)
  assert.equal(result.videos.length, 1)
  assert.equal(result.videos[0].reviewLink, origin + '/#review/' + stage.id + '/' + video.id)
  assert.equal(result.videos[0].reviewStatus, 'changes_requested')
  assert.equal(result.videos[0].openCommentCount, 1)
  assert.ok(!JSON.stringify(result).includes(other.note))

  const args = {
    projectId, stepKey: 'script', deliveryId: 'script-v2', title: '新版脚本',
    summary: '已修改开头', link: 'https://example.org/v2',
    actorName: '冒名', confirm: true, status: 'approved', text: '替换原稿',
  }
  for (const invalid of [
    { deliveryId: '' }, { stepKey: '不存在' }, { link: 'file:///tmp/1' },
    { title: '' }, { summary: '' }, { summary: '字'.repeat(8001) },
  ]) {
    assert.equal((await tool(report, { ...args, ...invalid })).status, 400)
  }
  assert.equal((await tool(report, { ...args, projectId: randomUUID() })).status, 404)
  const attempts = await Promise.all([tool(report, args), tool(report, args)])
  assert.ok(attempts.every(item => item.status === 200))
  assert.deepEqual(attempts.map(item => item.body.dataChanged).sort(), [false, true])
  assert.deepEqual(attempts.map(item => item.body.result.duplicate).sort(), [false, true])
  assert.equal((await tool(report, { ...args, summary: '覆盖' })).status, 409)
  const saved = (await readJson('workbench.json')).data
  assert.equal(saved.revision, data.revision + 1)
  assert.deepEqual(saved.projects[0].workflow.steps, steps)
  assert.deepEqual(saved.projects[1], other)
  assert.deepEqual(saved.stages, data.stages)
  const { returns } = (await tool(read, { projectId })).body.result
  assert.equal(returns.length, 1)
  assert.equal(returns[0].actorName, actor.name)
  assert.equal(returns[0].summary, args.summary)
  assert.equal(returns[0].link, args.link)

  const summary = '素材明细'.repeat(300)
  const material = { projectId, deliveryId: 'materials-v1', stepKey: 'materials', title: '录屏清单', summary }
  const added = await tool(report, material)
  assert.equal(added.body.result.delivery.summary, summary)
  const fresh = (await tool(read, { projectId })).body.result
  assert.equal(fresh.steps.find(item => item.key === 'materials').status, 'delivered')
  assert.ok(fresh.actions.some(item => item.stepKey === 'materials'))
  assert.equal(fresh.returns.length, 2)
  assert.match(fresh.returns[0].summary, /详见项目/)
  assert.ok(!JSON.stringify(fresh).includes(summary))
})
