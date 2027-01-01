import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  countPendingNotifications,
  countUnreadNotifications,
  deriveNotifications,
  dismissAllToastNotifications,
  dismissToastNotification,
  emptyNotificationState,
  filterNotifications,
  loadNotificationState,
  markAllNotificationsRead,
  markNotificationRead,
  reconcileNotificationState,
  saveNotificationState,
} from '../src/notifications.js'

function createMemoryStorage() {
  const map = new Map()
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: key => { map.delete(key) },
  }
}

function makeBaseData() {
  return {
    revision: 1,
    members: [
      { id: 'u-huangbai', name: '黄白' },
      { id: 'u-editor', name: '小王' },
      { id: 'u-reviewer', name: '阿杰' },
    ],
    projects: [
      { id: 'p1', name: 'AI 编程工作流实测', month: '2026-12', status: '已排期' },
      { id: 'p2', name: '年度效率工具盘点', month: '2026-12', status: '已排期' },
      { id: 'p3', name: '桌面自动化教程', month: '2026-12', status: '已完成' },
    ],
    stages: [
      {
        id: 's1',
        projectId: 'p1',
        kind: '口播粗剪',
        status: '进行中',
        videos: [],
      },
      {
        id: 's2',
        projectId: 'p2',
        kind: '视频初稿',
        status: '进行中',
        videos: [],
      },
      {
        id: 's3',
        projectId: 'p3',
        kind: '视频修改',
        status: '已完成',
        videos: [
          {
            id: 'v-old-approved',
            name: '自动化教程-终版.mp4',
            createdAt: '2026-12-18T03:00:00.000Z',
            review: {
              status: 'approved',
              submittedAt: '2026-12-18T03:10:00.000Z',
              submitter: '小王',
              submittedBy: { id: 'u-editor', name: '小王' },
              decidedAt: '2026-12-18T04:00:00.000Z',
              decidedBy: { id: 'u-reviewer', name: '阿杰' },
              reason: '节奏干净，字幕无误，可排期发布',
            },
          },
        ],
      },
    ],
  }
}

