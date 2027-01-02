import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { createMonitor, monitorFile } from '../hotboard-monitor.mjs'
import { createDatabaseBackupSnapshot } from '../db.mjs'

const worker = { workerId: 'macmini' }
const p = 'bilibili'
const time = Date.parse('2027-01-02T15:00:00+08:00')
const post = {
  postId: 'BV1234567890',
  authorId: '1234',
  author: '同名',
  url: 'https://www.bilibili.com/video/BV1234567890?token=private',
  title: 'AI办公教程 #备课',
  observedAt: new Date(time).toISOString(),
  views: 3000,
  viewsPrecision: 'rounded',
  publishedDay: '2027-01-01',
}
function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hot-monitor-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
function setup(t) {
  const dir = temp(t)
  let instant = time
  const m = createMonitor({ dir, now: () => instant })
  const config = () => m.settings().platforms.find((c) => c.platform === p)
  const update = (fields) => m.save({ changes: [{ ...config(), ...fields }] })
  const claim = () => m.claim(worker)
  const report = (job, rows, opts = {}) => m.report({ ...worker, id: job.id, result: { rows, ...opts } })
  return { m, dir, config, claim, report, update, advance: (hours) => (instant += hours * 3600000) }
}

test('按配置派发、去重、名单分离、日采无新作、停用和版本冲突', (t) => {
  const { m, dir, claim, config, report, advance, update } = setup(t)
  assert.equal(claim(), null)
  const old = config()
  update({ enabled: true, hours: 3, following: '5678 https://space.bilibili.com/5678 同名' })
  assert.throws(() => m.save({ changes: [old] }), { status: 409 })
  const search = claim()
  assert.equal(search.keyword, old.keywords[0])
  assert.equal(claim(), null)
  assert.equal(report(search, [post, post]).inserted, 1)
  assert.equal(report(search, [post]).duplicate, true)
  const profile = claim()
  assert.equal(profile.targets[0].authorId, '5678')
  report(profile, [{ authorId: '5678', author: '同名', followers: 0, precision: 'exact', observedAt: post.observedAt }])
  advance(0.1)
  const second = claim()
  assert.equal(second.targets[0].authorId, '1234')
  report(second, [{ ...post, followers: 11000, precision: 'rounded' }])
  assert.equal(claim(), null)
  const data = m.read(p)
  assert.equal(data.authors.length, 2)
  assert.equal(data.works.length, 1)
  assert.equal(data.works[0].publishedDay, '2027-01-01')
  assert.equal(data.works[0].viewsPrecision, 'rounded')
  assert.ok(!JSON.stringify(data).includes('private'))
  assert.equal(data.authors.find((a) => a.following).followers, 0)
  assert.equal(data.authors.find((a) => a.authorId === '1234').following, null)
  assert.ok(data.authors.every((a) => a.gain == null))
  advance(1)
  assert.equal(claim(), null)
  update({ hours: 1 })
  assert.equal(claim().keyword, old.keywords[1])
  update({ enabled: false, following: '' })
  advance(24)
  assert.equal(claim(), null)
  m.close()
  const reopened = createMonitor({ dir, now: () => time + 24 * 3600000 })
  assert.equal(reopened.read(p).authors.some((a) => a.authorId === '5678'), false)
  assert.equal(reopened.settings().platforms.find((c) => c.platform === p).hours, 1)
  reopened.close()
})
test('验证或限流暂停，失败不覆盖可用数据，回执错误不泄露凭据，明确恢复', (t) => {
  const { m, claim, report, config, advance, update } = setup(t)
  update({ enabled: true, sources: ['search'] })
  report(claim(), [post])
  advance(7)
  report(claim(), [], { error: '验证码 token=private', blocked: true })
  advance(7)
  assert.equal(claim(), null)
  assert.ok(!JSON.stringify(config()).includes('private'))
  assert.equal(m.read(p).works.length, 1)
  update({ resume: ['search'] })
  assert.equal(claim().source, 'search')
  assert.throws(() => update({ sources: ['invalid'] }), { status: 400 })
  assert.throws(() => update({ following: '无效编号' }), { status: 400 })
  m.close()
})
test('禁用日报，快照可恢复、前缀和主库分离', async (t) => {
  const { m, dir, claim, update, report } = setup(t)
  assert.throws(()=>update({ enabled:true,sources:['radar'] }),{status:400})
  update({enabled:true,sources:['search']})
  report(claim(), [post])
  assert.equal(m.read(p).authors.length, 0)
  assert.equal(m.read(p).works[0].source, 'search')
  const snap = await createDatabaseBackupSnapshot({ customDir: dir, monitor: true })
  assert.ok(snap.objectKey.startsWith('backups/db/hot-monitor-'))
  const file = join(dir, 'restored.sqlite')
  writeFileSync(file, gunzipSync(readFileSync(join(dir, snap.objectKey))))
  const db = new DatabaseSync(file, { readOnly: true })
  assert.equal(db.prepare('select count(*) n from observations').get().n, 1)
  assert.equal(db.prepare('pragma integrity_check').get().integrity_check, 'ok')
  db.close()
  m.close()
})
test('实际 HTTP 权限、设置回读、自动化领单回报和五榜', async (t) => {
  process.env.WORKBENCH_DATA = temp(t)
  process.env.WORKBENCH_TEAM_ACCOUNTS = JSON.stringify([
    ['admin@example.test', '管理员', 'Sample2026', 'admin'],
    ['member@example.test', '成员甲', 'Sample2026', 'member'],
  ])
  process.env.VF_DISABLE_ASYNC_ENRICH = '1'
  process.env.VF_AUTOMATION_API_KEY = 'test-monitor-only'
  const { api } = await import('../server.mjs')
  const server = createServer(api)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const settings = '?hotMonitorSettings'
  async function send(query, cookie = '', body, key = '') {
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/workbench' + query, {
      method: body ? 'POST' : 'GET',
      headers: { cookie, 'Content-Type': 'application/json', 'x-vf-automation-key': key },
      body: JSON.stringify(body),
    })
    return { status: res.status, cookie: res.headers.get('set-cookie')?.split(';')[0], data: await res.json() }
  }
  async function login(name) {
    return (
      await send('', '', { action: 'account.signIn', input: { email: name + '@example.test', password: 'Sample2026' } })
    ).cookie
  }
  const admin = await login('admin'),
    member = await login('member')
  for (const [board, n] of [['products',6],['news',4]]) {
    const query = '?hotChannels=' + board
    assert.equal((await send(query)).status, 401)
    const {data, status} = await send(query, member)
    assert.equal(status, 200)
    assert.equal(data.channels.length, n)
    const id = data.channels[0].id
    const change = {id, enabled:false, hours:12, revision:data.revision}
    assert.equal((await send(query, member, change)).status, 403)
    assert.equal((await send(query, member, {id, refresh:true})).status, 403)
    assert.equal((await send(query, admin, change)).status, 200)
    assert.equal((await send(query, admin, change)).status, 409)
    const saved = (await send(query, member)).data.channels[0]
    assert.equal(saved.enabled, false)
    assert.equal(saved.hours, 12)
  }
  assert.equal((await send(settings)).status, 401)
  assert.equal((await send(settings, member)).status, 403)
  assert.equal((await send(settings, member, {})).status, 403)
  const { platforms } = (await send(settings, admin)).data
  assert.equal(platforms.length, 7)
  const change = { ...platforms.find((c) => c.platform === p), enabled: true, hours: 12 }
  assert.equal((await send(settings, admin, { changes: [change] })).status, 200)
  assert.equal((await send(settings, admin)).data.platforms.find((c) => c.platform === p).hours, 12)
  const body = { action: 'hotMonitor.claim', input: worker }
  assert.equal((await send('', admin, body)).status, 401)
  const key = process.env.VF_AUTOMATION_API_KEY
  assert.equal((await send('', '', { ...body, input: { workerId: 'another' } }, key)).status, 403)
  const { job } = (await send('', '', body, key)).data
  const receipt = {
    action: 'hotMonitor.report',
    input: { ...worker, id: job.id, result: { rows: [{ ...post, title: 'AI大模型发布 #新模型', observedAt: new Date().toISOString() }] } },
  }
  assert.equal((await send('', member, receipt)).status, 401)
  assert.equal((await send('', '', receipt, key)).data.inserted, 1)
  const ranks = await send('?hotMonitor&platform=bilibili', member)
  assert.equal(ranks.data.works.length, 1)
  assert.equal(ranks.data.authors.length, 0)
  assert.equal(ranks.data.topics.length, 1)
  assert.ok(!JSON.stringify(ranks).includes(key))
  const news = await send('?hotMonitor&view=board&platform=bilibili&category=AI资讯', member)
  assert.equal(news.status, 200)
  assert.deepEqual(news.data.works[0].typeTags, ['AI资讯'])
  assert.equal((await send('?hotMonitor&platform=bilibili&category=AI内容', member)).data.works.length, 0)
  assert.equal((await send('?hotMonitor&platform=bilibili&category=无效分类', member)).status, 400)
  const mute = { mute: { platform: p, authorId: post.authorId } }
  assert.equal((await send(settings, member, mute)).status, 403)
  assert.equal((await send(settings, admin, mute)).status, 200)
  assert.equal((await send('?hotMonitor&platform=bilibili', member)).data.works.length, 0)
  const muted = (await send(settings, admin)).data.platforms.find(c => c.platform === p)
  assert.equal(muted.muted[0].authorId, post.authorId)
  const restore = { changes: [{ ...muted, unmute: [post.authorId] }] }
  assert.equal((await send(settings, member, restore)).status, 403)
  assert.equal((await send(settings, admin, restore)).status, 200)
  assert.equal((await send('?hotMonitor&platform=bilibili', member)).data.works.length, 1)
})
test('授权后台日终数必须是已核实账号，同日冲突回滚，网页读数不能伪装日终', (t) => {
  const { m, update } = setup(t)
  update({ following: '1234', closing: '2026-12-30 1234 500\n2027-01-01 1234 460' })
  assert.equal(m.read(p).authors[0].gain, -40)
  assert.throws(() => update({ closing: '2027-01-01 1234 461' }), { status: 409 })
  assert.throws(() => update({ closing: '2027-01-01 5678 0' }), { status: 400 })
  assert.throws(() => update({ closing: '2027-01-02 1234 0' }), { status: 400 })
  assert.equal(m.read(p).authors[0].gain, -40)
  m.close()
})
test('搜索未带编号时仅将主页交由小号核实，不能凭昵称关联旧读数', (t) => {
  const { m } = setup(t)
  const cfg = m.settings().platforms.find((x) => x.platform === 'x')
  m.save({ changes: [{ ...cfg, enabled: true }] })
  const profileUrl = 'https://x.com/test_author'
  const row = {
    author: '同名',
    url: profileUrl + '/status/1234567890123456789',
    postId: '1234567890123456789',
    profileUrl,
    observedAt: post.observedAt,
  }
  m.report({ ...worker, id: m.claim(worker).id, result: { rows: [row] } })
  const job = m.claim(worker)
  assert.equal(job.targets[0].authorId, '')
  assert.equal(job.targets[0].profileUrl, profileUrl)
  assert.equal(m.read('x').authors.length, 0)
  m.report({
    ...worker,
    id: job.id,
    result: { rows: [{ ...row, postId: '', authorId: '456', followers: 50, precision: 'exact' }] },
  })
  assert.equal(m.read('x').authors.length, 0)
  assert.equal(m.read('x').works[0].authorId, '')
  m.close()
})
test('补录日终按统计时间排序，不能覆盖今天的主页实测',t=>{
  const {m,update,claim,report,advance}=setup(t)
  update({enabled:true,sources:['profile'],following:'1234'})
  report(claim(),[{authorId:'1234',observedAt:post.observedAt,followers:600,precision:'exact'}])
  advance(1)
  update({closing:'2027-01-01 1234 460\n2026-12-30 1234 500'})
  const author=m.read(p).authors[0]
  assert.equal(author.followers,600)
  assert.equal(author.gain,-40)
  m.close()
})
test('七平台推荐流默认关闭，已保存的旧日报来源停止调度，历史保留',async t=>{
  const {m,dir}=setup(t)
  for(const c of m.settings().platforms) {
    assert.ok(!c.enabled && !c.sources.includes('feed') && !c.stats.some(s=>s.source==='radar'))
    assert.ok(c.sources.includes('library'))
  }
  const c=m.settings().platforms.find(c=>c.platform===p)
  m.close()
  const db=new DatabaseSync(monitorFile(dir))
  db.prepare('UPDATE config SET revision=2,data=? WHERE platform=?').run(JSON.stringify({platform:p,enabled:true,sources:['radar'],hours:6,keywords:c.keywords}),p)
  db.prepare('INSERT INTO observations VALUES(?,?,?,?,?,?,?,?)').run(p,'radar','old',post.observedAt,'2027-01-02','',post.postId,JSON.stringify({...post,platform:p,source:'radar'}))
  db.close()
  const v=createMonitor({dir,now:()=>time})
  assert.equal(v.settings().platforms.find(c=>c.platform===p).enabled,false)
  await v.tick()
  assert.equal(v.claim(worker),null)
  assert.equal(v.read(p).works.length,0)
  v.close()
  const check=new DatabaseSync(monitorFile(dir),{readOnly:true})
  assert.equal(check.prepare("select count(*) n from observations where source='radar'").get().n,1)
  check.close()
})

