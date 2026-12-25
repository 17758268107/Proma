/**
 * TerminalPreviewFloat — Agent 后台执行命令时的右下角「终端预览」浮窗。
 *
 * 只读跟随真实 PTY：订阅与 TerminalTabContent 相同的 OUTPUT / SNAPSHOT / EXIT
 * 通道，但不注册输入（不写终端），也不抢焦点。单击头部打开右侧工作区的完整
 * 终端标签，拖动头部只移动位置（坐标记入 atom 并钳制在视口内），右上角关闭
 * 仅在本轮隐藏。生命周期由 agentTerminalPreviewAtom 承载：
 * 会话切走、Agent 本轮结束、终端退出或用户打开完整终端时清除。
 */

import * as React from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import type { TerminalOutputEvent } from '@proma/shared'
import { Terminal as TerminalIcon, X } from 'lucide-react'
import '@xterm/xterm/css/xterm.css'
import {
  agentDiffPanelTabAtom,
  agentSessionStreamingStateAtomFamily,
  agentTerminalPreviewAtom,
  agentTerminalTabsAtom,
  currentAgentSessionIdAtom,
  currentSessionSidePanelOpenAtom,
  getTerminalSidePanelTab,
} from '@/atoms/agent-atoms'
import type { AgentTerminalTab } from '@/atoms/agent-atoms'
import { terminalFontSizeAtom } from '@/atoms/markdown-font-size'
import { Button } from '@/components/ui/button'
import { detectIsWindows } from '@/lib/platform'
import { getWindowsPtyOptions } from '@/lib/terminal-windows-pty'
import {
  TERMINAL_PREVIEW_DRAG_THRESHOLD,
  TERMINAL_PREVIEW_FLOAT_MARGIN,
  TERMINAL_PREVIEW_FLOAT_SIZE,
  shouldRenderTerminalPreview,
  withPreviewPosition,
} from '@/lib/terminal-preview-model'

// 与 TerminalTabContent 保持一致的字体回退链；仅在 Powerline 私有区字符缺字时落到 Nerd Font。
const TERMINAL_FONT_FALLBACKS = [
  'ui-monospace',
  'SFMono-Regular',
  'Menlo',
  'Monaco',
  'Consolas',
  '"MesloLGS NF"',
  '"JetBrainsMono Nerd Font"',
  '"JetBrains Mono Nerd Font"',
  '"FiraCode Nerd Font"',
  '"Fira Code Nerd Font"',
  'monospace',
].join(', ')

/** 稳定空列表：避免每次渲染新建 [] 触发下游 effect 反复重跑。 */
const EMPTY_TERMINAL_TABS: AgentTerminalTab[] = []

