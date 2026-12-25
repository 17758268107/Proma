import type { VaultFileEntry } from '@proma/shared'
import type { VaultFolderNode } from './vault-tree-model'

/** 虚拟化渲染的单行：文件夹或笔记，带缩进深度与祖先引导线位置。 */
export interface VaultTreeRow {
  kind: 'folder' | 'file'
  name: string
  relativePath: string
  /** 所在容器的深度（与旧版递归渲染的缩进单位一致）。 */
  depth: number
  /** 画在本行的层级引导线位置：所有仍处展开状态的祖先容器深度。 */
  guideDepths: number[]
  folder?: VaultFolderNode
  file?: VaultFileEntry
}

function compareNames(left: string, right: string): number {
  return left.localeCompare(right, undefined, { numeric: true })
}

/**
 * 把「当前展开状态下可见的节点」压平成固定顺序的行数组（v0.20.0 超大笔记库虚拟化）。
 * 未展开目录的后代完全不进入结果，因此行数与屏幕上的行数一致。
 */
export function flattenVaultTreeRows(
  tree: VaultFolderNode,
  expandedFolders: ReadonlySet<string>,
): VaultTreeRow[] {
  const rows: VaultTreeRow[] = []

  const visit = (folder: VaultFolderNode, depth: number, guideDepths: number[]): void => {
    const children = Array.from(folder.folders.values()).sort((left, right) => compareNames(left.name, right.name))
    for (const child of children) {
      const expanded = expandedFolders.has(child.relativePath)
      rows.push({
        kind: 'folder',
        name: child.name,
        relativePath: child.relativePath,
        depth,
        guideDepths,
        folder: child,
      })
      if (expanded) visit(child, depth + 1, [...guideDepths, depth])
    }

    for (const file of folder.files.slice().sort((left, right) => compareNames(left.name, right.name))) {
      rows.push({
        kind: 'file',
        name: file.name,
        relativePath: file.relativePath,
        depth,
        guideDepths,
        file,
      })
    }
  }

  visit(tree, 0, [])
  return rows
}
