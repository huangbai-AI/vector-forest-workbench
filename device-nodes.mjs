import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { fail, readJson, storagePrefix, writeJson, writeJsonBatch } from './storage.mjs'
import { appendProductionReturn, dispatchReturn, productionLink, productionStep, productionText } from './production-returns.mjs'
import { findStudioProject } from './studio.mjs'
import { deliverables, productionSkills } from './src/production-model.js'
import { assertModuleAccess, getActiveAccountById, hasModuleAccess, isSuperAdmin } from './accounts.mjs'

const ADMIN_EMAIL_TOKEN_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])+)+$/i

function assertOpsControlAccess(actor) {
  if (!actor?.id) fail('请先登录账号', 401)
  const configured = Object.hasOwn(process.env, 'VF_OPS_ADMIN_EMAILS') && process.env.VF_OPS_ADMIN_EMAILS !== undefined
  if (configured) {
    const tokens = String(process.env.VF_OPS_ADMIN_EMAILS || '')
      .split(/[,;\s]+/)
      .map(s => s.trim().toLowerCase())
      .filter(s => s && ADMIN_EMAIL_TOKEN_RE.test(s))
    const email = String(actor.username || '').trim().toLowerCase()
    if (tokens.length === 0 || !email || !tokens.includes(email)) {
      fail('你没有设备运维管理权限', 403)
    }
    return
  }
  if (!isSuperAdmin(actor)) {
    fail('仅超级管理员具备设备运维管理权限', 403)
  }
}

function sanitizeOpsText(raw, maxLength = 320) {
  if (raw === null || raw === undefined) return ''
  let text = String(raw)
    .replace(/<[^>]*>/g, ' ')
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  text = text.replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi, '[已脱敏凭据]')
  if (text.length > maxLength) text = text.slice(0, maxLength).trim()
  return text
}

function safeFloat(val, min, max, decimals = 1) {
  const n = typeof val === 'number' ? val : (typeof val === 'string' && val.trim() ? Number(val) : NaN)
  if (!Number.isFinite(n) || n < min || n > max) return null
  const factor = 10 ** decimals
  return Math.round(n * factor) / factor
}

function normalizeSystemMetrics(rawInput, prevObj = null) {
  if (!rawInput || typeof rawInput !== 'object') return prevObj || null
  const cpuPercent = safeFloat(rawInput.cpuPercent, 0, 100, 1)
  const loadAvg1m = safeFloat(rawInput.loadAvg1m, 0, 512, 2)
  const cpuCores = safeFloat(rawInput.cpuCores, 1, 256, 0)
  const memUsedGb = safeFloat(rawInput.memUsedGb, 0, 4096, 2)
  const memTotalGb = safeFloat(rawInput.memTotalGb, 0.1, 4096, 2)
  const explicitMemPct = safeFloat(rawInput.memPercent, 0, 100, 1)
  const memPercent = explicitMemPct !== null
    ? explicitMemPct
    : (memUsedGb !== null && memTotalGb ? Math.min(100, Math.round((memUsedGb / memTotalGb) * 1000) / 10) : null)
  const diskFreeGb = safeFloat(rawInput.diskFreeGb, 0, 1000000, 1)
  const diskTotalGb = safeFloat(rawInput.diskTotalGb, 0.1, 1000000, 1)
  const explicitDiskPct = safeFloat(rawInput.diskUsedPercent, 0, 100, 1)
  const diskUsedPercent = explicitDiskPct !== null
    ? explicitDiskPct
    : (diskFreeGb !== null && diskTotalGb ? Math.min(100, Math.round(((diskTotalGb - diskFreeGb) / diskTotalGb) * 1000) / 10) : null)
  const uptimeSeconds = safeFloat(rawInput.uptimeSeconds, 0, 1000000000, 0)
  const batteryPercent = safeFloat(rawInput.batteryPercent, 0, 100, 0)
  const batteryCharging = typeof rawInput.batteryCharging === 'boolean' ? rawInput.batteryCharging : (prevObj?.batteryCharging ?? null)
  const chargeLimitPercent = safeFloat(rawInput.chargeLimitPercent, 10, 100, 0)
  if ([cpuPercent, loadAvg1m, memUsedGb, memPercent, diskFreeGb, batteryPercent].every(v => v === null)) {
    return prevObj || null
  }
  return {
    cpuPercent,
    loadAvg1m,
    cpuCores,
    memUsedGb,
    memTotalGb,
    memPercent,
    diskFreeGb,
    diskTotalGb,
    diskUsedPercent,
    uptimeSeconds,
    ...(batteryPercent !== null ? { batteryPercent } : {}),
    ...(batteryCharging !== null ? { batteryCharging } : {}),
    ...(chargeLimitPercent !== null ? { chargeLimitPercent } : {}),
    collectedAt: new Date().toISOString(),
  }
}

