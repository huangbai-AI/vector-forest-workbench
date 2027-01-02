import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  compareSkillWithLocal, resetRememberedSyncedHashes, syncSkillToLocal,
} from '../src/local-skills-bridge.js'

const slug = 'test-sync'
const skill = { id: 'test-id', slug, contentHash: 'cloud' }

test('只有本机未安装、仅云端更新的 Skill 可以一键拉取', () => {
  for (const [local, status, base] of [
    [null, 'missing', ''],
    [{ contentHash: 'old', syncedHash: 'old' }, 'outdated', 'old'],
    [{ contentHash: 'edit', syncedHash: 'cloud' }, 'local_modified', 'cloud'],
    [{ contentHash: 'edit', syncedHash: 'seed-a' }, 'local_modified', 'cloud'],
    [{ contentHash: 'edit', syncedHash: 'seed-b', localHash: 'old' }, 'conflict', 'old'],
    [{ contentHash: 'edit', syncedHash: 'seed-b' }, 'unknown', ''],
    [{ contentHash: 'edit' }, 'unknown', ''],
    [{ contentHash: '', syncedHash: 'old' }, 'unknown', ''],
    [{ contentHash: 'cloud' }, 'synced', 'cloud'],
  ]) {
    resetRememberedSyncedHashes()
    const state = compareSkillWithLocal({ ...skill, legacyVersionHash: 'seed-a' }, {
      supported: true, skills: local ? { [slug]: local } : {},
    })
    assert.equal(state.status, status)
    assert.equal(state.baseHash, base)
    assert.equal(state.needsSync, ['missing', 'outdated'].includes(status))
  }
})

test('旧版桌面客户端在下载后复查本机和云端，手动确认才允许覆盖', async t => {
  resetRememberedSyncedHashes()
  const origWindow = globalThis.window
  t.after(() => {
    if (origWindow === undefined) delete globalThis.window
    else globalThis.window = origWindow
  })
  let local = { contentHash: 'old', syncedHash: 'old' }
  const writes = []
  globalThis.window = {
    vfLocalSkills: {
      async invoke(req) {
        if (req.op === 'list') return { ok: true, skills: local ? { [slug]: local } : {} }
        assert.equal(req.op, 'sync')
        writes.push(req)
        return { ok: true, contentHash: 'cloud' }
      },
    },
  }
  let version = 'cloud'
  let duringDownload
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const res = new Response('zip', { headers: { 'x-skill-version': version } })
    if (options?.method !== 'HEAD') duringDownload?.()
    return res
  })
  duringDownload = () => { local.contentHash = 'edit' }
  await assert.rejects(syncSkillToLocal(skill), /改动/)
  await assert.rejects(syncSkillToLocal(skill), /改动/)
  local = null
  duringDownload = () => { local = { contentHash: 'unexpected' } }
  await assert.rejects(syncSkillToLocal(skill), /无法确认/)
  local = { contentHash: 'old', syncedHash: 'old' }
  duringDownload = () => { version = 'updated' }
  await assert.rejects(syncSkillToLocal(skill), /云端版本/)
  await assert.rejects(syncSkillToLocal(skill), /云端版本/)
  assert.equal(writes.length, 0)
  version = 'cloud'
  duringDownload = null
  await syncSkillToLocal(skill)
  assert.equal(writes[0].expectedLocalHash, 'old')
  assert.equal(writes[0].allowOverwrite, false)
  local.contentHash = 'edit'
  await syncSkillToLocal(skill, { allowOverwrite: true })
  assert.equal(writes[1].allowOverwrite, true)
  assert.equal(writes[1].expectedLocalHash, 'edit')
})

