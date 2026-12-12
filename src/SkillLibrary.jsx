import React, { useEffect, useMemo, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import {
  ArrowUpRight, Blocks, Check, Clock, Copy, Download, FileCode2,
  FolderUp, GitBranch, Plus, RefreshCw, Search, Sparkles, Trash2, Upload, X,
} from 'lucide-react'
import { Card } from './components/ui/card.jsx'
import { Button } from './components/ui/button.jsx'
import { callNativeCli, hasNativeCliBridge } from './local-cli-bridge.js'
import './skills.css'

const IGNORED_PATH = /(^|\/)(\.git|node_modules|__pycache__|\.venv|venv|\.DS_Store|__MACOSX)(\/|$)/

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

async function buildClientZipBlob(fileEntries) {
  const encoder = new TextEncoder()
  const localParts = []
  const centralParts = []
  let offset = 0
  let count = 0

  for (const { path, file } of fileEntries) {
    const cleanPath = String(path || file.webkitRelativePath || file.name || '')
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
    if (!cleanPath || IGNORED_PATH.test(cleanPath)) continue

    const nameBytes = encoder.encode(cleanPath)
    const dataBytes = new Uint8Array(await file.arrayBuffer())
    const sum = crc32(dataBytes)

    const local = new Uint8Array(30)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(6, 0x0800, true)
    lv.setUint16(8, 0, true)
    lv.setUint16(10, 0, true)
    lv.setUint16(12, 0x5821, true)
    lv.setUint32(14, sum, true)
    lv.setUint32(18, dataBytes.byteLength, true)
    lv.setUint32(22, dataBytes.byteLength, true)
    lv.setUint16(26, nameBytes.byteLength, true)
    lv.setUint16(28, 0, true)

    const central = new Uint8Array(46)
    const cv = new DataView(central.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(8, 0x0800, true)
    cv.setUint16(10, 0, true)
    cv.setUint16(12, 0, true)
    cv.setUint16(14, 0x5821, true)
    cv.setUint32(16, sum, true)
    cv.setUint32(20, dataBytes.byteLength, true)
    cv.setUint32(24, dataBytes.byteLength, true)
    cv.setUint16(28, nameBytes.byteLength, true)
    cv.setUint32(42, offset, true)

    localParts.push(local, nameBytes, dataBytes)
    centralParts.push(central, nameBytes)
    offset += 30 + nameBytes.byteLength + dataBytes.byteLength
    count++
  }

  if (!count) throw new Error('未在所选目录中找到有效的 Skill 文件')

  const cdLength = centralParts.reduce((sum, part) => sum + part.byteLength, 0)
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, count, true)
  ev.setUint16(10, count, true)
  ev.setUint32(12, cdLength, true)
  ev.setUint32(16, offset, true)

  return new Blob([...localParts, ...centralParts, eocd], { type: 'application/zip' })
}

async function readDroppedEntries(dataTransfer) {
  const items = Array.from(dataTransfer?.items || [])
  const entries = items.map(item => item.webkitGetAsEntry?.()).filter(Boolean)
  if (!entries.length) {
    return Array.from(dataTransfer?.files || []).map(file => ({ path: file.webkitRelativePath || file.name, file }))
  }

  const collected = []
  async function walk(entry, prefix = '') {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (IGNORED_PATH.test(rel)) return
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
  return collected
}

function formatDateTime(iso) {
  if (!iso) return '—'
  const date = new Date(iso)
  if (!Number.isFinite(+date)) return '—'
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date).replace(/\//g, '-')
}

function formatBytes(bytes) {
  const n = Number(bytes || 0)
  if (!n) return '—'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

function shortRepoLabel(url) {
  return String(url || '').replace(/^https?:\/\/github\.com\//i, '').replace(/\/+$/, '')
}

async function generatePurposeViaLocalCli({ name, files, skillMarkdown }) {
  if (!hasNativeCliBridge() || !skillMarkdown || skillMarkdown.trim().length < 20) return ''
  const system = '你是团队 AI Skill 知识库管理员。请阅读上传的 SKILL.md 与文件列表，用 1—2 句清晰务实的中文概括该 Skill 的核心用途与适用场景（50—140 字）。只输出纯文字说明本身，不要加标题、引号或多余寒暄。'
  const prompt = `Skill 名称：${name}\n包含文件（共 ${files.length} 个）：${files.slice(0, 25).join(', ')}\n\nSKILL.md 内容：\n${skillMarkdown.slice(0, 8000)}`
  for (const provider of ['codex-cli', 'antigravity-cli']) {
    try {
      const res = await callNativeCli({ op: 'chat', provider, system, prompt, model: 'default' }, 45000)
      const text = String(res?.reply || '').replace(/^["'「『]|["'」』]$/g, '').replace(/\s+/g, ' ').trim()
      if (text.length >= 12) return text.slice(0, 500)
    } catch {}
  }
  return ''
}

export default function SkillLibrary({ refreshAuth }) {
  const [items, setItems] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('all')

  const [modal, setModal] = useState(null) // { kind: 'create' | 'update', skill?: object }
  const [sourceMode, setSourceMode] = useState('upload') // 'upload' | 'github'
  const [staged, setStaged] = useState(null)
  const [uploadingPkg, setUploadingPkg] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [nameInput, setNameInput] = useState('')
  const [descInput, setDescInput] = useState('')
  const [githubInput, setGithubInput] = useState('')
  const [refreshAiDesc, setRefreshAiDesc] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [submitStatus, setSubmitStatus] = useState('')
  const [formError, setFormError] = useState('')

  const [detailSkill, setDetailSkill] = useState(null)
  const [copiedDoc, setCopiedDoc] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState(null)
  const [deleting, setDeleting] = useState(false)

  const fileInputRef = useRef(null)
  const folderInputRef = useRef(null)

  async function loadSkills() {
    try {
      const res = await fetch('/api/workbench?skills=1')
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) {
        await refreshAuth?.()
        return
      }
      if (!res.ok) throw new Error(json.error || '暂时无法读取 Skill 列表')
      setItems(Array.isArray(json.items) ? json.items : [])
      setError('')
    } catch (err) {
      setError(err.message)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    const sync = () => { if (!document.hidden) loadSkills() }
    loadSkills()
    const timer = setInterval(sync, 12000)
    addEventListener('focus', sync)
    document.addEventListener('visibilitychange', sync)
    return () => {
      clearInterval(timer)
      removeEventListener('focus', sync)
      document.removeEventListener('visibilitychange', sync)
    }
  }, [])

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase()
    return items.filter(skill => {
      if (filter === 'builtin' && !skill.builtin) return false
      if (filter === 'custom' && skill.builtin) return false
      if (!q) return true
      return [skill.name, skill.slug, skill.description, skill.githubUrl, skill.uploadedBy?.name]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .includes(q)
    })
  }, [items, query, filter])

  function openCreateModal() {
    setModal({ kind: 'create' })
    setSourceMode('upload')
    setStaged(null)
    setNameInput('')
    setDescInput('')
    setGithubInput('')
    setRefreshAiDesc(false)
    setFormError('')
    setSubmitStatus('')
  }

  function openUpdateModal(skill) {
    setModal({ kind: 'update', skill })
    setSourceMode('upload')
    setStaged(null)
    setNameInput(skill.name || '')
    setDescInput(skill.description || '')
    setGithubInput(skill.githubUrl || '')
    setRefreshAiDesc(false)
    setFormError('')
    setSubmitStatus('')
  }

  function closeModal() {
    if (submitting || uploadingPkg) return
    setModal(null)
    setStaged(null)
    setFormError('')
    setSubmitStatus('')
  }

  async function stageLocalSelection(fileEntries, hintLabel = '') {
    if (!fileEntries.length) return
    setUploadingPkg(true)
    setFormError('')
    try {
      let uploadBlob
      let uploadName = hintLabel
      if (fileEntries.length === 1 && /\.(zip|skill|md)$/i.test(fileEntries[0].file.name) && !fileEntries[0].file.webkitRelativePath) {
        uploadBlob = fileEntries[0].file
        uploadName = fileEntries[0].file.name
      } else {
        const firstPath = fileEntries[0].path || fileEntries[0].file.webkitRelativePath || fileEntries[0].file.name
        const rootFolder = firstPath.includes('/') ? firstPath.split('/')[0] : firstPath.replace(/\.[^.]+$/, '')
        uploadName = (rootFolder || 'skill') + '.zip'
        uploadBlob = await buildClientZipBlob(fileEntries)
      }

      if (uploadBlob.size > 80 * 1024 * 1024) {
        throw new Error('Skill 包体积不能超过 80 MB')
      }

      const res = await fetch(`/api/workbench?skillPackage=1&name=${encodeURIComponent(uploadName)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: uploadBlob,
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) await refreshAuth?.()
      if (!res.ok) throw new Error(json.error || '上传 Skill 文件失败')

      setStaged({ ...json, label: uploadName })
      if (modal?.kind === 'create' && !nameInput.trim() && json.detectedName) {
        setNameInput(json.detectedName)
      }
    } catch (err) {
      setFormError(err.message)
    } finally {
      setUploadingPkg(false)
      if (fileInputRef.current) fileInputRef.current.value = ''
      if (folderInputRef.current) folderInputRef.current.value = ''
    }
  }

  async function handleSubmit(event) {
    event.preventDefault()
    if (!modal || submitting || uploadingPkg) return
    const isUpdate = modal.kind === 'update'
    const useGithub = sourceMode === 'github'

    if (useGithub && !githubInput.trim()) {
      setFormError('请填写 GitHub 仓库地址（例如 https://github.com/huangbai-AI/huangbai-script）')
      return
    }
    if (!useGithub && !isUpdate && !staged?.packageToken) {
      setFormError('请先选择要上传的 Skill 文件夹或 .zip / SKILL.md 文件')
      return
    }
    if (!useGithub && isUpdate && !staged?.packageToken && !nameInput.trim() && !descInput.trim() && !refreshAiDesc) {
      setFormError('请上传新的 Skill 文件，或切换到「读取 GitHub 仓库」进行更新')
      return
    }

    setSubmitting(true)
    setFormError('')
    try {
      const trimmedDesc = isUpdate && refreshAiDesc ? '' : descInput.trim()
      let clientAiDescription = ''

      if (!trimmedDesc && !useGithub && staged?.skillMarkdown && hasNativeCliBridge()) {
        setSubmitStatus('AI 正在读取 Skill 并分析用途…')
        clientAiDescription = await generatePurposeViaLocalCli({
          name: nameInput.trim() || staged.detectedName || 'Skill',
          files: staged.files || [],
          skillMarkdown: staged.skillMarkdown,
        })
      }

      setSubmitStatus(
        useGithub
          ? '正在读取 GitHub 仓库并同步更新…'
          : !trimmedDesc
            ? 'AI 正在读取 Skill 并保存用途说明…'
            : '正在保存 Skill…'
      )

      const payload = {
        ...(isUpdate ? { id: modal.skill.id } : {}),
        name: nameInput.trim(),
        description: trimmedDesc,
        clientAiDescription,
        refreshDescription: Boolean(isUpdate && refreshAiDesc),
        ...(useGithub
          ? { githubUrl: githubInput.trim(), syncGithub: true }
          : {
              packageToken: staged?.packageToken || '',
              ...(githubInput.trim() ? { githubUrl: githubInput.trim() } : {}),
            }),
      }

      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'skills.save', input: payload }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) await refreshAuth?.()
      if (!res.ok) throw new Error(json.error || '保存 Skill 失败')

      if (Array.isArray(json.items)) setItems(json.items)
      else await loadSkills()
      setModal(null)
      setStaged(null)
    } catch (err) {
      setFormError(err.message)
    } finally {
      setSubmitting(false)
      setSubmitStatus('')
    }
  }

  async function confirmDelete() {
    if (!deleteTarget || deleting) return
    setDeleting(true)
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'skills.delete', input: { id: deleteTarget.id, name: deleteTarget.name } }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) await refreshAuth?.()
      if (!res.ok) throw new Error(json.error || '删除 Skill 失败')
      if (Array.isArray(json.items)) setItems(json.items)
      else setItems(current => current.filter(item => item.id !== deleteTarget.id))
      if (detailSkill?.id === deleteTarget.id) setDetailSkill(null)
      setDeleteTarget(null)
    } catch (err) {
      setError(err.message)
      setDeleteTarget(null)
    } finally {
      setDeleting(false)
    }
  }

  async function copySkillMarkdown(text) {
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      setCopiedDoc(true)
      setTimeout(() => setCopiedDoc(false), 1800)
    } catch {}
  }

  const builtinCount = items.filter(item => item.builtin).length
  const customCount = items.length - builtinCount

  return (
    <div className="skills-workspace">
      <Card className="panel skills-toolbar-card">
        <div className="skills-toolbar-left">
          <label className="skills-search">
            <Search size={16}/>
            <input
              aria-label="搜索 Skill"
              placeholder="搜索 Skill 名称、标识或用途说明…"
              value={query}
              onChange={event => setQuery(event.target.value)}
            />
            {query && (
              <button type="button" className="icon-button small" aria-label="清空搜索" onClick={() => setQuery('')}>
                <X size={14}/>
              </button>
            )}
          </label>
          <div className="skills-filter-tabs" role="tablist" aria-label="Skill 分类筛选">
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'all'}
              className={'skills-filter-tab' + (filter === 'all' ? ' is-active' : '')}
              onClick={() => setFilter('all')}
            >
              全部 ({items.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'builtin'}
              className={'skills-filter-tab' + (filter === 'builtin' ? ' is-active' : '')}
              onClick={() => setFilter('builtin')}
            >
              团队内置 ({builtinCount})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'custom'}
              className={'skills-filter-tab' + (filter === 'custom' ? ' is-active' : '')}
              onClick={() => setFilter('custom')}
            >
              成员上传 ({customCount})
            </button>
          </div>
        </div>
        <div className="skills-toolbar-right">
          <Button onClick={openCreateModal}>
            <Plus size={16}/>上传 Skill
          </Button>
        </div>
      </Card>

      {error && (
        <div className="skills-error-banner" role="alert">
          <span>{error}</span>
          <Button size="xs" variant="outline" onClick={loadSkills}>重试</Button>
        </div>
      )}

      {loading ? (
        <Card className="panel empty">正在读取团队 Skill…</Card>
      ) : filteredItems.length === 0 ? (
        <Card className="panel empty">
          <Blocks size={26}/>
          <p>{items.length === 0 ? '还没有上传任何 Skill，点击右上角「上传 Skill」添加第一个团队技能。' : '当前筛选下没有匹配的 Skill'}</p>
        </Card>
      ) : (
        <div className="skills-list">
          {filteredItems.map(skill => (
            <Card className="panel skill-card" key={skill.id}>
              <div className="skill-card-main">
                <div className="skill-card-head">
                  <span className="skill-card-icon" aria-hidden="true"><Blocks size={16}/></span>
                  <h2 className="skill-card-title">{skill.name}</h2>
                  <code className="skill-slug-chip">{skill.slug}</code>
                  {skill.builtin && <span className="skill-tag is-builtin">团队内置</span>}
                  {skill.descriptionSource === 'ai' && (
                    <span className="skill-tag is-ai"><Sparkles size={11}/>AI 自动解析</span>
                  )}
                </div>

                <p className="skill-description">{skill.description || '暂无用途说明'}</p>

                <div className="skill-meta-row">
                  <span className="skill-meta-item">
                    <Clock size={13}/>
                    <span>上传时间：<strong>{formatDateTime(skill.createdAt)}</strong></span>
                  </span>
                  <span className="skill-meta-item">
                    <RefreshCw size={12.5}/>
                    <span>更新时间：<strong>{formatDateTime(skill.updatedAt)}</strong></span>
                  </span>
                  <span className="skill-meta-item">
                    <FileCode2 size={13}/>
                    <span>{skill.fileCount || 1} 个文件 · {formatBytes(skill.packageSize)}</span>
                  </span>
                  {skill.githubUrl && (
                    <a
                      className="skill-repo-link"
                      href={skill.githubUrl}
                      target="_blank"
                      rel="noreferrer"
                      title={skill.githubUrl}
                    >
                      <GitBranch size={13}/>
                      <span>{shortRepoLabel(skill.githubUrl)}{skill.githubCommit ? ` @${skill.githubCommit}` : ''}</span>
                      <ArrowUpRight size={12}/>
                    </a>
                  )}
                  <span className="skill-sub-links">
                    <button type="button" className="skill-text-action" onClick={() => setDetailSkill(skill)}>
                      查看详情
                    </button>
                    <a
                      className="skill-text-action"
                      href={`/api/workbench?skillDownload=${encodeURIComponent(skill.id)}`}
                      download={`${skill.slug || 'skill'}.zip`}
                    >
                      <Download size={12.5}/>下载包
                    </a>
                  </span>
                </div>
              </div>

              <div className="skill-card-actions">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => openUpdateModal(skill)}
                  aria-label={`更新「${skill.name}」`}
                >
                  <RefreshCw size={14}/>更新
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="skill-delete-btn"
                  onClick={() => setDeleteTarget(skill)}
                  aria-label={`删除「${skill.name}」`}
                >
                  <Trash2 size={14}/>删除
                </Button>
              </div>
            </Card>
          ))}
        </div>
      )}

      {/* Upload & Update Dialog */}
      <Dialog.Root open={Boolean(modal)} onOpenChange={open => { if (!open) closeModal() }}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay"/>
          <Dialog.Content className="dialog-content skill-dialog-content">
            <div className="dialog-head">
              <Dialog.Title>
                {modal?.kind === 'update' ? `更新 Skill · ${modal.skill?.name}` : '上传团队 Skill'}
              </Dialog.Title>
              <Dialog.Description>
                {modal?.kind === 'update'
                  ? '支持重新上传本地 Skill 文件夹 / 压缩包，或直接读取 GitHub 仓库同步最新版本。'
                  : '上传 Skill 文件夹或 .zip / SKILL.md 文件，未填写用途说明时将由 AI 自动读取分析。'}
              </Dialog.Description>
            </div>
            <Dialog.Close className="icon-button dialog-close" aria-label="关闭窗口" disabled={submitting || uploadingPkg}>
              <X size={18}/>
            </Dialog.Close>

            <form onSubmit={handleSubmit}>
              <div className="skill-mode-switch" role="tablist" aria-label="Skill 来源方式">
                <button
                  type="button"
                  role="tab"
                  aria-selected={sourceMode === 'upload'}
                  className={'skill-mode-btn' + (sourceMode === 'upload' ? ' is-active' : '')}
                  onClick={() => { setSourceMode('upload'); setFormError('') }}
                >
                  <Upload size={14}/>
                  {modal?.kind === 'update' ? '重新上传' : '本地上传'}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={sourceMode === 'github'}
                  className={'skill-mode-btn' + (sourceMode === 'github' ? ' is-active' : '')}
                  onClick={() => { setSourceMode('github'); setFormError('') }}
                >
                  <GitBranch size={14}/>
                  {modal?.kind === 'update' ? '读取 GitHub 仓库' : '从 GitHub 导入'}
                </button>
              </div>

              {sourceMode === 'upload' ? (
                <div
                  className={'skill-dropzone' + (dragging ? ' is-dragging' : '')}
                  onDragOver={event => { event.preventDefault(); setDragging(true) }}
                  onDragLeave={() => setDragging(false)}
                  onDrop={async event => {
                    event.preventDefault()
                    setDragging(false)
                    const entries = await readDroppedEntries(event.dataTransfer)
                    await stageLocalSelection(entries)
                  }}
                >
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".zip,.skill,.md,application/zip,text/markdown"
                    hidden
                    onChange={event => {
                      const files = Array.from(event.target.files || []).map(file => ({ path: file.name, file }))
                      stageLocalSelection(files)
                    }}
                  />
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
                      stageLocalSelection(files)
                    }}
                  />

                  {staged ? (
                    <div className="skill-staged-summary">
                      <div className="skill-staged-info">
                        <strong>{staged.detectedName || staged.label}</strong>
                        <small>{staged.fileCount} 个文件 · {formatBytes(staged.packageSize)} · 标识 {staged.detectedSlug}</small>
                      </div>
                      <Button type="button" variant="ghost" size="xs" onClick={() => setStaged(null)}>
                        重新选择
                      </Button>
                    </div>
                  ) : (
                    <>
                      <p className="skill-dropzone-title">
                        {uploadingPkg ? '正在解析上传的 Skill 包…' : '拖拽 Skill 文件夹或压缩包到这里'}
                      </p>
                      <p className="skill-dropzone-hint">支持整个 Skill 文件夹、.zip / .skill 压缩包或单个 SKILL.md 文件</p>
                    </>
                  )}

                  <div className="skill-pick-buttons">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={uploadingPkg || submitting}
                      onClick={() => folderInputRef.current?.click()}
                    >
                      <FolderUp size={14}/>选择 Skill 文件夹
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={uploadingPkg || submitting}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <Upload size={14}/>选择 .zip / SKILL.md
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="skill-field">
                  <label className="skill-field-label" htmlFor="skill-github-url">
                    <span>GitHub 仓库地址</span>
                    <span className="skill-field-hint">支持仓库主页或子目录链接</span>
                  </label>
                  <input
                    id="skill-github-url"
                    type="url"
                    placeholder="https://github.com/huangbai-AI/huangbai-script"
                    value={githubInput}
                    onChange={event => setGithubInput(event.target.value)}
                  />
                </div>
              )}

              <div className="skill-form-fields">
                <div className="skill-field">
                  <label className="skill-field-label" htmlFor="skill-name-input">
                    <span>Skill 名称</span>
                    <span className="skill-field-hint">选填，留空自动从 SKILL.md 提取</span>
                  </label>
                  <input
                    id="skill-name-input"
                    type="text"
                    placeholder={staged?.detectedName || '例如：黄白写稿'}
                    value={nameInput}
                    onChange={event => setNameInput(event.target.value)}
                  />
                </div>

                {sourceMode === 'upload' && (
                  <div className="skill-field">
                    <label className="skill-field-label" htmlFor="skill-repo-optional">
                      <span>关联 GitHub 仓库</span>
                      <span className="skill-field-hint">选填，绑定后支持一键从仓库拉取更新</span>
                    </label>
                    <input
                      id="skill-repo-optional"
                      type="url"
                      placeholder="https://github.com/owner/repo"
                      value={githubInput}
                      onChange={event => setGithubInput(event.target.value)}
                    />
                  </div>
                )}

                <div className="skill-field">
                  <label className="skill-field-label" htmlFor="skill-desc-input">
                    <span>用途说明</span>
                    <span className="skill-field-hint">选填，不填则由 AI 自动读取分析</span>
                  </label>
                  <textarea
                    id="skill-desc-input"
                    placeholder="可填写该 Skill 的用途与适用场景；若留空，AI 会自动读取 SKILL.md 并分析生成用途说明。"
                    value={descInput}
                    disabled={modal?.kind === 'update' && refreshAiDesc}
                    onChange={event => setDescInput(event.target.value)}
                  />
                  {modal?.kind === 'update' ? (
                    <label className="skill-checkbox-row">
                      <input
                        type="checkbox"
                        checked={refreshAiDesc}
                        onChange={event => setRefreshAiDesc(event.target.checked)}
                      />
                      <span>让 AI 根据最新 Skill 内容重新生成用途说明</span>
                    </label>
                  ) : (
                    <p className="skill-ai-tip">
                      <Sparkles size={13}/>
                      <span>留空直接提交即可，系统会自动读取该 Skill 的指令文件并总结用途。</span>
                    </p>
                  )}
                </div>
              </div>

              {formError && <div className="skills-error-banner" style={{ marginTop: 12 }} role="alert">{formError}</div>}

              <div className="skill-dialog-foot">
                <Button type="button" variant="outline" onClick={closeModal} disabled={submitting || uploadingPkg}>
                  取消
                </Button>
                <Button type="submit" disabled={submitting || uploadingPkg}>
                  {submitting
                    ? (submitStatus || '处理中…')
                    : modal?.kind === 'update'
                      ? (sourceMode === 'github' ? '读取仓库并更新' : '确认更新')
                      : (sourceMode === 'github' ? '读取仓库并导入' : '上传并保存')}
                </Button>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Detail Preview Dialog */}
      <Dialog.Root open={Boolean(detailSkill)} onOpenChange={open => { if (!open) setDetailSkill(null) }}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay"/>
          <Dialog.Content className="dialog-content skill-detail-dialog">
            {detailSkill && (
              <>
                <div className="dialog-head">
                  <Dialog.Title>{detailSkill.name}</Dialog.Title>
                  <Dialog.Description>{detailSkill.description}</Dialog.Description>
                </div>
                <Dialog.Close className="icon-button dialog-close" aria-label="关闭详情">
                  <X size={18}/>
                </Dialog.Close>

                <div className="skill-detail-meta">
                  <span>标识：<code>{detailSkill.slug}</code></span>
                  <span>上传时间：{formatDateTime(detailSkill.createdAt)}</span>
                  <span>更新时间：{formatDateTime(detailSkill.updatedAt)}</span>
                  <span>大小：{detailSkill.fileCount || 1} 个文件 · {formatBytes(detailSkill.packageSize)}</span>
                </div>

                {Array.isArray(detailSkill.files) && detailSkill.files.length > 0 && (
                  <div className="skill-files-box">
                    {detailSkill.files.slice(0, 30).map(file => (
                      <span className="skill-file-pill" key={file}>{file}</span>
                    ))}
                    {detailSkill.fileCount > 30 && (
                      <span className="skill-file-pill">…共 {detailSkill.fileCount} 个文件</span>
                    )}
                  </div>
                )}

                {detailSkill.skillMarkdown && (
                  <div className="skill-markdown-box">
                    <div className="skill-markdown-head">
                      <span>SKILL.md</span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => copySkillMarkdown(detailSkill.skillMarkdown)}
                      >
                        {copiedDoc ? <><Check size={13}/>已复制</> : <><Copy size={13}/>复制全文</>}
                      </Button>
                    </div>
                    <pre className="skill-markdown-pre">{detailSkill.skillMarkdown}</pre>
                  </div>
                )}

                <div className="skill-dialog-foot">
                  {detailSkill.githubUrl && (
                    <Button asChild variant="outline" size="sm">
                      <a href={detailSkill.githubUrl} target="_blank" rel="noreferrer">
                        <GitBranch size={14}/>打开 GitHub 仓库
                      </a>
                    </Button>
                  )}
                  <Button asChild size="sm">
                    <a
                      href={`/api/workbench?skillDownload=${encodeURIComponent(detailSkill.id)}`}
                      download={`${detailSkill.slug || 'skill'}.zip`}
                    >
                      <Download size={14}/>下载完整安装包 (.zip)
                    </a>
                  </Button>
                </div>
              </>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Delete Confirm Dialog */}
      <Dialog.Root open={Boolean(deleteTarget)} onOpenChange={open => { if (!open && !deleting) setDeleteTarget(null) }}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay"/>
          <Dialog.Content className="dialog-content" style={{ width: 'min(420px, calc(100vw - 24px))' }}>
            <div className="dialog-head">
              <Dialog.Title>确认删除 Skill</Dialog.Title>
              <Dialog.Description>
                确定要删除「{deleteTarget?.name}」吗？删除后团队成员将无法在工作台中查看或下载该 Skill。
              </Dialog.Description>
            </div>
            <Dialog.Close className="icon-button dialog-close" aria-label="取消删除" disabled={deleting}>
              <X size={18}/>
            </Dialog.Close>
            <div className="skill-dialog-foot">
              <Button type="button" variant="outline" onClick={() => setDeleteTarget(null)} disabled={deleting}>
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
    </div>
  )
}
