import { TOPIC_TYPE_TAGS } from './topic-week.js'

// 仅最近采集使用。历史周榜和选题库仍使用原有六类。
export const MONITOR_CATEGORIES = [...TOPIC_TYPE_TAGS, 'AI资讯']

export const networks = {
  douyin: '抖音',
  xiaohongshu: '小红书',
  bilibili: 'B站',
  instagram: 'Instagram',
  x: 'X',
  tiktok: 'TikTok',
  youtube: 'YouTube',
}
export const sourceNames = {
  closing: '授权日终记录',
  search: '关键词搜索',
  profile: '作者主页',
  library: '选题库原作',
}
export const intervals = [1, 3, 6, 12, 24]
export const defaultMinLikes = 500
export const sourcesFor = () => ['search', 'profile', 'library']
