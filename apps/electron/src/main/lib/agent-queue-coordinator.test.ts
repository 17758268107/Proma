import { describe, expect, test } from 'bun:test'
import type { WebContents } from 'electron'
import type { AgentDeferredQueueMessageInput, AgentQueuedMessageStatus } from '@proma/shared'
import { AgentQueueCoordinator } from './agent-queue-coordinator'

const SESSION_ID = 'session-1'

function makeInput(sessionId: string, messageId: string): AgentDeferredQueueMessageInput {
  return {
    sessionId,
    channelId: 'channel-1',
    userMessage: `正文 ${messageId}`,
    rawUserMessage: `原文 ${messageId}`,
    queueMessageId: messageId,
  }
}

interface Harness {
  coordinator: AgentQueueCoordinator
  active: Set<string>
  startedRuns: AgentDeferredQueueMessageInput[]
  statuses: AgentQueuedMessageStatus[]
  setWebContentsAvailable: (available: boolean) => void
}

/** 构造一个可控的队列协调器：活跃集合、webContents 可用性与派发记录都可断言。 */
function makeHarness(initialActive = false): Harness {
  const active = new Set<string>(initialActive ? [SESSION_ID] : [])
  const startedRuns: AgentDeferredQueueMessageInput[] = []
  const statuses: AgentQueuedMessageStatus[] = []
  let webContentsAvailable = true
  let generation = 0

  const coordinator = new AgentQueueCoordinator({
    isActive: (sessionId) => active.has(sessionId),
    getWebContents: () =>
      webContentsAvailable ? ({ isDestroyed: () => false } as unknown as WebContents) : null,
    startRun: async (input) => {
      startedRuns.push(input)
    },
    sendStatus: (_webContents, status) => {
      statuses.push(status)
    },
    reserveRunGeneration: () => ++generation,
  })

  return {
    coordinator,
    active,
    startedRuns,
    statuses,
    setWebContentsAvailable: (available) => { webContentsAvailable = available },
  }
}

/** 冲刷任务队列：startRun 通过 Promise.resolve().then 延迟一个微任务后才被调用。 */
async function flushDispatch(): Promise<void> {
  await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
}

