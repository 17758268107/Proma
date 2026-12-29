/**
 * Bot 模型路由 —— 本地渠道解析（Stage D 强行移植 · D1 基础层）
 *
 * 官方 bot-model-route.ts 依赖云侧符号：getAuthHeaders/listCodexChannels/
 * fetchCodexModels/pinOfficialBotModel/officialBotModel（slice
 * src__main__lib__bot__bot-model-route.ts），本地开源版全部不存在。
 * 这里只保留官方契约中最小的一片：把 Bot 解析到 channel-manager 已配置的
 * 本地渠道/模型，selection.json 的读写在 D3 会话层落地。
 *
 * 本地无云鉴权 ⇒ 无 accountKey 轮换检测、无 Codex 渠道目录；speed 字段忽略。
 */

import type { Channel } from '@proma/shared'
import { lstatSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { getChannelById, listChannels } from '../channel-manager'
import { getSettings } from '../settings-service'
import { readJsonFileSafe, writeJsonFileAtomic } from '../safe-file'
import type {
  BotModelChannelOption,
  BotModelChoice,
  BotModelStateView,
  LocalBotModelRoute,
  LocalBotModelSelectionFile,
} from '../../../types/bot/bot-model-route'

/** 渠道是否有可用的启用模型（models 为空或全禁用视为不可用）。 */
function enabledModels(channel: Channel): Array<{ id: string; name: string }> {
  return (channel.models ?? [])
    .filter((model) => model.enabled !== false)
    .map((model) => ({ id: model.id, name: model.name }))
}

/**
 * Bot 模型选择界面的渠道目录（官方 botModelChannels() 的本地等价物：
 * 只列已启用的本地渠道与其中启用的模型）。
 */
export function listBotModelChannels(): BotModelChannelOption[] {
  return listChannels()
    .filter((channel) => channel.enabled)
    .map((channel) => ({ id: channel.id, name: channel.name, models: enabledModels(channel) }))
}

function isUsableChannel(channel: Channel | undefined, modelId?: string): boolean {
  if (!channel?.enabled) return false
  const models = enabledModels(channel)
  if (models.length === 0) return false
  return modelId === undefined || models.some((model) => model.id === modelId)
}

/**
 * 把一个 Bot 解析为本地渠道+模型（官方 resolveBotModelRoute/pinOfficialBotModel
 * 的本地最小替换）。解析顺序：
 * 1. Bot 档案上的 modelRoute（types/bot/proma-bot.ts 的本地扩展字段，可选）；
 * 2. 设置里的默认 Agent 渠道（settings.agentChannelId / agentModelId）；
 * 3. 第一个启用的本地渠道 + 其第一个启用模型。
 * 全部不可用时抛错（与官方“尚未配置任何渠道”场景等价，由 D2 IPC 层转成用户提示）。
 *
 * TODO(D3)：官方把选择持久化在 `<agentDir>/model/selection.json`
 * （readSelection/save），接线时决定是否沿用档案字段还是回到 selection 文件。
 */
export function resolveBotModelRoute(bot?: { modelRoute?: { channelId: string; modelId: string } }): LocalBotModelRoute {
  // 1. Bot 自带路由
  if (bot?.modelRoute) {
    const channel = getChannelById(bot.modelRoute.channelId)
    if (isUsableChannel(channel, bot.modelRoute.modelId)) {
      return { provider: 'local', channelId: bot.modelRoute.channelId, modelId: bot.modelRoute.modelId }
    }
  }

  // 2. 设置默认渠道（agentModelId 为空时取该渠道第一个启用模型）
  const settings = getSettings()
  const defaultChannel = settings.agentChannelId ? getChannelById(settings.agentChannelId) : undefined
  if (isUsableChannel(defaultChannel, settings.agentModelId)) {
    const defaultModelId = enabledModels(defaultChannel!)[0]?.id
    const modelId = settings.agentModelId || defaultModelId
    if (modelId) return { provider: 'local', channelId: defaultChannel!.id, modelId }
  }

  // 3. 任意一个可用渠道兜底
  const fallback = listChannels().find((channel) => isUsableChannel(channel))
  const fallbackModelId = fallback ? enabledModels(fallback)[0]?.id : undefined
  if (fallback && fallbackModelId) {
    return { provider: 'local', channelId: fallback.id, modelId: fallbackModelId }
  }

  throw new Error('尚未配置任何可用的模型渠道，请先在设置中添加渠道和模型。')
}

/* ── 每 Bot 的模型选择（官方 bot-model-route.ts 的 readSelection/save/state/select）──
 *
 * 官方那套还做三件云侧的事，本地按"单用户、无套餐"整段跳过：
 * `host.allowed(owner)` 的实验开关闸门、Codex 渠道目录校验、
 * `accountKey` 指纹轮换检测。渠道可用性改判本地 channel-manager 的启用渠道与模型。
 */

const INVALID_SELECTION = 'Bot 模型设置无效，请在对话右上角重新选择模型。'
const UNAVAILABLE_MODEL = 'Bot 的模型渠道或模型不可用，请在 Proma 渠道设置中启用后重新选择。'

/** 本地 selection.json 落点：`<agentDir>/model/selection.json`（官方 selectionPath）。 */
function selectionPathOf(dir: string): string {
  let parent = join(dir, 'model')
  for (let i = 0; i < 6; i++, parent = dirname(parent)) {
    let entry: ReturnType<typeof lstatSync> | undefined
    try {
      entry = lstatSync(parent)
    } catch {
      entry = undefined
    }
    if (entry && !entry.isDirectory()) throw new Error(INVALID_SELECTION)
  }
  return join(dir, 'model', 'selection.json')
}

/** 官方 readSelection：没有选择文件 = 尚未选过（跟随设置默认渠道）。 */
function readSelection(dir: string): LocalBotModelSelectionFile | null {
  const data = readJsonFileSafe<Partial<LocalBotModelSelectionFile>>(selectionPathOf(dir))
  const current = data?.current
  if (!current || current.provider !== 'local' || !current.channelId || !current.modelId) return null
  const previous = data?.previous
  return {
    current: { provider: 'local', channelId: current.channelId, modelId: current.modelId },
    ...(previous?.provider === 'local' && previous.channelId && previous.modelId
      ? { previous: { provider: 'local' as const, channelId: previous.channelId, modelId: previous.modelId } }
      : {}),
  }
}

function saveSelection(dir: string, selection: LocalBotModelSelectionFile): void {
  const path = selectionPathOf(dir)
  // 官方 selectionPath 的落点目录可能整条都不存在（新建 Bot 还没跑过对话），先建再写。
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeJsonFileAtomic(path, selection as unknown as object, true)
}

/** 官方 parseBotModelRoute + choiceOf 的本地等价物：只认 {provider:'local', channelId, modelId}。 */
function parseChoice(value: unknown): BotModelChoice {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(INVALID_SELECTION)
  const keys = Object.keys(value)
  const { provider, channelId, modelId } = value as Record<string, unknown>
  if (provider !== 'local' || keys.some((key) => key !== 'provider' && key !== 'channelId' && key !== 'modelId')) {
    throw new Error(INVALID_SELECTION)
  }
  if (typeof channelId !== 'string' || !channelId || typeof modelId !== 'string' || !modelId) throw new Error(INVALID_SELECTION)
  return { provider: 'local', channelId, modelId }
}

/** 官方 validate 的本地版：渠道存在且启用、模型在该渠道的启用模型里。 */
function validateChoice(ownerId: string, choice: BotModelChoice): BotModelChoice {
  void ownerId // 本地单用户：owner 由 main 固定，保留参数位对齐官方签名
  const model = listBotModelChannels().find((channel) => channel.id === choice.channelId)?.models.find((item) => item.id === choice.modelId)
  if (!model) throw new Error(UNAVAILABLE_MODEL)
  return choice
}

/** 官方 view2：selection → 界面视图。 */
function viewOf(selection: LocalBotModelSelectionFile | null): BotModelStateView {
  return {
    current: selection ? selection.current : null,
    ...selection?.previous ? { previous: selection.previous } : {},
    channels: listBotModelChannels(),
  }
}

/**
 * 官方 `botModels.state(owner, dir)`：返回当前/上一次选择 + 可选渠道目录。
 * dir 省略 = 主窗口问全局状态（官方回落到官方托管模型，本地回落到"未选择"）。
 */
export function botModelState(ownerId: string, dir?: string): BotModelStateView {
  void ownerId // 本地单用户：owner 恒 LOCAL_BOT_OWNER，参数位只为对齐官方签名
  return viewOf(dir ? readSelection(dir) : null)
}

/**
 * 官方 `botModels.select(owner, dir, choice)`：校验 → 记 previous → 落盘 → 回视图。
 * previous 只在"换了不同模型"时前移（官方 sameModel 分支）。
 */
export function botModelSelect(ownerId: string, dir: string, choice: unknown): BotModelStateView {
  const current = validateChoice(ownerId, parseChoice(choice))
  const old = readSelection(dir)
  const sameModel = !!old && old.current.channelId === current.channelId && old.current.modelId === current.modelId
  const previous = sameModel ? old?.previous : old?.current
  const selection: LocalBotModelSelectionFile = previous ? { current, previous } : { current }
  saveSelection(dir, selection)
  return viewOf(selection)
}

/** 本地渠道 + 模型 → Bot 档案上的 modelRoute（供 set-model 同步档案，让 resolveBotModelRoute 立刻生效）。 */
export function botModelRouteOfChoice(choice: BotModelChoice): { channelId: string; modelId: string } {
  return { channelId: choice.channelId, modelId: choice.modelId }
}
