import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { backupSkillPackages } from './skill-backup.mjs'
import { normalizeTopicMemberName, normalizeTopicTypeTag } from './src/topic-week.js'

function normalizeIndexedTypeTagsList(list) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const raw of list) {
    const clean = typeof raw === 'string' ? normalizeTopicTypeTag(raw) : ''
    if (clean && !out.includes(clean)) out.push(clean)
  }
  return out
}

function normalizeIndexedContributorsList(list) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const raw of list) {
    const clean = typeof raw === 'string' ? normalizeTopicMemberName(raw) : ''
    if (clean && !out.includes(clean)) out.push(clean)
  }
  return out
}

function normalizeReasonAuthorPrefix(line) {
  if (typeof line !== 'string' || !line) return ''
  const sep = line.indexOf('：')
  if (sep <= 0) return line
  const rawAuthor = line.slice(0, sep).trim()
  if (!rawAuthor) return line
  const normalized = normalizeTopicMemberName(rawAuthor)
  if (!normalized) return line
  return `${normalized}：${line.slice(sep + 1)}`
}

const root = fileURLToPath(new URL('.', import.meta.url))
const backupWorkerUrl = new URL('./db-backup-worker.mjs', import.meta.url)
const instances = new Map()
const storageSummaryCache = new Map()
const inflightDatabaseBackups = new Map()

export function invalidateStorageSummaryCache(customDir) {
  if (!customDir && !process.env.WORKBENCH_DATA) {
    storageSummaryCache.clear()
    return
  }
  storageSummaryCache.delete(resolveDataDirectory(customDir))
}

const skipMigrationDirs = new Set([
  'backups',
  'cover-images',
  'covers',
  'feedback-files',
  'ops-files',
  'review-uploads',
  'review-videos',
  'skill-packages',
  'skill-staging',
  'local-codex-skills',
  'local-gemini-skills',
  'tmp',
  'temp',
  'skills',
  'studio-previews',
  'studio-temp',
  'topic-media',
  'topic-thumbs',
])

export function resolveDataDirectory(customDir) {
  if (customDir) return resolve(customDir)
  if (process.env.WORKBENCH_DATA) return resolve(process.env.WORKBENCH_DATA)
  return join(root, 'data')
}

export function inferTopicPlatform(item = {}) {
  const fromPlat = typeof item.sourcePlatform === 'string' ? item.sourcePlatform.trim().toLowerCase() : ''
  if (fromPlat && ['xiaohongshu', 'douyin', 'bilibili', 'youtube', 'instagram', 'tiktok', 'x', 'github', 'hellogithub'].includes(fromPlat)) {
    return fromPlat
  }
  const fromKey = typeof item.sourcePostId === 'string' && item.sourcePostId.includes(':')
    ? item.sourcePostId.split(':')[0].toLowerCase()
    : ''
  if (fromKey) return fromKey
  const raw = item.resolvedUrl || item.url || ''
  if (!raw) return 'original'
  try {
    const host = new URL(raw).hostname.toLowerCase()
    if (host.includes('xiaohongshu') || host.includes('xhslink')) return 'xiaohongshu'
    if (host.includes('douyin') || host.includes('iesdouyin')) return 'douyin'
    if (host.includes('bilibili') || host.includes('b23.tv')) return 'bilibili'
    if (host.includes('youtube') || host.includes('youtu.be')) return 'youtube'
    if (host.includes('hellogithub')) return 'hellogithub'
    if (host === 'github.com' || host.endsWith('.github.com')) return 'github'
    if (host.includes('instagram')) return 'instagram'
    if (host.includes('tiktok')) return 'tiktok'
    if (host === 'x.com' || host.endsWith('.x.com') || host.includes('twitter.com')) return 'x'
  } catch {}
  return 'web'
}

function deriveTopicMediaStatus(item = {}) {
  if (item.mediaStatus) return String(item.mediaStatus)
  if (item.mediaKey) return 'ready'
  if (!item.url || item.mediaType === 'image' || item.mediaType === 'repo') return 'none'
  if (item.videoUrl || item.embedUrl) return 'link_only'
  return 'pending'
}

function extractProjectTopicMap(workbenchData) {
  const map = new Map()
  for (const project of workbenchData?.projects || []) {
    if (!project?.id) continue
    const topicIds = new Set([
      project.sourceTopicId,
      ...(Array.isArray(project.sourceTopicIds) ? project.sourceTopicIds : []),
    ].filter(Boolean))
    for (const tid of topicIds) {
      let set = map.get(tid)
      if (!set) {
        set = new Set()
        map.set(tid, set)
      }
      set.add(project.id)
    }
  }
  return map
}

