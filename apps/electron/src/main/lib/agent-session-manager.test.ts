import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import * as os from 'node:os'
import { join } from 'node:path'

type AgentSessionManager = typeof import('./agent-session-manager')
type AgentSessionContextPrompt = typeof import('./agent-session-context-prompt')

let manager: AgentSessionManager
let contextPrompt: AgentSessionContextPrompt
let tempHome: string
const originalHome = process.env.HOME
const originalPromaDev = process.env.PROMA_DEV

// agent-session-manager loads Pi lazily for fork/rewind, so this focused fake isolates
// entry-tree semantics without requiring a real Pi session JSONL fixture.
mock.module('@earendil-works/pi-coding-agent', () => ({
  SessionManager: {
    open: (sessionFile: string) => ({
      createBranchedSession: (entryId: string) => {
        const branchFile = join(tempHome, `.pi-branch-${entryId}.jsonl`)
        writeFileSync(branchFile, '', 'utf-8')
        return branchFile
      },
      getSessionFile: () => sessionFile,
      getSessionId: () => 'pi-test-session',
      getEntry: (entryId: string) => entryId === 'entry-keep' ? { id: entryId } : undefined,
    }),
    forkFrom: (_branchFile: string) => {
      const forkFile = join(tempHome, '.pi-fork.jsonl')
      writeFileSync(forkFile, '', 'utf-8')
      return {
        getSessionFile: () => forkFile,
        getSessionId: () => 'pi-fork-session',
        getEntry: (entryId: string) => entryId === 'entry-keep' ? { id: entryId } : undefined,
      }
    },
  },
}))

mock.module('electron', () => ({
  app: {
    isPackaged: true,
    getPath: () => join(process.env.HOME ?? tempHome, 'Library', 'Application Support'),
  },
  BrowserWindow: class {},
  clipboard: {},
  dialog: {},
  nativeImage: { createFromPath: () => ({}) },
  nativeTheme: {},
  powerMonitor: {},
  powerSaveBlocker: {},
  screen: {},
  shell: {},
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString('utf-8'),
  },
}))

mock.module('node:os', () => ({
  ...os,
  homedir: () => tempHome,
}))

function jsonl(rows: string[]): string {
  return rows.join('\n') + '\n'
}

