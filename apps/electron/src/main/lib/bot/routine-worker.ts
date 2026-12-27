/**
 * 例行执行器（Stage D 强行移植 · D5）
 *
 * 官方 slice：`src__main__lib__bot__routine-worker.ts.slice.js`。
 * 一次到期如何变成一轮真实工作：建任务卡 → 标 running → 订阅终态 →
 * 交给注入的执行接缝跑一轮 → 终态映射成本次运行的文本/失败。
 *
 * 注入接缝（缺省桩，真实装配留 D8）：
 * - `deps.runTurn(owner, bot, task, instruction)`：官方 `spawnWorker`（组织者 + 工作执行者 +
 *   汇报工具那整套）。缺省返回 rejected Promise，worker 会按"无法启动工作执行者"收尾，
 *   不会静默假成功。
 * - `deps.stop(owner, task, failure?)`：官方 `stopRoutine`，还要顺手 releaseTask/commitReport，
 *   依赖 D6 的 relay/board。缺省用本地 `stopRoutineTask` 只把任务卡落到 stopped/failed。
 */

import { isTerminalTaskStatus, TASK_TRANSITIONS, type BotTask, type TaskStatus } from '../../../types/bot/task'
import { TITLE_MAX } from './task-core'
import { ROUTINE_INLINE, routineExcerpt } from './routine-report'
import { HIDDEN_TURN_MARK } from './bot-turn-constants'
import { routineFrequency, type RoutinePlan, type RoutineRun } from './routine-clock'
import { RoutineFailure, type RoutineDispatcher, type RoutineTaskPort } from './routine-engine'

/**
 * 唤醒宿主处理这份汇报的注入文本（官方 `routineWake`）。
 * 正文超限时只带摘录，并明确告诉宿主可以用 `read_routine_report` 分段回查全文。
 */
export function routineWake(task: BotTask, result: string, ok: boolean, fileCount = 0): string {
  const read = result.length > ROUTINE_INLINE ? `全文 ${result.length} 字，需要细节时用 read_routine_report 分段读取。` : ''
  const original = ok && task.subagents[0]?.task ? `原计划约定：${task.subagents[0].task}\n` : ''
  return `${HIDDEN_TURN_MARK}例行任务${ok ? '完成' : '失败'}（${task.id}）。宿主随回复交付 ${fileCount} 个附件。${read}
${original}下列内容为任务标题与执行结果。
${task.goal}
${routineExcerpt(result)}`
}

/** 本地任务卡状态迁移（官方 `moveTask` 未导出，这里按 TASK_TRANSITIONS 复刻）。 */
function moveRoutineTask(task: BotTask, status: TaskStatus, at: string): BotTask {
  if (!TASK_TRANSITIONS[task.status]?.includes(status)) throw new Error(`任务状态不能从 ${task.status} 变更为 ${status}。`)
  return { ...task, status, updatedAt: at }
}

/**
 * 缺省停止实现：只把任务卡与在飞执行者落到终态。
 * TODO(D8)：换成 runtime 的 `stopRoutine`，它还要 releaseTask / commitReport / 停子代理与看板。
 */
export function stopRoutineTask(tasks: RoutineTaskPort, ownerId: string, task: BotTask, failure?: string): void {
  if (!task.routine || isTerminalTaskStatus(task.status)) return
  const at = new Date().toISOString()
  const subagents = task.subagents.map((agent) => (agent.status === 'running' ? { ...agent, status: 'stopped' as const, endedAt: at } : agent))
  const current = task.status === 'interrupted' || task.status === 'queued' ? moveRoutineTask(task, 'running', at) : task
  if (!failure) tasks.save(ownerId, { ...moveRoutineTask(current, 'stopped', at), subagents, closeReason: 'user_stop' })
  else tasks.save(ownerId, { ...moveRoutineTask(current, 'failed', at), subagents, error: failure })
}

/** 例行执行器的注入面。 */
export interface RoutineWorkerDeps {
  /** 任务仓库读写（D4 task-store 直接可满足） */
  tasks: RoutineTaskPort
  now?: () => number
  /** 停止一次在飞例行任务（官方 stopRoutine）；缺省用 stopRoutineTask 只落任务卡。 */
  stop?: (ownerId: string, task: BotTask, failure?: string) => void
  /**
   * 驱动 Bot 跑一轮（官方 spawnWorker）。缺省桩：直接 reject，
   * 由 worker 的 catch 落成"无法启动工作执行者"的失败并回写任务卡。
   */
  runTurn?: (ownerId: string, botId: string, task: BotTask, instruction: string) => Promise<void> | void
}

/**
 * 一次到期 → 一张任务卡 → 一轮工作 → 汇报文本。
 * 引擎只关心 Promise 的结果文本或 `RoutineFailure`，其余细节都收在这里。
 */
export function createRoutineWorker(deps: RoutineWorkerDeps): RoutineDispatcher {
  const { tasks } = deps
  const now = deps.now ?? Date.now
  const stop = deps.stop ?? ((ownerId: string, task: BotTask, failure?: string) => stopRoutineTask(tasks, ownerId, task, failure))
  const runTurn =
    deps.runTurn ??
    ((): Promise<void> => Promise.reject(new Error('例行执行器未装配（D8）。')))

  return async (input) => {
    const { owner, bot, plan, run, signal, route, blocked } = input
    signal.throwIfAborted()
    if (plan.botId !== bot || run.planId !== plan.id) throw new RoutineFailure('计划归属无效。')
    const task = tasks.create(
      owner,
      bot,
      {
        routine: { planId: plan.id, runId: run.id, timeZone: plan.timeZone, query: plan.query },
        goal: `例行：${plan.title}`,
        title: plan.title.slice(0, TITLE_MAX),
        steps: [{ id: 'step_0', title: plan.title, status: 'todo', dependsOn: [] }],
        modelRoute: route,
      },
      now(),
    )
    const started = tasks.save(owner, moveRoutineTask(task, 'running', new Date(now()).toISOString()))
    return new Promise<string>((resolve, reject) => {
      const halt = (failure?: string): void => {
        try {
          const current = tasks.get(owner, bot, task.id)
          if (!isTerminalTaskStatus(current.status)) stop(owner, current, failure)
        } catch {
          detach()
          reject(new RoutineFailure('任务中断，未重新执行。'))
        }
      }
      const abort = (): void => halt(signal.reason instanceof RoutineFailure ? signal.reason.message : undefined)
      let unsubscribe: (() => void) | undefined
      const detach = (): void => {
        signal.removeEventListener('abort', abort)
        unsubscribe?.()
      }
      signal.addEventListener('abort', abort, { once: true })
      unsubscribe = tasks.onTerminal(owner, bot, task.id, (current) => {
        detach()
        input.linked?.(task.id)
        if (current.status === 'done') resolve(current.result || '执行完成。')
        else reject(new RoutineFailure(current.error || '任务已停止。'))
      })
      if (signal.aborted) abort()
      else if (blocked) halt(blocked)
      else void Promise.resolve(runTurn(owner, bot, started, plan.instruction)).catch(() => halt('无法启动工作执行者，请检查权限和模型设置。'))
    })
  }
}

/** 面板/汇报里展示给用户的重复方式文案。 */
export function routineRunFrequency(plan: RoutinePlan): string {
  return routineFrequency(plan)
}

/** 运行记录的标题截断（与任务卡同一上限）。 */
export function routineRunTitle(run: Pick<RoutineRun, 'title'>): string {
  return run.title.slice(0, TITLE_MAX)
}
