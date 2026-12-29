/**
 * Bot 巡检器（官方 `task-runtime.ts` 里 pacer 那块的移植：bundle L69477-L69548、L69700-L69817）
 *
 * 每 30 秒扫一遍每个 Bot 的任务，只做「有没有该提醒负责人」的判定，不替模型做决定：
 *   1. 到期任务：工作集 `due` → 归档过期任务；
 *   2. 执行者停摆：由会话文件最后写入时间判定，停滞 → 叫醒负责人（direct 问答执行者转监督者）；
 *   3. 到点提醒：用户给的截止时间 / 负责人自估的完成时间（见 `bot-schedule`）；
 *   4. 有步骤没人管：简报就绪、没有执行者在跑、步骤未收口且任务静默超 `idleMs`。
 * 同一个指纹只提醒一次（`flagged`），任务恢复动静后指纹变化才可能再提醒。
 *
 * 与官方差异：官方从内存 `live` 会话表读「负责人正忙」与执行者心跳；本地会话层尚未接
 * 到任务目录，故忙碌状态由注入的谓词给出、心跳取执行者会话目录的 mtime。
 */

import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { allStepsSettled, isTaskArchived, isTerminal } from './task-core'
import { makeEntry } from './bot-board'
import { PACER_LIMITS, pulseProgress, stalledAgents, stallFlagText, stallKey, unattendedFlagText, unattendedSteps, type AgentPulse } from './bot-pacer'
import { dueTimeAlert, markTimeAlert } from './bot-schedule'
import { excerptText, pacerStallWake, timeAlertWake } from './agent-prompts'
import { readSessionMessages, type BotSessionDirs } from './pi-session'
import type { BotStore, TaskRoleDirs } from './bot-store'
import type { BotTask } from '../../../types/bot/task'
import type { createTaskStore } from './task-store'

type TaskStore = ReturnType<typeof createTaskStore>

/** 官方 `PACER_INTERVAL_MS`：30 秒一跳。 */
export const PACER_INTERVAL_MS = 30_000
/** 停滞提醒附带最近多少条执行者消息（官方 `PACER_TRAIL_MESSAGES`）。 */
export const PACER_TRAIL_MESSAGES = 10

export interface TaskPacerDeps {
  store: BotStore
  tasks: TaskStore
  /** 固定 owner（本地单用户 = LOCAL_BOT_OWNER）。 */
  owner: string
  clock?: () => number
  timeZone?: string
  /** 负责人（或监督者）这一轮是否在跑；官方读 live 会话表。 */
  organizerBusy?: (ownerId: string, botId: string, taskId: string) => boolean
  /** 该执行者会话是否仍活着（停摆判定要排除「已经不在跑」的）。 */
  agentBusy?: (ownerId: string, botId: string, taskId: string, agentId: string) => boolean
  /** 叫醒负责人：`wake` 是已渲染好的隐藏轮次文本（pacerStallWake / timeAlertWake）。 */
  wake: (ownerId: string, botId: string, task: BotTask, wake: string) => void
  /** 问答快车道执行者停摆交给监督者；未接线时退回叫醒负责人。 */
  supervise?: (ownerId: string, botId: string, task: BotTask, agentId: string, flag: string, trail: string) => void
  /** 任务状态有变更 → 通知 UI 刷新。 */
  onChanged?: (ownerId: string, botId: string) => void
  /** 暂停巡检（官方：app 未 ready 时不跳）。 */
  paused?: () => boolean
}

export interface TaskPacer {
  /** 起定时器；重复调用无副作用。 */
  start(): void
  stop(): void
  /** 手动跳一跳（测试与开机首跳用）。 */
  tick(): Promise<void>
  /** 界面活动条用：这一步是不是花的时间有点长。 */
  isSlow(ownerId: string, botId: string, taskId: string): boolean
}

/** 目录里最近一次写入时间（ms）；目录不存在或空返回 undefined。 */
function lastWriteAt(dir: string): number | undefined {
  try {
    let latest: number | undefined
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      const at = statSync(join(dir, entry.name)).mtimeMs
      if (latest === undefined || at > latest) latest = at
    }
    return latest
  } catch {
    return undefined
  }
}

