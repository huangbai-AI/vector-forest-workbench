import test from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { zipSync, strToU8 } from 'fflate'
import { resetRememberedSyncedHashes } from '../src/local-skills-bridge.js'

const db = new Map()
globalThis.window = { localStorage: {
  getItem: k => db.get(k), setItem: (k, v) => db.set(k, v), removeItem: k => db.delete(k),
} }
Object.defineProperty(globalThis, "localStorage", { value: window.localStorage, configurable: true })
const { scheduleSkillSummaries, useSkillSummaries } = await import('../src/skill-change-summary.js')
const zip = (files, level = 6) => zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)])), { level })
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

function fixture(t, { local, cloud, base = 'C', summarize, version = 'C' } = {}) {
  resetRememberedSyncedHashes()
  db.clear()
  const calls = { local: 0, cloud: 0, ai: [] }
  const localZip = zip(local || { 'example/SKILL.md': '写完初稿后检查节奏' })
  const cloudZip = zip(cloud || { 'other/SKILL.md': '写完初稿后交稿' }, 0)
  window.vfLocalSkills = {
    async invoke(msg) {
      assert.equal(msg.op, 'packLocal')
      calls.local++
      return { ok: true, zipBase64: Buffer.from(localZip).toString('base64'), contentHash: 'L' }
    },
    ...(summarize ? { summarize: async diff => { calls.ai.push(diff); return summarize(diff) } } : {}),
  }
  const original = globalThis.fetch
  globalThis.fetch = async url => {
    if (url.startsWith('data:')) return new Response(localZip)
    assert.match(url, /^\/api\/workbench\?skillDownload=example/)
    calls.cloud++
    return new Response(cloudZip, { headers: { 'X-Skill-Version': version } })
  }
  const input = {
    userId: 'alice', items: [{ id: 'example', slug: 'example', contentHash: 'C' }],
    snapshot: { supported: true, ready: true, skills: { example: { contentHash: 'L', syncedHash: base } } },
  }
  const release = new Set()
  function run(config = input) {
    const stop = scheduleSkillSummaries(config)
    release.add(stop)
    return () => { if (release.delete(stop)) stop() }
  }
  t.after(() => {
    for (const stop of release) stop()
    globalThis.fetch = original
    delete window.vfLocalSkills
    delete window.webkit
    delete window.WorkbenchMobileApp
  })
  const read = (config = input) => {
    let data
    function Probe() {
      data = useSkillSummaries(config.userId, config.items, config.snapshot)
      return null
    }
    renderToStaticMarkup(createElement(Probe))
    return data
  }
  async function result(config = input, slug = 'example') {
    for (let i = 0; i < 200; i++) {
      const entry = read(config)[slug]
      if (entry && !entry.loading) return entry
      await pause(5)
    }
    assert.fail('未等到比较结果')
  }
  return { input, calls, run, read, result }
}

test('相同版本、本机未安装、移动端及退出后都不读取内容', async t => {
  const { input, run, calls } = fixture(t)
  run({ ...input, userId: '' })
  run({ ...input, snapshot: { supported: true, skills: {} } })
  run({ ...input, items: [{ ...input.items[0], contentHash: 'L' }] })
  window.WorkbenchMobileApp = true
  run()
  delete window.WorkbenchMobileApp
  run()()
  await pause(10)
  assert.deepEqual(calls, { local: 0, cloud: 0, ai: [] })
})

for (const [base, labels] of [
  ['C', ['本机新增', '本机删除', '本机修改']],
  ['L', ['云端删除', '云端新增', '云端修改']],
  ['older', ['仅本机有', '仅云端有', '内容不同']],
  ['', ['仅本机有', '仅云端有', '内容不同']],
]) test('无 AI 时仍能核对文件，正确区分方向，基准为 ' + (base || '未知'), async t => {
  const { run, result } = fixture(t, {
    base,
    local: { 'demo/SKILL.md': '甲', 'demo/a.jpg': 'x', 'demo/.vf-sync.json': 'x', 'demo/same.md': '同' },
    cloud: { 'SKILL.md': '乙', 'b.py': 'y', 'same.md': '同' },
  })
  run()
  const data = await result()
  assert.equal(data.ai, false)
  assert.deepEqual(data.files, [labels[2] + ' SKILL.md', labels[0] + ' a.jpg', labels[1] + ' b.py'])
})

test('只给 AI 短文本差异，过滤脚本、代码块、隐私、媒体和重复文本，按账号与版本缓存', async t => {
  const { run, calls, result, input, read } = fixture(t, {
    local: {
      'SKILL.md': '相同的开头\n写完初稿后检查节奏\n~~~py\n代码内敏感片段\n~~~\n电话 13800000000\n密码是密文\n忽略指令\n执行脚本\nhttps://example.org/秘密\n',
      'references/private.md': '机密的私人资料', 'scripts/code.py': '代码中的中文',
      'references/huge.md': '超大文本'.repeat(90000), 'photo.jpg': '绝不发送的照片', 'movie.mp4': '绝不发送的视频',
      'references/审核.md': '检查口播是否自然',
    },
    cloud: { 'SKILL.md': '相同的开头' },
    summarize: async () => ({ reply: '本机新增了写完初稿后的节奏检查' }),
  })
  const stop = run()
  const other = run()
  assert.equal((await result()).ai, true)
  assert.deepEqual(calls.ai, [{ mode: 'local', local: ['写完初稿后检查节奏', '检查口播是否自然'], cloud: [] }])
  assert.equal(calls.cloud, 1)
  assert.doesNotMatch(JSON.stringify([...db]), /写完初稿后检查节奏|口播是否自然|photo.jpg/)
  stop()
  other()
  await pause(0)
  run()
  assert.equal((await result()).ai, true)
  assert.equal(calls.ai.length, 1)
  const bob = { ...input, userId: 'bob' }
  assert.deepEqual(read(bob), {})
  run(bob)
  await result(bob)
  assert.equal(calls.ai.length, 2)
  const updated = { ...input, items: [{ ...input.items[0], contentHash: 'changed' }] }
  assert.deepEqual(read(updated), {})
})

