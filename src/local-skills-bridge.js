const listeners = new Set()
const visibilityListeners = new Set()
let skillLibraryVisible = false
let localState = {
  ready: false,
  loading: false,
  supported: false,
  bridgeKind: '',
  baseDir: '~/.codex/skills',
  skills: null, // Record<slug, { slug, contentHash, fileCount, syncedHash, syncedAt }>
  error: '',
}

function emit() {
  for (const fn of listeners) {
    try { fn(localState) } catch {}
  }
}

export function getSkillLibraryVisible() {
  return skillLibraryVisible
}

export function setSkillLibraryVisible(next) {
  const clean = Boolean(next)
  if (skillLibraryVisible === clean) return
  skillLibraryVisible = clean
  for (const fn of visibilityListeners) {
    try { fn(skillLibraryVisible) } catch {}
  }
}

export function subscribeSkillLibraryVisible(listener) {
  visibilityListeners.add(listener)
  return () => visibilityListeners.delete(listener)
}

export function subscribeLocalSkills(listener) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function getLocalSkillsSnapshot() {
  return localState
}

export function detectLocalSkillsBridge() {
  if (typeof window === 'undefined') return ''
  if (typeof window.vfLocalSkills?.invoke === 'function') return 'orca'
  if (typeof window.webkit?.messageHandlers?.localSkills?.postMessage === 'function') return 'macos'
  if (window.WorkbenchMobileApp) return ''
  const host = window.location?.hostname || ''
  if (host === '127.0.0.1' || host === 'localhost') return 'loopback'
  return ''
}

export function hasLocalSkillsBridge() {
  return Boolean(detectLocalSkillsBridge())
}

export function isMobileClient() {
  if (typeof window === 'undefined') return false
  if (window.WorkbenchMobileApp) return true
  return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '')
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer)
  const chunkSize = 0x8000
  const chunks = []
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize)
    chunks.push(String.fromCharCode.apply(null, sub))
  }
  return btoa(chunks.join(''))
}

async function invokeNativeOrLoopback(payload) {
  const kind = detectLocalSkillsBridge()
  if (kind === 'orca') {
    const res = await window.vfLocalSkills.invoke(payload)
    if (!res?.ok && !res?.cancelled) throw new Error(res?.error || '本机 Skill 目录操作失败')
    return res
  }
  if (kind === 'macos') {
    const res = await window.webkit.messageHandlers.localSkills.postMessage(payload)
    if (!res?.ok && !res?.cancelled) throw new Error(res?.error || '本机 Skill 目录操作失败')
    return res
  }
  if (kind === 'loopback') {
    const res = await fetch('/api/workbench', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'skills.localBridge', input: payload }),
    })
    const json = await res.json().catch(() => ({}))
    if (!res.ok || json?.ok !== true) {
      throw new Error(json?.error || '读取本机 Skill 目录失败')
    }
    return json
  }
  throw new Error('当前环境不支持直接读写本机 Skill 目录')
}

let activeRefresh = null
let stateMutationSeq = 0

const SYNCED_HASH_STORAGE_KEY = 'vf.skillSyncedHashes.v2'
const memorySyncedRecords = new Map()
let storageHydrated = false

function hydrateRememberedSyncedRecords() {
  if (storageHydrated) return
  storageHydrated = true
  try {
    if (typeof window === 'undefined' || !window.localStorage) return
    const raw = window.localStorage.getItem(SYNCED_HASH_STORAGE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object') {
      for (const [slug, rec] of Object.entries(parsed)) {
        if (!slug) continue
        if (typeof rec === 'string' && rec.trim()) {
          memorySyncedRecords.set(slug, { hash: rec.trim(), at: '', diskSyncedSeen: null })
        } else if (rec && typeof rec === 'object' && typeof rec.hash === 'string' && rec.hash.trim()) {
          memorySyncedRecords.set(slug, {
            hash: rec.hash.trim(),
            at: typeof rec.at === 'string' ? rec.at : '',
            diskSyncedSeen: typeof rec.diskSyncedSeen === 'string' ? rec.diskSyncedSeen : null,
          })
        }
      }
    }
  } catch {}
}

