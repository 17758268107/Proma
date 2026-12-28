/**
 * Pi 包管理类型定义（批 E · 包生态整合）
 *
 * 对接 Pi CLI 的 `pi install/list/remove` 包管理能力，通过 `DefaultPackageManager`
 * 编程式 API 暴露给渲染层。包（package）是同时携带 extensions / skills / prompt
 * templates / themes 的一体分发单元，安装目标为 Pi 的 agent 目录或项目 `.pi/`。
 *
 * 本模块会被 preload 打包，禁止引入 node:fs / node:path。
 */

/** Pi 包管理 IPC 通道 */
export const PI_PACKAGE_IPC_CHANNELS = {
  /** 列出已配置的包 */
  LIST: 'pi-package:list',
  /** 安装一个包 */
  INSTALL: 'pi-package:install',
  /** 移除一个包 */
  REMOVE: 'pi-package:remove',
} as const

/** 包安装范围：user = 个人级 ~/.pi/agent，project = 项目级 .pi/ */
export type PiPackageScope = 'user' | 'project'

/** 已配置包的摘要（对应 DefaultPackageManager.listConfiguredPackages 的返回项） */
export interface PiPackageSummary {
  /** 包来源，如 npm:@scope/pkg、git:github.com/user/repo、./local/path */
  source: string
  /** 安装范围 */
  scope: PiPackageScope
  /** 是否被资源过滤器过滤 */
  filtered: boolean
  /** 已安装时的安装目标目录；未安装为 undefined */
  installedPath?: string
}

/** 安装输入 */
export interface PiPackageInstallInput {
  /** 包来源 */
  source: string
  /** 安装范围，默认 user */
  scope?: PiPackageScope
  /** 工作目录（project scope 时为项目根） */
  cwd?: string
}

/** 安装结果 */
export interface PiPackageInstallResult {
  /** 是否成功 */
  success: boolean
  /** 安装后的包摘要（含 installedPath） */
  package?: PiPackageSummary
  /** 失败原因 */
  error?: string
}

/** 移除输入 */
export interface PiPackageRemoveInput {
  /** 包来源 */
  source: string
  /** 移除范围，默认 user */
  scope?: PiPackageScope
  /** 工作目录（project scope 时为项目根） */
  cwd?: string
}

/** 移除结果 */
export interface PiPackageRemoveResult {
  /** 是否成功移除 */
  success: boolean
  /** 失败原因 */
  error?: string
}
