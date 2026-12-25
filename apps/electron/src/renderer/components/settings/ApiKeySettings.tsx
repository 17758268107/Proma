/**
 * ApiKeySettings - 「开放 API」设置页
 *
 * 开源版的本地等价物：一个只监听 127.0.0.1 的协议兼容网关 + 本地密钥管理。
 * - 服务开关 / 端口 / 监听状态
 * - 快速接入示例（4 个端点 + curl）
 * - 本地密钥列表与新建（明文只创建时展示一次）
 *
 * 主进程能力全部通过 `openApi:*` IPC 暴露；返回体不含哈希与明文（除创建时的一次性明文）。
 */

import * as React from 'react'
import { toast } from 'sonner'
import { AlertTriangle, Copy, KeyRound, Loader2, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react'
import type { Channel } from '@proma/shared'
import type { CreateLocalApiKeyInput, LocalApiKeyView, OpenApiServerStatus } from '@/types/open-api'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { copyTextToClipboard } from '@/lib/clipboard'
import {
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsToggle,
} from './primitives'

/** 默认端口，与主进程 OPEN_API_DEFAULT_PORT 一致。 */
const DEFAULT_PORT = 3927
/** 默认每分钟限流，与主进程一致。 */
const DEFAULT_RATE_LIMIT = 60

/** 新建表单的初始值。 */
interface KeyFormState {
  name: string
  requestLimit: string
  allowedChannelId: string
}

const EMPTY_FORM: KeyFormState = { name: '', requestLimit: '', allowedChannelId: '' }

/** 格式化时间戳；无值时给占位符。 */
function formatTime(timestamp?: number): string {
  if (!timestamp) return '—'
  return new Date(timestamp).toLocaleString()
}

/** 用量进度条：无额度时只展示绝对值。 */
function UsageBar(props: { used: number; limit?: number; usageReported: boolean; label: string }): React.ReactElement {
  const { used, limit, usageReported, label } = props
  const ratio = limit && limit > 0 ? Math.min(1, used / limit) : null
  return (
    <div className="min-w-0">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="mt-1 flex items-center gap-2">
        <span className="text-xs tabular-nums">{used.toLocaleString()}</span>
        {limit ? <span className="text-xs text-muted-foreground">/ {limit.toLocaleString()}</span> : null}
        {!usageReported && label === 'Token 用量' ? (
          <span className="text-xs text-amber-600 dark:text-amber-500">上游未返回用量</span>
        ) : null}
      </div>
      {ratio !== null ? (
        <div className="mt-1 h-1 w-28 overflow-hidden rounded-full bg-muted">
          <div
            className={ratio >= 0.9 ? 'h-full bg-destructive' : 'h-full bg-primary/60'}
            style={{ width: `${Math.round(ratio * 100)}%` }}
          />
        </div>
      ) : null}
    </div>
  )
}

/** 复制按钮：复用剪贴板工具，成功后短暂切换图标。 */
function InlineCopyButton({ content, title = '复制' }: { content: string; title?: string }): React.ReactElement {
  const [copied, setCopied] = React.useState(false)
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className="size-7"
      title={title}
      onClick={async () => {
        try {
          await copyTextToClipboard(content)
          setCopied(true)
          setTimeout(() => setCopied(false), 1600)
        } catch (error) {
          console.error('[开放API] 复制失败:', error)
          toast.error('复制失败')
        }
      }}
    >
      {copied ? <ShieldCheck className="size-3.5 text-emerald-600" /> : <Copy className="size-3.5" />}
    </Button>
  )
}

