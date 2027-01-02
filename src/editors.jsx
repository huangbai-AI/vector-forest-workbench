import { DateInput } from './components/ui/DateInput.jsx'
import { useConfirm } from './components/ui/confirm.jsx'
import { Picker } from './components/ui/Picker.jsx'
import './project-create.css'
import { FileDrop, fileDrop, singleFile } from './FileDrop.jsx'
import { Button } from './components/ui/button.jsx'
import React, { useLayoutEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import * as Dialog from '@radix-ui/react-dialog'
import { ArrowUpRight, Check, ChevronDown, Trash2, X } from 'lucide-react'
import { VideoUpload } from './VideoReview.jsx'
import { acceptMaterials, materialKind, readMaterial } from './project-material.js'
import { linkedStepKey, milestoneKinds, stageReviewLocks, timelineKinds, timelineLabel, workflowStageStatus } from './studio-model.js'
import { assignableMembers, categories, isProjectClosed, isProjectFinished, defaultStageKinds, monthLabel, platforms, projectCategories, projectOwnerIds, projectStates, release, stageStates, reviewKinds, nodeLabel, nodeTime, shiftClock, stagePoint, milestoneStatus } from './model.js'

export const options = values => values.map(value => <option key={value} value={value}>{value}</option>)

export function OwnerOptions({ members = [], empty = '待分配', currentId = '' }) {
  const visible = assignableMembers(members, currentId ? [currentId] : [])
  return <>
    <option value="">{empty}</option>
    {visible.map(member => (
      <option value={member.id} key={member.id}>
        {member.name}{member.disabled ? '（已停用）' : ''}
      </option>
    ))}
  </>
}

export function CategoryChecks({ value = [], onChange, legend = '项目类型' }) {
  return <fieldset className="span-2"><legend>{legend}</legend><div className="checks">
    {categories.map(item => {
      const checked = value.includes(item)
      return <label key={item} className={checked ? 'checked' : ''}>
        <input type="checkbox" checked={checked} onChange={event => onChange(event.target.checked ? [...value, item] : value.filter(v => v !== item))}/>
        {checked && <Check size={13}/>} {item}
      </label>
    })}
  </div></fieldset>
}

export function OwnerChecks({ members = [], value = [], onChange, legend = '负责人' }) {
  const visible = assignableMembers(members, value)
  return <fieldset className="span-2"><legend>{legend}</legend><div className="checks">
    {visible.map(member => {
      const checked = value.includes(member.id)
      return <label key={member.id} className={checked ? 'checked' : ''}>
        <input type="checkbox" checked={checked} onChange={event => onChange(event.target.checked ? [...value, member.id] : value.filter(id => id !== member.id))}/>
        {checked && <Check size={13}/>} {member.name}{member.disabled ? '（已停用）' : ''}
      </label>
    })}
    {!value.length && <span className="checks-hint">未选即为待分配</span>}
  </div></fieldset>
}

export function ExternalLink({ href, children }) {
  if (!/^https?:\/\//i.test(href || '')) return null
  return <a className="external-link" href={href} target="_blank" rel="noopener noreferrer">{children}<ArrowUpRight size={14}/></a>
}

export const projectFieldLabels = {
  name: '项目名称', category: '项目类型', ownerId: '负责人', reviewerId: '审核人', date: '项目排期',
  platforms: '分发平台', status: '排期状态', link: '项目文档链接', note: '备注',
}

function milestoneOptions(project, stages) {
  const projectStages = stages.filter(st => st.projectId === project.id)
  const orderedKinds = [...new Set([...timelineKinds, ...milestoneKinds, ...projectStages.map(stage => stage.kind).filter(Boolean)])]
  return orderedKinds.flatMap(kind => {
    const step = project.workflow?.steps?.[linkedStepKey(kind)]
    if (step?.status === 'skipped') return []
    const matches = projectStages.filter(st => st.kind === kind)
    const records = matches.length ? matches : [{ kind, projectId: project.id, ownerId: step?.ownerId || '', status: workflowStageStatus[step?.status] || '未开始' }]
    return records.filter(st => st.status !== '已跳过').map((record, index, visible) => {
      const slot = stagePoint(record, project)
      const shortName = nodeLabel(record)
      const label = visible.length > 1 ? shortName + ' ' + (index + 1) : shortName
      const schedule = slot === null ? '' : nodeTime(record, project, slot, true)
      return { record, slot, label, schedule, status: milestoneStatus(project, projectStages, record), value: record.id || kind }
    })
  })
}

function milestoneForm(editor, record) {
  const { project, date, period } = editor
  const publish = record.kind === release
  const endPeriod = period || (publish ? project.endPeriod : record.end ? record.endPeriod : record.startPeriod) || 'pm'
  return {
    ...record,
    start: publish ? '' : record.start || '',
    end: date || (publish ? project.end : record.end || record.start) || '',
    endPeriod,
    endTime: shiftClock(publish ? project.endTime : record.endTime, endPeriod),
  }
}

function CreateSection({ enabled, title, summary, children, ...props }) {
  if (!enabled) return children
  return <details className="create-section span-2" {...props}>
    <summary><strong>{title}</strong><span>{summary}</span><ChevronDown size={14}/></summary>
    <div className="create-section-body">{children}</div>
  </details>
}

export function Editor({ editor, data, close, save, onUploaded }) {
  if (!data || !editor) return null
  const ask = useConfirm(editor.record?.id)
  const editingProject = editor.type === 'project'
  const creating = editingProject && !editor.record
  const Fields = creating ? 'div' : React.Fragment
  const project = editor.project
  const field = editingProject ? editor.field : null
  const showField = key => !field || field === key
  const formRef = useRef(null)
  const openedRecordRef = useRef(editor.record ? structuredClone(editor.record) : null)
  const adding = !editingProject && !editor.record
  const [choices] = useState(() => adding ? milestoneOptions(project, data.stages) : [])
  const commonChoices = choices.filter(item => timelineKinds.includes(item.record.kind))
  const defaults = commonChoices.length ? commonChoices : choices
  const initial = defaults.find(item => item.slot === null && item.status !== '已完成')
    || defaults.find(item => item.slot === null) || defaults[0]
  const [showAllStages, setShowAllStages] = useState(!commonChoices.length)
  const stageSelect = useRef(null)
  const [selection, setSelection] = useState(initial?.value || '__custom__')
  const selected = choices.find(item => item.value === selection)
  const kindOptionsList = milestoneKinds.filter(kind => kind !== release)

  const [customKindMode, setCustomKindMode] = useState(() => {
    if (adding) return !initial
    if (editingProject) return false
    return editor.record.kind !== release && !kindOptionsList.includes(editor.record.kind)
  })
  const [syncMonthToDate, setSyncMonthToDate] = useState(true)
  const [statusTouched, setStatusTouched] = useState(false)

  const videoStage = !editingProject && editor.record && data.stages.find(stage => stage.id === editor.record.id)
  const currentStages = videoStage ? data.stages.filter(st => st.projectId === project.id) : []
  const currentStatus = videoStage && milestoneStatus(project, currentStages, videoStage)
  const [form, setForm] = useState(() => {
    if (adding && initial) return milestoneForm(editor, initial.record)
    if (!editingProject) {
      return {
        kind: adding ? '' : editor.kind || defaultStageKinds[0],
        name: '',
        start: editor.date || '',
        end: editor.date || '',
        startPeriod: editor.period || 'am',
        endPeriod: editor.period || 'pm',
        projectId: project?.id || '',
        status: '未开始',
        ownerId: '',
        reviewerId: '',
        link: '',
        reviewUrl: '',
        ...editor.record,
        ...(editor.record && editor.record.name === editor.record.kind ? { name: '' } : {}),
        ...(editor.record?.status === '未开始' && currentStatus === '进行中' ? { status: currentStatus } : {}),
        ...(editor.record?.kind === release ? { start: '', end: project.end || '', endPeriod: project.endPeriod || 'pm', endTime: project.endTime || '' } : {}),
      }
    }
    const initCategories = editor.record ? projectCategories(editor.record) : ['AIGC 类']
    const initOwnerIds = editor.record ? projectOwnerIds(editor.record) : []
    return {
      name: '', month: editor.month, ownerId: '', ownerIds: [], reviewerId: '', category: 'AIGC 类', categories: ['AIGC 类'], status: '未排期',
      start: '', end: '', startPeriod: 'am', endPeriod: 'pm', link: '', note: '', platforms: [],
      ...editor.record,
      category: initCategories[0] || 'AIGC 类',
      categories: initCategories,
      ownerId: initOwnerIds[0] || '',
      ownerIds: initOwnerIds,
    }
  })

  const [error, setError] = useState('')
  const [scheduleImpact, setScheduleImpact] = useState(null)
  const [pending, setPending] = useState('')
  const busy = Boolean(pending)
  const [uploading, setUploading] = useState(false)

  useLayoutEffect(() => {
    if (creating && (error || scheduleImpact)) {
      formRef.current?.querySelector('[role="alert"]')?.scrollIntoView({ block: 'nearest' })
    }
  }, [creating, error, scheduleImpact])

  function updateForm(updater) {
    setScheduleImpact(null)
    setForm(updater)
  }

  async function attachMaterial(file) {
    if (form.materialText && !await ask({
      title: '替换项目资料？',
      description: '文件正文将覆盖当前编辑的项目资料。',
      action: '替换正文',
    })) return
    setUploading(true)
    setError('')
    try {
      const materialText = await readMaterial(file)
      updateForm(current => ({
        ...current,
        materialName: file.name,
        materialText,
        materialType: materialKind(file.name, materialText),
      }))
    } catch (failure) {
      setError(failure.message)
    } finally { setUploading(false) }
  }
  const pickMaterial = singleFile(attachMaterial, setError)
  const { kindLocked, statusLocked } = stageReviewLocks(videoStage)
  const stepKey = linkedStepKey(form.kind)
  const managedStatus = !editingProject && (statusLocked || (project?.workflow?.steps?.[stepKey] && !['topic', 'publish', 'aroll', 'fine'].includes(stepKey)))

  const set = (key, value) => {
    if (key === 'status') setStatusTouched(true)
    updateForm(current => {
      const next = { ...current, [key]: value }
      if (key === 'endTime' && value) next.endPeriod = value < '12:00' ? 'am' : 'pm'
      if (key === 'endPeriod') next.endTime = shiftClock(current.endTime, value)
      if (editingProject && (key === 'start' || key === 'end') && !statusTouched) {
        if ((next.start || next.end) && current.status === '未排期') next.status = '已排期'
      }
      return next
    })
  }

  const input = (key, props) => <input {...props} name={key} value={form[key] || ''} onChange={event => set(key, event.target.value)}/>
  const select = (key, children) => <Picker value={form[key] || ''} onChange={event => set(key, event.target.value)}>{children}</Picker>
  const dateField = (key, label, props = {}) => <div className="date-field">
    <label htmlFor={'editor-' + key}>{label}</label>
    <div>
      <DateInput type="date" id={'editor-' + key} name={key} value={form[key] || ''}
        onChange={event => set(key, event.currentTarget.value)} {...props}/>
      <Picker name={key + 'Period'} value={form[key + 'Period'] || (key === 'start' ? 'am' : 'pm')} aria-label={label + '时段'} onChange={event => set(key + 'Period', event.target.value)}>
        <option value="am">上午</option><option value="pm">下午</option>
      </Picker>
    </div>
  </div>

  const isRelease = !editingProject && form.kind === release
  const timeField = <div className="grid min-w-0 content-start gap-[5px] text-xs font-semibold">
    <label htmlFor="editor-endTime">{editingProject || isRelease ? '发布时间' : '完成时间'} · 选填</label>
    <div className="flex items-center gap-2">
      <DateInput type="time" id="editor-endTime" name="endTime" value={form.endTime || ''} disabled={!form.end}
        onChange={event => set('endTime', event.currentTarget.value)}
        className="h-9 tabular-nums disabled:opacity-50 max-sm:h-11"/>
      {form.endTime && <Button type="button" variant="ghost" size="icon" className="max-sm:size-11" aria-label="清空具体时间" title="清空具体时间" onClick={() => set('endTime', '')}><X size={15}/></Button>}
    </div>
  </div>

  const title = editingProject ? (editor.record ? (field ? '编辑' + projectFieldLabels[field] : '编辑项目') : '新建项目') : (editor.record ? '编辑节点' : '添加节点')
  const projectPlatforms = [...new Set([...platforms, ...(form.platforms || [])])]
  const effectiveStart = project?.start || ''
  const effectiveEnd = project?.end || ''

  const derivedDateMonth = editingProject ? (form.end || form.start || '').slice(0, 7) : ''
  const showMonthSyncOption = Boolean(
    editingProject &&
    field === 'date' &&
    derivedDateMonth &&
    /^\d{4}-\d{2}$/.test(derivedDateMonth) &&
    derivedDateMonth !== form.month
  )

  function chooseMilestone(value) {
    const next = choices.find(item => item.value === value)
    setSelection(value)
    setCustomKindMode(!next)
    setError('')
    const draft = milestoneForm(editor, next?.record || { kind: '', name: '', projectId: project.id, status: '未开始' })
    updateForm(!draft.end && form.end && !selected?.slot ? { ...draft, end: form.end, endPeriod: form.endPeriod, endTime: form.endTime } : draft)
  }

  async function deleteProject() {
    const { id, name } = editor.record
    if (!await ask({
      title: '删除项目？',
      description: `「${name}」及其排期和审片记录将从团队工作台移除。外部文档不受影响。`,
      action: '删除项目', destructive: true,
    })) return
    setPending('delete')
    setError('')
    try {
      await save('project.delete', id, { name })
      close()
    } catch (failure) {
      setError(failure.message)
    } finally {
      setPending('')
    }
  }

  async function deleteStage() {
    if (!editor.record || isRelease) return
    const label = editor.record.name || editor.record.kind
    if (!await ask({
      title: '删除阶段？',
      description: `将从「${project.name}」中删除「${label}」阶段。`,
      action: '删除阶段', destructive: true,
    })) return
    setPending('delete')
    setError('')
    try {
      await save('stage.delete', editor.record.id, { projectId: project.id })
      close()
    } catch (failure) {
      setError(failure.message)
    } finally {
      setPending('')
    }
  }

  const submit = async (event, confirmImpact = false) => {
    event?.preventDefault?.()
    if (uploading || busy) return
    if (adding && customKindMode && (milestoneKinds.includes(form.kind.trim()) || choices.some(item => item.record.kind === form.kind.trim()))) {
      setError('该节点已存在，请从上方选择。已跳过的节点请先在项目协作中恢复。')
      return
    }
    if (editingProject && (!field || field === 'category') && !(form.categories && form.categories.length)) {
      setError('请至少选择一个项目类型')
      return
    }
    if (!editingProject && customKindMode && !form.kind?.trim()) {
      setError('请填写自定义阶段类型')
      return
    }
    const fields = formRef.current ? Object.fromEntries(new FormData(formRef.current)) : {}
    setPending('save')
    setError('')
    try {
      const edited = { ...form, ...fields }
      if (!editingProject && customKindMode) {
        edited.kind = form.kind.trim()
      }
      let payload = edited
      const opened = selected?.record.id ? selected.record : openedRecordRef.current
      if (!editingProject && opened && !statusTouched) edited.status = opened.status
      if (field && editor.record) {
        const latest = data.projects.find(item => item.id === editor.record.id)
        if (!latest) throw new Error('项目已找不到')
        const keys = field === 'date'
          ? ['start', 'end', 'startPeriod', 'endPeriod', 'endTime']
          : field === 'category'
            ? ['category', 'categories']
            : field === 'ownerId'
              ? ['ownerId', 'ownerIds']
              : [field]
        if (opened) {
          const sameFieldModifiedByOthers = keys.some(k => JSON.stringify(latest[k]) !== JSON.stringify(opened[k]))
          if (sameFieldModifiedByOthers) {
            throw new Error(`该项目的「${projectFieldLabels[field]}」刚才已被其他成员修改，请关闭后重新查看再保存`)
          }
        }
        payload = {
          ...latest,
          ...Object.fromEntries(keys.map(key => [key, edited[key]])),
          ...(showMonthSyncOption && syncMonthToDate ? { month: derivedDateMonth } : {}),
          baseUpdatedAt: latest.updatedAt || '',
        }
      } else if (opened) {
        payload = {
          ...edited,
          baseUpdatedAt: opened.updatedAt || '',
        }
      }
      payload = {
        ...payload,
        ...(!editingProject ? { timelineVisible: adding || form.timelineVisible !== false } : {}),
        ...(selected ? { milestone: true } : {}),
        ...(isRelease ? { baseProjectUpdatedAt: project.updatedAt || '' } : {}),
        checkScheduleImpact: true,
        ...(confirmImpact ? { confirmScheduleImpact: true } : {}),
      }
      await save(editingProject ? 'project.save' : 'stage.save', opened?.id, payload)
      setScheduleImpact(null)
      close()
    } catch (failure) {
      if (failure.scheduleImpact) {
        setScheduleImpact(failure.scheduleImpact)
        setError('')
      } else {
        setError(failure.message)
      }
    } finally {
      setPending('')
    }
  }

  return <Dialog.Root open onOpenChange={open => { if (!open && !busy && !uploading) close() }}>
    <Dialog.Portal>
      <Dialog.Overlay className="dialog-overlay"/>
      <Dialog.Content className={creating ? 'dialog-content project-create-dialog' : 'dialog-content'} onOpenAutoFocus={event => {
        const firstInput = formRef.current?.querySelector('input, .vf-picker-trigger, textarea')
        if (firstInput) { event.preventDefault(); firstInput.focus() }
      }}>
        <div className="dialog-head">
          <Dialog.Title>{title}</Dialog.Title>
          <Dialog.Description className={creating ? 'sr-only' : undefined}>{editingProject ? editor.record?.name || '填写项目基本信息和排期。' : [project?.name, project?.status].filter(Boolean).join(' · ')}</Dialog.Description>
        </div>
        <Dialog.Close disabled={uploading} className="icon-button dialog-close" aria-label="关闭"><X size={18}/></Dialog.Close>
        <form ref={formRef} onSubmit={submit} className="edit-form" onInvalidCapture={event => {
          const section = event.target.closest('details')
          if (section) section.open = true
        }}>
          <Fields>
          {editingProject ? <>
            {showField('name') && <label className="span-2">项目名称{input('name', { required: true, placeholder: '填写项目名称' })}</label>}
            {!field && <label>归属月份<DateInput type="month" required name="month" value={form.month || ''} onChange={e => set('month', e.target.value)}/></label>}
            {creating && <label>审核人{select('reviewerId', <OwnerOptions members={data.members} currentId={form.reviewerId} empty="项目负责人兼任"/>)}</label>}
            {showField('category') && <CategoryChecks value={form.categories || []} onChange={next => updateForm(cur => ({ ...cur, categories: next, category: next[0] || '' }))}/>}
            {showField('ownerId') && <OwnerChecks members={data.members} value={form.ownerIds || []} onChange={next => updateForm(cur => ({ ...cur, ownerIds: next, ownerId: next[0] || '' }))}/>}
            {!creating && !field && <label>审核人{select('reviewerId', <OwnerOptions members={data.members} currentId={form.reviewerId} empty="项目负责人兼任"/>)}</label>}
            <CreateSection enabled={creating} title="项目排期" summary={[form.status, [form.start, form.end].filter(Boolean).join(' 至 ')].filter(Boolean).join(' · ')}>
              {showField('status') && <label className={field || creating ? 'span-2' : undefined}>排期状态{select('status', options(projectStates))}</label>}
              {showField('date') && <>
                {dateField('start', '项目开始')}
                {dateField('end', '项目结束')}
                {timeField}
                {showMonthSyncOption && <label className="span-2 studio-inline-check">
                  <input type="checkbox" checked={syncMonthToDate} onChange={e => setSyncMonthToDate(e.target.checked)}/>
                  <span>排期已跨月，将归属月份同步更新为 {monthLabel(derivedDateMonth)}</span>
                </label>}
              </>}
            </CreateSection>
            <CreateSection enabled={creating} title="分发平台" summary={form.platforms?.join('、') || '未选择'}>
              {showField('platforms') && <fieldset className="span-2"><legend className={creating ? 'sr-only' : undefined}>分发平台</legend><div className="checks">
                {projectPlatforms.map(platform => <label key={platform} className={form.platforms.includes(platform) ? 'checked' : ''}>
                  <input type="checkbox" checked={form.platforms.includes(platform)} onChange={event => set('platforms', event.target.checked ? [...form.platforms, platform] : form.platforms.filter(p => p !== platform))}/>
                  {form.platforms.includes(platform) && <Check size={13}/>} {platform}
                </label>)}
              </div></fieldset>}
            </CreateSection>
            <CreateSection enabled={creating} title="项目资料与备注"
              summary={[form.link && '已填链接', form.materialText && (form.materialName || '已填正文'), form.note && '已填备注'].filter(Boolean).join(' · ') || '链接、文件或文字'}
              {...fileDrop(pickMaterial, busy || uploading)}>
              {showField('link') && <label className="span-2">项目文档链接{input('link', { type: 'url', placeholder: '粘贴团队内部飞书文档链接，选题和脚本共用这份文档' })}</label>}
              {creating && <div className="span-2 studio-extra-body"><label>项目资料
                  <Picker value={form.materialType || 'auto'} onChange={event => set('materialType', event.target.value)}>
                    <option value="auto">自动识别</option>
                    <option value="brief">品牌 brief</option>
                    <option value="script">视频脚本</option>
                  </Picker>
                </label>
                <FileDrop label={form.materialName ? '更换项目资料' : '上传项目资料'} hint="点击或拖入 DOCX、TXT、MD、SRT" accept={acceptMaterials}
                  disabled={busy || uploading} onFiles={pickMaterial}/>
                <label className="span-2">{uploading ? '正在读取…' : form.materialName || '资料正文'}
                  <textarea rows="3" maxLength={36000} value={form.materialText || ''} onChange={event => set('materialText', event.target.value)}
                    placeholder="粘贴 brief 或脚本，也可直接使用上方飞书链接"/>
                  <small>保存后自动匹配选题或准备封面与文案。优先使用正文，其次读取飞书。</small>
                </label></div>}
              {showField('note') && <label className="span-2">备注<textarea rows="3" value={form.note || ''} onChange={event => set('note', event.target.value)} placeholder="补充项目要求或待确认事项"/></label>}
            </CreateSection>
          </> : <>
            {adding && <div className="span-2 min-w-0 text-[12.5px]">
              <label htmlFor="editor-stage" className="font-semibold">选择节点</label>
              <div className="mt-1 flex items-center gap-2">
                <Picker id="editor-stage" ref={stageSelect} aria-label="选择节点" value={selection} onChange={event => chooseMilestone(event.target.value)}>
                  {(showAllStages ? choices : commonChoices).map(({ value, label, schedule }) => <option key={value} value={value}>{label}{schedule && ' · ' + schedule}</option>)}
                  {showAllStages && <option value="__custom__">自定义节点</option>}
                </Picker>
                {!showAllStages && <Button type="button" variant="ghost" size="sm" onClick={() => {
                  flushSync(() => setShowAllStages(true))
                  stageSelect.current.focus()
                  stageSelect.current.click()
                }}>其他节点…</Button>}
              </div>
            </div>}
            {selected ? <>
              {dateField('end', isRelease ? '计划发布日期' : '计划完成日期', { required: true, min: (isRelease ? effectiveStart : form.start) || undefined })}
              {timeField}
              {(!isProjectClosed(project) || selected.schedule) && <div className="milestone-summary span-2">
                {!isProjectClosed(project) && <span>阶段状态 · {selected.status}</span>}
                {selected.schedule && <small>原排期 {selected.schedule}</small>}
              </div>}
            </> : <>
              <label className="span-2">节点名称{input('name', { placeholder: timelineLabel(form.kind) || '例如：第一轮客户审核' })}</label>
              {!adding && (isRelease ? <div className="release-hint span-2">发布日期与项目结束日期联动。</div> : <label>阶段类型
                {kindLocked ? <input value={timelineLabel(videoStage.kind)} readOnly title="已有审片视频或保留审核结果，不能更换类型"/>
                  : <Picker value={customKindMode ? '__custom__' : (kindOptionsList.includes(form.kind) ? form.kind : '__custom__')}
                      onChange={event => {
                        const val = event.target.value
                        if (val === '__custom__') {
                          setCustomKindMode(true)
                          set('kind', kindOptionsList.includes(form.kind) ? '' : form.kind)
                        } else {
                          setCustomKindMode(false)
                          set('kind', val)
                        }
                      }}>
                      {kindOptionsList.map(kind => <option key={kind} value={kind}>{timelineLabel(kind)}</option>)}
                      <option value="__custom__">自定义</option>
                    </Picker>}
              </label>)}
              {!isRelease && !kindLocked && customKindMode && (
                <label>自定义类型<input required value={form.kind || ''} placeholder="输入阶段类型名称" onChange={event => set('kind', event.target.value)}/></label>
              )}
              <label>{isProjectFinished(project) ? '完结前的阶段状态' : '阶段状态'}{managedStatus ? <input value={currentStatus?.startsWith('项目') ? videoStage.status : currentStatus || form.status} readOnly title="由项目协作或视频审核更新"/> : select('status', options(stageStates))}</label>
              <label>执行人{select('ownerId', <OwnerOptions members={data.members} currentId={form.ownerId} empty="沿用项目负责人"/>)}</label>
              <label>审核人{select('reviewerId', <OwnerOptions members={data.members} currentId={form.reviewerId} empty="沿用项目审核人"/>)}</label>
              {isRelease ? dateField('end', '发布日期', { min: effectiveStart || undefined }) : <>
                {dateField('start', '开始日期')}
                {dateField('end', '计划完成日期', { required: adding })}
              </>}
              {timeField}
              {!adding && <label className="studio-inline-check min-h-11 self-end">
                <input type="checkbox" checked={form.timelineVisible !== false} onChange={event => set('timelineVisible', event.target.checked)}/>
                在甘特图显示
              </label>}
              {!isRelease && (effectiveStart || effectiveEnd) && (form.end || form.start) && (
                (effectiveStart && (form.start || form.end) < effectiveStart) ||
                (effectiveEnd && (form.end || form.start) > effectiveEnd)
              ) ? <div className="release-hint span-2">此节点超出项目总排期范围，保存时会提示核对排期影响。</div> : null}
              <label className="span-2">阶段资料{input('link', { type: 'url', placeholder: 'https://' })}</label>
              <label className="span-2">审片链接{input('reviewUrl', { type: 'url', placeholder: 'https://' })}</label>
            </>}
          </>}
          {scheduleImpact && <div role="alert" className="release-hint span-2" style={{ border: '1px solid var(--border)', padding: '10px 12px', borderRadius: '8px' }}>
            <strong>排期冲突与越界核对{scheduleImpact.releaseChanged ? `（${scheduleImpact.previousRelease} → ${scheduleImpact.nextRelease}）` : ''}</strong>
            {scheduleImpact.outOfRangeStages?.length > 0 && <p style={{ marginTop: '4px' }}>超出项目总排期的阶段：{scheduleImpact.outOfRangeStages.map(s => `${s.name}（${s.ownerName} · ${s.date}${s.reason ? ' · ' + s.reason : ''}）`).join('、')}</p>}
            {scheduleImpact.ownerConflicts?.length > 0 && <p style={{ marginTop: '4px' }}>人员跨项目时间撞期：{scheduleImpact.ownerConflicts.map(c => `${c.ownerName} 在「${c.projectName} · ${c.stageKind}」（${c.rangeText || c.date}）已有排期`).join('；')}</p>}
            {scheduleImpact.affectedStages?.length > 0 && <p style={{ marginTop: '4px' }}>涉及未完成节点：{scheduleImpact.affectedStages.map(s => `${s.name}（${s.ownerName}）`).join('、')}</p>}
            <div style={{ display: 'flex', gap: '8px', marginTop: '8px', justifyContent: 'flex-end' }}>
              <Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => setScheduleImpact(null)}>返回调整</Button>
              <Button type="button" size="xs" disabled={busy} onClick={() => submit(null, true)}>已知晓，继续保存</Button>
            </div>
          </div>}
          {error && <p role="alert" className="form-error span-2">{error}</p>}
          </Fields>
          <div className="form-actions span-2">
            {editingProject && !field && editor.record?.canDelete &&
              <Button type="button" className="mr-auto text-destructive" variant="ghost" onClick={deleteProject} disabled={busy || uploading}>
                <Trash2 size={15}/>{pending === 'delete' ? '删除中…' : '删除项目'}
              </Button>}
            {!editingProject && editor.record && !isRelease && !kindLocked && !(videoStage?.videos?.length) && !(videoStage?.archivedVideos?.length) &&
              <Button type="button" className="mr-auto text-destructive" variant="ghost" onClick={deleteStage} disabled={busy || uploading}>
                <Trash2 size={15}/>{pending === 'delete' ? '删除中…' : '删除阶段'}
              </Button>}
            <Button type="button" variant="outline" onClick={close} disabled={busy || uploading}>取消</Button>
            <Button disabled={busy || uploading || (creating && Boolean(scheduleImpact))}>{creating ? (busy ? '创建中…' : '创建项目') : pending === 'save' ? '保存中…' : '保存'}</Button>
          </div>
        </form>
        {videoStage && (reviewKinds.includes(videoStage.kind) || videoStage.videos?.length > 0) &&
          <div className="stage-upload-area"><VideoUpload stage={videoStage} onUploaded={onUploaded} onBusy={setUploading}/></div>}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}
