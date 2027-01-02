import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const dir = await mkdtemp(join(tmpdir(), 'studio-title-'))
Object.assign(process.env, {
  WORKBENCH_DATA: dir, VERCEL: '0', FEISHU_DOC_HOST: 'team.feishu.cn',
  FEISHU_APP_ID: 'test-title', FEISHU_APP_SECRET: 'test-secret', PATH: dir,
})
test.after(() => rm(dir, { recursive: true, force: true }))
const { syncProjectTitle, projectTitleIcon, titleWithIcon } = await import('../studio-feishu-title.mjs')
const doc = 'https://team.feishu.cn/docx/InternalDoc'
const wiki = 'https://team.feishu.cn/wiki/InternalWiki?share=1#abc'
const path = '/open-apis/docx/v1/documents/InternalDoc'

function fakeFeishu(t, { title = '原文', revision = 32, after, rejectWrite, type = 'docx', concurrent = false } = {}) {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, { method, body }) => {
    const { pathname, search } = new URL(url)
    if (pathname.includes('/auth/')) return Response.json({ code: 0, tenant_access_token: 'fake' })
    const data = body && JSON.parse(body)
    calls.push({ method, path: pathname + search, body: data })
    if (pathname.includes('/wiki/')) {
      return Response.json({ code: 0, data: { node: { obj_type: type, obj_token: 'InternalDoc', title: '旧的知识库名称' } } })
    }
    if (method === 'PATCH') {
      if (rejectWrite) return Response.json({ code: 1 }, { status: rejectWrite })
      title = after ?? data.new_title
      revision++
      return Response.json({ code: 0, data: { document_revision_id: revision } })
    }
    const result = Response.json({ code: 0, data: { document: { title, revision_id: revision } } })
    if (concurrent) revision++
    return result
  })
  return calls
}

test('知识库解析后仅更新文档标题，核对版本并回读，保留原文、空格和其他符号', async t => {
  const calls = fakeFeishu(t, { title: '⚪️  🎬【客户】原题  🚀  ' })
  const title = '💡  🎬【客户】原题  🚀  '
  const project = { link: wiki, status: '进行中', name: '不可替换原题', workflow: { steps: { brief: { link: 'https://team.feishu.cn/docx/Client' } } } }
  assert.deepEqual(await syncProjectTitle(project), { title, changed: true })
  assert.deepEqual(calls.map(c => c.method + ' ' + c.path), [
    'GET /open-apis/wiki/v2/spaces/get_node?token=InternalWiki', 'GET ' + path,
    'GET ' + path, 'PATCH /open-apis/drive/v1/files/InternalWiki?type=wiki', 'GET ' + path,
  ])
  assert.deepEqual(calls[3].body, { new_title: title })
  assert.deepEqual(await syncProjectTitle(project), { title, changed: false })
  assert.equal(calls.filter(c => c.method === 'PATCH').length, 1)
})

test('七种状态依次切换，只加一次图标，不吞掉未知符号或标题中其他图标', async t => {
  const calls = fakeFeishu(t, { title: '📌 2027 ✅ 样稿' })
  const statuses = ['未排期', '暂定', '已排期', '进行中', '已完成', '已发布', '已取消']
  const icons = ['💡', '💡', '💡', '💡', '📦', '✅', '🚫']
  for (const [i, status] of statuses.entries()) {
    assert.deepEqual(await syncProjectTitle({ link: doc, status }), {
      title: icons[i] + ' 📌 2027 ✅ 样稿', changed: icons[i] !== icons[i - 1],
    })
  }
  assert.equal(calls.filter(c => c.method === 'PATCH').length, 4)
})

test('四个节点联动，跳过隐藏阶段，保留自定义节点，发布确认才用对勾', () => {
  const p = { id:'a', status:'进行中' }
  const stages = ['大纲审核','脚本审核','视频初稿','发布／发稿','其他'].map(kind =>
    ({ kind, projectId:'a', status:'未开始', timelineVisible:true }))
  const icon = () => projectTitleIcon(p, stages)
  stages[4].status = '进行中'
  assert.equal(icon(),'💡')
  stages[0].status = '已跳过'
  assert.equal(icon(),'📝')
  stages[1].timelineVisible = false
  assert.equal(icon(),'🎞️')
  stages[2].videos = [{ review:{ status:'submitted' } }]
  assert.equal(icon(),'🎞️')
  stages[2].videos[0].review.status = 'approved'
  assert.equal(icon(),'📦')
  stages[3].status = '已完成'
  assert.equal(icon(),'✅')
  stages[3].status = '未开始'
  assert.equal(icon(),'📦')
  for (const old of ['🎞','🎞️','🟢','📅','🚀','✅']) {
    assert.equal(titleWithIcon(old+'  项目 📦','📝'),'📝  项目 📦')
  }
})

