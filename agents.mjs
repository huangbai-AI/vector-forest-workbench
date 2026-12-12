import { randomBytes, randomUUID } from 'node:crypto'
import { fail, readJson, writeJson } from './storage.mjs'
import { categories, projectStates, reviewKinds, stageStates, todayDate } from './src/model.js'
import { readTopics, addTopic } from './topics.mjs'
import { readComments, updateComments } from './review.mjs'
import { readProjectDocument } from './content-sources.mjs'
import { checkLocalCli, runAntigravityCli, runCodexCli } from './local-cli.mjs'

const agentsPath = 'agents.json'
const runsPath = 'agent-runs.json'
const scopedTokens = new Map()
let queue = Promise.resolve()

const clean = (value, limit = 200) => typeof value === 'string' ? value.trim().slice(0, limit) : ''
const maskSecret = value => {
  if (!value) return ''
  if (value.length <= 8) return '••••'
  return value.slice(0, 4) + '••••' + value.slice(-4)
}

function defaultAgentFor() {
  return {
    id: 'codex-cli-default',
    name: 'Codex CLI（ChatGPT 会员）',
    provider: 'codex-cli',
    model: 'default',
    baseUrl: '',
    apiKey: '',
    systemPrompt: '你是向量森林视频团队的 Personal Agent。回答简洁务实，专注视频策划、脚本、审片与封面文案。',
    enabled: true,
    createdAt: new Date().toISOString(),
  }
}

export const workbenchToolSpecs = [
  {
    name: 'list_projects',
    description: '获取团队当前的项目、负责人、归属月份、状态及各阶段排期列表。',
    parameters: {
      type: 'object',
      properties: {
        month: { type: 'string', description: '可选，按归属月份筛选，格式 YYYY-MM' },
      },
    },
  },
  {
    name: 'create_project',
    description: '在工作台创建一个新视频项目，并自动生成默认策划/制作/审片/发布阶段。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '项目名称' },
        month: { type: 'string', description: '归属月份，格式 YYYY-MM，默认当前月份' },
        category: { type: 'string', description: '项目类型：AIGC 类、设计类、Coding 类、办公类、其他' },
        note: { type: 'string', description: '项目备注' },
      },
      required: ['name'],
    },
  },
  {
    name: 'update_stage',
    description: '更新某个项目阶段的排期日期或状态（同步反映到甘特图和任务进展）。',
    parameters: {
      type: 'object',
      properties: {
        stageId: { type: 'string', description: '阶段 ID' },
        status: { type: 'string', description: '状态：未开始、进行中、已完成、已停滞' },
        start: { type: 'string', description: '开始日期 YYYY-MM-DD' },
        end: { type: 'string', description: '结束日期 YYYY-MM-DD' },
      },
      required: ['stageId'],
    },
  },
  {
    name: 'list_review_comments',
    description: '读取指定审片阶段和视频版本的修改意见列表。',
    parameters: {
      type: 'object',
      properties: {
        stageId: { type: 'string', description: '审片阶段 ID' },
        videoId: { type: 'string', description: '视频版本 ID' },
      },
      required: ['stageId', 'videoId'],
    },
  },
  {
    name: 'add_review_comment',
    description: '向指定审片视频版本添加一条带时间码的修改意见。',
    parameters: {
      type: 'object',
      properties: {
        stageId: { type: 'string', description: '审片阶段 ID' },
        videoId: { type: 'string', description: '视频版本 ID' },
        time: { type: 'number', description: '视频时间码（秒），例如 12.5' },
        text: { type: 'string', description: '具体的修改意见内容' },
      },
      required: ['stageId', 'videoId', 'text'],
    },
  },
  {
    name: 'list_topics',
    description: '查看选题中台已收集的参考视频与选题列表。',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: '返回条数上限，默认 20' },
      },
    },
  },
  {
    name: 'add_topic',
    description: '将一条视频链接和推荐理由入库到团队选题中台。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '视频链接（http/https）' },
        reason: { type: 'string', description: '推荐理由或拆解要点' },
        category: { type: 'string', description: '分类：参考 或 选题，默认 参考' },
      },
      required: ['url', 'reason'],
    },
  },
  {
    name: 'read_feishu_doc',
    description: '读取团队飞书云文档或知识库文档的正文内容。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '飞书文档链接' },
      },
      required: ['url'],
    },
  },
]

