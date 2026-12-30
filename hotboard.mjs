import { cloud, fail, getDataDirectory, readJson, storagePrefix, writeJsonBatch } from './storage.mjs'
import { kvReadRevision } from './db.mjs'
import { canonicalPostKey, isOwnAuthor } from './src/favorite-rules.js'
import { shanghaiDate, topicWeekStart } from './src/topic-week.js'
import { parseHotBoardImport } from './src/hot-board-import.js'
import { fetchRadarDay } from './hotboard-radar.mjs'
import { fromCandidate, rankWeek, shiftDay, workKey } from './hotboard-rank.mjs'

const manifest = storagePrefix + 'hotboard.json'
const libraryPath = storagePrefix + 'topics.json'
const weekPath = week => storagePrefix + 'hotboard-' + week + '.json'
const emptyIndex = () => ({ weeks: [], issues: [], missing: [] })
const emptyWeek = () => ({ rows: [] })
const bucket = row => topicWeekStart(row.publishedDay || row.day)
const recordKey = row => JSON.stringify([row.kind, workKey(row), row.day, row.source])
const oneHour = 3600000

// 同一数据源的更正可覆盖原记录；不同来源冲突时不能悄悄改掉另一份样本的日终粉丝。
function checkSheet(rows, week) {
  const works = new Map()
  const closes = new Map()
  const start = shiftDay(week, -1)
  for (const row of rows) {
    if (row.kind !== 'sheet') continue
    const key = workKey(row)
    const old = works.get(key)
    if (old && (old.authorId !== row.authorId || old.publishedDay !== row.publishedDay)) {
      fail('作品「' + row.title + '」与已导入的作者号或发布日期不一致', 409)
    }
    works.set(key, row)
    for (const [date, count] of [[start, row.startFollowers], [row.day, row.followers]]) {
      if (count == null) continue
      const id = row.platform + ':' + row.authorId + ':' + date
      if (closes.has(id) && closes.get(id) !== count) fail(row.author + ' 在 ' + date + ' 的粉丝数与已有记录冲突，请核实来源', 409)
      closes.set(id, count)
    }
  }
}

