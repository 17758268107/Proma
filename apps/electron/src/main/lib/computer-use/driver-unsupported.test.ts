import { describe, expect, test } from 'bun:test'
import { COMPUTER_USE_UNSUPPORTED_PLATFORM_ERROR } from '@proma/shared'
import { createUnsupportedDriver } from './driver-unsupported'

describe('不支持平台的占位驱动（v0.21.25 对齐）', () => {
  test('Linux 上所有能力都返回可读中文错误而不是抛异常', async () => {
    // Given Linux 平台的占位驱动
    const driver = createUnsupportedDriver('linux')
    // When 逐个调用各项能力（驱动契约允许同步或异步结果）
    const results = await Promise.all([
      driver.listWindows(),
      driver.focusWindow('任意窗口'),
      driver.moveMouse(10, 20),
      driver.clickMouse({ x: 1, y: 2, button: 'left', doubleClick: false }),
      driver.dragMouse(1, 2, 3, 4),
      driver.scrollMouse(1, 2, 3),
      driver.typeText('你好'),
      driver.pressKey('a', { ctrl: true, alt: false, shift: false }),
    ])
    // Then 每一项都是失败的 DriverResult，且错误文案一致
    for (const result of results) {
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toBe(COMPUTER_USE_UNSUPPORTED_PLATFORM_ERROR)
      }
    }
  })

  test('截图同样降级为失败结果', async () => {
    // Given Linux 平台的占位驱动
    const driver = createUnsupportedDriver('linux')
    // When 截图
    const result = await driver.captureScreen()
    // Then 不抛异常，返回中文错误
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error).toBe(COMPUTER_USE_UNSUPPORTED_PLATFORM_ERROR)
    }
  })

  test('权限状态标记为不支持并带上平台名', () => {
    // Given 未知平台
    const driver = createUnsupportedDriver('freebsd')
    // When 读取权限状态
    const status = driver.permissionStatus()
    // Then supported 为 false，platform 归一化为 other
    expect(status.supported).toBe(false)
    expect(status.platform).toBe('other')
    expect(status.checks).toEqual([])
    expect(status.summary).toBe(COMPUTER_USE_UNSUPPORTED_PLATFORM_ERROR)
  })

  test('驱动自身声明不可用且名称可辨识', () => {
    // Given 占位驱动
    const driver = createUnsupportedDriver('linux')
    // When 检查支持性
    // Then isSupported 为 false、名称为 unsupported
    expect(driver.isSupported()).toBe(false)
    expect(driver.name).toBe('unsupported')
  })
})
