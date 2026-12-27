/**
 * 主 Bot 任务工具（Stage D 强行移植 · D6 工具层）
 *
 * 官方无独立 task-tools 切片；本文件按 main.cjs L69936-70117 主 Agent
 * 任务工具（TASK_TOOLS.startTask/sendToTask/answerDecision/stopTask/
 * listTasks/readBoard）的**消费形状**反推：工具层只做参数校验、错误文案与
 * 结果透传，真正的建任务/唤醒调度器（organizerTurn）、看板渲染
 * （tasks.board/renderBoardForMain）、历史检索（listTaskSummaries）都由
 * 注入的 `MainTaskToolHost` 承担——D8 装配时包 D4 createTaskRuntime +
 * task-store（board/workingSet/appendEvent 均已落盘）。
 * 未装配的槽位抛「任务运行时未装配」明确提示（宁桩勿编），不臆造云依赖。
 */

import { Type } from 'typebox'
import type { BotToolDefinition } from '../main-bot-session'

/** 官方 TASK_TOOLS 常量（main.cjs L22090-22098）。 */
export const TASK_TOOLS = {
  startTask: 'start_task',
  sendToTask: 'send_to_task',
  answerDecision: 'answer_decision',
  stopTask: 'stop_task',
  listTasks: 'list_tasks',
  readBoard: 'read_board',
} as const

export interface StartTaskArgs {
  kind: 'question' | 'work'
  context?: string
  title?: string
  /** 授权编辑参考图（lib_ 短 ID）；本地 library-store 条目 */
  imageId?: string
  imageIds?: string[]
}

/** 任务运行时宿主（D8 用 D4 runtime + task-store + 会话装配实现）。 */
export interface MainTaskToolHost {
  /** 登录/会话失效检查（官方 assertCurrent） */
  assertCurrent: () => void
  /** Bot 是否仍可用（官方 available4） */
  available?: () => boolean
  /** 建任务并唤醒负责人；返回任务 id（question 走问答 lane）。 */
  startTask: ((args: StartTaskArgs) => Promise<string> | string) | undefined
  /** 转达用户对待定问题的回答。 */
  answerDecision: ((args: { taskId: string; requestId: string; answer: string }) => Promise<string> | string) | undefined
  /** 给任务补充要求/追问（running 转给负责人；已交付 question 由原执行者带上下文回答）。 */
  sendToTask: ((args: { taskId: string; text: string; kind?: 'question' | 'work'; title?: string; userQuote?: string }) => Promise<string> | string) | undefined
  /** 用户要求停下。 */
  stopTask: ((args: { taskId: string }) => Promise<string> | string) | undefined
  /** 当前/历史任务检索。 */
  listTasks: ((args: { scope?: 'current' | 'history'; keyword?: string; from?: string; to?: string; cursor?: string; limit?: number }, signal?: AbortSignal) => Promise<string> | string) | undefined
  /** 任务看板 + 交付结果。 */
  readBoard: ((args: { taskId: string }) => Promise<string> | string) | undefined
}

const NOT_WIRED = '任务运行时未装配：请宿主完成 D8 接线后再使用。'
const TEXT = (text: string) => ({ content: [{ type: 'text' as const, text }], details: {} })

const taskToolNames = TASK_TOOLS

function assertBot(host: MainTaskToolHost): void {
  host.assertCurrent()
  if (host.available && !host.available()) throw new Error('Bot 已不可用。')
}

async function call(slot: ((...args: any[]) => any) | undefined, args: unknown, signal?: AbortSignal): Promise<string> {
  if (!slot) throw new Error(NOT_WIRED)
  const result = await slot(args, signal)
  return String(result ?? '')
}

