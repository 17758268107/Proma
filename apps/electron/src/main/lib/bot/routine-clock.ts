/**
 * 例行（routine）时钟与排期计算（Stage D 强行移植 · D5）
 *
 * 官方 slice：`src__main__lib__bot__routine-clock.ts.slice.js`。
 * 职责：例行计划/运行的数据形状 + 输入校验 + "下一次何时跑"的时区感知计算。
 * 纯逻辑，不碰 fs、不碰 electron、不依赖 D6/D7。
 *
 * 本地改法：
 * - 官方类型层被 esbuild 擦除，这里按 `routineInput` / `load()` 校验白名单重建接口；
 * - 压缩变量名（`text4`/`time4`/`run2`/`anchor2`）全部换回语义名；
 * - `Intl.DateTimeFormat` 取不到字段时统一回落 0，避免 noUncheckedIndexedAccess 下的
 *   `number | undefined` 传播，行为与官方 `Number(p.value)` 一致。
 */

/** 一天的毫秒数（官方 `DAY`）。 */
export const DAY_MS = 86_400_000

/** 单个例行的历史运行与计划上限（官方 HISTORY=10 / 20 个计划）。 */
export const ROUTINE_HISTORY = 10
export const ROUTINE_MAX_PLANS = 20
/** 未交接汇报的积压上限（官方 MAX_PENDING）。 */
export const ROUTINE_MAX_PENDING = 64
/** 错过多久就跳过、执行多久算超时（官方 GRACE / TIMEOUT）。 */
export const ROUTINE_GRACE_MS = 30 * 60_000
export const ROUTINE_TIMEOUT_MS = 30 * 60_000

/** 计划形态（官方 `["once","daily","weekdays","weekly","interval"]`）。 */
export const ROUTINE_FREQUENCIES = ['once', 'daily', 'weekdays', 'weekly', 'interval'] as const
export type RoutineFrequency = (typeof ROUTINE_FREQUENCIES)[number]

/** 例行模式：独立 / 增量追踪 / 累积研究（后两者才写跨次档案）。 */
export const ROUTINE_MODES = ['independent', 'track', 'research'] as const
export type RoutineMode = (typeof ROUTINE_MODES)[number]

/** 通知策略：每次都报 / 命中条件才报。 */
export type RoutineNotificationPolicy = 'always' | 'conditional'

/** 校验后的计划主体（不含 id/botId/revision/enabled/nextAt 等调度字段）。 */
export interface RoutineInput {
  /** 仅 weekly：选中的星期（0=周日…6=周六），已去重排序 */
  weekdays?: number[]
  /** 仅 interval：执行间隔分钟数（≥5 的整数） */
  intervalMinutes?: number
  notification?: RoutineNotificationPolicy
  mode?: RoutineMode
  title: string
  instruction: string
  /** 归档检索词（可空串） */
  query: string
  frequency: RoutineFrequency
  /** 起始日 `YYYY-MM-DD` */
  start: string
  /** 结束日 `YYYY-MM-DD`；空串 = 不设止 */
  end: string
  /** 时刻 `HH:mm`（24 小时制） */
  time: string
  timeZone: string
}

/** 落盘的例行计划 = 输入 + 调度状态。 */
export interface RoutinePlan extends RoutineInput {
  id: string
  botId?: string
  revision: number
  enabled: boolean
  /** 下一次到期时刻（ms）；null = 已停 */
  nextAt: number | null
  /** 跨次档案版本（mode=track/research 才有） */
  memoryVersion?: number
  /** 档案头快照 uuid */
  memoryHead?: string
}

export const ROUTINE_RUN_STATUSES = ['running', 'success', 'failed', 'cancelled', 'skipped'] as const
export type RoutineRunStatus = (typeof ROUTINE_RUN_STATUSES)[number]

