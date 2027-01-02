import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

async function writeSizedFile(filePath, sizeBytes) {
  await mkdir(join(filePath, '..'), { recursive: true })
  await writeFile(filePath, Buffer.alloc(sizeBytes, 0x61))
}

test('每周空间与飞书清理巡检：周日 22:00 调度、容器软链去重、剪映运行保护、白名单红线与权限边界', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'vf-weekly-space-test-'))
  const dataDir = join(rootDir, 'data')
  const fakeHome = join(rootDir, 'fake-home')
  const feishuFixturePath = join(rootDir, 'feishu-fixture.json')

  process.env.WORKBENCH_DATA = dataDir
  process.env.VF_SPACE_SCAN_ROOT = fakeHome
  process.env.VF_FEISHU_INSPECT_FIXTURE = feishuFixturePath
  process.env.VF_DISABLE_SPACE_SCHEDULER = '1'
  process.env.VF_FAKE_JIANYING_RUNNING = '0'
  process.env.VF_AUTOMATION_API_KEY = 'vf-space-test-secret'
  process.env.VF_DISABLE_ASYNC_ENRICH = '1'
  process.env.WORKBENCH_DISABLE_BUILTIN_SKILLS = '1'
  process.env.WORKBENCH_SKIP_AI_CLI = '1'

  let server = null
  t.after(async () => {
    delete process.env.VF_SPACE_SCAN_ROOT
    delete process.env.VF_FEISHU_INSPECT_FIXTURE
    delete process.env.VF_DISABLE_SPACE_SCHEDULER
    delete process.env.VF_FAKE_JIANYING_RUNNING
    delete process.env.VF_FORCE_REMOTE_SPACE_INSPECT
    delete process.env.VF_AUTOMATION_API_KEY
    delete process.env.VF_DISABLE_ASYNC_ENRICH
    delete process.env.WORKBENCH_DISABLE_BUILTIN_SKILLS
    delete process.env.WORKBENCH_SKIP_AI_CLI
    if (server) {
      server.closeAllConnections?.()
      await new Promise(resolve => server.close(resolve))
    }
    await rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})
  })

  // 1. 构造沙盒主目录：含剪映真实目录 + Containers 软链、安全缓存、活跃草稿工程、应用白名单/非白名单缓存、下载目录大体积原片
  const jyUserData = join(fakeHome, 'Movies', 'JianyingPro', 'User Data')
  const jyCacheFile = join(jyUserData, 'Cache', 'render_thumb_01.cache')
  const jyLogFile = join(jyUserData, 'VELog', 'engine.log')
  const jyActiveDraft = join(jyUserData, 'Projects', 'com.lveditor.draft', '2027新年主片', 'draft_content.json')
  const jyResourceAsset = join(jyUserData, 'Resources', 'brand_font.ttf')

  await writeSizedFile(jyCacheFile, 2 * 1024 * 1024) // 2 MB
  await writeSizedFile(jyLogFile, 1 * 1024 * 1024) // 1 MB
  await writeSizedFile(jyActiveDraft, 3 * 1024 * 1024) // 3 MB（活跃工程，严禁删除）
  await writeSizedFile(jyResourceAsset, 1 * 1024 * 1024) // 1 MB（本地素材，严禁删除）

  // 模拟 macOS 沙盒容器软链指向同一份 ~/Movies/JianyingPro
  const containerMoviesDir = join(fakeHome, 'Library', 'Containers', 'com.lemon.lvpro', 'Data', 'Movies')
  await mkdir(containerMoviesDir, { recursive: true })
  await symlink(join(fakeHome, 'Movies', 'JianyingPro'), join(containerMoviesDir, 'JianyingPro'))

  const brewSafeCache = join(fakeHome, 'Library', 'Caches', 'Homebrew', 'pkg.tar.gz')
  const customReadonlyCache = join(fakeHome, 'Library', 'Caches', 'SomeStudioPlugin', 'index.bin')
  await writeSizedFile(brewSafeCache, 2 * 1024 * 1024) // 2 MB（白名单可清）
  await writeSizedFile(customReadonlyCache, 2 * 1024 * 1024) // 2 MB（非白名单，只读保留）

  const rawFootageInDownloads = join(fakeHome, 'Downloads', 'A机位实拍原片_4K.mov')
  await writeSizedFile(rawFootageInDownloads, 12 * 1024 * 1024) // 12 MB（高于 10 MB 阈值，原片保护绝不删除）

  await writeFile(feishuFixturePath, JSON.stringify({
    authStatus: 'ok',
    statusMessage: '已只读盘点飞书账号「黄白」实时空间配额与候选瘦身清单',
    accountName: '黄白',
    openId: 'ou_test_huangbai',
    tenantQuota: {
      isExceeded: false,
      statusLabel: '组织总配额正常（未超限）',
      note: '组织总量与个人用量分开统计，绝不把个人用量当作组织总用量',
    },
    userQuota: {
      usedBytes: 10518301573,
      limitBytes: 9223372036854775807,
      usedPercent: 0,
      quotaType: 1,
    },
    bizBreakdown: [
      { key: 'ccm', label: '云文档', usedBytes: 9692961157, unlimited: true, readOnly: false, note: '可按归档或原生副本瘦身' },
      { key: 'im', label: '聊天文件', usedBytes: 149789488, unlimited: true, readOnly: true, note: '按规范不自动清理聊天文件' },
      { key: 'vc', label: '视频会议', usedBytes: 675550928, unlimited: true, readOnly: true, note: '按规范不自动清理会议文件' },
    ],
    candidates: [
      {
        token: 'filcnLargeDemo01',
        title: '历史成片粗剪备份.mp4',
        location: '我的云空间 / 2026已结项归档',
        url: 'https://hcnbsg6ttb3t.feishu.cn/file/filcnLargeDemo01',
        docType: 'file (mp4)',
        sizeBytes: 858993459,
        sizeNote: '',
        suggestedMode: '离线归档后核验原件',
        backupStatus: '待选定本地备份盘并校验 SHA-256',
        blocker: '只读盘点候选，需下载原始文件校验 SHA-256 并核查引用后再人工处理',
      },
    ],
  }), 'utf8')

  const {
    checkAndRunDueWeeklySpaceInspection,
    computeWeeklySpaceSchedule,
    DEFAULT_SPACE_INSPECTION_CONFIG,
  } = await import('../weekly-space-inspection.mjs')
  const { api } = await import('../server.mjs')

  // 2. 验证默认每周日 22:00（北京时间）调度计算与去重槽位
  assert.equal(DEFAULT_SPACE_INSPECTION_CONFIG.enabled, true)
  assert.equal(DEFAULT_SPACE_INSPECTION_CONFIG.dayOfWeek, 0)
  assert.equal(DEFAULT_SPACE_INSPECTION_CONFIG.runTime, '22:00')

  // 2027-01-03 是周日；北京时间 21:30 = UTC 13:30（尚未到点）
  const beforeSunday22 = Date.parse('2027-01-03T13:30:00.000Z')
  const schedBefore = computeWeeklySpaceSchedule(DEFAULT_SPACE_INSPECTION_CONFIG, '', beforeSunday22)
  assert.equal(schedBefore.due, false)
  assert.equal(schedBefore.label || schedBefore.scheduleLabel, '每周日 22:00')
  assert.equal(schedBefore.nextScheduledAt, '2027-01-03T14:00:00.000Z')

  // 北京时间周日 22:05 = UTC 14:05（刚到点，应触发一次且仅一次）
  const atSunday2205 = Date.parse('2027-01-03T14:05:00.000Z')
  const schedDue = computeWeeklySpaceSchedule(DEFAULT_SPACE_INSPECTION_CONFIG, '', atSunday2205)
  assert.equal(schedDue.due, true)
  assert.equal(schedDue.dueSlotKey, '2027-01-03T22:00')

  // 启动测试 HTTP 服务
  server = createServer((req, res) => api(req, res))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`

  // 注册超级管理员（首个账号）与普通成员（第二个账号）
  const adminReg = await fetch(base + '/api/workbench', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'account.register',
      input: { name: '黄白', email: 'hb-space@example.com', password: 'password123' },
    }),
  })
  assert.equal(adminReg.status, 200)
  const adminCookie = (adminReg.headers.get('set-cookie') || '').split(';')[0]

  const memberReg = await fetch(base + '/api/workbench', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'account.register',
      input: { name: '小王', email: 'member-space@example.com', password: 'password123' },
    }),
  })
  assert.equal(memberReg.status, 200)
  const memberCookie = (memberReg.headers.get('set-cookie') || '').split(';')[0]

  // 3. 权限控制验证：未登录 401，普通成员写操作 403
  const unauthRes = await fetch(base + '/api/workbench', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'ops.triggerSpaceInspection', input: {} }),
  })
  assert.equal(unauthRes.status, 401)

  const memberWriteRes = await fetch(base + '/api/workbench', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: memberCookie },
    body: JSON.stringify({ action: 'ops.triggerSpaceInspection', input: {} }),
  })
  assert.equal(memberWriteRes.status, 403)

  // 4. 管理员调整超大文件门槛为 10 MB 并验证周日 22:05 定时自动巡检执行与幂等防重跑
  const saveCfgRes = await fetch(base + '/api/workbench', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({
      action: 'ops.saveSpaceInspectionConfig',
      input: {
        enabled: true,
        dayOfWeek: 0,
        runTime: '22:00',
        autoCleanSafeCache: false,
        largeFileThresholdMb: 10,
        diskWarnFreeGb: 30,
        feishuWarnPercent: 80,
      },
    }),
  })
  assert.equal(saveCfgRes.status, 200)

  const dueRun1 = await checkAndRunDueWeeklySpaceInspection({ nowMs: atSunday2205 })
  assert.equal(dueRun1.triggered, true)
  assert.equal(dueRun1.slotKey, '2027-01-03T22:00')

  const dueRun2 = await checkAndRunDueWeeklySpaceInspection({ nowMs: atSunday2205 + 60_000 })
  assert.equal(dueRun2.triggered, false, '同一周计划槽位不得重复触发第二次')

  // 5. 读取 opsMonitor 校验软链去重、分类明细与飞书配额分列
  const monRes = await fetch(base + '/api/workbench?opsMonitor=1', {
    headers: { Cookie: adminCookie },
  })
  assert.equal(monRes.status, 200)
  const monData = await monRes.json()
  const sp = monData.spaceInspection
  assert.ok(sp, 'opsMonitor 必须携带 spaceInspection 快照')
  assert.equal(sp.canManage, true)
  assert.equal(sp.schedule.enabled, true)
  assert.equal(sp.latestRun.trigger, 'scheduled')
  assert.equal(sp.latestRun.jianyingDedupedAliases.length, 1, 'Containers 软链必须按 realpath 去重')

  const catsByKey = Object.fromEntries(sp.latestRun.categories.map(c => [c.key, c]))
  // 剪映安全缓存应为 3 MB（2 + 1），绝不能因软链翻倍为 6 MB
  assert.equal(catsByKey.jianying_cache.sizeBytes, 3 * 1024 * 1024)
  assert.equal(catsByKey.jianying_cache.reclaimableBytes, 3 * 1024 * 1024)
  // 活跃工程与素材 4 MB 受保护不可清理
  assert.equal(catsByKey.jianying_projects.sizeBytes, 4 * 1024 * 1024)
  assert.equal(catsByKey.jianying_projects.reclaimableBytes, 0)
  assert.equal(catsByKey.jianying_projects.canCleanNow, false)
  // 应用缓存总计 4 MB，其中仅 Homebrew 2 MB 进入白名单可清理
  assert.equal(catsByKey.app_cache.sizeBytes, 4 * 1024 * 1024)
  assert.equal(catsByKey.app_cache.reclaimableBytes, 2 * 1024 * 1024)
  // 下载目录与超大文件只读盘点
  assert.equal(catsByKey.downloads.sizeBytes, 12 * 1024 * 1024)
  assert.equal(catsByKey.large_files.items.length, 1)
  assert.equal(catsByKey.large_files.items[0].isRawMedia, true)

  // 飞书配额口径核验：INT64_MAX 识别为 unlimited: true / limitBytes: null，组织与个人分开记录
  assert.equal(sp.latestRun.feishu.authStatus, 'ok')
  assert.equal(sp.latestRun.feishu.tenantQuota.isExceeded, false)
  assert.equal(sp.latestRun.feishu.userQuota.unlimited, true)
  assert.equal(sp.latestRun.feishu.userQuota.limitBytes, null)
  assert.equal(sp.latestRun.feishu.candidates.length, 1)
  assert.equal(sp.latestRun.feishu.candidates[0].title, '历史成片粗剪备份.mp4')

  // 6. 安全白名单清理红线校验：未传 confirmed 拒绝、空数组 targets: [] 拒绝、传入非白名单目标严格拒绝
  const noConfirmClean = await fetch(base + '/api/workbench', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({
      action: 'ops.executeSafeCacheCleanup',
      input: { confirmed: false, targets: ['jianying_cache'] },
    }),
  })
  assert.equal(noConfirmClean.status, 400)

  const emptyTargetsClean = await fetch(base + '/api/workbench', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({
      action: 'ops.executeSafeCacheCleanup',
      input: { confirmed: true, targets: [] },
    }),
  })
  assert.equal(emptyTargetsClean.status, 400, 'BLK-SPACE-01 回归：显式空数组 targets: [] 必须返回 400 拦截，不得静默全清')
  assert.equal(existsSync(jyCacheFile), true, 'targets: [] 拦截后剪映缓存必须未被误删')
  assert.equal(existsSync(brewSafeCache), true, 'targets: [] 拦截后应用缓存必须未被误删')

  for (const forbiddenTarget of ['downloads', 'jianying_projects', 'large_files', '/Users/a1/Movies']) {
    const badTargetRes = await fetch(base + '/api/workbench', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        action: 'ops.executeSafeCacheCleanup',
        input: { confirmed: true, targets: [forbiddenTarget] },
      }),
    })
    assert.equal(badTargetRes.status, 400, `非白名单目标 ${forbiddenTarget} 必须被 400 拦截`)
  }

  // 7. 剪映运行中保护测试：模拟剪映正在运行，执行清理时自动跳过剪映缓存，仅清理应用白名单缓存
  process.env.VF_FAKE_JIANYING_RUNNING = '1'
  const cleanWhileJyRunning = await fetch(base + '/api/workbench', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({
      action: 'ops.executeSafeCacheCleanup',
      input: { confirmed: true, targets: ['jianying_cache', 'app_cache'] },
    }),
  })
  assert.equal(cleanWhileJyRunning.status, 200)
  const cleanJyJson = await cleanWhileJyRunning.json()
  assert.equal(cleanJyJson.cleanupResult.freedBytes, 2 * 1024 * 1024, '仅释放 Homebrew 2MB 缓存')
  assert.ok(
    cleanJyJson.cleanupResult.skippedReasons.some(s => s.includes('剪映专业版正在运行')),
    '必须明确记录剪映运行中跳过缓存清理原因',
  )
  assert.equal(existsSync(jyCacheFile), true, '剪映运行中其缓存文件必须保留')
  assert.equal(existsSync(brewSafeCache), false, 'Homebrew 白名单缓存应已被清理')
  assert.equal(existsSync(customReadonlyCache), true, '非白名单应用缓存必须保留不动')
  assert.equal(existsSync(jyActiveDraft), true, '活跃剪映工程草稿必须保留不动')
  assert.equal(existsSync(rawFootageInDownloads), true, '下载目录原片必须保留不动')

  // 8. 剪映退出后再次确认清理：剪映白名单缓存释放，所有活跃草稿、本地素材与原片 100% 完好
  process.env.VF_FAKE_JIANYING_RUNNING = '0'
  const cleanAfterJyQuit = await fetch(base + '/api/workbench', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({
      action: 'ops.executeSafeCacheCleanup',
      input: { confirmed: true, targets: ['jianying_cache'] },
    }),
  })
  assert.equal(cleanAfterJyQuit.status, 200)
  const cleanAfterJson = await cleanAfterJyQuit.json()
  assert.equal(cleanAfterJson.cleanupResult.freedBytes, 3 * 1024 * 1024)
  assert.equal(existsSync(jyCacheFile), false, '剪映退出后白名单渲染缓存应已清理')
  assert.equal(existsSync(jyLogFile), false, '剪映退出后白名单日志应已清理')
  assert.equal(existsSync(jyActiveDraft), true, '剪映活跃工程草稿必须完好无损')
  assert.equal(existsSync(jyResourceAsset), true, '剪映本地素材必须完好无损')
  assert.equal(existsSync(customReadonlyCache), true, '非白名单应用缓存必须完好无损')
  assert.equal(existsSync(rawFootageInDownloads), true, '下载目录原片必须完好无损')
  assert.ok(cleanAfterJson.monitor.spaceInspection.trend, '多次运行后必须计算趋势差值')

  // 9. 云端 + 值班 Mac 远程派发回传链路验证
  process.env.VF_FORCE_REMOTE_SPACE_INSPECT = '1'
  const remoteTriggerRes = await fetch(base + '/api/workbench', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({ action: 'ops.triggerSpaceInspection', input: {} }),
  })
  assert.equal(remoteTriggerRes.status, 200)
  const remoteTriggerJson = await remoteTriggerRes.json()
  assert.equal(remoteTriggerJson.queuedRemote, true)

  const pollRes = await fetch(base + '/api/workbench', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-VF-Automation-Key': 'vf-space-test-secret',
    },
    body: JSON.stringify({
      action: 'ops.pollWorkerCommands',
      input: { workerId: 'macmini', waitMs: 0 },
    }),
  })
  assert.equal(pollRes.status, 200)
  const pollJson = await pollRes.json()
  assert.ok(pollJson.spaceInspectionRequest?.requestId, '长轮询必须下发 spaceInspectionRequest')

  const badReportRes = await fetch(base + '/api/workbench', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-VF-Automation-Key': 'wrong-key',
    },
    body: JSON.stringify({
      action: 'ops.reportSpaceInspection',
      input: { requestId: pollJson.spaceInspectionRequest.requestId },
    }),
  })
  assert.equal(badReportRes.status, 401)

  const goodReportRes = await fetch(base + '/api/workbench', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-VF-Automation-Key': 'vf-space-test-secret',
    },
    body: JSON.stringify({
      action: 'ops.reportSpaceInspection',
      input: {
        requestId: pollJson.spaceInspectionRequest.requestId,
        trigger: 'manual',
        triggeredBy: '黄白',
        host: 'macmini.local',
        durationMs: 1200,
        disk: {
          totalBytes: 500 * 1024 ** 3,
          freeBytes: 22 * 1024 ** 3, // 22 GB < 30 GB 预警线，应触发黄色预警
        },
        categories: [],
        feishu: {
          authStatus: 'ok',
          tenantQuota: { isExceeded: true, statusLabel: '组织总配额已超限' },
          userQuota: { usedBytes: 8 * 1024 ** 3, unlimited: true },
          bizBreakdown: [],
          candidates: [],
        },
      },
    }),
  })
  assert.equal(goodReportRes.status, 200)
  const goodReportJson = await goodReportRes.json()
  assert.equal(goodReportJson.spaceInspection.activeJob, null)
  assert.equal(goodReportJson.spaceInspection.lamp, 'red', '飞书组织配额超限应亮红灯预警')
  assert.equal(goodReportJson.spaceInspection.warnings.length, 2, '同时检出磁盘余量预警与飞书组织配额超限预警')
})
