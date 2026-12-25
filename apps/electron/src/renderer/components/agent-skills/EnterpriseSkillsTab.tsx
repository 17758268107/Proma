import * as React from 'react'
import { toast } from 'sonner'
import {
  Building2,
  Eye,
  FolderPlus,
  FolderX,
  RefreshCw,
  Trash2,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { ScrollArea } from '@/components/ui/scroll-area'
import { SettingsCard } from '@/components/settings/primitives'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { LiveMarkdownEditor } from '@/components/markdown/LiveMarkdownEditor'
import { cn } from '@/lib/utils'
import type {
  EnterpriseSkillInstallTarget,
  EnterpriseSkillPreview,
  EnterpriseSkillStatus,
  EnterpriseSkillSummary,
} from '@/types/enterprise-skills'

interface EnterpriseSkillsTabProps {
  workspaceSlug: string
  /** 顶部搜索框内容，按名称、目录名、描述和版本过滤。 */
  search?: string
  /** 安装成功后通知父组件刷新能力中心索引。 */
  onInstalled?: () => void
  /** 列表数量变化，用于父组件渲染页签徽标。 */
  onTotalChange?: (total: number) => void
}

/** 状态徽标文案与配色 */
const STATUS_META: Record<EnterpriseSkillStatus, { label: string; className: string }> = {
  notInstalled: { label: '未安装', className: 'bg-muted text-muted-foreground' },
  upToDate: { label: '已最新', className: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400' },
  updatable: { label: '可更新', className: 'bg-sky-500/10 text-sky-600 dark:text-sky-400' },
  localModified: { label: '本地已改', className: 'bg-amber-500/15 text-amber-700 dark:text-amber-300' },
  tooBig: { label: '超出体积上限', className: 'bg-destructive/10 text-destructive' },
  invalid: { label: '缺少 SKILL.md', className: 'bg-destructive/10 text-destructive' },
}

/** 安装按钮文案：按状态决定动词，未安装/可更新才允许点击 */
const INSTALL_LABEL: Partial<Record<EnterpriseSkillStatus, string>> = {
  notInstalled: '安装',
  updatable: '覆盖安装',
  upToDate: '已最新',
  localModified: '本地已改',
  tooBig: '不可安装',
  invalid: '不可安装',
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  return `${value.toFixed(index === 0 ? 0 : 1)} ${units[index]}`
}

/**
 * 企业 Skills 页签：开源版的「团队共享目录」Skills 源。
 *
 * 源目录来自设置项 `enterpriseSkillsDirs`（只存绝对路径）；每个一级子目录就是一个
 * Skill 包。列表、预览与安装全部走企业 Skills IPC，安装目标可选当前工作区或全局技能目录。
 * 本地被手工改过的 Skill 一律拒绝覆盖。
 */
export function EnterpriseSkillsTab({
  workspaceSlug,
  search = '',
  onInstalled,
  onTotalChange,
}: EnterpriseSkillsTabProps): React.ReactElement {
  const [sourceDirs, setSourceDirs] = React.useState<string[]>([])
  const [skills, setSkills] = React.useState<EnterpriseSkillSummary[]>([])
  const [loading, setLoading] = React.useState(false)
  const [busyId, setBusyId] = React.useState<string | null>(null)
  const [preview, setPreview] = React.useState<EnterpriseSkillPreview | null>(null)
  const [previewTitle, setPreviewTitle] = React.useState('')
  const [previewOpen, setPreviewOpen] = React.useState(false)
  const [previewLoading, setPreviewLoading] = React.useState(false)

  const normalizedSearch = search.trim().toLowerCase()
  const filteredSkills = React.useMemo(() => {
    if (!normalizedSearch) return skills
    return skills.filter((skill) => {
      const haystack = [skill.name, skill.dirName, skill.description, skill.version, skill.sourceDir]
        .join('\n')
        .toLowerCase()
      return haystack.includes(normalizedSearch)
    })
  }, [normalizedSearch, skills])

  React.useEffect(() => {
    onTotalChange?.(skills.length)
  }, [onTotalChange, skills.length])

  const load = React.useCallback(async () => {
    setLoading(true)
    try {
      const [settings, list] = await Promise.all([
        window.electronAPI.getSettings(),
        window.electronAPI.listEnterpriseSkills(workspaceSlug),
      ])
      setSourceDirs(settings.enterpriseSkillsDirs ?? [])
      setSkills(list)
    } catch (error) {
      console.error('[企业 Skills] 加载失败:', error)
      toast.error('加载企业 Skills 失败')
    } finally {
      setLoading(false)
    }
  }, [workspaceSlug])

  React.useEffect(() => {
    void load()
  }, [load])

  const handleAddSource = React.useCallback(async () => {
    const picked = await window.electronAPI.openFolderDialog()
    if (!picked?.path) return
    if (sourceDirs.includes(picked.path)) {
      toast.message('该目录已在源列表中')
      return
    }
    const next = [...sourceDirs, picked.path]
    try {
      const updated = await window.electronAPI.updateSettings({ enterpriseSkillsDirs: next })
      setSourceDirs(updated.enterpriseSkillsDirs ?? next)
      toast.success('已添加企业 Skills 源目录')
      await load()
    } catch (error) {
      console.error('[企业 Skills] 添加源目录失败:', error)
      toast.error('添加源目录失败')
    }
  }, [load, sourceDirs])

  const handleRemoveSource = React.useCallback(async (dir: string) => {
    const next = sourceDirs.filter((item) => item !== dir)
    try {
      const updated = await window.electronAPI.updateSettings({ enterpriseSkillsDirs: next })
      setSourceDirs(updated.enterpriseSkillsDirs ?? next)
      toast.success('已移除企业 Skills 源目录')
      await load()
    } catch (error) {
      console.error('[企业 Skills] 移除源目录失败:', error)
      toast.error('移除源目录失败')
      const settings = await window.electronAPI.getSettings().catch(() => null)
      if (settings) setSourceDirs(settings.enterpriseSkillsDirs ?? sourceDirs)
    }
  }, [load, sourceDirs])

  const handlePreview = React.useCallback(async (skill: EnterpriseSkillSummary) => {
    setPreviewTitle(skill.name)
    setPreviewOpen(true)
    setPreviewLoading(true)
    setPreview(null)
    try {
      setPreview(await window.electronAPI.previewEnterpriseSkill(skill.id))
    } catch (error) {
      console.error('[企业 Skills] 预览失败:', error)
      toast.error(`无法预览：${error instanceof Error ? error.message : String(error)}`)
      setPreviewOpen(false)
    } finally {
      setPreviewLoading(false)
    }
  }, [])

  const handleInstall = React.useCallback(async (
    skill: EnterpriseSkillSummary,
    target: EnterpriseSkillInstallTarget,
  ) => {
    if (skill.invalid || skill.tooBig) return
    setBusyId(`${skill.id}:${target}`)
    try {
      const result = await window.electronAPI.installEnterpriseSkill({
        id: skill.id,
        target,
        workspaceSlug: target === 'project' ? workspaceSlug : undefined,
      })
      if (result.status === 'installed') {
        toast.success(`已安装 ${result.dirName}`)
        onInstalled?.()
        await load()
      } else if (result.status === 'upToDate') {
        toast.message('已是最新版本，无需覆盖')
      } else if (result.status === 'localModified') {
        toast.error('本地已修改，拒绝覆盖')
      } else {
        toast.error(`安装被拒绝：${result.reason}`)
      }
    } catch (error) {
      console.error('[企业 Skills] 安装失败:', error)
      toast.error(`安装失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setBusyId(null)
    }
  }, [load, onInstalled, workspaceSlug])

  return (
    <div className="flex flex-col gap-4 py-4">
      <SettingsCard divided={false}>
        <div className="flex flex-col gap-3 p-4">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Building2 size={16} className="text-muted-foreground" />
              <h3 className="text-[13px] font-semibold">企业 Skills 源目录</h3>
              <span className="text-[11px] text-muted-foreground">
                共享目录的每个一级子目录就是一个 Skill 包，只读扫描、只读预览
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button type="button" size="sm" variant="outline" onClick={() => void load()} disabled={loading}>
                {loading ? <Spinner size="sm" className="mr-1" /> : <RefreshCw size={14} />}
                刷新
              </Button>
              <Button type="button" size="sm" onClick={() => void handleAddSource()}>
                <FolderPlus size={14} />
                添加目录
              </Button>
            </div>
          </div>

          {sourceDirs.length === 0 ? (
            <p className="text-[12px] text-muted-foreground">
              尚未添加任何源目录。添加团队共享目录后，这里会列出目录里可安装的企业 Skills。
            </p>
          ) : (
            <ul className="flex flex-col gap-1">
              {sourceDirs.map(dir => (
                <li
                  key={dir}
                  className="flex items-center justify-between gap-2 rounded-md bg-content-area px-3 py-2"
                >
                  <span className="min-w-0 flex-1 truncate font-mono text-[12px]" title={dir}>{dir}</span>
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    title="移除目录"
                    onClick={() => void handleRemoveSource(dir)}
                  >
                    <Trash2 size={14} />
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </SettingsCard>

      <SettingsCard divided={false}>
        <div className="flex flex-col gap-2 p-4">
          <div className="flex items-center justify-between gap-3">
            <h3 className="text-[13px] font-semibold">企业 Skills 列表</h3>
            <span className="text-[11px] tabular-nums text-muted-foreground">{filteredSkills.length} 个</span>
          </div>

          {sourceDirs.length === 0 ? (
            <p className="text-[12px] text-muted-foreground">添加源目录后即可列出可安装的 Skills。</p>
          ) : skills.length === 0 && !loading ? (
            <p className="text-[12px] text-muted-foreground">
              源目录里没有找到 Skills。每个一级子目录需要包含带 name 字段的 SKILL.md，并声明 semver 版本号。
            </p>
          ) : filteredSkills.length === 0 ? (
            <p className="text-[12px] text-muted-foreground">没有匹配当前搜索的企业 Skills。</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {filteredSkills.map(skill => {
                const status = STATUS_META[skill.status]
                return (
                  <li key={skill.id} className="flex flex-col gap-2 rounded-lg border border-border/60 bg-content-area p-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[13px] font-medium">{skill.name}</span>
                      <span
                        className={cn(
                          'rounded px-1.5 py-0.5 text-[10px] tabular-nums',
                          skill.versionValid ? 'bg-muted text-muted-foreground' : 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
                        )}
                      >
                        源 {skill.version || '未声明'}
                      </span>
                      {skill.localVersion && (
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] tabular-nums text-muted-foreground">
                          本地 {skill.localVersion || '未声明'}
                        </span>
                      )}
                      <span className={cn('rounded px-1.5 py-0.5 text-[10px]', status.className)}>{status.label}</span>
                      <span className="ml-auto text-[11px] tabular-nums text-muted-foreground">{formatBytes(skill.sizeBytes)}</span>
                    </div>

                    {skill.description && (
                      <p className="line-clamp-2 text-[12px] text-muted-foreground">{skill.description}</p>
                    )}
                    <p className="truncate font-mono text-[10px] text-foreground/40" title={skill.sourceDir}>
                      {skill.dirName} · {skill.sourceDir}
                    </p>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => void handlePreview(skill)}
                      >
                        <Eye size={14} />
                        预览
                      </Button>
                      {(['project', 'global'] as const).map(target => {
                        const key = `${skill.id}:${target}`
                        const disabled = skill.invalid || skill.tooBig || skill.status === 'localModified' || skill.status === 'upToDate' || busyId === key
                        return (
                          <Button
                            key={target}
                            type="button"
                            size="sm"
                            variant={target === 'project' ? 'default' : 'outline'}
                            disabled={disabled}
                            onClick={() => void handleInstall(skill, target)}
                          >
                            {busyId === key ? <Spinner size="sm" className="mr-1" /> : <FolderPlus size={14} />}
                            {skill.status === 'updatable' ? '更新' : '安装'}
                            {target === 'project' ? '到项目' : '到全局'}
                          </Button>
                        )
                      })}
                      {skill.invalidReason && (
                        <span className="text-[11px] text-destructive">{skill.invalidReason}</span>
                      )}
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </SettingsCard>

      <Dialog open={previewOpen} onOpenChange={setPreviewOpen}>
        <DialogContent className="max-w-[min(1100px,95vw)]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-[15px]">
              <FolderX size={16} className="text-muted-foreground" />
              {previewTitle || '企业 Skill 预览'}
            </DialogTitle>
            <DialogDescription className="text-[12px]">
              共享目录中的内容只读；安装时才会复制进 Proma 的技能目录。
            </DialogDescription>
          </DialogHeader>

          {previewLoading ? (
            <div className="flex h-[60vh] items-center justify-center"><Spinner /></div>
          ) : (
            <div className="grid h-[60vh] min-h-0 grid-cols-[220px_1fr] gap-3">
              <div className="flex min-h-0 flex-col gap-2 rounded-md border border-border/60 bg-content-area">
                <div className="border-b border-border/60 px-3 py-2 text-[11px] font-medium text-muted-foreground">
                  文件（{preview?.files.length ?? 0}）
                  {preview?.truncated && (
                    <span className="ml-1 text-amber-600 dark:text-amber-400">已截断</span>
                  )}
                </div>
                <ScrollArea className="min-h-0 flex-1">
                  <ul className="px-2 py-1.5 text-[11px]">
                    {preview?.files.map(file => (
                      <li
                        key={file.relativePath}
                        className={cn(
                          'truncate rounded px-2 py-1 font-mono',
                          file.relativePath === 'SKILL.md' ? 'bg-muted text-foreground' : 'text-muted-foreground',
                        )}
                        title={file.relativePath}
                      >
                        {file.relativePath}
                      </li>
                    ))}
                  </ul>
                </ScrollArea>
              </div>
              <div className="min-h-0 overflow-hidden rounded-md border border-border/60">
                <LiveMarkdownEditor
                  value={preview?.skillMd ?? ''}
                  onChange={() => { /* 只读预览 */ }}
                  readOnly
                  className="h-full"
                />
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}
