import { selfReview, sendFinal } from './self-review-fixture.mjs'
import './team-fixture.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

test('个人登录、操作归属与服务端权限', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-accounts-'))
  process.env.VF_OPS_ADMIN_EMAILS = 'member1@example.org'
  process.env.WORKBENCH_DATA = directory
  const { api, runMediaCleanup } = await import('../server.mjs')
  const { writeJson } = await import('../storage.mjs')
  const { kvReadRaw } = await import('../db.mjs')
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
  const credentials = {email:'creator@example.com',name:'成员甲',password:'correct-horse-2026'}
  let teamCookie, cookie, user, secondCookie, secondUser, project, stage, video

  await t.test('访客不能读取团队数据或直接调用修改与上传接口', async () => {
    assert.equal((await get('')).status,401)
    assert.equal((await get('?topics=1')).status,401)
    assert.equal((await get('?activity=1')).status,401)
    assert.deepEqual((await get('?account=1')).data,{user:null})
    for (const action of ['topics.add','project.save','project.delete','stage.save','comments.update','review.submit','content.assist','video.begin']) assert.equal((await post(action)).status,401)
    const upload=await fetch(endpoint+'?upload=1',{method:'PUT',body:'video'})
    assert.equal(upload.status,401)
    const cover=await fetch(endpoint+'?cover=1',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})
    assert.equal(cover.status,401)
  })
  await t.test('四位成员直接用邮箱和默认密码登录，重复登录不重建账号', async () => {
    const members = [
      ['member1@example.org','成员甲'], ['member2@example.org','成员乙'],
      ['member3@example.org','成员丙'], ['member4@example.org','成员丁'],
    ]
    for (const [email,name] of members) {
      const result = await post('account.signIn',{email,password:'member-test-pass',name:'伪造姓名'})
      assert.equal(result.status,200)
      assert.equal(result.data.user.name,name)
      assert.equal(result.data.user.username,email)
      assert.equal((await get('',result.cookie)).status,200)
    }
    const before=JSON.parse(kvReadRaw('accounts.json', directory).payload)
    const again=await post('account.signIn',{email:' MEMBER1@EXAMPLE.ORG ',password:'member-test-pass'})
    assert.equal(again.status,200)
    teamCookie = again.cookie
    const after=JSON.parse(kvReadRaw('accounts.json', directory).payload)
    assert.deepEqual(after.users,before.users)
    assert.ok(!JSON.stringify(after).includes('member-test-pass'))
    assert.equal((await post('account.signIn',{email:members[0][0],password:'wrong-password'})).status,401)
    assert.equal((await post('account.register',{email:'invalid',name:'新成员',password:'member-test-pass'})).status,400)
  })
  await t.test('注册后建立会话和团队成员，密码与令牌不以明文保存', async () => {
    const result=await post('account.register',credentials)
    assert.equal(result.status,200)
    cookie=result.cookie; user=result.data.user
    assert.equal(user.name,'成员甲')
    assert.match(result.headers.get('set-cookie'),/HttpOnly/)
    assert.match(result.headers.get('set-cookie'),/SameSite=Strict/)
    assert.deepEqual(Object.keys(user).sort(),['id','isSuperAdmin','name','roleId','roleName','username','visibleModules'])
    const saved=kvReadRaw('accounts.json', directory).payload + (await readFile(join(directory,'workbench.sqlite'),'utf8').catch(()=>''))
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
    for (const viewer of [cookie, secondCookie]) {
      const shared = (await get('?topics=1',viewer)).data.items[0].recommendations[0]
      assert.equal(shared.author,user.name)
      assert.equal(shared.username,undefined)
    }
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
    assert.ok(records.some(item=>item.action==='project.save'&&item.accountId===user.id&&item.name==='成员甲'&&item.username==='creator@example.com'))
    assert.ok(records.every(item=>item.accountId===user.id))
    assert.ok((await get('?activity=1',secondCookie)).data.items.some(item=>item.action==='stage.save'&&item.accountId===secondUser.id))
    assert.deepEqual(edit.data.members.find(item=>item.id===user.id),{id:user.id,name:user.name})
    const saved=kvReadRaw('activity.json', directory).payload
    assert.ok(!saved.includes(credentials.password))
    assert.ok(!saved.includes('passwordHash'))
  })
  await t.test('批注以登录者创建，其他人的修改状态记录实际操作者且保留原作者', async () => {
    const data=(await get('',cookie)).data
    video={id:randomUUID(),name:'video.mp4',extension:'mp4',size:1,createdAt:new Date().toISOString()}
    data.stages.find(item=>item.id===stage.id).videos=[video]
    delete data.projects[0].canDelete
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
    assert.equal(updated.data.items[0].username,undefined)
    const records=(await get('?activity=1',secondCookie)).data.items
    assert.ok(records.some(item=>item.action==='comments.resolved'&&item.accountId===secondUser.id))
  })
  await t.test('提审人强制使用当前账号，普通同事不能代表作者提审、撤回或终审', async () => {
    delete process.env.WORKBENCH_REVIEW_CODE
    const target = {stageId:stage.id, videoId:video.id}
    assert.equal((await post('review.self',{...target,round:1,note:'代填'},secondCookie)).status,403)
    assert.equal((await post('review.submit',target,cookie)).status,422)
    await selfReview(post,stage.id,video.id,cookie)
    const result=await post('review.submit',{stageId:stage.id,videoId:video.id,submitter:'伪造提审人'},cookie)
    assert.equal(result.status,200)
    let review=result.data.stages.find(item=>item.id===stage.id).videos[0].review
    assert.equal(review.submitter,user.name)
    assert.equal(review.submittedBy.id,user.id)
    assert.equal((await post('review.withdraw',target,secondCookie)).status,403)
    assert.equal((await post('review.final',target,secondCookie)).status,403)
    await sendFinal(post,stage.id,video.id,cookie)
    assert.equal((await post('review.decide',{...target,decision:'approved'},secondCookie)).status,403)
    assert.equal((await post('review.decide',{...target,decision:'approved'},teamCookie)).status,200)
  })
  await t.test('只有创建人可删除新项目，变更负责人不转移权限，项目与节点一同归档', async () => {
    const before = (await get('', cookie)).data
    const edit = await post('project.save', { ...project, ownerId:secondUser.id, createdById:secondUser.id }, secondCookie,
      { body:{ id:project.id, revision:before.revision } })
    assert.equal(edit.data.projects[0].createdById, user.id)
    assert.equal(edit.data.projects[0].canDelete, false)
    const input = { name:project.name, createdById:secondUser.id, canDelete:true }
    const body = { id:project.id, revision:edit.data.revision }
    for (const other of [secondCookie, teamCookie]) {
      assert.equal((await post('project.delete', input, other, {body})).status, 403)
    }
    assert.equal((await post('project.delete', input, cookie, {body:{ ...body, revision:before.revision }})).status, 409)
    assert.equal((await post('project.delete', {name:'另一个项目'}, cookie, {body})).status, 409)
    const persisted = JSON.parse(kvReadRaw('workbench.json', directory).payload)
    const removed = await post('project.delete', input, cookie, {body})
    assert.equal(removed.status, 200)
    assert.equal(removed.data.revision, body.revision + 1)
    assert.deepEqual(removed.data.projects, [])
    assert.deepEqual(removed.data.stages, [])
    assert.ok(!('deletedProjects' in removed.data))
    assert.ok(!('deletedProjects' in (await get('', teamCookie)).data))
    const saved = JSON.parse(kvReadRaw('workbench.json', directory).payload)
    const archive = saved.deletedProjects[0]
    assert.equal(archive.deletedById, user.id)
    assert.equal(archive.project.id, project.id)
    assert.deepEqual(archive.stages, persisted.stages)
    const due = Date.parse(archive.stages.find(item => item.id === stage.id).videos[0].cleanupAt)
    assert.equal((await runMediaCleanup(due - 1)).reviewCleaned, 0)
    assert.equal((await runMediaCleanup(due)).reviewCleaned, 1)
    assert.ok((await get('?activity=1',cookie)).data.items.some(row =>
      row.label === '删除项目' && row.target === project.name && row.accountId === user.id))
    assert.equal((await post('project.delete', input, cookie, {body:{...body, revision:(await get('', cookie)).data.revision}})).status, 404)
  })
  await t.test('旧项目仅预设团队账号可删，不影响其他项目及排期', async () => {
    const data = JSON.parse(kvReadRaw('workbench.json', directory).payload)
    data.projects.push({ id:'old', name:'旧项目', ownerId:user.id }, {id:'other', name:'其他项目'})
    data.stages.push({ id:'step', projectId:'other' })
    await writeJson('workbench.json', data)
    const body = {id:'old', revision:data.revision}
    const input = {name:'旧项目'}
    assert.equal((await post('project.delete', input, cookie, {body})).status, 403)
    assert.equal((await get('', teamCookie)).data.projects[0].canDelete, true)
    const removed = await post('project.delete', input, teamCookie, {body})
    assert.equal(removed.status, 200)
    assert.deepEqual(removed.data.projects.map(p => p.id), ['other'])
    assert.deepEqual(removed.data.stages, data.stages)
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
