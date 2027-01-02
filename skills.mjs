import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import {
  deleteObjects as ossDelete,
  getObjectBuffer,
  getObjectStream,
  headObject as ossHead,
  isTosEnabled as isOssEnabled,
  putObject as ossPut,
} from './volc-tos.mjs'
import { cloud, directory, fail, readJson, storagePrefix, writeJson } from './storage.mjs'
import { assertModuleAccess, assertSuperAdmin, isSuperAdmin } from './accounts.mjs'
import { cleanSkillDisplayName, skillDisplayName, sortSkillsByCategory } from './src/skill-summary.js'

const rootDir = fileURLToPath(new URL('.', import.meta.url))
const skillsFile = storagePrefix + 'skills.json'
const skillsGithubAuthFile = storagePrefix + 'skills-github-auth.json'
const builtinCatalogPath = join(rootDir, 'skills', 'builtin-skills.json')
const packagesDir = () => join(directory, 'skill-packages')
const stagingDir = () => join(directory, 'skill-staging')
const ossPkgKey = id => `${storagePrefix}skill-packages/${id}.zip`
const ossStageZipKey = token => `${storagePrefix}skill-staging/${token}.zip`
const ossStageMetaKey = token => `${storagePrefix}skill-staging/${token}.json`

const maxPackageBytes = 80 * 1024 * 1024
const maxUncompressedBytes = maxPackageBytes * 2
const maxEntryCount = 2500
const maxMarkdownChars = 512000
const stagingTtlMs = 60 * 60 * 1000
const githubCheckCooldownMs = 5 * 60 * 1000

export const SKILL_CATEGORIES = ['planning', 'production', 'operations', 'general']

const emptySkills = () => ({
  revision: 0,
  seededBuiltins: false,
  seededBuiltinIds: [],
  deletedBuiltinIds: [],
  items: [],
})

let skillWrites = Promise.resolve()
let lastGithubCheckAt = 0
let activeGithubCheck = null
const activeDocEntryCache = new Map() // key: `${id}:${versionHash}:${relPath}` -> text

const clean = (value, limit = 200) => typeof value === 'string' ? value.trim().slice(0, limit) : ''

const ignoredSegment = /(^|\/)(\.git|node_modules|__pycache__|\.venv|venv|\.DS_Store|__MACOSX|\.pytest_cache|\.mypy_cache|\.vf-sync\.json|\.idea|\.vscode)(\/|$)/
const allowedEnvExample = /^\.env\.(example|sample|template|defaults)$/i

export function isIgnoredOrSensitivePath(relPath) {
  if (!relPath || ignoredSegment.test(relPath)) return true
  const base = posix.basename(relPath)
  if (/^\.env$/i.test(base)) return true
  if (/^\.env\..+/i.test(base) && !allowedEnvExample.test(base)) return true
  if (/\.(pem|key|p12|pfx)$/i.test(base)) return true
  if (/^(id_rsa|id_ed25519)(\..+)?$/i.test(base)) return true
  if (/^(\.npmrc|\.pypirc|credentials\.json|client_secret.*\.json)$/i.test(base)) return true
  return false
}

export function normalizeSkillCategory(rawCategory, meta = {}) {
  const cat = typeof rawCategory === 'string' ? rawCategory.trim().toLowerCase() : ''
  if (SKILL_CATEGORIES.includes(cat)) return cat
  const slug = String(meta?.slug || '').toLowerCase()
  const builtinMap = {
    'huangbai-script': 'planning',
    'video-collect': 'planning',
    'huangbai-broll-maker': 'production',
    'huangbai-cover-and-copy': 'production',
    'short-video-cover-generator': 'production',
    'huangbai-aroll-maker': 'production',
    'huangbai-video-editor': 'production',
    'huangbai-videocheck': 'production',
    'huangbai-guoshen': 'operations',
  }
  if (builtinMap[slug]) return builtinMap[slug]
  const probe = `${meta?.name || ''} ${slug} ${meta?.description || ''}`
  if (/选题|写稿|脚本|大纲|策划|定题|topic|script|outline/.test(probe)) return 'planning'
  if (/过审|风险预检|发布|运营|数据复盘|评论维护|社群|publish|guoshen|analytics/.test(probe)) return 'operations'
  if (/b-?roll|a-?roll|配画|口播|剪辑|剪映|封面|拆表|审片|录屏|动画|配音|数字人|字幕|cover|video-editor|videocheck/i.test(probe)) return 'production'
  return 'general'
}

export function computeEntriesHash(entries) {
  const normalized = []
  for (const item of entries || []) {
    const rel = sanitizeRelPath(item.path)
    if (!rel) continue
    const buf = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data || '')
    const fileSha = createHash('sha256').update(buf).digest('hex')
    normalized.push({ path: rel, size: buf.length, sha: fileSha })
  }
  normalized.sort((a, b) => Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8')))
  const overall = createHash('sha256')
  for (const row of normalized) {
    overall.update(`${row.path}\t${row.size}\t${row.sha}\n`, 'utf8')
  }
  return overall.digest('hex').slice(0, 16)
}

function computeSeedVersionHash(record, commitOverride = record?.githubCommit) {
  const seed = `${record?.slug || ''}:${commitOverride || ''}:${record?.updatedAt || ''}:${record?.packageSize || 0}`
  return 'seed-' + createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 12)
}

function fallbackVersionHash(record) {
  if (record?.contentHash) return record.contentHash
  return computeSeedVersionHash(record)
}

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

function dateToDos(date = new Date()) {
  const d = date instanceof Date && Number.isFinite(date.getTime()) ? date : new Date()
  const year = Math.min(2107, Math.max(1980, d.getFullYear()))
  const dosDate = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
  const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)
  return { dosDate: dosDate & 0xffff, dosTime: dosTime & 0xffff }
}

function inferEntryMode(relPath, data, explicitMode) {
  if (typeof explicitMode === 'number' && (explicitMode & 0o777) !== 0) {
    return 0o100000 | (explicitMode & 0o777)
  }
  if (/\.(sh|bash|zsh|command)$/i.test(relPath)) return 0o100755
  if (/^(scripts|bin)\//i.test(relPath) && /\.(py|mjs|js|ts|rb|pl)$/i.test(relPath)) return 0o100755
  if (Buffer.isBuffer(data) && data.length >= 2 && data[0] === 0x23 && data[1] === 0x21) return 0o100755
  return 0o100644
}

function readZip64Extra(extraBuf, needUncompressed, needCompressed, needOffset) {
  let pos = 0
  while (pos + 4 <= extraBuf.length) {
    const headerId = extraBuf.readUInt16LE(pos)
    const dataSize = extraBuf.readUInt16LE(pos + 2)
    pos += 4
    if (pos + dataSize > extraBuf.length) break
    if (headerId === 0x0001) {
      let cursor = pos
      const out = {}
      if (needUncompressed && cursor + 8 <= pos + dataSize) {
        out.uncompressedSize = Number(extraBuf.readBigUInt64LE(cursor))
        cursor += 8
      }
      if (needCompressed && cursor + 8 <= pos + dataSize) {
        out.compressedSize = Number(extraBuf.readBigUInt64LE(cursor))
        cursor += 8
      }
      if (needOffset && cursor + 8 <= pos + dataSize) {
        out.localOffset = Number(extraBuf.readBigUInt64LE(cursor))
      }
      return out
    }
    pos += dataSize
  }
  return null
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
  let totalEntries = buffer.readUInt16LE(eocdOffset + 10)
  let cdSize = buffer.readUInt32LE(eocdOffset + 12)
  let cdOffset = buffer.readUInt32LE(eocdOffset + 16)

  // Support ZIP64 End of Central Directory Locator (20 bytes right before EOCD)
  if ((totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) && eocdOffset >= 20) {
    const locOffset = eocdOffset - 20
    if (buffer.readUInt32LE(locOffset) === 0x07064b50) {
      const zip64EocdOffset = Number(buffer.readBigUInt64LE(locOffset + 8))
      if (zip64EocdOffset >= 0 && zip64EocdOffset + 56 <= buffer.length && buffer.readUInt32LE(zip64EocdOffset) === 0x06064b50) {
        totalEntries = Number(buffer.readBigUInt64LE(zip64EocdOffset + 32))
        cdSize = Number(buffer.readBigUInt64LE(zip64EocdOffset + 40))
        cdOffset = Number(buffer.readBigUInt64LE(zip64EocdOffset + 48))
      }
    }
  }

  if (!Number.isFinite(cdOffset) || cdOffset < 0 || cdOffset + cdSize > buffer.length) fail('压缩包结构超出范围')
  if (totalEntries > maxEntryCount) fail(`压缩包内文件过多（超过 ${maxEntryCount} 个），请精简后再上传`)

  const entries = []
  let ptr = cdOffset
  let actualTotalUncompressed = 0
  for (let i = 0; i < totalEntries && ptr + 46 <= buffer.length; i++) {
    if (buffer.readUInt32LE(ptr) !== 0x02014b50) fail('压缩包目录结构损坏')
    const versionMadeBy = buffer.readUInt16LE(ptr + 4)
    const method = buffer.readUInt16LE(ptr + 10)
    const dosTime = buffer.readUInt16LE(ptr + 12)
    const dosDate = buffer.readUInt16LE(ptr + 14)
    const expectedCrc = buffer.readUInt32LE(ptr + 16)
    let compressedSize = buffer.readUInt32LE(ptr + 20)
    let uncompressedSize = buffer.readUInt32LE(ptr + 24)
    const nameLen = buffer.readUInt16LE(ptr + 28)
    const extraLen = buffer.readUInt16LE(ptr + 30)
    const commentLen = buffer.readUInt16LE(ptr + 32)
    const externalAttrs = buffer.readUInt32LE(ptr + 38)
    let localOffset = buffer.readUInt32LE(ptr + 42)
    const nameEnd = ptr + 46 + nameLen
    const extraEnd = nameEnd + extraLen
    if (extraEnd + commentLen > buffer.length) fail('压缩包目录条目损坏')
    const rawName = buffer.subarray(ptr + 46, nameEnd).toString('utf8').replace(/\\/g, '/')

    if (uncompressedSize === 0xffffffff || compressedSize === 0xffffffff || localOffset === 0xffffffff) {
      const z64 = readZip64Extra(
        buffer.subarray(nameEnd, extraEnd),
        uncompressedSize === 0xffffffff,
        compressedSize === 0xffffffff,
        localOffset === 0xffffffff,
      )
      if (z64?.uncompressedSize !== undefined) uncompressedSize = z64.uncompressedSize
      if (z64?.compressedSize !== undefined) compressedSize = z64.compressedSize
      if (z64?.localOffset !== undefined) localOffset = z64.localOffset
    }
    ptr = extraEnd + commentLen

    if (!rawName || rawName.endsWith('/')) continue
    // Skip Unix symlinks to prevent symlink escape
    const hostOs = (versionMadeBy >> 8) & 0xff
    const unixMode = hostOs === 3 ? ((externalAttrs >>> 16) & 0xffff) : 0
    if ((unixMode & 0o170000) === 0o120000) continue

    if (localOffset < 0 || localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
      fail('压缩包文件头损坏')
    }
    const localNameLen = buffer.readUInt16LE(localOffset + 26)
    const localExtraLen = buffer.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + compressedSize
    if (dataEnd > buffer.length) fail('压缩包数据不完整')
    if (uncompressedSize > maxUncompressedBytes) fail('解压后内容过大，请精简后再上传', 413)

    const remainingBudget = maxUncompressedBytes - actualTotalUncompressed
    if (remainingBudget <= 0) fail('解压后内容过大，请精简后再上传', 413)

    const slice = buffer.subarray(dataStart, dataEnd)
    let data
    if (method === 0) {
      if (slice.length > remainingBudget) fail('解压后内容过大，请精简后再上传', 413)
      data = Buffer.from(slice)
    } else if (method === 8) {
      try {
        data = inflateRawSync(slice, { maxOutputLength: remainingBudget })
      } catch (err) {
        if (err?.code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength|too large/i.test(err?.message || '')) {
          fail('解压后内容过大，请精简后再上传', 413)
        }
        fail('压缩包内文件损坏，解压失败')
      }
    } else {
      fail(`暂不支持该 ZIP 压缩算法（method ${method}），请使用标准 ZIP 重新打包`)
    }

    actualTotalUncompressed += data.length
    if (actualTotalUncompressed > maxUncompressedBytes) fail('解压后内容过大，请精简后再上传', 413)
    if (crc32(data) !== expectedCrc) fail(`压缩包内文件校验失败（${posix.basename(rawName)}）`)

    entries.push({
      path: rawName,
      data,
      mode: unixMode ? (unixMode & 0o777) : undefined,
      dosDate,
      dosTime,
    })
  }
  return entries
}

export function createZipBuffer(entries) {
  const localParts = []
  const centralParts = []
  let offset = 0
  const nowDos = dateToDos(new Date())

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.path, 'utf8')
    const rawData = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data)
    const deflated = rawData.length > 64 ? deflateRawSync(rawData) : null
    const useDeflate = Boolean(deflated && deflated.length < rawData.length)
    const body = useDeflate ? deflated : rawData
    const method = useDeflate ? 8 : 0
    const sum = crc32(rawData)
    const dosTime = typeof entry.dosTime === 'number' && entry.dosDate ? entry.dosTime : nowDos.dosTime
    const dosDate = typeof entry.dosDate === 'number' && entry.dosDate ? entry.dosDate : nowDos.dosDate
    const unixMode = inferEntryMode(entry.path, rawData, entry.mode)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6) // UTF-8 filename flag
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(dosTime, 10)
    local.writeUInt16LE(dosDate, 12)
    local.writeUInt32LE(sum, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(rawData.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE((3 << 8) | 20, 4) // Unix + ZIP 2.0
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(dosTime, 12)
    central.writeUInt16LE(dosDate, 14)
    central.writeUInt32LE(sum, 16)
    central.writeUInt32LE(body.length, 20)
    central.writeUInt32LE(rawData.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE((unixMode << 16) >>> 0, 38)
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

function sanitizeRelPath(rawPath, outStats = null) {
  const normalized = posix.normalize(String(rawPath || '').replace(/\\/g, '/')).replace(/^\/+/, '')
  if (!normalized || normalized === '.' || normalized.startsWith('../') || normalized.includes('/../')) return ''
  if (isIgnoredOrSensitivePath(normalized)) {
    if (outStats && !/(^|\/)(\.DS_Store|__MACOSX)(\/|$)/.test(normalized)) outStats.filtered++
    return ''
  }
  return normalized
}

export function parseSkillFrontmatter(markdown) {
  const text = String(markdown || '').replace(/^\uFEFF/, '')
  let fmName = ''
  let fmDesc = ''
  let fmCategory = ''
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
  const body = match ? text.slice(match[0].length) : text
  if (match) {
    const lines = match[1].split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(lines[i])
      if (!kv) continue
      const key = kv[1].toLowerCase()
      let val = kv[2].trim()
      if (val === '|' || val === '>' || val === '|-' || val === '>-' || val === '|+' || val === '>+' || val === '') {
        const block = []
        while (i + 1 < lines.length) {
          const nextLine = lines[i + 1]
          if (/^\s+\S/.test(nextLine)) {
            block.push(nextLine.trim())
            i++
          } else if (nextLine.trim() === '' && block.length > 0 && i + 2 < lines.length && /^\s+\S/.test(lines[i + 2])) {
            block.push('')
            i++
          } else {
            break
          }
        }
        if (block.length) val = block.filter(Boolean).join(' ')
      } else {
        val = val.replace(/^['"]|['"]$/g, '')
      }
      if (key === 'name') fmName = val.trim()
      if (key === 'description') fmDesc = val.trim()
      if (key === 'category' || key === 'stage') fmCategory = val.trim()
    }
  }
  const heading = body.match(/^#\s+(.+)$/m)?.[1]?.trim() || ''
  const bodyWithoutFences = body.replace(/```[\s\S]*?```/g, '\n\n').replace(/<!--[\s\S]*?-->/g, '')
  const paragraphs = bodyWithoutFences
    .split(/\r?\n\r?\n/)
    .map(p => p.trim())
    .filter(p => p && !p.startsWith('|') && !/^[-:| ]+$/.test(p))
    .map(p => p.replace(/^#+\s+.*$/gm, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[`*_>#]/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(p => p.length >= 4)
  return {
    frontmatterName: clean(fmName, 100),
    frontmatterDescription: clean(fmDesc, 1200),
    frontmatterCategory: clean(fmCategory, 40),
    headingTitle: clean(heading, 100),
    firstParagraph: clean(paragraphs[0] || '', 400),
  }
}

export function inspectSkillEntries(rawEntries, subpath = '', { requireSkillDoc = true } = {}) {
  const stats = { filtered: 0 }
  const dedupMap = new Map()
  for (const item of rawEntries || []) {
    const rel = sanitizeRelPath(item.path, stats)
    if (rel) dedupMap.set(rel, { ...item, path: rel })
  }
  let cleaned = [...dedupMap.values()]
  if (!cleaned.length) fail('所选文件夹或压缩包中没有有效的 Skill 文件')

  if (cleaned.length > 1 && cleaned.every(e => /\.(zip|skill)$/i.test(e.path))) {
    fail('检测到多个压缩包，请每次上传单个 Skill 压缩包或文件夹')
  }

  let strippedTopWrapper = ''
  const firstSegs = new Set(cleaned.map(e => e.path.split('/')[0]))
  if (firstSegs.size === 1 && cleaned.every(e => e.path.includes('/'))) {
    strippedTopWrapper = [...firstSegs][0]
    const prefix = strippedTopWrapper + '/'
    cleaned = cleaned.map(e => ({ ...e, path: e.path.slice(prefix.length) })).filter(e => e.path)
  }

  const targetSub = posix.normalize(String(subpath || '').replace(/\\/g, '/')).replace(/^\/+|\/+$/g, '')
  if (targetSub && targetSub !== '.') {
    if (targetSub.startsWith('../') || targetSub.includes('/../')) fail('子目录路径无效')
    if (cleaned.some(e => e.path === targetSub)) {
      const hit = cleaned.find(e => e.path === targetSub)
      const base = posix.basename(hit.path)
      cleaned = [{ ...hit, path: /\.md$/i.test(base) ? 'SKILL.md' : base }]
    } else {
      const subPrefix = targetSub + '/'
      const scoped = cleaned
        .filter(e => e.path.startsWith(subPrefix))
        .map(e => ({ ...e, path: e.path.slice(subPrefix.length) }))
        .filter(e => e.path)
      if (!scoped.length) fail(`在仓库中未找到子路径「${targetSub}」`)
      cleaned = scoped
    }
  }

  // Unwrap one more single nested folder if root does not yet have SKILL.md
  if (!cleaned.some(e => e.path.toLowerCase() === 'skill.md')) {
    const subRoots = new Set(cleaned.map(e => e.path.split('/')[0]))
    if (subRoots.size === 1 && cleaned.every(e => e.path.includes('/'))) {
      strippedTopWrapper = [...subRoots][0] || strippedTopWrapper
      const prefix = [...subRoots][0] + '/'
      cleaned = cleaned.map(e => ({ ...e, path: e.path.slice(prefix.length) })).filter(e => e.path)
    }
  }

  // Normalize single markdown or lowercase skill.md at root to standard SKILL.md
  if (cleaned.length === 1 && /\.md$/i.test(cleaned[0].path) && !cleaned[0].path.includes('/')) {
    cleaned[0] = { ...cleaned[0], path: 'SKILL.md' }
  } else {
    const rootLowerIdx = cleaned.findIndex(e => e.path.toLowerCase() === 'skill.md')
    if (rootLowerIdx >= 0 && cleaned[rootLowerIdx].path !== 'SKILL.md') {
      cleaned[rootLowerIdx] = { ...cleaned[rootLowerIdx], path: 'SKILL.md' }
    }
  }

  const rootSkillDoc = cleaned.find(e => e.path === 'SKILL.md')
  if (!rootSkillDoc) {
    const nestedSkillDocs = cleaned.filter(e => e.path.toLowerCase().endsWith('/skill.md'))
    if (nestedSkillDocs.length > 1) {
      const dirs = nestedSkillDocs.slice(0, 4).map(e => posix.dirname(e.path)).join('、')
      fail(`检测到多个独立的 Skill 目录（${dirs}${nestedSkillDocs.length > 4 ? ' 等' : ''}），请每次上传一个 Skill 或指定具体子目录地址`)
    }
    if (nestedSkillDocs.length === 1 && requireSkillDoc) {
      const dir = posix.dirname(nestedSkillDocs[0].path)
      fail(`根目录缺少 SKILL.md（在子目录「${dir}」中发现 SKILL.md，请单独上传该子目录或填写子目录链接）`)
    }
    if (requireSkillDoc) {
      fail('未找到 SKILL.md 说明文件，请确认上传的是有效的 Skill 文件夹、压缩包或 .md 指令文件')
    }
  }

  const skillDocEntry = rootSkillDoc || cleaned.find(e => /\.md$/i.test(e.path))
  const skillMarkdown = skillDocEntry ? skillDocEntry.data.toString('utf8').slice(0, maxMarkdownChars) : ''
  const parsed = parseSkillFrontmatter(skillMarkdown)
  const files = cleaned.map(e => e.path).sort((a, b) => {
    if (a === 'SKILL.md') return -1
    if (b === 'SKILL.md') return 1
    return a.localeCompare(b)
  })
  const contentHash = computeEntriesHash(cleaned)

  return {
    entries: cleaned,
    wrapperName: strippedTopWrapper,
    files: files.slice(0, 200),
    fileCount: cleaned.length,
    filteredCount: stats.filtered,
    contentHash,
    skillMarkdown,
    ...parsed,
  }
}

export function toSlug(value) {
  const s = String(value || '')
    .trim()
    .replace(/\.(zip|skill|md)$/i, '')
    .replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (!s || /^skill$/i.test(s)) return 'custom-skill'
  return s.slice(0, 80)
}

function wrapEntriesWithSlug(entries, slug) {
  const cleanSlug = toSlug(slug)
  return createZipBuffer(entries.map(e => ({
    ...e,
    path: `${cleanSlug}/${e.path}`,
  })))
}

function rewrapZipSlug(zipBuffer, targetSlug) {
  const rawEntries = parseZipBuffer(zipBuffer)
  const inspected = inspectSkillEntries(rawEntries, '', { requireSkillDoc: false })
  return wrapEntriesWithSlug(inspected.entries, targetSlug)
}

export function synthesizePurposeFromSkillDoc({ skillMarkdown, files = [], fileCount = 0, name = '' }) {
  const { frontmatterDescription, headingTitle, firstParagraph } = parseSkillFrontmatter(skillMarkdown)
  if (frontmatterDescription) {
    const stripped = frontmatterDescription
      .replace(/\s+(?:Use when|Use this skill when|Trigger this skill)[\s\S]*$/i, '')
      .trim()
    if (stripped.length >= 8) return stripped.slice(0, 320)
    return frontmatterDescription.slice(0, 320)
  }
  if (firstParagraph) return firstParagraph.slice(0, 320)
  const total = fileCount || files.length || 1
  const fileSummary = files.slice(0, 5).join('、')
  return `${headingTitle || name || '该 Skill'}：包含 ${total} 个技能文件${fileSummary ? `（${fileSummary}）` : ''}，用于辅助团队完成对应工作流任务。`
}

// G2: No cloud/server AI calls. Server-side extraction strictly reads SKILL.md metadata;
// AI purpose phrasing runs exclusively on the user's local CLI via clientAiDescription.

const unsupportedGithubSections = new Set([
  'issues', 'pulls', 'pull', 'releases', 'actions', 'commits', 'commit',
  'wiki', 'security', 'pulse', 'graphs', 'settings', 'discussions', 'projects', 'tags', 'branches',
])

function decodeUrlPart(part) {
  try {
    return decodeURIComponent(part)
  } catch {
    fail('GitHub 链接中包含无效的编码字符')
  }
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
      refAndPath: '',
      refMode: '',
      canonicalUrl: `https://github.com/${sshMatch[1]}/${sshMatch[2]}`,
    }
  }
  let url
  try { url = new URL(text) } catch { fail('请填写有效的 GitHub 仓库链接（如 https://github.com/owner/repo）') }
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com') {
    fail('目前仅支持 https://github.com/... 或 git@github.com:... 仓库地址')
  }
  const rawParts = url.pathname.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean)
  if (rawParts.length < 2) fail('请填写完整的 GitHub 仓库地址（包含 owner/repo）')
  const parts = rawParts.map(decodeUrlPart)
  const owner = parts[0]
  const repo = parts[1].replace(/\.git$/i, '')
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) fail('GitHub 仓库名称格式无效')

  let branch = ''
  let subpath = ''
  let refAndPath = ''
  let refMode = ''
  if (parts.length >= 3) {
    const section = parts[2].toLowerCase()
    if (unsupportedGithubSections.has(section)) {
      fail('请填写 GitHub 仓库主页或具体的代码目录链接（不支持 issues / releases 等页面）')
    }
    if (section !== 'tree' && section !== 'blob') {
      fail('请填写有效的 GitHub 仓库主页或 tree/blob 目录链接')
    }
    refMode = section
    if (parts.length >= 4) {
      refAndPath = parts.slice(3).join('/')
      branch = parts[3]
      subpath = parts.slice(4).join('/')
      if (section === 'blob' && /skill\.md$/i.test(subpath)) {
        subpath = posix.dirname(subpath)
        if (subpath === '.') subpath = ''
      }
    }
  }
  const canonicalUrl = `https://github.com/${owner}/${repo}` + (branch ? `/tree/${branch}${subpath ? '/' + subpath : ''}` : '')
  return { owner, repo, branch, subpath, refAndPath, refMode, canonicalUrl }
}

function parseGitUploadPackRefs(rawText) {
  if (typeof rawText !== 'string' || !rawText.includes('service=git-upload-pack')) return null
  let defaultBranch = ''
  let headSha = ''
  const branches = new Map() // branchName -> sha
  const symMatch = /symref=HEAD:refs\/heads\/([^\s\0]+)/.exec(rawText)
  if (symMatch) defaultBranch = symMatch[1]

  const lines = rawText.split('\n')
  for (const rawLine of lines) {
    const cleanLine = rawLine.replace(/^[0-9a-f]{4}/i, '').split('\0')[0].trim()
    const m = /^([0-9a-f]{40})\s+(.+)$/i.exec(cleanLine)
    if (!m) continue
    const [, sha, ref] = m
    if (ref === 'HEAD') headSha = sha
    else if (ref.startsWith('refs/heads/')) branches.set(ref.slice('refs/heads/'.length), sha)
  }
  if (!defaultBranch && headSha) {
    for (const [b, sha] of branches.entries()) {
      if (sha === headSha) { defaultBranch = b; break }
    }
  }
  if (!branches.size && !headSha) return null
  return { defaultBranch, headSha, branches }
}

const ORIGINAL_FETCH = globalThis.fetch
const isMockedFetch = () => globalThis.fetch !== ORIGINAL_FETCH
const OFFICIAL_GITHUB_HOSTS = new Set(['github.com', 'api.github.com', 'codeload.github.com', 'raw.githubusercontent.com'])

function getTestLoopbackGithubOrigin() {
  const raw = process.env.WORKBENCH_TEST_GITHUB_ORIGIN?.trim() || ''
  return /^http:\/\/127\.0\.0\.1:\d{2,5}$/.test(raw) ? raw : ''
}

export function shouldSendGithubAuth(targetUrl) {
  try {
    const testOrigin = getTestLoopbackGithubOrigin()
    if (testOrigin && String(targetUrl).startsWith(testOrigin + '/')) return true
    const parsed = new URL(targetUrl)
    return parsed.protocol === 'https:' && OFFICIAL_GITHUB_HOSTS.has(parsed.hostname.toLowerCase())
  } catch {
    return false
  }
}

function extractCodeloadCommit(etagHeader) {
  const cleanTag = String(etagHeader || '').replace(/^W\//i, '').replace(/"/g, '').trim()
  return /^[a-f0-9]{7,64}$/i.test(cleanTag) ? cleanTag.slice(0, 7).toLowerCase() : ''
}

let cachedMacProxy = undefined
async function detectMacSystemProxy() {
  const envProxy = (process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.ALL_PROXY || '').trim()
  if (envProxy) return envProxy
  if (cachedMacProxy !== undefined) return cachedMacProxy
  if (process.platform !== 'darwin') { cachedMacProxy = ''; return '' }
  cachedMacProxy = await new Promise(resolve => {
    execFile('/usr/sbin/scutil', ['--proxy'], { timeout: 1500 }, (err, stdout) => {
      if (err || !stdout) return resolve('')
      const httpsOn = /HTTPSEnable\s*:\s*1/.test(stdout)
      const host = stdout.match(/HTTPSProxy\s*:\s*(\S+)/)?.[1] || stdout.match(/HTTPProxy\s*:\s*(\S+)/)?.[1] || ''
      const port = stdout.match(/HTTPSPort\s*:\s*(\d+)/)?.[1] || stdout.match(/HTTPPort\s*:\s*(\d+)/)?.[1] || ''
      resolve(httpsOn && host && port ? `http://${host}:${port}` : '')
    })
  })
  return cachedMacProxy
}

const emptyGithubAuth = () => ({
  token: '',
  login: '',
  updatedAt: '',
  updatedBy: null,
})

export async function getEffectiveGithubToken() {
  const envToken = process.env.GITHUB_TOKEN?.trim() || ''
  const defaultOwner = process.env.GITHUB_DEFAULT_OWNER?.trim() || 'huangbai-AI'
  if (envToken) {
    return { token: envToken, source: 'env', owner: defaultOwner }
  }
  try {
    const { data } = await readJson(skillsGithubAuthFile, emptyGithubAuth)
    const stored = typeof data?.token === 'string' ? data.token.trim() : ''
    if (stored) {
      return {
        token: stored,
        source: 'stored',
        owner: (typeof data?.login === 'string' && data.login.trim()) || defaultOwner,
      }
    }
  } catch {}
  return { token: '', source: 'none', owner: defaultOwner }
}

function maskGithubToken(token) {
  const t = String(token || '').trim()
  if (!t) return ''
  if (t.length <= 10) return `${t.slice(0, 2)}••••${t.slice(-2)}`
  return `${t.slice(0, 4)}••••${t.slice(-4)}`
}

export async function getGithubAuthStatus() {
  const info = await getEffectiveGithubToken()
  return {
    configured: Boolean(info.token),
    source: info.source,
    owner: info.owner || 'huangbai-AI',
    masked: maskGithubToken(info.token),
  }
}

export function buildCurlDownloadArgs(targetUrl, proxyUrl = '', token = process.env.GITHUB_TOKEN?.trim() || '') {
  const args = ['-fsSL', '--max-time', '90', '-A', 'VectorForest-Workbench/1.0']
  // 安全约束：仅向官方 GitHub HTTPS 域名发送 GITHUB_TOKEN，绝不向第三方镜像泄露密钥
  if (token && shouldSendGithubAuth(targetUrl)) {
    args.push('-H', `Authorization: Bearer ${token}`)
  }
  if (proxyUrl) args.push('-x', proxyUrl)
  args.push(targetUrl)
  return args
}

async function curlDownloadBuffer(targetUrl, proxyUrl = '') {
  const { token } = await getEffectiveGithubToken()
  const args = buildCurlDownloadArgs(targetUrl, proxyUrl, token)
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/curl', args, { encoding: 'buffer', maxBuffer: maxPackageBytes + 1024 * 1024 }, (err, stdout) => {
      if (err || !stdout?.length) return reject(err || new Error('curl empty'))
      resolve(Buffer.from(stdout))
    })
  })
}

