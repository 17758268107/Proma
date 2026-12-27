/**
 * HTML 离线包授权会话（Stage D 强行移植 · D7 周边）
 *
 * 官方 slice：`src/main/lib/bot/html-grant.ts`（stageD 有切片，逐行移植）。
 * 每个离线包一个随机 host 的 proma-file:// 授权：仅 GET、限 1024 请求、
 * 2×package 字节预算、host 必须等于随机 uuid、CSP 全锁。
 * 消费方：html-guest.ts 的 installGrantGuards（协议拦截在渲染宿主侧，D8 接线
 * local-file-protocol.ts 的 proma-file 通道，本文件不注册任何协议/IPC）。
 */

import { randomUUID } from 'node:crypto'
import { previewLimits } from './bot-preview-format'
import { INDEX, type HtmlPackage, type HtmlPackageFile } from './html-package'

const policy = [
  'sandbox allow-scripts allow-same-origin',
  'default-src \'none\'',
  'script-src \'self\' \'unsafe-inline\'',
  'style-src \'self\' \'unsafe-inline\'',
  'img-src \'self\' data: blob:',
  'font-src \'self\' data:',
  'connect-src \'self\'',
  'base-uri \'none\'',
  'form-action \'none\'',
  'frame-ancestors \'none\'',
  'frame-src \'none\'',
  'worker-src \'none\'',
].join('; ')

/** serve() 的最小入参形状（官方用 Request；这里保持结构化以便宿主转发）。 */
export interface GrantRequest {
  url: string
  method: string
}

/** 授权句柄（官方 createBotHtmlGrant 返回值）。 */
export interface BotHtmlGrant {
  /** proma-file://<uuid>/index.html */
  url: string
  /** 该 URL 是否属于本授权包 */
  owns: (raw: string) => boolean
  /** 拦截响应：命中则 200 + CSP，越权/超限 403 */
  serve: (request: GrantRequest) => Response
}

/** 为离线包文件建一个作用域授权（官方实现逐行移植）。 */
export function createBotHtmlGrant(files: HtmlPackage, authorized: () => boolean): BotHtmlGrant {
  const host = randomUUID()
  const url = `proma-file://${host}/${INDEX}`
  let requests = 1024
  let remaining = 2 * previewLimits.package

  const resource = (raw: string): HtmlPackageFile | undefined => {
    try {
      const parsed = new URL(raw)
      if (parsed.protocol !== 'proma-file:' || parsed.host !== host || parsed.username || parsed.password) return
      return files.get(decodeURIComponent(parsed.pathname.slice(1)))
    } catch {
      return
    }
  }

  return {
    url,
    owns: (raw) => !!resource(raw),
    serve(request) {
      const asset = resource(request.url)
      if (request.method !== 'GET' || !asset || --requests < 0 || (remaining -= asset.data.length) < 0 || !authorized()) {
        return new Response(null, { status: 403 })
      }
      return new Response(new Uint8Array(asset.data), {
        headers: {
          'Content-Type': asset.mime + (/^(text\/|application\/json)/.test(asset.mime) ? '; charset=utf-8' : ''),
          'Content-Security-Policy': policy,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-DNS-Prefetch-Control': 'off',
          'Referrer-Policy': 'no-referrer',
          'Cross-Origin-Resource-Policy': 'same-origin',
        },
      })
    },
  }
}
