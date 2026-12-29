/**
 * Bot 单回合处理（Stage D 强行移植 · D2 会话核心链）
 *
 * 从 slice `src__main__lib__bot__main-bot-turn.ts.slice.js`（官方
 * src/main/lib/bot/main-bot-turn.ts）+ `chat-history.ts.slice.js`（buildChatItems
 * 的 ask/message 分类，L20655-20720）反推重写。
 *
 * 回合层职责：把一次 `send` / `steer` 包成"回合"，在回合内
 * ① 判断这条输入是不是用户亲口说话（隐藏轮次 / 汇报回投 / 委托都不算）；
 * ② 把 `reply_user` 中间回复实时转发给渲染层（onReplyText 草稿 + appendInterimReply 落盘）；
 * ③ 回合结束（onSettled）时判定最终答复是否完整、是否需要把"未交代的对等 Bot 失败"
 *    补成回执（missingPeerFailures）。
 *
 * 注入面（D3 必看）：
 * - `peerFailures()`：本轮创建/委托失败的 Map（官方由 peer-bots 工具执行时登记）；
 *   未注入 → 不生成对等回执。
 * - `appendInterimReply` / `appendPeerReceipt`：来自 pi-session 的展示消息写入，
 *   未提供就只走流式草稿，不落盘。
 * - `buildItems`：历史条目投影（默认用本文件的 buildBotChatItems，
 *   D8 若要和渲染层完全一致可注入 chat-history 的正式实现）。
 */

import {
  ASK_USER_TOOL,
  HIDDEN_TURN_MARK,
  REPLY_USER_TOOL,
  isReportMarker,
} from './bot-turn-constants'
import { readDelegation } from './peer-delegation'
import { missingPeerFailures, type PeerFailure } from './peer-receipt'
import type { BotPiSession } from './pi-session'

/** 回合消费的消息形状（pi 消息的本地宽松视图）。 */
export type TurnMessage = any

/** 资料库条目视图（listDelivered 的元素：id/name/mimeType）。 */
interface PromaLibraryItemView {
  id?: string
  itemId?: string
  name?: string
  mimeType?: string
}

/** 渲染层消费的历史条目（本文件默认投影；字段与官方 ChatItem 对齐的最小子集）。 */
export interface BotDeliveredFile {
  /** 资料库条目 ID（渲染端按它取字节） */
  itemId: string
  name: string
  mimeType: string
}

export interface BotChatItem {
  kind: 'message' | 'ask'
  id: string
  role?: 'user' | 'assistant'
  /** message 条目的正文 */
  text?: string
  /** ask 条目的问题与选项 */
  question?: string
  options?: string[]
  /** 本条消息交付的文件（官方 ChatItem.files；PDF 预览卡片的来源） */
  files?: BotDeliveredFile[]
}

/**
 * Pi 消息 → 会话条目（官方 chat-history.buildChatItems 的最小等价物：
 * 只产出回合层需要的 message / ask 两类）。
 * 图片 part 转成占位文本；toolCall 里的 ask_user 变成选择卡片；
 * files（本轮交付的文件）挂到最后一条 assistant 消息上。
 */
export function buildBotChatItems(
  messages: readonly TurnMessage[],
  files?: unknown[],
  opts?: { offset?: number },
): BotChatItem[] {
  const delivered = (files ?? []).filter((file): file is BotDeliveredFile =>
    !!file && typeof file === 'object' && (typeof (file as BotDeliveredFile).itemId === 'string' || typeof (file as PromaLibraryItemView).id === 'string'),
  ).map((file) => ({
    itemId: (file as BotDeliveredFile).itemId ?? (file as PromaLibraryItemView).id,
    name: String((file as PromaLibraryItemView).name ?? ''),
    mimeType: String((file as PromaLibraryItemView).mimeType ?? ''),
  }))
  const items: BotChatItem[] = []
  let ordinal = opts?.offset ?? 0
  for (const message of messages) {
    if (message.role === 'user') {
      const text = typeof message.content === 'string'
        ? message.content
        : (message.content ?? []).filter((part: any) => part.type === 'text').map((part: any) => part.text).join('\n\n')
      items.push({ kind: 'message', id: `u${ordinal++}`, role: 'user', text })
      continue
    }
    if (message.role !== 'assistant') continue
    const parts = Array.isArray(message.content) ? message.content : []
    const text = parts.filter((part: any) => part.type === 'text' && part.text).map((part: any) => part.text).join('\n\n')
    if (text.trim()) items.push({ kind: 'message', id: `a${ordinal++}`, role: 'assistant', text, ...(delivered.length ? { files: delivered } : {}) })
    for (const part of parts) {
      if (part.type !== 'toolCall' || part.name !== ASK_USER_TOOL) continue
      let question = ''
      let options: string[] | undefined
      try {
        const raw = typeof part.arguments?.question === 'string' ? part.arguments.question : ''
        question = raw
        const parsed = JSON.parse(part.arguments?.text ?? '{}')
        options = Array.isArray(parsed?.options) ? parsed.options : undefined
      } catch {
        question = typeof part.arguments?.question === 'string' ? part.arguments.question : ''
      }
      if (question) items.push({ kind: 'ask', id: `ask${ordinal++}`, role: 'assistant', question, options })
    }
  }
  return items
}

