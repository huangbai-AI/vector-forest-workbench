// Run on macOS from the repo root with node --test tests/browser/topics-card-ux-cleanup.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { build } from 'vite'
import {
  TOPIC_TYPE_TAGS,
  displayCardTypeTags,
  humanTopicRecommenders,
  isAiProposedTopic,
  matchesTopicMember,
  meaningfulWeeklyKeywords,
  normalizeTopicMemberName,
  normalizeTopicTypeTag,
  normalizeTopicTypeTags,
  orderedMemberNames,
  topicMemberNames,
  topicPrimaryMember,
} from '../../src/topic-week.js'
import { topicTypeTags } from '../../src/model.js'

const run = promisify(execFile)

test('AI 统一按成员归一化、多成员归属提取、类型去“（非教程）”与刷流伪关键词过滤单元测试', () => {
  assert.ok(TOPIC_TYPE_TAGS.includes('AI内容'))
  assert.ok(!TOPIC_TYPE_TAGS.includes('AI内容（非教程）'))
  assert.deepEqual(topicTypeTags, TOPIC_TYPE_TAGS)

  assert.equal(normalizeTopicTypeTag('AI内容（非教程）'), 'AI内容')
  assert.equal(normalizeTopicTypeTag('AI内容(非教程)'), 'AI内容')
  assert.deepEqual(
    normalizeTopicTypeTags(['AI内容（非教程）', 'AI内容(非教程)', 'AI内容', '设计教程']),
    ['AI内容', '设计教程'],
  )

  assert.deepEqual(displayCardTypeTags(['其他灵感', 'AI内容（非教程）']), ['AI内容'])
  assert.deepEqual(displayCardTypeTags(['其他灵感', 'AI内容（非教程）'], '其他灵感'), ['其他灵感', 'AI内容'])
  assert.deepEqual(displayCardTypeTags(['其他灵感']), ['其他灵感'])

  // 各类历史抓取占位名统一归并为成员 "AI"，而 "未知"/"未知成员" 不误判为 AI
  assert.equal(normalizeTopicMemberName('AI'), 'AI')
  assert.equal(normalizeTopicMemberName('海外高赞'), 'AI')
  assert.equal(normalizeTopicMemberName('每周高赞'), 'AI')
  assert.equal(normalizeTopicMemberName('系统'), 'AI')
  assert.equal(normalizeTopicMemberName('任意', { id: 'weekly-hot' }), 'AI')
  assert.equal(normalizeTopicMemberName('任意', { sourceType: 'weekly-hot' }), 'AI')
  assert.equal(normalizeTopicMemberName('黄白', { sourceType: 'browser-favorite' }), '黄白')
  assert.equal(normalizeTopicMemberName('未知成员'), '')
  assert.equal(isAiProposedTopic({ owner: { name: '未知成员' } }), false)

  const aiOnlyItem = {
    owner: { id: 'weekly-hot', name: 'AI' },
    topicSource: 'weekly_hot',
    contributors: ['AI', '海外高赞'],
    recommendations: [{ author: '海外高赞', text: '每周高赞自动收录', sourceType: 'weekly-hot' }],
  }
  assert.deepEqual(topicMemberNames(aiOnlyItem), ['AI'])
  assert.equal(topicPrimaryMember(aiOnlyItem), 'AI')
  assert.deepEqual(humanTopicRecommenders(aiOnlyItem), [])
  assert.equal(matchesTopicMember(aiOnlyItem, 'AI'), true)
  assert.equal(matchesTopicMember(aiOnlyItem, '黄白'), false)

  const coRecommendedItem = {
    owner: { id: 'weekly-hot', name: '海外高赞' },
    contributors: ['海外高赞', '黄白', '奕伶', '黄白'],
    recommendations: [{ author: '正源', text: '开头分屏很抓人', sourceType: 'manual' }],
  }
  assert.deepEqual(topicMemberNames(coRecommendedItem), ['AI', '黄白', '奕伶', '正源'])
  assert.equal(matchesTopicMember(coRecommendedItem, 'AI'), true)
  assert.equal(matchesTopicMember(coRecommendedItem, '黄白'), true)
  assert.equal(matchesTopicMember(coRecommendedItem, '正源'), true)
  assert.deepEqual(orderedMemberNames([{ id: 'u1', name: '黄白' }], [coRecommendedItem]), ['黄白', '奕伶', '正源', 'AI'])

  // 同名不同 accountId 成员即使存在字符串 contributors，也不得穿透到另一个同名账号
  const dupMembers = [{ id: 'u1', name: '张三' }, { id: 'u2', name: '张三' }]
  const u1BoundCard = {
    owner: { id: 'u1', name: '张三' },
    contributors: ['张三'],
    recommendations: [{ accountId: 'u1', author: '张三', text: '我提报的选题' }],
  }
  assert.equal(matchesTopicMember(u1BoundCard, 'u1', dupMembers), true)
  assert.equal(matchesTopicMember(u1BoundCard, 'u2', dupMembers), false)

  assert.deepEqual(
    meaningfulWeeklyKeywords({ weeklyHotKeywords: ['Reels刷流', 'ForYou刷流', 'Seedance实测'] }),
    ['Seedance实测'],
  )
})