test('最近采集沿用线上三榜数据结构，按编号关联、区分约数、未知日期和无作品账号', async t => {
  const { boardView, indexBoard } = await import('../src/hot-board-ui.js')
  const { m, update, claim, report } = setup(t)
  t.after(() => m.close())
  update({ enabled: true, following: '5678 https://space.bilibili.com/5678 无作品' })
  report(claim(), [{...post,followers:10000,precision:'exact'}, { ...post, postId: 'BV1234567891', publishedDay: '', title: '教程 #备课 #动画' }])
  const data = m.read(p, '', false, true)
  const index = indexBoard(data)
  const view = (tab, opts = {}) => boardView(data, index, tab, opts).rows
  assert.deepEqual(view('works').map(r => r.rank), [1, null])
  assert.equal(view('works')[0].item.viewsPrecision, 'rounded')
  assert.equal(view('works')[0].item.sources[0].name, '关键词搜索')
  assert.equal(view('authors', { scope: 'following' })[0].item.works.length, 0)
  assert.equal(index.byAuthor.get('bilibili:1234').works.length, 2)
  assert.equal(view('topics').every(r => !r.rank), true)
  assert.equal(new Set(index.topics.map(r => r.key)).size, 2)
  assert.equal(m.read(p, '设计教程', false, true).works.length, 0)
})
test('最近采集保留日终可比净增，未发作品仍能追踪', async t => {
  const { boardView, indexBoard } = await import('../src/hot-board-ui.js')
  const { m, update } = setup(t)
  t.after(() => m.close())
  update({ following: '1234', closing: '2026-12-30 1234 500\n2027-01-01 1234 460' })
  const data = m.read(p, '', false, true)
  const [row] = boardView(data, indexBoard(data), 'authors', {}).rows
  assert.deepEqual([row.rank, row.item.gain, row.item.startFollowers, row.item.endFollowers], [1,-40,500,460])
})

