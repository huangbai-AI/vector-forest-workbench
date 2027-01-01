import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  analyzeScheduleImpact,
  analyzeStageImpact,
  assignableMembers,
  defaultStageKinds,
  filterCollabProjects,
  filterTaskPairs,
  isCarryoverProject,
  isProjectFinished,
  isProjectOverdue,
  isStageOverdue,
  milestoneStatus,
  projectStates,
  timelineProjects,
  stageLabel,
} from '../src/model.js'
import {
  nextHandoverActions,
  releaseDeliverables,
  upstreamUpdates,
  workflowBlockers,
  workflowStatus,
} from '../src/studio-model.js'

test('已发布与已完成可分别筛选，完结后不跨月催办、不占用其他项目的档期', () => {
  assert.equal(projectStates[projectStates.indexOf('已完成') + 1], '已发布')
  const published = { id: 'a', status: '已发布', month: '2026-12', end: '2026-12-03', ownerId: 'u' }
  const completed = { ...published, id: 'b', status: '已完成', end: '2026-12-02' }
  const ongoing = { ...published, id: 'c', status: '进行中', end: '2026-12-10' }
  const projects = [published, completed, ongoing]
  const stage = { id: 's', projectId: 'a', kind: '脚本审核', status: '进行中', end: published.end }
  const data = { projects, stages: [stage] }
  assert.deepEqual(projects.filter(isProjectFinished), [published, completed])
  assert.equal(isProjectFinished({ status: '已取消' }), false)
  assert.deepEqual(timelineProjects(projects), [ongoing, published, completed])
  assert.deepEqual(filterCollabProjects(projects, { filters: { status: '已完成' } }), [completed])
  assert.deepEqual(filterCollabProjects(projects, { filters: { status: '已发布' } }), [published])
  assert.deepEqual(filterCollabProjects(projects, { month: '2027-01' }), [ongoing])
  assert.deepEqual(filterTaskPairs([stage], projects, { filters: { status: '已发布' } }).visible, [[stage, published]])
  assert.equal(isProjectOverdue(published, '2027-01-01'), false)
  assert.equal(isStageOverdue(stage, published, '2027-01-01'), false)
  assert.equal(milestoneStatus(published, [stage], stage), '项目已发布')
  assert.deepEqual(nextHandoverActions(published, [stage], []), [])
  assert.deepEqual(analyzeScheduleImpact(data, ongoing.id, published.end, 'pm').ownerConflicts, [])
  assert.deepEqual(analyzeStageImpact(data, ongoing, '', { ...stage, projectId: ongoing.id }).ownerConflicts, [])
})

