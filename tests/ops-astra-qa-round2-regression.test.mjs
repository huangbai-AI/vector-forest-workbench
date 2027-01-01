import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { promisify } from 'node:util'
import { build } from 'vite'

const runExec = promisify(execFile)

const tempDir = await mkdtemp(join(tmpdir(), 'workbench-ops-round2-'))
const dataDir = join(tempDir, 'data')
process.env.WORKBENCH_DATA = dataDir
process.env.VF_AUTOMATION_API_KEY = 'vf-round2-auto-secret-key'
process.env.VF_DISABLE_ASYNC_ENRICH = '1'
process.env.WORKBENCH_DISABLE_BUILTIN_SKILLS = '1'
process.env.WORKBENCH_SKIP_AI_CLI = '1'
process.env.WORKBENCH_TEAM_ACCOUNTS = JSON.stringify([
  ['admin@vf-round2.test', '黄白', 'admin-pass-2026', 'admin'],
  ['member@vf-round2.test', '普通成员', 'member-pass-2026', 'member'],
])

const { api, runMediaCleanup } = await import('../server.mjs')
const dbMod = await import('../db.mjs')
const opsMod = await import('../ops-monitor.mjs')
const {
  buildAccountHistory, createPageStore, mergeMonotonicWeeklyConfig,
  mergeTopicsLibrarySnapshot, preparePage, resolvePlatformRowSlotTargets,
} = await import('../src/page-data.js')

const server = createServer(api)
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`

async function httpJson(path, { method = 'GET', body, cookie = '', headers = {} } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const setCookie = res.headers.get('set-cookie')
  const parsedCookie = setCookie ? setCookie.split(';')[0] : ''
  return {
    status: res.status,
    cookie: parsedCookie,
    json: await res.json().catch(() => null),
  }
}

test.after(async () => {
  delete process.env.VF_AUTOMATION_API_KEY
  delete process.env.VF_OPS_ADMIN_EMAILS
  delete process.env.VOLC_TOS_BUCKET
  delete process.env.VOLC_TOS_ACCESS_KEY_ID
  delete process.env.VOLC_TOS_SECRET_ACCESS_KEY
  delete process.env.VOLC_TOS_PUBLIC_ENDPOINT
  delete process.env.VOLC_TOS_INTERNAL_ENDPOINT
  delete process.env.VOLC_TOS_FORCE_PATH_STYLE
  delete process.env.WORKBENCH_TEAM_ACCOUNTS
  server.closeAllConnections?.()
  await new Promise(resolve => server.close(resolve))
  dbMod.closeDatabase(dataDir)
  await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})
})

test('P0-1: 备份与清理权限门控 — 未登录 401，普通成员无白名单 403 且禁自提权，空/无效白名单 403，可信管理员 200', async () => {
  delete process.env.VF_OPS_ADMIN_EMAILS

  const adminSign = await httpJson('/api/workbench', {
    method: 'POST',
    body: { action: 'account.signIn', input: { email: 'admin@vf-round2.test', password: 'admin-pass-2026' } },
  })
  assert.equal(adminSign.status, 200)
  assert.equal(adminSign.json.user.role, 'admin')

  const memberSign = await httpJson('/api/workbench', {
    method: 'POST',
    body: { action: 'account.signIn', input: { email: 'member@vf-round2.test', password: 'member-pass-2026' } },
  })
  assert.equal(memberSign.status, 200)
  assert.equal(memberSign.json.user.role, undefined)

  // 未登录 -> 401
  assert.equal((await httpJson('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.backupDatabase', input: {} },
  })).status, 401)
  assert.equal((await httpJson('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.cleanupExpiredMedia', input: {} },
  })).status, 401)

  // 普通成员不能通过 account.setAccess 把自己或他人提权为 admin
  const selfPromote = await httpJson('/api/workbench', {
    method: 'POST',
    cookie: memberSign.cookie,
    body: { action: 'account.setAccess', input: { accountId: memberSign.json.user.id, role: 'admin' } },
  })
  assert.equal(selfPromote.status, 403)

  // 未设 VF_OPS_ADMIN_EMAILS 时：运维监控仅超级管理员可见，普通成员访问 opsMonitor / 备份清理一律 403；可信 admin 200 & canManage=true
  const memMon = await httpJson('/api/workbench?opsMonitor=1', { cookie: memberSign.cookie })
  assert.equal(memMon.status, 403)

  assert.equal((await httpJson('/api/workbench', {
    method: 'POST',
    cookie: memberSign.cookie,
    body: { action: 'ops.backupDatabase', input: {} },
  })).status, 403)
  assert.equal((await httpJson('/api/workbench', {
    method: 'POST',
    cookie: memberSign.cookie,
    body: { action: 'ops.cleanupExpiredMedia', input: {} },
  })).status, 403)

  const admMon = await httpJson('/api/workbench?opsMonitor=1', { cookie: adminSign.cookie })
  assert.equal(admMon.json.storageStatus.canManage, true)
  assert.equal((await httpJson('/api/workbench', {
    method: 'POST',
    cookie: adminSign.cookie,
    body: { action: 'ops.backupDatabase', input: {} },
  })).status, 200)
  assert.equal((await httpJson('/api/workbench', {
    method: 'POST',
    cookie: adminSign.cookie,
    body: { action: 'ops.cleanupExpiredMedia', input: {} },
  })).status, 200)

  // 配置空串、纯分隔符或无效邮箱时：一律不得放行（包括 role=admin 也受显式无效配置拦截）
  for (const invalidVal of ['', '  , ; ', 'not-an-email']) {
    process.env.VF_OPS_ADMIN_EMAILS = invalidVal
    try {
      assert.equal((await httpJson('/api/workbench', {
        method: 'POST',
        cookie: memberSign.cookie,
        body: { action: 'ops.backupDatabase', input: {} },
      })).status, 403)
      assert.equal((await httpJson('/api/workbench', {
        method: 'POST',
        cookie: adminSign.cookie,
        body: { action: 'ops.backupDatabase', input: {} },
      })).status, 403)
      assert.equal((await httpJson('/api/workbench', {
        method: 'POST',
        cookie: adminSign.cookie,
        body: { action: 'ops.cleanupExpiredMedia', input: {} },
      })).status, 403)
    } finally {
      delete process.env.VF_OPS_ADMIN_EMAILS
    }
  }
})

test('P1-3, P2-1 & P2-6: 按槽隔离单平台昵称（禁止跨槽继承）、抓取写回保名与 HTML/凭据/占位符昵称拒绝', async () => {
  // P2-6: 拒绝 HTML 标签、脱敏占位符、URL、JSON 与凭据键值对，绝不覆盖旧真名
  for (const dirty of [
    '<script>alert(1)</script>',
    '<html><body>error</body></html>',
    '[已过滤页面HTML]',
    '[已脱敏凭据]',
    'cookie=session123456',
    'Authorization: Bearer abc.def.ghi',
    'https://www.xiaohongshu.com/explore',
    '{"name":"bad"}',
  ]) {
    assert.equal(opsMod.sanitizeAccountNickname(dirty), '', `should reject: ${dirty}`)
  }
  assert.equal(opsMod.sanitizeAccountNickname('甲号真名'), '甲号真名')

  const t0 = Date.now() + 100_000
  const iso0 = new Date(t0).toISOString()
  const iso1 = new Date(t0 + 10_000).toISOString()
  const iso2 = new Date(t0 + 20_000).toISOString()
  const iso3 = new Date(t0 + 30_000).toISOString()

  // 1. 抖音默认槽登记为「甲号真名」
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: { status: 'ok', slot: 'default', accountName: '甲号真名', checkedAt: iso0, verifiedAt: iso0 },
  }, t0)
  let mon = await opsMod.readOpsMonitor({ nowMs: t0 })
  assert.equal(mon.douyinAccountAlert.slot, 'default')
  assert.equal(mon.douyinAccountAlert.accountName, '甲号真名')

  // 2. 注入脚本标签脏昵称 -> 不得变成「[已过滤页面HTML]」覆盖「甲号真名」
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: { status: 'ok', slot: 'default', accountName: '<script>evil()</script>', checkedAt: iso1, verifiedAt: iso1 },
  }, t0 + 10_000)
  mon = await opsMod.readOpsMonitor({ nowMs: t0 + 10_000 })
  assert.equal(mon.douyinAccountAlert.accountName, '甲号真名')

  // 3. P1-3: 默认槽失效切到备用槽 xhs-backup（尚未探测出备用槽昵称）-> 严禁把默认槽「甲号真名」继承给备用槽！
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: { status: 'ok', slot: 'xhs-backup', passiveProbe: true, checkedAt: iso2 },
  }, t0 + 20_000)
  mon = await opsMod.readOpsMonitor({ nowMs: t0 + 20_000 })
  assert.equal(mon.douyinAccountAlert.slot, 'xhs-backup')
  assert.equal(mon.douyinAccountAlert.accountName, '')

  // 4. 确认备用槽身份为「乙号真名」，再切回默认槽时「甲号真名」依然独立保留
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: { status: 'ok', slot: 'xhs-backup', accountName: '乙号真名', checkedAt: iso2, verifiedAt: iso2 },
  }, t0 + 25_000)
  mon = await opsMod.readOpsMonitor({ nowMs: t0 + 25_000 })
  assert.equal(mon.douyinAccountAlert.slot, 'xhs-backup')
  assert.equal(mon.douyinAccountAlert.accountName, '乙号真名')

  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: { status: 'ok', slot: 'default', passiveProbe: true, checkedAt: iso3 },
  }, t0 + 30_000)
  mon = await opsMod.readOpsMonitor({ nowMs: t0 + 30_000 })
  assert.equal(mon.douyinAccountAlert.slot, 'default')
  assert.equal(mon.douyinAccountAlert.accountName, '甲号真名')

  // 5. Python 节点与爬虫跨槽隔离 + P2-1 抓取写回（ok & blocked）保留同槽昵称
  const pyOut = execFileSync('python3', ['-c', `
import importlib.util, json, os, pathlib, sys, tempfile

w_spec = importlib.util.spec_from_file_location("vf_worker", "scripts/vf-macmini-worker.py")
w_mod = importlib.util.module_from_spec(w_spec)
w_spec.loader.exec_module(w_mod)

with tempfile.TemporaryDirectory() as tmp:
    root = pathlib.Path(tmp)
    xhs_f = root / "xhs.json"
    plat_f = root / "plat.json"
    os.environ["VF_XHS_SLOT_STATE_FILE"] = str(xhs_f)
    os.environ["VF_PLATFORM_STATE_FILE"] = str(plat_f)

    sys.path.insert(0, str(pathlib.Path("scripts").resolve()))
    s_spec = importlib.util.spec_from_file_location("vf_scraper", "scripts/vf_macmini_scraper.py")
    s_mod = importlib.util.module_from_spec(s_spec)
    s_spec.loader.exec_module(s_mod)
    s_mod.XHS_SLOT_STATE_FILE = xhs_f
    s_mod.PLATFORM_STATE_FILE = plat_f

    # P2-6 Python 侧拒绝 HTML 标签与占位符
    assert w_mod.sanitize_account_nickname("<script>alert(1)</script>") == ""
    assert w_mod.sanitize_account_nickname("[已过滤页面HTML]") == ""
    assert s_mod.sanitize_account_nickname("<script>alert(1)</script>") == ""

    # 保存小红书双槽与抖音默认槽昵称
    assert w_mod.save_local_account_nickname("xiaohongshu", "default", "小红书甲") == "小红书甲"
    assert w_mod.save_local_account_nickname("xiaohongshu", "xhs-backup", "小红书乙") == "小红书乙"
    assert w_mod.save_local_account_nickname("douyin", "default", "抖音默认甲") == "抖音默认甲"

    # P2-1: 爬虫实际抓取写回 ok 和 blocked 分支均不得抹除昵称
    s_mod.update_single_xhs_slot_state("default", {"status": "ok", "lastSuccessAt": "2026-12-27T10:00:00+08:00"})
    assert w_mod.load_xhs_accounts_slots()["default"]["accountName"] == "小红书甲"
    s_mod.update_single_xhs_slot_state("default", {"status": "blocked", "blockedAt": "2026-12-27T10:05:00+08:00", "keyword": "AI"})
    assert w_mod.load_xhs_accounts_slots()["default"]["accountName"] == "小红书甲"

    s_mod.update_platform_state("douyin", {"status": "ok", "slot": "default", "checkedAt": "2026-12-27T10:00:00+08:00"})
    assert w_mod.load_platform_accounts_state()["douyin"]["accountName"] == "抖音默认甲"
    s_mod.update_platform_state("douyin", {"status": "blocked", "slot": "default", "blockedAt": "2026-12-27T10:06:00+08:00", "reason": "验证"})
    assert w_mod.load_platform_accounts_state()["douyin"]["accountName"] == "抖音默认甲"

    # P1-3: 模拟抖音默认槽无 Cookie、备用槽有 Cookie -> 节点心跳必须上报 slot=xhs-backup 且不带「抖音默认甲」
    w_mod.clear_local_blocked_account_state("douyin", "default", account_name="抖音默认甲")
    def _mock_pres(sl):
        if sl == "default":
            return {"has_dir": True, "db_count": 1, "read_ok": True, "douyin": False, "xiaohongshu": True, "bilibili": False, "x": False, "tiktok": False, "instagram": False}
        return {"has_dir": True, "db_count": 1, "read_ok": True, "douyin": True, "xiaohongshu": True, "bilibili": False, "x": False, "tiktok": False, "instagram": False}
    w_mod._check_slot_cookie_presence = _mock_pres
    hb = w_mod.probe_all_accounts_health()
    assert hb["douyinAccount"]["slot"] == "xhs-backup", hb["douyinAccount"]
    assert hb["douyinAccount"].get("accountName", "") == "", hb["douyinAccount"]
    assert hb["douyinAccount"]["accountNamesBySlot"]["default"] == "抖音默认甲"
    print(json.dumps({"ok": True}))
`], { cwd: process.cwd(), encoding: 'utf8' })
  assert.equal(JSON.parse(pyOut.trim().split('\n').pop()).ok, true)
})

test('P1-4 & P2-4: 昵称 DOM 提取严禁误采发现流/帖子他人作者，探测内部超时与异常仅关闭自建 agent 空间保护用户页', async () => {
  const pyDomAndCleanup = execFileSync('python3', ['-c', `
import importlib.util, json, os, pathlib, subprocess, tempfile
spec = importlib.util.spec_from_file_location("vf_worker_dom", "scripts/vf-macmini-worker.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

# 导出 _JS_EXTRACT_ACCOUNT_NICK_FN 供 Node 在模拟 DOM 下直接核验小红书发现页与 Instagram 帖子头像防串号
print("JS_FN_START")
print(mod._JS_DETECT_PAGE_GATE_FN)
print(mod._JS_EXTRACT_ACCOUNT_NICK_FN)
print("JS_FN_END")

# P2-4: 验证 closedSpace=False 及 TimeoutExpired 时触发 agent-only 清理且绝不关闭 ownership=='user' 的空间
with tempfile.TemporaryDirectory() as tmp:
    root = pathlib.Path(tmp)
    os.environ["VF_XHS_SLOT_STATE_FILE"] = str(root / "xhs.json")
    os.environ["VF_PLATFORM_STATE_FILE"] = str(root / "plat.json")
    mod._prepare_ego_slot_cmd = lambda sl: ["mock-ego"]
    calls = []
    def _mock_run_unclosed(cmd, *a, **kw):
        js = str(kw.get("input") or "")
        calls.append(js)
        class _R:
            returncode = 0
            stdout = ""
            stderr = ""
        r = _R()
        if "VF_NICK_CLEANUP:" in js:
            r.stdout = 'VF_NICK_CLEANUP:{"ok":true}\\n'
        else:
            r.stdout = 'VF_NICK_RESULT:{"accountName":"测试真名","closedSpace":false,"timedOutInternally":true}\\n'
        return r
    mod.subprocess.run = _mock_run_unclosed
    saved = mod._probe_single_account_nickname("douyin", "default")
    assert saved == "测试真名"
    assert len(calls) == 2, f"expected probe + agent-only cleanup, got {len(calls)}"
    assert "INTERNAL_PROBE_BUDGET_EXCEEDED" in calls[0]
    assert 's.ownership !== "agent"' in calls[1]
    assert "claimTaskSpace" not in calls[0] and "claimTaskSpace" not in calls[1]

    # 外层 TimeoutExpired 时同样执行 agent-only 兜底清理
    calls.clear()
    def _mock_run_timeout(cmd, *a, **kw):
        js = str(kw.get("input") or "")
        calls.append(js)
        if "VF_NICK_CLEANUP:" not in js:
            raise subprocess.TimeoutExpired(cmd, 26)
        class _R:
            returncode = 0
            stdout = 'VF_NICK_CLEANUP:{"ok":true}\\n'
            stderr = ""
        return _R()
    mod.subprocess.run = _mock_run_timeout
    assert mod._probe_single_account_nickname("douyin", "default") == ""
    assert len(calls) == 2 and "VF_NICK_CLEANUP:" in calls[1]
print("PY_P2_4_OK")
`], { cwd: process.cwd(), encoding: 'utf8' })

  assert.ok(pyDomAndCleanup.includes('PY_P2_4_OK'))
  const jsExtractFn = pyDomAndCleanup.split('JS_FN_START\n')[1].split('\nJS_FN_END')[0]

  // 在真实 WebKit 浏览器环境中执行 _JS_EXTRACT_ACCOUNT_NICK_FN，严格复现 P1-4 两个攻击面
  if (process.platform === 'darwin') {
    const webkitDir = await mkdtemp(join(tmpdir(), 'vf-nick-dom-'))
    try {
      const runner = join(webkitDir, 'runner')
      const runnerSrc = join(webkitDir, 'WebKitRunner.m')
      const scriptFile = join(webkitDir, 'dom-check.js')
      const webkitSrc = (await readFile('tests/browser/WebKit.m', 'utf8')).replace(
        '[window orderBack:nil];',
        'window.alphaValue = 0.01; window.ignoresMouseEvents = YES; [window orderFront:nil];'
      )
      await writeFile(runnerSrc, webkitSrc, 'utf8')
      const toolsSDK = '/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk'
      const sdk = process.env.SDKROOT || (existsSync(toolsSDK) ? toolsSDK : (await runExec('xcrun', ['--show-sdk-path'])).stdout.trim())
      await runExec('clang', ['-isysroot', sdk, '-fobjc-arc', '-framework', 'Cocoa', '-framework', 'WebKit', runnerSrc, '-o', runner])

      const domPageServer = createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end('<!doctype html><html><body><div id="app"></div></body></html>')
      })
      await new Promise(r => domPageServer.listen(0, '127.0.0.1', r))
      const domUrl = `http://127.0.0.1:${domPageServer.address().port}/explore`

      const checkScript = `
        ${jsExtractFn}
        const failures = [];

        // 场景 1：小红书发现页首条笔记带作者链接与 .user-name「他人作者」（无本人登录信息）-> 必须返回空串
        delete window.__INITIAL_STATE__;
        history.replaceState(null, "", "/explore");
        document.body.innerHTML = \`
          <div class="feeds-page">
            <section class="note-item">
              <a class="author link-wrapper" href="/user/profile/other_uid_001">
                <span class="user-name">他人作者</span>
              </a>
            </section>
          </div>
        \`;
        const xhsLeak = extractAccountNicknameInDom("xiaohongshu", "");
        if (xhsLeak !== "") failures.push("xhs leaked feed author: " + xhsLeak);

        // 场景 2：小红书进入他人主页 /user/profile/other_uid_001，但左侧栏「我」指向 self_uid_999 -> 严禁读取他人主页名字
        history.replaceState(null, "", "/user/profile/other_uid_001");
        document.body.innerHTML = \`
          <div class="side-bar"><div class="user"><a href="/user/profile/self_uid_999">我</a></div></div>
          <div class="user-info"><div class="user-name">他人主页昵称</div></div>
        \`;
        const xhsOtherProf = extractAccountNicknameInDom("xiaohongshu", "self_uid_999");
        if (xhsOtherProf !== "") failures.push("xhs leaked other profile: " + xhsOtherProf);

        // 场景 3：小红书进入本人主页 /user/profile/self_uid_999 且匹配本人 uid -> 正确提取本人昵称
        history.replaceState(null, "", "/user/profile/self_uid_999");
        document.body.innerHTML = \`
          <div class="side-bar"><div class="user"><a href="/user/profile/self_uid_999">我</a></div></div>
          <div class="user-info"><div class="user-name">黄白本人小号</div></div>
        \`;
        const xhsSelfProf = extractAccountNicknameInDom("xiaohongshu", "self_uid_999");
        if (xhsSelfProf !== "黄白本人小号") failures.push("xhs self profile failed: " + xhsSelfProf);

        // 场景 4：Instagram 帖子流中 @other 头像出现在本人 nav 导航之前 -> 必须忽略 @other，仅返回本人 @my_real_ig
        history.replaceState(null, "", "/");
        document.body.innerHTML = \`
          <main>
            <article>
              <header><a href="/other/"><img alt="other的头像"/></a></header>
            </article>
          </main>
          <nav>
            <a href="/explore/">探索</a>
            <a href="/my_real_ig/"><img alt="my_real_ig的头像"/><span>个人主页</span></a>
          </nav>
        \`;
        const igNick = extractAccountNicknameInDom("instagram", "");
        if (igNick !== "@my_real_ig") failures.push("ig expected @my_real_ig but got: " + igNick);

        // 场景 5：Instagram 未渲染本人导航，仅有帖子 @other 头像 -> 必须返回空串
        document.body.innerHTML = \`
          <main><article><a href="/other/"><img alt="other's profile picture"/></a></article></main>
          <nav><a href="/explore/">Explore</a></nav>
        \`;
        const igNoSelf = extractAccountNicknameInDom("instagram", "");
        if (igNoSelf !== "") failures.push("ig leaked feed avatar when nav absent: " + igNoSelf);

        // 场景 6（Round-2 P1-4a）：小红书游客态 guest=true 或本人 uid=myself001 时，单个导航链接 /user/profile/other001「推荐作者」绝不可误返回
        window.__INITIAL_STATE__ = { user: { userInfo: { value: { guest: true, nickname: "游客" } } } };
        history.replaceState(null, "", "/explore");
        document.body.innerHTML = \`
          <nav><a href="/user/profile/other001">推荐作者</a></nav>
        \`;
        const xhsGuestLeak = extractAccountNicknameInDom("xiaohongshu", "");
        if (xhsGuestLeak !== "") failures.push("xhs guest leaked single nav author: " + xhsGuestLeak);

        window.__INITIAL_STATE__ = { user: { userInfo: { value: { guest: false, userId: "myself001", nickname: "" } } } };
        const xhsConflictLeak = extractAccountNicknameInDom("xiaohongshu", "");
        if (xhsConflictLeak !== "") failures.push("xhs uid conflict leaked single nav author: " + xhsConflictLeak);

        // 场景 7（Round-2 P1-4b）：路径前缀碰撞 /user/profile/myself001999 绝不可通过 myself001 本人校验
        history.replaceState(null, "", "/user/profile/myself001999");
        document.body.innerHTML = \`
          <div class="side-bar"><a href="/user/profile/myself001">我</a></div>
          <div class="user-info"><div class="user-name">前缀碰撞他人名</div></div>
        \`;
        const xhsPrefixCollision = extractAccountNicknameInDom("xiaohongshu", "myself001");
        if (xhsPrefixCollision !== "") failures.push("xhs prefix collision leaked: " + xhsPrefixCollision);

        // 场景 8（Round-3 Item 8）：__INITIAL_STATE__ 残留旧 userId=myself001 且带非空 nickname="旧昵称"，但侧栏「我」指向 /user/profile/other001 发生身份冲突 -> 必须返回空串而非旧昵称
        window.__INITIAL_STATE__ = { user: { userInfo: { value: { guest: false, userId: "myself001", nickname: "旧昵称" } } } };
        history.replaceState(null, "", "/explore");
        document.body.innerHTML = \`
          <div class="side-bar"><a href="/user/profile/other001">我</a></div>
        \`;
        const xhsStateNavConflict = extractAccountNicknameInDom("xiaohongshu", "");
        if (xhsStateNavConflict !== "") failures.push("xhs state vs nav conflict leaked stale nickname: " + xhsStateNavConflict);

        // 场景 9：Instagram 新版无 <nav> 的 div 侧边栏（「主页」+ 头像）同时存在快拍栏与帖子流他人头像 -> 必须忽略他人头像并提取 @yellowwhite.rom
        delete window.__INITIAL_STATE__;
        history.replaceState(null, "", "/");
        document.body.innerHTML = \`
          <div class="layout-root">
            <div class="story-bar-outside-main"><a href="/story_other/"><img alt="story_other的头像"/></a></div>
            <main><article><a href="/feed_other/"><img alt="feed_other的头像"/></a></article></main>
            <div class="left-sidebar-div">
              <div><a href="/explore/">探索</a></div>
              <div><a href="/reels/">Reels</a></div>
              <div><a href="/yellowwhite.rom/"><img alt="yellowwhite.rom的头像"/><span>主页</span></a></div>
            </div>
          </div>
        \`;
        const igDivSidebarNick = extractAccountNicknameInDom("instagram", "");
        if (igDivSidebarNick !== "@yellowwhite.rom") failures.push("ig div sidebar expected @yellowwhite.rom but got: " + igDivSidebarNick);

        // 场景 10：抖音新版顶栏 #douyin-header（无「的」字头像 alt / personal_panel 个人面板链接）及 /user/self 主页提取本人昵称，不误采视频流作者，且抖音常驻隐藏 <script id="ssg-secsdk"> 与 <iframe id="nocaptcha-container" style="display:none"> 不误判为验证码拦截页
        history.replaceState(null, "", "/user/self");
        document.body.innerHTML = \`
          <script id="ssg-secsdk"></script>
          <iframe id="nocaptcha-container" style="display:none;width:0;height:0;"></iframe>
          <div id="douyin-header">
            <a href="//www.douyin.com/user/self?enter_from=recommend&enter_method=personal_panel&from_tab_name=main">飞翔的海燕</a>
            <a href="//www.douyin.com/user/self?from_tab_name=main&showTab=like">我的喜欢266</a>
          </div>
          <main><article><a href="/user/MS4wLjABAAAAother">视频作者甲</a></article></main>
        \`;
        if (detectPageGateInDom() !== false) failures.push("douyin hidden secsdk/nocaptcha falsely triggered detectPageGateInDom");
        const dyHeaderNick = extractAccountNicknameInDom("douyin", "");
        if (dyHeaderNick !== "飞翔的海燕") failures.push("douyin header personal_panel expected 飞翔的海燕 but got: " + dyHeaderNick);
        document.body.innerHTML += \`<div class="captcha_verify_container" style="display:block;width:320px;height:240px;">滑块验证</div>\`;
        if (detectPageGateInDom() !== true) failures.push("visible captcha_verify_container must trigger detectPageGateInDom");

        delete window.__INITIAL_STATE__;
        return JSON.stringify({ failures });
      `
      await writeFile(scriptFile, checkScript, 'utf8')
      try {
        const { stdout } = await runExec(runner, [domUrl, scriptFile, '1280', '800'])
        const parsed = JSON.parse(stdout.trim())
        assert.deepEqual(parsed.failures, [])
      } finally {
        domPageServer.closeAllConnections?.()
        await new Promise(r => domPageServer.close(r))
      }
    } finally {
      await rm(webkitDir, { recursive: true, force: true }).catch(() => {})
    }
  }
})

