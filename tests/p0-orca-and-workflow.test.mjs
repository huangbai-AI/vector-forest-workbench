import { selfReview, sendFinal } from './self-review-fixture.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { nextHandoverActions, releaseDeliverables, reviewChecks } from '../src/studio-model.js'

test('P0 全链路验收：邀请制与撤权断连、三表串联与改期冲突、审核必检与终审权限、ORCA 短期凭证与确认写回', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-p0-suite-'))
  const prevData = process.env.WORKBENCH_DATA
  const prevInvite = process.env.WORKBENCH_INVITE_ONLY
  const prevTeam = process.env.WORKBENCH_TEAM_ACCOUNTS

  process.env.WORKBENCH_DATA = directory
  process.env.WORKBENCH_INVITE_ONLY = '1'
  process.env.WORKBENCH_TEAM_ACCOUNTS = JSON.stringify([
    ['admin@vf.test', '黄白', 'admin-pass-2026', 'admin'],
    ['editor@vf.test', '剪辑小张', 'editor-pass-2026', 'member'],
    ['director@vf.test', '编导小王', 'director-pass-2026', 'reviewer'],
  ])

  const { api } = await import('../server.mjs')
  const { writeJson, readJson } = await import('../storage.mjs')
  const server = createServer(api)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    if (prevData === undefined) delete process.env.WORKBENCH_DATA; else process.env.WORKBENCH_DATA = prevData
    if (prevInvite === undefined) delete process.env.WORKBENCH_INVITE_ONLY; else process.env.WORKBENCH_INVITE_ONLY = prevInvite
    if (prevTeam === undefined) delete process.env.WORKBENCH_TEAM_ACCOUNTS; else process.env.WORKBENCH_TEAM_ACCOUNTS = prevTeam
    await rm(directory, { recursive: true, force: true })
  })

  const baseUrl = 'http://127.0.0.1:' + server.address().port
  const endpoint = baseUrl + '/api/workbench'

  async function post(action, input = {}, auth = {}, extraBody = {}) {
    const headers = { 'Content-Type': 'application/json' }
    if (auth.cookie) headers.cookie = auth.cookie
    if (auth.bearer) headers.authorization = 'Bearer ' + auth.bearer
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action, input, ...extraBody }),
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

  let adminCookie = ''
  let editorCookie = ''
  let directorCookie = ''
  let guestMemberCookie = ''
  let adminUser, editorUser, directorUser, invitedUser

  await t.test('1. 邀请制关闭开放注册、单次邀请入组与撤销成员权限即时断连', async () => {
    const policyRes = await get('?account=1&policy=1')
    assert.equal(policyRes.status, 200)
    assert.equal(policyRes.data.policy.inviteRequired, true)

    // 外部人员无邀请码直接注册被拒绝
    const deniedReg = await post('account.register', {
      email: 'stranger@outside.com', name: '外部访客', password: 'password-2026',
    })
    assert.equal(deniedReg.status, 403)

    // 三名团队成员登录
    const r1 = await post('account.signIn', { email: 'admin@vf.test', password: 'admin-pass-2026' })
    const r2 = await post('account.signIn', { email: 'editor@vf.test', password: 'editor-pass-2026' })
    const r3 = await post('account.signIn', { email: 'director@vf.test', password: 'director-pass-2026' })
    assert.equal(r1.status, 200)
    assert.equal(r2.status, 200)
    assert.equal(r3.status, 200)
    adminCookie = r1.cookie; adminUser = r1.data.user
    editorCookie = r2.cookie; editorUser = r2.data.user
    directorCookie = r3.cookie; directorUser = r3.data.user

    // 管理员创建单次邀请码，第 4 名同事受邀注册成功，同一邀请码不可二次使用
    const inv = await post('account.createInvite', { email: 'ops@vf.test' }, { cookie: adminCookie })
    assert.equal(inv.status, 200)
    const code = inv.data.invite.code

    const wrongEmailReg = await post('account.register', {
      email: 'other@vf.test', name: '冒领者', password: 'password-2026', inviteCode: code,
    })
    assert.equal(wrongEmailReg.status, 403)

    const okReg = await post('account.register', {
      email: 'ops@vf.test', name: '运营小陈', password: 'password-2026', inviteCode: code,
    })
    assert.equal(okReg.status, 200)
    guestMemberCookie = okReg.cookie; invitedUser = okReg.data.user

    const reuseReg = await post('account.register', {
      email: 'ops2@vf.test', name: '二次使用', password: 'password-2026', inviteCode: code,
    })
    assert.equal(reuseReg.status, 403)
  })

  await t.test('2. 选题无外链原创卡、会议结论、商务排期三表幂等立项与改发布日冲突检查', async () => {
    // 录入无外链原创选题 + 标签 + 切入角度
    const addedTopic = await post('topics.add', {
      url: '',
      title: 'ORCA 审片工作流实测',
      category: '选题',
      tags: '实测、工作流、ORCA',
      angle: '用真实四人团队审片对比省掉多少沟通步骤',
      recommendation: '完全切中我们自媒体团队自己的真实痛点，可直接实拍演示。',
    }, { cookie: directorCookie })
    assert.equal(addedTopic.status, 200)
    const topicId = addedTopic.data.collectedId
    const topic = addedTopic.data.items.find(i => i.id === topicId)
    assert.equal(topic.url, '')
    assert.deepEqual(topic.tags, ['实测', '工作流', 'ORCA'])

    // 记录选题会结论
    const meetingSaved = await post('topics.update', {
      id: topicId,
      meetingDecision: '候选',
      meetingNote: '周四选题会全票通过，安排下周五发布',
    }, { cookie: adminCookie })
    assert.equal(meetingSaved.status, 200)

    // 定题立项（连续点击两次，验证防重复建项目）
    const p1 = await post('topic.promote', {
      topicId,
      name: 'ORCA 审片工作流实测',
      category: 'Coding 类',
      ownerId: editorUser.id,
      reviewerId: adminUser.id,
      end: '2026-12-25',
      endPeriod: 'pm',
      meetingNote: '定题立项，黄白终审',
    }, { cookie: adminCookie })
    assert.equal(p1.status, 200)
    assert.equal(p1.data.created, true)

    const p2 = await post('topic.promote', {
      topicId,
      name: '重复点击尝试新建',
    }, { cookie: directorCookie })
    assert.equal(p2.status, 200)
    assert.equal(p2.data.created, false)
    assert.equal(p2.data.projectId, p1.data.projectId)

    // 登记商单并立项（同样验证防重复立项 + Brief 回溯）
    const dealSaved = await post('deals.save', {
      client: '向量云显卡',
      title: '云端 4K 渲染商单',
      contact: '李经理',
      brief: '突出本机轻薄本派发云端渲染，不占内存不影响剪映。',
      briefLink: 'https://example.com/client-brief',
      deliveryDate: '2026-12-28',
      deliveryPeriod: 'pm',
      proposal: '用真实 B-roll 渲染做前后耗时实测',
      feedback: '客户已确认第 2 条提案方向',
      status: '客户反馈中',
      ownerId: editorUser.id,
    }, { cookie: adminCookie })
    assert.equal(dealSaved.status, 200)
    const dealId = dealSaved.data.savedId

    const dp1 = await post('deals.promote', {
      dealId,
      category: 'AIGC 类',
      ownerId: editorUser.id,
      reviewerId: adminUser.id,
    }, { cookie: adminCookie })
    assert.equal(dp1.status, 200)
    assert.equal(dp1.data.created, true)
    assert.equal(dp1.data.project.dealId, dealId)
    assert.match(dp1.data.project.workflow.steps.brief.text, /向量云显卡/)

    const dp2 = await post('deals.promote', { dealId }, { cookie: adminCookie })
    assert.equal(dp2.status, 200)
    assert.equal(dp2.data.created, false)
    assert.equal(dp2.data.projectId, dp1.data.projectId)

    // 给第一个项目的精剪节点排到 12-24，再尝试把商单项目改到 12-25 pm（与第一个项目同一负责人 editorUser 同一发布时间撞期！）
    let ws = (await get('', adminCookie)).data
    const firstProj = ws.projects.find(p => p.id === p1.data.projectId)
    const scriptStage = ws.stages.find(s => s.projectId === firstProj.id && s.kind === '脚本审核')
    const stageSaved = await post('stage.save', {
      ...scriptStage,
      start: '2026-12-24',
      end: '2026-12-24',
      endPeriod: 'pm',
      ownerId: editorUser.id,
    }, { cookie: adminCookie }, { id: scriptStage.id, revision: ws.revision })
    assert.equal(stageSaved.status, 200)

    // 把 firstProj 发布日期提前到 12-23（导致 12-24 的脚本审核节点越界），未确认前返回 409 及影响清单
    ws = stageSaved.data
    const conflictRes = await post('project.save', {
      ...firstProj,
      end: '2026-12-23',
      endPeriod: 'pm',
      checkScheduleImpact: true,
    }, { cookie: adminCookie }, { id: firstProj.id, revision: ws.revision })
    assert.equal(conflictRes.status, 409)
    assert.equal(conflictRes.data.code, 'SCHEDULE_IMPACT_CONFIRM_REQUIRED')
    assert.equal(conflictRes.data.scheduleImpact.outOfRangeStages.length, 1)
    assert.equal(conflictRes.data.scheduleImpact.outOfRangeStages[0].kind, '脚本审核')

    // 同样测试跨项目人员撞期：把商单项目发布日改到 12-25 pm（与 firstProj 的发布节点同为 editorUser 且同一半天）
    const dealProj = ws.projects.find(p => p.id === dp1.data.projectId)
    const ownerClash = await post('project.save', {
      ...dealProj,
      end: '2026-12-25',
      endPeriod: 'pm',
      checkScheduleImpact: true,
    }, { cookie: adminCookie }, { id: dealProj.id, revision: ws.revision })
    assert.equal(ownerClash.status, 409)
    assert.ok(ownerClash.data.scheduleImpact.ownerConflicts.length >= 1)

    // 确认冲突后成功调整
    const confirmedSave = await post('project.save', {
      ...dealProj,
      end: '2026-12-25',
      endPeriod: 'pm',
      checkScheduleImpact: true,
      confirmScheduleImpact: true,
    }, { cookie: adminCookie }, { id: dealProj.id, revision: ws.revision })
    assert.equal(confirmedSave.status, 200)
  })

  await t.test('3. 流程交接计算、粗剪/精剪自检复审清单与黄白终审权限', async () => {
    let ws = (await get('', adminCookie)).data
    const proj = ws.projects[0]
    // 推进 demo 和 outline 完成，验证大纲通过后并行提示「写脚本」与「素材与录制」
    let s1 = await post('workflow.step', { key: 'demo', text: '实测通过', confirm: true, ownerId: directorUser.id }, { cookie: directorCookie }, { id: proj.id, revision: ws.revision })
    assert.equal(s1.status, 200)
    let s2 = await post('workflow.step', { key: 'outline', text: '三段式大纲', confirm: true, ownerId: directorUser.id }, { cookie: directorCookie }, { id: proj.id, revision: s1.data.revision })
    assert.equal(s2.status, 200)

    const updatedProj = s2.data.projects.find(p => p.id === proj.id)
    const projStages = s2.data.stages.filter(s => s.projectId === proj.id)
    const handovers = nextHandoverActions(updatedProj, projStages, s2.data.members, null)
    assert.deepEqual(handovers.map(h => h.stepKey).sort(), ['materials', 'script'])

    // 放入粗剪视频与精剪视频，测试严格审核规则
    const stored = (await readJson('workbench.json', () => ({}))).data
    const roughStage = stored.stages.find(s => s.projectId === proj.id && s.kind === '口播粗剪')
    const fineStage = stored.stages.find(s => s.projectId === proj.id && s.kind === '视频初稿')
    const roughVid = { id: randomUUID(), name: 'rough-v1.mp4', extension: 'mp4', size: 1024, createdAt: new Date().toISOString() }
    const fineVid = { id: randomUUID(), name: 'fine-v1.mp4', extension: 'mp4', size: 2048, createdAt: new Date().toISOString() }
    roughVid.uploadedBy = fineVid.uploadedBy = editorUser
    roughStage.videos = [roughVid]
    fineStage.videos = [fineVid]
    stored.revision++
    await writeJson('workbench.json', stored)

    const target = { stageId: roughStage.id, videoId: roughVid.id }
    const editor = { cookie: editorCookie }
    const self = (round,note) => post('review.self', { ...target, round, note }, editor)
    assert.equal((await self(2,'越过首轮')).status,409)
    assert.equal((await self(1,'  ')).status,422)
    assert.equal((await self(1,'调整字幕')).status,200)
    assert.equal((await self(1,'重复点击')).status,409)
    assert.equal((await post('review.submit',target,editor)).status,422)
    assert.equal((await self(2,'本轮检查无修改')).status,200)
    await selfReview(post, fineStage.id, fineVid.id, editor)
    // 粗剪未通过时，严格模式提审精剪被拦截
    const earlyFine = await post('review.submit', {
      stageId: fineStage.id, videoId: fineVid.id, requireChecks: true, selfChecks: reviewChecks.fine.map(([k]) => k),
    }, { cookie: editorCookie })
    assert.equal(earlyFine.status, 422)

    // 粗剪漏勾自检清单被拦截
    const missingChecks = await post('review.submit', {
      stageId: roughStage.id, videoId: roughVid.id, requireChecks: true, selfChecks: ['take'],
    }, { cookie: editorCookie })
    assert.equal(missingChecks.status, 422)

    // 粗剪完整勾选 3 项自检提审成功
    const okRoughSubmit = await post('review.submit', {
      stageId: roughStage.id, videoId: roughVid.id, requireChecks: true, selfChecks: reviewChecks.rough.map(([k]) => k),
    }, { cookie: editorCookie })
    assert.equal(okRoughSubmit.status, 200)

    assert.equal(okRoughSubmit.data.stages.find(s => s.id === roughStage.id).videos[0].review.phase,'team')
    const approveInput = { ...target, decision: 'approved', requireChecks: true, reviewerChecks: reviewChecks.roughDecision.map(([k]) => k) }
    assert.equal((await post('review.decide',approveInput,{cookie:adminCookie})).status,409)
    await sendFinal(post, roughStage.id, roughVid.id, editor)
    assert.equal((await post('review.decide',approveInput,{cookie:guestMemberCookie})).status,403)
    const approval = await post('review.decide',approveInput,{cookie:adminCookie})
    assert.equal(approval.status, 200)
    const approvedRoughVid = approval.data.stages.find(s => s.id === roughStage.id).videos[0]
    assert.equal(approvedRoughVid.review.decidedBy.id, adminUser.id)
    assert.equal(approvedRoughVid.review.finalReviewerId, adminUser.id)

    // 粗剪通过后，精剪提审 + 退回修改 + 新版提审 + 两遍审核通过
    const okFineSubmit = await post('review.submit', {
      stageId: fineStage.id, videoId: fineVid.id, requireChecks: true, selfChecks: reviewChecks.fine.map(([k]) => k),
    }, { cookie: editorCookie })
    assert.equal(okFineSubmit.status, 200)

    await sendFinal(post, fineStage.id, fineVid.id, editor)
    const returnedFine = await post('review.decide', {
      stageId: fineStage.id, videoId: fineVid.id, decision: 'changes_requested', reason: '开头前 3 秒节奏偏慢',
    }, { cookie: adminCookie })
    assert.equal(returnedFine.status, 200)

    // 上传第 2 版精剪并重提通过，验证旧版仍保留
    const sAfter = (await readJson('workbench.json', () => ({}))).data
    const fineStage2 = sAfter.stages.find(s => s.id === fineStage.id)
    const fineVid2 = { id: randomUUID(), name: 'fine-v2.mp4', extension: 'mp4', size: 2048, createdAt: new Date(Date.now() + 1000).toISOString() }
    fineVid2.uploadedBy = editorUser
    fineStage2.videos.push(fineVid2)
    sAfter.revision++
    await writeJson('workbench.json', sAfter)

    await selfReview(post, fineStage.id, fineVid2.id, editor)
    await post('review.submit', {
      stageId: fineStage.id, videoId: fineVid2.id, requireChecks: true, selfChecks: reviewChecks.fine.map(([k]) => k),
    }, { cookie: editorCookie })
    await sendFinal(post, fineStage.id, fineVid2.id, editor)
    const missingReviewerChecks = await post('review.decide', {
      stageId: fineStage.id, videoId: fineVid2.id, decision: 'approved', requireChecks: true, reviewerChecks: ['overall'],
    }, { cookie: adminCookie })
    assert.equal(missingReviewerChecks.status, 422)

    const finalApprove = await post('review.decide', {
      stageId: fineStage.id, videoId: fineVid2.id, decision: 'approved',
      requireChecks: true, reviewerChecks: reviewChecks.fineDecision.map(([k]) => k),
    }, { cookie: adminCookie })
    assert.equal(finalApprove.status, 200)
    const finalStage = finalApprove.data.stages.find(s => s.id === fineStage.id)
    assert.equal(finalStage.videos.length, 2) // 旧版视频与记录完整保留

    const deliverables = releaseDeliverables(finalApprove.data.projects.find(p => p.id === proj.id), finalApprove.data.stages.filter(s => s.projectId === proj.id), null)
    assert.equal(deliverables.find(d => d.key === 'fine').ready, true)
  })

  await t.test('4. ORCA 审片短期凭证：同名项目与多版本交叉隔离、冲突标注、网页确认写回、重试幂等、退出与撤权断连', async () => {
    // 准备两个同名测试项目，每个项目两版视频
    let ws = (await get('', adminCookie)).data
    const createSameNamed = async note => {
      const res = await post('project.save', {
        name: '同名测试短片', month: '2026-12', category: 'AIGC 类', status: '已排期',
        ownerId: editorUser.id, platforms: ['小红书'], link: '', note,
      }, { cookie: adminCookie }, { revision: ws.revision })
      assert.equal(res.status, 200)
      ws = res.data
      return ws.projects.at(-1)
    }
    const projA = await createSameNamed('同名项目 A')
    const projB = await createSameNamed('同名项目 B')

    const stored = (await readJson('workbench.json', () => ({}))).data
    const stageA = stored.stages.find(s => s.projectId === projA.id && s.kind === '视频初稿')
    const stageB = stored.stages.find(s => s.projectId === projB.id && s.kind === '视频初稿')
    const vidA1 = { id: randomUUID(), name: 'A-v1.mp4', extension: 'mp4', size: 100, createdAt: '2026-12-20T01:00:00Z' }
    const vidA2 = { id: randomUUID(), name: 'A-v2.mp4', extension: 'mp4', size: 100, createdAt: '2026-12-20T02:00:00Z' }
    const vidB1 = { id: randomUUID(), name: 'B-v1.mp4', extension: 'mp4', size: 100, createdAt: '2026-12-20T01:00:00Z' }
    const vidB2 = { id: randomUUID(), name: 'B-v2.mp4', extension: 'mp4', size: 100, createdAt: '2026-12-20T02:00:00Z' }
    stageA.videos = [vidA1, vidA2]
    stageB.videos = [vidB1, vidB2]
    stored.revision++
    await writeJson('workbench.json', stored)

    // 给 A-v1 写入 3 条批注（其中 1 条已修改，2 条待修改且时间点在 12s 与 13.5s 形成相近时间冲突）
    let cRev = 0
    for (const [ck, tm, txt, res] of [
      [adminCookie, 12, '这里花字太大，建议缩小', false],
      [directorCookie, 13.5, '这里花字建议直接删掉换成图标', false],
      [adminCookie, 40, '结尾音乐淡出', true],
    ]) {
      const added = await post('comments.update', {
        stageId: stageA.id, videoId: vidA1.id, operation: 'add', id: randomUUID(), time: tm, text: txt, revision: cRev,
      }, { cookie: ck })
      assert.equal(added.status, 200)
      cRev = added.data.revision
      if (res) {
        const mark = await post('comments.update', {
          stageId: stageA.id, videoId: vidA1.id, operation: 'status', id: added.data.items.at(-1).id, resolved: true, revision: cRev,
        }, { cookie: editorCookie })
        cRev = mark.data.revision
      }
    }
    // 给 B-v1 写入另一条批注
    await post('comments.update', {
      stageId: stageB.id, videoId: vidB1.id, operation: 'add', id: randomUUID(), time: 5, text: '项目 B 的专属批注', revision: 0,
    }, { cookie: adminCookie })

    // 剪辑师 editor 在 A-v1 签发短期任务凭证
    const issued = await post('orca.issueReviewToken', {
      stageId: stageA.id, videoId: vidA1.id,
    }, { cookie: editorCookie })
    assert.equal(issued.status, 200)
    const { bundle } = issued.data
    assert.equal(bundle.video.version, 1)
    const tokenA1 = bundle.taskToken

    // 只读读取 A-v1 待修改批注：精确返回 2 条待修改（总 3 条），并标出 12s 与 13.5s 的冲突意见
    const readA1 = await post('orca.readReview', {
      projectId: projA.id, stageId: stageA.id, videoId: vidA1.id, onlyOpen: true,
    }, { bearer: tokenA1 })
    assert.equal(readA1.status, 200)
    assert.equal(readA1.data.totalCount, 3)
    assert.equal(readA1.data.openCount, 2)
    assert.equal(readA1.data.items.length, 2)
    assert.equal(readA1.data.items[0].conflict, true)
    assert.equal(readA1.data.items[1].conflict, true)

    // 跨项目（读同名项目 B）与跨版本（读项目 A 第 2 版）全部 403 拒绝
    const crossProj = await post('orca.readReview', {
      projectId: projB.id, stageId: stageB.id, videoId: vidB1.id,
    }, { bearer: tokenA1 })
    assert.equal(crossProj.status, 403)

    const crossVer = await post('orca.readReview', {
      projectId: projA.id, stageId: stageA.id, videoId: vidA2.id,
    }, { bearer: tokenA1 })
    assert.equal(crossVer.status, 403)

    // 整理已有意见尝试原样重发被 409 拒绝
    const dupExisting = await post('orca.proposeComment', {
      projectId: projA.id, stageId: stageA.id, videoId: vidA1.id,
      time: 12, text: '这里花字太大，建议缩小',
    }, { bearer: tokenA1 })
    assert.equal(dupExisting.status, 409)

    // 提交新补充意见草稿 1（验证网页取消后正式库不写入）
    const propCancel = await post('orca.proposeComment', {
      projectId: projA.id, stageId: stageA.id, videoId: vidA1.id,
      clientRequestId: 'req-cancel-1',
      baseRevision: readA1.data.commentsRevision,
      time: 22.5, text: '22 秒转场建议加轻微音效',
    }, { bearer: tokenA1 })
    assert.equal(propCancel.status, 200)
    // 确认前正式库仍是 3 条
    assert.equal((await get(`?comments=1&stage=${stageA.id}&video=${vidA1.id}`, adminCookie)).data.items.length, 3)

    const cancelRes = await post('orca.decideProposal', {
      stageId: stageA.id, videoId: vidA1.id, proposalId: propCancel.data.proposal.id, decision: 'cancel',
    }, { cookie: editorCookie })
    assert.equal(cancelRes.status, 200)
    assert.equal(cancelRes.data.comments.items.length, 3)

    // 提交新补充意见草稿 2（测试断网重试 clientRequestId 幂等 + 版本变动拦截 + 确认写入幂等）
    const propConfirm1 = await post('orca.proposeComment', {
      projectId: projA.id, stageId: stageA.id, videoId: vidA1.id,
      clientRequestId: 'req-confirm-1',
      baseRevision: readA1.data.commentsRevision,
      time: 28, text: '28 秒画面补产品特写镜头',
    }, { bearer: tokenA1 })
    const propConfirmRetry = await post('orca.proposeComment', {
      projectId: projA.id, stageId: stageA.id, videoId: vidA1.id,
      clientRequestId: 'req-confirm-1',
      baseRevision: readA1.data.commentsRevision,
      time: 28, text: '28 秒画面补产品特写镜头',
    }, { bearer: tokenA1 })
    assert.equal(propConfirmRetry.data.duplicate, true)
    assert.equal(propConfirmRetry.data.proposal.id, propConfirm1.data.proposal.id)

    // 模拟确认前另一同事新增了一条批注导致 revision 变化 -> 旧 expectedRevision 返回 409 要求重新预览
    const concurrentAdd = await post('comments.update', {
      stageId: stageA.id, videoId: vidA1.id, operation: 'add', id: randomUUID(), time: 33, text: '并发新增的批注', revision: readA1.data.commentsRevision,
    }, { cookie: directorCookie })
    assert.equal(concurrentAdd.status, 200)

    const staleConfirm = await post('orca.decideProposal', {
      stageId: stageA.id, videoId: vidA1.id, proposalId: propConfirm1.data.proposal.id,
      decision: 'confirm', expectedRevision: readA1.data.commentsRevision,
    }, { cookie: editorCookie })
    assert.equal(staleConfirm.status, 409)
    assert.equal(staleConfirm.data.code, 'PROPOSAL_REVISION_CHANGED')

    // 刷新核对最新 revision 后确认写入，且模拟连点两次确认，最终只写入一条批注！
    const okConfirm = await post('orca.decideProposal', {
      stageId: stageA.id, videoId: vidA1.id, proposalId: propConfirm1.data.proposal.id,
      decision: 'confirm', expectedRevision: concurrentAdd.data.revision,
    }, { cookie: editorCookie })
    assert.equal(okConfirm.status, 200)
    assert.equal(okConfirm.data.comments.items.length, 5)

    const retryConfirm = await post('orca.decideProposal', {
      stageId: stageA.id, videoId: vidA1.id, proposalId: propConfirm1.data.proposal.id,
      decision: 'confirm', expectedRevision: concurrentAdd.data.revision,
    }, { cookie: editorCookie })
    assert.equal(retryConfirm.status, 200)
    assert.equal(retryConfirm.data.duplicate, true)
    // 另一位同事在原工作台回读批注，确认只有 5 条且包含新批注和正确署名
    const colleagueView = await get(`?comments=1&stage=${stageA.id}&video=${vidA1.id}`, adminCookie)
    assert.equal(colleagueView.data.items.length, 5)
    const written = colleagueView.data.items.find(i => i.text === '28 秒画面补产品特写镜头')
    assert.ok(written)
    assert.equal(written.author, editorUser.name)

    // 测试退出登录后短期凭证立即失效
    await post('account.signOut', {}, { cookie: editorCookie })
    const afterSignOut = await post('orca.readReview', {
      projectId: projA.id, stageId: stageA.id, videoId: vidA1.id,
    }, { bearer: tokenA1 })
    assert.equal(afterSignOut.status, 401)

    // 测试撤销成员权限后：被撤权成员的网页会话与短期凭证全部立即返回 403
    const guestIssued = await post('orca.issueReviewToken', {
      stageId: stageB.id, videoId: vidB1.id,
    }, { cookie: guestMemberCookie })
    assert.equal(guestIssued.status, 200)
    const guestToken = guestIssued.data.bundle.taskToken

    const revoked = await post('account.setAccess', {
      accountId: invitedUser.id, disabled: true,
    }, { cookie: adminCookie })
    assert.equal(revoked.status, 200)

    assert.ok([401, 403].includes((await get('', guestMemberCookie)).status))
    const pluginAfterRevoke = await post('orca.readReview', {
      projectId: projB.id, stageId: stageB.id, videoId: vidB1.id,
    }, { bearer: guestToken })
    assert.ok([401, 403].includes(pluginAfterRevoke.status))
  })
})
