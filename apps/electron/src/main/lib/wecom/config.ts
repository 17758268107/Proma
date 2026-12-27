/**
 * 企业微信配置管理（多 Bot）
 *
 * 支持多个企业微信智能机器人的 CRUD 与 Secret 加解密。
 * 使用 Electron safeStorage 加密，数据持久化到 ~/.proma/wecom.json（v2 格式）。
 */

import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { safeStorage } from 'electron'
import { getWeComConfigPath } from '../config-paths'
import { writeJsonFileAtomic } from '../safe-file'
import { redactSensitiveLogValue } from '../bridge-log-redaction'
import type {
  WeComBotConfig,
  WeComBotConfigInput,
  WeComMultiBotConfig,
} from '../../../types/wecom'

const WECOM_BOT_ID_PREFIX = 'wecom-bot-'

const EMPTY_MULTI_CONFIG: WeComMultiBotConfig = { version: 2, bots: [] }

/**
 * 基于企业微信机器人 ID 生成稳定 Bot ID。
 *
 * Bot ID 参与绑定文件路径，必须可重复推导，否则同一个企微会话读不到旧绑定。
 */
export function createStableWeComBotId(botId: string): string | undefined {
  const normalized = botId.trim()
  if (!normalized) return undefined
  const digest = createHash('sha256').update(normalized).digest('hex').slice(0, 16)
  return `${WECOM_BOT_ID_PREFIX}${digest}`
}

function encryptSecret(plainSecret: string): string {
  if (!safeStorage.isEncryptionAvailable()) {
    console.warn('[企微配置] safeStorage 加密不可用，将以明文存储')
    return plainSecret
  }
  return safeStorage.encryptString(plainSecret).toString('base64')
}

function decryptSecret(encryptedSecret: string): string {
  if (!encryptedSecret) return ''
  if (!safeStorage.isEncryptionAvailable()) return encryptedSecret
  try {
    return safeStorage.decryptString(Buffer.from(encryptedSecret, 'base64'))
  } catch (error) {
    console.error('[企微配置] 解密机器人 Secret 失败:', redactSensitiveLogValue(error))
    throw new Error('解密机器人 Secret 失败')
  }
}

function readRawConfig(): WeComMultiBotConfig {
  const configPath = getWeComConfigPath()
  if (!existsSync(configPath)) return { ...EMPTY_MULTI_CONFIG }
  try {
    const data = JSON.parse(readFileSync(configPath, 'utf-8')) as WeComMultiBotConfig
    if (data.version === 2 && Array.isArray(data.bots)) return data
    return { ...EMPTY_MULTI_CONFIG }
  } catch (error) {
    console.error('[企微配置] 读取配置文件失败:', redactSensitiveLogValue(error))
    return { ...EMPTY_MULTI_CONFIG }
  }
}

/** 读取多 Bot 配置 */
export function getWeComMultiBotConfig(): WeComMultiBotConfig {
  return readRawConfig()
}

/** 根据 ID 获取单个 Bot 配置 */
export function getWeComBotById(botId: string): WeComBotConfig | undefined {
  return readRawConfig().bots.find((bot) => bot.id === botId)
}

/** 保存单个 Bot 配置（新建或更新），返回保存后的配置 */
export function saveWeComBotConfig(input: WeComBotConfigInput): WeComBotConfig {
  const config = readRawConfig()
  const externalBotId = input.botId.trim()
  if (!externalBotId) throw new Error('请填写企业微信机器人 ID')
  if (/\s/.test(externalBotId)) throw new Error('机器人 ID 不能包含空格')

  const resolvedId = createStableWeComBotId(externalBotId) ?? input.id ?? randomUUID()

  if (input.id) {
    const idx = config.bots.findIndex((bot) => bot.id === input.id)
    if (idx === -1) throw new Error(`Bot ${input.id} 不存在`)
    const existing = config.bots[idx]!
    const duplicate = config.bots.some((bot, i) => i !== idx && bot.id === resolvedId)
    const updated: WeComBotConfig = {
      id: duplicate ? input.id : resolvedId,
      name: input.name,
      enabled: input.enabled,
      botId: externalBotId,
      secret: input.secret ? encryptSecret(input.secret) : existing.secret,
      defaultWorkspaceId: input.defaultWorkspaceId,
      defaultChannelId: input.defaultChannelId,
      defaultModelId: input.defaultModelId,
    }
    config.bots[idx] = updated
    writeJsonFileAtomic(getWeComConfigPath(), config)
    console.log(`[企微配置] Bot "${updated.name}" 已更新`)
    return updated
  }

  if (config.bots.some((bot) => bot.id === resolvedId)) {
    throw new Error('该机器人 ID 已配置，请先删除原连接')
  }
  const bot: WeComBotConfig = {
    id: resolvedId,
    name: input.name,
    enabled: input.enabled,
    botId: externalBotId,
    secret: input.secret ? encryptSecret(input.secret) : '',
    defaultWorkspaceId: input.defaultWorkspaceId,
    defaultChannelId: input.defaultChannelId,
    defaultModelId: input.defaultModelId,
  }
  config.bots.push(bot)
  writeJsonFileAtomic(getWeComConfigPath(), config)
  console.log(`[企微配置] 新 Bot "${bot.name}" 已创建 (${bot.id})`)
  return bot
}

/** 删除 Bot */
export function removeWeComBot(botId: string): boolean {
  const config = readRawConfig()
  const idx = config.bots.findIndex((bot) => bot.id === botId)
  if (idx === -1) return false
  const removed = config.bots.splice(idx, 1)[0]
  writeJsonFileAtomic(getWeComConfigPath(), config)
  console.log(`[企微配置] Bot "${removed?.name}" 已删除`)
  return true
}

/** 获取某个 Bot 解密后的机器人 Secret */
export function getDecryptedBotSecret(botId: string): string {
  const bot = getWeComBotById(botId)
  if (!bot) throw new Error(`Bot ${botId} 不存在`)
  return decryptSecret(bot.secret)
}
