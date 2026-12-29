/**
 * WeComSettings - 企业微信智能机器人设置页（多 Bot 版本）
 *
 * 支持多个企业微信智能机器人的配置管理、连接状态、创建引导。
 * 长连接由主进程管理：保存配置后自动建立或断开。
 */

import * as React from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import { toast } from 'sonner'
import { Loader2, ExternalLink, Power, PowerOff, Plus, Trash2, CheckCircle2, XCircle } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { SettingsSection } from './primitives/SettingsSection'
import { SettingsCard } from './primitives/SettingsCard'
import { SettingsInput } from './primitives/SettingsInput'
import { SettingsSecretInput } from './primitives/SettingsSecretInput'
import { SettingsToggle } from './primitives/SettingsToggle'
import { wecomBotStatesAtom } from '@/atoms/wecom-atoms'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import { cn } from '@/lib/utils'
import type { WeComBotConfig, WeComBotBridgeState, WeComBridgeStatus, WeComTestResult } from '@/types/wecom'

/** 新建但尚未落盘的 Bot 的本地 ID 前缀（主进程要求机器人 ID 非空，故草稿只存在于渲染层） */
const DRAFT_ID_PREFIX = 'wecom-draft-'

/** 安全地用系统浏览器打开链接 */
function openLink(url: string): void {
  window.electronAPI.openExternal(url)
}

/** 可点击的外部链接组件 */
function Link({ href, children }: { href: string; children: React.ReactNode }): React.ReactElement {
  return (
    <button
      type="button"
      className="inline-flex items-center gap-1 text-primary hover:underline cursor-pointer"
      onClick={() => openLink(href)}
    >
      {children}
      <ExternalLink className="size-3 flex-shrink-0" />
    </button>
  )
}

/** 状态指示器颜色映射 */
const STATUS_CONFIG: Record<WeComBridgeStatus, { color: string; label: string }> = {
  disconnected: { color: 'bg-gray-400', label: '未连接' },
  connecting: { color: 'bg-amber-400 animate-pulse', label: '连接中...' },
  connected: { color: 'bg-green-500', label: '已连接' },
  error: { color: 'bg-red-500', label: '连接错误' },
}

// ===== 主组件 =====

