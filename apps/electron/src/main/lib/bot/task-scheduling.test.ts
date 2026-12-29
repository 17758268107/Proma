import { describe, expect, test } from 'bun:test'
import { formatAgo, formatClock, formatDuration, parseLocalMinute, turnClockBlock } from './bot-clock'
import { PACER_LIMITS, pulseProgress, stallFlagText, stalledAgents, unattendedSteps, type AgentPulse } from './bot-pacer'
import { dueTimeAlert, markTimeAlert } from './bot-schedule'
import { createTurnQueue } from './bot-turns'
import { ORGANIZER_TOOLS, SUBAGENT_TOOLS, pacerStallWake, timeAlertWake } from './agent-prompts'
import type { BotTask } from '../../../types/bot/task'

const MINUTE = 60_000

/** 只填巡检/调度真正读到的字段，其余按 BotTask 形状断言存在性即可。 */
function taskFixture(patch: Partial<BotTask> = {}): BotTask {
  const now = Date.now()
  return {
    id: 'task_deadbeef',
    botId: 'bot_cafebabe',
    title: '整理三家报价',
    goal: '给出三家报价对比',
    status: 'running',
    lane: 'task',
    brief: 'ready',
    steps: [{ id: 'step_1', title: '收集报价', status: 'todo' }],
    subagents: [],
    createdAt: new Date(now - 60 * MINUTE).toISOString(),
    updatedAt: new Date(now - 60 * MINUTE).toISOString(),
    interventions: 0,
    interventionLimit: 5,
    ...patch,
  } as unknown as BotTask
}

function pulseAt(lastActiveAt: number, patch: Partial<AgentPulse> = {}): AgentPulse {
  return { agentId: 'sub_12345678', label: '报价核对', startedAt: new Date(lastActiveAt - 10 * MINUTE).toISOString(), lastActiveAt, ...patch }
}

describe('Bot 时钟（bot-clock）', () => {
  test('Given 各种毫秒 When 折算时长 Then 按天/小时/分钟分层且不足一分钟如实说明', () => {
    expect(formatDuration(0)).toBe('不到 1 分钟')
    expect(formatDuration(30 * MINUTE)).toBe('30 分钟')
    expect(formatDuration(90 * MINUTE)).toBe('1 小时 30 分钟')
    expect(formatDuration(25 * 60 * MINUTE)).toBe('1 天 1 小时')
  })

  test('Given 五分钟前 When 取相对时间 Then 得到「5 分钟前」，刚发生得到「刚刚」', () => {
    const now = new Date('2026-03-14T10:05:00Z')
    expect(formatAgo(new Date(now.getTime() - 5 * MINUTE).toISOString(), now)).toBe('5 分钟前')
    expect(formatAgo(new Date(now.getTime() - 10_000).toISOString(), now)).toBe('刚刚')
    expect(formatAgo('不是时间', now)).toBe('')
  })

  test('Given 同一天的时刻 When 格式化 Then 只给时分，跨年才带年份', () => {
    const now = new Date('2026-03-14T10:00:00+08:00')
    expect(formatClock(new Date('2026-03-14T08:30:00+08:00'), now, 'Asia/Shanghai')).toBe('08:30')
    expect(formatClock(new Date('2025-03-14T08:30:00+08:00'), now, 'Asia/Shanghai')).toContain('2025')
  })

  test('Given 用户口述时刻 When 解析 Then 接受分钟级本地时间并拒绝不存在的日期', () => {
    expect(parseLocalMinute('2026-03-14 10:30')).toBeInstanceOf(Date)
    expect(parseLocalMinute('2026-02-30 10:30')).toBeUndefined()
    expect(parseLocalMinute('明天下午')).toBeUndefined()
  })

  test('Given 本轮时刻 When 生成时间锚 Then 带 proma-time 标签并给出明天', () => {
    const block = turnClockBlock(new Date('2026-03-14T10:00:00+08:00'), 'Asia/Shanghai')
    expect(block).toContain('<proma-time>当前时间（今天）：')
    expect(block).toContain('明天：2026-03-15')
  })
})

