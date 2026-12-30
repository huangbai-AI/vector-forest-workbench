const types = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  mp4: 'video/mp4', mov: 'video/quicktime', m4v: 'video/x-m4v', webm: 'video/webm',
}

export const reviewAttachmentAccept = Object.keys(types).map(ext => '.' + ext).join(',')
export const reviewAttachmentLimit = 64 * 1024 * 1024

export function reviewAttachmentType(file) {
  const ext = file.name.split('.').pop().toLowerCase()
  if (Object.hasOwn(types, ext)) return types[ext]
  // 部分剪贴板只提供 MIME 和默认文件名。
  if (!file.name.includes('.') && Object.values(types).includes(file.type)) return file.type
  return ''
}

export function reviewAttachmentError(files) {
  if (files.length > 6) return '每条批注最多添加 6 个附件'
  if (files.some(file => !file.size)) return '不能添加空文件'
  if (files.some(file => !reviewAttachmentType(file))) {
    return '请选择 JPG、PNG、GIF、WebP 图片或 MP4、MOV、M4V、WebM 视频'
  }
  if (files.reduce((total, file) => total + file.size, 0) > reviewAttachmentLimit) {
    return '每条批注的附件合计不能超过 64 MB'
  }
  return ''
}

export function reviewCommentText(item) {
  if (!item.attachments?.length) return item.text
  const names = item.attachments.map(file => file.name).join('、')
  return [item.text, '附件：' + names].filter(Boolean).join('\n')
}
