import { describe, expect, test } from 'bun:test'
import { buildNarrationPrompt } from './agent-prompt-builder'

describe('Agent 过程表述模式提示词（v0.22.x 商业版对齐）', () => {
  test('Given 会话未设置模式 When 构建提示词 Then 按效率模式处理，不出现解释模式的阶段说明要求', () => {
    const prompt = buildNarrationPrompt(undefined)
    expect(prompt).toContain('过程表述（效率模式）')
    expect(prompt).toContain('不做阶段性解释')
    expect(prompt).not.toContain('解释模式')
  })

  test('Given 效率模式 When 构建提示词 Then 明确要求不预告工具调用、不复述已完成步骤', () => {
    const prompt = buildNarrationPrompt('efficient')
    expect(prompt).toContain('效率模式')
    expect(prompt).toContain('不逐个预告工具调用')
    expect(prompt).toContain('结束时给出结果摘要')
  })

  test('Given 解释模式 When 构建提示词 Then 要求在重要阶段前说明要做什么并解释关键决策', () => {
    const prompt = buildNarrationPrompt('explanatory')
    expect(prompt).toContain('过程表述（解释模式）')
    expect(prompt).toContain('在可规划的重要阶段开始前')
    expect(prompt).toContain('关键决策')
  })

  test('Given 任一模式 When 构建提示词 Then 都声明只改变表述量、不影响工具调用与实际产出', () => {
    // 两种模式的共同契约：表述多寡与执行行为解耦，避免模型误以为可以跳过工具调用。
    for (const mode of ['efficient', 'explanatory'] as const) {
      const prompt = buildNarrationPrompt(mode)
      expect(prompt).toContain('不影响工具调用')
      expect(prompt).toContain('实际产出')
    }
  })

  test('Given 解释模式 When 构建提示词 Then 同时约束说明要保持简短，避免退化为逐 token 流水账', () => {
    const prompt = buildNarrationPrompt('explanatory')
    expect(prompt).toContain('保持简短')
    expect(prompt).toContain('不复述已完成步骤')
  })
})
