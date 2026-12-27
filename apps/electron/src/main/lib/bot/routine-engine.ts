/**
 * 例行引擎（Stage D 强行移植 · D5）
 *
 * 官方 slice：`src__main__lib__bot__routine-engine.ts.slice.js`。
 * 职责：把 clock（排期）/ archive（跨次档案）/ revocations（删除标记）/ worker（跑一轮）
 * 组装成一个可持久化的调度器：单写者（同一时刻只有一个 active run）、
 * 崩溃可恢复（中断的运行标 failed 而不是自动重试）、删除可续做（磁盘标记 + retired 目录）。
 *
 * 本地改法：
 * - 官方按云账号多 owner 切换；本地单用户，owner 固定为 `LOCAL_BOT_OWNER`，
 *   对外五个方法仍带 owner 首参，以对上 D3 `InjectedTaskRuntime` 与 D4 `TaskRuntimeDeps`；
 * - `host.execute/recoverReport/revokeReports/purgeTasks` 全部走注入：
 *   执行器（worker）、任务仓库、汇报投递都在 D4/D6/D8，D5 一律不 import；
 * - 官方 `RoutineEngine.pendingDelete/prepareArchivedRuns` 是 statics，这里改成模块函数，
 *   避免工厂/类混用时 `this` 语义漂移。
 */

import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  ROUTINE_GRACE_MS,
  ROUTINE_HISTORY,
  ROUTINE_MAX_PENDING,
  ROUTINE_MAX_PLANS,
  ROUTINE_TASK_ID_PATTERN,
  ROUTINE_TIMEOUT_MS,
  ROUTINE_UUID_PATTERN,
  latestInterval,
  needsRoutineHandoff,
  nextRoutine,
  remembers,
  routineInput,
  type RoutineCommand,
  type RoutinePlan,
  type RoutineRecord,
  type RoutineRun,
  type RoutineRunStatus,
  type RoutineRetired,
  type RoutineState,
} from './routine-clock'
import { RoutineArchive, checkRoutineRoot, writePrivateFileAtomic, type RoutineArchiveQuery, type RoutineArchiveView, type RoutineMemoryHandle } from './routine-archive'
import type { RoutineRevocations } from './routine-revocations'
import type { BotTask } from '../../../types/bot/task'
import { LOCAL_BOT_OWNER } from './bot-quota'
import type { InjectedTaskRuntime } from './main-bot-service'
import type { TaskRuntimeDeps } from './task-runtime'

/** 一次例行执行失败（消息直接进汇报正文）。 */
export class RoutineFailure extends Error {
  constructor(
    message?: string,
    /** 失败时已产出的正文，供汇报正文引用。 */
    readonly output = '',
  ) {
    super(message ?? '例行任务未能完成。')
    this.name = 'RoutineFailure'
  }
}

/** 删除/清理撞上"正在停止例行任务"，调用方等 `done` 再重试。 */
export class RoutineDraining extends Error {
  constructor(readonly done: Promise<void>) {
    super('正在停止例行任务，稍后重试。')
    this.name = 'RoutineDraining'
  }
}

/** 每个计划最多保留的历史运行 / 计划数 / 单文件运行上限。 */
const HISTORY = ROUTINE_HISTORY
const MAX_PENDING = ROUTINE_MAX_PENDING
const PLAN_LIMIT = ROUTINE_MAX_PLANS
const RECORD_RUN_LIMIT = ROUTINE_MAX_PLANS * (ROUTINE_HISTORY + ROUTINE_MAX_PENDING)

/** 只保留每计划最近 HISTORY 条；待交接的一条都不能丢。 */
function trimHistory(runs: Iterable<RoutineRun>, keepPending: boolean): RoutineRun[] {
  const counts = new Map<string, number>()
  return [...runs].filter((run) => {
    const count = (counts.get(run.planId) ?? 0) + 1
    counts.set(run.planId, count)
    return count <= HISTORY || (keepPending && needsRoutineHandoff(run))
  })
}

/** 读取并逐字段校验 `routines.json`；文件缺失按空记录（除非 required）。 */
function loadRecord(file: string, required = false): RoutineRecord {
  checkRoutineRoot(dirname(file))
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('例行任务读取失败。')
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    if (!required && (error as NodeJS.ErrnoException).code === 'ENOENT') return { plans: [], runs: [] }
    throw new Error('例行任务读取失败。')
  }
  try {
    const parsed = JSON.parse(raw) as RoutineRecord & { plans: any[]; runs: any[] }
    const ids = new Set<string>()
    if (!Array.isArray(parsed.plans) || !Array.isArray(parsed.runs) || parsed.plans.length > PLAN_LIMIT || parsed.runs.length > RECORD_RUN_LIMIT) throw new Error()
    for (const plan of parsed.plans) {
      const normalized = routineInput(plan)
      if (plan.weekdays !== undefined) plan.weekdays = normalized.weekdays
      if (plan.memoryVersion !== undefined && (!Number.isSafeInteger(plan.memoryVersion) || plan.memoryVersion < 0)) throw new Error()
      if (plan.memoryHead !== undefined && (!remembers(plan) || !plan.memoryVersion || typeof plan.memoryHead !== 'string' || !ROUTINE_UUID_PATTERN.test(plan.memoryHead))) throw new Error()
      if (plan.botId !== undefined && (typeof plan.botId !== 'string' || !/^bot_[0-9a-f]{8}$/.test(plan.botId))) throw new Error()
      if (
        typeof plan.id !== 'string' ||
        !ROUTINE_UUID_PATTERN.test(plan.id) ||
        ids.has(plan.id) ||
        typeof plan.enabled !== 'boolean' ||
        !Number.isSafeInteger(plan.revision) ||
        plan.revision < 1 ||
        (plan.nextAt !== null && (!Number.isSafeInteger(plan.nextAt) || plan.nextAt <= 0 || plan.nextAt > 864e13))
      ) {
        throw new Error()
      }
      ids.add(plan.id)
    }
    if (parsed.retired !== undefined && (!Array.isArray(parsed.retired) || parsed.retired.some((item) => typeof item.id !== 'string' || !ROUTINE_UUID_PATTERN.test(item.id) || ids.has(item.id) || typeof item.botId !== 'string' || !/^bot_[0-9a-f]{8}$/.test(item.botId)))) throw new Error()
    if (
      parsed.deleting !== undefined &&
      (!Array.isArray(parsed.deleting) ||
        parsed.deleting.some(
          (id) =>
            !parsed.plans.some((plan) => plan.id === id && plan.botId && !plan.enabled && plan.nextAt === null) ||
            parsed.runs.some((run) => run.planId === id),
        ))
    ) {
      throw new Error()
    }
    const runIds = new Set<string>()
    for (const run of parsed.runs) {
      if (run.memoryBase !== undefined && (!Number.isSafeInteger(run.memoryBase) || run.memoryBase < 0)) throw new Error()
      if (run.memoryPending !== undefined && (run.memoryPending !== true || run.status !== 'success' || run.manual || run.memoryBase === undefined)) throw new Error()
      if (run.memoryNote !== undefined && (typeof run.memoryNote !== 'string' || run.memoryNote.length > 300)) throw new Error()
      if (run.taskPurged !== undefined && (run.taskPurged !== true || run.taskId !== undefined || run.memoryPending || run.status === 'running')) throw new Error()
      if (run.taskId !== undefined && (typeof run.taskId !== 'string' || !ROUTINE_TASK_ID_PATTERN.test(run.taskId))) throw new Error()
      if (
        typeof run.id !== 'string' ||
        runIds.has(run.id) ||
        !Number.isFinite(run.scheduledAt) ||
        !ids.has(run.planId) ||
        typeof run.result !== 'string' ||
        typeof run.title !== 'string' ||
        !Number.isFinite(run.startedAt) ||
        !['running', 'success', 'failed', 'cancelled', 'skipped'].includes(run.status)
      ) {
        throw new Error()
      }
      runIds.add(run.id)
    }
    return parsed
  } catch {
    throw new Error('例行任务记录损坏，已停止调度，原文件未覆盖。')
  }
}

