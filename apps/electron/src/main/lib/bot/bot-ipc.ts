/**
 * Bot 引擎 IPC 注册（Stage D 强行移植 · D8a）
 *
 * 全工程唯一在顶层调用 `ipcMain.handle` 注册 bot 通道的模块。
 * 频道名来自 `src/types/bot/ipc.ts`（对齐官方 `proma-bot:` 前缀）+ D5 `ROUTINE_IPC_CHANNELS`
 * + D7 `NOTICE_*_CHANNEL`；不复用 `@proma/shared` 的旧 `BOT_IPC_CHANNELS`/`BotRecord`（v0.24.68 旧概念）。
 * TODO(D9)：常量迁到 `@proma/shared`，并补 frame/sender 校验。
 */

import { BrowserWindow, dialog, ipcMain } from 'electron'
import { accessSync, constants as fsConstants } from 'node:fs'
import { copyFile } from 'node:fs/promises'
import { getBotRuntime, type BotRuntimeAssembly } from './bot-runtime-assembly'
import { isTaskArchived } from './task-core'
import type { BoardEntry } from './bot-board'
import type { BotTask, BotTaskBoardSnapshot, TaskActivity, TaskBoardEntryRow, TaskBoardTaskRow } from '../../../types/bot/task'
import { ROUTINE_IPC_CHANNELS } from './routine-ipc'
import { BOT_ENGINE_IPC, BOT_NOTICE_IPC } from '../../../types/bot/ipc'
import { LIBRARY_ITEM_ID_PATTERN } from '../../../types/bot/proma-library'
import { LOCAL_BOT_OWNER } from './bot-quota'
import { botStore } from './bot-store'
import { openBotWindow, sendToBotWindow } from './bot-chat-window'
import { botModelRouteOfChoice, botModelSelect, botModelState } from './bot-model-route'
import { scanBotStorage, type BotStorageStats } from './storage-stats'
import { openBotNotificationSettings, testBotSystemBanner } from './banner-diagnostic'
import { getSettings } from '../settings-service'
import { convertOfficeToHtml } from '../file-preview-service'
import { registerPromaImagePath, registerPromaVideoPath, releasePromaMediaPath, getPreviewMimeType } from '../local-file-protocol'
import { createBotImageThumbnails } from './bot-doc-preview'
import { openBotHtmlGuest, closeBotHtmlGuest } from './html-guest'
import { createHtmlPackageStore } from './html-package-store'
import { createHtmlPackageLoader } from './html-package-loader'

/** 在飞的存储扫描（官方 desktop-ipc 的 pendingStorage：连点设置页只扫一次盘）。 */
let pendingStorage: Promise<BotStorageStats> | undefined

/** 与既有 handler 同一套参数校验（官方 requireBotId 的本地版）。 */
function requireBotId(botId: unknown): string {
  if (typeof botId !== 'string' || !botId) throw new Error('缺少 Bot 标识，请重新打开 Proma Bot。')
  return botId
}

/**
 * 任务板快照（b6）：把任务卡 + 看板条目 + 活动条折算成渲染端可直接画的结构。
 *
 * 只出可见文本与状态枚举：任务目录、角色会话目录、看板 payload 原始 JSON 一律不出 main。
 * 步骤是否「卡住」不在这里判——renderer 结合执行者与看板条目自己推（纯函数、可单测）。
 */
async function buildTaskBoard(runtime: Pick<BotRuntimeAssembly, 'tasks' | 'service'>, owner: string, botId: string): Promise<BotTaskBoardSnapshot> {
  const now = Date.now()
  const activityRows = new Map<string, TaskActivity & { id?: string }>()
  for (const row of (await runtime.service.activity(owner, botId))?.tasks ?? []) {
    const id = (row as { id?: unknown }).id
    if (typeof id === 'string') activityRows.set(id, row as TaskActivity & { id?: string })
  }
  const tasks = runtime.tasks
    .list(owner, botId)
    .filter((task) => !isTaskArchived(task, now))
    .slice(0, BOARD_TASK_LIMIT)
  return {
    botId,
    now,
    tasks: tasks.map((task) => taskBoardRow(runtime.tasks, owner, botId, task, activityRows.get(task.id))),
  }
}

