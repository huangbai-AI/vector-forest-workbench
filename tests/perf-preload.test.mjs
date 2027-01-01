import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { createPageStore, preparePage, preloadPage, scheduleIdlePreload } from '../src/page-data.js'
import { bindPageStorePersistence, clearUserPageCache, hydratePageStore } from '../src/page-cache.js'
import { presignDailyCachedThumbUrl } from '../volc-tos.mjs'

test('preloadPage 合并并发请求，并对已有缓存快照自动走 sinceRevision 轻量对账', async t => {
  const store = createPageStore()
  const urls = []
  let releaseFirst
  t.mock.method(globalThis, 'fetch', async url => {
    urls.push(String(url))
    if (urls.length === 1) {
      await new Promise(resolve => { releaseFirst = resolve })
      return Response.json({
        revision: 9,
        items: [{ id: 't1', title: '测试选题' }],
        weeklyHotConfig: { revision: 3 },
      })
    }
    return Response.json({ unchanged: true, revision: 9, configRevision: 3 })
  })

  // 并发调用两次 preloadPage（模拟后台空闲预加载进行中时用户点击选题中台）只发起 1 次底层请求
  const p1 = preloadPage(store, 'topics')
  const p2 = preloadPage(store, 'topics')
  await Promise.resolve()
  assert.equal(urls.length, 1)
  assert.equal(urls[0], '/api/workbench?topics=1')
  releaseFirst()
  await Promise.all([p1, p2])
  assert.equal(store('topics').read().revision, 9)
  assert.equal(store('topics').preloaded, true)

  // 旧快照没有周总结版本时从 0 对账，unchanged 时不丢失原列表。
  await preloadPage(store, 'topics')
  assert.equal(urls.length, 2)
  assert.equal(urls[1], '/api/workbench?topics=1&sinceRevision=9&sinceConfigRevision=3&sinceSummariesRevision=0')
  assert.equal(store('topics').read().items[0].id, 't1')
  assert.equal(store('topics').preloaded, true)

  store('topics').write({ ...store('topics').read(), summariesRevision: 7 })
  await preloadPage(store, 'topics')
  assert.equal(urls.length, 3)
  assert.equal(urls[2], '/api/workbench?topics=1&sinceRevision=9&sinceConfigRevision=3&sinceSummariesRevision=7')
  assert.equal(store('topics').read().summariesRevision, 7)
})

test('scheduleIdlePreload 优先在后台预加载选题中台及后续冷栏目', async t => {
  const store = createPageStore()
  const loadedOrder = []
  t.mock.method(globalThis, 'fetch', async url => {
    const u = new URL(url, 'http://localhost')
    const key = [...u.searchParams.keys()][0]
    loadedOrder.push(key)
    return Response.json({ revision: 1, items: [] })
  })

  const controller = new AbortController()
  t.after(() => controller.abort())
  scheduleIdlePreload(store, { activePage: 'overview', signal: controller.signal })

  const deadline = Date.now() + 2500
  while (loadedOrder.length < 5 && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 40))
  }
  assert.equal(loadedOrder[0], 'topics')
  assert.deepEqual(loadedOrder, ['topics', 'skills', 'ops', 'analytics', 'opsMonitor'])
})

