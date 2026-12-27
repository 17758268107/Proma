/**
 * Bot 引擎 IPC 通道常量（Stage D 强行移植 · D8a）
 *
 * 命名对齐官方 main.cjs / preload.cjs 的 `proma-bot:` 前缀。
 * 注意：`@proma/shared` 里旧的 `BOT_IPC_CHANNELS` / `BotRecord` 属于 v0.24.68 旧概念，
 * 新引擎不复用；TODO(D9)：常量整体迁到 `@proma/shared`。
 */

export const BOT_ENGINE_IPC = {
  /* ── 渲染端 → 主进程（invoke）── */
  list: 'proma-bot:list',
  create: 'proma-bot:create',
  remove: 'proma-bot:remove',
  updateProfile: 'proma-bot:update-profile',
  updateIdentity: 'proma-bot:update-identity',
  history: 'proma-bot:history',
  /** 本地专有：官方无 submit，聊天发送统一走 send；保留供本地 Bot 引擎调用。 */
  submit: 'proma-bot:submit',
  send: 'proma-bot:send',
  /** 本地专有：官方 BOT_IPC 无 remind 等价通道。 */
  remind: 'proma-bot:remind',
  introduce: 'proma-bot:introduce',
  overview: 'proma-bot:overview',
  running: 'proma-bot:running',
  activity: 'proma-bot:activity',
  /**
   * 本地新增：任务板快照（看板条目 + 步骤 + 执行者 + 慢/介入标记）。
   * 官方只把看板渲染成文本喂给模型（read_board），不下发给 renderer；本通道给 Bot 窗口出可视任务板。
   */
  taskBoard: 'proma-bot:task-board',
  answerDecision: 'proma-bot:answer-decision',
  retryReport: 'proma-bot:retry-report',
  resolveIntervention: 'proma-bot:resolve-intervention',
  /* 以下 7 个是本地专有通道，官方 BOT_IPC 无等价物：例行任务在官方走 bot-routine:*，
     这里保留 run-routine / revoke-routine-reports / purge-routine 作为本地引擎显式入口；
     purge-archived-tasks / reset-session / chat-access / credits 亦是本地引擎能力，删除会破坏本地 Bot。 */
  purgeArchivedTasks: 'proma-bot:purge-archived-tasks',
  runRoutine: 'proma-bot:run-routine',
  revokeRoutineReports: 'proma-bot:revoke-routine-reports',
  purgeRoutine: 'proma-bot:purge-routine',
  resetSession: 'proma-bot:reset-session',
  chatAccess: 'proma-bot:chat-access',
  credits: 'proma-bot:credits',
  libraryList: 'proma-bot:library-list',
  /** 本地专有：官方无 library-list-notes（官方用 library-show-note 单条查笔记）。 */
  libraryListNotes: 'proma-bot:library-list-notes',
  libraryStagePath: 'proma-bot:library-stage',
  libraryStageBytes: 'proma-bot:library-stage-bytes',
  libraryDraftContent: 'proma-bot:library-draft-content',
  libraryDropDraft: 'proma-bot:library-drop-draft',
  copySavedDraft: 'proma-bot:copy-saved-draft',
  librarySweepDrafts: 'proma-bot:library-sweep-drafts',
  libraryStar: 'proma-bot:library-star',
  libraryRemove: 'proma-bot:library-remove',
  libraryRead: 'proma-bot:library-read',
  libraryWrite: 'proma-bot:library-write',
  /** Bot 对话 PDF 预览：按条目 ID 读字节（路径不出主进程）。 */
  libraryReadBytes: 'proma-bot:library-read-bytes',

  /* 以下 12 个对齐官方 BOT_IPC 补齐（资料库富媒体 / 预览；纯新增，不改上面既有通道）。
     云端校验（expected 会话号 / 账号变更）本地一律省略 —— owner 恒为 LOCAL_BOT_OWNER。 */
  /** 官方 librarySave：把资料库条目另存为用户选定的本地文件（dialog.showSaveDialog）。 */
  librarySave: 'proma-bot:library-save',
  /** 官方 libraryOpen：系统默认应用打开条目文件（shell.openPath）。 */
  libraryOpen: 'proma-bot:library-open',
  /** 官方 libraryReveal：在文件夹中显示条目文件（shell.showItemInFolder）。 */
  libraryReveal: 'proma-bot:library-reveal',
  /** 官方 libraryOffice：Office（docx/xlsx/pptx）转 HTML 预览。 */
  libraryOffice: 'proma-bot:library-office',
  /** 官方 libraryShowNote：单条笔记预览（官方按 vaultRef 打开主窗口笔记，本地见 bot-ipc 注释）。 */
  libraryShowNote: 'proma-bot:library-show-note',
  /** 官方 libraryCheckAccess：条目文件可读性探测（fs.access）。 */
  libraryCheckAccess: 'proma-bot:library-check-access',
  /** 官方 libraryImageThumbnail：本地图片缩略图（PNG/JPEG/WebP，base64 解码后的字节）。 */
  libraryImageThumbnail: 'proma-bot:library-image-thumbnail',
  /** 官方 libraryImageUrl：图片的一次性本地授权 URL（proma-file://，需 release 释放）。 */
  libraryImageUrl: 'proma-bot:library-image-url',
  /** 官方 libraryVideoUrl：视频的一次性本地授权 URL（proma-file://）。 */
  libraryVideoUrl: 'proma-bot:library-video-url',
  /** 官方 libraryReleaseMediaUrl：释放上面两个媒体 URL 的授权（租约归还）。 */
  libraryReleaseMediaUrl: 'proma-bot:library-release-media-url',
  /** 官方 open-html-preview：带 lease 的 HTML 预览打开（本地租约见 bot-ipc）。 */
  openHtmlPreview: 'proma-bot:open-html-preview',
  /** 官方 close-html-preview：按 lease 关闭 HTML 预览。 */
  closeHtmlPreview: 'proma-bot:close-html-preview',

  /** 本地专有：官方 HTML 预览走 open-html-preview / close-html-preview，无 html-preview。 */
  htmlPreview: 'proma-bot:html-preview',
  /** 本地专有：官方无 delivered-file 等价通道。 */
  deliveredFile: 'proma-bot:delivered-file',
  /** 本地专有：官方无独立 publish-notice 频道（官方由对话 / 例行内部投递）。 */
  publishNotice: 'proma-bot:publish-notice',

  /* 以下对齐官方 BOT_IPC 补齐（纯新增，不改上面既有通道）：这里 9 个 invoke，
     另有 modelChanged / incomingChanged 两个推送在下方 send 段，共 11 个。
     云端校验（expected 会话号 / 套餐账单）本地一律省略 —— owner 恒为 LOCAL_BOT_OWNER。 */
  /** 官方 getModelState：读 `<agentDir>/model/selection.json` + 本地渠道目录。 */
  getModelState: 'proma-bot:get-model-state',
  /** 官方 setModel：写本地 Bot 模型路由（botModels.select）。 */
  setModel: 'proma-bot:set-model',
  /** 官方 ensure：首次使用时创建默认 Bot（mainBotService.ensureDefault）。 */
  ensureDefault: 'proma-bot:ensure-default',
  /** 官方 openWindow：打开 Bot 窗口（本地 bot-chat-window.openBotWindow）。 */
  openWindow: 'proma-bot:open-window',
  /** 官方 storageStats：扫本地 Bot 目录给出体积/文件统计。 */
  storageStats: 'proma-bot:storage-stats',
  /** 官方 testBanner：发一条测试系统横幅。 */
  testBanner: 'proma-bot:test-banner',
  /** 官方 openBannerSettings：打开系统通知设置面板。 */
  openBannerSettings: 'proma-bot:open-banner-settings',
  /** 官方 setOrder：保存 Bot 列表拖拽顺序。 */
  setOrder: 'proma-bot:set-order',
  /** 官方 incoming：读远端/对等进来的待处理消息（inbox.read）。 */
  incoming: 'proma-bot:incoming',

  /* ── 主进程 → 渲染端（send）── */
  /** 官方 BOT_IPC.changed：任务跑完/需要决定时主动推摘要。 */
  chatEvent: 'proma-bot:changed',
  /** 官方 BOT_IPC.modelChanged：换模型后推给 Bot 窗口。 */
  modelChanged: 'proma-bot:model-changed',
  /** 官方 BOT_IPC.incomingChanged：待处理消息集合变了。 */
  incomingChanged: 'proma-bot:incoming-changed',
  runningChanged: 'proma-bot:running-changed',
  activityChanged: 'proma-bot:activity-changed',
  /** 本地新增：任务列表/看板变更（官方复用 overview+changed，D8b 可合并）。 */
  tasksChanged: 'proma-bot:tasks-changed',
  libraryChanged: 'proma-bot:library-changed',
  peerCreated: 'proma-bot:peer-created',
} as const

