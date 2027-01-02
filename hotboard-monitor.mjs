import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { resolveDataDirectory } from './db.mjs'
import { libraryPosts, matchesLibraryPost } from './hotboard-library.mjs'
import { shanghaiDate } from './src/topic-week.js'
import { MONITOR_CATEGORIES, networks, intervals, defaultMinLikes, sourcesFor } from './src/hot-monitor-options.js'
import { asBoard, classifyMonitor, monitorRanks } from './hotboard-monitor-rank.mjs'

const hour = 3600000,
  day = 24 * hour
const iso = (ms) => new Date(ms).toISOString()
const text = (v, n = 150) => (typeof v === 'string' ? v.trim().slice(0, n) : '')
const count = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null)
const platforms = Object.keys(networks)
const validId = {
  douyin: /^MS4w[\w-]{16,140}$/,
  xiaohongshu: /^[a-f\d]{24}$/i,
  bilibili: /^[1-9]\d{0,19}$/,
  youtube: /^UC[\w-]{22}$/,
  x: /^[1-9]\d{0,21}$/,
  instagram: /^[1-9]\d{0,21}$/,
  tiktok: /^[1-9]\d{0,21}$/,
}
function invalid(message, status = 400) {
  throw Object.assign(new Error(message), { status })
}
function cleanUrl(raw, p, profile = false) {
  if (!raw || typeof raw !== 'string' || raw.length > 2048 || !URL.canParse(raw)) return ''
  const url = new URL(raw)
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    ![p + '.com', 'www.' + p + '.com', ...(p === 'bilibili' ? ['space.bilibili.com'] : [])].includes(url.hostname)
  )
    return ''
  const v = p === 'youtube' && url.pathname === '/watch' && url.searchParams.get('v')
  url.search = v && /^[\w-]{11}$/.test(v) ? '?v=' + v : ''
  url.hash = ''
  if (profile && !/^\/(?:user\/(?:profile\/)?|channel\/)?@?[\w.-]+\/?$/.test(url.pathname)) return ''
  return url.href
}
function profileFor(p, id, raw) {
  if (id) {
    if (p === 'douyin') return 'https://www.douyin.com/user/' + id
    if (p === 'xiaohongshu') return 'https://www.xiaohongshu.com/user/profile/' + id
    if (p === 'bilibili') return 'https://space.bilibili.com/' + id
    if (p === 'youtube') return 'https://www.youtube.com/channel/' + id
  }
  return cleanUrl(raw, p, true)
}
function parseList(p, input) {
  if (typeof input !== 'string' || input.length > 120000) invalid('关注名单过长，请缩短后整份粘贴')
  const entries = new Map()
  for (const line of input
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter(Boolean)) {
    const [authorId, url, ...name] = line.split(/[\s,，]+/)
    if (!validId[p].test(authorId)) invalid(networks[p] + ' 需要平台稳定编号，请检查第 ' + (entries.size + 1) + ' 行')
    const profileUrl = profileFor(p, authorId, url)
    if (
      (p === 'x' && !/^https:\/\/(?:www\.)?x\.com\/[a-zA-Z0-9_]{1,15}\/?$/.test(profileUrl)) ||
      (p === 'instagram' && !/^https:\/\/(?:www\.)?instagram\.com\/[a-zA-Z0-9_.]{1,30}\/?$/.test(profileUrl)) ||
      (p === 'tiktok' && !/^https:\/\/(?:www\.)?tiktok\.com\/@[a-zA-Z0-9_.]{1,36}\/?$/.test(profileUrl)) ||
      !profileUrl ||
      (url && cleanUrl(url, p, true)?.replace(/\/$/, '') !== profileUrl.replace(/\/$/, ''))
    ) {
      invalid(networks[p] + ' 请核对编号与主页网址')
    }
    entries.set(authorId, { authorId, profileUrl, author: text(name.join(' '), 80) })
  }
  return [...entries.values()]
}
function validate(item) {
  const { platform: p, enabled, sources, hours, keywords } = item || {}
  if (
    !platforms.includes(p) ||
    typeof enabled !== 'boolean' ||
    !intervals.includes(hours) ||
    !Array.isArray(sources) ||
    sources.some((s) => !sourcesFor(p).includes(s)) ||
    (enabled && !sources.length)
  )
    invalid('请选择有效的平台、来源和采集频率')
  if (
    !Array.isArray(keywords) ||
    keywords.length > 24 ||
    keywords.some((x) => !text(x) || x.length > 60 || /[\r\n]|https?:|token=|cookie=/i.test(x)) ||
    (sources.includes('search') && !keywords.length)
  )
    invalid('搜索词每行一个，最多 24 个，每个 60 字以内')
  if (p === 'x' && item.minLikes !== undefined && count(item.minLikes) == null)
    invalid('X 最低点赞数请填写非负整数')
  return {
    platform: p,
    ...(p === 'x' && { minLikes: item.minLikes ?? defaultMinLikes }),
    enabled,
    sources: [...new Set(sources)],
    hours,
    keywords: [...new Set(keywords.map((x) => x.trim()))],
  }
}
function normalize(raw, p, source, now) {
  if (!raw || typeof raw !== 'object') return
  const t = Date.parse(raw.observedAt)
  if (!Number.isFinite(t) || t > now + 60000 || t < now - day) return
  const authorId = validId[p].test(String(raw.authorId || '')) ? String(raw.authorId) : ''
  const url = cleanUrl(raw.url, p)
  const postId = url && /^[\w-]{1,80}$/.test(raw.postId) && raw.postId ? String(raw.postId) : ''
  if (!postId && (!authorId || source !== 'profile')) return
  const followers = count(raw.followers)
  const published = Date.parse(raw.publishedAt)
  const publishedDay =
    /^\d{4}-\d\d-\d\d$/.test(raw.publishedDay) &&
    raw.publishedDay <= shanghaiDate(t) &&
    Number.isFinite(Date.parse(raw.publishedDay))
      ? raw.publishedDay
      : ''
  const row = {
    publishedDay,
    ...(raw.publishedDayEstimated === true && { publishedDayEstimated: true }),
    format: text(raw.format, 40),
    repost: raw.repost === true,
    duplicateOf: text(raw.duplicateOf, 80),
    platform: p,
    source,
    authorId,
    author: text(raw.author, 100),
    profileUrl: profileFor(p, authorId, raw.profileUrl),
    postId,
    url: postId ? url : '',
    title: text(raw.title, 600),
    pinned: raw.pinned === true,
    observedAt: iso(t),
    publishedAt: published <= t && published > 0 ? iso(published) : '',
    followers,
    precision:
      followers == null
        ? 'missing'
        : raw.precision === 'exact' && p !== 'youtube'
          ? 'exact'
          : 'rounded',
    topics: Array.isArray(raw.topics)
      ? raw.topics
          .slice(0, 16)
          .map((x) => text(x, 64))
          .filter(Boolean)
      : [],
    categories: Array.isArray(raw.categories) ? raw.categories.filter((c) => MONITOR_CATEGORIES.includes(c)) : [],
  }
  for (const field of ['likes', 'views', 'comments', 'saves', 'shares', 'coins', 'impressions', 'reposts']) {
    row[field] = count(raw[field])
    row[field + 'Precision'] =
      row[field] == null ? 'missing' : raw[field + 'Precision'] === 'rounded' ? 'rounded' : 'exact'
  }
  if (postId) Object.assign(row, classifyMonitor(row))
  return row
}
function safeReason(reason, blocked) {
  if (reason === '平台标记为广告，已跳过') return reason
  if (reason.includes('独立小号')) return '请在 Mac mini 指定独立小号，再恢复此来源'
  if (/主页|原作者/.test(reason)) return '主页或作者编号未核实，请检查链接'
  if (/采集器执行/.test(reason)) return '采集器执行失败，请检查采集机组件'
  if (/验证码|验证|challenge|captcha/i.test(reason)) return '平台要求验证，请在采集机上核对小号后恢复'
  if (/登录|账号|login|sign in/i.test(reason)) return '采集小号未登录或身份不符，请检查账号'
  if (/限额|限流|频繁|429/.test(reason)) return '平台限流，请稍后恢复'
  if (/超时|timeout/i.test(reason)) return '读取超时，请检查采集机网络'
  if (/锁|忙|占用/.test(reason)) return '采集机忙，等待下次调度'
  return blocked ? '平台限制访问，请核对小号后恢复' : '未读到有效数据，请检查来源或采集机'
}
const defaults = (p) => ({
  platform: p,
  enabled: false,
  sources: sourcesFor(p),
  ...(p === 'x' && { minLikes: defaultMinLikes }),
  hours: 6,
  keywords:
    ['x', 'youtube', 'instagram', 'tiktok'].includes(p)
      ? ['AI video tutorial', 'AI design tutorial', 'vibe coding', 'AI slides', 'AI film', 'creative AI']
      : ['AI视频教程', 'AI设计教程', 'AI编程', 'AI做课件', 'AI短片', 'AI创意'],
})
export const monitorFile = (dir) => join(resolveDataDirectory(dir), 'hot-monitor.sqlite')