test('服务端静态资源压缩与缓存头、主接口与商务排期增量跳过、选题库内存压缩缓存及即时失效', async t => {
  const wbDir = await mkdtemp(join(tmpdir(), 'vf-perf-wb-'))
  const distDir = await mkdtemp(join(tmpdir(), 'vf-perf-dist-'))
  const prevData = process.env.WORKBENCH_DATA
  process.env.WORKBENCH_DATA = wbDir

  await mkdir(join(distDir, 'assets'), { recursive: true })
  const bigJs = 'export const banner = ' + JSON.stringify('向量森林工作台性能优化测试'.repeat(200)) + ';\n'
  const indexHtml = '<!doctype html><html><body>' + '向量森林首页'.repeat(250) + '</body></html>'
  await writeFile(join(distDir, 'assets', 'main-AbCd1234.js'), bigJs, 'utf8')
  await writeFile(join(distDir, 'index.html'), indexHtml, 'utf8')

  const { api, serveStaticAsset } = await import('../server.mjs')
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/api/')) return api(req, res)
    return serveStaticAsset(distDir, req, res)
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))

  t.after(async () => {
    await new Promise(r => server.close(r))
    if (prevData === undefined) delete process.env.WORKBENCH_DATA
    else process.env.WORKBENCH_DATA = prevData
    await rm(wbDir, { recursive: true, force: true })
    await rm(distDir, { recursive: true, force: true })
  })

  const base = `http://127.0.0.1:${server.address().port}`

  // 1. 指纹构建资源支持 Brotli 压缩与 immutable 长期强缓存
  const assetRes = await fetch(`${base}/assets/main-AbCd1234.js`, {
    headers: { 'Accept-Encoding': 'br, gzip' },
  })
  assert.equal(assetRes.status, 200)
  assert.match(assetRes.headers.get('cache-control') || '', /immutable/)
  const assetText = await assetRes.text()
  assert.equal(assetText, bigJs)

  // 用原生 http 验证原始 Content-Encoding: br 与 ETag 304
  const http = await import('node:http')
  const rawGet = (path, headers = {}) => new Promise((resolve, reject) => {
    http.get(`${base}${path}`, { headers }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
    }).on('error', reject)
  })

  const rawBr = await rawGet('/assets/main-AbCd1234.js', { 'Accept-Encoding': 'br, gzip' })
  assert.equal(rawBr.headers['content-encoding'], 'br')
  assert.ok(rawBr.body.length < Buffer.byteLength(bigJs) * 0.3)
  assert.equal(brotliDecompressSync(rawBr.body).toString('utf8'), bigJs)

  const rawHtml = await rawGet('/', { 'Accept-Encoding': 'gzip' })
  assert.equal(rawHtml.status, 200)
  assert.equal(rawHtml.headers['content-encoding'], 'gzip')
  assert.equal(gunzipSync(rawHtml.body).toString('utf8'), indexHtml)
  const htmlEtag = rawHtml.headers.etag
  assert.ok(htmlEtag)

  const notMod = await rawGet('/', { 'If-None-Match': htmlEtag })
  assert.equal(notMod.status, 304)
  assert.equal(notMod.body.length, 0)

  // 2. 注册两个账号，验证主接口与选题接口缓存及 sinceRevision
  async function post(action, input, cookie = '', extra = {}) {
    const res = await fetch(`${base}/api/workbench`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify({ action, input, ...extra }),
    })
    return { status: res.status, data: await res.json(), cookie: res.headers.get('set-cookie')?.split(';')[0] || '' }
  }

  const u1 = await post('account.register', { email: 'u1@vf.local', name: '成员甲', password: 'password-2026' })
  const u2 = await post('account.register', { email: 'u2@vf.local', name: '成员乙', password: 'password-2026' })
  assert.equal(u1.status, 200)
  assert.equal(u2.status, 200)

  const home1 = await (await fetch(`${base}/api/workbench`, { headers: { cookie: u1.cookie } })).json()
  assert.ok(Number.isFinite(home1.revision))

  // 同账号未变更时通过请求头快速返回 unchanged（URL 保持纯净无 query 参数）
  const homeUnchanged = await (await fetch(`${base}/api/workbench`, {
    headers: {
      cookie: u1.cookie,
      'X-VF-Since-Revision': String(home1.revision),
      'X-VF-Since-Actor': u1.data.user.id,
    },
  })).json()
  assert.equal(homeUnchanged.unchanged, true)

  // 切换账号（cookie 变为 u2 但 X-VF-Since-Actor 还是 u1）绝不返回 unchanged，确保权限标记立即刷新
  const homeSwitched = await (await fetch(`${base}/api/workbench`, {
    headers: {
      cookie: u2.cookie,
      'X-VF-Since-Revision': String(home1.revision),
      'X-VF-Since-Actor': u1.data.user.id,
    },
  })).json()
  assert.equal(homeSwitched.unchanged, undefined)
  assert.equal(homeSwitched.currentAccount.id, u2.data.user.id)

  // 3. 选题库预压缩缓存命中与写操作后即时失效
  for (let i = 0; i < 12; i++) {
    const added = await post('topics.add', {
      url: `https://example.com/ref-${i}`,
      category: '参考',
      title: `深度拆解参考视频第 ${i} 期`,
      recommendation: '开头三秒直接展示成品对比，节奏极其紧凑，适合团队借鉴。'.repeat(3),
    }, u1.cookie)
    assert.equal(added.status, 200)
  }

  const topicsGzip1 = await rawGet('/api/workbench?topics=1', { cookie: u1.cookie, 'Accept-Encoding': 'gzip' })
  assert.equal(topicsGzip1.status, 200)
  assert.equal(topicsGzip1.headers['content-encoding'], 'gzip')
  const parsed1 = JSON.parse(gunzipSync(topicsGzip1.body).toString('utf8'))
  assert.equal(parsed1.items.length, 12)

  // 第二次读取命中内存预压缩缓存，内容一致
  const topicsGzip2 = await rawGet('/api/workbench?topics=1', { cookie: u1.cookie, 'Accept-Encoding': 'gzip' })
  assert.equal(topicsGzip2.headers['content-encoding'], 'gzip')
  assert.deepEqual(topicsGzip2.body, topicsGzip1.body)

  // 新增第 13 条后缓存立即失效并返回最新 13 条
  await post('topics.add', {
    url: 'https://example.com/ref-new',
    category: '选题',
    title: '新增正式选题',
    description: '验证服务端选题缓存能在写入后毫秒级即时更新，绝不返回旧快照。',
    recommendation: '很有实操价值的新选题。',
  }, u1.cookie)
  const topicsAfterWrite = await (await fetch(`${base}/api/workbench?topics=1`, { headers: { cookie: u1.cookie } })).json()
  assert.equal(topicsAfterWrite.items.length, 13)

  // 4. serveStaticAsset 支持带尾斜杠的 dist 路径，且 HEAD 404 返回空响应体
  const trailingServer = createServer((req, res) => serveStaticAsset(distDir + '/', req, res))
  await new Promise(r => trailingServer.listen(0, '127.0.0.1', r))
  t.after(() => trailingServer.close())
  const trailingPort = trailingServer.address().port
  const okWithSlash = await fetch(`http://127.0.0.1:${trailingPort}/assets/main-AbCd1234.js`)
  assert.equal(okWithSlash.status, 200)
  const head404 = await fetch(`http://127.0.0.1:${trailingPort}/assets/missing.js`, { method: 'HEAD' })
  assert.equal(head404.status, 404)
  assert.equal((await head404.text()).length, 0)
})