function sanitizeAgent(agent) {
  const envFallback =
    (agent.provider === 'gemini' && Boolean(process.env.GEMINI_API_KEY?.trim())) ||
    (agent.provider === 'openai' && Boolean(process.env.WORKBENCH_AI_API_KEY?.trim()))
  return {
    id: agent.id,
    name: agent.name,
    provider: agent.provider,
    model: agent.model || '',
    baseUrl: agent.baseUrl || '',
    systemPrompt: agent.systemPrompt || '',
    enabled: agent.enabled !== false,
    hasKey: Boolean(agent.apiKey),
    hasEnvKey: envFallback,
    maskedKey: maskSecret(agent.apiKey),
    createdAt: agent.createdAt,
  }
}

async function readUserAgents(actorId, forWrite = false) {
  const loaded = await readJson(agentsPath, () => ({ users: {} }), forWrite)
  const users = loaded.data.users || {}
  if (!users[actorId]) {
    const preset = defaultAgentFor()
    users[actorId] = { defaultId: preset.id, items: [preset] }
  }
  return { ...loaded, data: { users }, bucket: users[actorId] }
}

async function readUserRuns(actorId, forWrite = false) {
  const loaded = await readJson(runsPath, () => ({ users: {} }), forWrite)
  const users = loaded.data.users || {}
  if (!Array.isArray(users[actorId])) users[actorId] = []
  return { ...loaded, data: { users }, items: users[actorId] }
}

let cliStatusCache = { at: 0, value: null }

async function getServerCliAvailability() {
  const now = Date.now()
  if (cliStatusCache.value && now - cliStatusCache.at < 30_000) return cliStatusCache.value
  const [codex, agy] = await Promise.all([
    checkLocalCli('codex-cli').catch(() => ({ installed: false })),
    checkLocalCli('antigravity-cli').catch(() => ({ installed: false })),
  ])
  const value = { 'codex-cli': Boolean(codex.installed), 'antigravity-cli': Boolean(agy.installed) }
  cliStatusCache = { at: now, value }
  return value
}

export async function getAgentState(actor) {
  const [{ bucket }, { items }, serverCli] = await Promise.all([
    readUserAgents(actor.id),
    readUserRuns(actor.id),
    getServerCliAvailability(),
  ])
  return {
    defaultId: bucket.defaultId || bucket.items[0]?.id || '',
    agents: bucket.items.map(sanitizeAgent),
    runs: items.slice(-40),
    tools: workbenchToolSpecs.map(({ name, description }) => ({ name, description })),
    serverCli,
  }
}