describe('Agent 队列协调器', () => {
  test('Given 会话正在运行 When 入队 Then 消息留在队列且不启动新 run', () => {
    const { coordinator, startedRuns } = makeHarness(true)

    const disposition = coordinator.enqueue(makeInput(SESSION_ID, 'msg-a'))

    expect(disposition).toBe('queued')
    expect(coordinator.snapshot(SESSION_ID)).toHaveLength(1)
    expect(startedRuns).toHaveLength(0)
  })

  test('Given 会话空闲 When 入队 Then 立即派发并启动 run', async () => {
    const { coordinator, startedRuns, statuses } = makeHarness(false)

    const disposition = coordinator.enqueue(makeInput(SESSION_ID, 'msg-b'))
    await flushDispatch()

    expect(disposition).toBe('started')
    expect(startedRuns).toHaveLength(1)
    expect(startedRuns[0]?.queueMessageId).toBe('msg-b')
    expect(statuses[0]?.status).toBe('started')
    expect(coordinator.snapshot(SESSION_ID)).toHaveLength(0)
  })

  test('Given 同一消息重复入队 When 仍在队列中 Then 不产生第二条', () => {
    const { coordinator } = makeHarness(true)

    coordinator.enqueue(makeInput(SESSION_ID, 'msg-c'))
    const second = coordinator.enqueue(makeInput(SESSION_ID, 'msg-c'))

    expect(second).toBe('queued')
    expect(coordinator.snapshot(SESSION_ID)).toHaveLength(1)
  })

  test('Given 消息已派发 When run 未消费该消息即结束 Then 消息退回队列并投影给 renderer', () => {
    const { coordinator, active, statuses } = makeHarness(false)
    coordinator.enqueue(makeInput(SESSION_ID, 'msg-c'))
    expect(coordinator.snapshot(SESSION_ID)).toHaveLength(0)

    // 保持会话活跃，阻止退回后立即再次派发，便于观察队列内容
    active.add(SESSION_ID)
    coordinator.onRunComplete(SESSION_ID, 'msg-c', false, false, false)

    const snapshot = coordinator.snapshot(SESSION_ID)
    expect(snapshot).toHaveLength(1)
    expect(snapshot[0]?.input.queueMessageId).toBe('msg-c')
    expect(snapshot[0]?.input.userMessage).toBe('正文 msg-c')
    expect(statuses.some((item) => item.status === 'returned' && item.messageId === 'msg-c')).toBe(true)
  })

  test('Given 消息已被消费 When run 正常结束 Then 队列中不再保留该消息', () => {
    const { coordinator, active } = makeHarness(false)
    coordinator.enqueue(makeInput(SESSION_ID, 'msg-d'))

    active.add(SESSION_ID)
    coordinator.onRunComplete(SESSION_ID, 'msg-d', false, false, true)

    expect(coordinator.snapshot(SESSION_ID)).toHaveLength(0)
  })

  test('Given 消息反复未被消费 When 超过退回上限 Then 停止自动重试', () => {
    const { coordinator, active } = makeHarness(true)
    coordinator.enqueue(makeInput(SESSION_ID, 'msg-e'))

    active.delete(SESSION_ID)
    coordinator.onTargetAvailable(SESSION_ID)
    expect(coordinator.snapshot(SESSION_ID)).toHaveLength(0)

    for (let attempt = 1; attempt <= 3; attempt++) {
      active.add(SESSION_ID)
      coordinator.onRunComplete(SESSION_ID, 'msg-e', false, false, false)
      expect(coordinator.snapshot(SESSION_ID)).toHaveLength(1)
      active.delete(SESSION_ID)
      coordinator.onTargetAvailable(SESSION_ID)
      expect(coordinator.snapshot(SESSION_ID)).toHaveLength(0)
    }

    active.add(SESSION_ID)
    coordinator.onRunComplete(SESSION_ID, 'msg-e', false, false, false)
    expect(coordinator.snapshot(SESSION_ID)).toHaveLength(0)
  })

  test('Given 用户主动停止 When run 未消费消息即结束 Then 消息退回队列且不自动重发', async () => {
    const { coordinator, active, startedRuns } = makeHarness(false)
    coordinator.enqueue(makeInput(SESSION_ID, 'msg-f'))

    // 真实流程：run 内部先触发 onComplete，startRun 的 Promise 之后才 resolve
    active.add(SESSION_ID)
    coordinator.onRunComplete(SESSION_ID, 'msg-f', false, true, false)
    await flushDispatch()

    expect(coordinator.snapshot(SESSION_ID)).toHaveLength(1)
    expect(startedRuns).toHaveLength(1)
  })

  test('Given webContents 不可用 When 派发 Then 消息保留在队列等待唤醒', async () => {
    const { coordinator, startedRuns, setWebContentsAvailable } = makeHarness(false)
    setWebContentsAvailable(false)

    const disposition = coordinator.enqueue(makeInput(SESSION_ID, 'msg-g'))
    await flushDispatch()

    expect(disposition).toBe('queued')
    expect(coordinator.snapshot(SESSION_ID)).toHaveLength(1)
    expect(startedRuns).toHaveLength(0)

    setWebContentsAvailable(true)
    coordinator.onTargetAvailable(SESSION_ID)
    await flushDispatch()
    expect(startedRuns).toHaveLength(1)
    expect(coordinator.snapshot(SESSION_ID)).toHaveLength(0)
  })

  test('Given 队列中有两条消息 When 取消第一条 Then 第二条顺序不变', () => {
    const { coordinator } = makeHarness(true)
    coordinator.enqueue(makeInput(SESSION_ID, 'msg-h'))
    coordinator.enqueue(makeInput(SESSION_ID, 'msg-i'))

    const cancelled = coordinator.cancel({ sessionId: SESSION_ID, messageId: 'msg-h' })

    expect(cancelled).toBe(true)
    expect(coordinator.snapshot(SESSION_ID).map((entry) => entry.input.queueMessageId)).toEqual(['msg-i'])
  })

  test('Given 会话被删除 When clear Then 队列与派发状态全部清空', () => {
    const { coordinator } = makeHarness(true)
    coordinator.enqueue(makeInput(SESSION_ID, 'msg-j'))
    expect(coordinator.hasPending(SESSION_ID)).toBe(true)

    coordinator.clear(SESSION_ID)

    expect(coordinator.hasPending(SESSION_ID)).toBe(false)
    expect(coordinator.snapshot(SESSION_ID)).toHaveLength(0)
    expect(coordinator.isDispatching(SESSION_ID)).toBe(false)
  })
})
