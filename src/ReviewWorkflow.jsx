import { DateInput } from './components/ui/DateInput.jsx'
import { useConfirm } from './components/ui/confirm.jsx'
import { Picker } from './components/ui/Picker.jsx'
import React, { useState } from 'react'
import { AlertTriangle, CheckSquare, ChevronDown, Clock, RefreshCw, Send } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { periodName, todayDate } from './model.js'
import { formatCleanupCountdown, reviewStatusLabel } from './review-list.js'
import { isFinalReviewer } from './review-roles.js'
import { reviewChecks, roughKind } from './studio-model.js'
import './review-workflow.css'

const timestamp = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
})

function isAfternoonNow() {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai', hour: '2-digit', hour12: false,
  }).format(new Date())
  return Number(parts) >= 12
}

export function ReviewBadge({ review, selfReviews, openCommentCount }) {
  const status = review?.status
  const base = reviewStatusLabel({ review, selfReviews })
  const openTag = Number(openCommentCount) > 0 ? ` · 待改 ${openCommentCount}` : ''
  return <strong className="video-review-badge" data-status={status || 'unsubmitted'}>{base}{openTag}</strong>
}

const noChanges = '本轮检查无修改'

function SelfReviewForm({ round, busy, onCancel, onSave }) {
  const [note, setNote] = useState('')
  const [unchanged, setUnchanged] = useState(false)
  const result = unchanged ? noChanges : note.trim()
  return <form className="review-workflow-form" onSubmit={event => {
    event.preventDefault()
    if (result && !busy) onSave({ round, note: result })
  }}>
    <label>第 {round} 轮自审意见
      <textarea rows={2} maxLength={500} autoFocus value={note} disabled={busy || unchanged}
        placeholder="写下发现的问题和修改意见" onChange={event => setNote(event.target.value)}/>
    </label>
    <div className="review-workflow-form-foot">
      <label className="review-no-changes">
        <input type="checkbox" checked={unchanged} disabled={busy || Boolean(note.trim())}
          onChange={event => setUnchanged(event.target.checked)}/>
        {noChanges}
      </label>
      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onCancel}>取消</Button>
      <Button size="sm" disabled={busy || !result}>{busy ? '保存中…' : `完成第 ${round} 轮自审`}</Button>
    </div>
  </form>
}