test('P1-5: 监控版本与配置版本独立时，旧监控快照晚到绝不回退刚保存的新抓取配置', async () => {
  const olderCfg = { revision: 2, enabled: true, runTime: '09:00' }
  const newerCfg = { revision: 3, enabled: false, runTime: '11:30' }
  assert.deepEqual(mergeMonotonicWeeklyConfig(newerCfg, olderCfg), newerCfg)
  assert.deepEqual(mergeMonotonicWeeklyConfig(olderCfg, newerCfg), newerCfg)

  // 验证 page-data store 级别：即便 opsMonitor.revision 更高但携带的 config.revision 较旧，也保留较新的 config
  const store = createPageStore()
  store('opsMonitor').write({ revision: 10, config: newerCfg, runs: [] })
  store('topics').write({ revision: 4, items: [], weeklyHotConfig: newerCfg })

  const origFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(
    JSON.stringify({
      revision: 11,
      config: olderCfg,
      runs: [],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  )
  try {
    await preparePage(store, 'opsMonitor')
  } finally {
    globalThis.fetch = origFetch
  }
  assert.equal(store('opsMonitor').read().revision, 11)
  assert.equal(store('opsMonitor').read().config.revision, 3)
  assert.equal(store('opsMonitor').read().config.enabled, false)
  assert.equal(store('topics').read().weeklyHotConfig.enabled, false)
})

test('P1-6 & P2-2: 模拟火山云 TOS 对象存储备份统计与桶校准、未知/未备份区分，以及 review-raw/review-smooth 与备份分类汇总', async () => {
  // P2-2: 分别插入 1 MiB review-raw 与 1 MiB review-smooth -> reviewBytes 应精确等于 2 MiB
  const MiB = 1024 * 1024
  dbMod.upsertMediaObject({
    objectKey: 'review-videos/st-r2/v1-raw.mp4',
    category: 'review-raw',
    sizeBytes: MiB,
    status: 'active',
  }, dataDir)
  dbMod.upsertMediaObject({
    objectKey: 'review-videos/st-r2/v1-smooth.mp4',
    category: 'review-smooth',
    sizeBytes: MiB,
    status: 'active',
  }, dataDir)
  opsMod.invalidateOpsInfraCache()

  const localMon = await opsMod.readOpsMonitor()
  assert.equal(localMon.storageStatus.reviewBytes, 2 * MiB)
  assert.equal(localMon.storageStatus.mediaTotalBytes, 2 * MiB)

  // P1-6: 启动本地模拟火山云 TOS S3 服务（支持 PUT / DELETE / GET list-type=2）
  const tosObjects = new Map()
  let failTosList = false
  const mockTosServer = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    const parts = u.pathname.replace(/^\/+/, '').split('/')
    const bucket = parts[0]
    const objKey = decodeURIComponent(parts.slice(1).join('/'))
    if (bucket !== 'vf-mock-bucket') {
      res.writeHead(404).end()
      return
    }
    if (req.method === 'PUT' && objKey) {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const buf = Buffer.concat(chunks)
      tosObjects.set(objKey, { size: buf.length, lastModified: new Date().toISOString() })
      res.writeHead(200, { ETag: '"mock-etag"' }).end()
      return
    }
    if (req.method === 'DELETE' && objKey) {
      tosObjects.delete(objKey)
      res.writeHead(204).end()
      return
    }
    if (req.method === 'GET' && u.searchParams.get('list-type') === '2') {
      if (failTosList) {
        res.writeHead(503).end('Service Unavailable')
        return
      }
      const prefix = u.searchParams.get('prefix') || ''
      const matched = [...tosObjects.entries()].filter(([k]) => k.startsWith(prefix)).sort((a, b) => a[0].localeCompare(b[0]))
      const contentsXml = matched.map(([k, meta]) =>
        `<Contents><Key>${k}</Key><Size>${meta.size}</Size><LastModified>${meta.lastModified}</LastModified></Contents>`
      ).join('')
      res.writeHead(200, { 'Content-Type': 'application/xml' })
      res.end(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>${contentsXml}</ListBucketResult>`)
      return
    }
    res.writeHead(404).end()
  })
  await new Promise(r => mockTosServer.listen(0, '127.0.0.1', r))
  const tosOrigin = `http://127.0.0.1:${mockTosServer.address().port}`

  const adminSign = await httpJson('/api/workbench', {
    method: 'POST',
    body: { action: 'account.signIn', input: { email: 'admin@vf-round2.test', password: 'admin-pass-2026' } },
  })

  try {
    // 先清理此前本地测试写入的 db-backup 记录，验证启用 TOS 时：桶不可达 -> unknown，桶校准为空 -> none，备份后 -> backed_up_today
    const existingBackups = dbMod.listMediaObjects({ category: 'db-backup', status: 'active', customDir: dataDir })
    if (existingBackups.length) {
      dbMod.removeMediaObjects(existingBackups.map(r => r.object_key), { hardDelete: true, customDir: dataDir })
    }
    opsMod.invalidateOpsInfraCache()

    process.env.VOLC_TOS_BUCKET = 'vf-mock-bucket'
    process.env.VOLC_TOS_ACCESS_KEY_ID = 'mock-ak'
    process.env.VOLC_TOS_SECRET_ACCESS_KEY = 'mock-sk'
    process.env.VOLC_TOS_PUBLIC_ENDPOINT = tosOrigin
    process.env.VOLC_TOS_INTERNAL_ENDPOINT = tosOrigin
    process.env.VOLC_TOS_FORCE_PATH_STYLE = '1'

    // 1) 桶列举失败且本地索引无快照 -> backupState='unknown', backedUpToday=null
    failTosList = true
    await opsMod.calibrateTosDatabaseBackups(dataDir, { force: true })
    opsMod.invalidateOpsInfraCache()
    let cloudMon = await opsMod.readOpsMonitor()
    assert.equal(cloudMon.storageStatus.tosEnabled, true)
    assert.equal(cloudMon.storageStatus.backupState, 'unknown')
    assert.equal(cloudMon.storageStatus.backedUpToday, null)

    // 2) 桶恢复可达但尚无备份对象 -> 校准后 backupState='none', backedUpToday=false, backupCount=0
    failTosList = false
    await opsMod.calibrateTosDatabaseBackups(dataDir, { force: true })
    opsMod.invalidateOpsInfraCache()
    cloudMon = await opsMod.readOpsMonitor()
    assert.equal(cloudMon.storageStatus.backupState, 'none')
    assert.equal(cloudMon.storageStatus.backedUpToday, false)
    assert.equal(cloudMon.storageStatus.backupCount, 0)

    // 3) 手动执行云端数据库备份 -> 对象写入 TOS 桶，且立刻返回 backupCount=1, backedUpToday=true, latestBackupAt!=null
    const bRes = await httpJson('/api/workbench', {
      method: 'POST',
      cookie: adminSign.cookie,
      body: { action: 'ops.backupDatabase', input: {} },
    })
    assert.equal(bRes.status, 200)
    assert.ok([...tosObjects.keys()].some(k => /^backups\/db\/workbench-\d{4}-\d{2}-\d{2}\.sqlite\.gz$/.test(k)))
    const st = bRes.json.monitor.storageStatus
    assert.equal(st.tosEnabled, true)
    assert.equal(st.backupCount, 1)
    assert.equal(st.backedUpToday, true)
    assert.ok(st.latestBackupAt)
    assert.ok(st.backupBytes > 0)
    // 备份大小单独计入 backupBytes，不污染 active mediaTotalBytes（仍为 2 MiB 审片媒体）
    assert.equal(st.reviewBytes, 2 * MiB)
    assert.equal(st.mediaTotalBytes, 2 * MiB)

    // 4) 模拟桶中另有历史快照（本地未索引）-> 定期校准自动补入索引
    tosObjects.set('backups/db/workbench-2026-01-01.sqlite.gz', { size: 4096, lastModified: '2026-01-01T01:00:00.000Z' })
    await opsMod.calibrateTosDatabaseBackups(dataDir, { force: true })
    opsMod.invalidateOpsInfraCache()
    cloudMon = await opsMod.readOpsMonitor()
    assert.equal(cloudMon.storageStatus.backupCount, 2)
  } finally {
    delete process.env.VOLC_TOS_BUCKET
    delete process.env.VOLC_TOS_ACCESS_KEY_ID
    delete process.env.VOLC_TOS_SECRET_ACCESS_KEY
    delete process.env.VOLC_TOS_PUBLIC_ENDPOINT
    delete process.env.VOLC_TOS_INTERNAL_ENDPOINT
    delete process.env.VOLC_TOS_FORCE_PATH_STYLE
    opsMod.invalidateOpsInfraCache()
    mockTosServer.closeAllConnections?.()
    await new Promise(r => mockTosServer.close(r))
  }
})

test('P2-5: 到期媒体清理子项异常不静默吞为 0，逐项返回失败原因与剩余待清理到期文件数', async () => {
  const pastIso = new Date(Date.now() - 3600_000).toISOString()
  dbMod.upsertMediaObject({
    objectKey: 'studio-temp/expired-still-remaining-01',
    category: 'studio-temp',
    sizeBytes: 65536,
    status: 'active',
    expireAfterAt: pastIso,
  }, dataDir)

  const partialRes = await runMediaCleanup(Date.now(), {
    overrides: {
      review: async () => ({ cleanedCount: 0, failedCount: 0 }),
      cover: async () => { throw new Error('模拟云存储删除超时') },
      topicMedia: async () => 0,
      studio: async () => ({ cleanedCount: 0, failedCount: 1 }),
    },
  })
  assert.equal(partialRes.partialFailure, true)
  assert.equal(partialRes.totalCleaned, 0)
  assert.ok(partialRes.failedItemsCount >= 2)
  assert.equal(partialRes.errors.length, 2)
  assert.equal(partialRes.errors[0].scope, 'cover')
  assert.equal(partialRes.errors[1].scope, 'studio')
  assert.ok(partialRes.remainingExpiredFiles >= 1)

  dbMod.removeMediaObjects(['studio-temp/expired-still-remaining-01'], { hardDelete: true, customDir: dataDir })
  const cleanRes = await runMediaCleanup(Date.now(), {
    overrides: {
      review: async () => ({ cleanedCount: 0, failedCount: 0 }),
      cover: async () => ({ cleanedCount: 0, failedCount: 0 }),
      topicMedia: async () => 0,
      studio: async () => ({ cleanedCount: 0, failedCount: 0 }),
    },
  })
  assert.equal(cleanRes.partialFailure, false)
  assert.equal(cleanRes.errors.length, 0)
  assert.equal(cleanRes.remainingExpiredFiles, 0)
})

test('P1-7: 10 万条媒体记录（~20MB 库）冷读低延迟、后台线程流式压缩不阻塞事件循环且并发备份自动合并', async t => {
  const perfDir = await mkdtemp(join(tmpdir(), 'vf-perf-100k-'))
  try {
    const db = dbMod.getDb(perfDir)
    const nowIso = new Date().toISOString()
    db.prepare(`
      INSERT INTO kv_documents (key, payload, revision, etag, updated_at)
      VALUES ('seed.json', '{"hello":"world"}', 1, 'e1', ?)
    `).run(nowIso)

    const ins = db.prepare(`
      INSERT INTO media_objects (object_key, category, owner_id, size_bytes, status, expire_after_at, created_at, updated_at)
      VALUES (?, ?, 'u1', 4096, 'active', '', ?, ?)
    `)
    const cats = ['topic-thumb', 'topic-video', 'review-raw', 'cover-final']
    db.exec('BEGIN IMMEDIATE')
    for (let i = 0; i < 100_000; i++) {
      ins.run(`media/perf-bulk-${i}-${'x'.repeat(64)}.jpg`, cats[i & 3], nowIso, nowIso)
    }
    db.exec('COMMIT')
    dbMod.invalidateStorageSummaryCache(perfDir)

    // 1) 冷读聚合（首次未命中内存缓存，走覆盖索引 + expire_after_at > '' 范围索引）与热读耗时
    const tCold0 = performance.now()
    const coldLedger = dbMod.getFastOpsStorageLedger(nowIso, perfDir)
    const coldMs = performance.now() - tCold0
    assert.equal(coldLedger.mediaUsage.totalFiles, 100_000)

    const tWarm0 = performance.now()
    const warmLedger = dbMod.getFastOpsStorageLedger(nowIso, perfDir)
    const warmMs = performance.now() - tWarm0
    assert.equal(warmLedger.mediaUsage.totalFiles, 100_000)
    assert.ok(warmMs < 5, `expected warm ledger < 5ms, got ${warmMs.toFixed(2)}ms`)
    assert.ok(coldMs < 120, `expected indexed cold ledger < 120ms, got ${coldMs.toFixed(2)}ms`)

    // 2) 并发发起 3 个数据库快照备份：必须合并为同一单飞任务，且主事件循环最大停顿 < 80ms（原同步全库复制压缩停顿 534ms）
    let maxLoopLagMs = 0
    let lastTick = performance.now()
    const measureLag = () => {
      const now = performance.now()
      const lag = now - lastTick - 5
      if (lag > maxLoopLagMs) maxLoopLagMs = lag
      lastTick = now
    }
    const lagTimer = setInterval(measureLag, 5)

    let b1, b2, b3
    try {
      ;[b1, b2, b3] = await Promise.all([
        dbMod.createDatabaseBackupSnapshot({ date: '2026-12-27', customDir: perfDir }),
        dbMod.createDatabaseBackupSnapshot({ date: '2026-12-27', customDir: perfDir }),
        dbMod.createDatabaseBackupSnapshot({ date: '2026-12-27', customDir: perfDir }),
      ])
    } finally {
      clearInterval(lagTimer)
      measureLag()
    }
    t.diagnostic(`冷读 ${coldMs.toFixed(2)}ms，热读 ${warmMs.toFixed(2)}ms，备份最大停顿 ${maxLoopLagMs.toFixed(1)}ms`)
    assert.equal(b1.objectKey, 'backups/db/workbench-2026-12-27.sqlite.gz')
    assert.strictEqual(b1, b2)
    assert.strictEqual(b2, b3)
    assert.equal(b1.sizeBytes, b2.sizeBytes)
    assert.equal(b2.sizeBytes, b3.sizeBytes)
    assert.ok(b1.rawBytes > 10 * 1024 * 1024, `expected >10MB raw sqlite, got ${b1.rawBytes}`)
    assert.ok(maxLoopLagMs < 80, `expected non-blocking main event loop (<80ms lag), got ${maxLoopLagMs.toFixed(1)}ms`)
  } finally {
    dbMod.closeDatabase(perfDir)
    await rm(perfDir, { recursive: true, force: true }).catch(() => {})
  }
})

test('P1-1, P1-2, P1-5 & P2-3 WebKit 真机 UI 回归：二维码到期主动销毁与关远端页、小红书槽位归属与歧义双按钮、7+ 远控与队列不截断按序排列', { skip: process.platform !== 'darwin' }, async t => {
  const uiDir = await mkdtemp(join(tmpdir(), 'vf-round2-webkit-'))
  const uiDataDir = join(uiDir, 'ui-data')
  const prevWbData = process.env.WORKBENCH_DATA
  process.env.WORKBENCH_DATA = uiDataDir

  let uiServer = null
  t.after(async () => {
    process.env.WORKBENCH_DATA = prevWbData
    if (uiServer) {
      uiServer.closeAllConnections?.()
      await new Promise(r => uiServer.close(r))
    }
    dbMod.closeDatabase(uiDataDir)
    await rm(uiDir, { recursive: true, force: true }).catch(() => {})
  })

  const runner = join(uiDir, 'runner')
  const runnerSrc = join(uiDir, 'WebKitRunner.m')
  const scriptFile = join(uiDir, 'verify-round2-ui.js')
  const webkitSrc = (await readFile('tests/browser/WebKit.m', 'utf8')).replace(
    '[window orderBack:nil];',
    'window.alphaValue = 0.01; window.ignoresMouseEvents = YES; [window orderFront:nil];'
  )
  await writeFile(runnerSrc, webkitSrc, 'utf8')
  const toolsSDK = '/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk'
  const sdk = process.env.SDKROOT || (existsSync(toolsSDK) ? toolsSDK : (await runExec('xcrun', ['--show-sdk-path'])).stdout.trim())
  await runExec('clang', ['-isysroot', sdk, '-fobjc-arc', '-framework', 'Cocoa', '-framework', 'WebKit', runnerSrc, '-o', runner])

  const { output } = await build({ logLevel: 'error', publicDir: false, build: { write: false } })
  const files = new Map(output.map(file => [file.fileName, file]))

  const clearQrRequests = []
  const sentWorkerCommands = []
  let uiSessionCookie = ''

  uiServer = createServer(async (req, res) => {
    if (uiSessionCookie && !req.headers.cookie) {
      req.headers.cookie = uiSessionCookie
    }
    if (req.url?.startsWith('/api/')) {
      if (req.method === 'POST') {
        const chunks = []
        for await (const c of req) chunks.push(c)
        const rawStr = Buffer.concat(chunks).toString('utf8')
        try {
          const parsed = JSON.parse(rawStr)
          if (parsed?.action === 'ops.clearQrSnapshot') {
            clearQrRequests.push(parsed.input)
          } else if (parsed?.action === 'ops.sendWorkerCommand') {
            sentWorkerCommands.push(parsed.input)
          }
        } catch {}
        // 重建可读请求流交给 api
        const { Readable } = await import('node:stream')
        const replay = Object.assign(Readable.from([Buffer.from(rawStr, 'utf8')]), {
          method: req.method,
          url: req.url,
          headers: req.headers,
          socket: req.socket,
        })
        return api(replay, res)
      }
      return api(req, res)
    }
    const { pathname } = new URL(req.url, 'http://localhost')
    const key = pathname === '/' ? 'index.html' : pathname.slice(1)
    const file = files.get(key) || (!pathname.includes('.') ? files.get('index.html') : null)
    if (!file) { res.writeHead(404).end(); return }
    res.setHeader('Content-Type', pathname.endsWith('.js') ? 'application/javascript' :
      pathname.endsWith('.css') ? 'text/css' : 'text/html; charset=utf-8')
    res.end(file.code ?? file.source)
  })
  await new Promise(r => uiServer.listen(0, '127.0.0.1', r))
  const uiBase = `http://127.0.0.1:${uiServer.address().port}`

  const signRes = await fetch(uiBase + '/api/workbench', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'account.signIn',
      input: { email: 'admin@vf-round2.test', password: 'admin-pass-2026' },
    }),
  })
  uiSessionCookie = (signRes.headers.get('set-cookie') || '').split(';')[0]

  // 预置数据：
  // 1) 小红书 1号当前绿灯（昵称「一号主理人」），小红书 2号当前红灯（昵称「二号备用君」）
  const nowMs = Date.now()
  const isoNow = new Date(nowMs).toISOString()
  await fetch(uiBase + '/api/workbench', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-VF-Automation-Key': 'vf-round2-auto-secret-key' },
    body: JSON.stringify({
      action: 'ops.workerHeartbeat',
      input: {
        workerId: 'macmini',
        state: 'idle',
        claimNext: false,
        xhsAccounts: {
          default: { status: 'ok', slot: 'default', accountName: '一号主理人', lastSuccessAt: isoNow, verifiedAt: isoNow },
          'xhs-backup': { status: 'blocked', slot: 'xhs-backup', accountName: '二号备用君', blockedAt: isoNow, keyword: 'AI设计' },
        },
      },
    }),
  })

  // 2) P1-2: 写入三条运行记录：
  // - run-legacy-slot1: 旧数据无 row.slot，报错「小号1 登录过期」（此时 2号红灯，必须仍精确识别为 1号，严禁显示二号备用君或发往 xhs-backup！）
  // - run-slotted-normal: 带 slot='default' 的正常记录（只出现在 1号历史，不在 2号重复）
  // - run-legacy-ambig: 旧数据无 row.slot 且报错「小红书触发验证码」无槽位线索 -> 展开必须同时提供「扫码 1号」与「扫码 2号」由操作者选择
  for (const runPayload of [
    {
      runId: 'run-legacy-slot1',
      triggerSource: 'manual',
      platforms: ['xiaohongshu'],
      status: 'blocked',
      platformResults: [{ platform: 'xiaohongshu', keyword: 'AI短片', status: 'blocked', error: '小号1 登录过期' }],
    },
    {
      runId: 'run-slotted-normal',
      triggerSource: 'schedule',
      platforms: ['xiaohongshu'],
      status: 'ok',
      platformResults: [{ platform: 'xiaohongshu', slot: 'default', keyword: 'ComfyUI', status: 'ok', found: 12, aboveThreshold: 4 }],
    },
    {
      runId: 'run-legacy-ambig',
      triggerSource: 'manual',
      platforms: ['xiaohongshu'],
      status: 'blocked',
      platformResults: [{ platform: 'xiaohongshu', keyword: 'VibeCoding', status: 'blocked', error: '小红书触发滑块或扫码验证' }],
    },
  ]) {
    await fetch(uiBase + '/api/workbench', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-VF-Automation-Key': 'vf-round2-auto-secret-key' },
      body: JSON.stringify({ action: 'ops.reportJobRun', input: runPayload }),
    })
  }

  // 3) P2-3: 暂停队列后压入 9 个抓取任务（排第 1~9 位）+ 7 条远控指令（共 16 条在途项，远超旧版 6/14 截断上限）
  await fetch(uiBase + '/api/workbench', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: uiSessionCookie },
    body: JSON.stringify({ action: 'ops.manageQueue', input: { operation: 'pause' } }),
  })
  for (let i = 1; i <= 9; i++) {
    await fetch(uiBase + '/api/workbench', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: uiSessionCookie },
      body: JSON.stringify({
        action: 'ops.enqueueTask',
        input: { kind: 'weekly_hot', platforms: ['bilibili'], keywords: [`顺序词${i}`], title: `排队任务-${i}` },
      }),
    })
  }
  const sevenPlats = [
    ['xiaohongshu', 'default'],
    ['xiaohongshu', 'xhs-backup'],
    ['douyin', 'default'],
    ['bilibili', 'default'],
    ['x', 'default'],
    ['tiktok', 'default'],
    ['instagram', 'default'],
  ]
  for (const [p, sl] of sevenPlats) {
    const r = await fetch(uiBase + '/api/workbench', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: uiSessionCookie },
      body: JSON.stringify({ action: 'ops.sendWorkerCommand', input: { command: 'open_platform', platform: p, slot: sl } }),
    })
    assert.equal(r.status, 200)
  }

  const TinyPngDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

  const uiVerifyScript = `
    const issues = [];
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    async function until(fn, label, timeout = 7000) {
      const deadline = performance.now() + timeout;
      while (!fn()) {
        if (performance.now() > deadline) throw new Error("Timeout: " + label);
        await sleep(30);
      }
    }

    location.hash = "#monitor";
    await until(() => document.querySelector(".ops-monitor-workspace") && document.querySelectorAll(".ops-clean-lines .ops-line-summary").length >= 16, "ops monitor mounted with in-flight stream");

    // A) 验证 P2-3：7 条在途远控 + 9 条排队任务全部显示（共 16 行，0 截断），且排队任务严格按排第 1..9 位升序排列
    const queueRows = [...document.querySelectorAll(".ops-clean-lines .ops-line-summary")];
    if (queueRows.length < 16) {
      issues.push("P2-3 expected >=16 in-flight rows, got " + queueRows.length);
    }
    const taskTitlesInOrder = queueRows
      .map(el => el.innerText.replace(/\\s+/g, " ").trim())
      .filter(t => t.includes("排队任务-"));
    const expectedOrder = Array.from({ length: 9 }, (_, i) => "排队任务-" + (i + 1));
    if (taskTitlesInOrder.length !== 9 || !expectedOrder.every((prefix, idx) => taskTitlesInOrder[idx].includes(prefix))) {
      issues.push("P2-3 queue order mismatch: " + JSON.stringify(taskTitlesInOrder));
    }

    // B) 验证 P1-2：
    // 1) 点开「小红书 2号」历史弹窗：不应包含带 slot=default 的正常记录，也不应包含「小号1 登录过期」
    const tiles = [...document.querySelectorAll(".ops-clean-acc-tile")];
    const tile2 = tiles.find(el => el.innerText.includes("小红书 2号"));
    tile2.click();
    await until(() => document.querySelector(".ops-acc-detail-dialog"), "slot2 dialog open");
    const slot2HistoryTxt = document.querySelector(".ops-acc-detail-dialog").innerText;
    if (slot2HistoryTxt.includes("小号1 登录过期")) {
      issues.push("P1-2 slot2 history wrongly showed slot1 legacy error");
    }
    if (slot2HistoryTxt.includes("抓取 12 条")) {
      issues.push("P1-2 slot2 history duplicated slot1 normal run");
    }
    document.querySelector(".ops-acc-detail-dialog .ops-dialog-close").click();
    await until(() => !document.querySelector(".ops-acc-detail-dialog"), "slot2 dialog closed");

    // 2) 切换到「运行记录」展开旧报错「小号1 登录过期」（此时 2号红灯）：必须显示「小红书 1号（一号主理人）」，点击扫码恢复必须发往 slot='default'！
    const runsTab = [...document.querySelectorAll(".ops-clean-subtab")].find(b => b.innerText.includes("运行记录"));
    runsTab.click();
    await until(() => document.querySelectorAll(".ops-clean-lines .ops-line-summary").length >= 3, "runs rendered");
    for (const btn of document.querySelectorAll(".ops-clean-lines .ops-line-summary")) {
      btn.click();
    }
    await sleep(80);
    const breakdownRows = [...document.querySelectorAll(".ops-plat-breakdown-row")];
    const legacySlot1Row = breakdownRows.find(el => el.innerText.includes("小号1 登录过期"));
    if (!legacySlot1Row) {
      issues.push("P1-2 missing legacySlot1Row");
    } else {
      if (!legacySlot1Row.innerText.includes("小红书 1号（一号主理人）") || legacySlot1Row.innerText.includes("二号备用君")) {
        issues.push("P1-2 legacy slot1 row bound wrong nickname: " + legacySlot1Row.innerText);
      }
    }
    const ambigRow = breakdownRows.find(el => el.innerText.includes("小红书触发滑块或扫码验证"));
    if (!ambigRow) {
      issues.push("P1-2 missing ambigRow");
    } else {
      const btnTexts = [...ambigRow.querySelectorAll("button")].map(b => b.innerText.trim());
      if (!btnTexts.includes("扫码 1号") || !btnTexts.includes("扫码 2号")) {
        issues.push("P1-2 ambiguous legacy row missing dual slot choice buttons: " + JSON.stringify(btnTexts));
      }
    }

    // C) 验证 P1-1：在 legacySlot1Row 点击「扫码恢复」-> 确认发往 xiaohongshu:default；
    // 拦截 opsQrSnapshot 返回 350ms 后到期的二维码图片，不按 Escape，等待自然到期：
    // 必须自动消失图片、展示到期提示、保留「刷新二维码」可点，且立即向服务端发出 clearQrSnapshot(burnOwnedSlot=true, closeRemoteTab=true)！
    const origFetch = window.fetch.bind(window);
    let injectedShortExpiry = false;
    window.fetch = async (input, init) => {
      const urlStr = typeof input === "string" ? input : (input?.url || "");
      if (!injectedShortExpiry && urlStr.includes("opsQrSnapshot=1") && !urlStr.includes("checkOnly=1")) {
        const u = new URL(urlStr, location.origin);
        const cid = u.searchParams.get("commandId") || "";
        const qsid = u.searchParams.get("qrSessionId") || "";
        if (cid) {
          injectedShortExpiry = true;
          return new Response(JSON.stringify({
            ok: true,
            available: true,
            platform: "xiaohongshu",
            slot: "default",
            commandId: cid,
            qrSessionId: qsid,
            imageDataUrl: ${JSON.stringify(TinyPngDataUrl)},
            capturedAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 350).toISOString(),
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
      }
      return origFetch(input, init);
    };

    const qrBtnOnSlot1Row = [...legacySlot1Row.querySelectorAll("button")].find(b => b.innerText.includes("扫码恢复"));
    qrBtnOnSlot1Row.click();
    await until(() => document.querySelector(".ops-qr-dialog img.ops-qr-image"), "qr image rendered");
    // 等待 350ms 到期触发（不按 Escape、不关弹窗）
    await until(() => !document.querySelector(".ops-qr-dialog img.ops-qr-image") && document.querySelector(".ops-qr-waiting.is-error"), "qr expired automatically");
    const refreshQrBtn = [...document.querySelectorAll(".ops-qr-foot button")].find(b => b.innerText.includes("刷新二维码"));
    if (!refreshQrBtn || refreshQrBtn.disabled) {
      issues.push("P1-1 refresh button missing or disabled after expiry");
    }
    await sleep(150);
    // 关闭弹窗
    document.querySelector(".ops-qr-close-btn").click();
    await until(() => !document.querySelector(".ops-qr-dialog"), "qr modal closed");

    // D) 验证 P1-5：延迟一条在途 opsMonitor=1 刷新请求（携带旧 config enabled=true），期间保存暂停自动抓取（enabled=false），随后放回旧响应 -> UI 仍保持「已暂停」不被旧响应覆盖
    let releaseDelayedMonitor = null;
    let trappedOnce = false;
    window.fetch = async (input, init) => {
      const urlStr = typeof input === "string" ? input : (input?.url || "");
      if (!trappedOnce && urlStr.includes("opsMonitor=1")) {
        trappedOnce = true;
        const staleResp = await origFetch(input, init);
        const staleBody = await staleResp.text();
        await new Promise(r => { releaseDelayedMonitor = r; });
        return new Response(staleBody, { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return origFetch(input, init);
    };

    // 触发一次顶部刷新（被拦截挂起）
    document.querySelector(".ops-monitor-refresh-btn").click();
    await until(() => typeof releaseDelayedMonitor === "function", "monitor refresh trapped");

    // 从「编辑任务」关闭默认启用的任务，保存后检查任务列表上的状态。
    if (!document.querySelector(".ops-parallel-rules-list")) {
      document.querySelector(".ops-minimal-rule-toggle")?.click();
      await until(() => document.querySelector(".ops-parallel-rule-row"), "parallel rules expanded");
    }
    const openCfgBtn = [...document.querySelectorAll(".ops-parallel-rule-row button")].find(b => b.innerText.trim() === "编辑任务");
    openCfgBtn.click();
    const ruleDialog = () => document.querySelector(".sc-dialog[data-kind='rule']");
    await until(() => ruleDialog()?.querySelector("h2")?.innerText.trim() === "编辑任务", "rule config dialog open");
    const taskSwitch = ruleDialog().querySelector(".sc-top [role='switch']");
    if (taskSwitch?.getAttribute("aria-checked") !== "true") throw new Error("expected enabled task switch");
    taskSwitch.click();
    await until(() => taskSwitch.getAttribute("aria-checked") === "false", "task switch turned off");
    const saveCfgBtn = [...ruleDialog().querySelectorAll(".sc-bottom button")].find(b => b.innerText.trim() === "保存");
    saveCfgBtn.click();
    await until(() => !ruleDialog() && document.querySelector(".ops-minimal-rule-saved")?.innerText.includes("任务已保存") &&
      document.querySelector(".ops-minimal-rule-time")?.innerText.includes("已暂停"), "rule paused saved");

    // 放回此前挂起的旧 opsMonitor=1 响应 -> 必须不得把「已暂停」翻回启用状态！
    releaseDelayedMonitor();
    await sleep(180);
    if (!document.querySelector(".ops-minimal-rule-time")?.innerText.includes("已暂停")) {
      issues.push("P1-5 stale monitor poll overwrote newly paused config!");
    }

    // 切到选题中台再切回运维监控，两边均保持暂停一致
    const topicsNav = document.querySelector("a.navitem[href^='#topics']");
    if (topicsNav) {
      topicsNav.click();
      await sleep(120);
      document.querySelector("a.navitem[href='#monitor']")?.click();
      await until(() => document.querySelector(".ops-clean-rule-card"), "returned to monitor");
      if (!document.querySelector(".ops-minimal-rule-time")?.innerText.includes("已暂停")) {
        issues.push("P1-5 config reverted after tab switch!");
      }
    }

    window.navigationIssues = issues;
  `

  await writeFile(scriptFile, uiVerifyScript, 'utf8')
  sentWorkerCommands.length = 0
  clearQrRequests.length = 0

  const { stdout } = await runExec(runner, [uiBase + '/#monitor', scriptFile, '1360', '900'])
  const uiIssues = JSON.parse(stdout.trim())
  assert.deepEqual(uiIssues, [])

  // 核验 P1-2 服务端收到的扫码指令确实发往 xiaohongshu + default（而非红灯中的 xhs-backup）
  const qrCaptureCmd = sentWorkerCommands.find(c => c.command === 'capture_login_qr')
  assert.ok(qrCaptureCmd, 'expected capture_login_qr command')
  assert.equal(qrCaptureCmd.platform, 'xiaohongshu')
  assert.equal(qrCaptureCmd.slot, 'default')

  // 核验 P1-1 二维码自然到期（未按 Escape 前）就已主动发出 clearQrSnapshot(burnOwnedSlot=true, closeRemoteTab=true)
  assert.ok(clearQrRequests.length >= 1, 'expected clearQrSnapshot sent on expiry')
  assert.equal(clearQrRequests[0].platform, 'xiaohongshu')
  assert.equal(clearQrRequests[0].slot, 'default')
  assert.equal(clearQrRequests[0].burnOwnedSlot, true)
  assert.equal(clearQrRequests[0].closeRemoteTab, true)
})

