import { Picker } from './components/ui/Picker.jsx'
import React, { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown, ArrowUpRight, CalendarDays, Check, ChevronLeft, ChevronRight, CircleHelp,
  Eye, Forward, Heart, ImageIcon, MessageCircle, RefreshCw, Search, Star, Upload, UserRound, X,
} from 'lucide-react'
import { Alert, EmptyState, Field, Input, Modal, Select, Textarea } from './components/ui/controls.jsx'
import { Button } from './components/ui/button.jsx'
import { TOPIC_TYPE_TAGS, topicWeekStart, topicReasonIssue } from './topic-week.js'
import {
  PLATFORMS, METRICS, isNumber, shortDay, weekLabel, prevDay, stamp, count, percent,
  externalLink, workName, listTitle, metricKeys, representatives, recommendation, hasGain, canRankAuthor, isNewWork,
  indexBoard, boardView,
} from './hot-board-ui.js'
import './hot-board.css'

const localImages = import.meta.glob('./hot-board-media/*.{jpg,webp}', { eager: true, query: '?url', import: 'default' })
const TABS = { authors: '作者涨粉榜', works: '爆款作品榜', topics: '热点话题榜' }
const ICONS = { likes: Heart, views: Eye, saves: Star, comments: MessageCircle, shares: Forward }
const Board = createContext(null)
const rankText = rank => String(rank).padStart(2, '0')
const colorFor = text => Array.from(text || '·').reduce((s, c) => (s * 31 + c.codePointAt(0)) % 359, 0)
const authorName = item => item.author || '作者未标注'
const PAGE_SIZE = 24

function useWeeklyBoard(request, week) {
  const latest = useRef(request)
  latest.current = request
  const [result, setResult] = useState(null)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    let stopped = false
    let timer
    async function load() {
      try {
        const next = await latest.current('hotboard' + (week ? '&week=' + week : ''))
        if (stopped) return
        setResult(next)
        setError('')
        if (next.refreshing) timer = setTimeout(load, 3000)
      } catch (err) {
        if (!stopped) setError(err.message || '榜单加载失败，请重试')
      } finally {
        if (!stopped) setBusy(false)
      }
    }
    setBusy(true)
    setError('')
    load()
    return () => { stopped = true; clearTimeout(timer) }
  }, [week, revision])
  return {
    result, busy, error, reload: () => setRevision(n => n + 1),
    data: !week || result?.week === week ? result : null,
  }
}

function Period({ weeks, week, setWeek }) {
  const current = weeks.indexOf(week)
  const now = topicWeekStart()
  return <div className="hb-period">
    <button aria-label="上一周" title="上一周" disabled={!weeks[current + 1]} onClick={() => setWeek(weeks[current + 1])}>
      <ChevronLeft size={16}/>
    </button>
    <label>
      <CalendarDays size={15}/><span>{weekLabel(week)}</span>
      <Picker aria-label="选择统计周" value={week} onChange={e => setWeek(e.target.value)}>
        {weeks.map(start => <option key={start} value={start}>
          {start === now ? '本周 · 截至昨日　' : ''}{start.slice(0, 4)}　{weekLabel(start)}
        </option>)}
      </Picker>
    </label>
    <button aria-label="下一周" title="下一周" disabled={!weeks[current - 1]} onClick={() => setWeek(weeks[current - 1])}>
      <ChevronRight size={16}/>
    </button>
  </div>
}

function Rules({ board, close }) {
  return <Modal open title="榜单说明" className="hb-dialog" onOpenChange={close}>
    <div className="hb-rules">
      <p>团队周按北京时间周四至下周三统计。打开时默认看上一个完整周，本周只算到昨天。这里展示已收录的 AI 相关作品，排名仅限当前样本。</p>
      <h3>作者涨粉榜</h3>
      <p>按作品分类筛选作者，缺标签时根据标题和话题暂分。跨类作者可进入多个分类，涨粉按整个账号计算。净增取截止日与上周三日终粉丝数之差，增幅为净增除以期初粉丝数。期初为零时不排增幅。缺少日终数据或账号编号时，仅展示已有记录。</p>
      <h3>爆款作品榜</h3>
      <p>按发布日期筛选当周新作，优先取本期最后一次可用记录。截止后补录的作品单独展示，不参与排名。抖音和小红书优先看点赞，B站优先看播放。缺少发布日期或所选指标的作品不排名。原榜名次单独标在来源里。</p>
      <h3>热点话题榜</h3>
      <p>只统计周内发布并采到的作品。同一平台的同一账号在每个话题中只计一次。跨平台账号分开计。与上周的差值只在有记录时展示。</p>
      <p>同平台缺少账号编号时，仅在同一来源、同一期的作者名和粉丝数都一致时合并观察，其余按作品分开统计。</p>
      {board.updatedAt && <small>最近更新　{stamp(board.updatedAt)}（北京时间）</small>}
    </div>
  </Modal>
}

