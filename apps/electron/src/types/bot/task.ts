/**
 * Bot Task 与运行态类型（Stage D 强行移植 · D1 基础层）
 *
 * 从官方 main.cjs `packages/bot-core/src/task.ts` 的 `parseTask`/`parseWait`/
 * `parseStep`/`parseSubagent`（约 L20814-21172）与 slice
 * `task-working-set.ts`、`task-store.ts`、`main-bot-service.ts` 的
 * `taskActivity`/`botRunning` 反推重建。字段名与联合成员以 parse 白名单为准；
 * 个别仅在运行时出现的宽松字段用可选 + 注释标明。
 */

/** 任务状态机（task.ts L21131 TASK_STATUSES；迁移表见 TASK_TRANSITIONS）。 */
export const TASK_STATUSES = ['queued', 'running', 'waiting', 'done', 'failed', 'stopped', 'interrupted'] as const
export type TaskStatus = (typeof TASK_STATUSES)[number]

/** 终态集合（task.ts L21170 TERMINAL）。 */
export const TERMINAL_TASK_STATUSES = ['done', 'failed', 'stopped'] as const

/** 状态迁移表（task.ts L21160-21169 TRANSITIONS）。 */
export const TASK_TRANSITIONS: Readonly<Partial<Record<TaskStatus, readonly TaskStatus[]>>> = {
  queued: ['running', 'stopped', 'interrupted'],
  running: ['waiting', 'done', 'failed', 'stopped', 'interrupted'],
  waiting: ['running', 'done', 'failed', 'stopped', 'interrupted'],
  interrupted: ['running', 'stopped'],
  done: ['running'],
  failed: ['running'],
  stopped: [],
}

export function isTerminalTaskStatus(status: TaskStatus): boolean {
  return (TERMINAL_TASK_STATUSES as readonly string[]).includes(status)
}

/** 步骤状态（task.ts L21132）。 */
export const STEP_STATUSES = ['todo', 'ongoing', 'done', 'failed'] as const
export type StepStatus = (typeof STEP_STATUSES)[number]

/** 执行者（subagent）状态与用途（task.ts L21133-21134）。 */
export const SUBAGENT_STATUSES = ['running', 'done', 'failed', 'stopped', 'interrupted'] as const
export type SubagentStatus = (typeof SUBAGENT_STATUSES)[number]
export const SUBAGENT_ROLES = ['research', 'work'] as const
export type SubagentRole = (typeof SUBAGENT_ROLES)[number]

/** 需求确认状态（task.ts L21135）。 */
export const BRIEF_STATES = ['pending', 'ready'] as const
export type BriefState = (typeof BRIEF_STATES)[number]

/** 汇报类别与任务通道（task.ts L21150-21151）。 */
export const REPORT_KINDS = ['progress', 'reply', 'question', 'completed', 'failed'] as const
export type TaskReportKind = (typeof REPORT_KINDS)[number]
export const TASK_LANES = ['ask'] as const
export type TaskLane = (typeof TASK_LANES)[number]

/** 长度上限（task.ts L21136-21146 TASK_LIMITS）。 */
export const TASK_LIMITS = Object.freeze({
  goal: 2000,
  acceptance: 1000,
  stepTitle: 200,
  steps: 20,
  label: 80,
  result: 8000,
  note: 400,
  /** 同一任务累计介入上限；超过就交给人。 */
  interventions: 5,
} as const)

/** ID 形态（task.ts L21152-21158 + parseTask 内联正则）。 */
export const TASK_ID_PATTERN = /^task_[0-9a-f]{8}$/
export const SUBAGENT_ID_PATTERN = /^sub_[0-9a-f]{8}$/
export const INQUIRY_ID_PATTERN = /^inq_[0-9a-f]{8}$/
export const REPORT_ID_PATTERN = /^rep_[0-9a-f]{8}$/

export interface TaskStep {
  /** `step_<n>` */
  id: string
  title: string
  status: StepStatus
  /** 只能依赖更早出现的步骤 ID（parseStep 校验） */
  dependsOn: string[]
}

export interface TaskSubagent {
  /** `sub_xxxxxxxx` */
  id: string
  label: string
  /** 指向的 step id；带 inquiryId 时可为 `ask`（INQUIRY_STEP） */
  stepId: string
  status: SubagentStatus
  inquiryId?: string
  role?: SubagentRole
  /** 派发给执行者的任务说明（≤4000，parseSubagent L20840） */
  task?: string
  startedAt: string
  endedAt?: string
  result?: string
}

