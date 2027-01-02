import { Picker } from './components/ui/Picker.jsx'
import React, { useMemo, useState, useSyncExternalStore } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { Bot, Check, ChevronRight, Laptop, Play, Plus, Send, X } from 'lucide-react'
import { Card } from './components/ui/card.jsx'
import { Button } from './components/ui/button.jsx'
import { isUserSuperAdmin } from './modules.js'
import {
  acceptAndLaunchLocalDispatch,
  getLocalDeviceSnapshot,
  hasLocalDeviceBridge,
  subscribeLocalDevice,
  syncLocalDeviceNow,
} from './local-device-bridge.js'

const AGENT_LABELS = {
  auto: '自动匹配已装智能体',
  codex: 'Codex',
  antigravity: 'Antigravity',
  claude: 'Claude',
}

function metricTone(pct, warn = 78, high = 90) {
  if (typeof pct !== 'number') return 'is-idle'
  return pct >= high ? 'is-red' : pct >= warn ? 'is-yellow' : 'is-green'
}

export default function TeamDevicesSection({
  currentUser,
  canAdminOps = false,
  clientDevices = [],
  toggleCatalog = [],
  agentDispatches = [],
  formatMonitorTime,
  formatUptime,
  renderServicesBar,
  onToggleDeviceConfig,
  toggleBusyKey = '',
  onApplyMonitor,
  onNotice,
}) {
  const localSnap = useSyncExternalStore(subscribeLocalDevice, getLocalDeviceSnapshot)
  const [openDevIds, setOpenDevIds] = useState(() => new Set())
  const [openDispatchIds, setOpenDispatchIds] = useState(() => new Set())
  const [showFinishedDispatches, setShowFinishedDispatches] = useState(false)

  const [createOpen, setCreateOpen] = useState(false)
  const [targetDevId, setTargetDevId] = useState('')
  const [taskTitle, setTaskTitle] = useState('')
  const [taskPrompt, setTaskPrompt] = useState('')
  const [prefAgent, setPrefAgent] = useState('auto')
  const [submitting, setSubmitting] = useState(false)
  const [formErr, setFormErr] = useState('')

  const [completeModal, setCompleteModal] = useState(null)
  const [completeSummary, setCompleteSummary] = useState('')
  const [actionBusyId, setActionBusyId] = useState('')

  const isSuper = isUserSuperAdmin(currentUser)
  const hasTeamAdmin = Boolean(canAdminOps || isSuper)

  // 排除已绑定到上方 Mac mini / MacBook Pro 值班机的宿主分身，保持清晰分层
  const personalDevices = useMemo(
    () => (Array.isArray(clientDevices) ? clientDevices.filter(d => d && !d.linkedDutyWorkerId) : []),
    [clientDevices],
  )
  // 当前账号有权派单的目标电脑（超级管理员可向全部开启接单的团队电脑派发）
  const dispatchableDevices = useMemo(
    () => (Array.isArray(clientDevices)
      ? clientDevices.filter(d => d && d.toggles?.taskReceiver !== false && (hasTeamAdmin || (currentUser?.id && d.ownerId === currentUser.id)))
      : []),
    [clientDevices, hasTeamAdmin, currentUser?.id],
  )

  const onlineCount = personalDevices.filter(d => d.online).length

  const { activeDispatches, finishedDispatches } = useMemo(() => {
    const active = []
    const settled = []
    for (const d of (Array.isArray(agentDispatches) ? agentDispatches : [])) {
      if (!d) continue
      if (d.status === 'pending' || d.status === 'running') active.push(d)
      else settled.push(d)
    }
    return { activeDispatches: active, finishedDispatches: settled }
  }, [agentDispatches])

  const visibleDispatches = showFinishedDispatches
    ? [...activeDispatches, ...finishedDispatches.slice(0, 15)]
    : activeDispatches

  function toggleDev(id) {
    setOpenDevIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function toggleDispatchRow(id) {
    setOpenDispatchIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function openDispatchModalFor(devId = '') {
    const preferred = devId || localSnap.deviceId || dispatchableDevices.find(d => d.online)?.deviceId || dispatchableDevices[0]?.deviceId || ''
    setTargetDevId(preferred)
    setTaskTitle('')
    setTaskPrompt('')
    setPrefAgent('auto')
    setFormErr('')
    setCreateOpen(true)
  }

  async function submitCreateDispatch(e) {
    e?.preventDefault()
    if (submitting) return
    if (!targetDevId) {
      setFormErr('请先选择一台已接入的团队电脑')
      return
    }
    if (!taskTitle.trim() || !taskPrompt.trim()) {
      setFormErr('请填写任务标题和具体执行说明')
      return
    }
    setSubmitting(true)
    setFormErr('')
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'ops.createAgentDispatch',
          input: {
            targetDeviceId: targetDevId,
            title: taskTitle.trim(),
            prompt: taskPrompt.trim(),
            preferredAgent: prefAgent,
          },
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || '派发任务失败')
      if (json.monitor) onApplyMonitor?.(json.monitor)
      setCreateOpen(false)
      onNotice?.(`已向「${json.dispatch?.targetDeviceName || '目标电脑'}」派发任务`)
      if (localSnap.deviceId && targetDevId === localSnap.deviceId) {
        void syncLocalDeviceNow()
      }
    } catch (err) {
      setFormErr(err?.message || '派发失败')
    } finally {
      setSubmitting(false)
    }
  }

  async function handleAcceptLocal(d) {
    if (actionBusyId) return
    setActionBusyId(d.id)
    try {
      const res = await acceptAndLaunchLocalDispatch(d)
      if (res?.monitor) onApplyMonitor?.(res.monitor)
      onNotice?.(`已在本机隔离目录唤起本地智能体执行「${d.title}」`)
    } catch (err) {
      onNotice?.(err?.message || '启动本地智能体失败')
    } finally {
      setActionBusyId('')
    }
  }

  async function handleCancelOrReject(d, operation) {
    if (actionBusyId) return
    setActionBusyId(d.id)
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'ops.cancelAgentDispatch',
          input: { dispatchId: d.id, operation },
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || '操作失败')
      if (json.monitor) onApplyMonitor?.(json.monitor)
      onNotice?.(operation === 'reject' ? '已退回该派单' : '已取消该派单')
      if (hasLocalDeviceBridge()) void syncLocalDeviceNow({ triggerAutoAccept: false })
    } catch (err) {
      onNotice?.(err?.message || '操作失败')
    } finally {
      setActionBusyId('')
    }
  }

  async function submitManualComplete(e) {
    e?.preventDefault()
    if (!completeModal || actionBusyId) return
    setActionBusyId(completeModal.id)
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'ops.reportAgentDispatch',
          input: {
            dispatchId: completeModal.id,
            status: 'succeeded',
            summary: completeSummary.trim() || '已在本地确认完成',
          },
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || '提交失败')
      if (json.monitor) onApplyMonitor?.(json.monitor)
      setCompleteModal(null)
      setCompleteSummary('')
      onNotice?.('已标记任务完成并保存结果摘要')
    } catch (err) {
      onNotice?.(err?.message || '提交失败')
    } finally {
      setActionBusyId('')
    }
  }

  const personalCatalog = useMemo(
    () => toggleCatalog.filter(t => Array.isArray(t.scopes) && t.scopes.includes('personal')),
    [toggleCatalog],
  )

  return (
    <>
      <Card className="panel ops-team-devices-panel">
        <div className="ops-clean-section-head">
          <div className="ops-team-head-left">
            <h3>团队工作电脑</h3>
            <small className="ops-clean-hint">
              {personalDevices.length > 0
                ? `${onlineCount} / ${personalDevices.length} 台在线 · 离线不报警`
                : '成员登录新版客户端即自动登记'}
            </small>
          </div>
          {dispatchableDevices.length > 0 && (
            <Button type="button" size="xs" variant="outline" onClick={() => openDispatchModalFor('')}>
              <Plus size={12}/>派发任务
            </Button>
          )}
        </div>

        {personalDevices.length === 0 ? (
          <div className="ops-team-empty">
            <Laptop size={15}/>
            <span>暂未检测到个人工作电脑接入。任何装有「向量森林」桌面客户端的电脑打开登录后都会自动显示在这里，并可按需开关后台程序或接收智能体任务。</span>
          </div>
        ) : (
          <div className="ops-team-device-list">
            {personalDevices.map(dev => {
              const isOpen = openDevIds.has(dev.deviceId)
              const isThisMachine = Boolean(localSnap.deviceId && localSnap.deviceId === dev.deviceId)
              const isOwner = Boolean(currentUser?.id && dev.ownerId === currentUser.id)
              const canEditDev = Boolean(isOwner || hasTeamAdmin)
              const m = dev.systemMetrics || null
              const dot = !dev.online
                ? 'is-idle'
                : dev.status === 'online_busy'
                  ? 'is-blue'
                  : dev.lamp === 'yellow'
                    ? 'is-yellow'
                    : 'is-green'

              const rightParts = []
              if (!dev.online) {
                rightParts.push('离线')
              } else if (dev.activeDispatchTitle) {
                rightParts.push(`执行中：${dev.activeDispatchTitle.slice(0, 14)}`)
              } else {
                rightParts.push('在线')
                if (typeof m?.memPercent === 'number') rightParts.push(`内存 ${Math.round(m.memPercent)}%`)
                if (typeof m?.batteryPercent === 'number') rightParts.push(`电量 ${Math.round(m.batteryPercent)}%`)
              }

              const receiverOn = dev.toggles?.taskReceiver !== false
              const autoAcceptOn = Boolean(dev.toggles?.autoAcceptTasks)
              const receiverDetail = !receiverOn
                ? '已关闭派单（超管可直接开启）'
                : (autoAcceptOn ? '超管可直控 · 派单后空闲自动执行' : '超管可直控 · 未开自动接单时点接单执行')
              const rawSvcs = Array.isArray(dev.services) && dev.services.length > 0
                ? dev.services
                : [
                    { id: 'vf-task-receiver', label: '接收团队派单', status: 'running', detail: '' },
                    { id: 'keepawake', label: '防休眠守护', status: 'stopped', detail: '' },
                    { id: 'terminal-autoclose', label: '空闲终端清理', status: 'stopped', detail: '' },
                  ]
              const baseSvcs = rawSvcs.map(svc => {
                if (!svc) return svc
                if (svc.id === 'vf-task-receiver') {
                  return {
                    ...svc,
                    status: receiverOn ? (dev.online ? 'running' : 'ready') : 'stopped',
                    detail: receiverDetail,
                  }
                }
                if (svc.id === 'keepawake') {
                  const on = Boolean(dev.toggles?.keepawake)
                  return {
                    ...svc,
                    status: on ? (dev.online ? 'running' : 'ready') : 'stopped',
                    detail: on ? '保持唤醒中' : '未启用',
                  }
                }
                if (svc.id === 'terminal-autoclose') {
                  const on = Boolean(dev.toggles?.terminalAutoclose)
                  return {
                    ...svc,
                    status: on ? (dev.online ? 'running' : 'ready') : 'stopped',
                    detail: on ? '10 分钟无操作自动关窗' : '未启用',
                  }
                }
                return svc
              })

              return (
                <div key={dev.deviceId} className={'ops-team-dev-row' + (isOpen ? ' is-open' : '')}>
                  <button
                    type="button"
                    className="ops-team-dev-trigger"
                    aria-expanded={isOpen}
                    onClick={() => toggleDev(dev.deviceId)}
                  >
                    <span className="ops-fold-left">
                      <i className={'ops-lamp-dot ' + dot} aria-hidden="true"/>
                      <strong>{dev.name}</strong>
                      {dev.ownerName && <span className="ops-standby-badge">{dev.ownerName}</span>}
                      {isThisMachine && <span className="ops-this-device-badge">本机</span>}
                    </span>
                    <span className="ops-fold-right numeric">
                      <span>{rightParts.join(' · ')}</span>
                      <ChevronRight size={14} className="ops-fold-arrow"/>
                    </span>
                  </button>

                  {isOpen && (
                    <div className="ops-fold-body">
                      <div className="ops-mini-stats-grid numeric">
                        <div className="ops-mini-stat">
                          <div className="ops-mini-stat-top">
                            <span>CPU</span>
                            <strong>{dev.online && typeof m?.cpuPercent === 'number' ? `${m.cpuPercent}%` : '--'}</strong>
                          </div>
                          <div className="ops-metric-bar-track">
                            <div className={'ops-metric-bar-fill ' + (dev.online ? metricTone(m?.cpuPercent, 75, 88) : 'is-idle')}
                              style={{ width: `${dev.online && typeof m?.cpuPercent === 'number' ? Math.max(4, Math.min(100, m.cpuPercent)) : 0}%` }}/>
                          </div>
                          <small>{dev.model || '工作电脑处理器'}</small>
                        </div>

                        <div className="ops-mini-stat">
                          <div className="ops-mini-stat-top">
                            <span>内存</span>
                            <strong>
                              {dev.online && typeof m?.memUsedGb === 'number' && m?.memTotalGb
                                ? `${m.memUsedGb} / ${m.memTotalGb} GB`
                                : '--'}
                            </strong>
                          </div>
                          <div className="ops-metric-bar-track">
                            <div className={'ops-metric-bar-fill ' + (dev.online ? metricTone(m?.memPercent, 80, 90) : 'is-idle')}
                              style={{ width: `${dev.online && typeof m?.memPercent === 'number' ? Math.max(4, Math.min(100, m.memPercent)) : 0}%` }}/>
                          </div>
                          <small>{dev.online ? '客户端实时采样' : '电脑当前离线'}</small>
                        </div>

                        <div className="ops-mini-stat">
                          <div className="ops-mini-stat-top">
                            <span>磁盘与电源</span>
                            <strong>
                              {dev.online && typeof m?.diskFreeGb === 'number' ? `剩 ${m.diskFreeGb} GB` : '--'}
                            </strong>
                          </div>
                          <div className="ops-metric-bar-track">
                            <div className={'ops-metric-bar-fill ' + (dev.online ? metricTone(m?.diskUsedPercent, 82, 92) : 'is-idle')}
                              style={{ width: `${dev.online && typeof m?.diskUsedPercent === 'number' ? Math.max(4, Math.min(100, m.diskUsedPercent)) : 0}%` }}/>
                          </div>
                          <small>
                            {dev.online && typeof m?.batteryPercent === 'number'
                              ? `电量 ${Math.round(m.batteryPercent)}%${m.batteryCharging ? ' · 充电中' : ''}`
                              : (m?.diskTotalGb ? `总计 ${m.diskTotalGb} GB` : '本机存储')}
                          </small>
                        </div>

                        <div className="ops-mini-stat">
                          <div className="ops-mini-stat-top">
                            <span>本地智能体</span>
                            <strong>
                              {dev.installedAgents?.length > 0 ? `${dev.installedAgents.length} 个就绪` : '内置宿主'}
                            </strong>
                          </div>
                          <div className="ops-metric-bar-track">
                            <div className={'ops-metric-bar-fill ' + (dev.online ? 'is-green' : 'is-idle')}
                              style={{ width: dev.online ? '100%' : '0%' }}/>
                          </div>
                          <small>
                            {dev.installedAgents?.length > 0 ? dev.installedAgents.join(' / ') : '支持接单'}
                            {typeof dev.syncedSkillsCount === 'number' ? ` · ${dev.syncedSkillsCount} 个 Skill` : ''}
                          </small>
                        </div>
                      </div>

                      {renderServicesBar(`client:${dev.deviceId}`, baseSvcs, dev.online, '离线', {
                        targetId: dev.deviceId,
                        scope: 'personal',
                        toggles: dev.toggles || {},
                        catalog: personalCatalog,
                        canEdit: canEditDev,
                        onToggle: onToggleDeviceConfig,
                        busyKey: toggleBusyKey,
                      })}

                      <div className="ops-fold-foot numeric">
                        <span>
                          {dev.lastHeartbeatAt ? `最近在线 ${formatMonitorTime(dev.lastHeartbeatAt, true)}` : '尚未上报'}
                          {dev.online && m?.uptimeSeconds ? ` · 运行 ${formatUptime(m.uptimeSeconds)}` : ''}
                        </span>
                        <div className="ops-fold-foot-btns">
                          {(isOwner || hasTeamAdmin) && dev.toggles?.taskReceiver !== false && (
                            <Button type="button" size="xs" variant="outline" onClick={() => openDispatchModalFor(dev.deviceId)}>
                              <Send size={12}/>向此电脑派单
                            </Button>
                          )}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}

        {personalDevices.length > 0 && openDevIds.size > 0 && (
          <p className="ops-team-perm-hint">
            开启接单无需成员电脑确认或系统授权；仅首次创建本地任务目录时系统会弹一次「文稿」读写授权。
          </p>
        )}

        {/* 团队本地智能体派单流（紧凑单行，点击展开看详情与回传结果） */}
        {(activeDispatches.length > 0 || finishedDispatches.length > 0) && (
          <div className="ops-team-dispatches-block">
            <div className="ops-team-dispatches-head">
              <span>本地智能体派单（{activeDispatches.length} 进行中）</span>
              {finishedDispatches.length > 0 && (
                <button
                  type="button"
                  className="ops-link-btn"
                  onClick={() => setShowFinishedDispatches(v => !v)}
                >
                  {showFinishedDispatches ? '隐藏已完成' : `查看已完成 (${finishedDispatches.length})`}
                </button>
              )}
            </div>

            {visibleDispatches.length > 0 && (
              <div className="ops-team-dispatch-rows">
                {visibleDispatches.map(d => {
                  const rowOpen = openDispatchIds.has(d.id)
                  const isTargetMine = Boolean(
                    (localSnap.deviceId && d.targetDeviceId === localSnap.deviceId) ||
                    (currentUser?.id && d.targetOwnerId === currentUser.id)
                  )
                  const canRunOnThisClient = Boolean(
                    hasLocalDeviceBridge() &&
                    d.status === 'pending' &&
                    (!d.targetDeviceId || !localSnap.deviceId || d.targetDeviceId === localSnap.deviceId) &&
                    isTargetMine
                  )
                  const canCancel = Boolean(
                    (d.status === 'pending' || d.status === 'running') &&
                    (hasTeamAdmin || (currentUser?.id && d.createdById === currentUser.id))
                  )
                  const dotCls = d.status === 'running'
                    ? 'is-blue'
                    : d.status === 'pending'
                      ? 'is-yellow'
                      : d.status === 'succeeded'
                        ? 'is-green'
                        : d.status === 'failed'
                          ? 'is-red'
                          : 'is-idle'
                  const stLabel = d.status === 'pending'
                    ? '待接单'
                    : d.status === 'running'
                      ? '执行中'
                      : d.status === 'succeeded'
                        ? '已完成'
                        : d.status === 'rejected'
                          ? '已退回'
                          : d.status === 'canceled'
                            ? '已取消'
                            : '失败'

                  return (
                    <div key={d.id} className={'ops-dispatch-item' + (rowOpen ? ' is-open' : '')}>
                      <div className="ops-dispatch-item-bar">
                        <button
                          type="button"
                          className="ops-dispatch-item-main"
                          onClick={() => toggleDispatchRow(d.id)}
                        >
                          <i className={'ops-lamp-dot ' + dotCls} aria-hidden="true"/>
                          <strong>{d.title}</strong>
                          <span className="ops-dispatch-target">
                            → {d.claimedByDeviceName || d.targetDeviceName || d.targetOwnerName || '团队电脑'}
                          </span>
                          <span className="ops-dispatch-state numeric">{stLabel}</span>
                        </button>

                        <div className="ops-dispatch-item-actions">
                          {canRunOnThisClient && (
                            <Button
                              type="button"
                              size="xs"
                              disabled={Boolean(actionBusyId)}
                              onClick={() => handleAcceptLocal(d)}
                            >
                              <Play size={11}/>
                              {actionBusyId === d.id ? '启动中…' : '开始本地执行'}
                            </Button>
                          )}
                          {d.status === 'pending' && isTargetMine && (
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              disabled={Boolean(actionBusyId)}
                              onClick={() => handleCancelOrReject(d, 'reject')}
                            >
                              退回
                            </Button>
                          )}
                          {d.status === 'running' && (isTargetMine || hasTeamAdmin) && (
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              disabled={Boolean(actionBusyId)}
                              onClick={() => { setCompleteModal(d); setCompleteSummary(d.resultSummary || '') }}
                            >
                              <Check size={11}/>完结
                            </Button>
                          )}
                          {canCancel && !(d.status === 'pending' && isTargetMine) && (
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              disabled={Boolean(actionBusyId)}
                              onClick={() => handleCancelOrReject(d, 'cancel')}
                            >
                              取消
                            </Button>
                          )}
                        </div>
                      </div>

                      {rowOpen && (
                        <div className="ops-dispatch-item-detail">
                          <div className="ops-dispatch-meta numeric">
                            <span>派单人：{d.createdByName || '团队'}</span>
                            <span>创建时间：{formatMonitorTime(d.createdAt, true)}</span>
                            {d.preferredAgent && d.preferredAgent !== 'auto' && <span>指定智能体：{d.preferredAgent}</span>}
                          </div>
                          <p className="ops-dispatch-prompt">{d.prompt}</p>
                          {(d.resultSummary || d.progress) && (
                            <div className="ops-dispatch-result">
                              <strong>{d.status === 'succeeded' ? '回传结果：' : '当前进展：'}</strong>
                              <span>{d.resultSummary || d.progress}</span>
                            </div>
                          )}
                          {Array.isArray(d.outputFiles) && d.outputFiles.length > 0 && (
                            <div className="ops-dispatch-files numeric">
                              产出文件：{d.outputFiles.join('、')}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}
      </Card>

      {/* 派发本地智能体任务弹窗 */}
      <Dialog.Root open={createOpen} onOpenChange={setCreateOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay"/>
          <Dialog.Content className="dialog-content ops-team-dispatch-dialog">
            <div className="dialog-head">
              <Dialog.Title>派发本地智能体任务</Dialog.Title>
              <Dialog.Description>
                目标电脑在「向量森林」客户端确认接单（或开启空闲自动接单）后，会在独立隔离文件夹内唤起可见的本地智能体对话并自动回传结果。
              </Dialog.Description>
            </div>
            <Dialog.Close className="icon-button dialog-close" aria-label="关闭派单弹窗"><X size={16}/></Dialog.Close>

            <form className="ops-dispatch-form" onSubmit={submitCreateDispatch}>
              <label className="ops-form-field">
                <span>目标工作电脑</span>
                <Picker value={targetDevId} onChange={e => setTargetDevId(e.target.value)}>
                  {dispatchableDevices.map(dev => (
                    <option key={dev.deviceId} value={dev.deviceId}>
                      {dev.name}{dev.ownerName ? `（${dev.ownerName}）` : ''} · {dev.online ? '当前在线' : '离线（上线后可接单）'}
                    </option>
                  ))}
                </Picker>
              </label>

              <label className="ops-form-field">
                <span>优先调用智能体</span>
                <Picker value={prefAgent} onChange={e => setPrefAgent(e.target.value)}>
                  {Object.entries(AGENT_LABELS).map(([k, label]) => (
                    <option key={k} value={k}>{label}</option>
                  ))}
                </Picker>
              </label>

              <label className="ops-form-field">
                <span>任务标题</span>
                <input
                  type="text"
                  maxLength={120}
                  placeholder="例如：拆解本周 5 条高赞参考片并整理开头结构"
                  value={taskTitle}
                  onChange={e => setTaskTitle(e.target.value)}
                />
              </label>

              <label className="ops-form-field">
                <span>任务具体要求</span>
                <textarea
                  rows={4}
                  maxLength={8000}
                  placeholder="写清需要本地智能体完成的目标、参考素材及需要回传的结果说明…"
                  value={taskPrompt}
                  onChange={e => setTaskPrompt(e.target.value)}
                />
              </label>

              {formErr && <p className="ops-monitor-error" role="alert">{formErr}</p>}

              <div className="ops-dialog-actions">
                <Button type="button" variant="outline" size="sm" onClick={() => setCreateOpen(false)}>
                  取消
                </Button>
                <Button type="submit" size="sm" disabled={submitting}>
                  <Bot size={14}/>
                  {submitting ? '派发中…' : '确认派发'}
                </Button>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* 手动填写结果完结弹窗 */}
      <Dialog.Root open={Boolean(completeModal)} onOpenChange={open => { if (!open) setCompleteModal(null) }}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay"/>
          <Dialog.Content className="dialog-content ops-team-dispatch-dialog">
            <div className="dialog-head">
              <Dialog.Title>提交本地任务完成摘要</Dialog.Title>
              <Dialog.Description>{completeModal?.title}</Dialog.Description>
            </div>
            <Dialog.Close className="icon-button dialog-close" aria-label="关闭完结弹窗"><X size={16}/></Dialog.Close>

            <form className="ops-dispatch-form" onSubmit={submitManualComplete}>
              <label className="ops-form-field">
                <span>执行结果摘要</span>
                <textarea
                  rows={3}
                  maxLength={800}
                  placeholder="简要说明完成情况或产出文档位置…"
                  value={completeSummary}
                  onChange={e => setCompleteSummary(e.target.value)}
                />
              </label>
              <div className="ops-dialog-actions">
                <Button type="button" variant="outline" size="sm" onClick={() => setCompleteModal(null)}>
                  取消
                </Button>
                <Button type="submit" size="sm" disabled={Boolean(actionBusyId)}>
                  <Check size={14}/>标记已完成
                </Button>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  )
}