function Filters({ tab, view, state, change }) {
  const workTab = tab === 'works'
  const placeholder = tab === 'topics' ? '搜索话题' : '搜索作者或作品'
  return <div className="hb-controls">
    <div className="hb-platforms" role="group" aria-label="平台">
      {Object.entries(tab === 'topics' ? { all: '全部', ...PLATFORMS } : PLATFORMS).map(([value, label]) =>
        <button key={value} aria-pressed={view.platform === value} onClick={() => change({ platform: value })}>{label}</button>)}
    </div>
    {tab !== 'topics' && <Select aria-label="内容分类" value={state.category || ''} onChange={e => change({ category: e.target.value })}>
      <option value="">全部分类</option>
      {TOPIC_TYPE_TAGS.map(tag => <option key={tag}>{tag}</option>)}
    </Select>}
    {workTab && view.available.length > 1 &&
      <Select aria-label="作品排序" value={view.metric} onChange={e => change({ sorts: { ...state.sorts, [view.platform]: e.target.value } })}>
        {view.available.map(key => <option key={key} value={key}>按{METRICS[key]}数 ↓</option>)}
      </Select>}
    {workTab && view.hasFollowers && <button className="hb-filter" aria-pressed={!!view.low}
      title="只看作者粉丝数低于 1 万的作品" onClick={() => change({ low: !view.low })}>粉丝 &lt; 1 万</button>}
    {workTab && view.hasOfficial && <button className="hb-filter" aria-pressed={!!view.onlyOfficial}
      onClick={() => change({ official: !view.onlyOfficial })}>只看官方榜</button>}
    <div className="hb-search">
      <Search size={15}/>
      <Input aria-label={placeholder} placeholder={tab === 'authors' ? '搜索作者' : tab === 'works' ? '搜索作品' : placeholder} value={state.query || ''}
        onChange={e => change({ query: e.target.value })}/>
      {state.query && <button aria-label="清空搜索" onClick={() => change({ query: '' })}><X size={15}/></button>}
    </div>
  </div>
}

function Scope({ board, view, tab, showRules }) {
  const day = board.asOf && board.asOf >= board.week ? shortDay(board.asOf) : ''
  const ranked = view.rows.filter(row => row.rank).length
  const caption = tab === 'authors' ? ranked + ' 位上榜' + (view.rows.length > ranked ? ' · ' + (view.rows.length - ranked) + ' 条观察记录' : '')
    : tab === 'topics' ? view.rows.length + ' 个话题' + (view.missingIds ? ' · 部分作者缺账号编号' : '')
    : ranked + ' 件上榜' + (view.rows.length > ranked ? ' · ' + (view.rows.length - ranked) + ' 件未排名' : '')
  return <div className="hb-scope">
    <span>{caption}</span>
    <button onClick={showRules} title="榜单说明" aria-label="查看榜单说明">
      {day && board.asOf < board.end ? '截至 ' + day + ' · ' : ''}榜单说明<CircleHelp size={14}/>
    </button>
  </div>
}

function BoardImage({ src, avatar = false, id, platform }) {
  const [broken, setBroken] = useState('')
  const show = src && broken !== src
  const label = avatar ? '暂无作者头像' : '暂无作品封面'
  return <span className={avatar ? 'hb-avatar' : 'hb-art'} style={{ '--hue': colorFor(id) }}
    data-platform={platform} title={show ? undefined : label} aria-hidden="true">
    {show ? <img key={src} loading="lazy" decoding="async" referrerPolicy="no-referrer" alt="" src={src}
      onError={() => setBroken(src)}/> : avatar ? <UserRound size="58%"/> : <ImageIcon size={20}/>}
  </span>
}

