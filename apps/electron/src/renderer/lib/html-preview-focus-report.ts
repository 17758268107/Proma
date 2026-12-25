/**
 * HTML 预览协作（v0.23.18）— 渲染层聚焦上报的纯逻辑。
 *
 * 右侧工作区正在呈现哪个 HTML 页面，就把该文件上报给主进程；
 * Agent 因此能把「这个页面」对应到具体文件，并在同一标签上继续操作。
 */

/** 上报序号锚点：以毫秒时钟为基准，保证同一 renderer 内严格递增。 */
let lastFocusSequence = 0

/**
 * 生成下一个聚焦上报序号。
 * 用时钟锚定，renderer 重载后也不会退回更小的值而让主进程把新上报判为过期。
 */
export function nextHtmlPreviewFocusSequence(now: number = Date.now()): number {
  lastFocusSequence = now > lastFocusSequence ? now : lastFocusSequence + 1
  return lastFocusSequence
}

/** 仅测试用：重置进程内的序号锚点。 */
export function resetHtmlPreviewFocusSequenceForTest(): void {
  lastFocusSequence = 0
}

export interface HtmlPreviewFocusEligibility {
  previewOnly: boolean
  isHtml: boolean
  htmlSourceMode: boolean
  htmlPreviewUrl: string
}

/** 只有右侧真正在呈现渲染后的 HTML 页面时，才算「聚焦的预览」。 */
export function isHtmlPreviewFocused(state: HtmlPreviewFocusEligibility): boolean {
  return state.previewOnly
    && state.isHtml
    && !state.htmlSourceMode
    && state.htmlPreviewUrl.length > 0
}

/** 聚焦上报使用的路径：优先主进程解析出的绝对路径，退回渲染层原始路径。 */
export function resolveHtmlPreviewFocusPath(resolvedPath: string, fallbackPath: string): string {
  return resolvedPath.trim().length > 0 ? resolvedPath : fallbackPath
}