test('P0/P1 防回滚：全 6 个栏目慢 preloadPage 迟到响应绝不覆盖用户飞行期间刚写入的新数据，且 abort 返回 aborted', async t => {
  const store = createPageStore()
  const resolvers = {}
  t.mock.method(globalThis, 'fetch', async url => {
    const u = new URL(url, 'http://localhost')
    const key = [...u.searchParams.keys()][0]
    return new Promise((resolve, reject) => {
      resolvers[key] = { resolve, reject }
    })
  })

  // 模拟本机缓存已恢复旧快照
  store('topics').write({ revision: 10, items: [{ id: 'old-topic' }], weeklyHotConfig: { revision: 1 } })
  store('deals').write({ revision: 4, items: [{ id: 'old-deal' }] })
  store('skills').write([{ slug: 'old-skill' }])
  store('skills.meta').write({ revision: 7, canManage: false, deletedBuiltinCount: 0 })
  store('ops').write({ expenses: [{ id: 'old-exp' }], attendance: [] })
  store('analytics').write({ kind: 'sample', accounts: [], contents: [], daily: [] })
  store('analytics.mode').write('sample')
  store('opsMonitor').write({ unresolvedErrorCount: 2, hasUnresolvedError: true, platforms: [], jobs: [], runs: [] })

  // 并发启动 6 个慢速后台预加载
  const keys = ['topics', 'deals', 'skills', 'ops', 'analytics', 'opsMonitor']
  const tasks = keys.map(k => preloadPage(store, k))
  await Promise.resolve()

  // 飞行期间用户在各栏目完成新建/编辑/导入/消红点等写操作
  store('topics').write({ revision: 12, items: [{ id: 'user-new-topic' }], weeklyHotConfig: { revision: 2 } })
  store('deals').write({ revision: 6, items: [{ id: 'user-new-deal' }] })
  store('skills').write([{ slug: 'user-new-skill' }])
  store('skills.meta').write({ revision: 9, canManage: true, deletedBuiltinCount: 1 })
  store('ops').write({ expenses: [{ id: 'user-new-exp' }], attendance: [{ id: 'att-1' }] })
  store('analytics').write({ kind: 'backend', end: '2026-12-25', accounts: [{ id: 'acc' }], contents: [], daily: [] })
  store('analytics.mode').write('backend')
  store('opsMonitor').write({ unresolvedErrorCount: 0, hasUnresolvedError: false, platforms: [], jobs: [], runs: [] })

  // 慢预加载此时才返回较旧的服务端快照
  resolvers.topics.resolve(Response.json({ revision: 11, items: [{ id: 'stale-topic' }], weeklyHotConfig: { revision: 1 } }))
  resolvers.deals.resolve(Response.json({ revision: 5, items: [{ id: 'stale-deal' }] }))
  resolvers.skills.resolve(Response.json({ revision: 8, canManage: false, deletedBuiltinCount: 0, items: [{ slug: 'stale-skill' }] }))
  resolvers.ops.resolve(Response.json({ expenses: [{ id: 'stale-exp' }], attendance: [] }))
  resolvers.analytics.resolve(Response.json({ kind: 'sample', accounts: [], contents: [], daily: [] }))
  resolvers.opsMonitor.resolve(Response.json({ unresolvedErrorCount: 3, hasUnresolvedError: true, platforms: [], jobs: [], runs: [] }))

  await Promise.all(tasks)

  // 6 个栏目及附属 meta/mode 必须全部保持用户刚写入的最新状态，无一被回滚
  assert.equal(store('topics').read().items[0].id, 'user-new-topic')
  assert.equal(store('topics').read().revision, 12)
  assert.equal(store('deals').read().items[0].id, 'user-new-deal')
  assert.equal(store('skills').read()[0].slug, 'user-new-skill')
  assert.equal(store('skills.meta').read().revision, 9)
  assert.equal(store('skills.meta').read().canManage, true)
  assert.equal(store('ops').read().expenses[0].id, 'user-new-exp')
  assert.equal(store('analytics').read().kind, 'backend')
  assert.equal(store('analytics.mode').read(), 'backend')
  assert.equal(store('opsMonitor').read().unresolvedErrorCount, 0)

  // 验证 abort 返回 'aborted'（非 0），且后续 preparePage 会重新发起请求而不误判成功
  const store2 = createPageStore()
  const ctrl = new AbortController()
  let callCount = 0
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    callCount++
    if (callCount === 1) {
      return new Promise((_res, rej) => {
        init?.signal?.addEventListener('abort', () => rej(Object.assign(new Error('Aborted'), { name: 'AbortError' })))
      })
    }
    return Response.json({ revision: 3, items: [{ id: 'fresh-after-abort' }] })
  })
  const abortedTask = preloadPage(store2, 'topics', ctrl.signal)
  await Promise.resolve()
  ctrl.abort()
  const abortStatus = await abortedTask
  assert.equal(abortStatus, 'aborted')
  assert.equal(store2('topics').read(), null)

  await preparePage(store2, 'topics', new AbortController().signal)
  assert.equal(callCount, 2)
  assert.equal(store2('topics').read().items[0].id, 'fresh-after-abort')
})

