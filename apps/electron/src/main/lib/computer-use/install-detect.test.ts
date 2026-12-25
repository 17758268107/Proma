/**
 * install-detect 单测：只验证纯映射与注入依赖后的检测流程，
 * 不触碰真实文件系统与真实驱动（driver / executablePath / now 全部注入）。
 */

import { expect, test } from 'bun:test'
import {
  detectComputerUseInstall,
  mapComputerUseInstallSignals,
  normalizeInstallDetail,
  readComputerUseHelperVersion,
} from './install-detect'
import type { ComputerUseInstallSignals } from './install-detect'
import type { ComputerUsePermissionStatus } from '@proma/shared'
import type { ComputerUseDriver } from './types'

type DetectDriverStub = Pick<ComputerUseDriver, 'isSupported' | 'listWindows' | 'permissionStatus'>

/** 构造一份「win32 已装好、握手成功、权限齐备」的基准信号，按需覆盖。 */
function baseSignals(overrides: Partial<ComputerUseInstallSignals> = {}): ComputerUseInstallSignals {
  return {
    platform: 'win32',
    executablePath: 'C:\\app\\resources\\bin\\computer-use-helper.exe',
    expectedPaths: ['C:\\app\\resources\\bin\\computer-use-helper.exe'],
    directDriverReady: false,
    probe: { ok: true },
    requiredPermissionDenied: false,
    requiredPermissionUnknown: false,
    checkedAt: 1000,
    ...overrides,
  }
}

function permissionStatus(state: 'granted' | 'denied' | 'unknown'): ComputerUsePermissionStatus {
  return {
    platform: 'win32',
    supported: true,
    summary: '',
    checks: [
      { key: 'accessibility', label: '辅助功能', required: true, state, guidance: '' },
    ],
  }
}

function stubDriver(overrides: Partial<DetectDriverStub> = {}): DetectDriverStub {
  return {
    isSupported: () => false,
    listWindows: () => ({ ok: true, data: [] }),
    permissionStatus: () => permissionStatus('granted'),
    ...overrides,
  }
}

// ===== mapComputerUseInstallSignals：6 态映射 =====

test('平台不在支持矩阵 → unsupported，且带 Linux 实验性说明', () => {
  const info = mapComputerUseInstallSignals(baseSignals({ platform: 'linux' }))
  expect(info.status).toBe('unsupported')
  expect(info.detail).toContain('Linux')
})

test('辅助进程不存在且驱动不可直接注入 → notInstalled，detail 列出期望路径', () => {
  const info = mapComputerUseInstallSignals(baseSignals({
    executablePath: null,
    expectedPaths: ['C:\\a\\helper.exe', 'C:\\b\\helper.exe'],
  }))
  expect(info.status).toBe('notInstalled')
  expect(info.executablePath).toBeUndefined()
  expect(info.detail).toContain('C:\\a\\helper.exe')
  expect(info.detail).toContain('C:\\b\\helper.exe')
})

test('辅助进程不存在但驱动可直接注入（Bun 运行时）→ 继续走握手而非 notInstalled', () => {
  const info = mapComputerUseInstallSignals(baseSignals({ executablePath: null, directDriverReady: true }))
  expect(info.status).toBe('installed')
  expect(info.executablePath).toBeUndefined()
})

test('握手失败 → checkFailed，detail 为真实错误摘要', () => {
  const info = mapComputerUseInstallSignals(baseSignals({ probe: { ok: false, error: 'helper 进程退出，code=1' } }))
  expect(info.status).toBe('checkFailed')
  expect(info.detail).toContain('helper 进程退出')
})

test('必需权限 denied → needsCheck（授权提示）', () => {
  const info = mapComputerUseInstallSignals(baseSignals({ requiredPermissionDenied: true }))
  expect(info.status).toBe('needsCheck')
  expect(info.detail).toContain('系统权限未授予')
})

