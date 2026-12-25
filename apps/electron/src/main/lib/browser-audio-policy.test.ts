import { describe, expect, test } from 'bun:test'
import { shouldBrowserTabEmitAudio } from './browser-audio-policy'

describe('受管浏览器音频策略', () => {
  test('Given 前台会话里用户正在查看的标签 When 判断是否允许出声 Then 允许播放声音', () => {
    expect(shouldBrowserTabEmitAudio({ isForegroundSession: true, isPresented: true })).toBe(true)
  })

  test('Given 前台会话里的后台标签（未呈现） When 判断是否允许出声 Then 静音，不会突然出声', () => {
    expect(shouldBrowserTabEmitAudio({ isForegroundSession: true, isPresented: false })).toBe(false)
  })

  test('Given 其他 Agent 会话的标签即使处于呈现状态 When 判断是否允许出声 Then 静音', () => {
    expect(shouldBrowserTabEmitAudio({ isForegroundSession: false, isPresented: true })).toBe(false)
  })

  test('Given 后台会话且标签已隐藏 When 判断是否允许出声 Then 静音', () => {
    expect(shouldBrowserTabEmitAudio({ isForegroundSession: false, isPresented: false })).toBe(false)
  })
})
