// 按登录账号隔离的本机 IndexedDB 栏目快照暂存：重启应用后点选题中台等栏目 0ms 秒出旧快照，后台再用 sinceRevision 极速对账增量。
import { DEFAULT_COVER_PRELOAD_COUNT, cancelPendingTopicCoverPreloads, preloadTopicCovers } from './topic-cover-preloader.js'

const DB_NAME = 'vf-workbench-page-cache-v1'
const STORE_NAME = 'snapshots'
const HYDRATE_TOTAL_TIMEOUT_MS = 250
const THUMB_URL_TTL_MS = 20 * 60 * 60 * 1000
export const PERSISTED_PAGE_KEYS = ['topics', 'deals', 'skills', 'analytics', 'opsMonitor']

let dbPromise = null
let dbHostRef = null
const userCacheEpochs = new Map()

function getUserEpoch(userId) {
  return userCacheEpochs.get(userId) || 0
}

function bumpUserEpoch(userId) {
  cancelPendingTopicCoverPreloads({ clearLoaded: true })
  const next = getUserEpoch(userId) + 1
  userCacheEpochs.set(userId, next)
  return next
}

function hasIndexedDB() {
  try {
    return typeof indexedDB !== 'undefined' && indexedDB !== null && typeof indexedDB.open === 'function'
  } catch {
    return false
  }
}

function openCacheDb() {
  if (!hasIndexedDB()) return Promise.resolve(null)
  if (dbPromise && dbHostRef === indexedDB) return dbPromise
  dbHostRef = indexedDB
  const pending = new Promise(resolve => {
    try {
      const req = indexedDB.open(DB_NAME, 1)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'cacheKey' })
        }
      }
      req.onsuccess = () => {
        const db = req.result
        if (db) {
          const reset = () => {
            if (dbPromise === pending) dbPromise = null
          }
          db.onclose = reset
          db.onversionchange = () => {
            reset()
            try { db.close() } catch {}
          }
        }
        resolve(db || null)
      }
      req.onerror = () => {
        if (dbPromise === pending) dbPromise = null
        resolve(null)
      }
      req.onblocked = () => {
        if (dbPromise === pending) dbPromise = null
        resolve(null)
      }
    } catch {
      dbPromise = null
      resolve(null)
    }
  })
  dbPromise = pending
  return pending
}

function readCachedRecord(db, cacheKey) {
  return new Promise(resolve => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly')
      const req = tx.objectStore(STORE_NAME).get(cacheKey)
      req.onsuccess = () => resolve(req.result || null)
      req.onerror = () => resolve(null)
      tx.onabort = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

function writeCachedRecord(db, record, expectedEpoch) {
  if (getUserEpoch(record.userId) !== expectedEpoch) return Promise.resolve(false)
  return new Promise(resolve => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      if (getUserEpoch(record.userId) !== expectedEpoch) {
        try { tx.abort() } catch {}
        resolve(false)
        return
      }
      tx.objectStore(STORE_NAME).put(record)
      tx.oncomplete = () => resolve(true)
      tx.onerror = () => resolve(false)
      tx.onabort = () => resolve(false)
    } catch {
      resolve(false)
    }
  })
}

function sanitizeStaleTopicThumbs(topicsVal) {
  if (!topicsVal || !Array.isArray(topicsVal.items)) return { value: topicsVal, stripped: false }
  let stripped = false
  const items = topicsVal.items.map(item => {
    if (!item || !item.thumbUrl) return item
    stripped = true
    const { thumbUrl: _expired, ...rest } = item
    return rest
  })
  return {
    value: stripped ? { ...topicsVal, items } : topicsVal,
    stripped,
  }
}

