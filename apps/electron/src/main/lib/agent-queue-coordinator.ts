import type { WebContents } from 'electron'
import type {
  AgentDeferredQueueMessageInput,
  AgentMoveQueuedMessageInput,
  AgentQueuedMessageSnapshot,
  AgentQueuedMessageControlInput,
  AgentQueuedMessageStatus,
} from '@proma/shared'

type DispatchedQueueRunInput = AgentDeferredQueueMessageInput & { runGeneration: number }

/** 单条消息最多自动退回次数，超过后停止重试，避免持续失败的 run 造成派发死循环。 */
const MAX_REQUEUE_ATTEMPTS = 3

interface QueueEntry {
  input: AgentDeferredQueueMessageInput
  queuedAt: number
}

export interface AgentQueueCoordinatorOptions {
  isActive: (sessionId: string) => boolean
  getWebContents: (sessionId: string) => WebContents | null
  startRun: (input: DispatchedQueueRunInput, webContents: WebContents) => Promise<void>
  /** 向 renderer 投影队列状态变化（started / returned）。 */
  sendStatus: (webContents: WebContents, status: AgentQueuedMessageStatus) => void
  /** 运行身份由生命周期所有者分配，队列只负责调度。 */
  reserveRunGeneration: (sessionId: string) => number
}

/** 主进程持有 deferred queue；renderer 只保留展示投影。 */
export class AgentQueueCoordinator {
  private readonly queues = new Map<string, QueueEntry[]>()
  private readonly dispatching = new Map<string, string>()
  /** 当前已派发但尚未确认被 run 消费的消息，用于未消费时退回队列。 */
  private readonly dispatched = new Map<string, QueueEntry>()
  /** 每条消息的退回次数，防止持续失败的 run 造成派发死循环。 */
  private readonly requeueAttempts = new Map<string, number>()

  constructor(private readonly options: AgentQueueCoordinatorOptions) {}

  enqueue(input: AgentDeferredQueueMessageInput): 'started' | 'queued' {
    if (this.dispatching.get(input.sessionId) === input.queueMessageId) return 'started'
    const queue = this.queues.get(input.sessionId) ?? []
    if (queue.some((entry) => entry.input.queueMessageId === input.queueMessageId)) {
      const runStarted = this.dispatching.get(input.sessionId) === input.queueMessageId
      return runStarted ? 'started' : 'queued'
    }
    queue.push({ input, queuedAt: Date.now() })
    this.queues.set(input.sessionId, queue)
    this.tryDispatch(input.sessionId)
    const runStarted = this.dispatching.get(input.sessionId) === input.queueMessageId
    return runStarted ? 'started' : 'queued'
  }

  cancel(input: AgentQueuedMessageControlInput): boolean {
    const queue = this.queues.get(input.sessionId)
    if (!queue) return false
    const index = queue.findIndex((entry) => entry.input.queueMessageId === input.messageId)
    if (index < 0) return false
    queue.splice(index, 1)
    if (queue.length === 0) this.queues.delete(input.sessionId)
    return true
  }

  move(input: AgentMoveQueuedMessageInput): boolean {
    const queue = this.queues.get(input.sessionId)
    if (!queue || input.sourceId === input.targetId) return false
    const sourceIndex = queue.findIndex((entry) => entry.input.queueMessageId === input.sourceId)
    const targetIndex = queue.findIndex((entry) => entry.input.queueMessageId === input.targetId)
    if (sourceIndex < 0 || targetIndex < 0) return false
    const [source] = queue.splice(sourceIndex, 1)
    if (!source) return false
    const adjustedTarget = queue.findIndex((entry) => entry.input.queueMessageId === input.targetId)
    const insertIndex = input.placement === 'after' ? adjustedTarget + 1 : adjustedTarget
    queue.splice(insertIndex, 0, source)
    return true
  }

  onRunComplete(
    sessionId: string,
    queueMessageId: string | undefined,
    backgroundTasksPending: boolean,
    stoppedByUser: boolean,
    /** run 是否真正消费了这条消息；false 表示消息未落盘，需要退回队列。 */
    messageConsumed = true,
  ): void {
    if (queueMessageId && this.dispatching.get(sessionId) === queueMessageId) {
      this.dispatching.delete(sessionId)
      if (messageConsumed) {
        this.dispatched.delete(sessionId)
        this.requeueAttempts.delete(`${sessionId}:${queueMessageId}`)
      } else {
        this.requeueDispatchedMessage(sessionId, queueMessageId)
      }
    }
    if (backgroundTasksPending || stoppedByUser) return
    this.tryDispatch(sessionId)
  }

