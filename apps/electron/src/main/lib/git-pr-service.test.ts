/**
 * 会话 PR 状态解析测试（v0.22.28）
 *
 * 只测纯函数：gh 输出解析、状态归一、同分支多 PR 取最新、脏数据降级。
 */

import { describe, expect, test } from 'bun:test'
import { parsePrListOutput } from './git-pr-service'

describe('PR 状态解析', () => {
  test('Given 单条 open PR When 解析 Then 返回完整字段', () => {
    const stdout = JSON.stringify([{
      number: 42,
      title: 'feat: 支持交付物卡',
      state: 'OPEN',
      url: 'https://github.com/proma-ai/Proma/pull/42',
      isDraft: false,
      headRefName: 'feature/deliverables',
    }])
    const status = parsePrListOutput(stdout, 'feature/deliverables')
    expect(status).toEqual({
      number: 42,
      title: 'feat: 支持交付物卡',
      state: 'open',
      url: 'https://github.com/proma-ai/Proma/pull/42',
      isDraft: false,
      headRefName: 'feature/deliverables',
    })
  })

  test('Given 同分支多条 PR When 解析 Then 取编号最大的一条', () => {
    const stdout = JSON.stringify([
      { number: 10, title: '旧 PR', state: 'CLOSED', url: 'u1', isDraft: false, headRefName: 'b' },
      { number: 31, title: '新 PR', state: 'MERGED', url: 'u2', isDraft: false, headRefName: 'b' },
      { number: 22, title: '中 PR', state: 'OPEN', url: 'u3', isDraft: true, headRefName: 'b' },
    ])
    const status = parsePrListOutput(stdout, 'b')
    expect(status?.number).toBe(31)
    expect(status?.state).toBe('merged')
  })

  test('Given 草稿 PR When 解析 Then 保留 isDraft 标记', () => {
    const stdout = JSON.stringify([{ number: 7, title: 'WIP', state: 'OPEN', url: 'u', isDraft: true, headRefName: 'b' }])
    expect(parsePrListOutput(stdout, 'b')?.isDraft).toBe(true)
  })

  test('Given 其它分支的 PR When 解析 Then 被过滤', () => {
    const stdout = JSON.stringify([{ number: 5, title: '别人的', state: 'OPEN', url: 'u', isDraft: false, headRefName: 'other' }])
    expect(parsePrListOutput(stdout, 'mine')).toBeNull()
  })

  test('Given 空数组或空输出 When 解析 Then 返回 null', () => {
    expect(parsePrListOutput('[]', 'b')).toBeNull()
    expect(parsePrListOutput('', 'b')).toBeNull()
  })

  test('Given 非法 JSON When 解析 Then 安全降级为 null', () => {
    expect(parsePrListOutput('not json at all', 'b')).toBeNull()
    expect(parsePrListOutput('{"object": true}', 'b')).toBeNull()
  })

  test('Given 字段缺失的条目 When 解析 Then 用兜底值', () => {
    const stdout = JSON.stringify([{ number: 9, state: 'OPEN' }])
    const status = parsePrListOutput(stdout, 'b')
    expect(status?.title).toBe('PR #9')
    expect(status?.url).toBe('')
    expect(status?.headRefName).toBe('b')
  })

  test('Given 无意义编号 When 解析 Then 跳过该条', () => {
    const stdout = JSON.stringify([{ number: 0, title: 'x', state: 'OPEN', url: 'u', isDraft: false, headRefName: 'b' }])
    expect(parsePrListOutput(stdout, 'b')).toBeNull()
  })
})
