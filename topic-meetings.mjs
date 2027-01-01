import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { kvReadRevision } from './db.mjs'
import { cloud, fail, readJson, storagePrefix, writeJson } from './storage.mjs'
import {
  cleanHuangbaiWording,
  completeWorkbenchTextWithMeta,
  extractJsonObject,
  isSupportedFeishuHost,
  requestFeishu,
} from './content-sources.mjs'
import { applyMeetingDecisionsToTopics, findTopicById, readTopics } from './topics.mjs'
import { todayDate, topicDecisions } from './src/model.js'
import { sourceLabel } from './src/topic-week.js'

const runFile = promisify(execFile)
const MEETINGS_PATH = storagePrefix + 'topic-meetings.json'
const MAX_MEETINGS = 60
const DEFAULT_MIN_AUTO_SEGMENT_MS = 10_000
const STALE_LIVE_AUTO_CLOSE_MS = 10 * 60 * 60 * 1000
const MINUTE_TOKEN_RE = /^[A-Za-z0-9]{18,36}$/

const emptyMeetings = () => ({ revision: 0, items: [] })
let meetingWrites = Promise.resolve()
const activeAnalysisJobs = new Map()
let customFeishuFetcher = null
let customMeetingAnalyzer = null

export function setTopicMeetingTestHooks({ feishuFetcher = null, analyzer = null } = {}) {
  customFeishuFetcher = feishuFetcher
  customMeetingAnalyzer = analyzer
}

function runMeetingWrite(task) {
  const next = meetingWrites.then(task)
  meetingWrites = next.catch(() => {})
  return next
}

const clean = (val, limit = 500) => typeof val === 'string'
  ? val.replace(/\u0000/g, '').trim().slice(0, limit)
  : ''

function resolveNowMs(rawNow) {
  if (typeof rawNow === 'number' && Number.isFinite(rawNow) && rawNow > 0) return rawNow
  if (typeof rawNow === 'string' && rawNow.trim()) {
    const parsed = Date.parse(rawNow)
    if (Number.isFinite(parsed)) return parsed
  }
  return Date.now()
}

export function formatOffsetClock(secRaw) {
  const sec = Math.max(0, Math.round(Number(secRaw) || 0))
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  const mm = String(m).padStart(2, '0')
  const ss = String(s).padStart(2, '0')
  return h > 0 ? `${String(h).padStart(2, '0')}:${mm}:${ss}` : `${mm}:${ss}`
}

function defaultMeetingTitle(nowMs) {
  const d = new Date(nowMs)
  const fmt = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: 'numeric',
    day: 'numeric',
  }).format(d)
  return `${fmt} 选题会`
}

function meetingsView(data) {
  const items = Array.isArray(data?.items) ? data.items : []
  const activeMeeting = items.find(m => m && m.status === 'live') || null
  return {
    revision: Number(data?.revision) || 0,
    activeMeetingId: activeMeeting?.id || '',
    items,
  }
}

export async function readTopicMeetingsRevision() {
  if (!cloud) {
    const meta = kvReadRevision(MEETINGS_PATH)
    return meta.exists ? meta.revision : 0
  }
  const { data } = await readJson(MEETINGS_PATH, emptyMeetings)
  return Number(data?.revision) || 0
}

export async function readTopicMeetings() {
  const { data } = await readJson(MEETINGS_PATH, emptyMeetings)
  return meetingsView(data)
}

function closeOpenSegment(meeting, endIso) {
  if (!Array.isArray(meeting.segments) || !meeting.segments.length) return
  const last = meeting.segments.at(-1)
  if (last && !last.endedAt) {
    const startMs = Date.parse(last.startedAt)
    const endMs = Date.parse(endIso)
    last.endedAt = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs < startMs
      ? last.startedAt
      : endIso
  }
}

export function startTopicMeeting(input = {}, actor) {
  if (!actor?.id) fail('请先登录账号', 401)
  const nowMs = resolveNowMs(input._now)
  const nowIso = new Date(nowMs).toISOString()
  const title = clean(input.title, 120) || defaultMeetingTitle(nowMs)
  const forceNew = Boolean(input.forceNew)

  return runMeetingWrite(async () => {
    const { data, etag } = await readJson(MEETINGS_PATH, emptyMeetings, true)
    data.items = Array.isArray(data.items) ? data.items : []
    const existingLive = data.items.find(m => m && m.status === 'live')
    if (existingLive) {
      const lastActMs = Date.parse(existingLive.updatedAt || existingLive.startedAt) || nowMs
      if (!forceNew && (nowMs - lastActMs) < STALE_LIVE_AUTO_CLOSE_MS) {
        return {
          ...meetingsView(data),
          meeting: existingLive,
          alreadyLive: true,
        }
      }
      const autoCloseIso = new Date(Math.min(nowMs, lastActMs + 15 * 60 * 1000)).toISOString()
      closeOpenSegment(existingLive, autoCloseIso)
      existingLive.status = 'ended'
      existingLive.endedAt = autoCloseIso
      existingLive.currentTopicId = ''
      existingLive.updatedAt = nowIso
    }

    const meeting = {
      id: 'mtg_' + randomUUID().replace(/-/g, '').slice(0, 16),
      title,
      date: todayDate(new Date(nowMs)),
      status: 'live',
      startedAt: nowIso,
      endedAt: null,
      createdBy: { id: actor.id, name: actor.name },
      presenterId: actor.id,
      presenterName: actor.name,
      presenterSwitchedAt: nowIso,
      presenterHistory: [
        { presenterId: actor.id, presenterName: actor.name, at: nowIso, action: 'start' },
      ],
      currentTopicId: '',
      segments: [],
      feishu: null,
      analysisError: '',
      analyzedAt: null,
      analyzedProvider: '',
      overviewSummary: '',
      topicReviews: [],
      updatedAt: nowIso,
    }
    data.items.unshift(meeting)
    if (data.items.length > MAX_MEETINGS) data.items.length = MAX_MEETINGS
    data.revision = (Number(data.revision) || 0) + 1
    await writeJson(MEETINGS_PATH, data, etag)
    return {
      ...meetingsView(data),
      meeting,
      alreadyLive: false,
    }
  })
}

export function claimTopicMeetingPresenter(input = {}, actor) {
  if (!actor?.id) fail('请先登录账号', 401)
  const nowMs = resolveNowMs(input._now)
  const nowIso = new Date(nowMs).toISOString()
  const targetId = clean(input.meetingId, 80)

  return runMeetingWrite(async () => {
    const { data, etag } = await readJson(MEETINGS_PATH, emptyMeetings, true)
    const meeting = targetId
      ? data.items?.find(m => m.id === targetId)
      : data.items?.find(m => m.status === 'live')
    if (!meeting) fail('当前没有进行中的选题会', 404)
    if (meeting.status !== 'live') fail('这场选题会已结束，不能再切换投屏人', 409)

    if (meeting.presenterId !== actor.id) {
      meeting.presenterId = actor.id
      meeting.presenterName = actor.name
      meeting.presenterSwitchedAt = nowIso
      meeting.presenterHistory = Array.isArray(meeting.presenterHistory) ? meeting.presenterHistory : []
      meeting.presenterHistory.push({
        presenterId: actor.id,
        presenterName: actor.name,
        at: nowIso,
        action: 'claim',
      })
      meeting.updatedAt = nowIso
      data.revision = (Number(data.revision) || 0) + 1
      await writeJson(MEETINGS_PATH, data, etag)
    }
    return {
      ...meetingsView(data),
      meeting,
    }
  })
}

function resolveSegmentTopicMeta(topic, input = {}) {
  const title = clean(
    topic?.title ||
    input.topicTitle ||
    topic?.description?.slice(0, 48) ||
    topic?.recommendations?.[0]?.text?.slice(0, 48) ||
    '未命名选题',
    240,
  )
  const category = topic?.category === '选题' || input.topicCategory === '选题' ? '选题' : '参考'
  const url = clean(topic?.url || input.topicUrl || '', 1000)
  const platform = clean(input.topicPlatform || (topic ? sourceLabel(topic.url, topic) : ''), 40)
  return { title, category, url, platform }
}