function persistRememberedSyncedRecords() {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return
    window.localStorage.setItem(SYNCED_HASH_STORAGE_KEY, JSON.stringify(Object.fromEntries(memorySyncedRecords)))
  } catch {}
}

function getRememberedSyncedRecord(slug) {
  if (!slug) return null
  hydrateRememberedSyncedRecords()
  return memorySyncedRecords.get(slug) || null
}

function rememberSyncedRecord(slug, hash, { at = '', diskSyncedSeen = null } = {}) {
  const cleanHash = typeof hash === 'string' ? hash.trim() : ''
  if (!slug || !cleanHash) return
  hydrateRememberedSyncedRecords()
  const cleanAt = typeof at === 'string' && at ? at : new Date().toISOString()
  const cleanDiskSeen = typeof diskSyncedSeen === 'string' ? diskSyncedSeen.trim() : null
  const prev = memorySyncedRecords.get(slug)
  if (prev && prev.hash === cleanHash && prev.diskSyncedSeen === cleanDiskSeen && (!at || prev.at === cleanAt)) {
    return
  }
  memorySyncedRecords.set(slug, { hash: cleanHash, at: cleanAt, diskSyncedSeen: cleanDiskSeen })
  persistRememberedSyncedRecords()
}

export function resetRememberedSyncedHashes() {
  storageHydrated = true
  memorySyncedRecords.clear()
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.removeItem(SYNCED_HASH_STORAGE_KEY)
    }
  } catch {}
}

function isSeedVersionToken(value) {
  return typeof value === 'string' && /^seed-/i.test(value.trim())
}

function extractDiskSyncedVersion(local) {
  const candidates = [
    local?.syncedHash,
    local?.version,
    local?.syncedVersion,
    local?.syncMeta?.syncedHash,
    local?.syncRecord?.version,
  ]
  for (const raw of candidates) {
    if (typeof raw === 'string' && raw.trim()) return raw.trim()
  }
  return ''
}

function extractInstalledContentHash(local) {
  const candidates = [
    local?.localHash,
    local?.syncedContentHash,
    local?.installedContentHash,
    local?.installedHash,
    local?.syncMeta?.localHash,
    local?.syncMeta?.contentHash,
    local?.syncRecord?.contentHash,
  ]
  for (const raw of candidates) {
    if (typeof raw === 'string' && raw.trim() && !isSeedVersionToken(raw)) {
      return raw.trim()
    }
  }
  return ''
}

function resolveAuthoritativeSyncedHash(slug, local) {
  const rawDiskToken = extractDiskSyncedVersion(local)
  const installedContentHash = extractInstalledContentHash(local)
  const diskHash = (isSeedVersionToken(rawDiskToken) && installedContentHash)
    ? installedContentHash
    : (rawDiskToken || installedContentHash)
  const seenToken = rawDiskToken || diskHash
  const diskAtMs = Date.parse(local?.syncedAt || '') || 0
  const mem = getRememberedSyncedRecord(slug)
  if (!mem) return diskHash
  if (!diskHash) return mem.hash
  if (diskHash === mem.hash) return diskHash

  // 若磁盘仍停留在旧的 seed-* 版本标识而缺少 localHash，且内存已记住真实内容哈希，绝不用旧 seed-* 降级覆盖真实哈希
  if (isSeedVersionToken(diskHash) && mem.hash && !isSeedVersionToken(mem.hash)) {
    if (mem.diskSyncedSeen === null || mem.diskSyncedSeen === seenToken) {
      if (mem.diskSyncedSeen === null && seenToken) {
        rememberSyncedRecord(slug, mem.hash, { at: mem.at, diskSyncedSeen: seenToken })
      }
      return mem.hash
    }
  }

  const memAtMs = Date.parse(mem.at || '') || 0
  const diskChangedFromKnownSeen = mem.diskSyncedSeen !== null && seenToken !== mem.diskSyncedSeen
  const diskChangedWhenUnseen = mem.diskSyncedSeen === null && !(memAtMs > 0 && diskAtMs > 0 && memAtMs > diskAtMs)
  if (diskChangedFromKnownSeen || (diskAtMs > 0 && memAtMs > 0 && diskAtMs >= memAtMs) || diskChangedWhenUnseen) {
    rememberSyncedRecord(slug, diskHash, { at: local?.syncedAt || new Date().toISOString(), diskSyncedSeen: seenToken })
    return diskHash
  }
  return mem.hash
}

