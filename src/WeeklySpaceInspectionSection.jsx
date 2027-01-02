import React, { useEffect, useMemo, useState } from 'react'
import {
  ChevronRight, Cloud, ExternalLink, HardDrive, History, RefreshCw, Settings2, ShieldCheck, Trash2,
} from 'lucide-react'
import { Card } from './components/ui/card.jsx'
import { Button } from './components/ui/button.jsx'
import {
  Alert, Checkbox, EmptyState, Field, Input, Modal, Select, Switch, Tabs,
} from './components/ui/controls.jsx'

const DAY_OPTIONS = [
  { value: '0', label: '每周日' },
  { value: '1', label: '每周一' },
  { value: '2', label: '每周二' },
  { value: '3', label: '每周三' },
  { value: '4', label: '每周四' },
  { value: '5', label: '每周五' },
  { value: '6', label: '每周六' },
]

const TRIGGER_LABELS = {
  scheduled: '每周定时',
  manual: '手动体检',
  clean: '白名单清理',
}

function formatSpaceBytes(bytes, zeroText = '0 MB') {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n <= 0) return zeroText
  const tb = n / (1024 ** 4)
  if (tb >= 1) return `${tb.toFixed(2)} TB`
  const gb = n / (1024 ** 3)
  if (gb >= 1) return `${gb >= 100 ? Math.round(gb) : gb.toFixed(1)} GB`
  const mb = n / (1024 ** 2)
  if (mb >= 0.1) return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`
  return `${Math.max(1, Math.round(n / 1024))} KB`
}

function formatTrendClause(deltaBytes) {
  const n = Number(deltaBytes)
  if (!Number.isFinite(n) || Math.abs(n) < 512 * 1024) return '与上次持平'
  const prefix = n > 0 ? '+' : '-'
  return `较上次 ${prefix}${formatSpaceBytes(Math.abs(n))}`
}

const REDUNDANT_SAFE_ITEM_NOTES = new Set([
  '可安全重建的剪映缓存',
  '安全白名单应用缓存',
])

function policyBadgeMeta(policy, canCleanNow = false) {
  if (policy === 'safe_whitelist') {
    return canCleanNow
      ? { label: '白名单可清理', cls: 'is-safe' }
      : { label: '白名单（暂跳过）', cls: 'is-review' }
  }
  if (policy === 'protected') {
    return { label: '受保护只读', cls: 'is-protected' }
  }
  return { label: '只读待核对', cls: 'is-review' }
}

function lampDotClass(lamp) {
  if (lamp === 'red') return 'is-red'
  if (lamp === 'yellow') return 'is-yellow'
  if (lamp === 'green') return 'is-green'
  return 'is-idle'
}

export default function WeeklySpaceInspectionSection({
  spaceInspection,
  canAdminOps = false,
  formatMonitorTime,
  onApplyMonitor,
  onNotice,
}) {
  const view = spaceInspection && typeof spaceInspection === 'object' ? spaceInspection : null
  const canManage = Boolean(view?.canManage ?? canAdminOps)
  const config = view?.config || {
    enabled: true,
    dayOfWeek: 0,
    runTime: '22:00',
    autoCleanSafeCache: false,
    largeFileThresholdMb: 500,
    diskWarnFreeGb: 30,
    feishuWarnPercent: 80,
  }
  const schedule = view?.schedule || {
    enabled: Boolean(config.enabled),
    label: '每周日 22:00',
    lastRunAt: null,
    nextRunAt: null,
  }
  const latest = view?.latestRun || null
  const history = Array.isArray(view?.history) ? view.history : []
  const warnings = Array.isArray(view?.warnings) ? view.warnings : []
  const trend = view?.trend || null

  const [detailsOpen, setDetailsOpen] = useState(false)
  const [activeTab, setActiveTab] = useState('local')
  const [openCatKeys, setOpenCatKeys] = useState(() => new Set(['jianying_cache']))
  const [busyAction, setBusyAction] = useState('')
  const [inlineError, setInlineError] = useState('')

  // 巡检设置弹窗状态
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [cfgEnabled, setCfgEnabled] = useState(true)
  const [cfgDay, setCfgDay] = useState('0')
  const [cfgTime, setCfgTime] = useState('22:00')
  const [cfgAutoClean, setCfgAutoClean] = useState(false)
  const [cfgLargeMb, setCfgLargeMb] = useState('500')
  const [cfgDiskWarnGb, setCfgDiskWarnGb] = useState('30')
  const [cfgFeishuWarnPct, setCfgFeishuWarnPct] = useState('80')
  const [settingsSaving, setSettingsSaving] = useState(false)
  const [settingsError, setSettingsError] = useState('')

  // 安全白名单缓存清理确认弹窗状态
  const [cleanOpen, setCleanOpen] = useState(false)
  const [cleanTargets, setCleanTargets] = useState({ jianying_cache: true, app_cache: true })
  const [cleanError, setCleanError] = useState('')

  const categories = useMemo(
    () => (Array.isArray(latest?.categories) ? latest.categories : []),
    [latest],
  )
  const jyCacheCat = categories.find(c => c.key === 'jianying_cache') || null
  const appCacheCat = categories.find(c => c.key === 'app_cache') || null
  const jyProjCat = categories.find(c => c.key === 'jianying_projects') || null
  const downloadsCat = categories.find(c => c.key === 'downloads') || null
  const largeFilesCat = categories.find(c => c.key === 'large_files') || null

  const reclaimableBytes = latest?.disk?.reclaimableSafeBytes ?? 0
  const feishu = latest?.feishu || null
  const feishuCandidates = Array.isArray(feishu?.candidates) ? feishu.candidates : []
  const feishuBiz = Array.isArray(feishu?.bizBreakdown) ? feishu.bizBreakdown : []
  const feishuCcm = feishuBiz.find(b => b.key === 'ccm') || null

  useEffect(() => {
    if (!settingsOpen) return
    setCfgEnabled(Boolean(config.enabled))
    setCfgDay(String(config.dayOfWeek ?? 0))
    setCfgTime(config.runTime || '22:00')
    setCfgAutoClean(Boolean(config.autoCleanSafeCache))
    setCfgLargeMb(String(config.largeFileThresholdMb ?? 500))
    setCfgDiskWarnGb(String(config.diskWarnFreeGb ?? 30))
    setCfgFeishuWarnPct(String(config.feishuWarnPercent ?? 80))
    setSettingsError('')
  }, [settingsOpen, config.enabled, config.dayOfWeek, config.runTime, config.autoCleanSafeCache, config.largeFileThresholdMb, config.diskWarnFreeGb, config.feishuWarnPercent])

  function toggleCategoryRow(key) {
    setOpenCatKeys(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  async function handleTriggerInspect() {
    if (busyAction || view?.activeJob) return
    setBusyAction('inspect')
    setInlineError('')
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'ops.triggerSpaceInspection',
          input: {},
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || '触发空间巡检失败')
      if (json.monitor) onApplyMonitor?.(json.monitor)
      setDetailsOpen(true)
      onNotice?.(
        json.executedLocally
          ? '已完成本机磁盘缓存与飞书空间体检'
          : '已向值班 Mac 发送空间巡检指令，完成后自动刷新报告',
      )
    } catch (err) {
      setInlineError(err?.message || '触发空间巡检失败')
    } finally {
      setBusyAction('')
    }
  }

  function openCleanConfirmModal() {
    const canJy = Boolean((jyCacheCat?.reclaimableBytes || 0) > 0 && !latest?.jianyingRunning)
    const canApp = Boolean((appCacheCat?.reclaimableBytes || 0) > 0)
    setCleanTargets({
      jianying_cache: canJy || (!canApp && !latest?.jianyingRunning),
      app_cache: canApp || !canJy,
    })
    setCleanError('')
    setCleanOpen(true)
  }

  async function handleConfirmClean(e) {
    e?.preventDefault()
    if (busyAction) return
    const selected = Object.entries(cleanTargets)
      .filter(([, checked]) => Boolean(checked))
      .map(([k]) => k)
    if (selected.length === 0) {
      setCleanError('请至少勾选一项要清理的安全白名单缓存')
      return
    }
    setBusyAction('clean')
    setCleanError('')
    setInlineError('')
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'ops.executeSafeCacheCleanup',
          input: {
            confirmed: true,
            targets: selected,
          },
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || '清理安全缓存失败')
      if (json.monitor) onApplyMonitor?.(json.monitor)
      setCleanOpen(false)
      setDetailsOpen(true)
      if (json.executedLocally) {
        const freedText = formatSpaceBytes(json.cleanupResult?.freedBytes || 0, '0 MB')
        const skipNote = json.cleanupResult?.skippedReasons?.length
          ? `（${json.cleanupResult.skippedReasons[0]}）`
          : ''
        onNotice?.(`已清理安全白名单缓存，释放 ${freedText}${skipNote}`)
      } else {
        onNotice?.('已向值班 Mac 下发安全白名单缓存清理指令')
      }
    } catch (err) {
      setCleanError(err?.message || '清理安全缓存失败')
    } finally {
      setBusyAction('')
    }
  }

  async function handleSaveSettings(e) {
    e?.preventDefault()
    if (e?.nativeEvent?.isComposing || settingsSaving) return
    if (!/^\d{2}:\d{2}$/.test(cfgTime)) {
      setSettingsError('请选择有效的巡检执行时间')
      return
    }
    setSettingsSaving(true)
    setSettingsError('')
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'ops.saveSpaceInspectionConfig',
          input: {
            enabled: cfgEnabled,
            dayOfWeek: Number(cfgDay),
            runTime: cfgTime,
            autoCleanSafeCache: cfgAutoClean,
            largeFileThresholdMb: Number(cfgLargeMb) || 500,
            diskWarnFreeGb: Number(cfgDiskWarnGb) || 30,
            feishuWarnPercent: Number(cfgFeishuWarnPct) || 80,
          },
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || '保存巡检配置失败')
      if (json.monitor) onApplyMonitor?.(json.monitor)
      setSettingsOpen(false)
      onNotice?.(cfgEnabled ? '已更新每周空间清理巡检计划' : '已暂停每周自动空间巡检')
    } catch (err) {
      setSettingsError(err?.message || '保存巡检配置失败')
    } finally {
      setSettingsSaving(false)
    }
  }

  const diskPct = latest?.disk?.usedPercent ?? null
  const diskBarCls = typeof diskPct !== 'number'
    ? 'is-idle'
    : diskPct >= 92
      ? 'is-red'
      : diskPct >= 82
        ? 'is-yellow'
        : 'is-green'

  const feishuPct = feishu?.userQuota?.usedPercent ?? null
  const feishuBarCls = feishu?.tenantQuota?.isExceeded
    ? 'is-red'
    : typeof feishuPct === 'number'
      ? (feishuPct >= 95 ? 'is-red' : feishuPct >= config.feishuWarnPercent ? 'is-yellow' : 'is-green')
      : (feishu?.authStatus === 'ok' ? 'is-green' : 'is-idle')

  const isRunningAny = Boolean(busyAction || view?.activeJob)

  const scheduleSummaryText = [
    schedule.enabled ? `${schedule.label} 自动执行` : '每周自动巡检已暂停',
    schedule.lastRunAt
      ? `上次 ${formatMonitorTime ? formatMonitorTime(schedule.lastRunAt) : schedule.lastRunAt}`
      : '尚未执行首次体检',
    schedule.enabled && schedule.nextRunAt
      ? `下次 ${formatMonitorTime ? formatMonitorTime(schedule.nextRunAt) : schedule.nextRunAt}`
      : '',
  ].filter(Boolean).join(' · ')

  const selectedCleanPreviewBytes =
    (cleanTargets.jianying_cache && !latest?.jianyingRunning ? (jyCacheCat?.reclaimableBytes || 0) : 0) +
    (cleanTargets.app_cache ? (appCacheCat?.reclaimableBytes || 0) : 0)

  const tabItems = [
    {
      value: 'local',
      label: `电脑缓存与大文件${categories.length ? ` (${categories.length})` : ''}`,
      content: (
        <div className="ops-space-cat-list">
          {categories.map(cat => {
            const isOpen = openCatKeys.has(cat.key)
            const badge = policyBadgeMeta(cat.cleanPolicy, cat.canCleanNow)
            const items = Array.isArray(cat.items) ? cat.items : []
            return (
              <div key={cat.key} className={'ops-space-cat-row' + (isOpen ? ' is-open' : '')}>
                <button
                  type="button"
                  className="ops-space-cat-trigger"
                  aria-expanded={isOpen}
                  onClick={() => toggleCategoryRow(cat.key)}>
                  <div className="ops-space-cat-left">
                    <ChevronRight size={14} className="ops-fold-arrow" aria-hidden="true"/>
                    <strong>{cat.label}</strong>
                    <span className={'ops-space-policy-tag ' + badge.cls}>{badge.label}</span>
                  </div>
                  <div className="ops-space-cat-right">
                    <strong className="ops-space-num">{formatSpaceBytes(cat.sizeBytes, '0 MB')}</strong>
                    {cat.percentOfDisk > 0 && (
                      <small className="ops-space-num">占盘 {cat.percentOfDisk}%</small>
                    )}
                  </div>
                </button>
                {isOpen && (
                  <div className="ops-space-cat-body">
                    {cat.summary && <p className="ops-space-cat-desc">{cat.summary}</p>}
                    {items.length === 0 ? (
                      <div className="ops-space-sub-empty">当前分类未检出占用项</div>
                    ) : (
                      <div className="ops-space-item-list">
                        {items.map((it, idx) => {
                          const itBadge = policyBadgeMeta(it.cleanPolicy, it.cleanPolicy === 'safe_whitelist' && cat.canCleanNow)
                          const showItemNote = Boolean(
                            it.note && !(itBadge.cls === 'is-safe' && REDUNDANT_SAFE_ITEM_NOTES.has(it.note)),
                          )
                          return (
                            <div key={`${cat.key}-${it.path || idx}`} className="ops-space-item-row">
                              <div className="ops-space-item-main">
                                <div className="ops-space-item-title">
                                  <strong>{it.name}</strong>
                                  <span className={'ops-space-policy-tag ' + itBadge.cls}>{itBadge.label}</span>
                                </div>
                                {it.path && <code className="ops-space-path">{it.path}</code>}
                                {showItemNote && <small className="ops-space-item-note">{it.note}</small>}
                              </div>
                              <div className="ops-space-item-size ops-space-num">
                                <strong>{formatSpaceBytes(it.sizeBytes, '0 KB')}</strong>
                                {typeof it.fileCount === 'number' && it.fileCount > 0 && (
                                  <small>{it.fileCount} 个文件</small>
                                )}
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )
          })}
          {latest?.jianyingDedupedAliases?.length > 0 && (
            <p className="ops-space-footnote">
              已按真实物理路径自动合并容器软链（{latest.jianyingDedupedAliases[0].aliasPath} → {latest.jianyingDedupedAliases[0].canonicalPath}），避免双倍重复统计。
            </p>
          )}
        </div>
      ),
    },
    {
      value: 'feishu',
      label: `飞书瘦身清单（只读）${feishuCandidates.length ? ` (${feishuCandidates.length})` : ''}`,
      content: (
        <div className="ops-space-feishu-pane">
          {feishu?.authStatus !== 'ok' ? (
            <Alert tone="info" title="飞书云空间只读连接状态">
              {feishu?.statusMessage || '尚未读取到飞书云空间配额，请在本机登录 lark-cli 后重新点击「立即体检」。'}
            </Alert>
          ) : (
            <>
              <div className="ops-space-feishu-quotas">
                <div className="ops-space-feishu-qbox">
                  <span>组织配额状态</span>
                  <strong>{feishu.tenantQuota?.statusLabel || '组织总配额未超限'}</strong>
                  <small>{feishu.tenantQuota?.note || '组织总量与个人用量分开记录，不把个人用量当作组织总用量'}</small>
                </div>
                <div className="ops-space-feishu-qbox">
                  <span>个人总用量{feishu.accountName ? `（${feishu.accountName}）` : ''}</span>
                  <strong className="ops-space-num">
                    {formatSpaceBytes(feishu.userQuota?.usedBytes || 0)}
                    {feishu.userQuota?.limitBytes
                      ? ` / ${formatSpaceBytes(feishu.userQuota.limitBytes)}`
                      : '（不设单人硬上限）'}
                  </strong>
                  <small>
                    {feishuBiz.map(b => `${b.label} ${formatSpaceBytes(b.usedBytes, '0 MB')}`).join(' · ') || '暂无业务分项'}
                  </small>
                </div>
              </div>
              <p className="ops-space-footnote">
                只读盘点：已排除快捷方式重复计数；聊天与会议文件不自动清理，待瘦身项须备份校验后再人工处理。
              </p>
            </>
          )}

          {feishuCandidates.length === 0 ? (
            <div className="ops-space-sub-empty">
              {feishu?.authStatus === 'ok'
                ? '当前盘点范围内暂无待归档大附件或未归档候选文档'
                : '连接飞书用户授权后将在此列出待归档瘦身清单'}
            </div>
          ) : (
            <div className="ops-space-cand-list">
              {feishuCandidates.map((cand, idx) => (
                <div key={cand.token || idx} className="ops-space-cand-card">
                  <div className="ops-space-cand-head">
                    <div className="ops-space-cand-title">
                      <strong>{cand.title}</strong>
                      <span className="ops-space-policy-tag is-review">{cand.docType}</span>
                    </div>
                    <div className="ops-space-cand-right">
                      <strong className="ops-space-num">
                        {typeof cand.sizeBytes === 'number'
                          ? formatSpaceBytes(cand.sizeBytes, '0 KB')
                          : '存储页核对体积'}
                      </strong>
                      {cand.url && (
                        <a
                          href={cand.url}
                          target="_blank"
                          rel="noreferrer"
                          className="ops-space-ext-link">
                          原链接 <ExternalLink size={12} aria-hidden="true"/>
                        </a>
                      )}
                    </div>
                  </div>
                  <div className="ops-space-cand-meta">
                    <span>位置：{cand.location}</span>
                    <span>方式：{cand.suggestedMode}</span>
                    <span>备份：{cand.backupStatus}</span>
                    {cand.sizeNote && <span>占用说明：{cand.sizeNote}</span>}
                    <span>阻塞核验：{cand.blocker}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ),
    },
    {
      value: 'history',
      label: `巡检记录${history.length ? ` (${history.length})` : ''}`,
      content: (
        <div className="ops-space-history-list">
          {history.length === 0 ? (
            <div className="ops-space-sub-empty">暂无历史巡检记录</div>
          ) : (
            history.map(row => (
              <div key={row.id} className="ops-space-history-row">
                <div className="ops-space-history-main">
                  <div className="ops-space-item-title">
                    <strong>{TRIGGER_LABELS[row.trigger] || '巡检'}</strong>
                    <span className="ops-standby-badge">
                      {formatMonitorTime ? formatMonitorTime(row.inspectedAt) : row.inspectedAt}
                    </span>
                    {row.triggeredBy && <small>由 {row.triggeredBy}</small>}
                  </div>
                  <small className="ops-space-item-note">
                    {row.host ? `${row.host} · ` : ''}
                    磁盘剩 {formatSpaceBytes(row.diskFreeBytes)}（已用 {row.diskUsedPercent}%）
                    {typeof row.feishuUsedBytes === 'number'
                      ? ` · 飞书个人 ${formatSpaceBytes(row.feishuUsedBytes)}（候选 ${row.feishuCandidateCount || 0} 项）`
                      : ''}
                    {row.freedBytes > 0 ? ` · 本次释放缓存 ${formatSpaceBytes(row.freedBytes)}` : ''}
                  </small>
                  {Array.isArray(row.skippedReasons) && row.skippedReasons.length > 0 && (
                    <small className="ops-space-skip-note">{row.skippedReasons.join('；')}</small>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      ),
    },
  ]

  return (
    <>
      <Card className="panel ops-space-card">
        <div className="ops-space-head">
          <div className="ops-space-head-left">
            <div className="ops-space-title-row">
              <i className={'ops-lamp-dot ' + lampDotClass(view?.lamp)} aria-hidden="true"/>
              <h3>空间与飞书清理巡检</h3>
              <span className="ops-standby-badge">
                {schedule.enabled ? '已启用' : '已暂停'}
              </span>
            </div>
            <p className="ops-space-subline">{scheduleSummaryText}</p>
          </div>

          {canManage ? (
            <div className="ops-space-toolbar">
              <Button
                type="button"
                variant="outline"
                size="default"
                disabled={isRunningAny}
                onClick={() => setSettingsOpen(true)}>
                <Settings2 size={15}/>巡检设置
              </Button>
              {latest && (
                <Button
                  type="button"
                  variant="outline"
                  size="default"
                  disabled={isRunningAny || reclaimableBytes <= 0}
                  onClick={openCleanConfirmModal}>
                  <Trash2 size={15}/>
                  {busyAction === 'clean'
                    ? '清理中…'
                    : reclaimableBytes > 0
                      ? `清理安全缓存 (${formatSpaceBytes(reclaimableBytes)})`
                      : '安全缓存已净'}
                </Button>
              )}
              <Button
                type="button"
                variant="default"
                size="default"
                disabled={isRunningAny}
                onClick={handleTriggerInspect}>
                <RefreshCw size={15} className={isRunningAny && busyAction !== 'clean' ? 'spin' : ''}/>
                {busyAction === 'inspect' || view?.activeJob?.mode === 'inspect' ? '体检中…' : '立即体检'}
              </Button>
            </div>
          ) : (
            <span className="ops-standby-badge">只读查看</span>
          )}
        </div>

        {inlineError && (
          <Alert tone="error" title="操作未能完成">
            <div className="ops-space-err-row">
              <span>{inlineError}</span>
              {canManage && (
                <Button type="button" variant="outline" size="sm" onClick={handleTriggerInspect}>
                  重试体检
                </Button>
              )}
            </div>
          </Alert>
        )}

        {warnings.length > 0 && (
          <Alert
            tone={warnings.some(w => w.level === 'error') ? 'error' : 'warning'}
            title="空间预警">
            {warnings.map(w => w.text).join('；')}
          </Alert>
        )}

        {!latest ? (
          <EmptyState
            icon={<HardDrive size={20} aria-hidden="true"/>}
            title="暂未生成空间与飞书巡检报告">
            <span>点击右上角「立即体检」可随时生成报告；原片、活跃剪映工程与飞书云端文档全程只读保护。</span>
          </EmptyState>
        ) : (
          <>
            <div className="ops-space-metrics-grid">
              {/* 指标卡 1：本机磁盘余量 */}
              <div className="ops-mini-stat ops-space-metric">
                <div className="ops-mini-stat-top">
                  <span>本机磁盘余量</span>
                  <strong className="ops-space-num">剩 {formatSpaceBytes(latest.disk?.freeBytes)}</strong>
                </div>
                <div className="ops-metric-bar-track">
                  <div
                    className={`ops-metric-bar-fill ${diskBarCls}`}
                    style={{ width: `${Math.min(100, Math.max(4, diskPct || 0))}%` }}
                  />
                </div>
                <small>
                  已用 {diskPct ?? 0}% / 总计 {formatSpaceBytes(latest.disk?.totalBytes)}
                  {trend ? ` · ${formatTrendClause(trend.diskFreeDeltaBytes)}` : ''}
                </small>
              </div>

              {/* 指标卡 2：可安全清理白名单缓存 */}
              <div className="ops-mini-stat ops-space-metric">
                <div className="ops-mini-stat-top">
                  <span>安全白名单缓存</span>
                  <strong className="ops-space-num">{formatSpaceBytes(reclaimableBytes, '0 MB')}</strong>
                </div>
                <div className="ops-metric-bar-track">
                  <div
                    className={'ops-metric-bar-fill ' + (reclaimableBytes > 4 * 1024 ** 3 ? 'is-yellow' : 'is-green')}
                    style={{
                      width: `${latest.disk?.totalBytes
                        ? Math.min(100, Math.max(reclaimableBytes > 0 ? 8 : 0, (reclaimableBytes / latest.disk.totalBytes) * 600))
                        : 0}%`,
                    }}
                  />
                </div>
                <small>
                  {latest.jianyingRunning
                    ? `剪映运行中已保护暂缓 · 应用缓存 ${formatSpaceBytes(appCacheCat?.reclaimableBytes, '0 MB')}`
                    : `剪映缓存 ${formatSpaceBytes(jyCacheCat?.reclaimableBytes, '0 MB')} · 应用缓存 ${formatSpaceBytes(appCacheCat?.reclaimableBytes, '0 MB')}`}
                </small>
              </div>

              {/* 指标卡 3：受保护工程与只读大文件 */}
              <div className="ops-mini-stat ops-space-metric">
                <div className="ops-mini-stat-top">
                  <span>受保护与待核对</span>
                  <strong className="ops-space-num">
                    {formatSpaceBytes(
                      latest.disk?.protectedAndReviewBytes ?? ((jyProjCat?.sizeBytes || 0) + (downloadsCat?.sizeBytes || 0)),
                      '0 MB',
                    )}
                  </strong>
                </div>
                <div className="ops-metric-bar-track">
                  <div className="ops-metric-bar-fill is-idle" style={{ width: '42%' }}/>
                </div>
                <small>
                  活跃工程 {formatSpaceBytes(jyProjCat?.sizeBytes, '0 MB')} · 下载 {formatSpaceBytes(downloadsCat?.sizeBytes, '0 MB')} · 超大文件 {(largeFilesCat?.items || []).length} 项
                </small>
              </div>

              {/* 指标卡 4：飞书云空间 */}
              <div className="ops-mini-stat ops-space-metric">
                <div className="ops-mini-stat-top">
                  <span>飞书云空间</span>
                  <strong className="ops-space-num">
                    {feishu?.authStatus === 'ok'
                      ? `个人 ${formatSpaceBytes(feishu.userQuota?.usedBytes || 0)}`
                      : feishu?.authStatus === 'keychain_locked'
                        ? '待解锁钥匙串'
                        : '待刷新飞书授权'}
                  </strong>
                </div>
                <div className="ops-metric-bar-track">
                  <div
                    className={`ops-metric-bar-fill ${feishuBarCls}`}
                    style={{
                      width: `${typeof feishuPct === 'number'
                        ? Math.min(100, Math.max(5, feishuPct))
                        : (feishu?.authStatus === 'ok' ? 36 : 12)}%`,
                    }}
                  />
                </div>
                <small>
                  {feishu?.authStatus === 'ok'
                    ? `${feishu.tenantQuota?.isExceeded ? '组织配额已满' : '组织配额正常'} · 云文档 ${formatSpaceBytes(feishuCcm?.usedBytes || 0)}${trend && typeof trend.feishuUsedDeltaBytes === 'number' ? ` · ${formatTrendClause(trend.feishuUsedDeltaBytes)}` : ''}`
                    : (feishu?.statusMessage || '仅只读输出待归档瘦身清单')}
                </small>
              </div>
            </div>

            <div className="ops-space-fold-bar">
              <button
                type="button"
                className="ops-space-fold-btn"
                aria-expanded={detailsOpen}
                onClick={() => setDetailsOpen(v => !v)}>
                <ChevronRight size={14} className={'ops-fold-arrow' + (detailsOpen ? ' is-rotated' : '')} aria-hidden="true"/>
                <span>{detailsOpen ? '收起巡检报告与飞书瘦身清单' : '查看可清理明细、飞书待瘦身清单与历史记录'}</span>
              </button>
              <small className="ops-space-safety-hint">
                <ShieldCheck size={13} aria-hidden="true"/>
                <span>原片、活跃剪映工程与飞书文档均只读保护</span>
              </small>
            </div>

            {detailsOpen && (
              <div
                className="ops-space-details-wrap"
                onClick={e => {
                  const tabEl = e.target?.closest?.('[role="tab"]')
                  if (!tabEl) return
                  const allTabs = Array.from(tabEl.parentElement?.querySelectorAll?.('[role="tab"]') || [])
                  const idx = allTabs.indexOf(tabEl)
                  if (idx >= 0 && tabItems[idx]) setActiveTab(tabItems[idx].value)
                }}>
                <Tabs
                  aria-label="空间与飞书巡检明细"
                  value={activeTab}
                  onValueChange={setActiveTab}
                  items={tabItems}
                />
              </div>
            )}
          </>
        )}
      </Card>

      {/* 弹窗 1：每周定时巡检配置 */}
      <Modal
        open={settingsOpen}
        onOpenChange={open => { if (!settingsSaving) setSettingsOpen(open) }}
        title="每周空间与飞书巡检设置"
        description="默认每周日 22:00 自动执行一次体检，也可随时手动一键触发。">
        <form className="ops-space-modal-form" onSubmit={handleSaveSettings}>
          <div className="ops-space-switch-box">
            <Switch
              checked={cfgEnabled}
              onCheckedChange={setCfgEnabled}
              label="启用每周定时自动巡检"
            />
          </div>

          <div className="ops-space-two-col">
            <Field label="执行星期">
              <Select value={cfgDay} onChange={e => setCfgDay(e.target.value)} disabled={!cfgEnabled}>
                {DAY_OPTIONS.map(opt => (
                  <option key={opt.value} value={opt.value}>{opt.label}</option>
                ))}
              </Select>
            </Field>
            <Field label="执行时间（北京时间）">
              <Input
                type="time"
                value={cfgTime}
                disabled={!cfgEnabled}
                onChange={e => setCfgTime(e.target.value)}
              />
            </Field>
          </div>

          <div className="ops-space-switch-box">
            <Switch
              checked={cfgAutoClean}
              onCheckedChange={setCfgAutoClean}
              label="每周定时巡检时自动清理安全白名单缓存"
            />
            <small className="ops-space-switch-hint">
              仅清理剪映缓存与应用白名单缓存（剪映运行中自动跳过）；绝不删除原片、活跃剪映工程、下载目录或飞书云端文档。
            </small>
          </div>

          <div className="ops-space-three-col">
            <Field label="超大文件门槛 (MB)">
              <Input
                type="number"
                min={10}
                max={20480}
                value={cfgLargeMb}
                onChange={e => setCfgLargeMb(e.target.value)}
              />
            </Field>
            <Field label="磁盘预警余量 (GB)">
              <Input
                type="number"
                min={5}
                max={500}
                value={cfgDiskWarnGb}
                onChange={e => setCfgDiskWarnGb(e.target.value)}
              />
            </Field>
            <Field label="飞书个人预警 (%)">
              <Input
                type="number"
                min={50}
                max={99}
                value={cfgFeishuWarnPct}
                onChange={e => setCfgFeishuWarnPct(e.target.value)}
              />
            </Field>
          </div>

          {settingsError && <Alert tone="error">{settingsError}</Alert>}

          <div className="vf-modal-actions">
            <Button
              type="button"
              variant="outline"
              disabled={settingsSaving}
              onClick={() => setSettingsOpen(false)}>
              取消
            </Button>
            <Button type="submit" variant="default" disabled={settingsSaving}>
              {settingsSaving ? '保存中…' : '保存设置'}
            </Button>
          </div>
        </form>
      </Modal>

      {/* 弹窗 2：确认清理安全白名单缓存 */}
      <Modal
        open={cleanOpen}
        onOpenChange={open => { if (busyAction !== 'clean') setCleanOpen(open) }}
        title="确认清理安全白名单缓存"
        description="仅清理下方已勾选的可自动重建缓存，所有创作资产与云端文档均保持不动。">
        <form className="ops-space-modal-form" onSubmit={handleConfirmClean}>
          <div className="ops-space-clean-options">
            <div className="ops-space-clean-item">
              <Checkbox
                checked={Boolean(cleanTargets.jianying_cache && !latest?.jianyingRunning)}
                disabled={Boolean(latest?.jianyingRunning)}
                onCheckedChange={v => setCleanTargets(cur => ({ ...cur, jianying_cache: Boolean(v) }))}
                label={`剪映缓存白名单（${formatSpaceBytes(jyCacheCat?.reclaimableBytes, '0 MB')}）`}
              />
              <small>
                {latest?.jianyingRunning
                  ? '检测到剪映专业版正在运行，已自动锁定跳过以保护活跃草稿'
                  : '仅清理 Cache / Log / VELog / Crash / LVOPTmp 渲染与日志缓存'}
              </small>
            </div>

            <div className="ops-space-clean-item">
              <Checkbox
                checked={Boolean(cleanTargets.app_cache)}
                onCheckedChange={v => setCleanTargets(cur => ({ ...cur, app_cache: Boolean(v) }))}
                label={`应用白名单缓存（${formatSpaceBytes(appCacheCat?.reclaimableBytes, '0 MB')}）`}
              />
              <small>仅清理 Homebrew / pip / uv / npm / 浏览器静态缓存，不触碰任何网站登录态</small>
            </div>
          </div>

          <Alert tone="info" title="严格保护不触碰的范围">
            剪映活跃工程与素材（Projects / Resources / Presets / Cloud files）、下载目录（~/Downloads）、原片与超大文件、飞书云文档及聊天会议文件均不会删除。
          </Alert>

          {cleanError && <Alert tone="error">{cleanError}</Alert>}

          <div className="vf-modal-actions">
            <Button
              type="button"
              variant="outline"
              disabled={busyAction === 'clean'}
              onClick={() => setCleanOpen(false)}>
              取消
            </Button>
            <Button
              type="submit"
              variant="default"
              disabled={busyAction === 'clean' || (!cleanTargets.jianying_cache && !cleanTargets.app_cache)}>
              {busyAction === 'clean'
                ? '清理中…'
                : `确认清理${selectedCleanPreviewBytes > 0 ? ` (${formatSpaceBytes(selectedCleanPreviewBytes)})` : ''}`}
            </Button>
          </div>
        </form>
      </Modal>
    </>
  )
}
