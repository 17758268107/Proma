/**
 * BotEngineSettings - Proma Bot 引擎开关（Stage D8b 最小接线）
 *
 * 读写 settings.botEnabled / botComputerUseEnabled / botCustomModelEnabled 并持久化；
 * 只读探测 preload 注入的 promaBotApi 是否就绪（不调用引擎方法）。
 * Bot 会话窗（?window=bot）在 botEnabled 关闭时显示安全占位。
 */

import * as React from 'react'
import { toast } from 'sonner'
import { SettingsSection } from './primitives/SettingsSection'
import { SettingsCard } from './primitives/SettingsCard'
import { SettingsToggle } from './primitives/SettingsToggle'

export function BotEngineSettings(): React.ReactElement {
  const [loading, setLoading] = React.useState(true)
  const [engineReady, setEngineReady] = React.useState(false)
  const [botEnabled, setBotEnabled] = React.useState(false)
  const [botComputerUseEnabled, setBotComputerUseEnabled] = React.useState(false)
  const [botCustomModelEnabled, setBotCustomModelEnabled] = React.useState(false)

  React.useEffect(() => {
    try {
      const api = (window as unknown as { promaBotApi?: { botOverview?: unknown } }).promaBotApi
      setEngineReady(!!api && typeof api.botOverview === 'function')
    } catch {
      setEngineReady(false)
    }
    window.electronAPI.getSettings().then((settings) => {
      setBotEnabled(settings.botEnabled === true)
      setBotComputerUseEnabled(settings.botComputerUseEnabled === true)
      setBotCustomModelEnabled(settings.botCustomModelEnabled === true)
    }).catch((error: unknown) => {
      console.error('[Bot 引擎] 加载设置失败:', error)
      toast.error('加载 Bot 引擎设置失败')
    }).finally(() => setLoading(false))
  }, [])

  const persist = React.useCallback((updates: Parameters<typeof window.electronAPI.updateSettings>[0]): void => {
    window.electronAPI.updateSettings(updates).catch((error: unknown) => {
      console.error('[Bot 引擎] 保存设置失败:', error)
      toast.error('保存失败，请重试')
    })
  }, [])

  if (loading) return <div className="py-8 text-center text-muted-foreground text-sm">加载中...</div>

  return (
    <SettingsSection
      title="Proma Bot 引擎"
      description={engineReady
        ? '本地 Bot 引擎（promaBotApi）已就绪，可在 Bot 会话窗（?window=bot）中对话'
        : '未检测到 promaBotApi（preload 未注入或版本不匹配），Bot 会话窗将显示安全占位'}
    >
      <SettingsCard>
        <SettingsToggle
          label="启用 Proma Bot"
          description="关闭后 Bot 会话窗只显示占位，不再发起回合"
          checked={botEnabled}
          onCheckedChange={(checked) => {
            setBotEnabled(checked)
            if (!checked) {
              setBotComputerUseEnabled(false)
              setBotCustomModelEnabled(false)
              persist({ botEnabled: false, botComputerUseEnabled: false, botCustomModelEnabled: false })
            } else {
              persist({ botEnabled: true })
            }
          }}
        />
        <SettingsToggle
          label="允许 Bot 使用 Computer Use"
          description="开启后 Bot 可请求操作这台电脑的桌面能力"
          checked={botComputerUseEnabled}
          disabled={!botEnabled}
          onCheckedChange={(checked) => {
            setBotComputerUseEnabled(checked)
            persist({ botComputerUseEnabled: checked })
          }}
        />
        <SettingsToggle
          label="允许 Bot 使用自定义模型"
          description="开启后 Bot 可切换到已配置的自定义模型渠道"
          checked={botCustomModelEnabled}
          disabled={!botEnabled}
          onCheckedChange={(checked) => {
            setBotCustomModelEnabled(checked)
            persist({ botCustomModelEnabled: checked })
          }}
        />
      </SettingsCard>
    </SettingsSection>
  )
}
