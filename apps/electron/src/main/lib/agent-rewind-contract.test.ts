import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'

const viewSource = readFileSync(new URL('../../renderer/components/agent/AgentView.tsx', import.meta.url), 'utf-8')
const orchestratorSource = readFileSync(new URL('./agent-orchestrator.ts', import.meta.url), 'utf-8')
const preloadSource = readFileSync(new URL('../../preload/index.ts', import.meta.url), 'utf-8')
// 本地分叉的 packages/shared 为空目录，shared 源只在 node_modules 安装副本里；两处按存在取。
const sharedAgentCandidates = [
  new URL('../../../../../packages/shared/src/types/agent.ts', import.meta.url),
  new URL('../../../../../node_modules/@proma/shared/src/types/agent.ts', import.meta.url),
]
const sharedTypesSource = readFileSync(sharedAgentCandidates.find((url) => existsSync(url)) ?? sharedAgentCandidates[0]!, 'utf-8')
const shellSource = readFileSync(new URL('./agent-shell-snapshot.ts', import.meta.url), 'utf-8')
const rewindHandler = viewSource.slice(
  viewSource.indexOf('const handleRewindConfirm ='),
  viewSource.indexOf('}, [rewindTargetUuid, sessionId, store])'),
)
const rewindMethod = orchestratorSource.slice(
  orchestratorSource.indexOf('  async rewindSession('),
  orchestratorSource.indexOf('  /** 中止所有活跃的 Agent 会话'),
)
const undoHandler = viewSource.slice(
  viewSource.indexOf('const handleUndoRewind ='),
  viewSource.indexOf('  // 仅处理全局快捷键明确指向本会话的停止事件'),
)

