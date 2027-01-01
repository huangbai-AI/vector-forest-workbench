import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tempDir = await mkdtemp(join(tmpdir(), 'workbench-weekly-hot-'))
process.env.WORKBENCH_DATA = tempDir
process.env.VF_DISABLE_ASYNC_ENRICH = '1'
process.env.WORKBENCH_DISABLE_BUILTIN_SKILLS = '1'
process.env.WORKBENCH_SKIP_AI_CLI = '1'
process.env.WORKBENCH_DOUYIN_IDS = 'dy_huangbai_001'
process.env.WORKBENCH_RED_UID = '600000000000000000000001'
process.env.WORKBENCH_BILIBILI_UID = '354658999'

const { api } = await import('../server.mjs')
const { readOpsAlertSummary, readOpsMonitor, workerHeartbeat } = await import('../ops-monitor.mjs')
const { readJson } = await import('../storage.mjs')
const {
  isAutoSyncedTopic,
  isWeeklyHotTopic,
  matchesTopicSourceChannel,
  topicWeeklyKeywords,
} = await import('../src/topic-week.js')

const server = createServer(api)
server.keepAliveTimeout = 60_000
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`
let cookie = ''

async function call(path, { method = 'GET', body, headers = {}, useCookie = true } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(useCookie && cookie ? { Cookie: cookie } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const setCookie = res.headers.get('set-cookie')
  if (useCookie && setCookie) cookie = setCookie.split(';')[0]
  return { status: res.status, json: await res.json().catch(() => null) }
}

test.after(async () => {
  delete process.env.VF_AUTOMATION_API_KEY
  delete process.env.VF_DISABLE_ASYNC_ENRICH
  delete process.env.WORKBENCH_DISABLE_BUILTIN_SKILLS
  delete process.env.WORKBENCH_SKIP_AI_CLI
  server.closeAllConnections?.()
  await new Promise(resolve => server.close(resolve))
  await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})
})

test('自动化接口独立 API Key 鉴权：未配置 Key、无 Key、错 Key 均返回 401，正确 Key 支持 Bearer 与 X-VF-Automation-Key', async () => {
  // 先注册一个管理员网页登录会话
  const reg = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'account.register',
      input: { name: '黄白', email: 'admin-monitor@example.com', password: 'password123' },
    },
  })
  assert.equal(reg.status, 200)

  // 1. 服务端尚未配置 VF_AUTOMATION_API_KEY 时，即便携带网页 Cookie 或任意 Header 也返回 401
  delete process.env.VF_AUTOMATION_API_KEY
  const unconfiguredImport = await call('/api/workbench', {
    method: 'POST',
    headers: { Authorization: 'Bearer some-key' },
    body: { action: 'topics.importWeeklyHot', input: { runId: 'run-unconfigured', items: [] } },
  })
  assert.equal(unconfiguredImport.status, 401)

  const unconfiguredReport = await call('/api/workbench', {
    method: 'POST',
    headers: { 'X-VF-Automation-Key': 'some-key' },
    body: { action: 'ops.reportJobRun', input: { runId: 'run-unconfigured-2', status: 'ok' } },
  })
  assert.equal(unconfiguredReport.status, 401)

  // 2. 配置 VF_AUTOMATION_API_KEY 后，无 Key 与错 Key 均返回 401
  process.env.VF_AUTOMATION_API_KEY = 'vf-auto-secret-2026-test-key'

  const noKey = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    body: { action: 'topics.importWeeklyHot', input: { runId: 'run-nokey', items: [] } },
  })
  assert.equal(noKey.status, 401)

  const wrongBearer = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: { Authorization: 'Bearer wrong-secret-key' },
    body: { action: 'topics.importWeeklyHot', input: { runId: 'run-wrong-1', items: [] } },
  })
  assert.equal(wrongBearer.status, 401)

  const wrongHeader = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: { 'X-VF-Automation-Key': 'wrong-secret-key' },
    body: { action: 'ops.reportJobRun', input: { runId: 'run-wrong-2', status: 'ok' } },
  })
  assert.equal(wrongHeader.status, 401)

  // 3. 访客无 Cookie 不能读取运维监控或调用消红点
  const guestMonitor = await call('/api/workbench?opsMonitor=1', { useCookie: false })
  assert.equal(guestMonitor.status, 401)
  const guestAck = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    body: { action: 'ops.acknowledgeErrors', input: { all: true } },
  })
  assert.equal(guestAck.status, 401)

  // 4. 正确 Key（无任何网页 Cookie）可成功调用自动化入库
  const okBearer = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: { Authorization: 'Bearer vf-auto-secret-2026-test-key' },
    body: {
      action: 'topics.importWeeklyHot',
      input: {
        runId: 'run-auth-check-ok',
        triggerSource: 'schedule',
        platforms: ['xiaohongshu'],
        items: [],
        platformResults: [{ platform: 'xiaohongshu', keyword: 'AIGC', status: 'ok', found: 5, aboveThreshold: 0, filterVerifyAttempts: 1 }],
      },
    },
  })
  assert.equal(okBearer.status, 200)
  assert.deepEqual(okBearer.json, {
    ok: true,
    runId: 'run-auth-check-ok',
    added: 0,
    duplicates: 0,
    skipped: 0,
    hasError: false,
  })
})

test('topics.importWeeklyHot：三平台入库、canonicalPostKey 跨来源去重、不覆盖已核实字段、过滤本人作品与独立筛选', async () => {
  process.env.VF_AUTOMATION_API_KEY = 'vf-auto-secret-2026-test-key'
  const authHeaders = { 'X-VF-Automation-Key': 'vf-auto-secret-2026-test-key' }

  const xhsDupId = '66a1b2c3d4e5f60123456789'
  const xhsNewId = '66a1b2c3d4e5f60123456790'
  const dyDeletedId = '7400000000000000111'
  const dyNewId = '7400000000000000222'
  const biliDupId = 'BV1xx411c7mD'
  const biliNewId = 'BV1yy411c7mE'

  // 预置 1：手动提交一条正式「选题」（B站带分享追踪参数），检验后续每周高赞同源命中时绝不覆盖分类、标题与描述
  const manualBili = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'topics.add',
      input: {
        category: '选题',
        url: `https://www.bilibili.com/video/${biliDupId}/?spm_id_from=333.1007.0.0`,
        title: '人工核实过的正式B站选题标题',
        description: '我们这期专门对比三种开源工作流的延迟与画质表现',
        recommendation: '开头三秒的对比切屏节奏非常适合我们借鉴',
      },
    },
  })
  assert.equal(manualBili.status, 200)

  // 预置 2：通过收藏夹同步写入一条小红书达标参考视频（带初筛 >=2000 赞，尚未带 xsec_token，后续每周高赞会刷新更高赞数与 token）
  const me = (await call('/api/workbench')).json.currentAccount
  const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)
  const favSync = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'topics.importFavorites',
      input: {
        accountId: me.id,
        items: [{
          sourcePostId: `xiaohongshu:${xhsDupId}`,
          type: 'video',
          likes: 2600,
          title: '收藏夹已同步的 AI 分镜教程',
          author: '野生导演阿泽',
          publishedAt: today,
        }],
      },
    },
  })
  assert.equal(favSync.status, 200)
  assert.equal(favSync.json.added, 1)

  // 预置 3：手动添加一条抖音参考视频并移入已删除回收站，验证每周高赞不会把已删卡片复活
  const manualDy = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'topics.add',
      input: {
        category: '参考',
        url: `https://www.douyin.com/video/${dyDeletedId}`,
        title: '已删除的旧抖音参考',
        recommendation: '画面节奏一般，先收进来备用',
      },
    },
  })
  assert.equal(manualDy.status, 200)
  const delRes = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'topics.delete', input: { id: manualDy.json.collectedId } },
  })
  assert.equal(delRes.status, 200)

  // 执行每周高赞批量导入：覆盖三平台新卡、跨来源重复卡、同批重复卡以及三平台黄白本人作品
  const importRes = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'topics.importWeeklyHot',
      input: {
        runId: 'weekly-2026-w52-01',
        jobName: 'weekly_hot_topics',
        triggerSource: 'schedule',
        startedAt: '2026-12-23T15:00:00Z',
        finishedAt: '2026-12-23T15:04:30Z',
        platforms: ['xiaohongshu', 'douyin', 'bilibili'],
        items: [
          // 新卡 1：小红书
          {
            platform: 'xiaohongshu',
            url: `https://www.xiaohongshu.com/explore/${xhsNewId}?xsec_token=AbCdEfGhIjKlMnOpQrSt1234&xsec_source=pc_search`,
            sourcePostId: xhsNewId,
            title: 'ComfyUI 电影级光影控制全拆解',
            author: '光影实验室',
            authorId: '650000000000000000009999',
            likes: 15800,
            publishedAt: '3天前',
            keyword: 'ComfyUI工作流',
            capturedAt: '2026-12-23T15:01:00Z',
            cover: 'https://sns-webpic-qc.xhscdn.com/20261223/demo-cover.jpg',
            filterVerifyAttempts: 2,
          },
          // 同批重复命中另一关键词：应去重并把新关键词合并进同一张每周高赞卡片
          {
            platform: 'xiaohongshu',
            url: `https://www.xiaohongshu.com/search_result/${xhsNewId}`,
            title: 'ComfyUI 电影级光影控制全拆解（搜索结果页）',
            author: '光影实验室',
            likes: 15800,
            keyword: 'AI光影',
          },
          // 新卡 2：抖音
          {
            platform: 'douyin',
            url: `https://www.douyin.com/jingxuan?modal_id=${dyNewId}`,
            sourcePostId: `douyin:${dyNewId}`,
            title: 'Seedance 2.5 一镜到底运镜提示词实测',
            author: '阿凯玩AI',
            authorId: 'dy_other_888',
            likes: '2.4万',
            publishedAt: '2026-12-21',
            keyword: 'Seedance',
            capturedAt: '2026-12-23T15:02:00Z',
            filterVerifyAttempts: 1,
          },
          // 新卡 3：B站（传裸 BV 号）
          {
            platform: 'bilibili',
            url: `https://www.bilibili.com/video/${biliNewId}`,
            sourcePostId: biliNewId,
            title: '耗时两周实测 10 款开源视频模型',
            author: '极客评测局',
            authorId: '99887766',
            likes: 32600,
            publishedAt: '2026-12-20',
            keyword: 'AI视频模型',
            capturedAt: '2026-12-23T15:03:00Z',
            filterVerifyAttempts: 1,
          },
          // 跨源重复 1：与人工正式选题同源的 B站视频（不同域名 m.bilibili.com）
          {
            platform: 'bilibili',
            url: `https://m.bilibili.com/video/${biliDupId}`,
            sourcePostId: biliDupId,
            title: '外部抓取试图覆盖的标题',
            author: '某UP主',
            likes: 8900,
            publishedAt: '2026-12-18',
            keyword: '开源工作流',
          },
          // 跨源重复 2：与收藏夹同步同源的小红书视频（补齐 xsec_token 与 likes，但不覆盖原标题）
          {
            platform: 'xiaohongshu',
            url: `https://www.xiaohongshu.com/explore/${xhsDupId}?xsec_token=ValidTokenFromWeeklyHot12345&xsec_source=pc_search`,
            title: '抓取侧新标题不应覆盖收藏原标题',
            author: '野生导演阿泽',
            likes: 6400,
            keyword: 'AI分镜',
          },
          // 跨源重复 3：已在回收站删除的抖音视频（不应复活）
          {
            platform: 'douyin',
            url: `https://www.douyin.com/video/${dyDeletedId}`,
            title: '已删视频重抓',
            author: '路人甲',
            likes: 5000,
            keyword: 'AI短片',
          },
          // 本人作品过滤 1：小红书昵称命中「黄白AIGC」
          {
            platform: 'xiaohongshu',
            url: 'https://www.xiaohongshu.com/explore/66a1b2c3d4e5f60123456799',
            title: '我自己的小红书爆款教程',
            author: '黄白AIGC',
            authorId: 'other_id',
            likes: 50000,
            keyword: 'AI教程',
          },
          // 本人作品过滤 2：抖音 authorId 命中 WORKBENCH_DOUYIN_IDS
          {
            platform: 'douyin',
            url: 'https://www.douyin.com/video/7400000000000000999',
            title: '改了名字也是本人抖音号',
            author: '测试马甲名',
            authorId: 'dy_huangbai_001',
            likes: 42000,
            keyword: 'AI设计',
          },
          // 本人作品过滤 3：B站 authorId 命中 WORKBENCH_BILIBILI_UID
          {
            platform: 'bilibili',
            url: 'https://www.bilibili.com/video/BV1zz411c7mZ',
            title: '黄白B站作品',
            author: '向量森林',
            authorId: '354658999',
            likes: 61000,
            keyword: 'AIGC',
          },
        ],
        platformResults: [
          { platform: 'xiaohongshu', keyword: 'ComfyUI工作流', status: 'ok', found: 20, aboveThreshold: 2, filterVerifyAttempts: 2 },
          { platform: 'douyin', keyword: 'Seedance', status: 'ok', found: 15, aboveThreshold: 1, filterVerifyAttempts: 1 },
          { platform: 'bilibili', keyword: 'AI视频模型', status: 'ok', found: 18, aboveThreshold: 1, filterVerifyAttempts: 1 },
        ],
      },
    },
  })

  assert.equal(importRes.status, 200)
  assert.deepEqual(importRes.json, {
    ok: true,
    runId: 'weekly-2026-w52-01',
    added: 3,
    duplicates: 4, // 同批 1 + 预置B站 1 + 预置小红书收藏 1 + 回收站抖音 1
    skipped: 3, // 三平台本人作品各 1 条
    hasError: false,
  })

  const topicsRes = await call('/api/workbench?topics=1')
  assert.equal(topicsRes.status, 200)
  const items = topicsRes.json.items

  // 验证 3 条本人作品绝未入库
  assert.equal(items.some(i => i.title?.includes('自己的小红书') || i.title?.includes('本人抖音号') || i.title?.includes('黄白B站作品')), false)

  // 验证已删除的抖音卡未复活
  const deletedDyCard = items.find(i => i.sourcePostId === `douyin:${dyDeletedId}`)
  assert.ok(deletedDyCard?.deletedAt, '已删除卡片不应被定时抓取复活')

  // 验证预置 B站正式「选题」未被降级或覆盖标题，且补齐了缺失的 likes 与 embedUrl
  const keptBiliTopic = items.find(i => i.sourcePostId === `bilibili:${biliDupId}`)
  assert.equal(keptBiliTopic.category, '选题')
  assert.equal(keptBiliTopic.title, '人工核实过的正式B站选题标题')
  assert.equal(keptBiliTopic.description, '我们这期专门对比三种开源工作流的延迟与画质表现')
  assert.equal(keptBiliTopic.likes, 8900)
  assert.ok(keptBiliTopic.embedUrl?.includes(biliDupId))

  // 验证预置收藏夹同步卡保留原标题和 favoriteTheme，同时补齐了 xsec_token 和 likes
  const keptFavXhs = items.find(i => i.sourcePostId === `xiaohongshu:${xhsDupId}`)
  assert.equal(keptFavXhs.title, '收藏夹已同步的 AI 分镜教程')
  assert.equal(keptFavXhs.likes, 6400)
  assert.ok(keptFavXhs.resolvedUrl?.includes('xsec_token=ValidTokenFromWeeklyHot12345'))
  assert.equal(isAutoSyncedTopic(keptFavXhs), true)
  assert.equal(isWeeklyHotTopic(keptFavXhs), false)

  // 验证新增的每周高赞卡片属性齐全，且与「收藏夹同步」筛选完全独立互不干扰
  const hotXhs = items.find(i => i.sourcePostId === `xiaohongshu:${xhsNewId}`)
  assert.ok(hotXhs)
  assert.equal(hotXhs.category, '参考')
  assert.equal(hotXhs.topicSource, 'weekly_hot')
  assert.equal(hotXhs.likes, 15800)
  assert.equal(hotXhs.publishedLabel, '3天前')
  assert.deepEqual(topicWeeklyKeywords(hotXhs), ['ComfyUI工作流', 'AI光影'])
  assert.equal(isWeeklyHotTopic(hotXhs), true)
  assert.equal(isAutoSyncedTopic(hotXhs), false, '隐藏收藏夹同步不应误伤每周高赞卡片')
  assert.equal(matchesTopicSourceChannel(hotXhs, 'weekly_hot'), true)
  assert.equal(matchesTopicSourceChannel(hotXhs, 'favorite_sync'), false)
  assert.equal(matchesTopicSourceChannel(keptFavXhs, 'weekly_hot'), false)
  assert.equal(matchesTopicSourceChannel(keptFavXhs, 'favorite_sync'), true)

  const hotDy = items.find(i => i.sourcePostId === `douyin:${dyNewId}`)
  assert.equal(hotDy.likes, 24000)
  assert.equal(hotDy.publishedAt, '2026-12-21')

  const hotBili = items.find(i => i.sourcePostId === `bilibili:${biliNewId}`)
  assert.equal(hotBili.category, '参考')
  assert.ok(hotBili.embedUrl?.includes(biliNewId))
})

test('红点状态流转、严格凭据脱敏与 8 天漏跑检测：无报错(0) → 上报 blocked/failed(红点亮) → acknowledgeErrors(红点灭)', async () => {
  process.env.VF_AUTOMATION_API_KEY = 'vf-auto-secret-2026-test-key'
  const authHeaders = { Authorization: 'Bearer vf-auto-secret-2026-test-key' }

  // 1. 初始状态：刚才仅运行过一次成功的抓取，未处理报错数为 0（红点灭）
  const initHome = await call('/api/workbench')
  assert.equal(initHome.status, 200)
  assert.equal(initHome.json.opsAlert.unresolvedErrorCount, 0)
  assert.equal(initHome.json.opsAlert.hasUnresolvedError, false)

  const initMonitor = await call('/api/workbench?opsMonitor=1')
  assert.equal(initMonitor.status, 200)
  assert.equal(initMonitor.json.unresolvedErrorCount, 0)
  assert.equal(initMonitor.json.platforms.find(p => p.platform === 'xiaohongshu').lamp, 'green')

  // 2. 通过 importWeeklyHot 上报小红书筛选校验重试 10 次失败 -> 红点亮起 (count = 1)
  const partialFail = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'topics.importWeeklyHot',
      input: {
        runId: 'weekly-err-xhs-10',
        triggerSource: 'schedule',
        startedAt: '2026-12-23T16:00:00Z',
        finishedAt: '2026-12-23T16:02:00Z',
        platforms: ['xiaohongshu', 'bilibili'],
        items: [],
        platformResults: [
          {
            platform: 'xiaohongshu',
            keyword: 'AI短片',
            status: 'failed',
            found: 0,
            aboveThreshold: 0,
            filterVerifyAttempts: 10,
            error: '小红书筛选校验失败（已重试 10 次）',
          },
          {
            platform: 'bilibili',
            keyword: 'AI短片',
            status: 'ok',
            found: 12,
            aboveThreshold: 0,
            filterVerifyAttempts: 1,
          },
        ],
      },
    },
  })
  assert.equal(partialFail.status, 200)
  assert.equal(partialFail.json.hasError, true)

  // 3. 通过 ops.reportJobRun 独立上报抖音验证码停机，并故意混入 Cookie、Bearer Token、HTML 与多余敏感字段测试严格脱敏
  const blockedReport = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.reportJobRun',
      input: {
        runId: 'weekly-err-dy-blocked',
        triggerSource: 'manual',
        startedAt: '2026-12-23T16:10:00Z',
        finishedAt: '2026-12-23T16:10:15Z',
        platform: 'douyin',
        keyword: 'Seedance',
        status: 'blocked',
        filterVerifyAttempts: 3,
        error: '抖音触发登录/验证码已停机 Cookie: sessionid=dy_secret_998877; SESSDATA=bili_secret_6655; web_session=xhs_secret_1122 Authorization: Bearer super_secret_token_xyz',
        cookies: 'sessionid=raw_cookie_should_be_dropped',
        rawHtml: '<!DOCTYPE html><html><body><script>window._SSR_DATA={token:"leak_html_token"}</script></body></html>',
      },
    },
  })
  assert.equal(blockedReport.status, 200)
  assert.equal(blockedReport.json.hasError, true)

  // 再测一条纯 HTML 错误消息被彻底拦截为 [已过滤页面HTML]
  const htmlCrashReport = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.reportJobRun',
      input: {
        runId: 'weekly-err-bili-html',
        platform: 'bilibili',
        status: 'filter_failed',
        filterVerifyAttempts: 10,
        error: '<!DOCTYPE html><html><head><title>验证码拦截</title></head><body><script>const secret="bili_jct_leak"</script></body></html>',
      },
    },
  })
  assert.equal(htmlCrashReport.status, 200)

  // 验证全局首页轮询与运维监控页未处理报错数均为 3（红点亮），且无任何隐私凭据落盘或返回前端
  const alertHome = await call('/api/workbench')
  assert.equal(alertHome.json.opsAlert.unresolvedErrorCount, 3)
  assert.equal(alertHome.json.opsAlert.hasUnresolvedError, true)

  const monitorView = await call('/api/workbench?opsMonitor=1')
  assert.equal(monitorView.status, 200)
  assert.equal(monitorView.json.unresolvedErrorCount, 3)
  assert.equal(monitorView.json.platforms.find(p => p.platform === 'xiaohongshu').lamp, 'red')
  assert.equal(monitorView.json.platforms.find(p => p.platform === 'douyin').lamp, 'red')
  assert.equal(monitorView.json.platforms.find(p => p.platform === 'bilibili').lamp, 'red')

  const serializedView = JSON.stringify(monitorView.json)
  const storedDoc = JSON.stringify((await readJson('ops-monitor.json', () => ({}))).data)
  const rawDiskContent = await readFile(join(tempDir, 'ops-monitor.json'), 'utf8').catch(() => '') +
    await readFile(join(tempDir, 'workbench.sqlite'), 'utf8').catch(() => '')
  for (const forbidden of [
    'dy_secret_998877',
    'bili_secret_6655',
    'xhs_secret_1122',
    'super_secret_token_xyz',
    'raw_cookie_should_be_dropped',
    'leak_html_token',
    'bili_jct_leak',
    '<!DOCTYPE',
    '<script>',
  ]) {
    assert.equal(serializedView.includes(forbidden), false, `前端响应不应泄露: ${forbidden}`)
    assert.equal(storedDoc.includes(forbidden), false, `存储文档不应保存: ${forbidden}`)
    assert.equal(rawDiskContent.includes(forbidden), false, `磁盘文件不应保存: ${forbidden}`)
  }

  // 4. 单条标为已处理：处理小红书报错后，剩余 2 条未处理，红点仍保持亮起
  const ackOne = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.acknowledgeErrors', input: { runId: 'weekly-err-xhs-10' } },
  })
  assert.equal(ackOne.status, 200)
  assert.equal(ackOne.json.unresolvedErrorCount, 2)
  const ackedRun = ackOne.json.runs.find(r => r.runId === 'weekly-err-xhs-10')
  assert.equal(ackedRun.acknowledgedBy.name, '黄白')
  assert.ok(ackedRun.acknowledgedAt)

  // 5. 一键「全部标为已处理」：剩余未处理报错全部清零，红点熄灭
  const ackAll = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.acknowledgeErrors', input: { all: true } },
  })
  assert.equal(ackAll.status, 200)
  assert.equal(ackAll.json.unresolvedErrorCount, 0)
  assert.equal(ackAll.json.hasUnresolvedError, false)

  const clearedHome = await call('/api/workbench')
  assert.equal(clearedHome.json.opsAlert.unresolvedErrorCount, 0)
  assert.equal(clearedHome.json.opsAlert.hasUnresolvedError, false)

  // 6. 定时漏跑检测：若超过 8 天没有任何一次成功上报，自动标记「每周抓取超时未执行」告警并亮红点
  const nineDaysLater = Date.now() + 9 * 86400 * 1000
  const overdueView = await readOpsMonitor({ nowMs: nineDaysLater })
  assert.equal(overdueView.overdueAlert.active, true)
  assert.equal(overdueView.overdueAlert.unresolved, true)
  assert.match(overdueView.overdueAlert.message, /每周抓取超时未执行/)
  assert.equal(overdueView.unresolvedErrorCount, 1)
  assert.equal(overdueView.hasUnresolvedError, true)
})

