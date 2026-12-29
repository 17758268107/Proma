/**
 * planning_query / planning_todo / planning_calendar 工具
 * （Stage D 强行移植 · D6 工具层）
 *
 * 官方 slice `src/main/lib/bot/tools/planning.ts`：createPlanningTools 产出
 * planning_query + planning_todo 两个工具（todo 列表共享存储 + revision 乐观锁），
 * 日历是另一条能力线。本地差异：
 *  - 本地没有 todo/calendar store（已 grep：src/main/lib 下无 todo 或 calendar 模块），
 *    按 D6 说明把 todo 存储**内联为文件版**：<host.dir()>/planning.json，
 *    结构对齐官方（lists: {items, statusValues, nextSlot, revision}）；
 *  - planning_calendar 无本地日历后端可接，execute 返回明确「本地未配置
 *    日历能力」文本，不臆造（宁桩勿编）；
 *  - settings.productivityTools.todosEnabled 关闭时 planning_todo 明确提示。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Type } from 'typebox'
import { getSettings } from '../../settings-service'
import type { BotToolDefinition } from '../main-bot-session'

export const PLANNING_TOOLS = ['planning_query', 'planning_todo', 'planning_calendar'] as const

export interface PlanningTodoItem {
  id: string
  title: string
  detail?: string
  status: string
  position: number
  completedAt?: string
}

export interface PlanningTodoList {
  id: string
  owner: string
  title: string
  statusValues: string[]
  items: PlanningTodoItem[]
  nextSlot: number
  revision: number
}

interface PlanningStoreFile {
  lists: Record<string, PlanningTodoList>
}

export interface PlanningToolHost {
  /** 共享存储落盘目录（Bot 会话目录；organizer/subagent 共写同一文件） */
  dir: () => string
  /** 回合可用性检查（会话销毁即抛） */
  assertActive: () => void
  /** 设置读取（默认真实 settings） */
  settings?: () => ReturnType<typeof getSettings>
}

const SETTINGS_OFF = '待办能力已关闭，请在「设置 → 效率工具」重新开启后再使用 planning_todo。'
const CALENDAR_OFF = '本地未配置日历能力：planning_calendar 暂不可用。请按对话与待办列表安排时间。'

const optional = Type.Optional(Type.String())
const querySchema = Type.Object({
  listId: optional,
  title: optional,
}, { additionalProperties: false })
const todoSchema = Type.Object({
  action: Type.String({ enum: ['create', 'add', 'complete', 'reopen', 'delete', 'update', 'reorder', 'statusValues', 'undo', 'clearAll', 'deleteList', 'rename'] }),
  listId: optional,
  title: optional,
  detail: optional,
  itemId: optional,
  status: optional,
  statusValues: Type.Optional(Type.Array(Type.String())),
  itemIds: Type.Optional(Type.Array(Type.String())),
  beforeId: optional,
  afterId: optional,
  revision: Type.Optional(Type.Number({ minimum: 1 })),
  reason: optional,
}, { additionalProperties: false })

const calendarSchema = Type.Object({
  action: Type.String({ enum: ['add', 'list'] }),
  title: optional,
  startAt: optional,
  endAt: optional,
  from: optional,
  to: optional,
}, { additionalProperties: false })

const textResult = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }], details: {} })

/** revision 乐观锁比较（官方 revisionMatches）。 */
function revisionMatches(list: PlanningTodoList, revision: number | undefined): boolean {
  return revision === undefined || revision === list.revision
}

function bump(list: PlanningTodoList): PlanningTodoList {
  return { ...list, revision: list.revision + 1 }
}

function summary(list: PlanningTodoList) {
  const items = [...list.items].sort((a, b) => a.position - b.position).map((item) => ({
    id: item.id,
    title: item.title,
    status: item.status,
    position: item.position,
    ...(item.detail ? { detail: item.detail } : {}),
    ...(item.completedAt ? { completedAt: item.completedAt } : {}),
  }))
  return { listId: list.id, owner: list.owner, title: list.title, statusValues: list.statusValues, revision: list.revision, items }
}