function evaluateSystemMetrics(rawMetrics) {
  if (!rawMetrics || typeof rawMetrics !== 'object') return null
  const warnings = []
  let level = 'normal'
  if (typeof rawMetrics.cpuPercent === 'number' && rawMetrics.cpuPercent >= 85) {
    level = 'high'
    warnings.push(`CPU 占用偏高（${Math.round(rawMetrics.cpuPercent)}%）`)
  } else if (typeof rawMetrics.cpuPercent === 'number' && rawMetrics.cpuPercent >= 75) {
    level = 'warning'
    warnings.push(`CPU 占用较高（${Math.round(rawMetrics.cpuPercent)}%）`)
  }
  if (typeof rawMetrics.memPercent === 'number' && rawMetrics.memPercent >= 90) {
    level = 'high'
    warnings.push(`内存占用偏高（${Math.round(rawMetrics.memPercent)}%）`)
  } else if (typeof rawMetrics.memPercent === 'number' && rawMetrics.memPercent >= 82) {
    if (level === 'normal') level = 'warning'
    warnings.push(`内存占用较高（${Math.round(rawMetrics.memPercent)}%）`)
  }
  if (typeof rawMetrics.diskFreeGb === 'number' && rawMetrics.diskFreeGb < 8) {
    level = 'high'
    warnings.push(`本机磁盘剩余空间不足（仅剩 ${rawMetrics.diskFreeGb} GB）`)
  }
  return {
    ...rawMetrics,
    level,
    lamp: level === 'high' ? 'red' : level === 'warning' ? 'yellow' : 'green',
    warnings,
  }
}

const workbenchPath = storagePrefix + 'workbench.json'
const deviceNodesPath = storagePrefix + 'ops-device-nodes.json'

const CLIENT_DEVICE_OFFLINE_SECONDS = 120
const MAX_CLIENT_DEVICES = 32
const MAX_AGENT_DISPATCHES = 80

export const DEVICE_TOGGLE_CATALOG = [
  {
    id: 'taskReceiver',
    label: '接收团队派单',
    desc: '超级管理员可直接开关，开启时成员电脑无需点任何确认',
    scopes: ['personal', 'duty'],
    defaultPersonal: true,
    defaultDuty: true,
    serviceId: 'vf-task-receiver',
  },
  {
    id: 'autoAcceptTasks',
    label: '空闲自动接单',
    desc: '收到派单免点接单，空闲时自动唤起本地智能体执行',
    scopes: ['personal', 'duty'],
    defaultPersonal: false,
    defaultDuty: false,
  },
  {
    id: 'keepawake',
    label: '防休眠守护',
    desc: '保持电脑唤醒不休眠，适合跑长任务或全天值班',
    scopes: ['personal', 'duty'],
    defaultPersonal: false,
    defaultDuty: true,
    serviceId: 'keepawake',
  },
  {
    id: 'terminalAutoclose',
    label: '空闲终端清理',
    desc: '自动关闭已执行完成且 10 分钟无操作的命令行窗口',
    scopes: ['personal', 'duty'],
    defaultPersonal: false,
    defaultDuty: true,
    serviceId: 'terminal-autoclose',
  },
  {
    id: 'scraperWorker',
    label: '多平台抓片执行',
    desc: '作为当前唯一主节点执行参考视频自动抓取与远程扫码（开启时其他节点自动退回待命）',
    scopes: ['duty'],
    exclusive: true,
    defaultPersonal: false,
    defaultDuty: false,
    serviceId: 'vf-worker',
  },
  {
    id: 'nasBackup',
    label: '凌晨硬盘索引备份',
    desc: '每日 03:30 将轻量总索引自动同步至已挂载的外接硬盘',
    scopes: ['duty'],
    defaultPersonal: false,
    defaultDuty: false,
    serviceId: 'nas-backup',
  },
  {
    id: 'dutyAutostart',
    label: '值班独立保活',
    desc: '开启客户端开机自启与独立外网救生通道（普通办公电脑关闭此项，退出客户端即零残留）',
    scopes: ['duty'],
    defaultPersonal: false,
    defaultDuty: true,
    serviceId: 'cloudflared-ssh',
  },
]

const TOGGLE_BY_ID = new Map(DEVICE_TOGGLE_CATALOG.map(item => [item.id, item]))
const DUTY_ONLY_TOGGLES = new Set(
  DEVICE_TOGGLE_CATALOG.filter(t => !t.scopes.includes('personal')).map(t => t.id)
)

const PRESET_DUTY_TOGGLES = {
  macmini: {
    taskReceiver: true,
    autoAcceptTasks: false,
    keepawake: true,
    terminalAutoclose: true,
    scraperWorker: true,
    nasBackup: true,
    dutyAutostart: true,
  },
  huangremote: {
    taskReceiver: true,
    autoAcceptTasks: false,
    keepawake: true,
    terminalAutoclose: true,
    scraperWorker: false,
    nasBackup: false,
    dutyAutostart: true,
  },
}

const emptyDeviceStore = () => ({
  revision: 0,
  deviceConfigs: {},
  clientDevices: {},
  agentDispatches: [],
})

let writeChain = Promise.resolve()
function queueDeviceStoreWrite(fn) {
  const run = writeChain.then(fn, fn)
  writeChain = run.catch(() => {})
  return run
}

function cleanId(raw, maxLen = 64, fallback = '') {
  if (typeof raw !== 'string' && typeof raw !== 'number') return fallback
  const s = String(raw).trim().replace(/[^a-zA-Z0-9._:-]/g, '').slice(0, maxLen)
  return s || fallback
}

function hashToken(rawToken) {
  return createHash('sha256').update(String(rawToken || ''), 'utf8').digest('hex')
}

function verifyTokenHash(rawToken, expectedHex) {
  if (!rawToken || typeof rawToken !== 'string' || !expectedHex || typeof expectedHex !== 'string') {
    return false
  }
  const actualBuf = Buffer.from(hashToken(rawToken), 'hex')
  const expectedBuf = Buffer.from(expectedHex, 'hex')
  if (actualBuf.length !== expectedBuf.length || actualBuf.length === 0) return false
  return timingSafeEqual(actualBuf, expectedBuf)
}

