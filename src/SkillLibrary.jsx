import { pageResult } from './page-data.js'
import { hasFiles } from './FileDrop.jsx'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { copyPlainText } from './clipboard.js'
import { isUserSuperAdmin } from './modules.js'
import { ReviewTag, SkillContribution } from './SkillContribution.jsx'
import { changePanels, useSkillSummaries } from './skill-change-summary.js'
import { useAccount, usePageState } from './Account.jsx'
import { watchRefresh } from './background-refresh.js'
import { DropdownMenu } from 'radix-ui'
import * as Dialog from '@radix-ui/react-dialog'
import {
  AlertTriangle, ArrowDownToLine, ArrowUpFromLine, Bell, Check, Copy, Download, ExternalLink, Eye,
  ChevronDown, FolderUp, GitBranch, GitPullRequest, MoreHorizontal, Plus, RefreshCw, RotateCcw, Search, Trash2, Upload, X,
} from 'lucide-react'
import {
  SKILL_CATEGORY_OPTIONS, SKILL_CATEGORY_TABS,
  skillCategoryLabel, skillDisplayName, skillSummary, skillUpdateDate, sortSkillsByCategory,
} from './skill-summary.js'
import { Button } from './components/ui/button.jsx'
import { Switch } from './components/ui/controls.jsx'
import { useSkillAutoSync } from './use-skill-auto-sync.jsx'
import { hasNativeCliBridge, runLocalCliChat } from './local-cli-bridge.js'
import {
  compareSkillWithLocal, downloadSkillPackage, getLocalSkillsSnapshot,
  isMobileClient, markLocalSkillSynced, packLocalSkillAsBlob, refreshLocalSkills,
  setSkillLibraryVisible, subscribeLocalSkills, syncSkillToLocal, skillPackageUrl,
} from './local-skills-bridge.js'
import {
  checkGithubRepoMismatch, defaultGithubRepoUrl, nextUploadGithubDraftOnFileChange,
  resolveOverwriteSubmitDraft, skillFileAction,
} from './skill-save.js'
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
  const { user } = useAccount()
  const canManage = isUserSuperAdmin(user) && meta?.canManage === true
  const [expanded, setExpanded] = useState({})
  const [contribution, setContribution] = useState(null)
  const [replaceLocal, setReplaceLocal] = useState(null)
  const deletedBuiltinCount = meta?.deletedBuiltinCount || 0

  const [loading, setLoading] = useState(!records)
  useEffect(() => {
    if (records !== null) setLoading(false)
  }, [records])
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('all')

  const [localSnap, setLocalSnap] = useState(getLocalSkillsSnapshot)
  const { enabled: autoSync, setEnabled, progress, targets: items } = useSkillAutoSync(user?.id, records ?? [], localSnap)
  const changes = useSkillSummaries(user?.id, items, localSnap)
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
  const [categoryTouched, setCategoryTouched] = useState(false)
  const [descInput, setDescInput] = useState('')
  const [githubInput, setGithubInput] = useState('')
  const [githubTouched, setGithubTouched] = useState(false)
  const [autoCreateRepo, setAutoCreateRepo] = useState(true)
  const [refreshAiDesc, setRefreshAiDesc] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [submitStatus, setSubmitStatus] = useState('')
  const [formError, setFormError] = useState('')

  const [pushConfirmModal, setPushConfirmModal] = useState(null)
  const [githubDiffModal, setGithubDiffModal] = useState(null)
  const [selectedDiffIds, setSelectedDiffIds] = useState({})
  const [applyingDiffIds, setApplyingDiffIds] = useState({})
  const [applyingBatchDiffs, setApplyingBatchDiffs] = useState(false)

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
  // 菜单项会随菜单一起卸载，记住列表里仍然存在的按钮。
  const lastTrigger = useRef(null)
  const dialogOrigins = useRef(new WeakMap())
  function rememberTrigger(event) {
    const target = event.target
    if (!event.currentTarget.contains(target)) return
    const trigger = target.closest('button, input') || target.closest('.skill-row')?.querySelector('.skill-more')
    if (trigger) lastTrigger.current = trigger
  }
  const dialogFocus = {
    onOpenAutoFocus(event) {
      const active = document.activeElement
      const parent = active?.closest('[role="dialog"]')
      dialogOrigins.current.set(event.currentTarget, parent ? active : lastTrigger.current)
    },
    onCloseAutoFocus(event) {
      event.preventDefault()
      const trigger = dialogOrigins.current.get(event.currentTarget) || lastTrigger.current
      // 关闭二次确认时回到下层弹窗，切换弹窗时不能抢走新弹窗的焦点。
      const open = document.querySelector('[role="dialog"][data-state="open"]:not([aria-hidden="true"])')
      if (open && !open.contains(trigger)) return
      if (trigger?.isConnected && !trigger.disabled) trigger.focus({ preventScroll: true })
      else if (!open) workspaceRef.current?.querySelector('.skills-search input')?.focus()
    },
  }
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
        canManage: json.canManage === true,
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

  const hasPendingSync = !autoSync && localSnap.supported && pendingSyncSkills.length > 0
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
    const res = await fetch(skillPackageUrl(skill, 'skillDetail'))
    const json = await res.json().catch(() => ({}))
    if (res.status === 401) await refreshAuth?.()
    if (!res.ok) throw new Error(json.error || '读取 Skill 详情失败')
    if (json.item) {
      if (skill.githubVersion) return { ...json.item, githubVersion: skill.githubVersion }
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
    return defaultGithubRepoUrl({
      detectedSlug,
      detectedName,
      items,
      owner: ownerOverride || meta?.githubAuth?.owner || 'huangbai-AI',
    })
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
    setCategoryTouched(false)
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
    setCategoryTouched(false)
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
      setMeta(m => ({ ...(m || { canManage: false }), githubAuth: json.githubAuth }))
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
    setMissingGithubRepo(false)
    setNeedsGithubToken(false)
    const nextDraft = nextUploadGithubDraftOnFileChange({
      modalKind: modal?.kind || 'create',
      skill: modal?.skill || null,
      nextStage: null,
      items,
      owner: meta?.githubAuth?.owner || 'huangbai-AI',
      prevGithubUrl: githubInput,
      prevGithubTouched: githubTouched,
    })
    setGithubInput(nextDraft.githubUrl)
    setGithubTouched(nextDraft.githubTouched)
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
      if (!categoryTouched && json.detectedCategory && filter === 'all') {
        setCategoryInput(json.detectedCategory)
      }
      const nextDraft = nextUploadGithubDraftOnFileChange({
        modalKind: 'create',
        nextStage: json,
        items,
        owner: meta?.githubAuth?.owner || 'huangbai-AI',
      })
      setGithubInput(nextDraft.githubUrl)
      setGithubTouched(nextDraft.githubTouched)
    }
  }

  async function stageLocalSelection(fileEntries, sessionSeq = modalSessionRef.current) {
    if (staged?.packageToken) {
      discardServerStage(staged.packageToken)
      setStaged(null)
    }
    setConflictSkill(null)
    setMissingGithubRepo(false)
    setNeedsGithubToken(false)
    setFormError('')
    const clearedDraft = nextUploadGithubDraftOnFileChange({
      modalKind: modal?.kind || 'create',
      skill: modal?.skill || null,
      nextStage: null,
      items,
      owner: meta?.githubAuth?.owner || 'huangbai-AI',
      prevGithubUrl: githubInput,
      prevGithubTouched: githubTouched,
    })
    setGithubInput(clearedDraft.githubUrl)
    setGithubTouched(clearedDraft.githubTouched)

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

      const firstEntryPath = String(fileEntries[0].path || fileEntries[0].file.webkitRelativePath || '')
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
      if (
        fileEntries.length === 1 &&
        /\.(zip|skill|md)$/i.test(fileEntries[0].file.name) &&
        !fileEntries[0].file.webkitRelativePath &&
        !firstEntryPath.includes('/')
      ) {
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

  async function submitSkillForm({
    forceOverwriteId = '',
    createGithubRepo = false,
    overrideGithubUrl = '',
    confirmedPush = false,
  } = {}) {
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

    // 决策 5.3：重名直接更新绝不偷偷篡改本次表单选择（仅存工作台绝不恢复旧仓库推送；新仓库地址按本次输入执行；未改分类保留原分类）
    const overwriteDraft = forceOverwriteId
      ? resolveOverwriteSubmitDraft({
          githubInput: currentGithubText,
          categoryInput,
          categoryTouched,
          targetSkill,
        })
      : null
    const nextGithub = overwriteDraft ? overwriteDraft.githubUrl : currentGithubText
    const submitCategory = overwriteDraft ? overwriteDraft.category : categoryInput

    const action = skillFileAction({
      mode: sourceMode, skill: targetSkill, staged, githubUrl: nextGithub, createRepo: createGithubRepo || autoCreateRepo,
    })
    if (action.needsFile) {
      setFormError(action.hint)
      return
    }
    const willPushGithub = Boolean(action.input.pushToGithub || (action.input.packageToken && action.input.githubUrl))
    const isGithubImportRepoSwitch = Boolean(
      forceOverwriteId && useGithub && nextGithub && overwriteDraft?.previousGithubUrl && overwriteDraft.repoChanged
    )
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

    // 决策 5.4：凡是将推送到 GitHub（或重名换绑仓库覆盖）的提交，在正式发出写入请求前弹出自定义 Dialog 二次核对
    if ((willPushGithub || isGithubImportRepoSwitch) && !confirmedPush) {
      const effectiveTargetName = (forceOverwriteId && !nameInput.trim() ? targetSkill?.name : nameInput.trim())
        || selectedPackage?.detectedName
        || targetSkill?.name
        || '未命名 Skill'
      const isSingleFilePatch = Boolean(isUpdate && selectedPackage?.singleFileUpload)
      const previousGithubUrl = (isUpdate && targetSkill?.githubUrl && targetSkill.githubUrl.trim() !== nextGithub)
        ? targetSkill.githubUrl.trim()
        : ''
      const packageLabel = useGithub
        ? `GitHub 导入源（${nextGithub}）`
        : selectedPackage
          ? (selectedPackage.label || selectedPackage.detectedName || '本地文件')
          : `工作台已存安装包（${targetSkill?.slug || targetSkill?.name || '当前技能'}）`
      const fileCountText = useGithub
        ? '拉取远端仓库最新完整文件'
        : isSingleFilePatch
          ? '单个 SKILL.md 文件（保留包内与仓库其余原有脚本及资源）'
          : selectedPackage?.fileCount
            ? `共 ${selectedPackage.fileCount} 个文件`
            : targetSkill?.fileCount
              ? `共 ${targetSkill.fileCount} 个文件`
              : ''
      const mismatch = useGithub
        ? { mismatch: false, packageName: '', repoTarget: '' }
        : checkGithubRepoMismatch({ staged: selectedPackage, targetSkill, githubUrl: nextGithub })

      setPushConfirmModal({
        title: useGithub ? '确认更换仓库并同步覆盖' : '确认上传并推送到 GitHub',
        confirmLabel: useGithub ? '确认同步覆盖' : '确认上传并推送',
        packageLabel,
        fileCountText,
        targetSkillName: effectiveTargetName,
        githubUrl: nextGithub,
        previousGithubUrl,
        mismatch,
        isSingleFilePatch,
        isGithubPullOverwrite: useGithub,
        onConfirm: () => {
          setPushConfirmModal(null)
          void submitSkillForm({
            forceOverwriteId,
            createGithubRepo,
            overrideGithubUrl,
            confirmedPush: true,
          })
        },
      })
      return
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
        category: submitCategory,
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
      if (finalRevision) setMeta(m => ({ ...(m || { canManage: false }), revision: finalRevision }))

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

  async function handlePushLocalToCloud(skill, { confirmedPush = false } = {}) {
    if (!skill?.slug || !skill?.id || uploadingSlugs[skill.slug] || syncingSlugs[skill.slug]) return
    if (!canManage) return
    if (skill.githubUrl && !confirmedPush) {
      const localEntry = localSnap.skills?.[skill.slug]
      const mismatch = checkGithubRepoMismatch({
        staged: { detectedSlug: skill.slug, label: `${skill.slug}.zip` },
        targetSkill: skill,
        githubUrl: skill.githubUrl,
      })
      setPushConfirmModal({
        title: '确认上传本机目录并推送到 GitHub',
        confirmLabel: '确认上传并推送',
        cancelLabel: '取消',
        packageLabel: `${localSnap.baseDir || '~/.codex/skills'}/${skill.slug}`,
        fileCountText: localEntry?.fileCount ? `共 ${localEntry.fileCount} 个文件` : '',
        targetSkillName: skill.name,
        githubUrl: skill.githubUrl,
        previousGithubUrl: '',
        mismatch,
        isSingleFilePatch: false,
        isGithubPullOverwrite: false,
        onConfirm: () => {
          setPushConfirmModal(null)
          void handlePushLocalToCloud(skill, { confirmedPush: true })
        },
      })
      return
    }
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
        openGithubTokenModal(saveJson.error || '请先配置团队 GitHub 访问令牌', () => handlePushLocalToCloud(skill, { confirmedPush: true }))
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
      if (saveJson.revision) setMeta(m => ({ ...(m || { canManage: false }), revision: saveJson.revision }))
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

  async function handlePushStoredToGithub(skill, { confirmedPush = false } = {}) {
    if (!skill?.id || !skill?.slug || uploadingSlugs[skill.slug] || syncingSlugs[skill.slug]) return
    if (skill.githubUrl && !confirmedPush) {
      const mismatch = checkGithubRepoMismatch({
        staged: { detectedSlug: skill.slug, label: `${skill.slug}.zip` },
        targetSkill: skill,
        githubUrl: skill.githubUrl,
      })
      setPushConfirmModal({
        title: '确认推送工作台版本到 GitHub',
        confirmLabel: '确认上传并推送',
        cancelLabel: '取消',
        packageLabel: `工作台已存安装包（${skill.slug}.zip）`,
        fileCountText: skill.fileCount ? `共 ${skill.fileCount} 个文件` : '',
        targetSkillName: skill.name,
        githubUrl: skill.githubUrl,
        previousGithubUrl: '',
        mismatch,
        isSingleFilePatch: false,
        isGithubPullOverwrite: false,
        onConfirm: () => {
          setPushConfirmModal(null)
          void handlePushStoredToGithub(skill, { confirmedPush: true })
        },
      })
      return
    }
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
        openGithubTokenModal(saveJson.error || '请先配置团队 GitHub 访问令牌', () => handlePushStoredToGithub(skill, { confirmedPush: true }))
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
      if (saveJson.revision) setMeta(m => ({ ...(m || { canManage: false }), revision: saveJson.revision }))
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

  async function handleSyncOne(skill, allowOverwrite = false) {
    if (!skill?.slug || syncingSlugs[skill.slug] || uploadingSlugs[skill.slug]) return
    const info = localStatusMap.get(skill.id)
    const current = items.find(row => row.id === skill.id)
    if (!current || current.githubPending || current.githubVersion !== skill.githubVersion || current.contentHash !== skill.contentHash) {
      showToast('版本正在核对或已变化，请稍后重新打开', true)
      return
    }
    if (!allowOverwrite && !info?.needsSync) {
      setReplaceLocal(skill)
      return
    }
    const startedAt = Date.now()
    setSyncingSlugs(prev => ({ ...prev, [skill.slug]: true }))
    try {
      const result = await syncSkillToLocal(skill, { allowOverwrite })
      await waitMinVisualFeedback(startedAt, 380)
      showToast(`已将「${skill.name}」同步到本机` + (result?.backupDir ? `，原文件保存在 ${result.backupDir}` : ''))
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
      if (json.revision) setMeta(m => ({ ...(m || { canManage: false }), revision: json.revision }))
      const total = Number(json.total ?? 0)
      const checked = Number(json.checked ?? 0)
      const failedCount = Number(json.failedCount ?? 0)
      const staleCount = Number(json.staleCount ?? 0)
      const failedNames = Array.isArray(json.failedNames) ? json.failedNames : []
      const diffs = Array.isArray(json.diffs) ? json.diffs : []

      if (total === 0) {
        showToast('当前没有关联 GitHub 仓库的 Skill')
      } else if (diffs.length > 0) {
        const defaultSelected = {}
        for (const d of diffs) defaultSelected[d.id] = true
        setSelectedDiffIds(defaultSelected)
        setGithubDiffModal({
          checked,
          total,
          diffs,
          failedCount,
          failedNames,
          errors: Array.isArray(json.errors) ? json.errors : [],
          staleCount,
        })
      } else if (failedCount > 0 && checked === 0) {
        const detail = json.errors?.[0] ? `（${json.errors[0]}）` : '，请检查网络或代理后重试'
        showToast(`GitHub 同步检查失败：${failedCount} 个仓库均未成功核对${detail}`, true)
      } else if (failedCount > 0) {
        showToast(`已只读核对 ${checked} 个仓库无差异，另有 ${failedCount} 个仓库检查失败（${failedNames.slice(0, 3).join('、')}）`, true)
      } else if (staleCount > 0) {
        showToast(`检查期间有 ${staleCount} 个关联仓库发生变更，请重新点击检查`, true)
      } else if (json.skipped || checked < total) {
        showToast(`本次仅完成 ${checked}/${total} 个仓库核对，请稍后重新检查`, true)
      } else {
        showToast(`已只读核对 ${checked} 个关联仓库，均与工作台版本一致`)
      }
      void refreshLocalSkills()
    } catch (err) {
      showToast(err.message, true)
    } finally {
      setCheckingGithub(false)
    }
  }

  async function applySingleGithubDiff(diff, actionDirection = diff.direction, { silent = false } = {}) {
    if (!diff?.id || applyingDiffIds[diff.id]) return { ok: false }
    setApplyingDiffIds(prev => ({ ...prev, [diff.id]: true }))
    try {
      const currentSkill = records?.find(s => s.id === diff.id)
      const payload = actionDirection === 'pull'
        ? {
            id: diff.id,
            ...(currentSkill?.updatedAt ? { expectedUpdatedAt: currentSkill.updatedAt } : {}),
            githubUrl: diff.githubUrl,
            syncGithub: true,
            keepDescription: currentSkill?.descriptionSource === 'manual',
          }
        : {
            id: diff.id,
            ...(currentSkill?.updatedAt ? { expectedUpdatedAt: currentSkill.updatedAt } : {}),
            pushToGithub: true,
          }

      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'skills.save', input: payload }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) await refreshAuth?.()
      if (json.code === 'GITHUB_TOKEN_MISSING' || json.code === 'GITHUB_AUTH_FAILED') {
        openGithubTokenModal(json.error || '请先配置团队 GitHub 访问令牌', () => applySingleGithubDiff(diff, actionDirection))
        return { ok: false, haltedForToken: true }
      }
      if (res.status === 404 && json.code === 'GITHUB_REPO_NOT_FOUND' && currentSkill) {
        setGithubDiffModal(null)
        openUpdateModal(currentSkill, 'upload')
        setMissingGithubRepo(true)
        setFormError(json.error || 'GitHub 上找不到该仓库，可点击创建该仓库并推送')
        return { ok: false, haltedForRepoCreate: true }
      }
      if (!res.ok) throw new Error(json.error || (actionDirection === 'pull' ? '拉取 GitHub 更新失败' : '推送到 GitHub 失败'))

      readVersion.current++
      setLoading(false)
      if (Array.isArray(json.items)) setItems(json.items)
      else await loadSkills()
      if (json.revision) setMeta(m => ({ ...(m || { canManage: false }), revision: json.revision }))
      if (json.saved) {
        setDetailSkill(curr => (curr?.id === diff.id ? json.saved : curr))
      }

      setGithubDiffModal(curr => {
        if (!curr) return null
        const remaining = curr.diffs.filter(item => item.id !== diff.id)
        return remaining.length ? { ...curr, diffs: remaining } : null
      })
      setSelectedDiffIds(prev => {
        const next = { ...prev }
        delete next[diff.id]
        return next
      })

      if (!silent) {
        showToast(
          actionDirection === 'pull'
            ? `已从 GitHub 拉取更新「${diff.name}」`
            : formatSaveToast({
                unchanged: json.unchanged,
                isUpdate: true,
                savedName: json.saved?.name || diff.name,
                githubSync: json.githubSync,
              }),
        )
        void refreshLocalSkills()
      }
      return { ok: true, direction: actionDirection }
    } catch (err) {
      if (!silent) showToast(err.message || '执行同步操作失败', true)
      return { ok: false, error: err.message || '执行同步操作失败' }
    } finally {
      setApplyingDiffIds(prev => ({ ...prev, [diff.id]: false }))
    }
  }

  async function applySelectedGithubDiffs() {
    if (!githubDiffModal || applyingBatchDiffs) return
    const targets = githubDiffModal.diffs.filter(d => selectedDiffIds[d.id])
    if (!targets.length) return
    setApplyingBatchDiffs(true)
    let pulled = 0
    let pushed = 0
    let lastError = ''
    try {
      for (const diff of targets) {
        const outcome = await applySingleGithubDiff(diff, diff.direction, { silent: true })
        if (outcome.haltedForToken || outcome.haltedForRepoCreate) return
        if (outcome.ok) {
          if (diff.direction === 'pull') pulled++
          else pushed++
        } else if (outcome.error) {
          lastError = `${diff.name}：${outcome.error}`
        }
      }
      const parts = []
      if (pulled > 0) parts.push(`已拉取更新 ${pulled} 项`)
      if (pushed > 0) parts.push(`已推送 GitHub ${pushed} 项`)
      if (parts.length && !lastError) {
        showToast(parts.join('，'))
      } else if (parts.length && lastError) {
        showToast(`${parts.join('，')}；部分失败（${lastError}）`, true)
      } else if (lastError) {
        showToast(lastError, true)
      }
      void refreshLocalSkills()
    } finally {
      setApplyingBatchDiffs(false)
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
      setMeta(m => ({ ...(m || { canManage: false }), revision: json.revision || 0, deletedBuiltinCount: 0 }))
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
        setMeta(m => ({ ...(m || { canManage: false }), revision: json.revision || 0, deletedBuiltinCount: json.deletedBuiltinCount }))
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
            onClick={() => {
              setCategoryTouched(true)
              setCategoryInput(val)
            }}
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
    <div className="skills-workspace" ref={workspaceRef}
      onPointerDownCapture={rememberTrigger} onFocusCapture={rememberTrigger} onClickCapture={rememberTrigger}>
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
          <div className="skills-sync-search">
            {(localSnap.supported || autoSync) && (
              <div className="skills-auto" title="自动拉取已关联的 GitHub 版本，未关联时使用团队版。本机改过的会跳过。">
                <Switch label="自动同步" checked={autoSync} disabled={syncingAll}
                  onCheckedChange={next => {
                    try {
                      setEnabled(next)
                      showToast(next ? '已开启自动同步，本机改过的 Skill 会保留' : '已关闭自动同步')
                    } catch {
                      showToast('无法保存自动同步设置，请检查本机存储权限', true)
                    }
                  }}/>
              </div>
            )}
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
          </div>

          {hasPendingSync && !showSyncBanner && (
            <Button
              type="button"
              variant={outdatedSyncCount > 0 ? 'default' : 'outline'}
              className="skills-sync-all-btn"
              disabled={syncingAll}
              onClick={handleSyncAll}
              title={`同步云端更新和未安装的 Skill 至本机 ${localSnap.baseDir}`}
            >
              {syncingAll ? <RefreshCw size={14} className="is-spinning"/> : <ArrowDownToLine size={15}/>}
              {syncingAll
                ? '正在同步…'
                : `立即同步 (${pendingSyncSkills.length})`}
            </Button>
          )}

          {canManage && items.some(s => s.githubUrl) && (
            <Button
              type="button"
              variant="outline"
              className="skills-gh-check-btn"
              disabled={checkingGithub}
              onClick={handleCheckGithub}
              title="只读检查关联 GitHub 仓库与工作台的版本差异（不自动推送或覆盖）"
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

      {autoSync && (progress.error || progress.failures?.length > 0) && (
        <p className="skills-auto-warning" role="status">
          {progress.error || (progress.failures.length > 2
            ? `${progress.failures.length} 个 Skill 暂未同步，稍后会自动重试`
            : `「${progress.failures.join('」「')}」暂未同步，稍后会自动重试`)}
        </p>
      )}

      {showSyncBanner && (
        <div className="skills-sync-banner" role="status">
          <div className="skills-sync-banner-text">
            <Bell size={15}/>
            <span>
              有 {pendingSyncSkills.length} 个 Skill 可同步到本机。自动跳过本机有改动的项目。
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
            const isSyncing = Boolean(syncingSlugs[skill.slug] || (autoSync && progress.current === skill.slug))
            const isUploadingLocal = Boolean(uploadingSlugs[skill.slug])
            const matchHint = matchReasonForSkill(skill, trimmedLowerQuery)
            const hasLocalFolder = Boolean(localSnap.skills?.[skill.slug])
            const teamSkill = skill.githubVersion ? records.find(row => row.id === skill.id) : skill
            const needsGithubPush = Boolean(teamSkill.githubUrl && teamSkill.contentHash && !teamSkill.githubCommit)

            const state = localInfo?.status
            const summary = changes?.[skill.slug]
            const panels = changePanels(state, summary)
            const openPR = () => setContribution({ skill, info: localInfo, local: localSnap.skills?.[skill.slug], summary })
            const panelId = side => 'change-' + skill.id + '-' + side
            const busy = isSyncing || isUploadingLocal || syncingAll || skill.githubPending
            return (
              <li
                className="skill-row"
                key={skill.id}
                onClick={event => {
                  if (event.target.closest('button, a, .skill-changes, [role="menuitem"]')) return
                  void openDetailModal(skill)
                }}
              >
                <div className="skill-title-cell">
                  <div className="skill-title-line">
                    <h2>{skill.name}</h2>
                    <ReviewTag pr={skill.openPr}/>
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
                  {isUploadingLocal || isSyncing ? (
                    <span className="skill-sync-state" role="status">
                      <RefreshCw size={12} className="is-spinning"/>{isUploadingLocal ? '正在上云…' : '同步中…'}
                    </span>
                  ) : panels.length ? (
                    <div className="skill-change-tags">
                      {panels.map(({ side, label }) => {
                        const id = panelId(side)
                        return (
                          <button key={side} className={'skill-sync-pill' + (side === 'local' ? ' is-local-push' : '')}
                            type="button" aria-expanded={!!expanded[id]} aria-controls={id}
                            onClick={() => setExpanded(old => ({ ...old, [id]: !old[id] }))}>
                            {label}<ChevronDown size={14}/>
                          </button>
                        )
                      })}
                    </div>
                  ) : state === 'pending' ? (
                    <span className="skill-sync-state">{progress.running ? '正在核对…' : '待核对'}</span>
                  ) : state === 'missing' ? (
                    <span className="skill-sync-state">待安装</span>
                  ) : state === 'synced' ? (
                    <span className="skill-sync-state"><Check size={13}/>已同步</span>
                  ) : null}
                  {canManage && needsGithubPush && !['local_modified','conflict','unknown'].includes(state) && (
                    <button className="skill-sync-pill" disabled={busy} onClick={() => handlePushStoredToGithub(teamSkill)}>
                      <GitBranch size={12}/>推送到 GitHub
                    </button>
                  )}
                  {updated && <time dateTime={updated}>更新于 {updated}</time>}
                </div>

                <DropdownMenu.Root modal={false}>
                  <DropdownMenu.Trigger asChild>
                    <Button className="skill-more" variant="ghost" size="icon" aria-label={`更多操作「${skill.name}」`} title="更多操作">
                      <MoreHorizontal size={18}/>
                    </Button>
                  </DropdownMenu.Trigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.Content align="end" sideOffset={4} collisionPadding={10} className="skill-menu"
                      onCloseAutoFocus={event => {
                        if (document.querySelector('.skill-dialog-content[data-state="open"]')) event.preventDefault()
                      }}>
                      <DropdownMenu.Item onSelect={() => openDetailModal(skill)}>
                        <Eye size={15}/>查看详情
                      </DropdownMenu.Item>
                      {localSnap.supported && state !== 'synced' && (
                        <DropdownMenu.Item disabled={busy} onSelect={() => handleSyncOne(skill)}>
                          <ArrowDownToLine size={15}/>拉取到本机
                        </DropdownMenu.Item>
                      )}
                      {!isUserSuperAdmin(user) && (
                        <DropdownMenu.Item disabled={busy} onSelect={openPR}>
                          <GitPullRequest size={15}/>提 PR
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
                            onSelect={() => openUpdateModal(teamSkill)}
                          >
                            <RefreshCw size={15}/>编辑与更新
                          </DropdownMenu.Item>
                          {localSnap.supported && hasLocalFolder && (
                            <DropdownMenu.Item
                              disabled={isUploadingLocal || isSyncing || syncingAll}
                              onSelect={() => {
                                if (['conflict', 'outdated', 'unknown'].includes(state)) {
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
                          {needsGithubPush && (
                            <DropdownMenu.Item
                              disabled={isUploadingLocal || isSyncing || syncingAll}
                              onSelect={() => void handlePushStoredToGithub(teamSkill)}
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
                {panels.map(({ side, label, ai, lines, files }) => {
                  const id = panelId(side)
                  if (!expanded[id]) return null
                  return (
                    <div key={id} id={id} role="region" aria-label={label} className="skill-changes">
                      <div className="skill-change-heading">
                        <strong>{side === 'unknown' ? label : side === 'local' ? '本机改动' : '线上改动'}{ai && ' · AI 摘要'}</strong>
                        <div className="skill-change-actions">
                          {side !== 'online' && canManage && (
                            <Button size="sm" variant="outline" disabled={busy} onClick={() => {
                              if (state === 'local_modified') void handlePushLocalToCloud(skill)
                              else {
                                openUpdateModal(teamSkill, 'upload')
                                void stageFromLocalCodexDir(skill.slug, '上云将用本机版替换团队版，请确认要保留的改动。')
                              }
                            }}><ArrowUpFromLine/>更新上云</Button>
                          )}
                          {side === 'local' && !isUserSuperAdmin(user) && skill.githubUrl && (
                            <Button size="sm" variant="outline" disabled={busy} onClick={openPR}>
                              <GitPullRequest/>提 PR
                            </Button>
                          )}
                          {side !== 'local' && (
                            <Button size="sm" variant="outline" disabled={busy} onClick={() => handleSyncOne(skill)}>
                              <ArrowDownToLine/>拉取到本机
                            </Button>
                          )}
                        </div>
                      </div>
                      <div>
                        {lines.length ? (
                          <ul>{lines.map((line, i) => <li key={i}>{line}</li>)}</ul>
                        ) : <p>{summary?.loading ? '正在比对文件…' : side === 'unknown' ? localInfo.label : '暂时无法读取变更说明'}</p>}
                        {!!files.length && (
                          <details>
                            <summary>查看文件差异（{files.length}）</summary>
                            <ul>{files.map((file, i) => <li key={i}>{file}</li>)}</ul>
                          </details>
                        )}
                        {side === 'online' && state === 'conflict' && <p>拉取会替换本机修改，请先提 PR 或备份。</p>}
                        {side === 'local' && !canManage && !skill.githubUrl && <p>还未关联 GitHub，请联系超级管理员。</p>}
                      </div>
                    </div>
                  )
                })}
              </li>
            )
          })}
        </ul>
      )}

      {contribution && !canManage && (
        <SkillContribution dialogFocus={dialogFocus} draft={contribution} onClose={() => setContribution(null)} onCreated={(id, openPr) => {
          setContribution(null)
          readVersion.current++
          setItems(old => old?.map(s => s.id === id ? { ...s, openPr } : s))
          showToast('PR 已提交，点击待审核标签可在 GitHub 查看')
        }}/>
      )}
      <Dialog.Root open={!!replaceLocal} onOpenChange={open => { if (!open) setReplaceLocal(null) }}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay skill-overlay skill-confirm-overlay"/>
          <Dialog.Content {...dialogFocus} className="dialog-content skill-dialog-content skill-confirm-dialog">
            <Dialog.Title>用{replaceLocal?.githubVersion ? 'GitHub 版' : '团队版'}替换「{replaceLocal?.name}」？</Dialog.Title>
            <Dialog.Description className="skill-pr-note">
              本机文件将被替换，尚未提交的修改可能丢失。{canManage ? '请先备份。' : '请先备份或提 PR。'}
            </Dialog.Description>
            <div className="skill-dialog-foot">
              <Dialog.Close asChild><Button variant="outline">保留本机</Button></Dialog.Close>
              <Button variant="destructive" onClick={() => {
                setReplaceLocal(null)
                void handleSyncOne(replaceLocal, true)
              }}>确认替换本机版</Button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Detail Preview Dialog */}
      <Dialog.Root open={Boolean(detailSkill)} onOpenChange={open => { if (!open) setDetailSkill(null) }}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay skill-overlay"/>
          <Dialog.Content {...dialogFocus} className="dialog-content skill-dialog-content skill-detail-dialog">
            {detailSkill && (() => {
              const dLocal = localStatusMap.get(detailSkill.id)
              const dUpdated = skillUpdateDate(detailSkill)
              const dSyncing = Boolean(syncingSlugs[detailSkill.slug] || (autoSync && progress.current === detailSkill.slug))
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
                        <span>同步状态</span>
                        {dLocal.status === 'conflict' ? (
                          <div className="skill-change-tags">
                            {changePanels(dLocal.status).map(({ side, label }) =>
                              <span key={side} className="skill-detail-status">{label}</span>)}
                          </div>
                        ) : <strong>{dLocal.label || '已检查'}</strong>}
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
                    {localSnap.supported && dLocal?.status !== 'synced' && (
                      <Button
                        type="button"
                        disabled={dSyncing || dUploading || syncingAll}
                        onClick={() => handleSyncOne(detailSkill)}
                      >
                        {dSyncing ? <RefreshCw size={14} className="is-spinning"/> : <ArrowDownToLine size={14}/>}
                        {dSyncing ? '同步中…' : '拉取到本机'}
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
          <Dialog.Content {...dialogFocus} className="dialog-content skill-dialog-content">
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
                            {staged.singleFileUpload && modal?.kind === 'update'
                              ? '单文件补交：仅更新 SKILL.md，完整保留包内与仓库其余原有脚本及资源'
                              : `共 ${staged.fileCount || 1} 个文件`}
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
                    onChange={event => {
                      setGithubTouched(true)
                      setGithubInput(event.target.value)
                    }}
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
                          confirmedPush: true,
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
                          confirmedPush: !(typeof newAutoUrl === 'string' && newAutoUrl && newAutoUrl !== githubInput.trim()),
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
          <Dialog.Content {...dialogFocus} className="dialog-content skill-dialog-content" style={{ width: 'min(430px, calc(100vw - 24px))' }}>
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

      {/* GitHub Push Secondary Verification Dialog (Decision 5) */}
      <Dialog.Root
        open={Boolean(pushConfirmModal)}
        onOpenChange={open => { if (!open) setPushConfirmModal(null) }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay skill-overlay skill-confirm-overlay"/>
          <Dialog.Content {...dialogFocus} className="dialog-content skill-dialog-content skill-confirm-dialog">
            {pushConfirmModal && (
              <>
                <div className="dialog-head">
                  <Dialog.Title>{pushConfirmModal.title || '确认上传并推送到 GitHub'}</Dialog.Title>
                  <Dialog.Description className="skill-detail-desc">
                    请核对本次将同步的目标 Skill 与 GitHub 仓库地址，确认无误后再提交。
                  </Dialog.Description>
                </div>
                <Dialog.Close className="icon-button dialog-close" aria-label="关闭核对窗口">
                  <X size={18}/>
                </Dialog.Close>

                {pushConfirmModal.mismatch?.mismatch && (
                  <div className="skill-confirm-alert is-warning" role="alert">
                    <AlertTriangle size={16}/>
                    <div>
                      <strong>包名与目标仓库不一致，请仔细核对！</strong>
                      <p>
                        当前所选包「<code>{pushConfirmModal.mismatch.packageName}</code>」与目标 GitHub 仓库
                        「<code>{pushConfirmModal.mismatch.repoTarget}</code>」名称不一致，请确认是否选错文件或填错仓库地址。
                      </p>
                    </div>
                  </div>
                )}

                <div className="skill-confirm-grid">
                  <div className="skill-confirm-row">
                    <span>{pushConfirmModal.isGithubPullOverwrite ? '导入源地址' : '本地所选包 / 文件'}</span>
                    <strong>
                      {pushConfirmModal.packageLabel}
                      {pushConfirmModal.fileCountText ? <small>{pushConfirmModal.fileCountText}</small> : null}
                    </strong>
                  </div>
                  <div className="skill-confirm-row">
                    <span>目标 Skill 名称</span>
                    <strong>{pushConfirmModal.targetSkillName}</strong>
                  </div>
                  {pushConfirmModal.previousGithubUrl && (
                    <div className="skill-confirm-row">
                      <span>原绑定 GitHub 仓库</span>
                      <code>{pushConfirmModal.previousGithubUrl}</code>
                    </div>
                  )}
                  <div className="skill-confirm-row">
                    <span>{pushConfirmModal.isGithubPullOverwrite ? '本次目标绑定仓库' : '即将推送的 GitHub 仓库'}</span>
                    <code className={pushConfirmModal.mismatch?.mismatch ? 'is-mismatch' : ''}>
                      {pushConfirmModal.githubUrl}
                    </code>
                  </div>
                </div>

                <p className="skill-confirm-note">
                  {pushConfirmModal.isGithubPullOverwrite
                    ? '确认后将从本次填写的新 GitHub 仓库拉取文件更新该同名 Skill，并更新仓库绑定关系。'
                    : pushConfirmModal.isSingleFilePatch
                      ? '单文件补交模式：仅覆盖更新目标仓库对应路径下的 SKILL.md，工作台原包与 GitHub 仓库中的其余原有脚本和资源将完整保留。'
                      : '整包同步提示：本次将按所选完整包同步更新，目标仓库对应路径下不在本包内的旧文件将被同步清理。'}
                </p>

                <div className="skill-dialog-foot">
                  <Button type="button" variant="outline" onClick={() => setPushConfirmModal(null)}>
                    {pushConfirmModal.cancelLabel || '返回修改'}
                  </Button>
                  <Button type="button" onClick={() => pushConfirmModal.onConfirm?.()}>
                    {pushConfirmModal.confirmLabel || '确认上传并推送'}
                  </Button>
                </div>
              </>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Read-only GitHub Diff Inspection Dialog (Decision 7) */}
      <Dialog.Root
        open={Boolean(githubDiffModal)}
        onOpenChange={open => {
          if (!open && !applyingBatchDiffs) {
            setGithubDiffModal(null)
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay skill-overlay"/>
          <Dialog.Content {...dialogFocus} className="dialog-content skill-dialog-content skill-gh-diff-dialog">
            {githubDiffModal && (() => {
              const diffs = githubDiffModal.diffs || []
              const selectedCount = diffs.filter(d => selectedDiffIds[d.id]).length
              const allSelected = diffs.length > 0 && selectedCount === diffs.length
              const anyRowBusy = Object.values(applyingDiffIds).some(Boolean)
              return (
                <>
                  <div className="dialog-head">
                    <Dialog.Title>GitHub 版本差异检查结果</Dialog.Title>
                    <Dialog.Description className="skill-detail-desc">
                      已只读核对 {githubDiffModal.checked}/{githubDiffModal.total} 个关联仓库，发现 {diffs.length} 项版本差异（未自动覆盖或推送）。请勾选或点击对应项执行同步：
                    </Dialog.Description>
                  </div>
                  <Dialog.Close className="icon-button dialog-close" aria-label="关闭差异列表" disabled={applyingBatchDiffs || anyRowBusy}>
                    <X size={18}/>
                  </Dialog.Close>

                  {githubDiffModal.failedCount > 0 && (
                    <div className="skills-error-banner" style={{ marginBottom: 10 }} role="alert">
                      <span>
                        另有 {githubDiffModal.failedCount} 个仓库连接或检查失败（{githubDiffModal.failedNames.slice(0, 3).join('、')}
                        {githubDiffModal.errors?.[0] ? `：${githubDiffModal.errors[0]}` : ''}）
                      </span>
                    </div>
                  )}

                  <div className="skill-gh-diff-toolbar">
                    <label className="skill-checkbox-row">
                      <input
                        type="checkbox"
                        checked={allSelected}
                        disabled={applyingBatchDiffs || anyRowBusy}
                        onChange={event => {
                          const checked = event.target.checked
                          const next = {}
                          if (checked) {
                            for (const d of diffs) next[d.id] = true
                          }
                          setSelectedDiffIds(next)
                        }}
                      />
                      <span>全选（已选 {selectedCount}/{diffs.length}）</span>
                    </label>
                  </div>

                  <ul className="skill-gh-diff-list">
                    {diffs.map(diff => {
                      const isRowBusy = Boolean(applyingDiffIds[diff.id])
                      const isChecked = Boolean(selectedDiffIds[diff.id])
                      const isPull = diff.direction === 'pull'
                      return (
                        <li key={diff.id} className="skill-gh-diff-item">
                          <label className="skill-gh-diff-check">
                            <input
                              type="checkbox"
                              checked={isChecked}
                              disabled={applyingBatchDiffs || isRowBusy}
                              onChange={event => {
                                const checked = event.target.checked
                                setSelectedDiffIds(prev => ({ ...prev, [diff.id]: checked }))
                              }}
                            />
                          </label>
                          <div className="skill-gh-diff-body">
                            <div className="skill-gh-diff-title">
                              <strong>{diff.name}</strong>
                              <span className={`skill-gh-dir-badge ${isPull ? 'is-pull' : 'is-push'}`}>
                                {isPull ? 'GitHub 有新版本可拉取' : '工作台版本尚未推送到 GitHub'}
                              </span>
                            </div>
                            <p className="skill-gh-diff-summary">{diff.summary}</p>
                            <code className="skill-gh-diff-repo">{diff.githubUrl}</code>
                          </div>
                          <div className="skill-gh-diff-actions">
                            {isPull ? (
                              <Button
                                type="button"
                                size="xs"
                                disabled={applyingBatchDiffs || isRowBusy}
                                onClick={() => void applySingleGithubDiff(diff, 'pull')}
                              >
                                {isRowBusy ? <RefreshCw size={12} className="is-spinning"/> : <ArrowDownToLine size={12}/>}
                                {isRowBusy ? '拉取中…' : '拉取更新'}
                              </Button>
                            ) : (
                              <>
                                <Button
                                  type="button"
                                  size="xs"
                                  disabled={applyingBatchDiffs || isRowBusy}
                                  onClick={() => void applySingleGithubDiff(diff, 'push')}
                                >
                                  {isRowBusy ? <RefreshCw size={12} className="is-spinning"/> : <ArrowUpFromLine size={12}/>}
                                  {isRowBusy ? '推送中…' : '推送到 GitHub'}
                                </Button>
                                {diff.canPull && (
                                  <Button
                                    type="button"
                                    size="xs"
                                    variant="ghost"
                                    disabled={applyingBatchDiffs || isRowBusy}
                                    onClick={() => void applySingleGithubDiff(diff, 'pull')}
                                    title="放弃工作台未推版本，改用 GitHub 远端版本覆盖"
                                  >
                                    拉取远端
                                  </Button>
                                )}
                              </>
                            )}
                          </div>
                        </li>
                      )
                    })}
                  </ul>

                  <div className="skill-dialog-foot">
                    <Button
                      type="button"
                      variant="outline"
                      disabled={applyingBatchDiffs || anyRowBusy}
                      onClick={() => setGithubDiffModal(null)}
                    >
                      关闭
                    </Button>
                    <Button
                      type="button"
                      disabled={applyingBatchDiffs || anyRowBusy || selectedCount === 0}
                      onClick={() => void applySelectedGithubDiffs()}
                    >
                      {applyingBatchDiffs && <RefreshCw size={14} className="is-spinning"/>}
                      {applyingBatchDiffs ? '正在执行…' : `执行已选操作 (${selectedCount})`}
                    </Button>
                  </div>
                </>
              )
            })()}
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
          <Dialog.Content {...dialogFocus} className="dialog-content skill-dialog-content skill-token-dialog" style={{ width: 'min(460px, calc(100vw - 24px))' }}>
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
