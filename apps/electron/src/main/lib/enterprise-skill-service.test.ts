import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  computeSkillFingerprint,
  decideInstall,
  getEnterpriseSkillsStatePath,
  installEnterpriseSkill,
  isSemverVersion,
  isTooBig,
  listEnterpriseSkills,
  previewEnterpriseSkill,
  resolveAllowedPackagePath,
} from './enterprise-skill-service'
import { compareSkillVersions, getDefaultSkillsDir } from './config-paths'
import { ENTERPRISE_SKILL_SIZE_LIMIT_BYTES } from '../../types'

/** 建一套隔离的 PROMA_CONFIG_DIR + 共享源目录，避免测试碰到真实 ~/.proma */
function makeEnv(): { configDir: string; sourceDir: string } {
  const configDir = mkdtempSync(join(tmpdir(), 'proma-ent-cfg-'))
  const sourceDir = mkdtempSync(join(tmpdir(), 'proma-ent-src-'))
  process.env.PROMA_CONFIG_DIR = configDir
  return { configDir, sourceDir }
}

/** 把源目录写进设置文件，模拟用户在设置页添加的企业 Skills 源 */
function writeSettings(configDir: string, dirs: string[]): void {
  writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ enterpriseSkillsDirs: dirs }), 'utf-8')
}

interface PackageOptions {
  /** 写入 SKILL.md 的 version；undefined 表示不写 version 字段 */
  version?: string
  name?: string
  description?: string
  /** 额外的子目录文件，用于验证清单与指纹 */
  nested?: Record<string, string>
  /** 追加一个大文件（字节数） */
  extraBytes?: number
  /** false 表示不创建 SKILL.md（模拟共享盘里的杂项目录） */
  skillMd?: boolean
}

function writePackage(sourceDir: string, dirName: string, options: PackageOptions = {}): string {
  const pkgDir = join(sourceDir, dirName)
  mkdirSync(pkgDir, { recursive: true })
  if (options.skillMd !== false) {
    const lines = ['---']
    if (options.name) lines.push(`name: ${options.name}`)
    if (options.description) lines.push(`description: ${options.description}`)
    if (options.version) lines.push(`version: ${options.version}`)
    lines.push('---', '', `# ${options.name ?? dirName}`, '', '共享目录里的正文。')
    writeFileSync(join(pkgDir, 'SKILL.md'), lines.join('\n'), 'utf-8')
  }
  for (const [relativePath, content] of Object.entries(options.nested ?? {})) {
    const target = join(pkgDir, relativePath)
    mkdirSync(join(target, '..'), { recursive: true })
    writeFileSync(target, content, 'utf-8')
  }
  if (options.extraBytes) {
    writeFileSync(join(pkgDir, 'big.bin'), Buffer.alloc(options.extraBytes, 1))
  }
  return pkgDir
}

describe('企业 Skills 判定函数', () => {
  test('Given 版本号 When 校验 semver Then 只接受 x.y.z 数字版本', () => {
    expect(isSemverVersion('1.2.3')).toBe(true)
    expect(isSemverVersion(' 1.2.3 ')).toBe(true)
    expect(isSemverVersion('1.2')).toBe(false)
    expect(isSemverVersion('1.2.3.4')).toBe(false)
    expect(isSemverVersion('v1.2.3')).toBe(false)
    expect(isSemverVersion('1.2.3-beta')).toBe(false)
    expect(isSemverVersion('')).toBe(false)
  })

  test('Given 两个版本 When 复用既有比较逻辑 Then 按数字而非字典序比较', () => {
    expect(compareSkillVersions('1.10.0', '1.9.0')).toBeGreaterThan(0)
    expect(compareSkillVersions('2.0.0', '10.0.0')).toBeLessThan(0)
    expect(compareSkillVersions('1.0.0', '1.0.0')).toBe(0)
  })

  test('Given 同一批文件 When 计算内容指纹 Then 与遍历顺序无关、与内容有关', () => {
    const a = [
      { relativePath: 'SKILL.md', digest: 'aaa' },
      { relativePath: 'reference/guide.md', digest: 'bbb' },
    ]
    const b = [
      { relativePath: 'reference/guide.md', digest: 'bbb' },
      { relativePath: 'SKILL.md', digest: 'aaa' },
    ]
    const changed = [
      { relativePath: 'SKILL.md', digest: 'zzz' },
      { relativePath: 'reference/guide.md', digest: 'bbb' },
    ]
    expect(computeSkillFingerprint(a)).toBe(computeSkillFingerprint(b))
    expect(computeSkillFingerprint(a)).not.toBe(computeSkillFingerprint(changed))
    expect(computeSkillFingerprint(a)).toHaveLength(64)
  })

  test('Given 包体积 When 判定上限 Then 恰好等于上限不算超限', () => {
    expect(isTooBig(ENTERPRISE_SKILL_SIZE_LIMIT_BYTES)).toBe(false)
    expect(isTooBig(ENTERPRISE_SKILL_SIZE_LIMIT_BYTES + 1)).toBe(true)
    expect(isTooBig(0)).toBe(false)
  })

  test('Given 版本与指纹 When 决定安装动作 Then 低版本跳过、指纹不同拒绝覆盖', () => {
    expect(decideInstall({ sourceVersion: '1.0.0', localVersion: '1.0.0', fingerprintEqual: true })).toBe('upToDate')
    expect(decideInstall({ sourceVersion: '1.0.0', localVersion: '2.0.0', fingerprintEqual: true })).toBe('upToDate')
    expect(decideInstall({ sourceVersion: '2.0.0', localVersion: '1.0.0', fingerprintEqual: true })).toBe('overwrite')
    expect(decideInstall({ sourceVersion: '2.0.0', localVersion: '1.0.0', fingerprintEqual: false })).toBe('localModified')
  })
})