export async function saveAgentConfig(actor, input) {
  const run = queue.then(async () => {
    const { data, etag, bucket } = await readUserAgents(actor.id, true)
    const provider = clean(input.provider, 30)
    if (!['codex-cli', 'antigravity-cli', 'gemini-cli', 'gemini', 'openai', 'cloud-agent'].includes(provider)) fail('请选择有效的 Agent 类型')
    const name = clean(input.name, 60)
    if (!name) fail('请填写 Agent 名称')
    const isLocalCli = ['codex-cli', 'antigravity-cli', 'gemini-cli'].includes(provider)
    const baseUrl = isLocalCli ? '' : clean(input.baseUrl, 400)
    if (baseUrl) {
      try {
        const parsed = new URL(baseUrl)
        if (!['https:', 'http:'].includes(parsed.protocol)) throw new Error()
      } catch {
        fail('请填写以 https:// 或 http:// 开头的接口地址')
      }
    } else if (provider === 'cloud-agent') {
      fail('云端 Agent 接入需要填写端点地址（URL）')
    }
    const model = clean(input.model, 120) || (isLocalCli ? 'default' : '')
    if (!isLocalCli && provider !== 'cloud-agent' && !model) fail('请填写模型名称')
    const existing = input.id ? bucket.items.find(item => item.id === input.id) : null
    const incomingKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : ''
    const apiKey = input.clearKey ? '' : (incomingKey || existing?.apiKey || '')
    const record = {
      id: existing?.id || randomUUID(),
      name,
      provider,
      model,
      baseUrl: baseUrl || (provider === 'gemini'
        ? 'https://generativelanguage.googleapis.com/v1beta'
        : provider === 'openai'
          ? 'https://api.openai.com/v1'
          : ''),
      apiKey,
      systemPrompt: clean(input.systemPrompt, 2000),
      enabled: input.enabled !== false,
      createdAt: existing?.createdAt || new Date().toISOString(),
    }
    if (existing) Object.assign(existing, record)
    else bucket.items.push(record)
    if (input.setDefault || !bucket.defaultId) bucket.defaultId = record.id
    await writeJson(agentsPath, data, etag)
    return {
      defaultId: bucket.defaultId,
      agents: bucket.items.map(sanitizeAgent),
    }
  })
  queue = run.catch(() => {})
  return run
}

export async function deleteAgentConfig(actor, id) {
  const run = queue.then(async () => {
    const { data, etag, bucket } = await readUserAgents(actor.id, true)
    const index = bucket.items.findIndex(item => item.id === id)
    if (index < 0) fail('找不到该外接 Agent', 404)
    if (bucket.items.length <= 1) fail('至少保留一个外接 Agent')
    bucket.items.splice(index, 1)
    if (bucket.defaultId === id) bucket.defaultId = bucket.items[0]?.id || ''
    await writeJson(agentsPath, data, etag)
    return { defaultId: bucket.defaultId, agents: bucket.items.map(sanitizeAgent) }
  })
  queue = run.catch(() => {})
  return run
}

export async function setDefaultAgent(actor, id) {
  const run = queue.then(async () => {
    const { data, etag, bucket } = await readUserAgents(actor.id, true)
    if (!bucket.items.some(item => item.id === id)) fail('找不到该外接 Agent', 404)
    bucket.defaultId = id
    await writeJson(agentsPath, data, etag)
    return { defaultId: bucket.defaultId, agents: bucket.items.map(sanitizeAgent) }
  })
  queue = run.catch(() => {})
  return run
}

export async function clearAgentRuns(actor) {
  const run = queue.then(async () => {
    const { data, etag } = await readUserRuns(actor.id, true)
    data.users[actor.id] = []
    await writeJson(runsPath, data, etag)
    return { runs: [] }
  })
  queue = run.catch(() => {})
  return run
}

function issueScopedToken(actor, agentId) {
  const now = Date.now()
  for (const [token, entry] of scopedTokens) {
    if (entry.expiresAt <= now) scopedTokens.delete(token)
  }
  const token = randomBytes(24).toString('base64url')
  scopedTokens.set(token, { actor, agentId, expiresAt: now + 15 * 60 * 1000 })
  return token
}

export function resolveScopedToken(request) {
  const auth = request.headers.authorization || ''
  if (!auth.startsWith('Bearer ')) return null
  const token = auth.slice(7).trim()
  const entry = scopedTokens.get(token)
  if (!entry || entry.expiresAt <= Date.now()) {
    scopedTokens.delete(token)
    return null
  }
  return entry
}

function resolveApiKey(agent) {
  if (agent.apiKey) return agent.apiKey
  if (agent.provider === 'gemini') return process.env.GEMINI_API_KEY?.trim() || ''
  if (agent.provider === 'openai') return process.env.WORKBENCH_AI_API_KEY?.trim() || ''
  return ''
}

