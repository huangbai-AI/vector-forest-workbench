import React, { createContext, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPageStore } from './page-data.js'
import { isUserSuperAdmin } from './modules.js'
import { bindPageStorePersistence, clearUserPageCache, hydratePageStore } from './page-cache.js'
import { cancelPendingTopicCoverPreloads } from './topic-cover-preloader.js'
import * as Dialog from '@radix-ui/react-dialog'
import { ArrowLeft, ArrowUpRight, Check, ChevronUp, Copy, History, KeyRound, LogIn, LogOut, Monitor, Moon, Pencil, ShieldCheck, Sun, Trash2, UserRound, X } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { copyPlainText } from './clipboard.js'
import './account.css'

const AccountContext = createContext(null)
export const useAccount = () => useContext(AccountContext)

const THEME_STORAGE_KEY = 'workbench-theme'
const SESSION_HINT_KEY = 'vf-has-session'

let initialWorkbenchPrefetch = null
let initialPrefetchController = null
let initialPrefetchEpoch = 0

export function clearInitialWorkbenchPrefetch() {
  initialPrefetchEpoch++
  try { initialPrefetchController?.abort() } catch {}
  initialPrefetchController = null
  initialWorkbenchPrefetch = null
}

export function consumeInitialWorkbenchPrefetch() {
  const pending = initialWorkbenchPrefetch
  initialWorkbenchPrefetch = null
  initialPrefetchController = null
  return pending
}

function setSessionHint(active) {
  try {
    if (active) localStorage.setItem(SESSION_HINT_KEY, '1')
    else localStorage.removeItem(SESSION_HINT_KEY)
  } catch {}
}

function hasSessionHint() {
  try {
    return localStorage.getItem(SESSION_HINT_KEY) === '1'
  } catch {
    return false
  }
}

function readInitialTheme() {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY)
    if (saved === 'light' || saved === 'dark' || saved === 'system') return saved
  } catch {}
  return 'system'
}

function readHostInjectedScheme() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return ''
  if (window.__VF_HOST_THEME__ === 'dark' || window.__VF_HOST_THEME__ === 'light') {
    return window.__VF_HOST_THEME__
  }
  // 兼容定制版桌面端（向量森林.app / orca-custom）通过 insertCSS 注入 html:root { color-scheme: dark|light }
  const isOrcaHosted = Boolean(
    window.vfLocalSkills ||
    document.querySelector('.vf-sidebar-title') ||
    getComputedStyle(document.documentElement).getPropertyValue('--vf-font').includes('Geist')
  )
  if (isOrcaHosted) {
    const scheme = getComputedStyle(document.documentElement).colorScheme.trim()
    if (scheme === 'dark' || scheme === 'light') return scheme
  }
  return ''
}

// 只在当前登录会话中保留上次显示的内容，离开栏目后不保留它的轮询或事件监听。
export function usePageState(key, initial) {
  const { pages } = useAccount()
  const entry = pages(key, initial)
  const value = useSyncExternalStore(entry.subscribe, entry.read)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  function refreshOnShow(load) {
    if (entry.prepared) {
      entry.prepared = false
      return
    }
    if (entry.inflight) {
      entry.inflight.then(status => {
        if (status !== 0 && mountedRef.current) load()
      })
      return
    }
    load()
  }
  return [value, entry.write, refreshOnShow]
}

const timestamp = value => new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })

const roleLabel = role => role === 'admin' ? '超级管理员' : role === 'reviewer' ? '审核人' : '团队成员'

async function accountAction(action, input = {}) {
  const response = await fetch('/api/workbench', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, input }) })
  const result = await response.json()
  if (!response.ok) throw new Error(result.error || '暂时无法完成，请重试')
  return result
}

