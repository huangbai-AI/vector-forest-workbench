import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { zipSync, strToU8 } from 'fflate'

const execFileAsync = promisify(execFile)

const dir = await mkdtemp(join(tmpdir(), 'workbench-analytics-'))
Object.assign(process.env, {
  WORKBENCH_DATA: dir,
  VERCEL: '0',
  WORKBENCH_ANALYTICS_KEY: 'test-analytics-push-secret',
})
test.after(() => rm(dir, { recursive: true, force: true }))

const {
  accountSparkline, accountValues, chartTicks, computeWorkBenchmark,
  contentEngagement, contentEngagementMeta, dailyPoints, deduplicateContents,
  formatRangeLabel, generateAnalyticsInsights, groupContentsByProject,
  makeRange, metricSummary, snapshotLagDays,
} = await import('../src/analytics-data.js')
const {
  mergeSnapshots, normalizeDate, normalizeNumber, normalizeSnapshot, parseAnalyticsBuffer,
} = await import('../src/analytics-import.js')
const {
  assembleEgoLiteSnapshot, parseBilibiliCreatorPayload,
  parseChannelsFollowerShadowText, parseDouyinFiberVideos,
  parseXhsFansPayload, parseXhsRenderedCards,
} = await import('../scripts/analytics-egolite-collector.mjs')
const { workKey, workUrl } = await import('../src/studio-links.js')
const { readSnapshot, saveSnapshot } = await import('../studio-progress.mjs')
const { api } = await import('../server.mjs')

function buildMockXlsx(sheets) {
  const files = {}
  const sharedStrings = []
  const sIndex = str => {
    let idx = sharedStrings.indexOf(str)
    if (idx === -1) {
      idx = sharedStrings.length
      sharedStrings.push(str)
    }
    return idx
  }
  const colName = idx => String.fromCharCode(65 + idx)

  sheets.forEach((sheet, sIdx) => {
    const rowXml = sheet.rows.map((row, rIdx) => {
      const cells = row.map((val, cIdx) => {
        const ref = `${colName(cIdx)}${rIdx + 1}`
        if (typeof val === 'number') return `<c r="${ref}"><v>${val}</v></c>`
        if (typeof val === 'object' && val?.serialDate) return `<c r="${ref}" s="1"><v>${val.serialDate}</v></c>`
        return `<c r="${ref}" t="s"><v>${sIndex(String(val))}</v></c>`
      }).join('')
      return `<row r="${rIdx + 1}">${cells}</row>`
    }).join('')
    files[`xl/worksheets/sheet${sIdx + 1}.xml`] = strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><worksheet><sheetData>${rowXml}</sheetData></worksheet>`
    )
  })

  files['xl/sharedStrings.xml'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8"?><sst count="${sharedStrings.length}">${sharedStrings.map(s => `<si><t>${s}</t></si>`).join('')}</sst>`
  )
  files['xl/styles.xml'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8"?><styleSheet><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>`
  )
  files['xl/workbook.xml'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${
      sheets.map((s, idx) => `<sheet name="${s.name}" sheetId="${idx + 1}" r:id="rId${idx + 1}"/>`).join('')
    }</sheets></workbook>`
  )
  files['xl/_rels/workbook.xml.rels'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8"?><Relationships>${
      sheets.map((_, idx) => `<Relationship Id="rId${idx + 1}" Target="worksheets/sheet${idx + 1}.xml"/>`).join('')
    }</Relationships>`
  )
  return zipSync(files)
}

async function callApi({ method = 'GET', url = '/api/workbench', headers = {}, body } = {}) {
  const payload = body !== undefined ? JSON.stringify(body) : ''
  const req = Readable.from(payload ? [Buffer.from(payload)] : [])
  req.method = method
  req.url = url
  req.headers = {
    host: 'localhost:4180',
    ...(payload ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) } : {}),
    ...headers,
  }
  let statusCode = 200
  const resHeaders = {}
  const chunks = []
  const res = {
    writeHead(code, h = {}) {
      statusCode = code
      for (const [k, v] of Object.entries(h)) resHeaders[k.toLowerCase()] = v
    },
    setHeader(k, v) {
      resHeaders[k.toLowerCase()] = v
    },
    end(chunk) {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
    },
  }
  await api(req, res)
  const raw = Buffer.concat(chunks).toString('utf8')
  return { status: statusCode, headers: resHeaders, data: raw ? JSON.parse(raw) : null }
}

