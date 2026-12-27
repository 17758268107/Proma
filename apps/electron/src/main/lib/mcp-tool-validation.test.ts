import { describe, expect, it } from 'bun:test'
import { describeMcpDiagnostics } from './mcp-tool-validation'

describe('describeMcpDiagnostics（0.25.62 连接测试明细文案）', () => {
  it('无诊断返回空串', () => {
    expect(describeMcpDiagnostics(undefined)).toBe('')
    expect(describeMcpDiagnostics({ repaired: 0, skipped: 0, details: [] })).toBe('')
  })

  it('有诊断给出数量与明细', () => {
    const text = describeMcpDiagnostics({ repaired: 2, skipped: 1, details: ['a：已规范化工具名', 'b：参数结构无效，已跳过'] })
    expect(text).toContain('已修正 2 个、跳过 1 个工具定义')
    expect(text).toContain('a：已规范化工具名')
    expect(text).toContain('b：参数结构无效，已跳过')
    expect(text.startsWith('（')).toBe(true)
    expect(text.endsWith('）')).toBe(true)
  })

  it('明细超过 3 条只展示前 3 条并给出总条数', () => {
    const details = ['d1', 'd2', 'd3', 'd4', 'd5'].map((d, i) => `t${i}：${d}`)
    const text = describeMcpDiagnostics({ repaired: 3, skipped: 2, details })
    expect(text).toContain('d1')
    expect(text).toContain('d3')
    expect(text).not.toContain('d4')
    expect(text).toContain('等 5 条')
  })
})
