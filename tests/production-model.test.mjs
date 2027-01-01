import test from 'node:test'
import assert from 'node:assert/strict'
import { productionSnapshot } from '../src/production-model.js'

const members = [{ id: 'a', name: '主编' }, { id: 'b', name: '小周' }]
const makeProject = () => ({ id: 'p', ownerId: 'a', reviewerId: 'a', workflow: { steps: {} } })
const makeStage = () => ({
  id: 's', projectId: 'p', kind: '视频初稿', ownerId: 'b',
  videos: [{ id: 'v1', version: 1, createdAt: '2026-12-01' }],
})
const state = (view, key) => view.steps.find(s => s.key === key).status

test('直接从精剪进入的项目只显示本项目当前版本的待办，保留早期步骤的真实状态', () => {
  const other = { ...makeStage(), projectId: 'q', videos: [{ id: 'v2', createdAt: '2026-12-02' }] }
  const view = productionSnapshot(makeProject(), [makeStage(), other], members, { reviews: { fine: { id: 'v1', open: 7 } } })
  assert.equal(state(view, 'topic'), 'todo')
  assert.deepEqual(view.actions.map(a => [a.stepKey,a.kind,a.what]), [['fine', 'rework', '处理 7 条修改意见']])
  assert.deepEqual(view.events.map(e => e.videoId), ['v1'])
})

test('逐版同步上传、审核、退回、重新提交、通过和归档，不继承上一版批注', () => {
  const stage = makeStage()
  const read = () => productionSnapshot(makeProject(), [stage], members, { reviews: { fine: { id: 'v0', open: 7 } } })
  const video = stage.videos[0]
  assert.equal(state(read(), 'fine'), 'uploaded')
  const fine = () => read().steps.find(s => s.key === 'fine')
  video.selfReviews = [{at:'2026-12-01T01:00:00Z', by:members[1]}]
  assert.equal(fine().statusLabel, '自审 1/2')
  assert.match(read().actions[0].what, /第 2 轮自审/)
  video.selfReviews.push({at:'2026-12-01T02:00:00Z', by:members[1]})
  assert.equal(read().actions[0].what, '提交全员审片')
  video.review = { status:'submitted', phase:'team', submittedAt:'2026-12-02' }
  assert.equal(read().actions[0].who, '全员')
  video.openCommentCount = 2
  assert.equal(read().actions[0].who, '小周')
  video.openCommentCount = 0
  Object.assign(video.review, { phase:'final', finalSubmittedAt:'2026-12-02T01:00:00Z', finalSubmittedBy:members[1] })
  assert.equal(read().actions[0].who, '黄白')
  assert.equal(fine().statusLabel, '待黄白终审')
  assert.match(read().events[0].title, /提交黄白终审/)
  Object.assign(video.review, { status:'changes_requested', decidedAt:'2026-12-03', reason:'补录屏', rework: { ownerId: 'b' } })
  assert.equal(read().actions[0].who, '小周')
  assert.equal(read().steps.find(s => s.key === 'fine').reason, '补录屏')
  stage.videos.push({ id:'v2', createdAt:'2026-12-04', review:{status:'submitted',submittedAt:'2026-12-05'} })
  assert.equal(read().actions[0].kind, 'review')
  const latest = stage.videos.pop()
  Object.assign(latest.review, { status:'approved', decidedAt:'2026-12-06' })
  stage.archivedVideos = [{...latest, reason:'auto_cleanup_3d', archivedAt:'2026-12-09'}]
  assert.equal(read().actions[0].stepKey, 'cover')
  assert.equal(state(read(), 'fine'), 'done')
  assert.equal(read().events[0].videoId, undefined)
})

test('大纲确认后脚本和素材可并行，回传不代替人工确认，已结束项目不再催办', () => {
  const p = makeProject()
  const read = () => productionSnapshot(p, [], members)
  for (const key of ['topic','demo','outline']) p.workflow.steps[key] = { status: 'done' }
  assert.deepEqual(read().actions.map(a => a.stepKey), ['script','materials'])
  p.workflow.returns = [{ id:'one', stepKey:'script', at:'2026-12-03', title:'脚本二稿' }]
  assert.equal(state(read(), 'script'), 'delivered')
  assert.equal(p.workflow.steps.script, undefined)
  p.workflow.steps.script = { status:'done', confirmedAt:'2026-12-02', text:'原稿' }
  assert.equal(state(read(), 'script'), 'done')
  assert.equal(read().actions[0].stepKey, 'script')
  assert.equal(p.workflow.steps.script.text, '原稿')
  p.workflow.steps.script.confirmedAt = '2026-12-04'
  assert.ok(!read().actions.some(a => a.stepKey === 'script'))
  p.status = '已完成'
  assert.deepEqual(read().actions, [])
})

test('已发布项目停止生产待办，重开仍能接着原版自审', () => {
  const project = { ...makeProject(), status: '已发布' }
  const stage = makeStage()
  stage.videos[0].selfReviews = [{ at: '2027-01-01T01:00:00Z', by: members[1] }]
  assert.deepEqual(productionSnapshot(project, [stage], members, {}).actions, [])
  project.status = '进行中'
  assert.match(productionSnapshot(project, [stage], members, {}).actions[0].what, /第 2 轮自审/)
})
