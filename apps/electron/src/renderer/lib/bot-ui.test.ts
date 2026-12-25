import { describe, expect, test } from 'bun:test'
import type { AgentSessionMeta, Automation, BotRecord } from '@proma/shared'
import {
  countBotUnread,
  countUnreadRoutineRuns,
  formatDelegationStatus,
  formatRoutineSchedule,
  getBotForSession,
  isBotSessionUnread,
  listBotRoutines,
  listBotTasks,
} from './bot-ui'

function makeBot(overrides: Partial<BotRecord> = {}): BotRecord {
  return {
    id: 'bot-1',
    name: 'Proma Bot',
    avatar: '🤖',
    memory: '',
    sessionId: 'session-bot',
    workspaceId: 'workspace-bot',
    createdAt: 1,
    updatedAt: 1,
    lastViewedAt: 1000,
    desktopOperationEnabled: false,
    ...overrides,
  }
}

function makeSession(overrides: Partial<AgentSessionMeta> = {}): AgentSessionMeta {
  return {
    id: 'session-bot',
    title: 'Proma Bot',
    createdAt: 1,
    updatedAt: 2000,
    ...overrides,
  }
}

function makeAutomation(overrides: Partial<Automation> = {}): Automation {
  return {
    id: 'auto-1',
    name: '每日巡检',
    prompt: '检查状态',
    active: true,
    scheduleType: 'daily',
    intervalMinutes: 10,
    timeOfDay: '09:00',
    channelId: 'channel-1',
    createdAt: 1,
    updatedAt: 1,
    nextRunAt: 1,
    runHistory: [],
    ...overrides,
  }
}

describe('Proma Bot 展示辅助', () => {
  test('Given Bot 列表 When 按主会话查询 Then 命中对应 Bot', () => {
    const bots = [makeBot(), makeBot({ id: 'bot-2', sessionId: 'session-2' })]
    expect(getBotForSession(bots, 'session-2')?.id).toBe('bot-2')
    expect(getBotForSession(bots, 'session-x')).toBeUndefined()
    expect(getBotForSession(bots, null)).toBeUndefined()
  })

  test('Given 主会话在查看后更新 When 判断未读 Then 显示未读', () => {
    const bot = makeBot()
    expect(isBotSessionUnread(bot, makeSession({ updatedAt: 2000 }))).toBe(true)
    expect(isBotSessionUnread(bot, makeSession({ updatedAt: 900 }))).toBe(false)
  })

  test('Given 会话完成待确认 When 判断未读 Then 视为未读', () => {
    const bot = makeBot()
    expect(isBotSessionUnread(bot, makeSession({ updatedAt: 900, completedButUnconfirmed: true }))).toBe(true)
  })

  test('Given 仅查看过旧运行 When 统计例行未读 Then 只计新运行且跳过 skipped', () => {
    const bot = makeBot({ lastViewedAt: 1000 })
    const automation = makeAutomation({
      botId: 'bot-1',
      runHistory: [
        { runAt: 900, sessionId: 's1', status: 'success' },
        { runAt: 1500, sessionId: 's2', status: 'error' },
        { runAt: 1600, sessionId: 's3', status: 'skipped' },
      ],
    })
    expect(countUnreadRoutineRuns(bot, [automation])).toBe(1)
    expect(countBotUnread(bot, makeSession({ updatedAt: 900 }), [automation])).toBe(1)
  })

  test('Given 例行任务绑定与未绑定混合 When 列出 Bot 例行 Then 只返回绑定项', () => {
    const list = [
      makeAutomation({ id: 'a', botId: 'bot-1' }),
      makeAutomation({ id: 'b', botId: 'bot-2' }),
      makeAutomation({ id: 'c' }),
    ]
    expect(listBotRoutines('bot-1', list).map((item) => item.id)).toEqual(['a'])
  })

  test('Given 子会话挂在 Bot 主会话下 When 列出任务 Then 按更新时间倒序', () => {
    const sessions = [
      makeSession({ id: 'child-old', parentSessionId: 'session-bot', updatedAt: 100 }),
      makeSession({ id: 'child-new', parentSessionId: 'session-bot', updatedAt: 300 }),
      makeSession({ id: 'other', parentSessionId: 'session-x', updatedAt: 400 }),
    ]
    expect(listBotTasks(sessions, 'session-bot').map((item) => item.id)).toEqual(['child-new', 'child-old'])
  })

  test('Given 不同调度配置 When 格式化 When 输出中文文案', () => {
    expect(formatRoutineSchedule(makeAutomation({ scheduleType: 'interval', intervalMinutes: 20 }))).toBe('每 20 分钟')
    expect(formatRoutineSchedule(makeAutomation({ scheduleType: 'interval', intervalMinutes: 120 }))).toBe('每 2 小时')
    expect(formatRoutineSchedule(makeAutomation({ scheduleType: 'daily', timeOfDay: '08:30' }))).toBe('每天 08:30')
    expect(formatRoutineSchedule(makeAutomation({ scheduleType: 'weekly', dayOfWeek: 3, timeOfDay: '10:00' }))).toBe('每周三 10:00')
    expect(formatRoutineSchedule(makeAutomation({ scheduleType: 'monthly', dayOfMonth: 15, timeOfDay: '09:00' }))).toBe('每月 15 号 09:00')
    expect(formatRoutineSchedule(makeAutomation({ scheduleType: 'once' }))).toBe('仅运行一次')
  })

  test('Given 各委派状态 When 格式化 Then 返回对应中文标签', () => {
    expect(formatDelegationStatus('running')).toBe('运行中')
    expect(formatDelegationStatus('completed')).toBe('已完成')
    expect(formatDelegationStatus(undefined)).toBe('已结束')
  })
})