/**
 * 运行结束后回写排期：区间型/手动运行期间又跨过排期时，把排期直接推到下一次，
 * 并在正文注明"期间的排期已跳过"，避免补跑风暴。
 */
function settle(state: RoutineState, completed: RoutineRun): RoutineState {
  const plan = state.plans.find((item) => item.id === completed.planId)
  const scheduled = plan?.nextAt
  const interval = plan?.frequency === 'interval'
  const overlap =
    (interval || (completed.manual && !completed.trial)) && scheduled != null && scheduled > completed.startedAt && scheduled <= (completed.finishedAt ?? 0)
  const plans = !overlap
    ? state.plans
    : state.plans.map((item) => (item === plan ? { ...item, nextAt: nextRoutine(item, interval ? completed.finishedAt : scheduled), revision: item.revision + 1 } : item))
  const record: RoutineRun = overlap
    ? {
        ...completed,
        result: `${completed.result}
（${completed.manual ? '手动' : '本次'}运行期间的排期已跳过，未重复执行。）`,
      }
    : completed
  return { plans, runs: state.runs.map((run) => (run.id === completed.id ? record : run)) }
}

/** 例行引擎的注入面（官方 `host`）。 */
export interface RoutineEngineHost {
  /** 例行根目录（`<accountRoot>/routines`） */
  dir: string
  now: () => number
  /** 会话/登录仍有效，否则一切读写立即停摆 */
  current: () => boolean
  /** Bot 是否存在可用 */
  available: (botId: string) => boolean
  /** 删除标记（routine-revocations） */
  revocations?: RoutineRevocations
  /** 写权闸门 */
  requireWriter?: (botId: string) => void
  /** 撤销该计划仍在投递的汇报（D6/主会话投递队列） */
  revokeReports?: (botId: string, planId: string) => void
  /** 裁掉该计划的例行任务卡（D4 purgeQueue；可能抛 RoutineDraining） */
  purgeTasks?: (botId: string, planId: string) => void
  /** 接管失败汇报（D4 runtime.recoverRoutineReport） */
  recoverReport?: (plan: RoutinePlan, run: RoutineRun) => { taskId?: string; result?: string }
  /** 驱动 Bot 跑一轮（worker 接缝）；linked 回填本轮任务卡 id */
  execute: (plan: RoutinePlan, signal: AbortSignal, run: RoutineRun, linked: (taskId: string) => void, memory?: RoutineMemoryHandle) => Promise<string>
  /** 状态变更推送（IPC changed / 系统通知） */
  changed: (run?: RoutineRun, botId?: string) => void
}

/** `prepareArchivedRuns` 的结论：跳过的任务 + 可选的提交动作。 */
export interface RoutineArchivePrepare {
  skipped: Array<{ taskId: string; reason: string }>
  commit?: () => void
}

/** 面板/工具读档案：检索条件 + 目标计划 id。 */
export type RoutineInspectQuery = RoutineArchiveQuery & { id?: string }

export class RoutineEngine {
  /** 以下为引擎内部状态；`prepareArchivedRuns` 与补写路径需要直读（官方是同类 static）。 */
  written: RoutineRecord
  state: RoutineState
  private readonly deleting = new Set<string>()
  private readonly retired = new Map<string, RoutineRetired>()
  private active?: { run: RoutineRun; controller: AbortController; taskId?: string }
  pending?: { completed?: RoutineRun }
  /** 当前进程已观察到的到期时刻。排队等待不会耗尽离线宽限，休眠或重启后重新评估。 */
  private readonly waiting = new Map<string, { revision: number; observed: number }>()
  private readonly lastRecovery = new Map<string, string>()
  private lastTick?: number
  closed = false
  readonly file: string
  readonly archive: RoutineArchive

