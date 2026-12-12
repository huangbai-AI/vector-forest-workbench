import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, posix } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { completeWorkbenchText } from './content-sources.mjs'
import { directory, fail, readJson, storagePrefix, writeJson } from './storage.mjs'

const rootDir = fileURLToPath(new URL('.', import.meta.url))
const skillsFile = storagePrefix + 'skills.json'
const builtinCatalogPath = join(rootDir, 'skills', 'builtin-skills.json')
const packagesDir = () => join(directory, 'skill-packages')
const stagingDir = () => join(directory, 'skill-staging')
const maxPackageBytes = 80 * 1024 * 1024
const stagingTtlMs = 60 * 60 * 1000
const emptySkills = () => ({ revision: 0, seededBuiltins: false, items: [] })
let skillWrites = Promise.resolve()

const clean = (value, limit = 200) => typeof value === 'string' ? value.trim().slice(0, limit) : ''
const ignoredSegment = /(^|\/)(\.git|node_modules|__pycache__|\.venv|venv|\.DS_Store|__MACOSX)(\/|$)/

const crcTable = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    table[i] = c >>> 0
  }
  return table
})()

function crc32(buf) {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    crc = crcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

export function parseZipBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) fail('压缩包格式无效')
  let eocdOffset = -1
  const minOffset = Math.max(0, buffer.length - 65558)
  for (let i = buffer.length - 22; i >= minOffset; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) fail('未识别到有效的 ZIP 压缩包，请上传 .zip / .skill 文件或文件夹')
  const totalEntries = buffer.readUInt16LE(eocdOffset + 10)
  const cdSize = buffer.readUInt32LE(eocdOffset + 12)
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16)
  if (cdOffset === 0xffffffff || cdOffset + cdSize > buffer.length) fail('压缩包结构超出范围')

  const entries = []
  let ptr = cdOffset
  let totalUncompressed = 0
  for (let i = 0; i < totalEntries && ptr + 46 <= buffer.length; i++) {
    if (buffer.readUInt32LE(ptr) !== 0x02014b50) fail('压缩包目录结构损坏')
    const method = buffer.readUInt16LE(ptr + 10)
    const compressedSize = buffer.readUInt32LE(ptr + 20)
    const uncompressedSize = buffer.readUInt32LE(ptr + 24)
    const nameLen = buffer.readUInt16LE(ptr + 28)
    const extraLen = buffer.readUInt16LE(ptr + 30)
    const commentLen = buffer.readUInt16LE(ptr + 32)
    const localOffset = buffer.readUInt32LE(ptr + 42)
    const rawName = buffer.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8').replace(/\\/g, '/')
    ptr += 46 + nameLen + extraLen + commentLen

    if (!rawName || rawName.endsWith('/')) continue
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) fail('压缩包文件头损坏')
    const localNameLen = buffer.readUInt16LE(localOffset + 26)
    const localExtraLen = buffer.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + compressedSize
    if (dataEnd > buffer.length) fail('压缩包数据不完整')
    totalUncompressed += uncompressedSize
    if (totalUncompressed > maxPackageBytes * 2) fail('解压后内容过大，请精简后再上传')

    const slice = buffer.subarray(dataStart, dataEnd)
    let data
    if (method === 0) data = Buffer.from(slice)
    else if (method === 8) data = inflateRawSync(slice)
    else fail(`暂不支持该 ZIP 压缩算法（method ${method}），请使用标准 ZIP 重新打包`)
    entries.push({ path: rawName, data })
  }
  return entries
}

export function createZipBuffer(entries) {
  const localParts = []
  const centralParts = []
  let offset = 0

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.path, 'utf8')
    const rawData = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data)
    const deflated = rawData.length > 64 ? deflateRawSync(rawData) : null
    const useDeflate = Boolean(deflated && deflated.length < rawData.length)
    const body = useDeflate ? deflated : rawData
    const method = useDeflate ? 8 : 0
    const sum = crc32(rawData)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6) // UTF-8 filename flag
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0x5821, 12)
    local.writeUInt32LE(sum, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(rawData.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0x5821, 14)
    central.writeUInt32LE(sum, 16)
    central.writeUInt32LE(body.length, 20)
    central.writeUInt32LE(rawData.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)

    localParts.push(local, nameBuf, body)
    centralParts.push(central, nameBuf)
    offset += 30 + nameBuf.length + body.length
  }

  const cdBuffer = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuffer.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, cdBuffer, eocd])
}