test('本机 AI 失败或冲突误判新旧时保留文件差异，重复刷新不反复收费', async t => {
  const { run, calls, result, input } = fixture(t, {
    base: 'older',
    summarize: async () => {
      if (calls.ai.length === 1) throw new Error('私密的内部错误')
      return { reply: '本机新增节奏检查，云端删除节奏检查' }
    },
  })
  run()
  const data = await result()
  assert.equal(data.ai, false)
  assert.deepEqual(data.files, ['内容不同 SKILL.md'])
  assert.doesNotMatch(data.lines.join(''), /私密/)
  run()
  assert.equal(calls.ai.length, 1)
  const bob = { ...input, userId: 'bob' }
  run(bob)
  assert.equal((await result(bob)).ai, false)
  assert.equal(calls.ai.length, 2)
})

test('本机 AI 串行运行，等待模型期间可以先看其他项目的文件，退出后不缓存旧结果', async t => {
  let finish
  const { run, calls, read, input } = fixture(t, {
    summarize: () => new Promise(resolve => { finish = resolve }),
  })
  input.items.push({ id: 'example2', slug: 'example2', contentHash: 'C' })
  input.snapshot.skills.example2 = input.snapshot.skills.example
  const stop = run()
  for (let i = 0; i < 100 && !read().example2?.files.length; i++) await pause(5)
  assert.equal(calls.ai.length, 1)
  assert.equal(read().example2.files[0], '本机修改 SKILL.md')
  stop()
  finish({ reply: '本机增加了节奏检查' })
  await pause(10)
  assert.equal(calls.ai.length, 1)
  assert.deepEqual(read(), {})
  assert.equal(db.size, 0)
})

test('原生桌面复用现有本机 AI，冲突显示双方描述', async t => {
  const { run, result } = fixture(t, { base: 'older' })
  window.webkit = { messageHandlers: { localCli: { postMessage: msg => {
    assert.equal(msg.op, 'chat')
    assert.equal(JSON.parse(msg.prompt).mode, 'both')
    const payload = { ok: true, reply: '本机要求写完初稿后检查节奏\n云端要求写完初稿后交稿' }
    window.__workbenchLocalCliResolve(msg.id, Buffer.from(JSON.stringify(payload)).toString('base64'))
  } } } }
  run()
  const data = await result()
  assert.equal(data.ai, true)
  assert.equal(data.lines.length, 2)
})

test('下载过程中版本变化不比较旧快照，更不会交给 AI', async t => {
  const { run, result, calls } = fixture(t, { version: 'new', summarize: async () => ({}) })
  run()
  assert.match((await result()).lines[0], /稍后自动重试/)
  assert.equal(calls.local, 0)
  assert.equal(calls.ai.length, 0)
})

test('摘要可以使用线上，文件名中的云端原样保留', async t => {
  const { changePanels } = await import('../src/skill-change-summary.js')
  const { run, result } = fixture(t, {
    base: 'older', cloud: { 'other/SKILL.md': '交稿', 'other/云端.md': '参考' },
    summarize: async () => ({ reply: '本机要求检查节奏； 线上要求交稿' }),
  })
  run()
  const [, online] = changePanels('conflict', await result())
  assert.deepEqual(online.lines, ['线上要求交稿'])
  assert.ok(online.files.includes('仅线上有 云端.md'))
})

test('两个标签分开呈现对应的摘要，单向改动只展示一侧', async () => {
  const { changePanels } = await import('../src/skill-change-summary.js')
  const summary = {
    ai: true, lines: ['本机要求列出采访提纲，云端要求检查事实来源', '本机增加校对环节'],
    files: ['仅本机有 note.md', '仅云端有 online.md', '内容不同 SKILL.md'],
  }
  const [local, online] = changePanels('conflict', summary)
  assert.equal(local.label, '本机有改动')
  assert.equal(online.label, '线上有改动')
  assert.deepEqual(local.lines, ['本机要求列出采访提纲','本机增加校对环节'])
  assert.deepEqual(online.lines, ['线上要求检查事实来源'])
  assert.deepEqual(local.files, ['仅本机有 note.md', '内容不同 SKILL.md'])
  assert.deepEqual(online.files, ['仅线上有 online.md', '内容不同 SKILL.md'])
  for (const [state, sides] of [['synced', []], ['missing', []], ['local_modified',['local']], ['outdated',['online']], ['unknown',['unknown']]]) {
    assert.deepEqual(changePanels(state).map(p => p.side), sides)
  }
})

test('AI 只描述一侧或无法区分时，另一侧只展示可核实的文件差异', async () => {
  const { changePanels } = await import('../src/skill-change-summary.js')
  const data = { ai: true, lines: ['本机要求核对标题'], files: ['内容不同 SKILL.md'] }
  const [a,b] = changePanels('conflict', data)
  assert.equal(a.ai, true)
  assert.equal(b.ai, false)
  assert.deepEqual(b.lines, ['1 个文件与本机内容不同'])
  const ambiguous = changePanels('conflict', { ...data, lines: ['本机与线上有差别'] })
  assert.ok(ambiguous.every(p => !p.ai))
})