  constructor(readonly host: RoutineEngineHost) {
    this.file = join(host.dir, 'routines.json')
    this.archive = new RoutineArchive(host.dir, () => host.now())
    this.written = loadRecord(this.file)
    this.state = { plans: this.written.plans, runs: this.written.runs }
    for (const id of this.written.deleting ?? []) this.deleting.add(id)
    // 上次崩溃前已登记删除但未落盘的计划：先按删除中恢复，避免复活成可执行计划。
    const recovered = this.state.plans.filter((plan) => !this.deleting.has(plan.id) && host.revocations?.owns(plan))
    if (recovered.length) {
      for (const plan of recovered) this.deleting.add(plan.id)
      this.state = {
        plans: this.state.plans.map((plan) => (this.deleting.has(plan.id) ? { ...plan, enabled: false, nextAt: null } : plan)),
        runs: this.state.runs.filter((run) => !this.deleting.has(run.planId)),
      }
    }
    for (const item of this.written.retired ?? []) this.retired.set(item.id, item)
    this.reap()
    for (const plan of this.state.plans) {
      if (plan.botId && (remembers(plan) || plan.memoryVersion !== undefined)) {
        try {
          this.archive.cleanup(plan, this.state.runs)
        } catch {
          /* 档案清理失败不阻塞启动 */
        }
      }
    }
    // 没有 botId 的历史计划一律停用：本地任务卡必须归属明确。
    const legacy = this.state.plans.some((plan) => !plan.botId && (plan.enabled || plan.nextAt !== null))
    if (legacy) this.state = { ...this.state, plans: this.state.plans.map((plan) => (plan.botId ? plan : { ...plan, enabled: false, nextAt: null })) }
    const interrupted = this.state.runs.filter((run) => run.status === 'running')
    if (interrupted.length || legacy || recovered.length) {
      for (const run of interrupted) {
        this.state = settle(this.state, { ...run, status: 'failed', finishedAt: Math.min(host.now(), run.startedAt + ROUTINE_TIMEOUT_MS), result: '上次运行中断，未自动重试。' })
      }
      this.save(this.state)
    }
    this.resumeDeletes()
  }

  hasRun(planId: string, runId: string): boolean {
    return this.state.runs.some((item) => item.planId === planId && item.id === runId)
  }

  isDeleting(botId: string, planId: string): boolean {
    return this.deleting.has(planId) && this.state.plans.some((plan) => plan.id === planId && plan.botId === botId)
  }

  private resumeDeletes(): void {
    if (!this.host.current() || this.closed) return
    for (const id of this.deleting) {
      const plan = this.state.plans.find((item) => item.id === id)
      if (plan?.botId && this.host.available(plan.botId)) {
        try {
          this.finishDelete(plan)
        } catch {
          /* 下一轮再试 */
        }
      }
    }
  }

  private finishDelete(plan: RoutinePlan): void {
    try {
      this.host.revocations?.mark(plan)
      this.purgeFiles(plan)
      this.host.revocations?.clear(plan)
    } catch (error) {
      if (error instanceof RoutineDraining) throw error
      throw new Error('未能清除关联任务、暂存文件或档案。请检查本机数据与目录权限后重试。', { cause: error })
    }
    this.save({ ...this.state, plans: this.state.plans.filter((item) => item.id !== plan.id) })
  }

  private purgeFiles(plan: RoutinePlan): void {
    const bot = plan.botId
    this.host.purgeTasks?.(bot as string, plan.id)
    this.archive.cleanup({ id: plan.id, botId: bot }, [])
    // 原子写的残留 tmp 里可能还带着这个计划，落盘一次就会把它复活，一并清掉。
    for (const name of readdirSync(this.host.dir)) {
      if (!/^\.routines\.json\.proma-[a-f0-9]{24}\.tmp$/.test(name)) continue
      const path = join(this.host.dir, name)
      const stat = lstatSync(path)
      if (!stat.isFile() || stat.nlink !== 1) continue
      const raw = readFileSync(path, 'utf8')
      if (!raw.includes(plan.id)) continue
      let snapshot: RoutineRecord | undefined
      try {
        snapshot = JSON.parse(raw) as RoutineRecord
      } catch {
        continue
      }
      if (Array.isArray(snapshot?.plans) && snapshot.plans.some((item) => item?.id === plan.id && item.botId === bot)) unlinkSync(path)
    }
  }

  /** 删除时把待清理的目录标识与移除计划一起提交。崩溃或权限故障不会遗忘待清理目录。 */
  private reap(): void {
    for (const [id, item] of this.retired) {
      try {
        this.archive.cleanup(item, [])
        this.retired.delete(id)
      } catch {
        /* 目录暂时不可清理，下次再试 */
      }
    }
  }

  private cleanup(before: RoutineRecord, after: RoutineState): void {
    for (const old of before.plans) {
      if (!old.botId || !remembers(old)) continue
      const next = after.plans.find((plan) => plan.id === old.id)
      if (!next || (old === next && before.runs === after.runs)) continue
      try {
        this.archive.cleanup(next, after.runs)
      } catch {
        console.warn('[例行任务] 未能清理旧档案文件，未跟随链接。')
      }
    }
  }

  private save(state: RoutineState, completed?: RoutineRun): void {
    const retired = new Map(this.retired)
    for (const plan of this.written.plans) {
      if (!this.deleting.has(plan.id) && plan.botId && (remembers(plan) || plan.memoryVersion !== undefined) && !state.plans.some((item) => item.id === plan.id)) {
        retired.set(plan.id, { botId: plan.botId, id: plan.id })
      }
    }
    const deleting = state.plans.filter((plan) => this.deleting.has(plan.id)).map((plan) => plan.id)
    const record: RoutineRecord = { ...(!deleting.length ? {} : { deleting }), plans: state.plans, runs: state.runs, ...(!retired.size ? {} : { retired: [...retired.values()] }) }
    try {
      for (const plan of state.plans) {
        if (this.deleting.has(plan.id) && !this.written.deleting?.includes(plan.id)) this.host.revocations?.mark(plan)
      }
      checkRoutineRoot(this.host.dir)
      mkdirSync(this.host.dir, { recursive: true, mode: 0o700 })
      writePrivateFileAtomic(this.file, JSON.stringify(record))
    } catch {
      throw new Error('无法保存例行任务，请检查磁盘空间或目录权限。')
    }
    this.cleanup(this.written, state)
    this.state = state
    this.written = record
    for (const id of this.deleting) if (!deleting.includes(id)) this.deleting.delete(id)
    for (const [id, item] of retired) this.retired.set(id, item)
    this.reap()
    if (this.closed) return
    try {
      this.host.changed(completed, completed && state.plans.find((plan) => plan.id === completed.planId)?.botId)
    } catch {
      /* 推送失败不影响落盘结果 */
    }
  }

  private flush(): void {
    if (!this.pending) return
    if (this.closed && JSON.stringify(loadRecord(this.file)) !== JSON.stringify(this.written)) {
      throw new Error('例行任务文件已变更，已暂停调度，未覆盖新记录。')
    }
    try {
      this.save(this.state, this.pending.completed)
    } catch {
      throw new Error('无法保存例行任务，调度已暂停。将自动重试，请修复磁盘空间或权限后刷新，退出前确认保存。')
    }
    this.pending = undefined
  }

