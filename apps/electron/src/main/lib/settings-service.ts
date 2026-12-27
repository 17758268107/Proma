/**
 * 应用设置服务
 *
 * 管理应用设置（主题模式等）的读写。
 * 存储在 ~/.proma/settings.json
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { getSettingsPath } from './config-paths'
import { DEFAULT_THEME_MODE, FONT_SIZE_PX_RANGES, clampFontSizePx, normalizeProductivityToolsSettings, normalizePromaSelfOperateSettings, normalizeComputerUseSettings, normalizeWebSearchProvider, normalizeImageGenSettings, normalizeAgentRewindRestoreDirty, normalizeAgentShellSnapshotRoots, normalizeAgentShellStrictSnapshot, normalizeAgentShellSnapshotBudget } from '../../types'
import type { AppSettings } from '../../types'
import { getTerminalProfilesForPlatform, isTerminalProfile } from '@proma/shared'

export function sanitizeWindowsTerminalProfile(input: unknown): AppSettings['lastWindowsTerminalProfile'] {
  return isTerminalProfile(input) && getTerminalProfilesForPlatform('win32').includes(input)
    ? input
    : undefined
}

/**
 * 获取应用设置
 *
 * 如果文件不存在，返回默认设置。
 */
export function getSettings(): AppSettings {
  const filePath = getSettingsPath()

  if (!existsSync(filePath)) {
    return {
      themeMode: DEFAULT_THEME_MODE,
      onboardingCompleted: false,
      environmentCheckSkipped: false,
      notificationsEnabled: true,
      longTextPasteAsAttachmentEnabled: false,
      richTextRenderingEnabled: false,
      feishuSessionMirror: { mode: 'off' },
      visionRelay: { enabled: false },
      windowsShellPreference: 'auto',
      agentThinking: { type: 'adaptive' },
      gitAttributionEnabled: true,
      claudeCacheWarmingEnabled: true,
      trayAgentStatusEnabled: false,
      sidebarUsageBadgeEnabled: false,
      botEnabled: false,
      botComputerUseEnabled: false,
      botCustomModelEnabled: false,
      productivityTools: normalizeProductivityToolsSettings(undefined),
      promaSelfOperate: normalizePromaSelfOperateSettings(undefined),
      computerUse: normalizeComputerUseSettings(undefined),
      // 联网检索缺省 auto：老配置文件保持历史抓取行为，不引入任何外部 API 调用
      webSearchProvider: normalizeWebSearchProvider(undefined),
      // 生图缺省关闭：BYOK 能力必须由用户显式配置渠道与 Key 后才可用
      imageGen: normalizeImageGenSettings(undefined),
      contentFontSizePx: FONT_SIZE_PX_RANGES.content.default,
      codeFontSizePx: FONT_SIZE_PX_RANGES.code.default,
      terminalFontSizePx: FONT_SIZE_PX_RANGES.terminal.default,
      // 命令快照（Bash/PowerShell）：默认不限制目录前缀（保持现状），命令前已脏的文件默认不自动覆回。
      agentShellSnapshotRoots: normalizeAgentShellSnapshotRoots(undefined),
      agentRewindRestoreDirty: normalizeAgentRewindRestoreDirty(undefined),
      agentShellStrictSnapshot: normalizeAgentShellStrictSnapshot(undefined),
      agentShellSnapshotBudget: normalizeAgentShellSnapshotBudget(undefined),
      ...openApiSettingsPatch({}),
    }
  }

  try {
    const raw = readFileSync(filePath, 'utf-8')
    const data = JSON.parse(raw) as Partial<AppSettings> & {
      experimentalAgentRuntimeSwitchEnabled?: boolean
      agentRuntime?: unknown
      agentChannelIds?: unknown
      builtinMcpDisabledIds?: unknown
      interfaceVariant?: unknown
      /** PR #1895 早期构建写入的无平台 profile 字段；仅在 Windows 上迁移。 */
      lastTerminalProfile?: unknown
    }
    // Pi-only：读取时丢弃旧 runtime selector、界面风格与 Claude 白名单，避免下次写回复活。
    const {
      experimentalAgentRuntimeSwitchEnabled: _legacyRuntimeSwitch,
      agentRuntime: _legacyAgentRuntime,
      agentChannelIds: _legacyAgentChannelIds,
      builtinMcpDisabledIds: _legacyBuiltinMcpDisabledIds,
      interfaceVariant: _legacyInterfaceVariant,
      lastTerminalProfile: legacyLastTerminalProfile,
      ...settings
    } = data
    // 灵动岛已退役（v0.22.80）：旧配置文件中可能残留的岛开关字段，读取时静默忽略（不校验、不报错、不主动改写用户配置）。
    return {
      ...settings,
      themeMode: data.themeMode || DEFAULT_THEME_MODE,
      onboardingCompleted: data.onboardingCompleted ?? false,
      environmentCheckSkipped: data.environmentCheckSkipped ?? false,
      notificationsEnabled: data.notificationsEnabled ?? true,
      longTextPasteAsAttachmentEnabled: data.longTextPasteAsAttachmentEnabled ?? false,
      richTextRenderingEnabled: data.richTextRenderingEnabled ?? false,
      feishuSessionMirror: data.feishuSessionMirror ?? { mode: 'off' },
      visionRelay: data.visionRelay ?? { enabled: false },
      windowsShellPreference: settings.windowsShellPreference ?? 'auto',
      lastWindowsTerminalProfile: process.platform === 'win32'
        ? sanitizeWindowsTerminalProfile(settings.lastWindowsTerminalProfile ?? legacyLastTerminalProfile)
        : undefined,
      agentThinking: settings.agentThinking ?? { type: 'adaptive' },
      // 缺省 true：老配置文件未写该字段时保持推广默认开启
      gitAttributionEnabled: settings.gitAttributionEnabled ?? true,
      // Claude 缓存保温缺省 true（老配置文件未写该字段时保持默认开启）；非布尔脏数据回落默认值
      claudeCacheWarmingEnabled: typeof settings.claudeCacheWarmingEnabled === 'boolean' ? settings.claudeCacheWarmingEnabled : true,
      // Windows 托盘 Agent 状态通知缺省 false：不主动新增后台展示行为
      trayAgentStatusEnabled: typeof settings.trayAgentStatusEnabled === 'boolean' ? settings.trayAgentStatusEnabled : false,
      // 左下角用量常驻显示缺省 false
      sidebarUsageBadgeEnabled: typeof settings.sidebarUsageBadgeEnabled === 'boolean' ? settings.sidebarUsageBadgeEnabled : false,
      // Stage D Bot 引擎总开关缺省 false：未显式开启不得启用任何 Bot 能力
      botEnabled: typeof settings.botEnabled === 'boolean' ? settings.botEnabled : false,
      // Bot 使用 Computer Use 缺省 false（能控制键鼠，必须显式开启）
      botComputerUseEnabled: typeof settings.botComputerUseEnabled === 'boolean' ? settings.botComputerUseEnabled : false,
      // Bot 自定义模型缺省 false：BYOK 路由必须由用户显式开启
      botCustomModelEnabled: typeof settings.botCustomModelEnabled === 'boolean' ? settings.botCustomModelEnabled : false,
      // 缺省全部开启：老配置文件不会因升级意外隐藏生产力工具。
      productivityTools: normalizeProductivityToolsSettings(data.productivityTools),
      // 缺省关闭：老配置文件与脏数据都不会意外把自操作能力打开。
      promaSelfOperate: normalizePromaSelfOperateSettings(data.promaSelfOperate),
      // 缺省关闭：Computer Use 会真正控制键鼠，必须由用户显式开启。
      computerUse: normalizeComputerUseSettings(data.computerUse),
      // 联网检索缺省 auto；脏数据一律回落抓取路径。
      webSearchProvider: normalizeWebSearchProvider(data.webSearchProvider),
      // 生图缺省关闭；逐字段容错，避免手写 settings.json 把 Key 写成非字符串。
      imageGen: normalizeImageGenSettings(data.imageGen),
      // 企业 Skills 源目录：只做字符串归一化；目录是否真实存在由扫描时过滤
      enterpriseSkillsDirs: normalizeEnterpriseSkillsDirs(data.enterpriseSkillsDirs),
      // 命令快照允许目录前缀：默认空数组 = 不限制（保持现状）；只保留绝对路径
      agentShellSnapshotRoots: normalizeAgentShellSnapshotRoots(data.agentShellSnapshotRoots),
      // 脏文件覆回开关：默认 false（保守），只认显式 true
      agentRewindRestoreDirty: normalizeAgentRewindRestoreDirty(data.agentRewindRestoreDirty),
      // 严格命令快照：默认 false（保持 mtime 降级不做命令前扫描的现状）
      agentShellStrictSnapshot: normalizeAgentShellStrictSnapshot(data.agentShellStrictSnapshot),
      // 命令快照预算：缺省逐字段回落内置默认值 = 现状
      agentShellSnapshotBudget: normalizeAgentShellSnapshotBudget(data.agentShellSnapshotBudget),
      // 三轴字号越界钳制；未写入数值时保持 undefined，让渲染进程回落到旧档位或该轴默认值。
      contentFontSizePx: clampFontSizePx(data.contentFontSizePx, FONT_SIZE_PX_RANGES.content),
      codeFontSizePx: clampFontSizePx(data.codeFontSizePx, FONT_SIZE_PX_RANGES.code),
      terminalFontSizePx: clampFontSizePx(data.terminalFontSizePx, FONT_SIZE_PX_RANGES.terminal),
      // 开放 API：默认关闭、仅 127.0.0.1、端口与限流逐字段容错
      ...openApiSettingsPatch(data),
    }
  } catch (error) {
    console.error('[设置] 读取失败:', error)
    return {
      themeMode: DEFAULT_THEME_MODE,
      onboardingCompleted: false,
      environmentCheckSkipped: false,
      notificationsEnabled: true,
      longTextPasteAsAttachmentEnabled: false,
      richTextRenderingEnabled: false,
      feishuSessionMirror: { mode: 'off' },
      visionRelay: { enabled: false },
      windowsShellPreference: 'auto',
      agentThinking: { type: 'adaptive' },
      gitAttributionEnabled: true,
      claudeCacheWarmingEnabled: true,
      trayAgentStatusEnabled: false,
      sidebarUsageBadgeEnabled: false,
      botEnabled: false,
      botComputerUseEnabled: false,
      botCustomModelEnabled: false,
      productivityTools: normalizeProductivityToolsSettings(undefined),
      promaSelfOperate: normalizePromaSelfOperateSettings(undefined),
      computerUse: normalizeComputerUseSettings(undefined),
      // 联网检索缺省 auto：老配置文件保持历史抓取行为，不引入任何外部 API 调用
      webSearchProvider: normalizeWebSearchProvider(undefined),
      // 生图缺省关闭：BYOK 能力必须由用户显式配置渠道与 Key 后才可用
      imageGen: normalizeImageGenSettings(undefined),
      contentFontSizePx: FONT_SIZE_PX_RANGES.content.default,
      codeFontSizePx: FONT_SIZE_PX_RANGES.code.default,
      terminalFontSizePx: FONT_SIZE_PX_RANGES.terminal.default,
      // 命令快照（Bash/PowerShell）：读取失败同样回落「不限制目录前缀 + 脏文件不自动覆回」。
      agentShellSnapshotRoots: normalizeAgentShellSnapshotRoots(undefined),
      agentRewindRestoreDirty: normalizeAgentRewindRestoreDirty(undefined),
      agentShellStrictSnapshot: normalizeAgentShellStrictSnapshot(undefined),
      agentShellSnapshotBudget: normalizeAgentShellSnapshotBudget(undefined),
      // 开放 API：读取失败时同样显式回落「关闭 + 默认端口 + 默认限流」
      ...openApiSettingsPatch({}),
    }
  }
}