function sanitizeRelPath(rawPath) {
  const normalized = posix.normalize(String(rawPath || '').replace(/\\/g, '/')).replace(/^\/+/, '')
  if (!normalized || normalized === '.' || normalized.startsWith('../') || normalized.includes('/../')) return ''
  if (ignoredSegment.test(normalized)) return ''
  return normalized
}

export function parseSkillFrontmatter(markdown) {
  const text = String(markdown || '').replace(/^\uFEFF/, '')
  let fmName = ''
  let fmDesc = ''
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
  const body = match ? text.slice(match[0].length) : text
  if (match) {
    const lines = match[1].split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(lines[i])
      if (!kv) continue
      const key = kv[1].toLowerCase()
      let val = kv[2].trim()
      if (val === '|' || val === '>' || val === '|-' || val === '>-') {
        const block = []
        while (i + 1 < lines.length && /^\s+/.test(lines[i + 1])) {
          block.push(lines[++i].trim())
        }
        val = block.join(' ')
      } else {
        val = val.replace(/^['"]|['"]$/g, '')
      }
      if (key === 'name') fmName = val.trim()
      if (key === 'description') fmDesc = val.trim()
    }
  }
  const heading = body.match(/^#\s+(.+)$/m)?.[1]?.trim() || ''
  const paragraphs = body
    .split(/\r?\n\r?\n/)
    .map(p => p.replace(/^#+\s+.*$/gm, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[`*_>#-]/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(p => p.length >= 12)
  return {
    frontmatterName: clean(fmName, 100),
    frontmatterDescription: clean(fmDesc, 1000),
    headingTitle: clean(heading, 100),
    firstParagraph: clean(paragraphs[0] || '', 400),
  }
}

export function inspectSkillEntries(rawEntries, subpath = '') {
  let cleaned = []
  for (const item of rawEntries) {
    const rel = sanitizeRelPath(item.path)
    if (rel) cleaned.push({ path: rel, data: item.data })
  }
  if (!cleaned.length) fail('Skill 包中没有可读取的有效文件')

  // Strip common top-level wrapper folder (e.g. GitHub repo-main/ or zipped folder wrapper)
  const firstSegs = new Set(cleaned.map(e => e.path.split('/')[0]))
  if (firstSegs.size === 1 && cleaned.every(e => e.path.includes('/'))) {
    const prefix = [...firstSegs][0] + '/'
    cleaned = cleaned.map(e => ({ path: e.path.slice(prefix.length), data: e.data })).filter(e => e.path)
  }

  const targetSub = sanitizeRelPath(subpath).replace(/\/+$/, '')
  if (targetSub) {
    if (cleaned.some(e => e.path === targetSub)) {
      cleaned = cleaned.filter(e => e.path === targetSub).map(e => ({ path: posix.basename(e.path), data: e.data }))
    } else {
      const subPrefix = targetSub + '/'
      const scoped = cleaned.filter(e => e.path.startsWith(subPrefix)).map(e => ({ path: e.path.slice(subPrefix.length), data: e.data })).filter(e => e.path)
      if (!scoped.length) fail(`在仓库中未找到子路径「${targetSub}」`)
      cleaned = scoped
    }
  }

  // If still wrapped in one single subfolder containing SKILL.md, unwrap once more
  if (!cleaned.some(e => e.path.toLowerCase() === 'skill.md')) {
    const subRoots = new Set(cleaned.map(e => e.path.split('/')[0]))
    if (subRoots.size === 1 && cleaned.every(e => e.path.includes('/'))) {
      const prefix = [...subRoots][0] + '/'
      cleaned = cleaned.map(e => ({ path: e.path.slice(prefix.length), data: e.data })).filter(e => e.path)
    }
  }

  const skillDocEntry =
    cleaned.find(e => e.path === 'SKILL.md') ||
    cleaned.find(e => e.path.toLowerCase() === 'skill.md') ||
    cleaned.find(e => e.path.toLowerCase().endsWith('/skill.md')) ||
    cleaned.find(e => e.path.toLowerCase() === 'readme.md') ||
    cleaned.find(e => /\.md$/i.test(e.path))

  const skillMarkdown = skillDocEntry ? skillDocEntry.data.toString('utf8').slice(0, 24000) : ''
  const parsed = parseSkillFrontmatter(skillMarkdown)
  const files = cleaned.map(e => e.path).sort((a, b) => {
    if (a.toLowerCase() === 'skill.md') return -1
    if (b.toLowerCase() === 'skill.md') return 1
    return a.localeCompare(b)
  })
  return {
    entries: cleaned,
    files: files.slice(0, 80),
    fileCount: cleaned.length,
    skillMarkdown,
    ...parsed,
  }
}

function toSlug(value) {
  const s = String(value || '')
    .trim()
    .replace(/\.(zip|skill|md)$/i, '')
    .replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return s.slice(0, 80) || 'custom-skill'
}

export function synthesizePurposeFromSkillDoc({ skillMarkdown, files = [], name = '' }) {
  const { frontmatterDescription, headingTitle, firstParagraph } = parseSkillFrontmatter(skillMarkdown)
  if (frontmatterDescription) {
    const stripped = frontmatterDescription
      .replace(/\s*Use when[\s\S]*$/i, '')
      .replace(/\s*Trigger this skill[\s\S]*$/i, '')
      .trim()
    if (stripped.length >= 14) return stripped.slice(0, 320)
    return frontmatterDescription.slice(0, 320)
  }
  if (firstParagraph) return firstParagraph.slice(0, 320)
  const fileSummary = files.slice(0, 5).join('、')
  return `${headingTitle || name || '该 Skill'}：包含 ${files.length || 1} 个技能文件${fileSummary ? `（${fileSummary}）` : ''}，用于辅助团队完成对应工作流任务。`
}

async function analyzeSkillPurpose({ skillMarkdown, files, name, actorId }) {
  if (skillMarkdown && skillMarkdown.trim().length >= 20 && process.env.WORKBENCH_SKIP_AI_CLI !== '1') {
    let timer
    try {
      const aiText = await Promise.race([
        completeWorkbenchText({
          actorId,
          maxOutputTokens: 280,
          system: '你是团队 AI Skill 知识库管理员。请阅读用户上传的 SKILL.md 与文件列表，用 1—2 句清晰、务实的中文概括该 Skill 的核心用途与适用场景（50—140 字）。只输出纯文字说明本身，不要加标题、引号、序号或“该 Skill 用于”之外的多余寒暄。',
          prompt: `Skill 名称：${name}\n包含文件（共 ${files.length} 个）：${files.slice(0, 25).join(', ')}\n\nSKILL.md 内容：\n${skillMarkdown.slice(0, 9000)}`,
        }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('AI 解析超时')), 22000)
          timer.unref?.()
        }),
      ])
      const cleaned = aiText.replace(/^["'「『]|["'」』]$/g, '').replace(/\s+/g, ' ').trim()
      if (cleaned.length >= 12) return cleaned.slice(0, 500)
    } catch {
    } finally {
      clearTimeout(timer)
    }
  }
  return synthesizePurposeFromSkillDoc({ skillMarkdown, files, name })
}

export function parseGithubRepoUrl(rawUrl) {
  const text = clean(rawUrl, 600)
  if (!text) fail('请填写 GitHub 仓库地址')
  const sshMatch = /^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(text)
  if (sshMatch) {
    return {
      owner: sshMatch[1],
      repo: sshMatch[2],
      branch: '',
      subpath: '',
      canonicalUrl: `https://github.com/${sshMatch[1]}/${sshMatch[2]}`,
    }
  }
  let url
  try { url = new URL(text) } catch { fail('请填写有效的 GitHub 仓库链接（如 https://github.com/owner/repo）') }
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com') {
    fail('目前仅支持 https://github.com/... 仓库地址')
  }
  const parts = url.pathname.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean)
  if (parts.length < 2) fail('请填写完整的 GitHub 仓库地址（包含 owner/repo）')
  const owner = parts[0]
  const repo = parts[1].replace(/\.git$/i, '')
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) fail('GitHub 仓库名称格式无效')

  let branch = ''
  let subpath = ''
  if (parts.length >= 4 && (parts[2] === 'tree' || parts[2] === 'blob')) {
    branch = parts[3]
    subpath = parts.slice(4).join('/')
    if (parts[2] === 'blob' && /skill\.md$/i.test(subpath)) {
      subpath = posix.dirname(subpath)
      if (subpath === '.') subpath = ''
    }
  }
  const canonicalUrl = `https://github.com/${owner}/${repo}` + (branch ? `/tree/${branch}${subpath ? '/' + subpath : ''}` : '')
  return { owner, repo, branch, subpath, canonicalUrl }
}

