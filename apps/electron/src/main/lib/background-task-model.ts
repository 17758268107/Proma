/**
 * Agent 后台任务登记表的纯逻辑：输出环形缓冲、状态迁移、终端占用判定。
 *
 * 这里只放不依赖 Electron / node-pty 的纯函数，主进程服务与单测共用同一份判定，
 * 好让「有运行中任务时终端不回收」和「无任务时判定与改动前逐字一致」可被测试锁住。
 *
 * 判定口径（为什么只能用这些信号）：
 * Proma 侧的 Agent 终端是一条真实 PTY，但 Runtime 没有命令级生命周期事件，
 * PTY 也只在 shell 进程退出时给退出码；因此「命令是否还在跑」只能取两个真实信号：
 * 1) 任务仍是 running（尚未让位给新命令行、终端未退出、未被 Ctrl+C 终止）；
 * 2) 该终端最近 busyMs 内产出过输出（前台命令在打印，或后台进程仍在刷屏）。
 * 两个信号都不成立时按空闲处理，避免把一个安静的终端永久锁死。
 */

export type BackgroundTaskStatus = 'running' | 'exited' | 'killed'

export interface BackgroundTaskRecord {
  id: string
  sessionId: string
  terminalId: string
  /** 终端标题快照，仅用于 UI 展示；终端记录被回收后仍可显示。 */
  terminalTitle?: string
  command: string
  cwd: string
  /** 命令写入 PTY 的时刻。 */
  startedAt: number
  status: BackgroundTaskStatus
  /** 终端进程退出码；仅真实收到 PTY 退出事件时写入。 */
  exitCode?: number
  /** 该终端最近一次向本任务转发输出的时刻；无输出时等于 startedAt。 */
  lastOutputAt: number
  updatedAt: number
  /** 环形缓冲：只保留最后 OUTPUT_TAIL_MAX_LINES 行 / OUTPUT_TAIL_MAX_BYTES 字节。 */
  outputTail: string[]
  /** 被环形缓冲裁掉的行数，用于告诉 UI「更早的输出已丢弃」。 */
  droppedOutputLines: number
}

/** 环形缓冲行数上限。 */
export const OUTPUT_TAIL_MAX_LINES = 400
/** 环形缓冲字节上限（UTF-8）。 */
export const OUTPUT_TAIL_MAX_BYTES = 256 * 1024
/** 任务被判定为「仍占用终端」的活跃窗口，与终端复用空闲窗口同量级。 */
export const AGENT_TASK_BUSY_MS = 1500
/** 单个终端最多保留的历史任务条数。 */
export const BACKGROUND_TASK_RETAIN_PER_TERMINAL = 10
/** 单个会话最多保留的历史任务条数（内存上界的第二道闸）。 */
export const BACKGROUND_TASK_RETAIN_PER_SESSION = 30

const utf8Encoder = new TextEncoder()

/** ANSI 控制序列：CSI、终端控制字符、OSC（含 BEL / ST 结束）。 */
const ANSI_PATTERN = /\u001B(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\)|[@-Z\\-_])/g

/** 剥离 ANSI 控制序列，供纯文本输出面板使用。 */
export function stripAnsiControls(text: string): string {
  return text.replace(ANSI_PATTERN, '')
}

export interface OutputTailLimits {
  maxLines?: number
  maxBytes?: number
}

export interface AppendOutputTailResult {
  lines: string[]
  /** 本次因行数/字节上限被裁掉的行数。 */
  dropped: number
}

/**
 * 向环形缓冲追加一段终端输出。
 *
 * 按终端语义切行：\r\n、\n、\r 都算换行（进度条回车覆盖因此各占一行）。
 * 上一行可能是不以换行结尾的半行，直接续写，保证 tail 的行序与终端一致。
 */
export function appendOutputTail(
  lines: readonly string[],
  chunk: string,
  limits?: OutputTailLimits,
): AppendOutputTailResult {
  if (chunk === '') return { lines: lines.slice(), dropped: 0 }
  const parts = chunk.split(/\r\n|\r|\n/)
  const next = lines.slice()
  const head = parts.shift() ?? ''
  if (next.length === 0) {
    if (head !== '') next.push(head)
  } else {
    next[next.length - 1] = `${next[next.length - 1] ?? ''}${head}`
  }
  for (const part of parts) next.push(part)
  return trimOutputTail(next, limits)
}

