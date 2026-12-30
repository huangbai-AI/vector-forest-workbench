import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import { cloud, fail, readJson, storagePrefix, writeJson } from './storage.mjs'
import {
  ALL_MODULE_IDS,
  DEFAULT_MEMBER_MODULE_IDS,
  DEFAULT_MEMBER_ROLE_ID,
  MODULE_BY_ID,
  SUPER_ADMIN_ROLE_ID,
  WORKBENCH_MODULES,
  WORKBENCH_SECTIONS,
  defaultMemberRole,
  defaultReviewerRole,
  defaultSuperAdminRole,
  normalizeVisibleModules,
} from './src/modules.js'

const derive = promisify(scrypt)
const path = storagePrefix + 'accounts.json'
const empty = () => ({ users: [], sessions: [], roles: [defaultSuperAdminRole(), defaultMemberRole()] })
const cookieName = 'workbench_account'
const lifetime = 30 * 24 * 60 * 60
const renewThresholdMs = 15 * 24 * 60 * 60 * 1000
const maxSessionsPerAccount = 24
const ADMIN_EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])+)+$/i

function configuredSuperAdminEmails() {
  if (!Object.hasOwn(process.env, 'VF_OPS_ADMIN_EMAILS') || process.env.VF_OPS_ADMIN_EMAILS === undefined) {
    return null
  }
  const tokens = String(process.env.VF_OPS_ADMIN_EMAILS || '')
    .split(/[,;\s]+/)
    .map(s => s.trim().toLowerCase())
    .filter(s => s && ADMIN_EMAIL_RE.test(s))
  return new Set(tokens)
}

function normalizeStoredRoles(rawRoles, users = []) {
  const map = new Map()
  const list = Array.isArray(rawRoles) ? rawRoles : []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const rawId = typeof item.id === 'string' ? item.id.trim() : ''
    const id = rawId === 'super_admin' ? SUPER_ADMIN_ROLE_ID : rawId
    if (!id || map.has(id)) continue
    const isAdminRole = id === SUPER_ADMIN_ROLE_ID
    const fallbackName = isAdminRole ? '超级管理员' : (id === DEFAULT_MEMBER_ROLE_ID ? '团队成员' : id)
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 24) : fallbackName
    const description = typeof item.description === 'string' ? item.description.trim().slice(0, 120) : ''
    const visibleModules = normalizeVisibleModules(item.visibleModules, isAdminRole)
    // 旧身份首次沿用选题的可见范围。管理员保存过新版配置后，两项可单独控制。
    if (!item.modulesVersion && visibleModules.includes('topics') && !visibleModules.includes('hotboard')) {
      visibleModules.splice(visibleModules.indexOf('topics') + 1, 0, 'hotboard')
    }
    map.set(id, {
      id,
      modulesVersion: 2,
      name,
      description,
      builtin: isAdminRole || id === DEFAULT_MEMBER_ROLE_ID,
      isSuperAdmin: isAdminRole,
      visibleModules: visibleModules.length > 0 ? visibleModules : [ALL_MODULE_IDS[0]],
    })
  }
  if (!map.has(SUPER_ADMIN_ROLE_ID)) {
    map.set(SUPER_ADMIN_ROLE_ID, defaultSuperAdminRole())
  }
  if (!map.has(DEFAULT_MEMBER_ROLE_ID)) {
    map.set(DEFAULT_MEMBER_ROLE_ID, defaultMemberRole())
  }
  const hasReviewerUser = (users || []).some(u => u && u.role === 'reviewer')
  if (hasReviewerUser && !map.has('reviewer')) {
    map.set('reviewer', defaultReviewerRole())
  }
  const adminRole = map.get(SUPER_ADMIN_ROLE_ID)
  const memberRole = map.get(DEFAULT_MEMBER_ROLE_ID)
  const others = [...map.values()].filter(r => r.id !== SUPER_ADMIN_ROLE_ID && r.id !== DEFAULT_MEMBER_ROLE_ID)
  return [adminRole, memberRole, ...others]
}

