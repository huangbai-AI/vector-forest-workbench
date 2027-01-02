import { useConfirm } from './components/ui/confirm.jsx'
import { Picker } from './components/ui/Picker.jsx'
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import {
  ArrowRight, ArrowUpRight, Bookmark, CalendarDays, Check, ChevronDown, Copy, Eye, Film, Flame,
  FolderPlus, Heart, Image as ImageIcon, Layers, Lightbulb, Link2, MessageCircle, MessageSquare, Mic,
  Pencil, Play, Plus, RefreshCw, RotateCcw, Search, Send, SlidersHorizontal, Smartphone, Sparkles, Star, Trash2, Upload, Users, Wrench, X,
} from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { Card } from './components/ui/card.jsx'
import { Checkbox, Input, Modal, Select, Switch, Textarea, Tooltip } from './components/ui/controls.jsx'
import { MemberAvatar, MemberAvatarGroup } from './components/MemberAvatar.jsx'
import {
  COVER_RETRY_DELAYS_MS,
  DEFAULT_COVER_PRELOAD_COUNT,
  preloadTopicCovers,
  resolveCoverAttemptUrl,
  resolveTopicCoverSources,
} from './topic-cover-preloader.js'
import './topics.css'
import TopicPlayer, { OriginalTopicLink, uploadTopicSupplementVideo } from './TopicPlayer.jsx'
import { TopicMeetingMobileBanner } from './TopicMeetingDialog.jsx'
import FavoriteSync from './FavoriteSync.jsx'
import { formatWeeklyHotSchedule } from './WeeklyHotConfigPanel.jsx'
import { instagramCode } from './favorite-rules.js'
import { useAccount, usePageState } from './Account.jsx'
import { canUserViewModule } from './modules.js'
import { mergeTopicsLibrarySnapshot } from './page-data.js'
import { watchRefresh } from './background-refresh.js'
import { topicReferenced, topicReferences } from './studio-links.js'
import { TopicPlan } from './ProjectPlans.jsx'
import { categories, platforms as allPlatforms, todayDate, topicDecisions } from './model.js'
import { CategoryChecks, OwnerChecks, OwnerOptions, options } from './editors.jsx'
import {
  TOPIC_SOURCE_FILTER_OPTIONS, TOPIC_TYPE_TAGS, classifyTopicSourceMethod, cleanScrapedTitleNoise,
  computeToggledTopicFavorites, displayCardTypeTags, extractVideoShare, formatLikes,
  isAiProposedTopic, isAutoSyncedTopic, isFavoriteSyncTopic, isGenericSystemRecommendationText, isOldAutoSyncedTopic, isOpenSourceTopic,
  isOverseasFeedTopic, isOverseasTopic, isPlayableTopicMedia, isSystemTopicSourceType, isTopicFavorited,
  isWeeklyHotTopic, isYoutubeFavoritesTopic, isYoutubeFeedTopic, isYoutubeSearchOrTargetTopic,
  itemActiveMonths, itemActiveWeeks, itemCollectedDate, itemMonth, itemWeekStart,
  matchesAccount, matchesTopicMember, matchesTopicScope, matchesTopicSourceChannel,
  meaningfulWeeklyKeywords, normalizePlatformFilterValue, normalizeTopicMemberName,
  normalizeTopicSourceFilterValue, normalizeTopicTags, normalizeTopicTypeTag,
  normalizeTopicTypeTags, orderedMemberNames, ownManualRecommendation, resolveDisplayTopicTitle,
  resolveTopicAiSummary, sanitizeTopicWording, sortPlatformFilterOptions, sourceLabel, topicCategoryLabel,
  topicDescriptionIssue, topicEditChanges, topicEditDraft, topicMemberNames, topicPlatformFilterLabel,
  topicPrimaryMember, topicReasonIssue, topicSourceOriginLabel, topicWeekLabel, topicWeekStart, topicWeeklyKeywords,
} from './topic-week.js'

const endpoint = '/api/workbench?topics=1'
const externalLibrary = import.meta.env.VITE_WORKBENCH_TOPICS_URL?.trim()
const PAGE_BATCH_SIZE = 40
const isPlainEnter = event =>
  event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229

export { mergeTopicsLibrarySnapshot }

const primaryOwner = topicPrimaryMember

function hasValidXsecInUrl(rawUrl) {
  return typeof rawUrl === 'string' && rawUrl.includes('xsec_token=')
}

function TopicPermanentLinks({ item, compact = false }) {
  const [copied, setCopied] = useState(false)
  if (!item) return null
  const isXhs = (item.sourcePostId || '').startsWith('xiaohongshu:') || /xiaohongshu\.com|xhslink\.com/i.test(item.url || '')
  const isRepo = isOpenSourceTopic(item)
  const isHelloGithubWithRepoLink = Boolean(
    isRepo &&
    item.permanentSearchUrl &&
    /github\.com\//i.test(item.permanentSearchUrl) &&
    !/^https?:\/\/(?:www\.)?github\.com\//i.test(item.url || '')
  )
  const pid = item.postId || ((item.sourcePostId || '').includes(':') ? item.sourcePostId.split(':').slice(1).join(':') : '')
  const showSearch = Boolean(
    item.permanentSearchUrl &&
    (isHelloGithubWithRepoLink || (!isRepo && (isXhs || !hasValidXsecInUrl(item.resolvedUrl || item.url))))
  )
  const showDeeplink = Boolean(item.appDeeplink)
  if (!pid && !showSearch && !showDeeplink) return null

  function copyPostId(e) {
    e.stopPropagation()
    if (!pid) return
    navigator.clipboard?.writeText(pid)
    setCopied(true)
    setTimeout(() => setCopied(false), 1400)
  }

  return <span className={'topic-perm-links' + (compact ? ' is-compact' : '')} onClick={e => e.stopPropagation()}>
    {showSearch && (
      <a href={item.permanentSearchUrl} target="_blank" rel="noopener noreferrer" className="topic-perm-btn"
        title={isHelloGithubWithRepoLink ? '直达该项目在 GitHub 的源码仓库主页' : '旧临时链接失效时，按标题与作者一键搜索定位原帖'}>
        {isHelloGithubWithRepoLink ? <><ArrowUpRight size={11}/>GitHub仓库</> : <><Search size={11}/>搜原帖</>}
      </a>
    )}
    {showDeeplink && (
      <a href={item.appDeeplink} className="topic-perm-btn"
        title="通过客户端永久直开协议打开原帖（免临时访问令牌）">
        <Smartphone size={11}/>App直开
      </a>
    )}
    {pid && !compact && (
      <button type="button" className="topic-perm-btn" onClick={copyPostId} title={`复制平台永久帖子 ID：${pid}`}>
        {copied ? <Check size={11}/> : <Copy size={11}/>}
        {copied ? '已复制ID' : `ID: ${pid.slice(0, 12)}${pid.length > 12 ? '…' : ''}`}
      </button>
    )}
  </span>
}

function TopicBreakdownBlock({ item, dark = false, onSelectTag }) {
  if (!item) return null
  const normalizedBreakdownTypeTags = normalizeTopicTypeTags(item.typeTags)
  const breakdownRecommenders = topicMemberNames(item)
  const hasBreakdown = Boolean(
    item.longDescription || item.whatItDoes || item.whatItTeaches || item.whyItsGood ||
    item.spokenAndVisualNotes || item.toolsMentioned?.length || normalizedBreakdownTypeTags.length ||
    item.sourceDescription || item.teamTopicSuggestion
  )
  if (!hasBreakdown) return null

  const isRepo = isOpenSourceTopic(item)
  const likesText = item.likesLabel || formatLikes(item.likes)
  const commentsText = formatLikes(item.sourceComments)
  const viewsText = formatLikes(item.sourceViews)
  const formattedLikesBadge = likesText
    ? (isRepo ? (/star|星/i.test(likesText) ? likesText : `${likesText} Star`) : `${likesText} 赞`)
    : ''

  return <div className={'topic-breakdown-panel' + (dark ? ' is-dark' : '')}>
    <div className="topic-breakdown-head">
      <strong><Sparkles size={13}/>{isRepo ? '开源项目拆解与原帖档案' : '深度看片拆解与原帖档案'}</strong>
      <TopicPermanentLinks item={item}/>
    </div>

    {(normalizedBreakdownTypeTags.length > 0 || item.toolsMentioned?.length > 0 || formattedLikesBadge || commentsText || viewsText || breakdownRecommenders.length > 0) && (
      <div className="topic-breakdown-badges">
        {normalizedBreakdownTypeTags.map(t => (
          <button key={t} type="button" className="topic-type-chip is-clickable"
            onClick={() => onSelectTag?.(t, 'typeTag')}>{t}</button>
        ))}
        {(item.toolsMentioned || []).map(tool => (
          <button key={tool} type="button" className="topic-tool-chip"
            onClick={() => onSelectTag?.(tool, 'query')}><Wrench size={10}/>{tool}</button>
        ))}
        {formattedLikesBadge && <span className="topic-stat-chip">{isRepo ? <Star size={11}/> : <Heart size={11}/>}{formattedLikesBadge}</span>}
        {commentsText && <span className="topic-stat-chip"><MessageCircle size={11}/>{commentsText} 评</span>}
        {viewsText && <span className="topic-stat-chip"><Eye size={11}/>{viewsText} {isRepo ? '总星/热度' : '播'}</span>}
        {breakdownRecommenders.length > 0 && <span className="topic-stat-chip">推荐人：{breakdownRecommenders.join('、')}</span>}
      </div>
    )}

    {item.longDescription && (
      <p className="topic-breakdown-long">{sanitizeTopicWording(item.longDescription)}</p>
    )}

    {(item.whatItDoes || item.whatItTeaches || item.whyItsGood) && (
      <div className="topic-breakdown-triad">
        {item.whatItDoes && (
          <div className="topic-triad-item">
            <span>画面与开头钩子</span>
            <p>{sanitizeTopicWording(item.whatItDoes)}</p>
          </div>
        )}
        {item.whatItTeaches && (
          <div className="topic-triad-item">
            <span>核心方法与信息</span>
            <p>{sanitizeTopicWording(item.whatItTeaches)}</p>
          </div>
        )}
        {item.whyItsGood && (
          <div className="topic-triad-item is-highlight">
            <span>为什么好 · 可借鉴点</span>
            <p>{sanitizeTopicWording(item.whyItsGood)}</p>
          </div>
        )}
      </div>
    )}

    {item.teamTopicSuggestion && item.teamTopicSuggestion !== item.description && (
      <div className="topic-triad-item">
        <span>团队历史选题建议</span>
        <p>{sanitizeTopicWording(item.teamTopicSuggestion)}</p>
      </div>
    )}

    {item.spokenAndVisualNotes && (
      <details className="topic-breakdown-details">
        <summary>查看口播与画面时间轴笔记</summary>
        <p>{sanitizeTopicWording(item.spokenAndVisualNotes)}</p>
      </details>
    )}

    {(() => {
      const rawTitleClean = cleanScrapedTitleNoise(item.title || '')
      const displayTitle = resolveDisplayTopicTitle(item)
      const hasDistinctRawTitle = Boolean(rawTitleClean && rawTitleClean !== displayTitle && rawTitleClean !== (item.sourceDescription || '').trim())
      if (!hasDistinctRawTitle && !item.sourceDescription && !item.hashtags?.length) return null
      return (
        <details className="topic-breakdown-details">
          <summary>查看原帖完整文案{item.hashtags?.length ? `（${item.hashtags.length} 个话题标签）` : ''}</summary>
          {hasDistinctRawTitle && <p><strong>原帖标题：</strong>{rawTitleClean}</p>}
          {item.sourceDescription && <p>{sanitizeTopicWording(item.sourceDescription)}</p>}
          {item.hashtags?.length > 0 && (
            <div className="topic-tags-row" style={{ marginTop: '6px' }}>
              {item.hashtags.map(ht => (
                <span key={ht} className="topic-tag-btn">{ht.startsWith('#') ? ht : `#${ht}`}</span>
              ))}
            </div>
          )}
        </details>
      )
    })()}
  </div>
}

function hasActiveTextSelection() {
  const sel = typeof window !== 'undefined' ? window.getSelection?.() : null
  return Boolean(sel && !sel.isCollapsed && sel.toString().trim().length > 0)
}

function linkedPromotedProjects(item, projects = []) {
  if (!item || !projects.length) return []
  const ids = new Set([
    ...(Array.isArray(item.promotedProjectIds) ? item.promotedProjectIds : []),
    ...(item.promotedProjectId ? [item.promotedProjectId] : []),
  ].filter(Boolean))
  return projects.filter(p =>
    ids.has(p.id) ||
    p.sourceTopicId === item.id ||
    (Array.isArray(p.sourceTopicIds) && p.sourceTopicIds.includes(item.id))
  )
}

const thumbAspectCache = new Map()
const topicSearchHayCache = new WeakMap()

function getTopicSearchHaystack(item) {
  let hay = topicSearchHayCache.get(item)
  if (hay !== undefined) return hay
  hay = [
    resolveDisplayTopicTitle(item),
    item.title || '',
    item.aiTitle || '',
    item.description || '',
    item.longDescription || '',
    item.whatItDoes || '',
    item.whatItTeaches || '',
    item.whyItsGood || '',
    item.spokenAndVisualNotes || '',
    item.teamTopicSuggestion || '',
    item.sourceAuthor || '',
    item.sourceDescription || '',
    item.url || '',
    item.postId || '',
    item.angle || '',
    item.meetingDecision || '',
    item.meetingNote || '',
    item.publishedLabel || '',
    isWeeklyHotTopic(item) ? '每周高赞' : '',
    ...topicWeeklyKeywords(item),
    ...normalizeTopicTypeTags(item.typeTags),
    ...(item.toolsMentioned || []),
    ...(item.tags || []),
    ...(item.hashtags || []),
    ...topicMemberNames(item),
    sourceLabel(item.url, item),
    primaryOwner(item),
    ...(item.recommendations || []).flatMap(entry => [entry.text, entry.author]),
    ...(item.comments || []).map(c => c.text),
  ].join(' ').toLowerCase()
  topicSearchHayCache.set(item, hay)
  return hay
}

function inferDefaultCoverAspect(item) {
  if (!item) return 'portrait'
  if (item.thumbAspect === 'portrait' || item.thumbAspect === 'landscape' || item.thumbAspect === 'square') {
    return item.thumbAspect
  }
  const cached = item.id ? thumbAspectCache.get(item.id) : ''
  if (cached) return cached
  const sp = String(item.sourcePlatform || item.sourcePostId || '').toLowerCase()
  const u = String(item.url || '').toLowerCase()
  if (
    sp.startsWith('bilibili') || sp.startsWith('youtube') || sp.startsWith('github') || sp.startsWith('hellogithub') ||
    u.includes('bilibili.com') || u.includes('b23.tv') || u.includes('youtube.com') || u.includes('youtu.be') ||
    u.includes('github.com') || u.includes('hellogithub.com')
  ) {
    return 'landscape'
  }
  return 'portrait'
}

function classifyNaturalAspect(width, height) {
  if (!width || !height) return 'portrait'
  const ratio = width / height
  if (ratio >= 1.14) return 'landscape' // 4:3、16:9 等横屏封面
  if (ratio >= 0.88) return 'square'    // 1:1 方形封面
  return 'portrait'                     // 3:4、9:16 等竖屏封面
}

function TopicThumbBox({ item, index = 999, isTopic, isImageNote, isRepoNote = false, hasPreview, previewOwner = null }) {
  const effectiveOwner = (!hasPreview && previewOwner) ? previewOwner : item
  const sources = useMemo(
    () => resolveTopicCoverSources(effectiveOwner),
    [effectiveOwner?.id, effectiveOwner?.hasThumb, effectiveOwner?.thumbKey, effectiveOwner?.thumbUrl, effectiveOwner?.thumbnail, effectiveOwner?.thumbPreview, effectiveOwner?.thumbUpdatedAt],
  )
  const [aspect, setAspect] = useState(() => inferDefaultCoverAspect(effectiveOwner))
  const [attempt, setAttempt] = useState(0)
  const [hdLoaded, setHdLoaded] = useState(false)
  const [hdFailed, setHdFailed] = useState(false)
  const retryTimerRef = useRef(null)

  const activeSrc = resolveCoverAttemptUrl(sources, attempt)
  const canTryHighRes = Boolean(sources.hasHighResCandidate && activeSrc && !hdFailed)

  useEffect(() => {
    setAspect(inferDefaultCoverAspect(effectiveOwner))
  }, [effectiveOwner.id, effectiveOwner.thumbAspect])

  useEffect(() => {
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current)
      retryTimerRef.current = null
    }
    setAttempt(0)
    setHdLoaded(false)
    setHdFailed(false)
    return () => {
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current)
        retryTimerRef.current = null
      }
    }
  }, [effectiveOwner.id, sources.directSrc, sources.fallbackSrc])

  const handleImgRef = el => {
    if (el && el.complete && el.naturalWidth > 0) {
      if (el.naturalWidth >= 24 && el.naturalHeight >= 24) {
        const detected = classifyNaturalAspect(el.naturalWidth, el.naturalHeight)
        if (effectiveOwner.id) thumbAspectCache.set(effectiveOwner.id, detected)
        if (detected !== aspect) setAspect(detected)
      }
      if (!hdLoaded) setHdLoaded(true)
    }
  }

  return (
    <div className={`topic-row-thumb is-${aspect}`} aria-hidden="true">
      {sources.previewSrc && (
        <span
          className={'topic-thumb-lqip' + (hdLoaded ? ' is-hidden' : '')}
          style={{ backgroundImage: `url("${sources.previewSrc}")` }}
        />
      )}
      {canTryHighRes ? (
        <img
          key={`${effectiveOwner.id}:${attempt}`}
          ref={handleImgRef}
          className={'topic-thumb-hd' + ((hdLoaded || !sources.previewSrc) ? ' is-loaded' : '')}
          src={activeSrc}
          alt={item.title || '封面'}
          loading={index < 24 ? 'eager' : 'lazy'}
          fetchPriority={index < 8 ? 'high' : undefined}
          decoding="async"
          onLoad={e => {
            const w = e.currentTarget.naturalWidth
            const h = e.currentTarget.naturalHeight
            if (w >= 24 && h >= 24) {
              const detected = classifyNaturalAspect(w, h)
              if (effectiveOwner.id) thumbAspectCache.set(effectiveOwner.id, detected)
              if (detected !== aspect) setAspect(detected)
            }
            setHdLoaded(true)
          }}
          onError={() => {
            if (retryTimerRef.current) clearTimeout(retryTimerRef.current)
            if (attempt < COVER_RETRY_DELAYS_MS.length) {
              const nextAttempt = attempt + 1
              const delay = COVER_RETRY_DELAYS_MS[attempt]
              retryTimerRef.current = setTimeout(() => {
                retryTimerRef.current = null
                setAttempt(nextAttempt)
              }, delay)
            } else {
              setHdFailed(true)
            }
          }}
        />
      ) : !sources.previewSrc ? (
        <span className="topic-thumb-placeholder">
          {item.parseStatus === 'parsing' ? <RefreshCw size={18} className="spin"/>
            : isImageNote ? <ImageIcon size={20}/>
            : isRepoNote ? <Layers size={20}/>
            : isTopic && !item.url ? <Lightbulb size={20}/>
            : <Film size={20}/>}
        </span>
      ) : null}
      {isImageNote && <span className="topic-thumb-kind">图文</span>}
      {!isImageNote && isRepoNote && <span className="topic-thumb-kind">开源</span>}
    </div>
  )
}