test('P2 IndexedDB 边界：事务挂起总超时、onblocked 后可重试、过期 thumbUrl 自动剥离、skills.meta 持久化与登出防回流', async t => {
  const prevIDB = globalThis.indexedDB
  t.after(() => {
    if (prevIDB === undefined) delete globalThis.indexedDB
    else globalThis.indexedDB = prevIDB
  })

  // 1. open 首次 onblocked 后重置 dbPromise，第二次恢复正常；且 get 挂起时 250ms 总超时不卡死
  let openCalls = 0
  let hangGet = true
  const memRows = new Map()
  globalThis.indexedDB = {
    open() {
      openCalls++
      const req = {}
      queueMicrotask(() => {
        if (openCalls === 1) {
          req.onblocked?.()
          return
        }
        req.result = {
          objectStoreNames: { contains: () => true },
          transaction(_name, _mode) {
            const tx = {
              objectStore() {
                return {
                  get(k) {
                    const greq = {}
                    if (!hangGet) {
                      queueMicrotask(() => {
                        greq.result = memRows.get(k)
                        greq.onsuccess?.()
                      })
                    }
                    return greq
                  },
                  put(rec) {
                    memRows.set(rec.cacheKey, rec)
                    queueMicrotask(() => tx.oncomplete?.())
                  },
                  delete(k) {
                    memRows.delete(k)
                    queueMicrotask(() => tx.oncomplete?.())
                  },
                }
              },
            }
            return tx
          },
        }
        req.onsuccess?.()
      })
      return req
    },
  }

  const sBlocked = createPageStore()
  assert.equal(await hydratePageStore('u-test', sBlocked), false)
  assert.equal(openCalls, 1)

  // 第二次调用应重新尝试 open；此时 get 故意挂起，验证总超时在 400ms 内返回 false
  const t0 = Date.now()
  assert.equal(await hydratePageStore('u-test', sBlocked), false)
  assert.equal(openCalls, 2)
  assert.ok(Date.now() - t0 < 600)

  // 2. 恢复正常读写：验证超过 20h 的旧 topics 快照自动剥离过期 thumbUrl 并置 needsFullRefresh
  hangGet = false
  memRows.set('u-ttl:topics', {
    cacheKey: 'u-ttl:topics',
    userId: 'u-ttl',
    key: 'topics',
    updatedAt: Date.now() - 30 * 3600 * 1000,
    value: {
      revision: 5,
      items: [{ id: 't-old', title: '旧缓存选题', thumbUrl: 'https://expired.tos/old.jpg?X-Amz-Expires=172800' }],
    },
  })
  const sTtl = createPageStore()
  assert.equal(await hydratePageStore('u-ttl', sTtl), true)
  assert.equal(sTtl('topics').read().items[0].thumbUrl, undefined)
  assert.equal(sTtl('topics').needsFullRefresh, true)

  // 3. 验证 skills.meta 单独更新会持久化，且 clearUserPageCache 阻止延迟写入回流
  const sPersist = createPageStore()
  const unbind = bindPageStorePersistence('u-persist', sPersist)
  sPersist('skills').write([{ slug: 'demo-skill' }])
  sPersist('skills.meta').write({ revision: 2, canManage: false, deletedBuiltinCount: 0 })
  await new Promise(r => setTimeout(r, 420))
  assert.equal(memRows.get('u-persist:skills')?.meta?.revision, 2)

  // 单独更新 skills.meta
  sPersist('skills.meta').write({ revision: 3, canManage: true, deletedBuiltinCount: 2 })
  await new Promise(r => setTimeout(r, 420))
  assert.equal(memRows.get('u-persist:skills')?.meta?.revision, 3)
  assert.equal(memRows.get('u-persist:skills')?.meta?.canManage, true)

  // 触发一次新写入但在 350ms 防抖到期前立即执行 clearUserPageCache（模拟退出登录），确保旧定时器不会回写残留
  sPersist('deals').write({ revision: 9, items: [{ id: 'secret-deal' }] })
  await clearUserPageCache('u-persist')
  await new Promise(r => setTimeout(r, 450))
  assert.equal(memRows.has('u-persist:deals'), false)
  unbind()
})

