import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const tempDir = await mkdtemp(join(tmpdir(), 'workbench-multidevice-test-'))
process.env.WORKBENCH_DATA = tempDir

const { api } = await import('../server.mjs')
const server = createServer(api)
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`

test.after(async () => {
  await new Promise(resolve => server.close(resolve))
  await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})
})

async function requestApi(path, { method = 'GET', cookie = '', body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  return {
    status: res.status,
    cookie: res.headers.get('set-cookie')?.split(';')[0] || '',
    headers: res.headers,
    json: await res.json().catch(() => null),
  }
}

test('手机端 PWA 安装清单、图标比例与移动端全屏元数据齐全', async () => {
  const html = await readFile(join(root, 'index.html'), 'utf8')
  assert.match(html, /viewport-fit=cover/)
  assert.match(html, /apple-mobile-web-app-capable/)
  assert.match(html, /rel="apple-touch-icon"[^>]+href="\/apple-touch-icon\.png"/)
  assert.match(html, /rel="manifest"[^>]+href="\/manifest\.webmanifest"/)

  const manifest = JSON.parse(await readFile(join(root, 'public', 'manifest.webmanifest'), 'utf8'))
  assert.equal(manifest.display, 'standalone')
  assert.equal(manifest.start_url, '/')
  assert.equal(manifest.icons.length, 2)

  for (const [file, expectedSize] of [
    ['apple-touch-icon.png', 180],
    ['icon-192.png', 192],
    ['icon-512.png', 512],
  ]) {
    const buf = await readFile(join(root, 'public', file))
    // PNG IHDR signature + exact 1:1 width/height check (no stretching)
    assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
    const width = buf.readUInt32BE(16)
    const height = buf.readUInt32BE(20)
    assert.equal(width, expectedSize, `${file} width`)
    assert.equal(height, expectedSize, `${file} height`)
  }
})

test('同一账号手机端与桌面端同时在线、数据实时双向同步、单端退出互不影响', async () => {
  // 1. 桌面端登录
  const desktopLogin = await requestApi('/api/workbench', {
    method: 'POST',
    body: { action: 'account.signIn', input: { email: 'huang987358947@gmail.com', password: '12345678' } },
  })
  assert.equal(desktopLogin.status, 200)
  assert.match(desktopLogin.headers.get('set-cookie') || '', /Max-Age=2592000/)
  const desktopCookie = desktopLogin.cookie
  assert.ok(desktopCookie)

  // 2. 手机端同时登录同一账号
  const mobileLogin = await requestApi('/api/workbench', {
    method: 'POST',
    body: { action: 'account.signIn', input: { email: 'huang987358947@gmail.com', password: '12345678' } },
  })
  assert.equal(mobileLogin.status, 200)
  const mobileCookie = mobileLogin.cookie
  assert.ok(mobileCookie)
  assert.notEqual(desktopCookie, mobileCookie)

  // 两端会话同时有效
  const d0 = await requestApi('/api/workbench', { cookie: desktopCookie })
  const m0 = await requestApi('/api/workbench', { cookie: mobileCookie })
  assert.equal(d0.status, 200)
  assert.equal(m0.status, 200)
  assert.equal(d0.json.currentAccount.id, m0.json.currentAccount.id)

  // 3. 手机端新建项目 + 收集选题 + 提交加班上报，桌面端立即同步读取
  const createProj = await requestApi('/api/workbench', {
    method: 'POST',
    cookie: mobileCookie,
    body: {
      action: 'project.save',
      revision: m0.json.revision,
      input: {
        name: '双端同步测试项目',
        month: '2026-12',
        category: 'AIGC 类',
        status: '已排期',
        ownerId: m0.json.currentAccount.id,
        start: '2026-12-12',
        end: '2026-12-15',
        platforms: ['小红书', '抖音'],
        link: '',
        note: '手机端创建',
      },
    },
  })
  assert.equal(createProj.status, 200)

  const addTopicRes = await requestApi('/api/workbench', {
    method: 'POST',
    cookie: mobileCookie,
    body: {
      action: 'topics.add',
      input: { url: 'https://www.bilibili.com/video/BV1xx411c7mD', recommendation: '手机端随手收集的参考', category: '参考' },
    },
  })
  assert.equal(addTopicRes.status, 200)

  const addAttRes = await requestApi('/api/workbench', {
    method: 'POST',
    cookie: mobileCookie,
    body: {
      action: 'ops.attendance.add',
      input: { reportType: '周末加班', startDate: '2026-12-12', startTime: '14:00', endTime: '18:00', hours: 4, note: '手机端上报' },
    },
  })
  assert.equal(addAttRes.status, 200)

  // 桌面端读取验证全部同步
  const d1 = await requestApi('/api/workbench', { cookie: desktopCookie })
  assert.equal(d1.status, 200)
  assert.equal(d1.json.projects.length, 1)
  assert.equal(d1.json.projects[0].name, '双端同步测试项目')

  const dTopics = await requestApi('/api/workbench?topics=1', { cookie: desktopCookie })
  assert.equal(dTopics.status, 200)
  assert.equal(dTopics.json.items.length, 1)
  assert.equal(dTopics.json.items[0].recommendations[0].text, '手机端随手收集的参考')

  const dOps = await requestApi('/api/workbench?ops=1', { cookie: desktopCookie })
  assert.equal(dOps.status, 200)
  assert.equal(dOps.json.attendance.length, 1)
  assert.equal(dOps.json.attendance[0].hours, 4)

  // 4. 桌面端修改项目状态，手机端立即同步读取
  const proj = d1.json.projects[0]
  const updateProj = await requestApi('/api/workbench', {
    method: 'POST',
    cookie: desktopCookie,
    body: {
      action: 'project.save',
      id: proj.id,
      revision: d1.json.revision,
      input: { ...proj, status: '已完成', note: '桌面端更新完成' },
    },
  })
  assert.equal(updateProj.status, 200)

  const m1 = await requestApi('/api/workbench', { cookie: mobileCookie })
  assert.equal(m1.status, 200)
  assert.equal(m1.json.projects[0].status, '已完成')
  assert.equal(m1.json.projects[0].note, '桌面端更新完成')

  // 5. 手机端退出登录，桌面端会话不受影响仍保持在线
  const signOutMobile = await requestApi('/api/workbench', {
    method: 'POST',
    cookie: mobileCookie,
    body: { action: 'account.signOut', input: {} },
  })
  assert.equal(signOutMobile.status, 200)

  const mAfter = await requestApi('/api/workbench', { cookie: mobileCookie })
  assert.equal(mAfter.status, 401)

  const dAfter = await requestApi('/api/workbench', { cookie: desktopCookie })
  assert.equal(dAfter.status, 200)
  assert.equal(dAfter.json.currentAccount.name, '黄白')

  // 6. 校验绍泰默认密码 hst666888 可正常登录
  const shaotaiLogin = await requestApi('/api/workbench', {
    method: 'POST',
    body: { action: 'account.signIn', input: { email: '543386025@qq.com', password: 'hst666888' } },
  })
  assert.equal(shaotaiLogin.status, 200)
  assert.equal(shaotaiLogin.json.user.name, '绍泰')
})
