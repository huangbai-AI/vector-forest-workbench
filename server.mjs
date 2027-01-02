import { createServer } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib'
import {
  adaptHorizontalCovers, cleanupExpiredCoverHistory, finalizeCover, generateCover,
  getCoverCapabilities, listCoverHistory, normalizeDocKey, prepareCoverPrompt,
  saveCodexCover, saveLayoutCover, sendCoverFace, sendCoverImage,
  switchHorizontalVariant, verifyProjectCoverArtifact,
} from './cover.mjs'
import { cloud, fail, readJson, storagePrefix, writeJson } from './storage.mjs'
import { createDatabaseBackupSnapshot, getFastOpsStorageLedger, kvReadRevision, resolveDataDirectory } from './db.mjs'
import { tosStorageAdapter } from './volc-tos.mjs'
import {
  acceptLocalVideo, beginVideo, cleanupExpiredReviewVideos, commitVideo, deleteVideo,
  enqueueLocalPlayback, enqueueVideoTranscript, exportCommentsCsv, getReviewStorageStats,
  isVideoEligibleForApprovalCleanup, matchReviewUploadTarget, readComments, readVideoTranscript,
  recoverPendingPlaybacks, removeVideoFiles, saveVideoTranscript, sendCommentFile, sendVideo,
  stageLocalVideoFileForCommit, syncApprovedStageCleanups, syncVideoCompletion, updateComments, uploadCommentFiles,
} from './review.mjs'
import { parseCommentUpload } from './review-attachments.mjs'
import { updateReview } from './review-workflow.mjs'
import { deliverReviewEvents } from './feishu-review.mjs'
import {
  assistProjectStep, coverScriptLimit, generateCoverCreative, generateVideoPackaging,
  parseCoverCreativeReply, parseVideoPackagingReply, readProjectDocument,
} from './content-sources.mjs'
import { acknowledgeStudioUpstream, composeStudioAssistPrompt, findStudioProject, saveStudioCover, saveStudioStep, studioSources, toggleStudioStepSkip } from './studio.mjs'
import { appendProductionReturn } from './production-returns.mjs'
import { finishLocalPlan, planForChange, readPlans, runPlan } from './project-plans.mjs'
import { readSavedWechat, saveWechat, scanLocalWechat } from './wechat-business.mjs'
import { projectTitleIcon } from './studio-feishu-title.mjs'
import { applyCooperation, cooperationPreview, updateBoundTitle } from './studio-cooperation.mjs'
import { importWriting, syncWriting, writePrompt } from './studio-writing.mjs'
import { checkedFiles, cleanupExpiredStudioFiles, downloadStudioFile, markProjectFilesDetached, uploadStudioFile } from './studio-files.mjs'
import { linkWork, readSnapshot, saveSnapshot, studioProgress, studioMetrics, studioTopics } from './studio-progress.mjs'
import { parseAnalyticsBuffer } from './src/analytics-import.js'
import { collectCreatorAnalyticsViaEgoLite, resolveEgoBrowserBin } from './scripts/analytics-egolite-collector.mjs'
import { hotMonitor, startMonitor } from './hotboard-monitor.mjs'
import { channels as boardChannels } from './hotboard-channels.mjs'
import { hotBoard } from './hotboard.mjs'
import { listTrafficTags, trafficTags } from './traffic-tags.mjs'
import { topicSearch } from './studio-topics.mjs'
import { materialKind } from './src/project-material.js'
import { analyzeScheduleImpact, analyzeStageImpact, categories, defaultStageKinds, isProjectFinished, projectOwnerIds, projectStates, shiftClock, shiftStageSlots, stageStates, kinds, release, halfNumber, todayDate } from './src/model.js'
import { linkedStepKey, milestoneKinds, stageReviewLocks, workflowStageStatus } from './src/studio-model.js'
import {
  applyBatchTopicEnrichments, cleanupTopicMedia, healTopicCoversAndPreviews, importFavorites, importWeeklyHot, addTopic,
  addTopicComment, enrichTopic, findTopicById, getTopicMediaUrlPayload, getTopicsAgentIndex,
  listPendingTopicEnrichments, markTopicPromoted, readTopics, readTopicsRevision,
  readTopicsWithMeta, setTopicDeleted, toggleTopicFavorite, updateTopic, uploadTopicLocalVideo,
} from './topics.mjs'
import {
  acknowledgeOpsErrors, assertOpsControlAccess, assertOpsSystemAdminAccess, assertSingleOpsInstance, calibrateTosDatabaseBackups, clearQrSnapshot, enqueueWorkerTask, findOpsRunById, hasAutomationHeader,
  invalidateOpsInfraCache, manageWorkerQueue, notifyWorkerTogglesUpdated, pollWorkerCommands, readControlCommand, readOpsAlertSummary, readOpsMonitor,
  readQrSnapshot, readWeeklyHotConfig, releaseClaimedControlCommands, reportJobRun, reportWorkerCommand, saveWeeklyHotConfig,
  sendWorkerCommand, standbyWorkerHeartbeat, updateWorkerTask, verifyAutomationKey, workerHeartbeat,
} from './ops-monitor.mjs'
import {
  adoptWeeklySummaryProposal,
  dismissWeeklySummaryProposal,
  findWeeklySummaryByRunId,
  generateWeeklyTopicSummary,
  prepareWeeklySummaryContext,
  readWeeklyTopicSummaries,
  readWeeklyTopicSummariesRevision,
  saveWeeklyTopicSummary,
} from './topic-weekly-summary.mjs'
import {
  analyzeTopicMeeting,
  applyTopicMeetingDecisions,
  cancelTopicMeetingAnalysis,
  claimTopicMeetingPresenter,
  deleteTopicMeeting,
  discoverFeishuMeetingsForSession,
  endTopicMeeting,
  focusTopicInMeeting,
  pauseTopicInMeeting,
  readTopicMeetings,
  readTopicMeetingsRevision,
  refreshTopicMeetingMediaUrl,
  removeTopicMeetingSegment,
  startTopicMeeting,
  updateTopicMeetingReviewDraft,
} from './topic-meetings.mjs'
import {
  cancelOrRejectAgentDispatch, claimAgentDispatch, clientDeviceHeartbeat,
  createAgentDispatch, readProductionDispatches, reportAgentDispatchResult, updateDeviceConfig,
} from './device-nodes.mjs'
import {
  executeSafeCacheCleanup, reportRemoteSpaceInspection, saveSpaceInspectionConfig,
  startWeeklySpaceInspectionScheduler, triggerSpaceInspection,
} from './weekly-space-inspection.mjs'
import { proxyTopicMedia, sendCachedTopicThumbById, sendCachedTopicVideo, sendTopicThumb } from './topic-parser.mjs'
import {
  assertAnyModuleAccess, assertModuleAccess, assertSuperAdmin, assignMemberRole,
  createInviteCode, currentAccount, finalReviewerId, deleteRoleConfig, getAccountPolicy, getActiveAccountById, getRoleConfig,
  hasModuleAccess, isSuperAdmin, isTeamAccount, listTeamAccess, revokeInviteCode, saveRoleConfig,
  setMemberAccess, signInAccount, signOutAccount, tokenHashFromRequest, updateAccountProfile,
} from './accounts.mjs'
import { deleteDeal, findDealById, linkDealToProject, readDeals, saveDeal, syncDealFromProject, unlinkProjectFromDeals } from './deals.mjs'
import {
  decideReviewProposal, issueReviewTaskToken, listReviewProposals,
  proposeAgentComment, proposeScopedComment, readScopedReview,
  revokeReviewTaskToken, verifyReviewTaskToken,
} from './orca-review.mjs'
import { canManageTeamOps } from './src/modules.js'
import { readActivity, recordActivity, visitTarget } from './activity.mjs'
import {
  addAttendance, addExpense, deleteAttendance, deleteExpense,
  readTeamOps, sendOpsFile, updateAttendanceStatus, updateExpenseStatus,
} from './team-ops.mjs'
import {
  addFeedback, deleteFeedback, readFeedback, replyFeedback,
  sendFeedbackFile, updateFeedbackStatus,
} from './feedback.mjs'
import {
  acceptSkillPackage, checkGithubSkillUpdates, createSkillPullRequest, deleteSkill, discardStagedPackage,
  readSkillDetail, readSkillGithubVersion, readSkills, restoreBuiltinSkills, saveGithubToken, saveSkill, sendSkillPackage,
} from './skills.mjs'
import { handleLoopbackLocalSkills } from './local-skills.mjs'
import {
  buildDesktopReleaseFeedPayload,
  completeDesktopReleaseUpload,
  initDesktopReleaseUpload,
  receiveLocalDesktopReleasePart,
  serveDesktopReleaseDownload,
} from './orca-desktop-updates.mjs'
import {
  chatWithAgent, clearAgentRuns, decideAgentAction, deleteAgentConfig, executeWorkbenchTool,
  getAgentState, recordLocalAgentRun, resolveScopedToken, saveAgentConfig, setDefaultAgent,
  testAgentConnection, toolSpecsForActor, workbenchToolSpecs,
} from './agents.mjs'

const root = fileURLToPath(new URL('.', import.meta.url))
let writes = Promise.resolve()
let localAnalyticsSyncRunning = false

const blobPath = storagePrefix + 'workbench.json'
const emptyData = () => ({ revision: 0, members: [], projects: [], stages: [] })
const loadData = (forWrite = false) => readJson(blobPath,emptyData,forWrite)
const persist = (data, etag) => writeJson(blobPath,data,etag)

// 保存前只记下已绑定项目的图标，落库并释放写队列后再同步飞书。
function watchTitle(data, project) {
  if (!project?.syncTitleLink) return
  const before = projectTitleIcon(project, data.stages)
  const link = project.syncTitleLink
  return updated => {
    const current = updated.projects.find(item => item.id === project.id)
    if (current?.syncTitleLink === link && projectTitleIcon(current, updated.stages) !== before) {
      return updateBoundTitle(current, loadData, findDealById)
    }
  }
}


const persistWrite = fn => {
  const op = writes.then(fn)
  writes = op.catch(() => {})
  return op
}

const csvDownloadTokens = new Map()
function issueCsvToken(actorId, stageId, videoId) {
  const now = Date.now()
  for (const [k, v] of csvDownloadTokens) {
    if (v.expiresAt <= now) csvDownloadTokens.delete(k)
  }
  const token = randomUUID()
  csvDownloadTokens.set(token, { actorId, stageId, videoId, expiresAt: now + 60_000 })
  return token
}

function persistPlaybackResult(targetStageId, targetVideoId, result) {
  if (!result || result.playbackState === 'cancelled') return Promise.resolve()
  return persistWrite(async () => {
    const loaded = await loadData(true)
    const st = loaded.data.stages.find(s => s.id === targetStageId)
    const vid = st?.videos?.find(v => v.id === targetVideoId)
    if (!vid) return
    vid.playbackState = result.playbackState
    if (result.smoothKey) vid.smoothKey = result.smoothKey
    if (result.codec) vid.codec = result.codec
    if (result.width && result.height) { vid.width = result.width; vid.height = result.height }
    if (result.duration) vid.duration = result.duration
    if (result.fps) vid.fps = result.fps
    if (result.playbackWarning) vid.playbackWarning = result.playbackWarning
    else delete vid.playbackWarning
    loaded.data.revision++
    await persist(loaded.data, loaded.etag)
  })
}

// Serialize comments with video deletion and retention for the UI.
function saveReviewComments(input, actor, attachments, onCommitted) {
  return persistWrite(async () => {
    const { data, etag } = await loadData(true)
    const stage = data.stages.find(item => item.id === input.stageId)
    const comments = await updateComments(data, input, actor, attachments, onCommitted)
    const video = stage.videos.find(item => item.id === input.videoId)
    const hasComments = comments.items.length > 0
    const openCommentCount = comments.items.filter(item => !item.resolved).length
    // C2：仅在审核通过后（本版或后续版本已通过）且无新增未解决批注时才启动/维持 3 天清理倒计时
    const eligible = isVideoEligibleForApprovalCleanup(data, stage, video)
    const completed = eligible && openCommentCount === 0
    if (syncVideoCompletion(stage, input.videoId, completed) ||
        video.hasComments !== hasComments ||
        video.openCommentCount !== openCommentCount) {
      video.hasComments = hasComments
      video.openCommentCount = openCommentCount
      data.revision++
      await persist(data, etag)
    }
    return comments
  })
}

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

function dateFields(input, existing) {
  const start = validDate(input.start)
  const end = validDate(input.end)
  const startPeriod = checkedPeriod(input.startPeriod, 'am')
  const period = checkedPeriod(input.endPeriod, existing?.endPeriod || 'pm')
  const clock = input.endTime === undefined ? existing?.endTime || '' : input.endTime
  if (typeof clock !== 'string' || (clock && !/^([01]\d|2[0-3]):[0-5]\d$/.test(clock))) fail('请填写有效的时间，如 09:30')
  // 旧入口只会修改半天。新输入的具体时间优先，原时间随半天移动。
  const endTime = !end ? '' : clock === existing?.endTime ? shiftClock(clock, period) : clock
  const endPeriod = endTime ? (endTime < '12:00' ? 'am' : 'pm') : period
  if (start && end && halfNumber(start, startPeriod) > halfNumber(end, endPeriod)) fail('结束时间应在开始时间之后')
  return { start, end, startPeriod, endPeriod, endTime }
}

function ownerId(data, value, existingAllowed = []) {
  if (!value) return ''
  const member = data.members.find(item => item.id === value)
  if (!member) fail('请从团队成员中选择负责人')
  const allowed = new Set(Array.isArray(existingAllowed) ? existingAllowed : [existingAllowed])
  if (member.disabled && !allowed.has(value)) fail('该成员已停用，请选择其他在职成员')
  return value
}

function ownerIds(data, input, existingAllowed = []) {
  if (Array.isArray(input.ownerIds)) {
    return [...new Set(input.ownerIds.map(id => ownerId(data, id, existingAllowed)).filter(Boolean))]
  }
  const single = ownerId(data, input.ownerId, existingAllowed)
  return single ? [single] : []
}

function normalizedCategories(input) {
  const raw = Array.isArray(input.categories)
    ? input.categories
    : (input.category !== undefined ? [input.category] : [])
  const list = [...new Set(raw.filter(item => categories.includes(item)))]
  if (!list.length) fail('请选择类型和排期状态')
  return list
}

function normalizeProject(input, data, existing = null) {
  const name = string(input.name)
  if (!name) fail('请填写项目名称')
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(input.month)) fail('请选择归属月份')
  if (!projectStates.includes(input.status)) fail('请选择类型和排期状态')
  const projectCats = normalizedCategories(input)
  const prevOwners = existing ? projectOwnerIds(existing) : []
  const projectOwners = ownerIds(data, input, prevOwners)
  if (!Array.isArray(input.platforms)) fail('请选择分发平台')
  return {
    name, month: input.month, category: projectCats[0], categories: projectCats, status: input.status,
    ownerId: projectOwners[0] || '', ownerIds: projectOwners,
    ...(input.reviewerId !== undefined ? { reviewerId: ownerId(data, input.reviewerId, existing?.reviewerId ? [existing.reviewerId] : []) } : {}),
    ...(input.sourceTopicId !== undefined ? { sourceTopicId: string(input.sourceTopicId, 80) } : {}),
    ...(input.dealId !== undefined ? { dealId: string(input.dealId, 80) } : {}),
    ...dateFields(input, existing),
    platforms: [...new Set(input.platforms.map(platform => string(platform, 45)).filter(Boolean))],
    link: checkedLink(input.link), note: string(input.note, 6000),
  }
}

function canDeleteProject(project, actor) {
  return project.createdById ? project.createdById === actor.id : isTeamAccount(actor)
}

function workspaceView({ deletedProjects, projects, members, ...active }, actor) {
  const showReturns = hasModuleAccess(actor, 'studio')
  return {
    ...active,
    members: isSuperAdmin(actor) ? members : members.map(({ id, name, disabled }) => ({ id, name, ...(disabled && { disabled: true }) })),
    projects: projects.map(project => {
      const view = { ...project, canDelete: canDeleteProject(project, actor) }
      if (!showReturns && view.workflow?.returns) {
        const { returns, ...workflow } = view.workflow
        view.workflow = workflow
      }
      return view
    }),
  }
}

