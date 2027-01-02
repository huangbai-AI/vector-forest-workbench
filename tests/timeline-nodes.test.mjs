import { test } from 'node:test'
import assert from 'node:assert/strict'
import { nodeLabel, timelineProjects, timelineRows, release } from '../src/model.js'
import { timelineKinds } from '../src/studio-model.js'
import { cooperationPreview } from '../studio-cooperation.mjs'

test('旧的九节点项目只展示四个默认节点。进度、额外节点和筛选与卡片一致', () => {
  const project = { id:'p', status:'已排期', workflow:{ steps:{outline:{status:'done'}, script:{status:'draft'}} } }
  const projects = [project]
  const stages = ['选题', ...timelineKinds, '视频修改', '口播粗剪', '游戏链接', '封面文案'].map((kind, id) => ({
    id, projectId:'p', kind, name:kind + '已交', status:timelineKinds.includes(kind) ? '未开始' : '已完成', end:'2027-01-05',
  }))
  const row = () => timelineRows(projects, stages).get('p')
  const matching = node => timelineProjects(projects, {node}, timelineRows(projects, stages))
  assert.deepEqual(row().nodes.map(n => nodeLabel(n.stage)), ['大纲','脚本','初稿','发布'])
  assert.equal(row().current.stage.kind, '脚本审核')
  assert.deepEqual(matching('kind:脚本审核'), projects)
  assert.deepEqual(matching('kind:视频初稿'), [])
  assert.deepEqual(matching('进行中'), projects)
  stages.find(s => s.kind === '游戏链接').timelineVisible = true
  assert.equal(row().nodes.length,5)
  stages.find(s => s.kind === '脚本审核').timelineVisible = false
  assert.equal(row().current.stage.kind, '视频初稿')
  assert.deepEqual(matching('进行中'), [])
  stages.find(s => s.kind === '视频初稿').videos = [{review:{status:'submitted'}}]
  assert.deepEqual(matching('待审核'), projects)
  project.status='已发布'
  assert.equal(row().current, undefined)
  assert.deepEqual(matching('待审核'), [])
  assert.deepEqual(matching('已完成'), projects)
  assert.equal(stages.length,9)
})

test('从备注同步只识别四个默认节点，精确到分钟，不覆盖已有时间，冲突先核对', async () => {
  const project = { id:'p', status:'进行中', month:'2027-01', start:'2027-01-01', note:'选题1.1，大纲1.2 上午9:15；1月5日下午3:07脚本；粗剪1.6，1.8初稿，1.9 18:30发布' }
  const stages = [{kind:'脚本审核',end:'2027-01-05',endTime:'15:08',endPeriod:'pm'}]
  const { changes } = await cooperationPreview(project, stages)
  assert.deepEqual(changes.map(n => n.kind),timelineKinds)
  assert.deepEqual(changes.map(n => n.endTime), ['09:15','15:07',undefined,'18:30'])
  assert.equal(changes[1].before,'2027-01-05 15:08')
  assert.equal(changes[1].selected,false)
  const next = await cooperationPreview({...project,note:project.note + '；发布1.9 18:20'},stages)
  assert.equal(next.changes.some(n => n.kind === release), false)
  assert.ok(next.warnings.some(s => s.includes('发布')))
})