function LinkedReferenceMiniCard({
  refCard,
  note = null,
  index = 0,
  showBorrowPoint = false,
  onPlayThumb,
  onOpenDetail,
}) {
  const sources = useMemo(
    () => resolveTopicCoverSources(refCard),
    [refCard?.id, refCard?.hasThumb, refCard?.thumbKey, refCard?.thumbUrl, refCard?.thumbnail, refCard?.thumbPreview, refCard?.thumbUpdatedAt],
  )
  const [attempt, setAttempt] = useState(0)
  const [hdFailed, setHdFailed] = useState(false)
  useEffect(() => {
    setAttempt(0)
    setHdFailed(false)
  }, [refCard?.id, sources.directSrc, sources.fallbackSrc])

  const activeSrc = resolveCoverAttemptUrl(sources, attempt)
  const canShowImg = Boolean(sources.hasHighResCandidate && activeSrc && !hdFailed)
  const isImage = refCard?.mediaType === 'image'
  const isRepo = refCard?.mediaType === 'repo' || isOpenSourceTopic(refCard)
  const playableVideo = isPlayableTopicMedia(refCard)
  const plat = sourceLabel(refCard?.url, refCard)
  const refTitle = resolveDisplayTopicTitle(refCard) || refCard?.title || '参考素材'
  const roleLabel = note?.role || `参考 ${index + 1}`
  const likesText = refCard?.likesLabel || formatLikes(refCard?.likes)

  return (
    <div className="topic-linked-ref-card">
      <button
        type="button"
        className="topic-linked-ref-thumb"
        aria-label={`播放${roleLabel}：${plat} ${refTitle}`}
        title={playableVideo ? '点击直接站内播放预览' : '点击打开预览'}
        onClick={e => {
          e.stopPropagation()
          onPlayThumb?.(refCard)
        }}
      >
        {sources.previewSrc && !canShowImg && (
          <span
            className="topic-linked-ref-lqip"
            style={{ backgroundImage: `url("${sources.previewSrc}")` }}
          />
        )}
        {canShowImg ? (
          <img
            src={activeSrc}
            alt={refTitle}
            loading="lazy"
            decoding="async"
            onError={() => {
              if (attempt < COVER_RETRY_DELAYS_MS.length) {
                setAttempt(a => a + 1)
              } else {
                setHdFailed(true)
              }
            }}
          />
        ) : !sources.previewSrc ? (
          <span className="topic-linked-ref-fallback">
            {isImage ? <ImageIcon size={14}/> : isRepo ? <Layers size={14}/> : <Film size={14}/>}
          </span>
        ) : null}
        <span className="topic-linked-ref-play-badge" aria-hidden="true">
          {isImage ? <ImageIcon size={10}/> : (isRepo && !playableVideo) ? <Layers size={10}/> : <Play size={10} fill="currentColor"/>}
        </span>
      </button>

      <button
        type="button"
        className="topic-linked-ref-body"
        aria-label={`查看参考拆解详情：${plat} ${refTitle}`}
        title="点击查看该条参考完整拆解详情"
        onClick={e => {
          e.stopPropagation()
          onOpenDetail?.(refCard)
        }}
      >
        <span className="topic-linked-ref-meta">
          <em className="topic-linked-ref-role">{roleLabel}</em>
          <span className="topic-linked-ref-plat">{plat}</span>
          {likesText && <span className="topic-linked-ref-likes">{isRepo ? '★' : '♥'} {likesText}</span>}
        </span>
        <strong className="topic-linked-ref-title">{refTitle}</strong>
        {showBorrowPoint && note?.borrowPoint && (
          <span className="topic-linked-ref-borrow">{sanitizeTopicWording(note.borrowPoint)}</span>
        )}
      </button>
    </div>
  )
}

function TopicRecommendationsPanel({ item, user, postAction, dark = false }) {
  const ask = useConfirm(item.id)
  const ownManual = ownManualRecommendation(item, user)
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  useEffect(() => {
    setEditing(false)
    setText(ownManual?.text || '')
    setErr('')
  }, [item.id, ownManual?.text])

  const issue = text.trim() ? topicReasonIssue(text, item.url || '', item.title || '') : '请填写你的推荐理由'

  async function saveOwnReason(event) {
    event.preventDefault()
    if (busy || issue) return
    setBusy(true)
    setErr('')
    try {
      await postAction('topics.update', { id: item.id, recommendation: text.trim() })
      setEditing(false)
    } catch (e) {
      setErr(e.message)
    } finally {
      setBusy(false)
    }
  }

  async function removeOwnReason() {
    if (busy || !await ask({
      title: '删除推荐理由？',
      description: '只删除你在这条卡片上的个人推荐理由。',
      action: '确认删除', destructive: true,
    })) return
    setBusy(true)
    setErr('')
    try {
      await postAction('topics.update', { id: item.id, removeRecommendation: true })
      setEditing(false)
      setText('')
    } catch (e) {
      setErr(e.message)
    } finally {
      setBusy(false)
    }
  }

  const recs = item.recommendations || []

  return <div className={'topic-collab-block' + (dark ? ' is-dark' : '')}>
    <div className="topic-collab-head">
      <h3>推荐理由（{recs.length}）</h3>
      {!item.deletedAt && !editing && (
        <button type="button" className="topic-inline-action" onClick={() => { setText(ownManual?.text || ''); setErr(''); setEditing(true) }}>
          <Pencil size={12}/>{ownManual ? '修改我的理由' : '＋写我的推荐理由'}
        </button>
      )}
    </div>
    {editing && !item.deletedAt && (
      <form className="topic-own-reason-form" onSubmit={saveOwnReason}>
        <Textarea rows={2} maxLength={2000} value={text} disabled={busy}
          placeholder="用自己的话说说为什么值得参考或适合我们的账号…"
          onChange={e => setText(e.target.value)}/>
        {text.trim() && issue && <p className="form-error" role="status">{issue}</p>}
        {err && <p className="form-error" role="alert">{err}</p>}
        <div className="topic-own-reason-actions">
          {ownManual && <Button type="button" size="xs" variant="ghost" disabled={busy} onClick={removeOwnReason}><Trash2 size={12}/>删除我的理由</Button>}
          <Button type="button" size="xs" variant="ghost" disabled={busy} onClick={() => { setEditing(false); setErr('') }}>取消</Button>
          <Button type="submit" size="xs" disabled={busy || Boolean(issue)}><Check size={12}/>{busy ? '保存中…' : '保存理由'}</Button>
        </div>
      </form>
    )}
    {!editing && err && <p className="form-error" role="alert">{err}</p>}
    <div className="topic-recs-list">
      {recs.length === 0 ? <p className="topic-comments-empty">暂无推荐理由，点击右上角补充你的看法。</p>
        : recs.map(entry => {
          const isMine = !isSystemTopicSourceType(entry.sourceType) && matchesAccount(entry.accountId, entry.author, user)
          const authorDisplay = normalizeTopicMemberName(entry.author, { id: entry.accountId, sourceType: entry.sourceType }) || '未知'
          return <article className="topic-recommendation" key={entry.id}>
            <div>
              <MemberAvatar name={authorDisplay} avatarClassName="topic-avatar" boldLongName/>
              {entry.sourceType === 'browser-favorite' && <em className="topic-sync-tag">收藏夹同步</em>}
              <time>{itemCollectedDate({ createdAt: entry.createdAt })}</time>
              {isMine && !item.deletedAt && !editing && (
                <span className="topic-entry-inline-btns">
                  <button type="button" onClick={() => { setText(entry.text); setEditing(true) }}>编辑</button>
                  <button type="button" onClick={removeOwnReason}>删除</button>
                </span>
              )}
            </div>
            <p>{sanitizeTopicWording(entry.text)}</p>
          </article>
        })}
    </div>
  </div>
}

function TopicCommentsPanel({ item, user, postAction, dark = false }) {
  const [commentText, setCommentText] = useState('')
  const [commentBusy, setCommentBusy] = useState(false)
  const [commentErr, setCommentErr] = useState('')

  useEffect(() => {
    setCommentText('')
    setCommentErr('')
  }, [item.id])

  async function submitComment(event) {
    event?.preventDefault()
    const snapshot = commentText.trim()
    if (!snapshot || commentBusy) return
    setCommentBusy(true)
    setCommentErr('')
    try {
      await postAction('topics.comment', { id: item.id, text: snapshot })
      // 仅移除刚成功发出的快照文字，不误清发送期间继续输入的新字
      setCommentText(cur => cur.trim() === snapshot ? '' : cur)
    } catch (e) {
      setCommentErr(e.message)
    } finally {
      setCommentBusy(false)
    }
  }

  async function removeComment(commentId) {
    if (commentBusy) return
    setCommentBusy(true)
    setCommentErr('')
    try {
      await postAction('topics.update', { id: item.id, deleteCommentId: commentId })
    } catch (e) {
      setCommentErr(e.message)
    } finally {
      setCommentBusy(false)
    }
  }

  const comments = item.comments || []
  return <div className={'topic-collab-block' + (dark ? ' is-dark' : '')}>
    <h3>团队评论（{comments.length}）</h3>
    <div className="topic-comments-box">
      {comments.length === 0
        ? <p className="topic-comments-empty">还没有团队评论，在下方说说你的想法。</p>
        : comments.map(c => {
          const isMine = matchesAccount(c.accountId, c.author, user)
          const commentAuthor = normalizeTopicMemberName(c.author, { id: c.accountId }) || (typeof c.author === 'string' ? c.author.trim() : '') || '未知'
          return <article className="topic-recommendation" key={c.id}>
            <div>
              <MemberAvatar name={commentAuthor} avatarClassName="topic-avatar" boldLongName/>
              <time>{itemCollectedDate({ createdAt: c.createdAt })}</time>
              {isMine && !item.deletedAt && (
                <span className="topic-entry-inline-btns">
                  <button type="button" disabled={commentBusy} onClick={() => removeComment(c.id)}>删除</button>
                </span>
              )}
            </div>
            <p>{sanitizeTopicWording(c.text)}</p>
          </article>
        })}
    </div>
    {commentErr && <p className="form-error" role="alert">{commentErr}</p>}
    {!item.deletedAt && <form className="topic-comment-form" onSubmit={submitComment}>
      <Textarea rows={2} value={commentText} maxLength={2000}
        placeholder="写下评论… 回车发送，Shift + 回车换行"
        onChange={e => setCommentText(e.target.value)}
        onKeyDown={e => { if (isPlainEnter(e)) { e.preventDefault(); void submitComment() } }}/>
      <Button size="sm" disabled={commentBusy || !commentText.trim()}><Send size={13}/>{commentBusy ? '发送中' : '发送'}</Button>
    </form>}
  </div>
}