test('服务端与 SQLite 索引自动归一化“AI内容”标签与“AI”成员检索', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'vf-topics-ux-db-'))
  const prevData = process.env.WORKBENCH_DATA
  process.env.WORKBENCH_DATA = dataDir
  t.after(async () => {
    if (prevData === undefined) delete process.env.WORKBENCH_DATA
    else process.env.WORKBENCH_DATA = prevData
    const { closeDatabase } = await import('../../db.mjs')
    closeDatabase(dataDir)
    await rm(dataDir, { recursive: true, force: true })
  })

  await writeFile(
    join(dataDir, 'topics.json'),
    JSON.stringify({
      revision: 1,
      items: [
        {
          id: 'legacy-ai-content-1',
          category: '参考',
          url: 'https://www.instagram.com/reel/LegacyAi1/',
          title: '主播玩恐怖游戏被吓到变形，这反应太真实了',
          owner: { id: 'weekly-hot', name: '海外高赞' },
          contributors: ['海外高赞', '系统', '未知成员'],
          sourceAuthor: 'ttakkunn_',
          likes: 1420000,
          typeTags: ['AI内容（非教程）'],
          createdAt: '2026-12-26T10:00:00.000Z',
          collectedOn: '2026-12-26',
          recommendations: [{ id: 'r1', author: '海外高赞', text: '海外低频刷流收录', sourceType: 'weekly-hot' }],
        },
        {
          id: 'human-with-ai-rec-and-sys-text',
          category: '参考',
          url: 'https://www.xiaohongshu.com/explore/66aa00112233445566778899',
          title: '人工提报正文含系统冒号不误触AI且不篡改owner',
          owner: { id: 'u1', name: '黄白' },
          contributors: ['黄白'],
          createdAt: '2026-12-26T11:00:00.000Z',
          collectedOn: '2026-12-26',
          recommendations: [{ id: 'r2', accountId: 'u1', author: '黄白', text: '这套设计系统：非常顺滑' }],
        },
        {
          id: 'bare-weekly-hot-only',
          category: '参考',
          topicSource: 'weekly_hot',
          url: 'https://www.bilibili.com/video/BV1bareWeeklyHot',
          title: '仅带weekly_hot标记的历史残缺条目',
          createdAt: '2026-12-26T12:00:00.000Z',
          collectedOn: '2026-12-26',
          recommendations: [],
        },
      ],
    }),
    'utf8',
  )

  const { readTopics, getTopicsAgentIndex } = await import('../../topics.mjs')
  const loaded = await readTopics()
  const card = loaded.items.find(i => i.id === 'legacy-ai-content-1')
  assert.ok(card)
  assert.deepEqual(card.typeTags, ['AI内容'])

  const byAiMember = getTopicsAgentIndex(new URLSearchParams({ libraryKind: 'reference', member: 'AI' }))
  assert.equal(byAiMember.total, 2)
  const legacyIndexed = byAiMember.items.find(i => i.id === 'legacy-ai-content-1')
  assert.deepEqual(legacyIndexed.contributors, ['AI'])
  assert.deepEqual(legacyIndexed.reasons, ['AI：海外低频刷流收录'])
  assert.deepEqual(legacyIndexed.typeTags, ['AI内容'])
  assert.ok(byAiMember.items.some(i => i.id === 'bare-weekly-hot-only'))
  assert.ok(!byAiMember.items.some(i => i.id === 'human-with-ai-rec-and-sys-text'))

  const byLegacyAlias = getTopicsAgentIndex(new URLSearchParams({ libraryKind: 'reference', typeTag: 'AI内容（非教程）' }))
  assert.equal(byLegacyAlias.total, 1)
  assert.deepEqual(byLegacyAlias.items[0].typeTags, ['AI内容'])
})

