import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { build } from 'vite'

const run = promisify(execFile)

const tempDir = await mkdtemp(join(tmpdir(), 'workbench-topic-meetings-'))
const dataDir = join(tempDir, 'data')
process.env.WORKBENCH_DATA = dataDir
process.env.VF_DISABLE_ASYNC_ENRICH = '1'
process.env.VF_DISABLE_LOCAL_LARK_CLI = '1'
process.env.WORKBENCH_DISABLE_BUILTIN_SKILLS = '1'
process.env.WORKBENCH_SKIP_AI_CLI = '1'
process.env.WORKBENCH_TEAM_ACCOUNTS = JSON.stringify([
  ['huangbai@vf-meet.test', '黄白', 'admin-pass-2026', 'admin'],
  ['xiaoli@vf-meet.test', '小李', 'member-pass-2026', 'member'],
])

const { api } = await import('../server.mjs')
const dbMod = await import('../db.mjs')
const {
  alignTranscriptToSegments,
  parseFeishuMinuteInput,
  parseFeishuTranscriptText,
  setTopicMeetingTestHooks,
} = await import('../topic-meetings.mjs')

const server = createServer(api)
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`

async function httpJson(path, { method = 'GET', body, cookie = '' } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const setCookie = res.headers.get('set-cookie')
  const parsedCookie = setCookie ? setCookie.split(';')[0] : ''
  return {
    status: res.status,
    cookie: parsedCookie,
    json: await res.json().catch(() => null),
  }
}

test.after(async () => {
  setTopicMeetingTestHooks()
  delete process.env.VF_DISABLE_LOCAL_LARK_CLI
  delete process.env.WORKBENCH_TEAM_ACCOUNTS
  server.closeAllConnections?.()
  await new Promise(resolve => server.close(resolve))
  dbMod.closeDatabase(dataDir)
  await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})
})

test('飞书妙记链接与官方逐字稿解析：拦截非法外站域名，精准提取北京时间、时长、关键词与多说话人毫秒时间戳', () => {
  const parsedUrl = parseFeishuMinuteInput('https://hcnbsg6ttb3t.feishu.cn/minutes/obcnfa9qi6gl8dte8b3vvtnw?from_source=finish_recording')
  assert.equal(parsedUrl.minuteToken, 'obcnfa9qi6gl8dte8b3vvtnw')
  assert.equal(parsedUrl.minuteUrl, 'https://hcnbsg6ttb3t.feishu.cn/minutes/obcnfa9qi6gl8dte8b3vvtnw')

  assert.throws(
    () => parseFeishuMinuteInput('https://evil.example.com/minutes/obcnfa9qi6gl8dte8b3vvtnw'),
    /飞书官方域名/,
  )
  assert.throws(
    () => parseFeishuMinuteInput('http://hcnbsg6ttb3t.feishu.cn/minutes/obcnfa9qi6gl8dte8b3vvtnw'),
    /飞书官方域名/,
  )

  const sampleTx = [
    '2026-12-28 14:00:00 CST|25min 10s',
    '',
    'Keywords:',
    '视频模型、人物一致性、音效',
    '',
    '黄白 00:01:15.240 ',
    '先看第一条对比实测，开头直接放翻车案例。',
    '',
    '小李 00:03:40.500 ',
    '这条确定定题，下周四发布。',
  ].join('\n')

  const tx = parseFeishuTranscriptText(sampleTx)
  assert.equal(tx.recordingStartedAt, new Date('2026-12-28T14:00:00+08:00').toISOString())
  assert.equal(tx.recordingDurationSec, 25 * 60 + 10)
  assert.deepEqual(tx.keywords, ['视频模型', '人物一致性', '音效'])
  assert.equal(tx.utterances.length, 2)
  assert.equal(tx.utterances[0].speaker, '黄白')
  assert.equal(tx.utterances[0].offsetSec, 75)
  assert.equal(tx.utterances[1].speaker, '小李')
  assert.equal(tx.utterances[1].offsetSec, 220)
})

test('多人轮流投屏接力 + 10秒防误点去噪 + 飞书妙记真实北京时间对齐与结论一键写回全链路', async () => {
  // 1. 未登录拦截
  const unauth = await httpJson('/api/workbench?topicMeetings=1')
  assert.equal(unauth.status, 401)

  // 2. 两台电脑两个成员分别登录
  const signA = await httpJson('/api/workbench', {
    method: 'POST',
    body: { action: 'account.signIn', input: { email: 'huangbai@vf-meet.test', password: 'admin-pass-2026' } },
  })
  assert.equal(signA.status, 200)
  const cookieA = signA.cookie
  const userA = signA.json.user

  const signB = await httpJson('/api/workbench', {
    method: 'POST',
    body: { action: 'account.signIn', input: { email: 'xiaoli@vf-meet.test', password: 'member-pass-2026' } },
  })
  assert.equal(signB.status, 200)
  const cookieB = signB.cookie
  const userB = signB.json.user

  // 3. 准备 3 条选题卡片
  const addTopic1 = await httpJson('/api/workbench', {
    method: 'POST',
    cookie: cookieA,
    body: {
      action: 'topics.add',
      input: {
        category: '选题',
        title: '误点的第一条临时卡片',
        description: '仅用于测试 10 秒内快速划过自动过滤不留脏碎片',
      },
    },
  })
  assert.equal(addTopic1.status, 200)
  const topicMisclickId = addTopic1.json.collectedId

  const addTopic2 = await httpJson('/api/workbench', {
    method: 'POST',
    cookie: cookieA,
    body: {
      action: 'topics.add',
      input: {
        category: '选题',
        title: '实测新版视频模型商单工作流对比',
        description: '拿真实商单分镜测试人物一致性与原生音效生成',
      },
    },
  })
  assert.equal(addTopic2.status, 200)
  const topicMainId = addTopic2.json.collectedId

  const addTopic3 = await httpJson('/api/workbench', {
    method: 'POST',
    cookie: cookieB,
    body: {
      action: 'topics.add',
      input: {
        category: '参考',
        url: 'https://www.bilibili.com/video/BV1xx411c7mD',
        title: '海外微缩三维城市镜头拆解',
        recommendation: '镜头推进很有代入感，可以借鉴到年度盘点开头做转场',
      },
    },
  })
  assert.equal(addTopic3.status, 200)
  const topicRefId = addTopic3.json.collectedId

  // 4. 14:02:00 黄白在选题中台右上角开启选题会（飞书会议已在 14:00:00 提前两分钟开录）
  const tStart = Date.parse('2026-12-28T14:02:00+08:00')
  const startRes = await httpJson('/api/workbench', {
    method: 'POST',
    cookie: cookieA,
    body: {
      action: 'topicMeetings.start',
      input: { title: '12月28日 周度选题会', _now: tStart },
    },
  })
  assert.equal(startRes.status, 200)
  const meetingId = startRes.json.meeting.id
  assert.equal(startRes.json.meeting.presenterId, userA.id)

  // 版本号轻量轮询验证
  const pollUnchanged = await httpJson(`/api/workbench?topicMeetings=1&sinceRevision=${startRes.json.revision}`, {
    cookie: cookieB,
  })
  assert.equal(pollUnchanged.status, 200)
  assert.equal(pollUnchanged.json.unchanged, true)

  // 5. 14:02:10 黄白误点 topicMisclickId，仅过 4 秒（14:02:14）就切到真正要讲的 topicMainId -> 误点记录被原地替换
  await httpJson('/api/workbench', {
    method: 'POST',
    cookie: cookieA,
    body: {
      action: 'topicMeetings.focusTopic',
      input: { meetingId, topicId: topicMisclickId, trigger: 'detail', _now: Date.parse('2026-12-28T14:02:10+08:00') },
    },
  })
  const focusMain = await httpJson('/api/workbench', {
    method: 'POST',
    cookie: cookieA,
    body: {
      action: 'topicMeetings.focusTopic',
      input: { meetingId, topicId: topicMainId, trigger: 'play', _now: Date.parse('2026-12-28T14:02:14+08:00') },
    },
  })
  assert.equal(focusMain.status, 200)
  assert.equal(focusMain.json.replacedShortSegment, true)
  assert.equal(focusMain.json.meeting.segments.length, 1)
  assert.equal(focusMain.json.meeting.segments[0].topicId, topicMainId)

  // 6. 14:04:00 台下的小李还没接管投屏，自己在电脑上先点开 topicRefId 准备 -> 绝不抢走电视时间轴！
  const audiencePeek = await httpJson('/api/workbench', {
    method: 'POST',
    cookie: cookieB,
    body: {
      action: 'topicMeetings.focusTopic',
      input: { meetingId, topicId: topicRefId, trigger: 'detail', _now: Date.parse('2026-12-28T14:04:00+08:00') },
    },
  })
  assert.equal(audiencePeek.status, 200)
  assert.equal(audiencePeek.json.ignored, true)
  assert.equal(audiencePeek.json.reason, 'not_presenter')
  assert.equal(audiencePeek.json.meeting.currentTopicId, topicMainId)
  assert.equal(audiencePeek.json.meeting.segments.length, 1)

  // 7. 14:08:00 换小李用苹果隔空投屏上电视，小李点「切我投屏」并点开 topicRefId
  const claimB = await httpJson('/api/workbench', {
    method: 'POST',
    cookie: cookieB,
    body: {
      action: 'topicMeetings.claimPresenter',
      input: { meetingId, _now: Date.parse('2026-12-28T14:08:00+08:00') },
    },
  })
  assert.equal(claimB.status, 200)
  assert.equal(claimB.json.meeting.presenterId, userB.id)
  assert.equal(claimB.json.meeting.presenterName, '小李')

  const focusRef = await httpJson('/api/workbench', {
    method: 'POST',
    cookie: cookieB,
    body: {
      action: 'topicMeetings.focusTopic',
      input: { meetingId, topicId: topicRefId, trigger: 'play', _now: Date.parse('2026-12-28T14:08:05+08:00') },
    },
  })
  assert.equal(focusRef.status, 200)
  assert.equal(focusRef.json.meeting.segments.length, 2)
  assert.equal(focusRef.json.meeting.segments[0].endedAt, new Date('2026-12-28T14:08:05+08:00').toISOString())
  assert.equal(focusRef.json.meeting.segments[1].presenterName, '小李')

  // 8. 14:13:00 小李又回头点开第一条 topicMainId 补充聊了 2 分钟，14:15:00 结束会议
  await httpJson('/api/workbench', {
    method: 'POST',
    cookie: cookieB,
    body: {
      action: 'topicMeetings.focusTopic',
      input: { meetingId, topicId: topicMainId, trigger: 'detail', _now: Date.parse('2026-12-28T14:13:00+08:00') },
    },
  })
  const endRes = await httpJson('/api/workbench', {
    method: 'POST',
    cookie: cookieA,
    body: {
      action: 'topicMeetings.end',
      input: { meetingId, _now: Date.parse('2026-12-28T14:15:00+08:00') },
    },
  })
  assert.equal(endRes.status, 200)
  assert.equal(endRes.json.meeting.status, 'ended')
  assert.equal(endRes.json.meeting.segments.length, 3)

  // 9. 模拟联通飞书妙记（飞书录制于 14:00:00 开录，早于工作台 2 分钟）进行后台分析
  // 同时故意在模拟提炼里塞入禁用生硬词“接得住”“不会串”，核验自动清洗为自然口语
  const mockFeishuTranscript = [
    '2026-12-28 14:00:00 CST|16min 00s',
    '',
    'Keywords:',
    '视频模型、微缩城市、商单实测',
    '',
    '黄白 00:03:00.000 ',
    '这条视频模型对比直接拿真实工作流拍，开头就放对比画面，确定定题下周发。',
    '',
    '小李 00:09:20.000 ',
    '这条微缩三维城市画面很炫，但是制作周期偏长，先留作候选观察一下。',
    '',
    '黄白 00:13:30.000 ',
    '刚才定题那条视频模型实测记得加上原生音效测试段落。',
  ].join('\n')

  setTopicMeetingTestHooks({
    feishuFetcher: async ({ minuteToken, minuteUrl }) => {
      const parsed = parseFeishuTranscriptText(mockFeishuTranscript)
      return {
        minuteToken,
        minuteUrl,
        title: '12月28日飞书选题会录制',
        recordingStartedAt: parsed.recordingStartedAt,
        recordingDurationSec: parsed.recordingDurationSec,
        mediaUrl: 'https://internal-media.feishu.cn/mock-recording.mp4',
        mediaUrlFetchedAt: new Date().toISOString(),
        keywords: parsed.keywords,
        chapters: [{ title: '视频模型与微缩城市选题讨论', summary: '讨论两条核心内容' }],
        summary: '确定视频模型实测定题，微缩城市留作候选',
        utterances: parsed.utterances,
        fetchedVia: 'feishu_openapi',
      }
    },
    analyzer: async ({ aligned }) => {
      assert.equal(aligned.alignmentMode, 'wall_clock')
      assert.equal(aligned.aggregated.length, 2)
      const mainAgg = aligned.aggregated.find(a => a.topicId === topicMainId)
      const refAgg = aligned.aggregated.find(a => a.topicId === topicRefId)
      // topicMainId 前后聊过两次（14:02:14-14:08:05 与 14:13:00-14:15:00），对应飞书 14:00:00 开录的偏移秒数应分别为 134~485 与 780~900
      assert.equal(mainAgg.ranges.length, 2)
      assert.equal(mainAgg.ranges[0].offsetStartSec, 134)
      assert.equal(mainAgg.ranges[0].offsetEndSec, 485)
      assert.equal(mainAgg.ranges[1].offsetStartSec, 780)
      assert.equal(mainAgg.ranges[1].offsetEndSec, 900)
      assert.equal(mainAgg.matchedUtterances.length, 2)
      assert.deepEqual(mainAgg.presenters, ['黄白', '小李'])
      assert.equal(refAgg.matchedUtterances.length, 1)

      return {
        provider: '测试模型',
        overviewSummary: '已定题 1 条，候选 1 条。',
        reviews: aligned.aggregated.map(item => ({
          topicId: item.topicId,
          topicTitle: item.topicTitle,
          topicCategory: item.topicCategory,
          topicPlatform: item.topicPlatform,
          topicUrl: item.topicUrl,
          presenters: item.presenters,
          totalDurationSec: item.totalDurationSec,
          offsetStartSec: item.offsetStartSec,
          offsetEndSec: item.offsetEndSec,
          ranges: item.ranges,
          matchedUtterances: item.matchedUtterances,
          suggestedDecision: item.topicId === topicMainId ? '已定题' : '候选',
          suggestedNote: item.topicId === topicMainId
            ? '开头直接放对比画面并补上原生音效段落，人物一直保持一致、完全搞得定。'
            : '视觉效果好但制作耗时较长，先留作候选。',
          appliedDecision: '',
          appliedAt: null,
        })),
      }
    },
  })

  const analyzeRes = await httpJson('/api/workbench', {
    method: 'POST',
    cookie: cookieA,
    body: {
      action: 'topicMeetings.analyze',
      input: {
        meetingId,
        minuteUrl: 'https://hcnbsg6ttb3t.feishu.cn/minutes/obcnfa9qi6gl8dte8b3vvtnw',
        sync: true,
      },
    },
  })
  assert.equal(analyzeRes.status, 200)
  assert.equal(analyzeRes.json.meeting.status, 'analyzed')
  assert.equal(analyzeRes.json.meeting.feishu.hasMedia, true)
  assert.equal(analyzeRes.json.meeting.feishu.alignmentMode, 'wall_clock')
  assert.equal(analyzeRes.json.meeting.topicReviews.length, 2)

  // 10. 一键写回选题卡片并核验选题库数据已原子更新
  const applyRes = await httpJson('/api/workbench', {
    method: 'POST',
    cookie: cookieA,
    body: {
      action: 'topicMeetings.applyDecisions',
      input: {
        meetingId,
        items: [
          {
            topicId: topicMainId,
            meetingDecision: '已定题',
            meetingNote: '开头直接放真实工作流对比并加原生音效测试，确定下周发。',
          },
          {
            topicId: topicRefId,
            meetingDecision: '候选',
            meetingNote: '微缩三维城市视觉好但周期偏长，先留作候选。',
          },
        ],
      },
    },
  })
  assert.equal(applyRes.status, 200)
  assert.equal(applyRes.json.updatedCount, 2)

  const topicsAfter = await httpJson('/api/workbench?topics=1', { cookie: cookieA })
  assert.equal(topicsAfter.status, 200)
  const updatedMain = topicsAfter.json.items.find(i => i.id === topicMainId)
  const updatedRef = topicsAfter.json.items.find(i => i.id === topicRefId)
  assert.equal(updatedMain.meetingDecision, '已定题')
  assert.match(updatedMain.meetingNote, /原生音效/)
  assert.equal(updatedRef.meetingDecision, '候选')
  assert.match(updatedRef.meetingNote, /留作候选/)

  // 11. 验证无飞书链接时，直接粘贴会议逐字稿 + 离线规则归档（无云端模型）+ 草稿微调 + 删除会议记录完整闭环
  setTopicMeetingTestHooks()
  process.env.VF_DISABLE_MEETING_AI = '1'
  try {
    const start2 = await httpJson('/api/workbench', {
      method: 'POST',
      cookie: cookieA,
      body: {
        action: 'topicMeetings.start',
        input: { title: '离线逐字稿测试会', _now: Date.parse('2026-12-29T10:00:00+08:00') },
      },
    })
    assert.equal(start2.status, 200)
    const m2Id = start2.json.meeting.id

    const f1 = await httpJson('/api/workbench', {
      method: 'POST',
      cookie: cookieA,
      body: {
        action: 'topicMeetings.focusTopic',
        input: { meetingId: m2Id, topicId: topicRefId, trigger: 'manual', _now: Date.parse('2026-12-29T10:01:00+08:00') },
      },
    })
    assert.equal(f1.status, 200)

    const pauseRes = await httpJson('/api/workbench', {
      method: 'POST',
      cookie: cookieA,
      body: {
        action: 'topicMeetings.pauseTopic',
        input: { meetingId: m2Id, _now: Date.parse('2026-12-29T10:05:00+08:00') },
      },
    })
    assert.equal(pauseRes.status, 200)
    assert.equal(pauseRes.json.meeting.currentTopicId, '')

    const manualAn = await httpJson('/api/workbench', {
      method: 'POST',
      cookie: cookieA,
      body: {
        action: 'topicMeetings.analyze',
        input: {
          meetingId: m2Id,
          manualTranscript: '2026-12-29 10:00:00 CST|06min 00s\n黄白 00:02:10\n这条先暂缓，下个月有档期再看，整体画面不会串。',
          sync: true,
          _now: Date.parse('2026-12-29T10:06:00+08:00'),
        },
      },
    })
    assert.equal(manualAn.status, 200)
    assert.equal(manualAn.json.meeting.status, 'analyzed')
    assert.equal(manualAn.json.meeting.topicReviews[0].suggestedDecision, '暂缓')
    // 验证禁用词“不会串”已被清洗为“一直保持一致”
    assert.doesNotMatch(manualAn.json.meeting.topicReviews[0].suggestedNote, /不会串/)
    assert.match(manualAn.json.meeting.topicReviews[0].suggestedNote, /一直保持一致/)

    const draftRes = await httpJson('/api/workbench', {
      method: 'POST',
      cookie: cookieA,
      body: {
        action: 'topicMeetings.saveDraft',
        input: {
          meetingId: m2Id,
          items: [{ topicId: topicRefId, suggestedDecision: '放弃', suggestedNote: '确认放弃该方向' }],
        },
      },
    })
    assert.equal(draftRes.status, 200)
    assert.equal(draftRes.json.meeting.topicReviews[0].suggestedDecision, '放弃')

    const delRes = await httpJson('/api/workbench', {
      method: 'POST',
      cookie: cookieA,
      body: { action: 'topicMeetings.delete', input: { meetingId: m2Id } },
    })
    assert.equal(delRes.status, 200)
    assert.equal(delRes.json.items.some(m => m.id === m2Id), false)
  } finally {
    delete process.env.VF_DISABLE_MEETING_AI
  }
})

test('跨时段历史妙记复盘自动启用相对进度对齐，且无大模型环境也能按发言原文提炼结论草稿', () => {
  const mockMeeting = {
    id: 'mtg_rel_test',
    title: '跨天复盘测试',
    startedAt: '2027-01-01T15:00:00.000Z',
    endedAt: '2027-01-01T15:10:00.000Z',
    segments: [
      {
        id: 's1',
        topicId: 't1',
        topicTitle: '第一条测试选题',
        topicCategory: '选题',
        presenterName: '黄白',
        startedAt: '2027-01-01T15:00:00.000Z',
        endedAt: '2027-01-01T15:05:00.000Z',
      },
      {
        id: 's2',
        topicId: 't2',
        topicTitle: '第二条测试选题',
        topicCategory: '参考',
        presenterName: '小李',
        startedAt: '2027-01-01T15:05:00.000Z',
        endedAt: '2027-01-01T15:10:00.000Z',
      },
    ],
  }
  const historicalTx = parseFeishuTranscriptText([
    '2026-11-24 14:00:00 CST|10min 00s',
    '黄白 00:01:20.000',
    '第一条我们确定定题拍出来。',
    '小李 00:07:10.000',
    '第二条太老了直接放弃。',
  ].join('\n'))

  const aligned = alignTranscriptToSegments(mockMeeting, historicalTx, new Map())
  assert.equal(aligned.alignmentMode, 'relative_offset')
  assert.equal(aligned.aggregated.length, 2)
  assert.equal(aligned.aggregated[0].matchedUtterances.length, 1)
  assert.match(aligned.aggregated[0].matchedUtterances[0].text, /确定定题/)
  assert.equal(aligned.aggregated[1].matchedUtterances.length, 1)
  assert.match(aligned.aggregated[1].matchedUtterances[0].text, /直接放弃/)
})

test('WebKit 多宽度实机回归（BLK-01/02/03）：360px/390px 台下视角顶栏零挤压不挡Logo、进行中弹窗文字与按钮分排零重叠、Esc关窗焦点回到触发按钮', { skip: process.platform !== 'darwin' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vf-tm-webkit-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const user = { id: 'u-spec', name: '测试主讲甲', username: 'm1@qa.local', role: 'admin', isSuperAdmin: true }
  const liveMeeting = {
    id: 'mtg_live_ui_1',
    title: '手机窄屏测试会',
    status: 'live',
    startedAt: new Date(Date.now() - 45_000).toISOString(),
    endedAt: null,
    presenterId: 'u-other',
    presenterName: '测试投屏乙',
    currentTopicId: 't-sample-1',
    segments: [
      {
        id: 'seg_ui_1',
        topicId: 't-sample-1',
        topicTitle: '年度工作流工具横评对比',
        topicCategory: '选题',
        topicPlatform: '原创选题',
        presenterId: 'u-other',
        presenterName: '测试投屏乙',
        startedAt: new Date(Date.now() - 35_000).toISOString(),
        endedAt: null,
      },
    ],
    topicReviews: [],
  }

  const { output } = await build({ logLevel: 'error', publicDir: false, build: { write: false } })
  const files = new Map(output.map(f => [f.fileName, f]))

  const uiServer = createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://127.0.0.1')
    res.setHeader('Cache-Control', 'no-store')
    if (pathname !== '/api/workbench') {
      const file = files.get(pathname === '/' ? 'index.html' : pathname.slice(1))
      if (!file) { res.writeHead(404).end(); return }
      res.setHeader('Content-Type', pathname.endsWith('.js') ? 'application/javascript' : pathname.endsWith('.css') ? 'text/css' : 'text/html; charset=utf-8')
      res.end(file.code ?? file.source)
      return
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    if (searchParams.has('account')) return res.end(JSON.stringify({ user, policy: {} }))
    if (searchParams.has('topicMeetings')) {
      return res.end(JSON.stringify({ revision: 3, activeMeetingId: liveMeeting.id, items: [liveMeeting] }))
    }
    if (searchParams.has('topics')) {
      return res.end(JSON.stringify({
        revision: 1,
        items: [{
          id: 't-sample-1',
          category: '选题',
          title: '年度工作流工具横评对比',
          description: '拿三款常用工具走同一套真实项目素材对比。',
          createdAt: new Date().toISOString(),
          owner: user,
          favorites: [],
          comments: [],
          recommendations: [],
        }],
      }))
    }
    if (searchParams.size) return res.end('{"items":[]}')
    res.end(JSON.stringify({ currentAccount: user, members: [user], projects: [], stages: [], revision: 1 }))
  })
  await new Promise(resolve => uiServer.listen(0, '127.0.0.1', resolve))
  t.after(() => uiServer.close())

  const runner = join(dir, 'runner')
  const toolsSDK = '/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk'
  const sdk = process.env.SDKROOT || (existsSync(toolsSDK) ? toolsSDK : (await run('xcrun', ['--show-sdk-path'])).stdout.trim())
  await run('clang', ['-isysroot', sdk, '-fobjc-arc', '-framework', 'Cocoa', '-framework', 'WebKit', 'tests/browser/WebKit.m', '-o', runner])

  const scriptPath = join(dir, 'check-tm-ui.js')
  await writeFile(scriptPath, `
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const issues = []
    while (!document.querySelector('.topic-toolbar')) await sleep(25)
    for (let attempt = 0; attempt < 120 && !document.querySelector('.tm-banner-info'); attempt++) await sleep(25)
    await sleep(60)

    const w = window.innerWidth
    if (document.documentElement.scrollWidth > w + 1) {
      issues.push('page horizontal overflow at ' + w)
    }

    // 1. 检查顶栏标题与左侧品牌 Logo 不被挤压或覆盖（BLK-MEETING-02）
    const h1 = document.querySelector('.breadcrumbs h1')
    const h1Rect = h1?.getBoundingClientRect()
    if (!h1Rect || h1Rect.width < 48) {
      issues.push('topbar h1 squeezed too narrow at ' + w + ': width=' + (h1Rect?.width ?? 0))
    }
    const brand = document.querySelector('.mobile-app-brand')
    const actions = document.querySelector('.topbar-actions')
    if (brand && getComputedStyle(brand).display !== 'none' && actions) {
      const brandR = brand.getBoundingClientRect()
      const actionsR = actions.getBoundingClientRect()
      if (actionsR.left < brandR.right + 4) {
        issues.push('topbar actions overlap mobile brand icon at ' + w + ': brandRight=' + brandR.right + ' actionsLeft=' + actionsR.left)
      }
    }

    if (document.querySelector('.topbar .tm-live-banner, .topbar [aria-label="会议记录"]')) issues.push('meeting control in topbar')
    const trigger = document.querySelector('.tm-live-banner .tm-banner-info')
    if (!trigger || trigger.getBoundingClientRect().width < 28) {
      issues.push('missing live meeting banner at ' + w)
    } else {
      // 2. 打开进行中会议弹窗，检查文字宽度与按钮不压字（BLK-MEETING-01）
      trigger.focus()
      trigger.click()
      await sleep(80)

      const dialog = document.querySelector('.topic-meeting-dialog')
      if (!dialog) {
        issues.push('failed to open topic-meeting-dialog at ' + w)
      } else {
        const who = dialog.querySelector('.tm-live-who')
        const controls = dialog.querySelector('.tm-live-controls')
        const whoR = who?.getBoundingClientRect()
        const ctrlR = controls?.getBoundingClientRect()
        if (!whoR || whoR.width < 180) {
          issues.push('tm-live-who squeezed too narrow at ' + w + ': width=' + (whoR?.width ?? 0))
        }
        if (whoR && ctrlR) {
          const horizOverlap = Math.min(whoR.right, ctrlR.right) - Math.max(whoR.left, ctrlR.left)
          const vertOverlap = Math.min(whoR.bottom, ctrlR.bottom) - Math.max(whoR.top, ctrlR.top)
          if (horizOverlap > 1 && vertOverlap > 1) {
            issues.push('tm-live-controls overlaps tm-live-who text at ' + w)
          }
        }

        // 3. 按 Escape（或点击关闭按钮）关闭弹窗后，焦点必须回到原触发按钮而非 BODY（BLK-MEETING-03）
        dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }))
        await sleep(80)
        if (document.querySelector('.topic-meeting-dialog')) {
          dialog.querySelector('.dialog-close')?.click()
          await sleep(80)
        }
        for (let attempt = 0; attempt < 40 && document.activeElement !== trigger; attempt++) await sleep(25)
        const activeTag = document.activeElement?.tagName
        if (document.activeElement !== trigger) {
          issues.push('focus did not return to trigger at ' + w + ': activeTag=' + activeTag + ' class=' + (document.activeElement?.className || ''))
        }
      }
    }

    document.querySelector('.navitem[href="#meetings"]')?.click()
    await sleep(100)
    if (location.hash !== '#meetings' || !document.querySelector('.tm-records-page .tm-live-panel')) {
      issues.push('missing standalone live meeting page at ' + w)
    }
    if (document.documentElement.scrollWidth > w + 1) issues.push('meeting page overflow at ' + w)
    document.querySelector('.tm-records-page a[href="#topics"]')?.click()
    await sleep(100)
    if (location.hash !== '#topics') issues.push('cannot return to topic list at ' + w)
    window.navigationIssues = issues
  `)

  const port = uiServer.address().port
  for (const width of [1440, 390, 360]) {
    const { stdout } = await run(runner, [`http://127.0.0.1:${port}/#topics`, scriptPath, String(width)])
    assert.deepEqual(JSON.parse(stdout), [], `width ${width}: ${stdout}`)
  }
})
