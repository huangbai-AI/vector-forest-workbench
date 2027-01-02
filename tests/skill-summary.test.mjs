import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import {
  SKILL_CATEGORY_OPTIONS, cleanSkillDisplayName, skillCategoryLabel,
  skillDisplayName, skillSummary, skillUpdateDate, sortSkillsByCategory,
} from '../src/skill-summary.js'
import {
  compareSkillWithLocal, getLocalSkillsSnapshot, markLocalSkillSynced,
  refreshLocalSkills, resetRememberedSyncedHashes,
} from '../src/local-skills-bridge.js'

test('Skill 使用北京时间的更新日期，拒绝非法日历顺延并兼容无时区时间', () => {
  assert.equal(skillUpdateDate({ updatedAt: '2026-12-09T16:01:00Z' }), '2026-12-10')
  assert.equal(skillUpdateDate({ updatedAt: '2026-12-10 00:30:00' }), '2026-12-10')
  assert.equal(skillUpdateDate({ updatedAt: '2026-02-30' }), '')
  assert.equal(skillUpdateDate({ updatedAt: '2026-02-30T10:00:00Z' }), '')
  assert.equal(skillUpdateDate({ createdAt: '2026-12-10' }), '')
  assert.equal(skillUpdateDate({ updatedAt: 'unknown' }), '')
})

test('内置目录全部归入四大阶段分类，用途短句简洁可读', async () => {
  const catalog = JSON.parse(await readFile(new URL('../skills/builtin-skills.json', import.meta.url), 'utf8'))
  const validCategories = new Set(SKILL_CATEGORY_OPTIONS.map(([k]) => k))
  for (const entry of catalog) {
    assert.ok(validCategories.has(entry.category), `${entry.slug} category=${entry.category}`)
    assert.ok(['策划', '制作', '运营', '通用'].includes(skillCategoryLabel(entry.category)))
    assert.doesNotMatch(entry.name, /^黄白/, `${entry.slug} 名称不应再带“黄白”前缀`)
    const summary = skillSummary(Object.freeze(entry))
    assert.ok(summary.length > 5 && summary.length <= 24, entry.slug)
    assert.doesNotMatch(summary, /^(?:本|该)\s*Skill|^用于|暂无用途|https?:|\.zip|…/i)
    assert.notEqual(summary, entry.description)
  }
})

test('按阶段类型（策划 → 制作 → 运营 → 通用）排序，并清理历史“黄白”名称前缀', () => {
  assert.equal(cleanSkillDisplayName('黄白写稿'), '写稿')
  assert.equal(cleanSkillDisplayName('黄白做 B-roll 配画'), 'B-roll 配画')
  assert.equal(skillDisplayName({ builtin: true, name: '黄白成片剪辑' }), '成片剪辑')

  const shuffled = [
    { id: '1', slug: 'tool-a', name: '通用工具', category: 'general', updatedAt: '2026-12-25T00:00:00Z' },
    { id: '2', slug: 'huangbai-guoshen', name: '视频过审风险预检', category: 'operations', updatedAt: '2026-12-24T00:00:00Z' },
    { id: '3', slug: 'huangbai-video-editor', name: '成片剪辑', category: 'production', updatedAt: '2026-12-26T00:00:00Z' },
    { id: '4', slug: 'huangbai-script', name: '写稿', category: 'planning', updatedAt: '2026-09-15T00:00:00Z' },
    { id: '5', slug: 'video-collect', name: '多平台选题视频收集', category: 'planning', updatedAt: '2026-12-08T00:00:00Z' },
  ]
  const sorted = sortSkillsByCategory(shuffled)
  assert.deepEqual(sorted.map(s => s.category), ['planning', 'planning', 'production', 'operations', 'general'])
  assert.deepEqual(sorted.slice(0, 2).map(s => s.name), ['多平台选题视频收集', '写稿'])
})

test('保留手写或新包更新后的用途，不再死锁内置旧短句', () => {
  const skill = { slug: 'huangbai-script', description: '为播客整理采访提纲。' }
  assert.equal(skillSummary(skill), '为播客整理采访提纲')
  assert.equal(skillSummary({ ...skill, builtin: true, descriptionSource: 'manual' }), '为播客整理采访提纲')
  assert.equal(skillSummary({ ...skill, builtin: true, descriptionSource: 'doc' }), '为播客整理采访提纲')
})

