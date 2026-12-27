/**
 * WebContent 工具（Stage D 强行移植 · D6 工具层）
 *
 * 官方 slice `src/main/lib/bot/tools/web-content.ts`（工具名 WebContent）通过
 * `bot-web-content-service`/`web-content-host` 在 Bot 窗口的 Electron 后台页里
 * 打开/操作网页——那套依赖 electron webContents 与 Bot 窗口生命周期，
 * 属 D7/D8 装配范围，本阶段按跨阶段解耦铁律**不 import**。
 * 本地化决定（D6 用户决定 #2）：静态检索/读页已由本地 web-search-service 的
 * WebSearch/WebFetch 覆盖；这里保留官方工具名与动作面，把真正的页面执行
 * 定义为注入的 `WebContentToolHost`。**未注入宿主时 execute 返回明确
 * 「页面操作能力未配置」文本**，不臆造云端/本地假页面。TODO(D7/D8)：
 * 用本地 Bot 窗口 webContents 实现宿主后由 D8 注入。
 */

import { Type } from 'typebox'
import type { BotToolDefinition } from '../main-bot-session'

export const WEB_CONTENT_TOOL_NAME = 'WebContent'

/** 宿主提供的页面执行面（D7/D8 用 electron webContents 实现后注入）。 */
export interface WebContentToolHost {
  /** 执行一次页面动作并返回给模型阅读的文本；抛错即工具失败 */
  run: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<string>
}

export interface WebContentToolOptions {
  botId: string
  taskId?: string
  producerId?: string
  /** 回合可用性检查 */
  assertActive?: () => void
  /** 未注入 = 页面能力未配置 */
  host?: WebContentToolHost
}

const TEXT = (text: string, failed = false) => ({
  content: [{ type: 'text' as const, text }],
  details: failed ? { checkFailed: true } : {},
})

const schema = Type.Object({
  action: Type.String({ enum: ['open', 'read', 'click', 'type', 'scroll', 'screenshot', 'close'] }),
  url: Type.Optional(Type.String({ maxLength: 8192 })),
  target: Type.Optional(Type.String({ maxLength: 500, description: '元素描述或选择器。' })),
  text: Type.Optional(Type.String({ maxLength: 2000 })),
  amount: Type.Optional(Type.Number()),
}, { additionalProperties: false })

export function createWebContentTool(opts: WebContentToolOptions): BotToolDefinition {
  return {
    name: WEB_CONTENT_TOOL_NAME,
    label: '操作网页',
    description: '在 Bot 的内嵌后台网页里打开站点并交互：open 打开 url，read 读取当前页，click/type/scroll 交互，screenshot 截图，close 关闭。需要登录、验证码或本地文件的页面不要硬闯；纯查资料优先 WebSearch/WebFetch。',
    parameters: schema,
    async execute(_id: string, args: Record<string, unknown>, signal?: AbortSignal) {
      opts.assertActive?.()
      if (!opts.host) {
        return TEXT('页面操作能力未配置：本机尚未装配 Bot 内嵌网页（需要 Bot 窗口打开并由宿主注入页面执行器）。查资料请改用 WebSearch / WebFetch。', true)
      }
      try {
        const text = await opts.host.run({ botId: opts.botId, ...opts.taskId ? { taskId: opts.taskId } : {}, ...opts.producerId ? { producerId: opts.producerId } : {}, ...args }, signal)
        opts.assertActive?.()
        return TEXT(text)
      } catch (error) {
        return TEXT(`网页操作没有完成：${error instanceof Error ? error.message : String(error)}`, true)
      }
    },
  }
}