describe('Bot 巡检判定（bot-pacer）', () => {
  test('Given 简报就绪且没有执行者在跑 When 步骤未收口且任务静默超时 Then 判为有步骤没人管', () => {
    const now = Date.now()
    const steps = unattendedSteps(taskFixture({ updatedAt: new Date(now - 10 * MINUTE).toISOString() }), { organizerBusy: false, now })
    expect(steps.map((step) => step.id)).toEqual(['step_1'])
  })

  test('Given 负责人正忙、在反问用户、或刚有动静 When 判定 Then 都不算有步骤没人管', () => {
    const now = Date.now()
    const quiet = { organizerBusy: false, now }
    expect(unattendedSteps(taskFixture({ updatedAt: new Date(now - 10 * MINUTE).toISOString() }), { ...quiet, organizerBusy: true })).toEqual([])
    expect(unattendedSteps(taskFixture({ lane: 'ask', updatedAt: new Date(now - 10 * MINUTE).toISOString() }), quiet)).toEqual([])
    expect(unattendedSteps(taskFixture({ updatedAt: new Date(now - MINUTE).toISOString() }), quiet)).toEqual([])
    expect(unattendedSteps(taskFixture({ steps: [{ id: 'step_1', title: '收集报价', status: 'done', dependsOn: [] }] }), quiet)).toEqual([])
  })

  test('Given 执行者超过停滞阈值 When 巡检 Then 列出停摆者并给出可核对的提醒文案', () => {
    const now = Date.now()
    const stalled = pulseAt(now - PACER_LIMITS.stallMs - MINUTE)
    const fresh = pulseAt(now - MINUTE)
    expect(stalledAgents([stalled, fresh], now).map((pulse) => pulse.agentId)).toEqual(['sub_12345678'])
    const text = stallFlagText(stalled, now)
    expect(text).toContain('「报价核对」')
    expect(text).toContain('sub_12345678')
    expect(text).toContain('分钟没有新动作')
  })

  test('Given 没有执行者在跑 When 取进度 Then 完成度仍按计划折算并如实说明没人跑', () => {
    const task = taskFixture({
      steps: [
        { id: 'step_1', title: '收集报价', status: 'done', dependsOn: [] },
        { id: 'step_2', title: '做成对比表', status: 'todo', dependsOn: [] },
      ],
    })
    const progress = pulseProgress(task, [], Date.now())
    expect(progress.percent).toBe(50)
    expect(progress.note).toBe('没有执行者在跑')
  })
})

describe('Bot 时间提醒（bot-schedule）', () => {
  const now = new Date('2026-03-14T10:00:00+08:00')
  const input = { now, timeZone: 'Asia/Shanghai' }

  test('Given 已过用户给的截止时间 When 巡检 Then 提醒超时且记键后不再重复', () => {
    const task = taskFixture({ deadline: new Date(now.getTime() - 20 * MINUTE).toISOString() })
    const alert = dueTimeAlert(task, input)
    expect(alert?.kind).toBe('deadline')
    expect(alert?.text).toContain('已经过了用户给的截止时间')
    expect(dueTimeAlert(markTimeAlert(task, alert!.key), input)).toBeUndefined()
  })

  test('Given 临近截止时间 When 巡检 Then 提前提醒一次而不是反复提醒', () => {
    // 提前窗口 = 任务跨度（createdAt→deadline）的 20%，夹在 10~60 分钟；跨度取 1 小时 → 窗口 12 分钟。
    const task = taskFixture({
      createdAt: new Date(now.getTime() - 60 * MINUTE).toISOString(),
      deadline: new Date(now.getTime() + 10 * MINUTE).toISOString(),
    })
    const alert = dueTimeAlert(task, input)
    expect(alert?.kind).toBe('soon')
    expect(dueTimeAlert(markTimeAlert(task, alert!.key), input)).toBeUndefined()
  })

  test('Given 超过自估完成时间 When 执行者仍有动静 Then 不提醒，安静够久才提醒', () => {
    const overdue = { expectedDoneAt: new Date(now.getTime() - 30 * MINUTE).toISOString() }
    expect(dueTimeAlert(taskFixture({ ...overdue, }), { ...input, lastActivityAt: new Date(now.getTime() - 2 * MINUTE).toISOString() })).toBeUndefined()
    const alert = dueTimeAlert(taskFixture(overdue), { ...input, lastActivityAt: new Date(now.getTime() - 30 * MINUTE).toISOString() })
    expect(alert?.kind).toBe('estimate')
    expect(alert?.text).toContain('已超出预计完成时间')
  })

  test('Given 提醒键累积 When 记录 Then 去重且只保留最近若干条', () => {
    let task = taskFixture()
    for (let i = 0; i < 25; i += 1) task = markTimeAlert(task, `soon@k${i}`)
    expect(task.timeAlerts).toHaveLength(20)
    expect(task.timeAlerts?.at(-1)).toBe('soon@k24')
  })
})