async function fetchGithubSkillPackage(rawUrl) {
  const parsed = parseGithubRepoUrl(rawUrl)
  const headers = {
    'User-Agent': 'VectorForest-Workbench/1.0',
    Accept: 'application/vnd.github+json',
    ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN.trim()}` } : {}),
  }

  let branch = parsed.branch
  if (!branch) {
    try {
      const metaRes = await fetch(`https://api.github.com/repos/${parsed.owner}/${parsed.repo}`, {
        headers,
        signal: AbortSignal.timeout(12000),
      })
      if (metaRes.status === 404) fail('找不到该 GitHub 仓库（请确认仓库存在且为公开仓库）', 404)
      if (metaRes.ok) {
        const meta = await metaRes.json().catch(() => null)
        branch = meta?.default_branch || ''
      }
    } catch (error) {
      if (error.status) throw error
    }
  }

  const branchCandidates = branch ? [branch] : ['main', 'master']
  let zipBytes = null
  let resolvedBranch = ''
  for (const candidate of branchCandidates) {
    let res
    try {
      res = await fetch(`https://codeload.github.com/${parsed.owner}/${parsed.repo}/zip/${encodeURIComponent(candidate)}`, {
        headers: { 'User-Agent': 'VectorForest-Workbench/1.0' },
        signal: AbortSignal.timeout(180000),
      })
    } catch {
      fail('连接 GitHub 下载仓库失败，请稍后重试', 502)
    }
    if (res.ok) {
      const arr = await res.arrayBuffer()
      if (arr.byteLength > maxPackageBytes) fail('GitHub 仓库体积超过 80 MB 上限', 413)
      zipBytes = Buffer.from(arr)
      resolvedBranch = candidate
      break
    }
    if (res.status === 404 && branchCandidates.length === 1) {
      fail('找不到该 GitHub 仓库或分支，请核对仓库地址与公开权限', 404)
    }
  }
  if (!zipBytes) fail('无法从 GitHub 读取该仓库，请确认仓库公开且包含 main/master 分支', 404)

  let githubCommit = ''
  try {
    const commitRes = await fetch(`https://api.github.com/repos/${parsed.owner}/${parsed.repo}/commits/${encodeURIComponent(resolvedBranch)}`, {
      headers,
      signal: AbortSignal.timeout(8000),
    })
    if (commitRes.ok) {
      const commitData = await commitRes.json().catch(() => null)
      githubCommit = typeof commitData?.sha === 'string' ? commitData.sha.slice(0, 7) : ''
    }
  } catch {}

  const rawEntries = parseZipBuffer(zipBytes)
  const inspected = inspectSkillEntries(rawEntries, parsed.subpath)
  const fallbackSlug = parsed.subpath ? posix.basename(parsed.subpath) : parsed.repo
  const detectedSlug = toSlug(inspected.frontmatterName || fallbackSlug)
  const cleanZip = createZipBuffer(inspected.entries.map(e => ({ path: `${detectedSlug}/${e.path}`, data: e.data })))
  return {
    zipBuffer: cleanZip,
    githubUrl: parsed.canonicalUrl,
    githubCommit,
    detectedSlug,
    detectedName: inspected.headingTitle || inspected.frontmatterName || fallbackSlug,
    ...inspected,
  }
}

