/**
 * Agent 后台任务登记表（内存态，不持久化）。
 *
 * 定位：Proma 的可见终端里，TerminalExecute 写完命令就立刻返回，命令的实际执行与输出
 * 完全在 PTY 里继续，Agent 只能靠 TerminalRead 去捞。这条链路天然就是「后台运行命令」，
 * 但 Proma 之前完全不知道有哪些命令在跑，也没有面向用户的查看/终止入口。本服务把这一步
 * 补齐：在命令写入 PTY 的那一刻登记任务，旁路复制一份输出尾部，提供列表、输出、Ctrl+C 终止，
 * 并把「终端仍有活」的信号交给终端复用判定，避免正在跑命令的终端被当成空闲终端复用掉。
 *
 * 边界（与 Runtime 的分工）：
 * - Pi Runtime 自带的 Bash / PowerShell 由 Runtime 自己 spawn，Proma 拿不到进程与输出，
 *   因此这类命令不在本登记表里；这里只覆盖 Proma 自己持有的 PTY 终端。
 * - Runtime 没有命令级生命周期事件，PTY 退出码属于 shell 而不是命令；状态与 exitCode
 *   的含义见 background-task-model.ts 顶部注释，不伪造命令退出码。
 */
import type {
  BackgroundTaskOutput,
  BackgroundTaskSummary,
  TerminalExitEvent,
  TerminalOutputEvent,
} from '@proma/shared'
import {
  BACKGROUND_TASK_RETAIN_PER_SESSION,
  BACKGROUND_TASK_RETAIN_PER_TERMINAL,
  appendOutputTail,
  isBackgroundTaskActive,
  stripAnsiControls,
  transitionBackgroundTask,
  trimBackgroundTaskHistory,
  type BackgroundTaskRecord,
} from './background-task-model'

/** 向 PTY 下发控制指令的端口，由 terminal-service 在 initialize 时注入，避免模块循环依赖。 */
export interface BackgroundTaskCommandPort {
  isAlive: (terminalId: string) => boolean
  write: (terminalId: string, data: string) => boolean
}

export interface StartBackgroundTaskInput {
  sessionId: string
  terminalId: string
  /** 终端标题快照，供任务面板显示「哪个终端」。 */
  terminalTitle?: string
  command: string
  cwd: string
  at?: number
}

export interface BackgroundTaskActionOutcome {
  ok: boolean
  message: string
}

/** 会话 → 按创建顺序排列的任务记录。会话关闭即整段丢弃，内存自然回收。 */
const sessionTasks = new Map<string, BackgroundTaskRecord[]>()

let commandPort: BackgroundTaskCommandPort | null = null
let tasksListener: ((tasks: BackgroundTaskSummary[]) => void) | null = null
let notifyTimer: ReturnType<typeof setTimeout> | null = null
let lastNotifyAt = 0
let sequence = 0

/** 输出类事件的下发节流；状态变化走即时推送。 */
const NOTIFY_THROTTLE_MS = 400

function flushNotify(): void {
  if (notifyTimer) {
    clearTimeout(notifyTimer)
    notifyTimer = null
  }
  if (!tasksListener) return
  lastNotifyAt = Date.now()
  tasksListener(listBackgroundTasks())
}

function scheduleNotify(immediate: boolean): void {
  if (!tasksListener) return
  if (immediate) {
    flushNotify()
    return
  }
  const wait = NOTIFY_THROTTLE_MS - (Date.now() - lastNotifyAt)
  if (wait <= 0) {
    flushNotify()
    return
  }
  if (notifyTimer) return
  notifyTimer = setTimeout(flushNotify, wait)
}

function toSummary(task: BackgroundTaskRecord): BackgroundTaskSummary {
  const summary: BackgroundTaskSummary = {
    id: task.id,
    sessionId: task.sessionId,
    terminalId: task.terminalId,
    terminalTitle: task.terminalTitle ?? '',
    command: task.command,
    cwd: task.cwd,
    startedAt: task.startedAt,
    status: task.status,
    lastOutputAt: task.lastOutputAt,
    updatedAt: task.updatedAt,
    outputLines: task.outputTail.length,
  }
  if (task.exitCode !== undefined) summary.exitCode = task.exitCode
  return summary
}

