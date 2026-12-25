/**
 * 本地构建标记
 *
 * 自行打包的本地构建（版本号与官方 Release 不可比）会在 resources 目录放置
 * local-build.json 标记文件。检测到标记时跳过自动更新：既避免官方发行版覆盖
 * 本地改动，也避免把本地版本号与官方版本号做无意义比较。
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'

/** 本地构建标记文件名（位于打包产物的 resources 目录） */
export const LOCAL_BUILD_MARKER_FILENAME = 'local-build.json'

/** 判断当前运行的是否为本地构建 */
export function isLocalBuild(resourcesPath: string = process.resourcesPath ?? ''): boolean {
  if (!resourcesPath) return false
  return existsSync(join(resourcesPath, LOCAL_BUILD_MARKER_FILENAME))
}
