import { randomUUID } from 'node:crypto'
import { cloud, fail, readJson, storagePrefix, writeJson } from './storage.mjs'

const path = storagePrefix + 'activity.json'
const empty = () => ({ items: [] })
let writes = Promise.resolve()
const labels = {
  'account.register': '创建账号', 'account.signIn': '登录账号', 'account.signOut': '退出账号',
  'project.save': '保存项目', 'stage.save': '保存阶段与排期',
  'workflow.step': '保存项目工作稿', 'workflow.cover': '保存项目封面',
  'topics.add': '收集选题', 'topics.update': '更新选题', 'topics.favorite': '收藏选题',
  'topics.comment': '评论选题', 'topics.delete': '删除选题', 'topics.enrich': '解析参考视频',
  'video.begin': '开始上传视频', 'video.upload': '上传视频文件', 'video.commit': '保存视频版本', 'video.delete': '删除视频版本',
  'review.submit': '提交审核', 'review.decide': '完成审核', 'review.sync': '同步审核结果', 'review.withdraw': '撤回审核',
  'content.read': '读取项目文档', 'content.assist': 'AI 辅助起草', 'content.package': 'AI 生成标题与文案',
  'cover.generate': '生成封面与文案', 'cover.finalize': '选定最终封面', 'cover.adaptHorizontal': '延展横版封面',
  'comments.add': '提交修改意见', 'comments.edit': '编辑修改意见', 'comments.delete': '删除修改意见',
  'comments.open': '标为待修改', 'comments.resolved': '标为已修改',
  'agent.chat': 'Agent 对话', 'agent.recordRun': '本机 CLI 对话', 'agent.save': '保存外接 Agent',
  'agent.delete': '删除外接 Agent', 'agent.setDefault': '切换默认 Agent', 'agent.clear': '清空 Agent 对话',
  'agent.test': '测试 Agent 连接', 'agent.tool': 'Agent 调用中台工具',
  'ops.expense.add': '提交报销', 'ops.expense.status': '更新报销状态', 'ops.expense.delete': '删除报销',
  'ops.attendance.add': '提交加班休假', 'ops.attendance.status': '更新加班休假状态', 'ops.attendance.delete': '删除加班休假',
  'skills.package': '上传 Skill 文件', 'skills.save': '上传 Skill', 'skills.update': '更新 Skill', 'skills.delete': '删除 Skill',
}
const pageNames = { studio: '项目协作', overview: '项目总览', timeline: '排期甘特图', tasks: '任务进展', review: '审片中台', topics: '选题中台', cover: '封面与文案', skills: 'Skill', analytics: '数据看板', expenses: '报销', attendance: '请假加班' }

export function recordActivity(actor, action, target = '') {
  const pageLabel = pageNames[target.split('/')[0]]
  const entry = { id: randomUUID(), accountId: actor.id, username: actor.username, name: actor.name,
    action, label: labels[action] || (pageLabel ? '访问' + pageLabel : action || '操作'), target: action === 'activity.visit' ? '' : target.slice(0, 250), createdAt: new Date().toISOString() }
  const update = async () => {
    const { data, etag } = await readJson(path, empty, true)
    data.items.push(entry)
    await writeJson(path, data, etag)
  }
  if (cloud) return update()
  const result = writes.then(update)
  writes = result.catch(() => {})
  return result
}

export function visitTarget(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_~/-]{1,220}$/.test(value) || !Object.hasOwn(pageNames, value.split('/')[0])) fail('页面地址无效')
  return value
}

export async function readActivity(query, actor) {
  const offset = Number(query.get('offset') || 0)
  if (!Number.isSafeInteger(offset) || offset < 0) fail('记录页码无效')
  const { data } = await readJson(path, empty)
  const items = data.items.filter(item => query.get('mine') !== '1' || item.accountId === actor.id).reverse()
  return { items: items.slice(offset, offset + 50), total: items.length, nextOffset: offset + 50 < items.length ? offset + 50 : null }
}
