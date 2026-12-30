import assert from 'node:assert/strict'
import test from 'node:test'
import { HOT_BOARD_TEMPLATE, parseHotBoardImport } from '../src/hot-board-import.js'
import { canonicalPostKey } from '../src/favorite-rules.js'

const today = '2026-12-31'
const id = '7000000000000000001'
const url = 'https://www.douyin.com/video/' + id
const defaults = {
  作品链接: url, 作品标题: 'AI 绘画测试', 作者: '测试作者', 作者号: '000007',
  发布日期: '2026-12-24', 统计日期: '2026-12-30', AI话题: '图生视频', 数据来源: '测试表',
}
const headers = HOT_BOARD_TEMPLATE.trim().split(',')
const parse = text => parseHotBoardImport(text, today)

function csv(...overrides) {
  return HOT_BOARD_TEMPLATE + overrides.map(changes => {
    const row = { ...defaults, ...changes }
    return headers.map(key => '"' + String(row[key] ?? '').replaceAll('"', '""') + '"').join(',')
  }).join('\r\n')
}

test('中文模板只有表头，接受带 BOM 的 CSV，保留账号前导零、引号、逗号和换行', () => {
  assert.equal(HOT_BOARD_TEMPLATE[0], '\uFEFF')
  assert.equal(HOT_BOARD_TEMPLATE.trim().split('\n').length, 1)
  assert.deepEqual(headers.slice(0, 8), Object.keys(defaults))
  const rows = parse(csv({
    作品标题: '如何让 "AI" 绘画,\r\n动起来', 期初粉丝: '2,345', 统计日粉丝: '2100',
    点赞: 0, 播放: '', 评论: '  ', 收藏: 25, 分享: 3, 来源链接: 'https://example.org/ranking',
    官方榜单: '是', 原榜名次: '7',
  }))
  assert.deepEqual(rows, [{
    platform: 'douyin', postId: id, url, title: '如何让 "AI" 绘画,\n动起来', author: '测试作者',
    authorId: '000007', publishedDay: '2026-12-24', day: '2026-12-30',
    startFollowers: 2345, followers: 2100, likes: 0, views: null, comments: null, saves: 25, shares: 3,
    topic: '图生视频', source: '测试表', sourceUrl: 'https://example.org/ranking', official: true, rank: 7,
  }])
})

test('粘贴带表头的表格可按列名重排，识别三平台，同一行可填两次周三日终粉丝', () => {
  const note = 'abcdef000000000000000001'
  const bv = 'BV0000000001'
  const lines = [
    ['平台', '标题', '作者', '作者ID', '发布日', '统计日', '话题', '来源', '期末粉丝', '期初粉丝', '作品链接'],
    ['抖音', '测试一,二', '测试作者', '100', '2026-12-30', '2026-12-30', '智能体', '测试表', 0, 0,
      'https://www.douyin.com/user/test?modal_id=' + id],
    ['小红书', '测试三', '测试作者', '100', '2026-12-24', '2026-12-30', '智能体', '测试表', 100, '',
      'https://www.xiaohongshu.com/discovery/item/' + note.toUpperCase() + '?xsec_token=sample-token-xxxx&ref=discard'],
    ['B 站', '测试四', '测试作者', '100', '2026-12-29', '2026-12-30', '智能体', '测试表', 200, 101,
      'https://m.bilibili.com/video/' + bv + '/?p=2&from=discard'],
  ]
  const rows = parse(lines.map(cells => cells.join('\t')).join('\n'))
  assert.deepEqual(rows.map(r => [r.platform, r.postId, r.startFollowers, r.followers]), [
    ['douyin', id, 0, 0], ['xiaohongshu', note, null, 100], ['bilibili', bv + ':p2', 101, 200],
  ])
  assert.equal(rows[0].title, '测试一,二')
  assert.equal(rows[0].url, url)
  assert.match(rows[1].url, /xsec_token=sample-token-xxxx/)
  for (const row of rows) {
    assert.equal(canonicalPostKey(row.url), row.platform + ':' + row.postId)
    assert.ok(!row.url.includes('discard'))
    assert.equal(row.rank, null)
    assert.equal(row.official, false)
    assert.equal(row.sourceUrl, '')
  }
})

test('只填必填列时没有任何虚构指标，今日采样可留空日终数', () => {
  const row = parse(Object.keys(defaults).join(',') + '\n' + Object.values({ ...defaults, 统计日期: today }).join(','))[0]
  for (const key of ['startFollowers', 'followers', 'likes', 'views', 'saves', 'comments', 'shares', 'rank']) {
    assert.equal(row[key], null)
  }
  assert.equal(parse(csv({ 发布日期: '2024-02-29', 统计日期: '2024-03-01' }))[0].publishedDay, '2024-02-29')
})

test('粘贴时指出缺失、重复或有误的表头及实际错误行，拒绝损坏的 CSV', () => {
  assert.throws(() => parse(null), /第1行/)
  assert.throws(() => parse(''), /第1行/)
  assert.throws(() => parse(HOT_BOARD_TEMPLATE), /第2行/)
  assert.throws(() => parse(csv({}).replace('作者号,', '')), /第1行.*作者号/)
  assert.throws(() => parse(csv({}).replace('点赞', '期末粉丝')), /第1行.*重复/)
  assert.throws(() => parse(csv({}).replace('点赞', '赞叹')), /第1行.*表头/)
  assert.throws(() => parse(csv({}) + ',多余一列'), /第2行.*列/)
  assert.throws(() => parse(HOT_BOARD_TEMPLATE + '"标题未结束'), /第2行.*引号/)
  assert.throws(() => parse(HOT_BOARD_TEMPLATE + '"标题"多余'), /第2行.*引号/)
  assert.throws(() => parse('\n' + csv({ 作品标题: '多行\n标题' }, { 作者号: '' })), /第5行.*作者号/)
  for (const key of Object.keys(defaults)) assert.throws(() => parse(csv({ [key]: '  ' })), /第2行.*请填写/)
  assert.throws(() => parse(csv({ AI话题: 'AI' })), /第2行.*具体/)
  assert.throws(() => parse(csv({ 数据来源: '—' })), /第2行.*数据来源/)
  assert.throws(() => parse(csv({ 作者号: '未知' })), /第2行.*作者号/)
  assert.throws(() => parse(csv({ 作者号: '7.0123E+18' })), /第2行.*作者号/)
})

