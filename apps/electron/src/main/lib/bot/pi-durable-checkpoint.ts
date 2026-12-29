/**
 * pi-durable 持久化 checkpoint 层（批 D · 最小可行接入）
 *
 * 背景：pi-durable 的 Harness 是自包含 agent 运行时（自带模型请求、工具调度、
 * 任务图、checkpoint），与 Proma 现有 Bot 引擎的 Pi AgentSession 是两套不同架构。
 * 全量替换 Bot 引擎风险极高，因此这里只取 pi-durable 的**持久化内核**：
 *
 *   JsonlStorage（落盘） + createSession（事务） + defineDoc（结构化文档）
 *
 * 在现有 Pi AgentSession 之上叠加一层回合 checkpoint：每个 Bot 回合的开始与结束
 * 都写进 durable storage，进程死亡后可从 storage 扫描出未完成回合，为「死亡续跑」
 * 提供事实依据。不替换运行时、不接管工具调度、不改变现有消息流。
 *
 * 注意：pi-durable 1.12.0 依赖 @earendil-works/chord 1.12.0（已通过 package.json overrides 锁定）。
 * 为防止依赖缺失时拖垮整个应用，本模块使用动态 import() 加载 pi-durable，
 * 加载失败时优雅降级（checkpoint 不可用但不影响应用运行）。
 *
 * 接入点：pi-session.ts 的 openPiSession —— 在 send 前 beginTurn、回合结束后
 * completeTurn、dispose 时 close。恢复判定由调用方（main-bot-service）在打开会话时
 * 调 readInterruptedTurns 获取。
 */

import { join } from 'node:path'
import { mkdirSync } from 'node:fs'

/** 单条回合 checkpoint。phase=in_progress 表示回合开始但未正常结束（可能被中断）。 */
export interface TurnCheckpoint {
  /** Proma 侧的输入 UUID，作为回合唯一标识，用于配对 begin/complete。 */
  inputId: string
  phase: 'in_progress' | 'completed'
  /** 用户输入摘要（截断，避免大输入撑爆 storage）。 */
  inputSummary: string
  /** 回合开始时间（epoch ms）。 */
  startedAt: number
  /** 回合结束时间；in_progress 时为 0。 */
  endedAt: number
  /** 完成时的最终回复摘要（截断）。 */
  replySummary?: string
}

/** Bot checkpoint 句柄。与 Pi AgentSession 并行存在，不干涉其生命周期。 */
export interface BotCheckpoint {
  /** 开始一个回合，写入 in_progress checkpoint。 */
  beginTurn(inputId: string, inputText: string): Promise<void>
  /** 回合正常结束，将对应 in_progress 更新为 completed。 */
  completeTurn(inputId: string, replyText: string): Promise<void>
  /** 扫描未完成（in_progress）的回合，用于进程重启后的恢复判定。 */
  readInterruptedTurns(): Promise<TurnCheckpoint[]>
  /** 关闭底层 session 与 storage。 */
  close(): Promise<void>
}

const SUMMARY_LIMIT = 500

function summarize(text: string): string {
  return text.length > SUMMARY_LIMIT ? `${text.slice(0, SUMMARY_LIMIT)}…` : text
}

/** 内部句柄类型（延迟加载 pi-durable）。 */
interface DurableRuntime {
  createSession: (storage: any) => any
  defineDoc: (def: any) => any
  openNodeJsonlStorage: (dir: string, ctx: any) => Promise<any>
  TODO_CONTEXT: any
}

let runtimePromise: Promise<DurableRuntime | null> | null = null

/**
 * 动态加载 pi-durable 运行时。chord 子路径缺失等加载失败时返回 null，
 * checkpoint 功能降级为不可用，不影响应用运行。
 */
async function loadDurableRuntime(): Promise<DurableRuntime | null> {
  if (runtimePromise) return runtimePromise
  runtimePromise = (async () => {
    try {
      const piDurable = await import('@earendil-works/pi-durable')
      const { openNodeJsonlStorage } = await import('@earendil-works/pi-durable/storage/jsonl/node')
      const chordCtx = await import('@earendil-works/chord/context')
      return {
        createSession: piDurable.createSession,
        defineDoc: piDurable.defineDoc,
        openNodeJsonlStorage,
        TODO_CONTEXT: chordCtx.TODO_CONTEXT,
      }
    } catch (error) {
      console.warn('[bot] pi-durable 运行时加载失败，checkpoint 功能降级为不可用：', error)
      return null
    }
  })()
  return runtimePromise
}

/**
 * 打开（或创建）一个 Bot 会话的持久化 checkpoint 层。
 * pi-durable 加载失败时返回 null，调用方应据此降级。
 */
export async function openBotCheckpoint(dirs: { sessionDir: string }): Promise<BotCheckpoint | null> {
  const runtime = await loadDurableRuntime()
  if (!runtime) return null

  const durableDir = join(dirs.sessionDir, 'durable')
  mkdirSync(durableDir, { recursive: true })

  const storage = await runtime.openNodeJsonlStorage(durableDir, runtime.TODO_CONTEXT)
  const session = runtime.createSession(storage)
  const context = runtime.TODO_CONTEXT

  const BOT_CHECKPOINT_DOC = runtime.defineDoc({
    kind: 'proma.bot.turn-checkpoint',
    version: 1,
    scope: 'session',
    initial: () => ({ version: 1, turns: [] }),
    migrate: (value: any) => value,
    checkpointWhen: () => true,
  })

  const writeTurns = async (mutator: (turns: TurnCheckpoint[]) => void): Promise<void> => {
    await session.commit(async (tx: any) => {
      const draft = await tx.doc(BOT_CHECKPOINT_DOC)
      mutator(draft.turns)
    }, context)
  }

  return {
    async beginTurn(inputId, inputText) {
      await writeTurns((turns) => {
        turns.push({
          inputId,
          phase: 'in_progress',
          inputSummary: summarize(inputText),
          startedAt: Date.now(),
          endedAt: 0,
        })
      })
    },

    async completeTurn(inputId, replyText) {
      await writeTurns((turns) => {
        const turn = turns.find((t) => t.inputId === inputId && t.phase === 'in_progress')
        if (turn) {
          turn.phase = 'completed'
          turn.endedAt = Date.now()
          turn.replySummary = summarize(replyText)
        }
      })
    },

    async readInterruptedTurns() {
      const snapshot = await session.snapshot(BOT_CHECKPOINT_DOC, context)
      return (snapshot?.turns ?? []).filter((t: TurnCheckpoint) => t.phase === 'in_progress')
    },

    async close() {
      await session.close(context)
      await storage.close(context)
    },
  }
}
