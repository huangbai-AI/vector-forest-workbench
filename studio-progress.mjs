import { cloud, readJson, storagePrefix, writeJson, fail } from './storage.mjs'
import { listCoverHistory, normalizeDocKey } from './cover.mjs'
import { readTopics } from './topics.mjs'
import { readComments } from './review.mjs'
import { latestStageVideo } from './src/studio-model.js'
import { projectWorks, topicReferenced, topicReferenceIds, topicReferences, workKey, workOwner } from './src/studio-links.js'
import { mergeSnapshots, normalizeSnapshot } from './src/analytics-import.js'
import { coverDocumentUrl } from './src/cover-draft.js'

const snapshotPath = () => storagePrefix + 'analytics-snapshot.json'
let snapshotWrites = Promise.resolve()

export async function readSnapshot() {
  const { data } = await readJson(snapshotPath(), () => null)
  if (!data) return null
  const normalized = normalizeSnapshot(data)
  return normalized.kind === 'empty' ? null : normalized
}

export function saveSnapshot(incoming, { mode = 'merge' } = {}) {
  const update = async () => {
    const { data: current, etag } = await readJson(snapshotPath(), () => null, true)
    const prepared = incoming && typeof incoming === 'object' ? { ...incoming, kind: 'backend' } : null
    const parsedIncoming = normalizeSnapshot(prepared)
    if (parsedIncoming.kind === 'empty') {
      fail('未找到可保存的有效账号或作品数据，请检查文件内容', 400)
    }
    const next = mode === 'replace' ? parsedIncoming : mergeSnapshots(current, parsedIncoming)
    await writeJson(snapshotPath(), next, etag)
    return {
      snapshot: next,
      stats: {
        accounts: next.accounts.length,
        contents: next.contents.length,
        daily: next.daily.length,
      },
    }
  }
  if (cloud) return update()
  const op = snapshotWrites.then(update)
  snapshotWrites = op.catch(() => {})
  return op
}

export function studioTopics(project, items) {
  const urls = topicReferences(project)
  const refIds = topicReferenceIds(project)
  return items.filter(item => !item.deletedAt && (
    item.projectIds?.includes(project.id) ||
    refIds.has(item.id) ||
    topicReferenced(urls, item)
  ))
    .map(item => ({
      id: item.id,
      title: item.title,
      url: item.url,
      category: item.category,
      meetingDecision: item.meetingDecision || '',
      linkedByProjectId: Boolean(item.projectIds?.includes(project.id)),
      linkedByRefId: refIds.has(item.id),
      owner: item.owner?.name || item.recommendations?.[0]?.author,
      reason: item.recommendations?.at(-1)?.text,
      count: item.recommendations?.length || 0,
      comments: item.comments?.length || 0,
      likes: item.likes,
    }))
}

function documents(project) {
  return [project.workflow?.steps?.script?.link, project.link].map(coverDocumentUrl).filter(Boolean)
}

export function studioCovers(projects, project, history) {
  const docs = documents(project).filter(url => !projects.some(p => p.id !== project.id && documents(p).includes(url)))
  const keys = new Set([normalizeDocKey('', project.id), ...docs.map(url => normalizeDocKey(url))])
  const items = history.filter(item => item.projectId && item.projectId !== 'general'
    ? item.projectId === project.id : keys.has(item.docKey))
  const images = items.filter(item => item.imageUrl)
  const final = images.filter(item => item.isFinal).sort((a, b) => (b.finalizedAt || b.createdAt).localeCompare(a.finalizedAt || a.createdAt))[0]
  const latest = images[0]
  const saved = project.workflow?.artifacts
  const copies = [project.workflow?.copyDraft, items.find(item => item.post || item.titles?.length)]
    .filter(Boolean).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  const copy = copies[0]
  if (!latest && !copy && !saved) return null
  const image = item => item && ({
    id: item.id, imageUrl: item.imageUrl, title: item.coverTitle, author: item.createdBy?.name,
    createdAt: item.createdAt, finalizedAt: item.finalizedAt,
  })
  return {
    finalWithCopy: Boolean(final && ((final.post && final.titles?.length) || (saved?.post && saved.titles?.length && (!saved.coverImageUrl || saved.coverImageUrl === final.imageUrl)))),
    count: images.length, final: image(final), latest: image(latest),
    copy: copy && { author: copy.createdBy?.name || copy.author, titles: copy.titles, post: copy.post, copies: copy.copies, createdAt: copy.createdAt },
  }
}