export async function refreshLocalSkills(options = {}, depth = 0) {
  const force = Boolean(options?.force)
  const kind = detectLocalSkillsBridge()
  if (!kind) {
    localState = { ...localState, ready: true, loading: false, supported: false, bridgeKind: '' }
    emit()
    return localState
  }
  if (activeRefresh) {
    if (!force) return activeRefresh
    await activeRefresh.catch(() => {})
    if (activeRefresh) return activeRefresh
  }

  const seqAtStart = stateMutationSeq
  localState = { ...localState, loading: true, supported: true, bridgeKind: kind, error: '' }
  emit()

  let retryNeeded = false
  activeRefresh = (async () => {
    try {
      const res = await invokeNativeOrLoopback({ op: 'list' })
      if (stateMutationSeq !== seqAtStart) {
        if (depth < 2) {
          retryNeeded = true
        } else {
          localState = { ...localState, loading: false }
        }
        return localState
      }
      const nextSkills = res.skills || {}
      for (const [slug, info] of Object.entries(nextSkills)) {
        if (extractDiskSyncedVersion(info) || extractInstalledContentHash(info)) {
          resolveAuthoritativeSyncedHash(slug, info)
        }
      }
      localState = {
        ready: true,
        loading: false,
        supported: true,
        bridgeKind: kind,
        baseDir: res.baseDir || '~/.codex/skills',
        skills: nextSkills,
        error: '',
      }
    } catch (err) {
      if (stateMutationSeq !== seqAtStart) {
        if (depth < 2) {
          retryNeeded = true
        } else {
          localState = { ...localState, loading: false }
        }
      } else {
        localState = {
          ...localState,
          ready: true,
          loading: false,
          supported: kind !== 'loopback',
          error: err.message || '暂时无法检查本机 Skill 目录',
        }
      }
    } finally {
      activeRefresh = null
      if (!retryNeeded) emit()
    }
    return localState
  })()

  const settled = await activeRefresh
  if (retryNeeded) {
    return refreshLocalSkills({ force: true }, depth + 1)
  }
  return settled
}

export function compareSkillWithLocal(skill, snapshot = localState) {
  let baseHash = ''
  function result(status, label) {
    const isUpdate = status === 'outdated'
    return { status, needsSync: isUpdate || status === 'missing', isUpdate, label, baseHash }
  }
  if (!snapshot?.supported || !snapshot?.skills || snapshot.error || !skill?.slug) {
    return result('unsupported', '')
  }
  if (skill.githubPending) return result('pending', '尚未核对 GitHub 版本')
  const local = snapshot.skills[skill.slug]
  if (!local) return result('missing', '本机未安装')

  const cloudHash = (skill.contentHash || '').trim()
  const localHash = (local.contentHash || '').trim()
  if (!localHash) return result('unknown', '无法读取本机版本')
  const synced = resolveAuthoritativeSyncedHash(skill.slug, local)
  if (!isSeedVersionToken(synced)) {
    baseHash = synced
  } else if (synced === skill.legacyVersionHash?.trim()) {
    baseHash = cloudHash
    if (baseHash) rememberSyncedRecord(skill.slug, baseHash, { diskSyncedSeen: synced, at: local.syncedAt })
  }

  if (cloudHash && localHash === cloudHash) {
    const installedHash = extractInstalledContentHash(local)
    const seenToken = extractDiskSyncedVersion(local) || installedHash
    const syncAt = seenToken === cloudHash || installedHash === cloudHash ? local.syncedAt : ''
    rememberSyncedRecord(skill.slug, cloudHash, { at: syncAt, diskSyncedSeen: seenToken })
    baseHash = cloudHash
    return result('synced', '已与本机一致')
  }
  if (!baseHash) return result('unknown', '无法确认上次同步版本')
  if (localHash !== baseHash) {
    if (!cloudHash || cloudHash === baseHash) return result('local_modified', '本机有改动')
    return result('conflict', '本机有改动，请先核对线上版本')
  }
  if (cloudHash) return result('outdated', '线上有改动')
  return result('present', '本机已存在')
}