test('站内常驻 Toast 与通知中心：多条并发不漏报、退回原因与改稿截止展示、过时自动移除与按用户持久化', async t => {
  const currentUser = { id: 'u-huangbai', name: '黄白' }

  await t.test('1. 首次基线加载不乱弹历史旧弹窗，后续多条提审/退回/通过同时到达全部进入常驻队列', () => {
    const data = makeBaseData()
    const initialList = deriveNotifications(data)
    assert.equal(initialList.length, 2) // 1 条审核通过 + 1 条曾提审历史记录

    const first = reconcileNotificationState(emptyNotificationState(), initialList, currentUser)
    assert.equal(first.state.initialized, true)
    assert.equal(first.activeToasts.length, 0, '首次登录不应把历史已完结记录刷屏弹出')

    // 同一轮轮询同时到达 3 条不同类型的新审片动态（新提审 + 退回修改 + 审核通过）
    data.revision = 2
    data.stages[0].videos.push({
      id: 'v-sub-1',
      name: 'AI编程粗剪-v1.mp4',
      createdAt: '2026-12-21T02:00:00.000Z',
      review: {
        status: 'submitted',
        submittedAt: '2026-12-21T02:01:00.000Z',
        submitter: '小王',
        submittedBy: { id: 'u-editor', name: '小王' },
      },
    })
    data.stages[1].videos.push(
      {
        id: 'v-ret-1',
        name: '效率盘点初稿-v1.mp4',
        createdAt: '2026-12-21T01:30:00.000Z',
        review: {
          status: 'changes_requested',
          submittedAt: '2026-12-21T01:35:00.000Z',
          submitter: '小王',
          submittedBy: { id: 'u-editor', name: '小王' },
          decidedAt: '2026-12-21T02:02:00.000Z',
          decidedBy: { id: 'u-reviewer', name: '阿杰' },
          reason: '前 5 秒切镜偏慢，第 42 秒产品名打错',
          rework: {
            state: 'open',
            ownerId: 'u-editor',
            dueDate: '2026-12-23',
            duePeriod: 'pm',
          },
        },
      },
      {
        id: 'v-app-2',
        name: '效率盘点花絮-v1.mp4',
        createdAt: '2026-12-21T01:50:00.000Z',
        review: {
          status: 'approved',
          submittedAt: '2026-12-21T01:55:00.000Z',
          submitter: '小王',
          submittedBy: { id: 'u-editor', name: '小王' },
          decidedAt: '2026-12-21T02:03:00.000Z',
          decidedBy: { id: 'u-reviewer', name: '阿杰' },
          reason: '画面声画对齐通过',
        },
      }
    )

    const batchList = deriveNotifications(data)
    const second = reconcileNotificationState(first.state, batchList, currentUser)
    assert.equal(second.newlyArrived.length, 3, '同批 3 条新动态不得只取第 1 条')
    assert.equal(second.activeToasts.length, 3, '3 条常驻 Toast 应全部入队展示')
    assert.deepEqual(
      second.activeToasts.map(item => item.type),
      ['approved', 'changes_requested', 'submitted']
    )

    // 校验退回修改通知完整携带退回原因、改稿截止时间与执行负责人
    const returnedItem = second.activeToasts.find(item => item.type === 'changes_requested')
    assert.equal(returnedItem.reason, '前 5 秒切镜偏慢，第 42 秒产品名打错')
    assert.equal(returnedItem.deadlineLabel, '12/23 下午')
    assert.equal(returnedItem.reworkOwnerName, '小王')

    // 后续多次轮询无操作时，常驻 Toast 一直保持，不会自动消失
    const third = reconcileNotificationState(second.state, batchList, currentUser)
    assert.equal(third.activeToasts.length, 3, '常驻 Toast 在未点击查看或关闭前不得自动消失')
  })

  await t.test('2. 待审视频被撤回、已审核、重提新版本或项目删除时，自动移除过时的常驻 Toast', () => {
    const data = makeBaseData()
    const init = reconcileNotificationState(emptyNotificationState(), deriveNotifications(data), currentUser)

    // 新增两条待审视频
    data.stages[0].videos.push({
      id: 'v-withdraw',
      name: '待撤回粗剪.mp4',
      createdAt: '2026-12-21T03:00:00.000Z',
      review: {
        status: 'submitted',
        submittedAt: '2026-12-21T03:01:00.000Z',
        submittedBy: { id: 'u-editor', name: '小王' },
      },
    })
    data.stages[1].videos.push({
      id: 'v-decide',
      name: '待审初稿.mp4',
      createdAt: '2026-12-21T03:02:00.000Z',
      review: {
        status: 'submitted',
        submittedAt: '2026-12-21T03:03:00.000Z',
        submittedBy: { id: 'u-editor', name: '小王' },
      },
    })

    const popped = reconcileNotificationState(init.state, deriveNotifications(data), currentUser)
    assert.equal(popped.activeToasts.length, 2)

    // 第一条撤回提审，第二条被阿杰退回修改
    delete data.stages[0].videos[0].review
    data.stages[1].videos[0].review = {
      status: 'changes_requested',
      submittedAt: '2026-12-21T03:03:00.000Z',
      submittedBy: { id: 'u-editor', name: '小王' },
      decidedAt: '2026-12-21T03:20:00.000Z',
      decidedBy: { id: 'u-reviewer', name: '阿杰' },
      reason: '片尾口播漏了一句',
      rework: { state: 'open', ownerId: 'u-editor', dueDate: '2026-12-22', duePeriod: 'am' },
    }

    const afterProcess = reconcileNotificationState(popped.state, deriveNotifications(data), currentUser)
    assert.equal(afterProcess.activeToasts.length, 1, '已撤回和已被审核的旧待审 Toast 必须自动清除')
    assert.equal(afterProcess.activeToasts[0].type, 'changes_requested')
    assert.equal(afterProcess.activeToasts[0].deadlineLabel, '12/22 上午')

    // 当小王已上传新片重提（rework.state 变为 resubmitted）后，旧退回提醒也自动退场，换新提审提醒
    data.stages[1].videos[0].review.rework.state = 'resubmitted'
    data.stages[1].videos[0].review.rework.resubmittedVideoId = 'v-decide-v2'
    data.stages[1].videos.push({
      id: 'v-decide-v2',
      name: '待审初稿-v2.mp4',
      createdAt: '2026-12-21T04:00:00.000Z',
      review: {
        status: 'submitted',
        submittedAt: '2026-12-21T04:01:00.000Z',
        submittedBy: { id: 'u-editor', name: '小王' },
      },
    })

    const afterResubmit = reconcileNotificationState(afterProcess.state, deriveNotifications(data), currentUser)
    assert.equal(afterResubmit.activeToasts.length, 1)
    assert.equal(afterResubmit.activeToasts[0].videoId, 'v-decide-v2')
    assert.equal(afterResubmit.activeToasts[0].type, 'submitted')
  })

  await t.test('3. 通知中心筛选（全部/未读/待处理）、单条已读、全部已读、关闭持久化与多账号隔离', () => {
    const storage = createMemoryStorage()
    const userA = { id: 'u-huangbai', name: '黄白' }
    const userB = { id: 'u-reviewer', name: '阿杰' }

    const data = makeBaseData()
    const baseInit = reconcileNotificationState(emptyNotificationState(), deriveNotifications(data), userA)
    saveNotificationState(userA.id, baseInit.state, storage)

    // 新增：小王提审 1 条、阿杰退回 1 条、黄白自己通过 1 条
    data.stages[0].videos.push({
      id: 'v1',
      name: '粗剪v1.mp4',
      createdAt: '2026-12-21T05:00:00.000Z',
      review: {
        status: 'submitted',
        submittedAt: '2026-12-21T05:01:00.000Z',
        submittedBy: { id: 'u-editor', name: '小王' },
      },
    })
    data.stages[1].videos.push(
      {
        id: 'v2',
        name: '初稿v1.mp4',
        createdAt: '2026-12-21T05:02:00.000Z',
        review: {
          status: 'changes_requested',
          submittedAt: '2026-12-21T04:50:00.000Z',
          submittedBy: { id: 'u-editor', name: '小王' },
          decidedAt: '2026-12-21T05:05:00.000Z',
          decidedBy: { id: 'u-reviewer', name: '阿杰' },
          reason: '需要补字幕高亮',
          rework: { state: 'open', ownerId: 'u-editor', dueDate: '2026-12-24', duePeriod: 'pm' },
        },
      },
      {
        id: 'v3',
        name: '初稿v2.mp4',
        createdAt: '2026-12-21T05:08:00.000Z',
        review: {
          status: 'approved',
          submittedAt: '2026-12-21T05:06:00.000Z',
          submittedBy: { id: 'u-editor', name: '小王' },
          decidedAt: '2026-12-21T05:10:00.000Z',
          decidedBy: { id: 'u-huangbai', name: '黄白' },
        },
      }
    )

    const list = deriveNotifications(data)
    const syncedA = reconcileNotificationState(loadNotificationState(userA.id, storage), list, userA)
    saveNotificationState(userA.id, syncedA.state, storage)

    // 黄白自己操作的 v3 通过在「全部」中可见（G1 平级透明），但不给自己弹常驻 Toast、也不算自己的未读
    assert.ok(list.some(item => item.videoId === 'v3' && item.type === 'approved'))
    assert.equal(syncedA.activeToasts.length, 2)
    assert.equal(countUnreadNotifications(list, syncedA.state.readKeys, userA), 2)
    assert.equal(countPendingNotifications(list), 2)
    assert.equal(filterNotifications(list, 'unread', syncedA.state.readKeys, userA).length, 2)
    assert.equal(filterNotifications(list, 'pending', syncedA.state.readKeys, userA).length, 2)

    // 关闭其中一条 Toast（点「知道了」）并模拟刷新页面：已关掉的不重复弹出，未关掉的保留，且未读里仍可查到
    const targetDismissKey = syncedA.activeToasts[0].key
    const afterDismiss = dismissToastNotification(syncedA.state, targetDismissKey)
    saveNotificationState(userA.id, afterDismiss, storage)

    const afterReload = reconcileNotificationState(loadNotificationState(userA.id, storage), list, userA)
    assert.equal(afterReload.activeToasts.length, 1, '刷新页面后已关闭的 Toast 绝不重复弹出，未关闭的继续保留')
    assert.notEqual(afterReload.activeToasts[0].key, targetDismissKey)
    assert.equal(countUnreadNotifications(list, afterReload.state.readKeys, userA), 2, '仅关闭浮窗不丢失通知中心未读记录')

    // 单条标为已读
    const afterSingleRead = markNotificationRead(afterReload.state, targetDismissKey)
    assert.equal(countUnreadNotifications(list, afterSingleRead.readKeys, userA), 1)

    // 全部已读 + 清空所有常驻 Toast
    const afterAllRead = markAllNotificationsRead(afterSingleRead, list)
    saveNotificationState(userA.id, afterAllRead, storage)
    assert.equal(countUnreadNotifications(list, afterAllRead.readKeys, userA), 0)
    assert.equal(afterAllRead.activeToastKeys.length, 0)

    // 切换到另一成员 userB 时，userA 的已读状态不影响 userB
    const loadedB = loadNotificationState(userB.id, storage)
    assert.equal(loadedB.initialized, false)
    const syncedB = reconcileNotificationState(loadedB, list, userB)
    // 对阿杰而言，小王提审的 v1 仍为未读待处理（阿杰自己退回的 v2 不算阿杰本人的未读）
    assert.equal(countUnreadNotifications(list, syncedB.state.readKeys, userB), 1)

    // 批量「全部知道了」测试
    const fakeWithToasts = { ...syncedA.state, activeToastKeys: syncedA.activeToasts.map(i => i.key) }
    const dismissedAll = dismissAllToastNotifications(fakeWithToasts)
    assert.equal(dismissedAll.activeToastKeys.length, 0)
  })
})

