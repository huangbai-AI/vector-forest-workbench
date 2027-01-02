import { DateInput } from './components/ui/DateInput.jsx'
import { useConfirm } from './components/ui/confirm.jsx'
import { Picker } from './components/ui/Picker.jsx'
import { pageResult } from './page-data.js'
import { fileDrop, singleFile } from './FileDrop.jsx'
import { createPortal } from 'react-dom'
import { copyPlainText } from './clipboard.js'
import { usePageState } from './Account.jsx'
import { watchRefresh } from './background-refresh.js'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowUpRight, Check, Clock, Copy, Download, FileText, ImagePlus, Receipt, Trash2, Upload, X } from 'lucide-react'
import { Card } from './components/ui/card.jsx'
import { Button } from './components/ui/button.jsx'
import { MemberAvatar } from './components/MemberAvatar.jsx'
import { todayDate } from './model.js'
import { attendanceInterval } from '../team-ops-time.mjs'
import './team-ops.css'

const COMPANY_NAME = import.meta.env.VITE_INVOICE_NAME
const TAX_ID = import.meta.env.VITE_INVOICE_TAX_ID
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

const submissionDate = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
})

function useOpsData(refreshAuth, canManage) {
  const [records, setRecords, refreshOnShow] = usePageState('ops', null)
  const data = (canManage && records) || { expenses: [], attendance: [] }
  const [loading, setLoading] = useState(!records)
  useEffect(() => {
    if (records !== null) setLoading(false)
  }, [records])
  const [error, setError] = useState('')
  const [loadError, setLoadError] = useState('')
  const readVersion = useRef(0)

  function setData(records) {
    // 保存成功后，忽略尚未返回的旧轮询结果。
    readVersion.current++
    setRecords(records)
    setLoading(false)
    setLoadError('')
    setError('')
  }

  async function load() {
    const version = ++readVersion.current
    try {
      const res = await fetch('/api/workbench?ops=1')
      const json = await res.json().catch(() => ({}))
      if (version !== readVersion.current) return
      if (res.status === 401 || res.status === 403) await refreshAuth?.()
      if (!res.ok) throw new Error(json.error || '无法读取记录')
      setRecords(pageResult('ops', json))
      setLoadError('')
    } catch (err) {
      if (version === readVersion.current) setLoadError(err.message)
    } finally {
      if (version === readVersion.current) setLoading(false)
    }
  }

  useEffect(() => {
    if (!canManage) return
    refreshOnShow(load)
    const stop = watchRefresh(load, 12000)
    return () => {
      readVersion.current++
      stop()
    }
  }, [canManage])
  return { data, setData, loading, error: error || loadError, setError }
}

function ExpenseDownload({ fileId, disabled, children, size = 'xs' }) {
  const [checking, setChecking] = useState(false)
  const [error, setError] = useState('')

  async function download() {
    setChecking(true)
    setError('')
    const url = '/api/workbench?' + new URLSearchParams({ opsFile: fileId, download: '1' })
    try {
      // 先检查凭证是否齐全，避免把错误页当作 PDF 或 ZIP 保存下来。
      const res = await fetch(url, { method: 'HEAD' })
      if (res.status === 401) throw new Error('登录已过期，请重新登录')
      if (res.status === 403) throw new Error('没有报销下载权限')
      if (res.status === 404 || res.status === 409) throw new Error('凭证缺失或损坏，请核对原件')
      if (res.status === 413) throw new Error('超出 ZIP 容量，请逐笔下载')
      if (!res.ok || !res.headers.get('Content-Disposition')?.startsWith('attachment')) throw new Error('无法下载报销凭证')
      const link = document.createElement('a')
      link.href = url
      link.download = ''
      document.body.appendChild(link)
      link.click()
      link.remove()
    } catch (err) {
      setError(err.message)
    } finally {
      setChecking(false)
    }
  }

  return <div className="ops-download">
    <Button type="button" size={size} variant="outline" disabled={disabled || checking} onClick={download}>
      <Download size={14}/>{checking ? '正在核对…' : children}
    </Button>
    {error && <span role="alert">{error}</span>}
  </div>
}

