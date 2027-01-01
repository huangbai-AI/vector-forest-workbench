import React, { useMemo, useRef, useState } from 'react'
import ConfigDialogFrame from './ConfigDialogFrame.jsx'
import { Checkbox, Field, Input, Select, Tabs, Textarea } from './components/ui/controls.jsx'
import { Strategy, sections as strategySections } from './CurationSettings.jsx'
import {
  CURATION_CATEGORY_KEYS, DEFAULT_AI_CURATION, DEFAULT_CATEGORY_WEIGHTS,
  formatAiModelLabel, normalizeAiCurationObj, strategyError,
} from './curation-settings.js'
export { CURATION_CATEGORY_KEYS, DEFAULT_AI_CURATION, DEFAULT_CATEGORY_WEIGHTS, DEFAULT_HUANGBAI_PROFILE_PROMPT } from './curation-settings.js'
import {
  Check, ChevronRight, Flame, Play, Plus, SlidersHorizontal,
} from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { useAccount } from './Account.jsx'
import { canUserViewModule } from './modules.js'
import { FAVORITE_PUBLISH_WINDOW_OPTIONS } from './favorite-rules.js'
import './topics.css'
import './task-settings.css'

export const RULE_MODE_GROUPS = [
  {
    id: 'capture',
    label: '内容采集',
    items: [
      { value: 'search', label: '关键词检索', hint: '按搜索词抓高赞内容' },
      { value: 'feed', label: '慢速刷流', hint: '浏览推荐内容，保留达标作品' },
      { value: 'favorites', label: '点赞 / 收藏', hint: '小红书与抖音收藏同步' },
      { value: 'trending', label: '开源榜单', hint: 'GitHub 周榜与 HelloGitHub 精选' },
      { value: 'target', label: '特定博主 / 网站', hint: '定点追更指定主页或公开网页' },
    ],
  },
  {
    id: 'analysis',
    label: '智能分析',
    items: [
      { value: 'summary', label: '选题分析总结', hint: '汇总参考库内容，生成候选选题' },
    ],
  },
]

export const RULE_MODE_OPTIONS = RULE_MODE_GROUPS.flatMap(group => group.items)

export const SCHEDULE_MODE_OPTIONS = [
  { value: 'recurring', label: '定时执行' },
  { value: 'once', label: '一次性任务（保存后立即执行）' },
]

export const SUMMARY_SCOPE_OPTIONS = [
  { value: 'current_week', label: '本周新增参考（周四～周三）' },
  { value: 'recent_7d', label: '近 7 天参考' },
  { value: 'recent_14d', label: '近 14 天参考' },
]

export const DEFAULT_SUMMARY_CONFIG = {
  scope: 'current_week',
  includeHistoryRecall: true,
  proposalCount: 5,
}

export const SEARCH_PLATFORM_OPTIONS = [
  { key: 'xiaohongshu', label: '小红书', placeholder: '2000', modeHint: '关键词周高赞' },
  { key: 'douyin', label: '抖音', placeholder: '2000', modeHint: '关键词周高赞' },
  { key: 'bilibili', label: 'B站', placeholder: '2000', modeHint: '关键词周高赞' },
  { key: 'x', label: 'X (Twitter)', placeholder: '500', modeHint: '关键词高赞检索', overseas: true },
  { key: 'youtube', label: 'YouTube', placeholder: '500', modeHint: '关键词高赞视频（未登录也可抓）', overseas: true },
]

export const TRENDING_PLATFORM_OPTIONS = [
  { key: 'github', label: 'GitHub 周榜', placeholder: '200', modeHint: '每周新增 Star 最多项目（免扫码）', unit: '新增星' },
  { key: 'hellogithub', label: 'HelloGitHub', placeholder: '50', modeHint: '中文精选与我们相关的开源项目（免扫码）', unit: '星标' },
]

export const FEED_PLATFORM_OPTIONS = [
  { key: 'x', label: 'X (Twitter)', placeholder: '500', modeHint: 'For You 推荐流 + 自动书签', overseas: true },
  { key: 'tiktok', label: 'TikTok', placeholder: '5000', modeHint: 'For You 慢速刷流 + 自动收藏', overseas: true },
  { key: 'instagram', label: 'Instagram', placeholder: '2000', modeHint: 'Reels 慢速刷流 + 自动收藏', overseas: true },
  { key: 'youtube', label: 'YouTube', placeholder: '500', modeHint: '首页个性化推荐流 + 自动稍后观看（需登录）', overseas: true },
]

export const FAVORITES_PLATFORM_OPTIONS = [
  { key: 'xiaohongshu', label: '小红书', placeholder: '0', modeHint: '读取小红书个人收藏视频与图文笔记（0 为不限赞数）' },
  { key: 'douyin', label: '抖音', placeholder: '0', modeHint: '读取抖音个人收藏视频（0 为不限赞数）' },
]

export const TARGET_PLATFORM_CHOICES = [
  { key: 'auto', label: '自动识别链接' },
  { key: 'x', label: 'X 博主账号' },
  { key: 'youtube', label: 'YouTube 频道' },
  { key: 'website', label: '公开网站 / RSS' },
]

const ALL_PLATFORM_LABELS = {
  xiaohongshu: '小红书',
  douyin: '抖音',
  bilibili: 'B站',
  x: 'X',
  tiktok: 'TikTok',
  instagram: 'Instagram',
  youtube: 'YouTube',
  github: 'GitHub 周榜',
  hellogithub: 'HelloGitHub',
  website: '网站',
}

const DEFAULT_THRESHOLDS = {
  minLikes: {
    xiaohongshu: 2000,
    douyin: 2000,
    bilibili: 2000,
    x: 500,
    tiktok: 5000,
    instagram: 2000,
    youtube: 500,
    github: 200,
    hellogithub: 50,
  },
  publishWindowDays: 7,
  maxItemsPerKeyword: 10,
  maxItemsPerRun: 50,
  enforceMinLikes: true,
}

const DEFAULT_OVERSEAS = {
  autoBookmark: true,
  feedStepsPerPlatform: 25,
  xSearchKeywords: ['AI video', 'Vibe Coding', 'ComfyUI'],
}

export const DEFAULT_WEEKLY_HOT_CONFIG = {
  revision: 0,
  enabled: true,
  frequency: 'weekly',
  weekdays: [3],
  runTime: '09:00',
  scheduleJitterMinutes: 30,
  heartbeatIntervalMinutes: 60,
  heartbeatJitterMinutes: 10,
  platforms: ['xiaohongshu', 'douyin', 'bilibili'],
  keywords: ['AI', 'AI教程', 'AI工具', 'Coding', '编程', 'Vibe Coding', 'AI 视频', 'AI 视频教程', 'AIGC', 'AI 设计'],
  thresholds: DEFAULT_THRESHOLDS,
  overseas: DEFAULT_OVERSEAS,
  aiCuration: DEFAULT_AI_CURATION,
  rules: [],
  updatedAt: null,
  updatedBy: null,
}

const CORE_FREQUENCY_OPTIONS = [
  { value: 'weekly', label: '每周一次' },
  { value: 'twice_weekly', label: '每周多次' },
  { value: 'daily', label: '每天' },
]

const ALL_FREQUENCY_VALUES = ['weekly', 'twice_weekly', 'every_3_days', 'daily']

const WEEKDAY_OPTIONS = [
  { value: 1, short: '一', full: '周一' },
  { value: 2, short: '二', full: '周二' },
  { value: 3, short: '三', full: '周三' },
  { value: 4, short: '四', full: '周四' },
  { value: 5, short: '五', full: '周五' },
  { value: 6, short: '六', full: '周六' },
  { value: 7, short: '日', full: '周日' },
]

const WINDOW_PRESETS = [7, 14, 30]

function defaultRuleName(mode) {
  if (mode === 'feed') return '海外慢速刷流'
  if (mode === 'favorites') return '小红书与抖音收藏同步'
  if (mode === 'trending') return '开源榜单周精选'
  if (mode === 'target') return '特定博主与网站追更'
  if (mode === 'summary') return '本周选题分析总结'
  return '关键词高赞检索'
}

function normalizeSummaryConfigObj(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const scope = ['current_week', 'recent_7d', 'recent_14d'].includes(src.scope)
    ? src.scope
    : DEFAULT_SUMMARY_CONFIG.scope
  const includeHistoryRecall = src.includeHistoryRecall !== undefined
    ? Boolean(src.includeHistoryRecall)
    : DEFAULT_SUMMARY_CONFIG.includeHistoryRecall
  const n = Number(src.proposalCount)
  const proposalCount = Number.isFinite(n) && n >= 2 && n <= 12
    ? Math.floor(n)
    : DEFAULT_SUMMARY_CONFIG.proposalCount
  return { scope, includeHistoryRecall, proposalCount }
}

function normalizeThresholdsObj(raw) {
  const thresh = raw && typeof raw === 'object' ? raw : {}
  const minLikes = thresh.minLikes && typeof thresh.minLikes === 'object' ? thresh.minLikes : {}
  return {
    minLikes: {
      xiaohongshu: Number.isFinite(Number(minLikes.xiaohongshu)) ? Number(minLikes.xiaohongshu) : DEFAULT_THRESHOLDS.minLikes.xiaohongshu,
      douyin: Number.isFinite(Number(minLikes.douyin)) ? Number(minLikes.douyin) : DEFAULT_THRESHOLDS.minLikes.douyin,
      bilibili: Number.isFinite(Number(minLikes.bilibili)) ? Number(minLikes.bilibili) : DEFAULT_THRESHOLDS.minLikes.bilibili,
      x: Number.isFinite(Number(minLikes.x)) ? Number(minLikes.x) : DEFAULT_THRESHOLDS.minLikes.x,
      tiktok: Number.isFinite(Number(minLikes.tiktok)) ? Number(minLikes.tiktok) : DEFAULT_THRESHOLDS.minLikes.tiktok,
      instagram: Number.isFinite(Number(minLikes.instagram)) ? Number(minLikes.instagram) : DEFAULT_THRESHOLDS.minLikes.instagram,
      youtube: Number.isFinite(Number(minLikes.youtube)) ? Number(minLikes.youtube) : DEFAULT_THRESHOLDS.minLikes.youtube,
      github: Number.isFinite(Number(minLikes.github)) ? Number(minLikes.github) : DEFAULT_THRESHOLDS.minLikes.github,
      hellogithub: Number.isFinite(Number(minLikes.hellogithub)) ? Number(minLikes.hellogithub) : DEFAULT_THRESHOLDS.minLikes.hellogithub,
    },
    publishWindowDays: Number.isFinite(Number(thresh.publishWindowDays)) ? Number(thresh.publishWindowDays) : DEFAULT_THRESHOLDS.publishWindowDays,
    maxItemsPerKeyword: Number.isFinite(Number(thresh.maxItemsPerKeyword)) ? Number(thresh.maxItemsPerKeyword) : DEFAULT_THRESHOLDS.maxItemsPerKeyword,
    maxItemsPerRun: Number.isFinite(Number(thresh.maxItemsPerRun)) ? Number(thresh.maxItemsPerRun) : DEFAULT_THRESHOLDS.maxItemsPerRun,
    enforceMinLikes: thresh.enforceMinLikes !== undefined ? Boolean(thresh.enforceMinLikes) : DEFAULT_THRESHOLDS.enforceMinLikes,
  }
}