/** 保留上限落盘：先按单终端、再按会话裁掉最旧记录。 */
function applyRetention(sessionId: string): void {
  const tasks = sessionTasks.get(sessionId)
  if (!tasks || tasks.length === 0) {
    sessionTasks.delete(sessionId)
    return
  }
  const kept = trimBackgroundTaskHistory(tasks, {
    perTerminal: BACKGROUND_TASK_RETAIN_PER_TERMINAL,
    perSession: BACKGROUND_TASK_RETAIN_PER_SESSION,
  })
  if (kept.length === 0) {
    sessionTasks.delete(sessionId)
    return
  }
  sessionTasks.set(sessionId, kept)
}

function tasksOfTerminal(terminalId: string): BackgroundTaskRecord[] {
  const matched: BackgroundTaskRecord[] = []
  for (const tasks of sessionTasks.values()) {
    for (const task of tasks) {
      if (task.terminalId === terminalId) matched.push(task)
    }
  }
  return matched
}

/** 该终端最后一条仍在 running 的任务，即当前真正占用 PTY 的那条命令。 */
function latestRunningTaskOfTerminal(terminalId: string): BackgroundTaskRecord | undefined {
  let latest: BackgroundTaskRecord | undefined
  for (const task of tasksOfTerminal(terminalId)) {
    if (task.status !== 'running') continue
    if (!latest || task.startedAt >= latest.startedAt) latest = task
  }
  return latest
}

function replaceTask(sessionId: string, next: BackgroundTaskRecord): void {
  const tasks = sessionTasks.get(sessionId)
  if (!tasks) return
  const index = tasks.findIndex((task) => task.id === next.id)
  if (index >= 0) tasks[index] = next
}

function transitionTasksOfTerminal(
  terminalId: string,
  sessionId: string | undefined,
  to: 'exited' | 'killed',
  at: number,
  exitCode?: number,
): BackgroundTaskRecord[] {
  const sessionIds = sessionId ? [sessionId] : [...sessionTasks.keys()]
  const changed: BackgroundTaskRecord[] = []
  for (const id of sessionIds) {
    const tasks = sessionTasks.get(id)
    if (!tasks) continue
    let mutated = false
    for (let index = 0; index < tasks.length; index += 1) {
      const task = tasks[index]
      if (!task || task.terminalId !== terminalId) continue
      const next = transitionBackgroundTask(task, to, at, exitCode)
      if (!next) continue
      tasks[index] = next
      changed.push(next)
      mutated = true
    }
    if (mutated) sessionTasks.set(id, tasks)
  }
  return changed
}

export function setTerminalCommandPort(port: BackgroundTaskCommandPort | null): void {
  commandPort = port
}

/** ipc.ts 注册：把状态变化推给 Renderer。传 null 表示窗口销毁。 */
export function setBackgroundTasksListener(listener: ((tasks: BackgroundTaskSummary[]) => void) | null): void {
  tasksListener = listener
  if (!listener && notifyTimer) {
    clearTimeout(notifyTimer)
    notifyTimer = null
  }
}

/** 命令写入 PTY 时登记。同终端上一条 running 任务视为已让位给新命令行。 */
export function startBackgroundTask(input: StartBackgroundTaskInput): BackgroundTaskRecord {
  const at = input.at ?? Date.now()
  transitionTasksOfTerminal(input.terminalId, input.sessionId, 'exited', at)
  sequence += 1
  const task: BackgroundTaskRecord = {
    id: `bgt-${at.toString(36)}-${sequence.toString(36)}`,
    sessionId: input.sessionId,
    terminalId: input.terminalId,
    terminalTitle: input.terminalTitle ?? '',
    command: input.command,
    cwd: input.cwd,
    startedAt: at,
    status: 'running',
    lastOutputAt: at,
    updatedAt: at,
    outputTail: [],
    droppedOutputLines: 0,
  }
  const tasks = sessionTasks.get(input.sessionId) ?? []
  tasks.push(task)
  sessionTasks.set(input.sessionId, tasks)
  applyRetention(input.sessionId)
  scheduleNotify(true)
  return task
}

/**
 * PTY 输出旁路：只在存在 running 任务时复制尾部，绝不回写 PTY。
 * 没有任何登记任务时本函数是纯 no-op，保持终端链路行为不变。
 */
