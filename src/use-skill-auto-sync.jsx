import { useMemo, useSyncExternalStore } from 'react'
import { usePageState } from './Account.jsx'
import { hasLocalSkillsBridge } from './local-skills-bridge.js'
import { autoSyncEnabled, preferenceKey, syncView } from './skill-auto-sync.js'

const changed = 'vf:skill-auto-sync'
function subscribe(listener) {
  window.addEventListener('storage', listener)
  window.addEventListener(changed, listener)
  return () => {
    window.removeEventListener('storage', listener)
    window.removeEventListener(changed, listener)
  }
}

export function useSkillAutoSync(userId, items, snapshot) {
  const [progress, setProgress] = usePageState('skills.auto', {})
  const enabled = useSyncExternalStore(subscribe, () => hasLocalSkillsBridge() && autoSyncEnabled(userId))
  const targets = useMemo(() => syncView(items, enabled, progress, snapshot), [items, enabled, progress, snapshot])
  function setEnabled(next) {
    window.localStorage.setItem(preferenceKey(userId), next ? '1' : '0')
    setProgress({})
    window.dispatchEvent(new Event(changed))
  }
  return { enabled, setEnabled, targets, progress, setProgress }
}
