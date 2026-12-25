/**
 * git 子进程超时策略（v0.23.34 对齐）。
 *
 * 对话启动路径上的 git 校验（例如活动 worktree 是否仍然有效）最多等 3 秒：
 * 掉线的 NAS / 网络共享路径不能把 Agent 会话一直卡在开始之前。
 * 其余读取（改动区、单文件 diff、worktree 列表等）保留 10 秒，
 * 避免大仓库的正常查询被过早判定为失败而读空。
 */
export const GIT_COMMAND_TIMEOUT_MS = 10_000

/** 对话/运行启动路径上的 git 命令上限。 */
export const GIT_COMMAND_RUN_PATH_TIMEOUT_MS = 3_000

/**
 * 解析单次 git 命令的超时：显式传入且为正数时生效，否则回退默认值。
 * 非法值（0、负数、NaN、Infinity）一律回退，避免命令永久占据全局信号量。
 */
export function resolveGitCommandTimeoutMs(explicitTimeoutMs?: number): number {
  if (explicitTimeoutMs === undefined) return GIT_COMMAND_TIMEOUT_MS
  if (!Number.isFinite(explicitTimeoutMs) || explicitTimeoutMs <= 0) return GIT_COMMAND_TIMEOUT_MS
  return explicitTimeoutMs
}