test('每周高赞抓取配置：读写鉴权、参数校验、门户门槛拦截与暂停时挂起漏跑告警', async () => {
  process.env.VF_AUTOMATION_API_KEY = 'vf-auto-secret-2026-test-key'

  // 1. 未登录且无 API Key 访问 weeklyHotConfig 返回 401；错 Key 也返回 401
  const guestCfg = await call('/api/workbench?weeklyHotConfig=1', { useCookie: false })
  assert.equal(guestCfg.status, 401)
  const wrongKeyCfg = await call('/api/workbench?weeklyHotConfig=1', {
    useCookie: false,
    headers: { 'X-VF-Automation-Key': 'wrong-key' },
  })
  assert.equal(wrongKeyCfg.status, 401)

  // 2. 网页登录态与自动化 API Key 均可读取默认抓取规则
  const sessionCfg = await call('/api/workbench?weeklyHotConfig=1')
  assert.equal(sessionCfg.status, 200)
  assert.equal(sessionCfg.json.config.enabled, true)
  assert.equal(sessionCfg.json.config.frequency, 'weekly')
  assert.deepEqual(sessionCfg.json.config.platforms, ['xiaohongshu', 'douyin', 'bilibili'])
  assert.deepEqual(sessionCfg.json.config.keywords, [
    'AI', 'AI教程', 'AI工具', 'Coding', '编程', 'Vibe Coding', 'AI 视频', 'AI 视频教程', 'AIGC', 'AI 设计',
  ])

  const apiKeyCfg = await call('/api/workbench?weeklyHotConfig=1', {
    useCookie: false,
    headers: { Authorization: 'Bearer vf-auto-secret-2026-test-key' },
  })
  assert.equal(apiKeyCfg.status, 200)
  assert.equal(apiKeyCfg.json.config.runTime, '09:00')

  // 3. 保存校验：启用状态下清空关键词应返回 400
  const invalidSave = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'topics.saveWeeklyHotConfig',
      input: { enabled: true, keywords: [] },
    },
  })
  assert.equal(invalidSave.status, 400)

  // 4. 网页登录用户更新抓取频率、平台、关键词与点赞门槛（含单次上限 maxItemsPerRun=2）
  const saveRes = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'topics.saveWeeklyHotConfig',
      input: {
        enabled: true,
        frequency: 'twice_weekly',
        weekdays: [2, 5],
        runTime: '10:30',
        platforms: ['xiaohongshu', 'bilibili'],
        keywords: ['Seedance 2.5', 'AI纪录片', 'seedance 2.5'],
        thresholds: {
          minLikes: { xiaohongshu: 3000, douyin: 8000, bilibili: 5000 },
          publishWindowDays: 14,
          maxItemsPerKeyword: 8,
          maxItemsPerRun: 2,
          enforceMinLikes: true,
        },
      },
    },
  })
  assert.equal(saveRes.status, 200)
  assert.equal(saveRes.json.config.frequency, 'twice_weekly')
  assert.deepEqual(saveRes.json.config.weekdays, [2, 5])
  assert.equal(saveRes.json.config.runTime, '10:30')
  assert.deepEqual(saveRes.json.config.platforms, ['xiaohongshu', 'bilibili'])
  assert.deepEqual(saveRes.json.config.keywords, ['Seedance 2.5', 'AI纪录片'])
  assert.equal(saveRes.json.config.thresholds.minLikes.xiaohongshu, 3000)
  assert.equal(saveRes.json.config.thresholds.maxItemsPerRun, 2)
  assert.equal(saveRes.json.config.updatedBy.name, '黄白')

  // 外部抓取端立刻拉取到最新配置
  const pulled = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: { 'X-VF-Automation-Key': 'vf-auto-secret-2026-test-key' },
    body: { action: 'topics.getWeeklyHotConfig', input: {} },
  })
  assert.equal(pulled.status, 200)
  assert.equal(pulled.json.config.thresholds.publishWindowDays, 14)

  // 5. topics.importWeeklyHot 自动按最新 minLikes 与 maxItemsPerRun 二次把关
  const filteredImport = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: { 'X-VF-Automation-Key': 'vf-auto-secret-2026-test-key' },
    body: {
      action: 'topics.importWeeklyHot',
      input: {
        runId: 'weekly-threshold-test-01',
        platforms: ['xiaohongshu', 'bilibili'],
        items: [
          // 低于小红书 3000 赞门槛 -> skipped
          {
            platform: 'xiaohongshu',
            url: 'https://www.xiaohongshu.com/explore/66b1b2c3d4e5f60123450001',
            title: '低赞小红书笔记应被门槛拦截',
            author: '创作者A',
            likes: 1800,
            keyword: 'Seedance 2.5',
          },
          // 达标 1 -> added
          {
            platform: 'xiaohongshu',
            url: 'https://www.xiaohongshu.com/explore/66b1b2c3d4e5f60123450002',
            title: '达标小红书笔记 1',
            author: '创作者B',
            likes: 4200,
            keyword: 'Seedance 2.5',
          },
          // 达标 2 -> added
          {
            platform: 'bilibili',
            url: 'https://www.bilibili.com/video/BV1cfg11c7mA',
            title: '达标B站视频 2',
            author: 'UP主C',
            likes: 6800,
            keyword: 'AI纪录片',
          },
          // 达标 3，但超过 maxItemsPerRun=2 -> skipped
          {
            platform: 'bilibili',
            url: 'https://www.bilibili.com/video/BV1cfg11c7mB',
            title: '超出单次总入库上限的视频',
            author: 'UP主D',
            likes: 9500,
            keyword: 'AI纪录片',
          },
        ],
        platformResults: [
          { platform: 'xiaohongshu', keyword: 'Seedance 2.5', status: 'ok', found: 10, aboveThreshold: 1, filterVerifyAttempts: 1 },
          { platform: 'bilibili', keyword: 'AI纪录片', status: 'ok', found: 10, aboveThreshold: 2, filterVerifyAttempts: 1 },
        ],
      },
    },
  })
  assert.equal(filteredImport.status, 200)
  assert.equal(filteredImport.json.added, 2)
  assert.equal(filteredImport.json.skipped, 2)

  // 6. 暂停自动抓取后，超时未跑告警也同步挂起不亮红点
  const pauseRes = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'topics.saveWeeklyHotConfig',
      input: { enabled: false },
    },
  })
  assert.equal(pauseRes.status, 200)
  const twentyDaysLater = Date.now() + 20 * 86400 * 1000
  const pausedMonitor = await readOpsMonitor({ nowMs: twentyDaysLater })
  assert.equal(pausedMonitor.overdueAlert.active, false)
  assert.equal(pausedMonitor.overdueAlert.paused, true)
  assert.equal(pausedMonitor.unresolvedErrorCount, 0)
})

test('Mac mini 1小时浮动心跳、掉线亮红点与恢复自动消红点、串行任务排队与插队/暂停/重试', async () => {
  process.env.VF_AUTOMATION_API_KEY = 'vf-auto-secret-2026-test-key'
  const authHeaders = { 'X-VF-Automation-Key': 'vf-auto-secret-2026-test-key' }

  // 1. 保存定时随机浮动（±45 分钟）与 1 小时心跳（60 分钟 ±10 分钟浮动）
  const cfgSave = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'topics.saveWeeklyHotConfig',
      input: {
        enabled: true,
        frequency: 'weekly',
        weekdays: [3],
        runTime: '09:00',
        scheduleJitterMinutes: 45,
        heartbeatIntervalMinutes: 60,
        heartbeatJitterMinutes: 10,
        platforms: ['xiaohongshu', 'douyin', 'bilibili'],
        keywords: ['Seedance', 'AI短片'],
      },
    },
  })
  assert.equal(cfgSave.status, 200)
  assert.equal(cfgSave.json.config.scheduleJitterMinutes, 45)
  assert.equal(cfgSave.json.config.heartbeatIntervalMinutes, 60)
  assert.equal(cfgSave.json.config.heartbeatJitterMinutes, 10)

  // 2. 网页端连续派发 2 个抓取任务进队列，验证顺序与插队（prioritize）
  const q1 = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'ops.enqueueTask',
      input: { kind: 'weekly_hot', platforms: ['xiaohongshu'], keywords: ['Seedance'], title: '第一单：小红书补抓' },
    },
  })
  assert.equal(q1.status, 200)
  assert.equal(q1.json.task.queuePosition, 1)

  const q2 = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'ops.enqueueTask',
      input: { kind: 'weekly_hot', platforms: ['bilibili'], keywords: ['AI短片'], title: '第二单：B站补抓' },
    },
  })
  assert.equal(q2.status, 200)
  assert.equal(q2.json.task.queuePosition, 2)

  // 把第二单优先插队到第 1 位
  const prioRes = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.manageQueue', input: { operation: 'prioritize', taskId: q2.json.task.id } },
  })
  assert.equal(prioRes.status, 200)
  assert.equal(prioRes.json.queue.tasks[0].id, q2.json.task.id)
  assert.equal(prioRes.json.queue.tasks[0].queuePosition, 1)

  // 3. 暂停接单期间：Mac mini 发来心跳只报在线，不领走任何任务
  await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.manageQueue', input: { operation: 'pause' } },
  })
  const pausedHb = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.workerHeartbeat',
      input: {
        workerName: 'Mac mini 抓取机',
        host: 'huangbaideMac-mini.local',
        state: 'idle',
        nextHeartbeatInSeconds: 3840, // 64 分钟（1 小时 +4 分随机浮动）
        nextScheduledRunAt: '2026-12-30T01:18:00Z',
      },
    },
  })
  assert.equal(pausedHb.status, 200)
  assert.equal(pausedHb.json.queuePaused, true)
  assert.equal(pausedHb.json.claimedTask, null)

  // 4. 恢复接单：下次心跳自动串行领走排第 1 位的 q2（绝不同时领走 q1）
  await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.manageQueue', input: { operation: 'resume' } },
  })
  const claimHb = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.workerHeartbeat',
      input: {
        workerName: 'Mac mini 抓取机',
        host: 'huangbaideMac-mini.local',
        state: 'idle',
        nextHeartbeatInSeconds: 3420,
      },
    },
  })
  assert.equal(claimHb.status, 200)
  assert.equal(claimHb.json.claimedTask.id, q2.json.task.id)
  assert.equal(claimHb.json.worker.status, 'online_busy')
  assert.equal(claimHb.json.worker.lamp, 'blue')

  // 执行过程中更新进度（含敏感凭据脱敏校验）
  const progRes = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.updateWorkerTask',
      input: {
        taskId: q2.json.task.id,
        attemptId: claimHb.json.claimedTask.attemptId,
        status: 'running',
        progress: '正在抓取 B站（1/1 关键词） Cookie: SESSDATA=should_never_leak',
        progressPercent: 60,
      },
    },
  })
  assert.equal(progRes.status, 200)
  assert.equal(progRes.json.task.progress.includes('should_never_leak'), false)

  // 完成 q2 并携带 claimNext=true，自动串行续领排在后面的 q1
  const finishQ2 = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.updateWorkerTask',
      input: {
        taskId: q2.json.task.id,
        attemptId: claimHb.json.claimedTask.attemptId,
        status: 'succeeded',
        resultSummary: '新增 2 条高赞参考',
        claimNext: true,
      },
    },
  })
  assert.equal(finishQ2.status, 200)
  assert.equal(finishQ2.json.task.status, 'succeeded')
  assert.equal(finishQ2.json.nextTask.id, q1.json.task.id)

  // 取消 q1 再测试一键重新排队
  const cancelQ1 = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.manageQueue', input: { operation: 'cancel', taskId: q1.json.task.id } },
  })
  assert.equal(cancelQ1.status, 200)
  assert.equal(cancelQ1.json.queue.tasks.find(t => t.id === q1.json.task.id).status, 'canceled')

  const retryQ1 = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.manageQueue', input: { operation: 'retry', taskId: q1.json.task.id } },
  })
  assert.equal(retryQ1.status, 200)
  assert.equal(retryQ1.json.queue.tasks.find(t => t.id === q1.json.task.id).status, 'queued')

  // 5. 掉线监控测试：1 小时心跳（±10 分钟浮动 -> 阈值 140 分钟），若 3 小时没收到心跳自动判定掉线并亮红点
  const baseHbMs = Date.parse('2026-12-24T06:00:00Z')
  await workerHeartbeat({ workerName: 'Mac mini 抓取机', host: 'huangbaideMac-mini.local', state: 'idle', claimNext: false }, baseHbMs)

  // 75 分钟后：仍在 1 小时浮动心跳正常窗口内，在线绿灯，无报错
  const withinWindow = await readOpsMonitor({ nowMs: baseHbMs + 75 * 60 * 1000 })
  assert.equal(withinWindow.worker.status, 'online_idle')
  assert.equal(withinWindow.worker.lamp, 'green')
  assert.equal(withinWindow.workerOfflineAlert.active, false)

  // 180 分钟（3 小时）后未收到心跳：判定已掉线，红灯 + 侧边栏红点计数 +1
  const threeHoursLater = baseHbMs + 180 * 60 * 1000
  const offlineView = await readOpsMonitor({ nowMs: threeHoursLater })
  assert.equal(offlineView.worker.status, 'offline')
  assert.equal(offlineView.worker.lamp, 'red')
  assert.equal(offlineView.workerOfflineAlert.active, true)
  assert.equal(offlineView.workerOfflineAlert.unresolved, true)
  const offlineSummary = await readOpsAlertSummary(threeHoursLater)
  assert.ok(offlineSummary.unresolvedErrorCount >= 1)
  assert.equal(offlineSummary.hasUnresolvedError, true)

  // Mac mini 重新上线发来一次心跳后，掉线红点自动熄灭并恢复绿灯
  const recoverMs = threeHoursLater + 5 * 60 * 1000
  await workerHeartbeat({ workerName: 'Mac mini 抓取机', state: 'idle', claimNext: false }, recoverMs)
  const recoveredView = await readOpsMonitor({ nowMs: recoverMs + 60 * 1000 })
  assert.equal(recoveredView.worker.status, 'online_idle')
  assert.equal(recoveredView.worker.lamp, 'green')
  assert.equal(recoveredView.workerOfflineAlert.active, false)
})

