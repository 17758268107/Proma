/**
 * 回合改动采集器（Stage D 强行移植 · D7 周边）
 *
 * ⚠️ slice 缺失说明：`turn-changes-collector.ts` / `turn-changes-service.ts`
 * 不在 stageD，官方 0.25.52 main.cjs 的对应模块是
 * `src/main/lib/turn-changes/{index,recorder,capture,compare,git,numstat,paths}.ts`
 * （官方导出面已从 main.cjs `turn_changes_exports` 实证：TurnRecorder /
 * beginTurnChanges / preExecuteTurnTool / finishTurnChanges / getTurnChanges /
 * getTurnFileDiff / disposeTurnChanges / captureFile / compareText 等）。
 * 完整 recorder 含 git numstat、shell 命令解析、捕获缓存等，slice 只给出头部，
 * 无法逐行还原 → 本文件是**核心 + 桩**：
 * - 核心：显式路径快照（capture/same/inside/temp 判定）+ 回合前后对比出
 *   added/modified/deleted；简单行级 text diff。
 * - 桩：shell 命令的副作用推断只给保守启发式 `mayMutateCommand`（不做 git
 *   解析）；git 基线对比不做（本地 Bot 工作目录常非 git 仓库）。TODO(D9)：
 *   按官方 recorder.ts 补 shell 解析与 git 通道。
 *
 * 文件命名按任务清单放 `bot/` 下（turn-changes-collector/service），
 * 官方是 `turn-changes/` 目录聚合导出，D8 装配按本文件 API 接即可。
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { tmpdir } from 'node:os'

/** 采集快照：小文本文件带内容，其余只留指纹。 */
export interface FileCapture {
  size: number
  mtimeMs: number
  text?: string
}

/** 回合内单文件改动。 */
export interface TurnFileChange {
  path: string
  kind: 'added' | 'modified' | 'deleted'
  before?: FileCapture
  after?: FileCapture
}

/** 单文件文本捕获上限（超出只留指纹；对齐 file-preview 的护栏思路）。 */
export const CAPTURE_TEXT_LIMIT = 512 * 1024

/** POSIX 化展示路径。 */
export function toPosix(path: string): string {
  return path.replaceAll('\\', '/')
}

/** 规范化绝对路径（大小写仅折叠盘符，保持可逆）。 */
export function canonicalPath(path: string): string {
  return resolve(path)
}

/** target 是否位于 dir 内（含 dir 本身）。 */
export function isInside(dir: string, target: string): boolean {
  const rel = relative(canonicalPath(dir), canonicalPath(target))
  return rel === '' || (!!rel && !rel.startsWith('..') && !isAbsolute(rel))
}

/** 临时目录根（官方 temporaryRoots 核心版：os tmpdir + Proma 预览临时区）。 */
export function temporaryRoots(): string[] {
  return [tmpdir()]
}

/** 是否临时路径（活动展示时过滤）。 */
export function isTemporaryPath(path: string): boolean {
  return temporaryRoots().some((root) => isInside(root, path))
}

/** 读取捕获快照；不存在返回 undefined。 */
export function captureFile(path: string): FileCapture | undefined {
  try {
    const stat = statSync(path)
    if (!stat.isFile()) return undefined
    const base: FileCapture = { size: stat.size, mtimeMs: stat.mtimeMs }
    if (stat.size <= CAPTURE_TEXT_LIMIT) {
      try {
        base.text = readFileSync(path, 'utf8')
      } catch {
        /* 二进制或权限问题：只留指纹 */
      }
    }
    return base
  } catch {
    return undefined
  }
}

/** 两份捕获是否等价（文本优先比对，退化到指纹）。 */
export function sameCapture(a?: FileCapture, b?: FileCapture): boolean {
  if (!a && !b) return true
  if (!a || !b) return false
  if (a.text !== undefined && b.text !== undefined) return a.text === b.text
  return a.size === b.size && a.mtimeMs === b.mtimeMs
}