export function focusTopicInMeeting(input = {}, actor) {
  if (!actor?.id) fail('请先登录账号', 401)
  const topicId = clean(input.topicId, 80)
  if (!topicId) fail('缺少选题标识')
  const trigger = ['play', 'detail', 'source', 'manual'].includes(input.trigger) ? input.trigger : 'detail'
  const claimIfNeeded = Boolean(input.claimPresenter)
  const nowMs = resolveNowMs(input._now)
  const nowIso = new Date(nowMs).toISOString()
  const minAutoMs = Number.isFinite(Number(input._minAutoSegmentMs))
    ? Math.max(0, Number(input._minAutoSegmentMs))
    : DEFAULT_MIN_AUTO_SEGMENT_MS
  const targetMeetingId = clean(input.meetingId, 80)

  return runMeetingWrite(async () => {
    const { data, etag } = await readJson(MEETINGS_PATH, emptyMeetings, true)
    const meeting = targetMeetingId
      ? data.items?.find(m => m.id === targetMeetingId)
      : data.items?.find(m => m.status === 'live')
    if (!meeting || meeting.status !== 'live') {
      return {
        ...meetingsView(data),
        ignored: true,
        reason: 'no_live_meeting',
      }
    }

    if (meeting.presenterId !== actor.id) {
      if (trigger === 'manual' && claimIfNeeded) {
        meeting.presenterId = actor.id
        meeting.presenterName = actor.name
        meeting.presenterSwitchedAt = nowIso
        meeting.presenterHistory = Array.isArray(meeting.presenterHistory) ? meeting.presenterHistory : []
        meeting.presenterHistory.push({
          presenterId: actor.id,
          presenterName: actor.name,
          at: nowIso,
          action: 'claim',
        })
      } else {
        return {
          ...meetingsView(data),
          meeting,
          ignored: true,
          reason: 'not_presenter',
        }
      }
    }

    const topic = await findTopicById(topicId)
    const meta = resolveSegmentTopicMeta(topic, input)
    meeting.segments = Array.isArray(meeting.segments) ? meeting.segments : []
    const last = meeting.segments.at(-1)

    if (last && !last.endedAt) {
      if (last.topicId === topicId) {
        last.lastActiveAt = nowIso
        if (meta.title) last.topicTitle = meta.title
        if (trigger === 'manual') last.trigger = 'manual'
        meeting.currentTopicId = topicId
        meeting.updatedAt = nowIso
        data.revision = (Number(data.revision) || 0) + 1
        await writeJson(MEETINGS_PATH, data, etag)
        return {
          ...meetingsView(data),
          meeting,
          continued: true,
        }
      }

      const lastStartMs = Date.parse(last.startedAt)
      const elapsedMs = Number.isFinite(lastStartMs) ? (nowMs - lastStartMs) : minAutoMs
      if (elapsedMs >= 0 && elapsedMs < minAutoMs && last.trigger !== 'manual') {
        // 点开不足 10 秒就切走属于翻找/误点，直接原地替换，不留碎片时间轴
        last.topicId = topicId
        last.topicTitle = meta.title
        last.topicCategory = meta.category
        last.topicPlatform = meta.platform
        last.topicUrl = meta.url
        last.presenterId = actor.id
        last.presenterName = actor.name
        last.trigger = trigger
        last.startedAt = nowIso
        last.lastActiveAt = nowIso
        last.endedAt = null
        meeting.currentTopicId = topicId
        meeting.updatedAt = nowIso
        data.revision = (Number(data.revision) || 0) + 1
        await writeJson(MEETINGS_PATH, data, etag)
        return {
          ...meetingsView(data),
          meeting,
          replacedShortSegment: true,
        }
      }

      last.endedAt = Number.isFinite(lastStartMs) && nowMs < lastStartMs ? last.startedAt : nowIso
    }

    meeting.segments.push({
      id: 'seg_' + randomUUID().replace(/-/g, '').slice(0, 12),
      topicId,
      topicTitle: meta.title,
      topicCategory: meta.category,
      topicPlatform: meta.platform,
      topicUrl: meta.url,
      presenterId: actor.id,
      presenterName: actor.name,
      trigger,
      startedAt: nowIso,
      lastActiveAt: nowIso,
      endedAt: null,
    })
    meeting.currentTopicId = topicId
    meeting.updatedAt = nowIso
    data.revision = (Number(data.revision) || 0) + 1
    await writeJson(MEETINGS_PATH, data, etag)
    return {
      ...meetingsView(data),
      meeting,
    }
  })
}

export function pauseTopicInMeeting(input = {}, actor) {
  if (!actor?.id) fail('请先登录账号', 401)
  const nowMs = resolveNowMs(input._now)
  const nowIso = new Date(nowMs).toISOString()
  const targetMeetingId = clean(input.meetingId, 80)

  return runMeetingWrite(async () => {
    const { data, etag } = await readJson(MEETINGS_PATH, emptyMeetings, true)
    const meeting = targetMeetingId
      ? data.items?.find(m => m.id === targetMeetingId)
      : data.items?.find(m => m.status === 'live')
    if (!meeting || meeting.status !== 'live') fail('当前没有进行中的选题会', 404)
    closeOpenSegment(meeting, nowIso)
    meeting.currentTopicId = ''
    meeting.updatedAt = nowIso
    data.revision = (Number(data.revision) || 0) + 1
    await writeJson(MEETINGS_PATH, data, etag)
    return {
      ...meetingsView(data),
      meeting,
    }
  })
}

export function removeTopicMeetingSegment(input = {}, actor) {
  if (!actor?.id) fail('请先登录账号', 401)
  const meetingId = clean(input.meetingId, 80)
  const segmentId = clean(input.segmentId, 80)
  if (!meetingId || !segmentId) fail('缺少会议或片段标识')

  return runMeetingWrite(async () => {
    const { data, etag } = await readJson(MEETINGS_PATH, emptyMeetings, true)
    const meeting = data.items?.find(m => m.id === meetingId)
    if (!meeting) fail('找不到这场选题会记录', 404)
    const before = Array.isArray(meeting.segments) ? meeting.segments.length : 0
    meeting.segments = (meeting.segments || []).filter(seg => seg.id !== segmentId)
    if (meeting.segments.length === before) fail('找不到这条讲题片段', 404)
    if (meeting.status === 'live') {
      const openSeg = meeting.segments.at(-1)
      meeting.currentTopicId = openSeg && !openSeg.endedAt ? openSeg.topicId : ''
    }
    meeting.updatedAt = new Date().toISOString()
    data.revision = (Number(data.revision) || 0) + 1
    await writeJson(MEETINGS_PATH, data, etag)
    return {
      ...meetingsView(data),
      meeting,
    }
  })
}

export function endTopicMeeting(input = {}, actor) {
  if (!actor?.id) fail('请先登录账号', 401)
  const nowMs = resolveNowMs(input._now)
  const nowIso = new Date(nowMs).toISOString()
  const targetId = clean(input.meetingId, 80)

  return runMeetingWrite(async () => {
    const { data, etag } = await readJson(MEETINGS_PATH, emptyMeetings, true)
    const meeting = targetId
      ? data.items?.find(m => m.id === targetId)
      : data.items?.find(m => m.status === 'live')
    if (!meeting) fail('找不到这场选题会记录', 404)
    if (meeting.status === 'live') {
      closeOpenSegment(meeting, nowIso)
      meeting.status = 'ended'
      meeting.endedAt = nowIso
      meeting.currentTopicId = ''
      meeting.updatedAt = nowIso
      data.revision = (Number(data.revision) || 0) + 1
      await writeJson(MEETINGS_PATH, data, etag)
    }
    return {
      ...meetingsView(data),
      meeting,
    }
  })
}