test('Mac mini 抓取脚本字段直通（taskId/thumbnail/永久ID）与小红书双小号黄点/红点流转', async () => {
  process.env.VF_AUTOMATION_API_KEY = 'vf-auto-secret-2026-test-key'
  const authHeaders = { 'X-VF-Automation-Key': 'vf-auto-secret-2026-test-key' }

  // 1. 严格模拟 vf_macmini_scraper.py 的入库 payload（真实入队并领单分配 attemptId 后提交 taskId + attemptId + items）
  await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.manageQueue', input: { operation: 'resume' } },
  })
  const enqScraperTask = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.enqueueTask', input: { kind: 'weekly_hot', platforms: ['xiaohongshu'], keywords: ['Seedance'], prioritize: true } },
  })
  assert.equal(enqScraperTask.status, 200)
  const claimScraperTask = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: { action: 'ops.workerHeartbeat', input: { workerId: 'macmini', state: 'idle', claimNext: true } },
  })
  const activeClaimed = claimScraperTask.json.claimedTask
  assert.equal(activeClaimed.id, enqScraperTask.json.task.id)

  const scraperIngest = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'topics.importWeeklyHot',
      input: {
        taskId: activeClaimed.id,
        attemptId: activeClaimed.attemptId,
        source: 'macmini_worker',
        items: [{
          sourcePostId: 'xiaohongshu:67b1c2d3e4f5012345678901',
          platform: 'xiaohongshu',
          postId: '67b1c2d3e4f5012345678901',
          url: 'https://www.xiaohongshu.com/explore/67b1c2d3e4f5012345678901?xsec_token=AbCdEfGhIjKlMn123456&xsec_source=pc_search',
          appDeeplink: 'xhsdiscover://item/67b1c2d3e4f5012345678901',
          permanentSearchUrl: 'https://www.xiaohongshu.com/search_result?keyword=Seedance%20%E6%B5%8B%E8%AF%95%E4%BD%9C%E8%80%85',
          title: 'Mac mini 实抓高赞小红书视频',
          sourceAuthor: '测试作者',
          author: '测试作者',
          description: '详细拆解运镜与提示词结构',
          likes: 8600,
          likesLabel: '8600',
          publishedAt: '2026-12-23',
          thumbnail: 'https://sns-webpic-qc.xhscdn.com/20261224/cover.jpg',
          keyword: 'Seedance',
          capturedAt: '2026-12-24T10:00:00Z',
        }],
      },
    },
  })
  assert.equal(scraperIngest.status, 200)
  assert.equal(scraperIngest.json.added, 1)
  assert.equal(scraperIngest.json.runId, activeClaimed.id)
  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: { action: 'ops.updateWorkerTask', input: { taskId: activeClaimed.id, attemptId: activeClaimed.attemptId, status: 'succeeded' } },
  })

  const topicsRes = await call('/api/workbench?topics=1')
  const savedCard = topicsRes.json.items.find(i => i.postId === '67b1c2d3e4f5012345678901')
  assert.ok(savedCard)
  assert.equal(savedCard.appDeeplink, 'xhsdiscover://item/67b1c2d3e4f5012345678901')
  assert.ok(savedCard.permanentSearchUrl.includes('xiaohongshu.com/search_result'))
  assert.equal(savedCard.thumbnail, 'https://sns-webpic-qc.xhscdn.com/20261224/cover.jpg')

  // 先清理之前历史未处理报错，使初始红点归零
  await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.acknowledgeErrors', input: { all: true } },
  })

  // 2. 小红书双小号：1号正常 / 2号需验证 -> 亮黄点（warningCount=1, unresolvedErrorCount=0）
  const singleBlockedHb = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.workerHeartbeat',
      input: {
        workerId: 'macmini',
        workerName: 'Mac mini 抓取机',
        state: 'error',
        alert: '[xiaohongshu:xhs-backup] 触发登录或安全验证，已0重试挂起该小号并关闭其任务空间',
        xhsAccounts: {
          default: { status: 'ok', lastSuccessAt: '2026-12-24T10:01:00Z' },
          'xhs-backup': { status: 'blocked', blockedAt: '2026-12-24T10:02:00Z', keyword: 'Seedance' },
        },
      },
    },
  })
  assert.equal(singleBlockedHb.status, 200)
  assert.equal(singleBlockedHb.json.claimedTask, null)

  const warnAlert = await readOpsAlertSummary()
  assert.equal(warnAlert.unresolvedErrorCount, 0)
  assert.equal(warnAlert.warningCount, 1)
  assert.equal(warnAlert.hasWarning, true)
  assert.match(warnAlert.warningSummary, /1号正常 \/ 2号需验证/)

  const warnMonitor = await call('/api/workbench?opsMonitor=1')
  assert.equal(warnMonitor.json.xhsAccountsAlert.lamp, 'yellow')
  assert.equal(warnMonitor.json.xhsAccountsAlert.summary, '1号正常 / 2号需验证')
  assert.equal(warnMonitor.json.platforms.find(p => p.platform === 'xiaohongshu').lamp, 'yellow')

  // 3. 小红书双小号：双号均需验证 -> 升级为红点（unresolvedErrorCount=1）
  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.workerHeartbeat',
      input: {
        workerId: 'macmini',
        state: 'error',
        alert: '[xiaohongshu] 2 个小红书小号均处于需验证/登录状态',
        xhsAccounts: {
          default: { status: 'blocked', blockedAt: '2026-12-24T10:05:00Z', keyword: 'AI短片' },
          'xhs-backup': { status: 'blocked', blockedAt: '2026-12-24T10:02:00Z', keyword: 'Seedance' },
        },
      },
    },
  })
  const dualErrAlert = await readOpsAlertSummary()
  assert.equal(dualErrAlert.unresolvedErrorCount, 1)
  assert.equal(dualErrAlert.hasUnresolvedError, true)

  const dualMonitor = await call('/api/workbench?opsMonitor=1')
  assert.equal(dualMonitor.json.xhsAccountsAlert.lamp, 'red')
  assert.equal(dualMonitor.json.xhsAccountsAlert.summary, '双号均需验证')

  // 4. 在后台点击「已扫码恢复双号」重置 -> 先置为待检测（idle），红点与黄点清零，并自动入队 verify_login 待节点确认后变绿 (QA #9)
  const resetRes = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.manageQueue', input: { operation: 'resetXhsSlot', slot: 'all' } },
  })
  assert.equal(resetRes.status, 200)
  assert.equal(resetRes.json.unresolvedErrorCount, 0)
  assert.equal(resetRes.json.warningCount, 0)
  assert.equal(resetRes.json.xhsAccountsAlert.lamp, 'idle')
  assert.equal(resetRes.json.xhsAccountsAlert.summary, '1号待核验 / 2号待核验')

  // 5. 验证抖音心跳在线状态：心跳上报 douyinAccount=ok 时，抖音状态灯直接亮绿灯；掉线时亮红灯并触发红点告警
  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.workerHeartbeat',
      input: {
        workerId: 'macmini',
        state: 'idle',
        claimNext: false,
        douyinAccount: { status: 'ok', slot: 'default', checkedAt: '2026-12-24T12:00:00Z' },
        bilibiliAccount: { status: 'ok', checkedAt: '2026-12-24T12:00:00Z' },
      },
    },
  })
  const dyOnlineView = await call('/api/workbench?opsMonitor=1')
  assert.equal(dyOnlineView.json.douyinAccountAlert.lamp, 'green')
  assert.equal(dyOnlineView.json.douyinAccountAlert.summary, '在线正常')

  // 模拟抖音登录态失效或需验证 -> 红灯 + unresolvedErrorCount 增加
  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.workerHeartbeat',
      input: {
        workerId: 'macmini',
        state: 'idle',
        claimNext: false,
        douyinAccount: { status: 'offline', slot: 'default', checkedAt: '2026-12-24T12:30:00Z', reason: '登录会话过期' },
      },
    },
  })
  const dyOffView = await call('/api/workbench?opsMonitor=1')
  assert.equal(dyOffView.json.douyinAccountAlert.lamp, 'red')
  assert.equal(dyOffView.json.platforms.find(p => p.platform === 'douyin').lamp, 'red')
  assert.equal(dyOffView.json.unresolvedErrorCount, 1)

  // 重新检测到抖音核验在线心跳后自动恢复绿灯并灭红点
  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.workerHeartbeat',
      input: {
        workerId: 'macmini',
        state: 'idle',
        claimNext: false,
        douyinAccount: { status: 'ok', slot: 'default', checkedAt: '2026-12-24T12:35:00Z', verifiedAt: '2026-12-24T12:35:00Z' },
      },
    },
  })
  const dyRecView = await call('/api/workbench?opsMonitor=1')
  assert.equal(dyRecView.json.douyinAccountAlert.lamp, 'green')
  assert.equal(dyRecView.json.unresolvedErrorCount, 0)
})

test('海外三平台（X / TikTok / Instagram）刷流收藏入库、心跳在线绿灯与掉线红点流转', async () => {
  process.env.VF_AUTOMATION_API_KEY = 'vf-auto-secret-2026-test-key'
  const authHeaders = { 'X-VF-Automation-Key': 'vf-auto-secret-2026-test-key' }

  // 1. 保存含海外平台的规则（X / TikTok / Instagram）以及自动收藏与刷流步数
  const cfgRes = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'topics.saveWeeklyHotConfig',
      input: {
        enabled: true,
        frequency: 'daily',
        runTime: '10:00',
        platforms: ['xiaohongshu', 'douyin', 'bilibili', 'x', 'tiktok', 'instagram'],
        keywords: ['Seedance', 'Vibe Coding'],
        thresholds: {
          minLikes: {
            xiaohongshu: 1000,
            douyin: 5000,
            bilibili: 2000,
            x: 500,
            tiktok: 5000,
            instagram: 2000,
          },
          publishWindowDays: 7,
          maxItemsPerKeyword: 10,
          maxItemsPerRun: 50,
          enforceMinLikes: true,
        },
        overseas: {
          autoBookmark: true,
          feedStepsPerPlatform: 12,
          xSearchKeywords: ['AI video', 'Vibe Coding'],
        },
      },
    },
  })
  assert.equal(cfgRes.status, 200)
  assert.deepEqual(cfgRes.json.config.platforms, ['xiaohongshu', 'douyin', 'bilibili', 'x', 'tiktok', 'instagram'])
  assert.equal(cfgRes.json.config.overseas.autoBookmark, true)
  assert.equal(cfgRes.json.config.overseas.feedStepsPerPlatform, 12)

  // 2. 派发独立「海外刷流」串行队列任务（无需国内关键词校验阻断）
  const enqOv = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'ops.enqueueTask',
      input: { kind: 'overseas_feed', platforms: ['x', 'tiktok', 'instagram'] },
    },
  })
  assert.equal(enqOv.status, 200)
  assert.equal(enqOv.json.task.kind, 'overseas_feed')
  assert.deepEqual(enqOv.json.task.platforms, ['x', 'tiktok', 'instagram'])
  assert.equal(enqOv.json.task.title, '低频个性化刷流与收藏（X / TikTok / Instagram）')

  // 3. 七个平台中，检查本次上报的 X / TikTok / Instagram 是否全部亮绿灯
  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.workerHeartbeat',
      input: {
        workerId: 'macmini',
        state: 'idle',
        claimNext: false,
        xAccount: { status: 'ok', slot: 'default', checkedAt: '2026-12-24T13:00:00Z' },
        tiktokAccount: { status: 'ok', slot: 'default', checkedAt: '2026-12-24T13:00:00Z' },
        instagramAccount: { status: 'ok', slot: 'default', checkedAt: '2026-12-24T13:00:00Z' },
      },
    },
  })
  const online = await call('/api/workbench?opsMonitor=1')
  assert.equal(online.json.platforms.length, 7)
  for (const k of ['x', 'tiktok', 'instagram']) {
    const p = online.json.platforms.find(row => row.platform === k)
    assert.equal(p.lamp, 'green', `${k} should be green`)
  }
  assert.equal(online.json.unresolvedErrorCount, 0)

  // 4. 导入海外三平台高赞记录（验证 canonicalPostKey 去重、黄白本人 @huangbai_ 过滤、sourceBookmarked 标记与海外来源筛选）
  const ovImport = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'topics.importWeeklyHot',
      input: {
        runId: 'overseas-cruise-test-01',
        platforms: ['x', 'tiktok', 'instagram'],
        items: [
          {
            platform: 'x',
            url: 'https://x.com/RezAIT00/status/2135379666839933154',
            sourcePostId: 'x:2135379666839933154',
            postId: '2135379666839933154',
            title: 'Opus 5.6 photorealistic POV video workflow',
            author: 'RezAIT00',
            likes: 3225,
            publishedAt: '2026-12-22',
            capturedAt: '2026-12-24T13:02:00Z',
            keyword: '周高赞:AI video',
            bookmarked: true,
            captureMode: 'weekly_search',
          },
          {
            platform: 'tiktok',
            url: 'https://www.tiktok.com/@hackswithbanks4/video/7722072000088362246',
            sourcePostId: 'tiktok:7722072000088362246',
            postId: '7722072000088362246',
            title: 'New AI coding agent workflow demo',
            author: 'hackswithbanks4',
            likes: 88500,
            keyword: 'ForYou刷流',
            bookmarked: true,
            captureMode: 'feed_scroll',
          },
          {
            platform: 'instagram',
            url: 'https://www.instagram.com/reel/Dg2nB2OCvce/',
            sourcePostId: 'instagram:Dg2nB2OCvce',
            postId: 'Dg2nB2OCvce',
            title: 'Explaining vibe coding in 3 sentences',
            author: 'kipbuildss',
            likes: 228000,
            keyword: 'Reels刷流',
            bookmarked: true,
            captureMode: 'feed_scroll',
          },
          // 黄白本人 TikTok 账号 @huangbai_ 作品应被自动过滤
          {
            platform: 'tiktok',
            url: 'https://www.tiktok.com/@huangbai_/video/7722072000088399999',
            title: '黄白自己的海外视频不应混入参考库',
            author: 'huangbai_',
            likes: 50000,
            keyword: 'ForYou刷流',
          },
        ],
        platformResults: [
          { platform: 'x', keyword: '周高赞:AI video', status: 'ok', found: 8, aboveThreshold: 1 },
          { platform: 'tiktok', keyword: 'ForYou刷流', status: 'ok', found: 10, aboveThreshold: 1 },
          { platform: 'instagram', keyword: 'Reels刷流', status: 'ok', found: 10, aboveThreshold: 1 },
        ],
      },
    },
  })
  assert.equal(ovImport.status, 200)
  assert.equal(ovImport.json.added, 3)
  assert.equal(ovImport.json.skipped, 1)

  const allTopics = (await call('/api/workbench?topics=1')).json.items
  const ovMatched = allTopics.filter(i => matchesTopicSourceChannel(i, 'overseas_hot'))
  assert.equal(ovMatched.length, 3)
  assert.ok(ovMatched.every(i => i.sourceBookmarked === true))

  // 5. 模拟 TikTok 刷流遇到滑块验证码掉线 -> TikTok 变红灯且侧边栏红点 +1；恢复后灭红点
  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.workerHeartbeat',
      input: {
        workerId: 'macmini',
        state: 'error',
        claimNext: false,
        tiktokAccount: { status: 'blocked', slot: 'default', checkedAt: '2026-12-24T13:20:00Z', reason: 'TikTok 触发滑块验证' },
      },
    },
  })
  const ttBlocked = await call('/api/workbench?opsMonitor=1')
  assert.equal(ttBlocked.json.tiktokAccountAlert.lamp, 'red')
  assert.equal(ttBlocked.json.platforms.find(p => p.platform === 'tiktok').lamp, 'red')
  assert.equal(ttBlocked.json.unresolvedErrorCount, 1)

  const resetTt = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.manageQueue', input: { operation: 'resetPlatformAccount', platform: 'tiktok' } },
  })
  assert.equal(resetTt.status, 200)
  assert.equal(resetTt.json.tiktokAccountAlert.lamp, 'idle')
  assert.equal(resetTt.json.tiktokAccountAlert.status, 'idle')
  assert.equal(resetTt.json.unresolvedErrorCount, 0)
})

