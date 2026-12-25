import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ComputerUseExperienceStep } from '@proma/shared'
import { ComputerUseExperienceStore } from './experience-store'

/** 创建一次性临时目录中的经验存储。 */
function createStore(options: { now?: () => number; createId?: () => string } = {}): {
  store: ComputerUseExperienceStore
  filePath: string
  cleanup: () => void
} {
  const dir = mkdtempSync(join(tmpdir(), 'proma-experiences-'))
  const filePath = join(dir, 'computer-use-experiences.json')
  return {
    store: new ComputerUseExperienceStore({
      filePath,
      now: options.now ?? (() => 1_700_000_000_000),
      createId: options.createId ?? (() => 'id-1'),
    }),
    filePath,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

const STEPS: ComputerUseExperienceStep[] = [
  { action: 'focus_window', description: '聚焦微信窗口', params: { windowTitle: '微信' } },
  { action: 'click', description: '点击输入框', params: { x: 820, y: 900 } },
  { action: 'type_text', description: '输入要发送的消息' },
  { action: 'press_key', description: '按回车发送', params: { key: 'enter' } },
]

describe('Computer Use 经验存储（v0.21.25 对齐）', () => {
  test('保存经验后写入 JSON 文件并可读回', () => {
    // Given 空存储
    const { store, filePath, cleanup } = createStore()
    try {
      // When 保存一条经验
      const saved = store.save({ name: '给好友发消息', app: '微信', steps: STEPS })
      // Then 返回完整结构并落盘
      expect(saved.id).toBe('id-1')
      expect(saved.name).toBe('给好友发消息')
      expect(saved.useCount).toBe(0)
      expect(saved.lastUsedAt).toBe(1_700_000_000_000)
      const raw = JSON.parse(readFileSync(filePath, 'utf-8')) as { version: number; experiences: unknown[] }
      expect(raw.version).toBe(1)
      expect(raw.experiences).toHaveLength(1)
      // And 重新读取仍能拿到
      expect(store.count()).toBe(1)
      expect(store.load()[0]?.steps).toHaveLength(4)
    } finally {
      cleanup()
    }
  })

  test('同名经验按大小写不敏感做 upsert 而不是新增', () => {
    // Given 已有一条经验
    const { store, cleanup } = createStore()
    try {
      store.save({ name: 'Reply Friend', app: '微信', steps: STEPS })
      // When 用不同大小写与新的步骤再存一次
      const updated = store.save({ name: 'REPLY FRIEND', app: 'WeChat', steps: STEPS.slice(0, 2) })
      // Then 总数仍为 1，内容被覆盖
      expect(store.count()).toBe(1)
      expect(updated.app).toBe('WeChat')
      expect(updated.steps).toHaveLength(2)
      expect(store.load()[0]?.name).toBe('REPLY FRIEND')
    } finally {
      cleanup()
    }
  })

  test('列表只返回摘要不含完整步骤', () => {
    // Given 两条经验
    const { store, cleanup } = createStore({ createId: () => 'id-x' })
    try {
      store.save({ name: '填表单', app: 'Chrome', steps: STEPS })
      store.save({ name: '发朋友圈', app: '微信', steps: STEPS.slice(0, 1) })
      // When 列出经验
      const summaries = store.list()
      // Then 每条只有名称、应用、步骤数与统计
      expect(summaries).toHaveLength(2)
      expect(summaries[0]).toEqual({
        name: '填表单',
        app: 'Chrome',
        stepCount: 4,
        useCount: 0,
        lastUsedAt: 1_700_000_000_000,
      })
      expect(JSON.stringify(summaries)).not.toContain('params')
    } finally {
      cleanup()
    }
  })

  test('召回精确匹配并累加使用次数与最近使用时间', () => {
    // Given 一条已保存的经验
    let now = 1_700_000_000_000
    const { store, cleanup } = createStore({ now: () => now })
    try {
      store.save({ name: '给好友发消息', app: '微信', steps: STEPS })
      // When 推进时间后按名称召回
      now = 1_700_000_900_000
      const first = store.recall('给好友发消息')
      // Then 命中完整步骤，统计更新
      expect(first.experience?.steps).toHaveLength(4)
      expect(first.experience?.useCount).toBe(1)
      expect(first.experience?.lastUsedAt).toBe(1_700_000_900_000)
      expect(first.candidates).toEqual([])
      // When 再次召回
      now = 1_700_001_000_000
      const second = store.recall('给好友发消息')
      // Then 计数累加为 2
      expect(second.experience?.useCount).toBe(2)
      // And 持久化后仍然是 2
      expect(store.load()[0]?.useCount).toBe(2)
    } finally {
      cleanup()
    }
  })

  test('召回支持唯一子串匹配，歧义时不猜', () => {
    // Given 三条经验，其中两条都包含「发」
    const { store, cleanup } = createStore()
    try {
      store.save({ name: '给好友发消息', app: '微信', steps: STEPS })
      store.save({ name: '发朋友圈', app: '微信', steps: STEPS })
      store.save({ name: '填表单', app: 'Chrome', steps: STEPS })
      // When 用一个只命中一条的子串召回
      const unique = store.recall('表单')
      // Then 命中该条
      expect(unique.experience?.name).toBe('填表单')
      // When 用命中两条的子串召回
      const ambiguous = store.recall('发')
      // Then 不命中，并给出候选名称
      expect(ambiguous.experience).toBeNull()
      expect(ambiguous.candidates).toEqual(['给好友发消息', '发朋友圈'])
    } finally {
      cleanup()
    }
  })

  test('召回不存在的经验返回全部候选', () => {
    // Given 两条经验
    const { store, cleanup } = createStore()
    try {
      store.save({ name: '填表单', app: 'Chrome', steps: STEPS })
      store.save({ name: '发朋友圈', app: '微信', steps: STEPS })
      // When 召回一个完全无关的名称
      const result = store.recall('不存在的经验')
      // Then 未命中并列出候选
      expect(result.experience).toBeNull()
      expect(result.candidates).toEqual(['填表单', '发朋友圈'])
    } finally {
      cleanup()
    }
  })

  test('清空返回被删除数量并重置存储', () => {
    // Given 两条经验
    const { store, cleanup } = createStore()
    try {
      store.save({ name: 'A', app: '', steps: STEPS })
      store.save({ name: 'B', app: '', steps: STEPS })
      // When 清空
      const removed = store.clear()
      // Then 返回 2 且后续列表为空
      expect(removed).toBe(2)
      expect(store.count()).toBe(0)
      expect(store.list()).toEqual([])
    } finally {
      cleanup()
    }
  })

  test('文件损坏时按空处理而不抛异常', () => {
    // Given 一个内容不是 JSON 的经验文件
    const { store, filePath, cleanup } = createStore()
    try {
      writeFileSync(filePath, '{ 这不是合法的 JSON', 'utf-8')
      // When 读取
      // Then 得到空数组而不是崩溃
      expect(store.load()).toEqual([])
      expect(store.count()).toBe(0)
      expect(store.list()).toEqual([])
      // And 仍可写入新经验（覆盖损坏文件）
      store.save({ name: '重建', app: '微信', steps: STEPS })
      expect(store.count()).toBe(1)
    } finally {
      cleanup()
    }
  })

  test('非法条目被过滤，合法条目保留', () => {
    // Given 一个混入脏数据的经验文件
    const { store, filePath, cleanup } = createStore()
    try {
      writeFileSync(
        filePath,
        JSON.stringify({
          version: 1,
          experiences: [
            { id: 'ok', name: '合法经验', app: '微信', steps: [{ action: 'click', description: '点击' }], createdAt: 1 },
            { id: '', name: '缺少 id', app: '微信', steps: [{ action: 'click', description: '点击' }], createdAt: 1 },
            { id: 'empty', name: '空步骤', app: '微信', steps: [], createdAt: 1 },
            { id: 'badstep', name: '步骤非法', app: '微信', steps: [{ nope: true }], createdAt: 1 },
            '完全不是对象',
          ],
        }),
        'utf-8',
      )
      // When 读取
      const experiences = store.load()
      // Then 只保留合法的一条
      expect(experiences).toHaveLength(1)
      expect(experiences[0]?.name).toBe('合法经验')
    } finally {
      cleanup()
    }
  })

  test('缺少可选统计字段的老数据被补齐默认值', () => {
    // Given 一条没有 useCount / lastUsedAt 的经验
    const { store, filePath, cleanup } = createStore()
    try {
      writeFileSync(
        filePath,
        JSON.stringify({
          version: 1,
          experiences: [{ id: 'legacy', name: '老经验', app: '微信', steps: [{ action: 'click', description: '点击' }], createdAt: 500 }],
        }),
        'utf-8',
      )
      // When 读取
      const legacy = store.load()[0]
      // Then 统计字段被归一化
      expect(legacy?.useCount).toBe(0)
      expect(legacy?.lastUsedAt).toBe(500)
    } finally {
      cleanup()
    }
  })
})