function productionData() {
  const data = makeBaseData()
  data.projects = [data.projects[0]]
  data.stages = data.stages.slice(0, 2)
  data.stages[1].projectId = 'p1'
  data.projects[0].ownerIds = ['u-huangbai']
  data.projects[0].workflow = { steps: {}, returns: [] }
  return data
}

test('粗剪和精剪只提醒最新上传，提审后替换提醒，通过沿用原通知并显示下一步', () => {
  const data = productionData()
  const [user, editor, reviewer] = data.members
  const list = () => deriveNotifications(data, { currentUser: user, canViewStudio: true })
  const baseline = reconcileNotificationState(emptyNotificationState(), list(), user)
  const rough = { id: 'v1', name: '口播.mp4', createdAt: '2026-12-28T08:01:00Z', uploadedBy: editor }
  data.stages[0].videos.push({ ...rough, id: 'old', createdAt: '2026-12-28T08:00:00Z' }, rough)
  const uploaded = reconcileNotificationState(baseline.state, list(), user)
  assert.deepEqual(uploaded.activeToasts.map(item => item.type), ['uploaded'])
  assert.equal(uploaded.activeToasts[0].studioStep, 'production')
  assert.equal(uploaded.activeToasts[0].productionStep, 'aroll')
  assert.match(uploaded.activeToasts[0].videoName, /第 2 版/)
  assert.equal(deriveNotifications(data, { currentUser: reviewer, canViewStudio: true }).length, 0)
  data.stages[0].reviewerId = reviewer.id
  assert.equal(deriveNotifications(data, { currentUser: reviewer, canViewStudio: true }).length, 1)
  assert.equal(deriveNotifications(data, { currentUser: user, canViewStudio: false }).length, 0)
  rough.review = { status: 'submitted', submittedAt: '2026-12-28T08:02:00Z', submittedBy: editor }
  const submitted = reconcileNotificationState(uploaded.state, list(), user)
  assert.deepEqual(submitted.activeToasts.map(item => item.type), ['submitted'])
  Object.assign(rough.review, { status: 'approved', decidedAt: '2026-12-28T08:03:00Z', decidedBy: reviewer })
  const approved = reconcileNotificationState(submitted.state, list(), user)
  assert.deepEqual(approved.activeToasts.map(item => item.type), ['approved'])
  assert.equal(approved.activeToasts[0].videoId, 'v1')
  assert.equal(approved.activeToasts[0].studioStep, 'production')
  assert.match(approved.activeToasts[0].nextNote, /精剪/)
  assert.equal(deriveNotifications(data, { currentUser: user, canViewStudio: false })[0].nextNote, undefined)
  const fine = { id: 'v2', name: '精剪.mp4', createdAt: '2026-12-28T08:04:00Z', uploadedBy: editor }
  data.stages[1].videos.push(fine)
  assert.match(list()[0].title, /精剪/)
  fine.review = { status: 'approved', decidedAt: '2026-12-28T08:05:00Z', decidedBy: reviewer }
  assert.match(list()[0].nextNote, /封面/)
  data.projects[0].workflow.steps.cover = { status: 'done' }
  assert.match(list()[0].nextNote, /发布/)
})

