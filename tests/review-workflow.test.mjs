import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { latestStageVideo, workflowBlockers, workflowStatus } from '../src/studio-model.js'

const directory = await mkdtemp(join(tmpdir(), 'workbench-review-workflow-'))
process.env.WORKBENCH_DATA = directory
process.env.WORKBENCH_REVIEW_CLEANUP_MS = '1000'
process.env.VERCEL = '0'
const { cleanupExpiredReviewVideos, deleteVideo, syncApprovedStageCleanups, syncVideoCompletion, updateComments } = await import('../review.mjs')
const { updateReview } = await import('../review-workflow.mjs')
test.after(() => rm(directory, { recursive: true, force: true }))

const start = Date.parse('2026-12-01T00:00:00Z')
const video = (id, offset = 0) => ({
  id, name: id + '.mp4', extension: 'mp4', createdAt: new Date(start + offset).toISOString(),
})

function fixture() {
  const project = { id: 'p', ownerId: 'editor' }
  const first = { id: 'first', projectId: project.id, kind: '视频初稿', videos: [video('v1')] }
  const next = { id: 'next', projectId: project.id, kind: '视频修改', videos: [video('v2', 100)] }
  const data = { projects: [project], members: [{ id: 'editor' }], stages: [first, next] }
  function act(stage, action, input = {}, offset = 0) {
    const latest = stage.videos.at(-1)
    const apply = (name, fields, actor = { id: 'editor', name: '作者' }) =>
      updateReview(data, 'review.' + name, { stageId: stage.id, videoId: latest.id, ...fields },
        value => value || '', new Date(start + offset), actor)
    if (action === 'submit' && !latest.selfReviews) {
      for (const round of [1, 2]) apply('self', { round, note: '本轮检查无修改' })
    }
    if (action === 'decide') {
      apply('final')
      return apply(action, input, { id: 'admin', name: '黄白', isSuperAdmin: true })
    }
    return apply(action, input)
  }
  return { project, first, next, data, act }
}

test('改稿撤回或删除后恢复初稿改稿待办，保留原负责人和截止日期', async () => {
  const { data, first, next, act } = fixture()
  act(first, 'submit')
  act(first, 'decide', { decision: 'changes_requested', reason: '换镜头', dueDate: '2026-12-11' })
  const rework = first.videos[0].review.rework
  const original = { ...rework }
  act(next, 'submit')
  assert.equal(rework.state, 'resubmitted')
  act(next, 'withdraw')
  assert.deepEqual(rework, original)
  act(next, 'submit')
  assert.equal(rework.resubmittedVideoId, 'v2')
  await deleteVideo(data, { stageId: next.id, videoId: 'v2' })
  assert.deepEqual(rework, original)
})

test('批注全部完成后，定时清理保护待审视频和未完成的退回任务', async () => {
  const { data, first, next, act } = fixture()
  syncVideoCompletion(first, 'v1', true, start)
  act(first, 'submit')
  assert.equal((await cleanupExpiredReviewVideos(data, start + 1500)).cleanedCount, 0)
  act(first, 'decide', { decision: 'changes_requested', reason: '补字幕' })
  assert.equal((await cleanupExpiredReviewVideos(data, start + 1550)).cleanedCount, 0)
  act(next, 'submit')
  assert.equal((await cleanupExpiredReviewVideos(data, start + 1600)).cleanedCount, 0)
  act(next, 'decide', { decision: 'approved' })
  assert.equal((await cleanupExpiredReviewVideos(data, start + 1700)).cleanedCount, 1)
  assert.equal(first.videos.length, 0)
})

test('已通过的改稿清理后仍允许发布，后续新版本继续按正常审核流程处理', async () => {
  const { project, data, first, next, act } = fixture()
  act(first, 'submit')
  act(first, 'decide', { decision: 'changes_requested', reason: '修音频' })
  act(next, 'submit')
  act(next, 'decide', { decision: 'approved' })
  syncVideoCompletion(next, 'v2', true, start)
  assert.equal((await cleanupExpiredReviewVideos(data, start + 1500)).cleanedCount, 1)
  assert.equal(next.videos.length, 0)
  assert.equal(workflowStatus(project, data.stages, 'fine'), 'done')
  assert.equal(workflowBlockers(project, data.stages, 'publish').includes('fine'), false)
  assert.equal(latestStageVideo(data.stages, 'fine').video.id, 'v2')
  next.videos.push(video('v3', 1700))
  assert.equal(workflowStatus(project, data.stages, 'fine'), 'draft')
  act(next, 'submit')
  assert.equal(workflowStatus(project, data.stages, 'fine'), 'review')
})

test('审批通过晚于批注完成时，从通过时间重新计算保留期，重复同步不延长', async () => {
  const { data, next, act } = fixture()
  syncVideoCompletion(next, 'v2', true, start)
  act(next, 'submit')
  act(next, 'decide', { decision: 'approved' }, 900)
  assert.equal(syncVideoCompletion(next, 'v2', true, start + 900), true)
  assert.equal(syncVideoCompletion(next, 'v2', true, start + 1100), false)
  assert.equal((await cleanupExpiredReviewVideos(data, start + 1500)).cleanedCount, 0)
  assert.equal((await cleanupExpiredReviewVideos(data, start + 1900)).cleanedCount, 1)
})

