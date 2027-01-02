import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

process.env.WORKBENCH_DATA = mkdtempSync(join(tmpdir(), 'vf-sources-'))
const { fetchPublicSource, publicSources } = await import('../hotboard-public.mjs')
const { publicBoards } = await import('../hotboard-channels.mjs')

test.after(() => rmSync(process.env.WORKBENCH_DATA, { recursive: true, force: true }))

const resOf = (body, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })

test('fetchPublicSource 解析 RSS、Atom、JSON 来源并过滤脏链接与空数据', async () => {
  const rss = `<rss><channel>
    <item><title><![CDATA[<b>OpenAI</b> &amp; GPT]]></title><link>https://openai.com/a</link><description>&lt;p&gt;摘要&nbsp;1&lt;/p&gt;</description><pubDate>2026-05-01T10:00:00Z</pubDate></item>
    <item><title>重复项</title><link>https://openai.com/a</link><pubDate>2026-05-02T10:00:00Z</pubDate></item>
    <item><title>带凭据不安全</title><link>https://user:pass@openai.com/b</link></item>
    <item><title>非HTTP协议</title><link>javascript:alert(1)</link></item>
  </channel></rss>`
  const rssRows = await fetchPublicSource('openai', { fetchImpl: async (url, init) => {
    assert.equal(url, 'https://openai.com/news/rss.xml')
    assert.match(init.headers['user-agent'], /VectorForest/)
    return resOf(rss)
  }})
  assert.equal(rssRows.length, 1)
  assert.deepEqual(rssRows[0], {
    id: 'https://openai.com/a', title: 'OpenAI & GPT', url: 'https://openai.com/a',
    summary: '摘要 1', publishedAt: '2026-05-01T10:00:00.000Z'
  })

  const atom = `<feed>
    <entry><title>早发条目</title><link rel="self" href="https://www.producthunt.com/feed"/><link href="https://ph.com/1?a=1&amp;b=2"/><summary>首段</summary><updated>2026-05-01T00:00:00Z</updated></entry>
    <entry><title>晚发条目</title><link href="https://ph.com/2"/><content>正文回退</content><published>2026-05-03T00:00:00Z</published></entry>
  </feed>`
  const atomRows = await fetchPublicSource('producthunt', { fetchImpl: async () => resOf(atom) })
  assert.deepEqual(atomRows.map(r => [r.url, r.summary]), [
    ['https://ph.com/2', '正文回退'],
    ['https://ph.com/1?a=1&b=2', '首段']
  ])

  const ghRows = await fetchPublicSource('github', { fetchImpl: async () => resOf({
    items: [{ full_name: 'org/repo', html_url: 'https://github.com/org/repo', description: 'AI库', created_at: '2026-05-04T00:00:00Z', stargazers_count: 99, language: 'TS' }]
  })})
  assert.deepEqual(ghRows[0].metrics, { 星标: 99, 语言: 'TS' })

  await assert.rejects(() => fetchPublicSource('unknown', { fetchImpl: async () => resOf('') }), /渠道无效/)
  await assert.rejects(() => fetchPublicSource('openai', { fetchImpl: async () => resOf('err', 502) }), /HTTP 502/)
  await assert.rejects(() => fetchPublicSource('qbitai', { fetchImpl: async () => resOf('<rss></rss>') }), /无可用数据/)
})

test('publicBoards 指定渠道刷新、跨渠道隔离、历史补数、配置 revision 并发与失败回退', async () => {
  let clock = Date.parse('2026-06-01T00:00:00Z')
  const calls = []
  const mocks = {
    github: async () => [{ title: 'Repo A', url: 'https://github.com/a#readme', summary: 'A', publishedAt: '2026-06-01T00:00:00Z', metrics: { 星标: 42, 忽略: null } }],
    openai: async () => [{ title: 'News 1', url: 'https://openai.com/n1', summary: 'N1', publishedAt: '2026-05-30T00:00:00Z' }]
  }
  const sources = publicSources.filter(s => ['github', 'codex', 'openai'].includes(s.id))
  const boards = publicBoards({
    sources, now: () => clock,
    load: async id => { calls.push(id); return mocks[id]() }
  })

  // 指定渠道刷新与跨渠道隔离
  await boards.refresh('github', true)
  assert.deepEqual(calls, ['github'])
  let prod = await boards.read('products')
  let gh = prod.channels.find(c => c.id === 'github')
  const codex = prod.channels.find(c => c.id === 'codex')
  assert.equal(gh.rows.length, 1)
  assert.equal(gh.rows[0].url, 'https://github.com/a')
  assert.deepEqual(gh.rows[0].metrics, { 星标: '42' })
  assert.equal(codex.rows.length, 0)
  assert.equal(codex.checkedAt, '')

  // 冷却窗口内跳过重复刷新，超过 60s 手动可刷
  clock += 30_000
  await boards.refresh('github', true)
  assert.equal(calls.length, 1)

  // 历史补数：不覆盖同 URL 实时记录、不改 checkedAt，旧日期按 issueDay 排序
  const prevChecked = gh.checkedAt
  await boards.store('github', [
    { title: 'Repo A 旧标题', url: 'https://github.com/a', issueDay: '2026-05-01' },
    { title: 'Repo Old', url: 'https://github.com/old', issueDay: '2026-05-15', summary: '补数' }
  ], true)
  gh = (await boards.read('products')).channels.find(c => c.id === 'github')
  assert.equal(gh.checkedAt, prevChecked)
  assert.deepEqual(gh.rows.map(r => [r.title, r.historical, r.issueDay]), [
    ['Repo A', false, ''],
    ['Repo Old', true, '2026-05-15']
  ])

  // 失败回退：已有数据时保留上次结果并标记提示；空渠道失败时仅提示无旧数据
  clock += 120_000
  mocks.github = async () => { throw Error('upstream timeout') }
  mocks.codex = async () => []
  await boards.refresh('github', true)
  await boards.refresh('codex', true)
  prod = await boards.read('products')
  gh = prod.channels.find(c => c.id === 'github')
  const cx = prod.channels.find(c => c.id === 'codex')
  assert.equal(gh.rows.length, 2)
  assert.equal(gh.warning, '本次未取到新数据，保留上次结果')
  assert.equal(cx.rows.length, 0)
  assert.equal(cx.warning, '本次未取到新数据')

  // 配置 revision 乐观并发控制与禁用渠道跳过刷新
  const r1 = await boards.save({ id: 'openai', enabled: false, hours: 12, revision: 0 })
  assert.equal(r1.revision, 1)
  await assert.rejects(
    () => boards.save({ id: 'openai', enabled: true, hours: 3, revision: 0 }),
    err => err.status === 409 || /已变更/.test(err.message)
  )
  await boards.refresh('openai', true)
  assert.equal(calls.includes('openai'), false)

  // 空数据或非法数据写入拦截
  await assert.rejects(() => boards.store('openai', [{ title: '', url: 'bad-url' }]), /未读取到可用内容/)
})