function inferTargetMeta(rawVal, explicitPlatform = 'auto') {
  const val = String(rawVal || '').trim()
  if (/^https?:\/\//i.test(val)) {
    try {
      const host = new URL(val).hostname.replace(/^(?:www|m|mobile)\./i, '').toLowerCase()
      const matchesDom = dom => host === dom || host.endsWith('.' + dom)
      if (matchesDom('xiaohongshu.com') || host === 'xhslink.com') return { platform: 'xiaohongshu', type: 'creator' }
      if (matchesDom('douyin.com') || matchesDom('iesdouyin.com')) return { platform: 'douyin', type: 'creator' }
      if (matchesDom('bilibili.com') || host === 'b23.tv') return { platform: 'bilibili', type: 'creator' }
      if (host === 'x.com' || host === 'twitter.com') return { platform: 'x', type: 'creator' }
      if (matchesDom('tiktok.com')) return { platform: 'tiktok', type: 'creator' }
      if (matchesDom('instagram.com')) return { platform: 'instagram', type: 'creator' }
      if (matchesDom('youtube.com') || host === 'youtu.be') return { platform: 'youtube', type: 'creator' }
      if (matchesDom('hellogithub.com')) return { platform: 'hellogithub', type: 'website' }
      if (matchesDom('github.com')) return { platform: 'github', type: 'website' }
    } catch {}
    if (explicitPlatform && explicitPlatform !== 'auto' && explicitPlatform !== 'website') {
      return { platform: explicitPlatform, type: 'creator' }
    }
    return { platform: 'website', type: 'website' }
  }
  const plat = explicitPlatform && explicitPlatform !== 'auto' ? explicitPlatform : 'x'
  return { platform: plat, type: plat === 'website' ? 'website' : 'creator' }
}

function normalizeSingleRule(raw, idx = 0) {
  const mode = ['search', 'feed', 'favorites', 'trending', 'target', 'summary'].includes(raw?.mode) ? raw.mode : 'search'
  const scheduleMode = (raw?.scheduleMode === 'once' || raw?.frequency === 'once') ? 'once' : 'recurring'
  const weekdays = Array.isArray(raw?.weekdays) && raw.weekdays.length > 0
    ? [...new Set(raw.weekdays.map(Number).filter(n => n >= 1 && n <= 7))].sort((a, b) => a - b)
    : [3]
  const defaultPlats = mode === 'feed'
    ? ['x', 'tiktok', 'instagram']
    : mode === 'favorites'
      ? ['xiaohongshu', 'douyin']
      : mode === 'trending'
        ? ['github', 'hellogithub']
        : mode === 'search'
          ? ['xiaohongshu', 'douyin', 'bilibili']
          : []
  const allowedKeys = mode === 'feed'
    ? ['x', 'tiktok', 'instagram', 'youtube']
    : mode === 'favorites'
      ? ['xiaohongshu', 'douyin', 'youtube']
      : mode === 'trending'
        ? ['github', 'hellogithub']
        : mode === 'search'
          ? ['xiaohongshu', 'douyin', 'bilibili', 'x', 'youtube']
          : mode === 'summary'
            ? []
            : ['xiaohongshu', 'douyin', 'bilibili', 'x', 'tiktok', 'instagram', 'youtube', 'github', 'hellogithub']
  const rawPlats = Array.isArray(raw?.platforms) ? raw.platforms.filter(p => allowedKeys.includes(p)) : defaultPlats
  const targets = mode === 'target' && Array.isArray(raw?.targets)
    ? raw.targets
      .map((t, tIdx) => {
        if (!t) return null
        const val = typeof t === 'string' ? t.trim() : String(t.value || t.url || '').trim()
        if (!val) return null
        const meta = inferTargetMeta(val, typeof t === 'object' ? (t.platform || 'auto') : 'auto')
        return {
          id: (typeof t === 'object' && t.id) || `tgt-${tIdx + 1}`,
          type: (typeof t === 'object' && t.type) || meta.type,
          platform: meta.platform,
          value: val,
          label: (typeof t === 'object' && t.label) || val,
        }
      })
      .filter(Boolean)
    : []

  const defaultRunTime = mode === 'summary' ? '20:30' : '09:00'
  const defaultJitter = mode === 'summary' ? 0 : 30
  const normalizedThresholds = normalizeThresholdsObj(raw?.thresholds)
  if (mode === 'favorites') {
    const rawMin = raw?.thresholds?.minLikes
    if (!rawMin || rawMin.xiaohongshu === undefined) normalizedThresholds.minLikes.xiaohongshu = 0
    if (!rawMin || rawMin.douyin === undefined) normalizedThresholds.minLikes.douyin = 0
  }
  const rawPubWin = raw?.overseas?.publishWindow
  const publishWindow = ['3m', '30d', '7d', 'all'].includes(rawPubWin) ? rawPubWin : '3m'

  return {
    id: (typeof raw?.id === 'string' && raw.id.trim()) || `rule-${mode}-${idx + 1}`,
    name: (typeof raw?.name === 'string' && raw.name.trim()) || defaultRuleName(mode),
    mode,
    enabled: raw?.enabled !== undefined ? Boolean(raw.enabled) : true,
    scheduleMode,
    frequency: ALL_FREQUENCY_VALUES.includes(raw?.frequency) ? raw.frequency : 'weekly',
    weekdays,
    runTime: typeof raw?.runTime === 'string' && /^\d{2}:\d{2}$/.test(raw.runTime) ? raw.runTime : defaultRunTime,
    scheduleJitterMinutes: Number.isFinite(Number(raw?.scheduleJitterMinutes)) ? Number(raw.scheduleJitterMinutes) : defaultJitter,
    platforms: mode === 'summary'
      ? []
      : mode === 'target'
        ? [...new Set(targets.map(t => t.platform).filter(p => p !== 'website'))]
        : rawPlats,
    keywords: mode === 'search'
      ? (Array.isArray(raw?.keywords) ? raw.keywords : DEFAULT_WEEKLY_HOT_CONFIG.keywords)
      : [],
    targets,
    summaryConfig: normalizeSummaryConfigObj(raw?.summaryConfig),
    thresholds: normalizedThresholds,
    overseas: {
      autoBookmark: raw?.overseas?.autoBookmark !== undefined ? Boolean(raw.overseas.autoBookmark) : true,
      skipThemeFilter: raw?.overseas?.skipThemeFilter !== undefined ? Boolean(raw.overseas.skipThemeFilter) : false,
      clearCache: raw?.overseas?.clearCache !== undefined ? Boolean(raw.overseas.clearCache) : false,
      publishWindow,
      feedStepsPerPlatform: Number.isFinite(Number(raw?.overseas?.feedStepsPerPlatform)) ? Number(raw.overseas.feedStepsPerPlatform) : 25,
      xSearchKeywords: mode === 'search'
        ? (Array.isArray(raw?.overseas?.xSearchKeywords) ? raw.overseas.xSearchKeywords : DEFAULT_OVERSEAS.xSearchKeywords)
        : [],
    },
  }
}

function deriveFallbackRules(flat) {
  const plats = Array.isArray(flat.platforms) ? flat.platforms : ['xiaohongshu', 'douyin', 'bilibili']
  const xKws = Array.isArray(flat.overseas?.xSearchKeywords) ? flat.overseas.xSearchKeywords : DEFAULT_OVERSEAS.xSearchKeywords
  const hasDomestic = plats.some(p => ['xiaohongshu', 'douyin', 'bilibili', 'youtube'].includes(p))
  const hasXSearch = plats.includes('x') && xKws.length > 0
  const searchPlats = plats.filter(p => ['xiaohongshu', 'douyin', 'bilibili', 'x', 'youtube'].includes(p) && (p !== 'x' || hasXSearch))
  const feedPlats = plats.filter(p => ['x', 'tiktok', 'instagram'].includes(p))
  const trendingPlats = plats.filter(p => ['github', 'hellogithub'].includes(p))
  const hasFeed = plats.some(p => p === 'tiktok' || p === 'instagram') || (plats.includes('x') && (!hasXSearch || !hasDomestic))

  const sched = {
    frequency: flat.frequency || 'weekly',
    weekdays: flat.weekdays || [3],
    runTime: flat.runTime || '09:00',
    scheduleJitterMinutes: flat.scheduleJitterMinutes ?? 30,
  }

  return [
    normalizeSingleRule({
      id: 'rule-search-default',
      name: '关键词高赞检索',
      mode: 'search',
      enabled: Boolean(flat.enabled && searchPlats.length > 0),
      ...sched,
      platforms: searchPlats.length > 0 ? searchPlats : ['xiaohongshu', 'douyin', 'bilibili'],
      keywords: flat.keywords || DEFAULT_WEEKLY_HOT_CONFIG.keywords,
      thresholds: flat.thresholds,
      overseas: flat.overseas,
    }, 0),
    normalizeSingleRule({
      id: 'rule-feed-default',
      name: '海外慢速刷流',
      mode: 'feed',
      enabled: Boolean(flat.enabled && hasFeed && feedPlats.length > 0),
      ...sched,
      platforms: feedPlats.length > 0 ? feedPlats : ['x', 'tiktok', 'instagram'],
      keywords: [],
      thresholds: flat.thresholds,
      overseas: { ...(flat.overseas || DEFAULT_OVERSEAS), xSearchKeywords: [] },
    }, 1),
    normalizeSingleRule({
      id: 'rule-trending-default',
      name: '开源榜单周精选',
      mode: 'trending',
      enabled: Boolean(flat.enabled && trendingPlats.length > 0),
      ...sched,
      runTime: '10:30',
      platforms: trendingPlats.length > 0 ? trendingPlats : ['github', 'hellogithub'],
      keywords: [],
      thresholds: flat.thresholds,
      overseas: { ...(flat.overseas || DEFAULT_OVERSEAS), autoBookmark: false, xSearchKeywords: [] },
    }, 2),
  ]
}

export function mergeWithDefaults(raw) {
  const base = DEFAULT_WEEKLY_HOT_CONFIG
  if (!raw || typeof raw !== 'object') {
    const derived = deriveFallbackRules(base)
    return { ...base, rules: derived }
  }
  const flat = {
    revision: Number(raw.revision) || 0,
    enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : base.enabled,
    frequency: ALL_FREQUENCY_VALUES.includes(raw.frequency) ? raw.frequency : base.frequency,
    weekdays: Array.isArray(raw.weekdays) && raw.weekdays.length > 0
      ? [...new Set(raw.weekdays.map(Number).filter(n => n >= 1 && n <= 7))].sort((a, b) => a - b)
      : base.weekdays,
    runTime: typeof raw.runTime === 'string' && /^\d{2}:\d{2}$/.test(raw.runTime) ? raw.runTime : base.runTime,
    scheduleJitterMinutes: Number.isFinite(Number(raw.scheduleJitterMinutes)) ? Number(raw.scheduleJitterMinutes) : base.scheduleJitterMinutes,
    heartbeatIntervalMinutes: Number.isFinite(Number(raw.heartbeatIntervalMinutes)) ? Number(raw.heartbeatIntervalMinutes) : base.heartbeatIntervalMinutes,
    heartbeatJitterMinutes: Number.isFinite(Number(raw.heartbeatJitterMinutes)) ? Number(raw.heartbeatJitterMinutes) : base.heartbeatJitterMinutes,
    platforms: Array.isArray(raw.platforms) ? raw.platforms : base.platforms,
    keywords: Array.isArray(raw.keywords) ? raw.keywords : base.keywords,
    thresholds: normalizeThresholdsObj(raw.thresholds),
    overseas: {
      autoBookmark: raw.overseas?.autoBookmark !== undefined ? Boolean(raw.overseas.autoBookmark) : base.overseas.autoBookmark,
      feedStepsPerPlatform: Number.isFinite(Number(raw.overseas?.feedStepsPerPlatform)) ? Number(raw.overseas.feedStepsPerPlatform) : base.overseas.feedStepsPerPlatform,
      xSearchKeywords: Array.isArray(raw.overseas?.xSearchKeywords) ? raw.overseas.xSearchKeywords : base.overseas.xSearchKeywords,
    },
    aiCuration: normalizeAiCurationObj(raw.aiCuration),
    updatedAt: raw.updatedAt || null,
    updatedBy: raw.updatedBy || null,
  }
  const rules = Array.isArray(raw.rules) && raw.rules.length > 0
    ? raw.rules.map((r, i) => normalizeSingleRule(r, i))
    : deriveFallbackRules(flat)
  return { ...flat, rules }
}