function isEnvSuperAdminUser(user) {
  if (!user) return false
  const envEmails = configuredSuperAdminEmails()
  if (!envEmails || envEmails.size === 0) return false
  const email = String(user.username || '').trim().toLowerCase()
  return Boolean(email && envEmails.has(email))
}

function isSuperAdminUserRecord(user) {
  if (!user) return false
  if (user.role === SUPER_ADMIN_ROLE_ID || user.role === 'super_admin') return true
  if (isEnvSuperAdminUser(user)) return true
  return false
}

function resolveUserRoleInfo(user, storedRoles, allUsers = []) {
  const roles = normalizeStoredRoles(storedRoles, allUsers)
  const superAdmin = isSuperAdminUserRecord(user)
  if (superAdmin) {
    const adminRole = roles.find(r => r.id === SUPER_ADMIN_ROLE_ID) || defaultSuperAdminRole()
    return {
      roleId: SUPER_ADMIN_ROLE_ID,
      roleName: adminRole.name,
      isSuperAdmin: true,
      envLockedSuperAdmin: isEnvSuperAdminUser(user),
      visibleModules: [...adminRole.visibleModules],
    }
  }
  const wantedId = typeof user?.role === 'string' && user.role.trim() ? user.role.trim() : DEFAULT_MEMBER_ROLE_ID
  const matched = roles.find(r => r.id === wantedId) || roles.find(r => r.id === DEFAULT_MEMBER_ROLE_ID) || defaultMemberRole()
  return {
    roleId: matched.id,
    roleName: matched.name,
    isSuperAdmin: false,
    envLockedSuperAdmin: false,
    visibleModules: [...matched.visibleModules],
  }
}

function parseTeamAccounts() {
  return JSON.parse(process.env.WORKBENCH_TEAM_ACCOUNTS || '[]').map(([email, name, password, role]) => {
    if (!email?.trim() || !name?.trim() || typeof password !== 'string' || password.length < 8 || password.length > 128) {
      throw new Error('请检查 WORKBENCH_TEAM_ACCOUNTS 中的邮箱、姓名和初始密码')
    }
    return [email.trim().toLowerCase(), name.trim(), password, role || '']
  })
}

export const isTeamAccount = user => Boolean(user?.username && parseTeamAccounts().some(([email]) => email === user.username))

export function isInviteOnly() {
  return process.env.WORKBENCH_INVITE_ONLY === '1' || Boolean(process.env.WORKBENCH_INVITE_CODE?.trim())
}

export function getAccountPolicy() {
  const inviteOnly = isInviteOnly()
  return {
    inviteOnly,
    allowRegister: true,
    inviteRequired: inviteOnly,
  }
}

let writes = Promise.resolve()
const revokeListeners = new Set()
export function onSessionRevoked(listener) {
  revokeListeners.add(listener)
  return () => revokeListeners.delete(listener)
}
function notifyRevoked(info) {
  for (const listener of revokeListeners) {
    try { listener(info) } catch {}
  }
}

const digest = value => createHash('sha256').update(value).digest('hex')
const identity = (user, data = null) => {
  const roleInfo = resolveUserRoleInfo(user, data?.roles, data?.users)
  return {
    id: user.id,
    username: user.username,
    name: user.name,
    ...(user.role && user.role !== DEFAULT_MEMBER_ROLE_ID ? { role: user.role } : {}),
    roleId: roleInfo.roleId,
    roleName: roleInfo.roleName,
    isSuperAdmin: roleInfo.isSuperAdmin,
    visibleModules: roleInfo.visibleModules,
  }
}

export function isSuperAdmin(actor) {
  if (!actor?.id) return false
  if (typeof actor.isSuperAdmin === 'boolean') return actor.isSuperAdmin
  return actor.role === SUPER_ADMIN_ROLE_ID || actor.role === 'super_admin' || actor.roleId === SUPER_ADMIN_ROLE_ID
}

export function hasModuleAccess(actor, moduleId) {
  if (!actor?.id || !moduleId || !MODULE_BY_ID.has(moduleId)) return false
  if (Array.isArray(actor.visibleModules)) {
    return actor.visibleModules.includes(moduleId)
  }
  return isSuperAdmin(actor) ? true : DEFAULT_MEMBER_MODULE_IDS.includes(moduleId)
}

