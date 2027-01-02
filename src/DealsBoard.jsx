import { DateInput } from './components/ui/DateInput.jsx'
import { useConfirm } from './components/ui/confirm.jsx'
import { Picker } from './components/ui/Picker.jsx'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { AlertTriangle, ArrowUpRight, Briefcase, CalendarDays, Check, ChevronDown, ChevronRight, FolderKanban, ListFilter, Pencil, Plus, Search, Trash2, UserRound, Users, X } from 'lucide-react'
import { Card } from './components/ui/card.jsx'
import { Button } from './components/ui/button.jsx'
import { Badge as UIBadge } from './components/ui/badge.jsx'
import { useAccount, usePageState } from './Account.jsx'
import { watchRefresh } from './background-refresh.js'
import { categories, dealStates, periodName, platforms as allPlatforms, shortDate, todayDate } from './model.js'
import { CategoryChecks, OwnerChecks, OwnerOptions, ExternalLink, options } from './editors.jsx'
import './studio.css'

export function sortDealsByPriority(items = []) {
  const closedStates = new Set(['已交付', '已终止'])
  return [...items].sort((a, b) => {
    const aClosed = closedStates.has(a.status) ? 1 : 0
    const bClosed = closedStates.has(b.status) ? 1 : 0
    if (aClosed !== bClosed) return aClosed - bClosed
    if (!aClosed) {
      const aDate = a.deliveryDate || '9999-99-99'
      const bDate = b.deliveryDate || '9999-99-99'
      if (aDate !== bDate) return aDate.localeCompare(bDate)
      if ((a.deliveryPeriod || 'pm') !== (b.deliveryPeriod || 'pm')) {
        return a.deliveryPeriod === 'am' ? -1 : 1
      }
    }
    return (b.updatedAt || b.createdAt || '').localeCompare(a.updatedAt || a.createdAt || '')
  })
}