export function normalizeFrontendRules(cfg) {
  return mergeWithDefaults(cfg).rules
}

export function isOnceRule(rule) {
  return Boolean(rule && (rule.scheduleMode === 'once' || rule.frequency === 'once'))
}

export function formatRuleScheduleText(rule, { forDialogSummary = false } = {}) {
  if (!rule) return '每周三 09:00'
  if (isOnceRule(rule)) return forDialogSummary ? '一次性 · 保存后立即执行' : '一次性任务'
  const time = rule.runTime || '09:00'
  if (rule.frequency === 'daily') return `每天 ${time}`
  if (rule.frequency === 'every_3_days') return `每 3 天 ${time}`
  const dayNames = (rule.weekdays || [3])
    .map(d => WEEKDAY_OPTIONS.find(w => w.value === d)?.full)
    .filter(Boolean)
  if (rule.frequency === 'weekly') {
    return `每${dayNames[0] || '周三'} ${time}`
  }
  return `每${dayNames.join('、') || '周三'} ${time}`
}

export function formatRuleSchedule(rule) {
  if (!rule) return '已暂停'
  if (isOnceRule(rule)) return '一次性任务'
  if (!rule.enabled) return '已暂停'
  return formatRuleScheduleText(rule)
}

function getRuleModeLabel(mode) {
  return RULE_MODE_OPTIONS.find(opt => opt.value === mode)?.label || '关键词检索'
}

function getPlatformThresholdUnit(platformKey) {
  if (platformKey === 'github') return '新增星'
  if (platformKey === 'hellogithub') return '星标'
  return '赞'
}

function buildRuleScopeDisplay(rule) {
  if (!rule) return { primaryItems: [], secondary: '', wrapPrimary: false }
  if (rule.mode === 'summary') {
    const sc = normalizeSummaryConfigObj(rule.summaryConfig)
    const scopeTxt = sc.scope === 'recent_14d' ? '近 14 天参考' : sc.scope === 'recent_7d' ? '近 7 天参考' : '本周参考'
    return {
      primaryItems: [sc.includeHistoryRecall ? `${scopeTxt}，含历史补充` : scopeTxt],
      secondary: `每次 ${sc.proposalCount} 个选题提案`,
      wrapPrimary: true,
    }
  }
  if (rule.mode === 'target') {
    const targets = Array.isArray(rule.targets) ? rule.targets : []
    if (targets.length === 0) return { primaryItems: ['待添加监控目标'], secondary: '', wrapPrimary: true }
    const firstVal = targets[0]?.value || targets[0]?.label || ''
    const uniquePlats = [...new Set(targets.map(t => ALL_PLATFORM_LABELS[t.platform] || '网站'))]
    return {
      primaryItems: [firstVal ? `${targets.length} 个目标：${firstVal}` : `${targets.length} 个博主 / 网站目标`],
      secondary: uniquePlats.length > 0 ? `含 ${uniquePlats.join('、')}` : '',
      wrapPrimary: true,
    }
  }
  const plats = Array.isArray(rule.platforms) ? rule.platforms : []
  const primaryItems = plats.map(k => {
    const label = ALL_PLATFORM_LABELS[k] || k
    const unit = getPlatformThresholdUnit(k)
    const minLikes = rule.thresholds?.minLikes?.[k] ?? 0
    return `${label} ≥${formatCompactCount(minLikes)}${unit}`
  })
  if (rule.mode === 'favorites') {
    const favItems = plats.map(k => {
      const label = ALL_PLATFORM_LABELS[k] || k
      const minLikes = Number(rule.thresholds?.minLikes?.[k]) || 0
      return minLikes > 0 ? `${label} ≥${formatCompactCount(minLikes)}赞` : `${label} 不限赞`
    })
    const winLabel = FAVORITE_PUBLISH_WINDOW_OPTIONS.find(w => w.value === (rule.overseas?.publishWindow || '3m'))?.shortLabel || '近 3 个月'
    const skipTxt = rule.overseas?.skipThemeFilter ? '不限主题词' : '按 6 大分类过滤'
    return {
      primaryItems: favItems.length > 0 ? favItems : ['小红书、抖音'],
      secondary: `收藏同步 · ${winLabel}，${skipTxt}`,
      wrapPrimary: false,
    }
  }
  if (rule.mode === 'trending') {
    return {
      primaryItems: primaryItems.length > 0 ? primaryItems : ['未选榜单'],
      secondary: '免登录公开抓取',
      wrapPrimary: false,
    }
  }
  if (rule.mode === 'feed') {
    const itemsPerPlat = Number(rule.overseas?.feedStepsPerPlatform) || 25
    const bmText = rule.overseas?.autoBookmark ? '原站收藏开' : '原站收藏关'
    return {
      primaryItems: primaryItems.length > 0 ? primaryItems : ['未选平台'],
      secondary: `每平台 ${itemsPerPlat} 条，${bmText}`,
      wrapPrimary: false,
    }
  }
  const hasGeneral = plats.some(p => ['xiaohongshu', 'douyin', 'bilibili', 'youtube'].includes(p))
  const hasX = plats.includes('x')
  const parts = []
  if (hasGeneral) parts.push(`通用 ${(rule.keywords || []).length} 词`)
  if (hasX) parts.push(`X ${(rule.overseas?.xSearchKeywords || []).length} 词`)
  return {
    primaryItems: primaryItems.length > 0 ? primaryItems : ['未选平台'],
    secondary: parts.join('，'),
    wrapPrimary: false,
  }
}

export function formatWeeklyHotSchedule(cfg) {
  const normalized = mergeWithDefaults(cfg)
  const enabledRules = normalized.rules.filter(r => r.enabled && !isOnceRule(r))
  if (!normalized.enabled || enabledRules.length === 0) return '已暂停定时规则'
  if (enabledRules.length === 1) {
    return formatRuleSchedule(enabledRules[0])
  }
  return `已启用 ${enabledRules.length} 条并行规则 · ${formatRuleSchedule(enabledRules[0])}`
}

export function formatRuleScopeBrief(rule) {
  if (!rule) return ''
  if (rule.mode === 'summary') {
    const sc = normalizeSummaryConfigObj(rule.summaryConfig)
    const scopeTxt = sc.scope === 'recent_14d' ? '近 14 天参考' : sc.scope === 'recent_7d' ? '近 7 天参考' : '本周参考库'
    return `${scopeTxt}${sc.includeHistoryRecall ? ' + 历史补充' : ''} · 每次 ${sc.proposalCount} 个选题提案`
  }
  if (rule.mode === 'target') {
    const count = Array.isArray(rule.targets) ? rule.targets.length : 0
    return count > 0 ? `${count} 个博主/网站目标` : '待添加监控目标'
  }
  const platLabels = (rule.platforms || []).map(k => ALL_PLATFORM_LABELS[k] || k).join(' / ')
  if (rule.mode === 'favorites') {
    const winLabel = FAVORITE_PUBLISH_WINDOW_OPTIONS.find(w => w.value === (rule.overseas?.publishWindow || '3m'))?.shortLabel || '近 3 个月'
    const skipTxt = rule.overseas?.skipThemeFilter ? '不限主题词' : '6 大分类过滤'
    return `${platLabels || '小红书 / 抖音'} · ${winLabel} · ${skipTxt}`
  }
  if (rule.mode === 'trending') {
    return `${platLabels || '未选榜单'} · 免扫码公开抓取`
  }
  if (rule.mode === 'feed') {
    const itemsPerPlat = Number(rule.overseas?.feedStepsPerPlatform) || 25
    const bmText = rule.overseas?.autoBookmark ? '原站收藏开' : '仅收不藏'
    return `${platLabels || '未选平台'} · 每次 ${itemsPerPlat} 条 · ${bmText}`
  }
  const domesticCount = (rule.platforms || []).some(p => ['xiaohongshu', 'douyin', 'bilibili', 'youtube'].includes(p))
    ? (rule.keywords || []).length
    : 0
  const xCount = (rule.platforms || []).includes('x') ? (rule.overseas?.xSearchKeywords || []).length : 0
  const kwTotal = domesticCount + xCount
  return `${platLabels || '未选平台'}${kwTotal > 0 ? ` · ${kwTotal} 个词` : ''}`
}

function formatCompactCount(num) {
  const n = Number(num) || 0
  if (n >= 10000 && n % 1000 === 0) return `${(n / 10000).toFixed(n % 10000 === 0 ? 0 : 1)}w`
  return n.toLocaleString('zh-CN')
}