/** 一次例行运行记录。 */
export interface RoutineRun {
  id: string
  planId: string
  title: string
  /** 领取（开始）时刻 ms */
  startedAt: number
  /** 名义排期时刻 ms */
  scheduledAt: number
  /** 手动/试运行 */
  manual: boolean
  trial?: true
  status: RoutineRunStatus
  result: string
  finishedAt?: number
  /** 派生出的任务卡 id（`task_xxxxxxxx`） */
  taskId?: string
  /** 本轮基线档案版本 */
  memoryBase?: number
  /** 档案已暂存但尚未提交，需要补交接 */
  memoryPending?: true
  memoryNote?: string
  /** 关联任务已被裁掉，不再需要交接 */
  taskPurged?: true
}

/** 计划删除后待回收的档案目录标识。 */
export interface RoutineRetired {
  id: string
  botId: string
}

/** 内存状态。 */
export interface RoutineState {
  plans: RoutinePlan[]
  runs: RoutineRun[]
}

/** `routines.json` 文件记录。 */
export interface RoutineRecord extends RoutineState {
  deleting?: string[]
  retired?: RoutineRetired[]
}

/** 面板/工具可执行的动作。 */
export const ROUTINE_ACTIONS = ['list', 'create', 'edit', 'resume', 'pause', 'stop', 'run', 'delete', 'correct', 'reset'] as const
export type RoutineAction = (typeof ROUTINE_ACTIONS)[number]

/** 例行命令（IPC/工具边界，字段按 action 取用）。 */
export interface RoutineCommand {
  action: RoutineAction
  id?: string
  revision?: number
  input?: RoutineInput
  /** edit 切换模式时携带的档案版本（乐观锁） */
  memoryVersion?: number
  /** run：仅试跑一次，不影响正式排期 */
  trial?: boolean
  /** correct/reset：档案版本乐观锁 */
  version?: number
  key?: string
  correction?: string
}

const DATE_RE = /^20\d\d-\d\d-\d\d$/
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const BOT_ID_RE = /^bot_[0-9a-f]{8}$/
const TASK_ID_RE = /^task_[0-9a-f]{8}$/

export const ROUTINE_UUID_PATTERN = UUID_RE
export const ROUTINE_BOT_ID_PATTERN = BOT_ID_RE
export const ROUTINE_TASK_ID_PATTERN = TASK_ID_RE

/** 毫秒 → `YYYY-MM-DD`（UTC 日历日，官方 `date()`）。 */
export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

/** `YYYY-MM-DD` 且能真实回读成同一天。 */
export function validDate(day: unknown): day is string {
  return typeof day === 'string' && DATE_RE.test(day) && Number.isFinite(Date.parse(day)) && utcDay(Date.parse(day)) === day
}

/** 文本裁剪（官方 `text4`）：超上限即拒；`optional` 为假时不允许空串。 */
function trimmedText(value: unknown, limit: number, optional = false): string {
  if (typeof value !== 'string' || value.length > limit || (!optional && !value.trim())) throw new Error('请检查例行任务的内容和长度。')
  return value.trim()
}

/** weekly 的星期选择（官方 `weeklyDays`）：未指定取 start 当天，去重后按周一优先排序。 */
export function weeklyDays(plan: Pick<RoutineInput, 'start'> & { weekdays?: unknown }): number[] {
  const selected = plan.weekdays === undefined ? [new Date(plan.start).getUTCDay()] : plan.weekdays
  if (!Array.isArray(selected) || !selected.length || selected.length > 32) throw new Error('每周计划至少选择一个星期。')
  const days = [...new Set(selected)]
  if (days.some((day) => !Number.isInteger(day) || day < 0 || day > 6)) throw new Error('星期必须是 0 至 6 的整数，0 表示周日。')
  return days.sort((a, b) => (a || 7) - (b || 7)) as number[]
}

/** interval 的毫秒间隔（官方 `intervalMs`）。 */
export function intervalMs(plan: Pick<RoutineInput, 'intervalMinutes'>): number {
  const minutes = plan.intervalMinutes
  if (minutes === undefined || !Number.isSafeInteger(minutes) || minutes < 5 || minutes * 60_000 > 864e13) {
    throw new Error('请明确指定执行间隔，至少为 5 分钟的整数分钟数。')
  }
  return minutes * 60_000
}

