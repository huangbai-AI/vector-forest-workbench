import { Picker } from './components/ui/Picker.jsx'
import { FileDrop, fileDrop, singleFile } from './FileDrop.jsx'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Check, Download, ImagePlus, LoaderCircle, Move, RotateCcw, Sparkles } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { Card } from './components/ui/card.jsx'

// High-contrast color palettes (all foreground/subtitle pairs strictly exceed 5.5:1 contrast ratio).
export const layoutPalettes = {
  '清爽知识博主': { background: '#faf3e5', foreground: '#152026', highlight: '#0b5c8a', badgeBg: '#dceef8' },
  '科技产品发布': { background: '#102236', foreground: '#fcfeff', highlight: '#63e2ff', badgeBg: '#193552' },
  '电影感大片': { background: '#1e1b22', foreground: '#fff3dc', highlight: '#f5b86e', badgeBg: '#332b38' },
  '高能明黄冲击': { background: '#ffd43b', foreground: '#111111', highlight: '#b42318', badgeBg: '#fff3bf' },
  '极简高级杂志': { background: '#f3f4f6', foreground: '#141518', highlight: '#c2410c', badgeBg: '#ffedd5' },
}

const ratioSpecs = {
  '3:4': { width: 1152, height: 1536, label: '3:4 竖版' },
  '16:9': { width: 1536, height: 864, label: '16:9 横版' },
  '4:3': { width: 1536, height: 1152, label: '4:3 横版' },
}

const defaultTransform = () => ({ zoom: 1, offsetX: 0, offsetY: 0 })

// Wrap text cleanly by pixel width without horizontal squishing!
function wrapTextLines(ctx, rawText, maxWidth) {
  const manualParagraphs = String(rawText || '')
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(Boolean)
  if (!manualParagraphs.length) return []
  const lines = []
  for (const para of manualParagraphs) {
    let current = ''
    for (const ch of Array.from(para)) {
      const next = current + ch
      if (current && ctx.measureText(next).width > maxWidth) {
        lines.push(current)
        current = ch
      } else {
        current = next
      }
    }
    if (current) lines.push(current)
  }
  return lines
}

function fitTitleLayout(ctx, rawTitle, maxWidth, baseSingleSize, baseMultiSize, minSize = 72) {
  const fontFamily = '"PingFang SC","Hiragino Sans GB","Microsoft Yahei",sans-serif'
  const trySize = size => {
    ctx.font = `800 ${size}px ${fontFamily}`
    return wrapTextLines(ctx, rawTitle, maxWidth)
  }
  let fontSize = baseSingleSize
  let lines = trySize(fontSize)
  if (lines.length > 1) {
    fontSize = baseMultiSize
    lines = trySize(fontSize)
  }
  while (lines.length > 2 && fontSize > minSize) {
    fontSize = Math.max(minSize, fontSize - 10)
    lines = trySize(fontSize)
  }
  const truncated = lines.length > 3
  return {
    fontSize,
    fontFamily,
    lines: lines.slice(0, 3),
    totalLines: lines.length,
    truncated,
  }
}

function drawImageInRegion(ctx, image, rx, ry, rw, rh, transform = defaultTransform()) {
  const zoom = Math.max(1, Math.min(2.6, Number(transform.zoom) || 1))
  const baseScale = Math.max(rw / image.width, rh / image.height)
  const scale = baseScale * zoom
  const w = image.width * scale
  const h = image.height * scale
  const maxPanX = Math.max(0, (w - rw) / 2)
  const maxPanY = Math.max(0, (h - rh) / 2)
  const panX = Math.max(-1, Math.min(1, Number(transform.offsetX) || 0)) * maxPanX
  const panY = Math.max(-1, Math.min(1, Number(transform.offsetY) || 0)) * maxPanY
  const dx = rx + (rw - w) / 2 + panX
  const dy = ry + (rh - h) / 2 + panY
  ctx.drawImage(image, dx, dy, w, h)
}