export function WeComSettings(): React.ReactElement {
  const botStates = useAtomValue(wecomBotStatesAtom)
  const setBotStates = useSetAtom(wecomBotStatesAtom)
  const [bots, setBots] = React.useState<WeComBotConfig[]>([])
  const [drafts, setDrafts] = React.useState<WeComBotConfig[]>([])
  const [loading, setLoading] = React.useState(true)

  const loadBots = React.useCallback(async () => {
    try {
      const config = await window.electronAPI.getWeComMultiConfig()
      setBots(config.bots)
    } catch {
      toast.error('无法加载企业微信配置')
    } finally {
      setLoading(false)
    }
  }, [])

  React.useEffect(() => { loadBots() }, [loadBots])

  // 挂载时拉取全部 Bot 状态，并订阅 Bridge 状态变化；卸载时取消订阅
  React.useEffect(() => {
    let disposed = false
    window.electronAPI.getWeComMultiStatus()
      .then((multi) => {
        if (!disposed) setBotStates(multi.bots)
      })
      .catch((error: unknown) => console.error('[WeComSettings] 加载连接状态失败:', error))

    const unsubscribe = window.electronAPI.onWeComStatusChanged((state) => {
      setBotStates((prev) => ({ ...prev, [state.botId]: state }))
    })

    return () => {
      disposed = true
      unsubscribe()
    }
  }, [setBotStates])

  const handleAddBot = React.useCallback(() => {
    setDrafts((prev) => [...prev, {
      id: `${DRAFT_ID_PREFIX}${Date.now()}`,
      name: `企业微信机器人 ${bots.length + prev.length + 1}`,
      enabled: false,
      botId: '',
      secret: '',
    }])
  }, [bots.length])

  const removeDraft = React.useCallback((draftId: string) => {
    setDrafts((prev) => prev.filter((d) => d.id !== draftId))
  }, [])

  if (loading) {
    return (
      <div className="flex items-center justify-center py-20">
        <Loader2 size={24} className="animate-spin text-muted-foreground" />
      </div>
    )
  }

  const items = [...bots, ...drafts]

  return (
    <div className="space-y-8">
      {/* Bot 列表 */}
      <SettingsSection
        title="企业微信 Bot 列表"
        description="通过长连接接入企业微信智能机器人，无需公网回调地址"
        action={
          <Button size="sm" variant="outline" onClick={handleAddBot}>
            <Plus size={14} className="mr-1.5" />
            添加 Bot
          </Button>
        }
      >
        {items.length === 0 ? (
          <SettingsCard divided={false}>
            <div className="px-4 py-8 text-center text-sm text-muted-foreground">
              还没有配置企业微信 Bot。点击「添加 Bot」开始。
            </div>
          </SettingsCard>
        ) : (
          <div className="space-y-3">
            {items.map((bot) => {
              const isDraft = bot.id.startsWith(DRAFT_ID_PREFIX)
              return (
                <BotConfigCard
                  key={bot.id}
                  bot={bot}
                  isDraft={isDraft}
                  state={botStates[bot.id]}
                  onSaved={() => {
                    if (isDraft) removeDraft(bot.id)
                    loadBots()
                  }}
                  onRemoved={() => {
                    if (isDraft) removeDraft(bot.id)
                    else loadBots()
                  }}
                />
              )
            })}
          </div>
        )}
      </SettingsSection>

      {/* 接入引导 */}
      <SettingsSection
        title="接入企业微信智能机器人"
        description="按以下步骤在管理后台创建智能机器人并填写凭据"
      >
        <SettingsCard divided={false}>
          <div className="px-4 py-4 space-y-5 text-sm">
            {/* 步骤 1 */}
            <div className="space-y-1.5">
              <div className="flex items-center gap-2">
                <span className="flex-shrink-0 w-5 h-5 rounded-full bg-primary/10 text-primary text-xs font-semibold flex items-center justify-center">1</span>
                <span className="font-medium text-foreground">创建智能机器人</span>
              </div>
              <p className="pl-7 text-muted-foreground">
                前往{' '}
                <Link href="https://work.weixin.qq.com">企业微信管理后台</Link>
                ，在「智能机器人」中新建机器人，并选择长连接方式接入。
              </p>
            </div>

            {/* 步骤 2 */}
            <div className="space-y-1.5">
              <div className="flex items-center gap-2">
                <span className="flex-shrink-0 w-5 h-5 rounded-full bg-primary/10 text-primary text-xs font-semibold flex items-center justify-center">2</span>
                <span className="font-medium text-foreground">复制机器人 ID 与 Secret</span>
              </div>
              <p className="pl-7 text-muted-foreground">
                在长连接配置中复制{' '}
                <span className="text-foreground font-medium">机器人 ID</span> 和{' '}
                <span className="text-foreground font-medium">Secret</span>，
                粘贴到上方表单后点击「保存配置」。
              </p>
            </div>

            {/* 步骤 3 */}
            <div className="space-y-1.5">
              <div className="flex items-center gap-2">
                <span className="flex-shrink-0 w-5 h-5 rounded-full bg-primary/10 text-primary text-xs font-semibold flex items-center justify-center">3</span>
                <span className="font-medium text-foreground">在企微里对话</span>
              </div>
              <p className="pl-7 text-muted-foreground">
                状态变为「已连接」后，在企业微信中找到该机器人发消息，
                Proma 会用本机的 Agent 处理并回复。
              </p>
            </div>

            {/* 提示 */}
            <div className="pl-7 p-3 rounded-lg bg-amber-500/10 text-amber-700 dark:text-amber-400 text-xs">
              <span className="font-medium">提示：</span>机器人 ID 与 Secret 只用于本机长连接订阅，
              不需要企业自建应用的 CorpID/Secret，也不需要公网回调地址；
              机器人只能在收到消息后的 24 小时回复窗口内回复。
            </div>
          </div>
        </SettingsCard>
      </SettingsSection>
    </div>
  )
}

