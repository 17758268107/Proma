import { describe, expect, test } from 'bun:test'
import { isModelUnavailableError, mapAgentErrorToTypedError } from './agent-error-utils'

describe('模型不可用错误引导', () => {
  test('Given 上游常见文案 When 判定模型不可用 Then 中英文与变体都能识别', () => {
    expect(isModelUnavailableError("The model 'gpt-9-turbo' does not exist.")).toBe(true)
    expect(isModelUnavailableError('model_not_found')).toBe(true)
    expect(isModelUnavailableError('No such model: claude-x')).toBe(true)
    expect(isModelUnavailableError('This model has been deprecated')).toBe(true)
    expect(isModelUnavailableError('该模型已下线，请选择其他模型')).toBe(true)
    expect(isModelUnavailableError('Incorrect model name specified')).toBe(true)
    expect(isModelUnavailableError('上游返回：不支持该模型 gpt-6')).toBe(true)
  })

  test('Given 无关错误 When 判定模型不可用 Then 不误判', () => {
    expect(isModelUnavailableError('Rate limit exceeded')).toBe(false)
    expect(isModelUnavailableError('prompt is too long')).toBe(false)
    expect(isModelUnavailableError('Invalid API key')).toBe(false)
    expect(isModelUnavailableError('')).toBe(false)
    expect(isModelUnavailableError(undefined)).toBe(false)
  })

  test('Given 模型不存在 When 映射为 TypedError Then 引导切换到最新可用模型', () => {
    const typed = mapAgentErrorToTypedError('model_not_found', '', 'The model gpt-9 does not exist.')

    expect(typed.code).toBe('invalid_model')
    expect(typed.title).toBe('模型已不可用')
    expect(typed.message).toContain('已被上游下线')
    expect(typed.actions[0]).toMatchObject({ action: 'select_model', label: '切换到最新可用模型' })
    expect(typed.canRetry).toBe(false)
    expect(typed.retryDelayMs).toBeUndefined()
  })

  test('Given 文本里带模型下线特征的其他错误 When 映射为 TypedError Then 同样升级为模型引导', () => {
    const typed = mapAgentErrorToTypedError('invalid_request', '模型不存在：claude-3-opus', '')

    expect(typed.code).toBe('invalid_model')
    expect(typed.actions.some((action) => action.action === 'select_model')).toBe(true)
    expect(typed.canRetry).toBe(false)
  })

  test('Given 可重试的限流错误 When 映射为 TypedError Then 仍走设置引导并保留重试', () => {
    const typed = mapAgentErrorToTypedError('rate_limit', '', 'Rate limit exceeded')

    expect(typed.code).toBe('rate_limited')
    expect(typed.actions[0]?.action).toBe('settings')
    expect(typed.actions.some((action) => action.action === 'retry')).toBe(true)
    expect(typed.canRetry).toBe(true)
    expect(typed.retryDelayMs).toBe(1000)
  })
})
