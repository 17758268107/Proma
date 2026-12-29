/**
 * Bot 回合来源标识（Stage D 强行移植 · D1 基础层）
 *
 * 从 slice `main-bot-service.ts` 的 runTurn 分支反推：
 * `source2 === "user" | "initial" | "intro" | "reminder"`，任务汇报投递时
 * source 是对象（`typeof source2 === "object"` 且有 `taskId`/`report`，
 * deliver(source) 入参 L268-325），委托回合归一为 "delegated"（L802）。
 */

import type { TaskOutboxReport, TaskRoutineSource } from './task'

/** 文本回合的来源：用户输入 / Bot 初始指令 / 自我介绍 / 例行提醒 / 任务汇报回投。 */
export type BotTurnOrigin = 'user' | 'initial' | 'intro' | 'reminder' | 'task-report' | 'delegated'

/** 任务汇报投递作为回合来源时的形状（main-bot-service deliver 入参） */
export interface BotTurnDeliverySource {
  taskId: string
  report: TaskOutboxReport
  /** 汇报来源（可能覆盖 task.routine） */
  routine?: TaskRoutineSource
  signal?: AbortSignal
  /** 交付确认令牌（reportReceipt 校验用） */
  marker?: string
  /** 投递前复核连接/目录未变更 */
  assertDelivery?: () => void
  /** 消息已写入会话后的回调（拿到锚点消息号） */
  received?: (message: number) => void
}

/** runTurn / createMainTurn 接受的回合来源 */
export type BotTurnSource = BotTurnOrigin | BotTurnDeliverySource