function syncTopicsIndexInTx(db, topicsData, nowIso = new Date().toISOString(), extraProjectLinks = null) {
  const items = Array.isArray(topicsData?.items) ? topicsData.items : []
  let reverseMap = extraProjectLinks
  if (!reverseMap) {
    const wbRow = db.prepare("SELECT payload FROM kv_documents WHERE key IN ('workbench.json', 'preview-review/workbench.json') LIMIT 1").get()
    if (wbRow?.payload) {
      try {
        reverseMap = extractProjectTopicMap(JSON.parse(wbRow.payload))
      } catch {
        reverseMap = new Map()
      }
    } else {
      reverseMap = new Map()
    }
  }

  db.prepare('DELETE FROM topics_index').run()
  const insert = db.prepare(`
    INSERT INTO topics_index (
      id, library_kind, platform, source_post_id, title, source_author,
      source_description, topic_description, reasons_text, tags_json,
      type_tags_json, long_description, what_it_does, what_it_teaches, why_its_good,
      spoken_and_visual_notes, tools_mentioned_json, hashtags_json,
      source_comments, source_views, post_id, app_deeplink, permanent_search_url,
      contributors_json, months_json, analysis_status,
      likes, published_at, collected_on, owner_id, owner_name, month, week_start,
      url, resolved_url, media_type, media_key, thumb_key, media_status,
      linked_project_ids, is_deleted, updated_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?
    )
  `)

  for (const item of items) {
    if (!item?.id) continue
    const libraryKind = item.category === '选题' ? 'topic' : 'reference'
    const platform = inferTopicPlatform(item)
    const reasons = Array.isArray(item.recommendations)
      ? item.recommendations
          .map(rec => {
            if (!rec?.text) return ''
            const normalizedAuthor = normalizeTopicMemberName(rec.author, { id: rec.accountId, sourceType: rec.sourceType }) || (typeof rec.author === 'string' ? rec.author.trim() : '')
            return normalizedAuthor ? `${normalizedAuthor}：${rec.text}` : rec.text
          })
          .filter(Boolean)
          .join('\n')
      : ''
    const tags = Array.isArray(item.tags) ? item.tags : []
    const typeTags = normalizeIndexedTypeTagsList(item.typeTags)
    const toolsMentioned = Array.isArray(item.toolsMentioned) ? item.toolsMentioned : []
    const hashtags = Array.isArray(item.hashtags) ? item.hashtags : []
    const contributors = normalizeIndexedContributorsList(item.contributors)
    const likes = Number.isFinite(item.likes) ? Math.floor(item.likes) : null
    const sourceComments = Number.isFinite(item.sourceComments) ? Math.floor(item.sourceComments) : null
    const sourceViews = Number.isFinite(item.sourceViews) ? Math.floor(item.sourceViews) : null
    const collectedOn = item.collectedOn || (typeof item.createdAt === 'string' ? item.createdAt.slice(0, 10) : '')
    const month = item.month || (collectedOn ? collectedOn.slice(0, 7) : '')
    const monthsList = [...new Set([...(Array.isArray(item.months) ? item.months : []), month].filter(Boolean))]
    const hasExplicitOwner = Boolean(item.owner?.id || item.owner?.name)
    const rawOwnerId = hasExplicitOwner ? (item.owner?.id || '') : (item.recommendations?.[0]?.accountId || '')
    const rawOwnerName = hasExplicitOwner ? (item.owner?.name || '') : (item.recommendations?.[0]?.author || '')
    const fallbackSourceType = hasExplicitOwner ? '' : (item.recommendations?.[0]?.sourceType || '')
    const normalizedOwner = normalizeTopicMemberName(rawOwnerName, { id: rawOwnerId, sourceType: fallbackSourceType })
    const ownerName = normalizedOwner || (item.topicSource === 'weekly_hot' && !rawOwnerName ? 'AI' : rawOwnerName)
    const ownerId = rawOwnerId || (item.topicSource === 'weekly_hot' && ownerName === 'AI' ? 'weekly-hot' : '')
    const mediaType = item.mediaType || (item.url ? 'video' : 'original')
    const mediaKey = item.mediaKey || ''
    const thumbKey = item.thumbKey || (item.hasThumb ? `topic-media/thumbs/${item.id}.jpg` : '')
    const mediaStatus = deriveTopicMediaStatus(item)
    const reverseIds = reverseMap?.get(item.id) ? [...reverseMap.get(item.id)] : []
    const linkedIds = [...new Set([
      ...(Array.isArray(item.promotedProjectIds) ? item.promotedProjectIds : []),
      item.promotedProjectId,
      ...(Array.isArray(item.projectIds) ? item.projectIds : []),
      ...reverseIds,
    ].filter(Boolean))]

    insert.run(
      String(item.id),
      libraryKind,
      platform,
      String(item.sourcePostId || ''),
      String(item.title || ''),
      String(item.sourceAuthor || ''),
      String(item.sourceDescription || ''),
      String(item.description || ''),
      reasons,
      JSON.stringify(tags),
      JSON.stringify(typeTags),
      String(item.longDescription || ''),
      String(item.whatItDoes || ''),
      String(item.whatItTeaches || ''),
      String(item.whyItsGood || ''),
      String(item.spokenAndVisualNotes || ''),
      JSON.stringify(toolsMentioned),
      JSON.stringify(hashtags),
      sourceComments,
      sourceViews,
      String(item.postId || ''),
      String(item.appDeeplink || ''),
      String(item.permanentSearchUrl || ''),
      JSON.stringify(contributors),
      JSON.stringify(monthsList),
      String(item.analysisStatus || ''),
      likes,
      String(item.publishedAt || ''),
      String(collectedOn || ''),
      String(ownerId || ''),
      String(ownerName || ''),
      String(month || ''),
      String(item.weekStart || ''),
      String(item.url || ''),
      String(item.resolvedUrl || ''),
      String(mediaType),
      String(mediaKey),
      String(thumbKey),
      String(mediaStatus),
      JSON.stringify(linkedIds),
      item.deletedAt ? 1 : 0,
      String(item.updatedAt || item.createdAt || nowIso),
    )
  }
}

function syncProjectLinksToTopicsIndexInTx(db, workbenchData) {
  const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM topics_index').get()
  if (!countRow?.cnt) return
  const topicsRow = db.prepare("SELECT payload FROM kv_documents WHERE key IN ('topics.json', 'preview-review/topics.json') LIMIT 1").get()
  if (!topicsRow?.payload) return
  try {
    const topicsData = JSON.parse(topicsRow.payload)
    syncTopicsIndexInTx(db, topicsData, new Date().toISOString(), extractProjectTopicMap(workbenchData))
  } catch {}
}

function collectLegacyJsonFiles(baseDir, currentDir = baseDir, depth = 0, list = []) {
  if (depth > 3 || !existsSync(currentDir)) return list
  let entries
  try {
    entries = readdirSync(currentDir, { withFileTypes: true })
  } catch {
    return list
  }
  for (const entry of entries) {
    const fullPath = join(currentDir, entry.name)
    if (entry.isDirectory()) {
      if (skipMigrationDirs.has(entry.name)) continue
      collectLegacyJsonFiles(baseDir, fullPath, depth + 1, list)
    } else if (entry.isFile() && entry.name.endsWith('.json') && !/^(?:\.|.*\.(?:tmp|temp)\.)/.test(entry.name)) {
      const relKey = relative(baseDir, fullPath).split('\\').join('/')
      list.push({ key: relKey, fullPath })
    }
  }
  return list
}