async function remoteFetch(url, options = {}) {
  try {
    return await fetch(url, options)
  } catch (error) {
    const detail = error.cause?.code || error.cause?.message || error.message || '网络异常'
    fail(`无法连接云端接口（${detail}），请检查网络或代理设置`, 502)
  }
}

export async function executeWorkbenchTool(name, args = {}, { actor, loadData, mutateData }) {
  if (name === 'list_projects') {
    const { data } = await loadData()
    const month = clean(args.month, 20)
    const projects = data.projects
      .filter(project => !month || project.month === month)
      .map(project => ({
        id: project.id,
        name: project.name,
        month: project.month,
        category: project.category,
        status: project.status,
        owner: data.members.find(m => m.id === project.ownerId)?.name || '待分配',
        start: project.start,
        end: project.end,
        note: project.note,
        stages: data.stages
          .filter(s => s.projectId === project.id)
          .map(s => ({
            id: s.id,
            kind: s.kind,
            status: s.status,
            start: s.start,
            end: s.end,
            videos: (s.videos || []).map((v, i) => ({ id: v.id, version: i + 1, name: v.name })),
          })),
      }))
    return { result: { count: projects.length, projects }, dataChanged: false }
  }

  if (name === 'create_project') {
    const projectName = clean(args.name, 80)
    if (!projectName) fail('缺少项目名称')
    const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(clean(args.month, 10)) ? clean(args.month, 10) : todayDate().slice(0, 7)
    const category = categories.includes(args.category) ? args.category : categories[0]
    const updated = await mutateData({
      action: 'project.save',
      input: {
        name: projectName,
        month,
        category,
        status: projectStates[0],
        ownerId: actor.id,
        start: '',
        end: '',
        platforms: [],
        link: '',
        note: clean(args.note, 2000),
      },
    })
    const created = updated.projects.at(-1)
    return { result: { created: { id: created.id, name: created.name, month: created.month } }, dataChanged: true }
  }

  if (name === 'update_stage') {
    const { data } = await loadData()
    const stage = data.stages.find(item => item.id === args.stageId)
    if (!stage) fail('找不到指定的项目阶段', 404)
    const status = stageStates.includes(args.status) ? args.status : stage.status
    await mutateData({
      action: 'stage.save',
      id: stage.id,
      input: {
        projectId: stage.projectId,
        kind: stage.kind,
        name: stage.name,
        status,
        start: typeof args.start === 'string' ? args.start : stage.start,
        end: typeof args.end === 'string' ? args.end : stage.end,
        startPeriod: stage.startPeriod || 'am',
        endPeriod: stage.endPeriod || 'pm',
        ownerId: stage.ownerId || '',
        link: stage.link || '',
        reviewUrl: stage.reviewUrl || '',
      },
    })
    return { result: { ok: true, stageId: stage.id, kind: stage.kind, status }, dataChanged: true }
  }

  if (name === 'list_review_comments') {
    const { data } = await loadData()
    const comments = await readComments(data, clean(args.stageId, 80), clean(args.videoId, 80))
    return { result: { count: comments.items.length, items: comments.items }, dataChanged: false }
  }

  if (name === 'add_review_comment') {
    const { data } = await loadData()
    const stageId = clean(args.stageId, 80)
    const videoId = clean(args.videoId, 80)
    const current = await readComments(data, stageId, videoId)
    const updated = await updateComments(data, {
      stageId,
      videoId,
      revision: current.revision,
      operation: 'add',
      id: randomUUID(),
      time: Number.isFinite(Number(args.time)) ? Math.max(0, Number(args.time)) : 0,
      text: clean(args.text, 4000),
    }, { ...actor, name: actor.name + '（Agent）' })
    return { result: { ok: true, total: updated.items.length }, dataChanged: true }
  }

  if (name === 'list_topics') {
    const result = await readTopics()
    const limit = Math.min(50, Math.max(1, Number(args.limit) || 20))
    return { result: { total: result.items.length, items: result.items.slice(0, limit) }, dataChanged: false }
  }

  if (name === 'add_topic') {
    const added = await addTopic({
      url: clean(args.url, 2000),
      reason: clean(args.reason, 1000),
      category: args.category === '选题' ? '选题' : '参考',
    }, actor)
    return { result: { ok: true, id: added.item?.id, url: added.item?.url }, dataChanged: true }
  }

  if (name === 'read_feishu_doc') {
    const doc = await readProjectDocument(clean(args.url, 2000))
    return { result: { title: doc.title, text: doc.text.slice(0, 8000) }, dataChanged: false }
  }

  fail('不支持的工具：' + name, 400)
}

