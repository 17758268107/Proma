/**
 * 侧栏分组右键菜单（v0.22.0）
 *
 * 在 Todo 侧栏的分组项上直接右键即可改名、上移 / 下移排序、换色或删除分组。
 * 只负责交互与确认，真正的状态变换由 planning-group-actions 的纯函数与上层回调完成。
 */

import * as React from 'react'
import { ArrowDownToLine, ArrowUpToLine, Check, Pencil, Palette, Trash2 } from 'lucide-react'
import type { PlanningGroup } from '@proma/shared'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger, ContextMenuTrigger } from '@/components/ui/context-menu'
import { PLANNING_GROUP_COLORS, canMovePlanningGroup, getPlanningGroupColorLabel } from '@/lib/planning-group-actions'
import type { PlanningGroupMoveDirection } from '@/lib/planning-group-actions'

export interface PlanningGroupContextMenuProps {
  /** 目标分组。 */
  group: PlanningGroup
  /** 同范围内的全部分组（持久层顺序），用于判断是否还能上移 / 下移。 */
  groups: PlanningGroup[]
  /** 分组下仍在进行的条目数，用于删除确认文案。 */
  usageCount: number
  onRename: (group: PlanningGroup, name: string) => Promise<PlanningGroup | undefined>
  onRecolor: (group: PlanningGroup, color: string | null) => Promise<boolean>
  onMove: (group: PlanningGroup, direction: PlanningGroupMoveDirection) => Promise<boolean>
  onDelete: (group: PlanningGroup) => Promise<boolean>
  /** 触发元素：侧栏分组按钮本身。 */
  children: React.ReactElement
}

export function PlanningGroupContextMenu({
  group,
  groups,
  usageCount,
  onRename,
  onRecolor,
  onMove,
  onDelete,
  children,
}: PlanningGroupContextMenuProps): React.ReactElement {
  const [renameOpen, setRenameOpen] = React.useState(false)
  const [renameValue, setRenameValue] = React.useState(group.name)
  const [pendingDeletion, setPendingDeletion] = React.useState(false)
  const [busyAction, setBusyAction] = React.useState<'rename' | 'color' | 'move' | 'delete' | null>(null)
  const renameInputRef = React.useRef<HTMLInputElement>(null)

  React.useEffect(() => {
    if (!renameOpen) return
    const frame = window.requestAnimationFrame(() => renameInputRef.current?.select())
    return () => window.cancelAnimationFrame(frame)
  }, [renameOpen])

  const openRename = (): void => {
    setRenameValue(group.name)
    setRenameOpen(true)
  }

  const submitRename = async (): Promise<void> => {
    const name = renameValue.trim()
    if (!name || busyAction) return
    if (name === group.name) {
      setRenameOpen(false)
      return
    }
    setBusyAction('rename')
    try {
      const updated = await onRename(group, name)
      if (updated) setRenameOpen(false)
    } finally {
      setBusyAction(null)
    }
  }

  const applyColor = async (color: string | null): Promise<void> => {
    if (busyAction) return
    setBusyAction('color')
    try {
      await onRecolor(group, color)
    } finally {
      setBusyAction(null)
    }
  }

  const moveGroup = async (direction: PlanningGroupMoveDirection): Promise<void> => {
    if (busyAction) return
    setBusyAction('move')
    try {
      await onMove(group, direction)
    } finally {
      setBusyAction(null)
    }
  }

  const confirmDelete = async (): Promise<void> => {
    if (busyAction) return
    setBusyAction('delete')
    try {
      const deleted = await onDelete(group)
      if (deleted) setPendingDeletion(false)
    } finally {
      setBusyAction(null)
    }
  }

  const currentColorLabel = getPlanningGroupColorLabel(group.color)

  return (
    <>
      <ContextMenu>
        <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
        <ContextMenuContent className="z-[120] min-w-44">
          <ContextMenuItem onSelect={openRename}><Pencil />改名</ContextMenuItem>
          <ContextMenuSub>
            <ContextMenuSubTrigger><Palette />换色</ContextMenuSubTrigger>
            <ContextMenuSubContent className="min-w-36">
              {PLANNING_GROUP_COLORS.map((option) => (
                <ContextMenuItem key={option.value} onSelect={() => void applyColor(option.value)}>
                  <span className="flex items-center gap-2">
                    <span className="size-2.5 rounded-full" style={{ backgroundColor: option.value }} />
                    {option.label}
                  </span>
                  {currentColorLabel === option.label && <Check size={14} className="ml-auto text-primary" />}
                </ContextMenuItem>
              ))}
              <ContextMenuSeparator />
              <ContextMenuItem onSelect={() => void applyColor(null)}>
                <span className="size-2.5 rounded-full border border-border" />
                恢复默认颜色
              </ContextMenuItem>
            </ContextMenuSubContent>
          </ContextMenuSub>
          <ContextMenuSeparator />
          <ContextMenuItem disabled={!canMovePlanningGroup(groups, group.id, 'up')} onSelect={() => void moveGroup('up')}>
            <ArrowUpToLine />上移
          </ContextMenuItem>
          <ContextMenuItem disabled={!canMovePlanningGroup(groups, group.id, 'down')} onSelect={() => void moveGroup('down')}>
            <ArrowDownToLine />下移
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem className="text-destructive focus:text-destructive" onSelect={() => setPendingDeletion(true)}>
            <Trash2 />删除分组
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>

      <Dialog open={renameOpen} onOpenChange={(nextOpen) => { if (!nextOpen && busyAction !== 'rename') setRenameOpen(false) }}>
        <DialogContent className="max-w-sm gap-0 p-4">
          <DialogHeader>
            <DialogTitle className="text-base">重命名分组</DialogTitle>
          </DialogHeader>
          <form
            onSubmit={(event) => { event.preventDefault(); void submitRename() }}
            className="mt-3 flex items-center gap-2"
          >
            <label className="sr-only" htmlFor={`rename-group-${group.id}`}>分组名称</label>
            <Input
              id={`rename-group-${group.id}`}
              ref={renameInputRef}
              value={renameValue}
              onChange={(event) => setRenameValue(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); setRenameOpen(false) } }}
              maxLength={100}
              placeholder="分组名称"
              className="h-10"
            />
            <Button type="submit" disabled={!renameValue.trim() || busyAction === 'rename'} className="h-10 shrink-0">
              {busyAction === 'rename' ? '保存中…' : '保存'}
            </Button>
          </form>
          <DialogFooter className="mt-3 sm:justify-start">
            <p className="text-xs text-muted-foreground">名称会同步到所有引用该分组的条目。</p>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={pendingDeletion} onOpenChange={(nextOpen) => { if (!nextOpen && busyAction !== 'delete') setPendingDeletion(false) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认删除分组</AlertDialogTitle>
            <AlertDialogDescription>
              删除「{group.name}」后，{usageCount > 0 ? `${usageCount} 个` : '关联的'}条目会变为未分组，内容不会删除。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busyAction === 'delete'}>取消</AlertDialogCancel>
            <AlertDialogAction
              disabled={busyAction === 'delete'}
              onClick={(event) => { event.preventDefault(); void confirmDelete() }}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {busyAction === 'delete' ? '删除中…' : '删除'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
