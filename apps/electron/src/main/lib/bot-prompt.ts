/**
 * Bot 相关文案。
 *
 * Bot 主会话本身已由三层引擎（main-bot-service）承担；这里只剩协作派活链路里
 * 「新建 Bot」时的自我介绍文案。
 */

/** 自我介绍所需的最小 Bot 信息（避免与持久化记录耦合，便于测试）。 */
export interface BotSelfIntro {
  /** Bot 显示名称 */
  name: string
  /** Bot 头像（emoji） */
  avatar: string
  /** Bot 职责描述（创建时的一句话） */
  duty?: string
}

/**
 * 构造 Bot 创建后的自我介绍文案（由 Main 在创建 Bot 后向用户发送）。
 *
 * 包含问好、职责说明与进入对话的入口语义：用户在侧栏 Bot 区点击该 Bot 即可开始对话。
 */
export function buildBotSelfIntroduction(bot: BotSelfIntro): string {
  const name = bot.name.trim() || 'Proma Bot'
  const duty = bot.duty?.trim()
  const dutyLine = duty ? `\n我的职责是：${duty}。` : ''
  return [
    `你好！我是「${name}」${bot.avatar}，你的专属 Proma Bot。${dutyLine}`,
    `我已经准备好了专属工作区与主会话。随时把任务交给我，我会拆给子会话独立执行并验收结果。`,
    `进入对话：在左侧 Bot 区点击「${name}」${bot.avatar} 即可直接和我聊。`,
  ].join('\n')
}