export function buildDefaultTogglesForTarget(targetId, scope = 'personal') {
  if (PRESET_DUTY_TOGGLES[targetId]) {
    return { ...PRESET_DUTY_TOGGLES[targetId] }
  }
  const isDuty = scope === 'duty'
  const out = {}
  for (const spec of DEVICE_TOGGLE_CATALOG) {
    out[spec.id] = isDuty ? Boolean(spec.defaultDuty) : Boolean(spec.defaultPersonal)
  }
  return out
}

export function resolveEffectiveToggles(storeData, targetId, scope = 'personal') {
  const defaults = buildDefaultTogglesForTarget(targetId, scope)
  const saved = storeData?.deviceConfigs?.[targetId]?.toggles
  if (!saved || typeof saved !== 'object') return defaults
  const out = { ...defaults }
  for (const spec of DEVICE_TOGGLE_CATALOG) {
    if (!spec.scopes.includes(scope) && scope === 'personal') {
      out[spec.id] = false
      continue
    }
    if (typeof saved[spec.id] === 'boolean') {
      out[spec.id] = saved[spec.id]
    }
  }
  return out
}

function detectLinkedDutyWorkerId(host = '', computerName = '') {
  const combined = `${host} ${computerName}`.toLowerCase()
  if (combined.includes('huangbaidemac-mini') || combined.includes('huangbai的mac mini')) {
    return 'macmini'
  }
  if (
    combined.includes('huangmokebukepo') ||
    combined.includes('huangmourendemakebukepo') ||
    combined.includes('黄某人的马克布克破')
  ) {
    return 'huangremote'
  }
  return ''
}

function normalizeClientServices(rawList) {
  if (!Array.isArray(rawList)) return []
  const allowed = new Set(['running', 'ready', 'stopped', 'warning', 'error'])
  const out = []
  const seen = new Set()
  for (const item of rawList.slice(0, 16)) {
    if (!item || typeof item !== 'object') continue
    const id = cleanId(item.id || item.label, 48, '')
    const label = sanitizeOpsText(item.label || id, 48)
    if (!id || !label || seen.has(id)) continue
    seen.add(id)
    const st = String(item.status || '').trim().toLowerCase()
    out.push({
      id,
      label,
      status: allowed.has(st) ? st : 'ready',
      detail: sanitizeOpsText(item.detail || '', 120),
    })
  }
  return out
}

function normalizeInstalledAgents(rawList) {
  if (!Array.isArray(rawList)) return []
  const allowed = new Set(['codex', 'antigravity', 'claude'])
  const out = []
  for (const item of rawList) {
    const k = String(item || '').trim().toLowerCase()
    if (allowed.has(k) && !out.includes(k)) out.push(k)
  }
  return out
}

export function canActorControlOps(actor) {
  try {
    assertOpsControlAccess(actor)
    return true
  } catch {
    return false
  }
}

export function canManageTeamDevice(actor) {
  return Boolean(actor?.id && (isSuperAdmin(actor) || canActorControlOps(actor)))
}

function projectDispatchForView(d) {
  if (!d || typeof d !== 'object') return null
  const { claimTokenHash: _drop, ...safe } = d
  return safe
}

export function evaluateDeviceNodesSnapshot(storeData, nowMs = Date.now()) {
  const data = storeData && typeof storeData === 'object' ? storeData : emptyDeviceStore()
  const rawDevices = data.clientDevices && typeof data.clientDevices === 'object' ? data.clientDevices : {}
  const dispatches = (Array.isArray(data.agentDispatches) ? data.agentDispatches : [])
    .map(projectDispatchForView)
    .filter(Boolean)

  const deviceConfigs = {
    macmini: {
      targetId: 'macmini',
      scope: 'duty',
      toggles: resolveEffectiveToggles(data, 'macmini', 'duty'),
      updatedAt: data.deviceConfigs?.macmini?.updatedAt || null,
    },
    huangremote: {
      targetId: 'huangremote',
      scope: 'duty',
      toggles: resolveEffectiveToggles(data, 'huangremote', 'duty'),
      updatedAt: data.deviceConfigs?.huangremote?.updatedAt || null,
    },
  }

  const clientDevices = []
  const entries = Object.values(rawDevices)
    .filter(d => d && typeof d === 'object' && d.deviceId)
    .sort((a, b) => (b.lastHeartbeatAt || '').localeCompare(a.lastHeartbeatAt || ''))

  for (const dev of entries) {
    const scope = dev.role === 'duty' ? 'duty' : 'personal'
    const toggles = resolveEffectiveToggles(data, dev.deviceId, scope)
    deviceConfigs[dev.deviceId] = {
      targetId: dev.deviceId,
      scope,
      toggles,
      updatedAt: data.deviceConfigs?.[dev.deviceId]?.updatedAt || null,
    }
    const hbMs = dev.lastHeartbeatAt ? Date.parse(dev.lastHeartbeatAt) : NaN
    const elapsedSec = Number.isFinite(hbMs) ? Math.max(0, Math.floor((nowMs - hbMs) / 1000)) : Infinity
    const online = Number.isFinite(hbMs) && elapsedSec <= CLIENT_DEVICE_OFFLINE_SECONDS
    const systemMetrics = evaluateSystemMetrics(dev.systemMetrics)
    const activeDispatch = dispatches.find(
      item => item.status === 'running' && item.claimedByDeviceId === dev.deviceId
    ) || null
    const pendingCount = dispatches.filter(
      item =>
        item.status === 'pending' &&
        (item.targetDeviceId === dev.deviceId || (!item.targetDeviceId && item.targetOwnerId === dev.ownerId))
    ).length

    const lamp = !online
      ? 'idle'
      : activeDispatch
        ? 'blue'
        : (systemMetrics?.lamp === 'red' || systemMetrics?.lamp === 'yellow')
          ? 'yellow'
          : 'green'

    clientDevices.push({
      deviceId: dev.deviceId,
      name: dev.name || '团队工作电脑',
      host: dev.host || '',
      model: dev.model || '',
      platform: dev.platform || 'darwin',
      role: scope,
      linkedDutyWorkerId: dev.linkedDutyWorkerId || '',
      ownerId: dev.ownerId || '',
      ownerName: dev.ownerName || '',
      ownerUsername: dev.ownerUsername || '',
      installedAgents: Array.isArray(dev.installedAgents) ? dev.installedAgents : [],
      syncedSkillsCount: typeof dev.syncedSkillsCount === 'number' ? dev.syncedSkillsCount : null,
      online,
      status: !online ? 'offline' : (activeDispatch ? 'online_busy' : 'online_idle'),
      lamp,
      lastHeartbeatAt: dev.lastHeartbeatAt || null,
      secondsSinceHeartbeat: Number.isFinite(elapsedSec) ? elapsedSec : null,
      activeDispatchId: activeDispatch?.stepKey ? null : activeDispatch?.id || null,
      activeDispatchTitle: activeDispatch?.stepKey ? '项目任务' : activeDispatch?.title || '',
      pendingDispatchCount: pendingCount,
      systemMetrics,
      services: Array.isArray(dev.services) ? dev.services : [],
      toggles,
    })
  }

  return {
    revision: Number(data.revision) || 0,
    toggleCatalog: DEVICE_TOGGLE_CATALOG,
    deviceConfigs,
    clientDevices,
    // 本机项目任务含工作稿和资料，团队运维只展示设备忙闲。
    agentDispatches: dispatches.filter(d => !d.stepKey),
  }
}