test('Mac mini 机器负载监控 (systemMetrics) + 远程打开登录窗口 / 秒级长轮询指令通道', async () => {
  process.env.VF_AUTOMATION_API_KEY = 'vf-auto-secret-2026-test-key'
  const authHeaders = { 'X-VF-Automation-Key': 'vf-auto-secret-2026-test-key' }

  // 1. 未登录访客不可下发远程控制指令；无 API Key 不可拉取或回执指令
  const guestSend = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    body: { action: 'ops.sendWorkerCommand', input: { command: 'refresh_metrics' } },
  })
  assert.equal(guestSend.status, 401)

  const noKeyPoll = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    body: { action: 'ops.pollWorkerCommands', input: { waitMs: 0 } },
  })
  assert.equal(noKeyPoll.status, 401)

  // 2. 心跳上报机器负载指标（含高内存 + NAS 未挂载告警评估）
  const hbLoad = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.workerHeartbeat',
      input: {
        workerId: 'macmini',
        host: 'huangbaideMac-mini.local',
        state: 'idle',
        claimNext: false,
        systemMetrics: {
          cpuPercent: 34.6,
          loadAvg1m: 2.15,
          loadAvg5m: 1.84,
          cpuCores: 10,
          memUsedGb: 14.2,
          memTotalGb: 16.0,
          diskFreeGb: 182.5,
          diskTotalGb: 460.4,
          nasMounted: false,
          nasName: 'SANDISK ELE',
          uptimeSeconds: 172900,
          egoProcessCount: 18,
          egoMemMb: 2640,
        },
      },
    },
  })
  assert.equal(hbLoad.status, 200)
  assert.equal(hbLoad.json.worker.systemMetrics.cpuPercent, 34.6)
  assert.equal(hbLoad.json.worker.systemMetrics.memPercent, 88.8)
  assert.equal(hbLoad.json.worker.systemMetrics.level, 'high')
  assert.equal(hbLoad.json.worker.systemMetrics.lamp, 'red')
  assert.ok(hbLoad.json.worker.systemMetrics.warnings.some(w => w.includes('内存占用偏高')))
  assert.ok(hbLoad.json.worker.systemMetrics.warnings.some(w => w.includes('SANDISK ELE 未挂载')))

  // 3. 管理员点击「在 Mac mini 打开小红书小号2（备用槽）」+ 30 秒内重复点击去重防连开
  const openCmd1 = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'ops.sendWorkerCommand',
      input: { command: 'open_platform', platform: 'xiaohongshu', slot: 'xhs-backup' },
    },
  })
  assert.equal(openCmd1.status, 200)
  assert.equal(openCmd1.json.deduplicated, false)
  assert.equal(openCmd1.json.command.platform, 'xiaohongshu')
  assert.equal(openCmd1.json.command.slot, 'xhs-backup')
  assert.equal(openCmd1.json.command.targetUrl, 'https://www.xiaohongshu.com/explore')

  const openCmdDup = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'ops.sendWorkerCommand',
      input: { command: 'open_platform', platform: 'xiaohongshu', slot: 'xhs-backup' },
    },
  })
  assert.equal(openCmdDup.status, 200)
  assert.equal(openCmdDup.json.deduplicated, true)
  assert.equal(openCmdDup.json.command.id, openCmd1.json.command.id)

  // Mac mini 拉取并执行该打开窗口指令
  const poll1 = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: { action: 'ops.pollWorkerCommands', input: { waitMs: 0 } },
  })
  assert.equal(poll1.status, 200)
  assert.equal(poll1.json.commands.length, 1)
  assert.equal(poll1.json.commands[0].id, openCmd1.json.command.id)
  assert.equal(poll1.json.commands[0].status, 'executing')

  // 回执执行结果（验证自动脱敏 + 同步刷新正常负载和双号登录态）
  const report1 = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.reportWorkerCommand',
      input: {
        commandId: openCmd1.json.command.id,
        status: 'succeeded',
        resultSummary: '已在备用槽打开小红书 web_session=secret_cookie_should_be_masked',
        systemMetrics: {
          cpuPercent: 18.2,
          loadAvg1m: 1.12,
          loadAvg5m: 1.05,
          cpuCores: 10,
          memUsedGb: 9.6,
          memTotalGb: 16.0,
          diskFreeGb: 182.4,
          diskTotalGb: 460.4,
          nasMounted: true,
          nasName: 'SANDISK ELE',
          nasFreeGb: 1860.5,
          nasTotalGb: 1862.8,
          uptimeSeconds: 173000,
          egoProcessCount: 20,
          egoMemMb: 2810,
        },
        xhsAccounts: {
          default: { status: 'ok', lastSuccessAt: '2026-12-24T14:00:00Z' },
          'xhs-backup': { status: 'ok', lastSuccessAt: '2026-12-24T14:01:00Z' },
        },
      },
    },
  })
  assert.equal(report1.status, 200)
  assert.ok(!report1.json.command.resultSummary.includes('secret_cookie_should_be_masked'))

  // 4. 验证长轮询秒级唤醒：先把前面遗留的排队抓取任务与管理动作附带的核验指令清空，再让 Mac mini 挂起 waitMs=6000 等待
  const curMon = await call('/api/workbench?opsMonitor=1')
  for (const qt of (curMon.json.queue?.tasks || [])) {
    if (qt.status === 'queued' || qt.status === 'running') {
      await call('/api/workbench', {
        method: 'POST',
        body: { action: 'ops.manageQueue', input: { operation: 'cancel', taskId: qt.id } },
      })
    }
  }
  while (true) {
    const drain = await call('/api/workbench', {
      method: 'POST',
      useCookie: false,
      headers: authHeaders,
      body: { action: 'ops.pollWorkerCommands', input: { waitMs: 0 } },
    })
    if (!drain.json.commands?.length) break
    for (const c of drain.json.commands) {
      await call('/api/workbench', {
        method: 'POST',
        useCookie: false,
        headers: authHeaders,
        body: { action: 'ops.reportWorkerCommand', input: { commandId: c.id, status: 'succeeded', verified: true } },
      })
    }
  }

  // 4.0 P0-03 回归：模拟客户端长轮询中途断线（TCP 断开），断线连接不得抢走后续派发的指令
  const abortCtrl = new AbortController()
  const abortedPoll = fetch(base + '/api/workbench', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders },
    body: JSON.stringify({ action: 'ops.pollWorkerCommands', input: { waitMs: 8000 } }),
    signal: abortCtrl.signal,
  }).catch(() => null)
  await new Promise(r => setTimeout(r, 60))
  abortCtrl.abort()
  await abortedPoll
  await new Promise(r => setTimeout(r, 40))

  const afterDisconnectCmd = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.sendWorkerCommand', input: { command: 'refresh_metrics' } },
  })
  assert.equal(afterDisconnectCmd.status, 200)
  const reconnectPoll = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: { action: 'ops.pollWorkerCommands', input: { waitMs: 0 } },
  })
  assert.equal(reconnectPoll.json.commands.length, 1, 'Reconnecting worker must receive command without loss')
  assert.equal(reconnectPoll.json.commands[0].id, afterDisconnectCmd.json.command.id)
  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: { action: 'ops.reportWorkerCommand', input: { commandId: afterDisconnectCmd.json.command.id, status: 'succeeded' } },
  })

  // 4.1 正常长轮询秒级唤醒（等待 6 秒后再发避免触发 5 秒去重）
  await new Promise(r => setTimeout(r, 100))
  const t0 = Date.now()
  const longPollPromise = call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: { action: 'ops.pollWorkerCommands', input: { waitMs: 6000 } },
  })
  await new Promise(r => setTimeout(r, 80))
  const refreshCmd = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.sendWorkerCommand', input: { command: 'open_platform', platform: 'bilibili', slot: 'default' } },
  })
  assert.equal(refreshCmd.status, 200)
  const woken = await longPollPromise
  const elapsedMs = Date.now() - t0
  assert.ok(elapsedMs < 1500, `Expected instant wakeup <1500ms, got ${elapsedMs}ms`)
  assert.equal(woken.json.commands.length, 1)
  assert.equal(woken.json.commands[0].id, refreshCmd.json.command.id)

  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.reportWorkerCommand',
      input: {
        commandId: refreshCmd.json.command.id,
        status: 'succeeded',
        resultSummary: '已在默认槽打开 B站',
      },
    },
  })

  const finalView = await call('/api/workbench?opsMonitor=1')
  assert.equal(finalView.json.worker.systemMetrics.level, 'normal')
  assert.equal(finalView.json.worker.systemMetrics.lamp, 'green')
  assert.equal(finalView.json.worker.systemMetrics.nasMounted, true)

  // 5. P0-01 / P0-02 / P0-05 / P1-11 回归：远程隔空扫码会话绑定、刷新销毁旧码、迟到旧回执丢弃、verified===false 不误判通过、跨账号隔离
  const qrCmd1 = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'ops.sendWorkerCommand',
      input: { command: 'capture_login_qr', platform: 'xiaohongshu', slot: 'xhs-backup', qrSessionId: 'qrs-test-1' },
    },
  })
  assert.equal(qrCmd1.status, 200)
  const pollQr1 = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: { action: 'ops.pollWorkerCommands', input: { waitMs: 0 } },
  })
  assert.equal(pollQr1.json.commands[0].id, qrCmd1.json.command.id)

  const tinyPng1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const tinyPng2 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAQAAADYv8WvAAAADklEQVR42mNk+M/AQAIAAfsB/ch269YAAAAASUVORK5CYII='
  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.reportWorkerCommand',
      input: {
        commandId: qrCmd1.json.command.id,
        status: 'succeeded',
        resultSummary: '已截取第 1 张二维码',
        qrImageDataUrl: tinyPng1,
        xhsAccounts: {
          default: { status: 'ok', lastSuccessAt: '2026-12-24T14:00:00Z' },
          'xhs-backup': { status: 'blocked', blockedAt: '2026-12-24T14:02:00Z' },
        },
      },
    },
  })

  // 未登录访客与其他登录成员均不能偷看当前发起人的扫码截图 (P0-05)
  const guestQr = await call(`/api/workbench?opsQrSnapshot=1&platform=xiaohongshu&slot=xhs-backup&commandId=${qrCmd1.json.command.id}`, { useCookie: false })
  assert.equal(guestQr.status, 401)

  const member2Reg = await fetch(base + '/api/workbench', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'account.register',
      input: { name: '同事乙', email: 'colleague-b@example.com', password: 'password123' },
    }),
  })
  const member2Json = await member2Reg.json()
  const member2Cookie = (member2Reg.headers.get('set-cookie') || '').split(';')[0]
  // 普通成员完全不可访问运维扫码接口（403）
  const memberCrossQr = await call(`/api/workbench?opsQrSnapshot=1&platform=xiaohongshu&slot=xhs-backup&commandId=${qrCmd1.json.command.id}`, {
    useCookie: false,
    headers: { Cookie: member2Cookie },
  })
  assert.equal(memberCrossQr.status, 403, 'Non-super-admin must be denied opsQrSnapshot')

  // 即便同为超级管理员的另一账号，也不能偷看当前发起人的扫码截图 (P0-05)
  const promoteB = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'account.assignRole', input: { accountId: member2Json.user.id, roleId: 'admin' } },
  })
  assert.equal(promoteB.status, 200)
  const crossUserQr = await call(`/api/workbench?opsQrSnapshot=1&platform=xiaohongshu&slot=xhs-backup&commandId=${qrCmd1.json.command.id}`, {
    useCookie: false,
    headers: { Cookie: member2Cookie },
  })
  assert.equal(crossUserQr.status, 200)
  assert.equal(crossUserQr.json.available, false, 'Other super admin must not access initiator QR image')

  // 发起人本人按 commandId 可读
  const authedQr1 = await call(`/api/workbench?opsQrSnapshot=1&platform=xiaohongshu&slot=xhs-backup&commandId=${qrCmd1.json.command.id}`)
  assert.equal(authedQr1.json.available, true)
  assert.equal(authedQr1.json.imageDataUrl, tinyPng1)

  // P0-01：点击「刷新二维码截图」发起新会话 qrs-test-2 时，旧截图必须立即不可读，防止刷出新图前误扫旧码
  const qrCmd2 = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'ops.sendWorkerCommand',
      input: { command: 'capture_login_qr', platform: 'xiaohongshu', slot: 'xhs-backup', qrSessionId: 'qrs-test-2' },
    },
  })
  assert.notEqual(qrCmd2.json.command.id, qrCmd1.json.command.id)
  const oldQrAfterRefresh = await call(`/api/workbench?opsQrSnapshot=1&platform=xiaohongshu&slot=xhs-backup&commandId=${qrCmd1.json.command.id}`)
  assert.equal(oldQrAfterRefresh.json.available, false)
  const newQrBeforeReport = await call(`/api/workbench?opsQrSnapshot=1&platform=xiaohongshu&slot=xhs-backup&commandId=${qrCmd2.json.command.id}`)
  assert.equal(newQrBeforeReport.json.available, false)

  // 若用户在出图前直接关闭弹窗，随后 Mac mini 迟到回传 qrCmd2 的截图，服务端必须丢弃不复活 (P0-01)
  await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'ops.clearQrSnapshot',
      input: { platform: 'xiaohongshu', slot: 'xhs-backup', commandId: qrCmd2.json.command.id, qrSessionId: 'qrs-test-2', closeRemoteTab: false },
    },
  })
  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.reportWorkerCommand',
      input: {
        commandId: qrCmd2.json.command.id,
        status: 'succeeded',
        qrImageDataUrl: tinyPng2,
      },
    },
  })
  const lateQrAfterClose = await call(`/api/workbench?opsQrSnapshot=1&platform=xiaohongshu&slot=xhs-backup`)
  assert.equal(lateQrAfterClose.json.available, false, 'Late report after modal close must never resurrect QR image')

  // P1-11：超限大图必须明确标记指令为 failed，不能静默成功却无图
  const qrCmdOversize = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'ops.sendWorkerCommand',
      input: { command: 'capture_login_qr', platform: 'xiaohongshu', slot: 'xhs-backup', qrSessionId: 'qrs-oversize' },
    },
  })
  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: { action: 'ops.pollWorkerCommands', input: { waitMs: 0 } },
  })
  const repOversize = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.reportWorkerCommand',
      input: {
        commandId: qrCmdOversize.json.command.id,
        status: 'succeeded',
        qrImageDataUrl: 'data:image/jpeg;base64,' + 'A'.repeat(760_000),
      },
    },
  })
  assert.equal(repOversize.json.command.status, 'failed')

  // 重新正常截取 qrs-test-3，测试 P0-02：verified === false 时绝不销毁二维码、也不误判恢复在线
  const qrCmd3 = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'ops.sendWorkerCommand',
      input: { command: 'capture_login_qr', platform: 'xiaohongshu', slot: 'xhs-backup', qrSessionId: 'qrs-test-3' },
    },
  })
  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: { action: 'ops.pollWorkerCommands', input: { waitMs: 0 } },
  })
  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.reportWorkerCommand',
      input: {
        commandId: qrCmd3.json.command.id,
        status: 'succeeded',
        qrImageDataUrl: tinyPng2,
      },
    },
  })
  const persistedMonitor = await readJson('ops-monitor.json', () => ({}))
  assert.ok(!JSON.stringify(persistedMonitor.data).includes('iVBORw0KGgo'), 'QR image must never be persisted to disk')

  // P0-01：缺少 qrSessionId 的 verify_login 必须直接返回 400
  const verifyNoSessionCmd = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'ops.sendWorkerCommand',
      input: { command: 'verify_login', platform: 'xiaohongshu', slot: 'xhs-backup', captureCommandId: qrCmd3.json.command.id },
    },
  })
  assert.equal(verifyNoSessionCmd.status, 400)

  const verifyFailCmd = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'ops.sendWorkerCommand',
      input: { command: 'verify_login', platform: 'xiaohongshu', slot: 'xhs-backup', captureCommandId: qrCmd3.json.command.id, qrSessionId: 'qrs-test-3' },
    },
  })
  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: { action: 'ops.pollWorkerCommands', input: { waitMs: 0 } },
  })
  const repVerifyUnauthed = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.reportWorkerCommand',
      input: {
        commandId: verifyFailCmd.json.command.id,
        status: 'succeeded',
        verified: false,
        resultSummary: '暂未检测到有效登录会话',
        // 即使节点顺带上报了默认槽 ok 或旧缓存，xhs-backup 也不得被误刷为 ok 或删图
        xhsAccounts: {
          default: { status: 'ok' },
          'xhs-backup': { status: 'ok' },
        },
      },
    },
  })
  assert.equal(repVerifyUnauthed.json.command.verified, false)
  const stillHasQr = await call(`/api/workbench?opsQrSnapshot=1&platform=xiaohongshu&slot=xhs-backup&commandId=${qrCmd3.json.command.id}`)
  assert.equal(stillHasQr.json.available, true, 'QR must remain available when verified === false')

  // P0-04：有活跃未销毁扫码会话时，拒绝下发「释放空闲浏览器内存」（即使传 force: true 也不允许越权关闭）
  const recycleDuringQr = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.sendWorkerCommand', input: { command: 'recycle_browsers', force: true } },
  })
  assert.equal(recycleDuringQr.status, 409)

  // P0-02 缺项与矛盾摘要回归：缺 status、缺目标字段、缺少目标槽 ok 摘要、槽位内外矛盾或 passiveProbe=true 摘要一律拒绝通过核验
  await new Promise(r => setTimeout(r, 20))
  const verifyMissingFieldsCmd = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'ops.sendWorkerCommand',
      input: { command: 'verify_login', platform: 'xiaohongshu', slot: 'xhs-backup', captureCommandId: qrCmd3.json.command.id, qrSessionId: 'qrs-test-3' },
    },
  })
  const pollMissingFields = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: { action: 'ops.pollWorkerCommands', input: { waitMs: 0 } },
  })
  const repNoStatus = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.reportWorkerCommand',
      input: {
        commandId: verifyMissingFieldsCmd.json.command.id,
        claimId: pollMissingFields.json.commands[0].claimId,
        verified: true,
        verifiedPlatform: 'xiaohongshu',
        verifiedSlot: 'xhs-backup',
        captureCommandId: qrCmd3.json.command.id,
        xhsAccounts: { 'xhs-backup': { status: 'ok' } },
      },
    },
  })
  assert.equal(repNoStatus.status, 400, 'missing status must be rejected')

  const repNoSummary = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.reportWorkerCommand',
      input: {
        commandId: verifyMissingFieldsCmd.json.command.id,
        claimId: pollMissingFields.json.commands[0].claimId,
        status: 'succeeded',
        verified: true,
        verifiedPlatform: 'xiaohongshu',
        verifiedSlot: 'xhs-backup',
        captureCommandId: qrCmd3.json.command.id,
      },
    },
  })
  assert.equal(repNoSummary.json.command.verified, false, 'missing account summary must fail closed')
  const stillQrAfterNoSummary = await call(`/api/workbench?opsQrSnapshot=1&platform=xiaohongshu&slot=xhs-backup&commandId=${qrCmd3.json.command.id}`)
  assert.equal(stillQrAfterNoSummary.json.available, true)

  // P0-02 矛盾槽位摘要与 passiveProbe=true 摘要回归：不得删图也不得将挂起槽转绿
  await new Promise(r => setTimeout(r, 4100))
  const verifyConflictSlotCmd = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'ops.sendWorkerCommand',
      input: { command: 'verify_login', platform: 'xiaohongshu', slot: 'xhs-backup', captureCommandId: qrCmd3.json.command.id, qrSessionId: 'qrs-test-3' },
    },
  })
  const pollConflictSlot = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: { action: 'ops.pollWorkerCommands', input: { waitMs: 0 } },
  })
  const repConflictSlot = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.reportWorkerCommand',
      input: {
        commandId: verifyConflictSlotCmd.json.command.id,
        claimId: pollConflictSlot.json.commands[0].claimId,
        status: 'succeeded',
        verified: true,
        verifiedPlatform: 'xiaohongshu',
        verifiedSlot: 'xhs-backup',
        captureCommandId: qrCmd3.json.command.id,
        xhsAccounts: {
          'xhs-backup': { slot: 'default', status: 'ok' },
        },
      },
    },
  })
  assert.equal(repConflictSlot.json.command.verified, false, 'contradictory inner slot summary must be rejected')
  const stillQrAfterConflict = await call(`/api/workbench?opsQrSnapshot=1&platform=xiaohongshu&slot=xhs-backup&commandId=${qrCmd3.json.command.id}`)
  assert.equal(stillQrAfterConflict.json.available, true)

  await new Promise(r => setTimeout(r, 4100))
  const verifyPassiveSummaryCmd = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'ops.sendWorkerCommand',
      input: { command: 'verify_login', platform: 'xiaohongshu', slot: 'xhs-backup', captureCommandId: qrCmd3.json.command.id, qrSessionId: 'qrs-test-3' },
    },
  })
  const pollPassiveSummary = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: { action: 'ops.pollWorkerCommands', input: { waitMs: 0 } },
  })
  const repPassiveSummary = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.reportWorkerCommand',
      input: {
        commandId: verifyPassiveSummaryCmd.json.command.id,
        claimId: pollPassiveSummary.json.commands[0].claimId,
        status: 'succeeded',
        verified: true,
        verifiedPlatform: 'xiaohongshu',
        verifiedSlot: 'xhs-backup',
        captureCommandId: qrCmd3.json.command.id,
        xhsAccounts: {
          'xhs-backup': { status: 'ok', passiveProbe: true },
        },
      },
    },
  })
  assert.equal(repPassiveSummary.json.command.verified, false, 'passiveProbe summary must be rejected for verify_login')

  // 真正扫码成功（verified: true + 完整 6 项无冲突证据）后：自动销毁内存二维码并把目标槽恢复为 ok
  await new Promise(r => setTimeout(r, 4100))
  const verifyOkCmd = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'ops.sendWorkerCommand',
      input: { command: 'verify_login', platform: 'xiaohongshu', slot: 'xhs-backup', captureCommandId: qrCmd3.json.command.id, qrSessionId: 'qrs-test-3' },
    },
  })
  const pollVerifyOk = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: { action: 'ops.pollWorkerCommands', input: { waitMs: 0 } },
  })
  const verifyOkIso = new Date(Date.now() + 1000).toISOString()
  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.reportWorkerCommand',
      input: {
        commandId: verifyOkCmd.json.command.id,
        claimId: pollVerifyOk.json.commands[0].claimId,
        status: 'succeeded',
        verified: true,
        verifiedPlatform: 'xiaohongshu',
        verifiedSlot: 'xhs-backup',
        captureCommandId: qrCmd3.json.command.id,
        resultSummary: '扫码核验通过',
        xhsAccounts: {
          default: { status: 'ok', lastSuccessAt: '2026-12-24T14:00:00Z' },
          'xhs-backup': { status: 'ok', lastSuccessAt: verifyOkIso, verifiedAt: verifyOkIso },
        },
      },
    },
  })
  const burnedQr = await call(`/api/workbench?opsQrSnapshot=1&platform=xiaohongshu&slot=xhs-backup&commandId=${qrCmd3.json.command.id}`)
  assert.equal(burnedQr.json.available, false)

  // 6. 空闲浏览器一键释压互斥：忙碌时 (busy) 拒绝，且若空闲入队后节点先领了抓取任务变 busy，轮询会自动取消释压
  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.workerHeartbeat',
      input: { workerId: 'macmini', state: 'busy', claimNext: false },
    },
  })
  const busyRecycle = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.sendWorkerCommand', input: { command: 'recycle_browsers', force: true } },
  })
  assert.equal(busyRecycle.status, 409)

  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.workerHeartbeat',
      input: { workerId: 'macmini', state: 'idle', claimNext: false },
    },
  })
  const idleRecycle = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.sendWorkerCommand', input: { command: 'recycle_browsers' } },
  })
  assert.equal(idleRecycle.status, 200)
  assert.equal(idleRecycle.json.command.command, 'recycle_browsers')

  // 模拟节点在领取释压前变更为 busy：pollWorkerCommands 必须自动跳过并取消该条 recycle_browsers，绝不发给忙碌节点
  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.workerHeartbeat',
      input: { workerId: 'macmini', state: 'busy', claimNext: false },
    },
  })
  const pollWhileBusy = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: { action: 'ops.pollWorkerCommands', input: { waitMs: 0 } },
  })
  assert.equal(pollWhileBusy.json.commands.length, 0)
  const checkCanceled = await call(`/api/workbench?opsCommand=${idleRecycle.json.command.id}`)
  assert.equal(checkCanceled.json.command.status, 'canceled')
})

