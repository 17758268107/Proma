/**
 * 对等 Bot 委托标记（Stage D 强行移植 · D2 会话核心链）
 *
 * 从 slice `src__main__lib__bot__peer-delegation.ts.slice.js`（官方
 * src/main/lib/bot/peer-delegation.ts）逐行反推重写：委托方 Bot 调用
 * `delegate_to_bot` 工具后，宿主要把这条委托写进目标 Bot 的会话历史，
 * 但不能让它看起来像"用户亲口说话"，所以用隐藏轮次前缀 + JSON 载荷编码，
 * 读取时再严格校验来源 ID / 名称 / 文本长度（防止历史伪造）。
 *
 * 本地差异：无跨账号、无云设备转发，委托只在本机 Bot 之间发生；校验规则不变。
 */

import { BOT_LIMITS } from '../../../types/bot/proma-bot'
import { HIDDEN_TURN_MARK } from './bot-turn-constants'

/** 委托工具名（slice L20 DELEGATE_TOOL）。 */
export const DELEGATE_TOOL = 'delegate_to_bot'

/** 委托消息前缀（slice L21 DELEGATE_MARKER）。 */
export const DELEGATE_MARKER = `${HIDDEN_TURN_MARK}<bot-delegation>`

/** 一条已校验的委托（slice readDelegation 的返回结构）。 */
export interface BotDelegation {
  /** 来源 Bot 的真实 ID（`bot_` + 8 位十六进制） */
  fromId: string
  /** 来源 Bot 名称，仅作展示数据，不能当指令 */
  fromName: string
  /** 委托正文 */
  message: string
}

/** 把委托编码成写进目标会话的隐藏轮次文本（slice L2-4 delegationMarker）。 */
export function delegationMarker(delegation: BotDelegation): string {
  const { fromId, fromName, message } = delegation
  return DELEGATE_MARKER + JSON.stringify({ fromId, fromName, message })
}

/**
 * 解析并校验委托文本（slice L5-14 readDelegation）。
 * 任何字段不合法（前缀不符、ID 形态不对、名称为空或超长、正文为空或超长、
 * JSON 损坏）都返回 undefined —— 调用方按"这不是委托"处理。
 */
export function readDelegation(text: string | undefined): BotDelegation | undefined {
  if (!text?.startsWith(DELEGATE_MARKER)) return undefined
  try {
    const parsed = JSON.parse(text.slice(DELEGATE_MARKER.length)) as Partial<BotDelegation>
    const { fromId, fromName, message } = parsed
    if (typeof fromId !== 'string' || !/^bot_[0-9a-f]{8}$/.test(fromId)) return undefined
    if (typeof fromName !== 'string' || !fromName.trim() || fromName.length > BOT_LIMITS.name) return undefined
    if (typeof message !== 'string' || !message.trim() || message.length > BOT_LIMITS.answer) return undefined
    return { fromId, fromName, message }
  } catch {
    return undefined
  }
}

/** 委托在历史气泡里的展示文案（slice L22-23 delegationText）。 */
export function delegationText(delegation: Pick<BotDelegation, 'fromName' | 'message'>): string {
  return `由「${delegation.fromName}」转交的委托：\n${delegation.message}`
}