/**
 * 时区感知的"墙上时钟"换算（官方 `calendar`）。
 * - `wall(ms)`：把绝对时刻折算成该时区看到的本地日历时刻（按 UTC 表达，便于比较）；
 * - `firstAt(day)`：给定某天的 UTC 零点，返回该时区里当天 `plan.time` 的真实绝对时刻。
 */
export function routineCalendar(plan: Pick<RoutineInput, 'timeZone' | 'time'>): {
  wall: (ms: number) => number
  firstAt: (day: number) => number
} {
  const clock = new Intl.DateTimeFormat('sv-SE', { timeZone: plan.timeZone, dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23' })
  const wall = (ms: number): number => {
    const parts = new Map<string, number>()
    for (const part of clock.formatToParts(ms)) parts.set(part.type, Number(part.value))
    const field = (key: string): number => parts.get(key) ?? 0
    return Date.UTC(field('year'), field('month') - 1, field('day'), field('hour'), field('minute'))
  }
  const firstAt = (day: number): number => {
    const target = Date.parse(`${utcDay(day)}T${plan.time}:00Z`)
    const instants = [target - DAY_MS, target, target + DAY_MS]
      .map((instant) => target - (wall(instant) - instant))
      .filter((instant) => wall(instant) === target)
    return Math.min(...instants)
  }
  return { wall, firstAt }
}

/** 计划的可读重复文案（面板用）。 */
export function routineFrequency(plan: RoutineInput): string {
  if (plan.frequency === 'interval') {
    const minutes = intervalMs(plan) / 60_000
    return minutes % 60 === 0 ? `每 ${minutes / 60} 小时` : `每 ${minutes} 分钟`
  }
  if (plan.frequency !== 'weekly') {
    const labels: Record<'once' | 'daily' | 'weekdays', string> = { once: '单次', daily: '每天', weekdays: '周一至周五' }
    return labels[plan.frequency]
  }
  return '每周' + weeklyDays(plan).map((day) => '日一二三四五六'[day] ?? '').join('、')
}

/**
 * 校验并归一化用户/模型提交的计划（官方 `routineInput`）。
 * 任何字段越界都直接抛中文错误，调用方（引擎）不做二次猜测。
 */
export function routineInput(value: unknown): RoutineInput {
  const source = (value ?? {}) as Record<string, any>
  const { frequency, start, end, time, timeZone, mode, notification } = source
  if (notification !== undefined && notification !== 'always' && notification !== 'conditional') throw new Error('无效的行例通知策略。')
  if (mode !== undefined && !ROUTINE_MODES.includes(mode)) throw new Error('无效的行例模式。')
  if (
    !ROUTINE_FREQUENCIES.includes(frequency) ||
    !validDate(start) ||
    (end !== '' && (frequency === 'once' || !validDate(end) || end < start)) ||
    typeof time !== 'string' ||
    !TIME_RE.test(time)
  ) {
    throw new Error('请检查重复方式和起止时间。')
  }
  try {
    if (typeof timeZone !== 'string' || timeZone.length > 80) throw new Error()
    new Intl.DateTimeFormat('en', { timeZone })
  } catch {
    throw new Error('时区无效。')
  }
  if (frequency !== 'weekly' && source.weekdays !== undefined) throw new Error('只有 weekly 支持指定星期。')
  if (frequency !== 'interval' && source.intervalMinutes !== undefined) throw new Error('只有 interval 支持指定执行间隔。')
  if (frequency === 'interval') {
    intervalMs(source)
    const { firstAt } = routineCalendar({ timeZone, time })
    if (!Number.isFinite(firstAt(Date.parse(start)))) throw new Error('起始时刻在该时区不存在，请调整时间。')
  }
  const schedule: Pick<RoutineInput, 'weekdays' | 'intervalMinutes'> =
    frequency === 'weekly' ? { weekdays: weeklyDays(source as RoutineInput) } : frequency === 'interval' ? { intervalMinutes: source.intervalMinutes } : {}
  return {
    ...schedule,
    ...(notification ? { notification } : {}),
    ...(mode && mode !== 'independent' ? { mode } : {}),
    title: trimmedText(source.title, 60),
    instruction: trimmedText(source.instruction, 4000),
    // 官方对 undefined 直接抛错；本地放宽成空串，避免面板未带 query 就建不了计划。
    query: trimmedText(source.query ?? '', 128, true),
    frequency,
    start,
    end,
    time,
    timeZone,
  }
}

/**
 * interval 计划"到 now 为止最后一个不越过 end 的排期"（官方 `latestInterval`）。
 * 用墙上时钟二分，避免夏令时把最后一跳推到结束日之后。
 */
export function latestInterval(plan: RoutineInput, due: number, now: number): number {
  const step = intervalMs(plan)
  let high = Math.floor((now - due) / step)
  if (!plan.end || high <= 0) return due + Math.max(0, high) * step
  const { wall } = routineCalendar(plan)
  const until = Date.parse(plan.end) + DAY_MS
  let low = 0
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (wall(due + mid * step) < until) low = mid
    else high = mid - 1
  }
  return due + low * step
}

/**
 * `after` 之后第一次可执行时刻（官方 `nextRoutine`）；null = 再无排期。
 * `after` 非有限数（调用方缺字段）时按官方行为返回 null，不抛。
 */
export function nextRoutine(plan: RoutineInput, after: number | undefined): number | null {
  if (!Number.isFinite(after as number)) return null
  const at = after as number
  const { wall, firstAt } = routineCalendar(plan)
  const start = Date.parse(plan.start)
  if (plan.frequency === 'interval') {
    const step = intervalMs(plan)
    const anchor = firstAt(start)
    const next = anchor + (Math.max(0, Math.floor((at - anchor) / step)) + 1) * step
    if (!Number.isFinite(next) || next > 864e13 || (plan.end && wall(next) >= Date.parse(plan.end) + DAY_MS)) return null
    return next
  }
  const days = plan.frequency === 'weekly' ? weeklyDays(plan) : undefined
  const today = Math.floor(wall(at) / DAY_MS) * DAY_MS
  for (let offset = 0; offset <= 14; offset++) {
    const day = Math.max(today, start) + offset * DAY_MS
    if ((plan.frequency === 'once' && day !== start) || (plan.end && utcDay(day) > plan.end)) return null
    const weekday = new Date(day).getUTCDay()
    if (days && !days.includes(weekday)) continue
    if (plan.frequency === 'weekdays' && [0, 6].includes(weekday)) continue
    const first = firstAt(day)
    if (Number.isFinite(first) && first > at) return first
  }
  return null
}

/** 该计划是否使用跨次档案（官方 `remembers`，归档模块复用）。 */
export function remembers(plan: { mode?: RoutineMode }): boolean {
  return plan.mode === 'track' || plan.mode === 'research'
}

/** 汇报尚未交接：档案待提交，或失败且没留下可接管的任务卡（官方 `needsHandoff`）。 */
export function needsRoutineHandoff(run: RoutineRun): boolean {
  return !!run.memoryPending || (run.status === 'failed' && !run.taskId && !run.taskPurged)
}

/** 调度轮询间隔（官方 routine-ipc 的 15s 定时器）。 */
export const ROUTINE_TICK_MS = 15_000

/**
 * 起一个例行调度心跳：`tick` 抛错只警告，不让定时器掉线。
 * 返回停止函数（官方在 routine-ipc 里 `setInterval(...).unref()` + `will-quit` 清理）。
 */
export function startRoutineTicker(tick: () => void, intervalMs = ROUTINE_TICK_MS): () => void {
  const timer = setInterval(() => {
    try {
      tick()
    } catch (error) {
      console.warn('[例行任务] 调度失败，请在例行面板检查存储状态。', error)
    }
  }, intervalMs)
  timer.unref()
  return () => clearInterval(timer)
}
