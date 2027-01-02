import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, readlink, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, posix, relative, resolve, sep } from 'node:path'
import { directory, fail } from './storage.mjs'
import {
  computeEntriesHash, createZipBuffer, getCompleteSkillPackageBuffer, inspectSkillEntries,
  isIgnoredOrSensitivePath, parseZipBuffer,
} from './skills.mjs'

const validSlugRe = /^[a-zA-Z0-9._\u4e00-\u9fa5-]{1,80}$/

export function resolveLocalSkillRoots() {
  const customDir = process.env.WORKBENCH_LOCAL_SKILLS_DIR?.trim()
  if (customDir) {
    const codexDir = resolve(customDir)
    const geminiDir = process.env.WORKBENCH_LOCAL_GEMINI_SKILLS_DIR?.trim()
      ? resolve(process.env.WORKBENCH_LOCAL_GEMINI_SKILLS_DIR.trim())
      : join(dirname(codexDir), 'gemini-skills')
    return { codexDir, geminiDir, isRealHome: false }
  }
  if (process.env.WORKBENCH_SKIP_AI_CLI === '1') {
    return {
      codexDir: join(directory, 'local-codex-skills'),
      geminiDir: join(directory, 'local-gemini-skills'),
      isRealHome: false,
    }
  }
  const home = homedir()
  return {
    codexDir: join(home, '.codex', 'skills'),
    geminiDir: join(home, '.gemini', 'skills'),
    isRealHome: true,
  }
}

function assertSafeLocalSlug(baseDir, rawSlug) {
  const slug = String(rawSlug || '').trim()
  if (!slug || slug.startsWith('.') || !validSlugRe.test(slug)) {
    fail('Skill 本地目录标识无效')
  }
  const full = resolve(baseDir, slug)
  if (!full.startsWith(resolve(baseDir) + sep)) {
    fail('Skill 本地目录路径越界')
  }
  return { slug, full }
}

async function collectDirEntries(rootDir, privatePaths = [], prefix = '', collected = []) {
  for (const name of await readdir(join(rootDir, prefix))) {
    const rel = prefix ? `${prefix}/${name}` : name
    if (rel === '.vf-sync.json') continue
    if (isIgnoredOrSensitivePath(rel)) {
      privatePaths.push(rel)
      continue
    }
    const full = join(rootDir, rel)
    const info = await lstat(full)
    if (info.isDirectory()) {
      await collectDirEntries(rootDir, privatePaths, rel, collected)
    } else if (!info.isFile() || info.size > 80 * 1024 * 1024) {
      privatePaths.push(rel)
    } else {
      collected.push({ path: rel, data: await readFile(full), mode: info.mode & 0o777 })
    }
  }
  return collected
}

async function inspectLocalSkillFolder(skillDir, slug, privatePaths) {
  const dirStat = await existingPath(skillDir, stat)
  if (!dirStat || !dirStat.isDirectory()) return null
  const entries = await collectDirEntries(skillDir, privatePaths)
  if (!entries.some(e => e.path.toLowerCase() === 'skill.md')) return null

  // Normalize lowercase skill.md path name for consistent hashing
  const normalizedEntries = entries.map(e => (
    e.path.toLowerCase() === 'skill.md' && e.path !== 'SKILL.md'
      ? { ...e, path: 'SKILL.md' }
      : e
  ))
  const contentHash = computeEntriesHash(normalizedEntries)

  let syncMeta = null
  try {
    syncMeta = JSON.parse(await readFile(join(skillDir, '.vf-sync.json'), 'utf8'))
  } catch {}

  return {
    slug,
    contentHash,
    fileCount: normalizedEntries.length,
    syncedHash: typeof syncMeta?.syncedHash === 'string' ? syncMeta.syncedHash : '',
    localHash: typeof syncMeta?.localHash === 'string' ? syncMeta.localHash : '',
    syncedAt: typeof syncMeta?.syncedAt === 'string' ? syncMeta.syncedAt : '',
  }
}

export async function listLocalInstalledSkills(onlySlug) {
  const { codexDir, isRealHome } = resolveLocalSkillRoots()
  let dirNames = []
  try {
    dirNames = onlySlug ? [assertSafeLocalSlug(codexDir, onlySlug).slug] : await readdir(codexDir)
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
    return { ok: true, baseDir: isRealHome ? '~/.codex/skills' : codexDir, skills: {} }
  }

  const skills = {}
  await Promise.all(dirNames.map(async name => {
    if (!name || name.startsWith('.') || !validSlugRe.test(name)) return
    try {
      const info = await inspectLocalSkillFolder(join(codexDir, name), name)
      if (info) skills[name] = info
      else if (await existingPath(join(codexDir, name))) skills[name] = { slug: name, contentHash: '' }
    } catch {
      skills[name] = { slug: name, contentHash: '' }
    }
  }))

  return {
    ok: true,
    baseDir: isRealHome ? '~/.codex/skills' : codexDir,
    skills,
  }
}

