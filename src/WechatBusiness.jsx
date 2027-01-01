import React, { memo, useCallback, useRef, useState } from 'react'
import { History, LoaderCircle, LockKeyhole, Users } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { Alert, Checkbox, EmptyState, Field, Input, Modal, Select, Tooltip } from './components/ui/controls.jsx'
import { planWechat, pullWechat } from './wechat-plan.js'
import './wechat-business.css'

const types = { confirmed: '已确认合作', intent: '合作意向', finance: '财务', schedule: '排期' }
const clock = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})

function WechatIcon() {
  return <svg className="wx-business-icon" viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden="true">
    <path d="M17.7 8.1C17 4.7 13.5 2 9.4 2 4.7 2 1 5.2 1 9.2c0 2.2 1.2 4.2 3.3 5.5l-.9 3 3.3-1.8a10 10 0 0 0 2.5.5C8.1 11.5 12.8 7.6 17.7 8.1ZM5 7.4a1.2 1.2 0 1 0 2.4 0 1.2 1.2 0 1 0-2.4 0m6.1 0a1.2 1.2 0 1 0 2.4 0 1.2 1.2 0 1 0-2.4 0"/>
    <path d="M23.5 15c0-3.2-3-5.8-6.7-5.8S10 11.8 10 15s3 5.8 6.8 5.8a8 8 0 0 0 2.1-.3l2.9 1.5-.8-2.5a5.6 5.6 0 0 0 2.5-4.5Zm-9.9-1.8a1 1 0 1 0 2 0 1 1 0 1 0-2 0m4.5 0a1 1 0 1 0 2 0 1 1 0 1 0-2 0"/>
  </svg>
}

function Impact({ impact }) {
  const details = [
    ...(impact.ownerConflicts || []).map(c => [c.ownerName, c.projectName, c.stageKind, c.rangeText || c.date, '已有排期']),
    ...(impact.outOfRangeStages || []).map(s => [s.name, s.ownerName, s.date, s.reason || '超出总排期']),
    ...(impact.affectedStages || []).map(s => [s.name, s.ownerName, s.date, '尚未完成']),
  ]
  return <Alert tone="warning" title="排期有冲突，仍要同步吗？">
    {impact.releaseChanged && <div>发布日期 {impact.previousRelease} → {impact.nextRelease}</div>}
    {details.map((line, i) => <div key={i}>{line.filter(Boolean).join(' · ')}</div>)}
  </Alert>
}

const Clue = memo(function Clue({ item, plan, projects, saved, busy, edit, onChange }) {
  const change = patch => onChange(item, patch)
  const projectClue = item.type === 'confirmed' || item.type === 'schedule'
  const shared = projectClue && !plan?.privateOnly && (!plan?.projectId || plan.changes?.length > 0)
  const create = item.type === 'confirmed' && !plan?.projectId
  const disabled = busy || saved || !!plan?.error
  const info = <>
    <span className="wx-business-title">
      <span className="wx-business-kind">{types[item.type]}</span>
      <strong>{item.name || item.source}</strong>
      {saved && plan && <span className="wx-business-done">已保存</span>}
    </span>
    <span className="wx-business-meta">
      {item.name && <span>{item.source}</span>}
      {item.time && <time dateTime={item.time}>{clock.format(new Date(item.time))}</time>}
    </span>
    <span className="wx-business-summary">{item.summary}</span>
  </>
  return <section className="wx-business-clue">
    {plan ? <Checkbox checked={!!edit.checked} disabled={disabled} label={info}
      onCheckedChange={checked => change({ checked })}/> : <div>{info}</div>}
    {!saved && <div className="wx-business-options">
      {projectClue && <div className="wx-business-fields">
        <Field label="关联项目">
          <Select value={plan.projectId || ''} disabled={busy} onChange={e => change({projectId:e.target.value})}>
            <option value="">{item.type === 'confirmed' ? '新建项目' : '请选择已有项目'}</option>
            {projects.map(p => <option key={p.id} value={p.id}>{p.name}{p.month && ' · ' + p.month}</option>)}
          </Select>
        </Field>
        {create && <>
          <Field label="项目名称">
            <Input value={edit.name ?? plan.name} disabled={busy} onChange={e => change({ projectId:'', name:e.target.value })}/>
          </Field>
          <Field label="项目月份">
            <Input type="month" value={edit.month ?? plan.month} disabled={busy} onChange={e => change({ projectId:'', month:e.target.value })}/>
          </Field>
        </>}
      </div>}
      {plan.error ? <span className="wx-business-error">{plan.error}</span> :
        <div className="wx-business-preview">
          {shared ? <Users size={14} aria-hidden/> : <LockKeyhole size={14} aria-hidden/>}
          <span>{shared ? '共享至项目' : '仅超级管理员可见'}{create && ' · 负责人待分配，类型为其他'}{plan.fields.length ? ' · ' + plan.fields.join('、') : ''}</span>
        </div>}
    </div>}
  </section>
})

