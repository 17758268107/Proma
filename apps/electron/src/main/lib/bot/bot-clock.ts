/**
 * Bot 时钟（官方 `packages/bot-core/src/clock.ts` 移植，bundle L21418-L21499）
 *
 * 给 Organizer / Subagent / Pacer 的提示词提供统一的时间口径：模型不自己推算日期，
 * 每轮由 `turnClockBlock` 注入 `<proma-time>`，历史里的相对日期只对当时有效。
 * 只做格式化，无 IO、无状态。
 */

/** 一分钟毫秒数（schedule / activity 的阈值都按它折算）。 */
export const MINUTE_MS = 60_000

/** 按指定时区拆出的本地字段：`date` = YYYY-MM-DD，`time` = HH:mm，`zone` = 短偏移。 */
export interface ZonedParts {
  date: string
  weekday: string
  time: string
  zone: string
}

/** 统一时间格式（带时区）；系统提示词与每轮 `<proma-time>` 共用，模型不自己推算日期。 */
export function zonedParts(at: Date, timeZone: string): ZonedParts {
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone,
    timeZoneName: 'shortOffset',
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at)
  const get = (type: Intl.DateTimeFormatPartTypes): string => parts.find((part) => part.type === type)?.value ?? ''
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    weekday: get('weekday'),
    time: `${get('hour')}:${get('minute')}`,
    zone: get('timeZoneName'),
  }
}

function renderNow(parts: ZonedParts): string {
  return `${parts.date} ${parts.weekday} ${parts.time}（${parts.zone}）`
}

export function formatNow(at: Date, timeZone: string): string {
  return renderNow(zonedParts(at, timeZone))
}

/** 同一天只说「14:05」，今年内说「03-14 14:05」，跨年才带年份。 */
export function formatClock(at: Date, now: Date, timeZone: string): string {
  const a = zonedParts(at, timeZone)
  const n = zonedParts(now, timeZone)
  if (a.date === n.date) return a.time
  if (a.date.slice(0, 4) === n.date.slice(0, 4)) return `${a.date.slice(5)} ${a.time}`
  return `${a.date} ${a.time}`
}

export function formatDuration(ms: number): string {
  const minutes = Math.floor(Math.abs(ms) / MINUTE_MS)
  if (minutes < 1) return '不到 1 分钟'
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  const rest = minutes % 60
  return [days ? `${days} 天` : '', hours ? `${hours} 小时` : '', !days && rest ? `${rest} 分钟` : ''].filter(Boolean).join(' ')
}

/** 「刚刚」/「3 分钟前」；无法解析时返回空串，由调用方决定省略还是兜底。 */
export function formatAgo(at: string, now: Date): string {
  const time = Date.parse(at)
  if (Number.isNaN(time)) return ''
  const ms = now.getTime() - time
  return ms < MINUTE_MS ? '刚刚' : `${formatDuration(ms)}前`
}

/**
 * 解析「用户口述的分钟级时刻」：`YYYY-MM-DD HH:mm`（本地时区）或带时区的 ISO 串。
 * 本地分量对不上（例如 2 月 30 日）视为无效；秒/毫秒只允许出现在带时区的 ISO 形式。
 */
export function parseLocalMinute(text: string): Date | undefined {
  const value = text.trim()
  const local = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(value)
  if (local) {
    const year = Number(local[1])
    const month = Number(local[2])
    const day = Number(local[3])
    const hour = Number(local[4])
    const minute = Number(local[5])
    const date = new Date(year, month - 1, day, hour, minute)
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day || date.getHours() !== hour) {
      return undefined
    }
    return date
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(value)) return undefined
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? undefined : date
}

/** 每轮注入的系统提示片段；称呼只用于对话语气，不拼进任何路径。 */
export function runtimeContextBlock(input: { userName?: string }): string {
  const name = input.userName?.replace(/\s+/g, ' ').trim().slice(0, 60)
  return [
    '## 运行环境',
    `用户称呼：${name || '用户'}`,
    '本轮的「今天」「明天」以本轮输入前的 <proma-time> 为准。历史对话里的相对日期只对当时有效，旧计划的截止日期不代表今天。用户明确指定的日期照原意处理。',
  ].join('\n')
}

/** 每轮输入前的时间锚：`明天` 按本地历法加一天，避免模型把旧对话里的日期当今天。 */
export function turnClockBlock(now: Date, timeZone: string): string {
  const local = zonedParts(now, timeZone)
  const tomorrow = new Date(`${local.date}T00:00:00Z`)
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1)
  return `<proma-time>当前时间（今天）：${renderNow(local)}；明天：${tomorrow.toISOString().slice(0, 10)}</proma-time>`
}
