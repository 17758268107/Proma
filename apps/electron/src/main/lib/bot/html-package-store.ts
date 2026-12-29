/**
 * HTML 离线包仓库门面（Stage D 强行移植 · D7 周边）
 *
 * 官方无独立 `html-package-store.ts` 模块头（0.25.52 已全量核对）；官方在
 * desktop-ipc/main-bot-service 里直接组合 library + loader + preview-file。
 * 任务清单指定此文件名，作为 D8 装配用的**本地组合层**：
 * - `htmlPreview(botId, itemId)`：产出 html-guest 需要的 HtmlPackage 文件表
 *   （替代 D4 library-store 里 {text,truncated} 的降级实现，替换点在 D8）；
 * - `packageSignatureOf`：先取内容键再打开预览，防读中替换；
 * - clear/invalidate 透传 loader。
 * 不注册 IPC；纯注入。
 */

import { packageSignature } from './preview-file'
import { HTML_PACKAGE_MIME, previewLimits } from './bot-preview-format'
import type { HtmlPackage } from './html-package'
import type { createHtmlPackageLoader } from './html-package-loader'

/** loader 的所需面（createHtmlPackageLoader 返回值，便于测试替身）。 */
export type HtmlPackageLoader = ReturnType<typeof createHtmlPackageLoader>

/** 仓库门面的最小依赖（itemPath 由 D8 传 library.itemPath）。 */
export interface HtmlPackageStoreDeps {
  itemPath: (botId: string, itemId: string) => string
  /** 该条目是否按 .html.zip 离线包解析（默认按 MIME=HTML_PACKAGE_MIME） */
  isArchive?: (botId: string, itemId: string) => boolean
  loader: HtmlPackageLoader
}

/** 组装 Bot 资料库 → HTML 预览文件表的门面。 */
export function createHtmlPackageStore(deps: HtmlPackageStoreDeps) {
  const isArchive = deps.isArchive ?? (() => false)
  return {
    /** 取内容键（预览会话建立时先拿，加载时传回防 TOCTOU）。 */
    signatureOf(botId: string, itemId: string): string {
      return packageSignature(deps.itemPath(botId, itemId))
    },
    /** 解析整个离线包/单 HTML 为文件表（html-guest.load 的实现源）。 */
    async loadPackage(botId: string, itemId: string, options: { indexOnly?: boolean; expected?: string } = {}): Promise<HtmlPackage> {
      const path = deps.itemPath(botId, itemId)
      const archive = isArchive(botId, itemId)
      return deps.loader.load({
        path,
        archive,
        indexOnly: options.indexOnly,
        expected: options.expected ?? (archive ? undefined : packageSignatureSafe(path)),
      })
    },
    /** 供 html-guest host：`(botId, itemId) => () => Promise<HtmlPackage>`。 */
    htmlPreview(botId: string, itemId: string): () => Promise<HtmlPackage> {
      const path = deps.itemPath(botId, itemId)
      const archive = isArchive(botId, itemId)
      return () => deps.loader.load({ path, archive, expected: archive ? undefined : packageSignatureSafe(path) })
    },
    clear: deps.loader.clear,
    invalidate: deps.loader.invalidate,
  }
}

/** 非离线包路径的宽松签名（目录竞态时返回 undefined 而不是抛出）。 */
function packageSignatureSafe(path: string): string | undefined {
  try {
    return packageSignature(path)
  } catch (error) {
    // 超过 package 上限的纯 HTML 交给 previewLimits.html 判断
    if (error instanceof Error && error.message.includes('预览上限')) return undefined
    throw error
  }
}

export { HTML_PACKAGE_MIME, previewLimits }