export async function readDeviceNodesSnapshot(nowMs = Date.now()) {
  const { data } = await readJson(deviceNodesPath, emptyDeviceStore)
  return evaluateDeviceNodesSnapshot(data, nowMs)
}

export async function readDutyDesiredToggles(workerId) {
  const clean = cleanId(workerId, 60, 'macmini')
  const { data } = await readJson(deviceNodesPath, emptyDeviceStore)
  return resolveEffectiveToggles(data, clean, 'duty')
}

export async function clientDeviceHeartbeat(input = {}, actor, nowMs = Date.now()) {
  if (!actor || !actor.id) fail('请先登录向量森林账号', 401)
  if (!input || typeof input !== 'object') fail('无效的客户端设备心跳参数')
  const deviceId = cleanId(input.deviceId, 64, '')
  if (!deviceId || deviceId.length < 4) fail('缺少有效的设备标识 deviceId')

  const nowIso = new Date(nowMs).toISOString()
  return queueDeviceStoreWrite(async () => {
    const { data, etag } = await readJson(deviceNodesPath, emptyDeviceStore, true)
    data.clientDevices = data.clientDevices && typeof data.clientDevices === 'object' ? data.clientDevices : {}
    data.deviceConfigs = data.deviceConfigs && typeof data.deviceConfigs === 'object' ? data.deviceConfigs : {}
    data.agentDispatches = Array.isArray(data.agentDispatches) ? data.agentDispatches : []

    const prev = data.clientDevices[deviceId] || {}
    const rawSecret = typeof input.deviceSecret === 'string' ? input.deviceSecret.trim().slice(0, 128) : ''
    if (prev.deviceSecretHash) {
      if (!rawSecret || !verifyTokenHash(rawSecret, prev.deviceSecretHash)) {
        fail('设备身份凭证不匹配，拒绝覆盖已有设备节点', 403)
      }
    } else if (prev.ownerId && prev.ownerId !== actor.id) {
      fail('该设备标识已绑定其他成员账号', 403)
    }
    const deviceSecretHash = prev.deviceSecretHash || (rawSecret.length >= 16 ? hashToken(rawSecret) : '')

    const host = sanitizeOpsText(input.host || prev.host || '', 100)
    const defaultName = `${actor.name || '团队成员'}的电脑`
    const name = sanitizeOpsText(input.name || prev.name || defaultName, 64) || defaultName
    const model = sanitizeOpsText(input.model || prev.model || '', 80)
    const platform = ['darwin', 'win32', 'linux'].includes(input.platform) ? input.platform : (prev.platform || 'darwin')
    const linkedDutyWorkerId = canActorControlOps(actor) ? detectLinkedDutyWorkerId(host, name) : ''
    const role = prev.role === 'duty' ? 'duty' : 'personal'
    const installedAgents = input.installedAgents !== undefined
      ? normalizeInstalledAgents(input.installedAgents)
      : (prev.installedAgents || [])
    const syncedSkillsCount = typeof input.syncedSkillsCount === 'number' && input.syncedSkillsCount >= 0
      ? Math.min(9999, Math.floor(input.syncedSkillsCount))
      : (prev.syncedSkillsCount ?? null)
    const systemMetrics = normalizeSystemMetrics(input.systemMetrics, prev.systemMetrics)
    const incomingSvcs = normalizeClientServices(input.services)
    const services = incomingSvcs.length > 0 ? incomingSvcs : (prev.services || [])

    data.clientDevices[deviceId] = {
      deviceId,
      ...(deviceSecretHash ? { deviceSecretHash } : {}),
      name,
      host,
      model,
      platform,
      role,
      linkedDutyWorkerId,
      ownerId: actor.id,
      ownerName: sanitizeOpsText(actor.name || '', 48),
      ownerUsername: sanitizeOpsText(actor.username || actor.email || '', 80),
      installedAgents,
      syncedSkillsCount,
      lastHeartbeatAt: nowIso,
      ...(systemMetrics ? { systemMetrics } : {}),
      services,
    }

    // 控制设备总数防膨胀
    const allKeys = Object.keys(data.clientDevices)
    if (allKeys.length > MAX_CLIENT_DEVICES) {
      const sorted = allKeys.sort((a, b) =>
        (data.clientDevices[b]?.lastHeartbeatAt || '').localeCompare(data.clientDevices[a]?.lastHeartbeatAt || '')
      )
      for (const k of sorted.slice(MAX_CLIENT_DEVICES)) {
        delete data.clientDevices[k]
      }
    }

    data.revision = (Number(data.revision) || 0) + 1
    await writeJson(deviceNodesPath, data, etag)

    const effectiveScope = linkedDutyWorkerId ? 'duty' : role
    const targetConfigId = linkedDutyWorkerId || deviceId
    const desiredToggles = resolveEffectiveToggles(data, targetConfigId, effectiveScope)

    const pendingDispatches = data.agentDispatches
      .filter(
        d =>
          d &&
          (!d.stepKey || (d.createdById === actor.id && hasModuleAccess(actor, 'studio'))) &&
          (d.status === 'pending' || (d.status === 'running' && d.claimedByDeviceId === deviceId)) &&
          (d.targetDeviceId === deviceId || (!d.targetDeviceId && d.targetOwnerId === actor.id))
      )
      .map(projectDispatchForView)

    const snap = evaluateDeviceNodesSnapshot(data, nowMs)
    const currentDevice = snap.clientDevices.find(d => d.deviceId === deviceId) || null
    return {
      ok: true,
      serverTime: nowIso,
      device: currentDevice,
      linkedDutyWorkerId,
      desiredToggles,
      pendingDispatches,
    }
  })
}

