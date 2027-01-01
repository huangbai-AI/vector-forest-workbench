import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fail, readJson, storagePrefix, writeJson } from './storage.mjs'
import { readDeals } from './deals.mjs'
import { addTopic, readTopics } from './topics.mjs'
import {
  assertTaskAttemptActive,
  collectActiveDealsForCuration,
  commitJobRunAtomic,
  DEFAULT_AI_CURATION,
  DEFAULT_SUMMARY_CONFIG,
  isReservedOpsRunId,
  normalizeAiCurationConfig,
  normalizeSummaryRuleConfig,
  readWeeklyHotConfig,
} from './ops-monitor.mjs'
import {
  cleanScrapedTitleNoise,
  isGenericSystemRecommendationText,
  isOpenSourceTopic,
  isSystemTopicSourceType,
  itemActiveWeeks,
  itemCollectedDate,
  normalizeTopicTags,
  normalizeTopicTypeTags,
  resolveDisplayTopicTitle,
  resolveTopicAiSummary,
  sanitizeTopicWording,
  shanghaiDate,
  sourceLabel,
  topicMemberNames,
  topicWeekEnd,
  topicWeekLabel,
  topicWeekStart,
} from './src/topic-week.js'

const summariesPath = storagePrefix + 'topic-weekly-summaries.json'
const emptySummaries = () => ({ revision: 0, summaries: [] })
const MAX_STORED_WEEKLY_SUMMARIES = 32
const WEIGHT_BONUS = { high: 2, medium: 1, low: 0 }

let summaryWrites = Promise.resolve()

function queueSummaryWrite(updater) {
  const op = summaryWrites.then(() => updater())
  summaryWrites = op.catch(() => {})
  return op
}

const cleanStr = (val, max = 300) =>
  typeof val === 'string'
    ? val.replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
    : ''

const cleanId = (val, max = 80, fallback = '') => {
  if (typeof val !== 'string') return fallback
  const s = val.trim().replace(/[^A-Za-z0-9:_-]/g, '').slice(0, max)
  return s || fallback
}