export async function markLocalSkillSynced(slug, syncedHash = '', options = {}) {
  if (!slug) return false
  const cleanTargetHash = typeof syncedHash === 'string' ? syncedHash.trim() : ''
  const onlyIfContentMatches = Boolean(options?.onlyIfContentMatches)

  let existingLocal = localState.skills?.[slug]
  if (onlyIfContentMatches && cleanTargetHash && existingLocal?.contentHash !== cleanTargetHash) {
    const freshSnap = await refreshLocalSkills({ force: true })
    existingLocal = freshSnap.skills?.[slug]
    if (!existingLocal || existingLocal.contentHash !== cleanTargetHash) {
      return false
    }
  }

  const effectiveHash = cleanTargetHash || (typeof existingLocal?.contentHash === 'string' ? existingLocal.contentHash.trim() : '')
  if (!effectiveHash) return false

  const nowIso = new Date().toISOString()
  const prevDiskSynced = typeof existingLocal?.syncedHash === 'string' ? existingLocal.syncedHash.trim() : ''
  stateMutationSeq++
  rememberSyncedRecord(slug, effectiveHash, { at: nowIso, diskSyncedSeen: prevDiskSynced })

  if (existingLocal) {
    localState = {
      ...localState,
      skills: {
        ...localState.skills,
        [slug]: {
          ...existingLocal,
          contentHash: cleanTargetHash && !onlyIfContentMatches ? cleanTargetHash : existingLocal.contentHash,
          syncedHash: effectiveHash,
          syncedAt: nowIso,
        },
      },
    }
    emit()
  }

  const kind = detectLocalSkillsBridge()
  if (!kind) return true
  try {
    const res = await invokeNativeOrLoopback({ op: 'markSynced', slug, versionHash: effectiveHash })
    if (res?.ok && res.syncedHash) {
      rememberSyncedRecord(slug, res.syncedHash, { at: res.syncedAt || nowIso, diskSyncedSeen: res.syncedHash })
    }
  } catch {
    // Older native shells may not implement markSynced; authoritative memory record covers them seamlessly.
  }
  return true
}

async function readSyncTarget(skill, allowOverwrite) {
  // 新客户端只读取目标目录。旧客户端忽略 slug，仍然返回完整列表。
  const snapshot = await invokeNativeOrLoopback({ op: 'list', slug: skill.slug })
  if (!snapshot?.skills || snapshot.error) throw new Error('无法检查本机文件，已停止同步')
  const local = snapshot.skills[skill.slug]
  const comparison = compareSkillWithLocal(skill, { supported: true, skills: snapshot.skills })
  if ((local && !local.contentHash) || (!allowOverwrite && !comparison.needsSync)) {
    throw new Error(`「${skill.name || skill.slug}」${comparison.label}，已停止同步`)
  }
  return { expectedLocalHash: local?.contentHash || '', baseHash: comparison.baseHash }
}

export function skillPackageUrl(skill, action = 'skillDownload') {
  return '/api/workbench?' + action + '=' + encodeURIComponent(skill.id) +
    (skill.githubVersion ? '&githubVersion=' + encodeURIComponent(skill.githubVersion) : '')
}

