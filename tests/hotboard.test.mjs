import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHotBoard } from '../hotboard.mjs'
import { fromCandidate, rankWeek, shiftDay } from '../hotboard-rank.mjs'
import { HOT_BOARD_TEMPLATE } from '../src/hot-board-import.js'
import { boardView, indexBoard, listTitle, workName } from '../src/hot-board-ui.js'
import { readJson, writeJson } from '../storage.mjs'
import { shanghaiDate, topicWeekStart } from '../src/topic-week.js'

const week = '2026-12-24'
const today = '2026-12-31'
const now = () => Date.parse(today + 'T00:01:00+08:00')
const url = 'https://www.douyin.com/video/7123456789012345678'
const title = '用 AI 做一个旅行相册'
const raw = { url, title, publishedAt: week, author: '山水摄影', likes: '2.5万', capturedAt: '2026-12-26T21:00:00+08:00' }
const row = { ...fromCandidate(raw, today), kind: 'sheet', day: '2026-12-30', authorId: 'abc', followers: 180, startFollowers: 120, topic: '旅行相册' }
const csv = (entry = '') => HOT_BOARD_TEMPLATE + entry

async function isolate(t) {
  const dir = await mkdtemp(join(tmpdir(), 'vf-hotboard-'))
  const old = process.env.WORKBENCH_DATA
  process.env.WORKBENCH_DATA = dir
  t.after(async () => {
    if (old == null) delete process.env.WORKBENCH_DATA
    else process.env.WORKBENCH_DATA = old
    await rm(dir, { recursive: true, force: true })
  })
}

test('按作品找作者，排除名字、宽泛话题标签和搜索词命中；未知发布日期只收录', () => {
  assert.equal(fromCandidate(raw, today).likes, 25000)
  for (const title of ['风景摄影 #AI', 'Railway', '记录生活']) {
    assert.equal(fromCandidate({ ...raw, title, author: 'AI大王', keyword: 'ChatGPT' }, today), undefined)
  }
  const undated = fromCandidate({ ...raw, publishedAt: '3天前' }, today)
  assert.equal(undated.publishedDay, '')
  const b = rankWeek({ week, today, rows: [undated] })
  assert.equal(b.authors.length, 0)
  assert.equal(b.topics.length, 0)
  assert.equal(boardView(b, indexBoard(b), 'works', {}).rows[0].rank, null)
})

test('周净增只用两端日终，按稳定账号合并同作者多作品，同名不同号及跨平台分开，零基数无涨幅', () => {
  const rows = [
    row, { ...row, source: '另一份', official: true, rank: 4 },
    { ...row, postId: '2', likes: 20000 }, { ...row, authorId: 'def', postId: '3', startFollowers: 0 },
    { ...row, platform: 'bilibili', views: 100, startFollowers: 225 },
    { ...row, postId: '4', authorId: '', kind: 'radar', day: '2026-12-27', followers: 0 },
    { ...row, postId: '4', authorId: '', kind: 'radar', day: '2026-12-30', followers: 100 },
  ]
  const b = rankWeek({ week, today, rows, previous: [{ ...row, publishedDay: '2026-12-20', day: '2026-12-23', followers: 120 }] })
  assert.equal(b.works.length, 5)
  assert.equal(b.works[0].sources.length, 2)
  assert.equal(b.works[0].sources[1].rank, 4)
  assert.equal(b.authors.length, 4)
  assert.deepEqual(b.authors.map(a => a.gain), [60, 180, -45, null])
  assert.equal(b.authors[0].rate, 50)
  assert.equal(b.authors[1].rate, null)
  assert.deepEqual(b.authors[3].trend.map(r => r.followers), [0, 100])
  assert.equal(b.topics[0].authorCount, 4)
  assert.equal(b.topics[0].previousCount, 1)
  const index = indexBoard(b)
  assert.deepEqual(boardView(b, index, 'authors', {}).rows.map(r => r.rank), [1, 2, null])
  assert.equal(boardView(b, index, 'authors', { query: 'abc' }).rows[0].rank, 2)
  assert.deepEqual(boardView(b, index, 'authors', { sort: 'rate' }).rows.map(r => r.rank), [1, null, null])
  assert.equal(boardView(b, index, 'works', { official: true }).rows.length, 1)
  assert.equal(boardView(b, index, 'works', { platform: 'bilibili' }).metric, 'views')
})

