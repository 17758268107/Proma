/**
 * 全局用户画像（「关于你」）与每周知识核验行为测试
 *
 * 覆盖：写入前自动快照、历史列表排序、历史预览、回滚、外部修改冲突、
 * 旧工作区画像一次性合并迁移，以及每周核验标志计算。
 */

import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGlobalProfileStore, PROFILE_HISTORY_LIMIT } from './memory-global-profile'
import { computeKnowledgeReviewStatus, KNOWLEDGE_REVIEW_INTERVAL_DAYS } from './memory-knowledge-review'
import { MEMORY_CONFLICT_CODE } from '../../types/memory'

function withStore(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'proma-global-profile-'))
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

describe('全局画像写入与历史版本', () => {
  test('Given 已有画像 When 再次写入 Then 旧版本先被快照', () => {
    const { root, cleanup } = withStore()
    try {
      const store = createGlobalProfileStore(root)
      store.write('# 关于你\n\n- 偏好中文\n')
      store.write('# 关于你\n\n- 偏好中文\n- 喜欢简洁\n')

      const history = store.listHistory()
      expect(history).toHaveLength(1)
      const version = store.readHistory(history[0]!.id)
      expect(version.content).toContain('- 偏好中文\n')
      expect(version.content).not.toContain('喜欢简洁')
    } finally {
      cleanup()
    }
  })

  test('Given 从未写入 When 读取 Then exists 为 false 且内容为空', () => {
    const { root, cleanup } = withStore()
    try {
      const store = createGlobalProfileStore(root)
      const doc = store.read()
      expect(doc.exists).toBe(false)
      expect(doc.content).toBe('')
    } finally {
      cleanup()
    }
  })

  test('Given 多个历史版本 When 列表 Then 按时间倒序', () => {
    const { root, cleanup } = withStore()
    try {
      const store = createGlobalProfileStore(root)
      store.write('v1\n')
      store.write('v2\n')
      store.write('v3\n')
      const history = store.listHistory()
      expect(history).toHaveLength(2)
      expect(history[0]!.createdAt).toBeGreaterThanOrEqual(history[1]!.createdAt)
    } finally {
      cleanup()
    }
  })

  test('Given 历史版本 When 回滚 Then 当前内容等于旧版本且再次快照', () => {
    const { root, cleanup } = withStore()
    try {
      const store = createGlobalProfileStore(root)
      store.write('旧内容\n')
      store.write('新内容\n')
      expect(store.read().content).toBe('新内容\n')
      // 首次写入无旧内容可快照；第二次写入前快照了「旧内容」。
      const [version] = store.listHistory()
      expect(version).toBeDefined()

      const restored = store.restore(version!.id)
      expect(restored.content).toBe('旧内容\n')
      // 回滚本身也留下快照，可再恢复回「新内容」
      expect(store.listHistory().length).toBe(2)
    } finally {
      cleanup()
    }
  })

  test('Given 画像已被外部修改 When 携带旧内容写入 Then 抛冲突且不写入', () => {
    const { root, cleanup } = withStore()
    try {
      const store = createGlobalProfileStore(root)
      store.write('初始\n')
      const stale = store.read().content
      const profilePath = store.profilePath
      writeFileSync(profilePath, '外部改写\n', 'utf-8')

      expect(() => store.write('我的版本\n', stale)).toThrow(MEMORY_CONFLICT_CODE)
      expect(readFileSync(profilePath, 'utf-8')).toBe('外部改写\n')
    } finally {
      cleanup()
    }
  })

  test('Given 超过保留上限 When 持续写入 Then 只保留最近 50 份', () => {
    const { root, cleanup } = withStore()
    try {
      const store = createGlobalProfileStore(root)
      for (let index = 0; index < PROFILE_HISTORY_LIMIT + 5; index += 1) {
        store.write(`版本 ${index}\n`)
      }
      expect(store.listHistory().length).toBe(PROFILE_HISTORY_LIMIT)
    } finally {
      cleanup()
    }
  })

  test('Given 非法历史版本 ID When 读取 Then 拒绝访问', () => {
    const { root, cleanup } = withStore()
    try {
      const store = createGlobalProfileStore(root)
      expect(() => store.readHistory('../etc/passwd')).toThrow()
    } finally {
      cleanup()
    }
  })
})

describe('旧工作区画像迁移', () => {
  test('Given 工作区存在旧画像 When 迁移 Then 合并进全局画像且原文件保留', () => {
    const { root, cleanup } = withStore()
    const legacyRoot = mkdtempSync(join(tmpdir(), 'proma-legacy-profile-'))
    try {
      const store = createGlobalProfileStore(root)
      const legacyPath = join(legacyRoot, 'user-profile.md')
      writeFileSync(legacyPath, '- 偏好中文\n', 'utf-8')

      store.migrateWorkspaceProfiles([{ slug: 'demo', name: '演示项目', filePath: legacyPath }])
      expect(store.read().content).toContain('偏好中文')
      // 原文件保留，不清空不删除
      expect(existsSync(legacyPath)).toBe(true)
      expect(readFileSync(legacyPath, 'utf-8')).toBe('- 偏好中文\n')
    } finally {
      cleanup()
      rmSync(legacyRoot, { recursive: true, force: true })
    }
  })

  test('Given 已迁移过 When 再次迁移 Then 不重复合并', () => {
    const { root, cleanup } = withStore()
    const legacyRoot = mkdtempSync(join(tmpdir(), 'proma-legacy-profile-'))
    try {
      const store = createGlobalProfileStore(root)
      const legacyPath = join(legacyRoot, 'user-profile.md')
      writeFileSync(legacyPath, '- 偏好中文\n', 'utf-8')

      store.migrateWorkspaceProfiles([{ slug: 'demo', name: '演示项目', filePath: legacyPath }])
      const once = store.read().content
      store.migrateWorkspaceProfiles([{ slug: 'demo', name: '演示项目', filePath: legacyPath }])
      expect(store.read().content).toBe(once)
    } finally {
      cleanup()
      rmSync(legacyRoot, { recursive: true, force: true })
    }
  })
})

describe('项目知识每周核验', () => {
  const DAY = 24 * 60 * 60 * 1000

  test('Given 从未核验且记忆一周内更新 When 计算 Then 不触发复查', () => {
    const now = Date.now()
    const status = computeKnowledgeReviewStatus(undefined, now - 2 * DAY, now)
    expect(status.needsKnowledgeReview).toBe(false)
  })

  test('Given 记忆超过一周未更新 When 计算 Then 触发复查', () => {
    const now = Date.now()
    const status = computeKnowledgeReviewStatus(undefined, now - (KNOWLEDGE_REVIEW_INTERVAL_DAYS + 1) * DAY, now)
    expect(status.needsKnowledgeReview).toBe(true)
  })

  test('Given 显式核验时间优先 When 计算 Then 以核验时间为基线', () => {
    const now = Date.now()
    // 记忆很旧，但刚刚核验过 → 不复查
    const status = computeKnowledgeReviewStatus(now, now - 30 * DAY, now)
    expect(status.needsKnowledgeReview).toBe(false)
    expect(status.knowledgeVerifiedAt).toBe(now)
  })

  test('Given 尚无任何记忆 When 计算 Then 不触发复查', () => {
    expect(computeKnowledgeReviewStatus(undefined, undefined).needsKnowledgeReview).toBe(false)
  })
})
