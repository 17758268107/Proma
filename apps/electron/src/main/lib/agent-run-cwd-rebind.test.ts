import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import {
  isSameDirectory,
  rebindSpawnCwdToCheckout,
  rebindToolInputToCheckout,
} from './agent-run-cwd-rebind'

const IS_WINDOWS = process.platform === 'win32'
const RUN_CWD = IS_WINDOWS ? 'C:\\repo\\main' : '/repo/main'
const CHECKOUT = IS_WINDOWS ? 'C:\\repo\\wt-feature' : '/repo/wt-feature'
const ELSEWHERE = IS_WINDOWS ? 'C:\\other\\place' : '/other/place'

function rebindOptions(checkout: string | undefined): { runCwd: string; getCheckoutCwd: () => string | undefined } {
  return { runCwd: RUN_CWD, getCheckoutCwd: () => checkout }
}

describe('文件工具的 checkout 目录改写', () => {
  test('Given 已切换 checkout When 读取相对路径 Then 改写到新目录', () => {
    const rebound = rebindToolInputToCheckout('read', { path: join('src', 'a.ts') }, rebindOptions(CHECKOUT))
    expect(rebound.path).toBe(join(CHECKOUT, 'src', 'a.ts'))
  })

  test('Given 已切换 checkout When 路径是绝对路径 Then 不擅自搬动', () => {
    const input = { path: ELSEWHERE }
    expect(rebindToolInputToCheckout('edit', input, rebindOptions(CHECKOUT))).toBe(input)
  })

  test('Given 未切换或切回同一目录 When 读取相对路径 Then 原样返回同一引用', () => {
    const input = { path: join('src', 'a.ts') }
    expect(rebindToolInputToCheckout('read', input, rebindOptions(undefined))).toBe(input)
    expect(rebindToolInputToCheckout('read', input, rebindOptions(RUN_CWD))).toBe(input)
  })

  test('Given 检索类工具省略路径 When 已切换 checkout Then 默认落到新目录', () => {
    expect(rebindToolInputToCheckout('grep', { pattern: 'x' }, rebindOptions(CHECKOUT)).path).toBe(CHECKOUT)
    expect(rebindToolInputToCheckout('ls', {}, rebindOptions(CHECKOUT)).path).toBe(CHECKOUT)
    expect(rebindToolInputToCheckout('find', { pattern: '*.ts' }, rebindOptions(CHECKOUT)).path).toBe(CHECKOUT)
  })

  test('Given 非文件工具 When 已切换 checkout Then 参数不动', () => {
    const input = { command: 'git status' }
    expect(rebindToolInputToCheckout('bash', input, rebindOptions(CHECKOUT))).toBe(input)
  })
})

describe('命令工具的 spawn 目录改写', () => {
  test('Given spawn 目录仍是本轮固定 cwd When 已切换 checkout Then 用新目录执行', () => {
    expect(rebindSpawnCwdToCheckout(RUN_CWD, rebindOptions(CHECKOUT))).toBe(CHECKOUT)
  })

  test('Given 模型显式指定别的目录 When 已切换 checkout Then 尊重模型选择', () => {
    expect(rebindSpawnCwdToCheckout(ELSEWHERE, rebindOptions(CHECKOUT))).toBe(ELSEWHERE)
  })

  test('Given 未切换 checkout When spawn 目录是本轮 cwd Then 保持不变', () => {
    expect(rebindSpawnCwdToCheckout(RUN_CWD, rebindOptions(undefined))).toBe(RUN_CWD)
    expect(rebindSpawnCwdToCheckout(RUN_CWD, rebindOptions(RUN_CWD))).toBe(RUN_CWD)
  })
})

describe('同目录判定', () => {
  test('Given 尾部多一层分隔符 When 比较路径 Then 视为同一目录', () => {
    expect(isSameDirectory(RUN_CWD, `${RUN_CWD}${IS_WINDOWS ? '\\' : '/'}`)).toBe(true)
  })

  test('Given Windows 大小写不同 When 比较路径 Then 视为同一目录', () => {
    if (!IS_WINDOWS) return
    expect(isSameDirectory('C:\\repo\\main', 'c:\\REPO\\MAIN')).toBe(true)
  })
})
