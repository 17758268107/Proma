/**
 * 应用设置类型
 *
 * 主题模式、IPC 通道等设置相关定义。
 */

import type { EnvironmentCheckResult, ThinkingConfig, AgentEffort, AgentThinkingLevel, FeishuSessionMirrorSettings, TerminalProfile, WindowsShellPreference } from '@proma/shared'
import {
  COMPUTER_USE_ACTION_INTERVAL_RANGE,
  COMPUTER_USE_DEFAULT_ACTION_INTERVAL_MS,
  COMPUTER_USE_DEFAULT_MAX_ACTIONS,
  COMPUTER_USE_MAX_ACTIONS_RANGE,
} from '@proma/shared'

/** 通知音场景类型 */
export type NotificationSoundType = 'taskComplete' | 'permissionRequest' | 'exitPlanMode' | 'planningReminder'

/** UI SFX 音效主题。旧 ID 保留用于兼容已有设置。 */
export type NotificationSoundPackId = 'minimal' | 'soft' | 'glass' | 'arcade' | 'mechanical' | 'organic' | 'dreamy' | 'scifi' | 'rubber' | 'cinematic' | 'studio' | 'zen'

/** 可选通知音 ID */
export type NotificationSoundId = NotificationSoundPackId | 'ding' | 'ding-dong' | 'discord' | 'done' | 'down-power' | 'food' | 'lite' | 'quiet' | 'none'

/** 各场景通知音配置 */
export interface NotificationSoundSettings {
  /** 任务完成 */
  taskComplete?: NotificationSoundId
  /** 权限审批（含 AskUser） */
  permissionRequest?: NotificationSoundId
  /** 计划审批 */
  exitPlanMode?: NotificationSoundId
  /** Todo / 日程到期提醒 */
  planningReminder?: NotificationSoundId
}

/** 语音输入供应商 */
export type VoiceDictationProvider = 'doubao'

/** 豆包 ASR 连接模式 */
export type VoiceDictationEndpointMode = 'async' | 'duplex'

/** 语音输入输出方式 */
export type VoiceDictationOutputMode = 'auto' | 'clipboard' | 'proma-input'

/** 语音输入浮窗位置 */
export interface VoiceDictationWindowPosition {
  x: number
  y: number
  /** 窗口相对于所在屏幕 workArea 的归一化水平偏移 (0~1) */
  relativeX?: number
  /** 窗口相对于所在屏幕 workArea 的归一化垂直偏移 (0~1) */
  relativeY?: number
}

/** 语音输入设置（渲染进程读取到的是解密后的值） */
export interface VoiceDictationSettings {
  /** 是否启用语音输入 */
  enabled: boolean
  /** 是否允许按住输入框说话（缺省视为 true），关闭后仅保留麦克风按钮 */
  holdToTalkEnabled?: boolean
  /** 语音识别供应商 */
  provider: VoiceDictationProvider
  /** 豆包 APP ID，对应 X-Api-App-Key 请求头 */
  appId: string
  /** 豆包 Access Token，对应 X-Api-Access-Key 请求头 */
  accessToken: string
  /** 豆包 Resource ID */
  resourceId: string
  /** 语言，空字符串表示自动 */
  language: string
  /** WebSocket 端点模式 */
  endpointMode: VoiceDictationEndpointMode
  /** 输出方式 */
  outputMode: VoiceDictationOutputMode
  /** 自定义热词，按行或逗号分隔，启动识别时直传给豆包 ASR */
  customHotwords: string
  /** 语音输入浮窗上次拖动后的位置 */
  windowPosition?: VoiceDictationWindowPosition
}

/** 语音输入设置更新 */
export type VoiceDictationSettingsUpdate = Partial<VoiceDictationSettings>

/** 落盘配置，保留旧字段用于从 MVP 早期版本平滑迁移 */
export interface VoiceDictationPersistedSettings extends Partial<VoiceDictationSettings> {
  /** @deprecated 使用 appId */
  appKey?: string
  /** @deprecated 使用 accessToken */
  accessKey?: string
}

/** 语音输入转写事件 */
export interface VoiceDictationTranscriptEvent {
  sessionId: string
  text: string
  isFinal: boolean
}

/** 语音输入状态事件 */
export interface VoiceDictationStateEvent {
  sessionId?: string
  status: 'idle' | 'connecting' | 'recording' | 'stopping' | 'completed' | 'error'
  message?: string
}

/** 渲染进程请求切换听写时携带的来源输入框。 */
export interface VoiceDictationToggleInput {
  sourceInputId?: string
}

/** 主进程冻结的一次听写输出上下文。 */
export interface VoiceDictationOutputContext {
  /** 本次听写是否写入 Proma 内部输入框。 */
  routeToPromaInput: boolean
  /** 会话开始时选择的输出模式。 */
  outputMode: VoiceDictationOutputMode
}

/** 主进程确认开始听写时，告知渲染进程本次输出是否应路由到 Proma 输入框。 */
export interface VoiceDictationShownEvent {
  routeToPromaInput: boolean
  /** 主进程生成的冻结输出上下文 ID，后续 preview / commit / cancel 必须原样带回。 */
  outputContextId: string
  sourceInputId?: string
}

/** 外部应用听写状态条的实时显示数据。 */
export interface VoiceDictationIndicatorEvent {
  state: 'preparing' | 'recording' | 'stopping'
  /** 已归一化、平滑处理后的麦克风音量（0~1）。 */
  volume: number
  /** 尚未提交给第三方应用的实时转写文本。 */
  transcript: string
}