test('快照标准化容错：缺子字段不报错、过滤未知平台防止 5/4、重复作品自动合并去重、自动推导截止日', () => {
  const dirty = {
    kind: 'backend',
    date: 'invalid-date',
    accounts: [
      { id: 'x1', platform: '小红书', name: '黄白AIGC', followers: '12.8万' },
      { id: 'unknown-1', platform: 'weibo', name: '未知平台号', followers: 999 },
    ],
    summaries: [
      // Missing comparisons & approximate arrays should never crash
      { accountId: 'x1', from: '2026-12-01', to: '2026-12-07', values: { impressions: '5.2万' } },
    ],
    contents: [
      { id: 'note-1', accountId: 'x1', published: '2026/12/06 14:20', views: 1000, likes: 80 },
      // Duplicate content record enriches missing title & metrics instead of duplicating rows
      { id: 'note-1', accountId: 'x1', title: '补全标题', saves: 45, completion: '32.5%' },
    ],
  }

  const snap = normalizeSnapshot(dirty)
  assert.equal(snap.kind, 'backend')
  assert.equal(snap.accounts.length, 1)
  assert.equal(snap.accounts[0].platform, 'xhs')
  assert.equal(snap.accounts[0].followers, 128000)
  assert.equal(snap.end, '2026-12-07')
  assert.equal(snap.contents.length, 1)
  assert.equal(snap.contents[0].title, '补全标题')
  assert.equal(snap.contents[0].views, 1000)
  assert.equal(snap.contents[0].saves, 45)
  assert.equal(snap.contents[0].completion, 32.5)
  assert.equal(snap.contents[0].time, '14:20')
  assert.deepEqual(snap.summaries[0].approximate, [])
  assert.deepEqual(snap.summaries[0].comparisons, {})
})

test('支持解析多工作表 Excel (.xlsx)、CSV 与 douyin-open-cli JSON，并增量合并保留老作品与深层指标', async () => {
  // 1. Parse multi-sheet XLSX (Sheet1: account daily with Excel serial dates; Sheet2: Xiaohongshu notes with intro banner row)
  const serialDec18 = Math.round(Date.parse('2026-12-18T00:00:00Z') / 86400000) + 25569
  const serialDec19 = serialDec18 + 1
  const xlsxBytes = buildMockXlsx([
    {
      name: '账号每日趋势',
      rows: [
        ['小红书创作者数据导出（2026-12）'],
        ['日期', '观看量', '曝光量', '粉丝总数'],
        [{ serialDate: serialDec18 }, '1.2万', 35000, 100000],
        [{ serialDate: serialDec19 }, 15000, '4.2万', 100120],
      ],
    },
    {
      name: '笔记明细',
      rows: [
        ['笔记标题', '发布时间', '体裁', '观看量', '曝光量', '点赞量', '评论量', '收藏量', '分享量', '封面点击率', '人均观看时长', '直接涨粉'],
        ['AI 视频工作流全拆解', '2026-11-05 18:30', '视频', '8.5万', '24万', 4200, 310, 3800, 920, '7.4%', '01:25', 640],
      ],
    },
  ])

  const xhsSnap = await parseAnalyticsBuffer(xlsxBytes, { fileName: '小红书后台导出.xlsx', defaultAccountName: '黄白小红书' })
  assert.equal(xhsSnap.accounts.length, 1)
  assert.equal(xhsSnap.accounts[0].platform, 'xhs')
  assert.equal(xhsSnap.accounts[0].followers, 100120)
  assert.equal(xhsSnap.daily.length, 2)
  // Auto-derived netFollowers from follower series difference (100120 - 100000 = 120)
  assert.equal(xhsSnap.daily[1].values.netFollowers, 120)
  assert.equal(xhsSnap.contents.length, 1)
  assert.equal(xhsSnap.contents[0].views, 85000)
  assert.equal(xhsSnap.contents[0].averageWatch, 85)
  assert.equal(xhsSnap.contents[0].coverCtr, 7.4)

  // 2. Simulate huangremote public sub-account scrape (has real platform note ID & updated likes, NO views/impressions/coverCtr, NO old Nov note)
  const publicUpdate = {
    kind: 'backend',
    date: '2026-12-20',
    accounts: [{ id: 'xhs-main', platform: 'xhs', name: '黄白小红书', followers: 100300 }],
    contents: [
      {
        id: '6a87ed30000000002c0002e4',
        accountId: 'xhs-main',
        title: 'AI 视频工作流全拆解',
        published: '2026-11-05',
        url: 'https://www.xiaohongshu.com/explore/6a87ed30000000002c0002e4',
        likes: 4500,
        comments: 330,
        saves: 4000,
      },
      {
        id: '6b99ed30000000002c000999',
        accountId: 'xhs-main',
        title: '十二月新作品',
        published: '2026-12-20',
        likes: 200,
        comments: 15,
        saves: 110,
      },
    ],
  }

  const merged = mergeSnapshots(xhsSnap, publicUpdate)
  assert.equal(merged.accounts.length, 1)
  assert.equal(merged.accounts[0].followers, 100300)
  assert.equal(merged.contents.length, 2)
  const oldNote = merged.contents.find(c => c.title === 'AI 视频工作流全拆解')
  // Upgraded auto-* ID to real platform ID while preserving backend-only views, impressions and coverCtr!
  assert.equal(oldNote.id, '6a87ed30000000002c0002e4')
  assert.equal(oldNote.views, 85000)
  assert.equal(oldNote.impressions, 240000)
  assert.equal(oldNote.coverCtr, 7.4)
  assert.equal(oldNote.likes, 4500)

  // 3. Parse douyin-open-cli `video list` JSON format
  const dyCliJson = Buffer.from(JSON.stringify({
    ok: true,
    data: {
      nickname: '黄白抖音',
      follower_count: 118900,
      list: [
        {
          item_id: '7391827364512345678',
          title: '分镜提示词实战',
          create_time: 1766198400,
          statistics: { play_count: 56000, digg_count: 2300, comment_count: 140, collect_count: 1600, share_count: 410 },
        },
      ],
    },
  }))
  const dySnap = await parseAnalyticsBuffer(dyCliJson, { fileName: 'douyin-cli.json' })
  assert.equal(dySnap.accounts[0].platform, 'douyin')
  assert.equal(dySnap.contents[0].id, '7391827364512345678')
  assert.equal(dySnap.contents[0].views, 56000)
  assert.equal(workUrl(dySnap.contents[0].url), 'douyin.com/video/7391827364512345678')
})