describe('Bot 回合互斥（bot-turns）', () => {
  test('Given 同一个键的多个回合 When 并发提交 Then 按提交顺序串行执行', async () => {
    const queue = createTurnQueue()
    const order: string[] = []
    const slow = queue.run('k', async () => {
      order.push('a-start')
      await new Promise((resolve) => setTimeout(resolve, 20))
      order.push('a-end')
    })
    const fast = queue.run('k', async () => {
      order.push('b')
    })
    expect(queue.isBusy('k')).toBe(true)
    await Promise.all([slow, fast])
    expect(order).toEqual(['a-start', 'a-end', 'b'])
    expect(queue.isBusy('k')).toBe(false)
  })

  test('Given 不同的键 When 并发提交 Then 互不阻塞', async () => {
    const queue = createTurnQueue()
    const order: string[] = []
    await Promise.all([
      queue.run('x', async () => {
        await new Promise((resolve) => setTimeout(resolve, 20))
        order.push('x')
      }),
      queue.run('y', async () => {
        order.push('y')
      }),
    ])
    expect(order).toEqual(['y', 'x'])
  })
})

describe('Bot 提示词与工具名（agent-prompts）', () => {
  test('Given 负责人与执行者工具名 When 对齐官方 Then 用下划线线上名且互不混淆', () => {
    expect(ORGANIZER_TOOLS.spawnSubagent).toBe('spawn_subagent')
    expect(ORGANIZER_TOOLS.finishTask).toBe('finish_task')
    expect(ORGANIZER_TOOLS.askMain).toBe('ask_main')
    expect(SUBAGENT_TOOLS.askOrganizer).toBe('ask_organizer')
    expect(SUBAGENT_TOOLS.postBoard).toBe('post_board')
  })

  test('Given 巡检停滞提醒 When 生成唤醒消息 Then 标明不是用户发言并带上看板与最近消息', () => {
    const wake = pacerStallWake('执行者「报价」sub_12345678 已经 6 分钟没有新动作', '读了 price.csv')
    expect(wake).toContain('<proma-hidden-turn>')
    expect(wake).toContain('这不是用户说的话')
    expect(wake).toContain('<pacer_flag>')
    expect(wake).toContain('读了 price.csv')
    expect(wake).toContain('<recent_messages>')
  })

  test('Given 时间提醒 When 生成唤醒消息 Then 预估超支与截止临近给出不同处置', () => {
    expect(timeAlertWake({ kind: 'estimate', text: '超出预估' })).toContain(ORGANIZER_TOOLS.submitPlan)
    expect(timeAlertWake({ kind: 'deadline', text: '已过截止' })).toContain(ORGANIZER_TOOLS.finishTask)
  })
})
