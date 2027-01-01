import React, { forwardRef, useId, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react'
import { Popover } from 'radix-ui'
import { CalendarDays, ChevronLeft, ChevronRight, Clock } from 'lucide-react'
import { todayDate } from '../../model.js'
import { Button } from './button.jsx'
import { cn } from './utils.js'
import { dateValue, monthDays, shiftMonth } from './date-values.js'
import './date-input.css'

const names = { date: '日期', month: '月份', time: '时间' }
const examples = { date: '2027-01-31', month: '2027-01', time: '09:30' }
const pad = number => String(number).padStart(2, '0')
const outside = (value, min, max) => Boolean((min && value < min) || (max && value > max))

function Calendar({ type, value, today, min, max, choose }) {
  const initial = value || today
  const [month, setMonth] = useState(() => (initial < min ? min : max && initial > max ? max : initial).slice(0, 7))
  const [months, setMonths] = useState(type === 'month')
  const grid = useRef(null)
  const focusDay = useRef(false)
  useLayoutEffect(() => {
    if (!focusDay.current) return
    focusDay.current = false
    grid.current.querySelector('button[tabindex="0"]')?.focus()
  }, [months])
  const year = month.slice(0, 4)
  const { offset, count } = monthDays(month)
  const size = months ? 7 : 10
  const lower = min?.slice(0, size)
  const upper = max?.slice(0, size)
  const items = Array.from({ length: months ? 12 : count }, (_, i) => (months ? year : month) + '-' + pad(i + 1))
  const selected = value.slice(0, size)
  const candidate = selected || today.slice(0, size)
  const active = items.includes(candidate) && !outside(candidate, lower, upper) ? candidate
    : items.find(key => !outside(key, lower, upper))
  function navigate(step, Icon) {
    const next = shiftMonth(month, step * (months ? 12 : 1))
    const len = months ? 4 : 7
    return <button type="button" aria-label={(step < 0 ? '上' : '下') + (months ? '一年' : '个月')}
      disabled={!next || outside(next.slice(0, len), min?.slice(0, len), max?.slice(0, len))}
      onClick={() => setMonth(next)}><Icon size={16}/></button>
  }
  function move(e, i) {
    const columns = months ? 3 : 7
    const delta = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns }[e.key]
    if (!delta) return
    e.preventDefault()
    e.currentTarget.parentElement.querySelectorAll('button')[i + delta]?.focus()
  }
  return <>
    <div className="vf-calendar-head">
      {navigate(-1, ChevronLeft)}
      {type === 'month' ? <strong>{year} 年</strong> :
        <button type="button" onClick={() => setMonths(!months)}>{year} 年{!months && ' ' + Number(month.slice(5)) + ' 月'}</button>}
      {navigate(1, ChevronRight)}
    </div>
    <div ref={grid} className={months ? 'vf-calendar-months' : 'vf-calendar-days'}>
      {!months && [...'一二三四五六日'].map(day => <span key={day}>{day}</span>)}
      {items.map((key, i) =>
        <button type="button" key={key} aria-label={key} aria-pressed={key === selected}
          tabIndex={key === active ? 0 : -1} onKeyDown={e => move(e, i)}
          aria-current={key === today.slice(0, size) ? 'date' : undefined}
          disabled={outside(key, lower, upper)} style={!months && i === 0 ? { gridColumnStart: offset + 1 } : undefined}
          onClick={() => {
            if (months && type === 'date') { focusDay.current = true; setMonth(key); setMonths(false) }
            else choose(key)
          }}>{i + 1}{months && ' 月'}</button>)}
    </div>
  </>
}

function TimeList({ value, update }) {
  const parts = value.split(':')
  const lists = useRef(null)
  useLayoutEffect(() => {
    for (const button of lists.current.querySelectorAll('[aria-pressed=true]')) {
      const list = button.parentElement
      list.scrollTop = button.offsetTop - (list.clientHeight - button.clientHeight) / 2
    }
  }, [value])
  return <div className="vf-clock" ref={lists}>
    {['小时', '分钟'].map((label, index) => <div key={label}>
      <span>{label}</span>
      <div>{Array.from({ length: index ? 60 : 24 }, (_, i) =>
        <button key={i} type="button" aria-label={i + label} aria-pressed={pad(i) === parts[index]}
          tabIndex={pad(i) === parts[index] ? 0 : -1}
          onKeyDown={e => {
            if (!['ArrowUp', 'ArrowDown'].includes(e.key)) return
            e.preventDefault()
            const next = e.key === 'ArrowUp' ? e.currentTarget.previousElementSibling : e.currentTarget.nextElementSibling
            next?.focus()
            next?.click()
          }}
          onClick={() => update(index ? parts[0] + ':' + pad(i) : pad(i) + ':' + parts[1])}>{pad(i)}</button>)}</div>
    </div>)}
  </div>
}