export function ExpensesWorkspace({ members = [], refreshAuth, canManage, notify }) {
  const ask = useConfirm(canManage)
  const { data, setData, loading, error, setError } = useOpsData(refreshAuth, canManage)
  const [mode, setMode] = useState('invoice')
  const [item, setItem] = useState('')
  const [reason, setReason] = useState('')
  const [purpose, setPurpose] = useState('')
  const [amount, setAmount] = useState('')
  const [date, setDate] = useState(() => todayDate())
  const [receipts, setReceipts] = useState({})
  const file = receipts[mode]
  const setFile = value => setReceipts(current => ({ ...current, [mode]: value }))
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
    if (!f.size) {
      setError('附件为空，请重新上传')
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
      await copyPlainText(text)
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
        body: JSON.stringify({ mode, item: item.trim(), reason: reason.trim(), purpose: purpose.trim(), amount, date, fileDataUrl, fileName: file.name }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401 || res.status === 403) await refreshAuth?.()
      if (!res.ok) throw new Error(json.error || '提交报销失败')
      if (canManage) setData(pageResult('ops', json))
      notify('报销已提交')
      setStatusFilter('all')
      setMemberFilter('')
      setItem('')
      setReason('')
      setPurpose('')
      setAmount('')
      setReceipts({})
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
      setData(pageResult('ops', json))
    } catch (err) { setError(err.message) }
  }

  async function removeExpense({ id, submitter, item, date }) {
    if (!await ask({
      title: '删除报销记录？',
      description: `${submitter?.name || '成员'} · ${date} · ${item}`,
      action: '确认删除', destructive: true,
    })) return
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'ops.expense.delete', input: { id } }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || '删除失败')
      setData(pageResult('ops', json))
    } catch (err) { setError(err.message) }
  }

  const memberRecords = useMemo(() => (data.expenses || []).filter(entry =>
    !memberFilter || entry.submitter?.name === memberFilter
  ), [data.expenses, memberFilter])
  const filtered = statusFilter === 'all' ? memberRecords : memberRecords.filter(entry => entry.status === statusFilter)

  const pendingTotal = useMemo(() => memberRecords.filter(e => e.status === '待报销').reduce((s, e) => s + (Number(e.amount) || 0), 0), [memberRecords])
  const doneTotal = useMemo(() => memberRecords.filter(e => e.status === '已报销').reduce((s, e) => s + (Number(e.amount) || 0), 0), [memberRecords])

  return <div className="ops-layout">
    <Card className="panel ops-form-panel">
      <div className="panel-head">
        <h2>新建报销单</h2>
        {COMPANY_NAME && TAX_ID && <Button type="button" size="xs" variant="outline" onClick={() => copyText('all', `企业名称：${COMPANY_NAME}\n纳税人识别号：${TAX_ID}`)}>
          {copiedKey === 'all' ? <Check size={13}/> : <Copy size={13}/>}
          {copiedKey === 'all' ? '已复制发票抬头' : '复制发票抬头'}
        </Button>}
      </div>
      <form className="ops-form" onSubmit={submitExpense}>
        <div className="tabs ops-mode-tabs" role="tablist" aria-label="报销类型">
          <button type="button" disabled={submitting} className={mode === 'invoice' ? 'active' : ''} aria-pressed={mode === 'invoice'} onClick={() => { if (mode === 'invoice') return; setMode('invoice'); setError('') }}>有发票</button>
          <button type="button" disabled={submitting} className={mode === 'no-invoice' ? 'active' : ''} aria-pressed={mode === 'no-invoice'} onClick={() => { if (mode === 'no-invoice') return; setMode('no-invoice'); setError('') }}>无发票</button>
        </div>

        <div className="ops-upload-field">
          <span className="ops-label">{mode === 'invoice' ? '上传发票（PDF 或图片）*' : '上传交易截图 *'}</span>
          <input ref={fileInput} disabled={submitting} type="file" className="sr-only"
            accept={mode === 'invoice' ? 'application/pdf,image/jpeg,image/png,image/webp' : 'image/jpeg,image/png,image/webp'}
            onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) pickFile(f) }}/>
          <div className={'ops-dropzone' + (file ? ' has-file' : '')}
            onClick={() => fileInput.current?.click()}
            {...fileDrop(singleFile(pickFile, setError), submitting)}>
            {file ? <div className="ops-file-preview" onClick={e => e.stopPropagation()}>
              {preview ? <img src={preview} alt="附件预览"/> : <span className="ops-pdf-icon"><FileText size={24}/></span>}
              <div className="ops-file-meta">
                <strong>{file.name}</strong>
                <small>{(file.size / 1024).toFixed(0)} KB</small>
              </div>
              <Button type="button" size="icon-sm" variant="ghost" aria-label="移除附件" disabled={submitting} onClick={() => setFile(null)}><X size={15}/></Button>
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
          <textarea rows={3} maxLength={1000} value={purpose} placeholder="说明用于哪个项目或拍摄场景…" onChange={e => setPurpose(e.target.value)} required/>
        </label>

        <div className="ops-row-2">
          <label className="ops-field">
            <span>报销金额（元，选填）</span>
            <input type="number" step="0.01" min="0" max="10000000" value={amount} placeholder="0.00" onChange={e => setAmount(e.target.value)}/>
          </label>
          <label className="ops-field">
            <span>消费日期</span>
            <DateInput type="date" value={date} onChange={e => setDate(e.target.value)}/>
          </label>
        </div>

        <label className="ops-field">
          <span>购买原因（选填）</span>
          <input value={reason} maxLength={500} placeholder="例如：现有设备无法满足夜间拍摄需求" onChange={e => setReason(e.target.value)}/>
        </label>

        {error && <p className="form-error" role="alert">{error}</p>}
        <Button type="submit" disabled={submitting}><Receipt size={15}/>{submitting ? '提交中…' : '提交报销'}</Button>
      </form>
    </Card>

    {canManage && <Card className="panel ops-list-panel">
      <div className="panel-head">
        <div>
          <h2>报销记录 <span className="count-tag">{filtered.length}</span></h2>
          <p className="ops-summary"><span>待报销 <b>¥{pendingTotal.toFixed(2)}</b></span><span>已报销 <b>¥{doneTotal.toFixed(2)}</b></span></p>
        </div>
      </div>
      <div className="ops-export">
        <div>
          <strong>全员报销凭证与明细 · {data.expenses.length} 笔</strong>
          <p>含所有状态的发票和交易截图，不受下方筛选影响</p>
        </div>
        <ExpenseDownload fileId="all.zip" size="sm" disabled={!data.expenses.length}>一键下载 ZIP</ExpenseDownload>
      </div>
      <div className="ops-filters">
        <div className="tabs">
          {[['all', '全部'], ['待报销', '待报销'], ['已报销', '已报销'], ['已驳回', '已驳回']].map(([k, label]) => (
            <button key={k} type="button" aria-pressed={statusFilter === k} className={statusFilter === k ? 'active' : ''} onClick={() => setStatusFilter(k)}>{label}</button>
          ))}
        </div>
        <Picker aria-label="按成员筛选" value={memberFilter} onChange={e => setMemberFilter(e.target.value)}>
          <option value="">全部成员</option>
          {members.map(m => <option key={m.id} value={m.name}>{m.name}</option>)}
        </Picker>
      </div>
      <div className="ops-list">
        {loading ? <div className="empty">正在读取报销记录…</div> : filtered.length === 0 ? <div className="empty"><Receipt size={24}/><p>暂无报销记录</p></div> : filtered.map(entry => (
          <div key={entry.id} className={'ops-item' + (entry.status === '已报销' ? ' is-done' : '')}>
            <div className="ops-item-top">
              <div className="ops-item-who">
                <MemberAvatar name={entry.submitter?.name || '成员'}/>
                <span className="ops-tag">{entry.mode === 'invoice' ? '有发票' : '无发票'}</span>
                <span className={'ops-status ' + (entry.status === '已报销' ? 'ok' : entry.status === '已驳回' ? 'err' : '')}>{entry.status}</span>
                <small>{entry.date}</small>
              </div>
              {entry.amount != null && <strong className="ops-amount numeric">¥{Number(entry.amount).toFixed(2)}</strong>}
            </div>
            <div className="ops-item-body">
              <strong>{entry.item}</strong>
              {entry.reason && <p>购买原因　{entry.reason}</p>}
              <p>购买用途　{entry.purpose}</p>
            </div>
            <div className="ops-item-foot">
              {entry.attachment?.url && (
                <button type="button" className="ops-attach-link" onClick={() => setPreviewModal(entry.attachment)}>
                  {entry.attachment.mime === 'application/pdf' ? <FileText size={13}/> : <ImagePlus size={13}/>}
                  查看{entry.attachment.mime === 'application/pdf' ? '发票 PDF' : entry.mode === 'invoice' ? '发票图片' : '交易截图'}
                </button>
              )}
              {entry.attachment?.id && <ExpenseDownload fileId={entry.attachment.id}>
                {entry.mode === 'invoice' ? '下载发票' : '下载交易截图'}
              </ExpenseDownload>}
              <div className="ops-item-actions">
                <button type="button" onClick={() => changeStatus(entry.id, entry.status === '已报销' ? '待报销' : '已报销')}>
                  <Check size={13}/>{entry.status === '已报销' ? '改为待报销' : '标记已报销'}
                </button>
                <button type="button" className="danger" onClick={() => removeExpense(entry)} aria-label={`删除报销记录 · ${entry.item}`} title="删除"><Trash2 size={13}/></button>
              </div>
            </div>
          </div>
        ))}
      </div>
    </Card>}

    {canManage && previewModal && createPortal(<div className="ops-modal" onClick={() => setPreviewModal(null)}>
      <div className="ops-modal-box" onClick={e => e.stopPropagation()}>
        <div className="ops-modal-head">
          <strong>{previewModal.name}</strong>
          <div className="ops-modal-actions">
            <Button asChild size="xs" variant="outline"><a href={previewModal.url} target="_blank" rel="noopener noreferrer"><ArrowUpRight size={13}/>打开</a></Button>
            <ExpenseDownload fileId={previewModal.id}>下载</ExpenseDownload>
            <Button type="button" size="icon-sm" variant="ghost" aria-label="关闭预览" onClick={() => setPreviewModal(null)}><X size={16}/></Button>
          </div>
        </div>
        {previewModal.mime === 'application/pdf'
          ? <iframe className="ops-pdf-frame" src={previewModal.url} title={previewModal.name}/>
          : <img src={previewModal.url} alt={previewModal.name}/>}
      </div>
    </div>, document.body)}
  </div>
}