/** 单张任务卡 → 任务板一行：步骤原样、执行者取必要字段、看板条目折成可见文本。 */
function taskBoardRow(
  tasks: BotRuntimeAssembly['tasks'],
  owner: string,
  botId: string,
  task: BotTask,
  activity: (TaskActivity & { id?: string }) | undefined,
): TaskBoardTaskRow {
  const board = tasks
    .entries(owner, botId, task.id)
    .slice(-BOARD_ENTRY_LIMIT)
    .map((entry): TaskBoardEntryRow | null => {
      const text = boardEntryText(entry)
      if (!text) return null
      const by = BOARD_BY_LABELS[entry.by] ?? (/^sub_/.test(entry.by) ? '执行者' : entry.by)
      const agentId = 'agentId' in entry ? entry.agentId : undefined
      return {
        kind: entry.kind,
        by,
        at: entry.at,
        text,
        ...(agentId ? { agentId } : {}),
      }
    })
    .filter((entry): entry is TaskBoardEntryRow => entry !== null)
  return {
    id: task.id,
    title: task.title || task.goal.slice(0, 40) || '未命名任务',
    goal: task.goal.slice(0, 200),
    status: task.status,
    ...(task.lane ? { lane: task.lane } : {}),
    brief: task.brief,
    steps: task.steps.map((step) => ({ id: step.id, title: step.title, status: step.status, dependsOn: step.dependsOn })),
    subagents: task.subagents.map((agent) => ({
      id: agent.id,
      label: agent.label,
      ...(agent.role ? { role: agent.role } : {}),
      stepId: agent.stepId,
      status: agent.status,
      startedAt: agent.startedAt,
      ...(agent.endedAt ? { endedAt: agent.endedAt } : {}),
      ...(agent.inquiryId ? { inquiryId: agent.inquiryId } : {}),
    })),
    board,
    interventions: task.interventions,
    interventionLimit: task.interventionLimit,
    slow: activity?.phase === 'slow',
    ...(activity?.line ? { activityLine: activity.line } : {}),
    ...(activity?.phase ? { activityPhase: activity.phase } : {}),
    ...(task.progress ? { progressPercent: task.progress.percent, progressNote: task.progress.note } : {}),
    ...(task.wait
      ? {
          wait: {
            kind: task.wait.kind,
            question: task.wait.question,
            ...(task.wait.options?.length ? { options: task.wait.options } : {}),
            waitingSince: task.wait.waitingSince,
          },
        }
      : {}),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    lastMeaningfulAt: task.lastMeaningfulAt,
    ...(task.result ? { result: task.result.slice(0, 2000) } : {}),
    ...(task.error ? { error: task.error.slice(0, 500) } : {}),
  }
}


/**
 * 看板条目作者（`by`）的中文标签；renderer 靠它区分负责人 / 执行者 / 系统的归因。
 * 官方 by 取值：organizer / system / pacer / 执行者 agentId（sub_xxxxxxxx）；保留旧别名兼容。
 */
const BOARD_BY_LABELS: Record<string, string> = {
  organizer: '负责人',
  subagent: '执行者',
  supervisor: '监督者',
  pacer: '巡检',
  system: '系统',
}

const BOARD_STEP_MARKS: Record<string, string> = { todo: '○', ongoing: '▶', done: '✓', failed: '✕' }
const BOARD_SUBAGENT_STATUS: Record<string, string> = {
  running: '在跑',
  done: '完成',
  failed: '失败',
  stopped: '已停止',
  interrupted: '已中断',
}

/** 单次快照最多带多少条任务 / 多少条看板条目，避免把整个任务目录倒给 renderer。 */
const BOARD_TASK_LIMIT = 40
const BOARD_ENTRY_LIMIT = 30

