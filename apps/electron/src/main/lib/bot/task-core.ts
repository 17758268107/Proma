/**
 * Bot 任务核心（Stage D 强行移植 · D4 内部模块）
 *
 * 官方 `packages/bot-core/src/{task,task-lifecycle,activity,board}.ts` 是任务域纯逻辑，
 * 被 slice 的 `init_public()` 注入到 task-store / task-working-set / task-runtime。
 * D1 只把**类型**（BotTask/TaskStep/…）落到 `types/bot/task.ts`，这些**运行时纯函数**
 * 官方随包擦除、本地无落点，故本文件按官方 `official-main.cjs`（L20737–L21358）
 * 用干净 TS 重写：解析器、生命周期状态机、活动描述、汇报队列、极简任务板。
 *
 * 铁律：不 import D5/D6/D7；只用 D1 类型与 node 内建。运行时对象边界用宽松类型，
 * 但状态机/校验分支保持与官方一致。见文末 TODO（board 折叠为极简实现）。
 */

import { randomUUID } from 'node:crypto'
import {
  BRIEF_STATES,
  REPORT_KINDS,
  STEP_STATUSES,
  SUBAGENT_STATUSES,
  TASK_ID_PATTERN,
  TASK_LANES,
  TASK_LIMITS,
  TASK_STATUSES,
  TASK_TRANSITIONS,
  TERMINAL_TASK_STATUSES,
  type BriefState,
  type BotTask,
  type StepStatus,
  type SubagentRole,
  type SubagentStatus,
  type TaskActivity,
  type TaskDecisionRecord,
  type TaskGroupGrant,
  type TaskImageContext,
  type TaskInquiry,
  type TaskLane,
  type TaskOutboxReport,
  type TaskPendingWake,
  type TaskReportKind,
  type TaskRoutineSource,
  type TaskStatus,
  type TaskStep,
  type TaskSubagent,
  type TaskWait,
} from '../../../types/bot/task'

// ── 常量（bot-core task.ts / task-lifecycle.ts / activity.ts）───────────────

export const INQUIRY_STEP = 'ask'
export const ASK_STEP_TITLE = '查清并回答'
export const FOR_USER_MAX = 60
export const TITLE_MAX = 40
export const INQUIRY_LIMIT = 5
export const OUTBOX_LIMIT = 20
export const PLAN_REPORT_MINUTES = 10
export const MAX_IMAGE_REFERENCES = 8
/** 汇报投递重试：达到上限后 workingSet.failedReports() 可见。 */
export const REPORT_MAX_ATTEMPTS = 3
export const REPORT_RETRY_MS = 2 * 60_000

export const TASK_WAIT_MS = 7 * 24 * 60 * 60_000
export const TASK_RECOVERY_MS = 24 * 60 * 60_000
export const TASK_RECENT_MS = 7 * 24 * 60 * 60_000
/** 等待卡对活动条"隐形"前仍显示的窗口。 */
export const WAITING_VISIBLE_MS = 10 * 60_000

const BOT_LIMITS = Object.freeze({ name: 80, question: 500, minOptions: 2, maxOptions: 4, option: 100, answer: 2000 })

const SUBAGENT_ID = /^sub_[0-9a-f]{8}$/
const INQUIRY_ID = /^inq_[0-9a-f]{8}$/
const REPORT_ID = /^rep_[0-9a-f]{8}$/
const REPORT_FILE_ID = /^lib_[0-9a-f]{8}$/
const BOT_ID = /^bot_[0-9a-f]{8}$/
const UUID_RE = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/

const TERMINAL_SET: ReadonlySet<string> = new Set<string>(TERMINAL_TASK_STATUSES)

// ── 校验小工具（官方 line/oneOf/…）─────────────────────────────────────────

function fail(message: string): never {
  throw new Error(message)
}

function record(value: unknown): value is Record<string, any> {
  if (!value || typeof value !== 'object') return false
  const proto = Object.getPrototypeOf(value)
  return proto === null || proto === Object.prototype
}

function optionalLine(value: unknown, max: number, label: string): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') fail(`${label}无效。`)
  const text = value.trim()
  if (text.length > max) fail(`${label}须为 0–${max} 个字符。`)
  return text
}

function line(value: unknown, max: number, label: string): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text || text.length > max) fail(`${label}须为 1–${max} 个字符。`)
  return text
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) fail(`${label}无效。`)
  return value as T
}

function isoDate(value: unknown, label: string): string {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) fail(`${label}无效。`)
  return value
}

function counter(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) fail('任务版本或投递次数无效。')
  return value
}

function waitId(value: unknown): string {
  if (typeof value !== 'string' || !UUID_RE.test(value)) fail('等待请求标识无效。')
  return value
}

// ── 解析器（parseStep/Subagent/Wait/Task）──────────────────────────────────

