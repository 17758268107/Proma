/**
 * Bot 例行任务结果写回模块
 *
 * 定时任务运行完成后，把运行摘要作为助手消息写回 Bot 主会话，
 * 让 Bot 的对话流持续累积例行执行结果（对齐 blog「定时任务的结果也会回到当前这个 Bot 里」）。
 *
 * 本模块只包含纯函数与落盘逻辑，不依赖 Electron，便于单元测试；
 * 渲染层广播由调度器在调用后完成。
 */

import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import {
  type Automation,
  type AutomationRun,
  type BotRecord,
  type SDKAssistantMessage,
  type SDKMessage,
} from '@proma/shared'
import { extractAssistantText } from './automation-notification-format'
import { readJsonFileSafe } from './safe-file'
import { getAgentSessionMessagesPath, getBotsPath } from './config-paths'

/** 读取 Bot 记录（避免依赖 bot-manager 的 electron 导入链，便于单元测试）。 */
function getBot(id: string): BotRecord | undefined {
  const data = readJsonFileSafe<{ bots: BotRecord[] }>(getBotsPath())
  if (!data || !Array.isArray(data.bots)) return undefined
  return data.bots.find((bot) => bot.id === id)
}

/** 读取会话的 SDKMessage JSONL（内联实现，避免引入 agent-session-manager 的依赖链）。 */
function readSessionSDKMessages(sessionId: string): SDKMessage[] {
  const filePath = getAgentSessionMessagesPath(sessionId)
  if (!existsSync(filePath)) return []
  try {
    const raw = readFileSync(filePath, 'utf-8')
    const lines = raw.split('\n').filter((line) => line.trim())
    return lines
      .map((line) => {
        try {
          return JSON.parse(line) as SDKMessage
        } catch {
          return undefined
        }
      })
      .filter((msg): msg is SDKMessage => msg !== undefined)
  } catch {
    return []
  }
}

/** 向会话 JSONL 追加一条 SDKMessage（内联实现，避免引入 agent-session-manager 的依赖链）。 */
function appendSessionSDKMessage(sessionId: string, message: SDKMessage): void {
  const filePath = getAgentSessionMessagesPath(sessionId)
  appendFileSync(filePath, JSON.stringify(message) + '\n', 'utf-8')
}

/** 例行报告正文最大长度（超出截断，避免撑爆 Bot 上下文） */
const MAX_REPORT_TEXT_LENGTH = 8000

/** 构建写回 Bot 会话的助手消息（纯函数，便于测试）。 */
export function buildBotRoutineReportMessage(
  bot: BotRecord,
  automation: Automation,
  run: AutomationRun,
  summary: string,
): SDKAssistantMessage {
  const statusLabel = run.status === 'success' ? '完成' : '失败'
  const durationLabel =
    run.durationMs != null && run.durationMs > 0
      ? `${(run.durationMs / 60000).toFixed(1)} 分钟`
      : '未知'
  const truncated =
    summary.length > MAX_REPORT_TEXT_LENGTH
      ? `${summary.slice(0, MAX_REPORT_TEXT_LENGTH)}\n\n... [内容过长，完整结果见该任务的运行会话]`
      : summary

  const text = [
    `## 例行任务「${automation.name}」${statusLabel}`,
    `执行时间：${new Date(run.runAt).toLocaleString('zh-CN')} · 耗时 ${durationLabel}`,
    '',
    truncated || (run.status === 'success' ? '本轮无文本输出。' : `错误：${run.error ?? '未知错误'}`),
  ].join('\n')

  return {
    type: 'assistant',
    message: {
      content: [{ type: 'text', text }],
    },
    parent_tool_use_id: null,
    session_id: bot.sessionId,
    uuid: randomUUID(),
  }
}

/**
 * 把一次例行运行结果写回 Bot 主会话（落盘）。
 *
 * 由调度器在运行完成时调用；无 botId、跳过或 Bot 不存在时静默跳过。
 * 返回写回的会话 ID（无写回时返回 undefined），供调度器决定是否广播。
 */
export function appendBotRoutineReportToSession(
  automation: Automation,
  run: AutomationRun,
): string | undefined {
  if (!automation.botId) return undefined
  if (run.status === 'skipped') return undefined

  const bot = getBot(automation.botId)
  if (!bot) return undefined

  try {
    const summary =
      run.status === 'success' && run.sessionId
        ? extractAssistantText(readSessionSDKMessages(run.sessionId))
        : (run.error ?? '未知错误')

    const message = buildBotRoutineReportMessage(bot, automation, run, summary)
    appendSessionSDKMessage(bot.sessionId, message)
    console.log(
      `[Proma Bot] 例行结果已写回「${bot.name}」: ${automation.name} (${run.status})`,
    )
    return bot.sessionId
  } catch (error) {
    console.error(
      `[Proma Bot] 例行结果写回失败: bot=${bot.name}, automation=${automation.name}`,
      error,
    )
    return undefined
  }
}
