import { describe, expect, test } from 'bun:test'
import { isRequestTooLarge } from './bot-model-images'

describe('Bot 模型图片 413 判定', () => {
  test('Given 错误文案含 413 When 判定 Then 为真', () => {
    expect(isRequestTooLarge('HTTP 413: Payload Too Large')).toBe(true)
    expect(isRequestTooLarge('upstream: 413: 请求体超限')).toBe(true)
    expect(isRequestTooLarge('API error (413): too large')).toBe(true)
  })

  test('Given 错误文案含超限字样 When 判定 Then 为真', () => {
    expect(isRequestTooLarge('request entity too large')).toBe(true)
    expect(isRequestTooLarge('Content Too Large')).toBe(true)
  })

  test('Given 普通错误 When 判定 Then 为假', () => {
    expect(isRequestTooLarge('model overloaded')).toBe(false)
    expect(isRequestTooLarge('')).toBe(false)
    expect(isRequestTooLarge(undefined as unknown as string)).toBe(false)
  })
})
