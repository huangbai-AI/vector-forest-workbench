import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

const dir = await mkdtemp(join(tmpdir(), 'workbench-covers-'))
const images = join(dir, 'cover-images')
Object.assign(process.env, {
  WORKBENCH_DATA: dir, VERCEL: '0', OSS_BUCKET: '',
  WORKBENCH_AI_BASE_URL: 'https://mock.invalid/v1', WORKBENCH_AI_API_KEY: 'mock',
  WORKBENCH_AI_TEXT_MODEL: 'text', WORKBENCH_AI_IMAGE_MODEL: 'image',
})
const {
  adaptHorizontalCovers, cleanupExpiredCoverHistory, finalizeCover,
  generateCover, listCoverHistory, normalizeDocKey, prepareCoverPrompt,
  verifyProjectCoverArtifact,
} = await import('../cover.mjs')
const {
  extractJsonObject, parseVideoPackagingReply, readProjectDocument, resolveGeminiFallback,
} = await import('../content-sources.mjs')
const { writeJson } = await import('../storage.mjs')
const { saveStudioCover } = await import('../studio.mjs')

test.beforeEach(async () => {
  await mkdir(images, { recursive: true })
  await writeJson('workbench.json', { projects: [] })
  await writeJson('cover-history.json', { items: [] })
})
test.after(async () => rm(dir, { recursive: true, force: true }))

async function imageRecord(docKey, isFinal = false, extra = {}) {
  const id = randomUUID()
  await writeFile(join(images, id + '.png'), 'original')
  return { id, docKey, isFinal, imageUrl: '/api/workbench?coverImage=' + id + '.png', ...extra }
}

test('文档与封面不匹配或仅有文案时不能定稿，也不会重置原文档的最终版', async () => {
  const final = await imageRecord('project:A', true, { projectId: 'A' })
  const other = await imageRecord('project:B', false, { projectId: 'B' })
  const text = { id: 'text', docKey: final.docKey, imageUrl: '' }
  const items = [final, other, text]
  await writeJson('cover-history.json', { items })
  await assert.rejects(finalizeCover({ id: other.id, docKey: final.docKey }), { status: 409 })
  await assert.rejects(finalizeCover(text), { status: 400 })
  assert.deepEqual(await listCoverHistory(), items)
})

test('关联项目按项目编号独立归档（共用同一飞书文档不串台、后补飞书链接不丢历史），未关联项目按账号隔离', async () => {
  const sharedDoc = 'https://team.feishu.cn/docx/SharedDoc123'
  assert.equal(normalizeDocKey(sharedDoc, 'proj-1', 'user-a'), 'project:proj-1')
  assert.equal(normalizeDocKey('', 'proj-1', 'user-a'), 'project:proj-1')
  assert.equal(normalizeDocKey(sharedDoc, 'proj-2', 'user-a'), 'project:proj-2')
  // Standalone covers isolate per signed-in user
  assert.equal(normalizeDocKey('', 'general', 'user-a'), 'user:user-a')
  assert.equal(normalizeDocKey(sharedDoc, '', 'user-b'), 'user:user-b')

  const p1Cover = await imageRecord('project:proj-1', false, { projectId: 'proj-1' })
  const p2Cover = await imageRecord('project:proj-2', false, { projectId: 'proj-2' })
  const uACover = await imageRecord('user:user-a', false)
  const uBCover = await imageRecord('user:user-b', false)
  await writeJson('cover-history.json', { items: [p1Cover, p2Cover, uACover, uBCover] })

  await finalizeCover({ id: p1Cover.id, docKey: 'project:proj-1', projectId: 'proj-1' })
  const p2Items = await listCoverHistory('project:proj-2', { projectId: 'proj-2' })
  assert.equal(p2Items.length, 1)
  assert.equal(p2Items[0].expiresAt, undefined) // Project 2 is untouched!

  await finalizeCover({ id: uACover.id, docKey: 'user:user-a' })
  const uBItems = await listCoverHistory('user:user-b')
  assert.equal(uBItems.length, 1)
  assert.equal(uBItems[0].expiresAt, undefined) // User B's standalone cover is untouched!
})