test('Round-2 Astra 9 项边界全量回归：旧码延迟销毁保护新码、非小红书按槽归属、核验防串名与跨槽同步、选题独立轮询防回滚、云备份远端时间/断桶未知/技能包统计及云端 503 清理报错', async () => {
  const actor = { id: 'admin-r3-check', name: '黄白', role: 'admin', username: 'admin@vf-round2.test' }

  // 1. P2-6 补强：三端统一拒绝 ***REDACTED***、[REDACTED]、Bearer dummy_sample，且心跳不会覆盖已核验旧真名
  for (const bad of ['***REDACTED***', '[REDACTED]', 'Bearer dummy_sample', 'Basic dXNlcjpwYXNz']) {
    assert.equal(opsMod.sanitizeAccountNickname(bad), '', `JS should reject ${bad}`)
  }
  const tBase = Date.now() + 900_000
  const ts1 = new Date(tBase).toISOString()
  const ts2 = new Date(tBase + 5000).toISOString()
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: {
      default: { status: 'ok', slot: 'default', accountName: '账号甲', lastSuccessAt: ts1, checkedAt: ts1, verifiedAt: ts1 },
    },
  }, tBase)
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: {
      default: { status: 'ok', slot: 'default', accountName: '***REDACTED***', lastSuccessAt: ts2, checkedAt: ts2, verifiedAt: ts2 },
    },
  }, tBase + 5000)
  let mon = await opsMod.readOpsMonitor({ nowMs: tBase + 5000 })
  assert.equal(mon.xhsAccountsAlert.slots.find(s => s.slot === 'default').accountName, '账号甲')

  // 2. P1-1 补强：同一用户抖音默认槽 A 过期后重新签发新码 B，针对 A 的延迟 burnOwnedSlot + closeRemoteTab 送达后 B 必须保持 available=true 且不发关页误杀 B
  async function claimCmdById(targetId, atMs) {
    for (let i = 0; i < 20; i++) {
      const p = await opsMod.pollWorkerCommands({ workerId: 'macmini', waitMs: 0 }, { nowMs: atMs + i })
      const c = (p.commands || [])[0]
      if (!c) throw new Error(`command ${targetId} not found in poll`)
      if (c.id === targetId) return c
      await opsMod.reportWorkerCommand({ commandId: c.id, claimId: c.claimId, status: 'succeeded' }, atMs + i + 1)
    }
    throw new Error(`exceeded drain loop waiting for ${targetId}`)
  }

  const tQrA = tBase + 20_000
  const qrsA = `qrs-${tQrA.toString(36)}-1`
  const sentA = await opsMod.sendWorkerCommand({
    command: 'capture_login_qr',
    platform: 'douyin',
    slot: 'default',
    qrSessionId: qrsA,
  }, actor, tQrA)
  const cmdA = await claimCmdById(sentA.command.id, tQrA + 100)
  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  await opsMod.reportWorkerCommand({
    commandId: cmdA.id,
    claimId: cmdA.claimId,
    status: 'succeeded',
    qrImageDataUrl: tinyPng,
  }, tQrA + 200)

  // 180001ms 后 A 过期，签发新码 B 并回传图片
  const tQrB = tQrA + 180_001
  const qrsB = `qrs-${tQrB.toString(36)}-2`
  const sentB = await opsMod.sendWorkerCommand({
    command: 'capture_login_qr',
    platform: 'douyin',
    slot: 'default',
    qrSessionId: qrsB,
  }, actor, tQrB)
  const cmdB = await claimCmdById(sentB.command.id, tQrB + 100)
  await opsMod.reportWorkerCommand({
    commandId: cmdB.id,
    claimId: cmdB.claimId,
    status: 'succeeded',
    qrImageDataUrl: tinyPng,
  }, tQrB + 200)
  assert.equal(opsMod.readQrSnapshot({ platform: 'douyin', slot: 'default', commandId: cmdB.id, qrSessionId: qrsB }, actor, tQrB + 300).available, true)

  // 延迟送达针对旧码 A 的 burnOwnedSlot + closeRemoteTab -> B 仍保持 available=true！
  await opsMod.clearQrSnapshot({
    platform: 'douyin',
    slot: 'default',
    commandId: cmdA.id,
    qrSessionId: qrsA,
    burnOwnedSlot: true,
    closeRemoteTab: true,
  }, actor, tQrB + 400)
  const snapBAfterLateBurnA = opsMod.readQrSnapshot({
    platform: 'douyin',
    slot: 'default',
    commandId: cmdB.id,
    qrSessionId: qrsB,
  }, actor, tQrB + 500)
  assert.equal(snapBAfterLateBurnA.available, true, 'late burn for expired QR A must NOT destroy newer QR B')
  const pollAfterLateBurnA = await opsMod.pollWorkerCommands({ workerId: 'macmini', waitMs: 0 }, { nowMs: tQrB + 550 })
  assert.equal(pollAfterLateBurnA.commands.some(c => c.command === 'close_login_tab' && c.platform === 'douyin'), false)

  // 清理 B
  await opsMod.clearQrSnapshot({
    platform: 'douyin',
    slot: 'default',
    commandId: cmdB.id,
    qrSessionId: qrsB,
    burnOwnedSlot: true,
    closeRemoteTab: false,
  }, actor, tQrB + 600)

  // 3. P1-3 补强（双场景）：
  // 3a) 旧格式心跳从已核验默认槽「默认甲」切到已核验备用槽「备用乙」，首次心跳即同时更新 slot=xhs-backup 与 accountName='备用乙'
  const tSw1 = tQrB + 10_000
  const tSw2 = tSw1 + 5000
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xAccount: { status: 'ok', slot: 'default', accountName: '@x_default_a', checkedAt: new Date(tSw1).toISOString(), verifiedAt: new Date(tSw1).toISOString() },
  }, tSw1)
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xAccount: { status: 'ok', slot: 'xhs-backup', accountName: '@x_backup_b', checkedAt: new Date(tSw2).toISOString(), verifiedAt: new Date(tSw2).toISOString() },
  }, tSw2)
  mon = await opsMod.readOpsMonitor({ nowMs: tSw2 })
  assert.equal(mon.xAccountAlert.slot, 'xhs-backup')
  assert.equal(mon.xAccountAlert.accountName, '@x_backup_b')

  // 3b) 节点侧默认甲 verify_login 成功但被动探测只看到备用乙时，节点与服务端均严禁把「备用乙」贴到默认槽
  const pyP13AndP12 = execFileSync('python3', ['-c', `
import importlib.util, json, os, pathlib, sys, tempfile

w_spec = importlib.util.spec_from_file_location("vf_w3", "scripts/vf-macmini-worker.py")
w_mod = importlib.util.module_from_spec(w_spec)
w_spec.loader.exec_module(w_mod)

sys.path.insert(0, str(pathlib.Path("scripts").resolve()))
s_spec = importlib.util.spec_from_file_location("vf_s3", "scripts/vf_macmini_scraper.py")
s_mod = importlib.util.module_from_spec(s_spec)
s_spec.loader.exec_module(s_mod)

# P2-6 Python 侧拒绝 Bearer dummy_sample 与 ***REDACTED***
assert w_mod.sanitize_account_nickname("Bearer dummy_sample") == ""
assert w_mod.sanitize_account_nickname("***REDACTED***") == ""
assert s_mod.sanitize_account_nickname("Bearer dummy_sample") == ""
assert s_mod.sanitize_account_nickname("***REDACTED***") == ""

with tempfile.TemporaryDirectory() as tmp:
    root = pathlib.Path(tmp)
    os.environ["VF_XHS_SLOT_STATE_FILE"] = str(root / "xhs.json")
    os.environ["VF_PLATFORM_STATE_FILE"] = str(root / "plat.json")

    # 仅备用槽存有昵称「备用乙」，默认槽无昵称；且被动探测仅看到备用槽有 Cookie
    w_mod.save_local_account_nickname("tiktok", "xhs-backup", "@backup_yi")
    w_mod._check_slot_cookie_presence = lambda sl: {
        "has_dir": True, "db_count": 1, "read_ok": True,
        "tiktok": (sl == "xhs-backup"),
        "xiaohongshu": False, "douyin": False, "bilibili": False, "x": False, "instagram": False,
    }
    w_mod.collect_system_metrics = lambda: {"cpuPercent": 10.0}
    w_mod.verify_platform_login = lambda *a, **kw: ("核验通过", True)
    captured_reports = []
    w_mod._report_command_with_retry = lambda u, k, payload: (captured_reports.append(payload) or True)

    w_mod.handle_control_command("http://127.0.0.1:9", "k", "macmini", {
        "id": "cmd-ver-tt-def",
        "claimId": "clm-1",
        "command": "verify_login",
        "platform": "tiktok",
        "slot": "default",
        "qrSessionId": "qrs-tt-1",
        "captureCommandId": "cmd-cap-tt-1",
    })
    assert len(captured_reports) == 1
    rep_tt = captured_reports[0]["tiktokAccount"]
    assert rep_tt["slot"] == "default"
    assert rep_tt.get("accountName", "") == "", f"default slot must NOT inherit backup nickname: {rep_tt}"
    assert rep_tt["accountNamesBySlot"]["xhs-backup"] == "@backup_yi"

    # P1-2 Python 爬虫侧：模拟小红书默认槽受阻后自动切换备用槽成功，riskErrors 有默认槽且 platformLogs 同时保留默认槽 blocked 与备用槽 ok
    s_mod.XHS_SLOT_STATE_FILE = root / "xhs.json"
    s_mod.PLATFORM_STATE_FILE = root / "plat.json"
    s_mod.RUNS_DIR = root / "runs"
    s_mod.update_single_xhs_slot_state("default", {"status": "ok"})
    s_mod.update_single_xhs_slot_state("xhs-backup", {"status": "ok"})
    s_mod.ensure_egolite_slot_running = lambda sl: f"srv-{sl}"
    s_mod.close_ego_space = lambda *a, **kw: True
    s_mod.random.uniform = lambda a, b: 0.0
    s_mod.time.sleep = lambda s: None
    def _mock_ego_failover(srv, payload):
        if srv == "srv-default":
            return {"blocked": True, "items": []}
        return {"blocked": False, "filter_failed": False, "items": [{"id": "n1", "url": "https://www.xiaohongshu.com/explore/66aabbcc0011223344556677", "title": "测试高赞", "likes": 5000}]}
    s_mod.run_ego_backup = _mock_ego_failover
    orig_argv = list(sys.argv)
    os.environ["VF_TASK_ID"] = "t-failover-check"
    try:
        sys.argv = ["vf_macmini_scraper.py", "--dry-run", "--platform", "xiaohongshu", "--keyword", "AI测试词"]
        rc = s_mod.main()
    finally:
        sys.argv = orig_argv
        os.environ.pop("VF_TASK_ID", None)
    assert rc == 0, f"expected failover rc=0, got {rc}"
    run_files = list((root / "runs").glob("*.json"))
    assert len(run_files) == 1
    saved_run = json.loads(run_files[0].read_text(encoding="utf-8"))
    assert any("default" in e for e in (saved_run.get("riskErrors") or [])), f"missing default riskError: {saved_run}"
    plogs = saved_run["platformLogs"]
    assert any(r.get("slot") == "default" and r.get("status") == "blocked" for r in plogs), f"missing default blocked log: {plogs}"
    assert any(r.get("slot") == "xhs-backup" and r.get("status") == "ok" for r in plogs), f"missing backup ok log: {plogs}"

    print("REPORT_JSON:" + json.dumps(captured_reports[0]))
`], { cwd: process.cwd(), encoding: 'utf8' })
  const workerVerifyReport = JSON.parse(
    pyP13AndP12.trim().split('\n').find(l => l.startsWith('REPORT_JSON:')).slice('REPORT_JSON:'.length)
  )
  assert.equal(workerVerifyReport.tiktokAccount.accountName || '', '')

  // 将该核验回执交给真实服务端处理（即使故意篡改塞入未绑槽或错槽 accountName='@backup_yi'，服务端也必须拒绝串名！）
  const tVer = tSw2 + 10_000
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    tiktokAccount: {
      status: 'ok',
      slot: 'xhs-backup',
      accountName: '@backup_yi',
      accountNameSlot: 'xhs-backup',
      accountNamesBySlot: { 'xhs-backup': '@backup_yi' },
      checkedAt: new Date(tVer - 2000).toISOString(),
      verifiedAt: new Date(tVer - 2000).toISOString(),
    },
  }, tVer - 2000)
  const capTt = await opsMod.sendWorkerCommand({
    command: 'capture_login_qr',
    platform: 'tiktok',
    slot: 'default',
    qrSessionId: 'qrs-tt-srv-1',
  }, actor, tVer)
  const claimedCapTt = await claimCmdById(capTt.command.id, tVer + 50)
  await opsMod.reportWorkerCommand({
    commandId: claimedCapTt.id,
    claimId: claimedCapTt.claimId,
    status: 'succeeded',
    qrImageDataUrl: tinyPng,
  }, tVer + 100)
  const verTt = await opsMod.sendWorkerCommand({
    command: 'verify_login',
    platform: 'tiktok',
    slot: 'default',
    qrSessionId: 'qrs-tt-srv-1',
    captureCommandId: claimedCapTt.id,
  }, actor, tVer + 200)
  const claimedVerTt = await claimCmdById(verTt.command.id, tVer + 250)
  await opsMod.reportWorkerCommand({
    commandId: claimedVerTt.id,
    claimId: claimedVerTt.claimId,
    status: 'succeeded',
    verified: true,
    verifiedPlatform: 'tiktok',
    verifiedSlot: 'default',
    captureCommandId: claimedCapTt.id,
    finalUrl: 'https://www.tiktok.com/foryou',
    tiktokAccount: {
      status: 'ok',
      slot: 'default',
      accountName: '@backup_yi',
      accountNameSlot: 'xhs-backup',
      accountNamesBySlot: { 'xhs-backup': '@backup_yi' },
      checkedAt: new Date(tVer + 300).toISOString(),
      verifiedAt: new Date(tVer + 300).toISOString(),
    },
  }, tVer + 300)
  mon = await opsMod.readOpsMonitor({ nowMs: tVer + 350 })
  assert.equal(mon.tiktokAccountAlert.slot, 'default')
  assert.equal(mon.tiktokAccountAlert.status, 'ok')
  assert.equal(mon.tiktokAccountAlert.accountName, '', 'verified default slot must NOT display backup nickname @backup_yi')

  // 4. P1-2 非小红书记录归槽 + 小红书单轮先默认槽受阻后切备用槽成功同时保留两条明细（不误亮全局红点）
  const dyBackupCard = {
    id: 'douyin:xhs-backup',
    platform: 'douyin',
    slot: 'xhs-backup',
    title: '抖音',
    accountName: '备用乙',
    accountNamesBySlot: { default: '默认甲', 'xhs-backup': '备用乙' },
  }
  const oldDyDefaultErrRun = {
    runId: 'run-dy-old-default',
    startedAt: '2026-12-26T08:00:00Z',
    finishedAt: '2026-12-26T08:01:00Z',
    status: 'blocked',
    hasError: true,
    platforms: ['douyin'],
    platformResults: [{ platform: 'douyin', slot: 'default', keyword: 'AI', status: 'blocked', error: '默认槽触发验证' }],
  }
  // 抖音当前在备用乙时，默认槽旧错误绝不混入备用乙的历史，且运行记录扫码指向 slot='default'（默认甲）！
  assert.deepEqual(buildAccountHistory(dyBackupCard, [oldDyDefaultErrRun]), [])
  const dyTarget = resolvePlatformRowSlotTargets(oldDyDefaultErrRun.platformResults[0], [dyBackupCard], '')
  assert.equal(dyTarget.ambiguous, false)
  assert.equal(dyTarget.primary.slot, 'default')
  assert.equal(dyTarget.primary.accountName, '默认甲')

  // 未标槽位的历史抖音错误在当前已切备用槽时，明确给出默认槽/备用槽双候选，不盲扫备用槽
  const legacyAmbigDyTarget = resolvePlatformRowSlotTargets(
    { platform: 'douyin', keyword: 'AI', status: 'blocked', error: '抖音登录失效' },
    [dyBackupCard],
    '',
  )
  assert.equal(legacyAmbigDyTarget.ambiguous, true)
  assert.deepEqual(legacyAmbigDyTarget.candidates.map(c => c.slot), ['default', 'xhs-backup'])

  // 5. P1-5 选题独立刷新合并保护：第 2 版开启轮询晚于第 3 版关闭保存返回时，绝不把选题库 weeklyHotConfig 回滚为开启
  const curTopicsWithRev3Closed = {
    revision: 5,
    items: [{ id: 't1' }],
    weeklyHotConfig: { revision: 3, enabled: false, runTime: '11:00' },
  }
  const latePollWithRev2Open = {
    revision: 6,
    items: [{ id: 't1' }, { id: 't2' }],
    weeklyHotConfig: { revision: 2, enabled: true, runTime: '09:00' },
  }
  const mergedTopics = mergeTopicsLibrarySnapshot(curTopicsWithRev3Closed, latePollWithRev2Open)
  assert.equal(mergedTopics.revision, 6)
  assert.equal(mergedTopics.items.length, 2)
  assert.equal(mergedTopics.weeklyHotConfig.revision, 3)
  assert.equal(mergedTopics.weeklyHotConfig.enabled, false)

  // 6. P1-6、P2-2 & P2-5 云存储桶深度校验：
  // - 桶仅有 2025-01-01 旧备份时，校准同步远端 LastModified（不显示成今天）且亮黄灯告警
  // - 备份同时写入技能包 zip (134B) 与数据库快照，backupFiles=2 且总字节精确累加
  // - 备份成功后断开桶（503），校准失败显示 backupState='unknown' 并保留 cachedBackup
  // - 选题缩略图与视频两个云目录列举均返回 503 时，runMediaCleanup 报告 partialFailure=true 且逐项列出错误
  const tosMap = new Map()
  let failList503 = false
  const tosSrv = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    const parts = u.pathname.replace(/^\/+/, '').split('/')
    const bucket = parts[0]
    const objKey = decodeURIComponent(parts.slice(1).join('/'))
    if (bucket !== 'vf-r3-bucket') { res.writeHead(404).end(); return }
    if (req.method === 'PUT' && objKey) {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const buf = Buffer.concat(chunks)
      tosMap.set(objKey, { size: buf.length, lastModified: new Date().toISOString() })
      res.writeHead(200, { ETag: '"e"' }).end()
      return
    }
    if (req.method === 'DELETE' && objKey) {
      tosMap.delete(objKey)
      res.writeHead(204).end()
      return
    }
    if (req.method === 'GET' && u.searchParams.get('list-type') === '2') {
      if (failList503) {
        res.writeHead(503).end('Service Unavailable')
        return
      }
      const prefix = u.searchParams.get('prefix') || ''
      const matched = [...tosMap.entries()].filter(([k]) => k.startsWith(prefix))
      const xml = matched.map(([k, m]) => `<Contents><Key>${k}</Key><Size>${m.size}</Size><LastModified>${m.lastModified}</LastModified></Contents>`).join('')
      res.writeHead(200, { 'Content-Type': 'application/xml' })
      res.end(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>${xml}</ListBucketResult>`)
      return
    }
    res.writeHead(404).end()
  })
  await new Promise(r => tosSrv.listen(0, '127.0.0.1', r))
  const tosUrl = `http://127.0.0.1:${tosSrv.address().port}`

  try {
    // 清理旧备份索引并写入一个本地 134 字节技能 zip 包用于验证 P2-2 技能备份计量
    for (const cat of ['db-backup', 'skill-backup']) {
      const rows = dbMod.listMediaObjects({ category: cat, status: 'active', customDir: dataDir })
      if (rows.length) dbMod.removeMediaObjects(rows.map(r => r.object_key), { hardDelete: true, customDir: dataDir })
    }
    const { mkdir } = await import('node:fs/promises')
    const skillPkgDir = join(dataDir, 'skill-packages')
    await mkdir(skillPkgDir, { recursive: true })
    await writeFile(join(skillPkgDir, 'demo_skill.zip'), Buffer.alloc(134, 0x50))

    process.env.VOLC_TOS_BUCKET = 'vf-r3-bucket'
    process.env.VOLC_TOS_ACCESS_KEY_ID = 'ak'
    process.env.VOLC_TOS_SECRET_ACCESS_KEY = 'sk'
    process.env.VOLC_TOS_PUBLIC_ENDPOINT = tosUrl
    process.env.VOLC_TOS_INTERNAL_ENDPOINT = tosUrl
    process.env.VOLC_TOS_FORCE_PATH_STYLE = '1'

    // 6a) 桶中仅有 2025-01-01 的旧备份 -> latestBackupAt 必须为 2025-01-01，lamp='yellow' 且包含超 48 小时告警
    tosMap.set('backups/db/workbench-2025-01-01.sqlite.gz', { size: 900, lastModified: '2025-01-01T02:00:00.000Z' })
    await opsMod.calibrateTosDatabaseBackups(dataDir, { force: true })
    opsMod.invalidateOpsInfraCache()
    let st = (await opsMod.readOpsMonitor()).storageStatus
    assert.equal(st.latestBackupDay, '2025-01-01')
    assert.equal(st.latestBackupAt, '2025-01-01T02:00:00.000Z')
    assert.equal(st.backupState, 'stale')
    assert.equal(st.backedUpToday, false)
    assert.equal(st.lamp, 'yellow')
    assert.ok(st.warnings.some(w => w.includes('48 小时')))

    // 6b) 执行云端备份（包含 134 字节技能包 + 数据库快照）-> backupFiles=3 (旧db + 今日db + 技能包), backupBytes 精确包含 134 字节技能包
    const adminSign = await httpJson('/api/workbench', {
      method: 'POST',
      body: { action: 'account.signIn', input: { email: 'admin@vf-round2.test', password: 'admin-pass-2026' } },
    })
    const bRes = await httpJson('/api/workbench', {
      method: 'POST',
      cookie: adminSign.cookie,
      body: { action: 'ops.backupDatabase', input: {} },
    })
    assert.equal(bRes.status, 200)
    st = bRes.json.monitor.storageStatus
    const expectedTotalBackupBytes = [...tosMap.values()].reduce((s, m) => s + m.size, 0)
    assert.equal(st.backupFiles, 3)
    assert.equal(st.backupBytes, expectedTotalBackupBytes)
    assert.equal(st.backupState, 'backed_up_today')
    assert.equal(st.lamp, 'green')

    // 6c) 备份成功后断开桶（列举返回 503）：校准失败必须转为 backupState='unknown', backedUpToday=null, lamp='yellow'，并在 cachedBackup 保留上次缓存信息
    failList503 = true
    await opsMod.calibrateTosDatabaseBackups(dataDir, { force: true })
    opsMod.invalidateOpsInfraCache()
    st = (await opsMod.readOpsMonitor()).storageStatus
    assert.equal(st.backupSyncStatus, 'error')
    assert.equal(st.backupState, 'unknown')
    assert.equal(st.backedUpToday, null)
    assert.equal(st.latestBackupAt, null)
    assert.equal(st.lamp, 'yellow')
    assert.equal(st.cachedBackup?.count, 2)

    // 6d) P2-5：选题缩略图与视频两个云目录列举均返回 503 时，真实 runMediaCleanup 不得静默返回成功，必须报告 partialFailure=true
    const cleanup503 = await runMediaCleanup(Date.now(), {
      overrides: {
        review: async () => ({ cleanedCount: 0, failedCount: 0 }),
        cover: async () => ({ cleanedCount: 0, failedCount: 0 }),
        studio: async () => ({ cleanedCount: 0, failedCount: 0 }),
      },
    })
    assert.equal(cleanup503.partialFailure, true)
    assert.ok(cleanup503.failedItemsCount >= 2)
    assert.ok(cleanup503.errors.some(e => e.scope === 'topicMedia' && e.message.includes('缩略图')))
    assert.ok(cleanup503.errors.some(e => e.scope === 'topicMedia' && e.message.includes('选题视频')))
  } finally {
    delete process.env.VOLC_TOS_BUCKET
    delete process.env.VOLC_TOS_ACCESS_KEY_ID
    delete process.env.VOLC_TOS_SECRET_ACCESS_KEY
    delete process.env.VOLC_TOS_PUBLIC_ENDPOINT
    delete process.env.VOLC_TOS_INTERNAL_ENDPOINT
    delete process.env.VOLC_TOS_FORCE_PATH_STYLE
    opsMod.invalidateOpsInfraCache()
    tosSrv.closeAllConnections?.()
    await new Promise(r => tosSrv.close(r))
  }
})

