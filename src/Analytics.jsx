import { DateInput } from './components/ui/DateInput.jsx'
import { Picker } from './components/ui/Picker.jsx'
import { pageResult } from './page-data.js'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { usePageState } from './Account.jsx'
import {
  AlertCircle, ArrowDown, ArrowDownUp, ArrowUp, ArrowUpRight, BarChart3,
  CalendarDays, ChevronRight, CircleHelp, Compass, Eye, FileSpreadsheet, FileVideo,
  FolderKanban, Heart, Layers, Lightbulb, Radio, RefreshCw, Search, TrendingUp, Upload, Users, X,
} from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { Card } from './components/ui/card.jsx'
import { Select } from './components/ui/controls.jsx'
import { FileDrop } from './FileDrop.jsx'
import {
  accountSparkline, accountValues, addSeparate, chartTicks, computeWorkBenchmark,
  contentEngagement, contentEngagementMeta, contentInteractionRate, dailyPoints,
  dateWithin, deduplicateContents, emptySnapshot, exactNumber, formatDay,
  formatRangeLabel, generateAnalyticsInsights, groupContentsByProject, makeRange,
  makeSample, metricNumber, metrics, metricSummary, MILESTONE_LABELS, platforms,
  safeSnapshot, snapshotLagDays, sourceState,
} from './analytics-data.js'
import { mergeSnapshots, parseAnalyticsBuffer } from './analytics-import.js'
import { projectWorks, workKey } from './studio-links.js'
import './analytics.css'

const tabs = [['overview', '总览'], ['accounts', '账号数据'], ['contents', '内容数据']]
const periodOptions = [
  [7, '近 7 日'],
  [30, '近 30 日'],
  [90, '近 90 日'],
  ['all', '全部时间'],
  ['custom', '自定义'],
]
const metricIcons = { views: Eye, impressions: Radio, engagement: Heart, netFollowers: Users, published: FileVideo }
const platformMap = Object.fromEntries(platforms.map(platform => [platform.id, platform]))
const publishedLabel = item => (item.published || '未标日期') + (item.time ? ' ' + item.time : '')
const metricLabel = (value, approximate = false) => (approximate && Number.isFinite(value) ? '约 ' : '') + metricNumber(value)
const itemExternalUrl = item => item?.url || item?.link || item?.shareUrl || item?.resolvedUrl || ''

function readHashAnalyticsProject() {
  if (typeof window === 'undefined') return ''
  const match = window.location.hash.match(/^#analytics\/([^/?#]+)/)
  return match ? decodeURIComponent(match[1]) : ''
}

function PlatformName({ id }) {
  const platform = platformMap[id]
  return platform ? <span className="analytics-platform"><i style={{ background: platform.color }}/>{platform.name}</span> : '—'
}

function Empty({ children, action }) {
  return <div className="analytics-empty"><BarChart3 size={21}/><p>{children}</p>{action}</div>
}

function Delta({ comparison, deltaDiff, unit = '' }) {
  if (Number.isFinite(deltaDiff)) {
    const Icon = deltaDiff >= 0 ? ArrowUp : ArrowDown
    const sign = deltaDiff > 0 ? '+' : ''
    return <span className={deltaDiff >= 0 ? 'analytics-up' : 'analytics-down'}>
      <Icon size={12}/>{sign}{exactNumber(deltaDiff)}{unit ? ' ' + unit : ''}
    </span>
  }
  if (!Number.isFinite(comparison)) return <span className="analytics-muted">暂无上期对比</span>
  const Icon = comparison >= 0 ? ArrowUp : ArrowDown
  return <span className={comparison >= 0 ? 'analytics-up' : 'analytics-down'}>
    <Icon size={12}/>{Math.abs(comparison).toFixed(Math.abs(comparison) % 1 === 0 ? 0 : 1)}%
  </span>
}

function BenchmarkBadge({ benchmark }) {
  if (!benchmark) return null
  if (benchmark.kind === 'climbing') {
    return <span className="analytics-bench-badge is-climbing" title={`发布刚满 ${benchmark.ageDays} 天，同账号历史作品均值为 ${exactNumber(benchmark.baselineViews)} 次`}>
      新发爬坡
    </span>
  }
  if (benchmark.kind === 'same-age') {
    const isStrong = benchmark.ratio >= 1.15
    const isSoft = benchmark.ratio < 0.85
    const label = benchmark.ratio >= 1
      ? `${benchmark.ageLabel} · 上期 ${benchmark.ratio.toFixed(1)}x`
      : `${benchmark.ageLabel} · 上期 ${Math.round(benchmark.ratio * 100)}%`
    return <span
      className={'analytics-bench-badge' + (isStrong ? ' is-strong' : isSoft ? ' is-soft' : '')}
      title={`同天数对比：上一期「${benchmark.baselineTitle}」在${benchmark.ageLabel}为 ${exactNumber(benchmark.baselineViews)} 次，本期${benchmark.ageLabel}为 ${exactNumber(benchmark.currentViews)} 次`}>
      {label}
    </span>
  }
  if (benchmark.kind === 'peer-avg') {
    const isStrong = benchmark.ratio >= 1.2
    const isSoft = benchmark.ratio < 0.8
    const label = benchmark.ratio >= 1
      ? `同号均值 ${benchmark.ratio.toFixed(1)}x`
      : `均值 ${Math.round(benchmark.ratio * 100)}%`
    return <span
      className={'analytics-bench-badge' + (isStrong ? ' is-strong' : isSoft ? ' is-soft' : '')}
      title={`同账号其他作品平均观看 ${exactNumber(benchmark.baselineViews)} 次`}>
      {label}
    </span>
  }
  return null
}

function Sparkline({ series, color = 'var(--primary)' }) {
  if (!Array.isArray(series) || series.length < 3) {
    return <span className="analytics-muted">—</span>
  }
  const w = 96
  const h = 28
  const vals = series.map(s => s.value)
  const lo = Math.min(...vals)
  const hi = Math.max(...vals)
  const x = i => (i / (series.length - 1)) * (w - 4) + 2
  const y = v => h - 4 - (hi === lo ? 0.5 : (v - lo) / (hi - lo)) * (h - 8)
  const coords = vals.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ')
  const metricName = metrics.find(m => m.id === series[0].metric)?.short || '趋势'
  const summaryTip = `近 ${series.length} 天${metricName}：${metricNumber(vals[0])} → ${metricNumber(vals.at(-1))}`

  return <svg className="analytics-sparkline" viewBox={`0 0 ${w} ${h}`} width={w} height={h} role="img" aria-label={summaryTip}>
    <title>{summaryTip}</title>
    <polygon points={`${x(0).toFixed(1)},${h - 2} ${coords} ${x(series.length - 1).toFixed(1)},${h - 2}`} fill={color} fillOpacity="0.14"/>
    <polyline points={coords} fill="none" stroke={color} strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round"/>
  </svg>
}

function InsightsPanel({ insights, sample }) {
  if (!Array.isArray(insights) || !insights.length) return null
  return <Card className="panel analytics-panel analytics-insights-card">
    <div className="analytics-insights-head">
      <span><Lightbulb size={15}/> 运营数据小结</span>
      {sample && <small className="analytics-muted">基于示例数据自动演算</small>}
    </div>
    <div className="analytics-insights-grid">
      {insights.map(item => (
        <div key={item.id} className="analytics-insight-item">
          <em className={'analytics-insight-tag tone-' + (item.tone || 'info')}>{item.tag}</em>
          <p>{item.text}</p>
        </div>
      ))}
    </div>
  </Card>
}

function Metrics({ summary, totalAccounts, activeMetric, onSelectMetric }) {
  return <div className="analytics-kpis">
    {metrics.map(metric => {
      const amount = summary[metric.id] || { value: null, comparison: null, deltaDiff: null, coverage: 0, approximate: false }
      const Icon = metricIcons[metric.id]
      const selected = activeMetric === metric.id
      const hasCompare = Number.isFinite(amount.comparison) || Number.isFinite(amount.deltaDiff)
      return <Card key={metric.id}
        role="button"
        tabIndex={0}
        aria-pressed={selected}
        onClick={() => onSelectMetric?.(metric.id)}
        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelectMetric?.(metric.id) } }}
        className={'analytics-kpi analytics-kpi-clickable' + (selected ? ' is-selected' : '')}>
        <div>
          <span><Icon size={17}/>{metric.label}</span>
          <span title={metric.description} aria-label={metric.description} onClick={e => e.stopPropagation()}><CircleHelp size={13}/></span>
        </div>
        <strong>{metricLabel(amount.value, amount.approximate)}</strong>
        <small>
          <Delta comparison={amount.comparison} deltaDiff={amount.deltaDiff} unit={metric.unit}/>
          {hasCompare && ' 较上期'}
          {totalAccounts > 0 && amount.coverage < totalAccounts && <span className="analytics-muted"> · {amount.coverage}/{totalAccounts} 个账号</span>}
          {amount.partialDays && amount.coverage > 0 && <span className="analytics-muted" title="部分账号在所选周期内仅有部分日期上报"> · 含部分天数</span>}
        </small>
      </Card>
    })}
  </div>
}

