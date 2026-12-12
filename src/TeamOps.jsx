import React, { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowUpRight, Check, Clock, Copy, Download, FileText, ImagePlus, Receipt, Trash2, Upload, X } from 'lucide-react'
import { Card } from './components/ui/card.jsx'
import { Button } from './components/ui/button.jsx'
import { todayDate } from './model.js'
import './team-ops.css'

const COMPANY_NAME = '杭州向量森林科技有限公司'
const TAX_ID = '91330108MAKE6X4C23'
const REPORT_TYPES = [
  '工作日加班',
  '周末加班',
  '法定节假日加班',
  '调休',
  '事假',
  '病假',
  '年假',
  '其他休假',
]

function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(new Error('无法读取所选文件'))
    reader.readAsDataURL(file)
  })
}

function calcHours(startDate, startTime, endDate, endTime) {
  if (!startDate || !startTime || !endDate || !endTime) return ''
  const s = Date.parse(`${startDate}T${startTime}:00`)
  const e = Date.parse(`${endDate}T${endTime}:00`)
  if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return ''
  return String(Math.round(((e - s) / 3600000) * 100) / 100)
}

function useOpsData(refreshAuth) {
  const [data, setData] = useState({ expenses: [], attendance: [] })
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  async function load() {
    try {
      const res = await fetch('/api/workbench?ops=1')
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) await refreshAuth?.()
      if (!res.ok) throw new Error(json.error || '无法读取记录')
      setData({ expenses: json.expenses || [], attendance: json.attendance || [] })
      setError('')
    } catch (err) {
      setError(err.message)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    const sync = () => { if (!document.hidden) load() }
    load()
    const timer = setInterval(sync, 12000)
    addEventListener('focus', sync)
    document.addEventListener('visibilitychange', sync)
    return () => {
      clearInterval(timer)
      removeEventListener('focus', sync)
      document.removeEventListener('visibilitychange', sync)
    }
  }, [])
  return { data, setData, loading, error, setError, reload: load }
}

