/**
 * Bot 回合互斥队列（官方 `packages/bot-core/src/turns.ts` 移植，bundle L20747-L20775）
 *
 * 同一个「键」（官方是 `[owner, bot, taskId, role|agentId]`）上的回合必须串行：
 * 负责人不能同时跑两轮，同一个执行者也不能同时跑两轮，否则会话文件会被并发写坏。
 * `run` 把新回合挂在该键的队尾；`isBusy` 供 Pacer 判断「负责人正忙」。
 */

/** 队尾登记表：键 → 该键最后一个回合的完成闸门。 */
export interface TurnQueue {
  /** 排到 `key` 队尾执行 `task`；返回的 Promise 即该回合的结果。 */
  run<T>(key: string, task: () => Promise<T> | T): Promise<T>
  /** `key` 上是否还有未结束的回合。 */
  isBusy(key: string): boolean
}

export function createTurnQueue(): TurnQueue {
  const tails = new Map<string, Promise<unknown>>()
  return {
    run<T>(key: string, task: () => Promise<T> | T): Promise<T> {
      const previous = tails.get(key)
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const tail = previous ? previous.then(() => gate) : gate
      tails.set(key, tail)
      const settle = (): void => {
        if (tails.get(key) === tail) tails.delete(key)
        release()
      }
      return (async () => {
        try {
          if (previous) await previous
          return await task()
        } finally {
          settle()
        }
      })()
    },
    isBusy(key: string): boolean {
      return tails.has(key)
    },
  }
}
