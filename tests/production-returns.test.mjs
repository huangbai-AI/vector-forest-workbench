import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('本机项目派单按原节点回传，仅派单人可查询，保留工作稿及审核状态', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vf-project-dispatch-'))
  const previous = { ...process.env }
  process.env.WORKBENCH_DATA = dir
  process.env.VERCEL = '0'
  process.env.WORKBENCH_TEAM_ACCOUNTS = JSON.stringify([
    ['admin@vf.test', '管理', 'pass-admin-2026', 'admin'],
    ['editor@vf.test', '小李', 'pass-editor-2026', 'member'],
  ])
  t.after(async () => {
    for (const key of ['WORKBENCH_DATA', 'VERCEL', 'WORKBENCH_TEAM_ACCOUNTS']) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
    await rm(dir, { recursive: true, force: true })
  })
  const { api } = await import('../server.mjs')
  const server = createServer(api)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })
  const endpoint = 'http://127.0.0.1:' + server.address().port + '/api/workbench'
  async function request(cookie, body, expected = 200, token = '') {
    const get = typeof body === 'string'
    const res = await fetch(endpoint + (get ? body : ''), {
      method: get ? 'GET' : 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(cookie && { Cookie: cookie }),
        ...(token && { 'X-VF-Dispatch-Token': token }),
      },
      body: get ? undefined : JSON.stringify(body),
    })
    const data = await res.json()
    assert.equal(res.status, expected, (body?.action || body) + ' ' + (data.error || ''))
    if (body?.action === 'account.signIn') data.cookie = res.headers.get('set-cookie').split(';')[0]
    return data
  }
  const signIn = name => request('', { action: 'account.signIn', input: { email: name + '@vf.test', password: 'pass-' + name + '-2026' } })
  const { cookie: admin } = await signIn('admin')
  const { cookie, user } = await signIn('editor')
  const projectInput = { month: '2026-12', category: '其他', platforms: [], status: '进行中' }
  const first = await request(cookie, {
    action: 'project.save', revision: (await request(cookie, '')).revision,
    input: { ...projectInput, name: '制作测试' }, localPlan: true,
  })
  const second = await request(cookie, {
    action: 'project.save', revision: first.revision, input: { ...projectInput, name: '其他项目' }, localPlan: true,
  })
  const [project, other] = second.projects
  const deviceId = 'dev-project-editor'
  await request(cookie, { action: 'ops.clientDeviceHeartbeat', input: { deviceId } })
  await request(admin, { action: 'ops.clientDeviceHeartbeat', input: { deviceId: 'dev-project-admin' } })
  const make = (overrides = {}, expected = 200, session = cookie) => request(session, {
    action: 'ops.createAgentDispatch', input: {
      projectId: project.id, projectName: '伪造的名称', stepKey: 'outline',
      targetDeviceId: deviceId, title: '整理大纲', prompt: '整理三段内容', ...overrides,
    },
  }, expected)
  const list = '?productionDispatches=' + project.id
  const claim = async dispatchId => (await request(cookie, {
    action: 'ops.claimAgentDispatch', input: { dispatchId, deviceId },
  })).claimToken
  const callback = (dispatchId, token, input, expected = 200) => request('', {
    action: 'ops.reportAgentDispatch', input: { dispatchId, ...input },
  }, expected, token)
  await make({ stepKey: 'not-a-step' }, 400)
  await make({ projectId: 'unknown' }, 404)
  await make({ targetDeviceId: 'dev-project-admin' }, 403)
  await make({}, 403, admin)
  await make({ targetDeviceId: '', targetOwnerId: user.id }, 400)
  const { dispatch } = await make({ targetOwnerId: 'other', skill: 'fake-skill' })
  assert.equal(dispatch.projectName, '制作测试')
  assert.equal(dispatch.targetOwnerId, user.id)
  assert.equal(dispatch.stepKey, 'outline')
  for (const text of ['制作测试', '写大纲', 'huangbai-script', '整理三段内容', '--file', '--status failed']) assert.ok(dispatch.prompt.includes(text), text)
  assert.doesNotMatch(dispatch.prompt, /fake-skill|伪造的名称/)
  const rows = (await request(cookie, list)).dispatches
  assert.equal(rows.length, 1)
  assert.equal(rows[0].status, 'pending')
  assert.equal(rows[0].prompt, undefined)
  assert.deepEqual((await request(admin, list)).dispatches, [])
  const token = await claim(dispatch.id)
  await callback(dispatch.id, token, { status: 'running', progress: '进行中' })
  assert.equal((await request(cookie, list)).dispatches[0].status, 'running')
  const monitor = await request(admin, '?opsMonitor=1')
  assert.ok(!JSON.stringify(monitor).includes(dispatch.id))
  assert.ok(!JSON.stringify(monitor).includes('整理三段内容'))
  const draft = await request(cookie, {
    action: 'workflow.step', id: project.id, revision: second.revision,
    input: { key: 'outline', text: '派单之后用户修改的草稿' },
  })
  assert.equal(draft.projects[0].workflow.returns, undefined)

  const role = await request(admin, { action: 'account.saveRole', input: { name: '只看总览', visibleModules: ['overview'] } })
  const assignRole = roleId => request(admin, { action: 'account.assignRole', input: { accountId: user.id, roleId } })
  await assignRole(role.role.id)
  await make({}, 403)
  await request(cookie, list, 403)
  await callback(dispatch.id, token, { status: 'succeeded', summary: '已失权' }, 403)
  await assignRole('member')
  const link = 'https://files.example.org/docs/' + 'a'.repeat(180)
  await callback(dispatch.id, token, {
    status: 'succeeded', summary: '完成。/Users/private/秘密成片.mp4；凭据 ' + token,
    outputFiles: ['/Volumes/私人/素材.mp4', 'file:///tmp/out.md', link],
    projectId: other.id, stepKey: 'publish', actorName: '伪造', confirm: true,
  })
  await callback(dispatch.id, token, { status: 'succeeded' }, 401)
  const done = await request(cookie, '')
  assert.equal(done.revision, draft.revision + 1)
  assert.deepEqual(done.projects[0].workflow.steps, draft.projects[0].workflow.steps)
  assert.deepEqual(done.projects[1], draft.projects[1])
  assert.deepEqual(done.stages, draft.stages)
  const [entry] = done.projects[0].workflow.returns
  assert.equal(done.projects[0].workflow.returns.length, 1)
  assert.equal(entry.id, dispatch.id)
  assert.equal(entry.stepKey, 'outline')
  assert.equal(entry.actorName, user.name)
  assert.equal(entry.link, link)
  assert.match(entry.summary, /完成/)
  assert.doesNotMatch(JSON.stringify(entry), /Users|秘密|私人|vfd_/)
  assert.equal((await request(cookie, list)).dispatches[0].status, 'succeeded')
  await assignRole(role.role.id)
  assert.equal((await request(cookie, '')).projects[0].workflow.returns, undefined)
  await assignRole('member')
  assert.deepEqual((await request(cookie, '')).projects[0].workflow.returns, [entry])

  const failed = (await make({ stepKey: 'publish' })).dispatch
  await callback(failed.id, await claim(failed.id), { status: 'failed', summary: '发布前检查失败' })
  assert.equal((await request(cookie, list)).dispatches[0].status, 'failed')
  assert.equal((await request(cookie, list)).dispatches[0].failureReason, '发布前检查失败')
  assert.deepEqual((await request(admin, list)).dispatches, [])
  const legacy = (await make({ stepKey: undefined })).dispatch
  assert.equal(legacy.prompt, '整理三段内容')
  assert.equal(legacy.projectId, project.id)
  await callback(legacy.id, await claim(legacy.id), { status: 'succeeded', stepKey: 'publish' })
  assert.deepEqual((await request(cookie, '')).projects, done.projects)

  const canceled = (await make({ stepKey: 'publish' })).dispatch
  const canceledToken = await claim(canceled.id)
  const cancel = { action: 'ops.cancelAgentDispatch', input: { dispatchId: canceled.id, operation: 'cancel' } }
  await request(admin, cancel, 403)
  assert.equal((await request(cookie, cancel)).dispatch.status, 'canceled')
  await callback(canceled.id, canceledToken, { status: 'succeeded', summary: '取消后回传' }, 401)
  assert.deepEqual((await request(cookie, '')).projects, done.projects)

  const review = (await make({ stepKey: 'fine' })).dispatch
  await callback(review.id, await claim(review.id), { status: 'succeeded', summary: '请看 https://files.example.org/fine。' })
  const updated = await request(cookie, '')
  assert.equal(updated.projects[0].workflow.returns[0].link, 'https://files.example.org/fine')
  assert.deepEqual(updated.stages, draft.stages)
})

test('共用回传只追加，过滤本地路径、凭证，保留摘要链接并按编号去重', async () => {
  const { appendProductionReturn, dispatchReturn } = await import('../production-returns.mjs')
  const project = {}
  const value = dispatchReturn({
    id: 'adp-1', title: '交付成片', stepKey: 'fine',
    resultSummary: '脚本/文案已核对。本机 C:\\Users\\a1\\video.mp4；检查完成 https://example.org/doc。',
  })
  const entry = appendProductionReturn(project, value)
  assert.equal(entry.link, 'https://example.org/doc')
  assert.match(entry.summary, /脚本\/文案已核对/)
  assert.doesNotMatch(entry.summary, /Users|a1|video.mp4/)
  assert.equal(appendProductionReturn(project, value), entry)
  assert.equal(project.workflow.returns.length, 1)
  assert.deepEqual(project.workflow.steps, {})
  assert.throws(() => appendProductionReturn(project, { ...value, summary: '不同的版本' }), { status: 409 })
  assert.throws(() => appendProductionReturn(project, { ...value, link: 'https://files.example.org/?key=vfd_1234' }), { status: 400 })
})
