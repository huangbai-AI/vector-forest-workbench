// 由 Mac 安装包与 favorite-rules.js 一起提供。网页只传入账号和库内原帖编号。
const emit = data => console.log('VF:' + Buffer.from(JSON.stringify(data)).toString('base64'))
const day = ms => new Date(ms + 28800000).toISOString().slice(0, 10)
const REPEAT_STOP_STREAK = 12

function jitter(minMs, maxMs) {
  const lo = Math.max(0, Number(minMs) || 0)
  const hi = Math.max(lo, Number(maxMs) || lo)
  return Math.floor(lo + Math.random() * (hi - lo + 1))
}

async function waitCalm(page, stopped, minMs, maxMs) {
  const target = jitter(minMs, maxMs)
  let elapsed = 0
  while (elapsed < target) {
    if (stopped()) return false
    const step = Math.min(450, target - elapsed)
    await page.waitForTimeout(step)
    elapsed += step
  }
  return !stopped()
}

function blocked() {
  return /\/website-login\/captcha|\/website-login\/|\/login/i.test(location.pathname || '') ||
    /安全验证/.test(document.title || '') ||
    /请完成安全验证|请完成验证|请进行安全验证|扫码验证身份|为保护账号安全|访问受限|账号异常|网络环境存在风险|访问过于频繁|操作过于频繁|拖动滑块|验证码登录|登录后查看|请先登录/.test((document.body?.innerText || '').slice(0, 800)) ||
    [...document.querySelectorAll('iframe[src*="captcha"], #captcha_container, .captcha-container, .login-container .qrcode')].some(n => n.clientWidth && n.clientHeight && n.getClientRects().length)
}

function douyinPage() {
  if (location.pathname !== '/user/self' || new URL(location.href).searchParams.get('showTab') !== 'favorite_collection') return
  const selected = [...document.querySelectorAll('[role=tab][aria-selected=true]')].map(tab => tab.innerText.trim())
  if (!selected.includes('收藏') || !selected.includes('视频')) return
  const list = [...document.querySelectorAll('[data-e2e="scroll-list"]')].find(el => el.getClientRects().length)
  if (!list) return
  const rows = []
  for (const a of list.querySelectorAll('a[href*="/video/"]')) {
    const id = a.pathname.match(/^\/video\/(\d+)/)?.[1]
    if (!id) continue
    const li = a.closest('li') || a
    let fiber = li[Object.keys(li).find(k => k.startsWith('__reactFiber'))]
    while (fiber && !fiber.memoizedProps?.itemInfo) fiber = fiber.return
    const info = fiber?.memoizedProps?.itemInfo
    if (info?.awemeId !== id || !info.createTime) { rows.push({ id, pending: true }); continue }
    let rawLikes = info.stats?.diggCount ?? info.statistics?.diggCount ?? info.awemeControl?.diggCount ?? null
    if (rawLikes === null || rawLikes === undefined) {
      const firstLine = (li.innerText || '').split('\n').map(s => s.trim()).find(Boolean) || ''
      if (/^(?:赞|点赞|首赞|抢首赞|\d+(?:\.\d+)?\s*[万w千k]?\+?)$/i.test(firstLine)) rawLikes = firstLine
    }
    rows.push({
      id,
      time: info.createTime * 1000,
      likesRaw: rawLikes,
      title: info.itemTitle || info.desc,
      description: info.desc,
      author: info.authorInfo?.nickname,
      authorId: info.authorInfo?.uid || info.authorInfo?.secUid,
      cover: info.video?.coverUrlList?.[0],
    })
  }
  return { rows, end: /暂时没有更多|没有更多了|暂无收藏|还没有收藏/.test(list.parentElement.innerText) }
}

function scrollDouyin() {
  let el = [...document.querySelectorAll('[data-e2e="scroll-list"]')].find(e => e.getClientRects().length)
  while (el && !(el.scrollHeight > el.clientHeight + 10 && /auto|scroll/.test(getComputedStyle(el).overflowY))) el = el.parentElement
  el ||= document.scrollingElement
  el.scrollTop = el.scrollHeight
  el.dispatchEvent(new Event('scroll'))
}

