export const WINDOW_TITLEBAR_HEIGHT_PX = 32
export const WINDOW_TITLEBAR_CONTROL_COUNT = 3
export const WINDOW_TITLEBAR_CONTROL_WIDTH_PX = 46
export const WINDOW_TITLEBAR_CONTROLS_WIDTH_PX = WINDOW_TITLEBAR_CONTROL_COUNT * WINDOW_TITLEBAR_CONTROL_WIDTH_PX

export function getWindowTitlebarContentInsetClass(isWindows: boolean): string {
  return isWindows ? 'pt-8' : ''
}

export function getWindowTitlebarDragInsetStyle(isWindows: boolean): { right: number } {
  return { right: isWindows ? WINDOW_TITLEBAR_CONTROLS_WIDTH_PX : 0 }
}

/**
 * 紧凑单栏覆盖层的可拖动标题栏高度（px）
 *
 * Windows 有自绘的原生标题栏与窗口控制按钮，覆盖层必须从标题栏下沿起排，
 * 否则会遮住 `titlebar-drag-region`、让窗口无法拖动（v0.22.97 紧凑标题栏修复）。
 * 其他平台的拖拽区由各面板自带，覆盖层可以贴到视口顶部。
 */
export function getCompactOverlayTopInsetPx(isWindows: boolean): number {
  return isWindows ? WINDOW_TITLEBAR_HEIGHT_PX : 0
}
