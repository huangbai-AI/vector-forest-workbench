import { pageResult } from './page-data.js'
import { hasFiles } from './FileDrop.jsx'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { copyPlainText } from './clipboard.js'
import { usePageState } from './Account.jsx'
import { watchRefresh } from './background-refresh.js'
import { DropdownMenu } from 'radix-ui'
import * as Dialog from '@radix-ui/react-dialog'
import {
  ArrowDownToLine, ArrowUpFromLine, Bell, Check, Copy, Download, ExternalLink, Eye,
  FolderUp, GitBranch, MoreHorizontal, Plus, RefreshCw, RotateCcw, Search, Trash2, Upload, X,
} from 'lucide-react'
import {
  SKILL_CATEGORY_OPTIONS, SKILL_CATEGORY_TABS,
  skillCategoryLabel, skillDisplayName, skillSummary, skillUpdateDate, sortSkillsByCategory,
} from './skill-summary.js'
import { Button } from './components/ui/button.jsx'
import { hasNativeCliBridge, runLocalCliChat } from './local-cli-bridge.js'
import {
  compareSkillWithLocal, downloadSkillPackage, getLocalSkillsSnapshot,
  isMobileClient, markLocalSkillSynced, packLocalSkillAsBlob, refreshLocalSkills,
  setSkillLibraryVisible, subscribeLocalSkills, syncSkillToLocal,
} from './local-skills-bridge.js'
import { skillFileAction } from './skill-save.js'
import './skills.css'

const MAX_PACKAGE_BYTES = 80 * 1024 * 1024
const IGNORED_SEG = /(^|\/)(\.git|node_modules|__pycache__|\.venv|venv|\.DS_Store|__MACOSX|\.pytest_cache|\.mypy_cache|\.vf-sync\.json|\.idea|\.vscode)(\/|$)/
const ALLOWED_ENV_EXAMPLE = /^\.env\.(example|sample|template|defaults)$/i

function isIgnoredOrSensitiveClientPath(relPath) {
  if (!relPath || IGNORED_SEG.test(relPath)) return true
  const base = relPath.split('/').pop() || ''
  if (/^\.env$/i.test(base)) return true
  if (/^\.env\..+/i.test(base) && !ALLOWED_ENV_EXAMPLE.test(base)) return true
  if (/\.(pem|key|p12|pfx)$/i.test(base)) return true
  if (/^(id_rsa|id_ed25519)(\..+)?$/i.test(base)) return true
  if (/^(\.npmrc|\.pypirc|credentials\.json|client_secret.*\.json)$/i.test(base)) return true
  return false
}

function formatBytes(bytes) {
  const n = Number(bytes || 0)
  if (!Number.isFinite(n) || n <= 0) return ''
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

const crcTable = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    table[i] = c >>> 0
  }
  return table
})()

function crc32(bytes) {
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i++) {
    crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function dateToDos(ms) {
  const d = Number.isFinite(ms) ? new Date(ms) : new Date()
  const year = Math.min(2107, Math.max(1980, d.getFullYear()))
  const dosDate = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
  const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)
  return { dosDate: dosDate & 0xffff, dosTime: dosTime & 0xffff }
}

async function buildClientZipBlob(fileEntries, signal) {
  const encoder = new TextEncoder()
  const localParts = []
  const centralParts = []
  let offset = 0
  let count = 0
  let filteredSensitive = 0

  for (const { path, file } of fileEntries) {
    if (signal?.aborted) throw new DOMException('已取消上传', 'AbortError')
    const cleanPath = String(path || file.webkitRelativePath || file.name || '')
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
    if (!cleanPath) continue
    if (isIgnoredOrSensitiveClientPath(cleanPath)) {
      if (!/(^|\/)(\.DS_Store|__MACOSX|\.git|node_modules|__pycache__|\.venv|venv)(\/|$)/.test(cleanPath)) {
        filteredSensitive++
      }
      continue
    }
    if (count >= 2500) throw new Error('文件夹内文件过多（超过 2500 个），请检查是否选错目录')
    if (offset + (file.size || 0) > MAX_PACKAGE_BYTES * 2) {
      throw new Error('所选目录总体积过大（请确认未包含大体积视频或无关素材，或先压缩为 .zip 后上传）')
    }

    const nameBytes = encoder.encode(cleanPath)
    const dataBytes = new Uint8Array(await file.arrayBuffer())
    const sum = crc32(dataBytes)
    const { dosDate, dosTime } = dateToDos(file.lastModified)
    const isExec = /\.(sh|bash|zsh|command)$/i.test(cleanPath)
      || (/(^|\/)(scripts|bin)\//i.test(cleanPath) && /\.(py|mjs|js|ts|rb|pl)$/i.test(cleanPath))
      || (dataBytes.length >= 2 && dataBytes[0] === 0x23 && dataBytes[1] === 0x21)
    const unixMode = isExec ? 0o100755 : 0o100644

    const local = new Uint8Array(30)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(6, 0x0800, true)
    lv.setUint16(8, 0, true)
    lv.setUint16(10, dosTime, true)
    lv.setUint16(12, dosDate, true)
    lv.setUint32(14, sum, true)
    lv.setUint32(18, dataBytes.byteLength, true)
    lv.setUint32(22, dataBytes.byteLength, true)
    lv.setUint16(26, nameBytes.byteLength, true)
    lv.setUint16(28, 0, true)

    const central = new Uint8Array(46)
    const cv = new DataView(central.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, (3 << 8) | 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(8, 0x0800, true)
    cv.setUint16(10, 0, true)
    cv.setUint16(12, dosTime, true)
    cv.setUint16(14, dosDate, true)
    cv.setUint32(16, sum, true)
    cv.setUint32(20, dataBytes.byteLength, true)
    cv.setUint32(24, dataBytes.byteLength, true)
    cv.setUint16(28, nameBytes.byteLength, true)
    cv.setUint32(38, (unixMode << 16) >>> 0, true)
    cv.setUint32(42, offset, true)

    localParts.push(local, nameBytes, dataBytes)
    centralParts.push(central, nameBytes)
    offset += 30 + nameBytes.byteLength + dataBytes.byteLength
    count++
  }

  if (!count) throw new Error('所选文件夹中没有有效的 Skill 文件')

  const cdLength = centralParts.reduce((sum, part) => sum + part.byteLength, 0)
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, count, true)
  ev.setUint16(10, count, true)
  ev.setUint32(12, cdLength, true)
  ev.setUint32(16, offset, true)

  return {
    blob: new Blob([...localParts, ...centralParts, eocd], { type: 'application/zip' }),
    filteredSensitive,
  }
}

async function readDroppedEntries(dataTransfer) {
  const items = Array.from(dataTransfer?.items || [])
  const entries = items.map(item => item.webkitGetAsEntry?.()).filter(Boolean)
  if (!entries.length) {
    return {
      topDirs: 0,
      files: Array.from(dataTransfer?.files || []).map(file => ({ path: file.webkitRelativePath || file.name, file })),
    }
  }

  const topDirs = entries.filter(e => e.isDirectory).length
  if (topDirs > 1) {
    throw new Error('每次请拖入单个 Skill 文件夹，不要同时拖入多个目录')
  }

  const collected = []
  async function walk(entry, prefix = '') {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (IGNORED_SEG.test(rel)) return
    if (entry.isFile) {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject))
      collected.push({ path: rel, file })
    } else if (entry.isDirectory) {
      const reader = entry.createReader()
      let batch
      do {
        batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject))
        for (const child of batch) await walk(child, rel)
      } while (batch.length > 0)
    }
  }
  for (const entry of entries) await walk(entry)
  return { topDirs, files: collected }
}

async function generatePurposeViaLocalCli({ name, fileCount, files, skillMarkdown }) {
  if (!hasNativeCliBridge() || !skillMarkdown || skillMarkdown.trim().length < 12) return ''
  const total = fileCount || files?.length || 1
  const system = '请用一句简短的中文说明这个 Skill 能完成什么任务。直接从动作写起，建议 12 到 26 字。只输出用途，不重复名称，不列技术参数、文件或链接。'
  const prompt = `Skill 名称：${name}\n包含文件（共 ${total} 个）：${(files || []).slice(0, 25).join(', ')}\n\nSKILL.md 内容：\n${skillMarkdown.slice(0, 8000)}`
  try {
    const res = await runLocalCliChat({ system, prompt, timeoutMs: 20000 })
    const text = String(res?.reply || '').replace(/^["'「『]|["'」』]$/g, '').replace(/\s+/g, ' ').trim()
    if (text.length >= 8) return text.slice(0, 500)
  } catch {}
  return ''
}

function discardServerStage(token) {
  if (!token) return
  fetch('/api/workbench', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'skills.discardStage', input: { packageToken: token } }),
  }).catch(() => {})
}

function matchReasonForSkill(skill, lowerQuery) {
  if (!lowerQuery) return ''
  const visibleText = `${skill.name || ''} ${skillSummary(skill) || ''}`.toLowerCase()
  if (visibleText.includes(lowerQuery)) return ''
  if ((skill.slug || '').toLowerCase().includes(lowerQuery)) return `标识：${skill.slug}`
  if ((skill.githubUrl || '').toLowerCase().includes(lowerQuery)) return '匹配关联仓库'
  const maintainer = skill.updatedBy?.name || skill.uploadedBy?.name || ''
  if (maintainer.toLowerCase().includes(lowerQuery)) return `维护人：${maintainer}`
  if ((skill.description || '').toLowerCase().includes(lowerQuery)) return '匹配完整用途说明'
  return ''
}