export function createHotBoard({ fetchDay = fetchRadarDay, now = Date.now } = {}) {
  let writing = Promise.resolve()
  let libraryCache
  let refresh
  let retryAfter = 0
  let lastWarning = ''

  function serialize(fn) {
    const result = writing.then(fn)
    writing = result.catch(() => {})
    return result
  }

  // 同一批的分周记录和索引在本地 SQLite 的同一个事务中提交。保留跨来源、跨日的观测。
  function save(rows, updateIndex) {
    return serialize(async () => {
      const { data: index, etag } = await readJson(manifest, emptyIndex, true)
      const byWeek = new Map()
      for (const row of rows) {
        const week = bucket(row)
        if (!byWeek.has(week)) byWeek.set(week, [])
        byWeek.get(week).push(row)
      }
      const entries = []
      const updatedAt = new Date(now()).toISOString()
      for (const [week, incoming] of byWeek) {
        const path = weekPath(week)
        const doc = await readJson(path, emptyWeek, true)
        const records = new Map(doc.data.rows.map(row => [recordKey(row), row]))
        let changed = false
        for (const row of incoming) {
          const key = recordKey(row)
          const prior = records.get(key)
          if (prior && JSON.stringify(prior) === JSON.stringify(row)) continue
          // 同一任务经常用多个关键词命中同一条作品，后来的精简行不能抹掉已取得的数据。
          if (prior && row.kind === 'search') {
            for (const field of ['author', 'authorId', 'followers', 'likes', 'views', 'saves', 'comments', 'shares']) {
              if ((row[field] === '' || row[field] == null) && prior[field] != null) row[field] = prior[field]
            }
          }
          records.set(key, row)
          changed = true
        }
        if (!changed) continue
        if (incoming.some(row => row.kind === 'sheet')) checkSheet(records.values(), week)
        entries.push({ path, data: { rows: [...records.values()], updatedAt }, etag: doc.etag })
        if (!index.weeks.includes(week)) index.weeks.push(week)
      }
      if (!entries.length && !updateIndex) return
      updateIndex?.(index)
      entries.push({ path: manifest, data: index, etag })
      await writeJsonBatch(entries)
    })
  }

  async function importSheet(raw) {
    let rows
    try { rows = parseHotBoardImport(raw, shanghaiDate(now())) }
    catch (error) { fail(error.message) }
    await save(rows.map(row => ({ ...row, kind: 'sheet' })))
    return { count: rows.length, weeks: [...new Set(rows.map(bucket))].sort().reverse() }
  }

  async function capture(items) {
    if (!Array.isArray(items) || !items.length) return
    const today = shanghaiDate(now())
    const rows = items.map(row => fromCandidate(row, today)).filter(Boolean)
    if (rows.length) await save(rows)
  }

  // 选题库只读。引用状态随原库刷新，已收集的榜单记录保存在自己的周档中。
  async function libraryIndex(today) {
    const dir = getDataDirectory()
    const etag = cloud ? null : kvReadRevision(libraryPath).etag
    if (!cloud && libraryCache?.dir === dir && libraryCache.etag === etag && libraryCache.today === today) return libraryCache.refs
    const { data } = await readJson(libraryPath)
    const refs = new Map()
    const rows = []
    const earliest = shiftDay(topicWeekStart(today), -28)
    for (const item of data?.items || []) {
      if (item.deletedAt || item.category !== '参考') continue
      const key = canonicalPostKey(item)
      if (!key) continue
      refs.set(key, { cover: item.hasThumb || item.thumbKey ? '/api/workbench?topicThumb=1&id=' + encodeURIComponent(item.id) : '' })
      if (!item.publishedAt && item.topicSource !== 'weekly_hot') continue
      if (String(item.publishedAt || item.capturedAt || item.createdAt || item.collectedOn || '').slice(0, 10) < earliest) continue
      const row = fromCandidate(item, today, true)
      if (row && (row.publishedDay || row.day) >= earliest) rows.push(row)
    }
    if (rows.length) await save(rows)
    libraryCache = { dir, etag, today, refs }
    return refs
  }

  async function updateIssues() {
    const today = shanghaiDate(now())
    const yesterday = shiftDay(today, -1)
    const firstDay = shiftDay(topicWeekStart(today), -14)
    const { data } = await readJson(manifest, emptyIndex)
    const pending = []
    for (let day = yesterday; day >= firstDay; day = shiftDay(day, -1)) {
      if (!data.issues.includes(day)) pending.push(day)
    }
    if (!pending.length) return
    const missing = []
    // 每次最多并行两期，优先准备最近的完整周。已经入库的期次不再请求。
    async function load() {
      while (pending.length) {
        const day = pending.shift()
        let rows
        try { rows = await fetchDay(day) }
        catch { missing.push(day); continue }
        const samples = rows.filter(r => !isOwnAuthor(r.author, r.authorId, r.platform)).map(row => ({ ...row, kind: 'radar' }))
        await save(samples, index => {
          index.issues = [...new Set([...index.issues.filter(d => d >= firstDay), day])]
          index.missing = index.missing.filter(d => d !== day && d >= firstDay)
        })
      }
    }
    await Promise.all([load(), load()])
    if (missing.length) await save([], index => { index.missing = missing })
  }

  function refreshIssues() {
    if (refresh) return refresh
    if (process.env.WORKBENCH_HOTBOARD_RADAR === '0' || retryAfter > now()) return
    refresh = updateIssues().then(() => { lastWarning = '' }).catch(error => {
      console.warn('热点榜单更新失败', error.message)
      lastWarning = '公开日报暂时无法更新，保留已有数据'
    }).finally(() => { refresh = null; retryAfter = now() + oneHour })
    return refresh
  }

  async function read(requested, canSeeTopics = true) {
    const today = shanghaiDate(now())
    const current = topicWeekStart(today)
    const prior = shiftDay(current, -7)
    const week = requested || prior
    if (!/^\d{4}-\d{2}-\d{2}$/.test(week) || !Number.isFinite(Date.parse(week)) || week !== topicWeekStart(week) || week > current || week < '2000-01-01') fail('请选择有效的周四开始日期')
    const library = canSeeTopics ? await libraryIndex(today) : new Map()
    const prev = shiftDay(week, -7)
    const [index, doc, before] = await Promise.all([readJson(manifest, emptyIndex), readJson(weekPath(week), emptyWeek), readJson(weekPath(prev), emptyWeek)])
    const weeks = [...new Set([current, prior, ...index.data.weeks])].sort().reverse()
    const available = data => canSeeTopics ? data.rows : data.rows.filter(r => r.kind !== 'library' && r.kind !== 'search')
    const ranked = rankWeek({ week, today, rows: available(doc.data), previous: available(before.data), library })
    const missed = index.data.missing.filter(day => day >= week && day <= ranked.asOf).length
    return {
      ...ranked, weeks, updatedAt: doc.data.updatedAt || '', refreshing: Boolean(refresh),
      warning: lastWarning || (missed ? '缺 ' + missed + ' 期公开日报，已保留其他来源' : ''),
    }
  }

  function schedule() {
    const run = () => {
      void libraryIndex(shanghaiDate(now())).catch(error => console.warn('热点榜单同步失败', error.message))
      void refreshIssues()
    }
    run()
    return setInterval(run, oneHour).unref()
  }
  return { read, capture, importSheet, schedule, refreshIssues }
}

export const hotBoard = createHotBoard()