test('清理过期草稿时保留项目已采用的竖版或横版封面，未定稿草稿默认保留 30 天而非满 200 条静默丢弃', async t => {
  const final = await imageRecord('project:A', true)
  const draft = await imageRecord('project:A')
  const project = { id: 'A' }
  saveStudioCover(project, { coverImageUrl: draft.imageUrl })
  await writeJson('workbench.json', { projects: [project] })
  await writeJson('cover-history.json', { items: [final, { ...draft, expiresAt: '2020-01-01' }] })
  assert.equal((await cleanupExpiredCoverHistory()).cleanedCount, 0)
  assert.equal(await readFile(join(images, draft.id + '.png'), 'utf8'), 'original')

  saveStudioCover(project, { coverImageUrl: final.imageUrl })
  await writeJson('workbench.json', { projects: [project] })
  assert.equal((await cleanupExpiredCoverHistory()).cleanedCount, 1)
  await assert.rejects(readFile(join(images, draft.id + '.png')), { code: 'ENOENT' })

  // Verify > 200 unfinalized recent drafts are all preserved (no silent orphan truncation)
  const manyDrafts = Array.from({ length: 205 }, (_, i) => ({
    id: `d-${i}`,
    docKey: 'project:B',
    isFinal: false,
    expiresAt: '',
    draftExpiresAt: new Date(Date.now() + 20 * 24 * 3600 * 1000).toISOString(),
  }))
  await writeJson('cover-history.json', { items: [final, ...manyDrafts] })
  t.mock.method(globalThis, 'fetch', async url => {
    if (String(url).endsWith('/chat/completions')) {
      return Response.json({ choices: [{ message: { content: JSON.stringify({ coverTitle: '新封面', titles: ['标题'], post: '文案 #AI', style: 'minimal' }) } }] })
    }
    return Response.json({ data: [{ b64_json: 'aW1hZ2U=' }] })
  })
  await generateCover({ script: '测试脚本'.repeat(12), faceMode: 'none', projectId: 'B' })
  assert.equal((await listCoverHistory('project:B')).length, 206)
  assert.deepEqual(await listCoverHistory(final.docKey), [final])
})

const creative = { firstSight: '举着手机的主角', highlight: '三分钟做出小游戏', idea: '角色从手机中跃出' }
const completeBrief = { script: '测试脚本'.repeat(12), faceMode: 'none', creative, directions: ['perspective'] }

test('免必填创意可自动按脚本提炼并加载黄白 8 套风格文档，指定画面大字与风格优先保留', async t => {
  t.mock.method(globalThis, 'fetch', async url => {
    if (String(url).endsWith('/chat/completions')) {
      return Response.json({
        choices: [{
          message: {
            content: JSON.stringify({
              coverTitle: '自动大字',
              subtitle: '副标',
              hook: '一镜生成',
              coreObject: '手机立体小人',
              style: 'cinematic',
              titles: ['1分钟看懂：我把手机变成了游戏机'],
              post: '用这个工具不会串，谁都能接得住 #AI工具',
            }),
          },
        }],
      })
    }
    return Response.json({ data: [{ b64_json: 'aW1hZ2U=' }] })
  })

  // Leave creative & directions empty -> succeeds without blocking!
  const prepared = await prepareCoverPrompt({
    script: '测试脚本内容足够二十个字以上用来自动提炼封面创意和匹配八套风格',
    coverTitle: '手填大字',
    style: 'launch',
    faceMode: 'none',
  })
  assert.equal(prepared.coverTitle, '手填大字')
  assert.equal(prepared.styleId, 'launch')
  assert.match(prepared.prompt, /科技产品发布风/)
  assert.doesNotMatch(prepared.post, /不会串|接得住/)
  assert.match(prepared.post, /一直保持一致.*完全搞得定/)
})

test('多个构图方向按选项顺序去重，保留方案校验严格模式与可选模式', async () => {
  const { coverCreative } = await import('../cover-creative.mjs')
  const brief = coverCreative(creative, ['perspective', 'subject', 'subject'])
  assert.equal(brief.issue, '')
  assert.deepEqual(brief.creative, creative)
  assert.deepEqual(brief.directions, ['subject', 'perspective'])
  assert.match(brief.direction, /突出主体.*强透视效果/)
  assert.equal(coverCreative({}, [], { optional: true }).issue, '')
  assert.equal(coverCreative({}, [], { optional: false }).issue, '请填写视觉主体')
})

test('横版延展同时携带原始人脸底图与竖版定稿母版，单张失败不留残图', async t => {
  const faceRecord = await imageRecord('project:A', false)
  const final = await imageRecord('project:A', true, {
    projectId: 'A',
    faceMode: 'custom',
    faceImageUrl: faceRecord.imageUrl,
    coverTitle: '主标题',
    styleId: 'education',
  })
  await writeJson('cover-history.json', { items: [final, faceRecord] })
  const requests = []
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    const imgs = body.getAll('image[]')
    requests.push({ size: body.get('size'), refCount: imgs.length })
    return Response.json({ data: [{ b64_json: 'aW1hZ2U=' }] })
  })
  const { item } = await adaptHorizontalCovers(final)
  // Verifies BOTH vertical master and original zero-degradation face reference are sent!
  assert.deepEqual(requests, [{ size: '1536x864', refCount: 2 }, { size: '1536x1152', refCount: 2 }])
  assert.ok(item.variants['16:9'].imageUrl && item.variants['4:3'].imageUrl)

  // Partial failure rolls back cleanly
  const final2 = await imageRecord('project:C', true, { faceMode: 'none' })
  await writeJson('cover-history.json', { items: [final2] })
  const before = await readdir(images)
  let reqCount = 0
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: ++reqCount === 1 ? [{ b64_json: 'aW1hZ2U=' }] : [] }))
  await assert.rejects(adaptHorizontalCovers(final2), { status: 502 })
  assert.deepEqual(await readdir(images), before)
})

