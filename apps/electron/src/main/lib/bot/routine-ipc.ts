/**
 * 例行 IPC 处理器定义（Stage D 强行移植 · D5）
 *
 * 官方 slice：`src__main__lib__bot__routine-ipc.ts.slice.js`。
 * 官方在这里 `ipcMain.handle(...)` + `app.once('will-quit')` + `setInterval`。
 * **本模块只定义 handler 与生命周期逻辑，不 import electron、不在任何顶层注册监听**：
 * 通过 `handlers` 映射表 + `register(push)` 交给 D8 的主进程注册中心接线。
 *
 * 与官方的差异（全部记进 D5 汇报）：
 * - 单用户：owner 固定 `LOCAL_BOT_OWNER`，`caller()` 的窗口/frame 校验交给 D8；
 * - `routineDir` 走本地 `getBotsOwnerDir(owner)/routines`（官方 `<accountRoot>/bots/routines`）；
 * - 系统通知、设置开关、Bot 窗口唤醒全部降级为注入接缝（`notify` / `paused` / `reveal`），
 *   缺省 no-op —— 那些是 D7 的能力；
 * - `createRoutineTool`（D6）降级为注入接缝 `createTool`，缺省返回 null。
 */

import { join } from 'node:path'
import { getBotsOwnerDir } from '../config-paths'
import { LOCAL_BOT_OWNER } from './bot-quota'
import { startRoutineTicker, type RoutineCommand, type RoutineRun } from './routine-clock'
import type { RoutineArchiveView } from './routine-archive'
import { RoutineDraining, createRoutineEngine, pendingDelete, prepareArchivedRuns, type RoutineArchivePrepare, type RoutineEngineApi, type RoutineInspectQuery, type RoutineReportRecovery } from './routine-engine'
import { createRoutineRevocations, type RoutineRevocations } from './routine-revocations'

/** 频道常量。TODO(D8)：与 preload/renderer 侧同名常量对齐后移到 `@proma/shared`。 */
export const ROUTINE_IPC_CHANNELS = {
  command: 'bot-routine:command',
  archive: 'bot-routine:archive',
  takeNotice: 'bot-routine:take-notice',
  changed: 'bot-routine:changed',
} as const

/** `<accountRoot>/routines`（官方 routineDir）。 */
export function routineDir(ownerId: string = LOCAL_BOT_OWNER): string {
  return join(getBotsOwnerDir(ownerId), 'routines')
}

/** 删除标记目录（官方 `<accountRoot>/bots/tasks`，本地少一层 bots）。 */
export function routineTasksMarkerRoot(ownerId: string = LOCAL_BOT_OWNER): string {
  return join(getBotsOwnerDir(ownerId), 'tasks')
}

/** routine-ipc 需要的外部能力（D3 service / D4 runtime / D6 工具 / D7 通知）。 */
export interface RoutineIpcHost {
  now?: () => number
  /** 会话/登录仍有效 */
  current?: () => boolean
  available?: (ownerId: string, botId: string) => boolean
  requireWriter?: (ownerId: string, botId: string) => void
  /** 撤销在飞汇报 → D4 `runtime.revokeRoutineReports` */
  revokeReports?: (ownerId: string, botId: string, planId: string) => void
  /** 裁掉该计划的例行任务 → D4 `runtime.purgeRoutine` */
  purgeTasks?: (ownerId: string, botId: string, planId: string) => void
  /** 接管失败汇报 → D4 `runtime.recoverRoutineReport` */
  recoverReport?: (input: RoutineReportRecovery) => { taskId?: string; result?: string }
  /** 驱动一轮 → D5 worker / D4 `runtime.runRoutine` */
  execute?: (input: Parameters<RoutineEngineApi['runRoutine']>[0]) => Promise<string>
  /** 状态变更推送（D8 → webContents.send(ROUTINE_IPC_CHANNELS.changed)） */
  broadcast?: (ownerId: string, run?: RoutineRun, botId?: string) => void
  /** 失败/跳过时的系统通知（D7）；缺省不发通知 */
  notify?: (ownerId: string, payload: { botId: string; run: RoutineRun; outcome: string }) => void
  /** 后台暂停（官方 getSettings().botBackgroundPausedUntilOpen） */
  paused?: () => boolean
  /** 独占本机数据根（官方 app.isPackaged） */
  exclusive?: boolean
  /** 例行工具（D6 `createRoutineTool`）；缺省不提供 */
  createTool?: (actions: {
    command: (cmd: RoutineCommand) => unknown
    inspect: (query: RoutineInspectQuery) => RoutineArchiveView
    confirm: (request: unknown) => Promise<boolean>
  }) => unknown
  /** 模型侧改计划前的确认（D6）；缺省拒绝 */
  confirm?: (ownerId: string, botId: string, request: unknown) => Promise<boolean>
}

