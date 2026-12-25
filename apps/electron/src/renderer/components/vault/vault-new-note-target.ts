/**
 * 统一新建笔记的落点（v0.20.0 对齐）。
 *
 * 工具栏按钮与文件树右键走同一条规则，避免两个入口把笔记丢到不同地方：
 * 当前聚焦目录 → 正在阅读笔记所在的目录 → 都没有时返回 null（交给 Inbox）。
 */
export function resolveVaultNewNoteFolder(input: {
  focusedFolder: string | null
  selectedFile: string | null
}): string | null {
  if (input.focusedFolder) return input.focusedFolder
  const selectedFile = input.selectedFile
  if (!selectedFile) return null
  const separatorIndex = selectedFile.lastIndexOf('/')
  return separatorIndex < 0 ? null : selectedFile.slice(0, separatorIndex)
}
