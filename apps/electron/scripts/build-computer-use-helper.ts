#!/usr/bin/env bun
/**
 * 编译 Computer Use 注入辅助进程为自包含二进制，打进桌面构建。
 *
 * 背景：Electron 主进程是 Node 运行时，没有 bun:ffi，无法直接 dlopen user32.dll /
 * CoreGraphics；键鼠注入改由本辅助进程在 Bun 运行时里执行同一套平台驱动。
 *
 * 设计：
 * - 用 `bun build --compile` 把 `src/utility/computer-use-helper.ts` 打成单个
 *   自包含可执行文件，用户机器无需安装 bun 即可运行。
 * - 输出到 `apps/electron/resources/bin/`，由 electron-builder 经 extraResources
 *   打进 `process.resourcesPath/bin/`（与 proma CLI 同一分发路径）。
 * - 本机架构编译：CI 每个 runner 即目标平台，各自产出宿主架构二进制。
 *
 * 在 electron app 的 build 链中调用（见 package.json build:computer-use-helper）。
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, statSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const color = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
}

// apps/electron/scripts → apps/electron
const electronDir = resolve(import.meta.dir, '..')
const helperEntry = join(electronDir, 'src/utility/computer-use-helper.ts')

const isWindows = process.platform === 'win32'
const binName = isWindows ? 'computer-use-helper.exe' : 'computer-use-helper'
const outDir = join(electronDir, 'resources/bin')
const outFile = join(outDir, binName)

function fail(msg: string): never {
  console.error(`${color.red}${color.bold}[build:computer-use-helper] ${msg}${color.reset}`)
  process.exit(1)
}

if (!existsSync(helperEntry)) {
  fail(`找不到辅助进程入口: ${helperEntry}`)
}

mkdirSync(outDir, { recursive: true })

console.log(`${color.cyan}[build:computer-use-helper]${color.reset} 编译注入辅助进程 → ${color.dim}${outFile}${color.reset}`)

// ── Windows 短路径 workaround（与 build-cli.ts 相同）──
// bun build --compile 在 Windows 上尝试复制自身到临时目录时，
// 若 bun.exe 位于过长路径（如 ~/.bun/bin/bun.exe）会报 ENOENT。
let tempBunPath: string | undefined
const compileArgs = ['build', '--compile', '--outfile', outFile, helperEntry]

if (isWindows) {
  const tmpDir = tmpdir()
  const bunName = `bun-temp-${Date.now()}-${process.pid}.exe`
  tempBunPath = join(tmpDir, bunName)

  try {
    copyFileSync(process.execPath, tempBunPath)
    compileArgs.splice(2, 0, '--compile-executable-path', tempBunPath)
    console.log(`${color.dim}[build:computer-use-helper] Windows 短路径 workaround: ${tempBunPath}${color.reset}`)
  } catch (err) {
    tempBunPath = undefined
    console.warn(`${color.yellow}[build:computer-use-helper] 无法复制 bun 到临时目录: ${err}，尝试直接编译${color.reset}`)
  }
}

const started = Date.now()
try {
  const result = spawnSync('bun', compileArgs, { cwd: electronDir, stdio: 'inherit' })
  if (result.status !== 0) {
    fail(`bun build --compile 失败（exit ${result.status}）`)
  }
  if (!existsSync(outFile)) {
    fail(`编译完成但未产出二进制: ${outFile}`)
  }
} finally {
  if (tempBunPath) {
    try {
      unlinkSync(tempBunPath)
    } catch {
      console.warn(`${color.yellow}[build:computer-use-helper] 无法删除临时 bun 副本: ${tempBunPath}${color.reset}`)
    }
  }
}

const sizeMb = (statSync(outFile).size / 1024 / 1024).toFixed(0)
const elapsed = ((Date.now() - started) / 1000).toFixed(1)
console.log(
  `${color.green}${color.bold}[build:computer-use-helper] ✓${color.reset} ${binName} (${sizeMb}MB, ${elapsed}s)`,
)
