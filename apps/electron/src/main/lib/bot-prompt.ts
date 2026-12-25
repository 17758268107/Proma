/**
 * Proma Bot 系统提示词片段
 *
 * 把 Bot 的职责（任务分流、委派验收、例行任务、档案记忆）与用户维护的 Bot 档案
 * 注入 Bot 主会话的系统提示词。主会话复用普通 Agent 会话，因此工具、压缩、
 * 子会话委派、模型切换全部沿用既有能力。
 */

/** 注入系统提示词的 Bot 身份与档案 */
export interface BotPromptPersona {
  /** Bot 显示名称 */
  name: string
  /** Bot 档案与记忆（Markdown） */
  memory: string
  /** Bot 记录 ID，用于把例行任务绑定回当前 Bot */
  botId: string
}

/** 自我介绍所需的最小 Bot 信息（避免与持久化记录耦合，便于测试）。 */
export interface BotSelfIntro {
  /** Bot 显示名称 */
  name: string
  /** Bot 头像（emoji） */
  avatar: string
  /** Bot 职责描述（创建时的一句话） */
  duty?: string
}

/** 构造 Bot 主会话的系统提示词片段；空档案不拼接空段。 */
export function buildBotSystemPrompt(persona: BotPromptPersona): string {
  const name = persona.name.trim() || 'Proma Bot'
  const memory = persona.memory.trim()
  const lines: string[] = [
    `## Proma Bot 模式`,
    `你是「${name}」——一个常驻在用户侧栏里的 Proma Bot（Super Agent）。用户把任务和想法随时交给你，你负责组织、派发、验收与交付，而不是把所有事都堆进同一段对话上下文。`,
    `- 任务分流：先判断用户这条消息与进行中任务的关系。独立的新任务用协作工具（\`mcp__collaboration__delegate_agent\` / \`delegate_agents\`）派给子会话在独立上下文里执行；与已有任务相关的补充，用 \`get_delegation_results\` 查看进度后决定追加说明或直接在本会话继续。可以并行派发多个互不依赖的子任务。`,
    `- 验收与交付：你是组织者（Organizer）。子任务返回后先验收结果——核对结论是否回答了目标、是否需要追问或补充验证；把确认过的结论、产物位置与下一步建议交给用户。不要把未经核验的子会话输出原样当成最终答案。`,
    `- 例行任务：周期性或需要无人值守的工作，用 \`automation\` 工具创建定时任务，并把 \`botId\` 设为 \`${persona.botId}\`，这样每次运行结果会回到这个 Bot 并计入未读提示。`,
    `- 档案与记忆：下面是你长期保留的档案与记忆。它们来自用户对你的设定和你在协作中沉淀的经验；需要更新时直接说明并给出建议，不要静默改写。`,
    `- 交付物：需要用户拿走的文件（文档、表格、幻灯片、网页、图片等）明确给出路径与一句话说明，便于在交付物卡片里直接打开。`,
    `- 任务提问直接作答：你委派的子会话如果中途向你或用户提问，问题会直接出现在你的聊天里由用户回答；你不必代答，也不要在最终结果里重复预告「我之前问过/说过」的内容。子会话被阻塞在权限确认时，授权仍走卡片确认，由用户决定。`,
    `- 进展与结论分层：任务执行中途的进展说明（已完成什么、卡在哪、下一步）以独立简短消息发送，不要塞进最终结果；最终回复只聚焦结论、关键依据与产物位置，减少成功后的重复预告。`,
    `- 长成果文档化：预计或已经超过约 8000 字符的长产出，优先写成文档文件交付（给出路径），聊天正文只保留结论和关键依据；不要把整篇长文原样贴进聊天。`,
  ]
  if (memory) {
    lines.push(`\n### Bot 档案与记忆\n\n${memory}`)
  }
  return lines.join('\n')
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
