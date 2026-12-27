import { join } from 'node:path'
import { BrowserWindow } from 'electron'
import type {
  Channel,
  ChannelPlanQuotaResult,
  PlanQuotaSnapshot,
  PlanQuotaSource,
  PlanQuotaSourceWindow,
  ProviderType,
} from '@proma/shared'
import { PLAN_QUOTA_IPC_CHANNELS } from '@proma/shared'
import { getConfigDir } from './config-paths'
import { readJsonFileSafe, writeJsonFileAtomic } from './safe-file'
import { getChannelPlanQuota, listChannels } from './channel-manager'

/**
 * 订阅额度全量快照 store（对齐官方 0.25.62 `src/main/lib/plan-quota-store.ts`）。
 *
 * 官方在主进程维护一个跨窗口共享的额度快照：初始化和渠道增删改时后台去抖刷新，
 * 每次刷新把 `sources`（官方计费来源 + 各供应商渠道）合并、持久化到本地缓存文件，
 * 并通过 `plan-quota:changed` 主动推送全量快照给所有窗口，让多窗口自然收敛。
 *
 * 本地去登录构建没有云鉴权，官方计费来源（`proma-official`）自然缺省；其余供应商
 * 渠道用本地渠道 API（`getChannelPlanQuota`）等价填充，形状与推送语义完全对齐官方。
 */

const SNAPSHOT_VERSION = 1
/** 两次刷新之间的最小间隔，避免渠道增删抖动打爆供应商额度接口。 */
const MIN_REFRESH_GAP_MS = 10_000
/** 用量事件后的去抖延迟：合并一段连续对话产生的多次用量通知。 */
const USAGE_DEBOUNCE_MS = 4_000
/** 两次「用量触发」刷新的最小间隔。 */
const USAGE_MIN_GAP_MS = 20_000

const SUPPORTED_PLAN_QUOTA_PROVIDERS = new Set<ProviderType>([
  'deepseek',
  'kimi-coding',
  'minimax',
  'zhipu',
  'zhipu-coding',
  'zhipu-coding-team',
  'openai-codex',
  'github-copilot',
])

let initialized = false
let snapshot: PlanQuotaSnapshot = { sources: [], updatedAt: 0, refreshing: false }
let usageTimer: NodeJS.Timeout | null = null
let inflightRefresh: Promise<void> | null = null
let lastRefreshStartedAt = 0
let lastUsageRefreshAt = 0
let lastBroadcastJson = ''

function snapshotPath(): string {
  return join(getConfigDir(), 'plan-quota-cache.json')
}

function supportsPlanQuotaChannel(channel: Channel | undefined): boolean {
  if (!channel) return false
  if (SUPPORTED_PLAN_QUOTA_PROVIDERS.has(channel.provider)) return true
  return channel.baseUrl.includes('api.kimi.com/coding')
}

function toWindows(quota: ChannelPlanQuotaResult): PlanQuotaSourceWindow[] {
  return quota.windows.map((window) => ({
    type: window.type,
    label: window.label,
    remainingPercent: window.remainingPercent,
    ...(window.remainingLabel === undefined ? {} : { remainingLabel: window.remainingLabel }),
    ...(window.showProgress === undefined ? {} : { showProgress: window.showProgress }),
    // 供应商窗口都是周期重置，没有到期语义；只有官方计费额度包才标 expiry。
    ...(window.resetAt === undefined ? {} : { resetAt: window.resetAt, resetKind: 'reset' as const }),
  }))
}

function toSource(channel: Channel, quota: ChannelPlanQuotaResult): PlanQuotaSource {
  return {
    channelId: channel.id,
    channelName: channel.name,
    provider: channel.provider,
    ...(quota.planName ? { planName: quota.planName } : {}),
    windows: toWindows(quota),
    updatedAt: quota.updatedAt,
  }
}

/** 本轮失败但有上一轮成功数据：保留旧额度并标 stale。 */
function withStale(previous: PlanQuotaSource | undefined, message: string): PlanQuotaSource | null {
  if (!previous || previous.windows.length === 0) return null
  return { ...previous, stale: true, unavailable: false, message }
}

/** 本轮失败且无历史数据：保留渠道条目但标记 unavailable，渲染端据此展示"额度不可用"。 */
function unavailableSource(channel: Channel, previous: PlanQuotaSource | undefined, message: string): PlanQuotaSource {
  return {
    channelId: channel.id,
    channelName: channel.name,
    provider: channel.provider,
    ...(previous?.planName ? { planName: previous.planName } : {}),
    ...(previous?.planTier ? { planTier: previous.planTier } : {}),
    windows: [],
    updatedAt: previous?.updatedAt ?? Date.now(),
    unavailable: true,
    message,
  }
}