function redPage() {
  const user = document.querySelector('#app')?.__vue_app__?.config.globalProperties.$pinia?._s.get('user')
  if (user?.activeTab?.index !== 1 || new URL(location.href).searchParams.get('tab') !== 'fav' ||
      !location.pathname.endsWith('/' + user.noteQueries[1]?.userId)) return
  const notes = user.notes[1]
  return {
    rows: notes.map(n => ({
      id: n.noteCard?.noteId || n.id,
      type: n.noteCard?.type,
      token: n.xsecToken,
      likesRaw: n.noteCard?.interactInfo?.likedCount ?? null,
      title: n.noteCard?.displayTitle || '',
      author: n.noteCard?.user?.nickname || n.noteCard?.user?.nickName,
      authorId: n.noteCard?.user?.userId,
      cover: n.noteCard?.cover?.urlDefault,
    })),
    end: user.noteQueries[1].hasMore === false,
  }
}

async function redDetail(page, id) {
  // 从自己的收藏卡片打开详情（支持视频与图文笔记）。只接收当前原帖的发布时间，不能用收藏时间代替。
  const selector = 'section.note-item a.cover[href*="/' + id + '"]'
  const opened = await page.evaluate(({ id, selector }) => {
    const user = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('user')
    const link = document.querySelector(selector)
    if (!link || !link.pathname.endsWith('/' + id) || user.activeTab.index !== 1 ||
        !location.pathname.endsWith('/' + user.noteQueries[1]?.userId)) return false
    link.scrollIntoView({ block: 'center', behavior: 'instant' })
    link.click()
    return true
  }, { id, selector })
  if (!opened) return { missingCard: true }
  let row = {}
  for (let wait = 0; wait < 10; wait++) {
    await page.waitForTimeout(450)
    if (await page.evaluate(blocked)) return { blocked: true }
    row = await page.evaluate(id => {
      const stores = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s
      const detail = stores.get('note')
      const note = detail?.noteDetailMap[id]?.note
      if (detail?.currentNoteId !== id || note?.noteId !== id || !['video', 'normal'].includes(note.type) || !note.time) return {}
      const card = stores.get('user').notes[1].find(n => n.noteCard?.noteId === id)?.noteCard
      const noteCover = card?.cover?.urlDefault || note.imageList?.[0]?.urlDefault || note.imageList?.[0]?.urlPre
      return {
        id,
        noteType: note.type === 'video' ? 'video' : 'normal',
        time: note.time,
        likesRaw: note.interactInfo?.likedCount ?? card?.interactInfo?.likedCount ?? null,
        title: note.title || card?.displayTitle || note.desc,
        description: [note.desc, ...(note.tagList || []).map(tag => tag.name)].filter(Boolean).join(' '),
        author: note.user?.nickname || note.user?.nickName || card?.user?.nickname || card?.user?.nickName,
        authorId: note.user?.userId || card?.user?.userId,
        cover: noteCover,
      }
    }, id)
    if (row.time) break
  }
  if (await page.evaluate(() => !!document.querySelector('.note-detail-mask'))) {
    await page.press('body', 'Escape')
    await page.waitForFunction(() => !document.querySelector('.note-detail-mask') && new URL(location.href).searchParams.get('tab') === 'fav', undefined, { timeout: 6000 })
  }
  return row
}