export default function ReviewWorkflow({
  video,
  user,
  authorId,
  kind,
  latest,
  reworkOwner,
  members = [],
  defaultReworkOwnerId = '',
  openCommentCount = 0,
  commentsPending = false,
  previousReturn = null,
  pendingRoughWarning = '',
  onJumpRough,
  onAction,
  onRefresh,
  readOnlyArchived = false,
  hasVersionHistory = false,
}) {
  const ask = useConfirm(video?.id)
  const [form, setForm] = useState(null)
  const [checkedKeys, setCheckedKeys] = useState([])
  const [selectedDueDate, setSelectedDueDate] = useState('')
  const [selectedDuePeriod, setSelectedDuePeriod] = useState('pm')
  const [busy, setBusy] = useState(false)
  const [syncingFeishu, setSyncingFeishu] = useState(false)
  const [error, setError] = useState('')

  const review = video.review || video.reviewHistory
  const rework = review?.rework
  const selfReviews = video.selfReviews || []
  const isAuthor = Boolean(user?.id) && (!authorId || authorId === user.id)
  const draft = !readOnlyArchived && latest && (!review || review.status === 'superseded')
  const canSelfReview = draft && isAuthor && selfReviews.length < 2
  const canSubmit = draft && isAuthor && selfReviews.length >= 2
  const submitted = !readOnlyArchived && review?.status === 'submitted'
  const final = review?.phase === 'final'
  const canWithdraw = submitted && latest && isAuthor
  const canSendFinal = canWithdraw && !final
  const canDecide = submitted && final && isFinalReviewer(user)
  const submittedAt = review?.finalSubmittedAt || review?.submittedAt
  const selfItems = kind === roughKind ? reviewChecks.rough : reviewChecks.fine
  const decisionItems = kind === roughKind ? reviewChecks.roughDecision : reviewChecks.fineDecision
  const cleanupHint = !readOnlyArchived ? formatCleanupCountdown(video.cleanupAt) : ''

  const today = todayDate()
  const blockTodayAm = selectedDueDate === today && isAfternoonNow()

  const feishuEntries = Object.entries(review?.notifications || {})
  const hasFeishuFailed = feishuEntries.some(([, item]) => item?.state === 'failed')

  function open(next) {
    setError('')
    setCheckedKeys([])
    setSelectedDueDate('')
    setSelectedDuePeriod('pm')
    setForm(next)
  }

  function toggleCheck(key) {
    setCheckedKeys(current => current.includes(key) ? current.filter(item => item !== key) : [...current, key])
  }

  async function run(operation) {
    setBusy(true)
    setError('')
    try {
      await operation()
      setForm(null)
      setCheckedKeys([])
    } catch (failure) {
      setError(failure.message || '暂时无法保存，请重试')
    } finally {
      setBusy(false)
    }
  }

  async function retryFeishuSync() {
    if (syncingFeishu || busy) return
    setSyncingFeishu(true)
    setError('')
    try {
      await onAction('review.sync', {})
    } catch (failure) {
      setError(failure.message || '飞书补发失败，请检查服务端飞书配置')
    } finally {
      setSyncingFeishu(false)
    }
  }

  function submitWithChecks(event) {
    event.preventDefault()
    if (pendingRoughWarning) {
      setError(pendingRoughWarning)
      return
    }
    if (!selfItems.every(([key]) => checkedKeys.includes(key))) {
      setError('请完成提审自检项')
      return
    }
    run(() => onAction('review.submit', { submitter: user.name, selfChecks: checkedKeys, requireChecks: true }))
  }

  async function withdrawDirect() {
    if (!await ask({
      title: '撤回本次审核？',
      description: `将撤回「${video.name}」的审核申请。`,
      action: '撤回审核', destructive: true,
    })) return
    run(() => onAction('review.withdraw', {}))
  }

  async function approveWithChecks(event) {
    event.preventDefault()
    if (!decisionItems.every(([key]) => checkedKeys.includes(key))) {
      setError('请完成审核核对项')
      return
    }
    const values = new FormData(event.currentTarget)
    if (openCommentCount > 0) {
      if (!await ask({
        title: '直接通过审核？',
        description: `当前还有 ${openCommentCount} 条批注未标为「已修改」。`,
        action: '通过审核',
      })) return
    }
    const note = (values.get('approveNote') || '').toString().trim()
    run(() => onAction('review.decide', {
      decision: 'approved',
      reviewerChecks: checkedKeys,
      requireChecks: true,
      ...(note ? { reason: note } : {}),
    }))
  }

  function saveReturn(event) {
    event.preventDefault()
    const values = new FormData(event.currentTarget)
    const input = { decision: 'changes_requested' }
    input.reason = (values.get('reason') || '').toString().trim()
    if (!input.reason) {
      setError('请填写退回原因')
      return
    }
    const reworkOwnerId = (values.get('reworkOwnerId') || '').toString().trim()
    if (reworkOwnerId) input.reworkOwnerId = reworkOwnerId
    if (selectedDueDate) {
      const finalPeriod = blockTodayAm ? 'pm' : selectedDuePeriod
      input.dueDate = selectedDueDate
      input.duePeriod = finalPeriod
    }
    run(() => onAction('review.decide', input))
  }

  // 中台的版本记录已有未提审状态，仅在有操作或额外审核信息时单列。
  if (hasVersionHistory && !review && !canSelfReview && !canSubmit &&
      !selfReviews.length && !previousReturn && !cleanupHint) return null

  return <section className="review-workflow" aria-label="版本审核">
    <div className="review-workflow-bar">
      <div className="review-workflow-status" aria-live="polite">
        <ReviewBadge review={review} selfReviews={selfReviews} openCommentCount={openCommentCount}/>
        {!latest && !readOnlyArchived && !review && <span className="review-bar-chip">历史版本</span>}
        {!hasVersionHistory && draft && !isAuthor && (
          <span className="review-bar-meta">等待作者{selfReviews.length >= 2 ? '提审' : '完成自审'}</span>
        )}
        {review?.status === 'submitted' && submittedAt && (
          <span className="review-bar-meta">{review.submitter ? `${review.submitter} · ` : ''}{timestamp.format(new Date(submittedAt))} 提审</span>
        )}
        {canSendFinal && openCommentCount > 0 && (
          <span className="review-bar-reason is-warn">先将处理好的批注标为「已修改」</span>
        )}
        {review?.decidedAt && (
          <span className="review-bar-meta">{review.decidedBy?.name ? `${review.decidedBy.name} · ` : ''}{timestamp.format(new Date(review.decidedAt))} {review.status === 'approved' ? '通过' : '退回'}</span>
        )}
        {review?.reason && (
          <span className={'review-bar-reason' + (review.status === 'changes_requested' ? ' is-warn' : '')}>
            <strong>{review.status === 'approved' ? '备注：' : '退回：'}</strong>{review.reason}
          </span>
        )}
        {rework && (
          <span className="review-bar-meta">
            {rework.state === 'resubmitted' ? '已交改稿' : '待改稿'}
            {(reworkOwner || rework.ownerName) ? ` · ${reworkOwner || rework.ownerName}` : ''}
            {rework.dueDate ? ` · ${rework.dueDate} ${periodName(rework.duePeriod)}` : ''}
          </span>
        )}
        {!review && previousReturn && !readOnlyArchived && (
          <span className="review-bar-reason is-warn">
            <strong>上版 V{previousReturn.version} 退回：</strong>{previousReturn.reason}
            {previousReturn.dueDate ? `（${previousReturn.dueDate} ${periodName(previousReturn.duePeriod)}）` : ''}
          </span>
        )}
        {cleanupHint && (
          <span className="review-bar-meta"><Clock size={12}/>{cleanupHint}</span>
        )}
        {hasFeishuFailed && (
          <span className="review-bar-failed">飞书未送达</span>
        )}
        {pendingRoughWarning && canSubmit && (
          <span className="review-bar-reason is-warn">
            <AlertTriangle size={13}/>粗剪尚未通过
            {onJumpRough && <button type="button" className="review-bar-inline-link" onClick={onJumpRough}>去查看</button>}
          </span>
        )}
      </div>

      {!readOnlyArchived && <div className="review-workflow-actions">
        {hasFeishuFailed && <Button type="button" size="sm" variant="outline" disabled={syncingFeishu || busy} onClick={retryFeishuSync}><Send size={13}/>{syncingFeishu ? '补发中…' : '补发飞书'}</Button>}
        {canSelfReview && <Button type="button" size="sm" disabled={busy} onClick={() => open(form === 'self' ? null : 'self')}>第 {selfReviews.length + 1} 轮自审</Button>}
        {canSubmit && <Button type="button" size="sm" disabled={busy || Boolean(pendingRoughWarning)} onClick={() => open(form === 'submit' ? null : 'submit')}>{busy && form === 'submit' ? '提交中…' : '提交全员审'}</Button>}
        {canWithdraw && <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={withdrawDirect}>撤回</Button>}
        {canSendFinal && <Button type="button" size="sm" disabled={busy || commentsPending || openCommentCount > 0}
          onClick={() => run(() => onAction('review.final', {}))}>提交黄白终审</Button>}
        {canDecide && <>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => open(form === 'changes_requested' ? null : 'changes_requested')}>退回修改</Button>
          <Button type="button" size="sm" disabled={busy} onClick={() => open(form === 'approve' ? null : 'approve')}>{busy && form === 'approve' ? '处理中…' : '通过'}</Button>
        </>}
        <Button type="button" size="icon-xs" variant="ghost" title="刷新状态" aria-label="刷新审核状态" disabled={busy} onClick={() => run(onRefresh)}><RefreshCw size={14}/></Button>
      </div>}
    </div>

    {selfReviews.length > 0 && <details className="review-self-history">
      <summary>自审记录 · {selfReviews.length} 轮</summary>
      {selfReviews.map(({ note, at, by, videoId }, index) => <div key={index}>
        <strong>第 {index + 1} 轮</strong>
        <span>{by?.name} {at && timestamp.format(new Date(at))}{videoId && videoId !== video.id && ' · 沿用旧版记录'}</span>
        <p>{note}</p>
      </div>)}
    </details>}

    {form === 'self' && canSelfReview && <SelfReviewForm key={selfReviews.length}
      round={selfReviews.length + 1} busy={busy} onCancel={() => open(null)}
      onSave={input => run(() => onAction('review.self', input))}/>}

    {form === 'submit' && canSubmit && <form className="review-workflow-form" onSubmit={submitWithChecks}>
      <div className="review-form-heading"><CheckSquare size={14}/> <strong>{kind === roughKind ? '粗剪自检' : '提审自检'}</strong></div>
      <div className="review-sop-checks">
        {selfItems.map(([key, label]) => {
          const checked = checkedKeys.includes(key)
          return <label key={key} className={'review-sop-item' + (checked ? ' is-checked' : '')}>
            <input type="checkbox" checked={checked} onChange={() => toggleCheck(key)}/>
            <span>{label}</span>
          </label>
        })}
      </div>
      <div className="review-workflow-form-foot">
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => open(null)}>取消</Button>
        <Button size="sm" disabled={busy || checkedKeys.length < selfItems.length}>{busy ? '提交中…' : `确认提交全员审（${checkedKeys.length}/${selfItems.length}）`}</Button>
      </div>
    </form>}

    {form === 'approve' && canDecide && <form className="review-workflow-form" onSubmit={approveWithChecks}>
      <div className="review-form-heading"><CheckSquare size={14}/> <strong>{kind === roughKind ? '粗剪终审核对' : '精剪终审核对'}</strong></div>
      <div className="review-sop-checks">
        {decisionItems.map(([key, label]) => {
          const checked = checkedKeys.includes(key)
          return <label key={key} className={'review-sop-item' + (checked ? ' is-checked' : '')}>
            <input type="checkbox" checked={checked} onChange={() => toggleCheck(key)}/>
            <span>{label}</span>
          </label>
        })}
      </div>
      <label>备注（选填）<input name="approveNote" maxLength={500} placeholder="可选填审核备注"/></label>
      <div className="review-workflow-form-foot">
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => open(null)}>取消</Button>
        <Button size="sm" disabled={busy || checkedKeys.length < decisionItems.length}>{busy ? '处理中…' : '确认通过'}</Button>
      </div>
    </form>}

    {form === 'changes_requested' && canDecide && <form className="review-workflow-form" onSubmit={saveReturn}>
      <label className="review-workflow-reason-field">退回原因<textarea name="reason" rows={2} maxLength={500} required autoFocus placeholder="写明需要返修的问题"/></label>
      <div className="review-workflow-form-row">
        {members.length > 0 && <label>改稿负责人
          <span className="review-form-select">
            <Picker name="reworkOwnerId" defaultValue={defaultReworkOwnerId}>
              {members.map(member => <option key={member.id} value={member.id}>{member.name}</option>)}
            </Picker>
            <ChevronDown size={14} aria-hidden="true"/>
          </span>
        </label>}
        <div className="review-workflow-deadline">
          <label>改稿截止日期
            <DateInput type="date" name="dueDate" min={today} value={selectedDueDate}
              onChange={e => {
                const nextDate = e.target.value
                setSelectedDueDate(nextDate)
                if (nextDate === today && isAfternoonNow()) setSelectedDuePeriod('pm')
              }}/>
          </label>
          <label>时段
            <span className="review-form-select">
              <Picker name="duePeriod" value={blockTodayAm ? 'pm' : selectedDuePeriod} onChange={e => setSelectedDuePeriod(e.target.value)}>
                <option value="am" disabled={blockTodayAm}>{blockTodayAm ? '上午（今日已过）' : '上午'}</option>
                <option value="pm">下午</option>
              </Picker>
              <ChevronDown size={14} aria-hidden="true"/>
            </span>
          </label>
        </div>
      </div>
      <div className="review-workflow-form-foot">
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => open(null)}>取消</Button>
        <Button size="sm" disabled={busy}>{busy ? '处理中…' : '确认退回'}</Button>
      </div>
    </form>}

    {error && <p className="form-error" role="alert">{error}</p>}
  </section>
}