export default function DealsBoard({ projects = [], members = [], onWorkspaceUpdated, refreshAuth }) {
  const ask = useConfirm()
  const { user } = useAccount()
  const [dealsData, setDealsData, refreshOnShow] = usePageState('deals', null)
  const [statusFilter, setStatusFilter] = useState('')
  const [ownerFilter, setOwnerFilter] = useState('')
  const [query, setQuery] = useState('')
  const [focusedDealId, setFocusedDealId] = useState('')
  const [editing, setEditing] = useState(null)
  const [syncProjectEnd, setSyncProjectEnd] = useState(true)
  const [promoting, setPromoting] = useState(null)
  const [promoteImpact, setPromoteImpact] = useState(null)
  const [busy, setBusy] = useState(false)
  const [pageProblem, setPageProblem] = useState('')
  const [dialogError, setDialogError] = useState('')
  const [notice, setNotice] = useState('')

  const dealRevRef = useRef(-1)
  useEffect(() => {
    if (dealsData && Array.isArray(dealsData.items) && Number.isFinite(dealsData.revision)) {
      dealRevRef.current = dealsData.revision
    } else {
      dealRevRef.current = -1
    }
  }, [dealsData])

  async function refresh(signal) {
    try {
      const url = dealRevRef.current >= 0
        ? `/api/workbench?deals=1&sinceRevision=${dealRevRef.current}`
        : '/api/workbench?deals=1'
      const response = await fetch(url, { signal })
      if (response.status === 401) { await refreshAuth?.(); return }
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || '暂时无法读取商务排期')
      if (result.unchanged) {
        setPageProblem('')
        return
      }
      setDealsData(current => current && current.revision >= result.revision ? current : result)
      setPageProblem('')
    } catch (error) {
      if (error.name !== 'AbortError') setPageProblem(error.message)
    }
  }

  useEffect(() => {
    const controller = new AbortController()
    const update = () => refresh(controller.signal)
    refreshOnShow(update)
    const stop = watchRefresh(update, 15000)
    return () => {
      controller.abort()
      stop()
    }
  }, [])

  const items = dealsData?.items || []

  useEffect(() => {
    let targetId = ''
    try {
      targetId = sessionStorage.getItem('workbench-focus-deal') || ''
      if (targetId && items.length) sessionStorage.removeItem('workbench-focus-deal')
    } catch {}
    if (!targetId || !items.length) return
    const exists = items.find(item => item.id === targetId)
    if (!exists) return
    setStatusFilter('')
    setOwnerFilter('')
    setQuery('')
    setFocusedDealId(targetId)
    requestAnimationFrame(() => {
      document.getElementById('deal-' + targetId)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    })
  }, [items.length])

  const today = todayDate()
  const isDealOverdue = deal => Boolean(
    deal?.deliveryDate &&
    deal.deliveryDate < today &&
    !['已交付', '已终止'].includes(deal.status)
  )

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    const matched = items.filter(item => {
      if (statusFilter && item.status !== statusFilter) return false
      if (ownerFilter === 'unassigned' && item.ownerId) return false
      if (ownerFilter && ownerFilter !== 'unassigned' && item.ownerId !== ownerFilter) return false
      if (q) {
        const text = [item.client, item.title, item.contact, item.brief, item.proposal, item.feedback].filter(Boolean).join(' ').toLowerCase()
        if (!text.includes(q)) return false
      }
      return true
    })
    return sortDealsByPriority(matched)
  }, [items, statusFilter, ownerFilter, query])

  const hasFilters = Boolean(statusFilter || ownerFilter || query.trim())
  const memberName = id => members.find(m => m.id === id)?.name || '待分配'

  // Strict 1-to-1 lookup: prioritize deal.projectId, fallback to p.dealId === deal.id if deal.projectId matches or empty
  const linkedProject = item => {
    if (item.projectId) {
      const byId = projects.find(p => p.id === item.projectId)
      if (byId && (!byId.dealId || byId.dealId === item.id)) return byId
    }
    return projects.find(p => p.dealId === item.id) || null
  }

  const projectClaimedByOtherDeal = (proj, currentDealId) => {
    if (!proj) return null
    if (proj.dealId && proj.dealId !== currentDealId) {
      return items.find(d => d.id === proj.dealId) || { id: proj.dealId, client: '其他商单' }
    }
    return items.find(d => d.id !== currentDealId && d.projectId === proj.id) || null
  }

  async function postDealAction(action, input) {
    const response = await fetch('/api/workbench', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, input }),
    })
    const result = await response.json()
    if (response.status === 401) await refreshAuth?.()
    if (!response.ok) {
      throw Object.assign(new Error(result.error || '保存失败，请重试'), {
        code: result.code,
        scheduleImpact: result.scheduleImpact,
      })
    }
    return result
  }

  function openEditDialog(deal) {
    setDialogError('')
    setSyncProjectEnd(true)
    setEditing({
      ...deal,
      baseUpdatedAt: deal.updatedAt || '',
      _originalDeliveryDate: deal.deliveryDate || '',
      _originalDeliveryPeriod: deal.deliveryPeriod || 'pm',
    })
  }

  function openNewDialog() {
    setDialogError('')
    setSyncProjectEnd(true)
    setEditing({
      client: '', title: '', contact: '', brief: '', briefLink: '',
      deliveryDate: '', deliveryPeriod: 'pm', proposal: '', feedback: '',
      status: '待提案', ownerId: user?.id || '',
    })
  }

  function openPromoteDialog(deal) {
    setDialogError('')
    setPromoteImpact(null)
    setPromoting({
      dealId: deal.id,
      existingProjectId: '',
      briefMode: 'merge',
      name: deal.title || `${deal.client}合作视频`,
      category: categories[0],
      categories: [categories[0]],
      ownerId: deal.ownerId || '',
      ownerIds: deal.ownerId ? [deal.ownerId] : [],
      reviewerId: '',
      start: '',
      startPeriod: 'am',
      end: deal.deliveryDate || '',
      endPeriod: deal.deliveryPeriod || 'pm',
      platforms: [],
      link: '',
    })
  }

  function updatePromoting(patch) {
    setPromoteImpact(null)
    setDialogError('')
    setPromoting(cur => ({ ...cur, ...(typeof patch === 'function' ? patch(cur) : patch) }))
  }

  const editingLinkedProject = editing?.id ? linkedProject(editing) : null
  const deliveryChangedOnLinkedDeal = Boolean(
    editingLinkedProject && (
      (editing.deliveryDate || '') !== (editing._originalDeliveryDate || '') ||
      (editing.deliveryDate && (editing.deliveryPeriod || 'pm') !== (editing._originalDeliveryPeriod || 'pm'))
    )
  )

  async function saveForm(event) {
    event.preventDefault()
    if (!editing || busy) return
    setBusy(true)
    setDialogError('')
    setNotice('')
    try {
      const { _originalDeliveryDate, _originalDeliveryPeriod, ...cleanPayload } = editing
      const result = await postDealAction('deals.save', {
        ...cleanPayload,
        ...(deliveryChangedOnLinkedDeal && syncProjectEnd ? { syncProjectEnd: true } : {}),
      })
      setDealsData({ revision: result.revision, items: result.items })
      if (result.workspace) onWorkspaceUpdated?.(result.workspace)
      setEditing(null)
      setNotice(result.titleWarning ? '商单已保存，飞书标题未同步。' + result.titleWarning : deliveryChangedOnLinkedDeal && syncProjectEnd ? '已保存商单并同步更新关联项目发布日' : '已保存商务合作记录')
    } catch (error) {
      setDialogError(error.message)
    } finally {
      setBusy(false)
    }
  }

  async function removeDeal(deal) {
    if (!await ask({
      title: '移除商单？',
      description: `将移除「${deal.client}」的商单记录。已关联的项目会自动解除商单绑定，不会被删除。`,
      action: '移除商单', destructive: true,
    })) return
    setBusy(true)
    setDialogError('')
    try {
      const result = await postDealAction('deals.delete', { id: deal.id })
      setDealsData({ revision: result.revision, items: result.items })
      if (result.workspace) onWorkspaceUpdated?.(result.workspace)
      setEditing(null)
      setNotice(`已移除商单「${deal.client}」`)
    } catch (error) {
      setDialogError(error.message)
    } finally {
      setBusy(false)
    }
  }

  async function promoteDeal(event, confirmImpact = false) {
    event?.preventDefault?.()
    if (!promoting || busy) return
    setBusy(true)
    setDialogError('')
    setNotice('')
    try {
      const result = await postDealAction('deals.promote', {
        ...promoting,
        checkScheduleImpact: true,
        ...(confirmImpact ? { confirmScheduleImpact: true } : {}),
      })
      if (result.deals) setDealsData({ revision: result.deals.revision, items: result.deals.items })
      if (result.workspace) onWorkspaceUpdated?.(result.workspace)
      setPromoteImpact(null)
      setPromoting(null)
      setNotice(result.created ? `已为「${result.project.name}」新建立项，客户需求已放入品牌参考栏` : `已关联到现有项目「${result.project.name}」`)
    } catch (error) {
      if (error.scheduleImpact) {
        setPromoteImpact(error.scheduleImpact)
        setDialogError('')
      } else {
        setDialogError(error.message)
      }
    } finally {
      setBusy(false)
    }
  }

  function jumpToProjectTimeline(proj) {
    try {
      sessionStorage.setItem('workbench-focus-project', JSON.stringify({ projectId: proj.id, month: proj.month }))
    } catch {}
  }

  const selectedExistingProject = promoting?.existingProjectId
    ? projects.find(p => p.id === promoting.existingProjectId)
    : null
  const existingHasBrief = Boolean(
    selectedExistingProject?.workflow?.steps?.brief?.text?.trim() ||
    selectedExistingProject?.workflow?.steps?.brief?.link?.trim()
  )

  return <section className="deals-workspace">
    <Card className="panel">
      <div className="panel-head deals-panel-head">
        <div>
          <h2>商务合作与提案排期 <span className="count-tag">{filtered.length}</span></h2>
          <p>保存客户需求、交付日期、提案与反馈，定题后一键立项；按近期交付优先排列。</p>
        </div>
        <div className="panel-actions deals-toolbar">
          <label className="select-box">
            <ListFilter size={15}/>
            <Picker aria-label="商单状态筛选" value={statusFilter} onChange={e => setStatusFilter(e.target.value)}>
              <option value="">全部状态</option>
              {options(dealStates)}
            </Picker>
            <ChevronDown size={14}/>
          </label>
          <label className="select-box">
            <Users size={15}/>
            <Picker aria-label="商单负责人筛选" value={ownerFilter} onChange={e => setOwnerFilter(e.target.value)}>
              <OwnerOptions members={members} empty="全部负责人"/>
              <option value="unassigned">待分配</option>
            </Picker>
            <ChevronDown size={14}/>
          </label>
          <label className="search deals-search">
            <Search size={15}/>
            <input aria-label="搜索商单" placeholder="搜客户、项目或需求…" value={query} onChange={e => setQuery(e.target.value)}/>
          </label>
          {hasFilters && (
            <Button variant="ghost" size="icon-sm" className="icon-button clear-button" aria-label="清空商单筛选" onClick={() => { setStatusFilter(''); setOwnerFilter(''); setQuery('') }}>
              <X size={16}/>
            </Button>
          )}
          <Button size="sm" onClick={openNewDialog}><Plus size={15}/>登记商单</Button>
        </div>
      </div>

      {notice && <p className="footage-notice" role="status" style={{ margin: '0 20px 12px' }}><Check size={14}/> {notice}</p>}
      {pageProblem && <p className="form-error" role="alert" style={{ margin: '0 20px 12px' }}>{pageProblem}</p>}

      {filtered.length ? <>
        <div className="table-scroll desktop-only-table">
          <table className="project-table">
            <thead>
              <tr>{['客户 / 合作名', '状态', '要求交付日', '负责人', '客户需求与提案', '客户反馈', '关联项目', '操作'].map(col => <th key={col}>{col}</th>)}</tr>
            </thead>
            <tbody>
              {filtered.map(deal => {
                const proj = linkedProject(deal)
                const overdue = isDealOverdue(deal)
                const focused = focusedDealId === deal.id
                return <tr key={deal.id} id={'deal-' + deal.id} className={focused ? 'studio-focused-row' : undefined}>
                  <td>
                    <strong>{deal.client}</strong>
                    {deal.title && deal.title !== deal.client && <div style={{ fontSize: '12px', color: 'var(--muted-foreground)' }}>{deal.title}</div>}
                    {deal.contact && <div style={{ fontSize: '12px', color: 'var(--muted-foreground)' }}>对接：{deal.contact}</div>}
                  </td>
                  <td>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', alignItems: 'center' }}>
                      <UIBadge variant={deal.status === '已定题' || deal.status === '已交付' ? 'default' : 'outline'}>{deal.status}</UIBadge>
                      {overdue && <span className="studio-overdue-pill">已逾期</span>}
                    </div>
                  </td>
                  <td className="numeric">{deal.deliveryDate ? `${shortDate(deal.deliveryDate)} ${periodName(deal.deliveryPeriod)}` : '待确认'}</td>
                  <td><span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}><UserRound size={13}/>{memberName(deal.ownerId)}</span></td>
                  <td className="note" style={{ maxWidth: '280px' }}>
                    {deal.brief && <div className="project-note-value" title={deal.brief}><strong>需求：</strong>{deal.brief}</div>}
                    {deal.proposal && <div className="project-note-value" title={deal.proposal}><strong>提案：</strong>{deal.proposal}</div>}
                    {deal.briefLink && <ExternalLink href={deal.briefLink}>Brief 文档</ExternalLink>}
                    {!deal.brief && !deal.proposal && !deal.briefLink && '—'}
                  </td>
                  <td className="note"><span className="project-note-value" title={deal.feedback}>{deal.feedback || '—'}</span></td>
                  <td>
                    {proj ? <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                      <a className="project-link" href={'#studio/' + proj.id + '/brief'}><FolderKanban size={13}/> {proj.name}<ArrowUpRight size={12}/></a>
                      <a className="text-button" href="#timeline" onClick={() => jumpToProjectTimeline(proj)} style={{ fontSize: '12px' }}><CalendarDays size={12}/> 查看排期</a>
                    </div> : deal.status === '已终止' ? (
                      <span style={{ fontSize: '12px', color: 'var(--muted-foreground)' }}>合作已终止</span>
                    ) : (
                      <Button size="xs" variant="outline" onClick={() => openPromoteDialog(deal)}>定题立项</Button>
                    )}
                  </td>
                  <td>
                    <Button size="xs" variant="ghost" onClick={() => openEditDialog(deal)}><Pencil size={13}/>编辑</Button>
                  </td>
                </tr>
              })}
            </tbody>
          </table>
        </div>

        <div className="mobile-card-list">
          {filtered.map(deal => {
            const proj = linkedProject(deal)
            const overdue = isDealOverdue(deal)
            const focused = focusedDealId === deal.id
            return <div key={deal.id} className={'mobile-data-card' + (focused ? ' studio-focused-row' : '')}>
              <div className="mobile-data-card-top">
                <div>
                  <strong className="mobile-data-card-title">{deal.client}</strong>
                  {deal.title && deal.title !== deal.client && <small className="mobile-data-card-sub" style={{ display: 'block' }}>{deal.title}</small>}
                </div>
                <div style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
                  {overdue && <span className="studio-overdue-pill">已逾期</span>}
                  <UIBadge variant={deal.status === '已定题' || deal.status === '已交付' ? 'default' : 'outline'}>{deal.status}</UIBadge>
                </div>
              </div>
              <div className="mobile-data-card-meta">
                <span><UserRound size={12}/> {memberName(deal.ownerId)}</span>
                <span className="numeric">交付：{deal.deliveryDate ? `${shortDate(deal.deliveryDate)} ${periodName(deal.deliveryPeriod)}` : '待确认'}</span>
                {deal.contact && <span>对接：{deal.contact}</span>}
              </div>
              {deal.brief && <p className="mobile-data-card-note"><strong>需求：</strong>{deal.brief}</p>}
              {deal.proposal && <p className="mobile-data-card-note"><strong>提案：</strong>{deal.proposal}</p>}
              {deal.feedback && <p className="mobile-data-card-note"><strong>反馈：</strong>{deal.feedback}</p>}
              <div className="mobile-data-card-foot">
                <div style={{ display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' }}>
                  {deal.briefLink && <ExternalLink href={deal.briefLink}>Brief 文档</ExternalLink>}
                  {proj ? <>
                    <a className="project-link" href={'#studio/' + proj.id + '/brief'}>{proj.name}<ChevronRight size={14}/></a>
                    <a className="text-button" href="#timeline" onClick={() => jumpToProjectTimeline(proj)}>查看排期</a>
                  </> : deal.status !== '已终止' && (
                    <Button size="xs" variant="outline" onClick={() => openPromoteDialog(deal)}>定题立项</Button>
                  )}
                </div>
                <Button size="xs" variant="ghost" onClick={() => openEditDialog(deal)}><Pencil size={13}/>编辑</Button>
              </div>
            </div>
          })}
        </div>
      </> : <div className="empty"><Briefcase size={25}/><p>{dealsData ? (hasFilters ? '当前筛选下没有匹配的商单' : '当前暂无商单记录，收到客户 Brief 时点击右上角「登记商单」') : '正在准备商务排期…'}</p></div>}
    </Card>

    <Dialog.Root open={Boolean(editing)} onOpenChange={open => { if (!open && !busy) { setEditing(null); setDialogError('') } }}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay"/>
        <Dialog.Content className="dialog-content">
          {editing && <form className="edit-form" onSubmit={saveForm}>
            <div className="dialog-head">
              <Dialog.Title>{editing.id ? '编辑商务合作' : '登记商务合作'}</Dialog.Title>
              <Dialog.Description>保存客户 Brief、提案与反馈；立项后与项目保持一对一关联。</Dialog.Description>
            </div>
            <Dialog.Close className="icon-button dialog-close" aria-label="关闭"><X size={18}/></Dialog.Close>
            <label>客户 / 品牌名<input required maxLength={120} value={editing.client} onChange={e => setEditing(cur => ({ ...cur, client: e.target.value }))} placeholder="例如：某 AI 工具品牌"/></label>
            <label>合作项目简称<input maxLength={180} value={editing.title || ''} onChange={e => setEditing(cur => ({ ...cur, title: e.target.value }))} placeholder="留空默认用客户名"/></label>
            <label>对接人<input maxLength={80} value={editing.contact || ''} onChange={e => setEditing(cur => ({ ...cur, contact: e.target.value }))} placeholder="客户对接人或媒介"/></label>
            <label>状态<Picker value={editing.status} onChange={e => setEditing(cur => ({ ...cur, status: e.target.value }))}>{options(dealStates)}</Picker></label>
            <label>跟进负责人<Picker value={editing.ownerId || ''} onChange={e => setEditing(cur => ({ ...cur, ownerId: e.target.value }))}><OwnerOptions members={members} currentId={editing.ownerId}/></Picker></label>
            <div className="date-field">
              <label htmlFor="deal-delivery">要求交付 / 发布日</label>
              <div>
                <DateInput id="deal-delivery" type="date" value={editing.deliveryDate || ''} onChange={e => setEditing(cur => ({ ...cur, deliveryDate: e.target.value }))}/>
                <Picker value={editing.deliveryPeriod || 'pm'} onChange={e => setEditing(cur => ({ ...cur, deliveryPeriod: e.target.value }))}>
                  <option value="am">上午</option><option value="pm">下午</option>
                </Picker>
              </div>
            </div>
            {deliveryChangedOnLinkedDeal && (
              <label className="span-2 studio-inline-check">
                <input type="checkbox" checked={syncProjectEnd} onChange={e => setSyncProjectEnd(e.target.checked)}/>
                <span>同步更新关联项目「{editingLinkedProject.name}」的计划发布日（当前为 {editingLinkedProject.end || '未排期'}）</span>
              </label>
            )}
            <label className="span-2">客户 Brief 文档链接（可选，仅作为品牌参考资料）<input type="url" value={editing.briefLink || ''} onChange={e => setEditing(cur => ({ ...cur, briefLink: e.target.value }))} placeholder="https://..."/></label>
            <label className="span-2">客户需求与限制（卖点、必提点、禁忌）<textarea rows={3} maxLength={8000} value={editing.brief || ''} onChange={e => setEditing(cur => ({ ...cur, brief: e.target.value }))} placeholder="记录客户核心卖点、产品阶段与审核要求"/></label>
            <label className="span-2">我方提案方案<textarea rows={3} maxLength={8000} value={editing.proposal || ''} onChange={e => setEditing(cur => ({ ...cur, proposal: e.target.value }))} placeholder="记录提报给客户的选题方向与切入角度"/></label>
            <label className="span-2">客户反馈<textarea rows={2} maxLength={4000} value={editing.feedback || ''} onChange={e => setEditing(cur => ({ ...cur, feedback: e.target.value }))} placeholder="客户对提案或排期的确认意见"/></label>
            {dialogError && <p className="form-error span-2" role="alert"><AlertTriangle size={14}/> {dialogError}</p>}
            <div className="form-actions span-2">
              {editing.id && <Button type="button" variant="ghost" className="mr-auto text-destructive" disabled={busy} onClick={() => removeDeal(editing)}><Trash2 size={15}/>移除</Button>}
              <Button type="button" variant="outline" disabled={busy} onClick={() => { setEditing(null); setDialogError('') }}>取消</Button>
              <Button disabled={busy}>{busy ? '保存中…' : '保存商单'}</Button>
            </div>
          </form>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>

    <Dialog.Root open={Boolean(promoting)} onOpenChange={open => { if (!open && !busy) { setPromoting(null); setPromoteImpact(null); setDialogError('') } }}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay"/>
        <Dialog.Content className="dialog-content">
          {promoting && <form className="edit-form" onSubmit={e => promoteDeal(e, false)}>
            <div className="dialog-head">
              <Dialog.Title>从商单立项进入排期</Dialog.Title>
              <Dialog.Description>客户需求链接只会放入「品牌 brief」参考栏，不会占用项目内部写稿飞书文档。</Dialog.Description>
            </div>
            <Dialog.Close className="icon-button dialog-close" aria-label="关闭"><X size={18}/></Dialog.Close>
            <label className="span-2">关联方式
              <Picker value={promoting.existingProjectId} onChange={e => updatePromoting({ existingProjectId: e.target.value })}>
                <option value="">＋ 新建项目排期</option>
                {projects.map(p => {
                  const claimed = projectClaimedByOtherDeal(p, promoting.dealId)
                  return <option key={p.id} value={p.id} disabled={Boolean(claimed)}>
                    关联已有项目：{p.name}（{p.month}）{claimed ? ` — 已绑定「${claimed.client}」` : ''}
                  </option>
                })}
              </Picker>
            </label>
            {promoting.existingProjectId && existingHasBrief && (
              <label className="span-2">原项目已有品牌资料，处理方式
                <Picker value={promoting.briefMode || 'merge'} onChange={e => updatePromoting({ briefMode: e.target.value })}>
                  <option value="merge">追加合并到原项目品牌资料（推荐）</option>
                  <option value="replace">用本条商单资料覆盖替换</option>
                  <option value="keep">保留原项目品牌资料不改动</option>
                </Picker>
              </label>
            )}
            {!promoting.existingProjectId && <>
              <label className="span-2">项目名称<input required value={promoting.name} onChange={e => updatePromoting({ name: e.target.value })}/></label>
              <CategoryChecks value={promoting.categories || (promoting.category ? [promoting.category] : [])} onChange={next => updatePromoting({ categories: next, category: next[0] || '' })}/>
              <OwnerChecks legend="项目负责人" members={members} value={promoting.ownerIds || (promoting.ownerId ? [promoting.ownerId] : [])} onChange={next => updatePromoting({ ownerIds: next, ownerId: next[0] || '' })}/>
              <label>终审 / 审核人<Picker value={promoting.reviewerId} onChange={e => updatePromoting({ reviewerId: e.target.value })}><OwnerOptions members={members} currentId={promoting.reviewerId} empty="项目负责人兼任"/></Picker></label>
              <div className="date-field">
                <label htmlFor="promote-deal-start">项目开始日（可选）</label>
                <div>
                  <DateInput id="promote-deal-start" type="date" value={promoting.start || ''} onChange={e => updatePromoting({ start: e.target.value })}/>
                  <Picker value={promoting.startPeriod || 'am'} onChange={e => updatePromoting({ startPeriod: e.target.value })}>
                    <option value="am">上午</option><option value="pm">下午</option>
                  </Picker>
                </div>
              </div>
              <div className="date-field">
                <label htmlFor="promote-deal-end">计划发布日</label>
                <div>
                  <DateInput id="promote-deal-end" type="date" value={promoting.end || ''} onChange={e => updatePromoting({ end: e.target.value })}/>
                  <Picker value={promoting.endPeriod || 'pm'} onChange={e => updatePromoting({ endPeriod: e.target.value })}>
                    <option value="am">上午</option><option value="pm">下午</option>
                  </Picker>
                </div>
              </div>
              <fieldset className="span-2"><legend>分发平台</legend><div className="checks">
                {allPlatforms.map(platform => {
                  const checked = (promoting.platforms || []).includes(platform)
                  return <label key={platform} className={checked ? 'checked' : ''}>
                    <input type="checkbox" checked={checked} onChange={e => updatePromoting(cur => ({
                      platforms: e.target.checked ? [...(cur.platforms || []), platform] : (cur.platforms || []).filter(p => p !== platform),
                    }))}/>
                    {checked && <Check size={13}/>} {platform}
                  </label>
                })}
              </div></fieldset>
              <label className="span-2">内部写稿飞书文档（可选，不填可立项后再补）
                <input type="url" value={promoting.link || ''} onChange={e => updatePromoting({ link: e.target.value })} placeholder="粘贴团队内部飞书文档链接"/>
              </label>
            </>}
            {promoteImpact && (
              <div role="alert" className="release-hint span-2" style={{ border: '1px solid var(--border)', padding: '10px 12px', borderRadius: '8px' }}>
                <strong>立项排期冲突提醒</strong>
                {promoteImpact.ownerConflicts?.length > 0 && <p style={{ marginTop: '4px' }}>人员撞期：{promoteImpact.ownerConflicts.map(c => `${c.ownerName} 在「${c.projectName} · ${c.stageKind}」（${c.rangeText || c.date}）已有排期`).join('；')}</p>}
                <div style={{ display: 'flex', gap: '8px', marginTop: '8px', justifyContent: 'flex-end' }}>
                  <Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => setPromoteImpact(null)}>返回调整</Button>
                  <Button type="button" size="xs" disabled={busy} onClick={() => promoteDeal(null, true)}>已知晓，确认立项</Button>
                </div>
              </div>
            )}
            {dialogError && <p className="form-error span-2" role="alert"><AlertTriangle size={14}/> {dialogError}</p>}
            <div className="form-actions span-2">
              <Button type="button" variant="outline" disabled={busy} onClick={() => { setPromoting(null); setPromoteImpact(null); setDialogError('') }}>取消</Button>
              <Button disabled={busy}>{busy ? '处理中…' : promoting.existingProjectId ? '确认关联项目' : '确认立项并入排期'}</Button>
            </div>
          </form>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  </section>
}
