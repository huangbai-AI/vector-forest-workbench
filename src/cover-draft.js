// Shared URL, account-scoped draft storage, and project artifact output helpers.

export function coverDocumentUrl(text) {
  if (typeof text !== 'string') return ''
  try {
    const url = new URL(text.trim())
    const host = url.hostname.toLowerCase()
    const validHost = host.endsWith('.feishu.cn') ||
      host.endsWith('.larksuite.com') ||
      host.endsWith('.larkoffice.com') ||
      host === 'doubao.com' ||
      host.endsWith('.doubao.com')
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port &&
        validHost && /^\/(docx|wiki|docs)\/[A-Za-z0-9_-]{3,128}\/?$/.test(url.pathname)) {
      return url.origin + url.pathname.replace(/\/+$/, '')
    }
  } catch {}
  return ''
}

export function coverDraftKey(projectId, link, accountId = '') {
  const doc = coverDocumentUrl(link)
  const base = doc ? projectId + '\n' + doc : projectId
  return accountId ? `${accountId}::${base}` : base
}

// 保留原有文档和独立创作草稿的存储位置，同一个项目里的手填稿与飞书稿分别保存。
export function coverSourceKey(projectId, link, accountId, mode) {
  const key = coverDraftKey(projectId, link, accountId)
  if (mode === 'paste' && coverDocumentUrl(link)) return key + '\npaste'
  if (mode === 'document' && !coverDocumentUrl(link)) return key + '\nlink-pending'
  return key
}

export function initialCoverSource(projectId, link, accountId, storage) {
  if (!coverDocumentUrl(link)) return 'paste'
  const saved = loadAccountDrafts(accountId, storage)
  const paste = saved[coverSourceKey(projectId, link, accountId, 'paste')]
  const doc = saved[coverSourceKey(projectId, link, accountId, 'document')]
  return paste?.updatedAt > (doc?.updatedAt || 0) ? 'paste' : 'document'
}

const DRAFT_STORAGE_PREFIX = 'workbench-cover-drafts-v2:'
const MAX_DRAFTS_PER_ACCOUNT = 24
const CUSTOM_FACE_SESSION_PREFIX = 'workbench-cover-face-v2:'
const UNSAVED_JOB_PREFIX = 'workbench-cover-unsaved-v2:'

function draftStorageKey(accountId) {
  return DRAFT_STORAGE_PREFIX + (accountId || 'anonymous')
}

export function loadAccountDrafts(accountId, storage = globalThis.localStorage) {
  if (!storage) return {}
  try {
    const parsed = JSON.parse(storage.getItem(draftStorageKey(accountId)) || '{}')
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export function readAccountDraft(accountId, key, fallbackDraft = {}, storage = globalThis.localStorage) {
  const all = loadAccountDrafts(accountId, storage)
  const entry = all[key]
  if (!entry?.draft) return fallbackDraft
  const draft = { ...fallbackDraft, ...entry.draft }
  if (!draft.script && !draft.scriptEdited) draft.script = null
  return draft
}

export function saveAccountDraft(accountId, key, draft, storage = globalThis.localStorage) {
  if (!storage || !accountId) return false
  const sKey = draftStorageKey(accountId)
  const all = loadAccountDrafts(accountId, storage)
  const next = {
    ...all,
    [key]: { draft, updatedAt: Date.now() },
  }
  const sortedEntries = Object.entries(next)
    .sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0))
    .slice(0, MAX_DRAFTS_PER_ACCOUNT)

  const tryWrite = entries => {
    storage.setItem(sKey, JSON.stringify(Object.fromEntries(entries)))
    return true
  }
  try {
    return tryWrite(sortedEntries)
  } catch {
    // Evict older half on storage quota pressure instead of silently losing new edits
    try {
      const trimmed = sortedEntries.slice(0, Math.max(1, Math.floor(sortedEntries.length / 2)))
      return tryWrite(trimmed)
    } catch {
      return false
    }
  }
}

export function clearAccountSessionCaches(accountId) {
  for (const store of [globalThis.sessionStorage, globalThis.localStorage]) {
    if (!store) continue
    try {
      for (const k of Object.keys(store)) {
        if (accountId
          ? (k.startsWith(CUSTOM_FACE_SESSION_PREFIX + accountId + ':') || k.startsWith(UNSAVED_JOB_PREFIX + accountId + ':'))
          : (k.startsWith(CUSTOM_FACE_SESSION_PREFIX) || k.startsWith(UNSAVED_JOB_PREFIX))) {
          store.removeItem(k)
        }
      }
    } catch {}
  }
}

