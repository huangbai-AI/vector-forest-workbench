import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { syncedOwner, workflowStatus, workflowBlockers } from '../src/studio-model.js'
import { projectWorks } from '../src/studio-links.js'

const dir = await mkdtemp(join(tmpdir(),'studio-progress-'))
Object.assign(process.env, { WORKBENCH_DATA: dir, VERCEL: '0', OSS_BUCKET: '' })
test.after(() => rm(dir, { recursive: true, force: true }))
const {saveStudioCover,saveStudioStep}=await import('../studio.mjs')
const { studioProgress, studioCovers, studioTopics, studioMetrics, linkWork } = await import('../studio-progress.mjs')
const { addTopic, updateTopic } = await import('../topics.mjs')
const { updateComments } = await import('../review.mjs')
const actor = { name:'策划', id:'u' }
function fixture() {
  const project = { id:'one' }, other = { id:'two' }
  return { project, other, data:{ projects:[project,other], stages:[], members:[actor] } }
}

test('最新口播版本同步上传、批注、提审、退回、重传、通过，精剪和其他项目互不影响', async () => {
  const { project, other, data } = fixture()
  const first = { id:randomUUID(), createdAt:'2026-01-01' }
  const stage = { id:randomUUID(), projectId:project.id, kind:'口播粗剪', videos:[] }
  data.stages.push(stage)
  const status = progress => workflowStatus(project,data.stages,'aroll',progress)
  assert.equal(status(),'todo')
  stage.videos.push(first)
  assert.equal(status(),'draft')
  const input = { operation:'add', id:randomUUID(), text:'调整开场', time:2, videoId:first.id, stageId:stage.id, revision:0 }
  await updateComments(data,input,actor)
  const progress = await studioProgress(data,project)
  assert.deepEqual(progress.reviews.aroll,{id:first.id,total:1,open:1})
  assert.equal(status(progress),'changes')
  assert.deepEqual((await studioProgress(data,other)).reviews,{})
  assert.equal(workflowStatus(project,data.stages,'fine',progress),'todo')
  await updateComments(data,{ ...input, operation:'status', revision:1, resolved:true },actor)
  assert.equal(status(await studioProgress(data,project)),'draft')
  first.review = {status:'submitted'}
  assert.equal(status(progress),'review')
  first.review.status = 'changes_requested'
  assert.equal(status(),'changes')
  const newer = {id:randomUUID(),createdAt:'2026-02-01'}
  stage.videos.push(newer)
  assert.equal(status(progress),'draft')
  newer.review = {status:'approved'}
  assert.equal(status(),'done')
  assert.deepEqual(workflowBlockers(project,data.stages,'fine'),[])
})

test('同一个选题可被两个项目引用，编辑自动反映，解除与删除不串项目', async () => {
  const {project,other,data} = fixture()
  const input={title:'产品动效',url:'https://example.invalid/video/a',recommendation:'用一镜到底的产品特写切入设计细节',category:'选题'}
  const {collectedId:id}=await addTopic({...input,projectId:project.id},actor)
  const added=await addTopic({...input,projectId:other.id},actor)
  assert.equal(added.duplicate,true)
  const updated=await updateTopic({id,title:'从特写看设计'},actor)
  const topics=studioTopics(project,updated.items)
  assert.equal(topics[0].title,'从特写看设计')
  assert.equal(topics[0].count,2)
  assert.equal(workflowStatus(project,[],'topic',{topics}),'done')
  assert.equal(workflowStatus(project,[],'topic',{topics:[{category:'参考'}]}),'draft')
  assert.equal(syncedOwner(project,[],[],'topic',{topics}),actor.name)
  assert.deepEqual(workflowBlockers(project,[],'demo'),[])
  saveStudioStep(data,project,{key:'topic',confirm:true},()=>'',{topics})
  assert.equal(workflowStatus(project,[],'topic',{topics}),'done')
  const detached=await updateTopic({id,detach:true,projectId:project.id},actor)
  assert.equal(studioTopics(project,detached.items).length,0)
  assert.equal(studioTopics(other,detached.items).length,1)
  project.workflow.steps.topic.links=[input.url+'?utm_source=share']
  assert.equal(studioTopics(project,detached.items).length,1)
  detached.items[0].deletedAt='today'
  assert.equal(studioTopics(project,detached.items).length,0)
})

