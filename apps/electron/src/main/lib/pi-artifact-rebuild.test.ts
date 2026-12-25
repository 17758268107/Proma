import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import type { SDKMessage } from '@proma/shared'
import { convertSDKMessageToPi, piSessionDir, rebuildPiSessionArtifact } from './pi-artifact-rebuild'

const originalConfigDir = process.env.PROMA_CONFIG_DIR

let tempDir: string
let configDir: string
let messagesPath: string
const cwd = process.cwd()

/** Proma JSONL 里一轮真实形状：assistant 带 thinking/text/tool_use，toolResult 落成 user。 */
const messages: SDKMessage[] = [
  { type: 'user', uuid: 'u-prompt', message: { content: [{ type: 'text', text: '读一下 a.ts' }] }, session_id: 's1' } as unknown as SDKMessage,
  {
    type: 'assistant',
    uuid: 'u-a1',
    message: {
      content: [
        { type: 'thinking', thinking: '先读文件' },
        { type: 'text', text: '我来看一下' },
        { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'a.ts' } },
      ],
      model: 'claude-sonnet-5',
      stop_reason: 'toolUse',
    },
    session_id: 's1',
  } as unknown as SDKMessage,
  {
    type: 'user',
    uuid: 'u-result',
    message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'file body', is_error: false }] },
    session_id: 's1',
  } as unknown as SDKMessage,
  // Proma 会为同一次提问同时写自己的 user 消息和 Pi 的 user 投影，重建时只保留一条。
  { type: 'user', uuid: 'u-prompt-dup', message: { content: [{ type: 'text', text: '读一下 a.ts' }] }, session_id: 's1' } as unknown as SDKMessage,
  {
    type: 'assistant',
    uuid: 'u-a2',
    message: { content: [{ type: 'text', text: '读完了' }], model: 'claude-sonnet-5', stop_reason: 'end_turn' },
    session_id: 's1',
  } as unknown as SDKMessage,
  { type: 'result', subtype: 'success', session_id: 's1' } as unknown as SDKMessage,
]

beforeAll(() => {
  tempDir = mkdtempSync(join(os.tmpdir(), 'proma-pi-rebuild-'))
  configDir = join(tempDir, 'config')
  mkdirSync(join(configDir, 'sdk-config', 'sessions'), { recursive: true })
  process.env.PROMA_CONFIG_DIR = configDir
  messagesPath = join(tempDir, 'session.jsonl')
  writeFileSync(messagesPath, messages.map((m) => JSON.stringify(m)).join('\n') + '\n', 'utf-8')
})

afterAll(() => {
  if (originalConfigDir === undefined) delete process.env.PROMA_CONFIG_DIR
  else process.env.PROMA_CONFIG_DIR = originalConfigDir
  rmSync(tempDir, { recursive: true, force: true })
})