test('长用途保留完整动作，不把时间状语前半句截成残句', () => {
  const description = '该 Skill 用于批量校对视频字幕，逐条记录时间码和修改意见，并写入团队共享的飞书表格。支持多种字幕格式。'
  assert.equal(skillSummary({ description }), '批量校对视频字幕')
  assert.equal(
    skillSummary({ description: '生成字幕后，按时间码逐条检查错别字与时间轴偏移，并自动输出飞书修订清单。' }),
    '生成字幕后，按时间码逐条检查错别字与时间轴偏移',
  )
  assert.equal(skillSummary({ description: '用途：根据脚本，生成配图。支持中文。' }), '根据脚本，生成配图')
  assert.equal(skillSummary({ description: '转换 .srt 文件为 .vtt 格式。' }), '转换 .srt 文件为 .vtt 格式')
})

test('没有可用说明时不展示文件清单', () => {
  assert.equal(skillSummary({}), '暂无用途说明')
  assert.equal(skillSummary({ description: '样例：包含 2 个技能文件（SKILL.md），用于辅助团队完成对应工作流任务。' }), '暂无用途说明')
})

test('本机更新上云后再次在本地修改，准确识别为“本机有改动”而非误报云端冲突', () => {
  resetRememberedSyncedHashes()
  // 1. 本机从 hash-v1 改成了 hash-v2，并刚刚上传到云端（云端也变成 hash-v2，即使磁盘旧 syncedHash 仍是 hash-v1）
  const afterUploadSnap = {
    supported: true,
    skills: {
      'huangbai-script': { slug: 'huangbai-script', contentHash: 'hash-v2', syncedHash: 'hash-v1', fileCount: 4 },
    },
  }
  const syncedCmp = compareSkillWithLocal({ slug: 'huangbai-script', contentHash: 'hash-v2' }, afterUploadSnap)
  assert.equal(syncedCmp.status, 'synced')

  // 2. 随后用户在本机继续修改为 hash-v3（云端仍是刚才上传的 hash-v2），应识别为本机有改动
  const nextLocalEditSnap = {
    supported: true,
    skills: {
      'huangbai-script': { slug: 'huangbai-script', contentHash: 'hash-v3', syncedHash: 'hash-v1', fileCount: 4 },
    },
  }
  const modifiedCmp = compareSkillWithLocal({ slug: 'huangbai-script', contentHash: 'hash-v2' }, nextLocalEditSnap)
  assert.equal(modifiedCmp.status, 'local_modified')
  assert.equal(modifiedCmp.needsSync, false)

  // 3. 若本机停在 hash-v2 未动，其他成员将云端更新为 hash-v4，应识别为云端已更新而非冲突
  const teammateCloudUpdateCmp = compareSkillWithLocal({ slug: 'huangbai-script', contentHash: 'hash-v4' }, afterUploadSnap)
  assert.equal(teammateCloudUpdateCmp.status, 'outdated')
  assert.equal(teammateCloudUpdateCmp.needsSync, true)

  // 4. T6C：若本机回退到 hash-v1 同时同事把云端更新为 hash-v3，唯一权威基线是 hash-v2，应识别为双向冲突而非纯 outdated
  const localRevertedSnap = {
    supported: true,
    skills: {
      'huangbai-script': { slug: 'huangbai-script', contentHash: 'hash-v1', syncedHash: 'hash-v1', fileCount: 4 },
    },
  }
  const conflictCmp = compareSkillWithLocal({ slug: 'huangbai-script', contentHash: 'hash-v3' }, localRevertedSnap)
  assert.equal(conflictCmp.status, 'conflict')
  assert.equal(conflictCmp.needsSync, false)
  assert.equal(conflictCmp.baseHash, 'hash-v2')

  // 5. T6B：先记住旧基线 v1，之后外部工具把本机同步到 v2（磁盘 .vf-sync.json 变成 v2），再遇云端回滚到 v1，应报 outdated 而非 local_modified
  resetRememberedSyncedHashes()
  compareSkillWithLocal(
    { slug: 'video-collect', contentHash: 'hash-v1' },
    { supported: true, skills: { 'video-collect': { slug: 'video-collect', contentHash: 'hash-v1', syncedHash: 'hash-v1' } } },
  )
  const externalSyncedV2Snap = {
    supported: true,
    skills: {
      'video-collect': {
        slug: 'video-collect',
        contentHash: 'hash-v2',
        syncedHash: 'hash-v2',
        syncedAt: new Date(Date.now() + 5000).toISOString(),
      },
    },
  }
  const rollbackCmp = compareSkillWithLocal({ slug: 'video-collect', contentHash: 'hash-v1' }, externalSyncedV2Snap)
  assert.equal(rollbackCmp.status, 'outdated')
  assert.equal(rollbackCmp.needsSync, true)

  // 6. N1：窗口 A 尚未拿到新磁盘快照前用旧快照（syncedAt: T-10s）渲染了一次 local===cloud，随后收到 T-2s 的新磁盘同步 v2 快照，不应被虚高当前时间压死
  resetRememberedSyncedHashes()
  const now = Date.now()
  const tMinus10s = new Date(now - 10000).toISOString()
  const tMinus2s = new Date(now - 2000).toISOString()
  compareSkillWithLocal(
    { slug: 'n1-skill', contentHash: 'hash-v1' },
    { supported: true, skills: { 'n1-skill': { slug: 'n1-skill', contentHash: 'hash-v1', syncedHash: 'hash-v1', syncedAt: tMinus10s } } },
  )
  // 7. 仅有旧版 seed 标识，不能当成上次同步的内容版本。
  resetRememberedSyncedHashes()
  const unhydratedCloudModifiedCmp = compareSkillWithLocal(
    { slug: 'short-video-cover-generator', contentHash: '', versionHash: 'seed-legacy' },
    {
      supported: true,
      skills: {
        'short-video-cover-generator': {
          slug: 'short-video-cover-generator',
          contentHash: 'e5db744b5fee15af',
          syncedHash: 'seed-5482c5935556',
          fileCount: 75,
        },
      },
    },
  )
  assert.equal(unhydratedCloudModifiedCmp.status, 'unknown')
  assert.equal(unhydratedCloudModifiedCmp.baseHash, '')
  assert.equal(unhydratedCloudModifiedCmp.needsSync, false)

  // 8. 云端已回填真实 contentHash 后，即使旧同步记录 syncedHash 是 seed-* 格式，只要上次安装内容哈希一致，本机修改必须识别为 local_modified 而非双向冲突
  resetRememberedSyncedHashes()
  const seedSyncedLocalEditedCmp = compareSkillWithLocal(
    { slug: 'short-video-cover-generator', contentHash: 'f7a1486d9a176449', versionHash: 'f7a1486d9a176449' },
    {
      supported: true,
      skills: {
        'short-video-cover-generator': {
          slug: 'short-video-cover-generator',
          contentHash: 'e5db744b5fee15af',
          syncedHash: 'seed-5482c5935556',
          localHash: 'f7a1486d9a176449',
          fileCount: 75,
        },
      },
    },
  )
  assert.equal(seedSyncedLocalEditedCmp.status, 'local_modified')
  assert.equal(seedSyncedLocalEditedCmp.needsSync, false)
  assert.equal(seedSyncedLocalEditedCmp.baseHash, 'f7a1486d9a176449')

  // 9. 若旧同步记录是 seed-* 且本机根本未修改（local.contentHash === localHash），而云端真正更新了新包，应报单向 outdated 而非误报 conflict
  resetRememberedSyncedHashes()
  const seedSyncedCloudUpdatedOnlyCmp = compareSkillWithLocal(
    { slug: 'short-video-cover-generator', contentHash: 'cloud-v2-new-hash', versionHash: 'cloud-v2-new-hash' },
    {
      supported: true,
      skills: {
        'short-video-cover-generator': {
          slug: 'short-video-cover-generator',
          contentHash: 'f7a1486d9a176449',
          syncedHash: 'seed-5482c5935556',
          localHash: 'f7a1486d9a176449',
          fileCount: 75,
        },
      },
    },
  )
  assert.equal(seedSyncedCloudUpdatedOnlyCmp.status, 'outdated')
  assert.equal(seedSyncedCloudUpdatedOnlyCmp.needsSync, true)
})

