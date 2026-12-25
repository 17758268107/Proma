import { describe, expect, test } from 'bun:test'
import { ComputerUseRateLimiter, waitForComputerUseSlot } from './rate-limiter'

/** 假时钟：每次调用手动推进。 */
function createFakeClock(startMs = 0): { now: () => number; advance: (ms: number) => void } {
  let current = startMs
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms
    },
  }
}

describe('Computer Use 限流计数（v0.21.25 对齐）', () => {
  test('默认上限 40 与默认间隔 300ms 生效', () => {
    // Given 未指定任何参数
    const limiter = new ComputerUseRateLimiter()
    // When 读取配置
    // Then 与官方默认值一致
    expect(limiter.max).toBe(40)
    expect(limiter.remaining).toBe(40)
    expect(limiter.used).toBe(0)
  })

  test('未达上限时按序占用额度并递减剩余', () => {
    // Given 上限 3、无间隔
    const clock = createFakeClock()
    const limiter = new ComputerUseRateLimiter({ maxActions: 3, intervalMs: 0, now: clock.now })
    // When 连续申请三次
    const first = limiter.acquire()
    const second = limiter.acquire()
    const third = limiter.acquire()
    // Then 都放行且计数递增
    expect([first.allowed, second.allowed, third.allowed]).toEqual([true, true, true])
    expect(limiter.used).toBe(3)
    expect(limiter.remaining).toBe(0)
  })

  test('超出上限后拒绝且不再改变状态', () => {
    // Given 上限 1、已用满
    const clock = createFakeClock()
    const limiter = new ComputerUseRateLimiter({ maxActions: 1, intervalMs: 0, now: clock.now })
    limiter.acquire()
    // When 再申请一次
    const denied = limiter.acquire()
    // Then 拒绝原因为上限，计数不变
    expect(denied.allowed).toBe(false)
    expect(denied.denial).toBe('max')
    expect(denied.remaining).toBe(0)
    expect(limiter.used).toBe(1)
    expect(limiter.hasQuota()).toBe(false)
  })

  test('reset 清零本轮计数与间隔', () => {
    // Given 已用满且被限流
    const clock = createFakeClock()
    const limiter = new ComputerUseRateLimiter({ maxActions: 1, intervalMs: 300, now: clock.now })
    limiter.acquire()
    expect(limiter.hasQuota()).toBe(false)
    // When 复位
    limiter.reset()
    // Then 额度与间隔都恢复
    expect(limiter.used).toBe(0)
    expect(limiter.remaining).toBe(1)
    expect(limiter.requiredWaitMs()).toBe(0)
    expect(limiter.acquire().allowed).toBe(true)
  })
})

describe('Computer Use 限流间隔（v0.21.25 对齐）', () => {
  test('首次副作用动作不需要等待', () => {
    // Given 间隔 300ms 且从未执行过动作
    const clock = createFakeClock(1_000)
    const limiter = new ComputerUseRateLimiter({ maxActions: 10, intervalMs: 300, now: clock.now })
    // When 查询等待时长
    // Then 为 0
    expect(limiter.requiredWaitMs()).toBe(0)
  })

  test('间隔未到被拒并给出剩余等待毫秒', () => {
    // Given 刚执行过一次动作
    const clock = createFakeClock(1_000)
    const limiter = new ComputerUseRateLimiter({ maxActions: 10, intervalMs: 300, now: clock.now })
    limiter.acquire()
    // When 时间只推进 100ms 后再次申请
    clock.advance(100)
    const denied = limiter.acquire()
    // Then 因间隔被拒，还差 200ms
    expect(denied.allowed).toBe(false)
    expect(denied.denial).toBe('interval')
    expect(denied.waitMs).toBe(200)
    expect(limiter.used).toBe(1)
  })

  test('间隔到点后放行并重置计时起点', () => {
    // Given 刚执行过一次动作
    const clock = createFakeClock(1_000)
    const limiter = new ComputerUseRateLimiter({ maxActions: 10, intervalMs: 300, now: clock.now })
    limiter.acquire()
    // When 时间推进 300ms 后申请
    clock.advance(300)
    const allowed = limiter.acquire()
    // Then 放行，且下一次又需要等满间隔
    expect(allowed.allowed).toBe(true)
    expect(limiter.used).toBe(2)
    expect(limiter.requiredWaitMs()).toBe(300)
  })

  test('间隔为 0 时连续动作不等待', () => {
    // Given 关闭间隔
    const clock = createFakeClock()
    const limiter = new ComputerUseRateLimiter({ maxActions: 5, intervalMs: 0, now: clock.now })
    // When 同一时刻连续申请
    const results = [limiter.acquire().allowed, limiter.acquire().allowed, limiter.acquire().allowed]
    // Then 全部放行
    expect(results).toEqual([true, true, true])
  })

  test('waitForComputerUseSlot 按剩余时间调用一次 sleep', () => {
    // Given 刚执行过一次动作、还差 200ms
    const clock = createFakeClock(1_000)
    const limiter = new ComputerUseRateLimiter({ maxActions: 10, intervalMs: 300, now: clock.now })
    limiter.acquire()
    clock.advance(100)
    const slept: number[] = []
    // When 等待可用槽位
    return waitForComputerUseSlot(limiter, async (ms) => {
      slept.push(ms)
      clock.advance(ms)
    }).then(() => {
      // Then 只 sleep 一次且时长为 200ms
      expect(slept).toEqual([200])
      expect(limiter.acquire().allowed).toBe(true)
    })
  })

  test('无需等待时不调用 sleep', () => {
    // Given 全新限流器
    const limiter = new ComputerUseRateLimiter({ maxActions: 10, intervalMs: 300 })
    const slept: number[] = []
    // When 等待可用槽位
    return waitForComputerUseSlot(limiter, async (ms) => {
      slept.push(ms)
    }).then(() => {
      // Then 没有产生等待
      expect(slept).toEqual([])
    })
  })
})
