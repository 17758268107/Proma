/**
 * Proma 自操作服务（主进程侧）
 *
 * 职责：
 * - 校验 Agent 传入的动作（复用 @proma/shared 的纯校验逻辑）
 * - 找到目标窗口（主窗口），通过内部调试通道向渲染进程下发请求
 * - 用 pending map 按请求 id 关联渲染进程回包，并在超时上限内返回明确错误
 * - 在渲染进程未就绪 / 无可用窗口 / 功能未启用时返回可读错误，不抛未捕获异常
 *
 * 说明：本模块只在主进程运行；渲染进程侧的映射见
 * apps/electron/src/renderer/lib/proma-self-operate-handlers.ts。
 */

import { randomUUID } from 'node:crypto'
import type { BrowserWindow } from 'electron'
import {
  PROMA_SELF_OPERATE_IPC_CHANNELS,
  PROMA_SELF_OPERATE_NOT_ENABLED_ERROR,
  PROMA_SELF_OPERATE_TIMEOUT_MS,
  validatePromaSelfOperateAction,
} from '@proma/shared'
import type {
  PromaSelfOperateAction,
  PromaSelfOperateRequest,
  PromaSelfOperateResponse,
  PromaSelfOperateResponseData,
} from '@proma/shared'
import { getMainWindow } from './main-window-store'
import { getSettings } from './settings-service'
import type { AppSettings } from '../../types'

/** 待回包的自操作请求 */
interface PendingSelfOperate {
  readonly action: PromaSelfOperateAction
  readonly resolve: (response: PromaSelfOperateResponse) => void
  readonly timer: ReturnType<typeof setTimeout>
  readonly createdAt: number
}

/** 按请求 id 关联的 pending map */
const pendingRequests = new Map<string, PendingSelfOperate>()

/** 渲染进程是否已订阅请求通道（由 REGISTER 通道维护） */
let rendererSubscribed = false

/** 下发请求的发送函数（便于把超时与回包逻辑抽成可单测的纯异步函数） */
export type SelfOperateSender = (request: PromaSelfOperateRequest) => void

/** 功能未启用时的统一错误文案（渲染进程与主进程共用同一份，来自 @proma/shared） */
export const SELF_OPERATE_NOT_ENABLED_MESSAGE = PROMA_SELF_OPERATE_NOT_ENABLED_ERROR

/** 构造一次超时回包：渲染进程在 timeoutMs 内没有应答。 */
export function createSelfOperateTimeoutResponse(
  id: string,
  timeoutMs: number,
  actionType: string,
): PromaSelfOperateResponse {
  return {
    id,
    ok: false,
    error: `渲染进程在 ${timeoutMs}ms 内未响应 ${actionType} 请求，可能已卡顿或不在主界面；请稍后重试。`,
  }
}

/** 构造一次失败回包。 */
export function createSelfOperateFailureResponse(id: string, error: string): PromaSelfOperateResponse {
  return { id, ok: false, error }
}

/** 构造一次成功回包。 */
export function createSelfOperateSuccessResponse(
  id: string,
  data: PromaSelfOperateResponseData,
): PromaSelfOperateResponse {
  return { id, ok: true, data }
}

/** 渲染进程订阅状态登记（true = 已挂载 onRequest 监听）。 */
export function registerRendererSelfOperateSubscription(active: boolean): void {
  rendererSubscribed = active
  console.log(`[Proma 自操作] 渲染进程订阅状态: ${active ? '就绪' : '已注销'}`)
}

/** 渲染进程是否已就绪（可用于快速失败，避免白等一个超时周期）。 */
export function isRendererSelfOperateReady(): boolean {
  return rendererSubscribed
}

/** 当前仍有待回包的请求数量（诊断用）。 */
export function countPendingSelfOperateRequests(): number {
  return pendingRequests.size
}

/**
 * 下发一次请求并等待回包。
 *
 * 该函数不依赖 Electron API：发送动作由调用方注入，因此超时的产生与
 * 回包的关联都可以被直接单测覆盖。
 */