  /** 先撤销权限，再尝试落盘。未写回前阻止新的领取，下一次操作或 tick 必须先补写。 */
  private commitTerminal(state: RoutineState, completed?: RoutineRun): void {
    this.state = state
    this.pending = { completed }
    const active = this.active
    if (active && !state.runs.includes(active.run)) {
      this.active = undefined
      active.controller.abort(completed?.status === 'failed' ? new RoutineFailure(completed.result) : undefined)
    }
    this.flush()
  }

  /** 退出、禁用及注销都能确定实际停止时刻。只有没走到这里的异常退出才需要保守恢复。 */
  close(): void {
    this.closed = true
    if (!this.active) return this.flush()
    const finished: RoutineRun = { ...this.active.run, memoryBase: undefined, taskId: this.active.taskId, status: 'failed', finishedAt: this.host.now(), result: '上次运行中断，未自动重试。' }
    this.commitTerminal(settle(this.state, finished), finished)
  }

  /** 仅供已关闭的引擎补写。不会重新打开会话、触发通知或调用执行器。 */
  flushClosed(): void {
    if (!this.closed) throw new Error('不能补写仍在运行的账号。')
    this.flush()
  }

  forgetBot(botId: string): void {
    const ids = new Set(this.state.plans.filter((plan) => plan.botId === botId).map((plan) => plan.id))
    if (!ids.size) {
      this.flush()
      return
    }
    for (const plan of this.state.plans) {
      if (ids.has(plan.id) && this.deleting.has(plan.id)) this.host.revocations?.clear(plan)
    }
    for (const id of ids) this.deleting.delete(id)
    for (const id of ids) this.waiting.delete(id)
    this.commitTerminal({ plans: this.state.plans.filter((plan) => plan.botId !== botId), runs: this.state.runs.filter((run) => !ids.has(run.planId)) })
  }

  inspect(botId: string, query?: RoutineInspectQuery): RoutineArchiveView {
    if (this.closed || !this.host.current() || !this.host.available(botId)) throw new Error('所属 Bot 已不可用。')
    this.flush()
    const plan = this.state.plans.find((item) => item.id === query?.id && item.botId === botId && !this.deleting.has(item.id))
    if (!plan) throw new Error('没有此计划。')
    return this.archive.query(plan, query ?? {})
  }

  command(cmd: RoutineCommand, botId: string | null): { plans: RoutinePlan[]; runs: RoutineRun[]; hasLegacy?: boolean } {
    if (botId !== null && (!/^bot_[0-9a-f]{8}$/.test(botId) || !this.host.available(botId))) throw new Error('所属 Bot 已不可用。')
    if (!botId && !['list', 'delete'].includes(cmd?.action)) throw new Error('旧计划不能执行或修改，请在指定 Bot 下重新创建。')
    this.apply(cmd, botId)
    const plans = this.state.plans.filter((plan) => (plan.botId ?? null) === botId)
    const ids = new Set(plans.map((plan) => plan.id))
    return { plans, runs: trimHistory(this.state.runs.filter((run) => ids.has(run.planId)), false), ...(botId && this.state.plans.some((plan) => !plan.botId) ? { hasLegacy: true } : {}) }
  }

  private apply(cmd: RoutineCommand, botId: string | null): void {
    if (this.closed || !this.host.current()) throw new Error('请重新打开 Bot。')
    if (!cmd || typeof cmd !== 'object') throw new Error('未知例行任务操作。')
    const retryWrite = !!this.pending
    if (cmd.action !== 'pause' && cmd.action !== 'stop') this.flush()
    if (retryWrite && cmd.action === 'list') this.resumeDeletes()
    const now = this.host.now()
    const { plans, runs } = this.state
    if (cmd.action === 'list') return
    if (cmd.action === 'create') {
      if (!botId) throw new Error('请选择所属 Bot。')
      if (plans.length >= PLAN_LIMIT) throw new Error(`最多保留 ${PLAN_LIMIT} 个例行任务。`)
      const input = routineInput(cmd.input)
      const signature = (plan: Record<string, any>): string => JSON.stringify(routineInput({ ...plan, notification: undefined }))
      const requested = signature(input)
      if (plans.some((plan) => plan.botId === botId && signature(plan) === requested)) {
        throw new Error('相同计划已存在，请查看或修改原计划。')
      }
      const nextAt = nextRoutine(input, now)
      if (!nextAt) throw new Error('没有可执行的未来时间，请检查日期、时区和夏令时。')
      this.save({ plans: [{ ...input, botId, id: randomUUID(), revision: 1, enabled: true, nextAt }, ...plans], runs })
      return
    }
    const plan = plans.find((item) => item.id === cmd.id && (item.botId ?? null) === botId)
    if (!plan || plan.revision !== cmd.revision) throw new Error('计划已变化，请刷新后重试。')
    if (this.deleting.has(plan.id) && cmd.action !== 'delete') throw new Error('该计划正在删除，请稍后重试。')
    const running = this.active?.run.planId === plan.id
    if (cmd.action === 'correct' || cmd.action === 'reset') {
      if (!remembers(plan) || cmd.version !== (plan.memoryVersion ?? 0)) throw new Error('档案已变化，请重新核对。')
      const updated = cmd.action === 'reset' ? { ...plan, memoryHead: undefined, memoryVersion: (cmd.version ?? 0) + 1 } : this.archive.correct(plan, cmd.key ?? '', cmd.correction ?? '')
      this.save({ plans: plans.map((item) => (item === plan ? { ...updated, revision: item.revision + 1 } : item)), runs })
    } else if (cmd.action === 'run') {
      if (this.active || !plan.enabled || (plan.nextAt !== null && plan.nextAt <= now)) throw new Error('计划已暂停、即将执行或有任务正在运行。')
      if (this.awaitingCheckpoint(plan)) throw new Error('正在核对上次检查点，请稍后试跑。')
      if (this.backlogged(plan.id)) throw new Error('此计划的失败汇报积压过多，请检查渠道与磁盘。')
      const guard = plan.frequency === 'interval' ? 60_000 : ROUTINE_TIMEOUT_MS
      if (cmd.trial && (!plan.nextAt || plan.nextAt - now <= guard)) throw new Error('已接近或到达正式排期，不额外试跑。')
      this.claim(plan, now, true, now, cmd.trial)
    } else if (cmd.action === 'delete') {
      const remaining = runs.filter((run) => run.planId !== plan.id)
      if (!plan.botId) {
        this.save({ plans: plans.filter((item) => item !== plan), runs: remaining })
        return
      }
      this.host.requireWriter?.(plan.botId)
      this.host.revokeReports?.(plan.botId, plan.id)
      this.waiting.delete(plan.id)
      if (!this.deleting.has(plan.id)) {
        this.deleting.add(plan.id)
        this.commitTerminal({ plans: plans.map((item) => (item === plan ? { ...item, enabled: false, nextAt: null } : item)), runs: remaining })
      }
      this.finishDelete(plan)
    } else {
      const next: RoutinePlan = { ...plan, revision: plan.revision + 1 }
      if (cmd.action === 'pause' || cmd.action === 'stop') {
        if (cmd.action === 'stop' && !running) throw new Error('任务已结束。')
        if (cmd.action === 'pause') {
          next.enabled = false
          next.nextAt = null
        }
      } else if (cmd.action === 'edit' || cmd.action === 'resume') {
        if (running) throw new Error('请先停止当前执行。')
        if (cmd.action === 'edit') {
          const input = routineInput({ ...cmd.input, mode: cmd.input?.mode ?? plan.mode })
          if (input.mode !== plan.mode) {
            if (remembers(plan) && cmd.memoryVersion !== (plan.memoryVersion ?? 0)) throw new Error('档案已变化，请核对后重新确认切换模式。')
            next.memoryVersion = remembers(plan) ? (plan.memoryVersion ?? 0) + 1 : plan.memoryVersion ?? 0
            delete next.memoryHead
            delete next.mode
          }
          if (input.instruction !== plan.instruction) delete next.notification
          delete next.intervalMinutes
          delete next.weekdays
          Object.assign(next, input)
        } else next.enabled = true
        next.nextAt = next.enabled ? nextRoutine(next, now) : null
        if (next.enabled && !next.nextAt) throw new Error('没有可执行的未来时间，请调整计划。')
      } else throw new Error('未知例行任务操作。')
      const state: RoutineState = { plans: plans.map((item) => (item === plan ? next : item)), runs }
      if (running && this.active) {
        this.commitTerminal(settle(state, { ...this.active.run, status: 'cancelled', result: '用户已停止。', finishedAt: now }))
      } else if (cmd.action === 'pause') this.commitTerminal(state)
      else this.save(state)
    }
  }