export function createPlanningTools(host: PlanningToolHost): BotToolDefinition[] {
  const settings = () => host.settings?.() ?? getSettings()
  const file = () => join(host.dir(), 'planning.json')
  const load = (): PlanningStoreFile => {
    try {
      const raw = JSON.parse(readFileSync(file(), 'utf8')) as PlanningStoreFile
      return { lists: raw?.lists && typeof raw.lists === 'object' ? raw.lists : {} }
    } catch {
      return { lists: {} }
    }
  }
  const save = (state: PlanningStoreFile): void => {
    const dir = host.dir()
    mkdirSync(dir, { recursive: true })
    writeFileSync(file(), JSON.stringify(state), 'utf8')
  }

  return [
    {
      name: PLANNING_TOOLS[0],
      label: '查询计划',
      description: '读取本对话共享的计划/待办列表：不传 listId 返回全部列表摘要；传 listId 返回该列表当前条目和 revision。写操作前必须先查询拿 revision。',
      parameters: querySchema,
      async execute(_id: string, args: Record<string, any>) {
        host.assertActive()
        const state = load()
        if (typeof args.listId === 'string' && args.listId.trim()) {
          const list = state.lists[args.listId.trim()]
          if (!list) return textResult({ listId: args.listId.trim(), items: [], revision: 0, missing: true })
          return textResult(summary(list))
        }
        const lists = Object.values(state.lists)
          .map((list) => ({
            listId: list.id,
            owner: list.owner,
            title: list.title,
            revision: list.revision,
            total: list.items.length,
            remaining: list.items.filter((item) => item.status === 'pending').length,
          }))
          .sort((a, b) => a.revision - b.revision)
          .slice(0, 50)
        return textResult(lists.length ? { lists } : { lists: [], hint: '尚无计划列表。用 planning_todo action=create 新建。' })
      },
    },
    {
      name: PLANNING_TOOLS[1],
      label: '维护待办',
      description: '维护本对话共享的待办列表。create 新建 listId；add 加条目（title/detail）；complete/reopen 改状态；update 改 title/detail/status；reorder 传 itemIds 整体定序；statusValues 自定义状态集；delete 删条目；clearAll 清空条目；deleteList 删列表；rename 改列表名。写操作必须带 planning_query 返回的 revision。',
      parameters: todoSchema,
      async execute(_id: string, args: Record<string, any>) {
        host.assertActive()
        if (!settings().productivityTools.todosEnabled) return textResult({ ok: false, error: SETTINGS_OFF })
        const state = load()
        const listId = typeof args.listId === 'string' ? args.listId.trim() : ''
        if (!listId) return textResult({ ok: false, error: '需要 listId。' })
        const action = String(args.action ?? '')
        let list = state.lists[listId]
        if (action === 'create') {
          if (list) return textResult({ ok: false, error: '列表已存在。', revision: list.revision })
          list = { id: listId, owner: 'main', title: String(args.title ?? '任务步骤'), statusValues: ['pending', 'done'], items: [], nextSlot: 1, revision: 1 }
          state.lists[listId] = list
          save(state)
          return textResult({ ok: true, ...summary(list) })
        }
        if (!list) return textResult({ ok: false, error: '列表不存在，先 create。' })
        if (!revisionMatches(list, typeof args.revision === 'number' ? args.revision : undefined)) {
          return textResult({ ok: false, conflict: true, revision: list.revision, hint: '列表已被更新，请重新 planning_query。' })
        }
        const now = new Date().toISOString()
        const items = () => [...list.items].sort((a, b) => a.position - b.position)
        const normalize = (): void => {
          const sorted = [...list.items].sort((a, b) => a.position - b.position)
          list.items = sorted.map((item, index) => ({ ...item, position: index + 1 }))
          list.revision += 1
        }
        switch (action) {
          case 'add': {
            const title = typeof args.title === 'string' ? args.title.trim() : ''
            if (!title) return textResult({ ok: false, error: '需要 title。' })
            const item: PlanningTodoItem = {
              id: `todo_${list.nextSlot}`,
              title,
              ...(args.detail ? { detail: String(args.detail) } : {}),
              status: 'pending',
              position: items().reduce((max, current) => Math.max(max, current.position), 0) + 1,
            }
            list.items.push(item)
            list.nextSlot += 1
            list.revision += 1
            break
          }
          case 'complete':
          case 'reopen': {
            const item = list.items.find((current) => current.id === args.itemId)
            if (!item) return textResult({ ok: false, error: '条目不存在。' })
            const doneStatus = list.statusValues[list.statusValues.length - 1] ?? 'done'
            item.status = action === 'complete' ? doneStatus : list.statusValues[0] ?? 'pending'
            if (action === 'complete') item.completedAt = now
            else delete item.completedAt
            list.revision += 1
            break
          }
          case 'delete': {
            const before = list.items.length
            list.items = list.items.filter((item) => item.id !== args.itemId)
            if (list.items.length === before) return textResult({ ok: false, error: '条目不存在。' })
            list.revision += 1
            break
          }
          case 'update': {
            const item = list.items.find((current) => current.id === args.itemId)
            if (!item) return textResult({ ok: false, error: '条目不存在。' })
            if (typeof args.title === 'string' && args.title.trim()) item.title = args.title.trim()
            if (typeof args.detail === 'string') {
              if (args.detail.trim()) item.detail = args.detail.trim()
              else delete item.detail
            }
            if (typeof args.status === 'string' && list.statusValues.includes(args.status)) {
              item.status = args.status
              if (item.status === (list.statusValues[list.statusValues.length - 1] ?? 'done')) item.completedAt = now
              else delete item.completedAt
            }
            list.revision += 1
            break
          }
          case 'reorder': {
            const ids = Array.isArray(args.itemIds) ? args.itemIds.map(String) : []
            if (ids.length !== list.items.length || !ids.every((id) => list.items.some((item) => item.id === id))) {
              return textResult({ ok: false, error: 'reorder 必须给当前全部条目按目标顺序传 itemIds。' })
            }
            list.items = ids.map((id, index) => ({ ...list.items.find((item) => item.id === id)!, position: index + 1 }))
            list.revision += 1
            break
          }
          case 'statusValues': {
            const values = Array.isArray(args.statusValues) ? args.statusValues.map((value: unknown) => String(value).trim()).filter(Boolean) : []
            if (values.length < 2) return textResult({ ok: false, error: 'statusValues 至少两个状态。' })
            list.statusValues = values.slice(0, 8)
            const first = list.statusValues[0] ?? 'pending'
            const last = list.statusValues[list.statusValues.length - 1] ?? 'done'
            list.items = list.items.map((item) => ({
              ...item,
              status: list.statusValues.includes(item.status) ? item.status : (item.completedAt ? last : first),
            }))
            list.revision += 1
            break
          }
          case 'rename': {
            if (typeof args.title === 'string' && args.title.trim()) list.title = args.title.trim()
            list.revision += 1
            break
          }
          case 'clearAll': {
            list.items = []
            list.revision += 1
            break
          }
          case 'deleteList': {
            delete state.lists[listId]
            save(state)
            return textResult({ ok: true, deleted: listId })
          }
          case 'undo': {
            // 文件版没有历史快照：官方按 revision 回滚，本地明确提示重查。
            return textResult({ ok: false, error: '本地文件版不支持 undo，请显式按当前 revision 修正。', revision: list.revision })
          }
          default:
            return textResult({ ok: false, error: '无效的待办操作。' })
        }
        normalize()
        save(state)
        void items
        return textResult({ ok: true, ...summary(list) })
      },
    },
    {
      name: PLANNING_TOOLS[2],
      label: '日历安排',
      description: '查看或安排日历事件（本地未配置日历后端时返回明确提示，不要反复重试）。',
      parameters: calendarSchema,
      async execute() {
        host.assertActive()
        if (!settings().productivityTools.calendarEnabled) return textResult({ ok: false, error: SETTINGS_OFF })
        return textResult({ ok: false, error: CALENDAR_OFF })
      },
    },
  ]
}