export function dispatchSelfOperateRequest(
  action: PromaSelfOperateAction,
  send: SelfOperateSender,
  timeoutMs: number = PROMA_SELF_OPERATE_TIMEOUT_MS,
): Promise<PromaSelfOperateResponse> {
  const id = randomUUID()

  return new Promise<PromaSelfOperateResponse>((resolve) => {
    const timer = setTimeout(() => {
      if (!pendingRequests.has(id)) return
      pendingRequests.delete(id)
      resolve(createSelfOperateTimeoutResponse(id, timeoutMs, action.type))
    }, timeoutMs)

    pendingRequests.set(id, { action, resolve, timer, createdAt: Date.now() })

    try {
      send({ id, action })
    } catch (error) {
      clearTimeout(timer)
      pendingRequests.delete(id)
      resolve(createSelfOperateFailureResponse(id, `向渲染进程下发请求失败: ${describeError(error)}`))
    }
  })
}

/** 渲染进程回包入口（由 ipc.ts 的 RESPOND handler 调用）。 */
export function respondSelfOperate(response: PromaSelfOperateResponse): boolean {
  const pending = pendingRequests.get(response.id)
  if (!pending) {
    // 已超时或 id 未知：丢弃回包，避免悬挂的 Promise 被错误唤醒。
    console.warn(`[Proma 自操作] 收到无主回包，已忽略: ${response.id}`)
    return false
  }

  clearTimeout(pending.timer)
  pendingRequests.delete(response.id)
  pending.resolve(response)
  return true
}

/** 放弃所有 pending 请求（窗口关闭等场景），保证 Agent 不会一直等。 */
export function abortAllSelfOperateRequests(reason: string): void {
  for (const [id, pending] of pendingRequests) {
    clearTimeout(pending.timer)
    pendingRequests.delete(id)
    pending.resolve(createSelfOperateFailureResponse(id, reason))
  }
}

/** 向指定窗口的渲染进程下发一次自操作请求。 */
export function requestSelfOperate(
  window: BrowserWindow,
  action: PromaSelfOperateAction,
  timeoutMs: number = PROMA_SELF_OPERATE_TIMEOUT_MS,
): Promise<PromaSelfOperateResponse> {
  return dispatchSelfOperateRequest(action, (request) => {
    window.webContents.send(PROMA_SELF_OPERATE_IPC_CHANNELS.REQUEST, request)
  }, timeoutMs)
}

/** 自操作工具的执行结果。 */
export interface PromaSelfOperateToolResult {
  readonly ok: boolean
  /** 面向 Agent 的结果字符串：成功为 JSON 数据文本，失败为中文错误说明。 */
  readonly text: string
  /** 原始响应，便于上层做结构化处理。 */
  readonly response: PromaSelfOperateResponse
}

/**
 * Agent 工具层入口：校验动作 → 确认已启用 → 找目标窗口 → 发请求 → 返回结果字符串。
 *
 * 所有失败路径都以 { ok: false, text } 返回，不抛未捕获异常。
 * `readSettings` 可注入，便于单测覆盖门控分支而不读写用户真实配置文件。
 */
export async function executeSelfOperateTool(input: {
  readonly action: unknown
  readonly readSettings?: () => Pick<AppSettings, 'promaSelfOperate'>
}): Promise<PromaSelfOperateToolResult> {
  const failure = (id: string, error: string): PromaSelfOperateToolResult => ({
    ok: false,
    text: error,
    response: createSelfOperateFailureResponse(id, error),
  })

  const validated = validatePromaSelfOperateAction(input.action)
  if (!validated.ok) {
    return failure(randomUUID(), validated.error)
  }

  const settings = (input.readSettings ?? getSettings)()
  if (settings.promaSelfOperate?.enabled !== true) {
    return failure(randomUUID(), SELF_OPERATE_NOT_ENABLED_MESSAGE)
  }

  const window = getMainWindow()
  if (!window) {
    return failure(randomUUID(), '没有可用的 Proma 主窗口（窗口可能已关闭），无法观察或操作界面。')
  }
  if (window.webContents.isDestroyed()) {
    return failure(randomUUID(), '主窗口的渲染进程已被销毁，无法下发自操作请求。')
  }
  if (!rendererSubscribed) {
    return failure(randomUUID(), '渲染进程尚未订阅自操作通道（界面可能仍在加载），请稍后重试。')
  }

  const response = await requestSelfOperate(window, validated.action)
  if (!response.ok) {
    return { ok: false, text: response.error ?? '渲染进程返回了未知错误', response }
  }

  return {
    ok: true,
    text: JSON.stringify(response.data ?? null),
    response,
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
