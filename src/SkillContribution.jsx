import React, { useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { ExternalLink, GitPullRequest, X } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { packLocalSkillAsBlob } from './local-skills-bridge.js'

export function ReviewTag({ pr }) {
  if (!pr?.url || !/^https:\/\/github\.com\//i.test(pr.url)) return null
  const url = pr.count > 1 ? pr.url.replace(/\/pull\/\d+$/, '/pulls') : pr.url
  return (
    <a className="skill-review-tag" href={url} target="_blank" rel="noreferrer"
      title="在 GitHub 查看待审核的修改">
      <GitPullRequest size={13}/>PR 待审核{pr.count > 1 ? ' · ' + pr.count : ''}<ExternalLink size={11}/>
    </a>
  )
}

export function SkillContribution({ dialogFocus, draft, onClose, onCreated }) {
  const { skill, local, info, summary } = draft
  const [title, setTitle] = useState('更新「' + skill.name + '」')
  const [body, setBody] = useState('')
  const [file, setFile] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [needsPackage, setNeedsPackage] = useState(false)
  const diverged = info?.status === 'conflict'
  const direct = !needsPackage && local?.contentHash && (
    (info?.status === 'local_modified' && info.baseHash === skill.contentHash) ||
    (diverged && /^[a-f0-9]{16}$/.test(info.baseHash))
  )
  const blocked = !skill.githubUrl ? '该 Skill 还没有关联 GitHub 仓库，请联系超级管理员。'
    : !skill.contentHash ? '当前版本还未就绪，请先下载团队版，再刷新列表。' : ''

  async function submit(event) {
    event.preventDefault()
    if (busy || blocked || !title.trim() || (!direct && !file)) return
    setBusy(true)
    setError('')
    let packageToken
    try {
      let blob = file
      if (direct) {
        const packed = await packLocalSkillAsBlob(skill.slug)
        if (packed.contentHash !== local.contentHash) throw new Error('本机内容已变化，请关闭并重新查看改动。')
        blob = packed.blob
      }
      if (blob.size > 80 * 1024 * 1024) throw new Error('压缩包超过 80 MB，请先移除无关素材。')
      const stage = await fetch('/api/workbench?skillPackage=1&name=' + encodeURIComponent(skill.slug + '.zip'), {
        method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: blob,
      })
      const pkg = await stage.json()
      if (!stage.ok || !pkg.packageToken) throw new Error(pkg.error || '暂时无法读取安装包')
      packageToken = pkg.packageToken
      if (pkg.contentHash === skill.contentHash) throw new Error('与团队版内容一致，无需提 PR。')
      const result = await fetch('/api/workbench', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'skills.createPR', input: {
          id: skill.id, githubVersion: skill.githubVersion, packageToken, title: title.trim(), body: body.trim(),
          expectedUpdatedAt: skill.updatedAt, baseHash: skill.contentHash,
          ...(direct && diverged ? { localBaseHash: info.baseHash } : {}),
        } }),
      })
      const json = await result.json()
      if (result.status === 409 && json.code === 'SKILL_BASE_UNAVAILABLE') {
        setNeedsPackage(true)
        throw new Error('未能核对上次同步的版本，已停止提交。请先把本机修改合入最新线上版，再选择完整压缩包。')
      }
      if (!result.ok || !json.openPr?.url) throw new Error(json.error || '提交失败，请检查 GitHub 仓库权限。')
      packageToken = null
      onCreated(skill.id, json.openPr)
    } catch (err) {
      setError(err.message || '暂时无法提交，请稍后再试。')
      setBusy(false)
    } finally {
      if (packageToken) {
        fetch('/api/workbench', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'skills.discardStage', input: { packageToken } }) }).catch(() => {})
      }
    }
  }

  return (
    <Dialog.Root open onOpenChange={open => { if (!open && !busy) onClose() }}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay skill-overlay"/>
        <Dialog.Content {...dialogFocus} className="dialog-content skill-dialog-content">
          <div className="dialog-head">
            <Dialog.Title>提 PR · {skill.name}</Dialog.Title>
            <Dialog.Close className="icon-button dialog-close" disabled={busy} aria-label="关闭"><X size={18}/></Dialog.Close>
          </div>
          <Dialog.Description className="skill-pr-note">{blocked || '修改会提交到 GitHub 等待审核，团队版和本机文件保持不变。'}</Dialog.Description>
          {!blocked && (
            <form className="skill-pr-form" onSubmit={submit}>
              <a className="skill-repo-link" href={skill.githubUrl} target="_blank" rel="noreferrer">
                {skill.githubUrl}<ExternalLink size={14}/>
              </a>
              {direct ? (
                <div className="skill-pr-files">
                  {diverged ? '只提交上次同步后的本机改动。如有冲突，由审核人在 GitHub 处理。' : '将提交本机目录的改动。'}
                  请确认没有个人照片或私密资料。
                  {!diverged && !!summary?.files?.length && <ul>{summary.files.map((s, i) => <li key={i}>{s}</li>)}</ul>}
                </div>
              ) : (
                <label className="skill-field">
                  <span>选择完整的 Skill 压缩包</span>
                  <small className="skill-field-hint">
                    {['conflict', 'unknown'].includes(info?.status) && '两版有差异，请先保留本机副本。'}
                    缺少的文件会在 PR 中标为删除，请使用已合入修改的完整线上版。
                  </small>
                  <input type="file" accept=".zip,.skill" required disabled={busy}
                    onChange={e => setFile(e.target.files[0] || null)}/>
                </label>
              )}
              <label className="skill-field">标题
                <input required maxLength={100} value={title} disabled={busy} onChange={e => setTitle(e.target.value)}/>
              </label>
              <label className="skill-field">修改说明
                <textarea rows={3} maxLength={1500} disabled={busy} placeholder="改了什么，为什么改" value={body} onChange={e => setBody(e.target.value)}/>
              </label>
              {error && <div className="skill-pr-error" role="alert">{error}</div>}
              <div className="skill-dialog-foot">
                <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
                <Button type="submit" disabled={busy || !title.trim() || (!direct && !file)}>
                  {busy ? '正在提交…' : '提交到 GitHub'}
                </Button>
              </div>
            </form>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
