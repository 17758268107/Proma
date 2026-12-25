import { describe, expect, test } from 'bun:test'
import { mapMacScreenAccessStatus, probeDarwinPermissionsWithElectron } from './darwin-permission-fallback'

describe('macOS 权限检测的 Electron 原生回落', () => {
  test('Given Electron 屏幕访问状态 When 映射 Then granted 为 true 其余已知状态为 false', () => {
    expect(mapMacScreenAccessStatus('granted')).toBe(true)
    expect(mapMacScreenAccessStatus('denied')).toBe(false)
    expect(mapMacScreenAccessStatus('restricted')).toBe(false)
    expect(mapMacScreenAccessStatus('not-determined')).toBe(false)
  })

  test('Given 未知或缺失的访问状态 When 映射 Then 返回未知而非误判', () => {
    expect(mapMacScreenAccessStatus('unknown')).toBeNull()
    expect(mapMacScreenAccessStatus(undefined)).toBeNull()
    expect(mapMacScreenAccessStatus(null)).toBeNull()
  })

  test('Given 非 Electron 运行环境 When 探测权限 Then 返回未知且不抛错', () => {
    const probe = probeDarwinPermissionsWithElectron()
    expect(probe.accessibility).toBeNull()
    expect(probe.screenRecording).toBeNull()
  })
})
