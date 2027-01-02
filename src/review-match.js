import { reviewKinds } from './model.js'
import { roughKind } from './studio-model.js'

const GENERIC_STOP_TOKENS = new Set([
  'ai', 'video', 'videos', 'review', 'final', 'export', 'render', 'output', 'clip', 'cut', 'test', 'copy',
  'mp4', 'mov', 'm4v', 'webm', 'mkv', 'avi', 'h264', 'h265', 'hevc', '1080p', '720p', '2k', '4k', '30fps', '60fps',
  '视频', '审片', '成片', '初稿', '粗剪', '精剪', '口播', '修改', '改稿', '返修', '定稿', '完整', '版本', '测试',
  '项目', '教程', '软件', '工具', '实测', '测评', '体验', '商单', '合作', '推广', '分享', '备份', '副本', '最新',
  '横版', '竖版', '横屏', '竖屏', '字幕', '带字幕', '无字幕', '配音', '画面',
])

const GENERIC_DIR_NAMES = new Set([
  '', '.', '..', 'users', 'home', 'desktop', 'downloads', 'documents', 'movies', 'videos', 'tmp', 'temp', 'var',
  'output', 'outputs', 'export', 'exports', 'render', 'renders', 'dist', 'build', 'media', 'assets', 'files',
  '桌面', '下载', '文稿', '影片', '视频', '审片', '成片', '导出', '输出', '素材',
])

const ROUGH_PATTERNS = /(?:口播粗剪|粗剪|净口播|口播实录|a[-_\s]?roll)/i
const MOD_PATTERNS = /(?:视频修改|修改版|修改稿|返修|改稿|[二三四五六七八九十2-9]\s*改|复审)/i
const DRAFT_PATTERNS = /(?:视频初稿|初稿|一稿|首稿)/i

function stripVideoExtension(name = '') {
  return String(name || '').trim().replace(/\.(mp4|mov|m4v|webm|mkv|avi)$/i, '')
}

export function extractFileVersionHint(rawName = '') {
  const base = stripVideoExtension(rawName)
  const cnMatch = base.match(/第\s*(\d+)\s*版/)
  if (cnMatch) return Number(cnMatch[1])
  const vMatches = [...base.matchAll(/(?:^|[\s_\-·.([【（])v(\d{1,2})(?:$|[\s_\-·.)\]】）])/gi)]
  if (vMatches.length) return Number(vMatches.at(-1)[1])
  return null
}

function cleanSubjectText(raw = '') {
  return stripVideoExtension(raw)
    .replace(/第\s*[一二三四五六七八九十\d]+\s*版/g, ' ')
    .replace(/(?:^|[\s_\-·.([【（])(?:v|ver|version)\s*\d+(?:\.\d+)?(?:版)?(?=$|[\s_\-·.)\]】）])/gi, ' ')
    .replace(/\b202\d[-_.]?(?:0[1-9]|1[0-2])[-_.]?(?:0[1-9]|[12]\d|3[01])\b/g, ' ')
    .replace(/(?:口播粗剪|视频初稿|视频修改|完整审片|审片版|修改版|修改稿|净口播|口播实录)/g, ' ')
    .replace(/\b(?:1080p|720p|2k|4k|30fps|60fps|h264|h265|hevc|final|export|render)\b/gi, ' ')
    .trim()
}

