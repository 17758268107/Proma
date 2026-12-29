/**
 * Bot 任务板（官方 packages/bot-core/src/board.ts 逐字移植，bundle L21501-L21716）
 *
 * 条目是扁平对象 `{ kind, at, by, ...payload }`；任务板文件按行 NDJSON 追加。
 * 提供给 Main / 执行者的渲染文案与官方一致。
 */
import { formatAgo, formatClock, formatDuration, formatNow } from './bot-clock'
import { progressFromSteps } from './task-core'
import type { StepStatus } from '../../../types/bot/task'

export const BOARD_LIMITS = Object.freeze({
  findings: 40,
  decisions: 20,
  blockers: 10,
  text: 800,
  note: 400,
  renderedMain: 1600,
  renderedAgent: 4000,
})

export const STEP_STATUS: readonly StepStatus[] = ['todo', 'ongoing', 'done', 'failed']

export const STATUS_MARK: Record<StepStatus, string> = { todo: '·', ongoing: '▸', done: '✓', failed: '✗' }

function fail(message: string): never {
  throw new Error(message)
}

function record(value: unknown): value is Record<string, any> {
  if (!value || typeof value !== 'object') return false
  const proto = Object.getPrototypeOf(value)
  return proto === null || proto === Object.prototype
}

function text(value: unknown, max: number, label: string): string {
  const line = typeof value === 'string' ? value.trim() : ''
  if (!line || line.length > max) fail(`${label}须为 1–${max} 个字符。`)
  return line
}

function iso(value: unknown): string {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) fail('时间戳无效。')
  return value
}

export interface BoardStep {
  id: string
  title: string
  status: StepStatus
  dependsOn: string[]
}

export interface BoardPlanEntry {
  kind: 'plan'
  at: string
  by: string
  steps: BoardStep[]
}

export interface BoardMemberEntry {
  kind: 'member'
  at: string
  by: string
  agentId: string
  label: string
  status: string
  stepId: string
}

export interface BoardFindingEntry {
  kind: 'finding'
  at: string
  by: string
  agentId: string
  text: string
}

export interface BoardBlockerEntry {
  kind: 'blocker'
  at: string
  by: string
  agentId: string
  text: string
  resolved?: true
}

export interface BoardDecisionEntry {
  kind: 'decision'
  at: string
  by: string
  text: string
}

export interface BoardProgressEntry {
  kind: 'progress'
  at: string
  by: string
  percent: number
  note: string
}

export interface BoardDoneEntry {
  kind: 'done'
  at: string
  by: string
  agentId: string
  result: string
}

export type BoardEntry =
  | BoardPlanEntry
  | BoardMemberEntry
  | BoardFindingEntry
  | BoardBlockerEntry
  | BoardDecisionEntry
  | BoardProgressEntry
  | BoardDoneEntry

export interface BoardView {
  plan: BoardStep[]
  members: Array<{ agentId: string; label: string; status: string; stepId: string }>
  findings: Array<{ agentId: string; text: string; at: string }>
  blockers: Array<{ agentId: string; text: string; at: string }>
  decisions: Array<{ text: string; at: string }>
  progress?: { percent: number; note: string; at: string }
}

export interface BoardClock {
  now: Date
  timeZone: string
  task?: { createdAt: string; deadline?: string; expectedDoneAt?: string }
}

function parsePlanSteps(raw: unknown): BoardStep[] {
  if (!Array.isArray(raw) || raw.length === 0) fail('计划至少需要一个步骤。')
  return raw.map((item, index) => {
    if (!record(item)) fail('计划步骤格式无效。')
    const id = typeof item.id === 'string' && /^step_\d+$/.test(item.id) ? item.id : `step_${index}`
    const title = text(item.title, 200, '步骤标题')
    const status = STEP_STATUS.includes(item.status) ? (item.status as StepStatus) : fail('步骤状态无效。')
    const depends = Array.isArray(item.dependsOn) ? item.dependsOn.filter((dep) => typeof dep === 'string') : []
    return { id, title, status, dependsOn: depends }
  })
}

export function parseBoard(textValue: string): BoardEntry[] {
  const entries: BoardEntry[] = []
  for (const raw of textValue.split('\n')) {
    if (!raw.trim()) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      fail('任务板有一行不是合法 JSON。')
    }
    entries.push(parseEntry(parsed))
  }
  return entries
}