/** 开始语音输入会话参数 */
export interface VoiceDictationStartInput {
  sessionId: string
}

/** 语音音频分片 */
export interface VoiceDictationAudioChunkInput {
  sessionId: string
  data: ArrayBuffer
}

/** 将当前识别结果作为 Proma 输入框中的临时组合文本预览。 */
export interface VoiceDictationPreviewInput {
  sessionId: string
  text: string
  /** 本次听写会话冻结的 Proma 输入目标；null 表示不路由到内部输入框。 */
  targetInputId?: string | null
  /** 主进程生成的冻结输出上下文 ID。 */
  outputContextId?: string
}

/** 结束语音输入会话参数 */
export interface VoiceDictationStopInput {
  /** 当前 ASR WebSocket 会话 ID */
  sessionId: string
  /** 跨 ASR 重连保持稳定的听写会话 ID */
  previewSessionId?: string
  /** 取消预览时应清理的 Proma 输入目标。 */
  targetInputId?: string | null
  /** 主进程生成的冻结输出上下文 ID。 */
  outputContextId?: string
}

/** 输出语音输入文本参数 */
export interface VoiceDictationCommitInput {
  sessionId: string
  text: string
  /** 本次听写会话冻结的 Proma 输入目标；null 表示不路由到内部输入框。 */
  targetInputId?: string | null
  /** 主进程生成的冻结输出上下文 ID。 */
  outputContextId?: string
}

/** 主窗口接收的语音组合文本事件。 */
export interface VoiceDictationTextEvent {
  sessionId: string
  text: string
  /** 本次听写会话冻结的 Proma 输入目标；null 表示交给全局 fallback 处理。 */
  targetInputId?: string | null
}

/** 渲染进程确认最终听写文本是否被目标输入框消费。 */
export interface VoiceDictationTextDeliveryInput {
  sessionId: string
  delivered: boolean
}

/** 调整语音输入浮窗尺寸参数 */
export interface VoiceDictationResizeInput {
  height: number
}

/** 输出语音输入文本结果 */
export interface VoiceDictationCommitResult {
  mode: 'proma-input' | 'cursor' | 'clipboard'
  success: boolean
  message: string
}

/** 语音输入测试结果 */
export interface VoiceDictationTestResult {
  success: boolean
  message: string
}

/** 麦克风权限检查结果 */
export interface MicPermissionResult {
  status: 'granted' | 'denied' | 'not-determined' | 'unsupported'
  platform: NodeJS.Platform
}

/**
 * 用户自定义快捷键覆盖（持久化到 settings.json）
 *
 * 字段三态语义：
 * - `undefined`（字段缺失）→ 使用默认快捷键
 * - 非空字符串 → 使用该自定义 accelerator
 * - `null` → 用户已主动禁用此平台的快捷键，不注册任何监听
 */
export interface ShortcutOverrides {
  [shortcutId: string]: {
    mac?: string | null
    win?: string | null
  }
}

/** 主题模式 */
export type ThemeMode = 'light' | 'dark' | 'system' | 'special'

/** 所有合法的特殊风格值（白名单，新增主题时只需追加这里） */
export const THEME_STYLES = [
  'default',
  'ocean-light',
  'ocean-dark',
  'forest-light',
  'forest-dark',
  'slate-light',
  'slate-dark',
  'terminal-dark',
] as const

/** 特殊风格主题 */
export type ThemeStyle = (typeof THEME_STYLES)[number]

/** 默认主题模式 */
export const DEFAULT_THEME_MODE: ThemeMode = 'dark'

/** 默认特殊风格 */
export const DEFAULT_THEME_STYLE: ThemeStyle = 'default'

/** Markdown 预览字号档位（正文 / 代码 / 终端三轴共用同一套档位） */
export type MarkdownFontSize = 'small' | 'medium' | 'large'

/** 默认 Markdown 字号档位 */
export const DEFAULT_MARKDOWN_FONT_SIZE: MarkdownFontSize = 'medium'

/** 三轴连续可调字号的范围与默认值（px），轴键与渲染层 FontAxis 对齐 */
export const FONT_SIZE_PX_RANGES = {
  content: { min: 12, max: 20, default: 15 },
  code: { min: 10, max: 18, default: 13 },
  terminal: { min: 10, max: 18, default: 13 },
} as const

/** 单轴字号范围与默认值 */
export type FontSizePxRange = (typeof FONT_SIZE_PX_RANGES)[keyof typeof FONT_SIZE_PX_RANGES]

/** 只读兼容：旧三档字段按轴映射到当年的实际字号 */
export const LEGACY_FONT_SIZE_PX_BY_AXIS: Record<keyof typeof FONT_SIZE_PX_RANGES, Record<MarkdownFontSize, number>> = {
  content: { small: 13, medium: 15, large: 17 },
  code: { small: 11, medium: 13, large: 15 },
  terminal: { small: 11, medium: 13, large: 15 },
}

/**
 * 字号数值字段越界钳制
 *
 * 非数字（含缺省）返回 undefined，让读取方继续回落到旧档位或该轴默认值。
 */
export function clampFontSizePx(value: unknown, range: FontSizePxRange): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.min(range.max, Math.max(range.min, Math.round(value)))
}

/**
 * 给无视觉输入能力的 Agent 使用的独立视觉模型路由。
 * 仅保存用户已有渠道和模型的 ID，凭据继续由渠道加密存储管理。
 */
export interface VisionRelaySettings {
  enabled: boolean
  channelId?: string
  modelId?: string
}

