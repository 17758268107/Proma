/**
 * TabContent — 标签内容渲染器
 *
 * 根据标签类型渲染参数化的 ChatView 或 AgentView。
 * 直接传递 sessionId/conversationId prop，无需桥接全局 atoms。
 */

import * as React from 'react'
import { useAtomValue } from 'jotai'
import { tabsAtom } from '@/atoms/tab-atoms'
import { botsAtom } from '@/atoms/bot-atoms'
import { ChatView } from '@/components/chat'
import { AgentView } from '@/components/agent'
import { BotConversation } from '@/components/bot/BotConversation'
import { PreviewTabContent } from '@/components/diff/PreviewTabContent'
import { TabErrorBoundary } from './TabErrorBoundary'

export interface TabContentProps {
  tabId: string
}

export function TabContent({ tabId }: TabContentProps): React.ReactElement {
  const tabs = useAtomValue(tabsAtom)
  const bots = useAtomValue(botsAtom)
  const tab = tabs.find((t) => t.id === tabId)

  // [FLASH-DEBUG] 监控 tab 查找失败（说明 tabId 指向了不存在的标签）
  // 注意：所有 Hook 必须在任何提前 return 之前调用，否则切换普通标签/Bot 标签时 Hook 数量变化会触发 React #300/#310。
  React.useEffect(() => {
    if (!tab) {
      console.warn(`[FLASH-DEBUG] TabContent: tab not found for tabId="${tabId}"`, { tabIds: tabs.map(t => t.id) })
    }
  }, [tab, tabId, tabs])

  // Bot 标签（sessionId = 引擎 Bot ID）：对话走三层引擎，渲染 BotConversation。
  const bot = bots.find((entry) => entry.id === tab?.sessionId)
  if (tab && bot) {
    return (
      <TabErrorBoundary key={tab.sessionId} sessionId={tab.sessionId}>
        <BotConversation botId={bot.id} />
      </TabErrorBoundary>
    )
  }

  if (!tab) {
    return (
      <div className="flex items-center justify-center h-full text-muted-foreground text-sm">
        标签页不存在
      </div>
    )
  }

  if (tab.type === 'chat') {
    return (
      <TabErrorBoundary key={tab.sessionId} sessionId={tab.sessionId}>
        <ChatView conversationId={tab.sessionId} />
      </TabErrorBoundary>
    )
  }

  if (tab.type === 'preview') {
    return (
      <TabErrorBoundary key={tab.id} sessionId={tab.sessionId}>
        <PreviewTabContent sessionId={tab.sessionId} />
      </TabErrorBoundary>
    )
  }

  return (
    <TabErrorBoundary key={tab.sessionId} sessionId={tab.sessionId}>
      <AgentView sessionId={tab.sessionId} />
    </TabErrorBoundary>
  )
}
