/**
 * BotSidebarSection - 左侧栏 Proma Bot 区
 *
 * 列出全部 Bot（头像 + 名称 + 未读圆点），点击打开对应主会话；
 * 支持新建 Bot、编辑档案与删除。展开态与折叠态共用同一份状态与弹窗。
 */

import * as React from 'react'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import { toast } from 'sonner'
import { Plus, Settings2 } from 'lucide-react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { botsAtom, botsLoadedAtom, botProfileDialogBotIdAtom } from '@/atoms/bot-atoms'
import { agentSessionsAtom, agentWorkspacesAtom } from '@/atoms/agent-atoms'
import { BotProfileDialog } from './BotProfileDialog'
import { BotAvatarMenu } from './BotAvatarMenu'
import { isBotSessionUnread } from '@/lib/bot-ui'
import type { BotRecord } from '@proma/shared'

interface BotSidebarSectionProps {
  collapsed: boolean
  onOpenBot: (bot: BotRecord) => void
}

export function BotSidebarSection({ collapsed, onOpenBot }: BotSidebarSectionProps): React.ReactElement {
  const [bots, setBots] = useAtom(botsAtom)
  const [loaded, setLoaded] = useAtom(botsLoadedAtom)
  const agentSessions = useAtomValue(agentSessionsAtom)
  const setAgentSessions = useSetAtom(agentSessionsAtom)
  const setWorkspaces = useSetAtom(agentWorkspacesAtom)
  const [, setProfileBotId] = useAtom(botProfileDialogBotIdAtom)
  const [creating, setCreating] = React.useState(false)

  const load = React.useCallback(async (): Promise<void> => {
    try {
      const list = await window.electronAPI.listBots()
      setBots(list)
      setLoaded(true)
    } catch (error) {
      console.error('[Proma Bot] 加载 Bot 列表失败:', error)
      setLoaded(true)
    }
  }, [setBots, setLoaded])

  React.useEffect(() => {
    void load()
    const unsubscribe = window.electronAPI.onBotChanged(() => { void load() })
    return unsubscribe
  }, [load])

  const handleCreate = React.useCallback(async (): Promise<void> => {
    if (creating) return
    setCreating(true)
    try {
      const bot = await window.electronAPI.createBot()
      setBots((prev) => (prev.some((item) => item.id === bot.id) ? prev : [...prev, bot]))
      // 主进程新建了 Bot 主会话与专属工作区：刷新侧栏持有的会话/项目列表后再打开主会话。
      const [freshSessions, freshWorkspaces] = await Promise.all([
        window.electronAPI.listAgentSessions(),
        window.electronAPI.listAgentWorkspaces(),
      ])
      setAgentSessions(freshSessions)
      setWorkspaces(freshWorkspaces)
      onOpenBot(bot)
    } catch (error) {
      console.error('[Proma Bot] 创建 Bot 失败:', error)
      toast.error('创建 Bot 失败', { description: error instanceof Error ? error.message : String(error) })
    } finally {
      setCreating(false)
    }
  }, [creating, onOpenBot, setAgentSessions, setBots, setWorkspaces])

  const unreadFor = React.useCallback(
    (bot: BotRecord): boolean => isBotSessionUnread(bot, agentSessions.find((session) => session.id === bot.sessionId)),
    [agentSessions],
  )

  if (collapsed) {
    return (
      <div className="flex flex-col items-center gap-0.5">
        {bots.map((bot) => {
          const unread = unreadFor(bot)
          return (
            <Tooltip key={bot.id}>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  aria-label={`打开 ${bot.name}`}
                  onClick={() => onOpenBot(bot)}
                  className="group relative flex size-10 items-center justify-center p-1 titlebar-no-drag"
                >
                  {/* 折叠态左键仍是打开主会话，换头像走右键菜单 */}
                  <BotAvatarMenu
                    bot={bot}
                    className="flex size-8 items-center justify-center rounded-[10px] text-base transition-colors group-hover:bg-foreground/[0.06]"
                    onActivate={() => onOpenBot(bot)}
                    side="right"
                  >
                    {bot.avatar}
                  </BotAvatarMenu>
                  {unread && <span className="absolute right-1.5 top-1.5 size-2 rounded-full bg-primary" />}
                </button>
              </TooltipTrigger>
              <TooltipContent side="right">{bot.name}{unread ? ' · 未读' : ''}</TooltipContent>
            </Tooltip>
          )
        })}
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              aria-label="新建 Bot"
              disabled={creating}
              onClick={() => { void handleCreate() }}
              className="flex size-10 items-center justify-center p-1 titlebar-no-drag disabled:opacity-50"
            >
              <span className="flex size-8 items-center justify-center rounded-[10px] border border-dashed border-border text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground">
                <Plus size={14} />
              </span>
            </button>
          </TooltipTrigger>
          <TooltipContent side="right">新建 Bot</TooltipContent>
        </Tooltip>
        <BotProfileDialog />
      </div>
    )
  }

  return (
    <div className="px-3 pb-1 pt-2" data-bot-sidebar-section>
      <div className="flex items-center justify-between px-2 pb-1">
        <span className="text-[11px] font-medium uppercase tracking-wider text-foreground/40">Bot</span>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              aria-label="新建 Bot"
              disabled={creating}
              onClick={() => { void handleCreate() }}
              className="flex size-6 items-center justify-center rounded-md text-foreground/50 transition-colors hover:bg-foreground/[0.06] hover:text-foreground disabled:opacity-50"
            >
              <Plus size={13} />
            </button>
          </TooltipTrigger>
          <TooltipContent side="bottom">新建 Bot</TooltipContent>
        </Tooltip>
      </div>

      {bots.length === 0 ? (
        <button
          type="button"
          onClick={() => { void handleCreate() }}
          disabled={creating}
          className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[13px] text-muted-foreground transition-colors hover:bg-foreground/[0.055] hover:text-foreground disabled:opacity-50"
        >
          <span className="text-base">🤖</span>
          <span className="flex-1 truncate">{loaded ? '创建一个 Bot' : '正在加载 Bot…'}</span>
          <Plus size={13} className="shrink-0 opacity-60" />
        </button>
      ) : (
        <div className="space-y-0.5">
          {bots.map((bot) => {
            const unread = unreadFor(bot)
            return (
              <div
                key={bot.id}
                className="group flex items-center rounded-lg transition-colors hover:bg-foreground/[0.055]"
              >
                <button
                  type="button"
                  onClick={() => onOpenBot(bot)}
                  aria-label={`打开 ${bot.name}`}
                  className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg px-2 text-left"
                >
                  <BotAvatarMenu bot={bot} className="shrink-0 text-base">
                    {bot.avatar}
                  </BotAvatarMenu>
                  <span className="truncate text-[13px]">{bot.name}</span>
                  {unread && <span className="ml-auto mr-1 size-2 shrink-0 rounded-full bg-primary" aria-label="未读" />}
                </button>
                <button
                  type="button"
                  aria-label={`编辑 ${bot.name} 档案`}
                  title="Bot 档案"
                  onClick={() => setProfileBotId(bot.id)}
                  className="mr-1 flex size-6 shrink-0 items-center justify-center rounded-md text-foreground/40 opacity-0 transition-all hover:bg-foreground/[0.06] hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100"
                >
                  <Settings2 size={13} />
                </button>
              </div>
            )
          })}
        </div>
      )}

      <BotProfileDialog />
    </div>
  )
}