export function TerminalPreviewFloat(): React.ReactElement | null {
  const preview = useAtomValue(agentTerminalPreviewAtom)
  const setPreview = useSetAtom(agentTerminalPreviewAtom)
  const currentSessionId = useAtomValue(currentAgentSessionIdAtom)
  const terminalTabsMap = useAtomValue(agentTerminalTabsAtom)
  const terminalTabs = React.useMemo(
    () => terminalTabsMap.get(currentSessionId ?? '') ?? EMPTY_TERMINAL_TABS,
    [terminalTabsMap, currentSessionId],
  )
  const activeTab = useAtomValue(agentDiffPanelTabAtom).get(currentSessionId ?? '')
  const setSidePanelOpen = useSetAtom(currentSessionSidePanelOpenAtom)
  const setDiffPanelTab = useSetAtom(agentDiffPanelTabAtom)
  // 浮窗只属于当前会话；订阅其流式状态以感知「Agent 本轮结束」。
  const streamingState = useAtomValue(agentSessionStreamingStateAtomFamily(preview?.sessionId ?? ''))
  const terminalFontSizePx = useAtomValue(terminalFontSizeAtom)
  const [viewport, setViewport] = React.useState(() => ({ width: window.innerWidth, height: window.innerHeight }))
  const hostRef = React.useRef<HTMLDivElement>(null)

  React.useEffect(() => {
    const updateViewport = () => setViewport({ width: window.innerWidth, height: window.innerHeight })
    window.addEventListener('resize', updateViewport)
    return () => window.removeEventListener('resize', updateViewport)
  }, [])

  // 生命周期：会话切走、Agent 本轮结束、或对应标签已显示在工作区（自动消失）时清除。
  React.useEffect(() => {
    if (!preview) return
    if (preview.sessionId !== currentSessionId) {
      setPreview(null)
      return
    }
    const running = streamingState?.running ?? false
    if (!running) {
      setPreview(null)
      return
    }
    if (!shouldRenderTerminalPreview(preview, { currentSessionId, terminalTabs, activeTab })) {
      setPreview(null)
    }
  }, [preview, currentSessionId, streamingState?.running, terminalTabs, activeTab, setPreview])

  const openFullTerminal = React.useCallback(() => {
    if (!preview || !currentSessionId) return
    // 打开右侧工作区终端标签并清除浮窗；标签此前已由打开回调注册。
    setSidePanelOpen(true)
    setDiffPanelTab((previous) => {
      const next = new Map(previous)
      next.set(currentSessionId, getTerminalSidePanelTab(preview.terminalId))
      return next
    })
    setPreview(null)
  }, [currentSessionId, preview, setDiffPanelTab, setPreview, setSidePanelOpen])

  const handleClose = React.useCallback(() => {
    setPreview((previous) => (previous ? { ...previous, hidden: true } : previous))
  }, [setPreview])

  // 头部按下：位移超过阈值视为拖动（只移动位置），否则按单击打开完整终端。
  const handleHeaderMouseDown = React.useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (!preview || event.button !== 0) return
    event.preventDefault()
    const origin = preview.position ?? {
      x: Math.max(TERMINAL_PREVIEW_FLOAT_MARGIN, viewport.width - TERMINAL_PREVIEW_FLOAT_SIZE.width - TERMINAL_PREVIEW_FLOAT_MARGIN),
      y: Math.max(TERMINAL_PREVIEW_FLOAT_MARGIN, viewport.height - TERMINAL_PREVIEW_FLOAT_SIZE.height - TERMINAL_PREVIEW_FLOAT_MARGIN),
    }
    const startX = event.clientX
    const startY = event.clientY
    let latestX = startX
    let latestY = startY
    let moved = false
    let rafId = 0

    const flush = () => {
      rafId = 0
      setPreview((previous) => (previous ? withPreviewPosition(previous, origin.x + latestX - startX, origin.y + latestY - startY, viewport) : previous))
    }

    const onMouseMove = (moveEvent: MouseEvent) => {
      latestX = moveEvent.clientX
      latestY = moveEvent.clientY
      if (!moved && (Math.abs(latestX - startX) > TERMINAL_PREVIEW_DRAG_THRESHOLD || Math.abs(latestY - startY) > TERMINAL_PREVIEW_DRAG_THRESHOLD)) {
        moved = true
      }
      if (moved && !rafId) rafId = requestAnimationFrame(flush)
    }

    const onMouseUp = () => {
      document.removeEventListener('mousemove', onMouseMove)
      document.removeEventListener('mouseup', onMouseUp)
      if (rafId) {
        cancelAnimationFrame(rafId)
        rafId = 0
      }
      // 拖动结束补一次 flush；未拖动则走单击语义。
      if (moved) flush()
      else openFullTerminal()
    }

    document.addEventListener('mousemove', onMouseMove)
    document.addEventListener('mouseup', onMouseUp)
  }, [openFullTerminal, preview, setPreview, viewport])

  // 只读跟随：与 TerminalTabContent 相同的订阅路径，但从不注册输入或聚焦。
  React.useEffect(() => {
    if (!preview || !hostRef.current) return
    const { terminalId, sessionId } = preview
    const cwd = terminalTabs.find((terminal) => terminal.terminalId === terminalId)?.cwd
    const host = hostRef.current
    const terminal = new Terminal({
      cursorBlink: true,
      convertEol: true,
      reflowCursorLine: false,
      fontFamily: TERMINAL_FONT_FALLBACKS,
      fontSize: terminalFontSizePx,
      lineHeight: 1.25,
      scrollback: 5_000,
      windowsPty: detectIsWindows() ? getWindowsPtyOptions() : undefined,
      theme: {
        background: '#111113',
        foreground: '#e6e6e9',
        cursor: '#e6e6e9',
        selectionBackground: '#3f3f46',
      },
    })
    const fitAddon = new FitAddon()
    terminal.loadAddon(fitAddon)
    terminal.open(host)
    let disposed = false
    let restoring = true
    let lastRenderedSequence = 0
    const pendingOutput: TerminalOutputEvent[] = []
    const acknowledge = (sequence: number): void => {
      if (sequence > 0) window.electronAPI.acknowledgeTerminalOutput({ terminalId, sequence })
    }
    const renderOutput = (outputEvent: TerminalOutputEvent): void => {
      if (outputEvent.sequence <= lastRenderedSequence) {
        acknowledge(outputEvent.sequence)
        return
      }
      terminal.write(outputEvent.data, () => {
        if (disposed) return
        lastRenderedSequence = outputEvent.sequence
        acknowledge(outputEvent.sequence)
      })
    }
    const fit = (): void => {
      try {
        // 与完整终端一致：不可见时禁止把 PTY 缩到最小尺寸，避免 ConPTY 重排。
        if (host.clientWidth <= 0 || host.clientHeight <= 0 || host.offsetParent === null) return
        fitAddon.fit()
        const { cols, rows } = terminal
        if (cols > 0 && rows > 0) {
          void window.electronAPI.resizeTerminal({ terminalId, cols, rows }).catch(console.error)
        }
      } catch {
        // 字体尚未测量完成时忽略，下一次布局变化会再试。
      }
    }
    const resizeObserver = new ResizeObserver(fit)
    resizeObserver.observe(host)
    fit()
    requestAnimationFrame(fit)

    const disposeOutput = window.electronAPI.onTerminalOutput((event) => {
      if (event.terminalId !== terminalId) return
      if (restoring) pendingOutput.push(event)
      else renderOutput(event)
    })
    const disposeExit = window.electronAPI.onTerminalExit((event) => {
      if (event.terminalId !== terminalId) return
      terminal.write(`\r\n\x1b[90m终端已退出（${event.exitCode}）\x1b[0m\r\n`)
      // 终端进程退出后预览失去意义，清除浮窗。
      setPreview(null)
    })

    void (async () => {
      try {
        const snapshot = await window.electronAPI.getTerminalSnapshot(terminalId)
        terminal.write(snapshot.output, () => {
          if (disposed) return
          lastRenderedSequence = snapshot.sequence
          acknowledge(snapshot.sequence)
          restoring = false
          pendingOutput.sort((left, right) => left.sequence - right.sequence)
          for (const outputEvent of pendingOutput.splice(0)) renderOutput(outputEvent)
          fit()
        })
      } catch (error) {
        if (disposed) return
        restoring = false
        terminal.write(`\r\n\x1b[31m无法启动终端：${error instanceof Error ? error.message : String(error)}\x1b[0m\r\n`)
      }
    })()

    return () => {
      disposed = true
      resizeObserver.disconnect()
      disposeOutput()
      disposeExit()
      terminal.dispose()
      // 只读浮窗不拥有 PTY：绝不 killTerminal，完整终端标签关闭时才终止进程。
    }
  }, [preview?.sessionId, preview?.terminalId, setPreview, terminalFontSizePx, terminalTabs])

  if (!preview || !currentSessionId) return null
  if (!shouldRenderTerminalPreview(preview, { currentSessionId, terminalTabs, activeTab })) return null

  const style: React.CSSProperties = preview.position
    ? { left: preview.position.x, top: preview.position.y, width: TERMINAL_PREVIEW_FLOAT_SIZE.width, height: TERMINAL_PREVIEW_FLOAT_SIZE.height }
    : { width: TERMINAL_PREVIEW_FLOAT_SIZE.width, height: TERMINAL_PREVIEW_FLOAT_SIZE.height }

  return (
    <div
      className="fixed z-[60] flex flex-col overflow-hidden rounded-lg border border-border bg-popover shadow-lg"
      style={preview.position ? style : { ...style, right: TERMINAL_PREVIEW_FLOAT_MARGIN, bottom: TERMINAL_PREVIEW_FLOAT_MARGIN }}
      role="region"
      aria-label={`终端预览：${preview.title}`}
      onKeyDown={(event) => {
        if (event.key === 'Escape') handleClose()
      }}
    >
      {/* 头部：单击打开完整终端，拖动移动位置，✕ 本轮隐藏 */}
      <div
        className="flex h-8 flex-shrink-0 cursor-pointer select-none items-center gap-1 border-b border-border/60 px-2"
        title="单击打开完整终端，拖动移动位置"
        role="button"
        tabIndex={0}
        aria-label={`打开完整终端：${preview.title}`}
        onMouseDown={handleHeaderMouseDown}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            openFullTerminal()
          }
        }}
      >
        <TerminalIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">{preview.title}</span>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="h-6 w-6"
          aria-label="关闭终端预览"
          onClick={(event) => {
            event.stopPropagation()
            handleClose()
          }}
          onMouseDown={(event) => event.stopPropagation()}
        >
          <X />
        </Button>
      </div>
      {/* 只读画面：不注册输入，xterm 只消费输出 */}
      <div className="min-h-0 flex-1 bg-[#111113] p-1.5" data-font-axis="terminal">
        <div ref={hostRef} className="h-full w-full min-h-0" />
      </div>
    </div>
  )
}
