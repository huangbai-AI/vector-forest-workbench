import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { build } from 'vite'

const runAsync = promisify(execFile)

const tempDir = await mkdtemp(join(tmpdir(), 'workbench-ops-weekly-summary-'))
process.env.WORKBENCH_DATA = tempDir
process.env.VF_DISABLE_ASYNC_ENRICH = '1'
process.env.WORKBENCH_DISABLE_BUILTIN_SKILLS = '1'
process.env.WORKBENCH_SKIP_AI_CLI = '1'
process.env.VF_AUTOMATION_API_KEY = 'vf-weekly-summary-test-secret'

const { api } = await import('../server.mjs')
const { closeDatabase } = await import('../db.mjs')
const { mergeTopicsLibrarySnapshot } = await import('../src/page-data.js')
const { mergeWithDefaults, formatRuleScopeBrief } = await import('../src/WeeklyHotConfigPanel.jsx').catch(() => ({}))

const server = createServer(api)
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
  closeDatabase()
  delete process.env.VF_AUTOMATION_API_KEY
  delete process.env.VF_DISABLE_ASYNC_ENRICH
  delete process.env.WORKBENCH_DISABLE_BUILTIN_SKILLS
  delete process.env.WORKBENCH_SKIP_AI_CLI
  server.closeAllConnections?.()
  await new Promise(resolve => server.close(resolve))
  await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})
})