export function AccountProvider({ children }) {
  const [user, setUser] = useState(undefined)
  const [policy, setPolicy] = useState({ inviteOnly: false, inviteRequired: false })
  const canManageTeam = isUserSuperAdmin(user)
  const [theme, setThemeState] = useState(readInitialTheme)
  const [hostScheme, setHostScheme] = useState(readHostInjectedScheme)
  const [systemDark, setSystemDark] = useState(() => typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches))
  const moduleAccess = user?.visibleModules?.join(',')
  const pages = useMemo(createPageStore, [user?.id, user?.roleId, user?.roleName, user?.isSuperAdmin, moduleAccess])
  const [open, setOpen] = useState(false)
  const [mode, setMode] = useState('login')
  const showTeam = mode === 'team' && canManageTeam

  const isDark = hostScheme ? hostScheme === 'dark' : (theme === 'system' ? systemDark : theme === 'dark')

  function setTheme(next) {
    setThemeState(next)
    try { localStorage.setItem(THEME_STORAGE_KEY, next) } catch {}
  }

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return
    const syncHost = event => {
      const explicit = event?.detail === 'dark' || event?.detail === 'light' ? event.detail : ''
      if (explicit) window.__VF_HOST_THEME__ = explicit
      const detected = explicit || readHostInjectedScheme()
      setHostScheme(prev => (prev === detected ? prev : detected))
    }
    syncHost()
    const t1 = setTimeout(syncHost, 120)
    const t2 = setTimeout(syncHost, 600)
    window.addEventListener('vf:host-theme', syncHost)
    window.addEventListener('focus', syncHost)
    const headObs = new MutationObserver(syncHost)
    if (document.head) headObs.observe(document.head, { childList: true, characterData: true, subtree: true })
    return () => {
      clearTimeout(t1)
      clearTimeout(t2)
      window.removeEventListener('vf:host-theme', syncHost)
      window.removeEventListener('focus', syncHost)
      headObs.disconnect()
    }
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = event => setSystemDark(event.matches)
    media.addEventListener('change', onChange)
    return () => media.removeEventListener('change', onChange)
  }, [])

  useEffect(() => {
    if (typeof document === 'undefined') return
    document.documentElement.classList.toggle('dark', isDark)
    document.documentElement.setAttribute('data-vf-theme', isDark ? 'dark' : 'light')
    const meta = document.querySelector('meta[name="theme-color"]')
    if (meta) meta.setAttribute('content', isDark ? '#111315' : '#fafafa')
  }, [isDark])

  // 首次即从轻量接口同步登录态与策略；若本机已有登录记忆则并行预拉首屏主数据，省去串行等待一趟网络往返
  useEffect(() => {
    const controller = new AbortController()
    if (hasSessionHint() && !initialWorkbenchPrefetch) {
      const myEpoch = ++initialPrefetchEpoch
      const prefetchCtrl = new AbortController()
      initialPrefetchController = prefetchCtrl
      initialWorkbenchPrefetch = fetch('/api/workbench', { signal: prefetchCtrl.signal })
        .then(async r => {
          if (myEpoch !== initialPrefetchEpoch) return null
          if (r.status === 401 || r.status === 403) {
            setSessionHint(false)
            setUser(current => current === undefined ? null : current)
            return { status: r.status, data: null, epoch: myEpoch }
          }
          if (!r.ok) return { status: r.status, data: null, epoch: myEpoch }
          const json = await r.json()
          if (myEpoch !== initialPrefetchEpoch) return null
          if (json?.currentAccount) {
            setSessionHint(true)
            setUser(current => current === undefined ? json.currentAccount : current)
          }
          return { status: 200, data: json, epoch: myEpoch }
        })
        .catch(() => null)
    }
    fetch('/api/workbench?account=1&policy=1', { signal: controller.signal })
      .then(r => r.ok ? r.json() : null)
      .then(res => {
        if (!res) return
        if (res.policy) setPolicy(res.policy)
        if ('user' in res) {
          if (!res.user) clearInitialWorkbenchPrefetch()
          setSessionHint(Boolean(res.user))
          setUser(current => current === undefined ? (res.user ?? null) : current)
        }
      })
      .catch(() => {
        setUser(current => current === undefined ? null : current)
      })
    return () => {
      clearInitialWorkbenchPrefetch()
      controller.abort()
    }
  }, [])

  // 登录账号确认后立即从本机 IndexedDB 恢复各栏目快照（点选题中台 0ms 秒出），并自动持久化后续更新
  useEffect(() => {
    if (!user?.id) {
      if (user === null) {
        setSessionHint(false)
        cancelPendingTopicCoverPreloads({ clearLoaded: true })
      }
      return
    }
    setSessionHint(true)
    pages._hydratedPromise = hydratePageStore(user.id, pages)
    return bindPageStorePersistence(user.id, pages)
  }, [user?.id, pages])

  useEffect(() => {
    if (!open) return
    fetch('/api/workbench?account=1&policy=1')
      .then(r => r.ok ? r.json() : null)
      .then(res => {
        if (res?.policy) setPolicy(res.policy)
      })
      .catch(() => {})
  }, [open])

  function openAccount() {
    setMode(user ? 'profile' : 'login')
    setOpen(true)
  }

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onOpenSettings = () => {
      setMode(user ? 'profile' : 'login')
      setOpen(true)
    }
    window.addEventListener('workbench:open-settings', onOpenSettings)
    return () => window.removeEventListener('workbench:open-settings', onOpenSettings)
  }, [user])

  const dialogTitle = mode === 'activity'
    ? (canManageTeam ? '操作记录' : '我的操作记录')
    : showTeam
      ? '团队成员与邀请'
      : mode === 'editProfile'
        ? '修改个人资料'
        : user
          ? '我的账号'
          : mode === 'register'
            ? '受邀加入工作台'
            : '登录工作台'

  const dialogDesc = mode === 'activity'
    ? (canManageTeam ? '查看团队成员的新建、修改、提审与登录动态。' : '查看自己的新建、修改、提审与登录记录。')
    : showTeam
      ? '查看团队成员，生成或作废邀请码，管理成员的访问权限。'
      : mode === 'editProfile'
        ? '修改你在团队中显示的姓名或更新登录密码。'
        : user
          ? '所有协作修改都会自动记录当前登录账号。'
          : policy.inviteRequired
            ? '仅限团队受邀成员加入，创建账号需填写团队邀请码。'
            : '使用自己的账号参与团队协作。'

  return <AccountContext.Provider value={{ user, setUser, openAccount, pages, policy, theme, setTheme, isDark, hostScheme }}>
    {children}
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay account-overlay"/>
        <Dialog.Content className={'dialog-content account-dialog' + (mode === 'activity' || showTeam ? ' account-activity-dialog' : '')}>
          <div className="dialog-head">
            <Dialog.Title>{dialogTitle}</Dialog.Title>
            <Dialog.Description>{dialogDesc}</Dialog.Description>
          </div>
          <Dialog.Close className="icon-button dialog-close" aria-label="关闭账号窗口"><X size={16}/></Dialog.Close>
          {mode === 'activity' && user ? <ActivityLog key={user.id + ':' + canManageTeam} canViewTeam={canManageTeam} onBack={() => setMode('profile')}/>
            : showTeam ? <TeamAccessPanel key={user.id} currentUser={user} onBack={() => setMode('profile')}/>
            : mode === 'editProfile' && user ? <EditProfileForm user={user} onBack={() => setMode('profile')} onUpdated={nextUser => { setUser(nextUser); setMode('profile') }}/>
            : user ? <Profile user={user} theme={theme} setTheme={setTheme} showEdit={() => setMode('editProfile')} showActivity={() => setMode('activity')} showTeam={() => setMode('team')} onSignedOut={() => { const prevId = user?.id; clearInitialWorkbenchPrefetch(); setSessionHint(false); if (prevId) void clearUserPageCache(prevId); setUser(null); setOpen(false) }}/>
            : <AccountForm key={mode} register={mode === 'register'} policy={policy} changeMode={() => setMode(mode === 'register' ? 'login' : 'register')} onSignedIn={account => { clearInitialWorkbenchPrefetch(); setSessionHint(true); setUser(account); setOpen(false) }}/>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  </AccountContext.Provider>
}