test('七站只按关键词、主页和原作派发，推荐流配置被拒绝，X 门槛可回读和轮换', t => {
  const { m, dir, claim, report, advance } = setup(t)
  for (const cfg of m.settings().platforms) {
    assert.deepEqual(cfg.sources, ['search', 'profile', 'library'])
    assert.equal(cfg.stats.some(s => s.source === 'feed'), false)
    assert.throws(() => m.save({ changes: [{ ...cfg, sources: ['feed'] }] }), { status: 400 })
  }
  const x = () => m.settings().platforms.find(v => v.platform === 'x')
  assert.equal(x().minLikes, 500)
  for (const minLikes of [-1, 4.5, null, '500']) {
    assert.throws(() => m.save({ changes: [{ ...x(), minLikes }] }), { status: 400 })
  }
  const set = minLikes => m.save({ changes: [{ ...x(), enabled: true, sources: ['search'], minLikes }] })
  set(700)
  for (const keyword of x().keywords.slice(0, 2)) {
    const job = claim()
    assert.equal(job.platform, 'x')
    assert.equal(job.keyword, keyword)
    assert.equal(job.minLikes, 700)
    report(job, [])
    advance(6)
  }
  assert.equal(m.read('x', '', false, true).minLikes, 700)
  set(0)
  m.close()
  const next = createMonitor({ dir, now: () => time + 13 * 3600000 })
  assert.equal(next.claim(worker).minLikes, 0)
  next.close()
})

