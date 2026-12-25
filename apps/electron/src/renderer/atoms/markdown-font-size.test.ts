import { describe, expect, test } from 'bun:test'
import { clampFontSizePx } from '../../types'
import { getFontSizeRange, normalizeFontSizePx } from './markdown-font-size'

describe('三轴字号范围（连续 px 步进）', () => {
  test('正文轴 12-20，默认 15', () => {
    expect(getFontSizeRange('content')).toEqual({ min: 12, max: 20, default: 15 })
  })

  test('代码轴与终端轴 10-18，默认 13', () => {
    expect(getFontSizeRange('code')).toEqual({ min: 10, max: 18, default: 13 })
    expect(getFontSizeRange('terminal')).toEqual({ min: 10, max: 18, default: 13 })
  })

  test('步进值按各轴上下限钳制，不会越界', () => {
    const content = getFontSizeRange('content')
    expect(clampFontSizePx(content.max + 5, content)).toBe(content.max)
    expect(clampFontSizePx(content.min - 5, content)).toBe(content.min)
    expect(clampFontSizePx(14.4, getFontSizeRange('code'))).toBe(14)
    // 非数字（脏数据 / 缺省）不钳制，交给调用方回落
    expect(clampFontSizePx('15', content)).toBeUndefined()
    expect(clampFontSizePx(undefined, content)).toBeUndefined()
  })
})

describe('normalizeFontSizePx（数值字段优先，旧三档只读兼容）', () => {
  test('数值字段优先于旧档位字段', () => {
    expect(normalizeFontSizePx('content', { contentFontSizePx: 18, markdownFontSize: 'small' })).toBe(18)
  })

  test('缺少数值字段时按旧三档字段读取当年的实际字号', () => {
    expect(normalizeFontSizePx('content', { markdownFontSize: 'small' })).toBe(13)
    expect(normalizeFontSizePx('content', { markdownFontSize: 'large' })).toBe(17)
    expect(normalizeFontSizePx('code', { codeFontSize: 'small' })).toBe(11)
    expect(normalizeFontSizePx('code', { codeFontSize: 'large' })).toBe(15)
    expect(normalizeFontSizePx('terminal', { terminalFontSize: 'medium' })).toBe(13)
    expect(normalizeFontSizePx('terminal', { terminalFontSize: 'large' })).toBe(15)
  })

  test('数值与旧档位都缺省时使用该轴默认值', () => {
    expect(normalizeFontSizePx('content', {})).toBe(15)
    expect(normalizeFontSizePx('code', {})).toBe(13)
    expect(normalizeFontSizePx('terminal', {})).toBe(13)
  })

  test('数值越界时按该轴上下限钳制', () => {
    expect(normalizeFontSizePx('content', { contentFontSizePx: 99 })).toBe(20)
    expect(normalizeFontSizePx('content', { contentFontSizePx: 1 })).toBe(12)
    expect(normalizeFontSizePx('code', { codeFontSizePx: 27 })).toBe(18)
    expect(normalizeFontSizePx('terminal', { terminalFontSizePx: 4 })).toBe(10)
  })

  test('脏数据回落到旧档位或默认值，不会渲染出 NaN 字号', () => {
    expect(normalizeFontSizePx('code', { codeFontSizePx: Number.NaN, codeFontSize: 'small' })).toBe(11)
    expect(normalizeFontSizePx('code', { codeFontSizePx: null as unknown as number })).toBe(13)
  })
})