export function observeBackgroundTaskOutput(event: TerminalOutputEvent): void {
  const live = latestRunningTaskOfTerminal(event.terminalId)
  if (!live) return
  const at = Date.now()
  const appended = appendOutputTail(live.outputTail, event.data)
  replaceTask(live.sessionId, {
    ...live,
    outputTail: appended.lines,
    droppedOutputLines: live.droppedOutputLines + appended.dropped,
    lastOutputAt: at,
    updatedAt: at,
  })
  scheduleNotify(false)
}

/** 终端进程退出：该终端上所有 running 任务确定结束，退出码来自 PTY（属于 shell）。 */
export function observeBackgroundTaskExit(event: TerminalExitEvent): void {
  const changed = transitionTasksOfTerminal(event.terminalId, undefined, 'exited', Date.now(), event.exitCode)
  if (changed.length > 0) scheduleNotify(true)
}

/**
 * 终端被关闭：把该终端上仍在 running 的任务收口为 exited。
 * 记录本身保留（用户仍可回看输出），真正释放靠保留上限与会话关闭清理。
 */
export function retireBackgroundTasksForTerminal(terminalId: string): void {
  const changed = transitionTasksOfTerminal(terminalId, undefined, 'exited', Date.now())
  if (changed.length > 0) scheduleNotify(true)
}

export function clearBackgroundTasksForSession(sessionId: string): void {
  if (!sessionTasks.delete(sessionId)) return
  scheduleNotify(true)
}

export function clearAllBackgroundTasks(): void {
  if (sessionTasks.size === 0) return
  sessionTasks.clear()
  scheduleNotify(true)
}

export function listBackgroundTasks(sessionId?: string): BackgroundTaskSummary[] {
  const summaries: BackgroundTaskSummary[] = []
  for (const [id, tasks] of sessionTasks) {
    if (sessionId && id !== sessionId) continue
    for (const task of tasks) summaries.push(toSummary(task))
  }
  return summaries
}

export function getBackgroundTaskOutput(taskId: string): BackgroundTaskOutput | null {
  for (const tasks of sessionTasks.values()) {
    const task = tasks.find((item) => item.id === taskId)
    if (!task) continue
    // 环形缓冲末尾可能是半行留下的空串，展示时去掉这一个空尾行，避免面板底部凭空多一行。
    const output = stripAnsiControls(task.outputTail.join('\n')).replace(/\n$/, '')
    return {
      id: task.id,
      sessionId: task.sessionId,
      status: task.status,
      output,
      truncated: task.droppedOutputLines > 0,
    }
  }
  return null
}

/**
 * 向任务所在 PTY 发送 Ctrl+C。不 kill 进程树，因此无需二次确认；
 * 需要连终端一起结束时由 Renderer 走已有的 killTerminal 通道。
 */
export function interruptBackgroundTask(input: {
  sessionId: string
  taskId: string
}): BackgroundTaskActionOutcome {
  if (!input.sessionId) return { ok: false, message: '缺少会话 ID，无法定位后台任务' }
  const tasks = sessionTasks.get(input.sessionId)
  const task = tasks?.find((item) => item.id === input.taskId)
  if (!task) return { ok: false, message: '后台任务不存在或已被清理' }
  if (task.status !== 'running') {
    return { ok: true, message: task.status === 'killed' ? '任务已终止' : '任务已结束，无需终止' }
  }
  if (!commandPort || !commandPort.isAlive(task.terminalId)) {
    transitionTasksOfTerminal(task.terminalId, task.sessionId, 'exited', Date.now())
    scheduleNotify(true)
    return { ok: false, message: '任务所在终端已关闭' }
  }
  const at = Date.now()
  if (!commandPort.write(task.terminalId, '\u0003')) {
    return { ok: false, message: '终止指令写入终端失败' }
  }
  transitionTasksOfTerminal(task.terminalId, task.sessionId, 'killed', at)
  scheduleNotify(true)
  return { ok: true, message: '已发送 Ctrl+C' }
}

/**
 * 终端复用判定用的真实信号：该终端是否仍有 running 任务且近期有活动。
 * 没有登记任务时恒为 false，于是回收判定与改动前完全一致。
 */
export function hasActiveTerminalWork(terminalId: string, now: number): boolean {
  return tasksOfTerminal(terminalId).some((task) => isBackgroundTaskActive(task, now))
}
