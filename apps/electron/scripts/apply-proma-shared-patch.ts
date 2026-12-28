/**
 * 幂等同步 @proma/shared 源码补丁。
 *
 * 背景：本仓库的 packages/shared 目录为空壳，实际运行的 @proma/shared（0.1.98）源码位于
 * node_modules/@proma/shared/src 且不被本仓库 Git 跟踪。Google AI Ultra 订阅渠道需要在
 * ProviderType、OAuth 凭据序列化、IPC 常量与 reasoning-profile 中扩展 @proma/shared。
 *
 * 为保证这些改动随 Git 持久化（clone/checkout 后可复现、不依赖手动改 node_modules），
 * 将改动后的完整源文件快照保存在 <repo>/patches/proma-shared-snapshot/src/types/ 下，
 * 在 typecheck / build / dev:electron 前以及专项单测启动时调用本脚本同步。
 *
 * 安全约束：仅覆盖快照中列出的精确文件；目标包版本非 0.1.98 时直接报错退出，绝不盲目覆盖。
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const PATCHED_SHARED_VERSION = '0.1.98'
const SNAPSHOT_SUBDIR = join('patches', 'proma-shared-snapshot', 'src', 'types')

export function applyPromaSharedPatch(): void {
  const repoRoot = join(import.meta.dir, '..', '..', '..')
  const snapshotDir = join(repoRoot, SNAPSHOT_SUBDIR)
  const sharedDir = join(repoRoot, 'node_modules', '@proma', 'shared')
  const sharedPkgPath = join(sharedDir, 'package.json')

  if (!existsSync(snapshotDir)) {
    throw new Error(`[proma-shared-patch] 未找到快照目录: ${snapshotDir}`)
  }
  if (!existsSync(sharedPkgPath)) {
    throw new Error(`[proma-shared-patch] 未找到 @proma/shared 安装包: ${sharedPkgPath}`)
  }

  const pkg = JSON.parse(readFileSync(sharedPkgPath, 'utf-8')) as { version?: string }
  if (pkg.version !== PATCHED_SHARED_VERSION) {
    throw new Error(
      `[proma-shared-patch] @proma/shared 版本为 ${pkg.version ?? 'unknown'}，与快照基线 ${PATCHED_SHARED_VERSION} 不一致；请先核对快照 diff 再升级版本号，拒绝盲目覆盖`,
    )
  }

  const snapshotFiles = readdirSync(snapshotDir).filter((name) => name.endsWith('.ts'))
  if (snapshotFiles.length === 0) {
    throw new Error(`[proma-shared-patch] 快照目录为空: ${snapshotDir}`)
  }

  for (const name of snapshotFiles) {
    const sourcePath = join(snapshotDir, name)
    const targetPath = join(sharedDir, 'src', 'types', name)
    const sourceContent = readFileSync(sourcePath, 'utf-8')
    const targetContent = existsSync(targetPath) ? readFileSync(targetPath, 'utf-8') : undefined
    if (targetContent === sourceContent) continue

    mkdirSync(dirname(targetPath), { recursive: true })
    writeFileSync(targetPath, sourceContent, 'utf-8')
    console.log(`[proma-shared-patch] 已同步 src/types/${name}`)
  }
}

if (import.meta.main) {
  try {
    applyPromaSharedPatch()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
