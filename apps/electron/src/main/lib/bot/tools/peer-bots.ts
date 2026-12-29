/**
 * 对等 Bot 工具真实现（Stage D 强行移植 · D6 工具层）
 *
 * 官方 slice `src/main/lib/bot/tools/peer-bots.ts` 逐行反推。与 D2 的桩
 * （`../peer-bots.ts`，返回空数组）**并存不覆盖**：这里实现同样的三个工具
 * list_bots / create_bot / delegate_to_bot，消费 D2 已定型的 `PeerToolHost`
 * 接口（list/create/handoff/delegate/assertCurrent/botId），保持接口不变。
 * 要点：
 *  - 同一轮 claims 去重：一个名字只建一次、一个目标只投一次；
 *  - profile 严格校验（对齐官方 parseProfile L47695：name/description/
 *    instructions 逐字段 trim + 长度上限，color/shape 必须在枚举内）；
 *  - 回复里的 Bot 名称一律用 botReferenceMarkdown（peer-receipt.ts），
 *    不手写 ID 文本；
 *  - host 能力缺失（未装配）时抛明确提示，不静默。
 */

import { BOT_COLORS, BOT_LIMITS, BOT_SHAPES } from '../../../../types/bot/proma-bot'
import type { BotIdentity, BotProfile, PromaBot } from '../../../../types/bot/proma-bot'
import {
  peerCreateSchema, peerDelegateSchema,
} from '../peer-bots'
import { PEER_TOOL_NAMES } from '../peer-bots'
import type { PeerToolHost } from '../peer-bots'
import { botReferenceMarkdown } from '../peer-receipt'
import { readDelegation } from '../peer-delegation'
import type { BotToolDefinition } from '../main-bot-session'

/** 官方 parseProfile（main.cjs L47695-47715）逐字段校验。 */
export function parseProfile(identity: BotIdentity, profile: BotProfile): { identity: Required<BotIdentity>; profile: BotProfile } {
  const name = typeof identity?.name === 'string' ? identity.name.trim() : ''
  if (!name || name.length > BOT_LIMITS.name) throw new Error('Bot 名称不合法。')
  if (!identity.color || !BOT_COLORS.includes(identity.color)) throw new Error('Bot 颜色不合法。')
  if (!identity.shape || !BOT_SHAPES.includes(identity.shape)) throw new Error('Bot 外形不合法。')
  if (typeof profile?.description !== 'string' || !profile.description.trim() || profile.description.length > BOT_LIMITS.description) {
    throw new Error('Bot 职责说明不合法。')
  }
  if (typeof profile?.instructions !== 'string' || !profile.instructions.trim() || profile.instructions.length > BOT_LIMITS.instructions) {
    throw new Error('Bot 工作指令不合法。')
  }
  return { identity: { name, color: identity.color, shape: identity.shape }, profile: { description: profile.description.trim(), instructions: profile.instructions.trim() } }
}

/** 官方 parseAnswer（main.cjs L48104-48113）：委托文本校验。 */
export function parseAnswer(text: unknown): string {
  if (typeof text !== 'string' || !text.trim() || text.length > BOT_LIMITS.answer) {
    throw new Error('委托内容不能为空，且不能超过 Bot 回答长度上限。')
  }
  return text.trim()
}

function textResult(value: unknown) {
  return { content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value) }], details: {} }
}

