import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import { cloud, fail, readJson, storagePrefix, writeJson } from './storage.mjs'

const derive = promisify(scrypt)
const path = storagePrefix + 'accounts.json'
const empty = () => ({ users: [], sessions: [] })
const cookieName = 'workbench_account'
const lifetime = 30 * 24 * 60 * 60
const renewThresholdMs = 15 * 24 * 60 * 60 * 1000
const maxSessionsPerAccount = 24
const teamAccounts = [
  ['huang987358947@gmail.com', '黄白', '12345678'],
  ['yilingwang076@gmail.com', '奕伶', '12345678'],
  ['lzy15217557446@gmail.com', '正源', '12345678'],
  ['yaozu2002@163.com', '豹朴', '12345678'],
  ['543386025@qq.com', '绍泰', 'hst666888'],
]
let writes = Promise.resolve()
const digest = value => createHash('sha256').update(value).digest('hex')
const identity = user => ({ id: user.id, username: user.username, name: user.name })
const tokenFrom = request => (request.headers.cookie || '').split(';').map(value => value.trim()).find(value => value.startsWith(cookieName + '='))?.slice(cookieName.length + 1)

function change(operation) {
  const update = async () => {
    const { data, etag } = await readJson(path, empty, true)
    data.sessions = data.sessions.filter(session => session.expiresAt > Date.now())
    const result = await operation(data)
    await writeJson(path, data, etag)
    return result
  }
  if (cloud) return update()
  const result = writes.then(update)
  writes = result.catch(() => {})
  return result
}

export async function currentAccount(request, required = true) {
  const token = tokenFrom(request)
  if (token && /^[a-f0-9]{64}$/.test(token)) {
    const tokenHash = digest(token)
    const { data } = await readJson(path, empty)
    const now = Date.now()
    const session = data.sessions.find(item => item.tokenHash === tokenHash && item.expiresAt > now)
    const user = session && data.users.find(item => item.id === session.accountId)
    if (user) {
      if (session.expiresAt - now < renewThresholdMs) {
        void change(latest => {
          const target = latest.sessions.find(item => item.tokenHash === tokenHash)
          if (target) target.expiresAt = Date.now() + lifetime * 1000
        }).catch(() => {})
      }
      return identity(user)
    }
  }
  if (required) throw Object.assign(new Error('请先登录账号'), { status: 401, code: 'ACCOUNT_REQUIRED' })
  return null
}

function setCookie(response, token, seconds = lifetime) {
  response.setHeader('Set-Cookie', cookieName + '=' + token + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=' + seconds + (cloud ? '; Secure' : ''))
}

export async function signInAccount(input, response, register = false) {
  const email = input.email ?? input.username
  const username = typeof email === 'string' ? email.trim().toLowerCase() : ''
  const password = input.password
  if (username.length > 254 || !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(username)) fail('请填写有效的邮箱地址')
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) fail('密码需为 8—128 位')
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (register && (!name || name.length > 40)) fail('请填写 40 字以内的姓名')
  const token = randomBytes(32).toString('hex')
  const user = await change(async data => {
    for (const [seedEmail, seedName, seedPassword = '12345678'] of teamAccounts) {
      if (!data.users.some(item => item.username === seedEmail)) data.users.push(await createAccount(seedEmail, seedName, seedPassword))
    }
    let account = data.users.find(item => item.username === username)
    if (register) {
      if (account) fail('这个账号已注册，请直接登录', 409)
      account = await createAccount(username, name, password)
      data.users.push(account)
    } else {
      const hash = await derive(password, account?.salt || 'workbench-sign-in', 64)
      if (!account || !timingSafeEqual(hash, Buffer.from(account.passwordHash, 'hex'))) fail('邮箱或密码不正确', 401)
    }
    const otherSessions = data.sessions.filter(item => item.accountId !== account.id)
    const ownSessions = data.sessions.filter(item => item.accountId === account.id).slice(-(maxSessionsPerAccount - 1))
    data.sessions = [
      ...otherSessions,
      ...ownSessions,
      { tokenHash: digest(token), accountId: account.id, expiresAt: Date.now() + lifetime * 1000 },
    ]
    return identity(account)
  })
  setCookie(response, token)
  return user
}

async function createAccount(username, name, password) {
  const salt = randomBytes(16).toString('hex')
  const passwordHash = (await derive(password, salt, 64)).toString('hex')
  return { id: randomUUID(), username, name, salt, passwordHash, createdAt: new Date().toISOString() }
}

export async function signOutAccount(request, response) {
  const tokenHash = digest(tokenFrom(request) || '')
  await change(data => { data.sessions = data.sessions.filter(session => session.tokenHash !== tokenHash) })
  setCookie(response, '', 0)
}