export async function updateDeviceConfig(input = {}, actor, nowMs = Date.now()) {
  if (!actor || !actor.id) fail('请先登录账号', 401)
  if (!input || typeof input !== 'object') fail('缺少设备配置参数')
  const targetId = cleanId(input.targetId, 64, '')
  if (!targetId) fail('缺少目标设备标识')

  const isTeamDeviceAdmin = canManageTeamDevice(actor)
  const isKnownDuty = targetId === 'macmini' || targetId === 'huangremote'
  const nowIso = new Date(nowMs).toISOString()

  return queueDeviceStoreWrite(async () => {
    const { data, etag } = await readJson(deviceNodesPath, emptyDeviceStore, true)
    data.clientDevices = data.clientDevices && typeof data.clientDevices === 'object' ? data.clientDevices : {}
    data.deviceConfigs = data.deviceConfigs && typeof data.deviceConfigs === 'object' ? data.deviceConfigs : {}

    const clientDev = data.clientDevices[targetId] || null
    if (!isKnownDuty && !clientDev) {
      fail('找不到对应的设备记录', 404)
    }

    if (isKnownDuty || clientDev?.role === 'duty' || input.role === 'duty') {
      assertOpsControlAccess(actor)
    } else if (clientDev && clientDev.ownerId !== actor.id && !isTeamDeviceAdmin) {
      fail('仅超级管理员或该电脑成员可修改后台程序开关', 403)
    }

    if (clientDev && (input.role === 'duty' || input.role === 'personal')) {
      if (input.role === 'duty') assertOpsControlAccess(actor)
      clientDev.role = input.role
    }

    const scope = (isKnownDuty || clientDev?.role === 'duty') ? 'duty' : 'personal'
    const currentToggles = resolveEffectiveToggles(data, targetId, scope)
    const rawToggles = input.toggles && typeof input.toggles === 'object' ? input.toggles : {}
    const nextToggles = { ...currentToggles }

    for (const [k, v] of Object.entries(rawToggles)) {
      if (!TOGGLE_BY_ID.has(k) || typeof v !== 'boolean') continue
      if (DUTY_ONLY_TOGGLES.has(k)) {
        assertOpsControlAccess(actor)
        if (scope !== 'duty') fail(`「${TOGGLE_BY_ID.get(k).label}」仅支持对值班设备开启`, 400)
      }
      nextToggles[k] = v
    }

    let exclusiveNotice = ''
    // 全局单主互斥：开启某台值班机的多平台抓片执行时，自动将其他所有节点的 scraperWorker 置为 false
    if (nextToggles.scraperWorker === true && currentToggles.scraperWorker !== true) {
      const allTargets = new Set(['macmini', 'huangremote', ...Object.keys(data.deviceConfigs)])
      const demoted = []
      for (const otherId of allTargets) {
        if (otherId === targetId) continue
        const otherScope = (otherId === 'macmini' || otherId === 'huangremote' || data.clientDevices?.[otherId]?.role === 'duty')
          ? 'duty'
          : 'personal'
        const otherCur = resolveEffectiveToggles(data, otherId, otherScope)
        if (otherCur.scraperWorker) {
          data.deviceConfigs[otherId] = {
            targetId: otherId,
            scope: otherScope,
            toggles: { ...otherCur, scraperWorker: false },
            updatedAt: nowIso,
            updatedBy: actor.id,
          }
          demoted.push(otherId === 'macmini' ? 'Mac mini' : otherId === 'huangremote' ? 'MacBook Pro 备用机' : (data.clientDevices?.[otherId]?.name || otherId))
        }
      }
      if (demoted.length > 0) {
        exclusiveNotice = `已切换抓片主节点，${demoted.join('、')} 已自动设为待命`
      }
    }

    data.deviceConfigs[targetId] = {
      targetId,
      scope,
      toggles: nextToggles,
      updatedAt: nowIso,
      updatedBy: actor.id,
    }
    data.revision = (Number(data.revision) || 0) + 1
    await writeJson(deviceNodesPath, data, etag)

    const snap = evaluateDeviceNodesSnapshot(data, nowMs)
    return {
      ok: true,
      targetId,
      scope,
      toggles: nextToggles,
      notice: exclusiveNotice,
      deviceNodes: snap,
    }
  })
}