function normalizeCompact(text = '') {
  return String(text || '')
    .toLowerCase()
    .replace(/[\s\-_—·/\\|（）()【】\[\]《》<>:：,，.。+'"“”‘’!?！？]+/g, '')
}

export function tokenizeProjectText(text = '') {
  const rawParts = String(text || '')
    .toLowerCase()
    .split(/[\s\-_—·/\\|（）()【】\[\]《》<>:：,，.。+'"“”‘’!?！？]+/)
    .filter(Boolean)

  const tokens = []
  for (const part of rawParts) {
    if (part.length >= 2) tokens.push(part)
    const subRuns = part.match(/[\u4e00-\u9fff]+|[a-z0-9]+/g) || []
    for (const run of subRuns) {
      if (run.length >= 2 && !/^\d+$/.test(run)) tokens.push(run)
    }
  }
  return [...new Set(tokens)]
}

function cjkBigrams(text = '') {
  const cjkOnly = (String(text || '').match(/[\u4e00-\u9fff]+/g) || []).join('')
  const set = new Set()
  for (let i = 0; i < cjkOnly.length - 1; i++) {
    const bg = cjkOnly.slice(i, i + 2)
    if (!GENERIC_STOP_TOKENS.has(bg)) set.add(bg)
  }
  return set
}

function extractParentDirHint(filePath = '', parentDir = '') {
  const explicit = String(parentDir || '').trim()
  const candidates = []
  if (explicit) candidates.push(explicit)
  if (filePath) {
    const parts = String(filePath).replace(/\\/g, '/').split('/').filter(Boolean)
    if (parts.length >= 2) candidates.push(parts[parts.length - 2])
    if (parts.length >= 3) candidates.push(parts[parts.length - 3])
  }
  return candidates
    .map(seg => seg.trim())
    .filter(seg => seg && !GENERIC_DIR_NAMES.has(seg.toLowerCase()) && !/^202\d[-_]?\d{2}/.test(seg))
}

function nextStageVersionNumber(stage) {
  const active = stage?.videos || []
  const maxActive = active.reduce((max, entry, idx) => Math.max(max, Number(entry.version) || (idx + 1)), 0)
  const maxArchived = (stage?.archivedVideos || []).reduce((max, entry) => Math.max(max, Number(entry.version) || 0), 0)
  const legacyTotal = maxArchived === 0 && stage?.archivedVideos?.length
    ? maxActive + stage.archivedVideos.length
    : 0
  return Math.max(Number(stage?.nextVideoVersion) || 0, maxActive, maxArchived, legacyTotal) + 1
}

function scoreProjectCandidate(project, { projectHint, cleanedBase, rawBase, dirHints, contextProjectId }) {
  const projectName = String(project?.name || '').trim()
  if (!projectName) return { lexicalScore: 0, score: 0, matchedTokens: [] }

  const projNorm = normalizeCompact(projectName)
  const hintNorm = normalizeCompact(projectHint)
  const baseNorm = normalizeCompact(cleanedBase)
  const projTokens = tokenizeProjectText(projectName)
  const projCoreTokens = projTokens.filter(t => !GENERIC_STOP_TOKENS.has(t))
  const queryTokens = tokenizeProjectText([projectHint, cleanedBase].filter(Boolean).join(' '))
  const queryCoreTokens = queryTokens.filter(t => !GENERIC_STOP_TOKENS.has(t))
  const dirTokens = tokenizeProjectText(dirHints.join(' ')).filter(t => !GENERIC_STOP_TOKENS.has(t))

  let lexicalScore = 0
  const matchedTokens = new Set()

  if (hintNorm && hintNorm.length >= 2) {
    if (projNorm === hintNorm) {
      lexicalScore += 150
      matchedTokens.add(projectHint.trim())
    } else if (projNorm.includes(hintNorm) || hintNorm.includes(projNorm)) {
      lexicalScore += 100
      matchedTokens.add(projectHint.trim())
    }
  }

  if (baseNorm && baseNorm.length >= 2 && !GENERIC_STOP_TOKENS.has(baseNorm)) {
    if (projNorm === baseNorm) {
      lexicalScore += 130
      matchedTokens.add(cleanedBase)
    } else if (baseNorm.includes(projNorm) && projNorm.length >= 2) {
      lexicalScore += 95
      matchedTokens.add(projectName)
    } else if (projNorm.includes(baseNorm) && baseNorm.length >= 2) {
      lexicalScore += 82
      matchedTokens.add(cleanedBase)
    }
  }

  const leadingQueryToken = tokenizeProjectText(cleanedBase).find(t => !GENERIC_STOP_TOKENS.has(t)) || ''

  for (const qTok of queryCoreTokens) {
    let bestForToken = 0
    for (const pTok of projCoreTokens) {
      if (qTok === pTok) {
        let pts = 56
        if (qTok.length >= 3) pts += 12
        if (qTok === leadingQueryToken) pts += 14
        bestForToken = Math.max(bestForToken, pts)
      } else if (qTok.length >= 2 && pTok.length >= 3 && (pTok.includes(qTok) || qTok.includes(pTok))) {
        let pts = 38
        if (qTok === leadingQueryToken) pts += 10
        bestForToken = Math.max(bestForToken, pts)
      }
    }
    if (bestForToken > 0) {
      lexicalScore += bestForToken
      matchedTokens.add(qTok)
    }
  }

  for (const dTok of dirTokens) {
    if (matchedTokens.has(dTok)) continue
    for (const pTok of projCoreTokens) {
      if (dTok === pTok || (dTok.length >= 2 && pTok.length >= 3 && (pTok.includes(dTok) || dTok.includes(pTok)))) {
        lexicalScore += 45
        matchedTokens.add(dTok)
        break
      }
    }
  }

  const projBigrams = cjkBigrams(projectName)
  const queryBigrams = cjkBigrams([projectHint, cleanedBase, ...dirHints].join(' '))
  let sharedBigrams = 0
  for (const bg of queryBigrams) {
    if (projBigrams.has(bg)) sharedBigrams++
  }
  if (sharedBigrams >= 2) {
    lexicalScore += Math.min(32, sharedBigrams * 11)
  } else if (sharedBigrams === 1 && lexicalScore === 0 && rawBase) {
    // 单一双字词若正好在项目名中连续出现（例如“腾讯拉普”中未分词但包含“拉普”）
    for (const bg of queryBigrams) {
      if (projBigrams.has(bg) && !GENERIC_STOP_TOKENS.has(bg)) {
        lexicalScore += 52
        matchedTokens.add(bg)
      }
    }
  }

  // 弱匹配：仅通用词重合绝不能单独触发匹配，只作同分微调
  let bonus = 0
  if (lexicalScore > 0) {
    if (['进行中', '已排期'].includes(project.status)) bonus += 6
    else if (['未排期', '暂定'].includes(project.status)) bonus += 3
    else if (project.status === '已取消') bonus -= 18
    if (contextProjectId && project.id === contextProjectId) bonus += 8
  } else if (!queryCoreTokens.length && !hintNorm && contextProjectId && project.id === contextProjectId) {
    // 文件名完全是通用名（如 export_v2.mp4）且没有任何项目提示词时，允许沿用当前所在项目上下文
    lexicalScore = 50
    matchedTokens.add('当前上下文项目')
  }

  return {
    lexicalScore,
    score: lexicalScore + bonus,
    matchedTokens: [...matchedTokens],
  }
}

export function inferProjectReviewStage(project, stages = [], {
  stageId = '',
  stageHint = '',
  fileName = '',
  contextStageId = '',
} = {}) {
  const projectStages = stages.filter(s => s.projectId === project.id)
  const reviewStages = projectStages.filter(s =>
    reviewKinds.includes(s.kind) || (s.videos?.length || 0) > 0 || (s.archivedVideos?.length || 0) > 0
  )

  if (stageId) {
    const exact = reviewStages.find(s => s.id === stageId)
    if (exact) {
      return {
        stage: exact,
        inferredKind: exact.kind,
        nextVersion: nextStageVersionNumber(exact),
        reason: 'explicit_stage_id',
      }
    }
  }

  const hintText = String(stageHint || '').trim()
  const combinedText = `${hintText} ${stripVideoExtension(fileName)}`.trim()

  if (hintText) {
    const byNameOrKind = reviewStages.find(s =>
      s.kind === hintText || s.name === hintText ||
      (s.name && s.name.toLowerCase() === hintText.toLowerCase())
    )
    if (byNameOrKind) {
      return {
        stage: byNameOrKind,
        inferredKind: byNameOrKind.kind,
        nextVersion: nextStageVersionNumber(byNameOrKind),
        reason: 'stage_hint_exact',
      }
    }
  }

  const findByKind = kind => reviewStages.find(s => s.kind === kind)
  const roughStage = findByKind(roughKind)
  const draftStage = findByKind('视频初稿')
  const modStage = findByKind('视频修改')

  if (ROUGH_PATTERNS.test(combinedText)) {
    const chosen = roughStage || null
    return {
      stage: chosen,
      inferredKind: roughKind,
      nextVersion: chosen ? nextStageVersionNumber(chosen) : 1,
      reason: 'rough_cut_keyword',
    }
  }

  const draftHasVideos = Boolean((draftStage?.videos?.length || 0) > 0 || (draftStage?.archivedVideos?.length || 0) > 0)
  const modHasVideos = Boolean((modStage?.videos?.length || 0) > 0 || (modStage?.archivedVideos?.length || 0) > 0)

  if (MOD_PATTERNS.test(combinedText)) {
    if (ROUGH_PATTERNS.test(hintText)) {
      return {
        stage: roughStage || null,
        inferredKind: roughKind,
        nextVersion: roughStage ? nextStageVersionNumber(roughStage) : 1,
        reason: 'rough_cut_hint',
      }
    }
    // 明确点了「视频修改」或初稿已有视频且存在修改阶段进行中/有视频
    if (MOD_PATTERNS.test(hintText) || modHasVideos || (draftHasVideos && modStage && modStage.status === '进行中')) {
      const chosen = modStage || draftStage || null
      const kind = chosen?.kind || '视频修改'
      return {
        stage: chosen,
        inferredKind: kind,
        nextVersion: chosen ? nextStageVersionNumber(chosen) : 1,
        reason: 'modification_keyword',
      }
    }
  }

  if (DRAFT_PATTERNS.test(combinedText) && draftStage) {
    return {
      stage: draftStage,
      inferredKind: draftStage.kind,
      nextVersion: nextStageVersionNumber(draftStage),
      reason: 'draft_keyword',
    }
  }

  // 无明确阶段词时按项目实际审片流转状态自动归位
  if (contextStageId) {
    const ctxStage = reviewStages.find(s => s.id === contextStageId)
    if (ctxStage && ((ctxStage.videos?.length || 0) > 0 || !modHasVideos)) {
      return {
        stage: ctxStage,
        inferredKind: ctxStage.kind,
        nextVersion: nextStageVersionNumber(ctxStage),
        reason: 'active_context_stage',
      }
    }
  }

  const roughHasOpenRework = Boolean(roughStage?.videos?.some(v => v.review?.rework?.state === 'open'))
  if (roughHasOpenRework && !draftHasVideos && !modHasVideos) {
    return {
      stage: roughStage,
      inferredKind: roughStage.kind,
      nextVersion: nextStageVersionNumber(roughStage),
      reason: 'rough_open_rework',
    }
  }

  if (modHasVideos || (draftHasVideos && modStage?.status === '进行中')) {
    return {
      stage: modStage,
      inferredKind: modStage.kind,
      nextVersion: nextStageVersionNumber(modStage),
      reason: 'active_modification_stage',
    }
  }

  const fallbackStage = draftStage || reviewStages[0] || null
  const inferredKind = fallbackStage?.kind || '视频初稿'
  return {
    stage: fallbackStage,
    inferredKind,
    nextVersion: fallbackStage ? nextStageVersionNumber(fallbackStage) : 1,
    reason: draftHasVideos ? 'existing_draft_next_version' : 'default_draft_stage',
  }
}

export function matchReviewUploadTarget(data, input = {}) {
  const projects = Array.isArray(data?.projects) ? data.projects : []
  const stages = Array.isArray(data?.stages) ? data.stages : []

  const rawFileName = String(input.fileName || (input.filePath ? String(input.filePath).replace(/\\/g, '/').split('/').pop() : '') || '').trim()
  const rawBase = stripVideoExtension(rawFileName)
  const cleanedBase = cleanSubjectText(rawFileName)
  const projectHint = String(input.projectHint || '').trim()
  const stageHint = String(input.stageHint || '').trim()
  const dirHints = extractParentDirHint(input.filePath, input.parentDir)
  const fileVersionHint = extractFileVersionHint(rawFileName)

  if (!projects.length) {
    return {
      matched: false,
      reason: 'no_projects',
      fileVersionHint,
      message: '当前工作台还没有任何已有项目。为防止误建杂乱项目，系统未自动新建，请先确认项目名称。',
      candidates: [],
    }
  }

  const scored = projects.map(project => {
    const detail = scoreProjectCandidate(project, {
      projectHint,
      cleanedBase,
      rawBase,
      dirHints,
      contextProjectId: input.contextProjectId || '',
    })
    return { project, ...detail }
  }).sort((a, b) => b.score - a.score || (b.project.updatedAt || '').localeCompare(a.project.updatedAt || ''))

  const formatCandidates = list => list.slice(0, 6).map(item => {
    const stageInfo = inferProjectReviewStage(item.project, stages, { stageHint, fileName: rawFileName })
    return {
      projectId: item.project.id,
      projectName: item.project.name,
      month: item.project.month || '',
      status: item.project.status || '',
      score: item.score,
      matchedTokens: item.matchedTokens,
      suggestedStageId: stageInfo.stage?.id || '',
      suggestedStageKind: stageInfo.inferredKind,
      nextVersion: stageInfo.nextVersion,
    }
  })

  // 若显式传入了 stageId 或 projectId，校验是否与文件名明显冲突（防止误传到旧上下文项目）
  const explicitStage = input.stageId ? stages.find(s => s.id === input.stageId) : null
  const explicitProjectId = input.projectId || explicitStage?.projectId || ''
  if (explicitProjectId) {
    const targetEntry = scored.find(item => item.project.id === explicitProjectId)
    if (!targetEntry) {
      return {
        matched: false,
        reason: 'project_not_found',
        fileVersionHint,
        message: '指定的目标项目不存在或已被删除，请从已有项目中重新确认。',
        candidates: formatCandidates(scored),
      }
    }
    const topOther = scored.find(item => item.project.id !== explicitProjectId)
    if (!input.forceExplicit &&
        targetEntry.lexicalScore === 0 &&
        topOther &&
        topOther.lexicalScore >= 56) {
      return {
        matched: false,
        reason: 'explicit_target_conflict',
        fileVersionHint,
        message: `视频文件「${rawFileName || projectHint}」看起来属于已有项目「${topOther.project.name}」，与传入的项目「${targetEntry.project.name}」不一致，已拦截防传错。请确认目标项目后再上传。`,
        candidates: formatCandidates([topOther, targetEntry, ...scored.filter(s => s !== topOther && s !== targetEntry)]),
      }
    }
    const stagePlan = inferProjectReviewStage(targetEntry.project, stages, {
      stageId: explicitStage?.id || '',
      stageHint,
      fileName: rawFileName,
      contextStageId: input.contextStageId || '',
    })
    const activeCount = stagePlan.stage?.videos?.length || 0
    return {
      matched: true,
      confidence: 'explicit',
      score: Math.max(targetEntry.score, 100),
      matchedTokens: targetEntry.matchedTokens,
      fileVersionHint,
      project: {
        id: targetEntry.project.id,
        name: targetEntry.project.name,
        month: targetEntry.project.month || '',
        status: targetEntry.project.status || '',
      },
      stage: stagePlan.stage ? {
        id: stagePlan.stage.id,
        kind: stagePlan.stage.kind,
        name: stagePlan.stage.name || stagePlan.stage.kind,
        status: stagePlan.stage.status || '',
        activeVideoCount: activeCount,
      } : null,
      inferredStageKind: stagePlan.inferredKind,
      stageMatchReason: stagePlan.reason,
      needCreateStage: !stagePlan.stage,
      nextVersion: stagePlan.nextVersion,
      willReplaceOldest: null,
      candidates: formatCandidates(scored.filter(s => s.score > 0)),
    }
  }

  const top = scored[0]
  const second = scored[1]
  if (!top || top.score < 45) {
    return {
      matched: false,
      reason: 'no_confident_match',
      fileVersionHint,
      message: `未能在已有项目中找到与「${projectHint || rawFileName || '待传视频'}」明确匹配的项目（系统不会自动乱建新项目）。请从以下已有项目中确认要上传到哪一个：`,
      candidates: formatCandidates(scored),
    }
  }

  if (second && second.lexicalScore >= 45 && (top.score - second.score) < 15) {
    return {
      matched: false,
      reason: 'ambiguous_project',
      fileVersionHint,
      message: `匹配到多个名称相近的已有项目（「${top.project.name}」与「${second.project.name}」），为避免传错位置，请明确指定 projectId 后上传：`,
      candidates: formatCandidates(scored.filter(s => s.score >= 40)),
    }
  }

  const stagePlan = inferProjectReviewStage(top.project, stages, {
    stageHint,
    fileName: rawFileName,
    contextStageId: input.contextStageId || '',
  })
  const activeCount = stagePlan.stage?.videos?.length || 0

  return {
    matched: true,
    confidence: top.score >= 80 ? 'high' : 'medium',
    score: top.score,
    matchedTokens: top.matchedTokens,
    fileVersionHint,
    project: {
      id: top.project.id,
      name: top.project.name,
      month: top.project.month || '',
      status: top.project.status || '',
    },
    stage: stagePlan.stage ? {
      id: stagePlan.stage.id,
      kind: stagePlan.stage.kind,
      name: stagePlan.stage.name || stagePlan.stage.kind,
      status: stagePlan.stage.status || '',
      activeVideoCount: activeCount,
    } : null,
    inferredStageKind: stagePlan.inferredKind,
    stageMatchReason: stagePlan.reason,
    needCreateStage: !stagePlan.stage,
    nextVersion: stagePlan.nextVersion,
    willReplaceOldest: null,
    candidates: formatCandidates(scored.filter(s => s.score > 0)),
  }
}
