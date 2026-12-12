import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  adaptHorizontalCovers, cleanupExpiredCoverHistory, finalizeCover,
  generateCover, listCoverHistory, normalizeDocKey, sendCoverFace, sendCoverImage,
} from './cover.mjs'
import { cloud, fail, readJson, storagePrefix, writeJson } from './storage.mjs'
import {
  acceptLocalVideo, beginVideo, cleanupExpiredReviewVideos, commitVideo, deleteVideo,
  prepareLocalPlayback, readComments, sendVideo, syncVideoCompletion, updateComments,
} from './review.mjs'
import { updateReview } from './review-workflow.mjs'
import { deliverReviewEvents } from './feishu-review.mjs'
import { assistProjectStep, generateVideoPackaging, readProjectDocument } from './content-sources.mjs'
import { findStudioProject, saveStudioCover, saveStudioStep, studioSources } from './studio.mjs'
import { categories, projectStates, stageStates, kinds, release, halfNumber } from './src/model.js'
import { linkedStepKey } from './src/studio-model.js'
import { addTopic, addTopicComment, enrichTopic, readTopics, setTopicDeleted, toggleTopicFavorite, updateTopic } from './topics.mjs'
import { proxyTopicMedia, sendTopicThumb } from './topic-parser.mjs'
import { currentAccount, signInAccount, signOutAccount } from './accounts.mjs'
import { readActivity, recordActivity, visitTarget } from './activity.mjs'
import {
  addAttendance, addExpense, deleteAttendance, deleteExpense,
  readTeamOps, sendOpsFile, updateAttendanceStatus, updateExpenseStatus,
} from './team-ops.mjs'
import {
  acceptSkillPackage, deleteSkill, readSkills, saveSkill, sendSkillPackage,
} from './skills.mjs'
import {
  chatWithAgent, clearAgentRuns, deleteAgentConfig, executeWorkbenchTool,
  getAgentState, recordLocalAgentRun, resolveScopedToken, saveAgentConfig, setDefaultAgent,
  testAgentConnection, workbenchToolSpecs,
} from './agents.mjs'

const root = fileURLToPath(new URL('.', import.meta.url))
let writes = Promise.resolve()

const blobPath = storagePrefix + 'workbench.json'
const emptyData = () => ({ revision: 0, members: [], projects: [], stages: [] })
const loadData = (forWrite = false) => readJson(blobPath,emptyData,forWrite)
const persist = (data, etag) => writeJson(blobPath,data,etag)

function equal(value, expected) {
  if (typeof value !== 'string' || typeof expected !== 'string' || !expected) return false
  const left = Buffer.from(value)
  const right = Buffer.from(expected)
  return left.length === right.length && timingSafeEqual(left, right)
}

async function bodyJson(request, maximum = 65536) {
  if (!request.headers['content-type']?.startsWith('application/json')) fail('请求格式无效', 415)
  if (Number(request.headers['content-length']) > maximum) fail('内容太长', 413)
  try {
    if (request.body !== undefined) {
      return typeof request.body === 'string' ? JSON.parse(request.body) : request.body
    }
    const chunks = []
    let bytes = 0
    for await (const chunk of request) {
      bytes += chunk.length
      if (bytes > maximum) fail('内容太长', 413)
      chunks.push(chunk)
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch (error) {
    if (error.status) throw error
    fail('请求格式无效')
  }
}

function string(value, limit = 200) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : ''
}

function validDate(value) {
  if (!value) return ''
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) fail('请输入有效日期')
  const parsed = new Date(value + 'T00:00:00Z')
  if (!Number.isFinite(+parsed) || parsed.toISOString().slice(0, 10) !== value) fail('请输入有效日期')
  return value
}

function checkedLink(value) {
  const link = string(value, 3000)
  if (!link) return ''
  try { if (['https:', 'http:'].includes(new URL(link).protocol)) return link } catch {}
  return fail('请填写以 https:// 或 http:// 开头的链接')
}

function checkedPeriod(value, fallback) {
  if (value && value !== 'am' && value !== 'pm') fail('请选择上午或下午')
  return value || fallback
}

