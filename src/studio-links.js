// A snapshot may contain one row per platform for the same work.
export const workKey = item => JSON.stringify([item.accountId, item.id])

export function isWorkDetached(project, key) {
  return Boolean(project?.workflow?.detachedWorkKeys?.includes(key))
}

export function manualWorkOwner(projects, item) {
  const key = workKey(item)
  return (projects || []).find(p => p.workflow?.workKeys?.includes(key))?.id
}

export function workOwner(projects, item) {
  const key = workKey(item)
  const manual = manualWorkOwner(projects, item)
  if (manual) return manual
  if (item?.projectId) {
    const target = (projects || []).find(p => p.id === item.projectId)
    if (!isWorkDetached(target, key)) return item.projectId
  }
  return undefined
}

const TRACKING_PARAMS = /^utm_|^(?:share_token|share_source|share_from|share_medium|share_plat|share_uid|xhsshare|appuid|apptime|from|spm_id_from|vd_source|unique_k|xsec_token|xsec_source|fbclid|gclid|isappinstalled|scene|timestamp|tt_from|u_code|iid|did|app)$/i

export function workUrl(value) {
  if (typeof value !== 'string') return ''
  const extracted = value.trim().match(/https?:\/\/[^\s，。；！？）】"'<>]+/i)?.[0] || value.trim()
  if (!/^https?:\/\//i.test(extracted) || !URL.canParse(extracted)) return ''
  const url = new URL(extracted)
  const host = url.hostname.toLowerCase().replace(/^www\./, '')
  const cleanPath = url.pathname.replace(/\/+$/, '')

  // Normalize Douyin URLs & share links
  if (host === 'douyin.com' || host === 'm.douyin.com' || host === 'iesdouyin.com') {
    const modalId = url.searchParams.get('modal_id')
    if (modalId && /^\d+$/.test(modalId)) return `douyin.com/video/${modalId}`
    const match = cleanPath.match(/\/(?:video|note|share\/video|share\/slides|share\/note)\/(\d+)/)
    if (match) return `douyin.com/video/${match[1]}`
  }
  if (host === 'v.douyin.com') {
    const code = cleanPath.replace(/^\/+/, '').split('/')[0]
    if (code) return `v.douyin.com/${code}`
  }

  // Normalize Xiaohongshu URLs & xhslink short links
  if (host === 'xiaohongshu.com') {
    const match = cleanPath.match(/\/(?:explore|discovery\/item|user\/profile\/[^/]+)\/([0-9a-f]{24})/i)
    if (match) return `xiaohongshu.com/item/${match[1].toLowerCase()}`
  }
  if (host === 'xhslink.com') {
    const code = cleanPath.replace(/^\/+/, '')
    if (code) return `xhslink.com/${code}`
  }

  // Normalize Bilibili URLs & b23.tv short links
  if (host === 'bilibili.com' || host === 'm.bilibili.com' || host === 'b23.tv') {
    const bv = cleanPath.match(/\/(?:video\/)?(BV[0-9A-Za-z]{10})\b/)
    if (bv) return `bilibili.com/video/${bv[1]}`
    const av = cleanPath.match(/\/(?:video\/)?(av\d+)\b/i)
    if (av) return `bilibili.com/video/${av[1].toLowerCase()}`
    if (host === 'b23.tv') {
      const code = cleanPath.replace(/^\/+/, '').split('/')[0]
      if (code) return `b23.tv/${code}`
    }
  }

  for (const key of [...url.searchParams.keys()]) {
    if (TRACKING_PARAMS.test(key)) url.searchParams.delete(key)
  }
  url.searchParams.sort()
  return url.host.toLowerCase() + cleanPath + url.search + (/^#(?:!|\/)/.test(url.hash) ? url.hash : '')
}

function stepUrls(step) {
  const refUrls = Array.isArray(step?.topicRefs) ? step.topicRefs.map(ref => ref?.url).filter(Boolean) : []
  return [step?.link, ...(step?.links || []), ...refUrls, ...(step?.text?.match(/https?:\/\/[^\s，。；！？）】"'<>]+/ig) || [])]
}

export function topicReferenceIds(project) {
  const refs = project?.workflow?.steps?.topic?.topicRefs
  const ids = new Set(Array.isArray(refs) ? refs.map(ref => ref?.id).filter(Boolean) : [])
  if (project?.sourceTopicId) ids.add(project.sourceTopicId)
  return ids
}

export function itemWorkUrls(item) {
  return [...new Set([item?.url, item?.link, item?.shareUrl, item?.shortUrl, item?.resolvedUrl].map(workUrl).filter(Boolean))]
}

export function topicReferences(project) {
  const steps = project?.workflow?.steps
  return new Set([...stepUrls(steps?.topic), ...stepUrls(steps?.collect)].map(workUrl).filter(Boolean))
}

export function topicReferenced(urls, item) {
  return urls.size > 0 && itemWorkUrls(item).some(url => urls.has(url))
}

export function projectPublishLinkMap(data) {
  const links = new Map()
  for (const project of data?.projects || []) {
    const urls = [
      ...stepUrls(project.workflow?.steps?.publish),
      ...(data?.stages || []).filter(s => s.projectId === project.id && s.kind === '发布／发稿').map(s => s.link),
    ]
    for (const url of urls) {
      const key = workUrl(url)
      if (key) links.set(key, links.has(key) && links.get(key) !== project.id ? null : project.id)
    }
  }
  return links
}

export function projectWorks(data, snapshot) {
  if (snapshot?.kind !== 'backend') return []
  const projects = data?.projects || []
  const links = projectPublishLinkMap(data)
  const unique = new Map()
  for (const item of snapshot.contents || []) {
    if (!item?.id || !item?.accountId) continue
    const account = (snapshot.accounts || []).find(a => a.id === item.accountId)
    if (!account) continue
    const key = workKey(item)
    const manual = manualWorkOwner(projects, item)
    let owner = manual
    let source = manual ? 'manual' : ''
    if (!owner && item.projectId) {
      const snapProj = projects.find(p => p.id === item.projectId)
      if (!isWorkDetached(snapProj, key)) {
        owner = item.projectId
        source = 'snapshot'
      }
    }
    if (!owner) {
      for (const candidateUrl of itemWorkUrls(item)) {
        const linkedOwner = links.get(candidateUrl)
        if (linkedOwner) {
          const linkedProj = projects.find(p => p.id === linkedOwner)
          if (!isWorkDetached(linkedProj, key)) {
            owner = linkedOwner
            source = 'link'
            break
          }
        }
      }
    }
    if (owner) unique.set(key, { item, account, owner, source })
  }

  // Hydrate bound historical works from project workSnapshots when removed from the latest snapshot
  for (const project of projects) {
    const backups = project?.workflow?.workSnapshots || {}
    for (const key of project?.workflow?.workKeys || []) {
      if (unique.has(key)) continue
      let parsedAccountId = ''
      let parsedContentId = ''
      try {
        const parsed = JSON.parse(key)
        if (Array.isArray(parsed)) [parsedAccountId, parsedContentId] = parsed
      } catch {}
      const saved = backups[key]
      const accountId = String(saved?.accountId || parsedAccountId || '').trim()
      const id = String(saved?.id || parsedContentId || '').trim()
      if (!accountId || !id) continue
      const liveAccount = (snapshot.accounts || []).find(a => a.id === accountId)
      const account = liveAccount || {
        id: accountId,
        platform: saved?.platform || '',
        name: saved?.account || accountId,
      }
      const archivedItem = {
        id,
        accountId,
        title: saved?.title || `历史关联作品（${id}）`,
        published: saved?.published || '',
        ...(saved?.url ? { url: saved.url } : {}),
        views: saved?.views ?? null,
        impressions: saved?.impressions ?? null,
        likes: saved?.likes ?? null,
        comments: saved?.comments ?? null,
        saves: saved?.saves ?? null,
        shares: saved?.shares ?? null,
        gained: saved?.gained ?? null,
        archivedFromSnapshot: true,
        archivedPlatform: account.platform,
        archivedAccountName: account.name,
        ...(saved?.snapshotDate ? { archivedSnapshotDate: saved.snapshotDate } : {}),
      }
      unique.set(key, { item: archivedItem, account, owner: project.id, source: 'archived' })
    }
  }

  return [...unique.values()]
}