function Trend({ points, metric, change }) {
  const [focused, setFocused] = useState(null)
  const containerRef = useRef(null)
  const [boxWidth, setBoxWidth] = useState(680)

  useEffect(() => {
    const el = containerRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(entries => {
      const w = entries[0]?.contentRect?.width
      if (w && w >= 240) setBoxWidth(Math.round(Math.min(760, Math.max(320, w))))
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  useEffect(() => { setFocused(null) }, [metric, points.length])

  const knownIndices = useMemo(
    () => points.map((item, idx) => (Number.isFinite(item.value) ? idx : -1)).filter(idx => idx >= 0),
    [points]
  )
  const known = knownIndices.map(idx => points[idx])
  const rawMax = known.length ? Math.max(...known.map(item => item.value)) : 1
  const rawMin = known.length ? Math.min(...known.map(item => item.value)) : 0
  const ticks = useMemo(() => chartTicks(rawMin, rawMax), [rawMin, rawMax])
  const top = ticks[0] ?? Math.max(1, rawMax)
  const bottom = ticks.at(-1) ?? Math.min(0, rawMin)
  const span = Math.max(1, top - bottom)

  const hasReleaseMarks = useMemo(() => points.some(p => p.publishedWorks?.length > 0), [points])
  const width = boxWidth
  const height = width < 440 ? 204 : 222
  const left = width < 440 ? 48 : 56
  const right = 16
  const topPad = hasReleaseMarks ? 22 : 14
  const plotHeight = height - topPad - 34
  const x = index => left + (width - left - right) * index / Math.max(1, points.length - 1)
  const y = value => topPad + ((top - value) * plotHeight) / span
  const baselineY = y(Math.max(bottom, Math.min(top, 0)))

  const groups = points.reduce((segments, row, index) => {
    if (!Number.isFinite(row.value)) {
      if (segments.at(-1)?.length) segments.push([])
    } else {
      segments.at(-1).push({ ...row, index })
    }
    return segments
  }, [[]]).filter(segment => segment.length)

  const releaseMarkers = useMemo(() => {
    const out = []
    let lastLabelX = -1e9
    const minGap = width < 560 ? 165 : 148
    points.forEach((pt, idx) => {
      if (!pt.publishedWorks?.length) return
      const px = x(idx)
      const showLabel = width >= 420 && px - lastLabelX >= minGap
      if (showLabel) lastLabelX = px
      const firstTitle = pt.publishedWorks[0].shortTitle
      const label = pt.publishedWorks.length > 1 ? `${firstTitle} +${pt.publishedWorks.length - 1}` : firstTitle
      out.push({ idx, px, py: Number.isFinite(pt.value) ? y(pt.value) : null, label: showLabel ? label : '', count: pt.publishedWorks.length })
    })
    return out
  }, [points, width, top, bottom])

  const showYear = points.length > 1 && points[0]?.day?.slice(0, 4) !== points.at(-1)?.day?.slice(0, 4)
  const tickCount = width < 420 ? 3 : 4
  const axisDays = [...new Set(
    Array.from({ length: tickCount }, (_, i) => Math.round(((points.length - 1) * i) / Math.max(1, tickCount - 1)))
  )].filter(index => index >= 0 && points[index])

  function focusNearest(targetIndex) {
    if (!knownIndices.length) return setFocused(null)
    if (Number.isFinite(points[targetIndex]?.value)) return setFocused(targetIndex)
    let best = knownIndices[0]
    let minDiff = Math.abs(targetIndex - best)
    for (const idx of knownIndices) {
      const diff = Math.abs(targetIndex - idx)
      if (diff < minDiff) { best = idx; minDiff = diff }
    }
    setFocused(best)
  }

  function pointer(event) {
    const bounds = event.currentTarget.getBoundingClientRect()
    if (!bounds.width) return
    const rx = ((event.clientX - bounds.left) * width) / bounds.width
    const approx = Math.max(0, Math.min(points.length - 1, Math.round(((rx - left) / Math.max(1, width - left - right)) * (points.length - 1))))
    focusNearest(approx)
  }

  function handleKeyDown(event) {
    if (!['ArrowLeft', 'ArrowRight'].includes(event.key) || !knownIndices.length) return
    event.preventDefault()
    const currentPos = focused !== null ? knownIndices.indexOf(focused) : -1
    if (currentPos === -1) {
      setFocused(event.key === 'ArrowLeft' ? knownIndices.at(-1) : knownIndices[0])
      return
    }
    const nextPos = Math.max(0, Math.min(knownIndices.length - 1, currentPos + (event.key === 'ArrowLeft' ? -1 : 1)))
    setFocused(knownIndices[nextPos])
  }

  const point = focused === null ? null : points[focused]
  const active = Number.isFinite(point?.value) ? point : null
  const metricMeta = metrics.find(item => item.id === metric) || metrics[0]
  const title = metricMeta.label
  const unit = metricMeta.unit || '次'

  const activeWorksText = active?.publishedWorks?.length
    ? ` · 当日发布：「${active.publishedWorks[0].shortTitle}」${active.publishedWorks.length > 1 ? `等 ${active.publishedWorks.length} 条` : ''}`
    : ''

  return <Card className="panel analytics-panel">
    <div className="panel-head">
      <div>
        <h2>数据趋势</h2>
      </div>
      <div className="analytics-head-actions">
        {hasReleaseMarks && <span className="analytics-release-legend"><i/>发布作品日</span>}
        <Picker className="analytics-select" aria-label="趋势指标" value={metric} onChange={event => { setFocused(null); change(event.target.value) }}>
          {metrics.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
        </Picker>
      </div>
    </div>
    <div ref={containerRef} className="analytics-trend-wrap">
      {known.length ? <div className="analytics-trend">
        <div className="analytics-tooltip" aria-live="polite">
          {active
            ? `${formatDay(active.day, true)} · ${exactNumber(active.value)} ${unit}${active.partial ? `（含 ${active.reportedCount}/${active.totalAccounts} 个账号）` : ''}${activeWorksText}`
            : '指向折线或按左右方向键查看单日明细'}
        </div>
        <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={title + '每日趋势'} tabIndex="0"
          onPointerMove={pointer} onPointerDown={pointer} onPointerLeave={() => setFocused(null)}
          onKeyDown={handleKeyDown}>
          {ticks.map(val => {
            const position = y(val)
            const isZeroLine = val === 0 && bottom < 0 && top > 0
            return <g key={val}>
              <text x={left - 8} y={position + 4} textAnchor="end">{metricNumber(val)}</text>
              <line x1={left} y1={position} x2={width - right} y2={position}
                className={isZeroLine ? 'analytics-zeroline' : 'analytics-gridline'}/>
            </g>
          })}
          {releaseMarkers.map(mk => (
            <g key={'rel-' + mk.idx} className="analytics-release-mark">
              <line x1={mk.px} y1={topPad - 4} x2={mk.px} y2={topPad + plotHeight} className="analytics-release-line"/>
              {mk.label && (
                <text x={mk.px} y={topPad - 8} textAnchor={mk.idx > points.length - 3 ? 'end' : mk.idx < 2 ? 'start' : 'middle'} className="analytics-release-label">
                  {mk.label}
                </text>
              )}
            </g>
          ))}
          {groups.map(group => {
            const coordinates = group.map(row => `${x(row.index)},${y(row.value)}`).join(' ')
            return <g key={group[0].day}>
              <polygon className="analytics-area" points={`${x(group[0].index)},${baselineY} ${coordinates} ${x(group.at(-1).index)},${baselineY}`}/>
              <polyline className="analytics-trend-line" points={coordinates}/>
              {group.length === 1 && <circle cx={x(group[0].index)} cy={y(group[0].value)} r="3.5" className="analytics-trend-dot"/>}
            </g>
          })}
          {releaseMarkers.map(mk => mk.py !== null && (
            <circle key={'reldot-' + mk.idx} cx={mk.px} cy={mk.py} r="3.4" className="analytics-release-dot"/>
          ))}
          {axisDays.map((index, pos) => {
            const anchor = pos === 0 && axisDays.length > 1 ? 'start' : pos === axisDays.length - 1 && axisDays.length > 1 ? 'end' : 'middle'
            return <text key={points[index].day} x={x(index)} y={height - 10} textAnchor={anchor}>{formatDay(points[index].day, showYear)}</text>
          })}
          {active && <g>
            <line x1={x(focused)} y1={topPad} x2={x(focused)} y2={topPad + plotHeight} className="analytics-crosshair"/>
            <circle cx={x(focused)} cy={y(active.value)} r="4.5" className="analytics-trend-dot"/>
          </g>}
        </svg>
      </div> : <Empty>当前范围没有逐日的{title}数据</Empty>}
    </div>
  </Card>
}

function PlatformTotals({ snapshot, allAccounts, range, platform, metric, onPlatform, sample }) {
  const metricMeta = metrics.find(m => m.id === metric) || metrics[0]
  const rows = platforms.map(item => {
    const list = allAccounts.filter(acc => acc.platform === item.id)
    const value = addSeparate(list.map(acc => accountValues(snapshot, acc.id, range).values[metric]))
    return { ...item, count: list.length, value }
  })
  const ceiling = Math.max(1, ...rows.map(item => Math.abs(item.value || 0)))
  return <Card className="panel analytics-panel">
    <div className="panel-head">
      <div><h2>平台表现 <span className="count-tag">{metricMeta.short}</span></h2></div>
      {platform && <button type="button" className="text-button" onClick={() => onPlatform('')}>显示全部</button>}
    </div>
    <div className="analytics-platform-list">
      {rows.map(item => {
        const isSelected = platform === item.id
        const isDimmed = Boolean(platform && !isSelected)
        const barWidth = Number.isFinite(item.value) ? Math.min(100, (100 * Math.abs(item.value)) / ceiling) : 0
        return <button key={item.id} type="button"
          className={'analytics-platform-row' + (isDimmed ? ' is-dimmed' : '')}
          onClick={() => onPlatform(isSelected ? '' : item.id)}
          aria-label={item.name + ' · ' + (Number.isFinite(item.value) ? exactNumber(item.value) : item.count ? '暂无统计' : '待接入')}
          aria-pressed={isSelected}>
          <PlatformName id={item.id}/>
          <span className="analytics-platform-bar"><i style={{ width: barWidth + '%', background: item.color }}/></span>
          <strong>{Number.isFinite(item.value) ? metricNumber(item.value) : item.count ? '暂无统计' : '待接入'}</strong>
        </button>
      })}
    </div>
    {(sample || platform) && (
      <div className="analytics-panel-foot">{sample ? '当前为示例数据，点击平台可筛选。' : '当前仅看所选平台，再次点击可恢复全部。'}</div>
    )}
  </Card>
}

function SourceCard({ snapshot, sample, reload, refreshing, onOpenImport, localSyncCapable }) {
  return <Card className="panel analytics-panel">
    <div className="panel-head">
      <div>
        <h2>平台数据来源</h2>
        <p>{sample ? '上方正在展示示例数据；以下为后台真实快照接入状态' : '各平台快照接入状态与创作者后台快捷入口'}</p>
      </div>
      <div className="analytics-head-actions">
        <Button size="sm" variant="outline" onClick={onOpenImport}>
          {localSyncCapable ? <><Compass size={14}/>本机同步 / 导入表格</> : <><Upload size={14}/>导入后台表格</>}
        </Button>
        <Button size="sm" variant="outline" onClick={() => reload()} disabled={refreshing}><RefreshCw size={14}/>{refreshing ? '读取中…' : '重新读取快照'}</Button>
      </div>
    </div>
    <div className="analytics-sources">
      {platforms.map(platform => {
        const state = sourceState(snapshot, platform.id)
        const count = (snapshot?.accounts || []).filter(a => a.platform === platform.id).length
        return <div key={platform.id}>
          <PlatformName id={platform.id}/>
          <span className={'analytics-source-state' + (state === '已读取快照' ? ' ready' : '')}>
            {state}{count > 0 ? ` (${count})` : ''}
          </span>
          {platform.source
            ? <a href={platform.source} target="_blank" rel="noopener noreferrer">打开创作者后台 <ArrowUpRight size={13}/></a>
            : <span/>}
        </div>
      })}
    </div>
  </Card>
}

function ImportDrawer({ open, onClose, onImported, localSyncCapable }) {
  const [defaultPlatform, setDefaultPlatform] = useState('')
  const [defaultAccountName, setDefaultAccountName] = useState('')
  const [replaceMode, setReplaceMode] = useState(false)
  const [selectedSyncPlats, setSelectedSyncPlats] = useState(['xhs', 'douyin', 'bilibili', 'channels'])
  const [busy, setBusy] = useState(false)
  const [syncingLocal, setSyncingLocal] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [syncReport, setSyncReport] = useState([])

  if (!open) return null

  function toggleSyncPlat(id) {
    setSelectedSyncPlats(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id])
  }

  async function handleLocalEgoSync() {
    if (!selectedSyncPlats.length) {
      setError('请至少勾选一个需要本机读取的平台')
      return
    }
    setSyncingLocal(true)
    setError('')
    setNotice('')
    setSyncReport([])
    try {
      const response = await fetch('/api/workbench?analyticsLocalSync=1', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ platforms: selectedSyncPlats }),
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || '本机读取创作者后台失败')
      setSyncReport(Array.isArray(result.report) ? result.report : [])
      if (result.snapshot && result.snapshot.kind === 'backend') {
        setNotice(`本机只读采集并合并完成：当前共 ${result.stats?.accounts ?? result.snapshot.accounts.length} 个账号、${result.stats?.contents ?? result.snapshot.contents.length} 条作品`)
        onImported(result.snapshot)
      } else {
        setNotice('已完成检查，本次未读到新登录的后台数据，请查看下方各平台状态')
      }
    } catch (err) {
      setError(err.message || '唤起本机 Ego Lite 失败')
    } finally {
      setSyncingLocal(false)
    }
  }

  async function handleFiles(files) {
    if (!files?.length) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      let combined = null
      for (const file of files) {
        if (file.size > 15 * 1024 * 1024) throw new Error(`文件「${file.name}」超过 15 MB 上限，请拆分后导入`)
        const bytes = new Uint8Array(await file.arrayBuffer())
        const parsed = await parseAnalyticsBuffer(bytes, {
          fileName: file.name,
          defaultPlatform,
          defaultAccountName,
        })
        combined = combined ? mergeSnapshots(combined, parsed) : parsed
      }
      if (!combined || combined.kind === 'empty') {
        throw new Error('所选文件中没有可导入的账号或作品数据')
      }
      const response = await fetch('/api/workbench?analyticsImport=1', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          snapshot: combined,
          mode: replaceMode ? 'replace' : 'merge',
          fileName: files.map(f => f.name).join('、'),
        }),
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || '导入保存失败，请稍后重试')
      setNotice(`已成功${replaceMode ? '覆盖' : '增量合并'}导入：当前共 ${result.stats.accounts} 个账号、${result.stats.contents} 条作品、${result.stats.daily} 条逐日记录`)
      onImported(result.snapshot)
    } catch (err) {
      setError(err.message || '解析数据文件失败')
    } finally {
      setBusy(false)
    }
  }

  const anyBusy = busy || syncingLocal

  return <Card className="panel analytics-panel analytics-import-panel">
    <div className="panel-head">
      <div>
        <h2><FileSpreadsheet size={17}/> 数据同步与表格导入</h2>
        <p>默认按「账号 + 作品编号」增量合并，保留历史作品与已有曝光、完播率指标</p>
      </div>
      <Button size="sm" variant="ghost" onClick={onClose} aria-label="收起导入面板"><X size={16}/></Button>
    </div>

    {localSyncCapable && (
      <div className="analytics-local-sync-box">
        <div className="analytics-local-sync-info">
          <strong><Compass size={15}/> 本机 Ego Lite 创作者后台低频只读采集</strong>
          <small>低频只读已登录的创作者后台（不访问消费者主站），建议每天最多同步 1 次。</small>
        </div>
        <div className="analytics-local-sync-actions">
          <div className="analytics-plat-checks">
            {platforms.map(p => (
              <label key={p.id} className="analytics-checkbox">
                <input type="checkbox" checked={selectedSyncPlats.includes(p.id)} onChange={() => toggleSyncPlat(p.id)} disabled={anyBusy}/>
                <span>{p.name}</span>
              </label>
            ))}
          </div>
          <Button size="sm" variant="outline" onClick={handleLocalEgoSync} disabled={anyBusy}>
            <RefreshCw size={14}/>{syncingLocal ? '正在慢速读取后台（约 30~50 秒）…' : '立即本机只读同步'}
          </Button>
        </div>
        {syncReport.length > 0 && (
          <ul className="analytics-sync-report">
            {syncReport.map(r => (
              <li key={r.platform} data-status={r.status}>{r.message}</li>
            ))}
          </ul>
        )}
      </div>
    )}

    <div className="analytics-import-controls">
      <label>
        <span>表格默认平台（表格未含平台信息时使用）</span>
        <Picker className="analytics-select" value={defaultPlatform} onChange={e => setDefaultPlatform(e.target.value)} disabled={anyBusy}>
          <option value="">自动根据文件名与表头识别</option>
          {platforms.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </Picker>
      </label>
      <label>
        <span>账号名称（选填，区分同平台多账号）</span>
        <input className="analytics-input" value={defaultAccountName} onChange={e => setDefaultAccountName(e.target.value)} placeholder="留空则从表格读取或使用默认名" maxLength={60} disabled={anyBusy}/>
      </label>
      <label className="analytics-checkbox">
        <input type="checkbox" checked={replaceMode} onChange={e => setReplaceMode(e.target.checked)} disabled={anyBusy}/>
        <span>全量替换现有快照（默认增量合并）</span>
      </label>
    </div>
    <div className="analytics-import-drop">
      <FileDrop
        label={busy ? '正在解析并合并数据…' : '点击选择或拖入 .xlsx / .csv / .tsv / .json 文件（可多选）'}
        hint="支持四平台后台导出的作品表、每日账号数据表及标准快照文件"
        accept=".xlsx,.csv,.tsv,.json"
        multiple
        disabled={anyBusy}
        onFiles={handleFiles}
      />
    </div>
    {error && <p className="form-error analytics-import-msg" role="alert">{error}</p>}
    {notice && <p className="analytics-import-ok analytics-import-msg" role="status">{notice}</p>}
  </Card>
}