export function saveSessionCustomFace(accountId, draftKey, dataUrl) {
  if (!accountId || !globalThis.sessionStorage) return
  const k = `${CUSTOM_FACE_SESSION_PREFIX}${accountId}:${draftKey}`
  try {
    if (!dataUrl || dataUrl.length > 3.5 * 1024 * 1024) globalThis.sessionStorage.removeItem(k)
    else globalThis.sessionStorage.setItem(k, dataUrl)
  } catch {}
}

export function loadSessionCustomFace(accountId, draftKey) {
  if (!accountId || !globalThis.sessionStorage) return ''
  try {
    return globalThis.sessionStorage.getItem(`${CUSTOM_FACE_SESSION_PREFIX}${accountId}:${draftKey}`) || ''
  } catch {
    return ''
  }
}

export function savePersistedUnsavedJob(accountId, draftKey, job) {
  if (!accountId) return
  const k = `${UNSAVED_JOB_PREFIX}${accountId}:${draftKey}`
  for (const store of [globalThis.sessionStorage, globalThis.localStorage]) {
    if (!store) continue
    try {
      if (!job) store.removeItem(k)
      else store.setItem(k, JSON.stringify(job))
      if (job) return
    } catch {}
  }
}

export function loadPersistedUnsavedJob(accountId, draftKey) {
  if (!accountId) return null
  const k = `${UNSAVED_JOB_PREFIX}${accountId}:${draftKey}`
  for (const store of [globalThis.sessionStorage, globalThis.localStorage]) {
    if (!store) continue
    try {
      const raw = store.getItem(k)
      if (raw) return JSON.parse(raw)
    } catch {}
  }
  return null
}

export function extractCoverVariants(result) {
  const out = {}
  for (const ratio of ['16:9', '4:3']) {
    const url = result?.variants?.[ratio]?.imageUrl
    if (url) out[ratio] = url
  }
  return out
}

export function coverOutput(result, confirmedTitle, confirmedCopy, options = null) {
  const safeResult = result || {}
  const title = confirmedTitle?.trim() || ''
  const copy = confirmedCopy?.trim() || ''

  const draftTitles = Array.isArray(options?.draftTitles)
    ? options.draftTitles.map(t => (typeof t === 'string' ? t : t?.text || '').trim()).filter(Boolean)
    : []
  const draftCopies = Array.isArray(options?.draftCopies)
    ? options.draftCopies.map(c => (typeof c === 'string' ? c : c?.text || '').trim()).filter(Boolean)
    : []
  const copyEdited = Boolean(options?.copyManuallyEdited)
  const existingArtifacts = options?.existingArtifacts || null

  // If the user edited candidate titles/copy on the left without clicking the check button,
  // prefer their edited candidates rather than silently reverting to stale copy bundled on an old image.
  let resolvedTitles
  if (title) {
    resolvedTitles = [title]
  } else if (copyEdited && draftTitles.length) {
    resolvedTitles = draftTitles
  } else if (Array.isArray(safeResult.titles) && safeResult.titles.length) {
    resolvedTitles = safeResult.titles
  } else if (draftTitles.length) {
    resolvedTitles = draftTitles
  } else {
    resolvedTitles = existingArtifacts?.titles || []
  }

  let resolvedPost
  if (copy) {
    resolvedPost = copy
  } else if (copyEdited && draftCopies.length) {
    resolvedPost = draftCopies[0]
  } else if (safeResult.post) {
    resolvedPost = safeResult.post
  } else if (draftCopies.length) {
    resolvedPost = draftCopies[0]
  } else {
    resolvedPost = existingArtifacts?.post || ''
  }

  const coverVariants = extractCoverVariants(safeResult)

  return {
    ...(safeResult.imageUrl ? { coverImageUrl: safeResult.imageUrl } : {}),
    ...(safeResult.coverTitle ? { coverTitle: safeResult.coverTitle } : {}),
    ...(safeResult.subtitle ? { coverSubtitle: safeResult.subtitle } : {}),
    ...(Object.keys(coverVariants).length ? { coverVariants } : {}),
    ...(safeResult.isFinal ? { coverIsFinal: true } : {}),
    post: resolvedPost,
    titles: resolvedTitles,
  }
}