export function deleteTopicMeeting(input = {}, actor) {
  if (!actor?.id) fail('请先登录账号', 401)
  const meetingId = clean(input.meetingId, 80)
  if (!meetingId) fail('缺少会议记录标识')

  return runMeetingWrite(async () => {
    const { data, etag } = await readJson(MEETINGS_PATH, emptyMeetings, true)
    const idx = (data.items || []).findIndex(m => m.id === meetingId)
    if (idx < 0) fail('找不到这场选题会记录', 404)
    data.items.splice(idx, 1)
    data.revision = (Number(data.revision) || 0) + 1
    await writeJson(MEETINGS_PATH, data, etag)
    return meetingsView(data)
  })
}

export function parseFeishuMinuteInput(rawValue) {
  const raw = clean(rawValue, 2000)
  if (!raw) return null
  if (MINUTE_TOKEN_RE.test(raw) && !raw.includes('/')) {
    return {
      minuteToken: raw,
      minuteUrl: `https://feishu.cn/minutes/${raw}`,
    }
  }
  const urlMatch = raw.match(/https?:\/\/[^\s"'<>]+/i)
  const candidate = urlMatch ? urlMatch[0] : raw
  let parsed
  try {
    parsed = new URL(candidate)
  } catch {
    fail('请粘贴有效的飞书妙记链接（形如 https://xxx.feishu.cn/minutes/...）')
  }
  const configuredHost = process.env.FEISHU_DOC_HOST?.trim().toLowerCase() || ''
  if (parsed.protocol !== 'https:' || !isSupportedFeishuHost(parsed.hostname, configuredHost) || parsed.username || parsed.password || parsed.port) {
    fail('请使用飞书官方域名的妙记链接（https://*.feishu.cn/minutes/...）')
  }
  const segMatch = parsed.pathname.match(/\/minutes\/([A-Za-z0-9]{18,36})(?:\/|$)/)
  if (!segMatch) {
    fail('链接中未识别到飞书妙记标识，请粘贴 /minutes/ 开头的飞书会议妙记链接')
  }
  return {
    minuteToken: segMatch[1],
    minuteUrl: `${parsed.origin}/minutes/${segMatch[1]}`,
  }
}

function parseDurationLabelToSec(label) {
  const text = String(label || '').trim()
  if (!text) return 0
  let total = 0
  let matched = false
  const h = text.match(/(\d+)\s*(?:h|hr|hour|hours|小时)/i)
  const m = text.match(/(\d+)\s*(?:min|mins|minute|minutes|分|分钟)(?!秒)/i)
  const s = text.match(/(\d+)\s*(?:s|sec|secs|second|seconds|秒)/i)
  if (h) { total += Number(h[1]) * 3600; matched = true }
  if (m) { total += Number(m[1]) * 60; matched = true }
  if (s) { total += Number(s[1]); matched = true }
  if (matched) return total
  const clock = text.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/)
  if (clock) {
    return clock[3] !== undefined
      ? Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3])
      : Number(clock[1]) * 60 + Number(clock[2])
  }
  return 0
}

function parseClockOffsetMs(hRaw, mRaw, sRaw, msRaw) {
  const hasHours = hRaw !== undefined && hRaw !== ''
  const h = hasHours ? Number(hRaw) : 0
  const m = Number(mRaw) || 0
  const s = Number(sRaw) || 0
  const ms = msRaw ? Number(String(msRaw).padEnd(3, '0').slice(0, 3)) : 0
  return ((h * 3600 + m * 60 + s) * 1000) + ms
}

export function parseFeishuTranscriptText(rawText) {
  const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n')
  let recordingStartedAt = ''
  let recordingDurationSec = 0
  const keywords = []
  const utterances = []

  let idx = 0
  while (idx < lines.length && !lines[idx].trim()) idx++

  // 首行形如：2026-11-24 14:56:05 CST|46min 21s
  if (idx < lines.length) {
    const headMatch = lines[idx].trim().match(
      /^(\d{4}-\d{2}-\d{2})[T\s](\d{2}:\d{2}:\d{2})\s*(CST|GMT\+8|UTC\+8|\+08:00|Z)?(?:\s*\|\s*(.+))?$/i
    )
    if (headMatch) {
      const tz = headMatch[3]?.toUpperCase() === 'Z' ? 'Z' : '+08:00'
      const ms = Date.parse(`${headMatch[1]}T${headMatch[2]}${tz}`)
      if (Number.isFinite(ms)) recordingStartedAt = new Date(ms).toISOString()
      if (headMatch[4]) recordingDurationSec = parseDurationLabelToSec(headMatch[4])
      idx++
    }
  }

  let inKeywords = false
  let current = null

  const flushCurrent = () => {
    if (current && current.textLines.length) {
      const joined = current.textLines.join(' ').replace(/\s+/g, ' ').trim()
      if (joined) {
        utterances.push({
          speaker: current.speaker || '参会人',
          offsetMs: current.offsetMs,
          offsetSec: Math.floor(current.offsetMs / 1000),
          timeLabel: formatOffsetClock(Math.floor(current.offsetMs / 1000)),
          text: joined,
        })
      }
    }
    current = null
  }

  // 支持飞书标准行：`飞书用户 00:02:14.481` 或 `说话人 02:14` 以及单行 `[00:02:14] 说话人：内容`
  const speakerLineRe = /^(.{1,60}?)\s+(?:(\d{1,2}):)?(\d{2}):(\d{2})(?:\.(\d{1,3}))?\s*$/
  const inlineSpeakerRe = /^\[?(?:(\d{1,2}):)?(\d{2}):(\d{2})(?:\.(\d{1,3}))?\]?\s*([^:：]{1,40})[:：]\s*(.+)$/
  const inlineTimeOnlyRe = /^\[?(?:(\d{1,2}):)?(\d{2}):(\d{2})(?:\.(\d{1,3}))?\]?\s+(.+)$/

  for (; idx < lines.length; idx++) {
    const line = lines[idx].trim()
    if (!line) {
      if (inKeywords) inKeywords = false
      continue
    }
    if (/^(?:Keywords|关键词)\s*[:：]?$/i.test(line)) {
      inKeywords = true
      continue
    }
    const inlineKw = line.match(/^(?:Keywords|关键词)\s*[:：]\s*(.+)$/i)
    if (inlineKw) {
      for (const kw of inlineKw[1].split(/[、,，;；]+/)) {
        const cleaned = clean(kw, 40)
        if (cleaned) keywords.push(cleaned)
      }
      inKeywords = false
      continue
    }

    const spMatch = line.match(speakerLineRe)
    if (spMatch) {
      inKeywords = false
      flushCurrent()
      current = {
        speaker: clean(spMatch[1], 60) || '参会人',
        offsetMs: parseClockOffsetMs(spMatch[2], spMatch[3], spMatch[4], spMatch[5]),
        textLines: [],
      }
      continue
    }

    const inlineSp = line.match(inlineSpeakerRe)
    if (inlineSp) {
      inKeywords = false
      flushCurrent()
      const offsetMs = parseClockOffsetMs(inlineSp[1], inlineSp[2], inlineSp[3], inlineSp[4])
      utterances.push({
        speaker: clean(inlineSp[5], 60) || '参会人',
        offsetMs,
        offsetSec: Math.floor(offsetMs / 1000),
        timeLabel: formatOffsetClock(Math.floor(offsetMs / 1000)),
        text: clean(inlineSp[6], 2000),
      })
      continue
    }

    if (!current) {
      const timeOnly = line.match(inlineTimeOnlyRe)
      if (timeOnly) {
        inKeywords = false
        const offsetMs = parseClockOffsetMs(timeOnly[1], timeOnly[2], timeOnly[3], timeOnly[4])
        utterances.push({
          speaker: '参会人',
          offsetMs,
          offsetSec: Math.floor(offsetMs / 1000),
          timeLabel: formatOffsetClock(Math.floor(offsetMs / 1000)),
          text: clean(timeOnly[5], 2000),
        })
        continue
      }
    }

    if (inKeywords) {
      for (const kw of line.split(/[、,，;；]+/)) {
        const cleaned = clean(kw, 40)
        if (cleaned) keywords.push(cleaned)
      }
      continue
    }

    if (current) {
      current.textLines.push(line)
    } else {
      current = {
        speaker: '会议记录',
        offsetMs: utterances.length ? (utterances.at(-1).offsetMs + 5000) : 0,
        textLines: [line],
      }
    }
  }
  flushCurrent()

  if (!recordingDurationSec && utterances.length) {
    recordingDurationSec = Math.max(10, Math.ceil((utterances.at(-1).offsetMs + 8000) / 1000))
  }

  return {
    recordingStartedAt,
    recordingDurationSec,
    keywords: [...new Set(keywords)].slice(0, 30),
    utterances,
  }
}

