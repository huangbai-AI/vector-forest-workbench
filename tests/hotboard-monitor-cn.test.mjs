import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const cwd = fileURLToPath(new URL('../scripts/', import.meta.url))
const check = (name, source) => test(name, () => {
  execFileSync('python3', ['-B', '-c', 'import vf_monitor_cn as cn\n' + source], { cwd })
})

check('国内小号只访问平台主页，拒绝未核实的账号标识', String.raw`
job = dict(platform='bilibili', source='profile', targets=[
    dict(authorId='13', profileUrl='https://example.com/?secret'),
    dict(authorId='13'), dict(authorId='../foo'), dict(authorId='昵称'),
])
assert cn._requests(job) == [dict(aid='13', url='https://space.bilibili.com/13')]
job.update(platform='douyin', source='search', keyword='教程/?#路径')
assert cn._requests(job)[0]['url'].endswith('%2F%3F%23%E8%B7%AF%E5%BE%84?type=video')
`)

check('取整、缺数与精确 0 分开，显示到天的作品不补发布时间', String.raw`
now = cn.datetime(2027, 1, 2, 19, 30, tzinfo=cn.SH)
assert cn._number('0') == (0, 'exact')
assert cn._number('15.4万') == (154000, 'rounded')
assert cn._number('999+') == (999, 'rounded')
assert cn._number('私密') == (None, 'missing')
raw = dict(aid='123', name='作者', fans='1,234,567', pid='BV1HJpN65EUi',
           title='标题 #AI教程', likes='0', views='3.4万', published='· 2026年10月7日')
row = cn._row('bilibili', raw, now)
assert row['precision']=='exact' and row['followers']==1234567
assert row['topics']==['AI教程'] and row['publishedDay']=='2026-10-07' and 'publishedAt' not in row
assert row['likes']==0 and row['likesPrecision']=='exact' and row['viewsPrecision']=='rounded'
assert row['comments'] is None and row['commentsPrecision']=='missing'
assert cn._published('3小时前', now)=={}
assert cn._published('发布时间：2026-10-07 13:15', now)=={'publishedAt':'2026-10-07T13:15:00+08:00'}
assert cn._row('douyin', dict(aid='昵称', name='作者', fans='1.2万'), now) is None
`)

check('未绑定或要求验证时不尝试采集，不回退其他浏览器', String.raw`
from unittest.mock import patch
from tempfile import TemporaryDirectory
with TemporaryDirectory() as tmp, patch.object(cn.Path, 'home', return_value=cn.Path(tmp)), patch.object(cn, '_run') as run:
    root = cn.Path(tmp)
    (root/'.vf-macmini-worker.json').touch()
    (root/'.vf-macmini-browser.lock').touch()
    (root/'.vf-xhs-accounts-state.json').write_text('{"slots":{"default":{"status":"ok"},"xhs-backup":{"status":"blocked"}}}')
    state = root/'.vf-platform-accounts-state.json'
    state.write_text('{"douyin":{"status":"ok"},"bilibili":{"slot":"default","accountNameSlot":"default","accountNamesBySlot":{"default":"采集号"},"status":"pending_verify"}}')
    for p in cn.SITES:
        assert cn.collect(dict(platform=p, source='search', keyword='教程'))['blocked']
    run.assert_not_called()
`)

check('B站只按最近七个北京时间自然日最多播放搜索，关键词不能篡改参数', String.raw`
from urllib.parse import urlsplit, parse_qs
now=cn.datetime(2027,1,2,17,22,tzinfo=cn.SH)
keyword='AI教程&order=pubdate 100%'
request=cn._requests(dict(platform='bilibili',source='search',keyword=keyword), now)[0]
query=parse_qs(urlsplit(request['url']).query)
assert query['order']==['click'] and query['keyword']==[keyword]
assert int(query['pubtime_begin_s'][0])==int(cn.datetime(2026,12,27,tzinfo=cn.SH).timestamp())
assert int(query['pubtime_end_s'][0])==int(now.timestamp())
`)