export function ExpensesWorkspace({ members = [], refreshAuth }) {
  const { data, setData, loading, error, setError } = useOpsData(refreshAuth)
  const [mode, setMode] = useState('invoice')
  const [item, setItem] = useState('')
  const [purpose, setPurpose] = useState('')
  const [amount, setAmount] = useState('')
  const [date, setDate] = useState(() => todayDate())
  const [file, setFile] = useState(null)
  const [preview, setPreview] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [copiedKey, setCopiedKey] = useState('')
  const [statusFilter, setStatusFilter] = useState('all')
  const [memberFilter, setMemberFilter] = useState('')
  const [previewModal, setPreviewModal] = useState(null)
  const fileInput = useRef(null)

  useEffect(() => {
    if (!file || !file.type.startsWith('image/')) { setPreview(''); return }
    const url = URL.createObjectURL(file)
    setPreview(url)
    return () => URL.revokeObjectURL(url)
  }, [file])

  function pickFile(f) {
    if (!f) return
    const allowed = mode === 'invoice'
      ? ['image/jpeg', 'image/png', 'image/webp', 'application/pdf']
      : ['image/jpeg', 'image/png', 'image/webp']
    if (!allowed.includes(f.type)) {
      setError(mode === 'invoice' ? '发票仅支持 PDF、JPG、PNG 或 WebP 格式' : '交易截图仅支持 JPG、PNG 或 WebP 格式')
      return
    }
    if (f.size > 10 * 1024 * 1024) {
      setError('附件大小不能超过 10 MB')
      return
    }
    setError('')
    setFile(f)
  }

  async function copyText(key, text) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
      } else {
        const ta = document.createElement('textarea')
        ta.value = text
        ta.style.cssText = 'position:fixed;left:-9999px;top:0'
        document.body.appendChild(ta)
        ta.select()
        if (!document.execCommand('copy')) throw new Error('copy failed')
        document.body.removeChild(ta)
      }
      setCopiedKey(key)
      setTimeout(() => setCopiedKey(k => k === key ? '' : k), 1600)
    } catch {
      setError('无法访问剪贴板，请手动选中复制')
    }
  }

  async function submitExpense(e) {
    e.preventDefault()
    if (submitting) return
    setError('')
    if (!item.trim()) { setError('请填写报销物品名称'); return }
    if (!purpose.trim()) { setError('请填写用途说明'); return }
    if (!file) { setError(mode === 'invoice' ? '请先上传发票' : '请先上传交易截图'); return }
    setSubmitting(true)
    try {
      const fileDataUrl = await readAsDataUrl(file)
      const res = await fetch('/api/workbench?opsExpense=1', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode, item: item.trim(), purpose: purpose.trim(), amount, date, fileDataUrl, fileName: file.name }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) await refreshAuth?.()
      if (!res.ok) throw new Error(json.error || '提交报销失败')
      setData({ expenses: json.expenses || [], attendance: json.attendance || [] })
      setItem('')
      setPurpose('')
      setAmount('')
      setFile(null)
    } catch (err) {
      setError(err.message)
    } finally {
      setSubmitting(false)
    }
  }

  async function changeStatus(id, status) {
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'ops.expense.status', input: { id, status } }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || '更新状态失败')
      setData({ expenses: json.expenses || [], attendance: json.attendance || [] })
    } catch (err) { setError(err.message) }
  }

  async function removeExpense(id) {
    if (!confirm('确定删除这条报销记录？')) return
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'ops.expense.delete', input: { id } }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || '删除失败')
      setData({ expenses: json.expenses || [], attendance: json.attendance || [] })
    } catch (err) { setError(err.message) }
  }

  const filtered = useMemo(() => (data.expenses || []).filter(entry =>
    (statusFilter === 'all' || entry.status === statusFilter) &&
    (!memberFilter || entry.submitter?.name === memberFilter)
  ), [data.expenses, statusFilter, memberFilter])

  const pendingTotal = useMemo(() => filtered.filter(e => e.status === '待报销').reduce((s, e) => s + (Number(e.amount) || 0), 0), [filtered])
  const doneTotal = useMemo(() => filtered.filter(e => e.status === '已报销').reduce((s, e) => s + (Number(e.amount) || 0), 0), [filtered])

  return <div className="ops-layout">
    <Card className="panel ops-form-panel">
      <div className="panel-head">
        <div><h2>提交报销</h2><p>支持有发票和无发票两种报销方式</p></div>
        <Button type="button" size="xs" variant="outline" onClick={() => copyText('all', `企业名称：${COMPANY_NAME}\n纳税人识别号：${TAX_ID}`)}>
          {copiedKey === 'all' ? <Check size={13}/> : <Copy size={13}/>}
          {copiedKey === 'all' ? '已复制发票抬头' : '一键复制发票抬头'}
        </Button>
      </div>
      <form className="ops-form" onSubmit={submitExpense}>
        <div className="tabs ops-mode-tabs" role="tablist" aria-label="报销类型">
          <button type="button" className={mode === 'invoice' ? 'active' : ''} aria-pressed={mode === 'invoice'} onClick={() => { setMode('invoice'); setFile(null); setError('') }}>有发票</button>
          <button type="button" className={mode === 'no-invoice' ? 'active' : ''} aria-pressed={mode === 'no-invoice'} onClick={() => { setMode('no-invoice'); setFile(null); setError('') }}>没发票</button>
        </div>

        <div className="ops-upload-field">
          <span className="ops-label">{mode === 'invoice' ? '上传发票（PDF 或图片）*' : '上传交易截图 *'}</span>
          <input ref={fileInput} type="file" className="sr-only"
            accept={mode === 'invoice' ? 'application/pdf,image/jpeg,image/png,image/webp' : 'image/jpeg,image/png,image/webp'}
            onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) pickFile(f) }}/>
          <div className={'ops-dropzone' + (file ? ' has-file' : '')}
            onClick={() => fileInput.current?.click()}
            onDragOver={e => e.preventDefault()}
            onDrop={e => { e.preventDefault(); const f = e.dataTransfer?.files?.[0]; if (f) pickFile(f) }}>
            {file ? <div className="ops-file-preview" onClick={e => e.stopPropagation()}>
              {preview ? <img src={preview} alt="附件预览"/> : <span className="ops-pdf-icon"><FileText size={24}/></span>}
              <div className="ops-file-meta">
                <strong>{file.name}</strong>
                <small>{(file.size / 1024).toFixed(0)} KB</small>
              </div>
              <Button type="button" size="icon-sm" variant="ghost" aria-label="移除附件" onClick={() => setFile(null)}><X size={15}/></Button>
            </div> : <>
              {mode === 'invoice' ? <Upload size={20}/> : <ImagePlus size={20}/>}
              <span>{mode === 'invoice' ? '点击或拖拽上传发票（PDF / JPG / PNG）' : '点击或拖拽上传交易截图（JPG / PNG）'}</span>
              <small>单个文件不超过 10 MB</small>
            </>}
          </div>
        </div>

        <label className="ops-field">
          <span>物品名称 *</span>
          <input value={item} maxLength={120} placeholder="例如：镜头滤镜 / 麦克风防风毛套 / 会员订阅" onChange={e => setItem(e.target.value)} required/>
        </label>

        <label className="ops-field">
          <span>用途说明 *</span>
          <textarea rows={3} maxLength={1000} value={purpose} placeholder="简述购买原因、用于哪个项目或拍摄场景…" onChange={e => setPurpose(e.target.value)} required/>
        </label>

        <div className="ops-row-2">
          <label className="ops-field">
            <span>报销金额（元，选填）</span>
            <input type="number" step="0.01" min="0" value={amount} placeholder="0.00" onChange={e => setAmount(e.target.value)}/>
          </label>
          <label className="ops-field">
            <span>消费日期</span>
            <input type="date" value={date} onChange={e => setDate(e.target.value)}/>
          </label>
        </div>

        {error && <p className="form-error" role="alert">{error}</p>}
        <Button type="submit" disabled={submitting}><Receipt size={15}/>{submitting ? '提交中…' : '提交报销'}</Button>
      </form>
    </Card>

    <Card className="panel ops-list-panel">
      <div className="panel-head">
        <div>
          <h2>报销记录 <span className="count-tag">{filtered.length}</span></h2>
          <p>待报销 ¥{pendingTotal.toFixed(2)} · 已报销 ¥{doneTotal.toFixed(2)}</p>
        </div>
      </div>
      <div className="ops-filters">
        <div className="tabs">
          {[['all', '全部'], ['待报销', '待报销'], ['已报销', '已报销']].map(([k, label]) => (
            <button key={k} type="button" className={statusFilter === k ? 'active' : ''} onClick={() => setStatusFilter(k)}>{label}</button>
          ))}
        </div>
        <select aria-label="按成员筛选" value={memberFilter} onChange={e => setMemberFilter(e.target.value)}>
          <option value="">全部成员</option>
          {members.map(m => <option key={m.id} value={m.name}>{m.name}</option>)}
        </select>
      </div>
      <div className="ops-list">
        {loading ? <div className="empty">正在读取报销记录…</div> : filtered.length === 0 ? <div className="empty"><Receipt size={24}/><p>暂无报销记录</p></div> : filtered.map(entry => (
          <div key={entry.id} className={'ops-item' + (entry.status === '已报销' ? ' is-done' : '')}>
            <div className="ops-item-top">
              <div className="ops-item-who">
                <span className="avatar">{(entry.submitter?.name || '成员').slice(-2)}</span>
                <span className="ops-tag">{entry.mode === 'invoice' ? '有发票' : '没发票'}</span>
                <span className={'ops-status ' + (entry.status === '已报销' ? 'ok' : entry.status === '已驳回' ? 'err' : '')}>{entry.status}</span>
                <small>{entry.date}</small>
              </div>
              {entry.amount != null && <strong className="ops-amount numeric">¥{Number(entry.amount).toFixed(2)}</strong>}
            </div>
            <div className="ops-item-body">
              <strong>{entry.item}</strong>
              <p>{entry.purpose}</p>
            </div>
            <div className="ops-item-foot">
              {entry.attachment?.url && (
                <button type="button" className="ops-attach-link" onClick={() => setPreviewModal(entry.attachment)}>
                  {entry.attachment.mime === 'application/pdf' ? <FileText size={13}/> : <ImagePlus size={13}/>}
                  查看{entry.attachment.mime === 'application/pdf' ? '发票 PDF' : entry.mode === 'invoice' ? '发票图片' : '交易截图'}
                </button>
              )}
              <div className="ops-item-actions">
                <button type="button" onClick={() => changeStatus(entry.id, entry.status === '已报销' ? '待报销' : '已报销')}>
                  <Check size={13}/>{entry.status === '已报销' ? '改为待报销' : '标记已报销'}
                </button>
                <button type="button" className="danger" onClick={() => removeExpense(entry.id)} title="删除"><Trash2 size={13}/></button>
              </div>
            </div>
          </div>
        ))}
      </div>
    </Card>

    {previewModal && <div className="ops-modal" onClick={() => setPreviewModal(null)}>
      <div className="ops-modal-box" onClick={e => e.stopPropagation()}>
        <div className="ops-modal-head">
          <strong>{previewModal.name}</strong>
          <div className="ops-modal-actions">
            <Button asChild size="xs" variant="outline"><a href={previewModal.url} target="_blank" rel="noopener noreferrer"><ArrowUpRight size={13}/>打开</a></Button>
            <Button asChild size="xs" variant="outline"><a href={previewModal.url} download={previewModal.name}><Download size={13}/>下载</a></Button>
            <Button type="button" size="icon-sm" variant="ghost" aria-label="关闭预览" onClick={() => setPreviewModal(null)}><X size={16}/></Button>
          </div>
        </div>
        {previewModal.mime === 'application/pdf'
          ? <iframe className="ops-pdf-frame" src={previewModal.url} title={previewModal.name}/>
          : <img src={previewModal.url} alt={previewModal.name}/>}
      </div>
    </div>}
  </div>
}