function dateFields(input) {
  const start = validDate(input.start)
  const end = validDate(input.end)
  const startPeriod = checkedPeriod(input.startPeriod, 'am')
  const endPeriod = checkedPeriod(input.endPeriod, 'pm')
  if (start && end && halfNumber(start,startPeriod) > halfNumber(end,endPeriod)) fail('结束时间应在开始时间之后')
  return { start, end, startPeriod, endPeriod }
}

function ownerId(data, value) {
  if (value && !data.members.some(member => member.id === value)) fail('请从团队成员中选择负责人')
  return value || ''
}

function normalizeProject(input, data) {
  const name = string(input.name)
  if (!name) fail('请填写项目名称')
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(input.month)) fail('请选择归属月份')
  if (!categories.includes(input.category) || !projectStates.includes(input.status)) fail('请选择类型和排期状态')
  if (!Array.isArray(input.platforms)) fail('请选择分发平台')
  return {
    name, month: input.month, category: input.category, status: input.status,
    ownerId: ownerId(data, input.ownerId), ...dateFields(input),
    platforms: [...new Set(input.platforms.map(platform => string(platform, 45)).filter(Boolean))],
    link: checkedLink(input.link), note: string(input.note, 6000),
  }
}

function changeData(data, { action, id, input, revision }) {
  if (revision !== data.revision) fail('数据已更新，已刷新，请确认后再保存', 409)
  if (action === 'workflow.step') {
    saveStudioStep(data, findStudioProject(data, id), input, checkedLink)
  } else if (action === 'workflow.cover') {
    saveStudioCover(findStudioProject(data, id), input)
  } else if (action === 'project.save') {
    const project = normalizeProject(input, data)
    const existing = data.projects.find(record => record.id === id)
    if (id && !existing) fail('项目已找不到', 404)
    if (existing) Object.assign(existing, project)
    else {
      const projectId = randomUUID()
      data.projects.push({ id: projectId, ...project })
      data.stages.push(...kinds.map(kind => ({
        id: randomUUID(), projectId, kind, name: kind, status: '未开始',
        start: '', end: '', ownerId: '', link: '', reviewUrl: '',
      })))
    }
  } else if (action === 'stage.save') {
    const existing = data.stages.find(record => record.id === id)
    if (id && !existing) fail('阶段已找不到', 404)
    const projectId = existing?.projectId || input.projectId
    const project = data.projects.find(record => record.id === projectId)
    if (!project) fail('请先选择一个项目')
    const kind = existing?.kind === release ? release : string(input.kind, 45)
    if (existing?.videos?.length && kind !== existing.kind) fail('已有审片视频的节点不能更换类型')
    const name = string(input.name || kind)
    if (!kind || !name || !stageStates.includes(input.status)) fail('请填写阶段名称和状态')
    const dates = dateFields(input)
    if (kind === release && data.stages.some(stage => stage.projectId === projectId && stage.kind === release && stage.id !== id)) fail('此项目已有发布节点')
    if (kind === release) {
      const end = dates.end || dates.start
      const endPeriod = dates.end ? dates.endPeriod : dates.startPeriod
      if (project.start && end && halfNumber(project.start,project.startPeriod || 'am') > halfNumber(end,endPeriod)) fail('发布时间应在项目开始时间之后')
      project.end = end || ''
      project.endPeriod = endPeriod
      dates.start = ''
      dates.end = ''
    }
    const managed = project.workflow?.steps?.[linkedStepKey(kind)]
    const statusManaged = managed || existing?.videos?.some(video => video.review)
    const stage = { projectId, kind, name, ...dates, status: statusManaged && existing ? existing.status : input.status,
      ownerId: ownerId(data, input.ownerId), link: checkedLink(input.link), reviewUrl: checkedLink(input.reviewUrl) }
    if (managed) managed.ownerId = stage.ownerId
    if (existing) Object.assign(existing, stage)
    else data.stages.push({ id: randomUUID(), ...stage })
  } else fail('找不到该操作', 404)
  data.revision++
  return data
}

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  response.end(JSON.stringify(value))
}

