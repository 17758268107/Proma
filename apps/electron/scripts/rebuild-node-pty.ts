/**
 * node-pty 原生构建容错（dev 启动链）
 *
 * 优先用 electron-rebuild 构建与当前 Electron ABI 匹配的二进制。
 * 构建失败时（典型场景：Windows 的 VS Build Tools 未安装「Spectre 缓解库」组件，
 * node-pty 的 binding.gyp 要求 SpectreMitigation 导致 MSB8040），
 * 若 node-pty 自带 prebuilds 中存在当前平台/架构的产物，则降级继续——
 * node-pty 运行时会按 build/Release → build/Debug → prebuilds/{platform}-{arch} 的顺序加载，
 * 缺失构建产物时会自动回退到官方预编译二进制。
 *
 * 两个条件都不满足时保留原始失败退出码，避免把真实环境问题静默吞掉。
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'

const electronRoot = process.cwd()
const prebuildDir = join(electronRoot, 'node_modules', 'node-pty', 'prebuilds', `${process.platform}-${process.arch}`)
const prebuildEntry = join(prebuildDir, 'pty.node')

const rebuild = Bun.spawnSync(['electron-rebuild', '-f', '-w', 'node-pty'], {
  cwd: electronRoot,
  shell: true,
  stdout: 'inherit',
  stderr: 'inherit',
  stdin: 'ignore',
})

if (rebuild.exitCode === 0) {
  // 与既有脚本行为一致：构建成功后确保 Unix spawn-helper 具备可执行位
  const helper = Bun.spawnSync(['bun', 'run', 'ensure:node-pty-helper'], {
    cwd: electronRoot,
    shell: true,
    stdout: 'inherit',
    stderr: 'inherit',
    stdin: 'ignore',
  })
  process.exit(helper.exitCode ?? 0)
}

if (existsSync(prebuildEntry)) {
  console.warn(`[node-pty] electron-rebuild 失败（退出码 ${rebuild.exitCode}），已降级使用自带 prebuilds：${prebuildEntry}`)
  console.warn('[node-pty] 终端功能仍可用；如需原生构建，请在 Visual Studio Installer 中安装「Spectre 缓解库」组件（或对应平台的构建依赖）后重试。')
  process.exit(0)
}

console.error(`[node-pty] electron-rebuild 失败（退出码 ${rebuild.exitCode}），且平台 ${process.platform}-${process.arch} 无可用 prebuilds，终端功能将不可用。`)
process.exit(rebuild.exitCode ?? 1)
