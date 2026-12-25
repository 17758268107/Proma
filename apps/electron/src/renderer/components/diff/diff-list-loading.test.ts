import { describe, expect, test } from 'bun:test'
import { shouldShowDiffSkeleton } from './diff-list-loading'

describe('改动区加载骨架（v0.23.0 对齐）', () => {
  test('Given 首次拉取未返回且是 Git 仓库 When 判断加载态 Then 显示骨架屏', () => {
    expect(shouldShowDiffSkeleton({ hasVisibleChanges: false, hasFetched: false, isGitRepo: true })).toBe(true)
  })

  test('Given 已有可见改动 When 判断加载态 Then 不显示骨架屏', () => {
    expect(shouldShowDiffSkeleton({ hasVisibleChanges: true, hasFetched: false, isGitRepo: true })).toBe(false)
  })

  test('Given 拉取已返回且仓库无改动 When 判断加载态 Then 走空状态而不是骨架', () => {
    expect(shouldShowDiffSkeleton({ hasVisibleChanges: false, hasFetched: true, isGitRepo: true })).toBe(false)
  })

  test('Given 目录不是 Git 仓库 When 判断加载态 Then 不显示骨架屏，避免永久加载错觉', () => {
    expect(shouldShowDiffSkeleton({ hasVisibleChanges: false, hasFetched: false, isGitRepo: false })).toBe(false)
  })
})
