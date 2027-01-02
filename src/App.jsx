import { usePreventWindowFileDrop } from './FileDrop.jsx'
import './theme.css'
import './components/ui/orca.css'
import './style.css'
import { Badge as UIBadge } from './components/ui/badge.jsx'
import { Card } from './components/ui/card.jsx'
import { Button } from './components/ui/button.jsx'
import { BrandMark, BrandWordmark } from './components/BrandMark.jsx'
import React, { Activity, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { coldResource, preloadPage, preparePage, resourceKeyForPage, scheduleIdlePreload } from './page-data.js'
import { watchRefresh } from './background-refresh.js'
import { createRoot } from 'react-dom/client'
import { ConfirmationProvider } from './components/ui/confirm.jsx'
import * as Dialog from '@radix-ui/react-dialog'
import { Activity as MonitorIcon, BarChart3, Bell, Blocks, BookOpen, Bot, CalendarDays, Check, ChevronDown, CircleCheck, Clapperboard, Clock, Download, FolderKanban, GitBranch, Layers3, LayoutGrid, List, ListFilter, MessageSquarePlus, Mic, PanelLeftClose, PanelLeftOpen, Pencil, Plus, Receipt, RefreshCw, Search, Smartphone, Sparkles, TrendingUp, UserRound, Users, WandSparkles, X } from 'lucide-react'
import { categories, colors, dateRange, kinds, monthLabel, projectCategories, projectOwnerIds, projectStates, shortDate, stageEnd, stagePeriod, stageStart, stageStates, todayDate, reviewKinds, videoReviewLink } from './model.js'
import { WORKBENCH_SECTIONS, canManageTeamOps, canUserViewModule, getUserVisibleModules, isUserSuperAdmin, sameVisibleModules } from './modules.js'
import { Editor, ExternalLink, options, OwnerOptions, projectFieldLabels } from './editors.jsx'
import CooperationSync from './CooperationSync.jsx'
import WechatBusiness from './WechatBusiness.jsx'
import Timeline from './Timeline.jsx'
import VideoReview, { VideoDropButton } from './VideoReview.jsx'
import { CoverWorkspace } from './Creation.jsx'
import HotBoardWorkspace from './HotBoardWorkspace.jsx'
import TopicLibrary from './TopicLibrary.jsx'
import TrafficTagsDialog from './TrafficTagsDialog.jsx'
import TopicMeetingDialog, { MeetingIndicator } from './TopicMeetingDialog.jsx'
import { useTopicMeetingsState } from './topic-meetings-state.js'
import ReviewWorkspace from './ReviewWorkspace.jsx'
import { AccountControl, AccountProvider, ThemeQuickToggle, consumeInitialWorkbenchPrefetch, useAccount } from './Account.jsx'
import Analytics from './Analytics.jsx'
import ProjectStudio from './ProjectStudio.jsx'
import { isStudioStepChange, notificationStudioRoute, studioProjectForRoute, studioRoute, studioStepKey } from './studio-navigation.js'
import { latestStageVideo, linkedStepKey, stageTypesFor } from './studio-model.js'
import { runLocalPlan } from './ProjectPlans.jsx'
import { hasNativeCliBridge, setPreferredLocalCli } from './local-cli-bridge.js'
import AgentDock from './AgentDock.jsx'
import { AttendanceWorkspace, ExpensesWorkspace } from './TeamOps.jsx'
import FeedbackWorkspace from './FeedbackWorkspace.jsx'
import OpsMonitorWorkspace from './OpsMonitor.jsx'
import SkillLibrary from './SkillLibrary.jsx'
import SkillSyncNotifier from './SkillSyncNotifier.jsx'
import DeviceAgentBridge from './DeviceAgentBridge.jsx'
import {
  CollabToolbar,
  OverviewWorkspace,
  countCarryoverProjects,
  filterCollabProjects,
} from './CollabViews.jsx'
import {
  MobileNotificationButton,
  NotificationCenter,
  PersistentToastStack,
  SidebarNotificationButton,
} from './Notifications.jsx'
import {
  countUnreadNotifications,
  deriveNotifications,
  dismissAllToastNotifications,
  dismissToastNotification,
  emptyNotificationState,
  loadNotificationState,
  markAllNotificationsRead,
  markNotificationRead,
  reconcileNotificationState,
  saveNotificationState,
} from './notifications.js'

const pages = [
  ['overview', '项目总览', LayoutGrid, '按月查看项目分布、排期状态与负责人。'],
  ['studio', '项目协作', FolderKanban, '按项目交接选题、脚本、视频、封面和发布资料。'],
  ['timeline', '排期甘特图', GitBranch, '一条时间条看总排期，菱形标出已安排的阶段。'],
  ['review', '审片中台', Clapperboard, '在线逐帧批注视频版本、核对修改清单与审核状态。'],
  ['topics', '选题中台', BookOpen, '查看团队收集的选题灵感与对标参考视频。'],
  ['meetings', '会议记录', Mic, '选题会历史、投屏与会议结论。'],
  ['hotboard', '热点榜单', TrendingUp, '按周查看 AI 相关创作、作者涨粉与热门话题。'],
  ['cover', '封面与文案', WandSparkles, '用脚本生成封面和文案，或上传底图快速排版。'],
  ['skills', 'Skill 库', Blocks, '查看团队 Skill，同步到本机。'],
  ['analytics', '数据看板', BarChart3, '查看各平台的整体表现、账号增长和作品数据。'],
  ['expenses', '报销', Receipt, '提交有发票或无发票报销。'],
  ['attendance', '请假加班', Clock, '填报加班工时与休假申请。'],
  ['feedback', '问题反馈', MessageSquarePlus, '提交工作台问题、体验优化与功能建议，随时跟进处理进度。'],
  ['monitor', '运维监控', MonitorIcon, '设备与云服务、监控平台、任务配置、队列运行记录与身份配置。'],
]
// 会议记录有独立地址，沿用选题中台的访问权限，与服务端保持一致。
const sectionPages = WORKBENCH_SECTIONS.map(({ label, modules }) => [
  label, modules.flatMap(key => key === 'topics' ? ['topics', 'meetings'] : [key]),
])
const emptyFilters = { owner: '', type: '', status: '', query: '' }
const projectScopedPages = new Set(['studio', 'review', 'cover', 'analytics'])

const currentRoute = () => {
  const route = location.hash.slice(1)
  return pages.some(page => page[0] === route.split('/')[0]) ? route : 'overview'
}

const mobilePrimaryTabs = [
  ['overview', '总览', LayoutGrid],
  ['studio', '协作', FolderKanban],
  ['review', '审片', Clapperboard],
  ['topics', '选题', BookOpen],
]
const mobileSecondaryLabels = {
  timeline: '甘特图',
  meetings: '会议记录',
  hotboard: '热榜',
  cover: '封面',
  skills: 'Skill',
  analytics: '看板',
  expenses: '报销',
  attendance: '请假加班',
  feedback: '问题反馈',
  monitor: '运维监控',
}

const INSTALLERS = [
  {
    key: 'android',
    title: '安卓手机',
    desc: '支持从相册上传视频和报销凭证，可保持登录。',
    url: '/downloads/workbench-android.apk',
    downloadName: '向量森林工作台-安卓版.apk',
    btnLabel: '下载安卓安装包 (.apk)',
  },
  {
    key: 'ios',
    title: 'iPhone 和 iPad',
    desc: '用 Safari 下载后，打开「设置」里的「已下载描述文件」，轻点「安装」。',
    url: '/downloads/workbench-ios.mobileconfig',
    downloadName: undefined,
    btnLabel: '下载苹果安装包 (.mobileconfig)',
  },
  {
    key: 'mac',
    title: 'Mac 电脑',
    desc: '支持 Apple 芯片和 Intel 芯片，可连接本机的 ChatGPT、Antigravity 和 LibTV。',
    url: '/downloads/workbench-macos.dmg',
    downloadName: '向量森林工作台-线上团队版.dmg',
    btnLabel: '下载 Mac 客户端 (.dmg)',
  },
]

function detectDevicePlatform() {
  if (typeof navigator === 'undefined') return { target: '', isWeChat: false }
  const ua = navigator.userAgent || ''
  const isWeChat = /MicroMessenger/i.test(ua)
  const target = /Android/i.test(ua)
    ? 'android'
    : /iPhone|iPad|iPod/i.test(ua)
      ? 'ios'
      : /Macintosh|Mac OS X/i.test(ua)
        ? 'mac'
        : ''
  return { target, isWeChat }
}

function isRunningStandalone() {
  if (typeof window === 'undefined') return false
  return Boolean(
    window.WorkbenchMobileApp ||
    window.navigator?.standalone ||
    window.matchMedia?.('(display-mode: standalone)').matches ||
    window.webkit?.messageHandlers?.localCli
  )
}

function WorkspacePage({ active, children }) {
  const [mounted, setMounted] = useState(active)
  if (active && !mounted) setMounted(true)
  return mounted ? <Activity mode={active ? 'visible' : 'hidden'}>{children}</Activity> : null
}

function App() {
  usePreventWindowFileDrop()
  const { user, setUser, openAccount, pages: store } = useAccount()
  const [data, setData] = useState(null)
  const [problem, setProblem] = useState('')
  const [route, setRoute] = useState(currentRoute)
  const [page, reviewStageId, reviewVideoId, legacyStep] = route.split('/')
  const studioStep = page === 'studio' ? studioStepKey(reviewVideoId, legacyStep) : undefined
  const [studioProjectId, setStudioProjectId] = useState('')
  const [month, setMonth] = useState(null)
  const [includeCarryover, setIncludeCarryover] = useState(true)
  const [filters, setFilters] = useState(emptyFilters)
  const [editor, setEditor] = useState(null)
  const [toast, setToast] = useState(null)
  const [narrowScreen] = useState(() => matchMedia('(max-width: 860px), (pointer: coarse) and (orientation: landscape) and (max-height: 500px)'))
  const [narrow, setNarrow] = useState(() => narrowScreen.matches)
  const phone = Boolean(window.WorkbenchMobileApp || /Android|iPhone|iPod|Mobile/i.test(navigator.userAgent))
  const showAssistant = !phone && !narrow
  const [agentOpen, setAgentOpen] = useState(false)
  const [topicPanel, setTopicPanel] = useState(null)
  const [compactNav, setCompactNav] = useState(() => localStorage.getItem('workbench-compact-nav') === '1')
  function toggleNavigation() {
    setCompactNav(!compactNav)
    localStorage.setItem('workbench-compact-nav', compactNav ? '0' : '1')
  }
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  const sheetHistoryPushed = useRef(false)
  const sheetDragY = useRef(null)
  const sheetClose = useRef(null)
  const sheetToggle = useRef(null)
  useEffect(() => {
    const resize = () => {
      setNarrow(narrowScreen.matches)
      if (narrowScreen.matches) setAgentOpen(false)
      else if (sheetHistoryPushed.current) closeMobileSheet()
    }
    narrowScreen.addEventListener('change', resize)
    return () => narrowScreen.removeEventListener('change', resize)
  }, [narrowScreen])
  const [installOpen, setInstallOpen] = useState(false)
  const [installPrompt, setInstallPrompt] = useState(null)
  const [installerReady, setInstallerReady] = useState({ android: null, ios: true, mac: null })
  const [standalone, setStandalone] = useState(isRunningStandalone)
  const [quickJumpOpen, setQuickJumpOpen] = useState(false)
  const [quickQuery, setQuickQuery] = useState('')
  const [agentWidth, setAgentWidth] = useState(() => {
    const saved = Number(localStorage.getItem('workbench-agent-width'))
    return Number.isFinite(saved) && saved >= 300 && saved <= 760 ? saved : 370
  })
  const [reviewContext, setReviewContext] = useState(null)
  const [reviewTarget, setReviewTarget] = useState(null)
  const [opsAlertCount, setOpsAlertCount] = useState(0)
  const [opsWarningCount, setOpsWarningCount] = useState(0)
  const [opsWarningSummary, setOpsWarningSummary] = useState('')
  const [notifyOpen, setNotifyOpen] = useState(false)
  const [notifyState, setNotifyState] = useState(emptyNotificationState)
  const notifyStateRef = useRef({ userId: '', state: emptyNotificationState() })
  const writing = useRef(false)
  const lastUserIdRef = useRef(undefined)
  const search = useRef()
  const monthOnce = useRef(null)

  function getActiveNotifyState(userId) {
    if (!userId) return emptyNotificationState()
    if (notifyStateRef.current.userId !== userId) {
      const loaded = loadNotificationState(userId)
      notifyStateRef.current = { userId, state: loaded }
    }
    return notifyStateRef.current.state
  }

  function commitNotifyState(userId, nextState) {
    if (!userId) return
    notifyStateRef.current = { userId, state: nextState }
    saveNotificationState(userId, nextState)
    setNotifyState(nextState)
  }

  function updateData(next) {
    setData(current => current && current.revision > next.revision ? current : next)
  }

  const dataRef = useRef(null)
  dataRef.current = data

  async function refresh(signal, forceReplace = false) {
    let next = null
    const prefetched = !forceReplace && !dataRef.current ? consumeInitialWorkbenchPrefetch() : null
    if (prefetched) {
      const preRes = await prefetched
      if (signal?.aborted) return null
      if (preRes?.status === 200 && preRes.data) {
        if (!user?.id || !preRes.data.currentAccount?.id || preRes.data.currentAccount.id === user.id) {
          next = preRes.data
        }
      }
    }
    if (!next) {
      const curData = dataRef.current
      const curActor = lastUserIdRef.current
      const headers = !forceReplace && curData && Number.isFinite(curData.revision) && curActor
        ? { 'X-VF-Since-Revision': String(curData.revision), 'X-VF-Since-Actor': curActor }
        : undefined
      const response = await fetch('/api/workbench', { signal, ...(headers ? { headers } : {}) })
      if (response.status === 401 || response.status === 403) {
        setEditor(null)
        setData(null)
        setUser(null)
        return null
      }
      if (!response.ok) throw new Error('暂时无法读取工作台')
      next = await response.json()
    }
    const account = next.currentAccount
    if (account) {
      setUser(current => (
        current?.id === account.id
        && current.name === account.name
        && current.username === account.username
        && current.role === account.role
        && current.roleId === account.roleId
        && current.roleName === account.roleName
        && Boolean(current.isSuperAdmin) === Boolean(account.isSuperAdmin)
        && sameVisibleModules(current.visibleModules, account.visibleModules)
      ) ? current : account)
    }
    if (next.opsAlert && canUserViewModule(account || user, 'monitor')) {
      setOpsAlertCount(Number(next.opsAlert?.unresolvedErrorCount) || 0)
      setOpsWarningCount(Number(next.opsAlert?.warningCount) || 0)
      setOpsWarningSummary(next.opsAlert?.warningSummary || '')
    } else if (!next.unchanged || !canUserViewModule(account || user, 'monitor')) {
      setOpsAlertCount(0)
      setOpsWarningCount(0)
      setOpsWarningSummary('')
    }
    if (next.unchanged && dataRef.current) {
      setProblem('')
      return dataRef.current
    }
    setData(current => {
      if (forceReplace || !current) return next
      // 若另一标签页切换了登录账号，即使 revision 未变也必须替换以刷新 canDelete 权限标记
      if (lastUserIdRef.current && account?.id && lastUserIdRef.current !== account.id) return next
      return current.revision >= next.revision ? current : next
    })
    lastUserIdRef.current = account?.id || null
    if (!monthOnce.current && Array.isArray(next.projects)) {
      const current = todayDate().slice(0, 7)
      const months = [...new Set(next.projects.map(project => project.month))].sort()
      monthOnce.current = months.includes(current) ? current : months.at(-1) || current
      setMonth(monthOnce.current)
    }
    setProblem('')
    return next
  }

  const previousRoute = useRef(route)
  const positions = useMemo(() => new Map(), [store])
  const pending = useRef(null)
  const [opening, setOpening] = useState('')

  function cancelOpen() {
    pending.current?.abort()
    pending.current = null
    setOpening('')
  }

  function closeMobileSheet(fromPopState = false) {
    setMobileNavOpen(false)
    if (!fromPopState && sheetHistoryPushed.current) {
      sheetHistoryPushed.current = false
      try { history.back() } catch {}
    } else {
      sheetHistoryPushed.current = false
    }
  }

  function openMobileSheet() {
    setMobileNavOpen(true)
    if (!sheetHistoryPushed.current && typeof history !== 'undefined') {
      try {
        history.pushState({ vfMobileSheet: true }, '')
        sheetHistoryPushed.current = true
      } catch {}
    }
  }

  function showRoute(next) {
    setRoute(next)
    setEditor(null)
    sheetHistoryPushed.current = false
    setMobileNavOpen(false)
  }

  const visibleModuleList = useMemo(
    () => (user ? getUserVisibleModules(user) : pages.filter(([id]) => id !== 'monitor').map(([id]) => id)),
    [user],
  )
  const visibleModuleSet = useMemo(() => {
    const ids = new Set(visibleModuleList)
    if (ids.has('topics')) ids.add('meetings')
    return ids
  }, [visibleModuleList])
  const visiblePages = useMemo(
    () => pages.filter(([key]) => visibleModuleSet.has(key)).map(item =>
      item[0] === 'monitor' && !isUserSuperAdmin(user)
        ? [...item.slice(0, 3), '设备与云服务、监控平台、任务配置与队列运行记录。']
        : item),
    [visibleModuleSet, user],
  )
  const visibleSections = useMemo(
    () => sectionPages
      .map(([label, keys]) => [label, keys.filter(key => visibleModuleSet.has(key))])
      .filter(([, keys]) => keys.length > 0),
    [visibleModuleSet],
  )
  const visibleMobilePrimaryTabs = useMemo(
    () => mobilePrimaryTabs.filter(([key]) => visibleModuleSet.has(key)),
    [visibleModuleSet],
  )
  const fallbackPage = visiblePages[0]?.[0] || 'overview'
  const canViewMonitor = canUserViewModule(user, 'monitor')
  const canViewSkills = canUserViewModule(user, 'skills')
  const canViewReview = visibleModuleSet.has('review')
  const canViewStudio = visibleModuleSet.has('studio')
  const canUseNotifications = canViewReview || canViewStudio
  const manageOps = canManageTeamOps(user)
  const visibleModulesKey = visibleModuleList.join(',')

  function warmDestination(destination) {
    if (!user || !data) return
    if (!visibleModuleSet.has(destination)) return
    const key = resourceKeyForPage(destination)
    if (!key || (key === 'ops' && !manageOps)) return
    const entry = store(key)
    if (!entry.preloaded && !entry.prepared && !entry.inflight) {
      void preloadPage(store, key)
    }
  }

  async function navigate(next) {
    cancelOpen()
    const destination = next.split('/')[0]
    if (user && !visibleModuleSet.has(destination)) {
      showRoute(fallbackPage)
      return
    }
    const key = user && data && (manageOps || resourceKeyForPage(destination) !== 'ops') && coldResource(store, destination)
    // 命中本机 IndexedDB 暂存、后台空闲预加载或悬停预热时 key 为 null，0ms 同步秒切；
    // 仅在全新冷启动首包仍在途中时复用飞行中请求完成后切入，确保不闪空态且慢响应不抢回已改点的页面。
    if (key) {
      const controller = new AbortController()
      pending.current = controller
      setOpening(destination)
      try {
        const status = await preparePage(store, key, controller.signal)
        if (controller.signal.aborted) return
        if (status === 401) {
          setEditor(null)
          setUser(null)
          return
        }
        if (status) throw new Error('读取失败')
      } catch {
        if (!controller.signal.aborted) notify('暂时无法打开该栏目，请重新点击', true)
        return
      } finally {
        if (pending.current === controller) {
          pending.current = null
          setOpening('')
        }
      }
    }
    showRoute(next)
  }

  function followLink(event) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    const link = event.target.closest('a[href^="#"]')
    if (!link || link.target || link.hasAttribute('download')) return
    const next = link.hash.slice(1)
    const key = next.split('/')[0]
    if (!pages.some(item => item[0] === key)) return
    event.preventDefault()
    if (user && !visibleModuleSet.has(key)) {
      notify('当前身份暂无该模块访问权限', true)
      return
    }
    if (link.matches('.mobile-app-tile') && next === route) {
      closeMobileSheet()
      return
    }
    if (link.matches('.navitem, .mobile-app-tile, .mobile-tab')) selectNav(key)
    navigate(next)
  }

  useLayoutEffect(() => {
    const before = previousRoute.current
    previousRoute.current = route
    if (currentRoute() !== route && history.state?.vfMobileSheet) history.replaceState(null, '', '#' + route)
    else if (currentRoute() !== route) history.pushState(null, '', '#' + route)
    else if (location.hash && location.hash !== '#' + route) history.replaceState(null, '', '#' + route)
    if (before !== route && !isStudioStepChange(before, route)) {
      window.scrollTo(0, positions.get(route) || 0)
    }
    const remember = () => positions.set(route, window.scrollY)
    window.addEventListener('scroll', remember, { passive: true })
    return () => window.removeEventListener('scroll', remember)
  }, [route, positions])

  useLayoutEffect(() => {
    cancelOpen()
    return () => pending.current?.abort()
  }, [store])

  useEffect(() => {
    const restoration = history.scrollRestoration
    history.scrollRestoration = 'manual'
    const changePage = () => {
      cancelOpen()
      const next = currentRoute()
      if (location.hash && location.hash !== '#' + next) {
        history.replaceState(null, '', '#' + next)
      }
      showRoute(next)
    }
    const onPopState = () => {
      if (sheetHistoryPushed.current) {
        closeMobileSheet(true)
      }
    }
    addEventListener('hashchange', changePage)
    addEventListener('popstate', onPopState)
    return () => {
      removeEventListener('hashchange', changePage)
      removeEventListener('popstate', onPopState)
      history.scrollRestoration = restoration
    }
  }, [])

  // 手机功能抽屉打开时锁定底层页面滚动
  useEffect(() => {
    if (!mobileNavOpen || typeof document === 'undefined') return
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    sheetClose.current?.focus({ preventScroll: true })
    const toggle = sheetToggle.current
    return () => {
      document.body.style.overflow = prev
      if (document.activeElement === document.body) toggle?.focus({ preventScroll: true })
    }
  }, [mobileNavOpen])

  useEffect(() => {
    const onKeyDown = event => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (event.key === 'Escape' && mobileNavOpen) {
        closeMobileSheet()
        return
      }
      if (mobileNavOpen || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return
      if (document.querySelector('[role="dialog"][data-state="open"], [role="dialog"][aria-modal="true"], dialog[open], [role="alertdialog"][data-state="open"], .vf-menu')) return
      const closingAssistant = event.shiftKey && event.target.closest?.('.agent-composer')
      if (!closingAssistant && event.target.closest?.('input, textarea, select, [contenteditable="true"]')) return
      if (showAssistant && event.shiftKey) {
        event.preventDefault()
        if (user) setAgentOpen(value => !value)
        return
      }
      if (!event.shiftKey) {
        if (!quickJumpOpen && typeof document !== 'undefined' && document.querySelector('[role="dialog"]')) return
        event.preventDefault()
        if (['overview', 'timeline'].includes(page) && search.current) {
          search.current.focus()
          search.current.select?.()
        } else if (user) {
          setQuickQuery('')
          setQuickJumpOpen(open => !open)
        }
      }
    }
    const onBeforeInstall = event => {
      event.preventDefault()
      setInstallPrompt(event)
    }
    const onInstalled = () => {
      setInstallPrompt(null)
      setStandalone(true)
      setInstallOpen(false)
    }
    addEventListener('keydown', onKeyDown)
    addEventListener('beforeinstallprompt', onBeforeInstall)
    addEventListener('appinstalled', onInstalled)
    return () => {
      removeEventListener('keydown', onKeyDown)
      removeEventListener('beforeinstallprompt', onBeforeInstall)
      removeEventListener('appinstalled', onInstalled)
    }
  }, [mobileNavOpen, page, user, showAssistant])

  // 打开下载弹窗时自动探测各平台安装包是否已部署上架，未发布的自动置灰防止进入 404
  useEffect(() => {
    if (!installOpen) return
    const controller = new AbortController()
    for (const item of INSTALLERS) {
      fetch(item.url, { method: 'HEAD', signal: controller.signal })
        .then(res => {
          const ct = (res.headers.get('content-type') || '').toLowerCase()
          const ok = res.ok && !ct.includes('text/html') && !ct.includes('text/plain')
          setInstallerReady(prev => ({ ...prev, [item.key]: ok }))
        })
        .catch(() => {
          if (!controller.signal.aborted) setInstallerReady(prev => ({ ...prev, [item.key]: false }))
        })
    }
    return () => controller.abort()
  }, [installOpen])

  // 账号退出或切换时完整重置筛选、月份、选中项目与旧账号数据缓存，并加载当前账号通知已读/关闭状态
  useEffect(() => {
    setEditor(null)
    setNotifyOpen(false)
    if (!user) {
      notifyStateRef.current = { userId: '', state: emptyNotificationState() }
      setNotifyState(emptyNotificationState())
      lastUserIdRef.current = null
      monthOnce.current = null
      setData(null)
      setMonth(null)
      setFilters(emptyFilters)
      setStudioProjectId('')
      setAgentOpen(false)
      setOpsAlertCount(0)
      setOpsWarningCount(0)
      setOpsWarningSummary('')
      setReviewContext(null)
      setReviewTarget(null)
      setProblem('')
    } else if (user?.id) {
      setNotifyState(getActiveNotifyState(user.id))
      if (lastUserIdRef.current && lastUserIdRef.current !== user.id) {
        monthOnce.current = null
        setFilters(emptyFilters)
        setStudioProjectId('')
        setData(null)
      }
      if (hasNativeCliBridge()) {
        fetch('/api/workbench?agents=1')
          .then(r => r.ok ? r.json() : null)
          .then(res => {
            const def = (res?.agents || []).find(item => item.id === res?.defaultId)
            if (def) setPreferredLocalCli(def)
          })
          .catch(() => {})
      }
    }
  }, [user?.id ?? user])

  // 当未登录访客停留在运维路由，或已登录用户的可见模块变化 / 直接打开无权限路由时，自动跳回首个可见模块
  useEffect(() => {
    if (user === undefined) return
    if (user === null) {
      if (page === 'monitor') {
        if (typeof history !== 'undefined') {
          try { history.replaceState(null, '', '#overview') } catch {}
        }
        showRoute('overview')
      }
      return
    }
    if (!visibleModuleSet.has(page)) {
      if (typeof history !== 'undefined') {
        try { history.replaceState(null, '', '#' + fallbackPage) } catch {}
      }
      showRoute(fallbackPage)
    }
  }, [user === undefined ? 'loading' : (user?.id || 'guest'), visibleModulesKey, page, fallbackPage])

  const hasHomeData = Boolean(data)
  useEffect(() => {
    if (!user?.id || !hasHomeData) return
    const controller = new AbortController()
    const allowedPages = manageOps ? visibleModuleList : visibleModuleList.filter(id => resourceKeyForPage(id) !== 'ops')
    scheduleIdlePreload(store, { activePage: page, allowedPages, signal: controller.signal })
    return () => controller.abort()
  }, [user?.id, hasHomeData, visibleModulesKey, manageOps, store])

  useEffect(() => {
    if (!user || !canViewStudio) return
    const onSync = ({ detail }) => {
      notify(<>{detail.message} · <a style={{textDecoration:'underline'}} href={'#' + notificationStudioRoute(detail)} onClick={() => setToast(null)}>查看项目任务</a></>)
    }
    window.addEventListener('vf-production-sync', onSync)
    return () => window.removeEventListener('vf-production-sync', onSync)
  }, [user?.id, canViewStudio])

  const reviewing = page === 'review' || page === 'studio'
  useEffect(() => {
    if (!user) return
    const controller = new AbortController()
    const sync = () => {
      if (writing.current) return
      refresh(controller.signal).catch(error => {
        if (error.name !== 'AbortError') setProblem(error.message)
      })
    }
    if (!data) sync()
    const stop = watchRefresh(sync, reviewing ? 3000 : 8000)
    return () => { controller.abort(); stop() }
  }, [user?.id, reviewing])

  const notifications = useMemo(
    () => (user && data && canUseNotifications ? deriveNotifications(data, { currentUser: user, canViewStudio }) : []),
    [data, user, canViewStudio, canUseNotifications]
  )
  const effectiveNotifyState = user?.id
    ? (notifyStateRef.current.userId === user.id ? notifyState : getActiveNotifyState(user.id))
    : emptyNotificationState()
  const activeToasts = useMemo(() => {
    if (!notifications.length || !effectiveNotifyState.activeToastKeys?.length) return []
    const byKey = new Map(notifications.map(item => [item.key, item]))
    return effectiveNotifyState.activeToastKeys
      .map(key => byKey.get(key))
      .filter(item => item && item.isToastValid && !item.superseded)
  }, [notifications, effectiveNotifyState.activeToastKeys])
  const unreadNotifyCount = useMemo(
    () => countUnreadNotifications(notifications, effectiveNotifyState.readKeys, user),
    [notifications, effectiveNotifyState.readKeys, user]
  )

  // 站内常驻 Toast 与通知中心对账：支持提审/退回修改/审核通过多条并行队列，已处理或撤回自动移除
  useEffect(() => {
    if (!data || !user?.id) return
    const current = getActiveNotifyState(user.id)
    const reconciled = reconcileNotificationState(current, notifications, user, canViewStudio)
    if (reconciled.changed) {
      commitNotifyState(user.id, reconciled.state)
    }
    if (reconciled.newlyArrived.length > 0) {
      const primary = reconciled.newlyArrived[0]
      const total = reconciled.newlyArrived.length
      const title = total > 1 ? `有 ${total} 条新动态` : primary.title
      const body = `${primary.actorName ? primary.actorName + ' ' : ''}${primary.actionVerb}「${primary.projectName} · ${primary.stageKind}」${total > 1 ? ` 等 ${total} 条` : ''}`
      try {
        window.webkit?.messageHandlers?.notify?.postMessage({ title, body })
      } catch {}
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        try { new Notification(title, { body }) } catch {}
      }
    }
  }, [data?.revision, user?.id, notifications])

  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => setToast(null), 4500)
    return () => clearTimeout(timer)
  }, [toast])

  function notify(message, danger = false) {
    setToast({ message, danger })
  }

  const topicMeetingState = useTopicMeetingsState({
    user,
    active: visibleModuleSet.has('topics') && (page === 'topics' || page === 'meetings'),
    recordsPage: page === 'meetings' && visibleModuleSet.has('topics'),
    onOpenTopics: () => { if (page === 'meetings') navigate('topics') },
    refreshAuth: refresh,
    onNotify: notify,
  })

  async function save(action, id, input) {
    if (writing.current) throw new Error('上一项修改正在保存，请稍后重试')
    writing.current = true
    try {
      let currentRevision = data.revision
      const localPlan = hasNativeCliBridge()
      let response = await fetch('/api/workbench', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, id, input, revision: currentRevision, localPlan }),
      })
      let next = await response.json()
      if (response.status === 409 && next.code !== 'SCHEDULE_IMPACT_CONFIRM_REQUIRED') {
        const latest = await refresh()
        if (!id && latest && Number.isFinite(latest.revision)) {
          response = await fetch('/api/workbench', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, id, input, revision: latest.revision, localPlan }),
          })
          next = await response.json()
        }
      } else if (response.status === 401) {
        await refresh()
      }
      if (!response.ok) throw Object.assign(new Error(next.error || '暂时无法保存'), { code: next.code, scheduleImpact: next.scheduleImpact })
      if (next.localPlan) {
        const task = next.localPlan
        delete next.localPlan
        void runLocalPlan(task, request).catch(error => notify(error.message, true))
      }
      updateData(next)
      if (action === 'project.save' && !id && month && month !== input.month) setMonth(input.month)
      if (action === 'project.save' && !id) {
        const created = next.projects.at(-1)
        setStudioProjectId(created.id)
        if (page === 'studio') {
          const first = created.workflow?.steps?.script ? 'script' : created.workflow?.steps?.brief ? 'brief' : undefined
          navigate(studioRoute(created.id, first))
        }
      }
      if (action === 'project.delete') {
        if (studioProjectId === id) setStudioProjectId('')
        if (page === 'studio') navigate('studio')
      }
      const stepMessage = input?.confirm
        ? ({ topic: '已定题', publish: '已登记发布', retrospective: '已完成复盘' }[input.key] || '已确认交付')
        : ['topic', 'brief', 'share'].includes(input?.key) ? '已更新项目资料' : '草稿已保存'
      if (next.titleWarning) notify('项目已保存，飞书标题未同步。' + next.titleWarning, true)
      else notify({
        'project.save': '项目已保存',
        'project.delete': '项目已删除',
        'stage.save': '阶段已保存',
        'stage.delete': '阶段已删除',
        'workflow.cover': '已保存到项目',
        'workflow.copyDraft': '标题和文案已同步到项目',
        'workflow.work': input?.detach ? '已解除作品关联' : '作品已关联项目',
        'workflow.sync': '正在同步项目资料',
        'workflow.step': stepMessage,
        'workflow.skip': input?.skip ? '已标记跳过本步骤' : '已恢复本步骤',
        'workflow.ackUpstream': '已确认知晓上游变更',
      }[action] || '草稿已保存')
      return next
    } finally {
      writing.current = false
    }
  }

  async function request(action, input) {
    const response = await fetch('/api/workbench', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, input }) })
    const result = await response.json()
    if (response.status === 401) await refresh()
    if (!response.ok) throw Object.assign(new Error(result.error || '操作失败，请稍后重试'), { scheduleImpact: result.scheduleImpact })
    return result
  }

  const months = useMemo(() => [...new Set([month, ...(data?.projects || []).map(project => project.month)].filter(Boolean))].sort().reverse(), [data, month])
  const carryoverCount = useMemo(() => countCarryoverProjects(data?.projects || [], month), [data?.projects, month])
  const projectsForMonth = useMemo(() => filterCollabProjects(data?.projects || [], { month, includeCarryover }), [data?.projects, month, includeCarryover])
  const filtered = useMemo(() => filterCollabProjects(data?.projects || [], { month, includeCarryover, filters }), [data?.projects, month, includeCarryover, filters])
  const owner = id => {
    const index = data?.members.findIndex(member => member.id === id)
    return index >= 0 ? data.members[index] : null
  }
  const filter = (key, value) => setFilters(current => ({
    ...current,
    ...(key === 'node' ? { status: '' } : key === 'status' ? { node: '' } : {}),
    [key]: value,
  }))
  const editProject = (record, field) => setEditor({ type: 'project', record, field, month: month || todayDate().slice(0, 7) })
  const editStage = (project, record, date, period) => setEditor({ type: 'stage', project, record, date, period })
  const activePage = visiblePages.find(item => item[0] === page) || visiblePages[0] || pages[0]

  const studioRouteId = page === 'studio' ? reviewStageId : ''
  const selectedStudio = data && studioProjectForRoute(data.projects, studioRouteId, studioProjectId, projectsForMonth)
  const explicitStudioMissing = Boolean(studioRouteId && data && !selectedStudio)
  // 总览、排期和外部深链也能直接进入项目，返回协作栏目时沿用最近打开的有效项目。
  useEffect(() => {
    if (canViewStudio && page === 'studio' && selectedStudio?.id) setStudioProjectId(selectedStudio.id)
  }, [canViewStudio, page, selectedStudio?.id])
  const selectedCoverId = reviewStageId === '~' ? '' : reviewStageId || studioProjectId
  const pendingReviewCount = notifications.filter(item =>
    item.isPending && (item.type === 'submitted' || item.type === 'final')).length
  const isSecondaryMobilePage = !visibleMobilePrimaryTabs.some(([key]) => key === page)
  const sections = visibleSections

  function selectProject(id, tab) {
    setStudioProjectId(id)
    navigate(tab + (id ? '/' + id : tab === 'cover' ? '/~' : ''))
  }

  function selectStudioStep(key) {
    if (!selectedStudio) return
    navigate(studioRoute(selectedStudio.id, key))
  }

  function triggerInstall() {
    closeMobileSheet()
    setInstallOpen(true)
  }

  function openNotificationTarget(item, studioOnly = false) {
    if (!item || !user?.id) return
    commitNotifyState(user.id, markNotificationRead(getActiveNotifyState(user.id), item.key))
    setNotifyOpen(false)
    closeMobileSheet()
    const liveStage = data?.stages?.find(entry => entry.id === item.stageId)
    const hasLiveVideo = Boolean(liveStage?.videos?.some(entry => entry.id === item.videoId))
    if (!studioOnly && hasLiveVideo && canViewReview) {
      setStudioProjectId(item.projectId)
      setReviewTarget({ projectId: item.projectId, stageId: item.stageId, videoId: item.videoId })
      navigate('review')
      return
    }
    if (canViewStudio && data?.projects?.some(entry => entry.id === item.projectId)) {
      setStudioProjectId(item.projectId)
      navigate(notificationStudioRoute(item))
      return
    }
    if (!studioOnly && canViewReview) {
      navigate('review')
      return
    }
    notify(canViewStudio ? '找不到这个项目' : '当前身份暂无项目协作访问权限', true)
  }

  async function confirmNativeInstall() {
    if (!installPrompt) return
    installPrompt.prompt()
    const choice = await installPrompt.userChoice.catch(() => null)
    if (choice?.outcome === 'accepted') {
      setInstallPrompt(null)
      setInstallOpen(false)
    }
  }

  const contextId = {
    studio: selectedStudio?.id,
    review: reviewContext?.projectId,
    cover: selectedCoverId,
    analytics: reviewStageId,
  }[page]

  function navHref(key) {
    if (page === key) return '#' + route
    if (contextId && key === 'studio' && page !== 'studio') {
      const step = page === 'review'
        ? linkedStepKey(reviewContext?.stageKind)
        : { cover: 'cover', analytics: 'retrospective' }[page]
      return '#' + studioRoute(contextId, step)
    }
    if (contextId && ['cover', 'analytics'].includes(key)) return '#' + key + '/' + contextId
    return '#' + key
  }

  function selectNav(key) {
    if (page === 'review' || !contextId || key !== 'review') return
    if (!['aroll', 'fine'].includes(studioStep)) {
      setReviewTarget({ projectId: contextId })
      return
    }
    const stages = data.stages.filter(item => item.projectId === contextId)
    const latest = latestStageVideo(stages, studioStep)
    const stage = latest?.stage || stages.find(item => stageTypesFor(studioStep).includes(item.kind))
    setReviewTarget({ projectId: contextId, stageId: stage?.id, videoId: latest?.video.id })
  }

  let standaloneReview = null
  let standaloneReviewInfo = null
  if (page === 'review' && reviewStageId && data && user && canViewReview) {
    const stage = data.stages.find(item => item.id === reviewStageId)
    const video = stage?.videos?.find(item => item.id === reviewVideoId)
    const project = stage && data.projects.find(item => item.id === stage.projectId)
    if (stage && video && project) {
      standaloneReviewInfo = {
        projectId: project.id,
        projectName: project.name,
        stageId: stage.id,
        stageKind: stage.kind,
        videoId: video.id,
        videoName: video.name,
      }
    }
    standaloneReview = stage && video && project
      ? <><VideoReview key={video.id} stage={stage} project={project} video={video}
          reworkOwner={owner(video.review?.rework?.ownerId)?.name} refreshAuth={refresh} onReviewUpdated={updateData}/><AccountControl floating/></>
      : <div className="standalone-missing"><Card className="standalone-missing-card"><h1>找不到这版视频</h1><Button asChild><a href="#review">返回审片中台</a></Button></Card></div>
  }

  const activeReviewCtx = standaloneReviewInfo || reviewContext
  const activeContextProject = page === 'review'
    ? (activeReviewCtx?.projectId ? { id: activeReviewCtx.projectId, name: activeReviewCtx.projectName } : null)
    : page === 'studio'
      ? (selectedStudio ? { id: selectedStudio.id, name: selectedStudio.name } : null)
      : projectScopedPages.has(page) && contextId
        ? data?.projects.find(p => p.id === contextId) || null
        : null

  // 仅在真正与单项目关联的栏目传递 projectId，选题中台/报销/请假/Skill 库等独立页面不再误传默认项目
  const agentContext = {
    page,
    pageTitle: activePage[1],
    projectId: activeContextProject?.id || '',
    projectName: activeContextProject?.name || '',
    ...(page === 'topics' && topicPanel?.partition ? {
      topicPartition: topicPanel.partition,
    } : {}),
    ...(page === 'review' && activeReviewCtx ? {
      stageId: activeReviewCtx.stageId,
      stageKind: activeReviewCtx.stageKind,
      videoId: activeReviewCtx.videoId,
      videoName: activeReviewCtx.videoName,
    } : {}),
    summary: [
      activePage[1],
      page === 'topics' && topicPanel?.partition ? (topicPanel.partition === '选题' ? '选题库' : '参考库') : '',
      activeContextProject?.name ? `项目「${activeContextProject.name}」` : '',
      page === 'review' && activeReviewCtx?.videoName ? `视频「${activeReviewCtx.videoName}」` : '',
      month && page === 'overview' ? `月份 ${month}` : '',
    ].filter(Boolean).join(' · '),
  }

  function changeAgentWidth(nextWidth) {
    const max = Math.max(360, Math.min(760, Math.floor(window.innerWidth * 0.5)))
    const clamped = Math.max(300, Math.min(max, Math.round(nextWidth)))
    setAgentWidth(clamped)
    localStorage.setItem('workbench-agent-width', String(clamped))
  }

  const showNewProject = ['studio', 'overview', 'timeline'].includes(page) && (page !== 'studio' || selectedStudio || explicitStudioMissing)
  const navAction = compactNav ? '展开导航' : '收起导航'
  const deviceInfo = useMemo(detectDevicePlatform, [])
  const orderedInstallers = useMemo(() => {
    if (!deviceInfo.target) return INSTALLERS
    return [...INSTALLERS].sort((a, b) => (a.key === deviceInfo.target ? -1 : b.key === deviceInfo.target ? 1 : 0))
  }, [deviceInfo.target])

  const quickPages = useMemo(() => {
    const q = quickQuery.trim().toLowerCase()
    return visiblePages.filter(([, label, , desc]) => !q || `${label} ${desc}`.toLowerCase().includes(q))
  }, [quickQuery, visiblePages])

  const quickProjects = useMemo(() => {
    if (!visibleModuleSet.has('studio')) return []
    const q = quickQuery.trim().toLowerCase()
    return (data?.projects || [])
      .filter(p => !q || `${p.name} ${p.month} ${p.status}`.toLowerCase().includes(q))
      .slice(0, 8)
  }, [data?.projects, quickQuery, visibleModuleSet])

  const workspace = <div onClick={followLink} className={'workspace' + (compactNav ? ' is-compact' : '') + (showAssistant && agentOpen && user ? ' has-agent-dock' : '') + (mobileNavOpen ? ' is-mobile-nav-open' : '')}
    style={standaloneReview ? { display: 'none' } : showAssistant && agentOpen && user ? { '--agent-dock-width': agentWidth + 'px' } : undefined} key={user?.id || 'guest'}>
    <aside className="sidebar" id="workspace-navigation">
      <div className="sidebar-head">
        <a className="brand" href={'#' + fallbackPage} aria-label="向量森林 · 返回首页" title={compactNav ? '向量森林 · 返回首页' : undefined}>
          <span className="brand-mark"><BrandMark size={28}/></span>
          <BrandWordmark height={17}/>
        </a>
        <button type="button" className="nav-toggle" aria-expanded={!compactNav} aria-controls="workspace-navigation" aria-label={navAction} title={navAction} onClick={toggleNavigation}>
          {compactNav ? <PanelLeftOpen size={17}/> : <PanelLeftClose size={17}/>}
        </button>
      </div>
      <nav aria-label="工作台">
        {sections.map(([section, keys]) => <React.Fragment key={section}>
          <span className="studio-nav-group">{section}</span>
          {pages.filter(([key]) => keys.includes(key)).map(([key, label, Icon]) => {
            const hasOpsError = key === 'monitor' && opsAlertCount > 0
            const hasOpsWarning = key === 'monitor' && !hasOpsError && opsWarningCount > 0
            const warnLabel = opsWarningSummary || `${opsWarningCount} 条运行提醒`
            const navTitle = hasOpsError
              ? (compactNav ? `${label}（${opsAlertCount} 条未处理报错）` : `${opsAlertCount} 条未处理报错`)
              : hasOpsWarning
                ? (compactNav ? `${label}（${warnLabel}）` : warnLabel)
                : (compactNav ? label : undefined)
            return <a key={key}
              href={navHref(key)} aria-busy={opening === key || undefined} title={navTitle} aria-label={label}
              onPointerEnter={() => warmDestination(key)} onFocus={() => warmDestination(key)}
              aria-current={page === key ? 'page' : undefined} className={'navitem' + (page === key ? ' active' : '')}>
              <Icon size={17}/><span>{label}</span>
              {key === 'meetings' && <MeetingIndicator meetingState={topicMeetingState}/>}
              {key === 'review' && pendingReviewCount > 0 && <em className="nav-badge">{pendingReviewCount}</em>}
              {hasOpsError && <i className="nav-alert-dot" role="status" title={`${opsAlertCount} 条未处理报错`} aria-label={`${opsAlertCount} 条未处理报错`}/>}
              {hasOpsWarning && <i className="nav-alert-dot is-warning" role="status" title={warnLabel} aria-label={warnLabel}/>}
            </a>
          })}
        </React.Fragment>)}
      </nav>
      {user && canUseNotifications && (
        <SidebarNotificationButton
          unreadCount={unreadNotifyCount}
          open={notifyOpen}
          compact={compactNav}
          onClick={() => setNotifyOpen(value => !value)}
        />
      )}
      {!standalone && <button type="button" className="sidebar-download-entry" aria-label="下载客户端" title="下载客户端" onClick={triggerInstall}>
        <Smartphone size={16}/><span>下载客户端</span>
      </button>}
      <AccountControl compact={compactNav}/>
    </aside>
    <div className="main" inert={mobileNavOpen}>
      <div className="topbar">
        <div className="topbar-lead">
          <a href={'#' + fallbackPage} className="mobile-app-brand" aria-label="向量森林 · 返回首页"><BrandMark size={26}/></a>
          <div className="breadcrumbs">
            <h1>{activePage[1]}</h1>
          </div>
        </div>
        <div className="topbar-actions">
          {user && data && problem && (
            <button type="button" className="topbar-sync-warn" onClick={() => refresh().catch(err => setProblem(err.message))} title={problem}>
              <RefreshCw size={12}/><span>同步异常 · 重试</span>
            </button>
          )}
          {user && page === 'monitor' && canViewMonitor && <TrafficTagsDialog/>}
          <ThemeQuickToggle/>
          {user && canUseNotifications && (
            <MobileNotificationButton
              unreadCount={unreadNotifyCount}
              open={notifyOpen}
              onClick={() => setNotifyOpen(value => !value)}
            />
          )}
          {user && showAssistant && (
            <Button aria-pressed={agentOpen} variant={agentOpen ? 'secondary' : 'ghost'} size="sm" className="topbar-agent-btn"
              onClick={() => setAgentOpen(value => !value)} aria-label="AI 助手" title="打开 AI 助手 (⌘⇧K)">
              <Bot size={16}/><span>AI 助手</span>
            </Button>
          )}
          {showNewProject && <Button size="sm" className="topbar-new-btn" onClick={() => editProject()} disabled={!data || !user}><Plus size={15}/><span className="hide-text-xs">新建项目</span><span className="show-text-xs">新建</span></Button>}
          <button type="button" className="mobile-account-pill" onClick={openAccount} aria-label={user ? `账号：${user.name}` : '登录账号'}>
            {user ? <span className="mobile-account-avatar">{user.name.slice(-2)}</span> : <UserRound size={16}/>}
          </button>
        </div>
        {opening && <div className="topbar-loading-bar" role="progressbar" aria-label="正在加载栏目数据"/>}
      </div>
      <main className={'content' + (page === 'review' ? ' is-review-page' : '')}>
        {user === undefined ? <Card className="panel empty">正在确认登录状态…</Card>
        : user === null ? <Card className="panel account-welcome"><h2>登录后开始协作</h2><p>你的选题、修改意见和操作记录会自动保留姓名与账号，手机与电脑端同时在线同步。</p><div className="account-welcome-actions"><Button onClick={openAccount}>登录账号</Button>{!standalone && <Button variant="outline" onClick={triggerInstall}><Download size={15}/>下载客户端</Button>}</div></Card>
        : data ? <>
          {visibleModuleSet.has('review') && (
            <WorkspacePage active={page === 'review' && !standaloneReview}>
              <ReviewWorkspace projects={data.projects} stages={data.stages} members={data.members} refreshAuth={refresh} onUpdated={updateData} save={save} request={request} newProject={() => editProject()} editStage={editStage} onContextChange={setReviewContext} initialTarget={reviewTarget} onTargetConsumed={() => setReviewTarget(null)} refreshProblem={problem}/>
            </WorkspacePage>
          )}
          {visibleModuleSet.has('studio') && (
            <WorkspacePage active={page === 'studio'}>
              {explicitStudioMissing ? (
                <Card className="panel empty">
                  <FolderKanban size={28}/>
                  <strong>找不到这个项目</strong>
                  <p>该链接对应的项目可能已被删除，或项目编号有误。为避免误改其他项目，未自动跳转。</p>
                  <div className="account-welcome-actions">
                    <Button size="sm" variant="outline" onClick={() => navigate(fallbackPage)}>返回首页</Button>
                    {data.projects[0] && <Button size="sm" onClick={() => selectProject(data.projects[0].id, 'studio')}>打开现有项目</Button>}
                  </div>
                </Card>
              ) : (
                <ProjectStudio project={selectedStudio} projects={data.projects} stages={data.stages} members={data.members}
                  canViewReview={canViewReview} stepKey={studioStep} onProject={id => selectProject(id, 'studio')} onStep={selectStudioStep}
                  editProject={editProject} request={request} save={save} newProject={() => editProject()}/>
              )}
            </WorkspacePage>
          )}
          {visibleModuleSet.has('topics') && (
            <WorkspacePage active={page === 'topics'}>
              <TopicLibrary onPanel={setTopicPanel} projects={data.projects} members={data.members} refreshAuth={refresh} onWorkspaceUpdated={updateData} meetingState={topicMeetingState}/>
            </WorkspacePage>
          )}
          {user && visibleModuleSet.has('meetings') && (
            <TopicMeetingDialog user={user} meetingState={topicMeetingState} standalone={page === 'meetings'}/>
          )}
          {user && visibleModuleSet.has('hotboard') && (
            <WorkspacePage active={page === 'hotboard'}>
              <HotBoardWorkspace key={user.id} request={request} refreshAuth={refresh}/>
            </WorkspacePage>
          )}
          {visibleModuleSet.has('cover') && (
            <WorkspacePage active={page === 'cover'}>
              <CoverWorkspace projects={data.projects} refreshAuth={refresh}
                workspaceProjectId={selectedCoverId} workflow={data.projects.find(project => project.id === selectedCoverId)?.workflow}
                onProjectChange={id => selectProject(id, 'cover')} onCopyDraft={(id, output) => save('workflow.copyDraft', id, output)}
                onSaveOutput={(id, artifacts) => save('workflow.cover', id, artifacts)}/>
            </WorkspacePage>
          )}
          {visibleModuleSet.has('skills') && (
            <WorkspacePage active={page === 'skills'}>
              <SkillLibrary key={`${user?.id}:${user?.isSuperAdmin}`} refreshAuth={refresh}/>
            </WorkspacePage>
          )}
          {visibleModuleSet.has('analytics') && (
            <WorkspacePage active={page === 'analytics'}>
              <Analytics projectId={reviewStageId || ''} projects={data.projects} stages={data.stages} save={save}/>
            </WorkspacePage>
          )}
          {visibleModuleSet.has('expenses') && (
            <WorkspacePage active={page === 'expenses'}>
              <ExpensesWorkspace canManage={manageOps} notify={notify} members={data.members} refreshAuth={refresh}/>
            </WorkspacePage>
          )}
          {visibleModuleSet.has('attendance') && (
            <WorkspacePage active={page === 'attendance'}>
              <AttendanceWorkspace canManage={manageOps} notify={notify} members={data.members} refreshAuth={refresh}/>
            </WorkspacePage>
          )}
          {visibleModuleSet.has('feedback') && (
            <WorkspacePage active={page === 'feedback'}>
              <FeedbackWorkspace refreshAuth={refresh}/>
            </WorkspacePage>
          )}
          {page === 'monitor' && canViewMonitor && (
            <OpsMonitorWorkspace
              active={true}
              refreshAuth={refresh}
              onAlertCountChange={setOpsAlertCount}
              onWarningStateChange={(count, summary) => {
                setOpsWarningCount(Number(count) || 0)
                setOpsWarningSummary(summary || '')
              }}
            />
          )}
          {['overview', 'timeline'].includes(page) && visibleModuleSet.has(page) && (
            <CollabToolbar
              month={month}
              setMonth={setMonth}
              months={months}
              members={data.members}
              filters={filters}
              stages={data.stages}
              onFilter={filter}
              onClearFilters={() => setFilters(emptyFilters)}
              includeCarryover={includeCarryover}
              onToggleCarryover={setIncludeCarryover}
              carryoverCount={carryoverCount}
              searchRef={search}
              page={page}
            />
          )}
          {visibleModuleSet.has('overview') && (
            <WorkspacePage active={page === 'overview'}>
              <OverviewWorkspace
                syncControl={<CooperationSync projects={filtered} request={request} refresh={refresh} editProject={editProject}/>}
                projects={filtered}
                month={month}
                members={data.members}
                filters={filters}
                onFilter={filter}
                onReset={() => { setFilters(emptyFilters); setMonth('') }}
                owner={owner}
                editProject={editProject}
              />
            </WorkspacePage>
          )}
          {visibleModuleSet.has('timeline') && (
            <WorkspacePage active={page === 'timeline'}>
              <Timeline data={data} filters={filters}
                syncControl={page === 'timeline' && user?.isSuperAdmin === true
                  ? <WechatBusiness key={user.id} user={user} projects={data.projects} stages={data.stages} request={request} refresh={refresh}/>
                  : null}
                owner={owner} editProject={editProject} editStage={editStage} save={save} notify={notify}/>
            </WorkspacePage>
          )}
        </> : <Card className="panel empty">{problem ? <><p>{problem}</p><Button variant="outline" onClick={() => refresh().catch(error => setProblem(error.message))}>重新读取</Button></> : '正在读取项目…'}</Card>}
      </main>
    </div>

    <div className={'mobile-sheet-backdrop' + (mobileNavOpen ? ' is-open' : '')} aria-hidden={!mobileNavOpen} onClick={() => closeMobileSheet()}/>
    <section
      className={'mobile-app-sheet' + (mobileNavOpen ? ' is-open' : '')}
      aria-label="全部功能面板"
      aria-hidden={!mobileNavOpen}
      role={mobileNavOpen ? 'dialog' : undefined} aria-modal={mobileNavOpen || undefined} id="mobile-functions"
      inert={!mobileNavOpen}
    >
      <div
        className="mobile-sheet-drag-zone"
        onTouchStart={e => { sheetDragY.current = e.touches?.[0]?.clientY ?? null }}
        onTouchEnd={e => {
          const startY = sheetDragY.current
          sheetDragY.current = null
          const endY = e.changedTouches?.[0]?.clientY ?? null
          if (startY != null && endY != null && endY - startY > 52) closeMobileSheet()
        }}
      >
        <div className="mobile-sheet-grabber" aria-hidden="true"/>
        <div className="mobile-sheet-head">
          <strong>工作台全部功能</strong>
          <button type="button" ref={sheetClose} className="icon-button" aria-label="收起面板" onClick={() => closeMobileSheet()}><X size={18}/></button>
        </div>
      </div>
      <div className="mobile-sheet-sections">
        {sections.map(([sectionName, keys]) => (
          <div className="mobile-sheet-section" key={sectionName}>
            <span className="mobile-sheet-section-title">{sectionName}</span>
            <div className="mobile-sheet-grid">
              {pages.filter(([key]) => keys.includes(key)).map(([key, label, Icon]) => (
                <a key={key} href={navHref(key)} aria-busy={opening === key || undefined}
                  onPointerEnter={() => warmDestination(key)} onTouchStart={() => warmDestination(key)}
                  className={'mobile-app-tile' + (page === key ? ' active' : '')}>
                  <span className="mobile-app-tile-icon">
                    <Icon size={20}/>
                    {key === 'meetings' && <MeetingIndicator meetingState={topicMeetingState}/>}
                    {key === 'review' && pendingReviewCount > 0 && <em>{pendingReviewCount}</em>}
                    {key === 'monitor' && opsAlertCount > 0 && <i className="mobile-tile-dot" title={`${opsAlertCount} 条未处理报错`}/>}
                    {key === 'monitor' && opsAlertCount === 0 && opsWarningCount > 0 && <i className="mobile-tile-dot is-warning" title={opsWarningSummary || '小红书小号运行提醒'}/>}
                  </span>
                  <span>{label}</span>
                </a>
              ))}
            </div>
          </div>
        ))}
      </div>
      <div className="mobile-sheet-foot">
        <button type="button" className="mobile-sheet-action" onClick={() => { closeMobileSheet(); openAccount() }}>
          <span className="mobile-account-avatar">{user ? user.name.slice(-2) : <UserRound size={15}/>}</span>
          <span>{user ? '账号与记录' : '登录账号'}</span>
        </button>
        {user && canUseNotifications && (
          <button type="button" className="mobile-sheet-action" onClick={() => { closeMobileSheet(); setNotifyOpen(true) }}>
            <Bell size={15}/>
            <span>通知中心{unreadNotifyCount > 0 ? ` (${unreadNotifyCount})` : ''}</span>
          </button>
        )}
        {!standalone && <button type="button" className="mobile-sheet-action is-outline" onClick={triggerInstall}>
          <Download size={15}/><span>下载独立客户端</span>
        </button>}
      </div>
    </section>

    <nav className="mobile-bottom-nav" aria-label="手机快捷导航" inert={mobileNavOpen}
      style={{ gridTemplateColumns: `repeat(${visibleMobilePrimaryTabs.length + 1}, minmax(0, 1fr))` }}>
      {visibleMobilePrimaryTabs.map(([key, label, Icon]) => (
        <a key={key} href={navHref(key)} aria-current={page === key ? 'page' : undefined}
          onPointerEnter={() => warmDestination(key)} onTouchStart={() => warmDestination(key)}
          className={'mobile-tab' + (page === key ? ' active' : '')}
          aria-busy={opening === key || undefined}>
          <span className="mobile-tab-icon">
            <Icon size={20}/>
            {key === 'review' && pendingReviewCount > 0 && <em className="mobile-tab-badge">{pendingReviewCount}</em>}
          </span>
          <span>{label}</span>
        </a>
      ))}
      <button type="button" className={'mobile-tab' + (mobileNavOpen || (isSecondaryMobilePage && visibleModuleSet.has(page)) ? ' active' : '')}
        ref={sheetToggle} aria-controls="mobile-functions" aria-expanded={mobileNavOpen} onClick={() => mobileNavOpen ? closeMobileSheet() : openMobileSheet()}>
        <span className="mobile-tab-icon">
          <Layers3 size={20}/>
          {canViewMonitor && opsAlertCount > 0 && <i className="mobile-tab-dot" title={`${opsAlertCount} 条未处理运维报错`}/>}
          {canViewMonitor && opsAlertCount === 0 && opsWarningCount > 0 && <i className="mobile-tab-dot is-warning" title={opsWarningSummary || '小红书小号运行提醒'}/>}
        </span>
        <span>{isSecondaryMobilePage && visibleModuleSet.has(page) ? (mobileSecondaryLabels[page] || '工作台') : '工作台'}</span>
      </button>
    </nav>

    {editor && data && user && <Editor editor={editor} data={data} close={() => setEditor(null)} save={save} onUploaded={setData}/>}
    {user && !phone && <AgentDock key={user.id} topicPanel={page === 'topics' ? topicPanel : null} open={showAssistant && agentOpen} width={agentWidth} onResize={changeAgentWidth} onClose={() => setAgentOpen(false)} context={agentContext} request={request} onDataChanged={refresh}/>}

    <Dialog.Root open={quickJumpOpen} onOpenChange={setQuickJumpOpen}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay"/>
        <Dialog.Content className="dialog-content quick-jump-dialog" aria-describedby={undefined}>
          <Dialog.Title className="sr-only">快速跳转栏目或项目</Dialog.Title>
          <div className="quick-jump-search">
            <Search size={15}/>
            <input autoFocus value={quickQuery} onChange={e => setQuickQuery(e.target.value)} placeholder="搜索工作台栏目或项目名称…"/>
            <kbd>Esc</kbd>
          </div>
          <div className="quick-jump-list">
            {quickPages.length > 0 && <>
              <span className="quick-jump-group">工作台栏目</span>
              {quickPages.map(([key, label, Icon]) => (
                <button key={key} type="button" className="quick-jump-item" onClick={() => { setQuickJumpOpen(false); navigate(navHref(key).slice(1)) }}>
                  <Icon size={15}/><span>{label}</span>{page === key && <small>当前</small>}
                </button>
              ))}
            </>}
            {quickProjects.length > 0 && <>
              <span className="quick-jump-group">直接进入项目协作</span>
              {quickProjects.map(proj => (
                <button key={proj.id} type="button" className="quick-jump-item" onClick={() => { setQuickJumpOpen(false); selectProject(proj.id, 'studio') }}>
                  <FolderKanban size={15}/><span>{proj.name}</span><small>{proj.month} · {proj.status}</small>
                </button>
              ))}
            </>}
            {!quickPages.length && !quickProjects.length && <p className="account-log-empty">没有匹配的栏目或项目</p>}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>

    <Dialog.Root open={installOpen} onOpenChange={setInstallOpen}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay"/>
        <Dialog.Content className="dialog-content install-guide-dialog">
          <div className="dialog-head">
            <Dialog.Title className="install-brand" aria-label="下载向量森林客户端">
              <BrandMark size={36}/><BrandWordmark/><span>客户端下载</span>
            </Dialog.Title>
            <Dialog.Description>用同一账号登录，手机和电脑会自动同步数据。</Dialog.Description>
          </div>
          <Dialog.Close className="icon-button dialog-close" aria-label="关闭安装窗口"><X size={16}/></Dialog.Close>
          {deviceInfo.isWeChat && (
            <div className="install-wechat-tip">
              检测到当前在微信内置浏览器中打开：请点击右上角 <strong>「··· → 在默认浏览器中打开」</strong> 以直接下载安装独立客户端。
            </div>
          )}
          <div className="install-guide-steps">
            {installPrompt && (
              <div className="install-guide-card is-recommended">
                <div className="install-card-head">
                  <strong>直接安装到当前设备桌面</strong>
                  <span className="install-rec-pill">一键安装</span>
                </div>
                <p className="install-card-desc">无需下载安装包，直接通过当前浏览器生成独立全屏应用图标。</p>
                <Button size="sm" onClick={confirmNativeInstall}><Sparkles size={15}/>立即安装桌面应用</Button>
              </div>
            )}
            {orderedInstallers.map(item => {
              const isRec = deviceInfo.target === item.key
              const available = installerReady[item.key] !== false
              const checking = installerReady[item.key] === null
              return (
                <div key={item.key} className={'install-guide-card' + (isRec && available ? ' is-recommended' : '')}>
                  <div className="install-card-head">
                    <strong>{item.title}</strong>
                    {!available ? <span className="install-unavail-pill">暂未上架</span>
                      : isRec ? <span className="install-rec-pill">推荐当前设备</span> : null}
                  </div>
                  <p className="install-card-desc">{item.desc}</p>
                  {available && (
                    <Button asChild size="sm" variant={isRec ? 'default' : 'outline'}>
                      <a href={item.url} download={item.downloadName}><Download size={15}/>{checking ? '正在检查安装包…' : item.btnLabel}</a>
                    </Button>
                  )}
                </div>
              )
            })}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>

    {user && canUseNotifications && (
      <NotificationCenter
        open={notifyOpen}
        onOpenChange={setNotifyOpen}
        compact={compactNav}
        notifications={notifications}
        readKeys={effectiveNotifyState.readKeys}
        currentUser={user}
        onOpenItem={openNotificationTarget}
        onOpenStudio={canViewStudio ? item => openNotificationTarget(item, true) : undefined}
        onMarkRead={key => commitNotifyState(user.id, markNotificationRead(getActiveNotifyState(user.id), key))}
        onMarkAllRead={() => commitNotifyState(user.id, markAllNotificationsRead(getActiveNotifyState(user.id), notifications))}
      />
    )}

    {user && canUseNotifications && !standaloneReview && (
      <PersistentToastStack
        items={activeToasts}
        onOpenItem={openNotificationTarget}
        onDismiss={key => commitNotifyState(user.id, dismissToastNotification(getActiveNotifyState(user.id), key))}
        onDismissAll={keys => commitNotifyState(user.id, dismissAllToastNotifications(getActiveNotifyState(user.id), keys))}
      />
    )}

    {user && !standaloneReview && canViewSkills && (
      <SkillSyncNotifier
        key={user.id}
        user={user}
        onOpenSkills={() => navigate('skills')}
        onToast={notify}
      />
    )}

    {user && !standaloneReview && (
      <DeviceAgentBridge
        user={user}
        currentPage={page}
        canOpenMonitor={canViewMonitor}
        onOpenMonitor={() => navigate('monitor')}
        onToast={notify}
      />
    )}

  </div>
  return <>{workspace}{standaloneReview}
    {toast && <div className={'toast' + (toast.danger ? ' alert' : '')} role="status">{toast.danger ? <X size={16}/> : <Check size={16}/>} {toast.message}</div>}
  </>
}

createRoot(document.querySelector('#root')).render(<AccountProvider><ConfirmationProvider><App/></ConfirmationProvider></AccountProvider>)
