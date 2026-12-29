/**
 * routine 工具（Stage D 强行移植 · D6 工具层）
 *
 * 官方 slice `src/main/lib/bot/tools/routine.ts` 逐行反推；调度后端接 D5
 * `createRoutineEngine`（RoutineEngine.command/inspect 已返回
 * {plans, runs} 形状），宿主要求的能力全部经 `RoutineToolHost` 注入，
 * D8 装配时包一层引擎调用即可。confirm 走注入审批（官方经权限卡片），
 * 本地未注入审批时默认放行写操作（提示词侧已要求先与用户确认）。
 * recall（档案读取展示）与 hasRoutineArchive 内联（官方在 routine-memory 模块，
 * 本地无该模块，工具只在"需要档案检索而宿主未提供"时用它拦截）。
 */

import { Type } from 'typebox'
import {
  nextRoutine, routineFrequency, routineInput, weeklyDays,
  type RoutineCommand, type RoutineInput, type RoutinePlan, type RoutineRun,
} from '../routine-clock'
import type { RoutineArchiveView } from '../routine-archive'
import type { BotToolDefinition } from '../main-bot-session'

/** 工具侧审批请求（官方 approval 形状）。 */
export interface RoutineToolApproval {
  action: string
  input: RoutineInput | RoutinePlan
  detail?: string
}

export interface RoutineInspectQuery {
  id: string
  version?: number
  from?: number
  query?: string
  key?: string
  offset?: number
  history?: boolean
}

/** 宿主注入面：D8 用 RoutineEngine + 审批 UI 实现。 */
export interface RoutineToolHost {
  /** 执行/查询引擎命令（list 先查后写；D8: engine.command(cmd, botId)） */
  command: (cmd: RoutineCommand) => Promise<{ plans: RoutinePlan[]; runs: RoutineRun[] }> | { plans: RoutinePlan[]; runs: RoutineRun[] }
  /** 档案检视（D8: engine.inspect(botId, query)） */
  inspect: (query: RoutineInspectQuery) => RoutineArchiveView
  /** 删除/清空/换模式审批；缺省视为已批准 */
  confirm?: (approval: RoutineToolApproval) => Promise<boolean>
  /** 档案检索展示能力是否可用（官方 recall 存在性检查） */
  recallAvailable?: boolean
}

const EDITABLE = ['title', 'instruction', 'notification', 'query', 'mode', 'frequency', 'intervalMinutes', 'weekdays', 'start', 'end', 'time', 'timeZone'] as const

/** 官方 hasRoutineArchive（routine-memory 模块 L17106）内联。 */
export function hasRoutineArchive(plan: RoutinePlan, runs: RoutineRun[]): boolean {
  return (plan.memoryVersion ?? 0) > 0 || runs.some((run) => run.planId === plan.id && ((run.memoryBase ?? 0) > 0 || run.memoryPending === true))
}

function summary(p: RoutinePlan): Record<string, unknown> {
  return {
    id: p.id,
    notification: p.notification,
    mode: p.mode ?? 'independent',
    version: p.memoryVersion ?? 0,
    title: p.title,
    enabled: p.enabled,
    frequency: p.frequency,
    ...(p.frequency === 'interval' ? { intervalMinutes: p.intervalMinutes } : {}),
    ...(p.frequency === 'weekly' ? { weekdays: weeklyDays(p) } : {}),
    time: p.time,
    timeZone: p.timeZone,
    next: p.nextAt ? new Date(p.nextAt).toISOString() : undefined,
  }
}

function changedFields(before: RoutinePlan, after: RoutineInput): Record<string, unknown> {
  const old = routineInput(before)
  const next = routineInput(after)
  return Object.fromEntries(
    EDITABLE
      .filter((key) => JSON.stringify(old[key]) !== JSON.stringify(next[key]))
      .map((key) => [key, next[key] ?? (key === 'mode' ? 'independent' : null)]),
  )
}

function outcome(plan: RoutinePlan, action: string, changed: unknown) {
  const nextLocal = plan.nextAt ? new Date(plan.nextAt).toLocaleString('zh-CN', { timeZone: plan.timeZone, dateStyle: 'medium', timeStyle: 'short' }) : null
  return { ok: true, ...summary(plan), action, changed, nextLocal }
}

