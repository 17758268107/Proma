/**
 * Computer Use 动作执行核心（依赖注入，可单测）
 *
 * 链路：开关检查 → 急停检查 → 限流（计数 + 间隔） → 悬浮窗更新 → 驱动执行 → 审计落盘 → 结果返回。
 *
 * 驱动、经验存储、限流器、急停控制器与副作用回调全部由调用方注入，
 * 因此可以用假驱动完整覆盖端到端逻辑，不依赖真实 OS 注入。
 */

import {
  COMPUTER_USE_NOT_ENABLED_ERROR,
  COMPUTER_USE_RATE_LIMIT_ERROR,
  COMPUTER_USE_STOPPED_ERROR,
  describeComputerUseActionLabel,
  formatComputerUseKeyCombo,
  isComputerUseSideEffectAction,
} from '@proma/shared'
import type {
  ComputerUseAuditInput,
  ComputerUsePreviewState,
  ComputerUseResolvedAction,
} from '@proma/shared'
import type { ComputerUseExperienceStore } from './experience-store'
import type { ComputerUseRateLimiter } from './rate-limiter'
import type { ComputerUseStopController } from './stop-state'
import type { ComputerUseActionOutcome, ComputerUseDriver, ComputerUseScreenCapture, ComputerUseWindowInfo, DriverResult, MaybePromise } from './types'

/** 主显示器信息（用于说明坐标语义）。 */
export interface ComputerUseDisplayInfo {
  readonly width: number
  readonly height: number
  readonly scaleFactor: number
}

/** 执行上下文（全部依赖由调用方提供）。 */
export interface ComputerUseExecutorContext {
  readonly driver: ComputerUseDriver
  readonly experiences: ComputerUseExperienceStore
  readonly limiter: ComputerUseRateLimiter
  readonly stopController: ComputerUseStopController
  /** 功能开关（关闭时所有动作被拒绝） */
  readonly isEnabled: () => boolean
  /** 会话标识（写入审计，便于串联同一轮操作） */
  readonly sessionId?: string
  /** 间隔等待实现 */
  readonly sleep: (ms: number) => Promise<void>
  /** 审计落盘 */
  readonly writeAudit: (input: ComputerUseAuditInput) => void
  /** 推送悬浮预览窗状态 */
  readonly updatePreview: (state: ComputerUsePreviewState) => void
  /** 把 PNG 转成悬浮窗可用的 data URL（降采样，避免大图撑爆 IPC） */
  readonly toPreviewImage: (png: Uint8Array) => string
  /** 截图落盘，返回绝对路径 */
  readonly saveScreenshot: (png: Uint8Array) => string
  /** 主显示器信息 */
  readonly getDisplayInfo: () => ComputerUseDisplayInfo
  /** 文本指纹（sha256 前 8 位）；审计只记长度与指纹 */
  readonly textFingerprint: (text: string) => string
}

function errorOutcome(text: string): ComputerUseActionOutcome {
  return { ok: false, text }
}

function screenNote(display: ComputerUseDisplayInfo): string {
  return `屏幕主显示器尺寸 ${display.width}×${display.height}（缩放 ${display.scaleFactor}×），坐标以该屏幕像素为准。`
}

/** 构造推送给悬浮窗的状态。 */
function buildPreviewState(
  context: ComputerUseExecutorContext,
  action: ComputerUseResolvedAction,
  windowTitle: string,
  screenshotDataUrl: string,
): ComputerUsePreviewState {
  return {
    actionLabel: describeComputerUseActionLabel(action),
    windowTitle,
    screenshotDataUrl,
    stopped: context.stopController.isStopped(),
    executedActions: context.limiter.used,
    maxActions: context.limiter.max,
  }
}

/**
 * 执行一个副作用动作：限流 → 悬浮窗 → 驱动 → 审计。
 *
 * `operation` 返回驱动结果；成功与失败都会写入审计。
 */
async function runSideEffect<T>(
  context: ComputerUseExecutorContext,
  action: ComputerUseResolvedAction,
  windowTitle: string,
  auditInput: Omit<ComputerUseAuditInput, 'result' | 'sessionId'>,
  operation: () => MaybePromise<DriverResult<T>>,
  successText: (data: T) => string,
  dataMapper?: (data: T) => unknown,
): Promise<ComputerUseActionOutcome> {
  if (!context.limiter.hasQuota()) {
    return errorOutcome(COMPUTER_USE_RATE_LIMIT_ERROR)
  }
  const wait = context.limiter.requiredWaitMs()
  if (wait > 0) {
    await context.sleep(wait)
  }
  const decision = context.limiter.acquire()
  if (!decision.allowed) {
    return errorOutcome(COMPUTER_USE_RATE_LIMIT_ERROR)
  }

  context.updatePreview(buildPreviewState(context, action, windowTitle, ''))

  let result: DriverResult<T>
  try {
    // 驱动可能是同步（Bun 直连 FFI）或异步（Electron 经注入辅助进程）。
    result = await operation()
  } catch (error) {
    result = { ok: false, error: `驱动执行异常：${error instanceof Error ? error.message : String(error)}` }
  }

  context.writeAudit({
    ...auditInput,
    result: result.ok ? 'ok' : 'error',
    ...(result.ok ? {} : { error: result.error }),
    sessionId: context.sessionId,
  })

  if (!result.ok) {
    return errorOutcome(result.error)
  }
  return {
    ok: true,
    text: successText(result.data),
    ...(dataMapper ? { data: dataMapper(result.data) } : {}),
  }
}

