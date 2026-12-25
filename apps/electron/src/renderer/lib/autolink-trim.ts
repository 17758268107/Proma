/**
 * 裸链接（autolink）尾部中文 / 全角符号裁剪（v0.24.68 对齐）
 *
 * GFM autolink 与 markdown-it linkify 都不把中文、全角括号当 URL 终止符，
 * 于是「看 https://example.com/a这里」会把「这里」一起吞进链接。
 * 这里给出纯函数：在第一个 CJK / 全角字符处截断 URL，并把尾部还回正文。
 */

/** 判定字符是否为应终止裸链接的 CJK 文字或全角符号。 */
export function isCjkOrFullwidthChar(char: string): boolean {
  return /[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF\u3000-\u303F]/.test(char)
}

/** 裸链接在英文标点处的常见尾部（不属于 URL 本身）。 */
const TRAILING_ASCII_PUNCTUATION = /[.,;:!?'"<>]/

export interface AutolinkSplit {
  /** 仍然是 URL 的部分（可能为空字符串） */
  readonly url: string
  /** 被还回正文的尾部文本（未发生裁剪时为空字符串） */
  readonly trailing: string
}

/** 把一段裸链接文本拆成「URL + 尾部正文」。 */
export function splitAutolinkText(text: string): AutolinkSplit {
  let end = text.length
  for (let index = 0; index < text.length; index++) {
    if (isCjkOrFullwidthChar(text[index] ?? '')) {
      end = index
      break
    }
  }
  while (end > 0 && TRAILING_ASCII_PUNCTUATION.test(text[end - 1] ?? '')) end -= 1
  return { url: text.slice(0, end), trailing: text.slice(end) }
}

/** 最小 mdast 节点结构（避免把 remark 类型引入纯函数模块）。 */
export interface AutolinkMdastNode {
  type?: string
  url?: string
  value?: string
  children?: AutolinkMdastNode[]
  position?: {
    start?: { offset?: number }
    end?: { offset?: number }
  }
}

function visitMdastNode(node: AutolinkMdastNode): void {
  const children = node.children
  if (!children) return
  for (let index = 0; index < children.length; index++) {
    const child = children[index]
    if (!child) continue
    if (child.type === 'link' && typeof child.url === 'string') {
      const onlyChild = child.children?.length === 1 ? child.children[0] : undefined
      const textValue = onlyChild?.type === 'text' && typeof onlyChild.value === 'string' ? onlyChild.value : undefined
      const start = child.position?.start?.offset
      const end = child.position?.end?.offset
      const span = start !== undefined && end !== undefined ? end - start : -1
      // 只有 GFM 裸链接（源码跨度与 URL 等长、无 []() / <> 包装）才裁剪，
      // 显式 Markdown 链接由作者自行控制范围。
      const isBareAutolink = textValue !== undefined && child.url === textValue && span === textValue.length
      if (isBareAutolink && textValue !== undefined && onlyChild !== undefined) {
        const split = splitAutolinkText(textValue)
        if (split.trailing.length > 0 && split.url.length > 0) {
          child.url = split.url
          onlyChild.value = split.url
          children.splice(index + 1, 0, { type: 'text', value: split.trailing })
          index += 1
        }
      }
      continue
    }
    visitMdastNode(child)
  }
}

/**
 * remark 插件：裁剪 GFM 裸链接尾部的 CJK / 全角符号，并把这部分还回正文。
 */
export function remarkAutolinkCjkTrim(): (tree: AutolinkMdastNode) => void {
  return (tree: AutolinkMdastNode) => {
    visitMdastNode(tree)
  }
}