function BusinessControl({ user, projects, stages, request, refresh }) {
  const [dialog, setDialog] = useState(null)
  const [saving, setSaving] = useState(false)
  const round = useRef(0)
  const list = useRef(null)
  const history = dialog?.history
  const rows = dialog?.rows || []
  const entries = rows.filter(row => row.edit.checked && !row.plan.error && !row.saved)
    .map(({item, plan}) => ({item, plan}))

  function close() {
    if (saving) return
    round.current++
    setDialog(null)
  }

  async function read(history) {
    const version = ++round.current
    const snapshot = { history, projects, stages }
    setDialog({ ...snapshot, loading:true })
    try {
      const result = history ? await request('wechat.saved', {}) : await pullWechat(user, request)
      if (history && result.actorId && result.actorId !== user.id) throw new Error('登录账号已变更，请刷新后重试')
      if (version !== round.current) return
      const savedIds = new Set(result.saved?.map(item => item.id))
      const rows = (result.items || []).map(item => ({
        item, plan:planWechat(item, projects, stages), edit:{}, saved:savedIds.has(item.id),
      }))
      setDialog({ ...snapshot, rows, saved:result.saved, warnings:result.warnings })
    } catch (error) {
      if (version === round.current) setDialog({ ...snapshot, failed:true, error:error.message || '读取失败，请重试' })
    }
  }

  const change = useCallback((item, patch) => {
    setDialog(current => {
      const rows = current.rows.map(row => {
        if (row.item !== item) return row
        const edit = { ...row.edit, ...patch }
        const plan = planWechat(item, current.projects, current.stages, edit)
        if (plan.error) edit.checked = false
        return { ...row, edit, plan }
      })
      return { ...current, rows, impact:null, error:'' }
    })
  }, [])

  async function apply() {
    if (!entries.length || saving) return
    setSaving(true)
    try {
      const result = await request('wechat.apply', {
        actorId:user.id, confirmed:true, entries, ...(dialog.impact ? { confirmScheduleImpact:true } : {}),
      })
      const counts = [`新建 ${result.created} 个项目`, `更新 ${result.updated} 个项目`, `私密保存 ${result.privateCount} 条`, `跳过 ${result.skipped} 条`]
      setDialog({ saved:result.saved, success:counts.join(' · ') })
      try { await refresh() }
      catch { setDialog(current => ({ ...current, error:'已保存，项目列表刷新失败，请刷新页面核对。' })) }
    } catch (error) {
      setDialog({ ...dialog, impact:error.scheduleImpact, error:error.scheduleImpact ? '' : error.message || '保存失败，请重试' })
      if (list.current) list.current.scrollTop = 0
    } finally { setSaving(false) }
  }

  const historyLabel = '查看已存微信线索'
  return <>
    <span className="wx-business-trigger">
      <Button variant="outline" onClick={() => read(false)}><WechatIcon/>从微信读取</Button>
      <Tooltip label={historyLabel}>
        <Button variant="outline" size="icon" aria-label={historyLabel} onClick={() => read(true)}><History/></Button>
      </Tooltip>
    </span>
    <Modal className="wx-business" open={!!dialog} onOpenChange={value => { if (!value) close() }}
      title={history ? '已存微信线索' : '从微信读取'}
      description={history ? '这些线索仅超级管理员可见。' : dialog?.success ? undefined :
        '近 20 天的群聊和相关私聊。仅勾选的项目字段会共享，聊天摘要、意向和财务线索仅超级管理员可见。'}
      footer={dialog && <>
        {!history && (dialog.failed || dialog.success || dialog.loading || !rows.length) &&
          <Button variant="outline" onClick={() => read(true)} disabled={saving}>已存线索</Button>}
        {dialog.failed ? <Button onClick={() => read(history)}>重新读取</Button>
          : history || dialog.success || dialog.loading || !rows.length
            ? <Button variant="outline" disabled={saving} onClick={close}>关闭</Button>
            : <>
              <Button variant="outline" disabled={saving} onClick={close}>取消</Button>
              <Button disabled={saving || !entries.length} onClick={apply}>
                {saving ? '正在保存…' : (dialog.impact ? '仍要同步' : '确认保存') + '（' + entries.length + '）'}
              </Button>
            </>}
      </>}>
      {dialog && <div className="wx-business-list" ref={list}>
        {dialog.loading && <EmptyState role="status" icon={<LoaderCircle className="animate-spin" size={20}/>}>
          {history ? '正在查询已存线索…' : '正在读取微信…'}
        </EmptyState>}
        {dialog.success && <Alert tone="success">{dialog.success}</Alert>}
        {dialog.error && <Alert tone="error">{dialog.error}</Alert>}
        {dialog.impact && <Impact impact={dialog.impact}/>}
        {dialog.warnings?.length > 0 && <Alert tone="warning">{dialog.warnings.join(' ')}</Alert>}
        {history ? dialog.saved?.map(item => <Clue key={item.id} item={item} saved/>)
          : rows.map(row => <Clue key={row.item.id} {...row} busy={saving} projects={dialog.projects}
              onChange={change}/>)}
        {!dialog.failed && !dialog.loading && !dialog.success && !(history ? dialog.saved?.length : rows.length) &&
          <EmptyState>{history ? '还没有保存过线索' : '近 20 天没有发现合作线索'}</EmptyState>}
      </div>}
    </Modal>
  </>
}

export default function WechatBusiness(props) {
  return props.user?.isSuperAdmin === true ? <BusinessControl key={props.user.id} {...props}/> : null
}
