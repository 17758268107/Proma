/**
 * Bot 回复正文（Stage D 强行移植 · D7 周边）
 *
 * ⚠️ slice 缺失说明：`bot-reply-body.ts` 不在 stageD，官方 0.25.52
 * main.cjs 无同名模块头。行为按 main-bot-service slice 的实证约束重建：
 * - 执行类回合必须有可验收的最终文本（reply_user 不能顶替，见 main-bot-session
 *   系统提示词）；
 * - 渠道按 markdown 主体传（types/bot/bot-reply.ts `BotReplyBody = string`）；
 * - ask_user 的 JSON 载荷渲染成问题文本。
 * 本模块只做正文规整，不做投递（投递见 bot-reply-delivery.ts）。
 */

import { ASK_USER_TOOL, INTERIM_REPLY, REPLY_USER_TOOL, displayOnly } from './bot-turn-constants'

/** 渠道长消息截断上限（本地经验值；官方按渠道各自裁剪，slice 无单点常量）。 */
export const REPLY_BODY_LIMIT = 3800

/** 该自定义消息类型是否只进展示流、不进回复正文。 */
export function isDisplayOnlyReply(customType: string | undefined): boolean {
  return displayOnly(customType)
}

/** 中间回复文本（INTERIM_REPLY 自定义消息的正文提取；非法形状返回 null）。 */
export function interimReplyText(customType: string | undefined, payload: unknown): string | null {
  if (customType !== INTERIM_REPLY) return null
  const text = (payload as { text?: unknown })?.text
  return typeof text === 'string' && text.trim() ? text : null
}

/** ask_user 工具结果 → 渠道可读的问题文本（JSON 载荷解析失败返回 null）。 */
export function askUserBody(toolName: string | undefined, raw: unknown): string | null {
  if (toolName !== ASK_USER_TOOL) return null
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
    const question = typeof parsed?.question === 'string' ? parsed.question : ''
    if (!question) return null
    const options = Array.isArray(parsed?.options) ? (parsed.options as unknown[]).filter((o) => typeof o === 'string') : []
    return options.length ? `${question}\n${options.map((option, index) => `${index + 1}. ${option}`).join('\n')}` : question
  } catch {
    return null
  }
}

/** reply_user 中间播报文本（工具名匹配才提取）。 */
export function progressReplyText(toolName: string | undefined, raw: unknown): string | null {
  if (toolName !== REPLY_USER_TOOL) return null
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
    const text = parsed?.text
    return typeof text === 'string' && text.trim() ? text : null
  } catch {
    return null
  }
}

/** 附件文件列表 → 渠道正文尾巴（微信等纯文本渠道的"📎 文件名"清单）。 */
export function replyFileSuffix(files: ReadonlyArray<{ name: string }>): string {
  return files.length ? `\n📎 ${files.map((file) => file.name).join('、')}` : ''
}

/** 规整最终回复正文：去首尾空白、按渠道上限截断并标注省略。 */
export function replyBody(text: string, limit: number = REPLY_BODY_LIMIT): string {
  const body = text.trim()
  if (body.length <= limit) return body
  return `${body.slice(0, limit)}\n…（内容过长，已截断；完整结果见工作目录文件）`
}
