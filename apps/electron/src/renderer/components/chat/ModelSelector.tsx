/**
 * ModelSelector - 模型选择器（锚定 Popover + 搜索）
 *
 * 现代化设计：
 * - 非模态 Popover 锚定触发按钮，向上展开（右对齐），避免 Dialog 全屏遮罩
 * - 按渠道分组，标题与模型项使用统一栅格对齐
 * - 选中项使用柔和底色与右侧勾选标记
 * - 触发按钮：模型 logo + 模型名 + Chevron
 * - 推理档位并入模型行：悬停即出现档位条，点选即切换（同时选中该模型）
 */

import * as React from 'react'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import { Check, ChevronDown, Cpu, Search } from 'lucide-react'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import {
  conversationsAtom,
  selectedModelAtom,
  channelsAtom,
  channelsLoadedAtom,
  modelSelectorOpenAtom,
} from '@/atoms/chat-atoms'
import { useConversationModelOptional } from '@/hooks/useConversationSettings'
import { useConversationIdOptional } from '@/contexts/session-context'
import { inputToolbarControlHeightClass } from '@/components/ai-elements/input-toolbar-styles'
import { getModelLogo, getChannelLogo, DefaultLogo } from '@/lib/model-logo'
import {
  REASONING_LEVEL_FULL_LABELS,
  REASONING_LEVEL_SHORT_LABELS,
  modelReasoningKey,
  resolveEffectiveReasoningLevel,
  setModelReasoningLevelAtom,
  modelReasoningLevelAtom,
} from '@/atoms/model-reasoning-level'
import { cn } from '@/lib/utils'
import type { AgentThinkingLevel, Channel, ModelOption, ProviderType } from '@proma/shared'
import { ChannelPlanQuotaBadge } from './ChannelPlanQuotaBadge'
import { buildModelOptions, groupOptionsByChannel } from './model-selector-options'
import { getModelSelectorOptionVisualState } from './model-selector-visual-state'

/** 渠道标题与模型项共享的三列栅格，确保左右边距和文字起点一致。 */
const MODEL_SELECTOR_ROW_LAYOUT =
  'mx-1 grid w-[calc(100%-0.5rem)] grid-cols-[1.5rem_minmax(0,1fr)_auto] items-center gap-x-2 px-3'

interface ModelSelectorListIconProps {
  src: string
}

/** 使用固定外框吸收不同 Logo 素材的透明留白差异，保持列表中的视觉尺寸稳定。 */
function ModelSelectorListIcon({ src }: ModelSelectorListIconProps): React.ReactElement {
  return (
    <span
      className="flex size-6 shrink-0 items-center justify-center justify-self-center overflow-hidden rounded-md bg-muted/50"
      aria-hidden="true"
    >
      <img src={src} alt="" className="size-5 rounded-md object-contain" />
    </span>
  )
}

/** 数据层已抽到 model-selector-options.ts（纯函数，便于测试）；此处保持既有导出名不变。 */
export { buildModelOptions } from './model-selector-options'

/** ModelSelector 可选属性 */
interface ModelSelectorProps {
  /** 仅显示此渠道的模型 */
  filterChannelId?: string
  /** 仅显示这些渠道的模型（多渠道过滤） */
  filterChannelIds?: string[]
  /** 外部选中模型（不传则用内部 selectedModelAtom） */
  externalSelectedModel?: { channelId: string; modelId: string } | null
  /** 外部选择回调 */
  onModelSelect?: (option: ModelOption) => void
  /** 触发按钮是否显示「渠道 · 模型」（默认只显示模型名） */
  showChannelInTrigger?: boolean
  /** 不在此选择器中显示的供应商（例如 Chat 暂不支持的协议） */
  excludedProviders?: readonly ProviderType[]
  /** 是否使用全局 modelSelectorOpenAtom 控制打开状态（用于外部拉起，如错误提示按钮） */
  useSharedOpenState?: boolean
}

