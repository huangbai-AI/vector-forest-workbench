import './team-fixture.mjs'
import {
  checkGithubRepoMismatch, defaultGithubRepoUrl, nextUploadGithubDraftOnFileChange,
  resolveOverwriteSubmitDraft, skillFileAction,
} from '../src/skill-save.js'
import { compareSkillWithLocal, resetRememberedSyncedHashes } from '../src/local-skills-bridge.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { lstat, readdir, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('内容工具 Skill 库：四大分类、仅管理员维护、完整包拉取、本机同步与实时联动', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-skills-'))
  process.env.WORKBENCH_DATA = directory
  process.env.VF_OPS_ADMIN_EMAILS = 'member1@example.org'
  process.env.WORKBENCH_SKIP_AI_CLI = '1'
  const localCodexDir = join(directory, 'local-codex-skills')
  const localGeminiDir = join(directory, 'local-gemini-skills')
  await mkdir(localGeminiDir, { recursive: true })

  const { api } = await import('../server.mjs')
  const {
    checkGithubSkillUpdates, computeGitBlobSha1, createZipBuffer, getActiveSkillEntryText,
    getActiveSkillMarkdown, parseGithubRepoUrl, parseSkillFrontmatter, parseZipBuffer,
  } = await import('../skills.mjs')
  const {
    installSkillZipToLocal, listLocalInstalledSkills, resolveLocalSkillRoots,
  } = await import('../local-skills.mjs')
  const { readJson: rawReadJson, writeJson: rawWriteJson } = await import('../storage.mjs')

  const server = createServer(api)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  })

  const endpoint = 'http://127.0.0.1:' + server.address().port + '/api/workbench'

  async function post(action, input = {}, cookie = '') {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ action, input }),
    })
    return { status: res.status, data: await res.json(), cookie: res.headers.get('set-cookie')?.split(';')[0] }
  }

  async function get(query, cookie = '') {
    const res = await fetch(endpoint + query, { headers: { cookie } })
    return { status: res.status, data: await res.json() }
  }

  await t.test('未登录访客无法访问或上传 Skill', async () => {
    assert.equal((await get('?skills=1')).status, 401)
    const up = await fetch(endpoint + '?skillPackage=1&name=test.zip', { method: 'PUT', body: 'abc' })
    assert.equal(up.status, 401)
    assert.equal((await post('skills.save', { name: 'x' })).status, 401)
    assert.equal((await post('skills.delete', { id: 'x' })).status, 401)
  })

  // member1 已明确设为超级管理员，member2 是普通成员
  const adminSignIn = await post('account.signIn', { email: 'member1@example.org', password: 'member-test-pass' })
  assert.equal(adminSignIn.status, 200)
  const adminCookie = adminSignIn.cookie

  const memberSignIn = await post('account.signIn', { email: 'member2@example.org', password: 'member-test-pass' })
  assert.equal(memberSignIn.status, 200)
  const memberCookie = memberSignIn.cookie

  await t.test('四大阶段分类初始化与管理权限：只有超级管理员可以直接管理', async () => {
    const visit = await post('activity.visit', { route: 'skills' }, adminCookie)
    assert.equal(visit.status, 200)

    const adminView = await get('?skills=1&summary=1', adminCookie)
    assert.equal(adminView.status, 200)
    assert.equal(adminView.data.canManage, true)
    assert.ok(adminView.data.items.length >= 9)

    for (const item of adminView.data.items) {
      assert.ok(['planning', 'production', 'operations', 'general'].includes(item.category), item.slug)
      assert.doesNotMatch(item.name, /^黄白/, `${item.slug} 名称不应带“黄白”前缀`)
      assert.ok(item.versionHash)
      assert.equal(item.skillMarkdown, undefined) // summary=1 轻量返回不含正文
    }
    const rank = { planning: 0, production: 1, operations: 2, general: 3 }
    const catRanks = adminView.data.items.map(i => rank[i.category])
    assert.deepEqual(catRanks, [...catRanks].sort((a, b) => a - b), '列表应严格按 策划→制作→运营→通用 类型顺序排列')

    // sinceRevision 未变化时返回轻量 unchanged
    const unchangedRes = await get(`?skills=1&summary=1&sinceRevision=${adminView.data.revision}`, adminCookie)
    assert.equal(unchangedRes.data.unchanged, true)

    // 普通成员仍能浏览和拉取，不能直接管理
    const memberView = await get('?skills=1&summary=1', memberCookie)
    assert.equal(memberView.status, 200)
    assert.equal(memberView.data.canManage, false)
    assert.equal(memberView.data.githubAuth, null)
  })

  await t.test('YAML 与 GitHub 地址边界解析：支持换行缩进、空行多段、中文子目录与非代码页拦截', () => {
    const parsedFm = parseSkillFrontmatter([
      '---',
      'name: test-yaml',
      'description:',
      '  第一段说明文字',
      '',
      '  第二段补充文字',
      '---',
      '# 标题',
      '',
      '```bash',
      'npm install',
      '```',
      '',
      '精准校对字幕',
    ].join('\n'))
    assert.equal(parsedFm.frontmatterDescription, '第一段说明文字 第二段补充文字')
    assert.equal(parsedFm.firstParagraph, '精准校对字幕')

    const cnUrl = parseGithubRepoUrl('https://github.com/huangbai-AI/skills/tree/main/%E7%AD%96%E5%88%92/写稿%20v2')
    assert.equal(cnUrl.subpath, '策划/写稿 v2')

    const sshUrl = parseGithubRepoUrl('git@github.com:huangbai-AI/huangbai-script.git')
    assert.equal(sshUrl.canonicalUrl, 'https://github.com/huangbai-AI/huangbai-script')

    assert.throws(() => parseGithubRepoUrl('https://github.com/huangbai-AI/huangbai-script/issues/1'), /不支持 issues/)
  })

  await t.test('已关联技能只改资料，即使曾选择文件也不发起仓库请求，不改变文件版本', async () => {
    const skill = (await get('?skills=1', adminCookie)).data.items.find(item => item.id === 'builtin-huangbai-aroll-maker')
    assert.ok(skill.githubUrl)
    const draft = { skill, staged: { packageToken: 'unused', label: '备选文件.zip' }, githubUrl: 'https://github.com/example/other' }
    const details = skillFileAction({ ...draft, mode: 'details' })
    assert.deepEqual(details.input, {})
    assert.equal(details.label, '保存资料')
    assert.deepEqual(skillFileAction({ ...draft, mode: 'github' }).input, { githubUrl: draft.githubUrl, syncGithub: true })
    assert.deepEqual(skillFileAction({ ...draft, mode: 'upload' }).input, { packageToken: 'unused', githubUrl: draft.githubUrl })
    const realFetch = globalThis.fetch
    let externalCalls = 0
    globalThis.fetch = async (url, init) => {
      if (String(url).startsWith(endpoint)) return realFetch(url, init)
      externalCalls++
      return new Response('offline', { status: 503 })
    }
    try {
      const renamed = await post('skills.save', {
        id: skill.id, expectedUpdatedAt: skill.updatedAt, name: '口播资料测试', keepDescription: true, ...details.input,
      }, adminCookie)
      assert.equal(renamed.status, 200)
      const after = (await get('?skills=1', adminCookie)).data.items.find(item => item.id === skill.id)
      assert.equal(after.name, '口播资料测试')
      for (const key of ['versionHash', 'githubUrl', 'githubCommit', 'contentHash', 'skillMarkdown', 'files']) {
        assert.deepEqual(after[key] ?? '', skill[key] ?? '', key)
      }
      assert.equal(externalCalls, 0)
    } finally {
      globalThis.fetch = realFetch
    }
  })

  await t.test('上传安全校验：拦截无 SKILL.md 杂物包与多目录混装，自动过滤 .env 私密文件并保留脚本权限', async () => {
    // 无 SKILL.md 的普通包必须拦截
    const invalidZip = createZipBuffer([
      { path: 'README.md', data: Buffer.from('# 普通项目\n', 'utf8') },
      { path: 'index.js', data: Buffer.from('console.log(1)\n', 'utf8') },
    ])
    const badRes = await fetch(endpoint + '?skillPackage=1&name=random.zip', {
      method: 'PUT',
      headers: { cookie: adminCookie },
      body: invalidZip,
    })
    assert.equal(badRes.status, 400)
    assert.match((await badRes.json()).error, /SKILL\.md/)

    // 多个独立 Skill 目录混在一个包里必须拦截
    const multiZip = createZipBuffer([
      { path: 'skill-a/SKILL.md', data: Buffer.from('# Skill A\n', 'utf8') },
      { path: 'skill-b/SKILL.md', data: Buffer.from('# Skill B\n', 'utf8') },
    ])
    const multiRes = await fetch(endpoint + '?skillPackage=1&name=multi.zip', {
      method: 'PUT',
      headers: { cookie: adminCookie },
      body: multiZip,
    })
    assert.equal(multiRes.status, 400)
    assert.match((await multiRes.json()).error, /多个独立的 Skill 目录/)

    // 含 .env / 私钥的包自动剔除敏感文件，保留 .env.example
    const withSecrets = createZipBuffer([
      { path: 'demo/SKILL.md', data: Buffer.from('---\nname: secret-filter-test\ndescription: 测试剔除敏感文件\n---\n# 隐私过滤测试\n', 'utf8') },
      { path: 'demo/.env', data: Buffer.from('OPENAI_API_KEY=sk-secret\n', 'utf8') },
      { path: 'demo/.env.local', data: Buffer.from('TOKEN=123\n', 'utf8') },
      { path: 'demo/cert.pem', data: Buffer.from('PRIVATE KEY\n', 'utf8') },
      { path: 'demo/.env.example', data: Buffer.from('OPENAI_API_KEY=\n', 'utf8') },
      { path: 'demo/scripts/run.sh', data: Buffer.from('#!/bin/sh\necho ok\n', 'utf8') },
    ])
    const stageRes = await fetch(endpoint + '?skillPackage=1&name=demo.zip', {
      method: 'PUT',
      headers: { cookie: adminCookie },
      body: withSecrets,
    })
    assert.equal(stageRes.status, 201)
    const staged = await stageRes.json()
    assert.equal(staged.filteredCount, 3)
    assert.deepEqual(staged.files.sort(), ['.env.example', 'SKILL.md', 'scripts/run.sh'])

    // 主动取消暂存文件清理
    const discard = await post('skills.discardStage', { packageToken: staged.packageToken }, adminCookie)
    assert.equal(discard.status, 200)
    const expiredSave = await post('skills.save', { packageToken: staged.packageToken }, adminCookie)
    assert.equal(expiredSave.status, 400)
  })

  let customSkillId = ''
  let customCreatedAt = ''

  await t.test('上传中文与完整指令：不截断长 SKILL.md、防重名、无改动不刷日期、下载 UTF-8 文件名并同步到本机', async () => {
    const longBody = '这是一段完整的技能操作步骤说明。\n'.repeat(1800) // > 28,000 chars (exceeds old 24,000 limit)
    const zip = createZipBuffer([
      {
        path: '字幕精修/SKILL.md',
        data: Buffer.from([
          '---',
          'description: 自动校对视频口播字幕错别字、AI 专有名词与断句长度，导出标准 SRT 字幕文件。 Use when user asks to fix subtitles.',
          '---',
          '',
          '# 字幕精修助手',
          '',
          longBody,
        ].join('\n'), 'utf8'),
      },
      {
        path: '字幕精修/scripts/polish.sh',
        data: Buffer.from('#!/bin/sh\necho "ok"\n', 'utf8'),
      },
    ])

    const stageRes = await fetch(endpoint + '?skillPackage=1&name=' + encodeURIComponent('字幕精修.zip'), {
      method: 'PUT',
      headers: { cookie: adminCookie, 'Content-Type': 'application/octet-stream' },
      body: zip,
    })
    assert.equal(stageRes.status, 201)
    const staged = await stageRes.json()

    const saveRes = await post('skills.save', {
      packageToken: staged.packageToken,
      category: 'production',
      description: '',
    }, adminCookie)
    assert.equal(saveRes.status, 200)
    const saved = saveRes.data.saved
    customSkillId = saved.id
    customCreatedAt = saved.createdAt

    assert.equal(saved.name, '字幕精修助手')
    assert.equal(saved.slug, '字幕精修')
    assert.equal(saved.category, 'production')
    assert.equal(saved.descriptionSource, 'doc')
    assert.ok(saved.skillMarkdown.length > 28000, '长 SKILL.md 不应被 24000 字截断')

    // 重复上传同名 Skill 默认返回 409 SKILL_EXISTS 防止制造重复项
    const dupStageRes = await fetch(endpoint + '?skillPackage=1&name=dup.md', {
      method: 'PUT',
      headers: { cookie: adminCookie },
      body: '# 字幕精修助手\n\n重复内容\n',
    })
    const dupStaged = await dupStageRes.json()
    const dupSave = await post('skills.save', { packageToken: dupStaged.packageToken }, adminCookie)
    assert.equal(dupSave.status, 409)
    assert.equal(dupSave.data.code, 'SKILL_EXISTS')
    assert.equal(dupSave.data.existingSkill.id, customSkillId)
    await post('skills.discardStage', { packageToken: dupStaged.packageToken }, adminCookie)

    // 什么都没改直接提交更新：不应刷新 updatedAt
    await new Promise(r => setTimeout(r, 20))
    const noopUpdate = await post('skills.save', {
      id: customSkillId,
      name: saved.name,
      category: saved.category,
      description: saved.description,
      keepDescription: true,
    }, adminCookie)
    assert.equal(noopUpdate.status, 200)
    assert.equal(noopUpdate.data.unchanged, true)
    assert.equal(noopUpdate.data.saved.updatedAt, customCreatedAt)

    // 下载中文 slug 包：应包含 UTF-8 filename*，不会只剩 ----.zip，且包内目录与 slug 一致
    const dlRes = await fetch(`${endpoint}?skillDownload=${encodeURIComponent(saved.id)}`, { headers: { cookie: memberCookie } })
    assert.equal(dlRes.status, 200)
    const disp = dlRes.headers.get('content-disposition') || ''
    assert.match(disp, /filename\*=UTF-8''%E5%AD%97%E5%B9%95%E7%B2%BE%E4%BF%AE\.zip/)
    const entries = parseZipBuffer(Buffer.from(await dlRes.arrayBuffer()))
    assert.deepEqual(entries.map(e => e.path).sort(), [
      '字幕精修/SKILL.md',
      '字幕精修/scripts/polish.sh',
    ])

    // 测试本机目录对比与一键同步：同步后生成 .codex/skills/字幕精修 与 .gemini/skills/字幕精修 软链，且脚本具备可执行权限
    const beforeLocal = await post('skills.localBridge', { op: 'list' }, memberCookie)
    assert.equal(beforeLocal.data.skills['字幕精修'], undefined)

    const syncRes = await post('skills.localBridge', { op: 'syncById', id: customSkillId, slug: '字幕精修' }, memberCookie)
    assert.equal(syncRes.status, 200)
    assert.equal(syncRes.data.contentHash, saved.contentHash)

    const afterLocal = await post('skills.localBridge', { op: 'list' }, memberCookie)
    assert.equal(afterLocal.data.skills['字幕精修'].contentHash, saved.contentHash)

    const scriptStat = await stat(join(localCodexDir, '字幕精修', 'scripts', 'polish.sh'))
    assert.ok((scriptStat.mode & 0o111) !== 0, '同步到本机后脚本应保留可执行权限')
    const geminiLink = await lstat(join(localGeminiDir, '字幕精修'))
    assert.ok(geminiLink.isSymbolicLink(), '应自动在 gemini skills 建立软链接')
  })

  await t.test('内置 Skill 完整包拉取、GitHub 远端新提交检测、解除仓库关联与在线写稿/封面实时联动', async () => {
    const realFetch = globalThis.fetch
    let remoteCommit = '1111111222222233333334444444555555566666'
    let scriptDocContent = '---\nname: huangbai-script\ndescription: v1 线上写稿规范\n---\n# 黄白写稿\n\n第一版完整写稿指令。\n'

    const buildMockScriptRepoZip = () => createZipBuffer([
      { path: 'huangbai-script-main/SKILL.md', data: Buffer.from(scriptDocContent, 'utf8') },
      { path: 'huangbai-script-main/references/style-guide.md', data: Buffer.from('# 风格指南 v1\n', 'utf8') },
      { path: 'huangbai-script-main/references/examples.md', data: Buffer.from('# 案例参考\n', 'utf8') },
    ])

    globalThis.fetch = async (url, init) => {
      const target = String(url)
      if (target === 'https://github.com/huangbai-AI/huangbai-script.git/info/refs?service=git-upload-pack') {
        const body = `001e# service=git-upload-pack\n00000060${remoteCommit} HEAD\0symref=HEAD:refs/heads/main\n003f${remoteCommit} refs/heads/main\n0000`
        return new Response(body, { status: 200 })
      }
      if (target === 'https://codeload.github.com/huangbai-AI/huangbai-script/zip/main') {
        return new Response(buildMockScriptRepoZip(), { status: 200, headers: { 'Content-Type': 'application/zip' } })
      }
      if (/github\.com|codeload\.github\.com|api\.github\.com/.test(target)) {
        return new Response('offline mock', { status: 503 })
      }
      return realFetch(url, init)
    }

    try {
      // 1. 内置 Skill 首次下载：应自动从 GitHub 拉取包含 references 的完整 3 文件包，而不是单文件空壳
      const builtinDl = await realFetch(`${endpoint}?skillDownload=builtin-huangbai-script`, {
        headers: { cookie: memberCookie },
      })
      assert.equal(builtinDl.status, 200)
      const builtinEntries = parseZipBuffer(Buffer.from(await builtinDl.arrayBuffer()))
      assert.deepEqual(builtinEntries.map(e => e.path).sort(), [
        'huangbai-script/SKILL.md',
        'huangbai-script/references/examples.md',
        'huangbai-script/references/style-guide.md',
      ])

      // 2. 模拟黄白向 GitHub 推送了新 commit，触发 checkGithub 严格只读检测差异（绝不静默覆盖），确认拉取后更新云端并联动写稿模块
      remoteCommit = '9999999888888877777776666666555555544444'
      scriptDocContent = '---\nname: huangbai-script\ndescription: v2 最新 GitHub 写稿规范\n---\n# 黄白写稿\n\n第二版实时联动写稿指令。\n'

      const ghCheck = await post('skills.checkGithub', {}, adminCookie)
      assert.equal(ghCheck.status, 200)
      assert.equal(ghCheck.data.readOnly, true)
      assert.equal(ghCheck.data.updatedCount, 0, '只读检查不得直接改写数据库')
      assert.ok(ghCheck.data.pullableNames.includes('写稿'))
      const scriptDiff = ghCheck.data.diffs.find(d => d.id === 'builtin-huangbai-script')
      assert.ok(scriptDiff)
      assert.equal(scriptDiff.direction, 'pull')
      assert.equal(scriptDiff.remoteCommit, '9999999')

      // 用户确认前，工作台在线内容保持第一版未变
      const beforePullMd = await getActiveSkillMarkdown('huangbai-script')
      assert.match(beforePullMd, /第一版完整写稿指令/)

      // 用户确认点击「拉取更新」后才真正同步写入
      const pullSave = await post('skills.save', {
        id: 'builtin-huangbai-script',
        githubUrl: scriptDiff.githubUrl,
        syncGithub: true,
        keepDescription: true,
      }, adminCookie)
      assert.equal(pullSave.status, 200)
      assert.equal(pullSave.data.saved.githubCommit, '9999999')

      // 写稿与在线包文件读取应立即拿到最新 v2 内容
      const liveMd = await getActiveSkillMarkdown('huangbai-script')
      assert.match(liveMd, /第二版实时联动写稿指令/)
      const liveRef = await getActiveSkillEntryText('huangbai-script', 'references/style-guide.md')
      assert.match(liveRef, /风格指南 v1/)
    } finally {
      globalThis.fetch = realFetch
    }

    // 3. 测试关联 GitHub 后通过 clearGithub 彻底解除仓库地址，以及本地包覆盖清空旧 commit
    const bindRes = await post('skills.save', {
      id: customSkillId,
      name: '字幕精修助手',
      githubUrl: 'https://github.com/huangbai-AI/subtitle-polisher',
    }, adminCookie)
    assert.equal(bindRes.data.saved.githubUrl, 'https://github.com/huangbai-AI/subtitle-polisher')

    const clearRes = await post('skills.save', {
      id: customSkillId,
      name: '字幕精修助手',
      clearGithub: true,
    }, adminCookie)
    assert.equal(clearRes.data.saved.githubUrl, '')
    assert.equal(clearRes.data.saved.githubCommit, '')

    // 4. 多人同时编辑并发冲突保护：携带旧的 expectedUpdatedAt 保存会被 409 拦截防止互相覆盖
    const staleRes = await post('skills.save', {
      id: customSkillId,
      name: '并发旧稿覆盖',
      expectedUpdatedAt: customCreatedAt,
    }, adminCookie)
    assert.equal(staleRes.status, 409)
    assert.match(staleRes.data.error, /已被其他成员更新/)
  })

  await t.test('连续更新同一技能，保留当前及前两个安装包', async () => {
    for (let v = 1; v <= 4; v++) {
      const body = createZipBuffer([{ path: '字幕精修/SKILL.md', data: Buffer.from('# 字幕精修助手\n版本' + v) }])
      const staged = await fetch(endpoint + '?skillPackage=1&name=test.zip', {
        method: 'PUT', headers: { cookie: adminCookie, 'Content-Type': 'application/octet-stream' }, body,
      })
      assert.equal(staged.status, 201)
      const res = await post('skills.save', { id: customSkillId, packageToken: (await staged.json()).packageToken }, adminCookie)
      assert.equal(res.status, 200)
    }
    const root = join(directory, 'skill-packages')
    const folder = join(root, 'versions', customSkillId)
    const names = (await readdir(folder)).sort()
    assert.equal(names.length, 2)
    const paths = [...names.map(name => join(folder, name)), join(root, customSkillId + '.zip')]
    for (const [i, path] of paths.entries()) {
      const entries = parseZipBuffer(await readFile(path))
      assert.match(entries.find(file => file.path.endsWith('SKILL.md')).data.toString(), new RegExp('版本' + (i+2)))
    }
  })

  await t.test('删除与恢复内置：删除自定义彻底移除，删除内置不会自动复活但管理员可一键恢复', async () => {
    const delCustom = await post('skills.delete', { id: customSkillId }, adminCookie)
    assert.equal(delCustom.status, 200)
    assert.ok(!delCustom.data.items.some(item => item.id === customSkillId))

    const dlGone = await fetch(`${endpoint}?skillDownload=${encodeURIComponent(customSkillId)}`, { headers: { cookie: adminCookie } })
    assert.equal(dlGone.status, 404)

    const delBuiltin = await post('skills.delete', { id: 'builtin-video-collect' }, adminCookie)
    assert.equal(delBuiltin.status, 200)
    assert.equal(delBuiltin.data.deletedBuiltinCount, 1)
    assert.ok(!delBuiltin.data.items.some(item => item.id === 'builtin-video-collect'))

    const reload = await get('?skills=1&summary=1', adminCookie)
    assert.ok(!reload.data.items.some(item => item.id === 'builtin-video-collect'))

    const restored = await post('skills.restoreBuiltins', {}, adminCookie)
    assert.equal(restored.status, 200)
    assert.equal(restored.data.restored, 1)
    assert.ok(restored.data.items.some(item => item.id === 'builtin-video-collect'))
  })

  await t.test('旧前缀重名拦截、内置仅改脚本保持简洁摘要、小写 skill.md 哈希一致与空白 versionHash 防护', async () => {
    // 1. 新建上传手填旧前缀名称“黄白写稿”，应命中与“写稿”的 409 重名保护
    const dupZip = createZipBuffer([{ path: 'other-script-slug/SKILL.md', data: Buffer.from('# 测试脚本\n说明内容超过十二个字用于测试') }])
    const stagedDup = await fetch(endpoint + '?skillPackage=1&name=other.zip', {
      method: 'PUT', headers: { cookie: adminCookie, 'Content-Type': 'application/octet-stream' }, body: dupZip,
    })
    assert.equal(stagedDup.status, 201)
    const dupToken = (await stagedDup.json()).packageToken
    const dupSave = await post('skills.save', { name: '黄白写稿', packageToken: dupToken }, adminCookie)
    assert.equal(dupSave.status, 409)
    assert.equal(dupSave.data.code, 'SKILL_EXISTS')
    await post('skills.discardStage', { packageToken: dupToken }, adminCookie)

    // 2. 内置 Skill（关联 GitHub 仓库）上传新包：未配令牌时绝不静默假成功且保留临时包；配好令牌后真实推送至 GitHub 默认分支（如 master）并保持 builtin 简洁摘要
    const prevEnvGhToken = process.env.GITHUB_TOKEN
    delete process.env.GITHUB_TOKEN
    const realFetch = globalThis.fetch

    const listBefore = await get('?skills=1', adminCookie)
    assert.equal(listBefore.data.githubAuth.configured, false)
    const coverBuiltin = listBefore.data.items.find(i => i.id === 'builtin-huangbai-cover-and-copy')
    assert.equal(coverBuiltin.descriptionSource, 'builtin')
    const sameMdNewScriptZip = createZipBuffer([
      { path: 'huangbai-cover-and-copy/SKILL.md', data: Buffer.from(coverBuiltin.skillMarkdown, 'utf8') },
      { path: 'huangbai-cover-and-copy/scripts/extra.py', data: Buffer.from('print("v2")\n', 'utf8') },
    ])
    const stagedCover = await realFetch(endpoint + '?skillPackage=1&name=cover.zip', {
      method: 'PUT', headers: { cookie: adminCookie, 'Content-Type': 'application/octet-stream' }, body: sameMdNewScriptZip,
    })
    const coverPkgToken = (await stagedCover.json()).packageToken

    // 未配置令牌时必须报错 422 GITHUB_TOKEN_MISSING，且不消耗 coverPkgToken
    const missingTokRes = await post('skills.save', {
      id: coverBuiltin.id,
      name: coverBuiltin.name,
      category: coverBuiltin.category,
      description: '',
      keepDescription: true,
      packageToken: coverPkgToken,
    }, adminCookie)
    assert.equal(missingTokRes.status, 422)
    assert.equal(missingTokRes.data.code, 'GITHUB_TOKEN_MISSING')

    let coverHeadSha = '606df4e000000000000000000000000000000001'
    const existingMdSha = computeGitBlobSha1(Buffer.from(coverBuiltin.skillMarkdown, 'utf8'))
    const uploadedBlobPaths = []
    let patchedRefSha = ''

    globalThis.fetch = async (url, init = {}) => {
      const target = String(url)
      const method = String(init.method || 'GET').toUpperCase()
      if (target.startsWith('http://127.0.0.1:')) return realFetch(url, init)

      if (target === 'https://api.github.com/user') {
        const auth = init.headers?.Authorization || ''
        if (auth !== 'Bearer ghp_valid_team_token_123456') {
          return new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 })
        }
        return new Response(JSON.stringify({ login: 'huangbai-AI' }), { status: 200 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/huangbai-cover-and-copy' && method === 'GET') {
        return new Response(JSON.stringify({
          full_name: 'huangbai-AI/huangbai-cover-and-copy',
          default_branch: 'master',
          permissions: { admin: true, push: true, pull: true },
        }), { status: 200 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/huangbai-cover-and-copy/git/ref/heads/master' && method === 'GET') {
        return new Response(JSON.stringify({ ref: 'refs/heads/master', object: { sha: coverHeadSha } }), { status: 200 })
      }
      if (target === `https://api.github.com/repos/huangbai-AI/huangbai-cover-and-copy/git/commits/${coverHeadSha}` && method === 'GET') {
        return new Response(JSON.stringify({ sha: coverHeadSha, tree: { sha: 'base_tree_cover_01' } }), { status: 200 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/huangbai-cover-and-copy/git/trees/base_tree_cover_01?recursive=1' && method === 'GET') {
        return new Response(JSON.stringify({
          sha: 'base_tree_cover_01',
          truncated: false,
          tree: [
            { path: 'SKILL.md', mode: '100644', type: 'blob', sha: existingMdSha },
            { path: 'old-obsolete.txt', mode: '100644', type: 'blob', sha: 'deadbeef00000000000000000000000000000000' },
          ],
        }), { status: 200 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/huangbai-cover-and-copy/git/blobs' && method === 'POST') {
        const payload = JSON.parse(init.body)
        const raw = Buffer.from(payload.content, 'base64')
        uploadedBlobPaths.push(raw.toString('utf8'))
        return new Response(JSON.stringify({ sha: computeGitBlobSha1(raw) }), { status: 201 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/huangbai-cover-and-copy/git/trees' && method === 'POST') {
        const payload = JSON.parse(init.body)
        assert.equal(payload.base_tree, 'base_tree_cover_01')
        // SKILL.md 未变化不应重复传，extra.py 应为可执行 100755，old-obsolete.txt 应标 sha: null 删除
        assert.ok(payload.tree.some(n => n.path === 'scripts/extra.py' && n.mode === '100755' && n.sha))
        assert.ok(payload.tree.some(n => n.path === 'old-obsolete.txt' && n.sha === null))
        assert.ok(!payload.tree.some(n => n.path === 'SKILL.md'))
        return new Response(JSON.stringify({ sha: 'new_tree_cover_02' }), { status: 201 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/huangbai-cover-and-copy/git/commits' && method === 'POST') {
        const payload = JSON.parse(init.body)
        assert.equal(payload.tree, 'new_tree_cover_02')
        assert.deepEqual(payload.parents, [coverHeadSha])
        return new Response(JSON.stringify({ sha: 'a8c9d0e11223344556677889900aabbccddeeff2' }), { status: 201 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/huangbai-cover-and-copy/git/refs/heads/master' && method === 'PATCH') {
        const payload = JSON.parse(init.body)
        patchedRefSha = payload.sha
        coverHeadSha = payload.sha
        return new Response(JSON.stringify({ ref: 'refs/heads/master', object: { sha: payload.sha } }), { status: 200 })
      }
      if (target === 'https://github.com/huangbai-AI/huangbai-cover-and-copy.git/info/refs?service=git-upload-pack') {
        const body = `001e# service=git-upload-pack\n00000062${coverHeadSha} HEAD\0symref=HEAD:refs/heads/master\n0041${coverHeadSha} refs/heads/master\n0000`
        return new Response(body, { status: 200 })
      }
      return new Response(JSON.stringify({ message: 'unexpected ' + method + ' ' + target }), { status: 500 })
    }

    try {
      // 无效令牌保存被拦截
      const badTok = await post('skills.setGithubToken', { token: 'ghp_wrong_token_000000' }, adminCookie)
      assert.equal(badTok.status, 422)
      assert.equal(badTok.data.code, 'GITHUB_AUTH_FAILED')

      // 保存有效团队令牌（且读取接口绝不回传明文 token）
      const okTok = await post('skills.setGithubToken', { token: 'ghp_valid_team_token_123456' }, adminCookie)
      assert.equal(okTok.status, 200)
      assert.equal(okTok.data.githubAuth.configured, true)
      assert.equal(okTok.data.githubAuth.owner, 'huangbai-AI')
      assert.equal(okTok.data.githubAuth.token, undefined)
      assert.doesNotMatch(JSON.stringify(okTok.data), /ghp_valid_team_token_123456/)

      // 直接复用刚才未过期的 coverPkgToken 重试保存：成功推送到 GitHub master 分支！
      const coverSave = await post('skills.save', {
        id: coverBuiltin.id,
        name: coverBuiltin.name,
        category: coverBuiltin.category,
        description: '',
        keepDescription: true,
        packageToken: coverPkgToken,
      }, adminCookie)
      assert.equal(coverSave.status, 200)
      assert.equal(coverSave.data.saved.descriptionSource, 'builtin')
      assert.equal(coverSave.data.githubSync?.pushed, true)
      assert.equal(coverSave.data.githubSync?.branch, 'master')
      assert.equal(coverSave.data.saved.githubCommit, 'a8c9d0e')
      assert.equal(patchedRefSha, 'a8c9d0e11223344556677889900aabbccddeeff2')
      assert.equal(uploadedBlobPaths.length, 1, '未改动的 SKILL.md 应直接复用远端 SHA，仅上传新增的 extra.py')

      // 紧接着触发 checkGithub：对单个已推送仓库核对 commit 一致，绝不反向回滚刚上传的新版本
      const afterRead = await get('?skills=1', adminCookie)
      const latestCover = afterRead.data.items.find(i => i.id === coverBuiltin.id)
      assert.equal(latestCover.githubCommit, 'a8c9d0e')
      assert.ok(latestCover.files.includes('scripts/extra.py'))
    } finally {
      globalThis.fetch = realFetch
      if (prevEnvGhToken !== undefined) process.env.GITHUB_TOKEN = prevEnvGhToken
      else delete process.env.GITHUB_TOKEN
    }

    // 3. 本地目录仅含小写 skill.md 时，list 与 packLocal 的 contentHash 完全一致，且 markSynced 忽略纯空白 versionHash
    const lowerDir = join(localCodexDir, 'lower-case-skill')
    await mkdir(lowerDir, { recursive: true })
    await writeFile(join(lowerDir, 'skill.md'), '---\nname: lower-case-skill\ndescription: 小写文件名一致性验证\n---\n# 小写技能\n')
    const listLower = await post('skills.localBridge', { op: 'list' }, adminCookie)
    const packLower = await post('skills.localBridge', { op: 'packLocal', slug: 'lower-case-skill' }, adminCookie)
    assert.equal(listLower.data.skills['lower-case-skill'].contentHash, packLower.data.contentHash)

    const markBlank = await post('skills.localBridge', { op: 'markSynced', slug: 'lower-case-skill', versionHash: '   ' }, adminCookie)
    assert.equal(markBlank.status, 200)
    assert.equal(markBlank.data.syncedHash, packLower.data.contentHash)
  })

  await t.test('GitHub 双向同步全链路：新建自动建库、子目录隔离推送、无差异免空提交、无权限防假成功与历史未推包一键补推', async () => {
    const realFetch = globalThis.fetch
    let repoCreated = false
    let emptyBootstrapped = false
    let newRepoHeadSha = ''
    let headTreeSha = 'tree_empty'
    const treesBySha = new Map([['tree_empty', []]])
    let treeSeq = 0
    let failNextRefUpdate = false
    let forbidPush = false

    globalThis.fetch = async (url, init = {}) => {
      const target = String(url)
      const method = String(init.method || 'GET').toUpperCase()
      if (target.startsWith('http://127.0.0.1:')) return realFetch(url, init)

      if (target === 'https://api.github.com/user') {
        return new Response(JSON.stringify({ login: 'huangbai-AI' }), { status: 200 })
      }
      // A. 新仓库 brand-new-skill 生命周期（404 -> POST /user/repos -> 0-commit 409 -> PUT contents -> tree/commit/ref）
      if (target === 'https://api.github.com/repos/huangbai-AI/brand-new-skill' && method === 'GET') {
        if (!repoCreated) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 })
        return new Response(JSON.stringify({
          full_name: 'huangbai-AI/brand-new-skill',
          default_branch: 'main',
          permissions: { push: !forbidPush },
        }), { status: 200 })
      }
      if (target === 'https://api.github.com/user/repos' && method === 'POST') {
        const body = JSON.parse(init.body)
        assert.equal(body.name, 'brand-new-skill')
        repoCreated = true
        return new Response(JSON.stringify({
          full_name: 'huangbai-AI/brand-new-skill',
          default_branch: 'main',
          permissions: { push: true },
        }), { status: 201 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/brand-new-skill/git/ref/heads/main' && method === 'GET') {
        if (!emptyBootstrapped) {
          return new Response(JSON.stringify({ message: 'Git Repository is empty.' }), { status: 409 })
        }
        return new Response(JSON.stringify({ ref: 'refs/heads/main', object: { sha: newRepoHeadSha } }), { status: 200 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/brand-new-skill/contents/SKILL.md' && method === 'PUT') {
        emptyBootstrapped = true
        newRepoHeadSha = '1111111000000000000000000000000000000000'
        headTreeSha = 'tree_boot'
        treesBySha.set(headTreeSha, [])
        return new Response(JSON.stringify({ commit: { sha: newRepoHeadSha } }), { status: 201 })
      }
      if (target.startsWith('https://api.github.com/repos/huangbai-AI/brand-new-skill/git/commits/') && method === 'GET') {
        return new Response(JSON.stringify({ sha: newRepoHeadSha, tree: { sha: headTreeSha } }), { status: 200 })
      }
      if (target.startsWith('https://api.github.com/repos/huangbai-AI/brand-new-skill/git/trees/') && method === 'GET') {
        const reqTreeSha = target.split('/git/trees/')[1].split('?')[0]
        return new Response(JSON.stringify({ sha: reqTreeSha, truncated: false, tree: treesBySha.get(reqTreeSha) || [] }), { status: 200 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/brand-new-skill/git/blobs' && method === 'POST') {
        const raw = Buffer.from(JSON.parse(init.body).content, 'base64')
        return new Response(JSON.stringify({ sha: computeGitBlobSha1(raw) }), { status: 201 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/brand-new-skill/git/trees' && method === 'POST') {
        const body = JSON.parse(init.body)
        const nextSha = `tree_new_repo_${++treeSeq}`
        if (!body.base_tree) {
          treesBySha.set(nextSha, body.tree.map(n => ({ ...n })))
        } else {
          const baseItems = treesBySha.get(body.base_tree) || []
          const map = new Map(baseItems.map(n => [n.path, n]))
          for (const n of body.tree) {
            if (n.sha === null) map.delete(n.path)
            else map.set(n.path, n)
          }
          treesBySha.set(nextSha, [...map.values()])
        }
        return new Response(JSON.stringify({ sha: nextSha }), { status: 201 })
      }
      const commitsTreeBySha = globalThis.__testCommitsTree || (globalThis.__testCommitsTree = new Map())
      if (target === 'https://api.github.com/repos/huangbai-AI/brand-new-skill/git/commits' && method === 'POST') {
        const body = JSON.parse(init.body)
        const cSha = `c3d4e5f000000000000000000000000000000${String(100 + treeSeq)}`
        commitsTreeBySha.set(cSha, body.tree)
        return new Response(JSON.stringify({ sha: cSha }), { status: 201 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/brand-new-skill/git/refs/heads/main' && method === 'PATCH') {
        if (failNextRefUpdate) {
          return new Response(JSON.stringify({ message: 'Internal Server Error' }), { status: 500 })
        }
        newRepoHeadSha = JSON.parse(init.body).sha
        if (commitsTreeBySha.has(newRepoHeadSha)) {
          headTreeSha = commitsTreeBySha.get(newRepoHeadSha)
        }
        return new Response(JSON.stringify({ ref: 'refs/heads/main', object: { sha: newRepoHeadSha } }), { status: 200 })
      }

      // B. Monorepo 带斜杠分支 + 子目录推送（不误删子目录外的根文件）
      if (target === 'https://api.github.com/repos/huangbai-AI/team-monorepo' && method === 'GET') {
        return new Response(JSON.stringify({ full_name: 'huangbai-AI/team-monorepo', default_branch: 'main', permissions: { push: true } }), { status: 200 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/team-monorepo/git/matching-refs/heads/' && method === 'GET') {
        return new Response(JSON.stringify([{ ref: 'refs/heads/feat/v2', object: { sha: '7777777000000000000000000000000000000000' } }]), { status: 200 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/team-monorepo/git/ref/heads/feat/v2' && method === 'GET') {
        return new Response(JSON.stringify({ ref: 'refs/heads/feat/v2', object: { sha: '7777777000000000000000000000000000000000' } }), { status: 200 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/team-monorepo/git/commits/7777777000000000000000000000000000000000' && method === 'GET') {
        return new Response(JSON.stringify({ sha: '7777777000000000000000000000000000000000', tree: { sha: 'mono_tree_1' } }), { status: 200 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/team-monorepo/git/trees/mono_tree_1?recursive=1' && method === 'GET') {
        return new Response(JSON.stringify({
          sha: 'mono_tree_1',
          truncated: false,
          tree: [
            { path: 'README.md', mode: '100644', type: 'blob', sha: '1111111111111111111111111111111111111111' },
            { path: 'skills/sub-skill/old.py', mode: '100644', type: 'blob', sha: '2222222222222222222222222222222222222222' },
          ],
        }), { status: 200 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/team-monorepo/git/blobs' && method === 'POST') {
        const raw = Buffer.from(JSON.parse(init.body).content, 'base64')
        return new Response(JSON.stringify({ sha: computeGitBlobSha1(raw) }), { status: 201 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/team-monorepo/git/trees' && method === 'POST') {
        const body = JSON.parse(init.body)
        assert.equal(body.base_tree, 'mono_tree_1')
        assert.ok(body.tree.some(n => n.path === 'skills/sub-skill/SKILL.md' && n.sha))
        assert.ok(body.tree.some(n => n.path === 'skills/sub-skill/old.py' && n.sha === null))
        assert.ok(!body.tree.some(n => n.path === 'README.md'), '子目录推送绝不能改动或删除仓库根目录其他文件')
        return new Response(JSON.stringify({ sha: 'mono_tree_2' }), { status: 201 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/team-monorepo/git/commits' && method === 'POST') {
        return new Response(JSON.stringify({ sha: '8888888000000000000000000000000000000888' }), { status: 201 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/team-monorepo/git/refs/heads/feat/v2' && method === 'PATCH') {
        return new Response(JSON.stringify({ ref: 'refs/heads/feat/v2', object: { sha: '8888888000000000000000000000000000000888' } }), { status: 200 })
      }
      return new Response(JSON.stringify({ message: 'unhandled ' + method + ' ' + target }), { status: 500 })
    }

    try {
      const newPkgZip = createZipBuffer([
        { path: 'brand-new-skill/SKILL.md', data: Buffer.from('---\nname: brand-new-skill\ndescription: 全新上传并建库同步技能\n---\n# 全新技能 v1\n') },
        { path: 'brand-new-skill/scripts/helper.sh', data: Buffer.from('#!/bin/sh\necho ok\n') },
      ])
      const stNew = await realFetch(endpoint + '?skillPackage=1&name=new.zip', {
        method: 'PUT', headers: { cookie: adminCookie, 'Content-Type': 'application/octet-stream' }, body: newPkgZip,
      })
      const newPkgToken = (await stNew.json()).packageToken

      // 1. 仓库尚不存在且未传 createGithubRepo 时返回 404 GITHUB_REPO_NOT_FOUND，且保留 newPkgToken
      const notFoundRes = await post('skills.save', {
        packageToken: newPkgToken,
        githubUrl: 'https://github.com/huangbai-AI/brand-new-skill',
      }, adminCookie)
      assert.equal(notFoundRes.status, 404)
      assert.equal(notFoundRes.data.code, 'GITHUB_REPO_NOT_FOUND')

      // 2. 用户确认 createGithubRepo: true -> 自动建库、初始化空仓并一次性推送多文件提交
      const createdRes = await post('skills.save', {
        packageToken: newPkgToken,
        githubUrl: 'https://github.com/huangbai-AI/brand-new-skill',
        createGithubRepo: true,
      }, adminCookie)
      assert.equal(createdRes.status, 200)
      assert.equal(createdRes.data.githubSync?.pushed, true)
      assert.equal(createdRes.data.saved.githubCommit, 'c3d4e5f')
      const newSkillId = createdRes.data.saved.id

      // 3. 完全相同的内容使用 pushToGithub 再次推送 -> 识别树无差异 alreadyUpToDate，不产生空提交
      const noopPush = await post('skills.save', {
        id: newSkillId,
        pushToGithub: true,
      }, adminCookie)
      assert.equal(noopPush.status, 200)
      assert.equal(noopPush.data.githubSync?.pushed, false)
      assert.equal(noopPush.data.githubSync?.alreadyUpToDate, true)
      assert.equal(noopPush.data.saved.githubCommit, 'c3d4e5f')

      // 4. GitHub 远端故障或无权限（push=false / 500）时绝不静默假成功，工作台原包与原记录毫发无损
      const v2Zip = createZipBuffer([
        { path: 'brand-new-skill/SKILL.md', data: Buffer.from('---\nname: brand-new-skill\ndescription: 全新上传并建库同步技能\n---\n# 故障测试版 v2\n') },
        { path: 'brand-new-skill/scripts/helper.sh', data: Buffer.from('#!/bin/sh\necho v2\n') },
      ])
      const stV2 = await realFetch(endpoint + '?skillPackage=1&name=v2.zip', {
        method: 'PUT', headers: { cookie: adminCookie, 'Content-Type': 'application/octet-stream' }, body: v2Zip,
      })
      const v2Token = (await stV2.json()).packageToken

      forbidPush = true
      const noPermRes = await post('skills.save', { id: newSkillId, packageToken: v2Token }, adminCookie)
      assert.equal(noPermRes.status, 422)
      assert.equal(noPermRes.data.code, 'GITHUB_NO_PUSH_PERMISSION')
      forbidPush = false

      failNextRefUpdate = true
      const refErrRes = await post('skills.save', { id: newSkillId, packageToken: v2Token }, adminCookie)
      assert.equal(refErrRes.status, 502)
      assert.equal(refErrRes.data.code, 'GITHUB_PUSH_FAILED')
      failNextRefUpdate = false

      // 核验失败后工作台中的记录仍是 v1（绝未假成功写入 v2）
      const checkStillV1 = await get(`?skillDetail=${encodeURIComponent(newSkillId)}`, memberCookie)
      assert.match(checkStillV1.data.item.skillMarkdown, /全新技能 v1/)
      assert.equal(checkStillV1.data.item.githubCommit, 'c3d4e5f')

      // 故障恢复后复用同一 v2Token 重试立即成功
      const retryOk = await post('skills.save', { id: newSkillId, packageToken: v2Token }, adminCookie)
      assert.equal(retryOk.status, 200)
      assert.equal(retryOk.data.githubSync?.pushed, true)
      assert.match(retryOk.data.saved.skillMarkdown, /故障测试版 v2/)

      // 5. Monorepo 斜杠分支 + 子目录推送成功且精准清理子目录内旧文件
      const monoZip = createZipBuffer([
        { path: 'sub-skill/SKILL.md', data: Buffer.from('---\nname: sub-skill\ndescription: 子目录同步技能说明\n---\n# 子目录技能\n') },
      ])
      const stMono = await realFetch(endpoint + '?skillPackage=1&name=mono.zip', {
        method: 'PUT', headers: { cookie: adminCookie, 'Content-Type': 'application/octet-stream' }, body: monoZip,
      })
      const monoSave = await post('skills.save', {
        packageToken: (await stMono.json()).packageToken,
        githubUrl: 'https://github.com/huangbai-AI/team-monorepo/tree/feat/v2/skills/sub-skill',
      }, adminCookie)
      assert.equal(monoSave.status, 200)
      assert.equal(monoSave.data.githubSync?.pushed, true)
      assert.equal(monoSave.data.githubSync?.branch, 'feat/v2')
      assert.equal(monoSave.data.saved.githubCommit, '8888888')
      assert.equal(monoSave.data.saved.githubUrl, 'https://github.com/huangbai-AI/team-monorepo/tree/feat/v2/skills/sub-skill')

      // 6. QA-T10-B1 回归：先上传纯本地包（无 githubUrl），之后在本地替换模式下补绑 GitHub 仓库并推送已存包（无需重传 zip）
      const backfillZip = createZipBuffer([
        { path: 'backfill-push/SKILL.md', data: Buffer.from('---\nname: backfill-push\ndescription: 已存包补绑仓库同步测试\n---\n# 补推测试正文\n') },
        { path: 'backfill-push/scripts/go.sh', data: Buffer.from('#!/bin/sh\necho backfill\n') },
      ])
      const stBackfill = await realFetch(endpoint + '?skillPackage=1&name=backfill.zip', {
        method: 'PUT', headers: { cookie: adminCookie, 'Content-Type': 'application/octet-stream' }, body: backfillZip,
      })
      const localOnlySave = await post('skills.save', {
        packageToken: (await stBackfill.json()).packageToken,
      }, adminCookie)
      assert.equal(localOnlySave.status, 200)
      const backfillId = localOnlySave.data.saved.id
      const origBackfillHash = localOnlySave.data.saved.contentHash
      assert.ok(origBackfillHash)

      // 重置模拟建库状态用于测试补绑不存在仓库 -> 404 拦截且绝不销毁原包 -> createGithubRepo 推送成功
      repoCreated = false
      emptyBootstrapped = false
      newRepoHeadSha = ''
      headTreeSha = 'tree_empty'
      treesBySha.clear()
      treesBySha.set('tree_empty', [])

      const bind404 = await post('skills.save', {
        id: backfillId,
        name: localOnlySave.data.saved.name,
        category: localOnlySave.data.saved.category,
        keepDescription: true,
        pushToGithub: true,
        githubUrl: 'https://github.com/huangbai-AI/brand-new-skill',
      }, adminCookie)
      assert.equal(bind404.status, 404)
      assert.equal(bind404.data.code, 'GITHUB_REPO_NOT_FOUND')

      const stillIntact = await get(`?skillDetail=${encodeURIComponent(backfillId)}`, memberCookie)
      assert.equal(stillIntact.data.item.contentHash, origBackfillHash, '404 拦截后原云端包哈希绝不能被清空')
      assert.match(stillIntact.data.item.skillMarkdown, /补推测试正文/, '原指令正文绝不能被销毁')
      assert.equal(stillIntact.data.item.fileCount, 2)

      const bindCreateOk = await post('skills.save', {
        id: backfillId,
        name: localOnlySave.data.saved.name,
        category: localOnlySave.data.saved.category,
        keepDescription: true,
        pushToGithub: true,
        createGithubRepo: true,
        githubUrl: 'https://github.com/huangbai-AI/brand-new-skill',
      }, adminCookie)
      assert.equal(bindCreateOk.status, 200)
      assert.equal(bindCreateOk.data.githubSync?.pushed, true)
      assert.equal(bindCreateOk.data.saved.githubUrl, 'https://github.com/huangbai-AI/brand-new-skill')
      assert.ok(bindCreateOk.data.saved.githubCommit)
      assert.equal(bindCreateOk.data.saved.contentHash, origBackfillHash)
      assert.match(bindCreateOk.data.saved.skillMarkdown, /补推测试正文/)
    } finally {
      globalThis.fetch = realFetch
    }
  })

  await t.test('线上历史未推包哈希自愈、后台防旧提交回滚、空仓禁强推自动快进补推与大二进制文件分批推送', async () => {
    const realFetch = globalThis.fetch
    // 1. 构造线上真实历史现场：
    // - builtin-huangbai-cover-and-copy 已落盘新包（githubCommit=""，远端仍有旧提交 old_cover_sha）
    // - builtin-short-video-cover-generator 已落盘含 >2MB 大文件的包（contentHash="" 缺失、githubCommit=""，远端为 0 提交空仓且禁止 force push）
    const pkgDir = join(directory, 'skill-packages')
    await mkdir(pkgDir, { recursive: true })

    const newerLocalCoverZip = createZipBuffer([
      {
        path: 'huangbai-cover-and-copy/SKILL.md',
        data: Buffer.from('---\nname: huangbai-cover-and-copy\ndescription: 线上待补推新版封面指令\n---\n# 封面设计与文案新版未推稿\n', 'utf8'),
      },
      {
        path: 'huangbai-cover-and-copy/assets/ref.txt',
        data: Buffer.from('newer-local-workbench-asset\n', 'utf8'),
      },
    ])
    const bigFontBytes = Buffer.alloc(2.3 * 1024 * 1024, 0x42) // > 2 MB binary asset to exercise largeBlobs batching
    const emptyRepoCoverZip = createZipBuffer([
      {
        path: 'short-video-cover-generator/SKILL.md',
        data: Buffer.from('---\nname: short-video-cover-generator\ndescription: 独立创意封面含大字体包\n---\n# 短视频独立创意封面完整版\n', 'utf8'),
      },
      {
        path: 'short-video-cover-generator/assets/SourceHanSans.otf',
        data: bigFontBytes,
      },
    ])

    await writeFile(join(pkgDir, 'builtin-huangbai-cover-and-copy.zip'), newerLocalCoverZip)
    await writeFile(join(pkgDir, 'builtin-short-video-cover-generator.zip'), emptyRepoCoverZip)

    const { data: rawSkillsDoc, etag } = await rawReadJson('skills.json', { items: [] }, true)
    rawSkillsDoc.items = rawSkillsDoc.items.map(it => {
      if (it.id === 'builtin-huangbai-cover-and-copy') {
        return { ...it, githubCommit: '', contentHash: '', updatedAt: '2026-12-28T12:42:42.199Z' }
      }
      if (it.id === 'builtin-short-video-cover-generator') {
        return { ...it, githubCommit: '', contentHash: '', updatedAt: '2026-12-03T03:34:31.997Z' }
      }
      return it
    })
    await rawWriteJson('skills.json', rawSkillsDoc, etag)

    // 首次读取自动回填两个历史落盘包的真实 contentHash
    const hydratedRead = await get('?skills=1', adminCookie)
    assert.equal(hydratedRead.status, 200)
    const hydCover = hydratedRead.data.items.find(i => i.id === 'builtin-huangbai-cover-and-copy')
    const hydShort = hydratedRead.data.items.find(i => i.id === 'builtin-short-video-cover-generator')
    assert.ok(hydCover.contentHash, '已落盘包缺少 contentHash 时应自动回填')
    assert.ok(hydShort.contentHash, '27MB 创意封面历史包缺少 contentHash 时应自动回填')
    assert.equal(hydCover.githubCommit, '')
    assert.equal(hydShort.githubCommit, '')

    const origCoverHash = hydCover.contentHash
    const origShortHash = hydShort.contentHash

    let coverRemoteHead = '606df4e000000000000000000000000000009999'
    let shortBootstrapped = false
    let shortRemoteHead = ''
    let shortHeadTree = 'short_tree_0'
    const shortTrees = new Map([['short_tree_0', []]])
    const shortCommitParents = []
    let sawForceRejected = false
    let largeBlobUploaded = false

    const oldRemoteCoverZip = createZipBuffer([
      {
        path: 'huangbai-cover-and-copy-master/SKILL.md',
        data: Buffer.from('---\nname: huangbai-cover-and-copy\ndescription: 远端十二月初旧版\n---\n# 远端旧版封面\n', 'utf8'),
      },
    ])

    globalThis.fetch = async (url, init = {}) => {
      const target = String(url)
      const method = String(init.method || 'GET').toUpperCase()
      if (target.startsWith('http://127.0.0.1:')) return realFetch(url, init)

      if (target === 'https://api.github.com/user') {
        return new Response(JSON.stringify({ login: 'huangbai-AI' }), { status: 200 })
      }

      // 1) huangbai-cover-and-copy (existing master branch with stale remote commit)
      if (target === 'https://github.com/huangbai-AI/huangbai-cover-and-copy.git/info/refs?service=git-upload-pack') {
        const body = `001e# service=git-upload-pack\n00000062${coverRemoteHead} HEAD\0symref=HEAD:refs/heads/master\n0041${coverRemoteHead} refs/heads/master\n0000`
        return new Response(body, { status: 200 })
      }
      if (target === 'https://codeload.github.com/huangbai-AI/huangbai-cover-and-copy/zip/master') {
        return new Response(oldRemoteCoverZip, { status: 200, headers: { 'Content-Type': 'application/zip' } })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/huangbai-cover-and-copy' && method === 'GET') {
        return new Response(JSON.stringify({
          full_name: 'huangbai-AI/huangbai-cover-and-copy',
          default_branch: 'master',
          permissions: { push: true },
        }), { status: 200 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/huangbai-cover-and-copy/git/ref/heads/master' && method === 'GET') {
        return new Response(JSON.stringify({ ref: 'refs/heads/master', object: { sha: coverRemoteHead } }), { status: 200 })
      }
      if (target === `https://api.github.com/repos/huangbai-AI/huangbai-cover-and-copy/git/commits/${coverRemoteHead}` && method === 'GET') {
        return new Response(JSON.stringify({ sha: coverRemoteHead, tree: { sha: 'old_cover_tree' } }), { status: 200 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/huangbai-cover-and-copy/git/trees/old_cover_tree?recursive=1' && method === 'GET') {
        return new Response(JSON.stringify({ sha: 'old_cover_tree', truncated: false, tree: [] }), { status: 200 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/huangbai-cover-and-copy/git/blobs' && method === 'POST') {
        const raw = Buffer.from(JSON.parse(init.body).content, 'base64')
        return new Response(JSON.stringify({ sha: computeGitBlobSha1(raw) }), { status: 201 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/huangbai-cover-and-copy/git/trees' && method === 'POST') {
        return new Response(JSON.stringify({ sha: 'pushed_cover_tree_v2' }), { status: 201 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/huangbai-cover-and-copy/git/commits' && method === 'POST') {
        return new Response(JSON.stringify({ sha: 'f1e2d3c44556677889900aabbccddeeff1122334' }), { status: 201 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/huangbai-cover-and-copy/git/refs/heads/master' && method === 'PATCH') {
        coverRemoteHead = JSON.parse(init.body).sha
        return new Response(JSON.stringify({ ref: 'refs/heads/master', object: { sha: coverRemoteHead } }), { status: 200 })
      }

      // 2) short-video-cover-generator-skill (0-commit empty repo + force-push ruleset block + >2MB blob)
      if (target === 'https://github.com/huangbai-AI/short-video-cover-generator-skill.git/info/refs?service=git-upload-pack') {
        if (!shortBootstrapped) return new Response('001e# service=git-upload-pack\n0000', { status: 200 })
        const body = `001e# service=git-upload-pack\n00000060${shortRemoteHead} HEAD\0symref=HEAD:refs/heads/main\n003f${shortRemoteHead} refs/heads/main\n0000`
        return new Response(body, { status: 200 })
      }
      if (target.startsWith('https://codeload.github.com/huangbai-AI/short-video-cover-generator-skill/zip/')) {
        return new Response('Not Found', { status: 404 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/short-video-cover-generator-skill' && method === 'GET') {
        return new Response(JSON.stringify({
          full_name: 'huangbai-AI/short-video-cover-generator-skill',
          default_branch: 'main',
          permissions: { push: true },
        }), { status: 200 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/short-video-cover-generator-skill/commits/main' && method === 'GET') {
        if (!shortBootstrapped) {
          return new Response(JSON.stringify({ message: 'Git Repository is empty.' }), { status: 409 })
        }
        return new Response(JSON.stringify({ sha: shortRemoteHead }), { status: 200 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/short-video-cover-generator-skill/git/ref/heads/main' && method === 'GET') {
        if (!shortBootstrapped) {
          return new Response(JSON.stringify({ message: 'Git Repository is empty.' }), { status: 409 })
        }
        return new Response(JSON.stringify({ ref: 'refs/heads/main', object: { sha: shortRemoteHead } }), { status: 200 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/short-video-cover-generator-skill/contents/SKILL.md' && method === 'PUT') {
        shortBootstrapped = true
        shortRemoteHead = '2222222000000000000000000000000000000222'
        shortHeadTree = 'short_tree_boot'
        shortTrees.set(shortHeadTree, [])
        return new Response(JSON.stringify({ commit: { sha: shortRemoteHead } }), { status: 201 })
      }
      if (target.startsWith('https://api.github.com/repos/huangbai-AI/short-video-cover-generator-skill/git/commits/') && method === 'GET') {
        return new Response(JSON.stringify({ sha: shortRemoteHead, tree: { sha: shortHeadTree } }), { status: 200 })
      }
      if (target.startsWith('https://api.github.com/repos/huangbai-AI/short-video-cover-generator-skill/git/trees/') && method === 'GET') {
        return new Response(JSON.stringify({ sha: shortHeadTree, truncated: false, tree: shortTrees.get(shortHeadTree) || [] }), { status: 200 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/short-video-cover-generator-skill/git/blobs' && method === 'POST') {
        const raw = Buffer.from(JSON.parse(init.body).content, 'base64')
        if (raw.length > 2 * 1024 * 1024) largeBlobUploaded = true
        return new Response(JSON.stringify({ sha: computeGitBlobSha1(raw) }), { status: 201 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/short-video-cover-generator-skill/git/trees' && method === 'POST') {
        shortTrees.set('short_tree_full', JSON.parse(init.body).tree)
        return new Response(JSON.stringify({ sha: 'short_tree_full' }), { status: 201 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/short-video-cover-generator-skill/git/commits' && method === 'POST') {
        const body = JSON.parse(init.body)
        shortCommitParents.push(body.parents)
        const cSha = body.parents?.length
          ? 'd9c8b7a000000000000000000000000000000999'
          : '0000000111111111111111111111111111111000'
        return new Response(JSON.stringify({ sha: cSha }), { status: 201 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/short-video-cover-generator-skill/git/refs/heads/main' && method === 'PATCH') {
        const body = JSON.parse(init.body)
        if (body.force) {
          sawForceRejected = true
          return new Response(JSON.stringify({ message: 'Repository rule violations found: Cannot force-push to this branch' }), { status: 422 })
        }
        shortRemoteHead = body.sha
        shortHeadTree = 'short_tree_full'
        return new Response(JSON.stringify({ ref: 'refs/heads/main', object: { sha: shortRemoteHead } }), { status: 200 })
      }

      // 其他内置仓库模拟网络不可达以便聚焦验证这两个待补推项
      return new Response('offline', { status: 503 })
    }

    try {
      // A. 后台非强制检查（force: false）：绝不能用远端旧包回滚未推送的工作台新版，且 0 提交空仓不应把本地已存包刷坏
      await checkGithubSkillUpdates({ force: false, actor: adminSignIn.data.user })
      const afterBg = await get('?skills=1', adminCookie)
      const bgCover = afterBg.data.items.find(i => i.id === 'builtin-huangbai-cover-and-copy')
      const bgShort = afterBg.data.items.find(i => i.id === 'builtin-short-video-cover-generator')
      assert.equal(bgCover.contentHash, origCoverHash, '后台检查绝不能用远端旧提交回滚工作台未推新包')
      assert.equal(bgCover.githubCommit, '', '未推送前保持 githubCommit 为空以便前端显示“未推 GitHub · 立即推送”')
      assert.match(bgCover.skillMarkdown, /封面设计与文案新版未推稿/)
      assert.equal(bgShort.contentHash, origShortHash)
      assert.equal(bgShort.githubCommit, '')

      // B. 手动点击「检查 GitHub」（skills.checkGithub -> force: true）：严格只读列出两个未推送差异项，绝不自动反向推包！
      const manualCheck = await post('skills.checkGithub', {}, adminCookie)
      assert.equal(manualCheck.status, 200)
      assert.equal(manualCheck.data.readOnly, true)
      assert.equal(manualCheck.data.pushedCount, 0, '只读检查绝不能反向自动推送到 GitHub')
      assert.equal(manualCheck.data.updatedCount, 0, '只读检查绝不能静默覆盖工作台包')
      assert.equal(shortBootstrapped, false, '确认前远端空仓不得被写入任何提交')
      assert.equal(coverRemoteHead, '606df4e000000000000000000000000000009999', '确认前远端分支指针不得被修改')
      assert.ok(manualCheck.data.unpushedNames.includes('封面设计与文案'))
      assert.ok(manualCheck.data.unpushedNames.includes('短视频独立创意封面'))
      assert.equal(
        manualCheck.data.diffs.find(d => d.id === 'builtin-huangbai-cover-and-copy')?.direction,
        'push',
      )
      assert.equal(
        manualCheck.data.diffs.find(d => d.id === 'builtin-short-video-cover-generator')?.direction,
        'push',
      )

      // C. 用户在差异清单确认点击「推送到 GitHub」后，才真正执行推送写入
      const pushCoverRes = await post('skills.save', {
        id: 'builtin-huangbai-cover-and-copy',
        pushToGithub: true,
      }, adminCookie)
      assert.equal(pushCoverRes.status, 200)
      assert.equal(pushCoverRes.data.saved.githubCommit, 'f1e2d3c')
      assert.equal(pushCoverRes.data.saved.contentHash, origCoverHash)

      const pushShortRes = await post('skills.save', {
        id: 'builtin-short-video-cover-generator',
        pushToGithub: true,
      }, adminCookie)
      assert.equal(pushShortRes.status, 200)
      assert.equal(sawForceRejected, true, '应命中空仓禁止 force push 分支并自动回退为快进子提交')
      assert.equal(largeBlobUploaded, true, '超过 2MB 的二进制大文件应走分批大文件通道成功上传')
      assert.equal(shortCommitParents.length, 2)
      assert.deepEqual(shortCommitParents[1], ['2222222000000000000000000000000000000222'])
      assert.equal(pushShortRes.data.saved.githubCommit, 'd9c8b7a')
      assert.equal(pushShortRes.data.saved.contentHash, origShortHash)

      // 推送完成后再次只读检查这两个仓库：已无待推送差异
      const verifyAfterPush = await post('skills.checkGithub', {}, adminCookie)
      assert.ok(!verifyAfterPush.data.diffs.some(d => d.id === 'builtin-huangbai-cover-and-copy'))
      assert.ok(!verifyAfterPush.data.diffs.some(d => d.id === 'builtin-short-video-cover-generator'))
    } finally {
      globalThis.fetch = realFetch
    }
  })

  await t.test('决策 5 专项：换文件强制清空残留旧仓库地址、仅存工作台重名更新不偷偷恢复旧仓库推送、重名换仓保留原分类与包名不一致核对', async () => {
    const mockCatalog = [
      { id: 's-sub', slug: 'subtitle-helper', name: '字幕校准', category: 'operations', githubUrl: 'https://github.com/huangbai-AI/subtitle-helper' },
    ]

    // 1. 先选 subtitle 包自动填入 /subtitle-helper；移除或更换为 cover 包时强制清空旧地址并重新匹配 /cover-maker
    const firstSelect = nextUploadGithubDraftOnFileChange({
      modalKind: 'create',
      nextStage: { detectedSlug: 'subtitle-helper', detectedName: '字幕校准' },
      items: mockCatalog,
      owner: 'huangbai-AI',
    })
    assert.equal(firstSelect.githubUrl, 'https://github.com/huangbai-AI/subtitle-helper')

    const afterRemove = nextUploadGithubDraftOnFileChange({
      modalKind: 'create',
      nextStage: null,
      items: mockCatalog,
      owner: 'huangbai-AI',
      prevGithubUrl: firstSelect.githubUrl,
      prevGithubTouched: true,
    })
    assert.equal(afterRemove.githubUrl, '', '移除已选文件时必须强制清空残留的旧 GitHub 仓库地址')
    assert.equal(afterRemove.githubTouched, false)

    const switchedToCover = nextUploadGithubDraftOnFileChange({
      modalKind: 'create',
      nextStage: { detectedSlug: 'cover-maker', detectedName: '封面生成' },
      items: mockCatalog,
      owner: 'huangbai-AI',
      prevGithubUrl: 'https://github.com/huangbai-AI/subtitle-helper',
      prevGithubTouched: true,
    })
    assert.equal(switchedToCover.githubUrl, 'https://github.com/huangbai-AI/cover-maker', '换选 cover 包后不得残留 /subtitle-helper 旧地址')

    // 二次核对弹窗包名与仓库不一致检测：若用户把 cover-maker 包推向 /subtitle-helper，必须给出 mismatch 告警
    const badMatch = checkGithubRepoMismatch({
      staged: { detectedSlug: 'cover-maker', label: 'cover-maker.zip' },
      githubUrl: 'https://github.com/huangbai-AI/subtitle-helper',
    })
    assert.equal(badMatch.mismatch, true)
    assert.equal(badMatch.packageName, 'cover-maker')
    assert.equal(badMatch.repoTarget, 'subtitle-helper')

    const goodMatch = checkGithubRepoMismatch({
      staged: { detectedSlug: 'cover-maker', label: 'cover-maker.zip' },
      githubUrl: 'https://github.com/huangbai-AI/cover-maker',
    })
    assert.equal(goodMatch.mismatch, false)
    assert.equal(
      defaultGithubRepoUrl({ detectedSlug: 'new-tool', items: mockCatalog, owner: 'huangbai-AI' }),
      'https://github.com/huangbai-AI/new-tool',
      '新建上传默认保持开启推送 GitHub',
    )

    // 2. 真实前后端闭环：已有绑定 GitHub 的 Skill（分类为 operations），新建上传选「仅存工作台」遇到重名点「直接更新」绝不偷偷恢复旧仓库推送，且保留原分类
    const realFetch = globalThis.fetch
    let ghApiHits = 0
    globalThis.fetch = async (url, init = {}) => {
      const target = String(url)
      if (target.startsWith('http://127.0.0.1:')) return realFetch(url, init)
      ghApiHits++
      return new Response(JSON.stringify({ message: 'unexpected external github call: ' + target }), { status: 500 })
    }

    try {
      // 先创建一个绑定了仓库的 operations 技能（仅绑定仓库或先建好再绑地址）
      const initZip = createZipBuffer([
        { path: 'safe-overwrite-skill/SKILL.md', data: Buffer.from('---\nname: safe-overwrite-skill\ndescription: 初始测试说明文本\n---\n# 安全覆盖测试技能 v1\n') },
      ])
      const stInit = await realFetch(endpoint + '?skillPackage=1&name=init.zip', {
        method: 'PUT', headers: { cookie: adminCookie, 'Content-Type': 'application/octet-stream' }, body: initZip,
      })
      const created = await post('skills.save', {
        packageToken: (await stInit.json()).packageToken,
        category: 'operations',
      }, adminCookie)
      assert.equal(created.status, 200)
      const existingId = created.data.saved.id

      const bound = await post('skills.save', {
        id: existingId,
        name: created.data.saved.name,
        category: 'operations',
        githubUrl: 'https://github.com/huangbai-AI/safe-overwrite-old-repo',
      }, adminCookie)
      assert.equal(bound.status, 200)
      assert.equal(bound.data.saved.githubUrl, 'https://github.com/huangbai-AI/safe-overwrite-old-repo')
      assert.equal(bound.data.saved.category, 'operations')

      // 用户在新建弹窗选了 v2 包，并点击「仅存工作台」（githubInput=''），未手动改分类（categoryTouched=false，表单默认 general）
      const v2Zip = createZipBuffer([
        { path: 'safe-overwrite-skill/SKILL.md', data: Buffer.from('---\nname: safe-overwrite-skill\ndescription: 仅存工作台更新版说明\n---\n# 安全覆盖测试技能 v2\n') },
      ])
      const stV2 = await realFetch(endpoint + '?skillPackage=1&name=v2.zip', {
        method: 'PUT', headers: { cookie: adminCookie, 'Content-Type': 'application/octet-stream' }, body: v2Zip,
      })
      const stV2Json = await stV2.json()

      // 首次提交命中 409 重名保护
      const conflictRes = await post('skills.save', {
        packageToken: stV2Json.packageToken,
        category: 'general',
      }, adminCookie)
      assert.equal(conflictRes.status, 409)
      assert.equal(conflictRes.data.code, 'SKILL_EXISTS')

      // 前端重名直接更新草稿计算：绝不恢复旧仓库地址，且未点过分类时自动保留原 operations 分类
      const overwriteDraft = resolveOverwriteSubmitDraft({
        githubInput: '',
        categoryInput: 'general',
        categoryTouched: false,
        targetSkill: conflictRes.data.existingSkill,
      })
      assert.equal(overwriteDraft.githubUrl, '', '仅存工作台重名更新严禁偷偷恢复旧 githubUrl')
      assert.equal(overwriteDraft.category, 'operations', '未明确修改分类时应默认保留已有 Skill 的原分类')

      const action = skillFileAction({
        mode: 'upload',
        skill: conflictRes.data.existingSkill,
        staged: stV2Json,
        githubUrl: overwriteDraft.githubUrl,
      })
      const overwriteSave = await post('skills.save', {
        id: existingId,
        overwriteExisting: true,
        ...action.input,
        category: overwriteDraft.category,
      }, adminCookie)
      assert.equal(overwriteSave.status, 200)
      assert.equal(ghApiHits, 0, '仅存工作台重名更新绝不能向旧 GitHub 仓库发起任何推送请求')
      assert.equal(overwriteSave.data.githubSync, undefined)
      assert.equal(overwriteSave.data.saved.githubUrl, '')
      assert.equal(overwriteSave.data.saved.category, 'operations')
      assert.match(overwriteSave.data.saved.skillMarkdown, /安全覆盖测试技能 v2/)

      // 再验证后端直接收到无 id 无 githubUrl 的 { packageToken, overwriteExisting: true } 时同样绝不恢复旧绑定的仓库去推送
      await post('skills.save', {
        id: existingId,
        name: overwriteSave.data.saved.name,
        category: 'operations',
        githubUrl: 'https://github.com/huangbai-AI/safe-overwrite-old-repo',
      }, adminCookie)
      const v3Zip = createZipBuffer([
        { path: 'safe-overwrite-skill/SKILL.md', data: Buffer.from('---\nname: safe-overwrite-skill\ndescription: 后端直传覆盖测试\n---\n# 安全覆盖测试技能 v3\n') },
      ])
      const stV3 = await realFetch(endpoint + '?skillPackage=1&name=v3.zip', {
        method: 'PUT', headers: { cookie: adminCookie, 'Content-Type': 'application/octet-stream' }, body: v3Zip,
      })
      const directOverwrite = await post('skills.save', {
        packageToken: (await stV3.json()).packageToken,
        overwriteExisting: true,
      }, adminCookie)
      assert.equal(directOverwrite.status, 200)
      assert.equal(ghApiHits, 0, '后端直接 overwriteExisting 且未传 githubUrl 时同样严禁偷偷推送旧仓库')
      assert.equal(directOverwrite.data.saved.category, 'operations', '未传 category 时保留原分类')
      assert.match(directOverwrite.data.saved.skillMarkdown, /安全覆盖测试技能 v3/)

      // 3. 从 GitHub 导入时若填写了新仓库地址，遇到重名直接更新按新仓库地址执行并保留原分类
      const newRepoZip = createZipBuffer([
        { path: 'safe-overwrite-new-repo-main/SKILL.md', data: Buffer.from('---\nname: safe-overwrite-skill\ndescription: 新仓库导入版\n---\n# 来自新仓库的 v4\n') },
      ])
      globalThis.fetch = async (url, init = {}) => {
        const target = String(url)
        if (target.startsWith('http://127.0.0.1:')) return realFetch(url, init)
        if (target === 'https://github.com/huangbai-AI/safe-overwrite-new-repo.git/info/refs?service=git-upload-pack') {
          return new Response('001e# service=git-upload-pack\n00000060abcdef0123456789abcdef0123456789abcdef01 HEAD\0symref=HEAD:refs/heads/main\n003fabcdef0123456789abcdef0123456789abcdef01 refs/heads/main\n0000', { status: 200 })
        }
        if (target === 'https://codeload.github.com/huangbai-AI/safe-overwrite-new-repo/zip/main') {
          return new Response(newRepoZip, { status: 200, headers: { 'Content-Type': 'application/zip' } })
        }
        return new Response('unexpected ' + target, { status: 500 })
      }
      const importDraft = resolveOverwriteSubmitDraft({
        githubInput: 'https://github.com/huangbai-AI/safe-overwrite-new-repo',
        categoryInput: 'general',
        categoryTouched: false,
        targetSkill: directOverwrite.data.saved,
      })
      assert.equal(importDraft.githubUrl, 'https://github.com/huangbai-AI/safe-overwrite-new-repo')
      assert.equal(importDraft.previousGithubUrl, 'https://github.com/huangbai-AI/safe-overwrite-old-repo')
      assert.equal(importDraft.repoChanged, true)
      assert.equal(importDraft.category, 'operations')

      const importOverwrite = await post('skills.save', {
        id: existingId,
        overwriteExisting: true,
        githubUrl: importDraft.githubUrl,
        syncGithub: true,
        category: importDraft.category,
      }, adminCookie)
      assert.equal(importOverwrite.status, 200)
      assert.equal(importOverwrite.data.saved.githubUrl, 'https://github.com/huangbai-AI/safe-overwrite-new-repo')
      assert.equal(importOverwrite.data.saved.category, 'operations')
      assert.match(importOverwrite.data.saved.skillMarkdown, /来自新仓库的 v4/)
    } finally {
      globalThis.fetch = realFetch
    }
  })

  await t.test('决策 7 专项：对已有含多个脚本与资源的 Skill 单独补传 SKILL.md 时，工作台包内与 GitHub 推送均 100% 保留其余文件不被删除', async () => {
    const realFetch = globalThis.fetch
    let remoteHeadSha = '1000000000000000000000000000000000000001'
    let remoteTreeSha = 'multi_tree_v1'
    const remoteTrees = new Map([['multi_tree_v1', []]])
    let lastTreePostPayload = null
    let treeCounter = 1

    globalThis.fetch = async (url, init = {}) => {
      const target = String(url)
      const method = String(init.method || 'GET').toUpperCase()
      if (target.startsWith('http://127.0.0.1:')) return realFetch(url, init)

      if (target === 'https://api.github.com/user') {
        return new Response(JSON.stringify({ login: 'huangbai-AI' }), { status: 200 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/multi-script-skill' && method === 'GET') {
        return new Response(JSON.stringify({
          full_name: 'huangbai-AI/multi-script-skill',
          default_branch: 'main',
          permissions: { push: true },
        }), { status: 200 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/multi-script-skill/git/ref/heads/main' && method === 'GET') {
        return new Response(JSON.stringify({ ref: 'refs/heads/main', object: { sha: remoteHeadSha } }), { status: 200 })
      }
      if (target === `https://api.github.com/repos/huangbai-AI/multi-script-skill/git/commits/${remoteHeadSha}` && method === 'GET') {
        return new Response(JSON.stringify({ sha: remoteHeadSha, tree: { sha: remoteTreeSha } }), { status: 200 })
      }
      if (target === `https://api.github.com/repos/huangbai-AI/multi-script-skill/git/trees/${remoteTreeSha}?recursive=1` && method === 'GET') {
        return new Response(JSON.stringify({
          sha: remoteTreeSha,
          truncated: false,
          tree: remoteTrees.get(remoteTreeSha) || [],
        }), { status: 200 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/multi-script-skill/git/blobs' && method === 'POST') {
        const raw = Buffer.from(JSON.parse(init.body).content, 'base64')
        return new Response(JSON.stringify({ sha: computeGitBlobSha1(raw) }), { status: 201 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/multi-script-skill/git/trees' && method === 'POST') {
        const body = JSON.parse(init.body)
        lastTreePostPayload = body
        const nextTreeSha = `multi_tree_v${++treeCounter}`
        const baseNodes = body.base_tree ? (remoteTrees.get(body.base_tree) || []) : []
        const nodeMap = new Map(baseNodes.map(n => [n.path, n]))
        for (const n of body.tree) {
          if (n.sha === null) nodeMap.delete(n.path)
          else nodeMap.set(n.path, { path: n.path, mode: n.mode, type: 'blob', sha: n.sha })
        }
        remoteTrees.set(nextTreeSha, [...nodeMap.values()])
        return new Response(JSON.stringify({ sha: nextTreeSha }), { status: 201 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/multi-script-skill/git/commits' && method === 'POST') {
        const body = JSON.parse(init.body)
        const nextCommit = `${treeCounter}22222200000000000000000000000000000000${treeCounter}`
        remoteTreeSha = body.tree
        return new Response(JSON.stringify({ sha: nextCommit }), { status: 201 })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/multi-script-skill/git/refs/heads/main' && method === 'PATCH') {
        remoteHeadSha = JSON.parse(init.body).sha
        return new Response(JSON.stringify({ ref: 'refs/heads/main', object: { sha: remoteHeadSha } }), { status: 200 })
      }
      return new Response('unexpected ' + method + ' ' + target, { status: 500 })
    }

    try {
      // 1) 初始上传包含 SKILL.md + scripts/run.sh + scripts/parse.py + references/spec.md 的完整多文件包并推送到 GitHub
      const fullZip = createZipBuffer([
        { path: 'multi-script-skill/SKILL.md', data: Buffer.from('---\nname: multi-script-skill\ndescription: 多脚本技能初始版\n---\n# 多脚本技能 v1\n', 'utf8') },
        { path: 'multi-script-skill/scripts/run.sh', data: Buffer.from('#!/bin/sh\necho "run v1"\n', 'utf8') },
        { path: 'multi-script-skill/scripts/parse.py', data: Buffer.from('#!/usr/bin/env python3\nprint("parse v1")\n', 'utf8') },
        { path: 'multi-script-skill/references/spec.md', data: Buffer.from('# 参考规范文档\n保留测试\n', 'utf8') },
      ])
      const stFull = await realFetch(endpoint + '?skillPackage=1&name=multi-script-skill.zip', {
        method: 'PUT',
        headers: { cookie: adminCookie, 'Content-Type': 'application/octet-stream' },
        body: fullZip,
      })
      const stFullJson = await stFull.json()
      assert.equal(stFullJson.singleFileUpload, false)

      const createdRes = await post('skills.save', {
        packageToken: stFullJson.packageToken,
        githubUrl: 'https://github.com/huangbai-AI/multi-script-skill',
      }, adminCookie)
      assert.equal(createdRes.status, 200)
      const skillId = createdRes.data.saved.id
      assert.equal(createdRes.data.saved.fileCount, 4)

      // 模拟远端仓库里甚至还有一个远端独有的资源文件 assets/remote-only.json
      const currentRemoteTree = remoteTrees.get(remoteTreeSha) || []
      currentRemoteTree.push({
        path: 'assets/remote-only.json',
        mode: '100644',
        type: 'blob',
        sha: computeGitBlobSha1(Buffer.from('{"keep":true}\n', 'utf8')),
      })
      remoteTrees.set(remoteTreeSha, currentRemoteTree)

      // 2) 现在仅单独上传一个 SKILL.md 单文件更新该已有 Skill！
      const updatedDocOnly = Buffer.from(
        '---\nname: multi-script-skill\ndescription: 多脚本技能仅改说明 v2\n---\n# 多脚本技能 v2（单文件补交说明）\n',
        'utf8',
      )
      const stSingleMd = await realFetch(endpoint + '?skillPackage=1&name=SKILL.md', {
        method: 'PUT',
        headers: { cookie: adminCookie, 'Content-Type': 'text/markdown' },
        body: updatedDocOnly,
      })
      assert.equal(stSingleMd.status, 201)
      const stSingleJson = await stSingleMd.json()
      assert.equal(stSingleJson.singleFileUpload, true, '单独上传 SKILL.md 必须识别为 singleFileUpload=true')

      const patchSave = await post('skills.save', {
        id: skillId,
        packageToken: stSingleJson.packageToken,
        githubUrl: 'https://github.com/huangbai-AI/multi-script-skill',
      }, adminCookie)
      assert.equal(patchSave.status, 200)
      assert.equal(patchSave.data.githubSync?.pushed, true)

      // 3) 核验工作台记录与下载的 zip 安装包：4 个原有文件 100% 完整保留，仅 SKILL.md 更新为 v2，且脚本可执行权限保留
      assert.equal(patchSave.data.saved.fileCount, 4)
      assert.deepEqual(patchSave.data.saved.files.sort(), [
        'SKILL.md',
        'references/spec.md',
        'scripts/parse.py',
        'scripts/run.sh',
      ])
      assert.match(patchSave.data.saved.skillMarkdown, /单文件补交说明/)

      const dlRes = await realFetch(`${endpoint}?skillDownload=${encodeURIComponent(skillId)}`, {
        headers: { cookie: adminCookie },
      })
      assert.equal(dlRes.status, 200)
      const dlEntries = parseZipBuffer(Buffer.from(await dlRes.arrayBuffer()))
      assert.deepEqual(dlEntries.map(e => e.path).sort(), [
        'multi-script-skill/SKILL.md',
        'multi-script-skill/references/spec.md',
        'multi-script-skill/scripts/parse.py',
        'multi-script-skill/scripts/run.sh',
      ])
      const dlMd = dlEntries.find(e => e.path.endsWith('/SKILL.md')).data.toString('utf8')
      const dlRunSh = dlEntries.find(e => e.path.endsWith('/scripts/run.sh'))
      assert.match(dlMd, /单文件补交说明/)
      assert.equal(dlRunSh.data.toString('utf8'), '#!/bin/sh\necho "run v1"\n')
      assert.ok(((dlRunSh.mode || 0) & 0o111) !== 0, '保留的原有脚本仍应具备可执行权限')

      // 4) 核验 GitHub 树更新请求与远端最终目录树：严禁发出任何 sha: null 删除项，原有脚本与远端独有资源均 100% 保留
      assert.ok(lastTreePostPayload?.base_tree, '单文件补交必须基于远端 base_tree 增量提交')
      assert.equal(lastTreePostPayload.tree.some(n => n.sha === null), false, '单文件补交严禁在 Git tree 中生成任何删除项')
      assert.deepEqual(lastTreePostPayload.tree.map(n => n.path), ['SKILL.md'])

      const finalRemotePaths = (remoteTrees.get(remoteTreeSha) || []).map(n => n.path).sort()
      assert.deepEqual(finalRemotePaths, [
        'SKILL.md',
        'assets/remote-only.json',
        'references/spec.md',
        'scripts/parse.py',
        'scripts/run.sh',
      ])

      // 5) 新建模式下单独上传 SKILL.md 遇到重名点「直接更新」（overwriteExisting: true 无 id）同样保留原包与远端全部脚本
      const stOverwriteMd = await realFetch(endpoint + '?skillPackage=1&name=SKILL.md', {
        method: 'PUT',
        headers: { cookie: adminCookie, 'Content-Type': 'text/markdown' },
        body: Buffer.from('---\nname: multi-script-skill\ndescription: 重名直接更新单文件说明 v3\n---\n# 多脚本技能 v3\n', 'utf8'),
      })
      const stOverwriteJson = await stOverwriteMd.json()
      const overwriteMdSave = await post('skills.save', {
        overwriteExisting: true,
        packageToken: stOverwriteJson.packageToken,
        githubUrl: 'https://github.com/huangbai-AI/multi-script-skill',
      }, adminCookie)
      assert.equal(overwriteMdSave.status, 200)
      assert.equal(overwriteMdSave.data.saved.fileCount, 4)
      assert.equal(lastTreePostPayload.tree.some(n => n.sha === null), false)
      assert.deepEqual((remoteTrees.get(remoteTreeSha) || []).map(n => n.path).sort(), [
        'SKILL.md',
        'assets/remote-only.json',
        'references/spec.md',
        'scripts/parse.py',
        'scripts/run.sh',
      ])
    } finally {
      globalThis.fetch = realFetch
    }
  })

  await t.test('seed-* 旧同步版本号修复专项：contentHash 未变时本机修改准确判定为单向本机改动而非双向冲突', async () => {
    resetRememberedSyncedHashes()

    // 场景 1：本机 .vf-sync.json 记录了旧 seed-* 版本号与上次安装内容哈希 localHash（与当前云端 contentHash 一致），本机修改后应为 local_modified
    const cmpWithLocalHash = compareSkillWithLocal(
      {
        slug: 'short-video-cover-generator',
        contentHash: 'f7a1486d9a176449',
        versionHash: 'f7a1486d9a176449',
      },
      {
        supported: true,
        skills: {
          'short-video-cover-generator': {
            slug: 'short-video-cover-generator',
            contentHash: 'e5db744b5fee15af',
            syncedHash: 'seed-5482c5935556',
            localHash: 'f7a1486d9a176449',
            syncedAt: '2026-12-21T09:07:41.658Z',
            fileCount: 75,
          },
        },
      },
    )
    assert.equal(cmpWithLocalHash.status, 'local_modified')
    assert.equal(cmpWithLocalHash.needsSync, false)

    // 场景 2：兼容 version + syncedContentHash 结构的同步记录
    resetRememberedSyncedHashes()
    const cmpWithSyncedContentHash = compareSkillWithLocal(
      {
        slug: 'huangbai-broll-maker',
        contentHash: '0518bf569ac6d7cc',
        versionHash: '0518bf569ac6d7cc',
      },
      {
        supported: true,
        skills: {
          'huangbai-broll-maker': {
            slug: 'huangbai-broll-maker',
            contentHash: '9999aaaa8888bbbb',
            version: 'seed-legacy-broll',
            syncedContentHash: '0518bf569ac6d7cc',
            fileCount: 34,
          },
        },
      },
    )
    assert.equal(cmpWithSyncedContentHash.status, 'local_modified')
    assert.equal(cmpWithSyncedContentHash.needsSync, false)

    // 场景 3：旧桌面桥接器未传 localHash（仅传 syncedHash: 'seed-*'），但服务端回填 contentHash 后带 legacyVersionHash 对齐，同样准确识别为 local_modified
    resetRememberedSyncedHashes()
    const listRes = await get('?skills=1', adminCookie)
    const hydratedShort = listRes.data.items.find(i => i.slug === 'short-video-cover-generator')
    assert.equal(hydratedShort.legacyVersionHash, 'seed-5482c5935556')

    const cmpLegacyBridge = compareSkillWithLocal(
      hydratedShort,
      {
        supported: true,
        skills: {
          'short-video-cover-generator': {
            slug: 'short-video-cover-generator',
            contentHash: 'edited-on-local-mac',
            syncedHash: 'seed-5482c5935556',
            fileCount: 2,
          },
        },
      },
    )
    assert.equal(cmpLegacyBridge.status, 'local_modified')
    assert.equal(cmpLegacyBridge.needsSync, false)

    // 场景 4（BLK-SKILLS-01 真实落盘回归）：通过 installSkillZipToLocal 落盘 seed-* 版本号，单方改本机文件后经 listLocalInstalledSkills 真实读盘（无 legacyVersionHash 兜底），必须透传 localHash 并识别为 local_modified
    resetRememberedSyncedHashes()
    const seedZip = createZipBuffer([
      { path: 'qa-legacy-seed-disk/SKILL.md', data: Buffer.from('---\nname: qa-legacy-seed-disk\ndescription: 初始安装版本\n---\n# 初始版本\n') },
      { path: 'qa-legacy-seed-disk/scripts/tool.py', data: Buffer.from('print("v1")\n') },
    ])
    const installed = await installSkillZipToLocal({
      slug: 'qa-legacy-seed-disk',
      versionHash: 'seed-old-001',
      zipBuffer: seedZip,
    })
    assert.equal(installed.ok, true)
    assert.equal(installed.syncedHash, 'seed-old-001')
    assert.equal(installed.localHash, installed.contentHash)

    const { codexDir } = resolveLocalSkillRoots()
    await writeFile(
      join(codexDir, 'qa-legacy-seed-disk', 'SKILL.md'),
      '---\nname: qa-legacy-seed-disk\ndescription: 本机单方微调版本\n---\n# 本机单方微调\n',
      'utf8',
    )
    const diskSnapshot = await listLocalInstalledSkills()
    const diskItem = diskSnapshot.skills['qa-legacy-seed-disk']
    assert.ok(diskItem)
    assert.equal(diskItem.syncedHash, 'seed-old-001')
    assert.equal(diskItem.localHash, installed.contentHash)
    assert.notEqual(diskItem.contentHash, installed.contentHash)

    const cmpRealDisk = compareSkillWithLocal(
      {
        slug: 'qa-legacy-seed-disk',
        contentHash: installed.contentHash,
        versionHash: installed.contentHash,
      },
      {
        supported: true,
        skills: diskSnapshot.skills,
      },
    )
    assert.equal(cmpRealDisk.status, 'local_modified')
    assert.equal(cmpRealDisk.needsSync, false)
  })
})