test('临时目录实测本机及 Mac 原生安装，保护修改、私有文件与手动覆盖前的版本', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vf-test-local-'))
  t.after(async () => { await rm(root, { force: true, recursive: true }) })
  process.env.WORKBENCH_DATA = root
  process.env.WORKBENCH_SKIP_AI_CLI = '1'
  process.env.WORKBENCH_LOCAL_SKILLS_DIR = join(root, 'loopback')
  process.env.WORKBENCH_LOCAL_GEMINI_SKILLS_DIR = join(root, 'gemini-skills')
  const { createZipBuffer, computeEntriesHash } = await import('../skills.mjs')
  const { handleLoopbackLocalSkills } = await import('../local-skills.mjs')

  function pkg(text, extra = []) {
    const entries = [{ path: 'SKILL.md', data: Buffer.from(text) }, ...extra]
    return {
      op: 'sync', slug, versionHash: computeEntriesHash(entries),
      zipBase64: createZipBuffer(entries.map(e => ({ ...e, path: slug + '/' + e.path }))).toString('base64'),
    }
  }
  const a = pkg('a')
  const b = pkg('b')
  async function verify(dir, invoke) {
    const path = join(dir, slug)
    const read = name => readFile(join(path, name), 'utf8')
    const list = async () => (await invoke({ op: 'list', slug })).skills[slug]
    assert.equal((await invoke({ ...a, expectedLocalHash: '' })).ok, true)
    assert.equal((await list()).contentHash, a.versionHash)
    await mkdir(join(path, 'nested', '.git'), { recursive: true })
    await writeFile(join(path, 'nested', '.git', 'HEAD'), 'branch')
    await writeFile(join(path, '.env'), 'local-config')
    await symlink('nonexistent', join(path, 'link'))
    await writeFile(join(path, 'draft.txt'), 'draft')
    assert.equal((await invoke({ ...b, expectedLocalHash: a.versionHash })).ok, false)
    assert.equal((await invoke({ ...b, expectedLocalHash: (await list()).contentHash })).ok, false)
    assert.equal((await invoke(b)).ok, false)
    assert.equal(await read('draft.txt'), 'draft')
    assert.equal(await read('SKILL.md'), 'a')
    await rm(join(path, 'draft.txt'))
    assert.equal((await invoke({ ...b, versionHash: a.versionHash })).ok, false)
    assert.equal((await invoke(pkg('b', [{ path: 'link', data: Buffer.from('new') }]))).ok, false)
    assert.equal(await read('.env'), 'local-config')
    assert.equal(await read('SKILL.md'), 'a')
    assert.equal((await invoke({ ...b, expectedLocalHash: a.versionHash })).ok, true)
    assert.equal(await read('SKILL.md'), 'b')
    assert.equal(await read('nested/.git/HEAD'), 'branch')
    assert.equal(await readlink(join(path, 'link')), 'nonexistent')
    assert.equal(await read('.env'), 'local-config')
    await writeFile(join(path, 'SKILL.md'), 'manual')
    const edit = await list()
    const overwrite = await invoke({ ...a, allowOverwrite: true, expectedLocalHash: edit.contentHash })
    assert.equal(overwrite.ok, true)
    assert.equal(await readFile(join(overwrite.backupDir, 'SKILL.md'), 'utf8'), 'manual')
    assert.equal(await read('SKILL.md'), 'a')
    assert.equal(await read('.env'), 'local-config')
  }
  await t.test('本机模式', async () => {
    await verify(process.env.WORKBENCH_LOCAL_SKILLS_DIR, async req => {
      try { return await handleLoopbackLocalSkills(req) } catch (err) {
        if (err.status !== 409) throw err
        return { ok: false }
      }
    })
  })
  await t.test('本机页面按 ID 拉取时拒绝已换版的包，保留本机临时修改', async t => {
    resetRememberedSyncedHashes()
    const { writeJson } = await import('../storage.mjs')
    const cloud = { ...skill, contentHash: b.versionHash, name: 'test', category: 'general' }
    await writeJson('skills.json', { items: [cloud], seededBuiltins: true }, null)
    await mkdir(join(root, 'skill-packages'))
    await writeFile(join(root, 'skill-packages', skill.id + '.zip'), Buffer.from(b.zipBase64, 'base64'))
    const origWindow = globalThis.window
    globalThis.window = { location: { hostname: '127.0.0.1' } }
    t.after(() => {
      if (origWindow === undefined) delete globalThis.window
      else globalThis.window = origWindow
    })
    const file = join(process.env.WORKBENCH_LOCAL_SKILLS_DIR, slug, 'SKILL.md')
    let duringSync
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      const { input } = JSON.parse(options.body)
      if (input.op === 'syncById') await duringSync?.()
      return Response.json(await handleLoopbackLocalSkills(input))
    })
    await assert.rejects(syncSkillToLocal({ ...cloud, contentHash: 'another' }), /云端版本/)
    assert.equal(await readFile(file, 'utf8'), 'a')
    duringSync = () => writeFile(file, 'edit')
    await assert.rejects(syncSkillToLocal(cloud), /本机文件/)
    assert.equal(await readFile(file, 'utf8'), 'edit')
    duringSync = null
    await writeFile(file, 'a')
    await syncSkillToLocal(cloud)
    assert.equal(await readFile(file, 'utf8'), 'b')
  })
  await t.test('Mac 客户端', { skip: process.platform !== 'darwin' }, async () => {
    const dir = join(root, 'native')
    const binary = join(root, 'local-test')
    execFileSync('clang', ['-fobjc-arc', '-fblocks', '-framework', 'Cocoa', '-x', 'objective-c', '-', '-o', binary], {
      input: `#import "macos-app/LocalSkills.h"
        int main(void) { @autoreleasepool {
          NSData *data = [[NSFileHandle fileHandleWithStandardInput] readDataToEndOfFile];
          NSDictionary *req = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
          NSDictionary *res = [req[@"op"] isEqual:@"list"] ? vfListLocalSkills(req[@"slug"])
            : vfSyncLocalSkill(req[@"slug"], req[@"versionHash"], req[@"zipBase64"], req);
          [[NSFileHandle fileHandleWithStandardOutput] writeData:[NSJSONSerialization dataWithJSONObject:res options:0 error:nil]];
        } }`,
    })
    await verify(dir, req => JSON.parse(execFileSync(binary, [], {
      input: JSON.stringify(req), env: { ...process.env, WORKBENCH_LOCAL_SKILLS_DIR: dir },
    })))
  })
})