async function findFilesNamed(dir, targetName) {
  const results = []
  let entries = []
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return results
  }
  for (const ent of entries) {
    const full = join(dir, ent.name)
    if (ent.isDirectory()) {
      results.push(...(await findFilesNamed(full, targetName)))
    } else if (ent.name === targetName) {
      results.push(full)
    }
  }
  return results
}

function larkCliEnv() {
  return {
    ...process.env,
    PATH: [
      process.env.HOME ? `${process.env.HOME}/.local/bin` : '',
      '/opt/homebrew/bin',
      '/usr/local/bin',
      process.env.PATH || '',
    ].filter(Boolean).join(':'),
  }
}

async function fetchMinuteViaOpenApi({ minuteToken, minuteUrl }) {
  const appId = process.env.FEISHU_APP_ID?.trim()
  const appSecret = process.env.FEISHU_APP_SECRET?.trim()
  if (!appId || !appSecret) return null

  const tokenPayload = await requestFeishu('/auth/v3/tenant_access_token/internal', '', {
    app_id: appId,
    app_secret: appSecret,
  })
  const accessToken = tokenPayload?.tenant_access_token
  if (!accessToken) fail('飞书应用未返回有效访问凭证', 503)

  const metaRes = await requestFeishu(`/minutes/v1/minutes/${encodeURIComponent(minuteToken)}`, accessToken)
  const minute = metaRes?.data?.minute || {}
  let recordingStartedAt = ''
  if (minute.create_time || minute.start_time) {
    const rawNum = Number(minute.start_time || minute.create_time)
    if (Number.isFinite(rawNum) && rawNum > 0) {
      const epochMs = rawNum < 1e11 ? rawNum * 1000 : rawNum
      recordingStartedAt = new Date(epochMs).toISOString()
    }
  }
  let recordingDurationSec = 0
  if (minute.duration) {
    const dNum = Number(minute.duration)
    if (Number.isFinite(dNum) && dNum > 0) {
      recordingDurationSec = dNum > 86400 ? Math.round(dNum / 1000) : Math.round(dNum)
    }
  }

  let mediaUrl = ''
  try {
    const mediaRes = await requestFeishu(`/minutes/v1/minutes/${encodeURIComponent(minuteToken)}/media`, accessToken)
    mediaUrl = clean(mediaRes?.data?.download_url || '', 3000)
  } catch {
    // 媒体尚未转码完或未开媒体导出权限时不阻断文字逐字稿分析
  }

  let transcriptRaw = ''
  const txEndpoint = `https://open.feishu.cn/open-apis/minutes/v1/minutes/${encodeURIComponent(minuteToken)}/transcript?need_speaker=true&need_timestamp=true&file_format=txt`
  const txResp = await fetch(txEndpoint, {
    headers: { Authorization: `Bearer ${accessToken}` },
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  })
  const contentType = txResp.headers.get('content-type') || ''
  if (txResp.ok && !contentType.includes('application/json')) {
    transcriptRaw = await txResp.text()
  } else {
    const errJson = await txResp.json().catch(() => ({}))
    if (txResp.ok && errJson?.code === 0 && typeof errJson?.data?.transcript === 'string') {
      transcriptRaw = errJson.data.transcript
    } else {
      const msg = String(errJson?.msg || '')
      if (txResp.status === 403 || /permission|scope|99991672|2091005/i.test(`${errJson?.code} ${msg}`)) {
        fail('工作台飞书应用暂无该妙记读取权限，请将该妙记共享给应用或在飞书后台开启妙记读取权限', 403)
      }
      fail('飞书妙记转写尚未生成完成或无法读取，请稍后重试', 502)
    }
  }

  const parsed = parseFeishuTranscriptText(transcriptRaw)
  return {
    minuteToken,
    minuteUrl: clean(minute.url || minuteUrl, 1000) || minuteUrl,
    title: clean(minute.title, 200) || '飞书视频会议',
    recordingStartedAt: parsed.recordingStartedAt || recordingStartedAt,
    recordingDurationSec: parsed.recordingDurationSec || recordingDurationSec,
    mediaUrl,
    mediaUrlFetchedAt: mediaUrl ? new Date().toISOString() : '',
    keywords: parsed.keywords,
    chapters: [],
    summary: '',
    utterances: parsed.utterances,
    fetchedVia: 'feishu_openapi',
  }
}