export async function hydratePageStore(userId, store) {
  if (!userId || typeof store !== 'function' || !hasIndexedDB()) return false
  const epochAtStart = getUserEpoch(userId)
  let timedOut = false

  const work = (async () => {
    const db = await openCacheDb()
    if (!db || timedOut || getUserEpoch(userId) !== epochAtStart) return false

    // 行政记录只在当前会话使用，清掉旧版留在本机的快照。
    try { db.transaction(STORE_NAME, 'readwrite').objectStore(STORE_NAME).delete(userId + ':ops') } catch {}
    const now = Date.now()
    await Promise.all(PERSISTED_PAGE_KEYS.map(async key => {
      const rec = await readCachedRecord(db, `${userId}:${key}`)
      if (timedOut || getUserEpoch(userId) !== epochAtStart) return
      if (!rec || rec.userId !== userId || rec.value == null) return
      const entry = store(key)
      // 仅在网络与用户操作均未写入数据时回填本机缓存，绝不覆盖更新数据
      if (entry.read() !== null || entry.version > 0) return

      let hydratedVal = rec.value
      let needsFullRefresh = false
      if (key === 'topics') {
        const age = now - (Number(rec.updatedAt) || 0)
        if (!Number.isFinite(age) || age < 0 || age > THUMB_URL_TTL_MS) {
          const cleaned = sanitizeStaleTopicThumbs(hydratedVal)
          hydratedVal = cleaned.value
          needsFullRefresh = true
        }
      }

      entry.hydrating = true
      try {
        entry.fromCache = true
        if (needsFullRefresh) entry.needsFullRefresh = true
        entry.write(hydratedVal)
        if (key === 'topics' && !needsFullRefresh && Array.isArray(hydratedVal?.items)) {
          preloadTopicCovers(hydratedVal.items, { maxCount: DEFAULT_COVER_PRELOAD_COUNT })
        }
        if (key === 'skills' && rec.meta) {
          const metaEntry = store('skills.meta')
          if (metaEntry.read() === null && metaEntry.version === 0) {
            metaEntry.hydrating = true
            try { metaEntry.write(rec.meta) } finally { metaEntry.hydrating = false }
          }
        }
        if (key === 'analytics') {
          const modeEntry = store('analytics.mode')
          if (modeEntry.read() === null && modeEntry.version === 0) {
            modeEntry.hydrating = true
            try {
              modeEntry.write(hydratedVal?.kind === 'backend' ? 'backend' : 'sample')
            } finally {
              modeEntry.hydrating = false
            }
          }
        }
      } finally {
        entry.hydrating = false
      }
    }))
    return true
  })()

  let timer
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => {
      timedOut = true
      resolve(false)
    }, HYDRATE_TOTAL_TIMEOUT_MS)
  })

  try {
    return await Promise.race([work, timeout])
  } finally {
    clearTimeout(timer)
  }
}

export function bindPageStorePersistence(userId, store) {
  if (!userId || typeof store !== 'function' || !hasIndexedDB()) return () => {}
  let disposed = false
  const boundEpoch = getUserEpoch(userId)
  const timers = new Map()

  const scheduleWrite = key => {
    if (disposed || getUserEpoch(userId) !== boundEpoch) return
    clearTimeout(timers.get(key))
    timers.set(key, setTimeout(async () => {
      timers.delete(key)
      if (disposed || getUserEpoch(userId) !== boundEpoch) return
      const value = store(key).read()
      if (value === null || value === undefined) return
      const db = await openCacheDb()
      if (!db || disposed || getUserEpoch(userId) !== boundEpoch) return
      const record = {
        cacheKey: `${userId}:${key}`,
        userId,
        key,
        updatedAt: Date.now(),
        value,
        ...(key === 'skills' ? { meta: store('skills.meta').read() || null } : {}),
      }
      await writeCachedRecord(db, record, boundEpoch)
    }, 350))
  }

  const unsubs = PERSISTED_PAGE_KEYS.map(key => {
    const entry = store(key)
    return entry.subscribe(() => {
      if (disposed || entry.hydrating) return
      entry.fromCache = false
      scheduleWrite(key)
    })
  })

  const skillsMetaEntry = store('skills.meta')
  unsubs.push(skillsMetaEntry.subscribe(() => {
    if (disposed || skillsMetaEntry.hydrating) return
    if (store('skills').read() !== null) scheduleWrite('skills')
  }))

  return () => {
    disposed = true
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
    for (const unsub of unsubs) unsub()
  }
}

export async function clearUserPageCache(userId) {
  if (!userId) return
  bumpUserEpoch(userId)
  if (!hasIndexedDB()) return
  const db = await openCacheDb()
  if (!db) return
  await Promise.all(PERSISTED_PAGE_KEYS.map(key => new Promise(resolve => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      tx.objectStore(STORE_NAME).delete(`${userId}:${key}`)
      tx.oncomplete = () => resolve(true)
      tx.onerror = () => resolve(false)
      tx.onabort = () => resolve(false)
    } catch {
      resolve(false)
    }
  })))
}