export function AccountControl({ floating = false, compact = false }) {
  const { user, openAccount } = useAccount()
  const label = user ? `${user.name} · 账号与操作记录` : '登录账号'
  return <div className={'account-control' + (floating ? ' account-floating' : '')}>
    <button type="button" className="account-trigger" onClick={openAccount} aria-label={label} title={compact ? label : undefined}>
      <span className="account-avatar">{user ? user.name.slice(-2) : <UserRound size={16}/>}</span>
      <span className="account-trigger-text">
        <strong>{user?.name || '登录账号'}</strong>
        <small>{user ? user.username : '参与团队协作'}</small>
      </span>
      {user ? <ChevronUp size={15}/> : <LogIn size={15}/>}
    </button>
  </div>
}

export function ThemeQuickToggle() {
  const { theme, setTheme, isDark, hostScheme } = useAccount()
  if (hostScheme) return null
  const next = theme === 'light' ? 'dark' : theme === 'dark' ? 'system' : 'light'
  const label = theme === 'light' ? '当前浅色（点击切换深色）' : theme === 'dark' ? '当前深色（点击切换跟随系统）' : '当前跟随系统（点击切换浅色）'
  const Icon = theme === 'system' ? Monitor : isDark ? Moon : Sun
  return (
    <Button type="button" variant="ghost" size="icon-sm" className="topbar-icon-btn" onClick={() => setTheme(next)} aria-label={label} title={label}>
      <Icon size={16}/>
    </Button>
  )
}