function parseStep(raw: unknown, index: number, seen: Set<string>): TaskStep {
  if (!record(raw)) fail('步骤格式无效。')
  const id = typeof raw.id === 'string' && /^step_\d+$/.test(raw.id) ? raw.id : `step_${index}`
  const title = line(raw.title, TASK_LIMITS.stepTitle, '步骤标题')
  const status = oneOf<StepStatus>(raw.status, STEP_STATUSES, '步骤状态')
  const depends = raw.dependsOn ?? []
  if (!Array.isArray(depends)) fail('步骤依赖无效。')
  const dependsOn = depends.map((dep) => {
    const text = typeof dep === 'string' ? dep : ''
    if (!seen.has(text)) fail('步骤依赖了不存在或更晚的步骤。')
    return text
  })
  if (new Set(dependsOn).size !== dependsOn.length) fail('步骤依赖重复。')
  return { id, title, status, dependsOn }
}

function parseSubagent(raw: unknown): TaskSubagent {
  if (!record(raw)) fail('执行者格式无效。')
  const id = typeof raw.id === 'string' && SUBAGENT_ID.test(raw.id) ? raw.id : fail('执行者 ID 无效。')
  const label = line(raw.label, TASK_LIMITS.label, '执行者名称')
  const inquiryId =
    raw.inquiryId === undefined
      ? undefined
      : typeof raw.inquiryId === 'string' && INQUIRY_ID.test(raw.inquiryId)
        ? raw.inquiryId
        : fail('执行者问题标识无效。')
  const stepId =
    typeof raw.stepId === 'string' && (/^step_\d+$/.test(raw.stepId) || (inquiryId && raw.stepId === INQUIRY_STEP))
      ? raw.stepId
      : fail('执行者步骤无效。')
  const status = oneOf<SubagentStatus>(raw.status, SUBAGENT_STATUSES, '执行者状态')
  const startedAt = isoDate(raw.startedAt, '执行者开始时间')
  const endedAt = raw.endedAt === undefined ? undefined : isoDate(raw.endedAt, '执行者结束时间')
  const result = raw.result === undefined ? undefined : line(raw.result, TASK_LIMITS.result, '执行者结果')
  const role =
    raw.role === undefined
      ? undefined
      : oneOf<SubagentRole>(raw.role, ['research', 'work'], '执行者用途')
  const taskText = raw.task === undefined ? undefined : line(raw.task, 4000, '执行者任务说明')
  return {
    id,
    label,
    stepId,
    status,
    ...(inquiryId ? { inquiryId } : {}),
    ...(role ? { role } : {}),
    ...(taskText ? { task: taskText } : {}),
    startedAt,
    ...(endedAt ? { endedAt } : {}),
    ...(result ? { result } : {}),
  }
}

function parseStepsAndSubagents(steps: unknown[], subagents: unknown[] = []): { steps: TaskStep[]; subagents: TaskSubagent[] } {
  if (steps.length === 0 || steps.length > TASK_LIMITS.steps) fail(`步骤数须为 1–${TASK_LIMITS.steps}。`)
  const seen = new Set<string>()
  const parsed = steps.map((raw, index) => {
    const step = parseStep(raw, index, seen)
    if (seen.has(step.id)) fail('步骤 ID 重复。')
    seen.add(step.id)
    return step
  })
  const agents = subagents.map(parseSubagent)
  if (new Set(agents.map((agent) => agent.id)).size !== agents.length) fail('执行者 ID 重复。')
  for (const agent of agents) if (!agent.inquiryId && !seen.has(agent.stepId)) fail('执行者指向了不存在的步骤。')
  return { steps: parsed, subagents: agents }
}

function parseWait(value: unknown): TaskWait {
  if (!record(value)) fail('等待请求无效。')
  const id = waitId(value.id)
  const kind = oneOf<'decision' | 'intervention'>(value.kind, ['decision', 'intervention'], '等待请求类型')
  const options = value.options
  if (
    options !== undefined &&
    (kind !== 'decision' || !Array.isArray(options) || options.length < BOT_LIMITS.minOptions || options.length > BOT_LIMITS.maxOptions)
  ) {
    fail('问题选项无效。')
  }
  return {
    id,
    kind,
    question: line(value.question, BOT_LIMITS.question, '等待问题'),
    waitingSince: isoDate(value.waitingSince, '等待时间'),
    ...(kind === 'decision' && value.anchor !== undefined ? { anchor: counter(value.anchor) } : {}),
    ...(kind === 'decision' && value.title !== undefined ? { title: line(value.title, TASK_LIMITS.goal, '提问任务标题') } : {}),
    ...(options ? { options: (options as unknown[]).map((text) => line(text, BOT_LIMITS.option, '选项')) } : {}),
  }
}

function parseGroupGrant(value: unknown): TaskGroupGrant {
  if (
    !record(value) ||
    typeof value.key !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.key) ||
    !Array.isArray(value.files) ||
    !value.files.every((id) => typeof id === 'string' && /^lib_[a-f0-9]{8}$/.test(id))
  ) {
    fail('群任务权限无效。')
  }
  return { key: value.key, files: [...value.files] as string[] }
}

function parseImageContext(value: unknown): TaskImageContext {
  if (!record(value)) fail('图片上下文无效。')
  const { sessionId, inputId, inputIds } = value
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 128) fail('图片会话无效。')
  if (inputId !== undefined && inputIds !== undefined) fail('图片授权冲突。')
  const ids = inputId === undefined ? inputIds : [inputId]
  if (
    ids !== undefined &&
    (!Array.isArray(ids) || !ids.length || ids.length > MAX_IMAGE_REFERENCES || !ids.every((id) => typeof id === 'string' && /^lib_[0-9a-f]{8}$/.test(id)))
  ) {
    fail('图片 ID 列表无效。')
  }
  return { sessionId, ...(ids ? { inputIds: [...(ids as string[])] } : {}) }
}

