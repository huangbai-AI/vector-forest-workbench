import { Picker } from './components/ui/Picker.jsx'
import React, { useEffect, useMemo, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { AlertTriangle, Check, Loader2, Lock, Plus, SlidersHorizontal, Trash2, X } from 'lucide-react'
import { Card } from './components/ui/card.jsx'
import { Button } from './components/ui/button.jsx'
import {
  ALL_MODULE_IDS,
  DEFAULT_MEMBER_MODULE_IDS,
  DEFAULT_MEMBER_ROLE_ID,
  SUPER_ADMIN_ROLE_ID,
  WORKBENCH_MODULES,
  WORKBENCH_SECTIONS,
  isUserSuperAdmin,
} from './modules.js'

export default function RoleAccessSection({ currentUser, refreshTick = 0, onNotice, onRefreshAuth }) {
  const canManageRoles = isUserSuperAdmin(currentUser)
  const [config, setConfig] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  // 成员身份待确认映射：{ [memberId]: pendingRoleId }
  const [pendingRoleByUser, setPendingRoleByUser] = useState({})
  const [savingUserId, setSavingUserId] = useState('')
  const [savedUserId, setSavedUserId] = useState('')

  // 角色权限配置弹窗
  const [dialogOpen, setDialogOpen] = useState(false)
  const [selectedRoleId, setSelectedRoleId] = useState(DEFAULT_MEMBER_ROLE_ID)
  const [creatingNew, setCreatingNew] = useState(false)
  const [syncedRoleSig, setSyncedRoleSig] = useState('')
  const [draftName, setDraftName] = useState('')
  const [draftModules, setDraftModules] = useState([])
  const [savingRole, setSavingRole] = useState(false)
  const [confirmDeleteRole, setConfirmDeleteRole] = useState(false)
  const [confirmHideSelfMonitor, setConfirmHideSelfMonitor] = useState(false)
  const [dialogError, setDialogError] = useState('')
  const [dialogNotice, setDialogNotice] = useState('')

  function applyRoleConfig(nextConfig) {
    setConfig(nextConfig)
    const validIds = new Set((nextConfig?.roles || []).map(r => r.id))
    const roleByUserId = new Map((nextConfig?.users || []).map(u => [u.id, u.roleId]))
    setPendingRoleByUser(prev => {
      let changed = false
      const next = {}
      for (const [uid, rid] of Object.entries(prev)) {
        if (validIds.has(rid) && roleByUserId.get(uid) !== rid) {
          next[uid] = rid
        } else {
          changed = true
        }
      }
      return changed ? next : prev
    })
  }

  async function loadRoleConfig() {
    if (!canManageRoles) return
    setLoading(true)
    setError('')
    try {
      const res = await fetch('/api/workbench?roleConfig=1')
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || '无法读取成员身份配置')
      applyRoleConfig(json)
    } catch (err) {
      setError(err?.message || '无法读取成员身份配置')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void loadRoleConfig()
  }, [canManageRoles, currentUser?.id, refreshTick])

  const roles = config?.roles || []
  const users = config?.users || []
  const modules = config?.modules || WORKBENCH_MODULES
  const sections = config?.sections || WORKBENCH_SECTIONS
  const moduleById = useMemo(() => new Map(modules.map(m => [m.id, m])), [modules])

  const selectedRole = useMemo(() => {
    if (creatingNew) return null
    return roles.find(r => r.id === selectedRoleId)
      || roles.find(r => r.id === DEFAULT_MEMBER_ROLE_ID)
      || roles[0]
      || null
  }, [roles, selectedRoleId, creatingNew])

  const selectedRoleSig = creatingNew
    ? '__new__'
    : selectedRole
      ? `${selectedRole.id}|${selectedRole.name || ''}|${(selectedRole.visibleModules || []).join(',')}`
      : ''

  if (!creatingNew && selectedRole && selectedRoleSig !== syncedRoleSig) {
    setSyncedRoleSig(selectedRoleSig)
    if (selectedRole.id !== selectedRoleId) {
      setSelectedRoleId(selectedRole.id)
    }
    setDraftName(selectedRole.name || '')
    setDraftModules(Array.isArray(selectedRole.visibleModules) ? [...selectedRole.visibleModules] : [])
    setConfirmDeleteRole(false)
    setConfirmHideSelfMonitor(false)
  }

  const activeSuperAdminCount = useMemo(
    () => users.filter(u => u && !u.disabled && u.isSuperAdmin).length,
    [users],
  )

  const hasUnsavedRoleChanges = useMemo(() => {
    if (creatingNew) return Boolean(draftName.trim()) && draftModules.length > 0
    if (!selectedRole) return false
    if (draftName.trim() !== (selectedRole.name || '')) return true
    const prev = [...(selectedRole.visibleModules || [])].sort().join(',')
    const curr = [...draftModules].sort().join(',')
    return prev !== curr
  }, [creatingNew, selectedRole, draftName, draftModules])

  if (!canManageRoles) return null

  function openRoleDialog() {
    setCreatingNew(false)
    setSelectedRoleId(DEFAULT_MEMBER_ROLE_ID)
    setSyncedRoleSig('')
    setDialogError('')
    setDialogNotice('')
    setConfirmDeleteRole(false)
    setConfirmHideSelfMonitor(false)
    setDialogOpen(true)
  }

  function startCreateRole() {
    setCreatingNew(true)
    setSyncedRoleSig('__new__')
    setDraftName('')
    setDraftModules([...DEFAULT_MEMBER_MODULE_IDS])
    setConfirmDeleteRole(false)
    setConfirmHideSelfMonitor(false)
    setDialogError('')
    setDialogNotice('')
  }

  function selectExistingRole(roleId) {
    setCreatingNew(false)
    setSelectedRoleId(roleId)
    setConfirmDeleteRole(false)
    setConfirmHideSelfMonitor(false)
    setDialogError('')
    setDialogNotice('')
  }

  function toggleDraftModule(moduleId) {
    setConfirmHideSelfMonitor(false)
    setDraftModules(prev => (
      prev.includes(moduleId) ? prev.filter(id => id !== moduleId) : [...prev, moduleId]
    ))
  }

  async function confirmAssignMemberRole(member) {
    const nextRoleId = pendingRoleByUser[member.id]
    if (!member || !nextRoleId || nextRoleId === member.roleId || savingUserId) return
    setSavingUserId(member.id)
    setError('')
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'account.assignRole',
          input: { accountId: member.id, roleId: nextRoleId },
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || '切换成员身份失败')
      if (json.roleConfig) applyRoleConfig(json.roleConfig)
      setPendingRoleByUser(prev => {
        const next = { ...prev }
        delete next[member.id]
        return next
      })
      setSavedUserId(member.id)
      setTimeout(() => setSavedUserId(cur => (cur === member.id ? '' : cur)), 2200)
      onNotice?.(`已将「${member.name}」设为「${json.member?.roleName || nextRoleId}」`)
      if (member.id === currentUser?.id) {
        void onRefreshAuth?.()
      }
    } catch (err) {
      setError(err?.message || '切换成员身份失败')
    } finally {
      setSavingUserId('')
    }
  }

  async function executeSaveRole() {
    if (savingRole) return
    const cleanName = draftName.trim()
    if (!cleanName) {
      setDialogError('请填写角色名称')
      return
    }
    if (draftModules.length === 0) {
      setDialogError('请至少保留 1 个可见模块')
      return
    }
    setSavingRole(true)
    setDialogError('')
    setDialogNotice('')
    setConfirmHideSelfMonitor(false)
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'account.saveRole',
          input: {
            ...(creatingNew ? {} : { id: selectedRole.id }),
            name: cleanName,
            visibleModules: draftModules,
          },
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || '保存角色权限失败')
      if (json.roleConfig) applyRoleConfig(json.roleConfig)
      if (creatingNew && json.role?.id) {
        setCreatingNew(false)
        setSelectedRoleId(json.role.id)
      }
      setDialogNotice(`已保存「${json.role?.name || cleanName}」权限`)
      onNotice?.(`已更新角色「${json.role?.name || cleanName}」的可见模块`)
      if (!creatingNew && selectedRole?.id && (selectedRole.id === currentUser?.roleId || selectedRole.id === SUPER_ADMIN_ROLE_ID)) {
        void onRefreshAuth?.()
      }
    } catch (err) {
      setDialogError(err?.message || '保存角色权限失败')
    } finally {
      setSavingRole(false)
    }
  }

  function handleSaveRoleSubmit(e) {
    e?.preventDefault()
    if (savingRole) return
    const cleanName = draftName.trim()
    if (!cleanName) {
      setDialogError('请填写角色名称')
      return
    }
    if (draftModules.length === 0) {
      setDialogError('请至少保留 1 个可见模块')
      return
    }
    // 温和提醒：如果正在取消当前角色（或超级管理员角色）的运维监控可见权，保存前给一次温和确认，绝不锁死禁用
    const isEditingCurrentAdminRole = !creatingNew && selectedRole && (
      selectedRole.id === currentUser?.roleId || selectedRole.id === SUPER_ADMIN_ROLE_ID
    )
    const hadMonitor = Boolean(selectedRole?.visibleModules?.includes('monitor'))
    const removingMonitor = isEditingCurrentAdminRole && hadMonitor && !draftModules.includes('monitor')
    if (removingMonitor && !confirmHideSelfMonitor) {
      setConfirmHideSelfMonitor(true)
      setDialogError('')
      setDialogNotice('')
      return
    }
    void executeSaveRole()
  }

  async function deleteSelectedRole() {
    if (creatingNew || !selectedRole || selectedRole.builtin || savingRole) return
    setSavingRole(true)
    setDialogError('')
    setDialogNotice('')
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'account.deleteRole',
          input: { id: selectedRole.id },
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || '删除角色失败')
      if (json.roleConfig) applyRoleConfig(json.roleConfig)
      setSelectedRoleId(DEFAULT_MEMBER_ROLE_ID)
      setConfirmDeleteRole(false)
      setDialogNotice(`已删除角色「${selectedRole.name}」`)
      onNotice?.(`已删除角色「${selectedRole.name}」`)
    } catch (err) {
      setDialogError(err?.message || '删除角色失败')
    } finally {
      setSavingRole(false)
    }
  }

  return (
    <>
      <Card className="ops-fold-card ops-role-card" aria-label="成员身份分配">
        <div className="ops-role-bar-head">
          <h3>成员身份</h3>
          <Button type="button" size="xs" variant="outline" onClick={openRoleDialog}>
            <SlidersHorizontal size={13}/>角色权限
          </Button>
        </div>

        {error && <p className="ops-monitor-error ops-role-inline-err" role="alert">{error}</p>}

        {loading && !config ? (
          <div className="ops-clean-empty">正在读取成员列表…</div>
        ) : (
          <div className="ops-role-member-list">
            {users.map(member => {
              const isLastSuper = member.isSuperAdmin && !member.disabled && activeSuperAdminCount <= 1
              const isEnvLockedSuper = Boolean(member.envLockedSuperAdmin)
              const lockSuper = isLastSuper || isEnvLockedSuper
              const lockTitle = isEnvLockedSuper
                ? '该账号由环境变量锁定为超级管理员'
                : '团队至少需保留一位超级管理员'

              const rawPendingRoleId = pendingRoleByUser[member.id]
              const validPendingRoleId = rawPendingRoleId && roles.some(r => r.id === rawPendingRoleId)
                ? rawPendingRoleId
                : undefined
              const currentSelectVal = validPendingRoleId ?? member.roleId
              const isDirty = Boolean(validPendingRoleId && validPendingRoleId !== member.roleId)
              const isSaving = savingUserId === member.id
              const justSaved = savedUserId === member.id

              return (
                <div
                  key={member.id}
                  className={'ops-role-member-row' + (member.disabled ? ' is-disabled' : '')}
                  title={member.username}
                >
                  <div className="ops-role-member-info">
                    <span className={'ops-role-member-avatar' + (member.isSuperAdmin ? ' is-super' : '')}>
                      {(member.name || '?').slice(-2)}
                    </span>
                    <span className="ops-role-member-name">
                      <strong>{member.name}</strong>
                      {member.disabled && <span className="ops-role-disabled-pill">已停用</span>}
                    </span>
                  </div>

                  <div className="ops-role-member-control">
                    {justSaved && !isDirty && !isSaving && (
                      <span className="ops-role-saved-tick"><Check size={12}/>已生效</span>
                    )}

                    {lockSuper ? (
                      <span className="ops-role-super-lock" title={lockTitle}>
                        <Lock size={12}/>{member.roleName || '超级管理员'}
                      </span>
                    ) : (
                      <>
                        <Picker
                          aria-label={`设置 ${member.name} 的身份`}
                          className="ops-role-select"
                          value={currentSelectVal}
                          disabled={isSaving || Boolean(savingUserId && savingUserId !== member.id)}
                          onChange={e => {
                            const nextVal = e.target.value
                            setError('')
                            setPendingRoleByUser(prev => {
                              const next = { ...prev }
                              if (nextVal === member.roleId) delete next[member.id]
                              else next[member.id] = nextVal
                              return next
                            })
                          }}
                        >
                          {roles.map(r => (
                            <option key={r.id} value={r.id}>{r.name}</option>
                          ))}
                        </Picker>

                        {isDirty && (
                          <div className="ops-role-confirm-group">
                            <Button
                              type="button"
                              size="xs"
                              disabled={isSaving}
                              onClick={() => confirmAssignMemberRole(member)}
                            >
                              {isSaving ? <><Loader2 size={12} className="spin"/>生效中…</> : '确认'}
                            </Button>
                            {!isSaving && (
                              <Button
                                type="button"
                                size="xs"
                                variant="ghost"
                                onClick={() => setPendingRoleByUser(prev => {
                                  const next = { ...prev }
                                  delete next[member.id]
                                  return next
                                })}
                              >
                                取消
                              </Button>
                            )}
                          </div>
                        )}
                      </>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </Card>

      {/* 角色权限配置弹窗 */}
      <Dialog.Root open={dialogOpen} onOpenChange={setDialogOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay"/>
          <Dialog.Content className="dialog-content ops-role-config-dialog">
            <div className="dialog-head">
              <Dialog.Title>角色权限</Dialog.Title>
              <Dialog.Description>选择角色并勾选可见的工作台模块。</Dialog.Description>
            </div>
            <Dialog.Close className="icon-button dialog-close" aria-label="关闭角色权限弹窗"><X size={16}/></Dialog.Close>

            <div className="ops-role-dialog-body">
              <div className="ops-role-dialog-tabs">
                <div className="ops-role-tabs" role="tablist" aria-label="角色列表">
                  {roles.map(role => {
                    const active = !creatingNew && selectedRole?.id === role.id
                    return (
                      <button
                        key={role.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        className={'ops-role-tab' + (active ? ' is-active' : '')}
                        onClick={() => selectExistingRole(role.id)}
                      >
                        <span>{role.name}</span>
                      </button>
                    )
                  })}
                </div>
                <Button
                  type="button"
                  size="xs"
                  variant={creatingNew ? 'default' : 'outline'}
                  onClick={startCreateRole}
                >
                  <Plus size={12}/>新建角色
                </Button>
              </div>

              {dialogError && <p className="ops-monitor-error" role="alert">{dialogError}</p>}
              {dialogNotice && (
                <div className="ops-role-dialog-notice" role="status">
                  <Check size={13}/><span>{dialogNotice}</span>
                </div>
              )}

              {(creatingNew || selectedRole) && (
                <form className="ops-role-dialog-editor" onSubmit={handleSaveRoleSubmit}>
                  <div className="ops-role-meta-row">
                    <label className="ops-role-field">
                      <span>角色名称</span>
                      <input
                        required
                        maxLength={24}
                        value={draftName}
                        placeholder="例如：运营、剪辑、编导"
                        onChange={e => {
                          setConfirmHideSelfMonitor(false)
                          setDraftName(e.target.value)
                        }}
                      />
                    </label>
                    <button
                      type="button"
                      className="ops-link-btn"
                      onClick={() => {
                        setConfirmHideSelfMonitor(false)
                        setDraftModules([...ALL_MODULE_IDS])
                      }}
                    >
                      全选模块
                    </button>
                  </div>

                  <div className="ops-role-sections">
                    {sections.map(sec => (
                      <div key={sec.id} className="ops-role-sec-group">
                        <span className="ops-role-sec-label">{sec.label}</span>
                        <div className="ops-role-mod-grid">
                          {sec.modules.map(modId => {
                            const mod = moduleById.get(modId)
                            if (!mod) return null
                            const checked = draftModules.includes(modId)
                            return (
                              <button
                                key={modId}
                                type="button"
                                aria-pressed={checked}
                                title={mod.description}
                                className={'ops-role-mod-chip' + (checked ? ' is-checked' : '')}
                                onClick={() => toggleDraftModule(modId)}
                              >
                                <span className="ops-role-mod-check" aria-hidden="true">
                                  {checked ? <Check size={11} strokeWidth={2.6}/> : null}
                                </span>
                                <span className="ops-role-mod-text">
                                  <strong>{mod.label}</strong>
                                </span>
                              </button>
                            )
                          })}
                        </div>
                      </div>
                    ))}
                  </div>

                  {confirmHideSelfMonitor && (
                    <div className="ops-role-warn-confirm" role="alert">
                      <AlertTriangle size={14}/>
                      <span>
                        取消「运维监控」后，当前管理员角色侧边栏将不再显示运维入口，确定保存吗？
                      </span>
                      <div className="ops-role-warn-actions">
                        <Button type="button" size="xs" variant="outline" disabled={savingRole} onClick={() => setConfirmHideSelfMonitor(false)}>
                          返回修改
                        </Button>
                        <Button type="button" size="xs" disabled={savingRole} onClick={() => void executeSaveRole()}>
                          {savingRole ? <><Loader2 size={12} className="spin"/>保存中…</> : '确认保存'}
                        </Button>
                      </div>
                    </div>
                  )}

                  <div className="ops-role-editor-foot">
                    <div className="ops-role-foot-left">
                      {!creatingNew && selectedRole && !selectedRole.builtin && (
                        confirmDeleteRole ? (
                          <>
                            <Button type="button" size="xs" variant="destructive" disabled={savingRole} onClick={deleteSelectedRole}>
                              确认删除
                            </Button>
                            <Button type="button" size="xs" variant="ghost" disabled={savingRole} onClick={() => setConfirmDeleteRole(false)}>
                              取消
                            </Button>
                          </>
                        ) : (
                          <Button type="button" size="xs" variant="ghost" disabled={savingRole} onClick={() => setConfirmDeleteRole(true)}>
                            <Trash2 size={12}/>删除角色
                          </Button>
                        )
                      )}
                    </div>
                    <div className="ops-role-foot-actions">
                      {creatingNew ? (
                        <Button type="button" size="xs" variant="ghost" disabled={savingRole} onClick={() => selectExistingRole(DEFAULT_MEMBER_ROLE_ID)}>
                          取消
                        </Button>
                      ) : hasUnsavedRoleChanges ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={savingRole}
                          onClick={() => {
                            setDraftName(selectedRole.name || '')
                            setDraftModules([...(selectedRole.visibleModules || [])])
                            setConfirmHideSelfMonitor(false)
                          }}
                        >
                          还原
                        </Button>
                      ) : null}
                      <Button
                        type="submit"
                        size="xs"
                        disabled={savingRole || !hasUnsavedRoleChanges || draftModules.length === 0 || !draftName.trim()}
                      >
                        {savingRole
                          ? <><Loader2 size={12} className="spin"/>保存中…</>
                          : creatingNew
                            ? '创建角色'
                            : '保存'}
                      </Button>
                    </div>
                  </div>
                </form>
              )}
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  )
}
