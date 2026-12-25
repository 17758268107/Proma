import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import { resolvePiSessionFile } from './pi-artifact-path'

const originalConfigDir = process.env.PROMA_CONFIG_DIR

let tempDir: string
/** 当前数据目录（模拟搬家后的 PROMA_CONFIG_DIR）。 */
let configDir: string
let sessionsDir: string
/** 搬家前的旧数据目录，整体不存在。 */
let legacySessionsDir: string

beforeAll(() => {
  tempDir = mkdtempSync(join(os.tmpdir(), 'proma-pi-artifact-path-'))
  configDir = join(tempDir, 'new-config')
  sessionsDir = join(configDir, 'sdk-config', 'sessions')
  legacySessionsDir = join(tempDir, 'legacy-config', 'sdk-config', 'sessions')
  mkdirSync(sessionsDir, { recursive: true })
  process.env.PROMA_CONFIG_DIR = configDir
})

afterAll(() => {
  if (originalConfigDir === undefined) {
    delete process.env.PROMA_CONFIG_DIR
  } else {
    process.env.PROMA_CONFIG_DIR = originalConfigDir
  }
  rmSync(tempDir, { recursive: true, force: true })
})

describe('Pi session artifact 路径回填', () => {
  test('Given 索引存旧绝对路径且当前 sessions/ 有同名文件 When 解析 Then 返回当前目录下的同名文件', () => {
    const artifactName = '2026-12-08T02-03-52-188Z_01a25364-9bf8-7582-8616-5513639802b9.jsonl'
    writeFileSync(join(sessionsDir, artifactName), '', 'utf-8')

    const storedPath = join(legacySessionsDir, artifactName)
    expect(resolvePiSessionFile(storedPath)).toBe(join(sessionsDir, artifactName))
  })

  test('Given 原路径仍然有效 When 解析 Then 原样返回即使同名文件就在 sessions/', () => {
    const artifactName = 'still-valid.jsonl'
    // sessions/ 下故意放一个同名文件，验证有效路径绝不被改写
    writeFileSync(join(sessionsDir, artifactName), '', 'utf-8')
    const storedPath = join(tempDir, artifactName)
    writeFileSync(storedPath, '', 'utf-8')

    expect(resolvePiSessionFile(storedPath)).toBe(storedPath)
  })

  test('Given 新旧位置都没有该文件 When 解析 Then 返回原路径保持既有报错语义', () => {
    const storedPath = join(legacySessionsDir, 'gone-session.jsonl')

    expect(resolvePiSessionFile(storedPath)).toBe(storedPath)
  })

  test('Given 会话没有 piSessionFile When 解析 Then 原样返回', () => {
    expect(resolvePiSessionFile(undefined)).toBeUndefined()
  })
})
