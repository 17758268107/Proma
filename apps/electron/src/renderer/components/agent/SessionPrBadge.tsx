/**
 * 会话 PR 状态徽标（v0.22.28）
 *
 * 在侧栏会话行上显示当前仓库分支的 PR 状态。开源版不接 GitHub 私有后端：
 * 通过本机已登录的 `gh` CLI 查询（BYOK），gh 缺失或未授权时静默不显示。
 *
 * 解析顺序：会话活动 worktree → 项目根目录；worktree 已失效时回退当前目录。
 */

import * as React from 'react'
import { useAtomValue } from 'jotai'
import { GitPullRequest, GitMerge, CircleDashed } from 'lucide-react'
import { agentSessionsAtom, agentWorkspacesAtom } from '@/atoms/agent-atoms'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import type { BranchPullRequestStatus } from '@proma/shared'

interface PrContext {
  repoPath: string
  branch?: string
}

/** 从会话与工作区元数据解析 PR 查询上下文；无可用仓库时返回 null。 */
export function resolveSessionPrContext(
  sessionId: string,
  sessions: readonly { id: string; workspaceId?: string; activeWorktree?: { path: string; branch: string } }[],
  workspaces: readonly { id: string; projectRootPath?: string }[],
): PrContext | null {
  const session = sessions.find((s) => s.id === sessionId)
  if (!session) return null
  // 活动 worktree 优先；worktree 缺失（失效/未选）时回退项目根目录。
  if (session.activeWorktree?.path) {
    return { repoPath: session.activeWorktree.path, branch: session.activeWorktree.branch }
  }
  const workspace = workspaces.find((w) => w.id === session.workspaceId)
  if (workspace?.projectRootPath) {
    return { repoPath: workspace.projectRootPath }
  }
  return null
}

export interface SessionPrBadgeProps {
  sessionId: string
  className?: string
}

function stateIcon(state: string, isDraft: boolean): React.ReactNode {
  if (state === 'merged') return <GitMerge className="size-3" />
  if (isDraft) return <CircleDashed className="size-3" />
  return <GitPullRequest className="size-3" />
}

function stateClass(state: string, isDraft: boolean): string {
  if (state === 'merged') return 'text-violet-500'
  if (state === 'closed') return 'text-red-500'
  if (isDraft) return 'text-muted-foreground'
  return 'text-green-600 dark:text-green-400'
}

export function SessionPrBadge({ sessionId, className }: SessionPrBadgeProps): React.ReactElement | null {
  const sessions = useAtomValue(agentSessionsAtom)
  const workspaces = useAtomValue(agentWorkspacesAtom)
  const [status, setStatus] = React.useState<BranchPullRequestStatus | null>(null)

  const context = React.useMemo(
    () => resolveSessionPrContext(sessionId, sessions, workspaces),
    [sessionId, sessions, workspaces],
  )

  React.useEffect(() => {
    if (!context) {
      setStatus(null)
      return
    }
    let cancelled = false
    void window.electronAPI.getBranchPrStatus(sessionId, context.repoPath, context.branch)
      .then((result) => {
        if (!cancelled) setStatus(result)
      })
      .catch(() => {
        if (!cancelled) setStatus(null)
      })
    return () => { cancelled = true }
  }, [sessionId, context])

  if (!status) return null

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className={cn(
            'flex-shrink-0 inline-flex items-center gap-0.5 rounded px-1 text-[10px] font-medium tabular-nums',
            stateClass(status.state, status.isDraft),
            className,
          )}
        >
          {stateIcon(status.state, status.isDraft)}
          #{status.number}
        </span>
      </TooltipTrigger>
      <TooltipContent side="right" className="max-w-[280px]">
        <p className="text-[12px] font-medium">{status.title}</p>
        <p className="mt-0.5 text-[11px] text-muted-foreground">
          {status.headRefName} · {status.isDraft ? '草稿' : status.state === 'open' ? '评审中' : status.state === 'merged' ? '已合并' : '已关闭'}
        </p>
      </TooltipContent>
    </Tooltip>
  )
}
