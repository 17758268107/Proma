import { createHash } from 'node:crypto'
import { ToolSchema } from '@modelcontextprotocol/sdk/types.js'

/**
 * MCP 工具参数校验 / 结构兼容（0.25.62 差集 · D9）
 *
 * 官方在 0.25.62 用 ValidatingMcpClient 覆写 Client.request 拦截 tools/list。
 * 本地 MCP SDK 为 1.29（zod v4），其 request 泛型与内部 safeParse 不便逐行复刻，
 * 因此这里把「真正的逻辑」抽成独立函数：模型别名规范化（64 字符 + hash 截断）、
 * 入参 schema 修复、工具列表体检。调用方在 listTools 之后就地调用即可，行为等价。
 */

export interface McpToolDiagnostics {
  /** 被修复的工具数（含工具名规范化）。 */
  repaired: number
  /** 被跳过的无效工具数。 */
  skipped: number
  /** 前若干条明细（"工具名：原因"）。 */
  details: string[]
}

const TYPES = new Set(['array', 'boolean', 'integer', 'null', 'number', 'object', 'string'])
const MAP_KEYS = ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas'] as const
const SINGLE_KEYS = [
  'additionalProperties',
  'additionalItems',
  'unevaluatedProperties',
  'unevaluatedItems',
  'contains',
  'propertyNames',
  'not',
  'if',
  'then',
  'else',
  'contentSchema',
] as const
const LIST_KEYS = ['allOf', 'anyOf', 'oneOf', 'prefixItems'] as const