export function assertSuperAdmin(actor, message = '仅超级管理员可执行该操作') {
  if (!actor?.id) fail('请先登录账号', 401)
  if (!isSuperAdmin(actor)) fail(message, 403)
}

export function assertModuleAccess(actor, moduleId) {
  if (!actor?.id) fail('请先登录账号', 401)
  if (!hasModuleAccess(actor, moduleId)) {
    const mod = MODULE_BY_ID.get(moduleId)
    fail(`当前身份暂无「${mod?.label || moduleId}」模块访问权限`, 403)
  }
}

export function assertAnyModuleAccess(actor, moduleIds = []) {
  if (!actor?.id) fail('请先登录账号', 401)
  if (moduleIds.some(id => hasModuleAccess(actor, id))) return
  const names = moduleIds.map(id => MODULE_BY_ID.get(id)?.label || id).join('或')
  fail(`当前身份暂无「${names}」模块访问权限`, 403)
}

export const tokenFromRequest = request => (request?.headers?.cookie || '')
  .split(';')
  .map(value => value.trim())
  .find(value => value.startsWith(cookieName + '='))
  ?.slice(cookieName.length + 1) || ''

export function tokenHashFromRequest(request) {
  const token = tokenFromRequest(request)
  return token && /^[a-f0-9]{64}$/.test(token) ? digest(token) : ''
}

function change(operation) {
  const update = async () => {
    const { data, etag } = await readJson(path, empty, true)
    data.sessions = (data.sessions || []).filter(session => session.expiresAt > Date.now())
    const result = await operation(data)
    await writeJson(path, data, etag)
    return result
  }
  if (cloud) return update()
  const result = writes.then(update)
  writes = result.catch(() => {})
  return result
}

function assertAccountActive(user, required = true, data = null) {
  if (!user) {
    if (required) throw Object.assign(new Error('请先登录账号'), { status: 401, code: 'ACCOUNT_REQUIRED' })
    return null
  }
  if (user.disabled) {
    if (required) throw Object.assign(new Error('你的团队访问权限已被撤销，请联系管理员'), { status: 403, code: 'ACCOUNT_REVOKED' })
    return null
  }
  if (process.env.WORKBENCH_STRICT_TEAM_ONLY === '1' && parseTeamAccounts().length > 0 && !isTeamAccount(user) && !user.invitedBy) {
    if (required) throw Object.assign(new Error('该账号不在当前授权团队名单中'), { status: 403, code: 'ACCOUNT_NOT_IN_TEAM' })
    return null
  }
  return identity(user, data)
}

export async function currentAccount(request, required = true) {
  const tokenHash = tokenHashFromRequest(request)
  if (tokenHash) {
    const { data } = await readJson(path, empty)
    const now = Date.now()
    const session = (data.sessions || []).find(item => item.tokenHash === tokenHash && item.expiresAt > now)
    const user = session && (data.users || []).find(item => item.id === session.accountId)
    if (user) {
      const active = assertAccountActive(user, required, data)
      if (!active) return null
      if (session.expiresAt - now < renewThresholdMs) {
        void change(latest => {
          const target = latest.sessions.find(item => item.tokenHash === tokenHash)
          if (target) target.expiresAt = Date.now() + lifetime * 1000
        }).catch(() => {})
      }
      return active
    }
  }
  if (required) throw Object.assign(new Error('请先登录账号'), { status: 401, code: 'ACCOUNT_REQUIRED' })
  return null
}

export async function getActiveAccountById(accountId, required = true) {
  if (!accountId) {
    if (required) throw Object.assign(new Error('请先登录账号'), { status: 401, code: 'ACCOUNT_REQUIRED' })
    return null
  }
  const { data } = await readJson(path, empty)
  const user = (data.users || []).find(item => item.id === accountId)
  return assertAccountActive(user, required, data)
}

