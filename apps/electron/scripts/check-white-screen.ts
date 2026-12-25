#!/usr/bin/env bun
/**
 * 白屏防护检查入口（v0.20.35 对齐）
 *
 * 在 electron-builder 之前运行：确认主进程与 preload 入口、渲染 index.html
 * 以及页面引用到的构建产物都真实存在且非空。发现「必白屏」问题时以非零退出，
 * 打包流程随即中止，坏产物不会被写出。
 *
 * 使用：bun run scripts/check-white-screen.ts
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import {
  collectWhiteScreenIssues,
  extractAssetReferences,
  isExternalReference,
  type FileProbe,
} from './white-screen-guard'

const appRoot = resolve(import.meta.dir, '..')
const distDir = resolve(appRoot, 'dist')
const rendererDir = resolve(distDir, 'renderer')
const indexHtmlPath = resolve(rendererDir, 'index.html')

/** 探测文件存在性与大小；目录或不可读一律按缺失处理 */
function probe(filePath: string): FileProbe {
  if (!existsSync(filePath)) return { exists: false, size: 0 }
  try {
    const stat = statSync(filePath)
    return { exists: true, size: stat.isFile() ? stat.size : 0 }
  } catch {
    return { exists: false, size: 0 }
  }
}

/** 把 index.html 里的引用解析成磁盘路径 */
function resolveRendererAsset(ref: string): string {
  // 根绝对路径在 file:// 下由浏览器解析到磁盘根；这里按字面解析，纯函数会单独报错
  if (isAbsolute(ref)) return ref
  return resolve(rendererDir, ref)
}

const entryFiles = [
  { label: '主进程入口 dist/main.cjs', probe: probe(resolve(distDir, 'main.cjs')) },
  { label: '预加载入口 dist/preload.cjs', probe: probe(resolve(distDir, 'preload.cjs')) },
]

let indexHtml: string | null
try {
  indexHtml = readFileSync(indexHtmlPath, 'utf-8')
} catch {
  indexHtml = null
}

const referencedAssets =
  indexHtml === null
    ? []
    : extractAssetReferences(indexHtml)
        .filter((ref) => !isExternalReference(ref))
        .map((ref) => ({ ref, probe: probe(resolveRendererAsset(ref)) }))

const issues = collectWhiteScreenIssues({
  entryFiles,
  indexHtml,
  referencedAssets,
  // 渲染侧挂载点固定为 #root（见 src/renderer/index.html）
  requiredElementIds: ['root'],
})

if (issues.length > 0) {
  console.error('[白屏防护] 构建产物存在必白屏问题，已阻止写出：')
  for (const issue of issues) console.error(`  - ${issue}`)
  process.exit(1)
}

console.log('[白屏防护] 构建产物校验通过：入口、渲染页与引用产物齐全')