test('无内部文档、客户需求文档、域名不符、未知状态均不发起写入', async t => {
  const calls = fakeFeishu(t)
  for (const project of [
    { workflow: { steps: { brief: { link: doc } } } },
    { link: doc, workflow: { steps: { brief: { link: doc + '?src=share' } } } },
    { link: wiki, briefLink: wiki.split('?')[0] },
    { link: 'https://other.feishu.cn/docx/InternalDoc' },
    { link: 'https://team.feishu.cn/sheets/NotADoc' },
    { link: doc, status: '未知' },
  ]) await assert.rejects(syncProjectTitle({ status: '已完成', ...project }), { status: 422 })
  assert.equal(calls.length, 0)
  await assert.rejects(syncProjectTitle({ link: wiki, status: '已完成', briefLink: doc }), /客户需求/)
  assert.equal(calls.length, 1)
})

test('知识库表格不能误写', async t => {
  const calls = fakeFeishu(t, { type: 'sheet' })
  await assert.rejects(syncProjectTitle({ link: wiki, status: '已发布' }), /云文档/)
  assert.equal(calls.length, 1)
})

test('无有效版本不写入，版本冲突或编辑权限不足不降级重试，回读不一致不报成功', async t => {
  for (const [opts, message, count] of [
    [{ revision: -1 }, /版本/, 0],
    [{ concurrent: true }, /已更新/, 0],
    [{ rejectWrite: 409 }, /最新文档/, 1],
    [{ rejectWrite: 403 }, /编辑权限/, 1],
    [{ after: '同事改的标题' }, /核实/, 1],
  ]) {
    const calls = fakeFeishu(t, opts)
    await assert.rejects(syncProjectTitle({ link: doc, status: '暂定' }), message)
    assert.equal(calls.filter(c => c.method === 'PATCH').length, count)
    t.mock.restoreAll()
  }
})

test('本机未配置应用时，先检查登录再以当前用户更新文档，命令参数与原题逐字保留', async t => {
  const title = '🟡 $HOME & "项目"'
  await writeFile(join(dir, 'lark-cli'), `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
fs.appendFileSync(__dirname + '/calls', JSON.stringify(args) + '\\n')
const state = __dirname + '/state'
let data
if (args[0] === 'whoami') data = { available: true, identity: 'user' }
else if (args[2].includes('/wiki/')) data = { ok: true, data: { node: { obj_type: 'docx', obj_token: 'InternalDoc' } } }
else if (args[1] === '+update-title') {
  fs.writeFileSync(state, args[args.indexOf('--title') + 1])
  data = { ok: true, data: {} }
} else data = { ok: true, data: { document: { title: fs.existsSync(state) ? fs.readFileSync(state, 'utf8') : ${JSON.stringify(title)}, revision_id: 4 } } }
console.log(JSON.stringify(data))
`, { mode: 0o700 })
  const { FEISHU_APP_ID, FEISHU_APP_SECRET } = process.env
  t.after(() => Object.assign(process.env, { FEISHU_APP_ID, FEISHU_APP_SECRET }))
  delete process.env.FEISHU_APP_ID
  delete process.env.FEISHU_APP_SECRET
  const expected = title.replace('🟡', '💡')
  assert.deepEqual(await syncProjectTitle({ link: wiki, status: '已排期' }), { title: expected, changed: true })
  const calls = (await readFile(join(dir, 'calls'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(calls[0], ['whoami', '--as', 'user'])
  assert.deepEqual(calls.slice(1).map(args => args[1]), ['GET', 'GET', 'GET', '+update-title', 'GET'])
  assert.deepEqual(calls[4], ['drive', '+update-title', '--url', wiki, '--title', expected, '--as', 'user'])
})