export function createMonitor({ dir, now = Date.now } = {}) {
  const root = resolveDataDirectory(dir)
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(monitorFile(root))
  db.exec(`
    PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS config(platform TEXT PRIMARY KEY, revision INTEGER, data TEXT, changed INTEGER);
    CREATE TABLE IF NOT EXISTS sources(platform TEXT, source TEXT, due INTEGER DEFAULT 0, cursor INTEGER DEFAULT 0,
      blocked INTEGER DEFAULT 0, success INTEGER, PRIMARY KEY(platform,source));
    CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, platform TEXT, source TEXT, started INTEGER, ended INTEGER,
      reason TEXT, received INTEGER, inserted INTEGER, target TEXT, keyword TEXT);
    CREATE INDEX IF NOT EXISTS run_history ON runs(platform,source,started);
    CREATE TABLE IF NOT EXISTS authors(platform TEXT, authorId TEXT, author TEXT, profileUrl TEXT, firstSeen TEXT,
      following INTEGER, checkedAt TEXT, lastProfile INTEGER DEFAULT 0, PRIMARY KEY(platform,authorId));
    CREATE TABLE IF NOT EXISTS candidates(platform TEXT,profileUrl TEXT,author TEXT,seen INTEGER,attempt INTEGER DEFAULT 0,
      PRIMARY KEY(platform,profileUrl));
    CREATE TABLE IF NOT EXISTS muted(platform TEXT, authorId TEXT, PRIMARY KEY(platform,authorId));
    CREATE TABLE IF NOT EXISTS names(platform TEXT,authorId TEXT,author TEXT,PRIMARY KEY(platform,authorId,author));
    CREATE TABLE IF NOT EXISTS observations(platform TEXT, source TEXT, entity TEXT, observedAt TEXT, day TEXT,
      authorId TEXT, postId TEXT, data TEXT, PRIMARY KEY(platform,source,entity,observedAt));
    CREATE INDEX IF NOT EXISTS obs_time ON observations(platform,observedAt);
    CREATE INDEX IF NOT EXISTS obs_author ON observations(platform,authorId,day);
    CREATE VIEW IF NOT EXISTS audience AS SELECT DISTINCT platform,authorId,day,observedAt,source,
      json_extract(data,'$.followers') AS followers,json_extract(data,'$.precision') AS precision
      FROM observations WHERE authorId!='' AND (source='profile' OR json_extract(data,'$.followers') IS NOT NULL);
    CREATE VIEW IF NOT EXISTS works AS SELECT platform,postId,min(observedAt) AS firstSeen,max(observedAt) AS updated
      FROM observations WHERE postId!='' GROUP BY platform,postId;
  `)
  const run = (sql, ...args) => db.prepare(sql).run(...args)
  const get = (sql, ...args) => db.prepare(sql).get(...args)
  const all = (sql, ...args) => db.prepare(sql).all(...args)
  function write(fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  }
  write(() => {
    for (const p of platforms) {
      run('INSERT OR IGNORE INTO config VALUES(?,0,?,0)', p, JSON.stringify(defaults(p)))
      // 保留历史回执。老配置只移除已停用的来源，不替用户开启新任务。
      const prev = get('SELECT revision,data FROM config WHERE platform=?', p)
      const cfg = JSON.parse(prev.data)
      const fresh = defaults(p)
      cfg.sources = prev.revision === 0 && !cfg.enabled ? fresh.sources : cfg.sources.filter(s => sourcesFor(p).includes(s))
      if (!cfg.sources.length) cfg.enabled = false
      if (p === 'x') cfg.minLikes ??= defaultMinLikes
      if (!cfg.keywords.length && (prev.revision === 0 || get("SELECT 1 FROM sources WHERE platform=? AND source='feed'", p))) cfg.keywords = fresh.keywords
      if (JSON.stringify(cfg) !== prev.data) {
        run('UPDATE config SET data=?,revision=revision+1,changed=? WHERE platform=?', JSON.stringify(cfg), now(), p)
      }
      run("DELETE FROM sources WHERE platform=? AND source IN ('feed','radar')", p)
      run("UPDATE runs SET ended=?,reason='来源已停用' WHERE platform=? AND source IN ('feed','radar') AND ended IS NULL", now(), p)
      for (const s of sourcesFor(p)) run('INSERT OR IGNORE INTO sources(platform,source) VALUES(?,?)', p, s)
    }
  })
  function expire(time) {
    run(
      "UPDATE runs SET ended=?,reason='采集机未在 10 分钟内回传' WHERE ended IS NULL AND started<?",
      time,
      time - 600000,
    )
  }
  function settings() {
    expire(now())
    return {
      platforms: all('SELECT * FROM config').map((c) => {
        const p = c.platform
        const stats = all('SELECT * FROM sources WHERE platform=?', p).filter(s => sourcesFor(p).includes(s.source)).map((s) => {
          const last = get(
            'SELECT started,ended,reason,received,inserted FROM runs WHERE platform=? AND source=? ORDER BY started DESC,rowid DESC LIMIT 1',
            p,
            s.source,
          )
          return { ...s, blocked: !!s.blocked, last }
        })
        const followed = all(
          'SELECT authorId,profileUrl,author,checkedAt FROM authors WHERE platform=? AND following=1 ORDER BY authorId',
          p,
        )
        const muted = all(`SELECT m.authorId, a.author FROM muted m LEFT JOIN authors a USING(platform,authorId)
          WHERE m.platform=? ORDER BY m.rowid DESC`, p)
        return { ...JSON.parse(c.data), revision: c.revision, stats, followed, muted }
      }),
    }
  }
  function authorUpsert(p, r, seen) {
    run(
      `INSERT INTO authors(platform,authorId,author,profileUrl,firstSeen) VALUES(?,?,?,?,?)
      ON CONFLICT(platform,authorId) DO UPDATE SET author=coalesce(nullif(excluded.author,''),author),
      profileUrl=coalesce(nullif(excluded.profileUrl,''),profileUrl), firstSeen=min(excluded.firstSeen,firstSeen)`,
      p,
      r.authorId,
      r.author,
      r.profileUrl,
      seen,
    )
    if (r.author) run('INSERT OR IGNORE INTO names VALUES(?,?,?)', p, r.authorId, r.author)
  }
  // 只接受管理员从已授权后台核对过的逐日数，网页采集器没有写入日终数的入口。
  function closingValues(p, input, time) {
    if (p === 'youtube' || typeof input !== 'string' || input.length > 120000) invalid('不支持该日终记录')
    for (const line of input
      .split(/\r?\n/)
      .map((x) => x.trim())
      .filter(Boolean)) {
      const [date, id, number, ...rest] = line.split(/[\s,，]+/)
      const cutoffAt = date + 'T23:59:59+08:00'
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        !Number.isFinite(Date.parse(cutoffAt)) ||
        shanghaiDate(cutoffAt) !== date ||
        date >= shanghaiDate(time) ||
        date < shanghaiDate(time - 30 * day) ||
        !/^\d+$/.test(number) ||
        count(Number(number)) == null ||
        rest.length ||
        !validId[p].test(id)
      ) {
        invalid(networks[p] + ' 日终记录请填近 30 个完整日内的日期、稳定编号和整数粉丝数')
      }
      const author = get('SELECT author,profileUrl FROM authors WHERE platform=? AND authorId=?', p, id)
      if (!author) invalid('日终记录中的账号尚未核实，请先核对关注名单或作者主页')
      const entity = 'close:' + id + ':' + date
      const existing = get('SELECT data FROM observations WHERE platform=? AND entity=?', p, entity)
      if (existing) {
        if (JSON.parse(existing.data).followers !== Number(number))
          invalid('该账号同一天的日终数有冲突，请核对来源', 409)
        continue
      }
      const row = {
        ...author,
        platform: p,
        source: 'closing',
        authorId: id,
        followers: Number(number),
        precision: 'exact',
        observedAt: iso(time),
        cutoffAt,
      }
      run(
        'INSERT INTO observations VALUES(?,?,?,?,?,?,?,?)',
        p,
        'closing',
        entity,
        row.observedAt,
        date,
        id,
        '',
        JSON.stringify(row),
      )
    }
  }
  // 保存稳定编号，不改平台关注状态或删除历史记录。设置草稿用版本冲突保护。
  function save(input) {
    if (input?.mute) {
      const { platform: p, authorId } = input.mute
      if (input.changes || !platforms.includes(p) || typeof authorId !== 'string' || !validId[p].test(authorId))
        invalid('请核对平台和作者编号')
      write(() => {
        if (!get('SELECT 1 FROM authors WHERE platform=? AND authorId=?', p, authorId))
          invalid('作者尚未核实，请刷新榜单后重试', 404)
        if (run('INSERT OR IGNORE INTO muted VALUES(?,?)', p, authorId).changes)
          run('UPDATE config SET revision=revision+1 WHERE platform=?', p)
      })
      return settings()
    }
    const changes = input?.changes
    if (!Array.isArray(changes) || !changes.length || changes.length > 7) invalid('请选择需要更新的平台')
    write(() => {
      const time = now()
      for (const change of changes) {
        const config = validate(change),
          p = config.platform
        const old = get('SELECT * FROM config WHERE platform=?', p)
        if (old.revision !== change.revision) invalid('配置已被更新，请重新打开设置核对', 409)
        const before = JSON.parse(old.data)
        if (change.unmute !== undefined) {
          if (!Array.isArray(change.unmute) || change.unmute.some(id => typeof id !== 'string' || !validId[p].test(id)))
            invalid('请核对要恢复的作者编号')
          for (const id of change.unmute) run('DELETE FROM muted WHERE platform=? AND authorId=?', p, id)
        }
        if (p === 'x' && change.minLikes === undefined) config.minLikes = before.minLikes
        const changed = JSON.stringify(config) !== old.data || change.following !== undefined
        run('UPDATE config SET revision=revision+1,data=?,changed=? WHERE platform=?', JSON.stringify(config), changed ? time : old.changed, p)
        for (const s of config.sources) {
          if (Array.isArray(change.resume) && change.resume.includes(s))
            run('UPDATE sources SET blocked=0,due=0 WHERE platform=? AND source=?', p, s)
          else if (!before.enabled || !before.sources.includes(s))
            run('UPDATE sources SET due=0 WHERE platform=? AND source=?', p, s)
          else if (before.hours !== config.hours && s !== 'profile' && s !== 'library') {
            run(
              'UPDATE sources SET due=max(0,due+?) WHERE platform=? AND source=?',
              (config.hours - before.hours) * hour,
              p,
              s,
            )
          }
        }
        if (change.following !== undefined) {
          const list = parseList(p, change.following)
          run('UPDATE authors SET following=0,checkedAt=? WHERE platform=? AND following=1', iso(time), p)
          for (const item of list) {
            authorUpsert(p, item, iso(time))
            run(
              'UPDATE authors SET following=1,checkedAt=? WHERE platform=? AND authorId=?',
              iso(time),
              p,
              item.authorId,
            )
          }
        }
        if (change.closing) closingValues(p, change.closing, time)
      }
    })
    return settings()
  }
  // 主页独立排队。首次发现立即留基线，以后每天北京时间 22 点起轮查，记录实际读数时间。
  function claim({ workerId }) {
    if (workerId !== 'macmini') invalid('仅支持指定采集机', 403)
    return write(() => {
      const time = now()
      expire(time)
      const today = Date.parse(shanghaiDate(time) + 'T22:00:00+08:00')
      const since = today > time ? today - day : today
      const candidates = all(
        `SELECT s.*, c.data FROM sources s JOIN config c USING(platform)
        WHERE s.blocked=0 AND s.due<=? AND s.source IN ('search','profile','library')
        AND NOT EXISTS(SELECT 1 FROM runs r WHERE r.platform=s.platform AND r.ended IS NULL)
        ORDER BY s.due,s.rowid`,
        time,
      )
      for (const s of candidates) {
        const config = JSON.parse(s.data),
          p = s.platform
        if (!config.enabled || !config.sources.includes(s.source)) continue
        const id = randomUUID(),
          targets = []
        let keyword = '',
          next = time + config.hours * hour
        if (s.source === 'profile') {
          let target = get(
            `SELECT authorId,profileUrl,author FROM authors WHERE platform=? AND profileUrl!=''
            AND NOT EXISTS(SELECT 1 FROM muted m WHERE m.platform=authors.platform AND m.authorId=authors.authorId)
            AND (following=1 OR EXISTS(SELECT 1 FROM observations o WHERE o.platform=authors.platform AND o.authorId=authors.authorId AND o.source NOT IN ('feed','radar')))
            AND lastProfile<? AND (following=1 OR firstSeen>=? OR authorId IN
              (SELECT authorId FROM observations WHERE platform=? AND source NOT IN ('feed','radar') AND postId!='' AND observedAt>=?
               GROUP BY authorId HAVING count(distinct postId)>=3))
            ORDER BY following IS 1 DESC,lastProfile,authorId LIMIT 1`,
            p,
            since,
            iso(time - 14 * day),
            p,
            iso(time - 30 * day),
          )
          if (!target) {
            target = get(
              `SELECT '' AS authorId,profileUrl,author FROM candidates WHERE platform=? AND attempt<? AND seen>=?
              AND NOT EXISTS(SELECT 1 FROM muted m JOIN authors a USING(platform,authorId)
                WHERE m.platform=candidates.platform AND a.profileUrl=candidates.profileUrl)
              ORDER BY attempt,seen LIMIT 1`,
              p,
              since,
              time - 14 * day,
            )
            if (!target) continue
            run('UPDATE candidates SET attempt=? WHERE platform=? AND profileUrl=?', time, p, target.profileUrl)
          }
          targets.push(target)
          run('UPDATE authors SET lastProfile=? WHERE platform=? AND authorId=?', time, p, target.authorId)
          next = time + 30000
        } else if (s.source === 'search') keyword = config.keywords[s.cursor % config.keywords.length]
        else if (s.source === 'library') {
          const posts = libraryPosts(root, p)
          const attempts = new Map(all("SELECT target,max(started) AS at FROM runs WHERE platform=? AND source='library' GROUP BY target", p).map(r => [r.target, r.at]))
          let target, oldest = time - config.hours * hour
          const hidden = mutedTargets(p)
          for (const item of posts.values()) {
            if (hidden.posts.has(item.postId)) continue
            const at = attempts.get(item.postId)
            if (at == null) { target = item; break }
            if (at <= oldest) { target = item; oldest = at }
          }
          if (!target) {
            run('UPDATE sources SET due=? WHERE platform=? AND source=?', time + 5 * 60000, p, s.source)
            continue
          }
          targets.push({ postId: target.postId, url: target.url })
          next = time + 5 * 60000
        }
        run('UPDATE sources SET cursor=cursor+1,due=? WHERE platform=? AND source=?', next, p, s.source)
        run(
          'INSERT INTO runs(id,platform,source,started,target,keyword) VALUES(?,?,?,?,?,?)',
          id,
          p,
          s.source,
          time,
          targets[0]?.postId || targets[0]?.authorId || targets[0]?.profileUrl || '',
          keyword,
        )
        return { id, platform: p, source: s.source, targets, keyword, ...(p === 'x' && s.source === 'search' && { minLikes: config.minLikes }), limit: s.source === 'library' ? 1 : 10 }
      }
      return null
    })
  }
  // 同一作品在其他来源缺作者编号时，仍按已核实的原帖编号一并隐藏。
  function mutedTargets(p) {
    const ids = new Set(), urls = new Set(), posts = new Set()
    for (const a of all('SELECT m.authorId,a.profileUrl FROM muted m LEFT JOIN authors a USING(platform,authorId) WHERE m.platform=?', p)) {
      ids.add(a.authorId)
      if (a.profileUrl) urls.add(a.profileUrl.replace(/\/$/, ''))
    }
    if (ids.size) for (const row of all(`SELECT DISTINCT o.postId FROM muted m JOIN observations o USING(platform,authorId)
      WHERE m.platform=? AND o.postId!=''`, p)) posts.add(row.postId)
    return {
      posts, ids,
      includes: r => ids.has(r.authorId) || posts.has(r.postId) || (!r.authorId && urls.has(r.profileUrl?.replace(/\/$/, ''))),
    }
  }
  function insertObservation(row, time, historic = false) {
    const { platform: p, source } = row
    if (!historic && row.profileUrl && ['instagram', 'tiktok', 'x'].includes(p)) {
      if (row.authorId) run('DELETE FROM candidates WHERE platform=? AND profileUrl=?', p, row.profileUrl)
      else if (!get('SELECT 1 FROM authors WHERE platform=? AND profileUrl=?', p, row.profileUrl)) {
        run(
          `INSERT INTO candidates(platform,profileUrl,author,seen) VALUES(?,?,?,?)
          ON CONFLICT(platform,profileUrl) DO UPDATE SET seen=excluded.seen`,
          p,
          row.profileUrl,
          row.author,
          time,
        )
      }
    }
    if (row.authorId) {
      if (historic && get('SELECT 1 FROM authors WHERE platform=? AND authorId=?', p, row.authorId)) {
        // 补历史只提前首次发现时间，不覆盖最近核实的昵称和个人主页。
        run('UPDATE authors SET firstSeen=min(firstSeen,?) WHERE platform=? AND authorId=?', row.observedAt, p, row.authorId)
      } else authorUpsert(p, row, row.observedAt)
    }
    if (!historic && source === 'profile' && row.authorId)
      run('UPDATE authors SET lastProfile=? WHERE platform=? AND authorId=?', time, p, row.authorId)
    return run(
      'INSERT OR IGNORE INTO observations VALUES(?,?,?,?,?,?,?,?)',
      p,
      source,
      row.postId ? 'p:' + row.postId : 'a:' + row.authorId,
      row.observedAt,
      shanghaiDate(row.observedAt),
      row.authorId,
      row.postId,
      JSON.stringify(row),
    ).changes
  }
  // 只供受控的本地导入脚本使用，不补造采集回执、关注关系、日终值或任务成功时间。
  function importHistory(records) {
    if (!Array.isArray(records)) invalid('历史数据格式错误')
    return write(() => {
      const time = now()
      let received = 0, inserted = 0
      const hidden = new Map()
      for (const raw of records) {
        const { platform: p, source } = raw || {}
        const at = Date.parse(raw?.observedAt)
        if (!platforms.includes(p) || !sourcesFor(p).includes(source) || !(at > 0 && at <= time)) continue
        if (p === 'youtube' && at < time - 30 * day) continue
        const row = normalize(raw, p, source, at)
        if (!row) continue
        if (!hidden.has(p)) hidden.set(p, mutedTargets(p))
        if (hidden.get(p).includes(row)) continue
        received++
        inserted += insertObservation(row, time, true)
      }
      return { received, inserted }
    })
  }
  function report({ workerId, id, result }) {
    if (workerId !== 'macmini') invalid('仅支持指定采集机', 403)
    if (typeof id !== 'string' || !Array.isArray(result?.rows) || result.rows.length > 250) invalid('采集回执格式错误')
    return write(() => {
      const time = now()
      const task = get('SELECT * FROM runs WHERE id=?', id)
      if (!task || !sourcesFor(task.platform).includes(task.source)) invalid('任务不存在', 404)
      if (task.ended) return { received: task.received, inserted: task.inserted, duplicate: true }
      const { platform: p, source } = task
      const hidden = mutedTargets(p)
      const qualified = result.rows
        .map((r) => normalize(r, p, source, time))
        .filter((r) => {
          if (!r) return false
          if (!task.target) return true
          if (source === 'library') return result.rows.length === 1 &&
            matchesLibraryPost(p, task.target, r) && Date.parse(r.observedAt) >= task.started - 60000 &&
            ['views','likes','comments','shares','saves','reposts','impressions','coins'].some(k => r[k] != null)
          return task.target === r.authorId || (r.authorId && task.target === r.profileUrl)
        })
      const rows = qualified.filter(r => !hidden.includes(r))
      let inserted = 0
      for (const row of rows) inserted += insertObservation(row, time)
      const blocked = result.blocked === true
      const reason = blocked || result.error || !qualified.length ? safeReason(text(result.error), blocked) : ''
      run('UPDATE runs SET ended=?,reason=?,received=?,inserted=? WHERE id=?', time, reason, rows.length, inserted, id)
      run(
        `UPDATE sources SET blocked=?,success=coalesce(?,success) WHERE platform=? AND source=?`,
        +blocked,
        qualified.length ? time : null,
        p,
        source,
      )
      if (blocked && source === 'profile' && task.target) {
        run('UPDATE authors SET lastProfile=0 WHERE platform=? AND authorId=?', p, task.target)
        run('UPDATE candidates SET attempt=0 WHERE platform=? AND profileUrl=?', p, task.target)
      }
      if (!qualified.length && !blocked && source === 'profile' && task.target) {
        run(
          'UPDATE authors SET lastProfile=0 WHERE platform=? AND authorId=? AND lastProfile=? AND (SELECT count(*) FROM runs WHERE platform=? AND target=? AND started>?)<2',
          p,
          task.target,
          task.started,
          p,
          task.target,
          time - day,
        )
        run('UPDATE sources SET due=? WHERE platform=? AND source=?', time + 5 * 60000, p, source)
      }
      return { received: rows.length, inserted, reason }
    })
  }
  function read(p, category = '', library = false, board = false) {
    if (!platforms.includes(p) || (category && !MONITOR_CATEGORIES.includes(category))) invalid('平台或分类无效')
    const time = now(),
      since = time - 6 * day
    const hidden = mutedTargets(p)
    const authors = all(`SELECT * FROM authors WHERE platform=? AND (following=1 OR firstSeen>=?
      OR authorId IN (SELECT authorId FROM observations WHERE platform=? AND source NOT IN ('feed','radar') AND observedAt>=?))`,
      p, iso(time - 30 * day), p, iso(time - 30 * day)).filter(a => !hidden.ids.has(a.authorId)).map((a) => ({
      ...a,
      following: a.following == null ? null : !!a.following,
    }))
    const rows = all(`SELECT data FROM observations WHERE platform=? AND observedAt>=?
      AND source NOT IN ('feed','radar') AND (source!='library' OR ?=1) ORDER BY observedAt`, p, iso(time - 30 * day), +library)
      .map(r => JSON.parse(r.data)).filter(r => !hidden.includes(r))
    // 仅由相对时间推算的日期留作原始观测，不作为已核实的发布日期排序。
    for (const row of rows) if (row.publishedDayEstimated) row.publishedDay = ''
    if (library && rows.length) {
      const posts = libraryPosts(root, p)
      for (const row of rows) {
        const original = posts.get(row.postId)
        if (original) row.inLibrary = true
        if (original?.categories.length) row.categories = original.categories
      }
    }
    const config = get('SELECT * FROM config WHERE platform=?', p)
    const { enabled, sources, hours } = JSON.parse(config.data)
    const complete =
      enabled &&
      config.changed < since &&
      sources.includes('search') &&
      sources.filter(s => s !== 'library').every((s) => {
        const times = all(
          'SELECT started,reason,ended FROM runs WHERE platform=? AND source=? AND started>=? ORDER BY started',
          p,
          s,
          since,
        )
        const gap = (s === 'profile' ? 24 : hours) * hour + 15 * 60000
        return (
          times.length > 0 &&
          times.every((t, i) => !t.reason && t.started - (times[i - 1]?.started || since) <= gap) &&
          time - times.at(-1).started <= gap
        )
      })
    const visible = new Set(rows.filter(r => r.authorId).map(r => r.authorId))
    const data = monitorRanks({ authors: authors.filter(a => a.following || visible.has(a.authorId)), rows, now: iso(time), platform: p, category, complete })
    data.updatedAt = rows.at(-1)?.observedAt || ''
    const output = board ? asBoard(data, rows, time) : data
    if (p === 'x') output.minLikes = JSON.parse(config.data).minLikes
    return output
  }
  function prune() {
    write(() => {
      const time = now()
      expire(time)
      run('DELETE FROM candidates WHERE seen<?', time - 14 * day)
      run("DELETE FROM observations WHERE platform='youtube' AND observedAt<?", iso(time - 30 * day))
      run(
        "DELETE FROM authors WHERE platform='youtube' AND following IS NOT 1 AND firstSeen<? AND NOT EXISTS(SELECT 1 FROM observations o WHERE o.platform=authors.platform AND o.authorId=authors.authorId)",
        iso(time - 30 * day),
      )
      run("DELETE FROM names WHERE platform='youtube'")
      run("DELETE FROM runs WHERE started<? AND (platform='youtube' OR started<?)", time - 30 * day, time - 90 * day)
    })
  }
  async function tick() { prune() }
  return { settings, save, claim, report, importHistory, read, tick, close: () => db.close() }
}
let active
export function hotMonitor() {
  const path = monitorFile()
  if (active?.path !== path) {
    active?.instance.close()
    active = { path, instance: createMonitor() }
  }
  return active.instance
}
export function startMonitor() {
  function refresh() {
    if (existsSync(monitorFile()))
      hotMonitor()
        .tick()
        .catch(() => console.warn('监测来源更新失败'))
  }
  refresh()
  setInterval(refresh, 15 * 60000).unref()
}