test('只归属明确项目或唯一飞书文档，候选文案不覆盖项目版，不替其他定稿补齐交付', () => {
  const {project,other,data:{projects}}=fixture()
  project.link='https://team.feishu.cn/docx/abcdef?from=share'
  const final={ id:'f',imageUrl:'url-1',docKey:'doc:https://team.feishu.cn/docx/abcdef',isFinal:true,createdAt:'2026-10-02' }
  const latest={ id:'l',projectId:project.id,imageUrl:'url-2',createdAt:'2026-10-03',post:'新版',titles:['候选'] }
  const covers=()=>studioCovers(projects,project,[{...latest,projectId:other.id,imageUrl:'exclude',docKey:final.docKey},latest,final])
  const status=()=>workflowStatus(project,[],'cover',{cover:covers()})
  assert.equal(covers().final.id,'f')
  assert.equal(covers().latest.imageUrl,'url-2')
  assert.equal(status(),'draft')
  Object.assign(final,{post:'定稿文案',titles:['定稿']})
  assert.equal(status(),'done')
  other.link=project.link
  assert.equal(covers().final,undefined)
  assert.equal(status(),'draft')
  saveStudioCover(project,{post:'已保存'})
  saveStudioCover(project,{titles:['新的标题'],post:'自动同步'},true)
  assert.equal(project.workflow.artifacts.post,'已保存')
  assert.equal(covers().copy.post,'自动同步')
})

test('真实后台作品按项目标识、账号和作品 ID 或唯一发布链接关联，示例和同名作品不进入复盘', () => {
  const {project,other,data}=fixture()
  const url='https://example.invalid/watch?v=1'
  project.workflow={steps:{publish:{link:url}}}
  const item={ id:'a',accountId:'main',title:'作品',views:10,url:url+'&utm_medium=social' }
  const snapshot={kind:'backend',date:'2026-11-01',accounts:[{id:'main'},{id:'second'}],contents:[
    item, item, {...item,id:'b',url:undefined}, {...item,accountId:'second',projectId:other.id}
  ]}
  const rows=()=>studioMetrics(data,project,snapshot).rows
  assert.equal(rows().length,1)
  assert.equal(rows()[0].likes,undefined)
  assert.equal(studioMetrics(data,project,{...snapshot,kind:'sample'}).rows.length,0)
  assert.equal(studioMetrics(data,other,snapshot).rows.length,1)
  other.workflow={steps:{publish:{link:url}}}
  assert.equal(rows().length,0)
  const input={accountId:'main',contentId:'b'}
  assert.throws(()=>linkWork(data,project,{...snapshot,kind:'sample'},input),{status:404})
  linkWork(data,project,snapshot,input)
  assert.throws(()=>linkWork(data,other,snapshot,input),{status:409})
  assert.equal(rows()[0].id,'b')
  assert.equal(workflowStatus(project,[],'retrospective',{metrics:{rows:rows()}}),'done')
  assert.equal(workflowStatus(project,[],'retrospective',{metrics:{rows:[{}]}}),'draft')
  assert.equal(workflowStatus(project,[],'publish',{metrics:{rows:[{published:'2026-11-01'}]}}),'done')
  assert.deepEqual(workflowBlockers(project,[],'comments'),[])
  linkWork(data,project,snapshot,{...input,detach:true})
  assert.deepEqual(rows(),[])
})