function AccountForm({ register, policy, changeMode, onSignedIn }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function submit(event) {
    event.preventDefault()
    const input = Object.fromEntries(new FormData(event.currentTarget))
    setBusy(true); setError('')
    try {
      const result = await accountAction(register ? 'account.register' : 'account.signIn', input)
      onSignedIn(result.user)
    } catch (failure) {
      setError(failure.message)
    } finally {
      setBusy(false)
    }
  }
  return <form className="account-form" onSubmit={submit}>
    {register && <label>姓名<input name="name" autoComplete="name" placeholder="团队里怎么称呼你" maxLength={40} required/></label>}
    <label>邮箱<input name="email" type="email" autoComplete="username" autoCapitalize="none" spellCheck={false} placeholder="输入邮箱" maxLength={254} required/></label>
    <label>密码<input name="password" type="password" autoComplete={register ? 'new-password' : 'current-password'} placeholder={register ? '至少 8 位' : '输入密码'} minLength={8} maxLength={128} required/></label>
    {register && <label>团队邀请码{policy?.inviteRequired ? '' : '（选填）'}<input name="inviteCode" autoComplete="off" placeholder={policy?.inviteRequired ? '输入管理员提供的邀请码' : '开启邀请制时必填'} maxLength={120} required={Boolean(policy?.inviteRequired)}/></label>}
    {error && <p className="form-error" role="alert">{error}</p>}
    <Button disabled={busy}>{busy ? '正在处理…' : register ? '加入并登录' : '登录'}</Button>
    <button className="account-switch" type="button" onClick={changeMode} disabled={busy}>{register ? '已有账号？去登录' : policy?.inviteRequired ? '持有邀请码？创建成员账号' : '首次使用？创建账号'}<ArrowUpRight size={13}/></button>
  </form>
}

function Profile({ user, theme, setTheme, showEdit, showActivity, showTeam, onSignedOut }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  return <div className="account-profile">
    <div className="account-profile-person">
      <span className="account-avatar">{user.name.slice(-2)}</span>
      <div className="account-profile-meta">
        <div className="account-profile-name-row">
          <strong>{user.name}</strong>
          <span className="account-role-pill">{user.roleName || roleLabel(user.role)}</span>
        </div>
        <p>{user.username}</p>
      </div>
    </div>
    <div className="account-theme-row" role="group" aria-label="界面外观">
      <span>界面外观</span>
      <div className="tabs account-theme-tabs">
        {[['light', '浅色', Sun], ['dark', '深色', Moon], ['system', '自动', Monitor]].map(([val, text, Icon]) => (
          <button key={val} type="button" aria-pressed={theme === val} className={theme === val ? 'active' : ''} onClick={() => setTheme(val)}>
            <Icon size={13}/><span>{text}</span>
          </button>
        ))}
      </div>
    </div>
    <Button variant="outline" onClick={showEdit}><Pencil size={15}/>修改姓名与密码</Button>
    <Button variant="outline" onClick={showActivity}><History size={15}/>{isUserSuperAdmin(user) ? '操作记录' : '我的操作记录'}</Button>
    {isUserSuperAdmin(user) && <Button variant="outline" onClick={showTeam}><ShieldCheck size={15}/>团队成员与邀请</Button>}
    <Button variant="ghost" disabled={busy} onClick={async () => {
      setBusy(true); setError('')
      try { await accountAction('account.signOut'); onSignedOut() }
      catch (failure) { setError(failure.message) }
      finally { setBusy(false) }
    }}><LogOut size={15}/>{busy ? '正在退出…' : '退出登录'}</Button>
    {error && <p className="form-error" role="alert">{error}</p>}
  </div>
}

