import type { Channel, ChannelPlanQuotaResult, PlanQuotaSnapshot, PlanQuotaSource, ProviderType } from '@proma/shared'

const PLAN_QUOTA_PROVIDERS = new Set<ProviderType>([
  'deepseek',
  'kimi-coding',
  'minimax',
  'zhipu',
  'zhipu-coding',
  'zhipu-coding-team',
  'openai-codex',
  'github-copilot',
])

export function supportsChannelPlanQuota(channel: Pick<Channel, 'provider' | 'baseUrl'> | null | undefined): boolean {
  if (!channel) return false
  if (PLAN_QUOTA_PROVIDERS.has(channel.provider)) return true
  return channel.baseUrl.includes('api.kimi.com/coding')
}

/**
 * 订阅额度消费层（对齐官方全量快照模型）。
 *
 * 官方由独立 plan-quota-store 在主进程维护 `PlanQuotaSnapshot{sources,updatedAt,refreshing}`，
 * 每次刷新（初始化 / 渠道增删改 / 用量 / 手动 refresh）主动推送全量快照。渲染端不再按渠道
 * 各自打接口，而是缓存最新全量快照、按 channelId 取对应来源转成展示用 `ChannelPlanQuotaResult`。
 *
 * 快照尚未落地时（如主进程初始刷新中）会触发一次全量 `refresh` 并共享同一 in-flight 请求，
 * 避免多徽章各自触发刷新。渠道凭据更新后 `updatedAt` 抬高，早于该版本的旧来源会被刷新替换，
 * 避免同一 channelId 换号后闪现旧账号额度。
 */

const REFRESH_THROTTLE_MS = 15 * 1000

const EMPTY_SNAPSHOT: PlanQuotaSnapshot = { sources: [], updatedAt: 0, refreshing: false }

let latestSnapshot: PlanQuotaSnapshot | null = null
let priming: Promise<PlanQuotaSnapshot> | null = null
let inflightRefresh: Promise<PlanQuotaSnapshot | null> | null = null
const lastManualRefreshAt = new Map<string, number>()
const invalidateListeners = new Set<(channelId?: string) => void>()
let changeSubscribed = false

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)))
}

/** 快照来源 → 展示用结果；不可用来源转成 supported:false 并透传 message。 */
function sourceToResult(source: PlanQuotaSource): ChannelPlanQuotaResult {
  if (source.unavailable) {
    return {
      supported: false,
      provider: source.provider,
      windows: [],
      updatedAt: source.updatedAt,
      message: source.message,
    }
  }
  return {
    supported: true,
    provider: source.provider,
    ...(source.planName ? { planName: source.planName } : {}),
    updatedAt: source.updatedAt,
    windows: source.windows.map((window) => ({
      type: window.type,
      label: window.label,
      remainingPercent: window.remainingPercent,
      usedPercent: clampPercent(100 - window.remainingPercent),
      ...(window.remainingLabel !== undefined ? { remainingLabel: window.remainingLabel } : {}),
      ...(window.showProgress !== undefined ? { showProgress: window.showProgress } : {}),
      ...(window.resetAt !== undefined ? { resetAt: window.resetAt } : {}),
    })),
  }
}

function findSource(channelId: string): PlanQuotaSource | undefined {
  return latestSnapshot?.sources.find((source) => source.channelId === channelId)
}

function notifyInvalidate(): void {
  for (const listener of invalidateListeners) listener(undefined)
}

function ensurePlanQuotaSubscription(): void {
  if (changeSubscribed) return
  changeSubscribed = true
  const subscribe = typeof window !== 'undefined' ? window.electronAPI?.onPlanQuotaChanged : undefined
  if (!subscribe) return
  subscribe((snapshot) => {
    latestSnapshot = snapshot
    // 全量快照变更 → 通知所有已挂载徽章重读内存快照（无额外网络请求）。
    notifyInvalidate()
  })
}

/** 首次使用时拉取当前全量快照；并发共享同一 in-flight。 */
async function primeSnapshot(): Promise<PlanQuotaSnapshot> {
  if (latestSnapshot) return latestSnapshot
  if (priming) return priming
  priming = Promise.resolve()
    .then(() => window.electronAPI.getPlanQuotaSnapshot())
    .then((snapshot) => {
      latestSnapshot = snapshot
      return snapshot
    })
    .catch(() => latestSnapshot ?? EMPTY_SNAPSHOT)
    .finally(() => {
      priming = null
    })
  return priming
}

/** 触发一次全量刷新；并发共享同一 in-flight，成功/失败都刷新本地快照。 */
function requestFullRefresh(): Promise<PlanQuotaSnapshot | null> {
  if (inflightRefresh) return inflightRefresh
  inflightRefresh = Promise.resolve()
    .then(() => window.electronAPI.refreshPlanQuota())
    .then((snapshot) => {
      latestSnapshot = snapshot
      notifyInvalidate()
      return snapshot
    })
    .catch(() => latestSnapshot)
    .finally(() => {
      inflightRefresh = null
    })
  return inflightRefresh
}

/**
 * 读取某渠道的订阅额度（供徽章 / 上下文用量圆环消费）。
 *
 * 数据来自全量快照。`channelUpdatedAt` 为渠道凭据版本：来源早于该版本说明是换号前的旧数据，
 * 触发一次全量刷新换取新额度；仍缺失或仍过期时返回"额度未知"占位而非旧账号数据。
 */
export async function fetchChannelPlanQuota(
  channelId: string,
  channelUpdatedAt?: number,
): Promise<ChannelPlanQuotaResult> {
  ensurePlanQuotaSubscription()
  await primeSnapshot()

  const isCurrent = (source: PlanQuotaSource | undefined): boolean =>
    source != null && (channelUpdatedAt == null || source.updatedAt >= channelUpdatedAt)

  let source = findSource(channelId)
  if (!isCurrent(source)) {
    await requestFullRefresh()
    source = findSource(channelId)
  }

  if (!source) {
    return { supported: false, provider: 'custom', windows: [], updatedAt: Date.now(), message: '未找到该渠道的额度数据' }
  }
  if (!isCurrent(source)) {
    // 刷新后仍早于当前凭据版本（如刷新被最小间隔拦截）：展示"加载中"而非旧账号额度。
    return { supported: true, provider: source.provider, windows: [], updatedAt: source.updatedAt, message: '额度更新中' }
  }
  return sourceToResult(source)
}

/**
 * 订阅全量快照变更，返回取消订阅函数。全量快照推送即视为所有渠道可能变化。
 */
export function onPlanQuotaInvalidate(listener: (channelId?: string) => void): () => void {
  ensurePlanQuotaSubscription()
  invalidateListeners.add(listener)
  return () => {
    invalidateListeners.delete(listener)
  }
}

/**
 * 手动刷新订阅额度（对齐官方 `plan-quota:refresh`）：徽章 hover 时触发一次带节流的全量刷新，
 * 让回到额度圆环时拿到最新数字。全量刷新成功后经 `plan-quota:changed` 广播驱动各徽章重读。
 */
export function refreshChannelPlanQuota(channelId: string, _channelUpdatedAt?: number): void {
  ensurePlanQuotaSubscription()
  const last = lastManualRefreshAt.get(channelId) ?? 0
  if (Date.now() - last < REFRESH_THROTTLE_MS) return
  lastManualRefreshAt.set(channelId, Date.now())
  void requestFullRefresh()
}
