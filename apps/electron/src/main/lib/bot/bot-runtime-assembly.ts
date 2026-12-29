/**
 * Bot 引擎总装配（Stage D 强行移植 · D8a）
 *
 * 把 D1–D7 各自落盘的工厂接成一个活的 main 进程 Bot 引擎：
 *   store → tasks → library → notices → routine(worker + ipc) → runtime → service
 * 循环依赖（service ↔ runtime ↔ routine）用「let 前向声明 + 闭包后取」织起来，
 * 官方 createMainBotService 调用点也是先建 routines、再用闭包把 service 注回去。
 *
 * 本文件只做装配，不放业务逻辑；IPC 注册在 bot-ipc.ts；UI(renderer) 留 D8b。
 */

import { app, BrowserWindow } from 'electron'
import { join } from 'node:path'
import { LOCAL_BOT_OWNER } from './bot-quota'
import { botStore } from './bot-store'
import { getBotWindow, openBotWindow, sendToBotWindow } from './bot-chat-window'
import { createLibraryStore, type LocalLibraryStore } from './library-store'
import { createMainBotService, defaultBuildModel, type MainBotService } from './main-bot-service'
import { openBotSession, type BotToolDefinition, type MainBotSessionOptions } from './main-bot-session'
import { createBotNotificationCenter } from './notification-center'
import type { NoticeKind } from './notification-state'
import { createTaskStore } from './task-store'
import { createTaskRuntime } from './task-runtime'
import { createTaskAgents, type RoutineWorkState } from './task-agents'
import { openPiSession, readSessionMessages } from './pi-session'
import { createRoutineIpc, ROUTINE_IPC_CHANNELS, type RoutineIpcService } from './routine-ipc'
import { createRoutineWorker } from './routine-worker'
import { BotRemoteInbox } from './remote-inbox'
import { documentTools } from './tools/bot-documents'
import { createAttachFileTool } from './tools/attach-file'
import { createGenerateImageTool } from './tools/generate-image'
import { createWebContentTool } from './tools/web-content'
import { createLocalWebCaps, createWebResearchTools } from './tools/web-research'
import { createPlanningTools } from './tools/planning'
import { createRoutineTool } from './tools/routine'
import { createMainTaskTools } from './tools/task-tools'
import { createPeerTools } from './tools/peer-bots'
import { createMemoryTools } from './tools/memory'
import { listTaskSummaries, type TaskListArgs } from './task-history'
import { BOT_ENGINE_IPC } from '../../../types/bot/ipc'
import type { PeerToolHost } from './peer-bots'
import type { InjectedTaskRuntime } from './main-bot-service'
import type { RoutineInspectQuery, RoutineReportRecovery } from './routine-engine'
import type { RoutineCommand } from './routine-clock'

/** 总装配产物；main/index.ts 与 bot-ipc.ts 通过 getBotRuntime() 拿同一份。 */
export interface BotRuntimeAssembly {
  service: MainBotService
  routine: RoutineIpcService
  tasks: ReturnType<typeof createTaskStore>
  library: LocalLibraryStore
  /** D7 通知中心（unread / read / takeTarget / setView / forget）。 */
  notices: ReturnType<typeof createBotNotificationCenter>
  /** 官方 BOT_IPC.incoming 的队列：远端/对等进来的待处理消息（内存态，bot-ipc 只读取）。 */
  inbox: BotRemoteInbox
  /** 例行状态推送频道（D8b renderer 订阅）。 */
  routineChangedChannel: string
  /** 停机：停 ticker、释放各 owner 例行目录锁。 */
  stop(): void
}

let assembly: BotRuntimeAssembly | null = null

/** 幂等单例。 */
export function getBotRuntime(): BotRuntimeAssembly {
  if (!assembly) assembly = build()
  return assembly
}

/** 仅测试/热重载使用；不负责 close（由调用方决定）。 */
export function resetBotRuntime(): void {
  assembly = null
}

/** 停机；未装配过则 no-op（避免退出时才把引擎建出来）。 */
export function stopBotRuntime(): void {
  assembly?.stop()
}

