/**
 * Bot 任务板展示层纯函数（b7）
 *
 * 任务板要画的时长、进度、步骤是否卡住、看板条目归组，全都与 React 无关，放这里便于单测。
 * renderer 不能 import main，所以 `formatDurationZh/formatAgoZh` 按 main
 * `bot-clock.ts` 的 `formatDuration/formatAgo` 同语义重写一份（文案与进位一致）。
 * 数据结构是 `promaBotApi.botTaskBoard()` 的返回（main 侧 `BotTaskBoardSnapshot`）的
 * 防御式最小形状：字段全部可缺，缺了就少画一行，绝不抛错。
 */

/** 看板一行步骤（main 只给原始状态，是否卡住在这里判）。 */
export interface BoardStep {
  id: string
  title?: string
  status?: string
  dependsOn?: string[]
}

/** 看板一个执行者。 */
export interface BoardAgent {
  id: string
  label?: string
  role?: string
  stepId?: string
  status?: string
  startedAt?: string
  endedAt?: string
  inquiryId?: string
}

/** 看板一条条目（文本已在 main 侧折算好）。 */
export interface BoardNote {
  kind?: string
  /** 归因标签：负责人 / 执行者 / 监督者 / 巡检 / 系统。 */
  by?: string
  at?: string
  text?: string
  agentId?: string
}

/** 看板一行任务。 */
export interface BoardTask {
  id: string
  title?: string
  goal?: string
  status?: string
  lane?: string
  brief?: string
  steps?: BoardStep[]
  subagents?: BoardAgent[]
  board?: BoardNote[]
  interventions?: number
  interventionLimit?: number
  slow?: boolean
  activityLine?: string
  activityPhase?: string
  progressPercent?: number
  progressNote?: string
  wait?: { kind?: string; question?: string; options?: string[]; waitingSince?: string }
  createdAt?: string
  updatedAt?: string
  lastMeaningfulAt?: string
  result?: string
  error?: string
}

/** `botTaskBoard()` 的返回形状。 */
export interface BoardSnapshot {
  botId?: string
  now?: number
  tasks?: BoardTask[]
}

const MINUTE_MS = 60_000

/** 时长文案，与 main `bot-clock.ts` 的 `formatDuration` 同语义（不到 1 分钟 / 1 天 2 小时）。 */
export function formatDurationZh(ms: number): string {
  if (!Number.isFinite(ms)) return '不到 1 分钟'
  const minutes = Math.floor(Math.abs(ms) / MINUTE_MS)
  if (minutes < 1) return '不到 1 分钟'
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  const rest = minutes % 60
  return [days ? `${days} 天` : '', hours ? `${hours} 小时` : '', !days && rest ? `${rest} 分钟` : '']
    .filter(Boolean)
    .join(' ')
}

/** 「刚刚」/「3 分钟前」；时间戳解析不出来返回空串，由调用方决定省略还是兜底。 */
export function formatAgoZh(at: string | undefined, now: number): string {
  if (!at) return ''
  const time = Date.parse(at)
  if (Number.isNaN(time)) return ''
  const ms = now - time
  return ms < MINUTE_MS ? '刚刚' : `${formatDurationZh(ms)}前`
}

const TASK_STATUS_LABELS: Record<string, string> = {
  queued: '排队中',
  running: '进行中',
  waiting: '等你定一件事',
  done: '已交付',
  failed: '失败',
  stopped: '已停止',
  interrupted: '已中断',
}

const STEP_STATE_LABELS = { todo: '待办', ongoing: '在做', done: '已完成', blocked: '卡住' } as const
const SUBAGENT_STATUS_LABELS: Record<string, string> = {
  running: '在跑',
  done: '完成',
  failed: '失败',
  stopped: '已停止',
  interrupted: '已中断',
}
const SUBAGENT_ROLE_LABELS: Record<string, string> = { work: '干活', research: '调研' }
const BOARD_KIND_LABELS: Record<string, string> = {
  plan: '计划',
  decision: '决定',
  progress: '进展',
  blocker: '卡点',
  result: '结果',
  deliverable: '交付',
  finding: '发现',
  member: '执行者',
}

/** 任务状态中文标签（未知状态原样显示，便于排障）。 */
export function formatTaskStatus(status: string | undefined): string {
  if (!status) return '未知'
  return TASK_STATUS_LABELS[status] ?? status
}

