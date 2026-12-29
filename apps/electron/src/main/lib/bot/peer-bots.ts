/**
 * 对等 Bot 工具（Stage D 强行移植 · D2 桩）
 *
 * 官方 slice `src__main__lib__bot__tools__peer-bots.ts.slice.js`
 * （src/main/lib/bot/tools/peer-bots.ts）导出 `createPeerTools(host)`，产出三个
 * Pi 自定义工具：`list_bots`（查同类 Bot）、`create_bot`（新建平级 Bot 并投首任务）、
 * `delegate_to_bot`（把用户委托转交给另一个 Bot）。三者都通过宿主 `host` 回调
 * 落到 Bot 目录（catalog）与目标 Bot 的会话上，并做"同一轮只创建/投递一次"的
 * claim 去重。
 *
 * D2 只把它需要的**类型面**与调用点建起来（会话层要能把 peer 工具塞进 customTools /
 * allowTools，系统提示词要按 `create_bot` 是否存在决定追加 peerGuidance）；
 * 真实调度（创建 Bot、开新会话投首任务、跨会话投递与回执）留 D3/D6 接线，
 * 因此 `createPeerTools` 这里返回空数组——不臆造 catalog/会话写入。
 */

import { Type } from 'typebox'
import { BOT_COLORS, BOT_LIMITS, BOT_SHAPES } from '../../../types/bot/proma-bot'
import type { BotIdentity, BotProfile } from '../../../types/bot/proma-bot'

/** 委托工具名（与 peer-delegation.ts 的 DELEGATE_TOOL 同值，独立导出便于工具层引用）。 */
export { DELEGATE_TOOL } from './peer-delegation'

/** 三个对等工具的名字（slice L4/L20/L66）。 */
export const PEER_TOOL_NAMES = {
  listBots: 'list_bots',
  createBot: 'create_bot',
  delegate: 'delegate_to_bot',
} as const

/**
 * 宿主需要提供的能力（slice L11/L48/L49/L50/L75/L76/L89 消费点反推）。
 * D3 接线时由 main-bot-service 传入；这里只声明形状，不做任何实现。
 */
export interface PeerToolHost {
  /** 当前 Bot 的 ID，用于拒绝"委托给自己" */
  botId: string
  /** 每次执行前核对会话仍有效（登录/会话切换保护，本地等价于"会话未销毁"） */
  assertCurrent: () => void
  /** 本账号可见的 Bot 列表（含 pendingRemoval 标记，工具内部再过滤） */
  list: () => Array<{ id: string; name: string; description?: string; pendingRemoval?: true }>
  /** 新建 Bot 档案 */
  create?: (identity: BotIdentity, profile: BotProfile, initialPrompt?: string) => { id: string }
  /** 把首任务交给新 Bot 的新会话，返回给用户转述的状态文本 */
  handoff?: (bot: { id: string }, prompt?: string) => Promise<string>
  /** 把委托投递到目标 Bot 的既有会话，返回回执片段 */
  delegate?: (target: { id: string; name: string }, message: string, signal?: AbortSignal) => Promise<Record<string, unknown>>
}

/** `create_bot` 的参数结构（slice L122-129 schema3），D6 直接复用。 */
export const peerCreateSchema = Type.Object(
  {
    name: Type.String({ minLength: 1, maxLength: BOT_LIMITS.name }),
    description: Type.String({ description: '一句话职责', minLength: 1, maxLength: BOT_LIMITS.description }),
    instructions: Type.String({ description: '长期工作指令，不写入首个任务', minLength: 1, maxLength: BOT_LIMITS.instructions }),
    color: Type.String({ enum: [...BOT_COLORS], description: '头像主色' }),
    shape: Type.String({ enum: [...BOT_SHAPES], description: '头像外形' }),
    initialPrompt: Type.Optional(
      Type.String({ description: '仅一次的首个工作请求；不填则创建后自动介绍。', minLength: 1, maxLength: BOT_LIMITS.answer }),
    ),
  },
  { additionalProperties: false },
)

/** `delegate_to_bot` 的参数结构（slice L130-133 delegation）。 */
export const peerDelegateSchema = Type.Object(
  {
    botId: Type.String({ pattern: '^bot_[0-9a-f]{8}$', description: '目标 Bot 的真实 ID，取自 list_bots 或 create_bot。' }),
    message: Type.String({ minLength: 1, maxLength: BOT_LIMITS.answer, description: '用户明确交给目标的委派或补充。' }),
  },
  { additionalProperties: false },
)

/**
 * 系统提示词里的对等 Bot 使用规则（slice L103 peerGuidance）。
 * 官方在 customTools 含 `create_bot` 时把它拼进系统提示（slice main-bot-session L153）。
 */
export const PEER_GUIDANCE =
  '同级 Bot 用 create_bot 新建、delegate_to_bot 转交；先 list_bots 查重，不凭记忆写 ID。' +
  '回复里原样插入工具返回的 markdown 作为 Bot 名称，不包代码、不另写 ID。'

/**
 * 创建对等 Bot 工具集（官方同名函数）。
 *
 * D2 桩：返回空数组。会话层据此自动关闭 allowTools 里的 peer 工具与
 * 系统提示词中的 PEER_GUIDANCE（判断条件是 `tools.some(t => t.name === 'create_bot')`），
 * 因此桩状态下 Bot 不会看到也调不到这些工具，行为安全。
 *
 * TODO(D3/D6)：按 slice L2-101 重写三个工具 —— 保留 claims 去重（同一 inputId 下
 * 按 name/callId/target 三个键复用同一结果）、名称归一化查重、
 * `host.handoff` / `host.delegate` 的会话投递与回执，回执失败走 peer-receipt.ts。
 */
export function createPeerTools(_host: PeerToolHost): Array<Record<string, unknown>> {
  return []
}
