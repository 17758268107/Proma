/**
 * Proma Bot 管理器
 *
 * 负责 Bot 档案（名称/头像/记忆）的持久化，并维护每个 Bot 的主会话与专属工作区。
 * - 索引文件：~/.proma/bots.json
 * - Bot 主会话是普通 Agent 会话（meta.sourceBotId 标记），对话、工具、压缩、子会话
 *   委派全部复用既有 Agent 运行链路。
 * - Bot 专属工作区不出现在普通项目列表，只作为 Bot 主会话与子任务的 cwd。
 */

import { randomUUID } from 'node:crypto'
import { BrowserWindow } from 'electron'
import { readJsonFileSafe, writeJsonFileAtomic } from './safe-file'
import { getBotsPath } from './config-paths'
import {
  BOT_IPC_CHANNELS,
  type BotRecord,
  type CreateBotInput,
  type UpdateBotInput,
} from '@proma/shared'
import {
  normalizeBotAvatar,
  normalizeBotDesktopOperation,
  normalizeBotMemory,
  normalizeBotName,
} from './bot-normalize'
import {
  createAgentWorkspace,
  listAgentWorkspaces,
  updateAgentWorkspace,
} from './agent-workspace-manager'
import {
  createAgentSession,
  deleteAgentSession,
  getAgentSessionMeta,
  updateAgentSessionMeta,
} from './agent-session-manager'

/** Bot 专属工作区名称 */
const BOT_WORKSPACE_NAME = 'Proma Bot'

/** 索引文件格式 */
interface BotsIndex {
  version: number
  bots: BotRecord[]
}

const INDEX_VERSION = 1

export { normalizeBotAvatar, normalizeBotDesktopOperation, normalizeBotMemory, normalizeBotName } from './bot-normalize'

