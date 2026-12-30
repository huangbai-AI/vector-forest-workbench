import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { workflowGroups, workflowBlockers } from '../src/studio-model.js'
import { documentPart, writingRows } from '../src/studio-writing.js'

const dir = await mkdtemp(join(tmpdir(),'studio-'))
Object.assign(process.env, { WORKBENCH_DATA:dir, VERCEL:'0', FEISHU_APP_ID:'test', FEISHU_APP_SECRET:'test' })
const { saveStudioStep, saveStudioCover } = await import('../studio.mjs')
const { writePrompt, writingXml, syncWriting, scriptFromDocument } = await import('../studio-writing.mjs')
const { writeJson, readJson } = await import('../storage.mjs')
const { planForChange, runPlan, readPlans } = await import('../project-plans.mjs')
const { checkedFiles } = await import('../studio-files.mjs')
const { topicSearch } = await import('../studio-topics.mjs')
test.after(() => rm(dir,{recursive:true,force:true}))

const docUrl = 'https://team.feishu.cn/wiki/abcdefghijk'
const sample = '开头｜完成一次手势拉花｜成品特写\n开头｜我用手机做到了。｜展示手机\n教学｜首先打开网页｜屏幕录制'
const content = '背景\n咖啡制作\n视频大纲\n大纲正文一\n视频脚本\n初稿内容\n视频脚本草稿\n' + sample + '\n封面\n封面内容'
function feishu(t, request) {
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.ok(url.startsWith('https://open.feishu.cn/open-apis/'))
    if (url.includes('/auth/')) return Response.json({ code:0, tenant_access_token:'tok' })
    if (url.includes('/wiki/')) return Response.json({ code:0, data:{node:{obj_type:'docx',obj_token:'abcdefghi'}} })
    if (url.includes('/docs_ai/')) return request(url,init)
    return Response.json({code:0,data:{document:{title:'合作项目'},content}})
  })
}

test('11 个交付步骤，选题与 Demo 支持仅凭附件交付，旧工作稿保留', () => {
  assert.deepEqual(workflowGroups.map(g=>g.items.length),[4,4,3])
  const project = {id:'p',workflow:{steps:{collect:{text:'旧稿',ownerId:'old'}}}}
  const data = {stages:[{projectId:'p',kind:'选题'}],members:[]}
  for (const key of ['topic','demo']) saveStudioStep(data,project,{key,files:[{id:'file'}],confirm:true},()=>'')
  assert.equal(project.workflow.steps.collect.text,'旧稿')
  assert.equal(data.stages[0].status,'已完成')
  assert.deepEqual(workflowBlockers(project,[],'outline'),[])
  saveStudioStep(data,project,{key:'demo',files:[]},()=>'')
  assert.deepEqual(workflowBlockers(project,[],'outline'),['demo'])
  assert.deepEqual(workflowBlockers(project,[],'publish'),['fine','cover'])
})

test('附件只认可上传者的原始记录，拒绝跨项目及伪造名称', async () => {
  const id='b8b53921-0ce9-4aa2-beb2-c731708a2690'
  const file={id,name:'演示.zip',size:89}
  await writeJson('studio-files/'+id+'.json',{projectId:'p',key:'demo',by:'a',file})
  const files=[{id,name:'改名.exe'}]
  assert.deepEqual(await checkedFiles({id:'p'},'demo',files,{id:'a'}),[file])
  await assert.rejects(checkedFiles({id:'q'},'demo',files,{id:'a'}),{status:403})
  await assert.rejects(checkedFiles({id:'p'},'topic',files,{id:'a'}),{status:403})
  await assert.rejects(checkedFiles({id:'p'},'demo',files,{id:'b'}),{status:403})
})

test('手动同步复用同一份飞书项目链接，选题和封面独立，优先最新脚本',async t=>{
  feishu(t)
  const project={id:'p',name:'咖啡项目',link:docUrl,workflow:{steps:{script:{text:'原有工作稿'}}}}
  for (const key of ['brief','script']) await runPlan(project,planForChange(project,key,'uid',true),'uid',true)
  const plans=await readPlans(project)
  assert.equal(plans.script.kind,'cover')
  assert.equal(plans.brief.kind,'topics')
  assert.equal(plans.script.script,sample)
  assert.equal(project.workflow.steps.script.text,'原有工作稿')
  assert.equal(documentPart(content,'outline'),'大纲正文一')
  assert.equal(scriptFromDocument({text:'视频大纲\n画面：这里有大纲没有脚本'}),'')
})

