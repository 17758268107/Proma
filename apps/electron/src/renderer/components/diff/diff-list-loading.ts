/** 改动区加载态判定输入。 */
export interface DiffListLoadingInput {
  /** 当前是否没有任何可见的改动条目 */
  hasVisibleChanges: boolean
  /** 首次 diff 拉取是否已返回 */
  hasFetched: boolean
  /** 目录是否为 Git 仓库 */
  isGitRepo: boolean
}

/**
 * 改动区首次加载时是否应该显示骨架屏（v0.23.0 对齐）。
 *
 * 只有在「还没有任何可见内容」且「首次拉取未返回」且「目录确实是 Git 仓库」时才给骨架，
 * 避免非 Git 目录或已经加载完的空仓库被误判为一直在加载。
 */
export function shouldShowDiffSkeleton(input: DiffListLoadingInput): boolean {
  return !input.hasVisibleChanges && !input.hasFetched && input.isGitRepo
}
