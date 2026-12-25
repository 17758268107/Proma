import { afterEach, describe, expect, test } from 'bun:test'
import {
  PROMA_SELF_OPERATE_NOT_ENABLED_ERROR,
  type PromaSelfOperateRequest,
  type PromaSelfOperateResponse,
  type PromaSelfOperateSettingsSnapshot,
} from '@proma/shared'
import {
  abortAllSelfOperateRequests,
  countPendingSelfOperateRequests,
  createSelfOperateTimeoutResponse,
  dispatchSelfOperateRequest,
  executeSelfOperateTool,
  isRendererSelfOperateReady,
  registerRendererSelfOperateSubscription,
  respondSelfOperate,
} from './proma-self-operate-service'

/** 一份可直接用于回包的设置快照（避免用 unknown 兜底）。 */
const SETTINGS_SNAPSHOT: PromaSelfOperateSettingsSnapshot = {
  themeMode: 'dark',
  themeStyle: 'default',
  markdownFontSize: 15,
  codeFontSize: 13,
  terminalFontSize: 13,
  selfOperateEnabled: true,
}

/** 收集下发请求并可选择性自动回包的假发送器。 */
function createRecordingSender(autoRespond?: (request: PromaSelfOperateRequest) => PromaSelfOperateResponse) {
  const sent: PromaSelfOperateRequest[] = []
  const send = (request: PromaSelfOperateRequest): void => {
    sent.push(request)
    if (autoRespond) {
      respondSelfOperate(autoRespond(request))
    }
  }
  return { sent, send }
}

afterEach(() => {
  // 每个用例结束后把订阅状态复位，避免相互污染。
  registerRendererSelfOperateSubscription(false)
})

describe('Proma 自操作主进程服务（超时与回包）', () => {
  test('渲染进程未在时限内回包时返回明确超时错误', async () => {
    // Given 一个不会应答的渲染进程
    const { send } = createRecordingSender()
    // When 以 20ms 超时下发只读请求
    const response = await dispatchSelfOperateRequest({ type: 'get_app_state' }, send, 20)
    // Then 返回 ok:false 且错误里说明超时与动作名
    expect(response.ok).toBe(false)
    expect(response.error).toContain('20ms 内未响应')
    expect(response.error).toContain('get_app_state')
    // And pending 队列被清空，不会残留悬挂请求
    expect(countPendingSelfOperateRequests()).toBe(0)
  })

  test('渲染进程回包后按 id 关联并返回数据', async () => {
    // Given 会立即应答的渲染进程
    const { sent, send } = createRecordingSender((request) => ({
      id: request.id,
      ok: true,
      data: SETTINGS_SNAPSHOT,
    }))
    // When 下发视图切换请求
    const response = await dispatchSelfOperateRequest(
      { type: 'switch_view', view: 'planning' },
      send,
      1000,
    )
    // Then 请求已下发且回包被正确关联
    expect(sent).toHaveLength(1)
    expect(sent[0]!.action.type).toBe('switch_view')
    expect(response.ok).toBe(true)
    expect(response.data).toEqual(SETTINGS_SNAPSHOT)
    expect(countPendingSelfOperateRequests()).toBe(0)
  })

  test('超时后到达的回包被视为无主消息并丢弃', async () => {
    // Given 一个慢到超过时限的渲染进程
    const { send } = createRecordingSender()
    const response = await dispatchSelfOperateRequest({ type: 'get_settings' }, send, 10)
    // When 超时之后才收到同 id 的回包
    const late: PromaSelfOperateResponse = { id: response.id, ok: true, data: SETTINGS_SNAPSHOT }
    // Then 回包不会唤醒已结束的请求
    expect(respondSelfOperate(late)).toBe(false)
    expect(response.ok).toBe(false)
  })

  test('下发函数抛异常时被转换为失败回包而不是未捕获异常', async () => {
    // Given 发送时直接抛错的窗口
    const send = (): void => {
      throw new Error('webContents 已销毁')
    }
    // When 下发请求
    const response = await dispatchSelfOperateRequest({ type: 'get_app_state' }, send, 50)
    // Then 返回可读错误并清空 pending
    expect(response.ok).toBe(false)
    expect(response.error).toContain('向渲染进程下发请求失败')
    expect(response.error).toContain('webContents 已销毁')
    expect(countPendingSelfOperateRequests()).toBe(0)
  })

  test('abortAllSelfOperateRequests 会立即结束所有等待', async () => {
    // Given 两个已下发但未应答的请求
    const { send } = createRecordingSender()
    const first = dispatchSelfOperateRequest({ type: 'get_app_state' }, send, 5000)
    const second = dispatchSelfOperateRequest({ type: 'get_settings' }, send, 5000)
    expect(countPendingSelfOperateRequests()).toBe(2)
    // When 主动放弃
    abortAllSelfOperateRequests('主窗口已关闭')
    // Then 两个请求都以该原因结束
    const [a, b] = await Promise.all([first, second])
    expect(a.ok).toBe(false)
    expect(a.error).toBe('主窗口已关闭')
    expect(b.error).toBe('主窗口已关闭')
    expect(countPendingSelfOperateRequests()).toBe(0)
  })

  test('超时回包文案包含毫秒上限与动作类型', () => {
    // Given 3000ms 上限
    const response = createSelfOperateTimeoutResponse('req-1', 3000, 'set_setting')
    // Then 文案可直接给 Agent 阅读
    expect(response.id).toBe('req-1')
    expect(response.ok).toBe(false)
    expect(response.error).toContain('3000ms')
    expect(response.error).toContain('set_setting')
  })
})

