/**
 * Bot 回合来源解析（Stage D 强行移植 · D7 周边）
 *
 * ⚠️ slice 缺失说明：`bot-source.ts` 不在 `D:\proma-audit\sync\os\stageD\`，
 * 官方 0.25.52 main.cjs 也没有 `src/main/lib/bot/bot-source.ts` 模块头
 * （已用模块头正则全量核对）。本文件按 D1 类型
 * `src/types/bot/bot-source.ts` 与 main-bot-service slice 的实证行为
 * （`source2 === "user" | "initial" | "intro" | "reminder"`、
 * `typeof source2 === "object"` 的 deliver 源、委托归一 "delegated"、
 * desktop-ipc L201 的群聊前缀）重建为**纯函数**，供 D8 装配复用。
 */

import { BOT_INITIAL_MARKER, BOT_INTRO_MARKER, HIDDEN_TURN_MARK, ROUTINE_MARKER, isReportMarker } from './bot-turn-constants'
import type { BotTurnDeliverySource, BotTurnOrigin, BotTurnSource } from '../../../types/bot/bot-source'

/** 这个来源是任务汇报投递（deliver 的对象源）吗？ */
export function isDeliverySource(source: BotTurnSource): source is BotTurnDeliverySource {
  return typeof source === 'object' && source !== null && 'taskId' in source && 'report' in source
}

/** 归一为文本来源标签；投递源返回 null（由 deliver 分支单独处理）。 */
export function turnOrigin(source: BotTurnSource): BotTurnOrigin | null {
  return isDeliverySource(source) ? null : source
}

/** 来源的展示标签（活动卡片/历史页用；本地文案，官方无对应表）。 */
export const TURN_ORIGIN_LABELS: Record<BotTurnOrigin, string> = {
  user: '用户',
  initial: '创建者指令',
  intro: '自我介绍',
  reminder: '例行提醒',
  'task-report': '任务汇报',
  delegated: 'Bot 委托',
}

/** 这条隐藏前缀用户消息是哪种来源？（HIDDEN_TURN_MARK 前缀扫描） */
export function hiddenTurnOrigin(text: string | undefined): BotTurnOrigin | null {
  if (!text || !text.startsWith(HIDDEN_TURN_MARK)) return null
  if (text.startsWith(ROUTINE_MARKER)) return 'reminder'
  if (isReportMarker(text)) return 'task-report'
  if (text.startsWith(BOT_INITIAL_MARKER)) return 'initial'
  if (text.startsWith(BOT_INTRO_MARKER)) return 'intro'
  return null
}

/**
 * 外部群聊回合的前缀拼法（desktop-ipc slice L201 实证：
 * `[${platform === "dingtalk" ? "钉钉" : "企业微信"}群聊] ${text}`）。
 * origin 边界放宽为 { platform?: string }，由 D8 传 RemoteOrigin。
 */
export function groupTurnText(text: string, origin: { platform?: string } | undefined, group: string | undefined): string {
  if (!group) return text
  const platform = origin?.platform === 'dingtalk' ? '钉钉' : '企业微信'
  return `[${platform}群聊] ${text}`
}