function boardText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 看板条目 → 一行可见文本（官方扁平条目：kind/at/by 与各 kind 的字段都在顶层）。
 * 只认官方 7 种 kind（plan/member/finding/blocker/decision/progress/done）；
 * 绝不把原始 JSON 或任务目录路径透给渲染端。
 */
function boardEntryText(entry: BoardEntry): string {
  if (entry.kind === 'plan') {
    return entry.steps
      .map((step) => {
        const title = boardText(step.title)
        if (!title) return ''
        return `${BOARD_STEP_MARKS[step.status] ?? ''}${title}`
      })
      .filter(Boolean)
      .join(' → ')
      .slice(0, 300)
  }
  if (entry.kind === 'member') {
    const label = boardText(entry.label)
    if (!label) return ''
    const status = BOARD_SUBAGENT_STATUS[entry.status] ?? boardText(entry.status)
    return status ? `${label}·${status}` : label
  }
  if (entry.kind === 'progress') {
    const note = boardText(entry.note)
    return `${entry.percent}%${note ? ` · ${note}` : ''}`.slice(0, 400)
  }
  if (entry.kind === 'done') return boardText(entry.result).slice(0, 400)
  return boardText(entry.text).slice(0, 400)
}

let registered = false

/**
 * 注册 Bot 引擎 IPC。
 *
 * 单用户本地版：owner 恒为 `LOCAL_BOT_OWNER`，渲染端不需要（也不能）自带 ownerId。
 * TODO(D9)：多账号时在 caller 里解析真实 owner。
 */
