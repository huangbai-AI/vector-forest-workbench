import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const cwd = fileURLToPath(new URL('../scripts/', import.meta.url))
const check = (name, code) => test(name, () => {
  const prelude = 'import json, vf_monitor_global as mon\nfrom unittest.mock import patch\n'
  execFileSync('python3', ['-B', '-c', prelude + code], { cwd })
})

check('海外监测仅访问本平台作者主页，换名后编号不符不串号', String.raw`
with patch.object(mon, '_browser') as browser:
    for url in ('https://x.com.evil.test/user', 'https://x.com@evil.test/user', 'https://x.com/login', 'https://x.com/user?key=private'):
        result=mon.collect(dict(platform='x',source='profile',targets=[dict(profileUrl=url)]))
        assert not result['rows'] and result['error']
    browser.assert_not_called()
    browser.return_value=[dict(author='同名',authorId='234',profileUrl='https://x.com/user',followers='25')]
    result=mon.collect(dict(platform='x',source='profile',targets=[dict(profileUrl='https://x.com/user',authorId='123')]))
    assert not result['rows'] and '编号' in result['error']
    browser.side_effect=RuntimeError('session=private')
    result=mon.collect(dict(platform='instagram',source='feed'))
    assert not result['rows'] and 'private' not in str(result)
`)

check('无采集机配置不回退日常浏览器，验证、限流暂停', String.raw`
from tempfile import TemporaryDirectory
with TemporaryDirectory() as tmp, patch.object(mon.Path,'home',return_value=mon.Path(tmp)), patch.object(mon.subprocess,'run') as run:
    for platform in ('x','instagram'):
        result=mon.collect(dict(platform=platform,source='feed'))
        assert result['blocked'] and not result['rows'], result
    run.assert_not_called()
    for packet in (b'\n429\n',b'\n302\nhttps://www.tiktok.com/login?token=private'):
        run.return_value.stdout=packet
        with patch.dict('sys.modules', {'vf_public_channels_collector':type('Tools',(),{'detect_local_proxy':lambda: ''})}):
            result=mon.collect(dict(platform='tiktok',source='feed'))
        assert result['blocked'] and not result['rows'] and 'private' not in str(result)
`)

check('TikTok 推荐取整与主页原始粉丝值分开，空、零和取整互动分开', String.raw`
user=dict(id='123456',uniqueId='ai.demo',nickname='测试作者')
post=dict(author=user,id='123456789012',desc='#Animation',statsV2=dict(playCount='3000'),authorStatsV2=dict(followerCount='17000'))
profile=dict(user=user,statsV2=dict(followerCount='17054'))
scope={'webapp.foryou.video':dict(itemList=[post]),'webapp.user-detail':dict(userInfo=profile)}
html='<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__">'+json.dumps(dict(__DEFAULT_SCOPE__=scope))+'</script>'
with patch.object(mon,'_public',return_value=html):
    row=mon.collect(dict(platform='tiktok',source='feed'))['rows'][0]
    assert row['followers']==17000 and row['precision']=='rounded' and row['viewsPrecision']=='rounded'
    row=mon.collect(dict(platform='tiktok',source='profile',targets=[row]))['rows'][0]
    assert row['followers']==17054 and row['precision']=='exact' and 'postId' not in row
ig=mon._prepare([dict(profileUrl='https://www.instagram.com/example/',authorId='23',likes='24.6万',comments='0')],'instagram','23')[0]
assert ig['likes']==246000 and ig['likesPrecision']=='rounded' and ig['comments']==0 and ig['views'] is None
`)

check('YouTube 频道订阅取整，搜索作品使用稳定频道编号，隐藏订阅不补数', String.raw`
uid='UC'+'a'*22
owner=dict(text='作者',navigationEndpoint=dict(browseEndpoint=dict(browseId=uid)))
video=dict(videoId='123456abcde',ownerText=dict(runs=[owner]),title=dict(runs=[dict(text='AI 工具')]),viewCountText=dict(simpleText='1,274 views'))
data=dict(header={},metadata=dict(channelMetadataRenderer=dict(externalId=uid,title='作者')),contents=dict(videoRenderer=video))
with patch.object(mon,'_public',side_effect=lambda url:'var ytInitialData = '+json.dumps(data)+';'):
    row=mon.collect(dict(platform='youtube',source='search',keyword='AI'))['rows'][0]
    assert row['authorId']==uid and row['views']==1274
    job=dict(platform='youtube',source='profile',targets=[row])
    assert mon.collect(job)['rows'][0]['precision']=='missing'
    data['header']['accessibilityLabel']='356 thousand subscribers, 245 videos'
    row=mon.collect(job)['rows'][0]
    assert row['followers']==356000 and row['precision']=='rounded'
`)