export async function readProductionDispatches(projectId, actor) {
  assertModuleAccess(actor, 'studio')
  const { data } = await readJson(deviceNodesPath, emptyDeviceStore)
  return (data.agentDispatches || [])
    .filter(d => d?.stepKey && d.projectId === projectId && d.createdById === actor.id)
    .map(({ id, projectId, stepKey, title, status, createdAt, updatedAt, finishedAt, resultSummary }) => ({
      id, projectId, stepKey, title, status, createdAt, updatedAt, finishedAt,
      ...(status === 'failed' && resultSummary ? { failureReason: productionText(resultSummary, 240) } : {}),
    }))
}

async function bindProductionDispatch(input, actor, rawPrompt) {
  // 旧派单允许单独携带项目标签，不读写该项目。
  if (input.stepKey === undefined) {
    const projectId = cleanId(input.projectId, 64, '')
    return projectId ? { projectId, projectName: sanitizeOpsText(input.projectName, 100) } : {}
  }
  assertModuleAccess(actor, 'studio')
  const step = productionStep(input.stepKey)
  if (!input.projectId || !input.targetDeviceId) fail('请选择项目和自己的工作电脑')
  const { data } = await readJson(workbenchPath, () => ({ projects: [] }))
  const project = findStudioProject(data, input.projectId)
  const skill = productionSkills[step.key]
  const projectName = sanitizeOpsText(project.name, 100)
  const prompt = [
    `项目：${projectName}（${project.id}）`,
    `节点：${step.label}（${step.key}）`,
    ...(skill ? [`请使用技能：${skill}`] : []),
    `交付内容：${deliverables[step.key]}`,
    `任务要求：\n${rawPrompt}`,
    '只交付本节点的成果供人工确认。不要覆盖原稿、代为确认、审核、发布或转派任务。',
    '完成后使用本目录的 submit_result.mjs，通过 --summary 写清具体成果，有可分享的网页链接时用 --file 附上。不要附带本机路径或凭证。未完成时用 --status failed 说明原因。',
  ].join('\n')
  return { projectId: project.id, projectName, stepKey: step.key, prompt }
}

export async function createAgentDispatch(input = {}, actor, nowMs = Date.now()) {
  if (!actor || !actor.id) fail('请先登录账号', 401)
  if (!input || typeof input !== 'object') fail('缺少任务派单内容')

  const title = sanitizeOpsText(input.title || '', 120)
  const rawPrompt = typeof input.prompt === 'string' ? input.prompt.trim().slice(0, 8000) : ''
  if (!title) fail('请填写任务标题')
  if (!rawPrompt) fail('请填写需要本地智能体执行的具体任务要求')

  const targetDeviceId = cleanId(input.targetDeviceId, 64, '')
  const rawOwnerId = cleanId(input.targetOwnerId, 64, '')
  if (!targetDeviceId && !rawOwnerId) fail('请选择要派发的目标电脑或团队成员')

  const preferredAgent = ['auto', 'codex', 'antigravity', 'claude'].includes(input.preferredAgent)
    ? input.preferredAgent
    : 'auto'
  const binding = await bindProductionDispatch(input, actor, rawPrompt)
  if (binding.stepKey && (!targetDeviceId || targetDeviceId !== input.targetDeviceId)) fail('请选择自己的工作电脑')
  const nowIso = new Date(nowMs).toISOString()

  return queueDeviceStoreWrite(async () => {
    const { data, etag } = await readJson(deviceNodesPath, emptyDeviceStore, true)
    data.clientDevices = data.clientDevices && typeof data.clientDevices === 'object' ? data.clientDevices : {}
    data.agentDispatches = Array.isArray(data.agentDispatches) ? data.agentDispatches : []

    let targetDeviceName = sanitizeOpsText(input.targetDeviceName || '', 64)
    let targetOwnerId = rawOwnerId
    let targetOwnerName = sanitizeOpsText(input.targetOwnerName || '', 48)

    if (targetDeviceId) {
      const dev = data.clientDevices[targetDeviceId]
      if (!dev) fail('找不到所选的目标工作电脑，请确认对方已打开过向量森林客户端', 404)
      if (binding.stepKey && dev.ownerId !== actor.id) fail('项目任务只能派给自己的工作电脑', 403)
      const devScope = dev.role === 'duty' ? 'duty' : 'personal'
      const devToggles = resolveEffectiveToggles(data, dev.linkedDutyWorkerId || targetDeviceId, devScope)
      if (!devToggles.taskReceiver) {
        fail(`「${dev.name || targetDeviceId}」当前已关闭「接收团队派单」开关`, 400)
      }
      targetDeviceName = dev.name || targetDeviceId
      targetOwnerId = dev.ownerId || targetOwnerId
      targetOwnerName = dev.ownerName || targetOwnerName
    }

    // 若派给他人电脑，超级管理员或运维管理员可直接派发（派给自己名下的电脑始终允许）
    if (targetOwnerId && targetOwnerId !== actor.id && !canManageTeamDevice(actor)) {
      fail('仅超级管理员可向其他成员的工作电脑派发任务', 403)
    }

    const dispatch = {
      id: 'adp-' + randomUUID().slice(0, 8),
      title,
      prompt: rawPrompt,
      preferredAgent,
      ...binding,
      targetDeviceId: targetDeviceId || '',
      targetDeviceName: targetDeviceName || '',
      targetOwnerId: targetOwnerId || '',
      targetOwnerName: targetOwnerName || '',
      createdById: actor.id,
      createdByName: sanitizeOpsText(actor.name || '团队成员', 48),
      status: 'pending',
      createdAt: nowIso,
      updatedAt: nowIso,
      claimedAt: null,
      claimedByDeviceId: '',
      claimedByDeviceName: '',
      finishedAt: null,
      progress: '',
      resultSummary: '',
      outputFiles: [],
    }

    data.agentDispatches.unshift(dispatch)
    if (data.agentDispatches.length > MAX_AGENT_DISPATCHES) {
      const active = data.agentDispatches.filter(d => d && (d.status === 'pending' || d.status === 'running'))
      const settled = data.agentDispatches.filter(d => d && d.status !== 'pending' && d.status !== 'running')
      data.agentDispatches = [...active, ...settled].slice(0, MAX_AGENT_DISPATCHES)
    }

    data.revision = (Number(data.revision) || 0) + 1
    await writeJson(deviceNodesPath, data, etag)

    return {
      ok: true,
      dispatch: projectDispatchForView(dispatch),
      deviceNodes: evaluateDeviceNodesSnapshot(data, nowMs),
    }
  })
}

