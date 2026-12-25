/**
 * Agent 终端复用策略测试（v0.23.62 Windows 终端复用）
 *
 * 覆盖：目录匹配优先、空闲判定、用户聚焦保护、cd 前缀、命令自带 cd、无候选新开。
 */

import { describe, expect, test } from 'bun:test'
import {
  AGENT_TERMINAL_IDLE_MS,
  commandAlreadyChangesDirectory,
  hasTerminalRunningWork,
  normalizeTerminalPath,
  pickReusableAgentTerminal,
  type AgentTerminalUsageRecord,
} from './agent-terminal-reuse'

function makeRecord(overrides: Partial<AgentTerminalUsageRecord> = {}): AgentTerminalUsageRecord {
  return {
    terminalId: overrides.terminalId ?? 't-1',
    cwd: overrides.cwd ?? 'C:\\work\\repo',
    status: overrides.status ?? 'running',
    lastCommandAt: overrides.lastCommandAt ?? 0,
    userFocused: overrides.userFocused ?? false,
    // 没有登记任务时不提供该字段，用来复现「改动前」的输入形状。
    ...(overrides.hasRunningWork === undefined ? {} : { hasRunningWork: overrides.hasRunningWork }),
  }
}

describe('终端路径归一化', () => {
  test('Given 反斜杠与结尾斜杠 When 归一化 Then 统一为斜杠且去尾', () => {
    expect(normalizeTerminalPath('C:\\work\\repo\\')).toBe('c:/work/repo')
    expect(normalizeTerminalPath('C:/work/repo')).toBe('c:/work/repo')
  })

  test('Given 仅大小写不同的盘符路径 When 归一化 Then 相等', () => {
    expect(normalizeTerminalPath('C:\\Work')).toBe(normalizeTerminalPath('c:\\work'))
  })

  test('Given 空输入 When 归一化 Then 返回空串', () => {
    expect(normalizeTerminalPath(undefined)).toBe('')
    expect(normalizeTerminalPath('  ')).toBe('')
  })
})

describe('命令目录切换检测', () => {
  test('Given cd/pushd/Set-Location 开头 When 检测 Then 视为自带切目录', () => {
    expect(commandAlreadyChangesDirectory('cd other && ls')).toBe(true)
    expect(commandAlreadyChangesDirectory('Set-Location D:\\x')).toBe(true)
    expect(commandAlreadyChangesDirectory('  pushd \\s')).toBe(true)
  })

  test('Given 普通命令 When 检测 Then 不误判', () => {
    expect(commandAlreadyChangesDirectory('npm test')).toBe(false)
    expect(commandAlreadyChangesDirectory('echo cd')).toBe(false)
  })
})

describe('空闲终端选择', () => {
  const now = 1_000_000

  test('Given 目录完全匹配的空闲终端 When 选择 Then 直接复用且不 cd', () => {
    const records = [makeRecord({ terminalId: 't-a', cwd: 'C:\\work\\repo', lastCommandAt: now - 10_000 })]
    const decision = pickReusableAgentTerminal(records, { cwd: 'C:\\work\\repo', command: 'npm test', now })
    expect(decision.terminal?.terminalId).toBe('t-a')
    expect(decision.cdTo).toBeNull()
    expect(decision.command).toBe('npm test')
  })

  test('Given 终端刚被使用（未过静默期）When 选择 Then 不复用，应新开', () => {
    const records = [makeRecord({ terminalId: 't-a', lastCommandAt: now - 100 })]
    const decision = pickReusableAgentTerminal(records, { cwd: 'C:\\work\\repo', command: 'npm test', now })
    expect(decision.terminal).toBeNull()
  })

  test('Given 从未执行过命令的终端 When 选择 Then 视为空闲可复用', () => {
    const records = [makeRecord({ terminalId: 't-fresh', cwd: 'C:\\other', lastCommandAt: 0 })]
    const decision = pickReusableAgentTerminal(records, { cwd: 'C:\\work\\repo', command: 'ls', now })
    expect(decision.terminal?.terminalId).toBe('t-fresh')
    expect(decision.command).toBe('cd C:\\work\\repo && ls')
  })

  test('Given 目录不同且命令不带 cd When 选择 Then 前置 cd 切目录', () => {
    const records = [makeRecord({ terminalId: 't-a', cwd: 'D:\\idle', lastCommandAt: now - 60_000 })]
    const decision = pickReusableAgentTerminal(records, { cwd: 'C:\\work\\repo', command: 'node build.js', now })
    expect(decision.terminal?.terminalId).toBe('t-a')
    expect(decision.cdTo).toBe('C:\\work\\repo')
    expect(decision.command).toBe('cd C:\\work\\repo && node build.js')
  })

  test('Given 命令自带 cd When 选择 Then 不叠加 cd 前缀', () => {
    const records = [makeRecord({ terminalId: 't-a', cwd: 'D:\\idle', lastCommandAt: now - 60_000 })]
    const decision = pickReusableAgentTerminal(records, { cwd: 'C:\\work\\repo', command: 'cd sub && ls', now })
    expect(decision.command).toBe('cd sub && ls')
    expect(decision.cdTo).toBeNull()
  })

  test('Given 终端被用户聚焦 When 选择 Then 不复用', () => {
    const records = [makeRecord({ terminalId: 't-a', userFocused: true, lastCommandAt: now - 60_000 })]
    const decision = pickReusableAgentTerminal(records, { cwd: 'C:\\work\\repo', command: 'ls', now })
    expect(decision.terminal).toBeNull()
  })

  test('Given 多终端混合状态 When 选择 Then 跳过退出/忙碌，选最旧空闲', () => {
    const records = [
      makeRecord({ terminalId: 't-exited', status: 'exited', lastCommandAt: now - 999_999 }),
      makeRecord({ terminalId: 't-busy', lastCommandAt: now - 10 }),
      makeRecord({ terminalId: 't-old', cwd: 'E:\\one', lastCommandAt: now - 30_000 }),
      makeRecord({ terminalId: 't-mid', cwd: 'F:\\two', lastCommandAt: now - 20_000 }),
    ]
    const decision = pickReusableAgentTerminal(records, { cwd: 'C:\\work\\repo', command: 'ls', now })
    expect(decision.terminal?.terminalId).toBe('t-old')
  })

  test('Given 没有 running 终端 When 选择 Then 新开', () => {
    expect(pickReusableAgentTerminal([], { cwd: 'C:\\x', command: 'ls', now }).terminal).toBeNull()
  })

  test('Given 含空格目录 When 复用 Then cd 目标加引号', () => {
    const records = [makeRecord({ terminalId: 't-a', cwd: 'D:\\idle', lastCommandAt: now - 60_000 })]
    const decision = pickReusableAgentTerminal(records, { cwd: 'C:\\Program Files\\app', command: 'ls', now })
    expect(decision.command).toBe('cd "C:\\Program Files\\app" && ls')
  })

  test('Given 默认静默期常量 When 引用 Then 为 1.5 秒', () => {
    expect(AGENT_TERMINAL_IDLE_MS).toBe(1500)
  })
})