async function ensureGeminiSymlink(codexTargetDir, geminiDir, slug) {
  let geminiExists = false
  try {
    geminiExists = (await stat(geminiDir)).isDirectory()
  } catch {}
  if (!geminiExists) return

  const linkPath = join(geminiDir, slug)
  const desiredTarget = relative(geminiDir, codexTargetDir)
  try {
    const st = await lstat(linkPath)
    if (st.isSymbolicLink()) {
      const currentTarget = await readlink(linkPath)
      if (currentTarget !== desiredTarget && resolve(geminiDir, currentTarget) !== resolve(codexTargetDir)) {
        await unlink(linkPath)
        await symlink(desiredTarget, linkPath)
      }
    }
    // If user explicitly placed a real directory in ~/.gemini/skills/<slug>, leave it untouched
  } catch (err) {
    if (err?.code === 'ENOENT') {
      await symlink(desiredTarget, linkPath).catch(() => {})
    }
  }
}

async function existingPath(path, inspect = lstat) {
  try {
    return await inspect(path)
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
    return null
  }
}

export async function installSkillZipToLocal({
  slug: rawSlug, versionHash = '', zipBuffer, expectedLocalHash, baseHash, allowOverwrite = false,
}) {
  const { codexDir, geminiDir } = resolveLocalSkillRoots()
  const { slug, full: targetDir } = assertSafeLocalSlug(codexDir, rawSlug)
  if (!Buffer.isBuffer(zipBuffer) || !zipBuffer.length) fail('安装包数据为空')

  const rawEntries = parseZipBuffer(zipBuffer)
  const inspected = inspectSkillEntries(rawEntries)
  if (versionHash && !/^seed-/i.test(versionHash) && inspected.contentHash !== versionHash) {
    fail('云端安装包与所选版本不一致，请刷新后重新同步', 409)
  }

  await mkdir(codexDir, { recursive: true })
  const stageDir = join(codexDir, `.vf-stage-${slug}-${randomUUID().slice(0, 8)}`)
  const backupDir = join(codexDir, `.vf-backup-${slug}-${randomUUID().slice(0, 8)}`)

  const moved = []
  await mkdir(stageDir, { recursive: true })
  try {
    for (const entry of inspected.entries) {
      const cleanRel = posix.normalize(entry.path).replace(/^\/+/, '')
      if (!cleanRel || cleanRel.startsWith('../') || cleanRel.includes('/../')) continue
      const destFile = resolve(stageDir, ...cleanRel.split('/'))
      if (!destFile.startsWith(resolve(stageDir) + sep)) continue
      await mkdir(dirname(destFile), { recursive: true })
      const isExec = (typeof entry.mode === 'number' && (entry.mode & 0o111) !== 0)
        || /\.(sh|bash|zsh|command)$/i.test(cleanRel)
        || (/^(scripts|bin)\//i.test(cleanRel) && /\.(py|mjs|js|ts|rb|pl)$/i.test(cleanRel))
        || (entry.data.length >= 2 && entry.data[0] === 0x23 && entry.data[1] === 0x21)
      await writeFile(destFile, entry.data, { mode: isExec ? 0o755 : 0o644 })
    }

    const actualHash = inspected.contentHash
    const syncMeta = {
      slug,
      syncedHash: versionHash || actualHash,
      localHash: actualHash,
      syncedAt: new Date().toISOString(),
    }
    await writeFile(join(stageDir, '.vf-sync.json'), JSON.stringify(syncMeta, null, 2) + '\n', { mode: 0o644 })

    const current = await existingPath(targetDir)
    const changed = '本机文件已变化或没有同步记录，请检查后再同步'
    if (current && !current.isDirectory()) fail('本机同名路径不是普通目录，已停止同步', 409)
    if (expectedLocalHash !== undefined && Boolean(expectedLocalHash) !== Boolean(current)) fail(changed, 409)

    if (current) await rename(targetDir, backupDir)
    try {
      if (current) {
        // 在移出的原目录上核对，避免下载和解压期间的编辑被覆盖。
        const privatePaths = []
        const before = await inspectLocalSkillFolder(backupDir, slug, privatePaths)
        const diskBase = /^seed-/i.test(before?.syncedHash) ? before.localHash : before?.syncedHash || before?.localHash
        if (!before || (expectedLocalHash !== undefined && before.contentHash !== expectedLocalHash)
          || (allowOverwrite !== true && before.contentHash !== (baseHash ?? diskBase))) {
          fail(changed, 409)
        }
        // 只移动不参与上传的文件。保留 .env、.git、链接和依赖目录，不复制也不打包。
        for (const rel of privatePaths) {
          const dest = join(stageDir, rel)
          if (await existingPath(dest)) fail(`本机文件「${rel}」与云端路径重名，已停止同步`, 409)
          await mkdir(dirname(dest), { recursive: true })
          await rename(join(backupDir, rel), dest)
          moved.push(rel)
        }
      }
      await rename(stageDir, targetDir)
    } catch (err) {
      while (moved.length) {
        const rel = moved.at(-1)
        await rename(join(stageDir, rel), join(backupDir, rel))
        moved.pop()
      }
      if (current) await rename(backupDir, targetDir)
      throw err
    }

    const keepBackup = current && allowOverwrite === true
    if (current && !keepBackup) await rm(backupDir, { recursive: true, force: true }).catch(() => {})
    await ensureGeminiSymlink(targetDir, geminiDir, slug)

    return {
      ok: true,
      slug,
      contentHash: actualHash,
      ...(keepBackup ? { backupDir } : {}),
      syncedHash: syncMeta.syncedHash,
      localHash: actualHash,
      syncedAt: syncMeta.syncedAt,
      fileCount: inspected.fileCount,
    }
  } finally {
    // 回滚失败时保留仍含本机文件的暂存目录。
    if (!moved.length) await rm(stageDir, { recursive: true, force: true }).catch(() => {})
  }
}

export async function packLocalSkillFolder(rawSlug) {
  const { codexDir } = resolveLocalSkillRoots()
  const { slug, full: targetDir } = assertSafeLocalSlug(codexDir, rawSlug)
  const entries = (await existingPath(targetDir, stat))?.isDirectory() ? await collectDirEntries(targetDir) : []
  if (!entries.length || !entries.some(e => e.path.toLowerCase() === 'skill.md')) {
    fail(`本机目录「${slug}」不存在或缺少 SKILL.md`, 404)
  }
  const normalizedEntries = entries.map(e => (
    e.path.toLowerCase() === 'skill.md' && e.path !== 'SKILL.md'
      ? { ...e, path: 'SKILL.md' }
      : e
  ))
  const zipBuf = createZipBuffer(normalizedEntries.map(e => ({
    ...e,
    path: `${slug}/${e.path}`,
  })))
  return {
    ok: true,
    slug,
    fileCount: normalizedEntries.length,
    contentHash: computeEntriesHash(normalizedEntries),
    zipBuffer: zipBuf,
  }
}

export async function markLocalSkillSyncedOnDisk(rawSlug, versionHash = '') {
  const { codexDir } = resolveLocalSkillRoots()
  const { slug, full: targetDir } = assertSafeLocalSlug(codexDir, rawSlug)
  const info = await inspectLocalSkillFolder(targetDir, slug)
  if (!info) fail(`本机目录「${slug}」不存在或缺少 SKILL.md`, 404)
  const cleanVersion = typeof versionHash === 'string' ? versionHash.trim() : ''
  const syncedHash = cleanVersion || info.contentHash
  const syncedAt = new Date().toISOString()
  await writeFile(
    join(targetDir, '.vf-sync.json'),
    JSON.stringify({ slug, syncedHash, localHash: info.contentHash, syncedAt }, null, 2) + '\n',
    { mode: 0o644 },
  )
  return {
    ok: true,
    slug,
    contentHash: info.contentHash,
    syncedHash,
    localHash: info.contentHash,
    syncedAt,
    fileCount: info.fileCount,
  }
}

export async function handleLoopbackLocalSkills(input = {}) {
  const op = String(input?.op || 'list')
  if (op === 'list') {
    return await listLocalInstalledSkills(input.slug)
  }
  if (op === 'syncById') {
    const { zipBuffer, skill } = await getCompleteSkillPackageBuffer(input.id || input.slug, input.githubVersion)
    const expected = input.expectedVersionHash
    const hydratingSeed = input.expectedLocalHash === '' && /^seed-/i.test(expected)
    if ((input.slug && input.slug !== skill.slug)
      || (expected && !hydratingSeed && expected !== (skill.contentHash || skill.versionHash))) {
      fail('云端版本已变化，请刷新后重新同步', 409)
    }
    return await installSkillZipToLocal({
      slug: skill.slug,
      expectedLocalHash: input.expectedLocalHash,
      baseHash: input.baseHash,
      allowOverwrite: input.allowOverwrite,
      versionHash: skill.contentHash || skill.versionHash,
      zipBuffer,
    })
  }
  if (op === 'sync') {
    const zipBuffer = Buffer.from(String(input.zipBase64 || ''), 'base64')
    return await installSkillZipToLocal({
      slug: input.slug,
      expectedLocalHash: input.expectedLocalHash,
      baseHash: input.baseHash,
      allowOverwrite: input.allowOverwrite,
      versionHash: String(input.versionHash || ''),
      zipBuffer,
    })
  }
  if (op === 'packLocal') {
    const packed = await packLocalSkillFolder(input.slug)
    return {
      ok: true,
      slug: packed.slug,
      fileCount: packed.fileCount,
      contentHash: packed.contentHash,
      zipBase64: packed.zipBuffer.toString('base64'),
    }
  }
  if (op === 'markSynced') {
    return await markLocalSkillSyncedOnDisk(input.slug, input.versionHash)
  }
  fail('未知的本机 Skill 操作')
}
