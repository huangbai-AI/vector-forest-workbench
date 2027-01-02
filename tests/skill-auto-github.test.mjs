import './team-fixture.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('已绑定 Skill 直接只读同步 GitHub 到本机', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vf-auto-sync-'))
  const local = join(dir, 'local')
  Object.assign(process.env, {
    VERCEL: '0', WORKBENCH_DATA: dir, WORKBENCH_SKIP_AI_CLI: '1', WORKBENCH_DISABLE_BUILTIN_SKILLS: '1',
    WORKBENCH_LOCAL_SKILLS_DIR: local, WORKBENCH_LOCAL_GEMINI_SKILLS_DIR: join(dir, 'gemini'),
    VF_OPS_ADMIN_EMAILS: 'member1@example.org', GITHUB_TOKEN: 'mock-team-token', WORKBENCH_TEST_GITHUB_ORIGIN: '',
  })
  const { api } = await import('../server.mjs')
  const { createZipBuffer, computeGitBlobSha1, parseZipBuffer, inspectSkillEntries } = await import('../skills.mjs')
  const { readJson, writeJson } = await import('../storage.mjs')
  const server = createServer(api)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const endpoint = `http://127.0.0.1:${server.address().port}/api/workbench`
  const realFetch = globalThis.fetch
  t.after(async () => {
    globalThis.fetch = realFetch
    await new Promise(resolve => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  })
  const archive = (prefix, md) => createZipBuffer([
    { path: prefix + 'SKILL.md', data: Buffer.from(md) },
    { path: prefix + 'scripts/demo.sh', data: Buffer.from('echo ok') },
  ])
  const githubUrl = 'https://github.com/example/team'
  const sha1 = 'a'.repeat(40)
  const sha2 = 'b'.repeat(40)
  const shaPR = 'c'.repeat(40)
  let current = sha1
  let offline = false
  const doc = sha => sha === sha1 ? '# GitHub v1' : '# GitHub v2'
  const calls = []
  const root = 'https://api.github.com/repos/example/team'
  globalThis.fetch = async (url, { method = 'GET', body } = {}) => {
    calls.push({ url, method, body: body && JSON.parse(body) })
    if (offline) return Response.json({}, { status: 503 })
    if (url === githubUrl + '.git/info/refs?service=git-upload-pack') {
      return new Response(`001e# service=git-upload-pack\n00000060${current} HEAD\0symref=HEAD:refs/heads/stable\n003f${current} refs/heads/stable\n0040${shaPR} refs/heads/vf-skill/pending\n0000`)
    }
    if (url === 'https://codeload.github.com/example/team/zip/' + current) {
      return new Response(archive('team-source/', doc(current)))
    }
    if (url === 'https://codeload.github.com/example/mono/zip/' + sha2) {
      return new Response(archive('repo-source/packages/demo/', '# 子目录版'))
    }
    const mono = 'https://api.github.com/repos/example/mono'
    if (url === mono + '/git/matching-refs/heads/') {
      return Response.json([{ ref: 'refs/heads/release/v1', object: { sha: sha2 } }])
    }
    if (url === root) return Response.json({ default_branch: 'stable' })
    if (url === root + '/git/ref/heads/stable') return Response.json({ object: { sha: current } })
    if (url === root + '/git/commits/' + current) return Response.json({ tree: { sha: 'baseTree' } })
    if (url === root + '/git/trees/baseTree?recursive=1') {
      return Response.json({ tree: [{ path: 'SKILL.md', type: 'blob', mode: '100644', sha: computeGitBlobSha1(doc(current)) }] })
    }
    if (url === root + '/git/blobs') return Response.json({ sha: 'blob' })
    if (url === root + '/git/trees') return Response.json({ sha: 'newTree' })
    if (url === root + '/git/commits') return Response.json({ sha: 'newCommit' })
    if (url === root + '/git/refs') return Response.json({ ref: JSON.parse(body).ref })
    if (url === root + '/pulls') return Response.json({ number: 1 })
    return Response.json({}, { status: 404 })
  }
  const fetchApi = (cookie, query, options = {}) => realFetch(endpoint + query, {
    ...options, headers: { cookie, 'Content-Type': 'application/json' },
  })
  const post = (cookie, action, input) => fetchApi(cookie, '', { method: 'POST', body: JSON.stringify({ action, input }) })
  async function login(n) {
    const r = await post('', 'account.signIn', { email: `member${n}@example.org`, password: 'member-test-pass' })
    return { cookie: r.headers.get('set-cookie').split(';')[0], user: (await r.json()).user }
  }
  const { cookie: admin } = await login(1)
  const { cookie: member, user } = await login(2)
  const denied = await login(3)
  const role = await (await post(admin, 'account.saveRole', { name: '无技能库', visibleModules: ['overview'] })).json()
  await post(admin, 'account.assignRole', { accountId: denied.user.id, roleId: role.role.id })

  const stage = async (cookie, content) => (await (await fetchApi(cookie, '?skillPackage=1&name=demo.zip', {
    method: 'PUT', body: archive('demo/', content),
  })).json()).packageToken
  const { saved } = await (await post(admin, 'skills.save', {
    name: '测试自动同步', packageToken: await stage(admin, '# 团队版'),
  })).json()
  const { id, slug, contentHash: teamHash, updatedAt } = saved
  const { data, etag } = await readJson('skills.json', undefined, true)
  data.items[0].githubUrl = githubUrl
  data.items[0].githubCommit = ''
  const sample = { ...data.items[0], contentHash: '', githubCommit: '' }
  data.items.push(
    { ...sample, id: 'demo-mono', slug: 'demo-mono', githubUrl: 'https://github.com/example/mono/tree/release/v1/packages/demo' },
    { ...sample, id: 'demo-none', slug: 'demo-none', githubUrl: '' },
    { ...sample, id: 'demo-pending', slug: 'demo-pending', githubUrl: githubUrl + '/tree/vf-skill/pending' },
  )
  await writeJson('skills.json', data, etag)
  const original = (await readJson('skills.json')).data
  const teamZip = await readFile(join(dir, 'skill-packages', id + '.zip'))
  const check = '?skillGithubVersion=' + id
  const download = hash => '?skillDownload=' + id + '&githubVersion=' + hash
  const sync = (githubVersion, guard = {}) => post(member, 'skills.localBridge', {
    op: 'syncById', id, slug, githubVersion, expectedVersionHash: githubVersion, ...guard,
  })
  const localDoc = join(local, slug, 'SKILL.md')
  const zipRequests = () => calls.filter(c => c.url.startsWith('https://codeload.'))
  let first
  await t.test('按会话返回账号，游客及无模块权限成员不可读，未绑定与任意地址都不能下载', async () => {
    const summary = await (await fetchApi(member, '?skills=1&summary=1&autoSync=1')).json()
    assert.equal(summary.accountId, user.id)
    const again = await (await fetchApi(member, '?skills=1&summary=1&autoSync=1&sinceRevision=' + summary.revision)).json()
    assert.equal(again.accountId, user.id)
    assert.equal(again.unchanged, true)
    assert.equal((await fetchApi('', check)).status, 401)
    assert.equal((await fetchApi(denied.cookie, check)).status, 403)
    assert.equal((await fetchApi(member, '?skillGithubVersion=demo-none')).status, 409)
    assert.equal((await fetchApi(member, '?skillGithubVersion=https://github.com/example/other')).status, 404)
    assert.equal((await fetchApi(member, download(''))).status, 409)
    assert.equal(calls.length, 0)
  })
  await t.test('并发查询合并且只读正式默认分支，团队无提交号仍使用 GitHub 版', async () => {
    const reads = await Promise.all([admin, member, member].map(async c => (await fetchApi(c, check)).json()))
    first = reads[0].contentHash
    const expected = inspectSkillEntries(parseZipBuffer(archive('team-source/', doc(sha1)))).contentHash
    assert.notEqual(first, teamHash)
    for (const read of reads) assert.deepEqual(read, { id, githubUrl, contentHash: expected, fileCount: 2, githubCommit: sha1.slice(0, 7), teamHash })
    await fetchApi(member, check)
    assert.equal(calls.length, 2)
    assert.equal(zipRequests().length, 1)
    assert.equal((await fetchApi(member, '?skillGithubVersion=demo-pending')).status, 409)
    assert.equal(zipRequests().length, 1)
  })
  await t.test('按哈希获取详情、下载、安装均复用原包，团队版本保持不变', async () => {
    const detail = await (await fetchApi(member, '?skillDetail=' + id + '&githubVersion=' + first)).json()
    assert.equal(detail.item.skillMarkdown, doc(sha1))
    assert.equal(detail.item.updatedAt, updatedAt)
    assert.equal(detail.item.githubVersion, first)
    assert.equal(detail.item.contentHash, first)
    assert.equal(detail.item.githubCommit, sha1.slice(0, 7))
    assert.deepEqual(detail.item.files, ['SKILL.md', 'scripts/demo.sh'])
    for (const method of ['GET', 'HEAD']) {
      const file = await fetchApi(admin, download(first), { method })
      assert.equal(file.status, 200)
      assert.equal(file.headers.get('x-skill-version'), first)
      const bytes = Buffer.from(await file.arrayBuffer())
      if (method === 'GET') {
        const entries = parseZipBuffer(bytes)
        assert.equal(entries[0].path, slug + '/SKILL.md')
        assert.equal(inspectSkillEntries(entries).contentHash, first)
      } else assert.equal(bytes.length, 0)
    }
    assert.equal((await sync(first, { expectedLocalHash: '' })).status, 200)
    assert.equal(await readFile(localDoc, 'utf8'), doc(sha1))
    assert.equal(zipRequests().length, 1)
    assert.deepEqual((await readJson('skills.json')).data, original)
  })
  await t.test('分支更新、断网和本地编辑时停止写入，不改用团队包，恢复后能同步', async () => {
    current = sha2
    assert.equal((await fetchApi(member, download(first))).status, 409)
    assert.equal((await sync(first, { expectedLocalHash: first })).status, 409)
    assert.equal(await readFile(localDoc, 'utf8'), doc(sha1))
    const next = (await (await fetchApi(member, check)).json()).contentHash
    assert.notEqual(next, first)
    offline = true
    assert.equal((await fetchApi(member, download(next))).status, 502)
    assert.equal((await sync(next, { expectedLocalHash: first })).status, 502)
    assert.equal(await readFile(localDoc, 'utf8'), doc(sha1))
    offline = false
    await writeFile(localDoc, '# 本机稿')
    assert.equal((await sync(next, { expectedLocalHash: first, baseHash: first })).status, 409)
    assert.equal(await readFile(localDoc, 'utf8'), '# 本机稿')
    await writeFile(localDoc, doc(sha1))
    assert.equal((await sync(next, { expectedLocalHash: first, baseHash: first })).status, 200)
    assert.equal(await readFile(localDoc, 'utf8'), doc(sha2))
    assert.deepEqual((await readJson('skills.json')).data, original)
    assert.deepEqual(await readFile(join(dir, 'skill-packages', id + '.zip')), teamZip)
  })
  await t.test('支持带斜杠的绑定分支与子目录，无团队包也可查到真实版本', async () => {
    const res = await fetchApi(member, '?skillGithubVersion=demo-mono')
    const version = await res.json()
    assert.equal(res.status, 200, version.error)
    assert.equal(version.teamHash, '')
    assert.equal(version.contentHash, inspectSkillEntries(parseZipBuffer(archive('demo/', '# 子目录版'))).contentHash)
    assert.ok(calls.every(c => c.method === 'GET'))
  })
  await t.test('以实际安装的 GitHub 版提 PR，拦截仓库或团队变更，提交后不改团队版', async () => {
    const next = (await (await fetchApi(member, check)).json()).contentHash
    const input = { id, githubVersion: next, baseHash: next, expectedUpdatedAt: updatedAt, packageToken: await stage(member, '# 我的新稿') }
    for (const variation of [{ expectedUpdatedAt: 'old' }, { githubVersion: first, baseHash: first }, { baseHash: teamHash }]) {
      assert.equal((await post(member, 'skills.createPR', { ...input, ...variation })).status, 409)
    }
    assert.ok(calls.every(c => c.method === 'GET'))
    const pr = await post(member, 'skills.createPR', input)
    const response = await pr.json()
    assert.equal(pr.status, 200, response.error)
    assert.equal(response.openPr.number, 1)
    assert.equal(calls.at(-1).body.base, 'stable')
    const record = (await readJson('skills.json')).data.items.find(item => item.id === id)
    assert.equal(record.contentHash, teamHash)
    assert.equal(record.updatedAt, updatedAt)
    assert.equal(record.skillMarkdown, '# 团队版')
  })
})
