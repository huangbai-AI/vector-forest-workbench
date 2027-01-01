import React, { useEffect, useState } from 'react'
import { ArrowUpRight, BookOpen, Image, RefreshCw } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { runLocalCliChat } from './local-cli-bridge.js'
import './project-plans.css'

// Called only for a task returned by this device's own save. Viewing the
// project or refreshing another team member's window never starts a model.
export async function runLocalPlan(task, request) {
  const { system, prompt } = await request('plan.local', task)
  if (!prompt) return
  let reply
  try {
    const result = await runLocalCliChat({ system, prompt })
    reply = result.reply
  } catch {
    return request('plan.complete', { ...task, failed: true })
  }
  await request('plan.complete', { ...task, reply })
}

export function useProjectPlans(project) {
  const [result, setResult] = useState(null)
  const refs = project?.workflow?.plans
  const projectId = project?.id
  const version = JSON.stringify([projectId, refs])
  const active = Boolean(refs?.script || refs?.brief || refs?.start)
  useEffect(() => {
    if (!active) return
    const controller = new AbortController()
    let timer
    let retries = 0
    async function read() {
      try {
        const response = await fetch('/api/workbench?projectPlans=' + encodeURIComponent(projectId), { signal: controller.signal })
        if (!response.ok) throw new Error('未能读取项目方案')
        const plans = await response.json()
        if (controller.signal.aborted) return
        retries = 0
        setResult({ version, plans })
        if (Object.values(plans).some(plan => plan.pending)) timer = setTimeout(read, 1800)
      } catch (error) {
        if (controller.signal.aborted) return
        if (retries < 3) {
          retries++
          timer = setTimeout(read, 2500 * retries)
          return
        }
        setResult({ version, error: error.message })
      }
    }
    read()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [projectId, version, active])
  if (!active) return {}
  if (result?.version !== version) return { loading: true }
  const { brief, script, start } = result.plans || {}
  return {
    topics: brief || (start?.kind !== 'cover' ? start : null),
    cover: script || (start?.kind === 'cover' ? start : null),
    error: result.error,
  }
}

export function PlanSource({ plan }) {
  return <div className="plan-source" role="status">
    <span>{plan.source || '项目资料'} · {plan.ai ? 'AI 推荐' : plan.kind === 'cover' ? '脚本摘录' : '关键词匹配'}
      {plan.truncated && ' · 飞书正文已截取'}</span>
    {plan.pending && <span>{plan.local ? '本机 AI 分析中' : '正在分析…'}</span>}
    {plan.problem && <span className="plan-error">{plan.problem}</span>}
  </div>
}

export function ProjectLinks({ project, drafts, syncSource, progress }) {
  const { topics, cover, loading, error } = useProjectPlans(project)
  const [problem, setProblem] = useState('')
  const [busy, setBusy] = useState('')
  async function sync(key) {
    setBusy(key)
    setProblem('')
    try { await syncSource(key) }
    catch (error) { setProblem(error.message) }
    finally { setBusy('') }
  }
  function entry(icon, title, plan, key, href, empty) {
    const changed = Boolean(drafts[key])
    const pending = (!changed && (loading || plan?.pending)) || busy === key
    const detail = plan?.summary || plan?.matches?.[0]?.title
    const linked = progress?.topics
    const output = progress?.cover
    const summary = key === 'brief'
      ? (linked?.length ? '已关联 ' + linked.length + ' 条 · ' + (linked[0].title || linked[0].url) : '')
      : output?.count ? (output.final ? '已定稿 · ' : '') + '已生成 ' + output.count + ' 张封面' + (output.copy ? ' · 含文案' : '')
        : output?.copy ? '已生成标题或文案' : ''
    const label = summary || detail || (plan ? '没有匹配的选题' : empty)
    const status = plan?.problem && (detail || summary) ? ((summary || (plan.kind === 'cover' ? '已有脚本摘录' : '已匹配选题')) + ' · AI 未完成') : plan?.problem || label
    const preview = key === 'script' && (output?.final?.imageUrl || output?.latest?.imageUrl || project.workflow?.artifacts?.coverImageUrl)
    return <div className="project-link-item">
      <a href={href}>{preview ? <img className="studio-thumb" alt="项目封面" src={preview}/> : icon}{title}<ArrowUpRight size={14}/></a>
      <p role="status" title={plan?.problem || label}>
        {changed ? '同步时保存当前工作稿' : pending ? '正在分析…' : status}
      </p>
      <Button type="button" size="sm" variant="outline" disabled={Boolean(busy || pending)} onClick={() => sync(key)}
        aria-label={'同步' + title}><RefreshCw size={14}/>{pending ? '同步中…' : '同步'}</Button>
    </div>
  }
  return <>
    <div className="project-links" aria-label="项目联动">
      {entry(<BookOpen size={16}/>, '选题中台', topics, 'brief', '#topics', '未关联')}
      {entry(<Image size={16}/>, '封面与文案', cover, 'script', '#cover/' + project.id, project.link ? '可从文档读取脚本' : '未关联')}
    </div>
    {(error || problem) && <p role="alert" className="form-error">{problem || error}</p>}
  </>
}

export function TopicPlan({ project, items, open }) {
  const { topics, loading, error } = useProjectPlans(project)
  if (!project || (!topics && !loading && !error)) return null
  const matches = topics?.matches?.filter(row => items.some(item => !item.deletedAt && item.id === row.id)) || []
  return <section className="plan-panel panel">
    <div className="plan-head">
      <h3>{project.name} · 选题推荐</h3>
      <a href={'#studio/' + project.id + '/brief'}>查看品牌 brief <ArrowUpRight size={14}/></a>
    </div>
    {topics && <PlanSource plan={topics}/>}
    {topics?.summary && <p>{topics.summary}</p>}
    {matches.map(row => <button className="plan-match" type="button" key={row.id} onClick={() => open(row.id)}>
      <strong>{row.title}</strong><span>{row.reason}</span>
    </button>)}
    {!matches.length && !topics?.problem && <p>{error || (loading || topics?.pending ? '正在匹配团队选题…' :
      topics ? '库中暂无合适的参考。可补充产品用途和目标受众后再同步。' : '在项目协作中保存品牌 brief，自动匹配团队选题。')}</p>}
  </section>
}