test('Round-3 Astra 10 项全量回归：核验与红灯乱序防改灯、跨进程旧码清理保护新码、部分读库失败防误红、防跨平台借槽、精确同词切号判定、按槽自动消红、小红书昵称绑槽、501+ 分页校准与混合删除逐键计数', async () => {
  const actor = { id: 'admin-r4-check', name: '黄白', role: 'admin', username: 'admin@vf-round2.test' }
  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

  async function drainUntilCmd(targetId, atMs) {
    for (let i = 0; i < 24; i++) {
      const p = await opsMod.pollWorkerCommands({ workerId: 'macmini', waitMs: 0 }, { nowMs: atMs + i })
      const c = (p.commands || [])[0]
      if (!c) throw new Error(`command ${targetId} not found`)
      if (c.id === targetId) return c
      await opsMod.reportWorkerCommand({ commandId: c.id, claimId: c.claimId, status: 'succeeded' }, atMs + i + 1)
    }
    throw new Error(`drain limit exceeded for ${targetId}`)
  }

  // 1) Item 1a：抖音扫码核验乱序——t+2.5s 核验成功在途，t+3.5s 先到达更新的 verifyFailedAt 红灯，t+4s 才到达旧核验成功 -> 必须拒绝 verified=false 且保持红灯！
  const t1 = Date.now() + 2_200_000
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: { status: 'blocked', slot: 'default', blockedAt: new Date(t1).toISOString(), checkedAt: new Date(t1).toISOString(), reason: '需扫码' },
  }, t1)
  const capDy = await opsMod.sendWorkerCommand({ command: 'capture_login_qr', platform: 'douyin', slot: 'default', qrSessionId: 'qrs-r3-dy-1' }, actor, t1 + 1000)
  const clmCapDy = await drainUntilCmd(capDy.command.id, t1 + 1100)
  await opsMod.reportWorkerCommand({ commandId: clmCapDy.id, claimId: clmCapDy.claimId, status: 'succeeded', qrImageDataUrl: tinyPng }, t1 + 1200)
  const verDy = await opsMod.sendWorkerCommand({
    command: 'verify_login',
    platform: 'douyin',
    slot: 'default',
    qrSessionId: 'qrs-r3-dy-1',
    captureCommandId: clmCapDy.id,
  }, actor, t1 + 2000)
  const clmVerDy = await drainUntilCmd(verDy.command.id, t1 + 2100)

  // t+3.5s 先到达更新的 verifyFailedAt 红灯
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: {
      status: 'blocked',
      slot: 'default',
      blockedAt: new Date(t1).toISOString(),
      verifyFailedAt: new Date(t1 + 3500).toISOString(),
      checkedAt: new Date(t1 + 3500).toISOString(),
    },
  }, t1 + 3500)

  // t+4s 迟到返回 t+2.5s 的旧核验成功 -> 必须 verified=false 且保持 blocked 红灯！
  const staleVerRep = await opsMod.reportWorkerCommand({
    commandId: clmVerDy.id,
    claimId: clmVerDy.claimId,
    status: 'succeeded',
    verified: true,
    verifiedPlatform: 'douyin',
    verifiedSlot: 'default',
    captureCommandId: clmCapDy.id,
    verifiedAt: new Date(t1 + 2500).toISOString(),
    finalUrl: 'https://www.douyin.com/',
    douyinAccount: {
      status: 'ok',
      slot: 'default',
      checkedAt: new Date(t1 + 2500).toISOString(),
      verifiedAt: new Date(t1 + 2500).toISOString(),
    },
  }, t1 + 4000)
  assert.equal(staleVerRep.command.verified, false)
  let mon = await opsMod.readOpsMonitor({ nowMs: t1 + 4100 })
  assert.equal(mon.douyinAccountAlert.status, 'blocked')
  await opsMod.clearQrSnapshot({ platform: 'douyin', slot: 'default', commandId: clmCapDy.id, qrSessionId: 'qrs-r3-dy-1', burnOwnedSlot: true, closeRemoteTab: false }, actor, t1 + 4200)

  // Item 1b：反向乱序——小红书与抖音 t0 红 -> t+5s 新 verifiedAt 普通核验心跳转绿 -> t+6s 重放 t0 旧红灯 -> 均保持绿灯 ok！
  const t0Red = new Date(t1).toISOString()
  const t5Green = new Date(t1 + 5000).toISOString()
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: { default: { status: 'blocked', slot: 'default', blockedAt: t0Red, checkedAt: t0Red } },
    douyinAccount: { status: 'blocked', slot: 'default', blockedAt: t0Red, checkedAt: t0Red },
  }, t1 + 4500)
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: { default: { status: 'ok', slot: 'default', lastSuccessAt: t5Green, checkedAt: t5Green, verifiedAt: t5Green } },
    douyinAccount: { status: 'ok', slot: 'default', checkedAt: t5Green, verifiedAt: t5Green },
  }, t1 + 5000)
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: { default: { status: 'blocked', slot: 'default', blockedAt: t0Red, checkedAt: t0Red } },
    douyinAccount: { status: 'blocked', slot: 'default', blockedAt: t0Red, checkedAt: t0Red },
  }, t1 + 6000)
  mon = await opsMod.readOpsMonitor({ nowMs: t1 + 6000 })
  assert.equal(mon.xhsAccountsAlert.slots.find(s => s.slot === 'default').status, 'ok')
  assert.equal(mon.douyinAccountAlert.status, 'ok')

  // 2) Item 2：跨进程旧码清理保护——独立子进程 1 在同一数据库签发同用户同槽二维码 A，当前进程 2 随后签发新码 B，再在进程 2 延迟执行 A 的 burnOwnedSlot + closeRemoteTab -> B 仍 available=true 且不领到 close_login_tab！
  const tMp = t1 + 20_000
  const qrsMpA = `qrs-${tMp.toString(36)}-1`
  const proc1Out = execFileSync(process.execPath, ['--input-type=module', '-e', `
    process.env.WORKBENCH_DATA = ${JSON.stringify(dataDir)};
    process.env.VF_ALLOW_MULTI_INSTANCE = '1';
    const ops = await import('./ops-monitor.mjs');
    const db = await import('./db.mjs');
    const actor = ${JSON.stringify(actor)};
    const tMp = ${tMp};
    const sentA = await ops.sendWorkerCommand({
      command: 'capture_login_qr',
      platform: 'bilibili',
      slot: 'default',
      qrSessionId: ${JSON.stringify(qrsMpA)},
    }, actor, tMp);
    let clmA = null;
    for (let i = 0; i < 20; i++) {
      const p = await ops.pollWorkerCommands({ workerId: 'macmini', waitMs: 0 }, { nowMs: tMp + 50 + i });
      const c = (p.commands || [])[0];
      if (!c) break;
      if (c.id === sentA.command.id) { clmA = c; break; }
      await ops.reportWorkerCommand({ commandId: c.id, claimId: c.claimId, status: 'succeeded' }, tMp + 51 + i);
    }
    await ops.reportWorkerCommand({
      commandId: clmA.id,
      claimId: clmA.claimId,
      status: 'succeeded',
      qrImageDataUrl: ${JSON.stringify(tinyPng)},
    }, tMp + 100);
    db.closeDatabase(${JSON.stringify(dataDir)});
    console.log('PROC1_CMD_A:' + JSON.stringify({ id: sentA.command.id, qrGenSeq: sentA.command.qrGenSeq }));
  `], { cwd: process.cwd(), encoding: 'utf8' })
  const cmdMpA = JSON.parse(proc1Out.trim().split('\n').find(l => l.startsWith('PROC1_CMD_A:')).slice('PROC1_CMD_A:'.length))

  const tMpB = tMp + 180_001
  const qrsMpB = `qrs-${tMpB.toString(36)}-2`
  const sentMpB = await opsMod.sendWorkerCommand({
    command: 'capture_login_qr',
    platform: 'bilibili',
    slot: 'default',
    qrSessionId: qrsMpB,
  }, actor, tMpB)
  assert.ok(sentMpB.command.qrGenSeq > cmdMpA.qrGenSeq, `cross-process qrGenSeq must advance: ${sentMpB.command.qrGenSeq} vs ${cmdMpA.qrGenSeq}`)
  const clmMpB = await drainUntilCmd(sentMpB.command.id, tMpB + 100)
  await opsMod.reportWorkerCommand({
    commandId: clmMpB.id,
    claimId: clmMpB.claimId,
    status: 'succeeded',
    qrImageDataUrl: tinyPng,
  }, tMpB + 200)

  // 进程 2 收到针对进程 1 旧码 A 的延迟销毁请求
  await opsMod.clearQrSnapshot({
    platform: 'bilibili',
    slot: 'default',
    commandId: cmdMpA.id,
    qrSessionId: qrsMpA,
    burnOwnedSlot: true,
    closeRemoteTab: true,
  }, actor, tMpB + 300)
  assert.equal(
    opsMod.readQrSnapshot({ platform: 'bilibili', slot: 'default', commandId: clmMpB.id, qrSessionId: qrsMpB }, actor, tMpB + 350).available,
    true,
    'cross-process late burn of A must NOT destroy B',
  )
  const pollMpAfter = await opsMod.pollWorkerCommands({ workerId: 'macmini', waitMs: 0 }, { nowMs: tMpB + 400 })
  assert.equal(pollMpAfter.commands.some(c => c.command === 'close_login_tab' && c.platform === 'bilibili'), false)
  await opsMod.clearQrSnapshot({ platform: 'bilibili', slot: 'default', commandId: clmMpB.id, qrSessionId: qrsMpB, burnOwnedSlot: true, closeRemoteTab: false }, actor, tMpB + 450)

  // 3) Item 3：部分读库失败（两份 Cookies 库：一份空表可读 read_ok=True，另一份锁库失败 read_error=True）-> 小红书与抖音均必须上报 status='idle', probeUnknown=True, readError=True 且禁止落盘新 blocked！
  const pyPartRead = execFileSync('python3', ['-c', `
import importlib.util, json, os, pathlib, tempfile
spec = importlib.util.spec_from_file_location("vf_w_part", "scripts/vf-macmini-worker.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

with tempfile.TemporaryDirectory() as tmp:
    root = pathlib.Path(tmp)
    xhs_f = root / "xhs.json"
    plat_f = root / "plat.json"
    os.environ["VF_XHS_SLOT_STATE_FILE"] = str(xhs_f)
    os.environ["VF_PLATFORM_STATE_FILE"] = str(plat_f)
    mod._check_slot_cookie_presence = lambda sl: {
        "has_dir": True, "db_count": 2, "read_ok": True, "read_error": True,
        "xiaohongshu": False, "douyin": False, "bilibili": False, "x": False, "tiktok": False, "instagram": False,
    }
    hb = mod.probe_all_accounts_health()
    assert hb["xhsAccounts"]["default"]["status"] == "idle" and hb["xhsAccounts"]["default"].get("readError") is True, hb["xhsAccounts"]["default"]
    assert hb["douyinAccount"]["status"] == "idle" and hb["douyinAccount"].get("readError") is True, hb["douyinAccount"]
    assert not xhs_f.exists(), "must NOT persist passive blocked when read_error=True"
    assert not plat_f.exists(), "must NOT persist passive offline when read_error=True"
print("PARTIAL_READ_OK")
`], { cwd: process.cwd(), encoding: 'utf8' })
  assert.ok(pyPartRead.includes('PARTIAL_READ_OK'))

  // 4) Item 4：混合多平台错误摘要「[xiaohongshu:default] 需验证；抖音登录过期」中，抖音行无 slot 且双槽有名 -> 绝不可跨平台借用小红书的 default 槽，必须保持双选 ambiguous=true！
  const dyDualNamedCard = {
    id: 'douyin:default',
    platform: 'douyin',
    slot: 'default',
    title: '抖音',
    accountName: '默认甲',
    accountNamesBySlot: { default: '默认甲', 'xhs-backup': '备用乙' },
  }
  const mixedSummary = '[xiaohongshu:default] 需验证；抖音登录过期'
  const dyTargetsMixed = resolvePlatformRowSlotTargets(
    { platform: 'douyin', keyword: 'AI', status: 'blocked', error: '抖音登录过期' },
    [dyDualNamedCard],
    mixedSummary,
  )
  assert.equal(dyTargetsMixed.ambiguous, true, 'Douyin row without slot must NOT borrow Xiaohongshu default slot from runErrorSummary')
  assert.deepEqual(dyTargetsMixed.candidates.map(c => c.slot), ['default', 'xhs-backup'])

  // 5) Item 5：小红书单轮切号兜底判定收紧——同槽先 A 成功再 B 受阻，或默认槽 B 受阻但备用槽仅 A 成功，均必须判定为 status='blocked', hasError=true
  const rSameSlotLaterBlocked = await opsMod.reportJobRun({
    runId: 'run-r3-sameslot-b-blocked',
    triggerSource: 'manual',
    platforms: ['xiaohongshu'],
    platformResults: [
      { platform: 'xiaohongshu', slot: 'default', keyword: '词A', status: 'ok', found: 5, aboveThreshold: 2 },
      { platform: 'xiaohongshu', slot: 'default', keyword: '词B', status: 'blocked', error: '触发验证' },
    ],
  })
  assert.equal(rSameSlotLaterBlocked.status, 'blocked')
  assert.equal(rSameSlotLaterBlocked.hasError, true)

  const rDiffKwBackupOk = await opsMod.reportJobRun({
    runId: 'run-r3-diffkw-blocked',
    triggerSource: 'manual',
    platforms: ['xiaohongshu'],
    platformResults: [
      { platform: 'xiaohongshu', slot: 'default', keyword: '词B', status: 'blocked', error: '触发验证' },
      { platform: 'xiaohongshu', slot: 'xhs-backup', keyword: '词A', status: 'ok', found: 5, aboveThreshold: 2 },
    ],
  })
  assert.equal(rDiffKwBackupOk.status, 'blocked')
  assert.equal(rDiffKwBackupOk.hasError, true)

  const rTrueSameKwFailover = await opsMod.reportJobRun({
    runId: 'run-r3-true-failover',
    triggerSource: 'manual',
    platforms: ['xiaohongshu'],
    platformResults: [
      { platform: 'xiaohongshu', slot: 'default', keyword: '词B', status: 'blocked', error: '触发验证' },
      { platform: 'xiaohongshu', slot: 'xhs-backup', keyword: '词B', status: 'ok', found: 5, aboveThreshold: 2 },
    ],
  })
  assert.equal(rTrueSameKwFailover.status, 'ok')
  assert.equal(rTrueSameKwFailover.hasError, false)

  // 6) Item 6：按槽位精确自动消红——双红各有独立带槽 blocked run 时，仅默认槽恢复只消默认槽 run，仍红的备用槽 run 保持未消红；单槽红（另一槽健康）恢复后其对应 run 也能自动消红！
  const t6 = tMpB + 50_000
  const t6Iso = new Date(t6).toISOString()
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: {
      default: { status: 'blocked', slot: 'default', blockedAt: t6Iso, checkedAt: t6Iso, keyword: '词1' },
      'xhs-backup': { status: 'blocked', slot: 'xhs-backup', blockedAt: t6Iso, checkedAt: t6Iso, keyword: '词2' },
    },
  }, t6)
  await opsMod.reportJobRun({
    runId: 'run-r3-xhs-def-only',
    startedAt: t6Iso,
    finishedAt: t6Iso,
    platforms: ['xiaohongshu'],
    status: 'blocked',
    platformResults: [{ platform: 'xiaohongshu', slot: 'default', keyword: '词1', status: 'blocked', error: '1号需验证' }],
  })
  await opsMod.reportJobRun({
    runId: 'run-r3-xhs-bak-only',
    startedAt: t6Iso,
    finishedAt: t6Iso,
    platforms: ['xiaohongshu'],
    status: 'blocked',
    platformResults: [{ platform: 'xiaohongshu', slot: 'xhs-backup', keyword: '词2', status: 'blocked', error: '2号需验证' }],
  })
  await opsMod.reportJobRun({
    runId: 'run-r3-xhs-both-mixed',
    startedAt: t6Iso,
    finishedAt: t6Iso,
    platforms: ['xiaohongshu'],
    status: 'blocked',
    platformResults: [
      { platform: 'xiaohongshu', slot: 'default', keyword: '词1', status: 'blocked', error: '1号需验证' },
      { platform: 'xiaohongshu', slot: 'xhs-backup', keyword: '词2', status: 'blocked', error: '2号需验证' },
    ],
  })

  // 仅默认槽恢复（xhs-backup 仍红）
  const t6RecDef = new Date(t6 + 5000).toISOString()
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: {
      default: { status: 'ok', slot: 'default', lastSuccessAt: t6RecDef, checkedAt: t6RecDef, verifiedAt: t6RecDef },
      'xhs-backup': { status: 'blocked', slot: 'xhs-backup', blockedAt: t6Iso, checkedAt: t6RecDef, keyword: '词2' },
    },
  }, t6 + 5000)
  mon = await opsMod.readOpsMonitor({ nowMs: t6 + 5000 })
  const findRun = id => mon.runs.find(r => r.runId === id)
  assert.equal(Boolean(findRun('run-r3-xhs-def-only')?.resolvedByAccountRecovery), true, 'recovered default slot run should resolve')
  assert.equal(Boolean(findRun('run-r3-xhs-bak-only')?.acknowledgedAt), false, 'still-red backup slot run MUST NOT resolve early')
  assert.equal(Boolean(findRun('run-r3-xhs-both-mixed')?.acknowledgedAt), false, 'mixed dual-slot run MUST wait until both slots recover')

  // 随后在单红（default 已健康、仅 xhs-backup 红）状态下，xhs-backup 恢复 -> 剩余两条（单备用槽 + 双槽混合）一并精确消红！
  const t6RecBak = new Date(t6 + 10_000).toISOString()
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: {
      default: { status: 'ok', slot: 'default', lastSuccessAt: t6RecBak, checkedAt: t6RecBak, verifiedAt: t6RecBak },
      'xhs-backup': { status: 'ok', slot: 'xhs-backup', lastSuccessAt: t6RecBak, checkedAt: t6RecBak, verifiedAt: t6RecBak },
    },
  }, t6 + 10_000)
  mon = await opsMod.readOpsMonitor({ nowMs: t6 + 10_000 })
  assert.equal(Boolean(findRun('run-r3-xhs-bak-only')?.resolvedByAccountRecovery), true, 'single-red backup slot recovery must resolve its run')
  assert.equal(Boolean(findRun('run-r3-xhs-both-mixed')?.resolvedByAccountRecovery), true, 'mixed run resolves once both slots are healthy')

  // 7) Item 7：小红书心跳与核验昵称归属槽位/平台校验——slot=default 携带 accountNameSlot=xhs-backup, accountName='备用乙' 绝不可覆盖默认槽原名「默认甲」！
  const t7 = t6 + 20_000
  const t7Iso = new Date(t7).toISOString()
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: {
      default: { status: 'ok', slot: 'default', accountName: '小红书默认甲', lastSuccessAt: t7Iso, checkedAt: t7Iso, verifiedAt: t7Iso },
      'xhs-backup': { status: 'ok', slot: 'xhs-backup', accountName: '小红书备用乙', lastSuccessAt: t7Iso, checkedAt: t7Iso, verifiedAt: t7Iso },
    },
  }, t7)
  const t7bIso = new Date(t7 + 3000).toISOString()
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: {
      default: { status: 'ok', slot: 'default', accountNameSlot: 'xhs-backup', accountName: '小红书备用乙', lastSuccessAt: t7bIso, checkedAt: t7bIso, verifiedAt: t7bIso },
    },
  }, t7 + 3000)
  mon = await opsMod.readOpsMonitor({ nowMs: t7 + 3000 })
  assert.equal(mon.xhsAccountsAlert.slots.find(s => s.slot === 'default').accountName, '小红书默认甲')
  assert.equal(mon.xhsAccountsAlert.slots.find(s => s.slot === 'xhs-backup').accountName, '小红书备用乙')

  // 9 & 10) Item 9（501 个合法技能备份跨多页完整校准 + 列表截断不完整时保留旧索引标未知） & Item 10（缩略图 204 成功 + 视频 503 失败混合删除逐键精确统计与索引移除）
  const pagedMap = new Map()
  let forceBrokenTruncation = false
  let failVideoDelete503 = false
  const pagedSrv = createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    const parts = u.pathname.replace(/^\/+/, '').split('/')
    const bucket = parts[0]
    const objKey = decodeURIComponent(parts.slice(1).join('/'))
    if (bucket !== 'vf-r4-paged') { res.writeHead(404).end(); return }
    if (req.method === 'DELETE' && objKey) {
      if (failVideoDelete503 && objKey.startsWith('topic-media/videos/')) {
        res.writeHead(503).end('Service Unavailable')
        return
      }
      pagedMap.delete(objKey)
      res.writeHead(204).end()
      return
    }
    if (req.method === 'GET' && u.searchParams.get('list-type') === '2') {
      const prefix = u.searchParams.get('prefix') || ''
      const cont = u.searchParams.get('continuation-token') || ''
      const allMatched = [...pagedMap.entries()].filter(([k]) => k.startsWith(prefix)).sort((a, b) => a[0].localeCompare(b[0]))
      if (forceBrokenTruncation && prefix.startsWith('backups/skills/')) {
        const slice = allMatched.slice(0, 100)
        const xml = slice.map(([k, m]) => `<Contents><Key>${k}</Key><Size>${m.size}</Size><LastModified>${m.lastModified}</LastModified></Contents>`).join('')
        // 模拟服务端异常返回 IsTruncated=true 但缺失 NextContinuationToken
        res.writeHead(200, { 'Content-Type': 'application/xml' })
        res.end(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>true</IsTruncated>${xml}</ListBucketResult>`)
        return
      }
      const pageSize = 200
      const startIdx = cont ? Number(cont) : 0
      const slice = allMatched.slice(startIdx, startIdx + pageSize)
      const nextIdx = startIdx + slice.length
      const isTrunc = nextIdx < allMatched.length
      const xml = slice.map(([k, m]) => `<Contents><Key>${k}</Key><Size>${m.size}</Size><LastModified>${m.lastModified}</LastModified></Contents>`).join('')
      res.writeHead(200, { 'Content-Type': 'application/xml' })
      res.end(
        `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>${isTrunc ? 'true' : 'false'}</IsTruncated>` +
        (isTrunc ? `<NextContinuationToken>${nextIdx}</NextContinuationToken>` : '') +
        `${xml}</ListBucketResult>`
      )
      return
    }
    res.writeHead(404).end()
  })
  await new Promise(r => pagedSrv.listen(0, '127.0.0.1', r))
  const pagedUrl = `http://127.0.0.1:${pagedSrv.address().port}`

  try {
    for (const cat of ['db-backup', 'skill-backup']) {
      const rows = dbMod.listMediaObjects({ category: cat, status: 'active', customDir: dataDir })
      if (rows.length) dbMod.removeMediaObjects(rows.map(r => r.object_key), { hardDelete: true, customDir: dataDir })
    }
    for (let i = 0; i < 501; i++) {
      const stamp = String(1700000000000 + i)
      const hash = i.toString(16).padStart(64, 'a')
      const key = `backups/skills/sk_${i}/${stamp}-${hash}.zip`
      pagedMap.set(key, { size: 10, lastModified: '2026-12-27T01:00:00.000Z' })
    }
    // 预先登记第 501 项到索引，确保跨 3 页校准不会误删它，且全部 501 项（5010 字节）均完整入库
    const last501Key = [...pagedMap.keys()].sort()[500]
    dbMod.upsertMediaObject({ objectKey: last501Key, category: 'skill-backup', sizeBytes: 10, status: 'active' }, dataDir)

    process.env.VOLC_TOS_BUCKET = 'vf-r4-paged'
    process.env.VOLC_TOS_ACCESS_KEY_ID = 'ak'
    process.env.VOLC_TOS_SECRET_ACCESS_KEY = 'sk'
    process.env.VOLC_TOS_PUBLIC_ENDPOINT = pagedUrl
    process.env.VOLC_TOS_INTERNAL_ENDPOINT = pagedUrl
    process.env.VOLC_TOS_FORCE_PATH_STYLE = '1'

    const cal501 = await opsMod.calibrateTosDatabaseBackups(dataDir, { force: true })
    assert.equal(cal501.synced, true)
    assert.equal(cal501.skillCount, 501)
    opsMod.invalidateOpsInfraCache()
    let st501 = (await opsMod.readOpsMonitor()).storageStatus
    assert.equal(st501.backupFiles, 501)
    assert.equal(st501.backupBytes, 5010)
    assert.ok(dbMod.getMediaObject(last501Key, dataDir), '501st skill backup must NOT be truncated/removed')

    // 若分页列表不完整（IsTruncated=true 无续页 token），必须保留全部 501 条旧索引且标为 unknown
    forceBrokenTruncation = true
    const calIncomplete = await opsMod.calibrateTosDatabaseBackups(dataDir, { force: true })
    assert.equal(calIncomplete.synced, false)
    opsMod.invalidateOpsInfraCache()
    st501 = (await opsMod.readOpsMonitor()).storageStatus
    assert.equal(st501.backupState, 'unknown')
    assert.equal(st501.backupFiles, 501, 'existing 501 indexed backups must be preserved when remote list is incomplete')
    forceBrokenTruncation = false

    // Item 10：混合删除——孤立缩略图删除返回 204（成功）、孤立视频删除返回 503（失败）
    const orphanThumbKey = 'topic-media/thumbs/orphan_mix_01.jpg'
    const orphanVideoKey = 'topic-media/videos/orphan_mix_01.mp4'
    pagedMap.set(orphanThumbKey, { size: 120, lastModified: '2026-12-27T01:00:00.000Z' })
    pagedMap.set(orphanVideoKey, { size: 880, lastModified: '2026-12-27T01:00:00.000Z' })
    dbMod.upsertMediaObject({ objectKey: orphanThumbKey, category: 'topic-thumb', sizeBytes: 120, status: 'active' }, dataDir)
    dbMod.upsertMediaObject({ objectKey: orphanVideoKey, category: 'topic-video', sizeBytes: 880, status: 'active' }, dataDir)
    failVideoDelete503 = true

    const mixCleanup = await runMediaCleanup(Date.now(), {
      overrides: {
        review: async () => ({ cleanedCount: 0, failedCount: 0 }),
        cover: async () => ({ cleanedCount: 0, failedCount: 0 }),
        studio: async () => ({ cleanedCount: 0, failedCount: 0 }),
      },
    })
    assert.equal(mixCleanup.partialFailure, true)
    assert.equal(mixCleanup.topicThumbsCleaned, 1, 'succeeded thumbnail delete must be counted as 1 cleaned')
    assert.equal(mixCleanup.failedItemsCount, 1, 'failed video delete must be counted as 1 failed')
    assert.equal(dbMod.getMediaObject(orphanThumbKey, dataDir)?.status, 'deleted', 'succeeded thumbnail must be removed from active index')
    assert.equal(dbMod.getMediaObject(orphanVideoKey, dataDir)?.status, 'active', 'failed video must remain active in index for retry')
  } finally {
    delete process.env.VOLC_TOS_BUCKET
    delete process.env.VOLC_TOS_ACCESS_KEY_ID
    delete process.env.VOLC_TOS_SECRET_ACCESS_KEY
    delete process.env.VOLC_TOS_PUBLIC_ENDPOINT
    delete process.env.VOLC_TOS_INTERNAL_ENDPOINT
    delete process.env.VOLC_TOS_FORCE_PATH_STYLE
    opsMod.invalidateOpsInfraCache()
    pagedSrv.closeAllConnections?.()
    await new Promise(r => pagedSrv.close(r))
  }
})

test('Round-4 Astra 5 项组合边界全量回归：重置后过期核验拒解锁、读库未知态后防旧红倒灌、双槽显式 ok 才消无槽旧红、小红书昵称统一绑槽与残缺分页 XML 防删索引', async () => {
  const actor = { id: 'usr-r4-admin', name: '黄白', email: 'admin@vf-round2.test', role: 'admin' }
  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const claimCmdById = async (cmdId, nowMs) => {
    for (let i = 0; i < 16; i++) {
      const polled = await opsMod.pollWorkerCommands({ workerId: 'macmini', waitMs: 0 }, { nowMs })
      const cmd = polled.commands?.[0]
      if (!cmd) break
      if (cmd.id === cmdId) return cmd
      await opsMod.reportWorkerCommand({ commandId: cmd.id, claimId: cmd.claimId, status: 'succeeded' }, nowMs)
    }
    throw new Error(`failed to claim ${cmdId}`)
  }

  // 1) P1 重置后过期核验拒解锁（抖音 + 小红书均校验：t0 拦截 verifyFailedAt=t0 -> t+1 重置待核验 -> t+2 取码 -> t+3 核验返回 1 天前 verifiedAt 且无 resetRequestId -> 严禁解锁或改写时间）
  const t0 = Date.now() + 30_000_000
  const staleYesterdayIso = new Date(t0 - 86_400_000).toISOString()
  const t0Iso = new Date(t0).toISOString()

  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: { status: 'blocked', slot: 'default', accountName: '抖音主号', blockedAt: t0Iso, verifyFailedAt: t0Iso, reason: '核验失败' },
    xhsAccounts: {
      default: { status: 'blocked', slot: 'default', accountName: '默认甲', blockedAt: t0Iso, verifyFailedAt: t0Iso, keyword: 'AI' },
      'xhs-backup': { status: 'ok', slot: 'xhs-backup', accountName: '备用乙', verifiedAt: t0Iso, checkedAt: t0Iso },
    },
  }, t0)

  await opsMod.manageWorkerQueue({ operation: 'resetPlatformAccount', platform: 'douyin', slot: 'default' }, actor, t0 + 1000)
  await opsMod.manageWorkerQueue({ operation: 'resetXhsSlot', slot: 'default' }, actor, t0 + 1000)

  // 抖音过期核验测试
  const capDy = await opsMod.sendWorkerCommand({ command: 'capture_login_qr', platform: 'douyin', slot: 'default', qrSessionId: 'qrs-r4-dy-stale' }, actor, t0 + 2000)
  const clmCapDy = await claimCmdById(capDy.command.id, t0 + 2100)
  await opsMod.reportWorkerCommand({ commandId: clmCapDy.id, claimId: clmCapDy.claimId, status: 'succeeded', qrImageDataUrl: tinyPng }, t0 + 2200)
  const verDy = await opsMod.sendWorkerCommand({ command: 'verify_login', platform: 'douyin', slot: 'default', qrSessionId: 'qrs-r4-dy-stale', captureCommandId: clmCapDy.id }, actor, t0 + 3000)
  const clmVerDy = await claimCmdById(verDy.command.id, t0 + 3100)
  const repDyStale = await opsMod.reportWorkerCommand({
    commandId: clmVerDy.id,
    claimId: clmVerDy.claimId,
    status: 'succeeded',
    verified: true,
    verifiedPlatform: 'douyin',
    verifiedSlot: 'default',
    captureCommandId: clmCapDy.id,
    finalUrl: 'https://www.douyin.com/',
    verifiedAt: staleYesterdayIso,
    douyinAccount: { status: 'ok', slot: 'default', verifiedAt: staleYesterdayIso, checkedAt: staleYesterdayIso },
  }, t0 + 3200)
  assert.equal(repDyStale.command.verified, false, 'stale verifiedAt after reset must NOT verify douyin')
  let monR4 = await opsMod.readOpsMonitor({ nowMs: t0 + 3300 })
  assert.equal(monR4.douyinAccountAlert.status, 'idle')
  assert.equal(monR4.worker.douyinAccount.pendingVerification, true)

  // 小红书过期核验测试
  const capXhs = await opsMod.sendWorkerCommand({ command: 'capture_login_qr', platform: 'xiaohongshu', slot: 'default', qrSessionId: 'qrs-r4-xhs-stale' }, actor, t0 + 2000)
  const clmCapXhs = await claimCmdById(capXhs.command.id, t0 + 2150)
  await opsMod.reportWorkerCommand({ commandId: clmCapXhs.id, claimId: clmCapXhs.claimId, status: 'succeeded', qrImageDataUrl: tinyPng }, t0 + 2250)
  const verXhs = await opsMod.sendWorkerCommand({ command: 'verify_login', platform: 'xiaohongshu', slot: 'default', qrSessionId: 'qrs-r4-xhs-stale', captureCommandId: clmCapXhs.id }, actor, t0 + 3000)
  const clmVerXhs = await claimCmdById(verXhs.command.id, t0 + 3150)
  const repXhsStale = await opsMod.reportWorkerCommand({
    commandId: clmVerXhs.id,
    claimId: clmVerXhs.claimId,
    status: 'succeeded',
    verified: true,
    verifiedPlatform: 'xiaohongshu',
    verifiedSlot: 'default',
    captureCommandId: clmCapXhs.id,
    finalUrl: 'https://www.xiaohongshu.com/explore',
    verifiedAt: staleYesterdayIso,
    xhsAccounts: { default: { status: 'ok', slot: 'default', verifiedAt: staleYesterdayIso, lastSuccessAt: staleYesterdayIso } },
  }, t0 + 3250)
  assert.equal(repXhsStale.command.verified, false, 'stale verifiedAt after reset must NOT verify xiaohongshu')
  monR4 = await opsMod.readOpsMonitor({ nowMs: t0 + 3350 })
  assert.equal(monR4.xhsAccountsAlert.slots.find(s => s.slot === 'default').status, 'idle')
  assert.equal(monR4.xhsAccountsAlert.slots.find(s => s.slot === 'default').pendingVerification, true)

  // 2) P1 核验转绿后插入 readError=true, probeUnknown=true 的 idle 心跳，再重放 t0 旧红灯不得倒灌变 blocked
  const t1VerIso = new Date(t0 + 5000).toISOString()
  // 同时顺带验证 4) 小红书 verify_login 返回 accountName='备用乙' + accountNamesBySlot={'xhs-backup':'备用乙'} 时，默认槽必须保留原名「默认甲」！
  const capXhsOk = await opsMod.sendWorkerCommand({ command: 'capture_login_qr', platform: 'xiaohongshu', slot: 'default', qrSessionId: 'qrs-r4-xhs-ok' }, actor, t0 + 4000)
  const clmCapXhsOk = await claimCmdById(capXhsOk.command.id, t0 + 4100)
  await opsMod.reportWorkerCommand({ commandId: clmCapXhsOk.id, claimId: clmCapXhsOk.claimId, status: 'succeeded', qrImageDataUrl: tinyPng }, t0 + 4200)
  const verXhsOk = await opsMod.sendWorkerCommand({ command: 'verify_login', platform: 'xiaohongshu', slot: 'default', qrSessionId: 'qrs-r4-xhs-ok', captureCommandId: clmCapXhsOk.id }, actor, t0 + 4500)
  const clmVerXhsOk = await claimCmdById(verXhsOk.command.id, t0 + 4600)
  const repXhsOk = await opsMod.reportWorkerCommand({
    commandId: clmVerXhsOk.id,
    claimId: clmVerXhsOk.claimId,
    status: 'succeeded',
    verified: true,
    verifiedPlatform: 'xiaohongshu',
    verifiedSlot: 'default',
    captureCommandId: clmCapXhsOk.id,
    finalUrl: 'https://www.xiaohongshu.com/explore',
    verifiedAt: t1VerIso,
    xhsAccounts: {
      default: {
        status: 'ok',
        slot: 'default',
        accountName: '备用乙',
        accountNamesBySlot: { 'xhs-backup': '备用乙' },
        verifiedAt: t1VerIso,
        lastSuccessAt: t1VerIso,
      },
    },
  }, t0 + 5000)
  assert.equal(repXhsOk.command.verified, true)

  const capDyOk = await opsMod.sendWorkerCommand({ command: 'capture_login_qr', platform: 'douyin', slot: 'default', qrSessionId: 'qrs-r4-dy-ok' }, actor, t0 + 4000)
  const clmCapDyOk = await claimCmdById(capDyOk.command.id, t0 + 4150)
  await opsMod.reportWorkerCommand({ commandId: clmCapDyOk.id, claimId: clmCapDyOk.claimId, status: 'succeeded', qrImageDataUrl: tinyPng }, t0 + 4250)
  const verDyOk = await opsMod.sendWorkerCommand({ command: 'verify_login', platform: 'douyin', slot: 'default', qrSessionId: 'qrs-r4-dy-ok', captureCommandId: clmCapDyOk.id }, actor, t0 + 4500)
  const clmVerDyOk = await claimCmdById(verDyOk.command.id, t0 + 4650)
  const repDyOk = await opsMod.reportWorkerCommand({
    commandId: clmVerDyOk.id,
    claimId: clmVerDyOk.claimId,
    status: 'succeeded',
    verified: true,
    verifiedPlatform: 'douyin',
    verifiedSlot: 'default',
    captureCommandId: clmCapDyOk.id,
    finalUrl: 'https://www.douyin.com/',
    verifiedAt: t1VerIso,
    douyinAccount: { status: 'ok', slot: 'default', verifiedAt: t1VerIso, checkedAt: t1VerIso },
  }, t0 + 5000)
  assert.equal(repDyOk.command.verified, true)

  monR4 = await opsMod.readOpsMonitor({ nowMs: t0 + 5100 })
  assert.equal(monR4.xhsAccountsAlert.slots.find(s => s.slot === 'default').accountName, '默认甲', 'verify_login must NOT overwrite default nickname with xhs-backup mapped nickname')

  // 4b) 心跳内 slot=default 配 verifiedAccountSlot=xhs-backup 也严禁覆盖「默认甲」
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: {
      default: { status: 'ok', slot: 'default', verifiedAccountSlot: 'xhs-backup', accountName: '备用乙', checkedAt: new Date(t0 + 5200).toISOString() },
    },
  }, t0 + 5200)
  monR4 = await opsMod.readOpsMonitor({ nowMs: t0 + 5250 })
  assert.equal(monR4.xhsAccountsAlert.slots.find(s => s.slot === 'default').accountName, '默认甲', 'heartbeat with verifiedAccountSlot=xhs-backup must NOT overwrite default nickname')

  // t3: 插入 readError=true, probeUnknown=true 的 idle 心跳
  const t3Iso = new Date(t0 + 6000).toISOString()
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: {
      default: { status: 'idle', slot: 'default', readError: true, probeUnknown: true, checkedAt: t3Iso },
    },
    douyinAccount: { status: 'idle', slot: 'default', readError: true, probeUnknown: true, checkedAt: t3Iso },
  }, t0 + 6000)

  // t4: 重放同一个 t0 旧红灯 -> 小红书与抖音均严禁倒灌回 blocked！
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: {
      default: { status: 'blocked', slot: 'default', blockedAt: t0Iso, keyword: '旧红重放' },
    },
    douyinAccount: { status: 'blocked', slot: 'default', blockedAt: t0Iso, reason: '旧红重放' },
  }, t0 + 7000)
  monR4 = await opsMod.readOpsMonitor({ nowMs: t0 + 7100 })
  assert.notEqual(monR4.xhsAccountsAlert.slots.find(s => s.slot === 'default').status, 'blocked', 'XHS must reject stale t0 red after read-unknown idle')
  assert.notEqual(monR4.douyinAccountAlert.status, 'blocked', 'Douyin must reject stale t0 red after read-unknown idle')

  // 3) P1 未标槽位的旧记录提前消红防护：默认槽红、备用槽读库失败为 idle，登记无 slot 的小红书纯登录拦截 -> 默认槽恢复后两槽为 ok/idle -> 无槽旧记录必须保留未消红，待备用槽也显式 ok 后才消红
  const t8 = t0 + 20_000
  const t8Iso = new Date(t8).toISOString()
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: {
      default: { status: 'blocked', slot: 'default', blockedAt: t8Iso, keyword: 'AI' },
      'xhs-backup': { status: 'idle', slot: 'xhs-backup', readError: true, probeUnknown: true, checkedAt: t8Iso },
    },
  }, t8)
  await opsMod.reportJobRun({
    runId: 'run-r4-unslotted-xhs',
    triggerSource: 'manual',
    status: 'blocked',
    startedAt: new Date(t8 + 200).toISOString(),
    finishedAt: new Date(t8 + 500).toISOString(),
    errorSummary: '小红书登录态失效需验证',
    platformResults: [{ platform: 'xiaohongshu', keyword: 'AI', status: 'blocked', error: '触发登录安全验证' }],
  })
  const t9Iso = new Date(t8 + 3000).toISOString()
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: {
      default: { status: 'ok', slot: 'default', verifiedAt: t9Iso, checkedAt: t9Iso },
      'xhs-backup': { status: 'idle', slot: 'xhs-backup', readError: true, probeUnknown: true, checkedAt: t9Iso },
    },
  }, t8 + 3000)
  monR4 = await opsMod.readOpsMonitor({ nowMs: t8 + 3100 })
  const unslottedWhileBackupIdle = monR4.runs.find(r => r.runId === 'run-r4-unslotted-xhs')
  assert.equal(Boolean(unslottedWhileBackupIdle.resolvedByAccountRecovery), false, 'unslotted XHS run must NOT auto-resolve while xhs-backup is idle/unknown')

  const t10Iso = new Date(t8 + 6000).toISOString()
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: {
      default: { status: 'ok', slot: 'default', verifiedAt: t9Iso, checkedAt: t10Iso },
      'xhs-backup': { status: 'ok', slot: 'xhs-backup', verifiedAt: t10Iso, checkedAt: t10Iso },
    },
  }, t8 + 6000)
  monR4 = await opsMod.readOpsMonitor({ nowMs: t8 + 6100 })
  const unslottedAfterBothExplicitOk = monR4.runs.find(r => r.runId === 'run-r4-unslotted-xhs')
  assert.equal(Boolean(unslottedAfterBothExplicitOk.resolvedByAccountRecovery), true, 'unslotted XHS run must auto-resolve as soon as both slots are explicitly reported ok')

  // 5) P2 异常残缺分页 XML 防删索引：末页未闭合 ListBucketResult + 半个 Key，或含 IsTruncated=false 的残缺 XML，一律置为未完成并保留全部 1002 项旧索引
  const dbMod = await import('../db.mjs')
  const { createServer } = await import('node:http')
  const dataDir = process.env.WORKBENCH_DATA
  const map1002 = new Map()
  map1002.set('backups/db/workbench-2026-12-27.sqlite.gz', { size: 100, lastModified: '2026-12-27T10:00:00.000Z' })
  for (let i = 0; i < 1001; i++) {
    const stamp = String(1700000000000 + i)
    const hash = i.toString(16).padStart(64, 'b')
    map1002.set(`backups/skills/r4sk_${i}/${stamp}-${hash}.zip`, { size: 10, lastModified: '2026-12-27T10:00:00.000Z' })
  }
  let xmlFaultMode = 'none'
  const xmlSrv = createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    if (req.method === 'GET' && u.searchParams.get('list-type') === '2') {
      if (xmlFaultMode === 'malformed_false') {
        res.writeHead(200, { 'Content-Type': 'application/xml' })
        res.end('<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>backups/broken')
        return
      }
      const prefix = u.searchParams.get('prefix') || ''
      const cont = u.searchParams.get('continuation-token') || ''
      const all = [...map1002.entries()].filter(([k]) => k.startsWith(prefix)).sort((a, b) => a[0].localeCompare(b[0]))
      const pageSize = 500
      const start = cont ? Number(cont) : 0
      const slice = all.slice(start, start + pageSize)
      const next = start + slice.length
      const isTrunc = next < all.length
      if (xmlFaultMode === 'truncated_last_page' && !isTrunc && prefix.startsWith('backups/skills/')) {
        // 末页第 1001 项只返回半截未闭合 XML
        res.writeHead(200, { 'Content-Type': 'application/xml' })
        res.end('<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Contents><Key>backups/skills/half_cut')
        return
      }
      const xml = slice.map(([k, m]) => `<Contents><Key>${k}</Key><Size>${m.size}</Size><LastModified>${m.lastModified}</LastModified></Contents>`).join('')
      res.writeHead(200, { 'Content-Type': 'application/xml' })
      res.end(
        `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>${isTrunc ? 'true' : 'false'}</IsTruncated>` +
        (isTrunc ? `<NextContinuationToken>${next}</NextContinuationToken>` : '') +
        `${xml}</ListBucketResult>`
      )
      return
    }
    res.writeHead(404).end()
  })
  await new Promise(r => xmlSrv.listen(0, '127.0.0.1', r))
  const xmlUrl = `http://127.0.0.1:${xmlSrv.address().port}`

  try {
    for (const cat of ['db-backup', 'skill-backup']) {
      const rows = dbMod.listMediaObjects({ category: cat, status: 'active', customDir: dataDir })
      if (rows.length) dbMod.removeMediaObjects(rows.map(r => r.object_key), { hardDelete: true, customDir: dataDir })
    }
    process.env.VOLC_TOS_BUCKET = 'vf-r4-strict-xml'
    process.env.VOLC_TOS_ACCESS_KEY_ID = 'ak'
    process.env.VOLC_TOS_SECRET_ACCESS_KEY = 'sk'
    process.env.VOLC_TOS_PUBLIC_ENDPOINT = xmlUrl
    process.env.VOLC_TOS_INTERNAL_ENDPOINT = xmlUrl
    process.env.VOLC_TOS_FORCE_PATH_STYLE = '1'

    const okCal = await opsMod.calibrateTosDatabaseBackups(dataDir, { force: true })
    assert.equal(okCal.synced, true)
    opsMod.invalidateOpsInfraCache()
    let st = (await opsMod.readOpsMonitor()).storageStatus
    assert.equal(st.backupFiles, 1002)

    // 末页未闭合 ListBucketResult + 半个 Key -> synced=false，保留全部 1002 项索引，不得误删第 1001 个技能包
    xmlFaultMode = 'truncated_last_page'
    const truncCal = await opsMod.calibrateTosDatabaseBackups(dataDir, { force: true })
    assert.equal(truncCal.synced, false)
    opsMod.invalidateOpsInfraCache()
    st = (await opsMod.readOpsMonitor()).storageStatus
    assert.equal(st.backupState, 'unknown')
    assert.equal(st.backupFiles, 1002, '1001st skill backup must NOT be deleted on truncated final XML page')

    // 双列表均返回含 IsTruncated=false 的残缺 XML -> synced=false，1002 项索引完整保留，绝不降至 0
    xmlFaultMode = 'malformed_false'
    const malCal = await opsMod.calibrateTosDatabaseBackups(dataDir, { force: true })
    assert.equal(malCal.synced, false)
    opsMod.invalidateOpsInfraCache()
    st = (await opsMod.readOpsMonitor()).storageStatus
    assert.equal(st.backupState, 'unknown')
    assert.equal(st.backupFiles, 1002, 'all 1002 indexed backups must remain intact when XML with IsTruncated=false is malformed')
  } finally {
    delete process.env.VOLC_TOS_BUCKET
    delete process.env.VOLC_TOS_ACCESS_KEY_ID
    delete process.env.VOLC_TOS_SECRET_ACCESS_KEY
    delete process.env.VOLC_TOS_PUBLIC_ENDPOINT
    delete process.env.VOLC_TOS_INTERNAL_ENDPOINT
    delete process.env.VOLC_TOS_FORCE_PATH_STYLE
    opsMod.invalidateOpsInfraCache()
    xmlSrv.closeAllConnections?.()
    await new Promise(r => xmlSrv.close(r))
  }
})

