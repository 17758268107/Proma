/**
 * 回合改动服务（Stage D 强行移植 · D7 周边）
 *
 * ⚠️ slice 缺失说明与 turn-changes-collector.ts 同源（官方是
 * `src/main/lib/turn-changes/*` 目录，无独立 service 模块头）。本文件是
 * **官方 index 命名面的本地注册表**：按会话 id 管 TurnRecorder，供 pi-session
 * `tool_execution_start` 事件与回合结束回调调用（对齐官方
 * `preExecuteTurnTool / finishTurnChanges / getTurnChanges / getTurnFileDiff /
 * disposeTurnChanges` 五个入口，命名取自 main.cjs `turn_changes_exports`）。
 * 消费方（活动面板"本次改动"折叠区、任务详情 diff 视图）由 D8 接线。
 */

import { TurnRecorder, compareText, type TurnFileChange } from './turn-changes-collector'

const recorders = new Map<string, TurnRecorder>()

function recorderFor(sessionId: string): TurnRecorder {
  let recorder = recorders.get(sessionId)
  if (!recorder) {
    recorder = new TurnRecorder()
    recorders.set(sessionId, recorder)
  }
  return recorder
}

/** 回合开始（官方 beginTurnChanges）。 */
export function beginTurnChanges(sessionId: string, key: string, cwd: string): void {
  recorderFor(sessionId).begin(key, cwd)
}

/** 工具执行前登记受影响路径（官方 preExecuteTurnTool；bash 由采集器内部忽略）。 */
export function preExecuteTurnTool(sessionId: string, toolName: string, input: unknown): void {
  recorderFor(sessionId).preExecute(toolName, input)
}

/** 回合结束，返回本回合改动（官方 finishTurnChanges）。 */
export function finishTurnChanges(sessionId: string): TurnFileChange[] {
  return recorderFor(sessionId).finish()
}

/** 上一回合改动（官方 getTurnChanges；未开始过返回空）。 */
export function getTurnChanges(sessionId: string): TurnFileChange[] {
  return recorders.get(sessionId)?.getTurnChanges() ?? []
}

/** 单文件回合前后文本 + 行级 diff（官方 getTurnFileDiff 扩展版）。 */
export function getTurnFileDiff(sessionId: string, relPath: string): { before?: string; after?: string; textDiff: string } | undefined {
  const entry = recorders.get(sessionId)?.getTurnFileDiff(relPath)
  if (!entry) return undefined
  return { ...entry, textDiff: compareText(entry.before, entry.after) }
}

/** 会话销毁时释放（官方 disposeTurnChanges）。 */
export function disposeTurnChanges(sessionId: string): void {
  recorders.delete(sessionId)
}