function changeData(data, { action, id, input, revision }, actor, source) {
  const hasRecordVersion = input && typeof input === 'object' && Object.hasOwn(input, 'baseUpdatedAt')
  if ((!hasRecordVersion || action === 'project.delete') && revision !== data.revision) {
    fail('数据已更新，已刷新，请确认后再保存', 409)
  }
  const now = new Date().toISOString()
  if (action === 'workflow.step') {
    saveStudioStep(data, findStudioProject(data, id), input, checkedLink, source, actor.name)
  } else if (action === 'workflow.skip') {
    toggleStudioStepSkip(data, findStudioProject(data, id), input)
  } else if (action === 'workflow.ackUpstream') {
    acknowledgeStudioUpstream(findStudioProject(data, id), input)
  } else if (action === 'workflow.sync') {
    if (!['brief', 'script', 'start'].includes(input.key)) fail('请指定要同步的项目资料')
    findStudioProject(data, id)
  } else if (action === 'workflow.cover' || action === 'workflow.copyDraft') {
    saveStudioCover(findStudioProject(data, id), input, action === 'workflow.copyDraft', actor.name)
  } else if (action === 'workflow.work') {
    linkWork(data, findStudioProject(data, id), source, input)
  } else if (action === 'project.delete') {
    const project = findStudioProject(data, id)
    if (!canDeleteProject(project, actor)) fail('你没有权限删除这个项目', 403)
    if (input.name !== project.name) fail('项目名称已变更，请重新打开项目后确认', 409)
    const stages = data.stages.filter(stage => stage.projectId === id)
    data.deletedProjects ??= []
    data.deletedProjects.push({ project, stages, deletedById: actor.id, deletedAt: now })
    data.projects = data.projects.filter(item => item.id !== id)
    data.stages = data.stages.filter(stage => stage.projectId !== id)
  } else if (action === 'project.save') {
    const existing = id ? data.projects.find(record => record.id === id) : null
    if (id && !existing) fail('项目已找不到', 404)
    if (existing && hasRecordVersion && (existing.updatedAt || '') !== (input.baseUpdatedAt || '')) {
      fail('该项目刚才已被同事修改，已刷新最新数据，请核对后再保存', 409)
    }
    const project = normalizeProject(input, data, existing)
    const shiftDelta = Number(input.shiftStagesDelta) || 0
    if (input.checkScheduleImpact && !input.confirmScheduleImpact) {
      const impact = analyzeScheduleImpact(
        data,
        existing?.id || '',
        project.end,
        project.endPeriod,
        project.ownerIds,
        project.start,
        project.startPeriod,
        { shiftStagesDelta: shiftDelta }
      )
      if (impact.requiresConfirm) {
        throw Object.assign(new Error('项目排期会影响现有阶段或产生负责人时间冲突，请核对后再确认保存'), {
          status: 409,
          code: 'SCHEDULE_IMPACT_CONFIRM_REQUIRED',
          scheduleImpact: impact,
        })
      }
    }
    if (existing) {
      if (existing.link !== project.link) delete existing.syncTitleLink
      Object.assign(existing, project, { updatedAt: now })
      if (shiftDelta) {
        for (const st of data.stages) {
          if (st.projectId !== existing.id || st.kind === release || ['已完成', '已跳过'].includes(st.status)) continue
          if (!st.start && !st.end) continue
          Object.assign(st, shiftStageSlots(st, shiftDelta), { updatedAt: now })
        }
      }
    } else {
      const projectId = randomUUID()
      data.projects.push({ id: projectId, createdById: actor.id, updatedAt: now, ...project })
      data.stages.push(...defaultStageKinds.map(kind => ({
        id: randomUUID(), projectId, kind, name: kind, status: '未开始',
        start: '', end: '', ownerId: '', link: '', reviewUrl: '', updatedAt: now,
      })))
      if (input.materialText || (project.link && ['brief', 'script'].includes(input.materialType))) {
        const key = ['brief', 'script'].includes(input.materialType) ? input.materialType : materialKind(input.materialName, input.materialText)
        saveStudioStep(data, data.projects.at(-1), { key, text: input.materialText, link: input.materialText ? '' : project.link }, checkedLink)
      }
    }
  } else if (action === 'stage.delete') {
    const existing = data.stages.find(record => record.id === id)
    if (!existing) fail('阶段已找不到', 404)
    if (existing.kind === release) fail('发布节点与项目结束日期联动，不能单独删除', 422)
    const { kindLocked } = stageReviewLocks(existing)
    if (kindLocked || existing.videos?.length || existing.archivedVideos?.length) {
      fail('该阶段已有审片视频或审核记录，不能删除', 422)
    }
    data.stages = data.stages.filter(record => record.id !== id)
  } else if (action === 'stage.save') {
    let existing = id ? data.stages.find(record => record.id === id) : null
    if (id && !existing) fail('阶段已找不到', 404)
    if (existing && hasRecordVersion && (existing.updatedAt || '') !== (input.baseUpdatedAt || '')) {
      fail('该阶段刚才已被同事修改，已刷新最新数据，请核对后再保存', 409)
    }
    const projectId = existing?.projectId || input.projectId
    const project = data.projects.find(record => record.id === projectId)
    if (!project) fail('请先选择一个项目')
    const kind = existing?.kind === release ? release : string(input.kind, 45)
    if (kind === release && input.baseProjectUpdatedAt !== undefined && input.baseProjectUpdatedAt !== (project.updatedAt || '')) {
      fail('项目排期刚刚有更新，请重新打开发布节点核对时间', 409)
    }
    if (!existing && milestoneKinds.includes(kind) && !input.allowDuplicateKind) {
      const matches = data.stages.filter(st => st.projectId === projectId && st.kind === kind)
      if (input.milestone && matches.length) fail('这个阶段已存在，请重新打开节点选择日期', 409)
      if (kind !== release) existing = matches.find(st => !st.start && !st.end)
    }
    const { kindLocked, statusLocked } = stageReviewLocks(existing)
    if (kindLocked && kind !== existing.kind) fail('已有审片视频或保留审核结果的节点不能更换类型')
    const name = string(input.name || kind)
    if (!kind || !name || !stageStates.includes(input.status)) fail('请填写阶段名称和状态')
    const stepKey = linkedStepKey(kind)
    const managed = project.workflow?.steps?.[stepKey]
    const managedStatus = managed && !['aroll', 'fine'].includes(stepKey) && workflowStageStatus[managed.status]
    let status = input.status
    if (existing && (statusLocked || input.milestone || (managedStatus && !['topic', 'publish'].includes(stepKey)))) {
      status = existing.status
    } else if (!existing && managedStatus) {
      status = managedStatus
    }
    const dates = dateFields(input, kind === release ? project : existing)
    if (kind === release && data.stages.some(stage => stage.projectId === projectId && stage.kind === release && stage.id !== existing?.id)) fail('此项目已有发布节点')
    const checkedOwnerId = ownerId(data, input.ownerId, existing?.ownerId ? [existing.ownerId] : [])
    const checkedReviewerId = input.reviewerId !== undefined
      ? ownerId(data, input.reviewerId, existing?.reviewerId ? [existing.reviewerId] : [])
      : existing?.reviewerId
    if (kind === release) {
      const end = dates.end || dates.start
      const endPeriod = dates.end ? dates.endPeriod : dates.startPeriod
      if (project.start && end && halfNumber(project.start, project.startPeriod || 'am') > halfNumber(end, endPeriod)) fail('发布时间应在项目开始时间之后')
      if (input.checkScheduleImpact && !input.confirmScheduleImpact) {
        const impact = analyzeScheduleImpact(data, project.id, end || '', endPeriod)
        if (impact.requiresConfirm) {
          throw Object.assign(new Error('修改发布节点日期会影响现有阶段或产生负责人时间冲突，请核对后再确认保存'), {
            status: 409,
            code: 'SCHEDULE_IMPACT_CONFIRM_REQUIRED',
            scheduleImpact: impact,
          })
        }
      }
      project.end = end || ''
      project.endPeriod = endPeriod
      project.endTime = dates.endTime
      delete dates.endTime
      project.updatedAt = now
      dates.start = ''
      dates.end = ''
    } else if (input.checkScheduleImpact && !input.confirmScheduleImpact) {
      const impact = analyzeStageImpact(data, project, existing?.id || '', {
        ...existing,
        projectId,
        kind,
        name,
        status,
        ownerId: checkedOwnerId,
        ...dates,
      })
      if (impact.requiresConfirm) {
        throw Object.assign(new Error('阶段排期超出项目起止范围或存在执行人时间冲突，请核对后再确认保存'), {
          status: 409,
          code: 'SCHEDULE_IMPACT_CONFIRM_REQUIRED',
          scheduleImpact: impact,
        })
      }
    }
    const stage = {
      projectId, kind, name, ...dates, status,
      ...(typeof input.timelineVisible === 'boolean' ? { timelineVisible: input.timelineVisible } : {}),
      ownerId: checkedOwnerId,
      ...(checkedReviewerId !== undefined ? { reviewerId: checkedReviewerId } : {}),
      link: checkedLink(input.link), reviewUrl: checkedLink(input.reviewUrl),
      updatedAt: now,
    }
    if (managed && !input.milestone && !['aroll', 'fine'].includes(stepKey)) managed.ownerId = stage.ownerId
    if (existing) Object.assign(existing, stage)
    else data.stages.push({ id: randomUUID(), ...stage })
  } else fail('找不到该操作', 404)
  data.revision++
  return data
}

const topicsPayloadCache = new Map()
const MAX_TOPICS_CACHE_DIRS = 4

function sendRawOrGzipJson(response, status, rawStr, prebuiltGzip = null) {
  const acceptEnc = String(response?._req?.headers?.['accept-encoding'] || '')
  const isHead = response?._req?.method === 'HEAD'
  if (rawStr.length >= 1024 && /\bgzip\b/i.test(acceptEnc)) {
    const compressed = prebuiltGzip || gzipSync(Buffer.from(rawStr, 'utf8'), { level: 5 })
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Encoding': 'gzip',
      Vary: 'Accept-Encoding',
      'Cache-Control': 'no-store',
    }
    // 仅在 HEAD 请求设置固定 Content-Length；GET 走标准 chunked，避免 Clash 等本地 Go HTTP 代理透明解压时剥离长度头又漏补 chunked 导致连接挂起
    if (isHead) headers['Content-Length'] = compressed.length
    response.writeHead(status, headers)
    response.end(isHead ? undefined : compressed)
    return
  }
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  response.end(isHead ? undefined : rawStr)
}

function assertOpsManager(actor) {
  if (!canManageTeamOps(actor)) fail('仅运营和超级管理员可管理行政记录', 403)
}

function opsResponse(actor, data) {
  if (!canManageTeamOps(actor)) return { ok: true }
  return {
    expenses: hasModuleAccess(actor, 'expenses') ? data.expenses : [],
    attendance: hasModuleAccess(actor, 'attendance') ? data.attendance : [],
  }
}

// 批注、提审、选题等历史记录也会嵌入账号。仅在响应时隐藏他人的账号信息，保留原始署名和存档。
function accountPrivacyFilter(actor) {
  if (isSuperAdmin(actor)) return undefined
  return function (key, value) {
    if (key === 'ownerUsername' || key === 'actorUsername' || key === 'username') {
      if (value !== actor?.username && typeof value === 'string' && value.includes('@')) return undefined
    }
    if (value && typeof value === 'object' && value.id && value.id !== actor?.id && value.name && Array.isArray(value.visibleModules)) {
      return { id: value.id, name: value.name }
    }
    return value
  }
}

async function authenticateTopicsAgentRequest(request) {
  const scoped = resolveScopedToken(request)
  if (scoped?.actor?.id) {
    const freshActor = await getActiveAccountById(scoped.actor.id, true)
    assertAnyModuleAccess(freshActor, ['topics', 'monitor'])
    return freshActor
  }
  const bearer = String(request.headers.authorization || '').startsWith('Bearer ')
    ? String(request.headers.authorization).slice(7).trim()
    : ''
  const headerKey = String(request.headers['x-workbench-api-key'] || bearer || '').trim()
  const configuredKeys = [
    process.env.WORKBENCH_AGENT_API_KEY?.trim(),
    process.env.WORKBENCH_ANALYTICS_KEY?.trim(),
    process.env.WORKBENCH_IMPORT_KEY?.trim(),
  ].filter(Boolean)
  if (headerKey && configuredKeys.some(expected => equal(headerKey, expected))) {
    return { id: 'agent-api-key', name: 'AI 助手', username: 'agent@workbench', isSuperAdmin: true }
  }
  const user = await currentAccount(request)
  assertAnyModuleAccess(user, ['topics', 'monitor'])
  return user
}

