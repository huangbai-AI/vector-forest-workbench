import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const runExec = promisify(execFile)

// 1x1 PNG Base64 测试截图
const TINY_PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

test('身份与模块权限隔离（运维按身份授权、团队管理仅超管可用、自定义身份动态生效）与问题反馈全流程', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vf-roles-feedback-'))
  const prevData = process.env.WORKBENCH_DATA
  const prevTeam = process.env.WORKBENCH_TEAM_ACCOUNTS
  const prevInvite = process.env.WORKBENCH_INVITE_ONLY
  const prevOpsAdmin = process.env.VF_OPS_ADMIN_EMAILS

  process.env.WORKBENCH_DATA = dir
  process.env.WORKBENCH_INVITE_ONLY = '0'
  delete process.env.VF_OPS_ADMIN_EMAILS
  process.env.WORKBENCH_TEAM_ACCOUNTS = JSON.stringify([
    ['huangbai@vf.test', '黄白', 'super-pass-2026', 'admin'],
    ['yiling@vf.test', '奕伶', 'member-pass-2026', 'member'],
    ['zhengyuan@vf.test', '正源', 'member-pass-2026', 'member'],
  ])

  const { api } = await import('../server.mjs')
  const server = createServer(api)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`

  t.after(async () => {
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
    if (prevData === undefined) delete process.env.WORKBENCH_DATA; else process.env.WORKBENCH_DATA = prevData
    if (prevTeam === undefined) delete process.env.WORKBENCH_TEAM_ACCOUNTS; else process.env.WORKBENCH_TEAM_ACCOUNTS = prevTeam
    if (prevInvite === undefined) delete process.env.WORKBENCH_INVITE_ONLY; else process.env.WORKBENCH_INVITE_ONLY = prevInvite
    if (prevOpsAdmin === undefined) delete process.env.VF_OPS_ADMIN_EMAILS; else process.env.VF_OPS_ADMIN_EMAILS = prevOpsAdmin
    await rm(dir, { recursive: true, force: true })
  })

  async function req(urlPath, { method = 'GET', cookie = '', body = null } = {}) {
    const res = await fetch(`${base}${urlPath}`, {
      method,
      headers: {
        ...(body !== null ? { 'Content-Type': 'application/json' } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
      },
      ...(body !== null ? { body: JSON.stringify(body) } : {}),
    })
    const setCookie = res.headers.get('set-cookie')?.split(';')[0] || ''
    const ct = res.headers.get('content-type') || ''
    const data = ct.includes('application/json') ? await res.json().catch(() => null) : await res.arrayBuffer()
    return { status: res.status, data, cookie: setCookie, contentType: ct }
  }

  // 1. 超级管理员与普通成员登录，校验默认可见模块与运维严格隔离
  const adminSign = await req('/api/workbench', {
    method: 'POST',
    body: { action: 'account.signIn', input: { email: 'huangbai@vf.test', password: 'super-pass-2026' } },
  })
  assert.equal(adminSign.status, 200)
  assert.equal(adminSign.data.user.isSuperAdmin, true)
  assert.equal(adminSign.data.user.roleName, '超级管理员')
  assert.ok(adminSign.data.user.visibleModules.includes('monitor'))
  assert.ok(adminSign.data.user.visibleModules.includes('feedback'))

  const memberSign = await req('/api/workbench', {
    method: 'POST',
    body: { action: 'account.signIn', input: { email: 'yiling@vf.test', password: 'member-pass-2026' } },
  })
  assert.equal(memberSign.status, 200)
  assert.equal(memberSign.data.user.isSuperAdmin, false)
  assert.equal(memberSign.data.user.roleName, '团队成员')
  assert.equal(memberSign.data.user.visibleModules.includes('monitor'), false)
  assert.equal(memberSign.data.user.visibleModules.includes('feedback'), true)

  const member2Sign = await req('/api/workbench', {
    method: 'POST',
    body: { action: 'account.signIn', input: { email: 'zhengyuan@vf.test', password: 'member-pass-2026' } },
  })
  assert.equal(member2Sign.status, 200)

  // 普通成员访问首页不泄露 opsAlert，访问运维监控和身份配置全部 403
  const memHome = await req('/api/workbench', { cookie: memberSign.cookie })
  assert.equal(memHome.status, 200)
  assert.equal(memHome.data.opsAlert, null)
  assert.equal((await req('/api/workbench?opsMonitor=1', { cookie: memberSign.cookie })).status, 403)
  assert.equal((await req('/api/workbench?opsAlert=1', { cookie: memberSign.cookie })).status, 403)
  assert.equal((await req('/api/workbench?roleConfig=1', { cookie: memberSign.cookie })).status, 403)
  assert.equal((await req('/api/workbench', {
    method: 'POST',
    cookie: memberSign.cookie,
    body: { action: 'ops.acknowledgeErrors', input: { all: true } },
  })).status, 403)
  assert.equal((await req('/api/workbench', {
    method: 'POST',
    cookie: memberSign.cookie,
    body: { action: 'account.saveRole', input: { name: '非法身份', visibleModules: ['overview'] } },
  })).status, 403)

  // 超级管理员正常访问运维监控、首页 opsAlert 与身份配置
  const admHome = await req('/api/workbench', { cookie: adminSign.cookie })
  assert.equal(admHome.status, 200)
  assert.ok(admHome.data.opsAlert && typeof admHome.data.opsAlert === 'object')
  assert.equal((await req('/api/workbench?opsMonitor=1', { cookie: adminSign.cookie })).status, 200)

  const cfgRes = await req('/api/workbench?roleConfig=1', { cookie: adminSign.cookie })
  assert.equal(cfgRes.status, 200)
  assert.ok(cfgRes.data.roles.some(r => r.id === 'admin' && r.isSuperAdmin))
  assert.ok(cfgRes.data.roles.some(r => r.id === 'member' && !r.isSuperAdmin))
  assert.ok(cfgRes.data.modules.some(m => m.id === 'feedback'))
  assert.ok(cfgRes.data.modules.some(m => m.id === 'monitor'))

  // 2. 身份配置规则校验：超管与运维监控均可自由配置，但禁止空模块、禁止降级最后一个超管、禁止删除内置角色
  const editAdminRes = await req('/api/workbench', {
    method: 'POST',
    cookie: adminSign.cookie,
    body: {
      action: 'account.saveRole',
      input: { id: 'admin', name: '超级管理员', visibleModules: ['overview', 'studio', 'feedback', 'monitor'] },
    },
  })
  assert.equal(editAdminRes.status, 200)
  assert.deepEqual(editAdminRes.data.role.visibleModules, ['overview', 'studio', 'feedback', 'monitor'])
  // 恢复超管全部模块，便于后续用例校验
  const restoreAdminRes = await req('/api/workbench', {
    method: 'POST',
    cookie: adminSign.cookie,
    body: {
      action: 'account.saveRole',
      input: { id: 'admin', name: '超级管理员', visibleModules: cfgRes.data.modules.map(m => m.id) },
    },
  })
  assert.equal(restoreAdminRes.status, 200)
  assert.equal(restoreAdminRes.data.role.visibleModules.length, cfgRes.data.modules.length)

  // 非超管角色也可以配置「运维监控」可见（仅查看运维监控，角色权限管理仍仅超管可用）
  const opsHelperRes = await req('/api/workbench', {
    method: 'POST',
    cookie: adminSign.cookie,
    body: { action: 'account.saveRole', input: { name: '运维协助', visibleModules: ['overview', 'monitor', 'feedback'] } },
  })
  assert.equal(opsHelperRes.status, 200)
  assert.ok(opsHelperRes.data.role.visibleModules.includes('monitor'))
  await req('/api/workbench', {
    method: 'POST',
    cookie: adminSign.cookie,
    body: { action: 'account.assignRole', input: { accountId: memberSign.data.user.id, roleId: opsHelperRes.data.role.id } },
  })
  assert.equal((await req('/api/workbench?opsMonitor=1', { cookie: memberSign.cookie })).status, 200)
  assert.equal((await req('/api/workbench?roleConfig=1', { cookie: memberSign.cookie })).status, 403)
  assert.equal((await req('/api/workbench?teamAccess=1', { cookie: memberSign.cookie })).status, 403)
  assert.equal((await req('/api/workbench', {
    method: 'POST', cookie: memberSign.cookie,
    body: { action: 'account.createInvite', input: {} },
  })).status, 403)
  assert.ok((await req('/api/workbench?activity=1&mine=0', { cookie: memberSign.cookie })).data.items.every(row => row.accountId === memberSign.data.user.id))
  await req('/api/workbench', {
    method: 'POST',
    cookie: adminSign.cookie,
    body: { action: 'account.deleteRole', input: { id: opsHelperRes.data.role.id } },
  })
  assert.equal((await req('/api/workbench?opsMonitor=1', { cookie: memberSign.cookie })).status, 403)

  assert.equal((await req('/api/workbench', {
    method: 'POST',
    cookie: adminSign.cookie,
    body: { action: 'account.saveRole', input: { name: '零模块', visibleModules: [] } },
  })).status, 400)

  assert.equal((await req('/api/workbench', {
    method: 'POST',
    cookie: adminSign.cookie,
    body: { action: 'account.assignRole', input: { accountId: adminSign.data.user.id, roleId: 'member' } },
  })).status, 400)

  assert.equal((await req('/api/workbench', {
    method: 'POST',
    cookie: adminSign.cookie,
    body: { action: 'account.deleteRole', input: { id: 'member' } },
  })).status, 400)

  assert.equal((await req('/api/workbench', {
    method: 'POST',
    cookie: adminSign.cookie,
    body: { action: 'account.deleteRole', input: { id: 'admin' } },
  })).status, 400)

  // 3. 新建自定义身份「剪辑师」（仅开放总览、协作、审片、问题反馈），并分配给奕伶 -> 实时生效
  const createRoleRes = await req('/api/workbench', {
    method: 'POST',
    cookie: adminSign.cookie,
    body: {
      action: 'account.saveRole',
      input: {
        name: '剪辑师',
        description: '专注项目协作、审片与问题反馈',
        visibleModules: ['overview', 'studio', 'review', 'feedback'],
      },
    },
  })
  assert.equal(createRoleRes.status, 200)
  const editorRoleId = createRoleRes.data.role.id
  assert.ok(editorRoleId)

  const assignRes = await req('/api/workbench', {
    method: 'POST',
    cookie: adminSign.cookie,
    body: { action: 'account.assignRole', input: { accountId: memberSign.data.user.id, roleId: editorRoleId } },
  })
  assert.equal(assignRes.status, 200)
  assert.equal(assignRes.data.member.roleName, '剪辑师')
  assert.deepEqual(assignRes.data.member.visibleModules, ['overview', 'studio', 'review', 'feedback'])

  // 奕伶无需重登，立即读取最新可见模块；被隐藏的选题中台/Skill 库/数据看板/报销全部 403
  const memAccountAfter = await req('/api/workbench?account=1', { cookie: memberSign.cookie })
  assert.equal(memAccountAfter.data.user.roleName, '剪辑师')
  assert.deepEqual(memAccountAfter.data.user.visibleModules, ['overview', 'studio', 'review', 'feedback'])
  assert.equal((await req('/api/workbench?topics=1', { cookie: memberSign.cookie })).status, 403)
  assert.equal((await req('/api/workbench?skills=1', { cookie: memberSign.cookie })).status, 403)
  assert.equal((await req('/api/workbench?ops=1', { cookie: memberSign.cookie })).status, 403)
  // 开放的问题反馈模块正常 200
  assert.equal((await req('/api/workbench?feedback=1', { cookie: memberSign.cookie })).status, 200)

  // 4. 问题反馈完整流程：极简提交（仅描述+截图，向后兼容旧字段）-> 预览图片 -> 回复 -> 状态变更权限 -> 删除权限
  assert.equal((await req('/api/workbench?feedbackSubmit=1', {
    method: 'POST',
    cookie: memberSign.cookie,
    body: { detail: '   ' },
  })).status, 400)

  const submitMinimalFb = await req('/api/workbench?feedbackSubmit=1', {
    method: 'POST',
    cookie: memberSign.cookie,
    body: {
      detail: '审片页面拖动进度条偶发跳回开头\n在 Safari 播放 4K 成片时拖动时间轴容易复现',
      attachments: [{ name: 'bug-shot.png', dataUrl: TINY_PNG_DATA_URL }],
    },
  })
  assert.equal(submitMinimalFb.status, 200)
  const fbItem = submitMinimalFb.data.item
  assert.equal(fbItem.status, '待处理')
  assert.equal(fbItem.submitter.name, '奕伶')
  assert.equal(fbItem.title, '审片页面拖动进度条偶发跳回开头')
  assert.equal(fbItem.type, '')
  assert.equal(fbItem.moduleLabel, '')
  assert.equal(fbItem.attachments.length, 1)

  // 旧格式带 type/priority/moduleLabel/title 仍向后兼容
  const submitLegacyFb = await req('/api/workbench?feedbackSubmit=1', {
    method: 'POST',
    cookie: memberSign.cookie,
    body: {
      type: '体验优化',
      priority: '紧急',
      moduleId: 'review',
      moduleLabel: '审片中台',
      title: '旧格式兼容标题',
      detail: '旧格式兼容描述正文',
    },
  })
  assert.equal(submitLegacyFb.status, 200)
  assert.equal(submitLegacyFb.data.item.type, '体验优化')
  assert.equal(submitLegacyFb.data.item.moduleLabel, '审片中台')
  await req('/api/workbench', {
    method: 'POST',
    cookie: memberSign.cookie,
    body: { action: 'feedback.delete', input: { id: submitLegacyFb.data.item.id } },
  })

  // 截图附件可读
  const imgRes = await req(fbItem.attachments[0].url, { cookie: memberSign.cookie })
  assert.equal(imgRes.status, 200)
  assert.equal(imgRes.contentType, 'image/png')

  // 普通成员不能改处理状态（403），其他成员不能删除奕伶的反馈（403）
  assert.equal((await req('/api/workbench', {
    method: 'POST',
    cookie: memberSign.cookie,
    body: { action: 'feedback.status', input: { id: fbItem.id, status: '已解决' } },
  })).status, 403)

  assert.equal((await req('/api/workbench', {
    method: 'POST',
    cookie: member2Sign.cookie,
    body: { action: 'feedback.delete', input: { id: fbItem.id } },
  })).status, 403)

  // 其他成员与超级管理员均可回复，超管回复带 isSuperAdmin 标记并可更新状态
  const reply1 = await req('/api/workbench', {
    method: 'POST',
    cookie: member2Sign.cookie,
    body: { action: 'feedback.reply', input: { id: fbItem.id, text: '我这边也复现了同样的问题' } },
  })
  assert.equal(reply1.status, 200)
  assert.equal(reply1.data.reply.author.isSuperAdmin, false)

  const reply2 = await req('/api/workbench', {
    method: 'POST',
    cookie: adminSign.cookie,
    body: { action: 'feedback.reply', input: { id: fbItem.id, text: '收到，今晚修复上线' } },
  })
  assert.equal(reply2.status, 200)
  assert.equal(reply2.data.reply.author.isSuperAdmin, true)

  const statusRes = await req('/api/workbench', {
    method: 'POST',
    cookie: adminSign.cookie,
    body: { action: 'feedback.status', input: { id: fbItem.id, status: '处理中' } },
  })
  assert.equal(statusRes.status, 200)
  assert.equal(statusRes.data.item.status, '处理中')

  // 本人可以删除自己提交的反馈，删除后截图附件一并清理
  const delOwn = await req('/api/workbench', {
    method: 'POST',
    cookie: memberSign.cookie,
    body: { action: 'feedback.delete', input: { id: fbItem.id } },
  })
  assert.equal(delOwn.status, 200)
  assert.equal((await req(fbItem.attachments[0].url, { cookie: adminSign.cookie })).status, 404)

  // 5. 删除自定义身份「剪辑师」-> 奕伶自动迁回「团队成员」，恢复全部业务模块（仍不可见运维）
  const delRoleRes = await req('/api/workbench', {
    method: 'POST',
    cookie: adminSign.cookie,
    body: { action: 'account.deleteRole', input: { id: editorRoleId } },
  })
  assert.equal(delRoleRes.status, 200)
  assert.equal(delRoleRes.data.migratedUsers, 1)

  const memAfterDeleteRole = await req('/api/workbench?account=1', { cookie: memberSign.cookie })
  assert.equal(memAfterDeleteRole.data.user.roleId, 'member')
  assert.equal(memAfterDeleteRole.data.user.roleName, '团队成员')
  assert.equal(memAfterDeleteRole.data.user.visibleModules.includes('topics'), true)
  assert.equal(memAfterDeleteRole.data.user.visibleModules.includes('monitor'), false)
  assert.equal((await req('/api/workbench?topics=1', { cookie: memberSign.cookie })).status, 200)
  assert.equal((await req('/api/workbench?opsMonitor=1', { cookie: memberSign.cookie })).status, 403)

  // 6. QA 深度安全回归：运维设备写保护、AI 工具隔离、改名防提权、假截图与 HTML 拦截、nosniff 头、报销/请假隔离
  // 6a. 普通成员不得改值班机开关、不得向超管电脑派单
  assert.equal((await req('/api/workbench', {
    method: 'POST',
    cookie: memberSign.cookie,
    body: { action: 'ops.updateDeviceConfig', input: { targetId: 'macmini', toggles: { scraperWorker: false } } },
  })).status, 403)

  await req('/api/workbench', {
    method: 'POST',
    cookie: adminSign.cookie,
    body: { action: 'ops.clientDeviceHeartbeat', input: { deviceId: 'dev-hb-mbp', deviceSecret: 'vfs_hb_secret_0123456789abcd', name: '黄白的电脑' } },
  })
  assert.equal((await req('/api/workbench', {
    method: 'POST',
    cookie: memberSign.cookie,
    body: { action: 'ops.createAgentDispatch', input: { targetDeviceId: 'dev-hb-mbp', title: '越权派单', prompt: 'test' } },
  })).status, 403)

  // 6b. 普通成员本人回传派单不泄露 monitor 和 deviceNodes
  await req('/api/workbench', {
    method: 'POST',
    cookie: memberSign.cookie,
    body: { action: 'ops.clientDeviceHeartbeat', input: { deviceId: 'dev-yl-mac', deviceSecret: 'vfs_yl_secret_0123456789abcd', name: '奕伶的电脑' } },
  })
  const admDispatch = await req('/api/workbench', {
    method: 'POST',
    cookie: adminSign.cookie,
    body: { action: 'ops.createAgentDispatch', input: { targetDeviceId: 'dev-yl-mac', title: '合法派单', prompt: 'run' } },
  })
  assert.equal(admDispatch.status, 200)
  const memClaim = await req('/api/workbench', {
    method: 'POST',
    cookie: memberSign.cookie,
    body: { action: 'ops.claimAgentDispatch', input: { dispatchId: admDispatch.data.dispatch.id, deviceId: 'dev-yl-mac' } },
  })
  assert.equal(memClaim.status, 200)
  assert.equal(memClaim.data.monitor, undefined)
  assert.equal(memClaim.data.deviceNodes, undefined)
  const memReport = await req('/api/workbench', {
    method: 'POST',
    cookie: memberSign.cookie,
    body: { action: 'ops.reportAgentDispatch', input: { dispatchId: admDispatch.data.dispatch.id, status: 'succeeded', summary: 'done' } },
  })
  assert.equal(memReport.status, 200)
  assert.equal(memReport.data.monitor, undefined)
  assert.equal(memReport.data.deviceNodes, undefined)

  // 6c. 仅开放 feedback + attendance 时：/api/topics/*、agent.tool、?ops=1 报销裁剪均严格拦截
  const restrictedRole = await req('/api/workbench', {
    method: 'POST',
    cookie: adminSign.cookie,
    body: { action: 'account.saveRole', input: { name: '仅考勤反馈', visibleModules: ['attendance', 'feedback'] } },
  })
  await req('/api/workbench', {
    method: 'POST',
    cookie: adminSign.cookie,
    body: { action: 'account.assignRole', input: { accountId: member2Sign.data.user.id, roleId: restrictedRole.data.role.id } },
  })
  assert.equal((await req('/api/topics/agent-index', { cookie: member2Sign.cookie })).status, 403)
  assert.equal((await req('/api/topics/traffic-tags', { cookie: member2Sign.cookie })).status, 403)
  assert.equal((await req('/api/workbench', {
    method: 'POST',
    cookie: member2Sign.cookie,
    body: { action: 'topics.getWeeklyHotConfig', input: {} },
  })).status, 403)
  assert.equal((await req('/api/workbench', {
    method: 'POST',
    cookie: member2Sign.cookie,
    body: { action: 'agent.tool', input: { name: 'list_topics', args: {} } },
  })).status, 403)
  assert.equal((await req('/api/workbench', {
    method: 'POST',
    cookie: member2Sign.cookie,
    body: { action: 'agent.tool', input: { name: 'create_project', args: { name: '越权项目' } } },
  })).status, 403)
  const opsAttendanceOnly = await req('/api/workbench?ops=1', { cookie: member2Sign.cookie })
  assert.equal(opsAttendanceOnly.status, 403)

  // 6d. 假 Base64 / HTML 伪装 PNG 拒绝上传；合法图片下载带 nosniff 安全头
  const fakeHtmlPng = 'data:image/png;base64,' + Buffer.from('<html><script>alert(1)</script></html>').toString('base64')
  assert.equal((await req('/api/workbench?feedbackSubmit=1', {
    method: 'POST',
    cookie: memberSign.cookie,
    body: { type: '问题报错', title: '恶意附件测试', attachments: [{ name: 'x.png', dataUrl: fakeHtmlPng }] },
  })).status, 400)
  assert.equal((await req('/api/workbench?feedbackSubmit=1', {
    method: 'POST',
    cookie: memberSign.cookie,
    body: { type: '问题报错', title: '损坏Base64', attachments: [{ name: 'bad.png', dataUrl: 'data:image/png;base64,@@@BAD@@@' }] },
  })).status, 400)

  const okShot = await req('/api/workbench?feedbackSubmit=1', {
    method: 'POST',
    cookie: memberSign.cookie,
    body: { type: '问题报错', title: '合法截图安全头测试', attachments: [{ name: 'ok.png', dataUrl: TINY_PNG_DATA_URL }] },
  })
  assert.equal(okShot.status, 200)
  const rawImgRes = await fetch(`${base}${okShot.data.item.attachments[0].url}`, { headers: { Cookie: memberSign.cookie } })
  assert.equal(rawImgRes.status, 200)
  assert.equal(rawImgRes.headers.get('x-content-type-options'), 'nosniff')
})

test('WebKit 真机端到端 UI 验收：黄白在运维监控配置身份可见模块 -> 普通成员侧边栏隐藏且 #monitor 自动重定向 -> 问题反馈提交与超管结单', { skip: process.platform !== 'darwin' }, async t => {
  const uiDir = await mkdtemp(join(tmpdir(), 'vf-roles-ui-'))
  const dataDir = join(uiDir, 'data')
  // 登录会触发 Skill 自动检查，权限和反馈测试无需访问外部仓库。
  const prevSkipCli = process.env.WORKBENCH_SKIP_AI_CLI
  process.env.WORKBENCH_SKIP_AI_CLI = '1'
  t.after(() => {
    if (prevSkipCli === undefined) delete process.env.WORKBENCH_SKIP_AI_CLI
    else process.env.WORKBENCH_SKIP_AI_CLI = prevSkipCli
  })
  const prevData = process.env.WORKBENCH_DATA
  const prevTeam = process.env.WORKBENCH_TEAM_ACCOUNTS
  const prevInvite = process.env.WORKBENCH_INVITE_ONLY
  const prevOpsAdmin = process.env.VF_OPS_ADMIN_EMAILS

  process.env.WORKBENCH_DATA = dataDir
  process.env.WORKBENCH_INVITE_ONLY = '0'
  delete process.env.VF_OPS_ADMIN_EMAILS
  process.env.WORKBENCH_TEAM_ACCOUNTS = JSON.stringify([
    ['huangbai@vf-ui.test', '黄白', 'super-pass-2026', 'admin'],
    ['yiling@vf-ui.test', '奕伶', 'member-pass-2026', 'member'],
  ])

  const { api, serveStaticAsset } = await import('../server.mjs')
  // 使用本次源码生成的页面，避免依赖工作区已有的 dist 或测到旧版界面。
  const distDir = join(uiDir, 'dist')
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/api/')) return api(req, res)
    return serveStaticAsset(distDir, req, res)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`

  t.after(async () => {
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
    if (prevData === undefined) delete process.env.WORKBENCH_DATA; else process.env.WORKBENCH_DATA = prevData
    if (prevTeam === undefined) delete process.env.WORKBENCH_TEAM_ACCOUNTS; else process.env.WORKBENCH_TEAM_ACCOUNTS = prevTeam
    if (prevInvite === undefined) delete process.env.WORKBENCH_INVITE_ONLY; else process.env.WORKBENCH_INVITE_ONLY = prevInvite
    if (prevOpsAdmin === undefined) delete process.env.VF_OPS_ADMIN_EMAILS; else process.env.VF_OPS_ADMIN_EMAILS = prevOpsAdmin
    await rm(uiDir, { recursive: true, force: true }).catch(() => {})
  })

  const { build } = await import('vite')
  await build({ logLevel: 'error', publicDir: false, build: { outDir: distDir } })
  const runner = join(uiDir, 'runner')
  const runnerSrc = join(uiDir, 'WebKitRunner.m')
  const scriptFile = join(uiDir, 'verify-roles-feedback.js')
  const webkitSrc = (await readFile('tests/browser/WebKit.m', 'utf8')).replace(
    '[window orderBack:nil];',
    'window.alphaValue = 0.01; window.ignoresMouseEvents = YES; [window orderFront:nil];'
  )
  await writeFile(runnerSrc, webkitSrc, 'utf8')
  const toolsSDK = '/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk'
  const sdk = process.env.SDKROOT || (existsSync(toolsSDK) ? toolsSDK : (await runExec('xcrun', ['--show-sdk-path'])).stdout.trim())
  await runExec('clang', ['-isysroot', sdk, '-fobjc-arc', '-framework', 'Cocoa', '-framework', 'WebKit', runnerSrc, '-o', runner])

  // 真实浏览器全流程：登录黄白 -> 在运维监控调整团队成员可见模块 -> 切换奕伶验证隐藏与重定向 -> 提交问题反馈 -> 黄白标为已解决
  await writeFile(scriptFile, `
await (async () => {
  const until = async (fn, label, timeout = 12000) => {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const val = fn();
      if (val) return val;
      await new Promise(r => setTimeout(r, 60));
    }
    throw new Error('Timeout: ' + label);
  };
  const setNativeValue = (el, val) => {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, val);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const pickOption = async (field, value) => {
    const trigger = field.closest('.vf-picker').querySelector('.vf-picker-trigger');
    const label = [...field.options].find(o => o.value === value).label;
    trigger.click();
    const item = await until(() => [...document.querySelectorAll('.vf-picker-menu [role=menuitemradio]')].find(el => el.textContent.trim() === label), 'menu item ' + label);
    item.click();
    await until(() => !document.querySelector('.vf-picker-menu'), 'menu closed');
  };
  const pickTime = async (field, hour) => {
    field.click();
    const picker = await until(() => document.querySelector('.vf-calendar'), 'time picker');
    picker.querySelector('button[aria-label="' + hour + '小时"]').click();
    await until(() => picker.querySelector('.vf-calendar-entry input').value === hour + ':00', 'hour selected');
    picker.querySelector('.vf-calendar-entry button').click();
    await until(() => field.value === hour + ':00' && !picker.isConnected, 'time confirmed');
  };
  const loginThroughDialog = async (email, password) => {
    const trigger = await until(() => document.querySelector('.account-trigger'), 'account trigger');
    trigger.click();
    const emailInput = await until(() => document.querySelector('.account-form input[name="email"]'), 'email input');
    const passInput = document.querySelector('.account-form input[name="password"]');
    setNativeValue(emailInput, email);
    setNativeValue(passInput, password);
    document.querySelector('.account-form button[type="submit"], .account-form button[data-slot="button"]').click();
    await until(() => !document.querySelector('.account-form'), 'login dialog closed');
  };
  const logoutThroughDialog = async () => {
    document.querySelector('.account-trigger').click();
    const outBtn = await until(() => [...document.querySelectorAll('.account-profile button')].find(b => b.textContent.includes('退出登录')), 'logout btn');
    outBtn.click();
    await until(() => document.querySelector('.account-welcome'), 'signed out welcome');
  };
  const checkAccountPermissions = async admin => {
    document.querySelector('.account-trigger').click();
    const profile = await until(() => document.querySelector('.account-profile'), 'profile');
    const buttons = [...profile.querySelectorAll('button')];
    const team = buttons.find(b => b.textContent.includes('团队成员与邀请'));
    if (Boolean(team) !== admin) throw new Error('团队管理入口与身份不符');
    if (admin) {
      team.click();
      await until(() => document.querySelector('.account-member-row'), 'team roster');
      const toolbar = document.querySelector('.account-activity-toolbar');
      if (!toolbar.textContent.includes('生成邀请码')) throw new Error('缺少生成邀请码入口');
      toolbar.querySelector('button').click();
      await until(() => document.querySelector('.account-profile'), 'profile after team');
    }
    const activity = [...document.querySelectorAll('.account-profile button')].find(b => b.textContent.includes('操作记录'));
    activity.click();
    await until(() => document.querySelector('.account-activity-list article'), 'activity entries');
    const toolbar = document.querySelector('.account-activity-toolbar');
    if (toolbar.textContent.includes('全部成员') !== admin) throw new Error('全队记录入口与身份不符');
    if (!admin && document.querySelector('.account-activity-list').textContent.includes('huangbai@vf-ui.test')) throw new Error('成员可见他人操作记录');
    document.querySelector('.account-dialog .dialog-close').click();
    await until(() => !document.querySelector('.account-dialog'), 'close account');
  };

  // 1. 黄白登录，校验侧边栏含运维监控和问题反馈
  await loginThroughDialog('huangbai@vf-ui.test', 'super-pass-2026');
  await until(() => document.querySelector('a.navitem[href="#monitor"]'), 'admin sees monitor nav');
  const adminNavs = [...document.querySelectorAll('.sidebar a.navitem')].map(a => a.getAttribute('aria-label'));
  await checkAccountPermissions(true);

  // 2. 点击进入运维监控，校验单层紧凑「成员身份」卡片（不含冗余文案），打开「角色权限」弹窗将「团队成员」取消勾选「数据看板」并保存
  document.querySelector('a.navitem[href="#monitor"]').click();
  await until(() => document.querySelector('.ops-role-card .ops-role-member-row'), 'role card rendered');
  const cardText = document.querySelector('.ops-role-card').textContent || '';
  const selectOptionTexts = [...document.querySelectorAll('.ops-role-card select option')].map(o => o.textContent.trim());
  if (cardText.includes('个模块') || cardText.includes('切换即刻生效')) {
    throw new Error('redundant role card copy still present: ' + cardText);
  }
  if (selectOptionTexts.some(t => t.includes('个模块') || t.includes('全部可见'))) {
    throw new Error('select option should only show role name: ' + selectOptionTexts.join(','));
  }

  // 验证切换成员身份需点「确认」生效（原地出现确认/取消按钮）
  const memberSelect = document.querySelector('.ops-role-card select');
  await pickOption(memberSelect, 'admin');
  const cancelAssignBtn = await until(() => [...document.querySelectorAll('.ops-role-confirm-group button')].find(b => b.textContent.includes('取消')), 'confirm/cancel buttons appear on select change');
  cancelAssignBtn.click();
  await until(() => !document.querySelector('.ops-role-confirm-group'), 'cancel clears pending assign');

  // 验证删除成员待确认选中的自定义角色后，外层下拉框安全回落为成员当前角色且清除失效确认按钮
  const openRoleDialogBtn0 = [...document.querySelectorAll('.ops-role-bar-head button')].find(b => b.textContent.includes('角色权限'));
  if (!openRoleDialogBtn0) throw new Error('missing 角色权限 button');
  openRoleDialogBtn0.click();
  await until(() => document.querySelector('.ops-role-config-dialog .ops-role-mod-chip'), 'role dialog open for create');
  const newRoleBtn = [...document.querySelectorAll('.ops-role-config-dialog button')].find(b => b.textContent.includes('新建角色'));
  newRoleBtn.click();
  const roleNameInput = await until(() => document.querySelector('.ops-role-config-dialog input'), 'new role name input');
  setNativeValue(roleNameInput, '临时测试角色');
  const createBtn = await until(() => [...document.querySelectorAll('.ops-role-config-dialog button[type="submit"]')].find(b => b.textContent.includes('创建角色') && !b.disabled), 'create role btn enabled');
  createBtn.click();
  await until(() => [...document.querySelectorAll('.ops-role-config-dialog .ops-role-tab')].some(t => t.textContent.includes('临时测试角色')), 'temp role created');
  document.querySelector('.ops-role-config-dialog .dialog-close').click();
  await until(() => !document.querySelector('.ops-role-config-dialog'), 'role dialog closed after create');

  const tempOpt = await until(() => [...document.querySelectorAll('.ops-role-card select option')].find(o => o.textContent.trim() === '临时测试角色'), 'temp role option in select');
  await pickOption(document.querySelector('.ops-role-card select'), tempOpt.value);
  await until(() => document.querySelector('.ops-role-confirm-group'), 'pending confirm appears for temp role');

  // 打开弹窗删除「临时测试角色」，验证关闭后下拉框恢复 member 且不再残留确认按钮
  openRoleDialogBtn0.click();
  const tempTab = await until(() => [...document.querySelectorAll('.ops-role-config-dialog .ops-role-tab')].find(t => t.textContent.includes('临时测试角色')), 'temp role tab');
  tempTab.click();
  const delRoleBtn = await until(() => [...document.querySelectorAll('.ops-role-config-dialog button')].find(b => b.textContent.includes('删除角色')), 'delete role btn');
  delRoleBtn.click();
  const confirmDelRoleBtn = await until(() => [...document.querySelectorAll('.ops-role-config-dialog button')].find(b => b.textContent.includes('确认删除')), 'confirm delete role btn');
  confirmDelRoleBtn.click();
  await until(() => ![...document.querySelectorAll('.ops-role-config-dialog .ops-role-tab')].some(t => t.textContent.includes('临时测试角色')), 'temp role deleted');
  document.querySelector('.ops-role-config-dialog .dialog-close').click();
  await until(() => !document.querySelector('.ops-role-config-dialog'), 'role dialog closed after delete');
  if (document.querySelector('.ops-role-confirm-group')) {
    throw new Error('stale confirm buttons remained after deleting pending custom role');
  }
  if (document.querySelector('.ops-role-card select')?.value !== 'member') {
    throw new Error('select did not fall back to member after deleting pending role: ' + document.querySelector('.ops-role-card select')?.value);
  }

  // 点击「角色权限」打开弹窗 -> 验证超管与运维监控均未锁死、多选框无外边框 -> 验证超管取消运维弹温和提醒 -> 取消「团队成员」的「数据看板」保存
  const openRoleDialogBtn = [...document.querySelectorAll('.ops-role-bar-head button')].find(b => b.textContent.includes('角色权限'));
  if (!openRoleDialogBtn) throw new Error('missing 角色权限 button');
  openRoleDialogBtn.click();
  await until(() => document.querySelector('.ops-role-config-dialog .ops-role-mod-chip'), 'role config dialog rendered');

  // 切换到「超级管理员」校验可配置且取消「运维监控」时给出温和提醒而非锁死
  const superTab = [...document.querySelectorAll('.ops-role-config-dialog .ops-role-tab')].find(t => t.textContent.includes('超级管理员'));
  if (!superTab) throw new Error('missing super admin tab');
  superTab.click();
  await until(() => document.querySelector('.ops-role-config-dialog input')?.value === '超级管理员', 'super admin tab active');
  const superChips = [...document.querySelectorAll('.ops-role-config-dialog .ops-role-mod-chip')];
  if (superChips.some(c => c.disabled)) throw new Error('super admin module chips should not be disabled');
  const chipStyle = getComputedStyle(superChips[0]);
  if (chipStyle.borderTopWidth !== '0px') throw new Error('module chip should not have outer border: ' + chipStyle.borderTopWidth);
  const superMonitorChip = superChips.find(c => c.textContent.includes('运维监控'));
  if (!superMonitorChip) throw new Error('missing monitor chip in super admin tab');
  superMonitorChip.click();
  const superSaveBtn = await until(() => [...document.querySelectorAll('.ops-role-config-dialog button[type="submit"]')].find(b => !b.disabled), 'super save btn enabled');
  superSaveBtn.click();
  await until(() => document.querySelector('.ops-role-warn-confirm'), 'gentle warning confirmation shown');
  const warnCancelBtn = [...document.querySelectorAll('.ops-role-warn-confirm button')].find(b => b.textContent.includes('返回修改'));
  warnCancelBtn.click();
  await until(() => !document.querySelector('.ops-role-warn-confirm'), 'gentle warning dismissed');

  // 切回「团队成员」取消勾选「数据看板」并保存
  const memberTab = [...document.querySelectorAll('.ops-role-config-dialog .ops-role-tab')].find(t => t.textContent.includes('团队成员'));
  memberTab.click();
  await until(() => document.querySelector('.ops-role-config-dialog input')?.value === '团队成员', 'member tab active');
  const analyticsChip = [...document.querySelectorAll('.ops-role-config-dialog .ops-role-mod-chip')].find(b => b.textContent.includes('数据看板'));
  if (!analyticsChip) throw new Error('missing analytics chip in dialog');
  analyticsChip.click();
  const saveBtn = await until(() => [...document.querySelectorAll('.ops-role-config-dialog button[type="submit"]')].find(b => !b.disabled), 'save role btn enabled');
  saveBtn.click();
  await until(() => document.querySelector('.ops-role-dialog-notice'), 'role saved notice visible');
  document.querySelector('.ops-role-config-dialog .dialog-close').click();
  await until(() => !document.querySelector('.ops-role-config-dialog'), 'role dialog closed');

  // 3. 退出黄白，登录普通成员奕伶
  await logoutThroughDialog();
  await loginThroughDialog('yiling@vf-ui.test', 'member-pass-2026');
  await until(() => document.querySelector('.sidebar a.navitem[href="#feedback"]'), 'member sees feedback nav');
  const memberNavs = [...document.querySelectorAll('.sidebar a.navitem')].map(a => a.getAttribute('aria-label'));
  await checkAccountPermissions(false);

  // 4. 奕伶强行访问 #monitor -> 必须自动重定向离开且绝不渲染运维监控组件
  location.hash = '#monitor';
  await until(() => location.hash !== '#monitor', 'member redirected away from #monitor');
  const memberHashAfterMonitor = location.hash;
  const memberSeesOpsWorkspace = Boolean(document.querySelector('.ops-monitor-workspace'));

  // 5. 奕伶进入「问题反馈」校验卡片边距与极简表单（仅描述+截图）并提交一条反馈
  document.querySelector('.sidebar a.navitem[href="#feedback"]').click();
  const detailInput = await until(() => document.querySelector('.feedback-form textarea'), 'feedback detail textarea');
  const formCardStyle = getComputedStyle(document.querySelector('.feedback-form-card'));
  const listCardStyle = getComputedStyle(document.querySelector('.feedback-list-card'));
  if (parseFloat(formCardStyle.paddingLeft) < 16 || parseFloat(listCardStyle.paddingLeft) < 16) {
    throw new Error('feedback card padding missing: ' + formCardStyle.paddingLeft + ' / ' + listCardStyle.paddingLeft);
  }
  if (document.querySelector('.feedback-form select') || document.querySelector('.feedback-form input:not([type="file"])')) {
    throw new Error('feedback form should only keep description + screenshot');
  }
  setNativeValue(detailInput, '真机验证：审片快捷键盘建议支持空格暂停');
  document.querySelector('.feedback-form button[type="submit"]').click();
  await until(() => [...document.querySelectorAll('.feedback-item-body')].some(el => el.textContent.includes('真机验证：审片快捷键盘建议支持空格暂停')), 'feedback submitted visible');
  const memberHasStatusSelect = Boolean(document.querySelector('.feedback-status-select'));

  // 6. 切回黄白进入「问题反馈」，校验筛选栏三控件等高对齐与下拉箭头不贴边，再将状态改为「已解决」
  await logoutThroughDialog();
  await loginThroughDialog('huangbai@vf-ui.test', 'super-pass-2026');
  await until(() => document.querySelector('.sidebar a.navitem[href="#feedback"]'), 'admin feedback nav');
  document.querySelector('.sidebar a.navitem[href="#feedback"]').click();
  const statusSelect = await until(() => document.querySelector('.feedback-status-select'), 'admin status select');

  const searchRect = document.querySelector('.feedback-search-box').getBoundingClientRect();
  const tabsRect = document.querySelector('.feedback-scope-tabs').getBoundingClientRect();
  const states = document.querySelectorAll('.feedback-list-card .feedback-stats-bar button');
  if (states.length !== 5 || document.querySelector('.feedback-status-filter')) throw new Error('expected one status filter in list');
  if (Math.abs(searchRect.height - tabsRect.height) > 0.5) throw new Error('feedback toolbar controls height mismatch');
  const itemChevRect = statusSelect.closest('.feedback-select-wrap').querySelector('.feedback-select-chevron').getBoundingClientRect();
  const itemSelectRect = statusSelect.closest('.vf-picker').querySelector('.vf-picker-trigger').getBoundingClientRect();
  if (itemSelectRect.right - itemChevRect.right < 8) throw new Error('dropdown chevron too close to right edge');

  await pickOption(statusSelect, '已解决');
  await until(() => [...document.querySelectorAll('.feedback-status-pill')].some(el => el.textContent.trim() === '已解决'), 'status updated to 已解决');
  states[3].click();
  await until(() => states[3].getAttribute('aria-pressed') === 'true' && document.querySelector('.feedback-item-body'), 'filter resolved issues');
  states[1].click();
  await until(() => !document.querySelector('.feedback-item-body'), 'hide resolved issues under pending');
  states[0].click();
  await until(() => document.querySelector('.feedback-item-body'), 'restore all issues');

  // 误触删除时默认聚焦取消，取消不改动反馈，并把焦点还给原按钮。
  const deleteFeedbackButton = document.querySelector('.feedback-del-btn');
  deleteFeedbackButton.focus();
  deleteFeedbackButton.click();
  const warning = await until(() => document.querySelector('.vf-confirm[role="alertdialog"]'), 'feedback delete confirmation');
  if (!warning.textContent.includes('审片快捷键') || !warning.textContent.includes('无法恢复')) throw new Error('missing feedback deletion details');
  const cancelDelete = await until(() => [...warning.querySelectorAll('button')].find(b => b.textContent === '取消' && b === document.activeElement), 'default to cancel');
  cancelDelete.click();
  await until(() => !warning.isConnected && document.activeElement === deleteFeedbackButton, 'return focus on cancel');
  if (!document.querySelector('.feedback-item-body')) throw new Error('feedback lost after cancelling deletion');

  // 修改结束时间不能覆盖已手填的实际工时。
  document.querySelector('.sidebar a[href="#attendance"]').click();
  const actual = await until(() => document.querySelector('#actual-hours'), 'actual hours');
  const endTime = document.querySelector('input[aria-label="结束时分"]');
  setNativeValue(actual, '1.5');
  await pickTime(endTime, 22);
  await until(() => document.querySelector('.ops-field-head .ops-hint')?.textContent.includes('3 小时'), 'interval changed');
  if (actual.value !== '1.5') throw new Error('manual hours overwritten');
  await pickTime(endTime, 20);
  await until(() => actual.getAttribute('aria-invalid') === 'true' && actual.form.querySelector('button[type=submit]').disabled, 'invalid hours blocked');
  document.querySelector('.ops-hour-input button').click();
  await until(() => actual.value === '1' && !actual.form.querySelector('button[type=submit]').disabled, 'restore calculated hours');

  document.querySelector('.sidebar a[href="#expenses"]').click();
  const receipt = await until(() => document.querySelector('.ops-upload-field input'), 'receipt file input');
  const modes = document.querySelectorAll('.ops-mode-tabs button');
  const checkReceipt = name => until(() => document.querySelector('.ops-file-meta strong')?.textContent === name, name);
  const upload = name => {
    const dt = new DataTransfer();
    dt.items.add(new File([Uint8Array.from(atob('${TINY_PNG_DATA_URL.split(',')[1]}'), c => c.charCodeAt(0))], name, { type: 'image/png' }));
    receipt.files = dt.files;
    receipt.dispatchEvent(new Event('change', { bubbles:true }));
    return checkReceipt(name);
  };
  await upload('invoice.png');
  modes[1].click();
  await until(() => !document.querySelector('.ops-file-meta'), 'empty screenshot slot');
  await upload('screenshot.png');
  modes[0].click();
  await checkReceipt('invoice.png');
  modes[1].click();
  await checkReceipt('screenshot.png');

  document.querySelector('.account-trigger').click();
  const edit = await until(() => [...document.querySelectorAll('.account-profile button')].find(b => b.textContent.includes('修改姓名')), 'edit profile');
  edit.click();
  const toggle = await until(() => document.querySelector('.account-password-toggle'), 'password toggle');
  if (document.querySelector('.account-form input[type=password]')) throw new Error('password fields visible on open');
  toggle.click();
  await until(() => document.querySelectorAll('.account-form input[type=password]').length === 2, 'password editing');
  toggle.click();
  await until(() => !document.querySelector('.account-form input[type=password]'), 'name only');

  window.navigationIssues = {
    ok: true,
    adminNavs,
    memberNavs,
    memberHashAfterMonitor,
    memberSeesOpsWorkspace,
    memberHasStatusSelect,
  };
})().catch(err => {
  window.navigationIssues = { ok: false, error: err?.message || String(err) };
});
`, 'utf8')

  const { stdout } = await runExec(runner, [`${base}/#overview`, scriptFile, '1360', '900'])
  const result = JSON.parse(stdout.trim())
  assert.equal(result.ok, true, result.error || 'WebKit UI check failed')
  assert.equal(result.adminNavs.includes('运维监控'), true)
  assert.equal(result.adminNavs.includes('问题反馈'), true)
  assert.equal(result.adminNavs.includes('数据看板'), true)
  assert.equal(result.memberNavs.includes('运维监控'), false)
  assert.equal(result.memberNavs.includes('数据看板'), false)
  assert.equal(result.memberNavs.includes('问题反馈'), true)
  assert.equal(result.memberSeesOpsWorkspace, false)
  assert.notEqual(result.memberHashAfterMonitor, '#monitor')
  assert.equal(result.memberHasStatusSelect, false)
})
