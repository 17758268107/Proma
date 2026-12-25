/**
 * Obsidian 风格 Callout 视图（v0.21.67 阅读体验对齐）
 *
 * 由 LiveMarkdownPreview 的 callout 块挂载：头部（图标 + 标题 + 折叠箭头）
 * 与正文（react-markdown 渲染）。折叠状态仅存在于视图层，不改写源文件。
 */

import * as React from 'react'
import Markdown, { defaultUrlTransform } from 'react-markdown'
import {
  Beaker,
  BookOpenText,
  Bug,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  HelpCircle,
  Info,
  Lightbulb,
  ListChecks,
  OctagonAlert,
  Quote,
  StickyNote,
  TriangleAlert,
  XCircle,
} from 'lucide-react'

import type { CalloutHeader } from './live-markdown-callout'

/** 每种 callout 的图标；未匹配时回退到通用信息图标。 */
const CALLOUT_ICONS: Record<string, React.ComponentType<{ className?: string }>> = {
  note: StickyNote,
  abstract: BookOpenText,
  info: Info,
  todo: ListChecks,
  tip: Lightbulb,
  success: CheckCircle2,
  question: HelpCircle,
  warning: TriangleAlert,
  failure: CircleAlert,
  danger: OctagonAlert,
  bug: Bug,
  example: Beaker,
  quote: Quote,
}

interface LiveMarkdownCalloutProps {
  header: CalloutHeader
  /** 已剥离引用前缀的正文 Markdown */
  body: string
}

export function LiveMarkdownCallout({ header, body }: LiveMarkdownCalloutProps): React.ReactElement {
  const [collapsed, setCollapsed] = React.useState(header.collapsed)
  const Icon = CALLOUT_ICONS[header.type] ?? Info
  const showBody = !(header.foldable && collapsed)

  return (
    <div className={`live-markdown-callout live-markdown-callout--${header.type}`} data-callout-type={header.type} data-callout-foldable={header.foldable ? 'true' : 'false'}>
      <button
        type="button"
        className="live-markdown-callout-header"
        onClick={header.foldable ? () => setCollapsed((previous) => !previous) : undefined}
        aria-expanded={header.foldable ? !collapsed : undefined}
        tabIndex={header.foldable ? 0 : -1}
      >
        {header.foldable ? (
          collapsed
            ? <ChevronRight className="live-markdown-callout-chevron" />
            : <ChevronDown className="live-markdown-callout-chevron" />
        ) : null}
        <Icon className="live-markdown-callout-icon" />
        <span className="live-markdown-callout-title">{header.title}</span>
      </button>
      {showBody && body.trim().length > 0 ? (
        <div className="live-markdown-callout-body prose prose-sm dark:prose-invert max-w-none">
          <Markdown urlTransform={defaultUrlTransform}>{body}</Markdown>
        </div>
      ) : null}
    </div>
  )
}