function normalizeTitleKey(title) {
  return String(title || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
}

function resolveServerGeminiApiKey() {
  const envKey = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim()
  if (envKey) return envKey
  const candidates = [
    join(homedir(), '.vf-gemini-api-key'),
    join(homedir(), '.config', 'vf-worker', 'gemini_api_key'),
    join(homedir(), '.gemini', 'api_key'),
  ]
  for (const fp of candidates) {
    try {
      if (existsSync(fp)) {
        const txt = readFileSync(fp, 'utf8').trim()
        if (txt && !txt.includes('\n') && txt.length >= 20) return txt
      }
    } catch {}
  }
  return ''
}

function resolveGeminiModelChain(preferred = '') {
  const cleanPref = cleanStr(preferred, 80)
  const lower = cleanPref.toLowerCase()
  const mapped = (lower.includes('neon') || lower === 'pro') ? 'gemini-3.1-pro-preview' : cleanPref
  const defaults = ['gemini-3.1-pro-preview', 'gemini-2.5-flash', 'gemini-3.1-flash-lite-preview']
  return [...new Set([mapped, ...defaults].filter(Boolean))]
}

function parseJsonObjectFromText(rawText) {
  const str = String(rawText || '').trim()
  if (!str) return null
  const stripped = str.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
  try {
    const parsed = JSON.parse(stripped)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
  } catch {}
  const matched = stripped.match(/\{[\s\S]*\}/)
  if (matched) {
    try {
      const parsed = JSON.parse(matched[0])
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {}
  }
  return null
}

function projectRefItemForSummary(item, categoryWeights = {}) {
  const displayTitle = sanitizeTopicWording(
    resolveDisplayTopicTitle(item) || cleanScrapedTitleNoise(item.title || '') || '未命名参考素材'
  )
  const aiSummary = resolveTopicAiSummary(item)
  const typeTags = normalizeTopicTypeTags(item.typeTags)
  const tools = Array.isArray(item.toolsMentioned)
    ? [...new Set(item.toolsMentioned.map(t => cleanStr(t, 40)).filter(Boolean))].slice(0, 6)
    : []
  const manualRecs = (item.recommendations || [])
    .filter(r => r && !isSystemTopicSourceType(r.sourceType) && !isGenericSystemRecommendationText(r.text, item))
    .map(r => `${r.author || '成员'}：${sanitizeTopicWording(cleanStr(r.text, 160))}`)
    .slice(0, 3)

  const bestCatWeight = typeTags.reduce((best, t) => Math.max(best, WEIGHT_BONUS[categoryWeights[t]] ?? 1), 1)
  const likesNum = Number(item.likes) || 0
  const hasRichBreakdown = Boolean(item.longDescription || item.whatItDoes || item.whyItsGood)
  const rankScore =
    bestCatWeight * 18 +
    (manualRecs.length > 0 ? 16 : 0) +
    (hasRichBreakdown ? 10 : 0) +
    Math.min(20, Math.log10(Math.max(10, likesNum)) * 4)

  return {
    id: item.id,
    title: displayTitle,
    platform: sourceLabel(item.url, item),
    author: cleanStr(item.sourceAuthor || '', 60),
    isRepo: isOpenSourceTopic(item),
    likes: likesNum,
    collectedOn: itemCollectedDate(item),
    recommenders: topicMemberNames(item),
    typeTags: typeTags.length ? typeTags : ['AI内容'],
    tools,
    summary: sanitizeTopicWording(cleanStr(aiSummary || item.sourceDescription || '', 320)),
    hook: sanitizeTopicWording(cleanStr(item.whatItDoes || '', 180)),
    method: sanitizeTopicWording(cleanStr(item.whatItTeaches || '', 180)),
    highlight: sanitizeTopicWording(cleanStr(item.whyItsGood || '', 180)),
    manualNotes: manualRecs,
    matchedDeals: Array.isArray(item.matchedDeals) ? item.matchedDeals.slice(0, 2) : [],
    rankScore,
  }
}

function selectTargetWeekAndReferences(allItems, summaryConfig, explicitWeekStart = '', nowMs = Date.now(), options = {}) {
  const todayStr = shanghaiDate(new Date(nowMs))
  const currentWeek = topicWeekStart(todayStr)
  const requestedWeek = explicitWeekStart && /^\d{4}-\d{2}-\d{2}$/.test(explicitWeekStart.trim())
    ? topicWeekStart(explicitWeekStart.trim())
    : ''

  const activeRefs = allItems.filter(it => it && !it.deletedAt && it.category !== '选题')
  const existingTopics = allItems.filter(it => it && !it.deletedAt && it.category === '选题')

  // 对已被正式选题关联引用过的参考卡与参考组合建立集合，供重新总结时排重与降权
  const alreadyAdoptedRefIds = new Set()
  const alreadyAdoptedCombos = new Set()
  for (const tp of existingTopics) {
    if (Array.isArray(tp.referenceTopicIds) && tp.referenceTopicIds.length > 0) {
      const cleanRefs = [...new Set(tp.referenceTopicIds.filter(Boolean))].sort()
      if (cleanRefs.length > 0) {
        alreadyAdoptedCombos.add(cleanRefs.join('+'))
        for (const rid of cleanRefs) alreadyAdoptedRefIds.add(rid)
      }
    }
  }

  let targetWeekStart = requestedWeek || currentWeek
  let primaryRefs = []

  if (summaryConfig.scope === 'recent_7d' || summaryConfig.scope === 'recent_14d') {
    const windowDays = summaryConfig.scope === 'recent_14d' ? 14 : 7
    const anchorEnd = requestedWeek ? topicWeekEnd(requestedWeek) : todayStr
    const cutoffStr = new Date(Date.parse(anchorEnd + 'T00:00:00Z') - (windowDays - 1) * 86400000)
      .toISOString()
      .slice(0, 10)
    primaryRefs = activeRefs.filter(it => {
      const d = itemCollectedDate(it)
      return d >= cutoffStr && d <= anchorEnd
    })
  } else {
    primaryRefs = activeRefs.filter(it => itemActiveWeeks(it).includes(targetWeekStart))
    // 周四清晨刚跨周且新周尚无抓取入库时，若未强制指定周表，自动总结刚收官的上一周素材供周四选题会使用
    if (!requestedWeek && primaryRefs.length === 0) {
      const prevWeek = new Date(Date.parse(currentWeek + 'T00:00:00Z') - 7 * 86400000)
        .toISOString()
        .slice(0, 10)
      const prevWeekRefs = activeRefs.filter(it => itemActiveWeeks(it).includes(prevWeek))
      if (prevWeekRefs.length > 0) {
        targetWeekStart = prevWeek
        primaryRefs = prevWeekRefs
      }
    }
  }

  // 当本周暂未新增参考、但用户在选题中台主动点击「按近期参考生成简报」时，保留目标周归属并回退汇总近期沉淀参考
  if (primaryRefs.length === 0 && options.fallbackRecentWhenEmpty && activeRefs.length > 0) {
    const prevWeek = new Date(Date.parse(targetWeekStart + 'T00:00:00Z') - 7 * 86400000)
      .toISOString()
      .slice(0, 10)
    const prevWeekRefs = activeRefs.filter(it => itemActiveWeeks(it).includes(prevWeek))
    if (prevWeekRefs.length > 0) {
      primaryRefs = prevWeekRefs
    } else {
      primaryRefs = [...activeRefs]
        .sort((a, b) => String(itemCollectedDate(b) || b.createdAt || '').localeCompare(String(itemCollectedDate(a) || a.createdAt || '')))
        .slice(0, 30)
    }
  }

  const primaryIdSet = new Set(primaryRefs.map(it => it.id))
  const historyCutoffStr = new Date(Date.parse(targetWeekStart + 'T00:00:00Z') - 180 * 86400000)
    .toISOString()
    .slice(0, 10)
  const historyPoolRaw = summaryConfig.includeHistoryRecall
    ? activeRefs.filter(it => !primaryIdSet.has(it.id) && itemCollectedDate(it) >= historyCutoffStr)
    : []

  return {
    targetWeekStart,
    targetWeekEnd: topicWeekEnd(targetWeekStart),
    targetWeekLabel: topicWeekLabel(targetWeekStart),
    primaryRefs,
    historyPoolRaw,
    existingTopics,
    alreadyAdoptedRefIds,
    alreadyAdoptedCombos,
  }
}

export async function prepareWeeklySummaryContext(input = {}, nowMs = Date.now()) {
  const [topicsData, weeklyHotConfig, dealsData] = await Promise.all([
    readTopics(),
    readWeeklyHotConfig(),
    readDeals().catch(() => ({ items: [] })),
  ])

  const matchedRule = input?.ruleId && Array.isArray(weeklyHotConfig?.rules)
    ? weeklyHotConfig.rules.find(r => r && r.id === input.ruleId)
    : (Array.isArray(weeklyHotConfig?.rules) ? weeklyHotConfig.rules.find(r => r && r.mode === 'summary') : null)

  const summaryConfig = normalizeSummaryRuleConfig(
    input?.summaryConfig || input,
    matchedRule?.summaryConfig || DEFAULT_SUMMARY_CONFIG,
    false,
  )
  const aiCuration = normalizeAiCurationConfig(
    input?.aiCuration,
    weeklyHotConfig?.aiCuration || DEFAULT_AI_CURATION,
    false,
  )
  const activeDeals = aiCuration.linkActiveDeals !== false
    ? collectActiveDealsForCuration(dealsData?.items || [], aiCuration.dealWindowDays, nowMs)
    : []

  const allItems = Array.isArray(topicsData?.items) ? topicsData.items : []
  const selected = selectTargetWeekAndReferences(
    allItems,
    summaryConfig,
    typeof input?.weekStart === 'string' ? input.weekStart : '',
    nowMs,
    { fallbackRecentWhenEmpty: Boolean(input?.fallbackRecentWhenEmpty) },
  )

  const projectedPrimary = selected.primaryRefs
    .map(it => projectRefItemForSummary(it, aiCuration.categoryWeights))
    .sort((a, b) => b.rankScore - a.rankScore)
    .slice(0, 45)

  const primaryTypeSet = new Set(projectedPrimary.flatMap(it => it.typeTags))
  const primaryToolSet = new Set(projectedPrimary.flatMap(it => it.tools.map(t => t.toLowerCase())))

  const projectedHistory = selected.historyPoolRaw
    .map(it => {
      const proj = projectRefItemForSummary(it, aiCuration.categoryWeights)
      const toolOverlap = proj.tools.some(t => primaryToolSet.has(t.toLowerCase())) ? 10 : 0
      const catOverlap = proj.typeTags.some(t => primaryTypeSet.has(t)) ? 5 : 0
      return { ...proj, rankScore: proj.rankScore + toolOverlap + catOverlap }
    })
    .sort((a, b) => b.rankScore - a.rankScore)
    .slice(0, 18)

  const existingTopicsDigest = selected.existingTopics
    .slice(0, 60)
    .map(tp => ({
      id: tp.id,
      title: sanitizeTopicWording(resolveDisplayTopicTitle(tp) || tp.title || ''),
      angle: sanitizeTopicWording(cleanStr(tp.angle || '', 120)),
      description: sanitizeTopicWording(cleanStr(tp.description || '', 160)),
      decision: tp.meetingDecision || '候选',
      ...(Array.isArray(tp.referenceTopicIds) && tp.referenceTopicIds.length > 0
        ? { referenceTopicIds: tp.referenceTopicIds.slice(0, 8) }
        : {}),
    }))
    .filter(tp => tp.title)

  return {
    ok: true,
    weekStart: selected.targetWeekStart,
    weekEnd: selected.targetWeekEnd,
    weekLabel: selected.targetWeekLabel,
    summaryConfig,
    aiCuration: {
      model: aiCuration.model,
      profilePrompt: aiCuration.profilePrompt,
      categoryWeights: aiCuration.categoryWeights,
      linkActiveDeals: aiCuration.linkActiveDeals,
      dealWindowDays: aiCuration.dealWindowDays,
    },
    activeDeals,
    analyzedRefCount: selected.primaryRefs.length,
    historyRecallCount: projectedHistory.length,
    excludedExistingTopicsCount: existingTopicsDigest.length,
    alreadyAdoptedRefIds: [...selected.alreadyAdoptedRefIds],
    alreadyAdoptedCombos: [...selected.alreadyAdoptedCombos],
    primaryReferences: projectedPrimary,
    historyReferences: projectedHistory,
    existingTopics: existingTopicsDigest,
  }
}

function buildWeeklySummaryPrompt(ctx) {
  const weightsDesc = Object.entries(ctx.aiCuration?.categoryWeights || {})
    .map(([k, v]) => `${k}:${v === 'high' ? '高权重' : v === 'low' ? '低权重' : '中权重'}`)
    .join('、')

  return [
    '你是黄白团队的资深选题策划主编。请通读本周选题中台【参考库】收录的高表现素材（以及补充召回的历史高赞参考），结合账号选品标准与待拍商单，生成一份高质量的《本周选题分析总结简报》。',
    '',
    '【写作与策划硬性要求】',
    '1. 严格遵循黄白口语化实操表达：禁用“接得住”“不会串”等生硬词（改用“完全搞得定”“一直保持一致”“前后统一”等自然大白话），避免空洞套话与英文术语堆砌。',
    '2. 重点做「跨参考组合提案 + 历史排重」：不要把单条视频换个标题复述一遍！优先把 2～3 条互补的参考组合起来（例如：主参考借前 3 秒惊艳成果或戏剧反差钩子，辅助参考借 3 步实操方法、开源工具或验证环节）；单条素材本身极具独立爆款改编价值时也可单条深挖。',
    '3. 严格与【已有正式选题库】排重：凡是已有正式选题拍过或定过题的相同切口，必须换全新场景、新案例或跳过。',
    '4. 若【近期 30 天待拍商单】非空且本周素材有自然贴合的切口，可在提案中安排 1～2 个 `track: "deal_match"` 的商单匹配选题，并填入真实 `matchedDeal`；不贴合绝不硬凑。',
    `5. 本次共需生成 ${ctx.summaryConfig.proposalCount} 个方向明显不同、看完就能直接上选题会拍板的候选选题提案。`,
    '6. `references` 中的 `topicId` 必须 100% 原样取自下方提供的参考素材 `id`，严禁编造任何不存在的 ID！',
    '',
    '【账号定位与品类权重】',
    `品类权重：${weightsDesc}`,
    ctx.aiCuration?.profilePrompt || '',
    '',
    `【目标周表】${ctx.weekLabel}（本周新参考 ${ctx.analyzedRefCount} 条，历史补充参考 ${ctx.historyRecallCount} 条）`,
    '',
    '【近期 30 天待拍商单（可选匹配）】',
    ctx.activeDeals?.length ? JSON.stringify(ctx.activeDeals) : '当前无待匹配商单',
    '',
    '【已有正式选题库（必须严格排重）】',
    ctx.existingTopics?.length ? JSON.stringify(ctx.existingTopics) : '当前暂无历史正式选题',
    '',
    '【本周新增参考素材池（主力素材）】',
    JSON.stringify(ctx.primaryReferences),
    '',
    '【历史高表现补充参考池（仅作辅助组合搭配）】',
    ctx.historyReferences?.length ? JSON.stringify(ctx.historyReferences) : '[]',
    '',
    '请仅输出合法的 JSON 对象（不要包裹 Markdown 代码块以外的解释文字），结构如下：',
    JSON.stringify({
      trendOverview: '120～240字：总结本周参考库里最突出的工具风向、高频爆款开头形式与值得立刻跟进的机会点',
      hotKeywords: ['本周高频工具或玩法词1', '词2', '词3', '词4'],
      proposals: [
        {
          title: '有网感且一眼看懂成果的暂定选题标题（14～34字）',
          track: 'self_media 或 deal_match',
          matchedDeal: { dealId: '若为 deal_match 填对应商单 id，否则 null', client: '品牌名', title: '合作标题' },
          typeTags: ['AIGC教程 / VibeCoding教程 / 设计教程 / AI办公教程 / AI内容 / 其他灵感 之一或之二'],
          angle: '一句话说清切入角度与差异化巧思（20～60字）',
          description: '完整选题描述（80～220字）：写清前 3 秒开头展示什么视觉反差或成果、中间用什么真实素材分几步演示什么核心动作、结尾打开什么验证效果',
          tags: ['涉及工具或标签1', '标签2'],
          references: [
            { topicId: '真实参考素材id', role: '主参考', borrowPoint: '具体借什么（如：借前3秒普通随拍秒变印刷级海报的揭晓反差）' },
            { topicId: '真实参考素材id', role: '辅助参考', borrowPoint: '具体借什么（如：借三步提示词拆解与前后细节对比节奏）' },
          ],
        },
      ],
    }),
  ].join('\n')
}

async function callServerGeminiWeeklySummary(ctx) {
  if (process.env.WORKBENCH_SKIP_AI_CLI === '1') return null
  const apiKey = resolveServerGeminiApiKey()
  if (!apiKey) return null

  const prompt = buildWeeklySummaryPrompt(ctx)
  const models = resolveGeminiModelChain(ctx.aiCuration?.model)
  const baseUrl = (process.env.VF_GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/$/, '')

  for (const model of models) {
    try {
      const res = await fetch(`${baseUrl}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.45,
            responseMimeType: 'application/json',
          },
        }),
        signal: AbortSignal.timeout(38000),
      })
      if (!res.ok) continue
      const payload = await res.json().catch(() => null)
      const text = payload?.candidates?.[0]?.content?.parts?.map(p => p?.text || '').join('\n') || ''
      const parsed = parseJsonObjectFromText(text)
      if (parsed && Array.isArray(parsed.proposals) && parsed.proposals.length > 0) {
        return { parsed, model }
      }
    } catch {
      continue
    }
  }
  return null
}

function matchDealForReferenceGroup(refs, activeDeals = []) {
  if (!Array.isArray(activeDeals) || activeDeals.length === 0) return null
  for (const ref of refs) {
    if (Array.isArray(ref.matchedDeals) && ref.matchedDeals.length > 0) {
      const hit = ref.matchedDeals[0]
      const matched = activeDeals.find(d => (hit.dealId && d.id === hit.dealId) || (hit.client && d.client === hit.client))
      if (matched) return { dealId: matched.id, client: matched.client, title: matched.title }
    }
  }
  const combinedHay = refs
    .map(r => [r.title, r.summary, ...(r.tools || []), ...(r.typeTags || [])].join(' '))
    .join(' ')
    .toLowerCase()
  for (const deal of activeDeals) {
    const tokens = [deal.client, deal.title]
      .flatMap(s => String(s || '').split(/[\s/、,，·-]+/))
      .map(s => s.trim().toLowerCase())
      .filter(s => s.length >= 2)
    if (tokens.some(tok => combinedHay.includes(tok))) {
      return { dealId: deal.id, client: deal.client, title: deal.title }
    }
  }
  return null
}

function referenceComboSignature(refs = []) {
  const ids = [...new Set(
    (Array.isArray(refs) ? refs : [])
      .map(r => (typeof r === 'string' ? r : r?.topicId || ''))
      .filter(Boolean)
  )].sort()
  return ids.join('+')
}

function buildCleanHeuristicProposalTitle(rawLeadTitle, primaryTool = '', hasPartner = false, existingTitleKeys = new Set()) {
  let base = String(rawLeadTitle || '')
    .replace(/^[【\[（(][^】\]）)]{1,16}[】\]）)]\s*/, '')
    .replace(/[！!？?。.…~～]+$/g, '')
    .trim()
  if (!base) base = '本周高表现灵感实操选题'

  // 仅当原题超长（>38字）且存在自然标点分句时，取前半完整分句，绝不按固定字数硬截断半个词
  if (base.length > 38) {
    const clauseParts = base.split(/[：:|｜，,、—]/).map(s => s.trim()).filter(Boolean)
    if (clauseParts[0] && clauseParts[0].length >= 12 && clauseParts[0].length <= 36) {
      base = clauseParts[0]
    }
  }

  const tool = String(primaryTool || '').trim()
  const alreadyMentionsTool = Boolean(tool && base.toLowerCase().includes(tool.toLowerCase()))
  const startsWithActionOrNumber = /^(?:用|把|给|让|从|将|普通|零基础|手把手|[\d一二三四五六七八九十百两半]+(?:分钟|步|招|个|款|秒|天|小时))/.test(base)
  const endsWithFormatNoun = /(?:实测|教程|全过程|全流程|方法|拆解|指南|实战|对比|实验|复刻|玩法|小工具|工作流)$/.test(base)

  let candidate = ''
  if (tool && !alreadyMentionsTool) {
    if (startsWithActionOrNumber) {
      candidate = `${tool} 实战：${base}`
    } else {
      candidate = `用 ${tool} 实测：${base}`
    }
  } else if (endsWithFormatNoun) {
    candidate = `${hasPartner ? '多参考组合：' : '三步实操：'}${base}`
  } else {
    candidate = `${base}：${hasPartner ? '多参考组合实操' : '三步实操与效果验证'}`
  }

  if (existingTitleKeys.has(normalizeTitleKey(candidate))) {
    return ''
  }
  return sanitizeTopicWording(candidate)
}

export function buildHeuristicWeeklySummary(ctx) {
  const primary = Array.isArray(ctx.primaryReferences) ? ctx.primaryReferences : []
  const history = Array.isArray(ctx.historyReferences) ? ctx.historyReferences : []
  const existingTitleKeys = new Set((ctx.existingTopics || []).map(t => normalizeTitleKey(t.title)).filter(Boolean))
  const adoptedRefIdSet = new Set(Array.isArray(ctx.alreadyAdoptedRefIds) ? ctx.alreadyAdoptedRefIds : [])
  const adoptedComboSet = new Set(Array.isArray(ctx.alreadyAdoptedCombos) ? ctx.alreadyAdoptedCombos : [])
  for (const tp of ctx.existingTopics || []) {
    if (Array.isArray(tp.referenceTopicIds) && tp.referenceTopicIds.length > 0) {
      adoptedComboSet.add(referenceComboSignature(tp.referenceTopicIds))
      for (const rid of tp.referenceTopicIds) adoptedRefIdSet.add(rid)
    }
  }
  const desiredCount = Math.max(2, Math.min(12, Number(ctx.summaryConfig?.proposalCount) || 5))

  if (primary.length === 0) {
    return {
      generationMode: 'heuristic',
      model: 'local-synthesizer',
      trendOverview: `${ctx.weekLabel} 当前参考库暂无新增素材。可先运行关键词检索、慢速刷流或开源榜单抓取后再重新生成本周选题总结简报。`,
      hotKeywords: [],
      proposals: [],
    }
  }

  // 统计本周高频工具词、内容分类与平台分布
  const toolCounts = new Map()
  const catCounts = new Map()
  const platCounts = new Map()
  for (const ref of primary) {
    platCounts.set(ref.platform, (platCounts.get(ref.platform) || 0) + 1)
    for (const cat of ref.typeTags || []) {
      catCounts.set(cat, (catCounts.get(cat) || 0) + 1)
    }
    for (const tool of ref.tools || []) {
      const key = tool.trim()
      if (key) toolCounts.set(key, (toolCounts.get(key) || 0) + 1)
    }
  }

  const topTools = [...toolCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k]) => k)
  const topCats = [...catCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, c]) => `${k}（${c}条）`)
  const topPlats = [...platCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, c]) => `${k} ${c} 条`)
  const hotKeywords = [...new Set([...topTools, ...[...catCounts.keys()].slice(0, 3)])].slice(0, 6)

  const usedPrimaryIds = new Set()
  const proposals = []
  const nonDupTitlePool = primary.filter(ref => !existingTitleKeys.has(normalizeTitleKey(ref.title)))
  const baseCandidates = nonDupTitlePool.length > 0 ? nonDupTitlePool : primary
  // 已被正式选题采纳引用过的参考素材不再拆出拼凑假新题，仅对尚未采纳的参考素材生成新候选提案
  const orderedPool = baseCandidates.filter(ref => !adoptedRefIdSet.has(ref.id))

  for (const lead of orderedPool) {
    if (proposals.length >= desiredCount) break
    if (usedPrimaryIds.has(lead.id)) continue

    const leadCat = lead.typeTags?.[0] || 'AIGC教程'
    const leadToolsLower = new Set((lead.tools || []).map(t => t.toLowerCase()))

    // 寻找 1 条互补辅助参考（优先未采纳且同工具/同品类但不同平台或形态的素材，且避开已采纳的相同参考组合）
    const canPairWith = other => {
      if (!other || other.id === lead.id || usedPrimaryIds.has(other.id) || adoptedRefIdSet.has(other.id)) return false
      const combo = referenceComboSignature([lead.id, other.id])
      return !adoptedComboSet.has(combo)
    }

    const partnerFromPrimary = orderedPool.find(other =>
      canPairWith(other) &&
      (
        (other.tools || []).some(t => leadToolsLower.has(t.toLowerCase())) ||
        (other.typeTags || []).includes(leadCat)
      ) &&
      (other.platform !== lead.platform || other.isRepo !== lead.isRepo || Boolean(other.method) !== Boolean(lead.method))
    ) || orderedPool.find(other =>
      canPairWith(other) &&
      (other.typeTags || []).includes(leadCat) &&
      (other.platform !== lead.platform || other.isRepo !== lead.isRepo)
    )

    const partnerFromHistory = !partnerFromPrimary
      ? history.find(h =>
        h.id !== lead.id &&
        !adoptedRefIdSet.has(h.id) &&
        !adoptedComboSet.has(referenceComboSignature([lead.id, h.id])) &&
        ((h.tools || []).some(t => leadToolsLower.has(t.toLowerCase())) || (h.typeTags || []).includes(leadCat))
      )
      : null

    const partner = partnerFromPrimary || partnerFromHistory || null
    const singleCombo = referenceComboSignature([lead.id])
    if (!partner && adoptedComboSet.has(singleCombo)) {
      continue
    }

    const groupRefs = partner ? [lead, partner] : [lead]
    const matchedDeal = matchDealForReferenceGroup(groupRefs, ctx.activeDeals)
    const mergedTools = [...new Set(groupRefs.flatMap(r => r.tools || []))].slice(0, 4)
    const proposedTitle = buildCleanHeuristicProposalTitle(
      lead.title,
      mergedTools[0] || '',
      Boolean(partner),
      existingTitleKeys,
    )
    if (!proposedTitle) continue

    usedPrimaryIds.add(lead.id)
    if (partnerFromPrimary) {
      const remainingUnused = orderedPool.filter(x => !usedPrimaryIds.has(x.id) && x.id !== partnerFromPrimary.id).length
      const remainingSlots = desiredCount - (proposals.length + 1)
      if (remainingUnused >= remainingSlots || orderedPool.length > proposals.length + 1) {
        usedPrimaryIds.add(partnerFromPrimary.id)
      }
    }
    adoptedComboSet.add(referenceComboSignature(groupRefs.map(r => r.id)))
    existingTitleKeys.add(normalizeTitleKey(proposedTitle))

    const leadHook = lead.hook || lead.highlight || lead.summary || `展示「${lead.title}」的核心成果反差`
    const methodPart = partner
      ? (partner.method || partner.highlight || partner.summary || `结合「${partner.title}」的实操工作流拆解关键步骤`)
      : (lead.method || lead.summary || '拆解成普通创作者三步就能跟着做完的实操流程')
    const dealTail = matchedDeal
      ? `同时自然融入「${matchedDeal.client}」的核心产品能力完成实测交付。`
      : '结尾直接用我们自己的真实素材做前后同框对比验证。'

    const description = sanitizeTopicWording(
      `开头前 3 秒直接切入高反差成果画面（${leadHook.replace(/[。.]+$/, '')}）；中间用真实任务素材演示核心方法（${methodPart.replace(/[。.]+$/, '')}），把关键参数和容易踩坑的地方讲透；${dealTail}`
    )
    const angle = sanitizeTopicWording(
      partner
        ? `借「${lead.platform}」高赞案例做开头视觉钩子，搭配「${partner.platform}」参考补齐实操落地步骤`
        : `提炼「${lead.platform}」高表现案例的反差揭晓结构，换成黄白自己的实操素材做三步教学`
    )

    const references = [
      {
        topicId: lead.id,
        role: '主参考',
        borrowPoint: sanitizeTopicWording(
          lead.highlight || lead.hook || `借这条 ${lead.platform} 高表现素材的前 3 秒成果展示与切入反差`
        ).slice(0, 180),
      },
      ...(partner ? [{
        topicId: partner.id,
        role: partnerFromHistory ? '历史补充参考' : '辅助参考',
        borrowPoint: sanitizeTopicWording(
          partner.method || partner.highlight || `借这条素材的具体操作演示与验证结构做互补`
        ).slice(0, 180),
      }] : []),
    ]

    proposals.push({
      id: `prop-${randomUUID().slice(0, 8)}`,
      title: sanitizeTopicWording(proposedTitle),
      track: matchedDeal ? 'deal_match' : 'self_media',
      matchedDeal,
      typeTags: normalizeTopicTypeTags([...new Set(groupRefs.flatMap(r => r.typeTags || []))]).slice(0, 2),
      angle,
      description,
      tags: normalizeTopicTags([...mergedTools, leadCat]).slice(0, 6),
      references,
    })
  }

  const dealHint = proposals.some(p => p.track === 'deal_match')
    ? `并已结合近期活跃商单匹配了 ${proposals.filter(p => p.track === 'deal_match').length} 个合作切入方向。`
    : '所有提案均已与正式选题库现有记录完成排重。'

  const trendOverview = sanitizeTopicWording([
    `本期共汇总分析参考库 ${ctx.analyzedRefCount} 条素材（主要来自 ${topPlats.join('、') || '多平台'}），内容集中在 ${topCats.join('、') || 'AI 实操案例'}。`,
    topTools.length > 0 ? `高频出现的工具与技术点包括 ${topTools.slice(0, 4).join('、')}。` : '',
    `整体高表现内容呈现出“前 3 秒直接给结果反差 + 极简步数可照做”的特征，已为你组合提炼出 ${proposals.length} 个可直接上会讨论的候选选题，${dealHint}`,
  ].filter(Boolean).join(''))

  return {
    generationMode: 'heuristic',
    model: 'local-synthesizer',
    trendOverview,
    hotKeywords,
    proposals,
  }
}

function normalizeAndValidateProposals(rawProposals, validRefMap, activeDeals = [], fallbackPool = []) {
  const dealsById = new Map((activeDeals || []).map(d => [d.id, d]))
  const dealsByClient = new Map((activeDeals || []).map(d => [String(d.client || '').toLowerCase(), d]))
  const out = []
  const seenTitles = new Set()

  for (const raw of Array.isArray(rawProposals) ? rawProposals : []) {
    if (!raw || typeof raw !== 'object') continue
    const title = sanitizeTopicWording(cleanStr(raw.title, 120))
    if (!title || title.length < 4) continue
    const titleKey = normalizeTitleKey(title)
    if (!titleKey || seenTitles.has(titleKey)) continue

    let description = sanitizeTopicWording(cleanStr(raw.description, 1500))
    const angle = sanitizeTopicWording(cleanStr(raw.angle, 260))
    if (!description || description.length < 16 || normalizeTitleKey(description) === titleKey) {
      description = sanitizeTopicWording(
        [
          angle ? `切入方向：${angle}。` : '',
          `围绕「${title}」用真实素材展示前 3 秒效果反差、核心三步实操演示与最终成品对比验证。`,
        ].filter(Boolean).join('')
      )
    }

    const validRefs = []
    const seenRefIds = new Set()
    for (const ref of Array.isArray(raw.references) ? raw.references : []) {
      if (!ref || typeof ref !== 'object') continue
      const tid = cleanId(ref.topicId || ref.id || '', 80, '')
      if (!tid || seenRefIds.has(tid) || !validRefMap.has(tid)) continue
      seenRefIds.add(tid)
      const refObj = validRefMap.get(tid)
      validRefs.push({
        topicId: tid,
        role: cleanStr(ref.role, 24) || (validRefs.length === 0 ? '主参考' : '辅助参考'),
        borrowPoint: sanitizeTopicWording(
          cleanStr(ref.borrowPoint || ref.reason, 220) ||
          refObj?.highlight ||
          refObj?.hook ||
          `借「${refObj?.title || '该参考'}」的展示结构与切入亮点`
        ),
      })
      if (validRefs.length >= 4) break
    }

    if (validRefs.length === 0 && fallbackPool.length > 0) {
      const fallbackRef = fallbackPool[out.length % fallbackPool.length]
      if (fallbackRef && validRefMap.has(fallbackRef.id)) {
        validRefs.push({
          topicId: fallbackRef.id,
          role: '主参考',
          borrowPoint: sanitizeTopicWording(
            fallbackRef.highlight || fallbackRef.hook || `借「${fallbackRef.title}」的开头钩子与核心玩法`
          ).slice(0, 220),
        })
      }
    }

    let matchedDeal = null
    if (raw.matchedDeal && typeof raw.matchedDeal === 'object') {
      const did = cleanId(raw.matchedDeal.dealId || raw.matchedDeal.id || '', 80, '')
      const cName = cleanStr(raw.matchedDeal.client, 80)
      const verified = (did && dealsById.get(did)) || (cName && dealsByClient.get(cName.toLowerCase())) || null
      if (verified) {
        matchedDeal = { dealId: verified.id, client: verified.client, title: verified.title }
      } else if (cName) {
        matchedDeal = { dealId: did, client: cName, title: cleanStr(raw.matchedDeal.title, 120) || `${cName}合作项目` }
      }
    }
    const track = (raw.track === 'deal_match' && matchedDeal) ? 'deal_match' : 'self_media'
    const refTypeTags = validRefs.flatMap(r => validRefMap.get(r.topicId)?.typeTags || [])
    const typeTags = normalizeTopicTypeTags(
      Array.isArray(raw.typeTags) && raw.typeTags.length ? raw.typeTags : refTypeTags
    )
    const tags = normalizeTopicTags(raw.tags || []).slice(0, 8)

    seenTitles.add(titleKey)
    out.push({
      id: cleanId(raw.id, 64, '') || `prop-${randomUUID().slice(0, 8)}`,
      title,
      track,
      matchedDeal,
      typeTags: typeTags.length ? typeTags.slice(0, 2) : ['AIGC教程'],
      angle: angle || sanitizeTopicWording(`结合 ${validRefs.length} 条高表现参考组合改编实操选题`),
      description,
      tags,
      references: validRefs,
      adoptedTopicId: cleanId(raw.adoptedTopicId, 80, ''),
      adoptedAt: typeof raw.adoptedAt === 'string' ? raw.adoptedAt : null,
      adoptedBy: raw.adoptedBy && typeof raw.adoptedBy === 'object'
        ? { id: cleanStr(raw.adoptedBy.id, 80), name: cleanStr(raw.adoptedBy.name, 60) }
        : null,
      dismissedAt: typeof raw.dismissedAt === 'string' ? raw.dismissedAt : null,
    })
    if (out.length >= 12) break
  }

  return out
}

export async function readWeeklyTopicSummaries() {
  const { data } = await readJson(summariesPath, emptySummaries)
  const list = Array.isArray(data?.summaries) ? data.summaries.filter(Boolean) : []
  list.sort((a, b) => {
    const wkCmp = String(b.weekStart || '').localeCompare(String(a.weekStart || ''))
    if (wkCmp !== 0) return wkCmp
    return String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || ''))
  })
  return {
    revision: Number(data?.revision) || 0,
    summaries: list,
  }
}

export async function readWeeklyTopicSummariesRevision() {
  const { data } = await readJson(summariesPath, emptySummaries)
  return Number(data?.revision) || 0
}

export async function findWeeklySummaryByRunId(rawRunId) {
  const runId = cleanId(rawRunId, 120, '')
  if (!runId) return null
  const { summaries } = await readWeeklyTopicSummaries()
  return summaries.find(s => s && (s.runId === runId || (Array.isArray(s.recentRunIds) && s.recentRunIds.includes(runId)))) || null
}

export async function saveWeeklyTopicSummary(input = {}, actor = null, preloadedContext = null) {
  if (input.taskId || input.attemptId) {
    await assertTaskAttemptActive(
      cleanId(input.taskId || input.runId || '', 120, ''),
      cleanId(input.attemptId || '', 120, ''),
    )
  }

  const rawRunId = cleanId(input.runId || input.taskId || '', 120, '') || `wsum-run-${Date.now()}-${randomUUID().slice(0, 6)}`
  if (isReservedOpsRunId(rawRunId)) {
    fail('该运行编号为系统保留告警编号，不可用于选题总结任务', 400)
  }

  const ctx = preloadedContext || await prepareWeeklySummaryContext(input)
  const validRefMap = new Map()
  for (const r of [...(ctx.primaryReferences || []), ...(ctx.historyReferences || [])]) {
    if (r?.id) validRefMap.set(r.id, r)
  }
  // 额外允许引用库内任何未删除参考卡，防止跨周引用被误筛掉
  const allTopicsData = await readTopics()
  const activeFormalTopicIdSet = new Set()
  for (const it of allTopicsData?.items || []) {
    if (!it || it.deletedAt) continue
    if (it.category === '选题') {
      activeFormalTopicIdSet.add(it.id)
    } else if (!validRefMap.has(it.id)) {
      validRefMap.set(it.id, projectRefItemForSummary(it, ctx.aiCuration?.categoryWeights || {}))
    }
  }

  let rawProposalsInput = input.proposals
  let rawTrendInput = input.trendOverview
  let rawHotKwInput = input.hotKeywords
  let effectiveGenMode = input.generationMode === 'ai' ? 'ai' : 'heuristic'
  if ((!Array.isArray(rawProposalsInput) || rawProposalsInput.length === 0) && ctx.analyzedRefCount > 0) {
    const fallbackBuilt = buildHeuristicWeeklySummary(ctx)
    rawProposalsInput = fallbackBuilt.proposals
    if (!rawTrendInput) rawTrendInput = fallbackBuilt.trendOverview
    if (!Array.isArray(rawHotKwInput) || rawHotKwInput.length === 0) rawHotKwInput = fallbackBuilt.hotKeywords
    effectiveGenMode = 'heuristic'
  }

  const validatedProposals = normalizeAndValidateProposals(
    rawProposalsInput,
    validRefMap,
    ctx.activeDeals,
    ctx.primaryReferences,
  )

  const trendOverview = sanitizeTopicWording(
    cleanStr(rawTrendInput, 1200) ||
    `本期共分析 ${ctx.analyzedRefCount} 条参考素材，提炼出 ${validatedProposals.length} 个候选选题提案。`
  )
  const hotKeywords = Array.isArray(rawHotKwInput)
    ? [...new Set(rawHotKwInput.map(k => sanitizeTopicWording(cleanStr(k, 40))).filter(Boolean))].slice(0, 10)
    : []

  const nowIso = new Date().toISOString()
  const ruleId = cleanId(input.ruleId || '', 64, '')
  const ruleName = cleanStr(input.ruleName || '', 80) || '本周选题分析总结'
  const triggerSource = input.triggerSource === 'schedule' ? 'schedule' : 'manual'
  const generationMode = effectiveGenMode
  const modelName = cleanStr(input.model || ctx.aiCuration?.model || '', 80) || 'gemini-3.1-pro-preview'

  const savedResult = await queueSummaryWrite(async () => {
    const { data, etag } = await readJson(summariesPath, emptySummaries, true)
    data.summaries = Array.isArray(data.summaries) ? data.summaries : []

    const existingIdx = data.summaries.findIndex(s => s && s.weekStart === ctx.weekStart)
    const prev = existingIdx >= 0 ? data.summaries[existingIdx] : null

    // 保护同一周之前已采纳（且对应正式选题仍未删除）的提案记录不丢失，并剔除将已采纳参考单拆出来的重复克隆提案
    const prevAdopted = Array.isArray(prev?.proposals)
      ? prev.proposals.filter(p => p && p.adoptedTopicId && activeFormalTopicIdSet.has(p.adoptedTopicId))
      : []
    const allAdoptedRefIds = new Set([
      ...(Array.isArray(ctx.alreadyAdoptedRefIds) ? ctx.alreadyAdoptedRefIds : []),
      ...prevAdopted.flatMap(p => (p.references || []).map(r => r?.topicId)).filter(Boolean),
    ])
    const prevDismissedMap = new Map()
    for (const oldP of Array.isArray(prev?.proposals) ? prev.proposals : []) {
      if (oldP && oldP.dismissedAt && !oldP.adoptedTopicId) {
        const tk = normalizeTitleKey(oldP.title)
        const ck = referenceComboSignature(oldP.references)
        if (tk) prevDismissedMap.set(`t:${tk}`, oldP.dismissedAt)
        if (ck) prevDismissedMap.set(`c:${ck}`, oldP.dismissedAt)
      }
    }

    let mergedProposals = validatedProposals.map(p => {
      if (p.adoptedTopicId || p.dismissedAt || input.resetDismissed === true) return p
      const tk = normalizeTitleKey(p.title)
      const ck = referenceComboSignature(p.references)
      const prevDismissedAt = (tk && prevDismissedMap.get(`t:${tk}`)) || (ck && prevDismissedMap.get(`c:${ck}`)) || null
      return prevDismissedAt ? { ...p, dismissedAt: prevDismissedAt } : p
    })

    for (const oldProp of prevAdopted) {
      const oldCombo = referenceComboSignature(oldProp.references)
      const matchIdx = mergedProposals.findIndex(
        p =>
          p.adoptedTopicId === oldProp.adoptedTopicId ||
          normalizeTitleKey(p.title) === normalizeTitleKey(oldProp.title) ||
          (oldCombo && referenceComboSignature(p.references) === oldCombo)
      )
      if (matchIdx >= 0) {
        mergedProposals[matchIdx] = {
          ...mergedProposals[matchIdx],
          id: oldProp.id || mergedProposals[matchIdx].id,
          title: oldProp.title || mergedProposals[matchIdx].title,
          angle: oldProp.angle || mergedProposals[matchIdx].angle,
          description: oldProp.description || mergedProposals[matchIdx].description,
          adoptedTopicId: oldProp.adoptedTopicId,
          adoptedAt: oldProp.adoptedAt,
          adoptedBy: oldProp.adoptedBy,
          dismissedAt: null,
        }
      } else {
        mergedProposals.unshift(oldProp)
      }
    }

    // 过滤掉未采纳但全部引用参考均已被正式选题采纳覆盖的拆分克隆提案
    mergedProposals = mergedProposals.filter(p => {
      if (!p) return false
      if (p.adoptedTopicId && activeFormalTopicIdSet.has(p.adoptedTopicId)) return true
      const refs = Array.isArray(p.references) ? p.references : []
      if (refs.length > 0 && refs.every(r => r?.topicId && allAdoptedRefIds.has(r.topicId))) {
        return false
      }
      return true
    })

    const summaryId = prev?.id || `wsum-${ctx.weekStart}-${randomUUID().slice(0, 6)}`
    const recentRunIds = [...new Set([rawRunId, ...(Array.isArray(prev?.recentRunIds) ? prev.recentRunIds : []), prev?.runId].filter(Boolean))].slice(0, 20)

    const summaryObj = {
      id: summaryId,
      weekStart: ctx.weekStart,
      weekEnd: ctx.weekEnd,
      weekLabel: ctx.weekLabel,
      runId: rawRunId,
      recentRunIds,
      ...(ruleId ? { ruleId } : {}),
      ruleName,
      triggerSource,
      scope: ctx.summaryConfig.scope,
      includeHistoryRecall: ctx.summaryConfig.includeHistoryRecall,
      requestedProposalCount: ctx.summaryConfig.proposalCount,
      generationMode,
      model: modelName,
      analyzedRefCount: Number.isFinite(Number(input.analyzedRefCount)) ? Number(input.analyzedRefCount) : ctx.analyzedRefCount,
      historyRecallCount: Number.isFinite(Number(input.historyRecallCount)) ? Number(input.historyRecallCount) : ctx.historyRecallCount,
      excludedExistingTopicsCount: Number.isFinite(Number(input.excludedExistingTopicsCount))
        ? Number(input.excludedExistingTopicsCount)
        : ctx.excludedExistingTopicsCount,
      trendOverview,
      hotKeywords,
      proposals: mergedProposals.slice(0, 16),
      createdAt: prev?.createdAt || nowIso,
      updatedAt: nowIso,
      createdBy: actor?.id
        ? { id: actor.id, name: actor.name }
        : { id: 'weekly-hot', name: 'AI' },
    }

    if (existingIdx >= 0) {
      data.summaries[existingIdx] = summaryObj
    } else {
      data.summaries.unshift(summaryObj)
    }

    data.summaries.sort((a, b) => String(b.weekStart || '').localeCompare(String(a.weekStart || '')))
    if (data.summaries.length > MAX_STORED_WEEKLY_SUMMARIES) {
      data.summaries = data.summaries.slice(0, MAX_STORED_WEEKLY_SUMMARIES)
    }
    data.revision = (Number(data.revision) || 0) + 1
    await writeJson(summariesPath, data, etag)
    return { revision: data.revision, summary: summaryObj, summaries: data.summaries }
  })

  const summary = savedResult.summary
  const referencedTopicIds = [...new Set(
    summary.proposals.flatMap(p => (p.references || []).map(r => r.topicId)).filter(Boolean)
  )]
  const referencedSet = new Set(referencedTopicIds)
  const restAnalyzedIds = (ctx.primaryReferences || [])
    .map(r => r.id)
    .filter(id => id && !referencedSet.has(id))

  await commitJobRunAtomic({
    runId: rawRunId,
    ...(input.attemptId ? { attemptId: input.attemptId } : {}),
    jobName: 'weekly_topic_summary',
    triggerSource,
    ...(ruleId ? { ruleId } : {}),
    ruleName,
    ruleMode: 'summary',
    summaryId: summary.id,
    weekStart: summary.weekStart,
    status: 'ok',
    platforms: [],
    platformResults: [],
    found: summary.analyzedRefCount,
    aboveThreshold: summary.historyRecallCount,
    added: summary.proposals.length,
    duplicates: summary.excludedExistingTopicsCount,
    skipped: 0,
    addedTopicIds: referencedTopicIds,
    duplicateTopicIds: restAnalyzedIds,
    startedAt: input.startedAt || nowIso,
    finishedAt: nowIso,
  })

  return {
    ok: true,
    runId: rawRunId,
    revision: savedResult.revision,
    summary,
    summaries: savedResult.summaries,
  }
}

export async function generateWeeklyTopicSummary(input = {}, actor = null, nowMs = Date.now()) {
  const startedAt = new Date(nowMs).toISOString()
  const ctx = await prepareWeeklySummaryContext(input, nowMs)
  if (ctx.analyzedRefCount === 0 && input.requireReferences !== false) {
    fail(`${ctx.weekLabel} 暂无可分析的参考素材，请先在参考库收集或抓取素材后再生成选题总结`, 400)
  }

  let generated = null
  const aiRes = ctx.analyzedRefCount > 0 ? await callServerGeminiWeeklySummary(ctx) : null
  if (aiRes?.parsed) {
    generated = {
      generationMode: 'ai',
      model: aiRes.model,
      trendOverview: aiRes.parsed.trendOverview,
      hotKeywords: aiRes.parsed.hotKeywords,
      proposals: aiRes.parsed.proposals,
    }
  } else {
    generated = buildHeuristicWeeklySummary(ctx)
  }

  return saveWeeklyTopicSummary({
    ...input,
    ...generated,
    startedAt,
    analyzedRefCount: ctx.analyzedRefCount,
    historyRecallCount: ctx.historyRecallCount,
    excludedExistingTopicsCount: ctx.excludedExistingTopicsCount,
  }, actor, ctx)
}

export async function adoptWeeklySummaryProposal(input = {}, actor) {
  if (!actor?.id) fail('请先登录账号', 401)
  const summaryId = cleanId(input?.summaryId, 80, '')
  const proposalId = cleanId(input?.proposalId, 80, '')
  if (!summaryId || !proposalId) fail('缺少要采纳的选题简报或提案标识')

  const { summaries } = await readWeeklyTopicSummaries()
  const targetSummary = summaries.find(s => s && s.id === summaryId)
  if (!targetSummary) fail('找不到对应的本周选题简报，请刷新后重试', 404)
  const targetProposal = (targetSummary.proposals || []).find(p => p && p.id === proposalId)
  if (!targetProposal) fail('找不到对应的候选选题提案，请刷新后重试', 404)

  const currentTopics = await readTopics()
  if (targetProposal.adoptedTopicId) {
    const existingFormal = (currentTopics?.items || []).find(
      it => it && !it.deletedAt && it.id === targetProposal.adoptedTopicId && it.category === '选题'
    )
    if (existingFormal) {
      return {
        ok: true,
        alreadyAdopted: true,
        collectedId: existingFormal.id,
        topic: existingFormal,
        items: currentTopics.items,
        revision: currentTopics.revision,
        weeklySummaries: summaries,
      }
    }
  }

  const finalTitle = sanitizeTopicWording(cleanStr(input.title ?? targetProposal.title, 200))
  const finalDesc = sanitizeTopicWording(cleanStr(input.description ?? targetProposal.description, 3000))
  const finalAngle = sanitizeTopicWording(cleanStr(input.angle ?? targetProposal.angle, 300))
  const finalTypeTags = input.typeTags !== undefined
    ? normalizeTopicTypeTags(input.typeTags)
    : normalizeTopicTypeTags(targetProposal.typeTags)
  const finalTags = input.tags !== undefined
    ? normalizeTopicTags(input.tags)
    : normalizeTopicTags(targetProposal.tags)
  const refIds = (targetProposal.references || []).map(r => r.topicId).filter(Boolean)

  const created = await addTopic({
    url: '',
    category: '选题',
    title: finalTitle,
    description: finalDesc,
    angle: finalAngle,
    typeTags: finalTypeTags,
    tags: finalTags,
    referenceTopicIds: refIds,
    referenceNotes: targetProposal.references || [],
    contributors: [actor.name, 'AI'],
    matchedDeal: targetProposal.matchedDeal || null,
    aiSummaryId: targetSummary.id,
    aiProposalId: targetProposal.id,
    targetWeekStart: targetSummary.weekStart,
  }, actor)

  const adoptedTopicId = created.collectedId
  const nowIso = new Date().toISOString()

  const updatedSummariesRes = await queueSummaryWrite(async () => {
    const { data, etag } = await readJson(summariesPath, emptySummaries, true)
    const sumObj = (data.summaries || []).find(s => s && s.id === summaryId)
    const propObj = sumObj?.proposals?.find(p => p && p.id === proposalId)
    if (propObj) {
      propObj.title = finalTitle
      propObj.angle = finalAngle
      propObj.description = finalDesc
      propObj.tags = finalTags
      propObj.typeTags = finalTypeTags
      propObj.adoptedTopicId = adoptedTopicId
      propObj.adoptedAt = nowIso
      propObj.adoptedBy = { id: actor.id, name: actor.name }
      propObj.dismissedAt = null
      sumObj.updatedAt = nowIso
      data.summaries.sort((a, b) => String(b.weekStart || '').localeCompare(String(a.weekStart || '')))
      data.revision = (Number(data.revision) || 0) + 1
      await writeJson(summariesPath, data, etag)
    }
    return data
  })

  const createdTopic = (created.items || []).find(it => it && it.id === adoptedTopicId) || null
  return {
    ok: true,
    alreadyAdopted: false,
    collectedId: adoptedTopicId,
    topic: createdTopic,
    items: created.items,
    revision: created.revision,
    weeklySummaries: updatedSummariesRes.summaries || summaries,
    summariesRevision: Number(updatedSummariesRes.revision) || 0,
  }
}

export async function dismissWeeklySummaryProposal(input = {}, actor) {
  if (!actor?.id) fail('请先登录账号', 401)
  const summaryId = cleanId(input?.summaryId, 80, '')
  const proposalId = cleanId(input?.proposalId, 80, '')
  if (!summaryId || !proposalId) fail('缺少选题简报或提案标识')
  const restore = Boolean(input?.restore)

  const updated = await queueSummaryWrite(async () => {
    const { data, etag } = await readJson(summariesPath, emptySummaries, true)
    const sumObj = (data.summaries || []).find(s => s && s.id === summaryId)
    if (!sumObj) fail('找不到对应的本周选题简报', 404)
    const propObj = (sumObj.proposals || []).find(p => p && p.id === proposalId)
    if (!propObj) fail('找不到对应的候选选题提案', 404)
    propObj.dismissedAt = restore ? null : new Date().toISOString()
    sumObj.updatedAt = new Date().toISOString()
    data.summaries.sort((a, b) => String(b.weekStart || '').localeCompare(String(a.weekStart || '')))
    data.revision = (Number(data.revision) || 0) + 1
    await writeJson(summariesPath, data, etag)
    return {
      revision: data.revision,
      summary: sumObj,
      summaries: data.summaries,
    }
  })

  return {
    ok: true,
    ...updated,
  }
}
