import { getDb } from './db.mjs'
import { canonicalPostKey } from './src/favorite-rules.js'
import { normalizeTopicTypeTags } from './src/topic-week.js'

// 只重建可以直接定位到作品的站内地址。分享参数、登录凭据和库内文字不传给采集机。
function original(platform, raw) {
  if (!raw || !URL.canParse(raw)) return
  const url = new URL(raw)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) return
  const [site, postId] = canonicalPostKey(raw).split(':')
  if (!postId || site !== platform) return
  const path = url.pathname
  switch (platform) {
    case 'douyin':
      return { postId, url: 'https://www.douyin.com/' + (/\/note\//.test(path) ? 'note/' : 'video/') + postId }
    case 'xiaohongshu':
      return { postId, url: 'https://www.xiaohongshu.com/explore/' + postId }
    case 'bilibili':
      // 多 P 的播放和互动数共用一个稿件编号。
      if (/^BV[A-Za-z0-9]{10}$/.test(postId)) return { postId, url: 'https://www.bilibili.com/video/' + postId }
      break
    case 'youtube':
      return { postId, url: 'https://www.youtube.com/watch?v=' + postId }
    case 'instagram': {
      const kind = path.match(/\/(reels?|p|tv)\/[\w-]+\/?$/i)?.[1]?.toLowerCase()
      if (kind) return { postId, url: 'https://www.instagram.com/' + (kind === 'reels' ? 'reel' : kind) + '/' + postId + '/' }
      break
    }
    case 'x': {
      const user = path.match(/^\/(\w{1,15}|i\/web)\/status\//)?.[1]
      if (user) return { postId, url: 'https://x.com/' + user + '/status/' + postId }
      break
    }
    case 'tiktok': {
      const route = path.match(/^\/(@[\w.-]{1,36}\/(?:video|photo))\/\d+\/?$/)?.[1]
      if (route) return { postId, url: 'https://www.tiktok.com/' + route + '/' + postId }
    }
  }
}

export function matchesLibraryPost(platform, postId, row) {
  return !!postId && row?.postId === postId && original(platform, row.url)?.postId === postId
}

export function libraryPosts(root, platform) {
  const posts = new Map()
  if (!root) return posts
  const rows = getDb(root).prepare(`
    SELECT url, resolved_url, type_tags_json FROM topics_index
    WHERE is_deleted=0 AND library_kind IN ('topic','reference') AND platform=?
    ORDER BY collected_on DESC, updated_at DESC, id
  `)
  for (const row of rows.iterate(platform)) {
    const resolved = original(platform, row.resolved_url)
    const direct = original(platform, row.url)
    if (resolved && direct && resolved.postId !== direct.postId) continue
    const item = resolved || direct
    if (!item) continue
    const post = posts.get(item.postId) || { ...item, categories: [] }
    const tags = normalizeTopicTypeTags(JSON.parse(row.type_tags_json || '[]'))
    if (tags.length) post.categories = [...new Set([...post.categories, ...tags])]
    posts.set(item.postId, post)
  }
  return posts
}