export async function api(request, response) {
  try {
    const url = new URL(request.url,'http://localhost')
    if (request.method === 'GET' && url.pathname === '/api/app-release') {
      return json(response, 200, {
        version: process.env.WORKBENCH_APP_VERSION?.trim() || '0.3.0',
        downloadUrl: process.env.WORKBENCH_APP_DOWNLOAD_URL?.trim() || '',
        notes: process.env.WORKBENCH_APP_NOTES?.trim() || '优化审片、选题与封面生成体验',
      })
    }
    if (url.pathname !== '/api/workbench') return json(response, 404, { error: '找不到该地址' })
    const query = url.searchParams
    if (['POST', 'PUT'].includes(request.method) && request.headers.origin && new URL(request.headers.origin).host !== request.headers.host) fail('请求来源无效', 403)
    let actor
    let activityAction = ''
    let activityTarget = ''
    async function success(value, status = 200) {
      await recordActivity(actor, activityAction, activityTarget)
      return json(response, status, value)
    }
    if (request.method === 'GET' || (request.method === 'HEAD' && (query.has('media') || query.has('topicMedia') || query.has('topicThumb') || query.has('coverImage') || query.has('coverFace') || query.has('opsFile') || query.has('skillDownload')))) {
      if (query.has('account')) return json(response, 200, { user: await currentAccount(request, false) })
      if (query.has('agent_tools')) {
        const scoped = resolveScopedToken(request)
        if (!scoped) await currentAccount(request)
        return json(response, 200, { tools: workbenchToolSpecs })
      }
      actor = await currentAccount(request)
      if (query.has('agents')) return json(response, 200, await getAgentState(actor))
      if (query.has('activity')) return json(response, 200, await readActivity(query, actor))
      if (query.has('skills')) return json(response, 200, await readSkills())
      if (query.has('skillDownload')) return await sendSkillPackage(response, query.get('skillDownload'), request.method)
      if (query.has('ops')) return json(response, 200, await readTeamOps())
      if (query.has('opsFile')) return await sendOpsFile(response, query.get('opsFile'), request.method)
      if (query.has('topics')) return json(response, 200, await readTopics())
      if (query.has('topicMedia')) {
        const topics = await readTopics()
        const item = topics.items.find(row => row.id === query.get('id'))
        if (!item?.videoUrl) fail('该视频暂未获取到直链，请刷新后重试', 404)
        return await proxyTopicMedia(item.videoUrl, request, response)
      }
      if (query.has('topicThumb')) {
        const topics = await readTopics()
        const item = topics.items.find(row => row.id === query.get('id'))
        if (!item) fail('找不到这条选题', 404)
        return await sendTopicThumb(item, response)
      }
      if (query.has('coverHistory')) {
        const docKey = query.get('docKey') || normalizeDocKey(query.get('docUrl') || '', query.get('projectId') || '')
        return json(response, 200, { docKey, items: await listCoverHistory(docKey) })
      }
      if (query.has('coverFace')) return await sendCoverFace(response, request.method)
      if (query.has('coverImage')) return await sendCoverImage(response,query.get('coverImage'),request.method)
      if (query.has('analytics')) {
        const { data: snapshot } = await readJson(storagePrefix + 'analytics-snapshot.json', () => null)
        return json(response,200,snapshot)
      }
      const { data } = await loadData()
      if (query.has('media')) return await sendVideo(data,request,response,query)
      if (query.has('comments')) return json(response,200,await readComments(data,query.get('stage'),query.get('video')))
      return json(response, 200, { ...data, currentAccount: actor })
    }
    if (request.method === 'PUT' && query.has('skillPackage')) {
      actor = await currentAccount(request)
      activityAction = 'skills.package'
      activityTarget = query.get('name') || ''
      return await success(await acceptSkillPackage(request, query.get('name') || ''), 201)
    }
    if (!cloud && request.method === 'PUT' && query.has('upload')) {
      actor = await currentAccount(request)
      activityAction = 'video.upload'
      const { data } = await loadData()
      const stage = data.stages.find(item => item.id === query.get('stage'))
      activityTarget = [data.projects.find(item => item.id === stage?.projectId)?.name, stage?.kind].filter(Boolean).join(' / ')
      await acceptLocalVideo(data,request,query)
      return await success({ ok:true }, 201)
    }
    if (request.method !== 'POST') return json(response, 405, { error: '请求方式不支持' })
    if (query.has('cover')) {
      actor = await currentAccount(request)
      activityAction = 'cover.generate'
      return await success(await generateCover(await bodyJson(request,3*1024*1024), actor.id, actor))
    }
    if (query.has('opsExpense')) {
      actor = await currentAccount(request)
      activityAction = 'ops.expense.add'
      return await success(await addExpense(await bodyJson(request, 15 * 1024 * 1024), actor))
    }
    const body = await bodyJson(request, 256 * 1024)
    if (cloud && body?.action === 'workspace.initialize') {
      if (!equal(request.headers['x-workbench-import-key'],process.env.WORKBENCH_IMPORT_KEY)) fail('导入凭据无效',401)
      if (!body.data || !Array.isArray(body.data.projects) || !Array.isArray(body.data.stages) || !Array.isArray(body.data.members)) fail('导入数据格式无效')
      if ((await loadData()).exists) fail('工作台已有数据',409)
      await persist({ revision: 0, projects: body.data.projects, stages: body.data.stages, members: body.data.members })
      return json(response, 201, { projects:body.data.projects.length, stages:body.data.stages.length, members:body.data.members.length })
    }
    if (!body || typeof body.input !== 'object' || !body.input) fail('缺少需保存的数据')
    if (body.action === 'account.register' || body.action === 'account.signIn') {
      actor = await signInAccount(body.input, response, body.action === 'account.register')
      const registration = writes.then(async () => {
        const { data, etag } = await loadData(true)
        if (!data.members.some(member => member.id === actor.id)) {
          data.members.push({ ...actor, accountId: actor.id })
          data.revision++
          await persist(data, etag)
        }
      })
      writes = registration.catch(() => {})
      await registration
      activityAction = body.action
      return await success({ user: actor })
    }
    const mutateData = async change => {
      const op = writes.then(async () => {
        const { data, etag } = await loadData(true)
        const updated = changeData(data, { ...change, revision: data.revision })
        await persist(updated, etag)
        return updated
      })
      writes = op.catch(() => {})
      return op
    }
    if (body.action === 'agent.tool') {
      const scoped = resolveScopedToken(request)
      actor = scoped?.actor || await currentAccount(request)
      activityAction = 'agent.tool'
      activityTarget = typeof body.input.name === 'string' ? body.input.name : ''
      return await success(await executeWorkbenchTool(body.input.name, body.input.args || {}, { actor, loadData, mutateData }))
    }
    actor = await currentAccount(request)
    activityAction = body.action
    activityTarget = [body.input.name, body.input.projectId, body.input.stageId, body.id, body.input.url, body.input.key].find(value => typeof value === 'string') || ''
    if (body.action === 'agent.save') return await success(await saveAgentConfig(actor, body.input))
    if (body.action === 'agent.delete') return await success(await deleteAgentConfig(actor, body.input.id))
    if (body.action === 'agent.setDefault') return await success(await setDefaultAgent(actor, body.input.id))
    if (body.action === 'agent.clear') return await success(await clearAgentRuns(actor))
    if (body.action === 'agent.test') return await success(await testAgentConnection(actor, body.input.id))
    if (body.action === 'agent.chat') {
      const origin = process.env.WORKBENCH_ORIGIN?.trim() || `${request.headers['x-forwarded-proto'] || 'http'}://${request.headers.host || '127.0.0.1:4173'}`
      return await success(await chatWithAgent({ actor, input: body.input, origin, loadData, mutateData }))
    }
    if (body.action === 'agent.recordRun') return await success(await recordLocalAgentRun(actor, body.input))
    if (body.action === 'account.signOut') {
      await signOutAccount(request, response)
      return await success({ ok: true })
    }
    if (body.action === 'activity.visit') {
      activityTarget = visitTarget(body.input.route)
      return await success({ ok: true })
    }
    if (body.action === 'ops.expense.status') return await success(await updateExpenseStatus(body.input, actor))
    if (body.action === 'ops.expense.delete') return await success(await deleteExpense(body.input))
    if (body.action === 'ops.attendance.add') return await success(await addAttendance(body.input, actor))
    if (body.action === 'ops.attendance.status') return await success(await updateAttendanceStatus(body.input, actor))
    if (body.action === 'ops.attendance.delete') return await success(await deleteAttendance(body.input))
    if (body.action === 'skills.save') {
      activityAction = body.input.id ? 'skills.update' : 'skills.save'
      activityTarget = body.input.name || body.input.githubUrl || body.input.id || ''
      return await success(await saveSkill(body.input, actor))
    }
    if (body.action === 'skills.delete') {
      activityAction = 'skills.delete'
      activityTarget = body.input.name || body.input.id || ''
      return await success(await deleteSkill(body.input))
    }
    if (body.action === 'topics.add') return await success(await addTopic(body.input, actor))
    if (body.action === 'topics.enrich') return await success(await enrichTopic(body.input))
    if (body.action === 'topics.update') return await success(await updateTopic(body.input, actor))
    if (body.action === 'topics.favorite') return await success(await toggleTopicFavorite(body.input, actor))
    if (body.action === 'topics.comment') return await success(await addTopicComment(body.input, actor))
    if (body.action === 'topics.delete') return await success(await setTopicDeleted(body.input, actor))
    if (body.action === 'content.read' || body.action === 'content.assist' || body.action === 'content.package') {
      const { input } = body
      if (body.action === 'content.package') {
        return await success(await generateVideoPackaging({ script: input.script, actorId: actor.id }))
      }
      const project = input.projectId || body.action === 'content.assist' ? findStudioProject((await loadData()).data, input.projectId) : null
      if (body.action === 'content.read') return await success(await readProjectDocument(input.url || project?.link))
      return await success(await assistProjectStep({ key: input.key, projectName: project.name,
        sources: studioSources(project, input.key, input.text), instruction: input.instruction }))
    }
    if (body.action === 'cover.finalize') {
      const items = await finalizeCover(body.input)
      return await success({ items })
    }
    if (body.action === 'cover.adaptHorizontal') {
      const adapted = await adaptHorizontalCovers(body.input, actor.id)
      return await success(adapted)
    }
    if (body.action === 'video.begin') {
      const result = await beginVideo((await loadData()).data, body.input)
      activityTarget = body.input.name
      return await success(result)
    }
    if (body.action === 'comments.update') {
      activityAction = body.input.operation === 'status' ? (body.input.resolved ? 'comments.resolved' : 'comments.open') : 'comments.' + body.input.operation
      const { data } = await loadData()
      const stage = data.stages.find(item => item.id === body.input.stageId)
      activityTarget = [data.projects.find(item => item.id === stage?.projectId)?.name, stage?.kind].filter(Boolean).join(' / ')
      const comments = await updateComments(data, body.input, actor)
      const allResolved = comments.items.length > 0 && comments.items.every(item => item.resolved)
      const syncOp = writes.then(async () => {
        const latest = await loadData(true)
        const latestStage = latest.data.stages.find(item => item.id === body.input.stageId)
        if (syncVideoCompletion(latestStage, body.input.videoId, allResolved)) {
          latest.data.revision++
          await persist(latest.data, latest.etag)
        }
      })
      writes = syncOp.catch(() => {})
      await syncOp
      return await success(comments)
    }
    const operation = writes.then(async () => {
      const { data, etag } = await loadData(true)
      const stage = data.stages.find(item => item.id === (body.input.stageId || body.id))
      const project = data.projects.find(item => item.id === (body.input.projectId || stage?.projectId || body.id))
      activityTarget = [project?.name, stage?.kind].filter(Boolean).join(' / ') || activityTarget
      if (['review.submit', 'review.decide', 'review.sync', 'review.withdraw'].includes(body.action)) {
        const { input, action } = body
        input.submitter = actor.name
        const review = updateReview(data, action, input, validDate)
        if (review.changed) {
          const video = stage.videos.find(item => item.id === input.videoId)
          if (video.review) {
            video.review.updatedBy = actor
            if (action === 'review.submit') video.review.submittedBy = actor
            if (action === 'review.decide') {
              video.review.decidedBy = actor
              if (input.decision === 'approved') syncVideoCompletion(stage, input.videoId, true)
            }
          }
          data.revision++
          await persist(data, etag)
        }
        return data
      }
      if (body.action === 'video.commit') {
        if (await commitVideo(data,body.input)) {
          const committed = stage.videos.find(item => item.id === body.input.videoId)
          committed.uploadedBy = actor
          data.revision++
          await persist(data,etag)
          if (!cloud) {
            const targetStageId = stage.id
            const targetVideo = { ...committed }
            void prepareLocalPlayback(targetStageId, targetVideo).then(result => {
              const mark = writes.then(async () => {
                const loaded = await loadData(true)
                const st = loaded.data.stages.find(s => s.id === targetStageId)
                const vid = st?.videos?.find(v => v.id === targetVideo.id)
                if (!vid) return
                vid.playbackState = result.playbackState
                if (result.codec) vid.codec = result.codec
                loaded.data.revision++
                await persist(loaded.data, loaded.etag)
              })
              writes = mark.catch(() => {})
              return mark
            }).catch(() => {})
          }
        }
        return data
      }
      if (body.action === 'video.delete') {
        const removed = await deleteVideo(data, body.input, actor)
        activityTarget = [project?.name, stage?.kind, removed.name].filter(Boolean).join(' / ')
        data.revision++
        await persist(data, etag)
        return data
      }
      const updated = changeData(data, body)
      await persist(updated,etag)
      return updated
    })
    writes = operation.catch(() => {})
    const updated = await operation
    if (['review.submit', 'review.decide', 'review.sync'].includes(body.action)) {
      const delivery = writes.then(() => deliverReviewEvents({ loadData, persist, input: body.input }))
      writes = delivery.catch(() => {})
      let result
      try {
        result = await delivery
      } catch (error) {
        console.error('飞书同步结果待确认', error.status || error.name)
        result = (await loadData()).data
      }
      return await success(result)
    }
    return await success(updated)
  } catch (error) {
    if (!error.status) console.error(error.name, error.message)
    if (response.headersSent) { response.destroy(); return }
    return json(response, error.status || 500, { error: error.status ? error.message : '暂时无法保存，请稍后重试', ...(error.code && { code: error.code }) })
  }
}

