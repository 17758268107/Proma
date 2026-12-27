/**
 * 企业微信智能机器人长连接协议
 *
 * 端点：wss://openws.work.weixin.qq.com
 * 流程：open → aibot_subscribe{bot_id,secret} → online → ping 心跳（30s，两次失败重连）
 * 收：aibot_msg_callback（消息）/ aibot_event_callback(disconnected_event)（被顶号）
 * 发：aibot_respond_msg（沿用 req_id 回复）/ aibot_send_msg（主动推送）
 */

import { randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import { extractWeComContent, markdownParts, uploadWeComMedia, type WeComFile, type WeComResource } from './media'

export const WECOM_ENDPOINT = 'wss://openws.work.weixin.qq.com'

/** 会话地址：type=1 单聊（chatId 为成员 userid），type=2 群聊（chatId 为 chatid） */
export interface WeComAddress {
  type: 1 | 2
  chatId: string
}

export interface WeComInboundMessage {
  sender: string
  address: WeComAddress
  /** 企微消息 ID，用于去重 */
  id: string
  text: string
  resources: WeComResource[]
  /** 回复用的 req_id */
  request: string
  received: number
}

export interface WeComReply {
  address: WeComAddress
  request: string
  received: number
}

export type WeComSocketState = 'authenticating' | 'online'
export type WeComEndReason = 'retrying' | 'invalid' | 'taken'
export type WeComDeliveryResult = 'accepted' | 'rejected' | 'unknown' | 'failed'

export interface WeComSocketHooks {
  state(state: WeComSocketState): void
  end(reason: WeComEndReason): void
  delivery(result: WeComDeliveryResult): void
  message(message: WeComInboundMessage): void
}

interface Ack {
  code?: number
  body?: Record<string, unknown>
}

/** 附件上传失败（与投递失败区分，便于上层提示） */
export class WeComUploadFailed extends Error {}

/** 投递结果未知：不能自动重发，否则用户会收到重复消息 */
export class WeComDeliveryUnknown extends Error {}

const REPLY_WINDOW_MS = 24 * 60 * 60 * 1000

export class WeComSocket {
  private closed = false
  private online = false
  private readonly pending = new Map<string, (ack?: Ack) => void>()
  private heartbeat: ReturnType<typeof setInterval> | null = null
  private misses = 0

  constructor(
    private readonly socket: WebSocket,
    botId: string,
    secret: string,
    private readonly hooks: WeComSocketHooks,
    private readonly timing: { ack: number; ping: number } = { ack: 12_000, ping: 30_000 },
  ) {
    const retry = () => this.end('retrying')
    socket.on('close', retry)
    socket.on('error', retry)

    socket.on('open', () => {
      if (this.closed) return
      this.hooks.state('authenticating')
      void this.command('aibot_subscribe', { bot_id: botId, secret }).then(({ code }) => {
        if (this.closed) return
        if (code !== 0) {
          this.end(code === undefined ? 'retrying' : 'invalid')
          return
        }
        this.online = true
        this.misses = 0
        this.hooks.state('online')
        this.heartbeat = setInterval(() => {
          void this.command('ping').then(({ code: pingCode }) => {
            if (pingCode === 0) this.misses = 0
            else if (++this.misses >= 2) retry()
          })
        }, this.timing.ping)
      })
    })

    socket.on('message', (data: string | Buffer) => {
      if (this.closed) return
      const text = typeof data === 'string' ? data : Buffer.isBuffer(data) ? data.toString('utf8') : ''
      if (!text || text.length > 1024 * 1024) return
      let frame: any
      try {
        frame = JSON.parse(text)
      } catch {
        return
      }

      const requestId = frame?.headers?.req_id
      // 我们自己发出命令的应答
      if (!frame?.cmd && typeof requestId === 'string' && typeof frame.errcode === 'number') {
        this.pending.get(requestId)?.({ code: frame.errcode, body: frame.body })
        return
      }

      const body = frame?.body
      if (body?.aibotid !== botId) return
      if (frame.cmd === 'aibot_event_callback' && body.event?.eventtype === 'disconnected_event') {
        this.end('taken')
        return
      }
      if (!this.online || frame.cmd !== 'aibot_msg_callback' || 'compat_info' in body) return

      const user = body.from?.userid
      if (
        typeof user !== 'string' || !user.trim() ||
        typeof body.msgid !== 'string' || !body.msgid.trim() ||
        typeof requestId !== 'string' || !requestId.trim()
      ) {
        return
      }

      let address: WeComAddress
      if (body.chattype === 'group' && typeof body.chatid === 'string' && body.chatid.trim()) {
        address = { type: 2, chatId: body.chatid }
      } else if (body.chattype === 'single' && !body.chatid) {
        address = { type: 1, chatId: user }
      } else {
        return
      }

      const content = extractWeComContent(body, address.type === 1)
      if (!content) return
      this.hooks.message({
        sender: user,
        address,
        id: body.msgid,
        text: content.text,
        resources: content.resources,
        request: requestId,
        received: Date.now(),
      })
    })
  }

  /** 发送一条命令并等待应答；超时返回空应答（code undefined = 结果未知） */
  command(cmd: string, body?: Record<string, unknown>, requestId: string = randomUUID()): Promise<Ack> {
    if (this.closed || this.pending.has(requestId)) return Promise.resolve({})
    return new Promise((resolve) => {
      const finish = (ack: Ack = {}) => {
        clearTimeout(timeout)
        this.pending.delete(requestId)
        resolve(ack)
      }
      const timeout = setTimeout(() => finish(), this.timing.ack)
      this.pending.set(requestId, finish)
      try {
        this.socket.send(Buffer.from(JSON.stringify({ cmd, headers: { req_id: requestId }, body }), 'utf8'))
      } catch {
        finish()
        this.end('retrying')
      }
    })
  }

  /** 投递前校验连接与 24 小时回复时效 */
  private check(address: WeComAddress, reply?: WeComReply): void {
    const replyExpired = reply && (
      reply.address.chatId !== address.chatId ||
      reply.address.type !== address.type ||
      Date.now() - reply.received >= REPLY_WINDOW_MS
    )
    if (!this.online || this.closed || !address.chatId.trim() || replyExpired) {
      this.hooks.delivery('failed')
      throw new Error('企微消息无法发送，请检查连接和回复时限。')
    }
  }

  /** 发送 Markdown 文本（超长自动分段） */
  async send(address: WeComAddress, text: string, reply?: WeComReply): Promise<void> {
    for (const part of markdownParts(text)) {
      if (!part) continue
      if (Buffer.byteLength(part) > 20480) throw new Error('企微消息长度不符合要求。')
      await this.deliver(address, { msgtype: 'markdown', markdown: { content: part } }, reply)
      // 只有首段可以沿用原消息的 req_id 回复，后续段改为主动推送
      reply = undefined
    }
  }

  /** 上传并发送素材 */
  async sendFile(address: WeComAddress, file: WeComFile, reply?: WeComReply): Promise<void> {
    this.check(address, reply)
    let uncertain = false
    let media
    try {
      media = await uploadWeComMedia(file, async (cmd, body) => {
        if (this.closed) throw new Error('企微连接已失效。')
        const { code, body: ack } = await this.command(cmd, body)
        if (code === undefined) uncertain = true
        if (code !== 0) throw new Error('企微素材上传被拒绝。')
        return ack
      })
    } catch (error) {
      if (!this.closed) this.hooks.delivery('failed')
      if (uncertain) throw new WeComUploadFailed('企微附件上传失败，上传回执超时。')
      throw new WeComUploadFailed(error instanceof Error ? error.message : '企微附件上传失败。')
    }
    await this.deliver(address, media, reply)
  }

  private async deliver(
    address: WeComAddress,
    body: Record<string, unknown>,
    reply?: WeComReply,
  ): Promise<void> {
    this.check(address, reply)
    const { code } = reply
      ? await this.command('aibot_respond_msg', body, reply.request)
      : await this.command('aibot_send_msg', { ...body, chatid: address.chatId, chat_type: address.type })
    this.hooks.delivery(code === 0 ? 'accepted' : code === undefined ? 'unknown' : 'rejected')
    if (code === undefined) throw new WeComDeliveryUnknown('企微投递结果未知，请勿重复发送。')
    if (code !== 0) throw new Error('企微未受理消息。')
  }

  private end(reason: WeComEndReason): void {
    if (this.closed) return
    this.stop()
    this.hooks.end(reason)
  }

  /** 主动关闭：清理心跳与挂起命令，不触发 end 回调 */
  stop(): void {
    if (this.closed) return
    this.closed = true
    if (this.heartbeat) clearInterval(this.heartbeat)
    for (const finish of this.pending.values()) finish()
    this.pending.clear()
    try {
      this.socket.close()
    } catch {
      // 忽略关闭异常
    }
  }
}