export async function verifyActiveSession(accountId, sessionTokenHash) {
  if (!accountId) fail('任务凭证缺少关联账号', 401)
  const { data } = await readJson(path, empty)
  const now = Date.now()
  const user = (data.users || []).find(item => item.id === accountId)
  const active = assertAccountActive(user, true, data)
  if (sessionTokenHash) {
    const session = (data.sessions || []).find(item => item.accountId === accountId && item.tokenHash === sessionTokenHash && item.expiresAt > now)
    if (!session) throw Object.assign(new Error('原登录会话已退出或过期，请重新在工作台发起任务'), { status: 401, code: 'SESSION_EXPIRED' })
  }
  return active
}

export async function readDisabledAccountIds() {
  try {
    const { data } = await readJson(path, empty)
    return new Set((data.users || []).filter(item => item.disabled).map(item => item.id))
  } catch {
    return new Set()
  }
}

function isSecureRequest(request) {
  if (cloud) return true
  if (request?.headers?.['x-forwarded-proto']?.split(',')[0]?.trim() === 'https') return true
  if (process.env.WORKBENCH_ORIGIN?.trim().startsWith('https://')) return true
  return false
}

function setCookie(response, token, seconds = lifetime, request = null) {
  const secure = isSecureRequest(request) ? '; Secure' : ''
  response.setHeader('Set-Cookie', cookieName + '=' + token + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=' + seconds + secure)
}

function matchEnvInvite(code) {
  const expected = process.env.WORKBENCH_INVITE_CODE?.trim()
  if (!expected || typeof code !== 'string' || !code.trim()) return false
  const left = Buffer.from(code.trim())
  const right = Buffer.from(expected)
  return left.length === right.length && timingSafeEqual(left, right)
}

export async function signInAccount(input, response, register = false, request = null) {
  const email = input.email ?? input.username
  const username = typeof email === 'string' ? email.trim().toLowerCase() : ''
  const password = input.password
  if (username.length > 254 || !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])+)+$/.test(username)) fail('请填写有效的邮箱地址')
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) fail('密码需为 8—128 位')
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (register && (!name || name.length > 40)) fail('请填写 40 字以内的姓名')
  const inviteCode = typeof input.inviteCode === 'string' ? input.inviteCode.trim() : ''
  const token = randomBytes(32).toString('hex')
  const teamAccounts = parseTeamAccounts()
  const user = await change(async data => {
    for (const [seedEmail, seedName, seedPassword, seedRole] of teamAccounts) {
      if (!data.users.some(item => item.username === seedEmail)) {
        data.users.push(await createAccount(seedEmail, seedName, seedPassword, seedRole ? { role: seedRole } : {}))
      }
    }
    let account = data.users.find(item => item.username === username)
    if (register) {
      if (account) fail('这个账号已注册，请直接登录', 409)
      let invitedBy = ''
      if (isInviteOnly()) {
        if (!inviteCode) fail('当前工作台仅限受邀成员加入，请填写团队邀请码', 403)
        if (matchEnvInvite(inviteCode)) {
          invitedBy = 'env-invite'
        } else {
          const invite = (data.invites || []).find(item => !item.usedAt && !item.revokedAt && item.code === inviteCode && (!item.expiresAt || Date.parse(item.expiresAt) > Date.now()) && (!item.email || item.email === username))
          if (!invite) fail('邀请码无效或已过期，请联系团队管理员', 403)
          invite.usedAt = new Date().toISOString()
          invite.usedBy = username
          invitedBy = invite.createdBy || 'team-invite'
        }
      }
      const isFirstAccount = data.users.length === 0
      const hasAnyAdmin = data.users.some(item => item && (item.role === SUPER_ADMIN_ROLE_ID || item.role === 'super_admin'))
      const bootstrapRole = isFirstAccount && !hasAnyAdmin ? { role: SUPER_ADMIN_ROLE_ID } : {}
      account = await createAccount(username, name, password, { ...(invitedBy ? { invitedBy } : {}), ...bootstrapRole })
      data.users.push(account)
    } else {
      const hash = await derive(password, account?.salt || 'workbench-sign-in', 64)
      if (!account || !timingSafeEqual(hash, Buffer.from(account.passwordHash, 'hex'))) fail('邮箱或密码不正确', 401)
      assertAccountActive(account, true, data)
    }
    const otherSessions = data.sessions.filter(item => item.accountId !== account.id)
    const ownSessions = data.sessions.filter(item => item.accountId === account.id).slice(-(maxSessionsPerAccount - 1))
    data.sessions = [
      ...otherSessions,
      ...ownSessions,
      { tokenHash: digest(token), accountId: account.id, expiresAt: Date.now() + lifetime * 1000 },
    ]
    return identity(account, data)
  })
  setCookie(response, token, lifetime, request)
  return user
}

