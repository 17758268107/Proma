import { describe, expect, test } from 'bun:test'
import {
  AGENT_TASK_BUSY_MS,
  OUTPUT_TAIL_MAX_BYTES,
  OUTPUT_TAIL_MAX_LINES,
  appendOutputTail,
  canTransitionBackgroundTask,
  hasActiveBackgroundTask,
  isBackgroundTaskActive,
  stripAnsiControls,
  transitionBackgroundTask,
  trimBackgroundTaskHistory,
  trimOutputTail,
  type BackgroundTaskRecord,
} from './background-task-model'

function makeTask(overrides: Partial<BackgroundTaskRecord> = {}): BackgroundTaskRecord {
  return {
    id: 'bgt-1',
    sessionId: 'session-1',
    terminalId: 'terminal-1',
    command: 'bun run dev',
    cwd: 'D:\\repo',
    startedAt: 1_000,
    status: 'running',
    lastOutputAt: 1_000,
    updatedAt: 1_000,
    outputTail: [],
    droppedOutputLines: 0,
    ...overrides,
  }
}

describe('background-task-model 输出环形缓冲', () => {
  test('Given 空缓冲 When 追加不带换行的分片 Then 后续分片续写同一行', () => {
    const first = appendOutputTail([], '编译开')
    const second = appendOutputTail(first.lines, '始了')
    expect(second.lines).toEqual(['编译开始了'])
    expect(second.dropped).toBe(0)
  })

  test('Given 已有整行 When 追加多行分片 Then 按终端语义切分且保留换行边界', () => {
    const first = appendOutputTail([], '第一行\n')
    const second = appendOutputTail(first.lines, '进度 10%\r进度 50%\r\n完成')
    expect(second.lines).toEqual(['第一行', '进度 10%', '进度 50%', '完成'])
  })

  test('Given 超过行数上限 When 继续追加 Then 只保留最后 400 行并报告裁掉的行数', () => {
    const chunk = Array.from({ length: OUTPUT_TAIL_MAX_LINES + 25 }, (_, index) => `line-${index}`).join('\n')
    const result = appendOutputTail([], chunk)
    expect(result.lines).toHaveLength(OUTPUT_TAIL_MAX_LINES)
    expect(result.lines[result.lines.length - 1]).toBe(`line-${OUTPUT_TAIL_MAX_LINES + 24}`)
    expect(result.dropped).toBeGreaterThan(0)
  })

  test('Given 单行体量远超字节上限 When 追加 Then 至少保留一行而不是裁空', () => {
    const result = appendOutputTail([], 'x'.repeat(OUTPUT_TAIL_MAX_BYTES + 10), { maxBytes: 128 })
    expect(result.lines).toHaveLength(1)
    expect(result.dropped).toBe(0)
  })

  test('Given 大量短行累积到字节上限 When 裁剪 Then 按 UTF-8 字节裁掉前部并保留尾部', () => {
    const lines = Array.from({ length: 40 }, (_, index) => `${'漢字'.repeat(20)}-${index}`)
    const result = trimOutputTail(lines, { maxLines: 400, maxBytes: 200 })
    expect(result.lines[result.lines.length - 1]).toBe(lines[39])
    expect(result.lines.length).toBeLessThan(lines.length)
    expect(result.dropped).toBe(lines.length - result.lines.length)
  })

  test('Given 含 ANSI 序列的输出 When 剥离 Then 只剩可见文本', () => {
    expect(stripAnsiControls('\u001B[31m失败\u001B[0m \u001B]0;标题\u0007')).toBe('失败 ')
  })
})

describe('background-task-model 状态迁移', () => {
  test('Given running When 迁移到 exited/killed Then 允许并写入退出码与时间', () => {
    const exited = transitionBackgroundTask(makeTask(), 'exited', 5_000, 1)
    expect(exited?.status).toBe('exited')
    expect(exited?.exitCode).toBe(1)
    expect(exited?.updatedAt).toBe(5_000)
    expect(transitionBackgroundTask(makeTask(), 'killed', 5_000)?.status).toBe('killed')
  })

  test('Given 终态任务 When 再次迁移 Then 返回 null 且不改动状态', () => {
    const exited = transitionBackgroundTask(makeTask(), 'exited', 5_000)!
    expect(transitionBackgroundTask(exited, 'running', 6_000)).toBeNull()
    expect(transitionBackgroundTask(exited, 'killed', 6_000)).toBeNull()
    expect(canTransitionBackgroundTask('killed', 'exited')).toBe(false)
  })

  test('Given 未提供退出码 When 迁移 Then 不伪造 exitCode', () => {
    expect(transitionBackgroundTask(makeTask(), 'exited', 5_000)?.exitCode).toBeUndefined()
  })
})

describe('background-task-model 终端占用判定', () => {
  test('Given running 且刚有输出 When 判定 Then 仍占用终端', () => {
    const task = makeTask({ startedAt: 1_000, lastOutputAt: 1_900 })
    expect(isBackgroundTaskActive(task, 2_000)).toBe(true)
  })

  test('Given running 但静默超过活跃窗口 When 判定 Then 不再占用终端', () => {
    const task = makeTask({ startedAt: 1_000, lastOutputAt: 1_000 })
    expect(isBackgroundTaskActive(task, 1_000 + AGENT_TASK_BUSY_MS)).toBe(false)
  })

  test('Given 已结束任务即使刚刚还在输出 When 判定 Then 不占用终端', () => {
    const task = makeTask({ status: 'killed', lastOutputAt: 1_999 })
    expect(isBackgroundTaskActive(task, 2_000)).toBe(false)
  })

  test('Given 一组任务 When 判定存在活跃任务 Then 只看 running 且活跃的那条', () => {
    const tasks = [
      makeTask({ id: 'bgt-old', status: 'exited', lastOutputAt: 2_400 }),
      makeTask({ id: 'bgt-idle', startedAt: 200, lastOutputAt: 200 }),
    ]
    expect(hasActiveBackgroundTask(tasks, 2_600)).toBe(false)
    expect(hasActiveBackgroundTask([...tasks, makeTask({ id: 'bgt-live', startedAt: 200, lastOutputAt: 2_550 })], 2_600)).toBe(true)
  })

  test('Given 单终端历史超过保留上限 When 裁剪 Then 只留最新若干条且保持创建顺序', () => {
    const tasks = Array.from({ length: 14 }, (_, index) => makeTask({ id: `bgt-${index}`, terminalId: 'terminal-1' }))
    const kept = trimBackgroundTaskHistory(tasks, { perTerminal: 10, perSession: 30 })
    expect(kept).toHaveLength(10)
    expect(kept[0]?.id).toBe('bgt-4')
    expect(kept[kept.length - 1]?.id).toBe('bgt-13')
  })

  test('Given 会话内任务总量超过保留上限 When 裁剪 Then 截断最旧部分', () => {
    const tasks = Array.from({ length: 24 }, (_, index) => makeTask({ id: `bgt-${index}`, terminalId: `terminal-${index % 6}` }))
    const kept = trimBackgroundTaskHistory(tasks, { perTerminal: 10, perSession: 12 })
    expect(kept).toHaveLength(12)
    expect(kept[0]?.id).toBe('bgt-12')
  })
})