async function cleanupStaging() {
  let files
  try { files = await readdir(stagingDir()) } catch { return }
  const cutoff = Date.now() - stagingTtlMs
  await Promise.all(files.map(async file => {
    const full = join(stagingDir(), file)
    try {
      const info = await stat(full)
      if (info.mtimeMs < cutoff) await unlink(full)
    } catch {}
  }))
}

export async function acceptSkillPackage(request, rawHintName = '') {
  const declared = Number(request.headers['content-length'] || 0)
  if (declared > maxPackageBytes) fail('Skill 包体积不能超过 80 MB', 413)
  const chunks = []
  let bytes = 0
  for await (const chunk of request) {
    bytes += chunk.length
    if (bytes > maxPackageBytes) fail('Skill 包体积不能超过 80 MB', 413)
    chunks.push(chunk)
  }
  if (!bytes) fail('上传的文件为空')
  const rawBuf = Buffer.concat(chunks)

  const hint = clean(rawHintName, 160)
  let rawEntries
  if (rawBuf.length >= 4 && rawBuf.readUInt32LE(0) === 0x04034b50) {
    rawEntries = parseZipBuffer(rawBuf)
  } else {
    // Allow direct single SKILL.md / .md upload as well
    const text = rawBuf.toString('utf8')
    if (!text.trim()) fail('无法识别上传的 Skill 文件')
    const entryName = /\.md$/i.test(hint) ? posix.basename(hint) : 'SKILL.md'
    rawEntries = [{ path: entryName, data: rawBuf }]
  }

  const inspected = inspectSkillEntries(rawEntries)
  const fallbackName = hint.replace(/\.(zip|skill|md)$/i, '') || 'custom-skill'
  const detectedSlug = toSlug(inspected.frontmatterName || fallbackName)
  const normalizedZip = createZipBuffer(inspected.entries.map(e => ({ path: `${detectedSlug}/${e.path}`, data: e.data })))
  const detectedName = clean(inspected.headingTitle || inspected.frontmatterName || fallbackName, 100)
  const token = randomUUID()

  await mkdir(stagingDir(), { recursive: true, mode: 0o700 })
  const meta = {
    token,
    detectedName,
    detectedSlug,
    frontmatterDescription: inspected.frontmatterDescription,
    skillMarkdown: inspected.skillMarkdown,
    files: inspected.files,
    fileCount: inspected.fileCount,
    packageSize: normalizedZip.length,
    createdAt: Date.now(),
  }
  await Promise.all([
    writeFile(join(stagingDir(), `${token}.zip`), normalizedZip, { mode: 0o600 }),
    writeFile(join(stagingDir(), `${token}.json`), JSON.stringify(meta), { mode: 0o600 }),
  ])
  void cleanupStaging()
  return {
    packageToken: token,
    detectedName,
    detectedSlug,
    frontmatterDescription: inspected.frontmatterDescription,
    skillMarkdown: inspected.skillMarkdown,
    files: inspected.files,
    fileCount: inspected.fileCount,
    packageSize: normalizedZip.length,
  }
}

