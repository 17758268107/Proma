import { describe, expect, test } from 'bun:test'
import {
  collectWhiteScreenIssues,
  extractAssetReferences,
  isExternalReference,
  isRootAbsoluteReference,
  type FileProbe,
  type WhiteScreenGuardInput,
} from './white-screen-guard'

const ok: FileProbe = { exists: true, size: 1024 }
const missing: FileProbe = { exists: false, size: 0 }
const empty: FileProbe = { exists: true, size: 0 }

const HEALTHY_HTML = `<!DOCTYPE html>
<html><head>
<script type="module" crossorigin src="./assets/index-abc.js"></script>
<link rel="stylesheet" crossorigin href="./assets/index-abc.css">
</head><body><div id="root"></div></body></html>`

function buildInput(overrides: Partial<WhiteScreenGuardInput> = {}): WhiteScreenGuardInput {
  return {
    entryFiles: [
      { label: '主进程入口 dist/main.cjs', probe: ok },
      { label: '预加载入口 dist/preload.cjs', probe: ok },
    ],
    indexHtml: HEALTHY_HTML,
    referencedAssets: [
      { ref: './assets/index-abc.js', probe: ok },
      { ref: './assets/index-abc.css', probe: ok },
    ],
    requiredElementIds: ['root'],
    ...overrides,
  }
}

describe('白屏防护校验（v0.20.35 对齐）', () => {
  test('Given 入口齐全且引用都能落盘 When 校验 Then 没有任何白屏风险', () => {
    expect(collectWhiteScreenIssues(buildInput())).toEqual([])
  })

  test('Given 主进程入口缺失 When 校验 Then 报出缺失的入口文件', () => {
    const issues = collectWhiteScreenIssues(
      buildInput({
        entryFiles: [
          { label: '主进程入口 dist/main.cjs', probe: missing },
          { label: '预加载入口 dist/preload.cjs', probe: ok },
        ],
      }),
    )
    expect(issues).toEqual(['入口文件缺失：主进程入口 dist/main.cjs'])
  })

  test('Given 预加载入口是空文件 When 校验 Then 报出空入口', () => {
    const issues = collectWhiteScreenIssues(
      buildInput({
        entryFiles: [
          { label: '主进程入口 dist/main.cjs', probe: ok },
          { label: '预加载入口 dist/preload.cjs', probe: empty },
        ],
      }),
    )
    expect(issues).toEqual(['入口文件为空：预加载入口 dist/preload.cjs'])
  })

  test('Given index.html 不存在 When 校验 Then 只报渲染入口缺失并停止引用检查', () => {
    const issues = collectWhiteScreenIssues(
      buildInput({ indexHtml: null, referencedAssets: [{ ref: './assets/gone.js', probe: missing }] }),
    )
    expect(issues).toEqual(['渲染入口缺失：index.html 不存在，启动必白屏'])
  })

  test('Given index.html 内容为空白 When 校验 Then 报渲染入口为空', () => {
    const issues = collectWhiteScreenIssues(buildInput({ indexHtml: '   \n  ' }))
    expect(issues).toEqual(['渲染入口为空：index.html 没有任何内容，启动必白屏'])
  })

  test('Given 缺少 React 挂载元素 When 校验 Then 报出挂载点问题', () => {
    const issues = collectWhiteScreenIssues(
      buildInput({
        indexHtml: '<html><head><script src="./assets/index-abc.js"></script></head><body></body></html>',
      }),
    )
    expect(issues).toContain('index.html 缺少挂载元素 id="root"，React 无法渲染，启动必白屏')
  })

  test('Given 引用的 JS 产物没被拷贝 When 校验 Then 报产物不存在', () => {
    const issues = collectWhiteScreenIssues(
      buildInput({
        referencedAssets: [
          { ref: './assets/index-abc.js', probe: missing },
          { ref: './assets/index-abc.css', probe: ok },
        ],
      }),
    )
    expect(issues).toEqual(['index.html 引用的产物不存在：./assets/index-abc.js'])
  })

  test('Given 引用的 CSS 是空文件 When 校验 Then 报产物为空文件', () => {
    const issues = collectWhiteScreenIssues(
      buildInput({
        referencedAssets: [
          { ref: './assets/index-abc.js', probe: ok },
          { ref: './assets/index-abc.css', probe: empty },
        ],
      }),
    )
    expect(issues).toEqual(['index.html 引用的产物为空文件：./assets/index-abc.css'])
  })

  test('Given 引用写成根绝对路径 When 校验 Then 报 file:// 下不可用', () => {
    const issues = collectWhiteScreenIssues(
      buildInput({
        indexHtml: '<html><head><script src="/assets/index-abc.js"></script></head><body><div id="root"></div></body></html>',
        referencedAssets: [{ ref: '/assets/index-abc.js', probe: ok }],
      }),
    )
    expect(issues).toEqual([
      'index.html 使用了根绝对路径引用「/assets/index-abc.js」：file:// 下会解析到磁盘根，启动必白屏',
    ])
  })

  test('Given index.html 只引用外部资源 When 校验 Then 同时报无本地产物与无 JS 入口', () => {
    const issues = collectWhiteScreenIssues(
      buildInput({
        indexHtml: '<html><head><script src="https://cdn.example.com/x.js"></script></head><body><div id="root"></div></body></html>',
        referencedAssets: [],
      }),
    )
    expect(issues).toEqual([
      'index.html 没有引用任何本地构建产物，页面不会有内容，启动必白屏',
      'index.html 没有引用任何 JavaScript 入口，应用逻辑不会执行，启动必白屏',
    ])
  })

  test('Given 引用带查询串 When 校验 Then 仍识别为 JS 入口不误报', () => {
    const issues = collectWhiteScreenIssues(
      buildInput({
        indexHtml: '<html><head><script src="./assets/index-abc.js?v=2"></script></head><body><div id="root"></div></body></html>',
        referencedAssets: [{ ref: './assets/index-abc.js?v=2', probe: ok }],
      }),
    )
    expect(issues).toEqual([])
  })
})