test('支持抖音、小红书、B站异构链接与短链匹配，手动换绑优先于链接匹配，老作品滑出新快照后保留历史复盘并可解绑', () => {
  const { project, other, data } = fixture()
  project.workflow = {
    steps: {
      publish: {
        links: [
          'https://www.xiaohongshu.com/discovery/item/6a87ed30000000002c0002e4?xsec_token=abc',
          'https://b23.tv/BV1xx411c7mD?share_source=copy',
          'https://v.douyin.com/iY8xYz/',
        ],
      },
    },
  }
  const snapshot = {
    kind: 'backend',
    date: '2026-12-10',
    accounts: [
      { id: 'xhs-1', platform: 'xhs', name: '黄白小红书' },
      { id: 'bili-1', platform: 'bilibili', name: '黄白B站' },
      { id: 'dy-1', platform: 'douyin', name: '黄白抖音' },
    ],
    contents: [
      { id: 'n1', accountId: 'xhs-1', title: '小红书笔记', views: 5200, url: 'https://www.xiaohongshu.com/explore/6a87ed30000000002c0002e4' },
      { id: 'v1', accountId: 'bili-1', title: 'B站教程', views: 8900, url: 'https://m.bilibili.com/video/BV1xx411c7mD/' },
      { id: 'd1', accountId: 'dy-1', title: '抖音视频', views: 14000, shareUrl: 'https://v.douyin.com/iY8xYz' },
    ],
  }
  assert.equal(studioMetrics(data, project, snapshot).rows.length, 3)

  // Rebinding a link-matched work directly to `other` gives manual binding higher priority
  assert.throws(() => linkWork(data, other, snapshot, { accountId: 'xhs-1', contentId: 'n1' }), { status: 409 })
  linkWork(data, other, snapshot, { accountId: 'xhs-1', contentId: 'n1', rebind: true })
  assert.equal(studioMetrics(data, project, snapshot).rows.length, 2)
  assert.equal(studioMetrics(data, other, snapshot).rows.length, 1)

  // Detaching a link-matched work from `project` must not immediately re-attach via publish link
  linkWork(data, project, snapshot, { accountId: 'bili-1', contentId: 'v1', detach: true })
  assert.equal(studioMetrics(data, project, snapshot).rows.length, 1)

  // Historical backup persists when a newer partial snapshot no longer includes `n1`, is visible via `projectWorks` for Analytics UI unbind/rebind, and can be rebound or detached
  const newerPartialSnapshot = { ...snapshot, date: '2026-12-20', contents: [] }
  const historicalRows = studioMetrics(data, other, newerPartialSnapshot).rows
  assert.equal(historicalRows.length, 1)
  assert.equal(historicalRows[0].id, 'n1')
  assert.equal(historicalRows[0].historical, true)

  const archivedMatches = projectWorks(data, newerPartialSnapshot)
  assert.equal(archivedMatches.length, 1)
  assert.equal(archivedMatches[0].owner, other.id)
  assert.equal(archivedMatches[0].source, 'archived')
  assert.equal(archivedMatches[0].item.archivedFromSnapshot, true)

  // Rebind archived work from `other` back to `project` even when absent from live snapshot
  linkWork(data, project, newerPartialSnapshot, { accountId: 'xhs-1', contentId: 'n1', rebind: true })
  assert.equal(studioMetrics(data, other, newerPartialSnapshot).rows.length, 0)
  assert.equal(studioMetrics(data, project, newerPartialSnapshot).rows.length, 1)

  // Detach archived work cleanly
  linkWork(data, project, newerPartialSnapshot, { accountId: 'xhs-1', contentId: 'n1', detach: true })
  assert.equal(studioMetrics(data, project, newerPartialSnapshot).rows.length, 0)
  assert.equal(projectWorks(data, newerPartialSnapshot).length, 0)
})

test('联动节点显示源负责人，返修、明确分工优先，缺失时沿用项目负责人', () => {
  const project = { id:'one', ownerId:'p' }
  const members = [{id:'p',name:'项目负责人'}, {id:'e',name:'剪辑'}, {id:'r',name:'返修'}, {id:'o',name:'运营'}]
  const video = {id:'one',uploadedBy:{name:'上传人'}}
  const stage = {kind:'口播粗剪',videos:[video]}
  const stages = [stage,{kind:'发布／发稿',ownerId:'o'}]
  const owner = (key,progress) => syncedOwner(project,stages,members,key,progress)
  assert.equal(owner('aroll'),'上传人')
  stage.ownerId='e'
  assert.equal(owner('aroll'),'剪辑')
  video.review={rework:{ownerId:'r'}}
  assert.equal(owner('aroll'),'返修')
  assert.equal(owner('fine'),'项目负责人')
  assert.equal(owner('cover',{cover:{copy:{author:'文案'}}}),'文案')
  assert.equal(owner('cover',{cover:{final:{author:'设计'},latest:{author:'候选作者'}}}),'设计')
  assert.equal(owner('publish'),'运营')
  assert.equal(owner('retrospective'),'运营')
  assert.equal(owner('topic',{topics:[{owner:'甲'},{owner:'乙'},{owner:'甲'}]}),'甲、乙')
})