async function consumeStagedPackage(token) {
  if (!/^[a-f0-9-]{36}$/.test(token || '')) fail('上传临时凭证无效，请重新选择文件')
  const zipPath = join(stagingDir(), `${token}.zip`)
  const metaPath = join(stagingDir(), `${token}.json`)
  let zipBuffer
  let meta
  try {
    ;[zipBuffer, meta] = await Promise.all([
      readFile(zipPath),
      readFile(metaPath, 'utf8').then(JSON.parse),
    ])
  } catch {
    fail('上传临时文件已过期，请重新选择 Skill 文件')
  }
  await Promise.all([unlink(zipPath).catch(() => {}), unlink(metaPath).catch(() => {})])
  return { zipBuffer, ...meta }
}

function queueWrite(fn) {
  const op = skillWrites.then(fn)
  skillWrites = op.catch(() => {})
  return op
}

async function loadBuiltinCatalog() {
  if (process.env.WORKBENCH_DISABLE_BUILTIN_SKILLS === '1') return []
  try {
    const raw = await readFile(builtinCatalogPath, 'utf8')
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

async function ensureSkillsInitialized() {
  const loaded = await readJson(skillsFile, emptySkills)
  if (loaded.data.seededBuiltins) return loaded.data
  const builtins = await loadBuiltinCatalog()
  if (!builtins.length) return loaded.data
  return queueWrite(async () => {
    const { data, etag } = await readJson(skillsFile, emptySkills, true)
    if (data.seededBuiltins) return data
    const existingSlugs = new Set((data.items || []).map(item => item.slug))
    const seeded = builtins.filter(item => !existingSlugs.has(item.slug))
    data.items = [...(data.items || []), ...seeded]
    data.seededBuiltins = true
    data.revision = (data.revision || 0) + 1
    await writeJson(skillsFile, data, etag)
    return data
  })
}

export async function readSkills() {
  const data = await ensureSkillsInitialized()
  return {
    revision: data.revision || 0,
    items: Array.isArray(data.items) ? data.items : [],
  }
}

export async function saveSkill(input, actor) {
  await ensureSkillsInitialized()
  const id = clean(input?.id, 72)
  const packageToken = clean(input?.packageToken, 72)
  const rawGithubUrl = clean(input?.githubUrl, 600)
  const syncGithub = Boolean(input?.syncGithub || (!id && !packageToken && rawGithubUrl))
  const manualDesc = clean(input?.description, 1200)
  const clientAiDesc = clean(input?.clientAiDescription, 1200)

  let existing = null
  if (id) {
    const current = (await readJson(skillsFile, emptySkills)).data
    existing = (current.items || []).find(item => item.id === id)
    if (!existing) fail('找不到该 Skill，可能已被删除', 404)
  } else if (!packageToken && !rawGithubUrl) {
    fail('请先上传 Skill 文件/文件夹，或填写 GitHub 仓库地址')
  }

  let pkg = null
  let githubUrl = rawGithubUrl ? parseGithubRepoUrl(rawGithubUrl).canonicalUrl : (existing?.githubUrl || '')
  let githubCommit = existing?.githubCommit || ''

  if (packageToken) {
    pkg = await consumeStagedPackage(packageToken)
  } else if (syncGithub) {
    const targetUrl = rawGithubUrl || existing?.githubUrl || ''
    if (!targetUrl) fail('请填写要读取的 GitHub 仓库地址')
    pkg = await fetchGithubSkillPackage(targetUrl)
    githubUrl = pkg.githubUrl
    githubCommit = pkg.githubCommit || githubCommit
  }

  const effectiveMarkdown = pkg ? pkg.skillMarkdown : (existing?.skillMarkdown || '')
  const effectiveFiles = pkg ? pkg.files : (existing?.files || [])
  const effectiveName = clean(input?.name, 100) || (existing ? existing.name : '') || pkg?.detectedName || '未命名 Skill'
  const effectiveSlug = existing?.slug || pkg?.detectedSlug || toSlug(effectiveName)

  let description = ''
  let descriptionSource = existing?.descriptionSource || 'manual'
  if (manualDesc) {
    description = manualDesc
    descriptionSource = 'manual'
  } else if (clientAiDesc) {
    description = clientAiDesc
    descriptionSource = 'ai'
  } else if (!existing || input?.refreshDescription || !existing.description) {
    description = await analyzeSkillPurpose({
      skillMarkdown: effectiveMarkdown,
      files: effectiveFiles,
      name: effectiveName,
      actorId: actor.id,
    })
    descriptionSource = 'ai'
  } else if (pkg && existing.descriptionSource === 'ai') {
    description = await analyzeSkillPurpose({
      skillMarkdown: effectiveMarkdown,
      files: effectiveFiles,
      name: effectiveName,
      actorId: actor.id,
    })
    descriptionSource = 'ai'
  } else {
    description = existing.description
  }

  const targetId = existing?.id || randomUUID()
  if (pkg?.zipBuffer) {
    await mkdir(packagesDir(), { recursive: true, mode: 0o700 })
    await writeFile(join(packagesDir(), `${targetId}.zip`), pkg.zipBuffer, { mode: 0o600 })
  }

  const now = new Date().toISOString()
  const person = { id: actor.id, name: actor.name, username: actor.username }

  return queueWrite(async () => {
    const { data, etag } = await readJson(skillsFile, emptySkills, true)
    const items = Array.isArray(data.items) ? data.items : []
    const record = {
      id: targetId,
      name: effectiveName,
      slug: effectiveSlug,
      description,
      descriptionSource,
      builtin: Boolean(existing?.builtin),
      githubUrl: rawGithubUrl === '' && input?.clearGithub ? '' : githubUrl,
      githubCommit,
      fileCount: pkg ? pkg.fileCount : (existing?.fileCount || 1),
      packageSize: pkg ? pkg.zipBuffer.length : (existing?.packageSize || 0),
      files: effectiveFiles,
      skillMarkdown: effectiveMarkdown,
      uploadedBy: existing?.uploadedBy || person,
      updatedBy: person,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    }
    const idx = items.findIndex(item => item.id === targetId)
    if (idx >= 0) items[idx] = record
    else items.unshift(record)
    data.items = items
    data.revision = (data.revision || 0) + 1
    await writeJson(skillsFile, data, etag)
    return { revision: data.revision, items: data.items, saved: record }
  })
}

export async function deleteSkill(input) {
  await ensureSkillsInitialized()
  const id = clean(input?.id, 72)
  if (!id) fail('缺少 Skill ID')
  return queueWrite(async () => {
    const { data, etag } = await readJson(skillsFile, emptySkills, true)
    const items = Array.isArray(data.items) ? data.items : []
    const idx = items.findIndex(item => item.id === id)
    if (idx < 0) fail('找不到该 Skill', 404)
    items.splice(idx, 1)
    data.items = items
    data.revision = (data.revision || 0) + 1
    await writeJson(skillsFile, data, etag)
    await unlink(join(packagesDir(), `${id}.zip`)).catch(() => {})
    return { revision: data.revision, items: data.items }
  })
}

export async function sendSkillPackage(response, id, method) {
  await ensureSkillsInitialized()
  const cleanId = clean(id, 72)
  if (!/^[a-zA-Z0-9_-]{4,72}$/.test(cleanId)) fail('找不到该 Skill 安装包', 404)
  const { items } = await readSkills()
  const skill = items.find(item => item.id === cleanId)
  if (!skill) fail('找不到该 Skill', 404)

  const filePath = join(packagesDir(), `${skill.id}.zip`)
  let fileSize = 0
  try {
    fileSize = (await stat(filePath)).size
  } catch {
    // Fallback if zip file was missing (e.g. fresh clone from builtin catalog): pack SKILL.md on the fly
    const fallbackZip = createZipBuffer([
      { path: `${skill.slug || 'skill'}/SKILL.md`, data: Buffer.from(skill.skillMarkdown || `# ${skill.name}\n\n${skill.description}\n`, 'utf8') },
    ])
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
    await writeFile(filePath, fallbackZip, { mode: 0o600 })
    fileSize = fallbackZip.length
  }

  const safeSlug = (skill.slug || 'skill').replace(/[^a-zA-Z0-9._-]/g, '-') || 'skill'
  response.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Length': fileSize,
    'Content-Disposition': `attachment; filename="${safeSlug}.zip"`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  if (method === 'HEAD') {
    response.end()
    return
  }
  await pipeline(createReadStream(filePath), response)
}