check('搜索剔除跨年超期作品，未知和取整保留精度，按抖音赞数或B站播放重排', String.raw`
now=cn.datetime(2027,1,2,17,22,tzinfo=cn.SH)
raw=[dict(pid=str(123456789012345+i),title=str(i),published=d,likes=v,views=w)
     for i,(d,v,w) in enumerate([('3小时前','5','600'),('12-26','3万','1亿'),('2026-12-27','1万','10'),
                               ('7天前','500','100'),('','隐藏','1'),('2周前','300','500')])]
rows=cn._week_rows('douyin',raw,now)
assert [r['title'] for r in rows]==['2','0','4']
assert rows[0]['likesPrecision']=='rounded' and rows[2]['likes'] is None
assert rows[1]['publishedDay']=='2027-01-02' and 'publishedAt' not in rows[1]
assert 'publishedDay' not in rows[2]
for i,r in enumerate(raw):r['pid']='BV1HJpN65EU'+str(i)
rows=cn._week_rows('bilibili',raw,now)
assert [r['title'] for r in rows]==['0','2','4']
assert not cn._published('12-29',now)
assert cn._published('12-29',now,True)=={'publishedDay':'2026-12-29'}
`)

check('旧版无 status 绑定仍须与独立白名单和实时身份一致，拒绝其他登录', String.raw`
from unittest.mock import patch
from types import SimpleNamespace
from tempfile import TemporaryDirectory
import vf_monitor_global
with TemporaryDirectory() as tmp, patch.object(cn.Path, 'home', return_value=cn.Path(tmp)), patch.dict(cn.os.environ, {}, clear=True):
    root=cn.Path(tmp)
    (root/'.vf-macmini-worker.json').touch()
    state=root/'.vf-platform-accounts-state.json'
    account=dict(slot='default', accountNameSlot='default',accountName='测试小号', accountNamesBySlot={'default':'测试小号'})
    state.write_text(cn.json.dumps({'douyin':account}))
    worker=SimpleNamespace(_probe_single_account_nickname=lambda *a,**k:'测试小号')
    with patch.object(cn.importlib,'import_module',return_value=worker):
        assert cn._account('douyin',verify=True) is None
        cn.os.environ['VF_MONITOR_DOUYIN_ACCOUNT']='测试小号'
        assert cn._account('douyin',verify=True)=='default'
        worker._probe_single_account_nickname=lambda *a,**k:'其他账号'
        assert cn._account('douyin',verify=True) is None
        state.write_text(cn.json.dumps({'douyin':dict(account,status='pending_verify')}))
        assert cn._account('douyin') is None
`)

test('模拟站内筛选面板，条件未生效和登录墙均禁止当作采集成功', async () => {
  const { default: assert } = await import('node:assert/strict')
  const script = execFileSync('python3', ['-B','-c','import vf_monitor_cn;print(vf_monitor_cn._SCRIPT)'], {cwd,encoding:'utf8'})
  const AsyncFunction = Object.getPrototypeOf(async function(){}).constructor
  const simulate = new AsyncFunction('cfg','createTaskSpace','console','setTimeout',script)
  for(const platform of ['douyin','xiaohongshu']){
    for(const state of ['ok','unconfirmed','blocked']){
      let result
      const picks=[]
      const page={
        goto:async()=>{},waitForFunction:async()=>{},
        mouse:{move:async()=>{}, click:async(x,y,{label})=>picks.push(label)},
        evaluate:async(_,args)=>{
          if(args.platform)return {rows:[{pid:'test',title:'works'}]}
          if(state==='blocked')return {blocked:true}
          return {x:1,y:1,selected:state==='ok'&&picks.includes('作品筛选 '+args.label),style:'same'}
        }
      }
      await simulate({platform,pages:[{url:'https://example.test/'}]},async()=>({page:()=>page}),
        {log:s=>{result=JSON.parse(s.slice(5))}},cb=>cb())
      const expected=state==='blocked'?[]:platform==='xiaohongshu'?['作品筛选 视频']:[]
      if(state==='ok'||(platform==='douyin'&&state==='unconfirmed'))expected.push('作品筛选 最多点赞','作品筛选 一周内')
      assert.deepEqual(picks,expected)
      assert.equal(result.rows.length,state==='ok'?1:0)
      if(state==='blocked')assert.equal(result.blocked,true)
      if(state==='unconfirmed')assert.match(result.error,/未确认一周内/)
    }
  }
})

