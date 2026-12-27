/**
 * 本地 Bot 档案仓库（Stage D 强行移植 · D3 main-bot-service）
 *
 * 官方 main-bot-service 的第一个参数 `store` 是 `createPromaBotStore(root, auth, nextId)`
 * （slice `src__main__lib__proma-bot-store.ts.slice.js`）——一个绑定云登录账号、
 * 读写 `<accountRoot>/bots/catalog.json` 并派生各 Bot 目录的档案仓库。
 *
 * 本地开源版是**单用户**（ownerId 恒 `LOCAL_BOT_OWNER`），没有云账号、没有账号切换，
 * 因此这里用 config-paths 的本地 Bot 目录（`~/.proma/bots/<ownerId>/catalog.json` +
 * `~/.proma/bots/<ownerId>/<botId>/{sessions,work,agent,library,tasks}/`）重建一个
 * 同接口的 `BotStore`，只保留 main-bot-service 需要的能力面：
 * get / list / create / updateProfile / updateIdentity / remove / ensureDefault /
 * taskBots / dirs / taskRoot / libraryRootFor / preview / assertHistory /
 * needsIntroduction / claimIntroduction / setIntroFailure / introFailure / isRemovalInFlight。
 *
 * 与官方的差异都是刻意去云化：
 * - `accountRoot()` → 固定 `LOCAL_BOT_OWNER`，`assertAccount` 的登录校验整段删除；
 * - catalog 落盘用本地 `safe-file.ts` 的 `writeJsonFileAtomic` / `readJsonFileSafe`；
 * - 档案字段对齐 `types/bot/proma-bot.ts` 的 `PromaBot`；
 * - 目录用 config-paths 的 bot-first 布局（owner→bot 分目录，而非官方 kind-first）。
 */

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  getBotDir,
  getBotLibraryRoot,
  getBotTasksRoot,
  getBotsCatalogPath,
} from '../config-paths'
import { readJsonFileSafe, writeJsonFileAtomic } from '../safe-file'
import { TASK_ID_PATTERN } from '../../../types/bot/task'
import { LOCAL_BOT_OWNER } from './bot-quota'
import {
  BOT_COLORS,
  BOT_ID_PATTERN,
  DEFAULT_BOT_SHAPE,
  type BotColor,
  type BotIdentity,
  type BotProfile,
  type BotShape,
  type BotCatalogFile,
  type PromaBot,
} from '../../../types/bot/proma-bot'

/** 自我介绍失败类别（对齐 main-bot-service slice 的 `introErrors` 键）。 */
export type BotIntroFailure = 'quota' | 'plan' | 'failed'

/** store.create 的档案输入（IPC 新建 + peer create_bot 共用；字段宽松）。 */
export interface BotCreateInput {
  name: string
  description?: string
  instructions?: string
  color?: BotColor
  shape?: BotShape
}

/** store.create 的附加装配（peer create_bot 传 `{ profile, greetOnOpen }`）。 */
export interface BotCreateSetup {
  profile?: Partial<BotProfile>
  greetOnOpen?: boolean
}

/** store.remove 的可选钩子（对齐 slice `remove(owner, botId, { assertCurrent, beforeForget })`）。 */
export interface BotRemoveOptions {
  assertCurrent?: () => void
  beforeForget?: () => Promise<void> | void
}

/**
 * 任务角色目录（官方 `taskDirsOf` 里的 `session3(...)`）。
 * 负责人 / 巡检 / 每个执行者各有一套 sessions+work+agent，互不串上下文。
 */
export interface TaskRoleDirs {
  sessionDir: string
  workDir: string
  agentDir: string
  /** 懒创建并返回角色根目录；Pi 会话据此定位 cwd。 */
  taskRoleRoot: () => string
}

/** 单个任务的落盘文件与角色目录（官方 `taskDirsOf` 的返回）。 */
export interface BotTaskDirs {
  root: string
  taskFile: string
  eventsFile: string
  boardFile: string
  /** 负责人（Organizer）会话目录。 */
  readonly organizer: TaskRoleDirs
  /** 巡检/监督者（Pacer / Supervisor）会话目录。 */
  readonly pacer: TaskRoleDirs
  /** 某个执行者（Subagent）会话目录。 */
  sub(agentId: string): TaskRoleDirs
}

