/**
 * 全局用户画像（「关于你」）区块 —— 记忆三层结构最上层（v0.21.37 / v0.22.0）
 *
 * 职责：
 * - 展示跨项目常驻画像，可编辑并保存（外部修改时停下等确认，不静默覆盖）
 * - 画像历史版本：列表、预览、回滚（每次写入前主进程已自动快照）
 * - 条目级维护：单条新增、编辑、删除，不重写整篇文件
 * - 跨层检索：全局画像 + 当前项目记忆一起搜
 */

import * as React from 'react'
import { toast } from 'sonner'
import { History, Pencil, Plus, RotateCcw, Search, Trash2, UserRound, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SettingsCard } from '@/components/settings/primitives'
import { LiveMarkdownEditor } from '@/components/markdown/LiveMarkdownEditor'
import { isMemoryConflictMessage } from '@/types/memory'
import type {
  MemoryEntry,
  MemoryEntryScope,
  MemoryProfileDocument,
  MemoryProfileHistoryVersion,
  MemorySearchHit,
} from '@/types/memory'

interface GlobalProfileSectionProps {
  workspaceSlug: string
  workspaceName: string
  /** 嵌入右侧工作区时用更紧凑的标题栏。 */
  embedded?: boolean
}

const PROFILE_SCOPE: MemoryEntryScope = { layer: 'global-profile' }

