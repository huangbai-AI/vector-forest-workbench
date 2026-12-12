import { randomUUID } from 'node:crypto'
import { cloud, fail, readJson, storagePrefix, writeJson } from './storage.mjs'
import { extractVideoShare, shanghaiDate, topicWeekEnd, topicWeekStart } from './src/topic-week.js'
import { captureTopicThumbnail, parseTopicMetadata } from './topic-parser.mjs'

const path = storagePrefix + 'topics.json'
const empty = () => ({ revision: 0, items: [] })
const videoPlatformHost = /(xiaohongshu\.com|xhslink\.com|douyin\.com|bilibili\.com|b23\.tv|youtube\.com|youtu\.be|instagram\.com|tiktok\.com|x\.com|twitter\.com)$/i
let writes = Promise.resolve()

const cleanText = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : ''

function runWrite(updater) {
  if (cloud) return updater()
  const operation = writes.then(updater)
  writes = operation.catch(() => {})
  return operation
}

export async function readTopics() {
  return (await readJson(path, empty)).data
}

export function addTopic(input, actor) {
  const recommendation = typeof input.recommendation === 'string' ? input.recommendation.trim() : ''
  if (!recommendation || recommendation.length > 2000) fail('请填写 2000 字以内的推荐理由')
  const rawCategory = input.category === '参考视频' ? '参考' : input.category
  if (!['参考', '选题'].includes(rawCategory)) fail('请选择选题分类')
  const extracted = extractVideoShare(input.url)
  let url
  try { url = new URL(extracted.url || input.url) } catch { fail('请填写完整的视频链接') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 4000) fail('请使用有效的 http 或 https 链接')
  for (const key of [...url.searchParams.keys()]) {
    if (/^utm_|^(fbclid|gclid|share_token)$/.test(key)) url.searchParams.delete(key)
  }
  url.hash = ''
  const title = cleanText(input.title, 300) || extracted.title
  const sourceAuthor = cleanText(input.sourceAuthor, 120) || extracted.sourceAuthor
  const shouldAutoParse = videoPlatformHost.test(url.hostname)

  return runWrite(async () => {
    const { data, etag } = await readJson(path, empty, true)
    const now = new Date().toISOString()
    const collectedOn = shanghaiDate(now)
    const weekStart = topicWeekStart(collectedOn)
    const weekEnd = topicWeekEnd(weekStart)
    const existing = data.items.find(item => item.url === url.href && !item.deletedAt)
    const entry = {
      id: randomUUID(),
      text: recommendation,
      author: actor.name,
      accountId: actor.id,
      username: actor.username,
      createdAt: now,
    }
    let targetId = existing?.id
    if (existing) {
      existing.recommendations.push(entry)
      if (title && !existing.title) existing.title = title
      if (sourceAuthor && !existing.sourceAuthor) existing.sourceAuthor = sourceAuthor
    } else {
      targetId = randomUUID()
      data.items.unshift({
        id: targetId,
        url: url.href,
        category: rawCategory,
        ...(title ? { title } : {}),
        ...(sourceAuthor ? { sourceAuthor } : {}),
        ...(shouldAutoParse ? { parseStatus: 'parsing' } : {}),
        owner: { id: actor.id, name: actor.name },
        collectedOn,
        weekStart,
        weekEnd,
        month: collectedOn.slice(0, 7),
        createdAt: now,
        recommendations: [entry],
        favorites: [],
        comments: [],
      })
    }
    data.revision++
    await writeJson(path, data, etag)
    if (shouldAutoParse && targetId && (!existing || !existing.videoUrl)) {
      void enrichTopic({ id: targetId }).catch(() => {})
    }
    return { ...data, duplicate: Boolean(existing) }
  })
}