describe('extractAssetReferences', () => {
  test('Given 多个引用 When 提取 Then 保持出现顺序并按值去重', () => {
    const refs = extractAssetReferences(
      '<link href="./a.css"><script src="./b.js"></script><script src="./a.css"></script><img src=\'./c.png\'>',
    )
    expect(refs).toEqual(['./a.css', './b.js', './c.png'])
  })

  test('Given 正文出现 src 字样 When 提取 Then 不把无引号文本当引用', () => {
    expect(extractAssetReferences('<p>src 是入口目录</p><script src="./x.js"></script>')).toEqual(['./x.js'])
  })
})

describe('引用分类', () => {
  test('Given 网络与内联引用 When 判定 Then 视为外部不参与产物检查', () => {
    expect(isExternalReference('https://example.com/a.js')).toBe(true)
    expect(isExternalReference('http://example.com/a.js')).toBe(true)
    expect(isExternalReference('data:image/png;base64,AAA')).toBe(true)
    expect(isExternalReference('blob:https://example.com/x')).toBe(true)
    expect(isExternalReference('#anchor')).toBe(true)
    expect(isExternalReference('')).toBe(true)
    expect(isExternalReference('./assets/a.js')).toBe(false)
    expect(isExternalReference('/assets/a.js')).toBe(false)
  })

  test('Given 路径形式 When 判定根绝对 Then 只有以斜杠开头的命中', () => {
    expect(isRootAbsoluteReference('/assets/a.js')).toBe(true)
    expect(isRootAbsoluteReference('//cdn.example.com/a.js')).toBe(true)
    expect(isRootAbsoluteReference('./assets/a.js')).toBe(false)
    expect(isRootAbsoluteReference('assets/a.js')).toBe(false)
  })
})
