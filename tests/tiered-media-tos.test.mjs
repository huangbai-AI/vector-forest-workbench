import { selfReview, sendFinal } from './self-review-fixture.mjs'
process.env.VF_OPS_ADMIN_EMAILS = 'zhou@vf.sh'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createMockTosServer } from './mock-tos-server.mjs'
import { reviewChecks } from '../src/studio-model.js'

const runFile = promisify(execFile)

async function buildSampleMp4(dir) {
  const out = join(dir, 'sample-clip.mp4')
  try {
    await runFile('ffmpeg', [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=navy:s=320x240:d=1.2:r=15',
      '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo',
      '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-b:v', '2200k',
      '-c:a', 'aac', '-b:a', '128k', out,
    ], { timeout: 15000 })
    return { bytes: await readFile(out), realFfmpeg: true }
  } catch {
    return { bytes: Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex'), realFfmpeg: false }
  }
}

function createTinyPng(width, height) {
  // 生成真实合法的 PNG（通过 inspectImageBytes 严格校验 IHDR + IEND 宽高比）
  const signature = Buffer.from('89504e470d0a1a0a', 'hex')
  const ihdrData = Buffer.alloc(13)
  ihdrData.writeUInt32BE(width, 0)
  ihdrData.writeUInt32BE(height, 4)
  ihdrData[8] = 8
  ihdrData[9] = 2
  const ihdrLen = Buffer.alloc(4); ihdrLen.writeUInt32BE(13, 0)
  const ihdrType = Buffer.from('IHDR', 'ascii')
  const ihdrCrc = Buffer.alloc(4, 0)
  const idatLen = Buffer.alloc(4); idatLen.writeUInt32BE(4, 0)
  const idatType = Buffer.from('IDAT', 'ascii')
  const idatData = Buffer.from([0x78, 0x9c, 0x03, 0x00])
  const idatCrc = Buffer.alloc(4, 0)
  const iend = Buffer.from('0000000049454e44ae426082', 'hex')
  return 'data:image/png;base64,' + Buffer.concat([
    signature,
    ihdrLen, ihdrType, ihdrData, ihdrCrc,
    idatLen, idatType, idatData, idatCrc,
    iend,
  ]).toString('base64')
}

test('Step 3：审片视频直传 + 内网免流量转码删临时文件 + 过审 3 天清理视频及批注、立项附件 7 天清理、封面草稿/定稿分目录入桶', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workbench-tiered-step3-'))
  const sampleDir = await mkdtemp(join(tmpdir(), 'workbench-sample-mp4-'))
  const mockTos = await createMockTosServer()

  const prevEnv = {
    WORKBENCH_DATA: process.env.WORKBENCH_DATA,
    WORKBENCH_REVIEW_CLEANUP_MS: process.env.WORKBENCH_REVIEW_CLEANUP_MS,
    WORKBENCH_STUDIO_CLEANUP_MS: process.env.WORKBENCH_STUDIO_CLEANUP_MS,
    WORKBENCH_COVER_CLEANUP_MS: process.env.WORKBENCH_COVER_CLEANUP_MS,
    VOLC_TOS_REGION: process.env.VOLC_TOS_REGION,
    VOLC_TOS_BUCKET: process.env.VOLC_TOS_BUCKET,
    VOLC_TOS_PUBLIC_ENDPOINT: process.env.VOLC_TOS_PUBLIC_ENDPOINT,
    VOLC_TOS_INTERNAL_ENDPOINT: process.env.VOLC_TOS_INTERNAL_ENDPOINT,
    VOLC_TOS_ACCESS_KEY_ID: process.env.VOLC_TOS_ACCESS_KEY_ID,
    VOLC_TOS_SECRET_ACCESS_KEY: process.env.VOLC_TOS_SECRET_ACCESS_KEY,
  }

  Object.assign(process.env, {
    VERCEL: '0',
    WORKBENCH_DATA: dir,
    WORKBENCH_REVIEW_CLEANUP_MS: '1500',
    WORKBENCH_STUDIO_CLEANUP_MS: '1500',
    WORKBENCH_COVER_CLEANUP_MS: '1500',
    VOLC_TOS_REGION: mockTos.region,
    VOLC_TOS_BUCKET: mockTos.bucket,
    VOLC_TOS_PUBLIC_ENDPOINT: mockTos.endpoint,
    VOLC_TOS_INTERNAL_ENDPOINT: mockTos.endpoint,
    VOLC_TOS_ACCESS_KEY_ID: mockTos.ak,
    VOLC_TOS_SECRET_ACCESS_KEY: mockTos.sk,
  })

  const { api, runMediaCleanup } = await import('../server.mjs')
  const { closeDatabase } = await import('../db.mjs')
  const { prepareLocalPlayback } = await import('../review.mjs')

  const server = createServer(api)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const endpoint = `${origin}/api/workbench`

  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    closeDatabase(dir)
    await mockTos.close()
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    await rm(dir, { recursive: true, force: true }).catch(() => {})
    await rm(sampleDir, { recursive: true, force: true }).catch(() => {})
  })

  async function post(action, input = {}, cookie = '', extra = {}) {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify({ action, input, ...extra }),
    })
    return {
      status: res.status,
      data: await res.json(),
      cookie: res.headers.get('set-cookie')?.split(';')[0] || '',
    }
  }

  async function get(query = '', cookie = '') {
    const res = await fetch(endpoint + query, { headers: cookie ? { cookie } : {}, redirect: 'manual' })
    const isJson = (res.headers.get('content-type') || '').includes('application/json')
    return {
      status: res.status,
      headers: res.headers,
      data: isJson ? await res.json() : null,
    }
  }

  const regA = await post('account.register', { name: '黄白', email: 'hb@vf.sh', password: 'password-2026' })
  const regB = await post('account.register', { name: '审核小周', email: 'zhou@vf.sh', password: 'password-2026' })
  assert.equal(regA.status, 200)
  const cookieA = regA.cookie
  const cookieB = regB.cookie
  const userA = regA.data.user
  const userB = regB.data.user

  let ws = (await get('', cookieA)).data
  const created = await post('project.save', {
    name: '分层存储全链路项目', month: '2026-12', category: 'AIGC 类', status: '已排期',
    ownerId: userA.id, reviewerId: userB.id, platforms: ['抖音', '小红书'], link: '', note: '',
  }, cookieA, { revision: ws.revision })
  assert.equal(created.status, 200)
  ws = created.data
  const project = ws.projects[0]
  const fineStage = ws.stages.find(s => s.projectId === project.id && s.kind === '视频初稿')

  await t.test('1. 审片视频预签名直传 TOS + 内网免流量压流畅版且本地 0 残留 + 302 签名直链 Range 秒播 + 过审 3 天清理视频及 SQLite 批注', async () => {
    const sample = await buildSampleMp4(sampleDir)
    const begin = await post('video.begin', {
      stageId: fineStage.id,
      name: 'v1-master.mp4',
      size: sample.bytes.length,
      resumable: true,
    }, cookieA)
    assert.equal(begin.status, 200)
    assert.equal(begin.data.driver, 'volc-tos')
    assert.equal(begin.data.uploadMode, 'single')
    assert.match(begin.data.rawKey, new RegExp(`^review-videos/raw/${fineStage.id}/`))

    // 模拟浏览器直接 PUT 到火山云 TOS 预签名 URL
    const directPut = await fetch(begin.data.uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'video/mp4' },
      body: sample.bytes,
    })
    assert.equal(directPut.status, 200)

    const committed = await post('video.commit', {
      stageId: fineStage.id,
      videoId: begin.data.id,
      name: 'v1-master.mp4',
      size: sample.bytes.length,
      resumable: true,
    }, cookieA)
    assert.equal(committed.status, 200)
    const videoRec = committed.data.stages.find(s => s.id === fineStage.id).videos[0]
    assert.equal(videoRec.storageDriver, 'volc-tos')

    if (sample.realFfmpeg) {
      const playRes = await prepareLocalPlayback(fineStage.id, videoRec)
      assert.equal(playRes.playbackState, 'ready')
      assert.ok(mockTos.objects.has(`review-videos/smooth/${fineStage.id}/${videoRec.id}.mp4`))
    }

    // 核验服务器本地 WORKBENCH_DATA 下没有残留任何 review-videos 视频文件
    const localVideoEntries = await readdir(join(dir, 'review-videos')).catch(() => [])
    assert.deepEqual(localVideoEntries, [])

    // 核验右上角存储状态条接口返回火山云桶审片占用 + 本地盘剩余
    const storageRes = await get('?reviewStorage=1', cookieA)
    assert.equal(storageRes.status, 200)
    assert.equal(storageRes.data.mode, 'volc-tos')
    assert.ok(storageRes.data.tosReviewBytes >= sample.bytes.length)
    assert.ok(Number.isFinite(storageRes.data.freeBytes))

    // 播放器请求 media=1 时返回 302 跳转至上海存储桶签名直链，支持 Range 秒定位
    const mediaRedirect = await get(`?media=1&stage=${fineStage.id}&video=${videoRec.id}&quality=original`, cookieA)
    assert.equal(mediaRedirect.status, 302)
    const signedPlayUrl = mediaRedirect.headers.get('location')
    assert.ok(signedPlayUrl.includes('X-Amz-Signature='))
    const rangeFetch = await fetch(signedPlayUrl, { headers: { Range: 'bytes=0-15' } })
    assert.equal(rangeFetch.status, 206)
    assert.equal((await rangeFetch.arrayBuffer()).byteLength, 16)

    // 添加时间点文字批注并解决、提审、审核通过
    const noteId = '11111111-2222-4333-8444-555555555555'
    const addedNote = await post('comments.update', {
      stageId: fineStage.id, videoId: videoRec.id, operation: 'add', id: noteId, time: 0.5, text: '片头花字再放大一点', revision: 0,
    }, cookieB)
    assert.equal(addedNote.status, 200)
    await post('comments.update', {
      stageId: fineStage.id, videoId: videoRec.id, operation: 'status', id: noteId, resolved: true, revision: addedNote.data.revision,
    }, cookieA)

    await selfReview(post, fineStage.id, videoRec.id, cookieA)
    const sub = await post('review.submit', {
      stageId: fineStage.id, videoId: videoRec.id, requireChecks: true, selfChecks: reviewChecks.fine.map(([k]) => k),
    }, cookieA)
    assert.equal(sub.status, 200)
    await sendFinal(post, fineStage.id, videoRec.id, cookieA)
    const dec = await post('review.decide', {
      stageId: fineStage.id, videoId: videoRec.id, decision: 'approved',
    }, cookieB)
    assert.equal(dec.status, 200)

    // 推进满 3 天清理期限：删除原片、流畅版与批注，保留审核结论
    const internal = process.env.VOLC_TOS_INTERNAL_ENDPOINT
    try {
      process.env.VOLC_TOS_INTERNAL_ENDPOINT = 'http://127.0.0.1:1'
      assert.equal((await runMediaCleanup(Date.now() + 5000)).reviewCleaned, 0)
      assert.equal((await get(`?comments=1&stage=${fineStage.id}&video=${videoRec.id}`, cookieA)).data.items.length, 1)
    } finally { process.env.VOLC_TOS_INTERNAL_ENDPOINT = internal }
    const cleanupRes = await runMediaCleanup(Date.now() + 5000)
    assert.equal(cleanupRes.reviewCleaned, 1)
    assert.equal(mockTos.objects.has(`review-videos/raw/${fineStage.id}/${videoRec.id}.mp4`), false)
    assert.equal(mockTos.objects.has(`review-videos/smooth/${fineStage.id}/${videoRec.id}.mp4`), false)

    const notesAfterCleanup = await get(`?comments=1&stage=${fineStage.id}&video=${videoRec.id}`, cookieA)
    assert.equal(notesAfterCleanup.status, 200)
    assert.equal(notesAfterCleanup.data.items.length, 0)

    const wsAfterCleanup = (await get('', cookieA)).data
    const stAfter = wsAfterCleanup.stages.find(s => s.id === fineStage.id)
    assert.equal(stAfter.archivedVideos.length, 1)
    assert.equal(stAfter.archivedVideos[0].review.status, 'approved')
  })

  await t.test('2. 大于 8MB 的大视频走 S3 V4 分片直传 + 断网续传复用已传分片 + 服务端自动合并入桶', async () => {
    const bigBytes = Buffer.alloc(9 * 1024 * 1024, 0x41) // 9MB -> 2 parts (8MB + 1MB)
    const begin1 = await post('video.begin', {
      stageId: fineStage.id, name: 'large-cut.mp4', size: bigBytes.length, resumable: true,
    }, cookieA)
    assert.equal(begin1.status, 200)
    assert.equal(begin1.data.uploadMode, 'multipart')
    assert.equal(begin1.data.totalParts, 2)

    // 仅上传第 1 分片后模拟断网重连，重新调用 video.begin 核验云端断点
    const p1 = await fetch(begin1.data.partUrls[1], { method: 'PUT', body: bigBytes.subarray(0, 8 * 1024 * 1024) })
    assert.equal(p1.status, 200)

    const beginResume = await post('video.begin', {
      stageId: fineStage.id, name: 'large-cut.mp4', size: bigBytes.length, resumable: true,
      checkpoint: { id: begin1.data.id },
    }, cookieA)
    assert.equal(beginResume.status, 200)
    assert.equal(beginResume.data.id, begin1.data.id)
    assert.equal(beginResume.data.uploadedParts.length, 1)
    assert.equal(beginResume.data.uploadedParts[0].partNumber, 1)

    // 继续上传剩余的第 2 分片并提交合并（故意不传客户端 parts ETag，验证服务端内网 ListParts 兜底合并！）
    const p2 = await fetch(beginResume.data.partUrls[2], { method: 'PUT', body: bigBytes.subarray(8 * 1024 * 1024) })
    assert.equal(p2.status, 200)

    const commitRes = await post('video.commit', {
      stageId: fineStage.id, videoId: beginResume.data.id, name: 'large-cut.mp4', size: bigBytes.length, resumable: true,
    }, cookieA)
    assert.equal(commitRes.status, 200)
    assert.equal(mockTos.objects.get(begin1.data.rawKey)?.bytes.length, bigBytes.length)
  })

  await t.test('3. 立项附件存入 studio-temp/<fileId>，在用项目永久保留，移除满 7 天自动从桶内清理', async () => {
    const keepBody = Buffer.from('STUDIO_ACTIVE_DEMO_CLIP')
    const dropBody = Buffer.from('STUDIO_REMOVED_DEMO_CLIP')

    const upKeep = await fetch(`${endpoint}?studioFile=1&projectId=${project.id}&key=demo&name=keep.mp4`, {
      method: 'PUT',
      headers: { Cookie: cookieA, 'Content-Length': String(keepBody.length) },
      body: keepBody,
    })
    assert.equal(upKeep.status, 201)
    const keepFile = await upKeep.json()

    const upDrop = await fetch(`${endpoint}?studioFile=1&projectId=${project.id}&key=demo&name=drop.mp4`, {
      method: 'PUT',
      headers: { Cookie: cookieA, 'Content-Length': String(dropBody.length) },
      body: dropBody,
    })
    assert.equal(upDrop.status, 201)
    const dropFile = await upDrop.json()

    assert.ok(mockTos.objects.has(`studio-temp/${keepFile.id}`))
    assert.ok(mockTos.objects.has(`studio-temp/${dropFile.id}`))

    // 先把两个附件关联到项目，再移除 dropFile
    let curWs = (await get('', cookieA)).data
    const attachBoth = await post('workflow.step', {
      key: 'demo', files: [keepFile, dropFile],
    }, cookieA, { id: project.id, revision: curWs.revision })
    assert.equal(attachBoth.status, 200)

    const detachOne = await post('workflow.step', {
      key: 'demo', files: [keepFile],
    }, cookieA, { id: project.id, revision: attachBoth.data.revision })
    assert.equal(detachOne.status, 200)

    // 下载在用附件：返回 302 签名直链
    const dlKeep = await get(`?studioFile=${keepFile.id}&projectId=${project.id}`, cookieA)
    assert.equal(dlKeep.status, 302)
    assert.match(dlKeep.headers.get('location'), /studio-temp/)

    // 推进超过 7 天清理期限：移除的 dropFile 从桶内删除，在用的 keepFile 永久保留
    const internal = process.env.VOLC_TOS_INTERNAL_ENDPOINT
    try {
      process.env.VOLC_TOS_INTERNAL_ENDPOINT = 'http://127.0.0.1:1'
      assert.equal((await runMediaCleanup(Date.now() + 5000)).studioCleaned, 0)
      assert.ok(mockTos.objects.has(`studio-temp/${dropFile.id}`))
    } finally { process.env.VOLC_TOS_INTERNAL_ENDPOINT = internal }
    const cleaned = await runMediaCleanup(Date.now() + 5000)
    assert.equal(cleaned.studioCleaned, 1)
    assert.equal(mockTos.objects.has(`studio-temp/${dropFile.id}`), false)
    assert.equal(mockTos.objects.has(`studio-temp/${keepFile.id}`), true)
  })

  await t.test('4. 封面草稿存入 covers/drafts/，定稿后竖版 + 16:9 + 4:3 三画幅转入 covers/final/<projectId>/ 永久保留，落选草稿 2 天自动清理', async () => {
    const verticalA = createTinyPng(600, 800)   // 3:4
    const verticalB = createTinyPng(600, 800)   // 3:4
    const horiz16x9 = createTinyPng(1600, 900)  // 16:9
    const horiz4x3 = createTinyPng(1200, 900)   // 4:3

    // 保存两版未定稿草稿 -> 均应落在 covers/drafts/
    const saveDraft1 = await fetch(`${endpoint}?cover=layout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({ projectId: project.id, ratio: '3:4', image: verticalA, coverTitle: '草稿一', finalize: false }),
    })
    assert.equal(saveDraft1.status, 200)
    const draft1 = (await saveDraft1.json()).item
    const draft1ImgId = new URL(draft1.imageUrl, origin).searchParams.get('coverImage')
    assert.ok(mockTos.objects.has(`covers/drafts/${draft1ImgId}`))

    const saveDraft2 = await fetch(`${endpoint}?cover=layout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({ projectId: project.id, ratio: '3:4', image: verticalB, coverTitle: '定稿二', finalize: false }),
    })
    assert.equal(saveDraft2.status, 200)
    const draft2 = (await saveDraft2.json()).item
    const draft2ImgId = new URL(draft2.imageUrl, origin).searchParams.get('coverImage')
    assert.ok(mockTos.objects.has(`covers/drafts/${draft2ImgId}`))

    // 将 draft2 设为定稿，并补齐 16:9 与 4:3 横版
    const finRes = await post('cover.finalize', { id: draft2.id, projectId: project.id, docKey: `project:${project.id}` }, cookieA)
    assert.equal(finRes.status, 200)

    const saveHoriz = await fetch(`${endpoint}?cover=layout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({
        projectId: project.id,
        id: draft2.id,
        images: { '16:9': horiz16x9, '4:3': horiz4x3 },
        finalize: true,
      }),
    })
    assert.equal(saveHoriz.status, 200)
    const finalItem = (await saveHoriz.json()).item
    const h16Id = new URL(finalItem.variants['16:9'].imageUrl, origin).searchParams.get('coverImage')
    const h43Id = new URL(finalItem.variants['4:3'].imageUrl, origin).searchParams.get('coverImage')

    // 核验定稿三画幅均已在 covers/final/<projectId>/，且原 drafts 下的 draft2 已被转移清掉
    assert.equal(mockTos.objects.has(`covers/drafts/${draft2ImgId}`), false)
    assert.ok(mockTos.objects.has(`covers/final/${project.id}/${draft2ImgId}`))
    assert.ok(mockTos.objects.has(`covers/final/${project.id}/${h16Id}`))
    assert.ok(mockTos.objects.has(`covers/final/${project.id}/${h43Id}`))

    const bucket = process.env.VOLC_TOS_BUCKET
    try {
      delete process.env.VOLC_TOS_BUCKET
      assert.equal((await runMediaCleanup(Date.now() + 5000)).coverCleaned, 0)
    } finally { process.env.VOLC_TOS_BUCKET = bucket }
    // 推进超过 2 天：落选的 draft1 自动从 covers/drafts/ 删除，定稿三画幅永久保留且仍可正常读取
    const cleaned = await runMediaCleanup(Date.now() + 5000)
    assert.equal(cleaned.coverCleaned, 1)
    assert.equal(mockTos.objects.has(`covers/drafts/${draft1ImgId}`), false)
    assert.equal(mockTos.objects.has(`covers/final/${project.id}/${draft2ImgId}`), true)
    assert.equal(mockTos.objects.has(`covers/final/${project.id}/${h16Id}`), true)
    assert.equal(mockTos.objects.has(`covers/final/${project.id}/${h43Id}`), true)

    const imgFetch = await fetch(`${origin}${finalItem.imageUrl}`, { headers: { Cookie: cookieA } })
    assert.equal(imgFetch.status, 200)
    assert.equal(imgFetch.headers.get('content-type'), 'image/png')
  })
  await t.test('启用云桶后，旧本地草稿仍可读，定稿后入桶', async () => {
    const bucket = process.env.VOLC_TOS_BUCKET
    let draft
    try {
      delete process.env.VOLC_TOS_BUCKET
      const res = await fetch(`${endpoint}?cover=layout`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ projectId: project.id, ratio: '3:4', image: createTinyPng(600,800), coverTitle:'旧稿', finalize:false }),
      })
      assert.equal(res.status, 200)
      draft = (await res.json()).item
    } finally { process.env.VOLC_TOS_BUCKET = bucket }
    const res = await fetch(origin + draft.imageUrl, { headers: { Cookie: cookieA } })
    assert.equal(res.status, 200)
    assert.ok((await res.arrayBuffer()).byteLength)
    const final = await post('cover.finalize', { id: draft.id, projectId: project.id, docKey: 'project:' + project.id }, cookieA)
    assert.equal(final.status, 200)
    const img = new URL(draft.imageUrl,origin).searchParams.get('coverImage')
    assert.ok(mockTos.objects.has('covers/final/' + project.id + '/' + img))
  })
})
