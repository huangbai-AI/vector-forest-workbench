import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))

test('全局UI模块：管理员权限边界、角色保留、资料修改、AI排期二次确认与历史隔离', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-global-ui-'))
  const prevData = process.env.WORKBENCH_DATA
  const prevInvite = process.env.WORKBENCH_INVITE_ONLY
  const prevTeam = process.env.WORKBENCH_TEAM_ACCOUNTS

  process.env.WORKBENCH_DATA = directory
  process.env.WORKBENCH_INVITE_ONLY = '1'
  process.env.WORKBENCH_TEAM_ACCOUNTS = JSON.stringify([
    ['admin@vf.test', '管理员甲', 'admin-pass-2026', 'admin'],
    ['reviewer@vf.test', '审核人乙', 'review-pass-2026', 'reviewer'],
    ['member@vf.test', '普通成员丙', 'member-pass-2026', 'member'],
  ])

  const { api } = await import('../server.mjs')
  const { readJson, writeJson } = await import('../storage.mjs')
  const server = createServer(api)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    if (prevData === undefined) delete process.env.WORKBENCH_DATA; else process.env.WORKBENCH_DATA = prevData
    if (prevInvite === undefined) delete process.env.WORKBENCH_INVITE_ONLY; else process.env.WORKBENCH_INVITE_ONLY = prevInvite
    if (prevTeam === undefined) delete process.env.WORKBENCH_TEAM_ACCOUNTS; else process.env.WORKBENCH_TEAM_ACCOUNTS = prevTeam
    await rm(directory, { recursive: true, force: true })
  })

  const endpoint = `http://127.0.0.1:${server.address().port}/api/workbench`

  async function post(action, input = {}, cookie = '', extra = {}) {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify({ action, input, ...extra }),
    })
    return {
      status: res.status,
      data: await res.json(),
      cookie: res.headers.get('set-cookie')?.split(';')[0] || '',
    }
  }

  async function get(query = '', cookie = '') {
    const res = await fetch(endpoint + query, { headers: cookie ? { cookie } : {} })
    return { status: res.status, data: await res.json() }
  }

  let adminCookie, reviewerCookie, memberCookie
  let adminUser, reviewerUser, memberUser

  await t.test('1. 仅超级管理员可管理团队、查看全部操作记录，普通成员保留协作姓名与本人记录', async () => {
    const rAdmin = await post('account.signIn', { email: 'admin@vf.test', password: 'admin-pass-2026' })
    const rRev = await post('account.signIn', { email: 'reviewer@vf.test', password: 'review-pass-2026' })
    const rMem = await post('account.signIn', { email: 'member@vf.test', password: 'member-pass-2026' })

    assert.equal(rAdmin.status, 200)
    assert.equal(rRev.status, 200)
    assert.equal(rMem.status, 200)
    assert.equal(rAdmin.data.user.role, 'admin')
    assert.equal(rRev.data.user.role, 'reviewer')

    adminCookie = rAdmin.cookie; adminUser = rAdmin.data.user
    reviewerCookie = rRev.cookie; reviewerUser = rRev.data.user
    memberCookie = rMem.cookie; memberUser = rMem.data.user

    assert.equal((await get('?account=1', adminCookie)).data.user.role, 'admin')
    assert.equal((await get('?account=1', reviewerCookie)).data.user.role, 'reviewer')

    assert.equal((await get('?teamAccess=1')).status, 401)
    assert.equal((await post('account.setAccess', { accountId: adminUser.id, disabled: true }, adminCookie)).status, 400)
    const inv1 = await post('account.createInvite', {}, adminCookie)
    const inv2 = await post('account.createInvite', {}, adminCookie)
    assert.equal(inv1.status, 200)
    assert.equal(inv2.status, 200)
    for (const { user, cookie } of [{ user: memberUser, cookie: memberCookie }, { user: reviewerUser, cookie: reviewerCookie }]) {
      const team = await get('?teamAccess=1', cookie)
      assert.equal(team.status, 403)
      assert.ok(!team.data.users && !team.data.invites)
      assert.equal((await get('?roleConfig=1', cookie)).status, 403)
      assert.equal((await post('account.createInvite', {}, cookie)).status, 403)
      assert.equal((await post('account.revokeInvite', { inviteId: inv2.data.invite.id }, cookie)).status, 403)
      assert.equal((await post('account.setAccess', { accountId: adminUser.id, disabled: true }, cookie)).status, 403)
      assert.equal((await post('account.setAccess', { accountId: user.id, role: 'admin' }, cookie)).status, 403)
      assert.equal((await post('account.assignRole', { accountId: user.id, roleId: 'admin' }, cookie)).status, 403)
      const home = (await get('', cookie)).data
      assert.equal(home.currentAccount.username, user.username)
      assert.deepEqual(home.members.find(m => m.id === adminUser.id), { id: adminUser.id, name: adminUser.name })
      for (const query of ['?activity=1', '?activity=1&mine=0', '?activity=1&mine=1']) {
        const log = (await get(query, cookie)).data
        assert.deepEqual(log.items.map(i => i.accountId), [user.id])
        assert.equal(log.total, 1)
        assert.equal(log.nextOffset, null)
      }
    }
    const teamLog = (await get('?activity=1', adminCookie)).data
    assert.ok(teamLog.items.some(i => i.accountId === reviewerUser.id))
    assert.ok((await get('?activity=1&mine=1', adminCookie)).data.items.every(i => i.accountId === adminUser.id))

    // 手动将 inv1 改为已过期，验证列表不再返回过期邀请码
    const accLoaded = await readJson('accounts.json', () => ({ users: [], sessions: [] }), true)
    accLoaded.data.invites.find(i => i.id === inv1.data.invite.id).expiresAt = new Date(Date.now() - 60_000).toISOString()
    await writeJson('accounts.json', accLoaded.data, accLoaded.etag)

    const adminTeamView = await get('?teamAccess=1', adminCookie)
    assert.equal(adminTeamView.data.canManage, true)
    assert.ok(adminTeamView.data.users.some(u => u.username === memberUser.username))
    assert.deepEqual(adminTeamView.data.invites.map(i => i.id), [inv2.data.invite.id])

    // 作废 inv2 后无法用于注册
    const revokedInv = await post('account.revokeInvite', { inviteId: inv2.data.invite.id }, adminCookie)
    assert.equal(revokedInv.status, 200)
    assert.equal((await get('?teamAccess=1', adminCookie)).data.invites.length, 0)
    const tryReg = await post('account.register', {
      email: 'newbie@vf.test', name: '新人', password: 'password-2026', inviteCode: inv2.data.invite.code,
    })
    assert.equal(tryReg.status, 403)

    // 撤权同步到 workbench.members 的 disabled 标记，恢复权限后清除
    const disableRes = await post('account.setAccess', { accountId: memberUser.id, disabled: true }, adminCookie)
    assert.equal(disableRes.status, 200)
    const wbDisabled = (await get('', adminCookie)).data
    assert.equal(wbDisabled.members.find(m => m.id === memberUser.id)?.disabled, true)
    assert.equal((await get('', memberCookie)).status, 401)
    assert.deepEqual((await get('', reviewerCookie)).data.members.find(m => m.id === memberUser.id),
      { id: memberUser.id, name: memberUser.name, disabled: true })

    const enableRes = await post('account.setAccess', { accountId: memberUser.id, disabled: false }, adminCookie)
    assert.equal(enableRes.status, 200)
    const wbEnabled = (await get('', adminCookie)).data
    assert.equal(wbEnabled.members.find(m => m.id === memberUser.id)?.disabled, undefined)
    assert.equal((await get('', memberCookie)).status, 401)
    const newSession = await post('account.signIn', { email: 'member@vf.test', password: 'member-pass-2026' })
    assert.equal(newSession.status, 200)
    memberCookie = newSession.cookie
  })

  await t.test('2. 个人账号支持修改姓名（同步团队成员表）与修改密码', async () => {
    const rename = await post('account.updateProfile', { name: '审核小乙（新名）' }, reviewerCookie)
    assert.equal(rename.status, 200)
    assert.equal(rename.data.user.name, '审核小乙（新名）')
    const wb = (await get('', adminCookie)).data
    assert.equal(wb.members.find(m => m.id === reviewerUser.id)?.name, '审核小乙（新名）')

    const badPass = await post('account.updateProfile', { currentPassword: 'wrong', newPassword: 'new-review-pass-2026' }, reviewerCookie)
    assert.equal(badPass.status, 403)

    const okPass = await post('account.updateProfile', { currentPassword: 'review-pass-2026', newPassword: 'new-review-pass-2026' }, reviewerCookie)
    assert.equal(okPass.status, 200)
    assert.equal((await post('account.signIn', { email: 'reviewer@vf.test', password: 'review-pass-2026' })).status, 401)
    assert.equal((await post('account.signIn', { email: 'reviewer@vf.test', password: 'new-review-pass-2026' })).status, 200)
  })

  await t.test('3. AI 助手：修改发布节点状态不清空发布日期、改排期二次确认、本机与云端历史隔离及密钥清除', async () => {
    const wb0 = (await get('', adminCookie)).data
    const created = await post('project.save', {
      name: '全局助手排期测试项目',
      month: '2026-12',
      category: 'AIGC 类',
      status: '已排期',
      ownerId: adminUser.id,
      start: '2026-12-20',
      end: '2026-12-28',
      platforms: ['抖音'],
      link: '',
      note: '',
    }, adminCookie, { revision: wb0.revision })
    assert.equal(created.status, 200)
    const proj = created.data.projects[0]
    const releaseStage = created.data.stages.find(s => s.projectId === proj.id && s.kind === '发布／发稿')
    const roughStage = created.data.stages.find(s => s.projectId === proj.id && s.kind === '口播粗剪')

    // 直接修改发布节点状态时，不能把项目的 end 发布日清空
    const updateRel = await post('agent.tool', {
      name: 'update_stage',
      args: { stageId: releaseStage.id, status: '已完成' },
    }, adminCookie)
    assert.equal(updateRel.status, 200)
    const wbAfterRel = (await get('', adminCookie)).data
    assert.equal(wbAfterRel.projects.find(p => p.id === proj.id).end, '2026-12-28')

    // 对话模式 proposeOnly=true 生成待确认卡片，未确认前阶段仍是原状态
    const proposed = await post('agent.tool', {
      name: 'update_stage',
      proposeOnly: true,
      args: { stageId: roughStage.id, status: '进行中', start: '2026-12-21', end: '2026-12-23' },
    }, adminCookie)
    assert.equal(proposed.status, 200)
    assert.equal(proposed.data.dataChanged, false)
    assert.ok(proposed.data.proposal?.id)

    const wbBeforeConfirm = (await get('', adminCookie)).data
    assert.equal(wbBeforeConfirm.stages.find(s => s.id === roughStage.id).status, '未开始')

    // 记录一轮带待确认卡片的本机对话，然后点击确认生效
    const localRun = await post('agent.recordRun', {
      agentId: 'antigravity-cli-default',
      agentName: 'Antigravity CLI（反重力）',
      provider: 'antigravity-cli',
      prompt: '把口播粗剪排到 21-23 号并标为进行中',
      reply: '已生成排期修改确认卡片。',
      toolCalls: [{ name: 'update_stage', ok: true, pending: true }],
      pendingActions: [proposed.data.proposal],
      dataChanged: false,
    }, adminCookie)
    assert.equal(localRun.status, 200)
    assert.equal(localRun.data.scope, 'local')

    const confirmed = await post('agent.decideAction', {
      runId: localRun.data.id,
      actionId: proposed.data.proposal.id,
      decision: 'confirm',
    }, adminCookie)
    assert.equal(confirmed.status, 200)
    assert.equal(confirmed.data.dataChanged, true)
    assert.equal(confirmed.data.run.pendingActions[0].state, 'confirmed')

    const wbAfterConfirm = (await get('', adminCookie)).data
    const savedRough = wbAfterConfirm.stages.find(s => s.id === roughStage.id)
    assert.equal(savedRough.status, '进行中')
    assert.equal(savedRough.start, '2026-12-21')
    assert.equal(savedRough.end, '2026-12-23')

    // 审片批注同样支持 proposeOnly 待确认草稿，人工确认后才写入正式批注
    const rawWb = await readJson('workbench.json', () => ({}), true)
    rawWb.data.stages.find(s => s.id === roughStage.id).videos = [
      { id: 'vid-test-1', name: '粗剪v1.mp4', extension: 'mp4', size: 12, createdAt: new Date().toISOString() },
    ]
    await writeJson('workbench.json', rawWb.data, rawWb.etag)

    const proposedComment = await post('agent.tool', {
      name: 'add_review_comment',
      proposeOnly: true,
      args: { stageId: roughStage.id, videoId: 'vid-test-1', time: 15, text: '15 秒处字幕需要放大' },
    }, adminCookie)
    assert.equal(proposedComment.status, 200)
    assert.equal(proposedComment.data.dataChanged, false)
    assert.equal((await get(`?comments=1&stage=${roughStage.id}&video=vid-test-1`, adminCookie)).data.items.length, 0)

    const commentRun = await post('agent.recordRun', {
      agentId: 'antigravity-cli-default',
      agentName: 'Antigravity CLI（反重力）',
      provider: 'antigravity-cli',
      prompt: '帮我在 15 秒加一条批注',
      reply: '已生成批注确认草稿。',
      pendingActions: [proposedComment.data.proposal],
    }, adminCookie)
    const confirmedComment = await post('agent.decideAction', {
      runId: commentRun.data.id,
      actionId: proposedComment.data.proposal.id,
      decision: 'confirm',
    }, adminCookie)
    assert.equal(confirmedComment.status, 200)
    assert.equal(confirmedComment.data.dataChanged, true)
    const finalComments = (await get(`?comments=1&stage=${roughStage.id}&video=vid-test-1`, adminCookie)).data
    assert.equal(finalComments.items.length, 1)
    assert.equal(finalComments.items[0].text, '15 秒处字幕需要放大')

    // 本机与云端历史分开清除，且云端密钥支持 clearKey 清除
    const cloudRun = await post('agent.recordRun', {
      agentId: 'gemini-cloud',
      agentName: 'Gemini 云端助手',
      provider: 'gemini',
      prompt: '云端对话记录',
      reply: '这是云端回复',
    }, adminCookie)
    assert.equal(cloudRun.data.scope, 'cloud')

    const clearCloud = await post('agent.clear', { scope: 'cloud' }, adminCookie)
    assert.equal(clearCloud.status, 200)
    assert.equal(clearCloud.data.runs.length, 2)
    assert.ok(clearCloud.data.runs.every(r => r.scope === 'local'))

    const saveKey = await post('agent.save', {
      name: 'Gemini 云端助手',
      provider: 'gemini',
      model: 'gemini-3.6-flash',
      apiKey: 'secret-key-987654',
    }, adminCookie)
    const createdGemini = saveKey.data.agents.find(a => a.provider === 'gemini')
    assert.equal(createdGemini.hasKey, true)

    const clearKeyRes = await post('agent.save', {
      id: createdGemini.id,
      name: 'Gemini 云端助手',
      provider: 'gemini',
      model: 'gemini-3.6-flash',
      clearKey: true,
    }, adminCookie)
    assert.equal(clearKeyRes.data.agents.find(a => a.id === createdGemini.id).hasKey, false)
  })

  await t.test('4. 手机客户端源码与苹果安装描述文件均指向正式 HTTPS 域名', async () => {
    const mobileconfig = await readFile(join(root, 'public', 'downloads', 'workbench-ios.mobileconfig'), 'utf8')
    const androidJava = await readFile(join(root, 'mobile-app', 'android', 'src', 'com', 'vectorforest', 'workbench', 'MainActivity.java'), 'utf8')
    assert.match(mobileconfig, /<string>https:\/\/work\.huangbai\.online\/<\/string>/)
    assert.doesNotMatch(mobileconfig, /http:\/\/118\.196\.95\.140:4173/)
    assert.match(androidJava, /WORKBENCH_URL = "https:\/\/work\.huangbai\.online\/"/)
  })

  await t.test('5. Mac 客户端顶部状态栏模板图标、下拉快捷菜单、主菜单退出项（⌘Q）与新版实心 AppIcon.svg', async () => {
    const statusBarHeader = await readFile(join(root, 'macos-app', 'StatusBar.h'), 'utf8')
    const mainM = await readFile(join(root, 'macos-app', 'main.m'), 'utf8')
    const appIconSvg = await readFile(join(root, 'macos-app', 'AppIcon.svg'), 'utf8')

    // 状态栏图标为 18x18pt 单色模板图标（template = YES），菜单分组齐全
    assert.match(statusBarHeader, /\[image setTemplate:YES\]/)
    assert.match(statusBarHeader, /statusItemWithLength:NSSquareStatusItemLength/)
    for (const label of ['打开工作台', '设置', '刷新工作台', '检查更新…', '退出工作台']) {
      assert.ok(statusBarHeader.includes(`@"${label}"`), `状态栏菜单缺少「${label}」`)
    }
    assert.match(statusBarHeader, /workbench:open-settings/)
    assert.match(statusBarHeader, /\[NSApp terminate:/)

    // 主菜单包含设置（⌘,）与彻底退出项（⌘Q），且通过独立头文件接入
    assert.match(mainM, /#import "StatusBar\.h"/)
    assert.match(mainM, /keyEquivalent:@","/)
    assert.match(mainM, /action:@selector\(terminate:\)\s+keyEquivalent:@"q"/)

    // AppIcon.svg 已升级为新版实心三圆树枝造型（不再是旧版空心圆线框）
    assert.match(appIconSvg, /<g fill="#fafafa">\s*<circle/)
  })

  await t.test('6. 暗夜模式与定制宿主（向量森林.app）主题联动：顶栏与状态胶囊动态混色不发白', async () => {
    const themeCss = await readFile(join(root, 'src', 'theme.css'), 'utf8')
    const orcaCss = await readFile(join(root, 'src', 'components', 'ui', 'orca.css'), 'utf8')
    const accountJsx = await readFile(join(root, 'src', 'Account.jsx'), 'utf8')

    // 顶栏背景与四类状态胶囊底色/边框均由 --background / --card 动态混色推导，不写死亮白色
    assert.doesNotMatch(themeCss, /--topbar-bg:\s*rgb\(255\b/)
    assert.match(themeCss, /--topbar-bg:\s*color-mix\(in srgb,\s*var\(--background\)/)
    for (const token of ['--vf-success-soft', '--vf-info-soft', '--vf-warning-soft', '--vf-danger-soft']) {
      assert.match(themeCss, new RegExp(`${token}:\\s*color-mix\\(in srgb,`))
      assert.match(orcaCss, new RegExp(`${token}:\\s*color-mix\\(in srgb,`))
    }

    // 深色选择器采用 :root:where(...) 保持与 :root 同级优先级，不反向压死宿主 html:root 动态调色板
    assert.match(themeCss, /:root:where\(\.dark,\s*\[data-vf-theme="dark"\]\)/)
    assert.match(orcaCss, /:root:where\(\.dark,\s*\[data-vf-theme="dark"\]\)/)
    assert.ok(orcaCss.includes(':root[data-vf-theme="dark"] {'), '保留 orca-custom 构建切分锚点')

    // 默认跟随系统并自动识别宿主注入的暗色/浅色主题
    assert.match(accountJsx, /return 'system'/)
    assert.match(accountJsx, /vf:host-theme/)
  })
})