export const githubDownloadTransport = {
  downloadFallback: curlDownloadBuffer,
  detectProxy: detectMacSystemProxy,
  allowFallback: () => !isMockedFetch(),
}

function failWithCode(message, status = 400, code = '', extra = {}) {
  throw Object.assign(new Error(message), { status, ...(code ? { code } : {}), ...extra })
}

async function curlGithubApiFallback(method, targetUrl, { token, bodyText = '', proxyUrl = '', timeoutSec = 30 }) {
  if (!shouldSendGithubAuth(targetUrl)) {
    failWithCode('拒绝向非官方 GitHub 域名发送授权请求', 400, 'GITHUB_UNSAFE_HOST')
  }
  let bodyFile = ''
  try {
    const cfgLines = [
      'silent',
      'show-error',
      'location',
      `max-time = ${Math.max(5, Math.ceil(timeoutSec))}`,
      `request = "${method}"`,
      `url = "${targetUrl.replace(/"/g, '\\"')}"`,
      'header = "User-Agent: VectorForest-Workbench/1.0"',
      'header = "Accept: application/vnd.github+json"',
      'header = "X-GitHub-Api-Version: 2022-11-28"',
    ]
    if (token) {
      cfgLines.push(`header = "Authorization: Bearer ${token.replace(/["\\\r\n]/g, '')}"`)
    }
    if (proxyUrl) {
      cfgLines.push(`proxy = "${proxyUrl.replace(/"/g, '\\"')}"`)
    }
    if (bodyText) {
      bodyFile = join(tmpdir(), `vf-gh-req-${randomUUID()}.json`)
      await writeFile(bodyFile, bodyText, { mode: 0o600 })
      cfgLines.push('header = "Content-Type: application/json"')
      cfgLines.push(`data-binary = "@${bodyFile.replace(/"/g, '\\"')}"`)
    }
    const configPayload = cfgLines.join('\n') + '\n'
    return await new Promise((resolve, reject) => {
      const child = execFile(
        '/usr/bin/curl',
        ['-w', '\n%{http_code}', '-K', '-'],
        { maxBuffer: 32 * 1024 * 1024, timeout: Math.max(8000, timeoutSec * 1000 + 3000) },
        (err, stdout, stderr) => {
          if (err) return reject(new Error(stderr?.trim() || err.message || 'curl failed'))
          const out = String(stdout || '')
          const idx = out.lastIndexOf('\n')
          const rawBody = idx >= 0 ? out.slice(0, idx) : ''
          const status = Number(idx >= 0 ? out.slice(idx + 1).trim() : 0) || 0
          if (!status) return reject(new Error('GitHub 接口无有效响应'))
          let data = null
          try { data = rawBody ? JSON.parse(rawBody) : null } catch {}
          resolve({ status, ok: status >= 200 && status < 300, data, text: rawBody })
        },
      )
      child.stdin?.end(configPayload)
    })
  } finally {
    if (bodyFile) await unlink(bodyFile).catch(() => {})
  }
}