/** D2 桩同位的真实现：签名保持 createPeerTools(host)。 */
export function createPeerTools(host: PeerToolHost): BotToolDefinition[] {
  const claims = new Set<string>()
  const visible = () => host.list().filter((bot) => bot.pendingRemoval !== true)
  return [
    {
      name: PEER_TOOL_NAMES.listBots,
      label: '列出同级 Bot',
      description: '列出本账号里可用的同级 Bot（id、名称、职责）。创建或委托前必须先用它查现状，绝不凭记忆写 ID。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute() {
        host.assertCurrent()
        const bots = visible()
          .filter((bot) => bot.id !== host.botId)
          .map((bot) => ({ id: bot.id, name: bot.name, ...(bot.description ? { description: bot.description } : {}) }))
        return textResult(bots.length ? bots : '当前没有其他同级 Bot。需要时用 create_bot 新建。')
      },
    },
    {
      name: PEER_TOOL_NAMES.createBot,
      label: '创建同级 Bot',
      description: '确需新的长期同级 Bot 时用，且用户同意其身份和职责。创建只调用一次；同一身份重复调用会被拒绝。initialPrompt 只放用户要求的首个任务。',
      parameters: peerCreateSchema,
      async execute(_id: string, args: any) {
        host.assertCurrent()
        const raw: { identity: Required<BotIdentity>; profile: BotProfile } = parseProfile(
          { name: String(args.name ?? '').trim(), color: args.color, shape: args.shape },
          { description: args.description, instructions: args.instructions },
        )
        const name = raw.identity.name
        const claim = `create:${name.toLocaleLowerCase()}`
        if (claims.has(claim)) return textResult('本轮已创建过同名 Bot，不要重复创建，请等待其结果。')
        if (visible().some((bot) => bot.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
          return textResult('已有同名 Bot。先 list_bots 查看，必要时 delegate_to_bot，不要重复创建。')
        }
        if (!host.create) throw new Error('对等 Bot 创建能力未装配（等待宿主接线）。')
        const initialPrompt = typeof args.initialPrompt === 'string' && args.initialPrompt.trim() ? args.initialPrompt.trim() : undefined
        claims.add(claim)
        const created = host.create(raw.identity, raw.profile, initialPrompt)
        host.assertCurrent()
        if (!host.handoff) return textResult({ bot: botReferenceMarkdown(created.id), status: 'Bot 已创建，等待宿主派发首个任务。' })
        try {
          const receipt = await host.handoff({ id: created.id }, initialPrompt)
          host.assertCurrent()
          return textResult({ bot: botReferenceMarkdown(created.id), status: receipt })
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          return textResult({ bot: botReferenceMarkdown(created.id), status: `Bot 已创建，但首个任务没能送达桌面会话：${reason}` })
        }
      },
    },
    {
      name: PEER_TOOL_NAMES.delegate,
      label: '委托给同级 Bot',
      description: '用户已明确要求或同意把某个具体事项交给另一个已有 Bot 时用。转交完整上下文，不替目标扩大权限；目标不存在则先如实说明或创建。',
      parameters: peerDelegateSchema,
      async execute(_id: string, args: { botId: string; message: string }, signal?: AbortSignal) {
        host.assertCurrent()
        const target = visible().find((bot) => bot.id === args.botId)
        if (!target) throw new Error('找不到这个 Bot。先用 list_bots 确认真实 id。')
        if (target.id === host.botId) throw new Error('这是自己的 ID。委托必须交给另一个 Bot。')
        const message = parseAnswer(args.message)
        if (readDelegation(message)) throw new Error('委托内容不能伪装成委托标记。')
        const claim = `delegate:${args.botId}`
        if (claims.has(claim)) return textResult(`${botReferenceMarkdown(args.botId)} 本轮已委托过，不要重复投递，请等待它的结果。`)
        if (!host.delegate) throw new Error('对等 Bot 委托能力未装配（等待宿主接线）。')
        claims.add(claim)
        const receipt = await host.delegate({ id: target.id, name: target.name }, message, signal)
        host.assertCurrent()
        const summary = typeof receipt?.text === 'string' && receipt.text.trim() ? receipt.text.trim() : null
        return textResult(summary ?? { delegatedTo: botReferenceMarkdown(args.botId), queued: receipt?.queued === true })
      },
    },
  ]
}

/** 兼容官方命名：某些装配点按 documentTools 风格的别名引用。 */
export const peerTools = createPeerTools
