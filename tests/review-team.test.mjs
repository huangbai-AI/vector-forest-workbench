import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { reviewCandidates, teamReviewVideos, reviewSelection, reviewVideoLabel } from '../src/review-list.js'
import { findMatchingUpload, uploadVideoParts } from '../src/review-upload.js'

const dir = await mkdtemp(join(tmpdir(), 'review-team-'))
process.env.WORKBENCH_DATA = dir
process.env.VERCEL = '0'
const { acceptLocalVideo, beginVideo, cleanupExpiredReviewVideos, commitVideo, readComments, updateComments } = await import('../review.mjs')
test.after(() => rm(dir, { recursive: true, force: true }))
const editor = { id: 'editor', name: '林青' }
const reviewer = { id: 'reviewer', name: '陈晓' }

test('团队下拉按上传时间列出所有在用版本，能跨项目选片，并保留正在审阅的旧版', () => {
  const projects = [{ id: 'a' }, { id: 'b' }]
  const stages = [
    { id: 'empty', projectId: 'a', kind: '口播粗剪' },
    { id: 'draft', projectId: 'a', kind: '视频初稿', videos: [
      { id: 'first', createdAt: '2026-12-01', review: {status: 'submitted'} },
      { id: 'second', createdAt: '2026-12-03', uploadedBy: editor },
    ] },
    { id: 'fine', projectId: 'b', kind: '视频修改', videos: [
      { id: 'third', createdAt: '2026-12-05', uploadedBy: reviewer },
    ], archivedVideos: [{ id: 'removed' }] },
    { id: 'gone', projectId: 'deleted', videos: [{ id: 'absent' }] },
  ]
  const videos = teamReviewVideos(projects, stages)
  assert.deepEqual(videos.map(v => [v.video.id, v.version]), [['third',1],['second',2],['first',1]])
  const select = target => reviewSelection(projects, stages, videos, target)
  assert.equal(select().video.id, 'third')
  assert.equal(select({projectId:'a'}).video.id, 'second')
  assert.equal(select({projectId:'a', stageId:'draft', videoId:'first'}).video.id, 'first')
  assert.equal(select({projectId:'a', stageId:'empty'}).video, undefined)
})

test('审片筛选不补入当前播放版本，搜索后的待审数量、候选和快捷入口一致', () => {
  const projects = [{ id: 'a', name: '四季' }, { id: 'b', name: '新年' }]
  const stages = [
    { id: 'draft', projectId: 'a', videos: [{ id: 'playing', name: 'Demo.mp4' }] },
    { id: 'fine', projectId: 'b', videos: [
      { id: 'review', review: { status: 'submitted' }, uploadedBy: reviewer },
      { id: 'returned', review: { status: 'changes_requested' } },
    ] },
  ]
  const videos = teamReviewVideos(projects, stages)
  const target = { projectId: 'a', stageId: 'draft', videoId: 'playing' }
  const filter = (scope, query = '') => reviewCandidates(videos, { ...target, scope, query })
  const empty = filter('submitted', 'demo')
  assert.equal(empty.submittedCount, 0)
  assert.deepEqual(empty.rows, [])
  assert.deepEqual(empty.pending, [])
  assert.equal(empty.selectedId, '')
  const pending = filter('submitted', ' 陈晓 ')
  assert.equal(pending.submittedCount, 1)
  assert.deepEqual(pending.rows.map(row => row.video.id), ['review'])
  assert.deepEqual(pending.pending, pending.rows)
  assert.equal(pending.selectedId, '')
  assert.deepEqual(filter('returned').rows.map(row => row.video.id), ['returned'])
  assert.deepEqual(filter('project').pending, [])
  assert.equal(filter('all').selectedId, 'playing')
  assert.equal(filter('all').allCount, 3)
  assert.equal(reviewSelection(projects, stages, videos, target).video.id, 'playing')
})

test('未传完的分段不可提交，续传从断点开始，保存的文件与原文件一致', async () => {
  const data = { stages: [{ id: 'stage', kind: '视频初稿' }] }
  const file = new Blob(['abcd1234XX'])
  const target = { partSize: 4 }
  const transfer = { file, target, offset: 0 }
  const input = { stageId:'stage', videoId:'sample', name:'sample.mp4', size:file.size }
  const query = new URLSearchParams({stage:'stage', video:'sample', ext:'mp4'})
  const ranges = []
  const send = async (part, range) => {
    ranges.push(range)
    if (ranges.length === 2) throw Error('断线')
    const stream = Readable.fromWeb(part.stream())
    stream.headers = { 'content-range':range, 'content-type':'video/mp4', 'content-length':part.size }
    return acceptLocalVideo(data, stream, query, editor)
  }
  const run = () => uploadVideoParts(transfer, send, () => {})
  await assert.rejects(run(), /断线/)
  assert.equal(transfer.offset, 4)
  await assert.rejects(commitVideo(data, input), /还未上传完成/)
  assert.equal(data.stages[0].videos, undefined)
  await run()
  assert.deepEqual(ranges, ['bytes 0-3/10', 'bytes 4-7/10', 'bytes 4-7/10', 'bytes 8-9/10'])
  assert.equal(await readFile(join(dir, 'review-videos/stage/sample.mp4'), 'utf8'), 'abcd1234XX')
  await commitVideo(data, input)
  assert.equal(data.stages[0].videos.length, 1)
  await assert.rejects(send(file, 'bytes 0-9/10'), /已上传/)
})

