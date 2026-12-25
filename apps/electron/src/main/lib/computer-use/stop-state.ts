/**
 * Computer Use 急停状态机（纯逻辑，可单测）
 *
 * 三个停止入口：悬浮预览窗「停止」按钮、系统托盘「停止 Computer Use」、
 * Agent 的 `stop` 动作。任一入口置位后，后续动作一律拒绝。
 *
 * **Agent 无法自行解除**：复位只由用户显式操作触发
 * （设置里重新启用，或设置面板的复位按钮）。
 */

import type { ComputerUseStopSource } from '@proma/shared'

/** 急停触发来源（定义在 shared，便于跨进程共享）。 */
export type { ComputerUseStopSource }

/** 急停状态快照。 */
export interface ComputerUseStopSnapshot {
  readonly stopped: boolean
  readonly source: ComputerUseStopSource | null
  readonly stoppedAt: number | null
}

export interface ComputerUseStopControllerOptions {
  readonly now?: () => number
}

/** 急停控制器。 */
export class ComputerUseStopController {
  private stopped = false
  private source: ComputerUseStopSource | null = null
  private stoppedAt: number | null = null
  private readonly now: () => number
  private readonly listeners = new Set<(snapshot: ComputerUseStopSnapshot) => void>()

  constructor(options: ComputerUseStopControllerOptions = {}) {
    this.now = options.now ?? Date.now
  }

  /** 触发急停（幂等：重复调用只更新来源）。 */
  stop(source: ComputerUseStopSource = 'tool'): ComputerUseStopSnapshot {
    if (!this.stopped) {
      this.stoppedAt = this.now()
    }
    this.stopped = true
    this.source = source
    this.notify()
    return this.snapshot()
  }

  /** 显式复位（仅供用户操作调用；Agent 侧没有对应入口）。 */
  reset(): ComputerUseStopSnapshot {
    this.stopped = false
    this.source = null
    this.stoppedAt = null
    this.notify()
    return this.snapshot()
  }

  /** 当前是否处于急停状态。 */
  isStopped(): boolean {
    return this.stopped
  }

  /** 读取状态快照。 */
  snapshot(): ComputerUseStopSnapshot {
    return { stopped: this.stopped, source: this.source, stoppedAt: this.stoppedAt }
  }

  /** 订阅状态变化，返回取消订阅函数。 */
  onChange(listener: (snapshot: ComputerUseStopSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private notify(): void {
    const snapshot = this.snapshot()
    for (const listener of [...this.listeners]) {
      try {
        listener(snapshot)
      } catch (error) {
        console.warn('[Computer Use] 急停状态监听器异常:', error)
      }
    }
  }
}