describe('企业 Skills 路径白名单', () => {
  let configDir = ''
  let sourceDir = ''
  const originalConfigDir = process.env.PROMA_CONFIG_DIR

  beforeEach(() => {
    const env = makeEnv()
    configDir = env.configDir
    sourceDir = env.sourceDir
  })

  afterEach(() => {
    rmSync(configDir, { recursive: true, force: true })
    rmSync(sourceDir, { recursive: true, force: true })
    if (originalConfigDir === undefined) delete process.env.PROMA_CONFIG_DIR
    else process.env.PROMA_CONFIG_DIR = originalConfigDir
  })

  test('Given 已授权源目录 When 解析一级子目录 Then 返回规范化路径', () => {
    const pkgDir = writePackage(sourceDir, 'alpha-skill', { version: '1.0.0', name: 'Alpha' })
    expect(resolveAllowedPackagePath(pkgDir, [sourceDir])).toBe(pkgDir)
  })

  test('Given 已授权源目录 When 解析更深层级 Then 越界抛错', () => {
    const pkgDir = writePackage(sourceDir, 'alpha-skill', { version: '1.0.0' })
    const nested = join(pkgDir, 'reference')
    mkdirSync(nested, { recursive: true })
    expect(() => resolveAllowedPackagePath(nested, [sourceDir])).toThrow()
  })

  test('Given 未授权目录 When 解析其子目录 Then 越界抛错', () => {
    const other = mkdtempSync(join(tmpdir(), 'proma-ent-other-'))
    try {
      const pkgDir = writePackage(other, 'sneaky-skill', { version: '1.0.0' })
      expect(() => resolveAllowedPackagePath(pkgDir, [sourceDir])).toThrow()
      expect(() => resolveAllowedPackagePath(sourceDir, [sourceDir])).toThrow()
    } finally {
      rmSync(other, { recursive: true, force: true })
    }
  })

  test('Given 空标识 When 解析路径 Then 抛错而不是回落到任意目录', () => {
    expect(() => resolveAllowedPackagePath('', [sourceDir])).toThrow()
    expect(() => resolveAllowedPackagePath('   ', [sourceDir])).toThrow()
  })
})