test('重新选择原片时，按账号和阶段验证已写入的全部字节，能从旧版分段中途续传', async () => {
  const data = { stages: ['a','b'].map(id => ({ id, kind:'口播粗剪' })) }
  const offset = 8 * 1024 * 1024 + 3072
  const original = Buffer.alloc(offset + 5107, 17)
  const file = new Blob([original])
  const input = { stageId:'a', name:'sample.mp4', size:file.size, resumable:true }
  const legacy = await beginVideo(data, {...input, resumable:false}, editor)
  const query = new URLSearchParams({ stage:'a', video:legacy.id, ext:'mp4' })
  const send = (part, range, actor=editor) => {
    const stream = Readable.fromWeb(part.stream())
    stream.headers = { 'content-range':range, 'content-type':'video/mp4', 'content-length':part.size }
    return acceptLocalVideo(data, stream, query, actor)
  }
  const prefix = file.slice(0,legacy.partSize)
  await send(prefix, 'bytes 0-' + (prefix.size - 1) + '/' + file.size)
  const partial = join(dir, 'review-uploads', 'editor.a.'+legacy.id+'.mp4.'+file.size+'.part')
  await writeFile(partial, original.subarray(prefix.size, offset), {flag:'a'})
  assert.deepEqual((await beginVideo(data,input,reviewer)).resumes, [])
  assert.deepEqual((await beginVideo(data,{...input,stageId:'b'},editor)).resumes, [])
  const target = await beginVideo(data,input,editor)
  const checkpoint = { id:legacy.id, offset:prefix.size }
  const reconnect = await beginVideo(data,{...input,checkpoint,accountId:editor.id},editor)
  assert.equal(reconnect.resumes[0].start,prefix.size)
  assert.equal(target.resumes[0].start,0)
  const slices = []
  const sameFile = { slice(start,end) { slices.push([start,end]); return file.slice(start,end) } }
  assert.equal((await findMatchingUpload(sameFile,reconnect.resumes)).offset,offset)
  assert.deepEqual(slices,[[prefix.size,offset]])
  await assert.rejects(beginVideo(data,{...input,checkpoint,accountId:editor.id},reviewer), /账号已切换/)
  const changed = Buffer.from(original)
  changed[offset-1]++
  assert.equal(await findMatchingUpload(new Blob([changed]), target.resumes), undefined)
  const match = await findMatchingUpload(file, target.resumes)
  assert.equal(match.id,legacy.id)
  assert.equal(match.offset,offset)
  const upload = { ...input, videoId:match.id }
  query.set('resume','1')
  await assert.rejects(commitVideo(data,upload,editor), /不匹配/)
  await assert.rejects(send(file.slice(prefix.size), 'bytes '+prefix.size+'-'+(file.size-1)+'/'+file.size), /顺序/)
  await uploadVideoParts({ file, target, offset:match.offset }, async (part, range) => {
    assert.equal(part.size, file.size-offset)
    assert.equal(await send(part, range), true)
  }, () => {})
  const complete = await findMatchingUpload(file,(await beginVideo(data,input,editor)).resumes)
  assert.equal(complete.offset, file.size)
  const confirmed = await beginVideo(data,{...input,checkpoint:{id:legacy.id,offset:file.size}},editor)
  assert.equal((await findMatchingUpload(sameFile,confirmed.resumes)).offset,file.size)
  assert.equal(slices.length,1)
  await uploadVideoParts({ file,target,offset:complete.offset }, () => assert.fail('已传完的原片不能重复传输'))
  await assert.rejects(commitVideo(data,upload,reviewer), /还未上传完成/)
  assert.equal(data.stages[0].videos, undefined)
  await commitVideo(data,upload,editor)
  assert.deepEqual(await readFile(join(dir,'review-videos/a/'+legacy.id+'.mp4')),original)
  assert.deepEqual((await beginVideo(data,input,editor)).resumes, [])
  assert.equal(await commitVideo(data,upload,editor), false)
})

test('小于一个分段的原片也能在重开页面后续传，过期进度不参与匹配', async () => {
  const data = { stages:[{id:'small', kind:'视频初稿'}] }
  const file = new Blob(['small clip'])
  const input = { stageId:'small', name:'clip.mp4', size:file.size, resumable:true }
  const target = await beginVideo(data,input,editor)
  const query = new URLSearchParams({ stage:'small', video:target.id, ext:'mp4', resume:'1' })
  const send = (part, range) => {
    const stream = Readable.fromWeb(part.stream())
    stream.headers = { 'content-range':range, 'content-type':'video/mp4', 'content-length':part.size }
    return acceptLocalVideo(data, stream, query, editor)
  }
  await send(file.slice(0,5), 'bytes 0-4/10')
  const resumed = await beginVideo(data,input,editor)
  const {offset} = await findMatchingUpload(file,resumed.resumes)
  await uploadVideoParts({file,target:resumed,offset}, async (part, range) => {
    assert.equal(range,'bytes 5-9/10')
    await send(part,range)
  }, () => {})
  await commitVideo(data,{...input,videoId:target.id},editor)
  assert.equal(await readFile(join(dir,'review-videos/small/'+target.id+'.mp4'),'utf8'), 'small clip')
  const expired = join(dir,'review-uploads/editor.small.expired.mp4.10.part')
  await writeFile(expired,'sm')
  await utimes(expired,0,0)
  assert.deepEqual((await beginVideo(data,input,editor)).resumes, [])
  await cleanupExpiredReviewVideos(data)
})