/** 「开放 API」设置页。 */
export function ApiKeySettings(): React.ReactElement {
  const [status, setStatus] = React.useState<OpenApiServerStatus | null>(null)
  const [keys, setKeys] = React.useState<LocalApiKeyView[]>([])
  const [channels, setChannels] = React.useState<Channel[]>([])
  const [busy, setBusy] = React.useState(false)
  const [portDraft, setPortDraft] = React.useState(String(DEFAULT_PORT))
  const [form, setForm] = React.useState<KeyFormState>(EMPTY_FORM)
  const [creating, setCreating] = React.useState(false)
  const [createdPlaintext, setCreatedPlaintext] = React.useState<string | null>(null)
  const [pendingDelete, setPendingDelete] = React.useState<LocalApiKeyView | null>(null)
  const [deleting, setDeleting] = React.useState(false)

  const refresh = React.useCallback(async () => {
    try {
      const [nextStatus, nextKeys, nextChannels] = await Promise.all([
        window.electronAPI.getOpenApiStatus(),
        window.electronAPI.listOpenApiKeys(),
        window.electronAPI.listChannels(),
      ])
      setStatus(nextStatus)
      setPortDraft(String(nextStatus.port))
      setKeys(nextKeys)
      setChannels(nextChannels)
    } catch (error) {
      console.error('[开放API] 读取状态失败:', error)
      toast.error('读取开放 API 状态失败')
    }
  }, [])

  React.useEffect(() => {
    void refresh()
  }, [refresh])

  const portChangedWhileListening = Boolean(status?.listening && Number(portDraft) !== status.port)

  const applySettings = async (updates: { openApiEnabled?: boolean; openApiPort?: number }): Promise<void> => {
    setBusy(true)
    try {
      await window.electronAPI.updateSettings(updates)
      // 开关与端口都要让主进程真正同步监听状态；关闭时 startOpenApiServer 不会被调用。
      const next = await window.electronAPI.getOpenApiStatus()
      setStatus(next)
    } catch (error) {
      console.error('[开放API] 保存设置失败:', error)
      toast.error('保存开放 API 设置失败')
    } finally {
      setBusy(false)
    }
  }

  const handleToggleEnabled = async (enabled: boolean): Promise<void> => {
    setBusy(true)
    try {
      // 先落盘开关，再让主进程按开/关做幂等启停。
      await window.electronAPI.updateSettings({ openApiEnabled: enabled })
      const next = await window.electronAPI.setOpenApiEnabled(enabled)
      setStatus(next)
      if (enabled && !next.listening) toast.error(next.error ?? '开放 API 启动失败')
    } catch (error) {
      console.error('[开放API] 切换开关失败:', error)
      toast.error('切换开放 API 失败')
    } finally {
      setBusy(false)
    }
  }

  const handleRestartOnPort = async (): Promise<void> => {
    const port = Number(portDraft)
    if (!Number.isFinite(port) || port < 1 || port > 65535) {
      toast.error('端口需要是 1-65535 的整数')
      return
    }
    setBusy(true)
    try {
      await window.electronAPI.updateSettings({ openApiPort: port })
      const next = await window.electronAPI.restartOpenApiOnPort(port)
      setStatus(next)
      if (next.listening) toast.success(`开放 API 已在 127.0.0.1:${next.port} 重新监听`)
      else toast.error(next.error ?? '开放 API 未能监听新端口')
    } catch (error) {
      console.error('[开放API] 重启服务失败:', error)
      toast.error(error instanceof Error ? error.message : '重启开放 API 失败')
    } finally {
      setBusy(false)
    }
  }

  const handleCreateKey = async (): Promise<void> => {
    const name = form.name.trim()
    if (!name) {
      toast.error('请先给密钥起个名字')
      return
    }
    const requestLimit = form.requestLimit.trim() ? Number(form.requestLimit) : undefined
    if (requestLimit !== undefined && (!Number.isFinite(requestLimit) || requestLimit < 1)) {
      toast.error('请求限额需要是正整数')
      return
    }
    const input: CreateLocalApiKeyInput = {
      name,
      ...(requestLimit ? { requestLimit: Math.floor(requestLimit) } : {}),
      ...(form.allowedChannelId ? { allowedChannelId: form.allowedChannelId } : {}),
    }
    setCreating(true)
    try {
      const created = await window.electronAPI.createOpenApiKey(input)
      setKeys((previous) => [created.view, ...previous])
      setCreatedPlaintext(created.plaintext)
      setForm(EMPTY_FORM)
      toast.success('密钥已创建，明文只显示这一次')
    } catch (error) {
      console.error('[开放API] 创建密钥失败:', error)
      toast.error(error instanceof Error ? error.message : '创建密钥失败')
    } finally {
      setCreating(false)
    }
  }

  const handleToggleKey = async (id: string, enabled: boolean): Promise<void> => {
    try {
      setKeys(await window.electronAPI.setOpenApiKeyEnabled(id, enabled))
    } catch (error) {
      console.error('[开放API] 更新密钥状态失败:', error)
      toast.error('更新密钥状态失败')
    }
  }

  const handleDeleteKey = async (): Promise<void> => {
    if (!pendingDelete) return
    setDeleting(true)
    try {
      setKeys(await window.electronAPI.deleteOpenApiKey(pendingDelete.id))
      setPendingDelete(null)
      toast.success('密钥已删除')
    } catch (error) {
      console.error('[开放API] 删除密钥失败:', error)
      toast.error('删除密钥失败')
    } finally {
      setDeleting(false)
    }
  }

  const baseUrl = status?.baseUrl ?? `http://127.0.0.1:${DEFAULT_PORT}/v1`
  const channelOptions = [
    { value: '', label: '不限渠道' },
    ...channels.map((channel) => ({ value: channel.id, label: `${channel.name}（${channel.id}）` })),
  ]

  const quickStart: Array<{ title: string; detail: string; command: string }> = [
    {
      title: 'GET /v1/models',
      detail: '列出本机启用渠道里启用的模型，id 形如 渠道ID/模型ID，也同时提供裸模型名。',
      command: `curl -s ${baseUrl}/models -H "Authorization: Bearer <你的密钥>"`,
    },
    {
      title: 'POST /v1/chat/completions',
      detail: 'OpenAI Chat Completions。stream:true 且渠道协议一致时按字节原样透传上游 SSE；渠道协议不一致（如 Anthropic 渠道）时只支持非流式，带 stream:true 会返回 400。',
      command: `curl -s ${baseUrl}/chat/completions -H "Authorization: Bearer <你的密钥>" -H "Content-Type: application/json" -d '{"model":"<渠道ID/模型ID>","messages":[{"role":"user","content":"你好"}],"stream":true}'`,
    },
    {
      title: 'POST /v1/responses',
      detail: 'OpenAI Responses。input 支持字符串或 item 数组；跨协议时仅支持非流式。',
      command: `curl -s ${baseUrl}/responses -H "Authorization: Bearer <你的密钥>" -H "Content-Type: application/json" -d '{"model":"<渠道ID/模型ID>","input":"你好"}'`,
    },
    {
      title: 'POST /v1/messages',
      detail: 'Anthropic Messages，鉴权用 X-Api-Key（也接受 Authorization: Bearer）。',
      command: `curl -s ${baseUrl}/messages -H "x-api-key: <你的密钥>" -H "anthropic-version: 2023-06-01" -H "Content-Type: application/json" -d '{"model":"<渠道ID/模型ID>","max_tokens":256,"messages":[{"role":"user","content":"你好"}]}'`,
    },
  ]

  return (
    <div className="space-y-8">
      <div className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-xs text-amber-700 dark:text-amber-400">
        <AlertTriangle className="mt-0.5 size-4 shrink-0" />
        <span>
          开放 API 会把本机已配置的渠道暴露给本机上任意能访问 127.0.0.1 的进程，并按密钥真实消耗上游额度。
          服务仅监听本机 127.0.0.1 且默认关闭；请在不需要时立即关掉开关或删除密钥。
        </span>
      </div>

      <SettingsSection title="本地兼容网关" description="只监听 127.0.0.1 的 OpenAI / Anthropic 协议兼容网关，转发到你已配置的渠道。">
        <SettingsCard>
          <SettingsToggle
            label="开启开放 API"
            description="默认关闭。只有显式打开才会监听端口，关闭时会立即停止监听。"
            checked={Boolean(status?.enabled)}
            disabled={busy}
            onCheckedChange={(checked) => void handleToggleEnabled(checked)}
          />
          <SettingsRow
            label="监听状态"
            icon={<KeyRound className="size-4 text-violet-500" />}
            description={status
              ? status.listening
                ? `正在监听 ${status.baseUrl}（每分钟 ${status.rateLimitPerMinute} 次/密钥）`
                : `未监听。期望端口 ${status.port}。`
              : '读取中…'}
          >
            <span
              className={
                status?.listening
                  ? 'rounded-full bg-emerald-500/15 px-2 py-0.5 text-xs text-emerald-600'
                  : 'rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground'
              }
            >
              {status?.listening ? '监听中' : '已停止'}
            </span>
          </SettingsRow>
          {status?.error ? (
            <div className="px-4 pb-3 text-xs text-destructive">
              {status.error}
              <Button type="button" variant="outline" size="sm" className="ml-2" disabled={busy} onClick={() => void handleRestartOnPort()}>
                <RefreshCw className="mr-1 size-3.5" />
                立即重启服务
              </Button>
            </div>
          ) : null}
          <SettingsInput
            label="监听端口"
            description="仅绑定 127.0.0.1。改端口后需要重启服务才会生效。"
            type="number"
            value={portDraft}
            onChange={setPortDraft}
            onBlur={() => {
              const port = Number(portDraft)
              if (Number.isFinite(port) && port >= 1 && port <= 65535 && port !== status?.port) {
                void applySettings({ openApiPort: Math.floor(port) })
              }
            }}
          />
          {portChangedWhileListening ? (
            <div className="flex items-center justify-between gap-3 border-t px-4 py-3">
              <span className="text-xs text-muted-foreground">端口已改动，当前仍在旧端口监听。</span>
              <Button type="button" size="sm" disabled={busy} onClick={() => void handleRestartOnPort()}>
                {busy ? <Loader2 className="mr-1 size-3.5 animate-spin" /> : null}
                立即重启服务
              </Button>
            </div>
          ) : null}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="快速接入" description="把 baseUrl 与密钥填进任意 OpenAI / Anthropic 兼容客户端。">
        <SettingsCard>
          {quickStart.map((item) => (
            <div key={item.title} className="border-b px-4 py-3 last:border-b-0">
              <div className="flex items-center justify-between gap-2">
                <code className="text-xs font-semibold">{item.title}</code>
                <InlineCopyButton content={item.command} title="复制示例命令" />
              </div>
              <p className="mt-1 text-xs text-muted-foreground">{item.detail}</p>
              <pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-all rounded-md bg-muted px-3 py-2 text-[11px] leading-relaxed">
                {item.command}
              </pre>
            </div>
          ))}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="本地密钥" description="密钥只在创建时显示一次；磁盘上只保存 sha256 哈希。">
        {createdPlaintext ? (
          <div className="mb-3 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-4 py-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-emerald-700 dark:text-emerald-400">
                新密钥明文（只会显示这一次，请立即复制保存）
              </span>
              <InlineCopyButton content={createdPlaintext} title="复制密钥" />
            </div>
            <code className="mt-1 block break-all font-mono text-xs">{createdPlaintext}</code>
            <div className="mt-2 flex items-center justify-end gap-2">
              <Button type="button" variant="ghost" size="sm" onClick={() => setCreatedPlaintext(null)}>
                我已复制一次
              </Button>
            </div>
          </div>
        ) : null}

        <SettingsCard>
          <SettingsInput
            label="密钥名称"
            description="仅本机可见，用来区分不同客户端。"
            value={form.name}
            onChange={(value) => setForm((previous) => ({ ...previous, name: value }))}
            placeholder="例如：本机脚本"
          />
          <SettingsInput
            label="请求限额（可选）"
            description="累计请求数上限，留空表示不限。达到上限后该密钥返回 429。"
            type="number"
            value={form.requestLimit}
            onChange={(value) => setForm((previous) => ({ ...previous, requestLimit: value }))}
            placeholder="留空不限"
          />
          <SettingsSelect
            label="限定渠道（可选）"
            description="只允许该密钥访问某个渠道；留空表示所有启用渠道。"
            value={form.allowedChannelId}
            onValueChange={(value) => setForm((previous) => ({ ...previous, allowedChannelId: value === '__none__' ? '' : value }))}
            options={channelOptions.map((option) => ({ ...option, value: option.value || '__none__' }))}
            placeholder="不限渠道"
          />
          <div className="flex items-center justify-end border-t px-4 py-3">
            <Button type="button" size="sm" disabled={creating} onClick={() => void handleCreateKey()}>
              {creating ? <Loader2 className="mr-1 size-3.5 animate-spin" /> : <KeyRound className="mr-1 size-3.5" />}
              新建密钥
            </Button>
          </div>
        </SettingsCard>

        <div className="mt-3">
          {keys.length === 0 ? (
            <p className="px-1 text-xs text-muted-foreground">还没有本地密钥。新建一个后填进上面的示例命令即可。</p>
          ) : (
            <SettingsCard>
              {keys.map((item) => (
                <div key={item.id} className="flex flex-wrap items-center gap-3 border-b px-4 py-3 last:border-b-0">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium">{item.name}</span>
                      {!item.enabled ? (
                        <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                          {item.revokedAt ? '已注销' : '已停用'}
                        </span>
                      ) : null}
                    </div>
                    <code className="mt-0.5 block break-all font-mono text-[11px] text-muted-foreground">{item.masked}</code>
                    <div className="mt-1 text-[11px] text-muted-foreground">
                      创建于 {formatTime(item.createdAt)} · 最后使用 {formatTime(item.lastUsedAt)}
                      {item.lastUsedModel ? ` · ${item.lastUsedModel}` : ''}
                      {item.allowedChannelId ? ` · 限定渠道 ${item.allowedChannelId}` : ''}
                    </div>
                  </div>
                  <div className="flex items-center gap-4">
                    <UsageBar used={item.usedRequests} limit={item.requestLimit} usageReported label="请求用量" />
                    <UsageBar used={item.usedTokens} limit={item.tokenLimit} usageReported={item.usageReported} label="Token 用量" />
                    <Switch
                      checked={item.enabled}
                      disabled={Boolean(item.revokedAt)}
                      onCheckedChange={(checked) => void handleToggleKey(item.id, checked)}
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-7 text-destructive"
                      title="删除密钥"
                      onClick={() => setPendingDelete(item)}
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                </div>
              ))}
            </SettingsCard>
          )}
        </div>
      </SettingsSection>

      <ConfirmDialog
        open={Boolean(pendingDelete)}
        onOpenChange={(open) => { if (!open) setPendingDelete(null) }}
        title={`删除密钥「${pendingDelete?.name ?? ''}」？`}
        description="删除后正在使用该密钥的客户端会立刻收到 401。此操作不可撤销。"
        confirmLabel="删除"
        loading={deleting}
        onConfirm={() => void handleDeleteKey()}
      />
    </div>
  )
}
