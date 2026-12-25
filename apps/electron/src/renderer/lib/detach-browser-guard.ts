/**
 * 拆出独立窗口前的网页确认（v0.23.32 拆窗网页恢复）
 *
 * 会话里还有打开着的网页时，拆出窗口前先询问；确认后网页随会话迁移到新窗口，
 * 不再静默失败。这里只放纯决策逻辑，方便在没有 DOM 测试环境的情况下覆盖。
 */

/** 主进程浏览器状态中与「打开了多少网页」有关的最小投影。 */
export interface BrowserTabsSnapshot {
  tabs?: readonly unknown[]
}

/** 会话当前打开着的网页数。 */
export function countOpenBrowserTabs(state: BrowserTabsSnapshot | null | undefined): number {
  return state?.tabs?.length ?? 0
}

/** 是否需要先询问：只有存在打开着的网页才询问。 */
export function shouldAskBeforeDetachWithBrowser(state: BrowserTabsSnapshot | null | undefined): boolean {
  return countOpenBrowserTabs(state) > 0
}

/** 询问文案：说明确认后网页的去向。 */
export function buildDetachBrowserConfirmText(tabCount: number): { title: string; description: string } {
  return {
    title: '会话里还有打开着的网页',
    description: `当前有 ${tabCount} 个网页。拆出独立窗口后，这些网页会随会话迁移到新窗口继续显示。`,
  }
}
