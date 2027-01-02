import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isSupportedFeishuHost, projectDocumentTarget, requestFeishu } from './content-sources.mjs'
import { currentTimelineNode, projectStates, timelineRows } from './src/model.js'
import { workflowStatus } from './src/studio-model.js'
import { cloud, fail } from './storage.mjs'

const stageIcons = { 大纲审核: '💡', 脚本审核: '📝', 视频初稿: '🎞️', '发布／发稿': '📦' }
// 只替换标题开头的工作台图标，兼容旧版和带/不带变体选择符的胶片。
const prefix = /^(\s*)(?:⚪|🟡|📅|🟢|🚀|🚫|💡|📝|🎞|📦|✅)\uFE0F?/u

export function projectTitleIcon(project, stages = []) {
  if (project.status === '已取消') return '🚫'
  const own = stages.filter(stage => stage.projectId === project.id)
  if (project.status === '已发布' || workflowStatus(project, own, 'publish') === 'done' ||
      Object.values(project.workflow?.workSnapshots || {}).some(item => item?.published)) return '✅'
  if (project.status === '已完成') return '📦'
  // 与甘特图使用相同的交接、跳过与审片进度，自定义节点不改变四个主阶段。
  const { nodes } = timelineRows([project], own).get(project.id)
  const main = nodes.filter(n => Object.hasOwn(stageIcons, n.stage.kind))
  const current = currentTimelineNode(main)
  if (current) return stageIcons[current.stage.kind]
  return main.length ? '📦' : '💡'
}

export function titleWithIcon(title, emoji) {
  return prefix.test(title) ? title.replace(prefix, '$1' + emoji) : emoji + (title ? ' ' + title : '')
}

const runFile = promisify(execFile)

function documentLink(value) {
  if (typeof value !== 'string' || !URL.canParse(value)) return
  const url = new URL(value)
  const host = process.env.FEISHU_DOC_HOST?.trim().toLowerCase()
  const match = url.pathname.match(/^\/(docx|wiki)\/([A-Za-z0-9_-]{3,128})\/?$/)
  if (!match || url.protocol !== 'https:' || url.username || url.password || url.port ||
      !isSupportedFeishuHost(url.hostname, host) || /(^|\.)doubao\.com$/.test(url.hostname)) return
  return { type: match[1], token: match[2] }
}

async function cli(args) {
  const PATH = [process.env.PATH, process.env.HOME && process.env.HOME + '/.local/bin', '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean).join(':')
  let result
  try {
    const { stdout } = await runFile('lark-cli', args, { timeout: 15000, env: { ...process.env, PATH } })
    result = JSON.parse(stdout)
  } catch (error) {
    if (error.code === 'ENOENT') fail('本机未安装飞书命令行，请联系管理员配置飞书应用', 503)
    if (args[0] === 'whoami') fail('请先登录本机飞书命令行', 403)
    fail('请核对本机飞书登录状态、文档链接和编辑权限后重试', 502)
  }
  if (!result || result.ok === false || (result.code != null && result.code !== 0)) {
    fail('飞书未确认操作，请核对文档链接和编辑权限后重试', 502)
  }
  return result
}

async function localRequest(path, params) {
  const args = ['api', 'GET', '/open-apis' + path, '--as', 'user']
  if (params) args.push('--params', JSON.stringify(params))
  return (await cli(args)).data
}

async function target(link, parsed) {
  const appId = process.env.FEISHU_APP_ID?.trim()
  const secret = process.env.FEISHU_APP_SECRET?.trim()
  // Never retry a rejected application write under the local user's identity.
  if (cloud || appId || secret) {
    if (!appId || !secret) fail('请联系管理员配置团队飞书应用', 503)
    const { token, accessToken } = await projectDocumentTarget(link)
    return {
      token,
      async request(path, params) {
        if (params) path += '?' + new URLSearchParams(params)
        return (await requestFeishu(path, accessToken)).data
      },
      rename: title => requestFeishu('/drive/v1/files/' + parsed.token + '?type=' + parsed.type,
        accessToken, { new_title: title }, 'PATCH'),
    }
  }
  const identity = await cli(['whoami', '--as', 'user'])
  if (!identity.available || identity.identity !== 'user') fail('请先登录本机飞书命令行', 403)
  let { token } = parsed
  if (parsed.type === 'wiki') {
    const node = (await localRequest('/wiki/v2/spaces/get_node', { token }))?.node
    if (node?.obj_type !== 'docx' || typeof node.obj_token !== 'string' || !/^[A-Za-z0-9_-]{3,128}$/.test(node.obj_token)) {
      fail('请使用指向飞书云文档的知识库链接', 422)
    }
    token = node.obj_token
  }
  return { token, request: localRequest,
    rename: title => cli(['drive', '+update-title', '--url', link, '--title', title, '--as', 'user']) }
}

// Only the saved internal project document is a write target. Never use a step link as a fallback.
export async function syncProjectTitle(project, stages = []) {
  const parsed = documentLink(project?.link)
  if (!parsed) fail('请先绑定团队的飞书项目文档或知识库文档', 422)
  if (!projectStates.includes(project.status)) fail('请先确认项目状态', 422)
  const brief = project.workflow?.steps?.brief
  const briefLinks = [project.briefLink, project.dealBriefLink, brief?.link, ...(brief?.links || [])]
  const briefTokens = briefLinks.map(link => documentLink(link)?.token)
  const refuseBrief = () => fail('客户需求文档不能用于同步状态，请单独绑定内部项目文档', 422)
  if (briefTokens.includes(parsed.token)) refuseBrief()
  const { token, request, rename } = await target(project.link, parsed)
  if (briefTokens.includes(token)) refuseBrief()
  for (const link of new Set(briefLinks)) {
    const ref = documentLink(link)
    if (ref?.type !== 'wiki') continue
    const node = (await request('/wiki/v2/spaces/get_node', { token:ref.token }))?.node
    if (!node?.obj_token || node.obj_token === token) refuseBrief()
  }
  const path = '/docx/v1/documents/' + token
  const read = async () => (await request(path))?.document
  const before = await read()
  if (typeof before?.title !== 'string') fail('无法读取飞书文档标题，请核对链接和读取权限', 502)
  const title = titleWithIcon(before.title, projectTitleIcon(project, stages))
  if (title === before.title) return { title, changed: false }
  if (!Number.isSafeInteger(before.revision_id) || before.revision_id < 1) {
    fail('无法确认飞书文档版本，未修改标题，请稍后重试', 502)
  }
  // Drive 改名不接受文档版本参数，写入前再核对一次，避免覆盖同事刚改的标题。
  const latest = await read()
  if (latest?.revision_id !== before.revision_id || latest.title !== before.title) {
    fail('飞书文档已更新，请重新读取后再同步', 409)
  }
  try {
    await rename(title)
  } catch (error) {
    if (error.status === 403) fail('请给工作台飞书应用授予此文档的编辑权限', 403)
    if (error.status === 429) throw error
    fail('飞书未确认标题更新，请查看最新文档并核对编辑权限后重试', 502)
  }
  const after = await read().catch(() => null)
  if (after?.title !== title) fail('未能核实飞书标题，请先查看最新文档再重试', 502)
  return { title, changed: true }
}