function migrateLegacyJsonIfNeeded(db, dataDir) {
  const existingCount = Number(db.prepare('SELECT COUNT(*) AS cnt FROM kv_documents').get()?.cnt || 0)
  if (existingCount > 0) return { migrated: 0 }

  const files = collectLegacyJsonFiles(dataDir)
  if (!files.length) return { migrated: 0 }

  const parsedRecords = files.map(({ key, fullPath }) => {
    const raw = readFileSync(fullPath, 'utf8')
    const data = JSON.parse(raw)
    const revision = Number.isInteger(data?.revision) && data.revision >= 0 ? data.revision : 1
    return { key, fullPath, payload: JSON.stringify(data), data, revision }
  })

  const nowIso = new Date().toISOString()
  db.exec('BEGIN IMMEDIATE')
  try {
    const stmt = db.prepare(`
      INSERT INTO kv_documents (key, payload, revision, etag, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `)
    let topicsPayload = null
    let workbenchPayload = null
    for (const rec of parsedRecords) {
      stmt.run(rec.key, rec.payload, rec.revision, randomUUID(), nowIso)
      if (rec.key === 'topics.json' || rec.key.endsWith('/topics.json')) topicsPayload = rec.data
      if (rec.key === 'workbench.json' || rec.key.endsWith('/workbench.json')) workbenchPayload = rec.data
    }
    const insertedCount = Number(db.prepare('SELECT COUNT(*) AS cnt FROM kv_documents').get()?.cnt || 0)
    if (insertedCount !== parsedRecords.length) {
      throw new Error(`JSON 迁移条数校验不一致：预期 ${parsedRecords.length}，实际 ${insertedCount}`)
    }
    if (topicsPayload) {
      syncTopicsIndexInTx(
        db,
        topicsPayload,
        nowIso,
        workbenchPayload ? extractProjectTopicMap(workbenchPayload) : null,
      )
    }
    db.exec('COMMIT')
  } catch (error) {
    try { db.exec('ROLLBACK') } catch {}
    throw error
  }

  for (const rec of parsedRecords) {
    renameSync(rec.fullPath, `${rec.fullPath}.migrated-bak`)
  }
  return { migrated: parsedRecords.length }
}

const TOPICS_INDEX_EXTRA_COLUMNS = [
  ['type_tags_json', "TEXT NOT NULL DEFAULT '[]'"],
  ['long_description', "TEXT NOT NULL DEFAULT ''"],
  ['what_it_does', "TEXT NOT NULL DEFAULT ''"],
  ['what_it_teaches', "TEXT NOT NULL DEFAULT ''"],
  ['why_its_good', "TEXT NOT NULL DEFAULT ''"],
  ['spoken_and_visual_notes', "TEXT NOT NULL DEFAULT ''"],
  ['tools_mentioned_json', "TEXT NOT NULL DEFAULT '[]'"],
  ['hashtags_json', "TEXT NOT NULL DEFAULT '[]'"],
  ['source_comments', 'INTEGER'],
  ['source_views', 'INTEGER'],
  ['post_id', "TEXT NOT NULL DEFAULT ''"],
  ['app_deeplink', "TEXT NOT NULL DEFAULT ''"],
  ['permanent_search_url', "TEXT NOT NULL DEFAULT ''"],
  ['contributors_json', "TEXT NOT NULL DEFAULT '[]'"],
  ['months_json', "TEXT NOT NULL DEFAULT '[]'"],
  ['analysis_status', "TEXT NOT NULL DEFAULT ''"],
]

function ensureTopicsIndexColumns(db) {
  const cols = new Set(db.prepare('PRAGMA table_info(topics_index)').all().map(r => r.name))
  let added = 0
  for (const [col, def] of TOPICS_INDEX_EXTRA_COLUMNS) {
    if (!cols.has(col)) {
      db.exec(`ALTER TABLE topics_index ADD COLUMN ${col} ${def}`)
      added++
    }
  }
  return added
}