test('WebKit 真机渲染校验：AI 与普通成员共用全局统一头像组件（2字只显圆头像、3字显圆头像+全名、多成员并排），且跨模块样式一致', { skip: process.platform !== 'darwin' }, async t => {
  const user = { id: 'u1', name: '黄白', username: 'hb@example.org' }
  const memberLong = { id: 'u2', name: '黄少帅', username: 'hss@example.org' }
  const memberTwo = { id: 'u3', name: '奕伶', username: 'yl@example.org' }
  const now = new Date().toISOString()
  const items = [
    {
      id: 'ai-card-1',
      url: 'https://www.instagram.com/reel/DhSvRwuSfKp/',
      createdAt: now,
      category: '参考',
      title: '主播玩恐怖游戏被吓到变形，这反应太真实了',
      longDescription: '视频展示了一位主播在直播游玩恐怖游戏时的真实反应，上下分屏极具张力。',
      owner: { id: 'weekly-hot', name: 'AI' },
      contributors: ['AI', '海外高赞'],
      topicSource: 'weekly_hot',
      isOverseasHot: true,
      captureMode: 'overseas_feed',
      sourceBookmarked: true,
      weeklyHotKeyword: 'Reels刷流',
      weeklyHotKeywords: ['Reels刷流'],
      sourcePlatform: 'instagram',
      sourceAuthor: 'ttakkunn_',
      likes: 1420000,
      typeTags: ['AI内容（非教程）', '其他灵感'],
      comments: [{ id: 'c1', accountId: 'u3', author: '奕伶', text: '反应镜头很适合做开头', createdAt: now }],
      recommendations: [{ id: 'r1', author: '海外高赞', text: '海外低频刷流收录', sourceType: 'weekly-hot', createdAt: now }],
    },
    {
      id: 'human-card-2',
      url: 'https://www.xiaohongshu.com/explore/66aa11223344556677889900',
      createdAt: now,
      category: '参考',
      title: '人工推荐的设计教程案例',
      owner: { id: 'u2', name: '黄少帅' },
      contributors: ['黄少帅'],
      sourcePlatform: 'xiaohongshu',
      sourceAuthor: 'designer',
      likes: 8600,
      typeTags: ['设计教程'],
      comments: [],
      recommendations: [{ id: 'r2', accountId: 'u2', author: '黄少帅', text: '排版节奏非常清晰', createdAt: now }],
    },
    {
      id: 'co-card-4',
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      createdAt: now,
      category: '参考',
      title: 'AI 抓取后成员共同推荐案例',
      owner: { id: 'weekly-hot', name: '海外高赞' },
      contributors: ['海外高赞', '奕伶'],
      sourcePlatform: 'youtube',
      sourceAuthor: 'creator_yt',
      likes: 56000,
      typeTags: ['AIGC教程'],
      comments: [],
      recommendations: [
        { id: 'r4a', author: '海外高赞', text: '海外每周高赞收录', sourceType: 'weekly-hot', createdAt: now },
        { id: 'r4b', accountId: 'u3', author: '奕伶', text: '开头对比镜头值得借鉴', createdAt: now },
      ],
    },
    {
      id: 'topic-card-3',
      url: 'https://www.tiktok.com/@minecraftice2025/video/7705242468542860000',
      createdAt: now,
      category: '选题',
      title: '百万赞《我的世界》港风王菲混音创意动画 MV（三维方块动态歌词与转场参考）',
      description: 'The weekend+我的世界 创意视频',
      owner: { id: 'u3', name: '奕伶' },
      sourcePlatform: 'tiktok',
      sourceAuthor: 'minecraftice2025',
      likes: 1000000,
      typeTags: ['AI内容（非教程）'],
      comments: [],
      recommendations: [],
    },
  ]

  const projects = [
    {
      id: 'p1',
      name: '跨模块全局成员头像一致性校验项目',
      month: now.slice(0, 7),
      status: '进行中',
      category: 'AIGC 类',
      categories: ['AIGC 类'],
      platforms: ['全平台'],
      ownerId: 'u3',
      ownerIds: ['u3', 'u2'],
    },
  ]

  function serve(req, res, files) {
    const { pathname, searchParams } = new URL(req.url, 'http://localhost')
    res.setHeader('Cache-Control', 'no-store')
    if (pathname !== '/api/workbench') {
      const file = files.get(pathname === '/' ? 'index.html' : pathname.slice(1))
      if (!file) { res.writeHead(404).end(); return }
      res.setHeader('Content-Type', pathname.endsWith('.js') ? 'application/javascript'
        : pathname.endsWith('.css') ? 'text/css' : 'text/html; charset=utf-8')
      return res.end(file.code ?? file.source)
    }
    res.setHeader('Content-Type', 'application/json')
    if (req.method === 'POST') return res.end('{}')
    if (searchParams.has('account')) return res.end(JSON.stringify({ user, policy: {} }))
    if (searchParams.has('topics')) return res.end(JSON.stringify({ items, revision: 1 }))
    if (searchParams.has('opsMonitor')) return res.end(JSON.stringify({ unresolvedErrorCount: 0, hasUnresolvedError: false, platforms: [], jobs: [], runs: [] }))
    if (searchParams.size) return res.end('{"items":[]}')
    res.end(JSON.stringify({ currentAccount: user, members: [user, memberLong, memberTwo], projects, stages: [], revision: 1 }))
  }

  const browserScript = `
const sleep = ms => new Promise(r => setTimeout(r, ms))
const issues = []
while (!document.querySelector('.topic-toolbar')) await sleep(25)
await sleep(50)

const refTab = Array.from(document.querySelectorAll('.topic-library-tabs [role=tab]')).find(b => b.textContent.includes('参考库'))
refTab?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
await sleep(60)

// 1. AI 卡片（2 字符 "AI"）按全局 2 字成员统一规则：只显示圆形头像 (AI)，绝不重复 "AI AI"，也不隐藏 AI
const aiCard = document.getElementById('topic-ai-card-1')
if (!aiCard) {
  issues.push('missing topic-ai-card-1')
} else {
  const ownerChip = aiCard.querySelector('.topic-owner-chip')
  if (!ownerChip) {
    issues.push('AI card must render .topic-owner-chip like every other member')
  } else {
    const owners = Array.from(ownerChip.querySelectorAll('.owner'))
    const avatarText = ownerChip.querySelector('.topic-avatar')?.textContent?.trim()
    const fullText = ownerChip.textContent?.trim()
    if (owners.length !== 1 || avatarText !== 'AI' || fullText !== 'AI') {
      issues.push('AI card should render single (AI) avatar without duplicate text, got owners=' + owners.length + ' avatar=' + avatarText + ' full=' + fullText)
    }
  }
  const metaText = aiCard.querySelector('.topic-row-meta')?.innerText || ''
  for (const banned of ['海外刷流', '已藏', '每周高赞', '关键词：', '非教程']) {
    if (metaText.includes(banned)) issues.push('AI card meta still contains ' + banned + ': ' + metaText)
  }
  const side = aiCard.querySelector('.topic-row-side')
  if (side?.querySelector('.topic-kind-badge')) issues.push('card still renders dead .topic-kind-badge')

  // 打开详情弹窗：拆解面板按成员统一显示“推荐人：AI”（不含“海外高赞”），推荐与评论列表 2 字成员（AI / 奕伶）均只显圆头像不重复文字
  aiCard.click()
  await sleep(60)
  const detailBadgesText = document.querySelector('.topic-detail .topic-breakdown-badges')?.innerText || ''
  if (!detailBadgesText.includes('推荐人：AI') || detailBadgesText.includes('海外高赞')) {
    issues.push('expected unified 推荐人：AI in breakdown badges, got: ' + detailBadgesText)
  }
  const recOwners = Array.from(document.querySelectorAll('.topic-detail .topic-recommendation .owner')).map(el => el.textContent.trim())
  if (JSON.stringify(recOwners) !== JSON.stringify(['AI', '奕伶'])) {
    issues.push('expected recommendation & comment 2-char member avatars ["AI","奕伶"] without duplicate text, got: ' + JSON.stringify(recOwners))
  }
  document.querySelector('.topic-detail .dialog-close')?.click()
  await sleep(40)
}

// 2. 3 字成员卡片（"黄少帅"）按全局 >2 字统一规则：圆头像显示后两字“少帅” + 右侧全名“黄少帅”
const humanCard = document.getElementById('topic-human-card-2')
const humanAvatar = humanCard?.querySelector('.topic-owner-chip .topic-avatar')?.textContent?.trim()
const humanOwnerText = humanCard?.querySelector('.topic-owner-chip .owner')?.textContent?.trim()
if (humanAvatar !== '少帅' || humanOwnerText !== '少帅黄少帅') {
  issues.push('3-char member should follow global avatar+name rule (少帅 + 黄少帅), got avatar=' + humanAvatar + ' text=' + humanOwnerText)
}

// 3. 多成员共推卡片（AI + 奕伶）并排展示两个统一圆头像
const coCard = document.getElementById('topic-co-card-4')
const coAvatars = Array.from(coCard?.querySelectorAll('.topic-owner-chip .topic-avatar') || []).map(el => el.textContent.trim())
if (JSON.stringify(coAvatars) !== JSON.stringify(['AI', '奕伶'])) {
  issues.push('expected co-recommended avatars ["AI","奕伶"], got: ' + JSON.stringify(coAvatars))
}

// 4. 选题库 2 字人工成员（"奕伶"）与参考库 "AI" 结构、尺寸、圆角、背景色 100% 一致，并与项目总览全局 .avatar 一致
const aiAvatarStyle = (() => {
  const s = getComputedStyle(aiCard.querySelector('.topic-avatar'))
  return { w: s.width, h: s.height, br: s.borderRadius, bg: s.backgroundColor, fs: s.fontSize }
})()

const topicTab = Array.from(document.querySelectorAll('.topic-library-tabs [role=tab]')).find(b => b.textContent.includes('选题库'))
topicTab?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
await sleep(60)
const topicCard = document.getElementById('topic-topic-card-3')
const ylChipText = topicCard?.querySelector('.topic-owner-chip')?.textContent?.trim()
if (ylChipText !== '奕伶') {
  issues.push('2-char topic member 奕伶 should render single avatar text 奕伶, got: ' + ylChipText)
}

// 切换到协作模块（#overview）对比全局 CollabAvatar 的 .avatar 计算样式与 DOM 规则
window.location.hash = '#overview'
while (!document.querySelector('.owner .avatar')) await sleep(25)
await sleep(40)
const globalOwners = Array.from(document.querySelectorAll('.owners-list .owner, .owner-row .owner')).map(el => el.textContent.trim())
if (!globalOwners.includes('奕伶') || !globalOwners.includes('少帅黄少帅')) {
  issues.push('global CollabAvatar expected 奕伶 and 少帅黄少帅, got: ' + JSON.stringify(globalOwners))
}
const globalAvatarStyle = (() => {
  const s = getComputedStyle(document.querySelector('.owner .avatar'))
  return { w: s.width, h: s.height, br: s.borderRadius, bg: s.backgroundColor, fs: s.fontSize }
})()
if (JSON.stringify(aiAvatarStyle) !== JSON.stringify(globalAvatarStyle)) {
  issues.push('topic AI avatar style differs from global .avatar: ' + JSON.stringify(aiAvatarStyle) + ' vs ' + JSON.stringify(globalAvatarStyle))
}

window.navigationIssues = issues
`

  const dir = await mkdtemp(join(tmpdir(), 'workbench-topics-card-ux-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const runner = join(dir, 'runner')
  const scriptPath = join(dir, 'check.js')
  await writeFile(scriptPath, browserScript)
  const toolsSDK = '/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk'
  const sdk = process.env.SDKROOT || (existsSync(toolsSDK) ? toolsSDK : (await run('xcrun', ['--show-sdk-path'])).stdout.trim())
  await run('clang', ['-isysroot', sdk, '-fobjc-arc', '-framework', 'Cocoa', '-framework', 'WebKit', 'tests/browser/WebKit.m', '-o', runner])
  const { output } = await build({ logLevel: 'error', publicDir: false, build: { write: false } })
  const files = new Map(output.map(file => [file.fileName, file]))
  const server = createServer((req, res) => serve(req, res, files))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())

  const url = 'http://127.0.0.1:' + server.address().port + '/#topics'
  const { stdout } = await run(runner, [url, scriptPath, '1440'])
  assert.deepEqual(JSON.parse(stdout), [], stdout)
})