async function githubApiRequest(method, apiPath, { token = '', body = undefined, timeoutMs = 25000 } = {}) {
  const testOrigin = getTestLoopbackGithubOrigin()
  const apiBase = testOrigin ? `${testOrigin}/api` : 'https://api.github.com'
  const targetUrl = apiPath.startsWith('https://') || apiPath.startsWith('http://')
    ? apiPath
    : `${apiBase}${apiPath.startsWith('/') ? apiPath : '/' + apiPath}`
  if (!shouldSendGithubAuth(targetUrl)) {
    failWithCode('仅允许调用官方 GitHub HTTPS 接口', 400, 'GITHUB_UNSAFE_HOST')
  }
  const bodyText = body !== undefined ? JSON.stringify(body) : ''
  const headers = {
    'User-Agent': 'VectorForest-Workbench/1.0',
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
  }

  try {
    const res = await fetch(targetUrl, {
      method,
      headers,
      ...(body !== undefined ? { body: bodyText } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await res.text()
    let data = null
    try { data = text ? JSON.parse(text) : null } catch {}
    return { status: res.status, ok: res.ok, data, text }
  } catch (err) {
    if (err?.status) throw err
    if (githubDownloadTransport.allowFallback()) {
      const proxy = await githubDownloadTransport.detectProxy()
      try {
        return await curlGithubApiFallback(method, targetUrl, {
          token,
          bodyText,
          proxyUrl: proxy,
          timeoutSec: Math.ceil(timeoutMs / 1000),
        })
      } catch {}
    }
    failWithCode(`连接 GitHub 接口失败（${err?.message || '网络超时'}），请检查服务器或本机网络后重试`, 502, 'GITHUB_NETWORK_ERROR')
  }
}

export async function saveGithubToken(input, actor) {
  assertSkillAdmin(actor)
  if (input?.clear) {
    await queueWrite(async () => {
      const { etag } = await readJson(skillsGithubAuthFile, emptyGithubAuth, true)
      await writeJson(skillsGithubAuthFile, emptyGithubAuth(), etag)
    })
    return { ok: true, githubAuth: await getGithubAuthStatus() }
  }

  const rawToken = typeof input?.token === 'string' ? input.token.trim() : ''
  if (!rawToken || /\s/.test(rawToken) || rawToken.length < 12 || rawToken.length > 300) {
    fail('请填写有效的 GitHub 访问令牌（不含空格，例如 ghp_ 或 github_pat_ 开头）')
  }

  const verifyRes = await githubApiRequest('GET', '/user', { token: rawToken, timeoutMs: 12000 })
  if (verifyRes.status === 401) {
    failWithCode('该 GitHub 访问令牌无效或已过期，请核对后重试', 422, 'GITHUB_AUTH_FAILED')
  }
  if (!verifyRes.ok) {
    const detail = clean(verifyRes.data?.message || verifyRes.text, 140)
    failWithCode(`验证 GitHub 令牌失败（HTTP ${verifyRes.status}${detail ? `：${detail}` : ''}）`, 502, 'GITHUB_VERIFY_FAILED')
  }

  const login = clean(verifyRes.data?.login, 80)
  await queueWrite(async () => {
    const { etag } = await readJson(skillsGithubAuthFile, emptyGithubAuth, true)
    await writeJson(skillsGithubAuthFile, {
      token: rawToken,
      login,
      updatedAt: new Date().toISOString(),
      updatedBy: actor ? { id: actor.id, name: actor.name, username: actor.username } : null,
    }, etag)
  })
  return { ok: true, githubAuth: await getGithubAuthStatus() }
}

export function computeGitBlobSha1(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '')
  const header = Buffer.from(`blob ${buf.length}\0`, 'utf8')
  return createHash('sha1').update(header).update(buf).digest('hex')
}

function gitModeForEntry(relPath, data, rawMode) {
  const isExec = (typeof rawMode === 'number' && (rawMode & 0o111) !== 0)
    || /\.(sh|bash|zsh|command)$/i.test(relPath)
    || (/^(scripts|bin)\//i.test(relPath) && /\.(py|mjs|js|ts|rb|pl)$/i.test(relPath))
    || (data.length >= 2 && data[0] === 0x23 && data[1] === 0x21)
  return isExec ? '100755' : '100644'
}

function encodeGitPathSegments(p) {
  return String(p || '').split('/').filter(Boolean).map(encodeURIComponent).join('/')
}

export async function pushSkillPackageToGithub({
  githubUrl,
  entries,
  fallbackFullEntries = null,
  preserveExistingFiles = false,
  skillName = 'Skill',
  skillDescription = '',
  actor = null,
  createRepoIfMissing = false,
  repoPrivate = true,
  commitMessage = '',
}) {
  assertSkillAdmin(actor)
  const parsed = parseGithubRepoUrl(githubUrl)
  if (!Array.isArray(entries) || !entries.length) {
    fail('待推送到 GitHub 的 Skill 文件内容为空')
  }
  const { token } = await getEffectiveGithubToken()
  if (!token) {
    failWithCode(
      `尚未配置 GitHub 写入令牌（GITHUB_TOKEN），无法将「${skillName}」同步推送到 ${parsed.owner}/${parsed.repo}。请先配置团队 GitHub 令牌后重试`,
      422,
      'GITHUB_TOKEN_MISSING',
    )
  }

  const repoApiBase = `/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`
  let repoRes = await githubApiRequest('GET', repoApiBase, { token, timeoutMs: 15000 })

  if (repoRes.status === 401) {
    failWithCode('GitHub 访问令牌无效或已过期，请更新团队 GitHub 令牌后重试', 422, 'GITHUB_AUTH_FAILED')
  }
  if (repoRes.status === 403) {
    const msg = clean(repoRes.data?.message, 140)
    failWithCode(`GitHub 令牌无权访问仓库 ${parsed.owner}/${parsed.repo}${msg ? `（${msg}）` : ''}`, 422, 'GITHUB_AUTH_FORBIDDEN')
  }
  if (repoRes.status === 404) {
    if (!createRepoIfMissing) {
      failWithCode(
        `GitHub 上找不到仓库 ${parsed.owner}/${parsed.repo}（若该仓库尚未创建，可点击「创建该仓库并推送」；若为私有仓库，请确认令牌拥有访问权限）`,
        404,
        'GITHUB_REPO_NOT_FOUND',
      )
    }
    if (parsed.subpath) {
      failWithCode(`仓库 ${parsed.owner}/${parsed.repo} 不存在，子目录模式不支持自动建库，请先在 GitHub 创建仓库`, 404, 'GITHUB_REPO_NOT_FOUND')
    }
    const userRes = await githubApiRequest('GET', '/user', { token, timeoutMs: 12000 })
    if (!userRes.ok) {
      failWithCode('无法读取当前 GitHub 令牌所属账号，建库失败', 422, 'GITHUB_AUTH_FAILED')
    }
    const authLogin = String(userRes.data?.login || '').trim()
    const createEndpoint = authLogin.toLowerCase() === parsed.owner.toLowerCase()
      ? '/user/repos'
      : `/orgs/${encodeURIComponent(parsed.owner)}/repos`
    const createRes = await githubApiRequest('POST', createEndpoint, {
      token,
      timeoutMs: 20000,
      body: {
        name: parsed.repo,
        description: clean(skillDescription || skillName, 200),
        private: Boolean(repoPrivate),
        auto_init: true,
      },
    })
    if (!createRes.ok) {
      const detail = clean(createRes.data?.message, 160)
      failWithCode(
        `自动创建 GitHub 仓库 ${parsed.owner}/${parsed.repo} 失败（HTTP ${createRes.status}${detail ? `：${detail}` : ''}）`,
        createRes.status === 401 || createRes.status === 403 || createRes.status === 422 ? 422 : 502,
        'GITHUB_CREATE_REPO_FAILED',
      )
    }
    repoRes = createRes
  }
  if (!repoRes.ok) {
    const detail = clean(repoRes.data?.message, 140)
    failWithCode(`读取 GitHub 仓库 ${parsed.owner}/${parsed.repo} 失败（HTTP ${repoRes.status}${detail ? `：${detail}` : ''}）`, 502, 'GITHUB_API_ERROR')
  }

  const repoMeta = repoRes.data || {}
  if (repoMeta.permissions && repoMeta.permissions.push === false) {
    failWithCode(
      `当前 GitHub 令牌对仓库 ${parsed.owner}/${parsed.repo} 没有写入权限，请配置具备该仓库 Contents 读写权限的令牌`,
      422,
      'GITHUB_NO_PUSH_PERMISSION',
    )
  }

  let targetBranch = parsed.branch || ''
  let subpath = parsed.subpath || ''
  let canonicalUrl = parsed.canonicalUrl

  if (parsed.refAndPath) {
    const refsListRes = await githubApiRequest('GET', `${repoApiBase}/git/matching-refs/heads/`, { token, timeoutMs: 12000 })
    if (refsListRes.ok && Array.isArray(refsListRes.data)) {
      const branches = new Map()
      for (const r of refsListRes.data) {
        if (typeof r?.ref === 'string' && r.ref.startsWith('refs/heads/') && r.object?.sha) {
          branches.set(r.ref.slice('refs/heads/'.length), r.object.sha)
        }
      }
      const resolved = resolveBranchAndSubpathFromRefs(parsed, {
        defaultBranch: repoMeta.default_branch || 'main',
        branches,
      })
      targetBranch = resolved.branch || targetBranch
      subpath = resolved.subpath
      canonicalUrl = resolved.canonicalUrl
    }
  }
  if (!targetBranch) {
    targetBranch = repoMeta.default_branch || 'main'
  }
  const cleanSubpath = posix.normalize(String(subpath || '').replace(/\\/g, '/')).replace(/^\/+|\/+$/g, '')
  const scopedSubpath = cleanSubpath === '.' ? '' : cleanSubpath

  const actorLabel = clean(actor?.name || actor?.username || '', 40)
  const finalMessage = clean(commitMessage, 240)
    || `chore(skill): 同步工作台更新「${clean(skillName, 80)}」${actorLabel ? `（${actorLabel}）` : ''}`

  // Normalize desired files for Git tree
  const buildDesiredEntries = rawList => {
    const list = []
    const map = new Map()
    for (const item of rawList || []) {
      const rel = sanitizeRelPath(item.path)
      if (!rel) continue
      const buf = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data || '')
      const repoPath = scopedSubpath ? `${scopedSubpath}/${rel}` : rel
      const mode = gitModeForEntry(rel, buf, item.mode)
      const localBlobSha = computeGitBlobSha1(buf)
      const entryObj = { rel, repoPath, mode, data: buf, localBlobSha }
      list.push(entryObj)
      map.set(repoPath, entryObj)
    }
    return { list, map }
  }
  const primaryDesired = buildDesiredEntries(entries)
  if (!primaryDesired.list.length) fail('没有可推送到 GitHub 的有效 Skill 文件')
  const bootstrapFullDesired = (preserveExistingFiles && Array.isArray(fallbackFullEntries) && fallbackFullEntries.length > entries.length)
    ? buildDesiredEntries(fallbackFullEntries)
    : null

  for (let attempt = 0; attempt < 2; attempt++) {
    let refRes = await githubApiRequest('GET', `${repoApiBase}/git/ref/heads/${encodeGitPathSegments(targetBranch)}`, {
      token,
      timeoutMs: 12000,
    })
    let branchExists = refRes.ok
    let baseCommitSha = refRes.ok ? String(refRes.data?.object?.sha || '') : ''
    let replaceBootstrapCommit = false

    // Empty 0-commit repository returns 409 ("Git Repository is empty.") or 404 when default branch has not been born yet
    if (refRes.status === 409 || (refRes.status === 404 && !branchExists)) {
      if (refRes.status === 404 && targetBranch !== (repoMeta.default_branch || 'main')) {
        const defBranch = repoMeta.default_branch || 'main'
        const defRefRes = await githubApiRequest('GET', `${repoApiBase}/git/ref/heads/${encodeGitPathSegments(defBranch)}`, {
          token,
          timeoutMs: 12000,
        })
        if (defRefRes.ok && defRefRes.data?.object?.sha) {
          baseCommitSha = String(defRefRes.data.object.sha)
          branchExists = false
        } else if (defRefRes.status === 409 || defRefRes.status === 404) {
          refRes = { ...defRefRes, status: 409 }
        } else {
          const detail = clean(defRefRes.data?.message, 140)
          failWithCode(`读取 GitHub 默认分支 ${defBranch} 失败（HTTP ${defRefRes.status}${detail ? `：${detail}` : ''}）`, 502, 'GITHUB_API_ERROR')
        }
      }

      if (!baseCommitSha) {
        // Bootstrap empty 0-commit repository via Contents API so Git Data object store is initialized
        const bootEntries = bootstrapFullDesired?.list?.length ? bootstrapFullDesired.list : primaryDesired.list
        const seedEntry = bootEntries.find(e => e.rel === 'SKILL.md') || bootEntries[0]
        const initRes = await githubApiRequest('PUT', `${repoApiBase}/contents/${encodeGitPathSegments(seedEntry.repoPath)}`, {
          token,
          timeoutMs: 20000,
          body: {
            message: finalMessage,
            content: seedEntry.data.toString('base64'),
            branch: targetBranch,
          },
        })
        if (!initRes.ok) {
          const detail = clean(initRes.data?.message, 160)
          failWithCode(
            `初始化空 GitHub 仓库分支 ${targetBranch} 失败（HTTP ${initRes.status}${detail ? `：${detail}` : ''}）`,
            initRes.status === 401 || initRes.status === 403 || initRes.status === 422 ? 422 : 502,
            'GITHUB_PUSH_FAILED',
          )
        }
        const initCommitSha = String(initRes.data?.commit?.sha || '')
        if (!initCommitSha) failWithCode('GitHub 空仓库初始化后未返回提交编号', 502, 'GITHUB_PUSH_FAILED')
        if (bootEntries.length === 1 && seedEntry.mode === '100644') {
          return {
            pushed: true,
            alreadyUpToDate: false,
            commit: initCommitSha.slice(0, 7).toLowerCase(),
            fullCommit: initCommitSha.toLowerCase(),
            branch: targetBranch,
            canonicalUrl,
          }
        }
        baseCommitSha = initCommitSha
        branchExists = true
        replaceBootstrapCommit = true
      }
    } else if (!refRes.ok || !baseCommitSha) {
      const detail = clean(refRes.data?.message, 140)
      failWithCode(`读取 GitHub 分支 ${targetBranch} 失败（HTTP ${refRes.status}${detail ? `：${detail}` : ''}）`, 502, 'GITHUB_API_ERROR')
    }

    const activeDesired = (replaceBootstrapCommit && bootstrapFullDesired?.list?.length)
      ? bootstrapFullDesired
      : primaryDesired
    const desiredEntries = activeDesired.list
    const desiredMap = activeDesired.map

    const commitInfoRes = await githubApiRequest('GET', `${repoApiBase}/git/commits/${encodeURIComponent(baseCommitSha)}`, {
      token,
      timeoutMs: 12000,
    })
    if (!commitInfoRes.ok || !commitInfoRes.data?.tree?.sha) {
      failWithCode(`读取 GitHub 基准提交 ${baseCommitSha.slice(0, 7)} 失败`, 502, 'GITHUB_API_ERROR')
    }
    const baseTreeSha = String(commitInfoRes.data.tree.sha)

    const treeInfoRes = await githubApiRequest('GET', `${repoApiBase}/git/trees/${encodeURIComponent(baseTreeSha)}?recursive=1`, {
      token,
      timeoutMs: 20000,
    })
    const treeTruncated = !treeInfoRes.ok || Boolean(treeInfoRes.data?.truncated)
    const existingTreeItems = (!treeTruncated && Array.isArray(treeInfoRes.data?.tree)) ? treeInfoRes.data.tree : []

    const existingBlobMap = new Map()
    const existingInScope = []
    const existingOutsideScope = []
    for (const node of existingTreeItems) {
      if (node?.type !== 'blob' || typeof node.path !== 'string' || !node.sha) continue
      existingBlobMap.set(node.path, { sha: String(node.sha), mode: String(node.mode || '100644') })
      const inScope = scopedSubpath ? node.path.startsWith(scopedSubpath + '/') : true
      if (inScope) existingInScope.push(node)
      else existingOutsideScope.push(node)
    }

    const toUpload = []
    const modeOnlyChanged = []
    for (const entry of desiredEntries) {
      const existingBlob = existingBlobMap.get(entry.repoPath)
      if (!existingBlob || existingBlob.sha !== entry.localBlobSha) {
        toUpload.push(entry)
      } else if (existingBlob.mode !== entry.mode) {
        modeOnlyChanged.push(entry)
      }
    }

    const toDelete = []
    if (!preserveExistingFiles && !treeTruncated) {
      for (const oldNode of existingInScope) {
        if (!desiredMap.has(oldNode.path)) {
          toDelete.push(oldNode.path)
        }
      }
    }

    if (!treeTruncated && !replaceBootstrapCommit && branchExists && !toUpload.length && !modeOnlyChanged.length && !toDelete.length) {
      return {
        pushed: false,
        alreadyUpToDate: true,
        commit: baseCommitSha.slice(0, 7).toLowerCase(),
        fullCommit: baseCommitSha.toLowerCase(),
        branch: targetBranch,
        canonicalUrl,
      }
    }

    const uploadedShas = new Map()
    const uploadSingleBlob = async entry => {
      const dynamicTimeout = Math.min(180000, Math.max(45000, Math.ceil(entry.data.length / (180 * 1024)) * 1000))
      const blobRes = await githubApiRequest('POST', `${repoApiBase}/git/blobs`, {
        token,
        timeoutMs: dynamicTimeout,
        body: {
          content: entry.data.toString('base64'),
          encoding: 'base64',
        },
      })
      if (!blobRes.ok || !blobRes.data?.sha) {
        const detail = clean(blobRes.data?.message, 160)
        failWithCode(
          `上传文件 ${entry.repoPath} 到 GitHub 失败（HTTP ${blobRes.status}${detail ? `：${detail}` : ''}）`,
          blobRes.status === 401 || blobRes.status === 403 || blobRes.status === 422 ? 422 : 502,
          'GITHUB_PUSH_FAILED',
        )
      }
      uploadedShas.set(entry.repoPath, String(blobRes.data.sha))
    }

    const smallBlobs = toUpload.filter(e => e.data.length <= 2 * 1024 * 1024)
    const largeBlobs = toUpload.filter(e => e.data.length > 2 * 1024 * 1024)
    for (let i = 0; i < smallBlobs.length; i += 6) {
      await Promise.all(smallBlobs.slice(i, i + 6).map(uploadSingleBlob))
    }
    for (let i = 0; i < largeBlobs.length; i += 2) {
      await Promise.all(largeBlobs.slice(i, i + 2).map(uploadSingleBlob))
    }

    const desiredPaths = desiredEntries.map(e => e.repoPath)
    const hasPathTypeConflict = toDelete.some(delPath =>
      desiredPaths.some(addPath => addPath.startsWith(delPath + '/') || delPath.startsWith(addPath + '/'))
    )

    let treeReqBody
    if (preserveExistingFiles && !replaceBootstrapCommit) {
      // 单文件补交更新：严格以远端现有 base_tree 为基底做增量更新，绝不把仓库其余原有脚本和资源文件删除
      const deltaNodes = [
        ...toUpload.map(entry => ({
          path: entry.repoPath,
          mode: entry.mode,
          type: 'blob',
          sha: uploadedShas.get(entry.repoPath),
        })),
        ...modeOnlyChanged.map(entry => ({
          path: entry.repoPath,
          mode: entry.mode,
          type: 'blob',
          sha: entry.localBlobSha,
        })),
      ]
      treeReqBody = { base_tree: baseTreeSha, tree: deltaNodes }
    } else if (!treeTruncated && !replaceBootstrapCommit && !hasPathTypeConflict) {
      const deltaNodes = [
        ...toUpload.map(entry => ({
          path: entry.repoPath,
          mode: entry.mode,
          type: 'blob',
          sha: uploadedShas.get(entry.repoPath),
        })),
        ...modeOnlyChanged.map(entry => ({
          path: entry.repoPath,
          mode: entry.mode,
          type: 'blob',
          sha: entry.localBlobSha,
        })),
        ...toDelete.map(delPath => ({
          path: delPath,
          mode: '100644',
          type: 'blob',
          sha: null,
        })),
      ]
      treeReqBody = { base_tree: baseTreeSha, tree: deltaNodes }
    } else if (!scopedSubpath) {
      treeReqBody = {
        tree: desiredEntries.map(entry => ({
          path: entry.repoPath,
          mode: entry.mode,
          type: 'blob',
          sha: uploadedShas.get(entry.repoPath) || entry.localBlobSha,
        })),
      }
    } else if (!treeTruncated) {
      treeReqBody = {
        tree: [
          ...existingOutsideScope.map(node => ({
            path: node.path,
            mode: String(node.mode || '100644'),
            type: 'blob',
            sha: String(node.sha),
          })),
          ...desiredEntries.map(entry => ({
            path: entry.repoPath,
            mode: entry.mode,
            type: 'blob',
            sha: uploadedShas.get(entry.repoPath) || entry.localBlobSha,
          })),
        ],
      }
    } else {
      treeReqBody = {
        base_tree: baseTreeSha,
        tree: desiredEntries.map(entry => ({
          path: entry.repoPath,
          mode: entry.mode,
          type: 'blob',
          sha: uploadedShas.get(entry.repoPath) || entry.localBlobSha,
        })),
      }
    }

    const createTreeRes = await githubApiRequest('POST', `${repoApiBase}/git/trees`, {
      token,
      timeoutMs: 25000,
      body: treeReqBody,
    })
    if (!createTreeRes.ok || !createTreeRes.data?.sha) {
      const detail = clean(createTreeRes.data?.message, 180)
      const isWorkflowPerm = /workflow/i.test(detail)
      failWithCode(
        isWorkflowPerm
          ? `推送失败：包内修改了 .github/workflows 文件，当前 GitHub 令牌需要勾选 workflow（Workflows 读写）权限`
          : `构建 GitHub 提交目录树失败（HTTP ${createTreeRes.status}${detail ? `：${detail}` : ''}）`,
        createTreeRes.status === 401 || createTreeRes.status === 403 || createTreeRes.status === 422 ? 422 : 502,
        'GITHUB_PUSH_FAILED',
      )
    }

    const newTreeSha = String(createTreeRes.data.sha)
    if (newTreeSha === baseTreeSha && branchExists && !replaceBootstrapCommit) {
      return {
        pushed: false,
        alreadyUpToDate: true,
        commit: baseCommitSha.slice(0, 7).toLowerCase(),
        fullCommit: baseCommitSha.toLowerCase(),
        branch: targetBranch,
        canonicalUrl,
      }
    }

    const createCommitRes = await githubApiRequest('POST', `${repoApiBase}/git/commits`, {
      token,
      timeoutMs: 20000,
      body: {
        message: finalMessage,
        tree: newTreeSha,
        parents: replaceBootstrapCommit ? [] : [baseCommitSha],
      },
    })
    if (!createCommitRes.ok || !createCommitRes.data?.sha) {
      const detail = clean(createCommitRes.data?.message, 160)
      failWithCode(`创建 GitHub 提交记录失败（HTTP ${createCommitRes.status}${detail ? `：${detail}` : ''}）`, 502, 'GITHUB_PUSH_FAILED')
    }
    let newCommitSha = String(createCommitRes.data.sha)

    let updateRefRes = branchExists
      ? await githubApiRequest('PATCH', `${repoApiBase}/git/refs/heads/${encodeGitPathSegments(targetBranch)}`, {
          token,
          timeoutMs: 15000,
          body: { sha: newCommitSha, force: Boolean(replaceBootstrapCommit) },
        })
      : await githubApiRequest('POST', `${repoApiBase}/git/refs`, {
          token,
          timeoutMs: 15000,
          body: { ref: `refs/heads/${targetBranch}`, sha: newCommitSha },
        })

    // 若空仓首次建库遇到了禁止 force push 规则集拦截，自动回退为基于初始化提交的正常快进子提交
    if (!updateRefRes.ok && replaceBootstrapCommit && branchExists && baseCommitSha) {
      const childCommitRes = await githubApiRequest('POST', `${repoApiBase}/git/commits`, {
        token,
        timeoutMs: 20000,
        body: {
          message: finalMessage,
          tree: newTreeSha,
          parents: [baseCommitSha],
        },
      })
      if (childCommitRes.ok && childCommitRes.data?.sha) {
        newCommitSha = String(childCommitRes.data.sha)
        updateRefRes = await githubApiRequest('PATCH', `${repoApiBase}/git/refs/heads/${encodeGitPathSegments(targetBranch)}`, {
          token,
          timeoutMs: 15000,
          body: { sha: newCommitSha, force: false },
        })
      }
    }

    if (!updateRefRes.ok) {
      if (branchExists && (updateRefRes.status === 422 || updateRefRes.status === 409) && attempt === 0) {
        // Concurrent remote commit arrived while building tree; retry once against latest HEAD
        continue
      }
      const detail = clean(updateRefRes.data?.message, 180)
      const isProtected = /protected branch|push declined|GH006/i.test(detail)
      failWithCode(
        isProtected
          ? `GitHub 分支 ${targetBranch} 开启了分支保护，拒绝直接推送（${detail}）`
          : `更新 GitHub 分支 ${targetBranch} 失败（HTTP ${updateRefRes.status}${detail ? `：${detail}` : ''}）`,
        updateRefRes.status === 401 || updateRefRes.status === 403 || updateRefRes.status === 422 ? 422 : 502,
        'GITHUB_PUSH_FAILED',
      )
    }

    const updatedSha = String(updateRefRes.data?.object?.sha || newCommitSha)
    return {
      pushed: true,
      alreadyUpToDate: false,
      commit: updatedSha.slice(0, 7).toLowerCase(),
      fullCommit: updatedSha.toLowerCase(),
      branch: targetBranch,
      canonicalUrl,
    }
  }

  failWithCode('GitHub 远端分支正在并发更新，请重试', 409, 'GITHUB_CONCURRENT_PUSH')
}

async function fetchGithubSmartRefs(owner, repo) {
  try {
    const { token } = await getEffectiveGithubToken()
    const testOrigin = getTestLoopbackGithubOrigin()
    const base = testOrigin ? `${testOrigin}/git` : 'https://github.com'
    const headers = {
      'User-Agent': 'git/2.43.0 VectorForest-Workbench',
      ...(token
        ? { Authorization: `Basic ${Buffer.from('x-access-token:' + token).toString('base64')}` }
        : {}),
    }
    const res = await fetch(`${base}/${owner}/${repo}.git/info/refs?service=git-upload-pack`, {
      headers,
      signal: AbortSignal.timeout(3200),
    })
    if (res.status === 404 || res.status === 401) return { notFound: true }
    if (!res.ok) return null
    const text = await res.text()
    return parseGitUploadPackRefs(text)
  } catch {
    return null
  }
}

function resolveBranchAndSubpathFromRefs(parsed, refsInfo) {
  let branch = parsed.branch
  let subpath = parsed.subpath
  if (parsed.refAndPath && refsInfo?.branches?.size) {
    // Longest matching branch name handles slash-containing branches like feat/skills/sub
    const sortedBranches = [...refsInfo.branches.keys()].sort((a, b) => b.length - a.length)
    for (const candidate of sortedBranches) {
      if (parsed.refAndPath === candidate) {
        branch = candidate
        subpath = ''
        break
      }
      if (parsed.refAndPath.startsWith(candidate + '/')) {
        branch = candidate
        subpath = parsed.refAndPath.slice(candidate.length + 1)
        break
      }
    }
    if (parsed.refMode === 'blob') {
      if (/skill\.md$/i.test(subpath)) {
        subpath = posix.dirname(subpath)
        if (subpath === '.') subpath = ''
      } else if (/^skill\.md$/i.test(posix.basename(parsed.refAndPath)) && !subpath) {
        subpath = ''
      }
    }
  }
  if (!branch && refsInfo?.defaultBranch) branch = refsInfo.defaultBranch
  const canonicalUrl = `https://github.com/${parsed.owner}/${parsed.repo}` + (branch && (parsed.refAndPath || subpath) ? `/tree/${branch}${subpath ? '/' + subpath : ''}` : '')
  return { branch, subpath, canonicalUrl }
}

async function probeCodeloadHead(owner, repo, branchCandidates) {
  const { token } = await getEffectiveGithubToken()
  const testOrigin = getTestLoopbackGithubOrigin()
  const codeloadBase = testOrigin ? `${testOrigin}/codeload` : 'https://codeload.github.com'
  for (const candidate of branchCandidates) {
    try {
      const res = await fetch(`${codeloadBase}/${owner}/${repo}/zip/${encodeURIComponent(candidate)}`, {
        method: 'HEAD',
        headers: {
          'User-Agent': 'VectorForest-Workbench/1.0',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        signal: AbortSignal.timeout(4500),
      })
      if (res.ok) {
        return { branch: candidate, commit: extractCodeloadCommit(res.headers.get('etag')) }
      }
      if (res.status === 404 && branchCandidates.length === 1) return { notFound: true }
    } catch {}
  }
  return null
}

async function fetchGithubLatestCommitInfo(rawUrl) {
  const parsed = parseGithubRepoUrl(rawUrl)
  const smart = await fetchGithubSmartRefs(parsed.owner, parsed.repo)
  if (smart && !smart.notFound && smart.branches) {
    const resolved = resolveBranchAndSubpathFromRefs(parsed, smart)
    if (parsed.branch) {
      // 用户明确指定了分支/引用名：仅在该分支确实存在于 smart.branches 时直接返回，绝不用默认分支 headSha 冒充不存在的分支
      const branchSha = smart.branches.get(resolved.branch) || ''
      if (branchSha) {
        return {
          branch: resolved.branch,
          subpath: resolved.subpath,
          canonicalUrl: resolved.canonicalUrl,
          commit: branchSha.slice(0, 7),
        }
      }
    } else {
      const targetBranch = resolved.branch || smart.defaultBranch || 'main'
      const fullSha = smart.branches.get(targetBranch) || smart.headSha || ''
      if (fullSha) {
        return {
          branch: targetBranch,
          subpath: resolved.subpath,
          canonicalUrl: resolved.canonicalUrl,
          commit: fullSha.slice(0, 7),
        }
      }
    }
  }

  // 国区网络下 github.com / api.github.com 常超时，优先快速尝试 codeload.github.com HEAD ETag
  const candidates = parsed.branch ? [parsed.branch] : ['main', 'master']
  const codeloadProbe = await probeCodeloadHead(parsed.owner, parsed.repo, candidates)
  if (codeloadProbe && !codeloadProbe.notFound && codeloadProbe.commit) {
    return {
      branch: codeloadProbe.branch,
      subpath: parsed.subpath,
      canonicalUrl: parsed.canonicalUrl,
      commit: codeloadProbe.commit,
    }
  }

  // Fallback to GitHub REST API (also preserves compatibility with unit test fetch mocks)
  const testOrigin = getTestLoopbackGithubOrigin()
  const apiBase = testOrigin ? `${testOrigin}/api` : 'https://api.github.com'
  const { token: activeGhToken } = await getEffectiveGithubToken()
  const headers = {
    'User-Agent': 'VectorForest-Workbench/1.0',
    Accept: 'application/vnd.github+json',
    ...(activeGhToken ? { Authorization: `Bearer ${activeGhToken}` } : {}),
  }
  let branch = parsed.branch || codeloadProbe?.branch || ''
  if (!branch) {
    try {
      const metaRes = await fetch(`${apiBase}/repos/${parsed.owner}/${parsed.repo}`, {
        headers,
        signal: AbortSignal.timeout(3500),
      })
      if (metaRes.status === 404) fail('找不到该 GitHub 仓库（请确认仓库存在且为公开仓库）', 404)
      if (metaRes.status === 403 || metaRes.status === 429) fail('GitHub 接口请求过于频繁（触发匿名限流），请稍后重试或配置 GITHUB_TOKEN', 429)
      if (metaRes.ok) {
        const meta = await metaRes.json().catch(() => null)
        branch = meta?.default_branch || ''
      }
    } catch (err) {
      if (err?.status) throw err
    }
  }
  const targetBranch = branch || 'main'
  let commit = ''
  try {
    const commitRes = await fetch(`${apiBase}/repos/${parsed.owner}/${parsed.repo}/commits/${encodeURIComponent(targetBranch)}`, {
      headers,
      signal: AbortSignal.timeout(3500),
    })
    if (commitRes.status === 409) {
      return { branch: targetBranch, subpath: parsed.subpath, canonicalUrl: parsed.canonicalUrl, commit: '', emptyRepo: true }
    }
    if (commitRes.status === 404) fail('找不到该 GitHub 仓库或分支（请确认仓库公开且分支名正确）', 404)
    if (commitRes.status === 403 || commitRes.status === 429) fail('GitHub 接口请求过于频繁（触发匿名限流），请稍后重试或配置 GITHUB_TOKEN', 429)
    if (commitRes.ok) {
      const commitData = await commitRes.json().catch(() => null)
      commit = typeof commitData?.sha === 'string' ? commitData.sha.slice(0, 7) : ''
    }
  } catch (err) {
    if (err?.status) throw err
  }
  if (!commit) {
    if (smart?.notFound || codeloadProbe?.notFound) {
      fail('找不到该 GitHub 仓库或分支（请确认仓库存在且为公开仓库）', 404)
    }
    fail('无法连接 GitHub 获取仓库最新版本', 502)
  }
  return { branch: targetBranch, subpath: parsed.subpath, canonicalUrl: parsed.canonicalUrl, commit }
}

async function fetchGithubSkillPackage(rawUrl, pin = null) {
  const parsed = parseGithubRepoUrl(rawUrl)
  const testOrigin = getTestLoopbackGithubOrigin()
  const codeloadBase = testOrigin ? `${testOrigin}/codeload` : 'https://codeload.github.com'
  const apiBase = testOrigin ? `${testOrigin}/api` : 'https://api.github.com'
  const { token: activeGhToken } = await getEffectiveGithubToken()
  const apiHeaders = {
    'User-Agent': 'VectorForest-Workbench/1.0',
    Accept: 'application/vnd.github+json',
    ...(activeGhToken ? { Authorization: `Bearer ${activeGhToken}` } : {}),
  }

  let branch = pin?.sha || parsed.branch
  let subpath = pin?.subpath ?? parsed.subpath
  let canonicalUrl = parsed.canonicalUrl
  let githubCommit = pin?.sha?.slice(0, 7) || ''
  let apiReachable = false

  const smart = pin ? null : await fetchGithubSmartRefs(parsed.owner, parsed.repo)
  if (smart?.notFound && !activeGhToken) {
    try {
      const probe = await fetch(`${apiBase}/repos/${parsed.owner}/${parsed.repo}`, {
        headers: apiHeaders,
        signal: AbortSignal.timeout(3500),
      })
      if (probe.status === 404) fail('找不到该 GitHub 仓库（请确认仓库存在且为公开仓库）', 404)
      if (probe.ok) {
        apiReachable = true
        const meta = await probe.json().catch(() => null)
        if (!branch) branch = meta?.default_branch || ''
      }
    } catch (err) {
      if (err.status) throw err
      fail('找不到该 GitHub 仓库（请确认仓库存在且为公开仓库）', 404)
    }
  } else if (smart?.branches) {
    const resolved = resolveBranchAndSubpathFromRefs(parsed, smart)
    branch = resolved.branch
    subpath = resolved.subpath
    canonicalUrl = resolved.canonicalUrl
    const sha = smart.branches.get(branch) || smart.headSha || ''
    if (sha) githubCommit = sha.slice(0, 7)
  }

  // 若 smart 已因网络阻断超时，不再空耗 12 秒调 api.github.com，直接进入 codeload 极速下载
  if (!branch && smart !== null) {
    try {
      const metaRes = await fetch(`${apiBase}/repos/${parsed.owner}/${parsed.repo}`, {
        headers: apiHeaders,
        signal: AbortSignal.timeout(3500),
      })
      if (metaRes.status === 404) fail('找不到该 GitHub 仓库（请确认仓库存在且为公开仓库）', 404)
      if (metaRes.status === 403 || metaRes.status === 429) {
        fail('GitHub 接口请求受限（触发匿名频率限制），请稍后重试或在服务端配置 GITHUB_TOKEN', 429)
      }
      if (metaRes.ok) {
        apiReachable = true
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
  let lastNetworkErr = false
  for (const candidate of branchCandidates) {
    const codeloadUrl = `${codeloadBase}/${parsed.owner}/${parsed.repo}/zip/${encodeURIComponent(candidate)}`
    let res = null
    let streamErr = false
    try {
      res = await fetch(codeloadUrl, {
        headers: {
          'User-Agent': 'VectorForest-Workbench/1.0',
          ...(activeGhToken ? { Authorization: `Bearer ${activeGhToken}` } : {}),
        },
        signal: AbortSignal.timeout(60000),
      })
      if (res?.ok) {
        const declaredLen = Number(res.headers.get('content-length') || 0)
        if (declaredLen > maxPackageBytes) fail('GitHub 仓库体积超过 80 MB 上限', 413)
        const arr = await res.arrayBuffer()
        if (arr.byteLength > maxPackageBytes) fail('GitHub 仓库体积超过 80 MB 上限', 413)
        zipBytes = Buffer.from(arr)
        resolvedBranch = candidate
        if (!githubCommit) githubCommit = extractCodeloadCommit(res.headers.get('etag'))
        break
      }
    } catch (err) {
      if (err?.status) throw err
      lastNetworkErr = true
      streamErr = true
    }
    if (!streamErr && res && (res.status === 429 || res.status === 403)) {
      fail('GitHub 下载请求过于频繁，请稍后重试', 429)
    }
    if (!streamErr && res && res.status === 404 && branchCandidates.length === 1) {
      fail('找不到该 GitHub 仓库或分支，请核对仓库地址与公开权限', 404)
    }

    // 真实运行环境下若 Node 内置 fetch 连接失败或下载中途断网，自动走系统 curl 与无密钥镜像加速兜底
    if (githubDownloadTransport.allowFallback() && (!res || res.status >= 500 || streamErr)) {
      const proxy = await githubDownloadTransport.detectProxy()
      const fallbackUrls = pin ? [codeloadUrl] : [
        codeloadUrl,
        `https://ghfast.top/https://github.com/${parsed.owner}/${parsed.repo}/archive/refs/heads/${encodeURIComponent(candidate)}.zip`,
      ]
      for (const fbUrl of fallbackUrls) {
        try {
          const buf = await githubDownloadTransport.downloadFallback(fbUrl, fbUrl === codeloadUrl ? proxy : '')
          if (buf.length > maxPackageBytes) fail('GitHub 仓库体积超过 80 MB 上限', 413)
          if (buf.length > 22 && buf[0] === 0x50 && buf[1] === 0x4b) {
            zipBytes = buf
            resolvedBranch = candidate
            lastNetworkErr = false
            break
          }
        } catch (e) {
          if (e?.status) throw e
        }
      }
      if (zipBytes) break
    }
  }
  if (!zipBytes) {
    if (lastNetworkErr) fail('连接 GitHub 下载仓库失败，请稍后重试', 502)
    fail('无法从 GitHub 读取该仓库，请确认仓库公开且分支名称正确', 404)
  }

  if (!githubCommit && apiReachable) {
    try {
      const commitRes = await fetch(`${apiBase}/repos/${parsed.owner}/${parsed.repo}/commits/${encodeURIComponent(resolvedBranch)}`, {
        headers: apiHeaders,
        signal: AbortSignal.timeout(3500),
      })
      if (commitRes.ok) {
        const commitData = await commitRes.json().catch(() => null)
        githubCommit = typeof commitData?.sha === 'string' ? commitData.sha.slice(0, 7) : ''
      }
    } catch {}
  }

  const rawEntries = parseZipBuffer(zipBytes)
  const inspected = inspectSkillEntries(rawEntries, subpath)
  const fallbackSlug = subpath ? posix.basename(subpath) : parsed.repo.replace(/-skill$/i, '')
  const detectedSlug = toSlug(inspected.frontmatterName || fallbackSlug)
  const cleanZip = wrapEntriesWithSlug(inspected.entries, detectedSlug)
  return {
    zipBuffer: cleanZip,
    githubUrl: canonicalUrl,
    githubCommit,
    detectedSlug,
    detectedName: cleanSkillDisplayName(inspected.headingTitle || inspected.frontmatterName || fallbackSlug),
    ...inspected,
  }
}

// 自动同步只读已绑定的分支。按完整提交下载，避免检查与下载之间更新分支而装错版本。
async function resolveBoundGithubCommit(githubUrl) {
  const parsed = parseGithubRepoUrl(githubUrl)
  const root = `/repos/${parsed.owner}/${parsed.repo}`
  const smart = await fetchGithubSmartRefs(parsed.owner, parsed.repo)
  let { branch, subpath } = resolveBranchAndSubpathFromRefs(parsed, smart)
  let sha = smart?.branches?.get(branch)
  if (!sha) {
    const { token } = await getEffectiveGithubToken()
    async function lookup(path) {
      const res = await githubApiRequest('GET', root + path, { token, timeoutMs: 6000 })
      if (!res.ok) fail('无法读取已关联的 GitHub 分支，请稍后重试或联系超级管理员检查权限', res.status === 404 ? 404 : 502)
      return res.data
    }
    if (parsed.refAndPath) {
      const refs = await lookup('/git/matching-refs/heads/')
      const branches = new Map()
      for (const ref of refs || []) {
        if (ref.ref?.startsWith('refs/heads/')) branches.set(ref.ref.slice(11), ref.object?.sha)
      }
      const resolved = resolveBranchAndSubpathFromRefs(parsed, { branches })
      branch = resolved.branch
      subpath = resolved.subpath
      sha = branches.get(branch)
    } else {
      branch = (await lookup(''))?.default_branch
      if (branch) sha = (await lookup('/git/ref/heads/' + encodeGitPathSegments(branch)))?.object?.sha
    }
  }
  if (!branch || /^(?:vf-skill|refs\/pull)\//i.test(branch) || !/^[a-f0-9]{40}$/i.test(sha || '')) {
    fail('未找到可同步的 GitHub 正式分支，请联系超级管理员检查仓库地址', 409)
  }
  return { sha, subpath }
}

const githubSnapshots = new Map()
const githubReads = new Map()
const githubVersionTtl = 30_000

async function loadGithubSnapshot(skill, requirePackage) {
  const key = JSON.stringify([skill.githubUrl, skill.slug])
  const cached = githubSnapshots.get(key)
  if (!requirePackage && cached && Date.now() - cached.checkedAt < githubVersionTtl) return cached
  if (githubReads.has(key)) {
    const pending = await githubReads.get(key)
    if (!requirePackage || pending.zipBuffer) return pending
  }
  const job = (async () => {
    const pin = await resolveBoundGithubCommit(skill.githubUrl)
    let snapshot = cached
    if (pin.sha !== cached?.sha || pin.subpath !== cached?.subpath || (requirePackage && !cached.zipBuffer)) {
      const pkg = await fetchGithubSkillPackage(skill.githubUrl, pin)
      const zipBuffer = skill.slug === pkg.detectedSlug ? pkg.zipBuffer : wrapEntriesWithSlug(pkg.entries, skill.slug)
      snapshot = { ...pin, contentHash: pkg.contentHash, fileCount: pkg.fileCount, zipBuffer }
    }
    const result = { ...snapshot, checkedAt: Date.now() }
    githubSnapshots.delete(key)
    githubSnapshots.set(key, result)
    // 保留轻量版本信息，按最近使用顺序限制压缩包占用。大包被淘汰后仅在实际安装时重取。
    let bytes = 0
    let count = 0
    for (const [id, entry] of [...githubSnapshots].reverse()) {
      if (++count > 256) githubSnapshots.delete(id)
      else if (entry.zipBuffer) {
        if (bytes + entry.zipBuffer.length > 128 * 1024 * 1024) {
          githubSnapshots.set(id, { ...entry, zipBuffer: null })
        } else bytes += entry.zipBuffer.length
      }
    }
    return result
  })()
  githubReads.set(key, job)
  try {
    return await job
  } catch (err) {
    githubSnapshots.delete(key)
    throw err
  } finally {
    githubReads.delete(key)
  }
}

async function readBoundGithubSkill(id, githubVersion = undefined) {
  const cleanId = clean(id, 72)
  const findSkill = async () => (await readJson(skillsFile, emptySkills)).data.items.find(row => row.id === cleanId)
  const skill = await findSkill()
  if (!skill) fail('找不到该 Skill', 404)
  if (!skill.githubUrl) fail('该 Skill 没有关联 GitHub 仓库', 409)
  const requirePackage = githubVersion !== undefined
  if (requirePackage && !/^[0-9a-f]{16}$/.test(githubVersion)) fail('请刷新后选择有效的 GitHub 版本', 409)
  const snapshot = await loadGithubSnapshot(skill, requirePackage)
  const latest = await findSkill()
  if (!sameSkillSyncBaseline(latest, skill) || latest?.slug !== skill.slug) fail('团队版或关联仓库已变化，请刷新后重新同步', 409)
  if (requirePackage && snapshot.contentHash !== githubVersion) fail('GitHub 版本已变化，请刷新后重新同步', 409)
  return { skill: latest, snapshot }
}

export async function readSkillGithubVersion(id) {
  const { skill, snapshot } = await readBoundGithubSkill(id)
  return {
    id: skill.id, githubUrl: skill.githubUrl, teamHash: skill.contentHash || '',
    contentHash: snapshot.contentHash, githubCommit: snapshot.sha.slice(0, 7), fileCount: snapshot.fileCount,
  }
}

export async function canManageSkills(actor) {
  return isSuperAdmin(actor)
}

function assertSkillAdmin(actor) {
  assertSuperAdmin(actor, '仅超级管理员可直接管理 Skill 和同步 GitHub，请通过 PR 提交改动')
}

function assertBinaryStorageSupported() {
  if (cloud && !isOssEnabled()) {
    fail('当前云端预览环境未配置对象存储，请在团队服务器上传或下载 Skill 包', 501)
  }
}

// 当前安装包单独存放，历史目录保留前两个不同版本。
async function preservePreviousPackage(id, next) {
  const previous = await readFile(join(packagesDir(), id + '.zip')).catch(err => {
    if (err.code !== 'ENOENT') throw err
    return null
  })
  if (!previous || previous.equals(next)) return
  const folder = join(packagesDir(), 'versions', id)
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const hash = createHash('sha256').update(previous).digest('hex')
  const files = (await readdir(folder)).filter(name => /^\d{13}-[a-f0-9]{64}\.zip$/.test(name)).sort().reverse()
  const stamp = Math.max(Date.now(), Number(files[0]?.slice(0, 13) || 0) + 1)
  const path = join(folder, stamp + '-' + hash + '.zip')
  await writeFile(path + '.tmp', previous, { mode: 0o600 })
  await rename(path + '.tmp', path)
  const nextHash = createHash('sha256').update(next).digest('hex')
  let kept = false
  for (const name of files) {
    if (!kept && !name.includes(hash) && !name.includes(nextHash)) kept = true
    else await unlink(join(folder, name))
  }
}

async function writePackageAtomic(id, zipBuffer) {
  assertBinaryStorageSupported()
  if (cloud) {
    await ossPut(ossPkgKey(id), zipBuffer, 'application/zip')
    return
  }
  await mkdir(packagesDir(), { recursive: true, mode: 0o700 })
  const tmpPath = join(packagesDir(), `${id}.${randomUUID()}.tmp.zip`)
  const finalPath = join(packagesDir(), `${id}.zip`)
  await writeFile(tmpPath, zipBuffer, { mode: 0o600 })
  try {
    await preservePreviousPackage(id, zipBuffer)
    await rename(tmpPath, finalPath)
  } catch (err) {
    await unlink(tmpPath).catch(() => {})
    throw err
  }
}

async function readPackageBuffer(id) {
  if (cloud) {
    if (!isOssEnabled()) return null
    return await getObjectBuffer(ossPkgKey(id))
  }
  try {
    return await readFile(join(packagesDir(), `${id}.zip`))
  } catch {
    return null
  }
}

async function hasPackageStored(id) {
  if (cloud) {
    if (!isOssEnabled()) return false
    const info = await ossHead(ossPkgKey(id)).catch(() => null)
    return Boolean(info && info.size > 0)
  }
  try {
    const info = await stat(join(packagesDir(), `${id}.zip`))
    return info.size > 0
  } catch {
    return false
  }
}

async function deletePackageStored(id) {
  if (cloud) {
    if (isOssEnabled()) await ossDelete(ossPkgKey(id)).catch(() => {})
    return
  }
  await unlink(join(packagesDir(), `${id}.zip`)).catch(() => {})
}

async function cleanupStaging() {
  if (cloud) return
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

export async function acceptSkillPackage(request, rawHintName = '', actor = null) {
  assertModuleAccess(actor, 'skills')
  assertBinaryStorageSupported()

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
  let singleFileUpload = false
  if (rawBuf.length >= 4 && rawBuf.readUInt32LE(0) === 0x04034b50) {
    rawEntries = parseZipBuffer(rawBuf)
  } else {
    if (rawBuf.subarray(0, 512).includes(0)) {
      fail('无法识别该二进制文件，请上传标准 .zip / .skill 压缩包、Skill 文件夹或 SKILL.md')
    }
    const text = rawBuf.toString('utf8')
    if (!text.trim()) fail('上传的 Skill 文件内容为空')
    rawEntries = [{ path: 'SKILL.md', data: rawBuf }]
    singleFileUpload = true
  }

  const inspected = inspectSkillEntries(rawEntries)
  const hintBase = hint.replace(/\.(zip|skill|md)$/i, '').trim()
  const nonGenericHint = hintBase && !/^(skill|readme|index)$/i.test(hintBase) ? hintBase : ''
  const fallbackName = nonGenericHint || inspected.wrapperName || 'custom-skill'
  const detectedSlug = toSlug(inspected.frontmatterName || nonGenericHint || inspected.wrapperName || inspected.headingTitle || fallbackName)
  const normalizedZip = wrapEntriesWithSlug(inspected.entries, detectedSlug)
  const detectedName = clean(cleanSkillDisplayName(inspected.headingTitle || inspected.frontmatterName || fallbackName), 100)
  const detectedCategory = normalizeSkillCategory(inspected.frontmatterCategory, {
    name: detectedName,
    slug: detectedSlug,
    description: inspected.frontmatterDescription || inspected.firstParagraph,
  })
  const token = randomUUID()

  const meta = {
    token,
    actorId: actor?.id || '',
    detectedName,
    detectedSlug,
    detectedCategory,
    singleFileUpload,
    contentHash: inspected.contentHash,
    frontmatterDescription: inspected.frontmatterDescription,
    skillMarkdown: inspected.skillMarkdown,
    files: inspected.files,
    fileCount: inspected.fileCount,
    filteredCount: inspected.filteredCount,
    packageSize: normalizedZip.length,
    createdAt: Date.now(),
  }

  if (cloud) {
    await Promise.all([
      ossPut(ossStageZipKey(token), normalizedZip, 'application/zip'),
      ossPut(ossStageMetaKey(token), Buffer.from(JSON.stringify(meta), 'utf8'), 'application/json'),
    ])
  } else {
    await mkdir(stagingDir(), { recursive: true, mode: 0o700 })
    await Promise.all([
      writeFile(join(stagingDir(), `${token}.zip`), normalizedZip, { mode: 0o600 }),
      writeFile(join(stagingDir(), `${token}.json`), JSON.stringify(meta), { mode: 0o600 }),
    ])
    void cleanupStaging()
  }

  return {
    packageToken: token,
    detectedName,
    detectedSlug,
    detectedCategory,
    singleFileUpload,
    contentHash: inspected.contentHash,
    frontmatterDescription: inspected.frontmatterDescription,
    skillMarkdown: inspected.skillMarkdown,
    files: inspected.files,
    fileCount: inspected.fileCount,
    filteredCount: inspected.filteredCount,
    packageSize: normalizedZip.length,
  }
}

async function readStagedPackage(token, actor) {
  if (!/^[a-f0-9-]{36}$/.test(token || '')) fail('上传临时凭证无效，请重新选择文件')
  let zipBuffer
  let meta
  try {
    if (cloud) {
      assertBinaryStorageSupported()
      const [zipBuf, metaBuf] = await Promise.all([
        getObjectBuffer(ossStageZipKey(token)),
        getObjectBuffer(ossStageMetaKey(token)),
      ])
      if (!zipBuf || !metaBuf) throw new Error('missing')
      zipBuffer = zipBuf
      meta = JSON.parse(metaBuf.toString('utf8'))
    } else {
      const zipPath = join(stagingDir(), `${token}.zip`)
      const metaPath = join(stagingDir(), `${token}.json`)
      ;[zipBuffer, meta] = await Promise.all([
        readFile(zipPath),
        readFile(metaPath, 'utf8').then(JSON.parse),
      ])
    }
  } catch (err) {
    if (err.status) throw err
    fail('上传临时文件已过期，请重新选择 Skill 文件')
  }
  if (meta?.actorId && actor?.id && meta.actorId !== actor.id) {
    fail('该上传临时文件不属于当前登录账号，请重新选择文件', 403)
  }
  if (meta?.createdAt && Date.now() - meta.createdAt > stagingTtlMs) {
    await removeStagedPackage(token)
    fail('上传临时文件已过期，请重新选择 Skill 文件')
  }
  return { zipBuffer, ...meta }
}

async function removeStagedPackage(token) {
  if (!/^[a-f0-9-]{36}$/.test(token || '')) return
  if (cloud) {
    if (isOssEnabled()) await ossDelete([ossStageZipKey(token), ossStageMetaKey(token)]).catch(() => {})
    return
  }
  await Promise.all([
    unlink(join(stagingDir(), `${token}.zip`)).catch(() => {}),
    unlink(join(stagingDir(), `${token}.json`)).catch(() => {}),
  ])
}

export async function discardStagedPackage(input, actor) {
  const token = clean(input?.packageToken, 72)
  if (!/^[a-f0-9-]{36}$/.test(token)) return { ok: true }
  try {
    const staged = await readStagedPackage(token, actor)
    if (staged) await removeStagedPackage(token)
  } catch {}
  return { ok: true }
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

function decorateRecord(item) {
  const name = skillDisplayName(item) || item.name
  const category = normalizeSkillCategory(item.category, { ...item, name })
  const versionHash = item.contentHash || item.versionHash || fallbackVersionHash(item)
  const legacyVersionHash = item.legacyVersionHash
    || ((!item.contentHash || (item.builtin && (!item.updatedBy || item.updatedBy.id === 'team-builtin')))
      ? computeSeedVersionHash(item, '')
      : '')
  return {
    ...item,
    openPr: item.openPr || null,
    name,
    category,
    versionHash,
    ...(legacyVersionHash ? { legacyVersionHash } : {}),
  }
}

function needsCatalogSync(data, builtins) {
  const items = Array.isArray(data.items) ? data.items : []
  if (items.some(i => !SKILL_CATEGORIES.includes(i.category) || !i.versionHash || (skillDisplayName(i) && skillDisplayName(i) !== i.name))) {
    return true
  }
  if (!builtins.length) return false
  const deletedSet = new Set(Array.isArray(data.deletedBuiltinIds) ? data.deletedBuiltinIds : [])
  const seededSet = new Set(Array.isArray(data.seededBuiltinIds) ? data.seededBuiltinIds : [])
  const existingIds = new Set(items.map(i => i.id))
  const existingSlugs = new Set(items.map(i => i.slug))

  for (const b of builtins) {
    if (deletedSet.has(b.id)) continue
    if (!existingIds.has(b.id) && !existingSlugs.has(b.slug)) {
      // If previously seededBuiltins was true without seededBuiltinIds, only auto-add genuinely new catalog entries
      if (!data.seededBuiltins || (data.seededBuiltinIds && !seededSet.has(b.id))) return true
    }
  }
  if (!data.seededBuiltins || !Array.isArray(data.seededBuiltinIds)) return true
  return false
}

async function hydrateMissingStoredPackageHashes(currentData) {
  const items = Array.isArray(currentData?.items) ? currentData.items : []
  const missingItems = items.filter(item => item?.id && !item.contentHash)
  if (!missingItems.length) return currentData

  const storedChecks = await Promise.all(
    missingItems.map(async item => ((await hasPackageStored(item.id)) ? item : null)),
  )
  const candidates = storedChecks.filter(Boolean)
  if (!candidates.length) return currentData

  const hydratedMap = new Map()
  await Promise.all(candidates.map(async item => {
    try {
      const buf = await readPackageBuffer(item.id)
      if (!buf || !buf.length) return
      const inspected = inspectSkillEntries(parseZipBuffer(buf), '', { requireSkillDoc: false })
      if (!inspected?.contentHash) return
      hydratedMap.set(item.id, {
        expectedUpdatedAt: item.updatedAt || '',
        contentHash: inspected.contentHash,
        files: inspected.files,
        fileCount: inspected.fileCount,
        packageSize: buf.length,
        skillMarkdown: inspected.skillMarkdown,
      })
    } catch {}
  }))

  if (!hydratedMap.size) return currentData

  return queueWrite(async () => {
    const { data, etag } = await readJson(skillsFile, emptySkills, true)
    const rows = Array.isArray(data.items) ? [...data.items] : []
    let changed = false
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]
      const patch = hydratedMap.get(row.id)
      if (!patch || row.contentHash || (row.updatedAt || '') !== patch.expectedUpdatedAt) continue
      rows[i] = decorateRecord({
        ...row,
        legacyVersionHash: row.legacyVersionHash || computeSeedVersionHash(row, ''),
        contentHash: patch.contentHash,
        files: patch.files,
        fileCount: patch.fileCount,
        packageSize: patch.packageSize,
        skillMarkdown: patch.skillMarkdown || row.skillMarkdown,
      })
      changed = true
    }
    data.items = sortSkillsByCategory(rows.map(decorateRecord))
    if (changed) {
      data.revision = (data.revision || 0) + 1
      await writeJson(skillsFile, data, etag)
    }
    return data
  })
}

async function ensureSkillsInitialized() {
  const loaded = await readJson(skillsFile, emptySkills)
  const builtins = await loadBuiltinCatalog()
  if (!needsCatalogSync(loaded.data, builtins)) {
    loaded.data.items = sortSkillsByCategory((loaded.data.items || []).map(decorateRecord))
    return await hydrateMissingStoredPackageHashes(loaded.data)
  }
  const syncedData = await queueWrite(async () => {
    const { data, etag } = await readJson(skillsFile, emptySkills, true)
    if (!needsCatalogSync(data, builtins)) {
      data.items = sortSkillsByCategory((data.items || []).map(decorateRecord))
      return data
    }
    const items = Array.isArray(data.items) ? [...data.items] : []
    const deletedSet = new Set(Array.isArray(data.deletedBuiltinIds) ? data.deletedBuiltinIds : [])
    const wasLegacySeeded = Boolean(data.seededBuiltins && !Array.isArray(data.seededBuiltinIds))
    const seededSet = new Set(Array.isArray(data.seededBuiltinIds) ? data.seededBuiltinIds : [])
    const existingIds = new Set(items.map(item => item.id))
    const existingSlugs = new Set(items.map(item => item.slug))

    if (wasLegacySeeded) {
      // Respect builtins that were already deleted in legacy format before seededBuiltinIds existed
      for (const b of builtins) {
        seededSet.add(b.id)
        if (!existingIds.has(b.id) && !existingSlugs.has(b.slug)) deletedSet.add(b.id)
      }
    } else {
      for (const b of builtins) {
        if (deletedSet.has(b.id)) {
          seededSet.add(b.id)
          continue
        }
        if (!existingIds.has(b.id) && !existingSlugs.has(b.slug)) {
          items.push(decorateRecord(b))
          existingIds.add(b.id)
          existingSlugs.add(b.slug)
        }
        seededSet.add(b.id)
      }
    }

    data.items = sortSkillsByCategory(items.map(decorateRecord))
    data.seededBuiltins = true
    data.seededBuiltinIds = [...seededSet]
    data.deletedBuiltinIds = [...deletedSet]
    data.revision = (data.revision || 0) + 1
    await writeJson(skillsFile, data, etag)
    return data
  })
  return await hydrateMissingStoredPackageHashes(syncedData)
}

export async function restoreBuiltinSkills(actor) {
  assertSkillAdmin(actor)
  const builtins = await loadBuiltinCatalog()
  return queueWrite(async () => {
    const { data, etag } = await readJson(skillsFile, emptySkills, true)
    const items = Array.isArray(data.items) ? [...data.items] : []
    const existingIds = new Set(items.map(i => i.id))
    const existingSlugs = new Set(items.map(i => i.slug))
    let restored = 0
    for (const b of builtins) {
      if (!existingIds.has(b.id) && !existingSlugs.has(b.slug)) {
        items.push(decorateRecord(b))
        existingIds.add(b.id)
        existingSlugs.add(b.slug)
        restored++
      }
    }
    data.deletedBuiltinIds = []
    data.seededBuiltins = true
    data.seededBuiltinIds = builtins.map(b => b.id)
    data.items = sortSkillsByCategory(items.map(decorateRecord))
    if (restored > 0) {
      data.revision = (data.revision || 0) + 1
      await writeJson(skillsFile, data, etag)
    }
    return { restored, revision: data.revision || 0, items: data.items }
  })
}

function summarizeItem(item) {
  const { skillMarkdown, files, ...rest } = decorateRecord(item)
  return {
    ...rest,
    hasMarkdown: Boolean(skillMarkdown),
  }
}

const prCheckIntervalMs = 60_000
let lastPrCheckAt = 0
let checkingPrs = null
const pendingPrs = new Set()

function pullRequestBadge(skill, numbers) {
  if (!numbers.length) return null
  const { owner, repo } = parseGithubRepoUrl(skill.githubUrl)
  return { number: numbers[0], url: `https://github.com/${owner}/${repo}/pull/${numbers[0]}`, count: numbers.length }
}

// 只记录工作台提交的 PR，避免把同一仓库中其他目录的改动标到本 Skill。
// 在最新记录上增删编号，检查期间刚刚提交的其他 PR 不会被旧结果覆盖。
function updatePullRequests(changes) {
  return queueWrite(async () => {
    const { data, etag } = await readJson(skillsFile, emptySkills, true)
    let changed = false
    data.pullRequests ||= {}
    for (const { skill, add, closed } of changes) {
      const current = data.items.find(row => row.id === skill.id)
      if (!current || current.githubUrl !== skill.githubUrl) continue
      const before = data.pullRequests[skill.id] || []
      const numbers = add ? [add, ...before.filter(n => n !== add)] : before.filter(n => !closed.has(n))
      if (!add && numbers.length === before.length) continue
      if (numbers.length) data.pullRequests[skill.id] = numbers
      else delete data.pullRequests[skill.id]
      current.openPr = pullRequestBadge(current, numbers)
      changed = true
    }
    if (changed) {
      data.revision = (data.revision || 0) + 1
      await writeJson(skillsFile, data, etag)
    }
    return data
  })
}

async function refreshSkillPullRequests(data, force) {
  const tracked = data.items.filter(row => row.githubUrl && data.pullRequests?.[row.id]?.length)
  if (!tracked.length) return data
  if (!force && Date.now() - lastPrCheckAt < prCheckIntervalMs) return data
  if (!checkingPrs) {
    checkingPrs = (async () => {
      const { token } = await getEffectiveGithubToken()
      if (!token) return
      const changes = tracked.map(skill => ({ skill, closed: new Set() }))
      const checks = changes.flatMap(({ skill, closed }) => {
        const { owner, repo } = parseGithubRepoUrl(skill.githubUrl)
        return data.pullRequests[skill.id].map(number => async () => {
          const result = await githubApiRequest('GET', `/repos/${owner}/${repo}/pulls/${number}`, { token, timeoutMs: 5000 })
          // 合并后的 state 也是 closed。网络异常或临时无权限时保留上次确认的状态。
          if (result.ok && result.data?.state === 'closed') closed.add(number)
        })
      })
      for (let i = 0; i < checks.length; i += 5) {
        await Promise.allSettled(checks.slice(i, i + 5).map(check => check()))
      }
      const changed = changes.filter(c => c.closed.size)
      if (changed.length) await updatePullRequests(changed)
    })().finally(() => {
      lastPrCheckAt = Date.now()
      checkingPrs = null
    })
  }
  // 普通轮询不等外部网络，下一轮按 revision 更新。手动刷新等到状态确认。
  if (!force) {
    void checkingPrs.catch(() => {})
    return data
  }
  await checkingPrs.catch(() => {})
  return ensureSkillsInitialized()
}

function assertPrPath(path) {
  if (!path || sanitizeRelPath(path) !== path || /[\x00-\x1f\x7f]/.test(path) ||
    path.split('/').some(part => !part || /^\.{1,2}$/.test(part) ||
      /^(?:\.git(?:hub|modules|config|attributes)?|\.ssh|\.aws|\.gnupg|\.netrc|\.docker|\.kube|\.env(?:\..*)?|\.circleci|\.gitlab-ci\.yml|\.travis\.yml|jenkinsfile|codeowners|credentials?|secrets?(?:\..*)?|tokens?\.(?:json|txt|ya?ml))$/i.test(part))) {
    fail(`PR 不能更改仓库配置、工作流或敏感文件，请检查「${path}」`, 422)
  }
}

function skillPackageChanges(baseline, staged) {
  const original = new Map(baseline.entries.map(item => [item.path, item]))
  const local = new Map(staged.entries.map(item => [item.path, item]))
  const changes = []
  for (const path of new Set([...original.keys(), ...local.keys()])) {
    const before = original.get(path)
    const after = local.get(path)
    if (before && after && before.data.equals(after.data)) continue
    assertPrPath(path)
    if (after && /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{30,})\b/.test(after.data.toString('latin1'))) {
      fail(`「${path}」中可能包含密钥，请移除后再提交`, 422)
    }
    changes.push({ path, before, after })
  }
  if (!changes.length) fail('本机没有可提交的改动', 409)
  return changes
}

async function findSkillPrBase({ request, githubUrl, head, subpath, localBaseHash, knownHead }) {
  // 从已核实的分支顶端向前查，客户端只提供包哈希，不能指定提交或目录。
  const limit = 6
  const query = new URLSearchParams({ sha: head, per_page: String(limit) })
  if (subpath) query.set('path', subpath)
  const history = await request('/commits?' + query)
  if (!Array.isArray(history)) fail('未能读取 GitHub 提交记录，请稍后重试', 502)
  const checked = new Set(knownHead ? [head] : [])
  for (const item of history.slice(0, limit)) {
    const sha = item?.sha
    if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/i.test(sha) || checked.has(sha)) continue
    checked.add(sha)
    try {
      const snapshot = await fetchGithubSkillPackage(githubUrl, { sha, subpath })
      if (snapshot.contentHash === localBaseHash) return { sha, snapshot }
    } catch (error) {
      // 早期提交可能还没有该 Skill 或曾移除目录。网络、权限和限流错误保留原提示。
      if (![400, 404, 413].includes(error.status)) throw error
    }
  }
  failWithCode('在 GitHub 近期记录中找不到本机上次同步的版本，请核对完整文件后再提交', 409, 'SKILL_BASE_UNAVAILABLE')
}

async function submitSkillPullRequest(input, actor) {
  const id = clean(input?.id, 72)
  const packageToken = clean(input?.packageToken, 72)
  const skill = (await ensureSkillsInitialized()).items.find(row => row.id === id)
  if (!skill) fail('找不到该 Skill，可能已被删除', 404)
  if (!skill.githubUrl) fail('该 Skill 还没有关联 GitHub 仓库，请联系超级管理员', 422)
  const sourceHash = input?.githubVersion || skill.contentHash
  if (!sourceHash || sourceHash !== input?.baseHash || (skill.updatedAt || '') !== (input?.expectedUpdatedAt || '')) {
    fail('本机安装的版本和云端不一致，请先备份本机改动，拉取最新版后再合并提交', 409)
  }
  const { localBaseHash } = input
  if (localBaseHash !== undefined && (typeof localBaseHash !== 'string' || !/^[0-9a-f]{16}$/.test(localBaseHash))) {
    fail('本机同步版本无效，请刷新后重试', 400)
  }
  const pkg = await readStagedPackage(packageToken, actor)
  if (pkg.actorId !== actor.id) fail('请使用自己上传的 Skill 包', 403)
  if (pkg.singleFileUpload) fail('请提交本机完整的 Skill 文件夹，避免误删其他文件', 422)
  const githubBase = input.githubVersion ? await readBoundGithubSkill(id, input.githubVersion) : null
  const zip = githubBase ? githubBase.snapshot.zipBuffer : await readPackageBuffer(skill.id)
  if (!zip) fail('暂时找不到云端安装包，请重新拉取后再提交', 409)
  const baseline = inspectSkillEntries(parseZipBuffer(zip))
  if (baseline.contentHash !== sourceHash) fail('云端安装包已变化，请刷新后再提交', 409)
  const staged = inspectSkillEntries(parseZipBuffer(pkg.zipBuffer))
  const diverged = localBaseHash && localBaseHash !== sourceHash
  if (staged.contentHash === sourceHash) fail('本机文件和云端相同，没有可提交的改动', 409)
  let changes = diverged ? null : skillPackageChanges(baseline, staged)

  // 目标仓库、分支和子目录全部取自管理员已绑定的记录，成员只能提交文件差异。
  const parsed = parseGithubRepoUrl(skill.githubUrl)
  const root = `/repos/${parsed.owner}/${parsed.repo}`
  const { token } = await getEffectiveGithubToken()
  if (!token) fail('请联系超级管理员配置团队 GitHub 令牌后再提交 PR', 422)
  async function request(path, body) {
    const res = await githubApiRequest(body ? 'POST' : 'GET', root + path, { token, body })
    if (!res.ok || !res.data) {
      if (path === '/pulls' && [400, 401, 403, 404, 422].includes(res.status)) {
        // 仅清理本次新建且明确被 GitHub 拒绝创建 PR 的分支。网络超时可能已创建成功，不能删。
        const cleanup = await githubApiRequest('DELETE', root + '/git/refs/heads/' + encodeGitPathSegments(body.head), { token })
          .catch(() => null)
        const hint = cleanup?.ok ? '' : `，请核对临时分支 ${body.head}`
        fail(`GitHub 拒绝了 PR（HTTP ${res.status}），请联系超级管理员检查团队令牌的 PR 读写权限${hint}`, 422)
      }
      if ([401, 403, 404].includes(res.status)) fail('无法访问关联仓库，请联系超级管理员检查团队令牌的仓库内容和 PR 读写权限', 422)
      fail(`GitHub 未能完成 PR 提交（HTTP ${res.status}），请检查关联仓库后重试`, 502)
    }
    return res.data
  }
  const repo = await request('')
  if (repo.permissions?.push === false || repo.archived) fail('团队账号无法写入该仓库，请联系超级管理员', 422)
  const branches = new Map()
  if (parsed.refAndPath) {
    const refs = await request('/git/matching-refs/heads/')
    for (const ref of refs) {
      if (ref.ref?.startsWith('refs/heads/')) branches.set(ref.ref.slice(11), ref.object?.sha)
    }
  }
  const { branch, subpath } = resolveBranchAndSubpathFromRefs(parsed, { branches, defaultBranch: repo.default_branch })
  if (!branch || (parsed.refAndPath && !branches.has(branch))) fail('未找到关联分支，请联系超级管理员核对仓库地址', 409)
  if (subpath) assertPrPath(subpath)
  const branchRef = '/git/ref/heads/' + encodeGitPathSegments(branch)
  const tip = (await request(branchRef)).object?.sha
  if (!tip) fail('未找到仓库当前版本，请联系超级管理员', 409)
  if (githubBase && (tip !== githubBase.snapshot.sha || subpath !== githubBase.snapshot.subpath)) {
    fail('GitHub 版本已变化，请刷新后重新核对改动', 409)
  }
  let parent = tip
  if (diverged) {
    if (/^(?:vf-skill|refs\/pull)\//i.test(branch) || !/^[a-f0-9]{40}$/i.test(tip)) {
      fail('未找到关联的 GitHub 正式分支，请联系超级管理员核对仓库地址', 409)
    }
    // 分支和文件树都以同一个祖先为准，线上后来新增或修改的文件不进入本机差异。
    const base = await findSkillPrBase({
      request, githubUrl: skill.githubUrl, head: tip, subpath, localBaseHash, knownHead: Boolean(githubBase),
    })
    parent = base.sha
    changes = skillPackageChanges(base.snapshot, staged)
    if ((await request(branchRef)).object?.sha !== tip) fail('GitHub 版本已变化，请刷新后重新核对改动', 409)
  }
  const baseTree = (await request('/git/commits/' + encodeURIComponent(parent))).tree?.sha
  if (!baseTree) fail('未能读取仓库当前文件，请稍后重试', 502)
  const tree = await request('/git/trees/' + encodeURIComponent(baseTree) + '?recursive=1')
  if (tree.truncated || !Array.isArray(tree.tree)) fail('无法完整核对仓库文件，请联系超级管理员', 409)
  const nodes = new Map(tree.tree.map(node => [node.path, node]))
  const prefix = subpath ? subpath + '/' : ''
  if (nodes.get(prefix + 'SKILL.md')?.type !== 'blob') fail('仓库目录下未找到 SKILL.md，请联系超级管理员检查关联目录', 409)
  const patch = []
  for (const { path, before, after } of changes) {
    const target = prefix + path
    const remote = nodes.get(target)
    if (remote && (remote.type !== 'blob' || !['100644', '100755'].includes(remote.mode))) {
      fail(`「${path}」在仓库中不是普通文件，请联系超级管理员`, 409)
    }
    if ((after && remote?.sha === computeGitBlobSha1(after.data)) || (!after && !remote)) continue
    if ((before ? computeGitBlobSha1(before.data) : undefined) !== remote?.sha) {
      fail(`GitHub 上的「${path}」已经变化，请联系超级管理员同步后再提交`, 409)
    }
    patch.push({ path: target, mode: remote?.mode || gitModeForEntry(path, after.data, after.mode), type: 'blob', after })
  }
  if (!patch.length) fail('GitHub 已包含这些改动，无需重复提交', 409)

  const entries = []
  for (const { after, ...entry } of patch) {
    const blob = after ? await request('/git/blobs', { encoding: 'base64', content: after.data.toString('base64') }) : null
    if (after && !blob.sha) fail('GitHub 未能保存文件，请重试', 502)
    entries.push({ ...entry, sha: blob?.sha || null })
  }
  const title = (clean(input.title, 160) || `更新「${skill.name}」`).replace(/[\r\n]+/g, ' ')
  const who = `${clean(actor.name, 60).replace(/[\r\n`]/g, '')}（工作台 ID ${actor.id}）`
  const newTree = await request('/git/trees', { base_tree: baseTree, tree: entries })
  if (!newTree.sha) fail('GitHub 未能保存文件列表，请重试', 502)
  const commit = await request('/git/commits', { tree: newTree.sha, parents: [parent], message: `${title}\n\n工作台提交者：${who}` })
  if (!commit.sha) fail('GitHub 未能生成提交，请重试', 502)
  const current = (await readJson(skillsFile, emptySkills)).data.items.find(item => item.id === id)
  if (!sameSkillSyncBaseline(current, skill)) fail('提交期间云端版本已变化，请刷新后重新核对', 409)
  const head = 'vf-skill/' + randomUUID()
  // 只创建新分支，不更新任何已有引用；禁止走管理员的建库、空仓初始化或直接推送路径。
  await request('/git/refs', { ref: 'refs/heads/' + head, sha: commit.sha })
  const pr = await request('/pulls', {
    head, base: branch, title,
    body: `工作台提交者：\`${who}\`\n\nSkill：${skill.name}\n\n${clean(input.body, 10000)}`.trim(),
  })
  if (!Number.isSafeInteger(pr.number) || pr.number < 1) fail('未收到 PR 编号，请先查看仓库确认结果', 502)
  const saved = await updatePullRequests([{ skill, add: pr.number }])
  const badge = saved.items.find(item => item.id === id && item.githubUrl === skill.githubUrl)?.openPr
  await removeStagedPackage(packageToken)
  return { openPr: badge || pullRequestBadge(skill, [pr.number]) }
}