/**
 * 更新应用设置
 *
 * 合并更新字段并写入文件。
 */
export function updateSettings(updates: Partial<AppSettings>): AppSettings {
  const current = getSettings()
  const updated: AppSettings = {
    ...current,
    ...updates,
    productivityTools: updates.productivityTools === undefined
      ? normalizeProductivityToolsSettings(current.productivityTools)
      : normalizeProductivityToolsSettings({ ...current.productivityTools, ...updates.productivityTools }),
    promaSelfOperate: updates.promaSelfOperate === undefined
      ? normalizePromaSelfOperateSettings(current.promaSelfOperate)
      : normalizePromaSelfOperateSettings({ ...current.promaSelfOperate, ...updates.promaSelfOperate }),
    computerUse: updates.computerUse === undefined
      ? normalizeComputerUseSettings(current.computerUse)
      : normalizeComputerUseSettings({ ...current.computerUse, ...updates.computerUse }),
    // 非法 provider 回落 auto，避免手写脏数据让检索直接失效
    webSearchProvider: normalizeWebSearchProvider(updates.webSearchProvider ?? current.webSearchProvider),
    imageGen: updates.imageGen === undefined
      ? normalizeImageGenSettings(current.imageGen)
      : normalizeImageGenSettings({ ...current.imageGen, ...updates.imageGen }),
    // 企业 Skills 源目录：写入前统一 trim/去重/只保留绝对路径
    enterpriseSkillsDirs: normalizeEnterpriseSkillsDirs(updates.enterpriseSkillsDirs ?? current.enterpriseSkillsDirs),
    // 命令快照允许目录前缀：写入口径与读取一致（只保留绝对路径）
    agentShellSnapshotRoots: normalizeAgentShellSnapshotRoots(updates.agentShellSnapshotRoots ?? current.agentShellSnapshotRoots),
    // 脏文件覆回开关：只认真 true，其余一律保守关闭
    agentRewindRestoreDirty: normalizeAgentRewindRestoreDirty(updates.agentRewindRestoreDirty ?? current.agentRewindRestoreDirty),
    agentShellStrictSnapshot: normalizeAgentShellStrictSnapshot(updates.agentShellStrictSnapshot ?? current.agentShellStrictSnapshot),
    agentShellSnapshotBudget: normalizeAgentShellSnapshotBudget(updates.agentShellSnapshotBudget ?? current.agentShellSnapshotBudget),
    // 开放 API：开关缺省关闭，端口与限流逐字段容错后再写入
    ...openApiSettingsPatch({ ...current, ...updates }),
  }
  const filePath = getSettingsPath()

  try {
    writeFileSync(filePath, JSON.stringify(updated, null, 2), 'utf-8')
    console.log('[设置] 已更新 keys:', Object.keys(updates).join(', '))
  } catch (error) {
    console.error('[设置] 写入失败:', error)
    throw new Error('写入应用设置失败')
  }

  return updated
}

// 企业 Skills：单独追加导入，避免改动文件头部既有 import 行（ESM 顶层 import 会自动提升）。
import { normalizeEnterpriseSkillsDirs } from '../../types'
// 开放 API：同样单独追加导入，只提供纯函数，不引入 HTTP 或 Electron 依赖。
import { openApiSettingsPatch } from './openai-compat-protocol'