function Avatar({ item }) {
  return <BoardImage avatar src={item.avatar} id={item.authorKey || item.key}/>
}

function Cover({ work }) {
  return <BoardImage src={work?.cover} id={work?.key} platform={work?.platform}/>
}

function LinkOut({ url, children, className }) {
  const href = externalLink(url)
  if (!href) return <span className={className}>{children}</span>
  return <a href={href} className={className} target="_blank" rel="noopener noreferrer">{children}<ArrowUpRight size={14}/></a>
}

function SourceLine({ work, all = false }) {
  const { openWork } = useContext(Board)
  const sources = [...(work.sources || [])].sort((a, b) => Number(b.day === work.day) - Number(a.day === work.day))
  if (!sources.length) return all ? null : <span className="hb-sources">来源待核</span>
  return <div className={'hb-sources' + (all ? ' is-all' : '')}>
    {(all ? sources : sources.slice(0, 1)).map((source, i) =>
      <LinkOut key={i} url={source.url} className="hb-source">
        <span>{source.name || '来源'}{source.day ? ' · ' + (all ? source.day : shortDay(source.day)) : ''}
          {all && source.official ? ' · 官方榜' : ''}
          {isNumber(source.rank) ? ' · 原榜第 ' + source.rank + ' 名' : ''}</span>
      </LinkOut>)}
    {!all && sources.length > 1 && <button onClick={() => openWork(work)} aria-label="查看全部来源">+{sources.length - 1}</button>}
  </div>
}

function Metrics({ work, metric, all = false }) {
  const keys = [...new Set([metric, ...metricKeys(work.platform), ...Object.keys(METRICS)])].filter(key => isNumber(work[key]))
  if (!keys.length) return null
  return <div className={'hb-metrics' + (all ? ' is-all' : '')}>
    {(all ? keys : keys.slice(0, 2)).map(key => {
      const Icon = ICONS[key]
      const label = METRICS[key] + ' ' + work[key].toLocaleString('zh-CN')
      return <span key={key} title={label} aria-label={label} className={metric === key ? 'is-metric' : ''}>
        <Icon size={15}/>{all ? label : count(work[key])}
      </span>
    })}
  </div>
}

function WorkActions({ work, small = false }) {
  const { canAdd, added, openReason } = useContext(Board)
  const saved = work.inLibrary || added.has(work.key)
  const valid = externalLink(work.url)
  return <div className={'hb-actions' + (small ? ' is-small' : '')}>
    {(saved || (canAdd && valid)) &&
      <button disabled={saved} onClick={() => openReason(work)}>{saved && <Check size={13}/>}{saved ? '已在参考库' : '加入参考库'}</button>}
    {valid && <LinkOut url={valid}>查看原作</LinkOut>}
  </div>
}

function WorkRow({ item, rank, metric }) {
  const { openWork, openAuthor, index, data } = useContext(Board)
  const author = index.byAuthor.get(item.authorKey)
  const title = workName(item)
  const status = item.day > data.asOf ? shortDay(item.day) + ' 补录'
    : !item.publishedDay ? '发布日期待核' : !isNewWork(item, data) ? '往期发布' : '缺少' + (METRICS[metric] || '互动') + '数据'
  return <article className="hb-work-row">
    <b className="hb-number">{rank ? rankText(rank) : '—'}</b>
    <div className="hb-work-main" data-platform={item.platform}>
      <button className="hb-work-title" title={title} onClick={() => openWork(item)}>
        <Cover work={item}/>
        <strong>{listTitle(title)}</strong>
      </button>
      <div className="hb-attribution">
        <button className="hb-byline" title={author ? '查看作者与关联作品' : undefined}
          disabled={!author} onClick={() => openAuthor(author)}>
          <Avatar item={item}/><span>{authorName(item)}</span>
        </button>
        {isNumber(item.followers) && <span>{count(item.followers)} 粉丝</span>}
        {item.publishedDay && <span title={item.publishedDay}>{shortDay(item.publishedDay)} 发布</span>}
        {!rank && <span className="hb-supplement">{status}</span>}
      </div>
    </div>
    <SourceLine work={item}/>
    <div className="hb-work-stats">
      {isNumber(item[metric]) ? <Metrics work={item} metric={metric}/> : '—'}
    </div>
    <WorkActions work={item} small/>
  </article>
}

