/**
 * Bot 主服务（Stage D 强行移植 · D3 main-bot-service）
 *
 * 官方 slice：`src__main__lib__bot__main-bot-service.ts.slice.js`（约 1312 行）。
 * 它是 Bot 引擎的总装配：档案仓库(store) + 回合队列(turns) + 配额(quota) +
 * 任务仓库(tasks) + 任务运行时(runtime) + 资料库(lib) + Pi 会话(openSession)，
 * 对外暴露 IPC 消费的方法面（list/create/update/remove/history/send/activity…）。
 *
 * 本地强行移植改法（D3 铁律，逐条见文末 TODO）：
 * 1. **去云多 owner**：ownerId 一律 `LOCAL_BOT_OWNER`；删除 assertSession/generation/
 *    sessionRevision/revision 登录切换闸门（本地无登录切换）。
 * 2. **quota 恒放行**：直接用 D1 `createBotQuota()`（blocked→false、access→allow、
 *    remaining→Infinity），去掉云账单/套餐/积分/试用(trial)分支。
 * 3. **openSession 接本地 Pi**：runTurn 建会话改走 D2 `openBotSession`
 *    （内部 openPiSession），模型由注入的 `buildModel`（默认 = resolveBotModelRoute +
 *    pi-model-registry.buildModel）解析到本地渠道。
 * 4. **tasks/runtime/library 注入 + 桩**：官方 createTaskStore/createTaskRuntime/
 *    createLibraryStore 属 D4/D6，本阶段**不 import**；改为 options 注入，缺省用
 *    "空 activity / no-op"默认，保证编译与调用安全。
 * 5. **推送点保留为注入回调**（onNotice/push/pushActivity/pushRunning/pushLibrary/
 *    pushPeerCreated/openBotWindow），D8/IPC 接线；无窗口推送回落 `sendToBotWindow`。
 * 6. 保留 activityOf/taskActivity/enter/botRunning/runningView/runningViews/
 *    publishRunning/publishActivityOf/scheduleActivity 等 **D8 UI 消费**的函数结构与签名。
 */

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  LOCAL_BOT_OWNER,
  createBotQuota,
  type BotQuotaNotice,
  type LocalBotQuota,
} from './bot-quota'
import { resolveBotModelRoute } from './bot-model-route'
import { getChannelById, resolveChannelRuntimeApiKey } from '../channel-manager'
import { buildModel as buildPiModel } from '../adapters/pi-model-registry'
import { botStore, type BotCreateInput, type BotRemoveOptions, type BotStore } from './bot-store'
import {
  openBotSession,
  type BotTaskIndexEntry,
  type BotToolDefinition,
  type MainBotSessionOptions,
} from './main-bot-session'
import {
  buildBotChatItems,
  createMainTurn,
  type BotChatItem,
} from './main-bot-turn'
import type {
  BotPiSession,
  BotReportContext,
  PiModelBundle,
  PiSessionDeps,
} from './pi-session'
import { createPeerTools, type PeerToolHost } from './peer-bots'
import { delegationMarker, delegationText, type BotDelegation } from './peer-delegation'
import type { BotRemoteInbox } from './remote-inbox'
import type { PeerFailure } from './peer-receipt'
import { sendToBotWindow } from './bot-chat-window'
import { TURN_ORIGIN_LABELS } from './bot-source'
import type { BotTurnOrigin } from '../../../types/bot/bot-source'
import {
  BOT_INITIAL_MARKER,
  BOT_INTRO_MARKER,
  HIDDEN_TURN_MARK,
  taskReportMarker,
} from './bot-turn-constants'
import { reportReceipt } from './pi-session'
import { imageInputFromBuffer } from './bot-model-images'
import type {
  BotActivitySnapshot,
  TaskActivity,
  TaskApprovalCard,
  TaskDecisionCard,
  TaskFailedReport,
  TaskWorkingRow,
  BotTask,
  TaskOutboxReport,
} from '../../../types/bot/task'
import type { ResolvedBotModelRoute } from '../../../types/bot/bot-model-route'
import type { BotIdentity, BotProfile, PromaBot } from '../../../types/bot/proma-bot'

const ACTIVITY_DEBOUNCE_MS = 200

// ── 注入协作者的本地接口（D4/D6 落地后由装配处传真实实现）────────────────────

/** 任务 workingSet 的空投影（D4 提供真实实现）。 */
export interface InjectedWorkingSet {
  open: (now: number) => TaskWorkingRow[]
  failedReports: () => TaskFailedReport[]
  decisionRows: () => TaskDecisionCard[]
  watchIds: Set<string>
}

/** 任务仓库（官方 createTaskStore 的能力子集，边界放宽）。 */
export interface InjectedTaskStore {
  ready: (owner: string, bot: string) => Promise<void>
  writable: (owner: string, bot: string) => boolean
  requireWriter: (owner: string, bot: string) => void
  workingSet: (owner: string, bot: string) => InjectedWorkingSet
  list: (owner: string, bot: string, includeAll?: boolean) => any[]
  get: (owner: string, bot: string, taskId: string) => any
  modelRoute: (owner: string, bot: string, taskId: string) => ResolvedBotModelRoute | undefined
  mutate: (owner: string, bot: string, taskId: string, fn: (task: any) => any) => void
  forget: (owner: string, bot: string) => void
}

/** 任务运行时（官方 createTaskRuntime 的能力子集，边界放宽）。 */
export interface InjectedTaskRuntime {
  start: () => void
  /** 停巡检定时器（停机用；未启动过则无副作用）。 */
  stop?: () => void
  activity: (owner: string, bot: string, list?: any[]) => TaskActivity[]
  hasWork: (owner: string, bot: string) => boolean
  recover: (owner: string, bot: string) => void
  resetSession: () => void
  mainTools: (owner: string, bot: string, ctx: Record<string, unknown>) => BotToolDefinition[]
  activeTasks: (owner: string, bot: string, groupKey?: string) => unknown[]
  answerDecision: (owner: string, bot: string, taskId: string, requestId: string, answer: unknown) => void
  resolveIntervention: (owner: string, bot: string, taskId: string, requestId: string, allow: boolean) => void
  retryReport: (owner: string, bot: string, taskId: string, reportId: string) => void
  revokeRoutineReports: (...args: any[]) => void
  purgeArchivedTasks: (...args: any[]) => void
  purgeRoutine: (...args: any[]) => void
  recoverRoutineReport: (...args: any[]) => void
  runRoutine: (input: any) => Promise<unknown>
}