describe('企业 Skills 扫描 / 预览 / 安装', () => {
  let configDir = ''
  let sourceDir = ''
  const originalConfigDir = process.env.PROMA_CONFIG_DIR

  beforeEach(() => {
    const env = makeEnv()
    configDir = env.configDir
    sourceDir = env.sourceDir
    writePackage(sourceDir, 'alpha-skill', {
      name: 'Alpha 技能',
      description: '来自共享目录',
      version: '1.0.0',
      nested: { 'reference/guide.md': '指南正文' },
    })
    writePackage(sourceDir, 'beta-skill', { name: 'Beta 技能', description: '没写版本' })
    writePackage(sourceDir, 'huge-skill', {
      name: 'Huge 技能',
      description: '超大包',
      version: '1.0.0',
      extraBytes: ENTERPRISE_SKILL_SIZE_LIMIT_BYTES + 1024,
    })
    // 共享盘里的杂项目录：没有 SKILL.md，不应出现在列表里
    mkdirSync(join(sourceDir, 'team-notes'), { recursive: true })
    writeSettings(configDir, [sourceDir])
  })

  afterEach(() => {
    rmSync(configDir, { recursive: true, force: true })
    rmSync(sourceDir, { recursive: true, force: true })
    if (originalConfigDir === undefined) delete process.env.PROMA_CONFIG_DIR
    else process.env.PROMA_CONFIG_DIR = originalConfigDir
  })

  test('Given 共享目录 When 列出企业 Skills Then 跳过无 SKILL.md 目录并标出 invalid/tooBig', async () => {
    const items = await listEnterpriseSkills()
    expect(items.map((item) => item.dirName)).toEqual(['alpha-skill', 'beta-skill', 'huge-skill'])

    const alpha = items.find((item) => item.dirName === 'alpha-skill')
    expect(alpha?.name).toBe('Alpha 技能')
    expect(alpha?.description).toBe('来自共享目录')
    expect(alpha?.version).toBe('1.0.0')
    expect(alpha?.versionValid).toBe(true)
    expect(alpha?.status).toBe('notInstalled')
    expect(alpha?.localVersion).toBeUndefined()

    const beta = items.find((item) => item.dirName === 'beta-skill')
    expect(beta?.invalid).toBe(true)
    expect(beta?.status).toBe('invalid')
    expect(beta?.invalidReason).toContain('version')

    const huge = items.find((item) => item.dirName === 'huge-skill')
    expect(huge?.tooBig).toBe(true)
    expect(huge?.status).toBe('tooBig')
  })

  test('Given 未配置源目录 When 列出企业 Skills Then 返回空列表', async () => {
    writeSettings(configDir, [])
    expect(await listEnterpriseSkills()).toEqual([])
  })

  test('Given 一个企业 skill 包 When 只读预览 Then 返回 SKILL.md 原文与文件清单', () => {
    const preview = previewEnterpriseSkill(join(sourceDir, 'alpha-skill'))
    expect(preview.id).toBe(join(sourceDir, 'alpha-skill'))
    expect(preview.skillMd).toContain('Alpha 技能')
    expect(preview.truncated).toBe(false)
    expect(preview.files.map((file) => file.relativePath)).toContain('reference/guide.md')
    expect(preview.files.find((file) => file.relativePath === 'reference/guide.md')?.isText).toBe(true)
  })

  test('Given 安装到全局 When 重复安装 Then 首次成功、第二次判定已最新', async () => {
    const id = join(sourceDir, 'alpha-skill')
    const first = await installEnterpriseSkill({ id, target: 'global' })
    expect(first.status).toBe('installed')
    if (first.status !== 'installed') throw new Error(`安装未成功: ${JSON.stringify(first)}`)
    expect(first.targetDir).toBe(join(getDefaultSkillsDir(), 'alpha-skill'))
    expect(existsSync(join(first.targetDir, 'SKILL.md'))).toBe(true)
    expect(existsSync(getEnterpriseSkillsStatePath())).toBe(true)

    const second = await installEnterpriseSkill({ id, target: 'global' })
    expect(second.status).toBe('upToDate')
  })

  test('Given 安装后本地被改过 When 源版本更高 Then 拒绝覆盖并保留本地内容', async () => {
    const id = join(sourceDir, 'alpha-skill')
    const installed = await installEnterpriseSkill({ id, target: 'global' })
    expect(installed.status).toBe('installed')
    if (installed.status !== 'installed') throw new Error(`安装未成功: ${JSON.stringify(installed)}`)

    const localSkillMd = join(installed.targetDir, 'SKILL.md')
    writeFileSync(localSkillMd, `${readFileSync(localSkillMd, 'utf-8')}\n本地追加的改动\n`, 'utf-8')
    writePackage(sourceDir, 'alpha-skill', { name: 'Alpha 技能', version: '2.0.0' })

    const refused = await installEnterpriseSkill({ id, target: 'global' })
    expect(refused.status).toBe('localModified')
    expect(readFileSync(localSkillMd, 'utf-8')).toContain('本地追加的改动')

    // 删掉本地目录后允许重装到新版本
    rmSync(installed.targetDir, { recursive: true, force: true })
    const reinstalled = await installEnterpriseSkill({ id, target: 'global' })
    expect(reinstalled.status).toBe('installed')
    if (reinstalled.status !== 'installed') throw new Error(`重装未成功: ${JSON.stringify(reinstalled)}`)
    expect(reinstalled.version).toBe('2.0.0')
  })

  test('Given 越界 id 或非法包 When 安装 Then 返回 rejected 且不动目标目录', async () => {
    const outside = writePackage(mkdtempSync(join(tmpdir(), 'proma-ent-out-')), 'sneaky', { version: '1.0.0' })
    const rejectedOutside = await installEnterpriseSkill({ id: outside, target: 'global' })
    expect(rejectedOutside.status).toBe('rejected')

    const rejectedVersion = await installEnterpriseSkill({ id: join(sourceDir, 'beta-skill'), target: 'global' })
    expect(rejectedVersion.status).toBe('rejected')

    const rejectedSize = await installEnterpriseSkill({ id: join(sourceDir, 'huge-skill'), target: 'global' })
    expect(rejectedSize.status).toBe('rejected')
    if (rejectedSize.status === 'rejected') expect(rejectedSize.reason).toContain('上限')

    rmSync(outside, { recursive: true, force: true })
  })
})