function parseRoutine(value: unknown): TaskRoutineSource {
  if (
    !record(value) ||
    typeof value.planId !== 'string' ||
    !/^[0-9a-f-]{36}$/.test(value.planId) ||
    typeof value.runId !== 'string' ||
    !/^[0-9a-f-]{36}$/.test(value.runId)
  ) {
    fail('例行执行标识无效。')
  }
  const timeZone = line(value.timeZone, 80, '例行时区')
  new Intl.DateTimeFormat('en', { timeZone })
  return { planId: value.planId, runId: value.runId, timeZone, ...(value.query ? { query: line(value.query, 128, '例行搜索词') } : {}) }
}

function parseOutboxItem(raw: unknown, routine: TaskRoutineSource | undefined): TaskOutboxReport {
  if (!record(raw) || typeof raw.id !== 'string' || !REPORT_ID.test(raw.id)) fail('汇报标识无效。')
  if (raw.routine !== undefined && (!routine || !record(raw.routine) || raw.routine.planId !== routine.planId || raw.routine.runId !== routine.runId)) {
    fail('例行汇报来源不匹配。')
  }
  const files =
    raw.files === undefined
      ? undefined
      : (() => {
          if (!Array.isArray(raw.files) || raw.files.length > 20) fail('汇报文件列表无效。')
          return raw.files.map((file) => (typeof file === 'string' && REPORT_FILE_ID.test(file) ? file : fail('汇报文件标识无效。')))
        })()
  const effectKeys = raw.effectKeys
  if (effectKeys !== undefined && (!Array.isArray(effectKeys) || !effectKeys.every((key) => typeof key === 'string' && /^[0-9a-f]{64}$/.test(key)))) {
    fail('汇报操作状态无效。')
  }
  if (raw.routineBody !== undefined && (!routine || raw.kind !== 'completed' || typeof raw.routineBody !== 'string' || !raw.routineBody)) {
    fail('例行汇报原文无效。')
  }
  return {
    id: raw.id,
    prompt: line(raw.prompt, 20000, '汇报内容'),
    at: isoDate(raw.at, '汇报时间'),
    ...(raw.routineBody ? { routineBody: raw.routineBody as string } : {}),
    ...(effectKeys?.length ? { effectKeys: [...new Set(effectKeys as string[])] } : {}),
    ...(routine ? { routine: { planId: routine.planId, runId: routine.runId } } : {}),
    ...(raw.waitId === undefined ? {} : { waitId: waitId(raw.waitId) }),
    ...(raw.attempts === undefined ? {} : { attempts: counter(raw.attempts) }),
    ...(raw.nextAttemptAt === undefined ? {} : { nextAttemptAt: isoDate(raw.nextAttemptAt, '重试时间') }),
    ...(raw.receivedAt === undefined ? {} : { receivedAt: isoDate(raw.receivedAt, '收件时间') }),
    ...(raw.receivedMessage === undefined ? {} : { receivedMessage: counter(raw.receivedMessage) }),
    kind: oneOf<TaskReportKind>(raw.kind, REPORT_KINDS, '汇报类别'),
    ...(files?.length ? { files } : {}),
  }
}

