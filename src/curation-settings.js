export const DEFAULT_HUANGBAI_PROFILE_PROMPT = [
  '【账号定位】',
  '我是黄白，一个很会玩 AI 的设计师。面向对 AI 工具、设计与视觉创作、效率玩法感兴趣的普通创作者、设计师和 AI 玩家，做“前 3 秒一眼看懂惊艳成果、看完就能照做”的实操教程与高完成度案例。',
  '注意：我们最终产出以教程为主，但参考视频本身不一定非得是教程——只要它是一个非常出色的作品案例（case），适合拿来做我们视频的开头钩子、惊艳效果演示或创意改编参考，同样高度适合入选。',
  '',
  '【6 大类内容范围与默认偏好（具体生效权重、比例与门槛以结构化配置为准）】',
  '- 默认高权重（核心主菜）：AIGC教程、VibeCoding教程。包括 AI 视频/生图/3D/配音音效/角色一致/实拍转电影感与超现实/短剧与定格动画等新模型实战与惊艳案例，以及用 AI 写互动网页、小游戏、3D 视差网站、实用桌面或手机自动化小工具等直观可见的成品与交互。',
  '- 默认中权重：设计教程、AI办公教程、AI内容。包括普通照片变高级海报、配色与印刷质感、高点击封面、动效包装、Blender 与 AI 3D 结合；把真实工作或生活痛点变成自动化工作流或可复用技能；以及有强视觉反差、强情绪张力的 AI 创意短片和重磅新品实测。',
  '- 其他灵感（默认严格控量、仅选最优秀的）：挑最顶尖、视觉冲击力极强或创意巧思拉满的作品，用来作为我们教程的开头钩子或改编案例。',
  '',
  '【优先入选标准】',
  '- 教程与案例转化度高：既欢迎可直接拆成 3 步左右实操的教程，也欢迎本身不是教程、但效果极其炸裂、可直接拿来当黄白视频开头或示范 case 的好作品。',
  '- 结果可视化强：前 3 秒一眼看懂亮点，画面干净有审美、前后对比明显、有巧思或“邪修”捷径。',
  '- 有新意与时效：优先新工具、新玩法、反直觉创意与高完成度作品。',
].join('\n')

export const CURATION_CATEGORY_KEYS = ['AIGC教程', 'VibeCoding教程', '设计教程', 'AI办公教程', 'AI内容', '其他灵感']

export const DEFAULT_CATEGORY_WEIGHTS = {
  AIGC教程: 'high',
  VibeCoding教程: 'high',
  设计教程: 'medium',
  AI办公教程: 'medium',
  AI内容: 'medium',
  其他灵感: 'low',
}

export const DEFAULT_AI_CURATION = {
  enabled: true,
  model: 'gemini-3.1-pro-preview',
  profilePrompt: DEFAULT_HUANGBAI_PROFILE_PROMPT,
  keepPerRun: 10,
  hotSlots: 7,
  darkHorseSlots: 3,
  maxOtherInspiration: 2,
  otherInspirationMaxPercent: 20,
  otherInspirationMinScore: 4,
  minMatchScore: 3,
  categoryWeights: { ...DEFAULT_CATEGORY_WEIGHTS },
  skipFeedKeywordFilter: true,
  linkActiveDeals: true,
  dealWindowDays: 30,
}

