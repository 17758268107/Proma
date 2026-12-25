import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

// 这轮四项改造（L2 取回 / L3 中间步 / L5 续扫 / L7 HEAD 候选）在渲染层与服务层的接线。
// 真正的行为用例在各模块的测试文件里，这里只守接线与从真实文案里抽路径的解析。
const viewSource = readFileSync(new URL('../../renderer/components/agent/AgentView.tsx', import.meta.url), 'utf-8')
const preloadSource = readFileSync(new URL('../../preload/index.ts', import.meta.url), 'utf-8')
const orchestratorSource = readFileSync(new URL('./agent-orchestrator.ts', import.meta.url), 'utf-8')

const extractorStart = viewSource.indexOf('function extractRewindPendingTarget(')
const extractorSource = viewSource.slice(extractorStart, viewSource.indexOf('\n}', extractorStart) + 2)
// 函数体从签名那一行的开括号开始（返回类型注解里也有花括号，所以只能在首行里找），到最后的闭括号结束。
const signatureEnd = extractorSource.indexOf('\n')
const extractorBody = extractorSource.slice(extractorSource.slice(0, signatureEnd).lastIndexOf('{') + 1, extractorSource.lastIndexOf('}'))
const extractRewindPendingTarget = new Function(
  `return function (item) { ${extractorBody} }`,
)() as (item: string) => { filePath: string; pendingPath: string } | null

const dirtyReason = 'D:\\repo\\src\\a.ts（这条命令执行前该文件就已有改动，为避免覆盖你的工作，命令前后都没有覆回它；已另存前镜像：D:\\.proma\\snapshots\\s1\\pending\\a-ts-1234567890）'

describe('回退这轮改造的接线', () => {
  test('Given 「命令前已脏」那条未恢复说明 When 抽出可取回的副本路径 Then 原路径与 pending 路径都对', () => {
    const parsed = extractRewindPendingTarget(dirtyReason)
    expect(parsed?.filePath).toBe('D:\\repo\\src\\a.ts')
    expect(parsed?.pendingPath).toBe('D:\\.proma\\snapshots\\s1\\pending\\a-ts-1234567890')
  })

  test('Given 没有 pending 副本的未恢复说明 When 抽路径 Then 抽不出来，不凭空给取回按钮', () => {
    expect(extractRewindPendingTarget('src/a.ts（这条命令之前它已被改过，保守未覆回）')).toBeNull()
    expect(extractRewindPendingTarget('src/pending-notes.md（命令后已被删除）')).toBeNull()
  })

  test('Given L2 的前镜像取回 When 检查渲染层与通道接线 Then 按钮、复制、preload 与 IPC 通道都在位', () => {
    expect(viewSource).toContain('renderRewindPendingActions(')
    expect(viewSource).toContain('window.electronAPI.restorePendingPreImage(sessionId, filePath)')
    expect(viewSource).toContain('navigator.clipboard?.writeText(entry.pendingPath)')
    expect(preloadSource).toContain('restorePendingPreImage: (sessionId: string, filePath: string) => {')
    expect(orchestratorSource).toContain('restorePendingPreImageSnapshot(sessionId, filePath)')
  })

  test('Given L3 的窗口内中间步 When 检查服务层入口 Then 撤销签名可带 toStep 且结果带可用步号', () => {
    expect(orchestratorSource).toContain('async undoRewindSession(sessionId: string, options?: { toStep?: number }): Promise<UndoRewindSessionResult>')
    expect(orchestratorSource).toContain('replayRestoreJournal({ sessionId, cwd, toStep: options.toStep })')
    // 撤销照旧整份撤销：不带 toStep 的调用与清空日志的语义都还在。
    expect(orchestratorSource).toContain('replayRestoreJournal({ sessionId, cwd })')
    expect(orchestratorSource).toContain('clearRestoreJournal(sessionId)')
    // 渲染层只把可用步号写进提示，不摆中间步选择器。
    expect(viewSource).toContain('可回到窗口内中间步（service 层入口')
  })
})