test('Round-5 Astra 5 项组合边界全量回归：内外层请求号冲突拒解锁、自动恢复黄灯经未知态拒旧红、缺报槽位延后待双显式 ok 消红、映射冲突回退写入前旧真名与残缺 XML 属性防清空索引', async () => {
  const actor = { id: 'usr-r5-admin', name: '黄白', email: 'admin@vf-round2.test', role: 'admin' }
  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const claimCmdById = async (cmdId, nowMs) => {
    for (let i = 0; i < 16; i++) {
      const polled = await opsMod.pollWorkerCommands({ workerId: 'macmini', waitMs: 0 }, { nowMs })
      const cmd = polled.commands?.[0]
      if (!cmd) break
      if (cmd.id === cmdId) return cmd
      await opsMod.reportWorkerCommand({ commandId: cmd.id, claimId: cmd.claimId, status: 'succeeded' }, nowMs)
    }
    throw new Error(`failed to claim ${cmdId}`)
  }

  // 1) P1 内层账号对象 resetRequestId === boundResetRequestId 但顶层 resetRequestId 为其他冲突号 -> 抖音与小红书均必须拒绝解锁
  const t0 = Date.now() + 60_000_000
  const t0Iso = new Date(t0).toISOString()
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: { status: 'blocked', slot: 'default', accountName: '抖音甲', blockedAt: t0Iso, reason: '需验证' },
    xhsAccounts: {
      default: { status: 'blocked', slot: 'default', accountName: '默认甲', blockedAt: t0Iso, keyword: 'AI' },
      'xhs-backup': { status: 'ok', slot: 'xhs-backup', accountName: '备用乙', verifiedAt: t0Iso, checkedAt: t0Iso },
    },
  }, t0)
  await opsMod.manageWorkerQueue({ operation: 'resetPlatformAccount', platform: 'douyin', slot: 'default' }, actor, t0 + 1000)
  await opsMod.manageWorkerQueue({ operation: 'resetXhsSlot', slot: 'default' }, actor, t0 + 1000)
  const resetPolled = await opsMod.pollWorkerCommands({ workerId: 'macmini', waitMs: 0 }, { nowMs: t0 + 1100 })
  const dyResetId = (resetPolled.accountResets || []).find(r => r.platform === 'douyin' && r.slot === 'default')?.requestId
  const xhsResetId = (resetPolled.accountResets || []).find(r => r.platform === 'xiaohongshu' && r.slot === 'default')?.requestId
  assert.ok(dyResetId && xhsResetId)
  let monR5 = await opsMod.readOpsMonitor({ nowMs: t0 + 1100 })

  const capDy1 = await opsMod.sendWorkerCommand({ command: 'capture_login_qr', platform: 'douyin', slot: 'default', qrSessionId: 'qrs-r5-dy-req' }, actor, t0 + 2000)
  const clmCapDy1 = await claimCmdById(capDy1.command.id, t0 + 2100)
  await opsMod.reportWorkerCommand({ commandId: clmCapDy1.id, claimId: clmCapDy1.claimId, status: 'succeeded', qrImageDataUrl: tinyPng }, t0 + 2200)
  const verDy1 = await opsMod.sendWorkerCommand({ command: 'verify_login', platform: 'douyin', slot: 'default', qrSessionId: 'qrs-r5-dy-req', captureCommandId: clmCapDy1.id }, actor, t0 + 2500)
  const clmVerDy1 = await claimCmdById(verDy1.command.id, t0 + 2600)
  const freshVerIso = new Date(t0 + 3000).toISOString()
  const repDyConflict = await opsMod.reportWorkerCommand({
    commandId: clmVerDy1.id,
    claimId: clmVerDy1.claimId,
    status: 'succeeded',
    verified: true,
    verifiedPlatform: 'douyin',
    verifiedSlot: 'default',
    captureCommandId: clmCapDy1.id,
    finalUrl: 'https://www.douyin.com/',
    verifiedAt: freshVerIso,
    resetRequestId: 'rst-top-conflict',
    douyinAccount: { status: 'ok', slot: 'default', resetRequestId: dyResetId, verifiedAt: freshVerIso, checkedAt: freshVerIso },
  }, t0 + 3000)
  assert.equal(repDyConflict.command.verified, false, 'conflicting top-level resetRequestId must reject douyin verify_login')

  const capXhs1 = await opsMod.sendWorkerCommand({ command: 'capture_login_qr', platform: 'xiaohongshu', slot: 'default', qrSessionId: 'qrs-r5-xhs-req' }, actor, t0 + 2000)
  const clmCapXhs1 = await claimCmdById(capXhs1.command.id, t0 + 2150)
  await opsMod.reportWorkerCommand({ commandId: clmCapXhs1.id, claimId: clmCapXhs1.claimId, status: 'succeeded', qrImageDataUrl: tinyPng }, t0 + 2250)
  const verXhs1 = await opsMod.sendWorkerCommand({ command: 'verify_login', platform: 'xiaohongshu', slot: 'default', qrSessionId: 'qrs-r5-xhs-req', captureCommandId: clmCapXhs1.id }, actor, t0 + 2500)
  const clmVerXhs1 = await claimCmdById(verXhs1.command.id, t0 + 2650)
  const repXhsConflict = await opsMod.reportWorkerCommand({
    commandId: clmVerXhs1.id,
    claimId: clmVerXhs1.claimId,
    status: 'succeeded',
    verified: true,
    verifiedPlatform: 'xiaohongshu',
    verifiedSlot: 'default',
    captureCommandId: clmCapXhs1.id,
    finalUrl: 'https://www.xiaohongshu.com/explore',
    verifiedAt: freshVerIso,
    resetRequestId: 'rst-top-conflict',
    xhsAccounts: { default: { status: 'ok', slot: 'default', resetRequestId: xhsResetId, verifiedAt: freshVerIso, lastSuccessAt: freshVerIso } },
  }, t0 + 3050)
  assert.equal(repXhsConflict.command.verified, false, 'conflicting top-level resetRequestId must reject xiaohongshu verify_login')
  monR5 = await opsMod.readOpsMonitor({ nowMs: t0 + 3100 })
  assert.equal(monR5.worker.douyinAccount.pendingVerification, true)
  assert.equal(monR5.xhsAccountsAlert.slots.find(s => s.slot === 'default').pendingVerification, true)

  // 2) P1 自动恢复黄灯经读库失败未知态（idle）后重放 t0 旧红灯，抖音与小红书均严禁倒灌回 blocked
  const tAuto0 = t0 + 10_000
  const tAuto0Iso = new Date(tAuto0).toISOString()
  const tAuto1Iso = new Date(tAuto0 + 2000).toISOString()
  const tAuto2Iso = new Date(tAuto0 + 4000).toISOString()
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: { status: 'blocked', slot: 'default', accountName: '抖音甲', blockedAt: tAuto0Iso, verifyFailedAt: new Date(t0 + 9000).toISOString(), reason: '拦截' },
    xhsAccounts: {
      default: { status: 'blocked', slot: 'default', accountName: '默认甲', blockedAt: tAuto0Iso, verifyFailedAt: new Date(t0 + 9000).toISOString(), keyword: 'AI' },
    },
  }, tAuto0)
  monR5 = await opsMod.readOpsMonitor({ nowMs: tAuto0 + 100 })
  const dyActiveBlockIso = monR5.douyinAccountAlert.blockedAt
  const xhsActiveBlockIso = monR5.xhsAccountsAlert.slots.find(s => s.slot === 'default').blockedAt
  assert.ok(dyActiveBlockIso && xhsActiveBlockIso)
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: {
      status: 'ok',
      slot: 'default',
      autoRecovered: true,
      verifiedAt: tAuto1Iso,
      recoveredAt: tAuto1Iso,
      recoveredFromBlockedAt: dyActiveBlockIso,
      checkedAt: tAuto1Iso,
    },
    xhsAccounts: {
      default: {
        status: 'ok',
        slot: 'default',
        autoRecovered: true,
        verifiedAt: tAuto1Iso,
        recoveredAt: tAuto1Iso,
        recoveredFromBlockedAt: xhsActiveBlockIso,
        checkedAt: tAuto1Iso,
      },
    },
  }, tAuto0 + 2000)
  monR5 = await opsMod.readOpsMonitor({ nowMs: tAuto0 + 2100 })
  assert.equal(monR5.douyinAccountAlert.lamp, 'yellow')
  assert.equal(monR5.xhsAccountsAlert.slots.find(s => s.slot === 'default').lamp, 'yellow')

  // t2 读库失败 idle -> t3 重放该次故障旧红灯（及早于恢复时间的旧红灯） -> 均不得变 blocked
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: { status: 'idle', slot: 'default', readError: true, probeUnknown: true, checkedAt: tAuto2Iso },
    xhsAccounts: { default: { status: 'idle', slot: 'default', readError: true, probeUnknown: true, checkedAt: tAuto2Iso } },
  }, tAuto0 + 4000)
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: { status: 'blocked', slot: 'default', blockedAt: dyActiveBlockIso, reason: '旧红重放' },
    xhsAccounts: { default: { status: 'blocked', slot: 'default', blockedAt: xhsActiveBlockIso, keyword: '旧红重放' } },
  }, tAuto0 + 5000)
  monR5 = await opsMod.readOpsMonitor({ nowMs: tAuto0 + 5100 })
  assert.notEqual(monR5.douyinAccountAlert.status, 'blocked', 'auto-recovered Douyin after read-unknown idle must reject stale red')
  assert.notEqual(monR5.xhsAccountsAlert.slots.find(s => s.slot === 'default').status, 'blocked', 'auto-recovered XHS after read-unknown idle must reject stale red')

  // 3) P1 缺报槽位不视为本轮显式健康：默认红、备用此前 ok，有 1 条无槽纯登录受阻记录 -> 仅上报默认恢复（缺报备用）时严禁立即消红；后续首次双槽同时显式报 ok 时立即自动消红
  const tMiss = t0 + 20_000
  const tMissIso = new Date(tMiss).toISOString()
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: {
      default: { status: 'blocked', slot: 'default', accountName: '默认甲', blockedAt: tMissIso, keyword: 'AI' },
      'xhs-backup': { status: 'ok', slot: 'xhs-backup', accountName: '备用乙', verifiedAt: tMissIso, checkedAt: tMissIso },
    },
  }, tMiss)
  await opsMod.reportJobRun({
    runId: 'run-r5-omitted-backup-xhs',
    triggerSource: 'manual',
    status: 'blocked',
    startedAt: new Date(tMiss + 100).toISOString(),
    finishedAt: new Date(tMiss + 300).toISOString(),
    errorSummary: '小红书登录验证拦截',
    platformResults: [{ platform: 'xiaohongshu', keyword: 'AI', status: 'blocked', error: '触发登录或安全验证' }],
  })
  const tMissRecIso = new Date(tMiss + 2000).toISOString()
  // 本轮仅上报 default 恢复，完全省略 xhs-backup
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: {
      default: { status: 'ok', slot: 'default', verifiedAt: tMissRecIso, checkedAt: tMissRecIso },
    },
  }, tMiss + 2000)
  monR5 = await opsMod.readOpsMonitor({ nowMs: tMiss + 2100 })
  assert.equal(
    Boolean(monR5.runs.find(r => r.runId === 'run-r5-omitted-backup-xhs')?.resolvedByAccountRecovery),
    false,
    'omitted backup slot must NOT be treated as explicitly healthy in current packet for unslotted run auto-resolve',
  )
  // 下一轮双槽同时显式报 ok -> 保留的故障恢复窗口被重评并自动消红
  const tBothExplicitIso = new Date(tMiss + 4000).toISOString()
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: {
      default: { status: 'ok', slot: 'default', verifiedAt: tMissRecIso, checkedAt: tBothExplicitIso },
      'xhs-backup': { status: 'ok', slot: 'xhs-backup', verifiedAt: tBothExplicitIso, checkedAt: tBothExplicitIso },
    },
  }, tMiss + 4000)
  monR5 = await opsMod.readOpsMonitor({ nowMs: tMiss + 4100 })
  assert.equal(
    Boolean(monR5.runs.find(r => r.runId === 'run-r5-omitted-backup-xhs')?.resolvedByAccountRecovery),
    true,
    'unslotted run must auto-resolve once both XHS slots are explicitly reported ok together',
  )

  // 4) P1 昵称冲突严禁被后续写入覆盖：
  // 4a) 小红书默认甲 verify_login 顶层 verifiedSlot=default、verifiedAccountSlot=xhs-backup、verifiedAccountName=备用乙，内层默认槽 accountName=备用乙 -> 必须保留「默认甲」
  const tNick = t0 + 30_000
  const tNickIso = new Date(tNick).toISOString()
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: { status: 'ok', slot: 'default', accountName: '抖音默认甲', verifiedAt: tNickIso, checkedAt: tNickIso },
    xhsAccounts: {
      default: { status: 'ok', slot: 'default', accountName: '默认甲', verifiedAt: tNickIso, checkedAt: tNickIso },
    },
  }, tNick)

  const capXhsNick = await opsMod.sendWorkerCommand({ command: 'capture_login_qr', platform: 'xiaohongshu', slot: 'default', qrSessionId: 'qrs-r5-xhs-nick' }, actor, tNick + 1000)
  const clmCapXhsNick = await claimCmdById(capXhsNick.command.id, tNick + 1100)
  await opsMod.reportWorkerCommand({ commandId: clmCapXhsNick.id, claimId: clmCapXhsNick.claimId, status: 'succeeded', qrImageDataUrl: tinyPng }, tNick + 1200)
  const verXhsNick = await opsMod.sendWorkerCommand({ command: 'verify_login', platform: 'xiaohongshu', slot: 'default', qrSessionId: 'qrs-r5-xhs-nick', captureCommandId: clmCapXhsNick.id }, actor, tNick + 1500)
  const clmVerXhsNick = await claimCmdById(verXhsNick.command.id, tNick + 1600)
  const tNickVerIso = new Date(tNick + 2000).toISOString()
  await opsMod.reportWorkerCommand({
    commandId: clmVerXhsNick.id,
    claimId: clmVerXhsNick.claimId,
    status: 'succeeded',
    verified: true,
    verifiedPlatform: 'xiaohongshu',
    verifiedSlot: 'default',
    verifiedAccountSlot: 'xhs-backup',
    verifiedAccountName: '备用乙',
    captureCommandId: clmCapXhsNick.id,
    finalUrl: 'https://www.xiaohongshu.com/explore',
    verifiedAt: tNickVerIso,
    xhsAccounts: {
      default: { status: 'ok', slot: 'default', accountName: '备用乙', verifiedAt: tNickVerIso, lastSuccessAt: tNickVerIso },
    },
  }, tNick + 2000)
  monR5 = await opsMod.readOpsMonitor({ nowMs: tNick + 2100 })
  assert.equal(monR5.xhsAccountsAlert.slots.find(s => s.slot === 'default').accountName, '默认甲', 'XHS default nickname must roll back to trusted pre-write 默认甲 on verifiedAccountSlot conflict')

  // 4b) 抖音默认甲心跳与核验内层 accountNameSlot 或 verifiedAccountSlot 指向备用、accountNamesBySlot.default='备用乙' -> 均严禁覆盖「抖音默认甲」
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: {
      status: 'ok',
      slot: 'default',
      accountNameSlot: 'xhs-backup',
      accountNamesBySlot: { default: '备用乙' },
      checkedAt: new Date(tNick + 2500).toISOString(),
    },
  }, tNick + 2500)
  monR5 = await opsMod.readOpsMonitor({ nowMs: tNick + 2550 })
  assert.equal(monR5.douyinAccountAlert.accountName, '抖音默认甲', 'Douyin heartbeat with conflicting accountNameSlot must NOT commit accountNamesBySlot.default')

  const capDyNick = await opsMod.sendWorkerCommand({ command: 'capture_login_qr', platform: 'douyin', slot: 'default', qrSessionId: 'qrs-r5-dy-nick' }, actor, tNick + 3000)
  const clmCapDyNick = await claimCmdById(capDyNick.command.id, tNick + 3100)
  await opsMod.reportWorkerCommand({ commandId: clmCapDyNick.id, claimId: clmCapDyNick.claimId, status: 'succeeded', qrImageDataUrl: tinyPng }, tNick + 3200)
  const verDyNick = await opsMod.sendWorkerCommand({ command: 'verify_login', platform: 'douyin', slot: 'default', qrSessionId: 'qrs-r5-dy-nick', captureCommandId: clmCapDyNick.id }, actor, tNick + 3500)
  const clmVerDyNick = await claimCmdById(verDyNick.command.id, tNick + 3600)
  const tDyVerIso = new Date(tNick + 4000).toISOString()
  await opsMod.reportWorkerCommand({
    commandId: clmVerDyNick.id,
    claimId: clmVerDyNick.claimId,
    status: 'succeeded',
    verified: true,
    verifiedPlatform: 'douyin',
    verifiedSlot: 'default',
    captureCommandId: clmCapDyNick.id,
    finalUrl: 'https://www.douyin.com/',
    verifiedAt: tDyVerIso,
    douyinAccount: {
      status: 'ok',
      slot: 'default',
      verifiedAccountSlot: 'xhs-backup',
      accountNamesBySlot: { default: '备用乙' },
      verifiedAt: tDyVerIso,
      checkedAt: tDyVerIso,
    },
  }, tNick + 4000)
  monR5 = await opsMod.readOpsMonitor({ nowMs: tNick + 4100 })
  assert.equal(monR5.douyinAccountAlert.accountName, '抖音默认甲', 'Douyin verify_login with conflicting verifiedAccountSlot must NOT commit accountNamesBySlot.default')

  // 5) P2 残缺 XML 属性（xmlns="unfinished> + KeyCount=0 + IsTruncated=false）必须判 valid=false，校准置为 unknown 并保留全部 1002 项本地备份索引
  const volcMod = await import('../volc-tos.mjs')
  const brokenAttrParsed = volcMod.parseStrictListBucketXml('<ListBucketResult xmlns="unfinished><IsTruncated>false</IsTruncated><KeyCount>0</KeyCount></ListBucketResult>')
  assert.equal(brokenAttrParsed.valid, false, 'unclosed XML attribute quote must fail parseStrictListBucketXml')

  const dbMod = await import('../db.mjs')
  const { createServer } = await import('node:http')
  const dataDir = process.env.WORKBENCH_DATA
  const map1002 = new Map()
  map1002.set('backups/db/workbench-2026-12-27.sqlite.gz', { size: 100, lastModified: '2026-12-27T10:00:00.000Z' })
  for (let i = 0; i < 1001; i++) {
    const stamp = String(1700000000000 + i)
    const hash = i.toString(16).padStart(64, 'c')
    map1002.set(`backups/skills/r5sk_${i}/${stamp}-${hash}.zip`, { size: 10, lastModified: '2026-12-27T10:00:00.000Z' })
  }
  let returnBrokenAttrXml = false
  const attrSrv = createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    if (req.method === 'GET' && u.searchParams.get('list-type') === '2') {
      if (returnBrokenAttrXml) {
        res.writeHead(200, { 'Content-Type': 'application/xml' })
        res.end('<ListBucketResult xmlns="unfinished><IsTruncated>false</IsTruncated><KeyCount>0</KeyCount></ListBucketResult>')
        return
      }
      const prefix = u.searchParams.get('prefix') || ''
      const cont = u.searchParams.get('continuation-token') || ''
      const all = [...map1002.entries()].filter(([k]) => k.startsWith(prefix)).sort((a, b) => a[0].localeCompare(b[0]))
      const pageSize = 550
      const start = cont ? Number(cont) : 0
      const slice = all.slice(start, start + pageSize)
      const next = start + slice.length
      const isTrunc = next < all.length
      const xml = slice.map(([k, m]) => `<Contents><Key>${k}</Key><Size>${m.size}</Size><LastModified>${m.lastModified}</LastModified></Contents>`).join('')
      res.writeHead(200, { 'Content-Type': 'application/xml' })
      res.end(
        `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>${isTrunc ? 'true' : 'false'}</IsTruncated><KeyCount>${slice.length}</KeyCount>` +
        (isTrunc ? `<NextContinuationToken>${next}</NextContinuationToken>` : '') +
        `${xml}</ListBucketResult>`
      )
      return
    }
    res.writeHead(404).end()
  })
  await new Promise(r => attrSrv.listen(0, '127.0.0.1', r))
  const attrUrl = `http://127.0.0.1:${attrSrv.address().port}`

  try {
    for (const cat of ['db-backup', 'skill-backup']) {
      const rows = dbMod.listMediaObjects({ category: cat, status: 'active', customDir: dataDir })
      if (rows.length) dbMod.removeMediaObjects(rows.map(r => r.object_key), { hardDelete: true, customDir: dataDir })
    }
    process.env.VOLC_TOS_BUCKET = 'vf-r5-attr-xml'
    process.env.VOLC_TOS_ACCESS_KEY_ID = 'ak'
    process.env.VOLC_TOS_SECRET_ACCESS_KEY = 'sk'
    process.env.VOLC_TOS_PUBLIC_ENDPOINT = attrUrl
    process.env.VOLC_TOS_INTERNAL_ENDPOINT = attrUrl
    process.env.VOLC_TOS_FORCE_PATH_STYLE = '1'

    const okCal = await opsMod.calibrateTosDatabaseBackups(dataDir, { force: true })
    assert.equal(okCal.synced, true)
    opsMod.invalidateOpsInfraCache()
    assert.equal((await opsMod.readOpsMonitor()).storageStatus.backupFiles, 1002)

    returnBrokenAttrXml = true
    const badAttrCal = await opsMod.calibrateTosDatabaseBackups(dataDir, { force: true })
    assert.equal(badAttrCal.synced, false)
    opsMod.invalidateOpsInfraCache()
    const badSt = (await opsMod.readOpsMonitor()).storageStatus
    assert.equal(badSt.backupState, 'unknown')
    assert.equal(badSt.backupFiles, 1002, 'malformed XML attribute page must preserve all 1002 indexed backups')
  } finally {
    delete process.env.VOLC_TOS_BUCKET
    delete process.env.VOLC_TOS_ACCESS_KEY_ID
    delete process.env.VOLC_TOS_SECRET_ACCESS_KEY
    delete process.env.VOLC_TOS_PUBLIC_ENDPOINT
    delete process.env.VOLC_TOS_INTERNAL_ENDPOINT
    delete process.env.VOLC_TOS_FORCE_PATH_STYLE
    opsMod.invalidateOpsInfraCache()
    attrSrv.closeAllConnections?.()
    await new Promise(r => attrSrv.close(r))
  }
})

