import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

test('海外巡航 QA 专项离线回归（P0 #1-3 / P1 #4-14 / P2 #15-16）：运维状态机、脱敏、去重、封面重试与保留 ID 校验', async t => {
  const tempDir = await mkdtemp(join(tmpdir(), 'workbench-overseas-qa-'))
  process.env.WORKBENCH_DATA = tempDir
  process.env.VF_DISABLE_ASYNC_ENRICH = '1'
  process.env.VF_AUTOMATION_API_KEY = 'vf-qa-offline-key'

  const origFetch = globalThis.fetch
  const coverFetches = []
  const mockCoverFetch = async (url, opts) => {
    const u = String(url)
    coverFetches.push([u, opts?.headers?.Referer || ''])
    if (u.includes('expired')) return new Response('', { status: 403 })
    return new Response(Buffer.concat([Buffer.from('ffd8ff', 'hex'), Buffer.alloc(580)]), { status: 200 })
  }

  const { api } = await import('../server.mjs')
  const { setCoverFetchImplForTests } = await import('../topic-parser.mjs')
  setCoverFetchImplForTests(mockCoverFetch)
  const m = await import('../ops-monitor.mjs')
  const { matchesTopicSourceChannel } = await import('../src/topic-week.js')

  const server = createServer(api)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  let cookie = ''

  t.after(async () => {
    setCoverFetchImplForTests(null)
    globalThis.fetch = origFetch
    delete process.env.VF_AUTOMATION_API_KEY
    delete process.env.VF_DISABLE_ASYNC_ENRICH
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
    await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})
  })

  async function req(action, input = {}, machine = false) {
    const isGet = action.startsWith('?')
    const res = await origFetch(`${base}/api/workbench${isGet ? action : ''}`, {
      method: isGet ? 'GET' : 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(machine ? { 'X-VF-Automation-Key': process.env.VF_AUTOMATION_API_KEY } : (cookie ? { Cookie: cookie } : {})),
      },
      ...(isGet ? {} : { body: JSON.stringify({ action, input }) }),
    })
    if (!machine && res.headers.has('set-cookie')) {
      cookie = res.headers.get('set-cookie').split(';')[0]
    }
    const json = await res.json().catch(() => ({}))
    return { status: res.status, ok: res.ok, data: json }
  }

  const reg = await req('account.register', { name: '黄白', email: 'qa-offline@example.org', password: 'testpassword123' })
  assert.equal(reg.status, 200)

  // 1. P1 #4: 严格布尔与整数校验（字符串 "false" 与小数 3.9 在严格校验下拒绝，在队列覆盖中正确转换与限幅）
  assert.throws(() => m.normalizeWeeklyHotConfig({ overseas: { autoBookmark: 'false' } }, undefined, true), /布尔值/)
  assert.throws(() => m.normalizeWeeklyHotConfig({ overseas: { feedStepsPerPlatform: 3.9 } }, undefined, true), /整数/)

  // 纯海外平台且通用关键词为空可正常保存，且支持空数组 xSearchKeywords=[]
  const savedCfg = await req('topics.saveWeeklyHotConfig', {
    platforms: ['x', 'tiktok', 'instagram'],
    keywords: [],
    enabled: true,
    overseas: { autoBookmark: false, feedStepsPerPlatform: 5, xSearchKeywords: [] },
  })
  assert.equal(savedCfg.status, 200)
  assert.deepEqual(savedCfg.data.config.platforms, ['x', 'tiktok', 'instagram'])
  assert.deepEqual(savedCfg.data.config.keywords, [])
  assert.deepEqual(savedCfg.data.config.overseas, {
    autoBookmark: false,
    skipThemeFilter: false,
    feedStepsPerPlatform: 5,
    xSearchKeywords: [],
  })

  // 2. P0 #3: 多层嵌套 JSON 与 Cookie name/value 数组敏感凭据（auth_token / ct0 / ds_user_id / csrftoken）结构化递归脱敏
  const rawSecrets = {
    auth_token: 'QATEST_ONE',
    ct0: 'QATEST_TWO',
    ds_user_id: 'QATEST_THREE',
    csrftoken: 'QATEST_FOUR',
  }
  for (const [idx, errPayload] of [
    JSON.stringify(rawSecrets),
    JSON.stringify({ outerMsg: JSON.stringify(rawSecrets) }),
    JSON.stringify({ cookies: [{ name: 'auth_token', value: 'QATEST_COOKIE_VAL' }, { key: 'ct0', value: 'QATEST_CT0_VAL' }] }),
  ].entries()) {
    await req('ops.reportJobRun', {
      runId: `qa-json-sanitize-${idx}`,
      status: 'failed',
      error: errPayload,
    }, true)
    const monSan = (await req('?opsMonitor=1')).data
    const sanRunStr = JSON.stringify(monSan.runs.find(r => r.runId === `qa-json-sanitize-${idx}`))
    assert.deepEqual(sanRunStr.match(/QATEST_\w+/g) || [], [], `leak in case ${idx}: ${sanRunStr}`)
  }
  await req('ops.acknowledgeErrors', { all: true })

  // 3. P1 #9 & #10: B站 blocked 红点计入 + 连续掉线指纹稳定（checkedAt 推进不导致消红后复亮）+ 恢复先置为待检测 (idle)
  const t0 = Date.parse('2026-12-24T10:00:00Z')
  await req('ops.workerHeartbeat', {
    xAccount: { status: 'offline', checkedAt: new Date(t0).toISOString() },
    tiktokAccount: 'ok',
    instagramAccount: 'ok',
    bilibiliAccount: 'blocked',
    claimNext: false,
  }, true)
  let mon = (await req('?opsMonitor=1')).data
  assert.equal(mon.unresolvedErrorCount, 2) // X offline + Bilibili blocked
  assert.equal(mon.platforms.find(p => p.platform === 'bilibili').lamp, 'red')

  // 确认 X 掉线告警后，1 小时后再次发来连续 offline 心跳（checkedAt 更新），同一故障不应重复亮红点
  await req('ops.acknowledgeErrors', { runId: m.X_OFFLINE_RUN_ID })
  await req('ops.workerHeartbeat', {
    xAccount: { status: 'offline', checkedAt: new Date(t0 + 3600_000).toISOString() },
    claimNext: false,
  }, true)
  mon = (await req('?opsMonitor=1')).data
  assert.equal(mon.xAccountAlert.unresolved, false)
  assert.equal(mon.unresolvedErrorCount, 1) // 仅剩未确认的 Bilibili blocked

  // 点击恢复 X 与 B站：状态先变为待检测 (idle)，并通过轻量 accountResets 通道唤醒节点清除本地挂起状态（同时防旧 blockedAt 覆盖）
  await req('ops.manageQueue', { operation: 'resetPlatformAccount', platform: 'x' })
  const resetBili = await req('ops.manageQueue', { operation: 'resetPlatformAccount', platform: 'bilibili' })
  assert.equal(resetBili.data.unresolvedErrorCount, 0)
  assert.equal(resetBili.data.xAccountAlert.status, 'idle')
  assert.equal(resetBili.data.bilibiliAccountAlert.status, 'idle')
  // 若节点发回早于 resetRequestedAt 的旧本地 blockedAt，服务端必须拒绝旧状态回滚覆盖
  await req('ops.workerHeartbeat', {
    xAccount: { status: 'blocked', blockedAt: new Date(t0).toISOString(), reason: '节点未同步的旧本地缓存' },
    claimNext: false,
  }, true)
  assert.equal((await req('?opsMonitor=1')).data.xAccountAlert.status, 'idle')

  // 4. P0 #1 & P1 #4, #6, #7: 平台产生新拦截（blockedAt 晚于 resetRequestedAt）后拒绝续领；队列覆盖参数净化；混合报错不降级；子进程 idle 心跳不误判中断；取消终态保护
  await new Promise(r => setTimeout(r, 15))
  const freshBlockMs = Date.now()
  await req('ops.workerHeartbeat', {
    xAccount: { status: 'blocked', blockedAt: new Date(freshBlockMs).toISOString(), reason: 'X 验证弹窗' },
    claimNext: false,
  }, true)
  const enqX = await req('ops.enqueueTask', {
    kind: 'overseas_feed',
    platforms: ['x'],
    overseas: { autoBookmark: 'false', feedStepsPerPlatform: 100, xSearchKeywords: 'AI', unknown: 'drop' },
  })
  assert.equal(enqX.status, 200)
  assert.deepEqual(enqX.data.task.overseas, {
    autoBookmark: false,
    skipThemeFilter: false,
    feedStepsPerPlatform: 60,
    xSearchKeywords: ['AI'],
  })

  // X 处于 blocked 期间，单 X 任务挂起不派发；混合单 ['x', 'instagram'] 自动剔除被拦的 X 仅派发 ['instagram']
  const hbWhileBlocked = await req('ops.workerHeartbeat', { instagramAccount: 'ok', claimNext: true }, true)
  assert.equal(hbWhileBlocked.data.claimedTask, null)
  const enqMixedBlocked = (await req('ops.enqueueTask', { kind: 'overseas_feed', platforms: ['x', 'instagram'] })).data.task
  const claimedMixed = (await req('ops.workerHeartbeat', { claimNext: true }, true)).data.claimedTask
  assert.equal(claimedMixed.id, enqMixedBlocked.id)
  assert.deepEqual(claimedMixed.platforms, ['instagram'])
  assert.deepEqual(claimedMixed.skippedBlockedPlatforms, ['x'])
  await req('ops.manageQueue', { operation: 'cancel', taskId: claimedMixed.id })
  // 取消后立即点重试（处于 queued 尚未领单），旧执行器的迟到 succeeded 回报绝不能把重试单改成 succeeded
  await req('ops.manageQueue', { operation: 'retry', taskId: claimedMixed.id })
  const lateAfterRetry = await req('ops.updateWorkerTask', {
    taskId: claimedMixed.id,
    attemptId: claimedMixed.attemptId,
    status: 'succeeded',
  }, true)
  assert.equal(lateAfterRetry.data.task.status, 'queued')
  await req('ops.manageQueue', { operation: 'cancel', taskId: claimedMixed.id })

  // 点击恢复 X 后在未收到核验 ok 前属于 pendingVerification，仍不得派发 X 任务
  await req('ops.manageQueue', { operation: 'resetPlatformAccount', platform: 'x' })
  const hbPendingVerify = await req('ops.workerHeartbeat', { claimNext: true }, true)
  assert.equal(hbPendingVerify.data.claimedTask, null)

  // 子进程意外退出 1 且未提前写运行记录时，updateWorkerTask(failed) 必须自动补齐运行记录并使告警数 +1
  const enqCrash = (await req('ops.enqueueTask', { kind: 'overseas_feed', platforms: ['instagram'] })).data.task
  const claimedCrash = (await req('ops.workerHeartbeat', { claimNext: true }, true)).data.claimedTask
  assert.equal(claimedCrash.id, enqCrash.id)
  const beforeCrashAlerts = (await req('?opsMonitor=1')).data.unresolvedErrorCount
  await req('ops.updateWorkerTask', {
    taskId: enqCrash.id,
    attemptId: claimedCrash.attemptId,
    linkedRunId: enqCrash.id,
    status: 'failed',
    error: 'unexpected exit 1',
  }, true)
  assert.equal((await req('?opsMonitor=1')).data.unresolvedErrorCount, beforeCrashAlerts + 1)
  await req('ops.acknowledgeErrors', { all: true })

  // 解除 X 挂起（仅认可明确 verifiedAt + 匹配 resetRequestId 且晚于 resetRequestedAt，普通 checkedAt 或缺少 resetRequestId 均不解锁）后正常领单，验证运行期间收到 claimNext=false 的状态同步心跳不会把任务误标为中断
  const xResetReqId = (hbPendingVerify.data.accountResets || []).find(r => r.platform === 'x')?.requestId
  assert.ok(xResetReqId, 'resetPlatformAccount must issue resetRequestId')
  await new Promise(r => setTimeout(r, 15))
  const xUnlockIso = new Date().toISOString()
  await req('ops.workerHeartbeat', { xAccount: { status: 'ok', checkedAt: xUnlockIso }, claimNext: false }, true)
  assert.equal((await req('?opsMonitor=1')).data.worker.xAccount.pendingVerification, true)
  await req('ops.workerHeartbeat', { xAccount: { status: 'ok', verifiedAt: xUnlockIso }, claimNext: false }, true)
  assert.equal((await req('?opsMonitor=1')).data.worker.xAccount.pendingVerification, true)
  await req('ops.workerHeartbeat', { xAccount: { status: 'ok', verifiedAt: xUnlockIso, resetRequestId: xResetReqId }, claimNext: false }, true)
  const claimed1 = (await req('ops.workerHeartbeat', { claimNext: true }, true)).data.claimedTask
  assert.equal(claimed1.id, enqX.data.task.id)
  await req('ops.workerHeartbeat', { state: 'idle', claimNext: false }, true)
  mon = (await req('?opsMonitor=1')).data
  assert.equal(mon.queue.tasks.find(tk => tk.id === claimed1.id).status, 'running')
  const fin1 = await req('ops.updateWorkerTask', { taskId: claimed1.id, attemptId: claimed1.attemptId, status: 'succeeded' }, true)
  assert.equal(fin1.data.task.status, 'succeeded')

  // 运行中取消后，迟到的 succeeded 回报（无论带原 attemptId 还是省略 attemptId）均不得覆盖 canceled 终态
  const enqCancel = (await req('ops.enqueueTask', { kind: 'overseas_feed', platforms: ['tiktok'] })).data.task
  const claimedCancel = (await req('ops.workerHeartbeat', { claimNext: true }, true)).data.claimedTask
  await req('ops.manageQueue', { operation: 'cancel', taskId: enqCancel.id })
  const lateDone = await req('ops.updateWorkerTask', { taskId: enqCancel.id, attemptId: claimedCancel.attemptId, status: 'succeeded' }, true)
  assert.equal(lateDone.data.task.status, 'canceled')
  assert.equal(lateDone.data.canceled, true)

  // 小红书单号切换与 Instagram 拦截混报时绝不降级为 succeeded，且同一 taskId 不重复生成 qfail-* 记录
  const enqMix = (await req('ops.enqueueTask', { kind: 'weekly_hot', platforms: ['xiaohongshu', 'instagram'], keywords: ['AI'] })).data.task
  const claimedMix = (await req('ops.workerHeartbeat', { claimNext: true }, true)).data.claimedTask
  await req('ops.reportJobRun', {
    runId: enqMix.id,
    attemptId: claimedMix.attemptId,
    triggerSource: 'manual',
    platforms: ['xiaohongshu', 'instagram'],
    status: 'blocked',
    error: '[xiaohongshu:default] 验证；[instagram] 登录验证',
  }, true)
  const mixFail = await req('ops.updateWorkerTask', {
    taskId: enqMix.id,
    attemptId: claimedMix.attemptId,
    linkedRunId: enqMix.id,
    status: 'failed',
    error: '[xiaohongshu:default] 验证；[instagram] 登录验证',
    xhsAccounts: { default: { status: 'blocked' }, 'xhs-backup': { status: 'ok' } },
  }, true)
  assert.equal(mixFail.data.task.status, 'failed')
  mon = (await req('?opsMonitor=1')).data
  assert.equal(mon.runs.some(r => r.runId === `qfail-${enqMix.id}`), false)
  assert.equal(mon.runs.find(r => r.runId === enqMix.id).triggerSource, 'manual')

  // 5. P1 #13: 使用系统保留 runId 导入时先拦截返回 400，绝不写入半截数据
  const beforeCount = (await req('?topics=1')).data.items.length
  const reservedTry = await req('topics.importWeeklyHot', {
    runId: 'x_account:offline',
    items: [{
      platform: 'x',
      url: 'https://x.com/creator/status/1999999999999999991',
      title: '不应被写入的保留ID条目',
      author: 'creator',
      likes: 9999,
    }],
  }, true)
  assert.equal(reservedTry.status, 400)
  assert.equal((await req('?topics=1')).data.items.length, beforeCount)

  // 6. P1 #11, #12 & P2 #15, #16: 跨域名/无作者URL去重、已藏升级、字符串 "false"、本人账号边界、URL域名优先防绕门槛、未知赞/过期帖拦截、封面403重试
  await req('topics.saveWeeklyHotConfig', {
    platforms: ['xiaohongshu', 'douyin', 'bilibili', 'x', 'tiktok', 'instagram'],
    keywords: ['AI'],
    enabled: true,
    thresholds: {
      minLikes: { xiaohongshu: 1000, douyin: 5000, bilibili: 2000, x: 500, tiktok: 5000, instagram: 2000 },
      publishWindowDays: 7,
      maxItemsPerKeyword: 10,
      maxItemsPerRun: 50,
      enforceMinLikes: true,
    },
  })

  const xId = '1234567890123456789'
  const ttId = '7212345678901234567'
  const igCode = 'Abc0C_-56'

  const baseImp = await req('topics.importWeeklyHot', {
    runId: 'qa-base-01',
    items: [
      { platform: 'twitter', url: `https://x.com/homeuser/status/${xId}?s=20`, title: 'X AI Video', author: 'homeuser', likes: 2000, bookmarked: 'false', captureMode: 'weekly_search' },
      { platform: 'tiktok', url: `https://www.tiktok.com/video/${ttId}?lang=en`, title: 'TT No Handle', author: '', likes: 9000, bookmarked: false, captureMode: 'feed_scroll' },
      { platform: 'ig', url: `https://www.instagram.com/u.n/reels/${igCode}/?igshid=01`, title: 'IG Expired Cover', author: 'un', likes: 5000, bookmarked: false, captureMode: 'feed_scroll', thumbnail: 'https://s.cdninstagram.com/expired.jpg' },
    ],
  }, true)
  assert.equal(baseImp.data.added, 3)

  await new Promise(r => setTimeout(r, 120))
  let topicItems = (await req('?topics=1')).data.items
  const xCard1 = topicItems.find(i => i.sourcePostId === `x:${xId}`)
  const igCard1 = topicItems.find(i => i.sourcePostId === `instagram:${igCode}`)
  assert.equal(Boolean(xCard1.sourceBookmarked), false, 'string "false" must not set sourceBookmarked')
  assert.equal(Boolean(igCard1.hasThumb), false, '403 cover must not set hasThumb')
  assert.equal(igCard1.parseStatus, 'partial', '403 cover must stay partial until persisted')
  assert.equal(matchesTopicSourceChannel(xCard1, 'overseas_hot'), true)
  assert.equal(matchesTopicSourceChannel(xCard1, 'overseas_feed'), false)
  assert.equal(matchesTopicSourceChannel(igCard1, 'overseas_feed'), true)

  // 重复导入：变体域名去重 + bookmarked 升级为 true + 补齐新封面 URL 重试持久化为 done
  const dupImp = await req('topics.importWeeklyHot', {
    runId: 'qa-dupe-02',
    items: [
      { url: `https://mobile.twitter.com/homeuser/status/${xId}?utm_source=xyz`, likes: 2000, bookmarked: true },
      { url: `https://www.tiktok.com/@realcreator/video/${ttId}`, author: 'realcreator', likes: 9000, bookmarked: true },
      { url: `https://www.instagram.com/p/${igCode}/`, likes: 5000, bookmarked: true, thumbnail: 'https://s.cdninstagram.com/fresh.jpg' },
    ],
  }, true)
  assert.equal(dupImp.data.added, 0)
  assert.equal(dupImp.data.duplicates, 3)

  await new Promise(r => setTimeout(r, 150))
  topicItems = (await req('?topics=1')).data.items
  const igCard2 = topicItems.find(i => i.sourcePostId === `instagram:${igCode}`)
  const ttCard2 = topicItems.find(i => i.sourcePostId === `tiktok:${ttId}`)
  assert.equal(igCard2.sourceBookmarked, true)
  assert.equal(igCard2.hasThumb, true)
  assert.equal(igCard2.parseStatus, 'done')
  assert.match(ttCard2.url, /\/@realcreator\/video\//)
  assert.ok(coverFetches.some(([u, ref]) => u.includes('fresh.jpg') && ref === 'https://www.instagram.com/'))

  // 边界过滤校验：伪造 platform:'x' 或 sourcePostId:'x:...' 配 TikTok 低赞链接、未知赞/hidden赞拦截、8天前过期帖拦截、同批短链补号去重、已收录再传1赞达标数0、10张大图批量入库
  const eightDaysAgo = new Date(Date.now() + 8 * 3600_000 - 8 * 86400_000).toISOString().slice(0, 10)
  const edgeImp = await req('topics.importWeeklyHot', {
    runId: 'qa-edge-03',
    items: [
      { platform: 'x', url: 'https://www.tiktok.com/@spoof/video/7399999999999999001', title: 'Spoof Platform', author: 'spoof', likes: 1500 },
      { platform: 'tiktok', sourcePostId: 'x:7399999999999999099', url: 'https://www.tiktok.com/@spoof2/video/7399999999999999099', title: 'Spoof SourcePostId Prefix', author: 'spoof2', likes: 600 },
      { platform: 'tiktok', url: 'https://www.tiktok.com/@unk/video/7399999999999999002', title: 'Null Likes', author: 'unk', likes: null },
      { platform: 'instagram', url: 'https://www.instagram.com/reel/HiddenLk99/', title: 'Hidden Likes', author: 'unk', likes: 'hidden' },
      { platform: 'x', url: 'https://x.com/oldx/status/1899999999999999088', title: '8 Days Old X', author: 'oldx', likes: 2000, publishedAt: eightDaysAgo },
      { url: 'https://x.com/huangbai_/status/1899999999999999004', title: 'Own X in URL', author: '', likes: 9999 },
      { url: 'https://www.instagram.com/reel/OwnIg999/', title: 'Own IG with @', author: 'other', authorId: '@HuangBai_', likes: 9999 },
      { url: 'https://www.bilibili.com/video/BV12Abc3DEFG/', title: 'Unrelated Bilibili Same Pinyin', author: 'huangbai', authorId: '88888888', likes: 6000 },
    ],
  }, true)
  assert.equal(edgeImp.data.added, 1, 'only unrelated Bilibili UP should be added')
  assert.equal(edgeImp.data.skipped, 7)

  // 同批任意顺序（短链无号->长链->短链补号）与跨批再发原短链均必须合并为 1 张卡并持久化短链别名；已收录 X 再传 1 赞时 aboveThreshold 必须为 0
  const shortBatch = await req('topics.importWeeklyHot', {
    runId: 'qa-short-merge-04',
    items: [
      { platform: 'tiktok', url: 'https://vm.tiktok.com/ZMshort99/', title: 'Short 1', author: 'u', likes: 8000 },
      { platform: 'tiktok', url: 'https://www.tiktok.com/@u/video/7488888888888888111', title: 'Long 2', author: 'u', likes: 8200 },
      { platform: 'tiktok', url: 'https://vm.tiktok.com/ZMshort99/', postId: '7488888888888888111', title: 'Short Filled 3', author: 'u', likes: 8100 },
    ],
  }, true)
  assert.equal(shortBatch.data.added, 1)
  assert.equal(shortBatch.data.duplicates, 2)
  const shortLater = await req('topics.importWeeklyHot', {
    runId: 'qa-short-later-04b',
    items: [{ platform: 'tiktok', url: 'https://vm.tiktok.com/ZMshort99/', title: 'Short Again', author: 'u', likes: 8300 }],
  }, true)
  assert.equal(shortLater.data.added, 0)
  assert.equal(shortLater.data.duplicates, 1)

  // Round 3 P0 #1/#2/#3 & P1 #9: 取消并清理后拒写、缺 attemptId 拒写、已结单后拒重复写、旧回报零副作用不解锁不续领、旧时间戳 ok 不解锁待核验、分批入库统计不倍增
  await new Promise(r => setTimeout(r, 15))
  const r3Task = (await req('ops.enqueueTask', { kind: 'overseas_feed', platforms: ['x'] })).data.task
  const r3Claim = (await req('ops.workerHeartbeat', { xAccount: { status: 'ok', verifiedAt: new Date().toISOString() }, claimNext: true }, true)).data.claimedTask
  assert.equal(r3Claim.id, r3Task.id)
  // 缺少 attemptId 时拒绝写库与结单
  const noAttWrite = await req('topics.importWeeklyHot', {
    runId: r3Task.id,
    items: [{ platform: 'x', url: 'https://x.com/u/status/1977777777777777001', title: 'No Attempt', author: 'u', likes: 1500 }],
  }, true)
  assert.equal(noAttWrite.status, 409)
  const noAttUpd = await req('ops.updateWorkerTask', { taskId: r3Task.id, status: 'succeeded' }, true)
  assert.equal(noAttUpd.data.ignoredTerminalUpdate, true)
  assert.equal(noAttUpd.data.task.status, 'running')
  // 分批提交（首批发 platformLogs 10，后续发 accumulateBatch + 空 platformLogs）统计必须精确为 10 而非倍增
  await req('topics.importWeeklyHot', {
    runId: r3Task.id,
    attemptId: r3Claim.attemptId,
    platformLogs: [{ platform: 'x', keyword: '刷流推荐', status: 'ok', found: 10, kept: 10 }],
    items: [{ platform: 'x', url: 'https://x.com/u/status/1977777777777777002', title: 'Batch 1', author: 'u', likes: 1500 }],
  }, true)
  await req('topics.importWeeklyHot', {
    runId: r3Task.id,
    attemptId: r3Claim.attemptId,
    accumulateBatch: true,
    batchId: `${r3Task.id}:b1`,
    platformLogs: [],
    items: [{ platform: 'x', url: 'https://x.com/u/status/1977777777777777003', title: 'Batch 2', author: 'u', likes: 1600 }],
  }, true)
  const r3RunStats = (await req('?opsMonitor=1')).data.runs.find(r => r.runId === r3Task.id).stats
  assert.equal(r3RunStats.found, 10)
  assert.equal(r3RunStats.aboveThreshold, 10)
  assert.equal(r3RunStats.added, 2)
  // 合法结单后，同 attemptId 再次写库必须被拒绝
  const okFin = await req('ops.updateWorkerTask', { taskId: r3Task.id, attemptId: r3Claim.attemptId, status: 'succeeded' }, true)
  assert.equal(okFin.data.task.status, 'succeeded')
  const afterSuccessWrite = await req('topics.importWeeklyHot', {
    runId: r3Task.id,
    attemptId: r3Claim.attemptId,
    items: [{ platform: 'x', url: 'https://x.com/u/status/1977777777777777004', title: 'After Success', author: 'u', likes: 1700 }],
  }, true)
  assert.equal(afterSuccessWrite.status, 409)
  // 清理已结束后（clearFinished），被清理的 qtask-* 仍必须拒绝迟到写入，且迟到 updateWorkerTask 不得污染平台状态或续领新单
  await req('ops.manageQueue', { operation: 'clearFinished' })
  const afterClearWrite = await req('topics.importWeeklyHot', {
    runId: r3Task.id,
    attemptId: r3Claim.attemptId,
    items: [{ platform: 'x', url: 'https://x.com/u/status/1977777777777777005', title: 'After Clear', author: 'u', likes: 1800 }],
  }, true)
  assert.equal(afterClearWrite.status, 409)
  await new Promise(r => setTimeout(r, 15))
  const blockIso = new Date().toISOString()
  await req('ops.workerHeartbeat', { xAccount: { status: 'blocked', blockedAt: blockIso }, claimNext: false }, true)
  const queuedWhileBlocked = (await req('ops.enqueueTask', { kind: 'overseas_feed', platforms: ['x'] })).data.task
  const staleTerminal = await req('ops.updateWorkerTask', {
    taskId: r3Task.id,
    attemptId: r3Claim.attemptId,
    status: 'succeeded',
    claimNext: true,
    xAccount: { status: 'ok', checkedAt: new Date(Date.now() - 60_000).toISOString() },
  }, true)
  assert.equal(staleTerminal.data.ignoredTerminalUpdate, true)
  assert.equal(staleTerminal.data.nextTask, null)
  assert.equal((await req('?opsMonitor=1')).data.worker.xAccount.status, 'blocked')
  // 点恢复进入待核验后，带早于 resetRequestedAt 的旧 ok 时间戳绝不能解锁派单
  await new Promise(r => setTimeout(r, 15))
  await req('ops.manageQueue', { operation: 'resetPlatformAccount', platform: 'x' })
  const staleOkHb = await req('ops.workerHeartbeat', {
    claimNext: true,
    xAccount: { status: 'ok', checkedAt: blockIso },
  }, true)
  assert.equal(staleOkHb.data.worker.xAccount.pendingVerification, true)
  assert.equal(staleOkHb.data.claimedTask, null)
  // P0 #5: 客户端伪造 pendingVerification=false、错槽 checkedAt、核验失败后的中间时段旧 checkedAt 均严禁解锁
  const spoofHb = await req('ops.workerHeartbeat', {
    claimNext: true,
    xAccount: { status: 'ok', checkedAt: new Date(Date.now() + 2000).toISOString(), pendingVerification: false },
  }, true)
  assert.equal(spoofHb.data.worker.xAccount.pendingVerification, true)
  assert.equal(spoofHb.data.claimedTask, null)
  const wrongSlotHb = await req('ops.workerHeartbeat', {
    claimNext: true,
    xAccount: { status: 'ok', verifiedAt: new Date(Date.now() + 3000).toISOString(), slot: 'xhs-backup' },
  }, true)
  assert.equal(wrongSlotHb.data.worker.xAccount.pendingVerification, true)
  assert.equal(wrongSlotHb.data.claimedTask, null)
  const verifyFailIso = new Date(Date.now() + 4000).toISOString()
  await req('ops.workerHeartbeat', {
    claimNext: false,
    xAccount: { status: 'blocked', blockedAt: blockIso, verifyFailedAt: verifyFailIso, reason: '仍未登录' },
  }, true)
  const midStaleOk = await req('ops.workerHeartbeat', {
    claimNext: true,
    xAccount: { status: 'ok', checkedAt: new Date(Date.parse(blockIso) + 500).toISOString() },
  }, true)
  assert.equal(midStaleOk.data.worker.xAccount.status, 'blocked')
  assert.equal(midStaleOk.data.claimedTask, null)
  // P2 #11: 已取消任务写库返回明确 TASK_ATTEMPT_INACTIVE 错误码
  assert.equal(afterClearWrite.data.code, 'TASK_ATTEMPT_INACTIVE')
  await req('ops.manageQueue', { operation: 'cancel', taskId: queuedWhileBlocked.id })
  await req('ops.acknowledgeErrors', { all: true })

  // P0 #1 & P1 #10: 已定题/立项保护的人工短链选题在长链+短链补号合并时必须 100% 保留原 ID、选题分类、描述、评论与项目关联，且后续手工再贴短链命中别名去重
  const manualShort = await req('topics.add', {
    url: 'https://vm.tiktok.com/ZMProtected99/',
    category: '选题',
    title: '手工立项定题卡',
    description: '人工整理的完整拆解描述与实操镜头节奏分析',
    recommendation: '这段演示可用于解释完整视频剪辑与合成方法',
  })
  assert.equal(manualShort.status, 200)
  const protectedId = manualShort.data.collectedId
  await req('topics.comment', { id: protectedId, text: '保留这条关键评论' })
  await req('topics.importWeeklyHot', {
    runId: 'qa-prot-long-01',
    items: [{
      platform: 'tiktok',
      url: 'https://www.tiktok.com/@creator/video/7399999999999999901',
      postId: '7399999999999999901',
      title: '自动抓取长链参考',
      author: 'creator',
      likes: 18000,
    }],
  }, true)
  const mergeJoin = await req('topics.importWeeklyHot', {
    runId: 'qa-prot-join-02',
    items: [{
      platform: 'tiktok',
      url: 'https://vm.tiktok.com/ZMProtected99/',
      postId: '7399999999999999901',
      title: '短链补号',
      author: 'creator',
      likes: 18000,
    }],
  }, true)
  assert.equal(mergeJoin.data.added, 0)
  assert.equal(mergeJoin.data.duplicates, 1)
  const afterMergeTopics = (await req('?topics=1')).data.items
  const preservedTopic = afterMergeTopics.find(t => t.id === protectedId)
  assert.ok(preservedTopic, '受保护人工定题卡原始 ID 必须保留')
  assert.equal(preservedTopic.category, '选题')
  assert.equal(preservedTopic.title, '手工立项定题卡')
  assert.equal(preservedTopic.description, '人工整理的完整拆解描述与实操镜头节奏分析')
  assert.equal(preservedTopic.comments.length, 1)
  assert.ok(preservedTopic.aliasUrls.includes('https://vm.tiktok.com/ZMProtected99/'))
  const manualReaddShort = await req('topics.add', {
    url: 'https://vm.tiktok.com/ZMProtected99/',
    category: '参考',
    recommendation: '二次手工补充这段视频的分镜拆解与参考价值说明',
  })
  assert.equal(manualReaddShort.status, 200)
  assert.equal(manualReaddShort.data.duplicate, true)
  assert.equal(manualReaddShort.data.collectedId, protectedId)

  // P1 #8: 首批幂等重发不虚增 duplicates、同批号异内容写前 409 拦截、以及跨重试按 attemptId 隔离单次与累计统计
  const idemFirst = await req('topics.importWeeklyHot', {
    runId: 'qa-batch-idem-01',
    platformLogs: [{ platform: 'x', status: 'ok', found: 2, aboveThreshold: 2 }],
    items: [{ platform: 'x', url: 'https://x.com/creator/status/1966666666666666001', title: 'Idem 1', author: 'creator', likes: 2200 }],
  }, true)
  assert.equal(idemFirst.data.added, 1)
  const idemRepeatFirst = await req('topics.importWeeklyHot', {
    runId: 'qa-batch-idem-01',
    platformLogs: [{ platform: 'x', status: 'ok', found: 2, aboveThreshold: 2 }],
    items: [{ platform: 'x', url: 'https://x.com/creator/status/1966666666666666001', title: 'Idem 1', author: 'creator', likes: 2200 }],
  }, true)
  assert.equal(idemRepeatFirst.data.added, 0)
  assert.equal(idemRepeatFirst.data.duplicates, 0)
  const idemConflict = await req('topics.importWeeklyHot', {
    runId: 'qa-batch-idem-01',
    batchId: 'qa-batch-idem-01:b0',
    platformLogs: [{ platform: 'x', status: 'ok', found: 2, aboveThreshold: 2 }],
    items: [{ platform: 'x', url: 'https://x.com/creator/status/1966666666666666002', title: 'Changed Content', author: 'creator', likes: 2200 }],
  }, true)
  assert.equal(idemConflict.status, 409)
  assert.equal(idemConflict.data.code, 'BATCH_CONTENT_CONFLICT')
  assert.equal((await req('?topics=1')).data.items.some(t => t.url.endsWith('1966666666666666002')), false)
  // 仅修改收藏标记也属于异内容，严禁误判为原样幂等重放
  const idemBookmarkChanged = await req('topics.importWeeklyHot', {
    runId: 'qa-batch-idem-01',
    batchId: 'qa-batch-idem-01:b0',
    platformLogs: [{ platform: 'x', status: 'ok', found: 2, aboveThreshold: 2 }],
    items: [{ platform: 'x', url: 'https://x.com/creator/status/1966666666666666001', title: 'Idem 1', author: 'creator', likes: 2200, bookmarked: true, newlyBookmarked: true }],
  }, true)
  assert.equal(idemBookmarkChanged.status, 409)
  assert.equal(idemBookmarkChanged.data.code, 'BATCH_CONTENT_CONFLICT')

  // Round 5 P0 #5 & P2 #10: 带 100KB Base64 封面的并发同批号异内容请求必须严格单笔写库、另一笔 409 零写库；无平台日志多批明细自动累加
  const smallCover = 'data:image/jpeg;base64,' + Buffer.concat([Buffer.from('ffd8ff', 'hex'), Buffer.alloc(100_000)]).toString('base64')
  const raceRes = await Promise.all([1, 2].map(k => req('topics.importWeeklyHot', {
    runId: 'qa-race-cover-01',
    batchId: 'b0',
    items: [{ platform: 'x', url: `https://x.com/creator/status/195555555555555500${k}`, title: `Race ${k}`, author: 'creator', likes: 3000, thumbnail: smallCover }],
  }, true)))
  assert.deepEqual(raceRes.map(r => r.status).sort(), [200, 409])
  assert.equal((await req('?topics=1')).data.items.filter(t => t.weeklyHotRunId === 'qa-race-cover-01').length, 1)
  await req('topics.importWeeklyHot', {
    runId: 'qa-race-cover-01',
    batchId: 'b1',
    accumulateBatch: true,
    items: [{ platform: 'x', url: 'https://x.com/creator/status/1955555555555555003', title: 'Race Follow', author: 'creator', likes: 3100 }],
  }, true)
  const raceRun = (await req('?opsMonitor=1')).data.runs.find(r => r.runId === 'qa-race-cover-01')
  assert.equal(raceRun.stats.added, 2)
  assert.equal(raceRun.platformResults[0].found, 2)
  assert.equal(raceRun.platformResults[0].aboveThreshold, 2)

  // Round 5 P0 #1: 自动收录参考卡经人工编辑（updateTopic）或被其他选题 referenceTopicIds 引用后，短链补号合并必须保护原 ID 与全部人工编辑字段
  await req('topics.importWeeklyHot', {
    runId: 'qa-edited-short-01',
    items: [{ platform: 'tiktok', url: 'https://vm.tiktok.com/ZMEditedRef01/', title: '初始短链', author: 'creator', likes: 9000 }],
  }, true)
  const autoShortCard = (await req('?topics=1')).data.items.find(t => t.url === 'https://vm.tiktok.com/ZMEditedRef01/')
  await req('topics.update', {
    id: autoShortCard.id,
    title: '人工精修标题',
    longDescription: '人工补充的镜头拆解长描述',
    tags: ['节奏', '反差'],
    meetingNote: '周会重点参考',
  })
  const refHolder = await req('topics.add', {
    url: 'https://x.com/creator/status/1944444444444444001',
    category: '选题',
    title: '引用其他参考的选题',
    description: '测试选题间 referenceTopicIds 反向引用完整性保护',
  })
  await req('topics.update', { id: refHolder.data.collectedId, referenceTopicIds: [autoShortCard.id] })
  await req('topics.importWeeklyHot', {
    runId: 'qa-edited-long-02',
    items: [{ platform: 'tiktok', url: 'https://www.tiktok.com/@creator/video/7344444444444444001', postId: '7344444444444444001', title: '长链自动卡', author: 'creator', likes: 9000 }],
  }, true)
  await req('topics.importWeeklyHot', {
    runId: 'qa-edited-join-03',
    items: [{ platform: 'tiktok', url: 'https://vm.tiktok.com/ZMEditedRef01/', postId: '7344444444444444001', title: '短链补号', author: 'creator', likes: 9000 }],
  }, true)
  const afterEditedTopics = (await req('?topics=1')).data.items
  const keptEdited = afterEditedTopics.find(t => t.id === autoShortCard.id)
  assert.ok(keptEdited, '人工编辑并被引用过的自动参考卡原始 ID 必须保留')
  assert.equal(keptEdited.title, '人工精修标题')
  assert.equal(keptEdited.longDescription, '人工补充的镜头拆解长描述')
  assert.deepEqual(keptEdited.tags, ['节奏', '反差'])
  assert.equal(keptEdited.meetingNote, '周会重点参考')
  const keptHolder = afterEditedTopics.find(t => t.id === refHolder.data.collectedId)
  assert.ok(keptHolder.referenceTopicIds.every(rid => afterEditedTopics.some(t => t.id === rid)))

  await req('topics.importWeeklyHot', {
    runId: 'qa-dup-lowlike-05',
    items: [{ platform: 'x', url: `https://x.com/homeuser/status/${xId}`, likes: 1 }],
  }, true)
  const lowLikeRun = (await req('?opsMonitor=1')).data.runs.find(r => r.runId === 'qa-dup-lowlike-05')
  assert.equal(lowLikeRun.stats.aboveThreshold, 0)

  // 10 张 180KB Base64 内嵌封面（~2.4MB 请求体）一次性入库成功
  const bigImg = 'data:image/jpeg;base64,' + Buffer.concat([Buffer.from('ffd8ff', 'hex'), Buffer.alloc(180_000 - 3)]).toString('base64')
  const tenCovers = await req('topics.importWeeklyHot', {
    runId: 'qa-10-covers-06',
    items: Array.from({ length: 10 }, (_, idx) => ({
      platform: 'x',
      url: `https://x.com/creator/status/19888888888888880${String(idx).padStart(2, '0')}`,
      title: `Big Cover ${idx}`,
      author: 'creator',
      likes: 1600,
      thumbnail: bigImg,
    })),
  }, true)
  assert.equal(tenCovers.status, 200)
  assert.equal(tenCovers.data.added, 10)

  // 抖音链接参数含 x.com 不得错分为海外
  assert.equal(
    matchesTopicSourceChannel({
      topicSource: 'weekly_hot',
      sourcePlatform: 'douyin',
      url: `https://www.douyin.com/video/${ttId}?next=https://x.com/u/status/${xId}`,
    }, 'overseas_hot'),
    false,
  )
  assert.equal(
    matchesTopicSourceChannel({
      topicSource: 'weekly_hot',
      url: 'https://youtu.be/abcdefghijk',
    }, 'overseas_hot'),
    true,
  )
})