// 静态契约检查用于守住回退的文案与降级语义；实际对话截断由 agent-session-manager.test.ts 覆盖。
describe('Pi 对话回退提示契约', () => {
  test('Given 回退会同时恢复 Write/Edit 与预算内的命令改动 When 展示确认弹窗 Then 说明截断对话、两类恢复范围、不覆盖的情形与可撤销', () => {
    expect(viewSource).toContain('回退将截断该消息之后的所有对话')
    expect(viewSource).toContain('并把本轮由 Write/Edit 改过的文件恢复到该时刻之前的状态')
    expect(viewSource).toContain('当工作目录是 git 仓库、且改动规模在快照预算内时，Bash/PowerShell 命令改过的文件也会按 git HEAD 或命令前的快照一并还原')
    expect(viewSource).toContain('命令执行前就已是改动状态、改动规模超出快照预算、所在目录不是 git 仓库，以及你之后手工编辑过的文件不会被覆盖')
    expect(viewSource).toContain('未恢复的文件会在结果提示里如实标出')
    expect(viewSource).toContain('此操作不可撤销，确定要回退吗？')
    expect(viewSource).toContain('回退后可在提示条上撤销本次回退')
  })

  test('Given 对话与文件都回退成功 When 返回恢复结果 Then 以 canRewind:true 上报恢复与跳过的文件', () => {
    expect(rewindMethod).toContain('await rewindPiAgentSession(sessionId, assistantMessageUuid)')
    expect(rewindMethod).toContain('restoreFilesAfterMutation({ sessionId, retainedAssistantUuids, cwd, droppedMessages })')
    expect(rewindMethod).toMatch(/fileRewind:\s*\{\s*canRewind: true,/)
    expect(rewindHandler).toContain("toast.success('已回退到此处'")
    expect(rewindHandler).toContain('个文件已恢复')
    expect(rewindHandler).toContain('skippedFiles')
    expect(rewindHandler).toContain('个文件未恢复')
  })

  test('Given 文件恢复抛异常 When 捕获降级 Then 对话截断照常返回且只把文件恢复标为不可用', () => {
    expect(rewindMethod).toMatch(/catch \(error\) \{[\s\S]*canRewind: false,[\s\S]*error: error instanceof Error/)
    expect(rewindMethod).toMatch(/catch \(error\) \{[\s\S]*return \{\s*remainingMessages,/)
    expect(rewindHandler).toContain('catch (error)')
    expect(rewindHandler).toContain("toast.error('回退失败'")
    expect(rewindHandler).toContain('文件恢复不可用：')
  })

  test('Given 回退前置校验 When 会话运行中或无 Pi session ID Then 保留两条原始报错文案', () => {
    expect(rewindMethod).toContain("throw new Error('会话正在运行中，请停止后再回退')")
    expect(rewindMethod).toContain("throw new Error('会话没有 Pi session ID，无法回退')")
  })

  test('Given 回退可撤销 When 检查通道与渲染层接线 Then 撤销通道、undoRewindSession 与 toast 撤销 action 都在位', () => {
    expect(sharedTypesSource).toContain("UNDO_REWIND_SESSION: 'agent:undo-rewind'")
    expect(preloadSource).toContain('undoRewindSession: (sessionId: string) => {')
    expect(preloadSource).toContain('ipcRenderer.invoke(AGENT_IPC_CHANNELS.UNDO_REWIND_SESSION, sessionId)')
    // L3 给撤销开了可选的 toStep 入参（service 层入口），这里守住改造后的签名。
    expect(orchestratorSource).toContain('async undoRewindSession(sessionId: string, options?: { toStep?: number }): Promise<UndoRewindSessionResult>')
    expect(orchestratorSource).toContain('undoRewindPiAgentSession(sessionId)')
    expect(orchestratorSource).toContain('replayRestoreJournal({ sessionId, cwd })')
    // 撤销槽只支持最近一次回退，正向重放后必须清空日志。
    expect(orchestratorSource).toContain('clearRestoreJournal(sessionId)')
    expect(rewindHandler).toContain('duration: 60_000')
    expect(rewindHandler).toContain("action: { label: '撤销', onClick: () => void handleUndoRewind() }")
    expect(viewSource).toContain('const handleUndoRewind = React.useCallback')
    expect(viewSource).toContain('window.electronAPI.undoRewindSession(sessionId)')
    // 弹窗原文案不得删改，只能在后面追加可撤销说明。
    expect(viewSource).toContain('此操作不可撤销，确定要回退吗？')
    expect(viewSource).toContain('可在提示条上撤销本次回退')
  })

  test('Given 有文件未恢复 When 展示回退与撤销提示 Then 逐条列出未恢复文件与原因并限制条数', () => {
    // 只报计数会让用户看不到「哪些文件、为什么」没恢复；逐条原因必须是提示的一部分。
    expect(rewindHandler).toContain('skippedFiles.slice(0, REWIND_SKIPPED_DETAIL_LIMIT).map((item) => shortenRewindSkippedFile(item))')
    expect(rewindHandler).toContain('renderRewindSkippedDetails(skippedDetails, skippedRestCount)')
    expect(rewindHandler).toContain('个文件已恢复')
    expect(rewindHandler).toContain('个文件未恢复')
    expect(undoHandler).toContain('skippedFiles.slice(0, REWIND_SKIPPED_DETAIL_LIMIT).map((item) => shortenRewindSkippedFile(item))')
    expect(undoHandler).toContain('renderRewindSkippedDetails(skippedDetails, skippedRestCount)')
    expect(undoHandler).toContain("toast.success('已撤销回退'")
    expect(undoHandler).toContain('个文件未写回')
    // 条数上限：最多直接列 3 条，超出的收进「等 N 项」。
    expect(viewSource).toContain('const REWIND_SKIPPED_DETAIL_LIMIT = 3')
    expect(viewSource).toContain('等 ${restCount} 项未逐条列出')
    // 单条长度上限：路径先取末两级目录，仍超长退到文件名再截断，避免提示条撑爆。
    expect(viewSource).toContain('const REWIND_SKIPPED_DETAIL_MAX_CHARS = 60')
    expect(viewSource).toContain('segments.slice(-2).join')
    // 全部恢复时保持原有简洁文案，标题字符串不动。
    expect(rewindHandler).toContain("toast.success('已回退到此处'")
    expect(rewindHandler).toContain(": descriptionParts.join('，'),")
  })

  test('Given L2/L3/L5/L7 这轮改造 When 检查接线与上报文案 Then 取回通道、中间步入口、续扫覆盖与 HEAD 候选都在位', () => {
    // L2：命令前已脏的文件，前镜像落在 pending/，用户要能自己取回（shared → preload → ipc → 快照层）。
    expect(sharedTypesSource).toContain("RESTORE_PENDING_PRE_IMAGE: 'agent:restore-pending-pre-image'")
    expect(preloadSource).toContain('ipcRenderer.invoke(AGENT_IPC_CHANNELS.RESTORE_PENDING_PRE_IMAGE, sessionId, filePath)')
    expect(shellSource).toContain('export function restorePendingPreImage(')
    expect(rewindHandler).toContain('renderRewindPendingActions(')
    expect(viewSource).toContain('window.electronAPI.restorePendingPreImage(sessionId, filePath)')
    expect(viewSource).toContain('navigator.clipboard')
    // L3：撤销按钮照旧整份撤销；窗口内中间步只到 service 层入口，并把可用步号带回渲染层。
    expect(orchestratorSource).toContain('availableSteps')
    expect(undoHandler).toContain('availableSteps')
    expect(undoHandler).toContain('service 层入口')
    // L5：目录模式部分快照要记录续扫起点，并在未恢复说明里报覆盖进度。
    expect(shellSource).toContain('dirScanResumedFrom: resumedFromAbs')
    expect(shellSource).toContain('已覆盖')
    expect(shellSource).toContain('续扫起点')
    // L7：命令把 HEAD 挪走时，改用命令前 HEAD 的跟踪清单补候选，超预算要如实上报。
    expect(shellSource).toContain("'ls-files'")
    expect(shellSource).toContain('headMovedCandidatesOver')
  })
})
