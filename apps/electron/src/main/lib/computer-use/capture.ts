/**
 * Computer Use 截图能力（跨平台共用）
 *
 * 优先使用 Electron 自带的 `desktopCapturer.getSources({ types: ['screen'] })` 取
 * `thumbnail.toPNG()`，避免自己写 GDI / CG 位图管线。
 * macOS 额外提供 `/usr/sbin/screencapture` 兜底（Electron 截图不可用时）。
 *
 * 本模块**不在 import 期访问 Electron**：所有 Electron API 都在首次调用时
 * 通过惰性 `require` 取得，并包在 try/catch 里。
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DriverResult, ComputerUseScreenCapture } from './types'

/** Electron 屏幕来源的最小结构（避免直接依赖 electron 类型带来的顶层 import）。 */
interface ElectronThumbnail {
  toPNG(): Uint8Array
  getSize(): { readonly width: number; readonly height: number }
}

interface ElectronScreenSource {
  readonly id: string
  readonly name: string
  readonly display_id: string
  readonly thumbnail: ElectronThumbnail
}

interface ElectronDisplay {
  readonly id: string
  readonly size: { readonly width: number; readonly height: number }
  readonly scaleFactor: number
}

interface ElectronRuntime {
  readonly screen: {
    getPrimaryDisplay(): ElectronDisplay
  }
  readonly desktopCapturer: {
    getSources(options: { types: readonly string[]; thumbnailSize?: { width: number; height: number } }): Promise<ElectronScreenSource[]>
  }
  /** 可选：用于把截图降采样成悬浮窗 data URL */
  readonly nativeImage?: {
    createFromBuffer(buffer: Uint8Array, options?: { format?: string }): ElectronNativeImage
  }
  /** 可选：用于打开数据目录 */
  readonly shell?: {
    openPath(path: string): Promise<string>
  }
}

/** Electron NativeImage 的最小结构。 */
interface ElectronNativeImage {
  resize(options: { width?: number; height?: number }): ElectronNativeImage
  toDataURL(): string
  getSize(): { readonly width: number; readonly height: number }
}

/** 惰性取得 Electron 运行时；非 Electron 环境（纯 Bun 脚本、单测）返回 null。 */
export function getElectronRuntime(): ElectronRuntime | null {
  try {
    const request = typeof require === 'function' ? require : null
    if (!request) return null
    // 计算式模块名：避免打包器在 import 期静态解析 Electron。
    const mod = request('electr' + 'on') as unknown
    if (!mod || typeof mod !== 'object') return null
    const candidate = mod as Partial<ElectronRuntime>
    if (typeof candidate.screen?.getPrimaryDisplay !== 'function') return null
    if (typeof candidate.desktopCapturer?.getSources !== 'function') return null
    return candidate as ElectronRuntime
  } catch {
    return null
  }
}

/** 通过 Electron desktopCapturer 截取主显示器。 */
export async function captureScreenWithElectron(): Promise<DriverResult<ComputerUseScreenCapture>> {
  const electron = getElectronRuntime()
  if (!electron) {
    return { ok: false, error: '当前运行环境不提供 Electron 截图能力（desktopCapturer 不可用）。' }
  }

  try {
    const primary = electron.screen.getPrimaryDisplay()
    const width = Math.max(1, Math.round(primary.size.width * primary.scaleFactor))
    const height = Math.max(1, Math.round(primary.size.height * primary.scaleFactor))
    const sources = await electron.desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width, height },
    })
    const source = sources.find((item) => item.display_id === String(primary.id)) ?? sources[0]
    if (!source) {
      return { ok: false, error: '未找到任何屏幕来源，截图失败。' }
    }
    const png = source.thumbnail.toPNG()
    const size = source.thumbnail.getSize()
    if (!png || png.length === 0) {
      return { ok: false, error: '屏幕截图返回空图像，可能缺少屏幕录制权限。' }
    }
    return {
      ok: true,
      data: {
        png,
        width: size.width,
        height: size.height,
        scaleFactor: primary.scaleFactor,
        source: 'electron:desktopCapturer',
      },
    }
  } catch (error) {
    return { ok: false, error: `调用 Electron 截图失败：${describeError(error)}` }
  }
}

/**
 * macOS 兜底：调用系统自带的 `/usr/sbin/screencapture` 抓取主显示器。
 *
 * 仅在 Electron 截图不可用时使用；未安装该命令时返回可读错误。
 */
export function captureScreenWithScreencapture(): DriverResult<ComputerUseScreenCapture> {
  const binary = '/usr/sbin/screencapture'
  if (!existsSync(binary)) {
    return { ok: false, error: '未找到系统截图命令 /usr/sbin/screencapture。' }
  }

  let workDir: string | null = null
  try {
    workDir = mkdtempSync(join(tmpdir(), 'proma-computer-use-'))
    const outputPath = join(workDir, 'screen.png')
    const result = spawnSync(binary, ['-x', '-t', 'png', outputPath], { encoding: 'buffer' })
    if (result.error) {
      return { ok: false, error: `调用 screencapture 失败：${describeError(result.error)}` }
    }
    if (result.status !== 0 || !existsSync(outputPath)) {
      return { ok: false, error: `screencapture 退出码 ${String(result.status)}，截图未生成。` }
    }
    const png = new Uint8Array(readFileSync(outputPath))
    return {
      ok: true,
      data: {
        png,
        width: 0,
        height: 0,
        scaleFactor: 1,
        source: 'macos:screencapture',
      },
    }
  } catch (error) {
    return { ok: false, error: `screencapture 截图失败：${describeError(error)}` }
  } finally {
    if (workDir) {
      try {
        rmSync(workDir, { recursive: true, force: true })
      } catch {
        // 临时目录清理失败不影响结果
      }
    }
  }
}

/** 从 PNG 头部解析宽高（用于 screencapture 兜底路径补齐尺寸）。 */
export function readPngDimensions(png: Uint8Array): { width: number; height: number } | null {
  // PNG 签名 8 字节 + IHDR 长度 4 字节 + "IHDR" 4 字节 + 宽 4 字节 + 高 4 字节
  if (png.length < 24) return null
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  for (let index = 0; index < signature.length; index++) {
    if (png[index] !== signature[index]) return null
  }
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength)
  return { width: view.getUint32(16, false), height: view.getUint32(20, false) }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
