/**
 * Bot 回复消息结构（Stage D 强行移植 · D1 基础层）
 *
 * 从 slice `remote-replies.ts`（orderedReplies 的 delivery 契约）与
 * `main-bot-service.ts`（remote?.interimReply / askOnly / fromWeixin）反推。
 * 具体渠道卡片渲染在 D7 的 bot-reply-* 模块落地，这里只锁接口。
 */

/** 随回复携带的文件（资料库条目的传输形态；字段宽松，按渠道能力取子集）。 */
export interface BotReplyFile {
  name: string
  mimeType?: string
  /** 内容 base64（远端渠道上传用） */
  base64?: string
  /** 资料库条目 id（本地渲染用） */
  itemId?: string
}

/** 回复正文：渠道不支持富文本时降级为纯文本，官方按 markdown 主体传。 */
export type BotReplyBody = string

/** 有序投递的排队状态（remote-replies.ts `delivery.queue ?? { sending: Promise.resolve() }`）。 */
export interface BotReplyQueue {
  sending: Promise<void>
}

/**
 * 一次远程回合的交付通道（orderedReplies 的入参形状）。
 * interim = 中间回复（思考中占位），reply = 终态回复，
 * reportReply = 任务汇报专用回复（缺省回落 reply）。
 */
export interface BotReplyDelivery {
  isCurrent: () => boolean
  interim: (text: string, signal: AbortSignal, markSubmitted: () => void) => Promise<void>
  reply: (body: BotReplyBody, files?: BotReplyFile[]) => Promise<void>
  reportReply?: (body: BotReplyBody, files?: BotReplyFile[]) => Promise<void>
  queue?: BotReplyQueue
  /** 中间回复等待预算（ms），slice 默认 4000 */
  interimAckMs?: number
  /** 用户希望先收到中间回复（main-bot-service L914 explicit interim） */
  interimReply?: boolean
  /** 只问不办的直通模式（remote.askOnly） */
  askOnly?: boolean
  /** 微信渠道标记（拦截内部标记，L827 fromWeixin） */
  fromWeixin?: boolean
  /** 群标识（授权文件隔离用，L853 remote.group） */
  group?: string
}

/** orderedReplies() 返回的有序发送句柄。 */
export interface OrderedBotReplies {
  interimReply: (text: string) => Promise<void>
  reply: (body: BotReplyBody, files?: BotReplyFile[]) => Promise<void>
  reportReply: (body: BotReplyBody, files?: BotReplyFile[]) => Promise<void>
}
