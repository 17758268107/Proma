/**
 * Bot 模型路由类型（Stage D 强行移植 · D1 基础层）
 *
 * 从 slice `bot-model-route.ts` 的 `parseBotModelRoute`/`choiceOf`/
 * `createBotModelSettings` 反推：官方路由只有两种 provider ——
 * 'proma'（官方托管模型，`{provider}` 或 `{provider, modelId}`）与
 * 'openai-codex'（用户 ChatGPT 订阅渠道：channelId+modelId+speed+accountKey）。
 * 本地开源版没有云鉴权与 Codex 订阅渠道，路由到本地 BYOK 渠道时用
 * `LocalBotModelRoute`（channelId 为 channel-manager 的渠道 UUID）。
 * 每 Bot 的选择持久化在 `<agentDir>/model/selection.json`（readSelection/save）。
 */

/** 官方托管路由（botModelRoute L147：official = { provider: "proma" }）。 */
export interface OfficialBotModelRoute {
  provider: 'proma'
  /** 缺省 = 官方默认 Agent 模型（officialBotModel 的 defaultAgentModelId 回落） */
  modelId?: string
}

/** Codex 订阅路由（parseBotModelRoute 白名单字段：provider/channelId/modelId/speed/accountKey）。 */
export interface CodexBotModelRoute {
  provider: 'openai-codex'
  channelId: string
  modelId: string
  speed: 'standard' | 'fast'
  /** `sha256("bot-codex\0" + accountId)`，账号轮换检测（fingerprint L2-4） */
  accountKey?: string
}

/** 官方形态的 Bot 模型路由 */
export type BotModelRoute = OfficialBotModelRoute | CodexBotModelRoute

/** 本地直连路由：指向 channel-manager 已配置的本地渠道与模型 */
export interface LocalBotModelRoute {
  provider: 'local'
  channelId: string
  modelId: string
}

/** 本地移植实际使用的路由联合（D3+ 消费方统一入口） */
export type ResolvedBotModelRoute = LocalBotModelRoute | BotModelRoute

/** selection.json 的磁盘结构（readSelection L49-63） */
export interface BotModelSelectionFile {
  current: BotModelRoute
  previous?: BotModelRoute
}

/** 本地 selection.json 的磁盘结构（provider 恒 'local'，见 main/lib/bot/bot-model-route.ts）。 */
export interface LocalBotModelSelectionFile {
  current: LocalBotModelRoute
  previous?: LocalBotModelRoute
}

/**
 * 官方 `botModels.select(owner, dir, choice)` 的入参形态：界面只回传
 * provider/channelId/modelId（官方 choiceOf 会剥掉 accountKey 之类的内部字段）。
 * 本地 provider 恒 'local'，无 speed、无 accountKey。
 */
export interface BotModelChoice {
  provider: 'local'
  channelId: string
  modelId: string
}

/**
 * 官方 `botModels.state(owner, dir)` 的返回结构（view2）：
 * current/previous 是界面可直接渲染的 choice，channels 是可选目录。
 * 本地无官方托管模型，current=null 表示"这个 Bot 还没选过，跟随设置里的默认渠道"。
 */
export interface BotModelStateView {
  current: BotModelChoice | null
  previous?: BotModelChoice
  channels: BotModelChannelOption[]
}

/** 设置界面可选渠道目录（botModelChannels 输出形状 L30-35） */
export interface BotModelChannelOption {
  id: string
  name: string
  models: Array<{ id: string; name: string; fast?: boolean }>
}