/** 步骤展示态：done / failed / 有人接手与否，决定是不是「卡住」。 */
export type StepDisplayState = keyof typeof STEP_STATE_LABELS

export interface BoardStepRow extends BoardStep {
  title: string
  state: StepDisplayState
  stateLabel: string
  /** 卡住的原因（只在 state==='blocked' 时有值）。 */
  hint?: string
}

/**
 * 步骤清单：把 `todo/ongoing/done/failed` 折算成界面四态。
 *
 * 「卡住」有三种来源，都来自真值：步骤本身失败、步骤在做但没有任何执行者在跑、
 * 看板上有卡点条目点名了这个步骤所属执行者。
 */
export function listStepRows(task: BoardTask | undefined | null): BoardStepRow[] {
  const steps = Array.isArray(task?.steps) ? task.steps : []
  const agents = Array.isArray(task?.subagents) ? task.subagents : []
  const notes = Array.isArray(task?.board) ? task.board : []
  const runningSteps = new Set(agents.filter((agent) => agent?.status === 'running').map((agent) => agent?.stepId ?? ''))
  const notesByStep = new Map<string, string>()
  for (const note of notes) {
    if (note?.kind !== 'blocker' || !note.agentId) continue
    const owner = agents.find((agent) => agent?.id === note.agentId)
    const stepId = owner?.stepId ?? ''
    if (stepId && !notesByStep.has(stepId)) notesByStep.set(stepId, note.text ?? '')
  }
  return steps.map((step) => {
    const status = step?.status ?? 'todo'
    const base: BoardStepRow = { ...step, id: step?.id ?? '', title: step?.title ?? step?.id ?? '（无标题步骤）', state: 'todo', stateLabel: STEP_STATE_LABELS.todo }
    if (status === 'done') return { ...base, state: 'done', stateLabel: STEP_STATE_LABELS.done }
    if (status === 'failed') return { ...base, state: 'blocked', stateLabel: STEP_STATE_LABELS.blocked, hint: '这一步执行失败了' }
    const blocker = notesByStep.get(step?.id ?? '')
    if (blocker) return { ...base, state: 'blocked', stateLabel: STEP_STATE_LABELS.blocked, hint: blocker }
    if (status === 'ongoing' && !runningSteps.has(step?.id ?? '')) {
      return { ...base, state: 'blocked', stateLabel: STEP_STATE_LABELS.blocked, hint: '没有执行者在跑这一步' }
    }
    if (status === 'ongoing') return { ...base, state: 'ongoing', stateLabel: STEP_STATE_LABELS.ongoing }
    return base
  })
}

export interface BoardProgress {
  done: number
  total: number
  /** 0–100；有引擎进度就用引擎的，否则按已完成步骤折算。 */
  percent: number
  note?: string
}

/** 进度折算：done/total + 引擎给的百分比与备注。 */
export function progressOf(task: BoardTask | undefined | null): BoardProgress {
  const steps = Array.isArray(task?.steps) ? task.steps : []
  const done = steps.filter((step) => step?.status === 'done').length
  const total = steps.length
  const fromSteps = total === 0 ? 0 : Math.floor((done / total) * 100)
  const percent = Number.isFinite(task?.progressPercent) ? Math.round(task?.progressPercent as number) : fromSteps
  return { done, total, percent, ...(task?.progressNote ? { note: task.progressNote } : {}) }
}

export interface BoardAgentRow {
  id: string
  label: string
  roleLabel: string
  statusLabel: string
  stepTitle: string
  /** 「已跑 3 分钟」/「耗时 5 分钟 · 2 分钟前结束」。 */
  runtime: string
  /** 替用户追问派出的问答员。 */
  inquiry: boolean
}