/**
 * main-bot-service 消费的 Bot 档案仓库接口。
 * `isRemovalInFlight` 是**稳定引用**（service 里 `const isDeleting = store.isRemovalInFlight`），
 * 因此它必须是箭头函数属性而非原型方法。
 */
export interface BotStore {
  isRemovalInFlight: (ownerId: string, botId: string) => boolean
  get(ownerId: string, botId: string): PromaBot
  list(ownerId: string): PromaBot[]
  ensureDefault(ownerId: string): PromaBot[]
  /** 保存列表拖拽顺序（官方 store.setOrder：去重、只留未软删的 Bot、上限 200）。 */
  setOrder(ownerId: string, ids: string[]): void
  /** 同步 Bot 档案上的本地模型路由（本地扩展；官方把选择只放 selection.json）。 */
  setModelRoute(ownerId: string, botId: string, route: { channelId: string; modelId: string }): PromaBot
  create(ownerId: string, input: BotCreateInput, initialize?: (agentDir: string) => void, setup?: BotCreateSetup): PromaBot
  updateProfile(ownerId: string, botId: string, profile: Partial<BotProfile>): PromaBot
  updateIdentity(ownerId: string, botId: string, identity: BotIdentity): PromaBot
  remove(ownerId: string, botId: string, options?: BotRemoveOptions): Promise<void>
  /** 只保留任务目录可用的 Bot（去掉 pendingRemoval / 删除中；touch 任务根目录）。 */
  taskBots(ownerId: string, bots?: PromaBot[]): PromaBot[]
  dirs(ownerId: string, botId: string): {
    root: string
    sessionDir: string
    workDir: string
    agentDir: string
    libraryRoot: string
    taskRoot: string
  }
  taskRoot(ownerId: string, botId: string): string
  /** 任务落盘 + 负责人/巡检/执行者会话目录（官方 `taskDirs`）。 */
  taskDirs(ownerId: string, botId: string, taskId: string): BotTaskDirs
  libraryRootFor(botId: string): string
  preview(ownerId: string, botId: string, next?: string): string | undefined
  assertHistory(ownerId: string, botId: string): void
  needsIntroduction(ownerId: string, botId: string): boolean
  claimIntroduction(ownerId: string, botId: string): boolean
  setIntroFailure(ownerId: string, botId: string, reason: BotIntroFailure | undefined): void
  introFailure(ownerId: string, botId: string): BotIntroFailure | undefined
}

const DEFAULT_BOT_NAME = 'Proma Bot'

function newBotId(): string {
  return `bot_${randomUUID().replace(/-/g, '').slice(0, 8)}`
}

function checkBotId(botId: string): string {
  if (typeof botId !== 'string' || !BOT_ID_PATTERN.test(botId)) throw new Error('Bot ID 无效。')
  return botId
}

/** 执行者目录名闸（官方 `checkAgentId`）。 */
const AGENT_ID_PATTERN = /^sub_[0-9a-f]{8}$/

function checkTaskId(taskId: string): string {
  if (typeof taskId !== 'string' || !TASK_ID_PATTERN.test(taskId)) throw new Error('任务 ID 无效。')
  return taskId
}

function checkAgentId(agentId: string): string {
  if (typeof agentId !== 'string' || !AGENT_ID_PATTERN.test(agentId)) throw new Error('执行者 ID 无效。')
  return agentId
}

/** 建目录并返回路径（官方 store 的 `directory()`）；任务目录是私有数据，权限 0700。 */
function directory(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  return path
}

function normalizeColor(color: BotColor | undefined, index: number): BotColor {
  // 越界/缺失时按序回落到内置配色，保持 create/ensureDefault 不因颜色崩掉。
  if (color && (BOT_COLORS as readonly string[]).includes(color)) return color
  return BOT_COLORS[index % BOT_COLORS.length] ?? 'amber'
}

function clone(bot: PromaBot): PromaBot {
  return { ...bot }
}

/**
 * 创建一个本地 BotStore。
 *
 * @param owner 本地固定 'local'；参数位保留以便未来多租户接线，逻辑上始终按单 owner 处理。
 */