test('周四北京时间跨年切换；进行中不使用今天的数据，上一周日终可作为本周期初', () => {
  const next = { ...row, publishedDay: today, day: '2027-01-01', postId: '6', followers: 250, startFollowers: null }
  const b = rankWeek({ week: today, today: '2027-01-02', rows: [next, { ...next, postId: '7', publishedDay: '2027-01-02' }], previous: [row] })
  assert.equal(b.end, '2027-01-06')
  assert.equal(b.asOf, '2027-01-01')
  assert.equal(b.works.length, 1)
  assert.equal(b.authors[0].gain, 70)
  assert.equal(rankWeek({ week: today, today, rows: [next] }).works.length, 0)
})

test('日报缺期局部重试，重启复用；抓取、表格和参考库独立存储，同作品只算一次', async t => {
  await isolate(t)
  const calls = []
  const board = createHotBoard({ now, fetchDay: async day => {
    calls.push(day)
    if (day === week) throw Error('该期暂缺')
    return day === row.day ? [{ ...row, source: '公开样本', authorId: '', startFollowers: null }] : []
  } })
  const items = [{ ...raw, category: '参考', id: 'x' }]
  await writeJson('topics.json', { revision: 12, items }, null)
  await Promise.all([board.refreshIssues(), board.refreshIssues(), board.capture([raw, { ...raw, likes: null }])])
  assert.equal(calls.length, 14)
  const first = await board.read()
  assert.equal(first.works.length, 1)
  assert.equal(first.works[0].inLibrary, true)
  assert.match(first.warning, /1 期/)
  assert.equal(first.authors[0].gain, null)
  const reload = createHotBoard({ now, fetchDay: async day => { calls.push(day); return [] } })
  await reload.refreshIssues()
  assert.deepEqual(calls.slice(14), [week])
  assert.equal((await reload.read()).warning, '')
  const line = [url, title, '山水摄影', 'abc', week, row.day, '旅行相册', '合作数据', '120', '180', '30000'].join(',')
  await Promise.all([reload.importSheet(csv(line)), reload.importSheet(csv(line))])
  const after = await reload.read()
  assert.equal(after.works.length, 1)
  assert.equal(after.authors[0].gain, 60)
  await assert.rejects(reload.importSheet(csv(line.replace('合作数据', '其他数据').replace('180', '200'))), /冲突/)
  assert.equal((await reload.read()).authors[0].gain, 60)
  assert.deepEqual((await readJson('topics.json')).data, { revision: 12, items })
  assert.equal((await reload.read(null, false)).works[0].inLibrary, false)
  assert.equal((await reload.read(null, false)).works[0].sources.some(s => s.name === '团队参考库'), false)
  await assert.rejects(board.read('2026-12-25'), /周四/)
})

