import React, { useEffect, useMemo, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import {
  ArrowUpRight, Bookmark, CalendarDays, Check, ChevronDown, Film, Heart, Lightbulb,
  Link2, MessageSquare, Pencil, Play, Plus, RefreshCw, RotateCcw, Search, Send, Star, Trash2, Users, Volume2, X,
} from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { Card } from './components/ui/card.jsx'
import './topics.css'
import { useAccount } from './Account.jsx'
import {
  extractVideoShare, formatLikes, itemCollectedDate, itemMonth, itemWeekStart, orderedMemberNames,
  sourceLabel, topicCategoryLabel, topicDateWeekday, topicWeekDates,
  topicWeekLabel, topicWeekStart,
} from './topic-week.js'

const endpoint = '/api/workbench?topics=1'
const externalLibrary = import.meta.env.VITE_WORKBENCH_TOPICS_URL?.trim()
const isPlainEnter = event =>
  event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229

const itemAuthors = item => {
  const names = new Set()
  if (item.owner?.name) names.add(item.owner.name)
  for (const rec of item.recommendations || []) {
    if (rec?.author) names.add(rec.author)
  }
  return [...names]
}

const primaryOwner = item => item.owner?.name || item.recommendations?.[0]?.author || '未知成员'

export default function TopicLibrary({ members = [], refreshAuth }) {
  const { user } = useAccount()
  const currentWeek = useMemo(() => topicWeekStart(new Date()), [])
  const [library, setLibrary] = useState(null)
  const [selectedMember, setSelectedMember] = useState('all')
  const [periodMode, setPeriodMode] = useState('week') // 'week' | 'month' | 'favorites' | 'deleted'
  const [selectedWeek, setSelectedWeek] = useState(currentWeek)
  const [selectedDate, setSelectedDate] = useState('all')
  const [selectedMonth, setSelectedMonth] = useState('all')
  const [platformFilter, setPlatformFilter] = useState('')
  const [kindFilter, setKindFilter] = useState('') // '' | '选题' | '参考'
  const [query, setQuery] = useState('')
  const [selectedId, setSelectedId] = useState(null)
  const [playingId, setPlayingId] = useState(null)
  const [playSeed, setPlaySeed] = useState(0)
  const [mutedAutoplay, setMutedAutoplay] = useState(false)
  const [enrichingId, setEnrichingId] = useState('')
  const playerRef = React.useRef(null)
  const retriedRef = React.useRef('')

  const [url, setUrl] = useState('')
  const [title, setTitle] = useState('')
  const [reason, setReason] = useState('')
  const [draftCategory, setDraftCategory] = useState('参考')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const [notice, setNotice] = useState('')

  const [commentText, setCommentText] = useState('')
  const [commentBusy, setCommentBusy] = useState(false)
  const [editItem, setEditItem] = useState(null)
  const [editBusy, setEditBusy] = useState(false)
  const [mobilePeriodOpen, setMobilePeriodOpen] = useState(false)

  async function refresh(signal) {
    try {
      const response = await fetch(endpoint, { signal })
      if (response.status === 401) { await refreshAuth(); return }
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || '暂时无法读取选题')
      setLibrary(current => current && current.revision > result.revision ? current : result)
      setProblem('')
    } catch (error) { if (error.name !== 'AbortError') setProblem(error.message) }
  }

  useEffect(() => {
    const controller = new AbortController()
    const update = () => { if (!document.hidden) refresh(controller.signal) }
    update()
    const timer = setInterval(update, 12000)
    addEventListener('focus', update)
    document.addEventListener('visibilitychange', update)
    return () => {
      controller.abort()
      clearInterval(timer)
      removeEventListener('focus', update)
      document.removeEventListener('visibilitychange', update)
    }
  }, [])

  const hasParsing = Boolean(library?.items?.some(item => item.parseStatus === 'parsing'))
  useEffect(() => {
    if (!hasParsing) return
    const timer = setInterval(() => { if (!document.hidden) refresh() }, 2500)
    return () => clearInterval(timer)
  }, [hasParsing])

  const playingItem = (library?.items || []).find(item => item.id === playingId) || null

  useEffect(() => {
    if (!playingItem) return
    setMutedAutoplay(false)
    if (!playingItem.videoUrl && !playingItem.embedUrl && playingItem.parseStatus !== 'parsing' && retriedRef.current !== playingItem.id) {
      retriedRef.current = playingItem.id
      enrichItem(playingItem.id)
    }
  }, [playingItem?.id])

  useEffect(() => {
    const el = playerRef.current
    if (!el || !playingItem?.videoUrl) return
    el.muted = false
    el.play().catch(() => {
      el.muted = true
      setMutedAutoplay(true)
      el.play().catch(() => {})
    })
  }, [playingItem?.id, playingItem?.videoUrl, playSeed])

  async function enrichItem(id) {
    if (!id || enrichingId === id) return
    setEnrichingId(id)
    try {
      await postAction('topics.enrich', { id })
      setPlaySeed(v => v + 1)
    } catch (error) { setProblem(error.message) }
    finally { setEnrichingId('') }
  }

  async function postAction(action, input) {
    const response = await fetch('/api/workbench', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, input }),
    })
    const result = await response.json()
    if (response.status === 401) await refreshAuth()
    if (!response.ok) throw new Error(result.error || '操作失败，请稍后重试')
    setLibrary(current => current && current.revision > result.revision ? current : result)
    return result
  }

  async function collect(event) {
    event.preventDefault()
    setBusy(true)
    setProblem('')
    setNotice('')
    try {
      const result = await postAction('topics.add', {
        url,
        title,
        recommendation: reason,
        category: draftCategory,
      })
      setUrl('')
      setTitle('')
      setReason('')
      setQuery('')
      setKindFilter('')
      setPlatformFilter('')
      if (periodMode === 'deleted' || periodMode === 'favorites') setPeriodMode('week')
      if (periodMode === 'week' && selectedWeek !== 'all') {
        setSelectedWeek(currentWeek)
        setSelectedDate('all')
      }
      setNotice(result.duplicate ? '已追加推荐理由，视频未重复收集' : `已加入本周（${topicWeekLabel(currentWeek)}）`)
    } catch (error) { setProblem(error.message) }
    finally { setBusy(false) }
  }

  async function toggleFavorite(item, event) {
    event?.stopPropagation()
    const targetMember = selectedMember === 'all' ? user.name : selectedMember
    try {
      await postAction('topics.favorite', { id: item.id, memberName: targetMember })
    } catch (error) { setProblem(error.message) }
  }

  async function submitComment(event) {
    event?.preventDefault()
    if (!selected || !commentText.trim() || commentBusy) return
    setCommentBusy(true)
    try {
      await postAction('topics.comment', { id: selected.id, text: commentText })
      setCommentText('')
    } catch (error) { setProblem(error.message) }
    finally { setCommentBusy(false) }
  }

  async function submitEdit(event) {
    event.preventDefault()
    if (!editItem || editBusy) return
    setEditBusy(true)
    try {
      await postAction('topics.update', editItem)
      setEditItem(null)
    } catch (error) { setProblem(error.message) }
    finally { setEditBusy(false) }
  }

  async function toggleDelete(item, restore = false, event) {
    event?.stopPropagation()
    if (!restore && !confirm('确定隐藏这条选题记录？可在左侧「已删除」中恢复。')) return
    try {
      await postAction('topics.delete', { id: item.id, restore })
      if (!restore && selectedId === item.id) setSelectedId(null)
    } catch (error) { setProblem(error.message) }
  }

  const allItems = library?.items || []
  const activeItems = useMemo(() => allItems.filter(item => !item.deletedAt), [allItems])
  const deletedItems = useMemo(() => allItems.filter(item => Boolean(item.deletedAt)), [allItems])
  const memberNames = useMemo(() => orderedMemberNames(members, activeItems), [members, activeItems])

  const matchesMember = (item, name = selectedMember) =>
    name === 'all' || itemAuthors(item).includes(name)

  const matchesPeriod = item => {
    if (periodMode === 'favorites') {
      const target = selectedMember === 'all' ? user.name : selectedMember
      return (item.favorites || []).includes(target)
    }
    if (periodMode === 'deleted') return Boolean(item.deletedAt)
    if (periodMode === 'month') return selectedMonth === 'all' || itemMonth(item) === selectedMonth
    if (selectedWeek !== 'all' && itemWeekStart(item) !== selectedWeek) return false
    if (selectedDate !== 'all' && itemCollectedDate(item) !== selectedDate) return false
    return true
  }

  const memberScoped = useMemo(() => {
    const base = periodMode === 'deleted' ? deletedItems : activeItems
    return base.filter(item => matchesMember(item, selectedMember))
  }, [activeItems, deletedItems, periodMode, selectedMember])

  const weeksList = useMemo(() => {
    const set = new Set([currentWeek])
    for (const item of activeItems) set.add(itemWeekStart(item))
    return [...set].sort((a, b) => b.localeCompare(a))
  }, [activeItems, currentWeek])

  const monthsList = useMemo(() => {
    const set = new Set()
    for (const item of activeItems) set.add(itemMonth(item))
    return [...set].sort((a, b) => b.localeCompare(a))
  }, [activeItems])

  const platformsList = useMemo(() => {
    const set = new Set()
    for (const item of memberScoped) {
      if (matchesPeriod(item)) set.add(sourceLabel(item.url))
    }
    return [...set]
  }, [memberScoped, periodMode, selectedWeek, selectedDate, selectedMonth, selectedMember])

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    return memberScoped.filter(item => {
      if (!matchesPeriod(item)) return false
      if (kindFilter && item.category !== kindFilter) return false
      if (platformFilter && sourceLabel(item.url) !== platformFilter) return false
      if (!q) return true
      return [
        item.title || '',
        item.url,
        sourceLabel(item.url),
        primaryOwner(item),
        ...(item.recommendations || []).flatMap(entry => [entry.text, entry.author]),
        ...(item.comments || []).map(c => c.text),
      ].join(' ').toLowerCase().includes(q)
    })
  }, [memberScoped, periodMode, selectedWeek, selectedDate, selectedMonth, kindFilter, platformFilter, query, selectedMember])

  const selected = allItems.find(item => item.id === selectedId)
  const favTargetName = selectedMember === 'all' ? user.name : selectedMember

  function memberCount(name) {
    const pool = periodMode === 'deleted' ? deletedItems : activeItems
    return pool.filter(item => {
      if (name !== 'all' && !itemAuthors(item).includes(name)) return false
      if (periodMode === 'favorites') return (item.favorites || []).includes(name === 'all' ? user.name : name)
      if (periodMode === 'deleted') return true
      if (periodMode === 'month') return selectedMonth === 'all' || itemMonth(item) === selectedMonth
      if (selectedWeek !== 'all' && itemWeekStart(item) !== selectedWeek) return false
      if (selectedDate !== 'all' && itemCollectedDate(item) !== selectedDate) return false
      return true
    })
  }

  const allCount = memberCount('all')
  const currentPeriodSummary = periodMode === 'favorites'
    ? `${favTargetName} 的收藏库`
    : periodMode === 'deleted'
      ? '已删除归档'
      : periodMode === 'month'
        ? (selectedMonth === 'all' ? '全部月份' : selectedMonth)
        : (selectedWeek === 'all' ? '全部周表' : `${topicWeekLabel(selectedWeek)}${selectedDate !== 'all' ? ' · ' + selectedDate.slice(5) : ''}`)

  return <section className="topic-workspace">
    <Card className="topic-collector panel">
      <div className="topic-collector-heading">
        <span className="topic-heading-icon"><Lightbulb size={20}/></span>
        <h2>收集一个好想法</h2>
        <span className="topic-shared"><Users size={14}/>团队共享</span>
      </div>
      <form onSubmit={collect} className="topic-collect-form">
        <div className="topic-input-top">
          <label className="topic-url-field"><Link2 size={16}/><input type="text" aria-label="视频链接或分享口令" placeholder="粘贴视频链接或完整分享口令" maxLength={4000} required value={url} onChange={event => {
            const val = event.target.value
            setUrl(val)
            if (!title) {
              const parsed = extractVideoShare(val)
              if (parsed.title) setTitle(parsed.title)
            }
          }}/></label>
          <input className="topic-title-input" aria-label="视频标题（可选）" placeholder="标题（可选）" maxLength={300} value={title} onChange={event => setTitle(event.target.value)}/>
        </div>
        <div className="topic-reason-row">
          <input aria-label="推荐理由" placeholder={draftCategory === '选题' ? '准备做什么主题、怎么拍？' : '为什么推荐这个视频？'} required maxLength={2000} value={reason} onChange={event => setReason(event.target.value)}/>
          <label className="topic-category-select">
            <select aria-label="选题分类" value={draftCategory} onChange={event => setDraftCategory(event.target.value)}>
              <option value="参考">参考视频</option>
              <option value="选题">选题</option>
            </select>
            <ChevronDown size={14}/>
          </label>
          <Button disabled={busy || !reason.trim() || !url.trim()}><Plus size={16}/>{busy ? '正在收集…' : '添加'}</Button>
        </div>
        {(notice || externalLibrary?.startsWith('https://')) && <div className="topic-collect-foot">
          {notice && <span className="topic-notice-inline" role="status"><Check size={14}/>{notice}</span>}
          {externalLibrary?.startsWith('https://') && <a href={externalLibrary} target="_blank" rel="noopener noreferrer">原团队选题库<ArrowUpRight size={14}/></a>}
        </div>}
      </form>
    </Card>

    {problem && <div className="topic-error" role="alert">{problem}<Button size="sm" variant="outline" onClick={() => refresh()}>重新读取</Button></div>}

    <section className="topic-members-bar" aria-label="按成员分类">
      <button type="button" className="topic-member-card" aria-pressed={selectedMember === 'all'} onClick={() => setSelectedMember('all')}>
        <span className="topic-member-circle is-all" aria-hidden="true"><Users size={18}/></span>
        <div className="topic-member-meta">
          <div className="topic-member-top"><strong>全部成员</strong><span className="topic-member-total">{allCount.length} 条</span></div>
          <small>选题 {allCount.filter(i => i.category === '选题').length} · 参考 {allCount.filter(i => i.category !== '选题').length}</small>
        </div>
      </button>
      {memberNames.map(name => {
        const list = memberCount(name)
        const topicCnt = list.filter(i => i.category === '选题').length
        const refCnt = list.length - topicCnt
        return <button key={name} type="button" className="topic-member-card" aria-label={name} aria-pressed={selectedMember === name} onClick={() => setSelectedMember(name)}>
          <span className="topic-member-circle">{name.slice(-2)}</span>
          <div className="topic-member-meta">
            <div className="topic-member-top">
              <span className="topic-member-total">{list.length} 条</span>
              {name === user.name && <em>我</em>}
            </div>
            <small>选题 {topicCnt} · 参考 {refCnt}</small>
          </div>
        </button>
      })}
    </section>

    <div className="topic-board-layout">
      <Card className={'topic-period-nav panel' + (mobilePeriodOpen ? ' is-mobile-open' : '')}>
        <button type="button" className="topic-period-mobile-toggle" aria-expanded={mobilePeriodOpen} onClick={() => setMobilePeriodOpen(v => !v)}>
          <span><CalendarDays size={14}/>时间与收藏筛选：<strong>{currentPeriodSummary}</strong></span>
          <ChevronDown size={15}/>
        </button>
        <div className="topic-period-body">
        <div className="topic-period-modes" role="tablist" aria-label="时间归档方式">
          <button type="button" role="tab" aria-selected={periodMode === 'week'} onClick={() => { setPeriodMode('week'); setSelectedDate('all') }}>按周表</button>
          <button type="button" role="tab" aria-selected={periodMode === 'month'} onClick={() => setPeriodMode('month')}>按月份</button>
        </div>

        {periodMode === 'week' ? <div className="topic-period-list">
          <button type="button" className="topic-period-item" aria-pressed={selectedWeek === 'all'} onClick={() => { setSelectedWeek('all'); setSelectedDate('all') }}>
            <span>全部周表</span><small>{activeItems.filter(i => matchesMember(i)).length}</small>
          </button>
          {weeksList.map(week => {
            const weekRows = activeItems.filter(i => matchesMember(i) && itemWeekStart(i) === week)
            const active = selectedWeek === week
            return <div key={week} className="topic-week-group">
              <button type="button" className="topic-period-item" aria-pressed={active && selectedDate === 'all'} onClick={() => { setSelectedWeek(week); setSelectedDate('all') }}>
                <span><CalendarDays size={13}/>{topicWeekLabel(week)}{week === currentWeek && <em>本周</em>}</span>
                <small>{weekRows.length}</small>
              </button>
              {active && <div className="topic-day-list">
                {topicWeekDates(week).map(day => {
                  const dayCount = weekRows.filter(i => itemCollectedDate(i) === day).length
                  return <button key={day} type="button" className="topic-day-item" aria-pressed={selectedDate === day} onClick={() => setSelectedDate(selectedDate === day ? 'all' : day)}>
                    <span>{day.slice(5)} {topicDateWeekday(day)}</span>
                    <small>{dayCount}</small>
                  </button>
                })}
              </div>}
            </div>
          })}
        </div> : periodMode === 'month' ? <div className="topic-period-list">
          <button type="button" className="topic-period-item" aria-pressed={selectedMonth === 'all'} onClick={() => setSelectedMonth('all')}>
            <span>全部月份</span><small>{activeItems.filter(i => matchesMember(i)).length}</small>
          </button>
          {monthsList.map(m => <button key={m} type="button" className="topic-period-item" aria-pressed={selectedMonth === m} onClick={() => setSelectedMonth(m)}>
            <span>{m}</span><small>{activeItems.filter(i => matchesMember(i) && itemMonth(i) === m).length}</small>
          </button>)}
        </div> : null}

        <div className="topic-period-extra">
          <button type="button" className="topic-period-item" aria-pressed={periodMode === 'favorites'} onClick={() => setPeriodMode('favorites')}>
            <span><Star size={13}/>{favTargetName} 的收藏库</span>
            <small>{activeItems.filter(i => (i.favorites || []).includes(favTargetName)).length}</small>
          </button>
          <button type="button" className="topic-period-item" aria-pressed={periodMode === 'deleted'} onClick={() => setPeriodMode('deleted')}>
            <span><Trash2 size={13}/>已删除</span>
            <small>{deletedItems.filter(i => matchesMember(i)).length}</small>
          </button>
        </div>
        </div>
      </Card>

      <div className="topic-board-main">
        <div className="topic-toolbar">
          <div className="topic-filter-pills">
            {[['', '全部'], ['选题', '选题'], ['参考', '参考视频']].map(([value, label]) => (
              <button key={value} type="button" aria-pressed={kindFilter === value} onClick={() => setKindFilter(value)}>{label}</button>
            ))}
            {platformsList.length > 0 && <select aria-label="平台筛选" className="topic-platform-select" value={platformFilter} onChange={event => setPlatformFilter(event.target.value)}>
              <option value="">全部平台</option>
              {platformsList.map(p => <option key={p} value={p}>{p}</option>)}
            </select>}
          </div>
          <label className="search topic-search"><Search size={15}/><input aria-label="搜索灵感" placeholder="搜索标题、理由、链接或成员…" value={query} onChange={event => setQuery(event.target.value)}/></label>
        </div>

        <div className="topic-feed">
          {shown.map(item => {
            const isTopic = item.category === '选题'
            const isFav = (item.favorites || []).includes(favTargetName)
            const owner = primaryOwner(item)
            const isOwn = item.owner?.id === user.id || owner === user.name
            const firstRec = item.recommendations?.[0]
            const likesText = item.likesLabel || formatLikes(item.likes)
            const hasPreview = Boolean(item.hasThumb || item.thumbnail)
            const durationText = item.duration ? `${Math.floor(item.duration / 60)}:${String(item.duration % 60).padStart(2, '0')}` : ''
            return <Card key={item.id} className="topic-row panel" onClick={() => { retriedRef.current = ''; setPlayingId(item.id) }}>
              <div className="topic-row-thumb" title="点击播放视频">
                {hasPreview
                  ? <img src={'/api/workbench?topicThumb=1&id=' + encodeURIComponent(item.id) + '&r=' + (library?.revision || 0)} alt={item.title || '视频封面'} loading="lazy"/>
                  : <span className="topic-thumb-placeholder">{item.parseStatus === 'parsing' ? <RefreshCw size={18} className="spin"/> : <Film size={22}/>}</span>}
                <span className="topic-thumb-play"><Play size={14} fill="currentColor"/></span>
                {durationText && <span className="topic-thumb-duration">{durationText}</span>}
              </div>
              <div className="topic-row-main">
                <div className="topic-row-meta">
                  <span className="topic-owner-chip" title={owner}><span className="topic-avatar">{owner.slice(-2)}</span>{owner.length > 2 && owner}</span>
                  <span className="topic-platform-chip">{sourceLabel(item.url)}</span>
                  {item.sourceAuthor && <span className="topic-author-chip">@{item.sourceAuthor}</span>}
                  {likesText && <span className="topic-stat-chip"><Heart size={12}/>{likesText}</span>}
                  {item.publishedAt && <span className="topic-stat-chip">发布 {item.publishedAt}</span>}
                  {item.parseStatus === 'parsing' && <span className="topic-parsing-chip"><RefreshCw size={11} className="spin"/>Agent 读取中…</span>}
                  {(item.recommendations?.length || 0) > 1 && <span className="topic-multi-chip">{item.recommendations.length} 人推荐</span>}
                </div>
                {item.title && <h3 className="topic-row-title">{item.title}</h3>}
                <p className="topic-row-reason">{firstRec?.text || '暂无推荐理由'}</p>
                <div className="topic-row-foot">
                  <a className="topic-row-link" href={item.url} target="_blank" rel="noopener noreferrer" onClick={e => e.stopPropagation()}>
                    <Link2 size={13}/><span>{item.url}</span><ArrowUpRight size={13}/>
                  </a>
                  <div className="topic-row-actions" onClick={e => e.stopPropagation()}>
                    {!item.deletedAt && <>
                      <button type="button" className="topic-icon-btn" onClick={() => setSelectedId(item.id)}>
                        <MessageSquare size={13}/><span>{item.comments?.length || 0}</span>
                      </button>
                      <button type="button" className="topic-icon-btn" title="重新读取封面、点赞与发布时间" disabled={enrichingId === item.id} onClick={() => enrichItem(item.id)}>
                        <RefreshCw size={12} className={enrichingId === item.id ? 'spin' : ''}/>
                      </button>
                      <button type="button" className="topic-icon-btn" onClick={() => setEditItem({ id: item.id, category: item.category, title: item.title || '', recommendation: firstRec?.text || '' })}>
                        <Pencil size={13}/><span>编辑</span>
                      </button>
                    </>}
                  </div>
                </div>
              </div>
              <div className="topic-row-side" onClick={e => e.stopPropagation()}>
                <span className={'topic-kind-badge ' + (isTopic ? 'is-topic' : 'is-reference')}>
                  {isTopic ? <Lightbulb size={13}/> : <Film size={13}/>}
                  {topicCategoryLabel(item.category)}
                </span>
                {!item.deletedAt && <button type="button" className={'topic-side-btn' + (isFav ? ' is-fav' : '')} onClick={e => toggleFavorite(item, e)}>
                  <Star size={13} fill={isFav ? 'currentColor' : 'none'}/>{isFav ? '已收藏' : '收藏'}
                </button>}
                {isOwn && (item.deletedAt
                  ? <button type="button" className="topic-side-btn" onClick={e => toggleDelete(item, true, e)}><RotateCcw size={13}/>恢复</button>
                  : <button type="button" className="topic-side-btn danger" onClick={e => toggleDelete(item, false, e)}><Trash2 size={13}/>删除</button>
                )}
              </div>
            </Card>
          })}

          {!shown.length && <div className="topic-empty">
            <span className="topic-empty-icon"><Bookmark size={28} strokeWidth={1.3}/></span>
            <h2>{!library ? '正在读取选题…' : '当前筛选下暂无记录'}</h2>
            <p>{periodMode === 'week' && selectedWeek !== 'all' ? `本周（${topicWeekLabel(selectedWeek)}）还没有符合条件的选题或参考视频，可在上方粘贴链接直接添加。` : '换个成员、日期或关键词试试。'}</p>
          </div>}
        </div>
      </div>
    </div>

    <Dialog.Root open={Boolean(playingItem)} onOpenChange={open => { if (!open) { setPlayingId(null); setMutedAutoplay(false) } }}>
      <Dialog.Portal><Dialog.Overlay className="dialog-overlay topic-player-overlay"/><Dialog.Content className="topic-player-dialog" aria-describedby={undefined}>
        {playingItem && <>
          <div className="topic-player-stage">
            <Dialog.Close className="topic-player-close" aria-label="关闭播放框"><X size={18}/></Dialog.Close>
            {playingItem.videoUrl ? <>
              <video ref={playerRef} key={playingItem.id + '-' + playSeed}
                src={'/api/workbench?topicMedia=1&id=' + encodeURIComponent(playingItem.id) + '&v=' + playSeed}
                autoPlay playsInline controls
                onError={() => {
                  if (retriedRef.current !== playingItem.id + '-err') {
                    retriedRef.current = playingItem.id + '-err'
                    enrichItem(playingItem.id)
                  }
                }}/>
              {mutedAutoplay && <button type="button" className="topic-unmute-btn" onClick={() => {
                if (playerRef.current) { playerRef.current.muted = false; playerRef.current.play().catch(() => {}) }
                setMutedAutoplay(false)
              }}><Volume2 size={14}/>点击开启声音</button>}
            </> : playingItem.embedUrl ? (
              <iframe src={playingItem.embedUrl} title={playingItem.title || '视频播放'} allow="autoplay; fullscreen; encrypted-media" allowFullScreen/>
            ) : <div className="topic-player-fallback">
              {enrichingId === playingItem.id || playingItem.parseStatus === 'parsing'
                ? <><RefreshCw size={22} className="spin"/><p>正在获取纯净播放流…</p></>
                : <><Film size={26}/><p>该平台暂不支持直链内置播放</p><div className="topic-player-fallback-actions">
                  <Button size="sm" variant="outline" onClick={() => enrichItem(playingItem.id)}><RefreshCw size={13}/>重新读取</Button>
                  <Button size="sm" asChild><a href={playingItem.url} target="_blank" rel="noopener noreferrer">在原平台观看<ArrowUpRight size={14}/></a></Button>
                </div></>}
            </div>}
          </div>
          <div className="topic-player-bar">
            <div className="topic-player-info">
              <Dialog.Title>{playingItem.title || playingItem.recommendations?.[0]?.text || '视频播放'}</Dialog.Title>
              <div className="topic-player-stats">
                <span>{sourceLabel(playingItem.url)}</span>
                {playingItem.sourceAuthor && <span>@{playingItem.sourceAuthor}</span>}
                {(playingItem.likesLabel || formatLikes(playingItem.likes)) && <span><Heart size={12}/>{playingItem.likesLabel || formatLikes(playingItem.likes)}</span>}
                {playingItem.publishedAt && <span>发布 {playingItem.publishedAt}</span>}
              </div>
            </div>
            <div className="topic-player-actions">
              <button type="button" onClick={() => { setPlayingId(null); setSelectedId(playingItem.id) }}><MessageSquare size={14}/>详情与评论（{playingItem.comments?.length || 0}）</button>
              <a href={playingItem.url} target="_blank" rel="noopener noreferrer">原帖<ArrowUpRight size={14}/></a>
            </div>
          </div>
        </>}
      </Dialog.Content></Dialog.Portal>
    </Dialog.Root>

    <Dialog.Root open={Boolean(selected)} onOpenChange={open => { if (!open) { setSelectedId(null); setCommentText('') } }}>
      <Dialog.Portal><Dialog.Overlay className="dialog-overlay"/><Dialog.Content className="dialog-content topic-detail">
        {selected && <>
          <div className="dialog-head">
            <Dialog.Title>{selected.title || '选题详情'}</Dialog.Title>
            <Dialog.Description>{primaryOwner(selected)} · {topicCategoryLabel(selected.category)} · {sourceLabel(selected.url)} · {itemCollectedDate(selected)}</Dialog.Description>
          </div>
          <Dialog.Close className="icon-button dialog-close" aria-label="关闭选题详情"><X size={18}/></Dialog.Close>
          <a className="topic-detail-source" href={selected.url} target="_blank" rel="noopener noreferrer"><Link2 size={16}/><span>{selected.url}</span><ArrowUpRight size={16}/></a>
          <h3>推荐理由 / 选题建议</h3>
          {(selected.recommendations || []).map(entry => <article className="topic-recommendation" key={entry.id}>
            <div><span className="topic-avatar" title={entry.author}>{entry.author.slice(-2)}</span>{entry.author.length > 2 && <strong>{entry.author}</strong>}<time>{itemCollectedDate({ createdAt: entry.createdAt })}</time></div>
            <p>{entry.text}</p>
          </article>)}
          <h3>团队评论（{selected.comments?.length || 0}）</h3>
          <div className="topic-comments-box">
            {(selected.comments || []).length === 0 ? <p className="topic-comments-empty">还没有团队评论，在下方说说你的想法。</p>
              : selected.comments.map(c => <article className="topic-recommendation" key={c.id}>
                <div><span className="topic-avatar" title={c.author}>{c.author.slice(-2)}</span>{c.author.length > 2 && <strong>{c.author}</strong>}<time>{itemCollectedDate({ createdAt: c.createdAt })}</time></div>
                <p>{c.text}</p>
              </article>)}
          </div>
          {!selected.deletedAt && <form className="topic-comment-form" onSubmit={submitComment}>
            <textarea rows={2} value={commentText} maxLength={2000} placeholder="写下评论… 回车发送，Shift + 回车换行"
              onChange={e => setCommentText(e.target.value)}
              onKeyDown={e => { if (isPlainEnter(e)) { e.preventDefault(); submitComment() } }}/>
            <Button size="sm" disabled={commentBusy || !commentText.trim()}><Send size={13}/>发送</Button>
          </form>}
        </>}
      </Dialog.Content></Dialog.Portal>
    </Dialog.Root>

    <Dialog.Root open={Boolean(editItem)} onOpenChange={open => { if (!open) setEditItem(null) }}>
      <Dialog.Portal><Dialog.Overlay className="dialog-overlay"/><Dialog.Content className="dialog-content">
        {editItem && <form className="topic-edit-form" onSubmit={submitEdit}>
          <div className="dialog-head"><Dialog.Title>编辑分类与建议</Dialog.Title><Dialog.Description>在「选题」与「参考视频」之间自由切换</Dialog.Description></div>
          <Dialog.Close className="icon-button dialog-close" aria-label="关闭编辑窗口"><X size={18}/></Dialog.Close>
          <label>内容类型
            <select value={editItem.category} onChange={e => setEditItem(prev => ({ ...prev, category: e.target.value }))}>
              <option value="参考">参考视频</option>
              <option value="选题">选题</option>
            </select>
          </label>
          <label>标题（可选）
            <input value={editItem.title} maxLength={300} onChange={e => setEditItem(prev => ({ ...prev, title: e.target.value }))}/>
          </label>
          <label>推荐理由 / 选题建议
            <textarea rows={3} required maxLength={2000} value={editItem.recommendation} onChange={e => setEditItem(prev => ({ ...prev, recommendation: e.target.value }))}/>
          </label>
          <div className="topic-edit-actions">
            <Button type="button" variant="ghost" size="sm" onClick={() => setEditItem(null)}>取消</Button>
            <Button type="submit" size="sm" disabled={editBusy || !editItem.recommendation.trim()}><Check size={14}/>{editBusy ? '保存中…' : '保存'}</Button>
          </div>
        </form>}
      </Dialog.Content></Dialog.Portal>
    </Dialog.Root>
  </section>
}
