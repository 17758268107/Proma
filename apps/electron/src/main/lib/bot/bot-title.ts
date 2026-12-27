/**
 * Bot 会话标题（Stage D 强行移植 · D7 周边）
 *
 * ⚠️ slice 缺失说明：`bot-title.ts` 不在 stageD 切片目录，官方 0.25.52
 * main.cjs 也没有 `src/main/lib/bot/bot-title.ts` 模块头。本地按用户决定
 * （云→本地或禁用）接**本地既有标题能力**：
 * `src/main/lib/title-generation.ts`（TITLE_PROMPT / sanitizeGeneratedTitle /
 * createFallbackTitle / MAX_TITLE_LENGTH）。真正的 LLM 调用沿用本地会话标题
 * 链路（title-request.ts + 各 provider 适配），本模块只做 Bot 侧的纯函数包装；
 * 云端标题服务不存在、不臆造。D8 负责把 Bot 首条消息接到本地标题生成。
 */

import {
  MAX_TITLE_LENGTH,
  TITLE_PROMPT,
  createFallbackTitle,
  sanitizeGeneratedTitle,
} from '../title-generation'

/** Bot 标题复用本地标题提示词（title-generation.ts TITLE_PROMPT，含中文指令）。 */
export const BOT_TITLE_PROMPT = TITLE_PROMPT

/** 标题长度上限（沿用本地 MAX_TITLE_LENGTH）。 */
export const BOT_TITLE_MAX_LENGTH = MAX_TITLE_LENGTH

/** 清洗模型产出的标题；非法返回 null（等价于本地 sanitizeGeneratedTitle）。 */
export function sanitizeBotTitle(raw: unknown): string | null {
  return sanitizeGeneratedTitle(raw)
}

/** 模型不可用/产出不合法时的兜底标题（等价于本地 createFallbackTitle）。 */
export function fallbackBotTitle(firstUserMessage: string): string {
  return createFallbackTitle(firstUserMessage) ?? '新对话'
}

/**
 * 一步生成 Bot 会话标题：先清洗模型输出，再回落用户输入。
 * `modelTitle` 为 null/undefined 表示本轮没跑标题模型（如云未配置）。
 */
export function botSessionTitle(modelTitle: unknown, firstUserMessage: string): string {
  return sanitizeBotTitle(modelTitle) ?? fallbackBotTitle(firstUserMessage)
}