/** 按行数与字节双重裁剪，始终保留尾部；至少留一行，避免整段输出被自己裁空。 */
export function trimOutputTail(
  lines: readonly string[],
  limits?: OutputTailLimits,
): AppendOutputTailResult {
  const maxLines = Math.max(1, limits?.maxLines ?? OUTPUT_TAIL_MAX_LINES)
  const maxBytes = Math.max(1, limits?.maxBytes ?? OUTPUT_TAIL_MAX_BYTES)
  let kept = lines.length > maxLines ? lines.slice(lines.length - maxLines) : lines.slice()
  const droppedByLines = lines.length - kept.length
  let bytes = kept.reduce((sum, line) => sum + utf8Encoder.encode(line).length + 1, 0)
  let droppedByBytes = 0
  while (kept.length > 1 && bytes > maxBytes) {
    const dropped = kept.shift() ?? ''
    bytes -= utf8Encoder.encode(dropped).length + 1
    droppedByBytes += 1
  }
  return { lines: kept, dropped: droppedByLines + droppedByBytes }
}

const TERMINAL_TASK_STATUSES: readonly BackgroundTaskStatus[] = ['exited', 'killed']

/** 状态机只允许 running → exited|killed；终态不可回退，也不允许跨终态。 */
export function canTransitionBackgroundTask(
  from: BackgroundTaskStatus,
  to: BackgroundTaskStatus,
): boolean {
  return from === 'running' && TERMINAL_TASK_STATUSES.includes(to)
}

/** 合法则返回新记录，非法迁移返回 null（调用方据此什么也不做）。 */
export function transitionBackgroundTask(
  task: BackgroundTaskRecord,
  to: BackgroundTaskStatus,
  at: number,
  exitCode?: number,
): BackgroundTaskRecord | null {
  if (!canTransitionBackgroundTask(task.status, to)) return null
  const next: BackgroundTaskRecord = { ...task, status: to, updatedAt: at }
  if (exitCode !== undefined && exitCode !== null) next.exitCode = exitCode
  return next
}

/**
 * 任务是否仍占用终端：running 且 startedAt/lastOutputAt 中较新者落在 busyMs 内。
 * busyMs 为负数时视为永久占用（仅供测试与诊断使用）。
 */
export function isBackgroundTaskActive(
  task: BackgroundTaskRecord,
  now: number,
  busyMs: number = AGENT_TASK_BUSY_MS,
): boolean {
  if (task.status !== 'running') return false
  if (busyMs < 0) return true
  const lastActivityAt = Math.max(task.startedAt, task.lastOutputAt)
  return now - lastActivityAt < busyMs
}

/** 一组任务里是否还有占用终端的任务（回收保护的唯一判据）。 */
export function hasActiveBackgroundTask(
  tasks: readonly BackgroundTaskRecord[],
  now: number,
  busyMs: number = AGENT_TASK_BUSY_MS,
): boolean {
  return tasks.some((task) => isBackgroundTaskActive(task, now, busyMs))
}

/** 任务历史保留上限；tasks 必须按创建顺序传入，超额时从最旧的开始丢弃。 */
export function trimBackgroundTaskHistory<T extends { terminalId: string }>(
  tasks: readonly T[],
  limits?: { perTerminal?: number; perSession?: number },
): T[] {
  const perTerminal = Math.max(1, limits?.perTerminal ?? BACKGROUND_TASK_RETAIN_PER_TERMINAL)
  const perSession = Math.max(1, limits?.perSession ?? BACKGROUND_TASK_RETAIN_PER_SESSION)
  const counts = new Map<string, number>()
  const kept: T[] = []
  for (let index = tasks.length - 1; index >= 0; index -= 1) {
    const task = tasks[index]
    if (!task) continue
    const count = (counts.get(task.terminalId) ?? 0) + 1
    if (count > perTerminal) continue
    counts.set(task.terminalId, count)
    kept.unshift(task)
  }
  return kept.length > perSession ? kept.slice(kept.length - perSession) : kept
}