test('Round-6 Astra 4 项组合边界全量回归：冲突/拒绝回执保护自动恢复黄灯、重复同槽或跨平台伪报不消无槽告警、仅映射时内外层逐槽校验与 XML 数字字符引用解码及非法码点拦截', async () => {
  const actor = { id: 'usr-r6-admin', name: '黄白', email: 'admin@vf-round2.test', role: 'admin' }
  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const claimCmdById = async (cmdId, nowMs) => {
    for (let i = 0; i < 16; i++) {
      const polled = await opsMod.pollWorkerCommands({ workerId: 'macmini', waitMs: 0 }, { nowMs })
      const cmd = polled.commands?.[0]
      if (!cmd) break
      if (cmd.id === cmdId) return cmd
      await opsMod.reportWorkerCommand({ commandId: cmd.id, claimId: cmd.claimId, status: 'succeeded' }, nowMs)
    }
    throw new Error(`failed to claim ${cmdId}`)
  }

  // 1) P1 抖音与小红书先红后自动恢复黄灯，再收到 verify_login / capture_login_qr / open_platform 的内外层 resetRequestId 冲突回执（带更新的 verifiedAt） -> 三种回执均严禁将黄灯洗绿！
  const t0 = Date.now() + 90_000_000
  const blkIso = new Date(t0).toISOString()
  const recIso = new Date(t0 + 2000).toISOString()
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: { status: 'blocked', slot: 'default', accountName: '抖音甲', blockedAt: blkIso, reason: '需验证' },
    xhsAccounts: {
      default: { status: 'blocked', slot: 'default', accountName: '默认甲', blockedAt: blkIso, keyword: 'AI' },
      'xhs-backup': { status: 'ok', slot: 'xhs-backup', accountName: '备用乙', verifiedAt: blkIso, checkedAt: blkIso },
    },
  }, t0)
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: { status: 'ok', slot: 'default', autoRecovered: true, verifiedAt: recIso, recoveredAt: recIso, recoveredFromBlockedAt: blkIso, checkedAt: recIso },
    xhsAccounts: {
      default: { status: 'ok', slot: 'default', autoRecovered: true, verifiedAt: recIso, recoveredAt: recIso, recoveredFromBlockedAt: blkIso, checkedAt: recIso },
    },
  }, t0 + 2000)

  let monR6 = await opsMod.readOpsMonitor({ nowMs: t0 + 2100 })
  assert.equal(monR6.douyinAccountAlert.lamp, 'yellow')
  assert.equal(monR6.xhsAccountsAlert.slots.find(s => s.slot === 'default').lamp, 'yellow')

  for (const [idx, plat] of ['douyin', 'xiaohongshu'].entries()) {
    const baseMs = t0 + 5000 + idx * 5000
    const newerVerIso = new Date(baseMs + 2500).toISOString()
    const summaryField = plat === 'xiaohongshu'
      ? { xhsAccounts: { default: { status: 'ok', slot: 'default', resetRequestId: 'req-inner', verifiedAt: newerVerIso, lastSuccessAt: newerVerIso, checkedAt: newerVerIso } } }
      : { douyinAccount: { status: 'ok', slot: 'default', resetRequestId: 'req-inner', verifiedAt: newerVerIso, checkedAt: newerVerIso } }
    const url = plat === 'xiaohongshu' ? 'https://www.xiaohongshu.com/explore' : 'https://www.douyin.com/'

    // (a) verify_login 冲突回执
    const capA = await opsMod.sendWorkerCommand({ command: 'capture_login_qr', platform: plat, slot: 'default', qrSessionId: `qrs-r6-${plat}-a` }, actor, baseMs)
    const clmCapA = await claimCmdById(capA.command.id, baseMs + 50)
    await opsMod.reportWorkerCommand({ commandId: clmCapA.id, claimId: clmCapA.claimId, status: 'succeeded', qrImageDataUrl: tinyPng }, baseMs + 100)
    const verA = await opsMod.sendWorkerCommand({ command: 'verify_login', platform: plat, slot: 'default', qrSessionId: `qrs-r6-${plat}-a`, captureCommandId: clmCapA.id }, actor, baseMs + 200)
    const clmVerA = await claimCmdById(verA.command.id, baseMs + 250)
    const repVerA = await opsMod.reportWorkerCommand({
      commandId: clmVerA.id,
      claimId: clmVerA.claimId,
      status: 'succeeded',
      verified: true,
      verifiedPlatform: plat,
      verifiedSlot: 'default',
      captureCommandId: clmCapA.id,
      finalUrl: url,
      verifiedAt: newerVerIso,
      resetRequestId: 'req-outer',
      ...summaryField,
    }, baseMs + 300)
    assert.equal(repVerA.command.verified, false)

    // (b) capture_login_qr 冲突回执
    const capB = await opsMod.sendWorkerCommand({ command: 'capture_login_qr', platform: plat, slot: 'default', qrSessionId: `qrs-r6-${plat}-b` }, actor, baseMs + 500)
    const clmCapB = await claimCmdById(capB.command.id, baseMs + 550)
    const repCapB = await opsMod.reportWorkerCommand({
      commandId: clmCapB.id,
      claimId: clmCapB.claimId,
      status: 'succeeded',
      alreadyLoggedIn: true,
      finalUrl: url,
      verifiedAt: newerVerIso,
      resetRequestId: 'req-outer',
      ...summaryField,
    }, baseMs + 600)
    assert.equal(repCapB.command.status, 'failed')

    // (c) open_platform 冲突回执
    const opnC = await opsMod.sendWorkerCommand({ command: 'open_platform', platform: plat, slot: 'default' }, actor, baseMs + 900)
    const clmOpnC = await claimCmdById(opnC.command.id, baseMs + 950)
    const repOpnC = await opsMod.reportWorkerCommand({
      commandId: clmOpnC.id,
      claimId: clmOpnC.claimId,
      status: 'succeeded',
      alreadyLoggedIn: true,
      finalUrl: url,
      verifiedAt: newerVerIso,
      resetRequestId: 'req-outer',
      ...summaryField,
    }, baseMs + 1000)
    assert.notEqual(repOpnC.command.alreadyLoggedIn, true)

    monR6 = await opsMod.readOpsMonitor({ nowMs: baseMs + 1100 })
    if (plat === 'douyin') {
      assert.equal(monR6.douyinAccountAlert.lamp, 'yellow', 'Douyin yellow lamp must remain yellow after all 3 conflicted receipts')
    } else {
      assert.equal(monR6.xhsAccountsAlert.slots.find(s => s.slot === 'default').lamp, 'yellow', 'XHS yellow lamp must remain yellow after all 3 conflicted receipts')
    }
  }

  // 2) P1 默认槽红、备用槽 idle，登记无槽纯登录受阻记录；随后 default 恢复，但 xhs-backup 键下给 slot=default 或 platform=douyin -> 备用槽保持 idle 且无槽记录严禁消红
  const tDup = t0 + 25_000
  const tDupIso = new Date(tDup).toISOString()
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: {
      default: { status: 'blocked', slot: 'default', blockedAt: tDupIso, keyword: 'AI' },
      'xhs-backup': { status: 'idle', slot: 'xhs-backup', readError: true, probeUnknown: true, checkedAt: tDupIso },
    },
  }, tDup)
  await opsMod.reportJobRun({
    runId: 'run-r6-spoofed-backup-xhs',
    triggerSource: 'manual',
    status: 'blocked',
    startedAt: new Date(tDup + 100).toISOString(),
    finishedAt: new Date(tDup + 300).toISOString(),
    errorSummary: '小红书登录验证拦截',
    platformResults: [{ platform: 'xiaohongshu', keyword: 'AI', status: 'blocked', error: '触发登录验证' }],
  })
  const tDupRecIso = new Date(tDup + 2000).toISOString()
  // (a) xhs-backup 键下给 slot: 'default'
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: {
      default: { status: 'ok', slot: 'default', verifiedAt: tDupRecIso, checkedAt: tDupRecIso },
      'xhs-backup': { status: 'ok', slot: 'default', verifiedAt: tDupRecIso, checkedAt: tDupRecIso },
    },
  }, tDup + 2000)
  monR6 = await opsMod.readOpsMonitor({ nowMs: tDup + 2100 })
  assert.equal(monR6.xhsAccountsAlert.slots.find(s => s.slot === 'xhs-backup').status, 'idle', 'xhs-backup with inner slot=default must stay idle')
  assert.equal(Boolean(monR6.runs.find(r => r.runId === 'run-r6-spoofed-backup-xhs')?.resolvedByAccountRecovery), false)

  // (b) xhs-backup 键下给 platform: 'douyin'
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: {
      default: { status: 'ok', slot: 'default', verifiedAt: tDupRecIso, checkedAt: new Date(tDup + 3000).toISOString() },
      'xhs-backup': { status: 'ok', slot: 'xhs-backup', platform: 'douyin', verifiedAt: new Date(tDup + 3000).toISOString(), checkedAt: new Date(tDup + 3000).toISOString() },
    },
  }, tDup + 3000)
  monR6 = await opsMod.readOpsMonitor({ nowMs: tDup + 3100 })
  assert.equal(monR6.xhsAccountsAlert.slots.find(s => s.slot === 'xhs-backup').status, 'idle', 'xhs-backup with platform=douyin must stay idle')
  assert.equal(Boolean(monR6.runs.find(r => r.runId === 'run-r6-spoofed-backup-xhs')?.resolvedByAccountRecovery), false)

  // 3) P1 仅有 accountNamesBySlot 映射（省略 accountName 与 verifiedAccountName）且内外层重叠键不一致时，整批保留写入前旧真名
  const tMap = t0 + 40_000
  const tMapIso = new Date(tMap).toISOString()
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: { status: 'ok', slot: 'default', accountName: '默认甲', verifiedAt: tMapIso, checkedAt: tMapIso },
  }, tMap)
  const capMap = await opsMod.sendWorkerCommand({ command: 'capture_login_qr', platform: 'douyin', slot: 'default', qrSessionId: 'qrs-r6-map-only' }, actor, tMap + 1000)
  const clmCapMap = await claimCmdById(capMap.command.id, tMap + 1050)
  await opsMod.reportWorkerCommand({ commandId: clmCapMap.id, claimId: clmCapMap.claimId, status: 'succeeded', qrImageDataUrl: tinyPng }, tMap + 1100)
  const verMap = await opsMod.sendWorkerCommand({ command: 'verify_login', platform: 'douyin', slot: 'default', qrSessionId: 'qrs-r6-map-only', captureCommandId: clmCapMap.id }, actor, tMap + 1200)
  const clmVerMap = await claimCmdById(verMap.command.id, tMap + 1250)
  const tMapVerIso = new Date(tMap + 1500).toISOString()
  const repMap = await opsMod.reportWorkerCommand({
    commandId: clmVerMap.id,
    claimId: clmVerMap.claimId,
    status: 'succeeded',
    verified: true,
    verifiedPlatform: 'douyin',
    verifiedSlot: 'default',
    captureCommandId: clmCapMap.id,
    finalUrl: 'https://www.douyin.com/',
    verifiedAt: tMapVerIso,
    accountNamesBySlot: { default: '默认甲' },
    douyinAccount: {
      status: 'ok',
      slot: 'default',
      accountNamesBySlot: { default: '备用乙' },
      verifiedAt: tMapVerIso,
      checkedAt: tMapVerIso,
    },
  }, tMap + 1500)
  assert.equal(repMap.command.verified, true)
  monR6 = await opsMod.readOpsMonitor({ nowMs: tMap + 1600 })
  assert.equal(monR6.douyinAccountAlert.accountName, '默认甲', 'conflicting outer vs inner accountNamesBySlot must preserve 默认甲')

  // 4) P2 XML 数字字符引用：合法 &#47; / &#x2F; 正常解码保留全部 1002 项；非法 &#0; / &#xD800; / &#x110000; 拒绝并转 unknown 保留全部 1002 项索引
  const volcMod = await import('../volc-tos.mjs')
  assert.equal(
    volcMod.parseStrictListBucketXml('<ListBucketResult a="&#0;"><IsTruncated>false</IsTruncated><KeyCount>0</KeyCount></ListBucketResult>').valid,
    false,
    '&#0; illegal XML 1.0 character reference must be rejected',
  )
  assert.equal(
    volcMod.parseStrictListBucketXml('<ListBucketResult a="&#xD800;"><IsTruncated>false</IsTruncated><KeyCount>0</KeyCount></ListBucketResult>').valid,
    false,
    'surrogate character reference must be rejected',
  )

  const dbMod = await import('../db.mjs')
  const { createServer } = await import('node:http')
  const dataDir = process.env.WORKBENCH_DATA
  const map1002 = new Map()
  map1002.set('backups/db/workbench-2026-12-27.sqlite.gz', { size: 100, lastModified: '2026-12-27T10:00:00.000Z' })
  for (let i = 0; i < 1001; i++) {
    const stamp = String(1700000000000 + i)
    const hash = i.toString(16).padStart(64, 'd')
    map1002.set(`backups/skills/r6sk_${i}/${stamp}-${hash}.zip`, { size: 10, lastModified: '2026-12-27T10:00:00.000Z' })
  }
  let xmlEntityMode = 'encoded_slash'
  const entSrv = createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    if (req.method === 'GET' && u.searchParams.get('list-type') === '2') {
      if (xmlEntityMode === 'illegal_nul_ref') {
        res.writeHead(200, { 'Content-Type': 'application/xml' })
        res.end('<ListBucketResult a="&#0;"><IsTruncated>false</IsTruncated><KeyCount>0</KeyCount></ListBucketResult>')
        return
      }
      const prefix = u.searchParams.get('prefix') || ''
      const cont = u.searchParams.get('continuation-token') || ''
      const all = [...map1002.entries()].filter(([k]) => k.startsWith(prefix)).sort((a, b) => a[0].localeCompare(b[0]))
      const pageSize = 550
      const start = cont ? Number(cont) : 0
      const slice = all.slice(start, start + pageSize)
      const next = start + slice.length
      const isTrunc = next < all.length
      const xml = slice.map(([k, m], idx) => {
        const encodedKey = xmlEntityMode === 'encoded_slash'
          ? k.replace(/\//g, idx % 2 === 0 ? '&#47;' : '&#x2F;')
          : k
        return `<Contents><Key>${encodedKey}</Key><Size>${m.size}</Size><LastModified>${m.lastModified}</LastModified></Contents>`
      }).join('')
      res.writeHead(200, { 'Content-Type': 'application/xml' })
      res.end(
        `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>${isTrunc ? 'true' : 'false'}</IsTruncated><KeyCount>${slice.length}</KeyCount>` +
        (isTrunc ? `<NextContinuationToken>${next}</NextContinuationToken>` : '') +
        `${xml}</ListBucketResult>`
      )
      return
    }
    res.writeHead(404).end()
  })
  await new Promise(r => entSrv.listen(0, '127.0.0.1', r))
  const entUrl = `http://127.0.0.1:${entSrv.address().port}`

  try {
    for (const cat of ['db-backup', 'skill-backup']) {
      const rows = dbMod.listMediaObjects({ category: cat, status: 'active', customDir: dataDir })
      if (rows.length) dbMod.removeMediaObjects(rows.map(r => r.object_key), { hardDelete: true, customDir: dataDir })
    }
    process.env.VOLC_TOS_BUCKET = 'vf-r6-entity-xml'
    process.env.VOLC_TOS_ACCESS_KEY_ID = 'ak'
    process.env.VOLC_TOS_SECRET_ACCESS_KEY = 'sk'
    process.env.VOLC_TOS_PUBLIC_ENDPOINT = entUrl
    process.env.VOLC_TOS_INTERNAL_ENDPOINT = entUrl
    process.env.VOLC_TOS_FORCE_PATH_STYLE = '1'

    // Key 中使用 &#47; 与 &#x2F; -> 正常解码并同步全部 1002 项
    const encCal = await opsMod.calibrateTosDatabaseBackups(dataDir, { force: true })
    assert.equal(encCal.synced, true)
    opsMod.invalidateOpsInfraCache()
    let st = (await opsMod.readOpsMonitor()).storageStatus
    assert.equal(st.backupFiles, 1002, '&#47; and &#x2F; numeric character references in Key must decode to / and retain all 1002 items')

    // 非法 a="&#0;" 空列表 -> 拒绝解析并保留全部 1002 项索引，标为 unknown
    xmlEntityMode = 'illegal_nul_ref'
    const nulCal = await opsMod.calibrateTosDatabaseBackups(dataDir, { force: true })
    assert.equal(nulCal.synced, false)
    opsMod.invalidateOpsInfraCache()
    st = (await opsMod.readOpsMonitor()).storageStatus
    assert.equal(st.backupState, 'unknown')
    assert.equal(st.backupFiles, 1002, 'illegal &#0; XML character reference must NOT clear 1002 indexed items')
  } finally {
    delete process.env.VOLC_TOS_BUCKET
    delete process.env.VOLC_TOS_ACCESS_KEY_ID
    delete process.env.VOLC_TOS_SECRET_ACCESS_KEY
    delete process.env.VOLC_TOS_PUBLIC_ENDPOINT
    delete process.env.VOLC_TOS_INTERNAL_ENDPOINT
    delete process.env.VOLC_TOS_FORCE_PATH_STYLE
    opsMod.invalidateOpsInfraCache()
    entSrv.closeAllConnections?.()
    await new Promise(r => entSrv.close(r))
  }
})

