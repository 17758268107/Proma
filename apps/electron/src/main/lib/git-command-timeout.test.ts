import { describe, expect, test } from 'bun:test'
import {
  GIT_COMMAND_RUN_PATH_TIMEOUT_MS,
  GIT_COMMAND_TIMEOUT_MS,
  resolveGitCommandTimeoutMs,
} from './git-command-timeout'

describe('git 命令超时策略（v0.23.34 对齐）', () => {
  test('Given 未指定超时 When 解析 Then 使用 10 秒默认值', () => {
    expect(resolveGitCommandTimeoutMs()).toBe(GIT_COMMAND_TIMEOUT_MS)
    expect(GIT_COMMAND_TIMEOUT_MS).toBe(10_000)
  })

  test('Given 对话启动路径 When 解析 Then 上限为 3 秒', () => {
    expect(GIT_COMMAND_RUN_PATH_TIMEOUT_MS).toBe(3_000)
    expect(resolveGitCommandTimeoutMs(GIT_COMMAND_RUN_PATH_TIMEOUT_MS)).toBe(3_000)
  })

  test('Given 显式正数超时 When 解析 Then 按传入值生效', () => {
    expect(resolveGitCommandTimeoutMs(1_500)).toBe(1_500)
    expect(resolveGitCommandTimeoutMs(60_000)).toBe(60_000)
  })

  test('Given 非法超时 When 解析 Then 回退默认值避免命令永久挂起', () => {
    expect(resolveGitCommandTimeoutMs(0)).toBe(GIT_COMMAND_TIMEOUT_MS)
    expect(resolveGitCommandTimeoutMs(-1)).toBe(GIT_COMMAND_TIMEOUT_MS)
    expect(resolveGitCommandTimeoutMs(Number.NaN)).toBe(GIT_COMMAND_TIMEOUT_MS)
    expect(resolveGitCommandTimeoutMs(Number.POSITIVE_INFINITY)).toBe(GIT_COMMAND_TIMEOUT_MS)
  })
})