export function canManageTeam(actor, users = []) {
  if (!actor) return false
  const me = (users || []).find(item => item.id === actor.id)
  if (me?.disabled) return false
  return true
}

export async function createInviteCode(actor, input = {}) {
  const targetEmail = typeof input.email === 'string' && input.email.trim() ? input.email.trim().toLowerCase() : ''
  const ttlHours = Math.min(24 * 14, Math.max(1, Number(input.ttlHours) || 72))
  return change(async data => {
    const me = data.users.find(item => item.id === actor?.id)
    if (!canManageTeam({ ...actor, role: me?.role || actor?.role }, data.users)) fail('仅团队管理员可创建邀请码', 403)
    const code = 'vf-inv-' + randomBytes(9).toString('base64url')
    const invite = {
      id: randomUUID(),
      code,
      ...(targetEmail ? { email: targetEmail } : {}),
      createdBy: actor.id,
      createdByName: actor.name,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + ttlHours * 3600 * 1000).toISOString(),
    }
    data.invites ??= []
    data.invites.push(invite)
    return { invite }
  })
}

export async function revokeInviteCode(actor, input = {}) {
  const inviteId = typeof input.inviteId === 'string' ? input.inviteId.trim() : ''
  const code = typeof input.code === 'string' ? input.code.trim() : ''
  if (!inviteId && !code) fail('请指定要作废的邀请码')
  return change(async data => {
    const me = data.users.find(item => item.id === actor?.id)
    if (!canManageTeam({ ...actor, role: me?.role || actor?.role }, data.users)) fail('仅团队管理员可作废邀请码', 403)
    const target = (data.invites || []).find(item => !item.usedAt && !item.revokedAt && ((inviteId && item.id === inviteId) || (code && item.code === code)))
    if (!target) fail('找不到该有效邀请码', 404)
    target.revokedAt = new Date().toISOString()
    target.revokedBy = actor.id
    return { ok: true, inviteId: target.id }
  })
}

