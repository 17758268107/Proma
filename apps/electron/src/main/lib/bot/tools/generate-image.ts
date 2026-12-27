/**
 * generate_image 工具（Stage D 强行移植 · D6 工具层）
 *
 * 官方 slice `src/main/lib/bot/tools/generate-image.ts` 的本地化：
 *  - **不接官方 imageCloud 云后端**。生图能力来自本地已存在的
 *    `generateImage`（src/main/lib/image-gen-service.ts L138）——走设置里配置的
 *    图像渠道（settings.imageGen：baseUrl + model + apiKey，OpenAI images 兼容），
 *    凭证由 `resolveImageGenConfig()`（同文件 L97）解析；
 *  - **本地未配置生图渠道时**：execute 返回明确文本「未配置生图渠道…」，
 *    不臆造云端调用（D6 用户决定 #1）；
 *  - 本地服务是纯文生图（无参考图编辑端点），故不提供 imageId/imageIds 参数，
 *    多条产物用 frames（本地服务原生支持逐帧 + GIF 合成）。
 * 产物用本地 library-store.attach 入库并交付。
 */

import { basename } from 'node:path'
import { generateImage, resolveImageGenConfig } from '../../image-gen-service'
import type { LocalLibraryStore } from '../library-store'
import type { BotToolDefinition } from '../main-bot-session'

export const GENERATE_IMAGE_TOOL_NAME = 'generate_image'

export interface GenerateImageToolOptions {
  botId: string
  /** 产物落盘的工作目录（官方取 store.dirs().workDir） */
  workDir: () => string
  /** 本地资料库；缺省时产物只回文件路径不入库 */
  store?: LocalLibraryStore
  /** 交付上下文：D8 传入可变数组，工具把交付的 itemId 推给它做回合收尾锚定 */
  delivery?: string[]
  /** 回合可用性检查（会话销毁即抛） */
  assertActive?: () => void
}

const TEXT = (text: string) => ({ content: [{ type: 'text' as const, text }], details: {} })

export function createGenerateImageTool(opts: GenerateImageToolOptions): BotToolDefinition {
  return {
    name: GENERATE_IMAGE_TOOL_NAME,
    label: '生成图片',
    description: '按文字提示生成图片（本地已配置的图像渠道）。一次可出多张：单张直接返回图片，多张会同时给出逐帧和循环 GIF。生成结果自动发给用户并存入资料库。未配置生图渠道时先引导用户去「设置 → 图像生成」配置。',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', minLength: 1, maxLength: 2000, description: '完整画面描述：主体、风格、构图、光线。' },
        size: { type: 'string', description: '可选尺寸，如 1024x1024、1536x1024、1024x1536；不填用渠道默认。' },
        count: { type: 'number', minimum: 1, maximum: 8, description: '张数/帧数，默认 1；>1 时逐帧落盘并合成 GIF。' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    async execute(_id: string, args: { prompt?: string; size?: string; count?: number }, signal?: AbortSignal) {
      opts.assertActive?.()
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (!prompt) return TEXT('prompt 不能为空。')
      if (!resolveImageGenConfig()) {
        return TEXT('未配置生图渠道：请先在「设置 → 图像生成」填好支持 images/generations 的渠道（baseUrl、模型、API Key）后再试。')
      }
      const frames = Math.max(1, Math.min(8, Math.floor(Number(args.count) || 1)))
      const outcome = await generateImage({
        prompt,
        ...(typeof args.size === 'string' && args.size.trim() ? { size: args.size.trim() } : {}),
        frames,
        outputDir: opts.workDir(),
        ...(signal ? { signal } : {}),
      })
      opts.assertActive?.()
      if (!outcome.ok) return TEXT(`生成图片没有完成：${outcome.message}`)
      const files = [outcome.primaryPath, ...(outcome.gifPath ? [outcome.gifPath] : []), ...outcome.frames.map((frame) => frame.path)]
        .filter((path, index, all): path is string => !!path && all.indexOf(path) === index)
      if (!opts.store) {
        return TEXT(`${outcome.message}\n文件：\n${files.join('\n')}`)
      }
      const delivered: string[] = []
      const lines: string[] = []
      for (const path of files) {
        const item = opts.store.attach({
          srcPath: path,
          botId: opts.botId,
          source: 'generate-image',
          status: 'delivered',
        })
        delivered.push(item.id)
        lines.push(`${item.title}（${item.id}）`)
      }
      opts.delivery?.push(...delivered)
      return TEXT(`${outcome.message}\n已发给用户并存入资料库：\n${lines.join('\n')}\n（basename：${files.map((file) => basename(file)).join(', ')}）`)
    },
  }
}
