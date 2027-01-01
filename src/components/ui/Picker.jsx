import React, { forwardRef, useId, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react'
import { DropdownMenu as Menu } from 'radix-ui'
import { Check, ChevronDown } from 'lucide-react'
import { cn } from './utils.js'
import './picker.css'

// 保留 select 的表单值、校验、宽度和自定义子组件（如 OwnerOptions）。
// 它只负责排版和表单，鼠标、触屏、键盘和读屏都通过同一个菜单操作。
export const Picker = forwardRef(function Picker({
  framed = false, id, children, disabled, className, onChange, onInvalid, ...props
}, ref) {
  const field = useRef(null)
  const trigger = useRef(null)
  useImperativeHandle(ref, () => trigger.current)
  const currentId = useId()
  const [open, setOpen] = useState(false)
  const [invalid, setInvalid] = useState(false)
  const [label, setLabel] = useState('')
  const list = props.multiple || props.size > 1

  useLayoutEffect(() => {
    const el = field.current
    if (disabled) setOpen(false)
    if (!el || list) return
    setLabel(el.selectedOptions[0]?.label || '')
    if (el.validity.valid) setInvalid(false)
  }, [children, props.value, list, disabled])

  if (list) return <select ref={trigger} id={id} className={cn('vf-input',className)}
    disabled={disabled} onChange={onChange} onInvalid={onInvalid} {...props}>{children}</select>

  const options = open && field.current ? Array.from(field.current.options) : []
  const current = field.current?.selectedIndex
  function choose(index) {
    const el = field.current
    if (!el || el.disabled || el.selectedIndex === index || !el.options[index]) return
    el.selectedIndex = index
    el.dispatchEvent(new Event('change', { bubbles: true }))
  }
  function focusSelected(event) {
    const selected = event.currentTarget.querySelector('[data-state=checked]:not([data-disabled])')
    if (!selected) return
    event.preventDefault()
    selected.focus({ preventScroll: true })
    selected.scrollIntoView({ block: 'nearest' })
  }

  return <span className={cn('vf-picker', framed && 'vf-select')}>
    <Menu.Root open={open && !disabled} onOpenChange={setOpen}>
      <Menu.Trigger ref={trigger} type="button" id={id} disabled={disabled} className="vf-picker-trigger"
        aria-label={props['aria-label']} aria-labelledby={props['aria-labelledby']}
        aria-describedby={[currentId, props['aria-describedby']].filter(Boolean).join(' ')}
        aria-invalid={invalid || props['aria-invalid']} title={props.title}
        onPointerDown={event => event.preventDefault()} onClick={() => setOpen(true)}
        onKeyDown={event => {
          if (event.isComposing || event.nativeEvent.isComposing) event.preventDefault()
          else if (event.key === 'ArrowUp') { event.preventDefault(); setOpen(true) }
        }}/>
      <span hidden id={currentId}>{label}{invalid && '，请选择一项'}</span>
      <select {...props} ref={field} inert aria-hidden="true" tabIndex={-1} disabled={disabled}
        className={cn(framed && 'vf-input',className)}
        onChange={event => {
          setLabel(event.currentTarget.selectedOptions[0]?.label || '')
          setInvalid(!event.currentTarget.validity.valid)
          onChange?.(event)
        }}
        onInvalid={event => {
          onInvalid?.(event)
          event.preventDefault()
          setInvalid(true)
          trigger.current?.focus()
        }}>{children}</select>
      {framed && <ChevronDown size={14} aria-hidden="true"/>}
      <Menu.Portal container={document.fullscreenElement || undefined}>
        <Menu.Content aria-label={props['aria-label'] || label || '选择选项'}
          className="vf-menu vf-picker-menu" sideOffset={5} collisionPadding={8}
          align="start" loop onEntryFocus={focusSelected} onClick={e => e.stopPropagation()}
          onKeyDown={e => { if (e.key !== 'Escape') e.stopPropagation() }}>
          <Menu.RadioGroup value={String(current)} onValueChange={index => choose(Number(index))}>
            {options.map((option, i) => {
              const group = option.closest('optgroup')
              return <React.Fragment key={i}>
                {group && group !== options[i-1]?.parentElement && <Menu.Label className="vf-picker-group">{group.label}</Menu.Label>}
                <Menu.RadioItem className="vf-menu-item" value={String(i)} textValue={option.label}
                  disabled={option.disabled || group?.disabled}>
                  <span>{option.label}</span>
                  <Menu.ItemIndicator><Check aria-hidden="true"/></Menu.ItemIndicator>
                </Menu.RadioItem>
              </React.Fragment>
            })}
          </Menu.RadioGroup>
          {!options.length && <Menu.Label className="vf-picker-group">暂无可选项</Menu.Label>}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  </span>
})