test('协作模块 A1–A6 业务规则与交叉审查全量回归测试', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-collab-suite-'))
  const prevData = process.env.WORKBENCH_DATA
  const prevInvite = process.env.WORKBENCH_INVITE_ONLY
  const prevTeam = process.env.WORKBENCH_TEAM_ACCOUNTS
  const prevStudioCleanup = process.env.WORKBENCH_STUDIO_CLEANUP_MS
  const prevStudioOrphan = process.env.WORKBENCH_STUDIO_ORPHAN_MS
  const prevFeishuId = process.env.FEISHU_APP_ID
  const prevFeishuSecret = process.env.FEISHU_APP_SECRET

  process.env.WORKBENCH_DATA = directory
  process.env.WORKBENCH_INVITE_ONLY = '0'
  process.env.WORKBENCH_STUDIO_CLEANUP_MS = '2000'
  process.env.WORKBENCH_STUDIO_ORPHAN_MS = '1000'
  process.env.FEISHU_APP_ID = 'test-feishu-id'
  process.env.FEISHU_APP_SECRET = 'test-feishu-secret'
  process.env.WORKBENCH_TEAM_ACCOUNTS = JSON.stringify([
    ['huangbai@vf.test', '黄白', 'collab-pass-2026', 'admin'],
    ['editor@vf.test', '剪辑小张', 'collab-pass-2026', 'member'],
    ['writer@vf.test', '编导小王', 'collab-pass-2026', 'reviewer'],
  ])

  const { api, runMediaCleanup } = await import('../server.mjs')
  const { writeJson, readJson } = await import('../storage.mjs')
  const { syncWriting } = await import('../studio-writing.mjs')

  const server = createServer(api)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    if (prevData === undefined) delete process.env.WORKBENCH_DATA; else process.env.WORKBENCH_DATA = prevData
    if (prevInvite === undefined) delete process.env.WORKBENCH_INVITE_ONLY; else process.env.WORKBENCH_INVITE_ONLY = prevInvite
    if (prevTeam === undefined) delete process.env.WORKBENCH_TEAM_ACCOUNTS; else process.env.WORKBENCH_TEAM_ACCOUNTS = prevTeam
    if (prevStudioCleanup === undefined) delete process.env.WORKBENCH_STUDIO_CLEANUP_MS; else process.env.WORKBENCH_STUDIO_CLEANUP_MS = prevStudioCleanup
    if (prevStudioOrphan === undefined) delete process.env.WORKBENCH_STUDIO_ORPHAN_MS; else process.env.WORKBENCH_STUDIO_ORPHAN_MS = prevStudioOrphan
    if (prevFeishuId === undefined) delete process.env.FEISHU_APP_ID; else process.env.FEISHU_APP_ID = prevFeishuId
    if (prevFeishuSecret === undefined) delete process.env.FEISHU_APP_SECRET; else process.env.FEISHU_APP_SECRET = prevFeishuSecret
    await rm(directory, { recursive: true, force: true })
  })

  const endpoint = `http://127.0.0.1:${server.address().port}/api/workbench`

  async function post(action, input = {}, cookie = '', extraBody = {}) {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(cookie ? { cookie } : {}),
      },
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

  const r1 = await post('account.signIn', { email: 'huangbai@vf.test', password: 'collab-pass-2026' })
  const r2 = await post('account.signIn', { email: 'editor@vf.test', password: 'collab-pass-2026' })
  const r3 = await post('account.signIn', { email: 'writer@vf.test', password: 'collab-pass-2026' })
  assert.equal(r1.status, 200)
  assert.equal(r2.status, 200)
  assert.equal(r3.status, 200)
  const hbCookie = r1.cookie, hbUser = r1.data.user
  const edCookie = r2.cookie, edUser = r2.data.user
  const wrCookie = r3.cookie, wrUser = r3.data.user

  await t.test('A1 节点对齐与本期跳过：保留完整标准阶段（含视频修改），支持跳过粗剪且不阻塞精剪', async () => {
    assert.ok(projectStates.includes('进行中'))
    assert.ok(defaultStageKinds.includes('视频修改'))
    assert.equal(defaultStageKinds.length, 7)

    const ws0 = (await get('', hbCookie)).data
    const createdRes = await post('project.save', {
      name: '无口播纯动效短片',
      month: '2026-12',
      category: '设计类',
      categories: ['设计类'],
      status: '进行中',
      ownerIds: [hbUser.id],
      platforms: ['小红书', 'B 站'],
      start: '2026-12-20',
      end: '2026-12-26',
      link: '',
      note: '',
    }, hbCookie, { revision: ws0.revision })
    assert.equal(createdRes.status, 200)
    const proj = createdRes.data.projects.at(-1)
    const projStages = createdRes.data.stages.filter(s => s.projectId === proj.id)
    assert.deepEqual(projStages.map(s => s.kind), defaultStageKinds)

    // 跳过口播粗剪 (aroll)
    const skipRes = await post('workflow.skip', { key: 'aroll', skip: true }, edCookie, {
      id: proj.id,
      revision: createdRes.data.revision,
    })
    assert.equal(skipRes.status, 200)
    const afterSkipProj = skipRes.data.projects.find(p => p.id === proj.id)
    const afterSkipStages = skipRes.data.stages.filter(s => s.projectId === proj.id)
    assert.equal(workflowStatus(afterSkipProj, afterSkipStages, 'aroll'), 'skipped')
    assert.equal(afterSkipStages.find(s => s.kind === '口播粗剪').status, '已跳过')
    // 跳过后精剪不再被 aroll 阻塞
    assert.deepEqual(workflowBlockers(afterSkipProj, afterSkipStages, 'fine'), [])

    // 恢复步骤
    const unskipRes = await post('workflow.skip', { key: 'aroll', skip: false }, edCookie, {
      id: proj.id,
      revision: skipRes.data.revision,
    })
    assert.equal(unskipRes.status, 200)
    const restoredProj = unskipRes.data.projects.find(p => p.id === proj.id)
    const restoredStages = unskipRes.data.stages.filter(s => s.projectId === proj.id)
    assert.equal(workflowStatus(restoredProj, restoredStages, 'aroll'), 'todo')
    assert.equal(restoredStages.find(s => s.kind === '口播粗剪').status, '未开始')
  })

  await t.test('A2 商单客户文档与写稿主文档分离 + 飞书回读删减末尾段落不再误判已同步', async () => {
    const dealRes = await post('deals.save', {
      client: '星河模型',
      title: '星河 3.0 评测',
      brief: '重点演示本地推理速度',
      briefLink: 'https://client.feishu.cn/docx/ClientBriefDoc123',
      deliveryDate: '2026-12-29',
      deliveryPeriod: 'pm',
      status: '客户反馈中',
      ownerId: '', // 测试主动选待分配不被强制填当前账号
    }, hbCookie)
    assert.equal(dealRes.status, 200)
    assert.equal(dealRes.data.deal.ownerId, '')

    const promRes = await post('deals.promote', {
      dealId: dealRes.data.savedId,
      ownerIds: [], // 主动清空负责人保持待分配
      end: '', // 主动清空计划发布日不被填回 deliveryDate
      platforms: ['B 站', '抖音'],
    }, hbCookie)
    assert.equal(promRes.status, 200)
    const promotedProj = promRes.data.project
    // 客户 briefLink 只进 brief 节点，不污染 project.link
    assert.equal(promotedProj.link, '')
    assert.equal(promotedProj.workflow.steps.brief.link, 'https://client.feishu.cn/docx/ClientBriefDoc123')
    assert.deepEqual(promotedProj.ownerIds, [])
    assert.equal(promotedProj.end, '')
    assert.equal(promotedProj.status, '未排期')
    assert.deepEqual(promotedProj.platforms, ['B 站', '抖音'])

    // 验证飞书同步删减末尾行后不再因 startsWith 误判跳过写入
    const docUrl = 'https://team.feishu.cn/docx/InternalScriptDoc99'
    const fiveRows = [
      '开头｜第一句口播｜画面一',
      '开头｜第二句口播｜画面二',
      '中段｜第三句口播｜画面三',
      '结尾｜第四句口播｜画面四',
      '结尾｜第五句口播｜画面五',
    ].join('\n')
    const threeRows = fiveRows.split('\n').slice(0, 3).join('\n')

    let remoteXml = '<h1>项目背景</h1><p>内部文档</p>'
    let putCalls = 0
    const restoreFetch = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      const u = String(url)
      if (!u.startsWith('https://open.feishu.cn/')) return restoreFetch(url, init)
      if (u.includes('/auth/')) return Response.json({ code: 0, tenant_access_token: 'tok' })
      if (init?.method === 'PUT') {
        remoteXml += JSON.parse(init.body).content
        putCalls++
      }
      return Response.json({ code: 0, data: { document: { content: remoteXml, revision_id: 10 + putCalls } } })
    }
    try {
      const fakeProj = {
        link: docUrl,
        workflow: { steps: { script: { text: fiveRows, updatedAt: 't1' } } },
      }
      await syncWriting(fakeProj, { key: 'script', updatedAt: 't1', projectLink: docUrl })
      assert.equal(putCalls, 1)
      // 同一内容再次同步，不重复 PUT
      await syncWriting(fakeProj, { key: 'script', updatedAt: 't1', projectLink: docUrl })
      assert.equal(putCalls, 1)
      // 删掉最后两行后同步，必须真实执行第 2 次 PUT，绝不误判已同步
      fakeProj.workflow.steps.script = { text: threeRows, updatedAt: 't2' }
      await syncWriting(fakeProj, { key: 'script', updatedAt: 't2', projectLink: docUrl })
      assert.equal(putCalls, 2)
    } finally {
      globalThis.fetch = restoreFetch
    }
  })

  await t.test('A3 商单一对一绑定、品牌资料合并、并发保护、日期双向可选同步、项目完结变已交付与删除双向解绑', async () => {
    const dA = await post('deals.save', {
      client: '甲品牌',
      brief: '甲品牌卖点',
      deliveryDate: '2026-12-27',
      deliveryPeriod: 'pm',
      status: '已定题',
    }, hbCookie)
    const dB = await post('deals.save', {
      client: '乙品牌',
      brief: '乙品牌补充卖点',
      status: '待提案',
    }, edCookie)
    const dTerminated = await post('deals.save', {
      client: '已终止品牌',
      status: '已终止',
    }, hbCookie)

    // 已终止商单禁止立项
    const termProm = await post('deals.promote', { dealId: dTerminated.data.savedId }, hbCookie)
    assert.equal(termProm.status, 422)

    // 甲品牌新建项目立项
    const promA = await post('deals.promote', {
      dealId: dA.data.savedId,
      name: '甲品牌合作视频',
      end: '2026-12-27',
      ownerIds: [wrUser.id],
    }, hbCookie)
    assert.equal(promA.status, 200)
    const projAId = promA.data.projectId
    // 子阶段不写死旧负责人，保持空串动态继承项目负责人
    const projAStages = promA.data.workspace.stages.filter(s => s.projectId === projAId)
    assert.ok(projAStages.every(s => s.ownerId === ''))

    // 乙品牌尝试重复绑定已绑甲品牌的项目 -> 409 一对一拦截
    const clashProm = await post('deals.promote', {
      dealId: dB.data.savedId,
      existingProjectId: projAId,
    }, edCookie)
    assert.equal(clashProm.status, 409)

    // 商单并发编辑冲突拦截 + 不冲掉已有 projectId
    const freshDealA = (await get('?deals=1', hbCookie)).data.items.find(d => d.id === dA.data.savedId)
    const staleDealEdit = await post('deals.save', {
      ...freshDealA,
      feedback: '旧快照覆盖尝试',
      baseUpdatedAt: '2020-01-01T00:00:00.000Z',
    }, wrCookie)
    assert.equal(staleDealEdit.status, 409)

    // 商单修改交付日并勾选 syncProjectEnd -> 项目发布日同步更新
    const syncedDealSave = await post('deals.save', {
      ...freshDealA,
      deliveryDate: '2026-12-30',
      deliveryPeriod: 'am',
      projectId: '', // 模拟旧表单空串，验证不会抹掉已绑项目
      baseUpdatedAt: freshDealA.updatedAt,
      syncProjectEnd: true,
    }, hbCookie)
    assert.equal(syncedDealSave.status, 200)
    assert.equal(syncedDealSave.data.deal.projectId, projAId)
    const projAfterDealSync = syncedDealSave.data.workspace.projects.find(p => p.id === projAId)
    assert.equal(projAfterDealSync.end, '2026-12-30')
    assert.equal(projAfterDealSync.endPeriod, 'am')

    // 项目改发布日并标为「已完成」且 syncDealDelivery -> 商单自动变「已交付」且同步日期
    const wsNow = (await get('', hbCookie)).data
    const projLatest = wsNow.projects.find(p => p.id === projAId)
    const completeProj = await post('project.save', {
      ...projLatest,
      status: '已完成',
      end: '2026-12-31',
      endPeriod: 'pm',
      syncDealDelivery: true,
      baseUpdatedAt: projLatest.updatedAt,
    }, hbCookie, { id: projAId, revision: wsNow.revision })
    assert.equal(completeProj.status, 200)
    assert.equal(completeProj.data.projects.find(p => p.id === projAId).status, '已完成')

    const dealAfterComplete = (await get('?deals=1', hbCookie)).data.items.find(d => d.id === dA.data.savedId)
    assert.equal(dealAfterComplete.status, '已交付')
    assert.equal(dealAfterComplete.deliveryDate, '2026-12-31')

    // 关联已有项目时支持 briefMode: 'merge' 合并原项目品牌资料
    const wsForMerge = (await get('', hbCookie)).data
    const freeProjRes = await post('project.save', {
      name: '已有品牌资料项目',
      month: '2026-12',
      category: 'AIGC 类',
      status: '已发布',
      platforms: [],
      materialType: 'brief',
      materialText: '原项目已整理的实测要求',
      link: '',
      note: '',
    }, hbCookie, { revision: wsForMerge.revision })
    const freeProj = freeProjRes.data.projects.at(-1)
    const mergedProm = await post('deals.promote', {
      dealId: dB.data.savedId,
      existingProjectId: freeProj.id,
      briefMode: 'merge',
    }, edCookie)
    assert.equal(mergedProm.status, 200)
    assert.equal(mergedProm.data.deals.deal.status, '已交付')
    assert.match(mergedProm.data.project.workflow.steps.brief.text, /原项目已整理的实测要求/)
    assert.match(mergedProm.data.project.workflow.steps.brief.text, /乙品牌补充卖点/)

    // 删除商单 B -> 自动清理项目上的 dealId
    const delDealB = await post('deals.delete', { id: dB.data.savedId }, edCookie)
    assert.equal(delDealB.status, 200)
    const freeProjAfterDelDeal = delDealB.data.workspace.projects.find(p => p.id === freeProj.id)
    assert.equal(freeProjAfterDelDeal.dealId, undefined)

    // 删除项目 A -> 自动清理商单 A 上的 projectId
    const wsBeforeDelProj = (await get('', hbCookie)).data
    const delProjA = await post('project.delete', { name: projLatest.name }, hbCookie, {
      id: projAId,
      revision: wsBeforeDelProj.revision,
    })
    assert.equal(delProjA.status, 200)
    const dealAAfterDelProj = (await get('?deals=1', hbCookie)).data.items.find(d => d.id === dA.data.savedId)
    assert.equal(dealAAfterDelProj.projectId, '')
  })

  await t.test('项目手动设为已发布或在协作确认发布后均同步商单，草稿和完成状态不触发发布', async () => {
    const newDeal = await post('deals.save', { client: '发布联动品牌', status: '待提案' }, hbCookie)
    const dealId = newDeal.data.savedId
    const linked = await post('deals.promote', { dealId, name: '发布联动项目', end: '2026-12-12' }, hbCookie)
    const id = linked.data.projectId
    const project = ws => ws.projects.find(p => p.id === id)
    const dealStatus = async () => (await get('?deals=1', hbCookie)).data.items.find(d => d.id === dealId).status
    let ws = linked.data.workspace
    async function update(action, input) {
      const res = await post(action, input, hbCookie, { id, revision: ws.revision })
      assert.equal(res.status, 200, res.data.error)
      ws = res.data
    }
    const before = project(ws)
    await update('workflow.step', { key: 'publish', text: '发布备注草稿' })
    assert.equal(project(ws).status, before.status)
    assert.equal(await dealStatus(), '已定题')
    for (const key of ['fine', 'cover']) await update('workflow.skip', { key, skip: true })
    await update('workflow.step', { key: 'publish', confirm: true })
    ws = (await get('', hbCookie)).data
    assert.equal(project(ws).status, '已发布')
    assert.notEqual(project(ws).updatedAt, before.updatedAt)
    assert.equal(await dealStatus(), '已交付')
    const stale = await post('project.save', { ...before, baseUpdatedAt: before.updatedAt }, hbCookie, { id })
    assert.equal(stale.status, 409)
    const confirmed = project(ws).workflow.steps.publish
    await update('project.save', { ...project(ws), status: '进行中' })
    assert.equal(project(ws).status, '进行中')
    assert.deepEqual(project(ws).workflow.steps.publish, confirmed)

    const freshDeal = await post('deals.save', { client: '排期联动品牌' }, hbCookie)
    const second = await post('deals.promote', { dealId: freshDeal.data.savedId, end: '2026-12-13' }, hbCookie)
    const secondProject = second.data.project
    const saved = await post('project.save', { ...secondProject, status: '已发布' }, hbCookie, {
      id: secondProject.id, revision: second.data.workspace.revision,
    })
    assert.equal(saved.status, 200)
    const reread = (await get('', hbCookie)).data.projects.find(p => p.id === secondProject.id)
    assert.equal(reread.status, '已发布')
    assert.equal(reread.workflow?.steps?.publish, undefined)
    assert.equal((await get('?deals=1', hbCookie)).data.items.find(d => d.id === freshDeal.data.savedId).status, '已交付')
  })

  await t.test('A4 选题参考与确认定题分离、4 联动节点手动确认交付、发布前清单精准判定与本机复盘起草', async () => {
    // 新增一条无外链原创选题且选题会结论为「候选」
    const origTopicRes = await post('topics.add', {
      url: '',
      title: '无链接原创选题：多模态工作流对比',
      category: '选题',
      recommendation: '团队内部原创实测对比角度，无需外部参考视频链接。',
    }, wrCookie)
    assert.equal(origTopicRes.status, 200)
    const origTopicId = origTopicRes.data.collectedId
    await post('topics.update', { id: origTopicId, meetingDecision: '候选' }, hbCookie)

    const ws = (await get('', hbCookie)).data
    const pRes = await post('project.save', {
      name: 'A4 全节点交付测试',
      month: '2026-12',
      category: 'AIGC 类',
      status: '进行中',
      ownerIds: [hbUser.id, wrUser.id],
      platforms: ['小红书'],
      start: '2026-12-18',
      end: '2026-12-25',
      link: '',
      note: '测试四个联动节点手动交付',
    }, hbCookie, { revision: ws.revision })
    const proj = pRes.data.projects.at(-1)

    // 加入无外链原创选题作为参考 -> 状态只算 draft（进行中），不算 done，且 studioProgress 能查回这条无链接原创卡
    const refStep = await post('workflow.step', {
      key: 'topic',
      topicRefs: [{ id: origTopicId, title: '无链接原创选题：多模态工作流对比', url: '' }],
      adopted: false,
    }, wrCookie, { id: proj.id, revision: pRes.data.revision })
    assert.equal(refStep.status, 200)

    const prog1 = (await get(`?studioProgress=${proj.id}`, hbCookie)).data
    assert.equal(prog1.topics.length, 1)
    assert.equal(prog1.topics[0].id, origTopicId)
    const projAfterRef = refStep.data.projects.find(p => p.id === proj.id)
    const stagesAfterRef = refStep.data.stages.filter(s => s.projectId === proj.id)
    assert.equal(workflowStatus(projAfterRef, stagesAfterRef, 'topic', prog1), 'draft')

    // 点击「确认定题」(confirm: true) -> 选题变为 done，排期表「选题」阶段同步变为已完成
    const confirmTopic = await post('workflow.step', {
      key: 'topic',
      text: '定题结论：主拍三款工作流横评',
      topicRefs: [{ id: origTopicId, title: '无链接原创选题：多模态工作流对比', url: '' }],
      confirm: true,
    }, wrCookie, { id: proj.id, revision: refStep.data.revision })
    assert.equal(confirmTopic.status, 200)
    const projTopicDone = confirmTopic.data.projects.find(p => p.id === proj.id)
    const stagesTopicDone = confirmTopic.data.stages.filter(s => s.projectId === proj.id)
    assert.equal(workflowStatus(projTopicDone, stagesTopicDone, 'topic', prog1), 'done')
    assert.equal(stagesTopicDone.find(s => s.kind === '选题').status, '已完成')

    // 发布前清单修准判定：仅保存草稿封面或仅有标题无正文，不误判就绪
    const draftArtifactsProj = {
      ...projTopicDone,
      workflow: {
        ...projTopicDone.workflow,
        artifacts: {
          coverImageUrl: '/api/workbench?coverImage=11111111-1111-4111-8111-111111111111.png',
          coverFinalized: false,
          titles: ['只有标题没有正文'],
          post: '',
        },
      },
    }
    const deliv1 = releaseDeliverables(draftArtifactsProj, stagesTopicDone, null)
    assert.equal(deliv1.find(d => d.key === 'cover').ready, false)
    assert.equal(deliv1.find(d => d.key === 'copy').ready, false)

    // 推进后续节点，验证外部封面手动确认、发布节点手动登记链接确认（不被缺少分享文档硬锁）、数据复盘本机起草与确认
    let rev = confirmTopic.data.revision
    for (const [key, payload] of [
      ['demo', { text: '跑通对比脚本', confirm: true }],
      ['outline', { text: '开头｜展示结果｜分屏对比', confirm: true }],
      ['script', { text: '开头｜今天实测三套方案｜分屏录屏', confirm: true }],
    ]) {
      const r = await post('workflow.step', { key, ...payload }, wrCookie, { id: proj.id, revision: rev })
      assert.equal(r.status, 200)
      rev = r.data.revision
    }
    // 跳过粗剪 + 跳过精剪模拟快速验证 cover -> publish -> comments -> retrospective
    const sk1 = await post('workflow.skip', { key: 'aroll', skip: true }, hbCookie, { id: proj.id, revision: rev })
    rev = sk1.data.revision
    const sk2 = await post('workflow.skip', { key: 'fine', skip: true }, hbCookie, { id: proj.id, revision: rev })
    rev = sk2.data.revision

    const coverManual = await post('workflow.step', {
      key: 'cover',
      link: 'https://team.feishu.cn/docx/ExternalCover123',
      text: '定稿标题与正文已附在文档',
      confirm: true,
    }, wrCookie, { id: proj.id, revision: rev })
    assert.equal(coverManual.status, 200)
    rev = coverManual.data.revision

    // 没有填写分享文档也能正常确认发布（四项清单不硬锁死发布）
    const pubManual = await post('workflow.step', {
      key: 'publish',
      link: 'https://www.xiaohongshu.com/explore/67890abcdef',
      text: '小红书与 B 站均已发布',
      confirm: true,
    }, hbCookie, { id: proj.id, revision: rev })
    assert.equal(pubManual.status, 200)
    rev = pubManual.data.revision
    assert.equal(pubManual.data.stages.find(s => s.projectId === proj.id && s.kind === '发布／发稿').status, '已完成')

    const commDone = await post('workflow.step', { key: 'comments', text: '置顶补充了提示词领取说明', confirm: true }, hbCookie, { id: proj.id, revision: rev })
    rev = commDone.data.revision

    // 数据复盘支持本机 AI 提示词构造 + 手动确认完成复盘
    const assistPrompt = await post('content.assist', {
      projectId: proj.id,
      key: 'retrospective',
      instruction: '提炼下期选题改进点',
      local: true,
    }, hbCookie)
    assert.equal(assistPrompt.status, 200)
    assert.ok(assistPrompt.data.system.includes('复盘'))
    assert.ok(assistPrompt.data.prompt.includes('A4 全节点交付测试'))

    const retroDone = await post('workflow.step', {
      key: 'retrospective',
      text: '完播率提升明显，下期继续用前置对比开头。',
      confirm: true,
    }, hbCookie, { id: proj.id, revision: rev })
    assert.equal(retroDone.status, 200)
    const finalProj = retroDone.data.projects.find(p => p.id === proj.id)
    const finalStages = retroDone.data.stages.filter(s => s.projectId === proj.id)
    assert.equal(finalProj.status, '已发布')
    assert.equal(workflowStatus(finalProj, finalStages, 'retrospective'), 'done')
  })

  await t.test('A5 上游改稿提醒、防重复阶段、整体平移子阶段、删除阶段与区间撞期检查', async () => {
    let ws = (await get('', hbCookie)).data
    const p1Res = await post('project.save', {
      name: '排期联动项目一',
      month: '2026-12',
      category: 'Coding 类',
      status: '已排期',
      ownerIds: [edUser.id],
      platforms: ['B 站'],
      start: '2026-12-10',
      end: '2026-12-15',
      link: '',
      note: '',
    }, hbCookie, { revision: ws.revision })
    const p1 = p1Res.data.projects.at(-1)
    let rev = p1Res.data.revision

    // 先完成 demo -> outline -> script，随后重改 outline，验证 script 保持 done 且挂出上游变更提醒
    for (const [key, text] of [['demo', '样片v1'], ['outline', '大纲v1'], ['script', '脚本v1']]) {
      const r = await post('workflow.step', { key, text, confirm: true }, wrCookie, { id: p1.id, revision: rev })
      assert.equal(r.status, 200)
      rev = r.data.revision
    }
    await new Promise(resolve => setTimeout(resolve, 15))
    const editOutline = await post('workflow.step', { key: 'outline', text: '大纲v2（调整了第二段案例）' }, wrCookie, { id: p1.id, revision: rev })
    assert.equal(editOutline.status, 200)
    rev = editOutline.data.revision
    const p1AfterEdit = editOutline.data.projects.find(p => p.id === p1.id)
    assert.equal(p1AfterEdit.workflow.steps.script.status, 'done')
    const stale = upstreamUpdates(p1AfterEdit, 'script')
    assert.equal(stale.length, 1)
    assert.equal(stale[0].key, 'outline')

    // 点「已核对无误」消除提醒
    const ackRes = await post('workflow.ackUpstream', { key: 'script' }, wrCookie, { id: p1.id, revision: rev })
    assert.equal(ackRes.status, 200)
    rev = ackRes.data.revision
    assert.deepEqual(upstreamUpdates(ackRes.data.projects.find(p => p.id === p1.id), 'script'), [])

    // 无 id 添加「口播粗剪」阶段 -> 自动复用项目已有未排期的「口播粗剪」阶段，不造出重复阶段
    const stagesBefore = ackRes.data.stages.filter(s => s.projectId === p1.id)
    const addDefaultStage = await post('stage.save', {
      projectId: p1.id,
      kind: '口播粗剪',
      name: '口播粗剪',
      status: '进行中',
      start: '2026-12-11',
      end: '2026-12-13',
      startPeriod: 'am',
      endPeriod: 'pm',
      ownerId: edUser.id,
      link: '',
      reviewUrl: '',
    }, hbCookie, { revision: rev })
    assert.equal(addDefaultStage.status, 200)
    rev = addDefaultStage.data.revision
    const stagesAfter = addDefaultStage.data.stages.filter(s => s.projectId === p1.id)
    assert.equal(stagesAfter.length, stagesBefore.length)
    assert.equal(stagesAfter.find(s => s.kind === '口播粗剪').start, '2026-12-11')

    // 整体平移项目排期条 +4 个半天（2 天）-> 未完成的「口播粗剪」自动平移到 12-13 ~ 12-15
    const p1Curr = addDefaultStage.data.projects.find(p => p.id === p1.id)
    const shiftRes = await post('project.save', {
      ...p1Curr,
      start: '2026-12-12',
      end: '2026-12-17',
      shiftStagesDelta: 4,
      baseUpdatedAt: p1Curr.updatedAt,
    }, hbCookie, { id: p1.id, revision: rev })
    assert.equal(shiftRes.status, 200)
    rev = shiftRes.data.revision
    const shiftedRough = shiftRes.data.stages.find(s => s.projectId === p1.id && s.kind === '口播粗剪')
    assert.equal(shiftedRough.start, '2026-12-13')
    assert.equal(shiftedRough.end, '2026-12-15')

    // 跨天区间重叠撞期检查：新建第二个项目，把同一剪辑 edUser 的阶段排在 12-14（落在 12-13 ~ 12-15 区间中间！）
    const p2Clash = await post('project.save', {
      name: '撞期测试项目二',
      month: '2026-12',
      category: 'Coding 类',
      status: '已排期',
      ownerIds: [edUser.id],
      platforms: [],
      start: '2026-12-14',
      end: '2026-12-14',
      link: '',
      note: '',
      checkScheduleImpact: true,
    }, hbCookie, { revision: rev })
    assert.equal(p2Clash.status, 409)
    assert.equal(p2Clash.data.code, 'SCHEDULE_IMPACT_CONFIRM_REQUIRED')
    assert.ok(p2Clash.data.scheduleImpact.ownerConflicts.some(c => c.ownerId === edUser.id))

    // 确认冲突后允许保存
    const p2Saved = await post('project.save', {
      name: '撞期测试项目二',
      month: '2026-12',
      category: 'Coding 类',
      status: '已排期',
      ownerIds: [edUser.id],
      platforms: [],
      start: '2026-12-14',
      end: '2026-12-14',
      link: '',
      note: '',
      checkScheduleImpact: true,
      confirmScheduleImpact: true,
    }, hbCookie, { revision: rev })
    assert.equal(p2Saved.status, 200)
    rev = p2Saved.data.revision
    const p2 = p2Saved.data.projects.at(-1)

    // 添加自定义名称阶段 + 验证 stageLabel 显示 + 删除无视频阶段成功，删除发布节点被拦截
    const customStageRes = await post('stage.save', {
      projectId: p2.id,
      kind: '客户审片',
      name: '第一轮客户审片',
      status: '未开始',
      start: '2026-12-14',
      end: '2026-12-14',
      ownerId: '',
      link: '',
      reviewUrl: '',
    }, hbCookie, { revision: rev })
    assert.equal(customStageRes.status, 200)
    rev = customStageRes.data.revision
    const customStage = customStageRes.data.stages.find(s => s.projectId === p2.id && s.kind === '客户审片')
    assert.equal(stageLabel(customStage), '第一轮客户审片')

    const releaseStage = customStageRes.data.stages.find(s => s.projectId === p2.id && s.kind === '发布／发稿')
    const delRelease = await post('stage.delete', { projectId: p2.id }, hbCookie, { id: releaseStage.id, revision: rev })
    assert.equal(delRelease.status, 422)

    const delCustom = await post('stage.delete', { projectId: p2.id }, hbCookie, { id: customStage.id, revision: rev })
    assert.equal(delCustom.status, 200)
    assert.ok(!delCustom.data.stages.some(s => s.id === customStage.id))
  })

  await t.test('A6 废弃附件 7 天清理、单记录并发锁（跨项目不误报、同项目防覆盖）与任务进展按阶段执行人精准筛选', async () => {
    const ws0 = (await get('', hbCookie)).data
    const pA = (await post('project.save', {
      name: '并发测试项目 A', month: '2026-11', category: 'AIGC 类', status: '进行中',
      ownerIds: [hbUser.id], platforms: [], start: '2026-11-10', end: '2026-11-20', link: '', note: '原备注 A',
    }, hbCookie, { revision: ws0.revision })).data.projects.at(-1)

    const ws1 = (await get('', hbCookie)).data
    const pB = (await post('project.save', {
      name: '并发测试项目 B', month: '2026-12', category: '设计类', status: '已排期',
      ownerIds: [wrUser.id], platforms: [], start: '2026-12-10', end: '2026-12-28', link: '', note: '原备注 B',
    }, wrCookie, { revision: ws1.revision })).data.projects.at(-1)

    // 甲打开了项目 A（记住 pA.updatedAt 和当时的旧全局 revision），期间乙修改了项目 B（全局 revision 增加）
    const snapshotBeforeB = (await get('', hbCookie)).data
    const editB = await post('project.save', {
      ...pB, note: '乙改了项目 B', baseUpdatedAt: pB.updatedAt,
    }, wrCookie, { id: pB.id, revision: snapshotBeforeB.revision })
    assert.equal(editB.status, 200)

    // 甲用旧全局 revision 但携带 pA.updatedAt 保存项目 A -> 跨项目不误报 409，直接成功！
    const editACrossProject = await post('project.save', {
      ...pA, note: '甲改了项目 A', baseUpdatedAt: pA.updatedAt,
    }, hbCookie, { id: pA.id, revision: snapshotBeforeB.revision })
    assert.equal(editACrossProject.status, 200)

    // 反过来：如果后台轮询已拿到最新全局 revision，但甲提交的是 pA 的旧 baseUpdatedAt -> 409 拦截防静默覆盖！
    const staleOverwriteA = await post('project.save', {
      ...pA, note: '旧表单快照覆盖尝试', baseUpdatedAt: pA.updatedAt,
    }, edCookie, { id: pA.id, revision: editACrossProject.data.revision })
    assert.equal(staleOverwriteA.status, 409)

    // 测试 A6 附件清理：1 个在用附件（永久保留）、1 个移除附件（到期清理）、1 个上传中断孤儿附件（到期清理）
    const studioFilesDir = join(directory, 'studio-files')
    const studioPreviewsDir = join(directory, 'studio-previews')
    await mkdir(studioFilesDir, { recursive: true })
    await mkdir(studioPreviewsDir, { recursive: true })

    const activeId = randomUUID()
    const removedId = randomUUID()
    const orphanId = randomUUID()
    const t0 = Date.now()
    for (const [fid, meta] of [
      [activeId, { projectId: pA.id, key: 'demo', by: hbUser.id, file: { id: activeId, name: 'active.mp4', size: 6 }, uploadedAt: new Date(t0).toISOString() }],
      [removedId, { projectId: pA.id, key: 'demo', by: hbUser.id, file: { id: removedId, name: 'removed.mp4', size: 6 }, uploadedAt: new Date(t0).toISOString() }],
      [orphanId, { projectId: pA.id, key: 'demo', by: hbUser.id, file: { id: orphanId, name: 'orphan.mp4', size: 6 }, uploadedAt: new Date(t0).toISOString() }],
    ]) {
      await writeFile(join(studioFilesDir, fid), '123456')
      await writeJson('studio-files/' + fid + '.json', meta)
    }
    await writeFile(join(studioPreviewsDir, removedId + '.jpg'), 'jpg')

    // 先关联 activeId 和 removedId，再移除 removedId（orphanId 始终未关联）
    const wsAttach = (await get('', hbCookie)).data
    const rAttach = await post('workflow.step', {
      key: 'demo',
      files: [{ id: activeId, name: 'active.mp4', size: 6 }, { id: removedId, name: 'removed.mp4', size: 6 }],
    }, hbCookie, { id: pA.id, revision: wsAttach.revision })
    assert.equal(rAttach.status, 200)

    const rDetach = await post('workflow.step', {
      key: 'demo',
      files: [{ id: activeId, name: 'active.mp4', size: 6 }],
    }, hbCookie, { id: pA.id, revision: rAttach.data.revision })
    assert.equal(rDetach.status, 200)

    // 以实际上传、移除时间为准，避免请求耗时超过测试中缩短的保留期。
    const removed = await readJson('studio-files/' + removedId + '.json', () => null, true)
    const detachedAt = Date.parse(removed.data.detachedAt)
    assert.ok(Number.isFinite(detachedAt))
    const cleanEarly = await runMediaCleanup(t0 + 999)
    assert.equal(cleanEarly.studioCleaned, 0)
    for (const fid of [activeId, removedId, orphanId]) await stat(join(studioFilesDir, fid))

    // 上传中断的文件先到期，已移除的附件和预览图要等到各自的保留期结束。
    const cleanOrphan = await runMediaCleanup(t0 + 1000)
    assert.equal(cleanOrphan.studioCleaned, 1)
    await assert.rejects(() => stat(join(studioFilesDir, orphanId)), { code: 'ENOENT' })
    assert.equal((await runMediaCleanup(detachedAt + 1999)).studioCleaned, 0)
    await stat(join(studioFilesDir, removedId))
    await stat(join(studioPreviewsDir, removedId + '.jpg'))
    const cleanExpired = await runMediaCleanup(detachedAt + 2000)
    assert.equal(cleanExpired.studioCleaned, 1)
    await assert.doesNotReject(() => stat(join(studioFilesDir, activeId)))
    await assert.rejects(() => stat(join(studioFilesDir, removedId)), { code: 'ENOENT' })
    await assert.rejects(() => stat(join(studioPreviewsDir, removedId + '.jpg')), { code: 'ENOENT' })

    // 验证跨月未完结带出、逾期检测、已停用成员过滤及任务进展按阶段实际执行人筛选
    const wsFinal = (await get('', hbCookie)).data
    const stageOnPA = wsFinal.stages.find(s => s.projectId === pA.id && s.kind === '视频初稿')
    await post('stage.save', {
      ...stageOnPA,
      ownerId: edUser.id, // 项目 pA 总负责人是黄白，但视频初稿分给了剪辑小张
      end: '2026-11-18',
    }, hbCookie, { id: stageOnPA.id, revision: wsFinal.revision })

    const wsCheck = (await get('', hbCookie)).data
    const pACheck = wsCheck.projects.find(p => p.id === pA.id)
    assert.equal(isProjectOverdue(pACheck, '2026-12-21'), true)
    assert.equal(isCarryoverProject(pACheck, '2026-12'), true)
    assert.equal(isStageOverdue(wsCheck.stages.find(s => s.id === stageOnPA.id), pACheck, '2026-12-21'), true)

    // 12 月视图开启跨月未完结时自动带出 11 月未完结的 pA
    const decWithCarry = filterCollabProjects(wsCheck.projects, { month: '2026-12', includeCarryover: true })
    assert.ok(decWithCarry.some(p => p.id === pA.id))

    // 剪辑小张在任务进展按负责人筛自己时，能准确筛出黄白项目 pA 下分给小张的「视频初稿」！
    const { visible: edTasks } = filterTaskPairs(wsCheck.stages, wsCheck.projects, {
      month: '2026-12',
      includeCarryover: true,
      filters: { owner: edUser.id },
    })
    assert.ok(edTasks.some(([st]) => st.id === stageOnPA.id))
    assert.ok(edTasks.every(([st, proj]) => (st.ownerId || proj.ownerId) === edUser.id))

    // 已停用成员过滤（保留历史已选，隐藏新指派）
    const sampleMembers = [
      { id: 'u1', name: '在职甲' },
      { id: 'u2', name: '离职乙', disabled: true },
    ]
    assert.deepEqual(assignableMembers(sampleMembers).map(m => m.id), ['u1'])
    assert.deepEqual(assignableMembers(sampleMembers, ['u2']).map(m => m.id), ['u1', 'u2'])

    // 无口播项目直接提审精剪视频时，即使上游粗剪未完成，交接提醒也照常显示审核任务 (#24) + 已取消项目停止催办 (#23)
    const noArollStages = [
      { id: 's-aroll', projectId: 'px', kind: '口播粗剪', status: '未开始', videos: [] },
      { id: 's-fine', projectId: 'px', kind: '视频初稿', status: '进行中', videos: [{ id: 'v1', createdAt: '2026-12-20', review: { status: 'submitted' } }] },
    ]
    const activeHandovers = nextHandoverActions({ id: 'px', status: '进行中', ownerId: hbUser.id }, noArollStages, wsCheck.members, null)
    assert.ok(activeHandovers.some(h => h.stepKey === 'fine' && h.kind === 'review'))
    const cancelledHandovers = nextHandoverActions({ id: 'px', status: '已取消', ownerId: hbUser.id }, noArollStages, wsCheck.members, null)
    assert.deepEqual(cancelledHandovers, [])

    // analyzeStageImpact 单元测试：超出项目总排期 + 跨项目人员区间重叠
    const stageImp = analyzeStageImpact(wsCheck, pACheck, '', {
      projectId: pA.id,
      kind: '脚本审核',
      name: '脚本审核',
      status: '进行中',
      ownerId: hbUser.id,
      start: '2026-11-25', // 晚于 pA.end (2026-11-20)
      end: '2026-11-25',
    })
    assert.equal(stageImp.requiresConfirm, true)
    assert.equal(stageImp.outOfRangeStages.length, 1)

    const projImp = analyzeScheduleImpact(wsCheck, '', '2026-12-28', 'pm', [wrUser.id], '2026-12-25', 'am')
    assert.equal(projImp.requiresConfirm, true)
    assert.ok(projImp.ownerConflicts.some(c => c.projectId === pB.id && c.ownerId === wrUser.id))
  })
})