/** 任务记录解析（官方 parseTask）。校验失败抛错。 */
export function parseTask(raw: unknown): BotTask {
  if (!record(raw)) fail('任务格式无效。')
  const id = typeof raw.id === 'string' && TASK_ID_PATTERN.test(raw.id) ? raw.id : fail('任务 ID 无效。')
  const botId = typeof raw.botId === 'string' && BOT_ID.test(raw.botId) ? raw.botId : fail('任务所属 Bot 无效。')
  const brief = oneOf<BriefState>(raw.brief, BRIEF_STATES, '需求确认状态')
  const goal = brief === 'ready' ? line(raw.goal, TASK_LIMITS.goal, '目标') : optionalLine(raw.goal, TASK_LIMITS.goal, '目标')
  const acceptance = optionalLine(raw.acceptance, TASK_LIMITS.acceptance, '验收条件')
  const groupGrant = raw.groupGrant !== undefined ? parseGroupGrant(raw.groupGrant) : undefined
  const imageContext = raw.imageContext !== undefined ? parseImageContext(raw.imageContext) : undefined
  const mainCursor =
    raw.mainCursor === undefined
      ? undefined
      : typeof raw.mainCursor === 'number' && Number.isInteger(raw.mainCursor) && raw.mainCursor >= 0
        ? raw.mainCursor
        : fail('上下文游标无效。')
  const contextStart =
    raw.contextStart === undefined
      ? undefined
      : typeof raw.contextStart === 'number' && Number.isInteger(raw.contextStart) && raw.contextStart >= 0 && (mainCursor === undefined || raw.contextStart <= mainCursor)
        ? raw.contextStart
        : fail('上下文起点无效。')
  const status = oneOf<TaskStatus>(raw.status, TASK_STATUSES, '任务状态')
  const createdAt = isoDate(raw.createdAt, '创建时间')
  const updatedAt = isoDate(raw.updatedAt, '更新时间')
  if (!Array.isArray(raw.steps)) fail('任务步骤无效。')
  if (!Array.isArray(raw.subagents)) fail('任务执行者无效。')
  const { steps, subagents } = parseStepsAndSubagents(raw.steps, raw.subagents)
  const interventions = raw.interventions
  if (typeof interventions !== 'number' || !Number.isSafeInteger(interventions) || interventions < 0) fail('介入次数无效。')
  const interventionLimit = raw.interventionLimit
  if (typeof interventionLimit !== 'number' || !Number.isSafeInteger(interventionLimit) || interventionLimit < TASK_LIMITS.interventions) fail('介入上限无效。')
  const revision = counter(raw.revision)
  if (revision < 1) fail('任务版本无效。')
  const lastMeaningfulAt = isoDate(raw.lastMeaningfulAt, '最近业务时间')
  if ((status === 'waiting') !== (raw.wait !== undefined)) fail('等待请求与任务状态不一致。')
  const wait = raw.wait === undefined ? undefined : parseWait(raw.wait)
  const decisions: TaskDecisionRecord[] | undefined =
    raw.decisions === undefined
      ? undefined
      : (() => {
          if (!Array.isArray(raw.decisions)) fail('任务决策记录无效。')
          return raw.decisions.map((value) => {
            const item = parseWait(value)
            if (item.kind !== 'decision') fail('任务决策记录无效。')
            return { ...item, kind: 'decision', answer: line((value as Record<string, unknown>).answer, BOT_LIMITS.answer, '用户答复') } as TaskDecisionRecord
          })
        })()
  const pendingWake: TaskPendingWake | undefined =
    raw.pendingWake === undefined
      ? undefined
      : (() => {
          const value = raw.pendingWake
          if (!record(value) || status !== 'running') fail('待处理答复无效。')
          return {
            waitId: waitId(value.waitId),
            acceptedAt: isoDate(value.acceptedAt, '答复时间'),
            ...(value.answer === undefined ? {} : { answer: line(value.answer, BOT_LIMITS.answer, '用户答复') }),
          }
        })()
  const settled = isTerminal(status) && !subagents.some((agent) => agent.status === 'running')
  const needsDeadline = status === 'waiting' || status === 'interrupted' || settled
  if (needsDeadline !== (raw.archiveAt !== undefined)) fail('归档截止时间与任务状态不一致。')
  if (raw.archivedAt !== undefined && !settled) fail('归档任务仍有未结束的工作。')
  const progress =
    raw.progress === undefined
      ? undefined
      : (() => {
          if (!record(raw.progress)) fail('进度格式无效。')
          const percent = raw.progress.percent
          if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0 || percent > 100) fail('进度百分比无效。')
          return { percent: Math.round(percent), note: line(raw.progress.note, TASK_LIMITS.note, '进度说明'), at: isoDate(raw.progress.at, '进度时间') }
        })()
  const deadline = raw.deadline === undefined ? undefined : isoDate(raw.deadline, '截止时间')
  const expectedDoneAt = raw.expectedDoneAt === undefined ? undefined : isoDate(raw.expectedDoneAt, '预计完成时间')
  const timeAlerts =
    raw.timeAlerts === undefined
      ? undefined
      : (() => {
          if (!Array.isArray(raw.timeAlerts) || raw.timeAlerts.length > 20) fail('时间提醒记录无效。')
          return raw.timeAlerts.map((item) => (typeof item === 'string' && /^[a-z]+@\S{1,40}$/.test(item) ? item : fail('时间提醒记录无效。')))
        })()
  const inquiries =
    raw.inquiries === undefined
      ? undefined
      : (() => {
          if (!Array.isArray(raw.inquiries) || raw.inquiries.length > INQUIRY_LIMIT) fail('待回答问题无效。')
          return raw.inquiries.map((item) => {
            if (!record(item) || typeof item.id !== 'string' || !INQUIRY_ID.test(item.id)) fail('问题标识无效。')
            const title = item.title === undefined ? undefined : line(item.title, TITLE_MAX, '问题标题')
            return { id: item.id, quote: line(item.quote, 600, '问题原话'), askedAt: isoDate(item.askedAt, '提问时间'), ...(title ? { title } : {}) }
          })
        })()
  const title = raw.title === undefined ? undefined : line(raw.title, TITLE_MAX, '任务短标题')
  const forUser =
    raw.forUser === undefined
      ? undefined
      : (() => {
          const item = raw.forUser
          if (!record(item)) fail('给用户看的进度无效。')
          const agentId =
            item.agentId === undefined
              ? undefined
              : typeof item.agentId === 'string' && SUBAGENT_ID.test(item.agentId)
                ? item.agentId
                : fail('进度所属执行者无效。')
          return {
            text: line(item.text, FOR_USER_MAX, '给用户看的进度'),
            by: oneOf<'organizer' | 'subagent'>(item.by, ['organizer', 'subagent'], '进度来源'),
            stepsKey: line(item.stepsKey, 2000, '步骤指纹'),
            ...(agentId ? { agentId } : {}),
            at: isoDate(item.at, '进度时间'),
          }
        })()
  const result = raw.result === undefined ? undefined : line(raw.result, TASK_LIMITS.result, '任务结果')
  const error = raw.error === undefined ? undefined : line(raw.error, TASK_LIMITS.note, '失败原因')
  const routine = raw.routine === undefined ? undefined : parseRoutine(raw.routine)
  const lane = raw.lane === undefined ? undefined : oneOf<TaskLane>(raw.lane, TASK_LANES, '任务通道')
  const outbox =
    raw.outbox === undefined
      ? undefined
      : (() => {
          if (!Array.isArray(raw.outbox) || raw.outbox.length > OUTBOX_LIMIT) fail('待送达汇报无效。')
          return raw.outbox.map((item) => parseOutboxItem(item, routine))
        })()

  const task: BotTask = {
    id,
    botId,
    goal,
    acceptance,
    brief,
    revision,
    lastMeaningfulAt,
    ...(raw.archiveAt === undefined ? {} : { archiveAt: isoDate(raw.archiveAt, '归档截止时间') }),
    ...(raw.archivedAt === undefined ? {} : { archivedAt: isoDate(raw.archivedAt, '归档时间') }),
    ...(raw.closeReason === undefined ? {} : { closeReason: oneOf<'wait_timeout' | 'interrupted_timeout' | 'user_stop'>(raw.closeReason, ['wait_timeout', 'interrupted_timeout', 'user_stop'], '结束原因') }),
    ...(decisions ? { decisions } : {}),
    ...(wait ? { wait } : {}),
    ...(pendingWake ? { pendingWake } : {}),
    ...(title ? { title } : {}),
    ...(imageContext ? { imageContext } : {}),
    ...(groupGrant ? { groupGrant } : {}),
    ...(raw.localRelays === true ? { localRelays: true } : {}),
    ...(mainCursor === undefined ? {} : { mainCursor }),
    ...(contextStart === undefined ? {} : { contextStart }),
    status,
    createdAt,
    updatedAt,
    steps,
    subagents,
    interventions,
    interventionLimit,
    ...(progress ? { progress } : {}),
    ...(forUser ? { forUser } : {}),
    ...(result ? { result } : {}),
    ...(error ? { error } : {}),
    ...(deadline ? { deadline } : {}),
    ...(expectedDoneAt ? { expectedDoneAt } : {}),
    ...(timeAlerts?.length ? { timeAlerts } : {}),
    ...(inquiries?.length ? { inquiries } : {}),
    ...(lane ? { lane } : {}),
    ...(routine ? { routine } : {}),
    ...(outbox?.length ? { outbox } : {}),
  }
  return task
}

