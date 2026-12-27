import { describe, expect, test } from 'bun:test'
import { createTaskAgents } from './task-agents'
import { foldBoard, type BoardEntry } from './bot-board'
import type { BotPiSession } from './pi-session'
import type { BotStore } from './bot-store'
import type { LocalLibraryStore } from './library-store'
import type { BotTask } from '../../../types/bot/task'

/** 事件/看板条目只按引擎真正读到的字段建模，整体交给 fake 仓库。 */
interface FakeEvent {
  at?: string
  kind: string
  text?: string
}
interface FakeEntry {
  kind: string
  payload?: Record<string, unknown>
}

type TaskAgentsStore = Parameters<typeof createTaskAgents>[0]['tasks']

const OWNER = 'local'
const BOT = 'bot_cafebabe'

/** 只装 task-agents 的 Main 下行路径真正读写的方法；其余交给会话层（本测试不开会话）。 */
function fakeTasks(seed: BotTask[]) {
  const cards = new Map(seed.map((task) => [task.id, task]))
  const events = new Map<string, FakeEvent[]>()
  const entries = new Map<string, FakeEntry[]>()
  const push = (map: Map<string, unknown[]>, taskId: string, item: unknown): void => {
    const list = map.get(taskId) ?? []
    list.push(item)
    map.set(taskId, list)
  }
  const require = (taskId: string): BotTask => {
    const card = cards.get(taskId)
    if (!card) throw new Error(`任务不存在：${taskId}`)
    return card
  }
  const store = {
    get: (_owner: string, _bot: string, taskId: string) => require(taskId),
    create: (_owner: string, _bot: string, input: Partial<BotTask>) => {
      const now = new Date().toISOString()
      const created: BotTask = {
        id: `task_${cards.size + 1}`.padEnd(18, '0'),
        botId: BOT,
        status: 'running',
        brief: 'pending',
        steps: [],
        subagents: [],
        interventions: 0,
        interventionLimit: 5,
        createdAt: now,
        updatedAt: now,
        ...input,
      } as unknown as BotTask
      cards.set(created.id, created)
      return created
    },
    mutate: (_owner: string, _bot: string, taskId: string, edit: (card: BotTask) => BotTask) => {
      const next = edit(require(taskId))
      cards.set(taskId, next)
      return next
    },
    save: (_owner: string, _bot: string, task: BotTask) => {
      cards.set(task.id, task)
      return task
    },
    appendEvent: (_owner: string, _bot: string, taskId: string, event: FakeEvent) => push(events, taskId, event),
    appendBoard: (_owner: string, _bot: string, taskId: string, entry: FakeEntry) => push(entries, taskId, entry),
    events: (_owner: string, _bot: string, taskId: string) => events.get(taskId) ?? [],
    entries: (_owner: string, _bot: string, taskId: string) => entries.get(taskId) ?? [],
    // 真仓库由 foldBoard 折出视图；fake 同样折一次，读看板的断言才走同一条渲染路径。
    board: (_owner: string, _bot: string, taskId: string) => foldBoard((entries.get(taskId) ?? []) as unknown as BoardEntry[]),
    modelRoute: () => undefined,
  }
  return { store, cards, events, entries }
}

function taskFixture(patch: Partial<BotTask> = {}): BotTask {
  const now = new Date().toISOString()
  return {
    id: 'task_deadbeef',
    botId: BOT,
    title: '核对 SQLite 最新版本',
    goal: '',
    status: 'running',
    brief: 'pending',
    steps: [],
    subagents: [],
    createdAt: now,
    updatedAt: now,
    interventions: 0,
    interventionLimit: 5,
    ...patch,
  } as unknown as BotTask
}

function harness(seed: BotTask[] = []) {
  const tasks = fakeTasks(seed)
  const dirs = { sessionDir: 'missing-session', workDir: 'missing-work', agentDir: 'missing-agent', taskRoleRoot: 'missing-role' }
  const store = {
    dirs: () => dirs,
    taskDirs: () => ({ root: 'missing', taskFile: 'missing', eventsFile: 'missing', boardFile: 'missing', organizer: dirs, pacer: dirs, sub: () => dirs }),
    get: () => ({ id: BOT, name: '小普' }),
  } as unknown as BotStore
  const library = { list: () => [] } as unknown as LocalLibraryStore
  const agents = createTaskAgents({
    store,
    tasks: tasks.store as unknown as TaskAgentsStore,
    library,
    // 本测试不打开角色会话：一律抛错，organizerTurn 内部会吞掉并记日志。
    openSession: async (): Promise<BotPiSession> => {
      throw new Error('测试不打开角色会话')
    },
    readHistory: async (): Promise<unknown[]> => [],
    buildModel: async (): Promise<never> => {
      throw new Error('测试不构建模型')
    },
  })
  return { agents, ...tasks }
}

