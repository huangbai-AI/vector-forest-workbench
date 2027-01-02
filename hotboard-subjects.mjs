const TOPIC_RULES = [
  {
    topic: "可编辑 PPT",
    patterns: [
      /(?:截图|图片|照片|手绘|白板|草图|网页|PDF|文档)\s*(?:秒变|一键(?:生成|转(?:成|换)?)|转(?:成|为|换(?:成|为)?)?|生成|变(?:成)?|还原(?:成|为)?)\s*(?:可编辑\s*)?(?:PPT|幻灯片|演示文稿)/i,
      /(?:可编辑\s*)(?:PPT|幻灯片|演示文稿)\s*(?:还原|转换|生成|提取)/i,
      /(?:image|screenshot|photo|sketch)\s*(?:to|2|->)\s*(?:editable\s*)?(?:ppt|pptx|slides)/i,
    ],
  },
  {
    topic: "AI 做课件",
    patterns: [
      /(?:AI|智能|自动|一键|大模型)?\s*(?:做|生成|制作|设计|编写|备课)\s*(?:互动\s*|动态\s*|教学\s*|公开课\s*)?课件/i,
      /课件\s*(?:AI|自动|一键|智能)\s*(?:生成|制作|设计|神器)/i,
      /(?:AI|智能)\s*(?:备课|教案(?:生成|制作)|教学设计)/i,
    ],
  },
  {
    topic: "AI做PPT",
    patterns: [
      /(?:AI|一键|自动|智能|用\s*[A-Za-z0-9\u4e00-\u9fa5]+)\s*(?:做|生成|制作|排版|美化|写)\s*(?:PPT|幻灯片|演示文稿)/i,
      /(?:PPT|幻灯片)\s*(?:AI|一键|自动|智能)\s*(?:生成|制作|排版|美化)/i,
    ],
  },
  {
    topic: "角色一致性",
    patterns: [
      /(?:角色|人物|人脸|五官|主体|形象|IP|穿搭|服装)\s*(?:保持\s*)?(?:一致性|前后一致|多角度一致|跨镜头一致|固定|锁脸|不崩|防崩)/i,
      /(?:保持|锁定|固定|统一)\s*(?:角色|人物|人脸|五官|形象)\s*(?:一致|不变|特征)/i,
      /(?:character|face|subject|identity)\s*consistency/i,
      /consistent\s*(?:character|face|identity)/i,
      /(?:cref|--cref|角色参考|锁脸技巧)/i,
    ],
  },
  {
    topic: "图生视频",
    patterns: [
      /图\s*生\s*视频/i,
      /(?:单张图|一张图|静态图|照片|图片|插画|老照片)\s*(?:秒变|变成|转(?:成)?|生成|动起来|变活|直出)\s*(?:动态\s*)?(?:视频|短片|动画)/i,
      /(?:让\s*)?(?:老照片|静态图|照片|图片)\s*(?:动起来|开口说话|复活)/i,
      /(?:首尾帧|首帧|尾帧)\s*(?:生成|控帧|生视频|视频|过渡)/i,
      /\b(?:i2v|img2vid|image[-\s]*(?:to|2)[-\s]*video)\b/i,
    ],
  },
  {
    topic: "AI漫剧",
    patterns: [
      /(?:AI|用\s*AI|大模型)?\s*(?:漫剧|动漫短剧|漫画短剧|动态漫|沙雕漫|解说漫|二次元短剧)/i,
      /(?:AI|一键|批量)\s*(?:做|生成|制作|量产)\s*(?:动漫|漫画|番剧|国漫|动态漫画)/i,
      /(?:小说|网文|爽文|剧本)\s*(?:一键\s*|自动\s*|AI\s*)?(?:转|生成|做成)\s*(?:漫剧|动漫|漫画视频|动态漫)/i,
    ],
  },
  {
    topic: "AI短剧",
    patterns: [
      /(?:AI|全\s*AI|纯\s*AI)\s*(?:短剧|微短剧|真人短剧|科幻短剧|古装短剧|爽剧)/i,
      /(?:用\s*AI|靠\s*AI)\s*(?:拍|做|生成|制作|量产)\s*(?:短剧|微短剧|连续剧)/i,
    ],
  },
  {
    topic: "手势控制游戏",
    patterns: [
      /(?:手势|隔空手势|指尖|手部追踪|手指|裸手)\s*(?:互动|交互|控制|操控|识别|特效|追踪|捏合|拖拽|画画)/i,
      /(?:隔空|挥手|比心|捏合)\s*(?:操控|控制|交互|互动|触发)/i,
      /\b(?:hand\s*tracking|gesture\s*(?:control|interaction|recognition)|mediapipe\s*hands?)\b/i,
    ],
  },
  {
    topic: "Vibe Coding",
    patterns: [
      /\bvibe\s*coding\b/i,
      /氛围\s*编程|感觉\s*编程|直觉\s*编程/i,
      /(?:零代码|不会写代码|不懂代码|不写一行代码|自然语言|嘴替|动动嘴|聊天式)\s*(?:写代码|编程|开发|搓(?:一个|出)?|做(?:一个|出)?)\s*(?:网站|网页|应用|App|小程序|游戏|工具|插件|软件)?/i,
      /(?:用|靠)\s*(?:Cursor|Windsurf|Trae|Bolt|Lovable|v0|Replit|Claude\s*Code)\s*(?:零基础\s*|一句话\s*|十分钟\s*)?(?:手搓|搓(?:出|了)?|写(?:出|了)?|做(?:出|了)?|开发)/i,
    ],
  },
  {
    topic: "AI编程",
    patterns: [
      /(?:AI|大模型|智能)\s*(?:写代码|编程|辅助编程|代码生成|改\s*Bug|修\s*Bug|Debug|重构代码|代码审查|Code\s*Review)/i,
      /\b(?:Cursor|Windsurf|Trae|Claude\s*Code|GitHub\s*Copilot|Cline|Roo\s*Code|Devin|Codex)\b.*(?:编程|写代码|开发|教程|实测|技巧|工作流|配置|规则|Rules)/i,
      /(?:一句话|十分钟|半小时)\s*(?:手搓|做出|写出|开发出)\s*(?:一个\s*)?(?:App|网站|网页|小程序|插件|独立游戏)/i,
    ],
  },
  {
    topic: "AI数字人",
    patterns: [
      /(?:AI\s*)?(?:数字人|虚拟人|分身数字人|数字分身|口播数字人|虚拟主播|AI\s*主播)/i,
      /(?:真人|个人|老板|IP)\s*(?:AI\s*)?(?:数字分身|克隆分身|口播分身)/i,
      /(?:对口型|口型同步|唇形同步|照片开口说话)/i,
      /\b(?:digital\s*human|ai\s*avatar|talking\s*(?:head|avatar)|lip[-\s]*sync|heygen)\b/i,
    ],
  },
  {
    topic: "声音克隆",
    patterns: [
      /(?:AI\s*)?(?:声音克隆|音色克隆|音色复刻|语音克隆|克隆(?:自己|他人)?的声音)/i,
      /(?:AI\s*)?(?:配音|语音合成|文字转语音|拟真配音)/i,
      /\b(?:voice\s*clon(?:e|ing)|tts|text[-\s]*to[-\s]*speech|cosyvoice|fish\s*audio|index[-\s]*tts|minimax\s*(?:语音|audio))\b/i,
    ],
  },
  {
    topic: "智能体搭建",
    patterns: [
      /(?:AI\s*)?(?:智能体|Agent|多智能体|Multi[-\s]*Agent)\s*(?:搭建|开发|编排|实战|教程|构建|制作|落地|配置|设计|工作流)/i,
      /(?:搭建|手搓|创建|定制|开发|配置|教你做)\s*(?:一个\s*|专属\s*|个人\s*|企业\s*)?(?:AI\s*)?(?:智能体|Agent|自动化助手)/i,
      /\b(?:Coze|扣子|Dify|n8n|LangGraph|CrewAI|AutoGen|OpenClaw|FastGPT|RAGFlow)\b.*(?:搭建|工作流|智能体|Agent|教程|实战|配置|编排|部署)/i,
      /\bMCP\b.*(?:接入|配置|搭建|服务|Server|工具链|实战)/i,
    ],
  },
  {
    topic: "AI办公自动化",
    patterns: [
      /(?:AI|智能|RPA|飞书|钉钉|企业微信|多维表格|Excel|表格|WPS)\s*(?:办公\s*)?自动化/i,
      /自动化\s*(?:办公|工作流|周报|日报|报表|汇总|审批|纪要)/i,
      /(?:AI|一键|自动)\s*(?:处理|整理|清洗|分析|生成)\s*(?:Excel|表格|周报|日报|会议纪要|合同|发票|报销)/i,
      /(?:飞书|钉钉|Notion)\s*(?:多维表格|表格|文档)\s*(?:\+|结合|接入)\s*(?:AI|大模型|DeepSeek)/i,
    ],
  },
  {
    topic: "AI修图",
    patterns: [
      /(?:AI|智能|一键)\s*(?:修图|改图|抠图|去水印|消除路人|消除杂物|扩图|无损放大|高清修复|老照片修复|换背景|换装|换脸|调色|精修|美颜|去背景)/i,
      /(?:局部重绘|涂抹消除|魔法消除|智能扩图|画质修复|超分放大|人像精修)/i,
      /(?:一句话|打字|嘴替|对话式)\s*(?:修图|改图|P图|换背景|换装)/i,
      /\b(?:inpainting|outpainting|ai\s*retouch(?:ing)?|ai\s*photo\s*edit(?:ing)?|upscal(?:e|ing)|remove\s*background)\b/i,
    ],
  },
  {
    topic: "AI音乐",
    patterns: [
      /(?:AI|用\s*AI|一键)\s*(?:音乐|写歌|作曲|编曲|作词作曲|生成歌曲|做歌|翻唱|唱出来)/i,
      /\b(?:Suno|Udio|海绵音乐|天工音乐)\b/i,
      /\b(?:ai\s*music|text[-\s]*to[-\s]*music|ai\s*song(?:\s*generator)?)\b/i,
    ],
  },
  {
    topic: "AI视频生成",
    patterns: [
      /(?:AI|文生|大模型|一键)\s*(?:视频生成|生成视频|生视频|做视频|拍大片|电影感视频)/i,
      /\b(?:文生视频|text[-\s]*to[-\s]*video|t2v)\b/i,
      /\b(?:Seedance|Sora|可灵|Kling|即梦|Jimeng|Dreamina|Runway|Pika|Vidu|海螺\s*AI|Hailuo|Wan2\.\d|万相|Luma|Veo)\b.*(?:视频|分镜|提示词|运镜|首尾帧|生成|实测|大片|特效|教程)/i,
      /(?:视频|分镜|运镜)\s*.*?\b(?:Seedance|Sora|可灵|Kling|即梦|Vidu|海螺\s*AI|Wan2\.\d|Veo)\b/i,
    ],
  },
  {
    topic: "AI绘画",
    patterns: [
      /(?:AI|文生图)\s*(?:绘画|画画|生图|作画|插画|出图|绘图)/i,
      /\b(?:Midjourney|MJ|Stable\s*Diffusion|SDXL|Flux|ComfyUI|Liblib|哩布)\b.*(?:生图|出图|绘画|提示词|工作流|LoRA|模型|教程|质感)/i,
      /\b(?:text[-\s]*to[-\s]*image|t2i)\b/i,
    ],
  },
  {
    topic: "3D模型生成",
    patterns: [
      /(?:AI|图片|单图|文字|一键)\s*(?:转|生|生成|建模)\s*3D(?:\s*模型|\s*资产)?/i,
      /3D\s*(?:AI\s*)?(?:生成|大模型|一键建模)/i,
      /\b(?:Tripo|Meshy|Rodin|Hunyuan3D|混元\s*3D|image[-\s]*to[-\s]*3d|text[-\s]*to[-\s]*3d)\b/i,
    ],
  },
  {
    topic: "提示词工程",
    patterns: [
      /(?:提示词|Prompt)\s*(?:工程|模板|公式|技巧|指南|写法|框架|优化|反推|结构化)/i,
      /(?:万能|神级|高阶|结构化|保姆级)\s*(?:提示词|Prompt)/i,
      /\bprompt\s*engineering\b/i,
    ],
  },
  {
    topic: "本地部署大模型",
    patterns: [
      /(?:本地|私有化|离线|电脑|Mac|显卡)\s*(?:部署|运行|跑|搭建|微调)\s*(?:大模型|本地模型|开源模型|DeepSeek|Qwen|千问|Llama|Ollama)/i,
      /\b(?:Ollama|LM\s*Studio|vLLM|llama\.cpp)\b.*(?:部署|本地|安装|运行|教程|大模型)/i,
    ],
  },
  {
    topic: "AI知识库",
    patterns: [
      /(?:个人|企业|本地|私有|AI)\s*知识库\s*(?:搭建|构建|检索|问答)?/i,
      /\bRAG\b\s*(?:知识库|检索增强|搭建|实战|优化|问答)/i,
      /(?:搭建|打造)\s*(?:第二大脑|AI\s*知识库|个人知识库)/i,
    ],
  },
  {
    topic: "AI电商带货",
    patterns: [
      /(?:AI|用\s*AI)\s*(?:电商|带货|商品图|商拍|模特图|试衣|换装模特|产品海报|详情页)/i,
      /(?:AI\s*商拍|AI\s*模特|虚拟试衣|商品图生成)/i,
    ],
  },
  {
    topic: "AI写作",
    patterns: [
      /(?:AI|用\s*AI|大模型)\s*(?:写作|写稿|写文章|写小说|写剧本|写文案|写公文|写论文|润色|改写|降\s*AI\s*率|去\s*AI\s*味)/i,
      /(?:爆款文案|小红书文案|公众号文章|网文小说)\s*(?:AI|一键|批量)\s*(?:生成|写作|创作)/i,
    ],
  },
  {
    topic: "AI搜索与深度研究",
    patterns: [
      /\bDeep\s*Research\b/i,
      /(?:AI\s*)?(?:深度研究|深度调研|AI\s*搜索)/i,
    ],
  },
];

const NOISE_ONLY_PATTERNS = [
  /^(?:#?\s*)?(?:AI|AIGC|人工智能|大模型|LLM|AGI|科技|前沿科技|黑科技|AI资讯|AI日报|AI早报|AI周报|今日AI)(?:\s*#?)*$/i,
  /(?:重磅发布|正式发布|震撼发布|开源了|更新了|上线了|融资|估值|市值|裁员|离职|专访|访谈|演讲|发布会|内测开启|免费开放)/i,
];

function normalizeInput(raw) {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/^[#\s【\[「『（(]+|[#\s】\]」』）)]+$/g, "")
    .replace(/#([^#\s]+)#/g, " $1 ")
    .replace(/#/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function subjectOf(text) {
  const cleaned = normalizeInput(text).slice(0,600);
  if (!cleaned) return "";

  if (NOISE_ONLY_PATTERNS.some(rule => rule.test(cleaned))) {
    return "";
  }

  for (const rule of TOPIC_RULES) {
    for (const pattern of rule.patterns) {
      if (pattern.test(cleaned)) {
        return rule.topic;
      }
    }
  }


  return "";
}