test('回传与步骤确认只提醒相关人员，内容不含摘要或链接，本人操作不计未读，改回草稿清除确认提醒', () => {
  const data = productionData()
  const [owner, editor, reviewer] = data.members
  const list = currentUser => deriveNotifications(data, { currentUser, canViewStudio: true })
  const initial = reconcileNotificationState(emptyNotificationState(), list(owner), owner)
  const flow = data.projects[0].workflow
  flow.returns.push({
    id: 'r1', stepKey: 'outline', title: '大纲成果', summary: '私密摘要', link: 'https://example.com/private',
    actorName: editor.name, at: '2026-12-28T08:00:00Z',
  })
  flow.steps.outline = { ownerId: editor.id, status: 'done', confirmedBy: editor.name, confirmedAt: '2026-12-28T08:01:00Z' }
  assert.equal(list(reviewer).length, 0)
  flow.steps.script = { ownerId: reviewer.id }
  assert.deepEqual(list(reviewer).map(item => item.type), ['confirmed'])
  assert.equal(deriveNotifications(data, { currentUser: owner, canViewStudio: false }).length, 0)
  assert.equal(deriveNotifications(data).length, 0)
  const notifications = list(owner)
  assert.doesNotMatch(JSON.stringify(notifications), /私密摘要|example.com/)
  assert.deepEqual(notifications.map(item => item.type), ['confirmed', 'returned'])
  assert.ok(notifications.every(item => item.studioStep === 'production' && !item.videoAvailable))
  assert.match(notifications[0].nextNote, /脚本/)
  assert.equal(countUnreadNotifications(list(editor), [], editor), 0)
  assert.equal(reconcileNotificationState(initial.state, list(editor), editor).activeToasts.length, 0)
  const active = reconcileNotificationState(initial.state, notifications, owner)
  assert.equal(active.newlyArrived.length, 2)
  flow.steps.outline.status = 'draft'
  const updated = reconcileNotificationState(active.state, list(owner), owner)
  assert.deepEqual(updated.activeToasts.map(item => item.type), ['returned'])
  assert.equal(updated.newlyArrived.length, 0)
})

