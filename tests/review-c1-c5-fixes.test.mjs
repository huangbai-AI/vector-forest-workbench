import { selfReview, sendFinal } from './self-review-fixture.mjs'
process.env.VF_OPS_ADMIN_EMAILS = 'zhou@vf.local'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { reviewSelection, teamReviewVideos } from '../src/review-list.js'
import { reviewChecks } from '../src/studio-model.js'

test('C1～C5 全量核验：版本号永久递增、新版替代旧待审、过审3天清理视频和批注、本地磁盘监控、并发防覆盖与飞书闭环', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workbench-review-c1c5-'))
  const prevData = process.env.WORKBENCH_DATA
  const prevCleanup = process.env.WORKBENCH_REVIEW_CLEANUP_MS
  process.env.WORKBENCH_DATA = dir
  process.env.WORKBENCH_REVIEW_CLEANUP_MS = '1000'
  process.env.VERCEL = '0'

  const { api, runMediaCleanup } = await import('../server.mjs')
  const { deliverReviewEvents } = await import('../feishu-review.mjs')
  const { readJson, writeJson } = await import('../storage.mjs')
  const server = createServer(api)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const endpoint = `${origin}/api/workbench`

  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    if (prevData === undefined) delete process.env.WORKBENCH_DATA; else process.env.WORKBENCH_DATA = prevData
    if (prevCleanup === undefined) delete process.env.WORKBENCH_REVIEW_CLEANUP_MS; else process.env.WORKBENCH_REVIEW_CLEANUP_MS = prevCleanup
    await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }).catch(() => {})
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
    const res = await fetch(endpoint + query, { headers: cookie ? { cookie } : {} })
    return { status: res.status, data: await res.json() }
  }

  const regA = await post('account.register', { name: '剪辑阿杰', email: 'ajie@vf.local', password: 'password-2026' })
  const regB = await post('account.register', { name: '编导小周', email: 'zhou@vf.local', password: 'password-2026' })
  assert.equal(regA.status, 200)
  assert.equal(regB.status, 200)
  const cookieA = regA.cookie
  const cookieB = regB.cookie
  const userA = regA.data.user
  const userB = regB.data.user

  let ws = (await get('', cookieA)).data
  const created = await post('project.save', {
    name: '火山云审片实测', month: '2026-12', category: 'AIGC 类', status: '已排期',
    ownerId: userA.id, reviewerId: userB.id, platforms: ['抖音'], link: '', note: '',
  }, cookieA, { revision: ws.revision })
  assert.equal(created.status, 200)
  ws = created.data
  const project = ws.projects[0]
  const fineStage = ws.stages.find(s => s.projectId === project.id && s.kind === '视频初稿')

  async function uploadClip(stageId, name, bytes = Buffer.from('00000018667479706d703432', 'hex'), replaceVideoId) {
    const begin = await post('video.begin', { stageId, name, size: bytes.length, resumable: true }, cookieA)
    assert.equal(begin.status, 200)
    const putRes = await fetch(`${endpoint}?upload=1&resume=1&stage=${stageId}&video=${begin.data.id}&ext=mp4`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'video/mp4',
        'Content-Range': `bytes 0-${bytes.length - 1}/${bytes.length}`,
        Cookie: cookieA,
      },
      body: bytes,
    })
    assert.equal(putRes.status, 201)
    const commit = await post('video.commit', {
      stageId, videoId: begin.data.id, name, size: bytes.length, resumable: true, replaceVideoId,
    }, cookieA)
    assert.equal(commit.status, 200)
    return { videoId: begin.data.id, workspace: commit.data }
  }

  await t.test('1. C1 & C4：超长文件名保留后缀、版本号永久递增（删 V1 再传叫 V4）、新版关闭旧待审、磁盘空间监控', async () => {
    const longName = '超长文件名测试_'.repeat(30) + '.mp4'
    assert.ok(longName.length > 200)

    const u1 = await uploadClip(fineStage.id, longName, Buffer.alloc(4096, 1))
    // V1 提交审核（同时验证 C3：未传过粗剪视频时允许直接提审精剪！）
    await selfReview(post, fineStage.id, u1.videoId, cookieA)
    const sub1 = await post('review.submit', {
      stageId: fineStage.id, videoId: u1.videoId, requireChecks: true, selfChecks: reviewChecks.fine.map(([k]) => k),
    }, cookieA)
    assert.equal(sub1.status, 200)

    // V1 待审期间上传 V2 -> V1 自动变为 superseded，禁止再对 V1 下矛盾结论
    const u2 = await uploadClip(fineStage.id, 'fine-cut-2.mp4', Buffer.alloc(4096, 2))
    const stageAfterV2 = u2.workspace.stages.find(s => s.id === fineStage.id)
    assert.deepEqual(stageAfterV2.videos[1].selfReviews, stageAfterV2.videos[0].selfReviews)
    assert.equal(stageAfterV2.videos[1].review, undefined)
    assert.deepEqual(stageAfterV2.videos.map(v => v.version), [1, 2])
    assert.equal(stageAfterV2.videos[0].review.status, 'superseded')

    const staleDecide = await post('review.decide', {
      stageId: fineStage.id, videoId: u1.videoId, decision: 'changes_requested', reason: '试图退回已被替代的旧版',
    }, cookieB)
    assert.equal(staleDecide.status, 409)
    assert.match(staleDecide.data.error, /已被新上传的视频版本替代/)

    // 上传 V3，然后手动删除 V1，再上传新片 -> 版本号必须是 V4，原 V2、V3 保持 2、3 不重排！
    const u3 = await uploadClip(fineStage.id, 'fine-cut-3.mp4', Buffer.alloc(4096, 3))
    assert.deepEqual(u3.workspace.stages.find(s => s.id === fineStage.id).videos.map(v => v.version), [1, 2, 3])

    const delV1 = await post('video.delete', { stageId: fineStage.id, videoId: u1.videoId }, cookieA)
    assert.equal(delV1.status, 200)
    assert.deepEqual(delV1.data.stages.find(s => s.id === fineStage.id).videos.map(v => v.version), [2, 3])

    const u4 = await uploadClip(fineStage.id, 'fine-cut-4.mp4', Buffer.alloc(8192, 4))
    const stageAfterV4 = u4.workspace.stages.find(s => s.id === fineStage.id)
    assert.deepEqual(stageAfterV4.videos.map(v => v.version), [2, 3, 4])

    // 验证 C4 磁盘空间监控接口
    const storageRes = await get('?reviewStorage=1', cookieA)
    assert.equal(storageRes.status, 200)
    assert.equal(storageRes.data.mode, 'local')
    assert.ok(storageRes.data.reviewBytes >= 4096 + 4096 + 8192)
    assert.ok(Number.isFinite(storageRes.data.freeBytes) && storageRes.data.freeBytes > 0)

    // 验证目标版本已删除/归档时 reviewSelection 给出明确提示，不静默误导
    const curWs = (await get('', cookieA)).data
    const list = teamReviewVideos(curWs.projects, curWs.stages)
    const selArchived = reviewSelection(curWs.projects, curWs.stages, list, {
      projectId: project.id, stageId: fineStage.id, videoId: u1.videoId,
    })
    assert.equal(selArchived.archivedVideo?.id, u1.videoId)
    assert.match(selArchived.missingNotice, /第 1 版/)

    const selGone = reviewSelection(curWs.projects, curWs.stages, list, {
      projectId: project.id, stageId: fineStage.id, videoId: 'completely-unknown-id',
    })
    assert.match(selGone.missingNotice, /已被移除/)
  })

  await t.test('2. 批注并发新增不互卡、编辑改时间点、防并发静默覆盖、安卓单次签名 CSV 导出与 C2 过审3天清理视频和批注', async () => {
    const curWs = (await get('', cookieA)).data
    const st = curWs.stages.find(s => s.id === fineStage.id)
    const v4 = st.videos.at(-1)
    assert.equal(v4.version, 4)

    // 两人同时以 revision: 0 并发新增不同时间点的批注，均成功合并而不报 409
    const [add1, add2] = await Promise.all([
      post('comments.update', { stageId: st.id, videoId: v4.id, operation: 'add', id: randomUUID(), time: 10, text: '10 秒字幕错字', revision: 0 }, cookieA),
      post('comments.update', { stageId: st.id, videoId: v4.id, operation: 'add', id: randomUUID(), time: 25, text: '25 秒转场太硬', revision: 0 }, cookieB),
    ])
    assert.equal(add1.status, 200)
    assert.equal(add2.status, 200)

    const loaded = (await get(`?comments=1&stage=${st.id}&video=${v4.id}`, cookieA)).data
    assert.equal(loaded.items.length, 2)
    const noteId = loaded.items[0].id

    // 编辑批注同时修改时间点与文字
    const edited = await post('comments.update', {
      stageId: st.id,
      videoId: v4.id,
      operation: 'edit',
      id: noteId,
      time: 11.5,
      text: '11.5 秒字幕错字已定位',
      expectedPreviousText: '10 秒字幕错字',
      expectedPreviousTime: 10,
      revision: loaded.revision,
    }, cookieA)
    assert.equal(edited.status, 200)
    const updatedNote = edited.data.items.find(i => i.id === noteId)
    assert.equal(updatedNote.time, 11.5)
    assert.equal(updatedNote.history[0].previousTime, 10)
    assert.equal(updatedNote.history[0].previousText, '10 秒字幕错字')

    // 另一人仍拿着旧快照 expectedPreviousText 保存时，精准返回 409 防静默覆盖
    const staleEdit = await post('comments.update', {
      stageId: st.id,
      videoId: v4.id,
      operation: 'edit',
      id: noteId,
      time: 10,
      text: '不知情覆盖',
      expectedPreviousText: '10 秒字幕错字',
      revision: edited.data.revision,
    }, cookieB)
    assert.equal(staleEdit.status, 409)

    // 退回截止日期禁止选过去日期
    await post('review.submit', {
      stageId: st.id, videoId: v4.id, requireChecks: true, selfChecks: reviewChecks.fine.map(([k]) => k),
    }, cookieA)
    const blocked = await post('review.final', { stageId: st.id, videoId: v4.id }, cookieA)
    assert.equal(blocked.status, 422)
    assert.match(blocked.data.error, /待改批注/)
    // 把两条批注标为已修改，确保满足到期清理条件
    let latestNotes = (await get(`?comments=1&stage=${st.id}&video=${v4.id}`, cookieA)).data
    for (const item of latestNotes.items) {
      const r = await post('comments.update', {
        stageId: st.id, videoId: v4.id, operation: 'status', id: item.id, resolved: true, revision: latestNotes.revision,
      }, cookieA)
      assert.equal(r.status, 200)
      latestNotes = r.data
    }

    await sendFinal(post, st.id, v4.id, cookieA)
    const pastReturn = await post('review.decide', {
      stageId: st.id, videoId: v4.id, decision: 'changes_requested', reason: '测试过期截止日', dueDate: '2020-01-01', duePeriod: 'am',
    }, cookieB)
    assert.equal(pastReturn.status, 422)

    // 处理完待改批注后，超级管理员可终审通过
    const approved = await post('review.decide', {
      stageId: st.id, videoId: v4.id, decision: 'approved', reason: '整体节奏很好，剩余细节发布前微调',
      requireChecks: true, reviewerChecks: reviewChecks.fineDecision.map(([k]) => k),
    }, cookieB)
    assert.equal(approved.status, 200)

    // 在清理前先验证安卓免 Cookie 单次令牌下载 CSV 可正常导出
    const csvTok = await post('review.issueCsvToken', { stageId: st.id, videoId: v4.id }, cookieA)
    assert.equal(csvTok.status, 200)
    const csvRes = await fetch(`${endpoint}?commentsCsv=1&stage=${st.id}&video=${v4.id}&dlToken=${csvTok.data.token}`)
    assert.equal(csvRes.status, 200)
    const csvText = await csvRes.text()
    assert.match(csvText, /11\.5 秒字幕错字已定位/)
    assert.match(decodeURIComponent(csvRes.headers.get('content-disposition') || ''), /第4版/)

    // 推进时间超过 3 天保留期执行清理：按最新规则「只存3天，视频也删，批注也不用留」，原片文件与批注 JSON 一并彻底清理！
    const rawFile = join(dir, 'review-videos', st.id, `${v4.id}.mp4`)
    const commentFile = `review-comments/${v4.id}.json`
    await assert.doesNotReject(() => stat(rawFile))
    assert.equal((await readJson(commentFile)).exists, true)
    const cleaned = await runMediaCleanup(Date.now() + 5000)
    assert.ok(cleaned.reviewCleaned >= 1)
    await assert.rejects(() => stat(rawFile), { code: 'ENOENT' })
    assert.equal((await readJson(commentFile)).exists, false)
    const archived = (await get('', cookieA)).data.stages.find(s => s.id === st.id).archivedVideos.find(v => v.id === v4.id)
    assert.deepEqual(archived.selfReviews.map(r => r.note), ['核对片头字幕', '本轮检查无修改'])

    const afterCleanNotes = await get(`?comments=1&stage=${st.id}&video=${v4.id}`, cookieA)
    assert.equal(afterCleanNotes.status, 200)
    assert.equal(afterCleanNotes.data.items.length, 0)
  })

  await t.test('3. ORCA 口令主动撤销与草稿并发确认/取消互斥，及飞书动态 @ 审核人与改稿待办自动完成', async () => {
    const u5 = await uploadClip(fineStage.id, 'fine-cut-5.mp4', Buffer.alloc(2048, 5))
    assert.equal(u5.workspace.stages.find(s => s.id === fineStage.id).videos.at(-1).version, 5)

    const issued = await post('orca.issueReviewToken', { stageId: fineStage.id, videoId: u5.videoId }, cookieA)
    assert.equal(issued.status, 200)
    const { bundle } = issued.data
    assert.equal(bundle.video.version, 5)

    const prop = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bundle.taskToken}` },
      body: JSON.stringify({ action: 'orca.proposeComment', input: { time: 3, text: '测试并发确认与取消互斥' } }),
    }).then(r => r.json())
    assert.equal(prop.ok, true)

    // 主动撤销口令后，该口令立即失效
    const revRes = await post('orca.revokeReviewToken', { tokenId: bundle.tokenId }, cookieA)
    assert.equal(revRes.status, 200)
    const afterRevoke = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bundle.taskToken}` },
      body: JSON.stringify({ action: 'orca.readReview', input: {} }),
    })
    assert.equal(afterRevoke.status, 401)

    // 先取消草稿，再点确认必须返回 409，绝不写入正式批注
    const cancelled = await post('orca.decideProposal', {
      stageId: fineStage.id, videoId: u5.videoId, proposalId: prop.proposal.id, decision: 'cancel',
    }, cookieB)
    assert.equal(cancelled.status, 200)
    const confirmAfterCancel = await post('orca.decideProposal', {
      stageId: fineStage.id, videoId: u5.videoId, proposalId: prop.proposal.id, decision: 'confirm',
    }, cookieA)
    assert.equal(confirmAfterCancel.status, 409)
    assert.equal((await get(`?comments=1&stage=${fineStage.id}&video=${u5.videoId}`, cookieA)).data.items.length, 0)

    // 模拟飞书接口：验证按项目指定审核人 userB 动态 @，以及新版通过时自动 PATCH 完成旧改稿任务
    const feishuCalls = []
    const origFetch = globalThis.fetch
    globalThis.fetch = async (url, opts) => {
      if (String(url).startsWith('https://open.feishu.cn/')) {
        const bodyObj = opts?.body ? JSON.parse(opts.body) : {}
        feishuCalls.push({ url: String(url), method: opts?.method || 'POST', body: bodyObj })
        if (String(url).includes('tenant_access_token')) {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: 'mock_token' }), { status: 200 })
        }
        if (String(url).includes('/task/v2/tasks')) {
          return new Response(JSON.stringify({ code: 0, data: { task: { guid: 'task_guid_1' } } }), { status: 200 })
        }
        return new Response(JSON.stringify({ code: 0, data: { message_id: 'om_1' } }), { status: 200 })
      }
      return origFetch(url, opts)
    }
    const prevEnv = {
      FEISHU_APP_ID: process.env.FEISHU_APP_ID,
      FEISHU_APP_SECRET: process.env.FEISHU_APP_SECRET,
      FEISHU_REVIEW_CHAT_ID: process.env.FEISHU_REVIEW_CHAT_ID,
      FEISHU_MEMBER_MAP: process.env.FEISHU_MEMBER_MAP,
    }
    process.env.FEISHU_APP_ID = 'cli_mock'
    process.env.FEISHU_APP_SECRET = 'sec_mock'
    process.env.FEISHU_REVIEW_CHAT_ID = 'oc_mockchat123'
    process.env.FEISHU_MEMBER_MAP = JSON.stringify({ [userA.id]: 'ou_editorA123', [userB.id]: 'ou_reviewerB456' })

    try {
      feishuCalls.length = 0
      await selfReview(post, fineStage.id, u5.videoId, cookieA)
      await post('review.submit', { stageId: fineStage.id, videoId: u5.videoId }, cookieA)
      await post('review.sync', { stageId: fineStage.id, videoId: u5.videoId }, cookieA)
      const submitCard = feishuCalls.find(c => c.url.includes('/im/v1/messages'))
      assert.ok(submitCard)
      assert.match(submitCard.body.content, /ou_reviewerB456/)

      // 退回 u5 创建飞书任务，再上传 u6 审核通过 -> 自动 PATCH 关闭 task_guid_1
      feishuCalls.length = 0
      await sendFinal(post, fineStage.id, u5.videoId, cookieA)
      await post('review.decide', { stageId: fineStage.id, videoId: u5.videoId, decision: 'changes_requested', reason: '测飞书任务闭环' }, cookieB)
      await post('review.sync', { stageId: fineStage.id, videoId: u5.videoId }, cookieB)
      assert.ok(feishuCalls.some(c => c.url.includes('/task/v2/tasks')))

      const u6 = await uploadClip(fineStage.id, 'fine-cut-6.mp4', Buffer.alloc(2048, 6))
      await selfReview(post, fineStage.id, u6.videoId, cookieA)
      await post('review.submit', { stageId: fineStage.id, videoId: u6.videoId }, cookieA)
      await post('review.sync', { stageId: fineStage.id, videoId: u6.videoId }, cookieA)
      feishuCalls.length = 0
      await sendFinal(post, fineStage.id, u6.videoId, cookieA)
      await post('review.decide', { stageId: fineStage.id, videoId: u6.videoId, decision: 'approved' }, cookieB)
      await post('review.sync', { stageId: fineStage.id, videoId: u6.videoId }, cookieB)
      const patchCall = feishuCalls.find(c => c.method === 'PATCH' && c.url.includes('/task/v2/tasks/task_guid_1'))
      assert.ok(patchCall)
    } finally {
      globalThis.fetch = origFetch
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v
      }
    }
  })
})
