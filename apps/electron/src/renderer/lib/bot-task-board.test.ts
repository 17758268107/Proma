import { describe, expect, test } from 'bun:test'
import {
  bubbleRoleForSourceLabel,
  formatAgoZh,
  formatDurationZh,
  formatInterventions,
  formatTaskStatus,
  listAgentRows,
  listBoardRows,
  listStepRows,
  progressOf,
  sortTasksForBoard,
  summarizeBoard,
  type BoardTask,
} from './bot-task-board'

const HOUR = 3_600_000
const DAY = 24 * HOUR

describe('Bot 任务板时长文案', () => {
  test('Given 不足一分钟 When 格式化时长 Then 显示不到 1 分钟', () => {
    expect(formatDurationZh(0)).toBe('不到 1 分钟')
    expect(formatDurationZh(59_000)).toBe('不到 1 分钟')
  })

  test('Given 跨小时跨天 When 格式化时长 Then 按天/小时进位且跨天不再给分钟', () => {
    expect(formatDurationZh(5 * 60_000)).toBe('5 分钟')
    expect(formatDurationZh(2 * HOUR + 5 * 60_000)).toBe('2 小时 5 分钟')
    expect(formatDurationZh(DAY + 2 * HOUR + 5 * 60_000)).toBe('1 天 2 小时')
  })

  test('Given 刚刚与更久 When 折算相对时刻 Then 分别显示刚刚和多久前', () => {
    const now = Date.parse('2026-12-27T10:00:00.000Z')
    expect(formatAgoZh(new Date(now - 10_000).toISOString(), now)).toBe('刚刚')
    expect(formatAgoZh(new Date(now - 3 * 60_000).toISOString(), now)).toBe('3 分钟前')
  })

  test('Given 时间戳解析不出来 When 折算相对时刻 Then 返回空串让调用方省略', () => {
    expect(formatAgoZh(undefined, Date.now())).toBe('')
    expect(formatAgoZh('不是时间', Date.now())).toBe('')
  })
})

describe('Bot 任务板步骤与进度', () => {
  test('Given 步骤在做但没有执行者在跑 When 折算步骤 Then 判成卡住并给出原因', () => {
    const task: BoardTask = {
      id: 'task_1',
      steps: [
        { id: 'step_1', title: '查资料', status: 'done' },
        { id: 'step_2', title: '写稿', status: 'ongoing' },
        { id: 'step_3', title: '校对', status: 'todo' },
      ],
      subagents: [{ id: 'sub_1', label: '写稿的', stepId: 'step_2', status: 'stopped', startedAt: '' }],
    }
    const rows = listStepRows(task)
    expect(rows[0]).toMatchObject({ state: 'done', stateLabel: '已完成' })
    expect(rows[1]).toMatchObject({ state: 'blocked', hint: '没有执行者在跑这一步' })
    expect(rows[2]).toMatchObject({ state: 'todo', stateLabel: '待办' })
  })

  test('Given 看板上有点名执行者的卡点 When 折算步骤 Then 该步骤显示卡住并带上卡点原文', () => {
    const task: BoardTask = {
      id: 'task_1',
      steps: [{ id: 'step_1', title: '跑脚本', status: 'ongoing' }],
      subagents: [{ id: 'sub_1', label: '跑脚本的', stepId: 'step_1', status: 'running', startedAt: '' }],
      board: [{ kind: 'blocker', by: '执行者', text: '脚本要登录，我没账号', agentId: 'sub_1' }],
    }
    expect(listStepRows(task)[0]).toMatchObject({ state: 'blocked', hint: '脚本要登录，我没账号' })
  })

  test('Given 步骤失败 When 折算步骤 Then 判成卡住而不是完成', () => {
    const rows = listStepRows({ id: 'task_1', steps: [{ id: 'step_1', title: '装依赖', status: 'failed' }] })
    expect(rows[0]).toMatchObject({ state: 'blocked', hint: '这一步执行失败了' })
  })

  test('Given 缺步骤 When 折算步骤 Then 返回空清单而不是抛错', () => {
    expect(listStepRows(undefined)).toEqual([])
    expect(listStepRows({ id: 'task_1' })).toEqual([])
  })

  test('Given 没有引擎进度 When 折算进度 Then 用已完成步骤占比', () => {
    const task: BoardTask = {
      id: 'task_1',
      steps: [
        { id: 'step_1', status: 'done' },
        { id: 'step_2', status: 'done' },
        { id: 'step_3', status: 'ongoing' },
      ],
    }
    expect(progressOf(task)).toEqual({ done: 2, total: 3, percent: 66 })
  })

  test('Given 引擎已给进度 When 折算进度 Then 以引擎百分比为准并带上备注', () => {
    const task: BoardTask = { id: 'task_1', steps: [{ id: 'step_1', status: 'todo' }], progressPercent: 42, progressNote: '在收尾核对' }
    expect(progressOf(task)).toEqual({ done: 0, total: 1, percent: 42, note: '在收尾核对' })
  })
})

