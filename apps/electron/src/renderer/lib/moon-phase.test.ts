import { describe, expect, test } from 'bun:test'
import { buildMoonPhasePath, getLunarPhase, getMoonPhaseName, isMoonlitHour } from './moon-phase'

describe('月相计算与插画', () => {
  test('Given 参考新月时刻 When 计算相位 Then 结果为 0', () => {
    expect(getLunarPhase(new Date(Date.UTC(2000, 0, 6, 18, 14, 0)))).toBeCloseTo(0, 5)
  })

  test('Given 朔望月的中点时刻 When 计算相位 Then 结果为 0.5（满月）', () => {
    const synodic = 29.530588853
    const full = new Date(Date.UTC(2000, 0, 6, 18, 14, 0) + (synodic / 2) * 86_400_000)
    expect(getLunarPhase(full)).toBeCloseTo(0.5, 5)
  })

  test('Given 连续推进的 400 个时刻 When 计算相位 Then 始终落在 [0, 1) 且回到起点', () => {
    for (let i = 0; i < 400; i++) {
      const phase = getLunarPhase(new Date(Date.UTC(2024, 0, 1) + i * 7 * 3_600_000))
      expect(phase).toBeGreaterThanOrEqual(0)
      expect(phase).toBeLessThan(1)
    }
    // 整数个朔望月后应回到同一相位
    const synodic = 29.530588853
    const base = new Date(Date.UTC(2020, 5, 21, 3, 42, 0))
    const advanced = new Date(base.getTime() + 3 * synodic * 86_400_000)
    expect(getLunarPhase(advanced)).toBeCloseTo(getLunarPhase(base), 4)
  })

  test('Given 八个典型相位 When 生成亮面路径 Then 路径以圆心顶部起笔并闭合', () => {
    for (const phase of [0, 0.1, 0.25, 0.4, 0.5, 0.62, 0.75, 0.9]) {
      const path = buildMoonPhasePath(26, phase)
      expect(path.startsWith('M 0 -26')).toBe(true)
      // 外缘半圆 + 晨昏线半椭圆
      expect(path).toContain('A 26 26 0 0 ')
      expect(path).toContain(' 0 -26')
      expect(path.endsWith('Z')).toBe(true)
    }
  })

  test('Given 新月与满月 When 生成路径 Then 晨昏线半轴分别等于与反向等于半径', () => {
    // 新月：晨昏线贴合右缘，亮面面积为 0
    expect(buildMoonPhasePath(26, 0)).toContain('A 26.000 26 0 0 0 0 -26')
    // 满月：晨昏线贴合左缘，亮面为整圆
    expect(buildMoonPhasePath(26, 0.5)).toContain('A 26.000 26 0 0 1 0 -26')
    // 上弦：晨昏线退化为直径（rx=0 时 SVG 按直线处理，扫掠方向不影响结果）
    expect(buildMoonPhasePath(26, 0.25)).toContain('A 0.000 26 0 0 0 0 -26')
  })

  test('Given 八分相附近 When 取月相名称 Then 命名符合农历常识', () => {
    expect(getMoonPhaseName(0)).toBe('新月')
    expect(getMoonPhaseName(0.12)).toBe('娥眉月')
    expect(getMoonPhaseName(0.25)).toBe('上弦月')
    expect(getMoonPhaseName(0.4)).toBe('盈凸月')
    expect(getMoonPhaseName(0.5)).toBe('满月')
    expect(getMoonPhaseName(0.62)).toBe('亏凸月')
    expect(getMoonPhaseName(0.75)).toBe('下弦月')
    expect(getMoonPhaseName(0.88)).toBe('残月')
    expect(getMoonPhaseName(0.99)).toBe('新月')
  })

  test('Given 晚上八点起与凌晨 When 判断夜间时段 Then 显示月相，白天不显示', () => {
    expect(isMoonlitHour(20)).toBe(true)
    expect(isMoonlitHour(23)).toBe(true)
    expect(isMoonlitHour(0)).toBe(true)
    expect(isMoonlitHour(5)).toBe(true)
    expect(isMoonlitHour(6)).toBe(false)
    expect(isMoonlitHour(12)).toBe(false)
    expect(isMoonlitHour(19)).toBe(false)
  })
})