test('旧推荐任务停用并保留数据，不隐式改成关键词运行', t => {
  const { m, dir } = setup(t)
  m.close()
  const db = new DatabaseSync(monitorFile(dir))
  const old = { platform: 'instagram', enabled: true, sources: ['feed'], hours: 6, keywords: [] }
  db.prepare("UPDATE config SET data=?,revision=7 WHERE platform='instagram'").run(JSON.stringify(old))
  db.exec("INSERT INTO sources(platform,source) VALUES ('instagram','feed')")
  db.prepare('INSERT INTO observations VALUES(?,?,?,?,?,?,?,?)').run('instagram','feed','p:1',post.observedAt,
    '2027-01-02','123','1',JSON.stringify({...post,platform:'instagram',source:'feed'}))
  db.close()
  const v = createMonitor({ dir, now: () => time })
  const cfg = v.settings().platforms.find(row => row.platform === 'instagram')
  assert.equal(cfg.enabled, false)
  assert.deepEqual(cfg.sources, [])
  assert.ok(cfg.keywords.length)
  assert.equal(v.claim(worker), null)
  assert.equal(v.read('instagram').works.length, 0)
  v.save({ changes: [{ ...cfg, enabled: true, sources: ['search'] }] })
  assert.equal(v.claim(worker).source, 'search')
  v.close()
  const check = new DatabaseSync(monitorFile(dir), { readOnly: true })
  assert.equal(check.prepare("SELECT count(*) n FROM observations WHERE source='feed'").get().n, 1)
  check.close()
})