function initDatabase(dataDir) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const dbPath = join(dataDir, 'workbench.sqlite')
  const db = new DatabaseSync(dbPath)
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS kv_documents (
      key TEXT PRIMARY KEY,
      payload TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      etag TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS topics_index (
      id TEXT PRIMARY KEY,
      library_kind TEXT NOT NULL,
      platform TEXT NOT NULL DEFAULT '',
      source_post_id TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      source_author TEXT NOT NULL DEFAULT '',
      source_description TEXT NOT NULL DEFAULT '',
      topic_description TEXT NOT NULL DEFAULT '',
      reasons_text TEXT NOT NULL DEFAULT '',
      tags_json TEXT NOT NULL DEFAULT '[]',
      type_tags_json TEXT NOT NULL DEFAULT '[]',
      long_description TEXT NOT NULL DEFAULT '',
      what_it_does TEXT NOT NULL DEFAULT '',
      what_it_teaches TEXT NOT NULL DEFAULT '',
      why_its_good TEXT NOT NULL DEFAULT '',
      spoken_and_visual_notes TEXT NOT NULL DEFAULT '',
      tools_mentioned_json TEXT NOT NULL DEFAULT '[]',
      hashtags_json TEXT NOT NULL DEFAULT '[]',
      source_comments INTEGER,
      source_views INTEGER,
      post_id TEXT NOT NULL DEFAULT '',
      app_deeplink TEXT NOT NULL DEFAULT '',
      permanent_search_url TEXT NOT NULL DEFAULT '',
      contributors_json TEXT NOT NULL DEFAULT '[]',
      months_json TEXT NOT NULL DEFAULT '[]',
      analysis_status TEXT NOT NULL DEFAULT '',
      likes INTEGER,
      published_at TEXT NOT NULL DEFAULT '',
      collected_on TEXT NOT NULL DEFAULT '',
      owner_id TEXT NOT NULL DEFAULT '',
      owner_name TEXT NOT NULL DEFAULT '',
      month TEXT NOT NULL DEFAULT '',
      week_start TEXT NOT NULL DEFAULT '',
      url TEXT NOT NULL DEFAULT '',
      resolved_url TEXT NOT NULL DEFAULT '',
      media_type TEXT NOT NULL DEFAULT 'video',
      media_key TEXT NOT NULL DEFAULT '',
      thumb_key TEXT NOT NULL DEFAULT '',
      media_status TEXT NOT NULL DEFAULT 'none',
      linked_project_ids TEXT NOT NULL DEFAULT '[]',
      is_deleted INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_topics_library_kind ON topics_index(is_deleted, library_kind, collected_on DESC);
    CREATE INDEX IF NOT EXISTS idx_topics_month ON topics_index(is_deleted, month);
    CREATE INDEX IF NOT EXISTS idx_topics_post_id ON topics_index(source_post_id);
    CREATE INDEX IF NOT EXISTS idx_topics_active ON topics_index(is_deleted);

    CREATE TABLE IF NOT EXISTS media_objects (
      object_key TEXT PRIMARY KEY,
      category TEXT NOT NULL,
      owner_id TEXT NOT NULL DEFAULT '',
      size_bytes INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      expire_after_at TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_media_category_status ON media_objects(category, status);
    CREATE INDEX IF NOT EXISTS idx_media_active_summary ON media_objects(status, category, size_bytes);
    CREATE INDEX IF NOT EXISTS idx_media_owner ON media_objects(owner_id);
    CREATE INDEX IF NOT EXISTS idx_media_expire ON media_objects(status, expire_after_at);
  `)

  const addedCols = ensureTopicsIndexColumns(db)
  const migration = migrateLegacyJsonIfNeeded(db, dataDir)
  if (addedCols > 0 && migration.migrated === 0) {
    const topicsRow = db.prepare("SELECT payload FROM kv_documents WHERE key IN ('topics.json', 'preview-review/topics.json') LIMIT 1").get()
    if (topicsRow?.payload) {
      try {
        const topicsData = JSON.parse(topicsRow.payload)
        db.exec('BEGIN IMMEDIATE')
        try {
          syncTopicsIndexInTx(db, topicsData, new Date().toISOString())
          db.exec('COMMIT')
        } catch (err) {
          try { db.exec('ROLLBACK') } catch {}
          throw err
        }
      } catch {}
    }
  }
  return { db, dbPath, dataDir, migratedCount: migration.migrated }
}

export function getDbInstance(customDir) {
  const dataDir = resolveDataDirectory(customDir)
  const dbPath = join(dataDir, 'workbench.sqlite')
  const cached = instances.get(dataDir)
  if (cached) {
    if (existsSync(dbPath)) return cached
    try { cached.db.close() } catch {}
    instances.delete(dataDir)
  }
  const created = initDatabase(dataDir)
  instances.set(dataDir, created)
  return created
}

export function getDb(customDir) {
  return getDbInstance(customDir).db
}

export function closeDatabase(customDir) {
  if (!customDir && !process.env.WORKBENCH_DATA) {
    for (const [key, entry] of instances) {
      try { entry.db.close() } catch {}
      instances.delete(key)
    }
    storageSummaryCache.clear()
    return
  }
  const dataDir = resolveDataDirectory(customDir)
  storageSummaryCache.delete(dataDir)
  const cached = instances.get(dataDir)
  if (cached) {
    try { cached.db.close() } catch {}
    instances.delete(dataDir)
  }
}

process.on('exit', () => {
  for (const [, entry] of instances) {
    try { entry.db.close() } catch {}
  }
  instances.clear()
})

function hasDatabaseOrLegacyJson(dataDir) {
  if (instances.has(dataDir)) return true
  if (existsSync(join(dataDir, 'workbench.sqlite'))) return true
  return collectLegacyJsonFiles(dataDir).length > 0
}

export function getIndexedTopicThumbKey(topicId, customDir) {
  if (!topicId) return ''
  const dataDir = resolveDataDirectory(customDir)
  if (!hasDatabaseOrLegacyJson(dataDir)) return ''
  const db = getDb(dataDir)
  const row = db.prepare('SELECT thumb_key FROM topics_index WHERE id = ?').get(String(topicId))
  return row?.thumb_key ? String(row.thumb_key) : ''
}

export function kvReadRevision(key, customDir) {
  const dataDir = resolveDataDirectory(customDir)
  if (!hasDatabaseOrLegacyJson(dataDir)) return { exists: false, revision: 0, etag: '' }
  const db = getDb(dataDir)
  const row = db.prepare('SELECT revision, etag FROM kv_documents WHERE key = ?').get(key)
  if (!row) return { exists: false, revision: 0, etag: '' }
  return { exists: true, revision: Number(row.revision) || 0, etag: row.etag || '' }
}

export function kvRead(key, { forWrite = false, customDir } = {}) {
  const dataDir = resolveDataDirectory(customDir)
  if (!hasDatabaseOrLegacyJson(dataDir)) {
    return {
      exists: false,
      data: undefined,
      etag: forWrite ? null : undefined,
      revision: 0,
    }
  }
  const db = getDb(dataDir)
  const row = db.prepare('SELECT payload, revision, etag, updated_at FROM kv_documents WHERE key = ?').get(key)
  if (!row) {
    return {
      exists: false,
      data: undefined,
      etag: forWrite ? null : undefined,
      revision: 0,
    }
  }
  const data = JSON.parse(row.payload)
  return {
    exists: true,
    data,
    ...(forWrite ? { etag: row.etag } : {}),
    revision: Number(row.revision) || 0,
    updatedAt: row.updated_at,
  }
}

export function kvReadRaw(key, customDir) {
  const db = getDb(customDir)
  const row = db.prepare('SELECT key, payload, revision, etag, updated_at FROM kv_documents WHERE key = ?').get(key)
  return row ? { ...row } : null
}

export function kvWriteRawPayload(key, rawPayload, customDir) {
  const db = getDb(customDir)
  const nowIso = new Date().toISOString()
  db.prepare(`
    INSERT INTO kv_documents (key, payload, revision, etag, updated_at)
    VALUES (?, ?, 1, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      payload = excluded.payload,
      revision = kv_documents.revision + 1,
      etag = excluded.etag,
      updated_at = excluded.updated_at
  `).run(key, String(rawPayload), randomUUID(), nowIso)
}

function applySingleKvWriteInTx(db, key, data, etag, nowIso) {
  const payload = JSON.stringify(data)
  const nextEtag = randomUUID()
  const explicitRevision = Number.isInteger(data?.revision) && data.revision >= 0 ? data.revision : null

  if (etag === null) {
    const existing = db.prepare('SELECT 1 FROM kv_documents WHERE key = ?').get(key)
    if (existing) return { conflict: true }
    db.prepare(`
      INSERT INTO kv_documents (key, payload, revision, etag, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(key, payload, explicitRevision ?? 1, nextEtag, nowIso)
  } else if (typeof etag === 'string') {
    const current = db.prepare('SELECT revision, etag FROM kv_documents WHERE key = ?').get(key)
    if (!current || current.etag !== etag) return { conflict: true }
    const nextRev = explicitRevision ?? ((Number(current.revision) || 0) + 1)
    const res = db.prepare(`
      UPDATE kv_documents
      SET payload = ?, revision = ?, etag = ?, updated_at = ?
      WHERE key = ? AND etag = ?
    `).run(payload, nextRev, nextEtag, nowIso, key, etag)
    if (!res.changes) return { conflict: true }
  } else {
    const current = db.prepare('SELECT revision FROM kv_documents WHERE key = ?').get(key)
    const nextRev = explicitRevision ?? (current ? (Number(current.revision) || 0) + 1 : 1)
    db.prepare(`
      INSERT INTO kv_documents (key, payload, revision, etag, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        payload = excluded.payload,
        revision = excluded.revision,
        etag = excluded.etag,
        updated_at = excluded.updated_at
    `).run(key, payload, nextRev, nextEtag, nowIso)
  }

  if (key === 'topics.json' || key.endsWith('/topics.json')) {
    syncTopicsIndexInTx(db, data, nowIso)
    storageSummaryCache.clear()
  } else if (key === 'workbench.json' || key.endsWith('/workbench.json')) {
    syncProjectLinksToTopicsIndexInTx(db, data)
    storageSummaryCache.clear()
  }
  return { conflict: false, etag: nextEtag }
}

export function kvWrite(key, data, etag, customDir) {
  const db = getDb(customDir)
  const nowIso = new Date().toISOString()

  db.exec('BEGIN IMMEDIATE')
  try {
    const res = applySingleKvWriteInTx(db, key, data, etag, nowIso)
    if (res.conflict) {
      db.exec('ROLLBACK')
      return { conflict: true }
    }
    db.exec('COMMIT')
    return res
  } catch (error) {
    try { db.exec('ROLLBACK') } catch {}
    throw error
  }
}

export function kvWriteBatch(entries = [], customDir) {
  const list = Array.isArray(entries) ? entries.filter(e => e && e.key) : []
  if (list.length === 0) return { conflict: false, etags: [] }
  const db = getDb(customDir)
  const nowIso = new Date().toISOString()

  db.exec('BEGIN IMMEDIATE')
  try {
    const etags = []
    for (const entry of list) {
      const res = applySingleKvWriteInTx(db, entry.key, entry.data, entry.etag, nowIso)
      if (res.conflict) {
        db.exec('ROLLBACK')
        return { conflict: true, conflictKey: entry.key }
      }
      etags.push(res.etag)
    }
    db.exec('COMMIT')
    return { conflict: false, etags }
  } catch (error) {
    try { db.exec('ROLLBACK') } catch {}
    throw error
  }
}

export function kvDelete(key, customDir) {
  const db = getDb(customDir)
  const keys = Array.isArray(key) ? key.filter(Boolean) : [key].filter(Boolean)
  if (!keys.length) return 0
  const stmt = db.prepare('DELETE FROM kv_documents WHERE key = ?')
  let removed = 0
  for (const k of keys) {
    removed += Number(stmt.run(k).changes || 0)
  }
  return removed
}

export function kvListKeys(prefix = '', customDir) {
  const dataDir = resolveDataDirectory(customDir)
  if (!hasDatabaseOrLegacyJson(dataDir)) return []
  const db = getDb(dataDir)
  if (!prefix) {
    return db.prepare('SELECT key FROM kv_documents ORDER BY key ASC').all().map(r => r.key)
  }
  const escaped = prefix.replace(/[\\%_]/g, '\\$&')
  return db
    .prepare("SELECT key FROM kv_documents WHERE key LIKE ? ESCAPE '\\' ORDER BY key ASC")
    .all(`${escaped}%`)
    .map(r => r.key)
}

export function queryTopicsIndex({
  libraryKind = '',
  month = '',
  member = '',
  platform = '',
  typeTag = '',
  analysisStatus = '',
  minLikes,
  q = '',
  hasCachedVideo,
  limit = 5000,
  offset = 0,
  paginate = false,
  includeDeleted = false,
  customDir,
} = {}) {
  const dataDir = resolveDataDirectory(customDir)
  if (!hasDatabaseOrLegacyJson(dataDir)) return paginate ? { rows: [], total: 0 } : []
  const db = getDb(dataDir)
  const clauses = []
  const params = []

  if (!includeDeleted) {
    clauses.push('is_deleted = 0')
  }
  if (libraryKind) {
    const normalized = libraryKind === '选题' || libraryKind === 'topic'
      ? 'topic'
      : (libraryKind === '参考' || libraryKind === '参考视频' || libraryKind === 'reference' ? 'reference' : libraryKind)
    if (normalized === 'topic' || normalized === 'reference') {
      clauses.push('library_kind = ?')
      params.push(normalized)
    }
  }
  if (month && month !== 'all') {
    clauses.push('(month = ? OR months_json LIKE ?)')
    params.push(month, `%"${month}"%`)
  }
  if (platform) {
    clauses.push('platform = ?')
    params.push(platform.toLowerCase())
  }
  if (typeTag) {
    const normalizedTypeTag = normalizeTopicTypeTag(typeTag)
    if (normalizedTypeTag === 'AI内容') {
      clauses.push('(type_tags_json LIKE ? OR type_tags_json LIKE ? OR type_tags_json LIKE ?)')
      params.push('%"AI内容"%', '%"AI内容（非教程）"%', '%"AI内容(非教程)"%')
    } else {
      clauses.push('type_tags_json LIKE ?')
      params.push(`%"${normalizedTypeTag}"%`)
    }
  }
  if (analysisStatus && analysisStatus !== 'all') {
    if (analysisStatus === 'available') {
      clauses.push("analysis_status != 'unavailable'")
    } else {
      clauses.push('analysis_status = ?')
      params.push(analysisStatus)
    }
  }
  if (Number.isFinite(Number(minLikes)) && Number(minLikes) > 0) {
    clauses.push('COALESCE(likes, 0) >= ?')
    params.push(Math.floor(Number(minLikes)))
  }
  if (member && member !== 'all') {
    const normalizedMember = normalizeTopicMemberName(member) || member.trim()
    if (normalizedMember === 'AI') {
      clauses.push(`(
        owner_id = 'weekly-hot'
        OR owner_name IN ('AI', '每周高赞', '海外高赞', '系统')
        OR reasons_text LIKE 'AI：%' OR reasons_text LIKE '%' || char(10) || 'AI：%'
        OR reasons_text LIKE '每周高赞：%' OR reasons_text LIKE '%' || char(10) || '每周高赞：%'
        OR reasons_text LIKE '海外高赞：%' OR reasons_text LIKE '%' || char(10) || '海外高赞：%'
        OR reasons_text LIKE '系统：%' OR reasons_text LIKE '%' || char(10) || '系统：%'
        OR contributors_json LIKE '%"AI"%'
        OR contributors_json LIKE '%"每周高赞"%'
        OR contributors_json LIKE '%"海外高赞"%'
        OR contributors_json LIKE '%"系统"%'
      )`)
    } else {
      clauses.push(`(
        owner_id = ?
        OR owner_name = ?
        OR reasons_text LIKE ?
        OR reasons_text LIKE '%' || char(10) || ?
        OR contributors_json LIKE ?
      )`)
      params.push(normalizedMember, normalizedMember, `${normalizedMember}：%`, `${normalizedMember}：%`, `%"${normalizedMember}"%`)
    }
  }
  if (typeof hasCachedVideo === 'boolean') {
    clauses.push(hasCachedVideo ? "media_status = 'ready' AND media_key != ''" : "(media_status != 'ready' OR media_key = '')")
  }
  if (q && q.trim()) {
    const terms = q.trim().split(/\s+/).filter(Boolean).slice(0, 8)
    for (const term of terms) {
      const like = `%${term}%`
      clauses.push('(title LIKE ? OR source_author LIKE ? OR source_description LIKE ? OR topic_description LIKE ? OR reasons_text LIKE ? OR tags_json LIKE ? OR type_tags_json LIKE ? OR long_description LIKE ? OR why_its_good LIKE ? OR what_it_does LIKE ? OR what_it_teaches LIKE ? OR tools_mentioned_json LIKE ? OR hashtags_json LIKE ? OR post_id LIKE ?)')
      params.push(like, like, like, like, like, like, like, like, like, like, like, like, like, like)
    }
  }

  const safeLimit = Math.max(1, Math.min(Math.trunc(Number(limit)) || 5000, 20000))
  const safeOffset = Number.isSafeInteger(Number(offset)) ? Math.max(0, Number(offset)) : 0
  const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
  const rows = db.prepare(`
    SELECT
      id, library_kind, platform, source_post_id, title, source_author,
      source_description, topic_description, reasons_text, tags_json,
      type_tags_json, long_description, what_it_does, what_it_teaches, why_its_good,
      spoken_and_visual_notes, tools_mentioned_json, hashtags_json,
      source_comments, source_views, post_id, app_deeplink, permanent_search_url,
      contributors_json, months_json, analysis_status,
      likes, published_at, collected_on, owner_id, owner_name, month, week_start,
      url, resolved_url, media_type, media_key, thumb_key, media_status,
      linked_project_ids, is_deleted, updated_at
    FROM topics_index
    ${whereSql}
    ORDER BY collected_on DESC, published_at DESC, COALESCE(likes, 0) DESC, rowid ASC
    LIMIT ? OFFSET ?
  `).all(...params, safeLimit, safeOffset)

  const parseJsonList = raw => {
    try {
      const val = JSON.parse(raw || '[]')
      return Array.isArray(val) ? val : []
    } catch {
      return []
    }
  }

  const items = rows.map(row => {
    const tags = parseJsonList(row.tags_json)
    const typeTags = normalizeIndexedTypeTagsList(parseJsonList(row.type_tags_json))
    const toolsMentioned = parseJsonList(row.tools_mentioned_json)
    const hashtags = parseJsonList(row.hashtags_json)
    const contributors = normalizeIndexedContributorsList(parseJsonList(row.contributors_json))
    const months = parseJsonList(row.months_json)
    const linkedProjectIds = parseJsonList(row.linked_project_ids)
    const reasons = row.reasons_text
      ? row.reasons_text.split('\n').filter(Boolean).map(normalizeReasonAuthorPrefix)
      : []
    const normalizedOwnerName = normalizeTopicMemberName(row.owner_name, { id: row.owner_id }) || row.owner_name
    return {
      id: row.id,
      libraryKind: row.library_kind,
      category: row.library_kind === 'topic' ? '选题' : '参考',
      title: row.title,
      platform: row.platform,
      sourcePostId: row.source_post_id,
      postId: row.post_id || '',
      appDeeplink: row.app_deeplink || '',
      permanentSearchUrl: row.permanent_search_url || '',
      author: row.source_author,
      likes: row.likes,
      sourceComments: row.source_comments,
      sourceViews: row.source_views,
      publishedAt: row.published_at,
      collectedOn: row.collected_on,
      month: row.month,
      months,
      contributors,
      owner: normalizedOwnerName || row.owner_id ? { id: row.owner_id, name: normalizedOwnerName } : null,
      url: row.resolved_url || row.url,
      mediaType: row.media_type,
      sourceDescription: row.source_description,
      topicDescription: row.topic_description,
      typeTags,
      longDescription: row.long_description || '',
      whatItDoes: row.what_it_does || '',
      whatItTeaches: row.what_it_teaches || '',
      whyItsGood: row.why_its_good || '',
      spokenAndVisualNotes: row.spoken_and_visual_notes || '',
      toolsMentioned,
      hashtags,
      analysisStatus: row.analysis_status || '',
      reasons,
      tags,
      linkedProjectIds,
      mediaKey: row.media_key,
      thumbKey: row.thumb_key,
      mediaStatus: row.media_status,
      hasCachedVideo: row.media_status === 'ready' && Boolean(row.media_key),
      updatedAt: row.updated_at,
    }
  })
  if (!paginate) return items
  const { total } = db.prepare(`SELECT COUNT(*) AS total FROM topics_index ${whereSql}`).get(...params)
  return { rows: items, total }
}

export function upsertMediaObject({
  objectKey,
  category,
  ownerId = '',
  sizeBytes = 0,
  status = 'active',
  expireAfterAt = '',
  createdAt,
  updatedAt,
}, customDir) {
  if (!objectKey || !category) return null
  const db = getDb(customDir)
  const nowIso = new Date().toISOString()
  const hasExplicitCreated = typeof createdAt === 'string' && createdAt.trim() !== ''
  const hasExplicitUpdated = typeof updatedAt === 'string' && updatedAt.trim() !== ''
  const created = hasExplicitCreated ? createdAt.trim() : (hasExplicitUpdated ? updatedAt.trim() : nowIso)
  const updated = hasExplicitUpdated ? updatedAt.trim() : nowIso
  const safeSize = Number.isFinite(Number(sizeBytes)) && Number(sizeBytes) >= 0 ? Math.floor(Number(sizeBytes)) : 0
  db.prepare(`
    INSERT INTO media_objects (object_key, category, owner_id, size_bytes, status, expire_after_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(object_key) DO UPDATE SET
      category = excluded.category,
      owner_id = CASE WHEN excluded.owner_id != '' THEN excluded.owner_id ELSE media_objects.owner_id END,
      size_bytes = CASE WHEN excluded.size_bytes > 0 THEN excluded.size_bytes ELSE media_objects.size_bytes END,
      status = excluded.status,
      expire_after_at = excluded.expire_after_at,
      created_at = CASE WHEN ? = 1 THEN excluded.created_at ELSE media_objects.created_at END,
      updated_at = excluded.updated_at
  `).run(
    String(objectKey),
    String(category),
    String(ownerId || ''),
    safeSize,
    String(status),
    String(expireAfterAt || ''),
    created,
    updated,
    hasExplicitCreated ? 1 : 0,
  )
  invalidateStorageSummaryCache(customDir)
  return getMediaObject(objectKey, customDir)
}

export function getMediaObject(objectKey, customDir) {
  if (!objectKey) return null
  const db = getDb(customDir)
  const row = db.prepare('SELECT * FROM media_objects WHERE object_key = ?').get(String(objectKey))
  return row ? { ...row } : null
}

export function removeMediaObjects(objectKeys, { hardDelete = false, customDir } = {}) {
  const keys = (Array.isArray(objectKeys) ? objectKeys : [objectKeys]).filter(Boolean)
  if (!keys.length) return 0
  const db = getDb(customDir)
  const nowIso = new Date().toISOString()
  const stmt = hardDelete
    ? db.prepare('DELETE FROM media_objects WHERE object_key = ?')
    : db.prepare("UPDATE media_objects SET status = 'deleted', updated_at = ? WHERE object_key = ?")
  let changed = 0
  for (const key of keys) {
    const res = hardDelete ? stmt.run(String(key)) : stmt.run(nowIso, String(key))
    changed += Number(res.changes || 0)
  }
  if (changed > 0) invalidateStorageSummaryCache(customDir)
  return changed
}

export function listMediaObjects({ category = '', ownerId = '', status = 'active', expiredBefore = '', customDir } = {}) {
  const db = getDb(customDir)
  const clauses = []
  const params = []
  if (category) {
    clauses.push('category = ?')
    params.push(category)
  }
  if (ownerId) {
    clauses.push('owner_id = ?')
    params.push(ownerId)
  }
  if (status) {
    clauses.push('status = ?')
    params.push(status)
  }
  if (expiredBefore) {
    clauses.push("expire_after_at != '' AND expire_after_at <= ?")
    params.push(expiredBefore)
  }
  const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
  return db
    .prepare(`SELECT * FROM media_objects ${whereSql} ORDER BY created_at DESC`)
    .all(...params)
    .map(r => ({ ...r }))
}

function readCachedBaseStorageSummary(dataDir) {
  if (!hasDatabaseOrLegacyJson(dataDir)) {
    return {
      topicsIndexedCount: 0,
      mediaUsage: { totalBytes: 0, totalFiles: 0, byCategory: {} },
      dbBackups: [],
      skillBackups: [],
    }
  }
  const hit = storageSummaryCache.get(dataDir)
  if (hit) return hit
  const db = getDb(dataDir)
  const tRow = db.prepare('SELECT COUNT(*) AS cnt FROM topics_index WHERE is_deleted = 0').get()
  const topicsIndexedCount = Number(tRow?.cnt) || 0
  const rows = db.prepare(`
    SELECT category, COUNT(*) AS file_count, COALESCE(SUM(size_bytes), 0) AS total_bytes
    FROM media_objects
    WHERE status = 'active'
    GROUP BY category
  `).all()
  const byCategory = {}
  let totalBytes = 0
  let totalFiles = 0
  for (const row of rows) {
    const bytes = Number(row.total_bytes) || 0
    const count = Number(row.file_count) || 0
    byCategory[row.category] = { bytes, files: count }
    totalBytes += bytes
    totalFiles += count
  }
  const dbBackups = db.prepare(`
    SELECT object_key, size_bytes, created_at, updated_at
    FROM media_objects
    WHERE category = 'db-backup' AND status = 'active'
    ORDER BY object_key ASC
  `).all().map(r => ({
    objectKey: String(r.object_key || ''),
    sizeBytes: Number(r.size_bytes) || 0,
    createdAt: String(r.created_at || ''),
    updatedAt: String(r.updated_at || ''),
  }))
  const skillBackups = db.prepare(`
    SELECT object_key, size_bytes, created_at, updated_at
    FROM media_objects
    WHERE category = 'skill-backup' AND status = 'active'
    ORDER BY object_key ASC
  `).all().map(r => ({
    objectKey: String(r.object_key || ''),
    sizeBytes: Number(r.size_bytes) || 0,
    createdAt: String(r.created_at || ''),
    updatedAt: String(r.updated_at || ''),
  }))
  const computed = {
    topicsIndexedCount,
    mediaUsage: { totalBytes, totalFiles, byCategory },
    dbBackups,
    skillBackups,
  }
  if (storageSummaryCache.size >= 16) storageSummaryCache.clear()
  storageSummaryCache.set(dataDir, computed)
  return computed
}

export function getMediaUsageSummary(customDir) {
  const dataDir = resolveDataDirectory(customDir)
  return readCachedBaseStorageSummary(dataDir).mediaUsage
}

export function getFastOpsStorageLedger(nowIso = new Date().toISOString(), customDir) {
  const dataDir = resolveDataDirectory(customDir)
  if (!hasDatabaseOrLegacyJson(dataDir)) {
    return {
      topicsIndexedCount: 0,
      mediaUsage: { totalBytes: 0, totalFiles: 0, byCategory: {} },
      dbBackups: [],
      skillBackups: [],
      expiredPendingFiles: 0,
      expiredPendingBytes: 0,
    }
  }
  const base = readCachedBaseStorageSummary(dataDir)
  const db = getDb(dataDir)
  const expRow = db.prepare(
    "SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS bytes FROM media_objects WHERE status = 'active' AND expire_after_at > '' AND expire_after_at <= ?"
  ).get(nowIso)
  return {
    topicsIndexedCount: base.topicsIndexedCount,
    mediaUsage: base.mediaUsage,
    dbBackups: base.dbBackups,
    skillBackups: base.skillBackups,
    expiredPendingFiles: Number(expRow?.cnt) || 0,
    expiredPendingBytes: Number(expRow?.bytes) || 0,
  }
}

function shanghaiDayString(dateInput = new Date()) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput)
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d)
}