/** 面板一次命令的返回。 */
export interface RoutineCommandResult {
  plans: ReturnType<RoutineEngineApi['command']>['plans']
  runs: ReturnType<RoutineEngineApi['command']>['runs']
  hasLegacy?: boolean
}

export interface RoutineNotice {
  botId: string
  planId: string
  runId: string
}

/** IPC 边界统一错误包装。 */
export interface RoutineIpcFailure {
  ok: false
  error: string
  /** RoutineDraining：调用方稍后重试即可 */
  retry?: true
}

export interface RoutineIpcService {
  /** 引擎（含 D3/D4 注入位）；顺带做 RoutineDraining 重试 */
  command: (ownerId: string, botId: string | null, cmd: RoutineCommand) => Promise<RoutineCommandResult | RoutineIpcFailure>
  archive: (ownerId: string, botId: string, query: RoutineInspectQuery) => RoutineArchiveView | RoutineIpcFailure
  /** 渲染端起来后领取"该定位到哪个失败运行"，取一次即清空 */
  takeNotice: (ownerId: string) => RoutineNotice | null
  /** 手动跑一次调度轮询；定时器版见 startTicker */
  tick: (ownerId: string) => void
  /** 起调度心跳（15s），返回停止函数 */
  startTicker: (ownerId?: string) => () => void
  /** 关闭并补写；补写失败时留在待落盘表里下次再试 */
  close: (ownerId: string) => void
  flushClosed: (ownerId?: string) => void
  isDeleting: (ownerId: string, botId: string, planId: string) => boolean
  prepareArchivedRuns: (ownerId: string, botId: string, tasks: Parameters<typeof prepareArchivedRuns>[2]) => RoutineArchivePrepare
  forget: (ownerId: string, botId: string) => void
  trial: (ownerId: string, botId: string, planId: string, revision: number) => Promise<RoutineCommandResult | RoutineIpcFailure>
  tool: (ownerId: string, botId: string) => unknown
  /** channel → handler。D8 拿去 `ipcMain.handle(channel, (event, ...args) => handler(...args))` */
  handlers: Record<(typeof ROUTINE_IPC_CHANNELS)[keyof typeof ROUTINE_IPC_CHANNELS], (ownerId: string, ...args: any[]) => unknown>
  /** 只把 handler 交给外部注册器；本模块自己从不注册任何监听 */
  register: (push: (channel: string, handler: (ownerId: string, ...args: any[]) => unknown) => void) => void
}

/** 失败/跳过的通知文案。 */
function noticeOutcome(run: RoutineRun): string {
  return run.status === 'skipped' ? '已跳过' : '执行失败'
}

/**
 * 建例行 IPC 服务：每个 owner 至多一个活跃引擎，磁盘暂时写不进去的引擎进 waitingForDisk，
 * 下次同 owner 操作前先补写，避免用旧内存状态覆盖新记录。
 */
