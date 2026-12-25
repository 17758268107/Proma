/**
 * 本地开放 API 密钥存储
 *
 * 商业版的「API Keys」页由云端账户签发；开源版没有云端，这里做本地等价物：
 * - 明文密钥只在 createKey 的那一次返回给 UI，之后任何地方都拿不到；
 * - 落盘（`<PROMA_CONFIG_DIR>/open-api-keys.json`）只存 sha256 哈希 + 元数据，
 *   绝不写入明文，也不写进 settings.json；
 * - 元数据文件复用仓库既有的原子写 / 容错读（writeJsonFileAtomic / readJsonFileSafe）。
 *
 * Windows 下不额外折腾 ACL：文件位于用户配置目录内，权限由目录继承。
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { join } from 'node:path'
import { getConfigDir } from './config-paths'
import { readJsonFileSafe, writeJsonFileAtomic } from './safe-file'

/** 本地密钥前缀，便于和云端 `sk-` 密钥一眼区分。 */
export const OPEN_API_KEY_PREFIX = 'proma_local_'

/** 随机段长度（base62 字符数），40 位 ≈ 238 bit 熵。 */
const KEY_RANDOM_LENGTH = 40

const BASE62_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

/** 元数据文件名（位于 PROMA_CONFIG_DIR 下）。 */
export const OPEN_API_KEYS_FILE_NAME = 'open-api-keys.json'

/** 密钥记录（内部结构，含哈希，只在主进程流转）。 */
export interface LocalApiKeyRecord {
  id: string
  name: string
  /** 明文密钥的 sha256（hex）。明文绝不落盘。 */
  keyHash: string
  /** 展示用掩码，形如 proma_local_ab12…yz90 */
  masked: string
  createdAt: number
  enabled: boolean
  /** 吊销时间；存在即视为永久失效，不能再次启用。 */
  revokedAt?: number
  /** 累计请求次数上限；未设置 = 不限次数。 */
  requestLimit?: number
  /** 累计 token 上限；未设置 = 不限 token。 */
  tokenLimit?: number
  usedRequests: number
  usedTokens: number
  /** 是否至少拿到过一次上游真实用量（false 时 UI 标注「上游未返回用量」）。 */
  usageReported: boolean
  lastUsedAt?: number
  lastUsedModel?: string
  /** 仅允许该渠道；未设置 = 所有启用的渠道。 */
  allowedChannelId?: string
  /** 仅允许该模型；未设置 = 渠道内所有启用的模型。 */
  allowedModelId?: string
}

/** 对外视图：去掉哈希，可安全返回给渲染进程。 */
export type LocalApiKeyView = Omit<LocalApiKeyRecord, 'keyHash'>

/** 新建密钥入参。 */
export interface CreateApiKeyInput {
  name: string
  requestLimit?: number
  tokenLimit?: number
  allowedChannelId?: string
  allowedModelId?: string
}

/** 新建密钥结果：明文只在这里出现一次。 */
export interface CreatedApiKey {
  view: LocalApiKeyView
  plaintext: string
}

/** 访问判定结果（纯逻辑，供网关与单测共用）。 */
export type ApiKeyAccessDecision =
  | { readonly allowed: true; readonly status: 200 }
  | { readonly allowed: false; readonly status: 401 | 403 | 429; readonly type: string; readonly message: string; readonly retryAfterSeconds?: number }

/** 元数据文件结构。 */
interface OpenApiKeysFile {
  version: 1
  keys: LocalApiKeyRecord[]
}

/** 元数据文件路径。 */
export function getOpenApiKeysPath(): string {
  return join(getConfigDir(), OPEN_API_KEYS_FILE_NAME)
}

/** 计算密钥哈希（sha256 hex）。 */
export function hashApiKey(plaintext: string): string {
  return createHash('sha256').update(plaintext, 'utf-8').digest('hex')
}

/** 掩码：保留前缀 + 前 4 位与后 4 位，中间用省略号。 */
export function maskApiKey(plaintext: string): string {
  const tail = plaintext.slice(-4)
  const headBody = plaintext.startsWith(OPEN_API_KEY_PREFIX)
    ? plaintext.slice(OPEN_API_KEY_PREFIX.length, OPEN_API_KEY_PREFIX.length + 4)
    : plaintext.slice(0, 4)
  return `${OPEN_API_KEY_PREFIX}${headBody}…${tail}`
}

/** 生成明文密钥：`proma_local_` + 40 位 base62（用 crypto 随机源）。 */
export function generateApiKeyPlaintext(random: (size: number) => Buffer = randomBytes): string {
  const bytes = random(KEY_RANDOM_LENGTH)
  let body = ''
  for (let index = 0; index < KEY_RANDOM_LENGTH; index += 1) {
    body += BASE62_ALPHABET[(bytes[index] ?? 0) % BASE62_ALPHABET.length]
  }
  return `${OPEN_API_KEY_PREFIX}${body}`
}

/** 定长比较，避免哈希比对被计时侧信道利用。 */
export function safeEqualHex(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex')
  const right = Buffer.from(b, 'hex')
  if (left.length !== right.length || left.length === 0) return false
  return timingSafeEqual(left, right)
}

/**
 * 限额 / 启停判定（纯函数，不读文件）。
 *
 * 顺序：吊销/停用 → 次数限额 → token 限额。
 */