/** 执行枚举窗口（观察类动作，不限流）。 */
async function runListWindows(context: ComputerUseExecutorContext): Promise<ComputerUseActionOutcome> {
  const display = context.getDisplayInfo()
  const result = await context.driver.listWindows()
  if (!result.ok) {
    return errorOutcome(result.error)
  }
  const windows = result.data.map((window) => ({
    title: window.title,
    x: window.x,
    y: window.y,
    width: window.width,
    height: window.height,
    isForeground: window.isForeground,
  }))
  return {
    ok: true,
    text: `共 ${windows.length} 个可见窗口。${screenNote(display)}`,
    data: { count: windows.length, windows, screen: display },
  }
}

/** 执行截图（观察类动作，不限流，但写入审计）。 */
async function runScreenshot(context: ComputerUseExecutorContext): Promise<ComputerUseActionOutcome> {
  let capture: DriverResult<ComputerUseScreenCapture>
  try {
    capture = await context.driver.captureScreen()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    context.writeAudit({ action: 'screenshot', result: 'error', error: `截图异常：${message}`, sessionId: context.sessionId })
    return errorOutcome(`截图失败：${message}`)
  }

  if (!capture.ok) {
    context.writeAudit({ action: 'screenshot', result: 'error', error: capture.error, sessionId: context.sessionId })
    return errorOutcome(capture.error)
  }

  const data = capture.data
  const display = context.getDisplayInfo()
  try {
    const savedPath = context.saveScreenshot(data.png)
    context.writeAudit({ action: 'screenshot', result: 'ok', sessionId: context.sessionId })

    let dataUrl = ''
    try {
      dataUrl = context.toPreviewImage(data.png)
    } catch {
      dataUrl = ''
    }
    context.updatePreview({
      actionLabel: '正在截取屏幕',
      windowTitle: '',
      screenshotDataUrl: dataUrl,
      stopped: context.stopController.isStopped(),
      executedActions: context.limiter.used,
      maxActions: context.limiter.max,
    })

    return {
      ok: true,
      text: `已截图并保存到 ${savedPath}（图像 ${data.width}×${data.height}，缩放 ${data.scaleFactor}×，方式 ${data.source}）。${screenNote(display)}如需查看画面内容，请对该路径使用读图能力。`,
      data: { path: savedPath, width: data.width, height: data.height, scaleFactor: data.scaleFactor, source: data.source, screen: display },
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    context.writeAudit({ action: 'screenshot', result: 'error', error: `截图落盘失败：${message}`, sessionId: context.sessionId })
    return errorOutcome(`截图落盘失败：${message}`)
  }
}

/**
 * 执行已校验的 Computer Use 动作。
 *
 * 调用方需保证 action 来自 `validateComputerUseToolInput` 的成功分支。
 */
export async function executeComputerUseResolvedAction(
  action: ComputerUseResolvedAction,
  context: ComputerUseExecutorContext,
): Promise<ComputerUseActionOutcome> {
  if (!context.isEnabled()) {
    return errorOutcome(COMPUTER_USE_NOT_ENABLED_ERROR)
  }
  // 急停后除 stop 本身外一律拒绝（stop 幂等，不解除急停）
  if (action.type !== 'stop' && context.stopController.isStopped()) {
    return errorOutcome(COMPUTER_USE_STOPPED_ERROR)
  }

  switch (action.type) {
    case 'screenshot':
      return runScreenshot(context)

    case 'list_windows':
      return runListWindows(context)

    case 'focus_window': {
      const display = context.getDisplayInfo()
      return runSideEffect(
        context,
        action,
        action.windowTitle,
        { action: 'focus_window', windowTitle: action.windowTitle },
        () => context.driver.focusWindow(action.windowTitle),
        (window: ComputerUseWindowInfo) => `已聚焦窗口「${window.title}」（位置 ${window.x},${window.y}，尺寸 ${window.width}×${window.height}）。${screenNote(display)}`,
        (window) => ({ window: { title: window.title, x: window.x, y: window.y, width: window.width, height: window.height }, screen: display }),
      )
    }

    case 'click': {
      const display = context.getDisplayInfo()
      return runSideEffect(
        context,
        action,
        '',
        { action: 'click', x: action.x, y: action.y },
        () =>
          context.driver.clickMouse({
            x: action.x,
            y: action.y,
            button: action.button,
            doubleClick: action.doubleClick,
          }),
        () => `已${action.doubleClick ? '双击' : action.button === 'left' ? '左键单击' : '右键单击'} (${action.x}, ${action.y})。${screenNote(display)}`,
        () => ({ clicked: { x: action.x, y: action.y, button: action.button, doubleClick: action.doubleClick }, screen: display }),
      )
    }

    case 'drag': {
      const display = context.getDisplayInfo()
      return runSideEffect(
        context,
        action,
        '',
        { action: 'drag', x: action.fromX, y: action.fromY, toX: action.toX, toY: action.toY },
        () => context.driver.dragMouse(action.fromX, action.fromY, action.toX, action.toY),
        () => `已从 (${action.fromX}, ${action.fromY}) 拖拽到 (${action.toX}, ${action.toY})。${screenNote(display)}`,
        () => ({ dragged: { fromX: action.fromX, fromY: action.fromY, toX: action.toX, toY: action.toY }, screen: display }),
      )
    }

    case 'scroll': {
      const display = context.getDisplayInfo()
      return runSideEffect(
        context,
        action,
        '',
        { action: 'scroll', x: action.x, y: action.y, scrollAmount: action.amount },
        () => context.driver.scrollMouse(action.x, action.y, action.amount),
        () => `已在 (${action.x}, ${action.y}) 向${action.amount > 0 ? '下' : '上'}滚动 ${Math.abs(action.amount)} 格。${screenNote(display)}`,
        () => ({ scrolled: { x: action.x, y: action.y, amount: action.amount }, screen: display }),
      )
    }

    case 'type_text': {
      const display = context.getDisplayInfo()
      // 审计只记长度与指纹，绝不记录明文
      return runSideEffect(
        context,
        action,
        '',
        {
          action: 'type_text',
          textLength: action.text.length,
          textFingerprint: context.textFingerprint(action.text),
        },
        () => context.driver.typeText(action.text),
        () => `已输入 ${action.text.length} 个字符。${screenNote(display)}`,
        () => ({ typed: { length: action.text.length }, screen: display }),
      )
    }

    case 'press_key': {
      const display = context.getDisplayInfo()
      const combo = formatComputerUseKeyCombo(action.key, action.modifiers)
      return runSideEffect(
        context,
        action,
        '',
        { action: 'press_key', key: action.key, modifiers: combo },
        () => context.driver.pressKey(action.key, action.modifiers),
        () => `已按下 ${combo}。${screenNote(display)}`,
        () => ({ pressed: combo, screen: display }),
      )
    }

    case 'save_experience': {
      const saved = context.experiences.save({ name: action.name, app: action.app, steps: action.steps })
      return {
        ok: true,
        text: `已保存经验「${saved.name}」（适用应用 ${saved.app || '未标注'}，共 ${saved.steps.length} 步）。下次可用 recall_experience 按名称召回。`,
        data: { experience: { name: saved.name, app: saved.app, stepCount: saved.steps.length } },
      }
    }

    case 'list_experiences': {
      const summaries = context.experiences.list()
      if (summaries.length === 0) {
        return { ok: true, text: '还没有沉淀任何经验。完成一个可复用的桌面操作流程后，调用 save_experience 记录它。', data: { count: 0, experiences: [] } }
      }
      return {
        ok: true,
        text: `共 ${summaries.length} 条经验：${summaries.map((item) => `${item.name}（${item.app || '未标注'}，${item.stepCount} 步，已用 ${item.useCount} 次）`).join('；')}。`,
        data: { count: summaries.length, experiences: summaries },
      }
    }

    case 'recall_experience': {
      const result = context.experiences.recall(action.name)
      if (!result.experience) {
        const candidates = result.candidates.slice(0, 10)
        return {
          ok: false,
          text: `没有找到经验「${action.name}」。${candidates.length > 0 ? `现有经验：${candidates.join('、')}。` : '目前还没有沉淀任何经验。'}`,
        }
      }
      const experience = result.experience
      return {
        ok: true,
        text: `已召回经验「${experience.name}」（适用应用 ${experience.app || '未标注'}，共 ${experience.steps.length} 步，累计使用 ${experience.useCount} 次）：${experience.steps.map((step, index) => `${index + 1}. ${step.description}`).join(' ')}`,
        data: { experience: { name: experience.name, app: experience.app, steps: experience.steps, useCount: experience.useCount } },
      }
    }

    case 'stop': {
      context.stopController.stop('tool')
      context.updatePreview({
        actionLabel: '已停止 Computer Use',
        windowTitle: '',
        screenshotDataUrl: '',
        stopped: true,
        executedActions: context.limiter.used,
        maxActions: context.limiter.max,
      })
      return {
        ok: true,
        text: 'Computer Use 已停止。后续动作会被拒绝，需要用户在设置中显式复位或重新启用后才能继续。',
        data: { stopped: true },
      }
    }

    default: {
      const unsupported = action as { readonly type: string }
      return errorOutcome(`不支持的动作 "${unsupported.type}"。`)
    }
  }
}

/** 供外部复用：判断动作是否需要走限流与审计。 */
export function isSideEffectActionType(action: ComputerUseResolvedAction['type']): boolean {
  return isComputerUseSideEffectAction(action)
}