  // 快照先暂存；只有成功任务的终态和档案指针一并落盘后，下一次才能读到这个版本。
  private promote(state: RoutineState, run: RoutineRun): RoutineState {
    if (run.status !== 'success' || run.manual || run.memoryBase === undefined) return state
    const plan = state.plans.find((item) => item.id === run.planId)
    if (!plan) return state
    try {
      const next = this.archive.promote(plan, run)
      delete run.memoryPending
      if (next !== plan) {
        const waiting = this.waiting.get(plan.id)
        if (waiting?.revision === plan.revision) waiting.revision = next.revision
        run.memoryNote = `已保存档案 v${next.memoryVersion}`
        return { ...state, plans: state.plans.map((item) => (item === plan ? next : item)) }
      }
      if ((plan.memoryVersion ?? 0) !== run.memoryBase) run.memoryNote = '档案已更新，本轮未覆盖。'
    } catch {
      run.memoryPending = true
      run.memoryNote = '检查点暂不可用，已暂停本计划的下一次领取。请检查存储，或核对后重置档案。'
    }
    return state
  }

  /** 未知是成功还是中断的候选，必须先按 runId 对账。用户主动清空后的旧基线不再阻塞。 */
  private awaitingCheckpoint(plan: RoutinePlan): boolean {
    return remembers(plan) && this.state.runs.some((run) => run.planId === plan.id && !run.manual && needsRoutineHandoff(run) && run.memoryBase === (plan.memoryVersion ?? 0))
  }

  private backlogged(planId: string): boolean {
    return this.state.runs.filter((run) => run.planId === planId && needsRoutineHandoff(run)).length >= MAX_PENDING
  }

  /** 每个 Bot 每轮对账一条；同 Bot 内轮转，故障记录不阻塞其他记录。只补交接，不重派工作。 */
  private recoverReport(): void {
    const plans = new Map(this.state.plans.map((plan) => [plan.id, plan]))
    const groups = new Map<string, RoutineRun[]>()
    for (const item of this.state.runs) {
      if (!needsRoutineHandoff(item)) continue
      const bot = plans.get(item.planId)?.botId
      if (!bot) continue
      const group = groups.get(bot) ?? []
      group.push(item)
      groups.set(bot, group)
    }
    const updates = new Map<string, RoutineRun>()
    for (const [bot, group] of groups) {
      const last = group.findIndex((run) => run.id === this.lastRecovery.get(bot))
      const run = group[last <= 0 ? group.length - 1 : last - 1]
      if (!run) continue
      this.lastRecovery.set(bot, run.id)
      try {
        if (!this.host.available(bot)) continue
        if (run.memoryPending) {
          updates.set(run.id, { ...run })
          continue
        }
        if (!this.host.recoverReport) continue
        const plan = plans.get(run.planId)
        if (!plan) continue
        const recovered = this.host.recoverReport(plan, run)
        updates.set(run.id, { ...run, taskId: recovered.taskId, ...(recovered.result ? { status: 'success' as RoutineRunStatus, result: recovered.result } : {}) })
      } catch {
        /* 单条对账失败留给下一轮 */
      }
    }
    if (!updates.size) return
    let state = this.state
    for (const record of [...updates.values()]) {
      const pendingArchive = record.memoryPending
      state = this.promote(state, record)
      if (pendingArchive && record.memoryPending) updates.delete(record.id)
    }
    if (updates.size) this.save({ ...state, runs: trimHistory(state.runs.map((item) => updates.get(item.id) ?? item), true) })
  }

