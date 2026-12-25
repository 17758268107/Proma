export const RIGHT_PANEL_MAX_VIEWPORT_RATIO = 3 / 5
export const MIN_MAIN_AREA_WIDTH = 320

/**
 * 紧凑单栏布局的视口宽度阈值（px）
 *
 * 窗口窄到手机尺寸（< 680px）时自动切换为单栏排布：
 * 左栏强制收起、右侧工作区改为全宽覆盖。
 */
export const COMPACT_LAYOUT_MAX_WIDTH_PX = 680

/** 紧凑布局下侧栏收起后为内容保留的最小宽度（px），用于校验阈值本身可用 */
export const COMPACT_CONTENT_MIN_WIDTH_PX = 560

/**
 * 判断当前视口是否应进入紧凑单栏布局
 *
 * 纯函数，便于单测：宽度低于阈值即为紧凑；非法宽度（0 / NaN / 负数）
 * 视为「尚未测量」，保持桌面布局，避免首帧闪烁成紧凑态。
 */
export function resolveCompactLayout(
  viewportWidth: number,
  threshold: number = COMPACT_LAYOUT_MAX_WIDTH_PX,
): boolean {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) return false
  return viewportWidth < threshold
}

export function getRightPanelMaxWidth(
  viewportWidth: number,
  leftSidebarOccupiedWidth: number,
  allowFullAvailableWidth = false,
): number {
  const availableWidth = viewportWidth - leftSidebarOccupiedWidth - MIN_MAIN_AREA_WIDTH
  return Math.max(
    0,
    allowFullAvailableWidth
      ? availableWidth
      : Math.min(
        Math.floor(viewportWidth * RIGHT_PANEL_MAX_VIEWPORT_RATIO),
        availableWidth,
      ),
  )
}

export function clampRightPanelWidth(
  width: number,
  viewportWidth: number,
  minimumWidth: number,
  leftSidebarOccupiedWidth: number,
  allowFullAvailableWidth = false,
): number {
  const maximumWidth = getRightPanelMaxWidth(
    viewportWidth,
    leftSidebarOccupiedWidth,
    allowFullAvailableWidth,
  )
  const effectiveMinimumWidth = Math.min(minimumWidth, maximumWidth)
  return Math.max(effectiveMinimumWidth, Math.min(maximumWidth, width))
}