function buildWorkSnapshotEntry(item, account, data, snapshotDate) {
  const { id, accountId, title, published, url, views, likes, comments, saves, shares, gained, impressions } = item
  return {
    id, accountId, title, published, ...(url ? { url } : {}),
    views, likes, comments, saves, shares, gained, impressions,
    owner: data.members?.find(member => member.id === (item.ownerId || account?.ownerId))?.name || item.ownerName || account?.ownerName,
    account: account?.name || '',
    platform: account?.platform || '',
    ...(snapshotDate ? { snapshotDate } : {}),
  }
}

export function studioMetrics(data, project, snapshot) {
  const liveMatches = projectWorks(data, snapshot).filter(row => row.owner === project.id)
  const seenKeys = new Set()
  const rows = liveMatches.map(({ item, account, source }) => {
    seenKeys.add(workKey(item))
    const entry = buildWorkSnapshotEntry(item, account, data, snapshot?.date)
    delete entry.snapshotDate
    if (source === 'archived' || item.archivedFromSnapshot) entry.historical = true
    return entry
  })

  // Preserve historical review metrics when an older linked work falls outside a partial snapshot
  if (snapshot?.kind === 'backend' || !snapshot) {
    const backups = project?.workflow?.workSnapshots || {}
    for (const key of project?.workflow?.workKeys || []) {
      if (seenKeys.has(key)) continue
      const saved = backups[key]
      if (saved && saved.id && saved.accountId) {
        seenKeys.add(key)
        rows.push({ ...saved, historical: true })
      }
    }
  }

  return { available: snapshot?.kind === 'backend' || rows.length > 0, date: snapshot?.date, rows }
}

export async function studioProgress(data, project) {
  const stages = data.stages.filter(stage => stage.projectId === project.id)
  const reviews = {}
  const [topics, covers, snapshot] = await Promise.all([readTopics(), listCoverHistory(), readSnapshot()])
  for (const key of ['aroll', 'fine']) {
    const active = latestStageVideo(stages, key)
    if (!active || active.video.archivedAt) continue
    const { items } = await readComments(data, active.stage.id, active.video.id)
    reviews[key] = { id: active.video.id, total: items.length, open: items.filter(item => !item.resolved).length }
  }
  return {
    projectId: project.id,
    reviews,
    topics: studioTopics(project, topics.items),
    cover: studioCovers(data.projects, project, covers),
    metrics: studioMetrics(data, project, snapshot),
  }
}

