import { projectOwnerIds } from './model.js'
import { isUserSuperAdmin } from './modules.js'

// 旧版本可能没有上传账号。开始自审后，固定为实际自审人。
export function reviewAuthorId(video, stage, project) {
  return video.review?.submittedBy?.id || video.selfReviews?.[0]?.by?.id ||
    video.uploadedBy?.id || stage?.ownerId || projectOwnerIds(project)[0] || ''
}

export function isFinalReviewer(user) {
  return Boolean(user?.id && isUserSuperAdmin(user))
}