export async function setMemberAccess(actor, input = {}) {
  const targetId = typeof input.accountId === 'string' ? input.accountId.trim() : ''
  const targetEmail = typeof input.email === 'string' ? input.email.trim().toLowerCase() : ''
  if (!targetId && !targetEmail) fail('请指定要变更权限的团队成员')
  const result = await change(async data => {
    const me = data.users.find(item => item.id === actor?.id)
    if (!canManageTeam({ ...actor, role: me?.role || actor?.role }, data.users)) fail('仅团队管理员可变更成员权限', 403)
    const target = data.users.find(item => (targetId && item.id === targetId) || (targetEmail && item.username === targetEmail))
    if (!target) fail('找不到该成员账号', 404)
    if (target.id === actor.id && input.disabled === true) fail('不能撤销当前登录管理员自己的权限', 400)
    const actorIsAdmin = isSuperAdminUserRecord(me)
    const targetIsAdmin = isSuperAdminUserRecord(target)
    if (!actorIsAdmin && (input.role === SUPER_ADMIN_ROLE_ID || input.role === 'super_admin' || targetIsAdmin)) {
      fail('仅超级管理员可授予或变更超级管理员角色与权限', 403)
    }
    if (input.role) {
      const storedRoles = normalizeStoredRoles(data.roles, data.users)
      const validRoleIds = new Set([SUPER_ADMIN_ROLE_ID, ...storedRoles.map(r => r.id)])
      if (!validRoleIds.has(input.role)) fail('指定的身份不存在', 400)
      if (!actorIsAdmin) fail('仅超级管理员可调整成员身份', 403)
      if (targetIsAdmin && input.role !== SUPER_ADMIN_ROLE_ID) {
        if (isEnvSuperAdminUser(target)) fail('该账号由系统环境变量锁定为超级管理员，不可降级', 400)
        const otherAdmins = data.users.filter(item => item.id !== target.id && !item.disabled && isSuperAdminUserRecord(item))
        if (!otherAdmins.length) fail('团队至少需要保留一位超级管理员', 400)
      }
      target.role = input.role
    }
    if (typeof input.disabled === 'boolean') {
      if (input.disabled && targetIsAdmin) {
        const otherAdmins = data.users.filter(item => item.id !== target.id && !item.disabled && isSuperAdminUserRecord(item))
        if (!otherAdmins.length) fail('不能停用团队最后一位超级管理员', 400)
      }
      target.disabled = input.disabled
      if (input.disabled) {
        target.revokedAt = new Date().toISOString()
        target.revokedBy = actor.id
        data.sessions = data.sessions.filter(session => session.accountId !== target.id)
      } else {
        delete target.revokedAt
        delete target.revokedBy
      }
    }
    const roleInfo = resolveUserRoleInfo(target, data.roles, data.users)
    return {
      member: {
        id: target.id,
        username: target.username,
        name: target.name,
        role: target.role || DEFAULT_MEMBER_ROLE_ID,
        roleId: roleInfo.roleId,
        roleName: roleInfo.roleName,
        isSuperAdmin: roleInfo.isSuperAdmin,
        visibleModules: roleInfo.visibleModules,
        disabled: Boolean(target.disabled),
      },
      revokedAccountId: input.disabled === true ? target.id : '',
    }
  })
  if (result.revokedAccountId) notifyRevoked({ accountId: result.revokedAccountId })
  return { member: result.member }
}

export async function updateAccountProfile(actor, input = {}) {
  const nextName = typeof input.name === 'string' ? input.name.trim() : ''
  const currentPassword = typeof input.currentPassword === 'string' ? input.currentPassword : ''
  const newPassword = typeof input.newPassword === 'string' ? input.newPassword : ''
  if (!nextName && !newPassword) fail('请填写需要更新的姓名或新密码')
  if (nextName && nextName.length > 40) fail('姓名不能超过 40 个字')
  if (newPassword && (newPassword.length < 8 || newPassword.length > 128)) fail('新密码需为 8—128 位')
  if (newPassword && !currentPassword) fail('修改密码请先填写当前密码')

  return change(async data => {
    const account = data.users.find(item => item.id === actor?.id)
    if (!account) fail('找不到当前登录账号', 404)
    if (newPassword) {
      const hash = await derive(currentPassword, account.salt, 64)
      if (!timingSafeEqual(hash, Buffer.from(account.passwordHash, 'hex'))) fail('当前密码不正确', 403)
      const nextSalt = randomBytes(16).toString('hex')
      const nextHash = (await derive(newPassword, nextSalt, 64)).toString('hex')
      account.salt = nextSalt
      account.passwordHash = nextHash
    }
    let nameChanged = false
    if (nextName && nextName !== account.name) {
      account.name = nextName
      nameChanged = true
    }
    return { user: identity(account, data), nameChanged, passwordChanged: Boolean(newPassword) }
  })
}

function buildRoleConfigPayload(data) {
  const users = data.users || []
  const roles = normalizeStoredRoles(data.roles, users)
  const memberCountByRole = new Map()
  const mappedUsers = users.map(item => {
    const info = resolveUserRoleInfo(item, roles, users)
    memberCountByRole.set(info.roleId, (memberCountByRole.get(info.roleId) || 0) + 1)
    return {
      id: item.id,
      username: item.username,
      name: item.name,
      role: item.role || DEFAULT_MEMBER_ROLE_ID,
      roleId: info.roleId,
      roleName: info.roleName,
      isSuperAdmin: info.isSuperAdmin,
      envLockedSuperAdmin: info.envLockedSuperAdmin,
      visibleModules: info.visibleModules,
      disabled: Boolean(item.disabled),
    }
  })
  return {
    modules: WORKBENCH_MODULES,
    sections: WORKBENCH_SECTIONS,
    roles: roles.map(r => ({
      ...r,
      memberCount: memberCountByRole.get(r.id) || 0,
    })),
    users: mappedUsers,
  }
}