export async function createSkillPullRequest(input, actor) {
  assertModuleAccess(actor, 'skills')
  const key = `${actor.id}:${clean(input?.id, 72)}`
  if (pendingPrs.has(key)) fail('正在提交该 Skill 的 PR，请稍候', 409)
  pendingPrs.add(key)
  try {
    return await submitSkillPullRequest(input, actor)
  } finally {
    pendingPrs.delete(key)
  }
}

export async function readSkills(actor = null, options = {}) {
  const canManage = await canManageSkills(actor)
  let [data, githubAuth] = await Promise.all([
    ensureSkillsInitialized(),
    canManage ? getGithubAuthStatus() : null,
  ])
  if (canManage && options.checkRemote && process.env.WORKBENCH_SKIP_AI_CLI !== '1') {
    void checkGithubSkillUpdates({ force: false, actor }).catch(() => {})
  }
  data = await refreshSkillPullRequests(data, options.refreshPr)
  const revision = data.revision || 0
  const deletedBuiltinCount = Array.isArray(data.deletedBuiltinIds) ? data.deletedBuiltinIds.length : 0

  if (options.sinceRevision !== undefined && options.sinceRevision !== null && options.sinceRevision !== '') {
    const since = Number(options.sinceRevision)
    if (Number.isFinite(since) && since === revision) {
      return { revision, unchanged: true, canManage, deletedBuiltinCount, githubAuth }
    }
  }

  const rawItems = sortSkillsByCategory(Array.isArray(data.items) ? data.items.map(decorateRecord) : [])
  const items = options.summary ? rawItems.map(summarizeItem) : rawItems
  return {
    revision,
    canManage,
    deletedBuiltinCount,
    githubAuth,
    items,
  }
}