test('实际服务端权限、导入、关联参考库和权限撤回', async t => {
  await isolate(t)
  process.env.WORKBENCH_TEAM_ACCOUNTS = JSON.stringify([['admin@example.test', '演示管理员', 'Sample2026', 'admin'], ['member@example.test', '成员甲', 'Sample2026', 'member']])
  process.env.VF_DISABLE_ASYNC_ENRICH = '1'
  const { api } = await import('../server.mjs')
  const server = createServer(api)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  async function send(query, cookie = '', body) {
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/workbench' + query, {
      method: body ? 'POST' : 'GET', headers: { cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    return { status: res.status, cookie: res.headers.get('set-cookie')?.split(';')[0], data: await res.json() }
  }
  async function login(name) {
    const login = await send('', '', { action: 'account.signIn', input: { email: name + '@example.test', password: 'Sample2026' } })
    assert.equal(login.status, 200)
    return login.cookie
  }
  const start = shiftDay(topicWeekStart(shanghaiDate()), -7)
  const payload = { text: csv([url, title, raw.author, 'abc', start, shiftDay(start, 6), '旅行相册', '供数', 200, 315, 66].join(',')) }
  const admin = await login('admin'), member = await login('member')
  assert.equal((await send('?hotboard')).status, 401)
  assert.equal((await send('?hotboardImport', member, payload)).status, 403)
  assert.equal((await send('?hotboardImport', admin, { text: 'xxx' })).status, 400)
  assert.equal((await send('?hotboardImport', admin, payload)).status, 200)
  const result = await send('?hotboard', member)
  assert.equal(result.data.authors[0].gain, 115)
  assert.equal(result.data.works[0].inLibrary, false)
  assert.equal((await send('', member, { action: 'topics.add', input: { url, title, category: '参考', recommendation: '准备参考这个画面转场的思路' } })).status, 200)
  assert.equal((await send('?hotboard', member)).data.works[0].inLibrary, true)
  process.env.VF_AUTOMATION_API_KEY = 'automation-sample-local'
  const nextUrl = 'https://www.douyin.com/video/7123456789012345679'
  const pushed = await fetch('http://127.0.0.1:' + server.address().port + '/api/workbench', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-VF-Automation-Key': process.env.VF_AUTOMATION_API_KEY },
    body: JSON.stringify({ action: 'topics.importWeeklyHot', input: {
      runId: 'board-weekly-001', platforms: ['douyin'], triggerSource: 'schedule',
      items: [{ ...raw, platform: 'douyin', url: nextUrl, publishedAt: shiftDay(start, 4), capturedAt: shiftDay(start, 6), keyword: 'AI', likes: 30240 }],
    } }),
  })
  assert.equal(pushed.status, 200)
  assert.equal((await pushed.json()).added, 1)
  const automatic = (await send('?hotboard', member)).data.works.find(w => w.url === nextUrl)
  assert.equal(automatic.inLibrary, true)
  assert.equal(automatic.sources[0].name, '关键词搜索')
  assert.equal(automatic.likes, 30240)
  delete process.env.VF_AUTOMATION_API_KEY
  assert.equal((await send('', admin, { action: 'account.saveRole', input: { id: 'member', name: '团队成员', visibleModules: ['overview', 'topics'] } })).status, 200)
  assert.equal((await send('?hotboard', member)).status, 403)
  assert.equal((await send('?topics', member)).status, 200)
})

test('缺少编号时仅合并同一期同名、粉丝一致的日报样本，出现矛盾即拆开，均不算日终', () => {
  const one = { ...row, kind: 'radar', authorId: '', postId: '1', day: '2026-12-29' }
  const two = { ...one, postId: '2' }
  const other = { ...one, postId: '3', day: '2026-12-30' }
  const board = rankWeek({ week, today, rows: [one, two, other] })
  assert.equal(board.authors.length, 2)
  assert.equal(board.authors[0].inferred, true)
  assert.equal(board.authors[0].gain, null)
  assert.equal(board.topics[0].authorCount, 2)
  assert.equal(rankWeek({ week, today, rows: [one, { ...two, followers: 181 }] }).authors.length, 2)
})

test('按六类内容在平台内重排，搜索保留分类内名次，同一作者可进入多个分类', () => {
  const b = rankWeek({ week, today, rows: [
    { ...row, postId: '1', title: '写代码做网站', likes: 100 },
    { ...row, postId: '2', title: 'AI 生成海报', likes: 300 },
    { ...row, postId: '3', title: '用代码做动画', likes: 200, authorId: 'xyz', author: '小明' },
  ] })
  b.works.find(w => w.postId === '2').typeTags = ['设计教程', '其他灵感']
  const index = indexBoard(b)
  const category = 'VibeCoding教程'
  const shown = boardView(b, index, 'works', { category, query: '网站' }).rows
  assert.deepEqual(shown.map(r => r.rank), [2])
  const creators = boardView(b, index, 'authors', { category }).rows
  assert.deepEqual(creators.map(r => r.item.works.length), [1, 1])
  for (const category of ['设计教程', '其他灵感']) {
    assert.equal(boardView(b, index, 'authors', { category }).rows[0].item.authorId, 'abc')
  }
  assert.equal(boardView(b, index, 'authors', {}).rows[0].item.works.length, 2)
  assert.equal(boardView(b, index, 'works', { category: 'AI办公教程' }).rows.length, 0)
})