export function AttendanceWorkspace({ members = [], refreshAuth, canManage, notify }) {
  const ask = useConfirm(canManage)
  const { data, setData, loading, error, setError } = useOpsData(refreshAuth, canManage)
  const [reportType, setReportType] = useState('')
  const [startDate, setStartDate] = useState(() => todayDate())
  const [startTime, setStartTime] = useState('19:00')
  const [endDate, setEndDate] = useState(() => todayDate())
  const [crossDay, setCrossDay] = useState(false)
  const [endTime, setEndTime] = useState('21:00')
  const [manualHours, setManualHours] = useState(null)
  const [note, setNote] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [kindFilter, setKindFilter] = useState('all')
  const [memberFilter, setMemberFilter] = useState('')

  const effectiveEndDate = crossDay ? endDate : startDate
  const interval = attendanceInterval(startDate, startTime, effectiveEndDate, endTime)
  const hours = manualHours ?? interval.hours ?? ''
  const timeError = interval.error || (Number(hours) > interval.hours ? '实际时长不能超过起止时间的间隔' : '')

  async function submitAttendance(e) {
    e.preventDefault()
    if (submitting) return
    setError('')
    if (!reportType) { setError('请选择填报类型'); return }
    if (timeError) return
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
      if (res.status === 401 || res.status === 403) await refreshAuth?.()
      if (!res.ok) throw new Error(json.error || '提交失败')
      if (canManage) setData(pageResult('ops', json))
      notify('工时已提交')
      setKindFilter('all')
      setMemberFilter('')
      setReportType('')
      setNote('')
      setManualHours(null)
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
      setData(pageResult('ops', json))
    } catch (err) { setError(err.message) }
  }

  async function removeAttendance({ id, submitter, reportType, startDate, startTime }) {
    if (!await ask({
      title: '删除上报记录？',
      description: `${submitter?.name || '成员'} · ${reportType} · ${startDate} ${startTime}`,
      action: '确认删除', destructive: true,
    })) return
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'ops.attendance.delete', input: { id } }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || '删除失败')
      setData(pageResult('ops', json))
    } catch (err) { setError(err.message) }
  }

  const memberRecords = useMemo(() => (data.attendance || []).filter(entry =>
    !memberFilter || entry.submitter?.name === memberFilter
  ), [data.attendance, memberFilter])
  const filtered = kindFilter === 'all' ? memberRecords : memberRecords.filter(entry => entry.kind === kindFilter)

  const overtimeHours = useMemo(() => memberRecords.filter(e => e.kind === '加班').reduce((s, e) => s + (Number(e.hours) || 0), 0), [memberRecords])
  const leaveHours = useMemo(() => memberRecords.filter(e => e.kind === '休假').reduce((s, e) => s + (Number(e.hours) || 0), 0), [memberRecords])

  return <div className="ops-layout">
    <Card className="panel ops-form-panel">
      <div className="panel-head">
        <div>
          <h2>填报工时</h2>
          <p>每次填写一段加班或休假。跨月请分开提交。</p>
        </div>
      </div>
      <form className="ops-form" onSubmit={submitAttendance}>
        <label className="ops-field">
          <span>填报类型 *</span>
          <Picker value={reportType} onChange={e => setReportType(e.target.value)} required>
            <option value="">选择加班或休假类型</option>
            {REPORT_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
          </Picker>
        </label>

        <div className="ops-field">
          <div className="ops-field-head">
            <label htmlFor="attendance-start">{crossDay ? '开始日期' : '日期'} *</label>
            <label className="ops-inline-check">
              <input type="checkbox" checked={crossDay} onChange={e => { setCrossDay(e.target.checked); setEndDate(startDate) }}/>
              <span>跨天</span>
            </label>
          </div>
          <DateInput id="attendance-start" type="date" aria-label="开始日期" value={startDate} onChange={e => setStartDate(e.target.value)} required/>
        </div>
        {crossDay && <label className="ops-field">
          <span>结束日期 *</span>
          <DateInput type="date" aria-label="结束日期" value={endDate} min={startDate} onChange={e => setEndDate(e.target.value)} required/>
        </label>}
        <div className="ops-row-2 ops-time-row">
          <label className="ops-field">
            <span>开始时间 *</span>
            <DateInput type="time" aria-label="开始时分" value={startTime} onChange={e => setStartTime(e.target.value)} required/>
          </label>
          <label className="ops-field">
            <span>结束时间 *</span>
            <DateInput type="time" aria-label="结束时分" value={endTime} onChange={e => setEndTime(e.target.value)} required/>
          </label>
        </div>

        <div className="ops-field">
          <div className="ops-field-head">
            <label htmlFor="actual-hours">实际时长（小时）*</label>
            {!interval.error && <small className="ops-hint">时间跨度 {interval.hours} 小时</small>}
          </div>
          <div className="ops-hour-input">
            <input id="actual-hours" type="number" step="0.01" min="0.01" max="744" value={hours}
              aria-describedby="hours-hint" aria-invalid={!!timeError} placeholder="0.00"
              onChange={e => setManualHours(e.target.value)} required={!interval.error}/>
            {manualHours !== null && <Button type="button" variant="outline" disabled={submitting}
              onClick={() => setManualHours(null)}>恢复自动计算</Button>}
          </div>
          <small id="hours-hint" aria-live="polite" className={timeError ? 'form-error' : 'ops-hint'}>
            {timeError || (manualHours !== null ? '手动填写，调整时间后保留此值。' : '已按起止时间计算，可手动扣除休息时间。')}
          </small>
        </div>

        <label className="ops-field">
          <span>备注</span>
          <textarea rows={3} maxLength={1000} value={note} placeholder="请输入内容" onChange={e => setNote(e.target.value)}/>
        </label>

        {error && <p className="form-error" role="alert">{error}</p>}
        <Button type="submit" disabled={submitting || !!timeError}><Check size={15}/>{submitting ? '提交中…' : '提交'}</Button>
      </form>
    </Card>

    {canManage && <Card className="panel ops-list-panel">
      <div className="panel-head">
        <div>
          <h2>工时记录 <span className="count-tag">{filtered.length}</span></h2>
          <p className="ops-summary"><span>填报加班 <b>{Math.round(overtimeHours * 100) / 100}</b> 小时</span><span>填报休假 <b>{Math.round(leaveHours * 100) / 100}</b> 小时</span></p>
        </div>
      </div>
      <div className="ops-filters">
        <div className="tabs">
          {[['all', '全部'], ['加班', '加班'], ['休假', '休假']].map(([k, label]) => (
            <button key={k} type="button" aria-pressed={kindFilter === k} className={kindFilter === k ? 'active' : ''} onClick={() => setKindFilter(k)}>{label}</button>
          ))}
        </div>
        <Picker aria-label="按成员筛选" value={memberFilter} onChange={e => setMemberFilter(e.target.value)}>
          <option value="">全部成员</option>
          {members.map(m => <option key={m.id} value={m.name}>{m.name}</option>)}
        </Picker>
      </div>
      <div className="ops-list">
        {loading ? <div className="empty">正在读取上报记录…</div> : filtered.length === 0 ? <div className="empty"><Clock size={24}/><p>暂无加班或休假记录</p></div> : filtered.map(entry => (
          <div key={entry.id} className={'ops-item' + (entry.status === '已通过' ? ' is-done' : '')}>
            <div className="ops-item-top">
              <div className="ops-item-who">
                <MemberAvatar name={entry.submitter?.name || '成员'}/>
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
              <small>{entry.createdAt && Number.isFinite(Date.parse(entry.createdAt)) ? submissionDate.format(new Date(entry.createdAt)) : ''}</small>
              <div className="ops-item-actions">
                <button type="button" onClick={() => changeStatus(entry.id, entry.status === '已通过' ? '待确认' : '已通过')}>
                  <Check size={13}/>{entry.status === '已通过' ? '取消通过' : '确认通过'}
                </button>
                <button type="button" className="danger" onClick={() => removeAttendance(entry)} aria-label={`删除工时记录 · ${entry.reportType}`} title="删除"><Trash2 size={13}/></button>
              </div>
            </div>
          </div>
        ))}
      </div>
    </Card>}
  </div>
}
