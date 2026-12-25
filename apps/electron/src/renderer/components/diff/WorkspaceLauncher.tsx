/**
 * WorkspaceLauncher — 右侧工作区启动器（v0.20.5）
 *
 * 取代原来的「添加」下拉菜单：一键打开浏览器与内置页面，并把用户在受管浏览器里
 * 浏览过的站点自动收录进来，点击即可直达，不需要重新输入地址。
 */

import * as React from 'react'
import { Blocks, Brain, CalendarDays, Clock, FolderOpen, Globe, ListTodo, MessageCircle, Plus, ServerCog, SquareTerminal } from 'lucide-react'
import type { BrowserSiteHistoryEntry } from '@proma/shared'
import { OBSIDIAN_NAME, ObsidianIcon } from '@/components/obsidian/obsidian-brand'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import type { WorkspaceComponentTab } from '@/atoms/agent-atoms'
import { cn } from '@/lib/utils'
import type { ProductivityToolsSettings } from '@/types/settings'

/** 启动器一次展示的常用站点数量。 */
const LAUNCHER_SITE_LIMIT = 8

interface WorkspaceLauncherProps {
  onOpenBrowser: () => void
  onOpenFile: () => void
  onOpenTerminal?: () => void
  onOpenChat?: () => void
  onOpenVault?: () => void
  onOpenWorkspaceComponent?: (component: WorkspaceComponentTab) => void
  /** 直达常用站点：在受管浏览器中打开该地址。 */
  onOpenSiteUrl?: (url: string) => void
  productivityTools?: ProductivityToolsSettings
  /** 弹层开合状态回传，供原生浏览器视图临时避让。 */
  onOpenChange?: (open: boolean) => void
}

interface LauncherAction {
  id: string
  label: string
  icon: React.ReactNode
  onSelect: () => void
}

function LauncherSection(props: { title: string; children: React.ReactNode; className?: string }): React.ReactElement {
  return (
    <div className={cn('px-2.5 py-2', props.className)}>
      <p className="mb-1.5 px-0.5 text-[11px] font-medium text-muted-foreground">{props.title}</p>
      {props.children}
    </div>
  )
}

function LauncherGrid(props: { actions: LauncherAction[] }): React.ReactElement {
  return (
    <div className="grid grid-cols-2 gap-1">
      {props.actions.map((action) => (
        <button
          key={action.id}
          type="button"
          onClick={action.onSelect}
          className="flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1.5 text-left text-xs text-foreground/80 transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="shrink-0 text-muted-foreground">{action.icon}</span>
          <span className="min-w-0 truncate">{action.label}</span>
        </button>
      ))}
    </div>
  )
}

function getSiteInitial(host: string): string {
  const first = host.replace(/^www\./, '').charAt(0)
  return first ? first.toUpperCase() : '?'
}

function SiteRow(props: { site: BrowserSiteHistoryEntry; onOpen: (site: BrowserSiteHistoryEntry) => void }): React.ReactElement {
  const { site } = props
  return (
    <button
      type="button"
      onClick={() => props.onOpen(site)}
      title={site.url}
      className="flex w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="flex size-5 shrink-0 items-center justify-center rounded bg-primary/10 text-[10px] font-medium text-primary">
        {getSiteInitial(site.host)}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-xs text-foreground">{site.label}</span>
        <span className="block truncate text-[10px] text-muted-foreground">{site.host}</span>
      </span>
      <span className="shrink-0 text-[10px] text-muted-foreground/70">{site.visits} 次</span>
    </button>
  )
}