function buildSystemInstruction(agent, context, actor) {
  const ctxIds = [
    context?.projectId ? `projectId=${context.projectId}` : '',
    context?.stageId ? `stageId=${context.stageId}` : '',
    context?.videoId ? `videoId=${context.videoId}` : '',
  ].filter(Boolean).join(', ')
  const parts = [
    agent.systemPrompt || '你是向量森林视频团队的云端 Personal Agent，帮助团队管理项目排期、审片批注、选题和脚本。',
    `当前操作成员：${actor.name}（${actor.email}），今天日期：${todayDate()}。`,
    context?.summary ? `当前页面上下文：${context.summary}` : '',
    ctxIds ? `当前页面对象标识（可直接用于工具参数）：${ctxIds}` : '',
    '如果用户的请求涉及查询项目、改排期、写审片意见、添加选题或读飞书文档，请直接调用对应工具，并基于真实工具返回结果回复，不要编造数据。',
  ].filter(Boolean)
  return parts.join('\n')
}

async function runGeminiAgent({ agent, message, history, context, actor, toolRunner }) {
  const apiKey = resolveApiKey(agent)
  if (!apiKey) fail('请先在「外接 Agent」设置中填写 Gemini API Key（或在服务端配置 GEMINI_API_KEY）', 400)
  const base = (agent.baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/$/, '')
  const url = `${base}/models/${encodeURIComponent(agent.model)}:generateContent?key=${encodeURIComponent(apiKey)}`
  const contents = [
    ...history.slice(-8).flatMap(item => [
      { role: 'user', parts: [{ text: item.prompt }] },
      ...(item.reply ? [{ role: 'model', parts: [{ text: item.reply }] }] : []),
    ]),
    { role: 'user', parts: [{ text: message }] },
  ]
  const tools = [{
    functionDeclarations: workbenchToolSpecs.map(spec => ({
      name: spec.name,
      description: spec.description,
      parameters: spec.parameters,
    })),
  }]
  const toolCalls = []
  let dataChanged = false

  for (let step = 0; step < 5; step++) {
    const response = await remoteFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: buildSystemInstruction(agent, context, actor) }] },
        contents,
        tools,
      }),
      signal: AbortSignal.timeout(45000),
    })
    const payload = await response.json().catch(() => ({}))
    if (!response.ok) fail(payload.error?.message || `Gemini 接口返回 ${response.status}`, 502)
    const parts = payload.candidates?.[0]?.content?.parts || []
    const calls = parts.filter(part => part.functionCall)
    if (!calls.length) {
      const reply = parts.map(part => part.text).filter(Boolean).join('\n').trim() || '已完成处理。'
      return { reply, toolCalls, dataChanged }
    }
    contents.push({ role: 'model', parts })
    const responseParts = []
    for (const part of calls) {
      const { name, args } = part.functionCall
      let outcome
      try {
        const exec = await toolRunner(name, args || {})
        if (exec.dataChanged) dataChanged = true
        outcome = exec.result
        toolCalls.push({ name, args: args || {}, ok: true })
      } catch (error) {
        outcome = { error: error.message }
        toolCalls.push({ name, args: args || {}, ok: false, error: error.message })
      }
      responseParts.push({ functionResponse: { name, response: { result: outcome } } })
    }
    contents.push({ role: 'user', parts: responseParts })
  }
  return { reply: '已执行多步中台工具调用。', toolCalls, dataChanged }
}

