import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { closeDatabase, kvWrite } from '../db.mjs'
import { libraryPosts, matchesLibraryPost } from '../hotboard-library.mjs'
import { createMonitor } from '../hotboard-monitor.mjs'

const scripts = fileURLToPath(new URL('../scripts/', import.meta.url))
const python = code => execFileSync('python3', ['-B', '-c', `
import json, vf_monitor_cn as cn, vf_monitor_global as overseas
from unittest.mock import patch
` + code], { cwd: scripts, encoding: 'utf8' })
const sample = [
  ['douyin', '1234567890123456789', 'https://www.douyin.com/user/demo?modal_id=1234567890123456789'],
  ['xiaohongshu', 'abcdabcdabcdabcdabcdabcd', 'https://www.xiaohongshu.com/discovery/item/abcdabcdabcdabcdabcdabcd'],
  ['bilibili', 'BV1111111111', 'https://www.bilibili.com/video/BV1111111111?p=2'],
  ['x', '1234567890123456789', 'https://twitter.com/demo/status/1234567890123456789/video/1'],
  ['instagram', 'AaBbCc12121', 'https://www.instagram.com/demo/reels/AaBbCc12121/'],
  ['tiktok', '1234567890123456789', 'https://www.tiktok.com/@demo/video/1234567890123456789'],
  ['youtube', 'AaBbCc12121', 'https://youtu.be/AaBbCc12121'],
]
function workspace(t, items) {
  const root = mkdtempSync(join(tmpdir(), 'library-hot-'))
  t.after(() => {
    closeDatabase(root)
    rmSync(root, { recursive: true, force: true })
  })
  kvWrite('topics.json', { items }, undefined, root)
  return root
}

test('同一团队两库跨月按平台和原作编号去重，分享参数、已删除项和其他团队不进入任务', t => {
  const root = workspace(t, [
    ...sample.map(([platform, , url]) => ({
      id: platform, category: '选题', url: url + (url.includes('?') ? '&' : '?') + 'token=private',
      title: '内部标题', likes: 9999999, collectedOn: '2026-11-01', typeTags: ['AI内容（非教程）'],
    })),
    { id: 'r', url: 'https://b23.tv/share', resolvedUrl: 'https://www.bilibili.com/video/BV1111111111',
      category: '参考', collectedOn: '2027-01-01', typeTags: ['设计教程'] },
    { id: 'deleted', url: 'https://youtu.be/AaBbCc12122', deletedAt: '2026-12-31' },
    { id: 'bad', url: 'https://x.com.invalid/demo/status/1234567890123456788', sourcePlatform: 'x' },
    { id: 'conflict', url: 'https://youtu.be/AaBbCc12124', resolvedUrl: 'https://youtu.be/AaBbCc12125' },
  ])
  const another = workspace(t, [{ id: 'another', url: 'https://youtu.be/AaBbCc12126' }])
  assert.deepEqual([...libraryPosts(another, 'youtube').keys()], ['AaBbCc12126'])
  const jobs = []
  for (const [platform, id] of sample) {
    const posts = libraryPosts(root, platform)
    assert.deepEqual([...posts.keys()], [id])
    const row = posts.get(id)
    assert.equal(matchesLibraryPost(platform, id, row), true)
    assert.equal(matchesLibraryPost(platform, id, { ...row, url: 'https://example.test/' + id }), false)
    assert.deepEqual(row.categories, platform === 'bilibili' ? ['设计教程', 'AI内容'] : ['AI内容'])
    assert.doesNotMatch(JSON.stringify(row), /private|内部标题|9999999/)
    jobs.push({ platform, targets: [{ postId: id, url: row.url }], source: 'library' })
  }
  python(`
for job in ${JSON.stringify(jobs)}:
    target = job['targets'][0]
    def valid():
        if job['platform'] in cn.SITES:
            return bool(cn._requests(job))
        return bool(overseas.re.fullmatch(overseas.POST[job['platform']], target['url']))
    assert valid(),job
    target['url'] += '?token=private'
    assert not valid(),job
`)
})

test('领单不带旧读数，原作回传须匹配编号、时间和统计值，按权限过滤', t => {
  const [, postId, url] = sample[2]
  const root = workspace(t, [
    { id: 'topic', category: '选题', url, sourceViews: 99999, typeTags: ['设计教程'] },
    { id: 'reference', url, sourceViews: 99999 },
  ])
  let now = Date.parse('2027-01-02T04:00:00Z')
  const m = createMonitor({ dir: root, now: () => now })
  t.after(() => m.close())
  const config = m.settings().platforms.find(c => c.platform === 'bilibili')
  m.save({ changes: [{ ...config, enabled: true, sources: ['library'], hours: 1 }] })
  const worker = { workerId: 'macmini' }
  for (const [wrong, expected] of [
    [{ url: 'https://www.bilibili.com/video/BV3333333333' }, 0],
    [{ observedAt: new Date(now - 86400000).toISOString() }, 0],
    [{ views: null }, 0],
    [{}, 1],
  ]) {
    const job = m.claim(worker)
    assert.deepEqual(job.targets, [{ postId, url: url.split('?')[0] }])
    assert.equal(m.read('bilibili', '', true).works.length, 0)
    const row = { ...job.targets[0], views: 0, observedAt: new Date(now).toISOString(), ...wrong }
    assert.equal(m.report({ ...worker, id: job.id, result: { rows: [row] } }).inserted, expected)
    assert.equal(m.claim(worker), null)
    now += 3600001
  }
  assert.equal(m.read('bilibili', '', false).works.length, 0)
  const [work] = m.read('bilibili', '设计教程', true).works
  assert.equal(work.views, 0)
  assert.equal(work.source, 'library')
})

