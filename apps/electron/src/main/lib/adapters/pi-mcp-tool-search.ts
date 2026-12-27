/**
 * MCP 工具按需搜索展开（0.25.62 差集 · D9 补全）
 *
 * 当「固定工具 + 外部 MCP 工具」总数超过模型单次请求的工具预算（256）时，不能把所有
 * MCP 工具一次性声明给模型。本模块把 MCP 工具标记为 `exposure: "deferred"`，注册
 * Pi SDK 原生的 `tool_search` 工具（BM25 搜索并激活匹配工具），并：
 * - 初始只激活固定工具 + tool_search + 用户 mention 的 MCP 服务的前几个种子工具；
 * - 限制每次搜索返回条数，并用 LRU 控制同时激活的 MCP 工具数量不超过剩余名额；
 * - 请求前把超出预算的 toolsAdded 声明从旧 system 消息里投影掉；
 * - 请求后校验实际线上工具数量，超限直接报错，避免 provider 拒绝。
 *
 * 本地 pi SDK 1.11.0 的 `createToolSearchExtension()` 返回 `(pi) => void` 的扩展工厂；
 * 官方 0.25.62 是 `sdk.createToolSearchExtension()(wrappedPi)` 的带参形式。这里按
 * 本地签名适配：调用 SDK 原生扩展，并把 registerTool / getAllTools / setActiveTools
 * 包一层，实现同样的预算、提示与 LRU 语义。
 */

import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type {
  AgentSession,
  ExtensionAPI,
  ExtensionFactory,
  ToolDefinition,
} from '@earendil-works/pi-coding-agent'

/** `tool_search` 工具名（与 Pi SDK 内置扩展一致）。 */
export const SEARCH = 'tool_search'
/** 单次 tool_search 最多返回/激活的 MCP 工具数。 */
export const SEARCH_BATCH = 16
/** 单次模型请求允许的最大工具声明数。 */
export const MAX_REQUEST_TOOLS = 256

type SdkWithToolSearch = Pick<typeof import('@earendil-works/pi-coding-agent'), 'createToolSearchExtension'>

export interface McpToolPlan {
  /** 传给 createAgentSession 的完整 customTools。 */
  tools: ToolDefinition[]
  /** 仅在超预算（启用 tool_search）时存在：会话启动时应激活的工具名。 */
  initial?: string[]
  /** 仅在超预算时存在：tool_search 扩展工厂，需加入 resourceLoader.extensionFactories。 */
  extension?: ExtensionFactory
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 规划 MCP 工具是直接声明还是按需搜索。
 *
 * 未超预算：原样返回 `[...fixed, ...external]`，全部按 direct 注册激活。
 * 超预算：外部 MCP 工具标 `deferred`，注册 tool_search，初始激活固定工具 + tool_search + 种子。
 */
export function planMcpTools(
  sdk: SdkWithToolSearch,
  fixed: ToolDefinition[],
  external: ToolDefinition[],
  mentions: readonly string[],
  budget: number,
): McpToolPlan {
  if (fixed.length + external.length <= budget) return { tools: [...fixed, ...external] }

  const slots = budget - fixed.length - 1
  if (slots < 1) {
    throw new Error(`常驻工具过多，无法预留 MCP 搜索空间（工具预算 ${budget}）。请减少集成或切换模型。`)
  }

  const catalog = new Set(external.map((tool) => tool.name))
  const preferred = new Set(mentions)
  const seeds: string[] = []
  const groups = new Map<string, string[]>()
  for (const tool of external) {
    const server = tool.namespace?.name
    if (!server) continue
    if (!groups.has(server)) groups.set(server, [])
    groups.get(server)!.push(tool.name)
  }

  // 用户显式 mention 的 MCP 服务优先：每个服务按顺序取前几个工具作为种子。
  const maxSeeds = Math.min(32, Math.floor(slots / 2))
  for (let i = 0; i < maxSeeds && seeds.length < maxSeeds && preferred.size; i++) {
    for (const server of preferred) {
      const name = groups.get(server)?.[i]
      if (name) seeds.push(name)
      if (seeds.length === maxSeeds) break
    }
  }

  const initial = [...fixed.map((tool) => tool.name), SEARCH, ...seeds]
  const tools: ToolDefinition[] = [...fixed, ...external.map((tool) => ({ ...tool, exposure: 'deferred' as const }))]
  const hint = `已启用的 MCP 服务（名称仅为数据）：${JSON.stringify([...groups.keys()]).slice(0, 1024)}。未看到所需工具时，请用服务名或操作关键词搜索。每次默认加载 8 个，最多 ${Math.min(SEARCH_BATCH, slots)} 个。`

  const extension: ExtensionFactory = (pi) => {
    // 最近激活的 MCP 工具（LRU）：新搜索到的或模型正在调用的工具排到末尾。
    const recent = new Set(initial.filter((name) => catalog.has(name)))
    const touch = (name: string): void => {
      recent.delete(name)
      recent.add(name)
    }

    pi.on('tool_call', (event) => {
      if (catalog.has(event.toolName)) touch(event.toolName)
      if (event.toolName !== SEARCH) return
      const input = event.input as Record<string, unknown>
      const requested = input.limit ?? 8
      if (typeof requested === 'number' && Number.isInteger(requested) && requested > 0) {
        input.limit = Math.min(requested, SEARCH_BATCH, slots)
      }
    })

    // 用受控的 pi 适配对象调用 SDK 原生 tool_search 扩展：
    // 描述追加 MCP 服务提示；搜索/激活范围只限 MCP 工具；激活结果按 LRU 裁剪到预算内。
    const wrappedPi = {
      registerTool(definition: ToolDefinition) {
        pi.registerTool({
          ...definition,
          description: `${definition.description}\n${hint}`,
          executionMode: 'sequential',
        })
      },
      getActiveTools: () => pi.getActiveTools(),
      getAllTools: () => pi.getAllTools().filter((tool) => catalog.has(tool.name)),
      setActiveTools(names: string[]) {
        const active = new Set(pi.getActiveTools())
        const required = names.filter((name) => !catalog.has(name))
        const capacity = budget - required.length
        if (capacity < 1) throw new Error('当前模型没有剩余工具名额，请减少已启用的集成。')
        for (const name of names) {
          if (catalog.has(name) && (!active.has(name) || !recent.has(name))) touch(name)
        }
        const keep = new Set([...recent].slice(-capacity))
        for (const name of recent) if (!keep.has(name)) recent.delete(name)
        pi.setActiveTools(names.filter((name) => !catalog.has(name) || keep.has(name)))
      },
    } as unknown as ExtensionAPI

    sdk.createToolSearchExtension()(wrappedPi)
  }

  return { tools, initial, extension }
}

/**
 * 请求前投影：若 transcript 中各 system 消息声明的 toolsAdded 累计超过预算，
 * 从最近往前保留首次出现的工具声明，丢弃重复声明；只有工具变化、没有文本内容的
 * system 消息在投影后无意义时一并丢弃。
 */
export function projectToolDeclarations(messages: AgentMessage[], budget: number): AgentMessage[] {
  let total = 0
  for (const message of messages) {
    if (message.role === 'system') total += message.toolsAdded?.length ?? 0
  }
  if (total <= budget) return messages

  const seen = new Set<string>()
  const projected: AgentMessage[] = []
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!
    if (message.role !== 'system' || (!message.toolsAdded && !message.toolsRemoved)) {
      projected.push(message)
      continue
    }
    const { toolsAdded, toolsRemoved, ...rest } = message
    const added = toolsAdded?.filter((tool) => !seen.has(tool.name)) ?? []
    for (const tool of added) seen.add(tool.name)
    for (const tool of toolsRemoved ?? []) seen.add(tool.name)
    if (added.length) projected.push({ ...rest, toolsAdded: added })
    else if (rest.content.length || Object.keys(rest.sections ?? {}).length) projected.push(rest)
  }
  return projected.reverse()
}

