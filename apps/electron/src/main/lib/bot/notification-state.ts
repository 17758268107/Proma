/**
 * 来信账本状态机（Stage D 强行移植 · D7 周边）
 *
 * 官方 slice：`src/main/lib/bot/notification-state.ts`（stageD 有切片，
 * 逐函数移植）。notices.json 私有原子落盘、v1→v2 迁移、损坏保留 .bak、
 * seen 环形修剪（钉住 pending 汇报事件）、"当前可见即已读倾向"抑制横幅、
 * 点击意图 takeTarget 防越权跳转。宿主全部注入（notification-center 装配）。
 */

import { mkdirSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { writePrivateFileAtomic } from './routine-archive'

/** 通知类型（官方 BODY 键集，正文文案逐字保留）。 */
export const NOTICES_BODY = {
  progress: '有一条新进展',
  reply: '有一条新回复',
  completed: '任务已完成',
  failed: '任务未完成，点开查看原因',
  question: '有一个问题等你回答',
  approval: '有一项请求等你确认',
} as const

export type NoticeKind = keyof typeof NOTICES_BODY

/** seen 保留窗口（官方 KEEP=256；超 2×KEEP 且 %KEEP==1 时修剪）。 */
const KEEP = 256

const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0

/** Bot 最新通知目标（sequence 单调、可带跳转条目）。 */
export interface NoticeTarget {
  botId: string
  sequence: number
  itemId?: string
  requestId?: string
}

interface BotLedger {
  latest: NoticeTarget
  read: number
  seen: string[]
}

interface NoticeLedger {
  version: 1 | 2
  sequence: number
  bots: Record<string, BotLedger>
}

/** receive() 入参。 */
export interface NoticeInput {
  ownerId: string
  botId: string
  kind: NoticeKind
  eventId: string
  itemId?: string
  requestId?: string
  messageCount?: number
}

/** 宿主注入面（notification-center 提供实现）。 */
export interface NoticeStateHost {
  session: () => { ownerId: string | null; revision: number; notifications: boolean }
  directory: (owner: string) => string
  botName: (owner: string, botId: string) => string
  pendingReportEvents: (owner: string, botId: string) => Set<string>
  windowView: () => { document: string; focused: boolean } | null
  playSound: () => void
  banner: (title: string, body: string, click: () => void) => void
  open: () => Promise<unknown>
  changed: () => void
  targetReady: () => void
}

interface SessionView {
  ownerId: string
  revision: number
  botId: string
  document: string
}

interface ClickIntent {
  ownerId: string
  revision: number
  target: NoticeTarget
}

/** v1/v2 账本解析（非法结构即抛；v1 读位置回退一位，官方 parseLedger）。 */
function parseLedger(raw: string): NoticeLedger {
  const data = JSON.parse(raw) as NoticeLedger
  if ((data?.version !== 1 && data?.version !== 2) || !positive(data.sequence) || !data.bots || Array.isArray(data.bots) || typeof data.bots !== 'object' || !Object.entries(data.bots).every(([id, c]) => /^bot_[0-9a-f]{8}$/.test(id)
    && c?.latest?.botId === id && positive(c.latest.sequence) && c.latest.sequence <= data.sequence
    && Number.isSafeInteger(c.read) && c.read >= 0 && c.read <= c.latest.sequence
    && Array.isArray(c.seen) && c.seen.every((e) => typeof e === 'string'))) {
    throw new Error('通知记录格式无效。')
  }
  if (data.version === 1) {
    for (const c of Object.values(data.bots)) if (c.read < c.latest.sequence) c.read = c.latest.sequence - 1
    data.version = 2
  }
  return data
}

/** 读盘：ENOENT 开空账本；损坏默认留 .bak 重来（strict 时抛）。 */
function restore(file: string, strict = false): NoticeLedger {
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 2, sequence: 0, bots: {} }
    throw error
  }
  try {
    return parseLedger(raw)
  } catch {
    if (strict) throw new Error('通知记录损坏，已保留原文本。请修复后重试。')
    try {
      renameSync(file, `${file}.bak`)
    } catch { /* 尽力而为 */ }
    console.warn('[Proma Bot] 通知记录损坏，尝试保留 .bak 后从空账本重新开始。')
    return { version: 2, sequence: 0, bots: {} }
  }
}