function parseInputKeywords(raw) {
  return String(raw || '')
    .split(/[,，、;\n\r]+/)
    .map(s => s.trim().replace(/^#+/, '').trim().slice(0, 40))
    .filter(Boolean)
}

function createFreshRuleDraft(mode = 'search', seedConfig = null) {
  const base = seedConfig || DEFAULT_WEEKLY_HOT_CONFIG
  const uid = `rule-${mode}-${Date.now().toString(36).slice(-5)}`
  const baseThresh = base.thresholds || DEFAULT_THRESHOLDS
  return normalizeSingleRule({
    id: uid,
    name: defaultRuleName(mode),
    mode,
    enabled: true,
    scheduleMode: 'recurring',
    frequency: 'weekly',
    weekdays: [3],
    runTime: mode === 'summary' ? '20:30' : mode === 'feed' ? '14:00' : mode === 'favorites' ? '11:30' : mode === 'trending' ? '10:30' : '09:00',
    scheduleJitterMinutes: mode === 'summary' ? 0 : 30,
    platforms: mode === 'feed'
      ? ['x', 'tiktok', 'instagram', 'youtube']
      : mode === 'favorites'
        ? ['xiaohongshu', 'douyin']
        : mode === 'trending'
          ? ['github', 'hellogithub']
          : mode === 'search'
            ? ['xiaohongshu', 'douyin', 'bilibili']
            : [],
    keywords: mode === 'search' ? (base.keywords?.length ? [...base.keywords] : [...DEFAULT_WEEKLY_HOT_CONFIG.keywords]) : [],
    targets: [],
    summaryConfig: DEFAULT_SUMMARY_CONFIG,
    thresholds: mode === 'favorites'
      ? {
          ...baseThresh,
          minLikes: {
            ...(baseThresh.minLikes || DEFAULT_THRESHOLDS.minLikes),
            xiaohongshu: 0,
            douyin: 0,
          },
        }
      : baseThresh,
    overseas: {
      autoBookmark: mode === 'feed' || mode === 'favorites' || mode === 'trending' ? false : true,
      skipThemeFilter: false,
      clearCache: false,
      publishWindow: '3m',
      feedStepsPerPlatform: base.overseas?.feedStepsPerPlatform ?? 25,
      xSearchKeywords: mode === 'search' ? [...(base.overseas?.xSearchKeywords || DEFAULT_OVERSEAS.xSearchKeywords)] : [],
    },
  })
}

function RuleRow({ rule, toggling, onToggle, onEdit }) {
  const once = isOnceRule(rule)
  const modeLabel = getRuleModeLabel(rule.mode)
  const scheduleText = formatRuleScheduleText(rule)
  const scope = buildRuleScopeDisplay(rule)
  return (
    <div className={'ops-parallel-rule-row' + (!once && !rule.enabled ? ' is-paused' : '')}>
      <div className="ops-rule-col-name">
        <div className="ops-rule-title-line">
          <i className={'ops-lamp-dot ' + (once ? 'is-blue' : rule.enabled ? 'is-green' : 'is-idle')} aria-hidden="true"/>
          <strong>{rule.name}</strong>
        </div>
        <span className="ops-rule-kind">{modeLabel}</span>
      </div>

      <div className="ops-rule-col-schedule">
        <span className="ops-rule-mobile-label">计划</span>
        <span>{scheduleText}</span>
      </div>

      <div className="ops-rule-col-scope">
        <span className="ops-rule-mobile-label">范围</span>
        <div className="ops-rule-scope-lines">
          {scope.primaryItems.length > 0 && (
            <div className="ops-rule-scope-primary">
              {scope.primaryItems.map((item, idx) => (
                <span key={`${rule.id}-sc-${idx}`} className={'ops-scope-item' + (scope.wrapPrimary ? ' is-wrap' : '')}>
                  {item}{idx < scope.primaryItems.length - 1 ? '、' : ''}
                </span>
              ))}
            </div>
          )}
          {scope.secondary && (
            <div className="ops-rule-scope-secondary">{scope.secondary}</div>
          )}
        </div>
      </div>

      <div className="ops-parallel-rule-btns">
        {once ? (
          <span className="ops-rule-once-pill">一次性</span>
        ) : (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className={'ops-rule-state-btn ' + (rule.enabled ? 'is-on' : 'is-paused')}
            aria-label={`${rule.enabled ? '暂停' : '启用'}任务 ${rule.name}`}
            aria-pressed={Boolean(rule.enabled)}
            disabled={toggling}
            onClick={() => onToggle(rule)}
          >
            {rule.enabled ? '已启用' : '已暂停'}
          </Button>
        )}
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={toggling}
          onClick={() => onEdit(rule)}
        >
          编辑任务
        </Button>
      </div>
    </div>
  )
}

function RuleList({ rules, togglingRuleId, onToggle, onEdit }) {
  return (
    <div className="ops-parallel-rules-list">
      <div className="ops-rules-head" aria-hidden="true">
        <span>任务名称 / 类型</span>
        <span>执行计划</span>
        <span>范围与门槛</span>
        <span>状态与操作</span>
      </div>
      {rules.map(rule => (
        <RuleRow
          key={rule.id}
          rule={rule}
          toggling={Boolean(togglingRuleId)}
          onToggle={onToggle}
          onEdit={onEdit}
        />
      ))}
    </div>
  )
}

const RULE_SECTIONS = [
  { id: 'basic', label: '基本设置' },
  { id: 'conditions', label: '平台与条件' },
  { id: 'schedule', label: '执行方式' },
]

const RULE_PLATFORMS = {
  search: SEARCH_PLATFORM_OPTIONS,
  feed: FEED_PLATFORM_OPTIONS,
  favorites: FAVORITES_PLATFORM_OPTIONS,
  trending: TRENDING_PLATFORM_OPTIONS,
}

function isRuleInteger(value, min, max) {
  return /^\d+$/.test(value) && Number(value) >= min && Number(value) <= max
}

function ruleConditionsBrief(rule) {
  const { mode, platforms, thresholds, summaryConfig } = rule
  if (mode === 'summary') {
    const scope = { current_week: '本周参考', recent_7d: '近 7 天参考', recent_14d: '近 14 天参考' }
    const count = summaryConfig.proposalCount
    return scope[summaryConfig.scope] + ' · ' + (isRuleInteger(count, 2, 12) ? count + ' 个选题' : '待填数量')
  }
  if (mode === 'target') return rule.targets.length + ' 个目标'
  if (!platforms.length) return mode === 'trending' ? '未选择榜单' : '未选择平台'
  const label = platforms.length === 1 ? ALL_PLATFORM_LABELS[platforms[0]]
    : platforms.length + (mode === 'trending' ? ' 个榜单' : ' 个平台')
  if (mode === 'trending') return label
  const counts = platforms.map(key => thresholds.minLikes[key])
  if (!counts.every(value => isRuleInteger(value, 0, 10000000))) return label + ' · 待填点赞数'
  if (mode === 'favorites') {
    const winLabel = FAVORITE_PUBLISH_WINDOW_OPTIONS.find(w => w.value === (rule.overseas?.publishWindow || '3m'))?.shortLabel || '近 3 个月'
    if (counts.every(v => Number(v) === 0)) {
      return `${label} · 不限赞数 · ${winLabel}`
    }
  }
  const min = Math.min(...counts).toLocaleString('zh-CN')
  const max = Math.max(...counts).toLocaleString('zh-CN')
  return label + ' · ' + (min === max ? '最低 ' + min + ' 赞' : '点赞门槛 ' + min + '–' + max)
}

function RuleSchedule({ rule, update, legacyFrequency }) {
  const { frequency, weekdays } = rule
  const scheduleMode = rule.scheduleMode === 'once' ? 'once' : 'recurring'
  const frequencies = legacyFrequency
    ? [...CORE_FREQUENCY_OPTIONS, { value: 'every_3_days', label: '每 3 天' }]
    : CORE_FREQUENCY_OPTIONS

  function setFrequency(value) {
    let next = weekdays
    if (value === 'weekly') next = [weekdays[0] || 3]
    if (value === 'twice_weekly' && weekdays.length < 2) {
      const first = weekdays[0] || 3
      next = [first, first === 3 ? 6 : 3].sort()
    }
    update({ frequency: value, weekdays: next })
  }

  function choose(day) {
    if (frequency === 'weekly') update({ weekdays: [day] })
    else update({ weekdays: weekdays.includes(day) ? weekdays.filter(n => n !== day) : [...weekdays, day].sort() })
  }

  return <>
    <div className="cr-group is-full">
      <span>执行时机</span>
      <div className="cr-schedule-modes" role="radiogroup" aria-label="执行方式">
        {SCHEDULE_MODE_OPTIONS.map(opt => {
          const checked = scheduleMode === opt.value
          return (
            <button
              key={opt.value}
              type="button"
              role="radio"
              data-schedule-mode={opt.value}
              aria-checked={checked}
              onClick={() => update({ scheduleMode: opt.value })}
            >
              {opt.label}
            </button>
          )
        })}
      </div>
    </div>

    {scheduleMode === 'once' ? (
      <p className="cr-once-note">
        保存后将立即加入队列执行一次，不按周期重复运行。
      </p>
    ) : (
      <>
        <div className="cr-group">
          <span>频率</span>
          <Tabs aria-label="频率" items={frequencies} value={frequency} onValueChange={setFrequency}/>
        </div>
        {['weekly', 'twice_weekly'].includes(frequency) && <div className="cr-group">
          <span>执行星期</span>
          <div className="cr-days" role="group" aria-label="执行星期">
            {WEEKDAY_OPTIONS.map(day => <button key={day.value} type="button" aria-label={day.full}
              aria-pressed={weekdays.includes(day.value)} onClick={() => choose(day.value)}>{day.short}</button>)}
          </div>
        </div>}
        <Field label="执行时间" className="cr-time">
          <Input name="runTime" type="time" value={rule.runTime} onChange={e => update({ runTime: e.target.value })}/>
        </Field>
      </>
    )}
  </>
}

function PlatformRows({ rule, update }) {
  const { mode, thresholds, platforms } = rule
  const options = RULE_PLATFORMS[mode]
  const stars = mode === 'trending'
  const isFav = mode === 'favorites'
  return <div className="cr-platforms">
    <div className="cr-columns">
      <span>{stars ? '榜单' : '平台'}</span>
      <span>{stars ? '最低星标数' : isFav ? '最低点赞数（0 为不限）' : '最低点赞数'}</span>
    </div>
    {options.map(({ key, label }) => {
      const checked = platforms.includes(key)
      const unit = key === 'github' ? '新增星标' : key === 'hellogithub' ? '总星标' : '点赞'
      return <div key={key} className="cr-row">
        <Checkbox label={label} checked={checked} onCheckedChange={value => update({
          platforms: options.map(option => option.key).filter(item => item === key ? value : platforms.includes(item)),
        })}/>
        {checked ? <div className="cr-minimum">
          {stars && <span>{unit}</span>}
          <Input name={key} type="number" inputMode="numeric" min={0} max={10000000}
            aria-label={label + '最低' + unit + '数'} value={thresholds.minLikes[key]}
            onChange={e => update({ thresholds: {
              ...thresholds, minLikes: { ...thresholds.minLikes, [key]: e.target.value },
            } })}/>
        </div> : <span className="cr-off">未启用</span>}
      </div>
    })}
  </div>
}

function KeywordField({ value, onChange, x = false }) {
  return <div className="cr-keywords">
    <Field label={x ? 'X 高赞搜索词' : '搜索关键词'} hint={x ? '每轮最多轮换 3 个词。' : '多个关键词用逗号或换行分隔。'}>
      <Textarea name={x ? 'xSearchKeywords' : 'keywords'} value={value} placeholder="输入搜索关键词"
        onChange={e => onChange(e.target.value)}/>
    </Field>
    {!value.trim() && <Button type="button" variant="ghost" size="sm"
      onClick={() => onChange((x ? DEFAULT_OVERSEAS.xSearchKeywords : DEFAULT_WEEKLY_HOT_CONFIG.keywords).join('，'))}>
      {x ? '恢复默认 X 搜索词' : '恢复默认词'}
    </Button>}
  </div>
}

function mergeRuleTargets(targets, text, choice) {
  const items = [...targets]
  const seen = new Set(items.map(t => t.platform + '::' + t.value.toLowerCase()))
  for (const value of text.split(/[\n\r,，;；]+/).map(s => s.trim()).filter(Boolean)) {
    if (value.length > 360) return { error: '每个博主账号或网站地址最多填写 360 个字符。' }
    if (/^[a-z][\w+.-]*:/i.test(value) && !/^https?:\/\//i.test(value)) {
      return { error: '链接请以 http:// 或 https:// 开头，也可以直接填写博主账号。' }
    }
    if (/^https?:\/\//i.test(value)) {
      try { new URL(value) } catch { return { error: '请检查网站地址是否完整。' } }
    }
    const meta = inferTargetMeta(value, choice)
    if (['xiaohongshu', 'douyin', 'bilibili', 'tiktok', 'instagram'].includes(meta.platform)) {
      return { error: '仅支持 X 博主、YouTube 频道和公开网站或 RSS 地址。其他平台请选择关键词检索或慢速刷流。' }
    }
    const key = meta.platform + '::' + value.toLowerCase()
    if (seen.has(key)) continue
    if (items.length >= 40) return { error: '每个任务最多添加 40 个目标。' }
    seen.add(key)
    items.push({ id: `tgt-${Date.now().toString(36)}-${items.length + 1}`, ...meta, value, label: value })
  }
  return { items }
}

function RuleTargets({ targets, choice, setChoice, text, setText, onAdd, onRemove }) {
  return <>
    <Field label="目标类型或平台">
      <Select value={choice} onChange={e => setChoice(e.target.value)}>
        {TARGET_PLATFORM_CHOICES.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}
      </Select>
    </Field>
    <div className="cr-targets">
      <Field label="博主账号或网站地址" hint="支持 X 博主、YouTube 频道和公开网站或 RSS 地址，每行填一个。">
        <Textarea name="targets" rows={4} value={text} placeholder="@账号名或网页链接" onChange={e => setText(e.target.value)}/>
      </Field>
      <Button type="button" variant="outline" disabled={!text.trim()} onClick={onAdd}><Plus/>添加</Button>
      {targets.map(target => <div className="cr-target" key={target.id}>
        <span>{ALL_PLATFORM_LABELS[target.platform] || target.platform}</span>
        <span>{target.value}</span>
        <Button type="button" size="sm" variant="ghost" aria-label={'移除目标 ' + target.value}
          onClick={() => onRemove(target.id)}>移除</Button>
      </div>)}
    </div>
  </>
}

function FeedSteps({ rule, update }) {
  return <Field label={rule.mode === 'feed' ? '每个平台每次刷流条数' : '海外单平台刷流条数'} hint="可填 3 至 60 条">
    <Input name="feedStepsPerPlatform" type="number" min={3} max={60} inputMode="numeric"
      value={rule.overseas.feedStepsPerPlatform}
      onChange={e => update({ overseas: { ...rule.overseas, feedStepsPerPlatform: e.target.value } })}/>
  </Field>
}

function RuleAdvanced({ rule, update, open, setOpen }) {
  const { mode, thresholds, scheduleJitterMinutes } = rule
  const isOnce = rule.scheduleMode === 'once'
  const showWindow = ['search', 'feed', 'target'].includes(mode)
  const choices = [...new Set([...WINDOW_PRESETS, thresholds.publishWindowDays])]
  const details = []
  if (showWindow) details.push('近 ' + thresholds.publishWindowDays + ' 天')
  if (isRuleInteger(thresholds.maxItemsPerRun, 1, 500)) details.push('最多 ' + thresholds.maxItemsPerRun + ' 条')
  if (!isOnce && isRuleInteger(scheduleJitterMinutes, 1, 240)) details.push('浮动 ±' + scheduleJitterMinutes + ' 分钟')

  return <div className="cr-advanced">
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
      <ChevronRight size={16} aria-hidden="true"/>高级选项<small>{details.join(' · ')}</small>
    </button>
    {open && <div className="cr-options">
      {showWindow && <Field label="原帖发布时间">
        <Select value={thresholds.publishWindowDays}
          onChange={e => update({ thresholds: { ...thresholds, publishWindowDays: Number(e.target.value) } })}>
          {choices.map(days => <option value={days} key={days}>近 {days} 天</option>)}
        </Select>
      </Field>}
      <Field label="单次最多入库条数" hint="可填 1 至 500 条">
        <Input name="maxItemsPerRun" type="number" inputMode="numeric" min={1} max={500} value={thresholds.maxItemsPerRun}
          onChange={e => update({ thresholds: { ...thresholds, maxItemsPerRun: e.target.value } })}/>
      </Field>
      {mode === 'search' && <FeedSteps rule={rule} update={update}/>}
      {!isOnce && (
        <Field label="时间随机浮动（分钟）" hint="可填 0 至 240 分钟，填 0 表示准时执行。">
          <Input name="scheduleJitterMinutes" type="number" min={0} max={240} inputMode="numeric"
            value={scheduleJitterMinutes} onChange={e => update({ scheduleJitterMinutes: e.target.value })}/>
        </Field>
      )}
    </div>}
  </div>
}

function RuleSummaryFields({ summary, onChange }) {
  return <>
    <Field label="分析范围">
      <Select value={summary.scope} onChange={e => onChange({ ...summary, scope: e.target.value })}>
        {SUMMARY_SCOPE_OPTIONS.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
      </Select>
    </Field>
    <Field label="每次生成的选题数" hint="可填 2 至 12 个">
      <Input name="proposalCount" type="number" min={2} max={12} inputMode="numeric" value={summary.proposalCount}
        onChange={e => onChange({ ...summary, proposalCount: e.target.value })}/>
    </Field>
    <Checkbox label="结合半年内表现好的历史参考" checked={summary.includeHistoryRecall}
      onCheckedChange={includeHistoryRecall => onChange({ ...summary, includeHistoryRecall })}/>
  </>
}

function DealPreview({ activeDealsSummary, savedWindowDays, draftWindowDays }) {
  if (!activeDealsSummary) {
    return (
      <div className="ops-curation-deals-note">
        <p className="cfg-helper">尚未获取到商单数据，保存后将按当前窗口同步。</p>
      </div>
    )
  }
  const serverWindowDays = Number(activeDealsSummary.windowDays || savedWindowDays || 30)
  const draftDaysNum = Number(draftWindowDays)
  const isStaleWindow = Number.isFinite(draftDaysNum) && draftDaysNum > 0 && draftDaysNum !== serverWindowDays
  return (
    <div className="ops-curation-deals-note">
      {isStaleWindow && (
        <p className="cfg-deals-stale">当前为已保存的 {serverWindowDays} 天结果，保存后更新</p>
      )}
      {activeDealsSummary.count > 0 ? (
        <>
          <div className="cfg-deals-head">
            <span>待拍商单（{activeDealsSummary.count} 单）</span>
            <span>交付日期</span>
          </div>
          <div className="cfg-deals-list">
            {(activeDealsSummary.items || []).map((d, idx) => (
              <div key={d.id || `${d.client || d.title}-${idx}`} className="cfg-deals-row">
                <span className="cfg-deals-name">
                  {d.client && d.title && d.client !== d.title
                    ? `${d.client} · ${d.title}`
                    : (d.client || d.title)}
                </span>
                <span className="cfg-deals-date numeric">{d.deliveryDate || '—'}</span>
              </div>
            ))}
          </div>
        </>
      ) : (
        <p className="cfg-helper">
          当前未来 {serverWindowDays} 天窗口内暂无已排期待拍商单；在商单看板填好交付日期与简报后会自动参与匹配。
        </p>
      )}
    </div>
  )
}

function CurationOverview({
  savedAiCuration,
  activeDealsSummary,
  highCats,
  medCats,
  lowCats,
  savedNotice,
  onOpenModal,
}) {
  let dealsText = '已关闭'
  if (savedAiCuration.linkActiveDeals) {
    if (!activeDealsSummary) {
      dealsText = `未来 ${savedAiCuration.dealWindowDays} 天（尚未获取）`
    } else if (activeDealsSummary.count > 0) {
      const previewNames = (activeDealsSummary.items || [])
        .slice(0, 3)
        .map(d => d.client || d.title)
        .join('、')
      const suffix = activeDealsSummary.count > 3 ? ` 等 ${activeDealsSummary.count} 单` : ''
      dealsText = `未来 ${savedAiCuration.dealWindowDays} 天 ${activeDealsSummary.count} 单（${previewNames}${suffix}）`
    } else {
      dealsText = `未来 ${savedAiCuration.dealWindowDays} 天暂无待拍商单`
    }
  }

  return (
    <>
      <div className="ops-curation-module-head">
        <div className="ops-curation-module-title">
          <i className={'ops-lamp-dot ' + (savedAiCuration.enabled ? 'is-green' : 'is-idle')} aria-hidden="true"/>
          <strong>AI 选品</strong>
          <span className={'ops-curation-module-status' + (!savedAiCuration.enabled ? ' is-off' : '')}>
            {savedAiCuration.enabled ? '已开启' : '已关闭'}
          </span>
          {savedNotice && (
            <span className="ops-minimal-rule-saved" role="status">{savedNotice}</span>
          )}
        </div>
        <Button type="button" size="xs" variant="outline" onClick={onOpenModal}>
          <SlidersHorizontal size={12}/>规则设置
        </Button>
      </div>

      <div className="ops-curation-body">
        {!savedAiCuration.enabled && (
          <p className="ops-curation-off-note">AI 精筛已关闭，以下为已保存设置</p>
        )}

        <div className="ops-curation-grid is-top">
          <div className="ops-curation-col">
            <p className="ops-curation-lead" data-curation-key="quota">
              每轮留 {savedAiCuration.keepPerRun} 条（{savedAiCuration.hotSlots} 高热 + {savedAiCuration.darkHorseSlots} 黑马）
            </p>
            <dl className="ops-curation-dl">
              <div className="ops-curation-kv" data-curation-key="match">
                <dt>账号匹配</dt>
                <dd>≥{savedAiCuration.minMatchScore} 分</dd>
              </div>
              <div className="ops-curation-kv" data-curation-key="other">
                <dt>其他灵感</dt>
                <dd>
                  ≤{savedAiCuration.otherInspirationMaxPercent}% · 最多 {savedAiCuration.maxOtherInspiration} 条 · 精选 ≥{savedAiCuration.otherInspirationMinScore} 分
                </dd>
              </div>
            </dl>
          </div>

          <dl className="ops-curation-dl" aria-label="6 大类选品权重总览">
            <div className="ops-curation-kv" data-curation-key="weight-high">
              <dt>高权重</dt>
              <dd>{highCats.length > 0 ? highCats.join(' · ') : '无'}</dd>
            </div>
            <div className="ops-curation-kv" data-curation-key="weight-medium">
              <dt>中权重</dt>
              <dd>{medCats.length > 0 ? medCats.join(' · ') : '无'}</dd>
            </div>
            <div className="ops-curation-kv" data-curation-key="weight-low">
              <dt>低权重</dt>
              <dd>{lowCats.length > 0 ? lowCats.join(' · ') : '无'}</dd>
            </div>
          </dl>
        </div>

        <div className="ops-curation-grid is-bottom">
          <dl className="ops-curation-dl">
            <div className="ops-curation-kv" data-curation-key="model">
              <dt>精筛模型</dt>
              <dd>{formatAiModelLabel(savedAiCuration.model)}</dd>
            </div>
            <div className="ops-curation-kv" data-curation-key="deals">
              <dt>商单联动</dt>
              <dd>{dealsText}</dd>
            </div>
          </dl>

          <dl className="ops-curation-dl">
            <div className="ops-curation-kv" data-curation-key="feed-filter">
              <dt>刷流初筛</dt>
              <dd>{savedAiCuration.skipFeedKeywordFilter ? '仅按赞初筛' : '按关键词初筛'}</dd>
            </div>
            <div className="ops-curation-kv" data-curation-key="prompt">
              <dt>选品手册</dt>
              <dd>{savedAiCuration.profilePrompt.length} / 6000 字</dd>
            </div>
          </dl>
        </div>
      </div>
    </>
  )
}

export default function WeeklyHotConfigPanel({
  config,
  activeDealsSummary = null,
  refreshAuth,
  onSaved,
  onEnqueued,
  variant = 'default',
}) {
  const { user } = useAccount()
  const canViewMonitor = canUserViewModule(user, 'monitor')
  const savedConfig = useMemo(() => mergeWithDefaults(config), [config])
  const rulesList = savedConfig.rules
  const savedAiCuration = savedConfig.aiCuration || DEFAULT_AI_CURATION

  const [rulesExpanded, setRulesExpanded] = useState(false)
  const [open, setOpen] = useState(false)
  const [editingIsNew, setEditingIsNew] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [ruleDraft, setRuleDraft] = useState(() => rulesList[0] || createFreshRuleDraft('search'))
  const [baseline, setBaseline] = useState(ruleDraft)
  const [openSections, setOpenSections] = useState({ basic: true, conditions: false, schedule: false })
  const modeDrafts = useRef({})
  const fields = useRef(null)
  const [targetPlatformChoice, setTargetPlatformChoice] = useState('auto')
  const [targetInput, setTargetInput] = useState('')
  const [saving, setSaving] = useState(false)
  const [togglingRuleId, setTogglingRuleId] = useState('')
  const [enqueueing, setEnqueueing] = useState(false)
  const [queueFeedback, setQueueFeedback] = useState('')
  const [error, setError] = useState('')
  const [savedNotice, setSavedNotice] = useState('')

  // 选品标准分栏弹窗状态（从「任务设置」卡片右上角直接打开）
  const [curationOpen, setCurationOpen] = useState(false)
  const [curationDraft, setCurationDraft] = useState(() => normalizeAiCurationObj(savedAiCuration))
  const [curationBaselineJson, setCurationBaselineJson] = useState('')
  const [curationSection, setCurationSection] = useState('ranking')
  const [curationSubmitted, setCurationSubmitted] = useState(false)
  const [curationSaving, setCurationSaving] = useState(false)
  const [curationError, setCurationError] = useState('')
  const curationProblem = strategyError(curationDraft)
  const isCurationDirty = useMemo(() => JSON.stringify(curationDraft) !== curationBaselineJson, [curationDraft, curationBaselineJson])

  function openCurationModal() {
    const clean = normalizeAiCurationObj(savedAiCuration)
    setCurationDraft(clean)
    setCurationBaselineJson(JSON.stringify(clean))
    setCurationSubmitted(false)
    setCurationSection('ranking')
    setCurationError('')
    setSavedNotice('')
    setCurationOpen(true)
  }

  async function handleSaveCuration(event) {
    event.preventDefault()
    if (curationSaving || !isCurationDirty) return
    if (curationProblem) {
      setCurationSubmitted(true)
      setCurationSection(curationProblem.section)
      setTimeout(() => {
        const panel = document.querySelector('.sc-dialog[data-kind="strategy"] .sc-panel')
        if (curationProblem.section === curationSection) panel?.scrollTo(0, 0)
        const input = panel?.querySelector('[name="' + curationProblem.field + '"]')
        input?.focus({ preventScroll: true })
        input?.scrollIntoView({ block: 'nearest' })
      }, 0)
      return
    }
    const prepared = normalizeAiCurationObj(curationDraft)
    setCurationSaving(true)
    setCurationError('')
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'topics.saveWeeklyHotConfig',
          input: { aiCuration: prepared },
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) {
        await refreshAuth?.()
        throw new Error('登录状态已过期，请重新登录后再试')
      }
      if (!res.ok) throw new Error(json.error || '保存选品标准失败')
      const nextCfg = mergeWithDefaults(json.config)
      onSaved?.(nextCfg)
      const synced = normalizeAiCurationObj(nextCfg.aiCuration)
      setCurationDraft(synced)
      setCurationBaselineJson(JSON.stringify(synced))
      setSavedNotice('选品标准已保存')
      setCurationOpen(false)
    } catch (err) {
      setCurationError(err.message)
    } finally {
      setCurationSaving(false)
    }
  }

  const { mode, platforms, thresholds, overseas, summaryConfig } = ruleDraft
  const isDraftOnce = ruleDraft.scheduleMode === 'once'
  const isDirty = JSON.stringify(ruleDraft) !== JSON.stringify(baseline) || (mode === 'target' && Boolean(targetInput.trim()))
  const showGeneralKeywords = mode === 'search' && (platforms.some(key => key !== 'x') || !platforms.length)
  const showXKeywords = mode === 'search' && platforms.includes('x')
  const basicBrief = RULE_MODE_OPTIONS.find(item => item.value === mode)?.label || '关键词检索'
  const scheduleBrief = isDraftOnce
    ? '一次性 · 保存后立即执行'
    : ruleDraft.frequency === 'twice_weekly' && !ruleDraft.weekdays.length
      ? '待选星期 ' + (ruleDraft.runTime || '待选时间')
      : formatRuleScheduleText({ ...ruleDraft, runTime: ruleDraft.runTime || '待选时间' }, { forDialogSummary: true })
  const conditionsBrief = mode === 'target' && targetInput.trim()
    ? ruleConditionsBrief({ ...ruleDraft, targets: mergeRuleTargets(ruleDraft.targets, targetInput, targetPlatformChoice).items || ruleDraft.targets })
    : ruleConditionsBrief(ruleDraft)

  function editingDraft(rule) {
    const search = rule.mode === 'search'
    return {
      ...rule,
      scheduleMode: isOnceRule(rule) ? 'once' : 'recurring',
      scheduleJitterMinutes: String(rule.scheduleJitterMinutes),
      keywords: search ? rule.keywords.join('，') : '',
      thresholds: {
        ...rule.thresholds,
        minLikes: Object.fromEntries(Object.entries(rule.thresholds.minLikes).map(([key, count]) => [key, String(count)])),
        maxItemsPerRun: String(rule.thresholds.maxItemsPerRun),
      },
      overseas: {
        ...rule.overseas,
        publishWindow: ['3m', '30d', '7d', 'all'].includes(rule.overseas?.publishWindow) ? rule.overseas.publishWindow : '3m',
        clearCache: Boolean(rule.overseas?.clearCache),
        feedStepsPerPlatform: String(rule.overseas.feedStepsPerPlatform),
        xSearchKeywords: search ? rule.overseas.xSearchKeywords.join('，') : '',
      },
      summaryConfig: { ...rule.summaryConfig, proposalCount: String(rule.summaryConfig.proposalCount) },
    }
  }

  function openTask(rule, isNew) {
    if (togglingRuleId) return
    const baseDraft = editingDraft(rule)
    let activeDraft = baseDraft
    if (!isNew && baseDraft.mode === 'favorites' && baseDraft.platforms.includes('youtube')) {
      const cleanPlats = baseDraft.platforms.filter(p => p === 'xiaohongshu' || p === 'douyin')
      const migratedPlats = cleanPlats.length > 0 ? cleanPlats : ['xiaohongshu', 'douyin']
      activeDraft = {
        ...baseDraft,
        name: baseDraft.name === 'YouTube 点赞与稍后观看同步' ? defaultRuleName('favorites') : baseDraft.name,
        platforms: migratedPlats,
        thresholds: {
          ...baseDraft.thresholds,
          minLikes: {
            ...baseDraft.thresholds.minLikes,
            ...(cleanPlats.length === 0 ? { xiaohongshu: '0', douyin: '0' } : {}),
          },
        },
      }
    }
    modeDrafts.current = {}
    setOpenSections({ basic: true, conditions: false, schedule: false })
    setEditingIsNew(isNew)
    setRuleDraft(activeDraft)
    setBaseline(baseDraft)
    setTargetInput('')
    setTargetPlatformChoice('auto')
    setAdvancedOpen(false)
    setError('')
    setSavedNotice('')
    setOpen(true)
  }

  function openEditRuleModal(rule) {
    openTask(normalizeSingleRule(rule), false)
  }

  function openCreateRuleModal() {
    openTask(createFreshRuleDraft('search', savedConfig), true)
  }

  function update(patch) {
    setError('')
    setRuleDraft(cur => ({ ...cur, ...patch }))
  }

  function switchRuleMode(nextMode) {
    if (mode === nextMode) return
    // 各类型分别保留未保存的条件，切回时也保留尚未通过校验的输入。
    modeDrafts.current[mode] = ruleDraft
    const next = modeDrafts.current[nextMode] || editingDraft(createFreshRuleDraft(nextMode, savedConfig))
    const defaultName = ruleDraft.name === defaultRuleName(mode)
    const defaultTime = mode === 'summary' ? '20:30' : '09:00'
    update({
      ...next,
      id: ruleDraft.id,
      name: defaultName ? defaultRuleName(nextMode) : ruleDraft.name,
      enabled: ruleDraft.enabled,
      scheduleMode: ruleDraft.scheduleMode,
      frequency: ruleDraft.frequency,
      weekdays: ruleDraft.weekdays,
      runTime: modeDrafts.current[nextMode]?.runTime ?? (ruleDraft.runTime === defaultTime
        ? (nextMode === 'summary' ? '20:30' : '09:00') : ruleDraft.runTime),
    })
  }

  function handleModeKeyDown(event, currentMode) {
    const idx = RULE_MODE_OPTIONS.findIndex(item => item.value === currentMode)
    if (idx < 0) return
    let nextIdx = -1
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIdx = (idx + 1) % RULE_MODE_OPTIONS.length
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIdx = (idx - 1 + RULE_MODE_OPTIONS.length) % RULE_MODE_OPTIONS.length
    }
    if (nextIdx >= 0) {
      event.preventDefault()
      const nextVal = RULE_MODE_OPTIONS[nextIdx].value
      switchRuleMode(nextVal)
      setTimeout(() => {
        fields.current?.querySelector(`.cr-mode-card[data-mode="${nextVal}"]`)?.focus()
      }, 0)
    }
  }

  function toggleSection(id) {
    setOpenSections(cur => ({ ...cur, [id]: !cur[id] }))
  }

  function invalid(message, field, targetSection = 'conditions', advanced = false) {
    setOpenSections(cur => ({ ...cur, [targetSection]: true }))
    if (advanced) setAdvancedOpen(true)
    setError(message)
    setTimeout(() => {
      const el = fields.current?.querySelector(field)
      el?.focus({ preventScroll: true })
      el?.scrollIntoView({ block: 'nearest' })
    }, 0)
  }

  function addTargets() {
    const result = mergeRuleTargets(ruleDraft.targets, targetInput, targetPlatformChoice)
    if (result.error) return invalid(result.error, '[name=targets]')
    update({ targets: result.items })
    setTargetInput('')
  }

  async function persistRulesArray(nextRulesArray, { closeAfterSave = false } = {}) {
    const res = await fetch('/api/workbench', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'topics.saveWeeklyHotConfig', input: { rules: nextRulesArray } }),
    })
    const json = await res.json().catch(() => ({}))
    if (res.status === 401) {
      await refreshAuth?.()
      throw new Error('登录状态已过期，请重新登录后再试')
    }
    if (!res.ok) throw new Error(json.error || '保存任务失败')
    const nextCfg = mergeWithDefaults(json.config)
    onSaved?.(nextCfg)
    if (closeAfterSave) setOpen(false)
    return nextCfg
  }

  async function quickToggleRuleEnabled(rule) {
    if (togglingRuleId || saving) return
    setTogglingRuleId(rule.id)
    setError('')
    try {
      const nextRules = rulesList.map(r => (r.id === rule.id ? { ...r, enabled: !r.enabled } : r))
      await persistRulesArray(nextRules)
      setSavedNotice(`已${!rule.enabled ? '启用' : '暂停'}「${rule.name}」`)
    } catch (err) {
      setError(err.message)
    } finally {
      setTogglingRuleId('')
    }
  }

  async function handleDeleteCurrentRule() {
    if (saving || editingIsNew || rulesList.length <= 1) return
    setSaving(true)
    setError('')
    try {
      const nextRules = rulesList.filter(r => r.id !== ruleDraft.id)
      await persistRulesArray(nextRules, { closeAfterSave: true })
      setSavedNotice(`已删除任务「${baseline.name}」`)
    } catch (err) {
      setError(err.message)
    } finally {
      setSaving(false)
    }
  }

  async function quickEnqueue() {
    if (enqueueing) return
    setEnqueueing(true)
    setError('')
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'ops.enqueueTask', input: { kind: 'weekly_hot' } }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) {
        await refreshAuth?.()
        return
      }
      if (!res.ok) throw new Error(json.error || '加入队列失败')
      const pos = json.task?.queuePosition || 1
      setQueueFeedback(`已加入 Mac mini 队列（第 #${pos} 位）`)
      if (json.monitor) onEnqueued?.(json.monitor)
    } catch (err) {
      setError(err.message)
    } finally {
      setEnqueueing(false)
    }
  }

  async function saveConfig(event) {
    event.preventDefault()
    const isOnce = ruleDraft.scheduleMode === 'once'
    if (saving || (!editingIsNew && !isDirty && !isOnce)) return
    if (!editingIsNew && !rulesList.some(rule => rule.id === ruleDraft.id)) {
      setError('这项任务已被删除，请关闭弹窗后查看最新任务。')
      return
    }
    if (!ruleDraft.name.trim()) return invalid('请填写任务名称。', '[name=taskName]', 'basic')

    const mustValidateContent = Boolean(ruleDraft.enabled) || isOnce
    let targets = []
    if (mode === 'target') {
      const result = mergeRuleTargets(ruleDraft.targets, targetInput, targetPlatformChoice)
      if (result.error) return invalid(result.error, '[name=targets]')
      targets = result.items
      if (mustValidateContent && !targets.length) return invalid('请填写博主账号或网站地址。', '[name=targets]')
    } else if (mode === 'summary') {
      if (!isRuleInteger(summaryConfig.proposalCount, 2, 12)) {
        return invalid('每次生成的选题数应为 2 至 12 之间的整数。', '[name=proposalCount]')
      }
    } else if (mustValidateContent && !platforms.length) {
      return invalid(mode === 'trending' ? '请至少选择一个榜单。' : '请至少选择一个平台。', '[role=checkbox]')
    }

    const minLikes = Object.fromEntries(Object.entries(baseline.thresholds.minLikes).map(([key, count]) => [key, Number(count)]))
    for (const { key, label } of RULE_PLATFORMS[mode] || []) {
      const value = thresholds.minLikes[key]
      if (!isRuleInteger(value, 0, 10000000)) {
        if (!platforms.includes(key)) continue
        const unit = mode === 'trending' ? '星标' : '点赞'
        return invalid(label + '的最低' + unit + '数应为 0 至 10,000,000 之间的整数。', '[name=' + key + ']')
      }
      minLikes[key] = Number(value)
    }

    const keywords = showGeneralKeywords && platforms.length ? parseInputKeywords(ruleDraft.keywords.replaceAll('；', '，')) : []
    const xSearchKeywords = showXKeywords ? parseInputKeywords(overseas.xSearchKeywords.replaceAll('；', '，')) : []
    if (mustValidateContent && showGeneralKeywords && !keywords.length) {
      return invalid('请填写至少一个搜索关键词。', '[name=keywords]')
    }
    if (mustValidateContent && showXKeywords && !showGeneralKeywords && !xSearchKeywords.length) {
      return invalid('请填写至少一个 X 搜索词。', '[name=xSearchKeywords]')
    }
    if (new Set(keywords.map(word => word.toLowerCase())).size > 40) {
      return invalid('搜索关键词最多填写 40 个。', '[name=keywords]')
    }
    if (overseas.xSearchKeywords !== baseline.overseas.xSearchKeywords && new Set(xSearchKeywords.map(word => word.toLowerCase())).size > 20) {
      return invalid('X 高赞搜索词最多填写 20 个。', '[name=xSearchKeywords]')
    }
    if (['feed', 'search'].includes(mode) && !isRuleInteger(overseas.feedStepsPerPlatform, 3, 60)) {
      return invalid('每个平台的刷流条数应为 3 至 60 之间的整数。', '[name=feedStepsPerPlatform]', 'conditions', mode === 'search')
    }
    if (mode !== 'summary' && !isRuleInteger(thresholds.maxItemsPerRun, 1, 500)) {
      return invalid('单次最多入库条数应为 1 至 500 之间的整数。', '[name=maxItemsPerRun]', 'conditions', true)
    }
    if (!isOnce) {
      if (mode !== 'summary' && !isRuleInteger(ruleDraft.scheduleJitterMinutes, 0, 240)) {
        return invalid('时间随机浮动应为 0 至 240 之间的整数。', '[name=scheduleJitterMinutes]', 'conditions', true)
      }
      if (ruleDraft.frequency === 'twice_weekly' && ruleDraft.weekdays.length < 2) {
        return invalid('每周多次需要选择至少两天。', '.cr-days button', 'schedule')
      }
      if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(ruleDraft.runTime)) {
        return invalid('请选择执行时间。', '[name=runTime]', 'schedule')
      }
    }

    const safeJitter = mode === 'summary'
      ? 0
      : (isRuleInteger(ruleDraft.scheduleJitterMinutes, 0, 240) ? Number(ruleDraft.scheduleJitterMinutes) : 30)
    const safeRunTime = /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(ruleDraft.runTime) ? ruleDraft.runTime : (mode === 'summary' ? '20:30' : '09:00')

    const preparedRule = {
      ...ruleDraft,
      name: ruleDraft.name.trim(),
      scheduleMode: isOnce ? 'once' : 'recurring',
      enabled: isOnce ? false : Boolean(ruleDraft.enabled),
      runTime: safeRunTime,
      scheduleJitterMinutes: safeJitter,
      platforms: mode === 'target' ? [...new Set(targets.map(t => t.platform).filter(p => p !== 'website'))] : platforms,
      keywords,
      targets,
      summaryConfig: { ...summaryConfig, proposalCount: Number(summaryConfig.proposalCount) },
      thresholds: { ...thresholds, minLikes, maxItemsPerRun: Number(thresholds.maxItemsPerRun) },
      overseas: {
        ...overseas,
        publishWindow: ['3m', '30d', '7d', 'all'].includes(overseas.publishWindow) ? overseas.publishWindow : '3m',
        clearCache: Boolean(overseas.clearCache),
        feedStepsPerPlatform: Number(overseas.feedStepsPerPlatform) || 25,
        xSearchKeywords,
      },
    }
    const nextRules = editingIsNew ? [...rulesList, preparedRule]
      : rulesList.map(r => r.id === preparedRule.id ? preparedRule : r)
    setSaving(true)
    setError('')
    try {
      await persistRulesArray(nextRules, { closeAfterSave: !isOnce })
      if (isOnce) {
        const syncedDraft = editingDraft(normalizeSingleRule(preparedRule))
        setEditingIsNew(false)
        setRuleDraft(syncedDraft)
        setBaseline(syncedDraft)
        const enqRes = await fetch('/api/workbench', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'ops.enqueueTask',
            input: { ruleId: preparedRule.id },
          }),
        })
        const enqJson = await enqRes.json().catch(() => ({}))
        if (enqRes.status === 401) {
          await refreshAuth?.()
          throw new Error('任务已保存，但登录状态已过期，请重新登录后派发执行')
        }
        if (!enqRes.ok) {
          throw new Error(`任务已保存，但立即派发入队失败：${enqJson.error || '请稍后重试'}`)
        }
        setOpen(false)
        setSavedNotice(`一次性任务已保存并加入队列`)
        onEnqueued?.(enqJson.monitor, preparedRule)
      } else {
        setSavedNotice('任务已保存')
      }
    } catch (err) {
      setError(err.message)
    } finally {
      setSaving(false)
    }
  }

  const recurringRules = rulesList.filter(r => !isOnceRule(r))
  const enabledRules = recurringRules.filter(r => r.enabled)
  const enabledRulesCount = enabledRules.length
  const onceRulesCount = rulesList.length - recurringRules.length
  const opsRulesSummary = enabledRulesCount === 0
    ? (onceRulesCount > 0 ? `无启用定时 · ${onceRulesCount} 条一次性` : '已暂停')
    : enabledRulesCount === 1
      ? `已启用 1 / ${rulesList.length} 条 · ${formatRuleScheduleText(enabledRules[0])}`
      : `已启用 ${enabledRulesCount} / ${rulesList.length} 条`
  return (
    <>
      {variant === 'ops-minimal' ? (
        <div className={'ops-task-rules-wrap' + (rulesExpanded ? ' is-open' : '')}>
          <div className="ops-minimal-rule-bar">
            <button
              type="button"
              className="ops-minimal-rule-toggle"
              aria-expanded={rulesExpanded}
              onClick={() => setRulesExpanded(v => !v)}
            >
              <ChevronRight size={14} className="ops-fold-arrow" aria-hidden="true"/>
              <span className="ops-minimal-rule-left">
                <i className={'ops-lamp-dot ' + (enabledRulesCount > 0 ? 'is-green' : 'is-yellow')} aria-hidden="true"/>
                <strong>任务设置</strong>
                <span className="ops-minimal-rule-time">{opsRulesSummary}</span>
                {savedNotice && !open && !curationOpen && (
                  <span className="ops-minimal-rule-saved" role="status">{savedNotice}</span>
                )}
              </span>
            </button>

            <div className="ops-minimal-rule-actions">
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="ops-curation-trigger-btn"
                disabled={Boolean(togglingRuleId)}
                onClick={openCurationModal}
              >
                <SlidersHorizontal size={12}/>
                <span>选品标准</span>
                <em className="ops-curation-btn-summary">
                  {savedAiCuration.enabled ? `每轮留 ${savedAiCuration.keepPerRun} 条` : '已关闭'}
                </em>
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={Boolean(togglingRuleId)}
                onClick={openCreateRuleModal}
              >
                <Plus size={12}/>新建任务
              </Button>
            </div>
          </div>

          {!open && !curationOpen && error && (
            <p className="ops-monitor-error" role="alert" style={{ margin: '0 16px 10px' }}>{error}</p>
          )}

          {rulesExpanded && (
            <RuleList
              rules={rulesList}
              togglingRuleId={togglingRuleId}
              onToggle={rule => void quickToggleRuleEnabled(rule)}
              onEdit={openEditRuleModal}
            />
          )}
        </div>
      ) : (
        <div className="weekly-hot-compact-bar weekly-hot-config-bar">
          <div className="weekly-hot-config-summary">
            <span className="weekly-hot-config-badge">
              <Flame size={14}/>
              <strong>任务设置</strong>
            </span>
            <span className={'weekly-hot-status-pill' + (enabledRulesCount > 0 ? ' is-on' : ' is-off')}>
              {enabledRulesCount > 0 ? `已启用 ${enabledRulesCount} 条` : '已暂停'}
            </span>
            {queueFeedback && (
              canViewMonitor ? (
                <a href="#monitor" className="weekly-hot-saved-inline">
                  <Check size={13}/>{queueFeedback} · 查看队列 →
                </a>
              ) : (
                <span className="weekly-hot-saved-inline" role="status">
                  <Check size={13}/>{queueFeedback}
                </span>
              )
            )}
            {savedNotice && !open && !queueFeedback && (
              <span className="weekly-hot-saved-inline" role="status">
                <Check size={13}/>任务已更新
              </span>
            )}
          </div>

          <div className="weekly-hot-config-bar-actions">
            <Button type="button" size="sm" variant="ghost"
              disabled={enqueueing || savedConfig.platforms.length === 0}
              onClick={quickEnqueue}>
              <Play size={13}/>
              <span>{enqueueing ? '入队中…' : '派发到队列'}</span>
            </Button>
            <Button type="button" size="sm" variant="outline"
              onClick={() => openEditRuleModal(rulesList[0] || createFreshRuleDraft('search'))}>
              <SlidersHorizontal size={13}/>
              <span>编辑任务</span>
            </Button>
          </div>
        </div>
      )}

      <ConfigDialogFrame
        open={open}
        onOpenChange={next => { setOpen(next); setError('') }}
        kind="rule"
        title={editingIsNew ? '新建任务' : '编辑任务'}
        description={isDraftOnce
          ? (scheduleBrief + ' · ' + conditionsBrief)
          : ((ruleDraft.enabled ? '' : '已暂停定时 · ') + scheduleBrief + ' · ' + conditionsBrief)}
        onSubmit={saveConfig}
        saving={saving}
        dirty={isDirty}
        canSave={editingIsNew || isDirty || isDraftOnce}
        error={error}
        onDelete={!editingIsNew && rulesList.length > 1 ? handleDeleteCurrentRule : undefined}
        footerStart={!isDraftOnce ? (
          <Checkbox
            label="启用定时"
            checked={Boolean(ruleDraft.enabled)}
            disabled={saving}
            onCheckedChange={enabled => update({ enabled: Boolean(enabled) })}
          />
        ) : null}
        submitLabel={isDraftOnce ? '保存并立即执行' : '保存'}
        savingLabel={isDraftOnce ? '保存并派发中…' : '保存中…'}
      >
        <div className="cr-form cr-sections" ref={fields}>
          <section className="cr-section" data-rule-section="basic">
            <button
              type="button"
              className="cr-section-toggle"
              aria-expanded={Boolean(openSections.basic)}
              onClick={() => toggleSection('basic')}
            >
              <span className="cr-section-title">{RULE_SECTIONS[0].label}</span>
              <span className="cr-section-summary">{basicBrief}</span>
              <ChevronRight size={16} className="cr-section-arrow" aria-hidden="true"/>
            </button>
            {openSections.basic && (
              <div className="cr-section-body" data-section-body="basic">
                <div className="cr-mode-picker" role="radiogroup" aria-label="任务类型">
                  <span className="cr-field-label">任务类型</span>
                  {RULE_MODE_GROUPS.map(group => (
                    <div key={group.id} className="cr-mode-group" data-mode-group={group.id}>
                      <span className="cr-mode-group-title">{group.label}</span>
                      <div className="cr-mode-grid">
                        {group.items.map(item => {
                          const selected = mode === item.value
                          return (
                            <button
                              key={item.value}
                              type="button"
                              role="radio"
                              data-mode={item.value}
                              aria-checked={selected}
                              tabIndex={selected ? 0 : -1}
                              className={'cr-mode-card' + (selected ? ' is-selected' : '')}
                              onKeyDown={e => handleModeKeyDown(e, item.value)}
                              onClick={() => switchRuleMode(item.value)}
                            >
                              <strong>{item.label}</strong>
                              <small>{item.hint}</small>
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  ))}
                </div>
                <Field label="任务名称">
                  <Input name="taskName" value={ruleDraft.name} placeholder="输入任务名称" maxLength={60}
                    onChange={e => update({ name: e.target.value })}/>
                </Field>
              </div>
            )}
          </section>

          <section className="cr-section" data-rule-section="conditions">
            <button
              type="button"
              className="cr-section-toggle"
              aria-expanded={Boolean(openSections.conditions)}
              onClick={() => toggleSection('conditions')}
            >
              <span className="cr-section-title">{RULE_SECTIONS[1].label}</span>
              <span className="cr-section-summary">{conditionsBrief}</span>
              <ChevronRight size={16} className="cr-section-arrow" aria-hidden="true"/>
            </button>
            {openSections.conditions && (
              <div className="cr-section-body" data-section-body="conditions">
                {RULE_PLATFORMS[mode] && <PlatformRows rule={ruleDraft} update={update}/>}
                {showGeneralKeywords && <KeywordField value={ruleDraft.keywords} onChange={keywords => update({ keywords })}/>}
                {showXKeywords && <KeywordField x value={overseas.xSearchKeywords}
                  onChange={xSearchKeywords => update({ overseas: { ...overseas, xSearchKeywords } })}/>}
                {mode === 'feed' && <>
                  <FeedSteps rule={ruleDraft} update={update}/>
                  <Checkbox label="在原平台收藏达标内容（YouTube 加入稍后观看）" checked={overseas.autoBookmark}
                    onCheckedChange={autoBookmark => update({ overseas: { ...overseas, autoBookmark } })}/>
                  {platforms.includes('youtube') && <small>读取 YouTube 首页推荐前，请先在抓取机登录对应账号。</small>}
                </>}
                {mode === 'favorites' && <>
                  <div className="cr-group is-full">
                    <span>发布时间范围</span>
                    <div className="cr-fav-windows" role="radiogroup" aria-label="收藏发布时间范围">
                      {FAVORITE_PUBLISH_WINDOW_OPTIONS.map(opt => {
                        const checked = (overseas.publishWindow || '3m') === opt.value
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            role="radio"
                            data-window={opt.value}
                            aria-checked={checked}
                            onClick={() => update({ overseas: { ...overseas, publishWindow: opt.value } })}
                          >
                            {opt.label}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                  <Checkbox
                    label="不过滤主题关键词（同步所选时间范围内全部收藏视频与小红书图文）"
                    checked={Boolean(overseas.skipThemeFilter)}
                    onCheckedChange={checked => update({ overseas: { ...overseas, skipThemeFilter: Boolean(checked) } })}
                  />
                  <Checkbox
                    label="清空本机已跳过记录，重新完整扫描"
                    checked={Boolean(overseas.clearCache)}
                    onCheckedChange={checked => update({ overseas: { ...overseas, clearCache: Boolean(checked) } })}
                  />
                  <small>最低点赞填 0 表示不限赞数；自动跳过本人作品与已收录内容。</small>
                </>}
                {mode === 'target' && <RuleTargets targets={ruleDraft.targets}
                  choice={targetPlatformChoice} setChoice={choice => { setError(''); setTargetPlatformChoice(choice) }}
                  text={targetInput} setText={text => { setError(''); setTargetInput(text) }}
                  onAdd={addTargets} onRemove={id => update({ targets: ruleDraft.targets.filter(t => t.id !== id) })}/>}
                {mode === 'summary'
                  ? <RuleSummaryFields summary={summaryConfig} onChange={summaryConfig => update({ summaryConfig })}/>
                  : <RuleAdvanced rule={ruleDraft} update={update} open={advancedOpen} setOpen={setAdvancedOpen}/>}
              </div>
            )}
          </section>

          <section className="cr-section" data-rule-section="schedule">
            <button
              type="button"
              className="cr-section-toggle"
              aria-expanded={Boolean(openSections.schedule)}
              onClick={() => toggleSection('schedule')}
            >
              <span className="cr-section-title">{RULE_SECTIONS[2].label}</span>
              <span className="cr-section-summary">{scheduleBrief}</span>
              <ChevronRight size={16} className="cr-section-arrow" aria-hidden="true"/>
            </button>
            {openSections.schedule && (
              <div className="cr-section-body" data-section-body="schedule">
                <RuleSchedule rule={ruleDraft} update={update}
                  legacyFrequency={baseline?.frequency === 'every_3_days'}/>
              </div>
            )}
          </section>
        </div>
      </ConfigDialogFrame>

      <ConfigDialogFrame
        open={curationOpen}
        onOpenChange={setCurationOpen}
        kind="strategy"
        title="选品标准"
        description={`每轮 ${curationDraft.keepPerRun} 条 · 高热 ${curationDraft.hotSlots} 条 · 黑马 ${curationDraft.darkHorseSlots} 条`}
        switchChecked={curationDraft.enabled}
        switchLabel="启用 AI 精筛"
        onSwitchChange={enabled => { setCurationError(''); setCurationDraft(cur => ({ ...cur, enabled })) }}
        sections={strategySections}
        section={curationSection}
        onSectionChange={setCurationSection}
        onSubmit={handleSaveCuration}
        error={curationError}
        saving={curationSaving}
        dirty={isCurationDirty}
      >
        <Strategy
          section={curationSection}
          draft={curationDraft}
          problem={curationSubmitted ? curationProblem : null}
          update={patch => {
            setCurationError('')
            setCurationDraft(cur => ({ ...cur, ...patch }))
          }}
          deals={<DealPreview activeDealsSummary={activeDealsSummary}
            savedWindowDays={savedAiCuration.dealWindowDays} draftWindowDays={curationDraft.dealWindowDays}/>}
        />
      </ConfigDialogFrame>
    </>
  )
}

export function AiCurationMonitorModule({ config, activeDealsSummary = null, refreshAuth, onSaved }) {
  const savedConfig = useMemo(() => mergeWithDefaults(config), [config])
  const savedAiCuration = savedConfig.aiCuration || DEFAULT_AI_CURATION

  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState(() => normalizeAiCurationObj(savedAiCuration))
  const [baselineJson, setBaselineJson] = useState('')
  const [section, setSection] = useState('ranking')
  const [submitted, setSubmitted] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [savedNotice, setSavedNotice] = useState('')
  const problem = strategyError(draft)

  function openModal() {
    const clean = normalizeAiCurationObj(savedAiCuration)
    setDraft(clean)
    setBaselineJson(JSON.stringify(clean))
    setSubmitted(false)
    setSection('ranking')
    setError('')
    setSavedNotice('')
    setOpen(true)
  }

  const isDirty = useMemo(() => JSON.stringify(draft) !== baselineJson, [draft, baselineJson])

  const highCats = useMemo(
    () => CURATION_CATEGORY_KEYS.filter(k => (savedAiCuration.categoryWeights?.[k] || DEFAULT_CATEGORY_WEIGHTS[k]) === 'high'),
    [savedAiCuration],
  )
  const medCats = useMemo(
    () => CURATION_CATEGORY_KEYS.filter(k => (savedAiCuration.categoryWeights?.[k] || DEFAULT_CATEGORY_WEIGHTS[k]) === 'medium'),
    [savedAiCuration],
  )
  const lowCats = useMemo(
    () => CURATION_CATEGORY_KEYS.filter(k => (savedAiCuration.categoryWeights?.[k] || DEFAULT_CATEGORY_WEIGHTS[k]) === 'low'),
    [savedAiCuration],
  )

  async function handleSave(event) {
    event.preventDefault()
    if (saving || !isDirty) return
    if (problem) {
      setSubmitted(true)
      setSection(problem.section)
      requestAnimationFrame(() => {
        const panel = document.querySelector('.sc-dialog[data-kind="strategy"] .sc-panel')
        if (problem.section === section) panel?.scrollTo(0, 0)
        const input = panel?.querySelector('[name="' + problem.field + '"]')
        input?.focus({ preventScroll: true })
        input?.scrollIntoView({ block: 'nearest' })
      })
      return
    }
    const prepared = normalizeAiCurationObj(draft)
    setSaving(true)
    setError('')
    setSavedNotice('')
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'topics.saveWeeklyHotConfig',
          input: { aiCuration: prepared },
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) {
        await refreshAuth?.()
        throw new Error('登录状态已过期，请重新登录后再试')
      }
      if (!res.ok) throw new Error(json.error || '保存规则设置失败')
      const nextCfg = mergeWithDefaults(json.config)
      onSaved?.(nextCfg)
      const synced = normalizeAiCurationObj(nextCfg.aiCuration)
      setDraft(synced)
      setBaselineJson(JSON.stringify(synced))
      setSavedNotice('已保存')
      setOpen(false)
    } catch (err) {
      setError(err.message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="ops-curation-module" aria-label="AI 选品模块">
      <CurationOverview
        savedAiCuration={savedAiCuration}
        activeDealsSummary={activeDealsSummary}
        highCats={highCats}
        medCats={medCats}
        lowCats={lowCats}
        savedNotice={!open ? savedNotice : ''}
        onOpenModal={openModal}
      />

      <ConfigDialogFrame
        open={open} onOpenChange={setOpen} kind="strategy" title="规则设置"
        description={`每轮 ${draft.keepPerRun} 条 · 高热 ${draft.hotSlots} 条 · 黑马 ${draft.darkHorseSlots} 条`}
        switchChecked={draft.enabled} switchLabel="启用 AI 精筛"
        onSwitchChange={enabled => { setError(''); setDraft(cur => ({ ...cur, enabled })) }}
        sections={strategySections} section={section} onSectionChange={setSection}
        onSubmit={handleSave} error={error} saving={saving} dirty={isDirty}
      >
        <Strategy section={section} draft={draft} problem={submitted ? problem : null}
          update={patch => {
            setError('')
            setDraft(cur => ({ ...cur, ...patch }))
          }}
          deals={<DealPreview activeDealsSummary={activeDealsSummary}
            savedWindowDays={savedAiCuration.dealWindowDays} draftWindowDays={draft.dealWindowDays}/>}
        />
      </ConfigDialogFrame>
    </div>
  )
}