function Picker({ type, value, min, max, required, choose, digit }) {
  const clock = type === 'time'
  const today = clock ? new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour:'2-digit', minute:'2-digit', hourCycle:'h23' }).format(new Date())
    : todayDate().slice(0, type === 'month' ? 7 : 10)
  const [draft, setDraft] = useState(digit || value || (clock ? today : ''))
  const parsed = dateValue(type, draft)
  const problem = !parsed ? '请输入有效' + names[type] : min && parsed < min ? '不能早于 ' + min : max && parsed > max ? '不能晚于 ' + max : ''
  return <>
    <div className="vf-calendar-entry">
      <input className="vf-input" type="text" inputMode="numeric" autoComplete="off" maxLength={examples[type].length}
        aria-label={'输入' + names[type]} placeholder={examples[type]} value={draft}
        onFocus={e => { if (!digit) e.target.select() }}
        onChange={e => setDraft(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
            e.preventDefault()
            if (!problem) choose(parsed)
          }
        }}/>
      <Button type="button" disabled={!!problem} onClick={() => choose(parsed)}>确定</Button>
    </div>
    {draft && problem && <div role="alert">{problem}</div>}
    {clock ? <TimeList value={parsed || value || today} update={setDraft}/>
      : <Calendar {...{ type, today, min, max, choose }} value={parsed || value}/>}
    <div className="vf-calendar-foot">
      {!required && <Button type="button" variant="ghost" disabled={!value} onClick={() => choose('')}>清空</Button>}
      <Button type="button" variant="ghost" disabled={outside(today, min, max)}
        onClick={() => choose(today)}>{clock ? '现在' : type === 'month' ? '本月' : '今天'}</Button>
    </div>
  </>
}

// 保留文本框的标签、提交和校验行为。选择与手输都在工作台弹层中进行。
export const DateInput = forwardRef(function DateInput({
  type, value, defaultValue = '', min, max, disabled, readOnly, required, className, onChange, onKeyDown, onInvalid, ...props
}, ref) {
  const [local, setLocal] = useState(defaultValue)
  const current = value ?? local
  const [open, setOpen] = useState(false)
  const [digit, setDigit] = useState('')
  const input = useRef(null)
  const messageId = useId()
  const [invalid, setInvalid] = useState(false)
  const error = !current ? required ? '请选择' + names[type] : ''
    : !dateValue(type, current) ? '请重新选择' + names[type]
      : min && current < min ? '不能早于 ' + min : max && current > max ? '不能晚于 ' + max : ''
  useImperativeHandle(ref, () => input.current, [])
  useLayoutEffect(() => {
    input.current.setCustomValidity(current ? error : '')
    if (!error) setInvalid(false)
  }, [current, error])
  function choose(next) {
    setOpen(false)
    if (next === current) return
    // 通过原生事件回传，保留原表单的 onChange、target 和 currentTarget。
    const field = input.current
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, next)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  }
  const Icon = type === 'time' ? Clock : CalendarDays
  return <Popover.Root modal open={open && !disabled && !readOnly} onOpenChange={next => { setDigit(''); setOpen(next) }}>
    <span className="vf-date-field">
      <Popover.Trigger asChild>
        <input ref={input} role="combobox" type="text" inputMode="none" autoComplete="off" aria-readonly="true"
          placeholder={'选择' + names[type]} className={cn('vf-input', className)} {...props}
          value={current} required={required} readOnly={readOnly} disabled={disabled}
          aria-invalid={invalid || props['aria-invalid']}
          aria-describedby={[props['aria-describedby'], invalid && messageId].filter(Boolean).join(' ') || undefined}
          onInvalid={e => {
            onInvalid?.(e)
            e.preventDefault()
            setInvalid(true)
            if (e.target.form?.querySelector(':invalid') === e.target) e.target.focus()
          }}
          onBeforeInput={e => e.preventDefault()}
          onChange={e => {
            const next = e.target.value
            if (next && (!dateValue(type, next) || outside(next, min, max))) return
            if (value == null) setLocal(next)
            onChange?.(e)
          }}
          onKeyDown={e => {
            onKeyDown?.(e)
            if (e.defaultPrevented || readOnly || e.nativeEvent.isComposing || e.metaKey || e.ctrlKey) return
            const number = /^\d$/.test(e.key)
            if (number || ['Enter', ' ', 'ArrowDown'].includes(e.key)) {
              e.preventDefault()
              setDigit(number ? e.key : '')
              setOpen(true)
            } else if (!required && ['Backspace', 'Delete'].includes(e.key)) {
              e.preventDefault()
              choose('')
            }
          }}/>
      </Popover.Trigger>
      <Icon size={15} aria-hidden="true"/>
      {invalid && error && <small role="alert" id={messageId}>{error}</small>}
    </span>
    <Popover.Portal container={document.fullscreenElement || undefined}>
      <Popover.Content className="vf-calendar" aria-label={'选择' + names[type]} sideOffset={5} collisionPadding={8}
        onClick={e => e.stopPropagation()} onKeyDown={e => e.stopPropagation()}
        onEscapeKeyDown={e => { if (e.isComposing) e.preventDefault() }}
        onOpenAutoFocus={e => {
          e.preventDefault()
          e.currentTarget.querySelector(digit ? 'input' : 'button[tabindex="0"]')?.focus({ preventScroll:true })
        }}>
        <Picker {...{ type, min, max, required, choose, digit }} value={current}/>
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>
})
