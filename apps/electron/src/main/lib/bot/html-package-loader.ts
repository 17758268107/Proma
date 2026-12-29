/**
 * HTML 离线包后台解析器（Stage D 强行移植 · D7 周边）
 *
 * 官方 slice：`src/main/lib/bot/html-package-loader.ts`（stageD 有切片，逐行移植）。
 * worker 线程 + 30s 闲置回收 + 8 并发闸门 + invalidate 缓存失效。
 *
 * 本地差异（核心 + 桩，如实标注）：官方把解析放在
 * `html-package-worker.{ts,cjs}`（独立 worker 文件，**未随 slice 提供、本地不存在**）。
 * 本实现保留完整 worker 调度结构；worker 文件缺失时（构造 Worker 抛
 * MODULE_NOT_FOUND）**自动降级为进程内解析**（用 preview-file.readPreviewFile +
 * html-package.htmlPackage 在 loader 内联跑，行为等价、少一次线程切换）。
 * TODO(D9)：落 `html-package-worker.cjs`（内容 = readPreviewFile+htmlPackage+
 * post 回传 {id,files}），把 in-process 分支切回线程。
 */

import { join, sep } from 'node:path'
import { Worker } from 'node:worker_threads'
import { previewLimits } from './bot-preview-format'
import { htmlPackage, type HtmlPackage, type HtmlPackageFile } from './html-package'
import { readPreviewFile } from './preview-file'

/** 解析请求（worker 与降级通道共用；input 直接 postMessage）。 */
export interface HtmlPackageLoadInput {
  /** 条目磁盘绝对路径 */
  path: string
  /** 是否 .html.zip 离线包（false = 纯 HTML 文件） */
  archive: boolean
  /** 只解入口文件（首屏快） */
  indexOnly?: boolean
  /** 先取 packageSignature 的内容键，防读中换文件 */
  expected?: string
}

/** 并发闸门（官方 slice：pending ≥ 8 拒绝）。 */
const MAX_PENDING = 8
/** 闲置回收（官方 30s）。 */
const IDLE_MS = 30_000

/** 进程内降级解析（worker 文件未落盘时的等价通道）。 */
function parseInProcess(input: HtmlPackageLoadInput): HtmlPackage {
  const limit = input.archive ? previewLimits.package : previewLimits.html
  const bytes = readPreviewFile(input.path, limit, false, input.expected)
  return htmlPackage(bytes, input.archive, input.indexOnly)
}

/** 创建离线包解析器（官方 createHtmlPackageLoader 移植 + 降级分支）。 */
export function createHtmlPackageLoader(): {
  load: (input: HtmlPackageLoadInput) => Promise<HtmlPackage>
  clear: () => void
  invalidate: () => void
} {
  let worker: Worker | undefined
  let idle: ReturnType<typeof setTimeout> | undefined
  let next = 0
  let workerBroken = false
  const pending = new Map<number, { resolve: (files: HtmlPackage) => void; reject: (error: Error) => void }>()

  function clear(): void {
    if (idle) clearTimeout(idle)
    const current = worker
    worker = undefined
    if (current) void current.terminate()
    for (const request of pending.values()) request.reject(new Error('网页包读取已取消，请重新打开。'))
    pending.clear()
  }

  function start(): Worker | undefined {
    const entry = join(__dirname, process.versions.bun ? 'html-package-worker.ts' : 'html-package-worker.cjs')
      .replace(`${sep}app.asar${sep}`, `${sep}app.asar.unpacked${sep}`)
    let current: Worker
    try {
      current = new Worker(entry)
    } catch {
      // 本地 worker 文件未落盘：标记降级（TODO(D9) 见文件头）
      workerBroken = true
      return undefined
    }
    current.on('message', ({ id, files, error }: { id: number; files?: Array<{ name: string; mime: string; bytes: Uint8Array }>; error?: string }) => {
      const request = pending.get(id)
      if (!request || worker !== current) return
      pending.delete(id)
      if (files) request.resolve(new Map<string, HtmlPackageFile>(files.map((file) => [file.name, { mime: file.mime, data: Buffer.from(file.bytes) }])))
      else request.reject(new Error(error ?? '网页包读取失败，请下载原件。'))
      if (!pending.size) {
        idle = setTimeout(clear, IDLE_MS)
        idle.unref()
        current.unref()
      }
    })
    const failed = () => {
      if (worker === current) clear()
    }
    current.once('error', failed)
    current.once('exit', failed)
    return current
  }

  function load(input: HtmlPackageLoadInput): Promise<HtmlPackage> {
    if (workerBroken) {
      try {
        return Promise.resolve(parseInProcess(input))
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error('网页包读取失败，请下载原件。'))
      }
    }
    if (pending.size >= MAX_PENDING) return Promise.reject(new Error('网页包读取中，请稍后重试。'))
    if (idle) clearTimeout(idle)
    const current = worker ??= start()
    if (!current) {
      try {
        return Promise.resolve(parseInProcess(input))
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error('网页包读取失败，请下载原件。'))
      }
    }
    current.ref()
    const id = ++next
    return new Promise<HtmlPackage>((resolve, reject) => {
      pending.set(id, { resolve, reject })
      current.postMessage({ ...input, id })
    })
  }

  return { load, clear, invalidate: () => worker?.postMessage(null) }
}