test('团队下拉按真实审核状态标记并附带待改批注数，不再把普通批注误标为已提审', () => {
  const projects = [{ id: 'a', name: '可灵4.5' }, { id: 'b', name: '城市乐章' }]
  const stages = [
    { id: 'draft', projectId: 'a', kind: '视频初稿', videos: [
      { id: 'first', name: '日落.mp4', hasComments: true, openCommentCount: 2, uploadedBy: editor },
      { id: 'next', name: '日落二版.mp4', hasComments: false, review: { status: 'submitted' } },
      { id: 'done', name: '日落终版.mp4', hasComments: true, openCommentCount: 0, review: { status: 'approved' } },
    ] },
    { id: 'edit', projectId: 'b', kind: '视频修改', name: '客户二轮修改', videos: [
      { id: 'last', name: '日落.mp4', hasComments: false, review: { status: 'changes_requested' }, uploadedBy: reviewer },
    ] },
  ]
  const rows = teamReviewVideos(projects, stages)
  const labels = Object.fromEntries(rows.map(row => [row.video.id, reviewVideoLabel(row, 'a')]))
  assert.match(labels.first, /【未提审】日落\.mp4 · 待改 2 条 · 林青 · 可灵4\.5（当前项目） · 视频初稿 V1/)
  assert.match(labels.next, /【全员审】日落二版\.mp4 · 可灵4\.5（当前项目） · 视频初稿 V2/)
  assert.match(labels.done, /【已通过】日落终版\.mp4 · 有批注 · 可灵4\.5（当前项目） · 视频初稿 V3/)
  assert.match(labels.last, /【已退回】日落\.mp4 · 陈晓 · 城市乐章 · 视频修改（客户二轮修改） V1/)
  assert.doesNotMatch(labels.last, /当前项目/)
})

test('分段校验大小、顺序和上传账号，过期清理仅移除未完成的临时段', async () => {
  const data = { stages: [{ id:'stage', kind:'口播粗剪' }] }
  const query = new URLSearchParams({stage:'stage', video:'partial', ext:'mp4'})
  const part = (range, actor=editor) => {
    const stream = Readable.from([Buffer.from('abcd')])
    stream.headers = { 'content-range':range, 'content-type':'video/mp4', 'content-length':4 }
    return acceptLocalVideo(data, stream, query, actor)
  }
  await assert.rejects(part('bytes 0-4/15'), /大小/)
  await assert.rejects(part('bytes 0-3/1073741825'), /大小/)
  assert.equal(await part('bytes 0-3/15'), false)
  await assert.rejects(part('bytes 8-11/15'), /顺序/)
  await assert.rejects(part('bytes 4-7/15', reviewer), /已失效/)
  const saved = join(dir, 'review-videos/stage/kept.mp4')
  await writeFile(saved, 'saved')
  await cleanupExpiredReviewVideos(data)
  assert.equal((await readdir(join(dir, 'review-uploads'))).length, 1)
  await cleanupExpiredReviewVideos(data, Date.now()+25*3600000)
  assert.deepEqual(await readdir(join(dir, 'review-uploads')), [])
  assert.equal(await readFile(saved, 'utf8'), 'saved')
})

test('意见原文、作者、编辑人、状态往返及时间保存在对应视频，其他版本独立', async () => {
  const data = { stages: [{ id:'stage', kind:'视频初稿', videos:[{id:'v1'},{id:'v2'}] }] }
  const input = {stageId:'stage', videoId:'v1', id:'c'}
  await updateComments(data, {...input, operation:'add', text:'原文', time:3.21, revision:0}, reviewer)
  await updateComments(data, {...input, operation:'edit', text:'新意见', revision:1}, editor)
  await updateComments(data, {...input, operation:'status', resolved:true, revision:2}, editor)
  await updateComments(data, {...input, operation:'status', resolved:false, revision:3}, reviewer)
  const [item] = (await readComments(data, 'stage','v1')).items
  assert.equal(item.text,'新意见')
  assert.equal(item.author,reviewer.name)
  assert.equal(item.time,3.21)
  assert.deepEqual(item.history.map(c => [c.by, c.previousText ?? c.resolved]), [[editor.name,'原文'],[editor.name,true],[reviewer.name,false]])
  assert.ok(item.history.every(c => Number.isFinite(Date.parse(c.at))))
  assert.deepEqual((await readComments(data, 'stage','v2')).items, [])
})
