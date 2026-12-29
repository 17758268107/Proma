/**
 * Bot 渠道联合类型（Stage D 强行移植 · D1 基础层）
 *
 * 来源：官方 slice 中 remote 交付对象带 `fromWeixin` / `group` 等渠道标记
 * （src__main__lib__bot__main-bot-service.ts.slice.js L826-853），
 * 本地已有四通道桥接（feishu / wecom / dingtalk / wechat）与 Slack 配置
 * （config-paths.ts 的 getFeishuConfigPath / getWeComConfigPath /
 * getDingTalkConfigPath / getWeChatConfigPath / getSlackConfigPath）。
 * 本地 Bot 引擎还会收到「本机 BotWindow」的消息，用 'local' 标识。
 */

/** Bot 消息来源渠道：四通道 + Slack（本地已有）+ 本机。 */
export type BotChannelKind = 'local' | 'feishu' | 'wecom' | 'dingtalk' | 'wechat' | 'slack'

/** 渠道展示 label（与官方「消息来源标识统一」的对齐目标一致，中文按本地惯例）。 */
export const BOT_CHANNEL_LABELS: Record<BotChannelKind, string> = {
  local: '本机',
  feishu: '飞书',
  wecom: '企业微信',
  dingtalk: '钉钉',
  wechat: '微信',
  slack: 'Slack',
}

/** 判断字符串是否为受支持的 Bot 渠道标识。 */
export function isBotChannelKind(value: unknown): value is BotChannelKind {
  return typeof value === 'string' && value in BOT_CHANNEL_LABELS
}