async function readList(page, platform, known, cache, report, stopped, repair, options = {}) {
  if (platform !== 'douyin' && platform !== 'xiaohongshu') return
  const dy = platform === 'douyin'
  const name = dy ? '抖音' : '小红书'
  const skipThemeFilter = Boolean(options.skipThemeFilter)
  const fullScan = Boolean(options.fullScan)
  const byPlatMin = options.minLikesByPlatform && typeof options.minLikesByPlatform === 'object'
    ? Number(options.minLikesByPlatform[platform])
    : NaN
  const minLikes = Number.isFinite(byPlatMin) && byPlatMin >= 0
    ? Math.floor(byPlatMin)
    : (Number.isFinite(options.minLikes) && options.minLikes >= 0 ? Math.floor(options.minLikes) : (FAVORITE_MIN_LIKES[platform] ?? 0))
  const repeatStopStreak = Number.isFinite(options.repeatStopStreak) && options.repeatStopStreak > 0
    ? options.repeatStopStreak
    : REPEAT_STOP_STREAK
  // 仅将本次启动前就已在库内或本机历史已扫记录中的帖子算作“上次同步已读位置”；区分硬性跳过（超期/本人）与仅主题跳过（theme:前缀）
  const previouslySynced = new Set(known)
  for (const entry of cache) {
    if (!entry) continue
    if (entry.startsWith('theme:')) {
      if (!skipThemeFilter) previouslySynced.add(entry.slice(6))
    } else {
      previouslySynced.add(entry)
    }
  }
  const stats = { platform, read: 0, duplicates: 0, unknown: 0, filtered: 0, added: 0, message: '正在打开' + name }
  const seen = new Set()
  const pendingRetries = new Map()
  const today = day(Date.now())
  const defaultThreeMonthStart = favoriteStart(today)
  const screenOpts = {
    skipThemeFilter,
    minLikes,
    ...(options.minLikesByPlatform ? { minLikesByPlatform: options.minLikesByPlatform } : {}),
    ...(options.sinceDate !== undefined ? { sinceDate: options.sinceDate } : {}),
    ...(options.publishWindow !== undefined ? { publishWindow: options.publishWindow } : {}),
    ...(options.noDateLimit !== undefined ? { noDateLimit: Boolean(options.noDateLimit) } : {}),
  }
  let batch = []
  function flush(message) {
    stats.message = message
    report({ ...stats, items: batch })
    batch = []
  }
  const restricted = name + '需要登录或验证，请在 ego lite 完成后重试'
  flush(stats.message)
  try {
    if (dy) await page.goto('https://www.douyin.com/user/self?showTab=favorite_collection')
    else {
      await page.goto('https://www.xiaohongshu.com/explore')
      const ownPath = () => [...document.querySelectorAll('a[href*="/user/profile/"]')].find(a => a.innerText.trim() === '我')?.pathname
      await page.waitForFunction(ownPath, undefined, { timeout: 12000 })
      const path = await page.evaluate(ownPath)
      if (!/^\/user\/profile\/[a-f\d]{24}$/i.test(path)) return flush(restricted)
      if (!await waitCalm(page, stopped, 2200, 3400)) return flush('已停止')
      await page.goto('https://www.xiaohongshu.com' + path + '?tab=fav&subTab=note')
    }
    const read = dy ? douyinPage : redPage
    let idle = 0, missing = 0, detailOpens = 0, consecutiveRepeated = 0
    for (;;) {
      if (stopped()) return flush('已停止')
      if (await page.evaluate(blocked)) return flush(restricted)
      const result = await page.evaluate(read)
      if (!result || (!result.rows.length && !result.end)) {
        if (++idle >= 15) return flush(name + '未读到收藏列表，请检查登录及收藏页')
        await page.waitForTimeout(800)
        continue
      }
      let fresh = 0
      for (let row of result.rows) {
        if (!row.id || seen.has(row.id)) continue
        // 卡片数据尚未加载完时先留最多 2 轮重试机会，避免滚动途中漏读
        if ((dy && row.pending) || (!dy && !row.type)) {
          const tries = (pendingRetries.get(row.id) || 0) + 1
          pendingRetries.set(row.id, tries)
          if (tries <= 2 && !result.end) continue
        }
        seen.add(row.id)
        fresh++
        if (!dy && !['video', 'normal'].includes(row.type)) continue
        const key = platform + ':' + row.id
        stats.read++

        if (known.has(key)) {
          stats.duplicates++
          if (row.token && repair.has(key)) {
            repair.delete(key)
            consecutiveRepeated = 0
            batch.push({ sourcePostId: key, noteToken: row.token, repair: true })
            if (batch.length >= 10) flush('补齐原帖链接')
          } else if (previouslySynced.has(key)) {
            consecutiveRepeated++
            if (!fullScan && consecutiveRepeated >= repeatStopStreak) return flush('已读完')
          }
          continue
        }

        const ownPost = isOwnAuthor(row.author, row.authorId, platform)
        const hardCached = cache.has(key)
        const themeCached = !skipThemeFilter && cache.has('theme:' + key)
        if (ownPost || hardCached || themeCached) {
          if (ownPost) {
            cache.add(key)
            cache.delete('theme:' + key)
          }
          stats.filtered++
          if (previouslySynced.has(key)) {
            consecutiveRepeated++
            if (!fullScan && consecutiveRepeated >= repeatStopStreak) return flush('已读完')
          }
          continue
        }

        // 这是上次同步之后新收藏的帖子（或开启不过滤主题后需重检的旧主题跳过帖），重置连续历史重复计数
        consecutiveRepeated = 0

        // 个人主动收藏默认不设点赞门槛（minLikes=0）；仅在显式传入 minLikes > 0 时按点赞数前置过滤
        const listLikes = parseFavoriteLikes(row.likesRaw ?? row.likes)
        if (minLikes > 0 && listLikes !== null && listLikes < minLikes) {
          cache.add(key)
          cache.delete('theme:' + key)
          stats.filtered++
          continue
        }

        const noteToken = row.token
        const cardType = row.type
        if (!dy) {
          if (stopped()) return flush('已停止')
          if (await page.evaluate(blocked)) return flush(restricted)
          detailOpens++
          row = await redDetail(page, row.id)
          if (row.blocked) return flush(restricted)
        }
        const finalLikes = parseFavoriteLikes(row.likesRaw ?? row.likes) ?? listLikes
        if (!row.time || !Number.isFinite(row.time) || (minLikes > 0 && finalLikes === null)) {
          stats.unknown++
          if (row.time && Number.isFinite(row.time)) missing = 0
          else missing++
        } else {
          missing = 0
          const finalType = dy ? 'video' : (row.noteType || (cardType === 'normal' ? 'normal' : 'video'))
          const item = {
            sourcePostId: key,
            noteToken,
            type: finalType,
            ...(finalLikes !== null ? { likes: finalLikes } : {}),
            publishedAt: day(row.time),
            title: (row.title || '').trim().slice(0, 300),
            description: (row.description || '').slice(0, 1000),
            author: row.author?.slice(0, 100),
            authorId: row.authorId,
            cover: row.cover?.slice(0, 2048),
          }
          const { skip } = screenFavorite(item, today, screenOpts)
          if (skip === 'unknown' || skip === 'invalid') stats.unknown++
          else if (skip) {
            // 硬性淘汰（低赞/早于默认3个月超期/本人）直接存 key；临时短窗口（7天/30天）跳过不写入永久硬缓存；仅主题未命中存 theme:key
            if (skip === 'low_likes' || skip === 'own' || (skip === 'old' && item.publishedAt < defaultThreeMonthStart)) {
              cache.add(key)
              cache.delete('theme:' + key)
            } else if (skip === 'unrelated' && !skipThemeFilter) {
              cache.add('theme:' + key)
            }
            stats.filtered++
          } else {
            known.add(key)
            cache.delete('theme:' + key)
            batch.push(item)
            stats.added++
          }
        }
        if (!dy) {
          options.saveCache?.()
          if (detailOpens % 8 === 0) {
            if (!await waitCalm(page, stopped, 18000, 26000)) return flush('已停止')
          } else if (!await waitCalm(page, stopped, 10000, 16000)) {
            return flush('已停止')
          }
        }
        if (missing >= 5) return flush(row.missingCard ? '收藏卡片未显示，已暂停' : '未能核实原帖信息，已暂停')
        if (batch.length >= 10 || (!dy && (stats.read % 5 === 0 || (batch.length && stats.added === 1)))) flush('读取中')
      }
      if (result.end) return flush('已读完')
      if (!fresh && ++idle >= 3) return flush('列表未继续加载，已保留读到的部分')
      if (fresh) idle = 0
      flush('读取中')
      if (dy) await page.evaluate(scrollDouyin)
      else await page.evaluate(count => {
        const u = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('user')
        if (u.activeTab.index !== 1 || u.notes[1].length > count) return
        const cards = document.querySelectorAll('section.note-item a.cover')
        cards[cards.length - 1]?.scrollIntoView({ block: 'start', behavior: 'instant' })
      }, result.rows.length)
      if (!await waitCalm(page, stopped, 6500, 9500)) return flush('已停止')
    }
  } catch (error) {
    flush(name + '读取中断，请检查登录、验证或网络')
    if (error.code?.includes('CONTROL') || error.code?.includes('OWNERSHIP')) throw error
  }
}

