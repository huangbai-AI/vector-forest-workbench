import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { FolderSync, X } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { Alert, Checkbox, Modal } from './components/ui/controls.jsx'
import {
  FAVORITE_PUBLISH_WINDOW_OPTIONS,
  canonicalPostKey,
  favoriteKey,
  resolveFavoriteSinceDate,
} from './favorite-rules.js'
import { shanghaiDate } from './topic-week.js'

const PLATFORM_CHOICES = [
  ['both', '抖音 + 小红书'],
  ['douyin', '仅抖音'],
  ['xiaohongshu', '仅小红书'],
]

const VALID_PUBLISH_WINDOWS = new Set(FAVORITE_PUBLISH_WINDOW_OPTIONS.map(opt => opt.value))

const bridge = () => (typeof window !== 'undefined'
  ? (window.vfFavoriteReader || window.webkit?.messageHandlers?.favoriteReader || null)
  : null)
const listeners = new Set()
const subscribe = fn => { listeners.add(fn); return () => listeners.delete(fn) }
let state = null
let activeRunToken = 0
let stopFallbackTimer = null

function clearStopFallback() {
  if (stopFallbackTimer) {
    clearTimeout(stopFallbackTimer)
    stopFallbackTimer = null
  }
}

function update(changes) {
  state = changes ? { ...state, ...changes } : null
  listeners.forEach(fn => fn())
}

function hasValidXsecToken(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.includes('xsec_token=')) return false
  try {
    const token = new URL(rawUrl).searchParams.get('xsec_token')
    return Boolean(token && /^[A-Za-z0-9_-]{12,256}={0,2}$/.test(token))
  } catch {
    return false
  }
}

async function receive(payload, runToken) {
  if (runToken !== activeRunToken) return
  if (payload === 'cancel') {
    clearStopFallback()
    return update(null)
  }
  if (payload === 'missing') {
    clearStopFallback()
    return update({ running: false, stopping: false, install: true, error: '请先安装并打开 Ego Lite，登录小红书和抖音。' })
  }
  if (payload === 'error' || payload === 'busy') {
    clearStopFallback()
    if (state?.stopping && payload === 'error') {
      return update({ running: false, stopping: false, stopped: true })
    }
    return update({ running: false, stopping: false, error: payload === 'busy' ? '本机正在同步收藏，请稍后再试。' : '读取中断，请确认 Ego Lite 已启动。' })
  }
  const data = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(payload), ch => ch.charCodeAt(0))))
  if (runToken !== activeRunToken) return
  if (data.done) {
    clearStopFallback()
    return update({ running: false, stopping: false, stopped: Boolean(data.stopped || state?.stopping) })
  }
  if (state?.stopping) return
  const { items, ...stats } = data
  update({ [stats.platform]: stats })
  if (!items.length || state?.stopping) return
  const response = await fetch('/api/workbench', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'topics.importFavorites',
      input: {
        accountId: state.accountId,
        items,
        skipThemeFilter: Boolean(state.skipThemeFilter),
        publishWindow: state.publishWindow || '3m',
        sinceDate: state.sinceDate ?? '',
        ...(state.noDateLimit ? { noDateLimit: true } : {}),
      },
    }),
  })
  if (runToken !== activeRunToken || state?.stopping) return
  const result = await response.json()
  if (!response.ok) throw new Error(result.error || '保存失败，请稍后再同步')
  update({
    saved: state.saved + result.added,
    repaired: state.repaired + (result.repaired || 0),
    repeated: state.repeated + result.duplicates,
    rejected: state.rejected + result.skipped,
  })
}

function stopRunningSync() {
  if (!state?.running || state.stopping) return
  const stopToken = activeRunToken
  update({ stopping: true })
  try { bridge()?.postMessage({ stop: true }) } catch {}
  clearStopFallback()
  stopFallbackTimer = setTimeout(() => {
    stopFallbackTimer = null
    if (activeRunToken === stopToken && state?.running) {
      activeRunToken++
      update({ running: false, stopping: false, stopped: true })
    }
  }, 4500)
}

