#!/usr/bin/env bun
/**
 * 复制 resources/ 到 dist/resources/。
 *
 * 原脚本是 POSIX 的 `cp -r resources dist/ 2>/dev/null || true`，在 Windows 下
 * 会静默失败（exit 0 但没有任何复制），导致 dist/resources 缺失：
 * - 原生启动页 startup-splash/index.html 加载失败
 * - 窗口图标、托盘图标找不到资源
 * 这里用 Node fs 的 cpSync 实现跨平台复制。
 */
import { cpSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dir, '..')
const src = join(root, 'resources')
const dest = join(root, 'dist', 'resources')

if (!existsSync(src)) {
  console.warn('[copy-resources] 未找到 resources 目录，跳过复制')
  process.exit(0)
}

mkdirSync(join(root, 'dist'), { recursive: true })
cpSync(src, dest, { recursive: true })
console.log(`[copy-resources] 已复制 resources → dist/resources`)