test('B站、TikTok、YouTube 公开详情只收原作，缺数、登录与限流不补值', () => {
  python(String.raw`
pid='BV1111111111'
job=dict(platform='bilibili',source='library',targets=[dict(postId=pid,url='https://www.bilibili.com/video/'+pid)])
post=dict(bvid=pid,title='AI',owner=dict(mid=123,name='作者'),stat=dict(view=15,coin=0))
with patch.object(overseas,'_public') as public:
    public.return_value=json.dumps(dict(code=0,data=post))
    row=cn.collect(job)['rows'][0]
    assert row['views']==15 and row['coins']==0 and row['likes'] is None
    public.return_value=json.dumps(dict(code=-412))
    assert cn.collect(job)['blocked']
    pid='1234567890123456789'
    job=dict(platform='tiktok',source='library',targets=[dict(postId=pid,url='https://www.tiktok.com/@demo/video/'+pid)])
    item=dict(id=pid,author=dict(id='123',nickname='原作者',uniqueId='demo'),desc='AI',statsV2=dict(playCount='42'))
    scope={'webapp.video-detail':dict(itemInfo=dict(itemStruct=item))}
    public.return_value='<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__">'+json.dumps(dict(__DEFAULT_SCOPE__=scope))+'</script>'
    assert overseas.collect(job)['rows'][0]['views']==42
    item['isAd']=True
    scope['webapp.foryou.video']=dict(itemList=[item,dict(item,id='1234567890123456790',isAd=False)])
    public.return_value='<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__">'+json.dumps(dict(__DEFAULT_SCOPE__=scope))+'</script>'
    assert overseas.collect(job)==dict(rows=[],error='平台标记为广告，已跳过')
    feed=overseas.collect(dict(platform='tiktok',source='feed'))
    assert [r['postId'] for r in feed['rows']]==['1234567890123456790']
    item['id']='1234567890123456791'
    public.return_value='<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__">'+json.dumps(dict(__DEFAULT_SCOPE__=scope))+'</script>'
    mismatch=overseas.collect(job)
    assert not mismatch['rows'] and '广告' not in mismatch['error']
    pid='AaBbCc12121'
    job=dict(platform='youtube',source='library',targets=[dict(postId=pid,url='https://www.youtube.com/watch?v='+pid)])
    data=dict(videoId=pid,title='AI',channelId='UC'+'a'*22,author='原作者',viewCount='0')
    for status,video,ok in [('OK',data,True),('OK',dict(data,videoId='AaBbCc12123'),False),
                            ('OK',dict(data,viewCount=None),False),('LOGIN_REQUIRED',data,False)]:
        public.return_value='var ytInitialPlayerResponse = '+json.dumps(dict(playabilityStatus=dict(status=status),videoDetails=video))+';'
        result=overseas.collect(job)
        assert bool(result['rows'])==ok,result
        assert bool(result.get('blocked'))==(status=='LOGIN_REQUIRED')
`)
})

test('小号不符不进原帖，不改绑定，海外详情不会把推荐作品计入原作', () => {
  python(String.raw`
from tempfile import TemporaryDirectory
import importlib
worker=importlib.import_module('vf-macmini-worker')
with TemporaryDirectory() as tmp, patch.object(cn.Path,'home',return_value=cn.Path(tmp)), patch.object(cn,'_run') as run, patch.dict('os.environ',{},clear=True):
    home=cn.Path(tmp)
    (home/'.vf-macmini-browser.lock').touch()
    (home/'.vf-macmini-worker.json').touch()
    (home/'.vf-xhs-accounts-state.json').write_text(json.dumps(dict(slots={'xhs-backup':dict(status='ok',accountName='小号')})))
    pid='abcd'*6
    job=dict(platform='xiaohongshu',source='library',targets=[dict(postId=pid,url='https://www.xiaohongshu.com/explore/'+pid)])
    with patch.object(worker,'_probe_single_account_nickname',return_value='其他账号') as probe:
        # 未配置独立监测名单时，连探测页面都不打开。名单匹配后还必须核对实际登录账号。
        assert cn.collect(job)['blocked']
        probe.assert_not_called()
        run.assert_not_called()
        cn.os.environ['VF_MONITOR_XIAOHONGSHU_ACCOUNT']='小号'
        assert cn.collect(job)['blocked']
        probe.assert_called_once_with('xiaohongshu','xhs-backup',persist=False)
        run.assert_not_called()
        probe.return_value='小号'
        run.return_value=dict(rows=[dict(pid=pid,aid='abcd'*6,title='原帖',likes='1万')])
        assert cn.collect(job)['rows'][0]['likes']==10000
with patch.object(overseas,'_browser') as browser:
    for p,pid,base,profile in [('x','1234567890123456789','https://x.com/demo/status/','https://x.com/demo'),
                              ('instagram','AaBbCc12121','https://www.instagram.com/p/','https://www.instagram.com/demo/')]:
        url=base+pid+('/' if p=='instagram' else '')
        job=dict(platform=p,source='library',targets=[dict(postId=pid,url=url)])
        browser.return_value=[dict(profileUrl=profile,url=url,postId='other',likes=999),dict(profileUrl=profile,url=url,postId=pid,likes=0)]
        assert overseas.collect(job)['rows'][0]['likes']==0
        browser.reset_mock()
        job['targets'][0]['url']+='?token=private'
        assert not overseas.collect(job)['rows']
        browser.assert_not_called()
`)
})