/** 可在通用设置中关闭的本地生产力工具；缺省保持开启以兼容已有用户。 */
export interface ProductivityToolsSettings {
  todosEnabled: boolean
  calendarEnabled: boolean
  obsidianEnabled: boolean
}

export const DEFAULT_PRODUCTIVITY_TOOLS_SETTINGS: ProductivityToolsSettings = {
  todosEnabled: true,
  calendarEnabled: true,
  obsidianEnabled: true,
}

/** 容错读取旧配置与手写 settings.json，未知或缺失字段默认开启。 */
export function normalizeProductivityToolsSettings(input: unknown): ProductivityToolsSettings {
  const raw = input && typeof input === 'object' ? input as Partial<ProductivityToolsSettings> : {}
  return {
    todosEnabled: typeof raw.todosEnabled === 'boolean' ? raw.todosEnabled : true,
    calendarEnabled: typeof raw.calendarEnabled === 'boolean' ? raw.calendarEnabled : true,
    obsidianEnabled: typeof raw.obsidianEnabled === 'boolean' ? raw.obsidianEnabled : true,
  }
}

/**
 * Proma 自操作能力：允许 Agent 通过内部调试通道观察与操作 Proma 自身界面。
 * 默认关闭；开启后 Agent 只能读取展示类设置、切换视图/面板与修改白名单内的展示偏好。
 */
export interface PromaSelfOperateSettings {
  enabled: boolean
}

export const DEFAULT_PROMA_SELF_OPERATE_SETTINGS: PromaSelfOperateSettings = {
  enabled: false,
}

/** 容错读取旧配置与手写 settings.json：缺失或脏数据一律按关闭处理。 */
export function normalizePromaSelfOperateSettings(input: unknown): PromaSelfOperateSettings {
  const raw = input && typeof input === 'object' ? input as Partial<PromaSelfOperateSettings> : {}
  return {
    enabled: raw.enabled === true,
  }
}

/**
 * Computer Use 能力：允许 Agent 直接操作本机其他桌面应用。
 * 默认关闭；开启后 Agent 可枚举/聚焦窗口、点击拖拽滚动、输入文本与按键，
 * 每一步操作都会显示在悬浮小窗里，并写入脱敏审计日志。
 */
export interface ComputerUseSettings {
  /** 是否启用（默认 false） */
  enabled: boolean
  /** 单次会话最多执行的副作用动作数（默认 40，范围 1-200；截图/列举窗口不计） */
  maxActionsPerSession?: number
  /** 两个副作用动作之间的最小间隔（毫秒，默认 300，范围 0-5000） */
  actionIntervalMs?: number
}

export const DEFAULT_COMPUTER_USE_SETTINGS: ComputerUseSettings = {
  enabled: false,
  maxActionsPerSession: COMPUTER_USE_DEFAULT_MAX_ACTIONS,
  actionIntervalMs: COMPUTER_USE_DEFAULT_ACTION_INTERVAL_MS,
}

function clampOptionalNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

/** 容错读取脏数据：开关只认 true，数值按范围钳制，非法值回落默认。 */
export function normalizeComputerUseSettings(input: unknown): ComputerUseSettings {
  const raw = input && typeof input === 'object' ? input as Partial<ComputerUseSettings> : {}
  return {
    enabled: raw.enabled === true,
    maxActionsPerSession: clampOptionalNumber(
      raw.maxActionsPerSession,
      COMPUTER_USE_MAX_ACTIONS_RANGE.min,
      COMPUTER_USE_MAX_ACTIONS_RANGE.max,
      COMPUTER_USE_DEFAULT_MAX_ACTIONS,
    ),
    actionIntervalMs: clampOptionalNumber(
      raw.actionIntervalMs,
      COMPUTER_USE_ACTION_INTERVAL_RANGE.min,
      COMPUTER_USE_ACTION_INTERVAL_RANGE.max,
      COMPUTER_USE_DEFAULT_ACTION_INTERVAL_MS,
    ),
  }
}

/**
 * 内置联网检索 provider（开源版 BYOK）。
 * - auto：保持历史行为，抓取 Bing / DuckDuckGo 搜索结果页
 * - exa / brave / tavily：调用对应厂商的 API-Key 检索接口，失败时自动回落 auto
 * Key 本身不存在这里，统一复用「连接」目录的凭证存储（按 serverName 读取）。
 */
export type WebSearchProvider = 'auto' | 'exa' | 'brave' | 'tavily'

export const WEB_SEARCH_PROVIDERS: WebSearchProvider[] = ['auto', 'exa', 'brave', 'tavily']

/** 容错读取脏数据：非法或缺失一律回落 auto（= 历史抓取行为）。 */
export function normalizeWebSearchProvider(input: unknown): WebSearchProvider {
  return WEB_SEARCH_PROVIDERS.includes(input as WebSearchProvider)
    ? input as WebSearchProvider
    : 'auto'
}

/** auto 之外真正需要 API Key 的 provider。 */
export type ApiKeyWebSearchProvider = Exclude<WebSearchProvider, 'auto'>

/**
 * provider 与「连接」目录凭证的对应关系。
 * 渲染层用它拼 `saveMcpApiKey` 的入参，主进程用它扫同一个凭证文件，两边只有一份定义。
 */
export interface WebSearchProviderKeyTarget {
  id: ApiKeyWebSearchProvider
  /** 展示名 */
  label: string
  /** integration-catalog.ts 里的 serverName（凭证主键的一部分） */
  serverName: string
  /** 历史/别名 serverName，读取凭证时一并兼容 */
  aliasServerNames: string[]
}

