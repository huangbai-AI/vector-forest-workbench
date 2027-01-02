import { compareSkillWithLocal, getLocalSkillsSnapshot, syncSkillToLocal } from './local-skills-bridge.js'

export const preferenceKey = userId => 'vf.skillAutoSync.v1.' + userId
export function autoSyncEnabled(userId) {
  try { return Boolean(userId) && window.localStorage.getItem(preferenceKey(userId)) === '1' }
  catch { return false }
}

// GitHub 可能领先于工作台的管理版本。关掉开关后也不能把刚装好的包当成旧版。
function pinKey(skill) { return 'vf.skillGitHubInstall.v1.' + skill.id }
function installedSource(skill) {
  try { return JSON.parse(window.localStorage.getItem(pinKey(skill))) }
  catch { return null }
}
function matchesBinding(item, source) {
  return source && source.id === item.id && source.githubUrl === item.githubUrl &&
    source.teamHash === (item.contentHash || '') && Boolean(source.contentHash)
}
export function withGithubSource(item, source) {
  if (!matchesBinding(item, source)) return item
  const { contentHash, fileCount, githubCommit } = source
  const same = contentHash === item.contentHash
  return {
    ...item, contentHash, versionHash: contentHash, githubVersion: contentHash, githubCommit,
    fileCount, ...(!same && { skillMarkdown: undefined, files: undefined, packageSize: undefined }),
  }
}

export function syncView(items, enabled, progress, snapshot) {
  return items.map(item => {
    if (!item.githubUrl || !snapshot.supported) return item
    if (!enabled) {
      const source = installedSource(item)
      const local = snapshot.skills?.[item.slug]
      if (local && source && (local.contentHash === source.contentHash || local.syncedHash === source.contentHash)) {
        return withGithubSource(item, source)
      }
      return item
    }
    const source = progress.sources?.[item.id]
    if (matchesBinding(item, source)) return withGithubSource(item, source)
    return { ...item, githubPending: true }
  })
}

async function resolveSource(item, signal) {
  const res = await fetch('/api/workbench?skillGithubVersion=' + encodeURIComponent(item.id), { signal, cache: 'no-store' })
  if (!res.ok) throw new Error('暂时无法检查 GitHub')
  const source = await res.json()
  if (!matchesBinding(item, source)) throw new Error('仓库关联已改变')
  return source
}

export async function runAutoSync(items, signal, publish) {
  const sources = {}
  const failures = []
  let count = 0
  const queue = items.values()
  let writing = Promise.resolve()
  // 限制并行读取仓库的数量，安装时逐个重新核对本机内容。
  async function check() {
    for (const item of queue) {
      if (signal.aborted) return
      try {
        const source = item.githubUrl ? await resolveSource(item, signal) : null
        if (signal.aborted) return
        if (source) sources[item.id] = source
        const skill = withGithubSource(item, source)
        writing = writing.then(async () => {
          if (signal.aborted) return
          const info = compareSkillWithLocal(skill, getLocalSkillsSnapshot())
          if (info.needsSync) {
            publish({ running: true, current: skill.slug, sources: { ...sources } })
            await syncSkillToLocal(skill, { signal })
            count++
          }
          if (source && (info.needsSync || info.status === 'synced')) {
            try {
              if (source.contentHash !== source.teamHash) window.localStorage.setItem(pinKey(item), JSON.stringify(source))
              else window.localStorage.removeItem(pinKey(item))
            } catch {}
          }
        }).catch(() => { if (!signal.aborted) failures.push(item.name) })
        await writing
      } catch {
        if (!signal.aborted) failures.push(item.name)
      }
    }
  }
  await Promise.all([check(), check(), check()])
  if (!signal.aborted) publish({ running: false, sources, failures, count })
}