check('已有浏览器任务运行时不领取监测任务，不消耗关键词轮次', String.raw`
import importlib, os, tempfile
from unittest.mock import Mock
w = importlib.import_module('vf-macmini-worker')
with tempfile.TemporaryDirectory() as d:
    os.environ['VF_BROWSER_LOCK_FILE'] = d + '/monitor.lock'
    w._ACTIVE_WORKER_ID = 'macmini'
    w.post_workbench = Mock(return_value={'job':None})
    with w.browser_operation_lock(blocking=False) as available:
        assert available and not w.run_monitor_once('', '')
    w.post_workbench.assert_not_called()
    assert not w.run_monitor_once('', '')
    assert w.post_workbench.call_count == 1
`)

test('小红书同词搜索重写路径后明选视频，一周内和最多赞生效才接收结果', async () => {
  const {default:assert}=await import('node:assert/strict')
  const script=execFileSync('python3',['-B','-c','import vf_monitor_cn;print(vf_monitor_cn._SCRIPT)'],{cwd,encoding:'utf8'})
  const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor
  const simulate=new AsyncFunction('cfg','createTaskSpace','console','setTimeout','document','location','getComputedStyle',script)
  for(const mode of ['redirect','wrongWord','foreign','noFilter','wrongTab','detail','login','lateSwitch']){
    const url='https://www.xiaohongshu.com/search_result?keyword=AI视频教程&type=51&sort=popularity_descending'
    const location=new URL(url)
    location.pathname='/search_result/'
    if(mode==='wrongWord')location.searchParams.set('keyword','其他')
    if(mode==='foreign')location.hostname='example.test'
    const picked=[]
    function el(innerText,channel=false){
      return {innerText,children:[],getClientRects:()=>[{}],getBoundingClientRect:()=>({x:0,y:0,width:20,height:20}),
        getAttribute:()=>null,get className(){return (channel?'channel ':'')+(picked.includes(innerText)?'active':'')},
        classList:{contains:cls=>cls==='active'&&picked.includes(innerText)}}
    }
    const filter=el('筛选'),video=el('视频',true),sort=el('最多点赞'),week=el('一周内')
    const note={querySelector:sel=>sel.includes('/explore/')?{pathname:'/search_result/'+'c'.repeat(24)}
      :sel.includes('/user/profile/')?{pathname:'/user/profile/'+'d'.repeat(24),innerText:'作者'}
      :el(sel==='.title'?'测试标题':sel.includes('.time')?'今天':'45')}
    const document={body:el(''),title:mode==='login'?'安全验证':'',querySelectorAll(selector){
      if(selector==='.channel')return [video]
      if(selector==='.filter')return mode==='noFilter'?[]:[filter]
      if(selector==='#noteContainer')return mode==='detail'?[el('详情')]:[]
      if(selector==='section.note-item')return [note]
      if(selector==='div,span,button,li')return [filter,sort,week]
      return []
    }}
    const page={goto:async()=>{},waitForFunction:async()=>{},evaluate:async(fn,args)=>{
      if(mode==='lateSwitch'&&args.platform)location.searchParams.set('keyword','其他')
      return fn(args)
    },mouse:{move:async()=>{},click:async(x,y,{label})=>{
      if(mode!=='wrongTab')picked.push(label.split(' ')[1])
    }}}
    let result
    await simulate({platform:'xiaohongshu',pages:[{url}],limit:10},async()=>({page:()=>page}),
      {log:s=>{result=JSON.parse(s.slice(5))}},cb=>cb(),document,location,()=>({visibility:'visible'}))
    if(mode==='redirect'){
      assert.deepEqual(picked,['视频','最多点赞','一周内'])
      assert.equal(result.rows[0].pid,'c'.repeat(24))
      assert.equal(result.rows[0].likes,'45')
    }else assert.deepEqual(result.rows,[],mode)
    if(mode==='login'||mode==='foreign')assert.equal(result.blocked,true)
  }
})