function build(): BotRuntimeAssembly {
  const store = botStore
  const owner = LOCAL_BOT_OWNER

  // 前向声明：service / routine / runtime 互为依赖，构造完成后才落位。
  let serviceRef!: MainBotService
  let routineRef!: RoutineIpcService
  let runtimeRef!: InjectedTaskRuntime

  const isAvailable = (ownerId: string, botId: string): boolean =>
    store.list(ownerId).some((bot) => bot.id === botId && !bot.pendingRemoval)

  // ── 远端/对等待处理队列（官方 BOT_IPC.incoming 的 inbox）──
  // changed 回调对齐官方：owner 是本地单用户时推 Bot 窗口；渲染端靠它刷新气泡。
  const inbox = new BotRemoteInbox((ownerId) => {
    if (ownerId === owner) sendToBotWindow(BOT_ENGINE_IPC.incomingChanged)
  })

  // ── D4 任务仓库 ──
  const tasks = createTaskStore(store)

  // ── D6 资料库 ──
  const library = createLibraryStore({
    rootFor: (botId) => store.libraryRootFor(botId),
    isAvailable: () => ({ ok: true }),
    notify: (botId) => sendToBotWindow(BOT_ENGINE_IPC.libraryChanged, { botId }),
  })

  /** 通知入口：service 的 onNotice 与例行的失败提醒都走这里；推送由 D7 中心的 changed 钩子发。 */
  const publishNotice = (botId: string, kind: NoticeKind, eventId: string): void => {
    if (!botId || !eventId) return
    notices.receive({ ownerId: owner, botId, kind, eventId })
  }

  // ── D7 通知中心 ──
  const notices = createBotNotificationCenter({
    store,
    tasks,
    // broadcast = 官方 broadcastToMainWindows：只发给主窗口，Bot 窗口由 changed() 里的
    // sendToBotWindow 单发。这里显式跳过 Bot 窗口，避免 changed() 双发 notice-changed。
    broadcast: (channel) => {
      const botWin = getBotWindow()
      for (const win of BrowserWindow.getAllWindows()) {
        if (win.isDestroyed() || win.webContents.isDestroyed()) continue
        if (botWin && win.id === botWin.id) continue
        win.webContents.send(channel)
      }
    },
  })

  // ── b5 三层会话引擎：负责人（Organizer）/ 执行者（Subagent）/ 监督者（Supervisor）──
  // 官方 task-runtime 的会话驱动核心；Main 只负责分流，任务目标一律交给 per-goal 负责人。
  // 官方 `routineWork` Map：本轮例行运行的档案与收尾门禁，按 runId 现取（worker 结束时清除）。
  const routineWorks = new Map<string, RoutineWorkState>()
  const agents = createTaskAgents({
    store,
    tasks,
    library,
    buildModel: defaultBuildModel,
    openSession: openPiSession,
    readHistory: readSessionMessages,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    autoCompaction: true,
    onNotice: (payload) => {
      const kind = String(payload.kind ?? '') as NoticeKind
      const botId = String(payload.botId ?? '')
      const eventId = String(payload.eventId ?? '')
      if (!botId || !eventId) return
      notices.receive({ ownerId: owner, botId, kind, eventId })
    },
    onActivity: (ownerId, botId) => {
      sendToBotWindow(BOT_ENGINE_IPC.activityChanged, { ownerId, botId })
      sendToBotWindow(BOT_ENGINE_IPC.tasksChanged, { ownerId, botId })
    },
    assertActive: (ownerId, botId) => {
      store.get(ownerId, botId)
    },
    // 汇报回投：真投进 Main 会话（隐藏回合 + 幂等 marker）；service 未落位时留给 outbox 重投。
    deliverReport: async (ownerId, botId, task, report) => {
      await serviceRef.deliverTaskReport(ownerId, botId, task, report)
      notices.receive({ ownerId, botId, kind: 'completed', eventId: task.id })
    },
    routineWorkOf: (runId) => routineWorks.get(runId),
  })

  // ── D5 例行执行器：runTurn 真接 service，驱动一轮真实对话 ──
  const routineWorker = createRoutineWorker({
    tasks,
    runTurn: async (ownerId, botId, task, instruction) => {
      await serviceRef.submit(ownerId, botId, `${instruction}\n（例行任务 ${task.id}）`)
    },
  })

  // ── D5 例行引擎 + IPC 宿主（引擎生命周期 / ticker / 归档 / 撤销都在这）──
  const routine = createRoutineIpc({
    current: () => true,
    available: isAvailable,
    requireWriter: (ownerId, botId) => {
      tasks.requireWriter(ownerId, botId)
    },
    revokeReports: (ownerId, botId, planId) => runtimeRef.revokeRoutineReports(ownerId, botId, planId),
    purgeTasks: (ownerId, botId, planId) => runtimeRef.purgeRoutine(ownerId, botId, planId),
    recoverReport: (input: RoutineReportRecovery) => {
      runtimeRef.recoverRoutineReport(input)
      return {}
    },
    execute: (input) => {
      // 官方在跑一轮例行前把 routineWork.set(runId, {plan, run, memory})；收尾工具与档案交付都按它判定。
      routineWorks.set(input.run.id, {
        plan: { notification: input.plan.notification },
        run: { manual: input.run.manual, ...(input.run.trial ? { trial: true as const } : {}) },
        ...(input.memory ? { memory: input.memory } : {}),
      })
      const done = (): void => {
        routineWorks.delete(input.run.id)
      }
      return routineWorker(input).then(
        (text) => {
          done()
          return text
        },
        (error: unknown) => {
          done()
          throw error
        },
      )
    },
    broadcast: (ownerId, run, botId) => sendToBotWindow(ROUTINE_IPC_CHANNELS.changed, { ownerId, botId, run }),
    notify: (_ownerId, payload) => publishNotice(payload.botId, 'failed', payload.run.id),
    paused: () => !app.isReady(),
    exclusive: app.isPackaged,
  })
  routineRef = routine
  const stopTicker = routine.startTicker(owner)

  /** 例行计划对应的任务卡裁剪。 */
  const purgeRoutineTasks = (ownerId: string, botId: string, planId: string): void => {
    const ids = tasks.list(ownerId, botId, true).filter((task) => task.routine?.planId === planId).map((task) => task.id)
    if (!ids.length) return
    void tasks.purgeTasks(
      ownerId,
      botId,
      ids,
      { plan: planId, report: { removed: [], skipped: [] } },
      () => {},
      (cards) => new Set(cards.map((card) => card.id)),
    )
  }

  /** 对等 Bot 宿主（per-bot）：list/create 走 store，handoff/delegate 回投 service。 */
  const peerHostFor = (ownerId: string, botId: string): PeerToolHost => ({
    botId,
    assertCurrent: () => {
      store.get(ownerId, botId)
    },
    list: () =>
      store
        .list(ownerId)
        .filter((bot) => bot.id !== botId)
        .map((bot) => ({ id: bot.id, name: bot.name, description: bot.description, pendingRemoval: bot.pendingRemoval })),
    create: (identity, profile, initialPrompt) =>
      store.create(
        ownerId,
        { name: identity.name ?? '新助手', description: profile.description, instructions: profile.instructions, color: identity.color, shape: identity.shape },
        undefined,
        { profile, greetOnOpen: !initialPrompt },
      ),
    handoff: async (bot, prompt) => {
      const result = (await serviceRef.submit(ownerId, bot.id, prompt ?? '')) as { replyError?: string; preview?: string }
      return result.replyError ?? result.preview ?? ''
    },
    delegate: async (target, message, signal) => serviceRef.delegate(ownerId, store.get(ownerId, botId), target, message, signal),
  })

  /** 任务工具宿主：Main 的四个下行动作真接负责人会话（start/send/stop/read_board）。 */
  const taskToolHost = (ownerId: string, botId: string) => ({
    assertCurrent: (): void => {
      store.get(ownerId, botId)
    },
    available: () => isAvailable(ownerId, botId),
    startTask: async (args: { kind: 'question' | 'work'; context?: string; title?: string; imageId?: string; imageIds?: string[] }) => {
      const history = await readSessionMessages(store.dirs(ownerId, botId))
      const imageIds = [...(args.imageIds ?? []), ...(args.imageId ? [args.imageId] : [])]
      return agents.startTask(
        ownerId,
        botId,
        { kind: args.kind, ...(args.context ? { context: args.context } : {}), ...(args.title ? { title: args.title } : {}), ...(imageIds.length ? { imageIds } : {}) },
        history,
      )
    },
    sendToTask: async (args: { taskId: string; text: string; kind?: 'question' | 'work'; title?: string; userQuote?: string; imageId?: string; imageIds?: string[] }) => {
      const imageIds = [...(args.imageIds ?? []), ...(args.imageId ? [args.imageId] : [])]
      return agents.sendToTask(ownerId, botId, {
        taskId: args.taskId,
        text: args.text,
        ...(args.kind ? { kind: args.kind } : {}),
        ...(args.title ? { title: args.title } : {}),
        ...(args.userQuote ? { userQuote: args.userQuote } : {}),
        ...(imageIds.length ? { imageIds } : {}),
      })
    },
    stopTask: ({ taskId }: { taskId: string }) => agents.stopTask(ownerId, botId, taskId),
    answerDecision: async ({ taskId, requestId, answer }: { taskId: string; requestId: string; answer: string }) => {
      runtimeRef.answerDecision(ownerId, botId, taskId, requestId, answer)
      return '已把回答转给任务。'
    },
    listTasks: async (args: TaskListArgs, signal?: AbortSignal) =>
      listTaskSummaries(
        {
          store,
          ownerId,
          botId,
          signal,
          now: Date.now(),
          current: () => tasks.workingSet(ownerId, botId).current(Date.now()),
          library: { listDelivered: (id: string) => library.listDelivered(id) },
        },
        args,
      ),
    readBoard: async ({ taskId }: { taskId: string }) => agents.readBoard(ownerId, botId, taskId),
  })

  // ── D6 主 Agent 工具：每轮按 (owner, bot) 现场组装 ──
  const mainTools = (ownerId: string, botId: string): BotToolDefinition[] => {
    const assertActive = (): void => {
      store.get(ownerId, botId)
    }
    const sessionDir = (): string => store.dirs(ownerId, botId).sessionDir
    const workDir = (): string => store.dirs(ownerId, botId).workDir
    return [
      ...documentTools({ store: library, botId, check: () => assertActive() }),
      createAttachFileTool({ botId, source: 'main', allowedDirs: () => [workDir()], store: library }),
      createGenerateImageTool({ botId, workDir, store: library, assertActive }),
      createWebContentTool({ botId, assertActive }),
      ...createWebResearchTools(createLocalWebCaps()),
      ...createPlanningTools({ dir: sessionDir, assertActive }),
      ...createMainTaskTools(taskToolHost(ownerId, botId)),
      ...createPeerTools(peerHostFor(ownerId, botId)),
      ...createMemoryTools({ memoryDir: () => join(workDir(), 'memory'), assertActive }),
      createRoutineTool({
        command: async (cmd: RoutineCommand) => {
          const result = await routineRef.command(ownerId, botId, cmd)
          if ('error' in result) throw new Error(String(result.error))
          return result
        },
        inspect: (query: RoutineInspectQuery) => {
          const view = routineRef.archive(ownerId, botId, query)
          if ('error' in view) throw new Error(String(view.error))
          return view
        },
        // 改/删例行需要用户确认；确认 UI 属 D8b，先一律拒绝并给出可读原因。
        confirm: async () => false,
      }),
    ]
  }

  // ── D4 任务运行时 ──
  const runtime = createTaskRuntime({
    store,
    tasks,
    owner,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    mainTools: (ownerId, botId) => mainTools(ownerId, botId),
    routineDeleting: (ownerId, botId, planId) => routineRef.isDeleting(ownerId, botId, planId),
    wakeTask: (ownerId, task) => {
      // 用户答完问题/授权后重放待唤醒：负责人带着答复续跑（同键串行、幂等去重）。
      agents.wakeAccepted(ownerId, task.botId, task)
    },
    // 巡检叫醒负责人：wake 已带隐藏轮次前缀，只进负责人会话，绝不冒充用户发言。
    organizerBusy: (ownerId, botId, taskId) => agents.organizerBusy(ownerId, botId, taskId),
    wakeOrganizer: (ownerId, botId, task, wake) => agents.wakeOrganizer(ownerId, botId, task, wake),
    superviseStall: (ownerId, botId, task, agentId, flag, trail) => agents.superviseStall(ownerId, botId, task, agentId, flag, trail),
    paused: () => !app.isReady(),
    deliverReport: (ownerId, task) => {
      // 汇报落库后立刻尝试投递；主会话忙/未确认时留在 outbox，由 flushOutbox 退避重投。
      void agents.flushOutbox(ownerId, task.botId, task).catch(() => undefined)
      publishNotice(task.botId, 'completed', task.id)
    },
    onRecovered: () => {},
    onActivity: (ownerId, botId) => {
      sendToBotWindow(BOT_ENGINE_IPC.activityChanged, { ownerId, botId })
      sendToBotWindow(BOT_ENGINE_IPC.tasksChanged, { ownerId, botId })
    },
  })
  runtimeRef = runtime
  // 官方 runtime.start()：巡检定时器随引擎启动（30s 一跳），停机时随 stop() 关闭。
  runtime.start()

  // ── D3 主 Bot 服务 ──
  const service = createMainBotService(store, {
    // openSession 注入位：顺手把 per-bot 的 peerHost 注进会话
    //（MainBotServiceOptions.peerHost 是 service 级单例，只有一个 botId，接不了多 Bot）。
    openSession: (options: MainBotSessionOptions) => openBotSession(withPeerHost(options)),
    tasks,
    inbox,
    runtime: {
      ...runtime,
      // service 侧的例行方法改走 routine-ipc / 真裁剪；官方同样 `{...createTaskRuntime(), ...routines}`。
      runRoutine: (input: { owner?: string; bot?: string; plan?: { id?: string; revision?: number } }) =>
        routineRef.command(String(input.owner ?? owner), String(input.bot ?? ''), {
          action: 'run',
          id: String(input.plan?.id ?? ''),
          revision: Number(input.plan?.revision ?? 0),
        }),
      purgeRoutine: (ownerId: string, botId: string, planId: string) => purgeRoutineTasks(ownerId, botId, planId),
      recoverRoutineReport: (input: RoutineReportRecovery) => {
        const recovered = runtime.recoverRoutineReport(input)
        return recovered
      },
    },
    library,
    taskTools: [],
    // chatEvent=proma-bot:changed 对齐官方；官方把服务快照整体 sendToPromaBotWindow，
    // 这里裁剪成本地 BotWindowApp 需要的 {botId,preview,replyError,sourceLabel}。
    // 其中 sourceLabel（"消息来源标识"）是本地专有字段，官方 0.25.62 bundle 无此字段，保留供本地 UI 渲染。
    push: (entry) => sendToBotWindow(BOT_ENGINE_IPC.chatEvent, { botId: entry.bot?.id, preview: entry.preview, replyError: entry.replyError, sourceLabel: entry.sourceLabel }),
    pushActivity: (payload) => sendToBotWindow(BOT_ENGINE_IPC.activityChanged, payload),
    pushRunning: (payload) => sendToBotWindow(BOT_ENGINE_IPC.runningChanged, payload),
    pushLibrary: (botId) => sendToBotWindow(BOT_ENGINE_IPC.libraryChanged, { botId }),
    pushPeerCreated: (payload) => sendToBotWindow(BOT_ENGINE_IPC.peerCreated, payload),
    openBotWindow: (botId) => {
      openBotWindow({ botId })
    },
    onNotice: (notice) =>
      publishNotice(
        String((notice as { botId?: string }).botId ?? ''),
        ((notice as { kind?: NoticeKind }).kind ?? 'reply'),
        String((notice as { eventId?: string }).eventId ?? ''),
      ),
    skillPaths: [],
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  })
  serviceRef = service

  /** 用 sessionDir 反查 Bot，给这一轮会话配上正确的对等宿主。 */
  function withPeerHost(options: MainBotSessionOptions): MainBotSessionOptions {
    if (options.peerHost) return options
    const bot = store.list(owner).find((candidate) => store.dirs(owner, candidate.id).sessionDir === options.sessionDir)
    if (!bot) return options
    return { ...options, peerHost: peerHostFor(owner, bot.id) }
  }

  return {
    service,
    routine,
    tasks,
    library,
    notices,
    inbox,
    routineChangedChannel: ROUTINE_IPC_CHANNELS.changed,
    stop: () => {
      stopTicker()
      runtimeRef.stop?.()
      routine.close(owner)
      routine.flushClosed()
    },
  }
}