test('弹性统计口径：单号缺天不掐断大盘趋势、部分汇总回退逐日补齐、缺分享仍算互动、净增粉负值返回人数差、发布数从作品兜底', () => {
  const snapshot = normalizeSnapshot({
    kind: 'backend',
    date: '2026-12-07',
    end: '2026-12-07',
    accounts: [
      { id: 'a', platform: 'xhs', name: '甲号' },
      { id: 'b', platform: 'douyin', name: '乙号' },
    ],
    // Partial summary for `a`: only has impressions, omits views!
    summaries: [
      { accountId: 'a', from: '2026-12-01', to: '2026-12-07', values: { impressions: 9900 } },
    ],
    daily: [
      // Previous 7-day window (11-24..11-30) has negative netFollowers (-10)
      ...Array.from({ length: 7 }, (_, i) => ({
        accountId: 'a',
        day: `2026-11-${24 + i}`,
        values: { views: 5, netFollowers: i === 0 ? -10 : 0 },
      })),
      // Current 7-day window (12-01..12-07): `a` reports all 7 days (views=10/day -> 70, netFollowers=+25 total)
      ...Array.from({ length: 7 }, (_, i) => ({
        accountId: 'a',
        day: `2026-12-0${1 + i}`,
        values: { views: 10, netFollowers: i === 6 ? 25 : 0 },
      })),
      // `b` only reports 1 day (12-07 views=20)
      { accountId: 'b', day: '2026-12-07', values: { views: 20 } },
    ],
    contents: [
      // `b` has a work missing `shares` -> engagement should still sum likes+comments+saves!
      { id: 'w1', accountId: 'b', title: '缺分享作品', published: '2026-12-05', likes: 100, comments: 20, saves: 30 },
      { id: 'w2', accountId: 'a', title: '超30天老爆款', published: '2026-10-01', views: 500000, likes: 20000 },
    ],
  })

  const range7 = makeRange(7, snapshot.end)
  // 1. Account `a` gets impressions=9900 from summary AND falls back to daily sum views=70 instead of null!
  const accA = accountValues(snapshot, 'a', range7)
  assert.equal(accA.values.impressions, 9900)
  assert.equal(accA.values.views, 70)

  // 2. Account `b` gets views=20 marked approximate (1/7 days) instead of nulling out, and published=1 from contents!
  const accB = accountValues(snapshot, 'b', range7)
  assert.equal(accB.values.views, 20)
  assert.ok(accB.approximate.includes('views'))
  assert.equal(accB.values.published, 1)

  // 3. Overview total = 70 + 20 = 90 (consistent with daily trend sum!), netFollowers prev=-10 -> curr=+25 gives deltaDiff=+35
  const summary = metricSummary(snapshot, snapshot.accounts, range7)
  assert.equal(summary.views.value, 90)
  assert.equal(summary.views.coverage, 2)
  assert.equal(summary.views.partialDays, true)
  assert.equal(summary.netFollowers.value, 25)
  assert.equal(summary.netFollowers.comparison, null)
  assert.equal(summary.netFollowers.deltaDiff, 35)

  // 4. Daily trend points: all 7 days are finite (10 on days 1..6, 30 on day 7) — no 6-day blackout!
  const points = dailyPoints(snapshot, snapshot.accounts, range7, 'views')
  assert.equal(points.length, 7)
  assert.deepEqual(points.map(p => p.value), [10, 10, 10, 10, 10, 10, 30])
  assert.equal(points[0].partial, true)
  assert.equal(points[6].partial, false)

  // 5. Daily trend for `published` works via contents fallback
  const pubPoints = dailyPoints(snapshot, snapshot.accounts, range7, 'published')
  assert.equal(pubPoints.find(p => p.day === '2026-12-05')?.value, 1)

  // 6. Partial engagement calculation
  const engMeta = contentEngagementMeta(snapshot.contents[0])
  assert.equal(engMeta.value, 150)
  assert.equal(engMeta.partial, true)
  assert.deepEqual(engMeta.missing, ['分享'])
  assert.equal(contentEngagement(snapshot.contents[0]), 150)

  // 7. `all` range finds works older than 30 days; chartTicks avoids duplicate small integers and includes 0 for negative series
  const allRange = makeRange('all', snapshot.end)
  assert.equal(formatRangeLabel(allRange), '全部时间')
  assert.equal(snapshotLagDays(snapshot, '2026-12-20'), 13)
  assert.deepEqual(chartTicks(0, 2), [2, 1, 0])
  assert.ok(chartTicks(-12, 25).includes(0))

  // 8. Cross-platform project grouping
  const owners = new Map([
    [workKey(snapshot.contents[0]), { owner: 'proj-1', source: 'manual' }],
    [workKey(snapshot.contents[1]), { owner: 'proj-1', source: 'link' }],
  ])
  const groups = groupContentsByProject(deduplicateContents(snapshot.contents), snapshot.accounts, [{ id: 'proj-1', name: '跨平台大项目' }], owners)
  assert.equal(groups.length, 1)
  assert.equal(groups[0].platformCount, 2)
  assert.equal(groups[0].views, 500000)
  assert.equal(groups[0].engagement, 20150)
  assert.equal(normalizeDate('2026年12月5日'), '2026-12-05')
  assert.equal(normalizeNumber('1.5万'), 15000)
})

