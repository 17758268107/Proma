/**
 * SkillCard — Agent 技能视图中的 Skill 卡片（商店风）
 *
 * 整卡可点击在当前 Skills 视图中打开详情；右上角开关与「更新」按钮独立响应（阻止冒泡）。
 * 底部脚注按官方文档口径展示「来源 + 版本 + 用量」同一行，用量支持悬停查看会话数。
 */

import * as React from 'react'
import { Sparkles, RefreshCw, ShieldCheck, ArrowDownToLine, PowerOff } from 'lucide-react'
import { Switch } from '@/components/ui/switch'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import type { SkillMeta, SkillUsageRecord } from '@proma/shared'
import { buildUsageTooltip, formatLastUsedAt } from './skillsUsageView'

interface SkillCardProps {
  skill: SkillMeta
  isBuiltin: boolean
  updating: boolean
  /** 使用统计；缺失时按「未使用」展示。 */
  usage?: SkillUsageRecord
  /** 「30 天未用」视角下的一键停用；未提供时不显示。 */
  onDisable?: () => void
  onOpen: () => void
  onToggle: (enabled: boolean) => void
  onUpdate: () => void
}

export function SkillCard({ skill, isBuiltin, updating, usage, onDisable, onOpen, onToggle, onUpdate }: SkillCardProps): React.ReactElement {
  const lastUsedLabel = formatLastUsedAt(usage)
  const usageTooltip = buildUsageTooltip(usage)
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onOpen()
        }
      }}
      className={cn(
        'group relative flex h-full flex-col gap-2.5 rounded-xl border border-border/60 bg-content-area p-3.5 text-left transition-all cursor-pointer',
        'hover:border-border hover:shadow-sm focus:outline-none focus-visible:ring-1 focus-visible:ring-ring',
        !skill.enabled && 'opacity-55',
      )}
    >
      <div className="flex items-start gap-2.5">
        <div className="rounded-lg bg-amber-500/12 p-1.5 text-amber-500 shadow-sm shrink-0">
          <Sparkles size={16} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-sm font-medium text-foreground">{skill.name}</span>
          </div>
          <div className="mt-0.5 truncate text-xs text-muted-foreground">{skill.slug}</div>
        </div>
        <Switch
          checked={skill.enabled}
          onCheckedChange={onToggle}
          onClick={(e) => e.stopPropagation()}
          className="shrink-0"
        />
      </div>

      <p className="line-clamp-2 min-h-[36px] text-[13px] leading-5 text-muted-foreground">
        {skill.description ?? '暂无描述'}
      </p>

      {/* 底部脚注：来源 + 版本 + 用量（同一行，text-[11px]）。 */}
      <div className="mt-auto flex items-center gap-1.5 text-[11px] tabular-nums text-muted-foreground/80">
        {isBuiltin ? (
          <span className="flex items-center gap-1 rounded-md bg-blue-500/10 px-1.5 py-0.5 text-[11px] font-medium text-blue-600 dark:text-blue-400">
            <ShieldCheck size={12} /> PROMA 内置
          </span>
        ) : skill.importSource ? (
          <span className="truncate rounded-md bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
            来自 {skill.importSource.sourceWorkspaceName}
          </span>
        ) : null}

        {skill.version && (
          <span className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
            v{skill.version}
          </span>
        )}

        {usageTooltip && (
          <Tooltip>
            <TooltipTrigger asChild>
              <span
                className="truncate text-muted-foreground/80 hover:text-foreground cursor-default"
                tabIndex={0}
              >
                {lastUsedLabel}
              </span>
            </TooltipTrigger>
            <TooltipContent side="top">{usageTooltip}</TooltipContent>
          </Tooltip>
        )}
        {!usage && (
          <span className="truncate text-muted-foreground/50">{lastUsedLabel}</span>
        )}

        {onDisable && (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); onDisable() }}
                className={cn(
                  'flex items-center gap-1 rounded-md border border-border/60 px-2 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive',
                  !skill.hasUpdate && !skill.importSource && 'ml-auto',
                )}
              >
                <PowerOff size={12} />
                停用
              </button>
            </TooltipTrigger>
            <TooltipContent side="top">停用后该技能不再注入 Agent 工具集</TooltipContent>
          </Tooltip>
        )}

        {skill.hasUpdate && (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); onUpdate() }}
                disabled={updating}
                className="ml-auto flex items-center gap-1 rounded-md bg-blue-500/10 px-2 py-0.5 text-[11px] font-medium text-blue-600 hover:bg-blue-500/20 transition-colors disabled:opacity-60 dark:text-blue-400"
              >
                <RefreshCw size={12} className={cn(updating && 'animate-spin')} />
                {updating ? '更新中' : '有更新'}
              </button>
            </TooltipTrigger>
            <TooltipContent side="top">点击同步来源最新版本</TooltipContent>
          </Tooltip>
        )}
        {!skill.hasUpdate && skill.importSource && (
          <ArrowDownToLine size={12} className="ml-auto text-muted-foreground/40" />
        )}
      </div>
    </div>
  )
}