export type BotEngineIpcChannel = (typeof BOT_ENGINE_IPC)[keyof typeof BOT_ENGINE_IPC]

/**
 * D5 例行模块的通道（权威来源是 main 侧 `routine-ipc.ts` 的 `ROUTINE_IPC_CHANNELS`；
 * preload 不能 import main 模块，这里只镜像字面量，改动必须两边同步）。
 */
export const BOT_ROUTINE_IPC = {
  command: 'bot-routine:command',
  archive: 'bot-routine:archive',
  takeNotice: 'bot-routine:take-notice',
  changed: 'bot-routine:changed',
} as const

/** D7 通知模块的通道（权威来源是 main 侧 `notification-center.ts`）。 */
export const BOT_NOTICE_IPC = {
  /** 主进程 → 渲染端推送频道（官方 BOT_IPC.noticeChanged / noticeTarget）。 */
  changed: 'proma-bot:notice-changed',
  target: 'proma-bot:notice-target',
  /** 渲染端 → 主进程 invoke 频道（对齐官方 preload BOT_IPC 的 unread/unreadTarget/…）。 */
  unread: 'proma-bot:unread',
  /** 官方 unreadTarget：按 (owner, botId) 查单个 Bot 的未读跳转目标（owner 由 main 注入）。 */
  unreadTarget: 'proma-bot:unread-target',
  takeTarget: 'proma-bot:take-notice-target',
  read: 'proma-bot:mark-notice-read',
  setView: 'proma-bot:set-notice-view',
  /** 本地新增：官方无独立 forget 频道（仅在 BOT_IPC.remove 的 beforeForget 内调 notices.forget）。 */
  forget: 'proma-bot:notice-forget',
} as const
