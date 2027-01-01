import React, { useState } from 'react'
import { Pencil, RotateCcw, Trash2, Search, X } from 'lucide-react'
import { Input, Modal, Select } from '../components/ui/controls.jsx'
import { Button } from '../components/ui/button.jsx'
import { ConfirmationProvider, useConfirm } from '../components/ui/confirm.jsx'
import './inspection.css'

const initial = [
  ['森林影像计划', '小林', '审片', '2027-01-11', '14:30'],
  ['一镜到底拍摄指南', '小周', '剪辑', '2027-01-12', '10:00'],
  ['冬日光影实验', '小林', '脚本', '2027-01-13', '16:00'],
  ['创作者的桌面', '小周', '剪辑', '2027-02-04', '09:00'],
  ['从手绘到分镜', '小林', '脚本', '2027-02-05', '13:45'],
].map(([name, owner, stage, date, time], id) => ({ id, name, owner, stage, date, time }))
const stages = ['脚本','剪辑','审片','已发布']
const empty = { owner:'', stage:'', month:'', query:'' }

export default function Inspection() {
  return <ConfirmationProvider><Sandbox/></ConfirmationProvider>
}

function Sandbox() {
  const [rows, setRows] = useState(initial)
  const [filters, setFilters] = useState(empty)
  const [draft, setDraft] = useState(null)
  const [message, setMessage] = useState('')
  const ask = useConfirm()
  const shown = rows.filter(r => (!filters.owner || r.owner === filters.owner)
    && (!filters.stage || r.stage === filters.stage) && r.date.startsWith(filters.month)
    && r.name.includes(filters.query.trim()))
  const filter = key => e => { setFilters({...filters, [key]:e.target.value}); setMessage('') }
  const edit = key => e => setDraft({...draft, [key]:e.target.value})
  function save(e) {
    e.preventDefault()
    setRows(rows.map(r => r.id === draft.id ? draft : r))
    setDraft(null)
    setFilters(empty)
    setMessage('已保存「' + draft.name + '」')
  }
  async function remove(r) {
    if (!await ask({ title:'删除「'+r.name+'」？', description:'此项目会从示例列表移除。重置示例可恢复全部项目。', action:'删除项目', destructive:true })) return
    setRows(rows.filter(item => item.id !== r.id))
    setMessage('已删除「' + r.name + '」')
    setDraft(null)
  }
  return <section className="inspection">
    <div className="ds-heading">
      <div><h1>筛选与弹窗</h1><p>试试筛选项目、编辑排期或删除项目。刷新后恢复示例，正式数据不受影响。</p></div>
      <Button variant="outline" onClick={() => {setRows(initial); setFilters(empty); setMessage('已恢复示例')}}><RotateCcw/>重置示例</Button>
    </div>
    <div className="ins-filters">
      <Select aria-label="负责人筛选" value={filters.owner} onChange={filter('owner')}>
        <option value="">全部负责人</option><option>小林</option><option>小周</option>
      </Select>
      <Select aria-label="阶段筛选" value={filters.stage} onChange={filter('stage')}>
        <option value="">全部阶段</option>{stages.map(s=><option key={s}>{s}</option>)}
      </Select>
      <Input aria-label="按月份筛选" type="month" value={filters.month} onChange={filter('month')}/>
      <label className="ins-search"><Search/><Input type="search" placeholder="搜索项目" aria-label="搜索项目" value={filters.query} onChange={filter('query')}/></label>
      {Object.values(filters).some(Boolean) && <Button size="icon" aria-label="清空筛选" variant="ghost" onClick={()=>setFilters(empty)}><X/></Button>}
    </div>
    <div className="ins-list">
      <div className="ins-row ins-head"><span>项目名称</span><span>负责人</span><span>阶段</span><span>发布时间</span><span>操作</span></div>
      {shown.map(r => <div key={r.id} className="ins-row">
        <button className="ins-name" onClick={()=>setDraft(r)}>{r.name}</button>
        <span>{r.owner}</span><span className="ins-state" data-stage={r.stage}>{r.stage}</span>
        <time>{r.date.replaceAll('-','/')}　{r.time}</time>
        <div className="ins-actions">
          <Button variant="ghost" size="icon-sm" aria-label={'编辑'+r.name} onClick={()=>setDraft(r)}><Pencil/></Button>
          <Button variant="ghost" size="icon-sm" aria-label={'删除'+r.name} onClick={()=>remove(r)}><Trash2/></Button>
        </div>
      </div>)}
      {!shown.length && <div className="ins-empty">{rows.length ? '没有匹配的项目' : '示例已全部删除'}
        <Button variant="outline" onClick={()=>{ if (!rows.length) setRows(initial); setFilters(empty); setMessage('') }}>{rows.length ? '清空筛选' : '恢复示例'}</Button>
      </div>}
      <div role="status" className="ins-status">共 {shown.length} 个项目<span>{message}</span></div>
    </div>
    <h2>走查记录</h2>
    <dl className="ins-log">
      <dt>选择菜单</dt><dd>项目、商单、选题和审片的下拉选项跟随明暗主题。按方向键切换，回车选中。</dd>
      <dt>日期和时间</dt><dd>点击项目名调整日期和时间。按一次 Esc 只收起当前选择器，编辑内容保留。</dd>
      <dt>操作确认</dt><dd>删除前显示项目名和影响，默认聚焦取消。可在编辑弹窗内试一次删除再取消。</dd>
      <dt>后续建议</dt><dd>报销附件预览建议补上 Esc 关闭。反馈截图预览建议将键盘焦点留在弹窗内，退出后回到原图。</dd>
    </dl>
    <Modal open={!!draft} title={draft?.name} onOpenChange={v=>{if(!v)setDraft(null)}}>
      {draft && <form className="ins-edit" onSubmit={save}>
        <label>阶段<Select value={draft.stage} onChange={edit('stage')}>{stages.map(s=><option key={s}>{s}</option>)}</Select></label>
        <label>发布日期<Input type="date" required value={draft.date} onChange={edit('date')}/></label>
        <label>发布时间<Input type="time" required value={draft.time} onChange={edit('time')}/></label>
        <div><Button variant="ghost" type="button" onClick={()=>remove(draft)}>删除项目</Button>
          <Button variant="outline" type="button" onClick={()=>setDraft(null)}>取消</Button>
          <Button type="submit">保存</Button></div>
      </form>}
    </Modal>
  </section>
}
