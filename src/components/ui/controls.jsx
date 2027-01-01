import { Picker } from './Picker.jsx'
import React, { cloneElement, forwardRef, useId, useRef } from 'react'
import { Checkbox as CheckBox, Switch as Toggle, Tabs as Tab, Progress as Meter, Dialog, DropdownMenu as Menu, Tooltip as Tip } from 'radix-ui'
import { Check, Minus, X, CircleCheck, Info, TriangleAlert, CircleAlert } from 'lucide-react'
import { cn } from './utils.js'
import { DateInput } from './DateInput.jsx'
import './controls.css'

export function Field({ label, hint, error, children, className, ...props }) {
  const uid = useId()
  const child = React.Children.only(children)
  const id = child.props.id || uid
  const describedBy = [child.props['aria-describedby'], hint && uid+'-hint', error && uid+'-error'].filter(Boolean).join(' ')
  return <div className={cn('vf-field', className)} {...props}>
    {label && <label htmlFor={id}>{label}</label>}
    {cloneElement(child, { id, 'aria-describedby': describedBy || undefined, 'aria-invalid': error ? true : child.props['aria-invalid'] })}
    {hint && <small id={uid+'-hint'}>{hint}</small>}
    {error && <small id={uid+'-error'} role="alert">{error}</small>}
  </div>
}

export const Input = forwardRef(function Input({ className, ...props }, ref) {
  if (['date', 'time', 'month'].includes(props.type)) return <DateInput ref={ref} className={className} {...props}/>
  return <input ref={ref} className={cn('vf-input',className)} {...props}/>
})
export const Textarea = forwardRef(function Textarea({ className, ...props }, ref) {
  return <textarea ref={ref} rows={3} className={cn('vf-input',className)} {...props}/>
})
export const Select = forwardRef(function Select(props, ref) {
  return <Picker ref={ref} framed {...props}/>
})

function choice(Root, kind, content) {
  return forwardRef(function Choice({ label, id, className, ...props }, ref) {
    const uid = useId()
    const control = <Root ref={ref} id={id || uid} className={cn('vf-'+kind, className)} {...props}>{content}</Root>
    return label ? <span className="vf-choice">{control}<label htmlFor={id || uid}>{label}</label></span> : control
  })
}
export const Checkbox = choice(CheckBox.Root, 'checkbox', <CheckBox.Indicator>
  <Check size={12} strokeWidth={3} aria-hidden="true"/><Minus size={12} strokeWidth={3} aria-hidden="true"/>
</CheckBox.Indicator>)
export const Switch = choice(Toggle.Root, 'switch', <Toggle.Thumb/>)

export function Tabs({ items, className, children, 'aria-label': label, ...props }) {
  return <Tab.Root defaultValue={items.find(item=>!item.disabled)?.value} className={cn('vf-tabs',className)} {...props}>
    <Tab.List aria-label={label || '切换视图'}>
      {items.map(({value,label,disabled,content}) => <Tab.Trigger key={value} value={value} disabled={disabled}
        {...(content == null ? {'aria-controls':undefined} : {})}>{label}</Tab.Trigger>)}
    </Tab.List>
    {items.map(({value,content}) => content != null && <Tab.Content key={value} value={value}>{content}</Tab.Content>)}
    {children}
  </Tab.Root>
}

export function Progress({ value, max=100, className, ...props }) {
  const total = Number.isFinite(max) && max > 0 ? max : 100
  const n = Number.isFinite(value) ? Math.max(0, Math.min(total, value)) : null
  return <Meter.Root aria-label="进度" className={cn('vf-progress',className)} value={n} max={total} {...props}>
    <Meter.Indicator style={{width:n === null ? '35%' : (n/total * 100)+'%'}}/>
  </Meter.Root>
}

const symbols = {info:Info,success:CircleCheck,warning:TriangleAlert,error:CircleAlert}
export function Alert({ tone='info', title, children, className, ...props }) {
  const Icon = symbols[tone] || Info
  return <div className={cn('vf-alert',className)} data-tone={tone} role={tone==='error'?'alert':'status'} {...props}>
    <Icon size={16} aria-hidden="true"/><div>{title && <strong>{title}</strong>}{children}</div>
  </div>
}

export function EmptyState({ icon, title, children, action, className, ...props }) {
  return <div className={cn('vf-empty',className)} {...props}>
    {icon}{title && <strong>{title}</strong>}{children}{action}
  </div>
}

export function Modal({open,onOpenChange,title,description,children,footer,className,onOpenAutoFocus,onCloseAutoFocus,...props}) {
  const opener=useRef(null)
  return <Dialog.Root open={open} onOpenChange={onOpenChange}>
    <Dialog.Portal>
      <Dialog.Overlay className="vf-backdrop"/>
      <Dialog.Content className={cn('vf-modal',className)} {...(!description ? {'aria-describedby':undefined}: {})}
        onOpenAutoFocus={e=>{opener.current=document.activeElement;onOpenAutoFocus?.(e)}}
        onCloseAutoFocus={e=>{
          onCloseAutoFocus?.(e)
          if (!e.defaultPrevented && opener.current?.isConnected) {
            e.preventDefault()
            opener.current.focus({preventScroll:true})
          }
        }} {...props}>
        <Dialog.Title>{title}</Dialog.Title>
        {description && <Dialog.Description>{description}</Dialog.Description>}
        <Dialog.Close className="vf-close" aria-label="关闭"><X size={16} aria-hidden="true"/></Dialog.Close>
        {children}
        {footer && <div className="vf-modal-actions">{footer}</div>}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}


export function ActionMenu({trigger,items,label='操作',...props}) {
  return <Menu.Root {...props}>
    <Menu.Trigger asChild>{trigger}</Menu.Trigger>
    <Menu.Portal>
      <Menu.Content aria-label={label} className="vf-menu" sideOffset={5} collisionPadding={10} align="end">
        {items.map((entry,i)=>entry.separator
          ?<Menu.Separator key={i} className="vf-separator"/>
          :<Menu.Item key={entry.id||entry.label} className="vf-menu-item" disabled={entry.disabled}
              onSelect={entry.onSelect} data-destructive={entry.destructive||undefined}>
              {entry.icon}{entry.label}
            </Menu.Item>)}
      </Menu.Content>
    </Menu.Portal>
  </Menu.Root>
}
export function Tooltip({children,label,side='top'}){
  return <Tip.Provider delayDuration={350}><Tip.Root>
    <Tip.Trigger asChild>{children}</Tip.Trigger>
    <Tip.Portal><Tip.Content className="vf-tip" side={side} sideOffset={6} collisionPadding={8}>{label}</Tip.Content></Tip.Portal>
  </Tip.Root></Tip.Provider>
}
export function Skeleton({width='100%',height=14,...props}){
  return <span aria-hidden="true" className="vf-skeleton" style={{width,height}} {...props}/>
}