const contentColumns = [
  { id: 'views', label: '观看 / 阅读' },
  { id: 'impressions', label: '曝光' },
  { id: 'engagement', label: '互动' },
  { id: 'interactionRate', label: '互动率' },
  { id: 'gained', label: '作品涨粉' },
]

function contentValue(item, id) {
  if (id === 'engagement') return contentEngagement(item)
  if (id === 'interactionRate') return contentInteractionRate(item)
  return item[id]
}

const SOURCE_LABELS = {
  manual: '手动关联',
  link: '发布链接匹配',
  snapshot: '快照指定',
  archived: '历史备份留存',
}

function WorkMilestones({ item }) {
  const milestones = item?.milestones
  if (!milestones || typeof milestones !== 'object') return null
  const entries = Object.entries(MILESTONE_LABELS)
    .filter(([bucket]) => milestones[bucket] && Number.isFinite(milestones[bucket].views))
    .map(([bucket, label]) => ({ bucket, label, ...milestones[bucket] }))
  if (!entries.length) return null

  return <div className="analytics-milestones">
    <span className="analytics-milestones-title"><TrendingUp size={13}/> 发布后阶段表现（用于同天数复盘对比）</span>
    <div className="analytics-milestones-list">
      {entries.map(m => (
        <div key={m.bucket} className="analytics-milestone-chip">
          <strong>{m.label}</strong>
          <span>观看 {metricNumber(m.views)}</span>
          {Number.isFinite(m.likes) && <small>赞 {metricNumber(m.likes)}</small>}
          {Number.isFinite(m.saves) && <small>藏 {metricNumber(m.saves)}</small>}
        </div>
      ))}
    </div>
  </div>
}