export default function TopicLibrary({ onPanel, members = [], refreshAuth, projects = [], onWorkspaceUpdated, meetingState = null }) {
  const ask = useConfirm()
  const { user, pages } = useAccount()
  const [nowTick, setNowTick] = useState(() => Date.now())
  const currentWeek = useMemo(() => topicWeekStart(new Date(nowTick)), [nowTick])
  const lastKnownWeekRef = useRef(currentWeek)

  const [library, setLibrary, refreshOnShow] = usePageState('topics', null)
  // D5：明确拆分「选题库（选题）」与「参考视频库（参考）」两个独立主分区；未手工点击前按库内已有内容自动落到有效主库，不再默认混成“全部”
  const [partitionPref, setPartitionPref] = usePageState('topics.partition', 'auto')
  const [selectedMember, setSelectedMember] = usePageState('topics.member', 'all')
  const [periodMode, setPeriodMode] = usePageState('topics.period', 'week')
  const [selectedWeek, setSelectedWeek] = usePageState('topics.week', currentWeek)
  const [selectedMonth, setSelectedMonth] = usePageState('topics.month', 'all')
  const [platformFilter, setPlatformFilter] = usePageState('topics.platform', '')
  const [typeTagFilter, setTypeTagFilter] = usePageState('topics.typeTag', '')
  const [sourceChannel, setSourceChannel] = usePageState('topics.sourceChannel', '')
  const [decisionFilter, setDecisionFilter] = usePageState('topics.decision', '')
  const [hideOldSynced, setHideOldSynced] = usePageState('topics.hideOldSynced', false)
  const [sortBy, setSortBy] = usePageState('topics.sort', 'recent')
  const [query, setQuery] = usePageState('topics.query', '')

  const [selectedIds, setSelectedIds] = useState([])
  const [batchBusy, setBatchBusy] = useState(false)
  const [batchNotice, setBatchNotice] = useState('')
  const [batchDeleteConfirmIds, setBatchDeleteConfirmIds] = useState(null)

  const [visibleLimit, setVisibleLimit] = useState(PAGE_BATCH_SIZE)
  const [expandedSummaryIds, setExpandedSummaryIds] = useState(() => new Set())
  const [selectedId, setSelectedId] = useState(null)
  const [detailReturnTopicId, setDetailReturnTopicId] = useState(null)
  const [playingId, setPlayingId] = useState(null)
  const [playingParentTopicId, setPlayingParentTopicId] = useState(null)
  const mediaCache = useRef(new Map())
  const [enrichingId, setEnrichingId] = useState('')
  const pendingOwnWatchRef = useRef(new Set())

  const [collectOpen, setCollectOpen] = useState(false)
  const urlInput = useRef(null)
  const titleInput = useRef(null)
  const reasonInput = useRef(null)
  const descInput = useRef(null)
  const [url, setUrl] = useState('')
  const [title, setTitle] = useState('')
  const [tagsInput, setTagsInput] = useState('')
  const [angleInput, setAngleInput] = useState('')
  const [topicDesc, setTopicDesc] = useState('')
  const [reason, setReason] = useState('')
  const [draftCategory, setDraftCategory] = useState('参考')

  const [convertDraft, setConvertDraft] = useState(null)
  const [convertBusy, setConvertBusy] = useState(false)
  const [convertError, setConvertError] = useState('')

  const [promoteDraft, setPromoteDraft] = useState(null)
  const [promoteError, setPromoteError] = useState('')
  const [busy, setBusy] = useState(false)
  const [loadProblem, setLoadProblem] = useState('')
  const [collectProblem, setCollectProblem] = useState('')
  const [notice, setNotice] = useState('')

  const [editItem, setEditItem] = useState(null)
  const [detailEditMode, setDetailEditMode] = useState(false)
  const [detailSaveNotice, setDetailSaveNotice] = useState('')
  const [editBusy, setEditBusy] = useState(false)
  const [editError, setEditError] = useState('')
  const favInflightChainsRef = useRef(new Map())

  // 本周选题分析总结简报状态（有未处理候选时默认展开，全部处理完自动收起成单行窄条，同时保留手动展开/收起覆盖）
  const [briefCollapseOverrides, setBriefCollapseOverrides] = useState({})
  const [showDismissedProposals, setShowDismissedProposals] = useState(false)
  const [summaryGenerating, setSummaryGenerating] = useState(false)
  const [proposalBusyIds, setProposalBusyIds] = useState(() => new Set())
  const proposalBusyRef = useRef(new Set())
  const [adoptEditDraft, setAdoptEditDraft] = useState(null)
  const [adoptEditError, setAdoptEditError] = useState('')
  const [supplementBusyId, setSupplementBusyId] = useState('')
  const [supplementPct, setSupplementPct] = useState(0)
  const [supplementErr, setSupplementErr] = useState('')
  const detailVideoInputRef = useRef(null)

  async function handleDetailVideoSupplement(targetItem, file) {
    if (!targetItem?.id || !file || supplementBusyId) return
    setSupplementBusyId(targetItem.id)
    setSupplementPct(0)
    setSupplementErr('')
    try {
      const res = await uploadTopicSupplementVideo(targetItem.id, file, setSupplementPct)
      if (res?.items && Number.isFinite(res.revision)) {
        setLibrary(cur => mergeTopicsLibrarySnapshot(cur, res))
      }
      setNotice('已补档视频并存入云存储桶，现在支持站内秒播与 AI 助手极速拉片')
    } catch (err) {
      setSupplementErr(err.message || '视频补档失败')
    } finally {
      setSupplementBusyId('')
    }
  }

  const [mobilePeriodOpen, setMobilePeriodOpen] = useState(false)
  const [agentResult, setAgentResult] = useState(null)
  const resultHeader = useRef(null)
  const revTrackerRef = useRef({ hasItems: false, revision: -1, cfgRevision: -1, sumRevision: -1 })
  useEffect(() => {
    if (library && Array.isArray(library.items)) {
      revTrackerRef.current = {
        hasItems: true,
        revision: Number(library.revision) || 0,
        cfgRevision: Number(library.weeklyHotConfig?.revision) || 0,
        sumRevision: Number(library.summariesRevision) || 0,
      }
    }
  }, [library])

  // D2：工作台跨过周四零点时自动切入新的一周
  useEffect(() => {
    const timer = setInterval(() => setNowTick(Date.now()), 60000)
    return () => clearInterval(timer)
  }, [])
  useEffect(() => {
    const prevWeek = lastKnownWeekRef.current
    if (prevWeek !== currentWeek) {
      lastKnownWeekRef.current = currentWeek
      if (selectedWeek === prevWeek) setSelectedWeek(currentWeek)
    }
  }, [currentWeek, selectedWeek])

  const refreshAbortRef = useRef(null)

  async function refresh(externalSignal = null) {
    if (refreshAbortRef.current) {
      try { refreshAbortRef.current.abort() } catch {}
    }
    const localAbort = new AbortController()
    refreshAbortRef.current = localAbort
    const onExtAbort = () => localAbort.abort()
    if (externalSignal) {
      if (externalSignal.aborted) return
      externalSignal.addEventListener('abort', onExtAbort, { once: true })
    }
    try {
      const topicsEntry = typeof pages === 'function' ? pages('topics') : null
      const forceFull = Boolean(topicsEntry?.needsFullRefresh)
      const tracker = revTrackerRef.current
      const liveStoredCfgRev = Number(topicsEntry?.read?.()?.weeklyHotConfig?.revision) || 0
      const liveStoredSumRev = Number(topicsEntry?.read?.()?.summariesRevision) || 0
      const effCfgRev = Math.max(Number(tracker.cfgRevision) || 0, liveStoredCfgRev)
      const effSumRev = Math.max(Number(tracker.sumRevision) || 0, liveStoredSumRev)
      const pollQuery = !forceFull && tracker.hasItems && pendingOwnWatchRef.current.size === 0
        ? `${endpoint}&sinceRevision=${tracker.revision}&sinceConfigRevision=${effCfgRev}&sinceSummariesRevision=${effSumRev}`
        : endpoint
      const response = await fetch(pollQuery, { signal: localAbort.signal })
      if (localAbort.signal.aborted) return
      if (response.status === 401) { await refreshAuth(); return }
      const result = await response.json()
      if (localAbort.signal.aborted) return
      if (!response.ok) throw new Error(result.error || '暂时无法读取选题')
      if (result.unchanged) {
        setLoadProblem('')
        return
      }
      if (topicsEntry) topicsEntry.needsFullRefresh = false
      // D1：短链异步解析后若发现是黄白本人作品被自动剔除，向用户发出明确友好提示
      if (pendingOwnWatchRef.current.size > 0 && Array.isArray(result.items)) {
        for (const watchedId of [...pendingOwnWatchRef.current]) {
          const found = result.items.find(i => i.id === watchedId)
          if (!found) {
            pendingOwnWatchRef.current.delete(watchedId)
            setNotice('检测到刚提交的链接是黄白本人发布的作品，已自动从选题库剔除')
          } else if (found.parseStatus !== 'parsing') {
            pendingOwnWatchRef.current.delete(watchedId)
          }
        }
      }
      setLibrary(current => mergeTopicsLibrarySnapshot(current, result, { forceFull }))
      setLoadProblem('')
    } catch (error) {
      if (error.name !== 'AbortError' && !localAbort.signal.aborted) setLoadProblem(error.message)
    } finally {
      if (externalSignal) externalSignal.removeEventListener('abort', onExtAbort)
      if (refreshAbortRef.current === localAbort) refreshAbortRef.current = null
    }
  }

  useEffect(() => {
    const controller = new AbortController()
    const update = () => refresh(controller.signal)
    refreshOnShow(update)
    const stop = watchRefresh(update, 12000)
    return () => {
      controller.abort()
      if (refreshAbortRef.current) {
        try { refreshAbortRef.current.abort() } catch {}
        refreshAbortRef.current = null
      }
      stop()
    }
  }, [])

  const hasParsing = Boolean(library?.items?.some(item => item.parseStatus === 'parsing'))
  useEffect(() => {
    if (!hasParsing) return
    const parseAbort = new AbortController()
    const started = Date.now()
    const timer = setInterval(() => {
      if (Date.now() - started > 50000) { clearInterval(timer); return }
      if (!document.hidden) void refresh(parseAbort.signal)
    }, 2500)
    return () => {
      clearInterval(timer)
      parseAbort.abort()
    }
  }, [hasParsing])

  useLayoutEffect(() => () => setPlayingId(null), [])

  async function postAction(action, input) {
    const response = await fetch('/api/workbench', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, input }),
    })
    const result = await response.json()
    if (response.status === 401) await refreshAuth()
    if (!response.ok) throw Object.assign(new Error(result.error || '操作失败，请稍后重试'), { status: response.status })
    if ((result.items && Number.isFinite(result.revision)) || (result.compact && result.item && Number.isFinite(result.revision))) {
      setLibrary(current => mergeTopicsLibrarySnapshot(current, result))
    } else if (Array.isArray(result.summaries || result.weeklySummaries)) {
      const nextSums = result.summaries || result.weeklySummaries
      const nextSumRev = Number(result.summariesRevision ?? result.revision) || 0
      setLibrary(current => current ? {
        ...current,
        weeklySummaries: nextSums,
        summariesRevision: Math.max(Number(current.summariesRevision) || 0, nextSumRev),
      } : current)
    }
    return result
  }

  async function enrichItem(item, { force = true, silent = false } = {}) {
    const { id } = item
    if (enrichingId === id) return null
    setEnrichingId(id)
    if (!silent) setLoadProblem('')
    try {
      const code = instagramCode(item.url)
      const reader = window.webkit?.messageHandlers?.instagramPost
      let res
      if (code && reader) {
        const instagram = await reader.postMessage(code)
        res = await postAction('topics.update', { id, instagram })
      } else {
        res = await postAction('topics.enrich', { id, force })
      }
      mediaCache.current.delete(id)
      if (res?.excludedOwn) {
        if (playingId === id) setPlayingId(null)
        if (selectedId === id) setSelectedId(null)
        setNotice('检测到是黄白本人发布的作品，已自动从选题库剔除')
        return null
      }
      if (res?.mergedIntoId) {
        setNotice('短链接解析后与库内已有同源视频自动合并')
        return res.items?.find(i => i.id === res.mergedIntoId) || null
      }
      return res?.items?.find(i => i.id === id) || null
    } catch (error) {
      if (!silent) setLoadProblem(error.message)
      throw error
    } finally {
      setEnrichingId('')
    }
  }

  const allItems = library?.items || []
  const activeItems = useMemo(() => allItems.filter(item => !item.deletedAt), [allItems])
  const deletedItems = useMemo(() => allItems.filter(item => Boolean(item.deletedAt)), [allItems])

  const totalTopicsCount = useMemo(() => activeItems.filter(i => i.category === '选题').length, [activeItems])
  const totalRefsCount = activeItems.length - totalTopicsCount
  const activePartition = partitionPref === '参考'
    ? '参考'
    : partitionPref === '选题'
      ? '选题'
      : (totalTopicsCount > 0 || totalRefsCount === 0 ? '选题' : '参考')

  const partitionActiveItems = useMemo(
    () => activeItems.filter(item => item.category === activePartition),
    [activeItems, activePartition],
  )

  // 默认收集类型与当前所在的主库保持同步（未展开填写时自动跟随）
  useEffect(() => {
    if (!collectOpen && !url && !title && !topicDesc && !reason) {
      setDraftCategory(activePartition === '选题' ? '选题' : '参考')
    }
  }, [activePartition, collectOpen, url, title, topicDesc, reason])

  useEffect(() => {
    if (!library || !onPanel) return
    // 智能搜索严格限定在当前分库（选题库 / 参考视频库），绝不跨库混排
    onPanel({ items: partitionActiveItems, partition: activePartition, show: setAgentResult })
    return () => onPanel(null)
  }, [partitionActiveItems, activePartition, library, onPanel])

  useEffect(() => {
    if (!agentResult) return
    const header = resultHeader.current
    if (!header) return
    const { top, bottom } = header.getBoundingClientRect()
    if (top < 70 || bottom > window.innerHeight - 240) header.scrollIntoView({ block: 'start' })
  }, [agentResult])

  const memberNames = useMemo(() => orderedMemberNames(members, periodMode === 'deleted' ? allItems : activeItems), [members, activeItems, allItems, periodMode])

  const period = useMemo(() => ({
    mode: periodMode, week: selectedWeek, month: selectedMonth,
  }), [periodMode, selectedWeek, selectedMonth])

  const memberOptions = useMemo(() => {
    if (periodMode === 'favorites') {
      const myList = activeItems.filter(item => matchesTopicScope(item, period, 'all', user.name, user.id, members))
      const teamList = activeItems.filter(item => matchesTopicScope(item, period, 'team', user.name, user.id, members))
      const others = memberNames.filter(name => name !== user.name && name !== 'AI').map(name => {
        const list = activeItems.filter(item => matchesTopicScope(item, period, name, user.name, user.id, members))
        const topics = list.filter(i => i.category === '选题').length
        return { name, label: `${name} 的收藏`, topics, references: list.length - topics, total: list.length }
      })
      const myTopics = myList.filter(i => i.category === '选题').length
      const teamTopics = teamList.filter(i => i.category === '选题').length
      return [
        { name: 'all', label: '我的收藏', topics: myTopics, references: myList.length - myTopics, total: myList.length },
        { name: 'team', label: '全队标星收藏', topics: teamTopics, references: teamList.length - teamTopics, total: teamList.length },
        ...others,
      ]
    }
    return ['all', ...memberNames].map(name => {
      const list = allItems.filter(item => matchesTopicScope(item, period, name, user.name, user.id, members))
      const topics = list.filter(item => item.category === '选题').length
      const label = name === 'all' ? '全部成员' : name + (name === user.name ? '（我）' : '')
      return { name, label, topics, references: list.length - topics, total: list.length }
    })
  }, [allItems, activeItems, memberNames, period, periodMode, user.name, user.id, members])

  // 若旧成员已无有效记录，自动回退为 'all'，避免界面显示“全部成员”后台却仍在过滤旧名字
  useEffect(() => {
    if (selectedMember !== 'all' && !memberOptions.some(opt => opt.name === selectedMember)) {
      setSelectedMember('all')
    }
  }, [memberOptions, selectedMember])

  const currentMember = memberOptions.find(option => option.name === selectedMember) || memberOptions[0]

  const memberScoped = useMemo(() => allItems.filter(item =>
    matchesTopicScope(item, period, selectedMember, user.name, user.id, members)
  ), [allItems, period, selectedMember, user.name, user.id, members])

  const partitionScoped = useMemo(() => {
    if (!activePartition) return memberScoped
    return memberScoped.filter(item => item.category === activePartition)
  }, [memberScoped, activePartition])

  const effectivePlatformFilter = normalizePlatformFilterValue(platformFilter)
  useEffect(() => {
    if (platformFilter && effectivePlatformFilter !== platformFilter) {
      setPlatformFilter(effectivePlatformFilter)
    }
  }, [platformFilter, effectivePlatformFilter])

  const normalizedSourceChannel = normalizeTopicSourceFilterValue(sourceChannel)
  useEffect(() => {
    if (!sourceChannel) return
    if (sourceChannel === 'youtube_all') {
      if (!platformFilter) setPlatformFilter('YouTube')
      setSourceChannel('')
      return
    }
    if (normalizedSourceChannel !== sourceChannel) {
      setSourceChannel(normalizedSourceChannel)
    }
  }, [sourceChannel, normalizedSourceChannel, platformFilter])

  const activeSourceChannel = activePartition === '选题' ? '' : normalizedSourceChannel
  const activeHideOldSynced = activePartition === '参考' && periodMode !== 'deleted' && Boolean(hideOldSynced)
  const oldSyncCutoffDate = useMemo(() => {
    if (periodMode === 'week') return selectedWeek === 'all' ? currentWeek : selectedWeek
    if (periodMode === 'month' && selectedMonth !== 'all') return `${selectedMonth}-01`
    return currentWeek
  }, [periodMode, selectedWeek, selectedMonth, currentWeek])

  const sourceMethodCounts = useMemo(() => {
    const counts = new Map(TOPIC_SOURCE_FILTER_OPTIONS.map(opt => [opt.value, 0]))
    for (const item of partitionScoped) {
      if (effectivePlatformFilter && topicPlatformFilterLabel(item) !== effectivePlatformFilter) continue
      if (activeHideOldSynced && isOldAutoSyncedTopic(item, oldSyncCutoffDate)) continue
      const method = classifyTopicSourceMethod(item)
      counts.set(method, (counts.get(method) || 0) + 1)
    }
    return counts
  }, [partitionScoped, effectivePlatformFilter, activeHideOldSynced, oldSyncCutoffDate])

  // 预聚合各周与各月条数，避免左侧栏每个周按钮重复遍历全库
  const { weeksList, weekCounts } = useMemo(() => {
    const counts = new Map([[currentWeek, 0]])
    const pool = activeItems.filter(item =>
      (!activePartition || item.category === activePartition) &&
      matchesTopicMember(item, selectedMember, members) &&
      matchesTopicSourceChannel(item, activeSourceChannel) &&
      (!effectivePlatformFilter || topicPlatformFilterLabel(item) === effectivePlatformFilter)
    )
    for (const item of pool) {
      for (const wk of itemActiveWeeks(item)) {
        if (activeHideOldSynced && isOldAutoSyncedTopic(item, wk)) continue
        counts.set(wk, (counts.get(wk) || 0) + 1)
      }
    }
    return {
      weeksList: [...counts.keys()].sort((a, b) => b.localeCompare(a)),
      weekCounts: counts,
    }
  }, [activeItems, activePartition, selectedMember, members, activeSourceChannel, effectivePlatformFilter, activeHideOldSynced, currentWeek])

  const { monthsList, monthCounts } = useMemo(() => {
    const counts = new Map()
    const pool = activeItems.filter(item =>
      (!activePartition || item.category === activePartition) &&
      matchesTopicMember(item, selectedMember, members) &&
      matchesTopicSourceChannel(item, activeSourceChannel) &&
      (!effectivePlatformFilter || topicPlatformFilterLabel(item) === effectivePlatformFilter)
    )
    for (const item of pool) {
      for (const m of itemActiveMonths(item)) {
        if (activeHideOldSynced && isOldAutoSyncedTopic(item, `${m}-01`)) continue
        counts.set(m, (counts.get(m) || 0) + 1)
      }
    }
    return {
      monthsList: [...counts.keys()].sort((a, b) => b.localeCompare(a)),
      monthCounts: counts,
    }
  }, [activeItems, activePartition, selectedMember, members, activeSourceChannel, effectivePlatformFilter, activeHideOldSynced])

  const sidebarTotalActiveCount = useMemo(() =>
    activeItems.filter(item =>
      (!activePartition || item.category === activePartition) &&
      matchesTopicMember(item, selectedMember, members) &&
      matchesTopicSourceChannel(item, activeSourceChannel) &&
      (!effectivePlatformFilter || topicPlatformFilterLabel(item) === effectivePlatformFilter) &&
      (!activeHideOldSynced || !isOldAutoSyncedTopic(item, currentWeek))
    ).length,
  [activeItems, activePartition, selectedMember, members, activeSourceChannel, effectivePlatformFilter, activeHideOldSynced, currentWeek])

  const platformsList = useMemo(
    () => sortPlatformFilterOptions(partitionScoped.map(item => topicPlatformFilterLabel(item)).filter(Boolean)),
    [partitionScoped],
  )

  const effectiveTypeTagFilter = normalizeTopicTypeTag(typeTagFilter)
  useEffect(() => {
    if (typeTagFilter && effectiveTypeTagFilter !== typeTagFilter) {
      setTypeTagFilter(effectiveTypeTagFilter)
    }
  }, [typeTagFilter, effectiveTypeTagFilter])

  const typeTagCounts = useMemo(() => {
    const counts = new Map()
    for (const tag of TOPIC_TYPE_TAGS) counts.set(tag, 0)
    for (const item of partitionScoped) {
      if (!matchesTopicSourceChannel(item, activeSourceChannel)) continue
      if (effectivePlatformFilter && topicPlatformFilterLabel(item) !== effectivePlatformFilter) continue
      if (activeHideOldSynced && isOldAutoSyncedTopic(item, oldSyncCutoffDate)) continue
      for (const tag of normalizeTopicTypeTags(item.typeTags)) {
        if (counts.has(tag)) counts.set(tag, (counts.get(tag) || 0) + 1)
      }
    }
    return counts
  }, [partitionScoped, activeSourceChannel, effectivePlatformFilter, activeHideOldSynced, oldSyncCutoffDate])

  const oldAutoSyncedInScopeCount = useMemo(() => {
    if (activePartition !== '参考' || periodMode === 'deleted') return 0
    const q = query.trim().toLowerCase()
    const qTokens = q ? q.split(/\s+/).filter(Boolean) : []
    return partitionScoped.filter(item => {
      if (!isOldAutoSyncedTopic(item, oldSyncCutoffDate)) return false
      if (!matchesTopicSourceChannel(item, activeSourceChannel)) return false
      if (effectivePlatformFilter && topicPlatformFilterLabel(item) !== effectivePlatformFilter) return false
      if (effectiveTypeTagFilter && !normalizeTopicTypeTags(item.typeTags).includes(effectiveTypeTagFilter)) return false
      if (!qTokens.length) return true
      const hay = getTopicSearchHaystack(item)
      return qTokens.every(tok => hay.includes(tok))
    }).length
  }, [activePartition, periodMode, partitionScoped, oldSyncCutoffDate, activeSourceChannel, effectivePlatformFilter, effectiveTypeTagFilter, query])

  const hasAnyTypeTags = useMemo(
    () => [...typeTagCounts.values()].some(v => v > 0),
    [typeTagCounts],
  )

  useEffect(() => {
    if (library && effectivePlatformFilter && !platformsList.includes(effectivePlatformFilter)) {
      setPlatformFilter('')
    }
  }, [library, platformsList, effectivePlatformFilter])

  // 当切到「参考视频库」且默认停在当前周但本周尚无新收录（而全库有沉淀参考视频）时，自动展开全部周表免得首屏空白
  const autoExpandedRefWeekRef = useRef(false)
  useEffect(() => {
    if (activePartition === '参考' && periodMode === 'week' && selectedWeek === currentWeek && !autoExpandedRefWeekRef.current) {
      const currentWeekCount = weekCounts.get(currentWeek) || 0
      if (currentWeekCount === 0 && sidebarTotalActiveCount > 0) {
        autoExpandedRefWeekRef.current = true
        setSelectedWeek('all')
      }
    }
  }, [activePartition, periodMode, selectedWeek, currentWeek, weekCounts, sidebarTotalActiveCount])

  const shown = useMemo(() => {
    if (agentResult) {
      if (agentResult.partition && agentResult.partition !== activePartition) return []
      const byId = new Map(partitionActiveItems.map(item => [item.id, item]))
      return agentResult.ids.map(id => byId.get(id)).filter(Boolean)
    }
    const q = query.trim().toLowerCase()
    const qTokens = q ? q.split(/\s+/).filter(Boolean) : []
    const filtered = partitionScoped.filter(item => {
      if (!matchesTopicSourceChannel(item, activeSourceChannel)) return false
      if (activeHideOldSynced && isOldAutoSyncedTopic(item, oldSyncCutoffDate)) return false
      if (effectivePlatformFilter && topicPlatformFilterLabel(item) !== effectivePlatformFilter) return false
      if (effectiveTypeTagFilter && !normalizeTopicTypeTags(item.typeTags).includes(effectiveTypeTagFilter)) return false
      if (decisionFilter && activePartition !== '参考') {
        if (decisionFilter === 'pending') {
          if (item.meetingDecision) return false
        } else if (item.meetingDecision !== decisionFilter) {
          return false
        }
      }
      if (!qTokens.length) return true
      const hay = getTopicSearchHaystack(item)
      return qTokens.every(tok => hay.includes(tok))
    })

    if (sortBy === 'likes') {
      return [...filtered].sort((a, b) => (Number(b.likes) || -1) - (Number(a.likes) || -1))
    }
    if (sortBy === 'views') {
      return [...filtered].sort((a, b) => (Number(b.sourceViews) || -1) - (Number(a.sourceViews) || -1))
    }
    if (sortBy === 'comments') {
      return [...filtered].sort((a, b) => (Number(b.sourceComments) || -1) - (Number(a.sourceComments) || -1))
    }
    if (sortBy === 'published') {
      return [...filtered].sort((a, b) => (b.publishedAt || '').localeCompare(a.publishedAt || ''))
    }
    if (sortBy === 'recs') {
      return [...filtered].sort((a, b) => {
        const ac = Math.max(a.contributors?.length || 0, a.recommendations?.length || 0)
        const bc = Math.max(b.contributors?.length || 0, b.recommendations?.length || 0)
        return bc - ac
      })
    }
    return filtered
  }, [agentResult, partitionActiveItems, partitionScoped, activeSourceChannel, activeHideOldSynced, oldSyncCutoffDate, effectivePlatformFilter, effectiveTypeTagFilter, decisionFilter, activePartition, query, sortBy])

  useEffect(() => {
    setVisibleLimit(PAGE_BATCH_SIZE)
  }, [activePartition, periodMode, selectedWeek, selectedMonth, selectedMember, effectivePlatformFilter, effectiveTypeTagFilter, activeSourceChannel, decisionFilter, activeHideOldSynced, sortBy, query, agentResult])

  useEffect(() => {
    setSelectedIds([])
    setBatchDeleteConfirmIds(null)
    setBatchNotice('')
  }, [activePartition, periodMode, selectedWeek, selectedMonth, selectedMember, effectivePlatformFilter, effectiveTypeTagFilter, activeSourceChannel, decisionFilter, activeHideOldSynced, query, agentResult])

  useEffect(() => {
    if (shown.length > 0) {
      preloadTopicCovers(shown, {
        maxCount: DEFAULT_COVER_PRELOAD_COUNT,
        preserveOrder: true,
        prioritize: true,
      })
    }
  }, [shown])

  const visibleItems = shown.slice(0, visibleLimit)
  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds])
  const effectiveSelectedItems = useMemo(
    () => shown.filter(item => selectedIdSet.has(item.id)),
    [shown, selectedIdSet],
  )
  const effectiveSelectedIds = useMemo(
    () => effectiveSelectedItems.map(item => item.id),
    [effectiveSelectedItems],
  )
  const selectedCount = effectiveSelectedIds.length
  const allShownSelected = shown.length > 0 && selectedCount === shown.length
  const allSelectedFavorited = useMemo(
    () => selectedCount > 0 && effectiveSelectedItems.every(it => isTopicFavorited(it, user)),
    [selectedCount, effectiveSelectedItems, user],
  )

  const appliedFilterChips = useMemo(() => {
    const chips = []
    const qTrim = query.trim()
    if (qTrim) {
      chips.push({
        key: 'query',
        prefix: '关键词 · ',
        value: qTrim,
        onRemove: () => setQuery(''),
      })
    }
    if (selectedMember !== 'all') {
      chips.push({
        key: 'member',
        prefix: periodMode === 'favorites' ? '收藏范围 · ' : '成员 · ',
        value: currentMember?.label || selectedMember,
        onRemove: () => setSelectedMember('all'),
      })
    }
    if (activePartition !== '参考' && decisionFilter) {
      chips.push({
        key: 'decision',
        prefix: '会议结论 · ',
        value: decisionFilter === 'pending' ? '待上会' : decisionFilter,
        onRemove: () => setDecisionFilter(''),
      })
    }
    if (effectivePlatformFilter) {
      chips.push({
        key: 'platform',
        prefix: '平台 · ',
        value: effectivePlatformFilter,
        onRemove: () => setPlatformFilter(''),
      })
    }
    if (activePartition !== '选题' && activeSourceChannel) {
      const srcLabel = TOPIC_SOURCE_FILTER_OPTIONS.find(o => o.value === activeSourceChannel)?.label || activeSourceChannel
      chips.push({
        key: 'source',
        prefix: '入库来源 · ',
        value: srcLabel,
        onRemove: () => setSourceChannel(''),
      })
    }
    if (effectiveTypeTagFilter) {
      chips.push({
        key: 'typeTag',
        prefix: '内容方向 · ',
        value: effectiveTypeTagFilter,
        onRemove: () => setTypeTagFilter(''),
      })
    }
    if (activeHideOldSynced) {
      chips.push({
        key: 'hideOldSynced',
        prefix: '',
        value: '已隐藏收藏夹老视频',
        onRemove: () => setHideOldSynced(false),
      })
    }
    return chips
  }, [
    query,
    selectedMember,
    periodMode,
    currentMember,
    activePartition,
    decisionFilter,
    effectivePlatformFilter,
    activeSourceChannel,
    effectiveTypeTagFilter,
    activeHideOldSynced,
  ])

  function clearAllFilters() {
    setQuery('')
    setSelectedMember('all')
    setDecisionFilter('')
    setPlatformFilter('')
    setSourceChannel('')
    setTypeTagFilter('')
    setHideOldSynced(false)
    setSelectedIds([])
    setBatchNotice('')
  }

  function toggleCardSelected(id, checked) {
    setBatchNotice('')
    setSelectedIds(cur => {
      if (checked) return cur.includes(id) ? cur : [...cur, id]
      return cur.filter(x => x !== id)
    })
  }

  async function handleBatchFavorite() {
    if (!user || batchBusy || !effectiveSelectedIds.length) return
    const targetIds = [...effectiveSelectedIds]
    const targetIdSet = new Set(targetIds)
    const targetFavorited = !allSelectedFavorited
    const prevSnapshots = new Map()
    for (const row of allItems) {
      if (row && targetIdSet.has(row.id)) {
        prevSnapshots.set(row.id, {
          favorites: Array.isArray(row.favorites) ? [...row.favorites] : [],
          hadFavoriteIds: Array.isArray(row.favoriteIds),
          favoriteIds: Array.isArray(row.favoriteIds) ? [...row.favoriteIds] : undefined,
        })
      }
    }

    setBatchBusy(true)
    setLoadProblem('')
    setLibrary(current => {
      if (!current || !Array.isArray(current.items)) return current
      return {
        ...current,
        items: current.items.map(row => {
          if (!row || !targetIdSet.has(row.id)) return row
          const next = computeToggledTopicFavorites(row, user, targetFavorited)
          const updated = { ...row, favorites: next.favorites }
          if (next.favoriteIds !== undefined) updated.favoriteIds = next.favoriteIds
          else delete updated.favoriteIds
          return updated
        }),
      }
    })

    try {
      await postAction('topics.favorite', { ids: targetIds, favorited: targetFavorited })
      setSelectedIds([])
      setBatchNotice(targetFavorited ? `已批量标星收藏 ${targetIds.length} 条` : `已批量取消收藏 ${targetIds.length} 条`)
    } catch (error) {
      setLibrary(current => {
        if (!current || !Array.isArray(current.items)) return current
        return {
          ...current,
          items: current.items.map(row => {
            if (!row || !prevSnapshots.has(row.id)) return row
            const snap = prevSnapshots.get(row.id)
            const reverted = { ...row, favorites: snap.favorites }
            if (snap.hadFavoriteIds) reverted.favoriteIds = snap.favoriteIds
            else delete reverted.favoriteIds
            return reverted
          }),
        }
      })
      setLoadProblem(error.message)
    } finally {
      setBatchBusy(false)
    }
  }

  async function handleConfirmBatchDelete() {
    const targetIds = Array.isArray(batchDeleteConfirmIds) ? batchDeleteConfirmIds.filter(Boolean) : []
    if (batchBusy || !targetIds.length) return
    setBatchBusy(true)
    setLoadProblem('')
    try {
      await postAction('topics.delete', { ids: targetIds, restore: false })
      if (selectedId && targetIds.includes(selectedId)) closeDetailModal()
      if (playingId && targetIds.includes(playingId)) setPlayingId(null)
      setBatchDeleteConfirmIds(null)
      setSelectedIds([])
      setBatchNotice(`已将 ${targetIds.length} 条记录移入「已删除」回收站`)
    } catch (error) {
      setLoadProblem(error.message)
    } finally {
      setBatchBusy(false)
    }
  }

  async function handleBatchRestore() {
    if (batchBusy || !effectiveSelectedIds.length) return
    const targetIds = [...effectiveSelectedIds]
    setBatchBusy(true)
    setLoadProblem('')
    try {
      await postAction('topics.delete', { ids: targetIds, restore: true })
      setSelectedIds([])
      setBatchNotice(`已从回收站恢复 ${targetIds.length} 条记录`)
    } catch (error) {
      setLoadProblem(error.message)
    } finally {
      setBatchBusy(false)
    }
  }

  const playingItem = allItems.find(item => item.id === playingId) || null
  const selected = allItems.find(item => item.id === selectedId) || null
  const liveMeeting = meetingState?.activeMeeting?.status === 'live' ? meetingState.activeMeeting : null

  // 选题会进行中且本人是当前投屏人时，点开视频播放或选题详情自动记入会议时间轴
  useEffect(() => {
    if (!playingItem || !meetingState) return
    void meetingState.focusTopic(playingItem, 'play')
  }, [playingItem?.id, liveMeeting?.id, liveMeeting?.presenterId])

  useEffect(() => {
    if (!selected || !meetingState) return
    void meetingState.focusTopic(selected, 'detail')
  }, [selected?.id, liveMeeting?.id, liveMeeting?.presenterId])

  // 接收会议纪要回填后的最新选题快照
  useEffect(() => {
    if (!meetingState?.lastAppliedTopics) return
    setLibrary(cur => mergeTopicsLibrarySnapshot(cur, meetingState.lastAppliedTopics))
  }, [meetingState?.lastAppliedTopics])

  // 从选题会记录弹窗跳转查看某条选题详情或直接发起定题立项
  useEffect(() => {
    const targetId = meetingState?.pendingOpenTopicId
    if (!targetId || !allItems.length) return
    const hit = allItems.find(row => row.id === targetId)
    meetingState.consumePendingOpenTopic()
    if (hit) openDetailModal(hit, false)
  }, [meetingState?.pendingOpenTopicId, allItems])

  useEffect(() => {
    const req = meetingState?.pendingPromote
    if (!req?.topicId || !allItems.length) return
    const hit = allItems.find(row => row.id === req.topicId)
    meetingState.consumePendingPromote()
    if (hit) openPromoteModal(hit, null, req.meetingNote)
  }, [meetingState?.pendingPromote, allItems])
  const activeItemById = useMemo(() => {
    const map = new Map()
    for (const it of activeItems) {
      if (it?.id) map.set(it.id, it)
    }
    return map
  }, [activeItems])

  const weeklySummaries = useMemo(
    () => (Array.isArray(library?.weeklySummaries) ? library.weeklySummaries.filter(Boolean) : []),
    [library?.weeklySummaries],
  )
  const targetBriefWeek = (periodMode === 'week' && selectedWeek !== 'all') ? selectedWeek : currentWeek
  const activeWeeklyBrief = useMemo(() => {
    if (periodMode === 'favorites' || periodMode === 'deleted') return null
    if (periodMode === 'week' && selectedWeek !== 'all') {
      return weeklySummaries.find(s => s.weekStart === selectedWeek) || null
    }
    return weeklySummaries[0] || null
  }, [weeklySummaries, periodMode, selectedWeek])

  const totalActiveRefCount = useMemo(
    () => activeItems.filter(it => it.category !== '选题').length,
    [activeItems],
  )
  const targetWeekRefCount = useMemo(
    () => activeItems.filter(it => it.category !== '选题' && itemActiveWeeks(it).includes(targetBriefWeek)).length,
    [activeItems, targetBriefWeek],
  )

  function clearBriefCollapseOverride(summaryId) {
    if (!summaryId) return
    setBriefCollapseOverrides(cur => {
      const pKey = `${summaryId}:pending`
      const dKey = `${summaryId}:done`
      if (!(pKey in cur) && !(dKey in cur)) return cur
      const next = { ...cur }
      delete next[pKey]
      delete next[dKey]
      return next
    })
  }

  function openLinkedRefPlayer(refCard, parentTopic = null) {
    if (!refCard?.id) return
    setPlayingParentTopicId(parentTopic?.id || null)
    setPlayingId(refCard.id)
  }

  async function triggerGenerateWeeklyBrief(opts = {}) {
    if (summaryGenerating) return
    setSummaryGenerating(true)
    setLoadProblem('')
    try {
      const targetWk = opts.weekStart || targetBriefWeek
      const useRecentFallback = opts.fallbackRecentWhenEmpty ?? (targetWeekRefCount === 0 && totalActiveRefCount > 0)
      const res = await postAction('topics.generateWeeklySummary', {
        weekStart: targetWk,
        ...(useRecentFallback ? { fallbackRecentWhenEmpty: true } : {}),
      })
      clearBriefCollapseOverride(res.summary?.id || activeWeeklyBrief?.id)
      setShowDismissedProposals(false)
      setNotice(`已生成 ${res.summary?.weekLabel || topicWeekLabel(targetWk)} 选题简报（共 ${res.summary?.proposals?.length || 0} 个候选提案）`)
    } catch (err) {
      setLoadProblem(err.message)
    } finally {
      setSummaryGenerating(false)
    }
  }

  function markProposalBusy(propId, active) {
    if (!propId) return
    if (active) proposalBusyRef.current.add(propId)
    else proposalBusyRef.current.delete(propId)
    setProposalBusyIds(new Set(proposalBusyRef.current))
  }

  async function handleQuickAdoptProposal(summaryObj, prop, overrides = null) {
    if (!summaryObj?.id || !prop?.id || proposalBusyRef.current.has(prop.id)) return false
    markProposalBusy(prop.id, true)
    setLoadProblem('')
    setAdoptEditError('')
    try {
      const res = await postAction('topics.adoptSummaryProposal', {
        summaryId: summaryObj.id,
        proposalId: prop.id,
        ...(overrides || {}),
      })
      clearBriefCollapseOverride(summaryObj.id)
      setNotice(
        res.alreadyAdopted
          ? `该提案已在「选题库」中：「${res.topic?.title || prop.title}」`
          : `已采纳进正式选题库：「${res.topic?.title || overrides?.title || prop.title}」`
      )
      return true
    } catch (err) {
      if (overrides) setAdoptEditError(err.message)
      else setLoadProblem(err.message)
      return false
    } finally {
      markProposalBusy(prop.id, false)
    }
  }

  async function handleToggleDismissProposal(summaryObj, prop, restore = false) {
    if (!summaryObj?.id || !prop?.id || proposalBusyRef.current.has(prop.id)) return
    markProposalBusy(prop.id, true)
    setLoadProblem('')
    try {
      await postAction('topics.dismissSummaryProposal', {
        summaryId: summaryObj.id,
        proposalId: prop.id,
        restore,
      })
      clearBriefCollapseOverride(summaryObj.id)
    } catch (err) {
      setLoadProblem(err.message)
    } finally {
      markProposalBusy(prop.id, false)
    }
  }

  // 收集表单校验
  const extractedUrlInfo = useMemo(() => extractVideoShare(url), [url])
  const hasTypedUnrecognizedLink = Boolean(url.trim() && !extractedUrlInfo.url)
  const descIssue = draftCategory === '选题' ? topicDescriptionIssue(topicDesc, url, title) : ''
  const reasonIssue = draftCategory === '参考'
    ? topicReasonIssue(reason, url, title)
    : (reason.trim() ? topicReasonIssue(reason, url, title) : '')
  const canSubmitCollect = draftCategory === '选题'
    ? Boolean((extractedUrlInfo.url || (!url.trim() && title.trim())) && !descIssue && !reasonIssue)
    : Boolean(extractedUrlInfo.url && !reasonIssue)

  function focusNextField(event) {
    if (!isPlainEnter(event)) return
    event.preventDefault()
    if (draftCategory === '选题') descInput.current?.focus()
    else reasonInput.current?.focus()
  }

  function startNewTopicForm() {
    setDraftCategory('选题')
    setCollectOpen(true)
    setCollectProblem('')
    requestAnimationFrame(() => (url.trim() ? descInput.current : titleInput.current)?.focus())
  }

  function startNewReferenceForm() {
    setDraftCategory('参考')
    setCollectOpen(true)
    setCollectProblem('')
    requestAnimationFrame(() => urlInput.current?.focus())
  }

  async function collect(event) {
    event.preventDefault()
    if (busy || !collectOpen || !canSubmitCollect || hasTypedUnrecognizedLink) return
    setBusy(true)
    setCollectProblem('')
    setNotice('')
    try {
      const payload = {
        url: extractedUrlInfo.url ? url : '',
        title,
        tags: normalizeTopicTags(tagsInput),
        ...(draftCategory === '选题' ? {
          description: topicDesc.trim(),
          angle: angleInput,
          ...(reason.trim() ? { recommendation: reason.trim() } : {}),
        } : {
          recommendation: reason.trim(),
        }),
        category: draftCategory,
        upsertOwnRecommendation: true,
      }
      const result = await postAction('topics.add', payload)
      setCollectOpen(false)
      setUrl('')
      setTitle('')
      setTagsInput('')
      setAngleInput('')
      setTopicDesc('')
      setReason('')
      setAgentResult(null)

      const collected = result.items.find(item => item.id === result.collectedId)
      if (collected?.parseStatus === 'parsing') {
        pendingOwnWatchRef.current.add(collected.id)
      }
      if (collected && instagramCode(collected.url) && window.webkit?.messageHandlers?.instagramPost &&
          (!collected.publishedAt || !collected.hasThumb)) {
        void enrichItem(collected, { silent: true }).catch(() => {})
      }

      if (result.keptReferenceCategory) {
        setPartitionPref('参考')
        setNotice('该链接已在「参考库」中，已更新你的推荐理由；如需立为正式选题，请点击卡片上的「转为选题」并填写选题描述')
      } else {
        if (collected) setPartitionPref(collected.category)
        if (periodMode === 'deleted') setPeriodMode('week')
        setNotice(
          result.restored
            ? '已从回收站恢复该记录并更新理由'
            : result.duplicate
              ? `已更新推荐理由，本周周表（${topicWeekLabel(currentWeek)}）可直接查看`
              : `已加入${draftCategory === '选题' ? '选题库' : '参考库'} · 本周（${topicWeekLabel(currentWeek)}）`
        )
      }
    } catch (error) {
      setCollectProblem(error.message)
    } finally {
      setBusy(false)
    }
  }

  function openDetailModal(itemOrId, startInEdit = false, returnToTopicId = null) {
    const target = typeof itemOrId === 'object'
      ? itemOrId
      : allItems.find(row => row.id === itemOrId)
    if (!target) return
    setSelectedId(target.id)
    setDetailReturnTopicId(returnToTopicId || null)
    setSupplementErr('')
    setEditError('')
    setDetailSaveNotice('')
    if (startInEdit && !target.deletedAt) {
      setEditItem(topicEditDraft(target, user))
      setDetailEditMode(true)
    } else {
      setEditItem(null)
      setDetailEditMode(false)
    }
  }

  function closeDetailModal() {
    if (editBusy) return
    setSelectedId(null)
    setDetailReturnTopicId(null)
    setDetailEditMode(false)
    setEditItem(null)
    setEditError('')
    setDetailSaveNotice('')
    setSupplementErr('')
  }

  function toggleFavorite(item, event) {
    event?.stopPropagation()
    if (!item?.id || !user) return
    const latestItem = allItems.find(row => row.id === item.id) || item
    const prevFavorites = Array.isArray(latestItem.favorites) ? [...latestItem.favorites] : []
    const hadFavoriteIds = Array.isArray(latestItem.favoriteIds)
    const prevFavoriteIds = hadFavoriteIds ? [...latestItem.favoriteIds] : undefined
    const optimistic = computeToggledTopicFavorites(latestItem, user)

    // 0ms 乐观更新本地收藏态与「我的收藏库」计数，确保点击瞬间即有明确视觉反馈
    setLibrary(current => {
      if (!current || !Array.isArray(current.items)) return current
      return {
        ...current,
        items: current.items.map(row => {
          if (!row || row.id !== item.id) return row
          const nextRow = { ...row, favorites: optimistic.favorites }
          if (optimistic.favoriteIds !== undefined) nextRow.favoriteIds = optimistic.favoriteIds
          else delete nextRow.favoriteIds
          return nextRow
        }),
      }
    })

    const prevChain = favInflightChainsRef.current.get(item.id) || Promise.resolve()
    const nextChain = prevChain
      .catch(() => {})
      .then(async () => {
        const curRevBefore = Number(revTrackerRef.current.revision) || 0
        const res = await postAction('topics.favorite', {
          id: item.id,
          favorited: optimistic.favorited,
          compact: true,
        })
        if (Number.isFinite(res?.revision) && curRevBefore > 0 && res.revision > curRevBefore + 1) {
          void refresh()
        }
      })
      .catch(error => {
        setLibrary(current => {
          if (!current || !Array.isArray(current.items)) return current
          return {
            ...current,
            items: current.items.map(row => {
              if (!row || row.id !== item.id) return row
              const reverted = { ...row, favorites: prevFavorites }
              if (hadFavoriteIds) reverted.favoriteIds = prevFavoriteIds
              else delete reverted.favoriteIds
              return reverted
            }),
          }
        })
        setLoadProblem(error.message)
      })
      .finally(() => {
        if (favInflightChainsRef.current.get(item.id) === nextChain) {
          favInflightChainsRef.current.delete(item.id)
        }
      })
    favInflightChainsRef.current.set(item.id, nextChain)
  }

  async function toggleDelete(item, restore = false, event) {
    event?.stopPropagation()
    if (!restore && !await ask({
      title: '移入回收站？',
      description: `「${resolveDisplayTopicTitle(item) || '这条记录'}」将移入「已删除」，团队成员可随时恢复。`,
      action: '移入回收站', destructive: true,
    })) return
    try {
      await postAction('topics.delete', { id: item.id, restore })
      if (!restore) {
        if (selectedId === item.id) closeDetailModal()
        if (playingId === item.id) setPlayingId(null)
      }
    } catch (error) {
      setLoadProblem(error.message)
    }
  }

  function toggleExpandSummary(id, event) {
    event?.stopPropagation()
    setExpandedSummaryIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  // 打开「从参考视频转为正式选题」弹窗（D5 必填选题描述）
  function openConvertModal(item, event) {
    event?.stopPropagation()
    const manualRec = (item.recommendations || []).find(r => !isSystemTopicSourceType(r.sourceType) && !isGenericSystemRecommendationText(r.text, item))?.text
      || (item.recommendations || []).find(r => !isSystemTopicSourceType(r.sourceType))?.text
      || ''
    const cleanWhyGood = sanitizeTopicWording(item.whyItsGood || '')
    const cleanSuggestion = sanitizeTopicWording(item.teamTopicSuggestion || '')
    const cleanManualRec = sanitizeTopicWording(manualRec)
    const hintParts = [
      cleanWhyGood ? `可借鉴点：${cleanWhyGood}` : '',
      cleanSuggestion ? `历史选题建议：${cleanSuggestion}` : '',
      cleanManualRec && cleanManualRec !== cleanWhyGood ? `推荐理由：${cleanManualRec}` : '',
    ].filter(Boolean)
    const mergedTags = [...new Set([...(item.tags || []), ...(item.toolsMentioned || [])])].slice(0, 10)
    setConvertError('')
    setConvertDraft({
      id: item.id,
      url: item.url || '',
      itemRevision: item.itemRevision || 1,
      title: resolveDisplayTopicTitle(item) || item.title || '',
      description: item.description || '',
      angle: item.angle || '',
      tagsText: mergedTags.join('、'),
      hintReason: hintParts.join('\n'),
    })
  }

  const convertDescIssue = convertDraft
    ? topicDescriptionIssue(convertDraft.description, convertDraft.url, convertDraft.title)
    : ''

  async function submitConvert(event) {
    event.preventDefault()
    if (!convertDraft || convertBusy || convertDescIssue) return
    setConvertBusy(true)
    setConvertError('')
    try {
      await postAction('topics.update', {
        id: convertDraft.id,
        expectedItemRevision: convertDraft.itemRevision,
        category: '选题',
        title: convertDraft.title,
        description: convertDraft.description.trim(),
        angle: convertDraft.angle,
        tags: normalizeTopicTags(convertDraft.tagsText),
      })
      setConvertDraft(null)
      setPartitionPref('选题')
      setNotice(`已转为正式选题「${convertDraft.title || '新选题'}」，可在「选题库」推进上会与立项`)
    } catch (error) {
      if (error.status === 409) void refresh()
      setConvertError(error.message)
    } finally {
      setConvertBusy(false)
    }
  }

  // 编辑弹窗校验与保存
  const editReasonIssue = editItem && editItem.recommendation !== undefined && editItem.recommendation !== editItem.original.recommendation
    ? topicReasonIssue(editItem.recommendation, editItem.url || '', editItem.title)
    : ''
  const editDescIssue = editItem && editItem.category === '选题'
    ? topicDescriptionIssue(editItem.description, editItem.url || '', editItem.title)
    : ''
  const editTitleIssue = editItem && !editItem.url && !editItem.title.trim()
    ? '无外链的原创选题必须填写标题'
    : ''

  async function submitEdit(event) {
    event.preventDefault()
    if (!editItem || editBusy || editReasonIssue || editDescIssue || editTitleIssue) return
    setEditBusy(true)
    setEditError('')
    try {
      const input = topicEditChanges(editItem)
      if (editItem.category === '选题' && input.category === '选题' && input.description === undefined) {
        input.description = editItem.description.trim()
      }
      if (Object.keys(input).length > 1) {
        await postAction('topics.update', { ...input, expectedItemRevision: editItem.itemRevision })
      }
      setDetailEditMode(false)
      setEditItem(null)
      setDetailSaveNotice('修改已保存')
    } catch (error) {
      if (error.status === 409) {
        await refresh()
      }
      setEditError(error.message)
    } finally {
      setEditBusy(false)
    }
  }

  // 打开「定题立项」弹窗（D6 支持关联多个项目）
  function openPromoteModal(item, event, overrideMeetingNote = undefined) {
    event?.stopPropagation()
    const alreadyPromoted = linkedPromotedProjects(item, projects)
    const suffix = alreadyPromoted.length > 0 ? `（第 ${alreadyPromoted.length + 1} 期）` : ''
    const displayTitle = resolveDisplayTopicTitle(item)
    const baseName = (displayTitle || item.description?.slice(0, 28) || item.recommendations?.[0]?.text?.slice(0, 28) || '新定题项目') + suffix
    setPromoteError('')
    setPromoteDraft({
      topicId: item.id,
      topicTitle: displayTitle || '当前选题',
      allowMultiple: alreadyPromoted.length > 0,
      promoteKey: typeof crypto?.randomUUID === 'function' ? crypto.randomUUID() : `pk-${Date.now()}-${Math.random()}`,
      existingProjectId: '',
      name: baseName,
      month: todayDate().slice(0, 7),
      category: categories[0],
      categories: [categories[0]],
      platforms: ['全平台'],
      ownerId: user?.id || '',
      ownerIds: user?.id ? [user.id] : [],
      reviewerId: '',
      end: '',
      endPeriod: 'pm',
      meetingNote: overrideMeetingNote !== undefined ? overrideMeetingNote : (item.meetingNote || ''),
    })
  }

  async function submitPromote(event) {
    event.preventDefault()
    if (!promoteDraft || busy) return
    if (!promoteDraft.existingProjectId && (!promoteDraft.categories || !promoteDraft.categories.length)) {
      setPromoteError('请至少选择一个项目类型')
      return
    }
    setBusy(true)
    setPromoteError('')
    try {
      const response = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'topic.promote',
          input: { ...promoteDraft, requireCategories: !promoteDraft.existingProjectId },
        }),
      })
      const res = await response.json()
      if (response.status === 401) {
        await refreshAuth()
        throw new Error('登录状态已过期，请重新登录后再试')
      }
      if (!response.ok) throw new Error(res.error || '定题立项失败')
      if (res.topics) {
        setLibrary(cur => mergeTopicsLibrarySnapshot(cur, res.topics))
      }
      if (res.workspace) onWorkspaceUpdated?.(res.workspace)
      setPromoteDraft(null)
      setPartitionPref('选题')
      setNotice(
        res.created
          ? (res.project.end ? `已定题立项「${res.project.name}」并同步排期` : `已定题立项「${res.project.name}」（待定具体发布日）`)
          : `已关联项目「${res.project.name}」并同步选题资料`
      )
    } catch (err) {
      setPromoteError(err.message)
    } finally {
      setBusy(false)
    }
  }

  const favTargetLabel = selectedMember === 'team' ? '全队标星收藏' : selectedMember === 'all' ? '我的收藏' : `${selectedMember} 的收藏`
  const currentPeriodSummary = periodMode === 'favorites'
    ? favTargetLabel
    : periodMode === 'deleted'
      ? '已删除回收站'
      : periodMode === 'month'
        ? (selectedMonth === 'all' ? '全部月份' : selectedMonth)
        : (selectedWeek === 'all' ? '全部周表' : topicWeekLabel(selectedWeek))

  function handleTagClick(tag, mode = 'query') {
    if (agentResult) setAgentResult(null)
    if (mode === 'typeTag') {
      const normalized = normalizeTopicTypeTag(tag)
      setTypeTagFilter(cur => normalizeTopicTypeTag(cur) === normalized ? '' : normalized)
    } else {
      setQuery(tag)
    }
  }

  function renderPromotedProjectsBox(targetItem, dark = false) {
    if (targetItem.deletedAt) return null
    return <div className={'topic-promoted-box' + (dark ? ' is-dark' : '')}>
      <div className="topic-promoted-head">
        <strong>{targetItem.category === '参考' ? '参考素材操作' : '选题定题操作'}</strong>
        <div className="topic-promoted-btns">
          {targetItem.category === '参考' ? (
            <Button type="button" size="xs" variant="outline" onClick={e => openConvertModal(targetItem, e)}>
              <Lightbulb size={12}/>转为正式选题
            </Button>
          ) : (
            <Button type="button" size="xs" disabled={busy} onClick={e => openPromoteModal(targetItem, e)}>
              <FolderPlus size={12}/>定题立项进入排期
            </Button>
          )}
        </div>
      </div>
    </div>
  }

  return <section className="topic-workspace">
    {meetingState && <TopicMeetingMobileBanner user={user} meetingState={meetingState}/>}
    {/* D1/D5：严格拆分为完全独立的「选题库」与「参考视频库」两大分区，不混排展示，也不挂关联项目框 */}
    <div className="topic-library-tabs" role="tablist" aria-label="选题中台分区">
      <button type="button" role="tab" className="topic-library-tab"
        aria-selected={activePartition === '选题'}
        onClick={() => { setAgentResult(null); setPartitionPref('选题'); if (!url && !title) setDraftCategory('选题') }}>
        <span className="topic-library-tab-icon is-topic"><Lightbulb size={17}/></span>
        <span className="topic-library-tab-body">
          <strong>选题库 <em>{totalTopicsCount}</em></strong>
          <small>手动提交 · 必填选题描述 · 选题会讨论与立项</small>
        </span>
      </button>
      <button type="button" role="tab" className="topic-library-tab"
        aria-selected={activePartition === '参考'}
        onClick={() => { setAgentResult(null); setPartitionPref('参考'); if (!url && !title) setDraftCategory('参考') }}>
        <span className="topic-library-tab-icon is-ref"><Film size={17}/></span>
        <span className="topic-library-tab-body">
          <strong>参考库 <em>{totalRefsCount}</em></strong>
          <small>日常视频与图文灵感 · AI 自动抓取与收藏夹默认归入</small>
        </span>
      </button>
    </div>

    <Card className="topic-collector panel">
      <form onSubmit={collect} className="topic-collect-form" aria-label="收集灵感或提交选题">
        <div className="topic-quick-add">
          <label className="topic-url-field">
            <Link2 size={16}/>
            <input ref={urlInput} type="text" aria-label="视频链接或分享口令"
              placeholder={draftCategory === '选题' ? '粘贴参考链接（可选），或留空直接新建原创选题' : '粘贴视频 / 图文链接或带网址的分享文案'}
              maxLength={4000} disabled={busy} value={url}
              onFocus={() => setCollectOpen(true)} onKeyDown={focusNextField}
              onChange={event => {
                const val = event.target.value
                const prevExtracted = extractVideoShare(url).title
                const nextExtracted = extractVideoShare(val)
                if (!title || title === prevExtracted) setTitle(nextExtracted.title || '')
                setNotice('')
                setCollectProblem('')
                setUrl(val)
                setCollectOpen(true)
                if (event.nativeEvent?.inputType === 'insertFromPaste' && nextExtracted.url) {
                  requestAnimationFrame(() => (draftCategory === '选题' ? descInput.current : reasonInput.current)?.focus())
                }
              }}/>
          </label>
          <Button type="button" variant={collectOpen ? 'ghost' : 'default'} disabled={busy}
            aria-expanded={collectOpen} aria-controls="topic-entry"
            onClick={() => {
              const nextOpen = !collectOpen
              setCollectOpen(nextOpen)
              if (nextOpen) requestAnimationFrame(() => (draftCategory === '选题' && !url ? titleInput.current : urlInput.current)?.focus())
            }}>
            {collectOpen ? '收起' : <><Pencil size={15}/>{url || title || topicDesc || reason ? '继续填写' : (draftCategory === '选题' ? '填写选题描述' : '写推荐理由')}</>}
          </Button>
          <FavoriteSync user={user} library={library} refresh={refresh} showWeek={() => {
            setAgentResult(null)
            setPartitionPref('参考')
            setSourceChannel('')
            setHideOldSynced(false)
            setPeriodMode('week')
            setSelectedWeek(currentWeek)
            setSelectedMember('all')
            setQuery('')
            setPlatformFilter('')
          }}/>
          {canUserViewModule(user, 'monitor') && (
            <Tooltip label={`任务配置：${formatWeeklyHotSchedule(library?.weeklyHotConfig)}（前往运维配置）`}>
              <Button asChild variant="outline" size="icon" className="topic-ops-rule-link">
                <a href="#monitor" aria-label={`任务配置：${formatWeeklyHotSchedule(library?.weeklyHotConfig)}，前往运维配置`}>
                  <SlidersHorizontal size={16}/>
                </a>
              </Button>
            </Tooltip>
          )}
        </div>

        {hasTypedUnrecognizedLink && (
          <p className="topic-inline-warn" role="status">
            未识别到 http/https 网址：不含链接的纯口令无法解析，请粘贴带网址的分享文案（若为无外链原创选题，请清空链接框并在下方切换为「存入：选题库」）。
          </p>
        )}

        <fieldset id="topic-entry" className="topic-entry" hidden={!collectOpen} disabled={!collectOpen || busy}>
          <div className="topic-input-top">
            <Input ref={titleInput} className="topic-title-input" aria-label="标题"
              placeholder={draftCategory === '选题' && !url.trim() ? '原创选题标题（必填）' : '标题（可选，留空自动抓取原帖标题）'}
              required={draftCategory === '选题' && !url.trim()} maxLength={300}
              value={title} onKeyDown={focusNextField} onChange={event => setTitle(event.target.value)}/>
            <Input className="topic-title-input" aria-label="标签（可选）"
              placeholder="标签（用顿号或逗号分隔，如：实测、对比）" maxLength={200}
              value={tagsInput} onChange={event => setTagsInput(event.target.value)}/>
            <Select aria-label="入库目标" className="topic-category-input" value={draftCategory} onChange={event => setDraftCategory(event.target.value)}>
              <option value="参考">存入：参考库</option>
              <option value="选题">存入：选题库（需填描述）</option>
            </Select>
          </div>

          {draftCategory === '选题' ? <>
            <div className="topic-angle-row">
              <Input className="topic-title-input" aria-label="切入角度（可选）"
                placeholder="切入角度（可选，例如：直接拿真实工作流对比踩坑）" maxLength={300}
                value={angleInput} onChange={event => setAngleInput(event.target.value)}/>
            </div>
            <div className="topic-reason-row">
              <label className="topic-reason-field">
                <span>选题描述<small>必填 · 说明这期准备拍什么、核心看点与切入方向</small></span>
                <Textarea ref={descInput} aria-label="选题描述" rows={3} maxLength={3000} required
                  aria-describedby={topicDesc && descIssue ? 'topic-desc-issue' : undefined}
                  placeholder="必填：这期视频准备讲什么？开头怎么抓人、核心实测或演示哪些内容？"
                  value={topicDesc} onChange={event => setTopicDesc(event.target.value)}/>
                {topicDesc && descIssue && <small id="topic-desc-issue" className="is-issue" role="status">{descIssue}</small>}
              </label>
              <Button type="submit" disabled={busy || !canSubmitCollect || hasTypedUnrecognizedLink}>
                <Plus size={16}/>{busy ? '正在提交…' : '提交到选题库'}
              </Button>
            </div>
            {extractedUrlInfo.url && (
              <label className="topic-reason-field">
                <span>参考视频借鉴点<small>可选 · 单独记录这条参考链接哪点值得借鉴</small></span>
                <Textarea aria-label="参考借鉴点" rows={2} maxLength={2000}
                  placeholder="可选：原视频的节奏、视觉或案例有什么可借鉴之处？（不填则默认同步选题描述）"
                  value={reason} onChange={event => setReason(event.target.value)}/>
                {reason && reasonIssue && <small className="is-issue" role="status">{reasonIssue}</small>}
              </label>
            )}
          </> : (
            <div className="topic-reason-row">
              <label className="topic-reason-field">
                <span>推荐理由<small>必填</small></span>
                <Textarea ref={reasonInput} aria-label="推荐理由" rows={2} maxLength={2000} required
                  aria-describedby={reason && reasonIssue ? 'topic-reason-issue' : undefined}
                  placeholder="这条视频或图文哪一点值得借鉴？怎么用到我们的内容里？"
                  value={reason} onChange={event => setReason(event.target.value)}/>
                {reason && reasonIssue && <small id="topic-reason-issue" className="is-issue" role="status">{reasonIssue}</small>}
              </label>
              <Button type="submit" disabled={busy || !canSubmitCollect || hasTypedUnrecognizedLink}>
                <Plus size={16}/>{busy ? '正在收集…' : '添加到参考库'}
              </Button>
            </div>
          )}
          {collectProblem && <p className="form-error" role="alert">{collectProblem}</p>}
        </fieldset>

        {(notice || externalLibrary?.startsWith('https://')) && <div className="topic-collect-foot">
          {notice && <span className="topic-notice-inline" role="status"><Check size={14}/>{notice}</span>}
          {externalLibrary?.startsWith('https://') && <a href={externalLibrary} target="_blank" rel="noopener noreferrer">原团队选题库<ArrowUpRight size={14}/></a>}
        </div>}
      </form>
    </Card>

    {loadProblem && <div className="topic-error" role="alert">{loadProblem}<Button size="sm" variant="outline" onClick={() => void refresh()}>重新读取</Button></div>}

    <div className={agentResult ? 'topic-agent-board' : 'topic-board-layout'}>
      {!agentResult && <Card className={'topic-period-nav panel' + (mobilePeriodOpen ? ' is-mobile-open' : '')}>
        <button type="button" className="topic-period-mobile-toggle" aria-expanded={mobilePeriodOpen} onClick={() => setMobilePeriodOpen(v => !v)}>
          <span><CalendarDays size={14}/>时间与收藏筛选：<strong>{currentPeriodSummary}</strong></span>
          <ChevronDown size={15}/>
        </button>
        <div className="topic-period-body">
          <div className="topic-period-modes" role="tablist" aria-label="时间归档方式">
            <button type="button" role="tab" aria-selected={periodMode === 'week'} onClick={() => setPeriodMode('week')}>按周表</button>
            <button type="button" role="tab" aria-selected={periodMode === 'month'} onClick={() => setPeriodMode('month')}>按月份</button>
          </div>

          {periodMode === 'week' ? <div className="topic-period-list">
            <button type="button" className="topic-period-item" aria-pressed={selectedWeek === 'all'} onClick={() => setSelectedWeek('all')}>
              <span>全部周表</span><small>{sidebarTotalActiveCount}</small>
            </button>
            {weeksList.map(week => <button key={week} type="button" className="topic-period-item" aria-pressed={selectedWeek === week} onClick={() => setSelectedWeek(week)}>
              <span className="topic-period-item-main">
                <CalendarDays size={13}/>
                <span className="topic-period-item-label">{topicWeekLabel(week)}</span>
                {week === currentWeek && <em>本周</em>}
              </span>
              <small>{weekCounts.get(week) || 0}</small>
            </button>)}
          </div> : periodMode === 'month' ? <div className="topic-period-list">
            <button type="button" className="topic-period-item" aria-pressed={selectedMonth === 'all'} onClick={() => setSelectedMonth('all')}>
              <span>全部月份</span><small>{sidebarTotalActiveCount}</small>
            </button>
            {monthsList.map(m => <button key={m} type="button" className="topic-period-item" aria-pressed={selectedMonth === m} onClick={() => setSelectedMonth(m)}>
              <span>{m}</span><small>{monthCounts.get(m) || 0}</small>
            </button>)}
          </div> : null}

          <div className="topic-period-extra">
            <button type="button" className="topic-period-item" aria-pressed={periodMode === 'favorites'} onClick={() => setPeriodMode('favorites')}>
              <span><Star size={13}/>{periodMode === 'favorites' ? favTargetLabel : '我的收藏库'}</span>
              <small>{activeItems.filter(i => (!activePartition || i.category === activePartition) && isTopicFavorited(i, user)).length}</small>
            </button>
            <button type="button" className="topic-period-item" aria-pressed={periodMode === 'deleted'} onClick={() => setPeriodMode('deleted')}>
              <span><Trash2 size={13}/>已删除</span>
              <small>{deletedItems.filter(i => (!activePartition || i.category === activePartition) && matchesTopicMember(i, selectedMember, members)).length}</small>
            </button>
          </div>
        </div>
      </Card>}

      <div className="topic-board-main">
        {!agentResult && periodMode !== 'favorites' && periodMode !== 'deleted' && (() => {
          if (!activeWeeklyBrief) {
            const latestExistingBrief = weeklySummaries[0] || null
            const isCurrentTargetWeek = targetBriefWeek === currentWeek
            const briefHeading = isCurrentTargetWeek ? '本周选题总结简报' : `${topicWeekLabel(targetBriefWeek)} 选题总结简报`
            const emptyMetaText = targetWeekRefCount > 0
              ? `${topicWeekLabel(targetBriefWeek)} 参考库已积累 ${targetWeekRefCount} 条素材，可自动组合参考并排重生成候选选题提案`
              : totalActiveRefCount > 0
                ? (isCurrentTargetWeek
                  ? `本周暂未新增参考（参考库共 ${totalActiveRefCount} 条素材），可按近期参考汇总生成候选选题提案`
                  : `该周暂无新增参考，可按近期参考库（共 ${totalActiveRefCount} 条）汇总生成候选选题提案`)
                : '参考库收录素材后，可在此一键组合多条参考并排重生成本周候选选题提案'
            return (
              <Card className="weekly-brief-card is-empty-prompt panel">
                <div className="weekly-brief-bar">
                  <div className="weekly-brief-bar-title">
                    <span className="weekly-brief-icon"><Sparkles size={15}/></span>
                    <strong>{briefHeading}</strong>
                    <span className="weekly-brief-meta">{emptyMetaText}</span>
                  </div>
                  <div className="weekly-brief-bar-actions">
                    {latestExistingBrief && latestExistingBrief.weekStart !== targetBriefWeek && (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => {
                          setPeriodMode('week')
                          setSelectedWeek(latestExistingBrief.weekStart)
                        }}
                      >
                        查看上期简报
                      </Button>
                    )}
                    {totalActiveRefCount > 0 ? (
                      <Button
                        type="button"
                        size="xs"
                        disabled={summaryGenerating}
                        onClick={() => void triggerGenerateWeeklyBrief({
                          weekStart: isCurrentTargetWeek ? currentWeek : targetBriefWeek,
                          fallbackRecentWhenEmpty: targetWeekRefCount === 0,
                        })}
                      >
                        <Sparkles size={12}/>
                        {summaryGenerating ? '分析总结中…' : (targetWeekRefCount > 0 ? '立即生成选题简报' : '按近期参考生成简报')}
                      </Button>
                    ) : canUserViewModule(user, 'monitor') ? (
                      <Button type="button" size="xs" variant="outline" onClick={() => { window.location.hash = '#monitor' }}>
                        前往运维配置抓取
                      </Button>
                    ) : (
                      <Button type="button" size="xs" variant="outline" disabled>
                        待收录参考素材
                      </Button>
                    )}
                  </div>
                </div>
              </Card>
            )
          }

          const allProps = Array.isArray(activeWeeklyBrief.proposals) ? activeWeeklyBrief.proposals : []
          const activeProps = allProps.filter(p => !p.dismissedAt)
          const dismissedProps = allProps.filter(p => Boolean(p.dismissedAt))
          const adoptedCount = allProps.filter(p => p.adoptedTopicId && activeItemById.has(p.adoptedTopicId)).length
          const pendingCount = activeProps.filter(p => !(p.adoptedTopicId && activeItemById.has(p.adoptedTopicId))).length
          const hasPendingProposals = pendingCount > 0
          const briefAutoKey = `${activeWeeklyBrief.id}:${hasPendingProposals ? 'pending' : 'done'}`
          const briefCollapsed = briefCollapseOverrides[briefAutoKey] ?? !hasPendingProposals

          return (
            <Card className={'weekly-brief-card panel' + (briefCollapsed ? ' is-collapsed' : '')}>
              <div className="weekly-brief-bar">
                <button
                  type="button"
                  className="weekly-brief-toggle-head"
                  aria-expanded={!briefCollapsed}
                  onClick={() => setBriefCollapseOverrides(cur => ({
                    ...cur,
                    [briefAutoKey]: !briefCollapsed,
                  }))}
                >
                  <span className="weekly-brief-icon"><Sparkles size={15}/></span>
                  <strong>{activeWeeklyBrief.weekStart === currentWeek ? '本周选题总结简报' : '选题总结简报'} · {activeWeeklyBrief.weekLabel || topicWeekLabel(activeWeeklyBrief.weekStart)}</strong>
                  <span className={'weekly-brief-pill' + (!hasPendingProposals && allProps.length > 0 ? ' is-all-done' : '')}>
                    {hasPendingProposals
                      ? `分析 ${activeWeeklyBrief.analyzedRefCount || 0} 条参考 · 待处理 ${pendingCount} 题${adoptedCount > 0 ? ` · 已采纳 ${adoptedCount} 题` : ''}`
                      : allProps.length > 0
                        ? `全部已处理 · 已采纳 ${adoptedCount} 题${dismissedProps.length > 0 ? ` · 已忽略 ${dismissedProps.length} 题` : ''}`
                        : `分析 ${activeWeeklyBrief.analyzedRefCount || 0} 条参考 · 暂无待办提案`}
                  </span>
                  <ChevronDown size={15} className={'weekly-brief-chevron' + (briefCollapsed ? ' is-folded' : '')}/>
                </button>

                <div className="weekly-brief-bar-actions">
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={summaryGenerating}
                    onClick={() => void triggerGenerateWeeklyBrief()}
                  >
                    <RefreshCw size={12} className={summaryGenerating ? 'spin' : ''}/>
                    {summaryGenerating ? '重新总结中…' : '重新分析总结'}
                  </Button>
                </div>
              </div>

              {!briefCollapsed && (
                <div className="weekly-brief-body">
                  {activeWeeklyBrief.trendOverview && (
                    <div className="weekly-brief-trend">
                      <p>{sanitizeTopicWording(activeWeeklyBrief.trendOverview)}</p>
                      {Array.isArray(activeWeeklyBrief.hotKeywords) && activeWeeklyBrief.hotKeywords.length > 0 && (
                        <div className="weekly-brief-hot-tags">
                          <span>本期高频风向：</span>
                          {activeWeeklyBrief.hotKeywords.map(kw => (
                            <button key={kw} type="button" className="topic-keyword-chip is-clickable"
                              onClick={() => handleTagClick(kw, 'query')}>
                              #{kw}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {activeProps.length > 0 ? (
                    <div className="weekly-brief-proposals">
                      {activeProps.map(prop => {
                        const adoptedTopic = prop.adoptedTopicId ? activeItemById.get(prop.adoptedTopicId) : null
                        const isAdopted = Boolean(adoptedTopic)
                        return (
                          <div key={prop.id} className={'weekly-brief-proposal-card' + (isAdopted ? ' is-adopted' : '')}>
                            <div className="weekly-brief-prop-head">
                              <div className="weekly-brief-prop-badges">
                                {prop.track === 'deal_match' && prop.matchedDeal?.client ? (
                                  <span className="weekly-brief-track-badge is-deal">商单匹配 · {prop.matchedDeal.client}</span>
                                ) : (
                                  <span className="weekly-brief-track-badge">常规自媒体</span>
                                )}
                                {(prop.typeTags || []).map(t => (
                                  <button key={t} type="button" className="topic-type-chip is-clickable"
                                    onClick={() => handleTagClick(t, 'typeTag')}>{t}</button>
                                ))}
                                {isAdopted && (
                                  <span className="weekly-brief-adopted-chip"><Check size={11}/>已入选题库</span>
                                )}
                              </div>

                              <div className="weekly-brief-prop-btns">
                                {isAdopted ? (
                                  <Button type="button" size="xs" variant="outline"
                                    onClick={() => {
                                      setPartitionPref('选题')
                                      openDetailModal(adoptedTopic, false)
                                    }}>
                                    查看正式选题<ArrowRight size={12}/>
                                  </Button>
                                ) : (
                                  <>
                                    <Button type="button" size="xs" variant="ghost"
                                      disabled={proposalBusyIds.has(prop.id)}
                                      onClick={() => void handleToggleDismissProposal(activeWeeklyBrief, prop, false)}>
                                      暂不考虑
                                    </Button>
                                    <Button type="button" size="xs" variant="outline"
                                      disabled={proposalBusyIds.has(prop.id)}
                                      onClick={() => {
                                        setAdoptEditError('')
                                        setAdoptEditDraft({
                                          summary: activeWeeklyBrief,
                                          proposal: prop,
                                          title: prop.title || '',
                                          angle: prop.angle || '',
                                          description: prop.description || '',
                                          tagsText: (prop.tags || []).join('、'),
                                        })
                                      }}>
                                      <Pencil size={11}/>微调入库
                                    </Button>
                                    <Button type="button" size="xs"
                                      disabled={proposalBusyIds.has(prop.id)}
                                      onClick={() => void handleQuickAdoptProposal(activeWeeklyBrief, prop)}>
                                      <Check size={12}/>{proposalBusyIds.has(prop.id) ? '采纳中…' : '采纳进选题库'}
                                    </Button>
                                  </>
                                )}
                              </div>
                            </div>

                            <h4 className="weekly-brief-prop-title">{sanitizeTopicWording(prop.title)}</h4>
                            {prop.angle && (
                              <p className="weekly-brief-prop-angle"><strong>切入角度：</strong>{sanitizeTopicWording(prop.angle)}</p>
                            )}
                            <p className="weekly-brief-prop-desc">{sanitizeTopicWording(prop.description)}</p>

                            {Array.isArray(prop.references) && prop.references.length > 0 && (
                              <div className="weekly-brief-refs">
                                {prop.references.map(ref => {
                                  const refCard = activeItemById.get(ref.topicId)
                                  const refTitle = refCard
                                    ? (resolveDisplayTopicTitle(refCard) || refCard.title || '参考素材')
                                    : '查看关联参考'
                                  const refPlat = refCard ? sourceLabel(refCard.url, refCard) : ''
                                  return (
                                    <button
                                      key={ref.topicId}
                                      type="button"
                                      className="weekly-brief-ref-pill"
                                      disabled={!refCard}
                                      onClick={() => { if (refCard) openDetailModal(refCard, false) }}
                                      title={refCard ? '点击查看该条参考素材的完整拆解与原帖' : undefined}
                                    >
                                      <span className="weekly-brief-ref-role">{ref.role || '参考'}</span>
                                      <strong>{refPlat ? `${refPlat} · ` : ''}{refTitle}</strong>
                                      {ref.borrowPoint && (
                                        <span className="weekly-brief-ref-borrow">— {sanitizeTopicWording(ref.borrowPoint)}</span>
                                      )}
                                    </button>
                                  )
                                })}
                              </div>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  ) : (
                    <p className="weekly-brief-empty-note">当前简报中的候选提案已全部处理，可展开下方已忽略列表或点击右上角重新总结。</p>
                  )}

                  {dismissedProps.length > 0 && (
                    <div className="weekly-brief-dismissed-wrap">
                      <button type="button" className="weekly-brief-dismissed-toggle"
                        onClick={() => setShowDismissedProposals(v => !v)}>
                        {showDismissedProposals ? `收起暂不考虑的候选 (${dismissedProps.length})` : `查看暂不考虑的候选 (${dismissedProps.length})`}
                      </button>
                      {showDismissedProposals && (
                        <div className="weekly-brief-dismissed-list">
                          {dismissedProps.map(dp => (
                            <div key={dp.id} className="weekly-brief-dismissed-row">
                              <span>{sanitizeTopicWording(dp.title)}</span>
                              <Button type="button" size="xs" variant="ghost"
                                disabled={proposalBusyIds.has(dp.id)}
                                onClick={() => void handleToggleDismissProposal(activeWeeklyBrief, dp, true)}>
                                <RotateCcw size={11}/>恢复候选
                              </Button>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </Card>
          )
        })()}

        {agentResult ? <div className="topic-agent-results" ref={resultHeader}>
          <div role="status">
            <strong><Search size={14}/> {activePartition === '选题' ? (agentResult.related ? '相关选题' : '选题库智能搜索结果') : (agentResult.related ? '相关参考内容' : '参考库智能搜索结果')} · {shown.length} 条</strong>
            <span title={agentResult.prompt}>{agentResult.prompt}</span>
          </div>
          <Button type="button" size="sm" variant="outline" onClick={() => setAgentResult(null)}><RotateCcw size={13}/>恢复原筛选</Button>
        </div> : <div className="topic-toolbar">
          <label className="vf-select topic-member-select" data-active={selectedMember !== 'all' || undefined}>
            <span className="vf-input topic-member-display">
              <Users size={14} aria-hidden="true"/>
              <span>{currentMember.label} · {activePartition === '选题' ? currentMember.topics : activePartition === '参考' ? currentMember.references : currentMember.total}</span>
            </span>
            <Picker value={selectedMember} onChange={event => setSelectedMember(event.target.value)} aria-label="按成员筛选">
              {memberOptions.map(option => <option key={option.name} value={option.name}>
                {option.label} · 选题 {option.topics} · 参考 {option.references}
              </option>)}
            </Picker>
            <ChevronDown size={14} aria-hidden="true"/>
          </label>

          {activePartition !== '参考' && (
            <Select aria-label="选题会结论筛选" className="topic-filter-select" data-active={Boolean(decisionFilter) || undefined} value={decisionFilter} onChange={e => setDecisionFilter(e.target.value)}>
              <option value="">全部会议结论</option>
              <option value="pending">待上会</option>
              {topicDecisions.map(d => <option key={d} value={d}>会议：{d}</option>)}
            </Select>
          )}

          {platformsList.length > 0 && (
            <Select aria-label="平台筛选" className="topic-filter-select" data-active={Boolean(effectivePlatformFilter) || undefined} value={effectivePlatformFilter} onChange={event => setPlatformFilter(event.target.value)}>
              <option value="">全部平台</option>
              {platformsList.map(p => <option key={p} value={p}>{p}</option>)}
            </Select>
          )}

          {activePartition !== '选题' && (
            <Select aria-label="入库来源筛选" className="topic-filter-select" data-active={Boolean(normalizedSourceChannel) || undefined} value={normalizedSourceChannel} onChange={event => setSourceChannel(event.target.value)}>
              <option value="">全部来源</option>
              {TOPIC_SOURCE_FILTER_OPTIONS.map(opt => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}（{sourceMethodCounts.get(opt.value) || 0}）
                </option>
              ))}
            </Select>
          )}

          <Select aria-label="排序方式" className="topic-filter-select topic-sort-select" value={sortBy} onChange={e => setSortBy(e.target.value)}>
            <option value="recent">按最新活跃</option>
            <option value="published">按原帖发布日</option>
            <option value="likes">按点赞从高到低</option>
            <option value="views">按播放从高到低</option>
            <option value="comments">按评论从高到低</option>
            <option value="recs">按推荐人数</option>
          </Select>

          <div className="topic-search">
            <Search size={15} aria-hidden="true"/>
            <Input
              aria-label="搜索灵感"
              placeholder={activePartition === '选题' ? '搜选题标题、选题描述、角度或成员…' : '搜标题、深度拆解、工具名（如 Seedance）、标签或作者…'}
              value={query}
              onChange={event => setQuery(event.target.value)}
            />
            {query && (
              <button type="button" className="icon-button small topic-search-clear" aria-label="清空搜索" onClick={() => setQuery('')}>
                <X size={14}/>
              </button>
            )}
          </div>
        </div>}

        {!agentResult && (hasAnyTypeTags || Boolean(effectiveTypeTagFilter) || partitionActiveItems.length > 0 || activePartition === '参考') && (
          <div className="topic-type-filter-bar" role="group" aria-label="按内容类型标签筛选">
            <div className="topic-type-pills-group">
              <button type="button" className={'topic-type-pill' + (!effectiveTypeTagFilter ? ' is-active' : '')}
                onClick={() => setTypeTagFilter('')}>
                全部类型
              </button>
              {TOPIC_TYPE_TAGS.map(tag => {
                const cnt = typeTagCounts.get(tag) || 0
                const active = effectiveTypeTagFilter === tag
                return <button key={tag} type="button"
                  className={'topic-type-pill' + (active ? ' is-active' : '')}
                  onClick={() => setTypeTagFilter(active ? '' : tag)}>
                  <span>{tag}</span>
                  {cnt > 0 && <small>{cnt}</small>}
                </button>
              })}
            </div>

            {activePartition === '参考' && periodMode !== 'deleted' && (
              <div
                className="topic-hide-old-sync"
                data-active={activeHideOldSynced || undefined}
                title="一键隐藏收藏夹同步进来的非当周发布老视频（已有成员手写推荐理由的仍保留），方便周四开会防刷屏"
              >
                <Switch
                  id="topic-hide-old-sync-switch"
                  checked={activeHideOldSynced}
                  onCheckedChange={checked => setHideOldSynced(Boolean(checked))}
                  label={`隐藏收藏夹老视频${oldAutoSyncedInScopeCount > 0 ? `（${oldAutoSyncedInScopeCount}）` : ''}`}
                />
              </div>
            )}
          </div>
        )}

        {!agentResult && appliedFilterChips.length > 0 && (
          <div className="topic-applied-filters" role="region" aria-label="已选筛选条件">
            <div className="topic-applied-chips">
              {appliedFilterChips.map(chip => (
                <button
                  key={chip.key}
                  type="button"
                  className="topic-applied-chip"
                  aria-label={`移除${chip.prefix}${chip.value}`}
                  onClick={chip.onRemove}
                >
                  <span>
                    {chip.prefix && <span className="topic-applied-prefix">{chip.prefix}</span>}
                    {chip.value}
                  </span>
                  <X size={13} aria-hidden="true"/>
                </button>
              ))}
              <button type="button" className="topic-applied-clear" onClick={clearAllFilters}>
                清空全部
              </button>
            </div>
          </div>
        )}

        {(shown.length > 0 || Boolean(batchNotice)) && (
          <div className="topic-batch-bar" data-has-selection={selectedCount > 0 || undefined}>
            <div className="topic-batch-left">
              {shown.length > 0 && (
                <>
                  <Checkbox
                    id="topic-select-all"
                    aria-label="全选当前列表"
                    disabled={batchBusy}
                    checked={allShownSelected ? true : (selectedCount > 0 ? 'indeterminate' : false)}
                    onCheckedChange={yes => {
                      setBatchNotice('')
                      setSelectedIds(yes ? shown.map(row => row.id) : [])
                    }}
                  />
                  <label htmlFor="topic-select-all" className="topic-select-all-label">全选当前列表</label>
                </>
              )}
              <span className="topic-batch-count" aria-live="polite">
                {selectedCount > 0
                  ? `已选 ${selectedCount} 条`
                  : shown.length > 0
                    ? (appliedFilterChips.length > 0 && shown.length !== partitionScoped.length
                      ? `筛选命中 ${shown.length} / 共 ${partitionScoped.length} 条`
                      : `共 ${shown.length} 条`)
                    : ''}
              </span>
              {selectedCount === 0 && batchNotice && (
                <small className="topic-batch-status" role="status"><Check size={12}/>{batchNotice}</small>
              )}
            </div>

            {selectedCount > 0 && (
              <div className="topic-batch-actions">
                {periodMode !== 'deleted' ? (
                  <>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={batchBusy}
                      onClick={() => void handleBatchFavorite()}
                    >
                      <Star size={13} fill={allSelectedFavorited ? 'currentColor' : 'none'}/>
                      {allSelectedFavorited ? '批量取消收藏' : '批量标星收藏'}
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      className="topic-batch-danger-btn"
                      disabled={batchBusy}
                      onClick={() => setBatchDeleteConfirmIds(effectiveSelectedIds)}
                    >
                      <Trash2 size={13}/>批量删除归档
                    </Button>
                  </>
                ) : (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={batchBusy}
                    onClick={() => void handleBatchRestore()}
                  >
                    <RotateCcw size={13}/>批量恢复
                  </Button>
                )}
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={batchBusy}
                  onClick={() => setSelectedIds([])}
                >
                  取消选择
                </Button>
              </div>
            )}
          </div>
        )}

        <div className="topic-feed">
          {visibleItems.map((item, idx) => {
            const isTopic = item.category === '选题'
            const isImageNote = item.mediaType === 'image'
            const isRepoNote = item.mediaType === 'repo' || isOpenSourceTopic(item)
            const isWeeklyHot = isWeeklyHotTopic(item)
            const isFav = isTopicFavorited(item, user)
            const cardMembers = topicMemberNames(item)
            const cardTypeTags = displayCardTypeTags(item.typeTags, effectiveTypeTagFilter)
            const manualRecEntry = (
              selectedMember !== 'all' &&
              selectedMember !== 'team' &&
              item.recommendations?.find(entry => !isSystemTopicSourceType(entry.sourceType) && entry.author === selectedMember && !isGenericSystemRecommendationText(entry.text, item))
            )
              || item.recommendations?.find(entry => !isSystemTopicSourceType(entry.sourceType) && !isGenericSystemRecommendationText(entry.text, item))
              || (selectedMember !== 'all' && selectedMember !== 'team' && item.recommendations?.find(entry => !isSystemTopicSourceType(entry.sourceType) && entry.author === selectedMember))
              || item.recommendations?.find(entry => !isSystemTopicSourceType(entry.sourceType))
            const matchedRec = manualRecEntry || item.recommendations?.[0]
            const likesText = item.likesLabel || formatLikes(item.likes)
            const hasPreview = Boolean(item.hasThumb || item.thumbnail || item.thumbUrl || item.thumbPreview)
            const linkedRefCards = Array.isArray(item.referenceTopicIds)
              ? item.referenceTopicIds.map(rid => activeItemById.get(rid)).filter(Boolean)
              : []
            const primaryRefPreviewOwner = (!hasPreview && linkedRefCards.length > 0)
              ? (linkedRefCards.find(rc => rc.hasThumb || rc.thumbnail || rc.thumbUrl || rc.thumbPreview) || null)
              : null
            const promotedList = linkedPromotedProjects(item, projects)
            const displayTitle = resolveDisplayTopicTitle(item)
            const aiSummary = resolveTopicAiSummary(item)
            const isSummaryExpanded = expandedSummaryIds.has(item.id)
            const recText = sanitizeTopicWording(isWeeklyHot ? (manualRecEntry?.text || '') : (matchedRec?.text || ''))
            const hasDistinctManualRec = Boolean(recText && !isGenericSystemRecommendationText(recText, item))
            const fallbackSummary = isTopic || aiSummary
              ? ''
              : (
                (hasDistinctManualRec && recText) ||
                cleanScrapedTitleNoise(item.sourceDescription || '') ||
                (!isGenericSystemRecommendationText(recText) ? recText : '') ||
                ''
              )

            const isCardChecked = selectedIdSet.has(item.id)
            const isCurrentlySpeaking = Boolean(liveMeeting && liveMeeting.currentTopicId === item.id)
            const canMarkSpeaking = Boolean(liveMeeting && liveMeeting.presenterId === user?.id && !isCurrentlySpeaking && !item.deletedAt)

            return <Card key={item.id} id={'topic-' + item.id} className={'topic-row panel' + (isCurrentlySpeaking ? ' is-meeting-speaking' : '')}
              data-selected={isCardChecked || undefined}
              onClick={() => {
                if (hasActiveTextSelection()) return
                openDetailModal(item, false)
              }}>
              <div className="topic-row-select" onClick={e => e.stopPropagation()}>
                <Checkbox
                  aria-label={`选择${displayTitle || item.title || '当前卡片'}`}
                  checked={isCardChecked}
                  disabled={batchBusy}
                  onCheckedChange={yes => toggleCardSelected(item.id, Boolean(yes))}
                />
              </div>
              <TopicThumbBox item={item} index={idx} isTopic={isTopic} isImageNote={isImageNote} isRepoNote={isRepoNote} hasPreview={hasPreview} previewOwner={primaryRefPreviewOwner}/>

              <div className="topic-row-main">
                <div className="topic-row-meta">
                  <MemberAvatarGroup
                    names={cardMembers.length ? cardMembers : ['未知']}
                    avatarClassName="topic-avatar"
                    className="topic-owner-chip"
                    titlePrefix="推荐人："
                  />
                  <span className="topic-platform-chip">{sourceLabel(item.url, item)}</span>
                  {item.sourceAuthor && <span className="topic-author-chip">@{String(item.sourceAuthor).replace(/^@+/, '')}</span>}
                  {likesText && <span className={'topic-stat-chip' + (isWeeklyHot || (item.likes >= 50000) ? ' is-hot-likes' : '')}>{isRepoNote ? <Star size={11}/> : <Heart size={11}/>}{likesText}</span>}
                  {cardTypeTags.map(t => (
                    <button key={t} type="button"
                      className={'topic-type-chip is-clickable' + (effectiveTypeTagFilter === t ? ' is-selected' : '')}
                      onClick={e => { e.stopPropagation(); handleTagClick(t, 'typeTag') }}>
                      {t}
                    </button>
                  ))}
                  {isCurrentlySpeaking && (
                    <span className="topic-live-speaking-chip" role="status"><i aria-hidden="true"/>正在讲</span>
                  )}
                  {item.meetingDecision && <span className={'topic-decision-chip' + (item.meetingDecision === '已定题' ? ' is-approved' : '')}>会议：{item.meetingDecision}</span>}
                  {(item.parseStatus === 'parsing' || enrichingId === item.id) && (
                    <span className="topic-parsing-chip"><RefreshCw size={11} className="spin"/>读取中…</span>
                  )}
                </div>

                {displayTitle && <h3 className="topic-row-title">{displayTitle}</h3>}

                {isTopic && item.description && (
                  <p className="topic-row-description is-clamped-2"><strong>选题描述：</strong>{sanitizeTopicWording(item.description)}</p>
                )}

                {isTopic && linkedRefCards.length > 0 && (
                  <div className="topic-linked-refs-block" onClick={e => e.stopPropagation()}>
                    <div className="topic-linked-refs-grid">
                      {linkedRefCards.map((rc, rIdx) => {
                        const note = Array.isArray(item.referenceNotes)
                          ? item.referenceNotes.find(n => n && n.topicId === rc.id)
                          : null
                        return (
                          <LinkedReferenceMiniCard
                            key={rc.id}
                            refCard={rc}
                            note={note}
                            index={rIdx}
                            onPlayThumb={targetRef => openLinkedRefPlayer(targetRef, item)}
                            onOpenDetail={targetRef => openDetailModal(targetRef, false)}
                          />
                        )
                      })}
                    </div>
                  </div>
                )}

                {aiSummary ? (
                  <div className="topic-row-breakdown">
                    <p className={isSummaryExpanded ? 'topic-row-long' : 'topic-row-long is-clamped'}>
                      {aiSummary}
                    </p>
                    {aiSummary.length > 115 && (
                      <button
                        type="button"
                        className="topic-expand-btn"
                        onClick={e => toggleExpandSummary(item.id, e)}
                      >
                        {isSummaryExpanded ? '收起总结' : '展开完整 AI 总结'}
                      </button>
                    )}
                    {isSummaryExpanded && item.whyItsGood && item.longDescription && (
                      <p className="topic-row-highlight"><strong>借鉴亮点：</strong>{sanitizeTopicWording(item.whyItsGood)}</p>
                    )}
                  </div>
                ) : fallbackSummary ? (
                  <p className="topic-row-summary">{fallbackSummary}</p>
                ) : null}

                {!isTopic && aiSummary && hasDistinctManualRec && (
                  <p className="topic-row-summary"><strong>团队推荐：</strong>{recText}</p>
                )}

                {promotedList.length > 0 && (
                  <div className="topic-card-projects" onClick={e => e.stopPropagation()}>
                    <span>已立项：</span>
                    {promotedList.map(proj => (
                      <a key={proj.id} href={'#studio/' + proj.id} className="topic-card-project-link">
                        {proj.name}<ArrowUpRight size={11}/>
                      </a>
                    ))}
                  </div>
                )}

                {item.url && (
                  <div className="topic-row-foot" onClick={e => e.stopPropagation()}>
                    <OriginalTopicLink className="topic-row-link" item={item} onTrackOpen={target => meetingState?.focusTopic(target, 'source')}>
                      <Link2 size={12}/><span>打开原帖</span><ArrowUpRight size={12}/>
                    </OriginalTopicLink>
                  </div>
                )}
              </div>

              <div className="topic-row-side" onClick={e => e.stopPropagation()}>
                {canMarkSpeaking && (
                  <button
                    type="button"
                    className="topic-side-btn is-speaking-mark"
                    title="将这条内容记入选题会当前正在讨论的视频"
                    onClick={e => { e.stopPropagation(); void meetingState?.focusTopic(item, 'manual') }}
                  >
                    <Mic size={13}/><span>设为在讲</span>
                  </button>
                )}
                {!item.deletedAt && (
                  isTopic ? (
                    <button type="button" className="topic-side-btn is-promote" onClick={e => openPromoteModal(item, e)}>
                      <FolderPlus size={13}/>定题立项
                    </button>
                  ) : (
                    <button type="button" className="topic-side-btn is-convert" title="填写选题描述并转入正式选题库" onClick={e => openConvertModal(item, e)}>
                      <Sparkles size={13}/>转为选题
                    </button>
                  )
                )}
                <button
                  type="button"
                  className="topic-side-btn is-detail"
                  aria-label={item.deletedAt ? '查看详情' : '查看详情与编辑'}
                  title={item.deletedAt ? '查看完整拆解详情' : '查看完整拆解详情，并可在同一弹窗内编辑信息'}
                  onClick={e => { e.stopPropagation(); openDetailModal(item, false) }}
                >
                  {item.deletedAt ? <Eye size={13}/> : <Pencil size={13}/>}
                  <span>{item.deletedAt ? '详情' : '详情 / 编辑'}</span>
                  {item.comments?.length ? <small className="topic-side-count">{item.comments.length}</small> : null}
                </button>
                {!item.deletedAt && (
                  <button
                    type="button"
                    aria-pressed={isFav}
                    title={isFav ? '从我的收藏中移除' : '加入我的收藏'}
                    className={'topic-side-btn' + (isFav ? ' is-fav' : '')}
                    onClick={e => toggleFavorite(item, e)}
                  >
                    <Star size={13} fill={isFav ? 'currentColor' : 'none'}/>{isFav ? '已收藏' : '收藏'}
                  </button>
                )}
                {item.deletedAt
                  ? <button type="button" className="topic-side-btn" onClick={e => toggleDelete(item, true, e)}><RotateCcw size={13}/>恢复</button>
                  : <button type="button" className="topic-side-btn danger" onClick={e => toggleDelete(item, false, e)}><Trash2 size={13}/>删除</button>}
              </div>
            </Card>
          })}

          {shown.length > visibleLimit && (
            <div className="topic-load-more">
              <Button type="button" variant="outline" onClick={() => setVisibleLimit(n => n + PAGE_BATCH_SIZE)}>
                加载更多（已显示 {visibleItems.length} / {shown.length} 条）
              </Button>
            </div>
          )}

          {!shown.length && (!library && !agentResult ? (
            <div className="topic-skeleton-list" role="status" aria-label="正在读取选题…">
              {[0, 1, 2, 3].map(idx => (
                <Card key={idx} className="topic-row panel topic-skeleton-row" aria-hidden="true">
                  <div className="topic-row-thumb is-portrait topic-skeleton-block"/>
                  <div className="topic-row-main">
                    <div className="topic-skeleton-line is-short"/>
                    <div className="topic-skeleton-line is-title"/>
                    <div className="topic-skeleton-line is-body"/>
                  </div>
                </Card>
              ))}
              <p className="topic-skeleton-caption">正在读取选题…</p>
            </div>
          ) : (
            <div className="topic-empty">
              <span className="topic-empty-icon"><Bookmark size={28} strokeWidth={1.3}/></span>
              <h2>{agentResult ? '选题中台没有匹配的记录' : `当前${activePartition === '选题' ? '「选题库」' : activePartition === '参考' ? '「参考库」' : '筛选'}下暂无记录`}</h2>
              <p>{agentResult
                ? '可以换个关键词，或补充作者、平台和画面细节。'
                : activeHideOldSynced && oldAutoSyncedInScopeCount > 0
                  ? `当前已隐藏 ${oldAutoSyncedInScopeCount} 条收藏夹同步的老视频，关闭上方「隐藏收藏夹老视频」开关或清空筛选即可查看。`
                  : appliedFilterChips.length > 0
                    ? `当前已启用 ${appliedFilterChips.length} 项筛选条件，未找到匹配的记录。`
                    : activePartition === '选题' && totalRefsCount > 0
                      ? `「参考库」中有 ${totalRefsCount} 条素材，可切过去挑好内容点击「转为选题」并填写选题描述，或点击上方「填写选题描述」新建正式选题。`
                      : periodMode === 'week' && selectedWeek !== 'all'
                        ? `${topicWeekLabel(selectedWeek)} 暂无符合条件的内容，试试切换左侧周表或调整筛选。`
                        : '换个成员、日期或关键词试试。'}</p>
              {!agentResult && (appliedFilterChips.length > 0 || (activePartition === '选题' && totalRefsCount > 0)) && (
                <div className="topic-empty-actions">
                  {appliedFilterChips.length > 0 && (
                    <Button type="button" size="sm" variant="outline" onClick={clearAllFilters}>
                      <RotateCcw size={14}/>清空全部筛选
                    </Button>
                  )}
                  {activePartition === '选题' && totalRefsCount > 0 && (
                    <>
                      <Button type="button" size="sm" onClick={startNewTopicForm}><Plus size={14}/>新建正式选题</Button>
                      <Button type="button" size="sm" variant="outline" onClick={() => setPartitionPref('参考')}>浏览参考库（{totalRefsCount}）<ArrowRight size={14}/></Button>
                    </>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>

    {/* D4：同屏视频播放 + 右侧并排展示选题描述、推荐理由与团队评论（边看边写不断播） */}
    <Dialog.Root open={Boolean(playingItem)} onOpenChange={open => { if (!open) { setPlayingId(null); setPlayingParentTopicId(null) } }}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay topic-player-overlay"/>
        <Dialog.Content className="topic-player-dialog" aria-describedby={undefined}>
          {playingItem && (() => {
            const parentTopic = playingParentTopicId ? activeItemById.get(playingParentTopicId) : null
            const siblingRefCards = parentTopic && Array.isArray(parentTopic.referenceTopicIds)
              ? parentTopic.referenceTopicIds.map(rid => activeItemById.get(rid)).filter(Boolean)
              : []
            const showSiblingSwitcher = siblingRefCards.length > 1 && siblingRefCards.some(rc => rc.id === playingItem.id)
            return <>
            <div className="topic-player-layout">
              <div className="topic-player-stage">
                <TopicPlayer
                  key={playingItem.id}
                  item={playingItem}
                  cache={mediaCache}
                  onRefreshMedia={target => enrichItem(target, { force: true, silent: true })}
                  onMediaUploaded={res => {
                    if (res?.items && Number.isFinite(res.revision)) {
                      setLibrary(cur => mergeTopicsLibrarySnapshot(cur, res))
                    }
                  }}/>
              </div>
              <aside className="topic-player-sidebar">
                <div className="topic-player-side-head">
                  <div>
                    <Dialog.Title>{resolveDisplayTopicTitle(playingItem) || playingItem.description?.slice(0, 36) || playingItem.recommendations?.[0]?.text?.slice(0, 36) || '视频预览'}</Dialog.Title>
                    <div className="topic-player-stats">
                      <span>{sourceLabel(playingItem.url, playingItem)}</span>
                      {meaningfulWeeklyKeywords(playingItem).map(kw => <span key={kw}>关键词：{kw}</span>)}
                      {playingItem.sourceAuthor && <span>@{String(playingItem.sourceAuthor).replace(/^@+/, '')}</span>}
                      {(playingItem.likesLabel || formatLikes(playingItem.likes)) && <span>{isOpenSourceTopic(playingItem) ? <Star size={12}/> : <Heart size={12}/>}{playingItem.likesLabel || formatLikes(playingItem.likes)}</span>}
                      {(playingItem.publishedAt || playingItem.publishedLabel) && <span>发布 {playingItem.publishedAt || playingItem.publishedLabel}</span>}
                    </div>
                  </div>
                  <Dialog.Close className="topic-player-side-close" aria-label="关闭播放窗"><X size={17}/></Dialog.Close>
                </div>

                <div className="topic-player-side-toolbar">
                  <OriginalTopicLink item={playingItem} className="topic-player-tool-btn" onTrackOpen={target => meetingState?.focusTopic(target, 'source')}>原帖<ArrowUpRight size={13}/></OriginalTopicLink>
                  {!playingItem.deletedAt && (
                    <button type="button" className="topic-player-tool-btn" onClick={() => { const target = playingItem; setPlayingId(null); setPlayingParentTopicId(null); openDetailModal(target, true) }}>
                      <Pencil size={13}/>编辑
                    </button>
                  )}
                  {!playingItem.deletedAt && (
                    playingItem.category === '参考'
                      ? <button type="button" className="topic-player-tool-btn is-accent" onClick={e => openConvertModal(playingItem, e)}><Sparkles size={13}/>转为选题</button>
                      : <button type="button" className="topic-player-tool-btn is-accent" onClick={e => openPromoteModal(playingItem, e)}><FolderPlus size={13}/>定题立项</button>
                  )}
                </div>

                <div className="topic-player-side-scroll">
                  {showSiblingSwitcher && (
                    <div className="topic-player-compare-strip">
                      <strong>同选题关联参考对照（{siblingRefCards.findIndex(rc => rc.id === playingItem.id) + 1}/{siblingRefCards.length}）</strong>
                      <div className="topic-player-compare-list">
                        {siblingRefCards.map((rc, sIdx) => {
                          const isCurrent = rc.id === playingItem.id
                          const note = Array.isArray(parentTopic.referenceNotes)
                            ? parentTopic.referenceNotes.find(n => n && n.topicId === rc.id)
                            : null
                          return (
                            <button
                              key={rc.id}
                              type="button"
                              aria-pressed={isCurrent}
                              className={'topic-player-compare-btn' + (isCurrent ? ' is-current' : '')}
                              onClick={() => setPlayingId(rc.id)}
                            >
                              <span className="topic-player-compare-role">{note?.role || `参考 ${sIdx + 1}`}</span>
                              <span className="topic-player-compare-title">
                                {sourceLabel(rc.url, rc)} · {resolveDisplayTopicTitle(rc) || rc.title || '参考'}
                              </span>
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  )}
                  {playingItem.description && (
                    <div className="topic-player-desc-card">
                      <strong>选题描述</strong>
                      <p>{sanitizeTopicWording(playingItem.description)}</p>
                      {playingItem.angle && <small>切入角度：{sanitizeTopicWording(playingItem.angle)}</small>}
                    </div>
                  )}
                  {playingItem.meetingDecision && (
                    <div className="topic-player-desc-card">
                      <strong>选题会结论：{playingItem.meetingDecision}</strong>
                      {playingItem.meetingNote && <p>{sanitizeTopicWording(playingItem.meetingNote)}</p>}
                    </div>
                  )}
                  <TopicBreakdownBlock
                    item={playingItem}
                    dark
                    onSelectTag={(val, mode) => { setPlayingId(null); setPlayingParentTopicId(null); handleTagClick(val, mode) }}
                  />
                  {renderPromotedProjectsBox(playingItem, true)}
                  <TopicRecommendationsPanel item={playingItem} user={user} postAction={postAction} dark/>
                  <TopicCommentsPanel item={playingItem} user={user} postAction={postAction} dark/>
                </div>
              </aside>
            </div>
          </>
          })()}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>

    {/* 合并后的「选题 / 参考素材 · 详情与编辑」统一弹窗 */}
    <Dialog.Root open={Boolean(selected)} onOpenChange={open => { if (!open) closeDetailModal() }}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay"/>
        <Dialog.Content
          className="dialog-content topic-detail"
          onDragOver={e => { if (selected && !detailEditMode && !selected.deletedAt && selected.mediaType !== 'image' && !isOpenSourceTopic(selected)) e.preventDefault() }}
          onDrop={e => {
            if (!selected || detailEditMode || selected.deletedAt || selected.mediaType === 'image' || isOpenSourceTopic(selected)) return
            const f = e.dataTransfer?.files?.[0]
            if (f) {
              e.preventDefault()
              void handleDetailVideoSupplement(selected, f)
            }
          }}
        >
          {selected && (() => {
            const selectedIsFav = isTopicFavorited(selected, user)
            const selectedIsTopic = selected.category === '选题'
            const selectedIsImage = selected.mediaType === 'image'
            const selectedIsRepo = selected.mediaType === 'repo' || isOpenSourceTopic(selected)
            const selectedHasPreview = Boolean(selected.hasThumb || selected.thumbnail || selected.thumbUrl || selected.thumbPreview)
            const selectedLinkedRefCards = Array.isArray(selected.referenceTopicIds)
              ? selected.referenceTopicIds.map(rid => activeItemById.get(rid)).filter(Boolean)
              : []
            const selectedRefPreviewOwner = (!selectedHasPreview && selectedLinkedRefCards.length > 0)
              ? (selectedLinkedRefCards.find(rc => rc.hasThumb || rc.thumbnail || rc.thumbUrl || rc.thumbPreview) || null)
              : null

            return <>
              <div className="dialog-head">
                <Dialog.Title>{resolveDisplayTopicTitle(selected) || (selectedIsTopic ? '正式选题详情' : '参考素材详情')}</Dialog.Title>
                <Dialog.Description>
                  {primaryOwner(selected)} · {selectedIsTopic ? '选题库' : selectedIsImage ? '参考图文' : selectedIsRepo ? '开源项目' : '参考库'} · {sourceLabel(selected.url, selected)} · 来源：{topicSourceOriginLabel(selected)} · {itemCollectedDate(selected)}
                  {selected.mediaStatus === 'ready' ? ' · 已转存云端秒播' : ''}
                </Dialog.Description>
              </div>
              <Dialog.Close className="icon-button dialog-close" aria-label="关闭选题详情"><X size={18}/></Dialog.Close>

              {!selected.deletedAt && (
                <div className="topic-detail-mode-bar">
                  <div className="topic-detail-mode-tabs" role="tablist" aria-label="详情或编辑模式">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={!detailEditMode}
                      onClick={() => {
                        if (editBusy) return
                        setDetailEditMode(false)
                        setEditError('')
                      }}
                    >
                      <Eye size={13}/>查看详情
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={detailEditMode}
                      onClick={() => {
                        setEditError('')
                        setDetailSaveNotice('')
                        setEditItem(cur => (cur && cur.id === selected.id ? cur : topicEditDraft(selected, user)))
                        setDetailEditMode(true)
                      }}
                    >
                      <Pencil size={13}/>编辑信息
                    </button>
                  </div>

                  <div className="topic-detail-mode-quick">
                    {detailReturnTopicId && activeItemById.has(detailReturnTopicId) && detailReturnTopicId !== selected.id && (
                      <button
                        type="button"
                        className="topic-side-btn is-compact"
                        onClick={() => openDetailModal(activeItemById.get(detailReturnTopicId), false, null)}
                      >
                        ← 返回正式选题
                      </button>
                    )}
                    {detailSaveNotice && (
                      <span className="topic-detail-saved-pill" role="status"><Check size={12}/>{detailSaveNotice}</span>
                    )}
                    <button
                      type="button"
                      aria-pressed={selectedIsFav}
                      className={'topic-side-btn is-compact' + (selectedIsFav ? ' is-fav' : '')}
                      onClick={e => toggleFavorite(selected, e)}
                    >
                      <Star size={12} fill={selectedIsFav ? 'currentColor' : 'none'}/>{selectedIsFav ? '已收藏' : '收藏'}
                    </button>
                  </div>
                </div>
              )}

              {detailEditMode && editItem && !selected.deletedAt ? (
                <form className="topic-edit-form" onSubmit={submitEdit}>
                  <label>所属分区
                    <Select value={editItem.category} disabled={!editItem.url}
                      onChange={e => setEditItem(prev => ({ ...prev, category: e.target.value }))}>
                      {editItem.url && <option value="参考">参考库</option>}
                      <option value="选题">选题库（正式选题）</option>
                    </Select>
                  </label>
                  <label>标题{!editItem.url ? '（必填）' : '（可选）'}
                    <Input value={editItem.title} required={!editItem.url} maxLength={300}
                      onChange={e => setEditItem(prev => ({ ...prev, title: e.target.value }))}/>
                  </label>
                  {editTitleIssue && <p className="form-error" role="status">{editTitleIssue}</p>}

                  {editItem.category === '选题' && (
                    <label>选题描述（必填）
                      <Textarea rows={3} required maxLength={3000} value={editItem.description || ''}
                        placeholder="写明这期准备拍什么、核心看点与切入方向"
                        onChange={e => setEditItem(prev => ({ ...prev, description: e.target.value }))}/>
                    </label>
                  )}
                  {editDescIssue && <p className="form-error" role="status">{editDescIssue}</p>}

                  <div className="topic-type-checks-field">
                    <span>内容类型标签（可多选）</span>
                    <div className="topic-type-checks">
                      {TOPIC_TYPE_TAGS.map(tag => {
                        const checked = (editItem.typeTags || []).includes(tag)
                        return <button key={tag} type="button"
                          className={'topic-type-pill' + (checked ? ' is-active' : '')}
                          onClick={() => setEditItem(prev => {
                            const cur = prev.typeTags || []
                            const next = cur.includes(tag) ? cur.filter(t => t !== tag) : [...cur, tag]
                            return { ...prev, typeTags: normalizeTopicTypeTags(next) }
                          })}>
                          {checked && <Check size={11}/>}{tag}
                        </button>
                      })}
                    </div>
                  </div>

                  <label>深度看片拆解（可选）
                    <Textarea rows={3} maxLength={3000} value={editItem.longDescription || ''}
                      placeholder="记录视频前3秒钩子、核心工具方法与可借鉴点"
                      onChange={e => setEditItem(prev => ({ ...prev, longDescription: e.target.value }))}/>
                  </label>

                  <label>标签（顿号或逗号分隔）
                    <Input value={editItem.tagsText || ''} maxLength={200} placeholder="例如：实测、对比、AI编程"
                      onChange={e => setEditItem(prev => ({ ...prev, tagsText: e.target.value }))}/>
                  </label>
                  {editItem.category === '选题' && (
                    <label>切入角度（可选）
                      <Input value={editItem.angle || ''} maxLength={300}
                        onChange={e => setEditItem(prev => ({ ...prev, angle: e.target.value }))}/>
                    </label>
                  )}
                  <label>选题会决定
                    <Select value={editItem.meetingDecision || ''} onChange={e => setEditItem(prev => ({ ...prev, meetingDecision: e.target.value }))}>
                      <option value="">待上会</option>
                      {options(topicDecisions)}
                    </Select>
                  </label>
                  <label>会议结论与决定理由（可选）
                    <Textarea rows={2} maxLength={2000} value={editItem.meetingNote || ''}
                      onChange={e => setEditItem(prev => ({ ...prev, meetingNote: e.target.value }))}
                      placeholder="记录为什么定题、暂缓或放弃"/>
                  </label>
                  {editItem.recommendation !== undefined && (
                    <label>我的推荐理由
                      <Textarea rows={2} required maxLength={2000} value={editItem.recommendation}
                        onChange={e => setEditItem(prev => ({ ...prev, recommendation: e.target.value }))}/>
                    </label>
                  )}
                  {editReasonIssue && <p className="form-error" role="status">{editReasonIssue}</p>}
                  {editError && <p className="form-error" role="alert">{editError}</p>}
                  <div className="topic-edit-actions">
                    <Button type="button" variant="ghost" size="sm" disabled={editBusy} onClick={() => { setDetailEditMode(false); setEditError('') }}>返回详情</Button>
                    <Button type="submit" size="sm" disabled={editBusy || Boolean(editReasonIssue || editDescIssue || editTitleIssue)}>
                      <Check size={14}/>{editBusy ? '保存中…' : '保存修改'}
                    </Button>
                  </div>
                </form>
              ) : <>
                <div className="topic-detail-hero">
                  {(selectedHasPreview || selectedRefPreviewOwner) && (
                    <TopicThumbBox
                      item={selected}
                      index={0}
                      isTopic={selectedIsTopic}
                      isImageNote={selectedIsImage}
                      isRepoNote={selectedIsRepo}
                      hasPreview={selectedHasPreview}
                      previewOwner={selectedRefPreviewOwner}
                    />
                  )}
                  <div className="topic-detail-hero-body">
                    <div className="topic-detail-top-actions">
                      <OriginalTopicLink className="topic-detail-source" item={selected} onTrackOpen={target => meetingState?.focusTopic(target, 'source')}>
                        <Link2 size={15}/><span>{(selected.url || '无外链原创选题').split('?xsec_token=')[0]}</span>{selected.url && <ArrowUpRight size={15}/>}
                      </OriginalTopicLink>
                      {selectedIsRepo && selected.permanentSearchUrl && selected.permanentSearchUrl !== selected.url && (
                        <Button asChild size="sm" variant="outline">
                          <a href={selected.permanentSearchUrl} target="_blank" rel="noopener noreferrer">
                            GitHub 仓库<ArrowUpRight size={13}/>
                          </a>
                        </Button>
                      )}
                      {(selected.mediaStatus === 'ready' || Boolean(selected.mediaKey) || Boolean(selected.embedUrl && !selectedIsRepo)) && (
                        <Button type="button" size="sm" variant="outline" onClick={() => openLinkedRefPlayer(selected, null)}>
                          <Play size={13}/>{selected.mediaStatus === 'ready' || selected.mediaKey ? '播放已存视频' : '站内预览播放'}
                        </Button>
                      )}
                      {!selected.deletedAt && !selectedIsImage && !selectedIsRepo && (
                        <>
                          <input
                            ref={detailVideoInputRef}
                            type="file"
                            accept="video/*,.mp4,.mov,.m4v,.webm"
                            className="sr-only"
                            tabIndex={-1}
                            onChange={e => {
                              const f = e.target.files?.[0]
                              e.target.value = ''
                              if (f) void handleDetailVideoSupplement(selected, f)
                            }}
                          />
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={supplementBusyId === selected.id}
                            title="遇到需登录态无法自动抓取的原帖，可直接拖入或选择本地视频补档"
                            onClick={() => detailVideoInputRef.current?.click()}
                          >
                            <Upload size={13}/>
                            {supplementBusyId === selected.id
                              ? `补档中 ${supplementPct}%`
                              : (selected.mediaStatus === 'ready' ? '替换补档视频' : '本地视频补档')}
                          </Button>
                        </>
                      )}
                    </div>

                    {(selected.sourceAuthor || meaningfulWeeklyKeywords(selected).length > 0 || selected.publishedAt || selected.publishedLabel || selected.capturedAt) && (
                      <div className="topic-detail-meta-chips">
                        {selected.sourceAuthor && <span className="topic-stat-chip">作者：@{String(selected.sourceAuthor).replace(/^@+/, '')}</span>}
                        {meaningfulWeeklyKeywords(selected).map(kw => <span key={kw} className="topic-keyword-chip">关键词：{kw}</span>)}
                        {(selected.publishedAt || selected.publishedLabel) && <span className="topic-stat-chip">发布 {selected.publishedAt || selected.publishedLabel}</span>}
                        {selected.capturedAt && <span className="topic-stat-chip">抓取于 {itemCollectedDate({ createdAt: selected.capturedAt })}</span>}
                      </div>
                    )}
                  </div>
                </div>
                {supplementErr && <p className="form-error" role="alert">{supplementErr}</p>}

                {selected.description && (
                  <div className="topic-detail-box">
                    <strong>选题描述</strong>
                    <p>{sanitizeTopicWording(selected.description)}</p>
                  </div>
                )}

                {selectedLinkedRefCards.length > 0 && (
                  <div className="topic-detail-box">
                    <strong>组合参考素材（{selectedLinkedRefCards.length}）</strong>
                    <div className="topic-linked-refs-grid is-in-detail" style={{ marginTop: 8 }}>
                      {selectedLinkedRefCards.map((rc, rIdx) => {
                        const note = Array.isArray(selected.referenceNotes)
                          ? selected.referenceNotes.find(n => n && n.topicId === rc.id)
                          : null
                        return (
                          <LinkedReferenceMiniCard
                            key={rc.id}
                            refCard={rc}
                            note={note}
                            index={rIdx}
                            showBorrowPoint
                            onPlayThumb={targetRef => openLinkedRefPlayer(targetRef, selected)}
                            onOpenDetail={targetRef => openDetailModal(targetRef, false, selected.id)}
                          />
                        )
                      })}
                    </div>
                  </div>
                )}

                <TopicBreakdownBlock
                  item={selected}
                  onSelectTag={(val, mode) => { closeDetailModal(); handleTagClick(val, mode) }}
                />

                {(selected.tags?.length > 0 || selected.angle || selected.meetingDecision || selected.meetingNote) && (
                  <div className="studio-association" style={{ flexWrap: 'wrap', gap: '8px' }}>
                    {selected.meetingDecision && <strong>选题会结论：{selected.meetingDecision}</strong>}
                    {selected.angle && <span>切入角度：{sanitizeTopicWording(selected.angle)}</span>}
                    {selected.tags?.map(t => <span key={t} className="topic-platform-chip">#{t}</span>)}
                    {selected.meetingNote && <p style={{ width: '100%', margin: 0, fontSize: '13px' }}>会议备注：{sanitizeTopicWording(selected.meetingNote)}</p>}
                  </div>
                )}

                {renderPromotedProjectsBox(selected, false)}
                <TopicRecommendationsPanel item={selected} user={user} postAction={postAction}/>
                <TopicCommentsPanel item={selected} user={user} postAction={postAction}/>
              </>}
            </>
          })()}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>

    {/* 从本周选题简报微调后采纳进正式选题库弹窗 */}
    <Dialog.Root open={Boolean(adoptEditDraft)} onOpenChange={open => { if (!open && proposalBusyIds.size === 0) setAdoptEditDraft(null) }}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay"/>
        <Dialog.Content className="dialog-content topic-modal">
          {adoptEditDraft && (
            <form className="topic-edit-form" onSubmit={async e => {
              e.preventDefault()
              const ok = await handleQuickAdoptProposal(adoptEditDraft.summary, adoptEditDraft.proposal, {
                title: adoptEditDraft.title,
                angle: adoptEditDraft.angle,
                description: adoptEditDraft.description,
                tags: normalizeTopicTags(adoptEditDraft.tagsText),
              })
              if (ok) setAdoptEditDraft(null)
            }}>
              <div className="dialog-head">
                <Dialog.Title>微调并采纳进正式选题库</Dialog.Title>
                <Dialog.Description className="sr-only">修改候选选题信息后保存至正式选题库，并自动保留关联参考素材。</Dialog.Description>
              </div>
              <Dialog.Close className="icon-button dialog-close" aria-label="关闭采纳编辑窗"><X size={18}/></Dialog.Close>

              <label>选题标题
                <Input required maxLength={200} value={adoptEditDraft.title}
                  onChange={e => setAdoptEditDraft(cur => ({ ...cur, title: e.target.value }))}/>
              </label>
              <label>切入角度
                <Input maxLength={260} value={adoptEditDraft.angle}
                  onChange={e => setAdoptEditDraft(cur => ({ ...cur, angle: e.target.value }))}/>
              </label>
              <label>选题描述（必填）
                <Textarea required rows={4} maxLength={3000} value={adoptEditDraft.description}
                  onChange={e => setAdoptEditDraft(cur => ({ ...cur, description: e.target.value }))}/>
              </label>
              <label>标签（顿号或逗号分隔）
                <Input maxLength={200} value={adoptEditDraft.tagsText}
                  onChange={e => setAdoptEditDraft(cur => ({ ...cur, tagsText: e.target.value }))}/>
              </label>
              {adoptEditError && <p className="form-error" role="alert">{adoptEditError}</p>}
              <div className="dialog-actions">
                <Button type="button" variant="ghost" disabled={Boolean(proposalBusyId)} onClick={() => setAdoptEditDraft(null)}>取消</Button>
                <Button type="submit" disabled={Boolean(proposalBusyId) || !adoptEditDraft.title.trim() || !adoptEditDraft.description.trim()}>
                  <Check size={14}/>{proposalBusyId ? '提交中…' : '确认采纳进选题库'}
                </Button>
              </div>
            </form>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>

    {/* D5：从「参考视频库」手动转为正式「选题」专用弹窗（强制填写选题描述） */}
    <Dialog.Root open={Boolean(convertDraft)} onOpenChange={open => { if (!open && !convertBusy) setConvertDraft(null) }}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay"/>
        <Dialog.Content className="dialog-content">
          {convertDraft && <form className="topic-edit-form" onSubmit={submitConvert}>
            <div className="dialog-head">
              <Dialog.Title>提炼为正式选题</Dialog.Title>
              <Dialog.Description>将参考素材手动转入「选题库」，请写明我们准备拍什么与切入方向。</Dialog.Description>
            </div>
            <Dialog.Close className="icon-button dialog-close" aria-label="关闭"><X size={18}/></Dialog.Close>

            {convertDraft.hintReason && (
              <div className="topic-convert-ref">
                <small>原参考推荐理由：</small>
                <p>{convertDraft.hintReason}</p>
              </div>
            )}

            <label>选题标题
              <Input value={convertDraft.title} maxLength={300} placeholder="拟定选题标题或保留参考标题"
                onChange={e => setConvertDraft(prev => ({ ...prev, title: e.target.value }))}/>
            </label>
            <label>选题描述（必填）
              <Textarea rows={4} required maxLength={3000} value={convertDraft.description}
                placeholder="必填：这期视频我们准备拍什么？核心实测、案例或叙事结构怎么安排？"
                onChange={e => setConvertDraft(prev => ({ ...prev, description: e.target.value }))}/>
            </label>
            {convertDraft.description && convertDescIssue && <p className="form-error" role="status">{convertDescIssue}</p>}
            <label>切入角度（可选）
              <Input value={convertDraft.angle} maxLength={300} placeholder="例如：用日常真实踩坑做前后对比"
                onChange={e => setConvertDraft(prev => ({ ...prev, angle: e.target.value }))}/>
            </label>
            <label>标签（顿号或逗号分隔）
              <Input value={convertDraft.tagsText} maxLength={200} placeholder="例如：实测、对比、AI工作流"
                onChange={e => setConvertDraft(prev => ({ ...prev, tagsText: e.target.value }))}/>
            </label>
            {convertError && <p className="form-error" role="alert">{convertError}</p>}
            <div className="topic-edit-actions">
              <Button type="button" variant="ghost" size="sm" disabled={convertBusy} onClick={() => setConvertDraft(null)}>取消</Button>
              <Button type="submit" size="sm" disabled={convertBusy || Boolean(convertDescIssue)}>
                <Check size={14}/>{convertBusy ? '提交中…' : '确认转入选题库'}
              </Button>
            </div>
          </form>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>

    {/* 定题立项弹窗（直接新建立项进入排期，不在选题库内混挂关联已有项目） */}
    <Dialog.Root open={Boolean(promoteDraft)} onOpenChange={open => { if (!open && !busy) setPromoteDraft(null) }}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay"/>
        <Dialog.Content className="dialog-content">
          {promoteDraft && (
            <form className="edit-form" onSubmit={submitPromote}>
              <div className="dialog-head">
                <Dialog.Title>选题会定题立项</Dialog.Title>
                <Dialog.Description>
                  将该条选题新建为排期项目并自动带入选题描述。
                </Dialog.Description>
              </div>
              <Dialog.Close className="icon-button dialog-close" aria-label="关闭"><X size={18}/></Dialog.Close>

              {!promoteDraft.existingProjectId && <>
                <label className="span-2">项目名称
                  <Input required value={promoteDraft.name}
                    onChange={e => setPromoteDraft(cur => ({ ...cur, name: e.target.value }))}/>
                </label>

                <CategoryChecks
                  value={promoteDraft.categories || []}
                  onChange={next => setPromoteDraft(cur => ({ ...cur, categories: next, category: next[0] || '' }))}/>

                <fieldset className="span-2">
                  <legend>分发平台</legend>
                  <div className="checks">
                    {allPlatforms.map(plat => {
                      const checked = (promoteDraft.platforms || []).includes(plat)
                      return <label key={plat} className={checked ? 'checked' : ''}>
                        <input type="checkbox" checked={checked}
                          onChange={e => setPromoteDraft(cur => ({
                            ...cur,
                            platforms: e.target.checked
                              ? [...(cur.platforms || []), plat]
                              : (cur.platforms || []).filter(v => v !== plat),
                          }))}/>
                        {checked && <Check size={13}/>} {plat}
                      </label>
                    })}
                  </div>
                </fieldset>

                <OwnerChecks
                  legend="项目负责人"
                  members={members}
                  value={promoteDraft.ownerIds || []}
                  onChange={next => setPromoteDraft(cur => ({ ...cur, ownerIds: next, ownerId: next[0] || '' }))}/>

                <label>审核人
                  <Select value={promoteDraft.reviewerId}
                    onChange={e => setPromoteDraft(cur => ({ ...cur, reviewerId: e.target.value }))}>
                    <OwnerOptions members={members} empty="项目负责人兼任"/>
                  </Select>
                </label>

                <label>归属月份
                  <Input type="month" required value={promoteDraft.month}
                    onChange={e => setPromoteDraft(cur => ({ ...cur, month: e.target.value }))}/>
                </label>

                <div className="date-field span-2">
                  <label htmlFor="promote-topic-end">计划发布日（选填）</label>
                  <div>
                    <Input id="promote-topic-end" type="date" value={promoteDraft.end}
                      onChange={e => {
                        const nextEnd = e.target.value
                        setPromoteDraft(cur => ({
                          ...cur,
                          end: nextEnd,
                          ...(nextEnd ? { month: nextEnd.slice(0, 7) } : {}),
                        }))
                      }}/>
                    <Select value={promoteDraft.endPeriod}
                      onChange={e => setPromoteDraft(cur => ({ ...cur, endPeriod: e.target.value }))}>
                      <option value="am">上午</option><option value="pm">下午</option>
                    </Select>
                  </div>
                </div>
              </>}

              <label className="span-2">定题理由 / 会议结论
                <Textarea rows={2} value={promoteDraft.meetingNote}
                  onChange={e => setPromoteDraft(cur => ({ ...cur, meetingNote: e.target.value }))}
                  placeholder="记录会上拍板的核心方向和注意事项（留空可清除旧备注）"/>
              </label>

              {promoteError && <p className="form-error span-2" role="alert">{promoteError}</p>}

              <div className="form-actions span-2">
                <Button type="button" variant="outline" disabled={busy} onClick={() => setPromoteDraft(null)}>取消</Button>
                <Button disabled={busy}>{busy ? '处理中…' : '确认定题立项'}</Button>
              </div>
            </form>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
    <Modal
      open={Array.isArray(batchDeleteConfirmIds) && batchDeleteConfirmIds.length > 0}
      onOpenChange={open => { if (!open && !batchBusy) setBatchDeleteConfirmIds(null) }}
      title="确认批量删除归档"
      description={Array.isArray(batchDeleteConfirmIds)
        ? `确定将选中的 ${batchDeleteConfirmIds.length} 条记录移入左侧「已删除」回收站？团队成员随时可在回收站恢复。`
        : undefined}
      footer={Array.isArray(batchDeleteConfirmIds) && (
        <>
          <Button type="button" variant="outline" size="sm" disabled={batchBusy} onClick={() => setBatchDeleteConfirmIds(null)}>
            取消
          </Button>
          <Button type="button" variant="destructive" size="sm" disabled={batchBusy} onClick={() => void handleConfirmBatchDelete()}>
            <Trash2 size={14}/>{batchBusy ? '处理中…' : `确认移入回收站（${batchDeleteConfirmIds.length}）`}
          </Button>
        </>
      )}
    />
  </section>
}
