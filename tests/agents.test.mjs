import { selfReview, sendFinal } from './self-review-fixture.mjs'
process.env.VF_OPS_ADMIN_EMAILS = 'agent-tester@example.com'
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
  assert.ok(initial.json.agents.some(a => a.provider === 'antigravity-cli' && /Antigravity CLI/.test(a.name)))
  assert.ok(initial.json.tools.some(t => t.name === 'create_project'))
  assert.ok(Array.isArray(initial.json.toolSpecs) && initial.json.toolSpecs.length >= 8)

  const agyAgent = initial.json.agents.find(a => a.provider === 'antigravity-cli')
  const setAgyDefault = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'agent.setDefault', input: { id: agyAgent.id } },
  })
  assert.equal(setAgyDefault.status, 200)
  assert.equal(setAgyDefault.json.defaultId, agyAgent.id)

  const recorded = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'agent.recordRun',
      input: {
        agentId: agyAgent.id,
        agentName: agyAgent.name,
        provider: 'antigravity-cli',
        prompt: '测试反重力 CLI 记录',
        reply: '反重力 CLI 已连通并就绪。',
        toolCalls: [{ name: 'list_projects', ok: true }],
        dataChanged: false,
      },
    },
  })
  assert.equal(recorded.status, 200)
  assert.equal(recorded.json.provider, 'antigravity-cli')
  assert.equal(recorded.json.toolCalls[0].name, 'list_projects')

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

test('审片超出 3 版时必须确认当前最早版本，重复提交不删除下一版', async () => {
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
    const commitUpload = replaceVideoId => call('/api/workbench', {
      method: 'POST',
      body: { action: 'video.commit', input: { stageId: stage.id, videoId: begin.json.id, name, size: sample.length, replaceVideoId } },
    })
    if (i === 4) {
      // Another editor may have filled the last slot while this upload was in flight.
      for (const stale of [undefined, ids[1]]) {
        const conflict = await commitUpload(stale)
        assert.equal(conflict.status, 409)
        assert.equal(conflict.json.code, 'VIDEO_REPLACEMENT_REQUIRED')
        assert.equal(conflict.json.replaceVideoId, ids[0])
        assert.match(conflict.json.error, /demo-v1\.mp4/)
      }
      const unchanged = (await call('/api/workbench')).json.stages.find(item => item.id === stage.id)
      assert.deepEqual(unchanged.videos.map(item => item.id), ids)
      assert.equal(unchanged.archivedVideos?.length || 0, 0)
    }
    const commit = await commitUpload(i === 4 ? ids[0] : undefined)
    assert.equal(commit.status, 200)
    if (i === 4) assert.equal((await commitUpload(ids[0])).status, 200)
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

  // G2 & C2：Agent 写批注统一先进入待确认草稿，人工确认后写入正式批注；仅在审核通过后才启动 3 天自动清理倒计时，新增未解决意见则暂停清理。
  const latestVideo = stageAfterDelete.videos.at(-1)
  const target = { stageId: stage.id, videoId: latestVideo.id }
  const addNoteByAgent = text => call('/api/workbench', {
    method: 'POST', body: { action: 'agent.tool', input: { name: 'add_review_comment', args: { ...target, time: 4, text } } },
  })
  assert.equal((await addNoteByAgent('核对字幕')).status, 200)
  // 确认前正式批注仍为空，草稿进入待确认列表
  const beforeConfirm = (await call('/api/workbench?comments=1&includeProposals=1&stage=' + stage.id + '&video=' + latestVideo.id)).json
  assert.equal(beforeConfirm.items.length, 0)
  assert.equal(beforeConfirm.proposals.items.length, 1)
  const confirmed = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'orca.decideProposal',
      input: { ...target, proposalId: beforeConfirm.proposals.items[0].id, decision: 'confirm', expectedRevision: beforeConfirm.revision },
    },
  })
  assert.equal(confirmed.status, 200)
  const notes = (await call('/api/workbench?comments=1&stage=' + stage.id + '&video=' + latestVideo.id)).json
  assert.equal(notes.items.length, 1)
  const resolve = await call('/api/workbench', {
    method: 'POST', body: { action: 'comments.update', input: { ...target, operation: 'status', revision: notes.revision, id: notes.items[0].id, resolved: true } },
  })
  assert.equal(resolve.status, 200)
  const getLatest = async () => (await call('/api/workbench')).json.stages.find(s => s.id === stage.id).videos.at(-1)
  // 未审核通过前，即使批注全部标为已修改也不启动自动清理
  assert.equal((await getLatest()).cleanupAt, undefined)

  const reviewAction = (action, input) => call('/api/workbench', { method: 'POST', body: { action, input } })
  await selfReview(reviewAction, stage.id, latestVideo.id)
  // 提审后撤回，保留两轮自审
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

  // 重新提审并通过审核后启动 3 天清理倒计时；若之后新增未解决批注则暂停清理
  await call('/api/workbench', { method: 'POST', body: { action: 'review.submit', input: target } })
  await sendFinal(reviewAction, stage.id, latestVideo.id)
  const approved = await call('/api/workbench', {
    method: 'POST', body: { action: 'review.decide', input: { ...target, decision: 'approved' } },
  })
  assert.equal(approved.status, 200)
  assert.ok((await getLatest()).cleanupAt)
  const manualAdd = await call('/api/workbench', {
    method: 'POST', body: { action: 'comments.update', input: { ...target, operation: 'add', id: 'late-open-note-1', time: 6, text: '补充核对片尾', revision: 0 } },
  })
  assert.equal(manualAdd.status, 200)
  assert.equal((await getLatest()).cleanupAt, undefined)
})

test('Agent 可收集选题、追加推荐并返回正确记录，列表排除已删除项', async () => {
  const signIn = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'account.register', input: { name: '选题成员', email: 'topic-agent@example.com', password: 'password123' } },
  })
  assert.equal(signIn.status, 200)
  const run = async (name, args = {}) => {
    const response = await call('/api/workbench', {
      method: 'POST', body: { action: 'agent.tool', input: { name, args } },
    })
    assert.equal(response.status, 200)
    return response.json.result
  }
  const url = 'https://example.invalid/topic'
  const first = await run('add_topic', { url: url + '?utm_source=share', category: '选题', reason: '推荐主题' })
  assert.ok(first.id)
  assert.equal(first.url, url)
  assert.equal(first.duplicate, false)
  const second = await run('add_topic', { url: url + '-2', reason: '其它参考' })
  const repeated = await run('add_topic', { url, reason: '补充理由' })
  assert.equal(repeated.id, first.id)
  assert.equal(repeated.duplicate, true)
  const deleted = await call('/api/workbench', {
    method: 'POST', body: { action: 'topics.delete', input: { id: second.id } },
  })
  assert.equal(deleted.status, 200)
  const list = await run('list_topics')
  assert.equal(list.total, 1)
  assert.equal(list.items[0].category, '选题')
  assert.deepEqual(list.items[0].recommendations.map(rec => rec.text), ['推荐主题', '补充理由'])
})

test.after(async () => {
  await new Promise(resolve => server.close(resolve))
  await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})
})
