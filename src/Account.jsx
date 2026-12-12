import React, { createContext, useContext, useEffect, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { ArrowUpRight, ChevronUp, History, LogIn, LogOut, UserRound, X } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import './account.css'

const AccountContext = createContext(null)
export const useAccount = () => useContext(AccountContext)
const timestamp = value => new Date(value).toLocaleString('zh-CN', { timeZone:'Asia/Shanghai', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit' })

async function accountAction(action, input = {}) {
  const response = await fetch('/api/workbench', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({action,input}) })
  const result = await response.json()
  if (!response.ok) throw new Error(result.error || '暂时无法完成，请重试')
  return result
}

export function AccountProvider({ children }) {
  const [user, setUser] = useState(undefined)
  const [open, setOpen] = useState(false)
  const [mode, setMode] = useState('login')
  function openAccount() { setMode(user ? 'profile' : 'login'); setOpen(true) }
  return <AccountContext.Provider value={{user, setUser, openAccount}}>
    {children}
    <Dialog.Root open={open} onOpenChange={setOpen}><Dialog.Portal><Dialog.Overlay className="dialog-overlay account-overlay"/><Dialog.Content className={'dialog-content account-dialog'+(mode==='activity'?' account-activity-dialog':'')}>
      <div className="dialog-head"><Dialog.Title>{mode==='activity'?'操作记录':user?'我的账号':mode==='register'?'创建账号':'登录工作台'}</Dialog.Title><Dialog.Description>{mode==='activity'?'查看团队成员的操作与时间。':user?'所有修改都会记录当前账号。':'使用自己的账号参与团队协作。'}</Dialog.Description></div>
      <Dialog.Close className="icon-button dialog-close" aria-label="关闭账号窗口"><X size={18}/></Dialog.Close>
      {mode==='activity' && user ? <ActivityLog user={user}/>
        : user ? <Profile user={user} showActivity={()=>setMode('activity')} onSignedOut={()=>{setUser(null);setOpen(false)}}/>
        : <AccountForm key={mode} register={mode==='register'} changeMode={()=>setMode(mode==='register'?'login':'register')} onSignedIn={account=>{setUser(account);setOpen(false)}}/>}
    </Dialog.Content></Dialog.Portal></Dialog.Root>
  </AccountContext.Provider>
}

export function AccountControl({ floating = false }) {
  const { user, openAccount } = useAccount()
  return <div className={'account-control'+(floating?' account-floating':'')}><button className="account-trigger" onClick={openAccount} aria-label={user?'账号与操作记录':'登录账号'}>
    <span className="account-avatar">{user ? user.name.slice(-2) : <UserRound size={18}/>}</span>
    <span className="account-trigger-text"><strong>{user?.name || '登录账号'}</strong><small>{user ? user.username : '参与团队协作'}</small></span>
    {user ? <ChevronUp size={15}/> : <LogIn size={16}/>}
  </button></div>
}

function AccountForm({ register, changeMode, onSignedIn }) {
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState('')
  async function submit(event) {
    event.preventDefault()
    const input = Object.fromEntries(new FormData(event.currentTarget))
    setBusy(true);setError('')
    try { const result=await accountAction(register?'account.register':'account.signIn',input);onSignedIn(result.user) }
    catch (failure) { setError(failure.message) }
    finally { setBusy(false) }
  }
  return <form className="account-form" onSubmit={submit}>
    {register && <label>姓名<input name="name" autoComplete="name" placeholder="团队里怎么称呼你" maxLength={40} required/></label>}
    <label>邮箱<input name="email" type="email" autoComplete="username" autoCapitalize="none" spellCheck={false} placeholder="输入邮箱" maxLength={254} required/></label>
    <label>密码<input name="password" type="password" autoComplete={register?'new-password':'current-password'} placeholder={register?'至少 8 位':'输入密码'} minLength={8} maxLength={128} required/></label>
    {error && <p className="form-error" role="alert">{error}</p>}
    <Button disabled={busy}>{busy?'正在处理…':register?'创建并登录':'登录'}</Button>
    <button className="account-switch" type="button" onClick={changeMode} disabled={busy}>{register?'已有账号？去登录':'首次使用？创建账号'}<ArrowUpRight size={13}/></button>
  </form>
}

function Profile({ user, showActivity, onSignedOut }) {
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  return <div className="account-profile"><div className="account-profile-person"><span className="account-avatar">{user.name.slice(-2)}</span><div><strong>{user.name}</strong><p>{user.username}</p></div></div>
    <Button variant="outline" onClick={showActivity}><History size={16}/>操作记录</Button>
    <Button variant="ghost" disabled={busy} onClick={async()=>{setBusy(true);setError('');try {await accountAction('account.signOut');onSignedOut()}catch(failure){setError(failure.message)}finally{setBusy(false)}}}><LogOut size={16}/>{busy?'正在退出…':'退出登录'}</Button>
    {error && <p className="form-error" role="alert">{error}</p>}
  </div>
}

function ActivityLog({ user }) {
  const [mine,setMine]=useState(false)
  const [result,setResult]=useState(null)
  const [error,setError]=useState('')
  const [busy,setBusy]=useState(false)
  async function load(offset=0, signal) {
    setBusy(true);setError('')
    try {
      const response=await fetch('/api/workbench?activity=1&mine='+(mine?'1':'0')+'&offset='+offset,{signal})
      const next=await response.json()
      if (!response.ok) throw new Error(next.error || '暂时无法读取操作记录')
      setResult(current=>offset ? {...next,items:[...current.items,...next.items]} : next)
    } catch(failure) {if(failure.name!=='AbortError')setError(failure.message)}
    finally {if(!signal?.aborted)setBusy(false)}
  }
  useEffect(()=>{const controller=new AbortController();setResult(null);load(0,controller.signal);return()=>controller.abort()},[mine])
  return <div className="account-activity"><div className="account-activity-toolbar"><div className="tabs"><button aria-pressed={!mine} className={!mine?'active':''} onClick={()=>setMine(false)}>全部成员</button><button aria-pressed={mine} className={mine?'active':''} onClick={()=>setMine(true)}>只看我的</button></div><span>{result?.total ?? '—'} 条</span></div>
    {error && <div role="alert" className="form-error">{error}<Button size="sm" variant="outline" onClick={()=>load()}>重新读取</Button></div>}
    <div className="account-activity-list">{result?.items.map(item=><article key={item.id}><span className="account-log-icon"><History size={15}/></span><div><p><strong>{item.name}</strong><span>{item.username}</span></p><h3>{item.label}</h3>{item.target && <small>{item.target}</small>}</div><time>{timestamp(item.createdAt)}</time></article>)}
      {!result && !error && <p className="account-log-empty">正在读取记录…</p>}{result?.items.length===0 && <p className="account-log-empty">暂无操作记录</p>}
    </div>{result?.nextOffset!=null && <Button variant="outline" disabled={busy} onClick={()=>load(result.nextOffset)}>{busy?'正在读取…':'加载更多'}</Button>}
  </div>
}