export function ModelSelector({
  filterChannelId,
  filterChannelIds,
  externalSelectedModel,
  onModelSelect,
  showChannelInTrigger = false,
  excludedProviders,
  useSharedOpenState = false,
}: ModelSelectorProps = {}): React.ReactElement {
  const [conversationModel, setConversationModel] = useConversationModelOptional()
  const conversationId = useConversationIdOptional()
  const setConversations = useSetAtom(conversationsAtom)
  const setGlobalModel = useSetAtom(selectedModelAtom)
  const channels = useAtomValue(channelsAtom)
  const channelsLoaded = useAtomValue(channelsLoadedAtom)
  const setChannels = useSetAtom(channelsAtom)
  const [localOpen, setLocalOpen] = React.useState(false)
  const [sharedOpen, setSharedOpen] = useAtom(modelSelectorOpenAtom)
  const open = useSharedOpenState ? sharedOpen : localOpen
  const setOpen = useSharedOpenState ? setSharedOpen : setLocalOpen
  const [tooltipOpen, setTooltipOpen] = React.useState(false)
  const [search, setSearch] = React.useState('')
  /** 当前悬停的模型行 key；用于「悬停即选」的档位条显示。 */
  const [hoveredRowKey, setHoveredRowKey] = React.useState<string | null>(null)
  /** 用户显式选择过的推理档位偏好。 */
  const reasoningPreferences = useAtomValue(modelReasoningLevelAtom)
  const commitReasoningLevel = useSetAtom(setModelReasoningLevelAtom)

  // 外部模型优先 → per-conversation 模型
  const selectedModel = externalSelectedModel !== undefined ? externalSelectedModel : conversationModel

  // 每次打开 Popover 时刷新渠道列表，确保最新
  React.useEffect(() => {
    if (open) {
      window.electronAPI.listChannels().then(setChannels).catch(console.error)
      setSearch('')
    } else {
      setHoveredRowKey(null)
    }
  }, [open, setChannels])

  const modelOptions = React.useMemo(
    () => buildModelOptions(channels, filterChannelId, filterChannelIds, excludedProviders),
    [channels, filterChannelId, filterChannelIds, excludedProviders],
  )
  const grouped = React.useMemo(() => groupOptionsByChannel(modelOptions), [modelOptions])

  // 搜索过滤
  const filteredGrouped = React.useMemo(() => {
    if (!search.trim()) return grouped

    const query = search.toLowerCase()
    const filtered = new Map<string, ModelOption[]>()

    for (const [channelId, options] of grouped.entries()) {
      const matchedOptions = options.filter(
        (o) =>
          o.modelName.toLowerCase().includes(query) ||
          o.channelName.toLowerCase().includes(query)
      )
      if (matchedOptions.length > 0) {
        filtered.set(channelId, matchedOptions)
      }
    }

    return filtered
  }, [grouped, search])

  // 扁平化过滤后的模型列表，用于键盘导航
  const flatOptions = React.useMemo(() => {
    const result: ModelOption[] = []
    for (const options of filteredGrouped.values()) {
      result.push(...options)
    }
    return result
  }, [filteredGrouped])

  // 键盘高亮索引
  const [highlightIndex, setHighlightIndex] = React.useState(-1)
  const itemRefs = React.useRef<Map<number, HTMLButtonElement>>(new Map())

  // 搜索变化时重置高亮
  React.useEffect(() => {
    setHighlightIndex(-1)
  }, [search])

  // 高亮项变化时滚动到可见区域
  React.useEffect(() => {
    if (highlightIndex < 0) return
    const el = itemRefs.current.get(highlightIndex)
    el?.scrollIntoView({ block: 'nearest' })
  }, [highlightIndex])

  // 查找当前选中的模型信息
  const currentModelInfo = React.useMemo(() => {
    if (!selectedModel) return null
    return modelOptions.find(
      (o) => o.channelId === selectedModel.channelId && o.modelId === selectedModel.modelId
    ) ?? null
  }, [selectedModel, modelOptions])

  // 保持上次有效的模型信息，避免渠道未加载时闪烁"选择模型"
  const stableModelInfoRef = React.useRef(currentModelInfo)
  if (currentModelInfo) stableModelInfoRef.current = currentModelInfo
  const displayModelInfo = currentModelInfo ?? stableModelInfoRef.current

  // Tooltip 必须始终保持 controlled 或 uncontrolled 之一。此前在 Popover 打开时传 false、关闭时传
  // undefined，Radix 会发出 controlled/uncontrolled 告警，且与模型 Popover 的 trigger 竞争焦点。
  React.useEffect(() => {
    if (open || !displayModelInfo) setTooltipOpen(false)
  }, [displayModelInfo, open])

  /** 选择模型并持久化到当前对话 */
  const handleSelect = (option: ModelOption): void => {
    if (onModelSelect) {
      onModelSelect(option)
      setOpen(false)
      return
    }

    // Chat 模式：写入 per-conversation Map + 同步全局默认值
    if (setConversationModel) {
      setConversationModel({ channelId: option.channelId, modelId: option.modelId })
    }
    setGlobalModel({ channelId: option.channelId, modelId: option.modelId })
    setOpen(false)

    // 将模型/渠道选择保存到当前对话元数据
    if (conversationId) {
      window.electronAPI
        .updateConversationModel(conversationId, option.modelId, option.channelId)
        .then((updated) => {
          setConversations((prev) =>
            prev.map((c) => (c.id === updated.id ? updated : c))
          )
        })
        .catch(console.error)
    }
  }

  /**
   * 选择某模型的推理档位。
   * 档位已并入模型行：若该模型尚未选中，切档位时同时选中模型（悬停即选）。
   */
  const handleReasoningLevelSelect = (option: ModelOption, level: AgentThinkingLevel): void => {
    commitReasoningLevel({ channelId: option.channelId, modelId: option.modelId, level })
    const alreadySelected =
      selectedModel?.channelId === option.channelId && selectedModel?.modelId === option.modelId
    if (!alreadySelected) handleSelect(option)
  }

  /** 搜索框键盘导航 */
  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (flatOptions.length === 0) return

    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setHighlightIndex((prev) => (prev < flatOptions.length - 1 ? prev + 1 : 0))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setHighlightIndex((prev) => (prev > 0 ? prev - 1 : flatOptions.length - 1))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const target = flatOptions[highlightIndex >= 0 ? highlightIndex : 0]
      if (target) handleSelect(target)
    }
  }

  if (channelsLoaded && modelOptions.length === 0) {
    return (
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground px-2 py-1">
        <Cpu className="size-3.5" />
        <span>暂无可用模型</span>
      </div>
    )
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      {/* 触发按钮 */}
      <Tooltip
        open={tooltipOpen}
        onOpenChange={(nextOpen) => setTooltipOpen(nextOpen && !open && Boolean(displayModelInfo))}
      >
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <button
              type="button"
              className={cn(
                'model-selector-trigger flex items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground transition-colors',
                'hover:bg-accent hover:text-foreground focus:outline-none focus-visible:bg-accent focus-visible:text-foreground',
                inputToolbarControlHeightClass,
              )}
            >
              {displayModelInfo ? (
                <img
                  src={getModelLogo(displayModelInfo.modelId, displayModelInfo.provider)}
                  alt={displayModelInfo.modelName}
                  className="size-4 rounded object-cover"
                />
              ) : (
                <Cpu className="size-3.5" />
              )}
              <span className="max-w-[200px] truncate">
                {displayModelInfo
                  ? (showChannelInTrigger ? `${displayModelInfo.channelName} · ${displayModelInfo.modelName}` : displayModelInfo.modelName)
                  : '选择模型'}
              </span>
              <ChevronDown className="size-3" />
            </button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="top">渠道：{displayModelInfo?.channelName}</TooltipContent>
      </Tooltip>

      {/* 模型选择 Popover — 锚定触发按钮，向上展开（end 对齐，内容向左上延伸）。
          宽度优先让模型名称完整显示，并在窄窗口内保留 12px 的安全边距。 */}
      <PopoverContent
        side="top"
        align="end"
        sideOffset={8}
        collisionPadding={12}
        className="w-[min(400px,calc(100vw-24px))] p-0"
        aria-label="选择模型"
      >
        {/* 搜索栏 */}
        <div className="flex items-center gap-2 px-3.5 py-2.5 border-b border-border/60">
          <Search className="size-4 text-muted-foreground/60 flex-shrink-0" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={handleSearchKeyDown}
            placeholder="搜索模型..."
            className="flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground/50"
            autoFocus
          />
        </div>

        {/* 模型列表 */}
        <div className="max-h-[min(360px,55vh)] overflow-y-auto scrollbar-thin">
          {filteredGrouped.size === 0 ? (
            <div className="py-8 text-center text-sm text-muted-foreground">
              未找到模型
            </div>
          ) : (
            (() => {
              let flatIndex = 0
              return Array.from(filteredGrouped.entries()).map(([channelId, options]) => {
                const first = options[0]
                if (!first) return null
                const channel = channels.find((c) => c.id === channelId)

                return (
                  <div
                    key={channelId}
                    role="group"
                    aria-label={first.channelName}
                    className="border-b border-border/40 py-1 last:border-b-0"
                  >
                    {/* 渠道标题与模型行共用栅格，仅通过字号和色阶区分层级。 */}
                    <div className={cn(MODEL_SELECTOR_ROW_LAYOUT, 'min-h-7 py-0.5')}>
                      <ModelSelectorListIcon
                        src={channel ? getChannelLogo(channel) : DefaultLogo}
                      />
                      <span className="min-w-0 truncate text-xs font-medium text-muted-foreground/80">
                        {first.channelName}
                      </span>
                      {channel ? <ChannelPlanQuotaBadge channel={channel} /> : null}
                    </div>

                    {/* 该渠道下的模型列表：档位选择并入模型行，悬停即可切换深度。 */}
                    {options.map((option) => {
                      const isSelected =
                        selectedModel?.channelId === option.channelId &&
                        selectedModel?.modelId === option.modelId
                      const currentFlatIndex = flatIndex++
                      const isHighlighted = currentFlatIndex === highlightIndex
                      const visualState = getModelSelectorOptionVisualState(isSelected, isHighlighted)
                      const rowKey = modelReasoningKey(option.channelId, option.modelId)
                      const levels = option.reasoningLevels ?? []
                      const effectiveLevel = resolveEffectiveReasoningLevel(
                        reasoningPreferences,
                        option.channelId,
                        option.modelId,
                        levels,
                        option.defaultReasoningLevel,
                      )
                      const isRowHovered = hoveredRowKey === rowKey

                      return (
                        <div
                          key={rowKey}
                          className="relative"
                          onMouseEnter={() => {
                            setHoveredRowKey(rowKey)
                            setHighlightIndex(currentFlatIndex)
                          }}
                          onMouseLeave={() => {
                            setHoveredRowKey((prev) => (prev === rowKey ? null : prev))
                          }}
                        >
                          <button
                            ref={(el) => {
                              if (el) itemRefs.current.set(currentFlatIndex, el)
                              else itemRefs.current.delete(currentFlatIndex)
                            }}
                            type="button"
                            aria-pressed={isSelected}
                            onClick={() => handleSelect(option)}
                            className={cn(
                              MODEL_SELECTOR_ROW_LAYOUT,
                              'min-h-9 rounded-lg py-1.5 text-left transition-colors',
                              'hover:bg-accent/60 focus:outline-none focus-visible:bg-accent/70',
                              visualState === 'highlighted' && 'bg-accent/60',
                              visualState === 'selected' && 'bg-accent',
                            )}
                          >
                            <ModelSelectorListIcon
                              src={getModelLogo(option.modelId, option.provider)}
                            />
                            <span className={cn(
                              'min-w-0 truncate text-sm',
                              isSelected ? 'font-medium text-foreground' : 'text-foreground/80',
                            )}>
                              {option.modelName}
                            </span>
                            <span className="flex h-5 min-w-9 items-center justify-end gap-1" aria-hidden="true">
                              {levels.length > 0 && !isRowHovered && effectiveLevel ? (
                                <span className="rounded-sm bg-muted/70 px-1 text-[10px] leading-4 text-muted-foreground">
                                  {REASONING_LEVEL_SHORT_LABELS[effectiveLevel]}
                                </span>
                              ) : null}
                              {isSelected ? <Check className="size-4 text-primary" strokeWidth={2.5} /> : null}
                            </span>
                          </button>

                          {levels.length > 0 && isRowHovered ? (
                            <div className="absolute right-3 top-1/2 z-10 flex -translate-y-1/2 items-center gap-0.5 rounded-md border border-border/60 bg-popover/95 p-0.5 shadow-sm">
                              {levels.map((level) => {
                                const isActive = level === effectiveLevel
                                return (
                                  <button
                                    key={level}
                                    type="button"
                                    aria-label={`${option.modelName} · ${REASONING_LEVEL_FULL_LABELS[level]}`}
                                    onClick={() => handleReasoningLevelSelect(option, level)}
                                    className={cn(
                                      'min-w-5 rounded px-1 py-0.5 text-[10px] leading-none transition-colors',
                                      'focus:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                                      isActive
                                        ? 'bg-primary/15 font-medium text-primary'
                                        : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                                    )}
                                  >
                                    {REASONING_LEVEL_SHORT_LABELS[level]}
                                  </button>
                                )
                              })}
                            </div>
                          ) : null}
                        </div>
                      )
                    })}
                  </div>
                )
              })
            })()
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