function readIndex(): BotsIndex {
  const data = readJsonFileSafe<BotsIndex>(getBotsPath())
  if (!data || !Array.isArray(data.bots)) {
    return { version: INDEX_VERSION, bots: [] }
  }
  const bots = data.bots.filter((bot): bot is BotRecord =>
    !!bot && typeof bot.id === 'string' && typeof bot.sessionId === 'string' && typeof bot.workspaceId === 'string',
  )
  return { version: INDEX_VERSION, bots }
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

/** 列出全部 Bot。 */
export function listBots(): BotRecord[] {
  return readIndex().bots
}

/** 按 ID 获取 Bot。 */
export function getBot(id: string): BotRecord | undefined {
  return readIndex().bots.find((bot) => bot.id === id)
}

/** 按主会话 ID 获取 Bot（用于系统提示词注入）。 */
export function getBotBySessionId(sessionId: string): BotRecord | undefined {
  return readIndex().bots.find((bot) => bot.sessionId === sessionId)
}

/** 该会话是否是某个 Bot 的主会话。 */
export function isBotSession(sessionId: string): boolean {
  return readIndex().bots.some((bot) => bot.sessionId === sessionId)
}

/** 找到或创建 Bot 专属工作区（名称固定，供全部 Bot 共用）。 */
async function ensureBotWorkspace(): Promise<{ id: string; name: string }> {
  const findBotWorkspace = (): ReturnType<typeof listAgentWorkspaces>[number] | undefined =>
    listAgentWorkspaces().find((workspace) => workspace.botWorkspace === true || workspace.name === BOT_WORKSPACE_NAME)
  const existing = findBotWorkspace()
  if (existing) {
    if (existing.botWorkspace !== true) {
      // 兼容早期未打标的 Bot 工作区：补上标记，避免它出现在普通项目列表。
      try {
        await updateAgentWorkspace(existing.id, { botWorkspace: true })
      } catch (error) {
        console.warn('[Proma Bot] 标记 Bot 工作区失败:', error)
      }
    }
    return existing
  }
  try {
    return await createAgentWorkspace({ name: BOT_WORKSPACE_NAME, botWorkspace: true })
  } catch (error) {
    // 并发创建时可能已被另一个调用创建；重新读取一次再决定是否抛出。
    const fallback = findBotWorkspace()
    if (fallback) return fallback
    throw error
  }
}

/**
 * 创建 Bot：准备专属工作区与主会话，并写入 bots.json。
 * 主会话通过 sourceBotId 标记，侧栏归入 Bot 区、不进入普通项目列表。
 */
export async function createBot(input: CreateBotInput = {}): Promise<BotRecord> {
  const now = Date.now()
  const id = randomUUID()
  const name = normalizeBotName(input.name)
  const workspace = await ensureBotWorkspace()
  const session = createAgentSession(
    name,
    input.channelId,
    workspace.id,
    input.modelId,
  )
  updateAgentSessionMeta(session.id, { sourceBotId: id })

  const bot: BotRecord = {
    id,
    name,
    avatar: normalizeBotAvatar(input.avatar),
    memory: normalizeBotMemory(input.memory),
    sessionId: session.id,
    workspaceId: workspace.id,
    createdAt: now,
    updatedAt: now,
    lastViewedAt: now,
    desktopOperationEnabled: normalizeBotDesktopOperation(input.desktopOperationEnabled),
  }

  const index = readIndex()
  index.bots.push(bot)
  writeIndex(index)
  console.log(`[Proma Bot] 已创建 Bot: ${bot.name} (${bot.id}), 会话 ${bot.sessionId}`)
  return bot
}

/** 更新 Bot 档案（名称/头像/记忆）。 */
export function updateBot(input: UpdateBotInput): BotRecord | undefined {
  const index = readIndex()
  const bot = index.bots.find((item) => item.id === input.id)
  if (!bot) return undefined

  if (input.name !== undefined) {
    bot.name = normalizeBotName(input.name)
    // 主会话标题跟随 Bot 名称，保证会话列表与 Bot 区名称一致。
    try {
      updateAgentSessionMeta(bot.sessionId, { title: bot.name })
    } catch (error) {
      console.warn(`[Proma Bot] 更新主会话标题失败 (${bot.id}):`, error)
    }
  }
  if (input.avatar !== undefined) bot.avatar = normalizeBotAvatar(input.avatar)
  if (input.memory !== undefined) bot.memory = normalizeBotMemory(input.memory)
  if (input.desktopOperationEnabled !== undefined) {
    bot.desktopOperationEnabled = normalizeBotDesktopOperation(input.desktopOperationEnabled)
  }
  bot.updatedAt = Date.now()
  writeIndex(index)
  return bot
}

/** 标记 Bot 已查看，清除未读角标。 */
export function markBotViewed(id: string): BotRecord | undefined {
  const index = readIndex()
  const bot = index.bots.find((item) => item.id === id)
  if (!bot) return undefined
  bot.lastViewedAt = Date.now()
  writeIndex(index)
  return bot
}

/** 删除 Bot 及其主会话（不删除 Bot 工作区，避免误删用户放进去的资料）。 */
export function deleteBot(id: string): boolean {
  const index = readIndex()
  const bot = index.bots.find((item) => item.id === id)
  if (!bot) return false

  try {
    if (getAgentSessionMeta(bot.sessionId)) {
      deleteAgentSession(bot.sessionId)
    }
  } catch (error) {
    console.warn(`[Proma Bot] 删除主会话失败 (${bot.sessionId}):`, error)
  }

  index.bots = index.bots.filter((item) => item.id !== id)
  writeIndex(index)
  console.log(`[Proma Bot] 已删除 Bot: ${bot.name} (${bot.id})`)
  return true
}

/**
 * 解析当前会话的 Bot 桌面操作开关状态。
 *
 * - Bot 主会话：返回该 Bot 的 desktopOperationEnabled
 * - Bot 委派子会话（parentSessionId 指向 Bot 主会话）：继承 Bot 的开关
 * - 非 Bot 会话：返回 undefined，由调用方回落到全局 Computer Use 设置
 */
export function resolveBotDesktopOperationEnabled(sessionId: string): boolean | undefined {
  // 直接是 Bot 主会话
  const directBot = getBotBySessionId(sessionId)
  if (directBot) return directBot.desktopOperationEnabled

  // 委派子会话：parentSessionId 指向 Bot 主会话
  try {
    const meta = getAgentSessionMeta(sessionId)
    const parentId = meta?.parentSessionId
    if (!parentId) return undefined
    const parentBot = getBotBySessionId(parentId)
    return parentBot?.desktopOperationEnabled
  } catch {
    return undefined
  }
}

/**
 * 确保 Bot 专属工作区处于可用状态：名称被手动改过时同步回固定名称，
 * 并在工作区列表里保留（由侧栏按 Bot 记录过滤隐藏）。
 */
export function ensureBotWorkspaceName(workspaceId: string): void {
  const workspace = listAgentWorkspaces().find((item) => item.id === workspaceId)
  if (!workspace || workspace.name === BOT_WORKSPACE_NAME) return
  void updateAgentWorkspace(workspaceId, { name: BOT_WORKSPACE_NAME }).catch((error) => {
    console.warn(`[Proma Bot] 同步工作区名称失败 (${workspaceId}):`, error)
  })
}