check('海外关键词走视频结果直链，X 使用统一最低赞与七天日期，小号不符暂停', String.raw`
from urllib.parse import urlsplit, parse_qs
kw='AI 视频 & website?'
for plat,path in [('instagram','/explore/search/keyword/'),('tiktok','/search/video')]:
    url=urlsplit(mon._search_url(plat,kw))
    assert url.path==path and url.hostname=='www.'+plat+'.com' and parse_qs(url.query)=={'q':[kw]}
    with patch.object(mon,'_browser',side_effect=mon.Paused("需核对小号")) as browser, patch.object(mon,'_public') as public:
        result=mon.collect(dict(platform=plat,source='search',keyword=kw))
        assert result['blocked'] and not result['rows']
        public.assert_not_called()
        assert browser.call_args.args[1]=='search'
q=parse_qs(urlsplit(mon._search_url('x',kw)).query)
assert q['f']==['live'] and q['q'][0].endswith('min_faves:500') and 'filter:videos since:' in q['q'][0]
assert 'min_faves:0' in parse_qs(urlsplit(mon._search_url('x',kw,0)).query)['q'][0]
with patch.object(mon,'_browser',return_value=[dict(profileUrl='https://x.com/test',likes='305',postId='1234')]):
    assert not mon.collect(dict(platform='x',source='search',keyword=kw))['rows']
    assert mon.collect(dict(platform='x',source='search',keyword=kw,minLikes=300))['rows'][0]['likes']==305
`)

check('TikTok 搜索只回查首条同作者同编号原作，不访问伪造网址和推荐流', String.raw`
post='1234567890123456789'
user=dict(id='123456',uniqueId='ai.demo',nickname='作者')
card=dict(profileUrl='https://www.tiktok.com/@ai.demo',postId=post,url='https://www.tiktok.com/@ai.demo/video/'+post)
item=dict(id=post,author=user,statsV2=dict(diggCount='4321'),desc='AI tutorial',createTime='1798000000')
html='<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__">'+json.dumps(dict(__DEFAULT_SCOPE__={'webapp.video-detail':dict(itemInfo=dict(itemStruct=item))}))+'</script>'
with patch.object(mon,'_browser',return_value=[card]), patch.object(mon,'_public',return_value=html) as get:
    row=mon.collect(dict(platform='tiktok',source='search',keyword='AI'))['rows'][0]
    get.assert_called_once_with(card['url'])
    assert row['postId']==post and row['authorId']=='123456' and row['likes']==4321 and row['publishedAt']
    mon._fill_tiktok([{**card,'url':'https://other.invalid/video/'+post}])
    assert get.call_count==1
`)

check('YouTube 详情仅补同编号频道与视频的日期和赞数', String.raw`
vid='abcdefghijk';uid='UC'+'b'*22
detail=dict(playabilityStatus={'status':'OK'},videoDetails=dict(channelId=uid,videoId=vid,title='demo',author='someone'),microformat=dict(playerMicroformatRenderer=dict(publishDate='2026-12-27')))
content=dict(contents={'videoPrimaryInfoRenderer':{'accessibilityText':'Like this video along with 2,831 other people'}})
with patch.object(mon,'_public',return_value='var ytInitialPlayerResponse = '+json.dumps(detail)+';var ytInitialData = '+json.dumps(content)):
    row=mon._youtube_post('https://www.youtube.com/watch?v='+vid)[0]
    assert row['publishedDay']=='2026-12-27' and row['likes']=='2,831'
`)