export async function enrichTopic(input) {
  const id = cleanText(input?.id, 80)
  if (!id) fail('缺少选题标识')
  const current = (await readJson(path, empty)).data
  const target = current.items.find(row => row.id === id)
  if (!target) fail('找不到这条记录', 404)
  const meta = await parseTopicMetadata(target.url)
  const hasThumb = await captureTopicThumbnail(id, {
    thumbnail: meta.thumbnail || target.thumbnail || '',
    videoUrl: meta.videoUrl || target.videoUrl || '',
  })
  return runWrite(async () => {
    const { data, etag } = await readJson(path, empty, true)
    const item = data.items.find(row => row.id === id)
    if (!item) return data
    if (meta.title && !item.title) item.title = meta.title.slice(0, 300)
    if (meta.sourceAuthor && !item.sourceAuthor) item.sourceAuthor = meta.sourceAuthor.slice(0, 120)
    if (meta.likes !== null && meta.likes !== undefined) item.likes = meta.likes
    if (meta.likesLabel) item.likesLabel = meta.likesLabel
    if (meta.publishedAt) item.publishedAt = meta.publishedAt
    if (meta.duration) item.duration = meta.duration
    if (meta.thumbnail) item.thumbnail = meta.thumbnail
    if (hasThumb) item.hasThumb = true
    if (meta.videoUrl) {
      item.videoUrl = meta.videoUrl
      item.videoUrlFetchedAt = new Date().toISOString()
    }
    if (meta.embedUrl) item.embedUrl = meta.embedUrl
    item.parseStatus = (item.likes != null || item.publishedAt || item.videoUrl || item.embedUrl || hasThumb) ? 'done' : 'partial'
    data.revision++
    await writeJson(path, data, etag)
    return data
  })
}

export function updateTopic(input, actor) {
  const id = cleanText(input.id, 80)
  if (!id) fail('缺少选题标识')
  const rawCategory = input.category === '参考视频' ? '参考' : input.category
  if (rawCategory && !['参考', '选题'].includes(rawCategory)) fail('请选择有效分类')

  return runWrite(async () => {
    const { data, etag } = await readJson(path, empty, true)
    const item = data.items.find(row => row.id === id)
    if (!item) fail('找不到这条记录', 404)
    if (rawCategory) item.category = rawCategory
    if (typeof input.title === 'string') item.title = cleanText(input.title, 300)
    if (typeof input.sourceAuthor === 'string') item.sourceAuthor = cleanText(input.sourceAuthor, 120)
    if (typeof input.recommendation === 'string') {
      const nextText = cleanText(input.recommendation, 2000)
      if (!nextText) fail('推荐理由不能为空')
      const ownRec = item.recommendations.find(rec => rec.accountId === actor.id || rec.author === actor.name)
      if (ownRec) ownRec.text = nextText
      else if (item.recommendations[0]) item.recommendations[0].text = nextText
    }
    data.revision++
    await writeJson(path, data, etag)
    return data
  })
}

export function toggleTopicFavorite(input, actor) {
  const id = cleanText(input.id, 80)
  if (!id) fail('缺少选题标识')
  const memberName = cleanText(input.memberName, 60) || actor.name

  return runWrite(async () => {
    const { data, etag } = await readJson(path, empty, true)
    const item = data.items.find(row => row.id === id && !row.deletedAt)
    if (!item) fail('找不到这条记录', 404)
    const list = Array.isArray(item.favorites) ? item.favorites : []
    const exists = list.includes(memberName)
    item.favorites = exists ? list.filter(name => name !== memberName) : [...list, memberName]
    data.revision++
    await writeJson(path, data, etag)
    return data
  })
}

export function addTopicComment(input, actor) {
  const id = cleanText(input.id, 80)
  const text = cleanText(input.text, 2000)
  if (!id) fail('缺少选题标识')
  if (!text) fail('请输入评论内容')

  return runWrite(async () => {
    const { data, etag } = await readJson(path, empty, true)
    const item = data.items.find(row => row.id === id && !row.deletedAt)
    if (!item) fail('找不到这条记录', 404)
    const comments = Array.isArray(item.comments) ? item.comments : []
    comments.push({
      id: randomUUID(),
      text,
      author: actor.name,
      accountId: actor.id,
      createdAt: new Date().toISOString(),
    })
    item.comments = comments
    data.revision++
    await writeJson(path, data, etag)
    return data
  })
}

export function setTopicDeleted(input, actor) {
  const id = cleanText(input.id, 80)
  if (!id) fail('缺少选题标识')
  const restore = Boolean(input.restore)

  return runWrite(async () => {
    const { data, etag } = await readJson(path, empty, true)
    const item = data.items.find(row => row.id === id)
    if (!item) fail('找不到这条记录', 404)
    const ownerName = item.owner?.name || item.recommendations?.[0]?.author
    const ownerId = item.owner?.id || item.recommendations?.[0]?.accountId
    if (ownerId && ownerId !== actor.id && ownerName !== actor.name) {
      fail('只能删除或恢复自己收录的记录', 403)
    }
    if (restore) delete item.deletedAt
    else item.deletedAt = new Date().toISOString()
    data.revision++
    await writeJson(path, data, etag)
    return data
  })
}
