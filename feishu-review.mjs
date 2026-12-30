import { createHash } from 'node:crypto'
import { lookupVideo, videoVersion } from './review.mjs'
import { reviewDueTimestamp } from './review-workflow.mjs'
import { projectOwnerIds, videoReviewLink, periodName } from './src/model.js'

const feishu = 'https://open.feishu.cn/open-apis'
const deliveryQueues = new Map()

function serializeDelivery(videoId, task) {
  const prev = deliveryQueues.get(videoId) || Promise.resolve()
  const next = prev.then(task)
  const settled = next.catch(() => {}).finally(() => {
    if (deliveryQueues.get(videoId) === settled) deliveryQueues.delete(videoId)
  })
  deliveryQueues.set(videoId, settled)
  return next
}
const openId = value => typeof value === 'string' && /^ou_[A-Za-z0-9]+$/.test(value)
const plain = content => ({ tag: 'plain_text', content })
const mention = id => `<at id="${id}"></at>`
const safeText = value => String(value || '').replace(/[<>&]/g, character => ({ '<': '＜', '>': '＞', '&': '＆' })[character])
  .replace(/[\\`*_~\[\]()]/g, '\\$&')

function memberMap() {
  try { return JSON.parse(process.env.FEISHU_MEMBER_MAP || '{}') || {} } catch { return {} }
}

async function feishuRequest(path, body, token, method = 'POST') {
  const response = await fetch(feishu + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5500),
  })
  const result = await response.json().catch(() => ({}))
  if (!response.ok || result.code !== 0) {
    throw Object.assign(new Error('飞书接口返回失败'), { remoteCode: Number(result.code) || response.status })
  }
  return result
}

function card(title, color, body, link, id) {
  const content = (id ? mention(id) + '\n' : '') + body
  const elements = [{ tag: 'markdown', content }]
  if (link) {
    elements.push({ tag: 'action', actions: [{ tag: 'button', text: plain('打开审片'), type: 'primary', url: link }] })
  }
  return {
    header: { template: color, title: plain(title) },
    elements,
  }
}

function resolveReviewerOpenId(stage, project, map, fallbackReviewer) {
  const candidates = [
    stage?.reviewerId,
    project?.reviewerId,
    ...projectOwnerIds(project),
  ].filter(Boolean)
  for (const memberId of candidates) {
    if (openId(map[memberId])) return map[memberId]
  }
  return openId(fallbackReviewer) ? fallbackReviewer : ''
}

function resolveReviewLink(stageId, videoId, fallbackOrigin = '') {
  const rawOrigin = (process.env.WORKBENCH_ORIGIN || fallbackOrigin || '').trim()
  if (!rawOrigin) return ''
  try {
    const parsed = new URL(rawOrigin)
    if (!['https:', 'http:'].includes(parsed.protocol)) return ''
    return new URL('/' + videoReviewLink(stageId, videoId), parsed.origin).href
  } catch {
    return ''
  }
}

function eventTime(event, review) {
  if (event === 'submitted') return review.submittedAt
  if (event === 'final') return review.finalSubmittedAt
  return review.decidedAt
}

function eventRequest(event, context) {
  const { review, project, stage, video, assignee, link, chat, reviewer, finalReviewer } = context
  const roundSalt = eventTime(event, review) || ''
  const key = createHash('sha256').update([stage.id, video.id, event, roundSalt].join(':')).digest('hex').slice(0, 32)
  const version = videoVersion(stage, video)
  const projectLabel = safeText(project?.name || '审片项目') + ' · ' + safeText(stage.name || stage.kind)
  if (event === 'task') {
    if (review.rework?.state !== 'open') return { state: 'skipped' }
    if (!openId(assignee)) return { state: 'unconfigured' }
    const timestamp = reviewDueTimestamp(review.rework)
    return {
      path: '/task/v2/tasks?user_id_type=open_id',
      body: {
        summary: (`改稿 · ${project?.name || '审片'} · ${stage.name || stage.kind} V${version}`).slice(0, 100),
        description: `视频版本：第 ${version} 版 · ${video.name}\n退回原因：${review.reason}${link ? `\n审片链接：${link}` : ''}`,
        members: [{ id: assignee, type: 'user', role: 'assignee' }],
        ...(timestamp ? { due: { timestamp, is_all_day: false } } : {}),
        client_token: key,
      },
    }
  }
  // 同步重试时只发送当前阶段的提醒。终审只认服务端指定的收件人，不回退到审片群。
  if (event === 'final') {
    if (review.status !== 'submitted' || review.phase !== 'final') return { state: 'skipped' }
    if (!openId(finalReviewer)) return { state: 'unconfigured' }
  } else if (event === 'submitted') {
    if (review.status !== 'submitted' || review.phase === 'final') return { state: 'skipped' }
  } else if (event !== 'decision' || !['approved', 'changes_requested'].includes(review.status)) {
    return { state: 'skipped' }
  }
  if (event !== 'final' && !/^oc_[A-Za-z0-9]+$/.test(chat || '')) {
    return { state: 'unconfigured' }
  }
  const base = `${projectLabel}\n版本：第 ${version} 版 · ${safeText(video.name)}`
  let content
  if (event === 'final') {
    const author = review.finalSubmittedBy?.name || review.submitter
    content = card('视频待终审', 'blue', base + (author ? `\n提审人：${safeText(author)}` : ''), link)
  } else if (event === 'submitted') {
    content = card('邀请全员审片', 'blue', base + (review.submitter ? `\n提审人：${safeText(review.submitter)}` : ''), link, reviewer)
  } else if (review.status === 'approved') {
    content = card('视频审核通过', 'green', base + (review.reason ? `\n审核备注：${safeText(review.reason)}` : ''), link)
  } else {
    const { dueDate, duePeriod } = review.rework || {}
    const due = dueDate ? `\n改稿截止：${dueDate} ${periodName(duePeriod)}` : ''
    content = card('视频退回修改', 'orange', base + `\n退回原因：${safeText(review.reason)}` + due, link, openId(assignee) ? assignee : '')
  }
  return {
    path: '/im/v1/messages?receive_id_type=' + (event === 'final' ? 'open_id' : 'chat_id'),
    body: {
      receive_id: event === 'final' ? finalReviewer : chat,
      msg_type: 'interactive',
      uuid: key,
      content: JSON.stringify(content),
    },
  }
}

async function completeLinkedFeishuTasks({ data, project, stage, approvedVideo, getToken }) {
  if (!project) return []
  const relatedStages = (data.stages || []).filter(s =>
    s.projectId === project.id &&
    (s.id === stage.id || (stage.kind === '视频修改' && s.kind === '视频初稿'))
  )
  const completedIds = []
  for (const st of relatedStages) {
    for (const vid of st.videos || []) {
      if (vid.id === approvedVideo.id) continue
      const taskNote = vid.review?.notifications?.task
      if (taskNote?.state === 'sent' && taskNote.remoteId && !taskNote.completedAt) {
        try {
          const token = await getToken()
          await feishuRequest(
            `/task/v2/tasks/${encodeURIComponent(taskNote.remoteId)}`,
            { task: { completed_at: String(Date.now()) }, update_fields: ['completed_at'] },
            token,
            'PATCH'
          )
          completedIds.push([st.id, vid.id, new Date().toISOString()])
        } catch {
          // 未开通任务修改权限或任务已在飞书侧关闭时静默降级，不阻塞审核主流程
        }
      }
    }
  }
  return completedIds
}

// C5：网络请求在全局写入锁外执行，避免飞书抖动阻塞工作台保存队列；同一视频串行投递防重复发送，仅结果落盘时通过 persistWrite 原子写回。
export function deliverReviewEvents(options) {
  const key = `${options?.input?.stageId || ''}:${options?.input?.videoId || ''}`
  return serializeDelivery(key, () => runDeliverReviewEvents(options))
}

async function runDeliverReviewEvents({ loadData, persist, persistWrite, input, fallbackOrigin = '' }) {
  const { data } = await loadData()
  let stage, video
  try {
    ({ stage, video } = lookupVideo(data, input.stageId, input.videoId))
  } catch {
    return data
  }
  const review = video.review
  if (!review?.notifications) return data

  const project = data.projects.find(item => item.id === stage.projectId)
  const {
    FEISHU_APP_ID: app_id,
    FEISHU_APP_SECRET: app_secret,
    FEISHU_REVIEW_CHAT_ID: chat,
    FEISHU_REVIEWER_OPEN_ID: envReviewer,
  } = process.env
  const map = memberMap()
  const reviewer = resolveReviewerOpenId(stage, project, map, envReviewer)
  const finalReviewer = review.finalReviewerId && map[review.finalReviewerId]
  const link = resolveReviewLink(stage.id, video.id, fallbackOrigin)
  const assignee = map[review.rework?.ownerId]
  const context = { stage, review, project, video, chat, reviewer, finalReviewer, assignee, link }

  let tokenPromise
  const getToken = async () => {
    tokenPromise ??= feishuRequest('/auth/v3/tenant_access_token/internal', { app_id, app_secret })
    return (await tokenPromise).tenant_access_token
  }

  const results = await Promise.all(Object.entries(review.notifications).map(async ([event, previous]) => {
    if (['sent', 'skipped'].includes(previous?.state)) return [event, previous]
    const request = eventRequest(event, context)
    if (request.state) return [event, { state: request.state }]
    if (!app_id || !app_secret || !link) return [event, { state: 'unconfigured' }]
    try {
      const token = await getToken()
      const result = await feishuRequest(request.path, request.body, token)
      return [event, {
        state: 'sent',
        sentAt: new Date().toISOString(),
        remoteId: result.data?.message_id || result.data?.task?.guid || '',
      }]
    } catch (error) {
      return [event, { state: 'failed', code: error.remoteCode || 'connection' }]
    }
  }))

  // 新版审核通过后，异步尝试把关联的飞书改稿待办标为完成
  const completedTasks = (review.status === 'approved' && app_id && app_secret)
    ? await completeLinkedFeishuTasks({ data, project, stage, approvedVideo: video, getToken })
    : []

  const unchanged = results.every(([event, result]) => JSON.stringify(result) === JSON.stringify(review.notifications[event]))
    && completedTasks.length === 0
  if (unchanged) return data

  const applyChanges = async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const { data: latest, etag } = await loadData(true)
        let targetVideo
        try {
          targetVideo = lookupVideo(latest, stage.id, video.id).video
        } catch {
          return latest
        }
        if (!targetVideo.review?.notifications) return latest
        const current = targetVideo.review.notifications
        for (const [event, result] of results) {
          // 投递期间可能撤回并重提，不能把上一轮的回执记入新一轮。
          if (current[event] && current[event].state !== 'sent' &&
            eventTime(event, targetVideo.review) === eventTime(event, review)) current[event] = result
        }
        for (const [stId, vidId, completedAt] of completedTasks) {
          const st = latest.stages.find(s => s.id === stId)
          const v = st?.videos?.find(entry => entry.id === vidId)
          if (v?.review?.notifications?.task) {
            v.review.notifications.task.completedAt = completedAt
          }
        }
        latest.revision++
        await persist(latest, etag)
        return latest
      } catch (error) {
        if (error.status !== 409 || attempt === 2) throw error
      }
    }
  }

  return persistWrite ? persistWrite(applyChanges) : applyChanges()
}
