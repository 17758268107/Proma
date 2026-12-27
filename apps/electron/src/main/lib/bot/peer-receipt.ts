/**
 * 对等 Bot 回执（Stage D 强行移植 · D2 会话核心链）
 *
 * 从 slice `src__main__lib__bot__peer-receipt.ts.slice.js`（官方
 * src/main/lib/bot/peer-receipt.ts）反推重写。用途：创建 / 委托其他 Bot 失败时，
 * 宿主要把失败原因补一段"回执"给用户；但如果 Bot 自己在回复里已经引用了这个 Bot
 * 并说明过同样的问题，就不该再重复播报。判定方式是扫描本轮 assistant 消息里的
 * Bot 引用链接（`[Bot](proma-bot:xxxxxxxx)`），把它后面紧跟的正文当作"说明"，
 * 与失败原因做去标点归一化比对。
 *
 * 官方用 remark（`parseMarkdown(text, { math: true })`）遍历 AST 找 link 节点；
 * 主进程没有现成的 remark 依赖，这里用一个只识别行内链接的轻量扫描替代：
 * 逐条匹配 `[label](proma-bot:<id>)`，取"该链接结尾 → 下一个链接开头（或文本结尾）"
 * 作为它的说明片段。与官方差异：不解析代码块/块级结构，因此代码块里出现的链接也会
 * 被算作引用（只会让回执更保守——更少重复播报，不会漏播真实失败）。
 */

/** Bot 引用链接前缀（official-main.cjs L47857 BOT_REFERENCE_PREFIX）。 */
export const BOT_REFERENCE_PREFIX = 'proma-bot:'

/** 生成 Bot 引用 markdown（official-main.cjs L47858 botReferenceMarkdown）。 */
export function botReferenceMarkdown(botId: string): string {
  return `[Bot](${BOT_REFERENCE_PREFIX}${botId})`
}

/** chat-history 投影出来的条目在本文件里的最小消费形状（只需 message 类条目）。 */
export interface PeerReceiptItem {
  kind: string
  role?: string
  text?: string
}

/** 一处失败：`missingPeerFailures` 的 failures Map 的值。 */
export interface PeerFailure {
  name: string
  problem: string
}

/** 去空白与标点做包含性比对（slice L44 normalize）。 */
function normalize(text: string): string {
  return text.replace(/[\s\p{P}]/gu, '')
}

/** 行内 Bot 引用链接；label 必须是 "Bot"、无 title（对齐 botReferenceId 校验）。 */
const BOT_LINK_PATTERN = /\[\s*Bot\s*\]\(proma-bot:(bot_[0-9a-f]{8})\)/g

/**
 * 收集一段 assistant 文本里每个 Bot 引用后面紧跟的说明片段
 * （slice L4-18 的 AST 遍历等价物）。
 */
function collectMentions(text: string): Map<string, string[]> {
  const mentions = new Map<string, string[]>()
  BOT_LINK_PATTERN.lastIndex = 0
  let currentId: string | undefined
  let previous = 0
  const appendToCurrent = (until: number) => {
    if (!currentId || previous === until) return
    const notes = mentions.get(currentId)
    if (notes?.length) notes[notes.length - 1] += text.slice(previous, until)
  }
  let match: RegExpExecArray | null
  while ((match = BOT_LINK_PATTERN.exec(text)) !== null) {
    const id = match[1]
    if (!id) continue
    appendToCurrent(match.index)
    const notes = mentions.get(id) ?? []
    notes.push('')
    mentions.set(id, notes)
    currentId = id
    previous = match.index + match[0].length
  }
  appendToCurrent(text.length)
  return mentions
}

/**
 * 汇总"本轮没有向用户交代"的失败 Bot，拼成回执正文（slice L2-37 missingPeerFailures）。
 *
 * @param failures 失败 Bot → { name, problem }
 * @param items    本轮投影出的会话条目（只看 assistant 的 message 条目）
 * @returns 回执正文；全部已交代时为空串
 */
export function missingPeerFailures(
  failures: Map<string, PeerFailure>,
  items: readonly PeerReceiptItem[],
): string {
  const mentions = new Map<string, string[]>()
  for (const item of items) {
    if (item.kind !== 'message' || item.role !== 'assistant' || !item.text) continue
    try {
      for (const [id, notes] of collectMentions(item.text)) {
        const all = mentions.get(id) ?? []
        all.push(...notes)
        mentions.set(id, all)
      }
    } catch {
      // 单条解析异常不影响整体回执（与官方 try/catch 同形）
    }
  }

  const lines: string[] = []
  for (const [id, { name, problem }] of failures) {
    const notes = mentions.get(id)
    if (!notes) {
      lines.push(`${botReferenceMarkdown(id)}：${problem}`)
    } else if (!notes.some((note) => normalize(note).includes(normalize(problem)))) {
      lines.push(`「${name.replace(/[!-/:-@[-`{-~]/g, '\\$&')}」：${problem}`)
    }
  }
  return lines.join('\n\n')
}