test('运维「选题分析总结」新规则配置、队列执行、跨参考组合排重、商单匹配与一键采纳进正式选题库闭环', async () => {
  const authHeaders = { 'X-VF-Automation-Key': 'vf-weekly-summary-test-secret' }

  const reg = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'account.register',
      input: { name: '黄白', email: 'weekly-summary@example.com', password: 'password123' },
    },
  })
  assert.equal(reg.status, 200)

  // 1. 测试仅启用「选题分析总结」无平台规则时可正常保存，且后续单独修改 aiCuration 不会误报“至少勾选一个抓取平台”
  const saveOnlySummary = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'topics.saveWeeklyHotConfig',
      input: {
        rules: [
          {
            id: 'rule-weekly-summary',
            name: '周三晚自动选题简报',
            mode: 'summary',
            enabled: true,
            frequency: 'weekly',
            weekdays: [3],
            runTime: '20:30',
            scheduleJitterMinutes: 10,
            summaryConfig: {
              scope: 'current_week',
              includeHistoryRecall: true,
              proposalCount: 3,
            },
          },
        ],
      },
    },
  })
  assert.equal(saveOnlySummary.status, 200)
  assert.equal(saveOnlySummary.json.config.rules.length, 1)
  assert.equal(saveOnlySummary.json.config.rules[0].mode, 'summary')
  assert.deepEqual(saveOnlySummary.json.config.rules[0].platforms, [])
  assert.equal(saveOnlySummary.json.config.rules[0].summaryConfig.proposalCount, 3)

  const updateCurationOnly = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'topics.saveWeeklyHotConfig',
      input: {
        aiCuration: {
          keepPerRun: 12,
          linkActiveDeals: true,
        },
      },
    },
  })
  assert.equal(updateCurationOnly.status, 200)
  assert.equal(updateCurationOnly.json.config.aiCuration.keepPerRun, 12)
  assert.equal(updateCurationOnly.json.config.rules[0].mode, 'summary')

  if (mergeWithDefaults && formatRuleScopeBrief) {
    const mergedUiCfg = mergeWithDefaults(updateCurationOnly.json.config)
    assert.equal(mergedUiCfg.rules[0].mode, 'summary')
    assert.match(formatRuleScopeBrief(mergedUiCfg.rules[0]), /3 个选题提案/)
  }

  // 2. 验证 Mac mini 守护脚本对 summary 规则的并行排期计算
  const pyOut = execFileSync('python3', [
    '-c',
    `
import importlib.util, json
from datetime import datetime
from zoneinfo import ZoneInfo

spec = importlib.util.spec_from_file_location("worker", "scripts/vf-macmini-worker.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

SH = ZoneInfo("Asia/Shanghai")
now = datetime(2026, 12, 30, 19, 30, tzinfo=SH) # 周三 19:30
cfg = {
    "rules": [
        {"id": "r-sum", "name": "周三晚自动选题简报", "mode": "summary", "enabled": True, "frequency": "weekly", "weekdays": [3], "runTime": "20:30", "scheduleJitterMinutes": 0},
    ]
}
dt1, sk1, rule1 = mod.compute_next_scheduled_rule_plan(cfg, now, {})
assert rule1["id"] == "r-sum" and rule1["mode"] == "summary" and sk1.startswith("r-sum:")
print(json.dumps({"ok": True, "sk1": sk1}))
`,
  ], { encoding: 'utf8' })
  assert.equal(JSON.parse(pyOut.trim()).ok, true)

  // 3. 创建一条近期 30 天待拍商单 + 已有正式选题 + 本周参考库素材，验证排重与商单匹配
  const futureDelivery = new Date(Date.now() + 10 * 86400000 + 8 * 3600000).toISOString().slice(0, 10)
  const dealRes = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'deals.save',
      input: {
        client: 'Seedance',
        title: 'Seedance 2.5 视频生成新品合作',
        status: '已定题',
        deliveryDate: futureDelivery,
        brief: '用真实照片配合 Seedance 2.5 生成电影感镜头并展示原生音效',
      },
    },
  })
  assert.equal(dealRes.status, 200)

  const existingFormal = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'topics.add',
      input: {
        url: '',
        category: '选题',
        title: '已拍过的老旧正式选题名称',
        description: '这是之前已经定过题并拍完的选题描述，用于测试排重对照统计。',
      },
    },
  })
  assert.equal(existingFormal.status, 200)

  const importRefs = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'topics.importWeeklyHot',
      input: {
        runId: 'seed-refs-01',
        platforms: ['x', 'github', 'instagram'],
        items: [
          {
            platform: 'x',
            url: 'https://x.com/creator_a/status/1990000000000000001',
            sourcePostId: 'x:1990000000000000001',
            title: 'Seedance 2.5 实拍随拍一键转电影感大片与原生音效实测',
            author: 'creator_a',
            likes: 18500,
            typeTags: ['AIGC教程'],
            toolsMentioned: ['Seedance'],
            whatItDoes: '前 3 秒把普通手机随拍和生成的电影级镜头左右同框对比',
            whatItTeaches: '演示角色资产图加五段式音效提示词控制镜头衔接',
            whyItsGood: '复杂光影接得住，多镜头人物风格不会串',
          },
          {
            platform: 'instagram',
            url: 'https://www.instagram.com/reel/SeedPartner02/',
            sourcePostId: 'instagram:SeedPartner02',
            title: '电影感分镜光线对比三步拆解法',
            author: 'cinema_lab',
            likes: 42000,
            typeTags: ['AIGC教程'],
            toolsMentioned: ['Seedance'],
            whatItDoes: '开头直接放出三组不同色温光线的实测成片',
            whatItTeaches: '用三步公式固定镜头景别与环境音节奏',
            whyItsGood: '普通观众一眼看懂前后质感差距',
          },
          {
            platform: 'github',
            url: 'https://github.com/demo-org/claude-code-tv-deck',
            sourcePostId: 'github:demo-org/claude-code-tv-deck',
            title: '用 Claude Code 十分钟写一套客厅无广告互动卡片桌面',
            author: 'demo-org',
            likes: 3600,
            mediaType: 'repo',
            typeTags: ['VibeCoding教程'],
            toolsMentioned: ['Claude Code'],
            whatItDoes: '直接展示电视屏幕秒切极简互动卡片的丝滑效果',
            whatItTeaches: '开源模板一键部署并支持手机扫码投屏留言',
            whyItsGood: '生活场景极其接地气，完播和收藏率高',
          },
        ],
      },
    },
  })
  assert.equal(importRefs.status, 200)
  assert.equal(importRefs.json.added, 3)

  // 4. 通过运维队列派发 rule-weekly-summary，并模拟节点拉取上下文 -> 提交总结 -> 完成队列任务
  const enq = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'ops.enqueueTask',
      input: { ruleId: 'rule-weekly-summary', prioritize: true },
    },
  })
  assert.equal(enq.status, 200)
  assert.equal(enq.json.task.kind, 'topic_summary')
  assert.equal(enq.json.task.ruleMode, 'summary')
  assert.deepEqual(enq.json.task.platforms, [])
  assert.equal(enq.json.task.summaryConfig.proposalCount, 3)

  const hbClaim = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.workerHeartbeat',
      input: { workerId: 'macmini', state: 'idle', claimNext: true },
    },
  })
  assert.equal(hbClaim.status, 200)
  const claimed = hbClaim.json.claimedTask
  assert.ok(claimed && claimed.id === enq.json.task.id)

  const startTask = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.updateWorkerTask',
      input: {
        taskId: claimed.id,
        attemptId: claimed.attemptId,
        status: 'running',
        progress: '正在汇总本周参考库素材…',
        progressPercent: 25,
      },
    },
  })
  assert.equal(startTask.status, 200)

  const ctxRes = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'topics.prepareWeeklySummaryContext',
      input: { ruleId: 'rule-weekly-summary' },
    },
  })
  assert.equal(ctxRes.status, 200)
  assert.equal(ctxRes.json.analyzedRefCount, 3)
  assert.equal(ctxRes.json.excludedExistingTopicsCount, 1)
  assert.equal(ctxRes.json.activeDeals.length, 1)
  assert.equal(ctxRes.json.activeDeals[0].client, 'Seedance')

  // 提交带禁用词（接得住/不会串）与混合不存在 ID 的模拟 AI 总结，检验服务端严格净化与真实参考 ID 校验
  const realIds = ctxRes.json.primaryReferences.map(r => r.id)
  const saveSum = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'topics.saveWeeklySummary',
      input: {
        runId: claimed.id,
        taskId: claimed.id,
        attemptId: claimed.attemptId,
        ruleId: 'rule-weekly-summary',
        ruleName: '周三晚自动选题简报',
        triggerSource: 'manual',
        weekStart: ctxRes.json.weekStart,
        generationMode: 'ai',
        model: 'gemini-3.1-pro-preview',
        trendOverview: '本周 Seedance 实拍转电影感与 Claude Code 家庭小工具热度最高，复杂镜头接得住且人物不会串。',
        hotKeywords: ['Seedance 2.5', 'Claude Code'],
        proposals: [
          {
            title: '普通手机随拍三步变电影感短片：Seedance 2.5 光影与原生音效实测',
            track: 'deal_match',
            matchedDeal: { client: 'Seedance' },
            typeTags: ['AIGC教程'],
            angle: '组合两条高赞实测的左右同框反差与三步光线公式，复杂运镜接得住',
            description: '开头前 3 秒直接放手机原片与电影感成片同框反差；中间用三步演示角色资产图和原生音效提示词，保证画面不会串；结尾现场播放原声验证。',
            tags: ['Seedance', '电影感'],
            references: [
              { topicId: realIds[0], role: '主参考', borrowPoint: '借左右同框反差揭晓，画面接得住' },
              { topicId: realIds[1], role: '辅助参考', borrowPoint: '借三组光线实测结构，风格不会串' },
              { topicId: 'fake-nonexistent-id-999', role: '无效参考', borrowPoint: '应被自动过滤剔除' },
            ],
          },
          {
            title: '用 Claude Code 给家里电视做一套无广告互动桌面',
            track: 'self_media',
            typeTags: ['VibeCoding教程'],
            angle: '把开源仓库变成 10 分钟家庭生活改造实录',
            description: '开头展示客厅电视原本满屏广告变成清爽卡片桌面的反差；中间三步演示拉取模板、改卡片与手机联动留言；结尾用电视遥控器实测体验。',
            tags: ['Claude Code', '开源实战'],
            references: [
              { topicId: realIds[2], role: '主参考', borrowPoint: '借家庭客厅生活化改造切口' },
            ],
          },
        ],
      },
    },
  })
  assert.equal(saveSum.status, 200)
  assert.equal(saveSum.json.summary.proposals.length, 2)
  assert.equal(saveSum.json.summary.trendOverview.includes('接得住'), false)
  assert.equal(saveSum.json.summary.trendOverview.includes('不会串'), false)

  const p0 = saveSum.json.summary.proposals[0]
  assert.equal(p0.track, 'deal_match')
  assert.equal(p0.matchedDeal.client, 'Seedance')
  assert.equal(p0.references.length, 2) // 假 ID 已被剥离
  assert.equal(p0.description.includes('接得住'), false)
  assert.equal(p0.description.includes('不会串'), false)
  assert.equal(p0.references[0].borrowPoint.includes('接得住'), false)

  const finishTask = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'ops.updateWorkerTask',
      input: {
        taskId: claimed.id,
        attemptId: claimed.attemptId,
        linkedRunId: claimed.id,
        status: 'succeeded',
        resultSummary: '已完成本周选题简报',
        progressPercent: 100,
      },
    },
  })
  assert.equal(finishTask.status, 200)

  // 5. 验证运维运行记录与 opsRunTopics 返回完整的 weeklySummary 及关联参考素材
  const runTopicsRes = await call(`/api/workbench?opsRunTopics=${encodeURIComponent(claimed.id)}`)
  assert.equal(runTopicsRes.status, 200)
  assert.ok(runTopicsRes.json.weeklySummary)
  assert.equal(runTopicsRes.json.weeklySummary.id, saveSum.json.summary.id)
  assert.equal(runTopicsRes.json.items.length, 3)

  // 6. 验证 GET ?topics=1 携带 weeklySummaries 与 summariesRevision，且增量轮询可识别简报更新
  const topicsSnap1 = await call('/api/workbench?topics=1')
  assert.equal(topicsSnap1.status, 200)
  assert.equal(topicsSnap1.json.weeklySummaries.length, 1)
  assert.ok(topicsSnap1.json.summariesRevision >= 1)

  const unchangedPoll = await call(
    `/api/workbench?topics=1&sinceRevision=${topicsSnap1.json.revision}&sinceConfigRevision=${topicsSnap1.json.weeklyHotConfig.revision}&sinceSummariesRevision=${topicsSnap1.json.summariesRevision}`
  )
  assert.equal(unchangedPoll.json.unchanged, true)

  // 7. 测试折叠（暂不考虑）第二个提案 + 一键采纳第一个提案进正式选题库（含重复点击幂等防重）
  const p1 = saveSum.json.summary.proposals[1]
  const dismissRes = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'topics.dismissSummaryProposal',
      input: { summaryId: saveSum.json.summary.id, proposalId: p1.id },
    },
  })
  assert.equal(dismissRes.status, 200)
  assert.ok(dismissRes.json.summary.proposals.find(p => p.id === p1.id).dismissedAt)

  // 仅简报版本号变化时，增量轮询必须返回最新数据而非 unchanged
  const changedSumPoll = await call(
    `/api/workbench?topics=1&sinceRevision=${topicsSnap1.json.revision}&sinceConfigRevision=${topicsSnap1.json.weeklyHotConfig.revision}&sinceSummariesRevision=${topicsSnap1.json.summariesRevision}`
  )
  assert.notEqual(changedSumPoll.json.unchanged, true)
  const mergedClient = mergeTopicsLibrarySnapshot(topicsSnap1.json, changedSumPoll.json)
  assert.ok(mergedClient.summariesRevision > topicsSnap1.json.summariesRevision)

  const adopt1 = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'topics.adoptSummaryProposal',
      input: { summaryId: saveSum.json.summary.id, proposalId: p0.id },
    },
  })
  assert.equal(adopt1.status, 200)
  assert.equal(adopt1.json.alreadyAdopted, false)
  assert.equal(adopt1.json.topic.category, '选题')
  assert.deepEqual(adopt1.json.topic.referenceTopicIds, [realIds[0], realIds[1]])
  assert.equal(adopt1.json.topic.referenceNotes.length, 2)
  assert.ok(adopt1.json.topic.contributors.includes('AI'))

  // 再次点击采纳同一提案：幂等返回已有正式选题，绝不重复创建，且原参考视频依然保留在「参考库」
  const adoptAgain = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'topics.adoptSummaryProposal',
      input: { summaryId: saveSum.json.summary.id, proposalId: p0.id },
    },
  })
  assert.equal(adoptAgain.status, 200)
  assert.equal(adoptAgain.json.alreadyAdopted, true)
  assert.equal(adoptAgain.json.collectedId, adopt1.json.collectedId)

  const allItemsAfter = adoptAgain.json.items.filter(it => !it.deletedAt)
  const refsStillInRefLib = allItemsAfter.filter(it => it.category === '参考')
  assert.equal(refsStillInRefLib.length, 3)

  // 8. 补入第 4 条未拍的设计海报参考，测试离线 topics.generateWeeklySummary：
  //    - 原先已采纳的提案状态与已折叠提案状态均不丢失；
  //    - 不会重复产生已采纳参考组合的克隆卡片，且第 4 条新参考被完整覆盖；
  //    - 所有生成的标题无重复工具名前缀（如 Seedance Seedance）、无半截断词、无未闭合括号。
  const extraPosterImport = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'topics.importWeeklyHot',
      input: {
        runId: 'seed-refs-02',
        platforms: ['bilibili'],
        items: [
          {
            platform: 'bilibili',
            url: 'https://www.bilibili.com/video/BV1PosterQaTest',
            sourcePostId: 'bilibili:BV1PosterQaTest',
            title: '普通商品随手拍重排成双色印刷质感海报的全过程',
            author: '设计练习生',
            likes: 15800,
            typeTags: ['设计教程'],
            toolsMentioned: ['Photoshop'],
            whatItDoes: '前 3 秒原图与双色印刷海报并排揭晓',
            whatItTeaches: '三步配色与网点纸张质感叠加',
            whyItsGood: '普通观众看完就能照着试',
          },
        ],
      },
    },
  })
  assert.equal(extraPosterImport.status, 200)

  const regen = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'topics.generateWeeklySummary',
      input: { weekStart: ctxRes.json.weekStart },
    },
  })
  assert.equal(regen.status, 200)
  const regenProposals = regen.json.summary.proposals
  assert.ok(regenProposals.some(p => p.adoptedTopicId === adopt1.json.collectedId))
  // 已折叠的同组合候选在重新总结后仍保持 dismissedAt
  const claudePropAfter = regenProposals.find(p => p.references.some(r => r.topicId === realIds[2]))
  assert.ok(claudePropAfter && claudePropAfter.dismissedAt)
  // 第 4 条设计海报参考被成功覆盖，且已采纳的双参考组合 [realIds[0], realIds[1]] 既不会整组克隆，也不会被单拆成单参考（新案例实操）假新题
  assert.ok(regenProposals.some(p => !p.adoptedTopicId && p.title.includes('双色印刷质感海报')))
  const leakedAdoptedRefClones = regenProposals.filter(p =>
    !p.adoptedTopicId &&
    p.references.some(r => r.topicId === realIds[0] || r.topicId === realIds[1])
  )
  assert.equal(leakedAdoptedRefClones.length, 0)
  for (const prop of regenProposals) {
    assert.equal(prop.title.includes('新案例实操'), false, `不应硬拼假后缀: ${prop.title}`)
    assert.equal(/Seedance\s+Seedance|Claude Code\s+Claude Code/i.test(prop.title), false, `重复工具词缀: ${prop.title}`)
    const openParens = (prop.title.match(/[（(]/g) || []).length
    const closeParens = (prop.title.match(/[）)]/g) || []).length
    assert.equal(openParens, closeParens, `存在未闭合括号: ${prop.title}`)
    assert.equal(/开源小$|与环[:：]/.test(prop.title), false, `存在半截断字: ${prop.title}`)
  }

  // 9. 验证点赞/收藏规则（小红书+抖音）+ T12（开源榜单规则）+ T08（选题分析总结规则）并行保存与入队共存，以及未来空周按近期参考回退生成简报
  const coexistRulesRes = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'topics.saveWeeklyHotConfig',
      input: {
        rules: [
          {
            id: 'rule-fav-sync',
            name: '小红书与抖音收藏同步',
            mode: 'favorites',
            enabled: true,
            frequency: 'daily',
            weekdays: [1, 2, 3, 4, 5, 6, 7],
            runTime: '11:30',
            platforms: ['xiaohongshu', 'douyin'],
            overseas: { skipThemeFilter: true },
          },
          {
            id: 'rule-oss-trending',
            name: '开源榜单周精选',
            mode: 'trending',
            enabled: true,
            frequency: 'weekly',
            weekdays: [3],
            runTime: '10:30',
            platforms: ['github', 'hellogithub'],
          },
          {
            id: 'rule-weekly-summary',
            name: '周三晚自动选题简报',
            mode: 'summary',
            enabled: true,
            frequency: 'weekly',
            weekdays: [3],
            runTime: '20:30',
            scheduleJitterMinutes: 0,
            summaryConfig: {
              scope: 'current_week',
              includeHistoryRecall: true,
              proposalCount: 4,
            },
          },
        ],
      },
    },
  })
  assert.equal(coexistRulesRes.status, 200)
  assert.deepEqual(
    coexistRulesRes.json.config.rules.map(r => r.mode),
    ['favorites', 'trending', 'summary'],
  )

  const enqFav = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'ops.enqueueTask',
      input: { ruleId: 'rule-fav-sync' },
    },
  })
  assert.equal(enqFav.status, 200)
  assert.equal(enqFav.json.task.kind, 'favorite_sync')
  assert.equal(enqFav.json.task.ruleMode, 'favorites')
  assert.deepEqual(enqFav.json.task.platforms, ['xiaohongshu', 'douyin'])

  const futureEmptyWeek = new Date(Date.parse(ctxRes.json.weekStart + 'T00:00:00Z') + 7 * 86400000)
    .toISOString()
    .slice(0, 10)
  const fallbackBriefRes = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'topics.generateWeeklySummary',
      input: {
        weekStart: futureEmptyWeek,
        fallbackRecentWhenEmpty: true,
      },
    },
  })
  assert.equal(fallbackBriefRes.status, 200)
  assert.equal(fallbackBriefRes.json.summary.weekStart, futureEmptyWeek)
  assert.ok(fallbackBriefRes.json.summary.analyzedRefCount >= 4)
  assert.ok(fallbackBriefRes.json.summary.proposals.length >= 1)
})