/** 资料库（官方 createLibraryStore 的能力子集，边界放宽；D6/本地目录实现）。 */
export interface InjectedLibrary {
  clearHtmlCache: () => void
  list: (botId: string) => any[]
  listDelivered: (botId: string) => any[]
  listDeliveredNotes: (botId: string, check?: () => void) => Promise<any[]>
  get: (botId: string, itemId: string) => any
  itemPath: (botId: string, item: any) => string
  prepareDrafts: (botId: string, draftIds: string[]) => Promise<any[]>
  commitDrafts: (botId: string, drafts: any[], meta: Record<string, unknown>) => any[]
  deliver: (botId: string, itemId: string, meta: Record<string, unknown>) => void
  finishDelivery: (botId: string, delivery: any, last: number) => void
  setStarred: (botId: string, itemId: string, value: boolean) => void
  stagePath: (botId: string, srcPath: string) => string
  stageBytes: (botId: string, bytes: Uint8Array, name: string, mimeType: string) => any
  draftContent: (botId: string, draftId: string) => any
  dropDraft: (botId: string, draftId: string) => void
  copyDraft: (botId: string, draftId: string) => any
  sweepDrafts: (botId: string, keep: string[], olderThanMs: number) => void
  remove: (botId: string, itemId: string) => void
  htmlPreview: (...args: any[]) => any
  readDelivered: (...args: any[]) => any
  writeDelivered: (...args: any[]) => any
}

/** main-bot-service 的注入面（D4/D6/D8 装配处按需填真实实现）。 */
export interface MainBotServiceOptions {
  /** 建会话：默认 D2 openBotSession（内部 openPiSession）。 */
  openSession?: (options: MainBotSessionOptions) => Promise<BotPiSession>
  /** 模型构建：默认本地渠道解析（resolveBotModelRoute + pi-model-registry.buildModel）。 */
  buildModel?: PiSessionDeps['buildModel']
  /** 任务仓库（D4）；缺省空 activity。 */
  tasks?: Partial<InjectedTaskStore>
  /** 任务运行时（D4）；缺省 no-op。 */
  runtime?: Partial<InjectedTaskRuntime>
  /** 资料库（D6/本地）；缺省空。 */
  library?: Partial<InjectedLibrary>
  /** 对等 Bot 工具宿主（D6）；缺省不注册对等工具。 */
  peerHost?: PeerToolHost
  /** 远端/对等待处理队列（官方 createMainBotService 的 inbox）：Bot 委托给别的 Bot 时，
   *  若目标会话正在前台推进，往目标窗口投一枚"转交委托"气泡，回合结束即撤。缺省不投。 */
  inbox?: BotRemoteInbox
  /** 额外任务工具（D4 mainTools 之外的补充工具）。 */
  taskTools?: BotToolDefinition[]
  /** 系统提示词任务索引（默认走注入的 tasks.workingSet 生成）。 */
  taskIndex?: () => BotTaskIndexEntry[]
  /** 渠道状态文本（本地默认空）。 */
  channelStatus?: () => string
  /** Skills 额外目录。 */
  skillPaths?: string[]
  /** 时区（默认系统时区）。 */
  timeZone?: string

  // ── 推送（D8/IPC）──
  push?: (entry: { ownerId?: string; bot: PromaBot; preview?: string; replyError?: string; sourceLabel?: string }) => void
  pushActivity?: (payload: { ownerId: string; botId: string; activity: BotActivityView }) => void
  pushRunning?: (payload: { ownerId: string; running: string[] }) => void
  pushLibrary?: (botId: string) => void
  pushPeerCreated?: (payload: { ownerId: string; creatorId: string; snapshot: BotSummary }) => void
  /** 打开 Bot 窗口（D8）；缺省回落 sendToBotWindow('bot:open')。 */
  openBotWindow?: (botId: string) => void
  /** 历史页读取（D8 接 chat-history）；缺省返回空页。 */
  readHistory?: (ownerId: string, botId: string, request: any, known: any) => Promise<any>
  /** 回合内通知（审批/决策事件；D8）。 */
  onNotice?: (notice: Record<string, unknown>) => void
}

// ── 默认桩工厂 ────────────────────────────────────────────────────────────

function emptyWorkingSet(): InjectedWorkingSet {
  return { open: () => [], failedReports: () => [], decisionRows: () => [], watchIds: new Set() }
}

function defaultTaskStore(): InjectedTaskStore {
  return {
    ready: async () => {},
    writable: () => true,
    requireWriter: () => {},
    workingSet: () => emptyWorkingSet(),
    list: () => [],
    get: (_o, _b, taskId) => ({ id: taskId }),
    modelRoute: () => undefined,
    mutate: () => {},
    forget: () => {},
  }
}

function defaultRuntime(): InjectedTaskRuntime {
  return {
    start: () => {},
    activity: () => [],
    hasWork: () => false,
    recover: () => {},
    resetSession: () => {},
    mainTools: () => [],
    activeTasks: () => [],
    answerDecision: () => {},
    resolveIntervention: () => {},
    retryReport: () => {},
    revokeRoutineReports: () => {},
    purgeArchivedTasks: () => {},
    purgeRoutine: () => {},
    recoverRoutineReport: () => {},
    runRoutine: async () => ({}),
  }
}

function defaultLibrary(): InjectedLibrary {
  return {
    clearHtmlCache: () => {},
    list: () => [],
    listDelivered: () => [],
    listDeliveredNotes: async () => [],
    get: () => undefined,
    itemPath: (_botId, item) => String(item?.path ?? ''),
    prepareDrafts: async () => [],
    commitDrafts: () => [],
    deliver: () => {},
    finishDelivery: () => {},
    setStarred: () => {},
    stagePath: () => '',
    stageBytes: () => undefined,
    draftContent: () => undefined,
    dropDraft: () => {},
    copyDraft: () => undefined,
    sweepDrafts: () => {},
    remove: () => {},
    htmlPreview: () => undefined,
    readDelivered: () => undefined,
    writeDelivered: () => undefined,
  }
}

// ── 本地默认模型构建（注入点）──────────────────────────────────────────────

/**
 * 默认 buildModel：把 Bot 解析到本地渠道并交给 pi-model-registry.buildModel。
 *
 * 官方这里走 buildOfficialBotModel / buildBotCodexModel（云路径），本地全删。
 * deps.modelRoute 带 channelId/modelId（由 runTurn 从 resolveBotModelRoute 塞入），
 * 渠道 provider/baseUrl 来自 channel-manager，apiKey 走 resolveChannelRuntimeApiKey
 * （覆盖 OAuth / 明文密钥）。
 */
export const defaultBuildModel: NonNullable<PiSessionDeps['buildModel']> = async (sdk, deps): Promise<PiModelBundle> => {
  const route = deps.modelRoute
  if (!route?.channelId || !route.modelId) throw new Error('Bot 未解析到本地渠道/模型，无法构建 Pi 模型。')
  const channel = getChannelById(route.channelId)
  if (!channel) throw new Error(`Bot 绑定的模型渠道不存在：${route.channelId}`)
  const apiKey = await resolveChannelRuntimeApiKey(channel.id)
  const built = await buildPiModel(sdk as any, {
    provider: channel.provider,
    apiKey,
    baseUrl: channel.baseUrl,
    model: route.modelId,
    sessionId: deps.agentDir,
    channelName: channel.name,
  } as any)
  return { modelRuntime: built.modelRuntime, model: built.model }
}

