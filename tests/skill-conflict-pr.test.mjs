import './team-fixture.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('双向修改的 Skill 从本机上次同步的 GitHub 版本提 PR', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vf-skill-conflict-pr-'))
  Object.assign(process.env, {
    VERCEL: '0', WORKBENCH_DATA: dir, WORKBENCH_SKIP_AI_CLI: '1', WORKBENCH_DISABLE_BUILTIN_SKILLS: '1',
    WORKBENCH_LOCAL_SKILLS_DIR: join(dir, 'local'), WORKBENCH_LOCAL_GEMINI_SKILLS_DIR: join(dir, 'gemini'),
    VF_OPS_ADMIN_EMAILS: 'member1@example.org', GITHUB_TOKEN: 'mock-team-token', WORKBENCH_TEST_GITHUB_ORIGIN: '',
  })
  const { api } = await import('../server.mjs')
  const { computeGitBlobSha1, createZipBuffer, inspectSkillEntries } = await import('../skills.mjs')
  const { readJson, writeJson } = await import('../storage.mjs')
  const server = createServer(api)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const endpoint = 'http://127.0.0.1:' + server.address().port + '/api/workbench'
  const realFetch = globalThis.fetch
  t.after(async () => {
    globalThis.fetch = realFetch
    await new Promise(resolve => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  })
  const entries = (files, prefix = '') => Object.entries(files).map(([name, value]) => ({
    path: prefix + name, data: Buffer.from(value),
  }))
  const base = { 'SKILL.md': '# 共同版本', 'keep.txt': '原内容', 'old.txt': '待删除' }
  const local = { 'SKILL.md': '# 本机改写', 'keep.txt': '原内容', 'new.txt': '本机新增', '.env': '过滤' }
  const online = { ...base, 'SKILL.md': '# 线上改写', 'keep.txt': '线上改写', 'remote.txt': '线上新增' }
  const ancestor = 'a'.repeat(40)
  const middle = 'b'.repeat(40)
  const tip = 'c'.repeat(40)
  const root = 'https://api.github.com/repos/example/team'
  const archive = 'https://codeload.github.com/example/team/zip/'
  const calls = []
  let branchTip = tip
  let moved = false
  let history = [tip, middle, ancestor]
  globalThis.fetch = async (url, { method = 'GET', body } = {}) => {
    const path = url.startsWith(root) ? url.slice(root.length) : url
    calls.push({ path, method, body: body && JSON.parse(body) })
    if (!path) return Response.json({ default_branch: 'main' })
    if (path === '/git/matching-refs/heads/') return Response.json([{ ref: 'refs/heads/release/next', object: { sha: tip } }])
    if (path === '/git/ref/heads/release/next') return Response.json({ object: { sha: branchTip } })
    if (path.startsWith('/commits?')) return Response.json(history.map(sha => ({ sha })))
    if (url.startsWith(archive)) {
      const sha = url.slice(archive.length)
      if (sha === ancestor && moved) branchTip = 'd'.repeat(40)
      const files = sha === ancestor ? base : sha === tip ? online : { ...base, 'keep.txt': '非基准' }
      return new Response(createZipBuffer([
        ...entries(files, 'team-source/tools/demo/'), ...entries({ 'SKILL.md': '# 其他技能' }, 'team-source/other/'),
      ]))
    }
    if (path === '/git/commits/' + ancestor) return Response.json({ tree: { sha: 'baseTree' } })
    if (path === '/git/commits/' + tip) return Response.json({ tree: { sha: 'tipTree' } })
    if (path.startsWith('/git/trees/')) {
      const files = path === '/git/trees/baseTree?recursive=1' ? base : online
      return Response.json({ tree: entries(files, 'tools/demo/').map(({ path, data }) => ({
        path, type: 'blob', mode: '100644', sha: computeGitBlobSha1(data),
      })) })
    }
    if (path === '/git/blobs') return Response.json({ sha: computeGitBlobSha1(Buffer.from(JSON.parse(body).content, 'base64')) })
    if (path === '/git/trees') return Response.json({ sha: 'newTree' })
    if (path === '/git/commits') return Response.json({ sha: 'newCommit' })
    if (path === '/git/refs') return Response.json({ ref: JSON.parse(body).ref })
    if (path === '/pulls') return Response.json({ number: 41 })
    return Response.json({}, { status: 404 })
  }
  async function post(cookie, action, input) {
    const res = await realFetch(endpoint, {
      method: 'POST', headers: { cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ action, input }),
    })
    return { status: res.status, data: await res.json(), cookie: res.headers.get('set-cookie')?.split(';')[0] }
  }
  async function stage(cookie, files) {
    const res = await realFetch(endpoint + '?skillPackage=1&name=demo.zip', {
      method: 'PUT', headers: { cookie }, body: createZipBuffer(entries(files, 'demo/')),
    })
    assert.equal(res.status, 201)
    return (await res.json()).packageToken
  }
  const login = n => post('', 'account.signIn', { email: 'member' + n + '@example.org', password: 'member-test-pass' })
  const { cookie: admin } = await login(1)
  const { cookie: member } = await login(2)
  const saved = await post(admin, 'skills.save', { name: '示例', packageToken: await stage(admin, { 'SKILL.md': '# 团队旧版' }) })
  const { id, updatedAt, contentHash } = saved.data.saved
  const { data, etag } = await readJson('skills.json', undefined, true)
  data.items[0].githubUrl = 'https://github.com/example/team/tree/release/next/tools/demo'
  await writeJson('skills.json', data, etag)
  const baseHash = inspectSkillEntries(entries(online)).contentHash
  const input = {
    id, expectedUpdatedAt: updatedAt, baseHash, githubVersion: baseHash, localBaseHash: inspectSkillEntries(entries(base)).contentHash,
    packageToken: await stage(member, local), githubUrl: 'https://github.com/other/repo', branch: 'main', sha: 'f'.repeat(40),
  }
  const submit = extra => post(member, 'skills.createPR', { ...input, ...extra })
  const writes = () => calls.filter(c => c.method !== 'GET')
  await t.test('拦截无效本机基准、过期页面、过期仓库版本，不查历史', async () => {
    assert.equal((await submit({ localBaseHash: '../unbound' })).status, 400)
    for (const extra of [{ expectedUpdatedAt: '过期' }, { baseHash: contentHash }, { githubVersion: contentHash, baseHash: contentHash }]) {
      const result = await submit(extra)
      assert.equal(result.status, 409)
      assert.equal(result.data.code, undefined)
    }
    assert.ok(!calls.some(c => c.path.startsWith('/commits?')))
    assert.equal(writes().length, 0)
  })
  await t.test('历史有限，找不到基准时原样返回错误码，临时包仍可用', async () => {
    calls.length = 0
    history = [tip, ...'01234'.split('').map(n => n.repeat(40)), ancestor]
    const missing = await submit()
    assert.equal(missing.status, 409)
    assert.equal(missing.data.code, 'SKILL_BASE_UNAVAILABLE')
    assert.deepEqual(calls.filter(c => c.path.startsWith('/commits?')).map(c => c.path),
      ['/commits?sha=' + tip + '&per_page=6&path=tools%2Fdemo'])
    assert.equal(calls.filter(c => c.path.startsWith(archive)).length, 5)
    assert.equal(writes().length, 0)
    history = [tip, middle, ancestor]
  })
  await t.test('核对期间分支变化、无本机改动、工作流或密钥均不写仓库', async () => {
    moved = true
    const stale = await submit()
    assert.equal(stale.status, 409)
    assert.equal(stale.data.code, undefined)
    moved = false
    branchTip = tip
    for (const [files, status] of [[base, 409], [{ ...local, '.github/workflows/test.yml': 'CI' }, 422],
      [{ ...local, 'doc.txt': '-----BEGIN PRIVATE KEY-----' }, 422]]) {
      const result = await submit({ packageToken: await stage(member, files) })
      assert.equal(result.status, status)
    }
    assert.equal(writes().length, 0)
  })
  await t.test('同一文件双方改动交 GitHub 审核，线上新增和单方改动均不进入提交', async () => {
    calls.length = 0
    const result = await submit()
    assert.equal(result.status, 200, result.data.error)
    assert.equal(result.data.openPr.number, 41)
    assert.deepEqual(calls.filter(c => c.path.startsWith(archive)).map(c => c.path), [archive + middle, archive + ancestor])
    assert.deepEqual(writes().map(c => c.path), ['/git/blobs', '/git/blobs', '/git/trees', '/git/commits', '/git/refs', '/pulls'])
    assert.ok(writes().every(c => c.method === 'POST'))
    const [, , tree, commit, ref, pr] = writes()
    assert.equal(tree.body.base_tree, 'baseTree')
    assert.deepEqual(tree.body.tree.map(c => c.path).sort(), ['tools/demo/SKILL.md', 'tools/demo/new.txt', 'tools/demo/old.txt'])
    assert.equal(tree.body.tree.find(c => c.path.endsWith('/old.txt')).sha, null)
    assert.deepEqual(commit.body.parents, [ancestor])
    assert.match(ref.body.ref, /^refs\/heads\/vf-skill\//)
    assert.equal(ref.body.ref, 'refs/heads/' + pr.body.head)
    assert.equal(pr.body.base, 'release/next')
    assert.equal((await readJson('skills.json')).data.items[0].contentHash, contentHash)
  })
  await t.test('本机基准与线上相同时走原流程', async () => {
    calls.length = 0
    const packageToken = await stage(member, { ...online, 'SKILL.md': '# 同步后的改动' })
    const result = await submit({ packageToken, localBaseHash: baseHash })
    assert.equal(result.status, 200, result.data.error)
    assert.ok(!calls.some(c => c.path.startsWith('/commits?')))
    assert.deepEqual(writes().find(c => c.path === '/git/commits').body.parents, [tip])
  })
})