/** 档案行裁剪（官方 routine-memory.recall）。 */
function recall(view: RoutineArchiveView, detail: boolean) {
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

const routineSchema = Type.Object({
  action: Type.String({ enum: ['list', 'get', 'create', 'update', 'pause', 'resume', 'delete', 'lookup', 'history', 'compare', 'correct', 'reset'] }),
  mode: Type.Optional(Type.String({ enum: ['independent', 'track', 'research'] })),
  key: Type.Optional(Type.String()),
  version: Type.Optional(Type.Integer()),
  from: Type.Optional(Type.Integer()),
  offset: Type.Optional(Type.Integer()),
  id: Type.Optional(Type.String()),
  title: Type.Optional(Type.String()),
  instruction: Type.Optional(Type.String({
    description: 'create：完整任务指令。update：省略保留原指令，传入则整段替换，不追加、不自动合并。局部增删或调整偏好时，先 get 读取完整原指令，保留未涉及的要求，合并后传完整新版，不能只传增量。correct：仅修正指定 key 的档案条目，空字符串解除修正。',
  })),
  notification: Type.Optional(Type.String({ enum: ['always', 'conditional'], description: '创建或替换指令时指定：默认 always 每次汇报；仅在用户明确要求按条件通知时选 conditional，条件须写入 instruction。' })),
  query: Type.Optional(Type.String()),
  frequency: Type.Optional(Type.String({ enum: ['once', 'daily', 'weekdays', 'weekly', 'interval'] })),
  intervalMinutes: Type.Optional(Type.Integer({ minimum: 5, description: '创建 interval 时必填，按用户要求换算为整分钟。' })),
  weekdays: Type.Optional(Type.Array(Type.Integer({ minimum: 0, maximum: 6 }), { minItems: 1, maxItems: 32 })),
  start: Type.Optional(Type.String()),
  time: Type.Optional(Type.String()),
  end: Type.Optional(Type.String()),
  timeZone: Type.Optional(Type.String()),
}, { additionalProperties: false })

export function createRoutineTool(host: RoutineToolHost): BotToolDefinition {
  const observed = new Map<string, number>()
  const confirmApproval = async (approval: RoutineToolApproval): Promise<boolean> => (host.confirm ? await host.confirm(approval) : true)
  return {
    name: 'routine',
    label: '管理例行任务',
    description: '自动做事。list 找 id，get 详情。delete 经授权删除计划与全部关联任务，保留已交付文件和聊天。update 传 id 和变更字段。创建需 title,instruction,time(HH:mm，interval 可省)。默认 once、今天、本机时区。日期 YYYY-MM-DD；weekly 用 weekdays（0日）；interval 用 intervalMinutes。默认每次独立；track 增量追踪、research 累积研究。lookup/history 查档，compare 对比 from 和 version，correct 用 key+instruction 修正。',
    parameters: routineSchema,
    async execute(_id: string, args: Record<string, any>, signal?: AbortSignal) {
      signal?.throwIfAborted()
      const { action, id } = args
      const { plans, runs } = await host.command({ action: 'list' })
      const reply = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }], details: {} })
      if (action === 'list') {
        const visible = plans.filter((p) => !args.title || p.title.includes(args.title))
        for (const p of visible) observed.set(p.id, p.revision)
        return reply(visible.map(summary))
      }
      const plan = plans.find((item) => item.id === id)
      if (action !== 'create' && !plan) throw new Error('请先用 list 找到此 Bot 的计划。')
      if (action === 'get' && plan) {
        observed.set(plan.id, plan.revision)
        const { botId: _bot, revision: _version, memoryHead: _head, ...details } = plan
        const last = runs.find((run) => run.planId === id)
        return reply({ ...details, ...(plan.frequency === 'weekly' ? { weekdays: weeklyDays(plan) } : {}), last: last && { status: last.status, at: last.startedAt, result: last.result.slice(0, 800) } })
      }
      if (plan && (action === 'lookup' || action === 'history' || action === 'compare')) {
        const { query, key, version, offset } = args
        const from = action === 'compare' ? args.from ?? (version ?? plan.memoryVersion ?? 0) - 1 : undefined
        const data = host.inspect({ id: plan.id, version, from, query, key, offset, history: action === 'history' })
        observed.set(plan.id, plan.revision)
        return reply(recall(data, !!key?.trim() && action !== 'history'))
      }
      let cmd: RoutineCommand | undefined
      let approval: RoutineToolApproval | undefined
      if (action !== 'create' && plan && observed.has(plan.id) && observed.get(plan.id) !== plan.revision) throw new Error('计划已变化，未修改。请先重新查询。')
      if (action === 'create' || action === 'update') {
        const old = action === 'update' ? plan : undefined
        if (old && !EDITABLE.some((field) => Object.hasOwn(args, field))) {
          throw new Error('请明确要修改的字段及新值。')
        }
        const frequency = args.frequency ?? (args.intervalMinutes !== undefined ? 'interval' : args.weekdays !== undefined ? 'weekly' : old?.frequency ?? 'once')
        if (frequency === 'weekly' && !args.weekdays && !args.start && old?.frequency !== 'weekly') throw new Error('每周计划请指定 weekdays，0 为周日。')
        const weekdays = args.weekdays ?? (frequency === 'weekly' && old?.frequency === 'weekly' ? old.weekdays : undefined)
        const intervalMinutes = args.intervalMinutes ?? (frequency === 'interval' ? old?.intervalMinutes : undefined)
        const now = new Date()
        const timeZone = args.timeZone ?? old?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
        const instruction = args.instruction ?? old?.instruction ?? ''
        const input = routineInput({
          notification: args.notification ?? (instruction.trim() === old?.instruction ? old?.notification : undefined),
          mode: args.mode ?? old?.mode ?? 'independent',
          title: args.title ?? old?.title ?? '',
          instruction,
          frequency,
          weekdays,
          intervalMinutes,
          query: args.query ?? old?.query ?? '',
          timeZone,
          start: args.start ?? old?.start ?? now.toLocaleDateString('sv-SE', { timeZone }),
          end: frequency === 'once' ? '' : args.end ?? old?.end ?? '',
          time: args.time ?? old?.time ?? (frequency === 'interval' ? now.toLocaleTimeString('sv-SE', { timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }) : ''),
        })
        if (old && !Object.keys(changedFields(old, input)).length) return reply(outcome(old, action, false))
        if ((!old || old.enabled) && !nextRoutine(input, Date.now())) throw new Error('没有未来排期，请核对日期和时区。')
        const switchMode = !!old && input.mode !== old.mode
        if (switchMode && !input.mode) input.mode = 'independent'
        cmd = old ? { action: 'edit', id: old.id, revision: old.revision, memoryVersion: old.memoryVersion ?? 0, input } : { action: 'create', input }
        if (switchMode && hasRoutineArchive(old, runs)) {
          approval = { action: 'update', input, detail: `切换模式会永久清空原计划「${old.title}」的档案 v${old.memoryVersion ?? 0}、修订历史和待发布检查点。` }
        }
      } else if (plan && (action === 'correct' || action === 'reset')) {
        const version = plan.memoryVersion ?? 0
        if (!plan.mode || (args.version !== undefined && args.version !== version)) throw new Error('没有此档案或版本已变更。')
        const target = { id: plan.id, revision: plan.revision, version }
        if (action === 'reset') {
          if (!hasRoutineArchive(plan, runs)) return reply({ ...outcome(plan, action, false), reason: '档案已为空' })
          cmd = { ...target, action }
          approval = { action, input: plan, detail: `永久清空档案 v${version} 及修订历史，不影响已经交付的内容。` }
        } else {
          const key = args.key?.trim()
          const correction = args.instruction?.trim()
          if (!key || correction === undefined || correction.length > 800) throw new Error('需要 key 和不超过 800 字的 instruction。')
          const item = host.inspect({ id: plan.id, key }).rows?.[0]?.item
          if (!item) throw new Error('没有此条目。')
          if ((item.correction ?? '') === correction) return reply({ ...outcome(plan, action, false), key, correction })
          cmd = { ...target, action, key, correction }
        }
      } else if (plan && (action === 'pause' || action === 'resume' || action === 'delete')) {
        cmd = { action, id: plan.id, revision: plan.revision }
        if (action === 'delete') approval = { action, input: plan }
        else if (plan.enabled === (action === 'resume')) return reply(outcome(plan, action, false))
      } else throw new Error('无效的例行任务操作。')
      if (approval && !(await confirmApproval(approval))) return reply({ ok: false, action, changed: false, cancelled: true })
      signal?.throwIfAborted()
      const state = await host.command(cmd)
      const saved = cmd.action === 'create' ? state.plans[0] : state.plans.find((item) => item.id === id)
      if (cmd.action !== 'create' && plan) {
        if (cmd.action === 'delete') {
          if (saved) throw new Error('未能核实删除结果，请重新查询。')
          return reply({ ok: true, action, changed: true, id, title: plan.title })
        }
        if (!saved || saved.revision <= plan.revision) throw new Error('未能核实保存结果，请重新查询。')
        observed.set(saved.id, saved.revision)
        const result = outcome(saved, action, true)
        if (cmd.action === 'edit') return reply({ ...result, previousTitle: plan.title, changes: changedFields(plan, saved) })
        if (cmd.action === 'correct') return reply({ ...result, key: cmd.key, correction: cmd.correction })
        return reply(result)
      }
      if (cmd.action === 'create' && saved?.nextAt) {
        const nextLocal = new Date(saved.nextAt).toLocaleString('zh-CN', { timeZone: saved.timeZone, dateStyle: 'medium', timeStyle: 'short' })
        const frequency = routineFrequency(saved)
        const schedule = saved.frequency === 'interval' ? `${frequency}（起点 ${saved.start} ${saved.time}）` : `${frequency} ${saved.time}`
        const mode = saved.mode === 'track' ? '增量追踪' : saved.mode === 'research' ? '累积研究' : ''
        const question = `已创建「${saved.title}」· ${schedule}${mode ? ' · ' + mode : ''}。下次：${nextLocal}（${saved.timeZone}）。要不要现在先试跑一次，看看效果？试跑会实际执行并另计费用；不选也会按计划运行。`
        const routineOffer = { botId: saved.botId, id: saved.id, revision: saved.revision, question }
        return { ...reply({ ...summary(saved), nextLocal }), details: { routineOffer }, terminate: true }
      }
      return reply(saved ? summary(saved) : { ok: false, action, changed: false, error: '未能核实保存结果，请重新查询。' })
    },
  }
}