test('Mac mini Python 巡航执行器与守护脚本零网络隔离沙箱校验（无明文降级、风控熔断、总额度与书签配额、SQLite WAL 快照）', async () => {
  const pyCheck = `
import ast, argparse, contextlib, io, json, os, random, sqlite3, sys, tempfile, types
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

repo = Path.cwd()
worker_src = (repo / "scripts" / "vf-macmini-worker.py").read_text(encoding="utf-8")
scraper_src = (repo / "scripts" / "vf_macmini_scraper.py").read_text(encoding="utf-8")
collector_src = (repo / "scripts" / "vf_overseas_collector.py").read_text(encoding="utf-8")

# 1. P0 #3: 静态断言两个脚本均已彻底移除 curl 命令行传密钥与 http://118.196.95.140 明文降级
assert "/usr/bin/curl" not in worker_src and "/usr/bin/curl" not in scraper_src
assert "118.196.95.140" not in worker_src and "118.196.95.140" not in scraper_src

# 2. P1 #10: SQLite Cookies WAL 快照实时感知会话删除且精确匹配域名后缀（拒绝 faketiktok.com）
sys.path.insert(0, str(repo / "scripts"))
import vf_overseas_collector as col
assert col._host_matches_domain(".tiktok.com", "tiktok.com") is True
assert col._host_matches_domain("www.tiktok.com", "tiktok.com") is True
assert col._host_matches_domain("faketiktok.com", "tiktok.com") is False

with tempfile.TemporaryDirectory() as home_tmp:
    old_home = os.environ.get("HOME")
    os.environ["HOME"] = home_tmp
    try:
        prof = Path(home_tmp) / "Library" / "Application Support" / "Citro Labs" / "Ego Lite" / "Default"
        prof.mkdir(parents=True)
        db_p = prof / "Cookies"
        con = sqlite3.connect(str(db_p))
        con.execute("PRAGMA journal_mode=WAL")
        con.execute("CREATE TABLE cookies (host_key TEXT, name TEXT, expires_utc INTEGER)")
        future_exp = int((1999999999 + 11644473600) * 1_000_000)
        con.execute("INSERT INTO cookies VALUES ('.tiktok.com', 'sessionid', ?)", (future_exp,))
        con.execute("INSERT INTO cookies VALUES ('faketiktok.com', 'sessionid', ?)", (future_exp,))
        con.commit()
        assert col.snapshot_slot_cookie_presence("default")["tiktok"] is True
        # 删除真实 .tiktok.com 会话，仅留 faketiktok.com（不 close 连接保留在 WAL 中），快照应立即读到 False
        con.execute("DELETE FROM cookies WHERE host_key = '.tiktok.com'")
        con.commit()
        assert col.snapshot_slot_cookie_presence("default")["tiktok"] is False
        con.close()
    finally:
        if old_home is not None:
            os.environ["HOME"] = old_home

# 3. 开启审计钩子阻断任何真实子进程或网络套接字，离线驱动 vf_macmini_scraper.main()
def select_func(src, fname, name):
    tree = ast.parse(src)
    tree.body = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == name]
    return compile(tree, fname, "exec")

def audit_guard(event, args):
    if event in ("subprocess.Popen", "os.system", "socket.connect", "socket.getaddrinfo"):
        raise AssertionError(f"forbidden side effect in offline test: {event}")

sys.addaudithook(audit_guard)

compiled_bqw = select_func(collector_src, "vf_overseas_collector.py", "build_x_weekly_queries")
compiled_main = select_func(scraper_src, "vf_macmini_scraper.py", "main")

def run_isolated(platforms, responder, limit=50, prev=None, ingest_fail=False, dry=False, upd_resp=None, ingest_resp=None):
    with tempfile.TemporaryDirectory() as tmp:
        api_calls, browser_calls, closed_spaces = [], [], []
        states = dict(prev or {})
        def post(base, key, action, data):
            api_calls.append((action, data))
            if ingest_fail and action == "simIngest":
                raise RuntimeError("simulated ingest failure")
            if action == "simIngest":
                if ingest_resp is not None:
                    return ingest_resp(data) if callable(ingest_resp) else ingest_resp
                return {"ok": True, "runId": data.get("runId", "qtask-qa-1"), "added": len(data.get("items", [])), "duplicates": 0, "skipped": 0}
            if action == "ops.updateWorkerTask":
                if upd_resp is not None:
                    return upd_resp
                return {"ok": True, "task": {"id": data.get("taskId", "qtask-qa-1"), "status": "running", "attemptId": data.get("attemptId", "")}}
            return {"ok": True}
        def mocked_ego(server, cfg):
            browser_calls.append(cfg)
            return responder(cfg)
        env = {
            "VF_TASK_JSON": json.dumps({"id": "qtask-qa-1", "triggerSource": "schedule", "platforms": platforms, "thresholds": {"maxItemsPerRun": limit}}),
            "VF_WORKBENCH_URL": "https://work.huangbai.online",
            "VF_AUTOMATION_API_KEY": "fake-key",
            "VF_TASK_ID": "qtask-qa-1",
            "VF_INGEST_ACTION": "simIngest",
            "VF_YOUTUBE_KNOWN_IDS_FILE": str(Path(tmp) / "youtube-known-ids.cache"),
        }
        sys.argv = ["vf_macmini_scraper.py"] + (["--dry-run"] if dry else [])
        scope = dict(
            argparse=argparse, json=json, timedelta=timedelta, datetime=datetime, random=random,
            SH_TZ=ZoneInfo("Asia/Shanghai"), sys=sys, os=types.SimpleNamespace(environ=env),
            time=types.SimpleNamespace(sleep=lambda x: None, time=lambda: 1700000000),
            Path=Path, RUNS_DIR=Path(tmp), BACKUP_EGO_SERVER="none", XHS_ACCOUNT_SLOTS=[],
            load_xhs_slot_state=lambda: {}, load_platform_state=lambda: states,
            update_platform_state=lambda k, v: states.update({k: v}),
            post_workbench=post, resolve_douyin_ego_slot=lambda *a: "noop",
            ensure_egolite_slot_running=lambda *a: "default",
            resolve_overseas_ego_slot=lambda *a: "default",
            run_overseas_ego=mocked_ego, close_overseas_space=lambda name: (closed_spaces.append(name) or True),
            close_ego_space=lambda name: None,
            log=lambda *a: None, normalize_scraped_item=lambda raw, kw: raw,
        )
        exec(compiled_bqw, scope)
        exec(compiled_main, scope)
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            rc = scope["main"]()
        run_log = json.loads(next(Path(tmp).glob("*.json")).read_text(encoding="utf-8"))
        return rc, api_calls, browser_calls, closed_spaces, states, run_log

def crash(cfg): raise RuntimeError("simulated browser crash")
def ok(cfg): return {"scanned": 3, "bookmarkedCount": 2, "items": [{"sourcePostId": f"{cfg['platform']}:{cfg.get('mode','feed')}:1"}]}
def block_with_pre(cfg): return {"blocked": True, "scanned": 2, "items": [{"sourcePostId": "instagram:pre-block-1"}]}

# Instagram 全崩溃必须返回非 0 (rc=1)
assert run_isolated(["instagram"], crash)[0] == 1
# X 首页刷流崩溃必须返回非 0 (rc=1) 且不得把 x 状态标为 ok
rc_xf, _, _, _, st_xf, _ = run_isolated(["x"], lambda c: crash(c) if c.get("mode") == "feed" else ok(c))
assert rc_xf == 1 and st_xf.get("x", {}).get("status") != "ok"
# 单次总上限 limit=1 时，抓够 1 条后不得继续打开后续平台
rc_lim, _, b_lim, _, _, log_lim = run_isolated(["x", "tiktok", "instagram"], ok, limit=1)
assert rc_lim == 0 and log_lim["count"] == 1 and len(b_lim) == 1
# 已处于 blocked 的平台必须前置熔断跳过，0 次浏览器调用，返回 42
rc_blk, _, b_blk, _, _, _ = run_isolated(["instagram"], ok, prev={"instagram": {"status": "blocked", "reason": "验证码"}})
assert rc_blk == 42 and len(b_blk) == 0
# 被拦前已采到的条目必须保全落盘并尝试入库，且空间只关闭一次
rc_pre, api_pre, _, closed_pre, _, log_pre = run_isolated(["instagram"], block_with_pre)
assert rc_pre == 42 and log_pre["count"] == 1 and len(closed_pre) == 1
assert any(a == "simIngest" and len(d["items"]) == 1 for a, d in api_pre)
# 入库接口报错时仍必须继续上报 workerHeartbeat 风控状态与 reportJobRun 告警，返回 3
rc_ing, api_ing, _, _, _, _ = run_isolated(
    ["tiktok", "instagram"],
    lambda c: ok(c) if c["platform"] == "tiktok" else block_with_pre(c),
    ingest_fail=True,
)
assert rc_ing == 3
assert any(a == "ops.workerHeartbeat" and d.get("instagramAccount", {}).get("status") == "blocked" for a, d in api_ing)
assert any(a == "ops.reportJobRun" and d.get("runId") == "qtask-qa-1" and d.get("triggerSource") == "schedule" for a, d in api_ing)
# X 多词检索 + 刷流整轮共享 4 次书签预算，递减至 0 后自动关闭 autoBookmark
_, _, b_xbm, _, _, _ = run_isolated(["x"], ok)
budgets = [c.get("bookmarkBudget") for c in b_xbm]
assert budgets == [4, 2, 0, 0] and b_xbm[2]["autoBookmark"] is False and b_xbm[3]["autoBookmark"] is False
# dry-run 模式强制关闭原站收藏
_, _, b_dry, _, _, _ = run_isolated(["x"], ok, dry=True)
assert all(c["autoBookmark"] is False for c in b_dry)
# P0 #6 & P1 #5 / #7: 进度回执为空 200 / ok=False / 未知状态 unknown / 大小写错状态 Running / 错配任务号时，qtask-* 必须 0 次浏览器调用且非 0 退出 (rc=1)
for bad_upd in [
    {},
    {"ok": False},
    {"task": {"id": "other-qtask", "status": "running"}},
    {"ok": True, "task": {"id": "qtask-qa-1", "status": "unknown", "attemptId": ""}},
    {"ok": True, "task": {"id": "qtask-qa-1", "status": "Running", "attemptId": ""}},
]:
    rc_bad, _, b_bad, _, _, _ = run_isolated(["instagram"], ok, upd_resp=bad_upd)
    assert rc_bad == 1 and len(b_bad) == 0
# Round 7 P1 #2 & Round 8 P1 #4: 入库空响应、ok=False、超报/少报计数、重复批非零增量、越界/重复下标均立即退出 (rc=3) 并补报 failed
for bad_ing in [
    {},
    {"ok": False},
    {"ok": True, "runId": "wrong-id", "added": 1, "duplicates": 0, "skipped": 0},
    {"ok": True, "runId": "qtask-qa-1", "added": 2, "duplicates": 0, "skipped": 0},
    {"ok": True, "runId": "qtask-qa-1", "added": 0, "duplicates": 0, "skipped": 0},
    {"ok": True, "runId": "qtask-qa-1", "duplicateBatch": True, "added": 1, "duplicates": 0, "skipped": 0},
    {"ok": True, "runId": "qtask-qa-1", "added": 1, "duplicates": 0, "skipped": 0, "addedIndices": [5]},
    {"ok": True, "runId": "qtask-qa-1", "added": 1, "duplicates": 0, "skipped": 0, "addedIndices": [0, 0]},
]:
    rc_bi, api_bi, _, _, _, log_bi = run_isolated(["instagram"], ok, ingest_resp=bad_ing)
    assert rc_bi == 3 and log_bi["ingestedCount"] == 0
    assert any(a == "ops.reportJobRun" and d.get("status") == "failed" for a, d in api_bi)
# Round 7 P2 #6 & Round 8 P2 #5: 已知终态与任务清理后的互斥/混合标志均记录真实终态与停步原因，仅明确取消时 canceled 为 True
for term_st, expect_canceled in [("canceled", True), ("failed", False), ("succeeded", False), ("queued", False)]:
    rc_ts, _, b_ts, _, _, log_ts = run_isolated(
        ["instagram"], ok,
        upd_resp={"ok": True, "ignoredTerminalUpdate": True, "canceled": True, "staleAttempt": True, "notFound": True, "task": {"id": "qtask-qa-1", "status": term_st, "attemptId": ""}},
    )
    assert rc_ts == 0 and len(b_ts) == 0 and log_ts["canceled"] is expect_canceled and log_ts["terminalStatus"] == term_st
rc_nf, _, b_nf, _, _, log_nf = run_isolated(
    ["instagram"], ok,
    upd_resp={"ok": True, "ignoredTerminalUpdate": True, "canceled": True, "staleAttempt": True, "notFound": True, "task": None},
)
assert rc_nf == 0 and len(b_nf) == 0 and log_nf["canceled"] is False and log_nf["stopReason"] == "task_not_found"
print("PY_SANDBOX_OK")
`
  const { stdout } = await execFileAsync('python3', ['-c', pyCheck], {
    cwd: process.cwd(),
    timeout: 45000,
  })
  assert.match(stdout, /PY_SANDBOX_OK/)
})

