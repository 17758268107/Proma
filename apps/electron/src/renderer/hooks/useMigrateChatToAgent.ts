/**
 * useMigrateChatToAgent — 把历史 Chat 会话交给 Agent
 *
 * 官方文档 /docs/settings-legacy-chat 口径：
 * 1. 新建（或复用）Agent 会话并绑定默认工作区；
 * 2. 主进程写快照 + 索引到该会话工作台目录（原始记录只读，不自动执行旧指令）；
 * 3. 打开 Agent 会话 Tab，把提示词预填进输入框（不发送），由用户确认后发送。
 *
 * 「用 Agent 读取历史」为批量入口：只准备元信息索引，不迁正文。
 */

import * as React from 'react'
import { useStore } from 'jotai'
import { toast } from 'sonner'
import {
  agentChannelIdAtom,
  agentModelIdAtom,
  agentSessionsAtom,
  agentWorkspacesAtom,
  agentPendingPromptAtom,
  currentAgentSessionIdAtom,
  currentAgentWorkspaceIdAtom,
} from '@/atoms/agent-atoms'
import { activeViewAtom } from '@/atoms/active-view'
import { appModeAtom } from '@/atoms/app-mode'
import { activeTabIdAtom, openTab, tabsAtom } from '@/atoms/tab-atoms'
import { buildBulkReadHistoryPrompt, buildCustomToolMigrationPrompt, buildSingleHandoffPrompt } from '@/lib/history-chat-utils'
import type { ChatToolMeta } from '@proma/shared'

/** 待交接的 Chat 会话（只需要最小信息） */
export interface ChatHandoffTarget {
  conversationId: string
  title: string
  /** 批量入口（「用 Agent 读取历史」）：只准备元信息索引，不迁单条快照 */
  bulk?: boolean
  /** 工具入口（「转换为 Skills」）：把旧自定义工具迁移提示词预填进新会话 */
  tools?: ChatToolMeta[]
}

interface MigrateChatToAgentOptions {
  /** 交接后是否打开 Agent 会话 Tab，默认 true */
  open?: boolean
  /** 是否弹出结果 Toast，默认 true */
  notify?: boolean
  /**
   * 复用已存在的 Agent 会话（失败重试场景）：不新建会话，
   * 沿同一次准备继续，避免多出一个空会话。
   */
  reuseSessionId?: string
}

export type MigrateChatToAgent = (
  target: ChatHandoffTarget,
  options?: MigrateChatToAgentOptions,
) => Promise<string | null>

export function useMigrateChatToAgent(): MigrateChatToAgent {
  const store = useStore()

  return React.useCallback<MigrateChatToAgent>(
    async (target, options) => {
      const shouldOpen = options?.open !== false
      const shouldNotify = options?.notify !== false

      const agentChannelId = store.get(agentChannelIdAtom)
      if (!agentChannelId) {
        toast.error('请先在设置中配置 Agent 渠道')
        return null
      }

      try {
        const workspaces = store.get(agentWorkspacesAtom)
        const defaultWorkspaceId = workspaces[0]?.id ?? null

        // 1. 创建（或复用）Agent 会话；标题按文档口径：「读取历史 Chat」或「历史 Chat · <记录标题>」
        let activeSession = options?.reuseSessionId
          ? store.get(agentSessionsAtom).find((item) => item.id === options.reuseSessionId) ?? null
          : null
        if (!activeSession) {
          activeSession = await window.electronAPI.createAgentSession(
            target.tools
              ? '历史 Chat · 工具转 Skills'
              : target.bulk || !target.title
                ? '读取历史 Chat'
                : `历史 Chat · ${target.title}`,
            agentChannelId,
            defaultWorkspaceId ?? undefined,
            store.get(agentModelIdAtom) || undefined,
          )
        }

        let promptText: string
        let indexPath: string
        let entryCount: number
        if (target.tools) {
          // 工具入口：旧自定义工具迁移提示词（快照不含凭据）
          promptText = buildCustomToolMigrationPrompt(target.tools)
          indexPath = ''
          entryCount = target.tools.length
        } else if (target.bulk) {
          // 批量入口：只准备元信息索引（不含正文）
          const result = await window.electronAPI.prepareHistoryChatBulkIndex(activeSession.id)
          indexPath = result.indexPath
          entryCount = result.messageCount
          promptText = buildBulkReadHistoryPrompt(indexPath, entryCount)
        } else {
          // 单条入口：写快照 + 索引（原始记录只读）
          const result = await window.electronAPI.migrateChatToAgent(target.conversationId, activeSession.id)
          indexPath = result.indexPath
          entryCount = result.messageCount
          promptText = buildSingleHandoffPrompt(indexPath, entryCount)
        }

        // 2. 刷新会话列表
        const sessions = await window.electronAPI.listActiveAgentSessions()
        store.set(agentSessionsAtom, sessions)

        // 3. 切换到默认工作区，确保 AgentView 能正确显示新会话
        if (defaultWorkspaceId) {
          store.set(currentAgentWorkspaceIdAtom, defaultWorkspaceId)
          window.electronAPI.updateSettings({
            agentWorkspaceId: defaultWorkspaceId,
          }).catch(console.error)
        }

        // 4. 打开 Agent 会话 Tab 并预填提示词（不发送，由用户确认后发送）
        if (shouldOpen) {
          store.set(appModeAtom, 'agent')
          store.set(activeViewAtom, 'conversations')
          const result = openTab(store.get(tabsAtom), {
            type: 'agent',
            sessionId: activeSession.id,
            title: activeSession.title ?? '读取历史 Chat',
          })
          store.set(tabsAtom, result.tabs)
          store.set(activeTabIdAtom, result.activeTabId)
          store.set(currentAgentSessionIdAtom, activeSession.id)
          // 预填提示词：AgentView 在消息加载后消费该原子填入输入框
          store.set(agentPendingPromptAtom, { sessionId: activeSession.id, message: promptText })
        }

        if (shouldNotify) {
          toast.success('已打开 Agent 会话', {
            description: '提示词已填入，确认后发送即可。原始资料保持不变。',
          })
        }
        return activeSession.id
      } catch (error) {
        console.error('[useMigrateChatToAgent] 交给 Agent 处理失败:', error)
        toast.error('交给 Agent 处理失败')
        return null
      }
    },
    [store],
  )
}
