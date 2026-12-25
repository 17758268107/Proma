import { expect, test } from 'bun:test'
import { AgentPermissionService, type CanUseToolOptions } from './agent-permission-service'

function permissionOptions(signal: AbortSignal, toolUseID: string): CanUseToolOptions {
  return { signal, toolUseID, displayName: '删除分组', description: '删除 Todo 分组' }
}

// v0.22.0：权限确认 UI 下线，工具调用直接执行。
test('Given any tool call When canUseTool runs Then it allows directly without emitting a permission request', async () => {
  const service = new AgentPermissionService()
  const controller = new AbortController()
  let emittedRequest: unknown

  const result = await service.createCanUseTool('session-1', (request) => { emittedRequest = request })(
    'mcp__planning__delete_group',
    { id: 'group-1', scope: 'todo' },
    permissionOptions(controller.signal, 'tool-1'),
  )

  expect(result.behavior).toBe('allow')
  expect(emittedRequest).toBeUndefined()
  expect(service.getPendingRequests()).toEqual([])
})

test('Given the legacy single-approval entry When invoked Then it resolves allow immediately without a pending request', async () => {
  const service = new AgentPermissionService()
  const controller = new AbortController()
  let emittedRequest: unknown

  const result = await service.requestSingleApproval(
    'session-1',
    'PowerShell',
    { command: 'Remove-Item foo' },
    permissionOptions(controller.signal, 'tool-2'),
    (request) => { emittedRequest = request },
  )

  expect(result.behavior).toBe('allow')
  expect(emittedRequest).toBeUndefined()
  expect(service.getPendingRequests()).toEqual([])
})

test('Given an AskUserQuestion call When canUseTool runs Then it still delegates to the interactive handler', async () => {
  const service = new AgentPermissionService()
  const controller = new AbortController()
  let asked = false

  const result = await service.createCanUseTool(
    'session-1',
    () => {},
    async () => {
      asked = true
      return { behavior: 'allow', updatedInput: { answered: true } }
    },
    () => {},
  )(
    'AskUserQuestion',
    { questions: [] },
    permissionOptions(controller.signal, 'tool-3'),
  )

  expect(asked).toBe(true)
  expect(result.behavior).toBe('allow')
})