function WorkList({ rows, metric }) {
  return <div className="hb-works">
    <div className="hb-work-head">
      <span>排名</span><span>作品 / 作者</span><span>数据来源</span>
      <span>{METRICS[metric] || '互动'}{metric && <ArrowDown size={13}/>}</span><span>操作</span>
    </div>
    {rows.map(row => <WorkRow key={row.item.key} {...row} metric={metric}/>)}
  </div>
}

function WorkDialog({ work, close }) {
  const title = workName(work)
  return <Modal open title="作品详情" className="hb-dialog" onOpenAutoFocus={event => event.preventDefault()} onOpenChange={close}>
    <div className="hb-work-overview">
      <Cover work={work}/>
      <div>
        <h3>{title}</h3>
        <p className="hb-detail-author"><Avatar item={work}/>{PLATFORMS[work.platform]} · {authorName(work)}{isNumber(work.followers) ? ' · ' + count(work.followers) + ' 粉丝' : ''}</p>
        <p>{work.publishedDay ? work.publishedDay + ' 发布' : '发布日期未核实'}</p>
      </div>
    </div>
    <div className="hb-record">
      <Metrics work={work} all/>
      {(work.observedAt || work.day) && <p>采样时间　{stamp(work.observedAt || work.day)}</p>}
      {work.tags?.length > 0 && <p>分类{work.typeTags?.length ? '' : '（暂分）'}　{work.tags.join('、')}</p>}
      {work.topic && <p>话题　{work.topic}</p>}
      {work.evidence && work.evidence !== title && <p>{work.evidence}</p>}
    </div>
    {work.sources?.length > 0 && <section className="hb-origin"><h3>来源与日期</h3><SourceLine work={work} all/></section>}
    <WorkActions work={work}/>
  </Modal>
}

function ReasonDialog({ work, onAdd, finish, close }) {
  const [reason, setReason] = useState(() => recommendation(work))
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  async function submit(event) {
    event.preventDefault()
    if (pending) return
    const issue = topicReasonIssue(reason, work.url, work.title)
    if (issue) return setError(issue)
    setPending(true)
    try {
      await onAdd(work, reason.trim())
      finish(work)
    } catch (err) {
      setError(err.message || '加入失败，请重试')
      setPending(false)
    }
  }
  return <Modal open className="hb-dialog" title="加入参考库" onOpenChange={() => !pending && close()}>
    <form className="hb-reason" onSubmit={submit}>
      <strong>{workName(work)}</strong>
      <Field label="推荐理由" error={error}>
        <Textarea rows={3} value={reason} disabled={pending} onChange={e => { setReason(e.target.value); setError('') }}/>
      </Field>
      <div className="vf-modal-actions">
        <Button type="button" variant="outline" disabled={pending} onClick={close}>取消</Button>
        <Button type="submit" disabled={pending}>{pending ? '正在加入…' : '确认加入'}</Button>
      </div>
    </form>
  </Modal>
}

function Growth({ value }) {
  return <b className="hb-gain" data-increase={value > 0} title={String(value)}>{count(value, true)}</b>
}