/** schema 结构不合法；携带定位片段用于诊断文案。 */
export class SchemaIssue extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 把任意字符串规范成 model 允许的工具名片段（[A-Za-z0-9_]、不以数字开头）。 */
export function normalizeToolSegment(segment: string): string {
  const normalized = segment.replace(/[^A-Za-z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '')
  if (!normalized) return 'unnamed'
  return /^[A-Za-z_]/.test(normalized) ? normalized : `_${normalized}`
}

/**
 * 生成 mcp__<server>__<tool> 形式的模型工具别名；超过 64 字符时用 sha256 后缀截断，
 * 保证唯一且合法。repaired 标记原始工具名是否含非法字符（被规范化）。
 */
export function modelAlias(serverName: string, toolName: string): { name: string; repaired: boolean } {
  const server = normalizeToolSegment(serverName)
  const tool = normalizeToolSegment(toolName)
  const alias = `mcp__${server}__${tool}`
  if (alias.length <= 64) return { name: alias, repaired: /[^a-zA-Z0-9_-]/.test(toolName) }
  const suffix = createHash('sha256').update(JSON.stringify([serverName, toolName])).digest('hex').slice(0, 12)
  const prefix = `mcp__${server.slice(0, 22).replace(/_+$/, '')}__`
  const budget = 64 - prefix.length - suffix.length - 1
  return { name: `${prefix}${tool.slice(0, budget).replace(/_+$/, '')}_${suffix}`, repaired: true }
}

export function mcpToolName(serverName: string, toolName: string): string {
  return modelAlias(serverName, toolName).name
}

/**
 * 递归修复常见「能被 MCP 接受但 zod/JSON Schema 校验器不认」的入参 schema 结构，就地改写。
 * 抛 SchemaIssue 表示无法修复。返回修复动作描述列表。
 */
export function checkInput(input: unknown): string[] {
  const repairs = new Set<string>()
  let remaining = 10_000

  function visit(node: unknown, depth: number): void {
    if (--remaining < 0 || depth > 64) throw new SchemaIssue('嵌套或节点数超限')
    if (typeof node === 'boolean') return
    if (!isRecord(node)) throw new SchemaIssue('schema')

    if (node.type === 'Map<String, Any>' || node.type === 'Map<String,Any>') {
      node.type = 'object'
      if (!('additionalProperties' in node)) node.additionalProperties = true
      repairs.add('已将 Map 参数修正为对象')
    }

    if (node.type === 'array' && isRecord(node.items) && node.items.type === 'any' && Object.keys(node.items).length === 1) {
      node.items = {}
      repairs.add('已修正数组元素的 any 类型')
    }

    const properties = node.properties
    if (node.type === 'object' && isRecord(properties) && Array.isArray(properties.required)) {
      const misplaced = properties.required as unknown[]
      if (
        'required' in node
        || !misplaced.length
        || !misplaced.every((key) => typeof key === 'string' && key !== 'required' && Object.hasOwn(properties, key))
      ) {
        throw new SchemaIssue('required')
      }
      node.required = misplaced
      delete properties.required
      repairs.add('已修正 required 的层级')
    }

    if ('type' in node) {
      const types = Array.isArray(node.type) ? node.type : [node.type]
      if (
        !types.length
        || !types.every((t) => typeof t === 'string' && TYPES.has(t))
        || new Set(types).size !== types.length
      ) {
        throw new SchemaIssue('type')
      }
    }

    const required = node.required
    if (
      'required' in node
      && (!Array.isArray(required) || !required.every((key) => typeof key === 'string') || new Set(required).size !== required.length)
    ) {
      throw new SchemaIssue('required')
    }
    if ('enum' in node && !Array.isArray(node.enum)) throw new SchemaIssue('enum')
    if ('$ref' in node && typeof node.$ref !== 'string') throw new SchemaIssue('$ref')

    const child = (value: unknown): void => visit(value, depth + 1)
    for (const key of MAP_KEYS) {
      if (!(key in node)) continue
      const map = node[key]
      if (!isRecord(map)) throw new SchemaIssue(key)
      Object.values(map).forEach(child)
    }
    for (const key of SINGLE_KEYS) if (key in node) child(node[key])
    for (const key of LIST_KEYS) {
      if (!(key in node)) continue
      const list = node[key]
      if (!Array.isArray(list) || !list.length) throw new SchemaIssue(key)
      list.forEach(child)
    }
    if ('items' in node) {
      if (Array.isArray(node.items)) {
        if (!node.items.length) throw new SchemaIssue('items')
        node.items.forEach(child)
      } else {
        child(node.items)
      }
    }
  }

  visit(input, 0)
  return [...repairs]
}

/** MCP 工具的最小结构（够用即可；保留下游需要的其它字段由调用方泛型决定）。 */
interface McpToolLike {
  name?: unknown
  inputSchema?: unknown
}

export interface InspectToolsResult<T> {
  /** 通过校验、已就地修复入参 schema 的工具。 */
  tools: T[]
  /** 有修复/跳过时给出的诊断；全干净时为 undefined。 */
  diagnostics?: McpToolDiagnostics
}

/**
 * 体检一组 tools/list 返回的工具：规范化名称、修复入参 schema、跳过无效项。
 * 官方用 AjvJsonSchemaValidator 额外校验 outputSchema；此处 outputSchema 校验省略（本地无输出 schema 消费），
 * 其余行为与官方一致。
 */
export function inspectMcpTools<T extends McpToolLike>(server: string, candidates: readonly T[]): InspectToolsResult<T> {
  const tools: T[] = []
  const seen = new Set<string>()
  const diagnostics: McpToolDiagnostics = { repaired: 0, skipped: 0, details: [] }

  candidates.forEach((candidate, index) => {
    const name = isRecord(candidate) && typeof candidate.name === 'string' ? candidate.name : ''
    const label = /^[a-zA-Z0-9_.-]{1,80}$/.test(name) ? name : `工具 #${index + 1}`
    const report = (kind: 'repaired' | 'skipped', reason: string): void => {
      diagnostics[kind]++
      if (diagnostics.details.length < 5) diagnostics.details.push(`${label}：${reason}`)
    }

    try {
      const parsed = ToolSchema.safeParse(candidate)
      if (!name.trim() || !parsed.success) {
        report('skipped', '工具定义无效，已跳过')
        return
      }
      const tool = structuredClone(candidate)
      const repairs = checkInput(tool.inputSchema)
      const { name: alias, repaired: renamed } = modelAlias(server, name)
      if (seen.has(alias)) {
        report('skipped', '规范化后名称重复，已跳过')
        return
      }
      seen.add(alias)
      tools.push(tool)
      if (renamed) repairs.push('已规范化工具名')
      if (repairs.length) report('repaired', repairs.join('，'))
    } catch (error) {
      const detail = error instanceof SchemaIssue ? `（${error.message}）` : ''
      report('skipped', `参数结构无效${detail}，已跳过`)
    }
  })

  return { tools, diagnostics: diagnostics.details.length ? diagnostics : undefined }
}

/**
 * 把诊断渲染成连接测试用的一行明细文案（0.25.62「连接测试直接给出明细」）。
 * 无诊断返回空串；有诊断给出修正/跳过数量与前几条明细。
 */
export function describeMcpDiagnostics(diagnostics?: McpToolDiagnostics): string {
  if (!diagnostics || !diagnostics.details.length) return ''
  const counts = `已修正 ${diagnostics.repaired} 个、跳过 ${diagnostics.skipped} 个工具定义`
  const shown = diagnostics.details.slice(0, 3).join('；')
  const more = diagnostics.details.length > 3 ? ` 等 ${diagnostics.details.length} 条` : ''
  return `（${counts}：${shown}${more}）`
}
