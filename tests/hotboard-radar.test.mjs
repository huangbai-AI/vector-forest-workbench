import assert from 'node:assert/strict'
import test from 'node:test'
import { fetchRadarDay } from '../hotboard-radar.mjs'

const day = '2027-01-02'
const douyin = {
  platform: '抖音', title: '《纸船》 《纸船》第一集\n#AI动画', author: '星星',
  video_id: '8000000000000000001', url: 'https://www.douyin.com/video/8000000000000000001',
  published: '12-31 23:12', likes: 1080, views: null, followers: 321,
  thumb: 'https://scout.ytdeepsea.com/api/intel-radar/public/images/2027-01-02/test.jpg',
}
const red = {
  platform: '小红书', title: '纸船变成一座桥', author: '星星', published: '01-01 12:31',
  url: 'https://www.xiaohongshu.com/explore/00000000000000000000000a?xsec_token=test', likes: 0,
}
const bili = {
  platform: 'B站', title: 'AI制作 &lt;火星&gt;', author: '小月', author_id: 1568,
  url: 'https://www.bilibili.com/video/BV1000000001', video_id: 'BV1000000001',
  views: 5600, likes: 240, followers: 980, thumb: 'https://i0.hdslb.com/bfs/archive/test.jpg',
  published_at: Date.parse('2027-01-01T16:05:00Z') / 1000,
}
const topic = {
  name: '纸艺定格动画', summary: '纸张变换形态。', ai_relevance: 100, thread_id: 73,
  metrics: { views_total: 888888, likes_total: 777777 }, samples: [douyin, red],
}

function issue(video, extra = {}) {
  return {
    day, brief: { day, generated_bj: day + ' 06:10', sections: { video, hotwords: [red] }, ...extra },
    deep: { topics: [{ earliest: bili, hits: [douyin] }] },
  }
}

const read = value => fetchRadarDay(day, { fetchImpl: async () => Response.json(value) })

test('每日只请求一次，按各题材输出三平台样本，保留固定链接及准确的指标', async () => {
  const data = issue([topic, { ...topic, name: '虚拟星球制作', thread_id: 76, samples: [bili] }])
  let requests = 0
  const rows = await fetchRadarDay(day, { fetchImpl: async (url, options) => {
    requests++
    assert.equal(url, 'https://lab.ytdeepsea.com/radar/data/2027-01-02.json')
    assert.equal(options.redirect, 'error')
    assert.ok(options.signal instanceof AbortSignal)
    return Response.json(data)
  } })
  assert.equal(requests, 1)
  assert.equal(rows.length, 3)
  assert.deepEqual(rows[0], {
    platform: 'douyin', postId: douyin.video_id, url: douyin.url, title: '《纸船》第一集 #AI动画',
    author: '星星', authorId: '', day, publishedDay: '2026-12-31',
    likes: 1080, views: null, comments: null, saves: null, shares: null, followers: 321,
    topic: topic.name, evidence: topic.summary, source: '深海 AI 情报站',
    sourceUrl: 'https://lab.ytdeepsea.com/radar/2027-01-02/#t-73',
    observedAt: '2027-01-01T22:10:00.000Z', cover: douyin.thumb,
  })
  assert.equal(rows[1].platform, 'xiaohongshu')
  assert.equal(rows[1].postId, '00000000000000000000000a')
  assert.equal(rows[1].url, red.url)
  assert.equal(rows[1].authorId, '')
  assert.equal(rows[1].likes, 0)
  assert.equal(rows[1].views, null)
  assert.equal(rows[1].followers, null)
  assert.equal(rows[1].publishedDay, '2027-01-01')
  assert.equal(rows[2].platform, 'bilibili')
  assert.equal(rows[2].authorId, '1568')
  assert.equal(rows[2].publishedDay, day)
  assert.equal(rows[2].title, 'AI制作 <火星>')
  assert.equal(rows[2].topic, '虚拟星球制作')
  assert.equal(rows[2].sourceUrl, 'https://lab.ytdeepsea.com/radar/2027-01-02/#t-76')
  assert.equal(rows[2].views, 5600)
})

test('日期、作者号和互动量只取明确值，出刊时间与作品发布时间分开', async () => {
  const samples = [
    { ...douyin, published: undefined, age_h: 3, likes: '1.2万', views: -10, comments: 1.4, saves: '50', shares: '' },
    { ...red, published: '02-31 08:30', author_id: 'unknown' },
    { ...bili, published_at: undefined, published: '2026-11-30' },
  ]
  const generated_at = Date.parse('2027-01-01T22:10:13Z') / 1000
  const rows = await read(issue([{ ...topic, samples }], { generated_at }))
  assert.deepEqual(rows.map(row => row.publishedDay), ['', '', '2026-11-30'])
  assert.equal(rows[0].observedAt, '2027-01-01T22:10:13.000Z')
  assert.equal(rows[0].likes, null)
  assert.equal(rows[0].views, null)
  assert.equal(rows[0].comments, null)
  assert.equal(rows[0].saves, 50)
  assert.equal(rows[0].shares, null)
  assert.equal(rows[1].authorId, '')
  const [withoutTime] = await read(issue([topic], { generated_bj: null }))
  assert.equal(withoutTime.observedAt, '')
})

test('忽略跨平台、错误链接、广告和无关主题，保留创作类广告教程', async () => {
  const samples = [
    { ...red, platform: 'YouTube' }, { ...red, platform: '抖音' },
    { ...douyin, url: 'https://www.douyin.com.example.org/video/' + douyin.video_id },
    { ...red, url: 'javascript:alert(1)' }, { ...douyin, video_id: '8000000000000000002' },
    { ...bili, title: '该视频已删除' }, { ...douyin, title: '【广告】限时抢购' },
    { ...bili, is_ad: true }, { ...red, title: '如何用 AI 做汽车广告', thumb: 'https://example.org/track' },
  ]
  const rows = await read(issue([{ ...topic, samples }, { ...topic, ai_relevance: 0 }]))
  assert.deepEqual(rows.map(row => row.title), ['如何用 AI 做汽车广告'])
  assert.equal(rows[0].cover, '')
  assert.deepEqual(await read(issue([])), [])
})

test('无效日期不发请求，缺期、跨期、错误格式或数据过大直接报错', async () => {
  for (const value of ['2027-02-29', '../today', '2027-1-2']) {
    await assert.rejects(fetchRadarDay(value, { fetchImpl: () => assert.fail('不应访问网络') }), /日期无效/)
  }
  const fromResponse = response => fetchRadarDay(day, { fetchImpl: async () => response })
  await assert.rejects(fromResponse(new Response('未出刊', { status: 404 })), { status: 404 })
  await assert.rejects(fromResponse(new Response('<html></html>')), /格式无效/)
  await assert.rejects(read(issue([], { day: '2026-12-31' })), /期次/)
  await assert.rejects(read(issue(null)), /视频数据/)
  await assert.rejects(read(issue([{ name: '未提供样本' }])), /样本格式/)
  await assert.rejects(fromResponse(new Response('{}', { headers: { 'content-length': '9000000' } })), /数据过大/)
  await assert.rejects(fromResponse(new Response(' '.repeat(2 * 1024 * 1024 + 1))), /数据过大/)
})
