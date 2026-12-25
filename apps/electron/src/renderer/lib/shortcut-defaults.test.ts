import { describe, expect, test } from 'bun:test'
import { DEFAULT_SHORTCUTS } from './shortcut-defaults'

describe('native zoom shortcuts', () => {
  test('整窗缩放改用 Cmd/Ctrl+Shift 组合，为分轴字号让位（v0.22.97）', () => {
    expect(DEFAULT_SHORTCUTS.find((shortcut) => shortcut.id === 'zoom-in')).toMatchObject({
      defaultMac: 'Cmd+Shift+Plus',
      defaultWin: 'Ctrl+Shift+Plus',
      readonly: true,
    })
    expect(DEFAULT_SHORTCUTS.find((shortcut) => shortcut.id === 'zoom-out')).toMatchObject({
      defaultMac: 'Cmd+Shift+Minus',
      defaultWin: 'Ctrl+Shift+Minus',
      readonly: true,
    })
    expect(DEFAULT_SHORTCUTS.find((shortcut) => shortcut.id === 'reset-zoom')).toMatchObject({
      defaultMac: 'Cmd+Shift+0',
      defaultWin: 'Ctrl+Shift+0',
      readonly: true,
    })
  })

  test('纯 Cmd/Ctrl 加减号绑定分轴字号（v0.22.0）', () => {
    expect(DEFAULT_SHORTCUTS.find((shortcut) => shortcut.id === 'font-size-increase')).toMatchObject({
      defaultMac: 'Cmd+Plus',
      defaultWin: 'Ctrl+Plus',
      readonly: true,
    })
    expect(DEFAULT_SHORTCUTS.find((shortcut) => shortcut.id === 'font-size-decrease')).toMatchObject({
      defaultMac: 'Cmd+Minus',
      defaultWin: 'Ctrl+Minus',
      readonly: true,
    })
  })
})
