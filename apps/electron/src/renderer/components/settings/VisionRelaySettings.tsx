import * as React from 'react'
import { useAtomValue } from 'jotai'
import { toast } from 'sonner'
import { Eye, Globe, Images, ShieldCheck } from 'lucide-react'
import type {
  ImageGenSettings,
  VisionRelaySettings as VisionRelaySettingsValue,
  WebSearchProvider,
} from '@/types/settings'
import {
  IMAGE_GEN_SIZE_OPTIONS,
  WEB_SEARCH_PROVIDER_KEY_TARGETS,
  WEB_SEARCH_PROVIDERS,
} from '@/types/settings'
import { ModelSelector } from '@/components/chat/ModelSelector'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { agentWorkspacesAtom, currentAgentWorkspaceIdAtom } from '@/atoms/agent-atoms'
import { MCP_INTEGRATION_CATALOG, type CatalogCredentialIntegration } from '@/components/agent-skills/integration-catalog'
import {
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSecretInput,
  SettingsSection,
  SettingsSegmentedControl,
  SettingsSelect,
} from './primitives'

const DEFAULT_SETTINGS: VisionRelaySettingsValue = { enabled: false }

/** 为无视觉输入能力的 Agent 选择独立的视觉模型路由。 */
export function VisionRelaySettings(): React.ReactElement {
  const [settings, setSettings] = React.useState<VisionRelaySettingsValue>(DEFAULT_SETTINGS)
  const [saving, setSaving] = React.useState(false)

  React.useEffect(() => {
    window.electronAPI.getSettings()
      .then((appSettings) => setSettings(appSettings.visionRelay ?? DEFAULT_SETTINGS))
      .catch(console.error)
  }, [])

  const save = async (next: VisionRelaySettingsValue): Promise<void> => {
    const previous = settings
    setSettings(next)
    setSaving(true)
    try {
      await window.electronAPI.updateSettings({ visionRelay: next })
    } catch (error) {
      console.error('[视觉助手设置] 保存失败:', error)
      setSettings(previous)
    } finally {
      setSaving(false)
    }
  }

  const selectedModel = settings.channelId && settings.modelId
    ? { channelId: settings.channelId, modelId: settings.modelId }
    : null
  const configured = Boolean(selectedModel)

  return (
    <div className="space-y-8">
      <SettingsSection
        title="视觉助手"
        description="为不支持原生视觉的 Agent（当前为 DeepSeek V4 Pro）接入独立视觉模型。图片不会发送给当前 DeepSeek 渠道。"
      >
        <SettingsCard>
          <SettingsRow
            label="启用视觉助手"
            icon={<Eye className="size-4 text-violet-500" />}
            description={configured
              ? 'Agent 在需要理解已授权图片时，会请求使用下方选择的视觉模型。'
              : '先选择一个支持图片输入的已配置模型。'}
          >
            <Switch
              checked={settings.enabled}
              disabled={saving || !configured}
              onCheckedChange={(enabled) => void save({ ...settings, enabled })}
            />
          </SettingsRow>
          <SettingsRow
            label="视觉模型"
            description="选择已有渠道中的视觉模型。Proma 继续复用该渠道加密保存的 API Key。"
          >
            <ModelSelector
              externalSelectedModel={selectedModel}
              excludedProviders={['openai-codex', 'github-copilot', 'xai']}
              showChannelInTrigger
              onModelSelect={(model) => void save({
                enabled: settings.enabled,
                channelId: model.channelId,
                modelId: model.modelId,
              })}
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="隐私边界" description="视觉助手遵循最小外发原则。">
        <SettingsCard>
          <SettingsRow
            label="启用后自动使用视觉模型"
            icon={<ShieldCheck className="size-4 text-emerald-500" />}
            description="启用即授权 Agent 在需要时将当前会话或用户已附加目录中的 PNG、JPEG、GIF、WebP 图片，以及最多 1000 字符的视觉问题发送给所选模型；单张上限 10MB。视觉结果只会以文本 JSON 返回给 Agent。"
          />
        </SettingsCard>
      </SettingsSection>

      <WebSearchSection />
      <ImageGenSection />
    </div>
  )
}

