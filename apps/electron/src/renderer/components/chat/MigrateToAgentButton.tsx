/**
 * MigrateToAgentButton — 把当前 Chat 对话交给 Agent 继续
 *
 * 常驻在助手消息 Action Bar 中。Chat 模式退役后，历史对话仍可在
 * 「设置 → 历史 Chat」中打开，该按钮保留同样的交接能力：
 * 具体流程抽取到 useMigrateChatToAgent，与历史 Chat 面板共用。
 */

import * as React from 'react'
import { useAtomValue } from 'jotai'
import { Bot, Loader2 } from 'lucide-react'
import { MessageAction } from '@/components/ai-elements/message'
import { conversationsAtom } from '@/atoms/chat-atoms'
import { useMigrateChatToAgent } from '@/hooks/useMigrateChatToAgent'

interface MigrateToAgentButtonProps {
  /** 当前对话 ID */
  conversationId: string
}

export function MigrateToAgentButton({ conversationId }: MigrateToAgentButtonProps): React.ReactElement {
  const conversations = useAtomValue(conversationsAtom)
  const migrateChatToAgent = useMigrateChatToAgent()
  const [migrating, setMigrating] = React.useState(false)

  const handleMigrate = async (): Promise<void> => {
    if (migrating) return
    setMigrating(true)
    const conversation = conversations.find((c) => c.id === conversationId)
    await migrateChatToAgent({
      conversationId,
      title: conversation?.title ?? '历史 Chat 对话',
    })
    setMigrating(false)
  }

  return (
    <MessageAction
      tooltip={migrating ? '交接中...' : '交给 Agent 继续'}
      onClick={() => { void handleMigrate() }}
      disabled={migrating}
    >
      {migrating ? (
        <Loader2 className="size-3.5 animate-spin" />
      ) : (
        <Bot className="size-3.5" />
      )}
    </MessageAction>
  )
}