const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.dmg': 'application/x-apple-diskimage',
  '.apk': 'application/vnd.android.package-archive',
  '.mobileconfig': 'application/x-apple-aspen-config',
}

export async function runMediaCleanup(now = Date.now()) {
  const reviewOp = writes.then(async () => {
    const { data, etag } = await loadData(true)
    const { cleanedCount } = await cleanupExpiredReviewVideos(data, now)
    if (cleanedCount > 0) {
      data.revision++
      await persist(data, etag)
    }
    return cleanedCount
  })
  writes = reviewOp.catch(() => {})
  const [reviewCleaned, coverRes] = await Promise.all([
    reviewOp.catch(() => 0),
    cleanupExpiredCoverHistory(now).catch(() => ({ cleanedCount: 0 })),
  ])
  return { reviewCleaned, coverCleaned: coverRes.cleanedCount || 0 }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const dist = join(root, 'dist')
  createServer(async (request, response) => {
    if (request.url?.startsWith('/api/')) return api(request, response)
    try {
      const path = decodeURIComponent(new URL(request.url, 'http://localhost').pathname)
      const file = resolve(dist, '.' + (path === '/' ? '/index.html' : path))
      if (!file.startsWith(dist + sep)) fail('找不到该地址', 404)
      let body
      let target = file
      try {
        body = await readFile(file)
      } catch {
        if (!extname(path)) {
          target = join(dist, 'index.html')
          body = await readFile(target)
        } else {
          throw new Error('ENOENT')
        }
      }
      const ext = extname(target)
      const headers = {
        'Content-Type': mime[ext] || 'application/octet-stream',
        'Content-Length': body.length,
        'X-Content-Type-Options': 'nosniff',
      }
      if (ext === '.apk') headers['Content-Disposition'] = 'attachment; filename="vector-forest-workbench.apk"'
      if (ext === '.dmg') headers['Content-Disposition'] = 'attachment; filename="vector-forest-workbench.dmg"'
      response.writeHead(200, headers)
      response.end(request.method === 'HEAD' ? undefined : body)
    } catch {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      response.end('页面未找到')
    }
  }).listen(Number(process.env.PORT || 4173), process.env.HOST || '127.0.0.1', () => {
    console.log('项目工作台已启动')
    void runMediaCleanup()
    setInterval(() => void runMediaCleanup(), 30 * 60 * 1000).unref()
  })
}
