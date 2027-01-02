import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('合作同步读取、核对与回写', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-timeline-'))
  const email = 'timeline@vf.test'
  const password = 'timeline-pass-2027'
  const env = {
    WORKBENCH_DATA: directory, VERCEL: '0', FEISHU_APP_ID: 'mock', FEISHU_APP_SECRET: 'mock', FEISHU_DOC_HOST:'team.feishu.cn',
    WORKBENCH_TEAM_ACCOUNTS: JSON.stringify([[email, '排期测试员', password, 'admin']]),
  }
  const previous = { ...process.env }
  Object.assign(process.env, env)
  let server
  t.after(async () => {
    if (server?.listening) await new Promise(resolve => server.close(resolve))
    for (const key of Object.keys(env)) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
    await rm(directory, { recursive: true, force: true })
  })
  const { cooperationPreview, readSchedule } = await import('../studio-cooperation.mjs')
  const { api } = await import('../server.mjs')
  server = createServer(api)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const endpoint = `http://127.0.0.1:${server.address().port}/api/workbench`
  let cookie = ''
  let revision
  async function request(action, input, id, expected = 200) {
    const res = await fetch(endpoint, {
      headers: { cookie, 'Content-Type': 'application/json' },
      ...(action && { method: 'POST', body: JSON.stringify({ action, input, id, revision }) }),
    })
    const data = await res.json()
    assert.equal(res.status, expected, `${action || '读取项目'} ${data.error || res.status}`)
    cookie = res.headers.get('set-cookie')?.split(';')[0] || cookie
    revision = data.revision ?? revision
    return data
  }
  const original = globalThis.fetch
  const link = 'https://team.feishu.cn/docx/InternalDoc'
  let title = '短视频项目', writes = 0
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === endpoint) return original(url, options)
    const { hostname, pathname } = new URL(url)
    assert.equal(hostname, 'open.feishu.cn')
    if (pathname.includes('/auth/')) return Response.json({ code:0, tenant_access_token:'mock' })
    assert.ok(pathname.includes('/InternalDoc'))
    if (pathname.endsWith('raw_content')) return Response.json({ code:0, data:{ content:'1.9发布 1.8初稿' } })
    if (options.method === 'PATCH') {
      writes++
      assert.equal(pathname,'/open-apis/drive/v1/files/InternalDoc')
      assert.equal(new URL(url).search,'?type=docx')
      title = JSON.parse(options.body).new_title
    }
    return Response.json({ code:0, data:{ document:{ title, revision_id:writes+1 } } })
  })
  await request('account.signIn', { email, password })
  await request()
  const created = await request('project.save', {
    name:'测试合作', category:'设计类', month:'2027-01', status:'未排期', link,
    note:'1.2大纲', platforms:[], ownerIds:[],
  })
  const projectId = created.projects.at(-1).id
  const project = ws => ws.projects.find(p => p.id === projectId)
  const preview = () => request('cooperation.preview', { projectId })
  const deal = await request('deals.save', { client:'测试品牌', feedback:'脚本：1月5日上午', briefLink:'https://team.feishu.cn/docx/ClientDoc' })
  await request('deals.promote', { dealId:deal.deal.id, existingProjectId:projectId, briefMode:'keep' })

  await t.test('有效日期、跨年、半天和互相冲突的来源', async () => {
    const entries = readSchedule('1.9发布 1.8初稿 1.5脚本 1.2大纲；12月27号上午交大纲；作废1.7发布；脚本2月30号', '2027-01')
    assert.deepEqual(entries.map(e => e.date), ['2027-01-09','2027-01-08','2027-01-05','2027-01-02','2026-12-27'])
    assert.equal(entries[4].period,'am')
    const p = { ...project(created), link, note:'脚本1.3，大纲1.2' }
    const row = await cooperationPreview(p, [{kind:'大纲审核',end:'2027-01-01'}], { feedback:'1.6脚本',briefLink:link })
    assert.equal(row.link,'')
    assert.ok(row.warnings.some(w => w.includes('脚本')))
    assert.equal(row.changes.length,1)
    assert.equal(row.changes[0].selected,false)
  })

  await t.test('项目、商单和飞书合并预览不写入，确认补齐四节点，旧预览不能覆盖', async () => {
    const row = await preview()
    assert.equal(row.title,title)
    assert.equal(writes,0)
    assert.equal(row.auto,false)
    assert.deepEqual(row.changes.map(x => x.source), ['发布排期','最早节点推算','项目备注','商单','飞书','飞书'])
    const input = { projectId, version:row.version, changes:row.changes.filter(x => x.selected), auto:true }
    assert.deepEqual((await request('cooperation.apply', input)).warnings,[])
    assert.equal(title,'💡 短视频项目')
    await request('cooperation.apply', input, undefined,409)
    const ws = await request()
    assert.equal(project(ws).start,'2027-01-02')
    assert.equal(project(ws).end,'2027-01-09')
    assert.equal(ws.stages.find(s => s.kind === '脚本审核').endPeriod,'am')
    assert.equal(ws.stages.filter(s => s.kind === '视频初稿').length,1)
    assert.deepEqual((await preview()).changes,[])
    assert.equal(writes,1)
  })

  await t.test('阶段推进时项目状态不变也同步标题，同阶段改日期不重复写入', async () => {
    for (const [kind,icon] of [['大纲审核','📝'],['脚本审核','🎞️'],['视频初稿','📦']]) {
      const ws = await request()
      const stage = ws.stages.find(s => s.kind === kind)
      await request('stage.save',{...stage, status:'已完成'},stage.id)
      assert.equal(title,icon+' 短视频项目')
      const row = await preview()
      assert.equal(row.icons[row.status],icon)
    }
    const stage = (await request()).stages.find(s => s.kind === '视频初稿')
    await request('stage.save',{...stage, endTime:'15:20'},stage.id)
    assert.equal(writes,4)
  })

  await t.test('已完成、已发布按状态替换图标，关闭联动后停止写入', async () => {
    for (const [status,icon] of [['已完成','📦'],['已发布','✅']]) {
      const ws = await request('project.save',{ ...project(await request()),status },projectId)
      assert.equal(ws.titleWarning,undefined)
      assert.equal(title,icon+' 短视频项目')
    }
    const row = await preview()
    await request('cooperation.apply',{projectId, version:row.version, changes:[], auto:false})
    await request('project.save',{ ...project(await request()),status:'进行中' },projectId)
    for (const kind of ['大纲审核','脚本审核','视频初稿']) {
      const stage = (await request()).stages.find(s => s.kind === kind)
      await request('stage.save',{...stage,status:'未开始'},stage.id)
    }
    assert.equal(writes,5)
  })

  await t.test('多个越界节点一次列出，未确认不落库', async () => {
    const row = await preview()
    const input = {projectId, version:row.version,changes:['大纲审核','脚本审核'].map(kind => ({kind,date:'2027-01-10',period:'pm'}))}
    const result = await request('cooperation.apply',input,undefined,409)
    assert.equal(result.scheduleImpact.outOfRangeStages.length,2)
    assert.equal((await preview()).version,row.version)
    await request('cooperation.apply',{...input,confirmScheduleImpact:true})
    assert.equal((await request()).stages.filter(s => s.end === '2027-01-10').length,2)
  })
})