function Trend({ author }) {
  const points = author.trend
  const [focus, setFocus] = useState(null)
  if (!points.length) return <p className="hb-muted">暂无粉丝记录</p>
  const last = points[points.length - 1]
  if (points.length === 1) return <p className="hb-muted">仅有 {shortDay(last.day)} 的记录，粉丝 {last.followers.toLocaleString('zh-CN')} 人</p>
  const start = Date.parse(points[0].day)
  const days = (Date.parse(last.day) - start) / 86400000
  const values = points.map(point => point.followers)
  const min = Math.min(...values)
  const max = Math.max(...values)
  const coords = points.map(point => ({
    ...point,
    x: 22 + (Date.parse(point.day) - start) / 86400000 / days * 292,
    y: min === max ? 53 : 92 - (point.followers - min) / (max - min) * 78,
  }))
  const current = coords[focus] || last
  return <figure className="hb-chart">
    <figcaption><span>粉丝数</span>{shortDay(current.day)}　{current.followers.toLocaleString('zh-CN')} 人</figcaption>
    <svg viewBox="0 0 336 123" role="img" aria-label="粉丝数变化">
      {[14, 40, 66, 92].map(y => <path key={y} className="hb-grid-line" d={'M8 ' + y + ' H328'}/>)}
      {coords.slice(1).map(({ x, y, day }, i) => {
        const prev = coords[i]
        const gap = prevDay(day) !== prev.day
        return <g key={day}>
          {!gap && <path fill="currentColor" opacity=".08" d={`M${prev.x} 98 V${prev.y} L${x} ${y} V98 Z`}/>}
          <line x1={prev.x} x2={x} y1={prev.y} y2={y} stroke="currentColor" strokeWidth="2" strokeDasharray={gap ? '4 5' : undefined}/>
        </g>
      })}
      {coords.map(({ x, y, day, followers }, i) => <g key={day} tabIndex="0" role="img"
        aria-label={day + ' 粉丝 ' + followers} onMouseEnter={() => setFocus(i)} onMouseLeave={() => setFocus(null)}
        onFocus={() => setFocus(i)} onBlur={() => setFocus(null)} onClick={() => setFocus(i)}>
        <circle cx={x} cy={y} r={focus === i ? 4.5 : 3.3} stroke="currentColor" strokeWidth="2" fill="var(--card)"/>
        <text x={x} y="116" textAnchor="middle">{shortDay(day)}</text>
        <rect x={x - 19} width="38" height="120" fill="transparent"/>
      </g>)}
    </svg>
  </figure>
}

function Related({ item, topic }) {
  const [expanded, setExpanded] = useState(false)
  const { openWork, data } = useContext(Board)
  const reps = topic ? representatives(item.works) : item.works.slice(0, 3)
  const works = expanded ? item.works : reps
  return <div className="hb-related">
    <h3>{topic && !expanded ? '代表作' : '关联作品'}</h3>
    {works.map(work => <div key={work.key} className="hb-linked-work">
      <button className="hb-linked" title={workName(work)} onClick={() => openWork(work)}>
        <Cover work={work}/>
        <span className="hb-linked-body">
          <strong>{listTitle(workName(work))}</strong>
          <span className={topic ? 'hb-detail-author' : undefined}>{topic ? <><Avatar item={work}/>{PLATFORMS[work.platform]} · {authorName(work)}</> : work.day > data.asOf ? shortDay(work.day) + ' 补录' : work.publishedDay ? shortDay(work.publishedDay) + ' 发布' : '发布日期待核'}</span>
          <Metrics work={work}/>
        </span>
      </button>
      <SourceLine work={work}/>
      <WorkActions small work={work}/>
    </div>)}
    {item.works.length > reps.length && <Button className="hb-more" variant="outline"
      onClick={() => setExpanded(v => !v)}>{expanded ? '收起' : '查看全部 ' + item.works.length + ' 件作品'}</Button>}
  </div>
}

function AuthorDetail({ author }) {
  const { data } = useContext(Board)
  const complete = canRankAuthor(author, data)
  const first = author.trend[0]
  const last = author.trend[author.trend.length - 1]
  const partial = !complete && author.trend.length >= 2
  return <>
    <div className="hb-profile">
      <Avatar item={author}/>
      <div>
        <h2>{authorName(author)}</h2>
        <p>{PLATFORMS[author.platform]} · {complete ? <>
          {data.asOf < data.end ? '截至昨日净增' : '周净增'} <Growth value={author.gain}/>
          {isNumber(author.rate) && <>　增幅 {percent(author.rate)}</>}
        </> : partial ? <>{shortDay(first.day)} 至 {shortDay(last.day)} 实测变化 <Growth value={last.followers - first.followers}/></> : '未参与排名'}</p>
      </div>
    </div>
    {complete && <p className="hb-muted">{shortDay(prevDay(data.week))} 日终 {author.startFollowers.toLocaleString('zh-CN')} 人　→　{shortDay(data.asOf)} 日终 {author.endFollowers.toLocaleString('zh-CN')} 人</p>}
    {author.inferred ? <p className="hb-muted">同一期同名且粉丝数相同，暂合并展示。</p> :
      !complete && partial && !hasGain(author) && <p className="hb-muted">缺少{!isNumber(author.startFollowers) && !isNumber(author.endFollowers) ? '期初和期末' : !isNumber(author.startFollowers) ? '期初' : '期末'}日终粉丝数，暂不计算周涨粉。</p>}
    <Trend author={author}/>
    <Related item={author}/>
  </>
}

