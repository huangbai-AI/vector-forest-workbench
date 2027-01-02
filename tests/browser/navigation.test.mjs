// Run on macOS from the repo root with node --test tests/browser/navigation.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { build } from 'vite'

const run = promisify(execFile)
const user = { id: 'u', name: '小林', username: 'lin@example.org', role: 'admin', isSuperAdmin: true }
const member2 = { id: 'u2', name: '黄白', username: 'hb@example.org' }
const now = new Date().toISOString()
const project = { id: 'p', name: '短片', category: 'AIGC 类', categories: ['AIGC 类', '设计类'], status: '已排期', ownerId: 'u', ownerIds: ['u', 'u2'], month: now.slice(0, 7), platforms: [] }
const items = Array.from({ length: 16 }, (_, id) => ({
  id: String(id), url: 'https://example.org/', createdAt: now, category: '参考',
  title: '镜头与构图', owner: user, hasThumb: true, comments: [], recommendations: [],
}))

// Isolate reads and activity logging from both local and team data.
async function handle(req, res, files, projects) {
  const { pathname, searchParams } = new URL(req.url, 'http://localhost')
  res.setHeader('Cache-Control', 'no-store')
  if (pathname !== '/api/workbench') {
    if (pathname.startsWith('/downloads/')) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end()
      return
    }
    const file = files.get(pathname === '/' ? 'index.html' : pathname.slice(1))
    if (!file) { res.writeHead(404).end(); return }
    res.setHeader('Content-Type', pathname.endsWith('.js') ? 'application/javascript' :
      pathname.endsWith('.css') ? 'text/css' : 'text/html; charset=utf-8')
    return res.end(file.code ?? file.source)
  }
  if (searchParams.size) await delay(140)
  if (searchParams.has('topicThumb')) {
    res.setHeader('Content-Type', 'image/svg+xml')
    return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="108" height="132"/>')
  }
  res.setHeader('Content-Type', 'application/json')
  if (req.method === 'POST') return res.end('{}')
  if (searchParams.has('account')) return res.end(JSON.stringify({ user, policy: { inviteOnly: false, inviteRequired: false } }))
  if (searchParams.has('topics')) return res.end(JSON.stringify({ items, revision: 1 }))
  if (searchParams.has('opsMonitor')) return res.end(JSON.stringify({ unresolvedErrorCount: 0, hasUnresolvedError: false, platforms: [], jobs: [], runs: [] }))
  if (searchParams.has('studioProgress')) return res.end(JSON.stringify({ projectId: 'p', topics: [] }))
  if (searchParams.size) return res.end('{"items":[]}')
  res.end(JSON.stringify({ currentAccount: user, members: [user, member2], projects, stages: [], revision: 1 }))
}

test('WebKit 栏目切换保留草稿和封面，慢响应不抢回页面', { skip: process.platform !== 'darwin' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workbench-webkit-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const runner = join(dir, 'runner')
  const toolsSDK = '/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk'
  const sdk = process.env.SDKROOT || (existsSync(toolsSDK) ? toolsSDK : (await run('xcrun', ['--show-sdk-path'])).stdout.trim())
  await run('clang', ['-isysroot', sdk, '-fobjc-arc', '-framework', 'Cocoa', '-framework', 'WebKit', 'tests/browser/WebKit.m', '-o', runner])
  const { output } = await build({ logLevel: 'error', publicDir: false, build: { write: false } })
  const files = new Map(output.map(file => [file.fileName, file]))
  let projects = [project]
  const server = createServer((req, res) => handle(req, res, files, projects))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  for (const width of [1190, 414]) {
    const url = 'http://127.0.0.1:' + server.address().port + '/'
    const { stdout } = await run(runner, [url, 'tests/browser/switch.js', String(width)])
    assert.deepEqual(JSON.parse(stdout), [], 'width ' + width + ': ' + stdout)
  }
  await t.test('无项目时直接进入项目协作，可打开新建项目弹窗', async () => {
    projects = []
    const url = 'http://127.0.0.1:' + server.address().port + '/#studio'
    const { stdout } = await run(runner, [url, 'tests/browser/empty-studio.js', '1190'])
    assert.deepEqual(JSON.parse(stdout), [])
  })
})
