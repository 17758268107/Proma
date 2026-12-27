/**
 * Bot 自主推进判定（官方 `packages/bot-core/src/pacer.ts` 移植，bundle L22246-L22300）
 *
 * Pacer 每跳只做「该不该叫醒负责人」的判定，本文件是它的纯函数依据：
 *   - `stalledAgents` / `stallFlagText`：执行者会话久无新写入 → 停滞提醒
 *   - `taskIsSlow`：所有在跑的执行者都慢 → 只是告知，不介入
 *   - `unattendedSteps` / `unattendedFlagText`：没有执行者在跑但步骤未收口 → 漏派提醒
 *   - `pulseProgress`：把执行者心跳折算成界面进度文案
 * 判定全部基于任务卡与心跳，无 IO；是否真去唤醒由 task-runtime 的 Pacer 决定。
 */

import { allStepsSettled, isTerminal, progressFromSteps } from './task-core'
import { formatAgo } from './bot-clock'
import type { BotTask, TaskStep } from '../../../types/bot/task'

/** 执行者心跳：一次写入即刷新 `lastActiveAt`，`lastTool` 用于停滞文案。 */
export interface AgentPulse {
  agentId: string
  label: string
  startedAt: string
  lastActiveAt?: number
  lastTool?: string
}

export const PACER_LIMITS: Readonly<{ stallMs: number; idleMs: number; slowMs: number }> = Object.freeze({
  /** 执行者会话这么久没有新写入就算停滞；长命令跑几分钟很常见，不能太短。 */
  stallMs: 5 * 60_000,
  /** 没有执行者在跑、负责人也没动作，超过这么久才算有步骤没人管；刚派完或刚交完都会有短暂空档。 */
  idleMs: 3 * 60_000,
  /** 所有在跑的执行者都这么久没有新动作，界面就如实说「这一步花的时间有点长」；只是告知，不介入。 */
  slowMs: 2 * 60_000,
})

/** 执行者最近一次有动静：开始时间与最后写入取较新者。 */
export function activeAt(pulse: AgentPulse): number {
  const started = Date.parse(pulse.startedAt)
  return Math.max(Number.isNaN(started) ? 0 : started, pulse.lastActiveAt ?? 0)
}

export function stalledAgents(pulses: AgentPulse[], now: number): AgentPulse[] {
  return pulses.filter((pulse) => now - activeAt(pulse) >= PACER_LIMITS.stallMs)
}

export function taskIsSlow(pulses: AgentPulse[], now: number): boolean {
  return pulses.length > 0 && pulses.every((pulse) => now - activeAt(pulse) >= PACER_LIMITS.slowMs)
}

/** 同一次停滞只提醒一次的键；执行者一旦有新写入，键就变化。 */
export function stallKey(pulse: AgentPulse): string {
  return `${pulse.agentId}@${activeAt(pulse)}`
}

export function stallFlagText(pulse: AgentPulse, now: number): string {
  const at = new Date(activeAt(pulse))
  return `执行者「${pulse.label}」（${pulse.agentId}）已经 ${Math.floor((now - at.getTime()) / 60_000)} 分钟没有新动作${
    pulse.lastTool ? `，最后一次调用的是 ${pulse.lastTool}` : ''
  }（最后写入 ${formatAgo(at.toISOString(), new Date(now)) || '刚才'}）。可能卡在一个长命令或等待上，也可能已经失联。如果最近消息里 thinking / 工具调用名称与参数明显在重复，可能是模型能力恶化：需停止当前执行者，并重新派出新的 Subagent 重做该步骤。`
}

/**
 * 「有步骤没人管」的判定：负责人空闲、任务在跑且不在反问用户、简报已就绪、
 * 没有任何执行者在跑、步骤未全部收口、且任务本身也静默超过 `idleMs`。
 */
export function unattendedSteps(task: BotTask, input: { organizerBusy: boolean; now: number }): TaskStep[] {
  if (input.organizerBusy || task.status !== 'running' || task.lane === 'ask' || isTerminal(task.status)) return []
  if (task.brief !== 'ready') return []
  if (task.subagents.some((agent) => agent.status === 'running')) return []
  if (allStepsSettled(task.steps)) return []
  const updated = Date.parse(task.updatedAt)
  if (!Number.isNaN(updated) && input.now - updated < PACER_LIMITS.idleMs) return []
  return task.steps.filter((step) => step.status === 'todo' || step.status === 'ongoing')
}

export function unattendedFlagText(steps: TaskStep[]): string {
  return `没有任何执行者在跑，但这些步骤还没结束：${steps
    .slice(0, 5)
    .map((step) => `${step.id}「${step.title.slice(0, 60)}」`)
    .join('、')}。可能是漏派了，或用户简化后没人收尾：需要做就派人或让原执行者接着做，不要了就标成 done/failed 并写明原因。`
}

/** 界面进度：完成度来自计划步骤，备注来自最多三个执行者心跳。 */
export function pulseProgress(task: BotTask, pulses: AgentPulse[], now: number): { percent: number; note: string } {
  const percent = progressFromSteps(task.steps)
  if (!pulses.length) return { percent, note: '没有执行者在跑' }
  const parts = pulses.slice(0, 3).map((pulse) => {
    const ago = formatAgo(new Date(activeAt(pulse)).toISOString(), new Date(now))
    return `「${pulse.label.slice(0, 30)}」${pulse.lastTool ? `在用 ${pulse.lastTool}` : '在想'}${ago ? `（${ago}）` : ''}`
  })
  return { percent, note: parts.join('；').slice(0, 400) }
}
