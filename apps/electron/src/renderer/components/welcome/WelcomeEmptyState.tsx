/**
 * WelcomeEmptyState — 对话/会话空状态引导
 *
 * 在没有消息时展示：
 * 1. 个性化时段问候（夜间附月相插画）
 * 2. 过程表述模式选择（仅新建会话首屏；发送首条消息后入口随之收起）
 * 3. 平台感知的小 Tips
 *
 * Chat 模式已退役，这里不再提供 Chat/Agent 模式切换 Tab；
 * 历史 Chat 会话请从「设置 → 历史 Chat」找回。
 */

import * as React from 'react'
import { useAtomValue } from 'jotai'
import { Lightbulb, Zap, BookOpenText, type LucideIcon } from 'lucide-react'
import type { AgentNarrationMode } from '@proma/shared'
import { userProfileAtom } from '@/atoms/user-profile'
import { getRandomTip, getPlatform, type Tip } from '@/lib/tips'
import { buildMoonPhasePath, getLunarPhase, getMoonPhaseName, isMoonlitHour } from '@/lib/moon-phase'

/**
 * 月相插画：夜间（20:00 起）出现在问候语上方。
 *
 * 亮面用当前真实月相，配合柔和光晕；配色全部走主题变量，深色/浅色主题都可读。
 */
function MoonPhaseIllustration(): React.ReactElement | null {
  const hour = new Date().getHours()
  if (!isMoonlitHour(hour)) return null

  const phase = getLunarPhase()
  const radius = 26
  const path = buildMoonPhasePath(radius, phase)
  const phaseName = getMoonPhaseName(phase)

  return (
    <div className="mb-3 flex flex-col items-center gap-1.5 select-none" aria-hidden="true">
      <span className="relative inline-flex items-center justify-center">
        {/* 光晕：避免用 filter: blur，改用低透明度同心圆，主题切换更稳 */}
        <span className="absolute size-16 rounded-full bg-foreground/[0.05]" />
        <span className="absolute size-12 rounded-full bg-foreground/[0.06]" />
        <svg width={radius * 2 + 4} height={radius * 2 + 4} viewBox={`${-radius - 2} ${-radius - 2} ${radius * 2 + 4} ${radius * 2 + 4}`}>
          {/* 未照亮部分：极淡的圆盘，保证新月时仍可见轮廓 */}
          <circle cx={0} cy={0} r={radius} className="fill-foreground/[0.06]" />
          <circle cx={0} cy={0} r={radius} className="stroke-border/70" fill="none" strokeWidth={1} />
          <path d={path} className="fill-foreground/80" />
        </svg>
      </span>
      <span className="text-[11px] tracking-[0.18em] text-muted-foreground">{phaseName}</span>
    </div>
  )
}

/** 根据小时返回时段问候 */
function getGreeting(hour: number): string {
  if (hour < 6) return '夜深了'
  if (hour < 12) return '早上好'
  if (hour < 18) return '下午好'
  return '晚上好'
}

/** 过程表述模式选项定义 */
const NARRATION_OPTIONS: ReadonlyArray<{
  value: AgentNarrationMode
  label: string
  description: string
  icon: LucideIcon
}> = [
  {
    value: 'efficient',
    label: '效率模式',
    description: '运行过程中不阶段性解释，省 token、速度更快',
    icon: Zap,
  },
  {
    value: 'explanatory',
    label: '解释模式',
    description: '在可规划的重要阶段前说明要做什么，并解释关键决策',
    icon: BookOpenText,
  },
]

interface NarrationModeSelectorProps {
  sessionId: string
}

/**
 * 过程表述模式选择器。
 *
 * 会话级设置，不是全局偏好：写入会话元数据后，Prompt 构建会按模式注入不同表述规则。
 * 只改变「说多少」，不影响工具调用与实际产出；也不控制推理深度（那是模型档位的事）。
 */
function NarrationModeSelector({ sessionId }: NarrationModeSelectorProps): React.ReactElement {
  const [mode, setMode] = React.useState<AgentNarrationMode>('efficient')
  const [saving, setSaving] = React.useState(false)

  // 首屏挂载时读取会话已保存的模式；失败时保持默认效率模式，不阻塞输入。
  React.useEffect(() => {
    let cancelled = false
    window.electronAPI.listActiveAgentSessions()
      .then((sessions) => {
        if (cancelled) return
        const current = sessions.find((s) => s.id === sessionId)
        if (current?.narrationMode) setMode(current.narrationMode)
      })
      .catch((error) => console.error('[过程表述] 读取会话模式失败:', error))
    return () => { cancelled = true }
  }, [sessionId])

  const handleSelect = React.useCallback((next: AgentNarrationMode): void => {
    if (next === mode || saving) return
    const previous = mode
    setMode(next)
    setSaving(true)
    window.electronAPI.setAgentSessionNarrationMode(sessionId, next)
      .catch((error) => {
        console.error('[过程表述] 保存会话模式失败:', error)
        // 保存失败时回滚到已持久化的值，避免界面与会话状态不一致。
        setMode(previous)
      })
      .finally(() => setSaving(false))
  }, [mode, saving, sessionId])

  const activeDescription = NARRATION_OPTIONS.find((o) => o.value === mode)?.description

  return (
    <div className="flex flex-col items-center gap-2">
      <div
        role="radiogroup"
        aria-label="过程表述模式"
        className="flex items-center gap-1 rounded-full border border-border/60 bg-muted/40 p-1"
      >
        {NARRATION_OPTIONS.map((option) => {
          const selected = option.value === mode
          const Icon = option.icon
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={selected}
              title={option.description}
              onClick={() => handleSelect(option.value)}
              className={[
                'flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[12.5px] transition-colors',
                selected
                  ? 'bg-background text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground',
              ].join(' ')}
            >
              <Icon size={13} className="flex-shrink-0" />
              {option.label}
            </button>
          )
        })}
      </div>
      <p className="max-w-[420px] text-center text-[12px] leading-relaxed text-muted-foreground/80">
        {activeDescription}。会话开始后不可再切换；它不影响工具调用与实际产出，推理深度请在模型档位中调整。
      </p>
    </div>
  )
}

interface WelcomeEmptyStateProps {
  /** 当前会话 ID；提供时显示过程表述模式选择（仅新建会话首屏有意义）。 */
  sessionId?: string
}

export function WelcomeEmptyState({ sessionId }: WelcomeEmptyStateProps): React.ReactElement {
  const userProfile = useAtomValue(userProfileAtom)

  // 稳定的随机 Tip（组件挂载时选一条）
  const [tip] = React.useState<Tip>(() => getRandomTip(getPlatform()))

  const hour = new Date().getHours()
  const greeting = getGreeting(hour)
  const displayName = userProfile.userName || '用户'

  return (
    <div className="welcome-empty-state flex h-full flex-col items-center justify-center gap-6 px-4">
      {/* 月相插画：晚上八点起（含凌晨）出现在问候语上方 */}
      <MoonPhaseIllustration />

      {/* 问候语 */}
      <h1 className="text-[26px] font-semibold tracking-tight text-foreground">
        {displayName}，{greeting}
      </h1>

      {/* 过程表述模式：只在新建会话首屏出现，发送首条消息后随空状态一起收起 */}
      {sessionId ? <NarrationModeSelector sessionId={sessionId} /> : null}

      {/* Tips */}
      <div className="flex items-center gap-2.5 rounded-full bg-muted/50 px-4 py-2 text-[13px] text-muted-foreground">
        <Lightbulb size={14} className="flex-shrink-0 text-amber-500/80" />
        <span>{tip.text}</span>
      </div>
    </div>
  )
}
