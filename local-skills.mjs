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

async function collectDirEntries(rootDir, currentDir = rootDir, prefix = '', collected = []) {
  let names
  try {
    names = await readdir(currentDir)
  } catch {
    return collected
  }
  for (const name of names) {
    const rel = prefix ? `${prefix}/${name}` : name
    if (isIgnoredOrSensitivePath(rel)) continue
    const full = join(currentDir, name)
    let info
    try {
      info = await lstat(full)
    } catch {
      continue
    }
    if (info.isSymbolicLink()) continue
    if (info.isDirectory()) {
      await collectDirEntries(rootDir, full, rel, collected)
    } else if (info.isFile()) {
      if (info.size > 80 * 1024 * 1024) continue
      const data = await readFile(full)
      collected.push({
        path: rel,
        data,
        mode: info.mode & 0o777,
      })
    }
  }
  return collected
}

async function inspectLocalSkillFolder(skillDir, slug) {
  let dirStat
  try {
    dirStat = await stat(skillDir)
  } catch {
    return null
  }
  if (!dirStat.isDirectory()) return null

  const entries = await collectDirEntries(skillDir)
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

export async function listLocalInstalledSkills() {
  const { codexDir, isRealHome } = resolveLocalSkillRoots()
  let dirNames = []
  try {
    dirNames = await readdir(codexDir)
  } catch {
    return { ok: true, baseDir: isRealHome ? '~/.codex/skills' : codexDir, skills: {} }
  }

  const skills = {}
  await Promise.all(dirNames.map(async name => {
    if (!name || name.startsWith('.') || !validSlugRe.test(name)) return
    const info = await inspectLocalSkillFolder(join(codexDir, name), name)
    if (info) skills[name] = info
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

export async function installSkillZipToLocal({ slug: rawSlug, versionHash = '', zipBuffer }) {
  const { codexDir, geminiDir } = resolveLocalSkillRoots()
  const { slug, full: targetDir } = assertSafeLocalSlug(codexDir, rawSlug)
  if (!Buffer.isBuffer(zipBuffer) || !zipBuffer.length) fail('安装包数据为空')

  const rawEntries = parseZipBuffer(zipBuffer)
  const inspected = inspectSkillEntries(rawEntries)

  await mkdir(codexDir, { recursive: true })
  const stageDir = join(codexDir, `.vf-stage-${slug}-${randomUUID().slice(0, 8)}`)
  const backupDir = join(codexDir, `.vf-backup-${slug}-${randomUUID().slice(0, 8)}`)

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

    const actualHash = computeEntriesHash(inspected.entries)
    const syncMeta = {
      slug,
      syncedHash: versionHash || actualHash,
      localHash: actualHash,
      syncedAt: new Date().toISOString(),
    }
    await writeFile(join(stageDir, '.vf-sync.json'), JSON.stringify(syncMeta, null, 2) + '\n', { mode: 0o644 })

    let hadExisting = false
    try {
      const existingStat = await lstat(targetDir)
      hadExisting = Boolean(existingStat)
    } catch {}

    if (hadExisting) {
      await rename(targetDir, backupDir)
      // Preserve existing .git repository metadata if present
      try {
        const gitStat = await lstat(join(backupDir, '.git'))
        if (gitStat) {
          await rename(join(backupDir, '.git'), join(stageDir, '.git'))
        }
      } catch {}
    }

    try {
      await rename(stageDir, targetDir)
    } catch (err) {
      if (hadExisting) await rename(backupDir, targetDir).catch(() => {})
      throw err
    }

    if (hadExisting) {
      await rm(backupDir, { recursive: true, force: true }).catch(() => {})
    }
    await ensureGeminiSymlink(targetDir, geminiDir, slug)

    return {
      ok: true,
      slug,
      contentHash: actualHash,
      syncedHash: syncMeta.syncedHash,
      localHash: actualHash,
      syncedAt: syncMeta.syncedAt,
      fileCount: inspected.fileCount,
    }
  } finally {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {})
  }
}

export async function packLocalSkillFolder(rawSlug) {
  const { codexDir } = resolveLocalSkillRoots()
  const { slug, full: targetDir } = assertSafeLocalSlug(codexDir, rawSlug)
  const entries = await collectDirEntries(targetDir)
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
    return await listLocalInstalledSkills()
  }
  if (op === 'syncById') {
    const { zipBuffer, skill } = await getCompleteSkillPackageBuffer(input.id || input.slug)
    return await installSkillZipToLocal({
      slug: input.slug || skill.slug,
      versionHash: skill.contentHash || skill.versionHash,
      zipBuffer,
    })
  }
  if (op === 'sync') {
    const zipBuffer = Buffer.from(String(input.zipBase64 || ''), 'base64')
    return await installSkillZipToLocal({
      slug: input.slug,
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
