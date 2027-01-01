import { useConfirm } from './components/ui/confirm.jsx'
import { Picker } from './components/ui/Picker.jsx'
import { fileDrop, singleFile } from './FileDrop.jsx'
import { copyPlainText } from './clipboard.js'
import { composeDualReferenceDataUrl, flushCoverReports, hasCoverCodex, runCover } from './cover-agent.js'
import { useAccount, usePageState } from './Account.jsx'
import { watchRefresh } from './background-refresh.js'
import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  ArrowUpRight, Check, CircleOff, Copy, Download, FileText, ImagePlus,
  Image as ImageIcon, Layers, LoaderCircle, PenLine, RefreshCw, RotateCcw, SlidersHorizontal, Sparkles, WandSparkles,
} from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { Card } from './components/ui/card.jsx'
import { Select, Tabs } from './components/ui/controls.jsx'
import CoverLayout from './CoverLayout.jsx'
import {
  coverDocumentUrl, coverDraftKey, coverOutput, coverSourceKey, initialCoverSource,
  loadPersistedUnsavedJob, loadSessionCustomFace,
  readAccountDraft, saveAccountDraft, savePersistedUnsavedJob, saveSessionCustomFace,
} from './cover-draft.js'
import { hasNativeCliBridge, runLocalCliChat } from './local-cli-bridge.js'
import { coverCreative, coverStyleOptions, directionOptions } from '../cover-creative.mjs'
import { PlanSource, useProjectPlans } from './ProjectPlans.jsx'
import './creation.css'

const generalKey = 'general'
const sourceLimit = 12000
const docCacheTtlMs = 3 * 60 * 1000

const sourceTabs = [
  ['title', '标题'],
  ['copy', '文案'],
]

const presetFaces = [
  { id: 'portrait', label: '真人半身', src: '/api/workbench?coverFace=1&facePreset=portrait', contain: false },
  { id: 'cutout', label: '真人头像', src: '/api/workbench?coverFace=1&facePreset=cutout', contain: true },
  { id: 'cartoon', label: '3D 卡通', src: '/api/workbench?coverFace=1&facePreset=cartoon', contain: true },
]

const initialDraft = {
  script: null,
  scriptEdited: false,
  baseProjectScript: '',
  coverTitle: '',
  subtitle: '',
  style: 'auto',
  focus: '',
  highlight: '',
  creativeIdea: '',
  directions: [],
  faceMode: 'default',
  facePreset: 'portrait',
  titles: [],
  selectedTitleIndex: -1,
  copies: [],
  selectedCopyIndex: -1,
  copyManuallyEdited: false,
  copyFromOlderScript: false,
}

function readDataUrlFromFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(new Error('无法读取本次参考图'))
    reader.readAsDataURL(file)
  })
}

async function readCoverReference(url) {
  if (!url) return ''
  if (url.startsWith('data:')) return url
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) })
  if (!response.ok) throw new Error('reference')
  return readDataUrlFromFile(await response.blob())
}

export function CoverWorkspace({ projects, refreshAuth, workspaceProjectId, onProjectChange, workflow, onSaveOutput, onCopyDraft }) {
  const { user } = useAccount()
  const accountId = user?.id || ''
  const [mode, setMode] = useState('ai')
  const [standaloneProject, setStandaloneProject] = useState('')
  const [layoutSeed, setLayoutSeed] = useState(null)
  const [bridgeState, setBridgeState] = useState({ latestAiCover: null, defaultTitle: '', defaultSubtitle: '', titles: [], post: '', docUrl: '', docTitle: '' })
  const documentCache = useRef(new Map())

  const requestedId = (workspaceProjectId ?? standaloneProject) || generalKey
  const project = projects.find(item => item.id === requestedId) || null
  const missingProject = Boolean(requestedId !== generalKey && !project)
  const projectId = requestedId

  function switchProject(id) {
    const next = id === generalKey ? '' : id
    if (onProjectChange) onProjectChange(next)
    else setStandaloneProject(next)
  }

  function openInLayout(seedPayload) {
    setLayoutSeed({ ...seedPayload, nonce: Date.now() })
    setMode('layout')
  }

  const workspaceKey = coverDraftKey(projectId, workflow?.steps?.script?.link || project?.link, accountId)

  return <div className="cover-modes">
    <div className="tabs cover-mode-tabs" role="group" aria-label="封面制作方式">
      <button type="button" className={mode === 'ai' ? 'active' : ''} aria-pressed={mode === 'ai'} onClick={() => setMode('ai')}>AI 生成</button>
      <button type="button" className={mode === 'layout' ? 'active' : ''} aria-pressed={mode === 'layout'} onClick={() => setMode('layout')}>图片排版</button>
    </div>
    <div hidden={mode !== 'ai'}>
      <AICoverWorkspace
        key={workspaceKey}
        accountId={accountId}
        projectId={projectId}
        projects={projects}
        project={project}
        missingProject={missingProject}
        workflow={workflow}
        refreshAuth={refreshAuth}
        switchProject={switchProject}
        documentCache={documentCache.current}
        onSaveOutput={onSaveOutput}
        onCopyDraft={onCopyDraft}
        onOpenInLayout={openInLayout}
        onBridgeStateChange={setBridgeState}
      />
    </div>
    <div hidden={mode !== 'layout'}>
      <CoverLayout
        key={`layout::${accountId}::${projectId}`}
        projectId={projectId}
        projects={projects}
        project={project}
        missingProject={missingProject}
        switchProject={switchProject}
        docUrl={bridgeState.docUrl}
        docTitle={bridgeState.docTitle}
        seed={layoutSeed}
        latestAiCover={bridgeState.latestAiCover}
        defaultTitle={bridgeState.defaultTitle}
        defaultSubtitle={bridgeState.defaultSubtitle}
        titles={bridgeState.titles}
        post={bridgeState.post}
        refreshAuth={refreshAuth}
        onSavedCover={async (savedItem, updatedItems, finalized) => {
          window.dispatchEvent(new CustomEvent('cover-history-updated', { detail: { projectId, item: savedItem, items: updatedItems } }))
          if (finalized && project && !missingProject && onSaveOutput && savedItem) {
            await onSaveOutput(project.id, coverOutput(savedItem, '', '', {
              draftTitles: bridgeState.titles,
              draftCopies: bridgeState.post ? [bridgeState.post] : [],
              existingArtifacts: project.workflow?.artifacts,
            }))
          }
        }}
      />
    </div>
  </div>
}

function sanitizeLoadedCoverDraft(draft) {
  // 精简表单后，强制清除本地历史草稿中残留的隐藏旧字段（副标、视觉主体、视频看点、构图方向），避免它们悄悄参与生成
  return {
    ...draft,
    subtitle: '',
    focus: '',
    highlight: '',
    directions: [],
  }
}

function summarizeConceptIdea(concept) {
  return [concept?.firstSight, concept?.highlight, concept?.idea]
    .map(part => (typeof part === 'string' ? part.trim() : ''))
    .filter(Boolean)
    .join('；')
    .slice(0, 240)
}

function planDraft(plan, concept, script) {
  return {
    planId: plan.id,
    planEdited: false,
    script,
    scriptEdited: false,
    baseProjectScript: script,
    coverTitle: concept.title || '',
    subtitle: '',
    focus: '',
    highlight: '',
    creativeIdea: summarizeConceptIdea(concept),
    directions: [],
    titles: (plan.titles || []).map((text, idx) => ({ angle: `推荐 ${idx + 1}`, text })),
    selectedTitleIndex: -1,
    copies: plan.post ? [{ label: '推荐正文', text: plan.post }] : [],
    selectedCopyIndex: -1,
    copyManuallyEdited: false,
    copyFromOlderScript: false,
  }
}

