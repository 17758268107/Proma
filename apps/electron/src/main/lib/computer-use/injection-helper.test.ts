import { afterEach, describe, expect, test } from 'bun:test'
import {
  INJECTION_HELPER_ENV_OVERRIDE,
  INJECTION_HELPER_INNER_ENV,
  INJECTION_HELPER_RESULT_PREFIX,
  isInjectionHelperAvailable,
  isInsideInjectionHelperProcess,
  parseInjectionHelperLine,
  resetInjectionHelperForTest,
  resolveInjectionHelperPath,
  sendInjectionCommand,
} from './injection-helper'

const originalOverride = process.env[INJECTION_HELPER_ENV_OVERRIDE]
const originalInner = process.env[INJECTION_HELPER_INNER_ENV]

afterEach(() => {
  if (originalOverride === undefined) delete process.env[INJECTION_HELPER_ENV_OVERRIDE]
  else process.env[INJECTION_HELPER_ENV_OVERRIDE] = originalOverride
  if (originalInner === undefined) delete process.env[INJECTION_HELPER_INNER_ENV]
  else process.env[INJECTION_HELPER_INNER_ENV] = originalInner
  resetInjectionHelperForTest()
})

describe('注入辅助进程协议解析（v0.21.25 运行时修复）', () => {
  test('Given 成功回包行 When 解析 Then 得到 id 与 data', () => {
    const line = `${INJECTION_HELPER_RESULT_PREFIX}${JSON.stringify({ id: 7, ok: true, data: { count: 2 } })}`
    const parsed = parseInjectionHelperLine(line)
    expect(parsed).not.toBeNull()
    expect(parsed?.id).toBe(7)
    expect(parsed?.result.ok).toBe(true)
    if (parsed?.result.ok) expect(parsed.result.data).toEqual({ count: 2 })
  })

  test('Given 失败回包行 When 解析 Then 保留中文错误', () => {
    const line = `${INJECTION_HELPER_RESULT_PREFIX}${JSON.stringify({ id: 3, ok: false, error: 'SetCursorPos 失败' })}`
    const parsed = parseInjectionHelperLine(line)
    expect(parsed?.result.ok).toBe(false)
    if (parsed && !parsed.result.ok) expect(parsed.result.error).toBe('SetCursorPos 失败')
  })

  test('Given 响应行前混有驱动日志 When 解析 Then 仍按前缀定位回包', () => {
    const line = `[Computer Use] 已加载 user32.dll${INJECTION_HELPER_RESULT_PREFIX}${JSON.stringify({ id: 1, ok: true, data: null })}`
    const parsed = parseInjectionHelperLine(line)
    expect(parsed?.id).toBe(1)
    expect(parsed?.result.ok).toBe(true)
  })

  test('Given 非响应行或损坏回包 When 解析 Then 返回 null 而不抛错', () => {
    expect(parseInjectionHelperLine('[Computer Use] 日志行')).toBeNull()
    expect(parseInjectionHelperLine(`${INJECTION_HELPER_RESULT_PREFIX}{不是 JSON`)).toBeNull()
    expect(parseInjectionHelperLine(`${INJECTION_HELPER_RESULT_PREFIX}${JSON.stringify({ id: 'x', ok: true })}`)).toBeNull()
    expect(parseInjectionHelperLine(`${INJECTION_HELPER_RESULT_PREFIX}${JSON.stringify({ id: 1 })}`)).toBeNull()
  })

  test('Given 缺失错误文案 When 解析 Then 给出可读兜底', () => {
    const line = `${INJECTION_HELPER_RESULT_PREFIX}${JSON.stringify({ id: 2, ok: false })}`
    const parsed = parseInjectionHelperLine(line)
    expect(parsed?.result.ok).toBe(false)
    if (parsed && !parsed.result.ok) expect(parsed.result.error.length).toBeGreaterThan(0)
  })
})

describe('注入辅助进程路径解析', () => {
  test('Given 显式环境变量指向存在的文件 When 解析 Then 优先采用该路径', () => {
    process.env[INJECTION_HELPER_ENV_OVERRIDE] = process.execPath
    expect(resolveInjectionHelperPath()).toBe(process.execPath)
    expect(isInjectionHelperAvailable()).toBe(true)
  })

  test('Given 环境变量指向不存在的文件 When 解析 Then 回落到默认候选或返回 null', () => {
    const missing = `${process.execPath}.不存在的辅助进程`
    process.env[INJECTION_HELPER_ENV_OVERRIDE] = missing
    const resolved = resolveInjectionHelperPath()
    expect(resolved).not.toBe(missing)
    if (resolved !== null) expect(resolved.length).toBeGreaterThan(0)
  })
})

describe('注入辅助进程调用门控', () => {
  test('Given 当前进程就是辅助进程 When 派发命令 Then 直接拒绝以防递归', async () => {
    process.env[INJECTION_HELPER_INNER_ENV] = '1'
    expect(isInsideInjectionHelperProcess()).toBe(true)
    const result = await sendInjectionCommand('listWindows')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain('不能再向自身派发')
  })

  test('Given 已构建辅助进程 When 枚举窗口并聚焦不存在的窗口 Then 真实往返返回窗口列表与可读错误', async () => {
    if (!isInjectionHelperAvailable()) {
      // 未执行 bun run build（或测试环境不是 Windows/macOS）时跳过真实进程校验
      return
    }
    const listed = await sendInjectionCommand<Array<{ title: string }>>('listWindows')
    expect(listed.ok).toBe(true)
    if (listed.ok) {
      expect(Array.isArray(listed.data)).toBe(true)
      for (const item of listed.data) expect(typeof item.title).toBe('string')
    }
    const focused = await sendInjectionCommand('focusWindow', { windowTitle: 'Proma 测试：绝对不存在的窗口标题 0x9f3' })
    expect(focused.ok).toBe(false)
    if (!focused.ok) expect(focused.error).toContain('没有找到')
  }, 30_000)
})