// ===== 单个 Bot 配置卡片 =====

interface BotConfigCardProps {
  bot: WeComBotConfig
  /** 尚未落盘的本地草稿 */
  isDraft: boolean
  state: WeComBotBridgeState | undefined
  onSaved: () => void
  onRemoved: () => void
}

function BotConfigCard({ bot, isDraft, state, onSaved, onRemoved }: BotConfigCardProps): React.ReactElement {
  const [name, setName] = React.useState(bot.name)
  const [botId, setBotId] = React.useState(bot.botId)
  const [secret, setSecret] = React.useState('')
  const [enabled, setEnabled] = React.useState(bot.enabled)
  const [testing, setTesting] = React.useState(false)
  const [testResult, setTestResult] = React.useState<WeComTestResult | null>(null)
  const [expanded, setExpanded] = React.useState(isDraft || !bot.botId) // 新建的 Bot 默认展开

  const statusConfig = state ? STATUS_CONFIG[state.status] : STATUS_CONFIG.disconnected
  const isConnected = state?.status === 'connected' || state?.status === 'connecting'
  const hasSavedSecret = !isDraft && !!bot.secret

  const handleSave = React.useCallback(async () => {
    if (!botId.trim() || !name.trim()) {
      toast.error('请填写 Bot 名称和机器人 ID')
      return
    }
    try {
      await window.electronAPI.saveWeComBotConfig({
        ...(isDraft ? {} : { id: bot.id }),
        name: name.trim(),
        enabled,
        botId: botId.trim(),
        // 空字符串表示沿用已保存值
        secret: secret.trim(),
        defaultWorkspaceId: bot.defaultWorkspaceId,
        defaultChannelId: bot.defaultChannelId,
        defaultModelId: bot.defaultModelId,
      })
      toast.success(`Bot "${name.trim()}" 已保存`)
      onSaved()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '保存配置失败')
    }
  }, [bot.id, bot.defaultChannelId, bot.defaultModelId, bot.defaultWorkspaceId, enabled, isDraft, name, onSaved, secret])

  const handleTest = React.useCallback(async () => {
    if (!botId.trim()) {
      toast.error('请先填写机器人 ID')
      return
    }
    setTesting(true)
    setTestResult(null)
    try {
      // 测试需要明文 Secret；编辑态留空时取已保存的值
      const plainSecret = secret.trim()
        || (isDraft ? '' : await window.electronAPI.getDecryptedWeComBotSecret(bot.id))
      if (!plainSecret) {
        setTestResult({ success: false, message: '请填写机器人 Secret' })
        return
      }
      const result = await window.electronAPI.testWeComConnection(botId.trim(), plainSecret)
      setTestResult(result)
    } catch (error) {
      setTestResult({ success: false, message: `测试失败: ${error instanceof Error ? error.message : String(error)}` })
    } finally {
      setTesting(false)
    }
  }, [bot.id, botId, isDraft, secret])

  const handleToggle = React.useCallback(async () => {
    if (isConnected) {
      await window.electronAPI.stopWeComBot(bot.id)
      toast.success(`Bot "${bot.name}" 已停止`)
    } else {
      try {
        await window.electronAPI.startWeComBot(bot.id)
        toast.success(`Bot "${bot.name}" 启动中...`)
      } catch (error) {
        toast.error(error instanceof Error ? error.message : '启动失败')
      }
    }
  }, [bot.id, bot.name, isConnected])

  const handleRemove = React.useCallback(async () => {
    if (isDraft) {
      onRemoved()
      return
    }
    try {
      await window.electronAPI.removeWeComBot(bot.id)
      toast.success(`Bot "${bot.name}" 已删除`)
      onRemoved()
    } catch {
      toast.error('删除失败')
    }
  }, [bot.id, bot.name, isDraft, onRemoved])

  return (
    <SettingsCard>
      {/* 头部：名称 + 状态 + 展开/折叠 */}
      <button
        type="button"
        className="w-full px-4 py-3 flex items-center justify-between hover:bg-muted/30 transition-colors"
        onClick={() => setExpanded(!expanded)}
      >
        <div className="flex items-center gap-3">
          <span className={`w-2 h-2 rounded-full flex-shrink-0 ${statusConfig.color}`} />
          <span className="font-medium text-sm">{bot.name || '未命名 Bot'}</span>
          <span className="text-xs text-muted-foreground">{bot.botId ? bot.botId.slice(0, 12) + '...' : '未配置'}</span>
          <span className="text-xs text-muted-foreground">{isDraft ? '未保存' : statusConfig.label}</span>
        </div>
        <div className="flex items-center gap-2">
          {!isDraft && bot.botId && (
            isConnected ? (
              <Button size="sm" variant="outline" onClick={(e) => { e.stopPropagation(); handleToggle() }}>
                <PowerOff size={14} className="mr-1" />
                停止
              </Button>
            ) : (
              <Button size="sm" variant="outline" onClick={(e) => { e.stopPropagation(); handleToggle() }}
                disabled={state?.status === 'connecting' || !enabled}>
                {state?.status === 'connecting' ? <Loader2 size={14} className="animate-spin mr-1" /> : <Power size={14} className="mr-1" />}
                启动
              </Button>
            )
          )}
          <span className="text-xs text-muted-foreground">{expanded ? '▾' : '▸'}</span>
        </div>
      </button>

      {/* 展开的配置表单 */}
      {expanded && (
        <div className="pb-4 border-t border-border">
          <SettingsInput
            label="Bot 名称"
            value={name}
            onChange={setName}
            placeholder="如：研发助手"
          />
          <SettingsInput
            label="机器人 ID"
            description="来自企业微信管理后台「智能机器人」的长连接配置"
            value={botId}
            onChange={setBotId}
            placeholder="请输入机器人 ID"
          />
          <SettingsSecretInput
            label="机器人 Secret"
            description="同样来自长连接配置，仅在本机加密保存"
            value={secret}
            onChange={setSecret}
            placeholder={hasSavedSecret ? '已保存，留空表示不修改' : '请输入机器人 Secret'}
          />
          <SettingsToggle
            label="启用"
            description="关闭后不建立长连接，也不会接收消息"
            checked={enabled}
            onCheckedChange={setEnabled}
          />

          <div className="flex items-center gap-3 px-4 pt-2">
            <Button size="sm" variant="outline" onClick={handleTest}
              disabled={testing || !botId.trim() || (!secret.trim() && !hasSavedSecret)}>
              {testing && <Loader2 size={14} className="animate-spin mr-1" />}
              <span>{testing ? '测试中...' : '测试连接'}</span>
            </Button>
            <Button size="sm" onClick={handleSave} disabled={!botId.trim() || !name.trim()}>
              保存配置
            </Button>
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button size="sm" variant="destructive">
                  <Trash2 size={14} className="mr-1" />
                  删除
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>确认删除</AlertDialogTitle>
                  <AlertDialogDescription>
                    {isDraft
                      ? `放弃「${bot.name}」的新建配置。`
                      : `删除 Bot「${bot.name}」将同时断开连接。此操作不可撤销。`}
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>取消</AlertDialogCancel>
                  <AlertDialogAction onClick={handleRemove}>删除</AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </div>

          {testResult && (
            <div className={cn(
              'mx-4 mt-3 p-3 rounded-lg flex items-start gap-2 text-sm',
              testResult.success ? 'bg-green-500/10 text-green-700 dark:text-green-400' : 'bg-red-500/10 text-red-700 dark:text-red-400'
            )}>
              {testResult.success
                ? <CheckCircle2 size={16} className="flex-shrink-0 mt-0.5" />
                : <XCircle size={16} className="flex-shrink-0 mt-0.5" />
              }
              <span>{testResult.message}</span>
            </div>
          )}

          {state?.status === 'error' && state.errorMessage && (
            <div className="mx-4 mt-3 p-2.5 rounded-lg bg-red-500/10 text-red-700 dark:text-red-400 text-sm">
              {state.errorMessage}
            </div>
          )}
        </div>
      )}
    </SettingsCard>
  )
}
