/**
 * Proma Bot 管理器（引擎目录为唯一事实源）
 *
 * 三层引擎接主窗后，Bot 档案统一落在引擎 catalog（`~/.proma/bots/<owner>/catalog.json`，
 * `bot/bot-store.ts`），本文件只做「引擎目录 ↔ 旧 bots.json」的桥：
 * - 旧 bots.json 降级为映射表：legacy uuid → engineBotId，外加头像/会话等旧元数据；
 * - listBots/getBot/createBot/updateBot/deleteBot 一律先走引擎目录；
 * - 旧 Bot 首次被列出时按原名/记忆导入引擎（生成 engineBotId 并写回映射），
 *   旧 Agent 会话历史由 BotConversation 以只读区回显，不丢数据；
 * - 新建 Bot 不再创建 Agent 会话与专属工作区（对话全部走引擎 Main 会话）。
 */

import { BrowserWindow } from 'electron'
import { readJsonFileSafe, writeJsonFileAtomic } from './safe-file'
import { getBotsPath } from './config-paths'
import {
  BOT_IPC_CHANNELS,
  type BotRecord,
  type CreateBotInput,
  type UpdateBotInput,
} from '@proma/shared'
import { botStore, type BotCreateInput } from './bot/bot-store'
import { LOCAL_BOT_OWNER } from './bot/bot-quota'
import { updateAgentSessionMeta } from './agent-session-manager'
import type { PromaBot } from '../../types/bot/proma-bot'

/** 索引文件格式（旧记录 + engineBotId 映射字段）。 */
interface BotsIndex {
  version: number
  bots: LegacyBotEntry[]
}

/** 旧 bots.json 记录（比共享 BotRecord 多一个 engineBotId 映射字段）。 */
interface LegacyBotEntry extends BotRecord {
  engineBotId?: string
}

const INDEX_VERSION = 2
const DEFAULT_BOT_AVATAR = '🤖'

function readIndex(): BotsIndex {
  const data = readJsonFileSafe<BotsIndex>(getBotsPath())
  if (!data || !Array.isArray(data.bots)) {
    return { version: INDEX_VERSION, bots: [] }
  }
  return {
    version: INDEX_VERSION,
    bots: data.bots.filter((bot): bot is LegacyBotEntry =>
      !!bot && typeof bot.id === 'string' && typeof bot.name === 'string',
    ),
  }
}

function writeIndex(index: BotsIndex): void {
  writeJsonFileAtomic(getBotsPath(), index)
}

/** 向所有渲染窗口广播 Bot 列表变更。 */
export function broadcastBotsChanged(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(BOT_IPC_CHANNELS.CHANGED)
    }
  }
}

/** 引擎目录当前全部 Bot（含软删除标记，由调用方过滤）。 */
function engineBots(): PromaBot[] {
  try {
    return botStore.list(LOCAL_BOT_OWNER)
  } catch (error) {
    console.warn('[Proma Bot] 读取引擎目录失败:', error)
    return []
  }
}

function engineBotById(botId: string): PromaBot | undefined {
  return engineBots().find((bot) => bot.id === botId && !bot.pendingRemoval)
}

/** 旧 uuid → 引擎 id；引擎目录里本来就有的 id 原样返回。 */
export function getEngineBotId(id: string): string | undefined {
  const direct = engineBotById(id)
  if (direct) return String(direct.id)
  const entry = readIndex().bots.find((bot) => bot.engineBotId === id)
  return entry?.engineBotId
}

/** 旧记录按引擎 id 索引（一个引擎 Bot 至多对应一条旧记录）。 */
function legacyByEngineId(engineBotId: string): LegacyBotEntry | undefined {
  return readIndex().bots.find((bot) => bot.engineBotId === engineBotId)
}