test('已有账号升级时静默接收旧回传，同轮新提审正常提醒，撤回提审不重新提示上传', () => {
  const data = productionData()
  const [user, editor] = data.members
  const storage = createMemoryStorage()
  const list = () => deriveNotifications(data, { currentUser: user, canViewStudio: true })
  const old = { ...emptyNotificationState(), initialized: true }
  delete old.productionInitialized
  data.projects[0].workflow.returns.push({ id: 'old', stepKey: 'script', at: '2026-12-27T08:00:00Z' })
  const video = {
    id: 'v', createdAt: '2026-12-27T08:05:00Z', uploadedBy: editor,
    review: { status: 'submitted', submittedAt: '2026-12-27T08:06:00Z', submittedBy: editor },
  }
  data.stages[0].videos.push(video)
  const first = reconcileNotificationState(old, list(), user)
  assert.deepEqual(first.activeToasts.map(item => item.type), ['submitted'])
  assert.equal(countUnreadNotifications(list(), first.state.readKeys, user), 1)
  saveNotificationState(user.id, first.state, storage)
  delete video.review
  data.projects[0].workflow.returns.push({ id: 'new', stepKey: 'cover', at: '2026-12-28T08:00:00Z' })
  const after = reconcileNotificationState(loadNotificationState(user.id, storage), list(), user)
  assert.deepEqual(after.newlyArrived.map(item => item.key), ['returned:p1:new'])
  assert.equal(countUnreadNotifications(list(), after.state.readKeys, user), 1)
  const revoked = reconcileNotificationState(after.state, [], user, false)
  const restored = reconcileNotificationState(revoked.state, list(), user, true)
  assert.equal(restored.activeToasts.length, 0)
})