export async function readSkillDetail(id, githubVersion = undefined) {
  if (githubVersion !== undefined) {
    const { skill, zipBuffer } = await getCompleteSkillPackageBuffer(id, githubVersion)
    const { skillMarkdown, files } = inspectSkillEntries(parseZipBuffer(zipBuffer))
    return { item: { ...skill, skillMarkdown, files, packageSize: zipBuffer.length } }
  }
  const cleanId = clean(id, 72)
  if (!cleanId) fail('缺少 Skill ID')
  const data = await ensureSkillsInitialized()
  const found = (data.items || []).find(item => item.id === cleanId || item.slug === cleanId)
  if (!found) fail('找不到该 Skill', 404)
  return { item: decorateRecord(found) }
}

async function resolveBaselineContentHash(existing, pkg) {
  if (!existing) return ''
  if (existing.contentHash) return existing.contentHash
  const storedZip = await readPackageBuffer(existing.id)
  if (storedZip) {
    try {
      const inspected = inspectSkillEntries(parseZipBuffer(storedZip), '', { requireSkillDoc: false })
      if (inspected?.contentHash) return inspected.contentHash
    } catch {}
  }
  // 本地尚未缓存过完整安装包：仅当远端整个包就只有单个 SKILL.md 且本地已有正文时，才可精确还原单文件字节哈希；
  // 若远端包内还含有内部脚本或其他附属文件，本地此前并无旧脚本字节可核对，返回空字符串以如实视为首次同步拉取新版。
  const pkgFiles = Array.isArray(pkg?.files) ? pkg.files : []
  if (pkgFiles.length === 1 && pkgFiles[0].toLowerCase() === 'skill.md' && typeof existing.skillMarkdown === 'string' && existing.skillMarkdown) {
    try {
      const single = inspectSkillEntries([{ path: 'SKILL.md', data: Buffer.from(existing.skillMarkdown, 'utf8') }], '', { requireSkillDoc: false })
      return single?.contentHash || ''
    } catch {}
  }
  return ''
}

