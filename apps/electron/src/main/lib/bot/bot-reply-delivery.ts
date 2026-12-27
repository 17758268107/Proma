/**
 * Bot 有序回复投递（Stage D 强行移植 · D7 周边）
 *
 * 官方 slice：`src/main/lib/bot/remote-replies.ts`（stageD 有切片）。
 * `orderedReplies()` 逻辑全量保留：queue 串行、interim 4s 等待预算、
 * 中间回复提交后的"投递结果未知"保护。投递契约用 D1 类型
 * `src/types/bot/bot-reply.ts`（BotReplyDelivery / OrderedBotReplies）。
 * 官方从这里 import 的 `RemoteDeliveryUnknown`（remote-chat.ts）本地未落盘
 * （remote-* 属去云化 no-op 范围），在本文件内实现同名错误类。
 */

import type { BotReplyBody, BotReplyDelivery, BotReplyFile, OrderedBotReplies } from '../../../types/bot/bot-reply'

/** 中间回复已提交但结果未知——禁止盲目重发（官方 remote-chat.ts 同名类）。 */
export class RemoteDeliveryUnknown extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RemoteDeliveryUnknown'
  }
}

/** 中间回复等待预算上限（slice L3 `Math.min(interimAckMs ?? 4000, 4000)`）。 */
const INTERIM_BUDGET_MS = 4000

/**
 * 把 delivery 包成严格有序的三个发送句柄（slice orderedReplies 全量移植）。
 * - interimReply：排队发送，带 AbortSignal 与 markSubmitted 提交回调；
 * - reply：置 finishing 标记后排队（final 前若已有 interim 在途则共享预算）；
 * - reportReply：任务汇报专用，缺省回落 reply。
 */
export function orderedReplies(delivery: BotReplyDelivery): OrderedBotReplies {
  const queue = delivery.queue ?? { sending: Promise.resolve() }
  const budget = Math.min(delivery.interimAckMs ?? INTERIM_BUDGET_MS, INTERIM_BUDGET_MS)
  let finishing = false
  let started = false
  let deadline = Infinity

  const enqueue = (send: () => Promise<void>): Promise<void> => {
    const result = queue.sending.then(() => {
      if (!delivery.isCurrent()) throw new Error('远程连接已失效。')
      return send()
    })
    queue.sending = result.catch(() => {})
    return result
  }

  const interimReply = (text: string): Promise<void> => enqueue(async () => {
    if (!started && finishing) deadline = performance.now() + budget
    started = true
    const remaining = Math.floor(Math.min(budget, deadline - performance.now()))
    if (remaining <= 0) throw new Error('中间回复等待超时，未发送。')
    let submitted = false
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort()
          reject(submitted
            ? new RemoteDeliveryUnknown('中间回复投递结果未知，请勿重复发送。')
            : new Error('中间回复准备超时，未发送。'))
        }, remaining)
      })
      await Promise.race([delivery.interim(text, controller.signal, () => { submitted = true }), timeout])
    } finally {
      if (timer) clearTimeout(timer)
    }
  })

  const reply = (body: BotReplyBody, files?: BotReplyFile[]): Promise<void> => {
    finishing = true
    if (started) deadline = performance.now() + budget
    return enqueue(() => delivery.reply(body, files))
  }

  const reportReply = (body: BotReplyBody, files?: BotReplyFile[]): Promise<void> =>
    enqueue(() => (delivery.reportReply ?? delivery.reply)(body, files))

  return { interimReply, reply, reportReply }
}
