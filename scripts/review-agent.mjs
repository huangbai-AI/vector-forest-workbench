#!/usr/bin/env node
/**
 * 审片中台 Agent 命令行助手（供本机 Codex / Antigravity / Claude Code 直接调用）
 *
 * 用法：
 *   node scripts/review-agent.mjs match <视频路径或文件名> [--project 关键词] [--stage 阶段名]
 *   node scripts/review-agent.mjs upload <视频路径> [--project 关键词] [--stage 阶段名] [--project-id ID] [--stage-id ID]
 *   node scripts/review-agent.mjs comments [--project 关键词 | --stage-id ID --video-id ID] [--open]
 *   node scripts/review-agent.mjs resolve --stage-id ID --video-id ID (--ids id1,id2 | --all) [--reopen]
 *
 * 环境变量：
 *   WORKBENCH_URL      默认 http://127.0.0.1:4173
 *   WORKBENCH_COOKIE   登录会话 Cookie（或提供 WORKBENCH_EMAIL + WORKBENCH_PASSWORD）
 */
import { createHash } from 'node:crypto'
import { open, stat } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'

const origin = (process.env.WORKBENCH_URL || 'http://127.0.0.1:4173').replace(/\/$/, '')
const endpoint = `${origin}/api/workbench`

function parseArgs(argv) {
  const positional = []
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token.startsWith('--')) {
      const key = token.slice(2)
      const next = argv[i + 1]
      if (!next || next.startsWith('--')) {
        flags[key] = true
      } else {
        flags[key] = next
        i++
      }
    } else {
      positional.push(token)
    }
  }
  return { cmd: positional[0] || '', target: positional[1] || '', flags }
}

let sessionCookie = process.env.WORKBENCH_COOKIE || ''

async function ensureAuth() {
  if (sessionCookie) return sessionCookie
  const email = process.env.WORKBENCH_EMAIL || ''
  const password = process.env.WORKBENCH_PASSWORD || ''
  if (!email || !password) return ''
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'account.signIn', input: { email, password } }),
  })
  const payload = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(payload.error || `登录失败 (${res.status})`)
  sessionCookie = res.headers.get('set-cookie')?.split(';')[0] || ''
  return sessionCookie
}

async function callAction(action, input = {}) {
  const cookie = await ensureAuth()
  const headers = {
    'Content-Type': 'application/json',
    ...(cookie ? { Cookie: cookie } : {}),
    ...(process.env.WORKBENCH_TOKEN ? { Authorization: `Bearer ${process.env.WORKBENCH_TOKEN}` } : {}),
  }
  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action, input }),
  })
  const payload = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(payload.error || `接口请求失败 (${res.status})`)
  return payload
}

async function sha256File(absPath) {
  const fh = await open(absPath, 'r')
  const hash = createHash('sha256')
  const buf = Buffer.alloc(1024 * 1024)
  try {
    let pos = 0
    while (true) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos)
      if (!bytesRead) break
      hash.update(buf.subarray(0, bytesRead))
      pos += bytesRead
    }
    return hash.digest('hex')
  } finally {
    await fh.close()
  }
}

async function uploadVideoToStage(stageId, absPath, replaceVideoId) {
  const info = await stat(absPath)
  if (!info.isFile() || info.size <= 0) throw new Error('无效的视频文件')
  const name = basename(absPath)
  const ext = name.split('.').pop().toLowerCase()
  const fileDigest = await sha256File(absPath)
  const begin = await callAction('video.begin', {
    stageId,
    name,
    size: info.size,
    resumable: true,
    fileDigest,
  })
  const cookie = await ensureAuth()
  const fh = await open(absPath, 'r')
  let parts = []
  try {
    if (begin.driver === 'volc-tos' && begin.uploadMode === 'single') {
      const fileBuf = Buffer.alloc(info.size)
      await fh.read(fileBuf, 0, info.size, 0)
      const putRes = await fetch(begin.uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': begin.type },
        body: fileBuf,
      })
      if (!putRes.ok) throw new Error(`对象存储上传失败 (${putRes.status})`)
    } else if (begin.driver === 'volc-tos' && begin.uploadMode === 'multipart') {
      const chunkSize = begin.partSize || 8 * 1024 * 1024
      const existing = new Map((begin.uploadedParts || []).map(p => [p.partNumber, p.etag]))
      for (let pn = 1; pn <= begin.totalParts; pn++) {
        if (existing.has(pn)) {
          parts.push({ partNumber: pn, etag: existing.get(pn) })
          continue
        }
        const start = (pn - 1) * chunkSize
        const len = Math.min(chunkSize, info.size - start)
        const buf = Buffer.alloc(len)
        await fh.read(buf, 0, len, start)
        const putRes = await fetch(begin.partUrls[pn], { method: 'PUT', body: buf })
        if (!putRes.ok) throw new Error(`分片 ${pn} 上传失败 (${putRes.status})`)
        parts.push({ partNumber: pn, etag: putRes.headers.get('etag') || '' })
      }
    } else {
      const chunkSize = begin.partSize || 8 * 1024 * 1024
      let offset = 0
      while (offset < info.size) {
        const len = Math.min(chunkSize, info.size - offset)
        const buf = Buffer.alloc(len)
        await fh.read(buf, 0, len, offset)
        const end = offset + len - 1
        const putRes = await fetch(`${endpoint}?upload=1&resume=1&stage=${encodeURIComponent(stageId)}&video=${encodeURIComponent(begin.id)}&ext=${encodeURIComponent(ext)}`, {
          method: 'PUT',
          headers: {
            'Content-Type': begin.type,
            'Content-Range': `bytes ${offset}-${end}/${info.size}`,
            ...(cookie ? { Cookie: cookie } : {}),
          },
          body: buf,
        })
        if (!putRes.ok) {
          const errBody = await putRes.json().catch(() => ({}))
          throw new Error(errBody.error || `分段上传失败 (${putRes.status})`)
        }
        offset += len
      }
    }
  } finally {
    await fh.close()
  }

  await callAction('video.commit', {
    stageId,
    videoId: begin.id,
    name,
    size: info.size,
    resumable: true,
    ...(begin.uploadId ? { uploadId: begin.uploadId, parts } : {}),
    ...(replaceVideoId ? { replaceVideoId } : {}),
  })
  return { videoId: begin.id, name, size: info.size }
}