// ── 生命周期状态机（task-lifecycle.ts）─────────────────────────────────────

export function isTerminal(status: TaskStatus): boolean {
  return TERMINAL_SET.has(status)
}

function hasRunner(task: BotTask): boolean {
  return task.subagents.some((agent) => agent.status === 'running')
}

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

/** 归档到期时间戳（ms）；undefined = 无到期。 */
export function taskArchiveTime(task: BotTask): number | undefined {
  let due: number
  if (task.status === 'waiting') {
    if (!task.wait) throw new Error('等待请求无效。')
    due = Date.parse(task.wait.waitingSince) + TASK_WAIT_MS
  } else if (task.status === 'interrupted') {
    due = Date.parse(task.lastMeaningfulAt) + TASK_RECOVERY_MS
  } else if (isTerminal(task.status) && !hasRunner(task)) {
    due = Date.parse(task.lastMeaningfulAt) + TASK_RECENT_MS
  } else return undefined
  return task.archiveAt ? Math.min(due, Date.parse(task.archiveAt)) : due
}

export function isTaskArchived(task: BotTask, now: number): boolean {
  return !!task.archivedAt || now >= (taskArchiveTime(task) ?? Infinity)
}

function closeRequest(task: BotTask): BotTask {
  if (!task.wait) return task
  const { wait: _wait, outbox, ...next } = task
  const kept = outbox?.filter((item) => item.waitId !== task.wait!.id)
  return kept?.length ? { ...next, outbox: kept } : next
}

function stopTask(task: BotTask, at: string, reason: BotTask['closeReason']): BotTask {
  const { pendingWake: _pending, archiveAt: _due, ...next } = closeRequest(task)
  return {
    ...next,
    status: 'stopped',
    updatedAt: at,
    closeReason: reason,
    subagents: task.subagents.map((agent) => (agent.status === 'running' || agent.status === 'interrupted' ? { ...agent, status: 'stopped', endedAt: at } : agent)),
  }
}

function assertTransition(from: TaskStatus, to: TaskStatus): void {
  const allowed = TASK_TRANSITIONS[from] ?? []
  if (!allowed.includes(to)) throw new Error(`任务状态不能从 ${from} 变为 ${to}。`)
}

export function moveTask(task: BotTask, to: TaskStatus, at = new Date().toISOString()): BotTask {
  assertTransition(task.status, to)
  return { ...task, status: to, updatedAt: isoDate(at, '更新时间') }
}