test('未引用的千位逗号导致多列时，即使末尾还有空格子也不能把点赞拆成播放量', () => {
  const full = csv({ 点赞: '1,234' })
  assert.throws(() => parse(full.replace('"1,234"', '1,234')), /第2行.*逗号/)
  const [row] = parse(full)
  assert.equal(row.likes, 1234)
  assert.equal(row.views, null)
})

test('只接受可定位的三平台作品，平台与链接一致，来源链接可选且限 https', () => {
  for (const value of [
    'https://www.douyin.com.example.org/video/' + id, 'https://example.org/?url=' + url,
    'https://www.youtube.com/watch?v=aaaaaaaaaaa', 'https://xhslink.com/example',
    'https://www.douyin.com/user/test', 'https://www.bilibili.com/video/BV1234',
    'https://www.bilibili.com/video/BV0000000001extra', 'http://user:password@www.douyin.com/video/' + id,
    'javascript://www.douyin.com/video/' + id, 'https://www.douyin.com:8877/video/' + id,
  ]) assert.throws(() => parse(csv({ 作品链接: value })), /第2行.*作品/)
  const sheet = csv({}).replace('作品链接', '平台,作品链接').replace('\r\n', '\r\n小红书,')
  assert.throws(() => parse(sheet), /第2行.*平台与作品链接/)
  for (const value of ['http://example.org', 'javascript:alert(1)', '相对路径']) {
    assert.throws(() => parse(csv({ 来源链接: value })), /第2行.*来源链接/)
  }
})

test('日期必须精确，日终粉丝不能用今天的数，0 也要检查', () => {
  for (const date of ['2026-12-1', '2026-12-24 18:00', '2026-02-29', '2026-04-31', '2026-13-40']) {
    assert.throws(() => parse(csv({ 发布日期: date })), /第2行.*有效日期/)
    assert.throws(() => parse(csv({ 统计日期: date })), /第2行.*有效日期/)
  }
  assert.throws(() => parse(csv({ 统计日期: '2026-12-23' })), /第2行.*早于/)
  assert.throws(() => parse(csv({ 统计日期: '2027-01-01' })), /第2行.*晚于/)
  assert.throws(() => parse(csv({ 统计日期: today, 统计日粉丝: 0 })), /第2行.*今天/)
})

test('只保存整数，拒绝口径不明的缩写、负数、错误的数字分组和无效榜单信息', () => {
  for (const value of ['--', '-1', '0.5', '1.1万', '1e3', '10,00', '9007199254740992']) {
    assert.throws(() => parse(csv({ 点赞: value })), /第2行.*点赞/)
  }
  assert.throws(() => parse(csv({ 期初粉丝: '-100' })), /第2行.*期初粉丝/)
  assert.throws(() => parse(csv({ 原榜名次: '0' })), /第2行.*名次/)
  assert.throws(() => parse(csv({ 官方榜单: '不清楚' })), /第2行.*官方榜单/)
})

test('同一作品按天、按来源分别保留，变更链接参数无法绕过重复和作者校验', () => {
  const other = { 作品链接: url + '?from=other', 统计日期: '2026-12-25' }
  assert.equal(parse(csv({}, other, { 数据来源: '另一来源' })).length, 3)
  assert.throws(() => parse(csv({}, { 作品链接: url + '?from=other' })), /第3行.*第2行重复/)
  assert.throws(() => parse(csv({}, { ...other, 作者号: '777' })), /第3行.*作者号.*第2行/)
  assert.throws(() => parse(csv({}, { ...other, 发布日期: '2026-12-25' })), /第3行.*发布日期.*第2行/)
})

test('同一作者的日终粉丝要一致，核对不同作品、来源与相邻两周共用的周三', () => {
  const other = { 作品链接: 'https://www.douyin.com/note/7000000000000000002' }
  assert.throws(() => parse(csv({ 统计日粉丝: 9 }, { ...other, 统计日粉丝: 0 })), /第3行.*2026-12-30.*第2行/)
  assert.throws(() => parse(csv({ 统计日粉丝: 9 }, { 数据来源: '另一来源', 统计日粉丝: 10 })), /第3行.*第2行/)
  const previous = { ...other, 发布日期: '2026-12-17', 统计日期: '2026-12-23', 统计日粉丝: 10 }
  assert.throws(() => parse(csv(previous, { 期初粉丝: 11 })), /第3行.*2026-12-23.*第2行/)
  assert.equal(parse(csv(previous, { 期初粉丝: 10, 统计日粉丝: 0 })).length, 2)
})

test('每批最多 500 行数据、1 MB，以实际 UTF-8 字节计量', () => {
  const rows = Array.from({ length: 500 }, (_, i) => ({ 作品链接: url.slice(0, -3) + String(i).padStart(3, '0') }))
  assert.equal(parse(csv(...rows)).length, 500)
  assert.throws(() => parse(csv(...rows, { 数据来源: '额外来源' })), /第502行.*500/)
  assert.throws(() => parse(csv({ 作品标题: '画'.repeat(350000) })), /第1行.*1 MB/)
})
