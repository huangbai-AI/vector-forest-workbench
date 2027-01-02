import React, { useEffect, useRef, useState } from 'react'
import { Download, FileImage, Play, Plus, X } from 'lucide-react'
import { reviewAttachmentAccept } from './review-attachments.js'
import { formatStorageBytes } from './review-list.js'
import './review-attachments.css'

export function ReviewAttachmentPicker({ disabled, onPick, onFiles, compact = false }) {
  const picker = useRef(null)
  return <>
    <input ref={picker} hidden type="file" multiple accept={reviewAttachmentAccept} disabled={disabled}
      aria-label="批注附件" onChange={event => {
        const files = Array.from(event.target.files)
        event.target.value = ''
        if (files.length) onFiles(files)
      }}/>
    <button type="button" className="review-attach-button" disabled={disabled}
      aria-label="添加图片或视频" title="点击选择或拖入图片、视频，也可在输入框粘贴图片。最多 6 个，共 64 MB"
      onClick={() => { onPick(); picker.current.click() }}>
      <Plus size={16} aria-hidden="true"/>{!compact && '图片或视频'}
    </button>
  </>
}

function AttachmentPreview({ item, src, video, onClose }) {
  const dialog = useRef(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => { dialog.current.showModal() }, [])
  return <dialog ref={dialog} className="review-attachment-preview" role="dialog" aria-label={'附件预览 ' + item.name}
    onClose={onClose} onClick={event => { if (event.target === event.currentTarget) dialog.current.close() }}>
    <header>
      <strong title={item.name}>{item.name}</strong>
      <span>{formatStorageBytes(item.size)}</span>
      {item.url && <a href={item.url + '&download=1'} download={item.name}><Download size={15}/>下载</a>}
      <button type="button" aria-label="关闭附件预览" onClick={() => dialog.current.close()}><X size={18}/></button>
    </header>
    {failed
      ? <div role="alert">{item.url ? '当前无法预览，可下载原文件查看。' : '当前无法预览，请检查文件格式。'}</div>
      : video
        ? <video src={src} controls playsInline onError={() => setFailed(true)}/>
        : <img src={src} alt={item.name} onError={() => setFailed(true)}/>}
  </dialog>
}

function Attachment({ item, onRemove, busy, onPreview }) {
  const [preview, setPreview] = useState(false)
  const [thumbnailError, setThumbnailError] = useState(false)
  const [localUrl, setLocalUrl] = useState('')
  useEffect(() => {
    if (!item.file) return
    const url = URL.createObjectURL(item.file)
    setLocalUrl(url)
    return () => URL.revokeObjectURL(url)
  }, [item.file])
  const src = item.url || localUrl
  const video = item.type.startsWith('video/')
  return <li>
    <button type="button" className="review-attachment-tile" title={item.name + ' · ' + formatStorageBytes(item.size)}
      aria-label={'预览' + (video ? '视频 ' : '图片 ') + item.name}
      onClick={() => { onPreview(); setPreview(true) }}>
      <span>
        {video ? <Play size={17} fill="currentColor"/> : thumbnailError ? <FileImage size={18}/>
          : src && <img loading="lazy" src={src} alt="" onError={() => setThumbnailError(true)}/>}
      </span>
      {!onRemove && <small>{item.name}</small>}
    </button>
    {onRemove && <button type="button" className="review-attachment-remove" disabled={busy}
      aria-label={'移除附件 ' + item.name} onClick={() => onRemove(item.id)}><X size={13}/></button>}
    {preview && <AttachmentPreview item={item} src={src} video={video} onClose={() => setPreview(false)}/>}
  </li>
}

export function ReviewAttachments({ items, onRemove, busy, onPreview }) {
  if (!items?.length) return null
  return <ul className={'review-attachments' + (onRemove ? ' is-draft' : '')} aria-label={onRemove ? '待发送附件' : '批注附件'}>
    {items.map(item => <Attachment key={item.id} item={item} onRemove={onRemove} busy={busy} onPreview={onPreview}/>)}
  </ul>
}