export function parseEntry(raw: unknown): BoardEntry {
  if (!record(raw)) fail('任务板条目格式无效。')
  const at = iso(raw.at)
  const by = text(raw.by, 120, '写入者')
  switch (raw.kind) {
    case 'plan':
      return { kind: 'plan', at, by, steps: parsePlanSteps(raw.steps) }
    case 'member':
      return {
        kind: 'member',
        at,
        by,
        agentId: text(raw.agentId, 40, '执行者 ID'),
        label: text(raw.label, 80, '执行者名称'),
        status: text(raw.status, 20, '执行者状态'),
        stepId: text(raw.stepId, 40, '步骤 ID'),
      }
    case 'finding':
      return { kind: 'finding', at, by, agentId: text(raw.agentId, 40, '执行者 ID'), text: text(raw.text, BOARD_LIMITS.text, '发现') }
    case 'blocker':
      return {
        kind: 'blocker',
        at,
        by,
        agentId: text(raw.agentId, 40, '执行者 ID'),
        text: text(raw.text, BOARD_LIMITS.text, '阻塞'),
        ...(raw.resolved === true ? { resolved: true as const } : {}),
      }
    case 'decision':
      return { kind: 'decision', at, by, text: text(raw.text, BOARD_LIMITS.text, '决定') }
    case 'progress': {
      const percent = raw.percent
      if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0 || percent > 100) fail('进度百分比无效。')
      return { kind: 'progress', at, by, percent: Math.round(percent), note: text(raw.note, BOARD_LIMITS.note, '进度说明') }
    }
    case 'done':
      return { kind: 'done', at, by, agentId: text(raw.agentId, 40, '执行者 ID'), result: text(raw.result, 8000, '执行结果') }
    default:
      return fail('任务板条目类型无效。')
  }
}

export function appendEntry(entry: BoardEntry): string {
  parseEntry(entry)
  return JSON.stringify(entry) + '\n'
}

type EntryPayload<K extends BoardEntry['kind']> = Omit<Extract<BoardEntry, { kind: K }>, 'kind' | 'at' | 'by'>

export function makeEntry<K extends BoardEntry['kind']>(
  kind: K,
  by: string,
  payload: EntryPayload<K>,
  at = new Date().toISOString(),
): Extract<BoardEntry, { kind: K }> {
  return { kind, at, by, ...payload } as Extract<BoardEntry, { kind: K }>
}

export function foldBoard(entries: BoardEntry[]): BoardView {
  let plan: BoardStep[] = []
  let progress: BoardView['progress']
  const members = new Map<string, BoardView['members'][number]>()
  const blockers = new Map<string, BoardView['blockers'][number]>()
  const findings: BoardView['findings'] = []
  const decisions: BoardView['decisions'] = []
  for (const entry of entries) {
    switch (entry.kind) {
      case 'plan':
        plan = entry.steps.map((step) => ({ ...step, dependsOn: [...step.dependsOn] }))
        break
      case 'member':
        members.set(entry.agentId, { agentId: entry.agentId, label: entry.label, status: entry.status, stepId: entry.stepId })
        break
      case 'finding':
        findings.push({ agentId: entry.agentId, text: entry.text, at: entry.at })
        break
      case 'blocker':
        if (entry.resolved) blockers.delete(entry.agentId)
        else blockers.set(entry.agentId, { agentId: entry.agentId, text: entry.text, at: entry.at })
        break
      case 'decision':
        decisions.push({ text: entry.text, at: entry.at })
        break
      case 'progress':
        progress = { percent: entry.percent, note: entry.note, at: entry.at }
        break
      default:
        break
    }
  }
  return {
    plan,
    members: [...members.values()],
    findings: findings.slice(-BOARD_LIMITS.findings),
    blockers: [...blockers.values()].slice(-BOARD_LIMITS.blockers),
    decisions: decisions.slice(-BOARD_LIMITS.decisions),
    ...(progress ? { progress } : {}),
  }
}

export function viewProgress(view: BoardView): { percent: number; note: string; at: string } {
  return view.progress ?? { percent: progressFromSteps(view.plan), note: '', at: '' }
}

function clip(textValue: string, max: number): string {
  const flat = textValue.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : flat.slice(0, max - 1) + '…'
}