/** 等待用户输入的卡片：decision=提问，intervention=介入授权。 */
export interface TaskWait {
  /** uuid（waitId 校验 L20872-20875） */
  id: string
  kind: 'decision' | 'intervention'
  question: string
  waitingSince: string
  /** decision：锚定的主会话消息序号 */
  anchor?: number
  /** decision：提问卡片标题 */
  title?: string
  /** decision：候选项 2–4 个（BOT_LIMITS.minOptions/maxOptions） */
  options?: string[]
}

/** 已回答的 decision 历史（parseTask decisions 分支：TaskWait + answer） */
export interface TaskDecisionRecord extends TaskWait {
  kind: 'decision'
  answer: string
}

/** running 态下已收到但尚未消化的用户答复 */
export interface TaskPendingWake {
  waitId: string
  acceptedAt: string
  answer?: string
}

/** 图片上下文授权（parseTask imageContext L20905-20914） */
export interface TaskImageContext {
  sessionId: string
  /** `lib_xxxxxxxx` 列表（≤8 张，MAX_IMAGE_REFERENCES） */
  inputIds?: string[]
}

/** 群任务文件授权（parseTask groupGrant L20899-20904） */
export interface TaskGroupGrant {
  /** sha256 hex */
  key: string
  /** `lib_xxxxxxxx` */
  files: string[]
}

export interface TaskProgress {
  /** 0–100 整数 */
  percent: number
  note: string
  at: string
}

/** 给用户看的进度条文案（parseTask forUser L20974-20985） */
export interface TaskForUserProgress {
  text: string
  by: 'organizer' | 'subagent'
  /** 步骤指纹 */
  stepsKey: string
  agentId?: string
  at: string
}

/** 执行者提出的待回答追问 */
export interface TaskInquiry {
  /** `inq_xxxxxxxx` */
  id: string
  /** 问题原话（≤600） */
  quote: string
  askedAt: string
  title?: string
}

/** 例行（routine）执行来源（parseTask routine L20988-20994） */
export interface TaskRoutineSource {
  planId: string
  runId: string
  timeZone: string
  query?: string
}

/** 待送达汇报（outbox 条目，parseTask outbox L20996-21023） */
export interface TaskOutboxReport {
  /** `rep_xxxxxxxx` */
  id: string
  prompt: string
  at: string
  routineBody?: string
  /** 已生效操作的幂等键（sha256 hex 列表） */
  effectKeys?: string[]
  routine?: { planId: string; runId: string }
  waitId?: string
  attempts?: number
  nextAttemptAt?: string
  receivedAt?: string
  receivedMessage?: number
  kind: TaskReportKind
  /** 附带的资料库文件 id（`lib_xxxxxxxx`，≤20） */
  files?: string[]
}

/** 任务实体（parseTask 返回对象 L21025-21063 的完整字段集） */
export interface BotTask {
  id: string
  botId: string
  goal: string
  acceptance?: string
  brief: BriefState
  revision: number
  lastMeaningfulAt: string
  archiveAt?: string
  archivedAt?: string
  closeReason?: 'wait_timeout' | 'interrupted_timeout' | 'user_stop'
  decisions?: TaskDecisionRecord[]
  /** status === 'waiting' 时必有（parseTask L20930 一致性校验） */
  wait?: TaskWait
  pendingWake?: TaskPendingWake
  title?: string
  imageContext?: TaskImageContext
  groupGrant?: TaskGroupGrant
  localRelays?: true
  mainCursor?: number
  contextStart?: number
  status: TaskStatus
  createdAt: string
  updatedAt: string
  steps: TaskStep[]
  subagents: TaskSubagent[]
  interventions: number
  interventionLimit: number
  progress?: TaskProgress
  forUser?: TaskForUserProgress
  result?: string
  error?: string
  deadline?: string
  expectedDoneAt?: string
  /** `<kind>@<时间参数>` 形式的提醒标记（≤20 条） */
  timeAlerts?: string[]
  inquiries?: TaskInquiry[]
  lane?: TaskLane
  routine?: TaskRoutineSource
  outbox?: TaskOutboxReport[]
}

/**
 * 运行态活动行（main-bot-service taskActivity/botRunning 用到
 * `line/percent/phase/updatedAt`；phase 观察到 working/planning/intake/
 * finishing/waiting/paused/slow，未穷举故保留 string 兜底）。
 */