test('海外巡航 Round 6 离线回归：刷新/回收站恢复保护人工编辑与引用、单事务原子回滚、分批取消部分入库与采集时间摘要冲突', async t => {
  const tempDir = await mkdtemp(join(tmpdir(), 'workbench-overseas-r6-'))
  process.env.WORKBENCH_DATA = tempDir
  process.env.VF_DISABLE_ASYNC_ENRICH = '1'
  process.env.VF_AUTOMATION_API_KEY = 'vf-r6-offline-key'

  const { api } = await import('../server.mjs')
  const { enrichTopic, setTopicDeleted, updateTopic, addTopic, readTopics } = await import('../topics.mjs')
  const { closeDatabase } = await import('../db.mjs')
  const { DatabaseSync } = await import('node:sqlite')

  const server = createServer(api)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  let cookie = ''

  t.after(async () => {
    closeDatabase()
    delete process.env.VF_AUTOMATION_API_KEY
    delete process.env.VF_DISABLE_ASYNC_ENRICH
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
    await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})
  })

  async function req(action, input = {}, machine = false) {
    const isGet = action.startsWith('?')
    const res = await fetch(`${base}/api/workbench${isGet ? action : ''}`, {
      method: isGet ? 'GET' : 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(machine ? { 'X-VF-Automation-Key': 'vf-r6-offline-key' } : cookie ? { Cookie: cookie } : {}),
      },
      ...(isGet ? {} : { body: JSON.stringify({ action, input }) }),
    })
    if (res.headers.has('set-cookie')) cookie = res.headers.get('set-cookie').split(';')[0]
    const body = await res.json()
    return { status: res.status, body }
  }

  await req('account.register', { name: '黄白', email: 'qa-r6@example.org', password: 'testpassword123' })
  const actor = { id: 'offline-r6', name: '模拟编辑', username: 'offline-r6' }

  // 1. P0 #1: 刷新媒体与回收站恢复时，双编辑卡与选题间引用均完整保留，不误删长链卡
  for (const [idx, mode] of ['enrich', 'restore'].entries()) {
    const pid = `739999999999999990${idx}`
    const shortUrl = `https://vm.tiktok.com/R6Short${idx}/`
    const longUrl = `https://www.tiktok.com/@creator/video/${pid}`
    await req('topics.importWeeklyHot', { runId: `r6-${mode}-s`, items: [{ platform: 'tiktok', url: shortUrl, likes: 8800, title: '短链', author: 'creator' }] }, true)
    await req('topics.importWeeklyHot', { runId: `r6-${mode}-l`, items: [{ platform: 'tiktok', url: longUrl, likes: 8800, title: '长链', author: 'creator' }] }, true)
    const beforeItems = (await readTopics()).items
    const shortCard = beforeItems.find(it => it.url === shortUrl)
    const longCard = beforeItems.find(it => it.url === longUrl)
    assert.ok(shortCard && longCard)
    await updateTopic({ id: shortCard.id, title: '编辑短链', longDescription: '编辑详情短链', meetingNote: '会议短链' }, actor)
    await updateTopic({ id: longCard.id, title: '编辑长链', longDescription: '编辑详情长链', meetingNote: '会议长链' }, actor)
    const owner = await addTopic({ url: `https://x.com/abc/status/144444444444444440${idx}`, category: '选题', title: '关联选题', description: '引用长链参考卡' }, actor)
    await updateTopic({ id: owner.collectedId, referenceTopicIds: [longCard.id] }, actor)
    await req('topics.importWeeklyHot', { runId: `r6-${mode}-j`, items: [{ platform: 'tiktok', url: shortUrl, postId: pid, likes: 8800, title: '短链', author: 'creator' }] }, true)

    if (mode === 'enrich') {
      await enrichTopic({ id: longCard.id, force: true })
    } else {
      await setTopicDeleted({ id: longCard.id }, actor)
      await setTopicDeleted({ id: longCard.id, restore: true }, actor)
    }
    closeDatabase()
    const afterItems = (await readTopics()).items
    const keptShort = afterItems.find(it => it.id === shortCard.id)
    const keptLong = afterItems.find(it => it.id === longCard.id)
    assert.ok(keptShort && keptLong, `${mode} 后两张人工编辑卡均须保留`)
    assert.equal(keptLong.title, '编辑长链')
    assert.equal(keptLong.longDescription, '编辑详情长链')
    assert.equal(keptLong.meetingNote, '会议长链')
    const ownerNow = afterItems.find(it => it.id === owner.collectedId)
    assert.ok(ownerNow.referenceTopicIds.every(refId => afterItems.some(it => it.id === refId)))
  }

  // 2. P1 #3: SQLite 单事务原子回滚（ops-monitor.json 写入失败时 topics.json 同步回滚，消除故障后原样重发新增 1 且去重 0）
  const beforeCount = (await req('?topics')).body.items.length
  const txTask = (await req('ops.enqueueTask', { kind: 'overseas_feed', platforms: ['x'] })).body.task
  const txClaim = (await req('ops.workerHeartbeat', { claimNext: true, xAccount: { status: 'ok' } }, true)).body.claimedTask
  const sqlitePath = join(tempDir, 'workbench.sqlite')
  const extDb = new DatabaseSync(sqlitePath)
  extDb.exec("CREATE TRIGGER r6_abort_monitor BEFORE UPDATE ON kv_documents WHEN NEW.key='ops-monitor.json' BEGIN SELECT RAISE(ABORT,'simulated monitor write failure'); END;")
  const txPayload = {
    runId: txTask.id,
    attemptId: txClaim.attemptId,
    batchId: 'b0',
    items: [{ url: 'https://x.com/creator/status/1555555555555555501', title: 'AI film tx', platform: 'x', likes: 6200 }],
  }
  const failedTx = await req('topics.importWeeklyHot', txPayload, true)
  assert.equal(failedTx.status, 500)
  assert.equal((await req('?topics')).body.items.length, beforeCount)
  assert.equal((await req('?opsMonitor')).body.runs.some(r => r.runId === txTask.id), false)
  extDb.exec('DROP TRIGGER r6_abort_monitor')
  extDb.close()
  const replayedTx = await req('topics.importWeeklyHot', txPayload, true)
  assert.equal(replayedTx.status, 200)
  assert.equal(replayedTx.body.added, 1)
  assert.equal(replayedTx.body.duplicates, 0)
  assert.equal((await req('?topics')).body.items.length, beforeCount + 1)

  // 3. P1 #4: 分批入库中途取消保留已确认入库数，运行记录状态同步标记为 canceled_partial 且不误报红点
  await req('ops.updateWorkerTask', { taskId: txTask.id, attemptId: txClaim.attemptId, status: 'succeeded', linkedRunId: txTask.id }, true)
  const partTask = (await req('ops.enqueueTask', { kind: 'overseas_feed', platforms: ['x'] })).body.task
  const partClaim = (await req('ops.workerHeartbeat', { claimNext: true, xAccount: { status: 'ok' } }, true)).body.claimedTask
  const b0Res = await req('topics.importWeeklyHot', {
    runId: partTask.id,
    attemptId: partClaim.attemptId,
    batchId: 'b0',
    items: [{ url: 'https://x.com/creator/status/1555555555555555502', title: 'AI batch 0', platform: 'x', likes: 7100 }],
    platformLogs: [{ platform: 'x', status: 'ok', found: 2, aboveThreshold: 2 }],
  }, true)
  assert.equal(b0Res.status, 200)
  assert.equal(b0Res.body.added, 1)
  await req('ops.manageQueue', { operation: 'cancel', taskId: partTask.id })
  const b1Res = await req('topics.importWeeklyHot', {
    runId: partTask.id,
    attemptId: partClaim.attemptId,
    batchId: 'b1',
    accumulateBatch: true,
    items: [{ url: 'https://x.com/creator/status/1555555555555555503', title: 'AI batch 1', platform: 'x', likes: 7200 }],
  }, true)
  assert.equal(b1Res.status, 409)
  assert.equal(b1Res.body.code, 'TASK_ATTEMPT_INACTIVE')
  const monAfterCancel = (await req('?opsMonitor')).body
  const partRun = monAfterCancel.runs.find(r => r.runId === partTask.id)
  assert.equal(partRun?.status, 'canceled_partial')
  assert.equal(partRun?.stats?.added, 1)
  assert.equal(monAfterCancel.unresolvedErrorCount, 0)

  // 4. P1 #6: 同 batchId 修改影响入库资格的 capturedAt / finishedAt 必须返回 409 BATCH_CONTENT_CONFLICT
  const capFirst = await req('topics.importWeeklyHot', {
    runId: 'r6-digest-cap',
    batchId: 'b0',
    items: [{ url: 'https://x.com/creator/status/1555555555555555504', title: 'AI window', platform: 'x', publishedAt: '2026-12-10', capturedAt: '2026-12-23', likes: 5800 }],
  }, true)
  assert.equal(capFirst.status, 200)
  assert.equal(capFirst.body.added, 0)
  const capChanged = await req('topics.importWeeklyHot', {
    runId: 'r6-digest-cap',
    batchId: 'b0',
    items: [{ url: 'https://x.com/creator/status/1555555555555555504', title: 'AI window', platform: 'x', publishedAt: '2026-12-10', capturedAt: '2026-12-11', likes: 5800 }],
  }, true)
  assert.equal(capChanged.status, 409)
  assert.equal(capChanged.body.code, 'BATCH_CONTENT_CONFLICT')

  // 5. Round 7 P1 #3: captured_at 与 capturedAt 别名统一用于窗口判定与摘要，冲突别名明确 400 拒绝
  const aliasOk = await req('topics.importWeeklyHot', {
    runId: 'r7-alias-cap',
    batchId: 'b0',
    finishedAt: '2026-12-23',
    includeAddedKeys: true,
    items: [{ url: 'https://x.com/creator/status/1555555555555555505', title: 'AI alias', platform: 'x', publishedAt: '2026-12-10', captured_at: '2026-12-11', likes: 5800 }],
  }, true)
  assert.equal(aliasOk.status, 200)
  assert.equal(aliasOk.body.added, 1)
  assert.deepEqual(aliasOk.body.addedIndices, [0])
  const aliasSame = await req('topics.importWeeklyHot', {
    runId: 'r7-alias-cap',
    batchId: 'b0',
    finishedAt: '2026-12-23',
    items: [{ url: 'https://x.com/creator/status/1555555555555555505', title: 'AI alias', platform: 'x', publishedAt: '2026-12-10', capturedAt: '2026-12-11', likes: 5800 }],
  }, true)
  assert.equal(aliasSame.status, 200)
  assert.equal(aliasSame.body.duplicateBatch, true)
  const aliasConflict = await req('topics.importWeeklyHot', {
    runId: 'r7-alias-conflict',
    batchId: 'b0',
    items: [{ url: 'https://x.com/creator/status/1555555555555555506', title: 'AI conflict', platform: 'x', publishedAt: '2026-12-10', capturedAt: '2026-12-11', captured_at: '2026-12-23', likes: 5800 }],
  }, true)
  assert.equal(aliasConflict.status, 400)

  // 6. Round 7 P2 #4: importWeeklyHot 自动合并短链/长链时继承普通视频缓存（mediaKey / mediaStatus='ready'）且不被 cleanup 误删
  const { mkdir, writeFile } = await import('node:fs/promises')
  const { existsSync } = await import('node:fs')
  const { readJson, writeJson } = await import('../storage.mjs')
  const { cleanupTopicMedia } = await import('../topics.mjs')
  const r7Pid = '7388888888888888801'
  const r7Short = 'https://vm.tiktok.com/R7Adopt1/'
  const r7Long = `https://www.tiktok.com/@creator/video/${r7Pid}`
  await req('topics.importWeeklyHot', { runId: 'r7-adopt-s', items: [{ platform: 'tiktok', url: r7Short, likes: 9100, title: '短链缓存', author: 'creator' }] }, true)
  await req('topics.importWeeklyHot', { runId: 'r7-adopt-l', items: [{ platform: 'tiktok', url: r7Long, likes: 9100, title: '长链待合并', author: 'creator' }] }, true)
  const { data: preAdoptDb, etag: preAdoptEtag } = await readJson('topics.json', () => null, true)
  const shortRec = preAdoptDb.items.find(it => it.url === r7Short)
  const longRec = preAdoptDb.items.find(it => it.url === r7Long)
  assert.ok(shortRec && longRec)
  await mkdir(join(tempDir, 'topic-media/videos'), { recursive: true })
  const adoptMediaKey = `topic-media/videos/${shortRec.id}.mp4`
  const adoptFile = join(tempDir, adoptMediaKey)
  await writeFile(adoptFile, Buffer.from('offline mock video'))
  Object.assign(shortRec, { mediaKey: adoptMediaKey, mediaStatus: 'ready', mediaSize: 18, mediaProtected: false })
  preAdoptDb.revision++
  await writeJson('topics.json', preAdoptDb, preAdoptEtag)
  await req('topics.importWeeklyHot', { runId: 'r7-adopt-j', items: [{ platform: 'tiktok', url: r7Short, postId: r7Pid, likes: 9100, title: '短链缓存', author: 'creator' }] }, true)
  await cleanupTopicMedia()
  const postAdoptItems = (await readTopics()).items.filter(it => it.id === shortRec.id || it.id === longRec.id)
  assert.equal(postAdoptItems.length, 1)
  assert.equal(postAdoptItems[0].mediaKey, adoptMediaKey)
  assert.equal(postAdoptItems[0].mediaStatus, 'ready')
  assert.equal(existsSync(adoptFile), true)

  // 7. Round 8 P1 #2: 合卡后本地封面图安全复制到保留卡 ID 并经 cleanupTopicMedia 后仍 200 可读
  const { sendTopicThumb } = await import('../topic-parser.mjs')
  const sampleJpg = 'data:image/jpeg;base64,' + Buffer.concat([Buffer.from('ffd8ff', 'hex'), Buffer.alloc(580)]).toString('base64')
  const r8ThumbPid = '7377777777777777701'
  const r8ThumbShort = 'https://vm.tiktok.com/R8ThumbS/'
  const r8ThumbLong = `https://www.tiktok.com/@creator/video/${r8ThumbPid}`
  await req('topics.importWeeklyHot', { runId: 'r8-th-s', items: [{ platform: 'tiktok', url: r8ThumbShort, likes: 8900, title: '带图短链', author: 'creator', thumbnail: sampleJpg }] }, true)
  const r8ProtectedLong = await addTopic({ url: r8ThumbLong, category: '选题', title: '受保护长链选题', description: '合卡后必须继承短链已落盘封面图' }, actor)
  await req('topics.importWeeklyHot', { runId: 'r8-th-j', items: [{ platform: 'tiktok', url: r8ThumbShort, postId: r8ThumbPid, likes: 8900, title: '带图短链', author: 'creator' }] }, true)
  await cleanupTopicMedia()
  const mergedLongCard = (await readTopics()).items.find(it => it.id === r8ProtectedLong.collectedId)
  assert.ok(mergedLongCard?.hasThumb)
  let thumbStatus = 0
  await sendTopicThumb(mergedLongCard, { writeHead(code) { thumbStatus = code }, end() {} })
  assert.equal(thumbStatus, 200)

  // 8. Round 8 P1 #3: 库内已有短链卡时，「长链在前、补号短链在后」与「补号短链在前、长链在后」统计严格一致且保留旧 ID
  const r8OrdPid = '7377777777777777702'
  const r8OrdShort = 'https://vm.tiktok.com/R8OrdS/'
  const r8OrdLong = `https://www.tiktok.com/@creator/video/${r8OrdPid}`
  await req('topics.importWeeklyHot', { runId: 'r8-ord-seed', items: [{ platform: 'tiktok', url: r8OrdShort, likes: 8600, title: '已有短链', author: 'creator' }] }, true)
  const oldShortId = (await readTopics()).items.find(it => it.url === r8OrdShort)?.id
  const ordRes = await req('topics.importWeeklyHot', {
    runId: 'r8-ord-long-first',
    includeAddedKeys: true,
    items: [
      { platform: 'tiktok', url: r8OrdLong, likes: 8600, title: '同帖长链', author: 'creator' },
      { platform: 'x', url: 'https://x.com/creator/status/1666666666666666601', likes: 6800, title: '独立新帖', author: 'creator' },
      { platform: 'tiktok', url: r8OrdShort, postId: r8OrdPid, likes: 8600, title: '同帖补号', author: 'creator' },
    ],
  }, true)
  assert.equal(ordRes.status, 200)
  assert.equal(ordRes.body.added, 1)
  assert.equal(ordRes.body.duplicates, 2)
  assert.equal(ordRes.body.skipped, 0)
  assert.deepEqual(ordRes.body.addedIndices, [1])
  assert.ok((await readTopics()).items.some(it => it.id === oldShortId))

  // 9. Round 8 P2 #5 & #6: 清理后任务互斥标志与非法类型/不存在日历日期 400 拦截
  const absentUpd = await req('ops.updateWorkerTask', { taskId: 'qtask-never-existed', status: 'running', attemptId: 'att-1' }, true)
  assert.equal(absentUpd.body.notFound, true)
  assert.equal(absentUpd.body.canceled, false)
  assert.equal(absentUpd.body.staleAttempt, false)
  for (const badExtra of [
    { captured_at: { wrong: 1 }, capturedAt: '2026-12-11' },
    { captured_at: 1798070400000, capturedAt: '2026-12-11' },
    { capturedAt: '2026-11-31' },
  ]) {
    const badTimeRes = await req('topics.importWeeklyHot', {
      runId: 'r8-bad-time',
      items: [{ platform: 'x', url: 'https://x.com/creator/status/1666666666666666602', title: 'AI bad date', publishedAt: '2026-12-10', likes: 5800, ...badExtra }],
    }, true)
    assert.equal(badTimeRes.status, 400)
  }
})