/** 记一条待回答问题（官方 addInquiry L21111-21121）。 */
export function addInquiry(task: BotTask, quote: string, at = new Date().toISOString(), title?: string): { task: BotTask; inquiry: TaskInquiry } {
  const pending = task.inquiries ?? []
  if (pending.length >= INQUIRY_LIMIT) fail(`这个任务已经有 ${INQUIRY_LIMIT} 个问题在等答案。`)
  const inquiry: TaskInquiry = {
    id: `inq_${randomUUID().replace(/-/g, '').slice(0, 8)}`,
    quote: line(quote, 600, '问题原话'),
    askedAt: isoDate(at, '提问时间'),
    ...(title?.trim() ? { title: line(title, TITLE_MAX, '问题标题') } : {}),
  }
  return { task: { ...task, inquiries: [...pending, inquiry], updatedAt: inquiry.askedAt }, inquiry }
}

/** 消费一条待回答问题（官方 settleInquiry L21122-21127）。 */
export function settleInquiry(task: BotTask, id: string): BotTask {
  const pending = task.inquiries ?? []
  if (!pending.some((item) => item.id === id)) return task
  const rest = pending.filter((item) => item.id !== id)
  const { inquiries: _drop, ...base } = task
  return rest.length ? { ...base, inquiries: rest } : base
}

/** 确认需求简报（官方 confirmBrief L21129-21137）。 */
export function confirmBrief(task: BotTask, input: { goal: string; acceptance?: string; at?: string }): BotTask {
  return {
    ...task,
    goal: line(input.goal, TASK_LIMITS.goal, '目标'),
    acceptance: input.acceptance === undefined ? task.acceptance : optionalLine(input.acceptance, TASK_LIMITS.acceptance, '验收条件'),
    brief: 'ready',
    updatedAt: isoDate(input.at ?? new Date().toISOString(), '更新时间'),
  }
}

/** 到期 → 停摆 + 打归档标记（幂等）。 */
export function expireTask(task: BotTask, now: number): BotTask {
  if (task.archivedAt) return task
  const due = taskArchiveTime(task)
  if (due === undefined || now < due) return task
  const at = iso(due)
  const next = isTerminal(task.status) ? task : stopTask(task, at, task.status === 'waiting' ? 'wait_timeout' : 'interrupted_timeout')
  return { ...next, archiveAt: at, archivedAt: at }
}

/** 进入 waiting（decision/intervention），打归档截止。 */
export function beginTaskWait(task: BotTask, wait: TaskWait): BotTask {
  if (task.status !== 'running' || task.wait || task.pendingWake || task.archivedAt) throw new Error('任务不在可提问状态。')
  const next = moveTask(task, 'waiting', wait.waitingSince)
  const resolved: TaskWait = wait.kind === 'decision' ? { ...wait, title: wait.title || task.title || task.goal || '当前任务' } : wait
  return { ...next, wait: resolved, lastMeaningfulAt: wait.waitingSince, archiveAt: iso(Date.parse(wait.waitingSince) + TASK_WAIT_MS) }
}

/** 消费一条等待答复。 */
export function consumeTaskWait(task: BotTask, id: string, reply: unknown, now: number): BotTask {
  const { wait } = task
  if (task.status !== 'waiting' || !wait || wait.id !== id || task.pendingWake || isTaskArchived(task, now)) throw new Error('请求已失效。')
  const expectedType = wait.kind === 'intervention' ? 'boolean' : 'string'
  if (typeof reply !== expectedType) throw new Error('请求已失效。')
  const at = iso(now)
  if (reply === false) return stopTask(task, at, 'user_stop')
  const answer = typeof reply === 'string' ? reply.trim() : undefined
  if (answer !== undefined && (!answer || answer.length > BOT_LIMITS.answer)) throw new Error(`答复须为 1–${BOT_LIMITS.answer} 个字符。`)
  const { archiveAt: _due, ...next } = moveTask(closeRequest(task), 'running', at)
  return {
    ...next,
    lastMeaningfulAt: at,
    ...(reply === true ? { interventionLimit: Math.max(task.interventions, task.interventionLimit) + TASK_LIMITS.interventions } : {}),
    ...(answer === undefined ? {} : {
      decisions: [
        ...(task.decisions ?? []),
        {
          ...wait,
          kind: 'decision',
          answer,
          anchor: wait.anchor ?? task.mainCursor ?? 0,
          title: wait.title || task.title || task.goal || '当前任务',
        } as TaskDecisionRecord,
      ],
    }),
    pendingWake: { waitId: id, acceptedAt: at, ...(answer === undefined ? {} : { answer }) },
  }
}

