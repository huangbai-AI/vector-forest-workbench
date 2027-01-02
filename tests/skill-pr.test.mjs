import './team-fixture.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('Skill 成员 PR 权限、改动范围与状态刷新', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vf-skill-pr-'))
  Object.assign(process.env, {
    VERCEL: '0', WORKBENCH_DATA: dir, WORKBENCH_SKIP_AI_CLI: '1', WORKBENCH_DISABLE_BUILTIN_SKILLS: '1',
    VF_OPS_ADMIN_EMAILS: 'member1@example.org', GITHUB_TOKEN: 'mock-team-token', WORKBENCH_TEST_GITHUB_ORIGIN: '',
  })
  const { api } = await import('../server.mjs')
  const { createZipBuffer, computeGitBlobSha1 } = await import('../skills.mjs')
  const server = createServer(api)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const endpoint = `http://127.0.0.1:${server.address().port}/api/workbench`
  const realFetch = globalThis.fetch
  t.after(async () => {
    globalThis.fetch = realFetch
    await new Promise(resolve => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  })

  const repo = 'https://api.github.com/repos/example/team-skills'
  const calls = []
  let conflict = false
  let unavailable = false
  let denyPR = false
  let index = 40
  const closed = new Set()
  const original = { 'SKILL.md': '# 原版', 'old.txt': '原说明', 'keep.txt': '保留' }
  const local = { 'SKILL.md': '# 改动', 'scripts/tool.sh': 'echo hi', 'keep.txt': '保留', '.env': 'NEVER-UPLOAD' }
  globalThis.fetch = async (url, opts) => {
    const body = opts.body && JSON.parse(opts.body)
    const path = url.slice(repo.length)
    calls.push({ url, path, method: opts.method, body, auth: opts.headers.Authorization })
    if (!url.startsWith(repo)) return Response.json({}, { status: 403 })
    if (!path) return Response.json({ default_branch: 'main', permissions: { push: true } })
    if (path === '/git/matching-refs/heads/') return Response.json([{ ref: 'refs/heads/release/next', object: { sha: 'base' } }])
    if (path === '/git/ref/heads/release/next') return Response.json({ object: { sha: 'base' } })
    if (path === '/git/commits/base') return Response.json({ tree: { sha: 'baseTree' } })
    if (path === '/git/trees/baseTree?recursive=1') {
      const remote = {
        ...original, ...(conflict && { 'SKILL.md': '# 仓库新改动' }),
        'keep.txt': '其他人更新过的说明', 'extra.txt': '未收录文件', '.github/workflows/ci.yml': '工作流',
      }
      const tree = Object.entries(remote).map(([file, value]) => ({
        path: 'tools/demo/' + file, type: 'blob', mode: '100644', sha: computeGitBlobSha1(value),
      }))
      return Response.json({ tree: [...tree, { path: 'another/README.md', type: 'blob', mode: '100644', sha: 'unrelated' }] })
    }
    if (path === '/git/blobs') return Response.json({ sha: computeGitBlobSha1(Buffer.from(body.content, 'base64')) })
    if (path === '/git/trees') return Response.json({ sha: 'newTree' })
    if (path === '/git/commits') return Response.json({ sha: 'newCommit' })
    if (path === '/git/refs') return Response.json({ ref: body.ref })
    if (path.startsWith('/git/refs/heads/vf-skill/') && opts.method === 'DELETE') return new Response(null, { status: 204 })
    if (path === '/pulls' && denyPR) return Response.json({}, { status: 403 })
    if (path === '/pulls') return Response.json({ number: ++index })
    if (path.startsWith('/pulls/')) {
      if (unavailable) return Response.json({}, { status: 503 })
      const number = Number(path.split('/').pop())
      return Response.json({ state: closed.has(number) ? 'closed' : 'open', merged: number === 41 && closed.has(number) })
    }
    return Response.json({}, { status: 404 })
  }
  async function call(cookie, query, options = {}) {
    const result = await realFetch(endpoint + query, { ...options, headers: { cookie, 'Content-Type': 'application/json' } })
    return { status: result.status, data: await result.json(), cookie: result.headers.get('set-cookie')?.split(';')[0] }
  }
  const post = (cookie, action, input = {}) => call(cookie, '', { method: 'POST', body: JSON.stringify({ action, input }) })
  const stage = (cookie, files) => call(cookie, '?skillPackage=1&name=demo.zip', {
    method: 'PUT',
    body: createZipBuffer(Object.entries(files).map(([path, value]) => ({ path: 'demo/' + path, data: Buffer.from(value) }))),
  })
  const login = n => post('', 'account.signIn', { email: `member${n}@example.org`, password: 'member-test-pass' })
  const { cookie: admin } = await login(1)
  const { cookie: member, data: identity } = await login(2)
  async function customRole(n, name, visibleModules) {
    const user = await login(n)
    const role = await post(admin, 'account.saveRole', { name, visibleModules })
    const assign = await post(admin, 'account.assignRole', { accountId: user.data.user.id, roleId: role.data.role.id })
    assert.equal(assign.status, 200)
    return user.cookie
  }
  const ops = await customRole(3, '运营', ['overview', 'skills'])
  const restricted = await customRole(4, '未开放技能库', ['overview'])
  const saved = await post(admin, 'skills.save', {
    packageToken: (await stage(admin, original)).data.packageToken,
    name: '示例',
  })
  assert.equal(saved.status, 200, saved.data.error)
  const { id, contentHash, updatedAt } = saved.data.saved
  // 在隔离库模拟一个此前已经同步过的子目录，无须先让管理员推送。
  const { readJson, writeJson } = await import('../storage.mjs')
  const { data, etag } = await readJson('skills.json', undefined, true)
  data.items.find(item => item.id === id).githubUrl = 'https://github.com/example/team-skills/tree/release/next/tools/demo'
  await writeJson('skills.json', data, etag)
  const input = {
    id, expectedUpdatedAt: updatedAt, baseHash: contentHash, title: '改进使用说明', body: '调整命令示例',
    githubUrl: 'https://github.com/other/unrelated', branch: 'main', isSuperAdmin: true,
    packageToken: (await stage(member, local)).data.packageToken,
  }
  await t.test('普通成员、运营只能暂存和拉取，管理员不能使用其他账号的临时包', async () => {
    assert.equal((await post('', 'skills.createPR', input)).status, 401)
    assert.equal((await stage(restricted, local)).status, 403)
    assert.equal((await post(restricted, 'skills.createPR', input)).status, 403)
    for (const cookie of [member, ops]) {
      const list = await call(cookie, '?skills=1&checkGithub=1')
      assert.equal(list.data.canManage, false)
      assert.equal(list.data.githubAuth, null)
      assert.equal(list.data.items[0].openPr, null)
      for (const action of ['save', 'delete', 'restoreBuiltins', 'setGithubToken', 'checkGithub']) {
        const attempt = await post(cookie, 'skills.' + action, { ...input, pushToGithub: true, clear: true })
        assert.equal(attempt.status, 403, action)
      }
    }
    assert.equal((await post(admin, 'skills.save', { id, packageToken: input.packageToken })).status, 403)
    assert.equal((await post(ops, 'skills.createPR', input)).status, 403)
    assert.equal(calls.length, 0)
  })
  await t.test('旧基准、仓库冲突、工作流、敏感内容、无改动均不创建分支或提交', async () => {
    for (const custom of [{ baseHash: '' }, { baseHash: 'old' }, { expectedUpdatedAt: 'stale' }]) {
      assert.equal((await post(member, 'skills.createPR', { ...input, ...custom })).status, 409)
    }
    for (const [files, status] of [[original, 409], [{ ...local, '.github/workflows/x.yml': 'test' }, 422],
      [{ ...local, 'private.txt': '-----BEGIN PRIVATE KEY-----' }, 422]]) {
      const packageToken = (await stage(member, files)).data.packageToken
      assert.equal((await post(member, 'skills.createPR', { ...input, packageToken })).status, status)
    }
    assert.equal(calls.length, 0)
    conflict = true
    const result = await post(member, 'skills.createPR', input)
    conflict = false
    assert.equal(result.status, 409, result.data.error)
    assert.match(result.data.error, /SKILL.md/)
    assert.ok(calls.every(c => c.method === 'GET'))
  })
  await t.test('GitHub 拒绝创建 PR 时只清理本次临时分支，允许重试，工作台不显示假成功', async () => {
    denyPR = true
    const denied = await post(member, 'skills.createPR', input)
    denyPR = false
    assert.equal(denied.status, 422)
    assert.match(denied.data.error, /PR 读写权限/)
    const created = calls.find(c => c.path === '/git/refs').body.ref
    assert.match(created, /^refs\/heads\/vf-skill\//)
    assert.deepEqual(calls.filter(c => c.method === 'DELETE').map(c => c.path), ['/git/' + created])
    assert.equal((await call(member, '?skills=1')).data.items[0].openPr, null)
    calls.length = 0
  })
  await t.test('按仓库子目录仅提交本机差异，保留仓库其他改动，只创建临时分支且署名来自登录账号', async () => {
    const result = await post(member, 'skills.createPR', input)
    assert.equal(result.status, 200, result.data.error)
    assert.deepEqual(result.data.openPr, { number: 41, url: 'https://github.com/example/team-skills/pull/41', count: 1 })
    const writes = calls.filter(c => c.method !== 'GET')
    assert.ok(calls.every(c => c.url.startsWith(repo) && c.auth === 'Bearer mock-team-token'))
    assert.ok(writes.every(c => c.method === 'POST'))
    assert.deepEqual(writes.map(c => c.path), ['/git/blobs', '/git/blobs', '/git/trees', '/git/commits', '/git/refs', '/pulls'])
    assert.equal(writes[2].body.base_tree, 'baseTree')
    assert.deepEqual(writes[2].body.tree.map(n => n.path).sort(), ['tools/demo/SKILL.md', 'tools/demo/old.txt', 'tools/demo/scripts/tool.sh'])
    assert.equal(writes[2].body.tree.find(n => n.path.endsWith('old.txt')).sha, null)
    assert.deepEqual(writes[3].body.parents, ['base'])
    assert.equal(writes[4].body.ref, 'refs/heads/' + writes[5].body.head)
    assert.match(writes[5].body.head, /^vf-skill\//)
    assert.equal(writes[5].body.base, 'release/next')
    assert.equal(writes[5].body.title, input.title)
    assert.ok(writes[5].body.body.includes(identity.user.id))
    assert.match(writes[5].body.body, /成员乙.*\n[\s\S]*调整命令示例/)
    assert.doesNotMatch(writes[5].body.body, /example.org/)
    const detail = (await call(admin, '?skillDetail=' + id)).data.item
    assert.equal(detail.skillMarkdown, original['SKILL.md'])
    assert.equal(detail.updatedAt, updatedAt)
    assert.equal(detail.contentHash, contentHash)
    assert.deepEqual(detail.openPr, result.data.openPr)
    assert.equal((await post(member, 'skills.createPR', input)).status, 400)
  })
  await t.test('运营提第二个 PR，手动刷新、缓存、查询失败、关闭及合并后正确更新数量和版本', async () => {
    const packageToken = (await stage(ops, { ...original, 'SKILL.md': '# 运营改动' })).data.packageToken
    const second = await post(ops, 'skills.createPR', { ...input, packageToken })
    assert.equal(second.status, 200, second.data.error)
    assert.equal(second.data.openPr.count, 2)
    const refresh = async (since = '') => (await call(member, '?skills=1&summary=1&refreshPr=1&sinceRevision=' + since)).data
    const first = await refresh()
    assert.deepEqual(first.items[0].openPr, second.data.openPr)
    const count = calls.length
    assert.equal((await call(member, '?skills=1&sinceRevision=' + first.revision)).data.unchanged, true)
    assert.equal(calls.length, count)
    closed.add(42)
    unavailable = true
    assert.equal((await refresh(first.revision)).unchanged, true)
    unavailable = false
    const remaining = await refresh(first.revision)
    assert.equal(remaining.items[0].openPr.number, 41)
    assert.equal(remaining.items[0].openPr.count, 1)
    closed.add(41)
    const final = await refresh(remaining.revision)
    assert.equal(final.items[0].openPr, null)
    assert.equal(final.items[0].updatedAt, updatedAt)
    assert.equal(final.items[0].contentHash, contentHash)
  })
})