test('WebKit 交互验证：简报有待办默认展开、全部处理完自动收起窄条、多关联参考并排封面点播与详情联动', { skip: process.platform !== 'darwin' }, async t => {
  const uiDir = await mkdtemp(join(tmpdir(), 'vf-weekly-brief-ui-'))
  const runner = join(uiDir, 'runner')
  const runnerSrc = join(uiDir, 'WebKitRunner.m')
  const scriptFile = join(uiDir, 'verify-brief-ui.js')
  const webkitSrc = (await readFile('tests/browser/WebKit.m', 'utf8')).replace(
    '[window orderBack:nil];',
    'window.alphaValue = 0.01; window.ignoresMouseEvents = YES; [window orderFront:nil];'
  )
  await writeFile(runnerSrc, webkitSrc, 'utf8')
  const toolsSDK = '/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk'
  const sdk = process.env.SDKROOT || (existsSync(toolsSDK) ? toolsSDK : (await runAsync('xcrun', ['--show-sdk-path'])).stdout.trim())
  await runAsync('clang', ['-isysroot', sdk, '-fobjc-arc', '-framework', 'Cocoa', '-framework', 'WebKit', runnerSrc, '-o', runner])

  const { output } = await build({ logLevel: 'error', publicDir: false, build: { write: false } })
  const files = new Map(output.map(file => [file.fileName, file]))

  const uiServer = createServer((req, res) => {
    if (cookie && !req.headers.cookie) req.headers.cookie = cookie
    if (req.url?.startsWith('/api/')) return api(req, res)
    const { pathname } = new URL(req.url, 'http://localhost')
    const key = pathname === '/' ? 'index.html' : pathname.slice(1)
    const file = files.get(key) || (!pathname.includes('.') ? files.get('index.html') : null)
    if (!file) { res.writeHead(404).end(); return }
    res.setHeader('Content-Type', pathname.endsWith('.js') ? 'application/javascript' :
      pathname.endsWith('.css') ? 'text/css' : 'text/html; charset=utf-8')
    res.end(file.code ?? file.source)
  })
  await new Promise(r => uiServer.listen(0, '127.0.0.1', r))
  t.after(async () => {
    uiServer.closeAllConnections?.()
    await new Promise(r => uiServer.close(r))
    await rm(uiDir, { recursive: true, force: true }).catch(() => {})
  })
  const uiBase = `http://127.0.0.1:${uiServer.address().port}`

  const authHeaders = { 'X-VF-Automation-Key': 'vf-weekly-summary-test-secret' }
  const onePxJpg = 'data:image/jpeg;base64,' + Buffer.concat([
    Buffer.from('ffd8ffe000104a46494600010101004800480000ffdb004300080606070605080707070909080a0c140d0c0b0b0c1912130f141d1a1f1e1d1a1c1c20242e2720222c231c1c2837292c30313434341f27393d38323c2e333432ffc0000b080001000101011100ffc40014000100000000000000000000000000000008ffc40014100100000000000000000000000000000000ffda0008010100003f00d2cf20ffd9', 'hex'),
    Buffer.alloc(520),
  ]).toString('base64')

  const ytImport = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'topics.importWeeklyHot',
      input: {
        runId: 'seed-ui-multiref',
        platforms: ['youtube', 'instagram', 'x'],
        items: [
          {
            platform: 'youtube',
            url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
            sourcePostId: 'youtube:dQw4w9WgXcQ',
            title: 'YouTube 多参考第一条视频实测',
            author: 'yt_creator',
            likes: 12000,
            thumbnail: onePxJpg,
            typeTags: ['AIGC教程'],
          },
          {
            platform: 'instagram',
            url: 'https://www.instagram.com/reel/MultiRefIg02/',
            sourcePostId: 'instagram:MultiRefIg02',
            title: 'Instagram 多参考第二条光线实测',
            author: 'ig_creator',
            likes: 23000,
            thumbnail: onePxJpg,
            typeTags: ['AIGC教程'],
          },
          {
            platform: 'x',
            url: 'https://x.com/multi_x/status/1992000000000000303',
            sourcePostId: 'x:1992000000000000303',
            title: 'X 多参考第三条音效对比',
            author: 'multi_x',
            likes: 9800,
            thumbnail: onePxJpg,
            typeTags: ['AIGC教程'],
          },
        ],
      },
    },
  })
  assert.equal(ytImport.status, 200)

  const snapBefore = await call('/api/workbench?topics=1')
  const threeRefs = snapBefore.json.items.filter(it => !it.deletedAt && it.category === '参考' && /多参考第/.test(it.title))
  assert.equal(threeRefs.length, 3)

  // 写入当前周简报：包含 2 个全新未处理提案（提案 A 关联全部 3 条视频参考，提案 B 关联 1 条参考）
  const currentWk = snapBefore.json.weeklySummaries.find(s => s.weekStart !== snapBefore.json.weeklySummaries[0]?.weekStart)?.weekStart
    || threeRefs[0].weekStart
  const freshSave = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'topics.saveWeeklySummary',
      input: {
        runId: 'ui-brief-fresh-run',
        weekStart: currentWk,
        resetDismissed: true,
        generationMode: 'ai',
        trendOverview: '本周三条跨平台视频参考组合实测。',
        hotKeywords: ['三参考并排'],
        proposals: [
          {
            id: 'prop-ui-three-refs',
            title: '三参考并排对照点播正式选题测试',
            track: 'self_media',
            typeTags: ['AIGC教程'],
            angle: '串联三条不同平台参考视频直接点播对照',
            description: '验证采纳含三条参考的提案后，卡片与详情均并排展示全部三条参考且点小封面直接触发播放预览。',
            references: [
              { topicId: threeRefs[0].id, role: '主参考', borrowPoint: '开头结构' },
              { topicId: threeRefs[1].id, role: '辅助参考', borrowPoint: '光线对比' },
              { topicId: threeRefs[2].id, role: '补充参考', borrowPoint: '音效节奏' },
            ],
          },
          {
            id: 'prop-ui-last-pending',
            title: '最后一条待办提案处理完自动收起测试',
            track: 'self_media',
            typeTags: ['设计教程'],
            angle: '测试全部提案处理完毕后自动折叠成一行窄条',
            description: '当本条也被标记暂不考虑或采纳后，简报应自动收起并保留手动展开能力。',
            references: [
              { topicId: threeRefs[0].id, role: '主参考', borrowPoint: '画面排版' },
            ],
          },
        ],
      },
    },
  })
  assert.equal(freshSave.status, 200)

  // 将该周旧已采纳正式选题先清理或确认至少有上述 2 条未处理提案
  const verifyPending = freshSave.json.summary.proposals.filter(p => !p.adoptedTopicId && !p.dismissedAt)
  assert.equal(verifyPending.length, 2)

  const browserScript = `
    const issues = [];
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    async function until(fn, label, timeout = 6000) {
      const end = performance.now() + timeout;
      while (!fn()) {
        if (performance.now() > end) throw new Error('Timeout: ' + label);
        await sleep(30);
      }
    }

    location.hash = '#topics';
    await until(() => document.querySelector('.weekly-brief-card .weekly-brief-toggle-head'), 'weekly brief mounted');

    // 1. 有未处理候选提案时：进入页面默认展开
    const toggleBtn = document.querySelector('.weekly-brief-toggle-head');
    if (toggleBtn.getAttribute('aria-expanded') !== 'true' || !document.querySelector('.weekly-brief-body')) {
      issues.push('expected brief expanded by default when pending proposals exist');
    }

    // 2. 采纳含 3 条参考的提案 A（此时还剩提案 B 未处理，简报保持展开）
    const propCards = [...document.querySelectorAll('.weekly-brief-proposal-card')];
    const targetPropA = propCards.find(el => el.innerText.includes('三参考并排对照点播正式选题测试'));
    if (!targetPropA) throw new Error('missing targetPropA');
    const adoptBtnA = [...targetPropA.querySelectorAll('button')].find(b => b.innerText.includes('采纳进选题库'));
    adoptBtnA.click();
    await until(() => targetPropA.innerText.includes('已入选题库'), 'propA adopted');
    if (document.querySelector('.weekly-brief-toggle-head').getAttribute('aria-expanded') !== 'true') {
      issues.push('brief should stay expanded while 1 pending proposal still remains');
    }

    // 3. 将最后一条未处理提案 B 标记「暂不考虑」 -> 所有提案处理完毕，简报必须自动收起成一行窄条！
    const remainingPendingCards = [...document.querySelectorAll('.weekly-brief-proposal-card')].filter(el => !el.classList.contains('is-adopted'));
    for (const card of remainingPendingCards) {
      const dismissBtn = [...card.querySelectorAll('button')].find(b => b.innerText.includes('暂不考虑'));
      if (dismissBtn) {
        dismissBtn.click();
        await sleep(120);
      }
    }
    await until(() => document.querySelector('.weekly-brief-card.is-collapsed') && !document.querySelector('.weekly-brief-body'), 'brief auto-collapsed after all proposals handled');
    const collapsedPillText = document.querySelector('.weekly-brief-pill')?.innerText || '';
    if (!collapsedPillText.includes('全部已处理')) {
      issues.push('expected 全部已处理 pill on auto-collapsed bar, got: ' + collapsedPillText);
    }

    // 4. 验证自动收起后用户仍可随时手动点击标题栏展开与再次收起
    document.querySelector('.weekly-brief-toggle-head').click();
    await until(() => document.querySelector('.weekly-brief-body'), 'manual expand after auto-collapse');
    document.querySelector('.weekly-brief-toggle-head').click();
    await until(() => !document.querySelector('.weekly-brief-body'), 'manual collapse again');

    // 5. 验证正式选题卡片上并排展示全部 3 条关联参考（带缩略封面、平台与标题），点小封面直接触发站内播放预览对照
    const topicRows = [...document.querySelectorAll('.topic-row')];
    const adoptedRow = topicRows.find(el => el.innerText.includes('三参考并排对照点播正式选题测试'));
    if (!adoptedRow) throw new Error('missing adopted formal topic row');
    const miniCardsOnRow = [...adoptedRow.querySelectorAll('.topic-linked-ref-card')];
    if (miniCardsOnRow.length !== 3) {
      issues.push('expected all 3 linked references rendered on formal topic card, got ' + miniCardsOnRow.length);
    }
    if (miniCardsOnRow.length >= 2) {
      const r0 = miniCardsOnRow[0].getBoundingClientRect();
      const r1 = miniCardsOnRow[1].getBoundingClientRect();
      if (Math.abs(r0.top - r1.top) > 6) {
        issues.push('expected linked reference mini cards side-by-side on desktop row, tops: ' + r0.top + ' vs ' + r1.top);
      }
    }

    // 点击第 2 条参考的小封面 -> 直接打开站内播放窗并展示同选题关联参考对照切换条
    miniCardsOnRow[1].querySelector('.topic-linked-ref-thumb').click();
    await until(() => document.querySelector('.topic-player-dialog'), 'player opened from card mini thumb');
    if (!document.querySelector('.topic-player-dialog').innerText.includes('Instagram 多参考第二条光线实测')) {
      issues.push('player did not open clicked 2nd reference');
    }
    const compareBtns = [...document.querySelectorAll('.topic-player-compare-btn')];
    if (compareBtns.length !== 3) {
      issues.push('expected 3 sibling switcher buttons in player sidebar, got ' + compareBtns.length);
    } else {
      compareBtns[0].click();
      await until(() => document.querySelector('.topic-player-dialog').innerText.includes('YouTube 多参考第一条视频实测'), 'switched to 1st reference inside player');
    }
    document.querySelector('.topic-player-side-close').click();
    await until(() => !document.querySelector('.topic-player-dialog'), 'player closed');

    // 6. 打开该正式选题详情弹窗 -> 验证详情内同样并排展示全部 3 条参考，点小封面在详情之上直接打开播放窗（z-index 更高且关闭播放窗后详情仍保留），点文字可看参考详情并一键返回正式选题
    adoptedRow.click();
    await until(() => document.querySelector('.topic-detail'), 'formal topic detail opened');
    const miniCardsInDetail = [...document.querySelectorAll('.topic-detail .topic-linked-ref-card')];
    if (miniCardsInDetail.length !== 3) {
      issues.push('expected 3 linked references in formal topic detail modal, got ' + miniCardsInDetail.length);
    }
    miniCardsInDetail[0].querySelector('.topic-linked-ref-thumb').click();
    await until(() => document.querySelector('.topic-player-dialog'), 'player opened on top of detail modal');
    const detailZ = Number(getComputedStyle(document.querySelector('.topic-detail')).zIndex) || 0;
    const playerZ = Number(getComputedStyle(document.querySelector('.topic-player-dialog')).zIndex) || 0;
    if (playerZ <= detailZ) {
      issues.push('player z-index (' + playerZ + ') must be higher than detail modal z-index (' + detailZ + ')');
    }
    document.querySelector('.topic-player-side-close').click();
    await until(() => !document.querySelector('.topic-player-dialog') && document.querySelector('.topic-detail'), 'detail modal preserved underneath after closing player');

    // 点第 3 条参考的文字区 -> 切到该参考拆解详情，再点「← 返回正式选题」回到原正式选题详情
    document.querySelectorAll('.topic-detail .topic-linked-ref-card')[2].querySelector('.topic-linked-ref-body').click();
    await until(() => document.querySelector('.topic-detail')?.innerText.includes('X 多参考第三条音效对比'), 'switched to 3rd reference breakdown detail');
    const backBtn = [...document.querySelectorAll('.topic-detail button')].find(b => b.innerText.includes('返回正式选题'));
    if (!backBtn) {
      issues.push('missing 返回正式选题 button when viewing reference detail from formal topic');
    } else {
      backBtn.click();
      await until(() => document.querySelector('.topic-detail')?.innerText.includes('三参考并排对照点播正式选题测试'), 'returned to formal topic detail');
    }

    window.navigationIssues = issues;
  `
  await writeFile(scriptFile, browserScript, 'utf8')
  const { stdout } = await runAsync(runner, [`${uiBase}/#topics`, scriptFile, '1360', '900'])
  assert.deepEqual(JSON.parse(stdout.trim()), [])
})
