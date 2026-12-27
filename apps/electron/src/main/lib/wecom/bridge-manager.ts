/**
 * 企业微信 Bridge 管理器（多 Bot）
 *
 * 管理多个 WeComBridge 实例的生命周期、状态汇总与删除项目时的绑定清理。
 * 结构与 FeishuBridgeManager / DingTalkBridgeManager 保持一致。
 */

import type {
  WeComBridgeState,
  WeComBotBridgeState,
  WeComMultiBridgeState,
  WeComTestResult,
} from '../../../types/wecom'
import { WeComBridge } from './bridge'
import { getWeComBotById, getWeComMultiBotConfig } from './config'
import { redactSensitiveLogValue } from '../bridge-log-redaction'

class WeComBridgeManager {
  /** botId → Bridge 实例 */
  private bridges = new Map<string, WeComBridge>()

  /** 启动所有已启用的 Bot */
  async startAll(): Promise<void> {
    const config = getWeComMultiBotConfig()
    const enabledBots = config.bots.filter((bot) => bot.enabled && bot.botId && bot.secret)

    for (const bot of enabledBots) {
      try {
        await this.startBot(bot.id)
      } catch (error) {
        console.error(`[企微 BridgeManager] Bot "${bot.name}" 启动失败:`, redactSensitiveLogValue(error))
      }
    }

    if (enabledBots.length > 0) {
      console.log(`[企微 BridgeManager] 已启动 ${this.bridges.size}/${enabledBots.length} 个 Bot`)
    }
  }

  /** 停止所有 Bot */
  stopAll(): void {
    for (const [botId, bridge] of this.bridges) {
      try {
        bridge.stop()
      } catch (error) {
        console.error(`[企微 BridgeManager] Bot ${botId} 停止失败:`, redactSensitiveLogValue(error))
      }
    }
    this.bridges.clear()
    console.log('[企微 BridgeManager] 所有 Bot 已停止')
  }

  /** 启动单个 Bot */
  async startBot(botId: string): Promise<void> {
    this.stopBot(botId)

    const botConfig = getWeComBotById(botId)
    if (!botConfig) throw new Error(`Bot ${botId} 不存在`)
    if (!botConfig.enabled) throw new Error(`Bot "${botConfig.name}" 未启用`)

    const bridge = new WeComBridge(botConfig)
    this.bridges.set(botId, bridge)
    await bridge.start()
  }

  /** 停止单个 Bot */
  stopBot(botId: string): void {
    const bridge = this.bridges.get(botId)
    if (bridge) {
      bridge.stop()
      this.bridges.delete(botId)
    }
  }

  /** 重启单个 Bot（配置变更后调用） */
  async restartBot(botId: string): Promise<void> {
    this.stopBot(botId)
    await this.startBot(botId)
  }

  /** 获取所有 Bot 的 Bridge 状态 */
  getStates(): WeComMultiBridgeState {
    const bots: Record<string, WeComBotBridgeState> = {}
    for (const bot of getWeComMultiBotConfig().bots) {
      const bridge = this.bridges.get(bot.id)
      const status: WeComBridgeState = bridge ? bridge.getStatus() : { status: 'disconnected' }
      bots[bot.id] = { ...status, botId: bot.id, botName: bot.name }
    }
    return { bots }
  }

  /** 测试机器人凭据（静态，不影响运行中的连接） */
  async testConnection(botId: string, secret: string): Promise<WeComTestResult> {
    return WeComBridge.testConnection(botId, secret)
  }

  /** 删除项目时清理指向其会话的聊天绑定 */
  removeBindingsForDeletedWorkspace(workspaceId: string, sessionIds: readonly string[]): number {
    let removed = 0
    for (const bridge of this.bridges.values()) {
      removed += bridge.removeBindingsForDeletedWorkspace(workspaceId, sessionIds)
    }
    return removed
  }
}

export const weComBridgeManager = new WeComBridgeManager()
