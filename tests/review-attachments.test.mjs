import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { createMockTosServer } from './mock-tos-server.mjs'
import { reviewAttachmentError, reviewAttachmentLimit } from '../src/review-attachments.js'

const png = await readFile(new URL('../public/icon-512.png', import.meta.url))
const mp4 = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex')
const files = [new File([png], '屏幕截图.png', { type: 'image/png' }), new File([mp4], '参考片段.mp4', { type: 'video/mp4' })]

const source = await readFile(new URL('../src/VideoReview.jsx', import.meta.url), 'utf8')
const commentAttempt = runInNewContext(source.match(/function commentAttempt\([\s\S]*?\n}/)[0] + '\ncommentAttempt', { crypto })

test('普通和全屏意见框统一接收附件，阻止视频落到父级上传区，保留文字拖放', async () => {
  for (const name of ['footage-composer', 'footage-fs-composer']) {
    const form = source.match(new RegExp('<form className="' + name + '"[^>]+'))?.[0]
    assert.match(form, /fileDrop\(attachFiles, busy\)/)
  }
  const dropSource = await readFile(new URL('../src/FileDrop.jsx', import.meta.url), 'utf8')
  const fileDrop = runInNewContext(dropSource.match(/function fileDrop\([\s\S]*?\n}/)[0] + '\nfileDrop', {
    clearFileOverHighlights() {},
  })
  const received = []
  function drop(batch, busy) {
    const event = new Event('drop', { cancelable: true })
    event.dataTransfer = { files: batch }
    const form = new EventTarget()
    form.addEventListener('drop', fileDrop(items => received.push(...items), busy).onDrop)
    form.dispatchEvent(event)
    assert.equal(event.defaultPrevented, batch.length > 0)
    assert.equal(event.cancelBubble, batch.length > 0)
  }
  drop([], false)
  drop(files, true)
  assert.deepEqual(received, [])
  drop(files, false)
  assert.deepEqual(received, files)
})

test('批注附件保留图片和视频的原始字节，限制格式、数量与总大小', () => {
  assert.equal(reviewAttachmentError(files), '')
  assert.match(reviewAttachmentError([new File([], 'empty.mov')]), /空文件/)
  assert.match(reviewAttachmentError([new File(['abc'], 'page.html')]), /请选择/)
  assert.match(reviewAttachmentError(Array(7).fill(files[0])), /6/)
  assert.match(reviewAttachmentError([{ name: 'clip.mov', size: reviewAttachmentLimit }, files[0]]), /64/)
})