test('TOS 封面签名拒绝未来异常超前时间戳，避免触发 S3 RequestTimeTooSkewed', t => {
  const prevBucket = process.env.VOLC_TOS_BUCKET
  const prevAk = process.env.VOLC_TOS_ACCESS_KEY_ID
  const prevSk = process.env.VOLC_TOS_SECRET_ACCESS_KEY
  process.env.VOLC_TOS_BUCKET = 'vf-test-bucket'
  process.env.VOLC_TOS_ACCESS_KEY_ID = 'AKTEST123456'
  process.env.VOLC_TOS_SECRET_ACCESS_KEY = 'SKTEST1234567890'
  t.after(() => {
    if (prevBucket === undefined) delete process.env.VOLC_TOS_BUCKET; else process.env.VOLC_TOS_BUCKET = prevBucket
    if (prevAk === undefined) delete process.env.VOLC_TOS_ACCESS_KEY_ID; else process.env.VOLC_TOS_ACCESS_KEY_ID = prevAk
    if (prevSk === undefined) delete process.env.VOLC_TOS_SECRET_ACCESS_KEY; else process.env.VOLC_TOS_SECRET_ACCESS_KEY = prevSk
  })

  const baseMidnightUrl = presignDailyCachedThumbUrl('topic-media/thumbs/t1.jpg')
  const recentUpdateUrl = presignDailyCachedThumbUrl('topic-media/thumbs/t1.jpg', Date.now() - 5000)
  const futureSkewedUrl = presignDailyCachedThumbUrl('topic-media/thumbs/t1.jpg', Date.now() + 3600_000)

  assert.notEqual(recentUpdateUrl, baseMidnightUrl)
  assert.equal(futureSkewedUrl, baseMidnightUrl)
})

