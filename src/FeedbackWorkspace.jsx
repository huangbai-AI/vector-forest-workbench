import { Picker } from './components/ui/Picker.jsx'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Check, ChevronDown, ImagePlus, MessageSquare, MessageSquarePlus, Search, Send, Trash2, Upload, X,
} from 'lucide-react'
import { Card } from './components/ui/card.jsx'
import { Button } from './components/ui/button.jsx'
import { useAccount, usePageState } from './Account.jsx'
import { watchRefresh } from './background-refresh.js'
import { isUserSuperAdmin } from './modules.js'
import './feedback.css'

const FEEDBACK_STATUSES = ['待处理', '处理中', '已解决', '暂不处理']
const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp'])
const MAX_IMAGES = 4
const MAX_IMAGE_BYTES = 10 * 1024 * 1024

function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(new Error('无法读取所选截图'))
    reader.readAsDataURL(file)
  })
}

function formatFeedbackTime(iso) {
  if (!iso) return ''
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return ''
  return new Date(ms).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function statusClass(status) {
  if (status === '已解决') return 'is-resolved'
  if (status === '处理中') return 'is-progress'
  if (status === '暂不处理') return 'is-closed'
  return 'is-open'
}

function typeClass(type) {
  if (type === '问题报错') return 'is-bug'
  if (type === '体验优化') return 'is-opt'
  if (type === '功能建议') return 'is-feat'
  return 'is-other'
}

function itemSummary(item, maxLen = 28) {
  const text = (item?.title || item?.detail || '').trim().split(/\r?\n/)[0] || '该条反馈'
  return text.length > maxLen ? `${text.slice(0, maxLen)}…` : text
}

function hasSeparateLegacyTitle(item) {
  const title = (item?.title || '').trim()
  const detail = (item?.detail || '').trim()
  if (!title || !detail) return false
  if (title === detail) return false
  const plainPrefix = title.endsWith('…') ? title.slice(0, -1) : title
  const firstLine = detail.split(/\r?\n/).map(s => s.trim()).find(Boolean) || ''
  if (plainPrefix && firstLine.startsWith(plainPrefix)) return false
  return true
}

export default function FeedbackWorkspace({ refreshAuth }) {
  const { user } = useAccount()
  const isSuper = isUserSuperAdmin(user)
  const [snapshot, setSnapshot, refreshOnShow] = usePageState('feedback', null)
  const items = snapshot?.items || []
  const [loading, setLoading] = useState(!snapshot)
  useEffect(() => {
    if (snapshot !== null) setLoading(false)
  }, [snapshot])

  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const readVersion = useRef(0)

  // 极简提交表单：仅保留问题描述 + 附带截图
  const [detail, setDetail] = useState('')
  const [files, setFiles] = useState([]) // [{ id, file, previewUrl, name }]
  const filesRef = useRef(files)
  filesRef.current = files
  const [submitting, setSubmitting] = useState(false)
  const [dragActive, setDragActive] = useState(false)
  const fileInputRef = useRef(null)

  // 列表筛选与交互
  const [statusFilter, setStatusFilter] = useState('all')
  const [onlyMine, setOnlyMine] = useState(false)
  const [query, setQuery] = useState('')
  const [openReplyId, setOpenReplyId] = useState('')
  const [replyDrafts, setReplyDrafts] = useState({})
  const [busyItemId, setBusyItemId] = useState('')
  const [confirmDeleteId, setConfirmDeleteId] = useState('')
  const [previewImg, setPreviewImg] = useState(null)

  useEffect(() => {
    return () => {
      for (const f of filesRef.current) {
        if (f.previewUrl) URL.revokeObjectURL(f.previewUrl)
      }
    }
  }, [])

  useEffect(() => {
    if (!previewImg) return
    const onKeyDown = e => {
      if (e.key === 'Escape') setPreviewImg(null)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [previewImg])

  function applyItems(nextPayload) {
    readVersion.current++
    setSnapshot({
      revision: Number(nextPayload?.revision) || 0,
      items: Array.isArray(nextPayload?.items) ? nextPayload.items : [],
    })
    setLoading(false)
  }

  async function load() {
    const version = ++readVersion.current
    try {
      const res = await fetch('/api/workbench?feedback=1')
      const json = await res.json().catch(() => ({}))
      if (version !== readVersion.current) return
      if (res.status === 401) await refreshAuth?.()
      if (!res.ok) throw new Error(json.error || '无法读取问题反馈列表')
      setSnapshot({
        revision: Number(json?.revision) || 0,
        items: Array.isArray(json?.items) ? json.items : [],
      })
      setError('')
    } catch (err) {
      if (version === readVersion.current) setError(err?.message || '读取失败')
    } finally {
      if (version === readVersion.current) setLoading(false)
    }
  }

  useEffect(() => {
    refreshOnShow(load)
    const stop = watchRefresh(load, 15000)
    return () => {
      readVersion.current++
      stop()
    }
  }, [])

  function addImageFiles(rawFileList) {
    const list = Array.from(rawFileList || []).filter(Boolean)
    if (!list.length) return
    setError('')
    setFiles(prev => {
      const next = [...prev]
      for (const file of list) {
        if (next.length >= MAX_IMAGES) {
          setError(`每次最多上传 ${MAX_IMAGES} 张截图`)
          break
        }
        if (!ALLOWED_MIME.has(file.type)) {
          setError('截图仅支持 JPG、PNG 或 WebP 格式')
          continue
        }
        if (file.size <= 0 || file.size > MAX_IMAGE_BYTES) {
          setError('单张截图大小需在 10 MB 以内')
          continue
        }
        next.push({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          file,
          name: file.name || '粘贴截图.png',
          previewUrl: URL.createObjectURL(file),
        })
      }
      return next
    })
  }

  function removePendingFile(fileId) {
    setFiles(prev => {
      const found = prev.find(item => item.id === fileId)
      if (found?.previewUrl) URL.revokeObjectURL(found.previewUrl)
      return prev.filter(item => item.id !== fileId)
    })
  }

  function handlePaste(event) {
    const itemsList = event.clipboardData?.items
    if (!itemsList) return
    const pastedImages = []
    for (const item of itemsList) {
      if (item.kind === 'file' && ALLOWED_MIME.has(item.type)) {
        const f = item.getAsFile()
        if (f) pastedImages.push(f)
      }
    }
    if (pastedImages.length > 0) {
      event.preventDefault()
      addImageFiles(pastedImages)
    }
  }

  async function submitFeedback(e) {
    e.preventDefault()
    if (submitting) return
    if (!detail.trim()) {
      setError('请填写问题描述')
      return
    }
    setSubmitting(true)
    setError('')
    setNotice('')
    try {
      const attachments = []
      for (const entry of files) {
        attachments.push({
          name: entry.name,
          dataUrl: await readAsDataUrl(entry.file),
        })
      }
      const res = await fetch('/api/workbench?feedbackSubmit=1', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          detail: detail.trim(),
          attachments,
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) await refreshAuth?.()
      if (!res.ok) throw new Error(json.error || '提交失败，请重试')
      applyItems(json)
      for (const f of files) {
        if (f.previewUrl) URL.revokeObjectURL(f.previewUrl)
      }
      setFiles([])
      setDetail('')
      setNotice('问题反馈已提交')
    } catch (err) {
      setError(err?.message || '提交失败，请重试')
    } finally {
      setSubmitting(false)
    }
  }

  async function changeStatus(item, nextStatus) {
    if (!isSuper || busyItemId || item.status === nextStatus) return
    setBusyItemId(item.id)
    setError('')
    setNotice('')
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'feedback.status',
          input: { id: item.id, status: nextStatus },
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || '更新状态失败')
      applyItems(json)
      setNotice(`已将「${itemSummary(item, 20)}」标记为${nextStatus}`)
    } catch (err) {
      setError(err?.message || '更新状态失败')
    } finally {
      setBusyItemId('')
    }
  }

  async function submitReply(item) {
    const text = (replyDrafts[item.id] || '').trim()
    if (!text || busyItemId) return
    setBusyItemId(item.id)
    setError('')
    setNotice('')
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'feedback.reply',
          input: { id: item.id, text },
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || '回复失败')
      applyItems(json)
      setReplyDrafts(prev => ({ ...prev, [item.id]: '' }))
      setOpenReplyId(item.id)
    } catch (err) {
      setError(err?.message || '回复失败')
    } finally {
      setBusyItemId('')
    }
  }

  async function removeItem(item) {
    if (busyItemId) return
    setBusyItemId(item.id)
    setError('')
    setNotice('')
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'feedback.delete',
          input: { id: item.id, title: item.title || itemSummary(item) },
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || '删除失败')
      applyItems(json)
      setConfirmDeleteId('')
      setNotice('已删除该条问题反馈')
    } catch (err) {
      setError(err?.message || '删除失败')
    } finally {
      setBusyItemId('')
    }
  }

  const matchingItems = useMemo(() => {
    const q = query.trim().toLowerCase()
    return items.filter(it => {
      if (onlyMine && it.submitter?.id !== user?.id) return false
      if (q) {
        const hay = `${it.detail || ''} ${it.title || ''} ${it.moduleLabel || ''} ${it.type || ''} ${it.submitter?.name || ''}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [items, onlyMine, query, user?.id])

  const stats = useMemo(() => {
    const counts = { all: matchingItems.length, 待处理: 0, 处理中: 0, 已解决: 0, 暂不处理: 0 }
    for (const it of matchingItems) {
      if (it.status in counts) counts[it.status]++
    }
    return counts
  }, [matchingItems])

  const filteredItems = statusFilter === 'all' ? matchingItems : matchingItems.filter(it => it.status === statusFilter)

  return (
    <section className="feedback-workspace">
      {error && <p className="feedback-alert is-error" role="alert">{error}</p>}
      {notice && (
        <div className="feedback-alert is-notice" role="status">
          <span><Check size={14}/>{notice}</span>
          <button type="button" aria-label="关闭提示" onClick={() => setNotice('')}><X size={13}/></button>
        </div>
      )}

      <div className="feedback-grid">
        {/* 左侧：极简提交表单 */}
        <Card className="panel feedback-form-card">
          <div className="feedback-card-head">
            <span className="feedback-card-title">
              <MessageSquarePlus size={16}/>
              <h2>提交反馈</h2>
            </span>
          </div>

          <form className="feedback-form" onSubmit={submitFeedback} onPaste={handlePaste}>
            <label className="feedback-field">
              <span>问题描述（支持直接 Ctrl/⌘+V 粘贴截图）</span>
              <textarea
                required
                rows={5}
                maxLength={3000}
                value={detail}
                onChange={e => setDetail(e.target.value)}
                placeholder="写下遇到的问题或建议，也可以直接按粘贴键附带截图…"
              />
            </label>

            <div className="feedback-field">
              <span>附带截图（选填，最多 {MAX_IMAGES} 张）</span>
              <div
                className={'feedback-dropzone' + (dragActive ? ' is-drag' : '')}
                onDragOver={e => { e.preventDefault(); setDragActive(true) }}
                onDragLeave={() => setDragActive(false)}
                onDrop={e => {
                  e.preventDefault()
                  setDragActive(false)
                  addImageFiles(e.dataTransfer?.files)
                }}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  multiple
                  hidden
                  onChange={e => {
                    addImageFiles(e.target.files)
                    e.target.value = ''
                  }}
                />
                <button
                  type="button"
                  className="feedback-upload-trigger"
                  disabled={files.length >= MAX_IMAGES}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Upload size={14}/>
                  <span>{files.length >= MAX_IMAGES ? '已达截图上限' : '选择图片 / 拖入 / 粘贴截图'}</span>
                </button>
                {files.length > 0 && (
                  <div className="feedback-pending-thumbs">
                    {files.map(entry => (
                      <div key={entry.id} className="feedback-pending-thumb">
                        <img src={entry.previewUrl} alt={entry.name}/>
                        <button
                          type="button"
                          aria-label={`移除截图 ${entry.name}`}
                          onClick={() => removePendingFile(entry.id)}
                        >
                          <X size={11}/>
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <Button type="submit" disabled={submitting || !detail.trim()}>
              <Send size={14}/>
              <span>{submitting ? '正在提交…' : '提交反馈'}</span>
            </Button>
          </form>
        </Card>

        {/* 右侧：反馈列表与跟进 */}
        <Card className="panel feedback-list-card">
          <div className="feedback-card-title"><MessageSquare size={16}/><h2>反馈记录</h2></div>
          <div className="feedback-stats-bar" role="group" aria-label="按处理状态筛选">
            {['all', ...FEEDBACK_STATUSES].map(key => (
              <button key={key} type="button" aria-pressed={statusFilter === key}
                onClick={() => setStatusFilter(key)}>
                {key === 'all' ? '全部' : key}
                <span className="numeric">{stats[key]}</span>
              </button>
            ))}
          </div>
          <div className="feedback-list-toolbar">
            <div className="feedback-search-box">
              <Search size={14}/>
              <input
                aria-label="搜索反馈" value={query}
                onChange={e => setQuery(e.target.value)}
                placeholder="搜索问题描述或提交人…"
              />
              {query && (
                <button type="button" aria-label="清空搜索" onClick={() => setQuery('')}><X size={13}/></button>
              )}
            </div>
            <div className="feedback-filter-actions">
              <div className="tabs feedback-scope-tabs">
                <button type="button" className={!onlyMine ? 'active' : ''} aria-pressed={!onlyMine} onClick={() => setOnlyMine(false)}>全部成员</button>
                <button type="button" className={onlyMine ? 'active' : ''} aria-pressed={onlyMine} onClick={() => setOnlyMine(true)}>只看我提的</button>
              </div>
            </div>
          </div>

          {loading ? (
            <div className="feedback-empty">正在读取反馈记录…</div>
          ) : filteredItems.length === 0 ? (
            <div className="feedback-empty">
              <ImagePlus size={22}/>
              <strong>{items.length === 0 ? '还没有问题反馈' : '没有符合筛选条件的反馈'}</strong>
              {items.length > 0 && <Button type="button" variant="outline" onClick={() => {
                setStatusFilter('all')
                setOnlyMine(false)
                setQuery('')
              }}>清空筛选</Button>}
            </div>
          ) : (
            <div className="feedback-list">
              {filteredItems.map(item => {
                const canDelete = isSuper || (user?.id && item.submitter?.id === user.id)
                const replyOpen = openReplyId === item.id
                const replies = Array.isArray(item.replies) ? item.replies : []
                const isBusy = busyItemId === item.id
                const showLegacyTitle = hasSeparateLegacyTitle(item)
                const labelForAria = itemSummary(item, 24)
                return (
                  <article key={item.id} className="feedback-item">
                    <div className="feedback-item-top">
                      <div className="feedback-item-badges">
                        <span className={'feedback-status-pill ' + statusClass(item.status)}>{item.status}</span>
                        {item.type && <span className={'feedback-badge ' + typeClass(item.type)}>{item.type}</span>}
                        {item.priority === '紧急' && <span className="feedback-badge is-urgent">紧急</span>}
                        {item.moduleLabel && <span className="feedback-module-tag">{item.moduleLabel}</span>}
                      </div>
                      <div className="feedback-item-controls">
                        {isSuper && (
                          <span className="feedback-select-wrap is-compact">
                            <Picker
                              aria-label={`更新「${labelForAria}」的处理状态`}
                              className="feedback-status-select"
                              value={item.status}
                              disabled={isBusy}
                              onChange={e => changeStatus(item, e.target.value)}
                            >
                              {FEEDBACK_STATUSES.map(st => (
                                <option key={st} value={st}>{st}</option>
                              ))}
                            </Picker>
                            <ChevronDown size={13} className="feedback-select-chevron" aria-hidden="true"/>
                          </span>
                        )}
                        {canDelete && (
                          confirmDeleteId === item.id ? (
                            <span className="feedback-confirm-del">
                              <Button type="button" size="xs" variant="destructive" disabled={isBusy} onClick={() => removeItem(item)}>确认删除</Button>
                              <Button type="button" size="xs" variant="ghost" disabled={isBusy} onClick={() => setConfirmDeleteId('')}>取消</Button>
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="icon-button feedback-del-btn"
                              aria-label={`删除反馈 ${labelForAria}`}
                              disabled={isBusy}
                              onClick={() => setConfirmDeleteId(item.id)}
                            >
                              <Trash2 size={14}/>
                            </button>
                          )
                        )}
                      </div>
                    </div>

                    {showLegacyTitle ? (
                      <>
                        <h3 className="feedback-item-title">{item.title}</h3>
                        <p className="feedback-item-detail">{item.detail}</p>
                      </>
                    ) : (
                      <p className="feedback-item-body">{item.detail || item.title}</p>
                    )}

                    {Array.isArray(item.attachments) && item.attachments.length > 0 && (
                      <div className="feedback-item-attachments">
                        {item.attachments.map(att => (
                          <button
                            key={att.id}
                            type="button"
                            className="feedback-att-thumb"
                            onClick={() => setPreviewImg(att)}
                            title="点击查看大图"
                          >
                            <img src={att.url} alt={att.name || '反馈截图'} loading="lazy"/>
                          </button>
                        ))}
                      </div>
                    )}

                    <div className="feedback-item-foot">
                      <span className="feedback-item-meta numeric">
                        <strong>{item.submitter?.name || '成员'}</strong>
                        <span>提交于 {formatFeedbackTime(item.createdAt)}</span>
                        {item.updatedBy?.name && item.status !== '待处理' && (
                          <span>· {item.updatedBy.name} 标为{item.status}</span>
                        )}
                      </span>
                      <button
                        type="button"
                        className="feedback-reply-toggle"
                        onClick={() => setOpenReplyId(cur => (cur === item.id ? '' : item.id))}
                      >
                        <MessageSquare size={13}/>
                        <span>{replies.length > 0 ? `跟进回复 (${replies.length})` : '回复'}</span>
                      </button>
                    </div>

                    {(replyOpen || replies.length > 0) && (
                      <div className="feedback-replies-box">
                        {replies.map(rep => (
                          <div key={rep.id} className="feedback-reply-row">
                            <div className="feedback-reply-head">
                              <strong>{rep.author?.name || '成员'}</strong>
                              {rep.author?.isSuperAdmin && <span className="feedback-admin-tag">超级管理员</span>}
                              <time className="numeric">{formatFeedbackTime(rep.createdAt)}</time>
                            </div>
                            <p>{rep.text}</p>
                          </div>
                        ))}
                        {replyOpen && (
                          <div className="feedback-reply-composer">
                            <input
                              value={replyDrafts[item.id] || ''}
                              maxLength={1500}
                              placeholder="写下补充说明或处理进展…"
                              onChange={e => setReplyDrafts(prev => ({ ...prev, [item.id]: e.target.value }))}
                              onKeyDown={e => {
                                if (e.key === 'Enter' && !e.shiftKey) {
                                  e.preventDefault()
                                  void submitReply(item)
                                }
                              }}
                            />
                            <Button
                              type="button"
                              size="xs"
                              disabled={isBusy || !(replyDrafts[item.id] || '').trim()}
                              onClick={() => submitReply(item)}
                            >
                              发送
                            </Button>
                          </div>
                        )}
                      </div>
                    )}
                  </article>
                )
              })}
            </div>
          )}
        </Card>
      </div>

      {previewImg && typeof document !== 'undefined' && createPortal(
        <div className="feedback-lightbox" role="dialog" aria-modal="true" aria-label="截图预览" onClick={() => setPreviewImg(null)}>
          <button type="button" className="feedback-lightbox-close" aria-label="关闭预览" onClick={() => setPreviewImg(null)}>
            <X size={20}/>
          </button>
          <img src={previewImg.url} alt={previewImg.name || '截图'} onClick={e => e.stopPropagation()}/>
        </div>,
        document.body,
      )}
    </section>
  )
}