export const WEB_SEARCH_PROVIDER_KEY_TARGETS: Record<ApiKeyWebSearchProvider, WebSearchProviderKeyTarget> = {
  exa: { id: 'exa', label: 'Exa', serverName: 'exa', aliasServerNames: [] },
  brave: { id: 'brave', label: 'Brave Search', serverName: 'brave-search', aliasServerNames: ['brave'] },
  tavily: { id: 'tavily', label: 'Tavily', serverName: 'tavily-search', aliasServerNames: ['tavily'] },
}

/**
 * BYOK 生图能力：走 OpenAI 兼容的 `POST {baseUrl}/images/generations` 协议，
 * 由用户自带 API Key。默认关闭；未配置时 Agent 工具返回可读提示而不是报错。
 */
export interface ImageGenSettings {
  /** 是否启用（默认 false） */
  enabled?: boolean
  /** 服务地址，可填 `https://x/v1` 或 `https://x`，尾部斜杠自动归一 */
  baseUrl?: string
  /** 生图模型 ID */
  model?: string
  /** 默认尺寸（默认 1024x1024） */
  size?: string
  /** API Key；跟随 visionRelay 的习惯存在 settings.json 里 */
  apiKey?: string
}

export const DEFAULT_IMAGE_GEN_SETTINGS: ImageGenSettings = {
  enabled: false,
  size: '1024x1024',
}

/** 常见尺寸下拉值（设置界面与生图工具描述共用；渲染层也要用，所以放在 types） */
export const IMAGE_GEN_SIZE_OPTIONS = ['1024x1024', '1024x1536', '1536x1024', '512x512', '256x256'] as const

/** 单次生图允许的帧数范围（frames > 1 时合成循环 GIF）。 */
export const IMAGE_GEN_FRAMES_RANGE = { min: 2, max: 16 } as const
export const IMAGE_GEN_DEFAULT_FRAMES = 1

/** 容错读取脏数据：布尔只认真 true，字符串去空白，帧数按范围钳制。 */
export function normalizeImageGenSettings(input: unknown): ImageGenSettings {
  const raw = input && typeof input === 'object' ? input as Partial<ImageGenSettings> : {}
  const readText = (value: unknown): string | undefined => {
    if (typeof value !== 'string') return undefined
    const trimmed = value.trim()
    return trimmed ? trimmed : undefined
  }
  const size = readText(raw.size)
  return {
    enabled: raw.enabled === true,
    baseUrl: readText(raw.baseUrl),
    model: readText(raw.model),
    size: size ?? DEFAULT_IMAGE_GEN_SETTINGS.size,
    apiKey: readText(raw.apiKey),
  }
}

/** 生图工具单次允许的最大帧数。 */
export function normalizeImageGenFrames(input: unknown): number {
  if (typeof input !== 'number' || !Number.isFinite(input)) return IMAGE_GEN_DEFAULT_FRAMES
  return Math.min(IMAGE_GEN_FRAMES_RANGE.max, Math.max(IMAGE_GEN_FRAMES_RANGE.min, Math.round(input)))
}