export function evaluateApiKeyAccess(
  record: LocalApiKeyRecord,
  now: number,
): ApiKeyAccessDecision {
  if (record.revokedAt !== undefined) {
    return { allowed: false, status: 403, type: 'key_revoked', message: '该开放 API 密钥已被吊销。' }
  }
  if (!record.enabled) {
    return { allowed: false, status: 403, type: 'key_disabled', message: '该开放 API 密钥已停用，请在「开放 API」页重新启用。' }
  }
  if (record.requestLimit !== undefined && record.usedRequests >= record.requestLimit) {
    return {
      allowed: false,
      status: 429,
      type: 'key_request_limit_exceeded',
      message: `该密钥已达到请求次数上限（${record.requestLimit} 次）。`,
    }
  }
  if (record.tokenLimit !== undefined && record.tokenLimit > 0 && record.usedTokens >= record.tokenLimit) {
    return {
      allowed: false,
      status: 429,
      type: 'key_token_limit_exceeded',
      message: `该密钥已达到 token 上限（${record.tokenLimit}）。`,
    }
  }
  void now
  return { allowed: true, status: 200 }
}

/** 读取元数据文件；文件损坏或缺失时返回空列表（容错读）。 */
function readKeysFile(): LocalApiKeyRecord[] {
  const data = readJsonFileSafe<OpenApiKeysFile>(getOpenApiKeysPath())
  if (!data || !Array.isArray(data.keys)) return []
  return data.keys.filter((item): item is LocalApiKeyRecord =>
    !!item && typeof item === 'object' && typeof item.id === 'string' && typeof item.keyHash === 'string',
  )
}

function writeKeys(keys: LocalApiKeyRecord[]): void {
  const payload: OpenApiKeysFile = { version: 1, keys }
  writeJsonFileAtomic(getOpenApiKeysPath(), payload, true)
}

function toView(record: LocalApiKeyRecord): LocalApiKeyView {
  const { keyHash: _keyHash, ...view } = record
  return view
}

/** 列出全部密钥（仅掩码与元数据，不含哈希与明文）。 */
export function listApiKeys(): LocalApiKeyView[] {
  return readKeysFile()
    .slice()
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(toView)
}

/** 新建密钥；明文仅此一次返回。 */
export function createApiKey(input: CreateApiKeyInput): CreatedApiKey {
  const plaintext = generateApiKeyPlaintext()
  const name = input.name.trim()
  if (!name) throw new Error('密钥名称不能为空')

  const record: LocalApiKeyRecord = {
    id: randomUUID(),
    name,
    keyHash: hashApiKey(plaintext),
    masked: maskApiKey(plaintext),
    createdAt: Date.now(),
    enabled: true,
    usedRequests: 0,
    usedTokens: 0,
    usageReported: false,
    ...(input.requestLimit !== undefined && input.requestLimit > 0 ? { requestLimit: Math.floor(input.requestLimit) } : {}),
    ...(input.tokenLimit !== undefined && input.tokenLimit > 0 ? { tokenLimit: Math.floor(input.tokenLimit) } : {}),
    ...(input.allowedChannelId ? { allowedChannelId: input.allowedChannelId } : {}),
    ...(input.allowedModelId ? { allowedModelId: input.allowedModelId } : {}),
  }

  writeKeys([...readKeysFile(), record])
  return { view: toView(record), plaintext }
}

/** 停用 / 启用密钥（已吊销的密钥无法再启用）。 */
export function setApiKeyEnabled(id: string, enabled: boolean): boolean {
  const keys = readKeysFile()
  let changed = false
  const next = keys.map((record) => {
    if (record.id !== id || record.revokedAt !== undefined) return record
    changed = true
    return { ...record, enabled }
  })
  if (changed) writeKeys(next)
  return changed
}

/** 吊销密钥：保留记录（便于对账），但永久失效。 */
export function revokeApiKey(id: string): boolean {
  const keys = readKeysFile()
  let changed = false
  const next = keys.map((record) => {
    if (record.id !== id) return record
    changed = true
    return { ...record, enabled: false, revokedAt: Date.now() }
  })
  if (changed) writeKeys(next)
  return changed
}

/** 删除密钥（连同记录彻底移除）。 */
export function deleteApiKey(id: string): boolean {
  const keys = readKeysFile()
  const next = keys.filter((record) => record.id !== id)
  if (next.length === keys.length) return false
  writeKeys(next)
  return true
}

/** 按明文查密钥记录（哈希比对）。 */
export function findApiKeyByPlaintext(plaintext: string): LocalApiKeyRecord | null {
  if (!plaintext.startsWith(OPEN_API_KEY_PREFIX)) return null
  const target = hashApiKey(plaintext)
  return readKeysFile().find((record) => safeEqualHex(record.keyHash, target)) ?? null
}

/** 用量记账：请求数 +1、累加 token、刷新最后使用时间。 */
export function touchApiKeyUsage(
  id: string,
  usage: { tokens: number; reportedUsage: boolean; model?: string; at?: number },
): void {
  const keys = readKeysFile()
  const index = keys.findIndex((record) => record.id === id)
  if (index < 0) return
  const record = keys[index]
  if (!record) return
  keys[index] = {
    ...record,
    usedRequests: record.usedRequests + 1,
    usedTokens: record.usedTokens + Math.max(0, Math.floor(usage.tokens) || 0),
    usageReported: record.usageReported || usage.reportedUsage,
    lastUsedAt: usage.at ?? Date.now(),
    ...(usage.model ? { lastUsedModel: usage.model } : {}),
  }
  writeKeys(keys)
}