export function registerBotIpc(): void {
  if (registered) return
  registered = true
  const owner = LOCAL_BOT_OWNER
  // service 内部用的就是同一个 botStore 单例（createMainBotService 默认参数），这里直接取用。
  const store = botStore
  const { service, routine, notices, inbox, tasks } = getBotRuntime()

  const call = <T extends unknown[], R>(channel: string, handler: (...args: T) => R | Promise<R>): void => {
    ipcMain.handle(channel, (_event, ...args: unknown[]) => handler(...(args as T)))
  }

  /**
   * 与 `call` 同一套注册，但把 `IpcMainInvokeEvent` 透给 handler。
   * 资料库富媒体 / 预览那批官方 handler 要用 `event.sender` 定位窗口、校验来源帧，
   * 故新增本 helper；既有 `call` 与既有通道的行为完全不变。
   */
  const callEvent = <T extends unknown[], R>(
    channel: string,
    handler: (event: Electron.IpcMainInvokeEvent, ...args: T) => R | Promise<R>,
  ): void => {
    ipcMain.handle(channel, (event, ...args: unknown[]) => handler(event, ...(args as T)))
  }

  // ── Bot 档案 / 对话 / 额度 ──
  call(BOT_ENGINE_IPC.list, () => service.list(owner))
  call(BOT_ENGINE_IPC.create, (input: unknown) => service.create(owner, input as never))
  // 官方在 remove 的 beforeForget 里一次性联动清理待处理气泡 / 例行 / 通知（云侧还有
  // forgetConnections、deleteBotPlans、broadcastPlanningChanged，本地无云会话不做）。
  // 渲染端只能通过 IPC 传纯数据（函数不可序列化），故 removal 的钩子全在服务端注入。
  call(BOT_ENGINE_IPC.remove, (botId: string, _removal?: unknown) => {
    const id = requireBotId(botId)
    return service.remove(owner, id, {
      beforeForget() {
        inbox.remove(owner, id)
        routine.forget(owner, id)
        notices.forget(owner, id)
      },
    })
  })
  call(BOT_ENGINE_IPC.updateProfile, (botId: string, profile: unknown) => service.updateProfile(owner, botId, profile as never))
  call(BOT_ENGINE_IPC.updateIdentity, (botId: string, identity: unknown) => service.updateIdentity(owner, botId, identity as never))
  call(BOT_ENGINE_IPC.history, (botId: string, request: unknown, known: unknown) => service.history(owner, botId, request, known))
  call(BOT_ENGINE_IPC.submit, (botId: string, text: string, draftIds?: string[], autoCaption?: boolean) =>
    service.submit(owner, botId, text, draftIds ?? [], !!autoCaption),
  )
  call(BOT_ENGINE_IPC.send, (botId: string, text: string, draftIds?: string[], route?: unknown, autoCaption?: boolean) =>
    service.send(owner, botId, text, draftIds ?? [], route as never, !!autoCaption),
  )
  call(BOT_ENGINE_IPC.remind, (botId: string, claim: unknown, route?: unknown) => service.remind(owner, botId, claim as never, route as never))
  call(BOT_ENGINE_IPC.introduce, (botId: string, route?: unknown) => service.introduce(owner, botId, route as never))
  call(BOT_ENGINE_IPC.overview, () => service.overview(owner))
  call(BOT_ENGINE_IPC.running, () => service.running(owner))
  call(BOT_ENGINE_IPC.activity, (botId: string) => service.activity(owner, botId))
  // 任务板快照：Bot 窗口的任务板面板专用；Bot 已删除时 store.get 会抛错，渲染端按「Bot 不可用」降级。
  call(BOT_ENGINE_IPC.taskBoard, (botId: string) => {
    const id = requireBotId(botId)
    store.get(owner, id)
    return buildTaskBoard({ tasks, service }, owner, id)
  })
  call(BOT_ENGINE_IPC.answerDecision, (botId: string, taskId: string, requestId: string, answer: unknown) =>
    service.answerDecision(owner, botId, taskId, requestId, answer as never),
  )
  call(BOT_ENGINE_IPC.retryReport, (botId: string, taskId: string, reportId: string) => service.retryReport(owner, botId, taskId, reportId))
  call(BOT_ENGINE_IPC.resolveIntervention, (botId: string, taskId: string, requestId: string, allow: unknown) =>
    service.resolveIntervention(owner, botId, taskId, requestId, !!allow),
  )
  call(BOT_ENGINE_IPC.purgeArchivedTasks, (botId: string, before: number) => service.purgeArchivedTasks(owner, botId, before))
  call(BOT_ENGINE_IPC.runRoutine, (input: Record<string, unknown>) =>
    service.runRoutine({ ...input, owner, bot: String(input?.bot ?? input?.botId ?? '') } as never),
  )
  call(BOT_ENGINE_IPC.revokeRoutineReports, (botId: string, planId: string) => service.revokeRoutineReports(owner, botId, planId))
  call(BOT_ENGINE_IPC.purgeRoutine, (botId: string, planId: string) => service.purgeRoutine(owner, botId, planId))
  call(BOT_ENGINE_IPC.resetSession, () => service.resetSession())
  call(BOT_ENGINE_IPC.chatAccess, (botId: string) => service.chatAccess(owner, botId))
  call(BOT_ENGINE_IPC.credits, (botId: string) => service.remainingCredits(owner, botId))

  // ── 资料库 ──
  call(BOT_ENGINE_IPC.libraryList, (botId: string) => service.libraryList(botId))
  call(BOT_ENGINE_IPC.libraryListNotes, (botId: string) => service.libraryListNotes(botId))
  call(BOT_ENGINE_IPC.libraryStagePath, (botId: string, srcPath: string) => service.libraryStagePath(botId, srcPath))
  call(BOT_ENGINE_IPC.libraryStageBytes, (botId: string, bytes: Uint8Array, name: string, mimeType: string) =>
    service.libraryStageBytes(botId, bytes, name, mimeType),
  )
  call(BOT_ENGINE_IPC.libraryDraftContent, (botId: string, draftId: string) => service.libraryDraftContent(botId, draftId))
  call(BOT_ENGINE_IPC.libraryDropDraft, (botId: string, draftId: string) => service.libraryDropDraft(owner, botId, draftId))
  call(BOT_ENGINE_IPC.copySavedDraft, (botId: string, draftId: string) => service.copySavedDraft(owner, botId, draftId))
  call(BOT_ENGINE_IPC.librarySweepDrafts, (botId: string, keep?: string[], olderThanMs?: number) => service.librarySweepDrafts(owner, botId, keep, olderThanMs))
  call(BOT_ENGINE_IPC.libraryStar, (botId: string, itemId: string, value: boolean) => service.libraryStar(botId, itemId, value))
  call(BOT_ENGINE_IPC.libraryRemove, (botId: string, itemId: string) => service.libraryRemove(botId, itemId))
  call(BOT_ENGINE_IPC.libraryRead, (botId: string, itemId: string) => service.libraryRead(botId, itemId))
  call(BOT_ENGINE_IPC.libraryReadBytes, (botId: string, itemId: string) => service.libraryReadBytes(botId, itemId))
  call(BOT_ENGINE_IPC.libraryWrite, (botId: string, itemId: string, content: string) => service.libraryWrite(botId, itemId, content))
  call(BOT_ENGINE_IPC.htmlPreview, (botId: string, itemId: string, force?: boolean) => service.htmlPreview(botId, itemId, !!force))
  call(BOT_ENGINE_IPC.deliveredFile, (botId: string, itemId: string) => service.deliveredFile(botId, itemId))
  call(BOT_ENGINE_IPC.publishNotice, (notice: Record<string, unknown>) => service.publishNotice(notice))

  // ── 官方补齐：资料库富媒体 / 预览（另存、打开、定位、Office、笔记、缩略图、媒体租约、HTML 预览）──
  // 官方靠 checkBotCaller + expected 云会话号 + getCloudSessionRevision 反复复检；
  // 本地单用户没有云会话，复检只剩「Bot/条目还在不在、路径有没有被换掉」，见下面 authorized*。
  const thumbnails = createBotImageThumbnails()
  /** 官方 officePending：同一文件并发预览只转一次。 */
  const officePending = new Map<string, Promise<{ html: string; htmlUrl?: string } | null>>()
  /**
   * 官方 open-html-preview 的 load 源：把资料库条目解析成 html-guest 需要的离线包文件表。
   * itemPath/isArchive 复用 deliveredFile 的授权+状态复检；loader 在本地无 worker 文件时
   * 自动降级为进程内解析（见 html-package-loader.ts）。
   */
  const htmlPackages = createHtmlPackageStore({
    itemPath: (botId, itemId) => service.deliveredFile(botId, itemId).path,
    isArchive: (botId, itemId) => service.deliveredFile(botId, itemId).name.toLowerCase().endsWith('.html.zip'),
    loader: createHtmlPackageLoader(),
  })

  /** 条目 ID 校验（官方 /^lib_[0-9a-f]{8}$/，与本地 library-store 同一常量）。 */
  const requireItemId = (itemId: unknown): string => {
    if (typeof itemId !== 'string' || !LIBRARY_ITEM_ID_PATTERN.test(itemId)) throw new Error('无效的资料库条目。')
    return itemId
  }

  /** 官方 authorizedDocument 本地版：Bot 存在 + 条目已交付（deliveredFile 自带 deletedAt/状态校验）。 */
  const authorizedDocument = (botId: unknown, itemId: unknown): { name: string; path: string } => {
    const id = requireBotId(botId)
    const item = requireItemId(itemId)
    store.get(owner, id)
    return service.deliveredFile(id, item)
  }

  /** 官方 authorizedMedia 本地版：条目 → 本地文件 + 媒体 MIME 校验 + 越权复检闭包。 */
  const authorizedMedia = (sender: Electron.WebContents, botId: unknown, itemId: unknown, kind: 'image' | 'video') => {
    const id = requireBotId(botId)
    const item = requireItemId(itemId)
    store.get(owner, id)
    const { name, path } = service.deliveredFile(id, item)
    const mimeType = getPreviewMimeType(name)
    if (!mimeType.startsWith(`${kind}/`)) throw new Error('文件与预览类型不匹配，请下载原件检查格式。')
    return {
      path,
      mimeType,
      windowId: sender.id,
      /** serve/回传前复检：窗口未销毁、Bot 未删、条目路径未被替换。 */
      isAuthorized: (): boolean => {
        if (sender.isDestroyed()) return false
        try {
          store.get(owner, id)
          return service.deliveredFile(id, item).path === path
        } catch {
          return false
        }
      },
    }
  }

  /** 官方 `event.senderFrame === event.sender.mainFrame`（老类型里 senderFrame 可能缺省，缺省视作顶层帧）。 */
  const isMainFrame = (event: Electron.IpcMainInvokeEvent): boolean => {
    const frame = (event as { senderFrame?: unknown }).senderFrame
    return frame === undefined || frame === event.sender.mainFrame
  }

  /** 官方 librarySave：另存为到用户选的路径；期间条目被换掉就报「文件已变化」。 */
  callEvent(BOT_ENGINE_IPC.librarySave, async (event, botId: string, itemId: string) => {
    const file = authorizedDocument(botId, itemId)
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) throw new Error('无法保存文件。')
    const result = await dialog.showSaveDialog(win, { defaultPath: file.name })
    if (result.canceled || !result.filePath) return
    if (authorizedDocument(botId, itemId).path !== file.path) throw new Error('文件已变化。')
    if (result.filePath !== file.path) await copyFile(file.path, result.filePath)
  })
  call(BOT_ENGINE_IPC.libraryOpen, (botId: string, itemId: string) => service.libraryOpen(requireBotId(botId), requireItemId(itemId)))
  call(BOT_ENGINE_IPC.libraryReveal, (botId: string, itemId: string) => service.libraryReveal(requireBotId(botId), requireItemId(itemId)))

  /** 官方 libraryOffice：Office → HTML；转完再复检条目没被替换。 */
  call(BOT_ENGINE_IPC.libraryOffice, async (botId: string, itemId: string) => {
    const file = authorizedDocument(botId, itemId)
    if (!/\.(?:docx|xlsx|pptx)$/i.test(file.path)) throw new Error('不是支持的 Office 文件。')
    let pending = officePending.get(file.path)
    if (!pending) {
      pending = convertOfficeToHtml(file.path)
        .then((converted) => (converted ? { html: converted.html, ...(converted.htmlUrl ? { htmlUrl: converted.htmlUrl } : {}) } : null))
        .finally(() => officePending.delete(file.path))
      officePending.set(file.path, pending)
    }
    const result = await pending
    authorizedDocument(botId, itemId)
    return result
  })

  /**
   * 官方 libraryShowNote：官方 `showNote(authorize, signal)` 会把笔记送到 Obsidian
   * vault 主窗口查看器，并在打开前后反复 `checkAccess()`（比对 vaultId/configuredAt/
   * relativePath）确认原笔记没被换掉。本地没有 vaultRef，也没有主窗口笔记查看器，
   * 这里保留官方语义：授权复检 → 确认是 Markdown 笔记 → 读盘返回可渲染内容 →
   * 读盘后再次复检条目未被替换（对齐官方 checkAccess），条目被换就报「原笔记已变化，请重新打开。」。
   */
  call(BOT_ENGINE_IPC.libraryShowNote, (botId: string, itemId: string) => {
    const id = requireBotId(botId)
    const item = requireItemId(itemId)
    const note = authorizedDocument(id, item)
    if (!/\.md$/i.test(note.name)) throw new Error('此文件不是本地笔记。')
    const content = service.libraryRead(id, item)
    if (authorizedDocument(id, item).path !== note.path) throw new Error('原笔记已变化，请重新打开。')
    return { name: note.name, path: note.path, content: content.toString('utf8') }
  })

  /** 官方 libraryCheckAccess：条目授权后做一次可读探测（fs.access R_OK），失败按 IPC 错误抛出。 */
  call(BOT_ENGINE_IPC.libraryCheckAccess, (botId: string, itemId: string) => {
    accessSync(authorizedDocument(botId, itemId).path, fsConstants.R_OK)
  })

  /** 官方 libraryImageThumbnail：本地缩略图；回传前复检，防止读盘期间条目被换。 */
  callEvent(BOT_ENGINE_IPC.libraryImageThumbnail, async (event, botId: string, itemId: string) => {
    const media = authorizedMedia(event.sender, botId, itemId, 'image')
    const thumbnail = await thumbnails.get(media.path, media.mimeType)
    return media.isAuthorized() ? thumbnail : null
  })

  /** 官方 libraryImageUrl：把条目注册成带 media 授权的富媒体地址，协议每请求复检授权后再回源。 */
  callEvent(BOT_ENGINE_IPC.libraryImageUrl, (event, botId: string, itemId: string) => {
    const image = authorizedMedia(event.sender, botId, itemId, 'image')
    return registerPromaImagePath(image.path, image)
  })

  /** 官方 libraryVideoUrl：同 image-url，另带 videoOrigin（当前窗口主帧 origin）做 CORS 闸门。 */
  callEvent(BOT_ENGINE_IPC.libraryVideoUrl, (event, botId: string, itemId: string) => {
    const video = authorizedMedia(event.sender, botId, itemId, 'video')
    return registerPromaVideoPath(video.path, video, event.sender.mainFrame.origin)
  })

  /** 官方 libraryReleaseMediaUrl：顶层帧 + 当初拿地址的那个窗口，才允许归还富媒体授权。 */
  callEvent(BOT_ENGINE_IPC.libraryReleaseMediaUrl, (event, url: string) => {
    if (!isMainFrame(event) || typeof url !== 'string') return
    releasePromaMediaPath(url, event.sender.id)
  })

  /**
   * 官方 open-html-preview：把 HTML 条目挂进该窗口的隔离 guest（<webview> + per-tabId partition
   * 的 proma-file 拦截）。D8 已用 bot-chat-window 的 bindBrowserGuestHost + 本文件
   * html-guest.openBotHtmlGuest 真接线，官方逐字语义：owner=发送方窗口 → AbortController
   * （窗口关闭即 abort）→ authorized 每次 serve 前复检条目未换 → openBotHtmlGuest 解析离线包、
   * 装护栏、挂载 guest，返回 { tabId }（与官方一致，不再有 url/iframe 分支）。
   */
  callEvent(BOT_ENGINE_IPC.openHtmlPreview, (event, botId: string, itemId: string, lease: string) => {
    const file = authorizedDocument(botId, itemId)
    if (typeof lease !== 'string' || !/^[a-f0-9-]{36}$/.test(lease)) throw new Error('预览请求无效。')
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (!owner || event.sender !== owner.webContents) throw new Error('预览请求无效。')
    const id = requireBotId(botId)
    const item = requireItemId(itemId)
    // 官方 authorized：本地无云会话，只剩「条目还在 + 路径未被替换」。
    const authorized = (): boolean => {
      try {
        return authorizedDocument(id, item).path === file.path
      } catch {
        return false
      }
    }
    // 官方用 getCloudSessionSignal()（登录切换即 abort）；本地无云会话，用窗口生命周期代替。
    const controller = new AbortController()
    const onClose = (): void => controller.abort()
    owner.once('closed', onClose)
    const load = htmlPackages.htmlPreview(id, item)
    return openBotHtmlGuest(owner, lease, load, authorized, controller.signal).finally(() => {
      if (!owner.isDestroyed()) owner.removeListener('closed', onClose)
    })
  })

  /** 官方 close-html-preview：顶层帧 + owner 窗口主帧，按 lease 关闭（lease 匹配当前活跃预览才关）。 */
  callEvent(BOT_ENGINE_IPC.closeHtmlPreview, (event, lease: string) => {
    if (!isMainFrame(event) || typeof lease !== 'string') return
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (!owner || event.sender !== owner.webContents) return
    closeBotHtmlGuest(owner, lease)
  })

  // ── 官方补齐：模型路由 / 窗口 / 存储 / 横幅 / 排序 / 待处理 ──
  // 官方这些 handler 都带 `expected`（云会话号）+ noticeOwner 校验，本地 owner 固定，
  // 参数位从 botId 开始；其余语义（返回值形状、推送时机）逐条对齐官方 desktop-ipc。
  call(BOT_ENGINE_IPC.getModelState, (botId?: string) =>
    botModelState(owner, botId === undefined ? undefined : store.dirs(owner, requireBotId(botId)).agentDir),
  )
  call(BOT_ENGINE_IPC.setModel, (botId: string, choice: unknown) => {
    const id = requireBotId(botId)
    const state = botModelSelect(owner, store.dirs(owner, id).agentDir, choice)
    // selection.json 是官方落点；本地对话读的是档案 modelRoute，这里同步一次让它立即生效。
    if (state.current) store.setModelRoute(owner, id, botModelRouteOfChoice(state.current))
    sendToBotWindow(BOT_ENGINE_IPC.modelChanged)
    return state
  })
  call(BOT_ENGINE_IPC.ensureDefault, () => service.ensureDefault(owner))
  call(BOT_ENGINE_IPC.openWindow, (botId?: string) => {
    // 官方返回 openPromaBotWindow 的结果（void）；本地窗口对象不可跨 IPC 序列化，故不回传。
    openBotWindow(botId === undefined ? {} : { botId: requireBotId(botId) })
  })
  call(BOT_ENGINE_IPC.storageStats, async () => {
    if (!pendingStorage) {
      pendingStorage = scanBotStorage(owner).finally(() => {
        pendingStorage = undefined
      })
    }
    return pendingStorage
  })
  call(BOT_ENGINE_IPC.testBanner, async () => {
    if (!getSettings().notificationsEnabled) throw new Error('请先在「通用」中开启桌面通知。')
    return testBotSystemBanner()
  })
  call(BOT_ENGINE_IPC.openBannerSettings, () => openBotNotificationSettings())
  call(BOT_ENGINE_IPC.setOrder, (ids: unknown) => {
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || !id)) throw new Error('排序参数无效。')
    store.setOrder(owner, ids as string[])
  })
  call(BOT_ENGINE_IPC.incoming, () => inbox.read(owner))

  // ── 例行（D5 routine-ipc 自带的 handler 表，owner 由 main 注入）──
  routine.register((channel, handler) => {
    if (channel === ROUTINE_IPC_CHANNELS.changed) return // 推送频道，不接受渲染端调用
    ipcMain.handle(channel, (_event, ...args: unknown[]) => handler(owner, ...(args as never[])) as never)
  })

  // ── 通知（D7）──
  // NOTICE_CHANGED_CHANNEL / NOTICE_TARGET_CHANNEL 是主进程 → 渲染端的推送频道，
  // 由 notification-center 的 broadcast 发；这里只注册查询/回执用的 invoke 频道。
  call(BOT_NOTICE_IPC.unread, () => notices.unread(owner))
  // 对齐官方 unreadTarget：按 botId 取单个未读跳转目标，缺省 null（owner 本地固定）。
  call(BOT_NOTICE_IPC.unreadTarget, (botId: string) => notices.unreadTargets(owner)[botId] ?? null)
  call(BOT_NOTICE_IPC.takeTarget, () => notices.takeTarget(owner))
  call(BOT_NOTICE_IPC.read, (botId: string, through: number) => notices.read(owner, botId, through))
  call(BOT_NOTICE_IPC.setView, (botId: string | null) => {
    notices.setView(owner, botId)
  })
  call(BOT_NOTICE_IPC.forget, (botId: string) => notices.forget(owner, botId))
}
