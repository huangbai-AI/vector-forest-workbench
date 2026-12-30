import React, { useState } from 'react'
import { useAccount } from './Account.jsx'
import { canUserViewModule, isUserSuperAdmin } from './modules.js'
import { mergeTopicsLibrarySnapshot } from './page-data.js'
import HotBoard from './HotBoard.jsx'
import HotBoardImport from './HotBoardImport.jsx'

export default function HotBoardWorkspace({ request, refreshAuth }) {
  const { user, pages } = useAccount()
  const [resolveImport, setResolveImport] = useState(null)
  const canImport = isUserSuperAdmin(user)

  async function load(query, options) {
    const response = await fetch('/api/workbench?' + query, { cache: 'no-store', ...options })
    if (response.status === 401) await refreshAuth()
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || '读取榜单失败，请重试')
    return data
  }

  async function add(work, recommendation) {
    const result = await request('topics.add', {
      category: '参考', url: work.url, title: work.title, sourceAuthor: work.author, recommendation, upsertOwnRecommendation: true,
    })
    pages('topics').write(current => mergeTopicsLibrarySnapshot(current, result))
  }

  return <>
    <HotBoard request={load} canAdd={canUserViewModule(user, 'topics')} onAdd={add}
      canImport={canImport} onImport={() => new Promise(resolve => setResolveImport(() => resolve))}/>
    {canImport && resolveImport && <HotBoardImport
      onSave={text => load('hotboardImport', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }),
      })}
      onClose={saved => { resolveImport(saved); setResolveImport(null) }}/>}
  </>
}
