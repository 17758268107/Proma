/**
 * 企业微信 Bridge（单 Bot 实例）
 *
 * 核心职责：
 * - 维持一个企业微信智能机器人的长连接（aibot_subscribe + ping 心跳）
 * - 入站消息（含图片/文件/视频附件）路由到 Proma Agent
 * - Agent 回复优先沿用原消息 req_id 回复，超时后改为主动推送
 *
 * 与钉钉/飞书保持一致的多 Bot 结构，由 WeComBridgeManager 统一调度。
 */

import { createHash } from 'node:crypto'
import { BrowserWindow } from 'electron'
import WebSocket from 'ws'
import type { WeComBotConfig, WeComBridgeState, WeComBotBridgeState } from '../../../types/wecom'
import { WECOM_IPC_CHANNELS } from '../../../types/wecom'
import { getDecryptedBotSecret } from './config'
import { WECOM_ENDPOINT, WeComSocket, type WeComAddress, type WeComInboundMessage, type WeComReply } from './socket'
import { receiveWeComMedia } from './media'
import { BridgeCommandHandler, type BridgeAttachment } from '../bridge-command-handler'
import { getAgentWorkspace } from '../agent-workspace-manager'
import { saveFileToSession } from '../bridge-attachment-utils'
import { getWeComBotBindingsPath } from '../config-paths'
import { createJsonBridgeChatBindingStore } from '../bridge-binding-store'
import { redactSensitiveLogText, redactSensitiveLogValue } from '../bridge-log-redaction'

/** 重连退避上限 */
const MAX_RETRY_DELAY = 60_000
/** 去重集合上限（企微可能重复投递同一 msgid） */
const MAX_SEEN = 2048

export class WeComBridge {
  private socket: WeComSocket | null = null
  private state: WeComBridgeState = { status: 'disconnected' }
  private botConfig: WeComBotConfig

  /** 消息串行队列，避免同一 chatId 并发创建会话 */
  private messageQueue: Promise<void> = Promise.resolve()

  /** 已处理的企微 msgid，防止重复投递被当成新消息 */
  private readonly seen = new Set<string>()

  /** chatId → 回复上下文（首轮回复用 req_id，之后转主动推送） */
  private readonly replyTargets = new Map<string, WeComReply>()
  /** chatId → 会话地址，供无上下文的主动推送使用 */
  private readonly addresses = new Map<string, WeComAddress>()

  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private attempt = 0

  private readonly commandHandler: BridgeCommandHandler

  constructor(botConfig: WeComBotConfig) {
    this.botConfig = botConfig
    this.commandHandler = new BridgeCommandHandler({
      platformName: `企业微信-${botConfig.name}`,
      adapter: {
        sendText: async (chatId, text, meta) => {
          if (!this.socket || this.state.status !== 'connected') {
            console.warn(`[企微 Bridge/${botConfig.name}] 无法回复：连接未就绪`)
            return
          }
          const address = this.addresses.get(chatId)
          if (!address) {
            console.warn(`[企微 Bridge/${botConfig.name}] 无法回复：缺少会话地址 ${chatId.slice(0, 8)}...`)
            return
          }
          const reply = this.replyTargets.get(chatId)
          this.replyTargets.delete(chatId)
          try {
            await this.socket.send(address, text, reply)
          } catch (error) {
            console.error(
              `[企微 Bridge/${botConfig.name}] 发送失败:`,
              redactSensitiveLogText(error instanceof Error ? error.message : String(error)),
            )
          }
        },
      },
      getDefaultWorkspaceId: () => this.botConfig.defaultWorkspaceId,
      bindingStore: createJsonBridgeChatBindingStore(
        getWeComBotBindingsPath(botConfig.id),
        `企微 Bridge/${botConfig.name}`,
      ),
      onWorkspaceSwitched: async (workspaceId) => {
        const { saveWeComBotConfig } = await import('./config')
        saveWeComBotConfig({
          id: this.botConfig.id,
          name: this.botConfig.name,
          enabled: this.botConfig.enabled,
          botId: this.botConfig.botId,
          defaultWorkspaceId: workspaceId,
        })
        this.botConfig = { ...this.botConfig, defaultWorkspaceId: workspaceId }
      },
    })
  }