export async function syncSkillToLocal(skill, { allowOverwrite = false, signal } = {}) {
  signal?.throwIfAborted()
  if (skill.githubPending) throw new Error('尚未核对 GitHub 版本，请稍后重试')
  const kind = detectLocalSkillsBridge()
  if (!kind) throw new Error('请在桌面客户端或 Orca 中同步到本地')
  const overwrite = allowOverwrite === true
  const expectedVersionHash = (skill.contentHash || skill.versionHash || '').trim()
  const { expectedLocalHash, baseHash } = await readSyncTarget(skill, overwrite)
  const guard = { slug: skill.slug, expectedVersionHash, expectedLocalHash, baseHash, allowOverwrite: overwrite }
  let res
  signal?.throwIfAborted()
  if (kind === 'loopback') {
    res = await invokeNativeOrLoopback({ op: 'syncById', id: skill.id, githubVersion: skill.githubVersion, ...guard })
  } else {
    const url = skillPackageUrl(skill)
    const dl = await fetch(url, { signal })
    if (!dl.ok) {
      const errJson = await dl.json().catch(() => ({}))
      throw new Error(errJson.error || `下载「${skill.name}」安装包失败`)
    }
    const headerVer = (dl.headers.get('x-skill-version') || '').trim()
    // 首次下载内置包时，服务端会将旧 seed 标识补全为实际内容版本。
    const hydratingSeed = !expectedLocalHash && !skill.contentHash && isSeedVersionToken(expectedVersionHash)
    const changedMessage = '云端版本已变化，请刷新后重新同步'
    if (!headerVer || (!hydratingSeed && expectedVersionHash && expectedVersionHash !== headerVer)) {
      throw new Error(changedMessage)
    }
    const zipBase64 = arrayBufferToBase64(await dl.arrayBuffer())
    const latest = await fetch(url, { method: 'HEAD', cache: 'no-store', signal })
    if (!latest.ok || latest.headers.get('x-skill-version') !== headerVer) throw new Error(changedMessage)
    // 兼容尚未实现写入前检查的旧桌面端，下载完成后必须重新读盘。
    const latestLocal = await readSyncTarget(skill, overwrite)
    if (latestLocal.expectedLocalHash !== expectedLocalHash || latestLocal.baseHash !== baseHash) {
      throw new Error('下载期间本机文件已变化，请检查后重新同步')
    }
    signal?.throwIfAborted()
    res = await invokeNativeOrLoopback({ op: 'sync', ...guard, versionHash: headerVer, zipBase64 })
  }

  if (res?.ok) {
    const syncedHash = String(res.syncedHash || res.contentHash || '').trim()
    const syncedAt = res.syncedAt || new Date().toISOString()
    stateMutationSeq++
    if (syncedHash) rememberSyncedRecord(skill.slug, syncedHash, { at: syncedAt, diskSyncedSeen: syncedHash })
    const nextSkills = {
      ...(localState.skills || {}),
      [skill.slug]: {
        slug: skill.slug,
        contentHash: res.contentHash,
        fileCount: res.fileCount || skill.fileCount || 1,
        syncedHash,
        syncedAt,
      },
    }
    localState = { ...localState, ready: true, skills: nextSkills, error: '' }
    emit()
  }
  return res
}

export async function packLocalSkillAsBlob(slug) {
  const res = await invokeNativeOrLoopback({ op: 'packLocal', slug })
  const b64 = res.zipBase64 || ''
  let blob = null
  if (b64 && typeof fetch === 'function') {
    try {
      const dataRes = await fetch(`data:application/zip;base64,${b64}`)
      if (dataRes.ok) blob = await dataRes.blob()
    } catch {}
  }
  if (!blob) {
    const binary = atob(b64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    blob = new Blob([bytes], { type: 'application/zip' })
  }
  return {
    blob,
    fileCount: res.fileCount,
    contentHash: res.contentHash,
  }
}

export async function downloadSkillPackage(skill) {
  const filename = `${skill.slug || 'skill'}.zip`
  const dl = await fetch(skillPackageUrl(skill))
  if (!dl.ok) {
    const errJson = await dl.json().catch(() => ({}))
    throw new Error(errJson.error || '下载 Skill 安装包失败')
  }
  const buf = await dl.arrayBuffer()
  const kind = detectLocalSkillsBridge()
  if (kind === 'macos' || kind === 'orca') {
    const zipBase64 = arrayBufferToBase64(buf)
    const res = await invokeNativeOrLoopback({ op: 'saveZip', filename, zipBase64 })
    return { saved: Boolean(res?.ok), cancelled: Boolean(res?.cancelled) }
  }
  const blob = new Blob([buf], { type: 'application/zip' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10000)
  return { saved: true, cancelled: false }
}

export function sendDesktopSkillNotification(title, body) {
  try {
    if (typeof window !== 'undefined' && window.vfLocalSkills?.notify) {
      window.vfLocalSkills.notify({ title, body })
      return
    }
    if (typeof window !== 'undefined' && window.webkit?.messageHandlers?.notify) {
      window.webkit.messageHandlers.notify.postMessage({ title, body })
      return
    }
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      new Notification(title, { body })
    }
  } catch {}
}