test('服务端接口：支持密钥鉴权推送与登录成员表格导入，增量合并持久化可读回', async () => {
  // 1. Unauthorized push without key or session must return 401
  const unauth = await callApi({
    method: 'POST',
    url: '/api/workbench?analyticsPush=1',
    body: { snapshot: { accounts: [{ id: 'b1', platform: 'bilibili', name: '黄白B站', followers: 65000 }] } },
  })
  assert.equal(unauth.status, 401)

  // 2. Authorized push via `x-workbench-analytics-key`
  const pushed = await callApi({
    method: 'POST',
    url: '/api/workbench?analyticsPush=1',
    headers: { 'x-workbench-analytics-key': 'test-analytics-push-secret' },
    body: {
      snapshot: {
        date: '2026-12-19',
        accounts: [{ id: 'b1', platform: 'bilibili', name: '黄白B站', followers: 65000 }],
        contents: [{ id: 'BV1xx411c7mD', accountId: 'b1', title: 'B站首发教程', published: '2026-12-18', views: 32000, likes: 1800 }],
      },
    },
  })
  assert.equal(pushed.status, 200)
  assert.equal(pushed.data.stats.accounts, 1)
  assert.equal(pushed.data.stats.contents, 1)

  // 3. Register a team member and import a Video Channels CSV table via `?analyticsImport=1`
  const reg = await callApi({
    method: 'POST',
    url: '/api/workbench',
    body: { action: 'account.register', input: { name: '运营同学', email: 'ops@example.com', password: 'password123' } },
  })
  assert.equal(reg.status, 200)
  const cookie = reg.headers['set-cookie']?.split(';')[0]
  assert.ok(cookie)

  const csvText = [
    '作品标题,发表时间,播放量,点赞数,评论数,转发数,收藏数,完播率',
    '视频号年度复盘,2026-12-20 12:00,42000,1500,88,630,910,18.6%',
  ].join('\n')

  const imported = await callApi({
    method: 'POST',
    url: '/api/workbench?analyticsImport=1',
    headers: { cookie },
    body: {
      fileName: '视频号作品数据.csv',
      fileBase64: Buffer.from(csvText, 'utf8').toString('base64'),
    },
  })
  assert.equal(imported.status, 200)
  // Incrementally merged with Bilibili data! Now 2 accounts & 2 contents
  assert.equal(imported.data.stats.accounts, 2)
  assert.equal(imported.data.stats.contents, 2)

  // 4. Read back via `GET /api/workbench?analytics=1`
  const readBack = await callApi({
    method: 'GET',
    url: '/api/workbench?analytics=1',
    headers: { cookie },
  })
  assert.equal(readBack.status, 200)
  assert.equal(readBack.data.kind, 'backend')
  assert.equal(readBack.data.accounts.length, 2)
  assert.equal(readBack.data.contents.length, 2)
  const saved = await readSnapshot()
  assert.equal(saved.contents.length, 2)
  await saveSnapshot(saved, { mode: 'merge' })
})

