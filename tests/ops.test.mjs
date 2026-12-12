import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tempDir = await mkdtemp(join(tmpdir(), 'workbench-ops-test-'))
process.env.WORKBENCH_DATA = tempDir

const { api } = await import('../server.mjs')
const server = createServer(api)
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`
let cookie = ''

async function call(path, { method = 'GET', body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const setCookie = res.headers.get('set-cookie')
  if (setCookie) cookie = setCookie.split(';')[0]
  return { status: res.status, headers: res.headers, json: await res.json().catch(() => null) }
}

test.after(async () => {
  await new Promise(resolve => server.close(resolve))
  await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})
})

test('全站所有页面路由访问记录均有效，不出现页面地址无效或访问undefined', async () => {
  const signIn = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'account.register', input: { name: '巡检员', email: 'ops-check@example.com', password: 'password123' } },
  })
  assert.equal(signIn.status, 200)

  const routes = ['studio', 'overview', 'timeline', 'tasks', 'review', 'topics', 'cover', 'analytics', 'expenses', 'attendance']
  for (const route of routes) {
    const res = await call('/api/workbench', { method: 'POST', body: { action: 'activity.visit', input: { route } } })
    assert.equal(res.status, 200, `route ${route} should succeed`)
  }

  const log = await call('/api/workbench?activity=1')
  assert.equal(log.status, 200)
  for (const item of log.json.items) {
    assert.ok(item.label && !item.label.includes('undefined'), `invalid activity label: ${item.label}`)
  }
})

test('报销（有发票 PDF / 无发票截图）与加班休假全链路读写及清理', async () => {
  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const tinyPdf = 'data:application/pdf;base64,' + Buffer.from('%PDF-1.4\n%%EOF').toString('base64')

  // 1. 有发票 PDF
  const exp1 = await call('/api/workbench?opsExpense=1', {
    method: 'POST',
    body: { mode: 'invoice', item: '补光灯', purpose: '棚拍主光', amount: 399.5, date: '2026-12-11', fileDataUrl: tinyPdf, fileName: 'invoice.pdf' },
  })
  assert.equal(exp1.status, 200)
  assert.equal(exp1.json.expenses.length, 1)
  const pdfUrl = exp1.json.expenses[0].attachment.url
  const pdfFetch = await fetch(base + pdfUrl, { headers: { Cookie: cookie } })
  assert.equal(pdfFetch.status, 200)
  assert.equal(pdfFetch.headers.get('content-type'), 'application/pdf')

  // 2. 没发票交易截图
  const exp2 = await call('/api/workbench?opsExpense=1', {
    method: 'POST',
    body: { mode: 'no-invoice', item: '打车费', purpose: '外出取景', amount: 42, date: '2026-12-11', fileDataUrl: tinyPng, fileName: 'pay.png' },
  })
  assert.equal(exp2.status, 200)
  assert.equal(exp2.json.expenses.length, 2)

  // 状态流转与删除
  const expId = exp2.json.expenses[0].id
  const marked = await call('/api/workbench', { method: 'POST', body: { action: 'ops.expense.status', input: { id: expId, status: '已报销' } } })
  assert.equal(marked.status, 200)
  assert.equal(marked.json.expenses.find(e => e.id === expId).status, '已报销')

  const delExp = await call('/api/workbench', { method: 'POST', body: { action: 'ops.expense.delete', input: { id: expId } } })
  assert.equal(delExp.status, 200)
  assert.equal(delExp.json.expenses.length, 1)

  // 3. 加班休假上报（结束日期默认跟随开始日期）
  const att = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'ops.attendance.add',
      input: { reportType: '工作日加班', startDate: '2026-12-11', startTime: '19:00', endTime: '21:30', hours: 2.5, note: '赶粗剪' },
    },
  })
  assert.equal(att.status, 200)
  assert.equal(att.json.attendance[0].endDate, '2026-12-11')
  assert.equal(att.json.attendance[0].hours, 2.5)
  assert.equal(att.json.attendance[0].kind, '加班')

  // 结束时间早于开始时间应拦截
  const badAtt = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'ops.attendance.add',
      input: { reportType: '调休', startDate: '2026-12-11', startTime: '18:00', endTime: '17:00', hours: 1 },
    },
  })
  assert.equal(badAtt.status, 400)
})
