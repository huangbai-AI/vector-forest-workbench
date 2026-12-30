import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { unzipSync } from 'fflate'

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

  const routes = ['studio', 'overview', 'timeline', 'tasks', 'review', 'topics', 'cover', 'analytics', 'expenses', 'attendance', 'monitor']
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
    body: { mode: 'invoice', item: '补光灯', reason: ' 设备不足 ', purpose: '棚拍主光', amount: 399.5, date: '2026-12-11', fileDataUrl: tinyPdf, fileName: '补光灯发票.pdf' },
  })
  assert.equal(exp1.status, 200)
  assert.equal(exp1.json.expenses.length, 1)
  const pdfUrl = exp1.json.expenses[0].attachment.url
  const pdfFetch = await fetch(base + pdfUrl, { headers: { Cookie: cookie } })
  assert.equal(pdfFetch.status, 200)
  assert.equal(pdfFetch.headers.get('content-type'), 'application/pdf')
  assert.match(decodeURIComponent(pdfFetch.headers.get('content-disposition')), /^inline; .*filename\*=UTF-8''巡检员_补光灯发票\.pdf$/)
  assert.equal(exp1.json.expenses[0].reason, '设备不足')

  // 2. 没发票交易截图
  const adminCookie = cookie
  const member = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'account.register', input: { name: '出纳员', email: 'finance@example.com', password: 'password123' } },
  })
  assert.equal(member.status, 200)
  const submission = await call('/api/workbench?opsExpense=1', {
    method: 'POST',
    body: { mode: 'no-invoice', item: '打车费', purpose: '外出取景', amount: 42, date: '2026-12-11', fileDataUrl: tinyPng, fileName: 'pay.png' },
  })
  assert.equal(submission.status, 200)
  assert.deepEqual(submission.json, { ok: true })
  const memberCookie = cookie
  const post = (action, input) => call('/api/workbench', { method: 'POST', body: { action, input } })
  const attendance = await post('ops.attendance.add', {
    reportType: '事假', startDate: '2026-12-11', startTime: '10:00', endTime: '12:00', hours: 2,
  })
  assert.deepEqual(attendance.json, { ok: true })
  cookie = adminCookie
  const exp2 = await call('/api/workbench?ops=1')
  assert.equal(exp2.status, 200)
  assert.equal(exp2.json.attendance.length, 1)
  cookie = memberCookie
  assert.equal((await call('/api/workbench?ops=1')).status, 403)
  for (const path of [pdfUrl, exp2.json.expenses[0].attachment.url, '/api/workbench?opsFile=all.zip']) {
    for (const method of ['GET','HEAD']) {
      for (const suffix of ['', '&download=1']) assert.equal((await call(path + suffix, { method })).status, 403)
    }
  }
  for (const [kind, id, status] of [['expense',exp2.json.expenses[0].id,'已报销'],['attendance',exp2.json.attendance[0].id,'已通过']]) {
    for (const op of ['status','delete']) assert.equal((await post('ops.' + kind + '.' + op, { id, status })).status, 403)
  }
  cookie = adminCookie
  const ops = await post('account.saveRole', { name: '运营', visibleModules: ['attendance'] })
  assert.equal(ops.status, 200)
  const roleId = ops.json.role.id
  assert.equal((await post('account.assignRole', { accountId: member.json.user.id, roleId })).status, 200)
  cookie = memberCookie
  const limited = await call('/api/workbench?ops=1')
  assert.deepEqual(limited.json.expenses, [])
  assert.equal(limited.json.attendance.length, 1)
  assert.equal((await call(pdfUrl)).status, 403)
  const approved = await post('ops.attendance.status', { id: limited.json.attendance[0].id, status: '已通过' })
  assert.deepEqual(approved.json.expenses, [])
  assert.equal(approved.json.attendance[0].status, '已通过')
  cookie = adminCookie
  assert.equal((await post('account.saveRole', { id: roleId, name: '运营', visibleModules: ['expenses','attendance'] })).status, 200)
  cookie = memberCookie
  assert.equal(exp2.json.expenses.length, 2)

  // 状态流转与删除
  const expId = exp2.json.expenses[0].id
  const marked = await call('/api/workbench', { method: 'POST', body: { action: 'ops.expense.status', input: { id: expId, status: '已报销' } } })
  assert.equal(marked.status, 200)
  assert.equal(marked.json.expenses.find(e => e.id === expId).status, '已报销')

  const archiveUrl = base + '/api/workbench?opsFile=all.zip&download=1'
  const headers = { Cookie: cookie }
  assert.equal((await fetch(archiveUrl)).status, 401)
  assert.equal((await fetch(base + pdfUrl + '&download=1')).status, 401)
  for (const { attachment } of exp2.json.expenses) {
    const download = await fetch(base + attachment.url + '&download=1', { headers })
    assert.equal(download.status, 200)
    assert.equal(download.headers.get('content-type'), attachment.mime)
    assert.match(download.headers.get('content-disposition'), /^attachment;/)
    const filename = attachment.mime === 'application/pdf' ? '巡检员_补光灯发票.pdf' : '出纳员_pay.png'
    assert.equal(decodeURIComponent(download.headers.get('content-disposition').split("filename*=UTF-8''")[1]), filename)
    assert.match(download.headers.get('cache-control'), /no-store/)
    const original = attachment.mime === 'application/pdf' ? tinyPdf : tinyPng
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), Buffer.from(original.split(',')[1], 'base64'))
  }
  const head = await fetch(archiveUrl, { method: 'HEAD', headers })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('content-type'), 'application/zip')
  assert.match(head.headers.get('content-disposition'), /^attachment;/)
  assert.match(decodeURIComponent(head.headers.get('content-disposition')), /filename\*=UTF-8''团队报销-\d{4}-\d{2}-\d{2}\.zip$/)
  assert.equal((await head.arrayBuffer()).byteLength, 0)
  const zip = await fetch(archiveUrl, { headers })
  const bytes = new Uint8Array(await zip.arrayBuffer())
  assert.equal(Number(head.headers.get('content-length')), bytes.length)
  const files = unzipSync(bytes)
  assert.equal(Object.keys(files).length, 5)
  const details = Buffer.from(files['报销明细.csv']).toString()
  assert.match(details, /巡检员.+设备不足.+棚拍主光.+399\.50.+待报销/)
  assert.match(details, /出纳员.+外出取景.+42\.00.+已报销/)

  const delExp = await call('/api/workbench', { method: 'POST', body: { action: 'ops.expense.delete', input: { id: expId } } })
  assert.equal(delExp.status, 200)
  assert.equal(delExp.json.expenses.length, 1)
  assert.equal((await fetch(base + exp2.json.expenses[0].attachment.url + '&download=1', { headers })).status, 404)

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
