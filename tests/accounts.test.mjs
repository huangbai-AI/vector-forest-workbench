import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

test('个人登录、操作归属与服务端权限', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-accounts-'))
  process.env.WORKBENCH_DATA = directory
  const { api } = await import('../server.mjs')
  const { writeJson } = await import('../storage.mjs')
  const server = createServer(api)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await rm(directory, {recursive:true,force:true}) })
  const endpoint = 'http://127.0.0.1:' + server.address().port + '/api/workbench'
  async function post(action, input = {}, cookie = '', extra = {}) {
    const response = await fetch(endpoint, {method:'POST',headers:{'Content-Type':'application/json',cookie,...extra.headers},body:JSON.stringify({action,input,...extra.body})})
    return {status:response.status, data:await response.json(), cookie:response.headers.get('set-cookie')?.split(';')[0], headers:response.headers}
  }
  async function get(query, cookie = '') {
    const response = await fetch(endpoint+query,{headers:{cookie}})
    return {status:response.status,data:await response.json()}
  }
  const credentials = {email:'creator@example.com',name:'黄白',password:'correct-horse-2026'}
  let cookie, user, secondCookie, secondUser, project, stage, video

  await t.test('访客不能读取团队数据或直接调用修改与上传接口', async () => {
    assert.equal((await get('')).status,401)
    assert.equal((await get('?topics=1')).status,401)
    assert.equal((await get('?activity=1')).status,401)
    assert.deepEqual((await get('?account=1')).data,{user:null})
    for (const action of ['topics.add','project.save','stage.save','comments.update','review.submit','content.assist','video.begin']) assert.equal((await post(action)).status,401)
    const upload=await fetch(endpoint+'?upload=1',{method:'PUT',body:'video'})
    assert.equal(upload.status,401)
    const cover=await fetch(endpoint+'?cover=1',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})
    assert.equal(cover.status,401)
  })
  await t.test('四位成员直接用邮箱和默认密码登录，重复登录不重建账号', async () => {
    const members = [
      ['huang987358947@gmail.com','黄白'], ['yilingwang076@gmail.com','奕伶'],
      ['lzy15217557446@gmail.com','正源'], ['yaozu2002@163.com','豹朴'],
    ]
    for (const [email,name] of members) {
      const result = await post('account.signIn',{email,password:'12345678',name:'伪造姓名'})
      assert.equal(result.status,200)
      assert.equal(result.data.user.name,name)
      assert.equal(result.data.user.username,email)
      assert.equal((await get('',result.cookie)).status,200)
    }
    const before=JSON.parse(await readFile(join(directory,'accounts.json'),'utf8'))
    const again=await post('account.signIn',{email:' HUANG987358947@GMAIL.COM ',password:'12345678'})
    assert.equal(again.status,200)
    const after=JSON.parse(await readFile(join(directory,'accounts.json'),'utf8'))
    assert.deepEqual(after.users,before.users)
    assert.ok(!JSON.stringify(after).includes('12345678'))
    assert.equal((await post('account.signIn',{email:members[0][0],password:'wrong-password'})).status,401)
    assert.equal((await post('account.register',{email:'invalid',name:'新成员',password:'12345678'})).status,400)
  })
  await t.test('注册后建立会话和团队成员，密码与令牌不以明文保存', async () => {
    const result=await post('account.register',credentials)
    assert.equal(result.status,200)
    cookie=result.cookie; user=result.data.user
    assert.equal(user.name,'黄白')
    assert.match(result.headers.get('set-cookie'),/HttpOnly/)
    assert.match(result.headers.get('set-cookie'),/SameSite=Strict/)
    assert.deepEqual(Object.keys(user).sort(),['id','name','username'])
    const saved=await readFile(join(directory,'accounts.json'),'utf8')
    assert.ok(!saved.includes(credentials.password))
    assert.ok(!saved.includes(cookie.split('=')[1]))
    assert.equal((await get('?account=1',cookie)).data.user.id,user.id)
    assert.ok((await get('',cookie)).data.members.some(member=>member.id===user.id))
    assert.equal((await post('account.register',{...credentials,email:'CREATOR@EXAMPLE.COM'})).status,409)
    const second=await post('account.register',{email:'editor@example.com',name:'剪辑同事',password:'another-password-2026'})
    secondCookie=second.cookie;secondUser=second.data.user
  })
  await t.test('选题作者从会话确定，伪造的姓名与账号无效', async () => {
    const result=await post('topics.add',{url:'https://example.com/topic',recommendation:'这个内容值得研究。',category:'选题',author:'其他人',accountId:'forged',username:'other'},cookie)
    assert.equal(result.status,200)
    const entry=result.data.items[0].recommendations[0]
    assert.equal(entry.author,user.name)
    assert.equal(entry.accountId,user.id)
    assert.equal(entry.username,user.username)
  })
  await t.test('项目与排期操作记录姓名与账号，日志不保存密码', async () => {
    const before=(await get('',cookie)).data
    const result=await post('project.save',{name:'视频项目',month:'2026-12',category:'AIGC 类',status:'未排期',platforms:[],ownerId:user.id},cookie,{body:{revision:before.revision}})
    assert.equal(result.status,200)
    project=result.data.projects[0]
    stage=result.data.stages.find(item=>item.kind==='口播粗剪')
    const edit=await post('stage.save',{...stage,status:'进行中'},secondCookie,{body:{id:stage.id,revision:result.data.revision}})
    assert.equal(edit.status,200)
    const records=(await get('?activity=1',cookie)).data.items
    assert.ok(records.some(item=>item.action==='project.save'&&item.accountId===user.id&&item.name==='黄白'&&item.username==='creator@example.com'))
    assert.ok(records.some(item=>item.action==='stage.save'&&item.accountId===secondUser.id))
    const saved=await readFile(join(directory,'activity.json'),'utf8')
    assert.ok(!saved.includes(credentials.password))
    assert.ok(!saved.includes('passwordHash'))
  })
  await t.test('批注以登录者创建，其他人的修改状态记录实际操作者且保留原作者', async () => {
    const data=(await get('',cookie)).data
    video={id:randomUUID(),name:'video.mp4',extension:'mp4',size:1,createdAt:new Date().toISOString()}
    data.stages.find(item=>item.id===stage.id).videos=[video]
    delete data.currentAccount
    await writeJson('workbench.json',data)
    const id=randomUUID()
    const added=await post('comments.update',{stageId:stage.id,videoId:video.id,operation:'add',id,time:5,text:'五秒这里需要调整。',author:'伪造作者',revision:0},cookie)
    assert.equal(added.status,200)
    assert.equal(added.data.items[0].accountId,user.id)
    const updated=await post('comments.update',{stageId:stage.id,videoId:video.id,operation:'status',id,resolved:true,revision:added.data.revision},secondCookie)
    assert.equal(updated.status,200)
    assert.equal(updated.data.items[0].author,user.name)
    assert.equal(updated.data.items[0].updatedBy.id,secondUser.id)
    assert.equal(updated.data.items[0].resolved,true)
    const records=(await get('?activity=1',cookie)).data.items
    assert.ok(records.some(item=>item.action==='comments.resolved'&&item.accountId===secondUser.id))
  })
  await t.test('提审人强制使用当前账号，团队登录成员无需口令即可直接终审并留档', async () => {
    delete process.env.WORKBENCH_REVIEW_CODE
    const result=await post('review.submit',{stageId:stage.id,videoId:video.id,submitter:'伪造提审人'},cookie)
    assert.equal(result.status,200)
    let review=result.data.stages.find(item=>item.id===stage.id).videos[0].review
    assert.equal(review.submitter,user.name)
    assert.equal(review.submittedBy.id,user.id)
    const decided=await post('review.decide',{stageId:stage.id,videoId:video.id,decision:'approved'},secondCookie)
    assert.equal(decided.status,200)
    review=decided.data.stages.find(item=>item.id===stage.id).videos[0].review
    assert.equal(review.decidedBy.id,secondUser.id)
  })
  await t.test('错误密码被拒绝，登录持久化，退出后旧令牌立即失效', async () => {
    assert.equal((await post('account.signIn',{...credentials,password:'wrong-password'})).status,401)
    const result=await post('account.signIn',credentials)
    assert.equal(result.status,200)
    assert.equal((await get('',result.cookie)).status,200)
    assert.equal((await post('account.signOut',{},result.cookie)).status,200)
    assert.equal((await get('',result.cookie)).status,401)
    assert.equal((await post('topics.add',{},result.cookie)).status,401)
    assert.equal((await get('',cookie)).status,200)
    const records=(await get('?activity=1&mine=1',cookie)).data.items
    assert.ok(records.every(item=>item.accountId===user.id))
    assert.ok(records.some(item=>item.action==='account.signOut'))
  })
  await t.test('拦截跨站写入，访问记录与分页参数经过校验', async () => {
    assert.equal((await post('topics.add',{},cookie,{headers:{Origin:'https://another.example'}})).status,403)
    assert.equal((await post('activity.visit',{route:'topics'},cookie)).status,200)
    assert.equal((await post('activity.visit',{route:'unknown'},cookie)).status,400)
    assert.equal((await get('?activity=1&offset=-1',cookie)).status,400)
  })
})