check('离线 DOM 模拟验证 IG 详情匹配、TikTok 卡片提取和任务空间关闭', String.raw`
import subprocess
stub="""
let location
const main={querySelectorAll(){return [{origin:location.origin,pathname:'/reel/ABC1234/'}]}}
const card={innerText:"Tut",querySelector(s){if(s.includes("like-count"))return {innerText:"1.2K"};if(s.includes("search-card-time"))return {innerText:"2026-12-28"};if(s.includes("video-desc"))return {innerText:"AI tutorial"}}}
const document={body:{innerText:""},querySelector(){return main},querySelectorAll(s){
  if(s.includes("application/json"))return [{textContent:JSON.stringify({code:'ABC1234',user:{username:'name',pk:'123'},like_count:113,taken_at:1798100000})}]
  if(s.includes("/video/"))return [{origin:location.origin,pathname:"/@name/video/1234567890123456789",...card}]
  return []
}}
const createTaskSpace=async()=>({page(){return {goto:async u=>{location=new URL(u)},waitForFunction:async()=>{},evaluate:async(f,arg)=>f(arg)}},finish:async()=>({closedSpace:true})})
"""
for platform in ('instagram','tiktok'):
    cfg=dict(platform=platform,source='search',url=mon._search_url(platform,'AI'),home='https://www.'+platform+'.com/',limit=2,nick='bound')
    script=stub+mon._BROWSER.replace('__CFG__',json.dumps(cfg)).replace('__GATE__','function detectPageGateInDom(){return false}').replace('__NICK__','function extractAccountNicknameInDom(){return "bound"}')
    out=subprocess.check_output(['node','--input-type=module'],input=script,text=True)
    payload=json.loads(out.split('MONITOR:')[1])
    assert payload['closed'] and len(payload['rows'])==1, payload
    row=payload['rows'][0]
    if platform=='instagram':assert row['authorId']=='123' and row['likes']==113 and row['postId']=='ABC1234'
    else:assert row['likes']=='1.2K' and row['publishedDay']=='2026-12-28' and row['title']=='AI tutorial'
`)

check('X 等待视频卡，保留仅含播放追踪的普通视频，排除明确广告、转发与过期作品', String.raw`
import subprocess
stub="""
let location, cards=[], readyBefore, readyAfter
const setTimeout=f=>f()
function tweet(type){
 const time={dateTime:new Date(Date.now()-(type==='old'?9:1)*86400000).toISOString()}
 const a={pathname:'/videoauthor/status/11223344556677',querySelector:()=>time}
 time.closest=()=>a
 return {querySelectorAll(){return type==='ad'?[{innerText:'Ad',getAttribute:()=>'',closest:()=>null}]:[]},
 querySelector(s){
   if(s==='time')return time
   if(s.includes('placementTracking'))return {}
   if(s.includes('promotedIndicator')&&type==='promoted')return {}
   if(s.includes('videoPlayer')&&type!=='text')return {}
   if(s.includes('socialContext')&&type==='repost')return {innerText:'Reposted'}
   if(s.includes('like]'))return {getAttribute:()=>'593 Likes'}
 }}
}
const main={querySelectorAll(){return cards}}
const document={body:{innerText:''},querySelector(s){return s==='main'?main:s.includes('Profile_Link')?{}:null},querySelectorAll(s){return s.includes('article')?cards:[]}}
const createTaskSpace=async()=>({page(){return {goto:async u=>{location=new URL(u)},waitForFunction:async(f,arg)=>{
 if(arg.mode==='search'){
   cards=[tweet('text')];readyBefore=f(arg)
   cards=['ok','text','ad','promoted','old','repost'].map(tweet);readyAfter=f(arg)
 }
},evaluate:async(f,arg)=>f(arg)}},finish:async()=>({closedSpace:readyBefore===false && readyAfter===true})})
"""
cfg=dict(platform='x',source='search',url=mon._search_url('x','AI video tutorial'),home='https://x.com/home',limit=10,nick='bound')
script=stub+mon._BROWSER.replace('__CFG__',json.dumps(cfg)).replace('__GATE__','function detectPageGateInDom(){return false}').replace('__NICK__','function extractAccountNicknameInDom(){return "bound"}')
out=subprocess.check_output(['node','--input-type=module'],input=script,text=True)
payload=json.loads(out.split('MONITOR:')[1])
assert payload['closed'] and len(payload['rows'])==1 and payload['rows'][0]['likes']=='593',payload
`)