test('Mac mini worker actively probes dual Xiaohongshu sub-accounts, enforces fail-closed browser idle/verify/JSON redaction, and handles all external volume cases', async () => {
  process.env.VF_AUTOMATION_API_KEY = 'vf-auto-secret-2026-test-key'
  const authHeaders = { 'X-VF-Automation-Key': 'vf-auto-secret-2026-test-key' }
  const tinyPngA = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const tinyPngB = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAQAAADYv8WvAAAADklEQVR42mNk+M/AQAIAAfsB/ch269YAAAAASUVORK5CYII='

  // 1. P0-01 & P0-05 & P1-13 HTTP 回归：图片产出前拒绝派发核验；未认领核验拒绝回执；执行中核验被刷新取代时先标记取消、阻塞同槽并发领新截图，待其结算后再领新截图且绝不删新图
  const capA = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.sendWorkerCommand', input: { command: 'capture_login_qr', platform: 'douyin', slot: 'default', qrSessionId: 'qrs-cross-A' } },
  })
  // 图片尚未回传发布前派发核验 -> 409
  const preImageVer = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.sendWorkerCommand', input: { command: 'verify_login', platform: 'douyin', slot: 'default', captureCommandId: capA.json.command.id, qrSessionId: 'qrs-cross-A' } },
  })
  assert.equal(preImageVer.status, 409, 'verify_login before QR snapshot exists must return 409')

  const pollA = await call('/api/workbench', { method: 'POST', useCookie: false, headers: authHeaders, body: { action: 'ops.pollWorkerCommands', input: { waitMs: 0 } } })
  assert.equal(pollA.json.commands[0].id, capA.json.command.id)
  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: { action: 'ops.reportWorkerCommand', input: { commandId: capA.json.command.id, claimId: pollA.json.commands[0].claimId, status: 'succeeded', qrImageDataUrl: tinyPngA } },
  })

  // P1-12：已发布二维码后派发核验，但在未认领前直接回执必须返回 409
  const verA = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.sendWorkerCommand', input: { command: 'verify_login', platform: 'douyin', slot: 'default', captureCommandId: capA.json.command.id, qrSessionId: 'qrs-cross-A' } },
  })
  assert.equal(verA.status, 200)
  const unclaimedRep = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: { action: 'ops.reportWorkerCommand', input: { commandId: verA.json.command.id, status: 'succeeded', verified: true } },
  })
  assert.equal(unclaimedRep.status, 409)

  const pollVerA = await call('/api/workbench', { method: 'POST', useCookie: false, headers: authHeaders, body: { action: 'ops.pollWorkerCommands', input: { waitMs: 0 } } })
  assert.equal(pollVerA.json.commands[0].id, verA.json.command.id)

  // 另一账号尝试清理或占用同一槽位：普通成员直接 403；升为另一位超管后也不得销毁或抢占发起人 A 的二维码 (P0-05)
  const peerReg = await fetch(base + '/api/workbench', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'account.register', input: { name: '同事丙', email: 'colleague-c@example.com', password: 'password123' } }),
  })
  const peerJson = await peerReg.json()
  const peerCookie = (peerReg.headers.get('set-cookie') || '').split(';')[0]
  const memberClearDenied = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: { Cookie: peerCookie },
    body: { action: 'ops.clearQrSnapshot', input: { platform: 'douyin', slot: 'default', commandId: capA.json.command.id, qrSessionId: 'qrs-cross-A' } },
  })
  assert.equal(memberClearDenied.status, 403)
  assert.equal((await call('/api/workbench', {
    method: 'POST',
    body: { action: 'account.assignRole', input: { accountId: peerJson.user.id, roleId: 'admin' } },
  })).status, 200)
  const peerClear = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: { Cookie: peerCookie },
    body: { action: 'ops.clearQrSnapshot', input: { platform: 'douyin', slot: 'default', commandId: capA.json.command.id, qrSessionId: 'qrs-cross-A' } },
  })
  assert.equal(peerClear.json.burned, false)
  const aStillReadable = await call(`/api/workbench?opsQrSnapshot=1&checkOnly=1&platform=douyin&slot=default&commandId=${capA.json.command.id}`)
  assert.equal(aStillReadable.json.available, true)
  assert.equal(aStillReadable.json.imageDataUrl, undefined, 'checkOnly=1 must not re-send base64 image payload')
  const peerConflictCap = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: { Cookie: peerCookie },
    body: { action: 'ops.sendWorkerCommand', input: { command: 'capture_login_qr', platform: 'douyin', slot: 'default', qrSessionId: 'qrs-peer-conflict' } },
  })
  assert.equal(peerConflictCap.status, 409)
  // P0-05：另一账号对同槽点击「打开登录」(open_platform) 也必须返回 409，不得抢占同一个登录空间
  const peerConflictOpen = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: { Cookie: peerCookie },
    body: { action: 'ops.sendWorkerCommand', input: { command: 'open_platform', platform: 'douyin', slot: 'default' } },
  })
  assert.equal(peerConflictOpen.status, 409)

  // P0-01 & P1-13：verA 正在设备执行中时，发起人刷新进入新会话 B：
  // 1) 旧核验再次派发立即 409；2) verA 尚未回报前轮询不得提前并领 capB；3) verA 回报结算为 canceled 后，capB 正常领取并出图；4) 重投 verA 回执亦绝不删 capB 新图
  const capB = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.sendWorkerCommand', input: { command: 'capture_login_qr', platform: 'douyin', slot: 'default', qrSessionId: 'qrs-cross-B' } },
  })
  const lateSendVerA = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.sendWorkerCommand', input: { command: 'verify_login', platform: 'douyin', slot: 'default', captureCommandId: capA.json.command.id, qrSessionId: 'qrs-cross-A' } },
  })
  assert.equal(lateSendVerA.status, 409, 'superseded QR session verify dispatch must be rejected')

  const pollWhileVerAInFlight = await call('/api/workbench', { method: 'POST', useCookie: false, headers: authHeaders, body: { action: 'ops.pollWorkerCommands', input: { waitMs: 0 } } })
  assert.equal(pollWhileVerAInFlight.json.commands.length, 0, 'must not claim new capture_login_qr while in-flight verify_login has not settled')

  const settledVerA = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.reportWorkerCommand',
      input: {
        commandId: verA.json.command.id,
        claimId: pollVerA.json.commands[0].claimId,
        status: 'succeeded',
        verified: true,
        verifiedPlatform: 'douyin',
        verifiedSlot: 'default',
        captureCommandId: capA.json.command.id,
        douyinAccount: { status: 'ok', slot: 'default' },
      },
    },
  })
  assert.equal(settledVerA.json.command.status, 'canceled')

  const pollB = await call('/api/workbench', { method: 'POST', useCookie: false, headers: authHeaders, body: { action: 'ops.pollWorkerCommands', input: { waitMs: 0 } } })
  assert.equal(pollB.json.commands[0].id, capB.json.command.id)
  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: { action: 'ops.reportWorkerCommand', input: { commandId: capB.json.command.id, claimId: pollB.json.commands[0].claimId, status: 'succeeded', qrImageDataUrl: tinyPngB } },
  })
  // 重投旧会话 A 的核验回执，绝不能删掉新会话 B 的图
  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.reportWorkerCommand',
      input: {
        commandId: verA.json.command.id,
        claimId: pollVerA.json.commands[0].claimId,
        status: 'succeeded',
        verified: true,
        verifiedPlatform: 'douyin',
        verifiedSlot: 'default',
        captureCommandId: capA.json.command.id,
        douyinAccount: { status: 'ok', slot: 'default' },
      },
    },
  })
  const bStillAliveAfterOldVerify = await call(`/api/workbench?opsQrSnapshot=1&platform=douyin&slot=default&commandId=${capB.json.command.id}`)
  assert.equal(bStillAliveAfterOldVerify.json.available, true, 'Old session verify must never burn newer session QR snapshot')

  // P1-13：当核验正在执行时用户关闭弹窗并请求远端关页 -> 截图立即销毁，且待执行中核验结算后自动补投 close_login_tab
  const verBInFlight = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.sendWorkerCommand', input: { command: 'verify_login', platform: 'douyin', slot: 'default', captureCommandId: capB.json.command.id, qrSessionId: 'qrs-cross-B' } },
  })
  const pollVerB = await call('/api/workbench', { method: 'POST', useCookie: false, headers: authHeaders, body: { action: 'ops.pollWorkerCommands', input: { waitMs: 0 } } })
  assert.equal(pollVerB.json.commands[0].id, verBInFlight.json.command.id)
  await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.clearQrSnapshot', input: { platform: 'douyin', slot: 'default', commandId: capB.json.command.id, qrSessionId: 'qrs-cross-B', closeRemoteTab: true } },
  })
  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.reportWorkerCommand',
      input: { commandId: verBInFlight.json.command.id, claimId: pollVerB.json.commands[0].claimId, status: 'failed', error: '用户已关窗' },
    },
  })
  const pollDeferredCloseAfterVer = await call('/api/workbench', { method: 'POST', useCookie: false, headers: authHeaders, body: { action: 'ops.pollWorkerCommands', input: { waitMs: 0 } } })
  assert.equal(pollDeferredCloseAfterVer.json.commands[0]?.command, 'close_login_tab')
  assert.equal(pollDeferredCloseAfterVer.json.commands[0]?.platform, 'douyin')
  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: { action: 'ops.reportWorkerCommand', input: { commandId: pollDeferredCloseAfterVer.json.commands[0].id, claimId: pollDeferredCloseAfterVer.json.commands[0].claimId, status: 'succeeded' } },
  })

  // P0-01 自然过期三种时序（181s 后派发 / 图有效时入队 181s 后领取 / 176s 领取 181s 回报）+ P1-13 已取消指令 75s 租约到期直接终态不重领（直接调用 ops-monitor 模块测试时钟）
  const opsMod = await import('../ops-monitor.mjs')
  const actorDirect = { id: 'usr-exp-test', name: '测试员', username: 'exp@test.local', role: 'admin', isSuperAdmin: true }
  const tBase = Date.now() + 300_000
  // 时序 1：出图后第 181s 派发核验 -> 409
  const expCap1 = await opsMod.sendWorkerCommand({ command: 'capture_login_qr', platform: 'tiktok', slot: 'default', qrSessionId: 'qrs-exp-1' }, actorDirect, tBase)
  const expClaim1 = await opsMod.pollWorkerCommands({ workerId: 'macmini', waitMs: 0 }, { nowMs: tBase + 100 })
  await opsMod.reportWorkerCommand({ commandId: expCap1.command.id, claimId: expClaim1.commands[0].claimId, status: 'succeeded', qrImageDataUrl: tinyPngA }, tBase + 200)
  let threw181Dispatch = false
  try {
    await opsMod.sendWorkerCommand({ command: 'verify_login', platform: 'tiktok', slot: 'default', captureCommandId: expCap1.command.id, qrSessionId: 'qrs-exp-1' }, actorDirect, tBase + 181_000)
  } catch (err) {
    threw181Dispatch = err?.status === 409
  }
  assert.equal(threw181Dispatch, true, '181s expired QR must reject verify_login dispatch with 409')

  // 时序 2：图有效时先排核验，第 181s 再领 -> 自动转为 canceled 不得被领取
  const tBase2 = tBase + 200_000
  const expCap2 = await opsMod.sendWorkerCommand({ command: 'capture_login_qr', platform: 'tiktok', slot: 'default', qrSessionId: 'qrs-exp-2' }, actorDirect, tBase2)
  const expClaim2 = await opsMod.pollWorkerCommands({ workerId: 'macmini', waitMs: 0 }, { nowMs: tBase2 + 100 })
  await opsMod.reportWorkerCommand({ commandId: expCap2.command.id, claimId: expClaim2.commands[0].claimId, status: 'succeeded', qrImageDataUrl: tinyPngA }, tBase2 + 200)
  const expVer2 = await opsMod.sendWorkerCommand({ command: 'verify_login', platform: 'tiktok', slot: 'default', captureCommandId: expCap2.command.id, qrSessionId: 'qrs-exp-2' }, actorDirect, tBase2 + 5000)
  const pollAt181 = await opsMod.pollWorkerCommands({ workerId: 'macmini', waitMs: 0 }, { nowMs: tBase2 + 181_500 })
  assert.equal(pollAt181.commands.length, 0, 'expired QR verify_login must not be claimed after 181s')
  const ver2State = await opsMod.readControlCommand(expVer2.command.id, actorDirect, tBase2 + 181_600)
  assert.equal(ver2State.command.status, 'canceled')

  // 时序 3：第 176s 领取核验，第 181s 回报完整证据 -> 因图已过期，必须判 canceled 且不得通过核验
  const tBase3 = tBase2 + 200_000
  const expCap3 = await opsMod.sendWorkerCommand({ command: 'capture_login_qr', platform: 'tiktok', slot: 'default', qrSessionId: 'qrs-exp-3' }, actorDirect, tBase3)
  const expClaim3 = await opsMod.pollWorkerCommands({ workerId: 'macmini', waitMs: 0 }, { nowMs: tBase3 + 100 })
  await opsMod.reportWorkerCommand({ commandId: expCap3.command.id, claimId: expClaim3.commands[0].claimId, status: 'succeeded', qrImageDataUrl: tinyPngA }, tBase3 + 200)
  const expVer3 = await opsMod.sendWorkerCommand({ command: 'verify_login', platform: 'tiktok', slot: 'default', captureCommandId: expCap3.command.id, qrSessionId: 'qrs-exp-3' }, actorDirect, tBase3 + 175_000)
  const claimVer3At176 = await opsMod.pollWorkerCommands({ workerId: 'macmini', waitMs: 0 }, { nowMs: tBase3 + 176_000 })
  assert.equal(claimVer3At176.commands[0].id, expVer3.command.id)
  const repVer3At181 = await opsMod.reportWorkerCommand({
    commandId: expVer3.command.id,
    claimId: claimVer3At176.commands[0].claimId,
    status: 'succeeded',
    verified: true,
    verifiedPlatform: 'tiktok',
    verifiedSlot: 'default',
    captureCommandId: expCap3.command.id,
    tiktokAccount: { status: 'ok', slot: 'default' },
  }, tBase3 + 181_500)
  assert.notEqual(repVer3At181.command.verified, true)
  assert.equal(repVer3At181.command.status, 'canceled')

  // P1-13：已领取截图 A 后刷新 B，若 A 超过 75 秒未回执，第 76 秒必须将旧 A 直接判 canceled 并领到新 B，绝不重领旧 A
  const tBase4 = tBase3 + 200_000
  const leaseCapA = await opsMod.sendWorkerCommand({ command: 'capture_login_qr', platform: 'instagram', slot: 'default', qrSessionId: 'qrs-lease-A' }, actorDirect, tBase4)
  const claimLeaseA = await opsMod.pollWorkerCommands({ workerId: 'macmini', waitMs: 0 }, { nowMs: tBase4 + 100 })
  assert.equal(claimLeaseA.commands[0].id, leaseCapA.command.id)
  const leaseCapB = await opsMod.sendWorkerCommand({ command: 'capture_login_qr', platform: 'instagram', slot: 'default', qrSessionId: 'qrs-lease-B' }, actorDirect, tBase4 + 5000)
  const claimAt76s = await opsMod.pollWorkerCommands({ workerId: 'macmini', waitMs: 0 }, { nowMs: tBase4 + 76_500 })
  assert.equal(claimAt76s.commands[0].id, leaseCapB.command.id, 'must claim new B rather than requeuing canceled A after 75s lease expiry')
  await opsMod.clearQrSnapshot({ platform: 'instagram', slot: 'default', commandId: leaseCapB.command.id, qrSessionId: 'qrs-lease-B', closeRemoteTab: false }, actorDirect, tBase4 + 77_000)
  await opsMod.reportWorkerCommand({ commandId: leaseCapB.command.id, claimId: claimAt76s.commands[0].claimId, status: 'failed', error: 'done' }, tBase4 + 77_100)

  // 2. P2-19：拒绝布尔值/空白字符串被转成 0%，不一致的显式百分比按可靠总量重算
  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.workerHeartbeat',
      input: {
        workerId: 'macmini',
        state: 'idle',
        claimNext: false,
        systemMetrics: {
          cpuPercent: '',
          memUsedGb: 16,
          memTotalGb: 16,
          memPercent: 5,
          diskFreeGb: false,
          collectedAt: new Date(Date.now() + 60_000).toISOString(),
        },
      },
    },
  })
  const metricFixed = await call('/api/workbench?opsMonitor=1')
  assert.equal(metricFixed.json.worker.systemMetrics.cpuPercent, null)
  assert.equal(metricFixed.json.worker.systemMetrics.memPercent, 100)
  assert.equal(metricFixed.json.worker.systemMetrics.diskFreeGb, null)

  // P2-19 边界：仅有 loadAvg1m=150 且无核数及其他指标时显示灰灯 unknown，不误判绿灯
  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.workerHeartbeat',
      input: {
        workerId: 'macmini',
        state: 'idle',
        claimNext: false,
        systemMetrics: {
          loadAvg1m: 150,
          collectedAt: new Date(Date.now() + 90_000).toISOString(),
        },
      },
    },
  })
  const loneLoadView = await call('/api/workbench?opsMonitor=1')
  assert.equal(loneLoadView.json.worker.systemMetrics.lamp, 'idle')

  // P1-14：onlyReadOnly=true 仅领取 refresh_metrics，保留浏览器类指令 pending 以供抓取结束后执行
  const openQueuedDuringBusy = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.sendWorkerCommand', input: { command: 'open_platform', platform: 'bilibili', slot: 'default' } },
  })
  const roRefreshDuringBusy = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.sendWorkerCommand', input: { command: 'refresh_metrics' } },
  })
  const roPoll = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: { action: 'ops.pollWorkerCommands', input: { workerId: 'macmini', waitMs: 0, onlyReadOnly: true } },
  })
  assert.equal(roPoll.json.commands.length, 1)
  assert.equal(roPoll.json.commands[0].id, roRefreshDuringBusy.json.command.id)
  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: { action: 'ops.reportWorkerCommand', input: { commandId: roRefreshDuringBusy.json.command.id, claimId: roPoll.json.commands[0].claimId, status: 'succeeded' } },
  })
  const roPollSecond = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: { action: 'ops.pollWorkerCommands', input: { workerId: 'macmini', waitMs: 0, onlyReadOnly: true } },
  })
  assert.equal(roPollSecond.json.commands.length, 0, 'onlyReadOnly poll must leave open_platform pending')
  const normalPollAfterBusy = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: { action: 'ops.pollWorkerCommands', input: { workerId: 'macmini', waitMs: 0 } },
  })
  assert.equal(normalPollAfterBusy.json.commands[0].id, openQueuedDuringBusy.json.command.id)
  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: { action: 'ops.reportWorkerCommand', input: { commandId: openQueuedDuringBusy.json.command.id, claimId: normalPollAfterBusy.json.commands[0].claimId, status: 'succeeded' } },
  })

  // P1-13：当已有有效二维码截图且队列被排满 12 条活动指令后关窗，截图立即销毁且关页任务在腾出容量后自动补投
  const capFull = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.sendWorkerCommand', input: { command: 'capture_login_qr', platform: 'x', slot: 'default', qrSessionId: 'qrs-full-cap' } },
  })
  const pollFullCap = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: { action: 'ops.pollWorkerCommands', input: { workerId: 'macmini', waitMs: 0 } },
  })
  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: { action: 'ops.reportWorkerCommand', input: { commandId: capFull.json.command.id, claimId: pollFullCap.json.commands[0].claimId, status: 'succeeded', qrImageDataUrl: tinyPngA } },
  })
  const fillerPlatforms = ['xiaohongshu', 'douyin', 'bilibili', 'tiktok', 'instagram']
  for (const fp of fillerPlatforms) {
    for (const sl of ['default', 'xhs-backup']) {
      const r = await call('/api/workbench', {
        method: 'POST',
        body: { action: 'ops.sendWorkerCommand', input: { command: 'open_platform', platform: fp, slot: sl } },
      })
      assert.equal(r.status, 200)
    }
  }
  const fill11 = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.sendWorkerCommand', input: { command: 'refresh_metrics' } },
  })
  assert.equal(fill11.status, 200)
  const fill12 = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.sendWorkerCommand', input: { command: 'open_platform', platform: 'x', slot: 'xhs-backup' } },
  })
  assert.equal(fill12.status, 200)
  const fill13 = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.sendWorkerCommand', input: { command: 'capture_login_qr', platform: 'x', slot: 'default', qrSessionId: 'qrs-refresh-429' } },
  })
  assert.equal(fill13.status, 429)
  // 429 不提前误删旧图 A，但随后关窗（携带未入队的 qrs-refresh-429 + burnOwnedSlot: true）必须一并销毁同槽旧图 A 并拒绝核验
  const stillThereAfter429 = await call(`/api/workbench?opsQrSnapshot=1&checkOnly=1&platform=x&slot=default&commandId=${capFull.json.command.id}`)
  assert.equal(stillThereAfter429.json.available, true)

  await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.clearQrSnapshot', input: { platform: 'x', slot: 'default', qrSessionId: 'qrs-refresh-429', burnOwnedSlot: true, closeRemoteTab: true } },
  })
  const burnedFull = await call(`/api/workbench?opsQrSnapshot=1&platform=x&slot=default&commandId=${capFull.json.command.id}`)
  assert.equal(burnedFull.json.available, false)
  const verifyAfter429Close = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.sendWorkerCommand', input: { command: 'verify_login', platform: 'x', slot: 'default', captureCommandId: capFull.json.command.id, qrSessionId: 'qrs-full-cap' } },
  })
  assert.equal(verifyAfter429Close.status, 409)

  let sawDeferredCloseForX = false
  for (let i = 0; i < 16; i++) {
    const dp = await call('/api/workbench', {
      method: 'POST',
      useCookie: false,
      headers: authHeaders,
      body: { action: 'ops.pollWorkerCommands', input: { workerId: 'macmini', waitMs: 0 } },
    })
    if (!dp.json.commands?.length) break
    const c = dp.json.commands[0]
    if (c.command === 'close_login_tab' && c.platform === 'x' && c.slot === 'default') {
      sawDeferredCloseForX = true
    }
    await call('/api/workbench', {
      method: 'POST',
      useCookie: false,
      headers: authHeaders,
      body: { action: 'ops.reportWorkerCommand', input: { commandId: c.id, claimId: c.claimId, status: 'succeeded' } },
    })
  }
  assert.equal(sawDeferredCloseForX, true, 'deferred close_login_tab must materialize once full queue drains')

  // P0-05：截图指令若回报 alreadyLoggedIn=true 但落地地址为 /website-login/captcha（或缺少权威非被动摘要），服务端必须判失败且保持挂起
  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.workerHeartbeat',
      input: {
        workerId: 'macmini',
        state: 'idle',
        claimNext: false,
        xhsAccounts: { 'xhs-backup': { status: 'blocked', blockedAt: new Date(Date.now() + 120_000).toISOString() } },
      },
    },
  })
  const capAutoGate = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.sendWorkerCommand', input: { command: 'capture_login_qr', platform: 'xiaohongshu', slot: 'xhs-backup', qrSessionId: 'qrs-auto-gate' } },
  })
  const pollAutoGate = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: { action: 'ops.pollWorkerCommands', input: { workerId: 'macmini', waitMs: 0 } },
  })
  const repAutoGate = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.reportWorkerCommand',
      input: {
        commandId: capAutoGate.json.command.id,
        claimId: pollAutoGate.json.commands[0].claimId,
        status: 'succeeded',
        alreadyLoggedIn: true,
        finalUrl: 'https://www.xiaohongshu.com/website-login/captcha',
        xhsAccounts: { 'xhs-backup': { status: 'ok', slot: 'xhs-backup', verifiedAt: new Date(Date.now() + 130_000).toISOString() } },
      },
    },
  })
  assert.equal(repAutoGate.json.command.status, 'failed', 'alreadyLoggedIn on captcha URL must be rejected')
  const monAfterAutoGate = await call('/api/workbench?opsMonitor=1')
  const xhsBackupSlotView = monAfterAutoGate.json.worker.xhsAccounts.slots.find(s => s.slot === 'xhs-backup')
  assert.equal(xhsBackupSlotView.status, 'blocked', 'slot must stay blocked when alreadyLoggedIn lands on captcha')

  for (const [caseTag, platKey, badFinalUrl] of [
    ['missing', 'xiaohongshu', undefined],
    ['empty', 'xiaohongshu', ''],
    ['invalid', 'xiaohongshu', 'not-a-valid-url'],
    ['http', 'xiaohongshu', 'http://www.xiaohongshu.com/explore'],
    ['wrongHost', 'xiaohongshu', 'https://evil.com/explore'],
    ['igChallenge', 'instagram', 'https://www.instagram.com/challenge/'],
    ['igLogin', 'instagram', 'https://www.instagram.com/accounts/login/'],
  ]) {
    if (platKey === 'instagram') {
      await call('/api/workbench', {
        method: 'POST',
        useCookie: false,
        headers: authHeaders,
        body: {
          action: 'ops.workerHeartbeat',
          input: {
            workerId: 'macmini',
            state: 'idle',
            claimNext: false,
            instagramAccount: { status: 'blocked', slot: 'default', blockedAt: new Date(Date.now() + 135_000).toISOString(), reason: 'IG 身份验证' },
          },
        },
      })
    }
    const targetSlot = platKey === 'instagram' ? 'default' : 'xhs-backup'
    const capBadUrl = await call('/api/workbench', {
      method: 'POST',
      body: { action: 'ops.sendWorkerCommand', input: { command: 'capture_login_qr', platform: platKey, slot: targetSlot, qrSessionId: `qrs-bad-url-${caseTag}` } },
    })
    const pollBadUrl = await call('/api/workbench', {
      method: 'POST',
      useCookie: false,
      headers: authHeaders,
      body: { action: 'ops.pollWorkerCommands', input: { workerId: 'macmini', waitMs: 0 } },
    })
    const repBadUrl = await call('/api/workbench', {
      method: 'POST',
      useCookie: false,
      headers: authHeaders,
      body: {
        action: 'ops.reportWorkerCommand',
        input: {
          commandId: capBadUrl.json.command.id,
          claimId: pollBadUrl.json.commands[0].claimId,
          status: 'succeeded',
          alreadyLoggedIn: true,
          ...(badFinalUrl !== undefined ? { finalUrl: badFinalUrl } : {}),
          ...(platKey === 'instagram'
            ? { instagramAccount: { status: 'ok', slot: 'default', verifiedAt: new Date(Date.now() + 140_000).toISOString() } }
            : { xhsAccounts: { 'xhs-backup': { status: 'ok', slot: 'xhs-backup', verifiedAt: new Date(Date.now() + 140_000).toISOString() } } }),
        },
      },
    })
    assert.equal(repBadUrl.json.command.status, 'failed', `alreadyLoggedIn with ${caseTag} finalUrl must fail closed`)
    const monBad = await call('/api/workbench?opsMonitor=1')
    if (platKey === 'instagram') {
      assert.equal(monBad.json.worker.instagramAccount.status, 'blocked', `instagram must stay blocked on ${caseTag} finalUrl`)
    } else {
      const slotBad = monBad.json.worker.xhsAccounts.slots.find(s => s.slot === 'xhs-backup')
      assert.equal(slotBad.status, 'blocked', `slot must stay blocked on ${caseTag} finalUrl`)
    }
  }

  // P1-13 残余 1 & 2：
  // 1) A 已出图后刷新 B，在 B 尚未被认领时立即关窗 -> 关页指令必须指向最后被认领的 A（使节点能够关闭 A）
  const capHoldA = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.sendWorkerCommand', input: { command: 'capture_login_qr', platform: 'bilibili', slot: 'default', qrSessionId: 'qrs-hold-A' } },
  })
  const pollHoldA = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: { action: 'ops.pollWorkerCommands', input: { workerId: 'macmini', waitMs: 0 } },
  })
  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: { action: 'ops.reportWorkerCommand', input: { commandId: capHoldA.json.command.id, claimId: pollHoldA.json.commands[0].claimId, status: 'succeeded', qrImageDataUrl: tinyPngA } },
  })
  await new Promise(r => setTimeout(r, 20))
  const capUnclaimedB = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.sendWorkerCommand', input: { command: 'capture_login_qr', platform: 'bilibili', slot: 'default', qrSessionId: 'qrs-unclaimed-B' } },
  })
  await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.clearQrSnapshot', input: { platform: 'bilibili', slot: 'default', commandId: capUnclaimedB.json.command.id, qrSessionId: 'qrs-unclaimed-B', closeRemoteTab: true } },
  })
  const pollCloseHoldA = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: { action: 'ops.pollWorkerCommands', input: { workerId: 'macmini', waitMs: 0 } },
  })
  assert.equal(pollCloseHoldA.json.commands[0]?.command, 'close_login_tab')
  assert.equal(pollCloseHoldA.json.commands[0]?.qrSessionId, 'qrs-hold-A', 'close_login_tab must target last claimed session A when B was never claimed')
  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: { action: 'ops.reportWorkerCommand', input: { commandId: pollCloseHoldA.json.commands[0].id, claimId: pollCloseHoldA.json.commands[0].claimId, status: 'succeeded' } },
  })

  // 3. Python 侧全量沙箱校验（双小号 Cookies+Network/Cookies + 空目录告警 + WAL 在线 backup 快照 + 跨进程单槽锁 + 三态浏览器释压保护 + 内嵌 JSON 脱敏 + 搜索结构化防复发）
  const pyOut = execFileSync('python3', ['-c', `
import importlib.util, json, os, pathlib, sqlite3, tempfile
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("vf_worker", "scripts/vf-macmini-worker.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

sc_spec = importlib.util.spec_from_file_location("vf_scraper", "scripts/vf_macmini_scraper.py")
sc_mod = importlib.util.module_from_spec(sc_spec)
sc_spec.loader.exec_module(sc_mod)

def init_cookie_db(db_path: pathlib.Path, with_xhs: bool):
    db_path.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(db_path))
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("CREATE TABLE IF NOT EXISTS cookies (host_key TEXT, name TEXT, expires_utc INTEGER)")
    con.execute("DELETE FROM cookies")
    if with_xhs:
        con.execute("INSERT INTO cookies VALUES ('.xiaohongshu.com', 'web_session', 99999999999999999)")
    con.commit()
    con.close()

with tempfile.TemporaryDirectory() as td:
    root = pathlib.Path(td)
    os.environ["HOME"] = str(root)
    xhs_state_path = root / ".vf-xhs-accounts-state.json"
    os.environ["VF_XHS_SLOT_STATE_FILE"] = str(xhs_state_path)
    os.environ["VF_PLATFORM_STATE_FILE"] = str(root / ".vf-platform-accounts-state.json")
    sc_mod.XHS_SLOT_STATE_FILE = xhs_state_path

    citro = root / "Library" / "Application Support" / "Citro Labs"
    init_cookie_db(citro / "ego lite" / "Profile 1" / "Cookies", True)
    # 专项 B：备用槽目录存在但尚未生成任何 Cookies 数据库 -> 必须标为 blocked 而非灰灯 idle
    (citro / "ego-lite-backup").mkdir(parents=True, exist_ok=True)
    empty_dir_health = mod.probe_all_accounts_health()
    assert empty_dir_health["xhsAccounts"]["default"]["status"] == "ok", empty_dir_health
    assert empty_dir_health["xhsAccounts"]["xhs-backup"]["status"] == "blocked", empty_dir_health

    init_cookie_db(citro / "ego-lite-backup" / "Profile 1" / "Network" / "Cookies", True)
    both_ok = mod.probe_all_accounts_health()
    assert both_ok["xhsAccounts"]["default"]["status"] == "ok", both_ok
    assert both_ok["xhsAccounts"]["xhs-backup"]["status"] == "ok", both_ok

    # P1-15：守护进程把 default 置为 pending_verify 后，抓取进程更新 xhs-backup 不得覆盖 default 的 pending_verify
    mod.mark_local_pending_account_verify("xiaohongshu", "default", "req-1")
    sc_mod.update_single_xhs_slot_state("xhs-backup", {"status": "ok", "lastSuccessAt": "2026-12-25T00:10:00+08:00"})
    merged_slots = mod.load_xhs_accounts_slots()
    assert merged_slots["default"]["status"] == "pending_verify", merged_slots
    assert merged_slots["xhs-backup"]["status"] == "ok", merged_slots

    # P1-18：外层对象带中文前缀、两层序列化、普通文本 a1 赋值及超过递归深度子树均必须严格脱敏
    nested_log = "普通中文日志前缀 " + json.dumps({
        "level": "error",
        "message": "请求失败: " + json.dumps({
            "inner": json.dumps({"user": "hb", "a1": "xhs_short_a1", "password": "123", "nested": {"token": "abc"}})
        }),
    }, ensure_ascii=False)
    redacted = mod.sanitize_log_text(nested_log, 420)
    assert "123" not in redacted and "abc" not in redacted and "xhs_short_a1" not in redacted and "[已脱敏凭据]" in redacted, redacted
    plain_a1 = mod.sanitize_log_text("cookie header a1=short_a1_val; sha1=keep_hash", 260)
    assert "short_a1_val" not in plain_a1 and "keep_hash" in plain_a1, plain_a1
    zh_adj = mod.sanitize_log_text("请求a1=zh_short_a1,返回token=zh_tok,密码password:zh_pw,校验sha1=ok_sha", 260)
    assert "zh_short_a1" not in zh_adj and "zh_tok" not in zh_adj and "zh_pw" not in zh_adj and "ok_sha" in zh_adj, zh_adj
    deep_obj = {"a1": "deep_secret_a1"}
    for _ in range(16):
        deep_obj = {"wrap": deep_obj}
    redacted_deep = mod.sanitize_log_text(deep_obj, 420)
    assert "deep_secret_a1" not in redacted_deep and "[已省略深层嵌套内容]" in redacted_deep, redacted_deep

    # P0-01：节点侧跨会话或无本地匹配记录的旧核验一律拒绝触碰浏览器与账号状态
    mod._ACTIVE_LOGIN_SESSION_BY_SLOT["douyin:default"] = {"qrSessionId": "qrs-new", "captureCommandId": "cmd-new"}
    stale_msg, stale_ok = mod.verify_platform_login(
        "douyin", "default", allow_probe_open=False, qr_session_id="qrs-old", capture_cmd_id="cmd-old"
    )
    assert stale_ok is False and ("未找到" in stale_msg or "替换" in stale_msg), (stale_msg, stale_ok)
    assert mod._ACTIVE_LOGIN_SESSION_BY_SLOT.get("douyin:default", {}).get("qrSessionId") == "qrs-new"
    mod._ACTIVE_LOGIN_SESSION_BY_SLOT.clear()
    missing_bind_msg, missing_bind_ok = mod.verify_platform_login(
        "douyin", "default", allow_probe_open=False, qr_session_id="qrs-orphan", capture_cmd_id="cmd-orphan"
    )
    assert missing_bind_ok is False and "未找到" in missing_bind_msg

    # P0-04：pgrep 返回 2/3、空间回执为空对象或 busy=false 但带原因冲突、锁忙或关页未确认 closed=true 均必须拒绝
    orig_sub_run = mod.subprocess.run
    def _mock_pgrep_err(cmd_args, *a, **kw):
        if cmd_args and "pgrep" in str(cmd_args[0]):
            class _R:
                returncode = 2
                stdout = ""
                stderr = "usage err"
            return _R()
        return orig_sub_run(cmd_args, *a, **kw)
    mod.subprocess.run = _mock_pgrep_err
    assert mod._probe_ego_slot_process_state("xhs-backup").startswith("unknown")
    assert mod._inspect_slot_active_user_work("xhs-backup")["state"] == "unknown"

    def _mock_conflicting_spaces(cmd_args, *a, **kw):
        if cmd_args and "pgrep" in str(cmd_args[0]):
            class _P:
                returncode = 0
                stdout = "1234"
                stderr = ""
            return _P()
        class _E:
            returncode = 0
            stdout = 'VF_INSPECT_SPACES:{"schemaOk":true,"total":1,"busy":false,"reasons":["user_space:u1"]}\\n'
            stderr = ""
        return _E()
    mod.subprocess.run = _mock_conflicting_spaces
    assert mod._inspect_slot_active_user_work("default")["state"] == "unknown"
    # P0-04 & P0-05 & P1-13 Python 侧深度校验：
    # 1) P0-05：截图回执若返回 /website-login/captcha 且 alreadyLoggedIn=true，节点必须拒绝解除挂起并抛错
    mod.restore_local_blocked_account_state("xiaohongshu", "xhs-backup", "安全验证", "req-x")
    orig_prep = mod._prepare_ego_slot_cmd
    mod._prepare_ego_slot_cmd = lambda sl: ["mock-ego"]
    def _mock_qr_captcha_jump(cmd_args, *a, **kw):
        class _R:
            returncode = 0
            stdout = 'VF_QR_RESULT:{"finalUrl":"https://www.xiaohongshu.com/website-login/captcha","alreadyLoggedIn":true}\\n'
            stderr = ""
        return _R()
    mod.subprocess.run = _mock_qr_captcha_jump
    threw_captcha_login = False
    try:
        mod.capture_platform_login_qr("xiaohongshu", "xhs-backup", qr_session_id="qrs-cap-jump", capture_cmd_id="cmd-cap-jump")
    except RuntimeError:
        threw_captcha_login = True
    assert threw_captcha_login is True
    assert mod.load_xhs_accounts_slots()["xhs-backup"]["status"] == "blocked"
    mod._prepare_ego_slot_cmd = orig_prep

    # 2) P0-04：关页必须双确认 closedSpace===true 且二次列表不存在；若返回 {}（无 closedSpace）即使列表为空也必须报错并保留绑定
    mod._record_active_qr_session("douyin:default", "qrs-close-strict", "cmd-close-strict")
    def _mock_close_incomplete(cmd_args, *a, **kw):
        class _R:
            returncode = 0
            stdout = 'VF_CLOSE_RESULT:{"closed":false,"existed":true}\\n'
            stderr = ""
        return _R()
    mod.subprocess.run = _mock_close_incomplete
    threw_incomplete_close = False
    try:
        mod.close_platform_login_tab("douyin", "default", qr_session_id="qrs-close-strict", capture_cmd_id="cmd-close-strict")
    except RuntimeError:
        threw_incomplete_close = True
    assert threw_incomplete_close is True and "douyin:default" in mod._ACTIVE_LOGIN_SESSION_BY_SLOT

    # 3) P1-13：节点持有已打开的 A，收到从未在本机打开过的 B 的关页指令时，不得误判“已被新会话接管”，必须执行关闭 A
    closed_calls = []
    def _mock_close_ok(cmd_args, *a, **kw):
        closed_calls.append(1)
        class _R:
            returncode = 0
            stdout = 'VF_CLOSE_RESULT:{"closed":true,"existed":true}\\n'
            stderr = ""
        return _R()
    mod.subprocess.run = _mock_close_ok
    mod.close_platform_login_tab("douyin", "default", qr_session_id="qrs-never-opened-B", capture_cmd_id="cmd-never-opened-B")
    assert len(closed_calls) == 1 and "douyin:default" not in mod._ACTIVE_LOGIN_SESSION_BY_SLOT
    mod.subprocess.run = orig_sub_run

    os.environ["VF_BROWSER_LOCK_FILE"] = str(root / ".browser.lock")
    with mod.browser_operation_lock(blocking=False) as held:
        assert held is True
        mod._ACTIVE_LOGIN_SESSION_BY_SLOT["x:default"] = {"qrSessionId": "qrs-lock-hold", "captureCommandId": "cmd-lock-hold"}
        close_failed_on_lock = False
        try:
            mod.close_platform_login_tab("x", "default", qr_session_id="qrs-lock-hold", capture_cmd_id="cmd-lock-hold")
        except RuntimeError:
            close_failed_on_lock = True
        assert close_failed_on_lock is True
        assert "x:default" in mod._ACTIVE_LOGIN_SESSION_BY_SLOT

        # P1-14：锁忙时执行 process_account_resets 不得将账号误写为 blocked
        mod.clear_local_blocked_account_state("douyin", "default", "req-init")
        mod.process_account_resets("", "", "mini", [{"platform": "douyin", "slot": "default", "requestId": "req-busy-1"}])
        assert mod.load_platform_accounts_state().get("douyin", {}).get("status") == "ok"

    # P2-20：实时核验通过但本地 SQLite 尚未落盘时，首次心跳失败后从缓存重发仍必须上报权威 status=ok
    sent_hbs = []
    orig_verify_fn = mod.verify_platform_login
    orig_post_fn = mod.post_workbench
    mod.verify_platform_login = lambda plat, sl, **kw: ("模拟实时CDP通过", True)
    def _mock_post_hb(url, key, action, payload, timeout_s=25):
        sent_hbs.append(payload)
        if len(sent_hbs) == 1:
            raise RuntimeError("模拟首次网络抖动")
        return {"ok": True, "accountResets": []}
    mod.post_workbench = _mock_post_hb
    # 清空本地 SQLite 的 x Cookie，仅靠实时 CDP 通过
    # 重发心跳也会采集机器负载和服务状态，这里只使用临时账号库，避免探测本机挂载与服务。
    with patch.object(mod, "collect_system_metrics", return_value={}), patch.object(mod, "collect_worker_services", return_value=[]):
        mod.process_account_resets("http://127.0.0.1:9", "k", "mini", [{"platform": "x", "slot": "default", "requestId": "req-p2-20"}])
        mod.process_account_resets("http://127.0.0.1:9", "k", "mini", [{"platform": "x", "slot": "default", "requestId": "req-p2-20"}])
    mod.verify_platform_login = orig_verify_fn
    mod.post_workbench = orig_post_fn
    assert len(sent_hbs) == 2 and sent_hbs[0]["xAccount"]["status"] == "ok" and sent_hbs[1]["xAccount"]["status"] == "ok", sent_hbs

    # P1-15：持续独占写锁争用下多次调用 _query_cookie_db_rows，耗时有界且后台备份线程数绝不累积增长
    import threading as _th, time as _t
    locked_ck = root / "LockedCookies"
    excl_init = sqlite3.connect(str(locked_ck))
    excl_init.execute("CREATE TABLE cookies (host_key TEXT, name TEXT, expires_utc INTEGER)")
    excl_init.execute("INSERT INTO cookies VALUES ('.xiaohongshu.com', 'web_session', 99999999999999999)")
    excl_init.commit()
    excl_init.close()
    excl_con = sqlite3.connect(str(locked_ck))
    excl_con.isolation_level = None
    excl_con.execute("PRAGMA locking_mode=EXCLUSIVE")
    excl_con.execute("BEGIN EXCLUSIVE")
    excl_con.execute("INSERT INTO cookies VALUES ('.douyin.com', 'sessionid', 99999999999999999)")
    t0 = _t.monotonic()
    for _ in range(4):
        ok_locked, rows_locked = mod._query_cookie_db_rows(locked_ck, max_wait_s=0.25)
        assert ok_locked is False and rows_locked == []
    elapsed_lock = _t.monotonic() - t0
    _t.sleep(0.35)
    lingering_backup_threads = [t.name for t in _th.enumerate() if t.name.startswith("vf-ck-backup-")]
    excl_con.execute("ROLLBACK")
    excl_con.close()
    assert elapsed_lock < 1.8 and len(lingering_backup_threads) == 0, (elapsed_lock, lingering_backup_threads)

    # P0-05：严格 HTTPS 主机名校验
    assert mod._is_allowed_https_url("https://www.xiaohongshu.com/explore", "xiaohongshu") is True
    assert mod._is_allowed_https_url("http://www.xiaohongshu.com/explore", "xiaohongshu") is False
    assert mod._is_allowed_https_url("https://evil.com/?next=xiaohongshu.com", "xiaohongshu") is False

    # P0-04：探测结果 unknown 时 recycle_idle_browsers 必须安全拒绝退出浏览器
    orig_inspect_fn = mod._inspect_slot_active_user_work
    mod.collect_system_metrics = lambda: {"egoProcessCount": 4, "egoMemMb": 512}
    mod._inspect_slot_active_user_work = lambda sl: {"state": "unknown", "reason": "模拟探测超时"}
    os.environ["VF_BROWSER_LOCK_FILE"] = str(root / ".browser.lock")
    rejected_unknown = False
    try:
        mod.recycle_idle_browsers()
    except RuntimeError as err:
        rejected_unknown = "无法确认" in str(err)
    mod._inspect_slot_active_user_work = orig_inspect_fn
    assert rejected_unknown, "unknown slot state must refuse browser quit"

    # 防复发：搜索脚本结构化非搜索路由/验证码 0 重试保护注入
    legacy_js = 'const a = !!document.querySelector(".login-container, .captcha-container") || false; const b = /验证码中间页/.test(document.title) || false;'
    guarded_js = sc_mod._enforce_structural_search_risk_guards(legacy_js)
    assert "!/\\\\/search_result/i.test" in guarded_js and "!/\\\\/search\\\\//i.test" in guarded_js, guarded_js

    # 专项 A：指定盘卸载后还会扫描 /Volumes。在探测子进程中模拟盘符，保留实际的查找与容量计算逻辑。
    unmounted_leftover = root / "SANDISK ELE"
    (unmounted_leftover / "黄白存储").mkdir(parents=True)
    os.environ["VF_NAS_MOUNT_PATH"] = str(unmounted_leftover)

    def probe_nas(mounted_path):
        setup = f"""
import os, shutil, types
mounted = {mounted_path!r}
exists = os.path.exists
os.listdir = lambda path: [os.path.basename(mounted)] if mounted else []
os.path.exists = lambda path: path == mounted if path.startswith('/Volumes/') else exists(path)
os.path.ismount = lambda path: path == mounted
shutil.disk_usage = lambda path: types.SimpleNamespace(total=100 * 1024**3, free=55 * 1024**3)
"""
        results = []
        def run_probe(cmd, **kwargs):
            exe, flag, code, target = cmd
            proc = orig_sub_run([exe, flag, setup + code, target], **kwargs)
            results.append(proc)
            return proc
        with patch.object(mod.subprocess, "run", run_probe):
            info = mod._probe_nas_disk_with_timeout(2.5)
        # 探测脚本出错时也可能返回 unmounted，确认结果来自正常执行的子进程。
        assert len(results) == 1 and results[0].returncode == 0, results
        assert info == json.loads(results[0].stdout), info
        return info

    nas_unmounted = probe_nas(None)
    assert nas_unmounted["nasMounted"] is False and nas_unmounted["nasStatus"] == "unmounted", nas_unmounted
    nas_mounted = probe_nas("/Volumes/SANDISK_ELE")
    assert nas_mounted["nasMounted"] is True and nas_mounted["nasStatus"] == "mounted", nas_mounted
    assert nas_mounted["nasName"] == "SANDISK_ELE" and nas_mounted["nasTotalGb"] == 100 and nas_mounted["nasFreeGb"] == 55, nas_mounted

    # 专项 B（防复发）：worker 脚本中所有 page.evaluate 严禁传多参数或 (0, eval)，防止 Ego Lite 静默丢参导致已登录小红书误判失败
    worker_src = pathlib.Path("scripts/vf-macmini-worker.py").read_text(encoding="utf-8")
    assert "(0, eval)" not in worker_src, "page.evaluate must not rely on (0, eval)"
    import re as _re
    multi_arg_evals = _re.findall(r"page\\.evaluate\\(\\s*\\([^)]*,[^)]*\\)\\s*=>", worker_src)
    bad_multi_arg = [m for m in multi_arg_evals if "{" not in m]
    assert not bad_multi_arg, f"Found multi-arg page.evaluate in worker: {bad_multi_arg}"

    # Round-6 补强校验：共享 DOM 拦截函数与核验/截图/空闲检查保持完整国内外滑块/短信/身份挑战拦截，且识别 id=vf-login-* 为忙碌
    import inspect as _insp
    gate_src = mod._JS_DETECT_PAGE_GATE_FN
    cap_src = _insp.getsource(mod.capture_platform_login_qr)
    ver_src = _insp.getsource(mod.verify_platform_login)
    ins_src = _insp.getsource(mod._inspect_slot_active_user_work)
    cls_src = _insp.getsource(mod.close_platform_login_tab)
    assert "拖动滑块" in gate_src and "输入短信验证码" in gate_src and "drag the slider" in gate_src and "confirm it" in gate_src and "captcha_verify_container" in gate_src
    assert "_JS_DETECT_PAGE_GATE_FN" in cap_src and "_JS_DETECT_PAGE_GATE_FN" in ver_src
    assert 'sid.startsWith("vf-login-")' in ins_src
    assert "isValidSpaceObj" in cls_src

    # 专项 C（防复发 P0-1）：verify_platform_login(allow_probe_open=True) 必须导航并要求 domVerifiedContent=True；空白页即使有 Cookie 也必须拒绝
    captured_verify_js = []
    orig_prep_c = mod._prepare_ego_slot_cmd
    orig_run_c = mod.subprocess.run
    mod._prepare_ego_slot_cmd = lambda sl: ["mock-ego"]
    def _mock_verify_blank_fail(cmd_args, *a, **kw):
        class _R:
            returncode = 0
            stdout = 'VF_VERIFY_RESULT:{"spaceFound":true,"finalUrl":"https://www.xiaohongshu.com/search_result/?keyword=AI&type=51","untrustedUrl":false,"midNavigationAborted":false,"evalError":false,"onGate":false,"domVerifiedContent":false,"cookieOk":true,"cdpCookieDenied":false,"closedTab":true}\\n'
            stderr = ""
        return _R()
    mod.subprocess.run = _mock_verify_blank_fail
    mod.restore_local_blocked_account_state("xiaohongshu", "xhs-backup", "模拟历史风控", "req-c0")
    blank_msg, blank_ok = mod.verify_platform_login("xiaohongshu", "xhs-backup", request_id="req-c0", allow_probe_open=True)
    assert blank_ok is False, (blank_msg, blank_ok)
    assert mod.load_xhs_accounts_slots()["xhs-backup"]["status"] == "blocked"

    def _mock_verify_probe_ok(cmd_args, *a, **kw):
        captured_verify_js.append(str(kw.get("input") or ""))
        class _R:
            returncode = 0
            stdout = 'VF_VERIFY_RESULT:{"spaceFound":true,"finalUrl":"https://www.xiaohongshu.com/search_result/?keyword=AI&type=51","untrustedUrl":false,"midNavigationAborted":false,"evalError":false,"onGate":false,"domVerifiedContent":true,"cookieOk":false,"cdpCookieDenied":true,"closedTab":true}\\n'
            stderr = ""
        return _R()
    mod.subprocess.run = _mock_verify_probe_ok
    mod.restore_local_blocked_account_state("xiaohongshu", "xhs-backup", "模拟历史风控", "req-c1")
    v_msg, v_ok = mod.verify_platform_login("xiaohongshu", "xhs-backup", request_id="req-c1", allow_probe_open=True)
    assert v_ok is True, (v_msg, v_ok)
    assert mod.load_xhs_accounts_slots()["xhs-backup"]["status"] == "ok"
    assert captured_verify_js and "if (ALLOW_OPEN)" in captured_verify_js[0] and "await page.goto(PROBE_URL);" in captured_verify_js[0]

    # 专项 D（防复发 P0-1）：open_platform_on_macmini 正常内容+会话通过，但中途跳转(midNavigationAborted)必须拒绝解除本地 blocked
    mod.restore_local_blocked_account_state("xiaohongshu", "default", "模拟误红", "req-d0")
    def _mock_open_mid_nav(cmd_args, *a, **kw):
        class _R:
            returncode = 0
            stdout = 'VF_OPEN_RESULT:{"label":"p1","finalUrl":"https://www.xiaohongshu.com/search_result/?keyword=AI&type=51","untrustedUrl":false,"midNavigationAborted":true,"onGate":false,"domVerifiedContent":true,"cookieOk":false,"cdpCookieDenied":true}\\n'
            stderr = ""
        return _R()
    mod.subprocess.run = _mock_open_mid_nav
    open_mid = mod.open_platform_on_macmini("xiaohongshu", "default")
    assert open_mid.get("alreadyLoggedIn") is False and mod.load_xhs_accounts_slots()["default"]["status"] == "blocked", open_mid

    def _mock_open_logged_in(cmd_args, *a, **kw):
        class _R:
            returncode = 0
            stdout = 'VF_OPEN_RESULT:{"label":"p1","finalUrl":"https://www.xiaohongshu.com/search_result/?keyword=AI&type=51","untrustedUrl":false,"midNavigationAborted":false,"onGate":false,"domVerifiedContent":true,"cookieOk":false,"cdpCookieDenied":true}\\n'
            stderr = ""
        return _R()
    mod.subprocess.run = _mock_open_logged_in
    open_out = mod.open_platform_on_macmini("xiaohongshu", "default")
    assert isinstance(open_out, dict) and open_out.get("alreadyLoggedIn") is True, open_out
    assert mod.load_xhs_accounts_slots()["default"]["status"] == "ok"

    # 专项 E（P1-5 & P1-6 & P1-7）：冷却起点取最新失败时间(verifyFailedAt)、复检一次性原子写黄灯(不先写纯绿)、restore 清理旧恢复字段、始终完整上报 7 槽
    mod.restore_local_blocked_account_state("xiaohongshu", "xhs-backup", "Seedance", "req-e1")
    # 冷却时间内（含刚发生的 verifyFailedAt）不触发自动复检
    os.environ["VF_AUTO_REPROBE_COOLDOWN_SEC"] = "3600"
    os.environ["VF_AUTO_REPROBE_INTERVAL_SEC"] = "7200"
    reprobe_skip = mod.auto_reprobe_blocked_accounts(only_if_cookie_present=False)
    assert reprobe_skip == [], reprobe_skip
    assert mod.load_xhs_accounts_slots()["xhs-backup"]["status"] == "blocked"
    # 过冷却期后触发一次自动复检并核验通过 -> 自动降级为 ok + autoRecovered=True；且 restore 必须清掉旧 autoRecovered
    os.environ["VF_AUTO_REPROBE_COOLDOWN_SEC"] = "0"
    os.environ["VF_AUTO_REPROBE_INTERVAL_SEC"] = "0"
    mod.subprocess.run = _mock_verify_probe_ok
    reprobe_ok = mod.auto_reprobe_blocked_accounts(only_if_cookie_present=False)
    assert any(r["platform"] == "xiaohongshu" and r["slot"] == "xhs-backup" and r["recovered"] is True for r in reprobe_ok), reprobe_ok
    slot2_state = mod.load_xhs_accounts_slots()["xhs-backup"]
    assert slot2_state["status"] == "ok" and slot2_state.get("autoRecovered") is True and slot2_state.get("recoveredAt"), slot2_state
    # 完整 7 槽心跳上报均携带 checkedAt
    hb_health_e = mod.probe_all_accounts_health()
    for field_name in ("douyinAccount", "bilibiliAccount", "xAccount", "tiktokAccount", "instagramAccount"):
        assert field_name in hb_health_e and hb_health_e[field_name].get("checkedAt"), (field_name, hb_health_e)
    assert hb_health_e["xhsAccounts"]["xhs-backup"].get("checkedAt") and hb_health_e["xhsAccounts"]["default"].get("checkedAt")
    # 再次 blocked 必须清掉旧 autoRecovered 与 verifiedAt
    mod.restore_local_blocked_account_state("xiaohongshu", "xhs-backup", "Seedance2", "req-e2")
    slot2_reblocked = mod.load_xhs_accounts_slots()["xhs-backup"]
    assert slot2_reblocked["status"] == "blocked" and "autoRecovered" not in slot2_reblocked and "verifiedAt" not in slot2_reblocked, slot2_reblocked
    mod._prepare_ego_slot_cmd = orig_prep_c
    mod.subprocess.run = orig_run_c

    # Round-6 补强校验：嵌入 JS 脚本必须同时在截图预检与实时核验前后拦截同页内国内外滑块/短信/身份挑战，且识别 id=vf-login-* 为忙碌
    import inspect as _insp
    gate_fn_src = getattr(mod, "_JS_DETECT_PAGE_GATE_FN", "")
    cap_src = _insp.getsource(mod.capture_platform_login_qr) + gate_fn_src
    ver_src = _insp.getsource(mod.verify_platform_login) + gate_fn_src
    ins_src = _insp.getsource(mod._inspect_slot_active_user_work)
    cls_src = _insp.getsource(mod.close_platform_login_tab)
    assert "拖动滑块" in cap_src and "输入短信验证码" in cap_src and "drag the slider" in cap_src and "confirm it" in cap_src and "captcha_verify_container" in cap_src
    assert "拖动滑块" in ver_src and "输入短信验证码" in ver_src and "drag the slider" in ver_src and "confirm it" in ver_src and "captcha_verify_container" in ver_src
    assert 'sid.startsWith("vf-login-")' in ins_src
    assert "isValidSpaceObj" in cls_src

    print(json.dumps({"ok": True}))
`], { cwd: process.cwd(), encoding: 'utf8' })
  const parsed = JSON.parse(pyOut.trim().split('\n').pop())
  assert.equal(parsed.ok, true)
})