/** 应用设置 */
export interface AppSettings {
  /** 主题模式 */
  themeMode: ThemeMode
  /** 特殊风格主题 */
  themeStyle?: ThemeStyle
  /** Agent 默认渠道 ID（由当前 Agent Core 解释） — 当前选中的渠道 */
  agentChannelId?: string
  /** Google AI Ultra 订阅登录使用的 Google OAuth Desktop 客户端凭据（用户在 Google Cloud 自行注册） */
  googleAiUltraOAuth?: { clientId: string; clientSecret: string }
  /** Agent 默认模型 ID */
  agentModelId?: string
  /** Agent 当前工作区 ID */
  agentWorkspaceId?: string
  /** Windows 上用户最近一次明确选择的 Agent 终端 Shell；未设置时使用系统默认。 */
  lastWindowsTerminalProfile?: TerminalProfile
  /** Windows 上 Agent Bash 工具的运行环境；默认自动选择 Git Bash，WSL 需用户显式启用。 */
  windowsShellPreference?: WindowsShellPreference
  /** 侧栏「自动任务」合成项目组在项目列表中的位置索引（默认 0 = 最靠前；可拖拽调整） */
  agentAutomationGroupOrder?: number
  /** 是否已完成 Onboarding 流程（v0.25.6 移除引导流程后仅保留兼容旧配置） */
  onboardingCompleted?: boolean
  /** 已完成的 Onboarding 版本（v0.25.6 移除引导流程后仅保留兼容旧配置） */
  onboardingVersion?: number
  /** 是否跳过了环境检测 */
  environmentCheckSkipped?: boolean
  /** 最后一次环境检测结果（缓存） */
  lastEnvironmentCheck?: EnvironmentCheckResult
  /** 是否启用桌面通知 */
  notificationsEnabled?: boolean
  /** 是否启用通知提示音（阻塞 Hook 触发时播放） */
  notificationSoundEnabled?: boolean
  /** 各场景通知音选择 */
  notificationSounds?: NotificationSoundSettings
  /**
   * Windows「Agent 状态通知」（默认 false）
   *
   * 开启后托盘 tooltip 反映 Agent 总体运行状态，并附上等待你确认/操作的会话标题；
   * 关闭时恢复默认 tooltip 且不再随状态更新。
   */
  trayAgentStatusEnabled?: boolean
  /** 标签页持久化状态（重启恢复） */
  tabState?: PersistedTabSettings
  /** Agent 思考模式 */
  agentThinking?: ThinkingConfig
  /** Agent 推理深度 */
  agentEffort?: AgentEffort
  /** OpenAI 新会话默认思考深度 */
  defaultOpenAIThinkingLevel?: AgentThinkingLevel
  /** Agent 最大预算（美元/次） */
  agentMaxBudgetUsd?: number
  /** Agent 最大轮次（0 或 undefined = SDK 默认） */
  agentMaxTurns?: number
  /**
   * Claude 缓存保温（默认 true，缺省视为开启）
   *
   * 只对受支持的官方 Claude 模型生效：用短时缓存减少同一会话的重复计费。
   * 开启时 adapter 传 Pi 官方的 'streaming'（只在活跃运行期间预热，不会在后台或空闲时发请求），
   * 关闭时传 'off'。
   */
  claudeCacheWarmingEnabled?: boolean
  /** 自动归档天数（0 = 禁用，默认 7） */
  archiveAfterDays?: number
  /** 发送消息快捷键模式：true = Cmd/Ctrl+Enter 发送，false(默认) = Enter 发送 */
  sendWithCmdEnter?: boolean
  /** 用户自定义快捷键覆盖 */
  shortcutOverrides?: ShortcutOverrides
  /** 左侧会话列表悬浮预览迷你地图（默认 false，需手动开启） */
  sessionHoverPreviewEnabled?: boolean
  /** 粘贴超过阈值的长文本时是否自动转为附件（默认 false） */
  longTextPasteAsAttachmentEnabled?: boolean
  /** 输入框是否渲染 Markdown 富文本格式（默认 false，关闭后为纯文本模式，仍保留 Mention 引用） */
  richTextRenderingEnabled?: boolean
  /** 左侧栏底部常驻显示当前会话用量（默认 false，关闭后仍可悬停查看） */
  sidebarUsageBadgeEnabled?: boolean
  /** Markdown 预览字号档位（默认 'medium'，对应 15px） */
  markdownFontSize?: MarkdownFontSize
  /** 代码轴字号档位（代码块与内联代码，默认 'medium'，对应 13px） */
  codeFontSize?: MarkdownFontSize
  /** 终端轴字号档位（Agent 终端 xterm.js，默认 'medium'，对应 13px） */
  terminalFontSize?: MarkdownFontSize
  /** 正文轴字号（px，连续可调）；缺省时回落到 markdownFontSize 旧档位 */
  contentFontSizePx?: number
  /** 代码轴字号（px，连续可调）；缺省时回落到 codeFontSize 旧档位 */
  codeFontSizePx?: number
  /** 终端轴字号（px，连续可调）；缺省时回落到 terminalFontSize 旧档位 */
  terminalFontSizePx?: number
  /** 应用图标变体 ID（dock + window icon），'default' 或 logo 变体 id */
  appIconVariant?: string
  /** 语音输入设置（Access Token 以加密态存储，由专用服务解密后返回渲染进程） */
  voiceDictation?: VoiceDictationPersistedSettings
  /** 飞书 Session 镜像设置：每个 Proma Session 可创建一个仅包含用户与指定 Bot 的飞书群 */
  feishuSessionMirror?: FeishuSessionMirrorSettings
  /** 无视觉输入能力 Agent 的视觉助手路由 */
  visionRelay?: VisionRelaySettings
  /** Codex 响应速度默认值：新建会话继承该值，不再重置为「标准」（v0.21.67 对齐） */
  defaultCodexFastMode?: boolean
  /** Todo、日程与 Obsidian 的可见性和 Agent 工具注入开关，默认全部开启。 */
  productivityTools: ProductivityToolsSettings
  /**
   * Proma 自操作：允许 Agent 通过内部调试通道观察与操作自身界面。
   * 默认关闭（undefined 与 false 等价）。
   */
  promaSelfOperate?: PromaSelfOperateSettings
  /**
   * Computer Use：允许 Agent 直接操作本机其他桌面应用。
   * 默认关闭（undefined 与 false 等价）；开启后带限流、急停与审计。
   */
  computerUse?: ComputerUseSettings
  /**
   * 内置 WebSearch 的检索后端。默认 'auto'（抓取搜索引擎结果页）；
   * 选 exa/brave/tavily 时复用「连接」目录里同名服务已保存的 API Key，失败自动回落 auto。
   */
  webSearchProvider?: WebSearchProvider
  /** BYOK 生图（OpenAI 兼容 images 协议）。默认关闭。 */
  imageGen?: ImageGenSettings
  /** 启动时自动清理临时文件（proma-preview、proma-installers），默认 true */
  autoCleanupTempOnStart?: boolean
  /** 自动清理 N 天前已归档会话的 SDK 数据（0 = 禁用，默认 0） */
  autoCleanupArchivedDays?: number
  /**
   * Agent 代创建 git commit / PR 时是否附加 Proma 推广标识。
   * 默认 true：commit trailer `Made-with: Proma`，PR body 末尾含 https://proma.cool 与 https://github.com/proma-ai/Proma。
   * 关闭后不注入任何 Proma 归因，并覆盖 Claude SDK 默认 Co-Authored-By。
   */
  gitAttributionEnabled?: boolean
  /** 主窗口状态（大小、位置、是否最大化） */
  mainWindowState?: MainWindowState
  /**
   * 「企业 Skills」本地共享库源目录（绝对路径列表）。
   * 开源版没有云端团队库，这里用「共享目录」做等价物：管理员把 skill 包
   * （每个一级子目录 = 一个包，内含 SKILL.md）放进共享目录，成员在 Skills 视图
   * 里浏览 / 只读预览 / 手动安装到当前项目或全局。
   */
  enterpriseSkillsDirs?: string[]
  /**
   * 「开放 API」本地兼容网关总开关。
   * 默认 false：不监听任何端口；只有显式打开才 listen 127.0.0.1。
   */
  openApiEnabled?: boolean
  /** 本地兼容网关监听端口（始终只绑 127.0.0.1），默认 3927。 */
  openApiPort?: number
  /** 默认渠道：客户端只给裸模型名、且多个渠道都含该模型时优先用它。 */
  openApiDefaultChannelId?: string
  /** 单个密钥每分钟请求上限（内存滑窗），默认 60。 */
  openApiRateLimitPerMinute?: number
  /**
   * 命令快照（Bash / PowerShell）的允许目录前缀，默认空数组 = 不限制（保持现状）。
   *
   * 只在 settings.json 里手填，设置界面不提供开关，例如：
   *   "agentShellSnapshotRoots": ["D:\\\\work\\\\projects", "D:\\\\.proma\\\\agent-workspaces"]
   * 非空时：只有命令生效 cwd 落在其中某个前缀之下才做快照，且快照/扫描根取该前缀本身
   * （命令目录太深、或整仓太大时用它把扫描范围收敛到真正关心的目录）；不在任何前缀下则完全不快照。
   * 每项必须是绝对路径，相对路径与重复项在读取时被丢弃。
   */
  agentShellSnapshotRoots?: string[]
  /**
   * 回退时是否覆回「命令执行前就已是改动状态」的文件，默认 false（保守）。
   *
   * false：这类文件不自动覆回（覆回会连带丢弃你在命令前的手工改动之外的内容判断），
   * 只把命令前的内容另存到快照目录的 pending/ 下，并在未恢复提示里给出可手动取回的路径；
   * true：直接按命令前的快照覆回，并在已恢复文件上标注「（含回退前的手工改动）」。
   */
  agentRewindRestoreDirty?: boolean
  /**
   * 严格命令快照模式，默认 false（保持现状）。
   *
   * mtime 降级模式原本不做任何命令前扫描，因此「命令前就已是未跟踪状态」的文件拿不到命令前内容。
   * true：在降级成 mtime 之前，先对未跟踪候选做一次带预算的命令前扫描（跳过 node_modules/.git），
   * 预算内就把内容存进 blobs/，回退时这些未跟踪文件也能还原；只有这次扫描本身超预算才退回 mtime 降级，
   * 并在未恢复提示里写明「严格模式扫描未跟踪文件超预算（已扫 N 项）」。
   * false：mtime 降级照旧不做命令前扫描，如实报「命令前内容未记录」，不误删任何文件。
   */
  agentShellStrictSnapshot?: boolean
  /**
   * 命令快照预算（只在 settings.json 手填，缺省即保持内置默认值 = 现状）。
   * 每项独立生效；填 0 / 负数 / 非数字的字段忽略，回落内置默认。
   */
  agentShellSnapshotBudget?: {
    /** 子树跟踪文件数上限，默认 20000。 */
    maxTrackedFiles?: number
    /** status 改动条目数上限，默认 2000。 */
    maxStatusEntries?: number
    /** 非 git 子树快照文件数上限，默认 2000。 */
    maxDirFiles?: number
    /** 非 git 子树快照累计字节上限，默认 64MiB。 */
    maxDirBytes?: number
    /** 非 git 子树遍历墙上时间上限（毫秒），默认 2000。 */
    dirScanTimeoutMs?: number
    /** mtime 窗口遍历墙上时间上限（毫秒），默认 4000。 */
    mtimeScanTimeoutMs?: number
  }