async function fetchMinuteViaLocalCli({ minuteToken, minuteUrl }) {
  if (cloud || process.env.VF_DISABLE_LOCAL_LARK_CLI === '1') return null
  // lark-cli 输出目录安全白名单允许 /tmp，统一写入独立临时子目录并在读取后立即清理
  const tmpDir = `/tmp/vf-feishu-minute-${randomUUID()}`
  await mkdir(tmpDir, { recursive: true, mode: 0o700 })
  try {
    const env = larkCliEnv()
    const [detailOut, mediaOut] = await Promise.all([
      runFile(
        'lark-cli',
        ['minutes', '+detail', '--minute-tokens', minuteToken, '--summary', '--chapter', '--keyword', '--transcript', '--output-dir', tmpDir, '--as', 'user'],
        { encoding: 'utf8', timeout: 25000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, env },
      ),
      runFile(
        'lark-cli',
        ['minutes', '+download', '--minute-tokens', minuteToken, '--url-only', '--as', 'user'],
        { encoding: 'utf8', timeout: 15000, maxBuffer: 2 * 1024 * 1024, windowsHide: true, env },
      ).catch(() => ({ stdout: '{}' })),
    ])

    const extractLastJson = raw => {
      const idx = String(raw || '').indexOf('{')
      if (idx < 0) return null
      try { return JSON.parse(String(raw).slice(idx)) } catch { return null }
    }

    const detailPayload = extractLastJson(detailOut.stdout)
    if (!detailPayload?.ok) {
      const errMsg = JSON.stringify(detailPayload?.error || '')
      if (/2091005|No read permission|permission/i.test(errMsg)) {
        fail('当前飞书账号暂无这条妙记的查看权限，请先在飞书中向会议录制所有者申请查看权限', 403)
      }
      if (/missing_scope|authorization|login/i.test(errMsg)) {
        fail('本机飞书登录已过期或缺少妙记读取权限，请重新授权飞书或粘贴逐字稿分析', 403)
      }
      fail('飞书未返回这条妙记记录，请确认妙记链接有效且已完成转写', 404)
    }

    const item = detailPayload.data?.minutes?.[0] || {}
    const txFiles = await findFilesNamed(tmpDir, 'transcript.txt')
    const txPath = item?.artifacts?.transcript_file || txFiles[0] || ''
    const transcriptRaw = txPath ? await readFile(txPath, 'utf8').catch(() => '') : ''
    const parsed = parseFeishuTranscriptText(transcriptRaw)

    const mediaPayload = extractLastJson(mediaOut.stdout)
    const mediaUrl = clean(
      mediaPayload?.data?.download_url ||
      mediaPayload?.data?.downloads?.[0]?.download_url ||
      '',
      3000,
    )

    const rawChapters = Array.isArray(item?.artifacts?.chapters) ? item.artifacts.chapters : []
    const chapters = rawChapters
      .map(ch => ({
        title: clean(ch?.title || ch?.heading || '', 160),
        summary: clean(ch?.summary || ch?.content || '', 500),
      }))
      .filter(ch => ch.title || ch.summary)
      .slice(0, 25)

    const extraKeywords = Array.isArray(item?.artifacts?.keywords)
      ? item.artifacts.keywords.map(k => clean(typeof k === 'string' ? k : k?.word || '', 40)).filter(Boolean)
      : []

    return {
      minuteToken,
      minuteUrl,
      title: clean(item.title, 200) || '飞书视频会议',
      recordingStartedAt: parsed.recordingStartedAt,
      recordingDurationSec: parsed.recordingDurationSec,
      mediaUrl,
      mediaUrlFetchedAt: mediaUrl ? new Date().toISOString() : '',
      keywords: [...new Set([...parsed.keywords, ...extraKeywords])].slice(0, 30),
      chapters,
      summary: clean(item?.artifacts?.summary || '', 2000),
      utterances: parsed.utterances,
      fetchedVia: 'local_lark_cli',
    }
  } catch (err) {
    if (err?.status) throw err
    if (err?.code === 'ENOENT') return null
    const combined = `${err?.stdout || ''} ${err?.stderr || ''} ${err?.message || ''}`
    if (/2091005|No read permission/i.test(combined)) {
      fail('当前飞书账号没有该妙记的读取权限，请先让录制发起人开放权限', 403)
    }
    if (/2091003/i.test(combined)) {
      fail('飞书妙记还在转写处理中，请等飞书提示「录制已完成」后再试', 409)
    }
    throw err
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

export async function fetchFeishuMinuteArtifacts(minuteRef) {
  if (customFeishuFetcher) {
    return await customFeishuFetcher(minuteRef)
  }
  let openApiError = null
  if (process.env.FEISHU_APP_ID?.trim() && process.env.FEISHU_APP_SECRET?.trim()) {
    try {
      const viaApi = await fetchMinuteViaOpenApi(minuteRef)
      if (viaApi) return viaApi
    } catch (err) {
      openApiError = err
      if (cloud || process.env.VF_DISABLE_LOCAL_LARK_CLI === '1') throw err
    }
  }
  const viaCli = await fetchMinuteViaLocalCli(minuteRef)
  if (viaCli) return viaCli
  if (openApiError) throw openApiError
  fail('当前环境尚未接通飞书妙记读取权限，请配置团队飞书应用或直接展开下方粘贴会议逐字稿分析', 503)
}

export async function discoverFeishuMeetingsForSession(input = {}) {
  const meetingId = clean(input.meetingId, 80)
  const { data } = await readJson(MEETINGS_PATH, emptyMeetings)
  const meeting = meetingId ? data.items?.find(m => m.id === meetingId) : data.items?.[0]
  const refDate = meeting?.startedAt ? meeting.startedAt.slice(0, 10) : todayDate()

  if (customFeishuFetcher?.discover) {
    return await customFeishuFetcher.discover({ meeting, refDate })
  }

  if (!cloud && process.env.VF_DISABLE_LOCAL_LARK_CLI !== '1') {
    try {
      const env = larkCliEnv()
      const { stdout } = await runFile(
        'lark-cli',
        ['minutes', '+search', '--start', refDate, '--end', refDate, '--page-size', '10', '--format', 'json', '--as', 'user'],
        { encoding: 'utf8', timeout: 12000, windowsHide: true, env },
      )
      const parsed = JSON.parse(stdout)
      if (parsed?.ok && Array.isArray(parsed?.data?.minutes)) {
        return {
          ok: true,
          candidates: parsed.data.minutes.map(m => ({
            minuteToken: m.token || m.minute_token || '',
            title: m.title || '飞书会议妙记',
            url: m.url || (m.token ? `https://feishu.cn/minutes/${m.token}` : ''),
            createTime: m.create_time || '',
          })).filter(m => m.minuteToken),
        }
      }
    } catch (err) {
      const msg = `${err?.stdout || ''} ${err?.stderr || ''} ${err?.message || ''}`
      if (/missing_scope|minutes\.search:read/i.test(msg)) {
        return {
          ok: false,
          needsManualLink: true,
          message: '当前飞书尚未勾选「搜索妙记列表」权限，直接把飞书发来的妙记链接粘贴到上方链接框即可读取音视频与逐字稿。',
          candidates: [],
        }
      }
    }
  }

  return {
    ok: false,
    needsManualLink: true,
    message: '请将飞书会议结束后推送的「妙记链接」粘贴到上方链接框，即可自动拉取会议音视频与带时间戳逐字稿。',
    candidates: [],
  }
}

export function alignTranscriptToSegments(meeting, transcriptInfo, topicsById = new Map()) {
  const segments = Array.isArray(meeting?.segments) ? meeting.segments : []
  const utterances = Array.isArray(transcriptInfo?.utterances) ? transcriptInfo.utterances : []
  const mStartMs = Date.parse(meeting?.startedAt) || Date.now()
  const lastSegEndMs = segments.length
    ? Math.max(...segments.map(s => Date.parse(s.endedAt || meeting?.endedAt || s.startedAt) || mStartMs))
    : mStartMs
  const mEndMs = Math.max(Date.parse(meeting?.endedAt) || lastSegEndMs, lastSegEndMs, mStartMs + 1000)
  const meetingDurationMs = Math.max(1000, mEndMs - mStartMs)

  const recStartMs = transcriptInfo?.recordingStartedAt ? Date.parse(transcriptInfo.recordingStartedAt) : NaN
  const maxUttMs = utterances.length ? (utterances.at(-1).offsetMs + 8000) : 0
  const recDurationMs = Math.max(
    (Number(transcriptInfo?.recordingDurationSec) || 0) * 1000,
    maxUttMs,
    1000,
  )
  const totalRecSec = Math.max(1, Math.ceil(recDurationMs / 1000))

  // 判断飞书妙记的真实北京时间是否与本次工作台记题时间属于同一场会（允许前后 20 分钟缓冲）
  const BUFFER_MS = 20 * 60 * 1000
  const hasSameSessionOverlap =
    Number.isFinite(recStartMs) &&
    (recStartMs - BUFFER_MS) <= mEndMs &&
    (recStartMs + recDurationMs + BUFFER_MS) >= mStartMs

  let alignmentMode = 'wall_clock'
  let alignmentNote = '已按真实北京时间精准对齐飞书录制与讲题记录'
  if (!Number.isFinite(recStartMs)) {
    alignmentMode = 'relative_offset'
    alignmentNote = '逐字稿未包含绝对起始钟点，已按开会相对进度对齐'
  } else if (!hasSameSessionOverlap) {
    alignmentMode = 'relative_offset'
    alignmentNote = '妙记录制时段与本次点击时段不同步，已自动按会议相对时间轴对齐'
  }

  // 在相对进度模式下，如果测试会议仅点击了很短几秒而妙记长达数十分钟，按比例映射保证每段都能对齐对应位置
  const ratioInRelativeMode = alignmentMode === 'relative_offset' &&
    (meetingDurationMs < recDurationMs * 0.25 || meetingDurationMs > recDurationMs * 1.25)
    ? (recDurationMs / meetingDurationMs)
    : 1

  const mappedSegments = segments.map((seg, idx) => {
    const segStartMs = Date.parse(seg.startedAt) || mStartMs
    const nextSegStartMs = segments[idx + 1] ? Date.parse(segments[idx + 1].startedAt) : NaN
    const rawSegEndMs = Date.parse(seg.endedAt) || (Number.isFinite(nextSegStartMs) ? nextSegStartMs : mEndMs)
    const segEndMs = Math.max(segStartMs + 1000, rawSegEndMs)

    let offsetStartMs
    let offsetEndMs
    if (alignmentMode === 'wall_clock') {
      offsetStartMs = segStartMs - recStartMs
      offsetEndMs = segEndMs - recStartMs
    } else {
      offsetStartMs = (segStartMs - mStartMs) * ratioInRelativeMode
      offsetEndMs = (segEndMs - mStartMs) * ratioInRelativeMode
    }

    const clampedStartSec = Math.max(0, Math.min(totalRecSec, Math.floor(offsetStartMs / 1000)))
    const clampedEndSec = Math.max(clampedStartSec, Math.min(totalRecSec, Math.ceil(offsetEndMs / 1000)))
    return {
      ...seg,
      segStartMs,
      segEndMs,
      offsetStartMs,
      offsetEndMs,
      offsetStartSec: clampedStartSec,
      offsetEndSec: clampedEndSec,
      matchedUtterances: [],
    }
  })

  const unassignedUtterances = []
  for (const utt of utterances) {
    let target = null
    for (let i = 0; i < mappedSegments.length; i++) {
      const seg = mappedSegments[i]
      // 第一条选题前 25 秒内的热场引入也归入第一条，避免刚开口说完再点视频漏掉第一句话
      const lowerBound = i === 0 ? Math.min(seg.offsetStartMs, seg.offsetStartMs - 25_000) : (seg.offsetStartMs - 2000)
      const upperBound = i === mappedSegments.length - 1 ? (seg.offsetEndMs + 15_000) : seg.offsetEndMs
      if (utt.offsetMs >= lowerBound && utt.offsetMs < upperBound) {
        target = seg
        break
      }
    }
    if (target) {
      target.matchedUtterances.push(utt)
    } else {
      unassignedUtterances.push(utt)
    }
  }

  // 按 topicId 聚合（同一条视频如果在会上前后被翻出来讨论过两次，合并所有时间段和发言）
  const groupedMap = new Map()
  for (const seg of mappedSegments) {
    const liveTopic = topicsById.get(seg.topicId)
    let group = groupedMap.get(seg.topicId)
    if (!group) {
      group = {
        topicId: seg.topicId,
        topicTitle: clean(liveTopic?.title || seg.topicTitle || '未命名选题', 240),
        topicCategory: liveTopic?.category || seg.topicCategory || '参考',
        topicPlatform: seg.topicPlatform || (liveTopic ? sourceLabel(liveTopic.url, liveTopic) : ''),
        topicUrl: liveTopic?.url || seg.topicUrl || '',
        existingDecision: liveTopic?.meetingDecision || '',
        existingNote: liveTopic?.meetingNote || '',
        topicDescription: clean(liveTopic?.description || liveTopic?.longDescription || liveTopic?.whyItsGood || '', 600),
        presenters: [],
        totalDurationSec: 0,
        ranges: [],
        matchedUtterances: [],
      }
      groupedMap.set(seg.topicId, group)
    }
    if (seg.presenterName && !group.presenters.includes(seg.presenterName)) {
      group.presenters.push(seg.presenterName)
    }
    const segDurSec = Math.max(1, Math.round((seg.segEndMs - seg.segStartMs) / 1000))
    group.totalDurationSec += segDurSec
    group.ranges.push({
      segmentId: seg.id,
      presenterName: seg.presenterName || '',
      startedAt: seg.startedAt,
      endedAt: new Date(seg.segEndMs).toISOString(),
      offsetStartSec: seg.offsetStartSec,
      offsetEndSec: seg.offsetEndSec,
      label: `${formatOffsetClock(seg.offsetStartSec)} - ${formatOffsetClock(seg.offsetEndSec)}`,
    })
    for (const u of seg.matchedUtterances) {
      group.matchedUtterances.push(u)
    }
  }

  const aggregated = [...groupedMap.values()].map(g => ({
    ...g,
    offsetStartSec: g.ranges[0]?.offsetStartSec ?? 0,
    offsetEndSec: g.ranges.at(-1)?.offsetEndSec ?? 0,
    matchedUtterances: g.matchedUtterances.slice(0, 60),
  }))

  return {
    alignmentMode,
    alignmentNote,
    aggregated,
    unassignedUtterances: unassignedUtterances.slice(0, 40),
  }
}

function inferDecisionFromText(text, fallback = '') {
  const s = String(text || '')
  if (/(已定题|定题|就做这|拍这个|立项|下周拍|这周拍|确定做|定下来)/.test(s)) return '已定题'
  if (/(放弃|不做了|别做|算了|淘汰|pass|不拍|太老了|没意思)/i.test(s)) return '放弃'
  if (/(暂缓|先放一放|下个月再|晚点再|往后排|先缓一缓|等新版本)/.test(s)) return '暂缓'
  if (/(候选|备选|先留着|可以留|观察一下|待定)/.test(s)) return '候选'
  return topicDecisions.includes(fallback) ? fallback : ''
}

function buildHeuristicReviews(aggregated, unassignedUtterances, feishuSummary = '') {
  const reviews = aggregated.map(item => {
    const combinedTalk = item.matchedUtterances.map(u => `${u.speaker}：${u.text}`).join(' ')
    const suggestedDecision = inferDecisionFromText(combinedTalk, item.existingDecision || (combinedTalk ? '候选' : ''))
    let suggestedNote = ''
    if (item.matchedUtterances.length) {
      const sample = item.matchedUtterances
        .slice(0, 4)
        .map(u => `${u.speaker}提到：${u.text}`)
        .join('；')
      suggestedNote = cleanHuangbaiWording(clean(sample, 360))
    } else {
      suggestedNote = item.existingNote || '会上点开浏览了该条内容，对应时段未检索到集中语音发言，可手动补充结论。'
    }
    return {
      topicId: item.topicId,
      topicTitle: item.topicTitle,
      topicCategory: item.topicCategory,
      topicPlatform: item.topicPlatform,
      topicUrl: item.topicUrl,
      presenters: item.presenters,
      totalDurationSec: item.totalDurationSec,
      offsetStartSec: item.offsetStartSec,
      offsetEndSec: item.offsetEndSec,
      ranges: item.ranges,
      matchedUtterances: item.matchedUtterances.slice(0, 24),
      suggestedDecision,
      suggestedNote,
      appliedDecision: '',
      appliedAt: null,
    }
  })

  const overviewSummary = cleanHuangbaiWording(
    clean(
      feishuSummary ||
      (reviews.length
        ? `共对齐 ${reviews.length} 条会上浏览的选题，已按时间戳提取各时段发言原话，请核对结论后一键写回卡片。`
        : (unassignedUtterances.length
          ? `已读取 ${unassignedUtterances.length} 段飞书会议发言（本次会议期间未记录具体点开的视频卡片）。`
          : '已完成会议记录归档。')),
      600,
    ),
  )
  return { reviews, overviewSummary, provider: '时间轴规则归档' }
}

async function summarizeAlignedReviews(meeting, aligned, feishuData, actorId = '', { skipAi = false } = {}) {
  if (customMeetingAnalyzer) {
    return await customMeetingAnalyzer({ meeting, aligned, feishuData, actorId })
  }

  const heuristic = buildHeuristicReviews(aligned.aggregated, aligned.unassignedUtterances, feishuData.summary)
  if (!aligned.aggregated.length && !aligned.unassignedUtterances.length) {
    return heuristic
  }
  if (skipAi || process.env.VF_DISABLE_MEETING_AI === '1') {
    return heuristic
  }

  const system = [
    '你是黄白团队的选题会纪要整理助手。',
    '请根据每条选题在会议期间对应的真实讨论逐字稿，客观提炼团队对该条视频的讨论重点与会议结论。',
    '可用结论仅限四个词之一："已定题"、"候选"、"暂缓"、"放弃"；如果某条视频只是点开看了一眼、没有任何明确态度，结论填 ""。',
    '会议备注用顺口自然的大白话写清：大家觉得哪里好/不好、准备怎么改编切入、拍法建议或放弃原因（60~180字），严禁使用“接得住”“不会串”等生硬词，改用“完全搞得定”“一直保持一致”等自然表达。',
    '严格只输出 JSON 对象，格式为：{"overviewSummary":"整场选题会1-2句总结","items":[{"topicId":"原样ID","suggestedDecision":"已定题|候选|暂缓|放弃|","suggestedNote":"提炼的会议备注"}]}',
  ].join('\n')

  const topicBlocks = aligned.aggregated.map((item, idx) => {
    const talkLines = item.matchedUtterances.length
      ? item.matchedUtterances.slice(0, 25).map(u => `[${u.timeLabel}] ${u.speaker}: ${u.text}`).join('\n')
      : '（该时间段内无语音转写或仅静音看片）'
    return [
      `### 第 ${idx + 1} 条 | topicId: ${item.topicId}`,
      `标题：${item.topicTitle}（${item.topicCategory} · ${item.topicPlatform || '站内'}）`,
      item.topicDescription ? `原选题描述：${item.topicDescription.slice(0, 220)}` : '',
      `投屏主讲：${item.presenters.join('、') || '主讲人'} | 对应录像时段：${item.ranges.map(r => r.label).join('，')}`,
      `该时段飞书逐字稿：\n${talkLines}`,
    ].filter(Boolean).join('\n')
  }).join('\n\n')

  const extraTalk = aligned.unassignedUtterances.length
    ? `\n\n### 未点开具体卡片时的自由讨论摘录\n${aligned.unassignedUtterances.slice(0, 15).map(u => `[${u.timeLabel}] ${u.speaker}: ${u.text}`).join('\n')}`
    : ''

  const prompt = `会议名称：${meeting.title}\n${feishuData.summary ? `飞书原始摘要参考：${feishuData.summary}\n` : ''}\n${topicBlocks}${extraTalk}`

  try {
    let timer = null
    const aiTimeoutMs = Math.max(5000, Number(process.env.VF_MEETING_AI_TIMEOUT_MS) || 35000)
    const { text, provider } = await Promise.race([
      completeWorkbenchTextWithMeta({
        system,
        prompt,
        maxOutputTokens: 2600,
        actorId,
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('会议模型分析超时')), aiTimeoutMs)
      }),
    ]).finally(() => { if (timer) clearTimeout(timer) })
    const parsed = extractJsonObject(text)
    if (!parsed || typeof parsed !== 'object') return heuristic
    const aiById = new Map(
      (Array.isArray(parsed.items) ? parsed.items : [])
        .filter(it => it && typeof it.topicId === 'string')
        .map(it => [it.topicId.trim(), it]),
    )

    const mergedReviews = heuristic.reviews.map(base => {
      const hit = aiById.get(base.topicId)
      if (!hit) return base
      const rawDec = typeof hit.suggestedDecision === 'string' ? hit.suggestedDecision.trim() : ''
      const dec = topicDecisions.includes(rawDec) ? rawDec : (rawDec === '' ? '' : base.suggestedDecision)
      const note = cleanHuangbaiWording(clean(hit.suggestedNote, 800)) || base.suggestedNote
      return {
        ...base,
        suggestedDecision: dec,
        suggestedNote: note,
      }
    })

    const overviewSummary = cleanHuangbaiWording(clean(parsed.overviewSummary, 600)) || heuristic.overviewSummary
    return {
      reviews: mergedReviews,
      overviewSummary,
      provider: provider || '工作台智能分析',
    }
  } catch {
    // 无云端模型密钥或离线测试环境自动降级为时间轴发言原文归档，绝不阻塞回填主链路
    return heuristic
  }
}

