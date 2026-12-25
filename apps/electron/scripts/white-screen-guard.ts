/**
 * 白屏防护校验（v0.20.35 对齐）
 *
 * 打包成功不等于能启动：入口文件缺失、产物没拷进去、index.html 用了根绝对路径，
 * electron-builder 照样能出包，但应用打开就是白屏。本模块在产物写出之前
 * 把这些「必白屏」的情况检查出来，坏产物不再被写出。
 *
 * 本文件只含纯逻辑：路径解析与文件探测由调用方（scripts/check-white-screen.ts）提供，
 * 便于用假数据做单元测试。
 */

/** 单个文件的探测结果 */
export interface FileProbe {
  /** 文件是否存在 */
  exists: boolean
  /** 文件字节数；不存在时为 0 */
  size: number
}

/** 关键入口文件（主进程、preload 等） */
export interface EntryFileCheck {
  /** 报错展示用标签，例如 '主进程入口 dist/main.cjs' */
  label: string
  probe: FileProbe
}

/** index.html 中一条非外部引用的探测结果 */
export interface ReferencedAssetCheck {
  /** HTML 里的原始引用值，例如 './assets/index-xxx.js' */
  ref: string
  probe: FileProbe
}

export interface WhiteScreenGuardInput {
  /** 主进程与 preload 等入口文件 */
  entryFiles: EntryFileCheck[]
  /** 渲染入口 index.html 内容；文件缺失时为 null */
  indexHtml: string | null
  /** index.html 引用到的本地产物（调用方已解析好路径并探测） */
  referencedAssets: ReferencedAssetCheck[]
  /** 必须存在的挂载元素 id（React 渲染目标） */
  requiredElementIds?: string[]
}

/** 外部引用：网络资源与内联数据，不属于打包产物 */
const EXTERNAL_REFERENCE_PATTERN = /^(?:https?:|data:|blob:|filesystem:)/i

/** 协议相对或根绝对引用：file:// 下会解析到磁盘根，产物再全也白屏 */
const ROOT_ABSOLUTE_REFERENCE_PATTERN = /^\//

/**
 * 引用是否指向外部资源（http/https/data/blob/filesystem 以及锚点）。
 * 锚点与空引用同样不参与本地产物检查。
 */
export function isExternalReference(ref: string): boolean {
  if (!ref) return true
  if (ref.startsWith('#')) return true
  return EXTERNAL_REFERENCE_PATTERN.test(ref)
}

/** 引用是否为根绝对路径（以 / 开头，含 // 协议相对形式） */
export function isRootAbsoluteReference(ref: string): boolean {
  return ROOT_ABSOLUTE_REFERENCE_PATTERN.test(ref)
}

/**
 * 提取 index.html 中所有 src / href 引用，保持出现顺序并按引用值去重。
 * 只匹配双引号或单引号包裹的属性值，避免把正文里的单词当引用。
 */
export function extractAssetReferences(html: string): string[] {
  const pattern = /(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi
  const refs: string[] = []
  const seen = new Set<string>()
  let match: RegExpExecArray | null
  while ((match = pattern.exec(html)) !== null) {
    const ref = match[1] ?? match[2] ?? ''
    if (seen.has(ref)) continue
    seen.add(ref)
    refs.push(ref)
  }
  return refs
}

/** 挂载元素是否存在：按 `id="xxx"` 匹配，容忍单双引号与多余空白 */
function hasElementWithId(html: string, id: string): boolean {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`\\bid\\s*=\\s*(?:"${escaped}"|'${escaped}')`, 'i').test(html)
}

/**
 * 汇总所有会导致白屏的问题。返回空数组表示产物可用。
 * 检查顺序即报错顺序：先入口、再 HTML 本体、然后 HTML 里的引用。
 */
export function collectWhiteScreenIssues(input: WhiteScreenGuardInput): string[] {
  const issues: string[] = []

  // 1. 主进程与 preload 入口：缺任何一个，窗口要么开不出来要么没有 IPC 桥。
  for (const entry of input.entryFiles) {
    if (!entry.probe.exists) {
      issues.push(`入口文件缺失：${entry.label}`)
    } else if (entry.probe.size <= 0) {
      issues.push(`入口文件为空：${entry.label}`)
    }
  }

  // 2. 渲染入口 HTML。
  if (input.indexHtml === null) {
    issues.push('渲染入口缺失：index.html 不存在，启动必白屏')
    return issues
  }
  if (input.indexHtml.trim() === '') {
    issues.push('渲染入口为空：index.html 没有任何内容，启动必白屏')
    return issues
  }

  // 3. 挂载点：React 找不到容器就是白屏。
  for (const id of input.requiredElementIds ?? []) {
    if (!hasElementWithId(input.indexHtml, id)) {
      issues.push(`index.html 缺少挂载元素 id="${id}"，React 无法渲染，启动必白屏`)
    }
  }

  // 4. 本地产物引用。
  const localRefs = extractAssetReferences(input.indexHtml).filter((ref) => !isExternalReference(ref))
  if (localRefs.length === 0) {
    issues.push('index.html 没有引用任何本地构建产物，页面不会有内容，启动必白屏')
  }
  if (!localRefs.some((ref) => /\.js(?:$|[?#])/i.test(ref))) {
    issues.push('index.html 没有引用任何 JavaScript 入口，应用逻辑不会执行，启动必白屏')
  }

  for (const asset of input.referencedAssets) {
    if (isRootAbsoluteReference(asset.ref)) {
      issues.push(`index.html 使用了根绝对路径引用「${asset.ref}」：file:// 下会解析到磁盘根，启动必白屏`)
      continue
    }
    if (!asset.probe.exists) {
      issues.push(`index.html 引用的产物不存在：${asset.ref}`)
    } else if (asset.probe.size <= 0) {
      issues.push(`index.html 引用的产物为空文件：${asset.ref}`)
    }
  }

  return issues
}