export function createBotStore(owner: string = LOCAL_BOT_OWNER): BotStore {
  const removing = new Set<string>()
  const isRemovalInFlight = (ownerId: string, botId: string) => removing.has(`${ownerId}:${botId}`)

  function readCatalog(ownerId: string): BotCatalogFile {
    const data = readJsonFileSafe<Partial<BotCatalogFile>>(getBotsCatalogPath(ownerId))
    if (data && Array.isArray(data.bots)) {
      return {
        schemaVersion: typeof data.schemaVersion === 'number' ? data.schemaVersion : 1,
        ownerId: ownerId,
        defaultBotInitialized: data.defaultBotInitialized === true,
        bots: data.bots.filter((bot): bot is PromaBot => !!bot && typeof bot.id === 'string'),
        order: Array.isArray(data.order) ? data.order.filter((id): id is string => typeof id === 'string') : undefined,
      }
    }
    return { schemaVersion: 1, ownerId, defaultBotInitialized: false, bots: [] }
  }

  function writeCatalog(ownerId: string, catalog: BotCatalogFile): void {
    writeJsonFileAtomic(getBotsCatalogPath(ownerId), catalog as unknown as object, true)
  }

  function findBot(catalog: BotCatalogFile, botId: string): PromaBot {
    const bot = catalog.bots.find((item) => item.id === botId)
    if (!bot) throw new Error('Bot 不存在。')
    return bot
  }

  function get(ownerId: string, botId: string): PromaBot {
    checkBotId(botId)
    return clone(findBot(readCatalog(ownerId), botId))
  }

  function list(ownerId: string): PromaBot[] {
    return readCatalog(ownerId).bots.map(clone)
  }

  function sessionDirOf(ownerId: string, botId: string): string {
    return getBotDir(ownerId, checkBotId(botId)).sessionDir
  }

  function introPathOf(ownerId: string, botId: string): string {
    return join(sessionDirOf(ownerId, botId), '.intro')
  }

  /** 档案是否"身份完整"（描述 + 指令都有）——官方 isProfileComplete 的本地近似。 */
  function isProfileComplete(bot: PromaBot): boolean {
    return !!(bot.description?.trim() && bot.instructions?.trim())
  }

  /**
   * 待自我介绍判定（slice pendingIntro）：
   * 档案已完整且没有 greetOnOpen → 不需要介绍；会话目录里已有 .intro 或 .jsonl → 已介绍过。
   */
  function pendingIntro(ownerId: string, botId: string): string | undefined {
    const bot = findBot(readCatalog(ownerId), checkBotId(botId))
    if (isProfileComplete(bot) && !bot.greetOnOpen) return undefined
    const dir = sessionDirOf(ownerId, botId)
    if (existsSync(dir)) {
      const names = readdirSync(dir)
      if (names.includes('.intro') || names.some((name) => name.endsWith('.jsonl'))) return undefined
    }
    return dir
  }

  const store: BotStore = {
    isRemovalInFlight,

    get,

    list,

    ensureDefault(ownerId: string): PromaBot[] {
      const catalog = readCatalog(ownerId)
      if (!catalog.defaultBotInitialized && catalog.bots.length === 0) {
        catalog.bots.push({
          id: newBotId(),
          name: DEFAULT_BOT_NAME,
          color: 'amber',
          shape: DEFAULT_BOT_SHAPE,
          createdAt: new Date().toISOString(),
        })
        catalog.defaultBotInitialized = true
        writeCatalog(ownerId, catalog)
      }
      return catalog.bots.map(clone)
    },

    /**
     * 保存拖拽顺序（官方 setOrder L20646 + ownedOrder L20572）：
     * 去重、丢掉 pendingRemoval / 目录里不存在的 id，最多留 200 条。
     */
    setOrder(ownerId: string, ids: string[]): void {
      const catalog = readCatalog(ownerId)
      const available = new Set(catalog.bots.filter((bot) => !bot.pendingRemoval).map((bot) => bot.id))
      catalog.order = [...new Set(ids)].filter((id) => available.has(id)).slice(0, 200)
      writeCatalog(ownerId, catalog)
    },

    /** 本地扩展：把模型选择同步到档案的 modelRoute，让 resolveBotModelRoute 下一步对话就生效。 */
    setModelRoute(ownerId: string, botId: string, route: { channelId: string; modelId: string }): PromaBot {
      const catalog = readCatalog(ownerId)
      const bot = findBot(catalog, checkBotId(botId))
      bot.modelRoute = { channelId: route.channelId, modelId: route.modelId }
      writeCatalog(ownerId, catalog)
      return clone(bot)
    },

    create(ownerId: string, input: BotCreateInput, initialize?: (agentDir: string) => void, setup?: BotCreateSetup): PromaBot {
      const name = typeof input.name === 'string' ? input.name.trim() : ''
      if (!name) throw new Error('Bot 名称不能为空。')
      const catalog = readCatalog(ownerId)
      const bot: PromaBot = {
        id: newBotId(),
        name: name.slice(0, 80),
        color: normalizeColor(input.color, catalog.bots.length),
        shape: input.shape ?? DEFAULT_BOT_SHAPE,
        createdAt: new Date().toISOString(),
        ...(input.description ? { description: input.description } : {}),
        ...(input.instructions ? { instructions: input.instructions } : {}),
        ...(setup?.profile?.description ? { description: setup.profile.description } : {}),
        ...(setup?.profile?.instructions ? { instructions: setup.profile.instructions } : {}),
        ...(setup?.greetOnOpen ? { greetOnOpen: true } : {}),
      }
      if (initialize) initialize(getBotDir(ownerId, bot.id).agentDir)
      catalog.bots.push(bot)
      writeCatalog(ownerId, catalog)
      return clone(bot)
    },

    updateProfile(ownerId: string, botId: string, profile: Partial<BotProfile>): PromaBot {
      checkBotId(botId)
      const catalog = readCatalog(ownerId)
      const bot = findBot(catalog, botId)
      if (profile.description !== undefined) bot.description = profile.description
      if (profile.instructions !== undefined) bot.instructions = profile.instructions
      writeCatalog(ownerId, catalog)
      return clone(bot)
    },

    updateIdentity(ownerId: string, botId: string, identity: BotIdentity): PromaBot {
      checkBotId(botId)
      const catalog = readCatalog(ownerId)
      const bot = findBot(catalog, botId)
      if (identity.name !== undefined) {
        const name = identity.name.trim()
        if (!name) throw new Error('Bot 名称不能为空。')
        bot.name = name.slice(0, 80)
      }
      if (identity.color !== undefined) bot.color = identity.color
      if (identity.shape !== undefined) bot.shape = identity.shape
      writeCatalog(ownerId, catalog)
      return clone(bot)
    },

    async remove(ownerId: string, botId: string, options: BotRemoveOptions = {}): Promise<void> {
      const id = checkBotId(botId)
      const key = `${ownerId}:${id}`
      if (removing.has(key)) throw new Error('这个 Bot 正在删除，请稍候。')
      removing.add(key)
      try {
        options.assertCurrent?.()
        // 先打软删除标记，再清目录，最后删档案（中途失败可重试，不留孤儿目录）。
        const marking = readCatalog(ownerId)
        findBot(marking, id).pendingRemoval = true
        writeCatalog(ownerId, marking)

        const dirs = getBotDir(ownerId, id)
        for (const dir of [dirs.sessionDir, dirs.workDir, dirs.agentDir, dirs.libraryRoot, dirs.taskRoot]) {
          options.assertCurrent?.()
          rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
        }
        options.assertCurrent?.()
        await options.beforeForget?.()
        options.assertCurrent?.()

        const final = readCatalog(ownerId)
        const before = final.bots.length
        final.bots = final.bots.filter((bot) => bot.id !== id)
        if (final.bots.length === before) throw new Error('Bot 不存在。')
        if (final.order) final.order = final.order.filter((botRef) => botRef !== id)
        writeCatalog(ownerId, final)
      } finally {
        removing.delete(key)
      }
    },

    taskBots(ownerId: string, bots?: PromaBot[]): PromaBot[] {
      const target = bots ?? list(ownerId)
      const ready: PromaBot[] = []
      for (const bot of target) {
        if (bot.pendingRemoval || isRemovalInFlight(ownerId, bot.id)) continue
        try {
          getBotTasksRoot(ownerId, checkBotId(bot.id))
          ready.push(bot)
        } catch (error) {
          console.warn('[Proma Bot] 无法访问任务目录', bot.id, error)
        }
      }
      return ready
    },

    dirs(ownerId: string, botId: string) {
      const id = checkBotId(botId)
      findBot(readCatalog(ownerId), id)
      return getBotDir(ownerId, id)
    },

    taskRoot(ownerId: string, botId: string): string {
      return getBotTasksRoot(ownerId, checkBotId(botId))
    },

    taskDirs(ownerId: string, botId: string, taskId: string): BotTaskDirs {
      const currentRoot = (): string => directory(join(getBotTasksRoot(ownerId, checkBotId(botId)), checkTaskId(taskId)))
      /** 官方 session3：角色目录下固定 sessions / work / agent 三块，取用时才建。 */
      const roleDirs = (...parts: string[]): TaskRoleDirs => {
        const taskRoleRoot = (): string => {
          const role = parts.reduce((parent, part) => directory(join(parent, part)), currentRoot())
          for (const child of ['sessions', 'work', 'agent']) directory(join(role, child))
          return role
        }
        const role = taskRoleRoot()
        return { sessionDir: join(role, 'sessions'), workDir: join(role, 'work'), agentDir: join(role, 'agent'), taskRoleRoot }
      }
      const root = currentRoot()
      return {
        root,
        taskFile: join(root, 'task.json'),
        eventsFile: join(root, 'events.jsonl'),
        boardFile: join(root, 'board.jsonl'),
        get organizer() {
          return roleDirs('organizer')
        },
        get pacer() {
          return roleDirs('pacer')
        },
        sub: (agentId: string) => roleDirs('sub', checkAgentId(agentId)),
      }
    },

    libraryRootFor(botId: string): string {
      const id = checkBotId(botId)
      findBot(readCatalog(LOCAL_BOT_OWNER), id)
      return getBotLibraryRoot(LOCAL_BOT_OWNER, id)
    },

    preview(ownerId: string, botId: string, next?: string): string | undefined {
      const path = join(sessionDirOf(ownerId, botId), 'preview.json')
      try {
        const previous = readJsonFileSafe<{ text?: string }>(path)?.text
        const prev = typeof previous === 'string' ? previous.slice(0, 160) : undefined
        if (next !== undefined && next !== prev) {
          mkdirSync(join(path, '..'), { recursive: true })
          writeJsonFileAtomic(path, { text: next.slice(0, 160) }, true)
        }
        return next !== undefined ? next.slice(0, 160) : prev
      } catch {
        return next
      }
    },

    assertHistory(ownerId: string, botId: string): void {
      const id = checkBotId(botId)
      findBot(readCatalog(ownerId), id)
      const dir = sessionDirOf(ownerId, id)
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    },

    needsIntroduction(ownerId: string, botId: string): boolean {
      return !!pendingIntro(ownerId, botId)
    },

    claimIntroduction(ownerId: string, botId: string): boolean {
      const dir = pendingIntro(ownerId, botId)
      if (!dir) return false
      mkdirSync(dir, { recursive: true })
      try {
        writeFileSync(join(dir, '.intro'), '', { flag: 'wx', mode: 0o600 })
        return true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
        throw error
      }
    },

    setIntroFailure(ownerId: string, botId: string, reason: BotIntroFailure | undefined): void {
      findBot(readCatalog(ownerId), checkBotId(botId))
      const path = introPathOf(ownerId, botId)
      mkdirSync(join(path, '..'), { recursive: true })
      // reason 为空时保留原标记；有失败类别时把类别写进 .intro（对齐官方"只留安全类别"）。
      if (reason) writeFileSync(path, reason, { mode: 0o600 })
      else if (!existsSync(path)) writeFileSync(path, '', { flag: 'wx', mode: 0o600 })
    },

    introFailure(ownerId: string, botId: string): BotIntroFailure | undefined {
      const path = introPathOf(ownerId, botId)
      if (!existsSync(path)) return undefined
      let raw: string
      try {
        raw = readFileSync(path, 'utf8')
      } catch {
        return undefined
      }
      if (raw.length === 0 || raw.length > 16) return undefined
      return raw === 'quota' || raw === 'plan' || raw === 'failed' ? raw : undefined
    },
  }

  return store
}

/** 默认单例：本地单用户 BotStore（IPC/D4 装配处复用，避免每处重造 catalog 读写器）。 */
export const botStore: BotStore = createBotStore(LOCAL_BOT_OWNER)