/** 从「当前工作区」解析凭证归属的 workspaceSlug；没有工作区时落到 default。 */
function useCredentialWorkspaceSlug(): string {
  const workspaces = useAtomValue(agentWorkspacesAtom)
  const currentId = useAtomValue(currentAgentWorkspaceIdAtom)
  return workspaces.find((workspace) => workspace.id === currentId)?.slug || workspaces[0]?.slug || 'default'
}

function findCredentialIntegration(serverName: string): CatalogCredentialIntegration | undefined {
  return MCP_INTEGRATION_CATALOG.find(
    (integration): integration is CatalogCredentialIntegration => integration.kind === 'credential' && integration.serverName === serverName,
  )
}

/**
 * 内置联网检索：选择检索服务商，并复用「连接」目录的凭证入口保存 API Key。
 * Key 走 saveMcpApiKey（系统钥匙串），主进程读取时与 MCP 共用同一份凭证。
 */
function WebSearchSection(): React.ReactElement {
  const workspaceSlug = useCredentialWorkspaceSlug()
  const [provider, setProvider] = React.useState<WebSearchProvider>('auto')
  const [keyStatus, setKeyStatus] = React.useState<{ configured: boolean; masked: string | null }>({ configured: false, masked: null })
  const [draftKey, setDraftKey] = React.useState('')
  const [savingKey, setSavingKey] = React.useState(false)
  const [testing, setTesting] = React.useState(false)

  const refreshKeyStatus = React.useCallback((next: WebSearchProvider) => {
    window.electronAPI.getWebSearchKeyStatus(next, workspaceSlug)
      .then(setKeyStatus)
      .catch(() => setKeyStatus({ configured: false, masked: null }))
  }, [workspaceSlug])

  React.useEffect(() => {
    window.electronAPI.getSettings()
      .then((appSettings) => setProvider(appSettings.webSearchProvider ?? 'auto'))
      .catch(console.error)
  }, [])

  React.useEffect(() => { refreshKeyStatus(provider) }, [provider, refreshKeyStatus])

  const changeProvider = async (next: WebSearchProvider): Promise<void> => {
    setProvider(next)
    try {
      await window.electronAPI.updateSettings({ webSearchProvider: next })
    } catch (error) {
      toast.error('保存检索设置失败', { description: error instanceof Error ? error.message : String(error) })
    }
  }

  const saveKey = async (): Promise<void> => {
    if (provider === 'auto') return
    const target = WEB_SEARCH_PROVIDER_KEY_TARGETS[provider]
    const integration = findCredentialIntegration(target.serverName)
    const raw = draftKey.trim()
    if (!integration) {
      toast.error(`未找到 ${target.label} 的连接配置`)
      return
    }
    if (!raw) {
      toast.error('请先填写 API Key')
      return
    }
    setSavingKey(true)
    try {
      const valuePrefix = integration.credential.valuePrefix ?? ''
      // 用户可能直接复制了带前缀的完整头部值，先剥离再拼接，避免 "Bearer Bearer ..."。
      const bareValue = valuePrefix && raw.toLowerCase().startsWith(valuePrefix.trim().toLowerCase())
        ? raw.slice(valuePrefix.trim().length).trimStart()
        : raw
      await window.electronAPI.saveMcpApiKey({
        workspaceSlug,
        serverName: integration.serverName,
        serverUrl: integration.credential.credentialStorageUrl,
        headerName: integration.credential.headerName,
        ...(integration.credential.envName ? { envName: integration.credential.envName } : {}),
        ...(integration.entry.command
          ? { stdioBinding: { command: integration.entry.command, args: integration.entry.args ?? [] } }
          : {}),
        value: `${valuePrefix}${bareValue}`,
      })
      setDraftKey('')
      refreshKeyStatus(provider)
      toast.success(`${target.label} API Key 已保存`, { description: '与「连接」里的同名服务共用同一份加密凭证。' })
    } catch (error) {
      toast.error('保存 API Key 失败', { description: error instanceof Error ? error.message : String(error) })
    } finally {
      setSavingKey(false)
    }
  }

  const runTest = async (): Promise<void> => {
    setTesting(true)
    try {
      const result = await window.electronAPI.testWebSearchProvider(provider, workspaceSlug)
      if (result.ok) toast.success('检索测试通过', { description: result.message })
      else toast.error('检索测试失败', { description: result.message })
    } catch (error) {
      toast.error('检索测试失败', { description: error instanceof Error ? error.message : String(error) })
    } finally {
      setTesting(false)
    }
  }

  const activeTarget = provider === 'auto' ? undefined : WEB_SEARCH_PROVIDER_KEY_TARGETS[provider]

  return (
    <SettingsSection
      title="联网检索"
      description="Agent 的内置 web_search 工具默认抓取公开搜索引擎；配置 API Key 后可改走服务商检索接口，失败会自动回落到抓取路径。"
    >
      <SettingsCard>
        <SettingsSegmentedControl
          label="检索服务商"
          description="自动模式无需任何 Key。选择 Exa / Brave / Tavily 后，检索会调用对应服务商接口。"
          value={provider}
          options={WEB_SEARCH_PROVIDERS.map((id) => ({
            value: id,
            label: id === 'auto' ? '自动' : WEB_SEARCH_PROVIDER_KEY_TARGETS[id].label,
          }))}
          onValueChange={(value) => void changeProvider(value as WebSearchProvider)}
        />
        {activeTarget && (
          <>
            <SettingsSecretInput
              label={`${activeTarget.label} API Key`}
              value={draftKey}
              description={keyStatus.configured
                ? `已配置（${keyStatus.masked ?? '已保存'}）。与「连接」里的 ${activeTarget.label} 共用同一份钥匙串凭证。`
                : `未配置。填写后会加密保存到系统钥匙串，${activeTarget.label} 检索需要它才能生效。`}
              placeholder={activeTarget.label === 'Brave Search' ? 'BSA...' : '粘贴 API Key'}
              disabled={savingKey}
              onChange={setDraftKey}
            />
            <SettingsRow
              label="保存与测试"
              icon={<Globe className="size-4 text-sky-500" />}
              description="保存后立即生效，不需要重启应用。"
            >
              <div className="flex items-center gap-2">
                <Button size="sm" variant="secondary" disabled={savingKey} onClick={() => void saveKey()}>
                  {savingKey ? '保存中…' : '填入 Key'}
                </Button>
                <Button size="sm" variant="secondary" disabled={testing} onClick={() => void runTest()}>
                  {testing ? '测试中…' : '测试'}
                </Button>
              </div>
            </SettingsRow>
          </>
        )}
        {provider === 'auto' && (
          <SettingsRow label="自动模式" icon={<Globe className="size-4 text-sky-500" />} description="依次抓取 Bing 与 DuckDuckGo，无需任何 API Key。" />
        )}
      </SettingsCard>
    </SettingsSection>
  )
}