function TopicDetail({ topic }) {
  const counts = Object.keys(PLATFORMS).map(platform => ({
    platform, n: new Set(topic.works.filter(w => w.platform === platform).map(w => w.authorKey)).size,
  })).filter(row => row.n).sort((a, b) => b.n - a.n)
  const cover = topic.works.find(work => work.cover) || topic.works[0]
  return <>
    <div className="hb-profile">
      <Cover work={cover}/>
      <div>
        <h2>{topic.topic}</h2>
        <p>{counts.length} 个平台 · {topic.authorCount} 位作者 · {topic.works.length} 件作品</p>
      </div>
    </div>
    {isNumber(topic.previousCount) && <p className="hb-muted">上周同期 {topic.previousCount} 位作者　变化 <Growth value={topic.authorCount - topic.previousCount}/></p>}
    <div className="hb-bars" aria-label="各平台作者数">
      {counts.map(({ platform, n }) => <div key={platform}>
        <span>{PLATFORMS[platform]}</span>
        <span style={{ width: n / counts[0].n * 100 + '%' }}/>
        <b>{n}</b>
      </div>)}
    </div>
    <Related item={topic} topic/>
  </>
}

function AuthorRow({ item, rank }) {
  const { data } = useContext(Board)
  const sample = item.trend[item.trend.length - 1]
  const work = item.works.find(w => isNewWork(w, data)) || item.works[0]
  const delta = item.trend.length >= 2 ? sample.followers - item.trend[0].followers : null
  return <>
    {rank && <b className="hb-number">{rankText(rank)}</b>}
    <span className="hb-identity">
      <Avatar item={item}/>
      <span><strong>{authorName(item)}</strong>
        <small>{isNumber(item.startFollowers) ? '期初 ' + count(item.startFollowers) + ' 粉丝' :
          sample ? (item.trend.length > 1 ? shortDay(item.trend[0].day) + ' – ' : '') + shortDay(sample.day) : item.undated ? '发布日期待核' : work.day > data.asOf ? shortDay(work.day) + ' 补录' : item.works.length + ' 件作品'}</small>
      </span>
    </span>
    {rank ? <>
      <Growth value={item.gain}/><span>{percent(item.rate)}</span>
    </> : <>
      <span>{sample ? count(sample.followers) : '—'}</span>
      <span>{isNumber(delta) ? <Growth value={delta}/> : '—'}</span>
    </>}
    <span className="hb-example" title={work && workName(work)}>
      <Cover work={work}/><span>{listTitle(workName(work))}</span>
    </span>
  </>
}

function TopicRow({ item, rank }) {
  const work = item.works.find(work => work.cover) || item.works[0]
  return <>
    <b className="hb-number">{rankText(rank)}</b>
    <span className="hb-identity">
      <Cover work={work}/><strong>{item.topic}</strong>
    </span>
    <b>{item.authorCount}</b>
    <span>{item.works.length}</span>
  </>
}

function RankList({ topic, rows, selected, sort, metric, open }) {
  const partial = !rows[0].rank
  const { data } = useContext(Board)
  const countable = rows.some(({ item }) => item.trend?.length)
  const sortable = (key, label) => <button onClick={() => sort(key)} aria-pressed={metric === key}>
    {label}{metric === key && <ArrowDown size={14}/>}
  </button>
  return <div className={'hb-table ' + (topic ? 'hb-topics' : partial ? 'hb-partial' : 'hb-authors')} data-records={countable}>
    <div className="hb-columns">
      {!partial && <span>排名</span>}
      {topic ? <><span>话题</span><span>作者数 <ArrowDown size={14}/></span><span>作品数</span></> :
        <>
          <span>作者</span>
          {partial ? <><span>最近粉丝</span><span>实测变化</span></> :
            <>{sortable('gain', data.asOf < data.end ? '净增' : '周净增')}{sortable('rate', '增幅')}</>}
          <span className="hb-example">代表作</span>
        </>}
    </div>
    {rows.map(row => <button key={row.item.key} className="hb-row" aria-pressed={selected?.key === row.item.key} onClick={() => open(row.item)}>
      {topic ? <TopicRow {...row}/> : <AuthorRow {...row}/>}
    </button>)}
  </div>
}