function writeAgentSessionJsonl(sessionId: string, rows: string[]): void {
  const dir = join(tempHome, '.proma', 'agent-sessions')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${sessionId}.jsonl`), jsonl(rows), 'utf-8')
}

function writeAgentSessionsIndex(sessions: Array<{
  id: string
  title: string
  workspaceId: string
  createdAt: number
  updatedAt: number
  agentRuntime?: string
  sdkSessionId?: string
  piSessionFile?: string
  piEntryBindings?: Record<string, string>
  rewindUndo?: Record<string, unknown>
  forkSourceSdkSessionId?: string
  resumeAtMessageUuid?: string
  starred?: boolean
  pinned?: boolean
  archived?: boolean
  isDraft?: boolean
}>): void {
  const dir = join(tempHome, '.proma')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'agent-sessions.json'), JSON.stringify({ version: 1, sessions }), 'utf-8')
}

function writeAgentWorkspacesIndex(workspaces: Array<{
  id: string
  name: string
  slug: string
  createdAt: number
  updatedAt: number
}>): void {
  const dir = join(tempHome, '.proma')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'agent-workspaces.json'), JSON.stringify({ version: 2, workspaces }), 'utf-8')
}

function createIndexedSessions(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `session-${index}`,
    title: `会话 ${index}`,
    workspaceId: 'workspace-a',
    createdAt: index,
    updatedAt: index,
  }))
}

beforeAll(async () => {
  tempHome = mkdtempSync(join(os.tmpdir(), 'proma-agent-session-manager-'))
  process.env.HOME = tempHome
  process.env.PROMA_DEV = '0'
  manager = await import('./agent-session-manager')
  contextPrompt = await import('./agent-session-context-prompt')
})

afterAll(() => {
  if (originalHome === undefined) {
    delete process.env.HOME
  } else {
    process.env.HOME = originalHome
  }
  if (originalPromaDev === undefined) {
    delete process.env.PROMA_DEV
  } else {
    process.env.PROMA_DEV = originalPromaDev
  }
  rmSync(tempHome, { recursive: true, force: true })
})

describe('Agent 会话 JSONL 读取', () => {
  test('Given 会话 JSONL 混入损坏行 When 读取 SDKMessage Then 跳过坏行并保留其它消息', () => {
    writeAgentSessionJsonl('session-with-bad-line', [
      JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: '你好' }] }, parent_tool_use_id: null }),
      '{ 这不是合法 JSON',
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '仍然可读' }] }, parent_tool_use_id: null }),
    ])

    const messages = manager.getAgentSessionSDKMessages('session-with-bad-line')

    expect(messages.map((message) => message.type)).toEqual(['user', 'assistant'])
  })

  test('Given 会话 JSONL 存在损坏行 When 截断 SDKMessage Then 抛错避免重写不完整历史', () => {
    writeAgentSessionJsonl('session-truncate-bad-line', [
      JSON.stringify({ type: 'assistant', uuid: 'assistant-1', message: { content: [{ type: 'text', text: '完成' }] } }),
      '{ 这不是合法 JSON',
    ])

    expect(() => manager.truncateSDKMessages('session-truncate-bad-line', 'assistant-1'))
      .toThrow('JSONL 第 2 行解析失败')
  })
})

describe('Agent 会话 runtime 元数据', () => {
  test('Given 已保存 OpenAI medium 默认值 When 新建会话 Then 始终创建并持久化 Pi 会话', () => {
    const settingsPath = join(tempHome, '.proma', 'settings.json')
    mkdirSync(join(tempHome, '.proma'), { recursive: true })
    writeFileSync(settingsPath, JSON.stringify({
      agentThinking: { type: 'adaptive' },
      agentEffort: 'max',
      defaultOpenAIThinkingLevel: 'medium',
    }), 'utf-8')

    try {
      const session = manager.createAgentSession('默认内核会话')

      expect(session.reasoningLevel).toBe('medium')
      expect(manager.getAgentSessionMeta(session.id)?.reasoningLevel).toBe('medium')
    } finally {
      rmSync(settingsPath, { force: true })
    }
  })

  test('Given 历史 Claude 会话 When 读取并尝试分叉或回退 Then 迁移为只读 transcript 并拒绝续接', async () => {
    writeAgentSessionsIndex([{
      id: 'legacy-claude-session',
      title: '历史 Claude 会话',
      workspaceId: 'workspace-a',
      createdAt: 1,
      updatedAt: 1,
      agentRuntime: 'claude',
      sdkSessionId: 'claude-artifact',
      piSessionFile: '/tmp/not-a-pi-session.jsonl',
      piEntryBindings: { 'assistant-1': 'entry-1' },
      forkSourceSdkSessionId: 'claude-source',
      resumeAtMessageUuid: 'assistant-1',
    }, {
      id: 'legacy-implicit-session',
      title: '缺少 runtime 的历史会话',
      workspaceId: 'workspace-a',
      createdAt: 2,
      updatedAt: 2,
    }])

    const migrated = manager.getAgentSessionMeta('legacy-claude-session')
    const implicitlyMigrated = manager.getAgentSessionMeta('legacy-implicit-session')

    expect(migrated).toMatchObject({
      legacyTranscript: { sourceRuntime: 'claude', continuationRequired: true },
    })
    expect(migrated?.sdkSessionId).toBeUndefined()
    expect(migrated?.piSessionFile).toBeUndefined()
    expect(migrated?.piEntryBindings).toBeUndefined()
    expect(implicitlyMigrated?.legacyTranscript).toEqual({ sourceRuntime: 'claude', continuationRequired: true })
    await expect(manager.forkAgentSession({ sessionId: 'legacy-claude-session', upToMessageUuid: 'assistant-1' }))
      .rejects.toThrow('历史 Claude transcript 为只读')
    await expect(manager.rewindPiAgentSession('legacy-claude-session', 'assistant-1'))
      .rejects.toThrow('历史 Claude transcript 为只读')
  })

  test('Given Pi session moved to another workspace When metadata is persisted Then clears the cwd-bound artifact and bindings', () => {
    writeAgentWorkspacesIndex([
      { id: 'workspace-a', name: '工作区 A', slug: 'workspace-a', createdAt: 1, updatedAt: 1 },
      { id: 'workspace-b', name: '工作区 B', slug: 'workspace-b', createdAt: 1, updatedAt: 1 },
    ])
    writeAgentSessionsIndex([{
      id: 'pi-session-to-move',
      title: 'Pi 会话',
      workspaceId: 'workspace-a',
      createdAt: 1,
      updatedAt: 1,
      agentRuntime: 'pi',
      sdkSessionId: 'pi-session-id',
      piSessionFile: '/tmp/pi-session.jsonl',
      piEntryBindings: { 'assistant-1': 'entry-1' },
    }])
    mkdirSync(join(tempHome, '.proma', 'agent-workspaces', 'workspace-a', 'pi-session-to-move'), { recursive: true })

    const moved = manager.moveSessionToWorkspace('pi-session-to-move', 'workspace-b')

    expect(moved.workspaceId).toBe('workspace-b')
    expect(moved.sdkSessionId).toBeUndefined()
    expect(moved.piSessionFile).toBeUndefined()
    expect(moved.piEntryBindings).toBeUndefined()
    expect(existsSync(join(tempHome, '.proma', 'agent-workspaces', 'workspace-b', 'pi-session-to-move'))).toBe(true)
  })

  test('Given 新安装用户保存关闭思考 When 连续新建会话 Then 不被旧版迁移改回 high', () => {
    const settingsPath = join(tempHome, '.proma', 'settings.json')
    const indexPath = join(tempHome, '.proma', 'agent-sessions.json')
    const indexBackupPath = `${indexPath}.bak`
    mkdirSync(join(tempHome, '.proma'), { recursive: true })
    rmSync(indexPath, { force: true })
    rmSync(indexBackupPath, { force: true })
    writeFileSync(settingsPath, JSON.stringify({
      agentThinking: { type: 'adaptive' },
      agentEffort: 'medium',
      defaultOpenAIThinkingLevel: 'off',
    }), 'utf-8')

    try {
      const firstSession = manager.createAgentSession('关闭思考会话一')
      const secondSession = manager.createAgentSession('关闭思考会话二')

      expect(manager.getAgentSessionMeta(firstSession.id)?.reasoningLevel).toBe('off')
      expect(manager.getAgentSessionMeta(secondSession.id)?.reasoningLevel).toBe('off')
    } finally {
      rmSync(settingsPath, { force: true })
      rmSync(indexPath, { force: true })
      rmSync(indexBackupPath, { force: true })
    }
  })

  test('Given 已保存快速模式为默认 When 新建会话 Then 会话继承该速度且可单独改回', () => {
    const settingsPath = join(tempHome, '.proma', 'settings.json')
    const indexPath = join(tempHome, '.proma', 'agent-sessions.json')
    const indexBackupPath = `${indexPath}.bak`
    mkdirSync(join(tempHome, '.proma'), { recursive: true })
    rmSync(indexPath, { force: true })
    rmSync(indexBackupPath, { force: true })
    writeFileSync(settingsPath, JSON.stringify({
      defaultCodexFastMode: true,
    }), 'utf-8')

    try {
      const session = manager.createAgentSession('继承快速模式会话')
      expect(manager.getAgentSessionMeta(session.id)?.codexFastMode).toBe(true)

      // 会话内显式改回标准后，按会话的值优先，不再被全局默认覆盖
      manager.updateAgentSessionMeta(session.id, { codexFastMode: false })
      expect(manager.getAgentSessionMeta(session.id)?.codexFastMode).toBe(false)
    } finally {
      rmSync(settingsPath, { force: true })
      rmSync(indexPath, { force: true })
      rmSync(indexBackupPath, { force: true })
    }
  })

  test('Given session settings When updating Then persists reasoning depth per session', () => {
    const session = manager.createAgentSession('Codex 会话')
    const updated = manager.updateAgentSessionMeta(session.id, { reasoningLevel: 'xhigh' })

    expect(updated.reasoningLevel).toBe('xhigh')
    expect(manager.getAgentSessionMeta(session.id)).toMatchObject({ reasoningLevel: 'xhigh' })
  })

  test('Given a session When star state is updated Then it persists without changing freshness or archive state', () => {
    const session = manager.createAgentSession('星标会话')
    const archived = manager.updateAgentSessionMeta(session.id, { archived: true })

    const updated = manager.updateAgentSessionMeta(session.id, { starred: true })

    expect(updated).toMatchObject({ starred: true, archived: true })
    expect(updated.updatedAt).toBe(archived.updatedAt)
    expect(manager.getAgentSessionMeta(session.id)).toMatchObject({ starred: true, archived: true })
  })
})

describe('会话新鲜度只跟随真实活动（v0.21.67 对齐）', () => {
  test('Given 已归档的陈旧会话 When 改名 Then 排序时间不变且仍保持归档', () => {
    writeAgentSessionsIndex([{
      id: 'stale-renamed',
      title: '旧名字',
      workspaceId: 'workspace-a',
      createdAt: 1000,
      updatedAt: 1000,
      archived: true,
    }])

    const updated = manager.updateAgentSessionMeta('stale-renamed', { title: '新名字' })

    expect(updated.title).toBe('新名字')
    expect(updated.updatedAt).toBe(1000)
    expect(updated.archived).toBe(true)
  })

  test('Given 陈旧会话 When 切换渠道模型与档位 Then 不会被顶到列表最前', () => {
    writeAgentSessionsIndex([{
      id: 'stale-model',
      title: '会话',
      workspaceId: 'workspace-a',
      createdAt: 1000,
      updatedAt: 1000,
    }])

    const updated = manager.updateAgentSessionMeta('stale-model', {
      channelId: 'channel-x',
      modelId: 'model-y',
      reasoningLevel: 'high',
      codexFastMode: true,
    })

    expect(updated.updatedAt).toBe(1000)
  })

  test('Given 已归档的陈旧会话 When 追加一条消息 Then 刷新活动时间并恢复活跃', () => {
    writeAgentSessionsIndex([{
      id: 'stale-append',
      title: '会话',
      workspaceId: 'workspace-a',
      createdAt: 1000,
      updatedAt: 1000,
      archived: true,
    }])

    manager.appendAgentMessage('stale-append', {
      id: 'message-1',
      role: 'user',
      content: '继续处理',
      createdAt: Date.now(),
    })

    const meta = manager.getAgentSessionMeta('stale-append')
    expect(meta?.updatedAt).toBeGreaterThan(1000)
    expect(meta?.archived).toBe(false)
  })

  test('Given 陈旧会话 When 更新运行时绑定 Then 仍按活动刷新时间', () => {
    writeAgentSessionsIndex([{
      id: 'stale-bind',
      title: '会话',
      workspaceId: 'workspace-a',
      createdAt: 1000,
      updatedAt: 1000,
    }])

    const updated = manager.updateAgentSessionMeta('stale-bind', { sdkSessionId: 'sdk-live' })

    expect(updated.updatedAt).toBeGreaterThan(1000)
  })

  test('Given 不同字段组合 When 判定是否元数据更新 Then 含活动字段即视为一次活动', () => {
    expect(manager.isNonActivityMetaUpdate(['title'])).toBe(true)
    expect(manager.isNonActivityMetaUpdate(['title', 'automationGraduated'])).toBe(true)
    expect(manager.isNonActivityMetaUpdate(['title', 'sdkSessionId'])).toBe(false)
    expect(manager.isNonActivityMetaUpdate([])).toBe(true)
  })
})

describe('Agent 会话正文搜索', () => {
  test('Given 用户/助手正文和内部块 When 搜索 Then 只返回最多两个不同正文消息命中', async () => {
    writeAgentSessionsIndex([{
      id: 'search-content-session',
      title: '正文搜索测试',
      workspaceId: 'workspace-a',
      createdAt: 1,
      updatedAt: 1,
    }])
    writeAgentSessionJsonl('search-content-session', [
      JSON.stringify({
        type: 'assistant',
        uuid: 'assistant-internal',
        message: {
          content: [
            { type: 'thinking', thinking: '命中词隐藏思考' },
            { type: 'tool_use', name: 'Read', input: { query: '命中词工具参数' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'user-1',
        message: { content: [{ type: 'text', text: '用户正文命中词' }] },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'assistant-1',
        message: { content: [{ type: 'text', text: '助手正文命中词' }] },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'tool-result-user',
        message: { content: [{ type: 'tool_result', content: '命中词工具结果' }] },
      }),
    ])

    const results = await manager.searchAgentSessionMessages('命中词')

    expect(results).toHaveLength(2)
    expect(results.map((result) => result.messageId)).toEqual(['user-1', 'assistant-1'])
    expect(results.every((result) => result.role === 'user' || result.role === 'assistant')).toBe(true)
  })

  test('Given 单会话中有多个不同质量的命中 When 搜索 Then 只保留两条最佳结果并让 user 同分优先', async () => {
    writeAgentSessionsIndex([{
      id: 'ranked-search-session',
      title: '排序搜索测试',
      workspaceId: 'workspace-a',
      createdAt: 1,
      updatedAt: 1,
    }])
    writeAgentSessionJsonl('ranked-search-session', [
      JSON.stringify({ type: 'assistant', uuid: 'fuzzy', message: { content: [{ type: 'text', text: '搜索优方案' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'fragment', message: { content: [{ type: 'text', text: '搜索优化内容' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'assistant-exact', message: { content: [{ type: 'text', text: '搜索优化方案' }] } }),
      JSON.stringify({ type: 'user', uuid: 'user-exact', message: { content: [{ type: 'text', text: '搜索优化方案' }] } }),
    ])

    const results = await manager.searchAgentSessionMessages('搜索优化方案')

    expect(results.map((result) => result.messageId)).toEqual(['user-exact', 'assistant-exact'])
    expect(results.map((result) => result.role)).toEqual(['user', 'assistant'])
  })

  test('Given 重复的 Agent SDK snapshot When 搜索 Then 每个 messageId 只返回最佳命中一次', async () => {
    writeAgentSessionsIndex([{
      id: 'deduplicated-search-session',
      title: '去重搜索测试',
      workspaceId: 'workspace-a',
      createdAt: 1,
      updatedAt: 1,
    }])
    writeAgentSessionJsonl('deduplicated-search-session', [
      JSON.stringify({ type: 'assistant', uuid: 'duplicate', message: { content: [{ type: 'text', text: '搜索优方案' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'duplicate', message: { content: [{ type: 'text', text: '搜索优化方案' }] } }),
      JSON.stringify({ type: 'user', uuid: 'user-exact', message: { content: [{ type: 'text', text: '搜索优化方案' }] } }),
    ])

    const results = await manager.searchAgentSessionMessages('搜索优化方案')

    expect(results.map((result) => result.messageId)).toEqual(['user-exact', 'duplicate'])
    expect(results).toHaveLength(2)
  })

  test('Given 超过 100 个命中会话 When 搜索 Then 最多返回 100 个会话且每个最多两个命中', async () => {
    const sessions = createIndexedSessions(101)
    writeAgentSessionsIndex(sessions)
    for (const session of sessions) {
      writeAgentSessionJsonl(session.id, [
        JSON.stringify({ type: 'user', uuid: `${session.id}-1`, message: { content: [{ type: 'text', text: '命中词一' }] } }),
        JSON.stringify({ type: 'assistant', uuid: `${session.id}-2`, message: { content: [{ type: 'text', text: '命中词二' }] } }),
        JSON.stringify({ type: 'user', uuid: `${session.id}-3`, message: { content: [{ type: 'text', text: '命中词三' }] } }),
      ])
    }

    const results = await manager.searchAgentSessionMessages('命中词')
    const sessionIds = new Set(results.map((result) => result.sessionId))

    expect(sessionIds).toHaveLength(100)
    expect(results).toHaveLength(200)
    expect([...sessionIds][0]).toBe('session-100')
    expect(results.filter((result) => result.sessionId === 'session-100')).toHaveLength(2)
  })
})

describe('Agent 会话引用搜索', () => {
  test('Given 工作区有超过 20 个会话 When 请求最近 200 条 Then 按更新时间返回 200 条', async () => {
    writeAgentSessionsIndex(createIndexedSessions(220))

    const results = await manager.searchAgentSessionReferences({
      workspaceId: 'workspace-a',
      limit: 200,
    })

    expect(results).toHaveLength(200)
    expect(results[0]?.sessionId).toBe('session-219')
    expect(results.at(-1)?.sessionId).toBe('session-20')
    expect(results.every((result) => result.matchSource === 'recent')).toBe(true)
  })

  test('Given 请求数量超过性能上限 When 搜索可引用会话 Then 最多返回 200 条', async () => {
    writeAgentSessionsIndex(createIndexedSessions(220))

    const results = await manager.searchAgentSessionReferences({
      workspaceId: 'workspace-a',
      limit: 500,
    })

    expect(results).toHaveLength(200)
  })

  test('Given 未指定工作区 When 搜索可引用会话 Then 返回全部工作区的最近会话并标示来源', async () => {
    writeAgentWorkspacesIndex([
      { id: 'workspace-a', name: '产品研发', slug: 'product-dev', createdAt: 1, updatedAt: 1 },
      { id: 'workspace-b', name: '客户支持', slug: 'customer-support', createdAt: 2, updatedAt: 2 },
      { id: 'workspace-c', name: '当前项目', slug: 'current-project', createdAt: 3, updatedAt: 3 },
    ])
    writeAgentSessionsIndex([
      { id: 'workspace-a-session', title: '同名会话', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1 },
      { id: 'workspace-b-session', title: '同名会话', workspaceId: 'workspace-b', createdAt: 2, updatedAt: 2 },
      { id: 'current-session', title: '当前会话', workspaceId: 'workspace-c', createdAt: 3, updatedAt: 3 },
    ])

    const results = await manager.searchAgentSessionReferences({
      excludeSessionId: 'current-session',
      limit: 200,
    })

    expect(results).toMatchObject([
      { sessionId: 'workspace-b-session', workspaceName: '客户支持', workspaceSlug: 'customer-support' },
      { sessionId: 'workspace-a-session', workspaceName: '产品研发', workspaceSlug: 'product-dev' },
    ])
  })

  test('Given 消息内容命中 When 搜索可引用会话 Then 异步返回匹配片段和工作区来源', async () => {
    writeAgentWorkspacesIndex([
      { id: 'workspace-b', name: '客户支持', slug: 'customer-support', createdAt: 1, updatedAt: 1 },
    ])
    writeAgentSessionsIndex([
      { id: 'message-session', title: '项目讨论', workspaceId: 'workspace-b', createdAt: 1, updatedAt: 1 },
    ])
    writeAgentSessionJsonl('message-session', [
      JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: '需要核对跨工作区的会话引用。' }] } }),
    ])

    const results = await manager.searchAgentSessionReferences({ query: '跨工作区' })

    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({
      sessionId: 'message-session',
      workspaceName: '客户支持',
      workspaceSlug: 'customer-support',
      matchSource: 'message',
      snippet: expect.stringContaining('跨工作区'),
    })
  })

  test('Given 正文扫描预算耗尽 When 较旧会话标题命中 Then 仍返回标题命中结果', async () => {
    const scannedSessions = Array.from({ length: 50 }, (_, index) => ({
      id: `body-scan-${index}`,
      title: `普通会话 ${index}`,
      workspaceId: 'workspace-a',
      createdAt: 100 - index,
      updatedAt: 100 - index,
    }))
    writeAgentSessionsIndex([
      ...scannedSessions,
      { id: 'older-title-match', title: '目标会话', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1 },
    ])
    for (const session of scannedSessions) {
      writeAgentSessionJsonl(session.id, [
        JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: '没有匹配内容' }] } }),
      ])
    }

    const results = await manager.searchAgentSessionReferences({ query: '目标' })

    expect(results).toMatchObject([{ sessionId: 'older-title-match', matchSource: 'title' }])
  })

  test('Given 正文命中在单文件扫描上限之后 When 搜索引用 Then 不读取超出输入补全预算的历史', async () => {
    writeAgentSessionsIndex([
      { id: 'oversized-session', title: '大历史', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1 },
    ])
    writeAgentSessionJsonl('oversized-session', [
      JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'text', text: `${'x'.repeat(300 * 1024)}隐藏关键词` }] },
      }),
    ])

    const results = await manager.searchAgentSessionReferences({ query: '隐藏关键词' })

    expect(results).toEqual([])
  })
})

describe('Pi entry binding recovery', () => {
  test('Given Pi branch excludes later entries When fork Then keeps only bindings in the fork artifact', async () => {
    const piSessionFile = join(tempHome, '.pi-source-fork.jsonl')
    writeFileSync(piSessionFile, '', 'utf-8')
    writeAgentSessionsIndex([{
      id: 'pi-fork-source', title: 'Pi source', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1,
      agentRuntime: 'pi', sdkSessionId: 'pi-source-session', piSessionFile,
      piEntryBindings: {
        'assistant-keep': 'entry-keep',
        'assistant-stale': 'entry-stale',
        'assistant-missing': 'missing-entry',
      },
    }])
    writeAgentSessionJsonl('pi-fork-source', [
      JSON.stringify({ type: 'user', uuid: 'user-1', message: { content: [{ type: 'text', text: '开始' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'assistant-keep', message: { content: [{ type: 'text', text: '保留' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'assistant-stale', message: { content: [{ type: 'text', text: '丢弃' }] } }),
    ])

    const forked = await manager.forkAgentSession({ sessionId: 'pi-fork-source', upToMessageUuid: 'assistant-keep' })

    expect(forked.piEntryBindings).toEqual({ 'assistant-keep': 'entry-keep' })
    expect(manager.getAgentSessionMeta(forked.id)?.piEntryBindings).toEqual({ 'assistant-keep': 'entry-keep' })
    expect(forked.piSessionFile && existsSync(forked.piSessionFile)).toBe(true)
  })

  test('Given 源会话已加星 When 分叉派生新会话 Then 新会话自动继承收藏', async () => {
    const piSessionFile = join(tempHome, '.pi-source-star.jsonl')
    writeFileSync(piSessionFile, '', 'utf-8')
    writeAgentSessionsIndex([{
      id: 'pi-star-source', title: '星标源会话', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1,
      agentRuntime: 'pi', sdkSessionId: 'pi-star-session', piSessionFile,
      piEntryBindings: { 'assistant-keep': 'entry-keep' },
      starred: true,
    }])
    writeAgentSessionJsonl('pi-star-source', [
      JSON.stringify({ type: 'user', uuid: 'user-1', message: { content: [{ type: 'text', text: '开始' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'assistant-keep', message: { content: [{ type: 'text', text: '保留' }] } }),
    ])

    const forked = await manager.forkAgentSession({ sessionId: 'pi-star-source', upToMessageUuid: 'assistant-keep' })

    expect(forked.starred).toBe(true)
    expect(manager.getAgentSessionMeta(forked.id)?.starred).toBe(true)
  })

  test('Given 源会话未加星 When 分叉派生新会话 Then 新会话不带星标', async () => {
    const piSessionFile = join(tempHome, '.pi-source-unstarred.jsonl')
    writeFileSync(piSessionFile, '', 'utf-8')
    writeAgentSessionsIndex([{
      id: 'pi-plain-source', title: '普通源会话', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1,
      agentRuntime: 'pi', sdkSessionId: 'pi-plain-session', piSessionFile,
      piEntryBindings: { 'assistant-keep': 'entry-keep' },
    }])
    writeAgentSessionJsonl('pi-plain-source', [
      JSON.stringify({ type: 'user', uuid: 'user-1', message: { content: [{ type: 'text', text: '开始' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'assistant-keep', message: { content: [{ type: 'text', text: '保留' }] } }),
    ])

    const forked = await manager.forkAgentSession({ sessionId: 'pi-plain-source', upToMessageUuid: 'assistant-keep' })

    expect(forked.starred).toBeUndefined()
  })

  test('Given rewind excludes transcript and artifact entries When rewinding Then keeps only valid retained assistant bindings', async () => {
    const piSessionFile = join(tempHome, '.pi-source-rewind.jsonl')
    writeFileSync(piSessionFile, '', 'utf-8')
    writeAgentSessionsIndex([{
      id: 'pi-rewind-source', title: 'Pi rewind', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1,
      agentRuntime: 'pi', sdkSessionId: 'pi-source-session', piSessionFile,
      piEntryBindings: {
        'assistant-keep': 'entry-keep',
        'assistant-stale': 'entry-stale',
        'assistant-alias': 'entry-keep',
        'assistant-broken': 'missing-entry',
      },
    }])
    writeAgentSessionJsonl('pi-rewind-source', [
      JSON.stringify({ type: 'user', uuid: 'user-1', message: { content: [{ type: 'text', text: '开始' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'assistant-keep', message: { content: [{ type: 'text', text: '保留' }] } }),
      JSON.stringify({ type: 'user', uuid: 'user-after', message: { content: [{ type: 'text', text: '后续' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'assistant-stale', message: { content: [{ type: 'text', text: '丢弃' }] } }),
    ])

    const { remainingMessages, retainedAssistantUuids, droppedMessages } = await manager.rewindPiAgentSession('pi-rewind-source', 'assistant-keep')

    expect(remainingMessages).toBe(2)
    expect([...retainedAssistantUuids]).toEqual(['assistant-keep'])
    expect(manager.getAgentSessionMeta('pi-rewind-source')?.piEntryBindings).toEqual({ 'assistant-keep': 'entry-keep' })
    expect(manager.getAgentSessionSDKMessages('pi-rewind-source').map((message) => (message as { uuid?: string }).uuid))
      .toEqual(['user-1', 'assistant-keep'])
    // 撤销回退要拿到被丢弃那段消息，才能对没有快照的文件逆向重放历史 Edit。
    expect(droppedMessages.map((message) => (message as { uuid?: string }).uuid)).toEqual(['user-after', 'assistant-stale'])

    const firstVersion = manager.getAgentSessionMeta('pi-rewind-source')?.rewindUndoStack?.[0]
    expect(firstVersion?.prevSdkSessionId).toBe('pi-source-session')
    expect(firstVersion?.prevPiEntryBindings?.['assistant-keep']).toBe('entry-keep')
    // 备份文件按 rewindUndoId 命名，不再共用 latest.jsonl；旧的单槽不再写新值
    expect(firstVersion?.backupPath).toBe(join(tempHome, '.proma', 'agent-rewind-backups', 'pi-rewind-source', `${firstVersion?.rewindUndoId}.jsonl`))
    expect(existsSync(firstVersion!.backupPath)).toBe(true)
    expect(manager.getAgentSessionMeta('pi-rewind-source')?.rewindUndo).toBeUndefined()

    // 版本栈：再回退一次不再覆盖上一版，栈里两个版本各自的备份文件都还在，数据层查得到历史版本。
    const beforeCreatedAt = firstVersion?.createdAt
    manager.updateAgentSessionMeta('pi-rewind-source', {
      sdkSessionId: 'pi-source-session',
      piEntryBindings: { 'assistant-keep': 'entry-keep', 'assistant-stale': 'entry-stale' },
    })
    writeAgentSessionJsonl('pi-rewind-source', [
      JSON.stringify({ type: 'user', uuid: 'user-1', message: { content: [{ type: 'text', text: '第一问' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'assistant-keep', message: { content: [{ type: 'text', text: '第一答' }] } }),
      JSON.stringify({ type: 'user', uuid: 'user-after', message: { content: [{ type: 'text', text: '后续' }] } }),
    ])
    const second = await manager.rewindPiAgentSession('pi-rewind-source', 'assistant-keep')
    expect(second.remainingMessages).toBe(2)
    const stack = manager.getAgentSessionMeta('pi-rewind-source')?.rewindUndoStack ?? []
    expect(stack).toHaveLength(2)
    expect(stack[0]!.backupPath).not.toBe(firstVersion?.backupPath)
    expect(stack[0]!.prevPiEntryBindings?.['assistant-keep']).toBe('entry-keep')
    expect(stack[0]!.createdAt).toBeGreaterThanOrEqual(beforeCreatedAt ?? 0)
    expect(existsSync(stack[0]!.backupPath)).toBe(true)
    expect(existsSync(stack[1]!.backupPath)).toBe(true)

    // 撤销：只撤栈顶，整份覆回消息 JSONL，回填回退前 Pi 衔接三元组，剩下的版本留在栈里可查。
    const undone = manager.undoRewindPiAgentSession('pi-rewind-source')
    expect(undone.remainingMessages).toBe(3)
    expect(undone.remainingUndoCount).toBe(1)
    expect(manager.getAgentSessionSDKMessages('pi-rewind-source').map((message) => (message as { uuid?: string }).uuid))
      .toEqual(['user-1', 'assistant-keep', 'user-after'])
    expect(existsSync(stack[0]!.backupPath)).toBe(false)
    expect(manager.getAgentSessionMeta('pi-rewind-source')?.rewindUndoStack?.map((version) => version.backupPath))
      .toEqual([stack[1]!.backupPath])

    // 再撤一次回到更早那一版（默认只撤栈顶，这一次栈顶就是第一次回退）
    const undoneAgain = manager.undoRewindPiAgentSession('pi-rewind-source')
    expect(undoneAgain.remainingMessages).toBe(4)
    expect(undoneAgain.remainingUndoCount).toBe(0)
    expect(manager.getAgentSessionMeta('pi-rewind-source')?.rewindUndoStack).toEqual([])
    expect(() => manager.undoRewindPiAgentSession('pi-rewind-source')).toThrow('没有可撤销的回退操作')
  })

  test('Given 旧会话只有单槽 rewindUndo When 撤销回退 Then 折进版本栈当作唯一一条且迁移幂等', () => {
    const backupPath = join(tempHome, '.proma', 'agent-rewind-backups', 'legacy-undo', 'latest.jsonl')
    mkdirSync(join(tempHome, '.proma', 'agent-rewind-backups', 'legacy-undo'), { recursive: true })
    writeFileSync(backupPath, [
      JSON.stringify({ type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: '一' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'a1', message: { content: [{ type: 'text', text: '二' }] } }),
    ].map((line) => `${line}\n`).join(''), 'utf-8')
    writeAgentSessionsIndex([{
      id: 'legacy-undo', title: '旧单槽会话', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1,
      agentRuntime: 'pi', sdkSessionId: 'legacy-session',
      rewindUndo: { backupPath, prevSdkSessionId: 'legacy-session', createdAt: 5 },
    }])
    writeAgentSessionJsonl('legacy-undo', [
      JSON.stringify({ type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: '一' }] } }),
    ])

    const undone = manager.undoRewindPiAgentSession('legacy-undo')
    expect(undone.remainingMessages).toBe(2)
    expect(undone.remainingUndoCount).toBe(0)
    expect(manager.getAgentSessionSDKMessages('legacy-undo').map((message) => (message as { uuid?: string }).uuid))
      .toEqual(['u1', 'a1'])
    expect(manager.getAgentSessionMeta('legacy-undo')?.sdkSessionId).toBe('legacy-session')
    // 迁移只读一次：单槽与栈都清空，重复撤销只报错不再回滚
    expect(manager.getAgentSessionMeta('legacy-undo')?.rewindUndo).toBeUndefined()
    expect(manager.getAgentSessionMeta('legacy-undo')?.rewindUndoStack).toEqual([])
    expect(() => manager.undoRewindPiAgentSession('legacy-undo')).toThrow('没有可撤销的回退操作')
  })

  test('Given 撤销栈已有 10 个版本 When 再压入一个 Then 最旧版本连同备份与仅它引用的 blob 一起清掉', async () => {
    const { getAgentFileSnapshotsDir, getAgentRewindBackupsDir } = await import('./config-paths')
    const sessionId = 'undo-stack-trim'
    const snapshotDir = getAgentFileSnapshotsDir(sessionId)
    const blobDir = join(snapshotDir, 'blobs')
    mkdirSync(blobDir, { recursive: true })
    const blobName = (content: string): string => createHash('sha1').update(content).digest('hex')
    const onlyOldest = blobName('只被最旧那一版引用')
    const shared = blobName('别的地方还在用')
    writeFileSync(join(blobDir, `${onlyOldest}.bin`), '只被最旧那一版引用', 'utf-8')
    writeFileSync(join(blobDir, `${shared}.bin`), '别的地方还在用', 'utf-8')

    const backupsDir = getAgentRewindBackupsDir(sessionId)
    const versions = Array.from({ length: 11 }, (_, index) => ({
      rewindUndoId: `v${index}`,
      backupPath: join(backupsDir, `v${index}.jsonl`),
      createdAt: index,
    }))
    for (const version of versions) writeFileSync(version.backupPath, '', 'utf-8')
    // 最旧那版的恢复日志同时引用两个 blob；留在栈里的那版只引用共享 blob。
    writeFileSync(join(snapshotDir, 'restore-journal-v10.jsonl'), `${JSON.stringify({
      seq: 1, filePath: join(tempHome, 'probe.txt'), existed: true, blob: onlyOldest, afterBlob: shared,
    })}\n`, 'utf-8')
    writeFileSync(join(snapshotDir, 'restore-journal-v9.jsonl'), `${JSON.stringify({
      seq: 1, filePath: join(tempHome, 'probe.txt'), existed: true, blob: shared, afterBlob: shared,
    })}\n`, 'utf-8')

    const kept = manager.trimRewindUndoStack(sessionId, versions)
    expect(kept.map((version) => version.rewindUndoId))
      .toEqual(['v0', 'v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7', 'v8', 'v9'])
    expect(existsSync(versions[10]!.backupPath)).toBe(false)
    expect(existsSync(versions[0]!.backupPath)).toBe(true)
    expect(existsSync(join(snapshotDir, 'restore-journal-v10.jsonl'))).toBe(false)
    expect(existsSync(join(snapshotDir, 'restore-journal-v9.jsonl'))).toBe(true)
    // 只被挤出那版引用的 blob 一起清掉；别的版本还在用的必须留着
    expect(existsSync(join(blobDir, `${onlyOldest}.bin`))).toBe(false)
    expect(existsSync(join(blobDir, `${shared}.bin`))).toBe(true)
  })
})

describe('Agent 会话引用 prompt', () => {
  test('Given 用户显式引用跨工作区会话 When 构建发送 prompt Then 保留该会话上下文', () => {
    writeAgentSessionsIndex([
      { id: 'current-session', title: '当前工作区会话', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1 },
      { id: 'other-workspace-session', title: '其他工作区会话', workspaceId: 'workspace-b', createdAt: 2, updatedAt: 2 },
    ])

    const processWithResourcesPath = process as NodeJS.Process & { resourcesPath?: string }
    const originalResourcesPath = processWithResourcesPath.resourcesPath
    processWithResourcesPath.resourcesPath = tempHome
    try {
      const prompt = contextPrompt.buildReferencedSessionsPrompt(
        'current-session',
        ['other-workspace-session'],
      )

      expect(prompt).toContain('id="other-workspace-session"')
      expect(prompt).toContain('title="其他工作区会话"')
      expect(prompt).not.toContain('同工作区')
    } finally {
      Object.defineProperty(processWithResourcesPath, 'resourcesPath', {
        value: originalResourcesPath,
        configurable: true,
        writable: true,
      })
    }
  })
})

describe('Agent 会话删除墓碑', () => {
  test('Given 已删除会话的晚到 SDK 输出 When 追加 Then 不重新创建 transcript', () => {
    const id = 'deleted-session-late-output'
    writeAgentSessionsIndex([{ id, title: '待删除会话', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1 }])
    writeAgentSessionJsonl(id, [JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: '原始消息' }] } })])

    manager.markAgentSessionDeleting(id)
    manager.deleteAgentSession(id)
    manager.appendSDKMessages(id, [{ type: 'result', subtype: 'success' } as never])

    expect(manager.getAgentSessionMeta(id)).toBeUndefined()
    expect(existsSync(join(tempHome, '.proma', 'agent-sessions', `${id}.jsonl`))).toBe(false)
  })
})

describe('Agent 会话自动归档', () => {
  test('Given 普通、星标、置顶与草稿会话同时超过阈值 When 自动归档 Then 只有普通会话被归档', () => {
    const stale = Date.now() - 30 * 86_400_000
    writeAgentSessionsIndex([
      { id: 'plain', title: '普通会话', workspaceId: 'workspace-a', createdAt: 0, updatedAt: stale },
      { id: 'starred', title: '星标会话', workspaceId: 'workspace-a', createdAt: 0, updatedAt: stale, starred: true },
      { id: 'pinned', title: '置顶会话', workspaceId: 'workspace-a', createdAt: 0, updatedAt: stale, pinned: true },
      { id: 'draft', title: '草稿会话', workspaceId: 'workspace-a', createdAt: 0, updatedAt: stale, isDraft: true },
    ])

    const archivedCount = manager.autoArchiveAgentSessions(7)

    // 星标是用户显式留下的长期入口，与置顶、草稿一样不参与自动归档。
    expect(archivedCount).toBe(1)
    const sessions = manager.listAgentSessions()
    expect(sessions.find((s) => s.id === 'plain')?.archived).toBe(true)
    expect(sessions.find((s) => s.id === 'starred')?.archived).toBeFalsy()
    expect(sessions.find((s) => s.id === 'pinned')?.archived).toBeFalsy()
    expect(sessions.find((s) => s.id === 'draft')?.archived).toBeFalsy()
  })

  test('Given 会话未超时 When 自动归档 Then 不改动任何会话', () => {
    const recent = Date.now()
    writeAgentSessionsIndex([
      { id: 'fresh', title: '新鲜会话', workspaceId: 'workspace-a', createdAt: recent, updatedAt: recent },
    ])

    expect(manager.autoArchiveAgentSessions(7)).toBe(0)
    expect(manager.listAgentSessions().find((s) => s.id === 'fresh')?.archived).toBeFalsy()
  })
})

describe('Agent 会话历史分页读取', () => {
  function writeSDKJsonl(sessionId: string, groups: number): void {
    const rows: string[] = []
    for (let g = 0; g < groups; g++) {
      rows.push(JSON.stringify({ type: 'user', uuid: `u-${g}`, message: { content: [{ type: 'text', text: `用户消息 ${g}` }] } }))
      rows.push(JSON.stringify({ type: 'assistant', uuid: `a-${g}`, message: { content: [{ type: 'text', text: `助手回复 ${g}` }] }, stop_reason: 'end_turn' }))
    }
    writeAgentSessionJsonl(sessionId, rows)
  }

  test('Given 8 组消息 When 初始加载（beforeGroupIndex=0）Then 返回最新 5 组且 startGroupIndex=3', () => {
    writeSDKJsonl('page-8', 8)
    const page = manager.getAgentSessionSDKMessagesPage('page-8', { groupCount: 5 })
    expect(page.totalGroups).toBe(8)
    expect(page.startGroupIndex).toBe(3)
    expect(page.messages.length).toBe(10) // 5 组 × 2 条
    const firstUser = page.messages[0] as { type: string; message: { content: Array<{ text: string }> } }
    expect(firstUser.type).toBe('user')
    expect(firstUser.message.content[0]!.text).toBe('用户消息 3')
  })

  test('Given 8 组消息 When 初始加载 groupCount 超过总组数 Then 返回全部组', () => {
    writeSDKJsonl('page-8', 8)
    const page = manager.getAgentSessionSDKMessagesPage('page-8', { groupCount: 100 })
    expect(page.startGroupIndex).toBe(0)
    expect(page.messages.length).toBe(16)
  })

  test('Given 8 组消息 When 差量加载 beforeGroupIndex=3 Then 返回第 0~2 组（3 组）', () => {
    writeSDKJsonl('page-8', 8)
    const page = manager.getAgentSessionSDKMessagesPage('page-8', { beforeGroupIndex: 3, groupCount: 5 })
    expect(page.startGroupIndex).toBe(0)
    expect(page.totalGroups).toBe(8)
    expect(page.messages.length).toBe(6) // 3 组 × 2 条
    const firstUser = page.messages[0] as { type: string; message: { content: Array<{ text: string }> } }
    expect(firstUser.message.content[0]!.text).toBe('用户消息 0')
  })

  test('Given 8 组消息 When 差量加载 beforeGroupIndex=1 Then 返回第 0 组', () => {
    writeSDKJsonl('page-8', 8)
    const page = manager.getAgentSessionSDKMessagesPage('page-8', { beforeGroupIndex: 1, groupCount: 5 })
    expect(page.startGroupIndex).toBe(0)
    expect(page.messages.length).toBe(2)
  })

  test('Given 8 组消息 When 差量加载 beforeGroupIndex=0（等价初始加载）Then 返回最新组', () => {
    writeSDKJsonl('page-8', 8)
    const page = manager.getAgentSessionSDKMessagesPage('page-8', { beforeGroupIndex: 0, groupCount: 5 })
    expect(page.startGroupIndex).toBe(3)
    expect(page.messages.length).toBe(10)
  })

  test('Given 会话文件不存在 When 读取分页 Then 返回空结果', () => {
    const page = manager.getAgentSessionSDKMessagesPage('nonexistent', { groupCount: 5 })
    expect(page.messages).toEqual([])
    expect(page.startGroupIndex).toBe(0)
    expect(page.totalGroups).toBe(0)
  })

  test('Given 空会话文件 When 读取分页 Then 返回空结果', () => {
    writeAgentSessionJsonl('empty', [])
    const page = manager.getAgentSessionSDKMessagesPage('empty', { groupCount: 5 })
    expect(page.messages).toEqual([])
    expect(page.totalGroups).toBe(0)
  })

  test('Given 单组消息 When 初始加载 Then 返回该组', () => {
    writeSDKJsonl('single', 1)
    const page = manager.getAgentSessionSDKMessagesPage('single', { groupCount: 5 })
    expect(page.startGroupIndex).toBe(0)
    expect(page.totalGroups).toBe(1)
    expect(page.messages.length).toBe(2)
  })
})

describe('Pi artifact 路径回填迁移', () => {
  test('Given 索引存搬家前的旧绝对路径 When 启动迁移 Then 只改写 piSessionFile 且重复运行 0 改写', () => {
    const originalConfigDir = process.env.PROMA_CONFIG_DIR
    delete process.env.PROMA_CONFIG_DIR
    try {
      const indexPath = join(tempHome, '.proma', 'agent-sessions.json')
      const sessionsDir = join(tempHome, '.proma', 'sdk-config', 'sessions')
      mkdirSync(sessionsDir, { recursive: true })
      const artifactName = '2026-12-08T02-03-52-188Z_01a25364.jsonl'
      writeFileSync(join(sessionsDir, artifactName), '', 'utf-8')
      const legacyDir = join(tempHome, '.proma-legacy', 'sdk-config', 'sessions')
      const validPath = join(sessionsDir, 'valid.jsonl')
      writeFileSync(validPath, '', 'utf-8')
      writeAgentSessionsIndex([
        {
          id: 'pi-stale', title: '旧路径会话', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1,
          agentRuntime: 'pi', sdkSessionId: 'pi-stale-session',
          piSessionFile: join(legacyDir, artifactName),
          piEntryBindings: { 'assistant-1': 'entry-1' },
        },
        {
          id: 'pi-valid', title: '有效路径会话', workspaceId: 'workspace-a', createdAt: 2, updatedAt: 2,
          agentRuntime: 'pi', sdkSessionId: 'pi-valid-session', piSessionFile: validPath,
        },
        {
          id: 'pi-lost', title: 'artifact 真丢了', workspaceId: 'workspace-a', createdAt: 3, updatedAt: 3,
          agentRuntime: 'pi', sdkSessionId: 'pi-lost-session',
          piSessionFile: join(legacyDir, 'gone.jsonl'),
        },
        { id: 'no-artifact', title: '无 artifact 会话', workspaceId: 'workspace-a', createdAt: 4, updatedAt: 4 },
      ])
      // 先触发既有索引迁移并落盘，之后文件内容变化只应来自 piSessionFile 回填。
      manager.listAgentSessions()
      const beforeRaw = readFileSync(indexPath, 'utf-8')
      const before = JSON.parse(beforeRaw) as { sessions: Array<Record<string, unknown>> }
      expect(before.sessions.length).toBe(4)

      const first = manager.migrateStalePiSessionFilePaths()

      expect(first).toEqual({ rewritten: 1, missed: 1 })
      expect(manager.getAgentSessionMeta('pi-stale')?.piSessionFile).toBe(join(sessionsDir, artifactName))
      expect(manager.getAgentSessionMeta('pi-valid')?.piSessionFile).toBe(validPath)
      expect(manager.getAgentSessionMeta('pi-lost')?.piSessionFile).toBe(join(legacyDir, 'gone.jsonl'))

      const afterRaw = readFileSync(indexPath, 'utf-8')
      const after = JSON.parse(afterRaw) as { sessions: Array<Record<string, unknown>> }
      expect(after.sessions.find((session) => session.id === 'no-artifact'))
        .toEqual(before.sessions.find((session) => session.id === 'no-artifact'))
      expect(after.sessions.find((session) => session.id === 'pi-valid'))
        .toEqual(before.sessions.find((session) => session.id === 'pi-valid'))
      const staleBefore = before.sessions.find((session) => session.id === 'pi-stale')!
      const staleAfter = after.sessions.find((session) => session.id === 'pi-stale')!
      expect(Object.keys(staleAfter).sort()).toEqual(Object.keys(staleBefore).sort())
      expect(staleAfter.piSessionFile).toBe(join(sessionsDir, artifactName))
      expect(staleAfter.piEntryBindings).toEqual(staleBefore.piEntryBindings)

      const second = manager.migrateStalePiSessionFilePaths()

      expect(second).toEqual({ rewritten: 0, missed: 1 })
      expect(readFileSync(indexPath, 'utf-8')).toBe(afterRaw)
    } finally {
      if (originalConfigDir === undefined) {
        delete process.env.PROMA_CONFIG_DIR
      } else {
        process.env.PROMA_CONFIG_DIR = originalConfigDir
      }
    }
  })
})
