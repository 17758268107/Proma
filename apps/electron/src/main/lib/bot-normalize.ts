/**
 * Proma Bot 输入规范化（纯函数，便于测试）
 */

import {
  BOT_MEMORY_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  DEFAULT_BOT_AVATAR,
  DEFAULT_BOT_NAME,
} from '@proma/shared'

/** 规范化 Bot 名称：去首尾空白并按上限截断；空名称回落到默认名称。 */
export function normalizeBotName(name: string | undefined): string {
  const trimmed = (name ?? '').trim()
  if (!trimmed) return DEFAULT_BOT_NAME
  return trimmed.slice(0, BOT_NAME_MAX_LENGTH)
}

/** 规范化 Bot 头像：只接受非空短文本，超长或空白回落到默认 emoji。 */
export function normalizeBotAvatar(avatar: string | undefined): string {
  const trimmed = (avatar ?? '').trim()
  if (!trimmed) return DEFAULT_BOT_AVATAR
  return Array.from(trimmed).slice(0, 8).join('')
}

/** 规范化 Bot 档案：按上限截断，保留 Markdown 原文。 */
export function normalizeBotMemory(memory: string | undefined): string {
  const text = memory ?? ''
  return text.length > BOT_MEMORY_MAX_LENGTH ? text.slice(0, BOT_MEMORY_MAX_LENGTH) : text
}

/** 规范化 Bot 桌面操作开关：只接受布尔值，缺省/非法值回落为 false（默认关闭）。 */
export function normalizeBotDesktopOperation(input: boolean | undefined): boolean {
  return input === true
}

// ===== 职责派生（Main 一句话创建 Bot 时按职责自动选配外观） =====

/** 职责关键词 → 头像 emoji 规则（按声明顺序匹配，先命中先使用）。 */
const BOT_DUTY_AVATAR_RULES: ReadonlyArray<{ keywords: readonly string[]; avatar: string }> = [
  { keywords: ['代码', '审查', 'review', 'code', '编程'], avatar: '🔍' },
  { keywords: ['测试', 'test', 'qa', '质量'], avatar: '🧪' },
  { keywords: ['文档', '写作', '文案', '撰写', 'doc', 'write'], avatar: '📝' },
  { keywords: ['设计', 'design', '界面', 'ui'], avatar: '🎨' },
  { keywords: ['数据', '分析', 'analysis', 'data'], avatar: '📊' },
  { keywords: ['安全', 'security', '漏洞'], avatar: '🛡️' },
  { keywords: ['运维', '部署', 'devops', '发布'], avatar: '🛠️' },
  { keywords: ['项目', '管理', '计划', 'pm'], avatar: '📋' },
  { keywords: ['研究', '调研', 'research'], avatar: '🔬' },
  { keywords: ['翻译', 'translate'], avatar: '🌍' },
  { keywords: ['图片', '海报', '配图', 'image'], avatar: '🖼️' },
  { keywords: ['邮件', 'inbox', 'mail'], avatar: '📬' },
]

/** 职责关键词 → Bot 名称规则（与头像规则共用关键词，保持名称与外观一致）。 */
const BOT_DUTY_NAME_RULES: ReadonlyArray<{ keywords: readonly string[]; name: string }> = [
  { keywords: ['代码', '审查', 'review', 'code', '编程'], name: '代码审查员' },
  { keywords: ['测试', 'test', 'qa', '质量'], name: '测试工程师' },
  { keywords: ['文档', '写作', '文案', '撰写', 'doc', 'write'], name: '文档撰写助手' },
  { keywords: ['设计', 'design', '界面', 'ui'], name: '设计助手' },
  { keywords: ['数据', '分析', 'analysis', 'data'], name: '数据分析员' },
  { keywords: ['安全', 'security', '漏洞'], name: '安全审查员' },
  { keywords: ['运维', '部署', 'devops', '发布'], name: '运维工程师' },
  { keywords: ['项目', '管理', '计划', 'pm'], name: '项目管理员' },
  { keywords: ['研究', '调研', 'research'], name: '研究员' },
  { keywords: ['翻译', 'translate'], name: '翻译助手' },
  { keywords: ['图片', '海报', '配图', 'image'], name: '图片设计师' },
  { keywords: ['邮件', 'mail'], name: '邮件管家' },
]

/** 口语前缀词：从用户一句话里剥掉，避免「帮我创建一个负责代码审查的 Bot」原样成为名称。 */
const BOT_NAME_VERB_PREFIXES = [
  '帮我创建一个', '帮我创建', '帮我新建一个', '帮我新建', '帮我做一个', '帮我做',
  '请创建一个', '请创建', '请新建一个', '请新建', '请做一个', '请做',
  '创建一个', '创建', '新建一个', '新建', '生成一个', '生成',
  '招募一个', '招募', '招一个', '做一个', '搞一个', '弄一个',
]

/** 从职责描述按关键词映射 Bot 头像 emoji；无命中回落默认头像。匹配忽略大小写。 */
export function pickBotAvatarByDuty(duty: string | undefined): string {
  const text = (duty ?? '').trim().toLowerCase()
  if (!text) return DEFAULT_BOT_AVATAR
  for (const rule of BOT_DUTY_AVATAR_RULES) {
    if (rule.keywords.some((keyword) => text.includes(keyword.toLowerCase()))) {
      return rule.avatar
    }
  }
  return DEFAULT_BOT_AVATAR
}

/**
 * 从职责描述派生 Bot 名称：关键词命中规则表时直接使用规则名称；
 * 否则剥掉口语前缀与「负责/的/Bot」等字样后按名称上限截断。
 */
export function deriveBotNameFromDuty(duty: string | undefined): string {
  const text = (duty ?? '').trim()
  if (!text) return DEFAULT_BOT_NAME
  const lowered = text.toLowerCase()
  for (const rule of BOT_DUTY_NAME_RULES) {
    if (rule.keywords.some((keyword) => lowered.includes(keyword.toLowerCase()))) {
      return rule.name
    }
  }
  let name = text
  for (const prefix of BOT_NAME_VERB_PREFIXES) {
    if (name.startsWith(prefix)) {
      name = name.slice(prefix.length)
      break
    }
  }
  name = name
    .replace(/^(一个|一位|专属|位)\s*/, '')
    .replace(/^(负责|负责做|承担|主管)\s*/, '')
    .replace(/\s*(的|负责|Bot|bot|助手|助理|专员|专家|机器人)$/, '')
    .trim()
  if (!name) return DEFAULT_BOT_NAME
  return Array.from(name).slice(0, BOT_NAME_MAX_LENGTH).join('')
}