function runBackupWorkerTask({ monitor = false, dbPath, tempSqlite, tempGz, level = 6 }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const worker = new Worker(backupWorkerUrl, {
      workerData: { monitor, dbPath, tempSqlite, tempGz, level },
    })
    let settled = false
    worker.once('message', msg => {
      if (settled) return
      settled = true
      if (msg?.ok) {
        resolvePromise(msg)
      } else {
        const err = new Error(msg?.error || '后台生成数据库快照失败')
        if (msg?.code) err.code = msg.code
        rejectPromise(err)
      }
    })
    worker.once('error', err => {
      if (settled) return
      settled = true
      rejectPromise(err)
    })
    worker.once('exit', code => {
      if (settled) return
      settled = true
      if (code !== 0) {
        rejectPromise(new Error(`后台数据库备份线程异常退出（code ${code}）`))
      } else {
        rejectPromise(new Error('后台数据库备份线程未返回结果'))
      }
    })
  })
}

async function moveFileAcrossDevices(src, dest) {
  try {
    await rename(src, dest)
  } catch (err) {
    if (err?.code !== 'EXDEV') throw err
    await copyFile(src, dest)
    await unlink(src).catch(() => {})
  }
}

export async function createDatabaseBackupSnapshot({
  date = new Date(),
  keepCount = 14,
  storageAdapter = null,
  customDir,
  monitor = false,
} = {}) {
  const dataDir = resolveDataDirectory(customDir)
  const skipped = { skipped: true, reason: 'empty-database' }
  const prefix = monitor ? 'hot-monitor' : 'workbench'
  const monitorPath = join(dataDir, 'hot-monitor.sqlite')
  if (monitor ? !existsSync(monitorPath) : !hasDatabaseOrLegacyJson(dataDir)) return skipped
  const { db, dbPath } = monitor ? { dbPath: monitorPath } : getDbInstance(dataDir)
  if (!monitor && !db.prepare('SELECT 1 FROM kv_documents LIMIT 1').get()) return skipped
  if (!Number.isSafeInteger(keepCount) || keepCount < 1) throw new Error('备份保留数量必须是正整数')
  const day = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : shanghaiDayString(date)
  const adapterEnabled = Boolean(storageAdapter?.isEnabled?.())
  const flightKey = `${dataDir}::${prefix}::${day}::${keepCount}::${adapterEnabled ? 'cloud' : 'local'}`
  const existingFlight = inflightDatabaseBackups.get(flightKey)
  if (existingFlight) return existingFlight

  const taskPromise = (async () => {
    const objectKey = `backups/db/${prefix}-${day}.sqlite.gz`
    const tempDir = await mkdtemp(join(tmpdir(), 'workbench-backup-'))
    const tempSqlite = join(tempDir, 'snapshot.sqlite')
    const tempGz = join(tempDir, 'snapshot.sqlite.gz')

    try {
      const workerOut = await runBackupWorkerTask({ monitor, dbPath, tempSqlite, tempGz, level: 6 })
      if (workerOut?.skipped) return skipped
      const gzBytes = Number(workerOut.gzBytes) || 0
      const rawBytes = Number(workerOut.rawBytes) || 0

      let removedKeys = []
      let skillBackup = { keys: [], removedKeys: [] }
      if (adapterEnabled) {
        if (!monitor) skillBackup = await backupSkillPackages(dataDir, storageAdapter)
        const compressedBuffer = await readFile(tempGz)
        await storageAdapter.putObject(objectKey, compressedBuffer, 'application/gzip')
        if (skillBackup.removedKeys.length) await storageAdapter.deleteObjects(skillBackup.removedKeys)
        const existing = await storageAdapter.listObjects('backups/db/' + prefix + '-')
        const sorted = existing
          .map(entry => (typeof entry === 'string' ? entry : entry.key))
          .filter(k => k.startsWith('backups/db/' + prefix + '-') && /^backups\/db\/(?:hot-monitor|workbench)-\d{4}-\d{2}-\d{2}\.sqlite\.gz$/.test(k))
          .sort()
        if (sorted.length > keepCount) {
          removedKeys = sorted.slice(0, sorted.length - keepCount)
          await storageAdapter.deleteObjects(removedKeys)
        }
      } else {
        const localBackupDir = join(dataDir, 'backups', 'db')
        await mkdir(localBackupDir, { recursive: true, mode: 0o700 })
        const targetFile = join(dataDir, objectKey)
        const staging = `${targetFile}.${randomUUID()}.tmp`
        try {
          await moveFileAcrossDevices(tempGz, staging)
          await rename(staging, targetFile)
        } finally {
          await rm(staging, { force: true })
        }
        const names = (await readdir(localBackupDir).catch(() => []))
          .filter(n => n.startsWith(prefix + '-') && /^(?:hot-monitor|workbench)-\d{4}-\d{2}-\d{2}\.sqlite\.gz$/.test(n))
          .sort()
        if (names.length > keepCount) {
          const toDrop = names.slice(0, names.length - keepCount)
          removedKeys = toDrop.map(n => `backups/db/${n}`)
          await Promise.all(toDrop.map(n => unlink(join(localBackupDir, n)).catch(() => {})))
        }
      }

      const snapNowIso = new Date().toISOString()
      upsertMediaObject({
        objectKey,
        category: monitor ? 'monitor-backup' : 'db-backup',
        sizeBytes: gzBytes,
        status: 'active',
        createdAt: snapNowIso,
        updatedAt: snapNowIso,
      }, customDir)
      if (Array.isArray(skillBackup.items) && skillBackup.items.length > 0) {
        for (const item of skillBackup.items) {
          if (!item?.key) continue
          const itemTs = item.lastModified || snapNowIso
          upsertMediaObject({
            objectKey: item.key,
            category: 'skill-backup',
            sizeBytes: Number(item.sizeBytes) || 0,
            status: 'active',
            createdAt: itemTs,
            updatedAt: itemTs,
          }, customDir)
        }
      }
      const allRemovedBackupKeys = [
        ...removedKeys,
        ...(Array.isArray(skillBackup.removedKeys) ? skillBackup.removedKeys : []),
      ]
      if (allRemovedBackupKeys.length) {
        removeMediaObjects(allRemovedBackupKeys, { hardDelete: true, customDir })
      }

      return {
        objectKey,
        sizeBytes: gzBytes,
        rawBytes,
        removedKeys,
        skillBackup,
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })()

  inflightDatabaseBackups.set(flightKey, taskPromise)
  try {
    return await taskPromise
  } finally {
    if (inflightDatabaseBackups.get(flightKey) === taskPromise) {
      inflightDatabaseBackups.delete(flightKey)
    }
  }
}