describe('有后台活的终端不参与复用', () => {
  const now = 1_000_000

  test('Given 唯一空闲终端仍有运行中任务 When 选择 Then 新开而不复用', () => {
    const records = [makeRecord({ terminalId: 't-live', cwd: 'C:\\work\\repo', lastCommandAt: now - 60_000, hasRunningWork: true })]
    const decision = pickReusableAgentTerminal(records, { cwd: 'C:\\work\\repo', command: 'ls', now })
    expect(decision.terminal).toBeNull()
  })

  test('Given 精确目录命中的终端被后台活占住 When 选择 Then 也不复用该终端', () => {
    const records = [
      makeRecord({ terminalId: 't-live', cwd: 'C:\\work\\repo', lastCommandAt: now - 60_000, hasRunningWork: true }),
      makeRecord({ terminalId: 't-idle', cwd: 'E:\\other', lastCommandAt: now - 30_000 }),
    ]
    const decision = pickReusableAgentTerminal(records, { cwd: 'C:\\work\\repo', command: 'ls', now })
    expect(decision.terminal?.terminalId).toBe('t-idle')
    expect(decision.command).toBe('cd C:\\work\\repo && ls')
  })

  test('Given 有 running 任务时后台活终端被跳过、无任务时判定与改前一致 When 对照 Then 只多排除被占终端', () => {
    const base = [
      makeRecord({ terminalId: 't-old', cwd: 'E:\\one', lastCommandAt: now - 40_000 }),
      makeRecord({ terminalId: 't-mid', cwd: 'F:\\two', lastCommandAt: now - 20_000 }),
    ]
    // 与改动前完全一致的输入（没有登记任务，hasRunningWork 缺省）。
    const before = pickReusableAgentTerminal(base, { cwd: 'Z:\\elsewhere', command: 'ls', now })
    expect(before.terminal?.terminalId).toBe('t-old')
    // 同一批终端，只把 t-old 标成有后台活；除跳过它之外，选择与 cd 结果不变。
    const withWork = base.map((record) => (
      record.terminalId === 't-old' ? { ...record, hasRunningWork: true } : record
    ))
    const after = pickReusableAgentTerminal(withWork, { cwd: 'Z:\\elsewhere', command: 'ls', now })
    expect(after.terminal?.terminalId).toBe('t-mid')
    expect(after.command).toBe(before.command)
    // 全部空闲时显式写 false 也必须与缺省（没有登记任务）一致。
    const allIdle = withWork.map((record) => ({ ...record, hasRunningWork: false }))
    const explicitIdle = pickReusableAgentTerminal(allIdle, { cwd: 'Z:\\elsewhere', command: 'ls', now })
    expect(explicitIdle.terminal?.terminalId).toBe(before.terminal?.terminalId)
    expect(explicitIdle.command).toBe(before.command)
  })

  test('Given 判定入口 When 未提供后台活信号 Then 一律视为可回收', () => {
    expect(hasTerminalRunningWork(makeRecord())).toBe(false)
    expect(hasTerminalRunningWork(makeRecord({ hasRunningWork: false }))).toBe(false)
    expect(hasTerminalRunningWork(makeRecord({ hasRunningWork: true }))).toBe(true)
  })
})