export interface TaskActivity {
  phase: 'working' | 'planning' | 'intake' | 'finishing' | 'waiting' | 'paused' | 'slow' | (string & {})
  line: string
  percent?: number
  updatedAt: string
}

/** taskActivity() 的等待授权卡（main-bot-service slice L89-95） */
export interface TaskApprovalCard {
  taskId: string
  requestId: string
  title: string
  reason: string
  expiresAt: string
}

/** taskActivity() 的决策卡（slice L96-103；workingSet 投影版另带 anchor/answer） */
export interface TaskDecisionCard {
  taskId: string
  requestId: string
  title: string
  question: string
  options?: string[]
  expiresAt: string
  anchor?: number
  answer?: string
}

/** taskActivity().failedReports（slice L104） */
export interface TaskFailedReport {
  taskId: string
  reportId: string
  title: string
}

/** Bot 活动快照：taskActivity() 返回值 */
export interface BotActivitySnapshot {
  tasks: TaskActivity[]
  approvals: TaskApprovalCard[]
  decisions: TaskDecisionCard[]
  failedReports: TaskFailedReport[]
  delegationError?: string
}

/** TaskWorkingSet.open() 的行形状（task-working-set slice publish() L152-172） */
export interface TaskWorkingRow {
  id: string
  status: TaskStatus
  /** 正在运行的执行者 id 逗号串（排序后 join） */
  runners: string
  /** 归档到期时间戳（ms；Infinity = 不过期） */
  until: number
  groupKey?: string
  routine: boolean
  goal: string
  title?: string
  lane?: TaskLane
  createdAt: string
  mainCursor?: number
  lastMeaningfulAt: string
  summary: string
  wait?: TaskWait
  activity?: TaskActivity
  slowLine?: string
}

/** TaskWorkingSet.current() 的精简行（slice L198-200） */
export interface TaskCurrentRow {
  id: string
  status: TaskStatus
  goal: string
  title?: string
  lane?: TaskLane
  lastMeaningfulAt: string
}

/**
 * 任务板快照（`BOT_ENGINE_IPC.taskBoard` 的返回值，b6）
 *
 * 只带渲染任务板需要的可见文本与状态：看板条目在 main 侧就折算成文本，
 * 不把 `payload` 原始 JSON、任务目录路径等 main 内部结构倒给 renderer。
 * 步骤只给原始 `status`，「是否卡住」由 renderer 结合执行者/看板推导（纯函数可测）。
 */

/** 任务板一行步骤。 */
export interface TaskBoardStepRow {
  id: string
  title: string
  status: StepStatus
  dependsOn: string[]
}

/** 任务板一个执行者（Subagent）行。 */
export interface TaskBoardAgentRow {
  id: string
  label: string
  role?: SubagentRole
  stepId: string
  status: SubagentStatus
  startedAt: string
  endedAt?: string
  /** 有值＝这个执行者是替用户追问派出的问答员。 */
  inquiryId?: string
}

/** 任务板一条看板条目（已在 main 侧折算成可见文本）。 */
export interface TaskBoardEntryRow {
  /** plan / decision / progress / blocker / result / member 等；未知 kind 只保留有文本的条目。 */
  kind: string
  /** organizer=负责人 / subagent=执行者 / supervisor=监督者 / pacer=巡检 / system=系统。 */
  by: string
  at: string
  text: string
  agentId?: string
}

/** 任务板一行任务。 */
export interface TaskBoardTaskRow {
  id: string
  /** 给用户看的标题（缺省回落到目标首句）。 */
  title: string
  goal: string
  status: TaskStatus
  lane?: TaskLane
  brief: BriefState
  steps: TaskBoardStepRow[]
  subagents: TaskBoardAgentRow[]
  board: TaskBoardEntryRow[]
  interventions: number
  interventionLimit: number
  /** 巡检判定这一轮花的时间偏长（TaskActivity.phase === 'slow'）。 */
  slow: boolean
  /** 活动条文本与阶段（侧栏同一套文案）。 */
  activityLine?: string
  activityPhase?: string
  progressPercent?: number
  progressNote?: string
  wait?: { kind: TaskWait['kind']; question: string; options?: string[]; waitingSince: string }
  createdAt: string
  updatedAt: string
  lastMeaningfulAt: string
  result?: string
  error?: string
}

export interface BotTaskBoardSnapshot {
  botId: string
  /** main 侧取快照的时刻（renderer 用它折算「跑了多久」，避免时钟漂移）。 */
  now: number
  tasks: TaskBoardTaskRow[]
}
