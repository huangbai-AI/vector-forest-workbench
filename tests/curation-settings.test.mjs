import test from 'node:test'
import assert from 'node:assert/strict'
import {allocate,DEFAULT_AI_CURATION as defaults,editAmount,inspirationLimit,strategyError} from '../src/curation-settings.js'

test('按编辑前比例调整总数，四舍五入后余量归黑马',()=>{
  for(const [total,hot] of [[1,1],[5,4],[20,14],[50,35]]){
    assert.deepEqual(allocate(defaults,'keepPerRun',total),
      {keepPerRun:total,hotSlots:hot,darkHorseSlots:total-hot})
  }
})

test('高热和黑马可分配全部名额或零名额',()=>{
  for(const key of ['hotSlots','darkHorseSlots']){
    for(let n=0;n<=defaults.keepPerRun;n++){
      const result=allocate(defaults,key,n)
      assert.equal(result[key],n)
      assert.equal(result.hotSlots+result.darkHorseSlots,defaults.keepPerRun)
    }
  }
})

test('其他灵感取占比和条数中更低的上限',()=>{
  assert.equal(inspirationLimit({...defaults,keepPerRun:19}),2)
  assert.equal(inspirationLimit({...defaults,keepPerRun:9}),1)
  assert.equal(inspirationLimit({...defaults,otherInspirationMaxPercent:0}),0)
})

test('空白模型和手册指向对应栏目，默认值可用',()=>{
  assert.equal(strategyError(defaults),null)
  assert.equal(strategyError({...defaults,model:'  '}).section,'model')
  assert.equal(strategyError({...defaults,profilePrompt:'  '}).section,'manual')
})

test('已改过评分时，六个数字框中的错误原文都必须阻止保存',()=>{
  for(const [key,bad,good] of [
    ['keepPerRun','0','20'],['keepPerRun','99','50'],['keepPerRun','','1'],
    ['hotSlots','11','0'],['darkHorseSlots','-1','10'],
    ['otherInspirationMaxPercent','101','100'],['maxOtherInspiration','1.5','3'],
    ['dealWindowDays','3','7'],
  ]){
    const draft={...defaults,minMatchScore:4,...editAmount(defaults,key,bad)}
    assert.equal(draft.invalidAmounts[key],bad)
    assert.deepEqual(strategyError(draft),{section:key==='dealWindowDays'?'deals':'ranking',field:key})
    const fixed={...draft,...editAmount(draft,key,good)}
    assert.equal(strategyError(fixed),null)
    assert.equal(fixed[key],Number(good))
    assert.equal(fixed.minMatchScore,4)
  }
})

test('跨栏修改逐个处理错误，逐位输入总数保持原始比例',()=>{
  let d={...defaults,...editAmount(defaults,'dealWindowDays','3')}
  d={...d,...editAmount(d,'keepPerRun','')}
  assert.equal(strategyError(d).field,'keepPerRun')
  const start=d
  for(const raw of ['2','20'])d={...d,...editAmount(d,'keepPerRun',raw,start)}
  assert.deepEqual([d.hotSlots,d.darkHorseSlots],[14,6])
  assert.equal(strategyError(d).field,'dealWindowDays')
  assert.equal(strategyError({...d,linkActiveDeals:false}),null)
  assert.equal(strategyError({...d,...editAmount(d,'dealWindowDays','30')}),null)
})