  // ── Stage D：Bot / Super-Agent 引擎（强行移植，默认全关）──
  /** Bot 引擎总开关；关闭时不注册 Bot IPC、不显示 Bot 入口 */
  botEnabled?: boolean
  /** 允许 Bot 引擎使用 Computer Use（官方 0.25.52 顶层同名设置） */
  botComputerUseEnabled?: boolean
  /** 允许 Bot 选择自定义（本地 BYOK）模型（官方 0.25.52 顶层同名设置） */
  botCustomModelEnabled?: boolean
}

/** 主窗口大小、位置和最大化状态 */
export interface MainWindowState {
  width: number
  height: number
  x: number
  y: number
  isMaximized: boolean
}

/** 持久化的标签页状态 */
export interface PersistedTabSettings {
  tabs: import('../renderer/atoms/tab-atoms').TabItem[]
  activeTabId: string | null
}

/** 设置 IPC 通道 */
export const SETTINGS_IPC_CHANNELS = {
  GET: 'settings:get',
  UPDATE: 'settings:update',
  UPDATE_SYNC: 'settings:update-sync',
  GET_SYSTEM_THEME: 'settings:get-system-theme',
  ON_SYSTEM_THEME_CHANGED: 'settings:system-theme-changed',
  /** 用户手动切换主题时广播给所有窗口 */
  ON_THEME_SETTINGS_CHANGED: 'settings:theme-settings-changed',
} as const

/** Scratch Pad IPC 通道 */
export const SCRATCH_PAD_IPC_CHANNELS = {
  /** 从磁盘加载 scratch-pad.md 内容 */
  LOAD: 'scratch-pad:load',
  /** 保存内容到 scratch-pad.md */
  SAVE: 'scratch-pad:save',
  /** 同步保存（beforeunload 场景） */
  SAVE_SYNC: 'scratch-pad:save-sync',
  /** 导出为 Markdown 到指定目录 */
  EXPORT: 'scratch-pad:export',
  /** 打开保存对话框选择导出路径 */
  CHOOSE_EXPORT_PATH: 'scratch-pad:choose-export-path',
  /** 将图片写入系统剪贴板 */
  COPY_IMAGE: 'scratch-pad:copy-image',
} as const