test('主动删除通过版或旧归档缺少审核结果，不能当作已通过', async () => {
  const { project, data, next, act } = fixture()
  act(next, 'submit')
  act(next, 'decide', { decision: 'approved' })
  await deleteVideo(data, { stageId: next.id, videoId: 'v2' })
  assert.notEqual(workflowStatus(project, data.stages, 'fine'), 'done')
  next.archivedVideos.push({ ...video('legacy', 200), reason: 'auto_cleanup_3d' })
  assert.notEqual(workflowStatus(project, data.stages, 'fine'), 'done')
})

test('已完成的版本新增了未解决批注时，旧的定时清理任务不能删除批注', async () => {
  const { data, next } = fixture()
  const completed = Date.now() - 1500
  syncVideoCompletion(next, 'v2', true, completed)
  await updateComments(data, {
    operation: 'add', stageId: 'next', videoId: 'v2', id: 'new-note', text: '补画面', time: 5, revision: 0,
  }, { id: 'editor', name: '编辑' })
  assert.equal((await cleanupExpiredReviewVideos(data)).cleanedCount, 0)
})

test('粗剪清理后仍锁定审核归属和状态，可改排期但不能把通过结果转成精剪', async t => {
  const { api } = await import('../server.mjs')
  const { writeJson } = await import('../storage.mjs')
  const server = createServer(api)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const url = 'http://127.0.0.1:' + server.address().port + '/api/workbench'
  const post = (body, cookie = '') => fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', cookie }, body: JSON.stringify(body),
  })
  const registration = await post({ action: 'account.register', input: {
    name: '测试剪辑', email: 'review-editor@example.com', password: 'review-test-password',
  } })
  assert.equal(registration.status, 200)
  const cookie = registration.headers.get('set-cookie').split(';')[0]
  const { data, first, next, act } = fixture()
  data.revision = 1
  first.kind = '口播粗剪'
  next.videos = []
  next.archivedVideos = [{ ...video('legacy'), reason: 'auto_cleanup_3d' }]
  act(first, 'submit')
  act(first, 'decide', { decision: 'approved' })
  syncVideoCompletion(first, 'v1', true, start)
  assert.equal((await cleanupExpiredReviewVideos(data, start + 1500)).cleanedCount, 1)
  await writeJson('workbench.json', data)
  const edit = (id, revision, input) => post({ action: 'stage.save', id, revision, input }, cookie)
  const moved = await edit(first.id, 1, { kind: '视频初稿', status: '已完成' })
  assert.equal(moved.status, 400)
  assert.match((await moved.json()).error, /不能更换类型/)
  const scheduled = await edit(first.id, 1, { kind: first.kind, status: '未开始', end: '2026-12-14' })
  assert.equal(scheduled.status, 200)
  const { projects, stages, revision } = await scheduled.json()
  assert.equal(stages[0].status, '已完成')
  assert.equal(stages[0].end, '2026-12-14')
  assert.equal(workflowStatus(projects[0], stages, 'aroll'), 'done')
  assert.ok(workflowBlockers(projects[0], stages, 'publish').includes('fine'))
  const legacy = await edit(next.id, revision, { kind: '视频初稿', status: '进行中' })
  assert.equal(legacy.status, 200)
  assert.equal((await legacy.json()).stages[1].kind, '视频初稿')
  const tool = await post({ action: 'agent.tool', input: {
    name: 'update_stage', args: { stageId: first.id, status: '未开始', end: '2026-12-15' },
  } }, cookie)
  assert.equal(tool.status, 200)
  assert.equal((await tool.json()).result.status, '已完成')
})

test('解除 3 版限制后，单阶段超过 3 个版本在终审通过到期时仍全部自动清理并保留通过状态', async () => {
  const { project, data, next, act } = fixture()
  next.videos = [1, 2, 3, 4, 5].map(v => ({
    ...video(`mv${v}`, v * 100),
    version: v,
  }))
  act(next, 'submit', {}, 600)
  act(next, 'decide', { decision: 'approved' }, 700)
  const approved = next.videos.at(-1)
  syncApprovedStageCleanups(data, next, approved, start + 700)
  assert.equal(next.videos.length, 5)
  assert.ok(next.videos.every(item => Boolean(item.cleanupAt)), '全部 5 个版本都应设置到期清理时间')
  assert.equal((await cleanupExpiredReviewVideos(data, start + 1200)).cleanedCount, 0)
  const cleaned = await cleanupExpiredReviewVideos(data, start + 1800)
  assert.equal(cleaned.cleanedCount, 5)
  assert.equal(next.videos.length, 0)
  assert.equal(next.archivedVideos.length, 5)
  assert.ok(next.archivedVideos.every(item => item.reason === 'auto_cleanup_3d'))
  assert.equal(workflowStatus(project, data.stages, 'fine'), 'done')
})