function WorkAssociation({ item, projects, owners, save, sample }) {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const sortedProjects = useMemo(
    () => [...projects].sort((a, b) => (b.month || '').localeCompare(a.month || '') || (a.name || '').localeCompare(b.name || '')),
    [projects]
  )
  if (sample) {
    return <div className="studio-association"><span className="analytics-muted">当前为示例作品，切回后台真实快照后可关联工作台项目。</span></div>
  }
  const match = owners?.get(workKey(item))
  const owner = match?.owner || ''
  const source = match?.source || ''
  const project = projects.find(row => row.id === owner)

  async function change(nextProjectId) {
    if (nextProjectId === owner) return
    if (!save) return
    setBusy(true)
    setError('')
    try {
      const targetProjectId = nextProjectId || owner
      if (!targetProjectId) return
      await save('workflow.work', targetProjectId, {
        accountId: item.accountId,
        contentId: item.id,
        detach: !nextProjectId,
        rebind: Boolean(nextProjectId && owner && nextProjectId !== owner),
      })
    } catch (err) {
      setError(err.message || '保存作品关联失败')
    } finally {
      setBusy(false)
    }
  }

  return <div className="studio-association">
    <span>关联项目</span>
    {projects.length ? <Picker className="analytics-select" aria-label="作品关联项目" value={owner} disabled={busy} onChange={e => change(e.target.value)}>
      <option value="">{owner ? '— 解除项目关联 —' : '选择要关联的项目…'}</option>
      {sortedProjects.map(row => <option key={row.id} value={row.id}>{row.name}{row.month ? ' · ' + row.month : ''}</option>)}
    </Picker> : <span className="analytics-muted">工作台暂无项目</span>}
    {owner && (
      <Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => change('')}>
        解除关联
      </Button>
    )}
    {owner && source && <span className="analytics-assoc-tag">{SOURCE_LABELS[source] || '已关联'}</span>}
    {owner && !project && <span className="analytics-warn-tag">原关联项目已不存在，可换绑或解除</span>}
    {project && <a href={'#studio/' + owner + '/retrospective'}>查看项目复盘 ↗</a>}
    {error && <span role="alert" className="form-error">{error}</span>}
  </div>
}

function ProjectPlatformMatrix({ groups, projects, allContents, snapshotEnd, selectedProjectId, onSelectProject, save }) {
  const [unbindingKey, setUnbindingKey] = useState('')
  const visible = selectedProjectId && selectedProjectId !== '__linked__' && selectedProjectId !== '__unlinked__'
    ? groups.filter(g => g.projectId === selectedProjectId)
    : groups

  async function detachFromMatrix(projectId, item) {
    if (!save || !projectId || !item?.accountId || !item?.id) return
    const key = workKey(item)
    setUnbindingKey(key)
    try {
      await save('workflow.work', projectId, {
        accountId: item.accountId,
        contentId: item.id,
        detach: true,
      })
    } finally {
      setUnbindingKey('')
    }
  }

  if (!visible.length) {
    const targetProject = projects.find(p => p.id === selectedProjectId)
    return <Card className="panel analytics-panel">
      <div className="panel-head">
        <div>
          <h2>{targetProject ? `「${targetProject.name}」四平台表现对比` : '项目跨平台表现对比'}</h2>
          <p>将同一项目的各平台发布作品归并，横向对比四平台播放、曝光、互动与涨粉</p>
        </div>
      </div>
      <Empty>{targetProject ? `项目「${targetProject.name}」暂未关联任何平台作品。可在下方作品列表点「详情」绑定，或在项目发布节点登记作品链接。` : '当前筛选范围内暂无已关联项目的作品'}</Empty>
    </Card>
  }

  return <div className="analytics-project-groups">
    {visible.map(group => <Card key={group.projectId} className="panel analytics-panel analytics-project-card">
      <div className="panel-head">
        <div>
          <h2>
            <FolderKanban size={16}/> {group.project.name}
            <span className="count-tag">{group.platformCount}/4 平台 · {group.items.length} 条作品</span>
          </h2>
          <p>
            {group.project.month ? group.project.month + ' · ' : ''}
            四平台合计：观看 <strong>{metricNumber(group.views)}</strong> · 曝光 <strong>{metricNumber(group.impressions)}</strong> · 互动 <strong>{metricNumber(group.engagement)}</strong> · 涨粉 <strong>{metricNumber(group.gained)}</strong>
          </p>
        </div>
        <div className="analytics-head-actions">
          {selectedProjectId !== group.projectId && onSelectProject && (
            <Button size="sm" variant="outline" onClick={() => onSelectProject(group.projectId)}>只看此项目</Button>
          )}
          <a className="analytics-ext-link" href={'#studio/' + group.projectId + '/retrospective'}>打开项目复盘 <ArrowUpRight size={13}/></a>
        </div>
      </div>
      <div className="analytics-platform-matrix">
        {platforms.map(plat => {
          const entries = group.byPlatform[plat.id] || []
          if (!entries.length) {
            return <div key={plat.id} className="analytics-matrix-cell is-empty">
              <div className="analytics-matrix-head"><PlatformName id={plat.id}/><span className="analytics-muted">未关联作品</span></div>
            </div>
          }
          const views = addSeparate(entries.map(e => e.item.views))
          const engMetas = entries.map(e => contentEngagementMeta(e.item))
          const eng = addSeparate(engMetas.map(m => m.value))
          const engPartial = engMetas.some(m => m.partial && Number.isFinite(m.value))
          const gained = addSeparate(entries.map(e => e.item.gained))
          const primary = entries[0].item
          const link = itemExternalUrl(primary)
          const bench = primary.archivedFromSnapshot ? null : computeWorkBenchmark(primary, allContents, snapshotEnd)
          return <div key={plat.id} className="analytics-matrix-cell">
            <div className="analytics-matrix-head">
              <PlatformName id={plat.id}/>
              <div className="analytics-matrix-actions">
                {primary.archivedFromSnapshot && save && entries.length === 1 && (
                  <button
                    type="button"
                    className="text-button analytics-unbind-inline"
                    disabled={unbindingKey === workKey(primary)}
                    onClick={() => detachFromMatrix(group.projectId, primary)}>
                    {unbindingKey === workKey(primary) ? '解除中…' : '解除关联'}
                  </button>
                )}
                {link && <a href={link} target="_blank" rel="noopener noreferrer">原帖 <ArrowUpRight size={12}/></a>}
              </div>
            </div>
            <strong className="analytics-matrix-title" title={primary.title}>{primary.title}{entries.length > 1 ? ` 等 ${entries.length} 条` : ''}</strong>
            {(primary.archivedFromSnapshot || bench) && (
              <div className="analytics-work-title-row">
                {primary.archivedFromSnapshot && <span className="analytics-bench-badge is-archived" title="该作品已从当前快照移除，保留项目历史备份">历史备份</span>}
                {bench && <BenchmarkBadge benchmark={bench}/>}
              </div>
            )}
            <dl className="analytics-matrix-stats">
              <div><dt>观看</dt><dd>{metricNumber(views)}</dd></div>
              <div><dt>互动</dt><dd>{metricLabel(eng, engPartial)}</dd></div>
              <div><dt>涨粉</dt><dd>{metricNumber(gained)}</dd></div>
              <div>
                <dt>{Number.isFinite(primary.completion) ? '完播率' : '点击率'}</dt>
                <dd>{Number.isFinite(primary.completion) ? primary.completion + '%' : Number.isFinite(primary.coverCtr) ? primary.coverCtr + '%' : '—'}</dd>
              </div>
            </dl>
          </div>
        })}
      </div>
    </Card>)}
  </div>
}