test('严禁串用其他团队成员保存的私人 Gemini 密钥', async () => {
  const prevEnv = process.env.GEMINI_API_KEY
  delete process.env.GEMINI_API_KEY
  try {
    await writeJson('agents.json', {
      users: {
        'member-other': { items: [{ provider: 'gemini', apiKey: 'other-secret-key', model: 'gemini-pro' }] },
        'member-self': { items: [{ provider: 'gemini', apiKey: 'my-own-key', model: 'gemini-flash' }] },
      },
    })
    assert.equal(await resolveGeminiFallback('member-no-key'), null)
    const own = await resolveGeminiFallback('member-self')
    assert.equal(own?.apiKey, 'my-own-key')
  } finally {
    if (prevEnv !== undefined) process.env.GEMINI_API_KEY = prevEnv
  }
})

test('飞书综合大文档自动精准提取「视频脚本」章节，且不截断在开头大纲处', async t => {
  const prevId = process.env.FEISHU_APP_ID
  const prevSecret = process.env.FEISHU_APP_SECRET
  Object.assign(process.env, { FEISHU_APP_ID: 'app', FEISHU_APP_SECRET: 'sec' })
  try {
    const longBriefAndOutline = '【合作要求】\n' + '品牌背景资料说明。'.repeat(1600) + '\n# 视频大纲\n先讲痛点再讲方案。\n'
    const realScript = '大家好，今天我带大家实测这套全新的本地三维工作流，只要三步就能做出电影级镜头！'
    const fullDoc = longBriefAndOutline + '\n# 视频脚本正文\n' + realScript
    t.mock.method(globalThis, 'fetch', async url => {
      const p = new URL(url).pathname
      if (p.includes('/auth/')) return Response.json({ code: 0, tenant_access_token: 'tok', expire: 3600 })
      if (p.endsWith('/raw_content')) return Response.json({ code: 0, data: { content: fullDoc } })
      return Response.json({ code: 0, data: { document: { title: '综合项目大文档' } } })
    })
    const doc = await readProjectDocument('https://team.feishu.cn/docx/DocWithLongBrief_01', 12000, { extractScript: true })
    assert.equal(doc.extractedSection, 'script')
    assert.equal(doc.text, realScript)
  } finally {
    if (prevId === undefined) delete process.env.FEISHU_APP_ID; else process.env.FEISHU_APP_ID = prevId
    if (prevSecret === undefined) delete process.env.FEISHU_APP_SECRET; else process.env.FEISHU_APP_SECRET = prevSecret
  }
})

test('文案解析容错提取平衡 JSON、保留 6 角度与 2 版本标签并清洗禁用词', () => {
  const noisy = '好的，为你生成 {注意看说明}：\n```json\n{"titles":[{"angle":"极速看懂型","text":"30秒看懂！这个模型完全不会串🚀"},{"angle":"拆解步数型","text":"3步拆解全新本地生图玩法"}],"copies":[{"label":"干货拆解版","text":"第一行\n第二行复杂场景也能接得住 #AI设计"}]}\n```\n补充 {结尾}'
  const parsed = parseVideoPackagingReply(noisy, '本机 Codex CLI')
  assert.equal(parsed.provider, '本机 Codex CLI')
  assert.equal(parsed.titles[0].angle, '极速看懂型')
  assert.equal(parsed.titles[0].text, '30秒看懂！这个模型完全一直保持一致')
  assert.equal(parsed.copies[0].label, '干货拆解版')
  assert.match(parsed.copies[0].text, /完全搞得定/)
  assert.ok(extractJsonObject(noisy).titles)
})