export default function SkillLibrary({ refreshAuth }) {
  const [records, setItems, refreshOnShow] = usePageState('skills', null)
  const [meta, setMeta] = usePageState('skills.meta', null)
  const items = records ?? []
  const canManage = meta ? Boolean(meta.canManage) : true
  const deletedBuiltinCount = meta?.deletedBuiltinCount || 0

  const [loading, setLoading] = useState(!records)
  useEffect(() => {
    if (records !== null) setLoading(false)
  }, [records])
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('all')

  const [localSnap, setLocalSnap] = useState(getLocalSkillsSnapshot)
  const [dismissedSyncSig, setDismissedSyncSig] = useState('')
  const [syncingSlugs, setSyncingSlugs] = useState({})
  const [uploadingSlugs, setUploadingSlugs] = useState({})
  const [syncingAll, setSyncingAll] = useState(false)
  const [checkingGithub, setCheckingGithub] = useState(false)
  const [restoringBuiltins, setRestoringBuiltins] = useState(false)

  const [detailSkill, setDetailSkill] = useState(null)
  const [detailLoading, setDetailLoading] = useState(false)

  const [modal, setModal] = useState(null) // { kind: 'create' | 'update', skill?: object }
  const [sourceMode, setSourceMode] = useState('upload') // 'details' | 'upload' | 'github'
  const [staged, setStaged] = useState(null)
  const [conflictSkill, setConflictSkill] = useState(null)
  const [missingGithubRepo, setMissingGithubRepo] = useState(false)
  const [needsGithubToken, setNeedsGithubToken] = useState(false)
  const [uploadingPkg, setUploadingPkg] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [nameInput, setNameInput] = useState('')
  const [categoryInput, setCategoryInput] = useState('general')
  const [descInput, setDescInput] = useState('')
  const [githubInput, setGithubInput] = useState('')
  const [githubTouched, setGithubTouched] = useState(false)
  const [autoCreateRepo, setAutoCreateRepo] = useState(true)
  const [refreshAiDesc, setRefreshAiDesc] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [submitStatus, setSubmitStatus] = useState('')
  const [formError, setFormError] = useState('')

  const [tokenModalOpen, setTokenModalOpen] = useState(false)
  const [tokenInput, setTokenInput] = useState('')
  const [tokenSaving, setTokenSaving] = useState(false)
  const [tokenError, setTokenError] = useState('')
  const pendingAfterTokenRef = useRef(null)

  const [toastMsg, setToastMsg] = useState('')
  const [toastDanger, setToastDanger] = useState(false)
  const toastTimer = useRef()
  const readVersion = useRef(0)
  const pollingInFlight = useRef(false)
  const modalSessionRef = useRef(0)
  const uploadAbortRef = useRef(null)
  const submitCancelRef = useRef(false)

  useEffect(() => () => clearTimeout(toastTimer.current), [])

  const [deleteTarget, setDeleteTarget] = useState(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState('')

  const fileInputRef = useRef(null)
  const folderInputRef = useRef(null)
  const workspaceRef = useRef(null)
  const mobileMode = useMemo(isMobileClient, [])

  useEffect(() => {
    const el = workspaceRef.current
    if (!el) return
    const syncVis = () => setSkillLibraryVisible(!el.closest('[hidden]'))
    syncVis()
    const obs = typeof MutationObserver !== 'undefined'
      ? new MutationObserver(syncVis)
      : null
    let cur = el
    while (cur && cur !== document.body) {
      obs?.observe(cur, { attributes: true, attributeFilter: ['hidden', 'style', 'class'] })
      cur = cur.parentElement
    }
    return () => {
      obs?.disconnect()
      setSkillLibraryVisible(false)
    }
  }, [])

  function showToast(msg, danger = false, durationMs = 4200) {
    setToastMsg(msg)
    setToastDanger(danger)
    clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToastMsg(''), durationMs)
  }

  useEffect(() => {
    const unsub = subscribeLocalSkills(setLocalSnap)
    void refreshLocalSkills()
    return unsub
  }, [])

  async function loadSkills({ isBackground = false } = {}) {
    if (isBackground && pollingInFlight.current) return
    if (isBackground) pollingInFlight.current = true
    const version = ++readVersion.current
    try {
      const sinceParam = isBackground && meta?.revision ? `&sinceRevision=${meta.revision}` : ''
      const res = await fetch(`/api/workbench?skills=1${sinceParam}`)
      const json = await res.json().catch(() => ({}))
      if (version !== readVersion.current) return
      if (res.status === 401) {
        await refreshAuth?.()
        return
      }
      if (!res.ok) throw new Error(json.error || '暂时无法读取 Skill 列表')
      setMeta(prev => ({
        revision: json.revision || 0,
        canManage: json.canManage !== false,
        deletedBuiltinCount: json.deletedBuiltinCount || 0,
        githubAuth: json.githubAuth || prev?.githubAuth || null,
      }))
      if (!json.unchanged) {
        setItems(pageResult('skills', json))
      }
      setError('')
    } catch (err) {
      if (version === readVersion.current && !isBackground) setError(err.message)
    } finally {
      if (isBackground) pollingInFlight.current = false
      if (version === readVersion.current) setLoading(false)
    }
  }

  useEffect(() => {
    refreshOnShow(() => loadSkills({ isBackground: false }))
    const stop = watchRefresh(() => {
      void loadSkills({ isBackground: true })
      void refreshLocalSkills()
    }, 15000)
    return () => {
      readVersion.current++
      stop()
    }
  }, [])

  const sortedItems = useMemo(() => {
    const normalized = items.map(skill => {
      const displayName = skillDisplayName(skill)
      return displayName && displayName !== skill.name ? { ...skill, name: displayName } : skill
    })
    return sortSkillsByCategory(normalized)
  }, [items])

  const categoryCounts = useMemo(() => {
    const counts = { all: items.length, planning: 0, production: 0, operations: 0, general: 0 }
    for (const s of items) {
      const cat = s.category || 'general'
      if (counts[cat] !== undefined) counts[cat]++
      else counts.general++
    }
    return counts
  }, [items])

  const localStatusMap = useMemo(() => {
    const map = new Map()
    for (const skill of items) {
      map.set(skill.id, compareSkillWithLocal(skill, localSnap))
    }
    return map
  }, [items, localSnap])

  const pendingSyncSkills = useMemo(() => {
    if (!localSnap.supported || !localSnap.ready) return []
    return sortedItems.filter(s => localStatusMap.get(s.id)?.needsSync)
  }, [sortedItems, localStatusMap, localSnap.supported, localSnap.ready])

  const outdatedSyncCount = useMemo(() => {
    return pendingSyncSkills.filter(s => localStatusMap.get(s.id)?.isUpdate).length
  }, [pendingSyncSkills, localStatusMap])

  const syncBannerSignature = useMemo(() => {
    if (!pendingSyncSkills.length) return ''
    return pendingSyncSkills
      .map(s => `${s.slug}:${s.contentHash || s.versionHash || s.updatedAt || ''}`)
      .sort()
      .join('|')
  }, [pendingSyncSkills])

  const hasPendingSync = localSnap.supported && pendingSyncSkills.length > 0
  const showSyncBanner = hasPendingSync && syncBannerSignature !== dismissedSyncSig

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase()
    return sortedItems.filter(skill => {
      const cat = skill.category || 'general'
      if (filter !== 'all' && cat !== filter) return false
      if (!q) return true
      return [
        skill.name,
        skillSummary(skill),
        skill.description,
        skill.slug,
        skill.githubUrl,
        skill.uploadedBy?.name,
        skill.updatedBy?.name,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .includes(q)
    })
  }, [sortedItems, query, filter])

  async function ensureFullSkillDetail(skill) {
    if (skill.skillMarkdown && Array.isArray(skill.files) && skill.files.length > 0) return skill
    const res = await fetch(`/api/workbench?skillDetail=${encodeURIComponent(skill.id)}`)
    const json = await res.json().catch(() => ({}))
    if (res.status === 401) await refreshAuth?.()
    if (!res.ok) throw new Error(json.error || '读取 Skill 详情失败')
    if (json.item) {
      setItems(curr => Array.isArray(curr) ? curr.map(row => row.id === json.item.id ? json.item : row) : curr)
      return json.item
    }
    return skill
  }

  async function openDetailModal(skill) {
    setDetailSkill(skill)
    if (!skill.skillMarkdown || !Array.isArray(skill.files)) {
      setDetailLoading(true)
      try {
        const full = await ensureFullSkillDetail(skill)
        setDetailSkill(curr => curr?.id === skill.id ? full : curr)
      } catch (err) {
        showToast(err.message, true)
      } finally {
        setDetailLoading(false)
      }
    }
  }

  function defaultGithubRepoUrlForUpload(detectedSlug = '', detectedName = '', ownerOverride = '') {
    const cleanSlug = String(detectedSlug || '').trim()
    const cleanName = String(detectedName || '').trim().toLowerCase()
    if (cleanSlug || cleanName) {
      const existingMatch = items.find(s =>
        (cleanSlug && (s.slug || '').toLowerCase() === cleanSlug.toLowerCase()) ||
        (cleanName && (s.name || '').trim().toLowerCase() === cleanName)
      )
      if (existingMatch?.githubUrl) return existingMatch.githubUrl
    }
    if (!cleanSlug) return ''
    const owner = ownerOverride || meta?.githubAuth?.owner || 'huangbai-AI'
    return `https://github.com/${owner}/${cleanSlug}`
  }

  function openCreateModal() {
    modalSessionRef.current++
    if (staged?.packageToken) discardServerStage(staged.packageToken)
    setModal({ kind: 'create' })
    setSourceMode('upload')
    setStaged(null)
    setConflictSkill(null)
    setMissingGithubRepo(false)
    setNeedsGithubToken(false)
    setNameInput('')
    setCategoryInput(filter !== 'all' ? filter : 'general')
    setDescInput('')
    setGithubInput('')
    setGithubTouched(false)
    setAutoCreateRepo(true)
    setRefreshAiDesc(false)
    setFormError('')
    setSubmitStatus('')
  }

  function openUpdateModal(skill, defaultMode = 'details', { keepExistingStage = false } = {}) {
    modalSessionRef.current++
    if (!keepExistingStage && staged?.packageToken) discardServerStage(staged.packageToken)
    setModal({ kind: 'update', skill })
    setSourceMode(defaultMode)
    if (!keepExistingStage) setStaged(null)
    setConflictSkill(null)
    setMissingGithubRepo(false)
    setNeedsGithubToken(false)
    setNameInput(skill.name || '')
    setCategoryInput(skill.category || 'general')
    setDescInput(skill.description || '')
    setGithubInput(skill.githubUrl || '')
    setGithubTouched(false)
    setAutoCreateRepo(false)
    setRefreshAiDesc(false)
    setFormError('')
    setSubmitStatus('')
  }

  function cancelOngoingWork() {
    modalSessionRef.current++
    submitCancelRef.current = true
    uploadAbortRef.current?.abort()
    uploadAbortRef.current = null
    setUploadingPkg(false)
    setSubmitting(false)
    setSubmitStatus('')
  }

  function closeModal(force = false) {
    if (!force && (submitting || uploadingPkg)) return
    modalSessionRef.current++
    if (staged?.packageToken) discardServerStage(staged.packageToken)
    setModal(null)
    setStaged(null)
    setConflictSkill(null)
    setMissingGithubRepo(false)
    setNeedsGithubToken(false)
    setFormError('')
    setSubmitStatus('')
  }

  function openGithubTokenModal(initialError = '', retryAction = null) {
    pendingAfterTokenRef.current = retryAction
    setTokenInput('')
    setTokenError(initialError)
    setTokenModalOpen(true)
  }

  async function handleSaveGithubToken(event) {
    event?.preventDefault?.()
    if (tokenSaving) return
    const trimmed = tokenInput.trim()
    if (!trimmed) {
      setTokenError('请粘贴有效的 GitHub 访问令牌')
      return
    }
    setTokenSaving(true)
    setTokenError('')
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'skills.setGithubToken', input: { token: trimmed } }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) await refreshAuth?.()
      if (!res.ok) throw new Error(json.error || '验证并保存 GitHub 令牌失败')
      setMeta(m => ({ ...(m || { canManage: true }), githubAuth: json.githubAuth }))
      let refreshedAutoUrl = ''
      if (modal?.kind === 'create' && !githubTouched && staged?.detectedSlug && json.githubAuth?.owner) {
        refreshedAutoUrl = defaultGithubRepoUrlForUpload(staged.detectedSlug, staged.detectedName, json.githubAuth.owner)
        if (refreshedAutoUrl) setGithubInput(refreshedAutoUrl)
      }
      setTokenModalOpen(false)
      setTokenInput('')
      setNeedsGithubToken(false)
      showToast(`已保存团队 GitHub 令牌${json.githubAuth?.owner ? `（${json.githubAuth.owner}）` : ''}`)
      const nextRetry = pendingAfterTokenRef.current
      pendingAfterTokenRef.current = null
      if (typeof nextRetry === 'function') {
        setTimeout(() => void nextRetry(refreshedAutoUrl), 50)
      }
    } catch (err) {
      setTokenError(err.message || '保存 GitHub 令牌失败')
    } finally {
      setTokenSaving(false)
    }
  }

  function formatSaveToast({ unchanged, isUpdate, savedName, githubSync }) {
    if (githubSync?.pushed) {
      return `${isUpdate ? '已更新' : '已发布'}「${savedName}」并推送 GitHub 新提交 (${githubSync.commit})`
    }
    if (githubSync?.alreadyUpToDate) {
      return `「${savedName}」与 GitHub 远端 (${githubSync.commit}) 内容完全一致，无需新建提交`
    }
    if (unchanged) return '内容未发生变化'
    return isUpdate ? `已更新「${savedName}」` : `已发布「${savedName}」`
  }

  function clearStagedSelection() {
    if (staged?.packageToken) discardServerStage(staged.packageToken)
    setStaged(null)
    setConflictSkill(null)
  }

  async function uploadBlobAsStage(uploadBlob, uploadName, sessionSeq, extraFiltered = 0, extraMeta = {}) {
    if (uploadBlob.size > MAX_PACKAGE_BYTES) {
      throw new Error('Skill 包体积不能超过 80 MB')
    }
    const controller = new AbortController()
    uploadAbortRef.current = controller
    const res = await fetch(`/api/workbench?skillPackage=1&name=${encodeURIComponent(uploadName)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: uploadBlob,
      signal: controller.signal,
    })
    const json = await res.json().catch(() => ({}))
    if (sessionSeq !== modalSessionRef.current) {
      if (json?.packageToken) discardServerStage(json.packageToken)
      return
    }
    if (res.status === 401) await refreshAuth?.()
    if (!res.ok) throw new Error(json.error || '上传 Skill 文件失败')

    setStaged({
      ...json,
      ...extraMeta,
      filteredCount: (json.filteredCount || 0) + extraFiltered,
      label: uploadName,
    })
    if (modal?.kind === 'create') {
      if (json.detectedCategory && filter === 'all') {
        setCategoryInput(json.detectedCategory)
      }
      if (!githubTouched && !githubInput.trim() && json.detectedSlug) {
        const autoUrl = defaultGithubRepoUrlForUpload(json.detectedSlug, json.detectedName)
        if (autoUrl) setGithubInput(autoUrl)
      }
    }
  }

  async function stageLocalSelection(fileEntries, sessionSeq = modalSessionRef.current) {
    if (staged?.packageToken) {
      discardServerStage(staged.packageToken)
      setStaged(null)
    }
    setConflictSkill(null)
    setFormError('')

    if (!fileEntries.length) {
      setUploadingPkg(false)
      setFormError('所选文件夹或文件中没有可用的 Skill 内容')
      return
    }

    if (fileEntries.length > 1 && fileEntries.every(e => /\.(zip|skill)$/i.test(e.file.name))) {
      setUploadingPkg(false)
      setFormError('每次请上传单个 Skill 压缩包，不要同时选择多个压缩包')
      return
    }

    setUploadingPkg(true)
    try {
      let uploadBlob
      let uploadName = ''
      let filteredSensitive = 0

      if (fileEntries.length === 1 && /\.(zip|skill|md)$/i.test(fileEntries[0].file.name) && !fileEntries[0].file.webkitRelativePath) {
        uploadBlob = fileEntries[0].file
        uploadName = fileEntries[0].file.name
      } else {
        const controller = new AbortController()
        uploadAbortRef.current = controller
        const firstPath = String(fileEntries[0].path || fileEntries[0].file.webkitRelativePath || '')
          .replace(/\\/g, '/')
          .replace(/^\/+/, '')
        const hasCommonDir = firstPath.includes('/') && fileEntries.every(e => {
          const p = String(e.path || e.file.webkitRelativePath || '').replace(/\\/g, '/').replace(/^\/+/, '')
          return p.startsWith(firstPath.split('/')[0] + '/')
        })
        const rootFolder = hasCommonDir ? firstPath.split('/')[0] : 'custom-skill'
        uploadName = `${rootFolder}.zip`
        const built = await buildClientZipBlob(fileEntries, controller.signal)
        uploadBlob = built.blob
        filteredSensitive = built.filteredSensitive
      }

      if (sessionSeq !== modalSessionRef.current) return
      await uploadBlobAsStage(uploadBlob, uploadName, sessionSeq, filteredSensitive)
    } catch (err) {
      if (err?.name !== 'AbortError' && sessionSeq === modalSessionRef.current) {
        setFormError(err.message || '读取所选文件失败')
      }
    } finally {
      if (sessionSeq === modalSessionRef.current) setUploadingPkg(false)
      uploadAbortRef.current = null
      if (fileInputRef.current) fileInputRef.current.value = ''
      if (folderInputRef.current) folderInputRef.current.value = ''
    }
  }

  async function stageFromLocalCodexDir(slug, initialWarning = '') {
    const sessionSeq = modalSessionRef.current
    if (staged?.packageToken) {
      discardServerStage(staged.packageToken)
      setStaged(null)
    }
    setUploadingPkg(true)
    setFormError(initialWarning)
    try {
      const { blob, contentHash } = await packLocalSkillAsBlob(slug)
      if (sessionSeq !== modalSessionRef.current) return
      await uploadBlobAsStage(blob, `${slug}.zip`, sessionSeq, 0, {
        fromLocalSlug: slug,
        localContentHash: contentHash || '',
      })
    } catch (err) {
      if (sessionSeq === modalSessionRef.current) setFormError(err.message || '读取本机 Skill 目录失败')
    } finally {
      if (sessionSeq === modalSessionRef.current) setUploadingPkg(false)
    }
  }

  function switchSource(mode) {
    setSourceMode(mode)
    setFormError('')
    setConflictSkill(null)
    setNeedsGithubToken(false)
    setMissingGithubRepo(false)
  }

  const detailsOnly = sourceMode === 'details'
  const selectedPackage = sourceMode === 'upload' ? staged : null
  const fileAction = skillFileAction({ mode: sourceMode, skill: modal?.skill, staged, githubUrl: githubInput, createRepo: autoCreateRepo })

  async function submitSkillForm({ forceOverwriteId = '', createGithubRepo = false, overrideGithubUrl = '' } = {}) {
    if (!modal || submitting || uploadingPkg) return
    const sessionSeq = modalSessionRef.current
    submitCancelRef.current = false

    const isUpdate = modal.kind === 'update' || Boolean(forceOverwriteId)
    const targetSkill = forceOverwriteId
      ? items.find(s => s.id === forceOverwriteId) || conflictSkill
      : modal.skill
    const useGithub = sourceMode === 'github'
    const currentGithubText = (typeof overrideGithubUrl === 'string' && overrideGithubUrl.trim())
      ? overrideGithubUrl.trim()
      : githubInput.trim()

    if (useGithub && !currentGithubText) {
      setFormError('请填写 GitHub 仓库地址')
      return
    }
    if (!useGithub && !isUpdate && !selectedPackage?.packageToken) {
      setFormError('请先选择 Skill 文件夹、压缩包或 SKILL.md')
      return
    }

    // 新建时遇到重名改为覆盖，保留原仓库关联，解除关联只在编辑已有技能时执行。
    const nextGithub = (forceOverwriteId && (!githubTouched || !currentGithubText) && targetSkill?.githubUrl)
      ? targetSkill.githubUrl.trim()
      : currentGithubText
    const action = skillFileAction({
      mode: sourceMode, skill: targetSkill, staged, githubUrl: nextGithub, createRepo: createGithubRepo || autoCreateRepo,
    })
    if (action.needsFile) {
      setFormError(action.hint)
      return
    }
    const willPushGithub = Boolean(action.input.pushToGithub || (action.input.packageToken && action.input.githubUrl))
    if (detailsOnly) {
      if (!nameInput.trim()) {
        setFormError('请填写技能名称')
        return
      }
      if (
        nameInput.trim() === (targetSkill?.name || '').trim() &&
        categoryInput === (targetSkill?.category || 'general') &&
        descInput.trim() === (targetSkill?.description || '').trim() &&
        !refreshAiDesc
      ) {
        setFormError('尚未修改资料')
        return
      }
    }

    const startedAt = Date.now()
    setSubmitting(true)
    setMissingGithubRepo(false)
    setNeedsGithubToken(false)
    setFormError('')
    try {
      const keepDescription = Boolean(
        isUpdate &&
        !refreshAiDesc && (
          descInput.trim() === (targetSkill?.description || '').trim() ||
          (forceOverwriteId && !descInput.trim())
        )
      )
      const trimmedDesc = keepDescription || (isUpdate && refreshAiDesc) ? '' : descInput.trim()
      const effectiveSubmitName = forceOverwriteId && !nameInput.trim()
        ? (targetSkill?.name || '')
        : nameInput.trim()
      let clientAiDescription = ''

      const markdownForAi = selectedPackage?.skillMarkdown || (isUpdate ? targetSkill?.skillMarkdown : '')
      const filesForAi = selectedPackage?.files || (isUpdate ? targetSkill?.files : [])
      const countForAi = selectedPackage?.fileCount || (isUpdate ? targetSkill?.fileCount : 0)

      if (!keepDescription && !trimmedDesc && !useGithub && markdownForAi && hasNativeCliBridge()) {
        setSubmitStatus('正在提取用途…')
        clientAiDescription = await generatePurposeViaLocalCli({
          name: nameInput.trim() || selectedPackage?.detectedName || targetSkill?.name || 'Skill',
          fileCount: countForAi,
          files: filesForAi,
          skillMarkdown: markdownForAi,
        })
        if (submitCancelRef.current || sessionSeq !== modalSessionRef.current) return
      }

      setSubmitStatus(
        useGithub
          ? '正在从 GitHub 同步…'
          : willPushGithub
            ? '正在推送至 GitHub…'
            : !keepDescription && !trimmedDesc
              ? '正在整理用途…'
              : '正在保存 Skill…'
      )

      const payload = {
        ...(isUpdate && targetSkill?.id ? { id: targetSkill.id } : {}),
        ...(isUpdate && !forceOverwriteId && targetSkill?.updatedAt ? { expectedUpdatedAt: targetSkill.updatedAt } : {}),
        ...(forceOverwriteId ? { overwriteExisting: true } : {}),
        ...action.input,
        name: effectiveSubmitName,
        category: categoryInput,
        description: trimmedDesc,
        keepDescription,
        clientAiDescription,
        refreshDescription: Boolean(isUpdate && refreshAiDesc),
      }

      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'skills.save', input: payload }),
      })
      const json = await res.json().catch(() => ({}))
      if (submitCancelRef.current || sessionSeq !== modalSessionRef.current) return
      if (res.status === 401) await refreshAuth?.()
      if (res.status === 409 && json.code === 'SKILL_EXISTS' && json.existingSkill) {
        setConflictSkill(json.existingSkill)
        setFormError(json.error)
        return
      }
      if (res.status === 404 && json.code === 'GITHUB_REPO_NOT_FOUND') {
        setMissingGithubRepo(true)
        setFormError(json.error)
        return
      }
      if (json.code === 'GITHUB_TOKEN_MISSING' || json.code === 'GITHUB_AUTH_FAILED') {
        setNeedsGithubToken(true)
        setFormError(json.error)
        return
      }
      if (res.status === 409) {
        await loadSkills()
        throw new Error(json.error || '该 Skill 已被其他成员更新，已刷新列表，请重新打开确认')
      }
      if (!res.ok) throw new Error(json.error || '保存 Skill 失败')

      let finalItems = Array.isArray(json.items) ? json.items : null
      let finalRevision = json.revision

      // G2: For GitHub imports/updates when local CLI is available, refine purpose locally after markdown is fetched
      if (
        useGithub &&
        !keepDescription &&
        !trimmedDesc &&
        json.saved?.id &&
        json.saved?.skillMarkdown &&
        hasNativeCliBridge()
      ) {
        setSubmitStatus('正在用本机 CLI 提炼用途…')
        const localDesc = await generatePurposeViaLocalCli({
          name: json.saved.name,
          fileCount: json.saved.fileCount,
          files: json.saved.files || [],
          skillMarkdown: json.saved.skillMarkdown,
        })
        if (localDesc && !submitCancelRef.current && sessionSeq === modalSessionRef.current) {
          const patchRes = await fetch('/api/workbench', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              action: 'skills.save',
              input: {
                id: json.saved.id,
                name: json.saved.name,
                category: json.saved.category,
                description: '',
                clientAiDescription: localDesc,
              },
            }),
          })
          const patchJson = await patchRes.json().catch(() => ({}))
          if (patchRes.ok && Array.isArray(patchJson.items)) {
            finalItems = patchJson.items
            finalRevision = patchJson.revision
          }
        }
      }

      const elapsed = Date.now() - startedAt
      if (elapsed < 380) {
        await new Promise(resolve => setTimeout(resolve, 380 - elapsed))
      }

      readVersion.current++
      setLoading(false)
      if (finalItems) setItems(finalItems)
      else await loadSkills()
      if (finalRevision) setMeta(m => ({ ...(m || { canManage: true }), revision: finalRevision }))

      const savedSlug = json.saved?.slug || targetSkill?.slug || ''
      const savedHash = json.saved?.contentHash || ''
      if (!detailsOnly && savedSlug && savedHash) {
        if (selectedPackage?.fromLocalSlug === savedSlug && (!selectedPackage.localContentHash || selectedPackage.localContentHash === savedHash)) {
          await markLocalSkillSynced(savedSlug, savedHash)
        } else if (localSnap.supported) {
          await markLocalSkillSynced(savedSlug, savedHash, { onlyIfContentMatches: true })
        }
      }

      if (staged?.packageToken && !selectedPackage) discardServerStage(staged.packageToken)
      setStaged(null)
      setConflictSkill(null)
      setMissingGithubRepo(false)
      setNeedsGithubToken(false)
      setModal(null)
      setError('')
      if (!isUpdate) {
        setFilter('all')
        setQuery('')
      }
      showToast(
        formatSaveToast({
          unchanged: json.unchanged,
          isUpdate,
          savedName: json.saved?.name || '',
          githubSync: json.githubSync,
        }),
        false,
        json.githubSync?.alreadyUpToDate ? 5500 : 4200,
      )
      if (!detailsOnly) void refreshLocalSkills()
    } catch (err) {
      if (!submitCancelRef.current && sessionSeq === modalSessionRef.current) {
        setFormError(err.message)
      }
    } finally {
      if (sessionSeq === modalSessionRef.current) {
        setSubmitting(false)
        setSubmitStatus('')
      }
    }
  }

  function handleSubmit(event) {
    event.preventDefault()
    void submitSkillForm()
  }

  async function waitMinVisualFeedback(startedAt, minMs = 420) {
    const remaining = minMs - (Date.now() - startedAt)
    if (remaining > 0) {
      await new Promise(resolve => setTimeout(resolve, remaining))
    }
  }

  async function handlePushLocalToCloud(skill) {
    if (!skill?.slug || !skill?.id || uploadingSlugs[skill.slug] || syncingSlugs[skill.slug]) return
    const startedAt = Date.now()
    setUploadingSlugs(prev => ({ ...prev, [skill.slug]: true }))
    let stagedToken = ''
    try {
      const { blob, contentHash } = await packLocalSkillAsBlob(skill.slug)
      if (blob.size > MAX_PACKAGE_BYTES) {
        throw new Error('本机 Skill 包体积不能超过 80 MB')
      }
      const stageRes = await fetch(`/api/workbench?skillPackage=1&name=${encodeURIComponent(`${skill.slug}.zip`)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: blob,
      })
      const stageJson = await stageRes.json().catch(() => ({}))
      if (stageRes.status === 401) await refreshAuth?.()
      if (!stageRes.ok) throw new Error(stageJson.error || '上传本机 Skill 包失败')
      stagedToken = stageJson.packageToken || ''

      const keepDesc = skill.descriptionSource !== 'doc'
      const saveRes = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'skills.save',
          input: {
            id: skill.id,
            ...(skill.updatedAt ? { expectedUpdatedAt: skill.updatedAt } : {}),
            name: skill.name,
            category: skill.category || 'general',
            description: skill.descriptionSource === 'manual' ? (skill.description || '') : '',
            keepDescription: keepDesc,
            packageToken: stagedToken,
            ...(skill.githubUrl ? { githubUrl: skill.githubUrl } : {}),
          },
        }),
      })
      const saveJson = await saveRes.json().catch(() => ({}))
      if (saveRes.status === 401) await refreshAuth?.()
      if (saveJson.code === 'GITHUB_TOKEN_MISSING' || saveJson.code === 'GITHUB_AUTH_FAILED') {
        if (stagedToken) {
          discardServerStage(stagedToken)
          stagedToken = ''
        }
        openGithubTokenModal(saveJson.error || '请先配置团队 GitHub 访问令牌', () => handlePushLocalToCloud(skill))
        return
      }
      if (saveRes.status === 404 && saveJson.code === 'GITHUB_REPO_NOT_FOUND') {
        const preservedStage = {
          ...stageJson,
          fromLocalSlug: skill.slug,
          localContentHash: contentHash || '',
          label: `${skill.slug}.zip`,
        }
        stagedToken = ''
        openUpdateModal(skill, 'upload', { keepExistingStage: true })
        setStaged(preservedStage)
        setMissingGithubRepo(true)
        setFormError(saveJson.error || 'GitHub 上找不到该仓库，可点击创建该仓库并推送')
        return
      }
      if (saveRes.status === 409) {
        await loadSkills()
        throw new Error(saveJson.error || '该 Skill 已被其他成员更新，已刷新列表，请确认后再试')
      }
      if (!saveRes.ok) throw new Error(saveJson.error || '更新上云失败')
      stagedToken = ''

      const savedHash = saveJson.saved?.contentHash || contentHash || ''
      await waitMinVisualFeedback(startedAt, 450)

      readVersion.current++
      setLoading(false)
      if (Array.isArray(saveJson.items)) setItems(saveJson.items)
      else await loadSkills()
      if (saveJson.revision) setMeta(m => ({ ...(m || { canManage: true }), revision: saveJson.revision }))
      await markLocalSkillSynced(skill.slug, savedHash)
      if (saveJson.saved) {
        setDetailSkill(curr => (curr?.id === skill.id ? saveJson.saved : curr))
      }
      showToast(
        formatSaveToast({
          unchanged: saveJson.unchanged,
          isUpdate: true,
          savedName: saveJson.saved?.name || skill.name,
          githubSync: saveJson.githubSync,
        }),
        false,
        saveJson.githubSync?.alreadyUpToDate ? 5500 : 4200,
      )
      void refreshLocalSkills()
    } catch (err) {
      if (stagedToken) discardServerStage(stagedToken)
      showToast(err.message || '更新上云失败', true)
    } finally {
      setUploadingSlugs(prev => ({ ...prev, [skill.slug]: false }))
    }
  }

  async function handlePushStoredToGithub(skill) {
    if (!skill?.id || !skill?.slug || uploadingSlugs[skill.slug] || syncingSlugs[skill.slug]) return
    const startedAt = Date.now()
    setUploadingSlugs(prev => ({ ...prev, [skill.slug]: true }))
    try {
      const saveRes = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'skills.save',
          input: {
            id: skill.id,
            ...(skill.updatedAt ? { expectedUpdatedAt: skill.updatedAt } : {}),
            pushToGithub: true,
          },
        }),
      })
      const saveJson = await saveRes.json().catch(() => ({}))
      if (saveRes.status === 401) await refreshAuth?.()
      if (saveJson.code === 'GITHUB_TOKEN_MISSING' || saveJson.code === 'GITHUB_AUTH_FAILED') {
        openGithubTokenModal(saveJson.error || '请先配置团队 GitHub 访问令牌', () => handlePushStoredToGithub(skill))
        return
      }
      if (saveRes.status === 404 && saveJson.code === 'GITHUB_REPO_NOT_FOUND') {
        openUpdateModal(skill, 'upload')
        setMissingGithubRepo(true)
        setFormError(saveJson.error || 'GitHub 上找不到该仓库，可点击创建该仓库并推送')
        return
      }
      if (saveRes.status === 409) {
        await loadSkills()
        throw new Error(saveJson.error || '该 Skill 已被其他成员更新，已刷新列表，请确认后再试')
      }
      if (!saveRes.ok) throw new Error(saveJson.error || '推送到 GitHub 失败')
      await waitMinVisualFeedback(startedAt, 420)

      readVersion.current++
      setLoading(false)
      if (Array.isArray(saveJson.items)) setItems(saveJson.items)
      else await loadSkills()
      if (saveJson.revision) setMeta(m => ({ ...(m || { canManage: true }), revision: saveJson.revision }))
      if (saveJson.saved) {
        setDetailSkill(curr => (curr?.id === skill.id ? saveJson.saved : curr))
      }
      showToast(
        formatSaveToast({
          unchanged: saveJson.unchanged,
          isUpdate: true,
          savedName: saveJson.saved?.name || skill.name,
          githubSync: saveJson.githubSync,
        }),
        false,
        saveJson.githubSync?.alreadyUpToDate ? 5500 : 4200,
      )
    } catch (err) {
      showToast(err.message || '推送到 GitHub 失败', true)
    } finally {
      setUploadingSlugs(prev => ({ ...prev, [skill.slug]: false }))
    }
  }

  async function handleSyncOne(skill) {
    if (!skill?.slug || syncingSlugs[skill.slug] || uploadingSlugs[skill.slug]) return
    const startedAt = Date.now()
    setSyncingSlugs(prev => ({ ...prev, [skill.slug]: true }))
    try {
      await syncSkillToLocal(skill)
      await waitMinVisualFeedback(startedAt, 380)
      showToast(`已将「${skill.name}」同步到本机`)
    } catch (err) {
      showToast(err.message || '同步到本机失败', true)
    } finally {
      setSyncingSlugs(prev => ({ ...prev, [skill.slug]: false }))
    }
  }

  async function handleSyncAll() {
    if (syncingAll || !pendingSyncSkills.length) return
    setSyncingAll(true)
    let okCount = 0
    let lastErr = ''
    for (const skill of pendingSyncSkills) {
      if (uploadingSlugs[skill.slug]) continue
      setSyncingSlugs(prev => ({ ...prev, [skill.slug]: true }))
      try {
        await syncSkillToLocal(skill)
        okCount++
      } catch (err) {
        lastErr = err.message || `同步「${skill.name}」失败`
      } finally {
        setSyncingSlugs(prev => ({ ...prev, [skill.slug]: false }))
      }
    }
    setSyncingAll(false)
    if (okCount > 0 && !lastErr) {
      showToast(`已同步 ${okCount} 个 Skill 到本机`)
    } else if (okCount > 0 && lastErr) {
      showToast(`已同步 ${okCount} 个，部分失败：${lastErr}`, true)
    } else if (lastErr) {
      showToast(lastErr, true)
    }
  }

  async function handleCheckGithub() {
    if (checkingGithub) return
    setCheckingGithub(true)
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'skills.checkGithub', input: {} }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) await refreshAuth?.()
      if (!res.ok) throw new Error(json.error || '检查 GitHub 更新失败')
      if (Array.isArray(json.items)) setItems(json.items)
      if (json.revision) setMeta(m => ({ ...(m || { canManage: true }), revision: json.revision }))
      const total = Number(json.total ?? 0)
      const checked = Number(json.checked ?? 0)
      const failedCount = Number(json.failedCount ?? 0)
      const staleCount = Number(json.staleCount ?? 0)
      const pushedCount = Number(json.pushedCount ?? 0)
      const pushedNames = Array.isArray(json.pushedNames) ? json.pushedNames : []
      const failedNames = Array.isArray(json.failedNames) ? json.failedNames : []
      const changeParts = []
      if (pushedCount > 0) changeParts.push(`已补推至 GitHub：${pushedNames.join('、')}`)
      if (json.updatedCount > 0) changeParts.push(`已从 GitHub 同步更新：${json.updatedNames.join('、')}`)
      if (total === 0) {
        showToast('当前没有关联 GitHub 仓库的 Skill')
      } else if (changeParts.length > 0 && failedCount > 0) {
        showToast(`${changeParts.join('；')}，但有 ${failedCount} 个仓库失败（${failedNames.slice(0, 3).join('、')}）`, true)
      } else if (changeParts.length > 0 && staleCount > 0) {
        showToast(`${changeParts.join('；')}，另有 ${staleCount} 个仓库在同步期间变更，请重新核对`, true)
      } else if (changeParts.length > 0) {
        showToast(changeParts.join('；'))
      } else if (failedCount > 0 && checked === 0) {
        const detail = json.errors?.[0] ? `（${json.errors[0]}）` : '，请检查网络或代理后重试'
        showToast(`GitHub 同步检查失败：${failedCount} 个仓库均未成功核对${detail}`, true)
      } else if (failedCount > 0) {
        showToast(`已核对 ${checked} 个仓库无更新，另有 ${failedCount} 个仓库检查失败（${failedNames.slice(0, 3).join('、')}）`, true)
      } else if (staleCount > 0) {
        showToast(`同步期间有 ${staleCount} 个关联仓库发生变更，请重新点击检查`, true)
      } else if (json.skipped || checked < total) {
        showToast(`本次仅完成 ${checked}/${total} 个仓库核对，请稍后重新检查`, true)
      } else {
        showToast('云端所有关联仓库已是最新版本')
      }
      void refreshLocalSkills()
    } catch (err) {
      showToast(err.message, true)
    } finally {
      setCheckingGithub(false)
    }
  }

  async function handleRestoreBuiltins() {
    if (restoringBuiltins) return
    setRestoringBuiltins(true)
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'skills.restoreBuiltins', input: {} }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || '恢复内置 Skill 失败')
      if (Array.isArray(json.items)) setItems(json.items)
      setMeta(m => ({ ...(m || { canManage: true }), revision: json.revision || 0, deletedBuiltinCount: 0 }))
      showToast(`已恢复 ${json.restored || 0} 个内置 Skill`)
    } catch (err) {
      showToast(err.message, true)
    } finally {
      setRestoringBuiltins(false)
    }
  }

  async function confirmDelete() {
    if (!deleteTarget || deleting) return
    setDeleting(true)
    setDeleteError('')
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'skills.delete', input: { id: deleteTarget.id, name: deleteTarget.name } }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) await refreshAuth?.()
      if (!res.ok) throw new Error(json.error || '删除 Skill 失败')

      readVersion.current++
      setLoading(false)
      if (Array.isArray(json.items)) setItems(json.items)
      else setItems(current => current.filter(item => item.id !== deleteTarget.id))
      if (json.deletedBuiltinCount !== undefined) {
        setMeta(m => ({ ...(m || { canManage: true }), revision: json.revision || 0, deletedBuiltinCount: json.deletedBuiltinCount }))
      }
      if (detailSkill?.id === deleteTarget.id) setDetailSkill(null)
      showToast(`已删除「${deleteTarget.name}」`)
      setDeleteTarget(null)
    } catch (err) {
      setDeleteError(err.message)
    } finally {
      setDeleting(false)
    }
  }

  async function handleCopyMarkdown(skill) {
    try {
      const full = await ensureFullSkillDetail(skill)
      if (!full.skillMarkdown) throw new Error('该 Skill 暂无可复制的指令正文')
      await copyPlainText(full.skillMarkdown)
      showToast('已复制完整 Skill 指令')
    } catch (err) {
      showToast(err.message || '复制失败，可下载压缩包查看', true)
    }
  }

  async function handleDownload(skill) {
    try {
      const res = await downloadSkillPackage(skill)
      if (res.saved) showToast(`已准备下载「${skill.slug}.zip」`)
    } catch (err) {
      showToast(err.message || '下载压缩包失败', true)
    }
  }

  const trimmedLowerQuery = query.trim().toLowerCase()

  const categoryPicker = (
    <div className="skill-field" style={detailsOnly ? undefined : { marginTop: 14 }}>
      <span className="skill-field-label">
        <span>所属阶段分类</span>
      </span>
      <div className="skill-category-picker" role="group" aria-label="选择阶段分类">
        {SKILL_CATEGORY_OPTIONS.map(([val, label]) => (
          <button
            key={val}
            type="button"
            disabled={submitting || uploadingPkg}
            aria-pressed={categoryInput === val}
            className={'skill-cat-option' + (categoryInput === val ? ' is-selected' : '')}
            onClick={() => setCategoryInput(val)}
          >
            {label}
          </button>
        ))}
      </div>
    </div>
  )

  const skillFields = (
    <div className="skill-form-fields">
      <div className="skill-field">
        <label className="skill-field-label" htmlFor="skill-name-input">
          <span>技能名称</span>
          <span className="skill-field-hint">
            {modal?.kind === 'update' && !selectedPackage ? '最长 100 字' : '留空自动从 SKILL.md 识别'}
          </span>
        </label>
        <input
          id="skill-name-input"
          type="text"
          maxLength={100}
          disabled={submitting || uploadingPkg}
          placeholder={(sourceMode === 'upload' && staged?.detectedName) || '例如，成片剪辑'}
          value={nameInput}
          onChange={event => setNameInput(event.target.value)}
        />
      </div>

      {detailsOnly && categoryPicker}

      <div className="skill-field">
        <label className="skill-field-label" htmlFor="skill-desc-input">
          <span>用途说明</span>
          <span className="skill-field-hint">留空自动从文档提取（最长 1200 字）</span>
        </label>
        <textarea
          id="skill-desc-input"
          rows={detailsOnly ? 5 : 3}
          maxLength={1200}
          placeholder="用一句话说明能完成什么任务"
          value={descInput}
          disabled={submitting || uploadingPkg || (modal?.kind === 'update' && refreshAiDesc)}
          onChange={event => setDescInput(event.target.value)}
        />
        {modal?.kind === 'update' && (
          <label className="skill-checkbox-row">
            <input
              type="checkbox"
              disabled={submitting || uploadingPkg}
              checked={refreshAiDesc}
              onChange={event => setRefreshAiDesc(event.target.checked)}
            />
            <span>重新自动提取用途说明</span>
          </label>
        )}
      </div>
    </div>
  )

  return (
    <div className="skills-workspace" ref={workspaceRef}>
      <div className="skills-toolbar">
        <div className="skills-filters" role="group" aria-label="Skill 阶段分类">
          {SKILL_CATEGORY_TABS.map(([value, label]) => {
            const count = categoryCounts[value] || 0
            return (
              <button key={value} type="button" aria-pressed={filter === value} onClick={() => setFilter(value)}>
                {label}
                {!loading && (value === 'all' || count > 0) && <span>{count}</span>}
              </button>
            )
          })}
        </div>

        <div className="skills-toolbar-actions">
          <div className="skills-search">
            <Search size={16} aria-hidden="true"/>
            <input
              aria-label="搜索 Skill"
              placeholder="搜索名称或用途"
              value={query}
              onChange={event => setQuery(event.target.value)}
            />
            {query && (
              <button type="button" className="icon-button small" aria-label="清空搜索" onClick={() => setQuery('')}>
                <X size={14}/>
              </button>
            )}
          </div>

          {hasPendingSync && !showSyncBanner && (
            <Button
              type="button"
              variant={outdatedSyncCount > 0 ? 'default' : 'outline'}
              className="skills-sync-all-btn"
              disabled={syncingAll}
              onClick={handleSyncAll}
              title={`将云端不一致或未安装的 Skill 同步至本机 ${localSnap.baseDir}`}
            >
              {syncingAll ? <RefreshCw size={14} className="is-spinning"/> : <ArrowDownToLine size={15}/>}
              {syncingAll
                ? '正在同步…'
                : outdatedSyncCount > 0
                  ? `同步更新 (${pendingSyncSkills.length})`
                  : `同步到本地 (${pendingSyncSkills.length})`}
            </Button>
          )}

          {canManage && items.some(s => s.githubUrl) && (
            <Button
              type="button"
              variant="outline"
              className="skills-gh-check-btn"
              disabled={checkingGithub}
              onClick={handleCheckGithub}
              title="检查关联 GitHub 仓库是否有新提交并更新云端库"
            >
              <RefreshCw size={14} className={checkingGithub ? 'is-spinning' : ''}/>
              <span>{checkingGithub ? '检查中…' : '检查 GitHub'}</span>
            </Button>
          )}

          {canManage && deletedBuiltinCount > 0 && (
            <Button
              type="button"
              variant="ghost"
              disabled={restoringBuiltins}
              onClick={handleRestoreBuiltins}
              title="恢复之前删除的团队内置 Skill"
            >
              <RotateCcw size={14}/>恢复内置
            </Button>
          )}

          {canManage && (
            <Button type="button" className="skills-upload" onClick={openCreateModal}>
              <Plus size={16}/>上传 Skill
            </Button>
          )}
        </div>
      </div>

      {showSyncBanner && (
        <div className="skills-sync-banner" role="status">
          <div className="skills-sync-banner-text">
            <Bell size={15}/>
            <span>
              {outdatedSyncCount > 0
                ? `「${pendingSyncSkills.find(s => localStatusMap.get(s.id)?.isUpdate)?.name}」${pendingSyncSkills.length > 1 ? `等 ${pendingSyncSkills.length} 个 Skill` : ''}云端已更新，与本机不一致，是否同步到本地？`
                : `本机还有 ${pendingSyncSkills.length} 个团队 Skill 未安装（${pendingSyncSkills.slice(0, 2).map(s => `「${s.name}」`).join('、')}${pendingSyncSkills.length > 2 ? ' 等' : ''}），是否一键同步？`}
            </span>
          </div>
          <div className="skills-sync-banner-actions">
            <Button type="button" size="xs" variant="ghost" disabled={syncingAll} onClick={() => setDismissedSyncSig(syncBannerSignature)}>
              稍后
            </Button>
            <Button type="button" size="xs" disabled={syncingAll} onClick={handleSyncAll}>
              {syncingAll ? <RefreshCw size={13} className="is-spinning"/> : <ArrowDownToLine size={13}/>}
              {syncingAll ? '同步中…' : '立即同步'}
            </Button>
          </div>
        </div>
      )}

      {error && (
        <div className="skills-error-banner" role="alert">
          <span>{error}</span>
          <Button size="xs" variant="outline" onClick={() => loadSkills()}>重新读取</Button>
        </div>
      )}
      {toastMsg && (
        <div className={'toast' + (toastDanger ? ' alert' : '')} role="status">
          {toastDanger ? <X size={16}/> : <Check size={16}/>} {toastMsg}
        </div>
      )}

      {loading ? (
        <p className="skills-empty" role="status">正在加载…</p>
      ) : filteredItems.length === 0 ? (
        !error && (
          <div className="skills-empty" role="status">
            {items.length === 0 ? (
              canManage ? '点击「上传 Skill」添加团队技能' : '团队管理员尚未发布 Skill'
            ) : (
              <>
                <span>{query.trim() ? '没有找到匹配的 Skill' : `「${skillCategoryLabel(filter)}」分类下还没有 Skill`}</span>
                <button type="button" onClick={() => { setFilter('all'); setQuery('') }}>显示全部</button>
              </>
            )}
          </div>
        )
      ) : (
        <ul className="skills-list" aria-label="团队 Skill">
          {filteredItems.map(skill => {
            const updated = skillUpdateDate(skill)
            const localInfo = localStatusMap.get(skill.id)
            const isSyncing = Boolean(syncingSlugs[skill.slug])
            const isUploadingLocal = Boolean(uploadingSlugs[skill.slug])
            const matchHint = matchReasonForSkill(skill, trimmedLowerQuery)
            const hasLocalFolder = Boolean(localSnap.skills?.[skill.slug])
            const needsGithubPush = Boolean(skill.githubUrl && skill.contentHash && !skill.githubCommit)

            return (
              <li
                className="skill-row"
                key={skill.id}
                onClick={event => {
                  if (event.target.closest('button, a, [role="menuitem"]')) return
                  void openDetailModal(skill)
                }}
              >
                <div className="skill-title-cell">
                  <div className="skill-title-line">
                    <h2>{skill.name}</h2>
                    {filter === 'all' && (
                      <span className={`skill-cat-badge is-${skill.category || 'general'}`}>
                        {skillCategoryLabel(skill.category)}
                      </span>
                    )}
                  </div>
                  {matchHint && <small className="skill-match-hint">{matchHint}</small>}
                </div>

                <p className="skill-summary-text">{skillSummary(skill)}</p>

                <div className="skill-meta-cell">
                  {isUploadingLocal ? (
                    <span className="skill-sync-pill is-busy" role="status">
                      <RefreshCw size={12} className="is-spinning"/>
                      正在同步 GitHub…
                    </span>
                  ) : localSnap.supported && localInfo?.status === 'local_modified' ? (
                    canManage ? (
                      <button
                        type="button"
                        className="skill-sync-pill is-local-push"
                        disabled={isUploadingLocal || isSyncing || syncingAll}
                        onClick={() => handlePushLocalToCloud(skill)}
                        title="本机目录有未上传到云端与 GitHub 的改动，点击打包更新上云并推送"
                      >
                        <ArrowUpFromLine size={12}/>
                        本机有改动 · 更新上云
                      </button>
                    ) : (
                      <span className="skill-sync-state is-modified" title="本机目录有未上传到云端的改动">
                        本机有改动
                      </span>
                    )
                  ) : localSnap.supported && localInfo?.status === 'conflict' ? (
                    <>
                      {canManage && (
                        <button
                          type="button"
                          className="skill-sync-pill is-local-push"
                          disabled={isUploadingLocal || isSyncing || syncingAll}
                          onClick={() => handlePushLocalToCloud(skill)}
                          title="将本机最新目录上传覆盖云端并推送到 GitHub"
                        >
                          <ArrowUpFromLine size={12}/>
                          更新上云
                        </button>
                      )}
                      <button
                        type="button"
                        className="skill-sync-pill is-update"
                        disabled={isSyncing || syncingAll}
                        onClick={() => handleSyncOne(skill)}
                        title={localInfo.label}
                      >
                        {isSyncing ? <RefreshCw size={12} className="is-spinning"/> : <ArrowDownToLine size={12}/>}
                        {isSyncing ? '同步中…' : '拉取云端'}
                      </button>
                    </>
                  ) : needsGithubPush ? (
                    canManage ? (
                      <button
                        type="button"
                        className="skill-sync-pill is-local-push"
                        disabled={isUploadingLocal || isSyncing || syncingAll}
                        onClick={() => handlePushStoredToGithub(skill)}
                        title="工作台已保存此版本，但尚未推送到关联的 GitHub 仓库，点击立即推送"
                      >
                        <GitBranch size={12}/>
                        未推 GitHub · 立即推送
                      </button>
                    ) : (
                      <span className="skill-sync-state is-modified" title="工作台版本尚未推送到 GitHub">
                        未推 GitHub
                      </span>
                    )
                  ) : localSnap.supported && localInfo && localInfo.status !== 'unsupported' ? (
                    localInfo.needsSync ? (
                      <button
                        type="button"
                        className={'skill-sync-pill' + (localInfo.isUpdate ? ' is-update' : ' is-missing')}
                        disabled={isSyncing || syncingAll}
                        onClick={() => handleSyncOne(skill)}
                        title={localInfo.label}
                      >
                        {isSyncing ? <RefreshCw size={12} className="is-spinning"/> : <ArrowDownToLine size={12}/>}
                        {isSyncing ? '同步中…' : localInfo.isUpdate ? '已更新 · 同步' : '同步到本地'}
                      </button>
                    ) : localInfo.status === 'synced' ? (
                      <span
                        className="skill-sync-state is-synced"
                        title={`本机 ${localSnap.baseDir}/${skill.slug} 已与云端${skill.githubCommit ? `及 GitHub (${skill.githubCommit}) ` : ''}一致`}
                      >
                        <Check size={12}/>已同步
                      </span>
                    ) : null
                  ) : null}
                  {updated && <time dateTime={updated}>更新于 {updated}</time>}
                </div>

                <DropdownMenu.Root modal={false}>
                  <DropdownMenu.Trigger asChild>
                    <Button className="skill-more" variant="ghost" size="icon" aria-label={`更多操作「${skill.name}」`} title="更多操作">
                      <MoreHorizontal size={18}/>
                    </Button>
                  </DropdownMenu.Trigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.Content align="end" sideOffset={4} collisionPadding={10} className="skill-menu">
                      <DropdownMenu.Item onSelect={() => openDetailModal(skill)}>
                        <Eye size={15}/>查看详情
                      </DropdownMenu.Item>
                      {localSnap.supported && (
                        <DropdownMenu.Item
                          disabled={isSyncing || isUploadingLocal || syncingAll}
                          onSelect={() => handleSyncOne(skill)}
                        >
                          <ArrowDownToLine size={15}/>
                          {localInfo?.status === 'synced' ? '重新同步到本地' : '同步到本地'}
                        </DropdownMenu.Item>
                      )}
                      {(skill.skillMarkdown || skill.hasMarkdown !== false) && (
                        <DropdownMenu.Item onSelect={() => handleCopyMarkdown(skill)}>
                          <Copy size={15}/>复制指令
                        </DropdownMenu.Item>
                      )}
                      <DropdownMenu.Item onSelect={() => handleDownload(skill)}>
                        <Download size={15}/>下载压缩包
                      </DropdownMenu.Item>
                      {canManage && (
                        <>
                          <DropdownMenu.Separator className="skill-menu-separator"/>
                          <DropdownMenu.Item
                            disabled={isUploadingLocal || isSyncing || syncingAll}
                            onSelect={() => openUpdateModal(skill)}
                          >
                            <RefreshCw size={15}/>编辑与更新
                          </DropdownMenu.Item>
                          {localSnap.supported && hasLocalFolder && (
                            <DropdownMenu.Item
                              disabled={isUploadingLocal || isSyncing || syncingAll}
                              onSelect={() => {
                                if (localInfo?.status === 'conflict' || localInfo?.status === 'outdated') {
                                  const warn = localInfo.status === 'outdated'
                                    ? '注意：云端已有更新版本，提交后将用当前本机旧目录覆盖云端'
                                    : '注意：云端与本机均有改动，提交后将用本机目录覆盖云端'
                                  openUpdateModal(skill, 'upload')
                                  setTimeout(() => void stageFromLocalCodexDir(skill.slug, warn), 0)
                                } else {
                                  void handlePushLocalToCloud(skill)
                                }
                              }}
                            >
                              <ArrowUpFromLine size={15}/>
                              {isUploadingLocal ? '正在更新上云…' : '从本机目录更新上云'}
                            </DropdownMenu.Item>
                          )}
                          {skill.githubUrl && skill.contentHash && !skill.githubCommit && (
                            <DropdownMenu.Item
                              disabled={isUploadingLocal || isSyncing || syncingAll}
                              onSelect={() => void handlePushStoredToGithub(skill)}
                            >
                              <GitBranch size={15}/>
                              {isUploadingLocal ? '正在推送到 GitHub…' : '同步推送到 GitHub'}
                            </DropdownMenu.Item>
                          )}
                          <DropdownMenu.Item
                            className="skill-delete-btn"
                            disabled={isUploadingLocal || isSyncing || syncingAll}
                            onSelect={() => { setDeleteError(''); setDeleteTarget(skill) }}
                          >
                            <Trash2 size={15}/>删除
                          </DropdownMenu.Item>
                        </>
                      )}
                    </DropdownMenu.Content>
                  </DropdownMenu.Portal>
                </DropdownMenu.Root>
              </li>
            )
          })}
        </ul>
      )}

      {/* Detail Preview Dialog */}
      <Dialog.Root open={Boolean(detailSkill)} onOpenChange={open => { if (!open) setDetailSkill(null) }}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay skill-overlay"/>
          <Dialog.Content className="dialog-content skill-dialog-content skill-detail-dialog">
            {detailSkill && (() => {
              const dLocal = localStatusMap.get(detailSkill.id)
              const dUpdated = skillUpdateDate(detailSkill)
              const dSyncing = Boolean(syncingSlugs[detailSkill.slug])
              const dUploading = Boolean(uploadingSlugs[detailSkill.slug])
              const maintainer = detailSkill.updatedBy?.name || detailSkill.uploadedBy?.name || '团队内置'
              return (
                <>
                  <div className="dialog-head">
                    <div className="skill-detail-title-row">
                      <Dialog.Title>{detailSkill.name}</Dialog.Title>
                      <span className={`skill-cat-badge is-${detailSkill.category || 'general'}`}>
                        {skillCategoryLabel(detailSkill.category)}
                      </span>
                    </div>
                    <Dialog.Description className="skill-detail-desc">
                      {detailSkill.description || skillSummary(detailSkill)}
                    </Dialog.Description>
                  </div>
                  <Dialog.Close className="icon-button dialog-close" aria-label="关闭详情">
                    <X size={18}/>
                  </Dialog.Close>

                  <div className="skill-detail-meta-grid">
                    <div>
                      <span>目录标识</span>
                      <code>{detailSkill.slug}</code>
                    </div>
                    <div>
                      <span>最近更新</span>
                      <strong>{dUpdated || '—'}（{maintainer}）</strong>
                    </div>
                    <div>
                      <span>包含文件</span>
                      <strong>
                        {detailSkill.fileCount || detailSkill.files?.length || 1} 个
                        {detailSkill.packageSize ? ` · ${formatBytes(detailSkill.packageSize)}` : ''}
                      </strong>
                    </div>
                    {localSnap.supported && dLocal && (
                      <div>
                        <span>本机状态</span>
                        <strong>{dLocal.label || '已检查'}</strong>
                      </div>
                    )}
                    {detailSkill.githubUrl && (
                      <div className="is-full">
                        <span>GitHub 仓库</span>
                        <a href={detailSkill.githubUrl} target="_blank" rel="noreferrer" className="skill-repo-link">
                          {detailSkill.githubUrl}
                          {detailSkill.githubCommit ? ` (${detailSkill.githubCommit})` : ''}
                          <ExternalLink size={12}/>
                        </a>
                      </div>
                    )}
                  </div>

                  {Array.isArray(detailSkill.files) && detailSkill.files.length > 0 && (
                    <details className="skill-detail-files">
                      <summary>查看文件清单（共 {detailSkill.fileCount || detailSkill.files.length} 个）</summary>
                      <ul>
                        {detailSkill.files.map(f => <li key={f}><code>{f}</code></li>)}
                      </ul>
                    </details>
                  )}

                  <div className="skill-markdown-box">
                    <div className="skill-markdown-head">
                      <span>SKILL.md 指令内容</span>
                      <Button type="button" variant="ghost" size="xs" onClick={() => handleCopyMarkdown(detailSkill)}>
                        <Copy size={13}/>复制全文
                      </Button>
                    </div>
                    <pre className="skill-markdown-pre">
                      {detailLoading && !detailSkill.skillMarkdown
                        ? '正在读取完整指令…'
                        : (detailSkill.skillMarkdown || '暂无指令正文')}
                    </pre>
                  </div>

                  <div className="skill-dialog-foot">
                    {canManage && (
                      <Button
                        type="button"
                        variant="ghost"
                        disabled={dUploading || dSyncing || syncingAll}
                        onClick={() => {
                          const target = detailSkill
                          setDetailSkill(null)
                          openUpdateModal(target)
                        }}
                      >
                        <RefreshCw size={14}/>编辑与更新
                      </Button>
                    )}
                    <Button type="button" variant="outline" onClick={() => handleDownload(detailSkill)}>
                      <Download size={14}/>下载压缩包
                    </Button>
                    {canManage && detailSkill.githubUrl && detailSkill.contentHash && !detailSkill.githubCommit && dLocal?.status !== 'local_modified' && (
                      <Button
                        type="button"
                        variant="outline"
                        disabled={dUploading || dSyncing || syncingAll}
                        onClick={() => handlePushStoredToGithub(detailSkill)}
                      >
                        {dUploading ? <RefreshCw size={14} className="is-spinning"/> : <GitBranch size={14}/>}
                        {dUploading ? '正在推送到 GitHub…' : '推送到 GitHub'}
                      </Button>
                    )}
                    {canManage && localSnap.supported && dLocal?.status === 'local_modified' && (
                      <Button
                        type="button"
                        variant="outline"
                        disabled={dUploading || dSyncing || syncingAll}
                        onClick={() => handlePushLocalToCloud(detailSkill)}
                      >
                        {dUploading ? <RefreshCw size={14} className="is-spinning"/> : <ArrowUpFromLine size={14}/>}
                        {dUploading ? '正在更新上云…' : '更新上云'}
                      </Button>
                    )}
                    {localSnap.supported && (
                      <Button
                        type="button"
                        disabled={dSyncing || dUploading || syncingAll}
                        onClick={() => handleSyncOne(detailSkill)}
                      >
                        {dSyncing ? <RefreshCw size={14} className="is-spinning"/> : <ArrowDownToLine size={14}/>}
                        {dSyncing ? '同步中…' : dLocal?.status === 'synced' ? '重新同步到本地' : '同步到本地'}
                      </Button>
                    )}
                  </div>
                </>
              )
            })()}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Upload & Update Dialog (Admin only) */}
      <Dialog.Root open={Boolean(modal)} onOpenChange={open => { if (!open) closeModal() }}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay skill-overlay"/>
          <Dialog.Content className="dialog-content skill-dialog-content">
            <div className="dialog-head">
              <Dialog.Title>
                {modal?.kind === 'update' ? `编辑「${modal.skill?.name}」` : '上传 Skill'}
              </Dialog.Title>
              <Dialog.Description className="sr-only">
                {modal?.kind === 'update' ? '修改分类与说明，或从本地、GitHub 更新团队标准版本。' : '从本地文件夹、压缩包或 GitHub 发布团队统一技能。'}
              </Dialog.Description>
            </div>
            <Dialog.Close className="icon-button dialog-close" aria-label="关闭窗口" disabled={submitting || uploadingPkg}>
              <X size={18}/>
            </Dialog.Close>

            <form onSubmit={handleSubmit}>
              {modal?.kind === 'update' && (
                <div className="skill-mode-switch" role="group" aria-label="编辑技能">
                  <button type="button" className={'skill-mode-btn' + (detailsOnly ? ' is-active' : '')}
                    aria-pressed={detailsOnly} disabled={submitting || uploadingPkg}
                    onClick={() => switchSource('details')}>编辑资料</button>
                  <button type="button" className={'skill-mode-btn' + (!detailsOnly ? ' is-active' : '')}
                    aria-pressed={!detailsOnly} disabled={submitting || uploadingPkg}
                    onClick={() => { if (detailsOnly) switchSource('upload') }}>更新文件</button>
                </div>
              )}
              {!detailsOnly && <div className="skill-mode-switch" role="group" aria-label="Skill 来源方式">
                <button
                  type="button"
                  aria-pressed={sourceMode === 'upload'}
                  disabled={submitting || uploadingPkg}
                  className={'skill-mode-btn' + (sourceMode === 'upload' ? ' is-active' : '')}
                  onClick={() => switchSource('upload')}
                >
                  <Upload size={14}/>
                  {modal?.kind === 'update' ? '本地上传替换' : '本地上传'}
                </button>
                <button
                  type="button"
                  aria-pressed={sourceMode === 'github'}
                  disabled={submitting || uploadingPkg}
                  className={'skill-mode-btn' + (sourceMode === 'github' ? ' is-active' : '')}
                  onClick={() => switchSource('github')}
                >
                  <GitBranch size={14}/>
                  {modal?.kind === 'update' ? '从 GitHub 同步' : '从 GitHub 导入'}
                </button>
              </div>}

              {detailsOnly ? null : sourceMode === 'upload' ? (
                <div
                  className={'skill-dropzone' + (dragging ? ' is-dragging' : '')}
                  onDragEnter={event => {
                    if (hasFiles(event) && !uploadingPkg && !submitting) {
                      event.preventDefault()
                      setDragging(true)
                    }
                  }}
                  onDragOver={event => {
                    if (hasFiles(event) && !uploadingPkg && !submitting) {
                      event.preventDefault()
                      setDragging(true)
                    }
                  }}
                  onDragLeave={event => {
                    if (!event.currentTarget.contains(event.relatedTarget)) setDragging(false)
                  }}
                  onDrop={async event => {
                    if (!hasFiles(event) || uploadingPkg || submitting) return
                    event.preventDefault()
                    setDragging(false)
                    const sessionSeq = modalSessionRef.current
                    setUploadingPkg(true)
                    setFormError('')
                    try {
                      const dropped = await readDroppedEntries(event.dataTransfer)
                      if (sessionSeq !== modalSessionRef.current) return
                      await stageLocalSelection(dropped.files, sessionSeq)
                    } catch (err) {
                      if (sessionSeq === modalSessionRef.current) {
                        setUploadingPkg(false)
                        setFormError(err.message || '读取拖入的文件夹失败')
                      }
                    }
                  }}
                >
                  <input
                    ref={fileInputRef}
                    type="file"
                    hidden
                    onChange={event => {
                      const files = Array.from(event.target.files || []).map(file => ({ path: file.name, file }))
                      void stageLocalSelection(files)
                    }}
                  />
                  {!mobileMode && (
                    <input
                      ref={folderInputRef}
                      type="file"
                      webkitdirectory=""
                      directory=""
                      multiple
                      hidden
                      onChange={event => {
                        const files = Array.from(event.target.files || []).map(file => ({
                          path: file.webkitRelativePath || file.name,
                          file,
                        }))
                        void stageLocalSelection(files)
                      }}
                    />
                  )}

                  {staged ? (
                    <div className="skill-staged-card">
                      <div className="skill-staged-summary">
                        <div className="skill-staged-info">
                          <strong>{staged.detectedName || staged.label}</strong>
                          <small>
                            共 {staged.fileCount || 1} 个文件
                            {staged.packageSize ? ` · ${formatBytes(staged.packageSize)}` : ''}
                            {staged.filteredCount > 0 ? `（已自动排除 ${staged.filteredCount} 个本地隐私/环境文件）` : ''}
                          </small>
                        </div>
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          disabled={submitting || uploadingPkg}
                          onClick={clearStagedSelection}
                        >
                          移除
                        </Button>
                      </div>
                      {Array.isArray(staged.files) && staged.files.length > 0 && (
                        <div className="skill-staged-files">
                          {staged.files.slice(0, 12).map(f => <code key={f}>{f}</code>)}
                          {staged.fileCount > 12 && <span>等 {staged.fileCount} 个文件</span>}
                        </div>
                      )}
                    </div>
                  ) : (
                    <>
                      <p className="skill-dropzone-title">
                        {uploadingPkg && <RefreshCw size={15} className="is-spinning"/>}
                        <span>{uploadingPkg ? '正在读取并打包 Skill 文件…' : (mobileMode ? '选择压缩包或 SKILL.md 文件' : '拖入 Skill 文件夹或压缩包')}</span>
                      </p>
                      <p className="skill-dropzone-hint">必须包含 SKILL.md，支持文件夹、.zip、.skill、.md（自动剔除 .env 等密钥文件，最大 80 MB）</p>
                    </>
                  )}

                  <div className="skill-pick-buttons">
                    {!mobileMode && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={uploadingPkg || submitting}
                        onClick={() => folderInputRef.current?.click()}
                      >
                        <FolderUp size={14}/>选择文件夹
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={uploadingPkg || submitting}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <Upload size={14}/>选择文件
                    </Button>
                    {modal?.kind === 'update' && localSnap.supported && localSnap.skills?.[modal.skill?.slug] && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={uploadingPkg || submitting}
                        onClick={() => stageFromLocalCodexDir(modal.skill.slug)}
                      >
                        {uploadingPkg ? <RefreshCw size={14} className="is-spinning"/> : <ArrowUpFromLine size={14}/>}
                        {uploadingPkg ? '正在读取…' : '读取本机目录'}
                      </Button>
                    )}
                  </div>
                </div>
              ) : (
                <div className="skill-field">
                  <label className="skill-field-label" htmlFor="skill-github-url">
                    <span>GitHub 仓库地址</span>
                    <span className="skill-field-hint">支持仓库主页、分支子目录或 git@ 地址</span>
                  </label>
                  <input
                    id="skill-github-url"
                    type="text"
                    disabled={submitting || uploadingPkg}
                    placeholder="https://github.com/owner/repo"
                    value={githubInput}
                    onChange={event => setGithubInput(event.target.value)}
                  />
                </div>
              )}

              {!detailsOnly && categoryPicker}

              {sourceMode === 'upload' && (
                <div className="skill-field" style={{ marginTop: 14 }}>
                  <div className="skill-field-label">
                    <label htmlFor="skill-repo-optional">GitHub 仓库</label>
                    <div className="skill-field-actions">
                      {modal?.kind === 'create' && githubInput.trim() && (
                        <button
                          type="button"
                          className="skill-inline-link is-muted"
                          disabled={submitting || uploadingPkg}
                          onClick={() => {
                            setGithubTouched(true)
                            setGithubInput('')
                            if (missingGithubRepo) setMissingGithubRepo(false)
                          }}
                        >
                          仅存工作台
                        </button>
                      )}
                      <button
                        type="button"
                        className="skill-inline-link"
                        disabled={submitting || uploadingPkg}
                        onClick={() => openGithubTokenModal()}
                      >
                        {meta?.githubAuth?.configured
                          ? `令牌已就绪 (${meta.githubAuth.owner})`
                          : '配置写入令牌'}
                      </button>
                    </div>
                  </div>
                  <input
                    id="skill-repo-optional"
                    type="text"
                    disabled={submitting || uploadingPkg}
                    placeholder={
                      modal?.kind === 'update' && modal.skill?.githubUrl
                        ? '留空解除关联，保留则自动推送'
                        : '留空则仅保存在工作台，不同步 GitHub'
                    }
                    value={githubInput}
                    onChange={event => {
                      setGithubTouched(true)
                      setGithubInput(event.target.value)
                      if (missingGithubRepo) setMissingGithubRepo(false)
                    }}
                  />
                  {githubInput.trim() && (modal?.kind === 'create' || githubInput.trim() !== (modal?.skill?.githubUrl || '').trim()) && (
                    <label className="skill-checkbox-row">
                      <input
                        type="checkbox"
                        disabled={submitting || uploadingPkg}
                        checked={autoCreateRepo}
                        onChange={event => setAutoCreateRepo(event.target.checked)}
                      />
                      <span>仓库不存在时自动创建</span>
                    </label>
                  )}
                  {modal?.kind === 'create' && !githubInput.trim() && staged?.detectedSlug && (
                    <div className="skill-quick-fill-row">
                      <button
                        type="button"
                        className="skill-quick-fill"
                        disabled={submitting || uploadingPkg}
                        onClick={() => {
                          setGithubTouched(false)
                          setGithubInput(defaultGithubRepoUrlForUpload(staged.detectedSlug, staged.detectedName))
                        }}
                      >
                        填入 {defaultGithubRepoUrlForUpload(staged.detectedSlug, staged.detectedName).replace(/^https?:\/\//, '')}
                      </button>
                    </div>
                  )}
                </div>
              )}

              {detailsOnly ? skillFields : (
                <details className="skill-optional" key={modal?.kind}>
                  <summary>{modal?.kind === 'update' ? '同时编辑名称与用途' : '自定义名称与用途（选填）'}</summary>
                  {skillFields}
                </details>
              )}
              {modal?.kind === 'update' && <p className="skill-save-hint" role="status">{fileAction.hint}</p>}

              {formError && (
                <div className="skills-error-banner" style={{ marginTop: 12 }} role="alert">
                  <span>{formError}</span>
                  <div className="skills-error-actions">
                    {conflictSkill && (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={submitting}
                        onClick={() => void submitSkillForm({ forceOverwriteId: conflictSkill.id })}
                      >
                        直接更新「{conflictSkill.name}」
                      </Button>
                    )}
                    {missingGithubRepo && (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={submitting}
                        onClick={() => void submitSkillForm({
                          ...(conflictSkill?.id ? { forceOverwriteId: conflictSkill.id } : {}),
                          createGithubRepo: true,
                        })}
                      >
                        创建该仓库并推送
                      </Button>
                    )}
                    {needsGithubToken && (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={submitting}
                        onClick={() => openGithubTokenModal('', (newAutoUrl) => submitSkillForm({
                          ...(conflictSkill?.id ? { forceOverwriteId: conflictSkill.id } : {}),
                          ...(missingGithubRepo ? { createGithubRepo: true } : {}),
                          ...(typeof newAutoUrl === 'string' && newAutoUrl ? { overrideGithubUrl: newAutoUrl } : {}),
                        }))}
                      >
                        配置 GitHub 令牌
                      </Button>
                    )}
                  </div>
                </div>
              )}

              <div className="skill-dialog-foot">
                {(submitting || uploadingPkg) ? (
                  <Button type="button" variant="outline" onClick={cancelOngoingWork}>
                    取消操作
                  </Button>
                ) : (
                  <Button type="button" variant="outline" onClick={() => closeModal()}>
                    取消
                  </Button>
                )}
                <Button type="submit" disabled={submitting || uploadingPkg || (modal?.kind === 'update' && fileAction.needsFile)}>
                  {(submitting || uploadingPkg) && <RefreshCw size={14} className="is-spinning"/>}
                  {uploadingPkg
                    ? '正在读取文件…'
                    : submitting
                      ? (submitStatus || '正在更新上云…')
                      : modal?.kind === 'update'
                        ? fileAction.label
                        : (sourceMode === 'github' ? '导入' : '上传')}
                </Button>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Delete Confirm Dialog */}
      <Dialog.Root
        open={Boolean(deleteTarget)}
        onOpenChange={open => { if (!open && !deleting) { setDeleteTarget(null); setDeleteError('') } }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay skill-overlay"/>
          <Dialog.Content className="dialog-content skill-dialog-content" style={{ width: 'min(430px, calc(100vw - 24px))' }}>
            <div className="dialog-head">
              <Dialog.Title>确认删除 Skill</Dialog.Title>
              <Dialog.Description>
                删除「{deleteTarget?.name}」（标识：{deleteTarget?.slug}）后，团队成员将无法再从云端同步它。
                {deleteTarget?.builtin ? ' 删除后仍可由管理员点击「恢复内置」找回。' : ''}
              </Dialog.Description>
            </div>
            <Dialog.Close className="icon-button dialog-close" aria-label="取消删除" disabled={deleting}>
              <X size={18}/>
            </Dialog.Close>
            {deleteError && (
              <div className="skills-error-banner" style={{ marginTop: 10 }} role="alert">
                <span>{deleteError}</span>
              </div>
            )}
            <div className="skill-dialog-foot">
              <Button type="button" variant="outline" onClick={() => { setDeleteTarget(null); setDeleteError('') }} disabled={deleting}>
                取消
              </Button>
              <Button
                type="button"
                variant="destructive"
                onClick={confirmDelete}
                disabled={deleting}
              >
                {deleting ? '正在删除…' : '确认删除'}
              </Button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* GitHub Token Setup Dialog */}
      <Dialog.Root
        open={tokenModalOpen}
        onOpenChange={open => {
          if (!open && !tokenSaving) {
            setTokenModalOpen(false)
            setTokenError('')
            pendingAfterTokenRef.current = null
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay skill-overlay skill-token-overlay"/>
          <Dialog.Content className="dialog-content skill-dialog-content skill-token-dialog" style={{ width: 'min(460px, calc(100vw - 24px))' }}>
            <div className="dialog-head">
              <Dialog.Title>配置团队 GitHub 访问令牌</Dialog.Title>
              <Dialog.Description className="skill-detail-desc">
                用于将工作台上传或更新的 Skill 自动推送至对应 GitHub 仓库（需开启目标仓库 Contents 读写权限）。
                {meta?.githubAuth?.configured ? ` 当前已生效：${meta.githubAuth.owner}（${meta.githubAuth.masked || '已配置'}${meta.githubAuth.source === 'env' ? ' · 服务端环境变量' : ''}）。` : ''}
              </Dialog.Description>
            </div>
            <Dialog.Close className="icon-button dialog-close" aria-label="关闭令牌配置" disabled={tokenSaving}>
              <X size={18}/>
            </Dialog.Close>

            <form onSubmit={handleSaveGithubToken}>
              <div className="skill-field">
                <label className="skill-field-label" htmlFor="skill-gh-token-input">
                  <span>GitHub Personal Access Token</span>
                </label>
                <input
                  id="skill-gh-token-input"
                  type="password"
                  autoComplete="off"
                  disabled={tokenSaving || meta?.githubAuth?.source === 'env'}
                  placeholder={meta?.githubAuth?.source === 'env' ? '已由服务器环境变量 GITHUB_TOKEN 统一配置' : 'ghp_... 或 github_pat_...'}
                  value={tokenInput}
                  onChange={event => setTokenInput(event.target.value)}
                />
              </div>

              {tokenError && (
                <div className="skills-error-banner" style={{ marginTop: 12 }} role="alert">
                  <span>{tokenError}</span>
                </div>
              )}

              <div className="skill-dialog-foot">
                <Button
                  type="button"
                  variant="outline"
                  disabled={tokenSaving}
                  onClick={() => {
                    setTokenModalOpen(false)
                    setTokenError('')
                    pendingAfterTokenRef.current = null
                  }}
                >
                  取消
                </Button>
                {meta?.githubAuth?.source !== 'env' && (
                  <Button type="submit" disabled={tokenSaving}>
                    {tokenSaving && <RefreshCw size={14} className="is-spinning"/>}
                    {tokenSaving ? '验证中…' : (pendingAfterTokenRef.current ? '保存并继续同步' : '验证并保存')}
                  </Button>
                )}
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  )
}
