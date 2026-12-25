/**
 * UI 偏好设置状态管理
 *
 * 管理用户界面相关的显示偏好，如输入框 Markdown 渲染等。
 */

import { atom } from 'jotai'
import type { ComputerUseStatusSnapshot } from '@proma/shared'
import {
  DEFAULT_COMPUTER_USE_SETTINGS,
  DEFAULT_PRODUCTIVITY_TOOLS_SETTINGS,
  type ComputerUseSettings,
  type ProductivityToolsSettings,
} from '@/types/settings'

// ===== Jotai Atoms =====

/** 粘贴长文本时是否自动转为附件 */
export const longTextPasteAsAttachmentEnabledAtom = atom<boolean>(false)

/** 输入框是否渲染 Markdown 富文本格式（默认关闭，纯文本模式；开启后渲染富文本，仍保留 Mention 引用） */
export const richTextRenderingEnabledAtom = atom<boolean>(false)

/** 左侧会话列表悬浮预览迷你地图（默认关闭，需手动开启） */
export const sessionHoverPreviewEnabledAtom = atom<boolean>(false)

/** 左侧栏底部常驻显示当前会话用量（默认关闭，关闭后仍可悬停查看） */
export const sidebarUsageBadgeEnabledAtom = atom<boolean>(false)

/** 默认全部可见；初始化后由通用设置同步。 */
export const productivityToolsAtom = atom<ProductivityToolsSettings>(DEFAULT_PRODUCTIVITY_TOOLS_SETTINGS)

/**
 * Proma 自操作是否启用（默认关闭）。
 * 渲染进程只在它为 true 时订阅内部调试通道，并在收到请求时再次校验。
 */
export const promaSelfOperateEnabledAtom = atom<boolean>(false)

/**
 * Computer Use 设置（默认关闭 + 默认限流参数）。
 * 开启后 Agent 可以直接操作本机其他桌面应用。
 */
export const computerUseSettingsAtom = atom<ComputerUseSettings>(DEFAULT_COMPUTER_USE_SETTINGS)

/** Computer Use 运行态快照（平台支持、权限、急停、经验统计）；未加载时为 null。 */
export const computerUseStatusAtom = atom<ComputerUseStatusSnapshot | null>(null)

// ===== 初始化 =====

/**
 * 从主进程加载 UI 偏好设置
 */
export async function initializeUiPreferences(
  setLongTextPasteAsAttachmentEnabled?: (enabled: boolean) => void,
  setRichTextRenderingEnabled?: (enabled: boolean) => void,
  setSessionHoverPreviewEnabled?: (enabled: boolean) => void,
  setProductivityTools?: (settings: ProductivityToolsSettings) => void,
  setPromaSelfOperateEnabled?: (enabled: boolean) => void,
  setSidebarUsageBadgeEnabled?: (enabled: boolean) => void,
): Promise<void> {
  try {
    const settings = await window.electronAPI.getSettings()
    setLongTextPasteAsAttachmentEnabled?.(settings.longTextPasteAsAttachmentEnabled ?? false)
    setRichTextRenderingEnabled?.(settings.richTextRenderingEnabled ?? false)
    setSessionHoverPreviewEnabled?.(settings.sessionHoverPreviewEnabled ?? false)
    setProductivityTools?.(settings.productivityTools)
    setPromaSelfOperateEnabled?.(settings.promaSelfOperate?.enabled === true)
    setSidebarUsageBadgeEnabled?.(settings.sidebarUsageBadgeEnabled ?? false)
  } catch (error) {
    console.error('[UI偏好] 初始化失败:', error)
  }
}

// ===== 持久化更新 =====

/**
 * 更新长文本粘贴转附件开关并持久化
 */
export async function updateLongTextPasteAsAttachmentEnabled(enabled: boolean): Promise<void> {
  try {
    await window.electronAPI.updateSettings({ longTextPasteAsAttachmentEnabled: enabled })
  } catch (error) {
    console.error('[UI偏好] 更新长文本粘贴附件设置失败:', error)
  }
}

/**
 * 更新左下角用量常驻显示开关并持久化
 */
export async function updateSidebarUsageBadgeEnabled(enabled: boolean): Promise<void> {
  try {
    await window.electronAPI.updateSettings({ sidebarUsageBadgeEnabled: enabled })
  } catch (error) {
    console.error('[UI偏好] 更新左下角用量常驻显示设置失败:', error)
    throw error
  }
}

/**
 * 更新输入框 Markdown 渲染开关并持久化
 */
export async function updateRichTextRenderingEnabled(enabled: boolean): Promise<void> {
  try {
    await window.electronAPI.updateSettings({ richTextRenderingEnabled: enabled })
  } catch (error) {
    console.error('[UI偏好] 更新输入框 Markdown 渲染设置失败:', error)
  }
}

/**
 * 更新左侧会话悬浮预览开关并持久化
 */
export async function updateSessionHoverPreviewEnabled(enabled: boolean): Promise<void> {
  try {
    await window.electronAPI.updateSettings({ sessionHoverPreviewEnabled: enabled })
  } catch (error) {
    console.error('[UI偏好] 更新会话悬浮预览设置失败:', error)
  }
}

/** 更新 Todo、日程与 Obsidian 的通用可用性设置。 */
export async function updateProductivityTools(settings: ProductivityToolsSettings): Promise<void> {
  try {
    await window.electronAPI.updateSettings({ productivityTools: settings })
  } catch (error) {
    console.error('[UI偏好] 更新生产力工具设置失败:', error)
    throw error
  }
}

/** 更新 Proma 自操作开关并持久化；失败时抛出，让调用方回滚界面状态。 */
export async function updatePromaSelfOperateEnabled(enabled: boolean): Promise<void> {
  try {
    await window.electronAPI.updateSettings({ promaSelfOperate: { enabled } })
  } catch (error) {
    console.error('[UI偏好] 更新 Proma 自操作设置失败:', error)
    throw error
  }
}

/**
 * 更新 Computer Use 设置并持久化。
 *
 * 传入完整的设置对象（主进程仍会再做一次钳制与归一化），
 * 返回落盘后的完整设置供界面同步。
 */
export async function updateComputerUseSettings(settings: ComputerUseSettings): Promise<ComputerUseSettings> {
  try {
    const updated = await window.electronAPI.updateSettings({ computerUse: settings })
    return updated.computerUse ?? DEFAULT_COMPUTER_USE_SETTINGS
  } catch (error) {
    console.error('[UI偏好] 更新 Computer Use 设置失败:', error)
    throw error
  }
}

/** 从主进程刷新 Computer Use 运行态（平台支持、权限、急停、经验统计）。 */
export async function refreshComputerUseStatus(): Promise<ComputerUseStatusSnapshot | null> {
  try {
    return await window.electronAPI.computerUse.getStatus()
  } catch (error) {
    console.error('[UI偏好] 读取 Computer Use 状态失败:', error)
    return null
  }
}