function sameSkillSyncBaseline(record, snap) {
  return (record?.githubUrl || '') === (snap?.githubUrl || '') &&
    (record?.updatedAt || '') === (snap?.updatedAt || '') &&
    (record?.contentHash || '') === (snap?.contentHash || '') &&
    (record?.githubCommit || '') === (snap?.githubCommit || '')
}

export async function checkGithubSkillUpdates({ force = false, actor = null } = {}) {
  assertSkillAdmin(actor)
  const nowMs = Date.now()
  if (!force && nowMs - lastGithubCheckAt < githubCheckCooldownMs) {
    const current = await ensureSkillsInitialized()
    const total = (current.items || []).filter(item => item.githubUrl).length
    return {
      readOnly: true,
      total,
      checked: 0,
      skipped: true,
      staleCount: 0,
      staleNames: [],
      failedCount: 0,
      failedNames: [],
      errors: [],
      diffs: [],
      pullableCount: 0,
      pullableNames: [],
      unpushedCount: 0,
      unpushedNames: [],
      updatedCount: 0,
      updatedNames: [],
      pushedCount: 0,
      pushedNames: [],
      revision: current.revision || 0,
      items: current.items || [],
    }
  }
  if (activeGithubCheck) {
    if (!force) return activeGithubCheck
    // 手动强制检查时，等待此前后台检查收尾后再按当前最新库状态完整执行一轮，避免复用启动前的旧快照
    await activeGithubCheck.catch(() => {})
  }

  // 决策 7：严格只读检查 GitHub 差异，绝不在检查动作中反向推送包到 GitHub，也绝不静默覆盖工作台已有数据。
  activeGithubCheck = (async () => {
    const initial = await ensureSkillsInitialized()
    let passCandidates = (initial.items || []).filter(item => item.githubUrl)
    const verifiedIds = new Set()
    const failedById = new Map()
    const diffsById = new Map()
    let finalItems = initial.items || []
    let finalRevision = initial.revision || 0

    // 若检查期间某条 Skill 被并发换绑/新增关联仓库，自动对未核对的新仓库补查一轮；若仍并发变化则归入 staleCount，绝不误计入 checked
    for (let pass = 0; pass < 2; pass++) {
      if (pass > 0 && !passCandidates.length) break
      const outcomes = []

      for (let i = 0; i < passCandidates.length; i += 4) {
        const batch = passCandidates.slice(i, i + 4)
        const batchRes = await Promise.all(batch.map(async item => {
          const snap = {
            id: item.id,
            name: item.name,
            slug: item.slug,
            githubUrl: item.githubUrl || '',
            githubCommit: item.githubCommit || '',
            contentHash: item.contentHash || '',
            updatedAt: item.updatedAt || '',
          }
          try {
            const hadCommit = Boolean(snap.githubCommit)
            const packageStored = await hasPackageStored(item.id)
            const storedZip = (!hadCommit && packageStored) ? await readPackageBuffer(item.id) : null
            const storedInspected = storedZip
              ? inspectSkillEntries(parseZipBuffer(storedZip), '', { requireSkillDoc: false })
              : null
            const localBaselineHash = snap.contentHash || storedInspected?.contentHash || ''

            const remote = await fetchGithubLatestCommitInfo(snap.githubUrl)
            if (remote.emptyRepo) {
              if (packageStored && storedInspected?.entries?.length) {
                return {
                  ok: true,
                  snap,
                  diff: {
                    id: item.id,
                    slug: item.slug,
                    name: item.name,
                    category: item.category,
                    githubUrl: snap.githubUrl,
                    direction: 'push',
                    localCommit: '',
                    remoteCommit: '',
                    localContentHash: localBaselineHash,
                    remoteContentHash: '',
                    localFileCount: storedInspected.fileCount || item.fileCount || 0,
                    remoteFileCount: 0,
                    emptyRemoteRepo: true,
                    hasRemoteCommit: false,
                    canPull: false,
                    summary: 'GitHub 仓库尚无提交记录，工作台版本尚未推送到 GitHub',
                  },
                }
              }
              return { ok: false, snap, error: 'GitHub 仓库尚无任何提交记录' }
            }
            if (!remote.commit) {
              return { ok: false, snap, error: '未获取到版本信息' }
            }

            // 工作台已存有未推送的安装包（!githubCommit && packageStored）：只读比对远端内容，不自动反推也不自动回滚覆盖
            if (!hadCommit && packageStored && storedInspected?.entries?.length) {
              const pkg = await fetchGithubSkillPackage(snap.githubUrl)
              if (pkg.contentHash && pkg.contentHash === storedInspected.contentHash) {
                return { ok: true, snap, diff: null }
              }
              const remoteCommitShort = remote.commit || pkg.githubCommit || ''
              return {
                ok: true,
                snap,
                diff: {
                  id: item.id,
                  slug: item.slug,
                  name: item.name,
                  category: item.category,
                  githubUrl: snap.githubUrl,
                  direction: 'push',
                  localCommit: '',
                  remoteCommit: remoteCommitShort,
                  localContentHash: storedInspected.contentHash || localBaselineHash,
                  remoteContentHash: pkg.contentHash || '',
                  localFileCount: storedInspected.fileCount || item.fileCount || 0,
                  remoteFileCount: pkg.fileCount || 0,
                  emptyRemoteRepo: false,
                  hasRemoteCommit: Boolean(remoteCommitShort),
                  canPull: true,
                  summary: remoteCommitShort
                    ? `工作台版本尚未推送到 GitHub（远端当前提交 ${remoteCommitShort}）`
                    : '工作台版本尚未推送到 GitHub',
                },
              }
            }

            const commitChanged = hadCommit && snap.githubCommit !== remote.commit
            const needsPackageVerify = !hadCommit || !snap.contentHash || !packageStored

            if (commitChanged || needsPackageVerify) {
              const pkg = await fetchGithubSkillPackage(snap.githubUrl)
              const baselineHash = await resolveBaselineContentHash(item, pkg)
              const meaningfullyUpdated = baselineHash ? baselineHash !== pkg.contentHash : true
              if (meaningfullyUpdated || !packageStored) {
                const remoteCommitShort = remote.commit || pkg.githubCommit || ''
                return {
                  ok: true,
                  snap,
                  diff: {
                    id: item.id,
                    slug: item.slug,
                    name: item.name,
                    category: item.category,
                    githubUrl: snap.githubUrl,
                    direction: 'pull',
                    localCommit: snap.githubCommit || '',
                    remoteCommit: remoteCommitShort,
                    localContentHash: baselineHash || localBaselineHash,
                    remoteContentHash: pkg.contentHash || '',
                    localFileCount: item.fileCount || 0,
                    remoteFileCount: pkg.fileCount || 0,
                    emptyRemoteRepo: false,
                    hasRemoteCommit: Boolean(remoteCommitShort),
                    canPull: true,
                    summary: snap.githubCommit && remoteCommitShort && snap.githubCommit !== remoteCommitShort
                      ? `GitHub 有新提交可拉取（${snap.githubCommit} → ${remoteCommitShort}）`
                      : `GitHub 有新版本可拉取${remoteCommitShort ? `（${remoteCommitShort}）` : ''}`,
                  },
                }
              }
            }
            return { ok: true, snap, diff: null }
          } catch (err) {
            return { ok: false, snap, error: err?.message || '连接失败' }
          }
        }))
        outcomes.push(...batchRes)
      }

      const latestLoaded = await readJson(skillsFile, emptySkills)
      const latestItems = sortSkillsByCategory((latestLoaded.data.items || []).map(decorateRecord))

      for (const outcome of outcomes) {
        const prev = latestItems.find(row => row.id === outcome.snap.id)
        if (!prev || !prev.githubUrl) {
          verifiedIds.delete(outcome.snap.id)
          failedById.delete(outcome.snap.id)
          diffsById.delete(outcome.snap.id)
          continue
        }
        // 检查期间若发生换绑、解绑或手动修改，旧快照检查结果已失效，不计入已成功核对
        if (!sameSkillSyncBaseline(prev, outcome.snap)) {
          verifiedIds.delete(prev.id)
          failedById.delete(prev.id)
          diffsById.delete(prev.id)
          continue
        }
        if (!outcome.ok) {
          verifiedIds.delete(prev.id)
          diffsById.delete(prev.id)
          failedById.set(prev.id, { name: prev.name, error: outcome.error })
          continue
        }
        failedById.delete(prev.id)
        if (outcome.diff) {
          diffsById.set(prev.id, { ...outcome.diff, name: prev.name, category: prev.category })
        } else {
          diffsById.delete(prev.id)
        }
        verifiedIds.add(prev.id)
      }

      const latestLinked = latestItems.filter(row => row.githubUrl)
      const unverified = latestLinked.filter(row => !verifiedIds.has(row.id) && !failedById.has(row.id))
      finalItems = latestItems
      finalRevision = latestLoaded.data.revision || 0
      passCandidates = unverified
    }

    const finalLinked = finalItems.filter(row => row.githubUrl)
    const total = finalLinked.length
    const checked = finalLinked.filter(row => verifiedIds.has(row.id)).length
    const failedEntries = finalLinked.filter(row => failedById.has(row.id)).map(row => failedById.get(row.id))
    const failedCount = failedEntries.length
    const failedNames = failedEntries.map(entry => entry.name)
    const errors = failedEntries.slice(0, 3).map(entry => `${entry.name}：${entry.error}`)
    const staleEntries = finalLinked.filter(row => !verifiedIds.has(row.id) && !failedById.has(row.id))
    const staleCount = staleEntries.length
    const staleNames = staleEntries.map(row => row.name)
    const diffs = finalLinked.filter(row => diffsById.has(row.id)).map(row => diffsById.get(row.id))
    const pullableNames = diffs.filter(d => d.direction === 'pull').map(d => d.name)
    const unpushedNames = diffs.filter(d => d.direction === 'push').map(d => d.name)

    if ((total === 0 || checked > 0) && staleCount === 0) {
      lastGithubCheckAt = Date.now()
    }

    return {
      readOnly: true,
      total,
      checked,
      staleCount,
      staleNames,
      failedCount,
      failedNames,
      errors,
      diffs,
      pullableCount: pullableNames.length,
      pullableNames,
      unpushedCount: unpushedNames.length,
      unpushedNames,
      updatedCount: 0,
      updatedNames: [],
      pushedCount: 0,
      pushedNames: [],
      revision: finalRevision,
      items: finalItems,
    }
  })().finally(() => {
    activeGithubCheck = null
  })

  return activeGithubCheck
}

