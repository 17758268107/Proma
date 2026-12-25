import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LOCAL_BUILD_MARKER_FILENAME, isLocalBuild } from './local-build'

const tempDirectories: string[] = []

function createResourcesDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'proma-local-build-'))
  tempDirectories.push(directory)
  return directory
}

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true })
  }
})

describe('本地构建标记', () => {
  test('Given resources 目录存在 local-build.json When 判断是否本地构建 Then 返回 true', () => {
    const resourcesDir = createResourcesDir()
    writeFileSync(join(resourcesDir, LOCAL_BUILD_MARKER_FILENAME), JSON.stringify({ version: '0.23.146' }))

    expect(isLocalBuild(resourcesDir)).toBe(true)
  })

  test('Given resources 目录没有标记文件 When 判断是否本地构建 Then 返回 false', () => {
    const resourcesDir = createResourcesDir()

    expect(isLocalBuild(resourcesDir)).toBe(false)
  })

  test('Given resources 路径为空 When 判断是否本地构建 Then 返回 false 且不抛错', () => {
    expect(isLocalBuild('')).toBe(false)
  })
})
