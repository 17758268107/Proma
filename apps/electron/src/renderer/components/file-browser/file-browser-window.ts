/**
 * 附件目录分批渲染（v0.22.80 对齐）
 *
 * 附件目录动辄上千个文件，一次性挂载全部行会拖慢面板打开与滚动。
 * 这里只做纯计算：首屏渲染一屏，滚到底再追加，切换目录时回到首屏。
 * 真正的滚动与观察由 FileBrowser 负责，便于用假数据验证边界。
 */

/** 每批渲染的行数（略多于一屏，避免触底时反复追加）。 */
export const FILE_BROWSER_RENDER_CHUNK = 200

/** 首屏渲染行数：不超过目录总行数。 */
export function resolveInitialRenderCount(total: number): number {
  if (total <= 0) return 0
  return Math.min(total, FILE_BROWSER_RENDER_CHUNK)
}

/** 触底后追加到的行数：每次多加一批，封顶为总数。 */
export function resolveNextRenderCount(current: number, total: number): number {
  if (total <= 0) return 0
  if (current >= total) return total
  return Math.min(total, current + FILE_BROWSER_RENDER_CHUNK)
}

/** 是否仍有未渲染的行。 */
export function hasMoreFileBrowserRows(renderedCount: number, total: number): boolean {
  return renderedCount < total
}

/** 目录根发生变化时应回到首屏（含首次从 null 载入）。 */
export function shouldResetFileBrowserRenderCount(
  previousRootsKey: string | null,
  nextRootsKey: string,
): boolean {
  return previousRootsKey !== nextRootsKey
}