test('R2-1 & R2-2：hydratePageStore 晚于在途 preloadPage 回填时不误杀最新网络响应，且初始停在 #topics 遇超期快照会强制全量刷新直链', async t => {
  const prevIDB = globalThis.indexedDB
  t.after(() => {
    if (prevIDB === undefined) delete globalThis.indexedDB
    else globalThis.indexedDB = prevIDB
  })

  let releaseIdbRead
  const memRows = new Map([
    ['u-r2:topics', {
      cacheKey: 'u-r2:topics',
      userId: 'u-r2',
      key: 'topics',
      updatedAt: Date.now() - 28 * 3600 * 1000, // 超 20h 旧缓存
      value: {
        revision: 10,
        items: [{ id: 't1', title: '缓存选题', thumbUrl: 'https://expired.tos/t1.jpg' }],
      },
    }],
  ])

  globalThis.indexedDB = {
    open() {
      const req = {}
      queueMicrotask(() => {
        req.result = {
          objectStoreNames: { contains: () => true },
          transaction() {
            return {
              objectStore() {
                return {
                  get(k) {
                    const greq = {}
                    Promise.resolve(releaseIdbRead).then(() => {
                      greq.result = memRows.get(k)
                      greq.onsuccess?.()
                    })
                    return greq
                  },
                }
              },
            }
          },
        }
        req.onsuccess?.()
      })
      return req
    },
  }

  // 场景 A（R2-1）：t=0 启动 preloadPage（startVersion=0），t=10ms IndexedDB 回填 rev=10 旧快照，t=30ms 网络返回最新 rev=15
  const storeA = createPageStore()
  let resolveNetwork
  let resolveIdbGate
  releaseIdbRead = new Promise(r => { resolveIdbGate = r })

  t.mock.method(globalThis, 'fetch', async () => new Promise(resolve => {
    resolveNetwork = resolve
  }))

  const preloadTask = preloadPage(storeA, 'topics')
  const hydrateTask = hydratePageStore('u-r2', storeA)
  await Promise.resolve()

  // IndexedDB 先完成回填旧快照 rev=10（hydrating=true 不应递增 version）
  resolveIdbGate()
  await hydrateTask
  assert.equal(storeA('topics').read().revision, 10)
  assert.equal(storeA('topics').version, 0)

  // 网络返回最新 rev=15，必须正常写入而不被误判过期丢弃
  resolveNetwork(Response.json({
    revision: 15,
    items: [{ id: 't1', title: '最新网络选题', thumbUrl: 'https://fresh.tos/t1.jpg' }],
  }))
  await preloadTask
  assert.equal(storeA('topics').read().revision, 15)
  assert.equal(storeA('topics').read().items[0].thumbUrl, 'https://fresh.tos/t1.jpg')
  assert.equal(storeA('topics').version, 1)

  // 场景 B（R2-2）：初始路由直接停在 activePage='topics' 且刚从超 20h 旧快照恢复（needsFullRefresh=true），scheduleIdlePreload 仍会发全量请求刷新直链
  releaseIdbRead = Promise.resolve()
  const storeB = createPageStore()
  storeB._hydratedPromise = hydratePageStore('u-r2', storeB)
  await storeB._hydratedPromise
  assert.equal(storeB('topics').needsFullRefresh, true)
  assert.equal(storeB('topics').read().items[0].thumbUrl, undefined)

  const requestedUrls = []
  t.mock.method(globalThis, 'fetch', async url => {
    requestedUrls.push(String(url))
    return Response.json({
      revision: 10,
      items: [{ id: 't1', title: '缓存选题', thumbUrl: 'https://fresh-reissued.tos/t1.jpg' }],
    })
  })

  const ctrl = new AbortController()
  t.after(() => ctrl.abort())
  scheduleIdlePreload(storeB, { activePage: 'topics', signal: ctrl.signal })

  const deadline = Date.now() + 1500
  while (!requestedUrls.some(u => u.includes('topics=1')) && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 30))
  }
  ctrl.abort()

  assert.ok(requestedUrls.includes('/api/workbench?topics=1'), '应发起不带 sinceRevision 的全量刷新请求')
  assert.equal(storeB('topics').needsFullRefresh, false)
  assert.equal(storeB('topics').read().items[0].thumbUrl, 'https://fresh-reissued.tos/t1.jpg')
})