describe('Proma 自操作工具执行门控', () => {
  test('渲染进程订阅状态由 REGISTER 通道维护', () => {
    // Given 初始未就绪
    expect(isRendererSelfOperateReady()).toBe(false)
    // When 渲染进程登记已订阅
    registerRendererSelfOperateSubscription(true)
    // Then 就绪
    expect(isRendererSelfOperateReady()).toBe(true)
    // When 注销
    registerRendererSelfOperateSubscription(false)
    // Then 回到未就绪
    expect(isRendererSelfOperateReady()).toBe(false)
  })

  test('非法动作在执行入口就被拒绝', async () => {
    // Given 一个越权动作
    const result = await executeSelfOperateTool({ action: { type: 'set_setting', key: 'agentChannelId', value: 'x' } })
    // When 执行
    // Then 返回白名单错误，且不依赖窗口与渲染进程
    expect(result.ok).toBe(false)
    expect(result.text).toContain('不在可写白名单内')
    expect(result.response.ok).toBe(false)
  })

  test('功能未启用时返回可读的启用提示', async () => {
    // Given 开关关闭的设置快照
    const result = await executeSelfOperateTool({
      action: { type: 'get_app_state' },
      readSettings: () => ({ promaSelfOperate: { enabled: false } }),
    })
    // When 执行
    // Then 返回统一的未启用文案
    expect(result.ok).toBe(false)
    expect(result.text).toBe(PROMA_SELF_OPERATE_NOT_ENABLED_ERROR)
  })

  test('已启用但缺少就绪窗口时返回对应错误而不是挂死', async () => {
    // Given 开关打开，但渲染进程尚未订阅
    const notReady = await executeSelfOperateTool({
      action: { type: 'get_app_state' },
      readSettings: () => ({ promaSelfOperate: { enabled: true } }),
    })
    // When 执行
    // Then 命中「没有可用的主窗口」分支（测试环境没有 Electron 窗口）
    expect(notReady.ok).toBe(false)
    expect(notReady.text.length).toBeGreaterThan(0)
    // And 订阅状态打开后仍会因缺少窗口而失败，不会产生 pending
    registerRendererSelfOperateSubscription(true)
    const noWindow = await executeSelfOperateTool({
      action: { type: 'get_app_state' },
      readSettings: () => ({ promaSelfOperate: { enabled: true } }),
    })
    expect(noWindow.ok).toBe(false)
    expect(countPendingSelfOperateRequests()).toBe(0)
  })
})