/** 应用图标 IPC 通道 */
export const APP_ICON_IPC_CHANNELS = {
  /** 设置应用图标（variant ID） */
  SET: 'app-icon:set',
} as const

/**
 * 联网检索与生图的辅助 IPC 通道
 *
 * 读写 API Key 仍复用「连接」目录的既有通道（`mcp:save-api-key` / `mcp:list-api-keys`），
 * 这里只负责「测试」和「Key 状态查询」，避免另建一套钥匙串。
 */
export const WEB_SEARCH_IPC_CHANNELS = {
  /** 用当前配置的 provider 跑一次真实检索 */
  TEST_PROVIDER: 'web-search:test-provider',
  /** 查询当前 provider 的 Key 配置状态（只返回掩码，不回传明文） */
  KEY_STATUS: 'web-search:key-status',
} as const

/** 生图辅助 IPC 通道 */
export const IMAGE_GEN_IPC_CHANNELS = {
  /** 用（可能尚未保存的）渠道配置跑一次极小尺寸试生成，产物落临时目录后即删 */
  TEST: 'image-gen:test',
} as const

/** Dock/Launcher 角标 IPC 通道 */
export const DOCK_BADGE_IPC_CHANNELS = {
  /** 设置系统应用角标数量 */
  SET_COUNT: 'dock-badge:set-count',
} as const

/** 快速任务窗口 IPC 通道 */
export const QUICK_TASK_IPC_CHANNELS = {
  /** 提交快速任务（渲染进程 → 主进程） */
  SUBMIT: 'quick-task:submit',
  /** 隐藏快速任务窗口 */
  HIDE: 'quick-task:hide',
  /** 通知渲染进程聚焦输入框 */
  FOCUS: 'quick-task:focus',
  /** 重新注册全局快捷键（设置变更后） */
  REREGISTER_GLOBAL_SHORTCUTS: 'quick-task:reregister-global-shortcuts',
  /** 查询当前已成功注册的全局快捷键 */
  GET_GLOBAL_SHORTCUT_REGISTRATION_STATUS: 'quick-task:get-global-shortcut-registration-status',
} as const

/** 语音输入 IPC 通道 */
export const VOICE_DICTATION_IPC_CHANNELS = {
  /** 获取语音输入设置 */
  GET_SETTINGS: 'voice-dictation:get-settings',
  /** 更新语音输入设置 */
  UPDATE_SETTINGS: 'voice-dictation:update-settings',
  /** 测试豆包 ASR 连接 */
  TEST_CONNECTION: 'voice-dictation:test-connection',
  /** 唤起或停止语音输入浮窗 */
  TOGGLE: 'voice-dictation:toggle',
  /** 开始语音输入会话 */
  START: 'voice-dictation:start',
  /** 发送音频分片 */
  SEND_AUDIO: 'voice-dictation:send-audio',
  /** 停止语音输入会话 */
  STOP: 'voice-dictation:stop',
  /** 取消语音输入会话 */
  CANCEL: 'voice-dictation:cancel',
  /** 同步 Proma 输入框中的临时识别文本 */
  PREVIEW: 'voice-dictation:preview',
  /** 输出最终文本 */
  COMMIT: 'voice-dictation:commit',
  /** 隐藏语音输入窗口 */
  HIDE: 'voice-dictation:hide',
  /** 调整语音输入窗口高度 */
  RESIZE: 'voice-dictation:resize',
  /** 窗口显示后通知渲染进程开始 */
  SHOWN: 'voice-dictation:shown',
  /** 全局快捷键请求当前录音停止 */
  TOGGLE_STOP: 'voice-dictation:toggle-stop',
  /** 转写文本事件 */
  TRANSCRIPT: 'voice-dictation:transcript',
  /** 状态事件 */
  STATE: 'voice-dictation:state',
  /** 外部应用听写状态条事件 */
  INDICATOR_STATE: 'voice-dictation:indicator-state',
  /** 主窗口上报麦克风音量，用于外部应用状态条。 */
  REPORT_VOLUME: 'voice-dictation:report-volume',
  /** 主窗口上报实时转写，用于外部应用状态条。 */
  REPORT_TRANSCRIPT: 'voice-dictation:report-transcript',
  /** 主窗口插入文本 */
  INSERT_TEXT: 'voice-dictation:insert-text',
  /** 主窗口确认最终文本是否已被输入目标消费。 */
  ACK_INSERT_TEXT: 'voice-dictation:ack-insert-text',
  /** 主窗口更新临时组合文本 */
  PREVIEW_TEXT: 'voice-dictation:preview-text',
  /** 主窗口撤销临时组合文本 */
  CLEAR_PREVIEW_TEXT: 'voice-dictation:clear-preview-text',
  /** 检查麦克风权限状态 */
  CHECK_MIC_PERMISSION: 'voice-dictation:check-mic-permission',
  /** 请求麦克风权限 */
  REQUEST_MIC_PERMISSION: 'voice-dictation:request-mic-permission',
} as const

/** 快速任务提交输入 */
export interface QuickTaskSubmitInput {
  /** 任务文本内容 */
  text: string
  /** 目标模式 */
  mode: 'chat' | 'agent'
  /** 附件列表（base64 编码或本地路径引用） */
  files?: QuickTaskFile[]
}

/** 快速任务附件 */
export interface QuickTaskFile {
  filename: string
  mediaType: string
  base64?: string
  sourcePath?: string
  size: number
}