async function mergeSingleDocIntoExistingSkill(singleDocPkg, targetExisting) {
  if (!singleDocPkg || !targetExisting) return singleDocPkg
  const singleEntries = Array.isArray(singleDocPkg.entries) && singleDocPkg.entries.length
    ? singleDocPkg.entries
    : inspectSkillEntries(parseZipBuffer(singleDocPkg.zipBuffer)).entries

  let baseEntries = null
  const existingZip = await readPackageBuffer(targetExisting.id)
  if (existingZip && existingZip.length) {
    try {
      baseEntries = inspectSkillEntries(parseZipBuffer(existingZip), '', { requireSkillDoc: false }).entries
    } catch {}
  } else if (
    targetExisting.githubUrl &&
    ((targetExisting.fileCount || 0) > 1 || (Array.isArray(targetExisting.files) && targetExisting.files.length > 1))
  ) {
    try {
      const fetchedBase = await fetchGithubSkillPackage(targetExisting.githubUrl)
      baseEntries = fetchedBase.entries
    } catch {}
  }

  if (!Array.isArray(baseEntries) || !baseEntries.length) {
    return {
      ...singleDocPkg,
      entries: singleEntries,
      singleDocEntries: singleEntries,
      isSingleFilePatch: true,
    }
  }

  const preservedOthers = baseEntries.filter(e => e.path.toLowerCase() !== 'skill.md')
  const mergedRaw = [...preservedOthers, ...singleEntries]
  const mergedInspected = inspectSkillEntries(mergedRaw)
  const targetSlug = targetExisting.slug || singleDocPkg.detectedSlug
  const mergedZip = wrapEntriesWithSlug(mergedInspected.entries, targetSlug)
  return {
    ...singleDocPkg,
    zipBuffer: mergedZip,
    entries: mergedInspected.entries,
    singleDocEntries: singleEntries,
    isSingleFilePatch: true,
    contentHash: mergedInspected.contentHash,
    skillMarkdown: mergedInspected.skillMarkdown,
    frontmatterDescription: mergedInspected.frontmatterDescription,
    files: mergedInspected.files,
    fileCount: mergedInspected.fileCount,
    packageSize: mergedZip.length,
  }
}