test('防复发：单号异常误点全量重置不伤及健康绿灯槽，且 open_platform 检测到已正常登录时自动恢复绿灯', async () => {
  const opsMod = await import('../ops-monitor.mjs')
  const actor = { id: 'admin-fix-1', name: '黄白', role: 'admin' }
  const t0 = Date.now() + 3_600_000
  const okTs = new Date(t0 - 10_000).toISOString()

  // 1. 仅 2 号 blocked、1 号正常 ok（先读取前序用例遗留的 resetRequestId 以便规范解锁 default）
  const preHb = await opsMod.workerHeartbeat({ workerId: 'macmini', state: 'idle', claimNext: false }, t0 - 5000)
  const preDefaultReqId = (preHb.accountResets || []).find(r => r.platform === 'xiaohongshu' && r.slot === 'default')?.requestId
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: {
      default: { status: 'ok', slot: 'default', lastSuccessAt: okTs, verifiedAt: okTs, ...(preDefaultReqId ? { resetRequestId: preDefaultReqId } : {}) },
      'xhs-backup': { status: 'blocked', blockedAt: okTs, verifyFailedAt: okTs, keyword: 'Seedance' },
    },
  }, t0)

  // 2. 即使传入 slot='all'，也只重置非 ok 的 xhs-backup，不将健康的 default 置为待核验
  const resetPartial = await opsMod.manageWorkerQueue({ operation: 'resetXhsSlot', slot: 'all' }, actor, t0 + 1000)
  const slot1After = resetPartial.xhsAccountsAlert.slots.find(s => s.slot === 'default')
  const slot2After = resetPartial.xhsAccountsAlert.slots.find(s => s.slot === 'xhs-backup')
  assert.equal(slot1After.status, 'ok', 'healthy default slot must stay ok')
  assert.equal(slot2After.status, 'idle', 'blocked xhs-backup should move to pending verify')
  assert.equal(slot2After.pendingVerification, true)

  // 3. 节点收到 open_platform 后检测到已正常登录（非验证页 + 权威 ok 摘要），工作台自动恢复绿灯
  const failTs = new Date(t0 + 50_000).toISOString()
  const okRecoverTs = new Date(t0 + 75_000).toISOString()
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: {
      default: { status: 'ok', slot: 'default', lastSuccessAt: okTs, verifiedAt: okTs },
      'xhs-backup': { status: 'blocked', blockedAt: okTs, verifyFailedAt: failTs, keyword: 'Seedance' },
    },
  }, t0 + 60_000)

  const openSent = await opsMod.sendWorkerCommand({
    command: 'open_platform',
    platform: 'xiaohongshu',
    slot: 'xhs-backup',
  }, actor, t0 + 70_000)
  const openPolled = await opsMod.pollWorkerCommands({ workerId: 'macmini', waitMs: 0 }, { nowMs: t0 + 71_000 })
  const openClaimed = openPolled.commands.find(c => c.id === openSent.command.id)
  assert.ok(openClaimed)

  const openRep = await opsMod.reportWorkerCommand({
    commandId: openClaimed.id,
    claimId: openClaimed.claimId,
    status: 'succeeded',
    alreadyLoggedIn: true,
    finalUrl: 'https://www.xiaohongshu.com/search_result/?keyword=AI&type=51',
    resultSummary: '已检测到当前正常登录无需扫码，自动恢复绿灯',
    xhsAccounts: {
      default: { status: 'ok', slot: 'default', lastSuccessAt: okTs, verifiedAt: okTs },
      'xhs-backup': { status: 'ok', slot: 'xhs-backup', lastSuccessAt: okRecoverTs, verifiedAt: okRecoverTs },
    },
  }, t0 + 75_000)
  assert.equal(openRep.command.alreadyLoggedIn, true)
  const monAfter = await opsMod.readOpsMonitor({ nowMs: t0 + 76_000 })
  assert.equal(monAfter.xhsAccountsAlert.lamp, 'green')
  assert.equal(monAfter.xhsAccountsAlert.slots.find(s => s.slot === 'xhs-backup').status, 'ok')

  // 4. 曾红灯后自动复检恢复 -> 服务端降为黄灯（不亮红点），且每次心跳实时推进 lastCheckedAt；人工点「确认恢复绿灯」后不再被旧心跳打回黄灯
  const blkTs = new Date(t0 + 100_000).toISOString()
  const recTs = new Date(t0 + 180_000).toISOString()
  const hb2Ts = new Date(t0 + 240_000).toISOString()
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: {
      default: { status: 'ok', slot: 'default', lastSuccessAt: okTs, checkedAt: blkTs, verifiedAt: okTs },
      'xhs-backup': { status: 'blocked', blockedAt: blkTs, verifyFailedAt: blkTs, checkedAt: blkTs, keyword: 'Seedance' },
    },
  }, t0 + 105_000)

  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: {
      default: { status: 'ok', slot: 'default', lastSuccessAt: okTs, checkedAt: recTs, verifiedAt: okTs },
      'xhs-backup': {
        status: 'ok',
        slot: 'xhs-backup',
        lastSuccessAt: recTs,
        checkedAt: recTs,
        verifiedAt: recTs,
        autoRecovered: true,
        recoveredAt: recTs,
        recoveredFromBlockedAt: blkTs,
        recoveredKeyword: 'Seedance',
      },
    },
  }, t0 + 185_000)

  const monYellow = await opsMod.readOpsMonitor({ nowMs: t0 + 186_000 })
  assert.equal(monYellow.xhsAccountsAlert.lamp, 'yellow')
  assert.equal(monYellow.xhsAccountsAlert.autoRecoveredOnly, true)
  assert.equal(monYellow.xhsAccountsAlert.unresolved, false)
  assert.equal(monYellow.xhsAccountsAlert.warning, true)
  const slot1Yellow = monYellow.xhsAccountsAlert.slots.find(s => s.slot === 'default')
  const slot2Yellow = monYellow.xhsAccountsAlert.slots.find(s => s.slot === 'xhs-backup')
  assert.equal(slot1Yellow.lastCheckedAt, recTs, 'slot1 lastCheckedAt should advance with heartbeat')
  assert.equal(slot2Yellow.lamp, 'yellow')
  assert.equal(slot2Yellow.autoRecovered, true)
  assert.equal(slot2Yellow.statusText, '曾异常·已恢复')

  // 点击「已知悉，恢复绿灯」-> 立刻变绿
  const ackedView = await opsMod.manageWorkerQueue(
    { operation: 'ackRecoveredAccount', platform: 'xiaohongshu', slot: 'xhs-backup' },
    actor,
    t0 + 200_000
  )
  assert.equal(ackedView.xhsAccountsAlert.lamp, 'green')
  assert.equal(ackedView.xhsAccountsAlert.slots.find(s => s.slot === 'xhs-backup').lamp, 'green')

  // 后续节点再次发来携带旧 recoveredAt 的心跳 -> 已被确认过，必须保持绿灯且更新最新 lastCheckedAt
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: {
      default: { status: 'ok', slot: 'default', lastSuccessAt: okTs, checkedAt: hb2Ts, verifiedAt: okTs },
      'xhs-backup': {
        status: 'ok',
        slot: 'xhs-backup',
        lastSuccessAt: recTs,
        checkedAt: hb2Ts,
        verifiedAt: recTs,
        autoRecovered: true,
        recoveredAt: recTs,
        recoveredFromBlockedAt: blkTs,
      },
    },
  }, t0 + 245_000)
  const monGreenAgain = await opsMod.readOpsMonitor({ nowMs: t0 + 246_000 })
  assert.equal(monGreenAgain.xhsAccountsAlert.lamp, 'green')
  assert.equal(monGreenAgain.xhsAccountsAlert.slots.find(s => s.slot === 'default').lastCheckedAt, hb2Ts)
  assert.equal(monGreenAgain.xhsAccountsAlert.slots.find(s => s.slot === 'xhs-backup').lastCheckedAt, hb2Ts)

  // 5. P0-2：待核验严禁被自动复检或缺失 resetRequestId 结束；红灯严禁被缺 verifiedAt 或旧 recoveredFromBlockedAt 解锁
  const blk2Ts = new Date(t0 + 300_000).toISOString()
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: {
      default: { status: 'ok', slot: 'default', lastSuccessAt: okTs, checkedAt: blk2Ts, verifiedAt: okTs },
      'xhs-backup': { status: 'blocked', slot: 'xhs-backup', blockedAt: blk2Ts, verifyFailedAt: blk2Ts, checkedAt: blk2Ts, keyword: 'Sora' },
    },
  }, t0 + 301_000)
  // 旧恢复来源(recoveredFromBlockedAt=blkTs != blk2Ts)或无 verifiedAt 绝不能解锁新红灯
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: {
      'xhs-backup': {
        status: 'ok',
        slot: 'xhs-backup',
        checkedAt: new Date(t0 + 310_000).toISOString(),
        verifiedAt: new Date(t0 + 310_000).toISOString(),
        autoRecovered: true,
        recoveredAt: new Date(t0 + 310_000).toISOString(),
        recoveredFromBlockedAt: blkTs,
      },
    },
  }, t0 + 311_000)
  let monCheck = await opsMod.readOpsMonitor({ nowMs: t0 + 312_000 })
  assert.equal(monCheck.xhsAccountsAlert.slots.find(s => s.slot === 'xhs-backup').status, 'blocked', 'stale recoveredFromBlockedAt must not unlock new block')

  // 进入待核验后，自动复检(autoRecovered=true)或无匹配 resetRequestId 绝不能结束待核验
  await opsMod.manageWorkerQueue({ operation: 'resetXhsSlot', slot: 'xhs-backup' }, actor, t0 + 320_000)
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: {
      'xhs-backup': {
        status: 'ok',
        slot: 'xhs-backup',
        checkedAt: new Date(t0 + 330_000).toISOString(),
        verifiedAt: new Date(t0 + 330_000).toISOString(),
        autoRecovered: true,
        recoveredAt: new Date(t0 + 330_000).toISOString(),
        recoveredFromBlockedAt: blk2Ts,
      },
    },
  }, t0 + 331_000)
  monCheck = await opsMod.readOpsMonitor({ nowMs: t0 + 332_000 })
  assert.equal(monCheck.xhsAccountsAlert.slots.find(s => s.slot === 'xhs-backup').pendingVerification, true, 'autoRecovered must not clear pendingVerification')

  // 6. P0-3：open_platform 缺少受信任 HTTPS 域名、错域名、或 verifiedAt 早于新红灯时一律拒绝解除红灯
  const blk3Ts = new Date(t0 + 400_000).toISOString()
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: { status: 'blocked', slot: 'default', blockedAt: blk3Ts, verifyFailedAt: blk3Ts, checkedAt: blk3Ts, reason: '需验证' },
  }, t0 + 401_000)
  const badOpenSent = await opsMod.sendWorkerCommand({ command: 'open_platform', platform: 'douyin', slot: 'default' }, actor, t0 + 405_000)
  const badOpenPoll = await opsMod.pollWorkerCommands({ workerId: 'macmini', waitMs: 0 }, { nowMs: t0 + 406_000 })
  const badOpenClaim = badOpenPoll.commands.find(c => c.id === badOpenSent.command.id)
  const badOpenRep = await opsMod.reportWorkerCommand({
    commandId: badOpenClaim.id,
    claimId: badOpenClaim.claimId,
    status: 'succeeded',
    alreadyLoggedIn: true,
    finalUrl: 'https://evil.example.com/',
    douyinAccount: { status: 'ok', slot: 'default', verifiedAt: new Date(t0 + 410_000).toISOString(), checkedAt: new Date(t0 + 410_000).toISOString() },
  }, t0 + 411_000)
  assert.notEqual(badOpenRep.command.alreadyLoggedIn, true, 'untrusted finalUrl must reject open_platform auto-login')
  monCheck = await opsMod.readOpsMonitor({ nowMs: t0 + 412_000 })
  assert.equal(monCheck.douyinAccountAlert.status, 'blocked')

  // 7. P1-2 & P1-3 & P1-8：同一次登录拦截产生的纯 blocked run 在账号恢复后自动消红；迟到旧恢复心跳不倒退新一轮黄灯；全绿时迟到 reset 不把绿灯打回待核验
  await opsMod.reportJobRun({
    runId: 'run-dy-blk-p1-2',
    triggerSource: 'schedule',
    startedAt: new Date(t0 + 414_000).toISOString(),
    finishedAt: new Date(t0 + 415_000).toISOString(),
    platforms: ['douyin'],
    status: 'blocked',
    error: '抖音登录拦截',
    platformResults: [{ platform: 'douyin', status: 'blocked', error: '需验证' }],
  })
  const dyRec1 = new Date(t0 + 450_000).toISOString()
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: {
      status: 'ok',
      slot: 'default',
      checkedAt: dyRec1,
      verifiedAt: dyRec1,
      autoRecovered: true,
      recoveredAt: dyRec1,
      recoveredFromBlockedAt: blk3Ts,
      recoveredReason: '需验证',
    },
  }, t0 + 451_000)
  const dyMonYellow = await opsMod.readOpsMonitor({ nowMs: t0 + 452_000 })
  assert.equal(dyMonYellow.douyinAccountAlert.lamp, 'yellow')
  assert.equal(dyMonYellow.platforms.find(p => p.platform === 'douyin').status, 'recovered')
  assert.equal(dyMonYellow.platforms.find(p => p.platform === 'douyin').lamp, 'yellow')
  assert.equal(dyMonYellow.runs.find(r => r.runId === 'run-dy-blk-p1-2').resolvedByAccountRecovery, true)

  // 迟到对已恢复 ok 的单平台重置请求不得将其打回待核验
  const lateSingleReset = await opsMod.manageWorkerQueue({ operation: 'resetPlatformAccount', platform: 'douyin', slot: 'default' }, actor, t0 + 455_000)
  assert.equal(lateSingleReset.douyinAccountAlert.status, 'ok')
  assert.notEqual(lateSingleReset.douyinAccountAlert.pendingVerification, true)

  // 节点时钟超前场景下确认恢复绿灯，后续旧心跳不得回弹
  await opsMod.manageWorkerQueue({ operation: 'ackRecoveredAccount', platform: 'douyin', slot: 'default' }, actor, t0 + 420_000)
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: {
      status: 'ok',
      slot: 'default',
      checkedAt: new Date(t0 + 460_000).toISOString(),
      verifiedAt: dyRec1,
      autoRecovered: true,
      recoveredAt: dyRec1,
      recoveredFromBlockedAt: blk3Ts,
    },
  }, t0 + 461_000)
  const dyMonGreen = await opsMod.readOpsMonitor({ nowMs: t0 + 462_000 })
  assert.equal(dyMonGreen.douyinAccountAlert.lamp, 'green')

  // 8. Round-2 QA 回归验证：
  // (a) 重放早于最新恢复时间的旧 blocked 心跳不得把黄/绿灯重新打红
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: { status: 'blocked', slot: 'default', blockedAt: blk3Ts, checkedAt: blk3Ts, reason: '迟到旧红灯' },
  }, t0 + 470_000)
  const dyStillGreen = await opsMod.readOpsMonitor({ nowMs: t0 + 471_000 })
  assert.equal(dyStillGreen.douyinAccountAlert.lamp, 'green', 'stale blocked replay must not revert recovered/acked green')

  // (b) 首次拦截在 +500s，最新核验失败在 +509s，夹在中间的 +507s 恢复记录和缺 verifiedAt 心跳均不得解锁红灯
  const blk4Ts = new Date(t0 + 500_000).toISOString()
  const vf4Ts = new Date(t0 + 509_000).toISOString()
  const midRecTs = new Date(t0 + 507_000).toISOString()
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: { status: 'blocked', slot: 'default', blockedAt: blk4Ts, checkedAt: blk4Ts, reason: '新一轮验证' },
  }, t0 + 501_000)
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: { status: 'blocked', slot: 'default', blockedAt: blk4Ts, verifyFailedAt: vf4Ts, checkedAt: vf4Ts, reason: '核验失败' },
  }, t0 + 509_500)
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: { status: 'ok', slot: 'default', checkedAt: new Date(t0 + 512_000).toISOString() },
  }, t0 + 512_000)
  assert.equal((await opsMod.readOpsMonitor({ nowMs: t0 + 512_500 })).douyinAccountAlert.status, 'blocked', 'plain checkedAt without verifiedAt must not unlock blocked')
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: {
      status: 'ok',
      slot: 'default',
      checkedAt: new Date(t0 + 513_000).toISOString(),
      verifiedAt: midRecTs,
      autoRecovered: true,
      recoveredAt: midRecTs,
      recoveredFromBlockedAt: blk4Ts,
    },
  }, t0 + 513_000)
  assert.equal((await opsMod.readOpsMonitor({ nowMs: t0 + 513_500 })).douyinAccountAlert.status, 'blocked', 'recovery older than verifyFailedAt must not unlock blocked')

  // (c) 缺 verifiedAt 的 capture_login_qr 回执不得把黄灯洗绿；混合入库失败和前一天旧拦截不被自动消红
  const dyRec2 = new Date(t0 + 520_000).toISOString()
  await opsMod.reportJobRun({
    runId: 'run-dy-old-prevday',
    triggerSource: 'schedule',
    startedAt: new Date(t0 - 86_400_000).toISOString(),
    finishedAt: new Date(t0 - 86_390_000).toISOString(),
    platforms: ['douyin'],
    status: 'blocked',
    error: '前一天旧拦截',
    platformResults: [{ platform: 'douyin', status: 'blocked', error: '需验证' }],
  }, t0 + 514_000)
  await opsMod.reportJobRun({
    runId: 'run-dy-mixed-ingest',
    triggerSource: 'schedule',
    startedAt: new Date(t0 + 502_000).toISOString(),
    finishedAt: new Date(t0 + 503_000).toISOString(),
    platforms: ['douyin'],
    status: 'blocked',
    error: '抖音登录拦截，且中台入库失败',
    platformResults: [{ platform: 'douyin', status: 'blocked', error: '中台入库失败' }],
  }, t0 + 514_500)
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: {
      status: 'ok',
      slot: 'default',
      checkedAt: dyRec2,
      verifiedAt: dyRec2,
      autoRecovered: true,
      recoveredAt: dyRec2,
      recoveredFromBlockedAt: blk4Ts,
    },
  }, t0 + 521_000)
  const monMixCheck = await opsMod.readOpsMonitor({ nowMs: t0 + 522_000 })
  assert.equal(monMixCheck.douyinAccountAlert.lamp, 'yellow')
  assert.notEqual(monMixCheck.runs.find(r => r.runId === 'run-dy-old-prevday')?.resolvedByAccountRecovery, true, 'previous day blocked run must not be auto-resolved')
  assert.notEqual(monMixCheck.runs.find(r => r.runId === 'run-dy-mixed-ingest')?.resolvedByAccountRecovery, true, 'mixed ingest error run must not be auto-resolved')

  const capSent = await opsMod.sendWorkerCommand({ command: 'capture_login_qr', platform: 'douyin', slot: 'default', qrSessionId: 'qrs-dy-r2-1' }, actor, t0 + 525_000)
  const capPoll = await opsMod.pollWorkerCommands({ workerId: 'macmini', waitMs: 0 }, { nowMs: t0 + 526_000 })
  const capClaim = capPoll.commands.find(c => c.id === capSent.command.id)
  const capRep = await opsMod.reportWorkerCommand({
    commandId: capClaim.id,
    claimId: capClaim.claimId,
    status: 'succeeded',
    alreadyLoggedIn: true,
    finalUrl: 'https://www.douyin.com/',
    douyinAccount: { status: 'ok', slot: 'default', checkedAt: new Date(t0 + 527_000).toISOString() },
  }, t0 + 528_000)
  assert.equal(capRep.command.status, 'failed', 'capture_login_qr without verifiedAt must not clear yellow lamp')
  assert.equal((await opsMod.readOpsMonitor({ nowMs: t0 + 529_000 })).douyinAccountAlert.lamp, 'yellow')
})

