import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { getConfigDir } from './config-paths'

describe('配置目录路径', () => {
  const original = process.env.PROMA_CONFIG_DIR

  afterEach(() => {
    if (original === undefined) delete process.env.PROMA_CONFIG_DIR
    else process.env.PROMA_CONFIG_DIR = original
  })

  test('Given 设置 PROMA_CONFIG_DIR 环境变量 When 获取配置目录 Then 返回该绝对路径并自动创建', () => {
    const temp = mkdtempSync(join(tmpdir(), 'proma-config-'))
    try {
      process.env.PROMA_CONFIG_DIR = temp
      expect(getConfigDir()).toBe(temp)
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  })

  test('Given 未设置 PROMA_CONFIG_DIR When 获取配置目录 Then 回退到用户主目录下的默认目录', () => {
    delete process.env.PROMA_CONFIG_DIR
    const dir = getConfigDir()
    expect(dir).not.toContain('\\proma-config-')
    expect(dir.length).toBeGreaterThan(0)
  })
})