  tick(): void {
    if (this.closed || !this.host.current()) return
    this.flush()
    this.reap()
    this.resumeDeletes()
    this.recoverReport()
    const now = this.host.now()
    if (this.lastTick !== undefined && (now < this.lastTick || now - this.lastTick > ROUTINE_GRACE_MS)) this.waiting.clear()
    this.lastTick = now
    if (this.active) {
      const bot = this.state.plans.find((plan) => plan.id === this.active?.run.planId)?.botId
      if (bot && !this.host.available(bot)) this.forgetBot(bot)
    }
    const due = this.state.plans
      .filter((plan) => plan.enabled && plan.nextAt !== null && plan.nextAt <= now && !this.backlogged(plan.id) && plan.botId && this.host.available(plan.botId))
      .sort((a, b) => Number(a.nextAt) - Number(b.nextAt))
    for (const plan of due) {
      if (this.waiting.get(plan.id)?.revision !== plan.revision) this.waiting.set(plan.id, { revision: plan.revision, observed: now })
    }
    for (const plan of due) {
      if (this.active) break
      if (this.awaitingCheckpoint(plan)) continue
      this.claim(plan, now, false, this.waiting.get(plan.id)?.observed ?? now)
      this.waiting.delete(plan.id)
    }
  }

  /** 领取一次运行：先落盘运行记录（错过宽限的直接记 skipped），再驱动执行器。 */
  private claim(plan: RoutinePlan, now: number, manual: boolean, observed = now, trial = false): void {
    let scheduledAt = manual ? now : plan.nextAt ?? now
    if (!manual && plan.frequency === 'interval') {
      scheduledAt = latestInterval(plan, scheduledAt, now)
    } else if (observed - scheduledAt > ROUTINE_GRACE_MS) {
      const latest = nextRoutine(plan, observed - ROUTINE_GRACE_MS - 1)
      if (latest !== null && latest <= now) scheduledAt = latest
    }
    const missed = observed - scheduledAt > ROUTINE_GRACE_MS
    const run: RoutineRun = {
      id: randomUUID(),
      planId: plan.id,
      title: plan.title,
      startedAt: now,
      scheduledAt,
      manual,
      ...(trial ? { trial: true } : {}),
      status: missed ? 'skipped' : 'running',
      result: missed ? '错过超过 30 分钟，已跳过积压执行。' : '',
      ...(missed ? { finishedAt: now } : remembers(plan) ? { memoryBase: plan.memoryVersion ?? 0 } : {}),
    }
    const next: RoutinePlan = { ...plan, revision: plan.revision + 1, nextAt: manual ? plan.nextAt : nextRoutine(plan, missed ? now : scheduledAt) }
    this.save(
      {
        plans: this.state.plans.map((item) => (item === plan ? next : item)),
        runs: trimHistory([run, ...this.state.runs], true),
      },
      missed ? run : undefined,
    )
    if (missed) return
    const controller = new AbortController()
    this.active = { run, controller }
    let memory: RoutineMemoryHandle | undefined
    const finish = (status: RoutineRunStatus, result: string): void => {
      const active = this.active
      if (active?.run !== run) return
      const completed: RoutineRun = { ...run, taskId: active.taskId, status, result, finishedAt: this.host.now() }
      if (!this.host.current()) {
        completed.status = 'failed'
        completed.result = '登录或 Bot 状态已变化。'
      }
      if (memory && completed.status === 'success') completed.memoryNote = memory.status().note
      if (completed.status === 'failed') delete completed.memoryBase
      try {
        this.commitTerminal(settle(this.promote(this.state, completed), completed), completed)
      } catch {
        try {
          this.host.changed()
        } catch {
          /* 推送失败留给下次操作补写 */
        }
      }
    }
    const timer = setTimeout(() => finish('failed', '执行超过 30 分钟，已停止。'), ROUTINE_TIMEOUT_MS)
    controller.signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
    if (remembers(plan)) {
      try {
        memory = this.archive.begin(plan, run, () =>
          !controller.signal.aborted &&
          this.active?.run === run &&
          this.host.current() &&
          !!plan.botId &&
          this.host.available(plan.botId) &&
          (this.state.plans.find((item) => item.id === plan.id)?.memoryVersion ?? 0) === run.memoryBase,
        )
      } catch {
        finish('failed', '档案损坏或不可用，请核对权限或重置。')
        return
      }
    }
    void this.host
      .execute(plan, controller.signal, run, (taskId) => {
        const active = this.active
        if (active?.run === run) active.taskId = taskId
      }, memory)
      .then((text) => {
        if (!text.trim()) finish('failed', '模型没有返回文本。')
        else finish('success', text.length > 12_000 ? `${text.slice(0, 12_000)}…（已截断）` : text)
      })
      .catch((error) => finish('failed', error instanceof RoutineFailure ? error.message : '执行失败，请检查网络或官方模型后重试。'))
  }
}

/** Pacer 可能先于调度器恢复。这里只读意图，不能在 TaskStore.mutate 的临界区构造引擎并触发清理。 */
export function pendingDelete(dir: string, botId: string, planId: string): boolean {
  const record = loadRecord(join(dir, 'routines.json'))
  return !!record.deleting?.includes(planId) && record.plans.some((plan) => plan.id === planId && plan.botId === botId)
}

/**
 * 裁剪归档任务前，先把这些任务对应的例行运行标记为"任务已裁掉"。
 * 清理不能顺带启动调度器、恢复其他任务或回收档案。即便已有活动引擎，也必须重读原文件；
 * 缺失、不可读和内存/磁盘分歧都不能作为"没有计划"的证明。
 */