function ResultList({ view, tab, state, change, compact }) {
  const { mobileDetail, setMobileDetail } = useContext(Board)
  const workTab = tab === 'works'
  const topic = tab === 'topics'
  const { rows, metric } = view
  const limit = state.limit || PAGE_SIZE
  const visible = rows.slice(0, limit)
  const ranked = visible.filter(row => row.rank)
  const partial = visible.filter(row => !row.rank)
  const selected = compact ? mobileDetail : state.selected === null ? null :
    (rows.find(row => row.item.key === state.selected) || rows[0])?.item
  const open = item => compact ? setMobileDetail(item) : change({ selected: item.key }, true)
  const close = () => change({ selected: null }, true)
  function section(list) {
    if (!list.length) return null
    if (workTab) return <WorkList rows={list} metric={metric}/>
    return <RankList rows={list} topic={topic} selected={selected} open={open} metric={metric} sort={sort => change({ sort })}/>
  }
  const divided = !compact && !workTab && selected
  return <div className={'hb-results' + (divided ? ' is-split' : '')}>
    <div className="hb-list">
      {section(ranked)}
      {partial.length > 0 && <>
        <div className="hb-unranked">
          <strong>{workTab ? '未排名作品' : '作者观察'}</strong>
          <span>{workTab ? '补录或数据不全' :
            metric === 'rate' ? '缺少日终记录或期初粉丝为零' : '实测变化不计入周涨粉'}</span>
          {metric === 'rate' && !ranked.length && <button onClick={() => change({ sort: 'gain' })}>改看净增</button>}
        </div>
        {section(partial)}
      </>}
      {rows.length > limit && <Button variant="outline" className="hb-more" onClick={() => change({ limit: limit + PAGE_SIZE }, true)}>
        加载更多（剩余 {rows.length - limit}）
      </Button>}
    </div>
    {divided && <aside key={selected.key} className="hb-side">
      <button className="hb-dismiss" aria-label="关闭详情" onClick={close}><X size={17}/></button>
      {topic ? <TopicDetail topic={selected}/> : <AuthorDetail author={selected}/>}
    </aside>}
  </div>
}

function NoResults({ data, view, state, reset, previous }) {
  if (state.category || state.query || view.low || view.onlyOfficial) {
    return <EmptyState title="没有符合条件的结果" action={<Button variant="outline" size="sm" onClick={reset}>清空筛选</Button>}/>
  }
  if (data.refreshing) return <EmptyState title="正在更新本期数据…"/>
  if (!data.asOf || data.asOf < data.week) {
    return <EmptyState title="本周还没有完整的一天" action={previous && <Button variant="outline" onClick={previous}>查看上周</Button>}>
      周四开始新的一周，周五起可查看本周数据。
    </EmptyState>
  }
  if (view.undated) return <EmptyState title="暂无可排名的话题">
    {view.undated} 条作品的发布日期待核，暂不计入本周话题。
  </EmptyState>
  return <EmptyState title={(PLATFORMS[view.platform] || '') + '本期暂无符合条件的记录'}>
    {view.platform ? '可以切换平台或统计周查看。' : '可以切换统计周查看。'}
  </EmptyState>
}

