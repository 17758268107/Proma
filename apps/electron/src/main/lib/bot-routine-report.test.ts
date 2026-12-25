/**
 * Bot 例行任务结果写回模块测试
 */

import { describe, expect, test } from 'bun:test'
import type { Automation, AutomationRun, BotRecord } from '@proma/shared'
import { buildBotRoutineReportMessage } from './bot-routine-report'

function makeBot(): BotRecord {
  return {
    id: 'bot-1',
    name: '巡检 Bot',
    avatar: '🦞',
    memory: '',
    sessionId: 'session-bot-1',
    workspaceId: 'ws-bot',
    createdAt: 1_000,
    updatedAt: 1_000,
    lastViewedAt: 1_000,
    desktopOperationEnabled: false,
  }
}

function makeAutomation(): Automation {
  return {
    id: 'auto-1',
    name: '每日巡检',
    prompt: '检查服务器状态',
    active: true,
    scheduleType: 'daily',
    intervalMinutes: 60,
    channelId: 'ch-1',
    botId: 'bot-1',
    createdAt: 1_000,
    updatedAt: 1_000,
    nextRunAt: 2_000,
    runHistory: [],
  }
}

function makeRun(overrides: Partial<AutomationRun> = {}): AutomationRun {
  return {
    runAt: 1_700_000_000_000,
    sessionId: 'session-run-1',
    status: 'success',
    durationMs: 120_000,
    ...overrides,
  }
}

/** 从消息中提取第一个文本块的文本（类型安全收窄）。 */
function getReportText(msg: ReturnType<typeof buildBotRoutineReportMessage>): string {
  const block = msg.message.content[0]
  if (!block || block.type !== 'text') throw new Error('预期第一个内容块为 text 类型')
  // SDKContentBlock 联合类型含 catch-all 变体，需显式断言为 SDKTextBlock
  return (block as { text: string }).text
}

describe('buildBotRoutineReportMessage', () => {
  test('成功运行：消息包含任务名、完成状态、耗时与摘要', () => {
    const msg = buildBotRoutineReportMessage(
      makeBot(),
      makeAutomation(),
      makeRun(),
      '服务器全部正常，磁盘使用率 60%。',
    )

    expect(msg.type).toBe('assistant')
    expect(msg.session_id).toBe('session-bot-1')
    expect(msg.uuid).toBeTruthy()
    const text = getReportText(msg)
    expect(text).toContain('每日巡检')
    expect(text).toContain('完成')
    expect(text).toContain('2.0 分钟')
    expect(text).toContain('服务器全部正常')
  })

  test('失败运行：消息标注失败并展示错误', () => {
    const msg = buildBotRoutineReportMessage(
      makeBot(),
      makeAutomation(),
      makeRun({ status: 'error', error: '网络超时' }),
      '',
    )

    const text = getReportText(msg)
    expect(text).toContain('失败')
    expect(text).toContain('网络超时')
  })

  test('成功但无摘要：给出占位文案', () => {
    const msg = buildBotRoutineReportMessage(
      makeBot(),
      makeAutomation(),
      makeRun(),
      '',
    )

    const text = getReportText(msg)
    expect(text).toContain('本轮无文本输出')
  })

  test('超长摘要截断并保留提示', () => {
    const longSummary = 'x'.repeat(10_000)
    const msg = buildBotRoutineReportMessage(
      makeBot(),
      makeAutomation(),
      makeRun(),
      longSummary,
    )

    const text = getReportText(msg)
    expect(text).toContain('内容过长')
    expect(text.length).toBeLessThan(10_000)
  })

  test('无耗时时耗时显示为未知', () => {
    const msg = buildBotRoutineReportMessage(
      makeBot(),
      makeAutomation(),
      makeRun({ durationMs: undefined }),
      '摘要内容',
    )

    const text = getReportText(msg)
    expect(text).toContain('未知')
  })
})