// 切换栏目时继续处理已确认的任务，每一批都由服务端重新核对登录账号；绝不自动通过自定义协议拉起旧外部客户端。
function start(user, items, syncOptions = {}) {
  if (state?.running) return false
  const hostBridge = bridge()
  if (!hostBridge) return false

  const requested = Array.isArray(syncOptions.platforms)
    ? syncOptions.platforms.filter(p => p === 'douyin' || p === 'xiaohongshu')
    : []
  const platforms = requested.length ? [...new Set(requested)] : ['douyin', 'xiaohongshu']
  const publishWindow = VALID_PUBLISH_WINDOWS.has(syncOptions.publishWindow) ? syncOptions.publishWindow : '3m'
  const noDateLimit = publishWindow === 'all' || Boolean(syncOptions.noDateLimit)
  const today = shanghaiDate()
  const sinceDate = noDateLimit
    ? ''
    : resolveFavoriteSinceDate(today, { publishWindow, ...(syncOptions.sinceDate ? { sinceDate: syncOptions.sinceDate } : {}) })
  const minLikesByPlatform = { douyin: 0, xiaohongshu: 0 }
  const skipThemeFilter = Boolean(syncOptions.skipThemeFilter)
  const clearCache = Boolean(syncOptions.clearCache)

  clearStopFallback()
  update(null)
  const runToken = ++activeRunToken
  update({
    accountId: user.id,
    running: true,
    stopping: false,
    platforms,
    publishWindow,
    sinceDate,
    noDateLimit,
    skipThemeFilter,
    clearCache,
    saved: 0,
    repaired: 0,
    repeated: 0,
    rejected: 0,
  })
  let queue = Promise.resolve()
  window.__vfFavorites = payload => {
    queue = queue.then(() => {
      if (runToken === activeRunToken && state?.running && state.accountId === user.id) {
        return receive(payload, runToken)
      }
    }).catch(error => {
      if (runToken !== activeRunToken) return
      clearStopFallback()
      try { bridge()?.postMessage({ stop: true }) } catch {}
      update({ running: false, stopping: false, error: error.message })
    })
  }
  const repair = [...new Set((items || [])
    .filter(i => {
      if (!i || i.deletedAt) return false
      const key = favoriteKey(i) || canonicalPostKey(i)
      return key.startsWith('xiaohongshu:') && !hasValidXsecToken(i.resolvedUrl || i.url)
    })
    .map(i => favoriteKey(i) || canonicalPostKey(i))
    .filter(Boolean))]
  const known = [...new Set((items || [])
    .map(i => favoriteKey(i) || canonicalPostKey(i))
    .filter(k => /^(?:douyin:\d{15,21}|xiaohongshu:[\da-f]{24})$/.test(k)))]
  hostBridge.postMessage({
    repair,
    accountId: user.id,
    member: user.name + ' · ' + user.username,
    known,
    platforms,
    minLikesByPlatform,
    publishWindow,
    sinceDate,
    noDateLimit,
    skipThemeFilter,
    clearCache,
    confirmed: true,
  })
  return true
}