/** 执行者清单：标签、角色、状态、在跑多久。 */
export function listAgentRows(task: BoardTask | undefined | null, now: number): BoardAgentRow[] {
  const agents = Array.isArray(task?.subagents) ? task.subagents : []
  const steps = Array.isArray(task?.steps) ? task.steps : []
  const stepTitleOf = (stepId: string | undefined): string => {
    if (!stepId) return ''
    return steps.find((step) => step?.id === stepId)?.title ?? ''
  }
  return agents.map((agent) => {
    const started = agent?.startedAt ? Date.parse(agent.startedAt) : Number.NaN
    const ended = agent?.endedAt ? Date.parse(agent.endedAt) : Number.NaN
    let runtime = ''
    if (agent?.status === 'running' && !Number.isNaN(started)) {
      runtime = `已跑 ${formatDurationZh(now - started)}`
    } else if (!Number.isNaN(started) && !Number.isNaN(ended)) {
      const ago = formatAgoZh(agent?.endedAt, now)
      runtime = `耗时 ${formatDurationZh(ended - started)}${ago ? ` · ${ago}结束` : ''}`
    }
    return {
      id: agent?.id ?? '',
      label: agent?.label || agent?.id || '执行者',
      roleLabel: SUBAGENT_ROLE_LABELS[agent?.role ?? ''] ?? '执行',
      statusLabel: SUBAGENT_STATUS_LABELS[agent?.status ?? ''] ?? (agent?.status ?? ''),
      stepTitle: stepTitleOf(agent?.stepId),
      runtime,
      inquiry: !!agent?.inquiryId,
    }
  })
}

export interface BoardNoteRow extends BoardNote {
  kindLabel: string
  /** 相对时刻（「刚刚」/「3 分钟前」）；解析不出来就留空，只显示原文。 */
  ago: string
}

/**
 * 看板条目：只留带文本的条目，按时间倒序（新的在前）并截断。
 * 未知 kind 统一显示成「记录」，不把英文 kind 漏到界面上。
 */
export function listBoardRows(task: BoardTask | undefined | null, now: number, limit = 20): BoardNoteRow[] {
  const notes = Array.isArray(task?.board) ? task.board : []
  return notes
    .filter((note) => !!note?.text)
    .slice()
    .sort((a, b) => String(b?.at ?? '').localeCompare(String(a?.at ?? '')))
    .slice(0, Math.max(0, limit))
    .map((note) => ({ ...note, kindLabel: BOARD_KIND_LABELS[note.kind ?? ''] ?? '记录', ago: formatAgoZh(note.at, now) }))
}

/** 活跃（还在动）与终态的分界。 */
const FINISHED_STATUSES = new Set(['done', 'failed', 'stopped'])

/** 活跃优先、其次按最近动静倒序（终态沉底）。 */
export function sortTasksForBoard(tasks: readonly BoardTask[]): BoardTask[] {
  return tasks
    .slice()
    .sort((a, b) => {
      const left = FINISHED_STATUSES.has(String(a?.status)) ? 1 : 0
      const right = FINISHED_STATUSES.has(String(b?.status)) ? 1 : 0
      if (left !== right) return left - right
      return String(b?.lastMeaningfulAt ?? '').localeCompare(String(a?.lastMeaningfulAt ?? ''))
    })
}

export interface BoardStats {
  active: number
  /** 正在等用户答复或授权的任务数。 */
  waiting: number
  finished: number
}

/** 任务板顶部的三格计数。 */
export function summarizeBoard(tasks: readonly BoardTask[]): BoardStats {
  let active = 0
  let waiting = 0
  let finished = 0
  for (const task of tasks) {
    const status = String(task?.status)
    if (FINISHED_STATUSES.has(status)) finished += 1
    else active += 1
    if (status === 'waiting' || task?.wait) waiting += 1
  }
  return { active, waiting, finished }
}

/** 介入次数文案；用完额度才提示，正常情况不打扰。 */
export function formatInterventions(task: BoardTask | undefined | null): string {
  const used = Number(task?.interventions ?? 0)
  const limit = Number(task?.interventionLimit ?? 0)
  if (used <= 0) return '没介入过'
  const base = `已介入 ${used} 次`
  return limit > 0 && used >= limit ? `${base}（额度 ${limit} 次用完）` : base
}

/** 气泡归因：Main Bot 自己的话 / 负责人的任务汇报 / 其他来源（委托等）。 */
export type BubbleRole = 'main' | 'organizer' | 'other'

/**
 * 回合归因：现有链路已把来源标签（`sourceLabel`）推给渲染端，这里只按标签分流样式，
 * 不新造第二套标记。`任务汇报`＝负责人（Organizer）交回 Main 的汇报。
 */
export function bubbleRoleForSourceLabel(sourceLabel: string | undefined): BubbleRole {
  const label = typeof sourceLabel === 'string' ? sourceLabel.trim() : ''
  if (!label) return 'main'
  if (label === '任务汇报') return 'organizer'
  return 'other'
}
