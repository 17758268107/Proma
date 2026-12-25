import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  COMPUTER_USE_NOT_ENABLED_ERROR,
  COMPUTER_USE_RATE_LIMIT_ERROR,
  COMPUTER_USE_STOPPED_ERROR,
  buildWin32PermissionStatus,
  validateComputerUseToolInput,
} from '@proma/shared'
import type { ComputerUseAuditInput, ComputerUsePreviewState, ComputerUseResolvedAction } from '@proma/shared'
import { ComputerUseExperienceStore } from './experience-store'
import { executeComputerUseResolvedAction } from './executor'
import type { ComputerUseExecutorContext } from './executor'
import { ComputerUseRateLimiter } from './rate-limiter'
import { ComputerUseStopController } from './stop-state'
import type { ComputerUseDriver, ComputerUseWindowInfo } from './types'

/** 记录调用轨迹的假驱动（不做任何真实 OS 注入）。 */
function createFakeDriver(overrides: Partial<ComputerUseDriver> = {}): ComputerUseDriver & { calls: string[] } {
  const calls: string[] = []
  const window: ComputerUseWindowInfo = {
    handle: 'hwnd-1',
    title: '无标题 - 记事本',
    x: 100,
    y: 200,
    width: 800,
    height: 600,
    isForeground: true,
    ownerPid: 4242,
  }
  const driver: ComputerUseDriver = {
    name: 'fake',
    isSupported: () => true,
    listWindows: () => {
      calls.push('listWindows')
      return { ok: true, data: [window] }
    },
    focusWindow: (title) => {
      calls.push('focusWindow')
      return { ok: true, data: { ...window, title } }
    },
    moveMouse: () => {
      calls.push('moveMouse')
      return { ok: true, data: undefined }
    },
    clickMouse: () => {
      calls.push('clickMouse')
      return { ok: true, data: undefined }
    },
    dragMouse: () => {
      calls.push('dragMouse')
      return { ok: true, data: undefined }
    },
    scrollMouse: () => {
      calls.push('scrollMouse')
      return { ok: true, data: undefined }
    },
    typeText: () => {
      calls.push('typeText')
      return { ok: true, data: undefined }
    },
    pressKey: () => {
      calls.push('pressKey')
      return { ok: true, data: undefined }
    },
    captureScreen: async () => {
      calls.push('captureScreen')
      return { ok: true, data: { png: new Uint8Array([1, 2, 3, 4]), width: 1920, height: 1080, scaleFactor: 1, source: 'fake-capture' } }
    },
    permissionStatus: () => buildWin32PermissionStatus(),
    ...overrides,
  }
  return Object.assign(driver, { calls })
}

interface Harness {
  readonly ctx: ComputerUseExecutorContext
  readonly driver: ComputerUseDriver & { calls: string[] }
  readonly audits: ComputerUseAuditInput[]
  readonly previews: ComputerUsePreviewState[]
  readonly slept: number[]
  readonly stopController: ComputerUseStopController
  readonly limiter: ComputerUseRateLimiter
  readScreenshot: () => Uint8Array
  cleanup: () => void
}

