/**
 * Bot 会话回合常量（Stage D 强行移植 · D2 会话核心链）
 *
 * 官方把这些常量散在打包后的 `init_public()` / `init_pi_session()` 里
 * （slice pi-session.ts L886-922、chat-items L20691-20697）。这里集中成本地
 * 单点定义，供 peer-delegation / pi-session / main-bot-session / main-bot-turn
 * 共用，避免模块初始化顺序造成的循环依赖。
 *
 * 语义与原值逐条对齐（值本身在官方 main.cjs 里是明文常量，可直接核对）：
 * - HIDDEN_TURN_MARK 是"隐藏轮次"前缀：以它开头的用户消息不渲染成气泡，
 *   也不被当作"用户亲口说话"（turn.userSpoke）的依据。
 * - TASK_MARKER / ROUTINE_MARKER 是任务与例行动作的汇报回投标记（D4/D5 生产，
 *   D2 只负责在投影与回合判定里识别）。
 */

/** 隐藏轮次前缀（official-main.cjs L20696 HIDDEN_TURN_MARK）。 */
export const HIDDEN_TURN_MARK = '<proma-hidden-turn>'

/** 创建者 Bot 转述的首任务前缀（slice pi-session L912 BOT_INITIAL_MARKER）。 */
export const BOT_INITIAL_MARKER = `${HIDDEN_TURN_MARK}<bot-initial>`

/** 新 Bot 自我介绍触发前缀（slice pi-session L913 BOT_INTRO_MARKER）。 */
export const BOT_INTRO_MARKER = `${HIDDEN_TURN_MARK}<bot-intro>`

/** 例行动作汇报回投前缀（slice pi-session L914 ROUTINE_MARKER）。 */
export const ROUTINE_MARKER = `${HIDDEN_TURN_MARK}<routine-report:`

/** 后台任务汇报回投前缀（slice pi-session L915 TASK_MARKER）。 */
export const TASK_MARKER = `${HIDDEN_TURN_MARK}<task-report:`

/** 这条用户文本是否是一次汇报回投（slice pi-session L916 isReportMarker）。 */
export function isReportMarker(text: string | undefined): boolean {
  return !!text && (text.startsWith(ROUTINE_MARKER) || text.startsWith(TASK_MARKER))
}

/** 拼汇报回投标记（slice pi-session L233 taskReportMarker）。 */
export function taskReportMarker(taskId: string, reportId: string, runId?: string): string {
  return runId
    ? `${ROUTINE_MARKER}${taskId}:${runId}:${reportId}>`
    : `${TASK_MARKER}${taskId}:${reportId}>`
}

/** 询问用户工具名（slice chat-items L20695 ASK_USER_TOOL）。 */
export const ASK_USER_TOOL = 'ask_user'

/** 中间回复工具名（slice pi-session L917 REPLY_USER_TOOL）。 */
export const REPLY_USER_TOOL = 'reply_user'

/** 保存 Bot 档案工具名（slice main-bot-session L223 PROFILE_TOOL）。 */
export const PROFILE_TOOL = 'update_bot'

/** 读取例行动作报告工具名（slice main-bot-session L100 READ_ROUTINE_REPORT 消费点）。 */
export const READ_ROUTINE_REPORT = 'read_routine_report'

/** 中间回复这类"只展示不进模型"的自定义消息类型（slice pi-session L918 INTERIM_REPLY）。 */
export const INTERIM_REPLY = 'proma-bot-interim-reply'

/** 对等 Bot 创建回执的自定义消息类型（slice pi-session L919 PEER_RECEIPT）。 */
export const PEER_RECEIPT = 'proma-bot-created'

/** 只有展示价值的自定义消息类型（slice pi-session L920 displayOnly）。 */
export function displayOnly(customType: string | undefined): boolean {
  return customType === PEER_RECEIPT || customType === INTERIM_REPLY
}

/** Bot 会话自动压缩开关环境变量（slice pi-session L908）。 */
export const BOT_AUTO_COMPACTION_ENV = 'PROMA_BOT_AUTO_COMPACTION'

/** 无法推断上下文窗口时的兜底窗口（slice pi-session L907 BOT_DEFAULT_CONTEXT_WINDOW）。 */
export const BOT_DEFAULT_CONTEXT_WINDOW = 1_000_000

/** 请求体超限的固定错误文本（slice pi-session L816 REQUEST_TOO_LARGE 消费点）。 */
export const REQUEST_TOO_LARGE = 'Request too large'

/** 上下文冷却中的固定错误文本（slice compaction-cooldown.ts COOLING_LIMIT）。 */
export const COOLING_LIMIT = 'Context cooling'

/**
 * 只对"本轮"有意义的工具集合：历史里的这些调用/结果在下一次请求前被剔除，
 * 否则模型会把上一轮的 reply_user / list_bots 当成本轮已经做过的事
 * （slice pi-session L921 currentOnlyTools）。
 */
export const CURRENT_ONLY_TOOLS: ReadonlySet<string> = new Set([
  REPLY_USER_TOOL,
  READ_ROUTINE_REPORT,
  'list_bots',
  'create_bot',
  'delegate_to_bot',
])