/**
 * 编辑/写类工具参数 → 受影响路径（官方 resolveToolMutationPath 核心版：
 * 只认常见字段名，bash 一律返回 undefined 交给 mayMutateCommand）。
 */
export function resolveToolMutationPath(toolName: string, input: any, cwd: string): string | undefined {
  const raw = input?.path ?? input?.file_path ?? input?.filePath ?? input?.file
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  return canonicalPath(isAbsolute(raw) ? raw : resolve(cwd, raw))
}

/** shell 命令是否可能改动文件（保守启发式桩：重定向/常见改写命令名）。 */
export function mayMutateCommand(command: string): boolean {
  return /(^|[^>])>>?\s|\b(rm|mv|cp|touch|mkdir|rmdir|tee|sed\s+-i|perl\s+-pi|git\s+(apply|checkout|reset|clean|commit|add))\b/i.test(command)
}

/** 回合内被跟踪文件的改动采集器（官方 TurnRecorder 核心版）。 */
export class TurnRecorder {
  private cwd = process.cwd()
  private tracked = new Map<string, FileCapture | undefined>()

  /** 开始回合：key 为回合标识，cwd 为该回合工作目录。 */
  begin(_key: string, cwd: string): void {
    this.cwd = canonicalPath(cwd)
    this.tracked = new Map()
  }

  /** 工具执行前登记路径（记下当前快照，作为 before）。 */
  preExecute(toolName: string, input: any): void {
    if (toolName === 'bash' || toolName === 'shell') return
    const path = resolveToolMutationPath(toolName, input, this.cwd)
    if (!path || !isInside(this.cwd, path)) return
    if (!this.tracked.has(path)) this.tracked.set(path, captureFile(path))
  }

  /** 回合结束：对比快照，产出改动清单并保留供查询。 */
  finish(): TurnFileChange[] {
    const changes: TurnFileChange[] = []
    for (const [path, before] of this.tracked) {
      const after = captureFile(path)
      if (!before && after) changes.push({ path: toPosix(relative(this.cwd, path)), kind: 'added', after })
      else if (before && !after) changes.push({ path: toPosix(relative(this.cwd, path)), kind: 'deleted', before })
      else if (before && after && !sameCapture(before, after)) changes.push({ path: toPosix(relative(this.cwd, path)), kind: 'modified', before, after })
    }
    this.lastChanges = changes
    return changes
  }

  private lastChanges: TurnFileChange[] = []

  /** 上一回合的改动清单。 */
  getTurnChanges(): TurnFileChange[] {
    return this.lastChanges
  }

  /** 单文件的回合前后文本（渲染层自己做语法高亮 diff）。 */
  getTurnFileDiff(relPath: string): { before?: string; after?: string } | undefined {
    const path = canonicalPath(resolve(this.cwd, relPath))
    const entry = [...this.tracked.entries()].find(([tracked]) => tracked === path)
    if (!entry) return undefined
    return { before: entry[1]?.text, after: captureFile(path)?.text }
  }
}

/**
 * 行级文本 diff（官方 compareText 桩：公共前后缀 + 中段整体替换）。
 * 够活动面板展示"改了哪几行"；精确 LCS/numstat 属 D9 差集。
 */
export function compareText(before?: string, after?: string): string {
  const oldLines = (before ?? '').split('\n')
  const newLines = (after ?? '').split('\n')
  let head = 0
  while (head < oldLines.length && head < newLines.length && oldLines[head] === newLines[head]) head += 1
  let tail = 0
  while (tail < oldLines.length - head && tail < newLines.length - head
    && oldLines[oldLines.length - 1 - tail] === newLines[newLines.length - 1 - tail]) tail += 1
  const removed = oldLines.slice(head, oldLines.length - tail)
  const added = newLines.slice(head, newLines.length - tail)
  const lines: string[] = []
  for (const line of removed) lines.push(`- ${line}`)
  for (const line of added) lines.push(`+ ${line}`)
  if (!lines.length) return '（无差异）'
  if (lines.length > 200) return `${lines.slice(0, 200).join('\n')}\n…（差异过长已截断）`
  return lines.join('\n')
}
