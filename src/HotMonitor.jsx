import React, { useEffect, useRef, useState } from 'react'
import { Settings2 } from 'lucide-react'
import { Alert, Checkbox, Field, Input, Modal, Select, Switch, Textarea } from './components/ui/controls.jsx'
import { Button } from './components/ui/button.jsx'
import { networks, sourceNames, intervals, sourcesFor } from './hot-monitor-options.js'
import { stamp } from './hot-board-ui.js'
import './hot-monitor.css'

function NetworkSelect({ value, change }) {
  return (
    <Select aria-label="监测平台" value={value} onChange={(e) => change(e.target.value)}>
      {Object.entries(networks).map(([p, label]) => (
        <option key={p} value={p}>
          {label}
        </option>
      ))}
    </Select>
  )
}
function SourceStatus({ stat, resume, retry }) {
  const { last, blocked, success } = stat
  if (!last) return <small>暂无采集记录</small>
  return (
    <div className="hm-status">
      <small>
        {stamp(new Date(last.started).toISOString())} ·{' '}
        {!last.ended
          ? '采集中'
          : last.received == null
            ? '未回传'
            : '读取 ' + last.received + ' 条 · 新增观测 ' + last.inserted + ' 条'}
      </small>
      {last.reason && (
        <span>
          {blocked && '已暂停 · '}
          {last.reason}
        </span>
      )}
      {last.reason && success && <small>上次成功 {stamp(new Date(success).toISOString())}</small>}
      {blocked && (
        <Button variant="outline" size="sm" disabled={resume} onClick={retry}>
          {resume ? '保存后恢复' : '恢复此来源'}
        </Button>
      )}
    </div>
  )
}
function Settings({ request, close, initial }) {
  const [platform, setPlatform] = useState(initial)
  const [drafts, setDrafts] = useState({})
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [rev, reload] = useState(0)
  const current = drafts[platform]
  const changed = Object.values(drafts).filter((x) => x.dirty)
  const body = useRef(null)
  useEffect(() => {
    let live = true
    setError('')
    request('hotMonitorSettings')
      .then(({ platforms }) => {
        if (live)
          setDrafts(
            Object.fromEntries(
              platforms.map((item) => [
                item.platform,
                {
                  ...item,
                  words: item.keywords.join('\n'),
                  resume: [],
                  unmute: [],
                  list: item.followed
                    .map((a) => [a.authorId, a.profileUrl, a.author].filter(Boolean).join(' '))
                    .join('\n'),
                },
              ]),
            ),
          )
      })
      .catch((err) => {
        if (live) setError(err.message)
      })
    return () => {
      live = false
    }
  }, [rev])
  function edit(fields) {
    setDrafts((all) => ({ ...all, [platform]: { ...all[platform], ...fields, dirty: true } }))
    setError('')
  }
  function change(p) {
    setPlatform(p)
    body.current?.scrollTo(0, 0)
  }
  async function save() {
    setSaving(true)
    setError('')
    try {
      const changes = changed.map(
        ({ platform, revision, enabled, sources, hours, words, following, resume, closing, minLikes, unmute }) => ({
          platform,
          revision,
          enabled,
          sources,
          hours,
          unmute,
          ...(platform === 'x' && { minLikes: /^\d+$/.test(minLikes) ? Number(minLikes) : null }),
          keywords: words
            .split('\n')
            .map((x) => x.trim())
            .filter(Boolean),
          following,
          resume,
          closing,
        }),
      )
      await request('hotMonitorSettings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ changes }),
      })
      close(true)
    } catch (err) {
      setError(err.message)
      setSaving(false)
    }
  }
  return (
    <Modal
      open
      title="采集来源设置"
      className="hm-settings"
      onOpenChange={() => !saving && close(false)}
      footer={
        <>
          {error && <Alert tone="error">{error}</Alert>}
          {!current && error && (
            <Button variant="outline" onClick={() => reload((v) => v + 1)}>
              重试
            </Button>
          )}
          <Button variant="outline" disabled={saving} onClick={() => close(false)}>
            取消
          </Button>
          <Button disabled={!changed.length || saving} onClick={save}>
            {saving ? '保存中…' : '保存设置'}
          </Button>
        </>
      }
    >
      {!current ? (
        <div role="status">{error ? '暂时无法读取配置' : '正在读取配置…'}</div>
      ) : (
        <div className="hm-layout" inert={saving}>
          <nav aria-label="设置平台">
            {Object.entries(networks).map(([p, label]) => (
              <button key={p} aria-pressed={platform === p} onClick={() => change(p)}>
                {label}
                <small>
                  {!drafts[p].enabled
                    ? '关闭'
                    : drafts[p].stats.some((s) => s.blocked && drafts[p].sources.includes(s.source))
                      ? '受限'
                      : '启用'}
                </small>
              </button>
            ))}
          </nav>
          <div className="hm-mobile">
            <NetworkSelect value={platform} change={change} />
          </div>
          <div className="hm-form" ref={body} key={platform}>
            <div className="hm-line">
              <strong>{networks[platform]}</strong>
              <Switch label="启用采集" checked={current.enabled} onCheckedChange={(enabled) => edit({ enabled })} />
            </div>
            {sourcesFor(platform).map((s) => {
              const stat = current.stats.find((x) => x.source === s)
              const checked = current.sources.includes(s)
              return (
                <section key={s}>
                  <div className="hm-line">
                    <Checkbox
                      label={sourceNames[s]}
                      checked={checked}
                      onCheckedChange={(on) =>
                        edit({ sources: on ? [...current.sources, s] : current.sources.filter((v) => v !== s) })
                      }
                    />
                    {s === 'profile' ? (
                      <small>每天 22:00 起轮查</small>
                    ) : s === 'library' ? (
                      <small>去重后逐条回查原作</small>
                    ) : (
                      <Select
                        aria-label="发现频率"
                        value={current.hours}
                        disabled={!checked}
                        onChange={(e) => edit({ hours: Number(e.target.value) })}
                      >
                        {intervals.map((n) => (
                          <option key={n} value={n}>
                            每 {n} 小时
                          </option>
                        ))}
                      </Select>
                    )}
                  </div>
                  <SourceStatus
                    stat={stat}
                    resume={current.resume.includes(s)}
                    retry={() => edit({ resume: [...current.resume, s] })}
                  />
                  {checked && s === 'search' && platform === 'x' && (
                    <Field label="最低点赞数" hint="所有 X 搜索词共用，填 0 不设门槛。">
                      <Input type="text" inputMode="numeric" value={current.minLikes}
                        onChange={(e) => edit({ minLikes: e.target.value.trim() })} />
                    </Field>
                  )}
                  {checked && s === 'search' && (
                    <Field label="轮换搜索词" hint="每行一个，每轮搜索一个词。">
                      <Textarea value={current.words} onChange={(e) => edit({ words: e.target.value })} />
                    </Field>
                  )}
                  {checked && s === 'profile' && (
                    <details>
                      <summary>已关注名单 · {current.followed.length} 人</summary>
                      <Field
                        label="已核实的关注账号"
                        hint="每行填平台稳定编号、主页网址和昵称，用空格分隔。保存后按整份名单更新关注标记，不操作平台账号。"
                      >
                        <Textarea
                          rows={5}
                          value={current.following ?? current.list}
                          onChange={(e) => edit({ following: e.target.value })}
                        />
                      </Field>
                      {current.followed.length > 0 && <small>上次核对 {stamp(current.followed[0].checkedAt)}</small>}
                    </details>
                  )}
                </section>
              )
            })}
            <details>
              <summary>已屏蔽作者 · {current.muted.length} 人</summary>
              {current.muted.length ? current.muted.map(({ authorId, author }) => {
                const restore = current.unmute.includes(authorId)
                return <div className="hm-muted-author" key={authorId}>
                  <span>{author || '未标注昵称'}<small>{authorId}</small></span>
                  <Button size="sm" variant="outline" onClick={() => edit({
                    unmute: restore ? current.unmute.filter(id => id !== authorId) : [...current.unmute, authorId],
                  })}>{restore ? '撤销恢复' : '恢复'}</Button>
                </div>
              }) : <small>暂无屏蔽记录</small>}
              {current.unmute.length > 0 && <small>保存后恢复 {current.unmute.length} 位作者及其作品。</small>}
            </details>
            {platform !== 'youtube' && (
              <details>
                <summary>补录已授权的日终粉丝数</summary>
                <Field
                  label="近 30 个完整日"
                  hint="每行填写日期、稳定编号和粉丝数，空格分隔。仅限授权后台的北京时间日终整数，主页读数不可填入。"
                >
                  <Textarea value={current.closing ?? ''} onChange={(e) => edit({ closing: e.target.value })} />
                </Field>
              </details>
            )}
          </div>
        </div>
      )}
    </Modal>
  )
}
export function MonitorButton({ request, platform, saved }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button aria-label="采集来源设置" title="采集来源设置" onClick={() => setOpen(true)}>
        <Settings2 size={16} />
      </button>
      {open && (
        <Settings
          request={request}
          initial={platform}
          close={(ok) => {
            setOpen(false)
            if (ok) saved()
          }}
        />
      )}
    </>
  )
}