/** 回合创建依赖（官方 createMainTurn 的参数面）。 */
export interface MainTurnDeps {
  /** pi 会话桥 */
  session: BotPiSession
  /** 回合开始前回调（隐藏轮次/回投标记在这里登记，官方 beginTurn） */
  beginTurn?: (text: string) => void
  /** 最终答复到达时的回调 */
  turn?: (message: TurnMessage) => void
  /** 会话仍有效的校验（服务停止、Bot 被删） */
  assertCurrent?: () => void
  /** 本轮登记的对等 Bot 失败（创建/委托失败），回合结束据此补回执 */
  peerFailures?: () => Map<string, PeerFailure>
  /** 历史条目投影（默认 buildBotChatItems） */
  buildItems?: (messages: readonly TurnMessage[], files?: unknown[]) => BotChatItem[]
  /** 当前附件（透传给投影） */
  files?: () => unknown[]
  /** 回合结束后的清理（官方用于释放 steering 队列与草稿气泡） */
  onSettled?: () => void
  /** 上层自己的流式草稿订阅（渲染层实时打字效果），回合层只做旁路记录 */
  onReplyText?: (text: string) => void
}

/** 一次回合的句柄。 */
export interface MainTurn {
  readonly messages: () => TurnMessage[]
  readonly userSpoke: boolean
  /** 传给 pi-session 的 onReplyText：回合层用它记录草稿并在收尾时落盘 */
  readonly onReplyText: (text: string) => void
  send: (text: string, images?: any[], inputId?: string) => Promise<void>
  steer: (text: string, inputId?: string) => Promise<boolean>
  /** 回合收尾：返回最终答复（不完整或被中断时返回 undefined） */
  finalize: () => TurnMessage | undefined
  /** 是否已把最终答复投递给上层 */
  readonly delivered: boolean
}

/** 这条用户文本是否算"用户亲口说话"（隐藏轮次 / 回投 / 委托都不算）。 */
export function userSpoke(text: string | undefined): boolean {
  if (!text) return false
  if (text.startsWith(HIDDEN_TURN_MARK)) return false
  if (isReportMarker(text)) return false
  if (readDelegation(text)) return false
  return true
}

/** 最后一条 assistant 回复的下标（-1 表示无），对齐官方 lastReplyAnchor。 */
export function lastReplyAnchor(messages: readonly TurnMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]?.role === 'assistant') return index
  }
  return -1
}

/**
 * 取"本轮可交付的最终答复"（官方 finalReply / resultTarget 逻辑）。
 *
 * 判定顺序：
 * 1. 没有 assistant 回复 → undefined；
 * 2. 本轮被中止（lastStopReason==='aborted'）且回复不完整 → undefined；
 * 3. 有 `reply_user` 中间回复但没有真正的文本收尾 → 用中间回复兜底（保证用户有反馈）；
 * 4. 否则取最后一条 assistant 消息。
 */
export function finalReply(
  session: BotPiSession,
  messages: readonly TurnMessage[],
  repliedAt: number,
): TurnMessage | undefined {
  const anchor = lastReplyAnchor(messages)
  if (anchor < 0) return undefined
  const last = messages[anchor]
  const aborted = session.lastStopReason() === 'aborted'
  const complete = session.completedReply?.(countAssistantOrdinal(messages, anchor)) ?? true
  if (aborted && !complete) {
    // 中断且最后回复没写完：退回到本轮第一条完整的中间回复（若有）
    const interim = messages.slice(anchor).find((message) => message?.promaInterimReply)
    return interim ?? (last?.promaInterimReply ? last : undefined)
  }
  if (typeof last?.timestamp === 'number' && last.timestamp < repliedAt) return undefined
  return last
}

function countAssistantOrdinal(messages: readonly TurnMessage[], index: number): number {
  let ordinal = -1
  for (let i = 0; i <= index; i++) if (messages[i]?.role === 'assistant') ordinal++
  return ordinal
}

/**
 * 创建回合（官方 createMainTurn 重写）。
 *
 * 与官方差异：不接云计费/云设备回投；对等回执的"未交代失败"仍算，
 * 但失败来源必须通过 `deps.peerFailures()` 注入。
 */
export function createMainTurn(deps: MainTurnDeps): MainTurn {
  const { session } = deps
  const buildItems = deps.buildItems ?? ((messages, files) => buildBotChatItems(messages, files))
  let spoke = false
  let delivered = false
  let draft = ''

  const onReplyText = (text: string): void => {
    draft = text
    deps.onReplyText?.(text)
  }

  return {
    messages: () => session.messages(),
    onReplyText,
    get userSpoke() {
      return spoke
    },
    get delivered() {
      return delivered
    },
    async send(text, images, inputId) {
      spoke = spoke || userSpoke(text)
      deps.beginTurn?.(text)
      await session.send(text, images, undefined, inputId)
    },
    async steer(text, inputId) {
      spoke = spoke || userSpoke(text)
      return session.steer(text, inputId)
    },
    finalize() {
      deps.assertCurrent?.()
      const messages = session.messages()
      const reply = finalReply(session, messages, Date.now())
      let deliveredMessage = reply

      // 对等 Bot 失败回执：本轮 assistant 回复里没有交代清楚的失败，补一段给用户
      const failures = deps.peerFailures?.()
      if (failures && failures.size > 0 && reply) {
        const receipt = missingPeerFailures(failures, buildItems(messages, deps.files?.()))
        if (receipt && session.appendPeerReceipt) {
          try {
            session.appendPeerReceipt(receipt)
          } catch (error) {
            console.warn('[Bot 回合] 对等回执写入失败:', error)
          }
        }
      }

      // 中间回复落盘：本轮 reply_user 的文本若模型没有重复说，就作为展示消息固化
      if (session.appendInterimReply && draft) {
        try {
          session.appendInterimReply(draft)
        } catch (error) {
          console.warn('[Bot 回合] 中间回复落盘失败:', error)
        }
      }
      draft = ''

      if (deliveredMessage) {
        delivered = true
        deps.turn?.(deliveredMessage)
      }
      deps.onSettled?.()
      return deliveredMessage
    },
  }
}

/** 供上层复用的工具名再导出。 */
export { ASK_USER_TOOL, REPLY_USER_TOOL }