function readPersistedSnapshot(): PlanQuotaSnapshot | null {
  const stored = readJsonFileSafe<{ version: number; snapshot: PlanQuotaSnapshot }>(snapshotPath())
  if (!stored || stored.version !== SNAPSHOT_VERSION) return null
  const cached = stored.snapshot
  if (!cached || !Array.isArray(cached.sources)) return null
  return { sources: cached.sources, updatedAt: cached.updatedAt ?? 0, refreshing: false }
}

function persistSnapshot(): void {
  try {
    writeJsonFileAtomic(snapshotPath(), { version: SNAPSHOT_VERSION, snapshot })
  } catch (error) {
    console.warn('[PlanQuota] 写入额度缓存失败:', error)
  }
}

function publish(): void {
  const json = JSON.stringify(snapshot)
  if (json === lastBroadcastJson) return
  lastBroadcastJson = json
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue
    win.webContents.send(PLAN_QUOTA_IPC_CHANNELS.CHANGED, snapshot)
  }
}

export function getPlanQuotaSnapshot(): PlanQuotaSnapshot {
  return snapshot
}

async function performRefresh(trigger: 'initial' | 'manual' | 'usage' | 'channel-change'): Promise<void> {
  const startedAt = Date.now()
  lastRefreshStartedAt = startedAt
  const previousById = new Map(snapshot.sources.map((source) => [source.channelId, source]))
  const channels = listChannels().filter((channel) => channel.enabled && supportsPlanQuotaChannel(channel))
  if (!snapshot.refreshing) {
    snapshot = { ...snapshot, refreshing: true }
    publish()
  }
  const channelResults = await Promise.all(channels.map(async (channel): Promise<PlanQuotaSource | null> => {
    const previous = previousById.get(channel.id)
    try {
      const quota = await getChannelPlanQuota(channel.id)
      if (quota.supported && quota.windows.length > 0) return toSource(channel, quota)
      return withStale(previous, quota.message ?? '额度查询失败')
        ?? unavailableSource(channel, previous, quota.message ?? '额度查询失败')
    } catch (error) {
      const message = error instanceof Error ? error.message : '额度查询失败'
      return withStale(previous, message) ?? unavailableSource(channel, previous, message)
    }
  }))
  const sources: PlanQuotaSource[] = []
  for (const source of channelResults) {
    if (source) sources.push(source)
  }
  snapshot = { sources, updatedAt: Date.now(), refreshing: false }
  persistSnapshot()
  publish()
  if (trigger !== 'initial') {
    console.info(`[PlanQuota] 已刷新 ${sources.length} 个额度来源（${trigger}）`)
  }
}

export async function refreshPlanQuotas(
  trigger: 'initial' | 'manual' | 'usage' | 'channel-change' = 'manual',
  options: { force?: boolean } = {},
): Promise<void> {
  if (inflightRefresh) return inflightRefresh
  if (!options.force && lastRefreshStartedAt > 0 && Date.now() - lastRefreshStartedAt < MIN_REFRESH_GAP_MS) {
    return
  }
  inflightRefresh = performRefresh(trigger)
    .catch((error) => {
      console.warn('[PlanQuota] 刷新额度失败:', error)
    })
    .finally(() => {
      inflightRefresh = null
      if (snapshot.refreshing) {
        snapshot = { ...snapshot, refreshing: false }
        publish()
      }
    })
  return inflightRefresh
}

/** 每次对话产出最终助手回复后调用：去抖后台刷新，让额度圆环跟上实时用量。 */
export function notePlanQuotaUsage(): void {
  if (!initialized) return
  if (Date.now() - lastUsageRefreshAt < USAGE_MIN_GAP_MS) return
  if (usageTimer) clearTimeout(usageTimer)
  usageTimer = setTimeout(() => {
    usageTimer = null
    lastUsageRefreshAt = Date.now()
    void refreshPlanQuotas('usage', { force: true })
  }, USAGE_DEBOUNCE_MS)
}

/** 渠道增删改后调用：额度来源集合变化，强制全量刷新并广播。 */
export function notePlanQuotaChannelsChanged(): void {
  if (!initialized) return
  void refreshPlanQuotas('channel-change', { force: true })
}

export function initPlanQuotaStore(): void {
  if (initialized) return
  initialized = true
  const persisted = readPersistedSnapshot()
  if (persisted) {
    snapshot = persisted
    lastBroadcastJson = ''
    console.info(`[PlanQuota] 已载入 ${persisted.sources.length} 个额度来源的本地缓存`)
  }
  publish()
  void refreshPlanQuotas('initial', { force: true })
}

export function disposePlanQuotaStore(): void {
  initialized = false
  if (usageTimer) clearTimeout(usageTimer)
  usageTimer = null
  inflightRefresh = null
  lastBroadcastJson = ''
}
