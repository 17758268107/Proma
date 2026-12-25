import { describe, expect, test } from 'bun:test'
import { ComputerUseStopController } from './stop-state'

describe('Computer Use 急停状态机（v0.21.25 对齐）', () => {
  test('初始状态为未停止', () => {
    // Given 新建控制器
    const controller = new ComputerUseStopController()
    // When 读取状态
    // Then 未停止且来源为空
    expect(controller.isStopped()).toBe(false)
    expect(controller.snapshot()).toEqual({ stopped: false, source: null, stoppedAt: null })
  })

  test('stop 置位并记录来源与时间', () => {
    // Given 固定时钟
    const controller = new ComputerUseStopController({ now: () => 123456 })
    // When 由悬浮窗触发停止
    const snapshot = controller.stop('preview-window')
    // Then 状态为已停止
    expect(snapshot).toEqual({ stopped: true, source: 'preview-window', stoppedAt: 123456 })
    expect(controller.isStopped()).toBe(true)
  })

  test('重复 stop 保留首次时间并更新来源', () => {
    // Given 已经被托盘停止
    let now = 1000
    const controller = new ComputerUseStopController({ now: () => now })
    controller.stop('tray')
    // When 时间推进后 Agent 再次停止
    now = 2000
    const snapshot = controller.stop('tool')
    // Then 停止时间仍是首次的 1000，来源更新为 tool
    expect(snapshot.stoppedAt).toBe(1000)
    expect(snapshot.source).toBe('tool')
  })

  test('stop 默认来源为 tool', () => {
    // Given 新建控制器
    const controller = new ComputerUseStopController({ now: () => 1 })
    // When 不带来源调用
    const snapshot = controller.stop()
    // Then 来源为 tool
    expect(snapshot.source).toBe('tool')
  })

  test('reset 后动作重新放行', () => {
    // Given 已处于急停
    const controller = new ComputerUseStopController({ now: () => 100 })
    controller.stop('tray')
    expect(controller.isStopped()).toBe(true)
    // When 用户显式复位
    const snapshot = controller.reset()
    // Then 状态完全清空
    expect(snapshot).toEqual({ stopped: false, source: null, stoppedAt: null })
    expect(controller.isStopped()).toBe(false)
  })

  test('onChange 在停止与复位时各收到一次通知', () => {
    // Given 订阅了状态变化
    const controller = new ComputerUseStopController({ now: () => 5 })
    const seen: boolean[] = []
    const unsubscribe = controller.onChange((snapshot) => seen.push(snapshot.stopped))
    // When 停止再复位
    controller.stop('tray')
    controller.reset()
    // Then 收到两次通知
    expect(seen).toEqual([true, false])
    // When 取消订阅后再停止
    unsubscribe()
    controller.stop('tool')
    // Then 不再收到通知
    expect(seen).toEqual([true, false])
  })

  test('单个监听器抛错不影响其它监听器', () => {
    // Given 一个会抛错的监听器
    const controller = new ComputerUseStopController({ now: () => 5 })
    const called: string[] = []
    controller.onChange(() => {
      throw new Error('监听器炸了')
    })
    controller.onChange(() => {
      called.push('second')
    })
    // When 触发停止
    controller.stop('tray')
    // Then 第二个监听器仍然执行
    expect(called).toEqual(['second'])
    expect(controller.isStopped()).toBe(true)
  })
})