export function prepareArchivedRuns(
  dir: string,
  botId: string,
  tasks: BotTask[],
  exclusive: boolean,
  revocations: RoutineRevocations,
  engine?: RoutineEngine,
): RoutineArchivePrepare {
  const file = join(dir, 'routines.json')
  const unavailable = (): RoutineArchivePrepare => ({ skipped: tasks.map((task) => ({ taskId: task.id, reason: 'routine-unavailable' })) })
  let record: RoutineRecord
  try {
    record = loadRecord(file, true)
  } catch {
    return unavailable()
  }
  if (engine && (engine.closed || !engine.host.current() || engine.pending || engine.file !== file || JSON.stringify(record) !== JSON.stringify(engine.written))) return unavailable()
  const skipped: Array<{ taskId: string; reason: string }> = []
  const updates = new Set<string>()
  for (const task of tasks) {
    const origin = task.routine
    if (!origin || task.botId !== botId) {
      skipped.push({ taskId: task.id, reason: 'routine-conflict' })
      continue
    }
    const plan = record.plans.find((item) => item.id === origin.planId)
    const run = record.runs.find((item) => item.id === origin.runId)
    const conflict = record.runs.some((item) => item.taskId === task.id && item.id !== origin.runId) || record.retired?.some((item) => item.id === origin.planId)
    let blocked: boolean
    try {
      blocked = revocations.blocked(botId, origin.planId)
    } catch {
      return unavailable()
    }
    if (blocked || record.deleting?.includes(origin.planId) || run?.status === 'running' || run?.memoryPending) {
      skipped.push({ taskId: task.id, reason: 'busy' })
    } else if (conflict || (plan && plan.botId !== botId) || (run && (run.planId !== origin.planId || (run.taskId && run.taskId !== task.id)))) {
      skipped.push({ taskId: task.id, reason: 'routine-conflict' })
    } else if (!plan && !exclusive) {
      skipped.push({ taskId: task.id, reason: 'unknown-instance' })
    } else if (run && !run.taskPurged) updates.add(run.id)
  }
  if (!updates.size) return { skipped }
  const commit = (): void => {
    if (JSON.stringify(loadRecord(file, true)) !== JSON.stringify(record)) throw new Error('例行任务记录已变更，请重试。')
    const runs: RoutineRun[] = (engine?.state.runs ?? record.runs).map((run) => (updates.has(run.id) ? { ...run, taskId: undefined, taskPurged: true } : run))
    const next = { ...record, runs }
    writePrivateFileAtomic(file, JSON.stringify(next))
    if (engine) {
      engine.written = next
      engine.state = { ...engine.state, runs }
      try {
        engine.host.changed()
      } catch {
        /* 推送失败不影响标记 */
      }
    }
  }
  return { skipped, commit }
}

// ── 对外装配：把引擎 + 执行器 + 任务仓库缝成 D3/D4 需要的注入面 ──────────────

/** 一次例行执行的输入（官方 `runRoutine(input)`）。 */
export interface RoutineRunInput {
  owner: string
  bot: string
  plan: RoutinePlan
  run: RoutineRun
  signal: AbortSignal
  /** 本轮派生的任务卡 id 回填（引擎用它把 taskId 记进运行记录） */
  linked?: (taskId: string) => void
  /** 跨次档案能力（archive.begin 产出） */
  memory?: RoutineMemoryHandle
  /** 本轮使用的模型路由，透传给任务卡 */
  route?: unknown
  /** 本轮被限制的能力说明；非空即直接停止 */
  blocked?: string
}

/** 执行器接缝：`createRoutineWorker()` 的产物形状。 */
export type RoutineDispatcher = (input: RoutineRunInput) => Promise<string>

/** `recoverRoutineReport` 的入出参。 */
export interface RoutineReportRecovery {
  owner: string
  bot: string
  plan: RoutinePlan
  run: RoutineRun
  route?: unknown
}

export interface RoutineRecoveredReport {
  taskId?: string
  result?: string
}

/** 例行引擎用到的任务仓库切片（D4 task-store 直接可满足）。 */
export interface RoutineTaskPort {
  requireWriter: (ownerId: string, botId: string) => void
  /** 官方 tasks.list(owner, bot, true) */
  list: (ownerId: string, botId: string) => BotTask[]
  get: (ownerId: string, botId: string, taskId: string) => BotTask
  save: (ownerId: string, task: BotTask) => BotTask
  /** 官方 tasks.create(owner, bot, input, now)；input 形状见 task-store.TaskCreateInput */
  create: (ownerId: string, botId: string, input: any, at: number) => BotTask
  onTerminal: (ownerId: string, botId: string, taskId: string, listener: (task: BotTask) => void) => () => void
  appendBoard?: (ownerId: string, botId: string, taskId: string, entry: any) => unknown
  appendEvent?: (ownerId: string, botId: string, taskId: string, event: any) => void
}

/** `createRoutineEngine` 的注入面：例行内部各模块 + 外部（D4/D6/D8）接缝。 */
export interface RoutineEngineDeps {
  /** 例行根目录（`<accountRoot>/routines`）。 */
  dir: string
  /** 本地单用户 owner；缺省 LOCAL_BOT_OWNER。 */
  owner?: string
  now?: () => number
  /** 会话/登录仍有效（官方 host.current）。缺省恒真。 */
  current?: () => boolean
  /** Bot 可用性（官方 host.available）。缺省恒真。 */
  available?: (botId: string) => boolean
  revocations?: RoutineRevocations
  /** 写权闸门（默认走 tasks.requireWriter）。 */
  requireWriter?: (botId: string) => void
  /** 撤销在飞的例行汇报 → D4 `runtime.revokeRoutineReports`。 */
  revokeReports?: (botId: string, planId: string) => void
  /** 裁掉该计划的例行任务 → D4 `runtime.purgeRoutine`。 */
  purgeTasks?: (botId: string, planId: string) => void
  /** 接管失败汇报 → D4 `runtime.recoverRoutineReport`。缺省用 tasks 自建任务卡。 */
  recoverReport?: (input: RoutineReportRecovery) => RoutineRecoveredReport
  /** 驱动 Bot 跑一轮 → D5 worker / D4 `runtime.runRoutine`。缺省明确未启用。 */
  dispatch?: RoutineDispatcher
  /** 任务仓库切片（runRoutine 回填 taskId、recoverRoutineReport 建卡用）。 */
  tasks?: RoutineTaskPort
  /** 停止一次在飞例行任务（官方 stopRoutine）。缺省只标任务卡，不唤醒调度器。 */
  stop?: (ownerId: string, task: BotTask, failure?: string) => void
  /** 状态变更推送（D8 接 IPC）。 */
  changed?: (run?: RoutineRun, botId?: string) => void
  /** 归档裁剪时的"本实例独占"标志（官方 app.isPackaged）。 */
  exclusive?: boolean
}

/** `createRoutineEngine` 的产物：调度器 + D3/D4 注入位。 */
export interface RoutineEngineApi extends RoutineEngine {
  /** D4 `TaskRuntimeDeps.routineDeleting` */
  routineDeleting: NonNullable<TaskRuntimeDeps['routineDeleting']>
  /** D3 `InjectedTaskRuntime.revokeRoutineReports` */
  revokeRoutineReports: (ownerId: string, botId: string, planId: string) => void
  /** D3 `InjectedTaskRuntime.purgeRoutine` */
  purgeRoutine: (ownerId: string, botId: string, planId: string) => void
  /** D3 `InjectedTaskRuntime.recoverRoutineReport` */
  recoverRoutineReport: (input: RoutineReportRecovery) => RoutineRecoveredReport
  /** D3 `InjectedTaskRuntime.runRoutine` */
  runRoutine: RoutineDispatcher
  /** 归档裁剪（D4 purgeArchivedTasks 的 routine 前置） */
  prepareArchivedRuns: (botId: string, tasks: BotTask[], exclusive?: boolean) => RoutineArchivePrepare
  /** Bot 被删除/隐藏时丢掉它的计划与运行 */
  forget: (ownerId: string, botId: string) => void
}