describe('Proma SDKMessage → Pi Message 转换', () => {
  test('assistant 丢掉无签名 thinking，保留 text 与 toolCall 的原始 id', () => {
    const toolNames = new Map<string, string>()
    const pi = convertSDKMessageToPi(messages[1]!, toolNames)
    expect(pi?.role).toBe('assistant')
    const blocks = pi?.content as Array<Record<string, unknown>>
    expect(blocks.map((block) => block.type)).toEqual(['text', 'toolCall'])
    expect(blocks[1]?.id).toBe('toolu_1')
    expect(blocks[1]?.name).toBe('Read')
    expect(blocks[1]?.arguments).toEqual({ file_path: 'a.ts' })
    expect(pi?.model).toBe('claude-sonnet-5')
    expect(pi?.stopReason).toBe('toolUse')
    expect(toolNames.get('toolu_1')).toBe('Read')
  })

  test('tool_result 转成 toolResult 并回指同一个 tool call id', () => {
    const toolNames = new Map<string, string>([['toolu_1', 'Read']])
    const pi = convertSDKMessageToPi(messages[2]!, toolNames)
    expect(pi?.role).toBe('toolResult')
    expect(pi?.toolCallId).toBe('toolu_1')
    expect(pi?.toolName).toBe('Read')
    expect(pi?.isError).toBe(false)
    expect(pi?.content).toEqual([{ type: 'text', text: 'file body' }])
  })

  test('未知 stop_reason 收敛为 stop，system/result 不重建', () => {
    const toolNames = new Map<string, string>()
    const pi = convertSDKMessageToPi(
      { type: 'assistant', uuid: 'u', message: { content: [{ type: 'text', text: 'x' }], stop_reason: 'whatever' } } as unknown as SDKMessage,
      toolNames,
    )
    expect(pi?.stopReason).toBe('stop')
    expect(convertSDKMessageToPi(messages[5]!, toolNames)).toBeNull()
  })

  test('空文本 user 与无有效块的 assistant 不产生 entry', () => {
    const toolNames = new Map<string, string>()
    expect(convertSDKMessageToPi({ type: 'user', uuid: 'u', message: { content: [{ type: 'text', text: '   ' }] } } as unknown as SDKMessage, toolNames)).toBeNull()
    expect(convertSDKMessageToPi({ type: 'assistant', uuid: 'u', message: { content: [{ type: 'thinking', thinking: '仅思考' }] } } as unknown as SDKMessage, toolNames)).toBeNull()
  })
})

describe('从 Proma JSONL 重建 Pi artifact', () => {
  test('重建出的 artifact 自洽，映射可用，且能像回退那样分叉', async () => {
    const sdk = await import('@earendil-works/pi-coding-agent')
    if (typeof sdk.SessionManager?.create !== 'function' || typeof sdk.SessionManager?.open !== 'function') {
      // agent-session-manager.test.ts 用 mock.module 打了桩，同进程内跨文件生效；
      // 全量跑时拿不到真 SessionManager，此用例只能在单文件运行时做端到端校验。
      console.warn('[pi-artifact-rebuild] 跳过端到端重建：SessionManager 被同进程的测试 mock 覆盖')
      return
    }

    const rebuilt = await rebuildPiSessionArtifact({ messagesPath, cwd })

    expect(existsSync(rebuilt.sessionFile)).toBe(true)
    // user + assistant + toolResult + assistant：重复的那条 user 被去重。
    expect(rebuilt.entryCount).toBe(4)
    expect(Object.keys(rebuilt.bindings).sort()).toEqual(['u-a1', 'u-a2'])

    const manager = sdk.SessionManager.open(rebuilt.sessionFile, piSessionDir(), cwd)
    expect(manager.getEntries()).toHaveLength(4)
    const context = manager.buildSessionContext()
    expect(context.messages.map((message) => message.role)).toEqual(['user', 'assistant', 'toolResult', 'assistant'])

    const assistantBlocks = (context.messages[1] as unknown as { content: Array<Record<string, unknown>> }).content
    const toolCall = assistantBlocks.find((block) => block.type === 'toolCall')
    const toolResult = context.messages[2] as unknown as { toolCallId: string }
    expect(toolCall?.id).toBe('toolu_1')
    expect(toolResult.toolCallId).toBe('toolu_1')

    // 回退的本质动作：从第一轮 assistant 的 entry 导出新 branch。
    const branchFile = manager.createBranchedSession(rebuilt.bindings['u-a1']!)
    expect(branchFile).toBeTruthy()
    expect(existsSync(branchFile!)).toBe(true)
    const branch = sdk.SessionManager.open(branchFile!, piSessionDir(), cwd)
    expect(branch.buildSessionContext().messages.map((message) => message.role)).toEqual(['user', 'assistant'])

    expect(rebuilt.sessionFile.startsWith(join(configDir, 'sdk-config', 'sessions'))).toBe(true)
    expect(readFileSync(rebuilt.sessionFile, 'utf-8').split('\n')[0]).toContain('"type":"session"')
  })
})
