/**
 * api-key-store 纯逻辑单测
 *
 * 只覆盖不碰磁盘的部分：格式、哈希比对、限额判定、掩码与访问决策。
 * 落盘读写由 `readJsonFileSafe` / `writeJsonFileAtomic` 负责，这里不起真实文件。
 */

import { describe, expect, test } from 'bun:test'
import {
  OPEN_API_KEY_PREFIX,
  evaluateApiKeyAccess,
  generateApiKeyPlaintext,
  hashApiKey,
  maskApiKey,
  type LocalApiKeyRecord,
} from './api-key-store'

/** 生成一条可控的密钥记录，便于逐条测试访问决策。 */
function makeRecord(overrides: Partial<LocalApiKeyRecord> = {}): LocalApiKeyRecord {
  return {
    id: 'key-test',
    name: '测试密钥',
    keyHash: hashApiKey('proma_local_placeholder'),
    masked: 'proma_local_abcd…wxyz',
    createdAt: 1_700_000_000_000,
    enabled: true,
    usedRequests: 0,
    usedTokens: 0,
    usageReported: false,
    ...overrides,
  }
}

describe('generateApiKeyPlaintext', () => {
  test('使用 proma_local_ 前缀且随机段至少 32 位 base62', () => {
    const plaintext = generateApiKeyPlaintext()
    expect(plaintext.startsWith(OPEN_API_KEY_PREFIX)).toBe(true)
    const randomPart = plaintext.slice(OPEN_API_KEY_PREFIX.length)
    expect(randomPart.length).toBeGreaterThanOrEqual(32)
    expect(/^[0-9a-zA-Z]+$/.test(randomPart)).toBe(true)
  })

  test('两次生成不重复', () => {
    expect(generateApiKeyPlaintext()).not.toBe(generateApiKeyPlaintext())
  })

  test('支持注入随机源（便于测试与后续复用）', () => {
    const plaintext = generateApiKeyPlaintext(() => Buffer.alloc(40, 0))
    const randomPart = plaintext.slice(OPEN_API_KEY_PREFIX.length)
    // 全 0 随机源必然得到全 0 字符，可稳定断言
    expect(randomPart).toBe('0'.repeat(40))
  })
})

describe('hashApiKey / maskApiKey', () => {
  test('哈希是 64 位十六进制且对同一输入稳定', () => {
    const first = hashApiKey('proma_local_abc')
    expect(/^[0-9a-f]{64}$/.test(first)).toBe(true)
    expect(hashApiKey('proma_local_abc')).toBe(first)
    expect(hashApiKey('proma_local_abd')).not.toBe(first)
  })

  test('掩码保留前缀与首尾片段，中间用省略号', () => {
    const masked = maskApiKey('proma_local_AAAAAAAAAAAAAAAAAAAAABBBBBBBBBBBBBBBBBBBBB')
    expect(masked.startsWith('proma_local_AAAA')).toBe(true)
    expect(masked.endsWith('BBBB')).toBe(true)
    expect(masked).toContain('…')
    // 掩码不能泄露中间随机段
    expect(masked.length).toBeLessThan('proma_local_AAAAAAAAAAAAAAAAAAAAABBBBBBBBBBBBBBBBBBBBB'.length)
  })

  test('掩码里绝不含完整明文', () => {
    const plaintext = generateApiKeyPlaintext()
    expect(maskApiKey(plaintext)).not.toBe(plaintext)
  })
})

describe('evaluateApiKeyAccess', () => {
  const now = 1_800_000_000_000

  test('启用且未超额时放行', () => {
    expect(evaluateApiKeyAccess(makeRecord(), now)).toEqual({ allowed: true, status: 200 })
  })

  test('已注销优先返回 403 key_revoked', () => {
    const decision = evaluateApiKeyAccess(makeRecord({ enabled: false, revokedAt: now }), now)
    expect(decision.allowed).toBe(false)
    expect(decision.status).toBe(403)
    if (!decision.allowed) expect(decision.type).toBe('key_revoked')
  })

  test('仅停用返回 403 key_disabled', () => {
    const decision = evaluateApiKeyAccess(makeRecord({ enabled: false }), now)
    expect(decision.status).toBe(403)
    if (!decision.allowed) expect(decision.type).toBe('key_disabled')
  })

  test('请求数达到上限返回 429', () => {
    const decision = evaluateApiKeyAccess(makeRecord({ requestLimit: 3, usedRequests: 3 }), now)
    expect(decision.status).toBe(429)
    if (!decision.allowed) expect(decision.type).toBe('key_request_limit_exceeded')
  })

  test('token 达到上限返回 429', () => {
    const decision = evaluateApiKeyAccess(makeRecord({ tokenLimit: 100, usedTokens: 120 }), now)
    expect(decision.status).toBe(429)
    if (!decision.allowed) expect(decision.type).toBe('key_token_limit_exceeded')
  })

  test('未设限额时永不超额', () => {
    const decision = evaluateApiKeyAccess(makeRecord({ usedRequests: 99_999, usedTokens: 9_999_999 }), now)
    expect(decision.allowed).toBe(true)
  })
})