export function renderLayoutCanvas(image, {
  title,
  subtitle = '',
  style = '清爽知识博主',
  ratio = '3:4',
  horizontalSide = 'left',
  transform = defaultTransform(),
}) {
  const spec = ratioSpecs[ratio] || ratioSpecs['3:4']
  const { width, height } = spec
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  const colors = layoutPalettes[style] || layoutPalettes['清爽知识博主']

  ctx.fillStyle = colors.background
  ctx.fillRect(0, 0, width, height)

  if (ratio === '3:4') {
    const column = 82
    const maxTextWidth = width - column * 2
    const fit = fitTitleLayout(ctx, title, maxTextWidth, 146, 112, 76)
    const lineHeight = Math.round(fit.fontSize * 1.16)
    const titleStartY = 128
    const titleBottomY = titleStartY + fit.lines.length * lineHeight
    const subText = subtitle.trim()
    const subY = titleBottomY + 18
    const headerEnd = Math.max(460, (subText ? subY + 66 : titleBottomY + 34))
    const imgY = Math.min(600, headerEnd)
    const imgHeight = height - imgY

    ctx.save()
    ctx.beginPath()
    ctx.rect(0, imgY, width, imgHeight)
    ctx.clip()
    drawImageInRegion(ctx, image, 0, imgY, width, imgHeight, transform)
    const mask = ctx.createLinearGradient(0, imgY, 0, imgY + 150)
    mask.addColorStop(0, colors.background)
    mask.addColorStop(1, 'rgba(0,0,0,0)')
    ctx.fillStyle = mask
    ctx.fillRect(0, imgY, width, 150)
    ctx.restore()

    ctx.fillStyle = colors.highlight
    ctx.fillRect(column, 76, 88, 10)
    ctx.fillStyle = colors.foreground
    ctx.textBaseline = 'top'
    ctx.font = `800 ${fit.fontSize}px ${fit.fontFamily}`
    for (const [i, line] of fit.lines.entries()) {
      ctx.fillText(line, column, titleStartY + i * lineHeight)
    }
    if (subText) {
      ctx.font = `700 42px ${fit.fontFamily}`
      ctx.fillStyle = colors.highlight
      const subLines = wrapTextLines(ctx, subText, maxTextWidth).slice(0, 1)
      if (subLines[0]) ctx.fillText(subLines[0], column, subY)
    }
    return { dataUrl: canvas.toDataURL('image/png'), lineInfo: fit }
  }

  // Horizontal layout (16:9 or 4:3): clean split-panel editorial layout without stretching subject!
  const textOnLeft = horizontalSide !== 'right'
  const textPanelW = Math.round(width * (ratio === '16:9' ? 0.44 : 0.43))
  const imgPanelW = width - textPanelW + 90
  const imgX = textOnLeft ? width - imgPanelW : 0

  ctx.save()
  ctx.beginPath()
  ctx.rect(imgX, 0, imgPanelW, height)
  ctx.clip()
  drawImageInRegion(ctx, image, imgX, 0, imgPanelW, height, transform)
  const mask = textOnLeft
    ? ctx.createLinearGradient(imgX, 0, imgX + 180, 0)
    : ctx.createLinearGradient(imgX + imgPanelW, 0, imgX + imgPanelW - 180, 0)
  mask.addColorStop(0, colors.background)
  mask.addColorStop(1, 'rgba(0,0,0,0)')
  ctx.fillStyle = mask
  if (textOnLeft) ctx.fillRect(imgX, 0, 185, height)
  else ctx.fillRect(imgX + imgPanelW - 185, 0, 185, height)
  ctx.restore()

  const padX = 72
  const textX = textOnLeft ? padX : (width - textPanelW + 24)
  const maxTextWidth = textPanelW - padX - 36
  const singleBase = ratio === '16:9' ? 116 : 124
  const multiBase = ratio === '16:9' ? 92 : 98
  const fit = fitTitleLayout(ctx, title, maxTextWidth, singleBase, multiBase, 64)
  const lineHeight = Math.round(fit.fontSize * 1.18)
  const subText = subtitle.trim()
  const blockH = 34 + fit.lines.length * lineHeight + (subText ? 68 : 0)
  const startY = Math.max(72, Math.round((height - blockH) / 2))

  ctx.fillStyle = colors.highlight
  ctx.fillRect(textX, startY, 76, 9)
  ctx.fillStyle = colors.foreground
  ctx.textBaseline = 'top'
  ctx.font = `800 ${fit.fontSize}px ${fit.fontFamily}`
  const titleY = startY + 32
  for (const [i, line] of fit.lines.entries()) {
    ctx.fillText(line, textX, titleY + i * lineHeight)
  }
  if (subText) {
    ctx.font = `700 38px ${fit.fontFamily}`
    ctx.fillStyle = colors.highlight
    const subLines = wrapTextLines(ctx, subText, maxTextWidth).slice(0, 1)
    if (subLines[0]) ctx.fillText(subLines[0], textX, titleY + fit.lines.length * lineHeight + 22)
  }
  return { dataUrl: canvas.toDataURL('image/png'), lineInfo: fit }
}

