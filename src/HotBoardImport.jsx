import React, { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Download, Upload } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { Field, Modal, Tabs, Textarea } from './components/ui/controls.jsx'
import { HOT_BOARD_MAX_BYTES, HOT_BOARD_MAX_ROWS, HOT_BOARD_TEMPLATE, parseHotBoardImport } from './hot-board-import.js'
import { METRICS, PLATFORMS } from './hot-board-ui.js'
import './hot-board-import.css'

const download = 'data:text/csv;charset=utf-8,' + encodeURIComponent(HOT_BOARD_TEMPLATE)
const counts = { startFollowers: '期初粉丝', followers: '统计日粉丝', ...METRICS, rank: '原榜名次' }

function Preview({ rows }) {
  const scroller = useRef(null)
  const [wide, setWide] = useState(false)
  useLayoutEffect(() => {
    const pane = scroller.current
    const resize = new ResizeObserver(() => setWide(pane.scrollWidth > pane.clientWidth))
    resize.observe(pane)
    resize.observe(pane.querySelector('table'))
    return () => resize.disconnect()
  }, [])
  const columns = Object.keys(counts).filter(key => rows.some(row => row[key] !== null))
  const platforms = [...new Set(rows.map(row => PLATFORMS[row.platform]))]
  return <section className="hot-import-preview">
    <p role="status">导入预览 · 共 {rows.length} 行 · {platforms.join('、')}{rows.length > 5 && '，预览前 5 条'}
      {wide && <span>左右滑动查看全部列</span>}
    </p>
    <div ref={scroller} className="hot-import-table" tabIndex={0} role="region" aria-label="导入预览">
      <table>
        <thead><tr>
          <th>作品与作者</th><th>统计日期</th>
          {columns.map(key => <th key={key}>{counts[key]}</th>)}
          <th>数据来源</th><th>AI 话题</th><th>发布日期</th>
        </tr></thead>
        <tbody>{rows.slice(0, 5).map((row, index) => <tr key={index}>
          <td>
            <strong title={row.title}>{row.title}</strong>
            <span>{PLATFORMS[row.platform]} · {row.author}（{row.authorId}）</span>
          </td>
          <td>{row.day}</td>
          {columns.map(key => <td key={key}>{row[key]?.toLocaleString('zh-CN') ?? '—'}</td>)}
          <td>{row.source}{row.official && ' · 官方榜单'}</td>
          <td>{row.topic}</td><td>{row.publishedDay}</td>
        </tr>)}</tbody>
      </table>
    </div>
  </section>
}

export default function HotBoardImport({ onClose, onSave }) {
  const fileInput = useRef(null)
  const [mode, setMode] = useState('file')
  const [upload, setUpload] = useState(null)
  const [pasted, setPasted] = useState('')
  const text = mode === 'file' ? upload?.text : pasted
  const [reading, setReading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const preview = useMemo(() => {
    if (!text) return {}
    try { return { rows: parseHotBoardImport(text) } }
    catch (err) { return { error: err.message } }
  }, [text])
  const busy = reading || saving

  async function readFile(event) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setUpload({ name: file.name })
    setError('')
    if (file.size > HOT_BOARD_MAX_BYTES) {
      setUpload({ name: file.name, error: '表格超过 1 MB，请分批导入。' })
      return
    }
    setReading(true)
    try {
      const value = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer())
      setUpload(value.trim() ? { name: file.name, text: value } : { name: file.name, error: '文件为空，请选择填好数据的 CSV 文件。' })
    } catch {
      setUpload({ name: file.name, error: '文件读取失败，请另存为 UTF-8 CSV 文件，或直接复制表格粘贴。' })
    } finally {
      setReading(false)
    }
  }

  async function save() {
    if (busy || !preview.rows) return
    setSaving(true)
    setError('')
    try {
      await onSave(text)
    } catch (err) {
      setError(err.message || '导入失败，请稍后重试。')
      setSaving(false)
      return
    }
    onClose(true)
  }

  return <Modal open className="hot-import" title="导入热点榜单数据"
    description="抖音、小红书和 B 站可以放在同一张表里。请只导入已获授权的 AI 相关作品数据。"
    onOpenChange={open => { if (!open && !saving) onClose(false) }}
    footer={<>
      <span className="hot-import-limit">最多 {HOT_BOARD_MAX_ROWS} 行 · 1 MB</span>
      {error && <p className="form-error" role="alert">{error}</p>}
      <Button type="button" variant="outline" disabled={saving} onClick={() => onClose(false)}>取消</Button>
      <Button type="button" disabled={busy || !preview.rows} onClick={save}>
        {saving ? '正在导入…' : preview.rows ? '确认导入 ' + preview.rows.length + ' 条' : '确认导入'}
      </Button>
    </>}>
    <div className="hot-import-body">
      <div className="hot-import-tools">
        <Tabs aria-label="导入方式" value={mode} onValueChange={value => { setError(''); setMode(value) }}
          items={[{ value: 'file', label: '上传文件', disabled: busy }, { value: 'paste', label: '粘贴表格', disabled: busy }]}/>
        <Button variant="ghost" asChild>
          <a download="热点榜单导入模板.csv" href={download}><Download/>下载空模板</a>
        </Button>
      </div>
      <div className="hot-import-help">
        <p>模板前 8 列必填。每行记录一条作品一天的数据，缺少的数字留空，实际为零就填 0。</p>
        <details>
          <summary>怎么填作品信息和整周涨粉</summary>
          <p>依次填作品链接、作品标题、作者、作者号、发布日期、统计日期、AI 话题、数据来源。请用作品页完整链接，作者号设为文本，日期按北京时间填 YYYY-MM-DD。</p>
          <p>作品按发布日期分周，周四到下周三算一周。算整周涨粉时，统计日期选截止的周三，期初粉丝填 7 天前的日终数，统计日粉丝填截止日的日终数。</p>
          <p>也可以只填统计日粉丝，日期最晚选昨天。同一作品有多天数据就分行填。数据来自平台官方榜单时，在「官方榜单」填「是」，有名次再填原榜名次。</p>
        </details>
      </div>
      {mode === 'file' ? <>
        <div className="hot-import-file">
          <input type="file" hidden ref={fileInput} accept=".csv,text/csv" onChange={readFile} disabled={busy}/>
          {upload && <strong>{upload.name}</strong>}
          {preview.rows && <span role="status">已识别 {new Set(preview.rows.map(row => row.platform + ':' + row.postId)).size} 条作品</span>}
          <Button type="button" variant="outline" disabled={busy} onClick={() => fileInput.current.click()}>
            <Upload/>{reading ? '读取中…' : upload ? '更换文件' : '选择 CSV 文件'}
          </Button>
        </div>
        {(upload?.error || preview.error) && <p className="form-error" role="alert">{upload?.error || preview.error}</p>}
      </> : <Field label="粘贴表格（含表头）" error={preview.error}>
        <Textarea rows={4} wrap="off" disabled={busy} spellCheck={false} placeholder="连同表头一起粘贴，自动预览"
          value={pasted} onChange={event => { setError(''); setPasted(event.target.value) }}/>
      </Field>}
      {preview.rows && <Preview rows={preview.rows}/>}
    </div>
  </Modal>
}
