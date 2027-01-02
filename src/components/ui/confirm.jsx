import React, { createContext, useCallback, useContext, useLayoutEffect, useRef, useState } from 'react'
import { AlertDialog } from 'radix-ui'
import { Button } from './button.jsx'
import './controls.css'
import './confirm.css'

const Confirmation = createContext(null)

// 页面切换或操作对象改变时，未答复的操作按取消处理。
export function useConfirm(scope) {
  const request = useContext(Confirmation)
  const owner = useRef(null)
  useLayoutEffect(() => {
    const controller = new AbortController()
    owner.current = controller.signal
    return () => controller.abort()
  }, [scope])
  return useCallback(options => request(options, owner.current), [request])
}

export function ConfirmationProvider({ children }) {
  const [queue, setQueue] = useState([])
  const nextId = useRef(0)
  const request = useCallback((options, signal) => new Promise(resolve => {
    if (signal.aborted) return resolve(false)
    const id = ++nextId.current
    const cancel = () => finish(false)
    function finish(accepted) {
      signal.removeEventListener('abort', cancel)
      setQueue(items => items.filter(item => item.id !== id))
      resolve(accepted)
    }
    signal.addEventListener('abort', cancel, { once: true })
    setQueue(items => [...items, { id, options, finish }])
  }), [])

  return <Confirmation.Provider value={request}>
    {children}
    {queue.length > 0 && <ConfirmationDialog key={queue[0].id} {...queue[0]}/>}
  </Confirmation.Provider>
}

function ConfirmationDialog({ options, finish }) {
  const { title, description, action, destructive, cancel = '取消' } = options
  const opener = useRef(null)
  return <AlertDialog.Root open onOpenChange={open => { if (!open) finish(false) }}>
    <AlertDialog.Portal container={document.fullscreenElement || undefined}>
      <AlertDialog.Overlay className="vf-backdrop vf-confirm-shade"/>
      <AlertDialog.Content className="vf-modal vf-confirm"
        onEscapeKeyDown={event => { if (event.isComposing) event.preventDefault() }}
        onOpenAutoFocus={() => { opener.current = document.activeElement }}
        onCloseAutoFocus={event => {
          event.preventDefault()
          if (opener.current?.isConnected) opener.current.focus({ preventScroll: true })
        }}
      >
        <AlertDialog.Title>{title}</AlertDialog.Title>
        <AlertDialog.Description>{description}</AlertDialog.Description>
        <div className="vf-modal-actions">
          <AlertDialog.Cancel asChild>
            <Button type="button" variant={action ? 'outline' : 'default'}>{action ? cancel : '知道了'}</Button>
          </AlertDialog.Cancel>
          {action && <Button type="button" variant={destructive ? 'destructive' : 'default'}
            onClick={() => finish(true)}>{action}</Button>}
        </div>
      </AlertDialog.Content>
    </AlertDialog.Portal>
  </AlertDialog.Root>
}