/** 构造一套端到端依赖（假驱动 + 真经验存储 + 内存审计/悬浮窗记录）。 */
function createHarness(options: {
  enabled?: boolean
  maxActions?: number
  intervalMs?: number
  driver?: ComputerUseDriver & { calls: string[] }
} = {}): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'proma-executor-'))
  const driver = options.driver ?? createFakeDriver()
  const audits: ComputerUseAuditInput[] = []
  const previews: ComputerUsePreviewState[] = []
  const slept: number[] = []
  let clock = 0
  const stopController = new ComputerUseStopController({ now: () => clock })
  const limiter = new ComputerUseRateLimiter({
    maxActions: options.maxActions ?? 3,
    intervalMs: options.intervalMs ?? 0,
    now: () => clock,
  })
  const ctx: ComputerUseExecutorContext = {
    driver,
    experiences: new ComputerUseExperienceStore({
      filePath: join(dir, 'computer-use-experiences.json'),
      now: () => clock,
      createId: () => 'exp-id',
    }),
    limiter,
    stopController,
    isEnabled: () => options.enabled ?? true,
    sessionId: 'sess-1',
    sleep: async (ms) => {
      slept.push(ms)
      clock += ms
    },
    writeAudit: (input) => {
      audits.push(input)
    },
    updatePreview: (state) => {
      previews.push(state)
    },
    toPreviewImage: (png) => `data:image/png;base64,${png.length}`,
    saveScreenshot: (png) => {
      const filePath = join(dir, 'screenshot.png')
      const buffer = Buffer.from(png)
      // 复用同一个文件名，读取时拿最后一次的内容
      const { writeFileSync } = require('node:fs') as typeof import('node:fs')
      writeFileSync(filePath, buffer)
      return filePath
    },
    getDisplayInfo: () => ({ width: 1920, height: 1080, scaleFactor: 1 }),
    textFingerprint: (text) => `fp-${text.length}`,
  }
  return {
    ctx,
    driver,
    audits,
    previews,
    slept,
    stopController,
    limiter,
    readScreenshot: () => new Uint8Array(readFileSync(join(dir, 'screenshot.png'))),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

/** 校验并直接执行一个工具入参。 */
async function runTool(harness: Harness, input: Record<string, unknown>): Promise<ReturnType<typeof executeComputerUseResolvedAction>> {
  const validated = validateComputerUseToolInput(input)
  if (!validated.ok) {
    throw new Error(`入参校验失败：${validated.error}`)
  }
  return executeComputerUseResolvedAction(validated.action as ComputerUseResolvedAction, harness.ctx)
}

describe('Computer Use 执行链路：开关与急停（v0.21.25 对齐）', () => {
  test('功能未启用时所有动作被拒且不产生任何副作用', async () => {
    // Given 开关关闭
    const harness = createHarness({ enabled: false })
    try {
      // When 执行点击
      const result = await runTool(harness, { action: 'click', x: 1, y: 2 })
      // Then 返回未启用提示，驱动未被调用、无审计、无悬浮窗更新
      expect(result.ok).toBe(false)
      expect(result.text).toBe(COMPUTER_USE_NOT_ENABLED_ERROR)
      expect(harness.driver.calls).toEqual([])
      expect(harness.audits).toEqual([])
      expect(harness.previews).toEqual([])
      expect(harness.limiter.used).toBe(0)
    } finally {
      harness.cleanup()
    }
  })

  test('急停后副作用动作被拒，但 stop 本身仍可幂等调用', async () => {
    // Given 已由悬浮窗停止
    const harness = createHarness()
    try {
      harness.stopController.stop('preview-window')
      // When 执行点击
      const click = await runTool(harness, { action: 'click', x: 1, y: 2 })
      // Then 返回已停止提示，未触达驱动
      expect(click.ok).toBe(false)
      expect(click.text).toBe(COMPUTER_USE_STOPPED_ERROR)
      expect(harness.driver.calls).toEqual([])
      // When Agent 再次调用 stop
      const stop = await runTool(harness, { action: 'stop' })
      // Then 成功且状态仍为已停止
      expect(stop.ok).toBe(true)
      expect(harness.stopController.isStopped()).toBe(true)
      // When 执行观察类动作
      const screenshot = await runTool(harness, { action: 'screenshot' })
      // Then 同样被拒（急停覆盖全部动作）
      expect(screenshot.ok).toBe(false)
      expect(screenshot.text).toBe(COMPUTER_USE_STOPPED_ERROR)
    } finally {
      harness.cleanup()
    }
  })
})

describe('Computer Use 执行链路：限流（v0.21.25 对齐）', () => {
  test('超过每轮上限后拒绝并给出中文提示', async () => {
    // Given 上限 3
    const harness = createHarness({ maxActions: 3 })
    try {
      // When 连续执行 4 次点击
      const results = [
        await runTool(harness, { action: 'click', x: 1, y: 1 }),
        await runTool(harness, { action: 'click', x: 2, y: 2 }),
        await runTool(harness, { action: 'click', x: 3, y: 3 }),
        await runTool(harness, { action: 'click', x: 4, y: 4 }),
      ]
      // Then 前 3 个成功，第 4 个被拒
      expect(results.slice(0, 3).every((item) => item.ok)).toBe(true)
      expect(results[3]?.ok).toBe(false)
      expect(results[3]?.text).toBe(COMPUTER_USE_RATE_LIMIT_ERROR)
      expect(harness.limiter.used).toBe(3)
      expect(harness.driver.calls.filter((call) => call === 'clickMouse')).toHaveLength(3)
    } finally {
      harness.cleanup()
    }
  })

  test('两次副作用动作之间按设置插入等待', async () => {
    // Given 间隔 300ms
    const harness = createHarness({ maxActions: 5, intervalMs: 300 })
    try {
      // When 连续执行两次点击
      const first = await runTool(harness, { action: 'click', x: 1, y: 1 })
      const second = await runTool(harness, { action: 'click', x: 2, y: 2 })
      // Then 第一次不等待，第二次等待满 300ms
      expect(first.ok).toBe(true)
      expect(second.ok).toBe(true)
      expect(harness.slept).toEqual([300])
    } finally {
      harness.cleanup()
    }
  })

  test('截图与枚举窗口不占用额度也不触发间隔', async () => {
    // Given 上限 1
    const harness = createHarness({ maxActions: 1 })
    try {
      // When 连续执行 4 次截图与 1 次枚举窗口
      for (let index = 0; index < 4; index += 1) {
        const screenshot = await runTool(harness, { action: 'screenshot' })
        expect(screenshot.ok).toBe(true)
      }
      const listed = await runTool(harness, { action: 'list_windows' })
      // Then 全部成功且额度未消耗
      expect(listed.ok).toBe(true)
      expect(harness.limiter.used).toBe(0)
      expect(harness.slept).toEqual([])
      // When 再执行一次副作用动作
      const click = await runTool(harness, { action: 'click', x: 1, y: 1 })
      // Then 仍然放行（额度只被副作用动作消耗）
      expect(click.ok).toBe(true)
      expect(harness.limiter.used).toBe(1)
    } finally {
      harness.cleanup()
    }
  })
})

describe('Computer Use 执行链路：驱动、审计与悬浮窗（v0.21.25 对齐）', () => {
  test('点击成功后审计与悬浮窗都被更新', async () => {
    // Given 正常驱动
    const harness = createHarness()
    try {
      // When 左键双击
      const result = await runTool(harness, { action: 'click', x: 820, y: 430, doubleClick: true })
      // Then 返回文案带坐标与屏幕说明
      expect(result.ok).toBe(true)
      expect(result.text).toContain('(820, 430)')
      expect(result.text).toContain('双击')
      expect(result.text).toContain('1920×1080')
      // And 审计记录坐标与成功结果
      expect(harness.audits).toHaveLength(1)
      expect(harness.audits[0]).toMatchObject({ action: 'click', x: 820, y: 430, result: 'ok', sessionId: 'sess-1' })
      // And 悬浮窗收到中文动作标签
      expect(harness.previews).toHaveLength(1)
      expect(harness.previews[0]?.actionLabel).toBe('正在左键双击 (820, 430)')
      expect(harness.previews[0]?.executedActions).toBe(1)
      expect(harness.previews[0]?.maxActions).toBe(3)
    } finally {
      harness.cleanup()
    }
  })

  test('输入文本的审计只记长度与指纹，不含明文', async () => {
    // Given 正常驱动
    const harness = createHarness()
    try {
      // When 输入一段敏感文本
      const result = await runTool(harness, { action: 'type_text', text: '我的密码是 hunter2' })
      // Then 成功且返回体不含明文
      expect(result.ok).toBe(true)
      expect(JSON.stringify(result)).not.toContain('hunter2')
      // And 审计只有长度与指纹
      expect(harness.audits[0]?.textLength).toBe(13)
      expect(harness.audits[0]?.textFingerprint).toBe('fp-13')
      expect(JSON.stringify(harness.audits)).not.toContain('hunter2')
      // And 悬浮窗标签也只出现长度
      expect(harness.previews[0]?.actionLabel).toBe('正在输入文本（13 字）')
    } finally {
      harness.cleanup()
    }
  })

  test('驱动返回失败时错误被透传并写入审计', async () => {
    // Given 一个总是失败的点击实现
    const driver = createFakeDriver({
      clickMouse: () => ({ ok: false, error: 'user32 未能投递鼠标事件' }),
    })
    const harness = createHarness({ driver })
    try {
      // When 点击
      const result = await runTool(harness, { action: 'click', x: 1, y: 1 })
      // Then 返回驱动错误且审计记为 error
      expect(result.ok).toBe(false)
      expect(result.text).toBe('user32 未能投递鼠标事件')
      expect(harness.audits[0]).toMatchObject({ action: 'click', result: 'error', error: 'user32 未能投递鼠标事件' })
    } finally {
      harness.cleanup()
    }
  })

  test('驱动抛出异常时被捕获为可读错误而不是崩溃', async () => {
    // Given 一个会抛异常的驱动
    const driver = createFakeDriver({
      typeText: () => {
        throw new Error('原生崩溃')
      },
    })
    const harness = createHarness({ driver })
    try {
      // When 输入文本
      const result = await runTool(harness, { action: 'type_text', text: 'abc' })
      // Then 得到包装后的可读错误
      expect(result.ok).toBe(false)
      expect(result.text).toContain('驱动执行异常')
      expect(result.text).toContain('原生崩溃')
      expect(harness.audits[0]?.result).toBe('error')
    } finally {
      harness.cleanup()
    }
  })

  test('聚焦窗口失败时错误原样返回', async () => {
    // Given 找不到目标窗口的驱动
    const driver = createFakeDriver({
      focusWindow: () => ({ ok: false, error: '未找到标题包含「微信」的可见窗口' }),
    })
    const harness = createHarness({ driver })
    try {
      // When 聚焦窗口
      const result = await runTool(harness, { action: 'focus_window', windowTitle: '微信' })
      // Then 返回驱动给出的中文说明
      expect(result.ok).toBe(false)
      expect(result.text).toContain('未找到标题包含「微信」的可见窗口')
    } finally {
      harness.cleanup()
    }
  })

  test('截图返回保存路径、尺寸与截图方式，并同步更新悬浮窗', async () => {
    // Given 正常驱动
    const harness = createHarness()
    try {
      // When 截图
      const result = await runTool(harness, { action: 'screenshot' })
      // Then 文本与数据里都有路径和尺寸
      expect(result.ok).toBe(true)
      expect(result.text).toContain('screenshot.png')
      expect(result.text).toContain('fake-capture')
      const data = result.data as { path: string; width: number; height: number; source: string }
      expect(data.width).toBe(1920)
      expect(data.height).toBe(1080)
      expect(data.source).toBe('fake-capture')
      // And 文件确实落盘
      expect(harness.readScreenshot()).toEqual(new Uint8Array([1, 2, 3, 4]))
      // And 悬浮窗收到 data URL
      expect(harness.previews[0]?.screenshotDataUrl).toBe('data:image/png;base64,4')
      expect(harness.previews[0]?.actionLabel).toBe('正在截取屏幕')
      // And 截图写入审计
      expect(harness.audits[0]?.action).toBe('screenshot')
    } finally {
      harness.cleanup()
    }
  })

  test('枚举窗口返回标题、位置与前台标记', async () => {
    // Given 正常驱动
    const harness = createHarness()
    try {
      // When 枚举窗口
      const result = await runTool(harness, { action: 'list_windows' })
      // Then 返回窗口清单
      expect(result.ok).toBe(true)
      const data = result.data as { count: number; windows: Array<{ title: string; isForeground: boolean }> }
      expect(data.count).toBe(1)
      expect(data.windows[0]?.title).toBe('无标题 - 记事本')
      expect(data.windows[0]?.isForeground).toBe(true)
      // And 观察类动作不写审计
      expect(harness.audits).toEqual([])
    } finally {
      harness.cleanup()
    }
  })

  test('按键组合的审计记录组合串而不是逐个按键', async () => {
    // Given 正常驱动
    const harness = createHarness()
    try {
      // When 按下 ctrl+alt+delete
      const result = await runTool(harness, { action: 'press_key', key: 'delete', modifiers: 'ctrl+alt' })
      // Then 返回与审计里都是规范组合串
      expect(result.ok).toBe(true)
      expect(result.text).toContain('ctrl+alt+delete')
      expect(harness.audits[0]).toMatchObject({ action: 'press_key', key: 'delete', modifiers: 'ctrl+alt+delete' })
    } finally {
      harness.cleanup()
    }
  })
})

describe('Computer Use 执行链路：经验沉淀与召回（v0.21.25 对齐）', () => {
  test('保存经验后可列表查看并按名召回', async () => {
    // Given 正常驱动
    const harness = createHarness()
    try {
      // When 保存一条经验
      const saved = await runTool(harness, {
        action: 'save_experience',
        name: '回复微信消息',
        app: '微信',
        steps: [
          { action: 'focus_window', description: '聚焦微信' },
          { action: 'click', description: '点击输入框' },
          { action: 'type_text', description: '输入内容' },
        ],
      })
      // Then 返回保存说明
      expect(saved.ok).toBe(true)
      expect(saved.text).toContain('回复微信消息')
      expect(saved.text).toContain('3 步')
      // When 列出经验
      const listed = await runTool(harness, { action: 'list_experiences' })
      // Then 摘要里带名称、应用与步骤数
      expect(listed.ok).toBe(true)
      expect(listed.text).toContain('回复微信消息')
      expect(listed.text).toContain('微信')
      // When 召回经验
      const recalled = await runTool(harness, { action: 'recall_experience', name: '回复微信消息' })
      // Then 返回完整步骤描述
      expect(recalled.ok).toBe(true)
      expect(recalled.text).toContain('聚焦微信')
      expect(recalled.text).toContain('点击输入框')
      // And 召回不占用副作用动作额度
      expect(harness.limiter.used).toBe(0)
    } finally {
      harness.cleanup()
    }
  })

  test('召回不存在的经验时返回现有候选名称', async () => {
    // Given 已有一条经验
    const harness = createHarness()
    try {
      await runTool(harness, { action: 'save_experience', name: '填表单', app: 'Chrome', steps: [{ action: 'click', description: '点击提交' }] })
      // When 召回一个不存在的名称
      const result = await runTool(harness, { action: 'recall_experience', name: '不存在' })
      // Then 失败但列出候选
      expect(result.ok).toBe(false)
      expect(result.text).toContain('填表单')
    } finally {
      harness.cleanup()
    }
  })

  test('没有任何经验时列表给出引导文案', async () => {
    // Given 空存储
    const harness = createHarness()
    try {
      // When 列出经验
      const result = await runTool(harness, { action: 'list_experiences' })
      // Then 提示可以用 save_experience 沉淀
      expect(result.ok).toBe(true)
      expect(result.text).toContain('save_experience')
    } finally {
      harness.cleanup()
    }
  })
})

describe('Computer Use 执行链路：stop 动作（v0.21.25 对齐）', () => {
  test('Agent 调用 stop 后置位急停并刷新悬浮窗', async () => {
    // Given 正常驱动
    const harness = createHarness()
    try {
      // When 调用 stop
      const result = await runTool(harness, { action: 'stop' })
      // Then 成功、状态置位、悬浮窗显示已停止
      expect(result.ok).toBe(true)
      expect(result.text).toContain('已停止')
      expect(harness.stopController.isStopped()).toBe(true)
      expect(harness.previews[0]).toMatchObject({ actionLabel: '已停止 Computer Use', stopped: true })
      // And stop 不占用副作用额度、不写审计
      expect(harness.limiter.used).toBe(0)
      expect(harness.audits).toEqual([])
    } finally {
      harness.cleanup()
    }
  })
})

describe('Computer Use 执行链路：异步驱动（Electron 注入辅助进程）', () => {
  test('Given 驱动方法返回 Promise When 点击与枚举窗口 Then 等待结果并按正常链路返回', async () => {
    // Given 所有动作都异步返回的驱动（模拟 Electron 主进程经辅助进程注入）
    const asyncDriver = createFakeDriver({
      listWindows: async () => ({
        ok: true,
        data: [{
          handle: 'hwnd-2',
          title: '异步窗口',
          x: 1,
          y: 2,
          width: 300,
          height: 200,
          isForeground: false,
        }],
      }),
      clickMouse: async () => ({ ok: true, data: undefined }),
    })
    const harness = createHarness({ driver: asyncDriver })
    try {
      // When 依次枚举窗口并点击
      const listed = await runTool(harness, { action: 'list_windows' })
      const clicked = await runTool(harness, { action: 'click', x: 10, y: 20 })
      // Then 两次都拿到成功结果，说明执行链正确等待了 Promise
      expect(listed.ok).toBe(true)
      expect(listed.text).toContain('共 1 个可见窗口')
      expect(clicked.ok).toBe(true)
      expect(clicked.text).toContain('(10, 20)')
    } finally {
      harness.cleanup()
    }
  })

  test('Given 异步驱动 reject When 执行动作 Then 转成可读错误而不是抛异常', async () => {
    // Given 点击时抛错的异步驱动
    const failingDriver = createFakeDriver({
      clickMouse: async () => {
        throw new Error('辅助进程通道已断开')
      },
    })
    const harness = createHarness({ driver: failingDriver })
    try {
      // When 执行点击
      const result = await runTool(harness, { action: 'click', x: 5, y: 6 })
      // Then 得到 ok:false 与可读错误
      expect(result.ok).toBe(false)
      expect(result.text).toContain('辅助进程通道已断开')
    } finally {
      harness.cleanup()
    }
  })
})