export function AttendanceWorkspace({ members = [], refreshAuth }) {
  const { data, setData, loading, error, setError } = useOpsData(refreshAuth)
  const [reportType, setReportType] = useState('')
  const [startDate, setStartDate] = useState(() => todayDate())
  const [startTime, setStartTime] = useState('19:00')
  const [endDate, setEndDate] = useState(() => todayDate())
  const [crossDay, setCrossDay] = useState(false)
  const [endTime, setEndTime] = useState('21:00')
  const [hours, setHours] = useState('2')
  const [hoursTouched, setHoursTouched] = useState(false)
  const [note, setNote] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [kindFilter, setKindFilter] = useState('all')
  const [memberFilter, setMemberFilter] = useState('')

  useEffect(() => {
    if (!crossDay) setEndDate(startDate)
  }, [startDate, crossDay])

  useEffect(() => {
    if (hoursTouched) return
    const auto = calcHours(startDate, startTime, crossDay ? endDate : startDate, endTime)
    if (auto) setHours(auto)
  }, [startDate, startTime, endDate, endTime, crossDay, hoursTouched])

  async function submitAttendance(e) {
    e.preventDefault()
    if (submitting) return
    setError('')
    const effectiveEndDate = crossDay ? endDate : startDate
    if (!reportType) { setError('请选择上报项目'); return }
    if (!startDate || !startTime || !endTime) { setError('请完整填写开始和结束时间'); return }
    if (!hours || Number(hours) <= 0) { setError('请填写大于 0 的实际时长（小时）'); return }
    setSubmitting(true)
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'ops.attendance.add',
          input: { reportType, startDate, startTime, endDate: effectiveEndDate, endTime, hours: Number(hours), note: note.trim() },
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) await refreshAuth?.()
      if (!res.ok) throw new Error(json.error || '提交失败')
      setData({ expenses: json.expenses || [], attendance: json.attendance || [] })
      setReportType('')
      setNote('')
      setHoursTouched(false)
    } catch (err) {
      setError(err.message)
    } finally {
      setSubmitting(false)
    }
  }

  async function changeStatus(id, status) {
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'ops.attendance.status', input: { id, status } }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || '更新失败')
      setData({ expenses: json.expenses || [], attendance: json.attendance || [] })
    } catch (err) { setError(err.message) }
  }

  async function removeAttendance(id) {
    if (!confirm('确定删除这条上报记录？')) return
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'ops.attendance.delete', input: { id } }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || '删除失败')
      setData({ expenses: json.expenses || [], attendance: json.attendance || [] })
    } catch (err) { setError(err.message) }
  }

  const filtered = useMemo(() => (data.attendance || []).filter(entry =>
    (kindFilter === 'all' || entry.kind === kindFilter) &&
    (!memberFilter || entry.submitter?.name === memberFilter)
  ), [data.attendance, kindFilter, memberFilter])

  const overtimeHours = useMemo(() => filtered.filter(e => e.kind === '加班').reduce((s, e) => s + (Number(e.hours) || 0), 0), [filtered])
  const leaveHours = useMemo(() => filtered.filter(e => e.kind === '休假').reduce((s, e) => s + (Number(e.hours) || 0), 0), [filtered])

  return <div className="ops-layout">
    <Card className="panel ops-form-panel">
      <div className="panel-head">
        <div>
          <h2>加班休假上报</h2>
          <p>每次填写一段加班或休假，按实际发生时间填报。时长按小时填写，跨月请分两次提交。</p>
        </div>
      </div>
      <form className="ops-form" onSubmit={submitAttendance}>
        <label className="ops-field">
          <span>上报项目 *</span>
          <select value={reportType} onChange={e => setReportType(e.target.value)} required>
            <option value="">请选择选项</option>
            {REPORT_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
          </select>
        </label>

        <div className="ops-field">
          <span>开始时间 *</span>
          <div className="ops-row-2">
            <input type="date" aria-label="开始日期" value={startDate} onChange={e => setStartDate(e.target.value)} required/>
            <input type="time" aria-label="开始时分" value={startTime} onChange={e => { setStartTime(e.target.value); setHoursTouched(false) }} required/>
          </div>
        </div>

        <div className="ops-field">
          <div className="ops-field-head">
            <span>结束时间 *</span>
            <label className="ops-inline-check">
              <input type="checkbox" checked={crossDay} onChange={e => setCrossDay(e.target.checked)}/>
              <span>跨天</span>
            </label>
          </div>
          <div className="ops-row-2">
            {crossDay ? (
              <input type="date" aria-label="结束日期" value={endDate} min={startDate} onChange={e => setEndDate(e.target.value)} required/>
            ) : (
              <input type="text" aria-label="结束日期（默认同开始日期）" value={startDate} readOnly className="ops-readonly-date" title="默认与开始时间同一天，勾选「跨天」可修改"/>
            )}
            <input type="time" aria-label="结束时分" value={endTime} onChange={e => { setEndTime(e.target.value); setHoursTouched(false) }} required/>
          </div>
        </div>

        <label className="ops-field">
          <span>实际时长（小时）*</span>
          <small className="ops-hint">填写扣除休息后的实际小时数，例如 1 小时 30 分钟填 1.5。</small>
          <input type="number" step="0.25" min="0.25" max="744" value={hours} placeholder="0.00"
            onChange={e => { setHours(e.target.value); setHoursTouched(true) }} required/>
        </label>

        <label className="ops-field">
          <span>备注</span>
          <textarea rows={3} maxLength={1000} value={note} placeholder="请输入内容" onChange={e => setNote(e.target.value)}/>
        </label>

        {error && <p className="form-error" role="alert">{error}</p>}
        <Button type="submit" disabled={submitting}><Check size={15}/>{submitting ? '提交中…' : '提交'}</Button>
      </form>
    </Card>

    <Card className="panel ops-list-panel">
      <div className="panel-head">
        <div>
          <h2>上报记录 <span className="count-tag">{filtered.length}</span></h2>
          <p>加班合计 {Math.round(overtimeHours * 100) / 100} 小时 · 休假合计 {Math.round(leaveHours * 100) / 100} 小时</p>
        </div>
      </div>
      <div className="ops-filters">
        <div className="tabs">
          {[['all', '全部'], ['加班', '加班'], ['休假', '休假']].map(([k, label]) => (
            <button key={k} type="button" className={kindFilter === k ? 'active' : ''} onClick={() => setKindFilter(k)}>{label}</button>
          ))}
        </div>
        <select aria-label="按成员筛选" value={memberFilter} onChange={e => setMemberFilter(e.target.value)}>
          <option value="">全部成员</option>
          {members.map(m => <option key={m.id} value={m.name}>{m.name}</option>)}
        </select>
      </div>
      <div className="ops-list">
        {loading ? <div className="empty">正在读取上报记录…</div> : filtered.length === 0 ? <div className="empty"><Clock size={24}/><p>暂无加班或休假记录</p></div> : filtered.map(entry => (
          <div key={entry.id} className={'ops-item' + (entry.status === '已通过' ? ' is-done' : '')}>
            <div className="ops-item-top">
              <div className="ops-item-who">
                <span className="avatar">{(entry.submitter?.name || '成员').slice(-2)}</span>
                <span className="ops-tag">{entry.reportType}</span>
                <span className={'ops-status ' + (entry.status === '已通过' ? 'ok' : entry.status === '已驳回' ? 'err' : '')}>{entry.status}</span>
              </div>
              <strong className="ops-amount numeric">{entry.hours} 小时</strong>
            </div>
            <div className="ops-item-body">
              <p className="ops-time-range numeric">
                {entry.startDate} {entry.startTime} ~ {entry.endDate === entry.startDate ? entry.endTime : `${entry.endDate} ${entry.endTime}`}
              </p>
              {entry.note && <p>{entry.note}</p>}
            </div>
            <div className="ops-item-foot">
              <small>{entry.createdAt?.slice(0, 10)}</small>
              <div className="ops-item-actions">
                <button type="button" onClick={() => changeStatus(entry.id, entry.status === '已通过' ? '待确认' : '已通过')}>
                  <Check size={13}/>{entry.status === '已通过' ? '取消通过' : '确认通过'}
                </button>
                <button type="button" className="danger" onClick={() => removeAttendance(entry.id)} title="删除"><Trash2 size={13}/></button>
              </div>
            </div>
          </div>
        ))}
      </div>
    </Card>
  </div>
}
