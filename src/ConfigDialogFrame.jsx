import React, { useLayoutEffect, useRef, useState } from 'react'
import { AlertDialog, Dialog } from 'radix-ui'
import {
  BookOpen, BriefcaseBusiness, CalendarClock, Check, Cpu, Filter, LayoutGrid,
  Settings2, SlidersHorizontal, Trash2, X,
} from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { Select, Switch } from './components/ui/controls.jsx'
import './config-dialog.css'

const icons = {
  ranking: SlidersHorizontal, weights: LayoutGrid, deals: BriefcaseBusiness,
  manual: BookOpen, model: Cpu, basic: Settings2, conditions: Filter, schedule: CalendarClock,
}

export default function ConfigDialogFrame({
  open, onOpenChange, kind, title, description, switchChecked, switchLabel, onSwitchChange,
  sections = [], section, onSectionChange, saving, dirty, canSave = dirty, error,
  onSubmit, onDelete, footerStart = null, submitLabel = '保存', savingLabel = '保存中…', children,
}) {
  const [confirm, setConfirm] = useState('')
  const panel = useRef(null)
  const [frame, setFrame] = useState(null)
  const trigger = useRef(null)
  const lastControl = useRef(null)
  const deleting = confirm === 'delete'
  const hasSidebar = Array.isArray(sections) && sections.length > 0
  const current = hasSidebar ? sections.find(item => item.id === section) : null
  const showTopSwitch = kind !== 'rule' && Boolean(switchLabel && onSwitchChange)
  useLayoutEffect(() => {
    panel.current?.scrollTo(0, 0)
    if (!open) setConfirm('')
  }, [section, open])

  useLayoutEffect(() => {
    if (!open || !frame || !window.visualViewport) return
    const viewport = window.visualViewport
    function fitKeyboard() {
      frame.style.setProperty('--sc-height', viewport.height + 'px')
      frame.style.setProperty('--sc-top', viewport.offsetTop + 'px')
    }
    fitKeyboard()
    viewport.addEventListener('resize', fitKeyboard)
    viewport.addEventListener('scroll', fitKeyboard)
    return () => {
      viewport.removeEventListener('resize', fitKeyboard)
      viewport.removeEventListener('scroll', fitKeyboard)
    }
  }, [open, frame])

  function requestClose() {
    if (saving || confirm) return
    if (dirty) setConfirm('discard')
    else onOpenChange(false)
  }

  function accept() {
    setConfirm('')
    if (deleting) onDelete()
    else onOpenChange(false)
  }

  return (
    <Dialog.Root open={open} onOpenChange={next => { if (!next) requestClose() }}>
      <Dialog.Portal>
        <Dialog.Overlay className="vf-backdrop"/>
        <Dialog.Content asChild
          onOpenAutoFocus={event => {
            event.preventDefault()
            trigger.current = document.activeElement
            event.currentTarget.querySelector('h2')?.focus()
          }}
          onCloseAutoFocus={event => {
            event.preventDefault()
            if (trigger.current?.isConnected) trigger.current.focus({ preventScroll: true })
          }}
          onEscapeKeyDown={event => {
            if (event.isComposing || saving || confirm) event.preventDefault()
          }}
        >
          <form ref={setFrame} className="sc-dialog" data-kind={kind} noValidate aria-busy={saving}
            onSubmit={event => {
              event.preventDefault()
              if (canSave && !saving && !confirm) onSubmit(event)
            }}
            onKeyDown={event => {
              if (event.key === 'Enter' && event.target.tagName === 'INPUT' &&
                  !['checkbox', 'radio'].includes(event.target.type) && !event.nativeEvent.isComposing) {
                event.preventDefault()
              }
            }}
          >
            <header className="sc-top">
              <div>
                <Dialog.Title tabIndex={-1}>{title}</Dialog.Title>
                <Dialog.Description>
                  {showTopSwitch ? (switchChecked ? description : '已暂停 · 保留当前设置') : description}
                </Dialog.Description>
              </div>
              {showTopSwitch && (
                <Switch label={switchLabel} checked={switchChecked} disabled={saving} onCheckedChange={onSwitchChange}/>
              )}
              <Dialog.Close type="button" aria-label="关闭弹窗" className="sc-close" disabled={saving}><X size={18}/></Dialog.Close>
            </header>
            <div className={'sc-content' + (hasSidebar ? '' : ' is-single')} inert={saving}>
              {hasSidebar && (
                <>
                  <nav aria-label="设置栏目">
                    {sections.map(({ id, label }) => {
                      const Icon = icons[id]
                      return <button type="button" key={id} aria-current={section === id ? 'page' : undefined}
                        onClick={() => onSectionChange(id)}><Icon size={16}/>{label}</button>
                    })}
                  </nav>
                  <div className="sc-mobile">
                    <Select aria-label="设置栏目" value={section} onChange={e => onSectionChange(e.target.value)}>
                      {sections.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
                    </Select>
                  </div>
                </>
              )}
              <section className="sc-panel" data-section={hasSidebar ? section : 'all'} ref={panel} aria-label={current?.label || title}>
                {hasSidebar && current && <h3>{current.label}</h3>}
                {children}
              </section>
            </div>
            <footer>
              {error && <p className="sc-error" role="alert">{error}</p>}
              <div className="sc-bottom">
                {footerStart && <div className="sc-bottom-start">{footerStart}</div>}
                {onDelete && <Button type="button" variant="ghost" className="sc-delete"
                  disabled={saving} onClick={() => setConfirm('delete')}><Trash2/>删除任务</Button>}
                <span className="sc-dirty-status" role="status">{dirty && !saving ? '有未保存的修改' : ''}</span>
                <div className="sc-bottom-actions">
                  <Button type="button" variant="outline" disabled={saving} onClick={requestClose}>取消</Button>
                  <Button type="submit" disabled={saving || !canSave}><Check/>{saving ? savingLabel : submitLabel}</Button>
                </div>
              </div>
            </footer>
          </form>
        </Dialog.Content>
        <AlertDialog.Root open={!!confirm} onOpenChange={next => { if (!next) setConfirm('') }}>
          <AlertDialog.Portal>
            <AlertDialog.Overlay className="vf-backdrop sc-shade"/>
            <AlertDialog.Content className="vf-modal sc-discard"
              onOpenAutoFocus={() => { lastControl.current = document.activeElement }}
              onCloseAutoFocus={event => {
                event.preventDefault()
                if (lastControl.current?.isConnected) lastControl.current.focus({ preventScroll: true })
              }}
            >
              <AlertDialog.Title>{deleting ? '删除任务？' : '放弃未保存的修改？'}</AlertDialog.Title>
              <AlertDialog.Description>
                {deleting ? '删除后将不再按此任务定时运行，无法撤销。' : '关闭后，本次在各个栏目里的修改都会丢失。'}
              </AlertDialog.Description>
              <div className="vf-modal-actions">
                <AlertDialog.Cancel asChild><Button variant="outline">{deleting ? '取消' : '继续编辑'}</Button></AlertDialog.Cancel>
                <AlertDialog.Action asChild><Button variant="destructive" onClick={accept}>{deleting ? '确认删除' : '放弃修改'}</Button></AlertDialog.Action>
              </div>
            </AlertDialog.Content>
          </AlertDialog.Portal>
        </AlertDialog.Root>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