test('生产记录超过 500 条时，首次登录、轮询和刷新均不重复弹出历史动态', () => {
  const data = productionData()
  const [user] = data.members
  const storage = createMemoryStorage()
  const returns = data.projects[0].workflow.returns
  for (let i = 0; i < 550; i++) {
    returns.push({ id: String(i), stepKey: 'topic', at: new Date(60000 * i).toISOString() })
  }
  const list = () => deriveNotifications(data, { currentUser: user, canViewStudio: true })
  const init = reconcileNotificationState(emptyNotificationState(), list(), user)
  assert.equal(countUnreadNotifications(list(), init.state.readKeys, user), 0)
  assert.equal(reconcileNotificationState(init.state, list(), user).changed, false)
  saveNotificationState(user.id, init.state, storage)
  returns.push({ id: 'fresh', stepKey: 'topic', at: '2026-12-29T08:00:00Z' })
  const next = reconcileNotificationState(loadNotificationState(user.id, storage), list(), user)
  assert.deepEqual(next.activeToasts.map(item => item.key), ['returned:p1:fresh'])
  assert.equal(countUnreadNotifications(list(), next.state.readKeys, user), 1)
  const read = markAllNotificationsRead(next.state, list())
  assert.equal(countUnreadNotifications(list(), read.readKeys, user), 0)
})

test('自审静默，全员提审后进入终审只提醒指定超管，本人提交也有独立终审待办', () => {
  const data = makeBaseData()
  const admin = { ...data.members[0], isSuperAdmin: true }
  const author = data.members[1]
  const peer = data.members[2]
  const video = { id: 'v-team', name: '实测.mp4', uploadedBy: author, selfReviews: [] }
  data.stages[0].videos.push(video)
  const list = user => deriveNotifications(data, user).filter(item => item.videoId === video.id)
  const baseline = reconcileNotificationState(emptyNotificationState(), [], peer).state
  for (let round = 1; round <= 2; round++) {
    video.selfReviews.push({ by: author })
    assert.deepEqual(list(peer), [])
    assert.deepEqual(list(admin), [])
  }
  video.review = { status: 'submitted', submittedAt: '2026-12-31T03:00:00Z', submittedBy: author }
  const legacyKey = list(peer)[0].key
  video.review.phase = 'team'
  assert.equal(list(peer)[0].key, legacyKey)
  const team = reconcileNotificationState(baseline, list(peer), peer)
  assert.equal(team.activeToasts.length, 1)
  assert.equal(team.activeToasts[0].statusLabel, '全员审片')
  const adminSeen = markNotificationRead(reconcileNotificationState(baseline, list(admin), admin).state, legacyKey)

  Object.assign(video.review, {
    phase: 'final', finalReviewerId: admin.id, finalSubmittedAt: '2026-12-31T04:00:00Z', finalSubmittedBy: author,
  })
  assert.deepEqual(list(peer), [])
  assert.deepEqual(list(author), [])
  assert.deepEqual(list({ ...peer, isSuperAdmin: true }), [])
  assert.deepEqual(list({ ...admin, isSuperAdmin: false }), [])
  assert.deepEqual(reconcileNotificationState(team.state, list(peer), peer).activeToasts, [])
  const final = reconcileNotificationState(adminSeen, list(admin), admin)
  assert.equal(final.newlyArrived.length, 1)
  assert.equal(final.newlyArrived[0].type, 'final')
  assert.equal(final.newlyArrived[0].timestamp, video.review.finalSubmittedAt)
  assert.equal(final.newlyArrived[0].projectId, 'p1')
  assert.equal(final.newlyArrived[0].stageId, 's1')

  video.review.finalSubmittedBy = video.review.submittedBy = admin
  assert.equal(countUnreadNotifications(list(admin), [], admin), 1)
  assert.equal(reconcileNotificationState(baseline, list(admin), admin).activeToasts.length, 1)
  Object.assign(video.review, {
    status: 'changes_requested', decidedBy: admin, decidedAt: '2026-12-31T04:30:00Z',
    rework: { state: 'open', ownerId: author.id },
  })
  assert.equal(list(admin).find(item => item.isPending).statusLabel, '团队待改')
  assert.equal(list(author).find(item => item.isPending).statusLabel, '待我修改')
  delete video.review.rework
  Object.assign(video.review, { status: 'approved', decidedBy: admin, decidedAt: '2026-12-31T05:00:00Z' })
  assert.equal(countPendingNotifications(list(admin)), 0)
  assert.deepEqual(reconcileNotificationState(final.state, list(admin), admin).activeToasts, [])
})