function AICoverWorkspace({
  accountId, projectId, projects, project, missingProject, workflow, refreshAuth,
  switchProject, documentCache, onSaveOutput, onCopyDraft, onOpenInLayout, onBridgeStateChange,
}) {
  const ask = useConfirm(projectId)
  const projectUrl = coverDocumentUrl(workflow?.steps?.script?.link || project?.link || '')
  const { cover: plan, loading: planLoading, error: planError } = useProjectPlans(project)
  const [shownLink, setDocumentLink] = useState(projectUrl)
  const docUrl = coverDocumentUrl(shownLink)
  const [scriptMode, setScriptMode] = useState(() => initialCoverSource(projectId, projectUrl, accountId))
  const draftKey = coverSourceKey(projectId, shownLink, accountId, scriptMode)

  const [draft, setDraft] = useState(() => {
    const loaded = sanitizeLoadedCoverDraft(readAccountDraft(accountId, draftKey, initialDraft))
    if (loaded.faceMode === 'custom' && !loadSessionCustomFace(accountId, draftKey)) {
      return { ...loaded, faceMode: 'default', facePreset: loaded.facePreset || 'portrait' }
    }
    return loaded
  })

  const [results, setResults] = usePageState('covers.' + draftKey, [])
  const [historyFailed, setHistoryFailed] = useState(false)
  const [selected, setSelected] = usePageState('coverSelection.' + draftKey, '')
  const [customFaceDataUrl, setCustomFaceDataUrl] = useState(() => loadSessionCustomFace(accountId, draftKey))
  const [busy, setBusy] = useState(false)
  const [fillingCreative, setFillingCreative] = useState(false)
  const [saving, setSaving] = useState(false)
  const [finalizing, setFinalizing] = useState(false)
  const { user } = useAccount()
  const [stage, setStage] = useState('')
  const [unsaved, setUnsavedState] = useState(() => loadPersistedUnsavedJob(accountId, draftKey))

  const setUnsaved = useCallback(next => {
    setUnsavedState(next)
    savePersistedUnsavedJob(accountId, draftKey, next)
  }, [accountId, draftKey])

  // Capabilities & engine selection (Desktop Codex vs Local LibTV 2K)
  const [caps, setCaps] = useState(null)
  const [enginePref, setEnginePref] = useState(() => hasCoverCodex() ? 'codex' : 'libtv')
  useEffect(() => {
    let active = true
    fetch('/api/workbench?coverCapabilities=1')
      .then(r => r.ok ? r.json() : null)
      .then(data => {
        if (!active || !data) return
        setCaps(data)
        if (!hasCoverCodex() && data.localServer) setEnginePref('libtv')
      })
      .catch(() => {})
    return () => { active = false }
  }, [])

  // Refine panel state
  const [refineOpen, setRefineOpen] = useState(false)
  const [refineInstruction, setRefineInstruction] = useState('')
  const [refineTitle, setRefineTitle] = useState('')
  const [refineSubtitle, setRefineSubtitle] = useState('')

  useEffect(() => {
    if (!user?.id) return
    const flush = () => flushCoverReports(user.id)
    flush()
    window.addEventListener('online', flush)
    return () => window.removeEventListener('online', flush)
  }, [user?.id])

  const [problem, setProblem] = useState('')
  const [feedback, setFeedback] = useState('')
  const [aiChannelNotice, setAiChannelNotice] = useState('')
  const [copyStatus, setCopyStatus] = useState('')
  const copyTimer = useRef()
  const autoSyncCopyTimer = useRef()
  useEffect(() => () => {
    clearTimeout(copyTimer.current)
    clearTimeout(autoSyncCopyTimer.current)
  }, [])

  const [view, setView] = useState('image')
  const [contentTab, setContentTab] = useState('')
  const lastLink = useRef(projectUrl)
  const sessionDrafts = useRef(new Map())
  const [draftSaveFailed, setDraftSaveFailed] = useState(false)
  const [packaging, setPackaging] = useState(false)
  const [packageError, setPackageError] = useState('')
  const [documentData, setDocumentData] = useState(null)
  const [documentStatus, setDocumentStatus] = useState('')
  const [documentError, setDocumentError] = useState('')
  const [dismissedUpstreamScript, setDismissedUpstreamScript] = useState('')

  const input = useRef(null)
  const lastRead = useRef(null)
  const syncCopy = useRef(onCopyDraft)
  syncCopy.current = onCopyDraft
  const authRefresh = useRef(refreshAuth)
  authRefresh.current = refreshAuth

  const result = results.find(item => item.id === selected) || results[0]
  const hasImage = Boolean(result?.imageUrl)
  const hasCopy = Boolean(result?.titles?.length || result?.post)
  const showImage = hasImage && (!hasCopy || view === 'image')

  // Prioritize latest saved studio script over older cached plan script!
  const latestWorkflowScript = (workflow?.steps?.script?.text || plan?.script || '').slice(0, sourceLimit)
  const projectScript = project && (!docUrl || docUrl === projectUrl) ? latestWorkflowScript : ''
  const scriptText = (documentData?.text ?? draft.script ?? projectScript).slice(0, sourceLimit)

  const hasNewerProjectScript = Boolean(
    project && (!docUrl || docUrl === projectUrl) &&
    latestWorkflowScript.trim() &&
    draft.script !== null &&
    draft.script !== latestWorkflowScript &&
    dismissedUpstreamScript !== latestWorkflowScript &&
    draft.baseProjectScript !== latestWorkflowScript
  )

  // 仅使用界面上可见且用户可编辑的「补充要求」，绝不带入已移除的隐藏字段
  const { creative, directions } = coverCreative({
    firstSight: '',
    highlight: '',
    idea: draft.creativeIdea,
  }, [], { optional: true })

  const pending = busy || saving || finalizing || packaging || fillingCreative
  const titles = Array.isArray(draft.titles) ? draft.titles : []
  const copies = Array.isArray(draft.copies) ? draft.copies : []
  const activeTitleIndex = Number.isInteger(draft.selectedTitleIndex) && draft.selectedTitleIndex >= 0 && draft.selectedTitleIndex < titles.length ? draft.selectedTitleIndex : -1
  const activeCopyIndex = Number.isInteger(draft.selectedCopyIndex) && draft.selectedCopyIndex >= 0 && draft.selectedCopyIndex < copies.length ? draft.selectedCopyIndex : -1
  const confirmedTitle = activeTitleIndex >= 0 ? titles[activeTitleIndex]?.text || '' : ''
  const confirmedCopy = activeCopyIndex >= 0 ? copies[activeCopyIndex]?.text || '' : ''
  const sourceText = scriptText || confirmedCopy || confirmedTitle || copies[0]?.text || titles[0]?.text || ''
  const remaining = Math.max(0, 20 - sourceText.trim().length)
  const needsFace = draft.faceMode === 'custom' && !customFaceDataUrl
  const hasCandidates = Boolean(titles.length || copies.length)
  const visibleTabs = sourceTabs.filter(([key]) => key === 'title' ? titles.length : copies.length)
  const faceLabel = draft.faceMode === 'custom' ? '自定义图片' : draft.faceMode === 'none' ? '不使用' :
    presetFaces.find(face => face.id === draft.facePreset)?.label || presetFaces[0].label
  const extraLabels = [draft.coverTitle?.trim() && '画面大字', draft.creativeIdea?.trim() && '补充要求'].filter(Boolean)

  const codexAvailable = hasCoverCodex()
  const isLocalHostHint = typeof window !== 'undefined' && ['localhost', '127.0.0.1'].includes(window.location?.hostname)
  const localServerAvailable = caps ? Boolean(caps.localServer) : isLocalHostHint
  const libtvLoggedIn = Boolean(caps?.libtv?.loggedIn)
  const localTextAiAvailable = Boolean(hasNativeCliBridge() || localServerAvailable)
  const canGenerateImage = Boolean(codexAvailable || localServerAvailable)
  const activeEngine = (enginePref === 'codex' && codexAvailable) ? 'codex' : (localServerAvailable ? 'libtv' : (codexAvailable ? 'codex' : 'none'))
  const selectedStyleMeta = coverStyleOptions.find(s => s.id === (draft.style || 'auto')) || coverStyleOptions[0]

  // Sync bridge context to CoverLayout tab
  useEffect(() => {
    onBridgeStateChange?.({
      latestAiCover: result || null,
      defaultTitle: draft.coverTitle || result?.coverTitle || confirmedTitle.slice(0, 16) || '',
      defaultSubtitle: result?.subtitle || '',
      titles: confirmedTitle ? [confirmedTitle] : titles.map(t => t.text).filter(Boolean),
      post: confirmedCopy || copies[0]?.text || result?.post || '',
      docUrl,
      docTitle: documentData?.title || project?.name || '',
    })
  }, [onBridgeStateChange, result, draft.coverTitle, confirmedTitle, confirmedCopy, titles, copies, docUrl, documentData?.title, project?.name])

  // Sync refine title defaults when selected cover changes
  useEffect(() => {
    setRefineTitle(result?.coverTitle || '')
    setRefineSubtitle(result?.subtitle || '')
    setRefineInstruction('')
  }, [result?.id])

  // Keep account-scoped editable draft persisted with LRU cap
  useEffect(() => {
    if (draft !== initialDraft && accountId) {
      setDraftSaveFailed(!saveAccountDraft(accountId, draftKey, draft))
    }
  }, [accountId, draftKey, draft])

  const patchDraft = useCallback(partial => {
    setDraft(prev => ({ ...prev, ...(prev.planId ? { planEdited: true } : {}), ...partial }))
  }, [])

  // Listen to layout saves to keep AI history list immediately in sync
  useEffect(() => {
    function onLayoutSaved(e) {
      if (e.detail?.projectId !== projectId) return
      if (Array.isArray(e.detail.items)) {
        setResults(e.detail.items)
        if (e.detail.item?.id) setSelected(e.detail.item.id)
      }
    }
    window.addEventListener('cover-history-updated', onLayoutSaved)
    return () => window.removeEventListener('cover-history-updated', onLayoutSaved)
  }, [projectId, setResults, setSelected])

  useEffect(() => {
    if (!plan && !planLoading && !planError && docUrl === projectUrl && draft.planId && !draft.planEdited) {
      setDraft({ ...initialDraft, faceMode: draft.faceMode, facePreset: draft.facePreset })
      setContentTab('')
      return
    }
    if (plan?.pending || !plan?.concepts?.length || docUrl !== projectUrl || pending) return
    setDraft(prev => {
      if (prev.planId === plan.id || prev.planEdited) return prev
      if (!prev.planId && (prev.scriptEdited || prev.coverTitle || prev.creativeIdea ||
        prev.titles.length || prev.copies.length)) return prev
      return { ...prev, ...planDraft(plan, plan.concepts[0], latestWorkflowScript) }
    })
  }, [plan, planLoading, planError, latestWorkflowScript, docUrl, projectUrl, pending, draft.planId, draft.planEdited])

  async function useConcept(concept) {
    if (draft.planId === plan.id) {
      patchDraft({
        coverTitle: concept.title || draft.coverTitle,
        subtitle: '',
        focus: '',
        highlight: '',
        creativeIdea: summarizeConceptIdea(concept),
        directions: [],
      })
    } else {
      if ((draft.scriptEdited || draft.coverTitle || draft.creativeIdea || hasCandidates) &&
        !await ask({
          title: '替换当前编辑内容？',
          description: '将换成本次脚本和推荐方案。已保存到项目的内容会保留。',
          action: '替换内容',
        })) return
      lastRead.current?.abort()
      setDocumentData(null)
      setDocumentStatus('')
      setDocumentError('')
      patchDraft(planDraft(plan, concept, latestWorkflowScript))
    }
    setContentTab(plan.titles?.length ? 'title' : '')
  }

  function changeDocument(link, mode = scriptMode) {
    setDocumentLink(link)
    setDocumentError('')
    const nextKey = coverSourceKey(projectId, link, accountId, mode)
    if (nextKey === draftKey) return
    // 切换来源时即使本地存储已满或旧记录被容量限制淘汰，也能找回当前编辑内容。
    sessionDrafts.current.set(draftKey, draft)
    lastRead.current?.abort()
    setDocumentData(null)
    setDocumentStatus('')
    setPackageError('')
    setFeedback('')
    setProblem('')
    // Clear previous document's custom face in memory to avoid cross-doc face mismatch!
    const nextFaceData = loadSessionCustomFace(accountId, nextKey)
    setCustomFaceDataUrl(nextFaceData)
    const nextDraft = sanitizeLoadedCoverDraft(sessionDrafts.current.get(nextKey) || readAccountDraft(accountId, nextKey, initialDraft))
    if (nextDraft.faceMode === 'custom' && !nextFaceData) {
      nextDraft.faceMode = 'default'
      nextDraft.facePreset = nextDraft.facePreset || 'portrait'
    }
    setDraft(nextDraft)
    setUnsavedState(loadPersistedUnsavedJob(accountId, nextKey))
    setHistoryFailed(false)
    setView('image')
    setContentTab('')
  }

  const syncProjectCopyDraftIfEligible = useCallback((nextTitles, nextCopies) => {
    if (missingProject || projectId === generalKey || !syncCopy.current) return
    // Do not overwrite the project's candidate copy when testing an unrelated external Feishu doc!
    if (docUrl && projectUrl && docUrl !== projectUrl) return
    const tList = (nextTitles || []).map(t => (typeof t === 'string' ? t : t?.text || '').trim()).filter(Boolean)
    const cList = (nextCopies || []).map(c => (typeof c === 'string' ? c : c?.text || '').trim()).filter(Boolean)
    if (!tList.length && !cList.length) return
    void syncCopy.current(projectId, { titles: tList, copies: cList }).catch(() => {})
  }, [missingProject, projectId, docUrl, projectUrl])

  const scheduleAutoSyncEditedCandidates = useCallback((nextTitles, nextCopies) => {
    clearTimeout(autoSyncCopyTimer.current)
    autoSyncCopyTimer.current = setTimeout(() => {
      syncProjectCopyDraftIfEligible(nextTitles, nextCopies)
    }, 1200)
  }, [syncProjectCopyDraftIfEligible])

  const analyzeScript = useCallback(async rawScript => {
    const clean = (rawScript || '').trim().slice(0, sourceLimit)
    if (clean.length < 10) {
      setPackageError('脚本内容不足 10 字，请先同步飞书脚本或输入内容')
      return
    }
    if (draft.copyManuallyEdited && (titles.length || copies.length)) {
      if (!await ask({
        title: '重新生成？',
        description: '这会覆盖你刚才手动修改过的标题或文案。',
        action: '重新生成', destructive: true,
      })) return
    }
    setPackaging(true)
    setPackageError('')
    try {
      let data = null
      if (hasNativeCliBridge()) {
        try {
          const promptRes = await fetch('/api/workbench', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'content.package', input: { script: clean, promptOnly: true } }),
          })
          const promptPayload = promptRes.ok ? await promptRes.json() : null
          if (promptPayload?.system && promptPayload?.prompt) {
            const cliRes = await runLocalCliChat({ system: promptPayload.system, prompt: promptPayload.prompt })
            const parseRes = await fetch('/api/workbench', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                action: 'content.package',
                input: { rawReply: cliRes.reply || '', provider: '桌面本机 CLI' },
              }),
            })
            if (parseRes.ok) data = await parseRes.json()
          }
        } catch {}
      }
      if (!data) {
        const response = await fetch('/api/workbench', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'content.package', input: { script: clean } }),
        })
        data = await response.json().catch(() => ({}))
        if (response.status === 401) await authRefresh.current?.()
        if (!response.ok) throw new Error(data.error || '本机 AI 分析脚本失败，请检查本机 CLI 登录状态')
      }
      if (data.provider) setAiChannelNotice(`本次文案由 ${data.provider} 生成`)
      patchDraft({
        titles: data.titles || [],
        selectedTitleIndex: -1,
        copies: data.copies || [],
        selectedCopyIndex: -1,
        copyManuallyEdited: false,
        copyFromOlderScript: false,
      })
      setContentTab(data.titles?.length ? 'title' : data.copies?.length ? 'copy' : '')
      syncProjectCopyDraftIfEligible(data.titles, data.copies)
    } catch (error) {
      setPackageError(error.message || 'AI 分析脚本失败，请重试')
    } finally {
      setPackaging(false)
    }
  }, [ask, patchDraft, draft.copyManuallyEdited, titles.length, copies.length, syncProjectCopyDraftIfEligible])

  const autoFillCreative = useCallback(async () => {
    const clean = sourceText.trim().slice(0, sourceLimit)
    if (clean.length < 10) {
      setProblem('请先输入或同步至少 10 字的脚本，再让 AI 自动提炼创意')
      return
    }
    setFillingCreative(true)
    setProblem('')
    try {
      let data = null
      if (hasNativeCliBridge()) {
        try {
          const promptRes = await fetch('/api/workbench', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              action: 'content.creative',
              input: { script: clean, style: draft.style, coverTitle: draft.coverTitle, subtitle: '', promptOnly: true },
            }),
          })
          const promptPayload = promptRes.ok ? await promptRes.json() : null
          if (promptPayload?.system && promptPayload?.prompt) {
            const cliRes = await runLocalCliChat({ system: promptPayload.system, prompt: promptPayload.prompt })
            const parseRes = await fetch('/api/workbench', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                action: 'content.creative',
                input: { rawReply: cliRes.reply || '', script: clean, provider: '桌面本机 CLI' },
              }),
            })
            if (parseRes.ok) data = await parseRes.json()
          }
        } catch {}
      }
      if (!data) {
        const response = await fetch('/api/workbench', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'content.creative',
            input: { script: clean, style: draft.style, coverTitle: draft.coverTitle, subtitle: '' },
          }),
        })
        data = await response.json().catch(() => ({}))
        if (response.status === 401) await authRefresh.current?.()
        if (!response.ok) throw new Error(data.error || '本机 AI 提炼创意失败，请检查 CLI 登录或手动填写')
      }
      patchDraft({
        coverTitle: draft.coverTitle || data.coverTitle || '',
        subtitle: '',
        style: draft.style && draft.style !== 'auto' ? draft.style : (data.style || 'auto'),
        focus: '',
        highlight: '',
        creativeIdea: summarizeConceptIdea(data) || draft.creativeIdea,
        directions: [],
      })
      setFeedback(`已根据脚本自动填入画面主标题与构图创意${data.provider ? ' · ' + data.provider : ''}，可微调后直接生图。`)
    } catch (error) {
      setProblem(error.message || '自动提炼创意失败，你也可以直接点击生成封面或手动输入')
    } finally {
      setFillingCreative(false)
    }
  }, [sourceText, draft.style, draft.coverTitle, draft.creativeIdea, patchDraft])

  const syncDocument = useCallback(async (rawLink, useCache) => {
    const url = rawLink.trim()
    if (!coverDocumentUrl(url)) {
      setDocumentError('请填写有效的飞书云文档或知识库文档链接')
      return
    }
    if (!useCache && draft.scriptEdited && draft.script?.trim() && !await ask({
      title: '读取飞书脚本？',
      description: '这会替换当前编辑的正文。',
      action: '读取并替换',
    })) return
    lastRead.current?.abort()
    const cacheKey = coverDraftKey(projectId, url, accountId)
    const cachedEntry = useCache ? documentCache.get(cacheKey) : null
    const existing = cachedEntry && (Date.now() - cachedEntry.cachedAt < docCacheTtlMs) ? cachedEntry.data : null
    setDocumentError('')
    if (existing) {
      setDocumentData(existing)
      setDocumentStatus('ready')
      patchDraft({
        script: existing.text,
        scriptEdited: false,
        ...(hasCandidates && existing.text !== draft.script ? { copyFromOlderScript: true } : {}),
      })
      return
    }
    const controller = new AbortController()
    lastRead.current = controller
    setDocumentStatus('loading')
    try {
      const response = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          action: 'content.read',
          input: {
            projectId: projectId === generalKey || missingProject ? '' : projectId,
            url,
            extractScript: true,
          },
        }),
      })
      const data = await response.json().catch(() => ({}))
      if (controller.signal.aborted) return
      if (response.status === 401) await authRefresh.current?.()
      if (controller.signal.aborted) return
      if (!response.ok) throw new Error(data.error || '飞书正文暂时无法读取')
      if (typeof data.text !== 'string' || !data.text.trim()) throw new Error('这份飞书文档没有可用于生成的正文')
      documentCache.set(cacheKey, { data, cachedAt: Date.now() })
      setDocumentData(data)
      setDocumentStatus('ready')
      patchDraft({
        script: data.text,
        scriptEdited: false,
        ...(hasCandidates && data.text !== draft.script ? { copyFromOlderScript: true } : {}),
      })
    } catch (error) {
      if (controller.signal.aborted) return
      setDocumentStatus('failed')
      setDocumentError(error.message || '同步失败，请检查飞书文档权限或本机 lark-cli 登录状态')
    }
  }, [ask, documentCache, projectId, accountId, missingProject, patchDraft, hasCandidates, draft.script, draft.scriptEdited])

  // Do NOT block script sync merely because workflow.plans.brief exists! Only check workflow?.plans?.script.
  useEffect(() => {
    if (scriptMode === 'document' && docUrl && docUrl === projectUrl && !draft.scriptEdited && !projectScript && !workflow?.plans?.script) {
      syncDocument(docUrl, true)
    }
    return () => lastRead.current?.abort()
  }, [scriptMode, projectUrl, docUrl, draft.scriptEdited, projectScript, workflow?.plans?.script, syncDocument])

  useEffect(() => {
    if (busy || finalizing) return
    let requestId = 0
    const loadHistory = () => {
      if (document.hidden) return
      const params = new URLSearchParams({ coverHistory: '1', projectId })
      if (docUrl) params.set('docUrl', docUrl)
      const current = ++requestId
      fetch('/api/workbench?' + params.toString())
        .then(r => r.ok ? r.json() : null)
        .then(data => {
          if (current !== requestId) return
          if (!Array.isArray(data?.items)) { setHistoryFailed(true); return }
          setHistoryFailed(false)
          setResults(data.items)
          const finalItem = data.items.find(i => i.isFinal)
          setSelected(prev => data.items.some(i => i.id === prev) ? prev : (finalItem?.id || data.items[0]?.id || ''))
        })
        .catch(() => { if (current === requestId) setHistoryFailed(true) })
    }
    loadHistory()
    const stop = watchRefresh(loadHistory, 15000)
    return () => {
      requestId++
      stop()
    }
  }, [projectId, docUrl, busy, finalizing, setResults, setSelected])

  function updateDraft(key, val) {
    patchDraft({ [key]: val })
  }

  const buildProjectPayload = useCallback((coverRecord, copyOnly = false) => {
    const base = copyOnly
      ? {
          titles: titles.map(item => item.text).filter(Boolean),
          post: confirmedCopy || copies[0]?.text || '',
        }
      : coverRecord
    return coverOutput(base, confirmedTitle, confirmedCopy, {
      draftTitles: titles,
      draftCopies: copies,
      copyManuallyEdited: draft.copyManuallyEdited,
      existingArtifacts: project?.workflow?.artifacts,
    })
  }, [titles, copies, confirmedTitle, confirmedCopy, draft.copyManuallyEdited, project?.workflow?.artifacts])

  const autoSaveFinalToProject = useCallback(async (finalRecord) => {
    if (!project || missingProject || !onSaveOutput || !finalRecord) return false
    try {
      await onSaveOutput(project.id, buildProjectPayload({ ...finalRecord, isFinal: true }, false))
      return true
    } catch {
      return false
    }
  }, [project, missingProject, onSaveOutput, buildProjectPayload])

  async function runCodexCoverTask(options, { autoSyncIfFinal = false } = {}) {
    setProblem('')
    setFeedback('')
    setBusy(true)
    try {
      const { item, notice, cancelled } = await runCover({ ...options, actorId: user.id, status: setStage })
      if (cancelled) return
      setUnsaved(null)
      setResults(prev => [item, ...prev.filter(r => r.id !== item.id)])
      setSelected(item.id)
      setView('image')
      if (autoSyncIfFinal && item?.isFinal) {
        const synced = await autoSaveFinalToProject(item)
        setFeedback((notice || '横版已保存 · 本机 Codex CLI') + (synced ? `（已自动同步到「${project.name}」）` : ''))
      } else {
        setFeedback(notice || '封面已保存 · 本机 Codex CLI（已加载黄白封面 8 套风格规范）')
      }
    } catch (error) {
      if (error.unsaved) setUnsaved(error.unsaved)
      setProblem(error.message)
    } finally {
      setBusy(false)
      setStage('')
    }
  }

  async function runLocalLibtvTask(payload) {
    setProblem('')
    setFeedback('')
    setBusy(true)
    setStage('正在调用本机 LibTV 2K 生成封面（按黄白封面 8 套风格规范）…')
    try {
      const response = await fetch('/api/workbench?cover=generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const item = await response.json().catch(() => ({}))
      if (response.status === 401) await refreshAuth?.()
      if (!response.ok) throw new Error(item.error || '本机 LibTV 生图失败')
      setResults(prev => [item, ...prev.filter(r => r.id !== item.id)])
      setSelected(item.id)
      setView(item.imageUrl ? 'image' : 'copy')
      if (item.imageUrl) {
        setFeedback(`封面已生成并保存 · ${item.engine || '本机 LibTV 2K'}（风格：${item.style || '自动匹配'}）`)
      } else {
        setProblem(item.warning || '本机生图未返回图片，请检查终端 libtv 登录状态')
      }
    } catch (error) {
      setProblem(error.message || '本机生图失败，请重试')
    } finally {
      setBusy(false)
      setStage('')
    }
  }

  useEffect(() => {
    if (!unsaved?.reconnect || pending) return
    const resume = () => runCodexCoverTask({ retry: unsaved })
    window.addEventListener('online', resume, { once: true })
    return () => window.removeEventListener('online', resume)
  }, [unsaved, pending])

  async function downloadCover(event, url) {
    if (!hasCoverCodex() || url.endsWith('.webp')) return
    event.preventDefault()
    try {
      const faceData = url.startsWith('data:') ? url : await readCoverReference(url)
      const response = await window.webkit.messageHandlers.coverCodex.postMessage({ op: 'export', prompt: '保存原图', face: faceData })
      if (!response.ok && response.code !== 'cancel') setProblem('无法写入所选位置，请重新下载')
    } catch { setProblem('原图下载失败，请检查网络或文件权限') }
  }

  async function generate(event) {
    event.preventDefault()
    if (pending || documentStatus === 'loading' || !canGenerateImage || unsaved || missingProject) return
    if (sourceText.trim().length < 20) { setProblem('请至少输入 20 字脚本或文案'); return }
    if (needsFace) { setProblem('请先上传本次使用的人脸参考图，或切换为预设人物'); return }

    const commonInput = {
      script: sourceText,
      docUrl,
      docTitle: documentData?.title || project?.name || '',
      projectId: projectId === generalKey ? '' : projectId,
      coverTitle: draft.coverTitle,
      subtitle: '',
      style: draft.style || 'auto',
      confirmedTitle,
      creative,
      directions,
      faceMode: draft.faceMode,
      facePreset: draft.facePreset || 'portrait',
      titles: titles.map(t => t.text).filter(Boolean),
      post: confirmedCopy || copies[0]?.text || '',
    }

    if (activeEngine === 'libtv') {
      return runLocalLibtvTask({
        ...commonInput,
        ...(draft.faceMode === 'custom' && customFaceDataUrl ? { face: customFaceDataUrl } : {}),
      })
    }

    // Desktop Codex channel: first assemble the full 8-style Huangbai Skill prompt on the local server
    setBusy(true)
    setProblem('')
    setFeedback('')
    setStage('正在提炼创意并加载黄白封面 8 套风格规范…')
    let prepared
    try {
      const prepRes = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'cover.prepare', input: { ...commonInput, mode: 'create', forCodex: true } }),
      })
      prepared = await prepRes.json().catch(() => ({}))
      if (prepRes.status === 401) await refreshAuth?.()
      if (!prepRes.ok) throw new Error(prepared.error || '未能生成封面规范提示词')
      // 仅按需回填用户界面上可见可改的画面大字，绝不向已隐藏的旧字段（副标/视觉主体/看点/构图方向）写入值
      if (!draft.coverTitle && prepared.coverTitle) {
        patchDraft({ coverTitle: prepared.coverTitle })
      }
    } catch (err) {
      setBusy(false)
      setStage('')
      setProblem(err.message || '准备封面提示词失败')
      return
    }

    return runCodexCoverTask({
      ratio: '3:4',
      prompt: prepared.prompt,
      rawFace: draft.faceMode === 'custom' ? customFaceDataUrl : '',
      reference: async () => {
        if (draft.faceMode === 'none') return ''
        if (draft.faceMode === 'custom') return customFaceDataUrl
        const preset = presetFaces.find(p => p.id === (draft.facePreset || 'portrait')) || presetFaces[0]
        return readCoverReference(preset.src)
      },
      metadata: {
        docUrl,
        docTitle: documentData?.title || project?.name || '',
        projectId: projectId === generalKey ? '' : projectId,
        coverTitle: prepared.coverTitle || draft.coverTitle,
        subtitle: '',
        styleId: prepared.styleId,
        style: prepared.style,
        creative: prepared.creative,
        directions: prepared.directions,
        faceMode: draft.faceMode,
        facePreset: draft.facePreset || 'portrait',
        titles: prepared.titles?.length ? prepared.titles : titles.map(t => t.text),
        post: prepared.post || confirmedCopy || copies[0]?.text || '',
      },
    })
  }

  async function submitRefine() {
    if (!result?.imageUrl || pending || unsaved || !canGenerateImage) return
    const cleanInstruction = refineInstruction.trim()
    if (!cleanInstruction) {
      setProblem('请先填写本次局部微调的具体修改要求（例如“把大标题改成 4K高清修复，人物表情更惊讶”）')
      return
    }

    if (activeEngine === 'libtv') {
      await runLocalLibtvTask({
        mode: 'refine',
        sourceId: result.id,
        instruction: cleanInstruction,
        coverTitle: refineTitle.trim() || result.coverTitle,
        subtitle: refineSubtitle.trim(),
        projectId: projectId === generalKey ? '' : projectId,
        docUrl,
        docTitle: documentData?.title || project?.name || '',
      })
      setRefineOpen(false)
      return
    }

    setBusy(true)
    setProblem('')
    setStage('正在组装最小迭代微调提示词与原始人脸锚点…')
    let prepared
    try {
      const prepRes = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'cover.prepare',
          input: {
            mode: 'refine',
            sourceId: result.id,
            instruction: cleanInstruction,
            coverTitle: refineTitle.trim() || result.coverTitle,
            subtitle: refineSubtitle.trim(),
            forCodexComposite: true,
          },
        }),
      })
      prepared = await prepRes.json().catch(() => ({}))
      if (!prepRes.ok) throw new Error(prepared.error || '未能准备微调提示词')
    } catch (err) {
      setBusy(false)
      setStage('')
      setProblem(err.message || '准备微调失败')
      return
    }

    await runCodexCoverTask({
      ratio: '3:4',
      prompt: prepared.prompt,
      reference: async () => {
        const draftData = await readCoverReference(prepared.sourceUrl)
        if (!prepared.originalFaceUrl) return draftData
        const faceData = await readCoverReference(prepared.originalFaceUrl).catch(() => '')
        return faceData ? composeDualReferenceDataUrl(faceData, draftData) : draftData
      },
      metadata: {
        docUrl,
        docTitle: documentData?.title || project?.name || '',
        projectId: projectId === generalKey ? '' : projectId,
        coverTitle: prepared.coverTitle,
        subtitle: prepared.subtitle,
        styleId: prepared.styleId,
        style: prepared.style,
        creative: prepared.creative,
        directions: prepared.directions,
        faceMode: prepared.faceMode,
        facePreset: prepared.facePreset,
        faceImageUrl: prepared.faceImageUrl,
        refinedFromId: result.id,
        refineInstruction: cleanInstruction,
        titles: prepared.titles,
        post: prepared.post,
      },
    })
    setRefineOpen(false)
  }

  async function generateHorizontal(item, ratio) {
    if (pending || unsaved || !canGenerateImage) return
    if (activeEngine === 'libtv') {
      setBusy(true)
      setProblem('')
      setFeedback('')
      setStage(`正在调用本机 LibTV 2K 延展 ${ratio} 横版（附带原始人脸底图防变形）…`)
      try {
        const response = await fetch('/api/workbench', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'cover.adaptHorizontal',
            input: { id: item.id, docKey: item.docKey || '', ratios: [ratio] },
          }),
        })
        const data = await response.json().catch(() => ({}))
        if (response.status === 401) await refreshAuth?.()
        if (!response.ok) throw new Error(data.error || `生成 ${ratio} 横版失败`)
        if (Array.isArray(data.items)) setResults(data.items)
        else if (data.item) setResults(prev => prev.map(r => r.id === data.item.id ? data.item : r))
        const synced = data.item?.isFinal ? await autoSaveFinalToProject(data.item) : false
        setFeedback(`${ratio} 横版已生成 · 本机 LibTV 2K${synced ? `（已自动回存到「${project.name}」）` : ''}`)
      } catch (err) {
        setProblem(err.message || `生成 ${ratio} 横版失败`)
      } finally {
        setBusy(false)
        setStage('')
      }
      return
    }

    // Desktop Codex channel: compose dual-reference sheet (original face + vertical final) to avoid dirty face degradation!
    setBusy(true)
    setProblem('')
    setStage(`正在准备 ${ratio} 横版规范提示词与原始人脸底图…`)
    let prepared
    try {
      const prepRes = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'cover.prepare',
          input: { mode: 'horizontal', id: item.id, ratio, forCodexComposite: true },
        }),
      })
      prepared = await prepRes.json().catch(() => ({}))
      if (!prepRes.ok) throw new Error(prepared.error || '未能准备横版提示词')
    } catch (err) {
      setBusy(false)
      setStage('')
      setProblem(err.message || '准备横版提示词失败')
      return
    }

    return runCodexCoverTask({
      ratio,
      prompt: prepared.prompt,
      metadata: {
        id: item.id,
        sourceUrl: item.imageUrl,
        previousVariantJobId: prepared.previousVariantJobId || '',
      },
      reference: async () => {
        const verticalData = await readCoverReference(item.imageUrl)
        if (!prepared.originalFaceUrl) return verticalData
        const origFaceData = await readCoverReference(prepared.originalFaceUrl).catch(() => '')
        return origFaceData ? composeDualReferenceDataUrl(origFaceData, verticalData) : verticalData
      },
    }, { autoSyncIfFinal: true })
  }

  async function revertHorizontalVariant(item, ratio) {
    if (pending) return
    setFinalizing(true)
    setProblem('')
    try {
      const response = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'cover.switchVariant', input: { id: item.id, ratio, historyIndex: 0 } }),
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(data.error || '切换上一版横版失败')
      if (data.item) {
        setResults(prev => prev.map(r => r.id === data.item.id ? data.item : r))
        if (data.item.isFinal) await autoSaveFinalToProject(data.item)
      }
      setFeedback(`已切回上一版 ${ratio} 横版封面`)
    } catch (err) {
      setProblem(err.message)
    } finally {
      setFinalizing(false)
    }
  }

  async function selectFinalCover(item) {
    if (!item || finalizing || missingProject) return
    setFinalizing(true)
    setFeedback('')
    setProblem('')
    try {
      const response = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'cover.finalize',
          input: { id: item.id, docKey: item.docKey || '', projectId: projectId === generalKey ? '' : projectId },
        }),
      })
      const data = await response.json().catch(() => ({}))
      if (response.status === 401) await refreshAuth?.()
      if (!response.ok) throw new Error(data.error || '设置最终封面失败')
      let updatedFinal = { ...item, isFinal: true }
      if (Array.isArray(data.items) && data.items.length) {
        setResults(data.items)
        updatedFinal = data.items.find(i => i.id === item.id) || updatedFinal
      }
      const synced = await autoSaveFinalToProject(updatedFinal)
      setFeedback(synced
        ? `已设为定稿，并连同横竖版与文案自动回存到「${project.name}」（未采用的落选版将在 2 天后自动清理）。`
        : '已设为定稿（未采用的落选版将在 2 天后自动清理）。')
    } catch (error) {
      setProblem(error.message)
    } finally {
      setFinalizing(false)
    }
  }

  async function saveOutput(copyOnly = false) {
    if (!project || missingProject || (!result && !copyOnly) || !onSaveOutput || saving) return
    setSaving(true)
    setFeedback('')
    setProblem('')
    try {
      const payload = buildProjectPayload(result, copyOnly)
      await onSaveOutput(project.id, payload)
      setFeedback(copyOnly
        ? `已将标题与发布文案保存到「${project.name}」`
        : (result?.isFinal ? `已将定稿封面及横竖版、文案同步到「${project.name}」` : `已将当前封面存为「${project.name}」草稿（定稿请点“设为定稿”）`))
    } catch (error) {
      setProblem(error.message || '无法保存，请稍后重试')
    } finally {
      setSaving(false)
    }
  }

  function initManualCandidates() {
    const nextTitles = titles.length ? titles : [{ angle: '自定义标题', text: '' }]
    const nextCopies = copies.length ? copies : [{ label: '发布正文', text: '' }]
    patchDraft({ titles: nextTitles, copies: nextCopies, copyManuallyEdited: true })
    setContentTab('title')
  }

  async function copy(text) {
    try {
      await copyPlainText(text)
      setCopyStatus('已复制')
    } catch { setCopyStatus('无法访问剪贴板，可选择文字后复制') }
    clearTimeout(copyTimer.current)
    copyTimer.current = setTimeout(() => setCopyStatus(''), 2500)
  }

  function showVersion(id) {
    setSelected(id)
    setFeedback('')
    setRefineOpen(false)
    setView(results.find(item => item.id === id)?.imageUrl ? 'image' : 'copy')
  }

  const pickFace = singleFile(async file => {
    if (file && (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 4 * 1024 * 1024)) {
      setProblem('参考图需为 4 MB 以内的 JPG、PNG 或 WebP')
      return
    }
    try {
      const dataUrl = file ? await readDataUrlFromFile(file) : ''
      setProblem('')
      setCustomFaceDataUrl(dataUrl)
      saveSessionCustomFace(accountId, draftKey, dataUrl)
      if (dataUrl) updateDraft('faceMode', 'custom')
    } catch {
      setProblem('无法读取这张参考图，请换一张图片重试')
    }
  }, setProblem)

  function clearCustomFace() {
    setCustomFaceDataUrl('')
    saveSessionCustomFace(accountId, draftKey, '')
  }

  return <div className="cover-workspace">
    {copyStatus && <div className="toast" role="status">{copyStatus}</div>}
    <Card className="panel cover-panel cover-form-card">
      <div className="panel-head cover-settings-head">
        <h2>封面与文案创作</h2>
        <Picker className="cover-project" aria-label="关联项目" value={projectId}
          onChange={event => switchProject(event.target.value)} disabled={pending}>
          <option value={generalKey}>不关联项目（个人独立归档）</option>
          {missingProject && <option value={projectId} disabled>（当前项目不存在或已删除）</option>}
          {projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </Picker>
      </div>

      <form className="cover-form cover-generation" onSubmit={generate}>
        {missingProject && <div className="cover-banner is-error" role="alert">
          <strong>找不到当前项目</strong>
          <span>该项目可能已被删除或链接无效，请从右上角重新选择有效项目或切换为「不关联项目」。</span>
        </div>}

        {hasNewerProjectScript && <div className="cover-banner" role="status">
          <span>项目脚本已更新，是否载入最新内容？</span>
          <div className="cover-banner-actions">
            <Button type="button" size="xs" variant="outline" disabled={pending} onClick={() => {
              lastRead.current?.abort()
              setDocumentData(null)
              setDocumentStatus('')
              setDocumentError('')
              patchDraft({
                script: latestWorkflowScript,
                scriptEdited: false,
                baseProjectScript: latestWorkflowScript,
                ...(hasCandidates ? { copyFromOlderScript: true } : {}),
              })
              setFeedback('已加载最新项目脚本')
            }}>加载最新项目脚本</Button>
            <Button type="button" size="xs" variant="ghost" onClick={() => setDismissedUpstreamScript(latestWorkflowScript)}>保留当前草稿</Button>
          </div>
        </div>}

        <div className="cover-source">
          <Tabs aria-label="脚本来源" value={scriptMode} onValueChange={mode => {
            if (mode === 'paste') lastLink.current = shownLink
            changeDocument(mode === 'paste' ? projectUrl : lastLink.current, mode)
            setScriptMode(mode)
          }} items={[
            { value: 'paste', label: '粘贴脚本', disabled: pending },
            { value: 'document', label: '从飞书读取', disabled: pending },
          ]}/>
            {scriptMode === 'document' && <div className="cover-document">
              <div className="cover-document-row">
                <input id="cover-document-link" aria-label="飞书文档链接" inputMode="url" value={shownLink} maxLength={3000} placeholder="粘贴飞书云文档或知识库链接（自动提取脚本章节）"
                  onChange={event => changeDocument(event.target.value)} disabled={pending}
                  onKeyDown={event => {
                    if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return
                    event.preventDefault()
                    if (shownLink.trim() && documentStatus !== 'loading') syncDocument(shownLink, false)
                  }}/>
                <Button type="button" size="sm" variant="outline" disabled={pending || documentStatus === 'loading' || !shownLink.trim()}
                  title="读取飞书脚本章节"
                  onClick={() => syncDocument(shownLink, false)}>
                  {documentStatus === 'loading' ? <LoaderCircle size={14} className="cover-spinning"/> : <RefreshCw size={14}/>}
                  {documentStatus === 'loading' ? '读取中…' : documentData ? '重新读取' : '读取脚本'}
                </Button>
              </div>
              {documentData && <div className="cover-document-source" role="status">
                <FileText size={14}/>
                <span>
                  {documentData.title || '已读取飞书正文'}
                  {documentData.extractedSection === 'script' ? ' · 已自动提取「脚本」章节' : ''}
                </span>
                {coverDocumentUrl(documentData.sourceUrl) && <a href={documentData.sourceUrl} target="_blank" rel="noreferrer">查看原文<ArrowUpRight size={13}/></a>}
              </div>}
              {documentData?.warning && <p className="cover-stale-hint" role="status">{documentData.warning}</p>}
              {documentError && <p className="form-error" role="alert">{documentError}</p>}
            </div>}
            <textarea id="cover-source-content" aria-label="脚本或文案" value={scriptText} maxLength={sourceLimit} rows={4}
              placeholder={scriptMode === 'paste' ? '粘贴脚本或口播文案，生成封面至少 20 字' : '读取后可在这里编辑脚本'}
              onChange={event => {
                const nextVal = event.target.value
                lastRead.current?.abort()
                setDocumentData(null)
                setDocumentStatus('')
                setDocumentError('')
                patchDraft({
                  script: nextVal,
                  scriptEdited: true,
                  baseProjectScript: latestWorkflowScript,
                  ...(hasCandidates ? { copyFromOlderScript: true } : {}),
                })
              }} disabled={busy || packaging}/>
            {draftSaveFailed && <p className="cover-stale-hint" role="alert">草稿暂时只能保留在当前页面。请先复制内容，再刷新或切换项目。</p>}
            {(documentData?.truncated || scriptText.length >= sourceLimit) &&
              <small>长文统一使用脚本前 {sourceLimit.toLocaleString('zh-CN')} 字。</small>}
        </div>

        <section className="cover-source cover-copy-task" aria-labelledby="copy-task-title">
          <div className="cover-source-head">
            <h3 id="copy-task-title">标题与文案</h3>
            {!hasCandidates && <Button type="button" variant="ghost" onClick={initManualCandidates} disabled={pending}>
              <PenLine size={15}/>手写文案
            </Button>}
          </div>
          {localTextAiAvailable && <Button type="button" variant="outline" className="cover-analyze"
            disabled={pending || documentStatus === 'loading' || scriptText.trim().length < 10}
            title="使用本机 AI 生成 6 个标题和 2 版小红书文案"
            onClick={() => analyzeScript(scriptText)}>
            {packaging ? <LoaderCircle size={15} className="cover-spinning"/> : <WandSparkles size={15}/>}
            {packaging ? '本机 AI 生成中…' : hasCandidates ? '重新生成标题与文案' : '生成标题与文案'}
            {scriptText.trim().length < 10 && '（脚本至少 10 字）'}
          </Button>}
          {hasCandidates && <div className="tabs cover-source-tabs" role="group" aria-label="候选标题与文案">
            {visibleTabs.map(([key, label]) => (
              <button key={key} type="button" className={contentTab === key ? 'active' : ''}
                aria-expanded={contentTab === key} disabled={busy || packaging} onClick={() => setContentTab(contentTab === key ? '' : key)}>
                {label}<em>{key === 'title' ? titles.length : copies.length}</em>
              </button>
            ))}
          </div>}
          {aiChannelNotice && hasCandidates && <small className="cover-channel-tag">{aiChannelNotice}</small>}
          {draft.copyFromOlderScript && hasCandidates && <p className="cover-stale-hint" role="status">
            提示：脚本内容已改动，当前标题与文案沿用上一版脚本。
          </p>}
          {packageError && <p className="form-error" role="alert">{packageError}</p>}

          {project && !missingProject && hasCandidates && <div className="plan-actions">
            <Button type="button" size="xs" variant="outline" onClick={() => saveOutput(true)} disabled={pending}>
              {saving ? '保存中…' : '仅保存标题和文案到项目'}
            </Button>
            <small>{confirmedTitle || confirmedCopy ? '将优先保存你打勾确认的标题与正文' : '可直接编辑文字，保存时自动采用你修改后的内容'}</small>
          </div>}
          {!result && feedback && <p role="status">{feedback}</p>}
          {contentTab && hasCandidates && <small>可直接修改文字（修改后自动保留），点 ✓ 设为首选交付。</small>}

          {contentTab === 'title' && titles.length > 0 && <div className="cover-title-grid">
            {titles.map((item, idx) => {
              const confirmed = idx === activeTitleIndex
              const dimmed = activeTitleIndex >= 0 && !confirmed
              const angleLabel = item.angle || `候选 ${idx + 1}`
              return <div key={idx} className={'cover-title-option' + (confirmed ? ' is-confirmed' : '') + (dimmed ? ' is-dimmed' : '')}>
                <div className="cover-option-body">
                  <span className="cover-angle-badge">{angleLabel}</span>
                  <textarea rows={2} value={item.text} maxLength={120} aria-label={'视频标题 ' + (idx + 1)}
                    disabled={busy || packaging}
                    placeholder="输入 16-26 字纯文字视频标题"
                    onChange={e => {
                      const next = titles.map((t, i) => i === idx ? { ...t, text: e.target.value.replace(/[\r\n]+/g, '') } : t)
                      patchDraft({ titles: next, copyManuallyEdited: true })
                      scheduleAutoSyncEditedCandidates(next, copies)
                    }}/>
                </div>
                <div className="cover-option-actions">
                  <button type="button" className="cover-option-copy" disabled={packaging} onClick={() => copy(item.text)} title="复制标题" aria-label="复制标题"><Copy size={13}/></button>
                  <button type="button" className={'cover-option-check' + (confirmed ? ' is-checked' : '')}
                    disabled={busy || packaging}
                    aria-pressed={confirmed}
                    title={confirmed ? '已确认此标题（点击取消）' : '确认使用此标题'}
                    aria-label={confirmed ? '已确认此标题' : '确认使用此标题'}
                    onClick={() => patchDraft({ selectedTitleIndex: confirmed ? -1 : idx })}>
                    <Check size={14}/>
                  </button>
                </div>
              </div>
            })}
            <Button type="button" size="xs" variant="ghost" disabled={busy || packaging || titles.length >= 8}
              onClick={() => patchDraft({ titles: [...titles, { angle: `自定义 ${titles.length + 1}`, text: '' }], copyManuallyEdited: true })}>
              + 新增一条标题
            </Button>
          </div>}

          {contentTab === 'copy' && copies.length > 0 && <div className="cover-copy-list">
            {copies.map((item, idx) => {
              const confirmed = idx === activeCopyIndex
              const dimmed = activeCopyIndex >= 0 && !confirmed
              const versionLabel = item.label || (idx === 0 ? '干货拆解版' : idx === 1 ? '轻口播分享版' : `版本 ${idx + 1}`)
              return <div key={idx} className={'cover-copy-option' + (confirmed ? ' is-confirmed' : '') + (dimmed ? ' is-dimmed' : '')}>
                <div className="cover-option-body">
                  <div className="cover-copy-meta">
                    <span className="cover-angle-badge">{versionLabel}</span>
                    <small>{(item.text || '').length} 字</small>
                  </div>
                  <textarea rows={6} maxLength={4000} aria-label={'视频文案 ' + (idx + 1)}
                    disabled={busy || packaging}
                    placeholder="输入小红书发布正文与 #话题标签"
                    value={item.text || ''}
                    onChange={e => {
                      const next = copies.map((c, i) => i === idx ? { ...c, text: e.target.value } : c)
                      patchDraft({ copies: next, copyManuallyEdited: true })
                      scheduleAutoSyncEditedCandidates(titles, next)
                    }}/>
                </div>
                <div className="cover-option-actions cover-option-actions-col">
                  <button type="button" className={'cover-option-check' + (confirmed ? ' is-checked' : '')}
                    disabled={busy || packaging}
                    aria-pressed={confirmed}
                    title={confirmed ? '已确认此文案（点击取消）' : '确认使用此文案'}
                    aria-label={confirmed ? '已确认此文案' : '确认使用此文案'}
                    onClick={() => patchDraft({ selectedCopyIndex: confirmed ? -1 : idx })}>
                    <Check size={14}/>
                  </button>
                  <button type="button" className="cover-option-copy" disabled={packaging} onClick={() => copy(item.text || '')} title="复制文案" aria-label="复制文案"><Copy size={13}/></button>
                </div>
              </div>
            })}
          </div>}

        </section>

        {canGenerateImage ? <>
          <section className="cover-options" aria-labelledby="creative-title">
            <h3 id="creative-title">封面</h3>
            <div className="cover-creative">
              <label>封面风格
                <Select aria-label="封面风格" value={draft.style || 'auto'}
                  onChange={event => updateDraft('style', event.target.value)} disabled={busy}>
                  {coverStyleOptions.map(opt => <option key={opt.id} value={opt.id}>{opt.label}</option>)}
                </Select>
              </label>
              {selectedStyleMeta.id !== 'auto' && <small className="cover-style-summary">{selectedStyleMeta.summary}</small>}
            </div>
          <details className="cover-fold" {...fileDrop(pickFace, busy)}>
            <summary>人物参考<small>{faceLabel}</small></summary>
            <fieldset className="cover-face">
            <legend><small>可拖入 JPG、PNG、WebP 图片，最大 4 MB。微调与横版沿用原图。</small></legend>
            <div className="cover-face-presets" role="group" aria-label="人物参考方式">
              {presetFaces.map(preset => {
                const active = draft.faceMode === 'default' && (draft.facePreset || 'portrait') === preset.id
                return <button key={preset.id} type="button" className={'cover-preset-card' + (active ? ' is-active' : '')}
                  aria-pressed={active} disabled={busy}
                  onClick={() => {
                    clearCustomFace()
                    patchDraft({ faceMode: 'default', facePreset: preset.id })
                  }}>
                  <span className={'cover-preset-thumb' + (preset.contain ? ' is-contain' : '')}>
                    <img src={preset.src} alt=""/>
                  </span>
                  <strong>{preset.label}</strong>
                </button>
              })}
              <button type="button" disabled={busy} aria-pressed={draft.faceMode === 'custom'}
                className={'cover-preset-card' + (draft.faceMode === 'custom' ? ' is-active' : '')}
                onClick={() => input.current?.click()} title="上传 4 MB 以内的 JPG、PNG 或 WebP">
                <span className="cover-preset-thumb">
                  {draft.faceMode === 'custom' && customFaceDataUrl ? <img src={customFaceDataUrl} alt=""/> : <ImagePlus size={18}/>}
                </span>
                <strong>{draft.faceMode === 'custom' && customFaceDataUrl ? '更换' : '上传'}</strong>
              </button>
              <button type="button" disabled={busy} aria-pressed={draft.faceMode === 'none'}
                className={'cover-preset-card' + (draft.faceMode === 'none' ? ' is-active' : '')}
                onClick={() => { clearCustomFace(); updateDraft('faceMode', 'none') }}>
                <span className="cover-preset-thumb"><CircleOff size={18}/></span>
                <strong>不使用</strong>
              </button>
            </div>
            <input ref={input} type="file" accept="image/jpeg,image/png,image/webp" hidden disabled={busy} aria-label="人脸参考图文件" onChange={event => {
              pickFace(Array.from(event.target.files))
              event.target.value = ''
            }}/>
            </fieldset>
          </details>

          <details className="cover-fold">
            <summary>更多选项<small>{extraLabels.length ? '已填' + extraLabels.join('、') : '画面大字、补充要求'}</small></summary>
            <div className="cover-creative">
              <label>画面大字
                <input aria-label="画面主标题" value={draft.coverTitle || ''} maxLength={24}
                  onChange={event => updateDraft('coverTitle', event.target.value)}
                  placeholder="选填：封面上印的 2-6 字大字（留空自动提炼）" disabled={busy}/>
              </label>
              <label>补充要求
                <input aria-label="画面创意" value={draft.creativeIdea || ''} maxLength={240}
                  onChange={event => updateDraft('creativeIdea', event.target.value)}
                  placeholder="选填：一句话写清想呈现的画面想法，留空自动匹配" disabled={busy}/>
              </label>
            </div>
          </details>
          </section>
          <div className="cover-engine-bar" role="group" aria-label="本机生图通道">
            <span>本机生图工具</span>
            <div className="tabs">
              {codexAvailable && <button type="button" className={activeEngine === 'codex' ? 'active' : ''}
                aria-pressed={activeEngine === 'codex'} disabled={busy} onClick={() => setEnginePref('codex')}>
                本机 Codex
              </button>}
              {localServerAvailable && <button type="button" className={activeEngine === 'libtv' ? 'active' : ''}
                aria-pressed={activeEngine === 'libtv'} disabled={busy} onClick={() => setEnginePref('libtv')}>
                本机 LibTV 2K {libtvLoggedIn ? `(${caps.libtv.account})` : '(待登录)'}
              </button>}
            </div>
          </div>
          {activeEngine === 'libtv' && caps?.libtv && !caps.libtv.loggedIn && (
            <small className="cover-stale-hint">{caps.libtv.error || '请在电脑终端运行 libtv login web --open 登录后即可 2K 生图'}；也可切到上方「图片排版」直接加字出图。</small>
          )}

          {problem && <p className="form-error" role="alert">{problem}</p>}
          {unsaved && <div className="plan-actions">
            <a download={'封面-' + unsaved.jobId.slice(0, 8) + (unsaved.image.startsWith('data:image/png') ? '.png' : '.jpg')} href={unsaved.image} onClick={event => downloadCover(event, unsaved.image)}>下载未保存原图</a>
            <Button type="button" size="sm" disabled={pending} onClick={() => runCodexCoverTask({ retry: unsaved })}>只补存这张图</Button>
            <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={async () => {
              if (!await ask({
                title: '放弃这张图片？',
                description: '这张图片还没有同步到项目。',
                action: '放弃图片', destructive: true,
              })) return
              setUnsaved(null)
              setProblem('')
            }}>放弃</Button>
          </div>}

          <div className="cover-submit">
            <Button type="submit" disabled={pending || Boolean(unsaved) || documentStatus === 'loading' || remaining > 0 || needsFace || missingProject}>
              {busy ? <LoaderCircle className="cover-spinning" size={16}/> : <WandSparkles size={16}/>}
              {busy ? '处理中…' : results.length ? '再生成一版' : '生成封面'}
            </Button>
            {busy ? <small role="status">{stage}</small> :
              !problem && needsFace ? <small role="status">请上传自定义参考图，或点选预设人物</small> :
              !problem && remaining > 0 ? <small role="status">脚本或文案满 20 字即可生成封面（还差 {remaining} 字）</small> : null}
          </div>
        </> : <div className="cover-no-local-ai" role="note">
          <p>当前设备未连接电脑本机生图工具（本机 Codex / LibTV CLI）。你仍可在此同步飞书脚本、手写并保存标题与发布文案、查看下载与选定最终定稿，或切换到顶部<strong>「图片排版」</strong>制作横竖版封面并定稿回存项目。</p>
          {problem && <p className="form-error" role="alert">{problem}</p>}
        </div>}
      </form>
    </Card>

    <div className="cover-plans-results">
      {planError && <p className="form-error" role="alert">{planError}</p>}
      {(planLoading || plan) && docUrl === projectUrl && <section className="plan-panel panel">
        <div className="plan-head">
          <h3>本期封面方案</h3>
          <a href={'#studio/' + projectId + '/script'}>查看项目脚本 <ArrowUpRight size={14}/></a>
        </div>
        {plan ? <PlanSource plan={plan}/> : <p>正在同步脚本…</p>}
        {plan?.summary && <p>{plan.summary}</p>}
        {plan?.concepts?.map((concept, index) => <article className="plan-choice" key={index}>
          <strong>{concept.title || '推荐方向'} · {concept.firstSight}</strong>
          <p>{concept.idea}</p>
          {canGenerateImage && <Button type="button" size="xs" variant="outline" disabled={pending || plan.pending} onClick={() => useConcept(concept)}>
            {draft.planId === plan.id ? '使用这个构图' : '用此方案填入编辑区'}
          </Button>}
        </article>)}
        {plan?.titles && <details><summary>推荐标题与发布文案</summary>
          {plan.titles.map((title, index) => <p key={index}>{title}</p>)}<p>{plan.post}</p>
        </details>}
        {plan?.concepts && !plan.pending && canGenerateImage && (
          <small>{draft.planId === plan.id ? '可在左侧微调或直接点击生成封面。' : '保留了你正在编辑的草稿，可点按钮采用新方案。'}</small>
        )}
      </section>}

      <Card className={'panel cover-panel cover-result-card' + (!result ? ' is-empty' : '')}>
        <div className="panel-head">
          <h2>{canGenerateImage ? '生成结果与定稿' : '封面历史与定稿'}</h2>
          {hasImage && hasCopy && <div className="tabs">
            <button type="button" className={view === 'image' ? 'active' : ''} aria-pressed={view === 'image'} onClick={() => setView('image')}>封面</button>
            <button type="button" className={view === 'copy' ? 'active' : ''} aria-pressed={view === 'copy'} onClick={() => setView('copy')}>附带文案</button>
          </div>}
        </div>
        {historyFailed && <p className="form-error" role="alert">封面历史同步失败，稍后将自动重试。</p>}
        {results.length > 1 && <div className="cover-versions">
          {results.length > 3 ? (
            <Picker className="cover-project" aria-label="切换封面版本" value={result.id} disabled={pending} onChange={e => showVersion(e.target.value)}>
              {results.map((item, index) => <option key={item.id} value={item.id}>
                第 {results.length - index} 版{item.coverTitle ? `（${item.coverTitle}）` : ''}{item.createdBy?.name ? ` · ${item.createdBy.name}` : ''}{item.isFinal ? ' · 已定稿' : item.expiresAt ? ' · 待清理' : ''}
              </option>)}
            </Picker>
          ) : results.map((item, index) => <Button key={item.id} size="sm" disabled={pending} aria-pressed={result.id === item.id}
            variant={result.id === item.id ? 'secondary' : 'ghost'} onClick={() => showVersion(item.id)}>
            {item.isFinal && <Check size={12}/>}
            第 {results.length - index} 版{item.isFinal ? ' · 已定稿' : item.expiresAt ? ' · 待清理' : ''}
          </Button>)}
        </div>}

        {!result ? <div className="cover-empty">
          <span className="cover-empty-frame" aria-hidden="true"><ImageIcon size={24}/></span>
          <p>{busy ? stage : canGenerateImage ? '生成后在这里预览、局部微调、延展横版并设为定稿' : '暂无封面历史，可切到顶部「图片排版」制作并定稿'}</p>
        </div> : <div className="cover-result">
          {result.warning && <p className="cover-warning" role="status">{result.warning}</p>}
          {(result.style || result.engine || result.createdBy?.name) && <div className="cover-meta-line">
            {result.style && <span>风格：{result.style}</span>}
            {result.coverTitle && <span>大字：{result.coverTitle}</span>}
            {result.engine && <span>工具：{result.engine}</span>}
            {result.createdBy?.name && <span>创建人：{result.createdBy.name}</span>}
          </div>}

          {showImage ? <>
            <div className="cover-preview"><img src={result.imageUrl} alt="生成的封面" referrerPolicy="no-referrer"/></div>
            <div className="cover-result-actions">
              <Button type="button" size="sm" variant={result.isFinal ? 'default' : 'outline'} disabled={pending || result.isFinal || missingProject}
                onClick={() => selectFinalCover(result)}>
                <Check size={14}/>{result.isFinal ? '已定稿' : finalizing ? '定稿同步中…' : project ? '设为定稿并回存项目' : '设为定稿'}
              </Button>

              {canGenerateImage && <Button type="button" size="sm" variant={refineOpen ? 'secondary' : 'outline'}
                disabled={pending || Boolean(unsaved)} onClick={() => setRefineOpen(v => !v)}>
                <SlidersHorizontal size={14}/>局部微调此版
              </Button>}

              <Button type="button" size="sm" variant="outline" disabled={pending}
                onClick={() => onOpenInLayout?.({
                  imageUrl: result.imageUrl,
                  coverTitle: result.coverTitle || draft.coverTitle || confirmedTitle.slice(0, 16),
                  subtitle: result.subtitle || '',
                  label: `第 ${results.length - results.findIndex(i => i.id === result.id)} 版封面`,
                })}>
                <Layers size={14}/>带入图片排版
              </Button>

              {result.isFinal && canGenerateImage && ['16:9', '4:3'].map(ratio =>
                <Button key={ratio} type="button" size="sm" variant="outline" disabled={pending || Boolean(unsaved)}
                  onClick={() => generateHorizontal(result, ratio)}>
                  <WandSparkles size={14}/>{result.variants?.[ratio] ? '重做' : '延展'} {ratio} 横版
                </Button>)}

              <Button asChild size="sm" variant="outline">{result.imageUrl.startsWith('/') ?
                <a href={result.imageUrl} onClick={event => downloadCover(event, result.imageUrl)} download={(project?.name || '短视频') + '-封面-3x4.' + result.imageUrl.split('.').at(-1)}><Download size={15}/> 下载 3:4 原图</a> :
                <a href={result.imageUrl} target="_blank" rel="noopener noreferrer"><ArrowUpRight size={15}/> 打开原图</a>}
              </Button>
              {result.canvasUrl && <Button asChild size="sm" variant="outline">
                <a href={result.canvasUrl} target="_blank" rel="noopener noreferrer"><ArrowUpRight size={15}/> 打开 LibTV 画布</a>
              </Button>}
            </div>

            {refineOpen && canGenerateImage && <div className="cover-refine-box">
              <strong>基于当前封面做局部微调（自动锁定原始人脸底图，保持原构图与色调不跑偏）</strong>
              <div className="cover-layout-row">
                <label>画面主标题
                  <input value={refineTitle} maxLength={24} onChange={e => setRefineTitle(e.target.value)} placeholder="保持原大字或修改"/>
                </label>
                <label>画面副标题
                  <input value={refineSubtitle} maxLength={30} onChange={e => setRefineSubtitle(e.target.value)} placeholder="选填副标题"/>
                </label>
              </div>
              <textarea rows={2} maxLength={500} value={refineInstruction}
                onChange={e => setRefineInstruction(e.target.value)}
                placeholder="只写想改的那一两处：例如“人物改成举起手机微笑，背景右侧稍微调暗突出白色大字”"/>
              <div className="cover-refine-actions">
                <Button type="button" size="sm" disabled={pending || !refineInstruction.trim()} onClick={submitRefine}>
                  {busy ? <LoaderCircle size={14} className="cover-spinning"/> : <WandSparkles size={14}/>}
                  生成微调新版
                </Button>
                <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => setRefineOpen(false)}>收起</Button>
              </div>
            </div>}

            {result.expiresAt && !result.isFinal && (
              <p className="cover-cleanup-note">已有定稿，此未采用版本将在 {new Date(result.expiresAt).toLocaleString('zh-CN')} 后自动清理（项目正在引用的图片永久保留）。</p>
            )}
            {!result.expiresAt && !result.isFinal && result.draftExpiresAt && (
              <p className="cover-cleanup-note">未定稿草稿默认保留 30 天（至 {new Date(result.draftExpiresAt).toLocaleDateString('zh-CN')}）。</p>
            )}

            {(result.variants?.['16:9']?.imageUrl || result.variants?.['4:3']?.imageUrl) && <div className="cover-variants-grid">
              {['16:9', '4:3'].map(ratio => {
                const v = result.variants?.[ratio]
                if (!v?.imageUrl) return null
                const hasPrev = Boolean(result.variantHistory?.[ratio]?.length)
                return <div key={ratio} className="cover-variant-card">
                  <div className="cover-variant-head">
                    <strong>{ratio} 横版</strong>
                    <div className="cover-variant-links">
                      {hasPrev && <button type="button" className="cover-link-btn" disabled={pending}
                        onClick={() => revertHorizontalVariant(result, ratio)} title="切回重做前的上一版横版">
                        <RotateCcw size={12}/>上一版
                      </button>}
                      <a href={v.imageUrl} onClick={event => downloadCover(event, v.imageUrl)}
                        download={(project?.name || '短视频') + '-封面-' + ratio.replace(':', 'x') + '.' + v.imageUrl.split('.').at(-1)}>
                        <Download size={13}/>下载
                      </a>
                    </div>
                  </div>
                  <img src={v.imageUrl} alt={ratio + ' 横版封面'} referrerPolicy="no-referrer"/>
                </div>
              })}
            </div>}
          </> : !hasCopy ? <div className="cover-empty"><ImageIcon size={24}/><p>本次没有返回封面图。</p></div> : <>
            {result.titles?.length > 0 && <section className="cover-copy"><h3>此版附带标题候选</h3>
              {result.titles.map((title, index) => <div key={index}><p>{title}</p><Button size="xs" variant="ghost" onClick={() => copy(title)} aria-label={'复制标题 ' + (index + 1)}><Copy size={13}/>复制</Button></div>)}
            </section>}
            {result.post && <section className="cover-copy"><div><h3>此版附带发布正文</h3><Button size="xs" variant="ghost" onClick={() => copy(result.post)}><Copy size={13}/>复制</Button></div><p className="cover-post">{result.post}</p></section>}
          </>}

          {project && !missingProject && onSaveOutput && <div className="cover-save">
            <Button type="button" size="sm" variant="outline" onClick={() => saveOutput(false)} disabled={pending}>
              {saving ? '正在保存…' : result.isFinal ? '同步更新文案与横竖版到项目' : result.imageUrl ? '暂存为项目草稿' : '保存文案到项目'}
            </Button>
          </div>}
          {feedback && <p role="status">{feedback}</p>}
        </div>}
      </Card>
    </div>
  </div>
}
