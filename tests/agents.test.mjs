import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'

const tempDir = await mkdtemp(join(tmpdir(), 'vf-agents-test-'))
process.env.WORKBENCH_DATA = tempDir

const { api } = await import('../server.mjs')

const server = createServer((req, res) => api(req, res))
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${server.address().port}`

let cookie = ''

async function call(path, { method = 'GET', body, headers = {} } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      ...headers,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const setCookie = response.headers.get('set-cookie')
  if (setCookie) cookie = setCookie.split(';')[0]
  return { status: response.status, json: await response.json() }
}

test('外接 Agent 配置、密钥脱敏与中台 Tool 执行', async () => {
  const signIn = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'account.register', input: { name: '测试成员', email: 'agent-tester@example.com', password: 'password123' } },
  })
  assert.equal(signIn.status, 200)

  const initial = await call('/api/workbench?agents=1')
  assert.equal(initial.status, 200)
  assert.equal(initial.json.agents[0].provider, 'codex-cli')
  assert.ok(initial.json.tools.some(t => t.name === 'create_project'))

  const saved = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'agent.save',
      input: {
        id: 'gemini-default',
        name: '我的 Gemini',
        provider: 'gemini',
        model: 'gemini-2.5-pro',
        apiKey: 'test-gemini-key-123456',
      },
    },
  })
  assert.equal(saved.status, 200)
  const geminiAgent = saved.json.agents.find(a => a.provider === 'gemini')
  assert.equal(geminiAgent.hasKey, true)
  assert.equal(geminiAgent.maskedKey, 'test••••3456')
  assert.equal('apiKey' in geminiAgent, false)

  const toolCreate = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'agent.tool',
      input: { name: 'create_project', args: { name: 'Agent 自动建项测试', category: 'AIGC 类' } },
    },
  })
  assert.equal(toolCreate.status, 200)
  assert.equal(toolCreate.json.dataChanged, true)
  assert.equal(toolCreate.json.result.created.name, 'Agent 自动建项测试')

  const toolList = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'agent.tool', input: { name: 'list_projects', args: {} } },
  })
  assert.equal(toolList.status, 200)
  assert.equal(toolList.json.result.count, 1)
})

test('审片视频最多保留 3 个版本，超出自动归档并支持手动删除', async () => {
  const wb = await call('/api/workbench')
  const stage = wb.json.stages.find(s => s.kind === '口播粗剪')
  assert.ok(stage)

  const sample = Buffer.from('00000018667479706d703432', 'hex')
  const ids = []
  for (let i = 1; i <= 4; i++) {
    const name = `demo-v${i}.mp4`
    const begin = await call('/api/workbench', {
      method: 'POST',
      body: { action: 'video.begin', input: { stageId: stage.id, name, size: sample.length } },
    })
    assert.equal(begin.status, 200)
    const putRes = await fetch(`${origin}/api/workbench?upload=1&stage=${stage.id}&video=${begin.json.id}&ext=mp4`, {
      method: 'PUT',
      headers: { 'Content-Type': 'video/mp4', Cookie: cookie },
      body: sample,
    })
    assert.equal(putRes.status, 201)
    const commit = await call('/api/workbench', {
      method: 'POST',
      body: { action: 'video.commit', input: { stageId: stage.id, videoId: begin.json.id, name, size: sample.length } },
    })
    assert.equal(commit.status, 200)
    ids.push(begin.json.id)
  }

  const afterFour = await call('/api/workbench')
  const updatedStage = afterFour.json.stages.find(s => s.id === stage.id)
  assert.equal(updatedStage.videos.length, 3)
  assert.deepEqual(updatedStage.videos.map(v => v.id), ids.slice(1))
  assert.equal(updatedStage.archivedVideos.length, 1)
  assert.equal(updatedStage.archivedVideos[0].id, ids[0])

  const deleted = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'video.delete', input: { stageId: stage.id, videoId: ids[2] } },
  })
  assert.equal(deleted.status, 200)
  const stageAfterDelete = deleted.json.stages.find(s => s.id === stage.id)
  assert.equal(stageAfterDelete.videos.length, 2)
  assert.equal(stageAfterDelete.archivedVideos.length, 2)

  // 一键提审（无需打勾自检清单）+ 撤回审核
  const latestVideo = stageAfterDelete.videos.at(-1)
  const submitted = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'review.submit', input: { stageId: stage.id, videoId: latestVideo.id } },
  })
  assert.equal(submitted.status, 200)
  assert.equal(submitted.json.stages.find(s => s.id === stage.id).videos.at(-1).review.status, 'submitted')

  const withdrawn = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'review.withdraw', input: { stageId: stage.id, videoId: latestVideo.id } },
  })
  assert.equal(withdrawn.status, 200)
  assert.equal(withdrawn.json.stages.find(s => s.id === stage.id).videos.at(-1).review, undefined)
})

test.after(async () => {
  await new Promise(resolve => server.close(resolve))
  await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})
})
