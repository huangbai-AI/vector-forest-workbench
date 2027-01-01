import test from 'node:test'
import assert from 'node:assert/strict'
import { isStudioStepChange, notificationStudioRoute, studioProjectForRoute, studioRoute, studioStepKey } from '../src/studio-navigation.js'
import { workflowGroups, workflowSteps } from '../src/studio-model.js'
import { deriveNotifications } from '../src/notifications.js'

test('旧进度链接和工作稿链接定位同一任务，保留品牌资料与分享文档入口', () => {
  for (const key of Object.keys(workflowSteps)) {
    assert.equal(studioStepKey('production', key), key)
    assert.equal(studioStepKey(key), key)
    assert.equal(studioRoute('one', key), 'studio/one/' + key)
  }
  for (const [oldKey, key] of Object.entries({ collect: 'topic', record: 'materials', community: 'comments', copy: 'cover' })) {
    assert.equal(studioStepKey(oldKey), key)
    assert.equal(studioStepKey('production', oldKey), key)
  }
})

test('项目入口、切换项目和未指定有效任务的旧链接交给工作区选择待办', () => {
  assert.equal(studioRoute(), 'studio')
  assert.equal(studioRoute('two'), 'studio/two')
  for (const step of [undefined, '', 'production', 'unknown']) {
    assert.equal(studioStepKey(step), undefined)
    assert.equal(studioStepKey('production', step), undefined)
    assert.equal(studioRoute('two', step), 'studio/two')
  }
})

test('优先打开指定项目，入口页保留原项目，失效的指定链接不切到其他项目', () => {
  const first = { id: 'one' }, recent = { id: 'two' }, monthly = { id: 'three' }
  const projects = [first, recent, monthly]
  assert.equal(studioProjectForRoute(projects, 'one', 'two', [monthly]), first)
  assert.equal(studioProjectForRoute(projects, 'removed', 'two', [monthly]), undefined)
  assert.equal(studioProjectForRoute(projects, '', 'two', [monthly]), recent)
  assert.equal(studioProjectForRoute(projects, '', '', [monthly]), monthly)
  assert.equal(studioProjectForRoute(projects, '', 'removed', []), first)
  assert.equal(studioProjectForRoute([], '', '', []), undefined)
})

test('助手回传和发布确认通知回到原项目任务，保留协作权限限制', () => {
  const currentUser = { id: 'owner' }
  const project = {
    id: 'one', ownerId: currentUser.id,
    workflow: {
      returns: [{ id: 'r1', at: '2026-12-01', stepKey: 'share', title: '分享资料' }],
      steps: { publish: { status: 'done', confirmedAt: '2026-12-02' } },
    },
  }
  const data = { projects: [project], stages: [] }
  const notifications = deriveNotifications(data, { currentUser, canViewStudio: true })
  assert.deepEqual(notifications.map(notificationStudioRoute).sort(), ['studio/one/publish', 'studio/one/share'])
  assert.deepEqual(deriveNotifications(data, { currentUser, canViewStudio: false }), [])
})

test('审片消息和视频上传提示定位对应的粗剪或精剪', () => {
  for (const [stageKind, step] of [['口播粗剪', 'aroll'], ['视频初稿', 'fine'], ['视频修改', 'fine']]) {
    assert.equal(notificationStudioRoute({ projectId: 'one', stageKind }), 'studio/one/' + step)
  }
})

test('同一项目切换任务、阶段和历史记录时保留当前位置', () => {
  const routes = ['studio', 'studio/a', 'studio/a/production', 'studio/a/production/fine', ...workflowGroups.flatMap(group => group.items.map(item => 'studio/a/' + item.key))]
  for (const from of routes) {
    for (const to of routes.slice(2)) {
      assert.ok(isStudioStepChange(from, to))
      assert.ok(isStudioStepChange(to, from))
    }
  }
})

test('更换项目或切换栏目仍使用原来的页面导航', () => {
  for (const [from, to] of [
    ['studio/a/topic', 'studio/b/demo'], ['studio/a/topic', 'studio/b'],
    ['studio','studio/b'], ['studio/a/topic', 'topics/a'], ['review/a/b', 'studio/a/aroll'],
    ['cover/a', 'cover/b'], ['review/a/b', 'review/a/c'],
  ]) {
    assert.equal(isStudioStepChange(from, to), false)
    assert.equal(isStudioStepChange(to, from), false)
  }
})
