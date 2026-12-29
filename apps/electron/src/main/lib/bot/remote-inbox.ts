/**
 * 远端/对等进来的待处理消息收件箱（Stage D 强行移植 · 对齐官方 BOT_IPC.incoming）
 *
 * 官方 slice：`src/main/lib/bot/remote-inbox.ts` 的 `RemoteInbox`（main.cjs L41883）。
 * 它是一个**内存态**队列：远端通道（企业微信 / 钉钉 / 微信…）把消息投给某个 Bot 时
 * `begin()` 落一行，Bot 回合消费完 `finish()` 撤行；渲染端用
 * `proma-bot:incoming` 读列表、靠 `proma-bot:incoming-changed` 推送刷新。
 *
 * 去云化：官方 owner 来自云账号（noticeOwner/requireUserId），本地 owner 恒
 * `LOCAL_BOT_OWNER`（由 bot-ipc.ts 注入）；`changed` 回调直接推 Bot 窗口，
 * 不再比对 getCloudSessionRevision。本地目前还没有将 IM 桥接消息投进 Bot 引擎的
 * 生产方（bridges 走桌面会话），所以这个队列通常为空 —— 队列、读取与推送契约先按
 * 官方语义就位，接线生产方时无需再改 IPC。
 */

import { randomUUID } from 'node:crypto'

/** 远端来源标记（官方 RemoteOrigin 的本地最小形状，字段全可选）。 */
export interface BotIncomingOrigin {
  platform: string
  chatType?: string
  userId?: string
  chatId?: string
}

/** 渲染端看到的一条待处理消息（官方 row.item）。 */
export interface BotIncomingItem {
  id: string
  botId: string
  text: string
  /** 已落到会话历史里的序号标识（官方 acceptRelay/accept 写入） */
  historyId?: string
  /** 由别的 Bot 转述过来的消息 */
  relayed?: boolean
  fromWeixin?: boolean
  remoteOrigin?: BotIncomingOrigin
}

/** begin() 的回执句柄：回合内更新文案、标记已入历史、结束即撤。 */
export interface BotIncomingTicket {
  update: (text: string) => void
  accept: (ordinal: number) => void
  finish: () => void
}

/** 消息目标 Bot（官方 target = { ownerId, botId }）。 */
export interface BotIncomingTarget {
  ownerId: string
  botId: string
}

/** 远端连接标识（disconnect 用它清掉该连接的所有未读行；官方用 Symbol() 做唯一身份）。 */
export type BotIncomingSource = object | symbol

/**
 * 内存待处理队列（官方 RemoteInbox 的本地等价实现，行为逐条对齐）：
 * read / begin / acceptRelay / disconnect / remove / clear。
 */
export class BotRemoteInbox {
  private readonly rows = new Map<string, { ownerId: string; source: BotIncomingSource; item: BotIncomingItem }>()

  private readonly dirty = new Set<string>()

  constructor(private readonly changed: (owner: string) => void) {}

  /** 官方 inbox.read(owner)：只回本 owner 的消息本体。 */
  read(owner: string): BotIncomingItem[] {
    return Array.from(this.rows.values()).filter((row) => row.ownerId === owner).map((row) => row.item)
  }

  /** 同一 owner 在一次微任务里只推一次变更（官方 invalidate 的去抖）。 */
  private invalidate(owner: string): void {
    if (this.dirty.has(owner)) return
    this.dirty.add(owner)
    queueMicrotask(() => {
      if (!this.dirty.delete(owner)) return
      try {
        this.changed(owner)
      } catch {
        // 推送失败不影响队列状态（渲染端仍有轮询兜底）
      }
    })
  }

  /** 新消息进队；返回该回合使用的更新句柄。 */
  begin(target: BotIncomingTarget, source: BotIncomingSource, text: string, relayed?: boolean, remoteOrigin?: BotIncomingOrigin, fromWeixin?: boolean): BotIncomingTicket {
    const id = randomUUID()
    let item: BotIncomingItem = {
      id,
      botId: target.botId,
      text,
      ...(fromWeixin ? { fromWeixin } : {}),
      ...(remoteOrigin ? { remoteOrigin } : {}),
      ...(relayed ? { relayed } : {}),
    }
    const row = { ownerId: target.ownerId, source, item }
    this.rows.set(id, row)
    this.invalidate(target.ownerId)
    const update = (change: Partial<BotIncomingItem>): void => {
      if (!this.rows.has(id)) return
      item = { ...item, ...change }
      row.item = item
      this.invalidate(target.ownerId)
    }
    return {
      update: (text2: string): void => {
        if (item.text !== text2) update({ text: text2 })
      },
      accept: (ordinal: number): void => update({ historyId: `msg_${ordinal + 1}` }),
      finish: (): void => {
        if (this.rows.delete(id)) this.invalidate(target.ownerId)
      },
    }
  }

  /** 同名同文也按实际写入顺序逐条交接；重复投影同一条历史不再消耗气泡（官方 acceptRelay）。 */
  acceptRelay(owner: string, botId: string, text: string, ordinal: number): void {
    const historyId = `msg_${ordinal + 1}`
    const rows = Array.from(this.rows.values()).filter((row) => row.ownerId === owner && row.item.botId === botId && row.item.relayed)
    if (rows.some((row) => row.item.historyId === historyId)) return
    const row = rows.find((item) => !item.item.historyId && item.item.text === text)
    if (!row) return
    row.item = { ...row.item, historyId }
    this.invalidate(owner)
  }

  /** 远端连接断开：该连接的消息全部撤下。 */
  disconnect(source: BotIncomingSource): void {
    for (const [id, row] of this.rows) {
      if (row.source === source) {
        this.rows.delete(id)
        this.invalidate(row.ownerId)
      }
    }
  }

  /** 删除 Bot 时清掉它的待处理消息。 */
  remove(owner: string, botId: string): void {
    for (const [id, row] of this.rows) {
      if (row.ownerId === owner && row.item.botId === botId) {
        this.rows.delete(id)
        this.invalidate(owner)
      }
    }
  }

  clear(): void {
    this.rows.clear()
    this.dirty.clear()
  }
}
