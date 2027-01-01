import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { planWechat, pullWechat } from '../src/wechat-plan.js'

const sample = {
  id:'msg-1', type:'confirmed', time:'2026-12-31T04:00:00.000Z',
  name:'星海', source:'群聊 · 仅超管看的对接群', summary:'内部摘要',
  dateText:'明天上午 大纲；1月3日 脚本；1月7日 初稿；1月8日 发布', platforms:['抖音'],
}

test('微信排期按北京时间跨年，不把普通交付当成发布，拦截重复及已完结项目', () => {
  const plan = planWechat(sample, [], [])
  assert.equal(plan.month, '2027-01')
  assert.equal(plan.changes[0].date, '2027-01-01')
  assert.equal(plan.changes[0].period, 'am')
  assert.equal(planWechat({...sample, dateText:'1月2日 交付'}, [], []).status, '暂定')
  const p = {id:'p', name:'星海合作项目', month:plan.month, status:'已发布'}
  assert.ok(planWechat(sample,[p],[]).error)
  assert.ok(planWechat(sample,[p],[],{projectId:''}).error)
  assert.ok(planWechat({...sample, type:'schedule'},[],[]).error)
})

test('未授权不读本机，读完换号不显示结果', async t => {
  const user = {id:'one',isSuperAdmin:true}
  const calls = []
  t.after(() => { delete globalThis.window })
  globalThis.window = {webkit:{messageHandlers:{wechatBusiness:{postMessage:async body => {
    calls.push(body)
    return {ok:true,items:[sample],warnings:[]}
  }}}}}
  const api = async action => action === 'wechat.authorize' ? {ok:true,actorId:user.id} : {actorId:'two', saved:[]}
  await assert.rejects(pullWechat({role:'admin',isSuperAdmin:false},api), /超级管理员/)
  await assert.rejects(pullWechat(user,async () => { throw Error('无权') }),/无权/)
  assert.equal(calls.length,0)
  await assert.rejects(pullWechat(user,api),/账号已变更/)
  assert.deepEqual(calls,[{actorId:user.id}])
})

test('微信商务后端权限、预览、去重和共享范围', async t => {
  const dir = await mkdtemp(join(tmpdir(),'vf-wx-'))
  const password = 'vf-test-2027'
  const users = ['超管','管理员','成员'].map((name,i)=>['test'+i+'@vf.test',name,password,i?'member':'admin'])
  Object.assign(process.env,{
    WORKBENCH_DATA:dir, CODEX_HOME:dir, VERCEL:'0', VF_OPS_ADMIN_EMAILS:'',
    WORKBENCH_TEAM_ACCOUNTS:JSON.stringify(users),
  })
  const scripts = join(dir,'skills/wechat-cli/scripts')
  await mkdir(scripts,{recursive:true})
  const log = join(dir,'calls')
  await writeFile(join(scripts,'reader.sh'), `#!/bin/sh
echo "$1" >> "$CODEX_HOME/calls"
echo '{"ok":true,"data":{"passed":true,"live_database_read_ok":true,"status":{"status":{"live_database_read_ok":true}},"sessions":[]}}'
`, {mode:0o700})
  const {api} = await import('../server.mjs')
  const server = createServer(api)
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(async()=>{await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true})})
  const url = 'http://127.0.0.1:'+server.address().port+'/api/workbench'
  async function req(cookie,action,input={},status=200,headers={}) {
    const res=await fetch(url,{
      headers:{'Content-Type':'application/json',cookie,...headers},
      ...(action?{method:'POST',body:JSON.stringify({action,input})}:{}),
    })
    const data=await res.json()
    assert.equal(res.status,status,action+' '+(data.error||''))
    return res.headers.has('set-cookie') ? {...data,cookie:res.headers.get('set-cookie').split(';')[0]} : data
  }
  const login = i => req('','account.signIn',{email:users[i][0],password})
  const root = await login(0), manager = await login(1), member=await login(2)
  const {cookie,user:{id:actorId}} = root
  const role = (await req(cookie,'account.saveRole',{name:'管理员',visibleModules:root.user.visibleModules})).role
  await req(cookie,'account.assignRole',{accountId:manager.user.id,roleId:role.id})
  const me = (await req(manager.cookie)).currentAccount
  assert.equal(me.roleName,'管理员')
  assert.equal(me.isSuperAdmin,false)
  assert.ok(me.visibleModules.includes('timeline'))
  const apply = (entries,status=200,extra={})=>req(cookie,'wechat.apply',{actorId,confirmed:true,entries,...extra},status)
  const entry = (item,ws={})=>({item,plan:planWechat(item,ws.projects||[],ws.stages||[])})
  const entries=[entry(sample),entry({...sample,id:'bill',type:'finance',summary:'待核对发票返点'})]
  for (const action of ['wechat.authorize','wechat.saved','wechat.scan','wechat.apply']) {
    await req('',action,{},401)
    for(const u of [manager,member]) await req(u.cookie,action,{actorId,isSuperAdmin:true,confirmed:true,entries},403)
  }
  await req(cookie,'wechat.scan',{actorId},403,{'x-forwarded-for':'127.0.0.1'})
  await assert.rejects(readFile(log),{code:'ENOENT'})
  await req(cookie,'wechat.scan',{actorId})
  assert.match(await readFile(log,'utf8'),/sessions/)
  await apply(entries,400,{confirmed:false})
  assert.deepEqual((await req(cookie,'wechat.saved')).saved,[])
  assert.equal((await req(cookie)).projects.length,0)
  const written=await Promise.all([apply(entries),apply(entries)])
  assert.equal(written.reduce((n,x)=>n+x.created,0),1)
  assert.equal(written.reduce((n,x)=>n+x.skipped,0),2)
  assert.equal((await req(cookie,'wechat.saved')).saved.length,2)
  const ws=await req(member.cookie)
  assert.doesNotMatch(JSON.stringify(ws),/待核对发票返点|仅超管看的对接群|内部摘要/)
  assert.equal(ws.projects.length,1)
  assert.equal(ws.projects[0].end,'2027-01-08')
  const script=s=>s.stages.filter(row=>row.kind==='脚本审核')
  assert.equal(script(ws).length,1)
  assert.equal(script(ws)[0].end,'2027-01-03')
  const update=entry({...sample,id:'new',type:'schedule',dateText:'1月4日上午 脚本'},ws)
  const stale=entry({...sample,id:'stale',type:'schedule',dateText:'1月5日 脚本'},ws)
  await apply([update])
  await apply([entry({...sample,id:'intent',type:'intent'}),stale],409)
  const updated=await req(cookie)
  assert.equal(script(updated).length,1)
  assert.equal(script(updated)[0].endPeriod,'am')
  assert.equal(script(updated)[0].end,'2027-01-04')
  assert.equal((await req(cookie,'wechat.saved')).saved.length,3)
  const outside=entry({...sample,id:'outside',type:'schedule',dateText:'1月10日 脚本'},updated)
  const conflict=await apply([outside],409)
  assert.equal(conflict.scheduleImpact.outOfRangeStages.length,1)
  assert.equal(script(await req(cookie))[0].end,'2027-01-04')
  await apply([outside],200,{confirmScheduleImpact:true})
  assert.equal(script(await req(cookie))[0].end,'2027-01-10')
})
