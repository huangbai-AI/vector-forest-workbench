import React, { useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { periodName, todayDate } from './model.js'
import './review-workflow.css'

const labels = {
  submitted: '待审核',
  approved: '已通过',
  changes_requested: '已退回',
}
const timestamp = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
})

export function ReviewBadge({ review }) {
  return <strong className="video-review-badge" data-status={review?.status}>{labels[review?.status] || '未提审'}</strong>
}

export default function ReviewWorkflow({ video, kind, latest, reworkOwner, initialSubmitter, onAction, onRefresh }) {
  const [form, setForm] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const review = video.review
  const rework = review?.rework
  const canSubmit = !review && latest
  const canDecide = review?.status === 'submitted'

  function open(next) {
    setError('')
    setForm(next)
  }

  async function run(operation) {
    setBusy(true)
    setError('')
    try {
      await operation()
      setForm(null)
    } catch (failure) {
      setError(failure.message || '暂时无法保存，请重试')
    } finally {
      setBusy(false)
    }
  }

  function submitDirect() {
    run(() => onAction('review.submit', { submitter: initialSubmitter }))
  }

  function withdrawDirect() {
    if (!confirm('确定撤回本次审核吗？撤回后可重新提交。')) return
    run(() => onAction('review.withdraw', {}))
  }

  function approveDirect() {
    run(() => onAction('review.decide', { decision: 'approved' }))
  }

  function save(event) {
    event.preventDefault()
    const values = new FormData(event.currentTarget)
    const input = { decision: 'changes_requested' }
    input.reason = (values.get('reason') || '').toString().trim()
    if (!input.reason) {
      setError('请填写退回原因')
      return
    }
    if (values.get('dueDate')) {
      input.dueDate = values.get('dueDate')
      input.duePeriod = values.get('duePeriod')
    }
    run(() => onAction('review.decide', input))
  }

  return <section className="review-workflow" aria-label="版本审核">
    <div className="review-workflow-head">
      <div className="review-workflow-title" aria-live="polite">
        <h2>版本审核</h2><ReviewBadge review={review}/>
        {review?.submittedAt && <small>{review.submitter ? `${review.submitter} · ` : ''}{timestamp.format(new Date(review.submittedAt))} 提审</small>}
        {review?.decidedAt && <small>{review.decidedBy?.name ? `${review.decidedBy.name} · ` : ''}{timestamp.format(new Date(review.decidedAt))} 审核</small>}
      </div>
      <div className="review-workflow-actions">
        {canSubmit && <Button type="button" size="sm" disabled={busy} onClick={submitDirect}>{busy ? '正在提交…' : '提交审核'}</Button>}
        {canDecide && <>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={withdrawDirect}>撤回审核</Button>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => open(form === 'changes_requested' ? null : 'changes_requested')}>退回修改</Button>
          <Button type="button" size="sm" disabled={busy} onClick={approveDirect}>{busy && !form ? '正在处理…' : '通过'}</Button>
        </>}
        <Button type="button" size="icon-xs" variant="ghost" title="刷新审核状态" aria-label="刷新审核状态" disabled={busy} onClick={() => run(onRefresh)}><RefreshCw size={14}/></Button>
      </div>
    </div>
    {!review && <p className="review-workflow-detail">{latest ? '点击「提交审核」后，其他成员会立即收到待审提醒，并出现在审片中台的「待审片」中。' : '请切换到最新视频版本提审。'}</p>}
    {review?.reason && <p className="review-workflow-reason"><strong>退回原因</strong> {review.reason}</p>}
    {rework && <p className="review-workflow-detail">
      <strong>{rework.state === 'resubmitted' ? '已提交改稿' : '待提交改稿'}</strong>
      {reworkOwner && <span>负责人 {reworkOwner}</span>}
      {rework.dueDate && <span>截止 {rework.dueDate} {periodName(rework.duePeriod)}</span>}
    </p>}
    {form === 'changes_requested' && canDecide && <form className="review-workflow-form" onSubmit={save}>
      <label className="review-workflow-reason-field">退回原因<textarea name="reason" rows={2} maxLength={500} required autoFocus placeholder="写下需要修改的内容"/></label>
      <div className="review-workflow-deadline">
        <label>改稿截止日期<input type="date" name="dueDate" min={todayDate()} aria-describedby="review-deadline-hint"/></label>
        <label>时段<select name="duePeriod" defaultValue="pm"><option value="am">上午</option><option value="pm">下午</option></select></label>
      </div>
      <small id="review-deadline-hint">日期留空时，沿用节点或项目尚未到期的排期。</small>
      <div className="review-workflow-actions">
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => open(null)}>取消</Button>
        <Button size="sm" disabled={busy}>{busy ? '正在处理…' : '确认退回'}</Button>
      </div>
    </form>}
    {busy && !form && <p className="review-workflow-detail" role="status">正在更新审核状态…</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </section>
}
