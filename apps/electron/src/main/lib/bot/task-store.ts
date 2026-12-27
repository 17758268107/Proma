/**
 * Bot 任务仓库（Stage D 强行移植 · D4）
 *
 * 官方 `createTaskStore(store, nextId, writer)`：任务落盘 CRUD + 工作集索引 + 写权闸。
 * 每个 Bot 一个 `taskRoot`，任务在 `<root>/<taskId>/{task.json,events.jsonl,board.jsonl}`。
 * `writer`（默认 `canWriteBotTasks`）是账号级独占写租约；不可写时进入只读。
 *
 * 对齐 D3 `InjectedTaskStore`（ready/writable/requireWriter/workingSet/list/get/
 * modelRoute/mutate/forget），并保留官方额外能力（create/save/expire/appendEvent/
 * events/appendBoard/board/entries/list/recoverInterrupted/purgeTasks/onTerminal）。
 *
 * 去云化：官方 `store.taskDirs` 本地不存在 → 用 `store.taskRoot` 就地推导目录；
 * 官方 `parseBotModelRoute`/`writePrivateFileAtomic`/`appendTextFileAtomic` 未落 D1
 * → 在本文件内实现最小等价物（见 TODO）。目录/原子写只碰本地任务目录，无 D5/D6/D7 依赖。
 */

import { randomUUID } from 'node:crypto'
import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { opendir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { TASK_ID_PATTERN, TASK_LIMITS, type BotTask } from '../../../types/bot/task'
import type { ResolvedBotModelRoute } from '../../../types/bot/bot-model-route'
import type { BotStore } from './bot-store'
import {
  EVENT_TEXT_LIMIT,
  INTAKE_STEP,
  MODEL_ROUTE_FILE,
  beginTaskWait,
  consumeTaskWait,
  expireTask,
  isTerminal,
  parseTask,
  prepareTaskSave,
} from './task-core'
import { appendEntry, foldBoard, parseBoard, type BoardEntry, type BoardView } from './bot-board'
import { purgeMatches, type PurgeScope } from './task-cleanup'
import { TaskWorkingSet } from './task-working-set'
import type { InjectedTaskStore } from './main-bot-service'

/** 账号任务根目录（写权租约落在其父目录）。 */
type TaskDirs = { root: string; taskFile: string; eventsFile: string; boardFile: string }

interface IndexEntry {
  set: TaskWorkingSet
  loading?: Promise<void>
}

interface TaskCreateInput {
  goal?: string
  acceptance?: string
  title?: string
  steps?: BotTask['steps']
  routine?: BotTask['routine']
  imageContext?: BotTask['imageContext']
  groupGrant?: BotTask['groupGrant']
  localRelays?: boolean
  mainCursor?: number
  contextStart?: number
  modelRoute?: unknown
}

interface EventInput {
  at: string
  kind: string
  text?: string
  agentId?: string
}

function isRecord(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object'
}

/** 本地 parseBotModelRoute 的最小等价物：非对象→undefined，对象原样透传为路由。 */
function parseModelRoute(value: unknown): ResolvedBotModelRoute | undefined {
  return isRecord(value) ? (value as ResolvedBotModelRoute) : undefined
}

function randomTaskId(): string {
  return `task_${randomUUID().replace(/-/g, '').slice(0, 8)}`
}

/**
 * 私有原子写（0600，同目录 tmp + rename）。官方 `safe-file.writePrivateFileAtomic`
 * 未落 D1，这里就地实现最小版。
 */
function writePrivateFileAtomic(path: string, data: string): void {
  const tmp = `${path}.${randomUUID().replace(/-/g, '')}.tmp`
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const fd = openSync(tmp, 'wx', 0o600)
    try {
      writeFileSync(fd, data, 'utf8')
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, path)
  } catch (error) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* ignore */
    }
    throw error
  }
}