export async function getRoleConfig(actor) {
  assertSuperAdmin(actor, '仅超级管理员可查看身份与模块权限配置')
  const { data } = await readJson(path, empty)
  const me = (data.users || []).find(item => item.id === actor.id)
  if (!me || me.disabled || !isSuperAdminUserRecord(me)) {
    fail('仅超级管理员可查看身份与模块权限配置', 403)
  }
  return buildRoleConfigPayload(data)
}

export async function saveRoleConfig(actor, input = {}) {
  assertSuperAdmin(actor, '仅超级管理员可配置身份与可见模块')
  const rawInputId = typeof input.id === 'string' ? input.id.trim() : ''
  const rawId = rawInputId === 'super_admin' ? SUPER_ADMIN_ROLE_ID : rawInputId
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  const description = typeof input.description === 'string' ? input.description.trim().slice(0, 120) : ''
  if (!name || name.length > 24) fail('请填写 1—24 字以内的身份名称')
  if (!Array.isArray(input.visibleModules)) fail('请选择该身份可见的模块')
  const visibleModules = normalizeVisibleModules(input.visibleModules, rawId === SUPER_ADMIN_ROLE_ID)
  if (visibleModules.length === 0) fail('请至少保留 1 个可见模块')

  return change(async data => {
    const me = (data.users || []).find(item => item.id === actor.id)
    if (!me || me.disabled || !isSuperAdminUserRecord(me)) {
      fail('仅超级管理员可配置身份与可见模块', 403)
    }
    const storedRoles = normalizeStoredRoles(data.roles, data.users)
    const dup = storedRoles.find(r => r.name === name && r.id !== rawId)
    if (dup) fail('已存在同名身份，请换一个名称', 409)

    let savedRole
    if (rawId) {
      const existing = storedRoles.find(r => r.id === rawId)
      if (!existing) fail('找不到要修改的身份', 404)
      existing.name = name
      existing.description = description
      existing.visibleModules = visibleModules
      savedRole = existing
    } else {
      const newId = 'role_' + randomBytes(6).toString('hex')
      savedRole = {
        id: newId,
        name,
        description,
        builtin: false,
        isSuperAdmin: false,
        visibleModules,
      }
      storedRoles.push(savedRole)
    }
    savedRole.modulesVersion = 2
    data.roles = storedRoles
    return {
      ok: true,
      role: savedRole,
      roleConfig: buildRoleConfigPayload(data),
    }
  })
}

export async function deleteRoleConfig(actor, input = {}) {
  assertSuperAdmin(actor, '仅超级管理员可删除身份')
  const roleId = typeof input.id === 'string' ? input.id.trim() : ''
  if (!roleId) fail('请指定要删除的身份')
  if (roleId === SUPER_ADMIN_ROLE_ID || roleId === 'super_admin' || roleId === DEFAULT_MEMBER_ROLE_ID) {
    fail('系统内置身份不可删除', 400)
  }

  return change(async data => {
    const me = (data.users || []).find(item => item.id === actor.id)
    if (!me || me.disabled || !isSuperAdminUserRecord(me, data.users)) {
      fail('仅超级管理员可删除身份', 403)
    }
    const storedRoles = normalizeStoredRoles(data.roles, data.users)
    const idx = storedRoles.findIndex(r => r.id === roleId)
    if (idx < 0) fail('找不到要删除的身份', 404)
    const removed = storedRoles[idx]
    storedRoles.splice(idx, 1)
    let migratedUsers = 0
    for (const u of data.users || []) {
      if (u.role === roleId) {
        u.role = DEFAULT_MEMBER_ROLE_ID
        migratedUsers++
      }
    }
    data.roles = storedRoles
    return {
      ok: true,
      deletedRoleId: removed.id,
      deletedRoleName: removed.name,
      migratedUsers,
      roleConfig: buildRoleConfigPayload(data),
    }
  })
}