function toRecord(engineBot: PromaBot, legacy: LegacyBotEntry | undefined): BotRecord {
  const engineCreatedAt = Date.parse(String(engineBot.createdAt ?? ''))
  const createdAt = legacy?.createdAt ?? (Number.isFinite(engineCreatedAt) ? engineCreatedAt : Date.now())
  return {
    id: String(engineBot.id),
    name: String(engineBot.name ?? 'Bot'),
    avatar: legacy?.avatar || DEFAULT_BOT_AVATAR,
    memory: typeof engineBot.instructions === 'string' ? engineBot.instructions : '',
    sessionId: legacy?.sessionId ?? '',
    workspaceId: legacy?.workspaceId ?? '',
    createdAt,
    updatedAt: legacy?.updatedAt ?? createdAt,
    ...(legacy?.lastViewedAt !== undefined ? { lastViewedAt: legacy.lastViewedAt } : {}),
    desktopOperationEnabled: legacy?.desktopOperationEnabled ?? false,
  }
}

/** 把尚未导入引擎的旧 Bot 一次性导入（生成 engineBotId 并写回映射）。 */
function importLegacyBots(): void {
  const index = readIndex()
  const engineIds = new Set(engineBots().map((bot) => String(bot.id)))
  let changed = false
  for (const entry of index.bots) {
    if (!entry.engineBotId || engineIds.has(entry.engineBotId)) continue
    try {
      const input: BotCreateInput = {
        name: entry.name,
        ...(entry.memory.trim() ? { instructions: entry.memory } : {}),
      }
      const created = botStore.create(LOCAL_BOT_OWNER, input)
      entry.engineBotId = created.id
      changed = true
    } catch (error) {
      console.warn(`[Proma Bot] 旧 Bot「${entry.name}」导入引擎失败:`, error)
    }
  }
  if (changed) writeIndex(index)
}

/** 列出全部 Bot（引擎目录为准；旧记录只补头像/会话等元数据）。 */
export function listBots(): BotRecord[] {
  importLegacyBots()
  const legacy = readIndex()
  const legacyByUuid = new Map(legacy.bots.map((bot) => [bot.id, bot]))
  const legacyByEngine = new Map(
    legacy.bots.filter((bot) => bot.engineBotId).map((bot) => [bot.engineBotId as string, bot]),
  )
  const live = engineBots().filter((bot) => !bot.pendingRemoval)
  return live
    .map((engineBot) => {
      const id = String(engineBot.id)
      return toRecord(engineBot, legacyByEngine.get(id) ?? legacyByUuid.get(id))
    })
    .sort((a, b) => b.createdAt - a.createdAt)
}

/** 按 ID 获取 Bot（引擎 id 或旧 uuid 均可）。 */
export function getBot(id: string): BotRecord | undefined {
  const engineId = getEngineBotId(id)
  if (!engineId) {
    const legacy = readIndex().bots.find((bot) => bot.id === id)
    if (!legacy) return undefined
    return { ...legacy, sessionId: legacy.sessionId || '', workspaceId: legacy.workspaceId || '' }
  }
  const engine = engineBotById(engineId)
  return engine ? toRecord(engine, legacyByEngineId(engineId)) : undefined
}

/** 按主会话 ID 获取 Bot（旧 Agent 会话映射；引擎 Bot 不再有会话 ID）。 */
export function getBotBySessionId(sessionId: string): BotRecord | undefined {
  const entry = readIndex().bots.find((bot) => bot.sessionId === sessionId)
  if (!entry?.engineBotId) return undefined
  return getBot(entry.engineBotId)
}

/** 该会话是否是某个 Bot 的旧主会话。 */
export function isBotSession(sessionId: string): boolean {
  return readIndex().bots.some((bot) => bot.sessionId === sessionId)
}

/** 旧 Bot 的桌面操作开关（按旧会话解析；引擎 Bot 一律走全局设置）。 */
export function resolveBotDesktopOperationEnabled(sessionId: string): boolean | undefined {
  const entry = readIndex().bots.find((bot) => bot.sessionId === sessionId)
  return entry?.desktopOperationEnabled ?? undefined
}

