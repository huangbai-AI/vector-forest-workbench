import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { build } from 'vite'

const run = promisify(execFile)
const user = { id: 'owner', name: '测试', role: 'admin', isSuperAdmin: true }
const link = 'https://demo.feishu.cn/docx/TestDoc01'
const project = { id: 'project-01', name: '隔离项目', link, workflow: { steps: { script: { link, text: '项目原稿' } } } }

test('脚本来源切换保留手填稿，读取不触发生成；榜单上传和粘贴独立预览、提交', { skip: process.platform !== 'darwin' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vf-content-sources-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { output } = await build({ logLevel: 'error', publicDir: false, build: { write: false } })
  const files = new Map(output.map(file => [file.fileName, file]))
  const writes = []
  const server = createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://127.0.0.1')
    if (pathname !== '/api/workbench') {
      const file = files.get(pathname === '/' ? 'index.html' : pathname.slice(1))
      if (!file) return res.writeHead(404).end()
      res.setHeader('Content-Type', pathname.endsWith('.js') ? 'application/javascript' : pathname.endsWith('.css') ? 'text/css' : 'text/html; charset=utf-8')
      return res.end(file.code ?? file.source)
    }
    res.setHeader('Content-Type', 'application/json')
    const send = body => res.end(JSON.stringify(body))
    if (req.method === 'POST') {
      let data = ''
      for await (const chunk of req) data += chunk
      const input = JSON.parse(data)
      writes.push(input)
      if (input.action === 'content.read') return send({ text: '这份模拟飞书正文超过二十个字，允许生成标题文案和封面。', sourceUrl: input.input.url })
      return send({ ok: true })
    }
    if (searchParams.has('account')) return send({ user, policy: {} })
    if (searchParams.has('coverCapabilities')) return send({ localServer: true, libtv: { loggedIn: true, account: '模拟' } })
    if (searchParams.has('hotboard')) return res.writeHead(503).end('{"error":"模拟无榜单"}')
    if (searchParams.size) return send({ items: [] })
    send({ currentAccount: user, members: [user], projects: [project], stages: [], revision: 1 })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const runner = join(dir, 'runner')
  const sdk = process.env.SDKROOT || (await run('xcrun', ['--show-sdk-path'])).stdout.trim()
  await run('clang', ['-isysroot', sdk, '-fobjc-arc', '-framework', 'Cocoa', '-framework', 'WebKit', 'tests/browser/WebKit.m', '-o', runner])
  const check = join(dir, 'check.js')
  await writeFile(check, String.raw`
    const issues = []
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
    const find = sel => document.querySelector(sel)
    async function ready(sel) {
      for (let i = 0; i < 100 && !find(sel); i++) await sleep(25)
      if (!find(sel)) throw Error('未找到 ' + sel)
      return find(sel)
    }
    async function tab(name) {
      const button = Array.from(document.querySelectorAll('[role=tab]')).find(b => b.textContent === name)
      if (!button) throw Error('未找到 ' + name)
      button.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
      await sleep(60)
    }
    async function type(el, value) {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value)
      el.dispatchEvent(new Event('input', { bubbles: true }))
      await sleep(50)
    }
    await ready('#cover-source-content')
    await tab('粘贴脚本')
    const script = () => find('#cover-source-content').value
    const hand = '手填稿应在任意切换后仍完整保留。'
    await type(find('#cover-source-content'), hand)
    if (find('.cover-analyze').disabled || !find('.cover-submit button').disabled) issues.push('10/20 字门槛异常')
    await tab('从飞书读取')
    if (find('#cover-document-link').value !== 'https://demo.feishu.cn/docx/TestDoc01') issues.push('项目链接未带入')
    find('.cover-document-row button').click()
    await ready('.cover-document-source')
    if (!script().includes('模拟飞书正文') || find('.cover-submit button').disabled) issues.push('未读取正文')
    await tab('粘贴脚本')
    if (script() !== hand) issues.push('读取项目飞书后手填稿丢失')
    await tab('从飞书读取')
    if (!script().includes('模拟飞书正文')) issues.push('已读飞书稿丢失')
    await type(find('#cover-document-link'), 'https://demo.')
    await tab('粘贴脚本')
    if (script() !== hand) issues.push('未填完链接时手填稿丢失')
    await tab('从飞书读取')
    await type(find('#cover-document-link'), 'https://demo.feishu.cn/wiki/TestDoc02')
    find('.cover-document-row button').click()
    await ready('.cover-document-source')
    await tab('粘贴脚本')
    if (script() !== hand) issues.push('读取其他文档后手填稿丢失')
    const originalSet = Storage.prototype.setItem
    Storage.prototype.setItem = function(key, value) {
      if (key.startsWith('workbench-cover-drafts-')) throw new DOMException('空间已满', 'QuotaExceededError')
      return originalSet.call(this, key, value)
    }
    await type(find('#cover-source-content'), hand + '存储已满时的新编辑')
    if (!find('.cover-source [role=alert]')) issues.push('未提示草稿保存失败')
    await tab('从飞书读取')
    await tab('粘贴脚本')
    if (script() !== hand + '存储已满时的新编辑') issues.push('存储已满后切换来源丢失新编辑')
    Storage.prototype.setItem = originalSet
    if (document.querySelectorAll('.cover-fold[open]').length || document.querySelectorAll('.cover-fold').length !== 2) issues.push('封面选项默认状态异常')
    location.hash = '#hotboard'
    ;(await ready('.hb-import')).click()
    const upload = await ready('.hot-import input[type=file]')
    const sheet = '作品链接,作品标题,作者,作者号,发布日期,统计日期,AI话题,数据来源\nhttps://www.douyin.com/video/7480462000000000012,文件作品,作者,001,2026-12-24,2026-12-30,AI剪辑,隔离数据'
    const transfer = new DataTransfer()
    transfer.items.add(new File([sheet], '演示.csv', { type: 'text/csv' }))
    upload.files = transfer.files
    upload.dispatchEvent(new Event('change', { bubbles: true }))
    await ready('.hot-import-preview')
    if (find('.hot-import textarea') || !find('.hot-import-file').innerText.includes('演示.csv')) issues.push('原文重复或文件名丢失')
    await tab('粘贴表格')
    if (find('.hot-import textarea').value || find('.hot-import-preview')) issues.push('文件内容误填入粘贴框')
    await type(find('.hot-import textarea'), sheet.replace('文件作品','粘贴作品'))
    if (!find('.hot-import-preview')?.innerText.includes('粘贴作品')) issues.push('粘贴预览异常')
    await tab('上传文件')
    if (!find('.hot-import-preview')?.innerText.includes('文件作品')) issues.push('切换后文件预览丢失')
    find('.hot-import .vf-modal-actions button[data-variant=default]').click()
    await sleep(100)
    if (find('.hot-import')) issues.push('提交后弹窗未关闭')
    window.navigationIssues = issues
  `)
  const { stdout } = await run(runner, ['http://127.0.0.1:' + server.address().port + '/#cover/' + project.id, check, '1280'])
  assert.deepEqual(JSON.parse(stdout), [])
  assert.equal(writes.filter(item => item.action === 'content.read').length, 2)
  assert.equal(writes.some(item => item.action === 'content.package'), false)
  assert.match(writes.at(-1).text, /文件作品/)
})