export async function assignMemberRole(actor, input = {}) {
  assertSuperAdmin(actor, '仅超级管理员可调整成员身份')
  const targetId = typeof input.accountId === 'string' ? input.accountId.trim() : ''
  const roleId = typeof input.roleId === 'string' ? input.roleId.trim() : (typeof input.role === 'string' ? input.role.trim() : '')
  if (!targetId) fail('请指定要调整身份的团队成员')
  if (!roleId) fail('请选择目标身份')

  return change(async data => {
    const me = (data.users || []).find(item => item.id === actor.id)
    if (!me || me.disabled || !isSuperAdminUserRecord(me, data.users)) {
      fail('仅超级管理员可调整成员身份', 403)
    }
    const target = (data.users || []).find(item => item.id === targetId)
    if (!target) fail('找不到该成员账号', 404)

    const storedRoles = normalizeStoredRoles(data.roles, data.users)
    const validIds = new Set([SUPER_ADMIN_ROLE_ID, ...storedRoles.map(r => r.id)])
    if (!validIds.has(roleId)) fail('指定的身份不存在', 400)

    const targetIsAdmin = isSuperAdminUserRecord(target)
    if (targetIsAdmin && roleId !== SUPER_ADMIN_ROLE_ID) {
      if (isEnvSuperAdminUser(target)) {
        fail('该账号由系统环境变量锁定为超级管理员，不可降级', 400)
      }
      const otherAdmins = (data.users || []).filter(item => item.id !== target.id && !item.disabled && isSuperAdminUserRecord(item))
      if (!otherAdmins.length) fail('团队至少需要保留一位超级管理员', 400)
    }

    target.role = roleId
    const roleInfo = resolveUserRoleInfo(target, storedRoles, data.users)
    return {
      ok: true,
      member: {
        id: target.id,
        username: target.username,
        name: target.name,
        role: target.role,
        roleId: roleInfo.roleId,
        roleName: roleInfo.roleName,
        isSuperAdmin: roleInfo.isSuperAdmin,
        visibleModules: roleInfo.visibleModules,
        disabled: Boolean(target.disabled),
      },
      roleConfig: buildRoleConfigPayload(data),
    }
  })
}

export async function listTeamAccess(actor) {
  const { data } = await readJson(path, empty)
  const isManager = canManageTeam(actor, data.users || [])
  const storedRoles = normalizeStoredRoles(data.roles, data.users || [])
  const now = Date.now()
  return {
    policy: getAccountPolicy(),
    canManage: isManager,
    users: (data.users || []).map(item => {
      const info = resolveUserRoleInfo(item, storedRoles, data.users || [])
      return {
        id: item.id,
        username: item.username,
        name: item.name,
        role: item.role || DEFAULT_MEMBER_ROLE_ID,
        roleId: info.roleId,
        roleName: info.roleName,
        isSuperAdmin: info.isSuperAdmin,
        visibleModules: info.visibleModules,
        disabled: Boolean(item.disabled),
      }
    }),
    ...(isManager ? {
      invites: (data.invites || [])
        .filter(item => !item.usedAt && !item.revokedAt && (!item.expiresAt || Date.parse(item.expiresAt) > now))
        .slice(-20),
    } : {}),
  }
}

async function createAccount(username, name, password, extra = {}) {
  const salt = randomBytes(16).toString('hex')
  const passwordHash = (await derive(password, salt, 64)).toString('hex')
  return { id: randomUUID(), username, name, salt, passwordHash, createdAt: new Date().toISOString(), ...extra }
}

export async function signOutAccount(request, response) {
  const tokenHash = tokenHashFromRequest(request)
  let signedOutAccountId = ''
  await change(data => {
    const found = (data.sessions || []).find(session => session.tokenHash === tokenHash)
    if (found) signedOutAccountId = found.accountId
    data.sessions = (data.sessions || []).filter(session => session.tokenHash !== tokenHash)
  })
  if (tokenHash) notifyRevoked({ sessionTokenHash: tokenHash, accountId: signedOutAccountId })
  setCookie(response, '', 0, request)
}