test('Round-7 Astra 4 项组合边界全量回归：内外层核验槽位/平台冲突拒绿且拒推进时间、小红书数组 id 重复与超限批次防误消红、单表清洗重复键冲突保名与前导零数字字符引用解码', async () => {
  const actor = { id: 'usr-r7-admin', name: '黄白', email: 'admin@vf-round2.test', role: 'admin' }
  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const claimCmdById = async (cmdId, nowMs) => {
    for (let i = 0; i < 16; i++) {
      const polled = await opsMod.pollWorkerCommands({ workerId: 'macmini', waitMs: 0 }, { nowMs })
      const cmd = polled.commands?.[0]
      if (!cmd) break
      if (cmd.id === cmdId) return cmd
      await opsMod.reportWorkerCommand({ commandId: cmd.id, claimId: cmd.claimId, status: 'succeeded' }, nowMs)
    }
    throw new Error(`failed to claim ${cmdId}`)
  }

  // ① 内层 verifiedSlot=xhs-backup 冲突（或顶层 verifiedSlot=xhs-backup 冲突）：verify_login / capture_login_qr / open_platform 均拒绝确认、抖音红灯保持红、小红书黄灯保持黄，且 lastCheckedAt 禁止推进
  const t0 = Date.now() + 120_000_000
  const t0Iso = new Date(t0).toISOString()
  const t1Iso = new Date(t0 + 1000).toISOString()
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: { status: 'blocked', slot: 'default', accountName: '抖音甲', blockedAt: t1Iso, checkedAt: t1Iso, reason: '拦截' },
    xhsAccounts: {
      default: { status: 'blocked', slot: 'default', accountName: '默认甲', blockedAt: t0Iso, checkedAt: t0Iso, keyword: 'AI' },
      'xhs-backup': { status: 'ok', slot: 'xhs-backup', accountName: '备用乙', verifiedAt: t0Iso, checkedAt: t0Iso },
    },
  }, t0 + 1000)
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: {
      default: { status: 'ok', slot: 'default', autoRecovered: true, verifiedAt: t1Iso, recoveredAt: t1Iso, recoveredFromBlockedAt: t0Iso, checkedAt: t1Iso },
    },
  }, t0 + 1000)

  let monR7 = await opsMod.readOpsMonitor({ nowMs: t0 + 1200 })
  assert.equal(monR7.douyinAccountAlert.lamp, 'red')
  assert.equal(monR7.douyinAccountAlert.lastCheckedAt, t1Iso)
  assert.equal(monR7.xhsAccountsAlert.slots.find(s => s.slot === 'default').lamp, 'yellow')
  assert.equal(monR7.xhsAccountsAlert.slots.find(s => s.slot === 'default').lastCheckedAt, t1Iso)

  for (const [idx, plat] of ['douyin', 'xiaohongshu'].entries()) {
    const baseMs = t0 + 3000 + idx * 5000
    const t35Iso = new Date(baseMs + 500).toISOString()
    const url = plat === 'xiaohongshu' ? 'https://www.xiaohongshu.com/explore' : 'https://www.douyin.com/'
    const innerConflictField = plat === 'xiaohongshu'
      ? { xhsAccounts: { default: { status: 'ok', slot: 'default', verifiedSlot: 'xhs-backup', verifiedAt: t35Iso, lastSuccessAt: t35Iso, checkedAt: t35Iso } } }
      : { douyinAccount: { status: 'ok', slot: 'default', verifiedSlot: 'xhs-backup', verifiedAt: t35Iso, checkedAt: t35Iso } }
    const cleanFieldWithNewTime = plat === 'xiaohongshu'
      ? { xhsAccounts: { default: { status: 'ok', slot: 'default', verifiedAt: t35Iso, lastSuccessAt: t35Iso, checkedAt: t35Iso } } }
      : { douyinAccount: { status: 'ok', slot: 'default', verifiedAt: t35Iso, checkedAt: t35Iso } }

    // (a) verify_login 内层 verifiedSlot='xhs-backup' 冲突
    const cap1 = await opsMod.sendWorkerCommand({ command: 'capture_login_qr', platform: plat, slot: 'default', qrSessionId: `qrs-r7-${plat}-1` }, actor, baseMs)
    const clmCap1 = await claimCmdById(cap1.command.id, baseMs + 50)
    await opsMod.reportWorkerCommand({ commandId: clmCap1.id, claimId: clmCap1.claimId, status: 'succeeded', qrImageDataUrl: tinyPng }, baseMs + 100)
    const ver1 = await opsMod.sendWorkerCommand({ command: 'verify_login', platform: plat, slot: 'default', qrSessionId: `qrs-r7-${plat}-1`, captureCommandId: clmCap1.id }, actor, baseMs + 150)
    const clmVer1 = await claimCmdById(ver1.command.id, baseMs + 200)
    const repVer1 = await opsMod.reportWorkerCommand({
      commandId: clmVer1.id,
      claimId: clmVer1.claimId,
      status: 'succeeded',
      verified: true,
      verifiedPlatform: plat,
      verifiedSlot: 'default',
      captureCommandId: clmCap1.id,
      finalUrl: url,
      verifiedAt: t35Iso,
      ...innerConflictField,
    }, baseMs + 300)
    assert.equal(repVer1.command.verified, false, `${plat} inner verifiedSlot conflict must reject verify_login`)

    // (b) verify_login 顶层 verifiedSlot='xhs-backup' 冲突（不得推进 lastCheckedAt）
    const cap2 = await opsMod.sendWorkerCommand({ command: 'capture_login_qr', platform: plat, slot: 'default', qrSessionId: `qrs-r7-${plat}-2` }, actor, baseMs + 400)
    const clmCap2 = await claimCmdById(cap2.command.id, baseMs + 450)
    await opsMod.reportWorkerCommand({ commandId: clmCap2.id, claimId: clmCap2.claimId, status: 'succeeded', qrImageDataUrl: tinyPng }, baseMs + 500)
    const ver2 = await opsMod.sendWorkerCommand({ command: 'verify_login', platform: plat, slot: 'default', qrSessionId: `qrs-r7-${plat}-2`, captureCommandId: clmCap2.id }, actor, baseMs + 550)
    const clmVer2 = await claimCmdById(ver2.command.id, baseMs + 600)
    const repVer2 = await opsMod.reportWorkerCommand({
      commandId: clmVer2.id,
      claimId: clmVer2.claimId,
      status: 'succeeded',
      verified: true,
      verifiedPlatform: plat,
      verifiedSlot: 'xhs-backup',
      captureCommandId: clmCap2.id,
      finalUrl: url,
      verifiedAt: t35Iso,
      ...cleanFieldWithNewTime,
    }, baseMs + 700)
    assert.equal(repVer2.command.verified, false, `${plat} outer verifiedSlot conflict must reject verify_login`)

    // (c) capture_login_qr 与 open_platform 携带内层或顶层 verifiedSlot='xhs-backup' 报 alreadyLoggedIn
    const cap3 = await opsMod.sendWorkerCommand({ command: 'capture_login_qr', platform: plat, slot: 'default', qrSessionId: `qrs-r7-${plat}-3` }, actor, baseMs + 800)
    const clmCap3 = await claimCmdById(cap3.command.id, baseMs + 850)
    const repCap3 = await opsMod.reportWorkerCommand({
      commandId: clmCap3.id,
      claimId: clmCap3.claimId,
      status: 'succeeded',
      alreadyLoggedIn: true,
      verifiedSlot: 'xhs-backup',
      finalUrl: url,
      verifiedAt: t35Iso,
      ...cleanFieldWithNewTime,
    }, baseMs + 900)
    assert.equal(repCap3.command.status, 'failed')

    const opn4 = await opsMod.sendWorkerCommand({ command: 'open_platform', platform: plat, slot: 'default' }, actor, baseMs + 1000)
    const clmOpn4 = await claimCmdById(opn4.command.id, baseMs + 1050)
    const repOpn4 = await opsMod.reportWorkerCommand({
      commandId: clmOpn4.id,
      claimId: clmOpn4.claimId,
      status: 'succeeded',
      alreadyLoggedIn: true,
      verifiedSlot: 'xhs-backup',
      finalUrl: url,
      verifiedAt: t35Iso,
      ...cleanFieldWithNewTime,
    }, baseMs + 1100)
    assert.notEqual(repOpn4.command.alreadyLoggedIn, true)

    const opn5 = await opsMod.sendWorkerCommand({ command: 'open_platform', platform: plat, slot: 'default' }, actor, baseMs + 32_000)
    const clmOpn5 = await claimCmdById(opn5.command.id, baseMs + 32_050)
    const repOpn5 = await opsMod.reportWorkerCommand({
      commandId: clmOpn5.id,
      claimId: clmOpn5.claimId,
      status: 'succeeded',
      alreadyLoggedIn: true,
      finalUrl: url,
      verifiedAt: t35Iso,
      ...innerConflictField,
    }, baseMs + 32_100)
    assert.notEqual(repOpn5.command.alreadyLoggedIn, true)

    monR7 = await opsMod.readOpsMonitor({ nowMs: baseMs + 32_200 })
    if (plat === 'douyin') {
      assert.equal(monR7.douyinAccountAlert.lamp, 'red', 'Douyin red lamp must stay red')
      assert.equal(monR7.douyinAccountAlert.lastCheckedAt, t1Iso, 'Douyin lastCheckedAt must NOT advance on conflicted receipts')
    } else {
      const defSl = monR7.xhsAccountsAlert.slots.find(s => s.slot === 'default')
      assert.equal(defSl.lamp, 'yellow', 'XHS yellow lamp must stay yellow')
      assert.equal(defSl.lastCheckedAt, t1Iso, 'XHS lastCheckedAt must NOT advance on conflicted receipts')
    }
  }

  // ② 小红书数组上报含 id='default' 重复无 slot 项，或超 6 项的第 7 条 default blocked，均不得误消无槽受阻记录
  const tArr = t0 + 100_000
  const tArrIso = new Date(tArr).toISOString()
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: {
      default: { status: 'blocked', slot: 'default', blockedAt: tArrIso, keyword: 'AI' },
      'xhs-backup': { status: 'idle', slot: 'xhs-backup', readError: true, probeUnknown: true, checkedAt: tArrIso },
    },
  }, tArr)
  await opsMod.reportJobRun({
    runId: 'run-r7-array-dup-xhs',
    triggerSource: 'manual',
    status: 'blocked',
    startedAt: new Date(tArr + 100).toISOString(),
    finishedAt: new Date(tArr + 300).toISOString(),
    errorSummary: '小红书登录验证拦截',
    platformResults: [{ platform: 'xiaohongshu', keyword: 'AI', status: 'blocked', error: '触发登录验证' }],
  })
  const tArrRecIso = new Date(tArr + 2000).toISOString()
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: {
      default: { status: 'ok', slot: 'default', verifiedAt: tArrRecIso, checkedAt: tArrRecIso },
      'xhs-backup': { status: 'idle', slot: 'xhs-backup', readError: true, probeUnknown: true, checkedAt: tArrRecIso },
    },
  }, tArr + 2000)

  const tArr3Iso = new Date(tArr + 4000).toISOString()
  // (a) 数组第三项 id='default' 无 slot 且 status='blocked'
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: [
      { slot: 'default', status: 'ok', verifiedAt: tArr3Iso, checkedAt: tArr3Iso },
      { slot: 'xhs-backup', status: 'ok', verifiedAt: tArr3Iso, checkedAt: tArr3Iso },
      { id: 'default', status: 'blocked', blockedAt: tArr3Iso },
    ],
  }, tArr + 4000)
  monR7 = await opsMod.readOpsMonitor({ nowMs: tArr + 4100 })
  assert.equal(Boolean(monR7.runs.find(r => r.runId === 'run-r7-array-dup-xhs')?.resolvedByAccountRecovery), false, 'duplicate id=default blocked in array must NOT resolve unslotted run')

  // 重置备用槽回 idle 后再测 (b) 7 项数组第 7 条为 default blocked
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: {
      'xhs-backup': { status: 'idle', slot: 'xhs-backup', readError: true, probeUnknown: true, checkedAt: new Date(tArr + 5000).toISOString() },
    },
  }, tArr + 5000)
  const tArr6Iso = new Date(tArr + 6000).toISOString()
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    xhsAccounts: [
      { slot: 'default', status: 'ok', verifiedAt: tArr6Iso, checkedAt: tArr6Iso },
      { slot: 'xhs-backup', status: 'ok', verifiedAt: tArr6Iso, checkedAt: tArr6Iso },
      null,
      null,
      null,
      null,
      { slot: 'default', status: 'blocked', blockedAt: tArr6Iso },
    ],
  }, tArr + 6000)
  monR7 = await opsMod.readOpsMonitor({ nowMs: tArr + 6100 })
  assert.equal(Boolean(monR7.runs.find(r => r.runId === 'run-r7-array-dup-xhs')?.resolvedByAccountRecovery), false, '7th item default blocked in oversized array must NOT resolve unslotted run')

  // ③ 单张内层 accountNamesBySlot 表含清洗后同名的键 {"default":"默认甲"," default ":"备用乙"}（无直接昵称、无外层映射） -> 心跳与 verify_login 均必须整批保留旧名「默认甲」
  const tSingleMap = t0 + 130_000
  const tSingleMapIso = new Date(tSingleMap).toISOString()
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: { status: 'ok', slot: 'default', accountName: '默认甲', verifiedAt: tSingleMapIso, checkedAt: tSingleMapIso },
  }, tSingleMap)
  const dupSingleTable = JSON.parse('{"default":"默认甲"," default ":"备用乙"}')
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: { status: 'ok', slot: 'default', accountNamesBySlot: dupSingleTable, checkedAt: new Date(tSingleMap + 1000).toISOString() },
  }, tSingleMap + 1000)
  monR7 = await opsMod.readOpsMonitor({ nowMs: tSingleMap + 1100 })
  assert.equal(monR7.douyinAccountAlert.accountName, '默认甲', 'heartbeat with single-table duplicate normalized keys must preserve 默认甲')

  const capSm = await opsMod.sendWorkerCommand({ command: 'capture_login_qr', platform: 'douyin', slot: 'default', qrSessionId: 'qrs-r7-single-map' }, actor, tSingleMap + 2000)
  const clmCapSm = await claimCmdById(capSm.command.id, tSingleMap + 2050)
  await opsMod.reportWorkerCommand({ commandId: clmCapSm.id, claimId: clmCapSm.claimId, status: 'succeeded', qrImageDataUrl: tinyPng }, tSingleMap + 2100)
  const verSm = await opsMod.sendWorkerCommand({ command: 'verify_login', platform: 'douyin', slot: 'default', qrSessionId: 'qrs-r7-single-map', captureCommandId: clmCapSm.id }, actor, tSingleMap + 2200)
  const clmVerSm = await claimCmdById(verSm.command.id, tSingleMap + 2250)
  const tSmVerIso = new Date(tSingleMap + 2500).toISOString()
  await opsMod.reportWorkerCommand({
    commandId: clmVerSm.id,
    claimId: clmVerSm.claimId,
    status: 'succeeded',
    verified: true,
    verifiedPlatform: 'douyin',
    verifiedSlot: 'default',
    captureCommandId: clmCapSm.id,
    finalUrl: 'https://www.douyin.com/',
    verifiedAt: tSmVerIso,
    douyinAccount: { status: 'ok', slot: 'default', accountNamesBySlot: dupSingleTable, verifiedAt: tSmVerIso, checkedAt: tSmVerIso },
  }, tSingleMap + 2500)
  monR7 = await opsMod.readOpsMonitor({ nowMs: tSingleMap + 2600 })
  assert.equal(monR7.douyinAccountAlert.accountName, '默认甲', 'verify_login with single-table duplicate normalized keys must preserve 默认甲')

  // ④ 合法前导零数字字符引用 &#000000047; 与 &#x000002F; 必须正常解码为 '/'，同时前导零非法码点 &#000000000; 仍拒绝
  const volcMod = await import('../volc-tos.mjs')
  const leadZeroOk = volcMod.parseStrictListBucketXml(
    '<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated><KeyCount>1</KeyCount>' +
    '<Contents><Key>backups&#000000047;db&#x000002F;workbench-2026-12-27.sqlite.gz</Key><Size>128</Size><LastModified>2026-12-27T10:00:00.000Z</LastModified></Contents></ListBucketResult>'
  )
  assert.equal(leadZeroOk.valid, true, 'leading-zero &#000000047; and &#x000002F; must parse as valid XML')
  assert.equal(leadZeroOk.items[0].key, 'backups/db/workbench-2026-12-27.sqlite.gz')
  assert.equal(
    volcMod.parseStrictListBucketXml('<ListBucketResult a="&#0000000000;"><IsTruncated>false</IsTruncated></ListBucketResult>').valid,
    false,
    'leading-zero NUL &#0000000000; must still be rejected',
  )
})