export function renderTaskClock(clock: BoardClock): string {
  const { now, task, timeZone } = clock
  const parts = [`现在 ${formatNow(now, timeZone)}`]
  if (task) {
    const created = Date.parse(task.createdAt)
    if (!Number.isNaN(created)) parts.push(`创建于 ${formatClock(new Date(created), now, timeZone)}，已用 ${formatDuration(now.getTime() - created)}`)
    const relative = (isoValue: string, label: string): void => {
      const at = Date.parse(isoValue)
      if (Number.isNaN(at)) return
      const left = at - now.getTime()
      parts.push(`${label} ${formatClock(new Date(at), now, timeZone)}（${left >= 0 ? `还有 ${formatDuration(left)}` : `已超出 ${formatDuration(left)}`}）`)
    }
    if (task.expectedDoneAt) relative(task.expectedDoneAt, '预计完成')
    else parts.push('预计完成：未估')
    if (task.deadline) relative(task.deadline, '用户截止')
  }
  return parts.join(' · ')
}

function ago(at: string, clock?: BoardClock): string {
  if (!clock) return ''
  const textValue = formatAgo(at, clock.now)
  return textValue ? `（${textValue}）` : ''
}

export function renderBoardForMain(view: BoardView, opts: { goal?: string; clock?: BoardClock } = {}): string {
  const progress = viewProgress(view)
  const lines: string[] = []
  if (opts.goal) lines.push(`目标：${clip(opts.goal, 120)}`)
  if (opts.clock) lines.push(`时间：${renderTaskClock(opts.clock)}`)
  lines.push(`进度：${progress.percent}%${progress.note ? ` · ${clip(progress.note, 120)}` : ''}${progress.at ? ago(progress.at, opts.clock) : ''}`)
  if (view.plan.length) {
    lines.push('计划：')
    for (const step of view.plan) lines.push(`  ${STATUS_MARK[step.status] ?? '·'} ${clip(step.title, 60)}`)
  }
  const running = view.members.filter((member) => member.status === 'running')
  if (running.length) lines.push(`在跑：${running.map((member) => clip(member.label, 30)).join('、')}`)
  if (view.blockers.length) {
    lines.push('卡住：')
    for (const blocker of view.blockers) lines.push(`  ${clip(blocker.text, 120)}${ago(blocker.at, opts.clock)}`)
  }
  const latest = view.decisions.at(-1)
  if (latest) lines.push(`最近决定：${clip(latest.text, 120)}${ago(latest.at, opts.clock)}`)
  const textValue = lines.join('\n')
  return textValue.length <= BOARD_LIMITS.renderedMain ? textValue : textValue.slice(0, BOARD_LIMITS.renderedMain - 1) + '…'
}

export function renderBoardForAgent(view: BoardView, opts: { excludeAgent?: string; clock?: BoardClock } = {}): string {
  const progress = viewProgress(view)
  const { clock } = opts
  const lines: string[] = []
  if (clock) lines.push(`[time] ${renderTaskClock(clock)}`)
  lines.push('[plan]')
  for (const step of view.plan)
    lines.push(`  ${step.id}  ${STATUS_MARK[step.status] ?? '·'} ${clip(step.title, 80)}${step.dependsOn.length ? `  (depends on: ${step.dependsOn.join(', ')})` : ''}`)
  lines.push('[members]')
  for (const member of view.members) lines.push(`  ${member.agentId}  ${member.status}  ${clip(member.label, 60)}`)
  if (view.findings.length) {
    lines.push('[findings]')
    for (const finding of view.findings) {
      if (finding.agentId === opts.excludeAgent) continue
      lines.push(`  ${finding.agentId}: ${clip(finding.text, 160)}${ago(finding.at, clock)}`)
    }
  }
  if (view.blockers.length) {
    lines.push('[blockers]')
    for (const blocker of view.blockers) lines.push(`  ${blocker.agentId}: ${clip(blocker.text, 160)}${ago(blocker.at, clock)}`)
  }
  if (view.decisions.length) {
    lines.push('[decisions]')
    for (const decision of view.decisions.slice(-5)) lines.push(`  ${clip(decision.text, 160)}${ago(decision.at, clock)}`)
  }
  lines.push(`[progress] ${progress.percent}%${progress.note ? `  ${clip(progress.note, 160)}` : ''}${progress.at ? ago(progress.at, clock) : ''}`)
  const textValue = lines.join('\n')
  return textValue.length <= BOARD_LIMITS.renderedAgent ? textValue : textValue.slice(0, BOARD_LIMITS.renderedAgent - 1) + '…'
}