test('必需权限无法判定 → needsCheck（复检提示）', () => {
  const info = mapComputerUseInstallSignals(baseSignals({ requiredPermissionUnknown: true }))
  expect(info.status).toBe('needsCheck')
  expect(info.detail).toContain('无法确认系统权限状态')
})

test('握手成功且权限齐备 → installed，version 原样透传', () => {
  const info = mapComputerUseInstallSignals(baseSignals({ version: '0.3.1' }))
  expect(info.status).toBe('installed')
  expect(info.version).toBe('0.3.1')
  expect(info.executablePath).toBe('C:\\app\\resources\\bin\\computer-use-helper.exe')
  expect(info.checkedAt).toBe(1000)
})

// ===== normalizeInstallDetail / readComputerUseHelperVersion =====

test('normalizeInstallDetail 单行化、截断与空值处理', () => {
  expect(normalizeInstallDetail(undefined)).toBeUndefined()
  expect(normalizeInstallDetail('  \n ')).toBeUndefined()
  expect(normalizeInstallDetail('错误 A\n   错误 B')).toBe('错误 A 错误 B')
  expect(normalizeInstallDetail('x'.repeat(500))).toBe(`${'x'.repeat(400)}…`)
})

test('readComputerUseHelperVersion：无路径或文件不存在 → undefined（严禁编造版本）', () => {
  expect(readComputerUseHelperVersion(null)).toBeUndefined()
  expect(readComputerUseHelperVersion('C:\\definitely\\not\\here\\computer-use-helper.exe')).toBeUndefined()
})

// ===== detectComputerUseInstall：注入依赖后的流程分支 =====

test('detect：不支持平台直接 unsupported，不触碰驱动', async () => {
  const info = await detectComputerUseInstall({ platform: 'linux', now: () => 42 })
  expect(info.status).toBe('unsupported')
  expect(info.checkedAt).toBe(42)
})

test('detect：辅助进程缺失 → notInstalled 且 detail 含期望位置', async () => {
  let listWindowsCalls = 0
  const info = await detectComputerUseInstall({
    platform: 'win32',
    executablePath: null,
    driver: stubDriver({ listWindows: () => { listWindowsCalls += 1; return { ok: true, data: [] } } }),
    now: () => 7,
  })
  expect(info.status).toBe('notInstalled')
  expect(info.detail).toContain('期望位置')
  expect(listWindowsCalls).toBe(0)
})

test('detect：握手超时 → checkFailed（真实错误摘要）', async () => {
  const info = await detectComputerUseInstall({
    platform: 'win32',
    executablePath: 'C:\\app\\resources\\bin\\computer-use-helper.exe',
    driver: stubDriver({ listWindows: () => new Promise(() => {}) as never }),
    timeoutMs: 20,
    now: () => 99,
  })
  expect(info.status).toBe('checkFailed')
  expect(info.detail).toContain('握手探测超时')
})

test('detect：权限探测抛错按无法判定处理 → needsCheck', async () => {
  const info = await detectComputerUseInstall({
    platform: 'win32',
    executablePath: 'C:\\app\\resources\\bin\\computer-use-helper.exe',
    driver: stubDriver({
      permissionStatus: () => { throw new Error('权限探测失败') },
    }),
    now: () => 5,
  })
  expect(info.status).toBe('needsCheck')
  expect(info.detail).toContain('无法确认系统权限状态')
})

test('detect：一切就绪 → installed，version 取真实来源（此处文件不存在为 undefined）', async () => {
  const info = await detectComputerUseInstall({
    platform: 'win32',
    executablePath: 'C:\\app\\resources\\bin\\computer-use-helper.exe',
    driver: stubDriver(),
    now: () => 12345,
  })
  expect(info.status).toBe('installed')
  expect(info.version).toBeUndefined()
  expect(info.executablePath).toBe('C:\\app\\resources\\bin\\computer-use-helper.exe')
  expect(info.checkedAt).toBe(12345)
})