export function linkWork(data, project, snapshot, input) {
  const rawKey = input?.accountId && input?.contentId ? JSON.stringify([input.accountId, input.contentId]) : ''
  const matches = snapshot?.kind === 'backend'
    ? (snapshot.contents || []).filter(row => row.id === input?.contentId && row.accountId === input?.accountId)
    : []
  const item = matches.at(-1)

  // Allow detaching or rebinding stale work associations even if the work was removed from the latest snapshot
  if ((!item || !item.id || !item.accountId) && rawKey) {
    if (input?.detach) {
      const workflow = project.workflow
      if (workflow?.workKeys?.includes(rawKey) || workflow?.workSnapshots?.[rawKey]) {
        workflow.workKeys = (workflow.workKeys || []).filter(k => k !== rawKey)
        if (workflow.workSnapshots) delete workflow.workSnapshots[rawKey]
        const detached = new Set(workflow.detachedWorkKeys || [])
        detached.add(rawKey)
        workflow.detachedWorkKeys = [...detached]
        return
      }
    } else {
      const prevOwner = (data.projects || []).find(p => p.workflow?.workKeys?.includes(rawKey) || p.workflow?.workSnapshots?.[rawKey])
      if (prevOwner && (prevOwner.id === project.id || input?.rebind)) {
        const savedBackup = prevOwner.workflow?.workSnapshots?.[rawKey]
        if (prevOwner.id !== project.id) {
          prevOwner.workflow.workKeys = (prevOwner.workflow.workKeys || []).filter(k => k !== rawKey)
          if (prevOwner.workflow.workSnapshots) delete prevOwner.workflow.workSnapshots[rawKey]
          const prevDetached = new Set(prevOwner.workflow.detachedWorkKeys || [])
          prevDetached.add(rawKey)
          prevOwner.workflow.detachedWorkKeys = [...prevDetached]
        }
        const workflow = project.workflow ??= { steps: {} }
        workflow.workKeys = [...new Set([...(workflow.workKeys || []), rawKey])]
        if (workflow.detachedWorkKeys?.length) {
          workflow.detachedWorkKeys = workflow.detachedWorkKeys.filter(k => k !== rawKey)
          if (!workflow.detachedWorkKeys.length) delete workflow.detachedWorkKeys
        }
        if (savedBackup) {
          workflow.workSnapshots ??= {}
          workflow.workSnapshots[rawKey] = { ...savedBackup }
        }
        return
      }
    }
  }

  if (!item || !item.id || !item.accountId) fail('未找到这条真实作品数据，请刷新看板', 404)

  const key = workKey(item)
  const allMatches = projectWorks(data, snapshot)
  const currentMatch = allMatches.find(row => workKey(row.item) === key)
  const currentOwner = currentMatch?.owner || workOwner(data.projects, item)

  if (input.detach) {
    const workflow = project.workflow ??= { steps: {} }
    const keys = new Set(workflow.workKeys || [])
    keys.delete(key)
    workflow.workKeys = [...keys]
    if (workflow.workSnapshots) delete workflow.workSnapshots[key]
    // Mark explicitly detached so publish-link or snapshot.projectId auto-matching does not immediately re-attach it
    const stillAutoMatches = item.projectId === project.id || projectWorks(data, snapshot).some(r => workKey(r.item) === key && r.owner === project.id)
    if (stillAutoMatches) {
      const detached = new Set(workflow.detachedWorkKeys || [])
      detached.add(key)
      workflow.detachedWorkKeys = [...detached]
    }
    return
  }

  if ((item.projectId && item.projectId !== project.id && !input.rebind) || (currentOwner && currentOwner !== project.id && !input.rebind)) {
    fail('此作品已关联项目，请核对数据来源', 409)
  }

  // Rebind from previous owner cleanly when requested
  if (currentOwner && currentOwner !== project.id && input.rebind) {
    const previousProject = data.projects.find(p => p.id === currentOwner)
    if (previousProject) {
      const prevWorkflow = previousProject.workflow ??= { steps: {} }
      prevWorkflow.workKeys = (prevWorkflow.workKeys || []).filter(k => k !== key)
      if (prevWorkflow.workSnapshots) delete prevWorkflow.workSnapshots[key]
      const prevDetached = new Set(prevWorkflow.detachedWorkKeys || [])
      prevDetached.add(key)
      prevWorkflow.detachedWorkKeys = [...prevDetached]
    }
  }

  const workflow = project.workflow ??= { steps: {} }
  const keys = new Set(workflow.workKeys || [])
  keys.add(key)
  workflow.workKeys = [...keys]
  if (workflow.detachedWorkKeys?.length) {
    workflow.detachedWorkKeys = workflow.detachedWorkKeys.filter(k => k !== key)
    if (!workflow.detachedWorkKeys.length) delete workflow.detachedWorkKeys
  }
  const account = (snapshot.accounts || []).find(a => a.id === item.accountId)
  workflow.workSnapshots ??= {}
  workflow.workSnapshots[key] = buildWorkSnapshotEntry(item, account, data, snapshot.date)
}