export default function FavoriteSync({ user, library, refresh, showWeek }) {
  const sync = useSyncExternalStore(subscribe, () => state)
  const own = sync?.accountId === user.id ? sync : null
  const [modalOpen, setModalOpen] = useState(false)
  const [platformScope, setPlatformScope] = useState('both')
  const [publishWindow, setPublishWindow] = useState('3m')
  const [skipThemeFilter, setSkipThemeFilter] = useState(false)
  const [clearCache, setClearCache] = useState(false)
  const radioRefs = useRef([])
  const windowRefs = useRef([])

  const selectedPlatforms = platformScope === 'douyin'
    ? ['douyin']
    : platformScope === 'xiaohongshu'
      ? ['xiaohongshu']
      : ['douyin', 'xiaohongshu']

  useEffect(() => {
    if ((own?.saved || own?.repaired) && !own.running) refresh()
  }, [own?.running])

  const rows = [own?.douyin, own?.xiaohongshu].filter(Boolean)
  const sum = key => rows.reduce((total, row) => total + (row[key] || 0), 0)
  const partial = rows.some(row => row.message !== '已读完')
  const today = shanghaiDate()
  const since = resolveFavoriteSinceDate(today, { publishWindow })
  const sinceSummary = since ? `${since} 起发布` : '不限发布时间'
  const activeReportSince = own?.noDateLimit ? '不限发布时间' : `${own?.sinceDate || since || resolveFavoriteSinceDate(today, { publishWindow: '3m' })} 起发布`
  const hasBridge = Boolean(bridge())
  const skipThemeCheckboxLabel = '不过滤主题关键词（同步所选时间范围内全部收藏视频与小红书图文）'
  const platformSummaryText = platformScope === 'douyin'
    ? '抖音个人收藏'
    : platformScope === 'xiaohongshu'
      ? '小红书（视频/图文）个人收藏'
      : '小红书（视频/图文）与抖音个人收藏'
  const modalDescription = `${hasBridge ? '读取本机 Ego Lite 中' : '同步'}${since ? ` ${since} 起发布、` : '不限发布时间、'}${skipThemeFilter ? '' : '符合 AI 六大分类的'}${platformSummaryText}，不限点赞数，自动跳过本人作品与已收录内容，${clearCache ? '清空已跳过记录重新完整扫描。' : '追平上次同步位置后停止。'}`

  function triggerSync() {
    if (!hasBridge || sync?.running || !library) return
    setModalOpen(false)
    start(user, library.items, {
      platforms: selectedPlatforms,
      publishWindow,
      sinceDate: since,
      noDateLimit: publishWindow === 'all',
      skipThemeFilter,
      clearCache,
    })
    if (clearCache) setClearCache(false)
  }

  function handlePlatformKeyDown(event, idx) {
    let nextIdx = -1
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIdx = (idx + 1) % PLATFORM_CHOICES.length
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIdx = (idx - 1 + PLATFORM_CHOICES.length) % PLATFORM_CHOICES.length
    }
    if (nextIdx >= 0) {
      event.preventDefault()
      setPlatformScope(PLATFORM_CHOICES[nextIdx][0])
      radioRefs.current[nextIdx]?.focus()
    }
  }

  function handleWindowKeyDown(event, idx) {
    let nextIdx = -1
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIdx = (idx + 1) % FAVORITE_PUBLISH_WINDOW_OPTIONS.length
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIdx = (idx - 1 + FAVORITE_PUBLISH_WINDOW_OPTIONS.length) % FAVORITE_PUBLISH_WINDOW_OPTIONS.length
    }
    if (nextIdx >= 0) {
      event.preventDefault()
      setPublishWindow(FAVORITE_PUBLISH_WINDOW_OPTIONS[nextIdx].value)
      windowRefs.current[nextIdx]?.focus()
    }
  }

  return <>
    <Button type="button" variant="outline" className="favorite-sync-btn"
      disabled={!library}
      onClick={() => setModalOpen(true)}>
      <FolderSync size={15}/>{own?.running ? (own.stopping ? '正在停止…' : '同步中…') : '一键读取收藏夹'}
    </Button>

    <Modal
      open={modalOpen}
      onOpenChange={setModalOpen}
      title="一键读取收藏夹"
      description={modalDescription}
      footer={<>
        <Button type="button" variant="outline" size="sm" onClick={() => setModalOpen(false)}>取消</Button>
        <Button type="button" size="sm" disabled={!hasBridge || Boolean(sync?.running) || !library} onClick={triggerSync}>
          <FolderSync size={14}/>{sync?.running ? (sync.stopping ? '正在停止…' : '正在同步…') : '开始读取'}
        </Button>
      </>}
    >
      <div className="favorite-sync-modal-body">
        <div className="favorite-sync-section">
          <span className="favorite-sync-label">同步平台</span>
          <div className="favorite-options-platforms" role="radiogroup" aria-label="选择同步平台">
            {PLATFORM_CHOICES.map(([val, label], idx) => {
              const checked = platformScope === val
              return (
                <button
                  key={val}
                  ref={el => { radioRefs.current[idx] = el }}
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  tabIndex={checked ? 0 : -1}
                  onKeyDown={e => handlePlatformKeyDown(e, idx)}
                  onClick={() => setPlatformScope(val)}
                >
                  {label}
                </button>
              )
            })}
          </div>
        </div>

        <div className="favorite-sync-section">
          <span className="favorite-sync-label">发布时间范围</span>
          <div className="favorite-options-platforms" role="radiogroup" aria-label="选择发布时间范围">
            {FAVORITE_PUBLISH_WINDOW_OPTIONS.map((opt, idx) => {
              const checked = publishWindow === opt.value
              return (
                <button
                  key={opt.value}
                  ref={el => { windowRefs.current[idx] = el }}
                  type="button"
                  role="radio"
                  data-window={opt.value}
                  aria-checked={checked}
                  tabIndex={checked ? 0 : -1}
                  onKeyDown={e => handleWindowKeyDown(e, idx)}
                  onClick={() => setPublishWindow(opt.value)}
                >
                  {opt.label}
                </button>
              )
            })}
          </div>
        </div>

        <div className="favorite-sync-section">
          <span className="favorite-sync-label">内容过滤{hasBridge ? '与扫描范围' : ''}</span>
          <div className="favorite-sync-checks">
            <Checkbox
              label={skipThemeCheckboxLabel}
              checked={skipThemeFilter}
              onCheckedChange={v => setSkipThemeFilter(Boolean(v))}
            />
            {hasBridge && (
              <Checkbox
                label="清空本机已跳过记录，重新完整扫描"
                checked={clearCache}
                onCheckedChange={v => setClearCache(Boolean(v))}
              />
            )}
          </div>
        </div>

        {Boolean(sync?.running && !own?.running) && (
          <Alert tone="info" title="已有收藏同步任务正在运行">
            请等待当前收藏同步结束后再发起新的读取。
          </Alert>
        )}

        {!hasBridge && (
          <Alert tone="info" title="请在 Mac 桌面端同步收藏夹">
            网页端无法直接读取本机浏览器收藏，请在 Mac 桌面端打开向量森林工作台，并确认 Ego Lite 已登录对应的小红书或抖音账号。
          </Alert>
        )}
      </div>
    </Modal>

    {own && <div className="favorite-report" role="status">
      <div>
        <strong>{own.error ? '未完成同步' : own.stopped ? '已停止' : own.stopping ? '正在停止本机收藏同步…' : own.running ? '正在同步本机收藏' : partial ? '部分读取' : '同步完成'}
          {!!rows.length && ` · 新增 ${own.saved} 条参考内容`}</strong>
        {!!own.repaired && <span> · 补齐 {own.repaired} 条原帖链接</span>}
        {!!own.saved && <button type="button" onClick={() => { refresh(); showWeek() }}>去参考库查看</button>}
        {own.error && <p>{own.error}</p>}
        {own.install && <a href="https://lite.ego.app/" target="_blank" rel="noreferrer">下载 Ego Lite</a>}
        {!own.error && <p>抖音/小红书 · {activeReportSince} · 不限点赞数 · {own.skipThemeFilter ? '不限主题关键词' : 'AIGC教程、设计教程、VibeCoding教程、AI办公教程、AI内容与其他AI灵感'} · 自动去重归入参考库</p>}
        {rows.map(row => <p key={row.platform}>{row.platform === 'douyin' ? '抖音' : '小红书'} · 已读 {row.read} 条 · {row.message}</p>)}
        {!!rows.length && <p>已收录 {sum('duplicates') + own.repeated} 条 · 已筛除 {sum('filtered') + own.rejected} 条 · 信息不全 {sum('unknown')} 条</p>}
      </div>
      {own.running
        ? <button type="button" disabled={own.stopping} onClick={stopRunningSync}>{own.stopping ? '正在停止' : '停止'}</button>
        : <button type="button" aria-label="关闭同步结果" onClick={() => update(null)}><X size={16}/></button>}
    </div>}
  </>
}