/** 建来信账本状态机（官方 createNoticeState 全量移植）。 */
export function createNoticeState(host: NoticeStateHost) {
  let cache: { file: string; data: NoticeLedger } | null = null
  let view: SessionView | null = null
  let pending: ClickIntent | null = null

  const access = (ownerId: string) => {
    const session = host.session()
    if (!ownerId || session.ownerId !== ownerId) throw new Error('登录账号已变更，请重新打开 Proma Bot。')
    return session
  }
  const current = (s: { ownerId: string | null; revision: number } | null, now: { ownerId: string | null; revision: number }) =>
    !!s && s.ownerId === now.ownerId && s.revision === now.revision
  const visible = (now: { ownerId: string | null; revision: number }, id: string) => {
    const window = host.windowView()
    return !!window?.focused && !!view && current(view, now) && view.document === window.document && view.botId === id
  }
  const ledger = (owner: string) => {
    const file = join(host.directory(owner), 'notices.json')
    if (cache?.file !== file) cache = { file, data: restore(file) }
    return cache.data
  }
  const save = (owner: string, data: NoticeLedger) => {
    const directory = host.directory(owner)
    const file = join(directory, 'notices.json')
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    writePrivateFileAtomic(file, JSON.stringify(data))
    cache = { file, data }
    host.changed()
  }
  const validClick = (owner: string, botId: string, session: { ownerId: string | null; revision: number }) => {
    try {
      if (!current(session, access(owner))) return false
      host.botName(owner, botId)
      return true
    } catch {
      return false
    }
  }

  return {
    /** 收到一条活动通知：写账本 + 提示音/横幅（可见窗口抑制）。 */
    receive(input: NoticeInput): void {
      const { ownerId, botId, eventId } = input
      const session = { ...host.session() }
      if (!ownerId || session.ownerId !== ownerId || !eventId || !Object.hasOwn(NOTICES_BODY, input.kind)) return
      const title = host.botName(ownerId, botId)
      const data = ledger(ownerId)
      const prior = data.bots[botId]
      if (prior?.seen.includes(eventId)) return
      const sequence = (prior?.latest.sequence ?? 0) + (positive(input.messageCount) ? input.messageCount : 1)
      if (!positive(sequence)) throw new Error('Bot 通知序号超出范围。')
      const target: NoticeTarget = { botId, sequence, ...(input.itemId ? { itemId: input.itemId } : {}), ...(input.requestId ? { requestId: input.requestId } : {}) }
      let seen = [...prior?.seen ?? [], eventId]
      if (seen.length > KEEP * 2 && seen.length % KEEP === 1) {
        const pinned = host.pendingReportEvents(ownerId, botId)
        seen = [...seen.slice(0, -KEEP).filter((id) => pinned.has(id)), ...seen.slice(-KEEP)]
      }
      save(ownerId, { ...data, sequence: Math.max(data.sequence, sequence), bots: { ...data.bots, [botId]: { latest: target, read: prior?.read ?? 0, seen } } })
      if (!session.notifications || !['reply', 'completed', 'failed'].includes(input.kind)) return
      try {
        host.playSound()
      } catch (error) {
        console.warn('[Proma Bot] 播放来信提示音失败', error)
      }
      if (visible(session, botId)) return
      try {
        host.banner(title, NOTICES_BODY[input.kind], () => {
          if (!validClick(ownerId, botId, session)) return
          const intent: ClickIntent = { ownerId, revision: session.revision, target }
          pending = intent
          void host.open().then(() => {
            if (pending === intent && validClick(ownerId, botId, session)) host.targetReady()
          }).catch((error) => {
            if (pending === intent) pending = null
            console.warn('[Proma Bot] 打开通知目标失败', error)
          })
        })
      } catch (error) {
        console.warn('[Proma Bot] 系统来信通知不可用', error)
      }
    },
    /** 各 Bot 未读（sequence + 计数）。 */
    unread(ownerId: string): Record<string, { sequence: number; count: number }> {
      access(ownerId)
      return Object.fromEntries(Object.entries(ledger(ownerId).bots)
        .filter(([, c]) => c.read < c.latest.sequence)
        .map(([id, c]) => [id, { sequence: c.latest.sequence, count: c.latest.sequence - c.read }]))
    },
    /** 未读的完整跳转目标（渲染端列表点击用）。 */
    unreadTargets(ownerId: string): Record<string, NoticeTarget> {
      access(ownerId)
      return Object.fromEntries(Object.entries(ledger(ownerId).bots)
        .filter(([, c]) => c.read < c.latest.sequence)
        .map(([id, c]) => [id, { ...c.latest }]))
    },
    /** 删 Bot 后销账：重读最新磁盘账本，不用旧缓存回写。 */
    forget(ownerId: string, botId: string): void {
      const file = join(host.directory(ownerId), 'notices.json')
      const data = restore(file, true)
      if (Object.hasOwn(data.bots, botId)) {
        delete data.bots[botId]
        writePrivateFileAtomic(file, JSON.stringify(data))
      }
      cache = { file, data }
      if (view?.ownerId === ownerId && view.botId === botId) view = null
      if (pending?.ownerId === ownerId && pending.target.botId === botId) pending = null
      try {
        host.changed()
      } catch { /* 通知尽力而为 */ }
    },
    /** 渲染端上报"正在看哪个 Bot"（null = 离开会话页）。 */
    setView(ownerId: string, botId: string | null): void {
      const session = access(ownerId)
      const window = host.windowView()
      if (botId !== null) host.botName(ownerId, botId)
      view = botId && window ? { ownerId, revision: session.revision, botId, document: window.document } : null
    },
    /** 用户读到第 through 条；必须"当前可见"才允许记账。 */
    read(ownerId: string, botId: string, through: number): boolean {
      const session = access(ownerId)
      if (!positive(through) || !visible(session, botId)) return false
      const data = ledger(ownerId)
      const c = data.bots[botId]
      if (!c || through > c.latest.sequence) return false
      if (through <= c.read) return true
      save(ownerId, { ...data, bots: { ...data.bots, [botId]: { ...c, read: through } } })
      return true
    },
    /** 横幅点击意图领取（窗口就绪后跳转一次即清）。 */
    takeTarget(ownerId: string): NoticeTarget | null {
      access(ownerId)
      const intent = pending
      pending = null
      return intent && validClick(ownerId, intent.target.botId, intent) ? { ...intent.target } : null
    },
  }
}

export type NoticeState = ReturnType<typeof createNoticeState>
