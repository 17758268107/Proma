/**
 * BotProfileDialog - Proma Bot 档案编辑弹窗
 *
 * 维护 Bot 的名称、头像与档案/记忆；档案会注入 Bot 主会话的系统提示词。
 */

import * as React from 'react'
import { useAtom, useSetAtom } from 'jotai'
import { toast } from 'sonner'
import { Trash2 } from 'lucide-react'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Switch } from '@/components/ui/switch'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { EmojiAvatarPicker } from '@/components/emoji-avatar-picker/EmojiAvatarPicker'
import { botsAtom, botProfileDialogBotIdAtom } from '@/atoms/bot-atoms'
import { agentSessionsAtom } from '@/atoms/agent-atoms'
import { BOT_MEMORY_PLACEHOLDER } from '@/lib/bot-ui'
import { BOT_MEMORY_MAX_LENGTH, BOT_NAME_MAX_LENGTH, DEFAULT_BOT_AVATAR } from '@proma/shared'

const AVATAR_PRESETS = ['🤖', '🦞', '🧭', '🧠', '🛠️', '📚', '🎨', '🔍'] as const

export function BotProfileDialog(): React.ReactElement | null {
  const [botId, setBotId] = useAtom(botProfileDialogBotIdAtom)
  const [bots, setBots] = useAtom(botsAtom)
  const setAgentSessions = useSetAtom(agentSessionsAtom)
  const bot = React.useMemo(() => bots.find((item) => item.id === botId), [bots, botId])

  const [name, setName] = React.useState('')
  const [avatar, setAvatar] = React.useState(DEFAULT_BOT_AVATAR)
  const [memory, setMemory] = React.useState('')
  const [desktopOperationEnabled, setDesktopOperationEnabled] = React.useState(false)
  const [saving, setSaving] = React.useState(false)
  const [avatarPickerOpen, setAvatarPickerOpen] = React.useState(false)
  const [deleteOpen, setDeleteOpen] = React.useState(false)
  const [deleting, setDeleting] = React.useState(false)

  // 打开弹窗或切换 Bot 时回填当前档案
  React.useEffect(() => {
    if (!bot) return
    setName(bot.name)
    setAvatar(bot.avatar)
    setMemory(bot.memory)
    setDesktopOperationEnabled(bot.desktopOperationEnabled)
    setSaving(false)
    setAvatarPickerOpen(false)
    setDeleteOpen(false)
  }, [bot?.id, bot?.updatedAt])

  if (!botId) return null

  const handleSave = async (): Promise<void> => {
    if (!bot || saving) return
    setSaving(true)
    try {
      const updated = await window.electronAPI.updateBot({
        id: bot.id,
        name,
        avatar,
        memory,
        desktopOperationEnabled,
      })
      if (!updated) {
        toast.error('Bot 不存在或已被删除')
        setBotId(null)
        return
      }
      setBots((prev) => prev.map((item) => (item.id === updated.id ? updated : item)))
      // 名称变化会同步改写主会话标题，刷新会话列表让标题栏与侧栏即时一致。
      setAgentSessions((prev) => prev.map((session) => (
        session.id === updated.sessionId ? { ...session, title: updated.name } : session
      )))
      toast.success('已保存 Bot 档案')
      setBotId(null)
    } catch (error) {
      console.error('[Proma Bot] 保存档案失败:', error)
      toast.error('保存失败', { description: error instanceof Error ? error.message : String(error) })
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async (): Promise<void> => {
    if (!bot || deleting) return
    setDeleting(true)
    try {
      await window.electronAPI.deleteBot(bot.id)
      setBots((prev) => prev.filter((item) => item.id !== bot.id))
      setAgentSessions((prev) => prev.filter((session) => session.id !== bot.sessionId))
      toast.success(`已删除 Bot「${bot.name}」`)
      setDeleteOpen(false)
      setBotId(null)
    } catch (error) {
      console.error('[Proma Bot] 删除失败:', error)
      toast.error('删除失败', { description: error instanceof Error ? error.message : String(error) })
    } finally {
      setDeleting(false)
    }
  }

  return (
    <>
      <Dialog open={Boolean(botId)} onOpenChange={(open) => { if (!open) setBotId(null) }}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>Bot 档案</DialogTitle>
            <DialogDescription>名称、头像与长期记忆都会随 Bot 主会话每轮注入。</DialogDescription>
          </DialogHeader>

          {bot ? (
            <div className="space-y-4">
              <div className="flex items-end gap-3">
                <div className="w-20 space-y-1.5">
                  <label className="text-xs font-medium text-muted-foreground" htmlFor="bot-avatar">头像</label>
                  {/* 点头像打开共享 emoji 选择器，选中即写入表单值 */}
                  <EmojiAvatarPicker
                    open={avatarPickerOpen}
                    onOpenChange={setAvatarPickerOpen}
                    onSelect={(emoji) => {
                      setAvatar(emoji)
                      setAvatarPickerOpen(false)
                    }}
                    side="bottom"
                    align="start"
                  >
                    <button
                      type="button"
                      aria-label="更换 Bot 头像"
                      className="flex size-9 items-center justify-center rounded-md border bg-muted/30 text-lg transition-colors hover:bg-muted"
                    >
                      {avatar.trim() || DEFAULT_BOT_AVATAR}
                    </button>
                  </EmojiAvatarPicker>
                  <Input
                    id="bot-avatar"
                    value={avatar}
                    maxLength={8}
                    onChange={(event) => setAvatar(event.target.value)}
                    className="text-center text-lg"
                  />
                </div>
                <div className="space-y-1.5 pb-1">
                  <div className="text-xs font-medium text-muted-foreground">常用</div>
                  <div className="flex flex-wrap gap-1">
                    {AVATAR_PRESETS.map((emoji) => (
                      <button
                        key={emoji}
                        type="button"
                        aria-label={`选择头像 ${emoji}`}
                        onClick={() => setAvatar(emoji)}
                        className={`flex size-8 items-center justify-center rounded-md text-lg transition-colors hover:bg-muted ${avatar === emoji ? 'bg-muted ring-1 ring-ring' : ''}`}
                      >
                        {emoji}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-medium text-muted-foreground" htmlFor="bot-name">名称</label>
                <Input
                  id="bot-name"
                  value={name}
                  maxLength={BOT_NAME_MAX_LENGTH}
                  placeholder="Proma Bot"
                  onChange={(event) => setName(event.target.value)}
                />
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-medium text-muted-foreground" htmlFor="bot-memory">档案与记忆</label>
                  <span className="text-[11px] text-muted-foreground">{memory.length} / {BOT_MEMORY_MAX_LENGTH}</span>
                </div>
                <Textarea
                  id="bot-memory"
                  value={memory}
                  rows={9}
                  maxLength={BOT_MEMORY_MAX_LENGTH}
                  placeholder={BOT_MEMORY_PLACEHOLDER}
                  onChange={(event) => setMemory(event.target.value)}
                  className="resize-y"
                />
              </div>

              <div className="flex items-center justify-between rounded-lg border px-3 py-2.5">
                <div className="space-y-0.5">
                  <label className="text-sm font-medium">桌面操作（实验）</label>
                  <p className="text-xs text-muted-foreground">
                    开启后 Bot 委派的子会话可使用电脑操作工具直接操作本机应用。默认关闭。
                  </p>
                </div>
                <Switch
                  checked={desktopOperationEnabled}
                  onCheckedChange={setDesktopOperationEnabled}
                />
              </div>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">这个 Bot 已被删除。</p>
          )}

          <DialogFooter className="gap-2 sm:justify-between">
            {bot ? (
              <Button
                type="button"
                variant="ghost"
                className="text-destructive hover:text-destructive"
                onClick={() => setDeleteOpen(true)}
              >
                <Trash2 size={14} className="mr-1.5" />
                删除 Bot
              </Button>
            ) : <span />}
            <div className="flex gap-2">
              <Button type="button" variant="outline" onClick={() => setBotId(null)}>取消</Button>
              <Button type="button" onClick={() => { void handleSave() }} disabled={!bot || saving}>
                {saving ? '保存中…' : '保存'}
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={`删除 Bot「${bot?.name ?? ''}」？`}
        description="删除后会一并移除它的主会话；Bot 工作区里的文件会保留。此操作不可撤销。"
        confirmLabel="删除"
        loadingLabel="删除中…"
        loading={deleting}
        onConfirm={() => { void handleDelete() }}
      />
    </>
  )
}
