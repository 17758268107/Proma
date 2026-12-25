/**
 * git 基线按需等待（v0.23.x 性能）
 *
 * 会话打开时不再无限等待 git 基线（改动区首次扫描）：后台异步计算，
 * 首屏最多等待 `resolveGitBaselineWaitMs` 给出的上限（约 3 秒）。
 * 超时后先用空基线渲染，等真正结果到达再增量更新，避免 UI 卡住。
 */

/** 首屏等待 git 基线的默认上限（ms）。 */
export const GIT_BASELINE_MAX_WAIT_MS = 3_000

/** 等待下限：过小会让首屏永远降级，失去“按需等待”的意义。 */
export const GIT_BASELINE_MIN_WAIT_MS = 200

/** 等待硬上限：再慢也不再让调用方挂起。 */
export const GIT_BASELINE_HARD_LIMIT_MS = 10_000

/**
 * 解析等待上限。
 *
 * 非法值（undefined / null / NaN / Infinity / 非数字）回落到默认 3 秒；
 * 合法值夹到 [MIN, HARD] 区间，避免配置成 0 或超大值。
 */
export function resolveGitBaselineWaitMs(candidate: unknown): number {
  if (typeof candidate !== 'number' || !Number.isFinite(candidate)) {
    return GIT_BASELINE_MAX_WAIT_MS
  }
  const rounded = Math.floor(candidate)
  return Math.min(Math.max(rounded, GIT_BASELINE_MIN_WAIT_MS), GIT_BASELINE_HARD_LIMIT_MS)
}

export interface GitBaselineOutcome<TValue> {
  /** 首屏可用值：预算内为计算结果，超时为降级空值。 */
  value: TValue
  /** 是否发生降级（未在预算内等到基线）。 */
  degraded: boolean
  /** 原始计算任务；降级后仍需在完成时增量更新。 */
  settled: Promise<TValue>
}

/**
 * 按需等待 git 基线计算。
 *
 * 该函数不会取消底层任务：超时只是放弃继续等待，调用方可以在
 * `settled` 上挂接增量更新。任务被 reject 时错误原样抛给调用方。
 */
export async function waitForGitBaseline<TValue>(
  task: Promise<TValue>,
  fallbackValue: TValue,
  waitMs?: unknown,
): Promise<GitBaselineOutcome<TValue>> {
  const settled = Promise.resolve(task)
  // 预挂一个 rejection 处理：降级路径下即使调用方稍后才消费 settled，
  // 也不会先弹出“未处理的 Promise 拒绝”。
  settled.catch(() => undefined)
  const budget = resolveGitBaselineWaitMs(waitMs)

  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const raced = await Promise.race([
      settled.then((value): GitBaselineOutcome<TValue> => ({
        value,
        degraded: false,
        settled,
      })),
      new Promise<GitBaselineOutcome<TValue>>((resolve) => {
        timer = setTimeout(() => {
          resolve({ value: fallbackValue, degraded: true, settled })
        }, budget)
      }),
    ])
    return raced
  } finally {
    if (timer) clearTimeout(timer)
  }
}
