/**
 * 消息来源标识（Stage D 强行移植 · D1 基础层）
 *
 * 官方 0.25.52 的「消息来源标识统一 + 按来源有序投递」要求每条进出消息带
 * 渠道来源；slice 证据是 remote 交付对象的渠道标记（如 `remote.fromWeixin`、
 * `remote.group`，main-bot-service slice L826-853）。这里定义展示层的统一
 * 来源描述：渠道（与 bot-channel 对齐）+ 展示 label + 会话/发送者上下文。
 */

import { BOT_CHANNEL_LABELS, type BotChannelKind } from './bot-channel'

/** 一条 Bot 消息的来源描述（进出消息共用）。 */
export interface BotMessageSource {
  /** 来源渠道 */
  channel: BotChannelKind
  /** 展示 label；缺省按渠道取 BOT_CHANNEL_LABELS */
  label?: string
  /** 渠道侧会话 ID（群/单聊标识，本地渠道可省略） */
  chatId?: string
  /** 是否群聊上下文（slice 中 remote.group → groupGrantKey 的来源） */
  group?: string
  /** 渠道侧发送者显示名（气泡副标题用） */
  senderName?: string
}

/** 取来源展示 label（channel 兜底中文表）。 */
export function describeBotMessageSource(source: BotMessageSource): string {
  return source.label?.trim() || BOT_CHANNEL_LABELS[source.channel] || source.channel
}