// ── 辅助 ──────────────────────────────────────────────────────────────────

/** 本地渠道路由的字段抽取（用于 session.modelRoute 与 sameBotModelRoute 比较）。 */
interface RouteKey {
  provider?: string
  channelId?: string
  modelId?: string
}

function toRouteKey(route: ResolvedBotModelRoute | undefined): RouteKey | undefined {
  if (!route) return undefined
  return {
    provider: route.provider,
    channelId: (route as { channelId?: string }).channelId,
    modelId: (route as { modelId?: string }).modelId,
  }
}

function sameBotModelRoute(a: RouteKey | undefined, b: RouteKey | undefined): boolean {
  if (!a || !b) return false
  return a.provider === b.provider && a.channelId === b.channelId && a.modelId === b.modelId
}

/** 会话条目 → 侧栏预览文本（官方 previewText 的最小等价物）。 */
function previewText(item: BotChatItem | undefined): string | undefined {
  if (!item) return undefined
  const text = item.kind === 'ask' ? item.question : item.text
  return text ? text.replace(/\s+/g, ' ').trim().slice(0, 160) : undefined
}

/** 一条回合结果（对齐官方 send 返回的摘要形状）。 */
interface BotSummary {
  bot: PromaBot
  preview?: string
}

interface BotTurnResult extends BotSummary {
  items?: BotChatItem[]
  replyError?: string
  attachmentError?: string
  replyQuota?: BotQuotaNotice
  imageWarning?: string
  /** 回合来源展示标签（0.25.52「消息来源标识」：用户/创建者指令/例行提醒/Bot 委托等）。 */
  sourceLabel?: string
}

type BotActivityView = BotActivitySnapshot & {
  sequence: number
  mainBusy: boolean
  at: string
  quota?: BotQuotaNotice
  tasksUnavailable?: boolean
}

interface RunningView {
  line: string
  percent: number
  phase: string
  updatedAt: string
}

/** 远端（本地通道）回合参数（本地仅数据透传，无网络动作；边界 any）。 */
interface RemoteTurnOptions {
  fromWeixin?: boolean
  remoteOrigin?: { platform: string; chatType?: string; userId?: string; chatId?: string }
  interimReply?: (text: string) => Promise<void>
  preview?: (text: string) => void
  onAccepted?: (message: unknown) => void
  reply?: (text: string, files: Array<{ name: string; path: string }>) => Promise<void>
  isCurrent?: () => boolean
  askOnly?: boolean
  group?: unknown
}

/** 串行键队列（官方 createTurnQueue 的本地实现：每个 key 串行执行，isBusy 反映是否有排队）。 */
interface TurnQueue {
  run: <T>(key: string, task: () => Promise<T>) => Promise<T>
  isBusy: (key: string) => boolean
}

function createTurnQueue(): TurnQueue {
  const tails = new Map<string, Promise<void>>()
  const depth = new Map<string, number>()
  return {
    run<T>(key: string, task: () => Promise<T>): Promise<T> {
      const tail = tails.get(key) ?? Promise.resolve()
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      tails.set(key, tail.then(() => gate))
      depth.set(key, (depth.get(key) ?? 0) + 1)
      const result = tail.then(task, task)
      void result.then(
        () => undefined,
        () => undefined,
      ).then(() => {
        release()
        const next = (depth.get(key) ?? 1) - 1
        if (next <= 0) {
          depth.delete(key)
          tails.delete(key)
        } else {
          depth.set(key, next)
        }
      })
      return result
    },
    isBusy: (key: string) => (depth.get(key) ?? 0) > 0,
  }
}

function runningLabel(phase: string): string {
  if (phase === 'finishing') return '在收尾核对结果'
  if (phase === 'planning') return '准备下一步'
  if (phase === 'intake') return '先弄清你到底要什么'
  return '思考中…'
}

// ── 主装配 ────────────────────────────────────────────────────────────────

/**
 * 创建 Bot 主服务（官方 createMainBotService 的本地重写）。
 *
 * @param store   本地档案仓库（默认单例 botStore）
 * @param options D4/D6/D8 注入面（tasks/runtime/library/推送回调/openSession/buildModel…）
 */