/**
 * 创建 Bot：只写引擎档案；对话由引擎 Main 会话承担，不再建 Agent 会话/工作区。
 */
export async function createBot(input: CreateBotInput = {}): Promise<BotRecord> {
  const name = input.name?.trim() || '新 Bot'
  const created = botStore.create(LOCAL_BOT_OWNER, {
    name,
    ...(input.memory?.trim() ? { instructions: input.memory } : {}),
  })
  const record: BotRecord = {
    id: created.id,
    name: created.name,
    avatar: input.avatar?.trim() || DEFAULT_BOT_AVATAR,
    memory: input.memory?.trim() || '',
    sessionId: '',
    workspaceId: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    desktopOperationEnabled: false,
  }
  console.log(`[Proma Bot] 已创建 Bot: ${record.name} (${record.id})`)
  return record
}

/** 更新 Bot 档案（名称/头像/记忆）。 */
export function updateBot(input: UpdateBotInput): BotRecord | undefined {
  const engineId = getEngineBotId(input.id)
  if (!engineId) return undefined
  try {
    if (input.name !== undefined) {
      botStore.updateIdentity(LOCAL_BOT_OWNER, engineId, { name: input.name })
    }
    if (input.memory !== undefined) {
      botStore.updateProfile(LOCAL_BOT_OWNER, engineId, { description: '', instructions: input.memory })
    }
    const index = readIndex()
    const entry = index.bots.find((bot) => bot.engineBotId === engineId || bot.id === engineId)
    if (entry) {
      if (input.name !== undefined) entry.name = input.name
      if (input.avatar !== undefined) entry.avatar = input.avatar
      if (input.memory !== undefined) entry.memory = input.memory
      if (input.desktopOperationEnabled !== undefined) entry.desktopOperationEnabled = input.desktopOperationEnabled
      entry.updatedAt = Date.now()
      // 主会话标题跟随 Bot 名称（旧会话仍在时保持一致）。
      if (entry.sessionId) {
        try {
          updateAgentSessionMeta(entry.sessionId, { title: entry.name })
        } catch {
          /* 旧会话已不存在时忽略 */
        }
      }
      writeIndex(index)
    }
    broadcastBotsChanged()
    return getBot(engineId)
  } catch (error) {
    console.warn(`[Proma Bot] 更新 Bot 失败 (${input.id}):`, error)
    return undefined
  }
}

/** 标记 Bot 已查看，清除未读角标。 */
export function markBotViewed(id: string): BotRecord | undefined {
  const index = readIndex()
  const engineId = getEngineBotId(id)
  const entry = index.bots.find((bot) => bot.id === id || bot.engineBotId === engineId)
  if (entry) {
    entry.lastViewedAt = Date.now()
    writeIndex(index)
  }
  return entry ? getBot(entry.engineBotId ?? entry.id) : undefined
}

/** 删除 Bot：引擎档案 + 旧映射记录一起清掉。 */
export function deleteBot(id: string): boolean {
  const engineId = getEngineBotId(id)
  if (!engineId) {
    const index = readIndex()
    const remaining = index.bots.filter((bot) => bot.id !== id)
    if (remaining.length === index.bots.length) return false
    writeIndex(index)
    broadcastBotsChanged()
    return true
  }
  try {
    void botStore.remove(LOCAL_BOT_OWNER, engineId)
  } catch (error) {
    console.warn(`[Proma Bot] 引擎删除 Bot 失败 (${engineId}):`, error)
  }
  const index = readIndex()
  const remaining = index.bots.filter((bot) => bot.engineBotId !== engineId && bot.id !== id)
  writeIndex(index)
  broadcastBotsChanged()
  return true
}

export { normalizeBotAvatar, normalizeBotDesktopOperation, normalizeBotMemory, normalizeBotName } from './bot-normalize'