/** 保存前对上一版/下一版做一致性整理（归档标记、lastMeaningfulAt、终态收尾）。 */
export function prepareTaskSave(previous: BotTask, next: BotTask): BotTask {
  const changed = previous.status !== next.status
  const reopened = (previous.status === 'done' || previous.status === 'failed') && next.status === 'running'
  const inquiry =
    !changed &&
    (next.status === 'done' || next.status === 'failed') &&
    next.subagents.some((agent) => agent.status === 'running' && agent.inquiryId && !previous.subagents.some((old) => old.id === agent.id && old.status === 'running'))
  if (!reopened && !inquiry) {
    if (previous.archivedAt) {
      if (changed || hasRunner(next)) throw new Error('归档任务不可直接执行。')
      return { ...previous, outbox: next.outbox }
    }
    if (next.archivedAt) return next
  }
  let result: BotTask = { ...next }
  if (reopened || inquiry) {
    delete result.archivedAt
    delete result.closeReason
  }
  if (changed && result.status === 'stopped') {
    result = stopTask({ ...result, wait: previous.wait }, result.updatedAt, result.closeReason ?? 'user_stop')
  } else if (isTerminal(result.status)) {
    if (result.wait) result = closeRequest(result)
    delete result.pendingWake
  }
  const finishedAnswer = isTerminal(result.status) && !hasRunner(result) && previous.subagents.some((agent) => agent.status === 'running' && agent.inquiryId)
  const progressed = !isTerminal(result.status) && result.updatedAt !== previous.updatedAt
  result.lastMeaningfulAt = previous.lastMeaningfulAt
  if (result.wait) {
    result.lastMeaningfulAt = result.wait.waitingSince
  } else if (result.status !== 'interrupted' && (changed || inquiry || finishedAnswer || progressed)) {
    result.lastMeaningfulAt = result.updatedAt
  }
  result.archiveAt = changed || finishedAnswer ? undefined : previous.archiveAt
  const due = taskArchiveTime(result)
  if (due === undefined) delete result.archiveAt
  else result.archiveAt = iso(due)
  return result
}

// ── 汇报队列（queueReport / ackReport）──────────────────────────────────────

export function stepsKey(steps: TaskStep[]): string {
  return steps.map((step) => `${step.id}:${step.status}`).join('|')
}

/** 给用户看的进度条文案（≤60）。 */
export function withForUser(task: BotTask, input: { text: string; by: 'organizer' | 'subagent'; agentId?: string; at?: string }): BotTask {
  return {
    ...task,
    forUser: {
      text: line(input.text.replace(/\s+/g, ' '), FOR_USER_MAX, '给用户看的进度'),
      by: input.by,
      stepsKey: stepsKey(task.steps),
      ...(input.agentId ? { agentId: input.agentId } : {}),
      at: isoDate(input.at ?? new Date().toISOString(), '进度时间'),
    },
  }
}

export function queueReport(
  task: BotTask,
  prompt: string,
  at = new Date().toISOString(),
  kind: TaskReportKind,
  files?: string[],
  routineBody?: string,
): { task: BotTask; report: TaskOutboxReport } {
  const report: TaskOutboxReport = {
    kind,
    ...(task.routine ? { routine: { planId: task.routine.planId, runId: task.routine.runId } } : {}),
    id: `rep_${randomUUID().replace(/-/g, '').slice(0, 8)}`,
    prompt: line(prompt, 20000, '汇报内容'),
    ...(task.routine && kind === 'completed' && routineBody ? { routineBody } : {}),
    at: isoDate(at, '汇报时间'),
    ...(files?.length ? { files } : {}),
  }
  const outbox = [...(task.outbox ?? [])]
  if (outbox.length >= OUTBOX_LIMIT) {
    const index = outbox.findIndex((item) => item.kind === 'progress' && !item.files?.length && !item.waitId)
    if (index < 0) fail('待送达汇报已满，请先重试未送达的结果。')
    outbox.splice(index, 1)
  }
  outbox.push(report)
  return { task: { ...task, outbox }, report }
}

export function ackReport(task: BotTask, id: string): BotTask {
  const pending = task.outbox ?? []
  if (!pending.some((item) => item.id === id)) return task
  const rest = pending.filter((item) => item.id !== id)
  const { outbox: _drop, ...base } = task
  return rest.length ? { ...base, outbox: rest } : base
}

// ── 活动描述（activity.ts）─────────────────────────────────────────────────

