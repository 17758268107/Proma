/**
 * 标题请求执行器
 *
 * `@proma/core` 的 `fetchTitle` 会把响应交给适配器自身的 `parseTitleResponse`，而 Anthropic
 * 协议族适配器在没有 `text` 块时会退化成「取 thinking 块最后一行」，于是 Kimi 这类思考模型
 * 的推理片段会被写进会话标题（官方 v0.25.52 修复项）。共享包源码不在本仓库管控范围，
 * 因此这里对 Anthropic 协议族自己做一次请求并严格解析，其余渠道行为保持不变。
 */

import { fetchTitle, getAdapter } from '@proma/core'
import type { ProviderRequest } from '@proma/core'
import type { ProviderType } from '@proma/shared'
import { parseAnthropicTitle, requiresStrictTitleParsing } from './title-generation'

/** 与 @proma/core fetchTitle 一致：标题请求必须限时，否则会话会长期停在默认标题 */
const TITLE_REQUEST_TIMEOUT_MS = 30_000

export async function fetchGeneratedTitle(
  request: ProviderRequest,
  provider: ProviderType,
  fetchFn: typeof globalThis.fetch = fetch,
): Promise<string | null> {
  if (!requiresStrictTitleParsing(provider)) {
    return fetchTitle(request, getAdapter(provider), fetchFn)
  }

  try {
    const response = await fetchFn(request.url, {
      method: 'POST',
      headers: request.headers,
      body: request.body,
      signal: AbortSignal.timeout(TITLE_REQUEST_TIMEOUT_MS),
    })
    if (!response.ok) {
      const errorText = await response.text().catch(() => 'unknown')
      console.warn('[标题生成] Anthropic 协议标题请求失败:', {
        status: response.status,
        error: errorText.slice(0, 200),
      })
      return null
    }
    const data: unknown = await response.json()
    const title = parseAnthropicTitle(data)
    if (!title) {
      console.warn('[标题生成] Anthropic 协议响应没有可用的 text 标题（推理片段或被截断），改用兜底标题')
    }
    return title
  } catch (error) {
    console.warn('[标题生成] Anthropic 协议标题请求异常:', error)
    return null
  }
}