export function createRoutineIpc(deps: RoutineIpcHost = {}): RoutineIpcService {
  const now = deps.now ?? Date.now
  const current = deps.current ?? (() => true)
  const available = deps.available ?? (() => true)
  let active: { owner: string; engine: RoutineEngineApi } | undefined
  const waitingForDisk = new Map<string, RoutineEngineApi>()
  const revocations = new Map<string, RoutineRevocations>()
  let revealFor: RoutineNotice | undefined

  const revocationFor = (ownerId: string): RoutineRevocations => {
    const cached = revocations.get(ownerId)
    if (cached) return cached
    const created = createRoutineRevocations({
      accountRoot: getBotsOwnerDir(ownerId),
      dir: routineDir(ownerId),
      requireWriter: (botId) => {
        if (!current()) throw new Error('登录已变更。')
        deps.requireWriter?.(ownerId, botId)
      },
    })
    revocations.set(ownerId, created)
    return created
  }

  const scheduler = (ownerId: string): RoutineEngineApi => {
    if (active?.owner === ownerId) return active.engine
    const pending = waitingForDisk.get(ownerId)
    if (pending) {
      try {
        pending.flushClosed()
        waitingForDisk.delete(ownerId)
      } catch {
        /* 仍然写不进去就继续用旧引擎，由 flushClosed 兜底 */
      }
    }
    const engine = createRoutineEngine({
      dir: routineDir(ownerId),
      owner: ownerId,
      now,
      current,
      available: (botId) => available(ownerId, botId),
      revocations: revocationFor(ownerId),
      requireWriter: deps.requireWriter ? (botId) => deps.requireWriter?.(ownerId, botId) : undefined,
      revokeReports: deps.revokeReports ? (botId, planId) => deps.revokeReports?.(ownerId, botId, planId) : undefined,
      purgeTasks: (botId, planId) => {
        if (!current() || !available(ownerId, botId)) throw new Error('所属 Bot 已不可用。')
        if (revealFor?.planId === planId) revealFor = undefined
        deps.purgeTasks?.(ownerId, botId, planId)
      },
      recoverReport: deps.recoverReport ? (input) => deps.recoverReport?.(input) ?? {} : undefined,
      dispatch: deps.execute ? (input) => deps.execute?.(input) ?? Promise.reject(new Error('例行执行未装配（D8）。')) : undefined,
      exclusive: deps.exclusive,
      changed: (run, botId) => {
        if (!current()) return
        deps.broadcast?.(ownerId, run, botId)
        if (!run || !botId || run.taskId || run.status === 'success') return
        revealFor = { botId, planId: run.planId, runId: run.id }
        deps.notify?.(ownerId, { botId, run, outcome: noticeOutcome(run) })
      },
    })
    active = { owner: ownerId, engine }
    return engine
  }

  const close = (ownerId: string): void => {
    const target = active?.owner === ownerId ? active.engine : undefined
    active = undefined
    if (!target) return
    try {
      target.close()
    } catch {
      waitingForDisk.set(ownerId, target)
    }
  }

  const flushClosed = (ownerId?: string): void => {
    for (const owner of [...waitingForDisk.keys()]) {
      if (ownerId && owner !== ownerId) continue
      try {
        waitingForDisk.get(owner)?.flushClosed()
        waitingForDisk.delete(owner)
      } catch {
        /* 磁盘仍不可写，留给下一轮 */
      }
    }
  }

  const failure = (error: unknown): RoutineIpcFailure =>
    error instanceof RoutineDraining ? { ok: false, error: error.message, retry: true } : { ok: false, error: error instanceof Error ? error.message : String(error) }

  /** 删除撞上 RoutineDraining 时最多等 15 秒，等完先看是否已删完再决定是否重报。 */
  const command = async (ownerId: string, botId: string | null, cmd: RoutineCommand): Promise<RoutineCommandResult | RoutineIpcFailure> => {
    try {
      if (botId !== null && typeof botId !== 'string') throw new Error('请选择所属 Bot。')
      const engine = scheduler(ownerId)
      const deadline = Date.now() + 15_000
      for (;;) {
        try {
          return engine.command(cmd, botId)
        } catch (error) {
          if (!(error instanceof RoutineDraining) || cmd?.action !== 'delete' || !botId) throw error
          const remaining = deadline - Date.now()
          if (remaining <= 0) throw error
          await Promise.race([error.done, new Promise<never>((_, reject) => setTimeout(() => reject(error), remaining))])
          if (active?.engine !== engine || !current()) throw new Error('登录已变更。')
          if (!engine.isDeleting(botId, String(cmd.id))) return engine.command({ action: 'list' }, botId)
        }
      }
    } catch (error) {
      return failure(error)
    }
  }

  const archive = (ownerId: string, botId: string, query: RoutineInspectQuery): RoutineArchiveView | RoutineIpcFailure => {
    try {
      if (typeof botId !== 'string') throw new Error('请选择所属 Bot。')
      return scheduler(ownerId).inspect(botId, query)
    } catch (error) {
      return failure(error)
    }
  }

  const takeNotice = (ownerId: string): RoutineNotice | null => {
    if (!current() || !revealFor) return null
    const { botId, planId, runId } = revealFor
    revealFor = undefined
    return available(ownerId, botId) ? { botId, planId, runId } : null
  }

  const handlers: RoutineIpcService['handlers'] = {
    [ROUTINE_IPC_CHANNELS.command]: (ownerId, botId, cmd) => command(ownerId, botId, cmd),
    [ROUTINE_IPC_CHANNELS.archive]: (ownerId, botId, query) => archive(ownerId, botId, query),
    [ROUTINE_IPC_CHANNELS.takeNotice]: (ownerId) => takeNotice(ownerId),
    // changed 是主进程 → 渲染端的推送频道，不接受渲染端调用；D8 用 broadcast 发。
    [ROUTINE_IPC_CHANNELS.changed]: () => null,
  }

  return {
    command,
    archive,
    takeNotice,
    tick: (ownerId) => {
      flushClosed(ownerId)
      if (deps.paused?.()) close(ownerId)
      else scheduler(ownerId).tick()
    },
    startTicker: (ownerId = LOCAL_BOT_OWNER) => startRoutineTicker(() => (deps.paused?.() ? close(ownerId) : scheduler(ownerId).tick())),
    close,
    flushClosed,
    isDeleting: (ownerId, botId, planId) => {
      if (!current()) return true
      const engine = active?.owner === ownerId ? active.engine : waitingForDisk.get(ownerId)
      try {
        // 引擎在册就问引擎；只剩待落盘/无引擎时读磁盘上的删除意图。
        return engine ? engine.isDeleting(botId, planId) || revocationFor(ownerId).blocked(botId, planId) : pendingDelete(routineDir(ownerId), botId, planId)
      } catch {
        return true
      }
    },
    prepareArchivedRuns: (ownerId, botId, tasks) => {
      if (!current() || !available(ownerId, botId)) throw new Error('所属 Bot 已不可用。')
      deps.requireWriter?.(ownerId, botId)
      if (waitingForDisk.has(ownerId)) return { skipped: tasks.map((task) => ({ taskId: task.id, reason: 'routine-unavailable' })) }
      return prepareArchivedRuns(routineDir(ownerId), botId, tasks, deps.exclusive ?? false, revocationFor(ownerId), active?.owner === ownerId ? active.engine : undefined)
    },
    forget: (ownerId, botId) => {
      if (!current()) throw new Error('登录已变更。')
      scheduler(ownerId).forget(ownerId, botId)
      if (revealFor?.botId === botId) revealFor = undefined
    },
    trial: (ownerId, botId, planId, revision) => command(ownerId, botId, { action: 'run', trial: true, id: planId, revision }),
    tool: (ownerId, botId) => {
      if (!deps.createTool) return null
      const check = (): void => {
        if (!current() || !available(ownerId, botId)) throw new Error('当前 Bot 或登录已变化。')
      }
      return deps.createTool({
        command: (cmd) => {
          check()
          void command(ownerId, botId, cmd)
          return undefined
        },
        inspect: (query) => {
          check()
          const result = archive(ownerId, botId, query)
          if ('error' in result) throw new Error(result.error)
          return result
        },
        confirm: async (request) => {
          check()
          const ok = (await deps.confirm?.(ownerId, botId, request)) ?? false
          check()
          return ok
        },
      })
    },
    handlers,
    register: (push) => {
      for (const [channel, handler] of Object.entries(handlers)) push(channel, handler)
    },
  }
}