describe('Bot 任务板执行者与看板', () => {
  test('Given 执行者还在跑 When 折算执行者 Then 给出在跑多久与角色', () => {
    const now = Date.parse('2026-12-27T10:00:00.000Z')
    const task: BoardTask = {
      id: 'task_1',
      steps: [{ id: 'step_1', title: '查资料', status: 'ongoing' }],
      subagents: [{ id: 'sub_1', label: '调研员', role: 'research', stepId: 'step_1', status: 'running', startedAt: new Date(now - 4 * 60_000).toISOString() }],
    }
    expect(listAgentRows(task, now)[0]).toMatchObject({
      label: '调研员',
      roleLabel: '调研',
      statusLabel: '在跑',
      stepTitle: '查资料',
      runtime: '已跑 4 分钟',
      inquiry: false,
    })
  })

  test('Given 执行者已结束 When 折算执行者 Then 给出耗时与多久前结束', () => {
    const now = Date.parse('2026-12-27T10:00:00.000Z')
    const task: BoardTask = {
      id: 'task_1',
      subagents: [{
        id: 'sub_1',
        label: '问答员',
        role: 'research',
        status: 'done',
        startedAt: new Date(now - 10 * 60_000).toISOString(),
        endedAt: new Date(now - 2 * 60_000).toISOString(),
        inquiryId: 'inq_1',
      }],
    }
    expect(listAgentRows(task, now)[0]).toMatchObject({ statusLabel: '完成', runtime: '耗时 8 分钟 · 2 分钟前结束', inquiry: true })
  })

  test('Given 看板条目顺序杂乱且含空文本 When 折算看板 Then 只留有文本的、新的在前并截断', () => {
    const now = Date.parse('2026-12-27T10:00:00.000Z')
    const task: BoardTask = {
      id: 'task_1',
      board: [
        { kind: 'decision', by: '负责人', at: new Date(now - 5 * 60_000).toISOString(), text: '先查再写' },
        { kind: 'blocker', by: '巡检', at: new Date(now - 60_000).toISOString(), text: '没人接手' },
        { kind: 'weird', by: '系统', at: new Date(now - 3 * 60_000).toISOString(), text: '' },
      ],
    }
    const rows = listBoardRows(task, now, 1)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ kindLabel: '卡点', by: '巡检', ago: '1 分钟前' })
  })

  test('Given 未知看板种类 When 折算看板 Then 显示成记录而不是英文枚举', () => {
    const rows = listBoardRows({ id: 'task_1', board: [{ kind: 'mystery', by: '系统', text: '一条没见过的条目' }] }, Date.now())
    expect(rows[0]).toMatchObject({ kindLabel: '记录' })
  })
})

describe('Bot 任务板列表与计数', () => {
  test('Given 混合状态 When 排序任务板 Then 活跃在前、终态沉底', () => {
    const tasks: BoardTask[] = [
      { id: 'a', status: 'done', lastMeaningfulAt: '2026-12-27T10:00:00.000Z' },
      { id: 'b', status: 'running', lastMeaningfulAt: '2026-12-27T09:00:00.000Z' },
      { id: 'c', status: 'waiting', lastMeaningfulAt: '2026-12-27T11:00:00.000Z' },
    ]
    expect(sortTasksForBoard(tasks).map((task) => task.id)).toEqual(['c', 'b', 'a'])
  })

  test('Given 混合状态 When 统计任务板 Then 在跑、等你与已收尾分别计数', () => {
    const tasks: BoardTask[] = [
      { id: 'a', status: 'running' },
      { id: 'b', status: 'waiting', wait: { kind: 'decision', question: '要哪个方案' } },
      { id: 'c', status: 'done' },
    ]
    expect(summarizeBoard(tasks)).toEqual({ active: 2, waiting: 1, finished: 1 })
  })

  test('Given 介入额度 When 生成文案 Then 未介入、已介入、用满额度三种说法区分', () => {
    expect(formatInterventions({ id: 'a', interventions: 0, interventionLimit: 5 })).toBe('没介入过')
    expect(formatInterventions({ id: 'a', interventions: 2, interventionLimit: 5 })).toBe('已介入 2 次')
    expect(formatInterventions({ id: 'a', interventions: 5, interventionLimit: 5 })).toBe('已介入 5 次（额度 5 次用完）')
  })

  test('Given 任务状态 When 取中文标签 Then 已知状态有词、未知状态原样', () => {
    expect(formatTaskStatus('waiting')).toBe('等你定一件事')
    expect(formatTaskStatus('queued')).toBe('排队中')
    expect(formatTaskStatus(undefined)).toBe('未知')
    expect(formatTaskStatus('brand_new')).toBe('brand_new')
  })
})

describe('Bot 回合归因', () => {
  test('Given 引擎来源标签 When 判定气泡 Then 任务汇报归负责人、委托归其他、无标签归主 Bot', () => {
    expect(bubbleRoleForSourceLabel(undefined)).toBe('main')
    expect(bubbleRoleForSourceLabel('')).toBe('main')
    expect(bubbleRoleForSourceLabel('任务汇报')).toBe('organizer')
    expect(bubbleRoleForSourceLabel('Bot 委托')).toBe('other')
  })
})

describe('Bot 任务板对脏数据的态度', () => {
  test('Given 任务字段大面积缺失 When 折算看板 Then 全部返回空集合而不是抛错', () => {
    const task = { id: 'task_1' } as BoardTask
    expect(listStepRows(task)).toEqual([])
    expect(listAgentRows(task, Date.now())).toEqual([])
    expect(listBoardRows(task, Date.now())).toEqual([])
    expect(progressOf(task)).toEqual({ done: 0, total: 0, percent: 0 })
    expect(sortTasksForBoard([task])).toEqual([task])
  })
})
