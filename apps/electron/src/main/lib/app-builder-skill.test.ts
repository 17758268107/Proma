import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseSkillVersion } from './config-paths'

const skillDir = join(import.meta.dirname, '../../../default-skills/app-builder')
const skillPath = join(skillDir, 'SKILL.md')

function readSkill(): string {
  const content = readFileSync(skillPath, 'utf-8')
  return content.charCodeAt(0) === 0xfeff ? content.slice(1) : content
}

/** 取出 frontmatter 的键值对（与 parseSkillVersion 同样的宽松解析）。 */
function readFrontmatter(): Record<string, string> {
  const match = readSkill().match(/^---\s*\n([\s\S]*?)\n---/)
  const fields: Record<string, string> = {}
  for (const line of (match?.[1] ?? '').split('\n')) {
    const colonIdx = line.indexOf(':')
    if (colonIdx === -1) continue
    const key = line.slice(0, colonIdx).trim()
    const value = line.slice(colonIdx + 1).trim().replace(/^["']|["']$/g, '')
    if (key && value) fields[key] = value
  }
  return fields
}

describe('「在 Proma 里做应用」默认 Skill（v0.20.0 对齐）', () => {
  test('Given 随应用分发的默认目录 When 查找 app-builder Then SKILL.md 真实存在', () => {
    expect(existsSync(skillPath)).toBe(true)
  })

  test('Given 老工作区已缓存同名 Skill When 解析 bundled 版本 Then 能被识别为可覆盖的 1.0.0', () => {
    expect(parseSkillVersion(skillDir)).toBe('1.0.0')
  })

  test('Given SKILL.md 的 frontmatter When 校验必要字段 Then name 与目录同名且 description 声明触发场景', () => {
    const fields = readFrontmatter()
    expect(fields.name).toBe('app-builder')
    expect(fields.group).toBe('proma')
    expect(fields.description).toContain('帮我做个 App')
    expect(fields.description).toContain('BrowserPreviewOpen')
  })

  test('Given 用户想法含糊 When 阅读 Skill 正文 Then 需求收敛、选型与授权边界都有明确指引', () => {
    const body = readSkill()
    expect(body).toContain('先收敛需求')
    expect(body).toContain('单个 `index.html`')
    expect(body).toContain('Vite + React')
    expect(body).toContain('当前项目根')
  })

  test('Given 应用已经写完 When 校验交付要求 Then 预览闭环与核验步骤被强制写明', () => {
    const body = readSkill()
    expect(body).toContain('BrowserPreviewOpen')
    expect(body).toContain('BrowserObserve')
    expect(body).toContain('BrowserScreenshot')
    expect(body).toContain('预览闭环（必做）')
  })

  test('Given 用户持续提反馈 When 校验迭代纪律 Then 禁止重写覆盖与另起目录', () => {
    const body = readSkill()
    expect(body).toContain('迭代纪律')
    expect(body).toContain('不要用「重写整个应用」')
    expect(body).toContain('一个应用只用一个目录、一个入口')
  })
})