async function runBackgroundMeetingAnalysis({ meetingId, runToken, minuteRef, manualTranscript, skipAi = false, actor }) {
  try {
    let feishuData
    if (minuteRef) {
      feishuData = await fetchFeishuMinuteArtifacts(minuteRef)
      if (manualTranscript) {
        const extra = parseFeishuTranscriptText(manualTranscript)
        if (!feishuData.utterances?.length && extra.utterances.length) {
          feishuData.utterances = extra.utterances
        }
      }
    } else {
      const parsed = parseFeishuTranscriptText(manualTranscript)
      feishuData = {
        minuteToken: '',
        minuteUrl: '',
        title: '手动导入会议逐字稿',
        recordingStartedAt: parsed.recordingStartedAt,
        recordingDurationSec: parsed.recordingDurationSec,
        mediaUrl: '',
        mediaUrlFetchedAt: '',
        keywords: parsed.keywords,
        chapters: [],
        summary: '',
        utterances: parsed.utterances,
        fetchedVia: 'manual_transcript',
      }
    }

    const [topicsSnapshot, latestMeetings] = await Promise.all([
      readTopics(),
      readJson(MEETINGS_PATH, emptyMeetings),
    ])
    const currentMeeting = latestMeetings.data?.items?.find(m => m.id === meetingId)
    if (!currentMeeting || (runToken && currentMeeting.analysisRunToken !== runToken)) return

    const topicsById = new Map((topicsSnapshot?.items || []).map(t => [t.id, t]))
    const aligned = alignTranscriptToSegments(currentMeeting, feishuData, topicsById)
    const summarized = await summarizeAlignedReviews(currentMeeting, aligned, feishuData, actor?.id || '', { skipAi })

    await runMeetingWrite(async () => {
      const { data, etag } = await readJson(MEETINGS_PATH, emptyMeetings, true)
      const target = data.items?.find(m => m.id === meetingId)
      if (!target || (runToken && target.analysisRunToken !== runToken)) return
      const nowIso = new Date().toISOString()
      target.status = 'analyzed'
      target.analysisError = ''
      target.analyzedAt = nowIso
      target.analyzedProvider = summarized.provider
      target.overviewSummary = summarized.overviewSummary
      target.feishu = {
        minuteToken: feishuData.minuteToken || '',
        minuteUrl: feishuData.minuteUrl || '',
        title: feishuData.title || target.title,
        recordingStartedAt: feishuData.recordingStartedAt || '',
        recordingDurationSec: Number(feishuData.recordingDurationSec) || 0,
        hasMedia: Boolean(feishuData.mediaUrl),
        mediaUrl: feishuData.mediaUrl || '',
        mediaUrlFetchedAt: feishuData.mediaUrlFetchedAt || '',
        keywords: feishuData.keywords || [],
        chapters: feishuData.chapters || [],
        utteranceCount: Array.isArray(feishuData.utterances) ? feishuData.utterances.length : 0,
        alignmentMode: aligned.alignmentMode,
        alignmentNote: aligned.alignmentNote,
        fetchedVia: feishuData.fetchedVia,
      }
      target.topicReviews = summarized.reviews
      target.updatedAt = nowIso
      data.revision = (Number(data.revision) || 0) + 1
      await writeJson(MEETINGS_PATH, data, etag)
    })
  } catch (err) {
    const errMessage = clean(err?.message || '读取飞书会议记录失败，请检查链接权限后重试', 300)
    await runMeetingWrite(async () => {
      const { data, etag } = await readJson(MEETINGS_PATH, emptyMeetings, true)
      const target = data.items?.find(m => m.id === meetingId)
      if (!target || (runToken && target.analysisRunToken !== runToken)) return
      target.status = 'analysis_failed'
      target.analysisError = errMessage
      target.updatedAt = new Date().toISOString()
      data.revision = (Number(data.revision) || 0) + 1
      await writeJson(MEETINGS_PATH, data, etag)
    }).catch(() => {})
  }
}