export async function api(request, response) {
  let actor
  function json(response, status, value) {
    sendRawOrGzipJson(response, status, JSON.stringify(value, accountPrivacyFilter(actor)))
  }
  try {
    response._req = request
    const url = new URL(request.url,'http://localhost')
    const computeOrigin = () => process.env.WORKBENCH_ORIGIN?.trim() || `${request.headers['x-forwarded-proto'] || 'http'}://${request.headers.host || '127.0.0.1:4173'}`
    if (request.method === 'GET' && url.pathname === '/api/app-release') {
      return json(response, 200, {
        version: process.env.WORKBENCH_APP_VERSION?.trim() || '0.3.0',
        downloadUrl: process.env.WORKBENCH_APP_DOWNLOAD_URL?.trim() || '',
        notes: process.env.WORKBENCH_APP_NOTES?.trim() || '优化审片、选题与封面生成体验',
      })
    }
    if (request.method === 'GET' && url.pathname === '/api/orca-desktop-release') {
      const payload = await buildDesktopReleaseFeedPayload({
        arch: url.searchParams.get('arch') || 'arm64',
        currentVersion: url.searchParams.get('currentVersion') || '',
        currentPatch: Number(url.searchParams.get('currentPatch') || 0),
        origin: computeOrigin(),
      })
      return json(response, 200, payload)
    }
    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/api/orca-desktop-release/download') {
      return await serveDesktopReleaseDownload(request, response, url)
    }
    if (request.method === 'POST' && url.pathname === '/api/orca-desktop-release/upload-init') {
      verifyAutomationKey(request)
      const payload = await bodyJson(request, 65536)
      return json(response, 200, await initDesktopReleaseUpload(payload))
    }
    if (request.method === 'PUT' && url.pathname === '/api/orca-desktop-release/upload-part') {
      verifyAutomationKey(request)
      return json(response, 200, await receiveLocalDesktopReleasePart(request, url))
    }
    if (request.method === 'POST' && url.pathname === '/api/orca-desktop-release/upload-complete') {
      verifyAutomationKey(request)
      const payload = await bodyJson(request, 512 * 1024)
      return json(response, 200, await completeDesktopReleaseUpload(payload))
    }
    if (request.method === 'GET' && url.pathname === '/api/topics/traffic-tags') {
      await authenticateTopicsAgentRequest(request)
      return json(response, 200, await listTrafficTags(Object.fromEntries(url.searchParams)))
    }
    if (request.method === 'GET' && url.pathname === '/api/topics/agent-index') {
      await authenticateTopicsAgentRequest(request)
      return json(response, 200, getTopicsAgentIndex(url.searchParams))
    }
    const topicMediaMatch = request.method === 'GET' && /^\/api\/topics\/([^/]+)\/media-url$/.exec(url.pathname)
    if (topicMediaMatch) {
      await authenticateTopicsAgentRequest(request)
      const topicId = decodeURIComponent(topicMediaMatch[1])
      return json(response, 200, await getTopicMediaUrlPayload(topicId, computeOrigin()))
    }
    if (url.pathname !== '/api/workbench') return json(response, 404, { error: '找不到该地址' })
    const query = url.searchParams
    if (['POST', 'PUT'].includes(request.method) && request.headers.origin && new URL(request.headers.origin).host !== request.headers.host) fail('请求来源无效', 403)
    let activityAction = ''
    let activityTarget = ''
    async function success(value, status = 200) {
      await recordActivity(actor, activityAction, activityTarget)
      return json(response, status, value)
    }
    if (request.method === 'GET' || (request.method === 'HEAD' && (query.has('media') || query.has('commentFile') || query.has('commentsCsv') || query.has('topicMedia') || query.has('topicThumb') || query.has('coverImage') || query.has('coverFace') || query.has('opsFile') || query.has('feedbackFile') || query.has('skillDownload') || query.has('studioFile')))) {
      if (query.has('account')) {
        actor = await currentAccount(request, false)
        return json(response, 200, query.has('policy') ? { user: actor, policy: getAccountPolicy() } : { user: actor })
      }
      if (query.has('agent_tools')) {
        const scoped = resolveScopedToken(request)
        const freshActor = scoped?.actor?.id ? await getActiveAccountById(scoped.actor.id, true) : await currentAccount(request)
        return json(response, 200, { tools: toolSpecsForActor(freshActor) })
      }
      if (query.has('commentsCsv') && query.has('dlToken')) {
        const dlEntry = csvDownloadTokens.get(query.get('dlToken'))
        if (!dlEntry || dlEntry.expiresAt <= Date.now() || dlEntry.stageId !== query.get('stage') || dlEntry.videoId !== query.get('video')) {
          fail('导出链接已过期，请重新点击导出批注', 401)
        }
        const { data } = await loadData()
        const { body: csvBody, filename } = await exportCommentsCsv(data, dlEntry.stageId, dlEntry.videoId, query.get('filter') || 'all')
        const encoded = encodeURIComponent(filename)
        response.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="review-notes.csv"; filename*=UTF-8''${encoded}`,
          'Cache-Control': 'no-store',
        })
        return response.end(request.method === 'HEAD' ? undefined : csvBody)
      }
      if (query.has('weeklyHotConfig')) {
        if (hasAutomationHeader(request)) verifyAutomationKey(request)
        else {
          const user = await currentAccount(request)
          assertAnyModuleAccess(user, ['topics', 'monitor'])
        }
        return json(response, 200, { ok: true, config: await readWeeklyHotConfig() })
      }
      if (query.has('opsQrSnapshot')) {
        const user = await currentAccount(request)
        assertModuleAccess(user, 'monitor')
        return json(response, 200, readQrSnapshot({
          platform: query.get('platform') || '',
          slot: query.get('slot') || 'default',
          commandId: query.get('commandId') || '',
          qrSessionId: query.get('qrSessionId') || '',
          checkOnly: query.get('checkOnly') === '1',
        }, user))
      }
      if (query.has('opsCommand')) {
        const user = await currentAccount(request)
        assertModuleAccess(user, 'monitor')
        return json(response, 200, await readControlCommand(query.get('opsCommand') || '', user))
      }
      actor = await currentAccount(request)
      if (query.has('roleConfig')) {
        assertSuperAdmin(actor, '仅超级管理员可查看身份与模块权限配置')
        return json(response, 200, await getRoleConfig(actor))
      }
      if (query.has('teamAccess')) return json(response, 200, await listTeamAccess(actor))
      if (query.has('deals')) {
        assertAnyModuleAccess(actor, ['overview', 'studio', 'timeline'])
        const sinceDealRev = query.get('sinceRevision')
        if (!cloud && sinceDealRev !== null && sinceDealRev !== '') {
          const dealMeta = kvReadRevision(storagePrefix + 'deals.json')
          const curDealRev = dealMeta.exists ? dealMeta.revision : 0
          if (Number(sinceDealRev) === curDealRev) {
            return json(response, 200, { unchanged: true, revision: curDealRev })
          }
        }
        return json(response, 200, await readDeals())
      }
      if (query.has('agents')) return json(response, 200, await getAgentState(actor))
      if (query.has('activity')) return json(response, 200, await readActivity(query, actor))
      if (query.has('skills')) {
        assertModuleAccess(actor, 'skills')
        const result = await readSkills(actor, {
          summary: query.get('summary') === '1',
          sinceRevision: query.get('sinceRevision'),
          checkRemote: query.get('checkGithub') === '1',
          refreshPr: query.get('refreshPr') === '1',
        })
        if (query.get('autoSync') === '1' && query.get('summary') === '1') result.accountId = actor.id
        return json(response, 200, result)
      }
      if (query.has('skillGithubVersion')) {
        assertModuleAccess(actor, 'skills')
        return json(response, 200, await readSkillGithubVersion(query.get('skillGithubVersion')))
      }
      if (query.has('skillDetail')) {
        assertModuleAccess(actor, 'skills')
        return json(response, 200, await readSkillDetail(query.get('skillDetail'), query.get('githubVersion') ?? undefined))
      }
      if (query.has('skillDownload')) {
        assertModuleAccess(actor, 'skills')
        return await sendSkillPackage(response, query.get('skillDownload'), request.method, query.get('githubVersion') ?? undefined)
      }
      if (query.has('ops')) {
        assertAnyModuleAccess(actor, ['expenses', 'attendance'])
        assertOpsManager(actor)
        return json(response, 200, opsResponse(actor, await readTeamOps()))
      }
      if (query.has('opsMonitor')) {
        assertModuleAccess(actor, 'monitor')
        return json(response, 200, await readOpsMonitor({ actorId: actor.id, actor }))
      }
      if (query.has('opsRunTopics')) {
        assertModuleAccess(actor, 'monitor')
        const targetRunId = String(query.get('opsRunTopics') || '').trim()
        if (!targetRunId) return json(response, 200, { ok: true, runId: '', items: [], weeklySummary: null })
        const [runRecord, topicsData, weeklySummary] = await Promise.all([
          findOpsRunById(targetRunId),
          readTopics(),
          findWeeklySummaryByRunId(targetRunId),
        ])
        const allItems = Array.isArray(topicsData?.items) ? topicsData.items.filter(it => it && !it.deletedAt) : []
        const byId = new Map(allItems.map(it => [it.id, it]))
        const addedSet = new Set(Array.isArray(runRecord?.addedTopicIds) ? runRecord.addedTopicIds : [])
        const dupSet = new Set(Array.isArray(runRecord?.duplicateTopicIds) ? runRecord.duplicateTopicIds : [])
        const matched = []
        const seenIds = new Set()
        for (const id of addedSet) {
          const card = byId.get(id)
          if (card && !seenIds.has(card.id)) {
            seenIds.add(card.id)
            matched.push({ ...card, runMatchType: 'added' })
          }
        }
        for (const card of allItems) {
          if (seenIds.has(card.id)) continue
          if (card.weeklyHotRunId === targetRunId) {
            seenIds.add(card.id)
            matched.push({ ...card, runMatchType: 'added' })
          }
        }
        for (const id of dupSet) {
          const card = byId.get(id)
          if (card && !seenIds.has(card.id)) {
            seenIds.add(card.id)
            matched.push({ ...card, runMatchType: 'duplicate' })
          }
        }
        for (const card of allItems) {
          if (seenIds.has(card.id)) continue
          if (Array.isArray(card.recentWeeklyHotRunIds) && card.recentWeeklyHotRunIds.includes(targetRunId)) {
            seenIds.add(card.id)
            matched.push({ ...card, runMatchType: 'duplicate' })
          }
        }
        return json(response, 200, {
          ok: true,
          runId: targetRunId,
          items: matched,
          weeklySummary: weeklySummary || null,
        })
      }
      if (query.has('weeklySummaries')) {
        assertAnyModuleAccess(actor, ['topics', 'monitor'])
        return json(response, 200, { ok: true, ...(await readWeeklyTopicSummaries()) })
      }
      if (query.has('opsAlert')) {
        assertModuleAccess(actor, 'monitor')
        return json(response, 200, await readOpsAlertSummary())
      }
      if (query.has('opsFile')) {
        assertModuleAccess(actor, 'expenses')
        assertOpsManager(actor)
        return await sendOpsFile(response, query.get('opsFile'), request.method, query.get('download') === '1')
      }
      if (query.has('feedback')) {
        assertModuleAccess(actor, 'feedback')
        return json(response, 200, await readFeedback())
      }
      if (query.has('feedbackFile')) {
        assertModuleAccess(actor, 'feedback')
        return await sendFeedbackFile(response, query.get('feedbackFile'), request.method)
      }
      if (query.has('hotChannels')) {
        assertModuleAccess(actor, 'hotboard')
        return json(response, 200, await boardChannels.read(query.get('hotChannels')))
      }
      if (query.has('hotMonitorSettings') || query.has('hotMonitor')) {
        assertModuleAccess(actor, 'hotboard')
        if (query.has('hotMonitorSettings')) {
          assertSuperAdmin(actor, '仅超级管理员可管理采集来源')
          return json(response, 200, hotMonitor().settings())
        }
        return json(response, 200, hotMonitor().read(query.get('platform'), query.get('category') || '', hasModuleAccess(actor, 'topics'), query.get('view') === 'board'))
      }
      if (query.has('hotboard')) {
        assertModuleAccess(actor, 'hotboard')
        return json(response, 200, await hotBoard.read(query.get('week'), hasModuleAccess(actor, 'topics')))
      }
      if (query.has('trafficTags')) {
        assertAnyModuleAccess(actor, ['topics', 'monitor'])
        return json(response, 200, await trafficTags.read())
      }
      if (query.has('topicMeetings')) {
        assertModuleAccess(actor, 'topics')
        const sinceRevRaw = query.get('sinceRevision')
        if (sinceRevRaw !== null && sinceRevRaw !== '') {
          const curRev = await readTopicMeetingsRevision()
          if (Number(sinceRevRaw) === curRev) {
            return json(response, 200, { unchanged: true, revision: curRev })
          }
        }
        return json(response, 200, await readTopicMeetings())
      }
      if (query.has('topics')) {
        assertModuleAccess(actor, 'topics')
        const sinceRevRaw = query.get('sinceRevision')
        const topicsMeta = !cloud ? kvReadRevision(storagePrefix + 'topics.json') : null
        const summariesMeta = !cloud ? kvReadRevision(storagePrefix + 'topic-weekly-summaries.json') : null
        const [curRev, summariesRev, weeklyHotConfig] = await Promise.all([
          topicsMeta ? Promise.resolve(topicsMeta.exists ? topicsMeta.revision : 0) : readTopicsRevision(),
          summariesMeta ? Promise.resolve(summariesMeta.exists ? summariesMeta.revision : 0) : readWeeklyTopicSummariesRevision(),
          readWeeklyHotConfig(),
        ])
        const cfgRev = Number(weeklyHotConfig?.revision || 0)
        if (sinceRevRaw !== null && sinceRevRaw !== '') {
          const sinceCfgRaw = query.get('sinceConfigRevision')
          const sinceSumRaw = query.get('sinceSummariesRevision')
          const cfgUnchanged = sinceCfgRaw === null || sinceCfgRaw === '' || Number(sinceCfgRaw) === cfgRev
          const sumUnchanged = sinceSumRaw === null || sinceSumRaw === '' || Number(sinceSumRaw) === summariesRev
          if (Number(sinceRevRaw) === curRev && cfgUnchanged && sumUnchanged) {
            return json(response, 200, {
              unchanged: true,
              revision: curRev,
              configRevision: cfgRev,
              summariesRevision: summariesRev,
            })
          }
        }
        if (!cloud && topicsMeta) {
          const dataDir = resolveDataDirectory()
          const dayKey = new Date().toISOString().slice(0, 10)
          const cached = topicsPayloadCache.get(dataDir)
          if (cached &&
              !cached.hasParsing &&
              cached.etag === topicsMeta.etag &&
              cached.topicsRev === curRev &&
              cached.cfgRev === cfgRev &&
              cached.summariesRev === summariesRev &&
              cached.dayKey === dayKey) {
            return sendRawOrGzipJson(response, 200, cached.rawStr, cached.gzipBuf)
          }
          const [{ topics, etag: readEtag }, summariesData] = await Promise.all([
            readTopicsWithMeta(),
            readWeeklyTopicSummaries(),
          ])
          const hasParsing = Boolean(topics.items?.some(item => item?.parseStatus === 'parsing'))
          // 此处跨账号共用缓存，不得保留任何成员专属字段。
          const rawStr = JSON.stringify({
            ...topics,
            weeklyHotConfig,
            weeklySummaries: summariesData.summaries,
            summariesRevision: summariesData.revision,
          }, accountPrivacyFilter(null))
          const gzipBuf = rawStr.length >= 1024 ? gzipSync(Buffer.from(rawStr, 'utf8'), { level: 5 }) : null
          if (!hasParsing && readEtag) {
            if (!topicsPayloadCache.has(dataDir) && topicsPayloadCache.size >= MAX_TOPICS_CACHE_DIRS) {
              const oldestKey = topicsPayloadCache.keys().next().value
              if (oldestKey !== undefined) topicsPayloadCache.delete(oldestKey)
            }
            topicsPayloadCache.set(dataDir, {
              etag: readEtag,
              topicsRev: Number(topics.revision) || 0,
              cfgRev,
              summariesRev: summariesData.revision,
              dayKey,
              hasParsing,
              rawStr,
              gzipBuf,
            })
          }
          return sendRawOrGzipJson(response, 200, rawStr, gzipBuf)
        }
        const [topics, summariesData] = await Promise.all([
          readTopics(),
          readWeeklyTopicSummaries(),
        ])
        return json(response, 200, {
          ...topics,
          weeklyHotConfig,
          weeklySummaries: summariesData.summaries,
          summariesRevision: summariesData.revision,
        })
      }
      if (query.has('topicMedia')) {
        assertAnyModuleAccess(actor, ['topics', 'monitor'])
        const item = await findTopicById(query.get('id') || '')
        if (!item) fail('找不到这条选题视频', 404)
        if (await sendCachedTopicVideo(item, request, response)) return
        if (!item.videoUrl) fail('该视频暂未获取到直链，请刷新或拖入本地视频补档', 404)
        return await proxyTopicMedia(item.videoUrl, request, response)
      }
      if (query.has('topicThumb')) {
        assertAnyModuleAccess(actor, ['topics', 'monitor'])
        const thumbId = query.get('id') || ''
        if (await sendCachedTopicThumbById(thumbId, response, request.method, query.get('t') || '')) return
        const item = await findTopicById(thumbId)
        if (!item) fail('找不到这条选题', 404)
        return await sendTopicThumb(item, response)
      }
      if (query.has('coverCapabilities')) {
        assertAnyModuleAccess(actor, ['cover', 'studio'])
        return json(response, 200, await getCoverCapabilities())
      }
      if (query.has('coverHistory')) {
        assertAnyModuleAccess(actor, ['cover', 'studio'])
        const all = query.get('all') === '1'
        const rawPid = query.get('projectId') || ''
        const docKey = query.get('docKey') || normalizeDocKey(query.get('docUrl') || '', rawPid, actor.id)
        return json(response, 200, { docKey, items: await listCoverHistory(docKey, { projectId: rawPid, all }) })
      }
      if (query.has('coverFace')) {
        assertAnyModuleAccess(actor, ['cover', 'studio'])
        const facePreset = query.get('facePreset') || (query.get('coverFace') !== '1' ? query.get('coverFace') : '') || 'portrait'
        return await sendCoverFace(response, request.method, facePreset)
      }
      if (query.has('coverImage')) {
        assertAnyModuleAccess(actor, ['cover', 'studio'])
        return await sendCoverImage(response,query.get('coverImage'),request.method)
      }
      if (query.has('analytics')) {
        assertAnyModuleAccess(actor, ['analytics', 'studio'])
        return json(response,200,await readSnapshot())
      }
      if (query.has('analyticsLocalCap')) {
        assertModuleAccess(actor, 'analytics')
        return json(response, 200, { available: !cloud && Boolean(resolveEgoBrowserBin()) })
      }
      if (query.has('reviewStorage')) {
        assertAnyModuleAccess(actor, ['review', 'studio', 'tasks'])
        return json(response, 200, await getReviewStorageStats())
      }
      if (query.has('commentsCsv')) {
        assertAnyModuleAccess(actor, ['review', 'studio', 'tasks'])
        const { data } = await loadData()
        const { body: csvBody, filename } = await exportCommentsCsv(data, query.get('stage'), query.get('video'), query.get('filter') || 'all')
        const encoded = encodeURIComponent(filename)
        response.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="review-notes.csv"; filename*=UTF-8''${encoded}`,
          'Cache-Control': 'no-store',
        })
        return response.end(request.method === 'HEAD' ? undefined : csvBody)
      }
      const sinceWbHeader = request.headers['x-vf-since-revision']
      if (!cloud &&
          request.method === 'GET' &&
          sinceWbHeader !== undefined &&
          sinceWbHeader !== '' &&
          query.size === 0) {
        const sinceActor = String(request.headers['x-vf-since-actor'] || '')
        const wbMeta = kvReadRevision(blobPath)
        if (sinceActor === actor.id && wbMeta.exists && wbMeta.revision > 0 && Number(sinceWbHeader) === wbMeta.revision) {
          return json(response, 200, {
            unchanged: true,
            revision: wbMeta.revision,
            currentAccount: actor,
            opsAlert: hasModuleAccess(actor, 'monitor') ? await readOpsAlertSummary() : null,
          })
        }
      }
      const { data } = await loadData()
      if (query.has('studioFile')) {
        assertModuleAccess(actor, 'studio')
        return await downloadStudioFile(response, findStudioProject(data, query.get('projectId')), query.get('studioFile'), request, query.get('preview'))
      }
      if (query.has('productionDispatches')) {
        assertModuleAccess(actor, 'studio')
        const project = findStudioProject(data, query.get('productionDispatches'))
        return json(response, 200, { dispatches: await readProductionDispatches(project.id, actor) })
      }
      if (query.has('studioProgress')) {
        assertModuleAccess(actor, 'studio')
        return json(response, 200, await studioProgress(data, findStudioProject(data, query.get('studioProgress'))))
      }
      if (query.has('projectPlans')) {
        assertModuleAccess(actor, 'studio')
        return json(response, 200, await readPlans(findStudioProject(data, query.get('projectPlans'))))
      }
      if (query.has('commentFile')) {
        assertAnyModuleAccess(actor, ['review', 'studio', 'tasks'])
        return await sendCommentFile(data, request, response, query)
      }
      if (query.has('media')) {
        assertAnyModuleAccess(actor, ['review', 'studio', 'tasks'])
        return await sendVideo(data,request,response,query)
      }
      if (query.has('proposals')) {
        assertAnyModuleAccess(actor, ['review', 'studio', 'tasks'])
        return json(response, 200, await listReviewProposals(data, query.get('stage'), query.get('video')))
      }
      if (query.has('transcript')) {
        assertAnyModuleAccess(actor, ['review', 'studio', 'tasks'])
        return json(response, 200, await readVideoTranscript(data, query.get('stage'), query.get('video'), {
          autoEnqueue: query.get('auto') !== '0',
        }))
      }
      if (query.has('comments')) {
        assertAnyModuleAccess(actor, ['review', 'studio', 'tasks'])
        const stageId = query.get('stage')
        const videoId = query.get('video')
        const comments = await readComments(data, stageId, videoId)
        const st = data.stages.find(s => s.id === stageId)
        const isActive = Boolean(st?.videos?.some(v => v.id === videoId))
        const wantProposals = query.has('includeProposals')
        const wantTranscript = query.get('includeTranscript') === '1'
        if (wantProposals || wantTranscript) {
          const [proposals, transcript] = await Promise.all([
            wantProposals
              ? (isActive
                  ? listReviewProposals(data, stageId, videoId, comments)
                  : Promise.resolve({ revision: 0, commentsRevision: comments.revision || 0, items: [] }))
              : Promise.resolve(undefined),
            wantTranscript
              ? readVideoTranscript(data, stageId, videoId, { autoEnqueue: isActive })
              : Promise.resolve(undefined),
          ])
          return json(response, 200, {
            ...comments,
            ...(wantProposals ? { proposals } : {}),
            ...(wantTranscript ? { transcript } : {}),
          })
        }
        return json(response, 200, comments)
      }
      // 旧版上传的审片没有评论标记。只读回填，不修改历史记录。
      for (const stage of data.stages) {
        for (const video of stage.videos || []) {
          if (video.hasComments === undefined || (video.hasComments && video.openCommentCount === undefined)) {
            const loadedNotes = await readComments(data, stage.id, video.id)
            video.hasComments = loadedNotes.items.length > 0
            video.openCommentCount = loadedNotes.items.filter(item => !item.resolved).length
          }
        }
      }
      return json(response, 200, {
        ...workspaceView(data, actor),
        currentAccount: actor,
        opsAlert: hasModuleAccess(actor, 'monitor') ? await readOpsAlertSummary() : null,
      })
    }
    if (request.method === 'PUT' && query.has('topicVideo')) {
      actor = await currentAccount(request)
      assertModuleAccess(actor, 'topics')
      const uploaded = await uploadTopicLocalVideo(request, query, actor)
      activityAction = 'topics.uploadVideo'
      activityTarget = uploaded.topic?.title || query.get('id') || ''
      return await success(uploaded, 201)
    }
    if (request.method === 'PUT' && query.has('studioFile')) {
      actor = await currentAccount(request)
      assertModuleAccess(actor, 'studio')
      const project = findStudioProject((await loadData()).data, query.get('projectId'))
      activityAction = 'studio.upload'
      activityTarget = project.name
      return await success(await uploadStudioFile(request, project, query, actor), 201)
    }
    if (request.method === 'PUT' && query.has('skillPackage')) {
      actor = await currentAccount(request)
      assertModuleAccess(actor, 'skills')
      const staged = await acceptSkillPackage(request, query.get('name') || '', actor)
      return json(response, 201, staged)
    }
    if (!cloud && request.method === 'PUT' && query.has('upload')) {
      actor = await currentAccount(request)
      assertAnyModuleAccess(actor, ['review', 'studio', 'tasks'])
      activityAction = 'video.upload'
      const { data } = await loadData()
      const stage = data.stages.find(item => item.id === query.get('stage'))
      activityTarget = [data.projects.find(item => item.id === stage?.projectId)?.name, stage?.kind].filter(Boolean).join(' / ')
      const complete = await acceptLocalVideo(data,request,query,actor)
      if (!complete) return json(response, 200, { complete: false })
      return await success({ ok:true }, 201)
    }
    if (request.method !== 'POST') return json(response, 405, { error: '请求方式不支持' })
    if (query.has('commentUpload')) {
      actor = await currentAccount(request)
      assertAnyModuleAccess(actor, ['review', 'studio', 'tasks'])
      const { input, files } = await parseCommentUpload(request)
      const { data } = await loadData()
      const stage = data.stages.find(item => item.id === input.stageId)
      activityAction = 'comments.add'
      activityTarget = [data.projects.find(item => item.id === stage?.projectId)?.name, stage?.kind].filter(Boolean).join(' / ')
      const comments = await uploadCommentFiles(data, input, files, actor,
        (attachments, committed) => saveReviewComments(input, actor, attachments, committed))
      return await success(comments)
    }
    if (query.has('cover')) {
      actor = await currentAccount(request)
      assertAnyModuleAccess(actor, ['cover', 'studio'])
      const coverOp = query.get('cover')
      const input = await bodyJson(request, 17 * 1024 * 1024)
      if (coverOp === 'codex') {
        activityAction = input.ratio === '3:4' ? 'cover.generate' : 'cover.adaptHorizontal'
        return await success(await saveCodexCover(input, actor))
      }
      if (coverOp === 'layout') {
        activityAction = 'cover.generate'
        return await success(await saveLayoutCover(input, actor))
      }
      if (coverOp === 'generate') {
        activityAction = 'cover.generate'
        return await success(await generateCover(input, actor.id, actor))
      }
      fail('不支持的封面保存类型', 400)
    }
    if (query.has('opsExpense')) {
      actor = await currentAccount(request)
      assertModuleAccess(actor, 'expenses')
      activityAction = 'ops.expense.add'
      return await success(opsResponse(actor, await addExpense(await bodyJson(request, 15 * 1024 * 1024), actor)))
    }
    if (query.has('feedbackSubmit')) {
      actor = await currentAccount(request)
      assertModuleAccess(actor, 'feedback')
      const input = await bodyJson(request, 58 * 1024 * 1024)
      activityAction = 'feedback.add'
      const result = await addFeedback(input, actor)
      activityTarget = result.item?.title || ''
      return await success(result)
    }
    if (query.has('hotChannels')) {
      actor = await currentAccount(request)
      assertModuleAccess(actor, 'hotboard')
      assertSuperAdmin(actor, '仅超级管理员可管理采集来源')
      const input = await bodyJson(request, 8192)
      activityAction = '更新榜单公开来源'
      if (input?.refresh === true) {
        await boardChannels.refresh(input.id, true)
        return await success({ ok: true })
      }
      return await success(await boardChannels.save(input))
    }
    if (query.has('hotMonitorSettings')) {
      actor = await currentAccount(request)
      assertModuleAccess(actor, 'hotboard')
      assertSuperAdmin(actor, '仅超级管理员可管理采集来源')
      const result = hotMonitor().save(await bodyJson(request, 1024 * 1024))
      activityAction = '更新榜单采集来源'
      return await success(result)
    }
    if (query.has('hotboardImport')) {
      actor = await currentAccount(request)
      assertModuleAccess(actor, 'hotboard')
      assertSuperAdmin(actor, '仅超级管理员可导入榜单')
      const payload = await bodyJson(request, 2 * 1024 * 1024)
      const result = await hotBoard.importSheet(payload?.text)
      activityAction = '导入热点榜单'
      activityTarget = result.count + ' 条记录'
      return await success(result)
    }
    if (query.has('analyticsImport') || query.has('analyticsPush')) {
      const pushKey = process.env.WORKBENCH_ANALYTICS_KEY?.trim() || process.env.WORKBENCH_IMPORT_KEY?.trim()
      const authorizedByKey = query.has('analyticsPush') && Boolean(pushKey) && equal(request.headers['x-workbench-analytics-key'], pushKey)
      actor = authorizedByKey ? null : await currentAccount(request)
      if (actor) assertModuleAccess(actor, 'analytics')
      const payload = await bodyJson(request, 12 * 1024 * 1024)
      let incoming = payload?.snapshot || payload
      if (typeof payload?.fileBase64 === 'string' && payload.fileBase64) {
        try {
          incoming = await parseAnalyticsBuffer(Buffer.from(payload.fileBase64, 'base64'), {
            fileName: string(payload.fileName, 240),
            defaultPlatform: string(payload.platform, 40),
            defaultAccountName: string(payload.accountName, 80),
          })
        } catch (err) {
          fail(err.message || '无法解析导入的数据文件', 400)
        }
      }
      const saved = await saveSnapshot(incoming, { mode: payload?.mode === 'replace' ? 'replace' : 'merge' })
      if (actor) {
        activityAction = '更新看板数据快照'
        activityTarget = string(payload?.fileName, 160) || `${saved.stats.accounts} 个账号 · ${saved.stats.contents} 条作品`
        return await success(saved)
      }
      return json(response, 200, saved)
    }
    if (query.has('analyticsLocalSync')) {
      actor = await currentAccount(request)
      assertModuleAccess(actor, 'analytics')
      if (cloud || !resolveEgoBrowserBin()) {
        fail('当前环境不支持直接唤起本机 Ego Lite，请在本机运行同步脚本或拖入后台导出表格', 400)
      }
      if (localAnalyticsSyncRunning) {
        fail('本机正在低频读取创作者后台数据，请等待当前读取完成后再试', 409)
      }
      const payload = await bodyJson(request, 64 * 1024)
      const selectedPlatforms = Array.isArray(payload?.platforms) ? payload.platforms : ['xhs', 'douyin', 'bilibili', 'channels']
      localAnalyticsSyncRunning = true
      try {
        const collected = await collectCreatorAnalyticsViaEgoLite({ platforms: selectedPlatforms })
        if (collected.snapshot.kind === 'backend') {
          const saved = await saveSnapshot(collected.snapshot, { mode: 'merge' })
          activityAction = '本机同步创作者后台数据'
          activityTarget = `${saved.stats.accounts} 个账号 · ${saved.stats.contents} 条作品`
          return await success({ ...saved, report: collected.report })
        }
        const current = await readSnapshot()
        return json(response, 200, { snapshot: current, report: collected.report, stats: null })
      } finally {
        localAnalyticsSyncRunning = false
      }
    }
    const body = await bodyJson(request, hasAutomationHeader(request) ? 12 * 1024 * 1024 : 256 * 1024)
    if (cloud && body?.action === 'workspace.initialize') {
      if (!equal(request.headers['x-workbench-import-key'],process.env.WORKBENCH_IMPORT_KEY)) fail('导入凭据无效',401)
      if (!body.data || !Array.isArray(body.data.projects) || !Array.isArray(body.data.stages) || !Array.isArray(body.data.members)) fail('导入数据格式无效')
      if ((await loadData()).exists) fail('工作台已有数据',409)
      await persist({ revision: 0, projects: body.data.projects, stages: body.data.stages, members: body.data.members })
      return json(response, 201, { projects:body.data.projects.length, stages:body.data.stages.length, members:body.data.members.length })
    }
    if (body?.action === 'topics.getWeeklyHotConfig') {
      if (hasAutomationHeader(request)) verifyAutomationKey(request)
      else {
        const user = await currentAccount(request)
        assertAnyModuleAccess(user, ['topics', 'monitor'])
      }
      return json(response, 200, { ok: true, config: await readWeeklyHotConfig() })
    }
    if (body?.action === 'hotMonitor.claim' || body?.action === 'hotMonitor.report') {
      verifyAutomationKey(request)
      if (body.input?.workerId !== 'macmini') fail('仅支持指定采集机', 403)
      const monitor = hotMonitor()
      return json(response, 200, body.action === 'hotMonitor.claim'
        ? { job: monitor.claim(body.input) } : monitor.report(body.input))
    }
    if (body?.action === 'ops.pollWorkerCommands' || body?.action === 'ops.reportWorkerCommand') {
      const rawContentLen = Number(request.headers['content-length'] || 0)
      if (rawContentLen > 1.5 * 1024 * 1024 || JSON.stringify(body).length > 1.5 * 1024 * 1024) {
        fail('远程控制指令回执数据超过安全上限', 413)
      }
      actor = verifyAutomationKey(request)
      const payload = body.input && typeof body.input === 'object' ? body.input : body
      if (body.action === 'ops.pollWorkerCommands') {
        const ac = new AbortController()
        if (request.socket?.destroyed || response.destroyed) {
          ac.abort()
        }
        const onDisconnect = () => {
          if (!response.writableEnded) ac.abort()
        }
        response.on('close', onDisconnect)
        try {
          const result = await pollWorkerCommands(payload, { signal: ac.signal })
          const lostBeforeSend = ac.signal.aborted || response.writableEnded || response.destroyed || request.socket?.destroyed
          if (lostBeforeSend) {
            if (result?.commands?.length) {
              await releaseClaimedControlCommands(result.commands.map(c => c.id)).catch(() => {})
            }
            return
          }
          return json(response, 200, result)
        } finally {
          response.off('close', onDisconnect)
        }
      }
      const result = await reportWorkerCommand(payload)
      return json(response, 200, result)
    }
    if (body?.action === 'ops.standbyHeartbeat') {
      actor = verifyAutomationKey(request)
      const payload = body.input && typeof body.input === 'object' ? body.input : body
      const result = await standbyWorkerHeartbeat(payload)
      return json(response, 200, result)
    }
    if (body?.action === 'ops.reportSpaceInspection') {
      actor = verifyAutomationKey(request)
      const payload = body.input && typeof body.input === 'object' ? body.input : body
      const result = await reportRemoteSpaceInspection(payload)
      activityAction = 'ops.reportSpaceInspection'
      activityTarget = result.run?.host ? `${result.run.host} · 空间与飞书巡检` : '空间与飞书巡检'
      return await success(result)
    }
    if (body?.action === 'ops.reportAgentDispatch') {
      const dispatchToken = String(request.headers['x-vf-dispatch-token'] || '').trim()
      const payload = body.input && typeof body.input === 'object' ? body.input : body
      let sessionActor = null
      if (!dispatchToken && !payload?.claimToken) {
        sessionActor = await currentAccount(request)
      }
      const result = await persistWrite(() => reportAgentDispatchResult(payload, { actor: sessionActor, dispatchToken }))
      if (sessionActor && hasModuleAccess(sessionActor, 'monitor')) {
        return json(response, 200, {
          ...result,
          monitor: await readOpsMonitor({ actorId: sessionActor.id, actor: sessionActor }),
        })
      }
      const { deviceNodes: _dropNodes, ...safeResult } = result || {}
      return json(response, 200, safeResult)
    }
    if (body?.action === 'ops.workerHeartbeat' || body?.action === 'ops.updateWorkerTask') {
      actor = verifyAutomationKey(request)
      const payload = body.input && typeof body.input === 'object' ? body.input : body
      if (body.action === 'ops.workerHeartbeat') {
        const result = await workerHeartbeat(payload)
        if (result.claimedTask) {
          activityAction = 'ops.workerClaim'
          activityTarget = result.claimedTask.title
          return await success(result)
        }
        return json(response, 200, result)
      }
      const result = await updateWorkerTask(payload)
      if (result.task?.status === 'succeeded' || result.task?.status === 'failed') {
        activityAction = 'ops.workerTaskDone'
        activityTarget = `${result.task.title} (${result.task.status})`
        return await success(result)
      }
      return json(response, 200, result)
    }
    if (
      body?.action === 'topics.importWeeklyHot' ||
      body?.action === 'topics.listPendingEnrichment' ||
      body?.action === 'topics.applyBatchEnrichment' ||
      body?.action === 'topics.healCovers' ||
      body?.action === 'topics.prepareWeeklySummaryContext' ||
      body?.action === 'topics.saveWeeklySummary' ||
      body?.action === 'ops.reportJobRun'
    ) {
      actor = verifyAutomationKey(request)
      const payload = body.input && typeof body.input === 'object' ? body.input : body
      if (body.action === 'topics.listPendingEnrichment') {
        return json(response, 200, await listPendingTopicEnrichments(payload))
      }
      if (body.action === 'topics.healCovers') {
        return json(response, 200, await healTopicCoversAndPreviews(payload))
      }
      if (body.action === 'topics.prepareWeeklySummaryContext') {
        return json(response, 200, await prepareWeeklySummaryContext(payload))
      }
      activityAction = body.action
      if (body.action === 'topics.saveWeeklySummary') {
        const result = await saveWeeklyTopicSummary(payload)
        activityTarget = `${result.summary?.weekLabel || ''} · 生成 ${result.summary?.proposals?.length || 0} 个选题提案`
        return await success(result)
      }
      if (body.action === 'topics.applyBatchEnrichment') {
        const result = await applyBatchTopicEnrichments(payload)
        activityTarget = `AI 补全 ${result.updated} 条（标题 ${result.titlesUpdated} · 总结 ${result.summariesUpdated} · 封面 ${result.coversSaved}）`
        return await success(result)
      }
      if (body.action === 'topics.importWeeklyHot') {
        const result = await importWeeklyHot(payload)
        // 保留采集批次里尚未过参考库条件的记录，热榜写入失败不影响原任务的回执。
        await hotBoard.capture(payload.items).catch(error => console.warn('热榜同步关键词结果失败', error.message))
        activityTarget = `新增 ${result.added} 条 · 去重 ${result.duplicates} 条`
        return await success(result)
      }
      const result = await reportJobRun(payload)
      activityTarget = `${result.runId} (${result.status})`
      return await success(result)
    }
    if (!body || typeof body.input !== 'object' || !body.input) fail('缺少需保存的数据')
    if (body.action === 'account.register' || body.action === 'account.signIn') {
      actor = await signInAccount(body.input, response, body.action === 'account.register', request)
      const registration = writes.then(async () => {
        const { data, etag } = await loadData(true)
        if (!data.members.some(member => member.id === actor.id)) {
          data.members.push({ id: actor.id, username: actor.username, name: actor.name, accountId: actor.id })
          data.revision++
          await persist(data, etag)
        }
      })
      writes = registration.catch(() => {})
      await registration
      activityAction = body.action
      return await success({ user: actor })
    }
    const requestOrigin = () => process.env.WORKBENCH_ORIGIN?.trim() || `${request.headers['x-forwarded-proto'] || 'http'}://${request.headers.host || '127.0.0.1:4173'}`
    if (body.action === 'orca.readReview' || body.action === 'orca.proposeComment') {
      const tokenEntry = await verifyReviewTaskToken(request)
      actor = tokenEntry.actor
      assertAnyModuleAccess(actor, ['review', 'studio', 'tasks'])
      activityAction = body.action
      const { data } = await loadData()
      const result = body.action === 'orca.readReview'
        ? await readScopedReview({ data, tokenEntry, input: body.input })
        : await proposeScopedComment({ data, tokenEntry, input: body.input, origin: requestOrigin() })
      activityTarget = [result.project?.name || result.proposal?.projectName, result.stage?.kind || result.proposal?.stageKind].filter(Boolean).join(' / ')
      return await success(result)
    }
    const mutateData = async change => {
      let syncTitle
      const op = writes.then(async () => {
        const { data, etag } = await loadData(true)
        if (change.action === 'studio.delivery') {
          assertModuleAccess(actor, 'studio')
          const input = change.input
          const project = findStudioProject(data, input.projectId)
          if (typeof input.deliveryId !== 'string' || !/^[a-zA-Z0-9._:-]{1,120}$/.test(input.deliveryId)) {
            fail('请填写有效的成果编号')
          }
          const previousCount = project.workflow?.returns?.length || 0
          const delivery = appendProductionReturn(project, {
            id: `agent:${actor.id}:${input.deliveryId}`, stepKey: input.stepKey,
            title: input.title, summary: input.summary, link: input.link, actorName: actor.name,
          })
          const duplicate = project.workflow.returns.length === previousCount
          if (!duplicate) {
            data.revision++
            await persist(data, etag)
          }
          return { delivery, duplicate }
        }
        syncTitle = watchTitle(data, data.projects.find(p => p.id === change.input.projectId))
        const updated = changeData(data, { ...change, revision: data.revision }, actor)
        await persist(updated, etag)
        return updated
      })
      writes = op.catch(() => {})
      const result = await op
      await syncTitle?.(result)
      return result
    }
    const agentSaveReviewComments = async (commentInput, agentActor) => {
      const { data } = await loadData()
      const res = await proposeAgentComment({
        data,
        actor: agentActor || actor,
        input: commentInput,
        origin: requestOrigin(),
      })
      return { items: res.pendingItems, proposal: res.proposal, pendingConfirmation: true }
    }
    const agentUpdateCommentStatus = (statusInput, agentActor) => saveReviewComments(statusInput, agentActor || actor)
    const agentCommitLocalVideo = async ({ stageId, filePath, replaceVideoId }, uploadActor) => {
      let syncTitle
      const staged = await stageLocalVideoFileForCommit(stageId, filePath)
      const op = writes.then(async () => {
        const { data, etag } = await loadData(true)
        const stage = data.stages.find(item => item.id === stageId)
        if (!stage) fail('找不到指定的审片阶段', 404)
        syncTitle = watchTitle(data, data.projects.find(p => p.id === stage.projectId))
        const change = await commitVideo(data, {
          stageId,
          videoId: staged.videoId,
          name: staged.name,
          size: staged.size,
          replaceVideoId,
        }, uploadActor || actor)
        if (change) {
          const committed = stage.videos.find(item => item.id === staged.videoId)
          if (committed) committed.uploadedBy = uploadActor || actor
          data.revision++
          await persist(data, etag)
          if (change.replaced) await removeVideoFiles(stage.id, change.replaced)
          if (!cloud && committed) {
            const targetStageId = stage.id
            const targetVideo = { ...committed }
            void enqueueLocalPlayback(targetStageId, targetVideo, result =>
              persistPlaybackResult(targetStageId, targetVideo.id, result)
            ).catch(() => {})
            void enqueueVideoTranscript(targetStageId, targetVideo).catch(() => {})
          }
        }
        const committedVideo = stage.videos.find(item => item.id === staged.videoId)
        return {
          data,
          video: committedVideo,
          replaced: change ? change.replaced : null,
        }
      })
      writes = op.catch(() => {})
      const result = await op
      await syncTitle?.(result.data)
      return result
    }
    if (body.action === 'agent.tool') {
      const scoped = resolveScopedToken(request)
      actor = scoped?.actor?.id ? await getActiveAccountById(scoped.actor.id, true) : await currentAccount(request)
      activityAction = 'agent.tool'
      activityTarget = typeof body.input.name === 'string' ? body.input.name : ''
      if (activityTarget === 'list_traffic_tags') activityTarget = '查询流量标签'
      return await success(await executeWorkbenchTool(body.input.name, body.input.args || {}, {
        actor, loadData, mutateData,
        saveReviewComments: agentSaveReviewComments,
        updateReviewCommentStatus: agentUpdateCommentStatus,
        commitLocalReviewVideo: agentCommitLocalVideo,
        origin: requestOrigin(),
        proposeOnly: Boolean(body.input.proposeOnly),
      }))
    }
    actor = await currentAccount(request)
    activityAction = body.action
    activityTarget = [body.input.name, body.input.projectId, body.input.stageId, body.id, body.input.url, body.input.key].find(value => typeof value === 'string') || ''
    if (typeof body.action === 'string' && body.action.startsWith('wechat.')) {
      // 只认登录会话解析的超级管理员标志，不能使用客户端传来的角色或运维权限。
      const authorize = account => {
        if (account?.isSuperAdmin !== true) fail('仅超级管理员可读取或保存微信商务线索', 403)
        if (account.id !== actor.id) fail('登录账号已变更，请重新登录', 403)
      }
      authorize(actor)
      const actorId = actor.id
      if (body.action === 'wechat.authorize') return json(response, 200, { ok:true, actorId })
      if (body.action === 'wechat.saved') return json(response, 200, { actorId, saved:await readSavedWechat(actor) })
      if (body.input.actorId !== actorId) fail('登录账号已变更，请刷新后重试', 403)
      if (body.action === 'wechat.scan') {
        const result = await scanLocalWechat(request)
        authorize(await currentAccount(request))
        return json(response, 200, { ok:true, ...result })
      }
      if (body.action === 'wechat.apply') {
        const result = await persistWrite(async () => {
          authorize(await currentAccount(request))
          return saveWechat({ actor, input:body.input, loadData, blobPath, changeData })
        })
        return json(response, 200, result)
      }
      fail('找不到该操作', 404)
    }
    if (body.action === 'cooperation.preview' || body.action === 'cooperation.apply') {
      assertAnyModuleAccess(actor, ['timeline', 'overview', 'studio'])
      const { input } = body
      if (body.action === 'cooperation.preview') {
        const { data } = await loadData()
        const project = findStudioProject(data, input.projectId)
        const deal = project.dealId ? await findDealById(project.dealId) : null
        const stages = data.stages.filter(s => s.projectId === project.id)
        return json(response, 200, await cooperationPreview(project, stages, deal))
      }
      const target = await persistWrite(async () => {
        const { data, etag } = await loadData(true)
        const project = findStudioProject(data, input.projectId)
        const deal = project.dealId ? await findDealById(project.dealId) : null
        const oldRevision = data.revision
        applyCooperation(data, input, deal, actor, changeData)
        if (data.revision !== oldRevision) await persist(data, etag)
        return project
      })
      activityTarget = target.name
      const warnings = []
      if (target.dealId && isProjectFinished(target)) {
        await syncDealFromProject(target.dealId, { completed:true }, actor).catch(() => warnings.push('关联商单未同步'))
      }
      const warning = await updateBoundTitle(target, loadData, findDealById)
      if (warning) warnings.push(warning)
      return await success({ warnings })
    }
    if (body.action === 'agent.save') return await success(await saveAgentConfig(actor, body.input))
    if (body.action === 'agent.delete') return await success(await deleteAgentConfig(actor, body.input.id))
    if (body.action === 'agent.setDefault') return await success(await setDefaultAgent(actor, body.input.id))
    if (body.action === 'agent.clear') return await success(await clearAgentRuns(actor, body.input))
    if (body.action === 'agent.test') return await success(await testAgentConnection(actor, body.input.id))
    if (body.action === 'agent.chat') {
      const origin = process.env.WORKBENCH_ORIGIN?.trim() || `${request.headers['x-forwarded-proto'] || 'http'}://${request.headers.host || '127.0.0.1:4173'}`
      return await success(await chatWithAgent({
        actor, input: body.input, origin, loadData, mutateData,
        saveReviewComments: agentSaveReviewComments,
        updateReviewCommentStatus: agentUpdateCommentStatus,
        commitLocalReviewVideo: agentCommitLocalVideo,
      }))
    }
    if (body.action === 'agent.recordRun') {
      if (body.input.actorId && body.input.actorId !== actor.id) fail('登录账号已变更', 409)
      return await success(await recordLocalAgentRun(actor, body.input))
    }
    if (body.action === 'agent.decideAction') {
      return await success(await decideAgentAction({
        actor, input: body.input, loadData, mutateData, saveReviewComments,
        updateReviewCommentStatus: agentUpdateCommentStatus,
        commitLocalReviewVideo: agentCommitLocalVideo,
        origin: requestOrigin(),
      }))
    }
    if (body.action === 'account.signOut') {
      await signOutAccount(request, response)
      return await success({ ok: true })
    }
    if (body.action === 'account.createInvite') {
      return await success(await createInviteCode(actor, body.input))
    }
    if (body.action === 'account.revokeInvite') {
      const revoked = await revokeInviteCode(actor, body.input)
      activityTarget = revoked.inviteId
      return await success(revoked)
    }
    if (body.action === 'account.updateProfile') {
      const updated = await updateAccountProfile(actor, body.input)
      if (updated.nameChanged) {
        const syncName = writes.then(async () => {
          const { data, etag } = await loadData(true)
          const targetMember = data.members.find(m => m.id === actor.id)
          if (targetMember && targetMember.name !== updated.user.name) {
            targetMember.name = updated.user.name
            data.revision++
            await persist(data, etag)
          }
        })
        writes = syncName.catch(() => {})
        await syncName
      }
      actor = updated.user
      activityTarget = updated.user.name
      return await success({ user: updated.user })
    }
    if (body.action === 'account.saveRole') {
      const saved = await saveRoleConfig(actor, body.input)
      activityTarget = saved.role?.name || ''
      return await success(saved)
    }
    if (body.action === 'account.deleteRole') {
      const deleted = await deleteRoleConfig(actor, body.input)
      activityTarget = deleted.deletedRoleName || body.input?.id || ''
      return await success(deleted)
    }
    if (body.action === 'account.assignRole') {
      const assigned = await assignMemberRole(actor, body.input)
      activityTarget = `${assigned.member?.name || ''} -> ${assigned.member?.roleName || ''}`
      return await success(assigned)
    }
    if (body.action === 'account.setAccess') {
      const updated = await setMemberAccess(actor, body.input)
      activityTarget = updated.member.name
      if (typeof body.input.disabled === 'boolean' && updated.member?.id) {
        const syncAccess = writes.then(async () => {
          const { data, etag } = await loadData(true)
          const targetMember = data.members.find(m => m.id === updated.member.id)
          if (targetMember) {
            if (updated.member.disabled) targetMember.disabled = true
            else delete targetMember.disabled
            data.revision++
            await persist(data, etag)
          }
        })
        writes = syncAccess.catch(() => {})
        await syncAccess
      }
      return await success(updated)
    }
    if (body.action === 'orca.issueReviewToken') {
      assertAnyModuleAccess(actor, ['review', 'studio', 'tasks'])
      const { data } = await loadData()
      const issued = await issueReviewTaskToken({
        data,
        actor,
        sessionTokenHash: tokenHashFromRequest(request),
        input: body.input,
        origin: requestOrigin(),
      })
      activityTarget = `${issued.bundle.project.name} / ${issued.bundle.stage.kind} / 第${issued.bundle.video.version}版`
      return await success(issued)
    }
    if (body.action === 'orca.revokeReviewToken') {
      assertAnyModuleAccess(actor, ['review', 'studio', 'tasks'])
      return await success(await revokeReviewTaskToken({ actor, input: body.input }))
    }
    if (body.action === 'review.issueCsvToken') {
      assertAnyModuleAccess(actor, ['review', 'studio', 'tasks'])
      const { data } = await loadData()
      await exportCommentsCsv(data, body.input.stageId, body.input.videoId, body.input.filter || 'all')
      return await success({ token: issueCsvToken(actor.id, body.input.stageId, body.input.videoId) })
    }
    if (body.action === 'orca.decideProposal') {
      assertAnyModuleAccess(actor, ['review', 'studio', 'tasks'])
      const { data } = await loadData()
      const decided = await decideReviewProposal({ data, actor, input: body.input, saveReviewComments })
      const st = data.stages.find(item => item.id === body.input.stageId)
      const proj = data.projects.find(item => item.id === st?.projectId)
      activityTarget = [proj?.name, st?.kind].filter(Boolean).join(' / ')
      return await success(decided)
    }
    if (body.action === 'deals.save') {
      assertAnyModuleAccess(actor, ['overview', 'studio', 'timeline'])
      const { data } = await loadData()
      const result = await saveDeal(body.input, actor, data.members)
      let workspace
      let changedStatus
      if (body.input.syncProjectEnd && result.deal?.projectId) {
        const syncOp = writes.then(async () => {
          const loaded = await loadData(true)
          const proj = loaded.data.projects.find(p => p.id === result.deal.projectId)
          if (!proj) return null
          proj.end = result.deal.deliveryDate || ''
          proj.endPeriod = result.deal.deliveryPeriod || 'pm'
          proj.endTime = proj.end ? shiftClock(proj.endTime, proj.endPeriod) : ''
          if (proj.end && proj.status === '未排期') {
            proj.status = '已排期'
            changedStatus = proj
          }
          proj.updatedAt = new Date().toISOString()
          loaded.data.revision++
          await persist(loaded.data, loaded.etag)
          return loaded.data
        })
        writes = syncOp.catch(() => {})
        const syncedData = await syncOp
        if (syncedData) workspace = workspaceView(syncedData, actor)
        if (changedStatus?.syncTitleLink) result.titleWarning = await updateBoundTitle(changedStatus, loadData, findDealById)
      }
      activityTarget = result.deal?.client || ''
      return await success(workspace ? { ...result, workspace } : result)
    }
    if (body.action === 'deals.delete') {
      assertAnyModuleAccess(actor, ['overview', 'studio', 'timeline'])
      const result = await deleteDeal(body.input, actor)
      let workspace
      const cleanOp = writes.then(async () => {
        const loaded = await loadData(true)
        let changed = false
        const now = new Date().toISOString()
        for (const proj of loaded.data.projects) {
          if (proj.dealId === result.deletedId || (result.linkedProjectId && proj.id === result.linkedProjectId && proj.dealId === result.deletedId)) {
            delete proj.dealId
            proj.updatedAt = now
            changed = true
          }
        }
        if (!changed) return null
        loaded.data.revision++
        await persist(loaded.data, loaded.etag)
        return loaded.data
      })
      writes = cleanOp.catch(() => {})
      const cleanedData = await cleanOp
      if (cleanedData) workspace = workspaceView(cleanedData, actor)
      return await success(workspace ? { ...result, workspace } : result)
    }
    if (body.action === 'topic.promote') {
      assertModuleAccess(actor, 'topics')
      const topic = await findTopicById(body.input.topicId)
      if (!topic) fail('找不到这条选题', 404)
      let created = false
      let targetProject = null
      let updatedTopics = null
      const hasMeetingNote = typeof body.input.meetingNote === 'string'
      const resolvedNote = hasMeetingNote ? string(body.input.meetingNote, 2000) : (topic.meetingNote || '')
      const manualRec = (topic.recommendations || []).find(r => r && r.sourceType !== 'browser-favorite' && r.sourceType !== 'weekly-hot')?.text
        || topic.recommendations?.[0]?.text || ''
      const buildTopicSummary = () => [
        topic.title ? `定题来源：${topic.title}` : '',
        topic.description ? `选题描述：${topic.description}` : '',
        topic.url ? `参考链接：${topic.url.split('?xsec_token=')[0]}` : '',
        topic.angle ? `切入角度：${topic.angle}` : '',
        resolvedNote ? `定题结论：${resolvedNote}` : '',
        manualRec && manualRec !== topic.description ? `推荐理由：${manualRec}` : '',
      ].filter(Boolean).join('\n')

      const promoteOp = writes.then(async () => {
        const { data, etag } = await loadData(true)
        const existingId = string(body.input.existingProjectId, 80)
        const promoteKey = string(body.input.promoteKey, 80)
        const allowMultiple = Boolean(body.input.allowMultiple)
        const duplicateByKey = promoteKey ? data.projects.find(p => p.promoteKey === promoteKey) : null
        const existing = existingId
          ? findStudioProject(data, existingId)
          : duplicateByKey || (!allowMultiple
            ? data.projects.find(p =>
              p.sourceTopicId === topic.id ||
              p.sourceTopicIds?.includes(topic.id) ||
              topic.promotedProjectIds?.includes(p.id) ||
              (topic.promotedProjectId && p.id === topic.promotedProjectId)
            )
            : null)
        if (existing) {
          targetProject = existing
          if (!existing.sourceTopicId) existing.sourceTopicId = topic.id
          existing.sourceTopicIds = [...new Set([...(existing.sourceTopicIds || []), existing.sourceTopicId, topic.id].filter(Boolean))]
          if (body.input.dealId && !existing.dealId) existing.dealId = string(body.input.dealId, 80)
          if (existingId) {
            const summary = buildTopicSummary()
            const prevStep = existing.workflow?.steps?.topic
            const prevText = prevStep?.text?.trim() || ''
            const nextText = !prevText ? summary : (prevText.includes(summary) ? prevText : `${prevText}\n\n---\n${summary}`)
            const nextLinks = [...new Set([...(prevStep?.links || []), prevStep?.link, topic.url].filter(Boolean))]
            saveStudioStep(data, existing, {
              key: 'topic',
              ownerId: existing.ownerId || prevStep?.ownerId || actor.id,
              text: nextText,
              link: prevStep?.link || topic.url || '',
              ...(nextLinks.length ? { links: nextLinks } : {}),
              adopted: true,
              confirm: true,
            }, checkedLink, { topics: [topic] }, actor.name)
            const topicStage = data.stages.find(s => s.projectId === existing.id && s.kind === '选题')
            if (topicStage && topicStage.status === '未开始') topicStage.status = '已完成'
          }
        } else {
          created = true
          const dates = dateFields(body.input)
          const { end } = dates
          const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(body.input.month) ? body.input.month : (end || todayDate()).slice(0, 7)
          const projectCats = Array.isArray(body.input.categories)
            ? [...new Set(body.input.categories.filter(c => categories.includes(c)))]
            : (categories.includes(body.input.category) ? [body.input.category] : [])
          if (body.input.requireCategories && !projectCats.length) fail('请至少选择一个项目类型')
          const finalCats = projectCats.length ? projectCats : [categories[0]]
          const explicitOwners = Array.isArray(body.input.ownerIds) || Object.hasOwn(body.input, 'ownerId')
          const rawOwners = ownerIds(data, body.input)
          const finalOwners = explicitOwners ? rawOwners : (rawOwners.length ? rawOwners : [actor.id])
          const projectName = string(body.input.name) || string(topic.title) || string(topic.description, 60) || string(manualRec, 60) || '新立项视频'
          const projectId = randomUUID()
          const reasonSummary = buildTopicSummary()
          targetProject = {
            id: projectId,
            createdById: actor.id,
            ...(promoteKey ? { promoteKey } : {}),
            name: projectName,
            month,
            category: finalCats[0],
            categories: finalCats,
            status: end ? '已排期' : '未排期',
            ownerId: finalOwners[0] || '',
            ownerIds: finalOwners,
            reviewerId: ownerId(data, body.input.reviewerId),
            sourceTopicId: topic.id,
            sourceTopicIds: [topic.id],
            ...(body.input.dealId ? { dealId: string(body.input.dealId, 80) } : {}),
            ...dates,
            platforms: Array.isArray(body.input.platforms) ? [...new Set(body.input.platforms.map(p => string(p, 45)).filter(Boolean))] : [],
            link: checkedLink(body.input.link),
            note: string(body.input.note, 6000),
          }
          data.projects.push(targetProject)
          data.stages.push(...kinds.map(kind => ({
            id: randomUUID(), projectId, kind, name: kind,
            status: kind === '选题' ? '已完成' : '未开始',
            start: '', end: '', ownerId: targetProject.ownerId, reviewerId: targetProject.reviewerId || '', link: '', reviewUrl: '',
          })))
          saveStudioStep(data, targetProject, {
            key: 'topic',
            ownerId: targetProject.ownerId,
            text: reasonSummary,
            link: topic.url || '',
            adopted: true,
            confirm: true,
          }, checkedLink, { topics: [topic] }, actor.name)
        }
        const promoted = await markTopicPromoted(topic.id, targetProject.id, resolvedNote, actor, { hasMeetingNote })
        try {
          data.revision++
          await persist(data, etag)
        } catch (err) {
          await promoted.rollback().catch(() => {})
          throw err
        }
        updatedTopics = { revision: promoted.revision, items: promoted.items, topic: promoted.topic }
        return data
      })
      writes = promoteOp.catch(() => {})
      const updatedData = await promoteOp
      if (body.input.dealId) await linkDealToProject(body.input.dealId, targetProject.id, actor, isProjectFinished(targetProject))
      activityTarget = targetProject.name
      return await success({
        created,
        projectId: targetProject.id,
        project: targetProject,
        workspace: workspaceView(updatedData, actor),
        topics: updatedTopics,
      })
    }
    if (body.action === 'deals.promote') {
      assertAnyModuleAccess(actor, ['overview', 'studio', 'timeline'])
      const deal = await findDealById(body.input.dealId)
      if (!deal) fail('找不到这条商单', 404)
      if (deal.status === '已终止') fail('已终止的商单不能直接立项，请先调整商单状态', 422)
      const allDeals = await readDeals()
      let created = false
      let targetProject = null
      const dealPromoteOp = writes.then(async () => {
        const { data, etag } = await loadData(true)
        const now = new Date().toISOString()
        const existingId = string(body.input.existingProjectId, 80)
        const existing = existingId
          ? findStudioProject(data, existingId)
          : data.projects.find(p => p.dealId === deal.id || (deal.projectId && p.id === deal.projectId))
        if (existing) {
          const otherDeal = allDeals.items.find(d => d.id !== deal.id && d.projectId === existing.id)
          if ((existing.dealId && existing.dealId !== deal.id) || otherDeal) {
            fail(`该项目已绑定商单「${otherDeal?.client || '其他商单'}」，商单与项目为一对一关联`, 409)
          }
          targetProject = existing
          existing.dealId = deal.id
          existing.updatedAt = now
          const incomingBriefText = [
            `客户：${deal.client}`,
            deal.brief ? `需求与卖点：${deal.brief}` : '',
            deal.proposal ? `提案结论：${deal.proposal}` : '',
            deal.feedback ? `客户反馈：${deal.feedback}` : '',
          ].filter(Boolean).join('\n')
          const existingBrief = existing.workflow?.steps?.brief
          const hasExistingBrief = Boolean(existingBrief?.text?.trim() || existingBrief?.link?.trim())
          const briefMode = body.input.briefMode || (hasExistingBrief ? 'merge' : 'replace')
          if ((deal.brief || deal.briefLink) && briefMode !== 'keep') {
            const nextText = briefMode === 'merge' && existingBrief?.text?.trim()
              ? [existingBrief.text.trim(), incomingBriefText].filter(Boolean).join('\n\n')
              : incomingBriefText
            const nextLink = briefMode === 'merge'
              ? (existingBrief?.link || deal.briefLink || '')
              : (deal.briefLink || existingBrief?.link || '')
            saveStudioStep(data, existing, {
              key: 'brief',
              ownerId: existingBrief?.ownerId || '',
              text: nextText,
              link: nextLink,
            }, checkedLink, null, actor.name)
          }
        } else {
          created = true
          const hasEndInput = Object.hasOwn(body.input, 'end')
          const dates = dateFields({
            ...body.input,
            end: hasEndInput ? body.input.end : deal.deliveryDate,
            endPeriod: body.input.endPeriod || deal.deliveryPeriod,
          })
          const { start, end, startPeriod, endPeriod } = dates
          const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(body.input.month) ? body.input.month : (end || start || todayDate()).slice(0, 7)
          const projectCats = Array.isArray(body.input.categories)
            ? [...new Set(body.input.categories.filter(c => categories.includes(c)))]
            : (categories.includes(body.input.category) ? [body.input.category] : [])
          const finalCats = projectCats.length ? projectCats : [categories[0]]
          const hasOwnerInput = Object.hasOwn(body.input, 'ownerIds') || Object.hasOwn(body.input, 'ownerId')
          const finalOwners = hasOwnerInput
            ? ownerIds(data, body.input)
            : (deal.ownerId ? ownerIds(data, { ownerId: deal.ownerId }, [deal.ownerId]) : [actor.id])
          if (body.input.checkScheduleImpact && !body.input.confirmScheduleImpact && (start || end)) {
            const impact = analyzeScheduleImpact(data, '', end, endPeriod, finalOwners, start, startPeriod)
            if (impact.requiresConfirm) {
              throw Object.assign(new Error('立项排期存在负责人时间冲突，请核对后再确认立项'), {
                status: 409,
                code: 'SCHEDULE_IMPACT_CONFIRM_REQUIRED',
                scheduleImpact: impact,
              })
            }
          }
          const projectName = string(body.input.name) || deal.title || `${deal.client}商单项目`
          const projectId = randomUUID()
          const sourceTopicId = string(body.input.topicId || deal.topicIds?.[0] || '', 80)
          targetProject = {
            id: projectId,
            createdById: actor.id,
            updatedAt: now,
            name: projectName,
            month,
            category: finalCats[0],
            categories: finalCats,
            status: (end || start) ? '已排期' : '未排期',
            ownerId: finalOwners[0] || '',
            ownerIds: finalOwners,
            reviewerId: ownerId(data, body.input.reviewerId),
            dealId: deal.id,
            ...(sourceTopicId ? { sourceTopicId } : {}),
            ...dates,
            platforms: Array.isArray(body.input.platforms) ? [...new Set(body.input.platforms.map(p => string(p, 45)).filter(Boolean))] : [],
            // A2: Client briefLink stays strictly inside the brief reference step, never auto-assigned as internal writing project.link.
            link: checkedLink(body.input.link),
            note: string(body.input.note || `客户：${deal.client}${deal.contact ? ' · 对接人：' + deal.contact : ''}`, 6000),
          }
          data.projects.push(targetProject)
          data.stages.push(...defaultStageKinds.map(kind => ({
            id: randomUUID(), projectId, kind, name: kind, status: '未开始',
            start: '', end: '', ownerId: '', reviewerId: '', link: '', reviewUrl: '', updatedAt: now,
          })))
          saveStudioStep(data, targetProject, {
            key: 'brief',
            ownerId: '',
            text: [
              `客户：${deal.client}`,
              deal.brief ? `需求与卖点：${deal.brief}` : '',
              deal.proposal ? `提案结论：${deal.proposal}` : '',
              deal.feedback ? `客户反馈：${deal.feedback}` : '',
            ].filter(Boolean).join('\n'),
            link: deal.briefLink || '',
          }, checkedLink, null, actor.name)
        }
        data.revision++
        await persist(data, etag)
        return data
      })
      writes = dealPromoteOp.catch(() => {})
      const updatedData = await dealPromoteOp
      const updatedDeals = await linkDealToProject(deal.id, targetProject.id, actor, isProjectFinished(targetProject))
      if (targetProject.sourceTopicId) {
        await markTopicPromoted(targetProject.sourceTopicId, targetProject.id, deal.proposal || '', actor, { preserveExistingNote: true }).catch(() => {})
      }
      activityTarget = `${deal.client} → ${targetProject.name}`
      return await success({
        created,
        projectId: targetProject.id,
        project: targetProject,
        workspace: workspaceView(updatedData, actor),
        deals: updatedDeals,
      })
    }
    if (body.action === 'activity.visit') {
      activityTarget = visitTarget(body.input.route)
      return await success({ ok: true })
    }
    if (body.action === 'ops.expense.status') {
      assertModuleAccess(actor, 'expenses')
      assertOpsManager(actor)
      return await success(opsResponse(actor, await updateExpenseStatus(body.input, actor)))
    }
    if (body.action === 'ops.expense.delete') {
      assertModuleAccess(actor, 'expenses')
      assertOpsManager(actor)
      return await success(opsResponse(actor, await deleteExpense(body.input)))
    }
    if (body.action === 'ops.attendance.add') {
      assertModuleAccess(actor, 'attendance')
      return await success(opsResponse(actor, await addAttendance(body.input, actor)))
    }
    if (body.action === 'ops.attendance.status') {
      assertModuleAccess(actor, 'attendance')
      assertOpsManager(actor)
      return await success(opsResponse(actor, await updateAttendanceStatus(body.input, actor)))
    }
    if (body.action === 'ops.attendance.delete') {
      assertModuleAccess(actor, 'attendance')
      assertOpsManager(actor)
      return await success(opsResponse(actor, await deleteAttendance(body.input)))
    }
    if (body.action === 'feedback.reply') {
      assertModuleAccess(actor, 'feedback')
      const result = await replyFeedback(body.input, actor)
      activityTarget = result.item?.title || ''
      return await success(result)
    }
    if (body.action === 'feedback.status') {
      assertModuleAccess(actor, 'feedback')
      const result = await updateFeedbackStatus(body.input, actor)
      activityTarget = `${result.item?.title || ''} -> ${body.input?.status || ''}`
      return await success(result)
    }
    if (body.action === 'feedback.delete') {
      assertModuleAccess(actor, 'feedback')
      const result = await deleteFeedback(body.input, actor)
      activityTarget = body.input?.title || body.input?.id || ''
      return await success(result)
    }
    if (body.action === 'ops.acknowledgeErrors') {
      assertModuleAccess(actor, 'monitor')
      activityTarget = body.input.all ? '全部未处理报错' : (typeof body.input.runId === 'string' ? body.input.runId : '')
      return await success(await acknowledgeOpsErrors(body.input, actor))
    }
    if (body.action === 'ops.enqueueTask') {
      const rawInput = body.input && typeof body.input === 'object' ? body.input : null
      const isYoutubeFavoritesSyncInput = Boolean(
        rawInput &&
        rawInput.kind === 'youtube_favorites' &&
        (rawInput.ruleMode === undefined || rawInput.ruleMode === 'favorites') &&
        !rawInput.ruleId &&
        !rawInput.targets &&
        !rawInput.keywords &&
        !rawInput.thresholds &&
        !rawInput.aiCuration &&
        !rawInput.prioritize &&
        !rawInput.triggerSource &&
        (
          rawInput.platforms === undefined ||
          (Array.isArray(rawInput.platforms) &&
            rawInput.platforms.length === 1 &&
            String(rawInput.platforms[0] || '').trim().toLowerCase() === 'youtube')
        )
      )
      if (!hasModuleAccess(actor, 'monitor') && isYoutubeFavoritesSyncInput) {
        assertModuleAccess(actor, 'topics')
        const result = await enqueueWorkerTask({
          kind: 'youtube_favorites',
          ruleMode: 'favorites',
          platforms: ['youtube'],
          title: 'YouTube 点赞与稍后观看同步',
          overseas: { skipThemeFilter: Boolean(rawInput.overseas?.skipThemeFilter) },
        }, actor)
        activityTarget = result.task?.title || 'YouTube 点赞与稍后观看同步'
        const { monitor: _dropMonitor, ...safeResult } = result || {}
        return await success(safeResult)
      }
      assertModuleAccess(actor, 'monitor')
      const result = await enqueueWorkerTask(body.input, actor)
      activityTarget = result.task?.title || '抓取队列任务'
      return await success(result)
    }
    if (body.action === 'ops.manageQueue') {
      assertModuleAccess(actor, 'monitor')
      activityTarget = `${body.input.operation || ''}${body.input.taskId ? ' · ' + body.input.taskId : ''}`
      return await success(await manageWorkerQueue(body.input, actor))
    }
    if (body.action === 'ops.sendWorkerCommand') {
      assertModuleAccess(actor, 'monitor')
      const result = await sendWorkerCommand(body.input, actor)
      activityTarget = result.command?.title || body.input.command || ''
      return await success(result)
    }
    if (body.action === 'ops.clearQrSnapshot') {
      assertModuleAccess(actor, 'monitor')
      activityTarget = [body.input?.platform, body.input?.slot].filter(Boolean).join(':') || (body.input?.all ? 'all' : '')
      return await success(await clearQrSnapshot(body.input, actor))
    }
    if (body.action === 'ops.clientDeviceHeartbeat') {
      const result = await clientDeviceHeartbeat(body.input, actor)
      return json(response, 200, result)
    }
    if (body.action === 'ops.updateDeviceConfig') {
      const result = await updateDeviceConfig(body.input, actor)
      notifyWorkerTogglesUpdated()
      activityTarget = result.targetId || '设备后台开关'
      if (hasModuleAccess(actor, 'monitor')) {
        return await success({
          ...result,
          monitor: await readOpsMonitor({ actorId: actor.id, actor }),
        })
      }
      const { deviceNodes: _dropNodes, ...safeResult } = result || {}
      return await success(safeResult)
    }
    if (body.action === 'ops.createAgentDispatch') {
      const result = await createAgentDispatch(body.input, actor)
      activityTarget = `${result.dispatch?.targetDeviceName || result.dispatch?.targetOwnerName || '团队电脑'} · ${result.dispatch?.title || ''}`
      if (hasModuleAccess(actor, 'monitor')) {
        return await success({
          ...result,
          monitor: await readOpsMonitor({ actorId: actor.id, actor }),
        })
      }
      const { deviceNodes: _dropNodes, ...safeResult } = result || {}
      return await success(safeResult)
    }
    if (body.action === 'ops.claimAgentDispatch') {
      const result = await claimAgentDispatch(body.input, actor)
      activityTarget = result.dispatch?.title || '接单执行'
      if (hasModuleAccess(actor, 'monitor')) {
        return await success({
          ...result,
          monitor: await readOpsMonitor({ actorId: actor.id, actor }),
        })
      }
      const { deviceNodes: _dropNodes, ...safeResult } = result || {}
      return await success(safeResult)
    }
    if (body.action === 'ops.cancelAgentDispatch') {
      const result = await cancelOrRejectAgentDispatch(body.input, actor)
      activityTarget = result.dispatch?.title || '取消派单'
      if (hasModuleAccess(actor, 'monitor')) {
        return await success({
          ...result,
          monitor: await readOpsMonitor({ actorId: actor.id, actor }),
        })
      }
      const { deviceNodes: _dropNodes, ...safeResult } = result || {}
      return await success(safeResult)
    }
    if (body.action === 'ops.backupDatabase') {
      assertModuleAccess(actor, 'monitor')
      assertOpsSystemAdminAccess(actor)
      const backup = await runDatabaseBackup()
      await calibrateTosDatabaseBackups(undefined, { force: true }).catch(() => {})
      invalidateOpsInfraCache()
      activityTarget = backup?.objectKey || '数据库手动快照'
      return await success({
        ok: true,
        backup: backup || { skipped: true },
        monitor: await readOpsMonitor({ actorId: actor.id, actor }),
      })
    }
    if (body.action === 'ops.cleanupExpiredMedia') {
      assertModuleAccess(actor, 'monitor')
      assertOpsSystemAdminAccess(actor)
      const cleanup = await runMediaCleanup()
      invalidateOpsInfraCache()
      activityTarget = `审片 ${cleanup.reviewCleaned || 0} · 封面 ${cleanup.coverCleaned || 0} · 附件 ${cleanup.studioCleaned || 0}`
      return await success({
        ok: true,
        cleanup,
        monitor: await readOpsMonitor({ actorId: actor.id, actor }),
      })
    }
    if (body.action === 'ops.saveSpaceInspectionConfig') {
      assertModuleAccess(actor, 'monitor')
      assertOpsControlAccess(actor)
      const spaceInspection = await saveSpaceInspectionConfig(body.input, actor)
      activityTarget = spaceInspection.schedule?.enabled
        ? `开启每周定时巡检（${spaceInspection.schedule.label}）`
        : '暂停每周定时巡检'
      return await success({
        ok: true,
        spaceInspection,
        monitor: await readOpsMonitor({ actorId: actor.id, actor }),
      })
    }
    if (body.action === 'ops.triggerSpaceInspection') {
      assertModuleAccess(actor, 'monitor')
      assertOpsControlAccess(actor)
      const result = await triggerSpaceInspection(body.input, actor, {
        onWakeWorker: notifyWorkerTogglesUpdated,
      })
      activityTarget = result.executedLocally ? '本机磁盘与飞书空间体检' : '派发值班机空间体检'
      return await success({
        ...result,
        monitor: await readOpsMonitor({ actorId: actor.id, actor }),
      })
    }
    if (body.action === 'ops.executeSafeCacheCleanup') {
      assertModuleAccess(actor, 'monitor')
      assertOpsControlAccess(actor)
      const result = await executeSafeCacheCleanup(body.input, actor, {
        onWakeWorker: notifyWorkerTogglesUpdated,
      })
      const freedMb = Math.round(((result.cleanupResult?.freedBytes || 0) / (1024 * 1024)) * 10) / 10
      activityTarget = result.executedLocally ? `释放安全白名单缓存 ${freedMb} MB` : '派发值班机安全缓存清理'
      return await success({
        ...result,
        monitor: await readOpsMonitor({ actorId: actor.id, actor }),
      })
    }
    if (body.action === 'skills.createPR') {
      assertModuleAccess(actor, 'skills')
      const result = await createSkillPullRequest(body.input, actor)
      await recordActivity(actor, 'skills.createPR', `${body.input.id} #${result.openPr.number}`).catch(() => {})
      return json(response, 200, result)
    }
    if (body.action === 'skills.save') {
      assertModuleAccess(actor, 'skills')
      try {
        const result = await saveSkill(body.input, actor)
        if (!result.unchanged) {
          const act = body.input.id || body.input.overwriteExisting ? 'skills.update' : 'skills.save'
          const tgt = result.saved?.name || body.input.name || body.input.githubUrl || body.input.id || ''
          await recordActivity(actor, act, tgt).catch(() => {})
        }
        return json(response, 200, result)
      } catch (err) {
        if (err?.code === 'SKILL_EXISTS') {
          return json(response, 409, { error: err.message, code: err.code, existingSkill: err.existingSkill })
        }
        throw err
      }
    }
    if (body.action === 'skills.delete') {
      assertModuleAccess(actor, 'skills')
      const result = await deleteSkill(body.input, actor)
      await recordActivity(actor, 'skills.delete', body.input.name || body.input.id || '').catch(() => {})
      return json(response, 200, result)
    }
    if (body.action === 'skills.discardStage') {
      assertModuleAccess(actor, 'skills')
      return json(response, 200, await discardStagedPackage(body.input, actor))
    }
    if (body.action === 'skills.restoreBuiltins') {
      assertModuleAccess(actor, 'skills')
      const result = await restoreBuiltinSkills(actor)
      if (result.restored > 0) await recordActivity(actor, 'skills.update', `恢复 ${result.restored} 个内置 Skill`).catch(() => {})
      return json(response, 200, result)
    }
    if (body.action === 'skills.setGithubToken') {
      assertModuleAccess(actor, 'skills')
      const result = await saveGithubToken(body.input, actor)
      await recordActivity(actor, 'skills.update', body.input?.clear ? '清除 Skill 库 GitHub 令牌' : '配置 Skill 库 GitHub 令牌').catch(() => {})
      return json(response, 200, result)
    }
    if (body.action === 'skills.checkGithub') {
      assertModuleAccess(actor, 'skills')
      const result = await checkGithubSkillUpdates({ force: true, actor })
      if (result.pushedCount > 0) {
        await recordActivity(actor, 'skills.update', `补推 Skill 至 GitHub：${result.pushedNames.join('、')}`).catch(() => {})
      }
      if (result.updatedCount > 0) {
        await recordActivity(actor, 'skills.update', `同步 GitHub 更新：${result.updatedNames.join('、')}`).catch(() => {})
      }
      return json(response, 200, result)
    }
    if (body.action === 'skills.localBridge') {
      assertModuleAccess(actor, 'skills')
      const remoteAddr = String(request.socket?.remoteAddress || '')
      const isLocalSocket = !cloud && !request.headers['x-forwarded-for'] && (
        remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1'
      )
      if (!isLocalSocket) fail('远程服务器不支持直接读写客户端本地目录，请在桌面客户端或 Orca 中打开', 403)
      return json(response, 200, await handleLoopbackLocalSkills(body.input))
    }
    if (['topics.add','topics.update'].includes(body.action) && body.input.projectId) {
      assertModuleAccess(actor, 'topics')
      findStudioProject((await loadData()).data, body.input.projectId)
    }
    if (body.action === 'topics.importFavorites') {
      assertModuleAccess(actor, 'topics')
      const result = await importFavorites(body.input, actor)
      activityTarget = '新增 ' + result.added + ' 条'
      return await success(result)
    }
    if (body.action === 'topics.saveWeeklyHotConfig') {
      assertAnyModuleAccess(actor, ['topics', 'monitor'])
      const savedConfig = await saveWeeklyHotConfig(body.input, actor)
      const enabledRulesCount = Array.isArray(savedConfig.rules) ? savedConfig.rules.filter(r => r?.enabled).length : (savedConfig.enabled ? 1 : 0)
      activityTarget = `${savedConfig.enabled ? `已启用 ${enabledRulesCount} 条规则` : '已暂停'} · ${savedConfig.platforms.length} 个平台`
      return await success({ ok: true, config: savedConfig })
    }
    if (body.action === 'topics.add') {
      assertModuleAccess(actor, 'topics')
      const result = await addTopic(body.input, actor)
      const saved = result.items?.find(i => i.id === result.collectedId)
      activityTarget = saved?.title || (saved?.url ? saved.url.split('?')[0] : '')
      return await success(result)
    }
    if (body.action === 'topics.enrich') {
      assertModuleAccess(actor, 'topics')
      const result = await enrichTopic(body.input)
      const saved = result.items?.find(i => i.id === body.input.id)
      activityTarget = saved?.title || ''
      return await success(result)
    }
    if (body.action === 'topics.update') {
      assertModuleAccess(actor, 'topics')
      const result = await updateTopic(body.input, actor)
      const saved = result.items?.find(i => i.id === body.input.id)
      activityTarget = saved?.title || (saved?.url ? saved.url.split('?')[0] : '')
      return await success(result)
    }
    if (body.action === 'topics.favorite') {
      assertModuleAccess(actor, 'topics')
      const result = await toggleTopicFavorite(body.input, actor)
      if (Array.isArray(body.input?.ids)) {
        activityTarget = `批量${result.favorited === false ? '取消收藏' : '标星收藏'} ${result.updatedCount ?? body.input.ids.length} 条`
      } else {
        const saved = result.item || result.items?.find(i => i.id === body.input?.id)
        activityTarget = saved?.title || ''
      }
      return await success(result)
    }
    if (body.action === 'topics.comment') {
      assertModuleAccess(actor, 'topics')
      const result = await addTopicComment(body.input, actor)
      const saved = result.items?.find(i => i.id === body.input.id)
      activityTarget = saved?.title || ''
      return await success(result)
    }
    if (body.action === 'topics.delete') {
      assertModuleAccess(actor, 'topics')
      const result = await setTopicDeleted(body.input, actor)
      if (Array.isArray(body.input?.ids)) {
        activityTarget = `批量${body.input?.restore ? '恢复' : '删除归档'} ${result.updatedCount ?? body.input.ids.length} 条`
      } else {
        const saved = result.items?.find(i => i.id === body.input?.id)
        activityTarget = saved?.title || ''
      }
      return await success(result)
    }
    if (body.action === 'topics.generateWeeklySummary') {
      assertAnyModuleAccess(actor, ['topics', 'monitor'])
      const result = await generateWeeklyTopicSummary(body.input, actor)
      activityTarget = `${result.summary?.weekLabel || ''} · 生成 ${result.summary?.proposals?.length || 0} 个选题提案`
      return await success(result)
    }
    if (body.action === 'topics.adoptSummaryProposal') {
      assertAnyModuleAccess(actor, ['topics', 'monitor'])
      const result = await adoptWeeklySummaryProposal(body.input, actor)
      activityTarget = result.topic?.title || '采纳本周候选选题'
      return await success(result)
    }
    if (body.action === 'topics.dismissSummaryProposal') {
      assertAnyModuleAccess(actor, ['topics', 'monitor'])
      const result = await dismissWeeklySummaryProposal(body.input, actor)
      activityTarget = body.input?.restore ? '恢复候选提案' : '折叠候选提案'
      return await success(result)
    }
    if (body.action === 'topicMeetings.start') {
      assertModuleAccess(actor, 'topics')
      const result = await startTopicMeeting(body.input, actor)
      activityTarget = result.meeting?.title || '选题会'
      return await success(result)
    }
    if (body.action === 'topicMeetings.claimPresenter') {
      assertModuleAccess(actor, 'topics')
      const result = await claimTopicMeetingPresenter(body.input, actor)
      activityTarget = result.meeting?.title || '选题会'
      return await success(result)
    }
    if (body.action === 'topicMeetings.focusTopic') {
      assertModuleAccess(actor, 'topics')
      const result = await focusTopicInMeeting(body.input, actor)
      if (result.ignored || result.continued) {
        return json(response, 200, result)
      }
      const lastSeg = result.meeting?.segments?.at(-1)
      activityTarget = lastSeg?.topicTitle || result.meeting?.title || ''
      return await success(result)
    }
    if (body.action === 'topicMeetings.pauseTopic') {
      assertModuleAccess(actor, 'topics')
      const result = await pauseTopicInMeeting(body.input, actor)
      activityTarget = result.meeting?.title || ''
      return await success(result)
    }
    if (body.action === 'topicMeetings.removeSegment') {
      assertModuleAccess(actor, 'topics')
      const result = await removeTopicMeetingSegment(body.input, actor)
      activityTarget = result.meeting?.title || ''
      return await success(result)
    }
    if (body.action === 'topicMeetings.end') {
      assertModuleAccess(actor, 'topics')
      const result = await endTopicMeeting(body.input, actor)
      activityTarget = result.meeting?.title || ''
      return await success(result)
    }
    if (body.action === 'topicMeetings.delete') {
      assertModuleAccess(actor, 'topics')
      const result = await deleteTopicMeeting(body.input, actor)
      activityTarget = body.input?.meetingId || ''
      return await success(result)
    }
    if (body.action === 'topicMeetings.discoverFeishu') {
      assertModuleAccess(actor, 'topics')
      return json(response, 200, await discoverFeishuMeetingsForSession(body.input, actor))
    }
    if (body.action === 'topicMeetings.analyze') {
      assertModuleAccess(actor, 'topics')
      const result = await analyzeTopicMeeting(body.input, actor)
      activityTarget = result.meeting?.title || ''
      return await success(result)
    }
    if (body.action === 'topicMeetings.cancelAnalysis') {
      assertModuleAccess(actor, 'topics')
      const result = await cancelTopicMeetingAnalysis(body.input, actor)
      activityTarget = result.meeting?.title || ''
      return await success(result)
    }
    if (body.action === 'topicMeetings.refreshMedia') {
      assertModuleAccess(actor, 'topics')
      const result = await refreshTopicMeetingMediaUrl(body.input, actor)
      return json(response, 200, result)
    }
    if (body.action === 'topicMeetings.saveDraft') {
      assertModuleAccess(actor, 'topics')
      const result = await updateTopicMeetingReviewDraft(body.input, actor)
      return json(response, 200, result)
    }
    if (body.action === 'topicMeetings.applyDecisions') {
      assertModuleAccess(actor, 'topics')
      const result = await applyTopicMeetingDecisions(body.input, actor)
      activityTarget = `${result.meeting?.title || '选题会'} · 写回 ${result.updatedCount || 0} 条结论`
      return await success(result)
    }
    if (['studio.search','studio.import','studio.draft','studio.sync'].includes(body.action)) {
      assertModuleAccess(actor, 'studio')
      const { data } = await loadData()
      const project = findStudioProject(data, body.input.projectId)
      if (body.action === 'studio.search') return await success(await topicSearch(project, body.input))
      if (!['outline','script'].includes(body.input.key)) fail('请选择大纲或脚本')
      if (body.action === 'studio.import') return await success(await importWriting(project, body.input.key, body.input.link))
      if (body.action === 'studio.sync') {
        return await success(await syncWriting(project, body.input))
      }
      const topics = body.input.key === 'outline' ? studioTopics(project, (await readTopics()).items) : []
      return await success(await writePrompt(project, data.stages.filter(s => s.projectId === project.id), body.input, topics))
    }
    if (body.action === 'content.read' || body.action === 'content.assist' || body.action === 'content.package' || body.action === 'content.creative') {
      assertAnyModuleAccess(actor, ['studio', 'cover'])
      const { input } = body
      if (body.action === 'content.package') {
        if (typeof input.rawReply === 'string') {
          return await success(parseVideoPackagingReply(input.rawReply, input.provider || '本机 CLI'))
        }
        return await success(await generateVideoPackaging({ script: input.script, actorId: actor.id, promptOnly: Boolean(input.promptOnly) }))
      }
      if (body.action === 'content.creative') {
        if (typeof input.rawReply === 'string') {
          return await success(parseCoverCreativeReply(input.rawReply, input.script || '', input.provider || '本机 CLI'))
        }
        return await success(await generateCoverCreative({
          script: input.script,
          style: input.style,
          coverTitle: input.coverTitle,
          subtitle: input.subtitle,
          actorId: actor.id,
          promptOnly: Boolean(input.promptOnly),
        }))
      }
      const data = input.projectId || body.action === 'content.assist' ? (await loadData()).data : null
      const project = data && findStudioProject(data, input.projectId)
      if (body.action === 'content.read') {
        if (input.extractScript) {
          return await success(await readProjectDocument(input.url || project?.link, coverScriptLimit, { extractScript: true }))
        }
        return await success(await readProjectDocument(input.url || project?.link))
      }
      const sources = studioSources(project, input.key, input.text)
      if (input.key === 'retrospective') {
        const metrics = studioMetrics(data, project, await readSnapshot())
        if (metrics.rows.length) sources.unshift({ label: '数据看板 · 关联作品累计表现，缺失数值不可当作零', text: JSON.stringify(metrics) })
      }
      if (input.local) return await success(composeStudioAssistPrompt({ key: input.key, projectName: project.name, sources, instruction: input.instruction }))
      return await success(await assistProjectStep({ key: input.key, projectName: project.name, sources, instruction: input.instruction }))
    }
    if (body.action === 'plan.local' || body.action === 'plan.complete') {
      assertModuleAccess(actor, 'studio')
      const project = findStudioProject((await loadData()).data, body.input.projectId)
      const result = body.action === 'plan.local' ? await runPlan(project, body.input, actor.id, true)
        : await finishLocalPlan(project, body.input, actor.id)
      return json(response, 200, result)
    }
    if (body.action === 'cover.prepare') {
      assertAnyModuleAccess(actor, ['cover', 'studio'])
      return json(response, 200, await prepareCoverPrompt(body.input, actor.id))
    }
    if (body.action === 'cover.generate') {
      assertAnyModuleAccess(actor, ['cover', 'studio'])
      return await success(await generateCover(body.input, actor.id, actor))
    }
    if (body.action === 'cover.finalize') {
      assertAnyModuleAccess(actor, ['cover', 'studio'])
      const items = await finalizeCover(body.input)
      return await success({ items })
    }
    if (body.action === 'cover.adaptHorizontal') {
      assertAnyModuleAccess(actor, ['cover', 'studio'])
      return await success(await adaptHorizontalCovers(body.input, actor.id))
    }
    if (body.action === 'cover.switchVariant') {
      assertAnyModuleAccess(actor, ['cover', 'studio'])
      return await success({ item: await switchHorizontalVariant(body.input) })
    }
    if (body.action === 'review.matchTarget') {
      assertAnyModuleAccess(actor, ['review', 'studio', 'tasks'])
      const { data } = await loadData()
      return await success(matchReviewUploadTarget(data, body.input || {}))
    }
    if (body.action === 'review.saveTranscript') {
      assertAnyModuleAccess(actor, ['review', 'studio', 'tasks'])
      const { data } = await loadData()
      const transcript = await saveVideoTranscript(data, body.input || {}, actor)
      const st = data.stages.find(item => item.id === body.input?.stageId)
      const proj = data.projects.find(item => item.id === st?.projectId)
      activityTarget = [proj?.name, st?.kind].filter(Boolean).join(' / ')
      return await success({ ok: true, transcript })
    }
    if (body.action === 'comments.batchStatus') {
      assertAnyModuleAccess(actor, ['review', 'studio', 'tasks'])
      activityAction = body.input?.resolved ? 'comments.resolved' : 'comments.open'
      const { data } = await loadData()
      const stage = data.stages.find(item => item.id === body.input?.stageId)
      activityTarget = [data.projects.find(item => item.id === stage?.projectId)?.name, stage?.kind].filter(Boolean).join(' / ')
      const comments = await saveReviewComments({ ...body.input, operation: 'batchStatus' }, actor)
      return await success(comments)
    }
    if (body.action === 'video.begin') {
      assertAnyModuleAccess(actor, ['review', 'studio', 'tasks'])
      const result = await beginVideo((await loadData()).data, body.input, actor)
      activityTarget = body.input.name
      return await success(result)
    }
    if (body.action === 'comments.update') {
      assertAnyModuleAccess(actor, ['review', 'studio', 'tasks'])
      activityAction = body.input.operation === 'status' ? (body.input.resolved ? 'comments.resolved' : 'comments.open') : 'comments.' + body.input.operation
      const { data } = await loadData()
      const stage = data.stages.find(item => item.id === body.input.stageId)
      activityTarget = [data.projects.find(item => item.id === stage?.projectId)?.name, stage?.kind].filter(Boolean).join(' / ')
      const comments = await saveReviewComments(body.input, actor)
      return await success(comments)
    }
    if (['review.self', 'review.final', 'review.submit', 'review.decide', 'review.sync', 'review.withdraw', 'video.commit', 'video.delete'].includes(body.action)) {
      assertAnyModuleAccess(actor, ['review', 'studio', 'tasks'])
    } else if (['project.save', 'project.delete'].includes(body.action)) {
      assertAnyModuleAccess(actor, ['overview', 'studio', 'timeline', 'tasks', 'deals', 'topics'])
    } else if (['stage.save', 'stage.delete'].includes(body.action)) {
      assertAnyModuleAccess(actor, ['overview', 'studio', 'timeline', 'tasks', 'review'])
    } else if (['workflow.cover', 'workflow.copyDraft'].includes(body.action)) {
      assertAnyModuleAccess(actor, ['studio', 'cover'])
    } else if (body.action === 'workflow.work') {
      assertAnyModuleAccess(actor, ['studio', 'analytics'])
    } else if (body.action?.startsWith('workflow.')) {
      assertModuleAccess(actor, 'studio')
    }
    let task
    let syncTitle
    let deletedProjectSnapshot = null
    const operation = writes.then(async () => {
      const { data, etag } = await loadData(true)
      const stage = data.stages.find(item => item.id === (body.input.stageId || body.id))
      const project = data.projects.find(item => item.id === (body.input.projectId || stage?.projectId || body.id))
      syncTitle = watchTitle(data, project)
      if (body.action === 'project.delete' && project) deletedProjectSnapshot = structuredClone(project)
      activityTarget = [project?.name, stage?.kind].filter(Boolean).join(' / ') || activityTarget
      if (['review.self', 'review.final', 'review.submit', 'review.decide', 'review.sync', 'review.withdraw'].includes(body.action)) {
        const { input, action } = body
        input.submitter = actor.name
        // 与批注保存共用写入队列，以批注原文核对旧版本可能缺失的计数。
        let reviewerId = ''
        if (action === 'review.final') {
          const notes = await readComments(data, input.stageId, input.videoId)
          const target = stage?.videos?.find(item => item.id === input.videoId)
          if (target) target.openCommentCount = notes.items.filter(item => !item.resolved).length
          reviewerId = await finalReviewerId()
        }
        const review = updateReview(data, action, input, validDate, new Date(), actor, reviewerId)
        if (review.changed) {
          const video = stage.videos.find(item => item.id === input.videoId)
          if (video.review) {
            video.review.updatedBy = actor
            if (action === 'review.submit') video.review.submittedBy = actor
            if (action === 'review.decide') {
              video.review.decidedBy = actor
              if (input.decision === 'approved') syncApprovedStageCleanups(data, stage, video)
            }
          }
          data.revision++
          await persist(data, etag)
        }
        return data
      }
      if (body.action === 'video.commit') {
        const change = await commitVideo(data, body.input, actor)
        if (change) {
          const committed = stage.videos.find(item => item.id === body.input.videoId)
          committed.uploadedBy = actor
          data.revision++
          await persist(data, etag)
          if (change.replaced) await removeVideoFiles(stage.id, change.replaced)
          if (!cloud) {
            const targetStageId = stage.id
            const targetVideo = { ...committed }
            void enqueueLocalPlayback(targetStageId, targetVideo, result =>
              persistPlaybackResult(targetStageId, targetVideo.id, result)
            ).catch(() => {})
            void enqueueVideoTranscript(targetStageId, targetVideo).catch(() => {})
          }
        }
        return data
      }
      if (body.action === 'video.delete') {
        const removed = await deleteVideo(data, body.input, actor, { deferFileRemoval: true })
        activityTarget = [project?.name, stage?.kind, removed.name].filter(Boolean).join(' / ')
        data.revision++
        await persist(data, etag)
        await removeVideoFiles(stage.id, removed)
        return data
      }
      const sourceChanged = body.action === 'project.save' &&
        (!project || (project.link || '') !== string(body.input.link, 3000) || (project.note || '') !== string(body.input.note, 6000))
      if (body.action === 'workflow.step' && body.input.files) {
        body.input.files = await checkedFiles(findStudioProject(data, body.id), body.input.key, body.input.files, actor)
      }
      if (body.action === 'workflow.cover' && body.input.coverImageUrl) {
        await verifyProjectCoverArtifact(body.id, body.input.coverImageUrl)
      }
      let source
      if (body.action === 'workflow.work') source = await readSnapshot()
      if (body.action === 'workflow.step' && body.input.confirm && ['topic', 'cover', 'publish', 'retrospective'].includes(body.input.key)) {
        source = await studioProgress(data, findStudioProject(data, body.id))
      }
      const updated = changeData(data, body, actor, source)
      if (body.action === 'project.delete') activityTarget = body.input.name
      if (body.action === 'workflow.sync' || (body.action === 'workflow.step' && !body.input.fromWriting && ['script', 'brief'].includes(body.input.key))) {
        task = planForChange(findStudioProject(updated, body.id), body.input.key, actor.id, body.action === 'workflow.sync')
      } else if (body.action === 'workflow.step' && body.input.fromWriting && body.input.key === 'script') {
        const savedProj = findStudioProject(updated, body.id)
        if (savedProj.workflow?.plans) {
          delete savedProj.workflow.plans.script
          if (savedProj.workflow.plans.start?.kind === 'cover') delete savedProj.workflow.plans.start
        }
      } else if (sourceChanged) {
        const saved = body.id ? findStudioProject(updated, body.id) : updated.projects.at(-1)
        const steps = saved.workflow?.steps
        const key = !body.id && steps?.script ? 'script' : !body.id && steps?.brief ? 'brief' : 'start'
        if (!body.id || (!steps?.script && !steps?.brief)) task = planForChange(saved, key, actor.id)
      }
      await persist(updated, etag)
      return updated
    })
    writes = operation.catch(() => {})
    const updated = await operation
    if (body.action === 'project.delete') {
      if (deletedProjectSnapshot) await markProjectFilesDetached(deletedProjectSnapshot).catch(() => {})
      await unlinkProjectFromDeals(body.id, actor).catch(() => {})
    }
    const confirmedPublish = body.action === 'workflow.step' && body.input?.key === 'publish' && body.input.confirm
    const syncDelivery = ['project.save', 'stage.save'].includes(body.action) && body.input?.syncDealDelivery
    if (body.action === 'project.save' || confirmedPublish || syncDelivery) {
      const targetProj = body.action !== 'stage.save'
        ? (body.id ? updated.projects.find(p => p.id === body.id) : updated.projects.at(-1))
        : updated.projects.find(p => p.id === (body.input?.projectId || updated.stages.find(s => s.id === body.id)?.projectId))
      if (targetProj?.dealId && (isProjectFinished(targetProj) || syncDelivery)) {
        await syncDealFromProject(targetProj.dealId, {
          completed: isProjectFinished(targetProj),
          ...(syncDelivery ? { deliveryDate: targetProj.end, deliveryPeriod: targetProj.endPeriod } : {}),
        }, actor).catch(() => {})
      }
    }
    const view = workspaceView(updated, actor)
    if (syncTitle) view.titleWarning = await syncTitle(updated)
    if (task) {
      if (body.localPlan === true) return await success({ ...view, localPlan: task })
      void runPlan(findStudioProject(updated, task.projectId), task, actor.id, false)
        .catch(error => console.error('Project plan', error.name, error.status))
    }
    if (['review.submit', 'review.final', 'review.decide', 'review.sync'].includes(body.action)) {
      const fallbackOrigin = requestOrigin()
      const runDelivery = () => deliverReviewEvents({
        loadData, persist, persistWrite, input: body.input, fallbackOrigin,
      })
      if (body.action === 'review.sync') {
        let result
        try {
          result = await runDelivery()
        } catch (error) {
          console.error('飞书同步结果待确认', error.status || error.name)
          result = (await loadData()).data
        }
        return await success(workspaceView(result, actor))
      }
      // C5：提审与审核决定立即响应站内，飞书通知改为后台异步投递，绝不阻塞工作台保存队列
      void runDelivery().catch(error => console.error('飞书异步通知待确认', error.status || error.name))
    }
    return await success(view)
  } catch (error) {
    if (!error.status) console.error(error.name, error.message)
    if (response.headersSent) { response.destroy(); return }
    return json(response, error.status || 500, {
      error: error.status ? error.message : '暂时无法保存，请稍后重试',
      ...(error.code && { code: error.code }),
      ...(error.code === 'VIDEO_REPLACEMENT_REQUIRED' && { replaceVideoId: error.replaceVideoId }),
      ...(error.code === 'SCHEDULE_IMPACT_CONFIRM_REQUIRED' && { scheduleImpact: error.scheduleImpact }),
      ...(error.code === 'PROPOSAL_REVISION_CHANGED' && { commentsRevision: error.commentsRevision }),
    })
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

export async function runMediaCleanup(now = Date.now(), { overrides = null } = {}) {
  const errors = []
  let latestDataSnapshot = null
  const reviewRunner = overrides?.review || (() => persistWrite(async () => {
    const { data, etag } = await loadData(true)
    latestDataSnapshot = data
    // 归档不改变审片文件已有的清理期限；逐条确认物理文件删除成功后再标记为已清理，删除失败自动保留待下次重试
    const archivedStages = (data.deletedProjects || []).flatMap(entry => entry.stages)
    const { cleanedCount, repairedCount, failedCount = 0 } = await cleanupExpiredReviewVideos(
      { stages: [...data.stages, ...archivedStages] },
      now,
      { deferFileRemoval: false }
    )
    if (cleanedCount > 0 || repairedCount > 0) {
      data.revision++
      await persist(data, etag)
    }
    return { cleanedCount, failedCount }
  }))
  const coverRunner = overrides?.cover || (() => cleanupExpiredCoverHistory(now))
  const topicRunner = overrides?.topicMedia || (() => cleanupTopicMedia({ detailed: true }))
  const studioRunner = overrides?.studio || (async () => cleanupExpiredStudioFiles(latestDataSnapshot || (await loadData()).data, now))

  const wrapScope = async (scope, label, fn) => {
    try {
      const out = await fn()
      if (typeof out === 'number') {
        return { cleanedCount: Math.max(0, out), failedCount: 0 }
      }
      const failedCount = Math.max(0, Number(out?.failedCount) || 0)
      if (Array.isArray(out?.errors) && out.errors.length > 0) {
        for (const msg of out.errors) {
          errors.push({ scope, label, message: String(msg || '执行异常').slice(0, 180) })
        }
      } else if (failedCount > 0) {
        errors.push({ scope, label, message: `${failedCount} 项文件清理未成功` })
      }
      return {
        cleanedCount: Math.max(0, Number(out?.cleanedCount) || 0),
        failedCount,
      }
    } catch (err) {
      errors.push({ scope, label, message: String(err?.message || '执行异常').slice(0, 180) })
      return { cleanedCount: 0, failedCount: 1 }
    }
  }

  const [reviewRes, coverRes, topicRes] = await Promise.all([
    wrapScope('review', '审片视频', reviewRunner),
    wrapScope('cover', '封面草稿', coverRunner),
    wrapScope('topicMedia', '选题缩略图与视频', topicRunner),
  ])
  const studioRes = await wrapScope('studio', '协作附件', studioRunner)

  const reviewCleaned = reviewRes.cleanedCount
  const coverCleaned = coverRes.cleanedCount
  const studioCleaned = studioRes.cleanedCount
  const topicThumbsCleaned = topicRes.cleanedCount
  const totalCleaned = reviewCleaned + coverCleaned + studioCleaned + topicThumbsCleaned
  const failedItemsCount = reviewRes.failedCount + coverRes.failedCount + studioRes.failedCount + topicRes.failedCount

  let remainingExpiredFiles = 0
  let remainingExpiredBytes = 0
  if (!cloud) {
    try {
      const postLedger = getFastOpsStorageLedger(new Date(now).toISOString())
      remainingExpiredFiles = postLedger.expiredPendingFiles
      remainingExpiredBytes = postLedger.expiredPendingBytes
    } catch {}
  }

  return {
    reviewCleaned,
    coverCleaned,
    studioCleaned,
    topicThumbsCleaned,
    totalCleaned,
    failedItemsCount,
    errors,
    partialFailure: errors.length > 0 || failedItemsCount > 0,
    remainingExpiredFiles,
    remainingExpiredBytes,
  }
}

export async function runDatabaseBackup(date = new Date()) {
  if (cloud) return null
  const options = { date, keepCount: 14, storageAdapter: tosStorageAdapter }
  const backup = await createDatabaseBackupSnapshot(options)
  const monitor = await createDatabaseBackupSnapshot({ ...options, monitor: true })
  return monitor.skipped ? backup : { ...backup, monitor }
}

async function scheduleBackup() {
  let delay = 24 * 60 * 60 * 1000
  try {
    const backup = await runDatabaseBackup()
    if (backup?.skipped) delay = 30 * 60 * 1000
  } catch (error) {
    delay = 30 * 60 * 1000
    console.error('数据库备份失败，30 分钟后重试', error.message)
  }
  setTimeout(scheduleBackup, delay).unref()
}

const compressibleStaticExts = new Set(['.html', '.js', '.css', '.json', '.svg', '.webmanifest'])
const staticAssetCache = new Map()
const MAX_STATIC_CACHE_ENTRIES = 128
const MAX_STATIC_CACHE_BYTES = 5 * 1024 * 1024

export async function serveStaticAsset(dist, request, response) {
  try {
    const distRoot = resolve(dist)
    const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname)
    const candidate = resolve(distRoot, '.' + (pathname === '/' ? '/index.html' : pathname))
    if (!candidate.startsWith(distRoot + sep)) fail('找不到该地址', 404)
    let target = candidate
    let fileStat
    try {
      fileStat = await stat(target)
      if (!fileStat.isFile()) throw new Error('EISDIR')
    } catch {
      if (!extname(pathname)) {
        target = join(distRoot, 'index.html')
        fileStat = await stat(target)
      } else {
        throw new Error('ENOENT')
      }
    }
    const ext = extname(target)
    const relFromDist = target.slice(distRoot.length).replace(/\\/g, '/')
    const isHashedAsset = relFromDist.startsWith('/assets/') && /-[A-Za-z0-9_-]{6,}\.[a-z0-9]+$/i.test(relFromDist)
    const etag = `W/"${fileStat.size.toString(16)}-${Math.trunc(fileStat.mtimeMs).toString(16)}"`
    const cacheControl = isHashedAsset
      ? 'public, max-age=31536000, immutable'
      : 'no-cache'

    const ifNoneMatch = String(request.headers['if-none-match'] || '')
    if (ifNoneMatch && ifNoneMatch.split(',').some(token => token.trim() === etag)) {
      response.writeHead(304, {
        ETag: etag,
        'Cache-Control': cacheControl,
        Vary: 'Accept-Encoding',
      })
      response.end()
      return
    }

    let entry = staticAssetCache.get(target)
    if (!entry || entry.mtimeMs !== fileStat.mtimeMs || entry.size !== fileStat.size) {
      const raw = await readFile(target)
      if (raw.length <= MAX_STATIC_CACHE_BYTES) {
        if (!staticAssetCache.has(target) && staticAssetCache.size >= MAX_STATIC_CACHE_ENTRIES) {
          const oldest = staticAssetCache.keys().next().value
          if (oldest !== undefined) staticAssetCache.delete(oldest)
        }
        entry = { mtimeMs: fileStat.mtimeMs, size: fileStat.size, etag, raw, gzip: null, br: null }
        staticAssetCache.set(target, entry)
      } else {
        entry = { mtimeMs: fileStat.mtimeMs, size: fileStat.size, etag, raw, gzip: null, br: null, uncached: true }
      }
    }

    let body = entry.raw
    let encoding = ''
    const acceptEnc = String(request.headers['accept-encoding'] || '')
    if (compressibleStaticExts.has(ext) && entry.raw.length >= 1024 && !entry.uncached) {
      if (/\bbr\b/i.test(acceptEnc)) {
        if (!entry.br) {
          entry.br = brotliCompressSync(entry.raw, {
            params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
          })
        }
        body = entry.br
        encoding = 'br'
      } else if (/\bgzip\b/i.test(acceptEnc)) {
        if (!entry.gzip) {
          entry.gzip = gzipSync(entry.raw, { level: 6 })
        }
        body = entry.gzip
        encoding = 'gzip'
      }
    }

    const isHead = request.method === 'HEAD'
    const headers = {
      'Content-Type': mime[ext] || 'application/octet-stream',
      'Cache-Control': cacheControl,
      ETag: etag,
      'X-Content-Type-Options': 'nosniff',
    }
    if (encoding !== 'gzip' || isHead) headers['Content-Length'] = body.length
    if (compressibleStaticExts.has(ext)) headers.Vary = 'Accept-Encoding'
    if (encoding) headers['Content-Encoding'] = encoding
    if (ext === '.apk') headers['Content-Disposition'] = 'attachment; filename="vector-forest-workbench.apk"'
    if (ext === '.dmg') headers['Content-Disposition'] = 'attachment; filename="vector-forest-workbench.dmg"'
    response.writeHead(200, headers)
    response.end(isHead ? undefined : body)
  } catch {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    response.end(request.method === 'HEAD' ? undefined : '页面未找到')
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  assertSingleOpsInstance()
  const dist = join(root, 'dist')
  createServer(async (request, response) => {
    if (request.url?.startsWith('/api/')) return api(request, response)
    return serveStaticAsset(dist, request, response)
  }).listen(Number(process.env.PORT || 4173), process.env.HOST || '127.0.0.1', () => {
    console.log('项目工作台已启动')
    void runMediaCleanup()
    void scheduleBackup()
    void trafficTags.schedule()
    hotBoard.schedule()
    if (!cloud) {
      startMonitor()
      if (process.env.WORKBENCH_HOT_PUBLIC !== '0') boardChannels.schedule()
    }
    void loadData().then(({ data }) => recoverPendingPlaybacks(data, persistPlaybackResult)).catch(() => {})
    setInterval(() => void runMediaCleanup(), 30 * 60 * 1000).unref()
    startWeeklySpaceInspectionScheduler({ onWakeWorker: notifyWorkerTogglesUpdated })

  })
}