test('本机 Ego Lite 四平台只读提取器：支持小红书30天/B站90天/视频号7天历史粉丝回填、抖音React内存对象精确提取与未登录安全跳过', () => {
  const assembled = assembleEgoLiteSnapshot({
    platforms: {
      xhs: {
        loggedIn: true,
        accountName: '黄白小红书',
        fansPayload: {
          data: {
            thirty: {
              fans_count: 132500,
              fans_list: [
                { date: '2026-12-27', count: 132000 },
                { date: '2026-12-28', count: 132500 },
              ],
              rise_fans_list: [{ date: '2026-12-28', count: 560 }],
              leave_fans_list: [{ date: '2026-12-28', count: 60 }],
            },
          },
        },
        cards: [
          { id: '6a87ed30000000002c0002e4', title: '已发布笔记', time: '2026-12-28 12:30', stats: ['2.4万', '88', '1,520', '1,130', '210'] },
          { id: 'draft999', title: '定时草稿不应计入', unpublished: true, stats: ['0', '0', '0', '0', '0'] },
        ],
      },
      douyin: {
        loggedIn: true,
        accountName: '黄白抖音',
        followers: 121045,
        videos: [
          {
            aweme_id: '7391827364510001111',
            item_title: 'React内存直取精确播放',
            publish_time: 1766889600,
            statistics: { play_count: 48321, digg_count: 2109, comment_count: 134, collect_count: 1480, share_count: 302 },
          },
        ],
      },
      bilibili: {
        loggedIn: true,
        uid: '888123',
        accountName: '黄白B站',
        statData: { total_fans: 66800, incr_fans: 140 },
        fanGraphData: {
          tendency: [
            { date_key: Math.floor(Date.parse('2026-12-27T00:00:00+08:00') / 1000), total_inc: 95 },
            { date_key: Math.floor(Date.parse('2026-12-28T00:00:00+08:00') / 1000), total_inc: 210 },
          ],
        },
        archivesData: {
          arc_audits: [
            {
              Archive: { bvid: 'BV1xx411c7mD', title: 'B站长视频复盘', pubdate: 1766889600, state: 0 },
              stat: { view: 39210, like: 2400, reply: 190, favorite: 1850, share: 420, coin: 980, danmaku: 310 },
            },
          ],
        },
      },
      channels: {
        loggedIn: false,
      },
    },
  })

  assert.equal(assembled.snapshot.kind, 'backend')
  assert.equal(assembled.snapshot.accounts.length, 3)
  assert.equal(assembled.snapshot.contents.length, 3)

  const xhsDay = assembled.snapshot.daily.find(d => d.accountId === 'xhs-main' && d.day === '2026-12-28')
  assert.equal(xhsDay.values.netFollowers, 500)
  assert.equal(xhsDay.values.newFollowers, 560)
  assert.equal(xhsDay.values.lostFollowers, 60)

  const dyWork = assembled.snapshot.contents.find(c => c.id === '7391827364510001111')
  assert.equal(dyWork.views, 48321)
  assert.equal(dyWork.saves, 1480)

  const biliWork = assembled.snapshot.contents.find(c => c.id === 'BV1xx411c7mD')
  assert.equal(biliWork.coins, 980)
  assert.equal(biliWork.danmaku, 310)

  const chReport = assembled.report.find(r => r.platform === 'channels')
  assert.equal(chReport.status, 'not_logged_in')

  // Verify Video Channels shadowRoot text parser separately
  const chShadow = '数据概览 | 关注者总数 | 39,420 | 明细 | 2026/12/27 | 85 | 95 | 10 | 39,300 | 2026/12/28 | 120 | 132 | 12 | 39,420'
  const chParsed = parseChannelsFollowerShadowText(chShadow, 'channels-main', '黄白视频号')
  assert.equal(chParsed.account.followers, 39420)
  assert.equal(chParsed.daily.length, 2)
  assert.equal(chParsed.daily[1].values.netFollowers, 120)
  assert.equal(parseXhsRenderedCards([{ id: '1', title: 't', stats: ['10', '1', '2', '3', '4'] }]).length, 1)
  assert.equal(parseDouyinFiberVideos([{ aweme_id: '2', desc: 'd', statistics: { play_count: 9 } }])[0].views, 9)
  assert.ok(parseBilibiliCreatorPayload({ statData: { total_fans: 10 } }))
  assert.ok(parseXhsFansPayload({ data: { thirty: { fans_count: 100, fans_list: [] } } }))
})