async function runOpenAIAgent({ agent, message, history, context, actor, toolRunner }) {
  const apiKey = resolveApiKey(agent)
  if (!apiKey) fail('请先在「外接 Agent」设置中填写该接口的 API Key', 400)
  const base = (agent.baseUrl || 'https://api.openai.com/v1').replace(/\/$/, '')
  const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`
  const messages = [
    { role: 'system', content: buildSystemInstruction(agent, context, actor) },
    ...history.slice(-8).flatMap(item => [
      { role: 'user', content: item.prompt },
      ...(item.reply ? [{ role: 'assistant', content: item.reply }] : []),
    ]),
    { role: 'user', content: message },
  ]
  const tools = workbenchToolSpecs.map(spec => ({
    type: 'function',
    function: { name: spec.name, description: spec.description, parameters: spec.parameters },
  }))
  const toolCalls = []
  let dataChanged = false

  for (let step = 0; step < 5; step++) {
    const response = await remoteFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
      body: JSON.stringify({ model: agent.model, messages, tools }),
      signal: AbortSignal.timeout(45000),
    })
    const payload = await response.json().catch(() => ({}))
    if (!response.ok) fail(payload.error?.message || `外接模型接口返回 ${response.status}`, 502)
    const msg = payload.choices?.[0]?.message
    if (!msg) fail('外接模型未返回有效内容', 502)
    if (!msg.tool_calls?.length) {
      return { reply: (msg.content || '').trim() || '已完成处理。', toolCalls, dataChanged }
    }
    messages.push(msg)
    for (const call of msg.tool_calls) {
      const name = call.function?.name
      let parsedArgs = {}
      try { parsedArgs = JSON.parse(call.function?.arguments || '{}') } catch {}
      let outcome
      try {
        const exec = await toolRunner(name, parsedArgs)
        if (exec.dataChanged) dataChanged = true
        outcome = exec.result
        toolCalls.push({ name, args: parsedArgs, ok: true })
      } catch (error) {
        outcome = { error: error.message }
        toolCalls.push({ name, args: parsedArgs, ok: false, error: error.message })
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(outcome) })
    }
  }
  return { reply: '已执行多步中台工具调用。', toolCalls, dataChanged }
}

async function runCloudAgent({ agent, message, history, context, actor, origin }) {
  const token = issueScopedToken(actor, agent.id)
  const response = await remoteFetch(agent.baseUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(agent.apiKey ? { Authorization: 'Bearer ' + agent.apiKey } : {}),
    },
    body: JSON.stringify({
      taskId: randomUUID(),
      actor: { id: actor.id, name: actor.name, email: actor.email },
      agent: { id: agent.id, name: agent.name, model: agent.model },
      message,
      context: context || {},
      history: history.slice(-6).map(({ prompt, reply }) => ({ prompt, reply })),
      callback: {
        origin,
        token,
        toolsSpecUrl: `${origin}/api/workbench?agent_tools=1`,
        toolExecuteUrl: `${origin}/api/workbench`,
      },
    }),
    signal: AbortSignal.timeout(60000),
  })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) fail(payload.error || `云端 Agent 返回 ${response.status}`, 502)
  return {
    reply: String(payload.reply || payload.output || payload.message || '云端 Agent 已接收并处理完成。'),
    toolCalls: Array.isArray(payload.toolCalls) ? payload.toolCalls : [],
    dataChanged: Boolean(payload.dataChanged),
  }
}

async function buildWorkbenchSnapshot(loadData) {
  try {
    const [{ data }, topics] = await Promise.all([loadData(), readTopics()])
    const memberName = id => data.members.find(m => m.id === id)?.name || '待分配'
    const projects = (data.projects || []).slice(0, 20).map(p => ({
      name: p.name, month: p.month, category: p.category, status: p.status, owner: memberName(p.ownerId),
      stages: (data.stages || []).filter(s => s.projectId === p.id).map(s => `${s.kind}:${s.status}(视频${s.videos?.length || 0}版)`),
    }))
    const recentTopics = (topics.items || []).filter(t => !t.deletedAt).slice(0, 20).map(t => ({
      title: t.title, kind: t.kind === 'topic' ? '选题' : '参考视频', platform: t.platform,
      author: t.author, likes: t.likes, url: t.url,
      reasons: (t.recommendations || []).map(r => `${r.author}:${r.reason}`).slice(0, 2),
    }))
    return `\n\n【当前工作台实时数据快照】\n项目列表（共 ${data.projects?.length || 0} 个）：${JSON.stringify(projects)}\n选题中台（共 ${recentTopics.length} 条）：${JSON.stringify(recentTopics)}`
  } catch {
    return ''
  }
}

async function runLocalCliAgent({ agent, message, history, context, actor, loadData }) {
  const snapshot = await buildWorkbenchSnapshot(loadData)
  const system = buildSystemInstruction(agent, context, actor) + snapshot
  const transcript = history.slice(-6).flatMap(item => [
    `用户：${item.prompt}`,
    ...(item.reply ? [`助手：${item.reply}`] : []),
  ])
  const prompt = [...transcript, `用户：${message}`].join('\n\n')
  try {
    const reply = (agent.provider === 'antigravity-cli' || agent.provider === 'gemini-cli')
      ? await runAntigravityCli({ system, prompt, model: agent.model })
      : await runCodexCli({ system, prompt, model: agent.model })
    return { reply, toolCalls: [], dataChanged: false }
  } catch (error) {
    fail(error.message || '本机 CLI 执行失败，请确认已完成登录', 502)
  }
}

export async function testAgentConnection(actor, id) {
  const { bucket } = await readUserAgents(actor.id)
  const agent = bucket.items.find(item => item.id === id)
  if (!agent) fail('找不到该外接 Agent', 404)
  if (['codex-cli', 'antigravity-cli', 'gemini-cli'].includes(agent.provider)) {
    const status = await checkLocalCli(agent.provider)
    const label = agent.provider === 'codex-cli' ? 'codex' : 'agy (Antigravity)'
    if (!status.installed) fail(`本机未找到 ${label} CLI，请先安装`, 503)
    return { ok: true, detail: `本机 ${label} CLI 已就绪（${status.version}）` }
  }
  if (agent.provider === 'gemini') {
    const apiKey = resolveApiKey(agent)
    if (!apiKey) fail('尚未填写 Gemini API Key', 400)
    const base = (agent.baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/$/, '')
    const response = await remoteFetch(`${base}/models/${encodeURIComponent(agent.model)}?key=${encodeURIComponent(apiKey)}`, {
      signal: AbortSignal.timeout(12000),
    })
    const payload = await response.json().catch(() => ({}))
    if (!response.ok) fail(payload.error?.message || `连接失败（${response.status}）`, 502)
    return { ok: true, detail: `已连接 ${payload.displayName || agent.model}` }
  }
  if (agent.provider === 'openai') {
    const apiKey = resolveApiKey(agent)
    if (!apiKey) fail('尚未填写 API Key', 400)
    const base = (agent.baseUrl || 'https://api.openai.com/v1').replace(/\/$/, '')
    const response = await remoteFetch(`${base}/models`, {
      headers: { Authorization: 'Bearer ' + apiKey },
      signal: AbortSignal.timeout(12000),
    })
    const payload = await response.json().catch(() => ({}))
    if (!response.ok) fail(payload.error?.message || `接口返回 ${response.status}，请核对地址与 Key`, 502)
    if (Array.isArray(payload.data) && payload.data.length > 0) {
      const ids = payload.data.map(m => m.id).filter(Boolean)
      if (!ids.includes(agent.model)) {
        const suggestions = ids.filter(id => /^(gpt-6|gpt-5|gpt-4\.1|gpt-4o)/.test(id)).slice(0, 4).join(' / ')
        fail(`Key 连通正常，但模型「${agent.model}」不存在${suggestions ? `，可用例如：${suggestions}` : ''}`, 400)
      }
    }
    return { ok: true, detail: `接口与模型均可用（${agent.model}）` }
  }
  const response = await fetch(agent.baseUrl, {
    method: 'HEAD',
    headers: agent.apiKey ? { Authorization: 'Bearer ' + agent.apiKey } : {},
    signal: AbortSignal.timeout(12000),
  }).catch(() => null)
  if (!response) fail('无法访问该云端 Agent 地址', 502)
  return { ok: true, detail: `端点可达（HTTP ${response.status}）` }
}

export async function chatWithAgent({ actor, input, origin, loadData, mutateData }) {
  const message = clean(input.message, 4000)
  if (!message) fail('请输入要交给 Agent 处理的内容')
  const [{ bucket }, { items: history }] = await Promise.all([
    readUserAgents(actor.id),
    readUserRuns(actor.id),
  ])
  const agent = bucket.items.find(item => item.id === (input.agentId || bucket.defaultId)) || bucket.items[0]
  if (!agent) fail('请先配置一个外接 Agent')
  const toolRunner = (name, args) => executeWorkbenchTool(name, args, { actor, loadData, mutateData })
  let outcome
  if (['codex-cli', 'antigravity-cli', 'gemini-cli'].includes(agent.provider)) {
    outcome = await runLocalCliAgent({ agent, message, history, context: input.context, actor, loadData })
  } else if (agent.provider === 'gemini') {
    outcome = await runGeminiAgent({ agent, message, history, context: input.context, actor, toolRunner })
  } else if (agent.provider === 'openai') {
    outcome = await runOpenAIAgent({ agent, message, history, context: input.context, actor, toolRunner })
  } else {
    outcome = await runCloudAgent({ agent, message, history, context: input.context, actor, origin })
  }
  const record = {
    id: randomUUID(),
    agentId: agent.id,
    agentName: agent.name,
    provider: agent.provider,
    prompt: message,
    contextSummary: clean(input.context?.summary, 200),
    reply: outcome.reply,
    toolCalls: outcome.toolCalls,
    dataChanged: outcome.dataChanged,
    createdAt: new Date().toISOString(),
  }
  const saveRun = queue.then(async () => {
    const { data, etag } = await readUserRuns(actor.id, true)
    data.users[actor.id] = [...(data.users[actor.id] || []), record].slice(-60)
    await writeJson(runsPath, data, etag)
  })
  queue = saveRun.catch(() => {})
  await saveRun
  return record
}

export async function recordLocalAgentRun(actor, input) {
  const prompt = clean(input?.prompt, 4000)
  const reply = clean(input?.reply, 12000)
  if (!prompt || !reply) fail('缺少对话内容')
  const record = {
    id: randomUUID(),
    agentId: clean(input.agentId, 72) || 'local-cli',
    agentName: clean(input.agentName, 60) || '本机 CLI',
    provider: clean(input.provider, 30) || 'codex-cli',
    prompt,
    contextSummary: clean(input.contextSummary, 200),
    reply,
    toolCalls: [],
    dataChanged: false,
    createdAt: new Date().toISOString(),
  }
  const saveRun = queue.then(async () => {
    const { data, etag, items } = await readUserRuns(actor.id, true)
    items.push(record)
    data.users[actor.id] = items.slice(-60)
    await writeJson(runsPath, data, etag)
  })
  queue = saveRun.catch(() => {})
  await saveRun
  return record
}