export function WorkspaceLauncher(props: WorkspaceLauncherProps): React.ReactElement {
  const {
    onOpenBrowser,
    onOpenFile,
    onOpenTerminal,
    onOpenChat,
    onOpenVault,
    onOpenWorkspaceComponent,
    onOpenSiteUrl,
    productivityTools,
    onOpenChange,
  } = props
  const [sites, setSites] = React.useState<BrowserSiteHistoryEntry[]>([])
  const [sitesLoaded, setSitesLoaded] = React.useState(false)

  // 弹层每次打开时重新拉取常用站点：刚浏览过的网站应当立刻可以直达。
  const handleOpenChange = React.useCallback((open: boolean): void => {
    onOpenChange?.(open)
    if (!open) return
    void window.electronAPI.listFrequentBrowserSites(LAUNCHER_SITE_LIMIT)
      .then((next) => { setSites(next); setSitesLoaded(true) })
      .catch((error: unknown) => {
        console.warn('[WorkspaceLauncher] 读取常用站点失败:', error)
        setSitesLoaded(true)
      })
  }, [onOpenChange])

  const openAndClose = React.useCallback((action: () => void) => (): void => {
    action()
    onOpenChange?.(false)
  }, [onOpenChange])

  const quickActions = React.useMemo<LauncherAction[]>(() => {
    const actions: LauncherAction[] = [
      { id: 'browser', label: '浏览器', icon: <Globe className="size-3.5" />, onSelect: openAndClose(onOpenBrowser) },
      { id: 'file', label: '打开文件', icon: <FolderOpen className="size-3.5" />, onSelect: openAndClose(onOpenFile) },
    ]
    if (onOpenTerminal) {
      actions.push({ id: 'terminal', label: '新建终端', icon: <SquareTerminal className="size-3.5" />, onSelect: openAndClose(onOpenTerminal) })
    }
    return actions
  }, [onOpenBrowser, onOpenFile, onOpenTerminal, openAndClose])

  const builtInActions = React.useMemo<LauncherAction[]>(() => {
    const actions: LauncherAction[] = []
    const component = (tab: WorkspaceComponentTab) => onOpenWorkspaceComponent ? openAndClose(() => onOpenWorkspaceComponent(tab)) : undefined
    if (productivityTools?.todosEnabled !== false) {
      const select = component('todos')
      if (select) actions.push({ id: 'todos', label: 'Todo', icon: <ListTodo className="size-3.5" />, onSelect: select })
    }
    if (productivityTools?.calendarEnabled !== false) {
      const select = component('calendar')
      if (select) actions.push({ id: 'calendar', label: '日程', icon: <CalendarDays className="size-3.5" />, onSelect: select })
    }
    if (onOpenWorkspaceComponent) {
      actions.push({ id: 'skills', label: 'Skills', icon: <Blocks className="size-3.5" />, onSelect: openAndClose(() => onOpenWorkspaceComponent('skills')) })
      actions.push({ id: 'mcp', label: 'MCP', icon: <ServerCog className="size-3.5" />, onSelect: openAndClose(() => onOpenWorkspaceComponent('mcp')) })
      actions.push({ id: 'memory', label: '项目记忆', icon: <Brain className="size-3.5" />, onSelect: openAndClose(() => onOpenWorkspaceComponent('memory')) })
      actions.push({ id: 'automations', label: '定时任务', icon: <Clock className="size-3.5" />, onSelect: openAndClose(() => onOpenWorkspaceComponent('automations')) })
    }
    if (onOpenChat) actions.push({ id: 'chat', label: '问答', icon: <MessageCircle className="size-3.5" />, onSelect: openAndClose(onOpenChat) })
    if (onOpenVault) actions.push({ id: 'vault', label: OBSIDIAN_NAME, icon: <ObsidianIcon className="size-3.5" />, onSelect: openAndClose(onOpenVault) })
    return actions
  }, [onOpenChat, onOpenVault, onOpenWorkspaceComponent, openAndClose, productivityTools?.calendarEnabled, productivityTools?.todosEnabled])

  const handleOpenSite = React.useCallback((site: BrowserSiteHistoryEntry): void => {
    if (!onOpenSiteUrl) return
    onOpenSiteUrl(site.url)
    onOpenChange?.(false)
  }, [onOpenChange, onOpenSiteUrl])

  return (
    <Popover onOpenChange={handleOpenChange}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <button
              type="button"
              className="mr-1 inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-[background-color,color,transform] hover:bg-muted hover:text-foreground active:scale-[0.96]"
              aria-label="打开启动器"
            >
              <Plus className="size-4" />
            </button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom">启动器</TooltipContent>
      </Tooltip>
      <PopoverContent align="end" className="z-[100] w-72 min-w-0 p-0 titlebar-no-drag">
        <div className="border-b border-border/60 px-3 py-2">
          <p className="text-xs font-medium text-foreground">启动器</p>
          <p className="mt-0.5 text-[11px] text-muted-foreground">一键打开浏览器与内置页面</p>
        </div>
        <LauncherSection title="快速打开">
          <LauncherGrid actions={quickActions} />
        </LauncherSection>
        {builtInActions.length > 0 && (
          <LauncherSection title="内置页面" className="border-t border-border/40">
            <LauncherGrid actions={builtInActions} />
          </LauncherSection>
        )}
        <LauncherSection title="常用站点" className="border-t border-border/40">
          {sites.length === 0 ? (
            <p className={cn('px-0.5 py-1 text-[11px] leading-relaxed text-muted-foreground/70', !sitesLoaded && 'invisible')}>
              还没有浏览记录；在右侧浏览器里打开过的网站会自动收录到这里。
            </p>
          ) : (
            <div className="max-h-52 space-y-0.5 overflow-y-auto scrollbar-thin">
              {sites.map((site) => (
                <SiteRow key={site.host} site={site} onOpen={handleOpenSite} />
              ))}
            </div>
          )}
        </LauncherSection>
      </PopoverContent>
    </Popover>
  )
}