test('作品里程碑沉淀、同天数（T+1/T+3/T+7）复盘对比、发片日归因标记与人话运营洞察', () => {
  // Day 1 snapshot for prior work (published 12-10, sampled on 12-11: d1 views = 11,000)
  let snap = normalizeSnapshot({
    kind: 'backend',
    date: '2026-12-11',
    accounts: [
      { id: 'xhs-1', platform: 'xhs', name: '小红书主号', followers: 100000 },
      { id: 'dy-1', platform: 'douyin', name: '抖音主号', followers: 90000 },
    ],
    contents: [
      { id: 'old-1', accountId: 'xhs-1', title: '上一期老视频', published: '2026-12-10', views: 11000, likes: 600, saves: 500 },
    ],
  })
  assert.equal(snap.contents[0].milestones?.d1?.views, 11000)

  // Day 7 snapshot (12-17): old-1 grows to 45,000 (records d7), and still keeps d1 = 11,000!
  snap = mergeSnapshots(snap, {
    kind: 'backend',
    date: '2026-12-17',
    contents: [
      { id: 'old-1', accountId: 'xhs-1', title: '上一期老视频', published: '2026-12-10', views: 45000, likes: 2400, saves: 1900 },
    ],
  })
  assert.equal(snap.contents[0].milestones.d1.views, 11000)
  assert.equal(snap.contents[0].milestones.d7.views, 45000)

  // Day 19 snapshot (12-21): old-1 is now at 95,000 total; new-1 was just published on 12-20 (1 day old, views = 22,000)!
  snap = mergeSnapshots(snap, {
    kind: 'backend',
    date: '2026-12-21',
    daily: [
      { accountId: 'xhs-1', day: '2026-12-17', values: { views: 8000, netFollowers: 100 } },
      { accountId: 'xhs-1', day: '2026-12-18', values: { views: 7500, netFollowers: 90 } },
      { accountId: 'xhs-1', day: '2026-12-19', values: { views: 8200, netFollowers: 110 } },
      { accountId: 'xhs-1', day: '2026-12-20', values: { views: 29000, netFollowers: 520 } },
      { accountId: 'xhs-1', day: '2026-12-21', values: { views: 16000, netFollowers: 200 } },
      { accountId: 'dy-1', day: '2026-12-20', values: { views: 12000, netFollowers: 80 } },
    ],
    contents: [
      { id: 'old-1', accountId: 'xhs-1', title: '上一期老视频', published: '2026-12-10', views: 95000, likes: 4800, saves: 4100 },
      { id: 'new-1', accountId: 'xhs-1', title: '刚发一天的新爆款｜附完整教程', published: '2026-12-20', views: 22000, likes: 1500, saves: 1200, comments: 120, shares: 300 },
      { id: 'dy-w1', accountId: 'dy-1', title: '抖音同期视频', published: '2026-12-20', views: 30000, likes: 600, saves: 150, comments: 40, shares: 50 },
    ],
  })

  const newWork = snap.contents.find(c => c.id === 'new-1')
  // Same-age comparison compares new-1 Day 1 (22,000) vs old-1 Day 1 (11,000) -> 2.0x instead of unfairly comparing 22k vs 95k!
  const bench = computeWorkBenchmark(newWork, snap.contents, snap.end)
  assert.equal(bench.kind, 'same-age')
  assert.equal(bench.bucket, 'd1')
  assert.equal(bench.ratio, 2)

  // Trend points carry `publishedWorks` on 2026-12-20 for release-day chart markers
  const range7 = makeRange(7, snap.end)
  const fanPoints = dailyPoints(snap, snap.accounts, range7, 'netFollowers')
  const dec20 = fanPoints.find(p => p.day === '2026-12-20')
  assert.equal(dec20.publishedWorks.length, 2)
  assert.equal(dec20.publishedWorks[0].shortTitle, '刚发一天的新爆款')

  // Sparkline & Human-readable insights
  const spark = accountSparkline(snap, 'xhs-1', snap.end, 30)
  assert.equal(spark.length, 5)

  const rangeAll = makeRange('all', snap.end)
  const insights = generateAnalyticsInsights(snap, snap.accounts, snap.contents, range7)
  assert.ok(insights.some(i => i.id === 'fan-leader' && i.text.includes('小红书')))
  assert.ok(insights.some(i => i.id === 'release-lift' && i.text.includes('倍')))
  assert.ok(insights.some(i => i.id === 'interaction-gap'))
  assert.ok(insights.some(i => i.id === 'save-habit'))
  assert.ok(generateAnalyticsInsights(snap, snap.accounts, snap.contents, rangeAll).length >= 3)
})