test('生产通知与终审并用，撤回不重复提示上传，通过只提醒一次且保留两个跳转目标', () => {
  const data = productionData()
  const [owner, author, reviewer] = data.members
  const admin = { ...owner, isSuperAdmin: true }
  const list = currentUser => deriveNotifications(data, { currentUser, canViewStudio: true })
  const initial = reconcileNotificationState(emptyNotificationState(), list(admin), admin)
  const video = {
    id: 'v-final', createdAt: '2026-12-31T03:00:00Z', uploadedBy: author,
    selfReviews: [{ by: author }, { by: author }],
    review: {
      status: 'submitted', phase: 'final', submittedBy: author, submittedAt: '2026-12-31T03:10:00Z',
      finalReviewerId: admin.id, finalSubmittedBy: author, finalSubmittedAt: '2026-12-31T03:15:00Z',
    },
  }
  data.stages[1].videos.push(video)
  const final = reconcileNotificationState(initial.state, list(admin), admin)
  assert.deepEqual(final.activeToasts.map(item => item.type), ['final'])
  assert.deepEqual(list({ ...owner, isSuperAdmin: false }), [])
  const review = video.review
  delete video.review
  const withdrawn = reconcileNotificationState(final.state, list(admin), admin)
  assert.deepEqual(withdrawn.activeToasts, [])
  assert.equal(countUnreadNotifications(list(admin), withdrawn.state.readKeys, admin), 0)

  const otherAdmin = { ...reviewer, isSuperAdmin: true }
  video.review = {
    ...review, finalReviewerId: otherAdmin.id,
    submittedAt: '2026-12-31T03:30:00Z', finalSubmittedAt: '2026-12-31T03:45:00Z',
  }
  assert.deepEqual(list(admin), [])
  assert.deepEqual(list(otherAdmin).map(item => item.type), ['final'])
  Object.assign(video.review, { status: 'approved', decidedBy: otherAdmin, decidedAt: '2026-12-31T04:00:00Z' })
  const approved = reconcileNotificationState(withdrawn.state, list(admin), admin)
  assert.deepEqual(approved.newlyArrived.map(item => item.type), ['approved'])
  const [item] = approved.activeToasts
  assert.equal(item.videoId, video.id)
  assert.equal(item.productionStep, 'fine')
  assert.equal(item.studioStep, 'production')
  assert.equal(countUnreadNotifications(list(admin), approved.state.readKeys, admin), 1)
  assert.deepEqual(reconcileNotificationState(approved.state, list(admin), admin).newlyArrived, [])
})
