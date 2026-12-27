/**
 * Bot 归档任务保留策略（Stage D 强行移植 · D4）
 *
 * 官方 `task-retention.ts`：一个可反复调用的清理触发器——按设置里的
 * `botTaskRetentionDays`（含宽限 `botTaskRetentionGraceUntil`）裁剪早于
 * `now - days*DAY` 的归档任务；每 owner 每天最多跑一轮，会话/设置中途变化即中止。
 *
 * host 由 D8 装配注入（session/settings/bots/purge）。这里只依赖 D1 + 本地天数校验，
 * 不 import 设置服务或 D5/D6/D7。`isBotTaskRetentionDays` 官方在 settings-service，
 * 本地未落，就地实现最小守卫（正整数、合理上限）。
 */

const DAY = 86_400_000

/** 保留天数守卫（官方 isBotTaskRetentionDays 的最小等价：1–3650 的整数）。 */
export function isBotTaskRetentionDays(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 3650
}

export interface TaskRetentionSettings {
  botTaskRetentionDays?: number
  botTaskRetentionGraceUntil?: number
}

export interface TaskRetentionHost {
  now?: () => number
  settings: () => TaskRetentionSettings
  session: () => { owner: string; signal: AbortSignal } | undefined
  bots: (owner: string) => Array<{ id: string }>
  purge: (owner: string, botId: string, before: number, current: () => boolean) => Promise<void>
}

export function createTaskRetention(host: TaskRetentionHost): () => Promise<void> {
  const checked = new Map<string, { at: number; days: number }>()
  const clock = host.now ?? Date.now

  function effectiveDays(now: number): number | undefined {
    const { botTaskRetentionDays: days, botTaskRetentionGraceUntil: until } = host.settings()
    if (until !== undefined && (!Number.isSafeInteger(until) || until <= 0 || now < until)) return undefined
    return isBotTaskRetentionDays(days) ? days : undefined
  }

  let running = false
  return async () => {
    if (running) return
    running = true
    try {
      const session = host.session()
      if (!session) return
      const { owner, signal } = session
      const now = clock()
      const days = effectiveDays(now)
      if (days === undefined) {
        checked.delete(owner)
        return
      }
      const last = checked.get(owner)
      if (last?.days === days && now >= last.at && now - last.at < DAY) return
      const before = now - days * DAY + 1
      const current = () => !signal.aborted && host.session()?.owner === owner && effectiveDays(clock()) === days
      for (const bot of host.bots(owner)) {
        await new Promise<void>((resolve) => setImmediate(resolve))
        if (!current()) return
        try {
          await host.purge(owner, bot.id, before, current)
        } catch (error) {
          if (!current()) return
          console.warn('[Proma Bot] 跳过暂不可清理的任务目录', bot.id, error)
        }
      }
      if (current()) checked.set(owner, { at: now, days })
    } catch (error) {
      console.warn('[Proma Bot] 跳过归档任务清理', error)
    } finally {
      running = false
    }
  }
}