export async function analyzeTopicMeeting(input = {}, actor) {
  if (!actor?.id) fail('请先登录账号', 401)
  const meetingId = clean(input.meetingId, 80)
  if (!meetingId) fail('缺少选题会记录标识')
  const rawMinuteInput = clean(input.minuteUrl || input.minuteToken || '', 2000)
  const manualTranscript = typeof input.manualTranscript === 'string'
    ? input.manualTranscript.replace(/\u0000/g, '').trim().slice(0, 240000)
    : ''
  if (!rawMinuteInput && !manualTranscript) {
    fail('请粘贴飞书会议妙记链接，或展开下方粘贴会议逐字稿后再开始分析')
  }
  const minuteRef = rawMinuteInput ? parseFeishuMinuteInput(rawMinuteInput) : null
  const waitSync = Boolean(input.sync)
  const skipAi = Boolean(input.skipAi)
  const runToken = randomUUID()

  const queued = await runMeetingWrite(async () => {
    const { data, etag } = await readJson(MEETINGS_PATH, emptyMeetings, true)
    const meeting = data.items?.find(m => m.id === meetingId)
    if (!meeting) fail('找不到这场选题会记录', 404)
    const nowIso = new Date(resolveNowMs(input._now)).toISOString()
    if (meeting.status === 'live') {
      closeOpenSegment(meeting, nowIso)
      meeting.endedAt = nowIso
      meeting.currentTopicId = ''
    }
    meeting.status = 'analyzing'
    meeting.analysisRunToken = runToken
    meeting.analysisSourceKind = minuteRef ? 'feishu' : 'manual_transcript'
    meeting.analysisStartedAt = nowIso
    meeting.analysisError = ''
    if (minuteRef) {
      meeting.feishu = {
        ...(meeting.feishu || {}),
        minuteToken: minuteRef.minuteToken,
        minuteUrl: minuteRef.minuteUrl,
      }
    }
    meeting.updatedAt = nowIso
    data.revision = (Number(data.revision) || 0) + 1
    await writeJson(MEETINGS_PATH, data, etag)
    return {
      ...meetingsView(data),
      meeting,
    }
  })

  const job = runBackgroundMeetingAnalysis({
    meetingId,
    runToken,
    minuteRef,
    manualTranscript,
    skipAi,
    actor,
  }).finally(() => {
    if (activeAnalysisJobs.get(meetingId) === job) activeAnalysisJobs.delete(meetingId)
  })
  activeAnalysisJobs.set(meetingId, job)

  if (waitSync) {
    await job
    const fresh = await readTopicMeetings()
    const updatedMeeting = fresh.items.find(m => m.id === meetingId) || queued.meeting
    return {
      ...fresh,
      meeting: updatedMeeting,
    }
  }

  return queued
}