test('同一项目的粘贴稿、飞书稿和未填完的链接各自保留，刷新优先打开最近的草稿', async () => {
  const { coverSourceKey, coverDraftKey, initialCoverSource, saveAccountDraft, readAccountDraft } = await import('../src/cover-draft.js')
  const store = new Map()
  const storage = { getItem: k => store.get(k), setItem: (k, v) => store.set(k, v) }
  const doc = 'https://demo.feishu.cn/docx/doc001'
  const other = 'https://demo.feishu.cn/docx/doc002'
  const pasted = coverSourceKey('A', doc, 'alice', 'paste')
  const linked = coverSourceKey('A', doc, 'alice', 'document')
  const temporary = coverSourceKey('A', 'https://demo.', 'alice', 'document')
  const external = coverSourceKey('A', other, 'alice', 'document')
  assert.equal(initialCoverSource('A', doc, 'alice', storage), 'document')
  assert.equal(linked, coverDraftKey('A', doc, 'alice'))
  assert.equal(coverSourceKey('general', '', 'alice', 'paste'), coverDraftKey('general', '', 'alice'))
  assert.notEqual(temporary, coverSourceKey('A', '', 'alice', 'paste'))
  saveAccountDraft('alice', pasted, { script:'手写草稿', scriptEdited:true }, storage)
  assert.equal(initialCoverSource('A', doc, 'alice', storage), 'paste')
  saveAccountDraft('alice', linked, { script:'项目飞书稿' }, storage)
  saveAccountDraft('alice', temporary, { script:'临时内容' }, storage)
  saveAccountDraft('alice', external, { script:'另一份飞书稿' }, storage)
  assert.equal(readAccountDraft('alice', pasted, {}, storage).script, '手写草稿')
  assert.equal(readAccountDraft('alice', linked, {}, storage).script, '项目飞书稿')
  assert.equal(readAccountDraft('alice', external, {}, storage).script, '另一份飞书稿')
})

test('本地草稿缓存按登录账号隔离并执行 LRU 容量上限，回存核验拒绝跨项目或失效图片', async () => {
  const {
    coverDraftKey, coverDocumentUrl, coverOutput,
    readAccountDraft, saveAccountDraft,
  } = await import('../src/cover-draft.js')

  const url = 'https://demo.feishu.cn/docx/Abc_12-3'
  assert.equal(coverDocumentUrl(url + '/?from=copy#b'), url)
  assert.equal(coverDraftKey('A', url + '/?from=copy#b'), coverDraftKey('A', url))
  assert.notEqual(coverDraftKey('A', url, 'alice'), coverDraftKey('A', url, 'bob'))

  const memStore = (() => {
    const map = new Map()
    return {
      getItem: k => map.get(k) ?? null,
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: k => map.delete(k),
    }
  })()
  saveAccountDraft('alice', 'k1', { script: 'Alice 私密脚本', scriptEdited: true }, memStore)
  assert.equal(readAccountDraft('bob', 'k1', { script: null }, memStore).script, null)
  assert.equal(readAccountDraft('alice', 'k1', { script: null }, memStore).script, 'Alice 私密脚本')

  for (let i = 0; i < 30; i++) {
    saveAccountDraft('alice', `proj-${i}`, { script: `s-${i}`, scriptEdited: true }, memStore)
  }
  const aliceStored = JSON.parse(memStore.getItem('workbench-cover-drafts-v2:alice'))
  assert.ok(Object.keys(aliceStored).length <= 24)

  // Verify coverOutput preserves manual edits even without checkmark, and includes horizontal coverVariants
  const draftImg = await imageRecord('project:A', true, {
    projectId: 'A',
    variants: { '16:9': { imageUrl: '/api/workbench?coverImage=' + randomUUID() + '.png' } },
  })
  const result = { ...draftImg, coverTitle: '图上标题', post: '旧文案', titles: ['旧标题'] }
  const project = { id: 'A' }
  saveStudioCover(project, coverOutput(result, '勾选标题', '编辑后的正文'))
  assert.deepEqual(project.workflow.artifacts.titles, ['勾选标题'])
  assert.equal(project.workflow.artifacts.post, '编辑后的正文')
  assert.equal(project.workflow.artifacts.coverTitle, '图上标题')

  const editedUnchecked = coverOutput(result, '', '', {
    draftTitles: [{ text: '手改但忘打勾的新标题' }],
    draftCopies: [{ text: '手改但忘打勾的新正文' }],
    copyManuallyEdited: true,
  })
  assert.deepEqual(editedUnchecked.titles, ['手改但忘打勾的新标题'])
  assert.equal(editedUnchecked.post, '手改但忘打勾的新正文')
  assert.ok(editedUnchecked.coverVariants['16:9'])

  // Verify verifyProjectCoverArtifact blocks cross-project or missing image files
  await writeJson('cover-history.json', { items: [draftImg] })
  await assert.doesNotReject(() => verifyProjectCoverArtifact('A', draftImg.imageUrl))
  await assert.rejects(() => verifyProjectCoverArtifact('OTHER_PROJECT', draftImg.imageUrl), { status: 409 })
  await assert.rejects(() => verifyProjectCoverArtifact('A', '/api/workbench?coverImage=' + randomUUID() + '.png'), { status: 404 })

  const { parseLibtvJsonOutput } = await import('../libtv.mjs')
  const multiLineLibtv = 'Uploading node...\n{\n  "user": {\n    "nickname": "黄白"\n  }\n}\n'
  assert.equal(parseLibtvJsonOutput(multiLineLibtv).user.nickname, '黄白')
})

