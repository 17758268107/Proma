/**
 * Agent 终端复用策略（v0.23.62 Windows 终端复用）
 *
 * 目标：Agent 在 Windows 上复用空闲终端，后台 cd 到其他 workdir 不再反复新开窗口。
 * 纯函数：给定会话内 Agent 终端记录与当前时间，选出可安全复用的终端；
 * 若复用终端的目录与请求目录不同，生成先 `cd` 再执行原命令的序列。
 */

export interface AgentTerminalUsageRecord {
  terminalId: string
  /** 终端当前工作目录 */
  cwd: string
  /** 运行状态；只有 running 才可能被复用 */
  status: 'running' | 'exited'
  /** 最近一次由 Agent 写入命令的时间（ms epoch）；从未写入过为 0 */
  lastCommandAt: number
  /** 终端是否被用户显式聚焦过（用户正在看/操作时不复用） */
  userFocused: boolean
  /**
   * 该终端是否仍有活：后台任务登记表里有 running 任务且近期有活动
   * （前台命令还在跑，或后台进程仍在产出）。缺省视为 false。
   * 只有登记表明确给出 true 才会阻止复用，因此没有登记任务时判定与引入本字段前逐字一致。
   */
  hasRunningWork?: boolean
}

export interface ReusableTerminalDecision {
  /** 选中的终端；null 表示没有可安全复用的终端，应新开 */
  terminal: AgentTerminalUsageRecord | null
  /** 复用时需要先切换到的目录（与终端目录一致时为 null） */
  cdTo: string | null
  /** 实际写入的命令序列（可能含 cd 前缀） */
  command: string
}

/** 空闲判定：最近一次命令后静默超过该时长才视为空闲。 */
export const AGENT_TERMINAL_IDLE_MS = 1500

/** 归一化路径用于比较：统一分隔符、去掉结尾斜杠；Windows 盘符整体小写。 */
export function normalizeTerminalPath(path: string | undefined): string {
  const raw = (path ?? '').trim()
  if (!raw) return ''
  const posix = raw.replace(/\\/g, '/')
  const withoutTrailing = posix.length > 1 && posix.endsWith('/') ? posix.slice(0, -1) : posix
  return /^[a-zA-Z]:/.test(withoutTrailing) ? withoutTrailing.toLowerCase() : withoutTrailing
}

/** 命令是否已自带目录切换（不再叠加 cd 前缀）。 */
export function commandAlreadyChangesDirectory(command: string): boolean {
  return /^\s*(cd|pushd|Set-Location|sl)\b/i.test(command)
}

/**
 * 回收保护判定：终端是否被后台活占住。
 * 独立导出，让调用方（terminal-service）与单测共用同一口径；未提供信号时恒为 false。
 */
export function hasTerminalRunningWork(record: AgentTerminalUsageRecord): boolean {
  return record.hasRunningWork === true
}

/**
 * 选择可复用的空闲终端。
 * 规则：
 * 1. 只在 running 且未被用户聚焦的终端中选择；
 * 2. 目录完全匹配优先（免 cd）；
 * 3. 否则选「最近一次命令最旧」的空闲终端（最可能已无事可做）；
 * 4. 空闲判定：now - lastCommandAt >= idleMs；从未执行过命令（lastCommandAt === 0）视为空闲。
 * 5. 目录不同且命令本身不带 cd 时，前置 `cd <dir>`。
 * 6. 仍有前台命令或后台进程的终端（hasRunningWork）不算空闲，不参与复用。
 */
export function pickReusableAgentTerminal(
  records: readonly AgentTerminalUsageRecord[],
  request: { cwd?: string; command: string; now: number; idleMs?: number },
): ReusableTerminalDecision {
  const idleMs = request.idleMs ?? AGENT_TERMINAL_IDLE_MS
  const candidates = records.filter((record) => record.status === 'running' && !record.userFocused)
  if (candidates.length === 0) return { terminal: null, cdTo: null, command: request.command }

  const isIdle = (record: AgentTerminalUsageRecord): boolean =>
    (record.lastCommandAt === 0 || request.now - record.lastCommandAt >= idleMs)
    && !hasTerminalRunningWork(record)

  const wantCwd = normalizeTerminalPath(request.cwd)
  const exactMatch = wantCwd
    ? candidates.find((record) => isIdle(record) && normalizeTerminalPath(record.cwd) === wantCwd)
    : undefined
  if (exactMatch) {
    return { terminal: exactMatch, cdTo: null, command: request.command }
  }

  const idleOthers = candidates.filter((record) => isIdle(record) && (!wantCwd || normalizeTerminalPath(record.cwd) !== wantCwd))
  if (idleOthers.length === 0) return { terminal: null, cdTo: null, command: request.command }

  // 选最近一次命令最旧的空闲终端；从未执行过的排在最前。
  const oldest = idleOthers.reduce((best, record) => (
    record.lastCommandAt < best.lastCommandAt ? record : best
  ), idleOthers[0]!)

  const needCd = wantCwd && normalizeTerminalPath(oldest.cwd) !== wantCwd && !commandAlreadyChangesDirectory(request.command)
  if (needCd) {
    // cd 目标用原始路径（保留大小写），仅比较时用归一化形式。
    const rawCwd = (request.cwd ?? '').trim()
    return { terminal: oldest, cdTo: rawCwd, command: `cd ${quoteTerminalPath(rawCwd)} && ${request.command}` }
  }
  return { terminal: oldest, cdTo: null, command: request.command }
}

/** 给目录加引号，兼容含空格的路径。 */
export function quoteTerminalPath(path: string): string {
  return /[\s&|;()^]/.test(path) ? `"${path}"` : path
}
