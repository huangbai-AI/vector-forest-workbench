import { selfReview, sendFinal } from './self-review-fixture.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { zipSync, unzipSync, strToU8, strFromU8 } from 'fflate'

const dir = await mkdtemp(join(tmpdir(), 'vf-astra-audit-'))
process.env.VF_OPS_ADMIN_EMAILS = 'audit-owner@vf.local'
process.env.WORKBENCH_DATA = dir
process.env.WORKBENCH_REVIEW_CLEANUP_MS = '100'
process.env.WORKBENCH_DISABLE_BUILTIN_SKILLS = '1'
process.env.VERCEL = '0'

const { api, runMediaCleanup } = await import('../server.mjs')
const { writeJson, readJson } = await import('../storage.mjs')
const { videoStorage } = await import('../review.mjs')
const {
  buildCurlDownloadArgs,
  checkGithubSkillUpdates,
  githubDownloadTransport,
  saveSkill,
  shouldSendGithubAuth,
} = await import('../skills.mjs')
const { addTopic } = await import('../topics.mjs')
const { executeWorkbenchTool } = await import('../agents.mjs')
const { topicIndex, topicPrompt } = await import('../src/agent-topics.js')

const server = createServer(api)
await new Promise(r => server.listen(0, '127.0.0.1', r))
const endpoint = `http://127.0.0.1:${server.address().port}/api/workbench`

test.after(async () => {
  await new Promise(r => server.close(r))
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})
})

async function post(action, input = {}, cookie = '', extra = {}) {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: JSON.stringify({ action, input, ...extra }),
  })
  return {
    status: res.status,
    data: await res.json().catch(() => ({})),
    cookie: res.headers.get('set-cookie')?.split(';')[0] || '',
  }
}

async function putLocalVideo(stageId, videoId, buf, cookie) {
  const res = await fetch(`${endpoint}?upload=1&stage=${stageId}&video=${videoId}&ext=mp4`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'video/mp4',
      'Content-Length': String(buf.length),
      cookie,
    },
    body: buf,
  })
  assert.ok(res.status === 200 || res.status === 201)
}

function makeSkillZip(name = 'demo-skill') {
  const md = `---\nname: ${name}\ndescription: 测试技能包\n---\n# ${name}\n用于验证下载兜底。\n`
  return Buffer.from(zipSync({
    [`${name}-main/SKILL.md`]: strToU8(md),
  }))
}

