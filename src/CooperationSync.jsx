import { useConfirm } from './components/ui/confirm.jsx'
import React, { useRef, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { Modal } from './components/ui/controls.jsx'
import { periodName } from './model.js'
import './cooperation-sync.css'

const selected = row => row.changes.filter(item => item.selected)
const pending = row => !row.done && (selected(row).length || row.auto !== row.savedAuto || row.retry)

export default function CooperationSync({ projects, request, refresh, editProject }) {
  const [open, setOpen] = useState(false)
  const ask = useConfirm(open)
  const [rows, setRows] = useState([])
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const round = useRef(0)
  const count = rows.filter(pending).length
  const total = useRef(0)
  const patch = (id, change) => setRows(list => list.map(row => row.id === id ? { ...row, ...change } : row))

  async function read() {
    const version = ++round.current
    setOpen(true)
    setLoading(true)
    setMessage('')
    setRows([])
    const queue = [...projects]
    total.current = queue.length
    async function next() {
      while (queue.length && version === round.current) {
        const { id, name } = queue.shift()
        let result
        try {
          const row = await request('cooperation.preview', { projectId: id })
          result = { ...row, savedAuto: row.auto }
        } catch (error) {
          result = { id, name, changes: [], warnings: [error.message], failed: true }
        }
        if (round.current === version) setRows(list => [...list, result])
      }
    }
    await Promise.all([next(), next(), next()])
    if (round.current !== version) return
    setRows(list => [...list].sort((a,b) => Number(!!b.changes.length) - Number(!!a.changes.length)))
    setLoading(false)
  }

  async function apply() {
    setSaving(true)
    setMessage('')
    let saved = 0
    for (const row of rows.filter(pending)) {
      const input = { projectId: row.id, version: row.version, changes: selected(row), auto: row.auto }
      try {
        const result = await request('cooperation.apply', input).catch(async error => {
          const impact = error.scheduleImpact
          if (!impact) throw error
          const lines = [
            ...impact.ownerConflicts.map(c => [c.ownerName, c.projectName, c.stageKind, c.date].join(' · ')),
            ...impact.outOfRangeStages.map(s => [s.name, s.date, s.reason].join(' · ')),
            ...impact.affectedStages.map(s => s.name),
          ]
          if (!await ask({
            title: '仍要同步这个项目吗？',
            description: [row.name, error.message, ...lines].join('\n'),
            action: '继续同步',
          })) return null
          return request('cooperation.apply', { ...input, confirmScheduleImpact: true })
        })
        if (!result) continue
        saved++
        patch(row.id, { done: true, warnings: result.warnings })
      } catch (error) {
        patch(row.id, { warnings: [error.message] })
      }
    }
    try {
      await refresh()
      setMessage(saved ? '已保存 ' + saved + ' 个项目' : '未保存更改')
    } catch {
      setMessage('请刷新页面核对保存结果')
    } finally { setSaving(false) }
  }

  return <>
    <Button variant="outline" size="sm" onClick={read} disabled={!projects.length}><RefreshCw size={15}/>同步合作</Button>
    <Modal open={open} className="cooperation-sync" title="同步合作"
      onOpenChange={value => { if (!saving && !value) { round.current++; setOpen(false) } }}
      description={loading ? '正在读取项目、商单和飞书文档（' + rows.length + '/' + total.current + '）' : '核对后只同步勾选的内容，已有排期默认保留。'}
      footer={<>
        <span role="status">{message}</span>
        <Button variant="outline" disabled={loading || saving} onClick={read}>重新读取</Button>
        <Button disabled={!count || saving || loading} onClick={apply}>{saving ? '正在同步…' : '确认同步' + (count ? '（' + count + '）' : '')}</Button>
      </>}>
      <div className="cooperation-results">{rows.map(row => {
        const status = selected(row).find(c => c.kind === 'status')?.status || row.status
        const disabled = loading || saving || row.done
        return <section key={row.id}>
          <header><strong>{row.name}</strong><span>{row.done ? '已保存' : row.status}</span></header>
          {!row.done && row.changes.map(item => <label key={item.kind}>
            <input type="checkbox" checked={item.selected} disabled={disabled}
              onChange={e => patch(row.id, { changes: row.changes.map(c => c === item ? { ...item, selected:e.target.checked } : c) })}/>
            <span>{item.label}　{item.before && item.before + ' → '}{item.status || item.date + ' ' + (item.endTime || periodName(item.period))}</span>
            <small>{item.source}</small>
          </label>)}
          {!row.done && !row.failed && !row.changes.length && <small>没有新的状态或节点日期</small>}
          {row.warnings.map((warning,i) => <p key={i} role="alert">{warning}</p>)}
          {!row.failed && !row.done && (row.link ? <>
            <a href={row.link} target="_blank" rel="noreferrer">{row.title || '打开内部飞书文档'} ↗</a>
            <label>
              <input type="checkbox" checked={row.auto} disabled={disabled} onChange={e => patch(row.id, { auto:e.target.checked, retry:false })}/>
              <span>同步飞书标题图标 {row.icons[status]}，以后随状态更新</span>
            </label>
            {row.auto && row.savedAuto && <label><input type="checkbox" checked={!!row.retry} disabled={disabled}
              onChange={e => patch(row.id, { retry:e.target.checked })}/>重新同步当前图标</label>}
          </> : <Button variant="link" size="sm" disabled={disabled} onClick={() => {
            const project = projects.find(p => p.id === row.id)
            if (project) { setOpen(false); editProject(project, 'link') }
          }}>关联内部飞书文档</Button>)}
        </section>
      })}</div>
    </Modal>
  </>
}
