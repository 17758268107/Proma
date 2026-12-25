/**
 * 月相计算与插画路径。
 *
 * 用于首页夜间（20:00 起）显示的月相插画：以朔望月平均长度 29.530588853 天、
 * 参考新月 2000-01-06 18:14 UTC 推算当前月龄，再换算成 0–1 的相位。
 */

/** 朔望月平均长度（天） */
const SYNODIC_MONTH_DAYS = 29.530588853

/** 参考新月时刻（UTC 毫秒）：2000-01-06 18:14 */
const REFERENCE_NEW_MOON_UTC = Date.UTC(2000, 0, 6, 18, 14, 0)

/** 中文月相名称 */
export type MoonPhaseName =
  | '新月'
  | '娥眉月'
  | '上弦月'
  | '盈凸月'
  | '满月'
  | '亏凸月'
  | '下弦月'
  | '残月'

/**
 * 返回给定时刻的月相相位：0 为新月，0.5 为满月，1 再次回到新月。
 */
export function getLunarPhase(date: Date = new Date()): number {
  const days = (date.getTime() - REFERENCE_NEW_MOON_UTC) / 86_400_000
  const age = ((days % SYNODIC_MONTH_DAYS) + SYNODIC_MONTH_DAYS) % SYNODIC_MONTH_DAYS
  return age / SYNODIC_MONTH_DAYS
}

/** 月相相位对应的中文名称（以 1 天容差归入八分相）。 */
export function getMoonPhaseName(phase: number): MoonPhaseName {
  const tolerance = 1 / SYNODIC_MONTH_DAYS
  if (phase < tolerance || phase > 1 - tolerance) return '新月'
  if (Math.abs(phase - 0.25) < tolerance) return '上弦月'
  if (Math.abs(phase - 0.5) < tolerance) return '满月'
  if (Math.abs(phase - 0.75) < tolerance) return '下弦月'
  if (phase < 0.25) return '娥眉月'
  if (phase < 0.5) return '盈凸月'
  if (phase < 0.75) return '亏凸月'
  return '残月'
}

/**
 * 构造被照亮区域的 SVG 路径（以 (0,0) 为圆心、radius 为半径）。
 *
 * 画法：从顶部沿外缘（左/右半圆）走到底部，再由晨昏线（半长轴为
 * `radius · |cos(2π·phase)|` 的半椭圆）回到顶部闭合。
 * 北半球视角：盈（waxing）时右侧被照亮，亏（waning）时左侧被照亮。
 */
export function buildMoonPhasePath(radius: number, phase: number): string {
  const normalized = ((phase % 1) + 1) % 1
  const cos = Math.cos(2 * Math.PI * normalized)
  const rx = Math.abs(cos) * radius
  const waxing = normalized <= 0.5
  // 外缘：盈时走右半圆（顺时针），亏时走左半圆（逆时针）
  const limbSweep = waxing ? 1 : 0
  // 晨昏线：与外缘同侧（贴合）时反向，越过圆心时与外缘同向
  const terminatorSweep = (cos > 0) === waxing ? 0 : 1
  return [
    `M 0 ${-radius}`,
    `A ${radius} ${radius} 0 0 ${limbSweep} 0 ${radius}`,
    `A ${rx.toFixed(3)} ${radius} 0 0 ${terminatorSweep} 0 ${-radius}`,
    'Z',
  ].join(' ')
}

/** 夜间时段：20:00 起（含凌晨）显示月相插画。 */
export function isMoonlitHour(hour: number): boolean {
  return hour >= 20 || hour < 6
}