export default function HotBoard({ request, canAdd, onAdd, canImport, onImport }) {
  const container = useRef(null)
  const [compact, setCompact] = useState(false)
  const [week, setWeek] = useState('')
  const { data, result, busy, error, reload } = useWeeklyBoard(request, week)
  const [choice, choose] = useState('')
  const [filters, setFilters] = useState({})
  const [rules, setRules] = useState(false)
  const [mobileDetail, setMobileDetail] = useState(null)
  const [work, openWork] = useState(null)
  const [reason, openReason] = useState(null)
  const [added, setAdded] = useState(new Set())
  const [importError, setImportError] = useState('')
  const [imported, setImported] = useState(false)
  const [importing, setImporting] = useState(false)
  const index = useMemo(() => data ? indexBoard(data, localImages) : null, [data])
  const tab = choice || index?.defaultTab || 'works'
  const state = filters[tab] || {}
  const view = useMemo(() => data ? boardView(data, index, tab, state) : null, [data, index, tab, state])
  const period = week || result?.week
  const weeks = result?.weeks || []
  const previous = weeks[weeks.indexOf(period) + 1]

  useLayoutEffect(() => {
    const element = container.current
    const check = () => setCompact(element.clientWidth < 860)
    check()
    const resize = new ResizeObserver(check)
    resize.observe(element)
    return () => resize.disconnect()
  }, [])

  useEffect(() => {
    if (!imported) return
    const timer = setTimeout(() => setImported(false), 3000)
    return () => clearTimeout(timer)
  }, [imported])

  function change(delta, keepList = false) {
    choose(tab)
    setFilters(current => ({
      ...current, [tab]: { ...current[tab], ...(!keepList && { selected: undefined, limit: PAGE_SIZE }), ...delta },
    }))
  }

  function changeWeek(start) {
    choose(tab)
    setWeek(start)
    setFilters(current => Object.fromEntries(Object.entries(current).map(([key, value]) =>
      [key, { ...value, limit: PAGE_SIZE, selected: undefined }])))
  }

  async function importData() {
    setImportError('')
    setImported(false)
    setImporting(true)
    try {
      if (await onImport()) {
        setImported(true)
        reload()
      }
    } catch (err) {
      setImportError(err.message || '导入失败，请重试')
    } finally {
      setImporting(false)
    }
  }

  function finish(work) {
    openReason(null)
    setAdded(current => new Set(current).add(work.key))
    reload()
  }
  const context = { data, index, added, canAdd, openWork, openReason, mobileDetail, setMobileDetail, openAuthor: setMobileDetail }
  return <section className="hb-shell" ref={container} aria-label="热点榜单">
    <div className="hb-panel">
      <div className="hb-head">
        <div className="hb-tabs" role="group" aria-label="榜单类型">
          {Object.entries(TABS).map(([value, label]) =>
            <button key={value} aria-pressed={tab === value} onClick={() => choose(value)}>{label}</button>)}
        </div>
        <div className="hb-management">
          {period && <Period weeks={weeks} week={period} setWeek={changeWeek}/>}
          <button aria-label="刷新榜单" title={data?.updatedAt ? '上次更新 ' + stamp(data.updatedAt) : '刷新榜单'}
            disabled={busy} className="hb-refresh" onClick={reload}>
            <RefreshCw size={15} className={busy || (data?.refreshing && !error) ? 'is-spinning' : ''}/>
          </button>
          {canImport && <button className="hb-import" disabled={importing} onClick={importData}><Upload size={14}/>导入数据</button>}
        </div>
      </div>
      {(error || importError) && <Alert tone="error">{error || importError}</Alert>}
      {imported && <Alert tone="success">导入成功</Alert>}
      {data?.warning && <Alert tone="warning">{data.warning}</Alert>}
      {!data && !error && <div className="hb-loading" role="status">正在加载榜单…</div>}
      {data && <Board.Provider value={context}>
        <Filters tab={tab} view={view} state={state} change={change}/>
        <Scope board={data} view={view} tab={tab} showRules={() => setRules(true)}/>
        {view.rows.length ? <ResultList tab={tab} view={view} state={state} change={change} compact={compact}/> :
          <NoResults data={data} view={view} state={state} previous={previous && (() => changeWeek(previous))}
            reset={() => change({ query: '', category: '', low: false, official: false })}/>}
        {rules && <Rules board={data} close={() => setRules(false)}/>}
        {mobileDetail && <Modal open title={mobileDetail.works && mobileDetail.topic ? '话题详情' : '作者详情'}
          className="hb-dialog hb-detail" onOpenChange={() => setMobileDetail(null)} onOpenAutoFocus={e => e.preventDefault()}>
          {mobileDetail.topic ? <TopicDetail topic={mobileDetail}/> : <AuthorDetail author={mobileDetail}/>}
        </Modal>}
        {work && <WorkDialog work={work} close={() => openWork(null)}/>}
        {reason && <ReasonDialog work={reason} onAdd={onAdd} finish={finish} close={() => openReason(null)}/>}
      </Board.Provider>}
    </div>
  </section>
}