  getStatus(): WeComBridgeState {
    return { ...this.state }
  }

  /** 在删除项目时清理指向其会话的聊天绑定 */
  removeBindingsForDeletedWorkspace(workspaceId: string, sessionIds: Iterable<string>): number {
    return this.commandHandler.removeBindingsForDeletedWorkspace(workspaceId, sessionIds)
  }

  /** 建立连接 */
  async start(): Promise<void> {
    if (!this.botConfig.botId) throw new Error('请先配置企业微信机器人 ID')
    const secret = getDecryptedBotSecret(this.botConfig.id)
    if (!secret) throw new Error('请先配置企业微信机器人 Secret')

    this.stop()
    this.attempt = 0
    this.updateStatus({ status: 'connecting' })
    this.open(secret)
  }

  /** 停止连接并清理状态 */
  stop(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.socket?.stop()
    this.socket = null
    this.commandHandler.unsubscribe()
    this.replyTargets.clear()
    this.addresses.clear()
    this.seen.clear()
    this.messageQueue = Promise.resolve()
    this.updateStatus({ status: 'disconnected' })
    console.log(`[企微 Bridge/${this.botConfig.name}] 已停止`)
  }

  /** 用给定凭据做一次订阅握手，验证凭据是否可用（不影响运行中的连接） */
  static testConnection(botId: string, secret: string): Promise<{ success: boolean; message: string }> {
    return new Promise((resolve) => {
      const ws = new WebSocket(WECOM_ENDPOINT)
      let settled = false
      let socket: WeComSocket | null = null
      const finish = (result: { success: boolean; message: string }) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket?.stop()
        resolve(result)
      }
      const timer = setTimeout(() => finish({
        success: false,
        message: '连接超时：请检查网络，并确认已在企业微信后台开启机器人长连接。',
      }), 20_000)

      socket = new WeComSocket(ws, botId, secret, {
        state: (next) => {
          if (next === 'online') finish({ success: true, message: '连接成功！企业微信机器人已订阅。' })
        },
        end: (reason) => finish({
          success: false,
          message: reason === 'invalid'
            ? '连接失败：机器人 ID 或 Secret 不正确。'
            : reason === 'taken'
              ? '连接失败：该机器人已在其它位置连接。'
              : '连接失败：无法连接企微长连接服务。',
        }),
        delivery: () => {},
        message: () => {},
      }, { ack: 15_000, ping: 30_000 })
    })
  }

  // ===== 内部实现 =====

  private open(secret: string): void {
    const ws = new WebSocket(WECOM_ENDPOINT)
    const socket = new WeComSocket(ws, this.botConfig.botId, secret, {
      state: (next) => {
        if (next === 'online') {
          this.attempt = 0
          this.commandHandler.subscribe()
          this.updateStatus({ status: 'connected', connectedAt: Date.now(), errorMessage: undefined })
          console.log(`[企微 Bridge/${this.botConfig.name}] 长连接已就绪`)
        } else {
          this.updateStatus({ status: 'connecting' })
        }
      },
      end: (reason) => {
        this.socket = null
        this.commandHandler.unsubscribe()
        if (reason === 'retrying') {
          this.scheduleReconnect(secret)
          return
        }
        const errorMessage = reason === 'taken'
          ? '该机器人已在其它位置连接，本机会话已暂停。'
          : '机器人 ID 或 Secret 校验失败，请重新填写凭据。'
        this.updateStatus({ status: 'error', errorMessage })
        console.error(`[企微 Bridge/${this.botConfig.name}] 连接终止: ${reason}`)
      },
      delivery: (result) => {
        if (result === 'failed' || result === 'rejected' || result === 'unknown') {
          console.warn(`[企微 Bridge/${this.botConfig.name}] 投递结果: ${result}`)
        }
      },
      message: (message) => {
        this.enqueue(message)
      },
    })
    this.socket = socket
  }

  private scheduleReconnect(secret: string): void {
    if (this.reconnectTimer) return
    const delay = Math.min(MAX_RETRY_DELAY, 1500 * 2 ** this.attempt + Math.random() * 1000)
    this.attempt = Math.min(6, this.attempt + 1)
    this.socket?.stop()
    this.socket = null
    this.updateStatus({ status: 'connecting', errorMessage: '连接中断，正在重连…' })
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.state.status !== 'connecting') return
      this.open(secret)
    }, delay)
  }

  private enqueue(message: WeComInboundMessage): void {
    this.messageQueue = this.messageQueue
      .then(() => this.process(message))
      .catch((error) => {
        console.error(`[企微 Bridge/${this.botConfig.name}] 处理消息失败:`, redactSensitiveLogValue(error))
      })
  }

  private async process(message: WeComInboundMessage): Promise<void> {
    const { type, chatId } = message.address
    const dedupeKey = createHash('sha256').update(JSON.stringify([type, chatId, message.id])).digest('hex')
    if (this.seen.has(dedupeKey)) return
    this.seen.add(dedupeKey)
    if (this.seen.size > MAX_SEEN) {
      const oldest = this.seen.values().next().value
      if (oldest) this.seen.delete(oldest)
    }

    this.addresses.set(chatId, message.address)
    const reply: WeComReply = { address: message.address, request: message.request, received: message.received }
    const notice = async (text: string): Promise<void> => {
      try {
        await this.socket?.send(message.address, text, reply)
      } catch (error) {
        console.warn(
          `[企微 Bridge/${this.botConfig.name}] 提示消息发送失败:`,
          redactSensitiveLogText(error instanceof Error ? error.message : String(error)),
        )
      }
    }

    let attachments: BridgeAttachment[] = []
    if (message.resources.length > 0) {
      try {
        const files = await receiveWeComMedia(message.resources)
        const binding = this.commandHandler.ensureBinding(chatId)
        const workspace = binding ? getAgentWorkspace(binding.workspaceId) : undefined
        if (!binding || !workspace) {
          console.warn(`[企微 Bridge/${this.botConfig.name}] 未设置项目，${files.length} 个附件未保存`)
          await notice('⚠️ 当前未设置项目，无法保存附件。请先在 Proma 中选择项目。')
          return
        }
        attachments = files.map((file) => ({
          absolutePath: saveFileToSession(workspace.slug, binding.sessionId, file.name, file.bytes),
          label: file.name,
          kind: file.mimeType.startsWith('image/') ? ('image' as const) : ('file' as const),
        }))
      } catch (error) {
        console.error(`[企微 Bridge/${this.botConfig.name}] 附件接收失败:`, redactSensitiveLogValue(error))
        await notice('企微附件接收失败，请检查附件大小或重新发送。')
        return
      }
    }

    // 单聊补上来源标识，避免和 Agent 自己在 Proma 里发的消息混淆。
    const text = type === 2 ? message.text : `[企业微信 · 单聊] ${message.text}`
    this.replyTargets.set(chatId, reply)
    await this.commandHandler.handleIncomingMessage(chatId, text, undefined, attachments)
  }

  private updateStatus(partial: Partial<WeComBridgeState>): void {
    this.state = { ...this.state, ...partial }
    const botState: WeComBotBridgeState = {
      ...this.state,
      botId: this.botConfig.id,
      botName: this.botConfig.name,
    }
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(WECOM_IPC_CHANNELS.STATUS_CHANGED, botState)
      }
    }
  }
}