test('交叉验收问题全量回归测试（审片防误删/重试、Skill 安全与同步、选题分库、封面精简、慢网批注）', async t => {
  const reg = await post('account.register', {
    email: 'audit-owner@vf.local',
    name: '黄白',
    password: 'password-2026',
  })
  assert.equal(reg.status, 200)
  const cookie = reg.cookie
  const actor = reg.data.user

  await t.test('1. 项目曾有视频修改版过审后，新上传的未过审初稿勾选完成全部批注也不会启动倒计时或被误删', async () => {
    const created = await post('project.save', {
      name: '防误删回归项目',
      month: '2026-12',
      category: 'AIGC 类',
      status: '进行中',
      ownerId: actor.id,
      platforms: ['抖音'],
      link: '',
      note: '',
    }, cookie, { revision: 1 })
    assert.equal(created.status, 200)
    const project = created.data.projects[0]
    const draftStage = created.data.stages.find(s => s.projectId === project.id && s.kind === '视频初稿')
    const modStage = created.data.stages.find(s => s.projectId === project.id && s.kind === '视频修改')
    assert.ok(draftStage && modStage)

    // 先在「视频修改」上传一版并过审
    const modBuf = Buffer.from('mod-approved-video-bytes')
    const begMod = await post('video.begin', { stageId: modStage.id, name: 'mod-v1.mp4', size: modBuf.length }, cookie)
    assert.equal(begMod.status, 200)
    await putLocalVideo(modStage.id, begMod.data.id, modBuf, cookie)
    const comMod = await post('video.commit', { stageId: modStage.id, videoId: begMod.data.id, name: 'mod-v1.mp4', size: modBuf.length }, cookie)
    assert.equal(comMod.status, 200)
    await selfReview(post, modStage.id, begMod.data.id, cookie)
    const subMod = await post('review.submit', { stageId: modStage.id, videoId: begMod.data.id }, cookie)
    await sendFinal(post, modStage.id, begMod.data.id, cookie)
    assert.equal(subMod.status, 200)
    const appMod = await post('review.decide', { stageId: modStage.id, videoId: begMod.data.id, decision: 'approved' }, cookie)
    assert.equal(appMod.status, 200)

    // 等待一点时间，确保新初稿的创建时间晚于此前修改版的过审时间
    await new Promise(r => setTimeout(r, 20))

    // 之后再在「视频初稿」上传全新的未提审初稿
    const newDraftBuf = Buffer.from('new-unsubmitted-draft-video-bytes')
    const begDraft = await post('video.begin', { stageId: draftStage.id, name: 'draft-new.mp4', size: newDraftBuf.length }, cookie)
    assert.equal(begDraft.status, 200)
    await putLocalVideo(draftStage.id, begDraft.data.id, newDraftBuf, cookie)
    const comDraft = await post('video.commit', { stageId: draftStage.id, videoId: begDraft.data.id, name: 'draft-new.mp4', size: newDraftBuf.length }, cookie)
    assert.equal(comDraft.status, 200)

    // 给新初稿添加一条批注，然后勾选为已修改（全部批注完成）
    const commentId = randomUUID()
    const addNote = await post('comments.update', {
      stageId: draftStage.id,
      videoId: begDraft.data.id,
      operation: 'add',
      id: commentId,
      time: 3.5,
      text: '开头声音小了一点',
      revision: 0,
    }, cookie)
    assert.equal(addNote.status, 200)

    const resolveNote = await post('comments.update', {
      stageId: draftStage.id,
      videoId: begDraft.data.id,
      operation: 'status',
      id: commentId,
      resolved: true,
      revision: addNote.data.revision,
    }, cookie)
    assert.equal(resolveNote.status, 200)

    // 断言：未过审新初稿绝对没有启动 cleanupAt
    const storedAfterResolve = (await readJson('workbench.json', () => ({}))).data
    const storedDraft = storedAfterResolve.stages.find(s => s.id === draftStage.id).videos.find(v => v.id === begDraft.data.id)
    assert.ok(storedDraft, '新初稿应保持在活跃视频列表')
    assert.equal(storedDraft.cleanupAt, undefined, '未过审的新初稿不应启动 3 天清理倒计时')

    // 即使人工污染挂了过期 cleanupAt，runMediaCleanup 也不会删除它，还会自动清除错误倒计时
    storedDraft.cleanupAt = new Date(Date.now() - 5000).toISOString()
    storedDraft.completedAt = new Date(Date.now() - 10000).toISOString()
    await writeJson('workbench.json', storedAfterResolve)

    await runMediaCleanup(Date.now() + 5000)

    const draftFilePath = join(dir, 'review-videos', draftStage.id, `${begDraft.data.id}.mp4`)
    await assert.doesNotReject(() => stat(draftFilePath), '未过审的新初稿视频文件绝不能被自动删除')
    const afterCleanup = (await readJson('workbench.json', () => ({}))).data
    const stillThere = afterCleanup.stages.find(s => s.id === draftStage.id).videos.find(v => v.id === begDraft.data.id)
    assert.ok(stillThere, '未过审的新初稿绝不能从阶段中移除')
    assert.equal(stillThere.cleanupAt, undefined, '被误挂的倒计时应被安全护栏自动清除')
  })

  await t.test('2. 物理文件删除失败时不得标记为已清理，故障恢复后下次清理自动重试成功', async () => {
    const ws = (await readJson('workbench.json', () => ({}))).data
    const project = ws.projects[0]
    const stage = ws.stages.find(s => s.projectId === project.id && s.kind === '视频修改')
    const buf = Buffer.from('retry-cleanup-video-bytes')
    const beg = await post('video.begin', { stageId: stage.id, name: 'retry-v2.mp4', size: buf.length }, cookie)
    await putLocalVideo(stage.id, beg.data.id, buf, cookie)
    await post('video.commit', { stageId: stage.id, videoId: beg.data.id, name: 'retry-v2.mp4', size: buf.length }, cookie)
    await selfReview(post, stage.id, beg.data.id, cookie)
    await post('review.submit', { stageId: stage.id, videoId: beg.data.id }, cookie)
    await sendFinal(post, stage.id, beg.data.id, cookie)
    await post('review.decide', { stageId: stage.id, videoId: beg.data.id, decision: 'approved' }, cookie)

    const rawFile = join(dir, 'review-videos', stage.id, `${beg.data.id}.mp4`)
    await assert.doesNotReject(() => stat(rawFile))

    const originalRemoveMedia = videoStorage.removeMedia
    try {
      // 模拟删除失败（例如磁盘只读/权限错误）
      videoStorage.removeMedia = async () => {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
      }
      const resFail = await runMediaCleanup(Date.now() + 10000)
      assert.equal(resFail.reviewCleaned, 0, '删除失败时不应计入已清理')

      const afterFail = (await readJson('workbench.json', () => ({}))).data
      const stAfterFail = afterFail.stages.find(s => s.id === stage.id)
      assert.ok(stAfterFail.videos.some(v => v.id === beg.data.id), '删除失败的视频必须继续保留在待清理队列')
      assert.ok(!(stAfterFail.archivedVideos || []).some(v => v.id === beg.data.id), '删除失败的视频不得提前归档为已清理')
      await assert.doesNotReject(() => stat(rawFile))
    } finally {
      videoStorage.removeMedia = originalRemoveMedia
    }

    // 恢复正常删除能力后再次执行，自动重试成功
    const resOk = await runMediaCleanup(Date.now() + 10000)
    assert.ok(resOk.reviewCleaned >= 1, '故障恢复后应自动重试并清理成功')
    await assert.rejects(() => stat(rawFile), { code: 'ENOENT' })
    const afterOk = (await readJson('workbench.json', () => ({}))).data
    const stAfterOk = afterOk.stages.find(s => s.id === stage.id)
    assert.ok(!stAfterOk.videos.some(v => v.id === beg.data.id))
    assert.ok((stAfterOk.archivedVideos || []).some(v => v.id === beg.data.id && v.reason === 'auto_cleanup_3d'))
  })

  await t.test('3. Skill 库严禁向第三方镜像携带 GITHUB_TOKEN，且下载中断可自动切入备用下载流程', async () => {
    assert.equal(shouldSendGithubAuth('https://codeload.github.com/org/repo/zip/main'), true)
    assert.equal(shouldSendGithubAuth('https://github.com/org/repo'), true)
    assert.equal(shouldSendGithubAuth('https://ghfast.top/https://github.com/org/repo/archive/refs/heads/main.zip'), false)
    assert.equal(shouldSendGithubAuth('http://codeload.github.com/org/repo/zip/main'), false)

    const officialArgs = buildCurlDownloadArgs('https://codeload.github.com/org/repo/zip/main', '', 'ghp_secret_123')
    assert.ok(officialArgs.some(a => a.includes('ghp_secret_123')), '官方 GitHub HTTPS 域名可携带认证头')

    const mirrorArgs = buildCurlDownloadArgs('https://ghfast.top/https://github.com/org/repo/archive/refs/heads/main.zip', '', 'ghp_secret_123')
    assert.ok(!mirrorArgs.some(a => a.includes('ghp_secret_123') || a.includes('Authorization')), '第三方镜像绝不允许携带 GITHUB_TOKEN 或 Authorization 头')

    // 验证下载到一半（res.ok 但 arrayBuffer 断网抛错）能正常进入备用下载流程
    const prevFetch = globalThis.fetch
    const prevAllow = githubDownloadTransport.allowFallback
    const prevProxy = githubDownloadTransport.detectProxy
    const prevDownload = githubDownloadTransport.downloadFallback
    const fallbackCalled = []
    try {
      globalThis.fetch = async url => {
        const u = String(url)
        if (u.includes('codeload.github.com')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-length': '1024' }),
            async arrayBuffer() {
              throw new Error('socket hang up mid-stream')
            },
          }
        }
        throw new Error('network timeout')
      }
      githubDownloadTransport.allowFallback = () => true
      githubDownloadTransport.detectProxy = async () => ''
      githubDownloadTransport.downloadFallback = async targetUrl => {
        fallbackCalled.push(targetUrl)
        if (targetUrl.startsWith('https://ghfast.top/')) return makeSkillZip('fallback-demo')
        throw new Error('direct curl failed')
      }

      const saved = await saveSkill({
        githubUrl: 'https://github.com/demo-org/fallback-demo',
        name: '断网兜底测试技能',
      }, actor)
      assert.ok(saved.saved?.id)
      assert.ok(fallbackCalled.some(u => u.includes('codeload.github.com')))
      assert.ok(fallbackCalled.some(u => u.startsWith('https://ghfast.top/')), '流式读取中途断网后必须进入备用下载流程')
    } finally {
      globalThis.fetch = prevFetch
      githubDownloadTransport.allowFallback = prevAllow
      githubDownloadTransport.detectProxy = prevProxy
      githubDownloadTransport.downloadFallback = prevDownload
    }
  })

  await t.test('4. Skill 库所有关联仓库同步检查失败时，必须如实报告失败数量而不能假装已是最新', async () => {
    const prevFetch = globalThis.fetch
    try {
      globalThis.fetch = async () => {
        throw new Error('ETIMEDOUT')
      }
      const result = await checkGithubSkillUpdates({ force: true, actor })
      assert.ok(result.total >= 1, '应统计到关联 GitHub 的仓库数')
      assert.equal(result.checked, 0, '全网失败时成功检查数必须为 0')
      assert.equal(result.failedCount, result.total, '失败数量必须如实上报')
      assert.ok(result.failedNames.length >= 1)
    } finally {
      globalThis.fetch = prevFetch
    }
  })

  await t.test('5. 选题中台智能搜索与工具检索严格按「选题库 / 参考视频库」分库隔离不混排', async () => {
    await addTopic({
      title: '原创选题：AI 剪辑全流程',
      description: '准备实测 AI 自动粗剪和字幕校对的全流程对比',
      category: '选题',
    }, actor)
    await addTopic({
      url: 'https://www.bilibili.com/video/BV1xx411c7mD',
      title: '参考视频：AI 剪辑节奏拆解',
      recommendation: '开头三秒节奏抓人，适合参考转场设计',
      category: '参考',
    }, actor)

    const topicOnly = await executeWorkbenchTool('list_topics', {}, {
      actor,
      context: { page: 'topics', topicPartition: '选题' },
    })
    assert.equal(topicOnly.result.category, '选题')
    assert.ok(topicOnly.result.items.length >= 1)
    assert.ok(topicOnly.result.items.every(i => i.category === '选题'), '选题库检索绝不能混入参考视频')

    const refOnly = await executeWorkbenchTool('list_topics', {}, {
      actor,
      context: { page: 'topics', topicPartition: '参考' },
    })
    assert.equal(refOnly.result.category, '参考')
    assert.ok(refOnly.result.items.length >= 1)
    assert.ok(refOnly.result.items.every(i => i.category === '参考'), '参考视频库检索绝不能混入选题库')

    const promptText = topicPrompt(topicIndex(topicOnly.result.items), 'AI 剪辑', { partition: '选题' })
    assert.match(promptText, /仅限选题库/)
    assert.doesNotMatch(promptText, /BV1xx411c7mD/)
  })

  await t.test('6. 前端关键护栏核验：无旧永久保留文案、批注版本单调、选题不自动挂项目、封面不提交隐藏旧参数', async () => {
    const [wfSrc, vrSrc, tlSrc, crSrc, slSrc] = await Promise.all([
      readFile(new URL('../src/ReviewWorkflow.jsx', import.meta.url), 'utf8'),
      readFile(new URL('../src/VideoReview.jsx', import.meta.url), 'utf8'),
      readFile(new URL('../src/TopicLibrary.jsx', import.meta.url), 'utf8'),
      readFile(new URL('../src/Creation.jsx', import.meta.url), 'utf8'),
      readFile(new URL('../src/SkillLibrary.jsx', import.meta.url), 'utf8'),
    ])
    assert.doesNotMatch(wfSrc, /文字批注与审核记录永久保留/)
    assert.doesNotMatch(vrSrc, /cur\.revision >= result\.revision && cur\.items\?\.length/)
    assert.doesNotMatch(tlSrc, /projectId:\s*project\?\.id/)
    assert.doesNotMatch(crSrc, /draft\.(subtitle|focus|highlight|directions)/)
    assert.match(slSrc, /failedCount/)
    assert.match(slSrc, /checked < total/)
  })

  await t.test('7. 时间穿插防误删：12月1日传修改版 -> 12月3日传未提审新初稿 -> 12月4日过审旧修改版 -> 12月7日绝不误删新初稿', async () => {
    const created = await post('project.save', {
      name: '跨天交叉审片防误删项目',
      month: '2026-12',
      category: 'AIGC 类',
      status: '进行中',
      ownerId: actor.id,
      platforms: ['小红书'],
      link: '',
      note: '',
    }, cookie, { revision: (await readJson('workbench.json', () => ({}))).data.revision })
    assert.equal(created.status, 200)
    const proj = created.data.projects.find(p => p.name === '跨天交叉审片防误删项目')
    const draftSt = created.data.stages.find(s => s.projectId === proj.id && s.kind === '视频初稿')
    const modSt = created.data.stages.find(s => s.projectId === proj.id && s.kind === '视频修改')

    // 1) 12 月 1 日上传修改版并提审
    const modBuf = Buffer.from('mod-dec01-bytes')
    const begMod = await post('video.begin', { stageId: modSt.id, name: 'mod-1201.mp4', size: modBuf.length }, cookie)
    await putLocalVideo(modSt.id, begMod.data.id, modBuf, cookie)
    await post('video.commit', { stageId: modSt.id, videoId: begMod.data.id, name: 'mod-1201.mp4', size: modBuf.length }, cookie)
    await selfReview(post, modSt.id, begMod.data.id, cookie)
    await post('review.submit', { stageId: modSt.id, videoId: begMod.data.id }, cookie)
    await sendFinal(post, modSt.id, begMod.data.id, cookie)

    // 2) 12 月 3 日上传新的初稿（未提审）
    const draftBuf = Buffer.from('draft-dec03-unsubmitted-bytes')
    const begDraft = await post('video.begin', { stageId: draftSt.id, name: 'draft-1203.mp4', size: draftBuf.length }, cookie)
    await putLocalVideo(draftSt.id, begDraft.data.id, draftBuf, cookie)
    await post('video.commit', { stageId: draftSt.id, videoId: begDraft.data.id, name: 'draft-1203.mp4', size: draftBuf.length }, cookie)
    // 等待后台异步转码探测落盘收尾，避免测试直接改磁盘 JSON 时与转码回调并发覆盖
    await new Promise(r => setTimeout(r, 150))

    // 精确写入 12 月 1 日与 12 月 3 日时间戳
    const wsBeforeApprove = (await readJson('workbench.json', () => ({}))).data
    const storedMod = wsBeforeApprove.stages.find(s => s.id === modSt.id).videos.find(v => v.id === begMod.data.id)
    const storedDraft = wsBeforeApprove.stages.find(s => s.id === draftSt.id).videos.find(v => v.id === begDraft.data.id)
    storedMod.createdAt = '2026-12-01T10:00:00.000Z'
    storedMod.review.submittedAt = '2026-12-01T10:05:00.000Z'
    storedDraft.createdAt = '2026-12-03T10:00:00.000Z'
    wsBeforeApprove.stages.find(s => s.id === draftSt.id).status = '进行中'
    wsBeforeApprove.revision++
    await writeJson('workbench.json', wsBeforeApprove)

    // 3) 12 月 4 日审核通过 12 月 1 日的修改版
    const decideRes = await post('review.decide', {
      stageId: modSt.id,
      videoId: begMod.data.id,
      decision: 'approved',
    }, cookie)
    assert.equal(decideRes.status, 200)

    const wsAfterApprove = (await readJson('workbench.json', () => ({}))).data
    const draftAfterApprove = wsAfterApprove.stages.find(s => s.id === draftSt.id).videos.find(v => v.id === begDraft.data.id)
    assert.equal(draftAfterApprove.cleanupAt, undefined, '12月4日通过旧修改版时，绝不能给12月3日上传的未提审新初稿挂上清理倒计时')
    assert.equal(wsAfterApprove.stages.find(s => s.id === draftSt.id).status, '进行中', '存在未提审新初稿时，初稿阶段状态应保持进行中')

    // 4) 推进到 12 月 7 日（超过 3 天保留期）执行清理
    await runMediaCleanup(Date.now() + 5 * 24 * 3600 * 1000)

    const modFilePath = join(dir, 'review-videos', modSt.id, `${begMod.data.id}.mp4`)
    const draftFilePath = join(dir, 'review-videos', draftSt.id, `${begDraft.data.id}.mp4`)
    await assert.rejects(() => stat(modFilePath), { code: 'ENOENT' }, '已过审满3天的旧修改版应正常清理')
    await assert.doesNotReject(() => stat(draftFilePath), '未提审的新初稿物理文件绝不能被连带清理')

    const wsDec07 = (await readJson('workbench.json', () => ({}))).data
    assert.ok(
      wsDec07.stages.find(s => s.id === draftSt.id).videos.some(v => v.id === begDraft.data.id),
      '未提审的新初稿必须继续安全保留在初稿阶段中',
    )
  })

  await t.test('8. Skill 库无历史 commit（内置/换绑/镜像入库）与不存在分支时，同步检查必须真实拉包比对并拒绝误报最新版', async () => {
    // 构造一个模拟内置或镜像入库后缺少 githubCommit 与 contentHash 的记录
    const skillsData = (await readJson('skills.json', () => ({ revision: 1, items: [] }))).data
    const seedId = 'seed-no-commit-skill'
    skillsData.items.push({
      id: seedId,
      name: '无初始Commit测试技能',
      slug: 'seed-no-commit',
      category: 'planning',
      description: '旧版说明',
      descriptionSource: 'builtin',
      builtin: true,
      githubUrl: 'https://github.com/demo-org/seed-no-commit',
      githubCommit: '',
      fileCount: 1,
      packageSize: 120,
      files: ['SKILL.md'],
      skillMarkdown: '---\nname: seed-no-commit\ndescription: 旧版说明\n---\n# 旧版内容 v1\n',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    })
    const badBranchId = 'bad-branch-skill'
    skillsData.items.push({
      id: badBranchId,
      name: '错误分支技能',
      slug: 'bad-branch-skill',
      category: 'planning',
      description: '指向已删除分支',
      githubUrl: 'https://github.com/demo-org/seed-no-commit/tree/deleted-branch',
      githubCommit: '1111111',
      fileCount: 1,
      packageSize: 120,
      files: ['SKILL.md'],
      skillMarkdown: '# 旧内容',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    })
    skillsData.revision = (skillsData.revision || 0) + 1
    await writeJson('skills.json', skillsData)

    const prevFetch = globalThis.fetch
    const v2Zip = Buffer.from(zipSync({
      'seed-no-commit-main/SKILL.md': strToU8('---\nname: seed-no-commit\ndescription: 新版说明 v2\n---\n# 全新升级内容 v2\n'),
    }))
    try {
      globalThis.fetch = async url => {
        const u = String(url)
        if (u.includes('info/refs?service=git-upload-pack')) {
          const pkt = '001e# service=git-upload-pack\n00000041abcdef1234567890abcdef1234567890abcdef12 HEAD\0symref=HEAD:refs/heads/main\n003fabcdef1234567890abcdef1234567890abcdef12 refs/heads/main\n0000'
          return new Response(pkt, { status: 200 })
        }
        if (u.includes('codeload.github.com/demo-org/seed-no-commit/zip/main')) {
          return new Response(v2Zip, { status: 200, headers: { 'content-length': String(v2Zip.length) } })
        }
        if (u.includes('/commits/deleted-branch') || u.includes('/zip/deleted-branch')) {
          return new Response('Not Found', { status: 404 })
        }
        return new Response('Offline', { status: 503 })
      }

      const res = await checkGithubSkillUpdates({ force: true, actor })
      assert.ok(res.updatedNames.includes('无初始Commit测试技能'), '缺少初始 githubCommit 但远端内容已变时，必须拉取更新并计入 updatedNames，绝不能静默误报已是最新版')
      assert.ok(res.failedNames.includes('错误分支技能'), '指定分支在远端不存在时，绝不能用默认分支 HEAD 冒充成功，必须计入失败列表')
      const updatedSeed = res.items.find(i => i.id === seedId)
      assert.equal(updatedSeed.githubCommit, 'abcdef1')
      assert.match(updatedSeed.skillMarkdown, /全新升级内容 v2/)
      assert.ok(updatedSeed.contentHash, '同步后应补齐真实 contentHash')
    } finally {
      globalThis.fetch = prevFetch
    }
  })

  await t.test('9. 无历史版本记录时仅修改技能内部脚本（文件名与 SKILL.md 不变），首次同步必须如实报告已更新', async () => {
    const sameMd = '---\nname: script-only-change\ndescription: 固定说明文档\n---\n# 固定标题与正文\n'
    const oldPkgZip = Buffer.from(zipSync({
      'script-only-change/SKILL.md': strToU8(sameMd),
      'script-only-change/scripts/run.py': strToU8('print("old_v1")\n'),
    }))
    const newRemoteZip = Buffer.from(zipSync({
      'script-only-change-main/SKILL.md': strToU8(sameMd),
      'script-only-change-main/scripts/run.py': strToU8('print("new_v2_patched")\n'),
    }))

    // 场景 A：本地已有旧 zip 包但记录缺少 githubCommit 与 contentHash；场景 B：内置目录记录尚未缓存旧 zip 包
    const pkgDir = join(dir, 'skill-packages')
    await (await import('node:fs/promises')).mkdir(pkgDir, { recursive: true })
    const storedNoHashId = 'stored-no-hash-script-skill'
    const unstoredBuiltinId = 'unstored-builtin-script-skill'
    await writeFile(join(pkgDir, `${storedNoHashId}.zip`), oldPkgZip)

    const skillsData = (await readJson('skills.json', () => ({ revision: 1, items: [] }))).data
    skillsData.items = skillsData.items.filter(i => i.githubUrl?.includes('script-only'))
    skillsData.items.push(
      {
        id: storedNoHashId,
        name: '仅改内部脚本测试A',
        slug: 'script-only-a',
        category: 'editing',
        description: '固定说明文档',
        githubUrl: 'https://github.com/demo-org/script-only-a',
        githubCommit: '',
        contentHash: '',
        fileCount: 2,
        packageSize: oldPkgZip.length,
        files: ['SKILL.md', 'scripts/run.py'],
        skillMarkdown: sameMd,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
      {
        id: unstoredBuiltinId,
        name: '仅改内部脚本测试B',
        slug: 'script-only-b',
        category: 'editing',
        description: '固定说明文档',
        builtin: true,
        githubUrl: 'https://github.com/demo-org/script-only-b',
        githubCommit: '',
        contentHash: '',
        fileCount: 2,
        packageSize: oldPkgZip.length,
        files: ['SKILL.md', 'scripts/run.py'],
        skillMarkdown: sameMd,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    )
    skillsData.revision++
    await writeJson('skills.json', skillsData)

    const prevFetch = globalThis.fetch
    try {
      globalThis.fetch = async url => {
        const u = String(url)
        if (u.includes('script-only-') && u.includes('info/refs?service=git-upload-pack')) {
          const pkt = '001e# service=git-upload-pack\n000000412222222333333344444445555555666666677777 HEAD\0symref=HEAD:refs/heads/main\n003f2222222333333344444445555555666666677777 refs/heads/main\n0000'
          return new Response(pkt, { status: 200 })
        }
        if (u.includes('codeload.github.com/demo-org/script-only-')) {
          return new Response(newRemoteZip, { status: 200 })
        }
        return new Response('Offline', { status: 503 })
      }

      const res = await checkGithubSkillUpdates({ force: true, actor })
      assert.ok(res.updatedNames.includes('仅改内部脚本测试A'), '已存旧包但内部脚本字节已改时，即使文件名与 SKILL.md 不变也必须提示已更新')
      assert.ok(res.updatedNames.includes('仅改内部脚本测试B'), '未缓存旧包且含内部脚本的内置记录首次同步落盘新版时，必须如实提示已更新')

      // 第二次在远端无任何改动的情况下再同步，此时已有精确 contentHash 与 commit，应准确返回 updatedCount: 0
      const resAgain = await checkGithubSkillUpdates({ force: true, actor })
      assert.ok(!resAgain.updatedNames.includes('仅改内部脚本测试A'))
      assert.ok(!resAgain.updatedNames.includes('仅改内部脚本测试B'))
    } finally {
      globalThis.fetch = prevFetch
    }
  })

  await t.test('10. 同步下载进行中更换关联仓库时，迟到的旧仓库下载结果绝不能覆盖新仓库内容与安装包', async () => {
    const oldRepoZip = Buffer.from(zipSync({
      'old-repo-main/SKILL.md': strToU8('---\nname: race-skill\ndescription: 旧仓库内容\n---\n# 旧仓库过期版本\n'),
    }))
    const newRepoZip = Buffer.from(zipSync({
      'new-repo-main/SKILL.md': strToU8('---\nname: race-skill\ndescription: 新仓库内容\n---\n# 换绑后的新仓库正式版本\n'),
    }))

    const raceId = 'race-rebind-skill'
    const skillsData = (await readJson('skills.json', () => ({ revision: 1, items: [] }))).data
    skillsData.items = [{
      id: raceId,
      name: '并发换绑防覆盖技能',
      slug: 'race-skill',
      category: 'editing',
      description: '初始版本',
      githubUrl: 'https://github.com/demo-org/old-repo',
      githubCommit: '1111111',
      contentHash: 'oldhash000',
      fileCount: 1,
      packageSize: 100,
      files: ['SKILL.md'],
      skillMarkdown: '# 初始版本',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    }]
    skillsData.revision++
    await writeJson('skills.json', skillsData)

    let releaseOldDownload
    const oldDownloadGate = new Promise(resolve => { releaseOldDownload = resolve })
    let oldDownloadStartedResolve
    const oldDownloadStarted = new Promise(resolve => { oldDownloadStartedResolve = resolve })

    const prevFetch = globalThis.fetch
    try {
      globalThis.fetch = async url => {
        const u = String(url)
        if (u.includes('old-repo.git/info/refs')) {
          const pkt = '001e# service=git-upload-pack\n000000418888888999999900000001111111222222233333 HEAD\0symref=HEAD:refs/heads/main\n003f8888888999999900000001111111222222233333 refs/heads/main\n0000'
          return new Response(pkt, { status: 200 })
        }
        if (u.includes('codeload.github.com/demo-org/old-repo/zip/main')) {
          oldDownloadStartedResolve()
          await oldDownloadGate
          return new Response(oldRepoZip, { status: 200 })
        }
        if (u.includes('new-repo.git/info/refs')) {
          const pkt = '001e# service=git-upload-pack\n00000041fffffffeeeeeedddddddcccccccbbbbbbbaaaaaa HEAD\0symref=HEAD:refs/heads/main\n003fffffffffeeeeeedddddddcccccccbbbbbbbaaaaaa refs/heads/main\n0000'
          return new Response(pkt, { status: 200 })
        }
        if (u.includes('codeload.github.com/demo-org/new-repo/zip/main')) {
          return new Response(newRepoZip, { status: 200 })
        }
        return new Response('Offline', { status: 503 })
      }

      // 1) 启动后台/手动同步，卡在 old-repo 下载途中
      const syncPromise = checkGithubSkillUpdates({ force: true, actor })
      await oldDownloadStarted

      // 2) 在 old-repo 尚未下载完期间，用户将关联仓库换绑为 new-repo 并立即拉取保存新仓库内容
      const rebound = await saveSkill({
        id: raceId,
        name: '并发换绑防覆盖技能',
        githubUrl: 'https://github.com/demo-org/new-repo',
        syncGithub: true,
      }, actor)
      assert.equal(rebound.saved.githubUrl, 'https://github.com/demo-org/new-repo')
      assert.match(rebound.saved.skillMarkdown, /换绑后的新仓库正式版本/)

      // 3) 放行迟到的 old-repo 下载完成
      releaseOldDownload()
      const syncRes = await syncPromise
      assert.equal(syncRes.updatedCount, 0, '已被换绑的旧仓库下载结果应被丢弃，不得计为更新')

      // 4) 核验最终元数据与磁盘 zip 包均保持为 new-repo，未被 old-repo 覆盖
      const finalSkills = (await readJson('skills.json', () => ({ items: [] }))).data
      const finalRecord = finalSkills.items.find(i => i.id === raceId)
      assert.equal(finalRecord.githubUrl, 'https://github.com/demo-org/new-repo')
      assert.match(finalRecord.skillMarkdown, /换绑后的新仓库正式版本/)

      const diskZipBytes = await readFile(join(dir, 'skill-packages', `${raceId}.zip`))
      const unzipped = unzipSync(new Uint8Array(diskZipBytes))
      const diskMd = strFromU8(unzipped['race-skill/SKILL.md'])
      assert.match(diskMd, /换绑后的新仓库正式版本/)
      assert.doesNotMatch(diskMd, /旧仓库过期版本/)
    } finally {
      globalThis.fetch = prevFetch
    }
  })

  await t.test('11. A 下载期间只换绑 B（不立即拉包）：释放 A 后自动补查拉取 B（或标记 staleCount），绝不误报已是最新', async () => {
    const repoAZip = Buffer.from(zipSync({
      'repo-a-main/SKILL.md': strToU8('---\nname: lazy-rebind\ndescription: A仓库说明\n---\n# A仓库正文\n'),
      'repo-a-main/scripts/run.sh': strToU8('echo "from_A"\n'),
    }))
    const repoBZip = Buffer.from(zipSync({
      'repo-b-main/SKILL.md': strToU8('---\nname: lazy-rebind\ndescription: B仓库说明\n---\n# B仓库全新正文\n'),
      'repo-b-main/scripts/run.sh': strToU8('echo "from_B"\n'),
    }))

    const targetId = 'lazy-rebind-during-sync'
    const skillsData = (await readJson('skills.json', () => ({ revision: 1, items: [] }))).data
    skillsData.items = [{
      id: targetId,
      name: '懒换绑并发同步技能',
      slug: 'lazy-rebind',
      category: 'editing',
      description: '旧记录',
      githubUrl: 'https://github.com/demo-org/repo-a',
      githubCommit: '1111111',
      contentHash: 'hash_a_0',
      fileCount: 1,
      packageSize: 100,
      files: ['SKILL.md'],
      skillMarkdown: '# 旧记录',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    }]
    skillsData.revision++
    await writeJson('skills.json', skillsData)

    let releaseADownload
    const aDownloadGate = new Promise(resolve => { releaseADownload = resolve })
    let aStartedResolve
    const aStarted = new Promise(resolve => { aStartedResolve = resolve })

    const prevFetch = globalThis.fetch
    try {
      globalThis.fetch = async url => {
        const u = String(url)
        if (u.includes('repo-a.git/info/refs')) {
          const pkt = '001e# service=git-upload-pack\n00000041aaaaaaa111111122222223333333444444455555 HEAD\0symref=HEAD:refs/heads/main\n003faaaaaaa111111122222223333333444444455555 refs/heads/main\n0000'
          return new Response(pkt, { status: 200 })
        }
        if (u.includes('codeload.github.com/demo-org/repo-a/zip/main')) {
          aStartedResolve()
          await aDownloadGate
          return new Response(repoAZip, { status: 200 })
        }
        if (u.includes('repo-b.git/info/refs')) {
          const pkt = '001e# service=git-upload-pack\n00000041bbbbbbb999999988888887777777666666655555 HEAD\0symref=HEAD:refs/heads/main\n003fbbbbbbb999999988888887777777666666655555 refs/heads/main\n0000'
          return new Response(pkt, { status: 200 })
        }
        if (u.includes('codeload.github.com/demo-org/repo-b/zip/main')) {
          return new Response(repoBZip, { status: 200 })
        }
        return new Response('Offline', { status: 503 })
      }

      const syncTask = checkGithubSkillUpdates({ force: true, actor })
      await aStarted

      // A 下载期间：只填写 B 地址保存（不传 syncGithub，不立即拉包）
      const lazyRebind = await saveSkill({
        id: targetId,
        name: '懒换绑并发同步技能',
        githubUrl: 'https://github.com/demo-org/repo-b',
      }, actor)
      assert.equal(lazyRebind.saved.githubUrl, 'https://github.com/demo-org/repo-b')
      assert.equal(lazyRebind.saved.contentHash, '')
      assert.equal(lazyRebind.saved.githubCommit, '')

      // 释放 A：旧结果被丢弃后，自动触发对未核对新仓库 B 的补查拉包
      releaseADownload()
      const syncRes = await syncTask
      assert.equal(syncRes.total, 1)
      assert.equal(syncRes.checked, 1)
      assert.equal(syncRes.failedCount, 0)
      assert.equal(syncRes.updatedCount, 1, '新换绑且尚未拉包的仓库 B 在补查落盘后必须计入已更新，绝不能误报 updatedCount=0')
      assert.ok(syncRes.updatedNames.includes('懒换绑并发同步技能'))

      const itemB = syncRes.items.find(i => i.id === targetId)
      assert.equal(itemB.githubCommit, 'bbbbbbb')
      assert.ok(itemB.contentHash, '补查后 B 必须具备真实 contentHash')
      assert.match(itemB.skillMarkdown, /B仓库全新正文/)

      // 再测极端连续换绑（补查 B 期间又被第三次改成 C）：此时超过单轮补查上限，必须返回 checked: 0, staleCount: 1，绝不误报最新
      let releaseB2
      const b2Gate = new Promise(r => { releaseB2 = r })
      let b2StartedResolve
      const b2Started = new Promise(r => { b2StartedResolve = r })
      let releaseA2
      const a2Gate = new Promise(r => { releaseA2 = r })
      let a2StartedResolve
      const a2Started = new Promise(r => { a2StartedResolve = r })

      await saveSkill({ id: targetId, name: '懒换绑并发同步技能', githubUrl: 'https://github.com/demo-org/repo-a' }, actor)

      globalThis.fetch = async url => {
        const u = String(url)
        if (u.includes('repo-a.git/info/refs')) {
          return new Response('001e# service=git-upload-pack\n00000041aaaaaaa111111122222223333333444444455555 HEAD\0symref=HEAD:refs/heads/main\n003faaaaaaa111111122222223333333444444455555 refs/heads/main\n0000', { status: 200 })
        }
        if (u.includes('codeload.github.com/demo-org/repo-a/zip/main')) {
          a2StartedResolve()
          await a2Gate
          return new Response(repoAZip, { status: 200 })
        }
        if (u.includes('repo-b.git/info/refs')) {
          return new Response('001e# service=git-upload-pack\n00000041bbbbbbb999999988888887777777666666655555 HEAD\0symref=HEAD:refs/heads/main\n003fbbbbbbb999999988888887777777666666655555 refs/heads/main\n0000', { status: 200 })
        }
        if (u.includes('codeload.github.com/demo-org/repo-b/zip/main')) {
          b2StartedResolve()
          await b2Gate
          return new Response(repoBZip, { status: 200 })
        }
        return new Response('Offline', { status: 503 })
      }

      const syncTask2 = checkGithubSkillUpdates({ force: true, actor })
      await a2Started
      await saveSkill({ id: targetId, name: '懒换绑并发同步技能', githubUrl: 'https://github.com/demo-org/repo-b' }, actor)
      releaseA2()
      await b2Started
      await saveSkill({ id: targetId, name: '懒换绑并发同步技能', githubUrl: 'https://github.com/demo-org/repo-c' }, actor)
      releaseB2()

      const syncRes2 = await syncTask2
      assert.equal(syncRes2.total, 1)
      assert.equal(syncRes2.checked, 0, '已失效的旧检查绝不能算进 checked')
      assert.equal(syncRes2.staleCount, 1, '未完成最新仓库核对的记录必须标记 staleCount=1')
    } finally {
      globalThis.fetch = prevFetch
    }
  })

  await t.test('12. 先同步 A -> 清空地址解绑保存 -> 再只填 B 地址保存（不上传新包）：彻底清除 A 旧包与旧说明，下载自动拉取 B', async () => {
    const zipA = Buffer.from(zipSync({
      'unbind-rebind-main/SKILL.md': strToU8('---\nname: unbind-rebind\ndescription: A旧说明\n---\n# A旧说明文档\n'),
      'unbind-rebind-main/scripts/run.py': strToU8('print("OLD_SCRIPT_FROM_A")\n'),
    }))
    const zipB = Buffer.from(zipSync({
      'unbind-rebind-main/SKILL.md': strToU8('---\nname: unbind-rebind\ndescription: B新说明\n---\n# B新说明文档\n'),
      'unbind-rebind-main/scripts/run.py': strToU8('print("FRESH_SCRIPT_FROM_B")\n'),
    }))

    const prevFetch = globalThis.fetch
    try {
      globalThis.fetch = async (url, init) => {
        const u = String(url)
        if (u.startsWith(endpoint)) return prevFetch(url, init)
        if (u.includes('chain-repo-a.git/info/refs')) {
          return new Response('001e# service=git-upload-pack\n000000411111111aaaaaaa2222222bbbbbbb333333344444 HEAD\0symref=HEAD:refs/heads/main\n003f1111111aaaaaaa2222222bbbbbbb333333344444 refs/heads/main\n0000', { status: 200 })
        }
        if (u.includes('codeload.github.com/demo-org/chain-repo-a/zip/main')) {
          return new Response(zipA, { status: 200 })
        }
        if (u.includes('chain-repo-b.git/info/refs')) {
          return new Response('001e# service=git-upload-pack\n000000419999999ccccccc8888888ddddddd777777766666 HEAD\0symref=HEAD:refs/heads/main\n003f9999999ccccccc8888888ddddddd777777766666 refs/heads/main\n0000', { status: 200 })
        }
        if (u.includes('codeload.github.com/demo-org/chain-repo-b/zip/main')) {
          return new Response(zipB, { status: 200 })
        }
        return new Response('Offline', { status: 503 })
      }

      // 1) 先同步仓库 A
      const createdA = await saveSkill({
        name: '解绑再绑测试技能',
        githubUrl: 'https://github.com/demo-org/chain-repo-a',
        syncGithub: true,
      }, actor)
      const skillId = createdA.saved.id
      assert.match(createdA.saved.skillMarkdown, /A旧说明文档/)
      await assert.doesNotReject(() => stat(join(dir, 'skill-packages', `${skillId}.zip`)))

      // 2) 清空地址解绑保存
      const cleared = await saveSkill({
        id: skillId,
        name: '解绑再绑测试技能',
        clearGithub: true,
      }, actor)
      assert.equal(cleared.saved.githubUrl, '')

      // 3) 只填写新仓库 B 地址保存（不传 packageToken，不传 syncGithub）
      const boundB = await saveSkill({
        id: skillId,
        name: '解绑再绑测试技能',
        githubUrl: 'https://github.com/demo-org/chain-repo-b',
      }, actor)
      assert.equal(boundB.saved.githubUrl, 'https://github.com/demo-org/chain-repo-b')
      assert.equal(boundB.saved.contentHash, '', '新绑仓库且未拉包时不得沿用旧 A 的 contentHash')
      assert.equal(boundB.saved.skillMarkdown, '', '新绑仓库且未拉包时不得保留旧 A 的 SKILL.md 说明')
      assert.deepEqual(boundB.saved.files, [], '新绑仓库且未拉包时不得保留旧 A 的文件清单')
      await assert.rejects(() => stat(join(dir, 'skill-packages', `${skillId}.zip`)), { code: 'ENOENT' }, '磁盘上旧 A 的压缩包必须已被删除')

      // 4) 下载安装包：必须按需从新仓库 B 拉取最新包，绝不复用旧 A 的脚本或说明
      const dlRes = await prevFetch(`${endpoint}?skillDownload=${encodeURIComponent(skillId)}`, {
        headers: { cookie },
      })
      assert.equal(dlRes.status, 200)
      const dlBytes = new Uint8Array(await dlRes.arrayBuffer())
      const dlEntries = unzipSync(dlBytes)
      const slugPrefix = `${boundB.saved.slug}/`
      assert.match(strFromU8(dlEntries[`${slugPrefix}SKILL.md`]), /B新说明文档/)
      assert.match(strFromU8(dlEntries[`${slugPrefix}scripts/run.py`]), /FRESH_SCRIPT_FROM_B/)
      assert.doesNotMatch(strFromU8(dlEntries[`${slugPrefix}scripts/run.py`]), /OLD_SCRIPT_FROM_A/)
      assert.ok(dlRes.headers.get('x-skill-version'), '下载响应头应携带新拉取仓库 B 的真实版本哈希')
    } finally {
      globalThis.fetch = prevFetch
    }
  })
})