export function createMainTaskTools(host: MainTaskToolHost): BotToolDefinition[] {
  const startSchema = Type.Object({
    kind: Type.String({ enum: ['question', 'work'], description: 'question=纯问答一个执行者查完答你；work=交给负责人统筹。' }),
    context: Type.Optional(Type.String({ description: '需要查/需要做的具体事项；真人轮可省略由负责人确认需求。' })),
    title: Type.Optional(Type.String({ maxLength: 120 })),
    imageId: Type.Optional(Type.String({ pattern: '^lib_[0-9a-f]{8}$', description: '授权编辑的参考图条目（work 专用）。' })),
    imageIds: Type.Optional(Type.Array(Type.String({ pattern: '^lib_[0-9a-f]{8}$' }), { maxItems: 8 })),
  }, { additionalProperties: false })
  const answerSchema = Type.Object({
    taskId: Type.String({ pattern: '^task_[0-9a-f]{8}$' }),
    requestId: Type.String(),
    answer: Type.String({ minLength: 1, maxLength: 4000 }),
  }, { additionalProperties: false })
  const sendSchema = Type.Object({
    taskId: Type.String({ pattern: '^task_[0-9a-f]{8}$' }),
    kind: Type.Optional(Type.String({ enum: ['question', 'work'] })),
    text: Type.String({ minLength: 1, maxLength: 4000 }),
    userQuote: Type.Optional(Type.String({ maxLength: 2000, description: '用户原话；不填时 text 就是你的理解。' })),
    title: Type.Optional(Type.String({ maxLength: 120 })),
  }, { additionalProperties: false })
  const stopSchema = Type.Object({ taskId: Type.String({ pattern: '^task_[0-9a-f]{8}$' }) }, { additionalProperties: false })
  const taskListSchema = Type.Object({
    scope: Type.Optional(Type.String({ enum: ['current', 'history'] })),
    keyword: Type.Optional(Type.String({ maxLength: 128 })),
    from: Type.Optional(Type.String({ description: 'history 起始日期 YYYY-MM-DD' })),
    to: Type.Optional(Type.String({ description: 'history 结束日期 YYYY-MM-DD' })),
    cursor: Type.Optional(Type.String()),
    limit: Type.Optional(Type.Number({ minimum: 1, maximum: 50 })),
  }, { additionalProperties: false })
  const boardSchema = Type.Object({ taskId: Type.String({ pattern: '^task_[0-9a-f]{8}$' }) }, { additionalProperties: false })

  return [
    {
      name: taskToolNames.startTask,
      label: '派一个任务',
      description: '把需要查、需要做的事交出去，每次都要选 kind：question 是纯问答，一个执行者直接查完答你；work 交给负责人统筹。真人轮由负责人读对话确认需求；后台派发在 context 里说明具体事项。',
      parameters: startSchema,
      async execute(_id: string, args: Record<string, any>, signal?: AbortSignal) {
        assertBot(host)
        if (args.kind === 'question' && (args.imageId !== undefined || args.imageIds !== undefined)) throw new Error('问答任务不能授权改图，请改用工作任务。')
        const result = await call(host.startTask, {
          kind: args.kind === 'work' ? 'work' : 'question',
          ...(typeof args.context === 'string' && args.context.trim() ? { context: args.context.trim() } : {}),
          ...(typeof args.title === 'string' && args.title.trim() ? { title: args.title.trim() } : {}),
          ...(args.imageId !== undefined ? { imageId: String(args.imageId) } : {}),
          ...(Array.isArray(args.imageIds) ? { imageIds: args.imageIds.map(String) } : {}),
        }, signal)
        assertBot(host)
        return TEXT(result)
      },
    },
    {
      name: taskToolNames.answerDecision,
      label: '回答任务问题',
      description: '向指定待答问题忠实转达用户的回答和补充条件，不能代为授权。',
      parameters: answerSchema,
      async execute(_id: string, args: Record<string, any>) {
        assertBot(host)
        const result = await call(host.answerDecision, {
          taskId: String(args.taskId),
          requestId: String(args.requestId),
          answer: String(args.answer ?? '').trim(),
        })
        assertBot(host)
        return TEXT(result)
      },
    },
    {
      name: taskToolNames.sendToTask,
      label: '给任务补充要求',
      description: '新的要求或追问与某个任务有关时用它：在跑的会转给负责人；已交付的任务追问（kind=question）由做过的执行者带着原上下文回答，要修改则重新打开。不相关就自己处理。',
      parameters: sendSchema,
      async execute(_id: string, args: Record<string, any>, signal?: AbortSignal) {
        assertBot(host)
        const result = await call(host.sendToTask, {
          taskId: String(args.taskId),
          text: String(args.text ?? '').trim(),
          ...(args.kind === 'question' || args.kind === 'work' ? { kind: args.kind } : {}),
          ...(typeof args.title === 'string' && args.title.trim() ? { title: args.title.trim() } : {}),
          ...(typeof args.userQuote === 'string' && args.userQuote.trim() ? { userQuote: args.userQuote.trim() } : {}),
        }, signal)
        assertBot(host)
        return TEXT(result)
      },
    },
    {
      name: taskToolNames.stopTask,
      label: '停止任务',
      description: '用户要求停下时用它；停止后不再继续，也不自动重跑。',
      parameters: stopSchema,
      async execute(_id: string, args: Record<string, any>) {
        assertBot(host)
        const result = await call(host.stopTask, { taskId: String(args.taskId) })
        assertBot(host)
        return TEXT(result)
      },
    },
    {
      name: taskToolNames.listTasks,
      label: '列出任务',
      description: '列出当前任务。查找历史工作、文件或已归档任务时用 scope=history；可按关键词、日期和游标翻页。',
      parameters: taskListSchema,
      async execute(_id: string, args: Record<string, any>, signal?: AbortSignal) {
        assertBot(host)
        const result = await call(host.listTasks, {
          ...(args.scope === 'current' || args.scope === 'history' ? { scope: args.scope } : {}),
          ...(typeof args.keyword === 'string' && args.keyword.trim() ? { keyword: args.keyword.trim() } : {}),
          ...(typeof args.from === 'string' ? { from: args.from } : {}),
          ...(typeof args.to === 'string' ? { to: args.to } : {}),
          ...(typeof args.cursor === 'string' ? { cursor: args.cursor } : {}),
          ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
        }, signal)
        assertBot(host)
        return TEXT(result)
      },
    },
    {
      name: taskToolNames.readBoard,
      label: '看任务进度',
      description: '用户问「做到哪了」或问已交付任务的细节时先看它：在跑的给进度，结束的附完整交付结果。',
      parameters: boardSchema,
      async execute(_id: string, args: Record<string, any>) {
        assertBot(host)
        const result = await call(host.readBoard, { taskId: String(args.taskId) })
        assertBot(host)
        return TEXT(result)
      },
    },
  ]
}