function formatTime(at?: number): string {
  if (!at) return '—'
  const date = new Date(at)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** preload 记忆 API；未接线时返回 undefined，组件优雅降级。 */
function getMemoryApi() {
  return window.electronAPI?.memory
}

export function GlobalProfileSection({ workspaceSlug, workspaceName, embedded = false }: GlobalProfileSectionProps): React.ReactElement {
  const [profile, setProfile] = React.useState<MemoryProfileDocument | null>(null)
  const [draft, setDraft] = React.useState<string>('')
  const [editing, setEditing] = React.useState(false)
  const [saving, setSaving] = React.useState(false)
  const [history, setHistory] = React.useState<MemoryProfileHistoryVersion[]>([])
  const [historyOpen, setHistoryOpen] = React.useState(false)
  const [previewing, setPreviewing] = React.useState<{ id: string; content: string } | null>(null)
  const [entries, setEntries] = React.useState<MemoryEntry[]>([])
  const [entriesOpen, setEntriesOpen] = React.useState(false)
  const [editingEntryId, setEditingEntryId] = React.useState<string | null>(null)
  const [entryDraft, setEntryDraft] = React.useState('')
  const [newEntry, setNewEntry] = React.useState('')
  const [query, setQuery] = React.useState('')
  const [hits, setHits] = React.useState<MemorySearchHit[] | null>(null)
  const api = getMemoryApi()

  const load = React.useCallback(async (): Promise<void> => {
    if (!api) return
    try {
      const doc = await api.readGlobalProfile()
      setProfile(doc)
      setDraft(doc.content)
    } catch (error) {
      toast.error(`读取全局画像失败：${String(error)}`)
    }
  }, [api])

  const loadEntries = React.useCallback(async (): Promise<void> => {
    if (!api) return
    try {
      const doc = await api.listEntries(PROFILE_SCOPE)
      setEntries(doc.entries)
    } catch (error) {
      toast.error(`读取画像条目失败：${String(error)}`)
    }
  }, [api])

  React.useEffect(() => { void load() }, [load])
  React.useEffect(() => { if (entriesOpen) void loadEntries() }, [entriesOpen, loadEntries])

  const handleSave = async (force = false): Promise<void> => {
    if (!api || !profile) return
    setSaving(true)
    try {
      const next = await api.writeGlobalProfile(draft, force ? undefined : profile.content)
      setProfile(next)
      setEditing(false)
      toast.success('已保存全局画像')
    } catch (error) {
      const message = String(error)
      if (!force && isMemoryConflictMessage(message)) {
        const confirmed = window.confirm('全局画像已被其他来源修改。是否用当前编辑内容覆盖？')
        if (confirmed) {
          setSaving(false)
          await handleSave(true)
          return
        }
      } else {
        toast.error(`保存失败：${message}`)
      }
    } finally {
      setSaving(false)
    }
  }

  const openHistory = async (): Promise<void> => {
    if (!api) return
    setHistoryOpen(true)
    try {
      setHistory(await api.listProfileHistory())
    } catch (error) {
      toast.error(`读取历史版本失败：${String(error)}`)
    }
  }

  const previewVersion = async (id: string): Promise<void> => {
    if (!api) return
    try {
      const version = await api.readProfileHistory(id)
      setPreviewing({ id: version.id, content: version.content })
    } catch (error) {
      toast.error(`读取历史版本失败：${String(error)}`)
    }
  }

  const restoreVersion = async (id: string): Promise<void> => {
    if (!api) return
    if (!window.confirm('回滚会以该历史版本覆盖当前画像（当前内容会先自动快照）。继续？')) return
    try {
      const next = await api.restoreProfileVersion(id)
      setProfile(next)
      setDraft(next.content)
      setPreviewing(null)
      setHistoryOpen(false)
      toast.success('已回滚到所选版本')
    } catch (error) {
      toast.error(`回滚失败：${String(error)}`)
    }
  }

  const saveEntry = async (entry: MemoryEntry): Promise<void> => {
    if (!api) return
    try {
      const result = await api.updateEntry(PROFILE_SCOPE, entry.id, entryDraft, {
        expected: profile?.fingerprint,
      })
      setEntries(result.document.entries)
      setEditingEntryId(null)
      await load()
      toast.success('已更新条目')
    } catch (error) {
      toast.error(`更新条目失败：${String(error)}`)
    }
  }

  const deleteEntry = async (entry: MemoryEntry): Promise<void> => {
    if (!api) return
    if (!window.confirm('删除这条记忆？该操作会先自动快照画像历史。')) return
    try {
      const result = await api.deleteEntry(PROFILE_SCOPE, entry.id, { expected: profile?.fingerprint })
      setEntries(result.document.entries)
      await load()
      toast.success('已删除条目')
    } catch (error) {
      toast.error(`删除条目失败：${String(error)}`)
    }
  }

  const addEntry = async (): Promise<void> => {
    if (!api || !newEntry.trim()) return
    try {
      const result = await api.addEntry(PROFILE_SCOPE, { kind: 'list-item', text: newEntry.trim() }, {
        expected: profile?.fingerprint,
      })
      setEntries(result.document.entries)
      setNewEntry('')
      await load()
      toast.success('已新增条目')
    } catch (error) {
      toast.error(`新增条目失败：${String(error)}`)
    }
  }

  const runSearch = async (): Promise<void> => {
    if (!api) return
    const q = query.trim()
    if (!q) { setHits(null); return }
    try {
      setHits(await api.searchEntries(workspaceSlug, q))
    } catch (error) {
      toast.error(`检索失败：${String(error)}`)
    }
  }

  if (!api) {
    return (
      <SettingsCard divided={false}>
        <div className="p-4 text-sm text-muted-foreground">记忆服务未就绪，请重启应用后重试。</div>
      </SettingsCard>
    )
  }

  return (
    <div className="flex flex-col gap-4">
      <SettingsCard divided={false}>
        <div className="flex flex-col gap-3 p-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                <UserRound className="size-4 text-foreground/65" />
                关于你（全局画像）
              </div>
              <div className="mt-1 text-xs leading-relaxed text-muted-foreground">
                跨项目常驻的用户画像，越具体的内容越靠下。当前项目「{workspaceName}」的规则与记忆在下方。
                {profile?.updatedAt ? ` 上次更新：${formatTime(profile.updatedAt)}` : ''}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button variant="ghost" size="sm" onClick={() => void openHistory()}>
                <History className="mr-1.5 size-3.5" />历史版本
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setEntriesOpen((open) => !open)}>
                <Pencil className="mr-1.5 size-3.5" />{entriesOpen ? '收起条目' : '单条维护'}
              </Button>
              {!editing && (
                <Button size="sm" onClick={() => { setDraft(profile?.content ?? ''); setEditing(true) }}>
                  编辑
                </Button>
              )}
            </div>
          </div>

          {/* 跨层检索 */}
          <div className="flex items-center gap-2">
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => { if (event.key === 'Enter') void runSearch() }}
                placeholder="跨全局画像与项目记忆检索…"
                className="h-8 pl-8 text-xs"
              />
            </div>
            <Button variant="secondary" size="sm" onClick={() => void runSearch()}>检索</Button>
            {hits !== null && (
              <Button variant="ghost" size="sm" onClick={() => { setHits(null); setQuery('') }}>
                <X className="size-3.5" />
              </Button>
            )}
          </div>

          {hits !== null && (
            <div className="rounded-lg border border-border/60 bg-muted/25 p-2">
              {hits.length === 0 ? (
                <div className="px-2 py-1 text-xs text-muted-foreground">没有命中条目。</div>
              ) : (
                <ul className="flex flex-col gap-1">
                  {hits.slice(0, 20).map((hit, index) => (
                    <li key={`${hit.entry.id}-${index}`} className="rounded-md px-2 py-1 text-xs">
                      <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wide text-muted-foreground">
                        {hit.entry.scope.layer === 'global-profile' ? '关于你' : '项目记忆'}
                        {hit.entry.headingPath.length > 0 && <span>· {hit.entry.headingPath.join(' / ')}</span>}
                        <span>· 第 {hit.lineNumber} 行</span>
                      </div>
                      <div className="mt-0.5 text-foreground/85">{hit.snippet}</div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {/* 正文 / 编辑 */}
          {editing ? (
            <div className="flex flex-col gap-2">
              <div className="min-h-[220px] rounded-lg border border-border/60">
                <LiveMarkdownEditor value={draft} onChange={setDraft} className="min-h-[220px]" />
              </div>
              <div className="flex items-center justify-end gap-2">
                <Button variant="ghost" size="sm" onClick={() => { setEditing(false); setDraft(profile?.content ?? '') }}>取消</Button>
                <Button size="sm" onClick={() => void handleSave()} disabled={saving}>
                  {saving ? '保存中…' : '保存'}
                </Button>
              </div>
            </div>
          ) : profile?.exists ? (
            <div className="max-h-[280px] overflow-auto rounded-lg border border-border/60 p-3">
              <LiveMarkdownEditor value={profile.content} onChange={() => {}} readOnly className="min-h-[120px]" />
            </div>
          ) : (
            <div className="rounded-lg border border-dashed border-border/70 p-4 text-xs text-muted-foreground">
              还没有全局画像。点击「编辑」写下你的稳定偏好与工作习惯，或在对话中直接表达，Agent 会最小写入。
            </div>
          )}
        </div>
      </SettingsCard>

      {/* 单条维护 */}
      {entriesOpen && (
        <SettingsCard divided={false}>
          <div className="flex flex-col gap-2 p-4">
            <div className="text-[13px] font-medium text-foreground/75">单条维护（不重写整篇文件）</div>
            {entries.length === 0 ? (
              <div className="text-xs text-muted-foreground">暂无条目。可先新增一条。</div>
            ) : (
              <ul className="flex flex-col divide-y divide-border/50">
                {entries.map((entry) => (
                  <li key={entry.id} className="py-2">
                    {editingEntryId === entry.id ? (
                      <div className="flex flex-col gap-2">
                        <textarea
                          value={entryDraft}
                          onChange={(event) => setEntryDraft(event.target.value)}
                          className="min-h-[72px] w-full rounded-md border border-border/60 bg-background p-2 text-xs"
                        />
                        <div className="flex justify-end gap-1.5">
                          <Button variant="ghost" size="sm" onClick={() => setEditingEntryId(null)}>取消</Button>
                          <Button size="sm" onClick={() => void saveEntry(entry)}>保存</Button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex items-start justify-between gap-2">
                        <pre className="min-w-0 flex-1 whitespace-pre-wrap break-words text-xs text-foreground/85">{entry.text}</pre>
                        <div className="flex shrink-0 items-center gap-1">
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => { setEditingEntryId(entry.id); setEntryDraft(entry.text) }}
                          >
                            <Pencil className="size-3.5" />
                          </Button>
                          <Button variant="ghost" size="sm" onClick={() => void deleteEntry(entry)}>
                            <Trash2 className="size-3.5" />
                          </Button>
                        </div>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
            <div className="flex items-center gap-2">
              <Input
                value={newEntry}
                onChange={(event) => setNewEntry(event.target.value)}
                onKeyDown={(event) => { if (event.key === 'Enter') void addEntry() }}
                placeholder="新增一条记忆，例如：偏好简洁直接的中文回复"
                className="h-8 flex-1 text-xs"
              />
              <Button size="sm" onClick={() => void addEntry()} disabled={!newEntry.trim()}>
                <Plus className="mr-1 size-3.5" />新增
              </Button>
            </div>
          </div>
        </SettingsCard>
      )}

      {/* 历史版本 */}
      {historyOpen && (
        <SettingsCard divided={false}>
          <div className="flex flex-col gap-2 p-4">
            <div className="flex items-center justify-between">
              <div className="text-[13px] font-medium text-foreground/75">画像历史版本（最近 {history.length} 份）</div>
              <Button variant="ghost" size="sm" onClick={() => { setHistoryOpen(false); setPreviewing(null) }}>
                <X className="size-3.5" />
              </Button>
            </div>
            {history.length === 0 ? (
              <div className="text-xs text-muted-foreground">还没有历史版本；每次保存前会自动快照。</div>
            ) : (
              <ul className="flex max-h-[240px] flex-col divide-y divide-border/50 overflow-auto">
                {history.map((version) => (
                  <li key={version.id} className="flex items-center justify-between gap-2 py-1.5">
                    <button
                      type="button"
                      onClick={() => void previewVersion(version.id)}
                      className="min-w-0 flex-1 truncate text-left text-xs text-foreground/85 hover:text-foreground"
                      title={version.id}
                    >
                      {formatTime(version.createdAt)}
                      <span className="ml-2 text-[10px] text-muted-foreground">{(version.size / 1024).toFixed(1)} KB</span>
                    </button>
                    <Button variant="ghost" size="sm" onClick={() => void restoreVersion(version.id)}>
                      <RotateCcw className="mr-1 size-3.5" />回滚
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            {previewing && (
              <div className="flex flex-col gap-2">
                <div className="text-[11px] text-muted-foreground">预览：{previewing.id}</div>
                <pre className="max-h-[200px] overflow-auto whitespace-pre-wrap rounded-lg border border-border/60 bg-muted/25 p-2 text-xs">
                  {previewing.content || '（空）'}
                </pre>
                <div className="flex justify-end">
                  <Button size="sm" onClick={() => void restoreVersion(previewing.id)}>
                    <RotateCcw className="mr-1 size-3.5" />回滚到该版本
                  </Button>
                </div>
              </div>
            )}
          </div>
        </SettingsCard>
      )}
    </div>
  )
}