async function main() {
  const { cmd, target, flags } = parseArgs(process.argv.slice(2))
  if (cmd === 'match') {
    const abs = target ? resolve(target) : ''
    const res = await callAction('review.matchTarget', {
      fileName: target ? basename(target) : '',
      filePath: abs,
      parentDir: abs ? basename(dirname(abs)) : '',
      projectHint: flags.project || '',
      stageHint: flags.stage || '',
      projectId: flags['project-id'] || '',
      stageId: flags['stage-id'] || '',
    })
    console.log(JSON.stringify(res, null, 2))
    process.exit(res.matched ? 0 : 2)
  }

  if (cmd === 'upload') {
    if (!target) throw new Error('请指定待上传的视频文件路径')
    const abs = resolve(target)
    const matched = await callAction('review.matchTarget', {
      fileName: basename(abs),
      filePath: abs,
      parentDir: basename(dirname(abs)),
      projectHint: flags.project || '',
      stageHint: flags.stage || '',
      projectId: flags['project-id'] || '',
      stageId: flags['stage-id'] || '',
      forceExplicit: Boolean(flags.force),
    })
    if (!matched.matched) {
      console.log(JSON.stringify({ ok: false, ...matched }, null, 2))
      process.exit(2)
    }
    let stageId = matched.stage?.id
    if (!stageId) {
      const ws = await callAction('stage.save', {
        projectId: matched.project.id,
        kind: matched.inferredStageKind || '视频初稿',
        name: matched.inferredStageKind || '视频初稿',
        status: '进行中',
        start: '',
        end: '',
        link: '',
        reviewUrl: '',
      })
      stageId = ws.stages?.filter(s => s.projectId === matched.project.id && s.kind === (matched.inferredStageKind || '视频初稿')).at(-1)?.id
    }
    const stageKind = matched.stage?.kind || matched.inferredStageKind || '视频初稿'
    const uploaded = await uploadVideoToStage(stageId, abs, matched.willReplaceOldest?.id)
    console.log(JSON.stringify({
      ok: true,
      project: matched.project,
      stage: { id: stageId, kind: stageKind },
      nextVersion: matched.nextVersion,
      video: uploaded,
      productionUrl: `${origin}/#studio/${matched.project.id}/${stageKind === '口播粗剪' ? 'aroll' : 'fine'}`,
      syncNote: '视频版本已同步至项目生产进度，仍需自检和提审。',
      reviewUrl: `${origin}/#review/${stageId}/${uploaded.videoId}`,
    }, null, 2))
    return
  }

  if (cmd === 'comments') {
    const res = await callAction('agent.tool', {
      name: 'list_review_comments',
      args: {
        stageId: flags['stage-id'] || '',
        videoId: flags['video-id'] || '',
        projectHint: flags.project || target || '',
        onlyOpen: Boolean(flags.open),
        includeTranscript: Boolean(flags.transcript),
      },
    })
    console.log(JSON.stringify(res.result ?? res, null, 2))
    return
  }

  if (cmd === 'resolve') {
    const resolved = !flags.reopen
    const ids = typeof flags.ids === 'string' ? flags.ids.split(',').map(s => s.trim()).filter(Boolean) : []
    const res = await callAction('agent.tool', {
      name: 'set_review_comment_status',
      args: {
        stageId: flags['stage-id'] || '',
        videoId: flags['video-id'] || '',
        projectHint: flags.project || '',
        commentIds: ids,
        allOpen: Boolean(flags.all),
        resolved,
      },
    })
    console.log(JSON.stringify(res.result ?? res, null, 2))
    return
  }

  console.error('用法: node scripts/review-agent.mjs <match|upload|comments|resolve> ...')
  process.exit(1)
}

main().catch(err => {
  console.error(JSON.stringify({ ok: false, error: err.message }))
  process.exit(1)
})