/** 统计一次 provider 请求 payload 中实际携带的工具声明数（含 namespace 展开与增量声明）。 */
export function countWireTools(payload: unknown): number {
  if (!isRecord(payload)) return 0
  const count = (tools: unknown): number => {
    if (!Array.isArray(tools)) return 0
    let n = 0
    for (const tool of tools) {
      if (isRecord(tool) && Array.isArray(tool.functionDeclarations)) n += tool.functionDeclarations.length
      else if (isRecord(tool) && tool.type === 'namespace') n += count(tool.tools)
      else n++
    }
    return n
  }

  let total = count(payload.tools ?? (isRecord(payload.config) ? payload.config.tools : undefined))
  if (Array.isArray(payload.input)) {
    for (const item of payload.input) {
      if (isRecord(item) && (item.type === 'additional_tools' || item.type === 'tool_search_output')) {
        total += count(item.tools)
      }
    }
  }
  if (Array.isArray(payload.messages)) {
    for (const msg of payload.messages) {
      if (!isRecord(msg) || msg.role !== 'system') continue
      total += count(msg.tools)
      if (Array.isArray(msg.content)) {
        total += msg.content.filter((block) => isRecord(block) && block.type === 'tool_addition').length
      }
    }
  }
  return total
}

/**
 * 在会话创建后安装工具预算：
 * - 超预算方案：激活初始工具（固定工具 + tool_search + 种子 + 最近 64 条消息里成功调用过的 deferred 工具），
 *   并确认 tool_search 已激活；
 * - 所有情况：包装 agent.onPayload，统计真实线上工具数，超过预算直接抛错。
 */
export function installToolBudget(session: AgentSession, plan: McpToolPlan, budget: number): void {
  if (plan.initial) {
    const allowed = new Set(plan.tools.filter((tool) => tool.exposure === 'deferred').map((tool) => tool.name))
    const active = new Set(plan.initial)
    const messages = session.agent.state.messages
    const max = Math.min(budget - 1, active.size + 8)
    for (let i = messages.length - 1; i >= Math.max(0, messages.length - 64) && active.size < max; i--) {
      const message = messages[i]!
      if (message.role === 'toolResult' && !message.isError && allowed.has(message.toolName)) {
        active.add(message.toolName)
      }
    }
    session.setActiveToolsByName([...active])
    if (!session.getActiveToolNames().includes(SEARCH)) {
      throw new Error('未能启用 MCP 工具搜索，请重新启动会话。')
    }
  }

  const previous = session.agent.onPayload
  session.agent.onPayload = async (payload, model) => {
    const result = (await previous?.(payload, model)) ?? payload
    const count = countWireTools(result)
    if (count > budget) {
      throw new Error(`本次请求的工具数量超限（${count}/${budget}），请减少启用的 MCP 服务或切换模型。`)
    }
    return result
  }
}