export function decisionRowId(requestId: string): string {
  return `decision_${requestId}`
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`
}

function runningAgents(task: BotTask): TaskSubagent[] {
  return task.subagents.filter((agent) => agent.status === 'running')
}

function freshForUser(task: BotTask): string | undefined {
  const note = task.forUser
  if (!note || note.stepsKey !== stepsKey(task.steps)) return undefined
  if (note.agentId) {
    if (!task.subagents.some((agent) => agent.id === note.agentId && agent.status === 'running')) return undefined
  } else if (isTerminal(task.status)) {
    return undefined
  }
  return note.text
}

function answeringLine(task: BotTask, agents: TaskSubagent[]): string {
  const inquiryId = agents.find((agent) => agent.inquiryId)?.inquiryId
  const title = task.inquiries?.find((item) => item.id === inquiryId)?.title
  return title ? `正在回答：${clip(title, 28)}` : '正在回答你的追问'
}

export function allStepsSettled(steps: TaskStep[]): boolean {
  return steps.every((step) => step.status === 'done' || step.status === 'failed')
}

/** 任务卡一行摘要（workingSet 的 summary 用）。 */
export function taskSummaryLine(task: BotTask): string {
  const parts = [`${task.id}「${(task.goal || task.title || '需求研究中').replace(/[\s<>]+/g, ' ').slice(0, 40)}」`, `${task.status}`]
  if (task.lane === 'ask') parts.push('问答')
  if (task.wait?.kind === 'intervention') parts.push('待授权，仅可在授权卡操作')
  else if (task.wait?.kind === 'decision') parts.push(`待答 requestId=${task.wait.id}：${task.wait.question}${task.wait.options ? `（${task.wait.options.join(' / ')}）` : ''}`)
  else if (task.status === 'interrupted') parts.push('已中断')
  if (task.status === 'done' || task.status === 'failed') parts.push('追问或修改都用 send_to_task 交回原任务')
  return parts.join(' · ')
}

/**
 * 活动描述（D8/侧栏消费）。返回 `TaskActivity`（phase/line/percent/updatedAt）。
 * 官方返回还带 id/title/stepIndex/steps，D8 只用 phase/line/percent/updatedAt；
 * 这里保留超集字段以便排障。
 */
export interface TaskActivityView extends TaskActivity {
  id: string
  title: string
  percent: number
  stepIndex: number
  steps: number
}

export function describeTaskActivity(task: BotTask, context: { slow?: boolean } = {}): TaskActivityView {
  const steps = task.steps.length
  const percent = task.progress?.percent ?? 0
  const running = runningAgents(task)
  const done = task.steps.filter((step) => step.status === 'done').length
  const working = task.steps.filter((step) => step.status === 'ongoing' && running.some((agent) => agent.stepId === step.id))
  const first = working[0]
  const stepIndex = first ? task.steps.indexOf(first) + 1 : 0
  const base = { id: task.id, title: task.goal || task.title || '新任务', percent, stepIndex, steps, updatedAt: task.updatedAt }
  const say = (phase: TaskActivity['phase'], text: string): TaskActivityView => ({ ...base, phase, line: text })
  if (task.status === 'interrupted') return say('paused', '中断了，等你决定要不要继续')
  if (task.status === 'waiting') return say('waiting', '停下来等你定一件事')
  if (isTerminal(task.status)) {
    if (context.slow) return say('slow', '回答你的追问花的时间有点长，正在确认进展')
    return say('working', freshForUser(task) ?? answeringLine(task, running))
  }
  if (task.brief !== 'ready') return say('intake', task.title ? `正在了解：${clip(task.title, 28)}` : '先弄清你到底要什么')
  if (context.slow && running.length) {
    const named = task.lane === 'ask' ? task.steps[0] : working.length === 1 ? first : undefined
    const focus = named ? clip(named.title === ASK_STEP_TITLE ? '这次查询' : named.title, 16) : working.length === 0 ? '回答你的问题' : '这几项'
    return say('slow', `${focus}花的时间有点长，正在确认进展`)
  }
  const note = freshForUser(task)
  if (note) return say('working', note)
  if (allStepsSettled(task.steps)) return say('finishing', '在收尾核对结果')
  if (task.lane === 'ask') {
    const title = task.steps[0]?.title
    return say('working', !title || title === ASK_STEP_TITLE ? '正在查你问的问题' : `正在查：${clip(title, 28)}`)
  }
  if (working.length === 1 && first) {
    return say('working', steps > 1 ? `第 ${stepIndex}/${steps} 步：${clip(first.title, 24)}` : `正在处理：${clip(first.title, 28)}`)
  }
  if (working.length === 2) {
    const [left, right] = working.map((item) => clip(item.title, 12))
    return say('working', `正在${left}、${right} · 已完成 ${done}/${steps}`)
  }
  if (working.length > 2) return say('working', `正在同时推进 ${working.length} 项 · 已完成 ${done}/${steps}`)
  if (running.some((agent) => agent.inquiryId)) return say('working', answeringLine(task, running))
  return say('planning', '准备下一步')
}

// ── 其它被 store/working-set 复用的 id/常量 ─────────────────────────────────
// 任务板（board.ts）已按官方完整移植到 ./bot-board.ts。

export function randomAgentId(): string {
  return `sub_${randomUUID().replace(/-/g, '').slice(0, 8)}`
}

export const MODEL_ROUTE_FILE = 'model-route.json'
export const EVENT_TEXT_LIMIT = 800
export const INTAKE_STEP: TaskStep = { id: 'step_0', title: '读对话，弄清要做什么', status: 'todo', dependsOn: [] }

/** 汇报重试到期时刻（ms；Infinity = 不再自动重试）。 */
export function reportRetryAt(report: TaskOutboxReport): number {
  if ((report.attempts ?? 0) >= REPORT_MAX_ATTEMPTS) return Infinity
  return Date.parse(report.nextAttemptAt ?? report.at)
}

/** 计划完成度百分比（官方 task.ts L21154-21158）。 */
export function progressFromSteps(steps: TaskStep[]): number {
  if (steps.length === 0) return 0
  const score = steps.reduce((sum, step) => sum + (step.status === 'done' ? 1 : step.status === 'ongoing' ? 0.5 : 0), 0)
  return Math.round((score / steps.length) * 100)
}

/** 正式交付判定（官方 task.ts L20798-20802）：第二个干活的执行者，或预计超过 PLAN_REPORT_MINUTES 分钟。 */
export function planReportReason(input: { workers: number; minutesLeft?: number }): string | undefined {
  if (input.workers >= 1) return '这会是第二个干活的执行者'
  if (input.minutesLeft !== undefined && input.minutesLeft > PLAN_REPORT_MINUTES) return `预计还要 ${Math.round(input.minutesLeft)} 分钟`
  return undefined
}
