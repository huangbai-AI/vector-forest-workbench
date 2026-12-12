import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('内容工具 Skill：内置初始化、上传自动分析用途、重新上传与 GitHub 更新、删除', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-skills-'))
  process.env.WORKBENCH_DATA = directory
  process.env.WORKBENCH_SKIP_AI_CLI = '1'
  const { api } = await import('../server.mjs')
  const { createZipBuffer, parseZipBuffer } = await import('../skills.mjs')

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

  const signIn = await post('account.signIn', { email: 'huang987358947@gmail.com', password: '12345678' })
  assert.equal(signIn.status, 200)
  const cookie = signIn.cookie

  await t.test('路由访问登记支持 skills 页面，且自动加载团队内置在用 Skill', async () => {
    const visit = await post('activity.visit', { route: 'skills' }, cookie)
    assert.equal(visit.status, 200)

    const initial = await get('?skills=1', cookie)
    assert.equal(initial.status, 200)
    assert.ok(initial.data.items.length >= 9)
    const names = initial.data.items.map(item => item.name)
    assert.ok(names.includes('黄白写稿'))
    assert.ok(names.includes('黄白做 B-roll 配画'))
    assert.ok(names.includes('黄白封面设计与文案'))
    for (const item of initial.data.items) {
      assert.ok(item.createdAt)
      assert.ok(item.updatedAt)
      assert.ok(item.description.length >= 10)
    }
  })

  let autoSkillId = ''
  let autoCreatedAt = ''

  await t.test('上传 Skill 未填用途说明时自动读取 SKILL.md 生成说明，并可下载完整压缩包', async () => {
    const zip = createZipBuffer([
      {
        path: 'subtitle-polisher/SKILL.md',
        data: Buffer.from([
          '---',
          'name: subtitle-polisher',
          'description: 自动校对视频口播字幕错别字、AI 专有名词与断句长度，导出标准 SRT 字幕文件。 Use when user asks to fix subtitles.',
          '---',
          '',
          '# 字幕精修助手',
          '',
          '按团队口播规范统一英文大小写与单行字数。',
        ].join('\n'), 'utf8'),
      },
      {
        path: 'subtitle-polisher/scripts/polish.py',
        data: Buffer.from('print("ok")\n', 'utf8'),
      },
    ])

    const stageRes = await fetch(endpoint + '?skillPackage=1&name=subtitle-polisher.zip', {
      method: 'PUT',
      headers: { cookie, 'Content-Type': 'application/octet-stream' },
      body: zip,
    })
    assert.equal(stageRes.status, 201)
    const staged = await stageRes.json()
    assert.ok(staged.packageToken)
    assert.equal(staged.fileCount, 2)

    const saveRes = await post('skills.save', {
      packageToken: staged.packageToken,
      description: '',
    }, cookie)
    assert.equal(saveRes.status, 200)
    const saved = saveRes.data.saved
    autoSkillId = saved.id
    autoCreatedAt = saved.createdAt

    assert.equal(saved.name, '字幕精修助手')
    assert.equal(saved.slug, 'subtitle-polisher')
    assert.equal(saved.descriptionSource, 'ai')
    assert.match(saved.description, /校对视频口播字幕|SRT/)
    assert.ok(saved.createdAt)
    assert.equal(saved.updatedAt, saved.createdAt)

    const dlRes = await fetch(`${endpoint}?skillDownload=${encodeURIComponent(saved.id)}`, { headers: { cookie } })
    assert.equal(dlRes.status, 200)
    assert.match(dlRes.headers.get('content-disposition') || '', /subtitle-polisher\.zip/)
    const entries = parseZipBuffer(Buffer.from(await dlRes.arrayBuffer()))
    assert.deepEqual(entries.map(e => e.path).sort(), [
      'subtitle-polisher/SKILL.md',
      'subtitle-polisher/scripts/polish.py',
    ])
  })

  await t.test('右侧更新：支持重新上传与直接读取 GitHub 仓库更新，刷新更新时间并保留上传时间', async () => {
    await new Promise(r => setTimeout(r, 15))

    // 1. 重新上传更新
    const reuploadZip = createZipBuffer([
      { path: 'SKILL.md', data: Buffer.from('---\nname: subtitle-polisher\ndescription: v2 升级版字幕校对与双语时间轴对齐工具。\n---\n# 字幕精修助手\n', 'utf8') },
      { path: 'scripts/polish.py', data: Buffer.from('print("v2")\n', 'utf8') },
      { path: 'references/glossary.md', data: Buffer.from('# 词表\n', 'utf8') },
    ])
    const stageRes = await fetch(endpoint + '?skillPackage=1&name=subtitle-polisher-v2.zip', {
      method: 'PUT',
      headers: { cookie, 'Content-Type': 'application/octet-stream' },
      body: reuploadZip,
    })
    const staged = await stageRes.json()
    const updated1 = await post('skills.save', {
      id: autoSkillId,
      packageToken: staged.packageToken,
      description: '手动填写：v2 字幕校对与 AI 术语统一。',
    }, cookie)
    assert.equal(updated1.status, 200)
    assert.equal(updated1.data.saved.fileCount, 3)
    assert.equal(updated1.data.saved.description, '手动填写：v2 字幕校对与 AI 术语统一。')
    assert.equal(updated1.data.saved.descriptionSource, 'manual')
    assert.equal(updated1.data.saved.createdAt, autoCreatedAt)
    assert.ok(Date.parse(updated1.data.saved.updatedAt) > Date.parse(autoCreatedAt))

    // 2. 读取 GitHub 仓库更新（拦截远端 GitHub 请求保证离线单测确定性，本地 endpoint 请求直通）
    await new Promise(r => setTimeout(r, 15))
    const realFetch = globalThis.fetch
    const mockGithubZip = createZipBuffer([
      { path: 'subtitle-polisher-main/SKILL.md', data: Buffer.from('---\nname: subtitle-polisher\ndescription: v3 GitHub 仓库同步版字幕精修工具。\n---\n# 字幕精修助手\n', 'utf8') },
      { path: 'subtitle-polisher-main/scripts/polish.py', data: Buffer.from('print("v3-github")\n', 'utf8') },
      { path: 'subtitle-polisher-main/scripts/align.py', data: Buffer.from('print("align")\n', 'utf8') },
      { path: 'subtitle-polisher-main/references/glossary.md', data: Buffer.from('# 词表 v3\n', 'utf8') },
    ])
    globalThis.fetch = async (url, init) => {
      const target = String(url)
      if (target === 'https://api.github.com/repos/huangbai-AI/subtitle-polisher') {
        return new Response(JSON.stringify({ default_branch: 'main' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (target === 'https://codeload.github.com/huangbai-AI/subtitle-polisher/zip/main') {
        return new Response(mockGithubZip, { status: 200, headers: { 'Content-Type': 'application/zip' } })
      }
      if (target === 'https://api.github.com/repos/huangbai-AI/subtitle-polisher/commits/main') {
        return new Response(JSON.stringify({ sha: '9f8e7d6c5b4a3210' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return realFetch(url, init)
    }
    try {
      const updated2 = await post('skills.save', {
        id: autoSkillId,
        githubUrl: 'https://github.com/huangbai-AI/subtitle-polisher',
        syncGithub: true,
        refreshDescription: true,
      }, cookie)
      assert.equal(updated2.status, 200)
      assert.equal(updated2.data.saved.fileCount, 4)
      assert.equal(updated2.data.saved.githubUrl, 'https://github.com/huangbai-AI/subtitle-polisher')
      assert.equal(updated2.data.saved.githubCommit, '9f8e7d6')
      assert.equal(updated2.data.saved.createdAt, autoCreatedAt)
      assert.ok(Date.parse(updated2.data.saved.updatedAt) > Date.parse(updated1.data.saved.updatedAt))
      assert.match(updated2.data.saved.description, /v3 GitHub 仓库同步版/)
    } finally {
      globalThis.fetch = realFetch
    }
  })

  await t.test('删除功能：删除自定义或内置 Skill 后彻底移除，重新读取不会复活', async () => {
    const delCustom = await post('skills.delete', { id: autoSkillId }, cookie)
    assert.equal(delCustom.status, 200)
    assert.ok(!delCustom.data.items.some(item => item.id === autoSkillId))

    const dlGone = await fetch(`${endpoint}?skillDownload=${encodeURIComponent(autoSkillId)}`, { headers: { cookie } })
    assert.equal(dlGone.status, 404)

    const delBuiltin = await post('skills.delete', { id: 'builtin-video-collect' }, cookie)
    assert.equal(delBuiltin.status, 200)
    assert.ok(!delBuiltin.data.items.some(item => item.id === 'builtin-video-collect'))

    const reload = await get('?skills=1', cookie)
    assert.equal(reload.status, 200)
    assert.ok(!reload.data.items.some(item => item.id === 'builtin-video-collect'))
  })
})