function triggerBlobDownload(dataUrl, filename) {
  try {
    const [header, b64] = dataUrl.split(',')
    const mimeMatch = header.match(/data:([^;]+)/)
    const binary = atob(b64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    const blob = new Blob([bytes], { type: mimeMatch?.[1] || 'image/png' })
    const blobUrl = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = blobUrl
    a.download = filename
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(blobUrl), 10000)
    return true
  } catch {
    return false
  }
}

export default function CoverLayout({
  projectId = 'general',
  projects = [],
  project = null,
  missingProject = false,
  switchProject = null,
  docUrl = '',
  docTitle = '',
  seed = null,
  latestAiCover = null,
  defaultTitle = '',
  defaultSubtitle = '',
  titles = [],
  post = '',
  onSavedCover = null,
  refreshAuth = null,
}) {
  const [sourceFile, setSourceFile] = useState(null)
  const [sourceUrl, setSourceUrl] = useState('')
  const [sourceLabel, setSourceLabel] = useState('')
  const [loadedImage, setLoadedImage] = useState(null)
  const [loadingImage, setLoadingImage] = useState(false)
  const [title, setTitle] = useState(defaultTitle || '')
  const [subtitle, setSubtitle] = useState(defaultSubtitle || '')
  const [style, setStyle] = useState(Object.keys(layoutPalettes)[0])
  const [ratio, setRatio] = useState('3:4')
  const [horizontalSide, setHorizontalSide] = useState('left')
  const [transforms, setTransforms] = useState({
    '3:4': defaultTransform(),
    '16:9': defaultTransform(),
    '4:3': defaultTransform(),
  })
  const [error, setError] = useState('')
  const [feedback, setFeedback] = useState('')
  const [saving, setSaving] = useState(false)
  const dragRef = useRef(null)
  const lastSeedNonce = useRef(0)

  const currentTransform = transforms[ratio] || defaultTransform()

  const updateCurrentTransform = useCallback(patch => {
    setTransforms(prev => ({
      ...prev,
      [ratio]: { ...(prev[ratio] || defaultTransform()), ...patch },
    }))
  }, [ratio])

  const resetCurrentTransform = useCallback(() => {
    setTransforms(prev => ({ ...prev, [ratio]: defaultTransform() }))
  }, [ratio])

  // Receive one-click import from the AI cover tab
  useEffect(() => {
    if (!seed || !seed.nonce || seed.nonce === lastSeedNonce.current) return
    lastSeedNonce.current = seed.nonce
    if (seed.imageUrl) {
      setSourceFile(null)
      setSourceUrl(seed.imageUrl)
      setSourceLabel(seed.label || '已带入 AI 封面图')
    }
    if (seed.coverTitle) setTitle(seed.coverTitle.slice(0, 36))
    if (seed.subtitle !== undefined) setSubtitle(seed.subtitle.slice(0, 30))
    setFeedback('已带入底图与标题，可拖动预览图调整人物位置。')
  }, [seed])

  const pickImage = singleFile(file => {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 12 * 1024 * 1024 || !file.size) {
      setError('请选择 12 MB 以内的 PNG、JPG 或 WebP')
      return
    }
    setError('')
    setFeedback('')
    setSourceUrl('')
    setSourceFile(file)
    setSourceLabel(file.name)
    setTransforms({ '3:4': defaultTransform(), '16:9': defaultTransform(), '4:3': defaultTransform() })
  }, setError)

  function importFromAiWorkspace() {
    let imported = false
    if (latestAiCover?.imageUrl) {
      setSourceFile(null)
      setSourceUrl(latestAiCover.imageUrl)
      setSourceLabel('当前项目 AI 封面图')
      imported = true
    }
    const candidateTitle = defaultTitle || latestAiCover?.coverTitle || titles[0] || ''
    if (candidateTitle) {
      setTitle(candidateTitle.slice(0, 36))
      imported = true
    }
    if (defaultSubtitle || latestAiCover?.subtitle) {
      setSubtitle((defaultSubtitle || latestAiCover?.subtitle || '').slice(0, 30))
    }
    if (imported) {
      setError('')
      setFeedback('已带入左侧标题与封面底图。')
    } else {
      setError('当前还没有可带入的标题或 AI 封面底图，请先上传底图或输入标题')
    }
  }

  useEffect(() => {
    if (!sourceFile && !sourceUrl) {
      setLoadedImage(null)
      setLoadingImage(false)
      return
    }
    let objectUrl = ''
    let cancelled = false
    setLoadingImage(true)
    setLoadedImage(null)
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => {
      if (cancelled) return
      setError('')
      setLoadedImage(img)
      setLoadingImage(false)
    }
    img.onerror = () => {
      if (cancelled) return
      setLoadedImage(null)
      setLoadingImage(false)
      setError('无法读取这张底图，请更换图片后重试')
    }
    if (sourceFile) {
      objectUrl = URL.createObjectURL(sourceFile)
      img.src = objectUrl
    } else {
      img.src = sourceUrl
    }
    return () => {
      cancelled = true
      img.onload = null
      img.onerror = null
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [sourceFile, sourceUrl])

  const rendered = useMemo(() => {
    if (!loadedImage || !title.trim()) return null
    return renderLayoutCanvas(loadedImage, {
      title,
      subtitle,
      style,
      ratio,
      horizontalSide,
      transform: currentTransform,
    })
  }, [loadedImage, title, subtitle, style, ratio, horizontalSide, currentTransform])

  const preview = rendered?.dataUrl || ''
  const lineInfo = rendered?.lineInfo || null

  function handlePointerDown(event) {
    if (!loadedImage || !preview) return
    const rect = event.currentTarget.getBoundingClientRect()
    dragRef.current = {
      startX: event.clientX,
      startY: event.clientY,
      boxW: Math.max(120, rect.width),
      boxH: Math.max(120, rect.height),
      baseOffsetX: currentTransform.offsetX,
      baseOffsetY: currentTransform.offsetY,
    }
    event.currentTarget.setPointerCapture?.(event.pointerId)
  }

  function handlePointerMove(event) {
    const drag = dragRef.current
    if (!drag) return
    const dx = (event.clientX - drag.startX) / (drag.boxW * 0.42)
    const dy = (event.clientY - drag.startY) / (drag.boxH * 0.42)
    updateCurrentTransform({
      offsetX: Math.max(-1, Math.min(1, Number((drag.baseOffsetX + dx).toFixed(3)))),
      offsetY: Math.max(-1, Math.min(1, Number((drag.baseOffsetY + dy).toFixed(3)))),
    })
  }

  function handlePointerUp() {
    dragRef.current = null
  }

  function handleDownload(event) {
    if (!preview || loadingImage) {
      event.preventDefault()
      return
    }
    const cleanName = (project?.name || title.trim().replace(/[\\/:*?"<>|\n]+/g, '-') || '短视频')
    const filename = `${cleanName}-排版封面-${ratio.replace(':', 'x')}.png`
    if (triggerBlobDownload(preview, filename)) {
      event.preventDefault()
    }
  }

  async function saveToProjectAndFinalize(finalizeAllThree = true) {
    if (!loadedImage || !title.trim() || saving || missingProject) return
    setSaving(true)
    setError('')
    setFeedback('')
    try {
      const images = finalizeAllThree
        ? {
            '3:4': renderLayoutCanvas(loadedImage, { title, subtitle, style, ratio: '3:4', horizontalSide, transform: transforms['3:4'] }).dataUrl,
            '16:9': renderLayoutCanvas(loadedImage, { title, subtitle, style, ratio: '16:9', horizontalSide, transform: transforms['16:9'] }).dataUrl,
            '4:3': renderLayoutCanvas(loadedImage, { title, subtitle, style, ratio: '4:3', horizontalSide, transform: transforms['4:3'] }).dataUrl,
          }
        : {
            '3:4': renderLayoutCanvas(loadedImage, { title, subtitle, style, ratio: '3:4', horizontalSide, transform: transforms['3:4'] }).dataUrl,
            ...(ratio !== '3:4' ? { [ratio]: preview } : {}),
          }

      const response = await fetch('/api/workbench?cover=layout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: projectId === 'general' ? '' : projectId,
          docUrl,
          docTitle: docTitle || project?.name || '',
          coverTitle: title.trim(),
          subtitle: subtitle.trim(),
          style,
          titles,
          post,
          finalize: finalizeAllThree,
          images,
        }),
      })
      const data = await response.json().catch(() => ({}))
      if (response.status === 401) await refreshAuth?.()
      if (!response.ok) throw new Error(data.error || '保存排版封面失败')

      await onSavedCover?.(data.item, data.items, finalizeAllThree)
      setFeedback(finalizeAllThree
        ? (project ? `已定稿 3:4 + 16:9 + 4:3 全套排版封面，并自动回存到「${project.name}」` : '已保存全套排版封面并设为定稿')
        : (project ? `已保存排版草稿到「${project.name}」封面历史` : '已保存排版草稿到封面历史'))
    } catch (err) {
      setError(err.message || '保存排版封面失败，请稍后重试')
    } finally {
      setSaving(false)
    }
  }

  const canImportAi = Boolean(latestAiCover?.imageUrl || defaultTitle || titles.length)

  return <div className="cover-workspace">
    <Card className="panel cover-panel">
      <div className="panel-head cover-settings-head">
        <h2>排版素材</h2>
        {switchProject && <Picker className="cover-project" aria-label="排版关联项目" value={projectId}
          onChange={e => switchProject(e.target.value)} disabled={saving}>
          <option value="general">不关联项目</option>
          {projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </Picker>}
      </div>
      <div className="cover-form">
        {missingProject && <p className="form-error" role="alert">找不到当前关联的项目（可能已被删除），请先在右上角重新选择有效项目。</p>}
        <div className="cover-layout-toolbar">
          <div className="tabs" role="group" aria-label="排版画幅比例">
            {Object.entries(ratioSpecs).map(([r, meta]) => (
              <button key={r} type="button" className={ratio === r ? 'active' : ''} aria-pressed={ratio === r}
                onClick={() => setRatio(r)}>{meta.label}</button>
            ))}
          </div>
          {canImportAi && <Button type="button" size="xs" variant="outline" onClick={importFromAiWorkspace} disabled={saving}>
            <Sparkles size={13}/>带入左侧标题与底图
          </Button>}
        </div>

        <FileDrop label="封面底图"
          hint={sourceLabel ? `${sourceLabel} · 拖入或点击更换` : '点击或拖入 PNG、JPG、WebP · 最大 12 MB'}
          accept="image/png,image/jpeg,image/webp" onFiles={pickImage}/>

        <label>主标题
          <textarea value={title} maxLength={36} rows={2}
            onChange={event => setTitle(event.target.value)}
            placeholder="输入封面大标题（超长自动折行不压扁，按回车可手动分行）"/>
        </label>
        {lineInfo?.truncated && <p className="form-error" role="status">标题已超过 3 行，超出部分未显示，请精简字数让缩略图更醒目。</p>}
        {!lineInfo?.truncated && lineInfo?.totalLines === 3 && <small>当前标题已自动折为 3 行并缩小字号，精简到 2 行内点击率更高。</small>}

        <label>副标题（选填）
          <input value={subtitle} maxLength={30} onChange={event => setSubtitle(event.target.value)} placeholder="补充短标签或一句话卖点"/>
        </label>

        <div className="cover-layout-row">
          <label>高对比配色
            <Picker value={style} onChange={event => setStyle(event.target.value)}>
              {Object.keys(layoutPalettes).map(name => <option key={name} value={name}>{name}</option>)}
            </Picker>
          </label>
          {ratio !== '3:4' && <label>横版分栏方向
            <Picker value={horizontalSide} onChange={e => setHorizontalSide(e.target.value)}>
              <option value="left">左字右图</option>
              <option value="right">左图右字</option>
            </Picker>
          </label>}
        </div>

        {loadedImage && <div className="cover-layout-crop">
          <div className="cover-layout-crop-head">
            <span><Move size={13}/> 底图缩放与构图（可直接拖动右侧预览图防裁头）</span>
            <Button type="button" size="xs" variant="ghost" onClick={resetCurrentTransform}><RotateCcw size={12}/>复位</Button>
          </div>
          <label className="cover-zoom-row">
            <span>缩放 {Math.round((currentTransform.zoom || 1) * 100)}%</span>
            <input type="range" min="1" max="2.4" step="0.05" aria-label="底图缩放比例"
              value={currentTransform.zoom || 1}
              onChange={e => updateCurrentTransform({ zoom: Number(e.target.value) })}/>
          </label>
        </div>}

        {error && <p className="form-error" role="alert">{error}</p>}
        {feedback && <p role="status">{feedback}</p>}
      </div>
    </Card>

    <Card {...fileDrop(pickImage)} className={'panel cover-panel cover-result-card' + (!preview ? ' is-empty' : '')}>
      <div className="panel-head">
        <h2>封面预览</h2>
        <span className="cover-ratio">{ratioSpecs[ratio].label} · 拖动画面可调人物位置</span>
      </div>
      {preview && !loadingImage ? <div className="cover-result">
        <div className="cover-preview cover-layout-draggable"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          title="按住拖动可调整底图构图位置">
          <img src={preview} alt="排版封面预览" draggable={false}/>
        </div>
        <div className="cover-result-actions">
          <Button type="button" size="sm" disabled={saving || missingProject} onClick={() => saveToProjectAndFinalize(true)}>
            {saving ? <LoaderCircle size={14} className="cover-spinning"/> : <Check size={14}/>}
            {project ? '设为定稿并保存横竖全套到项目' : '设为定稿并保存横竖全套'}
          </Button>
          <Button type="button" size="sm" variant="outline" disabled={saving || missingProject} onClick={() => saveToProjectAndFinalize(false)}>
            存为草稿
          </Button>
          <Button asChild size="sm" variant="outline">
            <a href={preview} onClick={handleDownload}
              download={((project?.name || title.trim().replace(/[\\/:*?"<>|\n]+/g, '-')) || '短视频') + `-封面-${ratio.replace(':', 'x')}.png`}>
              <Download size={15}/> 下载 {ratio} PNG
            </a>
          </Button>
        </div>
      </div> : <div className="cover-empty">
        <span className="cover-empty-frame" aria-hidden="true"><ImagePlus size={24}/></span>
        <p>{loadingImage ? '正在加载底图…' : loadedImage ? '已选底图，输入主标题即可实时预览' : '拖入底图（或点左侧「带入标题与底图」）并输入主标题'}</p>
      </div>}
    </Card>
  </div>
}