export function createMainBotService(store: BotStore = botStore, options: MainBotServiceOptions = {}) {
  const owner = LOCAL_BOT_OWNER
  const turns = createTurnQueue()
  let admissions = createTurnQueue()
  const queuedInput = new Map<string, string>()
  const compacting = new Map<string, AbortController>()
  const sequence = { value: 0 }

  const tasks: InjectedTaskStore = { ...defaultTaskStore(), ...options.tasks }
  const runtime: InjectedTaskRuntime = { ...defaultRuntime(), ...options.runtime }
  const lib: InjectedLibrary = { ...defaultLibrary(), ...options.library }
  const quota: LocalBotQuota = createBotQuota()
  const buildModel = options.buildModel ?? defaultBuildModel

  const isDeleting = store.isRemovalInFlight
  const recovered = new WeakSet<object>()

  const pushed = new Map<string, string>()
  const foreground = new Map<string, Set<string>>()
  const pending = new Map<string, ReturnType<typeof setTimeout>>()
  const pushedRunning = new Map<string, string[]>()
  const runningReads = new Map<string, number>()
  const running = new Map<string, BotPiSession & { modelRoute?: RouteKey; done: Promise<BotTurnResult> }>()
  const peerFailures = new Map<string, Map<string, PeerFailure>>()
  /** 任务汇报回投回合的上下文：该轮的隐藏锚点 marker + 提示词（对齐官方 currentReport）。 */
  const pendingReports = new Map<string, { ctx: BotReportContext; signal?: AbortSignal }>()

  function publishNotice(notice: Record<string, unknown>): void {
    try {
      options.onNotice?.(notice)
    } catch (error) {
      console.warn('[Proma Bot] 通知写入失败', error)
    }
  }

  /** 前台占用（会话正在处理），进入/离开时刷新活动快照。 */
  function enter(ownerId: string, botId: string, token = randomUUID()): () => void {
    const key = `${ownerId}:${botId}`
    const live = foreground.get(key) ?? new Set<string>()
    const first = live.size === 0
    foreground.set(key, live)
    live.add(token)
    if (first) publishActivityOf(ownerId, botId, true)
    return () => {
      if (foreground.get(key) !== live || !live.delete(token)) return
      if (live.size) return
      foreground.delete(key)
      publishActivityOf(ownerId, botId, true)
    }
  }

  function activityOf(ownerId: string, botId: string): BotActivityView {
    if (isDeleting(ownerId, botId)) {
      return { sequence: ++sequence.value, mainBusy: false, at: new Date().toISOString(), tasks: [], approvals: [], decisions: [], failedReports: [] }
    }
    store.dirs(ownerId, botId)
    const base = {
      sequence: ++sequence.value,
      mainBusy: foreground.has(`${ownerId}:${botId}`),
      at: new Date().toISOString(),
      quota: quota.notice(ownerId, botId),
    }
    try {
      return { ...base, ...taskActivity(ownerId, botId) }
    } catch {
      store.get(ownerId, botId)
      return { ...base, tasks: [], approvals: [], decisions: [], failedReports: [], tasksUnavailable: true }
    }
  }

  function taskActivity(ownerId: string, botId: string): BotActivitySnapshot {
    const set = tasks.workingSet(ownerId, botId)
    const list = set.open(Date.now())
    const approvals: TaskApprovalCard[] = list.flatMap((task) => (task.wait?.kind === 'intervention'
      ? [{
        taskId: task.id,
        requestId: task.wait.id,
        title: task.title || task.goal || '当前任务',
        reason: task.wait.question,
        expiresAt: new Date(task.until).toISOString(),
      }]
      : []))
    const decisions: TaskDecisionCard[] = list.flatMap((task) => (task.wait?.kind === 'decision'
      ? [{
        taskId: task.id,
        requestId: task.wait.id,
        title: task.title || task.goal || '当前任务',
        question: task.wait.question,
        options: task.wait.options,
        expiresAt: new Date(task.until).toISOString(),
      }]
      : []))
    const failedReports = set.failedReports().map(({ taskId, reportId, title }) => ({ taskId, reportId, title }))
    return { tasks: runtime.activity(ownerId, botId), approvals, decisions, failedReports }
  }

  function botRunning(ownerId: string, botId: string, _requireReadable = false): RunningView | undefined {
    if (isDeleting(ownerId, botId)) return undefined
    const lead = runtime.activity(ownerId, botId).find((item) => item.phase !== 'waiting' && item.phase !== 'paused')
    if (lead) return { line: lead.line, percent: lead.percent ?? 0, phase: lead.phase, updatedAt: lead.updatedAt }
    const busy = foreground.has(`${ownerId}:${botId}`) || runtime.hasWork(ownerId, botId)
    return busy
      ? { line: runningLabel('working'), percent: 0, phase: 'working', updatedAt: new Date().toISOString() }
      : undefined
  }

  function foregroundBusy(key: string): boolean {
    const background = compacting.get(key)
    return turns.isBusy(key) && (!background || background.signal.aborted)
  }

  async function readyBots(bots: PromaBot[]): Promise<PromaBot[]> {
    const ready: PromaBot[] = []
    for (const bot of store.taskBots(owner, bots)) {
      try {
        await tasks.ready(owner, bot.id)
        ready.push(bot)
      } catch (error) {
        console.warn('[Proma Bot] 任务目录暂不可用', bot.id, error)
      }
    }
    return ready
  }

  function runningView(o: string, bot: string, readable: boolean): RunningView | undefined {
    if (readable) {
      try {
        return botRunning(o, bot)
      } catch {
        store.get(o, bot)
      }
    }
    if (foreground.has(`${o}:${bot}`)) return { line: runningLabel('working'), percent: 0, phase: 'working', updatedAt: new Date().toISOString() }
    return undefined
  }

  async function runningViews(bots: PromaBot[]): Promise<Array<{ botId: string; line: string; percent: number; updatedAt: string }>> {
    let ready: PromaBot[] = []
    try {
      ready = await readyBots(bots)
    } catch {
      store.list(owner)
    }
    const readable = new Set(ready.map((bot) => bot.id))
    return bots.flatMap((bot) => {
      if (bot.pendingRemoval || isDeleting(owner, bot.id)) return []
      const state = runningView(owner, bot.id, readable.has(bot.id))
      return state ? [{ botId: bot.id, line: state.line, percent: state.percent, updatedAt: state.updatedAt }] : []
    })
  }

  async function runningIds(): Promise<string[]> {
    return (await runningViews(store.list(owner))).map((row) => row.botId)
  }

  function publishRunning(): void {
    if (!options.pushRunning) return
    const read = ++sequence.value
    runningReads.set(owner, read)
    void runningIds().then((ids) => {
      if (runningReads.get(owner) !== read) return
      const prior = pushedRunning.get(owner)
      if (prior?.length === ids.length && prior.every((id, i) => id === ids[i])) return
      pushedRunning.set(owner, ids)
      options.pushRunning?.({ ownerId: owner, running: ids })
    }).catch((error) => console.warn('[Proma Bot] 推送运行状态失败', error))
  }

  function publishActivityOf(ownerId: string, botId: string, immediate = false): void {
    if ((!options.pushActivity && !options.pushRunning) || isDeleting(ownerId, botId)) return
    const key = `${ownerId}:${botId}`
    const timer = pending.get(key)
    if (timer && !immediate) return
    if (timer) clearTimeout(timer)
    pending.set(key, setTimeout(() => {
      pending.delete(key)
      if (isDeleting(ownerId, botId)) return
      if (options.pushActivity) {
        try {
          const activity = activityOf(ownerId, botId)
          const signature = JSON.stringify([
            activity.mainBusy,
            activity.tasksUnavailable,
            activity.tasks.map((item) => [item.phase, item.line, item.percent]),
            activity.approvals.map((item) => item.requestId),
            activity.decisions.map((item) => item.requestId),
            activity.failedReports.map((item) => `${item.taskId}:${item.reportId}`),
            activity.quota,
          ])
          if (immediate || pushed.get(key) !== signature) {
            pushed.set(key, signature)
            options.pushActivity?.({ ownerId, botId, activity })
          }
        } catch {
          // 快照失败不打断上层
        }
      }
      try {
        publishRunning()
      } catch {
        // 推送运行状态失败不影响活动
      }
    }, immediate ? 0 : ACTIVITY_DEBOUNCE_MS))
  }

  function scheduleActivity(ownerId: string, botId: string): void {
    publishActivityOf(ownerId, botId)
  }

  function recoverOnce(ownerId: string, botId: string): boolean {
    if (isDeleting(ownerId, botId) || !tasks.writable(ownerId, botId)) return false
    const set = tasks.workingSet(ownerId, botId)
    if (recovered.has(set)) return true
    recovered.add(set)
    try {
      runtime.recover(ownerId, botId)
      return true
    } catch (error) {
      console.warn('[Proma Bot] 恢复任务状态失败', botId, error)
      return false
    }
  }

  function summaryOf(o: string, bot: PromaBot): BotSummary {
    return bot.pendingRemoval ? { bot } : { bot, preview: store.preview(o, bot.id) }
  }

  async function summaries(o: string, bots: PromaBot[]): Promise<BotSummary[]> {
    for (const bot of await readyBots(bots)) recoverOnce(o, bot.id)
    return bots.map((bot) => summaryOf(o, bot))
  }

  function openBotWindowFor(botId: string): void {
    if (options.openBotWindow) options.openBotWindow(botId)
    else sendToBotWindow('bot:open', { botId })
  }

  async function prepareAction(o: string, bot: string): Promise<void> {
    store.get(o, bot)
    tasks.requireWriter(o, bot)
    await tasks.ready(o, bot)
    store.get(o, bot)
    if (!recoverOnce(o, bot)) throw new Error('任务状态暂时不可用，请稍后重试。')
  }

  function compactWhenIdle(key: string, botId: string, session: BotPiSession, assertCurrent: () => void): void {
    const compact = session.compactMainIfIdle
    if (!compact || turns.isBusy(key)) {
      session.dispose()
      return
    }
    const controller = new AbortController()
    compacting.set(key, controller)
    void turns.run(key, async () => {
      const signal = controller.signal
      try {
        await new Promise<void>((resolve) => setImmediate(resolve))
        if (signal.aborted) return
        const cancelled = new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
        await Promise.race([cancelled, compact(signal, assertCurrent, () => lib.listDelivered(botId))])
      } catch {
        if (!signal.aborted) console.warn('[Proma Bot] Main 空闲压缩未完成，保留原上下文。')
      } finally {
        if (compacting.get(key) === controller) compacting.delete(key)
        session.dispose()
      }
    })
  }

  function sessionTaskIndex(): BotTaskIndexEntry[] {
    if (options.taskIndex) return options.taskIndex()
    try {
      return tasks.workingSet(owner, '').open(Date.now()).map((row) => ({ id: row.id, title: row.title || row.goal, status: row.status, kind: row.routine ? 'routine' : 'task' }))
    } catch {
      return []
    }
  }

  /**
   * 一轮对话/事件的核心：建会话 → 发送 → 收尾。（官方 runTurn 的本地精简重写。）
   *
   * 保留官方签名与关键分支（user/initial/intro/reminder/delegated + remote 透传），
   * 但去掉云登录闸门、云计费、任务汇报回投深逻辑（turn.report/reportFiles 依赖 D4）。
   */
  async function runTurn(
    ownerId: string,
    botId: string,
    text: string | (() => string),
    origin: TurnOrigin = 'user',
    draftIds: string[] = [],
    modelRoute?: ResolvedBotModelRoute,
    _autoImageCaption = false,
    preflight?: () => Promise<boolean>,
    remote?: RemoteTurnOptions,
    inputId?: string,
  ): Promise<BotTurnResult> {
    const key = `${ownerId}:${botId}`
    const delegated = typeof origin === 'object'
    const source = delegated ? 'delegated' : origin === 'peer-intro' ? 'intro' : origin
    const sourceLabel = TURN_ORIGIN_LABELS[source as BotTurnOrigin] ?? (typeof origin === 'object' ? '任务汇报' : undefined)
    const marker = delegated
      ? delegationMarker(origin as BotDelegation)
      : origin === 'task-report'
        ? pendingReports.get(key)?.ctx.marker
        : undefined
    compacting.get(key)?.abort()
    const leave = inputId ? undefined : enter(ownerId, botId)
    let idle: BotPiSession | undefined

    const result = turns.run(key, async (): Promise<BotTurnResult> => {
      await prepareAction(ownerId, botId)
      let closed = false
      const currentBot = (): PromaBot => {
        if (closed) throw new Error('本轮对话已结束。')
        return store.get(ownerId, botId)
      }

      if (source === 'intro' && !store.claimIntroduction(ownerId, botId)) return summaryOf(ownerId, currentBot())

      const route = modelRoute ? toRouteKey(modelRoute) : toRouteKey(resolveBotModelRoute(currentBot()))
      const dirs = store.dirs(ownerId, botId)
      const reportSignal = delegated
        ? (origin as { signal?: AbortSignal }).signal
        : origin === 'task-report'
          ? pendingReports.get(key)?.signal
          : undefined

      // 汇报回投回合（官方 currentReport）：只有 deliverTaskReport 挂上上下文的那一轮可见，
      // 模型看到的是汇报提示词，会话里落的是 marker（渲染靠 projectMainMessages 替换）。
      const currentReport = (): BotReportContext | undefined => pendingReports.get(key)?.ctx

      const transfer = { current: delegated ? (origin as BotDelegation) : undefined }
      const failures = peerFailures.get(key) ?? new Map<string, PeerFailure>()
      peerFailures.set(key, failures)

      const remotePreview = remote?.preview
        ? (draft: string): void => {
          if (!closed && remote.isCurrent?.() !== false) remote.preview?.(draft)
        }
        : undefined

      const mainSessionOptions: MainBotSessionOptions = {
        ...dirs,
        getProfile: () => {
          const bot = store.get(ownerId, botId)
          return { name: bot.name, description: bot.description, instructions: bot.instructions }
        },
        modelRoute: route,
        buildModel,
        taskIndex: sessionTaskIndex,
        channelStatus: options.channelStatus,
        timeZone: options.timeZone,
        currentDelegation: () => transfer.current,
        assertActive: () => {
          if (closed) throw new Error('本轮对话已结束。')
          store.get(ownerId, botId)
        },
        signal: reportSignal,
        peerHost,
        taskTools: [...runtime.mainTools(ownerId, botId, {}), ...(options.taskTools ?? [])],
        saveProfile: (profile: Partial<BotProfile>) => store.updateProfile(ownerId, botId, profile),
        introPrompt: source === 'intro' ? `请向用户做一段简短的自我介绍，说明你是谁、擅长什么、能帮忙做什么。` : undefined,
        session: {
          currentReport,
          fromWeixin: remote?.fromWeixin,
          remoteOrigin: remote?.remoteOrigin,
          skillPaths: options.skillPaths,
          onReplyText: remotePreview,
        },
      }

      const session = await (options.openSession ?? openBotSession)(mainSessionOptions)
      try {
        currentBot()
      } catch (error) {
        session.dispose()
        throw error
      }

      const before = session.messages().length
      let accepted = false
      const onAccepted = (source === 'user' || source === 'initial' || delegated)
        ? (): void => {
          if (closed || accepted) return
          const bot = currentBot()
          accepted = true
          if (delegated) (origin as { accepted?: () => void }).accepted?.()
          if (source === 'user' && bot.greetOnOpen) {
            try {
              store.setIntroFailure(ownerId, botId, undefined)
            } catch {
              // 忽略
            }
          }
          try {
            options.push?.({ ownerId, ...summaryOf(ownerId, bot) })
          } catch {
            // 推送失败不阻断回合
          }
        }
        : undefined

      // 附件：D6/本地资料库提供；图片草稿压成模型可吃的 JPEG part（官方 imageInputs 同口径）。
      const drafts = draftIds.length ? await lib.prepareDrafts(botId, draftIds) : []
      const imageInputs: any[] = []
      for (const draft of drafts) {
        if (!draft?.path || !/^image\//.test(String(draft.mimeType ?? ''))) continue
        try {
          const part = await imageInputFromBuffer(readFileSync(draft.path), draft.itemId)
          if (part) imageInputs.push(part)
        } catch (error) {
          console.warn('[Proma Bot] 图片草稿转模型入参失败:', error)
        }
        if (imageInputs.length >= 8) break
      }

      let prompt: string
      if (typeof text === 'string') prompt = marker ?? (source === 'initial' ? BOT_INITIAL_MARKER + text : text)
      else prompt = text() // reminder：惰性生成提示文本（见 remind）

      const cancelReport = (): void => session.dispose()
      reportSignal?.addEventListener('abort', cancelReport, { once: true })

      const done = (async (): Promise<BotTurnResult> => {
        try {
          await session.send(prompt, imageInputs, onAccepted, inputId)
        } catch (error) {
          const messages = session.messages()
          const items = buildBotChatItems(messages.slice(before), lib.listDelivered(botId), { offset: before })
          store.preview(ownerId, botId, items.length ? previewText(items.at(-1)) : undefined)
          const entry = { ownerId, ...summaryOf(ownerId, store.get(ownerId, botId)) }
          try {
            options.push?.(entry)
          } catch {
            // 忽略
          }
          return { bot: store.get(ownerId, botId), items, sourceLabel, replyError: error instanceof Error ? error.message : '本次回复未完成。' }
        }
        const messages = session.messages()
        const items = buildBotChatItems(messages.slice(before), lib.listDelivered(botId), { offset: before })
        const turn = createMainTurn({
          session,
          assertCurrent: () => {
            if (closed) throw new Error('本轮对话已结束。')
          },
          peerFailures: () => failures,
          files: () => lib.listDelivered(botId),
        })
        turn.finalize()
        const preview = store.preview(ownerId, botId, items.length ? previewText(items.at(-1)) : undefined)
        const entry: BotTurnResult = { bot: store.get(ownerId, botId), items, preview, sourceLabel }
        try {
          options.push?.({ ownerId, bot: entry.bot, preview, sourceLabel })
        } catch (error) {
          console.warn('[Proma Bot] 推送摘要失败', error)
        }
        return entry
      })()

      const live = Object.assign(session, { modelRoute: route, done })
      if (!remote) running.set(key, live)
      if (inputId && queuedInput.get(key) === inputId) queuedInput.delete(key)

      try {
        const receipt = await done
        if (!receipt.replyError && !receipt.attachmentError && session.compactMainIfIdle) idle = session
        return receipt
      } finally {
        reportSignal?.removeEventListener('abort', cancelReport)
        closed = true
        if (running.get(key) === live) running.delete(key)
        if (!idle) session.dispose()
      }
    })

    return result.finally(() => {
      leave?.()
      if (!idle) return
      compactWhenIdle(key, botId, idle, () => {
        store.get(ownerId, botId)
        tasks.requireWriter(ownerId, botId)
      })
    })
  }

  // 回合来源：user/initial/intro/peer-intro/reminder/task-report 或委托对象。提醒文本由 remind 惰性生成。
  type TurnOrigin = 'user' | 'initial' | 'intro' | 'peer-intro' | 'reminder' | 'task-report' | BotDelegation
  interface ReminderClaim {
    (): { title: string; deadline: number; allDay?: boolean; targetType?: 'todo' | 'event' } | undefined
  }

  /**
   * 任务汇报回投（官方 deliver）：把 outbox 里的一条汇报作为**隐藏回合**投进 Main 会话。
   *
   * marker 是幂等锚点：会话里落的是 marker，模型看到的是汇报提示词（pi-session 的
   * projectMainMessages 负责替换），因此重启后重投同一条汇报时，先查历史里那一轮
   * 是否已给出可见回复（reportReceipt），给了就不再打扰用户。
   *
   * 主会话正被用户/其它回合占用时直接抛错，交给 task-agents 的退避重投（120s）。
   */
  async function deliverTaskReport(ownerId: string, botId: string, task: BotTask, report: TaskOutboxReport): Promise<void> {
    const key = `${ownerId}:${botId}`
    if (turns.isBusy(key) || queuedInput.has(key) || runningReads.has(key)) throw new Error('主会话正在处理上一轮，汇报稍后重投。')
    const ctx: BotReportContext = {
      marker: taskReportMarker(task.id, report.id, report.routine?.runId),
      prompt: report.prompt,
      ...(report.routineBody ? { body: report.routineBody } : {}),
    }
    const dirs = store.dirs(ownerId, botId)
    // 重启后重投同一条汇报：历史里那一轮已给出可见回复就不再打扰用户。
    if ((await reportReceipt(dirs, ctx.marker)) !== undefined) return
    pendingReports.set(key, { ctx })
    try {
      // 以 task-report 来源起一轮：prompt 换成 marker（渲染按 marker 识别为汇报回合）。
      const result = await runTurn(ownerId, botId, () => ctx.marker, 'task-report', [], undefined, false, async () => {
        if (isDeleting(ownerId, botId)) return false
        return !turns.isBusy(key) && !queuedInput.has(key) && !runningReads.has(key)
      })
      if (result.replyError) throw new Error(result.replyError)
      if ((await reportReceipt(dirs, ctx.marker)) === undefined) throw new Error('本轮没有可见的完整任务答复。')
    } finally {
      pendingReports.delete(key)
    }
  }

  async function submit(
    o: string,
    bot: string,
    text: string,
    drafts: string[] = [],
    autoCaption = false,
    check?: (run: (route?: ResolvedBotModelRoute) => Promise<BotTurnResult>) => Promise<BotTurnResult>,
  ): Promise<BotTurnResult | (BotSummary & { blocked?: unknown })> {
    const key = `${o}:${bot}`
    const profile = store.get(o, bot)
    if (text.trimStart().startsWith(HIDDEN_TURN_MARK)) throw new Error('不能发送内部标记。')
    tasks.requireWriter(o, bot)
    store.assertHistory(o, bot)
    const inputId = randomUUID()
    const leave = enter(o, bot, inputId)

    let release!: () => void
    const dispatched = new Promise<void>((resolve) => {
      release = resolve
    })
    let admit!: () => void
    const admitted = new Promise<void>((resolve) => {
      admit = resolve
    })
    void admissions.run(key, async () => {
      admit()
      await dispatched
    })

    let finished = false
    const finish = (): void => {
      if (finished) return
      finished = true
      if (queuedInput.get(key) === inputId) queuedInput.delete(key)
      release()
      leave()
      try {
        options.push?.({ ownerId: o, ...summaryOf(o, store.get(o, bot)) })
      } catch {
        // 忽略
      }
    }

    try {
      const preview = store.preview(o, bot, text)
      try {
        options.push?.({ ownerId: o, bot: profile, preview })
      } catch {
        // 忽略
      }
      const result = await (check ?? (async (run) => run()))(async (route) => {
        await admitted
        const live = queuedInput.has(key) ? undefined : running.get(key)
        const steered = !drafts.length && live && sameBotModelRoute(live.modelRoute, toRouteKey(route)) && await live.steer(text, inputId)
        if (!steered) queuedInput.set(key, inputId)
        const done = steered && live
          ? live.done
          : runTurn(o, bot, text, 'user', drafts, route, autoCaption, undefined, undefined, inputId)
        release()
        return await done
      })
      return result
    } catch (error) {
      return { ...summaryOf(o, store.get(o, bot)), replyError: error instanceof Error ? error.message : '本次回复未完成。' }
    } finally {
      finish()
    }
  }

  /**
   * 委托：把用户委托投给另一个 Bot（官方 delegate 的本地保留）。
   * D6 的对等工具真接线前，`createPeerTools` 返回空 → 该路径不被模型触发，仅内部可用。
   */
  async function delegate(
    ownerId: string,
    from: PromaBot,
    target: { id: string; name: string },
    message: string,
    signal?: AbortSignal,
  ): Promise<{ state: 'accepted' | 'failed'; status: string }> {
    const key = `${ownerId}:${target.id}`
    const receipt = Promise.withResolvers<{ state: 'accepted' | 'failed'; status: string }>()
    const live = running.get(key)
    if (!live && foregroundBusy(key)) return { state: 'failed', status: '目标会话尚不能接收插话，未发送。' }
    let accepted = false
    const transfer: BotDelegation & { signal?: AbortSignal; accepted: () => void } = {
      fromId: from.id,
      fromName: from.name,
      message,
      signal,
      accepted() {
        accepted = true
        receipt.resolve({ state: 'accepted', status: '目标会话已接收。' })
      },
    }
    let ticket: { finish: () => void } | undefined
    try {
      if (live) {
        tasks.requireWriter(ownerId, target.id)
        if (!await live.steer(delegationMarker(transfer))) return { state: 'failed', status: '目标会话暂不能接收插话，未发送。' }
        transfer.accepted()
        // 目标会话正在前台推进：投一枚"转交委托"待处理气泡（官方 inbox.begin(relayed=true)），
        // 回合结束 done.finally 里 finish() 撤下（官方 delegate 的 begin/finish 自配对）。
        ticket = options.inbox?.begin({ ownerId, botId: target.id }, Symbol(), delegationText(transfer), true)
      }
      const done = live?.done ?? runTurn(ownerId, target.id, message, transfer, [])
      void done.then((result) => {
        if (!accepted || result.replyError) {
          receipt.resolve({ state: accepted ? 'failed' : 'failed', status: accepted ? '委托已接收，但目标回复未完成，请进入查看。' : '委托未确认送达，请核实目标对话。' })
        }
      }, () => {
        receipt.resolve({ state: 'failed', status: '委托未确认送达，请核实目标对话。' })
      }).finally(() => ticket?.finish())
    } catch (error) {
      receipt.resolve({ state: 'failed', status: error instanceof Error ? error.message : '委托未确认送达。' })
    }
    return receipt.promise
  }

  async function introducePeer(ownerId: string, botId: string): Promise<void> {
    if (!store.claimIntroduction(ownerId, botId)) return
    try {
      await runTurn(ownerId, botId, BOT_INTRO_MARKER, 'peer-intro', [])
    } catch (error) {
      try {
        const bot = store.get(ownerId, botId)
        store.setIntroFailure(ownerId, botId, 'failed')
        const preview = store.preview(ownerId, botId, error instanceof Error ? error.message : '自我介绍未完成。')
        options.push?.({ bot, preview })
      } catch {
        // 忽略
      }
    }
  }

  // peerHost 是 D6 的对等 Bot 工具宿主：缺省 undefined（不注册 list_bots/create_bot/
  // delegate_to_bot）。delegate/introducePeer 已实现，由 D6 装配处把 peerHost 指到它们。
  const peerHost: PeerToolHost | undefined = options.peerHost


  return {
    chatAccess: quota.access,
    remainingCredits: quota.remaining,

    // D4 任务/例行运行时接线后由 runtime 提供；本阶段 no-op。
    revokeRoutineReports: runtime.revokeRoutineReports,
    purgeArchivedTasks: runtime.purgeArchivedTasks,
    purgeRoutine: runtime.purgeRoutine,
    recoverRoutineReport: runtime.recoverRoutineReport,
    async runRoutine(input: { owner: string; bot: string; signal: AbortSignal; [k: string]: unknown }) {
      await prepareAction(input.owner, input.bot)
      input.signal.throwIfAborted()
      return runtime.runRoutine(input)
    },

    resetSession(): void {
      lib.clearHtmlCache()
      admissions = createTurnQueue()
      queuedInput.clear()
      quota.reset()
      for (const controller of compacting.values()) controller.abort()
      compacting.clear()
      for (const timer of pending.values()) clearTimeout(timer)
      pending.clear()
      pushed.clear()
      pushedRunning.clear()
      runningReads.clear()
      running.clear()
      foreground.clear()
      peerFailures.clear()
      pendingReports.clear()
      runtime.resetSession()
    },

    list: (ownerId: string) => summaries(ownerId, store.list(ownerId)),
    ensureDefault: (ownerId: string) => summaries(ownerId, store.ensureDefault(ownerId)),

    /** 历史页（D8 接 chat-history）：未接线时返回空页，仍走 store 校验与预览落盘。 */
    async history(ownerId: string, botId: string, request: any, known: any): Promise<any> {
      const dirs = store.dirs(ownerId, botId)
      store.assertHistory(ownerId, botId)
      try {
        await tasks.ready(ownerId, botId)
      } catch {
        // 决策卡读取失败仅标记，不阻断
      }
      const page = options.readHistory
        ? await options.readHistory(ownerId, botId, request, known)
        : { start: request?.start ?? 0, total: 0, items: [] }
      store.preview(ownerId, botId, page.preview)
      if ((page.total ?? 0) === 0 && (request?.start ?? 0) === 0 && store.needsIntroduction(ownerId, botId)) {
        page.needsIntroduction = true
      }
      void dirs
      return page
    },

    /** 新建 Bot：只创建档案并返回快照；自我介绍由界面另行调用 introduce。 */
    create(ownerId: string, input: BotCreateInput, initialize?: (agentDir: string) => void): BotSummary {
      return { bot: store.create(ownerId, input, initialize) }
    },

    /** 手动改档案：与该 Bot 的对话轮次排在同一队列。 */
    updateProfile(ownerId: string, botId: string, profile: Partial<BotProfile>): Promise<BotSummary> {
      compacting.get(`${ownerId}:${botId}`)?.abort()
      return turns.run(`${ownerId}:${botId}`, async () => summaryOf(ownerId, store.updateProfile(ownerId, botId, profile)))
    },

    /** 改名或换头像。 */
    updateIdentity(ownerId: string, botId: string, identity: BotIdentity): Promise<BotSummary> {
      compacting.get(`${ownerId}:${botId}`)?.abort()
      return turns.run(`${ownerId}:${botId}`, async () => summaryOf(ownerId, store.updateIdentity(ownerId, botId, identity)))
    },

    async remove(ownerId: string, botId: string, removal?: BotRemoveOptions): Promise<void> {
      const key = `${ownerId}:${botId}`
      const bot = store.list(ownerId).find((item) => item.id === botId)
      if (bot) tasks.requireWriter(ownerId, botId)
      if (bot && !bot.pendingRemoval && botRunning(ownerId, botId, true)) throw new Error('Bot 正在运行，请稍后再删除。')
      compacting.get(key)?.abort()
      await store.remove(ownerId, botId, removal)
      tasks.forget(ownerId, botId)
      quota.forget(ownerId)
      peerFailures.delete(key)
      const timer = pending.get(key)
      if (timer) {
        clearTimeout(timer)
        pending.delete(key)
      }
      pushed.delete(key)
      const prior = pushedRunning.get(ownerId)
      if (prior?.includes(botId)) {
        const remaining = prior.filter((id) => id !== botId)
        pushedRunning.set(ownerId, remaining)
        try {
          options.pushRunning?.({ ownerId, running: remaining })
        } catch {
          // 忽略
        }
      }
    },

    // 本地通道回合：只共享 transcript，绝不 steering 进桌面或别的远端轮。
    sendRemote: (o: string, bot: string, text: string, drafts: string[] = [], route?: ResolvedBotModelRoute, destination?: RemoteTurnOptions) =>
      runTurn(o, bot, text, 'user', drafts, route, false, undefined, destination),

    submit,

    async send(o: string, bot: string, text: string, drafts: string[] = [], route?: ResolvedBotModelRoute, autoCaption = false): Promise<BotTurnResult> {
      const result = await submit(o, bot, text, drafts, autoCaption, (run) => run(route))
      if ('blocked' in result) throw new Error('无法执行对话。')
      return result
    },

    remind: (ownerId: string, botId: string, claim: ReminderClaim, route?: ResolvedBotModelRoute) =>
      runTurn(ownerId, botId, claim as unknown as string, 'reminder', [], route),

    /** 自动介绍：复用正常对话流程，是否已有历史在排到队首后再判断。 */
    introduce: (ownerId: string, botId: string, modelRoute?: ResolvedBotModelRoute) =>
      runTurn(ownerId, botId, BOT_INTRO_MARKER, 'intro', [], modelRoute),

    /** 所有 Bot 的外观与运行概况：只读目录，不碰会话。 */
    async overview(ownerId: string): Promise<{ bots: Array<{ id: string; name: string; color: string; shape: string }>; running: Array<{ botId: string; line: string; percent: number; updatedAt: string }>; order: string[] }> {
      const bots = store.list(ownerId)
      const running2 = await runningViews(bots)
      return {
        bots: bots.map((bot) => ({ id: bot.id, name: bot.name, color: bot.color, shape: bot.shape })),
        running: running2.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
        order: [],
      }
    },

    /** 单 Bot 实时运行状态（播报文案与状态栏一致）。 */
    async runningOf(ownerId: string, botId: string): Promise<RunningView | undefined> {
      store.get(ownerId, botId)
      let readable = true
      try {
        await tasks.ready(ownerId, botId)
      } catch {
        readable = false
      }
      store.get(ownerId, botId)
      return runningView(ownerId, botId, readable)
    },

    /** 只算"谁在跑"集合。 */
    async running(ownerId: string): Promise<{ ownerId: string; running: string[] }> {
      return { ownerId, running: await runningIds() }
    },

    async answerDecision(ownerId: string, botId: string, taskId: string, requestId: string, answer: unknown): Promise<void> {
      await prepareAction(ownerId, botId)
      runtime.answerDecision(ownerId, botId, taskId, requestId, answer)
    },

    async retryReport(ownerId: string, botId: string, taskId: string, reportId: string): Promise<void> {
      await prepareAction(ownerId, botId)
      runtime.retryReport(ownerId, botId, taskId, reportId)
    },

    deliverTaskReport,

    async resolveIntervention(ownerId: string, botId: string, taskId: string, requestId: string, allow: boolean): Promise<void> {
      await prepareAction(ownerId, botId)
      runtime.resolveIntervention(ownerId, botId, taskId, requestId, allow)
    },

    async activity(ownerId: string, botId: string): Promise<BotActivityView> {
      store.get(ownerId, botId)
      try {
        await tasks.ready(ownerId, botId)
      } catch {
        // 就绪失败仍返回可得的快照
      }
      return activityOf(ownerId, botId)
    },

    deliveredFile(botId: string, itemId: string): { name: string; path: string; vaultRef?: unknown } {
      const item = lib.get(botId, itemId)
      if (item?.deletedAt) throw new Error('文件已移除。')
      if (!item || item.status !== 'delivered') throw new Error('文件不可用。')
      return { name: item.name, path: lib.itemPath(botId, item), vaultRef: item.vaultRef }
    },

    libraryStar: (botId: string, itemId: string, value: boolean) => lib.setStarred(botId, itemId, value),
    libraryList: (botId: string) => lib.listDelivered(botId),
    async libraryListNotes(botId: string, check?: () => void) {
      const items = await lib.listDeliveredNotes(botId, check)
      check?.()
      return items
    },
    libraryStagePath: (botId: string, srcPath: string) => lib.stagePath(botId, srcPath),
    libraryStageBytes: (botId: string, bytes: Uint8Array, name: string, mimeType: string) => lib.stageBytes(botId, bytes, name, mimeType),
    libraryDraftContent: (botId: string, draftId: string) => lib.draftContent(botId, draftId),
    libraryDropDraft: (_owner: string, botId: string, draftId: string) => lib.dropDraft(botId, draftId),
    copySavedDraft: async (_owner: string, botId: string, draftId: string) => lib.copyDraft(botId, draftId),
    librarySweepDrafts: (_owner: string, botId: string, keep: string[] = [], olderThanMs = 0) => lib.sweepDrafts(botId, keep, olderThanMs),
    libraryRemove: (botId: string, itemId: string) => lib.remove(botId, itemId),
    /** 官方 libraryOpen：系统默认应用打开资料库文件（官方同样落在 mainBotService 里）。 */
    async libraryOpen(botId: string, itemId: string): Promise<void> {
      const { shell } = await import('electron')
      await shell.openPath(this.deliveredFile(botId, itemId).path)
    },
    /** 官方 libraryReveal：在文件夹里选中该条目文件。 */
    async libraryReveal(botId: string, itemId: string): Promise<void> {
      const { shell } = await import('electron')
      shell.showItemInFolder(this.deliveredFile(botId, itemId).path)
    },
    htmlPreview: lib.htmlPreview,
    libraryRead: lib.readDelivered,
    /** Bot 对话 PDF 预览：按条目读字节（渲染端只拿到字节，路径不出主进程）。 */
    libraryReadBytes: (botId: string, itemId: string) => lib.readDelivered(botId, itemId),
    libraryWrite: lib.writeDelivered,

    // 暴露给 D8 的辅助（非官方公开，但本地接线需要）：
    openBotWindow: openBotWindowFor,
    publishNotice,
    // 暴露给 D6：对等 Bot 工具宿主（peerHost）落到这两个方法上。
    delegate,
    introducePeer,
  }
}

/** 主服务返回值类型（D8 照此接 IPC）。 */
export type MainBotService = ReturnType<typeof createMainBotService>

/** 对等工具工厂再导出（D6 真接线时替换 peer-bots.ts 桩）。 */
export { createPeerTools }
