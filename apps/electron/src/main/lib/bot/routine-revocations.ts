/**
 * 例行删除登记（Stage D 强行移植 · D5）
 *
 * 官方 slice：`src__main__lib__bot__routine-revocations.ts.slice.js`。
 * 删除一个例行计划要连着裁掉它的任务卡、档案目录和汇报。中间任何一步崩溃都可能
 * 让"删了一半"的状态复活，所以先在磁盘留一枚只属于该计划该版本的标记（64 位 sha256），
 * 汇报投递、任务清理、调度领取都先查这枚标记。
 *
 * 本地改法（见 PLAN §2）：
 * - 官方按云账号分目录（`<accountDataRoot>/bots/tasks/.routine-delete-<bot>-<plan>`）；
 *   本地是单用户，`accountRoot` 传 `getBotsOwnerDir(owner)`（`~/.proma/bots/<owner>`），
 *   标记落 `<accountRoot>/tasks/.routine-delete-<bot>-<plan>`，少一层 `bots/`；
 * - `requireWriter` 由装配处注入（本地等价于 task-store.requireWriter），缺省 no-op。
 */

import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writePrivateFileAtomic, checkedDirectory } from './routine-archive'

/** 进指纹的计划最小形状（版本参与绑定，改过计划旧标记即失效）。 */
export interface RoutineRevocablePlan {
  id: string
  botId?: string
  revision: number
}

export interface RoutineRevocations {
  /** 该计划是否已被登记为删除中（汇报/清理/领取的总闸）。 */
  blocked: (botId: string, planId: string) => boolean
  /** 标记存在且绑定指纹与计划一致；不一致直接抛（绝不覆盖别人的标记）。 */
  owns: (plan: RoutineRevocablePlan) => boolean
  /** 登记删除。 */
  mark: (plan: RoutineRevocablePlan) => void
  /** 清理完成后摘除标记。 */
  clear: (plan: RoutineRevocablePlan) => void
}

export interface RoutineRevocationOptions {
  /** 账号数据根（本地 = `~/.proma/bots/<ownerId>`）。 */
  accountRoot: string
  /** 例行根目录，仅参与指纹绑定，防止换目录复用标记。 */
  dir: string
  /** 写权闸门（官方 host.requireWriter）；缺省不校验。 */
  requireWriter?: (botId: string) => void
}

const BOT_RE = /^bot_[a-f0-9]{8}$/
const PLAN_RE = /^[a-f0-9-]{36}$/

export function createRoutineRevocations(options: RoutineRevocationOptions): RoutineRevocations {
  const { accountRoot, dir } = options
  const tasksRoot = join(accountRoot, 'tasks')

  const fileOf = (bot: string, plan: string): string => {
    if (!BOT_RE.test(bot) || !PLAN_RE.test(plan)) throw new Error('无效的例行任务归属。')
    for (const path of [dirname(accountRoot), accountRoot, tasksRoot]) checkedDirectory(path, false)
    return join(tasksRoot, `.routine-delete-${bot}-${plan}`)
  }

  const binding = (plan: RoutineRevocablePlan): string =>
    createHash('sha256').update(JSON.stringify([accountRoot, dir, plan.botId, plan.id, plan.revision])).digest('hex')

  const owns = (plan: RoutineRevocablePlan): boolean => {
    if (!plan.botId) return false
    const file = fileOf(plan.botId, plan.id)
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (!stat) return false
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== 64 || readFileSync(file, 'utf8') !== binding(plan)) {
      throw new Error('例行删除标记归属冲突，未覆盖。')
    }
    return true
  }

  return {
    blocked: (botId: string, planId: string): boolean => !!lstatSync(fileOf(botId, planId), { throwIfNoEntry: false }),
    owns,
    mark: (plan: RoutineRevocablePlan): void => {
      if (!plan.botId || owns(plan)) return
      options.requireWriter?.(plan.botId)
      const file = fileOf(plan.botId, plan.id)
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      writePrivateFileAtomic(file, binding(plan))
    },
    clear: (plan: RoutineRevocablePlan): void => {
      if (!plan.botId || !owns(plan)) return
      options.requireWriter?.(plan.botId)
      unlinkSync(fileOf(plan.botId, plan.id))
    },
  }
}