test('一屏渐进式运维改造：火山服务器与数据库存储监控、手动备份/清理接口及七槽位真实账号名持久化', async () => {
  const opsMod = await import('../ops-monitor.mjs')
  const { pageResult } = await import('../src/page-data.js')
  const { execFileSync } = await import('node:child_process')

  // 1. 昵称清洗防污染
  assert.equal(opsMod.sanitizeAccountNickname('登录'), '')
  assert.equal(opsMod.sanitizeAccountNickname('我的'), '')
  assert.equal(opsMod.sanitizeAccountNickname('Profile'), '')
  assert.equal(opsMod.sanitizeAccountNickname('  飞翔的海燕  '), '飞翔的海燕')
  assert.equal(opsMod.sanitizeAccountNickname('@vforest_watch'), '@vforest_watch')

  // 2. 心跳上报七账号昵称，且在后续不含昵称的心跳、重置和扫码恢复后持久保留
  const tBase = Date.now() + 7_200_000
  const iso1 = new Date(tBase).toISOString()
  const iso2 = new Date(tBase + 15_000).toISOString()
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: {
      default: { status: 'ok', slot: 'default', accountName: '小红书探路1号', lastSuccessAt: iso1, verifiedAt: iso1 },
      'xhs-backup': { status: 'blocked', slot: 'xhs-backup', accountName: '小红书探路2号', blockedAt: iso1, keyword: 'AI短片' },
    },
    douyinAccount: { status: 'ok', slot: 'default', accountName: '飞翔的海燕', checkedAt: iso1, verifiedAt: iso1 },
    bilibiliAccount: { status: 'ok', slot: 'default', accountName: '海燕看科技', checkedAt: iso1, verifiedAt: iso1 },
    xAccount: { status: 'ok', slot: 'default', accountName: '@vf_x_watch', checkedAt: iso1, verifiedAt: iso1 },
    tiktokAccount: { status: 'blocked', slot: 'default', accountName: '@vf_tt_01', blockedAt: iso1, reason: '滑块拦截' },
    instagramAccount: { status: 'ok', slot: 'default', accountName: '@vf_ig_lab', checkedAt: iso1, verifiedAt: iso1 },
  }, tBase)

  // 发送一次不携带 accountName 与空通用词的心跳 -> 原有真实账号名不得丢失
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: {
      default: { status: 'ok', slot: 'default', accountName: '我的', lastSuccessAt: iso2, verifiedAt: iso2 },
      'xhs-backup': { status: 'blocked', slot: 'xhs-backup', blockedAt: iso1, checkedAt: iso2, keyword: 'AI短片' },
    },
    douyinAccount: { status: 'ok', slot: 'default', checkedAt: iso2, verifiedAt: iso2 },
    tiktokAccount: { status: 'blocked', slot: 'default', blockedAt: iso1, checkedAt: iso2, reason: '滑块拦截' },
  }, tBase + 15_000)

  const mon = await call('/api/workbench?opsMonitor=1')
  assert.equal(mon.status, 200)
  assert.equal(mon.json.xhsAccountsAlert.slots.find(s => s.slot === 'default').accountName, '小红书探路1号')
  assert.equal(mon.json.xhsAccountsAlert.slots.find(s => s.slot === 'xhs-backup').accountName, '小红书探路2号')
  assert.equal(mon.json.douyinAccountAlert.accountName, '飞翔的海燕')
  assert.equal(mon.json.bilibiliAccountAlert.accountName, '海燕看科技')
  assert.equal(mon.json.xAccountAlert.accountName, '@vf_x_watch')
  assert.equal(mon.json.tiktokAccountAlert.accountName, '@vf_tt_01')
  assert.equal(mon.json.instagramAccountAlert.accountName, '@vf_ig_lab')

  // 3. 火山服务器与数据库存储监控字段齐备，且 pageResult 完整透传
  assert.ok(mon.json.serverStatus && typeof mon.json.serverStatus === 'object')
  assert.equal(mon.json.serverStatus.name, '火山云服务器')
  assert.equal(typeof mon.json.serverStatus.memTotalGb, 'number')
  assert.equal(typeof mon.json.serverStatus.diskFreeGb, 'number')
  assert.ok(mon.json.storageStatus && typeof mon.json.storageStatus === 'object')
  assert.equal(mon.json.storageStatus.name, '数据库与云存储')
  assert.equal(typeof mon.json.storageStatus.sqliteSizeMb, 'number')

  const normalizedPage = pageResult('opsMonitor', mon.json)
  assert.deepEqual(normalizedPage.serverStatus, mon.json.serverStatus)
  assert.deepEqual(normalizedPage.storageStatus, mon.json.storageStatus)

  // 4. 手动触发数据库快照备份与到期媒体清理接口鉴权与实效（未登录 401，普通成员 403，白名单为空/无效 403，可信管理员 200）
  delete process.env.VF_OPS_ADMIN_EMAILS
  const unauthBackup = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    body: { action: 'ops.backupDatabase', input: {} },
  })
  assert.equal(unauthBackup.status, 401)

  const normalMemReg = await fetch(base + '/api/workbench', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'account.register', input: { name: '普通同事', email: 'normal-member@example.com', password: 'password123' } }),
  })
  const normalMemCookie = (normalMemReg.headers.get('set-cookie') || '').split(';')[0]

  const memberDeniedBackup = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: { Cookie: normalMemCookie },
    body: { action: 'ops.backupDatabase', input: {} },
  })
  assert.equal(memberDeniedBackup.status, 403)
  assert.equal(mon.json.storageStatus.canManage, true)

  const memberDeniedCleanup = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: { Cookie: normalMemCookie },
    body: { action: 'ops.cleanupExpiredMedia', input: {} },
  })
  assert.equal(memberDeniedCleanup.status, 403)

  process.env.VF_OPS_ADMIN_EMAILS = ' , ; '
  assert.equal((await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.backupDatabase', input: {} },
  })).status, 403)

  process.env.VF_OPS_ADMIN_EMAILS = 'admin-monitor@example.com'
  try {
    const backupRes = await call('/api/workbench', {
      method: 'POST',
      body: { action: 'ops.backupDatabase', input: {} },
    })
    assert.equal(backupRes.status, 200)
    assert.equal(backupRes.json.ok, true)
    assert.equal(backupRes.json.monitor.storageStatus.canManage, true)
    assert.equal(backupRes.json.monitor.storageStatus.backedUpToday, true)
    assert.ok(backupRes.json.monitor.storageStatus.backupCount >= 1)

    const cleanupRes = await call('/api/workbench', {
      method: 'POST',
      body: { action: 'ops.cleanupExpiredMedia', input: {} },
    })
    assert.equal(cleanupRes.status, 200)
    assert.equal(cleanupRes.json.ok, true)
    assert.ok(cleanupRes.json.cleanup && typeof cleanupRes.json.cleanup === 'object')
  } finally {
    delete process.env.VF_OPS_ADMIN_EMAILS
  }

  // 5. Python 节点昵称持久化与低频自动补齐探测（确保关闭临时空间且单参数 evaluate）
  const pyNickCheck = execFileSync('python3', ['-c', `
import importlib.util, json, os, pathlib, tempfile
spec = importlib.util.spec_from_file_location("vf_worker_nick", "scripts/vf-macmini-worker.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

with tempfile.TemporaryDirectory() as tmp:
    root = pathlib.Path(tmp)
    os.environ["VF_XHS_SLOT_STATE_FILE"] = str(root / "xhs.json")
    os.environ["VF_PLATFORM_STATE_FILE"] = str(root / "plat.json")
    os.environ["VF_NICK_PROBE_INTERVAL_SEC"] = "60"

    assert mod.save_local_account_nickname("xiaohongshu", "default", "我的") == ""
    assert mod.save_local_account_nickname("xiaohongshu", "default", "<script>alert(1)</script>") == ""
    assert mod.save_local_account_nickname("xiaohongshu", "default", "黄白小号A") == "黄白小号A"
    assert mod.load_xhs_accounts_slots()["default"]["accountName"] == "黄白小号A"

    # 模拟存在有效 Cookie 的槽位自动补齐缺失昵称，且脚本包含 await task.finish({ keep: [] })
    mod._check_slot_cookie_presence = lambda sl: {"has_dir": True, "db_count": 1, "read_ok": True, "xiaohongshu": True, "douyin": True, "bilibili": False, "x": False, "tiktok": False, "instagram": False}
    mod._prepare_ego_slot_cmd = lambda sl: ["mock-ego"]
    captured_scripts = []
    def _mock_nick_run(cmd_args, *a, **kw):
        js = str(kw.get("input") or "")
        captured_scripts.append(js)
        nick = "小红书2号真名" if "xhs-backup" in js else "飞翔的海燕"
        class _R:
            returncode = 0
            stdout = 'VF_NICK_RESULT:' + json.dumps({"accountName": nick, "closedSpace": True}) + '\\n'
            stderr = ""
        return _R()
    mod.subprocess.run = _mock_nick_run
    found = mod.discover_missing_account_nicknames(max_probes=3)
    assert len(found) == 2, found
    assert all("await task.finish({ keep: [] });" in s for s in captured_scripts)
    hb = mod.probe_all_accounts_health()
    assert hb["xhsAccounts"]["default"]["accountName"] == "黄白小号A"
    assert hb["xhsAccounts"]["xhs-backup"]["accountName"] == "小红书2号真名"
    assert hb["douyinAccount"]["accountName"] == "飞翔的海燕"
    print(json.dumps({"ok": True}))
`], { cwd: process.cwd(), encoding: 'utf8' })
  assert.equal(JSON.parse(pyNickCheck.trim().split('\n').pop()).ok, true)
})