test('Round-8 Astra 3 项乱序核验与矛盾摘要全量回归：迟到旧核验禁覆盖更新昵称与时间、真实核验时间与收件时间解耦不吞中间新故障、拒绝 ok+readError/probeUnknown 矛盾摘要', async () => {
  const actor = { id: 'usr-r8-admin', name: '黄白', email: 'admin@vf-round2.test', role: 'admin' }
  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const claimCmdById = async (cmdId, nowMs) => {
    for (let i = 0; i < 16; i++) {
      const polled = await opsMod.pollWorkerCommands({ workerId: 'macmini', waitMs: 0 }, { nowMs })
      const cmd = polled.commands?.[0]
      if (!cmd) break
      if (cmd.id === cmdId) return cmd
      await opsMod.reportWorkerCommand({ commandId: cmd.id, claimId: cmd.claimId, status: 'succeeded' }, nowMs)
    }
    throw new Error(`failed to claim ${cmdId}`)
  }

  // ① 抖音与小红书 default 槽的 verify_login、capture_login_qr、open_platform：
  // 节点 t+3.5s 核验为「旧身份」，t+4s 更新的同槽已核验心跳「最新身份」先到，t+5s 才送达旧回执 -> 均拒绝 verified/alreadyLoggedIn，保持「最新身份」且最近检测保持 t+4s 不推到 t+5s
  const tBase = Date.now() + 160_000_000
  for (const [pIdx, plat] of ['douyin', 'xiaohongshu'].entries()) {
    const url = plat === 'xiaohongshu' ? 'https://www.xiaohongshu.com/explore' : 'https://www.douyin.com/'
    for (const [cIdx, cmdType] of ['verify_login', 'capture_login_qr', 'open_platform'].entries()) {
      const t = tBase + (pIdx * 200_000) + (cIdx * 50_000)
      const t0Iso = new Date(t).toISOString()
      const t35Iso = new Date(t + 3500).toISOString()
      const t40Iso = new Date(t + 4000).toISOString()

      // 初始红灯
      await opsMod.workerHeartbeat({
        workerId: 'macmini',
        state: 'idle',
        claimNext: false,
        ...(plat === 'xiaohongshu'
          ? { xhsAccounts: { default: { status: 'blocked', slot: 'default', accountName: '初始名', blockedAt: t0Iso, checkedAt: t0Iso } } }
          : { douyinAccount: { status: 'blocked', slot: 'default', accountName: '初始名', blockedAt: t0Iso, checkedAt: t0Iso } }),
      }, t)

      let targetCmd = null
      let capIdForVer = ''
      const qrs = `qrs-r8-${plat}-${cmdType}`
      if (cmdType === 'verify_login') {
        const cap = await opsMod.sendWorkerCommand({ command: 'capture_login_qr', platform: plat, slot: 'default', qrSessionId: qrs }, actor, t + 1000)
        const clmCap = await claimCmdById(cap.command.id, t + 1100)
        await opsMod.reportWorkerCommand({ commandId: clmCap.id, claimId: clmCap.claimId, status: 'succeeded', qrImageDataUrl: tinyPng }, t + 1200)
        capIdForVer = clmCap.id
        const ver = await opsMod.sendWorkerCommand({ command: 'verify_login', platform: plat, slot: 'default', qrSessionId: qrs, captureCommandId: capIdForVer }, actor, t + 2000)
        targetCmd = await claimCmdById(ver.command.id, t + 2100)
      } else if (cmdType === 'capture_login_qr') {
        const cap = await opsMod.sendWorkerCommand({ command: 'capture_login_qr', platform: plat, slot: 'default', qrSessionId: qrs }, actor, t + 2000)
        targetCmd = await claimCmdById(cap.command.id, t + 2100)
      } else {
        const opn = await opsMod.sendWorkerCommand({ command: 'open_platform', platform: plat, slot: 'default' }, actor, t + 2000)
        targetCmd = await claimCmdById(opn.command.id, t + 2100)
      }

      // t+4s 更新的同槽已核验心跳「最新身份」先到
      await opsMod.workerHeartbeat({
        workerId: 'macmini',
        state: 'idle',
        claimNext: false,
        ...(plat === 'xiaohongshu'
          ? { xhsAccounts: { default: { status: 'ok', slot: 'default', accountName: '最新身份', verifiedAt: t40Iso, lastSuccessAt: t40Iso, checkedAt: t40Iso } } }
          : { douyinAccount: { status: 'ok', slot: 'default', accountName: '最新身份', accountNameSlot: 'default', verifiedAt: t40Iso, checkedAt: t40Iso } }),
      }, t + 4000)

      // t+5s 才送达 t+3.5s 的旧回执「旧身份」
      const staleSummary = plat === 'xiaohongshu'
        ? { xhsAccounts: { default: { status: 'ok', slot: 'default', accountName: '旧身份', accountNameSlot: 'default', verifiedAt: t35Iso, lastSuccessAt: t35Iso, checkedAt: t35Iso } } }
        : { douyinAccount: { status: 'ok', slot: 'default', accountName: '旧身份', accountNameSlot: 'default', verifiedAt: t35Iso, checkedAt: t35Iso } }
      const repLate = await opsMod.reportWorkerCommand({
        commandId: targetCmd.id,
        claimId: targetCmd.claimId,
        status: 'succeeded',
        ...(cmdType === 'verify_login'
          ? { verified: true, verifiedPlatform: plat, verifiedSlot: 'default', verifiedAccountSlot: 'default', verifiedAccountName: '旧身份', captureCommandId: capIdForVer }
          : { alreadyLoggedIn: true, verifiedAccountSlot: 'default', verifiedAccountName: '旧身份' }),
        finalUrl: url,
        verifiedAt: t35Iso,
        ...staleSummary,
      }, t + 5000)

      if (cmdType === 'verify_login') {
        assert.equal(repLate.command.verified, false, `${plat} ${cmdType} delayed t+3.5s receipt must NOT report verified=true after t+4s heartbeat`)
      } else {
        assert.notEqual(repLate.command.alreadyLoggedIn, true, `${plat} ${cmdType} delayed t+3.5s receipt must NOT report alreadyLoggedIn=true after t+4s heartbeat`)
      }
      const monNow = await opsMod.readOpsMonitor({ nowMs: t + 5200 })
      const accView = plat === 'xiaohongshu'
        ? monNow.xhsAccountsAlert.slots.find(s => s.slot === 'default')
        : monNow.douyinAccountAlert
      assert.equal(accView.lamp, 'green')
      assert.equal(accView.accountName, '最新身份', `${plat} ${cmdType} must NOT roll back 最新身份 to 旧身份`)
      assert.equal(accView.lastCheckedAt, t40Iso, `${plat} ${cmdType} lastCheckedAt must remain t+4s (${t40Iso}) and NOT jump to server receive time t+5s`)
    }
  }

  // ② 真实核验时间与服务端收件时间解耦：t+3.5s 有效核验在 t+5s 送达，随后 t+6.1s 收到 blockedAt=verifyFailedAt=checkedAt=t+4.5s 的新故障 -> 抖音与小红书均必须立即转红！
  const tDecouple = tBase + 500_000
  for (const [idx, plat] of ['douyin', 'xiaohongshu'].entries()) {
    const t = tDecouple + idx * 50_000
    const t0Iso = new Date(t).toISOString()
    const t35Iso = new Date(t + 3500).toISOString()
    const t45Iso = new Date(t + 4500).toISOString()
    const url = plat === 'xiaohongshu' ? 'https://www.xiaohongshu.com/explore' : 'https://www.douyin.com/'

    await opsMod.workerHeartbeat({
      workerId: 'macmini',
      state: 'idle',
      claimNext: false,
      ...(plat === 'xiaohongshu'
        ? { xhsAccounts: { default: { status: 'blocked', slot: 'default', blockedAt: t0Iso, checkedAt: t0Iso } } }
        : { douyinAccount: { status: 'blocked', slot: 'default', blockedAt: t0Iso, checkedAt: t0Iso } }),
    }, t)

    const cap = await opsMod.sendWorkerCommand({ command: 'capture_login_qr', platform: plat, slot: 'default', qrSessionId: `qrs-r8-dec-${plat}` }, actor, t + 1000)
    const clmCap = await claimCmdById(cap.command.id, t + 1100)
    await opsMod.reportWorkerCommand({ commandId: clmCap.id, claimId: clmCap.claimId, status: 'succeeded', qrImageDataUrl: tinyPng }, t + 1200)
    const ver = await opsMod.sendWorkerCommand({ command: 'verify_login', platform: plat, slot: 'default', qrSessionId: `qrs-r8-dec-${plat}`, captureCommandId: clmCap.id }, actor, t + 2000)
    const clmVer = await claimCmdById(ver.command.id, t + 2100)

    const repOk = await opsMod.reportWorkerCommand({
      commandId: clmVer.id,
      claimId: clmVer.claimId,
      status: 'succeeded',
      verified: true,
      verifiedPlatform: plat,
      verifiedSlot: 'default',
      captureCommandId: clmCap.id,
      finalUrl: url,
      verifiedAt: t35Iso,
      ...(plat === 'xiaohongshu'
        ? { xhsAccounts: { default: { status: 'ok', slot: 'default', verifiedAt: t35Iso, lastSuccessAt: t35Iso, checkedAt: t35Iso } } }
        : { douyinAccount: { status: 'ok', slot: 'default', verifiedAt: t35Iso, checkedAt: t35Iso } }),
    }, t + 5000)
    assert.equal(repOk.command.verified, true)

    // t+6.1s 收到发生在 t+4.5s（晚于实际核验 t+3.5s，但早于服务端收件 t+5s）的真实新故障 -> 必须转红！
    await opsMod.workerHeartbeat({
      workerId: 'macmini',
      state: 'idle',
      claimNext: false,
      ...(plat === 'xiaohongshu'
        ? { xhsAccounts: { default: { status: 'blocked', slot: 'default', blockedAt: t45Iso, verifyFailedAt: t45Iso, checkedAt: t45Iso, keyword: 'AI' } } }
        : { douyinAccount: { status: 'blocked', slot: 'default', blockedAt: t45Iso, verifyFailedAt: t45Iso, checkedAt: t45Iso, reason: '再次掉线' } }),
    }, t + 6100)

    const monAfterFault = await opsMod.readOpsMonitor({ nowMs: t + 6200 })
    const faultView = plat === 'xiaohongshu'
      ? monAfterFault.xhsAccountsAlert.slots.find(s => s.slot === 'default')
      : monAfterFault.douyinAccountAlert
    assert.equal(faultView.status, 'blocked', `${plat} genuine t+4.5s fault after t+3.5s verify (received at t+5s) must turn red`)
    assert.equal(faultView.lamp, 'red')
  }

  // ③ 目标摘要同时携带 status='ok' + readError=true + probeUnknown=true 的矛盾字段时，核验与心跳均必须拒绝把红灯转绿
  const tContra = tBase + 700_000
  for (const [idx, plat] of ['douyin', 'xiaohongshu'].entries()) {
    const t = tContra + idx * 20_000
    const t0Iso = new Date(t).toISOString()
    const t2Iso = new Date(t + 2000).toISOString()
    const url = plat === 'xiaohongshu' ? 'https://www.xiaohongshu.com/explore' : 'https://www.douyin.com/'

    await opsMod.workerHeartbeat({
      workerId: 'macmini',
      state: 'idle',
      claimNext: false,
      ...(plat === 'xiaohongshu'
        ? { xhsAccounts: { default: { status: 'blocked', slot: 'default', blockedAt: t0Iso, checkedAt: t0Iso } } }
        : { douyinAccount: { status: 'blocked', slot: 'default', blockedAt: t0Iso, checkedAt: t0Iso } }),
    }, t)

    const cap = await opsMod.sendWorkerCommand({ command: 'capture_login_qr', platform: plat, slot: 'default', qrSessionId: `qrs-r8-contra-${plat}` }, actor, t + 500)
    const clmCap = await claimCmdById(cap.command.id, t + 600)
    await opsMod.reportWorkerCommand({ commandId: clmCap.id, claimId: clmCap.claimId, status: 'succeeded', qrImageDataUrl: tinyPng }, t + 700)
    const ver = await opsMod.sendWorkerCommand({ command: 'verify_login', platform: plat, slot: 'default', qrSessionId: `qrs-r8-contra-${plat}`, captureCommandId: clmCap.id }, actor, t + 1000)
    const clmVer = await claimCmdById(ver.command.id, t + 1100)

    const repContra = await opsMod.reportWorkerCommand({
      commandId: clmVer.id,
      claimId: clmVer.claimId,
      status: 'succeeded',
      verified: true,
      verifiedPlatform: plat,
      verifiedSlot: 'default',
      captureCommandId: clmCap.id,
      finalUrl: url,
      verifiedAt: t2Iso,
      ...(plat === 'xiaohongshu'
        ? { xhsAccounts: { default: { status: 'ok', slot: 'default', readError: true, probeUnknown: true, verifiedAt: t2Iso, lastSuccessAt: t2Iso, checkedAt: t2Iso } } }
        : { douyinAccount: { status: 'ok', slot: 'default', readError: true, probeUnknown: true, verifiedAt: t2Iso, checkedAt: t2Iso } }),
    }, t + 2000)
    assert.equal(repContra.command.verified, false, `${plat} contradictory ok+readError+probeUnknown summary must NOT verify`)
    const monContra = await opsMod.readOpsMonitor({ nowMs: t + 2100 })
    const contraView = plat === 'xiaohongshu'
      ? monContra.xhsAccountsAlert.slots.find(s => s.slot === 'default')
      : monContra.douyinAccountAlert
    assert.equal(contraView.status, 'blocked', `${plat} red lamp must stay red on contradictory ok+readError+probeUnknown summary`)

    // 心跳侧矛盾 ok+readError/probeUnknown 同样整条保留原槽（不改昵称、不推时间、不把黄灯打成 idle），且迟到旧 verifiedAt 心跳不覆盖最新昵称
    await opsMod.workerHeartbeat({
      workerId: 'macmini',
      state: 'idle',
      claimNext: false,
      ...(plat === 'xiaohongshu'
        ? { xhsAccounts: { default: { status: 'ok', slot: 'default', accountName: '矛盾昵称', readError: true, probeUnknown: true, verifiedAt: new Date(t + 4500).toISOString(), checkedAt: new Date(t + 4500).toISOString() } } }
        : { douyinAccount: { status: 'ok', slot: 'default', accountName: '矛盾昵称', readError: true, probeUnknown: true, verifiedAt: new Date(t + 4500).toISOString(), checkedAt: new Date(t + 4500).toISOString() } }),
    }, t + 4500)
    const afterContraHb = await opsMod.readOpsMonitor({ nowMs: t + 4600 })
    const hbView = plat === 'xiaohongshu'
      ? afterContraHb.xhsAccountsAlert.slots.find(s => s.slot === 'default')
      : afterContraHb.douyinAccountAlert
    assert.notEqual(hbView.accountName, '矛盾昵称')
    assert.equal(hbView.lastCheckedAt, t0Iso, `${plat} contradictory ok+readError heartbeat must NOT advance lastCheckedAt`)

    // 心跳乱序：先到 t+6s「最新心跳名」，后到 t+5.5s「旧心跳名」 -> 保留「最新心跳名」
    const t60Iso = new Date(t + 6000).toISOString()
    const t55Iso = new Date(t + 5500).toISOString()
    await opsMod.workerHeartbeat({
      workerId: 'macmini',
      state: 'idle',
      claimNext: false,
      ...(plat === 'xiaohongshu'
        ? { xhsAccounts: { default: { status: 'ok', slot: 'default', accountName: '最新心跳名', verifiedAt: t60Iso, checkedAt: t60Iso } } }
        : { douyinAccount: { status: 'ok', slot: 'default', accountName: '最新心跳名', accountNameSlot: 'default', verifiedAt: t60Iso, checkedAt: t60Iso } }),
    }, t + 6000)
    await opsMod.workerHeartbeat({
      workerId: 'macmini',
      state: 'idle',
      claimNext: false,
      ...(plat === 'xiaohongshu'
        ? { xhsAccounts: { default: { status: 'ok', slot: 'default', accountName: '旧心跳名', verifiedAt: t55Iso, checkedAt: t55Iso } } }
        : { douyinAccount: { status: 'ok', slot: 'default', accountName: '旧心跳名', accountNameSlot: 'default', verifiedAt: t55Iso, checkedAt: t55Iso } }),
    }, t + 6500)
    const afterStaleHb = await opsMod.readOpsMonitor({ nowMs: t + 6600 })
    const staleHbView = plat === 'xiaohongshu'
      ? afterStaleHb.xhsAccountsAlert.slots.find(s => s.slot === 'default')
      : afterStaleHb.douyinAccountAlert
    assert.equal(staleHbView.accountName, '最新心跳名', `${plat} older verifiedAt heartbeat must NOT overwrite 最新心跳名`)

    // 生产实测回归：节点携带历史 verifiedAt（如 open_platform 本地记录早于服务端收件 300ms）但本次心跳 checkedAt 更新时，后台补齐的昵称必须正常同步入库
    const t80Iso = new Date(t + 8000).toISOString()
    await opsMod.workerHeartbeat({
      workerId: 'macmini',
      state: 'idle',
      claimNext: false,
      ...(plat === 'xiaohongshu'
        ? { xhsAccounts: { default: { status: 'ok', slot: 'default', accountName: '补齐真名', verifiedAt: t55Iso, checkedAt: t80Iso } } }
        : { douyinAccount: { status: 'ok', slot: 'default', accountName: '补齐真名', accountNameSlot: 'default', verifiedAt: t55Iso, checkedAt: t80Iso } }),
    }, t + 8000)
    const afterFreshCheckedHb = await opsMod.readOpsMonitor({ nowMs: t + 8100 })
    const freshHbView = plat === 'xiaohongshu'
      ? afterFreshCheckedHb.xhsAccountsAlert.slots.find(s => s.slot === 'default')
      : afterFreshCheckedHb.douyinAccountAlert
    assert.equal(freshHbView.accountName, '补齐真名', `${plat} fresh heartbeat carrying historical verifiedAt must sync newly discovered nickname`)
  }
})
