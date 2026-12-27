/**
 * 压缩冷却（Stage D 强行移植 · D7 周边）
 *
 * 官方 slice：`src/main/lib/bot/compaction-cooldown.ts`（stageD 有切片）。
 * main-compaction 与 pi-session 的 hooks.beginCompaction 消费本模块。
 *
 * 本地差异（如实标注）：
 * - 官方 `COOLING_LIMIT` 是中文完整句（slice L57）；D2 `bot-turn-constants.ts`
 *   里同名常量值是 'Context cooling'（pi-session 错误判定用），两者语义不同，
 *   本文件用 `CONTEXT_COOLING_MESSAGE` 保留官方中文句，不动 D2 文件。
 * - `checkCoolingContext` 官方 import `@earendil-works/pi-ai/compat.isContextOverflow`，
 *   本地该子路径是否存在未验证（未 grep 到引用），按"核心 + 桩"降级为
 *   token 估算 ≥ 窗口的启发式判定。TODO(D8)：确认 pi-ai/compat 后换真判定。
 */

import { COOLING_LIMIT } from './bot-turn-constants'

/** 压缩失败标记的自定义条目类型（官方 FAILURE，逐字保留）。 */
export const COMPACTION_FAILURE_ENTRY = 'proma-bot-compaction-failed'

/** 冷却期至少等待的新回复数（官方 WAIT_RESPONSES = 10）。 */
export const COOLING_WAIT_RESPONSES = 10

/** 上下文已满且压缩未恢复的用户可读文案（官方 COOLING_LIMIT 中文句）。 */
export const CONTEXT_COOLING_MESSAGE = '上下文已满且压缩尚未恢复，请切换到更大窗口的模型或新建会话。'

const inFlight = new Set<string>()

/** 当前会话是否处于压缩冷却期（沿 leaf→parent 回溯，官方 coolingDown 移植）。 */
export function coolingDown(manager: any): boolean {
  let completed = 0
  for (let entry = manager.getLeafEntry(); entry; entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined) {
    if (entry.type === 'compaction') return false
    if (entry.type === 'custom' && entry.customType === COMPACTION_FAILURE_ENTRY) return true
    if (entry.type !== 'message' || entry.message.role !== 'assistant') continue
    if (entry.message.stopReason !== 'stop' && entry.message.stopReason !== 'toolUse') continue
    if (++completed >= COOLING_WAIT_RESPONSES) return false
  }
  return false
}

/**
 * 开始一次压缩：同一会话文件同时只允许一个；失败时落自定义标记条目
 * （让 coolingDown 知道"刚失败过"）。返回 finish(failed) 释放句柄。
 */
export function beginCompaction(manager: any, signal: AbortSignal): ((failed: boolean) => void) | undefined {
  const key = manager.getSessionFile() ?? manager.getSessionId()
  if (signal.aborted || inFlight.has(key) || coolingDown(manager)) return
  inFlight.add(key)
  const release = () => {
    inFlight.delete(key)
  }
  signal.addEventListener('abort', release, { once: true })
  return (failed: boolean) => {
    if (signal.aborted) return
    signal.removeEventListener('abort', release)
    release()
    if (failed) manager.appendCustomEntry(COMPACTION_FAILURE_ENTRY)
  }
}

/**
 * 冷却期内继续对话前的闸门：上下文确实超窗才抛错（官方实现，pi-ai 判定降级为
 * token≥窗口 启发式，见文件头差异说明）。session: BotPiSession 边界（any）。
 */
export async function checkCoolingContext(session: any, contextWindow?: number): Promise<void> {
  const manager = session.sessionManager
  if (!coolingDown(manager)) return
  if (contextWindow) {
    const sdk: any = await import('@earendil-works/pi-coding-agent')
    const tokens = session.getContextUsage()?.tokens
      ?? manager.buildSessionProjection().messages.reduce((sum: number, message: any) => sum + sdk.estimateTokens(message), 0)
    if (tokens >= contextWindow) throw new Error(COOLING_LIMIT)
  }
  for (let entry = manager.getLeafEntry(); entry; entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined) {
    if (entry.type === 'compaction') break
    if (entry.type === 'custom' && entry.customType === COMPACTION_FAILURE_ENTRY) continue
    if (entry.type !== 'message' || entry.message.role !== 'assistant') continue
    const message = entry.message
    // 官方在这里用 isContextOverflow(message, contextWindow)；本地无该导出，
    // 降级：只有"错误/中断"的助手消息继续回溯，其余视为已恢复。
    if (message.stopReason !== 'error' && message.stopReason !== 'aborted') break
  }
}
