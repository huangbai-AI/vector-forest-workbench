import { randomUUID } from 'node:crypto'
import { isSuperAdmin } from './accounts.mjs'
import { cloud, fail, readJson, storagePrefix, writeJson } from './storage.mjs'

const path = storagePrefix + 'activity.json'
const empty = () => ({ items: [] })
let writes = Promise.resolve()
const labels = {
  'account.register': '创建账号', 'account.signIn': '登录账号', 'account.signOut': '退出账号',
  'account.createInvite': '生成团队邀请码', 'account.revokeInvite': '作废团队邀请码',
  'account.setAccess': '变更成员访问权限', 'account.updateProfile': '更新个人账号资料',
  'account.saveRole': '配置身份与可见模块', 'account.deleteRole': '删除自定义身份', 'account.assignRole': '调整成员身份',
  'project.save': '保存项目', 'project.delete': '删除项目', 'stage.save': '保存阶段与排期',
  'deals.save': '保存商务合作', 'deals.delete': '删除商务合作', 'deals.promote': '商单立项关联',
  'topic.promote': '选题定题立项',
  'orca.issueReviewToken': '签发审片助手凭证', 'orca.readReview': '读取审片待改批注',
  'orca.proposeComment': '提交待确认批注草稿', 'orca.decideProposal': '确认或取消助手批注',
  'studio.upload': '上传项目附件', 'studio.search': '查找项目选题', 'studio.import': '读入飞书稿件',
  'studio.draft': '黄白写稿', 'studio.sync': '同步稿件到飞书',
  'workflow.work': '关联看板作品', 'workflow.copyDraft': '同步标题和文案候选',
  'workflow.step': '保存项目工作稿', 'workflow.cover': '保存项目封面', 'workflow.sync': '同步项目方案',
  'topics.importFavorites': '同步收藏夹', 'topics.importWeeklyHot': '同步每周高赞',
  'topics.saveWeeklyHotConfig': '更新每周高赞抓取规则',
  'topics.add': '收集选题', 'topics.update': '更新选题', 'topics.favorite': '收藏选题',
  'topics.comment': '评论选题', 'topics.delete': '删除选题', 'topics.enrich': '解析参考视频',
  'topicMeetings.start': '开启选题会记录', 'topicMeetings.claimPresenter': '接管选题会投屏',
  'topicMeetings.focusTopic': '记录选题会当前视频', 'topicMeetings.pauseTopic': '暂停选题会记题',
  'topicMeetings.removeSegment': '移除选题会时间片段', 'topicMeetings.end': '结束选题会记录',
  'topicMeetings.discoverFeishu': '检索飞书会议录制', 'topicMeetings.analyze': '分析飞书会议记录',
  'topicMeetings.cancelAnalysis': '取消会议后台分析',
  'topicMeetings.refreshMedia': '刷新飞书会议视频直链', 'topicMeetings.saveDraft': '编辑选题会纪要草稿',
  'topicMeetings.applyDecisions': '回填选题会结论', 'topicMeetings.delete': '删除选题会记录',
  'video.begin': '开始上传视频', 'video.upload': '上传视频文件', 'video.commit': '保存视频版本', 'video.delete': '删除视频版本',
  'review.self': '完成一轮自审', 'review.submit': '提交全员审片', 'review.final': '提交终审',
  'review.decide': '完成终审', 'review.sync': '同步审核结果', 'review.withdraw': '撤回审核',
  'content.read': '读取项目文档', 'content.assist': 'AI 辅助起草', 'content.package': 'AI 生成标题与文案',
  'cover.generate': '生成封面与文案', 'cover.finalize': '选定最终封面', 'cover.adaptHorizontal': '延展横版封面',
  'comments.add': '提交修改意见', 'comments.edit': '编辑修改意见', 'comments.delete': '删除修改意见',
  'comments.open': '标为待修改', 'comments.resolved': '标为已修改',
  'agent.chat': 'AI 助手对话', 'agent.recordRun': '本机 CLI 对话', 'agent.save': '保存 AI 助手配置',
  'agent.delete': '删除 AI 助手配置', 'agent.setDefault': '切换默认 AI 助手', 'agent.clear': '清空 AI 助手对话',
  'agent.test': '测试 AI 助手连接', 'agent.tool': 'AI 助手调用中台工具', 'agent.decideAction': '确认或取消 AI 排期修改',
  'ops.expense.add': '提交报销', 'ops.expense.status': '更新报销状态', 'ops.expense.delete': '删除报销',
  'ops.attendance.add': '提交加班休假', 'ops.attendance.status': '更新加班休假状态', 'ops.attendance.delete': '删除加班休假',
  'ops.reportJobRun': '上报抓取任务状态', 'ops.acknowledgeErrors': '处理运维报错',
  'ops.enqueueTask': '派发 Mac mini 任务', 'ops.manageQueue': '管理 Mac mini 队列',
  'ops.sendWorkerCommand': '下发 Mac mini 远程控制指令', 'ops.clearQrSnapshot': '销毁远程扫码临时截图',
  'ops.backupDatabase': '手动备份数据库快照', 'ops.cleanupExpiredMedia': '清理到期媒体文件',
  'ops.workerClaim': 'Mac mini 领单执行', 'ops.workerTaskDone': 'Mac mini 完成队列任务',
  'skills.createPR': '提交 Skill PR',
  'skills.package': '上传 Skill 文件', 'skills.save': '上传 Skill', 'skills.update': '更新 Skill', 'skills.delete': '删除 Skill',
  'feedback.add': '提交问题反馈', 'feedback.reply': '回复问题反馈', 'feedback.status': '更新问题反馈状态', 'feedback.delete': '删除问题反馈',
}
const pageNames = { studio: '项目协作', deals: '商务排期', overview: '项目总览', timeline: '排期甘特图', tasks: '任务进展', review: '审片中台', topics: '选题中台', cover: '封面与文案', skills: 'Skill', analytics: '数据看板', expenses: '报销', attendance: '请假加班', feedback: '问题反馈', monitor: '运维监控' }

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
  const admin = isSuperAdmin(actor)
  const mine = !admin || query.get('mine') === '1'
  const records = data.items.filter(item => !mine || item.accountId === actor.id).reverse()
  const items = records.slice(offset, offset + 50)
  if (!admin) {
    // 旧版开放团队管理时记录的操作对象可能包含他人邮箱、邀请码或身份。
    for (const item of items) {
      if (['account.revokeInvite', 'account.setAccess', 'account.assignRole'].includes(item.action)) item.target = ''
    }
  }
  return { items, total: records.length, nextOffset: offset + 50 < records.length ? offset + 50 : null }
}
