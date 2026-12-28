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
 * 接入点：pi-session.ts 的 openPiSession —— 在 send 前 beginTurn、回合结束后
 * completeTurn、dispose 时 close。恢复判定由调用方（main-bot-service）在打开会话时
 * 调 readInterruptedTurns 获取。
 */

import { createSession } from '@earendil-works/pi-durable'
import { openNodeJsonlStorage } from '@earendil-works/pi-durable/storage/jsonl/node'
import { TODO_CONTEXT } from '@earendil-works/chord/context'
import type { Context } from '@earendil-works/chord'
import { defineDoc, type SessionDocToken } from '@earendil-works/pi-durable'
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

/** 会话级文档结构：保存本会话所有回合的 checkpoint。 */
interface BotCheckpointDoc {
  version: 1
  turns: TurnCheckpoint[]
}

/** defineDoc 返回的 token（session 作用域）。 */
const BOT_CHECKPOINT_DOC: SessionDocToken<BotCheckpointDoc> = defineDoc<BotCheckpointDoc>({
  kind: 'proma.bot.turn-checkpoint',
  version: 1,
  scope: 'session',
  initial: () => ({ version: 1, turns: [] }),
  migrate: (value) => value as BotCheckpointDoc,
  // 每次回合变更都落为完整 base，不做增量 delta，保证崩溃后可完整读回。
  checkpointWhen: () => true,
})

const SUMMARY_LIMIT = 500

function summarize(text: string): string {
  return text.length > SUMMARY_LIMIT ? `${text.slice(0, SUMMARY_LIMIT)}…` : text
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

/**
 * 打开（或创建）一个 Bot 会话的持久化 checkpoint 层。
 *
 * @param dirs.sessionDir Bot 会话目录；checkpoint storage 放在其下 `durable/` 子目录。
 */
export async function openBotCheckpoint(dirs: { sessionDir: string }): Promise<BotCheckpoint> {
  const durableDir = join(dirs.sessionDir, 'durable')
  mkdirSync(durableDir, { recursive: true })

  const storage = await openNodeJsonlStorage(durableDir, TODO_CONTEXT)
  const session = createSession(storage)
  const context: Context = TODO_CONTEXT

  const writeTurns = async (mutator: (turns: TurnCheckpoint[]) => void): Promise<void> => {
    await session.commit(async (tx) => {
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
      return (snapshot?.turns ?? []).filter((t) => t.phase === 'in_progress')
    },

    async close() {
      await session.close(context)
      await storage.close(context)
    },
  }
}