export async function saveSkill(input, actor) {
  assertSkillAdmin(actor)
  await ensureSkillsInitialized()

  const id = clean(input?.id, 72)
  const packageToken = clean(input?.packageToken, 72)
  const rawGithubUrl = clean(input?.githubUrl, 600)
  const hasExplicitEmptyGithub = Object.prototype.hasOwnProperty.call(input || {}, 'githubUrl') && !rawGithubUrl
  const clearGithub = Boolean(input?.clearGithub || hasExplicitEmptyGithub)
  const skipGithubPush = Boolean(input?.skipGithubPush)
  const syncGithub = Boolean(input?.syncGithub || (!id && !packageToken && rawGithubUrl))
  const pushToGithubOnly = Boolean(input?.pushToGithub && !packageToken && !syncGithub && !clearGithub && !skipGithubPush)
  const hasDescField = Object.prototype.hasOwnProperty.call(input || {}, 'description')
  const manualDesc = clean(input?.description, 1200)
  const clientAiDesc = clean(input?.clientAiDescription, 1200)
  const overwriteExisting = Boolean(input?.overwriteExisting)
  const preserveExistingFiles = Boolean(input?.preserveExistingFiles)
  const inputName = clean(input?.name, 100)
  const expectedUpdatedAt = clean(input?.expectedUpdatedAt, 64)

  const initialSnapshot = (await readJson(skillsFile, emptySkills)).data
  const snapshotItems = Array.isArray(initialSnapshot.items) ? initialSnapshot.items : []

  let snapshotExisting = null
  if (id) {
    snapshotExisting = snapshotItems.find(item => item.id === id) || null
    if (!snapshotExisting) fail('找不到该 Skill，可能已被删除', 404)
    if (expectedUpdatedAt && snapshotExisting.updatedAt && snapshotExisting.updatedAt !== expectedUpdatedAt) {
      fail('该 Skill 刚刚已被其他成员更新，已刷新最新内容，请确认后再保存', 409)
    }
  } else if (!packageToken && !rawGithubUrl) {
    fail('请先上传 Skill 文件/文件夹，或填写 GitHub 仓库地址')
  }

  let pkg = null
  let parsedInputGithub = rawGithubUrl ? parseGithubRepoUrl(rawGithubUrl) : null

  if (packageToken) {
    pkg = await readStagedPackage(packageToken, actor)
  } else if (syncGithub) {
    const targetUrl = rawGithubUrl || snapshotExisting?.githubUrl || ''
    if (!targetUrl) fail('请填写要读取的 GitHub 仓库地址')
    pkg = await fetchGithubSkillPackage(targetUrl)
    parsedInputGithub = { canonicalUrl: pkg.githubUrl }
  } else if (pushToGithubOnly) {
    if (!snapshotExisting) fail('找不到要推送到 GitHub 的 Skill', 404)
    const storedZip = await readPackageBuffer(snapshotExisting.id)
    if (!storedZip) {
      fail(`「${snapshotExisting.name}」尚未在工作台保存完整安装包，请先上传 Skill 文件夹或压缩包`, 404)
    }
    const storedInspected = inspectSkillEntries(parseZipBuffer(storedZip))
    pkg = {
      zipBuffer: storedZip,
      entries: storedInspected.entries,
      detectedName: cleanSkillDisplayName(storedInspected.frontmatterName || storedInspected.headingTitle || snapshotExisting.name),
      detectedSlug: snapshotExisting.slug,
      contentHash: storedInspected.contentHash,
      files: storedInspected.files,
      fileCount: storedInspected.fileCount,
      skillMarkdown: storedInspected.skillMarkdown,
    }
  }

  // 在发起外部 GitHub 推送前预先校验重名冲突与目标仓库，避免发生冲突时误向远端仓库写入提交
  let preTargetExisting = snapshotExisting
  const preRawName = inputName
    || (preTargetExisting && pkg && Object.prototype.hasOwnProperty.call(input || {}, 'name') ? pkg.detectedName : '')
    || preTargetExisting?.name
    || pkg?.detectedName
    || '未命名 Skill'
  const preEffectiveName = (skillDisplayName({ name: preRawName, builtin: Boolean(preTargetExisting?.builtin) }) || preRawName).trim()
  const preDesiredSlug = preTargetExisting?.slug || pkg?.detectedSlug || toSlug(preEffectiveName)

  if (!preTargetExisting) {
    const preConflict = snapshotItems.find(item => {
      const itemCleanName = (skillDisplayName(item) || item.name || '').trim().toLowerCase()
      return item.slug.toLowerCase() === preDesiredSlug.toLowerCase() ||
        itemCleanName === preEffectiveName.toLowerCase()
    })
    if (preConflict) {
      const cleanConflict = decorateRecord(preConflict)
      if (!overwriteExisting) {
        throw Object.assign(
          new Error(`库中已存在同名 Skill「${cleanConflict.name}」，请直接更新该 Skill 或修改名称`),
          { status: 409, code: 'SKILL_EXISTS', existingSkill: summarizeItem(cleanConflict) },
        )
      }
      preTargetExisting = preConflict
    }
  } else {
    const preRenameCollision = snapshotItems.find(item =>
      item.id !== preTargetExisting.id &&
      (skillDisplayName(item) || item.name || '').trim().toLowerCase() === preEffectiveName.toLowerCase()
    )
    if (preRenameCollision) {
      const cleanCollision = decorateRecord(preRenameCollision)
      fail(`库中已存在同名 Skill「${cleanCollision.name}」，请使用其他名称`, 409)
    }
  }

  // 决策 7.2：对已有 Skill 仅单独补交单个 SKILL.md 文件时，完整保留原包内其余所有脚本与资源文件
  const isSingleDocUpload = Boolean(packageToken && pkg && (pkg.singleFileUpload || preserveExistingFiles))
  if (isSingleDocUpload && preTargetExisting) {
    pkg = await mergeSingleDocIntoExistingSkill(pkg, preTargetExisting)
  }

  // 决策 5.3：新建仅存工作台（未填 GitHub 地址）遇到重名直接更新时，严禁自动恢复旧绑定的仓库地址去推送 GitHub
  const omitGithubOnCreateOverwrite = Boolean(!id && overwriteExisting && !parsedInputGithub && !syncGithub && !pushToGithubOnly)
  const preTargetGithubUrl = (clearGithub || skipGithubPush || omitGithubOnCreateOverwrite)
    ? ''
    : (parsedInputGithub?.canonicalUrl || preTargetExisting?.githubUrl || '')

  let githubSync = null
  if (!clearGithub && !skipGithubPush && !syncGithub && preTargetGithubUrl && (packageToken || pushToGithubOnly) && pkg) {
    const fullEntries = Array.isArray(pkg.entries) && pkg.entries.length
      ? pkg.entries
      : inspectSkillEntries(parseZipBuffer(pkg.zipBuffer)).entries
    pkg.entries = fullEntries
    const isPartialGithubPatch = Boolean(pkg.isSingleFilePatch && Array.isArray(pkg.singleDocEntries) && pkg.singleDocEntries.length)
    githubSync = await pushSkillPackageToGithub({
      githubUrl: preTargetGithubUrl,
      entries: isPartialGithubPatch ? pkg.singleDocEntries : fullEntries,
      fallbackFullEntries: isPartialGithubPatch ? fullEntries : null,
      preserveExistingFiles: isPartialGithubPatch,
      skillName: preEffectiveName,
      skillDescription: manualDesc || clientAiDesc || preTargetExisting?.description || '',
      actor,
      createRepoIfMissing: Boolean(input?.createGithubRepo),
      repoPrivate: input?.githubRepoPrivate !== false,
      commitMessage: clean(input?.commitMessage, 240),
    })
  } else if (pushToGithubOnly && !preTargetGithubUrl) {
    fail('请先填写关联的 GitHub 仓库地址')
  }

  const result = await queueWrite(async () => {
    const { data, etag } = await readJson(skillsFile, emptySkills, true)
    const items = Array.isArray(data.items) ? [...data.items] : []

    let existing = null
    if (id) {
      existing = items.find(item => item.id === id)
      if (!existing) fail('找不到该 Skill，可能已被其他成员删除', 404)
      if (expectedUpdatedAt && existing.updatedAt && existing.updatedAt !== expectedUpdatedAt) {
        fail('该 Skill 刚刚已被其他成员更新，已刷新最新内容，请确认后再保存', 409)
      }
      if ((syncGithub || githubSync) && !rawGithubUrl && snapshotExisting && (existing.githubUrl || '') !== (snapshotExisting.githubUrl || '')) {
        fail('该 Skill 的关联仓库刚刚已被更换，请刷新后再试', 409)
      }
    }

    const rawEffectiveName = inputName
      || (existing && pkg && Object.prototype.hasOwnProperty.call(input || {}, 'name') ? pkg.detectedName : '')
      || existing?.name
      || pkg?.detectedName
      || '未命名 Skill'
    const effectiveName = (skillDisplayName({ name: rawEffectiveName, builtin: Boolean(existing?.builtin) }) || rawEffectiveName).trim()
    const desiredSlug = existing?.slug || pkg?.detectedSlug || toSlug(effectiveName)

    if (!existing) {
      const conflict = items.find(item => {
        const itemCleanName = (skillDisplayName(item) || item.name || '').trim().toLowerCase()
        return item.slug.toLowerCase() === desiredSlug.toLowerCase() ||
          itemCleanName === effectiveName.toLowerCase()
      })
      if (conflict) {
        const cleanConflict = decorateRecord(conflict)
        if (!overwriteExisting) {
          throw Object.assign(
            new Error(`库中已存在同名 Skill「${cleanConflict.name}」，请直接更新该 Skill 或修改名称`),
            { status: 409, code: 'SKILL_EXISTS', existingSkill: summarizeItem(cleanConflict) },
          )
        }
        existing = conflict
      }
    } else {
      const renameCollision = items.find(item =>
        item.id !== existing.id &&
        (skillDisplayName(item) || item.name || '').trim().toLowerCase() === effectiveName.toLowerCase()
      )
      if (renameCollision) {
        const cleanCollision = decorateRecord(renameCollision)
        fail(`库中已存在同名 Skill「${cleanCollision.name}」，请使用其他名称`, 409)
      }
    }

    if (isSingleDocUpload && existing && !pkg?.isSingleFilePatch) {
      pkg = await mergeSingleDocIntoExistingSkill(pkg, existing)
    }

    const targetId = existing?.id || randomUUID()
    const effectiveSlug = existing?.slug || desiredSlug

    let githubUrl = existing?.githubUrl || ''
    let githubCommit = existing?.githubCommit || ''
    let repoSwitchedWithoutNewPkg = false
    if (clearGithub) {
      githubUrl = ''
      githubCommit = ''
    } else if (skipGithubPush || omitGithubOnCreateOverwrite) {
      githubCommit = ''
    } else if (githubSync) {
      githubUrl = githubSync.canonicalUrl || parsedInputGithub?.canonicalUrl || existing?.githubUrl || ''
      githubCommit = githubSync.commit || ''
    } else if (syncGithub && pkg) {
      githubUrl = pkg.githubUrl || parsedInputGithub?.canonicalUrl || githubUrl
      githubCommit = pkg.githubCommit || ''
    } else if (parsedInputGithub) {
      const changedRepo = parsedInputGithub.canonicalUrl !== (existing?.githubUrl || '')
      githubUrl = parsedInputGithub.canonicalUrl
      if (changedRepo || packageToken) githubCommit = ''
      // 无论是从旧仓库 A 直接换绑到 B，还是先解绑清空再绑定到 B（或已有本地包新绑到 B），只要未同时上传/拉取新包，
      // 都必须废止旧包缓存与旧说明文档，防止记录已指向 B 却复用旧 A 的压缩包与旧说明
      if (changedRepo && existing && !packageToken && !syncGithub) {
        repoSwitchedWithoutNewPkg = true
      }
    } else if (packageToken) {
      // 未关联 GitHub 的纯本地包替换时清空旧提交号
      githubCommit = ''
    }

    const effectiveMarkdown = pkg ? pkg.skillMarkdown : (repoSwitchedWithoutNewPkg ? '' : (existing?.skillMarkdown || ''))
    const effectiveFiles = pkg ? pkg.files : (repoSwitchedWithoutNewPkg ? [] : (existing?.files || []))
    const effectiveFileCount = pkg ? pkg.fileCount : (repoSwitchedWithoutNewPkg ? 0 : (existing?.fileCount || effectiveFiles.length || 1))

    let description = existing?.description || ''
    let descriptionSource = existing?.descriptionSource || 'manual'
    if (manualDesc) {
      description = manualDesc
      descriptionSource = 'manual'
    } else if (clientAiDesc) {
      description = clientAiDesc
      descriptionSource = 'ai'
    } else if (!existing || input?.refreshDescription || !existing.description || (hasDescField && !manualDesc && !input?.keepDescription)) {
      if (repoSwitchedWithoutNewPkg && existing?.description && !input?.refreshDescription) {
        description = existing.description
      } else {
        description = synthesizePurposeFromSkillDoc({
          skillMarkdown: effectiveMarkdown,
          files: effectiveFiles,
          fileCount: effectiveFileCount,
          name: effectiveName,
        })
        descriptionSource = 'doc'
      }
    } else if (pkg && existing.descriptionSource === 'builtin') {
      const prevDocDesc = existing.skillMarkdown
        ? synthesizePurposeFromSkillDoc({
            skillMarkdown: existing.skillMarkdown,
            files: existing.files || [],
            fileCount: existing.fileCount || 0,
            name: existing.name,
          })
        : ''
      const nextDocDesc = synthesizePurposeFromSkillDoc({
        skillMarkdown: effectiveMarkdown,
        files: effectiveFiles,
        fileCount: effectiveFileCount,
        name: effectiveName,
      })
      if (nextDocDesc && nextDocDesc !== existing.description && (!prevDocDesc || nextDocDesc !== prevDocDesc)) {
        description = nextDocDesc
        descriptionSource = 'doc'
      }
    }

    const effectiveCategory = normalizeSkillCategory(
      input?.category || existing?.category || pkg?.detectedCategory,
      { name: effectiveName, slug: effectiveSlug, description },
    )

    let finalZipBuffer = null
    let finalPackageSize = repoSwitchedWithoutNewPkg ? 0 : (existing?.packageSize || 0)
    let finalContentHash = repoSwitchedWithoutNewPkg ? '' : (existing?.contentHash || '')

    if (pkg?.zipBuffer) {
      finalContentHash = pkg.contentHash || ''
      if (pkg.entries) {
        finalZipBuffer = wrapEntriesWithSlug(pkg.entries, effectiveSlug)
      } else if (pkg.detectedSlug && pkg.detectedSlug !== effectiveSlug) {
        finalZipBuffer = rewrapZipSlug(pkg.zipBuffer, effectiveSlug)
      } else {
        finalZipBuffer = pkg.zipBuffer
      }
      finalPackageSize = finalZipBuffer.length
    }

    if (existing) {
      const packageChanged = Boolean(
        finalZipBuffer && (
          !existing.contentHash ||
          finalContentHash !== existing.contentHash ||
          !(await hasPackageStored(targetId))
        )
      )
      const metaChanged = (
        effectiveName !== existing.name ||
        effectiveCategory !== normalizeSkillCategory(existing.category, existing) ||
        description !== existing.description ||
        githubUrl !== (existing.githubUrl || '') ||
        githubCommit !== (existing.githubCommit || '')
      )
      if (!packageChanged && !metaChanged) {
        const decorated = sortSkillsByCategory(items.map(decorateRecord))
        return {
          revision: data.revision || 0,
          items: decorated,
          saved: decorateRecord(existing),
          unchanged: true,
          ...(githubSync ? { githubSync } : {}),
        }
      }
    }

    const now = new Date().toISOString()
    const person = { id: actor.id, name: actor.name, username: actor.username }
    const effectiveContentHash = finalZipBuffer
      ? finalContentHash
      : (repoSwitchedWithoutNewPkg ? '' : (finalContentHash || existing?.contentHash || ''))
    const keepLegacySeed = Boolean(
      existing?.legacyVersionHash &&
      !repoSwitchedWithoutNewPkg &&
      effectiveContentHash &&
      effectiveContentHash === (existing.contentHash || '')
    )
    const record = decorateRecord({
      id: targetId,
      name: effectiveName,
      slug: effectiveSlug,
      category: effectiveCategory,
      description,
      descriptionSource,
      builtin: Boolean(existing?.builtin),
      githubUrl,
      githubCommit,
      openPr: githubUrl === existing?.githubUrl ? existing?.openPr : null,
      ...(keepLegacySeed ? { legacyVersionHash: existing.legacyVersionHash } : {}),
      // 内置技能尚未下载完整包时，版本标识默认包含修改时间。单改资料沿用原文件版本。
      ...(!pkg && existing && githubUrl === existing.githubUrl && !clearGithub ? { versionHash: existing.versionHash } : {}),
      contentHash: effectiveContentHash,
      fileCount: effectiveFileCount,
      packageSize: finalPackageSize,
      files: effectiveFiles,
      skillMarkdown: effectiveMarkdown,
      uploadedBy: existing?.uploadedBy || person,
      updatedBy: person,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    })

    // Write package atomically before committing JSON; if JSON write fails on a new skill, clean up the orphan zip
    let backupZip = null
    if (finalZipBuffer && !pushToGithubOnly) {
      if (existing) backupZip = await readPackageBuffer(targetId)
      await writePackageAtomic(targetId, finalZipBuffer)
    }

    try {
      const idx = items.findIndex(item => item.id === targetId)
      if (existing?.githubUrl !== githubUrl) delete data.pullRequests?.[targetId]
      if (idx >= 0) items[idx] = record
      else items.unshift(record)
      data.items = sortSkillsByCategory(items.map(decorateRecord))
      data.revision = (data.revision || 0) + 1
      await writeJson(skillsFile, data, etag)
      if (repoSwitchedWithoutNewPkg && !finalZipBuffer) {
        // 换绑到新仓库且尚未同步新包时，清理旧仓库残留的本地缓存 zip，确保后续下载或同步必定拉取新仓库
        await deletePackageStored(targetId).catch(() => {})
      }
    } catch (err) {
      if (finalZipBuffer && !pushToGithubOnly) {
        if (backupZip) await writePackageAtomic(targetId, backupZip).catch(() => {})
        else await deletePackageStored(targetId).catch(() => {})
      }
      throw err
    }

    return {
      revision: data.revision,
      items: data.items,
      saved: record,
      ...(githubSync ? { githubSync } : {}),
    }
  })

  if (packageToken) {
    await removeStagedPackage(packageToken)
  }
  return result
}

export async function deleteSkill(input, actor) {
  assertSkillAdmin(actor)
  await ensureSkillsInitialized()
  const id = clean(input?.id, 72)
  if (!id) fail('缺少 Skill ID')
  return queueWrite(async () => {
    const { data, etag } = await readJson(skillsFile, emptySkills, true)
    const items = Array.isArray(data.items) ? data.items : []
    const idx = items.findIndex(item => item.id === id)
    if (idx < 0) fail('找不到该 Skill', 404)
    const [removed] = items.splice(idx, 1)
    delete data.pullRequests?.[id]
    if (removed?.builtin) {
      const deleted = new Set(Array.isArray(data.deletedBuiltinIds) ? data.deletedBuiltinIds : [])
      deleted.add(removed.id)
      data.deletedBuiltinIds = [...deleted]
    }
    data.items = sortSkillsByCategory(items.map(decorateRecord))
    data.revision = (data.revision || 0) + 1
    await writeJson(skillsFile, data, etag)
    await deletePackageStored(id)
    return {
      revision: data.revision,
      deletedBuiltinCount: Array.isArray(data.deletedBuiltinIds) ? data.deletedBuiltinIds.length : 0,
      items: data.items,
    }
  })
}

async function ensureCompleteSkillPackage(skill, depth = 0) {
  const hasVerifiedPkg = (!skill.githubUrl || Boolean(skill.contentHash)) && await hasPackageStored(skill.id)
  if (hasVerifiedPkg) return
  if (!skill.githubUrl) {
    fail(`「${skill.name}」尚未缓存完整安装包，请联系管理员上传完整 Skill 包`, 404)
  }
  assertBinaryStorageSupported()
  const expectedUrl = skill.githubUrl
  let pkg
  try {
    pkg = await fetchGithubSkillPackage(expectedUrl)
  } catch (err) {
    fail(err?.message || `暂时无法从 GitHub 拉取「${skill.name}」完整安装包，请检查网络后重试`, err?.status || 502)
  }
  const normalizedZip = wrapEntriesWithSlug(pkg.entries, skill.slug || pkg.detectedSlug)

  let retryTarget = null
  await queueWrite(async () => {
    const { data, etag } = await readJson(skillsFile, emptySkills, true)
    const items = Array.isArray(data.items) ? data.items : []
    const idx = items.findIndex(item => item.id === skill.id)
    if (idx < 0) fail('找不到该 Skill，可能已被删除', 404)
    const current = items[idx]
    const currentHasVerifiedPkg = (!current.githubUrl || Boolean(current.contentHash)) && await hasPackageStored(current.id)
    // 下载期间若该 Skill 已换绑了关联仓库，绝不把旧仓库的 zip 覆盖写入
    if ((current.githubUrl || '') !== expectedUrl) {
      if (!currentHasVerifiedPkg && current.githubUrl && depth < 1) {
        retryTarget = current
      }
      return
    }
    if (currentHasVerifiedPkg) return
    await writePackageAtomic(current.id, normalizedZip)
    items[idx] = decorateRecord({
      ...current,
      githubCommit: pkg.githubCommit || current.githubCommit || '',
      contentHash: pkg.contentHash,
      files: pkg.files,
      fileCount: pkg.fileCount,
      packageSize: normalizedZip.length,
      skillMarkdown: pkg.skillMarkdown || current.skillMarkdown,
    })
    data.items = items
    data.revision = (data.revision || 0) + 1
    await writeJson(skillsFile, data, etag)
  })

  if (retryTarget) {
    await ensureCompleteSkillPackage(retryTarget, depth + 1)
  }
}

function skillAttachment(skill) {
  const rawSlug = (skill.slug || skill.name || 'skill').trim()
  const asciiFallback = rawSlug.replace(/[^a-zA-Z0-9._-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '') || 'skill'
  return `attachment; filename="${asciiFallback}.zip"; filename*=UTF-8''${encodeURIComponent(rawSlug + '.zip')}`
}

export async function sendSkillPackage(response, id, method, githubVersion = undefined) {
  if (githubVersion !== undefined) {
    const { zipBuffer, skill } = await getCompleteSkillPackageBuffer(id, githubVersion)
    response.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Length': zipBuffer.length,
      'Content-Disposition': skillAttachment(skill),
      'X-Skill-Version': skill.contentHash,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    })
    response.end(method === 'HEAD' ? undefined : zipBuffer)
    return
  }
  const cleanId = clean(id, 72)
  if (!/^[a-zA-Z0-9_-]{4,72}$/.test(cleanId)) fail('找不到该 Skill 安装包', 404)
  const data = await ensureSkillsInitialized()
  const skill = (data.items || []).find(item => item.id === cleanId || item.slug === cleanId)
  if (!skill) fail('找不到该 Skill', 404)

  await ensureCompleteSkillPackage(skill)
  const latestData = await ensureSkillsInitialized()
  const activeSkill = (latestData.items || []).find(item => item.id === skill.id) || skill

  const disposition = skillAttachment(activeSkill)

  if (cloud) {
    const headInfo = await ossHead(ossPkgKey(activeSkill.id))
    if (!headInfo) fail('找不到该 Skill 安装包', 404)
    response.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Length': headInfo.size,
      'Content-Disposition': disposition,
      'X-Skill-Version': activeSkill.contentHash || activeSkill.versionHash || '',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    })
    if (method === 'HEAD') {
      response.end()
      return
    }
    const obj = await getObjectStream(ossPkgKey(activeSkill.id))
    if (!obj?.stream) fail('读取安装包失败', 502)
    await pipeline(obj.stream, response)
    return
  }

  const filePath = join(packagesDir(), `${activeSkill.id}.zip`)
  const fileSize = (await stat(filePath)).size
  response.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Length': fileSize,
    'Content-Disposition': disposition,
    'X-Skill-Version': activeSkill.contentHash || activeSkill.versionHash || '',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  if (method === 'HEAD') {
    response.end()
    return
  }
  await pipeline(createReadStream(filePath), response)
}

export async function getCompleteSkillPackageBuffer(idOrSlug, githubVersion = undefined) {
  if (githubVersion !== undefined) {
    const { skill, snapshot } = await readBoundGithubSkill(idOrSlug, githubVersion)
    return {
      zipBuffer: snapshot.zipBuffer,
      skill: decorateRecord({
        ...skill, contentHash: snapshot.contentHash, githubVersion: snapshot.contentHash, teamHash: skill.contentHash || '',
        githubCommit: snapshot.sha.slice(0, 7), fileCount: snapshot.fileCount,
      }),
    }
  }
  const cleanId = clean(idOrSlug, 72)
  if (!cleanId) fail('缺少 Skill ID')
  const data = await ensureSkillsInitialized()
  const skill = (data.items || []).find(item => item.id === cleanId || item.slug === cleanId)
  if (!skill) fail('找不到该 Skill', 404)
  await ensureCompleteSkillPackage(skill)
  const buf = await readPackageBuffer(skill.id)
  if (!buf) fail('读取 Skill 安装包失败', 502)
  const refreshed = (await ensureSkillsInitialized()).items.find(item => item.id === skill.id) || skill
  return { zipBuffer: buf, skill: decorateRecord(refreshed) }
}

export async function getActiveSkillMarkdown(slugOrId) {
  try {
    const data = await ensureSkillsInitialized()
    const hit = (data.items || []).find(item => item.slug === slugOrId || item.id === slugOrId)
    return typeof hit?.skillMarkdown === 'string' ? hit.skillMarkdown : ''
  } catch {
    return ''
  }
}

export async function getActiveSkillEntryText(slugOrId, relPath) {
  const cleanRel = posix.normalize(String(relPath || '').replace(/\\/g, '/')).replace(/^\/+/, '')
  if (!cleanRel || cleanRel.startsWith('../')) return ''
  try {
    const data = await ensureSkillsInitialized()
    const hit = (data.items || []).find(item => item.slug === slugOrId || item.id === slugOrId)
    if (!hit) return ''
    const ver = hit.contentHash || hit.versionHash || hit.updatedAt || '0'
    const cacheKey = `${hit.id}:${ver}:${cleanRel}`
    if (activeDocEntryCache.has(cacheKey)) return activeDocEntryCache.get(cacheKey)

    if (cleanRel.toLowerCase() === 'skill.md' && hit.skillMarkdown) {
      activeDocEntryCache.set(cacheKey, hit.skillMarkdown)
      return hit.skillMarkdown
    }
    if (hit.githubUrl && !hit.contentHash) return ''
    const zipBuf = await readPackageBuffer(hit.id)
    if (!zipBuf) return ''
    const inspected = inspectSkillEntries(parseZipBuffer(zipBuf), '', { requireSkillDoc: false })
    const entry = inspected.entries.find(e => e.path === cleanRel)
    const text = entry ? entry.data.toString('utf8').trim() : ''
    if (activeDocEntryCache.size > 200) activeDocEntryCache.clear()
    activeDocEntryCache.set(cacheKey, text)
    return text
  } catch {
    return ''
  }
}
