// 用同一份操作信息生成提交字段和按钮提示。资料模式不会带上其他页暂存的文件或仓库。
export function defaultGithubRepoUrl({ detectedSlug = '', detectedName = '', items = [], owner = '' } = {}) {
  const cleanSlug = String(detectedSlug || '').trim()
  const cleanName = String(detectedName || '').trim().toLowerCase()
  if (cleanSlug || cleanName) {
    const existingMatch = (Array.isArray(items) ? items : []).find(s =>
      (cleanSlug && String(s?.slug || '').toLowerCase() === cleanSlug.toLowerCase()) ||
      (cleanName && String(s?.name || '').trim().toLowerCase() === cleanName)
    )
    if (existingMatch?.githubUrl) return String(existingMatch.githubUrl).trim()
  }
  if (!cleanSlug) return ''
  const cleanOwner = String(owner || '').trim() || 'huangbai-AI'
  return `https://github.com/${cleanOwner}/${cleanSlug}`
}

// 换文件或移除文件时强制清空上一次残留的旧 GitHub 仓库地址，并在选入新包后按新包重新匹配默认仓库地址。
export function nextUploadGithubDraftOnFileChange({
  modalKind = 'create',
  skill = null,
  nextStage = null,
  items = [],
  owner = '',
  prevGithubUrl = '',
  prevGithubTouched = false,
} = {}) {
  if (modalKind !== 'update') {
    if (!nextStage) {
      return { githubUrl: '', githubTouched: false }
    }
    const autoUrl = defaultGithubRepoUrl({
      detectedSlug: nextStage.detectedSlug,
      detectedName: nextStage.detectedName,
      items,
      owner,
    })
    return { githubUrl: autoUrl, githubTouched: false }
  }

  // 编辑已有技能：若用户已主动清空仓库选择仅存工作台则保持为空，否则重置回当前被编辑技能绑定的仓库（清除临时残留地址）
  if (prevGithubTouched && !String(prevGithubUrl || '').trim()) {
    return { githubUrl: '', githubTouched: true }
  }
  return {
    githubUrl: String(skill?.githubUrl || '').trim(),
    githubTouched: false,
  }
}

// 重名直接更新时严格保留本次表单填写的 GitHub 地址（包括清空仅存工作台或填了新仓库地址），默认保留已有 Skill 原分类（除非用户明确修改分类）。
export function resolveOverwriteSubmitDraft({
  githubInput = '',
  categoryInput = 'general',
  categoryTouched = false,
  targetSkill = null,
} = {}) {
  const githubUrl = String(githubInput || '').trim()
  const previousGithubUrl = String(targetSkill?.githubUrl || '').trim()
  const category = categoryTouched
    ? (categoryInput || targetSkill?.category || 'general')
    : (targetSkill?.category || categoryInput || 'general')
  return {
    githubUrl,
    previousGithubUrl,
    repoChanged: Boolean(previousGithubUrl !== githubUrl),
    category,
  }
}

function normalizeComparableSlug(raw = '') {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/\.(git|zip|skill|md)$/i, '')
    .replace(/^tp-codex-/, '')
    .replace(/-(skill|public)$/i, '')
    .replace(/^[-_./]+|[-_./]+$/g, '')
}

export function extractGithubRepoTargetName(rawUrl = '') {
  const text = String(rawUrl || '').trim()
  if (!text) return ''
  const sshMatch = /^git@github\.com:[A-Za-z0-9_.-]+\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(text)
  if (sshMatch) return sshMatch[1]
  try {
    const u = new URL(text)
    const parts = u.pathname.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean).map(p => {
      try { return decodeURIComponent(p) } catch { return p }
    })
    if (parts.length < 2) return ''
    if (parts.length >= 5 && (parts[2] === 'tree' || parts[2] === 'blob')) {
      const tail = parts[parts.length - 1]
      if (/^skill\.md$/i.test(tail) && parts.length >= 6) return parts[parts.length - 2]
      if (!/^skill\.md$/i.test(tail)) return tail
    }
    return parts[1].replace(/\.git$/i, '')
  } catch {
    return ''
  }
}

export function checkGithubRepoMismatch({ staged = null, targetSkill = null, githubUrl = '' } = {}) {
  const repoTarget = extractGithubRepoTargetName(githubUrl)
  const normRepo = normalizeComparableSlug(repoTarget)
  if (!normRepo) return { mismatch: false, packageName: '', repoTarget: '' }

  const rawLabelBase = String(staged?.label || '').trim().replace(/\.(zip|skill|md)$/i, '').trim()
  const nonGenericLabel = rawLabelBase && !/^(skill|readme|index|custom-skill)$/i.test(rawLabelBase) ? rawLabelBase : ''
  const candidatePkg = String(staged?.detectedSlug || nonGenericLabel || targetSkill?.slug || '').trim()
  const normPkg = normalizeComparableSlug(candidatePkg)
  if (!normPkg || normPkg === 'custom-skill') {
    return { mismatch: false, packageName: candidatePkg, repoTarget }
  }

  if (normPkg === normRepo) {
    return { mismatch: false, packageName: candidatePkg, repoTarget }
  }

  // 编辑已有技能并上传单文件中文标题 SKILL.md 时：若文档标题与目标技能一致且目标仓库正是该技能的 slug，不误判为选错包
  if (targetSkill && staged?.singleFileUpload) {
    const normTargetSlug = normalizeComparableSlug(targetSkill.slug || '')
    const stagedTitle = String(staged.detectedName || '').trim().toLowerCase()
    const targetTitle = String(targetSkill.name || '').trim().toLowerCase()
    if (normTargetSlug && normTargetSlug === normRepo && stagedTitle && stagedTitle === targetTitle) {
      return { mismatch: false, packageName: targetSkill.slug, repoTarget }
    }
  }

  return {
    mismatch: true,
    packageName: nonGenericLabel || candidatePkg,
    repoTarget,
  }
}

export function skillFileAction({ mode, skill, staged, githubUrl, createRepo = false }) {
  if (mode === 'details') {
    return { input: {}, label: '保存资料', hint: '只保存资料，团队文件和关联仓库保持不变。' }
  }
  const url = String(githubUrl || '').trim()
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
  const isSingleDocPatch = Boolean(skill && staged?.packageToken && staged?.singleFileUpload)
  const input = {
    ...(staged?.packageToken ? { packageToken: staged.packageToken } : {}),
    ...(clearGithub ? { clearGithub: true } : {}),
    ...(url ? { githubUrl: url } : {}),
    ...(pushStored ? { pushToGithub: true } : {}),
    ...(url && createRepo ? { createGithubRepo: true } : {}),
  }
  if (staged?.packageToken) {
    const source = staged.label || staged.detectedName || '本地文件'
    if (isSingleDocPatch) {
      return {
        input,
        label: url ? '替换并推送' : clearGithub ? '替换并解除关联' : '替换团队文件',
        hint: `将仅用「${source}」更新 SKILL.md 说明，完整保留包内其余原有脚本与资源${url ? '，并同步更新至 ' + url : clearGithub ? '，同时解除原仓库关联' : ''}。`,
      }
    }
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