/** 主窗口接收的快速任务打开会话数据 */
export interface QuickTaskOpenSessionData {
  mode: 'chat' | 'agent'
  text: string
  files?: QuickTaskFile[]
}

/** 菜单栏打开 Agent 会话事件 */
export interface TrayOpenAgentSessionData {
  /** Agent 会话 ID */
  sessionId: string
  /** 标签页标题 */
  title: string
}

/** 菜单栏创建会话事件 */
export interface TrayCreateSessionData {
  /** 目标模式 */
  mode: 'chat' | 'agent'
}

/** 菜单栏 IPC 事件通道 */
export const TRAY_IPC_CHANNELS = {
  /** 打开已有 Agent 会话 */
  OPEN_AGENT_SESSION: 'tray:open-agent-session',
  /** 创建新会话 */
  CREATE_SESSION: 'tray:create-session',
} as const

/** 存储管理 IPC 通道 */
export const STORAGE_IPC_CHANNELS = {
  /** 计算各目录存储统计 */
  GET_STATS: 'storage:get-stats',
  /** 按选项清理存储 */
  CLEANUP: 'storage:cleanup',
  /** 仅清理临时文件（启动时/快速清理） */
  CLEANUP_TEMP: 'storage:cleanup-temp',
} as const

// ===== 企业 Skills（本地共享目录形式的团队共享库）=====

/**
 * 归一化企业 Skills 源目录：非数组 → []；丢弃非字符串/空白；trim；按原样去重；
 * 只保留绝对路径（用纯字符串判断，本模块会被 preload 打包，preload 是 sandbox，
 * 不能引入 node:fs / node:path）。
 * 「目录是否真实存在」由主进程侧 `enterprise-skill-service` 在扫描时过滤。
 */
export function normalizeEnterpriseSkillsDirs(input: unknown): string[] {
  if (!Array.isArray(input)) return []
  const out: string[] = []
  for (const item of input) {
    if (typeof item !== 'string') continue
    const value = item.trim()
    if (!value) continue
    // 绝对路径：POSIX 以 / 开头；Windows 形如 C:\ 或 C:/，或以 \\ 开头的 UNC 路径
    const isAbsolute =
      value.startsWith('/') ||
      value.startsWith('\\\\') ||
      /^[A-Za-z]:[\\/]/.test(value)
    if (!isAbsolute) continue
    if (out.includes(value)) continue
    out.push(value)
  }
  return out
}

// ===== 命令快照（Bash / PowerShell）目录前缀与脏文件覆回策略 =====

/**
 * 归一化命令快照允许目录前缀：口径与企业 Skills 源目录完全一致
 * （非数组 → []；非字符串/空白丢弃；trim；只保留绝对路径；按原样去重）。
 * 同样只用纯字符串判断绝对路径，因为本模块会被打进 sandbox 的 preload。
 */
export function normalizeAgentShellSnapshotRoots(input: unknown): string[] {
  return normalizeEnterpriseSkillsDirs(input)
}

/** 脏文件覆回开关：只认真正的 true，缺省与脏数据一律保守（false）。 */
export function normalizeAgentRewindRestoreDirty(input: unknown): boolean {
  return input === true
}

/** 严格命令快照开关：只认真正的 true，缺省与脏数据一律回落现状（false）。 */
export function normalizeAgentShellStrictSnapshot(input: unknown): boolean {
  return input === true
}

/** 单个预算字段：只接受有限正数，其它（含 0、负数、NaN、字符串）一律回落默认。 */
function normalizeSnapshotBudgetNumber(input: unknown, fallback: number): number {
  return typeof input === 'number' && Number.isFinite(input) && input > 0 ? Math.floor(input) : fallback
}

/** 命令快照预算默认值（与 agent-shell-snapshot 内置常量一致，改动需同步）。 */
export const AGENT_SHELL_SNAPSHOT_BUDGET_DEFAULTS = {
  maxTrackedFiles: 20000,
  maxStatusEntries: 2000,
  maxDirFiles: 2000,
  maxDirBytes: 64 * 1024 * 1024,
  dirScanTimeoutMs: 2000,
  mtimeScanTimeoutMs: 4000,
} as const

/** 命令快照预算归一化：非对象回落整组默认；逐字段容错，脏字段回落该字段默认。 */
export function normalizeAgentShellSnapshotBudget(
  input: unknown,
): {
  maxTrackedFiles: number
  maxStatusEntries: number
  maxDirFiles: number
  maxDirBytes: number
  dirScanTimeoutMs: number
  mtimeScanTimeoutMs: number
} {
  const source = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const defaults = AGENT_SHELL_SNAPSHOT_BUDGET_DEFAULTS
  return {
    maxTrackedFiles: normalizeSnapshotBudgetNumber(source.maxTrackedFiles, defaults.maxTrackedFiles),
    maxStatusEntries: normalizeSnapshotBudgetNumber(source.maxStatusEntries, defaults.maxStatusEntries),
    maxDirFiles: normalizeSnapshotBudgetNumber(source.maxDirFiles, defaults.maxDirFiles),
    maxDirBytes: normalizeSnapshotBudgetNumber(source.maxDirBytes, defaults.maxDirBytes),
    dirScanTimeoutMs: normalizeSnapshotBudgetNumber(source.dirScanTimeoutMs, defaults.dirScanTimeoutMs),
    mtimeScanTimeoutMs: normalizeSnapshotBudgetNumber(source.mtimeScanTimeoutMs, defaults.mtimeScanTimeoutMs),
  }
}