test('周后补录及缺日期作品保留为未排名，话题按所选平台重新统计作者和作品', () => {
  const b = rankWeek({ week, today, rows: [
    row, { ...row, postId: '2' }, { ...row, postId: '3', platform: 'bilibili', authorId: 'def' },
    { ...row, postId: '4', day: today, authorId: 'late', likes: 999999 },
    { ...row, postId: '5', platform: 'xiaohongshu', authorId: '', publishedDay: '' },
  ] })
  const index = indexBoard(b)
  const view = (tab, platform) => boardView(b, index, tab, { platform }).rows
  assert.deepEqual(view('works', 'douyin').map(r => r.rank), [1, 2, null])
  assert.equal(view('authors', 'xiaohongshu')[0].rank, null)
  assert.equal(view('topics', 'all')[0].item.authorCount, 2)
  const scoped = view('topics', 'douyin')[0].item
  assert.equal(scoped.authorCount, 1)
  assert.equal(scoped.works.length, 2)
  assert.equal(scoped.previousCount, null)
  assert.equal(view('topics', 'xiaohongshu').length, 0)
})

test('列表只省略首尾标签，保留正文、纯标签标题和详情原文', () => {
  const title = '#ai漫剧 #原创 低山臭水遇知音穷山恶水出双子星'
  assert.equal(listTitle(title), '低山臭水遇知音穷山恶水出双子星')
  assert.equal(workName({ title }), title)
  assert.equal(listTitle('第一集 #校园 故事 #动漫 #动画'), '第一集 #校园 故事')
  assert.equal(listTitle('#校园 #动画'), '#校园 #动画')
  assert.equal(listTitle(workName({ title: '&#x27;片名&#39; #动画' })), "'片名'")
})

test('头像按作者关联，封面按原作编号关联，缺日期的作品也保留图片', () => {
  const works = [
    { key: 'a', platform: 'douyin', postId: '1', author: '小林', authorKey: 'dy1', publishedDay: week, cover: '/api/workbench?topicThumb=1&id=a' },
    { key: 'b', platform: 'douyin', postId: '2', author: '小林', authorKey: 'dy1', publishedDay: week },
    { key: 'c', platform: 'xiaohongshu', postId: '1', author: '小林', authorKey: 'x1', thumbnail: 'https://example.com/note.jpg' },
  ]
  const b = { week, asOf: today, works, topics: [], authors: [{ key: 'dy1', platform: 'douyin', author: '小林', workKeys: ['a','b'] }] }
  const images = { './hot-board-media/douyin-1-avatar.jpg': '/a.jpg', './hot-board-media/douyin-2-cover.jpg': '/b.jpg' }
  const index = indexBoard(b, images)
  assert.equal(index.byAuthor.get('dy1').avatar, '/a.jpg')
  assert.equal(index.works[1].avatar, '/a.jpg')
  assert.equal(index.works[0].cover, works[0].cover)
  assert.equal(index.works[1].cover, '/b.jpg')
  assert.equal(index.byAuthor.get('x1').avatar, undefined)
  assert.equal(index.byAuthor.get('x1').works[0].cover, works[2].thumbnail)
  assert.equal(works[0].avatar, undefined)
  const live = indexBoard({ ...b, works: [{ ...works[0], authorAvatar: 'https://example.com/new.jpg' }] }, images)
  assert.equal(live.authors[0].avatar, 'https://example.com/new.jpg')
})

test('抖音原帖海报优先于参考库缩略图，作品、作者和话题共用同一封面', () => {
  const work = { platform: 'douyin', postId: '1', key: 'dy:1', cover: '/thumb.jpg' }
  const group = { key: 'a', workKeys: [work.key] }
  const board = { week, asOf: today, works: [{ ...work, publishedDay: week },
    { ...work, key: 'dy:2', postId: '2' }, { ...work, key: 'b:1', platform: 'bilibili' }],
    authors: [group], topics: [group] }
  const index = indexBoard(board, { './hot-board-media/douyin-1-poster.webp': '/poster.webp' })
  assert.deepEqual(index.works.map(item => item.cover), ['/poster.webp', '/thumb.jpg', '/thumb.jpg'])
  assert.equal(index.authors[0].works[0].cover, '/poster.webp')
  assert.equal(index.topics[0].works[0].cover, '/poster.webp')
})