export const AI_MODEL_PRESETS = [
  { value: 'gemini-3.1-pro-preview', label: 'Neon / Gemini 3.1 Pro', hint: '推荐深度精筛，综合看片与案例转化判断更稳' },
  { value: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', hint: '高速均衡，适合高频大批量筛选' },
  { value: 'gemini-3.1-flash-lite-preview', label: 'Gemini 3.1 Flash Lite', hint: '极速轻量，成本最低' },
]

export function formatAiModelLabel(model) {
  const m = String(model || '').trim()
  if (!m) return 'Neon / Gemini 3.1 Pro'
  const lower = m.toLowerCase()
  if (lower === 'gemini-3.1-pro-preview' || lower.includes('neon')) return 'Neon / Gemini 3.1 Pro'
  if (lower === 'gemini-2.5-flash') return 'Gemini 2.5 Flash'
  if (lower === 'gemini-3.1-flash-lite-preview') return 'Gemini 3.1 Flash Lite'
  return m
}

export function normalizeAiCurationObj(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const num = (v, min, max, fb) => {
    const n = Number(v)
    return Number.isFinite(n) && n >= min && n <= max ? Math.floor(n) : fb
  }
  const inWeights = src.categoryWeights && typeof src.categoryWeights === 'object' ? src.categoryWeights : {}
  const categoryWeights = {}
  for (const key of CURATION_CATEGORY_KEYS) {
    const lv = typeof inWeights[key] === 'string' ? inWeights[key].trim().toLowerCase() : ''
    categoryWeights[key] = ['high', 'medium', 'low'].includes(lv) ? lv : DEFAULT_CATEGORY_WEIGHTS[key]
  }
  return {
    enabled: src.enabled !== undefined ? Boolean(src.enabled) : DEFAULT_AI_CURATION.enabled,
    model: typeof src.model === 'string' && src.model.trim() ? src.model.trim().slice(0, 80) : DEFAULT_AI_CURATION.model,
    profilePrompt: typeof src.profilePrompt === 'string' && src.profilePrompt.trim()
      ? src.profilePrompt.replace(/\r\n/g, '\n').trim().slice(0, 6000)
      : DEFAULT_HUANGBAI_PROFILE_PROMPT,
    keepPerRun: num(src.keepPerRun, 1, 50, DEFAULT_AI_CURATION.keepPerRun),
    hotSlots: num(src.hotSlots, 0, 50, DEFAULT_AI_CURATION.hotSlots),
    darkHorseSlots: num(src.darkHorseSlots, 0, 50, DEFAULT_AI_CURATION.darkHorseSlots),
    maxOtherInspiration: num(src.maxOtherInspiration, 0, 50, DEFAULT_AI_CURATION.maxOtherInspiration),
    otherInspirationMaxPercent: num(src.otherInspirationMaxPercent, 0, 100, DEFAULT_AI_CURATION.otherInspirationMaxPercent),
    otherInspirationMinScore: num(src.otherInspirationMinScore, 1, 5, DEFAULT_AI_CURATION.otherInspirationMinScore),
    minMatchScore: num(src.minMatchScore, 1, 5, DEFAULT_AI_CURATION.minMatchScore),
    categoryWeights,
    skipFeedKeywordFilter: src.skipFeedKeywordFilter !== undefined ? Boolean(src.skipFeedKeywordFilter) : DEFAULT_AI_CURATION.skipFeedKeywordFilter,
    linkActiveDeals: src.linkActiveDeals !== undefined ? Boolean(src.linkActiveDeals) : DEFAULT_AI_CURATION.linkActiveDeals,
    dealWindowDays: num(src.dealWindowDays, 7, 90, DEFAULT_AI_CURATION.dealWindowDays),
  }
}

export function allocate(current,key,value){
  const total=key==='keepPerRun'?value:current.keepPerRun
  const hot=key==='keepPerRun'?Math.min(total,Math.round(total*current.hotSlots/current.keepPerRun))
    :key==='hotSlots'?value:total-value
  return {keepPerRun:total,hotSlots:hot,darkHorseSlots:total-hot}
}

export function inspirationLimit(current){
  return Math.min(current.maxOtherInspiration,Math.floor(current.keepPerRun*current.otherInspirationMaxPercent/100))
}

export const amountFields={
  keepPerRun:{label:'每轮保留',min:1,max:50},
  hotSlots:{label:'高热稳妥位',min:0},
  darkHorseSlots:{label:'高匹配黑马位',min:0},
  otherInspirationMaxPercent:{label:'占比上限',min:0,max:100,unit:'%'},
  maxOtherInspiration:{label:'条数上限',min:0,max:50},
  dealWindowDays:{label:'提前匹配天数',min:7,max:90,unit:'天',section:'deals'},
}

function validAmount(key,raw,total){
  const {min,max=total}=amountFields[key]
  return /^\d+$/.test(raw)&&Number(raw)>=min&&Number(raw)<=max
}

// 无效原文跟随草稿跨栏保留，摘要和比例尺仅使用有效数字。
export function editAmount(d,key,raw,start=d){
  const invalid={...d.invalidAmounts}
  const valid=validAmount(key,raw,d.keepPerRun)
  if(valid)delete invalid[key]
  else invalid[key]=raw
  const value=valid?Number(raw):start[key]
  const isSlot=key==='hotSlots'||key==='darkHorseSlots'
  const patch=isSlot||key==='keepPerRun'?allocate(start,key,value):{[key]:value}
  if(valid&&isSlot){
    // 两个名额和滑杆共用一个分配结果。
    delete invalid.hotSlots
    delete invalid.darkHorseSlots
  }
  if(valid&&key==='keepPerRun'){
    for(const slot of ['hotSlots','darkHorseSlots']){
      if(validAmount(slot,invalid[slot],value)){
        Object.assign(patch,allocate(patch,slot,Number(invalid[slot])))
        delete invalid[slot]
        break
      }
    }
  }
  return {...patch,invalidAmounts:Object.keys(invalid).length?invalid:undefined}
}

export function strategyError(d){
  for(const [field,{section='ranking'}] of Object.entries(amountFields)){
    if(field==='dealWindowDays'&&!d.linkActiveDeals)continue
    if(d.invalidAmounts?.[field]!==undefined)return {section,field}
  }
  if(!d.model.trim())return {section:'model',field:'model',message:'请填写模型名称'}
  if(!d.profilePrompt.trim())return {section:'manual',field:'profilePrompt',message:'请填写选品手册，或恢复默认内容'}
  return null
}