for (const tos of [false, true]) {
  test((tos ? '对象存储' : '本地存储') + '：团队下载原片、发送纯附件与混合批注、跨版本隔离和联动清理', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'vf-review-files-'))
    Object.assign(process.env, {
      WORKBENCH_DATA: dir, VERCEL: '0', WORKBENCH_INVITE_ONLY: '0', VOLC_TOS_BUCKET: '',
      WORKBENCH_TEAM_ACCOUNTS: '[]', WORKBENCH_DISABLE_TRANSCRIPT: '1',
    })
    const bucket = tos && await createMockTosServer()
    if (tos) Object.assign(process.env, {
      VOLC_TOS_REGION: bucket.region, VOLC_TOS_BUCKET: bucket.bucket,
      VOLC_TOS_PUBLIC_ENDPOINT: bucket.endpoint, VOLC_TOS_INTERNAL_ENDPOINT: bucket.endpoint,
      VOLC_TOS_ACCESS_KEY_ID: bucket.ak, VOLC_TOS_SECRET_ACCESS_KEY: bucket.sk,
    })
    const { api } = await import('../server.mjs')
    const { closeDatabase } = await import('../db.mjs')
    const { writeJson, readJson } = await import('../storage.mjs')
    const { putObject } = await import('../volc-tos.mjs')
    const { cleanupExpiredReviewVideos, removeVideoFiles, videoStorage } = await import('../review.mjs')
    const server = createServer(api)
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = 'http://127.0.0.1:' + server.address().port
    const endpoint = base + '/api/workbench'
    t.after(async () => {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
      if (bucket) await bucket.close()
      closeDatabase(dir)
      await rm(dir, { recursive: true, force: true })
    })
    const post = (action, input, cookie = '') => fetch(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ action, input }),
    })
    async function register(name) {
      const res = await post('account.register', { name, email: name + '@example.test', password: 'password-test' })
      assert.equal(res.status, 200)
      return { user: (await res.json()).user, cookie: res.headers.get('set-cookie').split(';')[0] }
    }
    const editor = await register('editor')
    const reviewer = await register('reviewer')
    const headers = { cookie: reviewer.cookie }
    const rawKey = tos ? 'review-videos/raw/s/v.mp4' : 'review-videos/s/v.mp4'
    const smoothKey = tos ? 'review-videos/smooth/s/v.mp4' : 'review-videos/s/v.play.mp4'
    const video = {
      id: 'v', extension: 'mp4', name: '第 1 版.mp4', playbackState: 'ready', uploadedBy: editor.user,
      ...(tos && { storageDriver: 'volc-tos', rawKey, smoothKey }),
    }
    const data = { revision: 1, projects: [{ id: 'p', name: '剪辑' }], members: [], stages: [
      { id: 's', kind: '视频初稿', projectId: 'p', videos: [video, { ...video, id: 'v2' }] },
    ] }
    const initial = await readJson('workbench.json', () => null, true)
    await writeJson('workbench.json', data, initial.etag)
    await putObject(rawKey, mp4, 'video/mp4')
    await putObject(smoothKey, 'smooth', 'video/mp4')
    const media = endpoint + '?media=1&stage=s&video=v&quality=smooth'
    assert.equal((await fetch(media + '&download=1')).status, 401)
    const preview = await fetch(media, { headers })
    assert.equal(await preview.text(), 'smooth')
    assert.equal(preview.headers.get('content-disposition'), null)
    const raw = await fetch(media + '&download=1', { headers })
    assert.match(raw.headers.get('content-disposition'), /^attachment;/)
    assert.ok(raw.headers.get('content-disposition').includes(encodeURIComponent(video.name)))
    assert.deepEqual(Buffer.from(await raw.arrayBuffer()), mp4)
    const range = await fetch(media + '&download=1', { headers: { ...headers, range: 'bytes=4-7' } })
    assert.equal(range.status, 206)
    assert.equal(await range.text(), 'ftyp')
    const input = { operation: 'add', id: 'c', videoId: 'v', stageId: 's', text: '', time: 1.25 }
    function send(batch = files, extra = {}, cookie = reviewer.cookie) {
      const form = new FormData()
      form.append('input', JSON.stringify({ ...input, ...extra }))
      for (const file of batch) form.append('files', file)
      return fetch(endpoint + '?commentUpload=1', { method: 'POST', headers: { cookie }, body: form })
    }
    const count = async () => tos
      ? [...bucket.objects.keys()].filter(key => key.startsWith('review-videos/attachments/')).length
      : (await readdir(join(dir, 'review-videos/attachments'))).length
    assert.equal((await send(files, {}, '')).status, 401)
    assert.equal((await send([new File(['<html>'], 'image.png')])).status, 400)
    assert.equal((await send(files, { operation: 'edit' })).status, 400)
    assert.equal((await post('comments.update', { ...input, attachments: [{ url: 'forged' }] }, reviewer.cookie)).status, 400)
    const result = await send()
    const saved = await result.json()
    assert.equal(result.status, 200, saved.error)
    const first = saved.items[0]
    assert.equal(first.accountId, reviewer.user.id)
    assert.equal(first.time, 1.25)
    assert.equal(first.attachments.length, 2)
    assert.equal((await send()).status, 200)
    assert.equal((await send(files, { id: 'bad', time: -1 })).status, 400)
    assert.equal(await count(), 2)
    const editorHeaders = { cookie: editor.cookie }
    const other = await fetch(endpoint + '?comments=1&stage=s&video=v', { headers: editorHeaders })
    assert.deepEqual((await other.json()).items[0].attachments, first.attachments)
    for (const [i, attachment] of first.attachments.entries()) {
      const link = base + attachment.url
      assert.equal((await fetch(link)).status, 401)
      assert.equal((await fetch(link.replace('video=v', 'video=v2'), { headers })).status, 404)
      const download = await fetch(link + '&download=1', { headers: editorHeaders })
      assert.equal(download.headers.get('content-type'), files[i].type)
      assert.ok(download.headers.get('content-disposition').includes(encodeURIComponent(files[i].name)))
      assert.deepEqual(Buffer.from(await download.arrayBuffer()), i === 0 ? png : mp4)
    }
    const clip = await fetch(base + first.attachments[1].url, { headers: { ...headers, range: 'bytes=4-7' } })
    assert.equal(clip.status, 206)
    assert.equal(await clip.text(), 'ftyp')
    const edited = await post('comments.update', { ...input, operation: 'edit', time: 2, revision: saved.revision }, reviewer.cookie)
    const updated = await edited.json()
    assert.equal(updated.items[0].time, 2)
    assert.deepEqual(updated.items[0].attachments, first.attachments)
    const csv = await fetch(endpoint + '?commentsCsv=1&stage=s&video=v', { headers })
    assert.match(await csv.text(), /屏幕截图.png、参考片段.mp4/)
    const deleted = await post('comments.update', { ...input, operation: 'delete', revision: updated.revision }, reviewer.cookie)
    assert.equal(deleted.status, 200)
    assert.equal(await count(), 0)
    assert.equal((await fetch(base + first.attachments[0].url, { headers })).status, 404)
    // 模拟客户端没有收到首个回包。原样重发不重复，换同名图片后重发要保留新图。
    const attempt = commentAttempt(null, '请参考图片', input.time, [{ id: 'a' }])
    await send([files[0]], { id: attempt.id, text: '请参考图片' })
    const retry = commentAttempt(attempt, '请参考图片', input.time, [{ id: 'a' }])
    const more = await send([files[0]], { id: retry.id, text: '请参考图片' })
    const retried = await more.json()
    assert.equal(retried.items.length, 1)
    assert.equal(retried.items[0].text, '请参考图片')
    assert.equal(await count(), 1)
    const changed = commentAttempt(attempt, '请参考图片', input.time, [{ id: 'b' }])
    const replacement = new File([png, 'new'], files[0].name, { type: files[0].type })
    const sent = await send([replacement], { id: changed.id, text: '请参考图片' })
    const after = await sent.json()
    assert.equal(after.items.length, 2)
    const replaced = after.items.find(item => item.id === changed.id)
    const content = await fetch(base + replaced.attachments[0].url, { headers })
    assert.deepEqual(Buffer.from(await content.arrayBuffer()), Buffer.from(await replacement.arrayBuffer()))
    assert.equal(await count(), 2)

    // 删除批注已提交时，即使存储暂时不可用也要同步数量，重启后仍能继续清理。
    const outage = t.mock.method(videoStorage, 'removeMedia', async () => { throw new Error('模拟存储故障') })
    const removed = await post('comments.update', { ...input, id: changed.id, operation: 'delete', revision: after.revision }, reviewer.cookie)
    assert.equal(removed.status, 200)
    assert.equal((await removed.json()).items.length, 1)
    assert.equal((await readJson('workbench.json')).data.stages[0].videos[0].openCommentCount, 1)
    closeDatabase(dir)
    assert.equal((await cleanupExpiredReviewVideos(data)).failedCount, 1)
    assert.equal(await count(), 2)
    outage.mock.restore()
    assert.equal((await cleanupExpiredReviewVideos(data)).failedCount, 0)
    assert.equal(await count(), 1)
    assert.equal((await fetch(base + retried.items[0].attachments[0].url, { headers })).status, 200)
    await removeVideoFiles('s', video)
    assert.equal(await count(), 0)
  })
}