test('模拟四个平台的详情页，按当前链接和作品编号取数，跳走与推荐作品不计入', async () => {
  const [cn, global] = JSON.parse(python('print(json.dumps([cn._SCRIPT,overseas._BROWSER]))'))
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor
  async function visit(platform, url, postId, doc, redirect = '') {
    const location = {}
    const page = {
      async goto(raw) {
        const u = new URL(redirect || raw)
        Object.assign(location, { origin: u.origin, pathname: u.pathname, protocol: u.protocol, hostname: u.hostname })
      },
      async waitForFunction() {},
      async evaluate(fn, args) { return fn(args) },
    }
    const cfg = { platform, source: 'library', url, postId, nick: '指定小号', home: new URL(url).origin,
      limit: 1, pages: [{ pid: postId, url }] }
    const script = ['x', 'instagram'].includes(platform)
      ? global.replace('__CFG__', 'options').replace('__GATE__', 'const detectPageGateInDom=()=>false')
        .replace('__NICK__', 'const extractAccountNicknameInDom=()=>"指定小号"')
      : 'const cfg=options;\n' + cn
    const run = new AsyncFunction('options', 'createTaskSpace', 'document', 'location', 'console', script)
    let result
    await run(cfg, async () => ({ page: () => page, finish: async () => ({ closedSpace: true }) }),
      { body: { innerText: '' }, querySelectorAll: () => [], ...doc }, location,
      { log: s => { result = JSON.parse(s.replace(/^(VFMON|MONITOR:)/, '')) } })
    return result.rows
  }
  const xhs = 'abcd'.repeat(6)
  const xhsDoc = { querySelector: sel => sel === '#noteContainer' ? {
    querySelector: s => s.includes('/user/profile/') ? { pathname: '/user/profile/' + xhs }
      : { innerText: ({ '#detail-title': '作品', '.like-wrapper .count': '21' })[s] },
  } : null }
  const xhsUrl = 'https://www.xiaohongshu.com/explore/' + xhs
  assert.equal((await visit('xiaohongshu', xhsUrl, xhs, xhsDoc))[0].likes, '21')
  assert.deepEqual(await visit('xiaohongshu', xhsUrl, xhs, xhsDoc, xhsUrl + '1'), [])
  const pid = sample[0][1]
  const douyin = { title: '案例 - 抖音', querySelector: sel => sel.includes('user-info') ? {
    querySelectorAll: () => [{ pathname: '/user/MS4w' + '1'.repeat(20), innerText: '作者' }],
  } : { innerText: sel.includes('publish-time') ? '2027-01-01' : '37' } }
  assert.equal((await visit('douyin', 'https://www.douyin.com/video/' + pid, pid, douyin))[0].likes, '37')
  const article = (id, likes, label = '') => ({
    querySelectorAll: () => label ? [{ closest: () => null, getAttribute: () => label }] : [],
    querySelector: s => s === 'time' ? { closest: () => ({ pathname: '/demo/status/' + id, querySelector: () => null }) }
      : s.includes('testid=like') ? { getAttribute: () => likes + ' likes' } : null,
  })
  const xDoc = { querySelector: () => ({ querySelectorAll: () => [article(pid + '1', 500), article(pid, 1000, '广告'), article(pid, 8)] }) }
  assert.equal((await visit('x', 'https://x.com/demo/status/' + pid, pid, xDoc))[0].likes, '8')
  const code = sample[4][1]
  const media = (code, like_count) => ({ code, like_count, user: { username: 'demo', pk: '1000' } })
  const ig = { querySelector: () => ({}), querySelectorAll: () => [
    { textContent: JSON.stringify([media(code + 'x', 999), media(code, 12)]) },
  ] }
  assert.equal((await visit('instagram', 'https://www.instagram.com/p/' + code + '/', code, ig))[0].likes, 12)
})
