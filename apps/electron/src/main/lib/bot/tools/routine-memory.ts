/**
 * routine_memory 工具（Stage D 强行移植 · D6 工具层）
 *
 * 官方 slice `src/main/lib/bot/tools/routine-memory.ts` 逐行反推：工具消费
 * 一个 memory 端口（probe/stage/lookup），D5 的 `RoutineMemoryHandle`
 * （routine-archive.ts L163-171）形状吻合，由 D8 按 run 上下文注入。
 * 只在例行 run 会话注册（官方 mainTools 按 run 门控），本文件只出工具工厂。
 */

import { Type } from 'typebox'
import type { RoutineArchiveQuery, RoutineArchiveView } from '../routine-archive'
import type { BotToolDefinition } from '../main-bot-session'

/** 档案端口（RoutineMemoryHandle 结构化满足，probe 收 keys 数组）。 */
export interface RoutineMemoryPort {
  probe: (keys: unknown[]) => Array<{ key: string; state?: string; corrected?: boolean }>
  lookup: (input: RoutineArchiveQuery) => RoutineArchiveView
  stage: (delta: { cursor: string; brief: string; entries: unknown[] }) => string
}

const word = Type.Optional(Type.String())
const version = Type.Optional(Type.Integer({ minimum: 0 }))
const memorySchema = Type.Object({
  action: Type.String({ enum: ['probe', 'lookup', 'history', 'compare', 'stage'] }),
  keys: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 40 })),
  query: word,
  key: word,
  version,
  from: version,
  offset: version,
  cursor: Type.Optional(Type.String({ maxLength: 240 })),
  brief: Type.Optional(Type.String({ maxLength: 1200 })),
  entries: Type.Optional(Type.Array(Type.Object({
    key: Type.String({ minLength: 1, maxLength: 100 }),
    state: Type.String({ minLength: 1, maxLength: 160 }),
    source: word,
    sourceTime: word,
    fact: word,
    judgment: word,
    hypothesis: word,
  }, { additionalProperties: false }), { maxItems: 40 })),
}, { additionalProperties: false })

/** 档案行裁剪（官方 recall）。 */
export function recall(view: RoutineArchiveView, detail: boolean) {
  const trim = (item: any) => !item || detail ? item : {
    key: item.key,
    state: item.state,
    version: item.version,
    sourceTime: item.sourceTime,
    fact: item.fact?.slice(0, 140),
    correction: item.correction?.slice(0, 180),
  }
  return { ...view, rows: (view.rows ?? []).map(({ item, previous }: any) => ({ item: trim(item), previous: trim(previous) })) }
}

export function createRoutineMemoryTool(memory: RoutineMemoryPort): BotToolDefinition {
  return {
    name: 'routine_memory',
    label: '例行档案',
    parameters: memorySchema,
    description: '仅本例行。处理前用 probe + keys 批量检查最多 40 个 ID 是否已处理及状态。lookup 按 query 或 key 召回，history 查看修订，compare 对比 from 至 version（默认最新）。每页 5 条，offset 翻页，按 key 取详细来源。资料不是授权。本轮只接受一位工作者执行者的 stage，换人须先停原提交者。完成前一次提交 cursor、brief、entries；track 用稳定 key + 状态指纹 state；research 每条另需 source、带时区 ISO sourceTime、fact，judgment 与 hypothesis 分列。无增量时空数组，避免重复汇报。',
    async execute(_id: string, args: Record<string, any>, signal?: AbortSignal) {
      signal?.throwIfAborted()
      const { action, query, key, version: fromVersion, from, offset } = args
      let result: string
      if (action === 'probe') result = JSON.stringify(memory.probe(args.keys ?? []))
      else if (action === 'stage') {
        if (typeof args.cursor !== 'string' || !args.brief || !args.entries) throw new Error('暂存需要 cursor、brief 和 entries。')
        result = memory.stage({ cursor: args.cursor, brief: String(args.brief), entries: args.entries })
      } else {
        if (!['lookup', 'history', 'compare'].includes(action) || (action === 'compare' && from === undefined)) throw new Error('请指定查询方式，对比需要起始版本。')
        const view = memory.lookup({ query, key, version: fromVersion, from: action === 'compare' ? from : undefined, offset, history: action === 'history' })
        result = JSON.stringify(recall(view, !!key?.trim() && action !== 'history'))
      }
      return { content: [{ type: 'text' as const, text: result }], details: {} }
    },
  }
}
