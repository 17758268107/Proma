import { describe, expect, test } from 'bun:test'
import { isComputerUsePlatformSupported, normalizeComputerUsePlatform } from '@proma/shared'

describe('Computer Use 驱动分发入口（v0.21.25 对齐）', () => {
  test('import 分发入口本身不产生副作用（不触发平台驱动的 dlopen）', async () => {
    // Given 首次动态加载驱动分发模块
    // When 加载完成
    const module = await import('./index')
    // Then 入口导出了稳定的取驱动函数
    expect(typeof module.getComputerUseDriver).toBe('function')
    expect(typeof module.currentComputerUsePlatform).toBe('function')
    expect(typeof module.resetComputerUseDriverForTest).toBe('function')
  })

  test('当前平台标识被归一化且与进程一致', async () => {
    // Given 分发入口
    const module = await import('./index')
    // When 读取当前平台
    const platform = module.currentComputerUsePlatform()
    // Then 与直接归一化 process.platform 的结果相同
    expect(platform).toBe(normalizeComputerUsePlatform(process.platform))
  })

  test('取到的驱动实现完整契约并被缓存', async () => {
    // Given 分发入口
    const module = await import('./index')
    // When 连续取两次驱动
    const first = module.getComputerUseDriver()
    const second = module.getComputerUseDriver()
    // Then 返回同一实例（缓存生效）
    expect(first).toBe(second)
    // And 契约方法齐全
    for (const method of [
      'isSupported',
      'listWindows',
      'focusWindow',
      'moveMouse',
      'clickMouse',
      'dragMouse',
      'scrollMouse',
      'typeText',
      'pressKey',
      'permissionStatus',
    ] as const) {
      expect(typeof first[method]).toBe('function')
    }
    expect(typeof first.captureScreen).toBe('function')
    expect(typeof first.name).toBe('string')
    expect(first.name.length).toBeGreaterThan(0)
  })

  test('驱动权限状态结构完整且不会抛异常', async () => {
    // Given 当前平台驱动
    const module = await import('./index')
    const driver = module.getComputerUseDriver()
    // When 读取权限状态
    const status = driver.permissionStatus()
    // Then 得到结构化结果
    expect(status.platform).toBe(normalizeComputerUsePlatform(process.platform))
    expect(typeof status.supported).toBe('boolean')
    expect(Array.isArray(status.checks)).toBe(true)
    expect(typeof status.summary).toBe('string')
    expect(status.summary.length).toBeGreaterThan(0)
    // And 支持性判断与平台矩阵一致
    expect(status.supported).toBe(isComputerUsePlatformSupported(process.platform))
  })

  test('驱动能力探测本身不会抛异常；不可用时全部降级为可读错误', async () => {
    // Given 当前平台驱动
    const module = await import('./index')
    const driver = module.getComputerUseDriver()
    // When 判断可用性（只探测，不投递任何键鼠事件）
    const supported = driver.isSupported()
    // Then 得到布尔结论
    expect(typeof supported).toBe('boolean')
    // And 若本机不具备注入能力，所有操作必须返回可读错误而不是抛异常
    if (!supported) {
      const results = await Promise.all([
        driver.listWindows(),
        driver.focusWindow('一个不存在的窗口'),
        driver.moveMouse(1, 2),
        driver.clickMouse({ x: 1, y: 2, button: 'left', doubleClick: false }),
        driver.dragMouse(1, 2, 3, 4),
        driver.scrollMouse(1, 2, 3),
        driver.typeText('abc'),
        driver.pressKey('a', { ctrl: false, alt: false, shift: false }),
      ])
      for (const result of results) {
        expect(result.ok).toBe(false)
        if (!result.ok) {
          expect(typeof result.error).toBe('string')
          expect(result.error.length).toBeGreaterThan(0)
        }
      }
    }
  })
})
