// 用同一份操作信息生成提交字段和按钮提示。资料模式不会带上其他页暂存的文件或仓库。
export function skillFileAction({ mode, skill, staged, githubUrl, createRepo = false }) {
  if (mode === 'details') {
    return { input: {}, label: '保存资料', hint: '只保存资料，团队文件和关联仓库保持不变。' }
  }
  const url = githubUrl.trim()
  if (mode === 'github') {
    return {
      input: { githubUrl: url, syncGithub: true },
      label: '同步团队文件',
      hint: url ? `将用 ${url} 中的文件替换团队版本。` : '请填写要同步的仓库地址。',
    }
  }
  const originalUrl = skill?.githubUrl?.trim() || ''
  const clearGithub = Boolean(originalUrl && !url)
  const pushStored = Boolean(skill && !staged?.packageToken && url &&
    (url !== originalUrl || !skill.githubCommit) && (skill.contentHash || skill.fileCount > 0))
  const input = {
    ...(staged?.packageToken ? { packageToken: staged.packageToken } : {}),
    ...(clearGithub ? { clearGithub: true } : {}),
    ...(url ? { githubUrl: url } : {}),
    ...(pushStored ? { pushToGithub: true } : {}),
    ...(url && createRepo ? { createGithubRepo: true } : {}),
  }
  if (staged?.packageToken) {
    const source = staged.label || staged.detectedName || '本地文件'
    return {
      input,
      label: url ? '替换并推送' : clearGithub ? '替换并解除关联' : '替换团队文件',
      hint: `将用「${source}」替换团队版本${url ? '，并推送至 ' + url : clearGithub ? '，同时解除原仓库关联' : ''}。`,
    }
  }
  if (clearGithub) return { input, label: '解除仓库关联', hint: '解除仓库关联，保留现有团队文件。' }
  if (pushStored) return { input, label: '推送现有文件', hint: `将把工作台已有的团队文件推送至 ${url}。` }
  if (url !== originalUrl) return { input, label: '保存仓库关联', hint: `将关联仓库 ${url}。` }
  return { input, label: '替换团队文件', hint: '请先选择要替换团队版本的本地文件。', needsFile: true }
}