test('真实存储交替保存选品和任务，单独的收藏任务仅限小红书/抖音且默认0赞，历史YouTube旧规则读取兼容，一次性任务不进周期调度',async t=>{
  const {mkdtemp,rm}=await import('node:fs/promises')
  const {join}=await import('node:path')
  const {tmpdir}=await import('node:os')
  const dir=await mkdtemp(join(tmpdir(),'vf-settings-'))
  process.env.WORKBENCH_DATA=dir
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const {
    enqueueWorkerTask,
    isRecurringScheduledRule,
    readWeeklyHotConfig,
    saveWeeklyHotConfig,
    workerHeartbeat,
  }=await import('../ops-monitor.mjs')
  const {writeJson}=await import('../storage.mjs')
  const actor={id:'test-admin',name:'测试管理员'}
  const initial=await readWeeklyHotConfig()
  const task={
    id:'rule-fav-new',
    mode:'favorites',
    enabled:true,
    platforms:['xiaohongshu','douyin'],
    keywords:[],
    name:'收藏同步',
    overseas:{publishWindow:'30d',skipThemeFilter:true,clearCache:true},
  }
  const a=await saveWeeklyHotConfig({rules:[task],heartbeatIntervalMinutes:111,heartbeatJitterMinutes:18},actor)
  assert.deepEqual(a.keywords,[])
  assert.deepEqual(a.rules[0].platforms,['xiaohongshu','douyin'])
  assert.equal(a.rules[0].thresholds.minLikes.xiaohongshu,0)
  assert.equal(a.rules[0].thresholds.minLikes.douyin,0)
  assert.equal(a.rules[0].overseas.publishWindow,'30d')
  assert.equal(a.rules[0].overseas.clearCache,true)

  const b=await saveWeeklyHotConfig({aiCuration:{...defaults,keepPerRun:20,hotSlots:14,darkHorseSlots:6,profilePrompt:'独立设置测试'}},actor)
  assert.deepEqual(b.rules,a.rules)
  assert.equal(b.heartbeatIntervalMinutes,111)
  assert.equal(b.heartbeatJitterMinutes,18)
  await assert.rejects(saveWeeklyHotConfig({aiCuration:{keepPerRun:0}},actor))

  // 一次性任务（scheduleMode: 'once'）不参与周期定时调度，但可按 ruleId 立即派发入队一次
  const onceRule={
    id:'rule-once-fav',
    name:'一次性收藏补抓',
    mode:'favorites',
    scheduleMode:'once',
    enabled:false,
    platforms:['xiaohongshu','douyin'],
    overseas:{publishWindow:'all',skipThemeFilter:false},
  }
  const withOnce=await saveWeeklyHotConfig({rules:[{...a.rules[0],enabled:false},onceRule]},actor)
  assert.equal(withOnce.enabled,false,'仅存暂停规则与一次性任务时全局定时开关应为 false')
  assert.equal(withOnce.rules[1].scheduleMode,'once')
  assert.equal(isRecurringScheduledRule(withOnce.rules[1]),false)

  const hb=await workerHeartbeat({workerId:'macmini',state:'idle',claimNext:false})
  assert.equal(hb.config.enabled,false)
  assert.equal(hb.config.rules.some(r=>r.id==='rule-once-fav'),false,'心跳下发给定时调度器的规则不应包含 once 任务')

  const enqOnce=await enqueueWorkerTask({ruleId:'rule-once-fav'},actor)
  assert.equal(enqOnce.ok,true)
  assert.equal(enqOnce.task.kind,'favorite_sync')
  assert.deepEqual(enqOnce.task.platforms,['xiaohongshu','douyin'])
  assert.equal(enqOnce.task.overseas.publishWindow,'all')
  assert.equal(enqOnce.task.overseas.noDateLimit,true)
  assert.equal(enqOnce.task.overseas.sinceDate,'')

  // 历史磁盘已存 youtube 的旧 favorites 规则读取与并存不报错
  await writeJson('weekly-hot-config.json',{
    ...withOnce,
    rules:[
      ...withOnce.rules,
      {id:'legacy-yt-fav',name:'历史YouTube收藏',mode:'favorites',enabled:true,platforms:['youtube']},
    ],
  })
  const result=await readWeeklyHotConfig()
  assert.deepEqual(result.aiCuration,b.aiCuration)
  assert.equal(result.aiCuration.profilePrompt,'独立设置测试')
  assert.equal(result.rules[0].enabled,false)
  assert.deepEqual(result.rules.find(r=>r.id==='legacy-yt-fav')?.platforms,['youtube'])
  assert.equal(result.heartbeatIntervalMinutes,111)
  assert.equal(result.heartbeatJitterMinutes,18)
})
