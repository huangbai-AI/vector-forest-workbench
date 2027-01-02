import test from 'node:test'
import assert from 'node:assert/strict'
import { autoSyncEnabled, preferenceKey, runAutoSync, syncView } from '../src/skill-auto-sync.js'
import { getLocalSkillsSnapshot, refreshLocalSkills, resetRememberedSyncedHashes } from '../src/local-skills-bridge.js'

const skill = (slug, github = true) => ({
  id: slug, slug, name: slug, contentHash: 'team',
  githubUrl: github ? 'https://github.com/example/' + slug : '',
})

async function setup(t, local = {}) {
  const storage = new Map(), calls = [], writes = []
  const controller = new AbortController()
  const oldWindow = globalThis.window
  t.after(() => {
    if (oldWindow) globalThis.window = oldWindow
    else delete globalThis.window
  })
  globalThis.window = {
    localStorage: {
      getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key),
    },
    vfLocalSkills: { async invoke(request) {
      if (request.op === 'list') return { ok: true, skills: { ...local } }
      assert.equal(request.op, 'sync')
      assert.equal(request.allowOverwrite, false)
      writes.push(request.slug)
      const entry = { contentHash: request.versionHash, syncedHash: request.versionHash }
      local[request.slug] = entry
      return { ok: true, ...entry }
    } },
  }
  resetRememberedSyncedHashes()
  const remote = { hash: 'github' }
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const params = new URL(url, 'http://localhost/').searchParams
    calls.push(url)
    const id = params.get('skillGithubVersion')
    if (id) return remote.fail ? Response.error() : Response.json({
      id, githubUrl: skill(id).githubUrl, teamHash: remote.team || 'team', contentHash: remote.hash, githubCommit: 'a1234',
    })
    const version = params.get('githubVersion')
    if (version && options.method === 'HEAD') remote.beforeWrite?.()
    return new Response('zip', { headers: { 'x-skill-version': version ? remote.hash : 'team' } })
  })
  await refreshLocalSkills()
  async function run(items) {
    let last
    await runAutoSync(items, controller.signal, status => { last = status })
    return last
  }
  return { storage, controller, calls, writes, remote, run }
}

test('自动同步默认关，每个账号各自记住', async t => {
  const { storage } = await setup(t)
  assert.equal(autoSyncEnabled('a'), false)
  storage.set(preferenceKey('a'), '1')
  assert.equal(autoSyncEnabled('a'), true)
  assert.equal(autoSyncEnabled('b'), false)
  assert.equal(autoSyncEnabled(''), false)
})

test('仅安全项自动拉取，绑定项使用 GitHub 版本，关闭开关不提示降级', async t => {
  const { remote, run, calls, writes } = await setup(t, {
    safe: { contentHash: 'team', syncedHash: 'team' },
    same: { contentHash: 'github' },
    local: { contentHash: 'edit', syncedHash: 'github' },
    both: { contentHash: 'edit', syncedHash: 'team' },
    unknown: { contentHash: 'edit' },
  })
  const list = ['safe', 'same', 'local', 'both', 'unknown', 'missing'].map(slug => skill(slug))
  list.push(skill('unlinked', false))
  const result = await run(list)
  assert.equal(result.count, 3)
  assert.deepEqual([...writes].sort(), ['missing','safe','unlinked'])
  assert.equal(calls.some(url => url.includes('skillGithubVersion=unlinked')), false)
  assert.equal(calls.some(url => url.includes('skillDownload=safe&githubVersion=github')), true)
  assert.equal(syncView(list, false, {}, getLocalSkillsSnapshot())[0].contentHash, 'github')
  assert.equal((await run(list)).count, 0)
  remote.hash = 'second'
  assert.equal((await run([list[0]])).count, 1)
  assert.equal(getLocalSkillsSnapshot().skills.safe.contentHash, 'second')
  assert.equal(syncView([skill('safe', false)], false, {}, getLocalSkillsSnapshot())[0].contentHash, 'team')
})

test('GitHub 失败或换绑不回退旧包，恢复后自动拉取', async t => {
  const { remote, writes, run } = await setup(t)
  remote.fail = true
  const list = [skill('example')]
  const result = await run(list)
  assert.deepEqual(result.failures, ['example'])
  assert.equal(syncView(list, true, result, getLocalSkillsSnapshot())[0].githubPending, true)
  remote.fail = false
  remote.team = 'changed'
  assert.deepEqual((await run(list)).failures, ['example'])
  assert.deepEqual(writes, [])
  remote.team = 'team'
  assert.equal((await run(list)).count, 1)
})

test('下载中关闭或退出不会继续提交安装队列', async t => {
  const { remote, controller, writes, run } = await setup(t)
  remote.beforeWrite = () => controller.abort()
  await run([skill('first'),skill('second')])
  assert.deepEqual(writes, [])
})
