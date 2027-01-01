import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { FolderSync, X } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { Alert, Checkbox, Modal } from './components/ui/controls.jsx'
import { canonicalPostKey, favoriteKey, favoriteStart, FAVORITE_MIN_LIKES } from './favorite-rules.js'
import { canUserViewModule } from './modules.js'
import { shanghaiDate } from './topic-week.js'

const PLATFORM_CHOICES = [
  ['all', '抖音 + 小红书 + YouTube'],
  ['both', '抖音 + 小红书'],
  ['youtube', '仅 YouTube（点赞+稍后观看）'],
  ['douyin', '仅抖音'],
  ['xiaohongshu', '仅小红书'],
]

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

  const platforms = Array.isArray(syncOptions.platforms) && syncOptions.platforms.length
    ? syncOptions.platforms
    : ['douyin', 'xiaohongshu']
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
    .filter(k => /^(?:douyin:\d{15,21}|xiaohongshu:[\da-f]{24}|youtube:[A-Za-z0-9_-]{11})$/.test(k)))]
  hostBridge.postMessage({
    repair,
    accountId: user.id,
    member: user.name + ' · ' + user.username,
    known,
    platforms,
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
  const [desktopScope, setPlatformScope] = useState('all')
  const hasBridge = Boolean(bridge())
  const platformScope = hasBridge ? desktopScope : 'youtube'
  const [skipThemeFilter, setSkipThemeFilter] = useState(false)
  const [clearCache, setClearCache] = useState(false)
  const [remoteDispatching, setRemoteDispatching] = useState(false)
  const [remoteSuccess, setRemoteSuccess] = useState('')
  const [remoteError, setRemoteError] = useState('')
  const radioRefs = useRef([])

  const selectedPlatforms = platformScope === 'douyin'
    ? ['douyin']
    : platformScope === 'xiaohongshu'
      ? ['xiaohongshu']
      : platformScope === 'youtube'
        ? ['youtube']
        : platformScope === 'both'
          ? ['douyin', 'xiaohongshu']
          : ['douyin', 'xiaohongshu', 'youtube']

  useEffect(() => {
    if ((own?.saved || own?.repaired) && !own.running) refresh()
  }, [own?.running])

  const rows = [own?.douyin, own?.xiaohongshu, own?.youtube].filter(Boolean)
  const sum = key => rows.reduce((total, row) => total + (row[key] || 0), 0)
  const partial = rows.some(row => row.message !== '已读完')
  const since = favoriteStart(shanghaiDate())
  const canDispatchYoutubeNode = canUserViewModule(user, 'topics')
  const canRemoteYoutubeSync = !hasBridge && platformScope === 'youtube' && canDispatchYoutubeNode
  const localLabels = [selectedPlatforms.includes('douyin') && '抖音', selectedPlatforms.includes('xiaohongshu') && '小红书'].filter(Boolean)
  const youtubeMin = (!hasBridge && library?.weeklyHotConfig?.thresholds?.minLikes?.youtube != null)
    ? library.weeklyHotConfig.thresholds.minLikes.youtube
    : FAVORITE_MIN_LIKES.youtube

  async function triggerRemoteYoutubeSync() {
    if (remoteDispatching) return
    setRemoteDispatching(true)
    setRemoteError('')
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'ops.enqueueTask',
          input: {
            kind: 'youtube_favorites',
            ruleMode: 'favorites',
            platforms: ['youtube'],
            title: 'YouTube 点赞与稍后观看同步',
            overseas: { skipThemeFilter: Boolean(skipThemeFilter) },
          },
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || '派发 YouTube 收藏同步失败')
      setRemoteError('')
      setRemoteSuccess('已派发 Mac mini 读取 YouTube「赞过的视频」与「稍后观看」，抓取完成后将自动归入参考库。')
      setModalOpen(false)
    } catch (err) {
      setRemoteSuccess('')
      setRemoteError(err?.message || '派发 YouTube 收藏同步失败，请稍后重试')
    } finally {
      setRemoteDispatching(false)
    }
  }

  function triggerSync() {
    if (canRemoteYoutubeSync) {
      void triggerRemoteYoutubeSync()
      return
    }
    if (!hasBridge || sync?.running || !library) return
    setRemoteError('')
    setRemoteSuccess('')
    setModalOpen(false)
    start(user, library.items, {
      platforms: selectedPlatforms,
      skipThemeFilter,
      clearCache,
    })
    if (clearCache) setClearCache(false)
  }

  function handlePlatformKeyDown(event, idx) {
    if (!hasBridge) return
    let nextIdx = -1
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIdx = (idx + 1) % PLATFORM_CHOICES.length
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIdx = (idx - 1 + PLATFORM_CHOICES.length) % PLATFORM_CHOICES.length
    }
    if (nextIdx >= 0) {
      event.preventDefault()
      setRemoteError('')
      setPlatformScope(PLATFORM_CHOICES[nextIdx][0])
      radioRefs.current[nextIdx]?.focus()
    }
  }

  return <>
    <Button type="button" variant="outline" className="favorite-sync-btn"
      disabled={!library}
      onClick={() => {
        setRemoteError('')
        setModalOpen(true)
      }}>
      <FolderSync size={15}/>{own?.running ? (own.stopping ? '正在停止…' : '同步中…') : '读取收藏夹'}
    </Button>

    <Modal
      open={modalOpen}
      onOpenChange={open => {
        if (open) setRemoteError('')
        setModalOpen(open)
      }}
      title="同步收藏夹"
      footer={<>
        <Button type="button" variant="outline" size="sm" onClick={() => setModalOpen(false)}>取消</Button>
        <Button type="button" size="sm" disabled={(!hasBridge && !canRemoteYoutubeSync) || Boolean(sync?.running) || remoteDispatching || !library} onClick={triggerSync}>
          <FolderSync size={14}/>{remoteDispatching ? '正在派发…' : sync?.running ? (sync.stopping ? '正在停止…' : '正在同步…') : '同步到参考库'}
        </Button>
      </>}
    >
      <div className="favorite-sync-modal-body">
        <div className="favorite-sync-section">
          <span className="favorite-sync-label">同步平台</span>
          <div className="favorite-options-platforms" role="radiogroup" aria-label="选择同步平台">
            {hasBridge ? PLATFORM_CHOICES.map(([val, label], idx) => {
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
                  onClick={() => {
                    setRemoteError('')
                    setPlatformScope(val)
                  }}
                >
                  {label}
                </button>
              )
            }) : <>
              <button type="button" role="radio" aria-checked="true">YouTube</button>
              <button type="button" role="radio" aria-checked="false" disabled>抖音 · 桌面端</button>
              <button type="button" role="radio" aria-checked="false" disabled>小红书 · 桌面端</button>
            </>}
          </div>
        </div>

        {localLabels.length > 0 && <div className="favorite-sync-range">
          <strong>{localLabels.join('、')}收藏</strong>
          <span>最低点赞数<b>{FAVORITE_MIN_LIKES.douyin} 赞</b></span>
          <span>发布时间<b>{since} 起</b></span>
        </div>}
        {selectedPlatforms.includes('youtube') && <div className="favorite-sync-range">
          <strong>YouTube 点赞与稍后观看</strong>
          <span>最低点赞数<b>{youtubeMin} 赞</b></span>
          <span>发布时间<b>不限</b></span>
        </div>}
        <div className="favorite-sync-checks">
          <Checkbox
            label="只同步符合 AI 选题方向的内容"
            disabled={remoteDispatching}
            checked={!skipThemeFilter}
            onCheckedChange={v => setSkipThemeFilter(!v)}
          />
          {hasBridge && (
            <Checkbox
              label="清空本机已跳过记录，完整重新扫描"
              checked={clearCache}
              onCheckedChange={v => setClearCache(Boolean(v))}
            />
          )}
        </div>

        {Boolean(sync?.running && !own?.running) && (
          <Alert tone="info" title="已有收藏同步任务正在运行">
            请等待当前收藏同步结束后再发起新的读取。
          </Alert>
        )}

        <Alert tone={hasBridge || canRemoteYoutubeSync ? 'info' : 'warning'}>
          {hasBridge
            ? '通过本机 Ego Lite 读取，去重后加入参考库。请先在 Ego Lite 登录所选平台。'
            : canRemoteYoutubeSync
              ? '通过 Mac mini 读取，去重后加入参考库。请先在这台 Mac mini 上登录 YouTube。'
              : '当前账号无同步权限，请联系管理员开启选题中台权限。'}
        </Alert>
        {remoteError && !hasBridge && (
          <Alert tone="error" title="派发失败">
            {remoteError}
          </Alert>
        )}
      </div>
    </Modal>

    {remoteSuccess && !own && !modalOpen && (
      <div className="favorite-report" role="status">
        <div>
          <strong>YouTube 点赞与稍后观看同步</strong>
          <p>{remoteSuccess}</p>
        </div>
        <button type="button" aria-label="关闭同步结果" onClick={() => setRemoteSuccess('')}><X size={16}/></button>
      </div>
    )}

    {own && <div className="favorite-report" role="status">
      <div>
        <strong>{own.error ? '未完成同步' : own.stopped ? '已停止' : own.stopping ? '正在停止本机收藏同步…' : own.running ? '正在同步本机收藏' : partial ? '部分读取' : '同步完成'}
          {!!rows.length && ` · 新增 ${own.saved} 条参考内容`}</strong>
        {!!own.repaired && <span> · 补齐 {own.repaired} 条原帖链接</span>}
        {!!own.saved && <button type="button" onClick={() => { refresh(); showWeek() }}>去参考库查看</button>}
        {own.error && <p>{own.error}</p>}
        {own.install && <a href="https://lite.ego.app/" target="_blank" rel="noreferrer">下载 Ego Lite</a>}
        {!own.error && <p>抖音/小红书 {since} 起发布 ≥2000 赞 · YouTube ≥500 赞（不限上传时间） · {own.skipThemeFilter ? '不限主题关键词' : 'AIGC教程、设计教程、VibeCoding教程、AI办公教程、AI内容与其他AI灵感'} · 自动去重归入参考库</p>}
        {rows.map(row => <p key={row.platform}>{row.platform === 'douyin' ? '抖音' : row.platform === 'youtube' ? 'YouTube' : '小红书'} · 已读 {row.read} 条 · {row.message}</p>)}
        {!!rows.length && <p>已收录 {sum('duplicates') + own.repeated} 条 · 已筛除 {sum('filtered') + own.rejected} 条 · 信息不全 {sum('unknown')} 条</p>}
      </div>
      {own.running
        ? <button type="button" disabled={own.stopping} onClick={stopRunningSync}>{own.stopping ? '正在停止' : '停止'}</button>
        : <button type="button" aria-label="关闭同步结果" onClick={() => update(null)}><X size={16}/></button>}
    </div>}
  </>
}