const DEFAULT_IMAGE_GEN: ImageGenSettings = { enabled: false }

/** BYOK 生图：OpenAI 兼容的 /images/generations 接口，Key 只保存在设置里。 */
function ImageGenSection(): React.ReactElement {
  const [settings, setSettings] = React.useState<ImageGenSettings>(DEFAULT_IMAGE_GEN)
  const [draft, setDraft] = React.useState({ baseUrl: '', model: '', apiKey: '' })
  const [saving, setSaving] = React.useState(false)
  const [testing, setTesting] = React.useState(false)

  React.useEffect(() => {
    window.electronAPI.getSettings()
      .then((appSettings) => {
        const loaded = appSettings.imageGen ?? DEFAULT_IMAGE_GEN
        setSettings(loaded)
        setDraft({ baseUrl: loaded.baseUrl ?? '', model: loaded.model ?? '', apiKey: loaded.apiKey ?? '' })
      })
      .catch(console.error)
  }, [])

  const save = async (updates: Partial<ImageGenSettings>): Promise<void> => {
    const next = { ...settings, ...updates }
    setSettings(next)
    setSaving(true)
    try {
      const appSettings = await window.electronAPI.updateSettings({ imageGen: next })
      setSettings(appSettings.imageGen ?? next)
    } catch (error) {
      toast.error('保存生图设置失败', { description: error instanceof Error ? error.message : String(error) })
    } finally {
      setSaving(false)
    }
  }

  /** 文本框失焦（或显式保存 Key）时落盘，避免每次按键都写设置文件。 */
  const commitDraft = async (field: 'baseUrl' | 'model' | 'apiKey'): Promise<void> => {
    const value = draft[field].trim()
    if (value === (settings[field] ?? '')) return
    await save({ [field]: value } as Partial<ImageGenSettings>)
  }

  const runTest = async (): Promise<void> => {
    setTesting(true)
    try {
      const result = await window.electronAPI.testImageGen({
        ...settings,
        baseUrl: draft.baseUrl.trim(),
        model: draft.model.trim(),
        apiKey: draft.apiKey.trim(),
      })
      if (result.ok) toast.success('生图测试通过', { description: result.message })
      else toast.error('生图测试失败', { description: result.message })
    } catch (error) {
      toast.error('生图测试失败', { description: error instanceof Error ? error.message : String(error) })
    } finally {
      setTesting(false)
    }
  }

  return (
    <SettingsSection
      title="生图"
      description="让 Agent 用你自己的渠道生成图片（含循环 GIF）。调用 OpenAI 兼容的 images/generations 接口，产物按原始字节落在当前会话目录。"
    >
      <SettingsCard>
        <SettingsRow
          label="启用生图工具"
          icon={<Images className="size-4 text-fuchsia-500" />}
          description="关闭时 Agent 调用生成图片会收到「未配置」提示，不会报错。"
        >
          <Switch
            checked={settings.enabled ?? false}
            disabled={saving}
            onCheckedChange={(enabled) => void save({ enabled })}
          />
        </SettingsRow>
        <SettingsInput
          label="接口地址"
          description="填渠道根地址即可，例如 https://api.openai.com/v1；留空使用官方默认地址。"
          value={draft.baseUrl}
          placeholder="https://api.openai.com/v1"
          disabled={saving}
          onChange={(value) => setDraft((prev) => ({ ...prev, baseUrl: value }))}
          onBlur={() => commitDraft('baseUrl')}
        />
        <SettingsInput
          label="模型"
          description="例如 gpt-image-1、dall-e-3，或渠道自有的生图模型名。"
          value={draft.model}
          placeholder="gpt-image-1"
          disabled={saving}
          onChange={(value) => setDraft((prev) => ({ ...prev, model: value }))}
          onBlur={() => commitDraft('model')}
        />
        <SettingsSelect
          label="尺寸"
          description="渠道不支持的尺寸会由接口返回错误，可先用下方测试验证。"
          value={settings.size ?? '1024x1024'}
          options={IMAGE_GEN_SIZE_OPTIONS.map((size) => ({ value: size, label: size }))}
          disabled={saving}
          onValueChange={(size) => void save({ size })}
        />
        <SettingsSecretInput
          label="API Key"
          description="仅用于生图请求，不会写入日志。"
          value={draft.apiKey}
          placeholder="sk-..."
          disabled={saving}
          onChange={(value) => setDraft((prev) => ({ ...prev, apiKey: value }))}
        />
        <SettingsRow
          label="连通性测试"
          description="用最小尺寸生成一张图片、落盘后立即删除，只验证渠道是否可用。"
        >
          <div className="flex items-center gap-2">
            <Button size="sm" variant="secondary" onClick={() => void commitDraft('apiKey')}>
              保存 Key
            </Button>
            <Button size="sm" variant="secondary" disabled={testing || !settings.enabled} onClick={() => void runTest()}>
              {testing ? '生成中…' : '测试'}
            </Button>
          </div>
        </SettingsRow>
      </SettingsCard>
    </SettingsSection>
  )
}