/** 追加一行（单写进程租约下 O_APPEND 足够；官方 appendTextFileAtomic 的最小等价）。 */
function appendTextFileAtomic(path: string, line: string): void {
  appendFileSync(path, line, { encoding: 'utf8', mode: 0o600 })
}

/** 每个 store 一份 root→索引缓存（WeakMap，随 store 生命周期回收）。 */
const indexes = new WeakMap<BotStore, Map<string, IndexEntry>>()

export function createTaskStore(
  store: BotStore,
  nextId: () => string = randomTaskId,
  writer?: (dir: string) => boolean,
) {
  const cache = indexes.get(store) ?? new Map<string, IndexEntry>()
  indexes.set(store, cache)
  const readOnly = new Set<string>()
  const terminals = new Map<string, (task: BotTask) => void>()

  /** 官方 store.taskDirs 本地缺失 → 从 taskRoot + taskId 推导。 */
  const dirsOf = (ownerId: string, botId: string, taskId: string): TaskDirs => {
    const root = join(store.taskRoot(ownerId, botId), taskId)
    return {
      root,
      taskFile: join(root, 'task.json'),
      eventsFile: join(root, 'events.jsonl'),
      boardFile: join(root, 'board.jsonl'),
    }
  }

  function writable(ownerId: string, botId: string): boolean {
    if (!writer) return true
    const root = store.taskRoot(ownerId, botId)
    if (!writer(dirname(root))) {
      readOnly.add(root)
      return false
    }
    if (readOnly.delete(root)) cache.delete(root)
    return true
  }

  function requireWriter(ownerId: string, botId: string): void {
    if (!writable(ownerId, botId)) throw new Error('此账号的 Bot 正由另一个进程使用，当前窗口只读。')
  }

  function onTerminal(owner: string, bot: string, id: string, listener: (task: BotTask) => void): () => void {
    const key = JSON.stringify([owner, bot, id])
    terminals.set(key, listener)
    return () => {
      terminals.delete(key)
    }
  }

  function publish(root: string, task: BotTask): void {
    try {
      cache.get(root)?.set.publish(task)
    } catch (error) {
      cache.delete(root)
      console.warn('[Proma Bot] 任务索引失效，下次访问时重建', task.id, error)
    }
  }

  function regularFile(path: string): boolean {
    const entry = lstatSync(path, { throwIfNoEntry: false })
    if (entry && !entry.isFile()) throw new Error('任务记录不是普通文件。')
    return !!entry
  }

  function readRecord(path: string, botId: string, taskId: string): { task: BotTask; pinned: boolean } | null {
    if (!regularFile(path)) return null
    const raw = JSON.parse(readFileSync(path, 'utf8'))
    const task = parseTask(raw)
    if (task.id !== taskId || task.botId !== botId) throw new Error('任务记录与所在目录不一致。')
    return { task, pinned: (raw as Record<string, unknown>).modelRouteRequired === true }
  }

  function readTaskFile(path: string, botId: string, taskId: string): BotTask | null {
    return readRecord(path, botId, taskId)?.task ?? null
  }

  function writeTaskFile(path: string, task: BotTask, pinned: boolean): void {
    const record = pinned ? { ...task, modelRouteRequired: true } : task
    writePrivateFileAtomic(path, JSON.stringify(record, null, 2) + '\n')
  }

  function writableDirs(ownerId: string, botId: string, taskId: string): TaskDirs {
    store.get(ownerId, botId)
    requireWriter(ownerId, botId)
    return dirsOf(ownerId, botId, taskId)
  }

  function loadOne(set: TaskWorkingSet, root: string, botId: string, id: string): void {
    try {
      const dir = join(root, id)
      if (!lstatSync(dir).isDirectory()) return
      const task = readTaskFile(join(dir, 'task.json'), botId, id)
      if (task) set.publish(task)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code && code !== 'ENOENT') throw error
    }
  }

  async function ready(ownerId: string, botId: string): Promise<void> {
    const root = store.taskRoot(ownerId, botId)
    if (writer && (!cache.has(root) || readOnly.has(root))) writable(ownerId, botId)
    const existing = cache.get(root)
    if (existing) return existing.loading
    const index: IndexEntry = { set: new TaskWorkingSet() }
    cache.set(root, index)
    if (!existsSync(root)) return
    index.loading = (async () => {
      const entries = await opendir(root)
      let count = 0
      for await (const entry of entries) {
        if (!entry.isDirectory() || !TASK_ID_PATTERN.test(entry.name)) continue
        if (store.taskRoot(ownerId, botId) !== root || cache.get(root) !== index) throw new Error('任务目录已变更。')
        loadOne(index.set, root, botId, entry.name)
        if (++count % 32 === 0) await new Promise<void>((resolve) => setImmediate(resolve))
      }
    })()
    try {
      await index.loading
    } catch (error) {
      if (cache.get(root) === index) cache.delete(root)
      throw error
    } finally {
      delete index.loading
    }
  }

  function workingSet(ownerId: string, botId: string): TaskWorkingSet {
    const root = store.taskRoot(ownerId, botId)
    const existing = cache.get(root)
    if (existing?.loading) throw new Error('任务索引正在加载，请稍后重试。')
    if (existing) return existing.set
    const set = new TaskWorkingSet()
    if (existsSync(root)) {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (entry.isDirectory() && TASK_ID_PATTERN.test(entry.name)) loadOne(set, root, botId, entry.name)
      }
    }
    cache.set(root, { set })
    return set
  }

  function mutate(ownerId: string, botId: string, id: string, reduce: (task: BotTask) => BotTask): BotTask {
    const dirs = writableDirs(ownerId, botId, id)
    const record = readRecord(dirs.taskFile, botId, id)
    if (!record) throw new Error('找不到这个任务，它可能已被删除。')
    const previous = record.task
    const origin = JSON.stringify(previous.routine)
    const next = reduce(previous)
    if (JSON.stringify(next.routine) !== origin) throw new Error('不能改变任务的例行来源。')
    if (next === previous) return previous
    if (next.id !== id || next.botId !== botId) throw new Error('任务记录与所在目录不一致。')
    const saved = parseTask({ ...prepareTaskSave(previous, next), revision: previous.revision + 1 })
    writeTaskFile(dirs.taskFile, saved, record.pinned)
    publish(dirname(dirs.root), saved)
    if (saved.routine && isTerminal(saved.status)) terminals.get(JSON.stringify([ownerId, botId, id]))?.(saved)
    return saved
  }

  function resolveWait(ownerId: string, botId: string, taskId: string, requestId: string, reply: unknown, now: number): BotTask {
    try {
      const next = mutate(ownerId, botId, taskId, (task) => {
        const expired = expireTask(task, now)
        return expired !== task ? expired : consumeTaskWait(task, requestId, reply, now)
      })
      if (next.archivedAt) throw new Error('请求已过期，可重新发起任务。')
      return next
    } catch (error) {
      if (error instanceof Error && error.message.includes('找不到这个任务')) throw new Error('请求已失效。')
      throw error
    }
  }

  function cleanUnpublished(dir: string, bot: string, plan: string, sweep: (dir: string, id: string, card?: string) => void): void {
    if (!lstatSync(dir).isDirectory()) return
    const cards = readdirSync(dir).filter((file) => file === 'task.json' || /^\.task\.json\.proma-[a-f0-9]{24}\.tmp$/.test(file))
    if (cards.length !== 1) return
    const card = cards[0]!
    const file = join(dir, card)
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.nlink !== 1) return
    const raw = readFileSync(file, 'utf8')
    if (!raw.includes(plan)) return
    let task: BotTask
    try {
      task = parseTask(JSON.parse(raw))
    } catch {
      renameSync(dir, join(dirname(dir), `.quarantine-new-task-${randomUUID()}`))
      return
    }
    if (task.botId === bot && task.routine?.planId === plan) sweep(dir, task.id, card)
  }

  function eventsOf(ownerId: string, botId: string, taskId: string): Array<Record<string, unknown>> {
    const dirs = dirsOf(ownerId, botId, taskId)
    if (!regularFile(dirs.eventsFile)) return []
    return readFileSync(dirs.eventsFile, 'utf8')
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as Record<string, unknown>)
  }

  function boardOf(ownerId: string, botId: string, taskId: string): BoardView {
    const dirs = dirsOf(ownerId, botId, taskId)
    if (!regularFile(dirs.boardFile)) return foldBoard([])
    return foldBoard(parseBoard(readFileSync(dirs.boardFile, 'utf8')))
  }

  return {
    workingSet,
    ready,
    writable,
    requireWriter,
    mutate,

    onTerminal,

    /** ID 只作候选；每批同步重读原卡、核验归属并处理外部引用后才原子移出可调度空间。 */
    purgeTasks(
      owner: string,
      bot: string,
      ids: Iterable<string>,
      scope: PurgeScope & { report: { removed: string[]; skipped: Array<{ taskId: string; reason: string }> } },
      check: () => void,
      prepare: (cards: BotTask[], resuming: boolean) => Set<string>,
    ): Promise<void> | undefined {
      store.get(owner, bot)
      requireWriter(owner, bot)
      if ('plan' in scope && !/^[0-9a-f-]{36}$/.test(scope.plan)) throw new Error('计划标识无效。')
      const root = store.taskRoot(owner, bot)
      if (!lstatSync(root, { throwIfNoEntry: false })) return undefined
      const prefix = `.purge-${'plan' in scope ? scope.plan : 'archived'}-`
      const sweep = (dir: string, id: string, card = 'task.json', resuming = false): void => {
        if (!lstatSync(dir).isDirectory()) throw new Error('任务清理目录无效。')
        const names = readdirSync(dir)
        if (names.length) {
          const file = join(dir, card)
          if (lstatSync(file).nlink !== 1) throw new Error('任务卡包含共享链接。')
          const task = readTaskFile(file, bot, id)
          if (!task || !purgeMatches(task, scope)) {
            if ('before' in scope) return
            throw new Error('任务归属已变更。')
          }
          if (resuming && 'before' in scope && !prepare([task], true).has(id)) return
          for (const name of names) if (name !== card) rmSync(join(dir, name), { recursive: true })
          unlinkSync(file)
        }
        rmdirSync(dir)
        if ('before' in scope) scope.report.removed.push(id)
      }
      for (const name of readdirSync(root)) {
        if ('plan' in scope && name.startsWith('.purge-archived-')) {
          const id = name.slice('.purge-archived-'.length)
          const dir = join(root, name)
          if (!TASK_ID_PATTERN.test(id) || !lstatSync(dir).isDirectory()) continue
          const task = readTaskFile(join(dir, 'task.json'), bot, id)
          if (task?.routine?.planId === scope.plan) sweep(dir, id)
        }
        if (name.startsWith(prefix) && TASK_ID_PATTERN.test(name.slice(prefix.length))) {
          sweep(join(root, name), name.slice(prefix.length), 'task.json', true)
        }
        if ('plan' in scope && /^\.new-task-\d+-[a-zA-Z0-9]{6}$/.test(name)) cleanUnpublished(join(root, name), bot, scope.plan, sweep)
      }
      const targets = [...ids]
      const batch = (start: number): Promise<void> | undefined => {
        check()
        store.get(owner, bot)
        requireWriter(owner, bot)
        if (store.taskRoot(owner, bot) !== root) throw new Error('任务目录已变更。')
        const cards: BotTask[] = []
        for (const id of targets.slice(start, start + 16)) {
          try {
            const { taskFile } = dirsOf(owner, bot, id)
            if (lstatSync(taskFile).nlink !== 1) throw new Error('任务卡包含共享链接。')
            const task = readTaskFile(taskFile, bot, id)
            if (task && purgeMatches(task, scope)) cards.push(task)
            else if ('plan' in scope) throw new Error('任务归属已变更。')
            else scope.report.skipped.push({ taskId: id, reason: 'changed' })
          } catch (error) {
            if ('plan' in scope) throw error
            scope.report.skipped.push({ taskId: id, reason: 'invalid-card' })
          }
        }
        const selected = prepare(cards, false)
        for (const task of cards) {
          if (!selected.has(task.id)) continue
          const dirs = dirsOf(owner, bot, task.id)
          const dest = join(root, prefix + task.id)
          if (lstatSync(dest, { throwIfNoEntry: false })) throw new Error('上次任务清理尚未完成。')
          renameSync(dirs.root, dest)
          cache.get(root)?.set.forget(task.id)
          terminals.delete(JSON.stringify([owner, bot, task.id]))
          sweep(dest, task.id)
        }
        if (start + 16 < targets.length) return new Promise<void>((resolve) => setImmediate(resolve)).then(() => batch(start + 16) ?? undefined)
        return undefined
      }
      return batch(0)
    },

    clearIndexes(): void {
      cache.clear()
      readOnly.clear()
    },

    forget(ownerId: string, botId: string): void {
      cache.delete(store.taskRoot(ownerId, botId))
    },

    expire(ownerId: string, botId: string, id: string, now: number): BotTask {
      return mutate(ownerId, botId, id, (task) => expireTask(task, now))
    },

    /** 新任务先落盘 queued 状态，再交给运行时，避免"内存里有、磁盘上没有"。 */
    create(ownerId: string, botId: string, input: TaskCreateInput, at = Date.now()): BotTask {
      store.get(ownerId, botId)
      requireWriter(ownerId, botId)
      const modelRoute = input.modelRoute === undefined ? undefined : parseModelRoute(input.modelRoute)
      const now = new Date(at).toISOString()
      const goal = input.goal?.trim() ?? ''
      const acceptance = input.acceptance?.trim() ?? ''
      const brief = goal ? 'ready' : 'pending'
      const steps = input.steps ?? [{ ...INTAKE_STEP, ...(brief === 'ready' ? { title: goal.slice(0, 200) } : {}) }]
      const task = parseTask({
        id: nextId(),
        botId,
        goal,
        acceptance,
        brief,
        ...(input.routine ? { routine: input.routine } : {}),
        ...(input.title?.trim() ? { title: input.title.trim() } : {}),
        ...(input.imageContext ? { imageContext: input.imageContext } : {}),
        ...(input.groupGrant ? { groupGrant: input.groupGrant } : {}),
        ...(input.localRelays ? { localRelays: true } : {}),
        ...(input.mainCursor === undefined ? {} : { mainCursor: input.mainCursor }),
        ...(input.contextStart === undefined ? {} : { contextStart: input.contextStart }),
        status: 'queued',
        createdAt: now,
        updatedAt: now,
        revision: 1,
        lastMeaningfulAt: now,
        steps,
        subagents: [],
        interventions: 0,
        interventionLimit: TASK_LIMITS.interventions,
      })
      const root = store.taskRoot(ownerId, botId)
      mkdirSync(root, { recursive: true, mode: 0o700 })
      for (let attempt = 0; attempt < 32; attempt++) {
        if (attempt) task.id = nextId()
        const dirs = dirsOf(ownerId, botId, task.id)
        if (existsSync(dirs.root)) continue
        const staging = mkdtempSync(join(root, `.new-task-${process.pid}-`))
        try {
          writePrivateFileAtomic(join(staging, 'task.json'), JSON.stringify(task, null, 2) + '\n')
          if (modelRoute !== undefined) writePrivateFileAtomic(join(staging, MODEL_ROUTE_FILE), JSON.stringify(modelRoute) + '\n')
          renameSync(staging, dirs.root)
          publish(root, task)
          return task
        } catch (error) {
          rmSync(staging, { recursive: true, force: true })
          const code = (error as NodeJS.ErrnoException).code
          if (['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(code ?? '') && existsSync(dirs.root)) continue
          throw error
        }
      }
      throw new Error('任务 ID 分配失败，请重试。')
    },

    get(ownerId: string, botId: string, taskId: string): BotTask {
      const dirs = dirsOf(ownerId, botId, taskId)
      const task = readTaskFile(dirs.taskFile, botId, taskId)
      if (!task) throw new Error('找不到这个任务，它可能已被删除。')
      return task
    },

    /** 只有创建时未绑定模型的任务可使用默认模型；快照损坏时不能改用其他渠道。 */
    modelRoute(ownerId: string, botId: string, taskId: string): ResolvedBotModelRoute | undefined {
      const dirs = dirsOf(ownerId, botId, taskId)
      const record = readRecord(dirs.taskFile, botId, taskId)
      if (!record) throw new Error('找不到这个任务，它可能已被删除。')
      const path = join(dirs.root, MODEL_ROUTE_FILE)
      try {
        if (!regularFile(path) && !record.pinned) return undefined
        return parseModelRoute(JSON.parse(readFileSync(path, 'utf8')))
      } catch {
        throw new Error('任务的模型配置损坏或无法读取，请检查本机文件或重新创建任务。')
      }
    },

    /** 写回整个任务；调用方已通过 moveTask 校验过状态转换。 */
    save(ownerId: string, task: BotTask): BotTask {
      return mutate(ownerId, task.botId, task.id, (previous) => {
        if (task.revision !== previous.revision) throw new Error('任务已更新，请重新读取后重试。')
        return task
      })
    },

    requestIntervention(ownerId: string, botId: string, taskId: string, reason: string, now = Date.now()): BotTask {
      return mutate(ownerId, botId, taskId, (task) => {
        if (task.interventions < task.interventionLimit) throw new Error('仍有介入额度，无需申请。')
        return beginTaskWait(task, { id: randomUUID(), kind: 'intervention', waitingSince: new Date(now).toISOString(), question: reason })
      })
    },

    resolveIntervention(ownerId: string, botId: string, taskId: string, requestId: string, allow: boolean, now = Date.now()): BotTask {
      return resolveWait(ownerId, botId, taskId, requestId, allow, now)
    },

    answerDecision(ownerId: string, botId: string, taskId: string, requestId: string, answer: unknown, now = Date.now()): BotTask {
      return resolveWait(ownerId, botId, taskId, requestId, answer, now)
    },

    appendEvent(ownerId: string, botId: string, taskId: string, event: EventInput): void {
      const dirs = writableDirs(ownerId, botId, taskId)
      const text = typeof event.text === 'string' ? event.text.trim().slice(0, EVENT_TEXT_LIMIT) : ''
      const record = { at: iso(event.at), kind: event.kind, text, ...(event.agentId ? { agentId: event.agentId } : {}) }
      if (!regularFile(dirs.taskFile)) throw new Error('任务已删除。')
      regularFile(dirs.eventsFile)
      appendTextFileAtomic(dirs.eventsFile, JSON.stringify(record) + '\n')
    },

    events: eventsOf,

    /** 最新一条事件时间；Pacer 用它判断"多久没有新动静"。 */
    lastEventAt(ownerId: string, botId: string, taskId: string): string | undefined {
      return eventsOf(ownerId, botId, taskId).at(-1)?.at as string | undefined
    },

    appendBoard(ownerId: string, botId: string, taskId: string, entry: BoardEntry): BoardView {
      const dirs = writableDirs(ownerId, botId, taskId)
      if (!regularFile(dirs.taskFile)) throw new Error('任务已删除。')
      regularFile(dirs.boardFile)
      appendTextFileAtomic(dirs.boardFile, appendEntry(entry))
      return boardOf(ownerId, botId, taskId)
    },

    /** 调试面板要看到原始追加顺序，而不只是折叠后的视图。 */
    entries(ownerId: string, botId: string, taskId: string): BoardEntry[] {
      const dirs = dirsOf(ownerId, botId, taskId)
      if (!regularFile(dirs.boardFile)) return []
      return parseBoard(readFileSync(dirs.boardFile, 'utf8'))
    },

    board(ownerId: string, botId: string, taskId: string): BoardView {
      return boardOf(ownerId, botId, taskId)
    },

    /** 列出某个 Bot 的任务（新的在前）。单个任务损坏不影响其他任务。 */
    list(ownerId: string, botId: string, requireReadable = false, routineId?: string, unreadable?: (name: string) => void): BotTask[] {
      const root = store.taskRoot(ownerId, botId)
      if (!lstatSync(root, { throwIfNoEntry: false })) return []
      const tasks: BotTask[] = []
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!TASK_ID_PATTERN.test(entry.name)) continue
        if (!entry.isDirectory()) {
          unreadable?.(entry.name)
          if (requireReadable) throw new Error('无法确认任务目录，请检查本机文件后重试。')
          continue
        }
        try {
          const file = join(root, entry.name, 'task.json')
          if (routineId && lstatSync(file).nlink !== 1) throw new Error('任务卡包含共享链接。')
          const task = readTaskFile(file, botId, entry.name)
          if (task) {
            if (routineId === undefined || task.routine?.planId === routineId) tasks.push(task)
          } else if (requireReadable) {
            throw new Error('任务卡不存在。')
          } else {
            unreadable?.(entry.name)
          }
        } catch (cause) {
          unreadable?.(entry.name)
          if (requireReadable) throw new Error('无法确认任务状态，请检查本机文件后重试。', { cause })
        }
      }
      return tasks.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    },

    /** 只接管上次正在执行的角色；等待不是执行，已存在的中断不自动重跑。 */
    recoverInterrupted(ownerId: string, botId: string, now = Date.now(), stillRunning?: (task: BotTask) => boolean): BotTask[] {
      const changed: BotTask[] = []
      const set = workingSet(ownerId, botId)
      for (const id of new Set([...set.recoverIds, ...set.due(now).filter((x) => set.needsRecoveryCheck(x))])) {
        let recovering = set.recoverIds.has(id)
        const next = mutate(ownerId, botId, id, (task) => {
          if (stillRunning?.(task)) {
            recovering = false
            return task
          }
          const expired = expireTask(task, now)
          if (expired !== task || task.archivedAt) return expired
          const active = task.status === 'running' || task.status === 'queued'
          if (!active && !task.subagents.some((agent) => agent.status === 'running')) return task
          const subagents = task.subagents.map((agent) =>
            agent.status === 'running' ? { ...agent, status: 'interrupted' as const, endedAt: new Date(now).toISOString() } : agent,
          )
          const interrupted = { ...task, subagents, ...(active && !task.pendingWake ? { status: 'interrupted' as const } : {}) }
          return expireTask(interrupted, now)
        })
        if (!recovering || next.archivedAt) continue
        const resume = next.status === 'interrupted'
        const lostAnswer =
          isTerminal(next.status) &&
          next.subagents.some((agent) => agent.status === 'interrupted' && next.inquiries?.some((inq) => inq.id === agent.inquiryId))
        if (next.pendingWake || resume || lostAnswer || (next.routine && !isTerminal(next.status))) changed.push(next)
      }
      return changed
    },
  }
}

function iso(at: string): string {
  if (Number.isNaN(Date.parse(at))) throw new Error('事件时间无效。')
  return at
}

/**
 * 编译期断言（纯类型，无运行时开销）：工厂返回值可赋值给 D3 `InjectedTaskStore`，
 * 保证后续装配 `options.tasks = createTaskStore(store)` 直接通过。
 */
type _StoreAssignable = ReturnType<typeof createTaskStore> extends InjectedTaskStore ? true : never
const _storeAssignable: _StoreAssignable = true
void _storeAssignable