export function createTaskPacer(deps: TaskPacerDeps): TaskPacer {
  const { store, tasks, owner } = deps
  const clock = deps.clock ?? Date.now
  const timeZone = () => deps.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  const timestamp = () => new Date(clock()).toISOString()

  let timer: ReturnType<typeof setInterval> | undefined
  let ticking = false
  /** 已提醒过的指纹：`任务/执行者键` → 指纹；指纹变了才算新一次停滞。 */
  const flagged = new Map<string, string>()
  /** 慢任务标记（界面文案用），每跳按当次心跳重算。 */
  const slowState = new Map<string, boolean>()

  const organizerBusy = (botId: string, task: BotTask): boolean =>
    deps.organizerBusy?.(owner, botId, task.id) === true

  /** 同一指纹只提醒一次；`seen` 用于把本轮还活着的指纹保住、其余回收。 */
  function firstFlag(key: string, fingerprint: string, seen: Set<string>): boolean {
    seen.add(key)
    if (flagged.get(key) === fingerprint) return false
    flagged.set(key, fingerprint)
    return true
  }

  /** 执行者会话最近 N 条消息文本；官方 renderTrail 的本地等价物（只做文本摘录）。 */
  async function trailOf(dirs: BotSessionDirs): Promise<string> {
    try {
      const messages = await readSessionMessages(dirs)
      return messages
        .slice(-PACER_TRAIL_MESSAGES)
        .map((message) => excerptText(message))
        .filter(Boolean)
        .join('\n')
        .slice(0, 4000)
    } catch {
      return ''
    }
  }

  /** 在跑执行者的心跳：写入时间取执行者会话目录 mtime，缺省回落到开始时间。 */
  function pulseOf(ownerId: string, botId: string, task: BotTask, agentId: string, label: string, startedAt: string): AgentPulse {
    const dirs = store.taskDirs(ownerId, botId, task.id).sub(agentId)
    return { agentId, label, startedAt, lastActiveAt: lastWriteAt(dirs.sessionDir) }
  }

  function updateSlow(ownerId: string, botId: string, task: BotTask, slow: boolean): void {
    const key = `${ownerId}:${botId}:${task.id}`
    if (slowState.get(key) === slow) return
    slowState.set(key, slow)
    deps.onChanged?.(ownerId, botId)
  }

  /** 官方 isDirect：问答快车道/终态任务里回答用户问题的执行者归监督者。 */
  function isDirect(task: BotTask, agentId: string): boolean {
    const agent = task.subagents.find((item) => item.id === agentId)
    return !!agent?.inquiryId && (task.lane === 'ask' || isTerminal(task.status))
  }

  /** 停摆/卡住提醒：写看板 blocker + 事件，再叫醒负责人（direct 走监督者，官方 raiseFlag / superviseFlag L69527-L69548）。 */
  async function raiseFlag(
    ownerId: string,
    botId: string,
    task: BotTask,
    flag: string,
    fingerprint: string,
    agentId: string | undefined,
    seen: Set<string>,
    trailDir?: BotSessionDirs,
  ): Promise<void> {
    const key = `flag:${ownerId}:${botId}:${task.id}:${agentId ?? 'task'}`
    if (!firstFlag(key, fingerprint, seen)) return
    const supervised = !!agentId && isDirect(task, agentId) && !!deps.supervise && !!trailDir
    try {
      tasks.appendBoard(ownerId, botId, task.id, makeEntry('blocker', 'pacer', { agentId: 'pacer', text: flag.slice(0, 800) }))
      tasks.appendEvent(ownerId, botId, task.id, {
        at: timestamp(),
        kind: 'intervention',
        ...(supervised ? { agentId } : {}),
        text: supervised ? `巡检报告停滞，交给监督者：${flag}` : `巡检报告停滞：${flag}`,
      })
      deps.onChanged?.(ownerId, botId)
    } catch {
      /* 任务可能刚被删除，提醒丢掉即可 */
      return
    }
    if (supervised && agentId) {
      deps.supervise!(ownerId, botId, task, agentId, flag, await trailOf(trailDir!))
      return
    }
    deps.wake(ownerId, botId, task, pacerStallWake(flag, trailDir ? await trailOf(trailDir) : ''))
  }

  /** 盯在跑的执行者：慢任务标记 + 停摆提醒。负责人/监督者在跑时不打扰。 */
  async function watchAgents(
    ownerId: string,
    botId: string,
    task: BotTask,
    running: BotTask['subagents'],
    now: number,
    seen: Set<string>,
  ): Promise<void> {
    const dirs = store.taskDirs(ownerId, botId, task.id)
    const pulses = running.map((agent) => pulseOf(ownerId, botId, task, agent.id, agent.label, agent.startedAt))
    // 官方 watchAgents：非终态任务由心跳推导进度；百分比变化时落 progress 看板（L69718-L69726）。
    if (!isTerminal(task.status)) {
      const progress = pulseProgress(task, pulses, now)
      if (progress.note !== task.progress?.note || progress.percent !== task.progress?.percent) {
        try {
          tasks.save(ownerId, { ...tasks.get(ownerId, botId, task.id), progress: { ...progress, at: new Date(now).toISOString() } })
          if (progress.percent !== task.progress?.percent) {
            tasks.appendBoard(ownerId, botId, task.id, makeEntry('progress', 'pacer', progress))
          }
        } catch {
          /* 任务可能刚被删除 */
        }
      }
    }
    const busy = organizerBusy(botId, task)
    updateSlow(ownerId, botId, task, !busy && pulses.length > 0 && pulses.every((pulse) => now - (pulse.lastActiveAt ?? 0) >= PACER_LIMITS.slowMs))
    if (busy) return
    for (const pulse of stalledAgents(pulses, now)) {
      if (deps.agentBusy && !deps.agentBusy(ownerId, botId, task.id, pulse.agentId)) continue
      await raiseFlag(ownerId, botId, task, stallFlagText(pulse, now), `stall:${stallKey(pulse)}`, pulse.agentId, seen, dirs.sub(pulse.agentId))
    }
  }

  /** 截止时间 / 预计完成时间提醒（去重键已写进任务卡 `timeAlerts`）。 */
  async function checkTime(ownerId: string, botId: string, task: BotTask, now: number, running: BotTask['subagents']): Promise<void> {
    const lastActivity = running
      .map((agent) => lastWriteAt(store.taskDirs(ownerId, botId, task.id).sub(agent.id).sessionDir))
      .filter((at): at is number => at !== undefined)
      .sort((a, b) => b - a)[0]
    const alert = dueTimeAlert(task, {
      now: new Date(now),
      timeZone: timeZone(),
      lastActivityAt: lastActivity !== undefined ? new Date(lastActivity).toISOString() : task.updatedAt,
    })
    if (!alert) return
    try {
      tasks.save(ownerId, markTimeAlert(tasks.get(ownerId, botId, task.id), alert.key))
      tasks.appendEvent(ownerId, botId, task.id, { at: timestamp(), kind: 'intervention', text: `时间提醒：${alert.text}` })
    } catch {
      return
    }
    deps.wake(ownerId, botId, task, timeAlertWake({ kind: alert.kind, text: alert.text }))
  }

  async function tick(): Promise<void> {
    if (ticking || deps.paused?.()) return
    ticking = true
    const seen = new Set<string>()
    try {
      const now = clock()
      for (const bot of store.taskBots(owner)) {
        const botId = bot.id
        try {
          await tasks.ready(owner, botId)
        } catch {
          continue
        }
        const set = tasks.workingSet(owner, botId)
        for (const id of set.due(now)) {
          try {
            tasks.expire(owner, botId, id, now)
            deps.onChanged?.(owner, botId)
          } catch {
            /* 已删除或不可读：下一跳自然消失 */
          }
        }
        for (const task of tasks.list(owner, botId, false)) {
          if (task.pendingWake || isTaskArchived(task, now)) continue
          const running = task.subagents.filter((agent) => agent.status === 'running')
          if (isTerminal(task.status)) {
            if (running.length) await watchAgents(owner, botId, task, running, now, seen)
            else slowState.delete(`${owner}:${botId}:${task.id}`)
            continue
          }
          if (task.status !== 'running') continue
          if (running.length) {
            await watchAgents(owner, botId, task, running, now, seen)
            continue
          }
          await checkTime(owner, botId, task, now, running)
          const steps = unattendedSteps(task, { organizerBusy: organizerBusy(botId, task), now })
          if (steps.length) {
            await raiseFlag(owner, botId, task, unattendedFlagText(steps), `idle:${task.id}@${task.updatedAt}`, undefined, seen)
          }
        }
      }
      for (const key of [...flagged.keys()]) if (!seen.has(key)) flagged.delete(key)
    } finally {
      ticking = false
    }
  }

  return {
    start() {
      if (timer) return
      timer = setInterval(() => void tick().catch((error) => console.warn('[Proma Bot] 巡检一跳失败', error)), PACER_INTERVAL_MS)
      timer.unref?.()
    },
    stop() {
      if (!timer) return
      clearInterval(timer)
      timer = undefined
    },
    tick,
    isSlow(ownerId: string, botId: string, taskId: string): boolean {
      return slowState.get(`${ownerId}:${botId}:${taskId}`) === true
    },
  }
}

/** 目录类型再导出，方便装配层标注。 */
export type { TaskRoleDirs }

/** 未收口步骤判定用到（保 tsc 不报未用；同时说明本地与官方一致依赖 allStepsSettled）。 */
void allStepsSettled