async function syncFavorites(input) {
  const { existsSync, readFileSync, writeFileSync, mkdirSync } = await import('node:fs')
  const { homedir } = await import('node:os')
  const folder = homedir() + '/Library/Application Support/VectorForest/Favorites'
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const file = folder + '/' + input.accountId + '.txt'
  if (input.clearCache) {
    writeFileSync(file, '', { mode: 0o600 })
  }
  const cache = new Set(!input.clearCache && existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [])
  const saveCache = () => writeFileSync(file, [...cache].join('\n'), { mode: 0o600 })
  const known = new Set(input.known)
  const stopped = () => existsSync(input.stopPath)
  const requested = Array.isArray(input.platforms)
    ? input.platforms.filter(p => p === 'douyin' || p === 'xiaohongshu')
    : []
  const platforms = requested.length ? [...new Set(requested)] : ['douyin', 'xiaohongshu']
  const rawMinByPlat = input.minLikesByPlatform && typeof input.minLikesByPlatform === 'object'
    ? input.minLikesByPlatform
    : {}
  const minLikesByPlatform = {
    douyin: Number.isFinite(Number(rawMinByPlat.douyin)) && Number(rawMinByPlat.douyin) >= 0 ? Math.floor(Number(rawMinByPlat.douyin)) : 0,
    xiaohongshu: Number.isFinite(Number(rawMinByPlat.xiaohongshu)) && Number(rawMinByPlat.xiaohongshu) >= 0 ? Math.floor(Number(rawMinByPlat.xiaohongshu)) : 0,
  }
  const task = await taskSpace('向量森林 · 同步收藏 ' + Date.now())
  const page = task.page('p1')
  try {
    for (let idx = 0; idx < platforms.length; idx++) {
      if (stopped()) break
      // 对齐 Mac mini 低频抓取规则：平台切换之间保持 24~36 秒随机人类冷却
      if (idx > 0 && !await waitCalm(page, stopped, 24000, 36000)) break
      const plat = platforms[idx]
      await readList(page, plat, known, cache, emit, stopped, new Set(input.repair), {
        skipThemeFilter: Boolean(input.skipThemeFilter),
        fullScan: Boolean(input.clearCache),
        minLikes: minLikesByPlatform[plat] ?? 0,
        minLikesByPlatform,
        ...(input.sinceDate !== undefined ? { sinceDate: input.sinceDate } : {}),
        ...(input.publishWindow !== undefined ? { publishWindow: input.publishWindow } : {}),
        ...(input.noDateLimit !== undefined ? { noDateLimit: Boolean(input.noDateLimit) } : {}),
        saveCache,
      })
      saveCache()
    }
  } finally {
    await task.finish({ keep: [] })
  }
  emit({ done: true, stopped: stopped() })
}
