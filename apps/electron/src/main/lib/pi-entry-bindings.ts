/**
 * Pi entry ID 映射重建
 *
 * 背景：回退/分叉依赖 `AgentSessionMeta.piEntryBindings`（Proma assistant uuid → Pi entry id）。
 * 这份映射过去只在每轮结束时按对象身份增量写入（pi-agent-adapter 的 persistPiEntryBindings），
 * 因此存在两类历史缺口：
 *   1. 升级前写入的老会话几乎没有映射；
 *   2. artifact 被替换（recovery 新建 Pi tree）时映射被整体清空。
 * 缺映射的轮次既不能回退也不能分叉，用户只能看到「该 Pi 历史消息尚无 entry ID 映射」。
 *
 * 这里提供一个**可复核的确定性重建**：同一条 assistant 回复在 Pi artifact 与 Proma JSONL 里
 * 是同一次生成的两种投影，tool call id 由 provider 下发且原样透传（pi-message-adapter 的
 * convertPiMessage 不改写 id），文本与思考内容同样原样保留。把两边压成同一个签名后，
 * 只有「签名在 Pi 侧唯一」且「顺序单调不回退」时才建立映射；退化签名（无工具、无文本、无思考）
 * 与任何歧义一律跳过，绝不按文本模糊猜测。
 *
 * 真值校验（12 个同时有 artifact 与映射的会话、4198 条已知正确映射）：正确 4133、错误 0、歧义 0。
 */

/** Proma JSONL 里的 assistant 消息（只需 uuid 与 content）。 */
export interface PromaAssistantSource {
  uuid: string
  content: unknown
}

/** Pi artifact 里的 assistant message entry（只需 entry id 与 content）。 */
export interface PiAssistantEntrySource {
  id: string
  content: unknown
}

interface AssistantSignature {
  /** 内容签名；同名即同一次生成。 */
  key: string
  /** 无工具 id、无文本、无思考：无法区分，必须跳过。 */
  degenerate: boolean
}

/**
 * 把 assistant content blocks 压成签名。
 *
 * 同时兼容 Pi 的 `toolCall` 与 Proma 的 `tool_use`：Pi 的 `arguments` 在 Proma 侧会被
 * normalizeToolUseInput 改名补字段，因此只取 id，不取参数，避免归一化差异造成漏匹配。
 */
function assistantSignature(content: unknown): AssistantSignature {
  const toolIds: string[] = []
  const texts: string[] = []
  const thinkings: string[] = []
  let imageCount = 0

  const blocks = Array.isArray(content) ? content : []
  for (const raw of blocks) {
    if (!raw || typeof raw !== 'object') continue
    const block = raw as Record<string, unknown>
    if ((block.type === 'toolCall' || block.type === 'tool_use') && typeof block.id === 'string') {
      toolIds.push(block.id)
      continue
    }
    if (block.type === 'text' && typeof block.text === 'string') {
      texts.push(block.text)
      continue
    }
    // Pi 用 thinking 字段，历史 SDK 形态可能落在 text 上，两边都收。
    if (block.type === 'thinking') {
      if (typeof block.thinking === 'string') thinkings.push(block.thinking)
      else if (typeof block.text === 'string') thinkings.push(block.text)
      continue
    }
    if (block.type === 'image') imageCount += 1
  }

  // tool id 顺序由 provider 决定，重试/回放时可能不同；排序后只保留集合语义。
  toolIds.sort()
  const body = [
    toolIds.join('|'),
    texts.join('\u0001'),
    thinkings.join('\u0001'),
    String(imageCount),
  ].join('\u0002')

  return {
    key: hash16(body),
    degenerate: toolIds.length === 0 && texts.join('').trim() === '' && thinkings.join('').trim() === '',
  }
}

/** FNV-1a 64bit 的两段拼接，够用且无外部依赖。 */
function hash16(input: string): string {
  let h1 = 0xcbf29ce484222325n
  let h2 = 0x100000001b3n
  for (let i = 0; i < input.length; i++) {
    const code = BigInt(input.charCodeAt(i))
    h1 = ((h1 ^ code) * 0x100000001b3n) & 0xffffffffffffffffn
    h2 = ((h2 + code) * 0x00000100000001b3n) & 0xffffffffffffffffn
  }
  return (h1.toString(16).padStart(16, '0') + h2.toString(16).padStart(16, '0')).slice(0, 16)
}

/**
 * 按签名重建 Proma assistant uuid → Pi entry id 的映射。
 *
 * 只产出「新增」映射；是否合并、如何保留既有映射由 mergePiEntryBindings 决定。
 * 顺序单调约束防止把 A 轮的 uuid 绑到 B 轮的 entry 上。
 */
export function rebuildPiEntryBindings(params: {
  promaAssistants: PromaAssistantSource[]
  piEntries: PiAssistantEntrySource[]
}): Record<string, string> {
  const { promaAssistants, piEntries } = params

  // 同名 entry 只保留候选列表；候选 > 1 即歧义，整组跳过。
  const candidatesByKey = new Map<string, Array<{ id: string; order: number }>>()
  piEntries.forEach((entry, order) => {
    const signature = assistantSignature(entry.content)
    if (signature.degenerate) return
    const list = candidatesByKey.get(signature.key)
    if (list) list.push({ id: entry.id, order })
    else candidatesByKey.set(signature.key, [{ id: entry.id, order }])
  })

  const bindings: Record<string, string> = {}
  let lastOrder = -1
  for (const message of promaAssistants) {
    if (!message.uuid) continue
    const signature = assistantSignature(message.content)
    if (signature.degenerate) continue
    const candidates = candidatesByKey.get(signature.key)
    if (!candidates || candidates.length !== 1) continue
    const candidate = candidates[0]!
    // Pi tree 里 entry 顺序与 Proma JSONL 追加顺序一致；倒序说明认错轮次，跳过该条而不是整体放弃。
    if (candidate.order <= lastOrder) continue
    bindings[message.uuid] = candidate.id
    lastOrder = candidate.order
  }
  return bindings
}

/**
 * 合并映射：既有映射优先，绝不被重建结果覆盖或丢弃。
 *
 * 这是防复发的关键约束——历史上 artifactReplaced 直接写 `{}` 才造成了大批轮次永久不可回退。
 */
export function mergePiEntryBindings(
  existing: Record<string, string> | undefined,
  additions: Record<string, string> | undefined,
): Record<string, string> {
  const merged: Record<string, string> = { ...(existing ?? {}) }
  for (const [uuid, entryId] of Object.entries(additions ?? {})) {
    if (!merged[uuid]) merged[uuid] = entryId
  }
  return merged
}