/**
 * 组装例行引擎。
 *
 * 缺省桩（D8 必须换成真实实现，否则调用会明确失败而不是静默假成功）：
 * - `dispatch` 缺省：`runRoutine` 直接抛「例行执行器未装配（D8）。」
 * - `tasks` 缺省：`recoverRoutineReport` 抛「汇报不可用。」
 * - `revokeReports` / `purgeTasks` 缺省：no-op（删除只做标记，不裁任务卡）。
 */
export function createRoutineEngine(deps: RoutineEngineDeps): RoutineEngineApi {
  const owner = deps.owner ?? LOCAL_BOT_OWNER
  const now = deps.now ?? Date.now
  const current = deps.current ?? (() => true)
  const available = deps.available ?? (() => true)
  const assertOwner = (candidate: string): void => {
    if (candidate !== owner) throw new Error('登录已变更。')
  }
  const requireWriter = (botId: string): void => {
    if (deps.requireWriter) deps.requireWriter(botId)
    else deps.tasks?.requireWriter(owner, botId)
  }

  /** 官方 runtime.recoverRoutineReport：找同 runId 的任务卡，没有就补一张失败卡好让汇报有落点。 */
  const recoverRoutineReport = (input: RoutineReportRecovery): RoutineRecoveredReport => {
    if (deps.recoverReport) return deps.recoverReport(input)
    const { bot, plan, run } = input
    const tasks = deps.tasks
    if (!plan.botId || !current() || !tasks || !available(bot) || plan.botId !== bot || run.planId !== plan.id || run.status !== 'failed' || run.taskPurged) {
      throw new Error('不可接管此记录。')
    }
    tasks.requireWriter(owner, bot)
    const matched = tasks.list(owner, bot).find((task) => task.routine?.runId === run.id && task.routine.planId === plan.id)
    if (matched) return { taskId: matched.id, result: matched.status === 'done' ? matched.result : undefined }
    const task = tasks.create(
      owner,
      bot,
      { routine: { planId: plan.id, runId: run.id, timeZone: plan.timeZone }, modelRoute: input.route, goal: `例行：${run.title}`, title: run.title.slice(0, 40) },
      now(),
    )
    deps.stop?.(owner, task, '例行工作未能启动或运行中断，未自动重试。')
    return { taskId: task.id }
  }

  /** 官方 runtime.runRoutine：查删除标记 → 交给 worker → 截断超长正文。 */
  const runRoutine: RoutineDispatcher = async (input) => {
    if (api.routineDeleting(input.owner, input.bot, input.plan.id)) throw new Error('计划正在删除。')
    if (!deps.dispatch) throw new Error('例行执行器未装配（D8）。')
    const text = await deps.dispatch(input)
    // 正文上限 12k；全文交给 read_routine_report 分段取，汇报正文不进上下文。
    return text.length > 12_000 ? `${text.slice(0, 12_000)}…` : text
  }

  const engine = new RoutineEngine({
    dir: deps.dir,
    now,
    current,
    available,
    revocations: deps.revocations,
    requireWriter,
    revokeReports: deps.revokeReports,
    purgeTasks: deps.purgeTasks,
    recoverReport: (plan, run) => (deps.recoverReport ?? recoverRoutineReport)({ owner, bot: plan.botId as string, plan, run }),
    execute: (plan, signal, run, linked, memory) =>
      runRoutine({ owner, bot: plan.botId as string, plan, run, signal, linked, memory }),
    changed: deps.changed ?? (() => undefined),
  })

  const api = Object.assign(engine, {
    routineDeleting: (candidate: string, botId: string, planId: string): boolean => {
      if (candidate !== owner) return true
      try {
        return engine.isDeleting(botId, planId) || !!deps.revocations?.blocked(botId, planId)
      } catch {
        return true
      }
    },
    revokeRoutineReports: (candidate: string, botId: string, planId: string): void => {
      assertOwner(candidate)
      deps.revokeReports?.(botId, planId)
    },
    purgeRoutine: (candidate: string, botId: string, planId: string): void => {
      assertOwner(candidate)
      if (!current() || !available(botId)) throw new Error('所属 Bot 已不可用。')
      deps.purgeTasks?.(botId, planId)
    },
    recoverRoutineReport,
    runRoutine,
    prepareArchivedRuns: (botId: string, tasks: BotTask[], exclusive = deps.exclusive ?? false): RoutineArchivePrepare => {
      if (!current() || !available(botId)) throw new Error('所属 Bot 已不可用。')
      requireWriter(botId)
      if (!deps.revocations) return { skipped: tasks.map((task) => ({ taskId: task.id, reason: 'routine-unavailable' })) }
      return prepareArchivedRuns(deps.dir, botId, tasks, exclusive, deps.revocations, engine)
    },
    forget: (candidate: string, botId: string): void => {
      assertOwner(candidate)
      engine.forgetBot(botId)
    },
  })
  return api
}

/**
 * 编译期断言（纯类型）：导出的例行注入位形状可喂给
 * D3 `MainBotServiceOptions.runtime`（Partial<InjectedTaskRuntime>）与
 * D4 `TaskRuntimeDeps.routineDeleting`。不满足时报错的是本行，不是装配处。
 */
type _RoutineRuntimeSlots = Pick<RoutineEngineApi, 'revokeRoutineReports' | 'purgeRoutine' | 'recoverRoutineReport' | 'runRoutine'> extends Partial<InjectedTaskRuntime> ? true : never
const _routineRuntimeSlots: _RoutineRuntimeSlots = true
/** D4：例行删除中标记查询位。 */
type _RoutineDeletingSlot = RoutineEngineApi['routineDeleting'] extends TaskRuntimeDeps['routineDeleting'] ? true : never
const _routineDeletingSlot: _RoutineDeletingSlot = true
void _routineRuntimeSlots
void _routineDeletingSlot
