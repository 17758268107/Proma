/**
 * 后台任务登记表服务测试。
 *
 * 重点锁两件事：
 * 1. 没有任何登记任务时，所有旁路（输出、退出）都是 no-op，判定恒为「无活」，
 *    保证终端既有链路行为不变；
 * 2. 有 running 任务时，输出会被复制、Ctrl+C 会真的写 PTY、回收保护信号为 true。
 */
import { describe, expect, test } from 'bun:test'
import {
  clearAllBackgroundTasks,
  clearBackgroundTasksForSession,
  getBackgroundTaskOutput,
  hasActiveTerminalWork,
  interruptBackgroundTask,
  listBackgroundTasks,
  observeBackgroundTaskExit,
  observeBackgroundTaskOutput,
  setBackgroundTasksListener,
  setTerminalCommandPort,
  startBackgroundTask,
} from './background-task-service'

function useFakePort(): { writes: Array<{ terminalId: string; data: string }>; alive: Set<string> } {
  const writes: Array<{ terminalId: string; data: string }> = []
  const alive = new Set<string>(['terminal-1'])
  setTerminalCommandPort({
    isAlive: (terminalId) => alive.has(terminalId),
    write: (terminalId, data) => {
      if (!alive.has(terminalId)) return false
      writes.push({ terminalId, data })
      return true
    },
  })
  return { writes, alive }
}

describe('后台任务登记表', () => {
  test('Given 没有登记任务 When 旁路输出/退出/判定 Then 全部 no-op 且判定为无活', () => {
    clearAllBackgroundTasks()
    setBackgroundTasksListener(null)
    setTerminalCommandPort(null)
    observeBackgroundTaskOutput({ terminalId: 'terminal-none', sequence: 1, data: '任意输出\n' })
    observeBackgroundTaskExit({ terminalId: 'terminal-none', exitCode: 0 })
    expect(listBackgroundTasks()).toEqual([])
    expect(hasActiveTerminalWork('terminal-none', Date.now())).toBe(false)
  })

  test('Given Agent 写入命令 When 登记 Then 列表出现 running 任务且占用终端', () => {
    clearAllBackgroundTasks()
    useFakePort()
    const task = startBackgroundTask({
      sessionId: 'session-1',
      terminalId: 'terminal-1',
      command: 'bun run dev',
      cwd: 'D:\\repo',
    })
    const [summary] = listBackgroundTasks('session-1')
    expect(summary?.id).toBe(task.id)
    expect(summary?.status).toBe('running')
    expect(summary?.command).toBe('bun run dev')
    expect(hasActiveTerminalWork('terminal-1', Date.now())).toBe(true)
  })

  test('Given 已有 running 任务 When 同一终端写入新命令 Then 上一条让位给新命令', () => {
    clearAllBackgroundTasks()
    useFakePort()
    const first = startBackgroundTask({ sessionId: 'session-1', terminalId: 'terminal-1', command: 'npm run build', cwd: 'D:\\repo' })
    observeBackgroundTaskOutput({ terminalId: 'terminal-1', sequence: 1, data: 'built ok\n' })
    const second = startBackgroundTask({ sessionId: 'session-1', terminalId: 'terminal-1', command: 'bun test', cwd: 'D:\\repo' })
    const summaries = listBackgroundTasks('session-1')
    expect(summaries.find((item) => item.id === first.id)?.status).toBe('exited')
    expect(summaries.find((item) => item.id === second.id)?.status).toBe('running')
    expect(getBackgroundTaskOutput(first.id)?.output).toBe('built ok')
  })

  test('Given 输出超过尾部上限 When 持续刷屏 Then 只留最后若干行并标记截断', () => {
    clearAllBackgroundTasks()
    useFakePort()
    const task = startBackgroundTask({ sessionId: 'session-1', terminalId: 'terminal-1', command: 'yes', cwd: 'D:\\repo' })
    observeBackgroundTaskOutput({ terminalId: 'terminal-1', sequence: 1, data: '行内容\n'.repeat(500) })
    const output = getBackgroundTaskOutput(task.id)
    expect(output?.truncated).toBe(true)
    expect(output?.output.split('\n').length).toBeLessThanOrEqual(400)
    expect(output?.output).toContain('行内容')
  })

  test('Given running 任务 When 终端退出 Then 任务结束并带上 PTY 退出码', () => {
    clearAllBackgroundTasks()
    useFakePort()
    const task = startBackgroundTask({ sessionId: 'session-1', terminalId: 'terminal-1', command: 'ls', cwd: 'D:\\repo' })
    observeBackgroundTaskExit({ terminalId: 'terminal-1', exitCode: 3 })
    expect(listBackgroundTasks('session-1')[0]?.status).toBe('exited')
    expect(listBackgroundTasks('session-1')[0]?.exitCode).toBe(3)
    expect(hasActiveTerminalWork('terminal-1', Date.now())).toBe(false)
  })

  test('Given running 任务 When 终止 Then 向 PTY 写 Ctrl+C 并标记 killed', () => {
    clearAllBackgroundTasks()
    const port = useFakePort()
    const task = startBackgroundTask({ sessionId: 'session-1', terminalId: 'terminal-1', command: 'sleep 999', cwd: 'D:\\repo' })
    const outcome = interruptBackgroundTask({ sessionId: 'session-1', taskId: task.id })
    expect(outcome.ok).toBe(true)
    expect(port.writes).toEqual([{ terminalId: 'terminal-1', data: '\u0003' }])
    expect(listBackgroundTasks('session-1')[0]?.status).toBe('killed')
    // 已终止的任务再点一次不应重复下发，也不报错。
    expect(interruptBackgroundTask({ sessionId: 'session-1', taskId: task.id }).ok).toBe(true)
    expect(port.writes).toHaveLength(1)
  })

  test('Given 任务不存在或跨会话 When 终止 Then 返回可读失败而不是静默成功', () => {
    clearAllBackgroundTasks()
    useFakePort()
    const task = startBackgroundTask({ sessionId: 'session-1', terminalId: 'terminal-1', command: 'ls', cwd: 'D:\\repo' })
    expect(interruptBackgroundTask({ sessionId: 'session-1', taskId: 'bgt-missing' }).message).toContain('不存在')
    expect(interruptBackgroundTask({ sessionId: 'session-2', taskId: task.id }).message).toContain('不存在')
    expect(getBackgroundTaskOutput('bgt-missing')).toBeNull()
  })

  test('Given 会话关闭 When 清理 Then 该会话任务与内存一并释放', () => {
    clearAllBackgroundTasks()
    useFakePort()
    startBackgroundTask({ sessionId: 'session-1', terminalId: 'terminal-1', command: 'ls', cwd: 'D:\\repo' })
    startBackgroundTask({ sessionId: 'session-2', terminalId: 'terminal-1', command: 'ls', cwd: 'D:\\repo' })
    clearBackgroundTasksForSession('session-1')
    const rest = listBackgroundTasks()
    expect(rest).toHaveLength(1)
    expect(rest[0]?.sessionId).toBe('session-2')
    clearAllBackgroundTasks()
    expect(listBackgroundTasks()).toEqual([])
  })
})