const history = [
  { role: 'user', content: [{ type: 'text', text: '帮我核对 SQLite 最新版本和 3.44 的兼容性差异' }] },
  { role: 'assistant', content: [{ type: 'text', text: '好的，我安排人去查。' }] },
]

describe('任务会话引擎的 Main 下行（task-agents）', () => {
  test('Given 用户提出工作任务 When Main 派发 Then 建任务、锚定对话起点并落看板与事件', async () => {
    const { agents, cards, events, entries } = harness()
    const taskId = await agents.startTask(OWNER, BOT, { kind: 'work', title: '核对 SQLite 最新版本' }, history)
    const task = cards.get(taskId)!
    expect(task.title).toBe('核对 SQLite 最新版本')
    // work 不预写目标：需求由负责人读对话确认，起点锚到本轮之前的对话。
    expect(task.brief).toBe('pending')
    expect(task.goal).toBeFalsy()
    expect(task.mainCursor).toBe(history.length)
    expect(task.contextStart).toBeLessThanOrEqual(task.mainCursor!)
    expect(events.get(taskId)!.some((event) => event.kind === 'created')).toBe(true)
    expect(entries.get(taskId)!.some((entry) => entry.kind === 'plan')).toBe(true)
  })

  test('Given Main 带上用户原话 When 派发 Then 按原话把上下文起点锚到那句请求', async () => {
    const { agents, cards } = harness()
    const taskId = await agents.startTask(
      OWNER,
      BOT,
      { kind: 'work', context: '「帮我核对 SQLite 最新版本和 3.44 的兼容性差异」' },
      history,
    )
    expect(cards.get(taskId)!.contextStart).toBe(0)
  })

  test('Given 用户只是要一个答案 When Main 走问答快车道 Then 直接派一个执行者且不建负责人计划', async () => {
    const { agents, cards } = harness()
    const taskId = await agents.startTask(OWNER, BOT, { kind: 'question' }, history)
    const task = cards.get(taskId)!
    expect(task.lane).toBe('ask')
    expect(task.brief).toBe('ready')
    expect(task.steps).toHaveLength(1)
    expect(task.subagents).toHaveLength(1)
  })

  test('Given 任务在跑 When 用户停止 Then 置 stopped 并记一条停止事件', async () => {
    const { agents, cards, events } = harness([taskFixture({ id: 'task_running', status: 'running' })])
    expect(agents.stopTask(OWNER, BOT, 'task_running')).toContain('已停止')
    expect(cards.get('task_running')!.status).toBe('stopped')
    expect(cards.get('task_running')!.closeReason).toBe('user_stop')
    expect(events.get('task_running')!.some((event) => event.kind === 'stopped')).toBe(true)
  })

  test('Given 任务被用户停掉 When Main 再转话过去 Then 明确拒绝而不是悄悄重开', async () => {
    const { agents } = harness([taskFixture({ id: 'task_stopped', status: 'stopped' })])
    await expect(agents.sendToTask(OWNER, BOT, { taskId: 'task_stopped', text: '再加一项' })).rejects.toThrow('不能再接新话')
  })

  test('Given 任务已交付 When Main 读看板 Then 带上交付结果而不只是进度', async () => {
    const { agents } = harness([taskFixture({ id: 'task_done', status: 'done', result: '最新版是 3.49，兼容性差异见文档' })])
    const board = agents.readBoard(OWNER, BOT, 'task_done')
    expect(board).toContain('done')
    expect(board).toContain('3.49')
  })

  test('Given 负责人一轮没跑成 When 唤醒失败 Then 吞掉异常不影响 Main 的返回', async () => {
    const { agents, cards } = harness()
    const taskId = await agents.startTask(OWNER, BOT, { kind: 'work' }, history)
    // 会话打开失败（buildModel 抛错）已在 organizerTurn 内部消化，这里只确认任务照样落盘。
    expect(cards.get(taskId)!.status).toBe('running')
  })
})