test('N2：飞行中 refreshLocalSkills 抛错且期间发生写入时，自动重刷最新状态且 loading 绝不卡死', async () => {
  resetRememberedSyncedHashes()
  const prevWindow = globalThis.window
  let listCalls = 0
  let releaseFirstList
  const firstListGate = new Promise(resolve => { releaseFirstList = resolve })
  globalThis.window = {
    vfLocalSkills: {
      async invoke(req) {
        if (req.op === 'list') {
          listCalls++
          if (listCalls === 1) {
            await firstListGate
            throw new Error('transient list failure')
          }
          return {
            ok: true,
            baseDir: '~/.codex/skills',
            skills: { 'n2-skill': { slug: 'n2-skill', contentHash: 'hash-v2', syncedHash: 'hash-v2', fileCount: 1 } },
          }
        }
        if (req.op === 'markSynced') {
          return { ok: true, slug: req.slug, contentHash: req.versionHash, syncedHash: req.versionHash }
        }
        return { ok: true }
      },
    },
  }
  try {
    const p1 = refreshLocalSkills()
    assert.equal(getLocalSkillsSnapshot().loading, true)
    await markLocalSkillSynced('n2-skill', 'hash-v2')
    releaseFirstList()
    const snap = await p1
    assert.equal(listCalls, 2)
    assert.equal(snap.loading, false)
    assert.equal(snap.skills['n2-skill'].syncedHash, 'hash-v2')
  } finally {
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
  }
})