test('按平台和稳定编号屏蔽，跟踪停止、榜单隐藏、恢复不丢历史', t => {
  const { m, dir, config, update, report, claim } = setup(t)
  update({ enabled: true, following: '1234' })
  report(claim(), [post, {...post, observedAt: new Date(time - 1000).toISOString(), authorId: ''}])
  const stale = config()
  assert.throws(() => m.save({mute: {platform:p,authorId:'99999'}}), {status:404})
  m.save({ mute: { platform: p, authorId: '1234' } })
  assert.throws(() => m.save({changes:[stale]}), {status:409})
  assert.equal(claim(), null)
  for (const kind of ['authors','works','topics']) assert.equal(m.read(p)[kind].length, 0)
  assert.equal(m.read(p, '', false, true).works.length, 0)
  assert.equal(config().followed.length, 1)
  const x = m.settings().platforms.find(c => c.platform === 'x')
  m.save({changes:[{...x, following:'1234 https://x.com/testname 同名'}]})
  assert.equal(m.read('x').authors.length, 1)
  m.close()
  const other = createMonitor({ dir, now: () => time })
  const row = other.settings().platforms.find(c => c.platform === p)
  assert.deepEqual(row.muted.map(v => ({...v})), [{authorId:'1234',author:'同名'}])
  assert.equal(other.read(p).works.length, 0)
  other.save({changes:[{...row, unmute:['1234']}]})
  assert.equal(other.read(p).works.length, 1)
  assert.equal(other.claim(worker).targets[0].authorId,'1234')
  other.close()
})

test('离线导入实测观测，保留原时刻，拒绝推荐和日终来源，重复不增', t => {
  const { m, config } = setup(t)
  const sample = { ...post, platform:p, source:'search', observedAt:'2026-12-30T03:00:00Z', publishedDay:'2026-12-29' }
  const input = [sample, {...sample,source:'closing'}, {...sample,source:'feed'}, {...sample,observedAt:'2027-02-01T00:00:00Z'}]
  assert.deepEqual(m.importHistory(input), {received:1,inserted:1})
  assert.deepEqual(m.importHistory(input), {received:1,inserted:0})
  assert.equal(m.read(p).updatedAt,'2026-12-30T03:00:00.000Z')
  assert.ok(!config().enabled && config().stats.every(s => !s.last))
  assert.equal(m.read(p).works[0].url.includes('token'), false)
  m.importHistory([{...sample, postId:'estimated', publishedDayEstimated:true}])
  assert.equal(m.read(p).works.find(w => w.postId==='estimated').publishedDay, '')
  m.close()
})
