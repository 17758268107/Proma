/**
 * Computer Use 限流器（纯逻辑，可单测）
 *
 * 只统计**副作用动作**（点击/拖拽/滚动/输入/按键/聚焦窗口）；
 * 截图、枚举窗口、读取经验等观察类动作不占额度、不触发间隔。
 */

import { COMPUTER_USE_DEFAULT_ACTION_INTERVAL_MS, COMPUTER_USE_DEFAULT_MAX_ACTIONS } from '@proma/shared'

export interface ComputerUseRateLimiterOptions {
  /** 单次会话允许的副作用动作上限 */
  readonly maxActions?: number
  /** 两个副作用动作之间的最小间隔（毫秒） */
  readonly intervalMs?: number
  /** 时间源（测试可注入） */
  readonly now?: () => number
}

/** 被拒原因。 */
export type ComputerUseRateLimitDenial = 'max' | 'interval'

/** 额度申请结果。 */
export interface ComputerUseRateLimitDecision {
  readonly allowed: boolean
  readonly denial?: ComputerUseRateLimitDenial
  /** 因间隔被拒时，还需要等待的毫秒数 */
  readonly waitMs?: number
  /** 本轮已使用的额度 */
  readonly used: number
  /** 本轮剩余额度 */
  readonly remaining: number
}

/** 会话级限流器。 */
export class ComputerUseRateLimiter {
  private usedCount = 0
  private lastSideEffectAt: number | null = null
  private readonly maxActions: number
  private readonly intervalMs: number
  private readonly now: () => number

  constructor(options: ComputerUseRateLimiterOptions = {}) {
    this.maxActions = options.maxActions ?? COMPUTER_USE_DEFAULT_MAX_ACTIONS
    this.intervalMs = options.intervalMs ?? COMPUTER_USE_DEFAULT_ACTION_INTERVAL_MS
    this.now = options.now ?? Date.now
  }

  /** 本轮已使用的副作用动作数。 */
  get used(): number {
    return this.usedCount
  }

  /** 本轮剩余可用的副作用动作数。 */
  get remaining(): number {
    return Math.max(0, this.maxActions - this.usedCount)
  }

  /** 本轮允许的上限。 */
  get max(): number {
    return this.maxActions
  }

  /** 距离下一个副作用动作还需要的等待毫秒数（0 表示无需等待）。 */
  requiredWaitMs(): number {
    if (this.lastSideEffectAt === null || this.intervalMs <= 0) return 0
    const elapsed = this.now() - this.lastSideEffectAt
    return elapsed >= this.intervalMs ? 0 : this.intervalMs - elapsed
  }

  /** 是否还能继续执行（只看上限，不看间隔）。 */
  hasQuota(): boolean {
    return this.usedCount < this.maxActions
  }

  /** 占用一个副作用动作额度；被拒时不改变任何状态。 */
  acquire(): ComputerUseRateLimitDecision {
    if (this.usedCount >= this.maxActions) {
      return { allowed: false, denial: 'max', used: this.usedCount, remaining: 0 }
    }
    const wait = this.requiredWaitMs()
    if (wait > 0) {
      return { allowed: false, denial: 'interval', waitMs: wait, used: this.usedCount, remaining: this.remaining }
    }
    this.usedCount += 1
    this.lastSideEffectAt = this.now()
    return { allowed: true, used: this.usedCount, remaining: this.remaining }
  }

  /** 复位本轮计数与间隔（新会话或用户显式复位时调用）。 */
  reset(): void {
    this.usedCount = 0
    this.lastSideEffectAt = null
  }
}

/**
 * 等待到可以执行下一个副作用动作。
 *
 * `sleep` 由调用方提供，测试里可以用假时钟。
 */
export async function waitForComputerUseSlot(
  limiter: ComputerUseRateLimiter,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  const wait = limiter.requiredWaitMs()
  if (wait > 0) {
    await sleep(wait)
  }
}