test('回归测试：滞后快照增量导表不伪造当天采集日、截止日新片保持新发爬坡而非第3天、兼容异构JSON字段别名与同步脚本中文相对路径直跑', async () => {
  const baseJson = {
    kind: 'live',
    date: '2026-12-27',
    end: '2026-12-27',
    accounts: [
      { id: 'bili-main', platform: 'bilibili', name: 'B站主号', followers: 39100 },
      { id: 'xhs-main', platform: 'xhs', name: '小红书主号', followers: 48200 },
    ],
    summaries: [
      {
        accountId: 'xhs-main',
        from: '2026-12-21',
        to: '2026-12-27',
        values: { views: 158000 },
        details: { avgWatchSeconds: 42.5, completionRate: 48.2, ctr: 12.1 },
      },
    ],
    contents: [
      {
        id: 'BV1Prev',
        accountId: 'bili-main',
        title: '上期基准视频',
        publishedAt: '2026-12-24',
        views: 48500,
        completionRate: 52.6,
        ctr: 11.9,
        netFollowers: 410,
        milestones: {
          d1: { date: '2026-12-25', views: 24500, netFollowers: 205 },
          d3: { date: '2026-12-27', views: 48500, netFollowers: 410 },
        },
      },
      {
        id: 'BV1NewToday',
        accountId: 'bili-main',
        title: '刚发布的新片：AI工作流快速上手',
        publishedAt: '2026-12-27',
        views: 8900,
        completionRate: 49,
        ctr: 10.2,
        netFollowers: 76,
      },
    ],
  }

  const csvIncremental = Buffer.from(
    '笔记ID,笔记标题,发布时间,观看量,点赞量,收藏量\n694aaa01,小红书增量笔记,2026-12-23,58900,3200,2600\n',
    'utf8'
  )
  const parsedCsv = await parseAnalyticsBuffer(csvIncremental, { fileName: 'xiaohongshu-inc.csv' })
  const merged = mergeSnapshots(baseJson, parsedCsv)

  // Cutoff date stays 2026-12-27 without fabricating todayDate()
  assert.equal(merged.end, '2026-12-27')
  assert.equal(merged.date, '2026-12-27')
  assert.equal(merged.summaries[0].details.averageWatch, 42.5)
  assert.equal(merged.summaries[0].details.completion, 48.2)
  assert.equal(merged.summaries[0].details.coverCtr, 12.1)

  const brandNew = merged.contents.find(c => c.id === 'BV1NewToday')
  assert.equal(brandNew.published, '2026-12-27')
  assert.equal(brandNew.completion, 49)
  assert.equal(brandNew.coverCtr, 10.2)
  assert.equal(brandNew.gained, 76)
  // 0-day release-day video must NOT get stamped as d3 or d1, and benchmark must be `climbing` ("新发爬坡")
  assert.equal(brandNew.milestones, undefined)
  const bench = computeWorkBenchmark(brandNew, merged.contents, merged.end)
  assert.equal(bench?.kind, 'climbing')
  assert.equal(bench?.ageDays, 0)

  // Accounts-only undated update must NOT overwrite stale snapshot end/date or stamp fake milestones, and nested account.works is recognized
  const afterFollowersOnly = mergeSnapshots(merged, {
    accounts: [{ id: 'bili-main', platform: 'bilibili', followers: 40200 }],
  })
  assert.equal(afterFollowersOnly.end, '2026-12-27')
  assert.equal(afterFollowersOnly.date, '2026-12-27')
  assert.equal(afterFollowersOnly.accounts.find(a => a.id === 'bili-main')?.followers, 40200)
  assert.equal(afterFollowersOnly.contents.find(c => c.id === 'BV1NewToday')?.milestones, undefined)

  const nestedSnap = normalizeSnapshot({
    date: '2026-12-27',
    accounts: [{ id: 'xhs-main', platform: 'xhs', name: '小红书主号', works: [{ id: 'nested-1', title: '嵌套作品结构', published: '2026-12-26', views: 5200 }] }],
  })
  assert.equal(nestedSnap.contents.length, 1)
  assert.equal(nestedSnap.contents[0].id, 'nested-1')

  // Undated CSV / XLSX parsed via parseAnalyticsBuffer must set `dateInferred: true` and NEVER overwrite stale cutoff `end: 2026-12-27` or stamp fake d3/d7 milestones (QA-ANA-05 Round 3)
  const undatedCsv = Buffer.from(
    '平台,账号,笔记ID,笔记标题,观看量,点赞量\n小红书,小红书主号,694aaa01,无日期局部指标补导,72000,4100\n哔哩哔哩,B站主号,BV1NewToday,刚发布的新片：AI工作流快速上手,12500,880\n',
    'utf8'
  )
  const parsedUndated = await parseAnalyticsBuffer(undatedCsv, { fileName: 'nodate-partial-update.csv' })
  assert.equal(parsedUndated.dateInferred, true)
  // Simulate JSON round-trip over HTTP body (`POST /api/workbench?analyticsImport=1` -> `saveSnapshot`)
  const roundTripped = JSON.parse(JSON.stringify(parsedUndated))
  const afterUndatedCsvMerge = mergeSnapshots(merged, normalizeSnapshot({ ...roundTripped, kind: 'backend' }))
  assert.equal(afterUndatedCsvMerge.end, '2026-12-27')
  assert.equal(afterUndatedCsvMerge.date, '2026-12-27')
  assert.equal(afterUndatedCsvMerge.dateInferred, undefined)
  const updatedNewWork = afterUndatedCsvMerge.contents.find(c => c.id === 'BV1NewToday')
  assert.equal(updatedNewWork.views, 12500)
  assert.equal(updatedNewWork.milestones, undefined)
  assert.equal(computeWorkBenchmark(updatedNewWork, afterUndatedCsvMerge.contents, afterUndatedCsvMerge.end)?.kind, 'climbing')

  // Undated XLSX multi-sheet merge also preserves dateInferred: true and never overwrites stale cutoff end
  const undatedXlsx = buildMockXlsx([
    { name: '作品明细', rows: [['笔记ID', '笔记标题', '观看量'], ['694aaa01', '无日期XLSX补导', 78000]] },
  ])
  const parsedUndatedXlsx = await parseAnalyticsBuffer(undatedXlsx, { fileName: '小红书无日期补导.xlsx' })
  assert.equal(parsedUndatedXlsx.dateInferred, true)
  const afterUndatedXlsxMerge = mergeSnapshots(afterUndatedCsvMerge, JSON.parse(JSON.stringify(parsedUndatedXlsx)))
  assert.equal(afterUndatedXlsxMerge.end, '2026-12-27')
  assert.equal(afterUndatedXlsxMerge.date, '2026-12-27')
  assert.equal(afterUndatedXlsxMerge.contents.find(c => c.id === '694aaa01')?.views, 78000)

  // Direct CLI run of `node scripts/analytics-daily-sync.mjs` via relative path inside Chinese directory (plus --help fast exit)
  const exportDir = await mkdtemp(join(tmpdir(), 'vf-sync-cli-'))
  try {
    await writeFile(join(exportDir, 'xiaohongshu-inc.csv'), csvIncremental)
    const { stdout } = await execFileAsync(
      process.execPath,
      ['scripts/analytics-daily-sync.mjs', '--dry-run', '--no-jitter', '--export-dir', exportDir],
      { cwd: fileURLToPath(new URL('..', import.meta.url)), timeout: 15000 }
    )
    assert.match(stdout, /\[本地预览 --dry-run\] 准备就绪/)
    assert.match(stdout, /1 条作品/)
  } finally {
    await rm(exportDir, { recursive: true, force: true })
  }
})