  /** 把未被 run 消费的消息退回队列头部，避免消息既不在队列也不在对话里。 */
  private requeueDispatchedMessage(sessionId: string, messageId: string): void {
    const entry = this.dispatched.get(sessionId)
    this.dispatched.delete(sessionId)
    if (!entry || entry.input.queueMessageId !== messageId) return

    const attemptKey = `${sessionId}:${messageId}`
    const attempts = (this.requeueAttempts.get(attemptKey) ?? 0) + 1
    if (attempts > MAX_REQUEUE_ATTEMPTS) {
      this.requeueAttempts.delete(attemptKey)
      console.warn(`[Agent 队列] 消息 ${messageId} 已退回 ${MAX_REQUEUE_ATTEMPTS} 次仍未被消费，停止自动重试`)
      return
    }
    this.requeueAttempts.set(attemptKey, attempts)

    const queue = this.queues.get(sessionId) ?? []
    if (queue.some((item) => item.input.queueMessageId === messageId)) return
    queue.unshift(entry)
    this.queues.set(sessionId, queue)
    console.log(`[Agent 队列] 运行未消费消息，已退回队列（第 ${attempts} 次）: ${messageId}`)

    // 同步退回 renderer 的队列投影，避免界面上消息既不在队列也不在对话里。
    const webContents = this.options.getWebContents(sessionId)
    if (webContents && !webContents.isDestroyed()) {
      this.options.sendStatus(webContents, {
        sessionId,
        messageId,
        status: 'returned',
        userMessage: entry.input.userMessage,
        rawUserMessage: entry.input.rawUserMessage,
        startedAt: Date.now(),
      })
    }
  }

  onBackgroundTaskComplete(sessionId: string): void {
    this.tryDispatch(sessionId)
  }

  /** Renderer/webContents 重新可用后唤醒等待中的队列。tryDispatch 自身负责去重 active/dispatching。 */
  onTargetAvailable(sessionId: string): void {
    this.tryDispatch(sessionId)
  }

  snapshot(sessionId: string): AgentQueuedMessageSnapshot[] {
    return (this.queues.get(sessionId) ?? []).map((entry) => ({ input: { ...entry.input }, queuedAt: entry.queuedAt }))
  }

  isDispatching(sessionId: string): boolean {
    return this.dispatching.has(sessionId)
  }

  hasPending(sessionId: string): boolean {
    return this.dispatching.has(sessionId) || (this.queues.get(sessionId)?.length ?? 0) > 0
  }

  clear(sessionId: string): void {
    this.queues.delete(sessionId)
    this.dispatching.delete(sessionId)
    this.dispatched.delete(sessionId)
    for (const key of [...this.requeueAttempts.keys()]) {
      if (key.startsWith(`${sessionId}:`)) this.requeueAttempts.delete(key)
    }
  }

  private tryDispatch(sessionId: string): void {
    if (this.dispatching.has(sessionId) || this.options.isActive(sessionId)) return
    const queue = this.queues.get(sessionId)
    const entry = queue?.shift()
    if (!entry) return
    if (queue?.length === 0) this.queues.delete(sessionId)

    const messageId = entry.input.queueMessageId
    this.dispatching.set(sessionId, messageId)
    this.dispatched.set(sessionId, entry)
    const webContents = this.options.getWebContents(sessionId)
    if (!webContents || webContents.isDestroyed()) {
      queue?.unshift(entry)
      if (queue) this.queues.set(sessionId, queue)
      this.dispatching.delete(sessionId)
      this.dispatched.delete(sessionId)
      return
    }
    const runGeneration = this.options.reserveRunGeneration(sessionId)
    const startedAt = Date.now()
    try {
      this.options.sendStatus(webContents, {
        sessionId,
        messageId,
        status: 'started',
        userMessage: entry.input.userMessage,
        rawUserMessage: entry.input.rawUserMessage,
        startedAt,
        runGeneration,
    })
    } catch {
      // renderer 可能在检查 isDestroyed() 后立即销毁；发送失败时必须保留消息，等待下一次重试。
      queue?.unshift(entry)
      if (queue) this.queues.set(sessionId, queue)
      this.dispatching.delete(sessionId)
      this.dispatched.delete(sessionId)
      return
    }
    void Promise.resolve()
      .then(() => this.options.startRun({ ...entry.input, startedAt, runGeneration, userMessageUuid: messageId }, webContents))
      .then(
        () => this.finishDispatch(sessionId, messageId),
        () => this.finishDispatch(sessionId, messageId),
      )
  }

  private finishDispatch(sessionId: string, messageId: string): void {
    this.dispatched.delete(sessionId)
    if (this.dispatching.get(sessionId) === messageId) {
      this.dispatching.delete(sessionId)
      this.tryDispatch(sessionId)
    }
  }
}