function EditProfileForm({ user, onBack, onUpdated }) {
  const [name, setName] = useState(user.name || '')
  const [editingPassword, setEditingPassword] = useState(false)
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  async function submit(event) {
    event.preventDefault()
    if (busy) return
    setBusy(true); setError(''); setNotice('')
    try {
      const res = await accountAction('account.updateProfile', {
        name: name.trim(),
        ...(editingPassword ? { currentPassword, newPassword } : {}),
      })
      setNotice('个人资料已更新')
      setCurrentPassword('')
      setNewPassword('')
      onUpdated(res.user)
    } catch (e) {
      setError(e.message)
    } finally {
      setBusy(false)
    }
  }

  return <form className="account-form" onSubmit={submit}>
    <div className="account-activity-toolbar">
      <Button type="button" size="sm" variant="ghost" onClick={onBack}><ArrowLeft size={14}/>返回账号</Button>
    </div>
    <label>显示姓名
      <input value={name} onChange={e => setName(e.target.value)} maxLength={40} placeholder="团队里怎么称呼你" required/>
    </label>
    <Button type="button" variant="ghost" className="account-password-toggle"
      aria-expanded={editingPassword} disabled={busy} onClick={() => {
        setEditingPassword(!editingPassword)
        setError('')
        setCurrentPassword('')
        setNewPassword('')
      }}>
      <KeyRound size={15}/>修改密码<ChevronUp size={15}/>
    </Button>
    {editingPassword && <>
      <label>当前密码
        <input type="password" value={currentPassword} onChange={e => setCurrentPassword(e.target.value)} autoComplete="current-password" required/>
      </label>
      <label>新密码
        <input type="password" value={newPassword} onChange={e => setNewPassword(e.target.value)} autoComplete="new-password" minLength={8} maxLength={128} placeholder="至少 8 位" required/>
      </label>
    </>}
    {notice && <p className="account-notice" role="status"><Check size={14}/>{notice}</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
    <Button type="submit" disabled={busy || !name.trim() || (!editingPassword && name.trim() === user.name)}>{busy ? '正在保存…' : '保存修改'}</Button>
  </form>
}

function TeamAccessPanel({ currentUser, onBack }) {
  const [state, setState] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [confirmRevokeId, setConfirmRevokeId] = useState('')

  async function load() {
    setBusy(true); setError('')
    try {
      const res = await fetch('/api/workbench?teamAccess=1')
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || '无法读取团队成员列表')
      setState(data)
    } catch (e) { setError(e.message) }
    finally { setBusy(false) }
  }
  useEffect(() => { load() }, [])

  async function generateInvite() {
    setBusy(true); setError(''); setNotice('')
    try {
      const { invite } = await accountAction('account.createInvite', {})
      let copied = false
      try {
        await copyPlainText(invite.code)
        copied = true
      } catch {}
      setNotice(copied ? `已生成并复制邀请码：${invite.code}` : `已生成邀请码：${invite.code}（请手动点击复制）`)
      await load()
    } catch (e) { setError(e.message) }
    finally { setBusy(false) }
  }

  async function revokeInvite(inv) {
    setBusy(true); setError(''); setNotice('')
    try {
      await accountAction('account.revokeInvite', { inviteId: inv.id })
      setNotice(`已作废邀请码 ${inv.code}`)
      await load()
    } catch (e) { setError(e.message) }
    finally { setBusy(false) }
  }

  async function copyInvite(code) {
    setError('')
    try {
      await copyPlainText(code)
      setNotice(`已复制邀请码：${code}`)
    } catch {
      setError('当前浏览器限制自动复制，请长按或选中邀请码手动复制')
    }
  }

  async function toggleMember(member) {
    const nextDisabled = !member.disabled
    setBusy(true); setError(''); setNotice('')
    try {
      await accountAction('account.setAccess', { accountId: member.id, disabled: nextDisabled })
      setConfirmRevokeId('')
      setNotice(nextDisabled ? `已撤销 ${member.name} 的访问权限` : `已恢复 ${member.name} 的访问权限`)
      await load()
    } catch (e) { setError(e.message) }
    finally { setBusy(false) }
  }

  return <div className="account-activity">
    <div className="account-activity-toolbar">
      <Button size="sm" variant="ghost" onClick={onBack}><ArrowLeft size={14}/>返回账号</Button>
      {state?.canManage && <Button size="sm" variant="outline" disabled={busy} onClick={generateInvite}><KeyRound size={14}/>生成邀请码</Button>}
    </div>
    {state?.canManage && !state?.policy?.inviteRequired && (
      <p className="account-policy-hint">当前未开启强制邀请制，新成员可直接注册；生成的邀请码在开启邀请制后生效。</p>
    )}
    {notice && <p className="account-notice" role="status"><Check size={14}/>{notice}</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="account-activity-list">
      {state?.users?.map(member => <article key={member.id} className="account-member-row">
        <span className="account-log-icon"><UserRound size={15}/></span>
        <div>
          <p><strong>{member.name}</strong><span>{member.username}</span></p>
          <small>{member.disabled ? '已停用访问' : (member.roleName || roleLabel(member.role))}</small>
        </div>
        {state.canManage && member.id !== currentUser.id && (
          <div className="account-member-actions">
            {confirmRevokeId === member.id ? <>
              <Button size="xs" variant="destructive" disabled={busy} onClick={() => toggleMember(member)}>确认撤销</Button>
              <Button size="xs" variant="ghost" disabled={busy} onClick={() => setConfirmRevokeId('')}>取消</Button>
            </> : (
              <Button size="xs" variant={member.disabled ? 'outline' : 'ghost'} disabled={busy}
                onClick={() => member.disabled ? toggleMember(member) : setConfirmRevokeId(member.id)}>
                {member.disabled ? '恢复访问' : '撤销访问'}
              </Button>
            )}
          </div>
        )}
      </article>)}
      {state?.invites?.length > 0 && state.invites.map(inv => <article key={inv.id} className="account-member-row">
        <span className="account-log-icon"><KeyRound size={14}/></span>
        <div><p><strong>邀请码：{inv.code}</strong></p><small>有效至 {timestamp(inv.expiresAt)}{inv.email ? ` · 限 ${inv.email}` : ''}</small></div>
        <div className="account-member-actions">
          <Button size="xs" variant="ghost" onClick={() => copyInvite(inv.code)}><Copy size={13}/>复制</Button>
          {state.canManage && <Button size="xs" variant="ghost" disabled={busy} aria-label={`作废邀请码 ${inv.code}`} onClick={() => revokeInvite(inv)}><Trash2 size={13}/>作废</Button>}
        </div>
      </article>)}
    </div>
  </div>
}

function ActivityLog({ canViewTeam, onBack }) {
  const [mine, setMine] = useState(!canViewTeam)
  const [result, setResult] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const activeReq = useRef(null)

  async function load(offset = 0, currentMine = mine) {
    activeReq.current?.abort()
    const controller = new AbortController()
    activeReq.current = controller
    setBusy(true); setError('')
    try {
      const response = await fetch('/api/workbench?activity=1&mine=' + (currentMine ? '1' : '0') + '&offset=' + offset, { signal: controller.signal })
      const next = await response.json()
      if (!response.ok) throw new Error(next.error || '暂时无法读取操作记录')
      if (controller.signal.aborted) return
      setResult(current => offset ? { ...next, items: [...(current?.items || []), ...next.items] } : next)
    } catch (failure) {
      if (failure.name !== 'AbortError') setError(failure.message)
    } finally {
      if (activeReq.current === controller) setBusy(false)
    }
  }

  useEffect(() => {
    setResult(null)
    load(0, mine)
    return () => activeReq.current?.abort()
  }, [mine])

  return <div className="account-activity">
    <div className="account-activity-toolbar">
      <Button size="sm" variant="ghost" onClick={onBack}><ArrowLeft size={14}/>返回账号</Button>
      {canViewTeam && <div className="tabs">
        <button type="button" aria-pressed={!mine} className={!mine ? 'active' : ''} onClick={() => setMine(false)}>全部成员</button>
        <button type="button" aria-pressed={mine} className={mine ? 'active' : ''} onClick={() => setMine(true)}>只看我的</button>
      </div>}
      <span>{result?.total ?? '—'} 条</span>
    </div>
    {error && <div role="alert" className="form-error account-error-row"><span>{error}</span><Button size="xs" variant="outline" onClick={() => load(0, mine)}>重新读取</Button></div>}
    <div className="account-activity-list">
      {result?.items.map(item => <article key={item.id}>
        <span className="account-log-icon"><History size={15}/></span>
        <div>
          <p><strong>{item.name}</strong><span>{item.username}</span></p>
          <h3>{item.label}</h3>
          {item.target && <small>{item.target}</small>}
        </div>
        <time>{timestamp(item.createdAt)}</time>
      </article>)}
      {!result && !error && <p className="account-log-empty">正在读取记录…</p>}
      {result?.items.length === 0 && <p className="account-log-empty">暂无操作记录</p>}
    </div>
    {result?.nextOffset != null && <Button variant="outline" disabled={busy} onClick={() => load(result.nextOffset, mine)}>{busy ? '正在读取…' : '加载更多'}</Button>}
  </div>
}