export function cancelTopicMeetingAnalysis(input = {}, actor) {
  if (!actor?.id) fail('请先登录账号', 401)
  const meetingId = clean(input.meetingId, 80)
  if (!meetingId) fail('缺少选题会记录标识')

  return runMeetingWrite(async () => {
    const { data, etag } = await readJson(MEETINGS_PATH, emptyMeetings, true)
    const meeting = data.items?.find(m => m.id === meetingId)
    if (!meeting) fail('找不到这场选题会记录', 404)
    if (meeting.status === 'analyzing') {
      meeting.analysisRunToken = ''
      meeting.status = Array.isArray(meeting.topicReviews) && meeting.topicReviews.length ? 'analyzed' : 'ended'
      meeting.updatedAt = new Date().toISOString()
      data.revision = (Number(data.revision) || 0) + 1
      await writeJson(MEETINGS_PATH, data, etag)
    }
    return {
      ...meetingsView(data),
      meeting,
    }
  })
}

export async function refreshTopicMeetingMediaUrl(input = {}, actor) {
  if (!actor?.id) fail('请先登录账号', 401)
  const meetingId = clean(input.meetingId, 80)
  if (!meetingId) fail('缺少选题会记录标识')
  const { data } = await readJson(MEETINGS_PATH, emptyMeetings)
  const meeting = data.items?.find(m => m.id === meetingId)
  if (!meeting) fail('找不到这场选题会记录', 404)
  const token = meeting.feishu?.minuteToken
  if (!token) fail('该会议未关联飞书妙记音视频', 422)

  const artifacts = await fetchFeishuMinuteArtifacts({
    minuteToken: token,
    minuteUrl: meeting.feishu?.minuteUrl || `https://feishu.cn/minutes/${token}`,
  })
  if (!artifacts?.mediaUrl) fail('飞书暂未返回可用的音视频直链，可直接打开飞书妙记原页观看', 404)

  return runMeetingWrite(async () => {
    const latest = await readJson(MEETINGS_PATH, emptyMeetings, true)
    const target = latest.data.items?.find(m => m.id === meetingId)
    if (!target) fail('找不到这场选题会记录', 404)
    target.feishu = {
      ...(target.feishu || {}),
      hasMedia: true,
      mediaUrl: artifacts.mediaUrl,
      mediaUrlFetchedAt: new Date().toISOString(),
    }
    target.updatedAt = new Date().toISOString()
    latest.data.revision = (Number(latest.data.revision) || 0) + 1
    await writeJson(MEETINGS_PATH, latest.data, latest.etag)
    return {
      ...meetingsView(latest.data),
      meeting: target,
    }
  })
}

export function updateTopicMeetingReviewDraft(input = {}, actor) {
  if (!actor?.id) fail('请先登录账号', 401)
  const meetingId = clean(input.meetingId, 80)
  const drafts = Array.isArray(input.items) ? input.items : []
  if (!meetingId) fail('缺少选题会记录标识')

  return runMeetingWrite(async () => {
    const { data, etag } = await readJson(MEETINGS_PATH, emptyMeetings, true)
    const meeting = data.items?.find(m => m.id === meetingId)
    if (!meeting) fail('找不到这场选题会记录', 404)
    if (typeof input.title === 'string' && input.title.trim()) {
      meeting.title = clean(input.title, 120)
    }
    const map = new Map(drafts.filter(d => d?.topicId).map(d => [String(d.topicId), d]))
    for (const rev of meeting.topicReviews || []) {
      const patch = map.get(rev.topicId)
      if (!patch) continue
      if (typeof patch.suggestedDecision === 'string') {
        const dec = patch.suggestedDecision.trim()
        if (dec && !topicDecisions.includes(dec)) fail('请选择有效的选题会结论')
        rev.suggestedDecision = dec
      }
      if (typeof patch.suggestedNote === 'string') {
        rev.suggestedNote = clean(patch.suggestedNote, 2000)
      }
    }
    meeting.updatedAt = new Date().toISOString()
    data.revision = (Number(data.revision) || 0) + 1
    await writeJson(MEETINGS_PATH, data, etag)
    return {
      ...meetingsView(data),
      meeting,
    }
  })
}

export async function applyTopicMeetingDecisions(input = {}, actor) {
  if (!actor?.id) fail('请先登录账号', 401)
  const meetingId = clean(input.meetingId, 80)
  const entries = Array.isArray(input.items) ? input.items : []
  if (!meetingId) fail('缺少选题会记录标识')

  const writeResult = await applyMeetingDecisionsToTopics(entries, actor)
  const appliedMap = new Map(
    entries
      .filter(e => e?.topicId)
      .map(e => [String(e.topicId), {
        decision: typeof e.meetingDecision === 'string' ? e.meetingDecision.trim() : '',
        note: typeof e.meetingNote === 'string' ? clean(e.meetingNote, 2000) : undefined,
      }]),
  )

  const meetingsState = await runMeetingWrite(async () => {
    const { data, etag } = await readJson(MEETINGS_PATH, emptyMeetings, true)
    const meeting = data.items?.find(m => m.id === meetingId)
    if (meeting) {
      const nowIso = new Date().toISOString()
      for (const rev of meeting.topicReviews || []) {
        const applied = appliedMap.get(rev.topicId)
        if (!applied || !writeResult.updatedIds.includes(rev.topicId)) continue
        if (applied.decision) rev.suggestedDecision = applied.decision
        if (applied.note !== undefined) rev.suggestedNote = applied.note
        rev.appliedDecision = applied.decision || rev.suggestedDecision || '已回填备注'
        rev.appliedAt = nowIso
      }
      meeting.lastAppliedAt = nowIso
      meeting.lastAppliedBy = { id: actor.id, name: actor.name }
      meeting.updatedAt = nowIso
      data.revision = (Number(data.revision) || 0) + 1
      await writeJson(MEETINGS_PATH, data, etag)
    }
    return {
      ...meetingsView(data),
      meeting: meeting || null,
    }
  })

  return {
    ...meetingsState,
    updatedCount: writeResult.updatedCount,
    updatedIds: writeResult.updatedIds,
    topics: writeResult.library,
  }
}
