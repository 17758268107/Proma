/**
 * 「企业 Skills」本地共享库类型定义
 *
 * 开源版没有云端团队 Skills 库，这里用「共享目录」做等价物：
 * 管理员把 skill 包（每个一级子目录 = 一个包，内含 SKILL.md）放进
 * `AppSettings.enterpriseSkillsDirs` 声明的共享目录，成员在 Skills 视图里
 * 浏览、只读预览，并手动安装到当前项目或全局。
 *
 * 本模块会被 preload 打包，禁止引入 node:fs / node:path。
 */

/** 企业 Skills IPC 通道 */
export const ENTERPRISE_SKILLS_IPC_CHANNELS = {
  /** 列出所有共享目录中的 skill 包 */
  LIST: 'enterprise-skills:list',
  /** 只读预览某个 skill 包 */
  PREVIEW: 'enterprise-skills:preview',
  /** 安装某个 skill 包到项目或全局 */
  INSTALL: 'enterprise-skills:install',
} as const

/** 单个 skill 包总体积上限，超过则拒绝安装（与 Skills 视图既有 10MB 上限一致） */
export const ENTERPRISE_SKILL_SIZE_LIMIT_BYTES = 10 * 1024 * 1024

/** 安装目标 */
export type EnterpriseSkillInstallTarget = 'project' | 'global'

/**
 * 共享库里单个 skill 包相对当前项目的状态。
 * - notInstalled：当前项目尚未安装
 * - upToDate：已安装且版本一致
 * - updatable：已安装且共享库版本更高、内容与安装时指纹一致，可安全覆盖
 * - localModified：已安装且本地内容与安装时记录的指纹不同，拒绝覆盖
 * - tooBig / invalid：包本身不可安装，仅作展示
 */
export type EnterpriseSkillStatus =
  | 'notInstalled'
  | 'upToDate'
  | 'updatable'
  | 'localModified'
  | 'tooBig'
  | 'invalid'

/** 共享库列表项 */
export interface EnterpriseSkillSummary {
  /** 稳定 ID = skill 包目录绝对路径（已 resolve） */
  id: string
  /** 包目录基名，安装后即为目标 skills/ 下的目录名 */
  dirName: string
  /** SKILL.md frontmatter 的 name，缺失时回落目录名 */
  name: string
  /** SKILL.md frontmatter 的 description */
  description: string
  /** SKILL.md frontmatter 的 version，缺失为 '0.0.0' */
  version: string
  /** version 是否为可比较的三段数字 SemVer */
  versionValid: boolean
  /** 包内文件体积合计（字节，跳过 node_modules/.git 等） */
  sizeBytes: number
  /** 包目录修改时间 */
  mtimeMs: number
  /** 所属共享目录 */
  sourceDir: string
  /** 体积超限 */
  tooBig: boolean
  /** 读取或解析失败 */
  invalid: boolean
  /** invalid 原因 */
  invalidReason?: string
  /** 相对当前项目的安装状态 */
  status: EnterpriseSkillStatus
  /** 当前项目已安装的版本 */
  localVersion?: string
}

/** 预览文件清单项 */
export interface EnterpriseSkillPreviewFile {
  /** 相对包根目录的路径（POSIX 分隔符） */
  relativePath: string
  /** 文件字节数 */
  size: number
  /** 是否可按文本预览（二进制只标注，不返回内容） */
  isText: boolean
}

/** 只读预览结果 */
export interface EnterpriseSkillPreview {
  id: string
  /** SKILL.md 原文 */
  skillMd: string
  /** 文件清单（限深、限条数） */
  files: EnterpriseSkillPreviewFile[]
  /** 清单是否因限深/限条数被截断 */
  truncated: boolean
}

/** 安装入参 */
export interface EnterpriseSkillInstallInput {
  /** 列表项 id（包目录绝对路径） */
  id: string
  /** 安装目标 */
  target: EnterpriseSkillInstallTarget
  /** target='project' 时的当前工作区 slug */
  workspaceSlug?: string
  /** 兜底：没有 slug 时用项目根路径反查工作区 */
  projectPath?: string
}

/** 安装结果 */
export type EnterpriseSkillInstallResult =
  | { status: 'installed'; targetDir: string; version: string; dirName: string }
  | { status: 'upToDate'; version: string; dirName: string }
  | { status: 'localModified'; dirName: string; localVersion: string; sourceVersion: string; message: string }
  | { status: 'rejected'; reason: string }