export async function claimAgentDispatch(input = {}, actor, nowMs = Date.now()) {
  if (!actor || !actor.id) fail('请先登录账号', 401)
  const dispatchId = cleanId(input?.dispatchId, 64, '')
  const deviceId = cleanId(input?.deviceId, 64, '')
  if (!dispatchId) fail('缺少任务编号 dispatchId')

  const nowIso = new Date(nowMs).toISOString()
  return queueDeviceStoreWrite(async () => {
    const { data, etag } = await readJson(deviceNodesPath, emptyDeviceStore, true)
    data.agentDispatches = Array.isArray(data.agentDispatches) ? data.agentDispatches : []
    const found = data.agentDispatches.find(d => d && d.id === dispatchId)
    if (!found) fail('找不到该派单记录', 404)
    if (found.status !== 'pending') {
      fail(`该任务当前状态为 ${found.status}，无法重复接单`, 409)
    }

    if (found.stepKey) {
      assertModuleAccess(actor, 'studio')
      if (found.createdById !== actor.id) fail('只能接收自己的项目任务', 403)
    }
    const dev = deviceId ? data.clientDevices?.[deviceId] : null
    if (found.targetDeviceId && (!deviceId || found.targetDeviceId !== deviceId)) {
      fail('该任务已指定其他电脑执行', 403)
    }
    if (dev && dev.ownerId && dev.ownerId !== actor.id && !(dev.role === 'duty' && canActorControlOps(actor))) {
      fail('不能冒用其他成员的电脑标识接单', 403)
    }
    const isTargetOwner =
      (found.targetOwnerId && found.targetOwnerId === actor.id) ||
      (dev && dev.ownerId === actor.id) ||
      (dev?.role === 'duty' && canActorControlOps(actor))
    if (!isTargetOwner) {
      fail('仅被指派的电脑成员本人可接单执行', 403)
    }

    const claimToken = 'vfd_' + randomBytes(24).toString('hex')
    found.status = 'running'
    found.claimedAt = nowIso
    found.updatedAt = nowIso
    found.claimedByDeviceId = deviceId || found.targetDeviceId || ''
    found.claimedByDeviceName = sanitizeOpsText(dev?.name || input?.deviceName || found.targetDeviceName || '本机客户端', 64)
    found.claimTokenHash = hashToken(claimToken)
    found.progress = '已在本地创建任务空间并唤起智能体'

    data.revision = (Number(data.revision) || 0) + 1
    await writeJson(deviceNodesPath, data, etag)

    return {
      ok: true,
      claimToken,
      dispatch: projectDispatchForView(found),
      deviceNodes: evaluateDeviceNodesSnapshot(data, nowMs),
    }
  })
}

