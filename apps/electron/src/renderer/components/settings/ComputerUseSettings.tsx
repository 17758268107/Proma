import * as React from 'react'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import { Copy, FolderOpen, MousePointerClick, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import {
  COMPUTER_USE_ACTION_INTERVAL_RANGE,
  COMPUTER_USE_DEFAULT_ACTION_INTERVAL_MS,
  COMPUTER_USE_DEFAULT_MAX_ACTIONS,
  COMPUTER_USE_LINUX_EXPERIMENTAL_NOTE,
  COMPUTER_USE_MACOS_ACCESSIBILITY_GUIDANCE,
  COMPUTER_USE_MACOS_SCREEN_RECORDING_GUIDANCE,
  COMPUTER_USE_MAX_ACTIONS_RANGE,
  COMPUTER_USE_WINDOWS_INTEGRITY_NOTE,
} from '@proma/shared'
import type { ComputerUseInstallInfo, ComputerUseInstallStatus } from '@proma/shared'
import { Button } from '../ui/button'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '../ui/alert-dialog'
import { SettingsCard, SettingsInput, SettingsRow, SettingsSection, SettingsToggle } from './primitives'
import { agentChannelIdAtom, agentModelIdAtom, agentPendingPromptAtom } from '@/atoms/agent-atoms'
import { channelsAtom } from '@/atoms/chat-atoms'
import {
  computerUseSettingsAtom,
  computerUseStatusAtom,
  refreshComputerUseStatus,
  updateComputerUseSettings,
} from '@/atoms/ui-preferences'
import { useCreateSession } from '@/hooks/useCreateSession'
import { copyTextToClipboard } from '@/lib/clipboard'
import { cn } from '@/lib/utils'
import { DEFAULT_COMPUTER_USE_SETTINGS } from '@/types/settings'
import type { ComputerUseSettings as ComputerUseSettingsData } from '@/types/settings'

/** 平台中文名。 */
const COMPUTER_USE_PLATFORM_LABELS: Record<string, string> = {
  darwin: 'macOS',
  win32: 'Windows',
  linux: 'Linux',
}

/** 权限项状态中文名。 */
const COMPUTER_USE_PERMISSION_STATE_LABELS: Record<string, string> = {
  granted: '已授予',
  denied: '未授予',
  unknown: '无法探测',
  not_required: '无需授予',
}

/** 急停来源中文名。 */
const COMPUTER_USE_STOP_SOURCE_LABELS: Record<string, string> = {
  'preview-window': '悬浮窗',
  tray: '托盘菜单',
  tool: 'Agent',
}

/** 安装状态 6 态的文案与配色（对齐仓库现有状态色：emerald/amber/red/muted）。 */
const INSTALL_STATUS_META: Record<ComputerUseInstallStatus, { label: string; tone: string }> = {
  checking: { label: '正在检测', tone: 'bg-muted text-muted-foreground' },
  installed: { label: '已安装', tone: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400' },
  needsCheck: { label: '需要检查', tone: 'bg-amber-500/10 text-amber-700 dark:text-amber-400' },
  notInstalled: { label: '未安装', tone: 'bg-muted text-muted-foreground' },
  checkFailed: { label: '检测失败', tone: 'bg-red-500/10 text-red-700 dark:text-red-400' },
  unsupported: { label: '暂不支持', tone: 'bg-muted text-muted-foreground' },
}

/** 窗口获得焦点时自动重检的最小间隔。 */
const INSTALL_DETECT_MIN_INTERVAL_MS = 3_000

/** 平台与权限说明文案（Windows 与 macOS 两套；Linux 显示实验性支持说明）。 */
function platformPermissionNote(platform: string | undefined): string {
  if (platform === 'win32') {
    return `Windows 平台无需为应用授予系统权限即可操作普通窗口。${COMPUTER_USE_WINDOWS_INTEGRITY_NOTE}`
  }
  if (platform === 'darwin') {
    return `${COMPUTER_USE_MACOS_ACCESSIBILITY_GUIDANCE}${COMPUTER_USE_MACOS_SCREEN_RECORDING_GUIDANCE}`
  }
  return COMPUTER_USE_LINUX_EXPERIMENTAL_NOTE
}

/** 交给 Agent 的预填提示词：已装 → 检查/升级；未装/失败 → 完成安装配置。 */
function buildAgentSetupPrompt(installed: boolean): string {
  if (installed) {
    return [
      '请帮我检查 Computer Use（桌面操作能力）的配置是否正常，并按需升级：',
      '1) 查看「设置 → Computer Use」的安装状态（平台、可执行文件路径、版本号）；',
      '2) 检查权限清单：必需权限（macOS 为辅助功能与屏幕录制）是否全部授予；',
      '3) 确认「启用 Computer Use」开关已打开，然后调用 computer_use 的 list_windows 与 screenshot 做只读验证；',
      '4) 如有异常或需要更新注入辅助进程，给出具体修复步骤（例如在应用目录执行 bun run build:computer-use-helper），并说明每一步的影响。',
    ].join('\n')
  }
  return [
    '请帮我完成 Computer Use（桌面操作能力）的安装与配置：',
    '1) 确认当前平台是否在支持范围内（macOS / Windows）；',
    '2) 若缺少注入辅助进程 computer-use-helper，请先确认本机已安装 Bun，然后在应用目录执行 bun run build:computer-use-helper 生成它；',
    '3) macOS 需要授予「辅助功能」与「屏幕录制」权限，请给出打开系统设置对应面板的步骤，并提醒我在授权后重启应用；',
    '4) 完成后打开「启用 Computer Use」开关，并调用 computer_use 的 list_windows 与 screenshot 做只读验证；',
    '5) 验证失败时说明原因和下一步处理办法。',
  ].join('\n')
}

/**
 * Computer Use 独立设置页。
 *
 * 顶部是「安装状态」卡（平台 + 6 态徽标 + 版本/路径 + 重新检测 + Agent 代配主按钮），
 * 下面依次是启用开关、权限清单、限流参数、急停复位、经验管理与风险提示。
 */
export function ComputerUseSettings() {
  const [computerUseSettings, setComputerUseSettings] = useAtom(computerUseSettingsAtom)
  const [computerUseStatus, setComputerUseStatus] = useAtom(computerUseStatusAtom)
  const [maxActionsInput, setMaxActionsInput] = React.useState(String(COMPUTER_USE_DEFAULT_MAX_ACTIONS))
  const [intervalInput, setIntervalInput] = React.useState(String(COMPUTER_USE_DEFAULT_ACTION_INTERVAL_MS))
  const [maxActionsError, setMaxActionsError] = React.useState<string | undefined>(undefined)
  const [intervalError, setIntervalError] = React.useState<string | undefined>(undefined)
  const [clearDialogOpen, setClearDialogOpen] = React.useState(false)
  const [hint, setHint] = React.useState<string | undefined>(undefined)
  const [saving, setSaving] = React.useState(false)

  // 安装状态卡
  const [install, setInstall] = React.useState<ComputerUseInstallInfo | null>(null)
  const [detecting, setDetecting] = React.useState(false)
  const [detectError, setDetectError] = React.useState<string | undefined>(undefined)
  const detectingRef = React.useRef(false)
  const lastDetectAtRef = React.useRef(0)

  // Agent 代配：复用「新建 Agent 会话 + 输入框预填」的现成通路
  const { createAgent } = useCreateSession()
  const setPendingPrompt = useSetAtom(agentPendingPromptAtom)
  const agentChannelId = useAtomValue(agentChannelIdAtom)
  const agentModelId = useAtomValue(agentModelIdAtom)
  const channels = useAtomValue(channelsAtom)
  const [creatingSession, setCreatingSession] = React.useState(false)

  // 挂载时读取持久化设置与运行态（平台支持、权限、经验统计）
  React.useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const loaded = await window.electronAPI.getSettings()
        if (!cancelled) setComputerUseSettings(loaded.computerUse ?? DEFAULT_COMPUTER_USE_SETTINGS)
      } catch (error) {
        console.error('[Computer Use 设置] 读取设置失败:', error)
      }
      const status = await refreshComputerUseStatus()
      if (!cancelled) setComputerUseStatus(status)
    })()
    return () => {
      cancelled = true
    }
  }, [setComputerUseSettings])

  // 已保存的数值变化时同步输入框
  React.useEffect(() => {
    setMaxActionsInput(String(computerUseSettings.maxActionsPerSession ?? COMPUTER_USE_DEFAULT_MAX_ACTIONS))
    setIntervalInput(String(computerUseSettings.actionIntervalMs ?? COMPUTER_USE_DEFAULT_ACTION_INTERVAL_MS))
  }, [computerUseSettings.maxActionsPerSession, computerUseSettings.actionIntervalMs])

  /** 检测安装状态：手动触发可跳过节流；自动触发（窗口 focus）≥3 秒一次。 */
  const runDetect = React.useCallback(async (options: { force?: boolean } = {}): Promise<void> => {
    if (detectingRef.current) return
    const now = Date.now()
    if (!options.force && now - lastDetectAtRef.current < INSTALL_DETECT_MIN_INTERVAL_MS) return
    detectingRef.current = true
    lastDetectAtRef.current = now
    setDetecting(true)
    try {
      const result = await window.electronAPI.computerUse.detectInstall()
      setInstall(result)
      setDetectError(undefined)
    } catch (error) {
      console.error('[Computer Use 设置] 安装状态检测失败:', error)
      setDetectError('检测请求失败，请稍后重试。')
    } finally {
      detectingRef.current = false
      setDetecting(false)
    }
  }, [])

  // 首次挂载检测 + 窗口获得焦点时自动重检（节流在 runDetect 内，卸载时移除监听）
  React.useEffect(() => {
    void runDetect({ force: true })
    const handleFocus = (): void => {
      void runDetect()
    }
    window.addEventListener('focus', handleFocus)
    return () => {
      window.removeEventListener('focus', handleFocus)
    }
  }, [runDetect])

  /** 保存设置片段并刷新运行态；失败时回滚界面状态。 */
  const saveComputerUse = async (updates: Partial<ComputerUseSettingsData>, rollback: ComputerUseSettingsData): Promise<void> => {
    setSaving(true)
    try {
      const saved = await updateComputerUseSettings({ ...rollback, ...updates })
      setComputerUseSettings(saved)
      setComputerUseStatus(await refreshComputerUseStatus())
    } catch {
      setComputerUseSettings(rollback)
      setHint('保存失败，已恢复先前的设置。')
    } finally {
      setSaving(false)
    }
  }

  const handleEnabledChange = (checked: boolean): void => {
    const previous = computerUseSettings
    setComputerUseSettings({ ...previous, enabled: checked })
    void saveComputerUse({ enabled: checked }, previous)
  }

  const handleMaxActionsCommit = (): void => {
    const parsed = Number.parseInt(maxActionsInput, 10)
    if (!Number.isFinite(parsed) || parsed < COMPUTER_USE_MAX_ACTIONS_RANGE.min || parsed > COMPUTER_USE_MAX_ACTIONS_RANGE.max) {
      setMaxActionsError(`请输入 ${COMPUTER_USE_MAX_ACTIONS_RANGE.min}-${COMPUTER_USE_MAX_ACTIONS_RANGE.max} 之间的整数（默认 ${COMPUTER_USE_DEFAULT_MAX_ACTIONS}）`)
      return
    }
    setMaxActionsError(undefined)
    const previous = computerUseSettings
    setComputerUseSettings({ ...previous, maxActionsPerSession: parsed })
    void saveComputerUse({ maxActionsPerSession: parsed }, previous)
  }

  const handleIntervalCommit = (): void => {
    const parsed = Number.parseInt(intervalInput, 10)
    if (!Number.isFinite(parsed) || parsed < COMPUTER_USE_ACTION_INTERVAL_RANGE.min || parsed > COMPUTER_USE_ACTION_INTERVAL_RANGE.max) {
      setIntervalError(`请输入 ${COMPUTER_USE_ACTION_INTERVAL_RANGE.min}-${COMPUTER_USE_ACTION_INTERVAL_RANGE.max} 之间的整数（默认 ${COMPUTER_USE_DEFAULT_ACTION_INTERVAL_MS}）`)
      return
    }
    setIntervalError(undefined)
    const previous = computerUseSettings
    setComputerUseSettings({ ...previous, actionIntervalMs: parsed })
    void saveComputerUse({ actionIntervalMs: parsed }, previous)
  }

  const handleReset = async (): Promise<void> => {
    try {
      setComputerUseStatus(await window.electronAPI.computerUse.reset())
      setHint('已复位：急停标记与本轮计数清零，Agent 可以继续操作。')
    } catch (error) {
      console.error('[Computer Use 设置] 复位失败:', error)
      setHint('复位失败，请稍后重试。')
    }
  }

  const handleClearExperiences = async (): Promise<void> => {
    try {
      await window.electronAPI.computerUse.clearExperiences()
      setComputerUseStatus(await refreshComputerUseStatus())
      setHint('已清空全部经验。')
    } catch (error) {
      console.error('[Computer Use 设置] 清空经验失败:', error)
      setHint('清空失败，请稍后重试。')
    } finally {
      setClearDialogOpen(false)
    }
  }

  const handleRevealDataDir = async (): Promise<void> => {
    try {
      const result = await window.electronAPI.computerUse.revealDataDir()
      setHint(result.message)
    } catch (error) {
      console.error('[Computer Use 设置] 打开数据目录失败:', error)
      setHint('打开目录失败。')
    }
  }

  const handleCopyExecutablePath = async (): Promise<void> => {
    const path = install?.executablePath
    if (!path) return
    try {
      await copyTextToClipboard(path)
      toast.success('已复制可执行文件路径')
    } catch (error) {
      console.error('[Computer Use 设置] 复制路径失败:', error)
      toast.error('复制失败')
    }
  }

  // 可解析出的 Agent 渠道与模型：优先设置页默认值，回退到可用渠道的首个启用模型
  const usableAgentTarget = React.useMemo((): { channelId: string; modelId: string } | null => {
    const fallbackChannel = channels[0]
    const targetChannelId = agentChannelId ?? fallbackChannel?.id ?? null
    if (!targetChannelId) return null
    const targetChannel = channels.find((channel) => channel.id === targetChannelId) ?? fallbackChannel
    const modelId = agentModelId ?? targetChannel?.models?.find((model) => model.enabled !== false)?.id ?? null
    if (!modelId) return null
    return { channelId: targetChannelId, modelId }
  }, [agentChannelId, agentModelId, channels])

  const installReady = install?.status === 'installed' || install?.status === 'needsCheck'

  const handleAgentSetup = async (): Promise<void> => {
    if (!usableAgentTarget || creatingSession) return
    setCreatingSession(true)
    try {
      const sessionId = await createAgent({ channelId: usableAgentTarget.channelId, modelId: usableAgentTarget.modelId })
      if (!sessionId) {
        toast.error('创建 Agent 会话失败')
        return
      }
      setPendingPrompt({ sessionId, message: buildAgentSetupPrompt(installReady) })
    } finally {
      setCreatingSession(false)
    }
  }

  const platform = computerUseStatus?.platform ?? install?.platform
  const platformLabel = COMPUTER_USE_PLATFORM_LABELS[platform ?? ''] ?? platform ?? '未知平台'
  const badgeStatus: ComputerUseInstallStatus = detectError
    ? 'checkFailed'
    : detecting || (!install && !detectError)
      ? 'checking'
      : install?.status ?? 'checking'
  const badgeMeta = INSTALL_STATUS_META[badgeStatus]
  const statusDetail = detectError ?? install?.detail
  const permissions = computerUseStatus?.permissions
  const experienceCount = computerUseStatus?.experienceCount ?? 0
  const stopSourceLabel = computerUseStatus?.stopSource
    ? COMPUTER_USE_STOP_SOURCE_LABELS[computerUseStatus.stopSource] ?? computerUseStatus.stopSource
    : ''

  return (
    <div className="space-y-4">
      <SettingsSection title="安装状态" description="检测 Computer Use 驱动 / 注入辅助进程是否就绪。">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm">{platformLabel}</span>
              <span className={cn('rounded-full px-2 py-0.5 text-xs', badgeMeta.tone)}>{badgeMeta.label}</span>
            </div>
            {install?.status === 'installed' && (
              <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                <span>版本：{install.version ?? '版本未知'}</span>
                {install.executablePath && (
                  <button
                    type="button"
                    onClick={() => { void handleCopyExecutablePath() }}
                    title={`${install.executablePath}（点击复制）`}
                    className="inline-flex max-w-[420px] items-center gap-1 text-left hover:text-foreground"
                  >
                    <span className="truncate font-mono">{install.executablePath}</span>
                    <Copy size={12} className="shrink-0" />
                  </button>
                )}
              </div>
            )}
            {statusDetail && (
              <p className="mt-1 text-xs text-muted-foreground">{statusDetail}</p>
            )}
          </div>
          <Button variant="outline" onClick={() => { void runDetect({ force: true }) }} disabled={detecting}>
            {detecting ? <RefreshCw className="h-3 w-3 mr-1 animate-spin" /> : <RefreshCw className="h-3 w-3 mr-1" />}
            重新检测安装状态
          </Button>
        </div>

        <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
          {platformPermissionNote(platform)}
        </p>

        <div className="mt-3 border-t border-border/40 pt-3">
          <Button onClick={() => { void handleAgentSetup() }} disabled={!usableAgentTarget || creatingSession}>
            <MousePointerClick className="h-3 w-3 mr-1" />
            {installReady ? '用 Agent 检查配置 / 升级' : '用 Agent 帮我完成配置'}
          </Button>
          {!usableAgentTarget ? (
            <p className="mt-1 text-xs text-muted-foreground">
              当前没有可用的模型渠道，无法让 Agent 代为配置；请先在「连接」里添加并启用一个模型。
            </p>
          ) : (
            <p className="mt-1 text-xs text-muted-foreground">
              点击后将新建一个 Agent 会话并预填检查/安装 Computer Use 的提示词，由 Agent 帮你完成配置。
            </p>
          )}
        </div>
      </SettingsSection>

      <SettingsSection
        title="Computer Use"
        description="让 Agent 直接操作本机其他桌面应用：回消息、填表单、操作窗口都能代劳（macOS / Windows）"
      >
        <SettingsCard>
          <SettingsToggle
            label="启用 Computer Use"
            description="默认关闭。开启后 Agent 将能控制你的鼠标与键盘来操作其他桌面应用，请只在需要时开启。每一步操作都会实时显示在屏幕右下角的悬浮小窗里，你可以随时点「停止」中止。"
            checked={computerUseSettings.enabled}
            onCheckedChange={handleEnabledChange}
            disabled={saving}
          />

          <SettingsRow
            label="平台与驱动"
            description={computerUseStatus
              ? `${platformLabel} · 驱动 ${computerUseStatus.driverName} · ${computerUseStatus.supported ? '可用' : '当前环境不可用（所有操作会返回可读错误，不会崩溃）'}`
              : '正在读取平台支持状态…'}
          >
            <span className={cn('rounded-full px-2 py-0.5 text-xs', computerUseStatus?.supported ? 'bg-primary/10 text-primary' : 'bg-muted text-muted-foreground')}>
              {computerUseStatus?.supported ? '已就绪' : '未就绪'}
            </span>
          </SettingsRow>

          {permissions && permissions.checks.length > 0 && (
            <div className="space-y-2 px-4 py-3">
              <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                <ShieldCheck className="size-4 text-muted-foreground" aria-hidden="true" />
                权限检查
              </div>
              <ul className="space-y-1.5">
                {permissions.checks.map((check) => (
                  <li key={check.key} className="text-xs leading-5">
                    <span className="font-medium text-foreground">{check.label}</span>
                    <span className="ml-1.5 text-muted-foreground">（{COMPUTER_USE_PERMISSION_STATE_LABELS[check.state] ?? check.state}）</span>
                    <div className="text-muted-foreground">{check.guidance}</div>
                  </li>
                ))}
              </ul>
              <p className="text-xs text-muted-foreground">{permissions.summary}</p>
            </div>
          )}

          <SettingsInput
            label="每轮操作上限"
            description={`一次会话最多允许 Agent 执行多少个副作用动作（点击、拖拽、滚动、输入、按键、聚焦窗口）；截图、列窗口、读经验不计入。范围 ${COMPUTER_USE_MAX_ACTIONS_RANGE.min}-${COMPUTER_USE_MAX_ACTIONS_RANGE.max}，默认 ${COMPUTER_USE_DEFAULT_MAX_ACTIONS}。`}
            value={maxActionsInput}
            onChange={setMaxActionsInput}
            onBlur={handleMaxActionsCommit}
            type="number"
            error={maxActionsError}
            disabled={!computerUseSettings.enabled}
          />

          <SettingsInput
            label="动作间隔（毫秒）"
            description={`两个副作用动作之间强制插入的等待时间，给界面响应和肉眼核对留出余量。范围 ${COMPUTER_USE_ACTION_INTERVAL_RANGE.min}-${COMPUTER_USE_ACTION_INTERVAL_RANGE.max}，默认 ${COMPUTER_USE_DEFAULT_ACTION_INTERVAL_MS}。`}
            value={intervalInput}
            onChange={setIntervalInput}
            onBlur={handleIntervalCommit}
            type="number"
            error={intervalError}
            disabled={!computerUseSettings.enabled}
          />

          <SettingsRow
            label="本轮执行情况"
            description={computerUseStatus
              ? `已执行 ${computerUseStatus.usedActions}/${computerUseStatus.maxActions} 个副作用动作${computerUseStatus.stopped ? `，已由${stopSourceLabel || '用户'}停止` : ''}`
              : '正在读取运行态…'}
          >
            {computerUseStatus?.stopped ? (
              <Button type="button" variant="outline" size="sm" onClick={() => { void handleReset() }}>
                复位
              </Button>
            ) : (
              <span className="text-xs text-muted-foreground">{computerUseStatus?.inUse ? '正在使用' : '空闲'}</span>
            )}
          </SettingsRow>

          <SettingsRow
            label="操作经验"
            description={`Agent 会把可复用的桌面操作流程沉淀成经验（当前 ${experienceCount} 条），下次可用 recall_experience 按名称直接召回。`}
          >
            <div className="flex items-center gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => { void handleRevealDataDir() }}>
                <FolderOpen className="size-3.5" aria-hidden="true" />
                打开目录
              </Button>
              <Button type="button" variant="outline" size="sm" disabled={experienceCount === 0} onClick={() => { setClearDialogOpen(true) }}>
                <Trash2 className="size-3.5" aria-hidden="true" />
                清空
              </Button>
            </div>
          </SettingsRow>

          <div className="px-4 py-3 text-xs leading-5 text-muted-foreground">
            <p className="font-medium text-foreground">使用说明与风险提示</p>
            <ul className="mt-1 list-disc space-y-1 pl-4">
              <li>Computer Use 只操作 Proma 之外的桌面应用；要操作 Proma 自己的界面请改用「Proma 自操作」。</li>
              <li>建议先让 Agent 截图或列出窗口确认目标，再小步操作、逐步核对结果。</li>
              <li>每个副作用动作都会写入本机审计日志：只记录时间、动作、坐标、目标窗口与文本长度/指纹，不记录你输入的明文内容。</li>
              <li>不要让它输入密码、验证码、支付信息等敏感内容。</li>
              <li>急停（悬浮窗/托盘/Agent 任一入口）之后，需要在这里点「复位」或重新启用该功能，Agent 才能继续操作。</li>
            </ul>
          </div>

          {hint && (
            <div className="px-4 pb-3 text-xs text-muted-foreground" role="status">
              {hint}
            </div>
          )}
        </SettingsCard>

        <AlertDialog open={clearDialogOpen} onOpenChange={setClearDialogOpen}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>清空 Computer Use 经验？</AlertDialogTitle>
              <AlertDialogDescription>
                将删除全部 {experienceCount} 条已沉淀的操作经验，此操作不可撤销。审计日志不会被删除。
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>取消</AlertDialogCancel>
              <AlertDialogAction onClick={() => { void handleClearExperiences() }}>确认清空</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </SettingsSection>
    </div>
  )
}