function Contents({
  rows, allContents, snapshotEnd, accounts, compact = false, open, association, sample,
  query, onQuery, sort, onSort, direction, onDirection,
  typeFilter, onTypeFilter, projectFilter, onProjectFilter,
  viewMode, onViewMode, expanded, onExpanded,
}) {
  const [limit, setLimit] = useState(50)
  useEffect(() => { setLimit(50) }, [query, typeFilter, projectFilter, sort, direction])

  const accountMap = useMemo(() => Object.fromEntries(accounts.map(row => [row.id, row])), [accounts])
  const owners = association?.owners
  const projects = association?.projects || []
  const projectMap = useMemo(() => Object.fromEntries(projects.map(p => [p.id, p])), [projects])

  const benchmarkMap = useMemo(() => {
    const sourcePool = allContents?.length ? allContents : rows
    return new Map(rows.map(item => [workKey(item), computeWorkBenchmark(item, sourcePool, snapshotEnd)]))
  }, [rows, allContents, snapshotEnd])

  const filtered = useMemo(() => rows.filter(item => {
    if (query.trim()) {
      const q = query.trim().toLowerCase()
      const accName = accountMap[item.accountId]?.name?.toLowerCase() || ''
      const projName = projectMap[owners?.get(workKey(item))?.owner]?.name?.toLowerCase() || ''
      if (!String(item.title || '').toLowerCase().includes(q) && !accName.includes(q) && !projName.includes(q)) return false
    }
    if (!compact && typeFilter && item.type !== typeFilter) return false
    if (!compact && projectFilter) {
      const ownerId = owners?.get(workKey(item))?.owner || ''
      if (projectFilter === '__linked__' && !ownerId) return false
      if (projectFilter === '__unlinked__' && ownerId) return false
      if (projectFilter !== '__linked__' && projectFilter !== '__unlinked__' && ownerId !== projectFilter) return false
    }
    return true
  }), [rows, query, compact, typeFilter, projectFilter, accountMap, projectMap, owners])

  const list = useMemo(() => [...filtered].sort((a, b) => {
    if (sort === 'published') {
      if (!a.published && !b.published) return 0
      if (!a.published) return 1
      if (!b.published) return -1
      return direction * publishedLabel(a).localeCompare(publishedLabel(b))
    }
    const one = contentValue(a, sort)
    const two = contentValue(b, sort)
    if (!Number.isFinite(one)) return Number.isFinite(two) ? 1 : 0
    if (!Number.isFinite(two)) return -1
    return direction * (one - two)
  }), [filtered, sort, direction])

  function sortBy(id) {
    if (id === sort) onDirection(-direction)
    else { onSort(id); onDirection(-1) }
  }

  const projectGroups = useMemo(
    () => (!compact && !sample ? groupContentsByProject(filtered, accounts, projects, owners) : []),
    [compact, sample, filtered, accounts, projects, owners]
  )

  const detailFields = [
    ['点赞', 'likes'],
    ['评论', 'comments'],
    ['收藏', 'saves'],
    ['分享', 'shares'],
    ['视频完播率', 'completion', '%'],
    ['封面点击率', 'coverCtr', '%'],
    ['人均观看时长', 'averageWatch', ' 秒'],
    ['投币', 'coins'],
    ['弹幕', 'danmaku'],
  ]

  const compactTitle = direction > 0 ? '表现靠后的作品' : '表现靠前的作品'
  const visibleRows = compact ? list.slice(0, 5) : list.slice(0, limit)
  const colSpanCount = contentColumns.length + 3
  const isProjectsView = !compact && viewMode === 'projects'
  const showSingleProjectMatrix = !compact && !sample && !isProjectsView && Boolean(projectFilter && !['__linked__', '__unlinked__'].includes(projectFilter))

  const contentsHeader = (
    <div className="panel-head analytics-contents-head">
      <div>
        <h2>
          {compact ? compactTitle : '内容表现'}{' '}
          <span className="count-tag">
            {compact && list.length > 5
              ? `前 5 / 共 ${list.length}`
              : isProjectsView && !sample
                ? `${projectGroups.length} 个项目 · ${list.length} 条`
                : list.length}
          </span>
        </h2>
        {!compact && <p>按首发日期筛选，选「全部时间」可查全部历史作品</p>}
      </div>
      {compact ? (
        <Button variant="outline" size="sm" onClick={open}>查看全部内容数据 <ChevronRight size={14}/></Button>
      ) : (
        <div className="analytics-content-tools">
          {(!sample && (projects.length > 0 || viewMode === 'projects')) && (
            <div className="tabs analytics-view-switch" aria-label="内容展示维度">
              <button type="button" className={viewMode === 'works' ? 'active' : ''} aria-pressed={viewMode === 'works'} onClick={() => onViewMode('works')}>单条作品</button>
              <button type="button" className={viewMode === 'projects' ? 'active' : ''} aria-pressed={viewMode === 'projects'} onClick={() => onViewMode('projects')}><Layers size={13}/>按项目四平台对比</button>
            </div>
          )}
          <Picker className="analytics-select" aria-label="作品体裁筛选" value={typeFilter} onChange={e => onTypeFilter(e.target.value)}>
            <option value="">全部体裁</option>
            <option value="视频">视频</option>
            <option value="图文">图文</option>
          </Picker>
          {!sample && projects.length > 0 && (
            <Picker className="analytics-select" aria-label="关联项目筛选" value={projectFilter} onChange={e => onProjectFilter(e.target.value)}>
              <option value="">全部项目归属</option>
              <option value="__linked__">已关联项目的作品</option>
              <option value="__unlinked__">未关联项目的作品</option>
              {projects.map(p => <option key={p.id} value={p.id}>{p.name}{p.month ? ' · ' + p.month : ''}</option>)}
            </Picker>
          )}
          <label className="analytics-content-search">
            <Search size={15}/>
            <input aria-label="搜索作品标题" value={query} onChange={event => onQuery(event.target.value)} placeholder="搜索标题、账号或项目"/>
            {query && <button type="button" className="analytics-clear-btn" aria-label="清空搜索" onClick={() => onQuery('')}><X size={13}/></button>}
          </label>
        </div>
      )}
    </div>
  )

  return <>
    {showSingleProjectMatrix && (
      <ProjectPlatformMatrix
        groups={projectGroups}
        projects={projects}
        allContents={allContents}
        snapshotEnd={snapshotEnd}
        selectedProjectId={projectFilter}
        onSelectProject={onProjectFilter}
        save={association?.save}
      />
    )}

    {isProjectsView ? <>
      <Card className="panel analytics-panel analytics-contents-toolbar-card">
        {contentsHeader}
      </Card>
      {!sample ? (
        <ProjectPlatformMatrix
          groups={projectGroups}
          projects={projects}
          allContents={allContents}
          snapshotEnd={snapshotEnd}
          selectedProjectId={projectFilter}
          onSelectProject={onProjectFilter}
          save={association?.save}
        />
      ) : (
        <Card className="panel analytics-panel">
          <Empty action={<Button size="sm" variant="outline" onClick={() => onViewMode('works')}>返回单条作品列表</Button>}>
            当前处于示例数据预览，切回真实快照或导入后台表格后即可按项目对比四平台表现。
          </Empty>
        </Card>
      )}
    </> : <Card className="panel analytics-panel">
      {contentsHeader}

      {list.length ? <>
        <div className="table-scroll">
          <table className="analytics-content-table">
            <thead>
              <tr>
                <th className="analytics-sticky-col">作品 / 账号</th>
                <th aria-sort={sort === 'published' ? (direction === -1 ? 'descending' : 'ascending') : 'none'}>
                  <button type="button" onClick={() => sortBy('published')}>
                    首发日期 {sort === 'published' ? (direction < 0 ? <ArrowDown size={12}/> : <ArrowUp size={12}/>) : <ArrowDownUp size={12}/>}
                  </button>
                </th>
                {contentColumns.map(item => (
                  <th key={item.id} aria-sort={sort === item.id ? (direction === -1 ? 'descending' : 'ascending') : 'none'}>
                    <button type="button" onClick={() => sortBy(item.id)}>
                      {item.label} {sort === item.id ? (direction < 0 ? <ArrowDown size={12}/> : <ArrowUp size={12}/>) : <ArrowDownUp size={12}/>}
                    </button>
                  </th>
                ))}
                <th><span className="sr-only">操作</span></th>
              </tr>
            </thead>
            <tbody>
              {visibleRows.map(item => {
                const key = workKey(item)
                const account = accountMap[item.accountId] || (item.archivedFromSnapshot ? {
                  id: item.accountId,
                  platform: item.archivedPlatform,
                  name: item.archivedAccountName,
                } : null)
                const ownerEntry = owners?.get(key)
                const linkedProject = ownerEntry ? projectMap[ownerEntry.owner] : null
                const extUrl = itemExternalUrl(item)
                const engMeta = contentEngagementMeta(item)
                const bench = item.archivedFromSnapshot ? null : benchmarkMap.get(key)
                const isOpen = expanded === key

                return <React.Fragment key={key}>
                  <tr className={isOpen ? 'is-expanded' : ''}>
                    <td className="analytics-sticky-col">
                      <div className="analytics-work-title-row">
                        <strong>{item.title || '未命名作品'}</strong>
                        {item.archivedFromSnapshot && (
                          <span className="analytics-bench-badge is-archived" title="该作品已从当前快照移除，此处展示项目留存的历史备份，可在详情中解除关联或换绑">
                            历史备份
                          </span>
                        )}
                        <BenchmarkBadge benchmark={bench}/>
                        {extUrl && <a className="analytics-origin-link" href={extUrl} target="_blank" rel="noopener noreferrer" title="在新窗口打开原平台作品">原帖 <ArrowUpRight size={12}/></a>}
                      </div>
                      <small className="analytics-work-meta">
                        <PlatformName id={account?.platform}/>
                        {account?.name ? <span>{account.name}</span> : null}
                        {item.type ? <span>· {item.type}</span> : null}
                        {linkedProject && (
                          <a className="analytics-project-pill" href={'#studio/' + linkedProject.id + '/retrospective'} title="已关联项目，点击查看项目复盘">
                            <FolderKanban size={11}/>{linkedProject.name}
                          </a>
                        )}
                      </small>
                    </td>
                    <td className="analytics-numeric">{publishedLabel(item)}</td>
                    {contentColumns.map(track => {
                      const val = contentValue(item, track.id)
                      if (track.id === 'interactionRate') {
                        return <td className="analytics-numeric" key={track.id}>{Number.isFinite(val) ? val.toFixed(1) + '%' : '—'}</td>
                      }
                      if (track.id === 'engagement' && engMeta.partial && Number.isFinite(val)) {
                        return <td className="analytics-numeric" key={track.id} title={`已汇总：${engMeta.present.join('、')}（未提供：${engMeta.missing.join('、')}）`}>
                          约 {exactNumber(val)}
                        </td>
                      }
                      return <td className="analytics-numeric" key={track.id}>{exactNumber(val)}</td>
                    })}
                    <td>
                      <button type="button" className="text-button" aria-expanded={isOpen} onClick={() => onExpanded(isOpen ? null : key)}>
                        {isOpen ? '收起' : '详情'}<ChevronRight size={13}/>
                      </button>
                    </td>
                  </tr>
                  {isOpen && (
                    <tr>
                      <td className="analytics-content-details" colSpan={colSpanCount}>
                        <dl>
                          {detailFields
                            .filter(([, fieldKey]) => (fieldKey !== 'coins' && fieldKey !== 'danmaku') || account?.platform === 'bilibili' || Number.isFinite(item[fieldKey]))
                            .map(([label, fieldKey, suffix]) => (
                              <div key={fieldKey}>
                                <dt>{label}</dt>
                                <dd>{Number.isFinite(item[fieldKey]) ? exactNumber(item[fieldKey]) + (suffix || '') : '—'}</dd>
                              </div>
                            ))}
                          {extUrl && (
                            <div>
                              <dt>原平台链接</dt>
                              <dd><a className="analytics-ext-link" href={extUrl} target="_blank" rel="noopener noreferrer">打开作品页 <ArrowUpRight size={12}/></a></dd>
                            </div>
                          )}
                        </dl>
                        <WorkMilestones item={item}/>
                        {item.id && <WorkAssociation item={item} sample={sample} projects={projects} owners={owners} save={association?.save}/>}
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              })}
            </tbody>
          </table>
        </div>
        {!compact && list.length > limit && (
          <div className="analytics-load-more">
            <Button size="sm" variant="outline" onClick={() => setLimit(current => current + 50)}>
              加载更多（已显示 {limit} / 共 {list.length} 条）
            </Button>
            {list.length <= 500 && <Button size="sm" variant="ghost" onClick={() => setLimit(list.length)}>展开全部</Button>}
          </div>
        )}
      </> : (
        <Empty>{query || typeFilter || projectFilter ? '没有符合筛选条件的作品，可尝试切换「全部时间」或清空筛选' : '当前范围没有作品记录，可切换至「全部时间」查看更早发布的老作品'}</Empty>
      )}
    </Card>}
  </>
}

function Accounts({ snapshot, accounts, range, inspectedId, onInspect }) {
  const [sort, setSort] = useState('followers')
  const [direction, setDirection] = useState(-1)

  const enriched = useMemo(() => accounts.map(account => ({
    account,
    summary: accountValues(snapshot, account.id, range),
    spark: accountSparkline(snapshot, account.id, snapshot.end, 30),
  })), [snapshot, accounts, range])

  const sorted = useMemo(() => [...enriched].sort((a, b) => {
    const valA = sort === 'followers' ? a.account.followers : a.summary.values[sort]
    const valB = sort === 'followers' ? b.account.followers : b.summary.values[sort]
    if (!Number.isFinite(valA)) return Number.isFinite(valB) ? 1 : 0
    if (!Number.isFinite(valB)) return -1
    return direction * (valA - valB)
  }), [enriched, sort, direction])

  function sortBy(key) {
    if (sort === key) setDirection(-direction)
    else { setSort(key); setDirection(-1) }
  }

  return <Card className="panel analytics-panel">
    <div className="panel-head">
      <div>
        <h2>账号表现 <span className="count-tag">{accounts.length}</span></h2>
        <p>粉丝总数按最近快照显示，其他指标跟随日期筛选；点击任意账号可在下方对比平台细分指标</p>
      </div>
    </div>
    {sorted.length ? <div className="table-scroll">
      <table className="analytics-account-table">
        <thead>
          <tr>
            <th className="analytics-sticky-col">账号</th>
            <th>平台</th>
            <th>近 30 日走势</th>
            <th aria-sort={sort === 'followers' ? (direction === -1 ? 'descending' : 'ascending') : 'none'}>
              <button type="button" onClick={() => sortBy('followers')}>
                粉丝总数 {sort === 'followers' ? (direction < 0 ? <ArrowDown size={12}/> : <ArrowUp size={12}/>) : <ArrowDownUp size={12}/>}
              </button>
            </th>
            {metrics.map(item => (
              <th key={item.id} aria-sort={sort === item.id ? (direction === -1 ? 'descending' : 'ascending') : 'none'}>
                <button type="button" onClick={() => sortBy(item.id)}>
                  {item.short} {sort === item.id ? (direction < 0 ? <ArrowDown size={12}/> : <ArrowUp size={12}/>) : <ArrowDownUp size={12}/>}
                </button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {sorted.map(({ account, summary, spark }) => {
            const { values, approximate, comparisons } = summary
            const isActive = inspectedId === account.id
            const platColor = platformMap[account.platform]?.color || 'var(--primary)'
            return <tr key={account.id} className={isActive ? 'is-selected-row' : ''}>
              <td className="analytics-sticky-col">
                <button type="button" className="project-link" aria-pressed={isActive} onClick={() => onInspect(isActive ? '' : account.id)}>
                  {account.name}<ChevronRight size={15}/>
                </button>
              </td>
              <td><PlatformName id={account.platform}/></td>
              <td><Sparkline series={spark} color={platColor}/></td>
              <td className="analytics-numeric">{metricLabel(account.followers, account.followersApproximate)}</td>
              {metrics.map(item => (
                <td className="analytics-numeric" key={item.id}>
                  <div>{metricLabel(values[item.id], approximate.includes(item.id))}</div>
                  {Number.isFinite(comparisons?.[item.id]) && (
                    <small className="analytics-cell-delta"><Delta comparison={comparisons[item.id]}/></small>
                  )}
                </td>
              ))}
            </tr>
          })}
        </tbody>
      </table>
    </div> : <Empty>当前范围暂无账号</Empty>}
  </Card>
}

const accountDetailFields = [
  ['封面点击率', 'coverCtr', '%'],
  ['平均观看时长', 'averageWatch', ' 秒'],
  ['视频完播率', 'completion', '%'],
  ['主页访客', 'profileVisitors', ''],
  ['新增关注', 'newFollowers', ''],
  ['取消关注', 'lostFollowers', ''],
]

function AccountInsights({ data, account, range, onClose }) {
  const summary = accountValues(data, account.id, range)
  const details = summary.details || {}
  const scopeHint = summary.detailsScope === 'range'
    ? '按所选统计周期汇总展示'
    : '按最近一次采集快照展示（固定口径，不随上方统计周期切换）'

  return <Card className="panel analytics-panel">
    <div className="panel-head">
      <div>
        <h2>{account.name} · {platformMap[account.platform]?.name || ''}后台细分指标</h2>
        <p>{scopeHint}</p>
      </div>
      {onClose && <Button size="sm" variant="ghost" onClick={onClose}>收起</Button>}
    </div>
    <dl className="analytics-account-details">
      {accountDetailFields.map(([label, key, unit]) => (
        <div key={key}>
          <dt>{label}</dt>
          <dd>{Number.isFinite(details[key]) ? metricNumber(details[key]) + unit : '—'}</dd>
        </div>
      ))}
    </dl>
  </Card>
}

export default function Analytics({ projects = [], stages = [], save, projectId: propProjectId, onProjectChange }) {
  const [rawSnapshot, setSnapshot, refreshOnShow] = usePageState('analytics', null)
  const [mode, setMode] = usePageState('analytics.mode', null)
  const [manualSample, setManualSample] = useState(false)
  const [loading, setLoading] = useState(false)
  const [loadProblem, setLoadProblem] = useState('')
  const [importOpen, setImportOpen] = useState(false)
  const [localSyncCapable, setLocalSyncCapable] = useState(false)

  const [tab, setTab] = useState('overview')
  const [period, setPeriod] = useState(7)
  const [customFrom, setCustomFrom] = useState('')
  const [customTo, setCustomTo] = useState('')
  const [platform, setPlatform] = useState('')
  const [account, setAccount] = useState('')
  const [inspectedAccount, setInspectedAccount] = useState('')
  const [metric, setMetric] = useState('views')

  const [contentQuery, setContentQuery] = useState('')
  const [contentSort, setContentSort] = useState('views')
  const [contentDir, setContentDir] = useState(-1)
  const [contentType, setContentType] = useState('')
  const [projectFilter, setProjectFilter] = useState('')
  const [contentView, setContentView] = useState('works')
  const [expandedWork, setExpandedWork] = useState(null)

  const [hashProjectId, setHashProjectId] = useState(readHashAnalyticsProject)
  const [isAnalyticsHash, setIsAnalyticsHash] = useState(() =>
    typeof window === 'undefined' || !window.location.hash || window.location.hash.startsWith('#analytics')
  )
  useEffect(() => {
    const onHash = () => {
      const hash = window.location.hash || ''
      setIsAnalyticsHash(!hash || hash.startsWith('#analytics'))
      setHashProjectId(readHashAnalyticsProject())
    }
    onHash()
    const onNavResetClick = event => {
      const navLink = event.target?.closest?.(
        'a.navitem[href^="#analytics/"], a.mobile-app-tile[href^="#analytics/"], a.mobile-tab[href^="#analytics/"]'
      )
      if (!navLink) return
      event.preventDefault()
      prevExternalProjectRef.current = ''
      setProjectFilter('')
      setHashProjectId('')
      window.location.hash = '#analytics'
    }
    window.addEventListener('hashchange', onHash)
    document.addEventListener('click', onNavResetClick)
    return () => {
      window.removeEventListener('hashchange', onHash)
      document.removeEventListener('click', onNavResetClick)
    }
  }, [])

  useEffect(() => {
    let active = true
    fetch('/api/workbench?analyticsLocalCap=1')
      .then(r => r.ok ? r.json() : null)
      .then(res => { if (active && res?.available) setLocalSyncCapable(true) })
      .catch(() => {})
    return () => { active = false }
  }, [])

  const liveHash = typeof window !== 'undefined' ? (window.location.hash || '') : ''
  const onAnalyticsRoute = liveHash ? liveHash.startsWith('#analytics') : isAnalyticsHash
  const liveRouteProjectId = liveHash ? readHashAnalyticsProject() : hashProjectId
  const externalProjectId = !onAnalyticsRoute
    ? null
    : (liveRouteProjectId || (propProjectId !== undefined ? propProjectId : '') || '')
  const prevExternalProjectRef = useRef('')
  const refreshAbortRef = useRef(null)

  const snapshot = useMemo(() => safeSnapshot(rawSnapshot), [rawSnapshot])
  const hasBackendData = snapshot.kind === 'backend' && (snapshot.accounts.length > 0 || snapshot.contents.length > 0 || snapshot.daily.length > 0)
  const demo = useMemo(() => makeSample(snapshot?.end || undefined), [snapshot?.end])

  useEffect(() => {
    if (hasBackendData && mode === 'sample' && !manualSample) {
      setMode('backend')
    }
  }, [hasBackendData, mode, manualSample, setMode])

  useEffect(() => {
    if (externalProjectId === null) return
    if (!externalProjectId) {
      if (prevExternalProjectRef.current) {
        prevExternalProjectRef.current = ''
        setProjectFilter('')
      } else if (projectFilter && !['__linked__', '__unlinked__'].includes(projectFilter) && !projects.some(p => p.id === projectFilter)) {
        setProjectFilter('')
      }
      return
    }
    prevExternalProjectRef.current = externalProjectId
    setProjectFilter(externalProjectId)
    setTab('contents')
    setPeriod('all')
    if (hasBackendData) {
      setManualSample(false)
      setMode('backend')
    }
  }, [externalProjectId, hasBackendData, projects, projectFilter, setMode])

  async function refresh(silent = false) {
    refreshAbortRef.current?.abort()
    const controller = new AbortController()
    refreshAbortRef.current = controller
    if (!silent) setLoading(true)
    setLoadProblem('')
    try {
      const response = await fetch('/api/workbench?analytics=1', { signal: controller.signal })
      if (controller.signal.aborted) return
      if (!response.ok) throw new Error('暂时无法读取看板数据快照')
      const payload = await response.json()
      if (controller.signal.aborted) return
      const normalized = safeSnapshot(pageResult('analytics', payload))
      setSnapshot(normalized)
      const nextHasBackend = normalized.kind === 'backend' && (normalized.accounts.length > 0 || normalized.contents.length > 0 || normalized.daily.length > 0)
      if (nextHasBackend && !manualSample) {
        setMode('backend')
      } else {
        setMode(previous => previous || (nextHasBackend ? 'backend' : 'sample'))
      }
    } catch (error) {
      if (error.name === 'AbortError' || controller.signal.aborted) return
      setLoadProblem(error.message)
      setSnapshot(previous => previous || emptySnapshot)
      setMode(previous => previous || 'sample')
    } finally {
      if (refreshAbortRef.current === controller) {
        setLoading(false)
      }
    }
  }

  useEffect(() => {
    refreshOnShow(() => refresh(true))
    return () => refreshAbortRef.current?.abort()
  }, [])

  const sample = mode === 'sample'
  const data = sample ? demo : snapshot

  useEffect(() => {
    if (account && !data.accounts.some(item => item.id === account && (!platform || item.platform === platform))) {
      setAccount('')
    }
    if (inspectedAccount && !data.accounts.some(item => item.id === inspectedAccount)) {
      setInspectedAccount('')
    }
  }, [data.accounts, account, inspectedAccount, platform])

  const allDeduplicatedContents = useMemo(() => deduplicateContents(data.contents), [data.contents])
  const normalizedData = useMemo(() => ({ ...data, contents: allDeduplicatedContents }), [data, allDeduplicatedContents])

  const projectWorkRows = useMemo(
    () => (normalizedData.kind === 'backend' ? projectWorks({ projects, stages }, normalizedData) : []),
    [projects, stages, normalizedData]
  )

  const ownersMap = useMemo(
    () => new Map(projectWorkRows.map(row => [workKey(row.item), { owner: row.owner, source: row.source }])),
    [projectWorkRows]
  )

  const archivedBoundItems = useMemo(
    () => projectWorkRows.filter(row => row.source === 'archived').map(row => row.item),
    [projectWorkRows]
  )

  const association = useMemo(
    () => ({ projects, save, owners: ownersMap }),
    [projects, save, ownersMap]
  )

  const range = useMemo(
    () => makeRange(period, normalizedData.end || demo.end, customFrom, customTo),
    [period, normalizedData.end, demo.end, customFrom, customTo]
  )

  const platformAccounts = useMemo(
    () => normalizedData.accounts.filter(item => !platform || item.platform === platform),
    [normalizedData.accounts, platform]
  )
  const accounts = useMemo(
    () => platformAccounts.filter(item => !account || item.id === account),
    [platformAccounts, account]
  )
  const activeAccount = useMemo(
    () => normalizedData.accounts.find(item => item.id === (account || inspectedAccount)) || null,
    [normalizedData.accounts, account, inspectedAccount]
  )

  const selectedAccountIds = useMemo(() => new Set(accounts.map(item => item.id)), [accounts])
  const contents = useMemo(() => {
    const liveList = allDeduplicatedContents.filter(item => selectedAccountIds.has(item.accountId) && dateWithin(item.published, range))
    if (sample || !archivedBoundItems.length) return liveList
    const matchedArchived = archivedBoundItems.filter(item => {
      if (account && item.accountId !== account) return false
      if (platform) {
        const livePlat = normalizedData.accounts.find(a => a.id === item.accountId)?.platform
        if ((livePlat || item.archivedPlatform) !== platform) return false
      }
      return item.published ? dateWithin(item.published, range) : range.all
    })
    return matchedArchived.length ? [...liveList, ...matchedArchived] : liveList
  }, [allDeduplicatedContents, selectedAccountIds, range, sample, archivedBoundItems, account, platform, normalizedData.accounts])

  const amount = useMemo(() => metricSummary(normalizedData, accounts, range), [normalizedData, accounts, range])
  const trendPoints = useMemo(() => dailyPoints(normalizedData, accounts, range, metric), [normalizedData, accounts, range, metric])
  const insights = useMemo(
    () => generateAnalyticsInsights(normalizedData, accounts, contents, range),
    [normalizedData, accounts, contents, range]
  )

  const knownPlatformIds = useMemo(() => new Set(platforms.map(p => p.id)), [])
  const platformCoverage = useMemo(
    () => new Set(snapshot.accounts.map(item => item.platform).filter(id => knownPlatformIds.has(id))).size,
    [snapshot.accounts, knownPlatformIds]
  )

  const lagDays = !sample && snapshot.kind === 'backend' ? snapshotLagDays(snapshot) : 0

  const isSpecificProjectFilter = Boolean(projectFilter && !['__linked__', '__unlinked__'].includes(projectFilter))
  const matchedFilterProject = isSpecificProjectFilter ? projects.find(p => p.id === projectFilter) : null
  const missingProjectAlert = isSpecificProjectFilter && !matchedFilterProject

  if (!mode) return <Card className="panel analytics-panel"><Empty>正在读取数据来源…</Empty></Card>

  function switchPlatform(id) {
    setPlatform(id)
    setAccount('')
  }

  function switchMode(next) {
    setManualSample(next === 'sample')
    setMode(next)
    setPlatform('')
    setAccount('')
    setInspectedAccount('')
  }

  function changeProjectFilter(nextId) {
    setProjectFilter(nextId)
    if (!nextId || ['__linked__', '__unlinked__'].includes(nextId)) {
      prevExternalProjectRef.current = ''
      if (externalProjectId && onProjectChange) onProjectChange('')
      if (typeof window !== 'undefined' && window.location.hash.startsWith('#analytics/')) {
        window.location.hash = '#analytics'
        setHashProjectId('')
      }
    } else if (onProjectChange && nextId !== externalProjectId) {
      onProjectChange(nextId)
    }
  }

  function handleImported(nextSnapshot) {
    const safe = safeSnapshot(nextSnapshot)
    setSnapshot(safe)
    setManualSample(false)
    setMode('backend')
  }

  return <div className="analytics">
    <div className="analytics-toolbar">
      <div className="tabs analytics-page-tabs" aria-label="数据视图">
        {tabs.map(([id, label]) => (
          <button key={id} type="button" className={id === tab ? 'active' : ''} aria-pressed={id === tab} onClick={() => setTab(id)}>{label}</button>
        ))}
      </div>
      <div className="analytics-toolbar-tail">
        <span className={'analytics-mode-label' + (sample ? ' sample' : '')}>
          {sample
            ? '示例数据'
            : hasBackendData
              ? `后台快照 · ${platformCoverage}/${platforms.length} 平台有数据`
              : '暂无后台快照'}
        </span>
        {!sample && (snapshot?.end || snapshot?.date) && (
          <small className={'analytics-date-source' + (lagDays > 2 ? ' is-stale' : '')}>
            {lagDays > 2
              ? `数据截止 ${snapshot.end || snapshot.date}（已滞后 ${lagDays} 天，建议同步最新数据）`
              : `数据截止 ${snapshot.end || snapshot.date}`}
          </small>
        )}
        <Button variant="outline" onClick={() => setImportOpen(v => !v)} aria-expanded={importOpen}>
          <Upload size={14}/>{localSyncCapable ? '同步 / 导入' : '导入数据'}
        </Button>
        <Button variant="outline" onClick={() => refresh(false)} disabled={loading}>
          <RefreshCw size={14}/>{loading ? '刷新中…' : '刷新'}
        </Button>
        <Button variant="ghost" onClick={() => switchMode(sample ? 'backend' : 'sample')}>
          {sample ? '查看后台快照' : '查看示例数据'}
        </Button>
      </div>
    </div>

    <ImportDrawer open={importOpen} onClose={() => setImportOpen(false)} onImported={handleImported} localSyncCapable={localSyncCapable}/>

    {missingProjectAlert && (
      <Card className="panel analytics-alert-card" role="alert">
        <div className="analytics-alert-body">
          <AlertCircle size={17}/>
          <div>
            <strong>找不到该项目</strong>
            <p>链接指向的项目（{projectFilter}）不存在或已被删除，未自动跳转到其他项目以防误改。</p>
          </div>
          <Button size="sm" variant="outline" onClick={() => changeProjectFilter('')}>查看全部作品数据</Button>
        </div>
      </Card>
    )}

    {matchedFilterProject && (
      <div className="analytics-context-bar" role="status">
        <span><FolderKanban size={15}/> 当前聚焦项目：<strong>{matchedFilterProject.name}</strong>{matchedFilterProject.month ? `（${matchedFilterProject.month}）` : ''}</span>
        <div className="analytics-head-actions">
          {sample && hasBackendData && <Button size="sm" variant="outline" onClick={() => switchMode('backend')}>切回真实快照查看项目作品</Button>}
          <a className="analytics-ext-link" href={'#studio/' + matchedFilterProject.id + '/retrospective'}>返回项目复盘 <ArrowUpRight size={13}/></a>
          <Button size="sm" variant="ghost" onClick={() => changeProjectFilter('')}>显示全部项目</Button>
        </div>
      </div>
    )}

    <div className="analytics-filters">
      <div className="tabs analytics-periods" aria-label="统计周期">
        {periodOptions.map(([key, label]) => (
          <button key={key} type="button" className={key === period ? 'active' : ''} aria-pressed={key === period} onClick={() => setPeriod(key)}>
            {label}
          </button>
        ))}
      </div>
      {period === 'custom' ? (
        <div className="analytics-custom-dates">
          <DateInput type="date" className="analytics-input" aria-label="起始日期" value={customFrom || range.from} onChange={e => setCustomFrom(e.target.value)}/>
          <span>至</span>
          <DateInput type="date" className="analytics-input" aria-label="截止日期" value={customTo || range.to} onChange={e => setCustomTo(e.target.value)}/>
        </div>
      ) : (
        <span className="analytics-dates">
          <CalendarDays size={15}/>
          {normalizedData.end || period === 'all' ? formatRangeLabel(range) : '暂无统计周期'}
        </span>
      )}
      <div className="analytics-account-filters" role="group" aria-label="平台和账号">
        <Select className="analytics-select" aria-label="平台筛选" value={platform} onChange={event => switchPlatform(event.target.value)}>
          <option value="">全部平台</option>
          {platforms.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </Select>
        <Select className="analytics-select" aria-label="账号筛选" value={account} onChange={event => { setAccount(event.target.value); setInspectedAccount(event.target.value) }}>
          <option value="">全部账号</option>
          {platformAccounts.map(item => <option key={item.id} value={item.id}>{item.name} · {platformMap[item.platform]?.name}</option>)}
        </Select>
      </div>
    </div>

    {loadProblem && <p className="form-error" role="alert">{loadProblem}</p>}

    {!sample && !hasBackendData && (
      <Card className="panel analytics-panel">
        <Empty action={
          <div className="analytics-head-actions">
            <Button size="sm" onClick={() => setImportOpen(true)}><Upload size={14}/>{localSyncCapable ? '本机同步或导入表格' : '导入四平台后台表格'}</Button>
            <Button size="sm" variant="outline" onClick={() => switchMode('sample')}>查看示例数据</Button>
          </div>
        }>
          暂无已读取的后台真实快照。可点击上方按钮从本机已登录后台低频只读同步、拖入四平台导出的表格，或先查看示例结构。
        </Empty>
      </Card>
    )}

    {tab === 'overview' && (sample || hasBackendData) && <>
      <Metrics summary={amount} totalAccounts={accounts.length} activeMetric={metric} onSelectMetric={setMetric}/>
      <InsightsPanel insights={insights} sample={sample}/>
      <div className="analytics-charts">
        <Trend points={trendPoints} metric={metric} change={setMetric}/>
        <PlatformTotals snapshot={normalizedData} allAccounts={normalizedData.accounts} range={range} platform={platform} metric={metric} onPlatform={switchPlatform} sample={sample}/>
      </div>
      <Contents
        association={association}
        rows={contents}
        allContents={allDeduplicatedContents}
        snapshotEnd={normalizedData.end}
        accounts={accounts}
        sample={sample}
        compact
        open={() => setTab('contents')}
        query={contentQuery}
        onQuery={setContentQuery}
        sort={contentSort}
        onSort={setContentSort}
        direction={contentDir}
        onDirection={setContentDir}
        typeFilter={contentType}
        onTypeFilter={setContentType}
        projectFilter={projectFilter}
        onProjectFilter={changeProjectFilter}
        viewMode={contentView}
        onViewMode={setContentView}
        expanded={expandedWork}
        onExpanded={setExpandedWork}
      />
      <SourceCard snapshot={snapshot} sample={sample} reload={() => refresh(false)} refreshing={loading} onOpenImport={() => setImportOpen(true)} localSyncCapable={localSyncCapable}/>
    </>}

    {tab === 'accounts' && (sample || hasBackendData) && <>
      <Accounts
        snapshot={normalizedData}
        accounts={accounts}
        range={range}
        inspectedId={account || inspectedAccount}
        onInspect={id => {
          if (account) setAccount('')
          setInspectedAccount(id)
        }}
      />
      {activeAccount && (
        <AccountInsights
          data={normalizedData}
          account={activeAccount}
          range={range}
          onClose={() => { setInspectedAccount(''); if (account) setAccount('') }}
        />
      )}
      <SourceCard snapshot={snapshot} sample={sample} reload={() => refresh(false)} refreshing={loading} onOpenImport={() => setImportOpen(true)} localSyncCapable={localSyncCapable}/>
    </>}

    {tab === 'contents' && !missingProjectAlert && (sample || hasBackendData) && (
      <Contents
        association={association}
        rows={contents}
        allContents={allDeduplicatedContents}
        snapshotEnd={normalizedData.end}
        accounts={accounts}
        sample={sample}
        query={contentQuery}
        onQuery={setContentQuery}
        sort={contentSort}
        onSort={setContentSort}
        direction={contentDir}
        onDirection={setContentDir}
        typeFilter={contentType}
        onTypeFilter={setContentType}
        projectFilter={projectFilter}
        onProjectFilter={changeProjectFilter}
        viewMode={contentView}
        onViewMode={setContentView}
        expanded={expandedWork}
        onExpanded={setExpandedWork}
      />
    )}
  </div>
}