export async function cancelOrRejectAgentDispatch(input = {}, actor, nowMs = Date.now()) {
  if (!actor || !actor.id) fail('请先登录账号', 401)
  const dispatchId = cleanId(input?.dispatchId, 64, '')
  const op = input?.operation === 'reject' ? 'reject' : 'cancel'
  if (!dispatchId) fail('缺少任务编号 dispatchId')

  const isAdmin = canManageTeamDevice(actor)
  const nowIso = new Date(nowMs).toISOString()

  return queueDeviceStoreWrite(async () => {
    const { data, etag } = await readJson(deviceNodesPath, emptyDeviceStore, true)
    data.agentDispatches = Array.isArray(data.agentDispatches) ? data.agentDispatches : []
    const found = data.agentDispatches.find(d => d && d.id === dispatchId)
    if (!found) fail('找不到该派单记录', 404)
    if (found.status !== 'pending' && found.status !== 'running') {
      fail('该任务已结束，无需取消', 409)
    }

    if (found.stepKey) {
      assertModuleAccess(actor, 'studio')
      if (found.createdById !== actor.id) fail('只能取消自己的项目任务', 403)
    }
    const devOwnerId = found.targetDeviceId ? data.clientDevices?.[found.targetDeviceId]?.ownerId : ''
    const isTarget = found.targetOwnerId === actor.id || devOwnerId === actor.id
    const isCreator = found.createdById === actor.id
    if (op === 'reject' && !isTarget && !isAdmin) {
      fail('仅目标设备成员可退回该派单', 403)
    }
    if (op === 'cancel' && !isCreator && !isTarget && !isAdmin) {
      fail('无权取消该派单', 403)
    }

    found.status = op === 'reject' ? 'rejected' : 'canceled'
    found.finishedAt = nowIso
    found.updatedAt = nowIso
    delete found.claimTokenHash
    const reason = sanitizeOpsText(input?.reason || '', 200)
    found.resultSummary = reason || (op === 'reject' ? '设备成员已退回该任务' : '派单已取消')

    data.revision = (Number(data.revision) || 0) + 1
    await writeJson(deviceNodesPath, data, etag)

    return {
      ok: true,
      dispatch: projectDispatchForView(found),
      deviceNodes: evaluateDeviceNodesSnapshot(data, nowMs),
    }
  })
}

export async function reportAgentDispatchResult(input = {}, { actor = null, dispatchToken = '' } = {}, nowMs = Date.now()) {
  const dispatchId = cleanId(input?.dispatchId, 64, '')
  if (!dispatchId) fail('缺少任务编号 dispatchId')
  const rawStatus = String(input?.status || 'succeeded').trim().toLowerCase()
  if (!['running', 'succeeded', 'failed'].includes(rawStatus)) {
    fail('无效的任务回传状态')
  }

  const tokenCandidate = String(dispatchToken || input?.claimToken || '').trim()
  const nowIso = new Date(nowMs).toISOString()

  return queueDeviceStoreWrite(async () => {
    const { data, etag } = await readJson(deviceNodesPath, emptyDeviceStore, true)
    data.agentDispatches = Array.isArray(data.agentDispatches) ? data.agentDispatches : []
    const found = data.agentDispatches.find(d => d && d.id === dispatchId)
    if (!found) fail('找不到该派单记录', 404)

    if (tokenCandidate) {
      if (!found.claimTokenHash || !verifyTokenHash(tokenCandidate, found.claimTokenHash)) {
        fail('任务回传凭证无效或已过期', 401)
      }
    } else {
      if (!actor || !actor.id) fail('任务回传凭证无效或已过期', 401)
      const devOwnerId = (found.claimedByDeviceId && data.clientDevices?.[found.claimedByDeviceId]?.ownerId) ||
        (found.targetDeviceId && data.clientDevices?.[found.targetDeviceId]?.ownerId) || ''
      const isOwner = found.targetOwnerId === actor.id || devOwnerId === actor.id
      if (!isOwner && !canManageTeamDevice(actor)) {
        fail('无权提交该派单的执行结果', 403)
      }
    }

    if (found.status !== 'running' && found.status !== 'pending') {
      fail('该派单已完结，不能重复提交结果', 409)
    }

    if (found.stepKey) {
      const owner = tokenCandidate ? await getActiveAccountById(found.createdById) : actor
      assertModuleAccess(owner, 'studio')
      if (owner.id !== found.createdById) fail('只能回传自己的项目任务', 403)
    }
    found.updatedAt = nowIso
    if (input.progress !== undefined) {
      found.progress = sanitizeOpsText(input.progress, 220)
    }
    if (input.summary !== undefined || input.resultSummary !== undefined) {
      const summary = input.summary ?? input.resultSummary ?? ''
      found.resultSummary = found.stepKey ? productionText(summary, 8000) : sanitizeOpsText(summary, 800)
    }
    if (Array.isArray(input.outputFiles)) {
      found.outputFiles = input.outputFiles
        .map(f => found.stepKey ? productionLink(f) : sanitizeOpsText(String(f || ''), 160))
        .filter(Boolean)
        .slice(0, 16)
    }

    if (rawStatus === 'succeeded' || rawStatus === 'failed') {
      found.status = rawStatus
      found.finishedAt = nowIso
      delete found.claimTokenHash
      if (!found.resultSummary) {
        found.resultSummary = rawStatus === 'succeeded' ? '本地智能体执行完成' : '本地智能体执行失败'
      }
    } else {
      found.status = 'running'
    }

    data.revision = (Number(data.revision) || 0) + 1
    if (found.stepKey && found.status === 'succeeded') {
      // 回传和派单在同一笔数据库事务里保存，写入冲突时保留接单凭证供重试。
      const workspace = await readJson(workbenchPath, () => ({ projects: [] }), true)
      const project = findStudioProject(workspace.data, found.projectId)
      const previousCount = project.workflow?.returns?.length || 0
      appendProductionReturn(project, dispatchReturn(found))
      const updates = []
      if (project.workflow.returns.length !== previousCount) {
        workspace.data.revision++
        updates.push({ path: workbenchPath, data: workspace.data, etag: workspace.etag })
      }
      updates.push({ path: deviceNodesPath, data, etag })
      await writeJsonBatch(updates)
    } else {
      await writeJson(deviceNodesPath, data, etag)
    }

    return {
      ok: true,
      dispatch: projectDispatchForView(found),
      deviceNodes: evaluateDeviceNodesSnapshot(data, nowMs),
    }
  })
}
