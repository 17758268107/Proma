/**
 * Pi 包管理服务（批 E · 包生态整合）
 *
 * 对接 Pi CLI 的 `pi install/list/remove` 包管理能力，通过 `DefaultPackageManager`
 * 编程式 API 暴露给渲染层。包是同时携带 extensions / skills / prompt templates /
 * themes 的一体分发单元，安装目标为 Pi 的 agent 目录（user scope）或项目 `.pi/`
 * （project scope）。
 *
 * 这里用 capture 模式构造包管理器（不往终端输出），每个操作按需创建临时实例，
 * 避免长生命周期实例持有 settings 状态。
 */

import { DefaultPackageManager, SettingsManager, getAgentDir } from '@earendil-works/pi-coding-agent'
import type {
  PiPackageInstallInput,
  PiPackageInstallResult,
  PiPackageRemoveInput,
  PiPackageRemoveResult,
  PiPackageSummary,
} from '../../types'

/** listConfiguredPackages 返回项的类型（ConfiguredPackage 未从包根导出，用 ReturnType 推断）。 */
type ConfiguredPackage = ReturnType<DefaultPackageManager['listConfiguredPackages']>[number]

/** 创建包管理器实例。capture 模式不向终端输出，适合 Electron 主进程。 */
function createPackageManager(cwd: string, agentDir: string): DefaultPackageManager {
  const settingsManager = SettingsManager.inMemory({})
  return new DefaultPackageManager({ cwd, agentDir, settingsManager, commandOutput: 'capture' })
}

function toSummary(pkg: ConfiguredPackage): PiPackageSummary {
  return {
    source: pkg.source,
    scope: pkg.scope,
    filtered: pkg.filtered,
    installedPath: pkg.installedPath,
  }
}

/** 列出已配置的包（user + project scope）。 */
export function listPiPackages(cwd?: string): PiPackageSummary[] {
  const agentDir = getAgentDir()
  const pm = createPackageManager(cwd ?? process.cwd(), agentDir)
  return pm.listConfiguredPackages().map(toSummary)
}

/** 安装一个包并持久化到 settings。 */
export async function installPiPackage(input: PiPackageInstallInput): Promise<PiPackageInstallResult> {
  try {
    const cwd = input.cwd ?? process.cwd()
    const agentDir = getAgentDir()
    const pm = createPackageManager(cwd, agentDir)
    pm.setProgressCallback((event) => {
      if (event.type === 'error' || event.type === 'progress') {
        console.warn(`[pi-package] ${event.action} ${event.source}: ${event.message ?? ''}`)
      }
    })
    await pm.installAndPersist(input.source, { local: input.scope === 'project' })
    const summary = pm.listConfiguredPackages().find((p) => p.source === input.source)
    return { success: true, package: summary ? toSummary(summary) : undefined }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/** 移除一个包并从 settings 删除。 */
export async function removePiPackage(input: PiPackageRemoveInput): Promise<PiPackageRemoveResult> {
  try {
    const cwd = input.cwd ?? process.cwd()
    const agentDir = getAgentDir()
    const pm = createPackageManager(cwd, agentDir)
    const removed = await pm.removeAndPersist(input.source, { local: input.scope === 'project' })
    if (!removed) return { success: false, error: `未找到匹配的包：${input.source}` }
    return { success: true }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
}