test('相似选题使用真实卡片，排除原视频和已删除记录，不新增收录',async()=>{
  const url='https://example.invalid/coffee'
  await writeJson('topics.json',{items:[
    {id:'src',url,title:'手机拉花'}, {id:'match',url:url+'1',title:'拉花小游戏'},
    {id:'gone',url:url+'2',title:'手机拉花',deletedAt:'2026-12-14'},
  ]})
  const result=await topicSearch({name:'新一期'},{link:url,ai:true,local:true})
  assert.deepEqual(result.matches.map(i=>i.id),['match'])
  assert.match(result.prompt,/手机拉花/)
})

test('黄白写稿先读文档，大纲未确认不能生成脚本，确认后传完整大纲',async t=>{
  feishu(t)
  const outline={status:'draft',text:'大纲重点'.repeat(1400)}
  const project={name:'咖啡',link:docUrl,workflow:{steps:{outline,demo:{text:'实际测试'}}}}
  const input={local:true,key:'script'}
  await assert.rejects(writePrompt(project,[],input),{status:422})
  outline.status='done'
  const {system,prompt}=await writePrompt(project,[],input)
  assert.match(system,/黄白写稿风格指南/)
  assert.match(system,/逐句细化/)
  assert.equal(JSON.parse(prompt).已确认大纲,outline.text)
  assert.equal(JSON.parse(prompt).项目文档,content)
  const result=await writePrompt(project,[],{...input,key:'outline'})
  assert.equal(JSON.parse(result.prompt).Demo实测,'实际测试')
  assert.match(result.system,/只起草视频大纲/)
})

test('飞书三列表格合并同阶段，防止写入模型返回的标签，仅追加一次并回读',async t=>{
  assert.equal(writingRows(sample).length,3)
  assert.match(writingXml(sample),/rowspan="2"/)
  assert.match(writingXml('标题｜<img>｜&'),/&lt;img&gt;/)
  const project={link:docUrl,workflow:{steps:{script:{text:sample,updatedAt:'now'}}}}
  const input={projectLink:docUrl,key:'script',updatedAt:'now'}
  let xml='<h1>背景</h1><p>合作说明</p>'
  let puts=0, reads=0
  feishu(t,(url,init)=>{
    if(init.method==='PUT'){
      const body=JSON.parse(init.body)
      assert.equal(body.command,'block_insert_after')
      assert.equal(body.revision_id,18)
      xml+=body.content
      puts++
    } else reads++
    return Response.json({code:0,data:{document:{content:xml,revision_id:18}}})
  })
  await syncWriting(project,input)
  await syncWriting(project,input)
  assert.equal(puts,1)
  assert.equal(reads,3)
  assert.ok(xml.startsWith('<h1>背景</h1><p>合作说明</p>'))
  await assert.rejects(syncWriting(project,{...input,updatedAt:'old'}),{status:409})
})

test('飞书没有写权限时保留工作稿，不能返回已同步',async t=>{
  const project={link:docUrl,workflow:{steps:{outline:{text:sample,updatedAt:'now'}}}}
  feishu(t,(url,init)=> init.method==='PUT'?Response.json({code:1,msg:'permission denied'},{status:403}):
    Response.json({code:0,data:{document:{content:'<p>原文</p>',revision_id:42}}}))
  await assert.rejects(syncWriting(project,{key:'outline',projectLink:docUrl,updatedAt:'now'}),{status:403})
  assert.equal(project.workflow.steps.outline.text,sample)
})

test('步骤确认人随项目保存，修改、跳过或更换封面后清除，不影响回传记录', async () => {
  const project = { id: 'p', workflow: { steps: {}, returns: [{ id: 'r1' }] } }
  const data = { stages: [], members: [] }
  const confirm = key => saveStudioStep(data, project, { key, text: '工作稿', confirm: true, confirmedBy: '伪造' }, () => '', null, '小王')
  confirm('demo')
  await writeJson('studio-confirm.json', project)
  const saved = (await readJson('studio-confirm.json')).data
  assert.equal(saved.workflow.steps.demo.confirmedBy, '小王')
  assert.equal(saved.workflow.returns[0].id, 'r1')
  saveStudioStep(data, project, { key: 'demo', text: '第二版' }, () => '')
  assert.equal(project.workflow.steps.demo.confirmedBy, undefined)
  confirm('demo')
  saveStudioStep(data, project, { key: 'demo', skip: true }, () => '')
  assert.equal(project.workflow.steps.demo.confirmedBy, undefined)
  project.workflow.steps.script = { status: 'done' }
  confirm('cover')
  saveStudioCover(project, { coverImageUrl: '/api/workbench?coverImage=b8b53921-0ce9-4aa2-beb2-c731708a2690.png' })
  assert.equal(project.workflow.steps.cover.confirmedBy, undefined)
})
