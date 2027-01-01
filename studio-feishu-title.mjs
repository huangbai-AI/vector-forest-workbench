import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isSupportedFeishuHost, projectDocumentTarget, requestFeishu } from './content-sources.mjs'
import { cloud, fail } from './storage.mjs'

export const statusEmoji = Object.freeze({
  未排期: '⚪', 暂定: '🟡', 已排期: '📅', 进行中: '🟢', 已完成: '✅', 已发布: '🚀', 已取消: '🚫',
})

const prefix = new RegExp('^(\\s*)(' + Object.values(statusEmoji).join('|') + ')\\uFE0F?', 'u')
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

async function localRequest(path, body, params) {
  const args = ['api', body ? 'PATCH' : 'GET', '/open-apis' + path, '--as', 'user']
  if (params) args.push('--params', JSON.stringify(params))
  if (body) args.push('--data', JSON.stringify(body))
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
      async request(path, body, params) {
        if (params) path += '?' + new URLSearchParams(params)
        return (await requestFeishu(path, accessToken, body, body ? 'PATCH' : 'GET')).data
      },
    }
  }
  const identity = await cli(['whoami', '--as', 'user'])
  if (!identity.available || identity.identity !== 'user') fail('请先登录本机飞书命令行', 403)
  let { token } = parsed
  if (parsed.type === 'wiki') {
    const node = (await localRequest('/wiki/v2/spaces/get_node', null, { token }))?.node
    if (node?.obj_type !== 'docx' || typeof node.obj_token !== 'string' || !/^[A-Za-z0-9_-]{3,128}$/.test(node.obj_token)) {
      fail('请使用指向飞书云文档的知识库链接', 422)
    }
    token = node.obj_token
  }
  return { token, request: localRequest }
}

// Only the saved internal project document is a write target. Never use a step link as a fallback.
export async function syncProjectTitle(project) {
  const parsed = documentLink(project?.link)
  if (!parsed) fail('请先绑定团队的飞书项目文档或知识库文档', 422)
  if (!Object.hasOwn(statusEmoji, project.status)) fail('请先确认项目状态', 422)
  const brief = project.workflow?.steps?.brief
  const briefLinks = [project.briefLink, project.dealBriefLink, brief?.link, ...(brief?.links || [])]
  const briefTokens = briefLinks.map(link => documentLink(link)?.token)
  const refuseBrief = () => fail('客户需求文档不能用于同步状态，请单独绑定内部项目文档', 422)
  if (briefTokens.includes(parsed.token)) refuseBrief()
  const { token, request } = await target(project.link, parsed)
  if (briefTokens.includes(token)) refuseBrief()
  for (const link of new Set(briefLinks)) {
    const ref = documentLink(link)
    if (ref?.type !== 'wiki') continue
    const node = (await request('/wiki/v2/spaces/get_node', null, { token:ref.token }))?.node
    if (!node?.obj_token || node.obj_token === token) refuseBrief()
  }
  const path = '/docx/v1/documents/' + token
  const read = async () => (await request(path))?.document
  const before = await read()
  if (typeof before?.title !== 'string') fail('无法读取飞书文档标题，请核对链接和读取权限', 502)
  const emoji = statusEmoji[project.status]
  const match = before.title.match(prefix)
  if (match?.[2] === emoji) return { title: before.title, changed: false }
  const title = match ? before.title.replace(prefix, '$1' + emoji) : emoji + (before.title ? ' ' + before.title : '')
  if (!Number.isSafeInteger(before.revision_id) || before.revision_id < 1) {
    fail('无法确认飞书文档版本，未修改标题，请稍后重试', 502)
  }
  // Feishu's page block has the same ID as the document. Its text elements are the title only.
  try {
    await request(path + '/blocks/' + token, {
      update_text_elements: { elements: [{ text_run: { content: title } }] },
    }, { document_revision_id: before.revision_id })
  } catch (error) {
    if (error.status === 403) fail('请给工作台飞书应用授予此文档的编辑权限', 403)
    if (error.status === 429) throw error
    fail('飞书未确认标题更新，请查看最新文档并核对编辑权限后重试', 502)
  }
  const after = await read().catch(() => null)
  if (after?.title !== title) fail('未能核实飞书标题，请先查看最新文档再重试', 502)
  return { title, changed: true }
}
