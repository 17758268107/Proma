/**
 * 原生联网检索纯函数测试（v0.22.28）
 *
 * 覆盖：HTML 正文抽取、非正文剔除、截断标记、SSRF 与协议拦截、
 * 搜索结果解析（Bing / DuckDuckGo / 兜底）、结果格式化。
 */

import { describe, expect, test } from 'bun:test'
import {
  checkSafeHttpUrl,
  formatSearchResults,
  htmlToPlainText,
  parseSearchResults,
  truncateForModel,
} from './web-fetch-text'
import { fetchWebPage } from './web-search-service'

describe('URL 安全校验', () => {
  test('Given 正常 https 链接 When 校验 Then 通过', () => {
    const check = checkSafeHttpUrl('https://example.com/a?b=1')
    expect(check.ok).toBe(true)
    expect(check.url?.hostname).toBe('example.com')
  })

  test('Given 非 http 协议 When 校验 Then 拒绝', () => {
    expect(checkSafeHttpUrl('file:///etc/passwd').ok).toBe(false)
    expect(checkSafeHttpUrl('ftp://example.com').ok).toBe(false)
    expect(checkSafeHttpUrl('javascript:alert(1)').ok).toBe(false)
  })

  test('Given 内网与环回地址 When 校验 Then 拒绝', () => {
    for (const raw of [
      'http://localhost:8080/x',
      'http://127.0.0.1/admin',
      'http://10.1.2.3/',
      'http://172.16.5.4/',
      'http://192.168.1.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]/',
    ]) {
      const check = checkSafeHttpUrl(raw)
      expect(check.ok).toBe(false)
      expect(check.reason).toContain('拒绝')
    }
  })

  test('Given 无法解析的 URL When 校验 Then 拒绝并说明', () => {
    const check = checkSafeHttpUrl('not a url')
    expect(check.ok).toBe(false)
    expect(check.reason).toContain('无法解析')
  })
})

describe('HTML 转纯文本', () => {
  test('Given 带正文的页面 When 转换 Then 保留标题与段落', () => {
    const html = '<html><head><title>示例</title></head><body><h1>大标题</h1><p>第一段正文。</p><p>第二段正文。</p></body></html>'
    const text = htmlToPlainText(html)
    expect(text).toContain('# 大标题')
    expect(text).toContain('第一段正文。')
    expect(text).toContain('第二段正文。')
  })

  test('Given 脚本与样式 When 转换 Then 内容不进入正文', () => {
    const html = '<body><script>var secret = 1;</script><style>.x{color:red}</style><p>可见正文</p></body>'
    const text = htmlToPlainText(html)
    expect(text).toContain('可见正文')
    expect(text).not.toContain('secret')
    expect(text).not.toContain('color:red')
  })

  test('Given 导航与页脚 When 转换 Then 整块剔除', () => {
    const html = '<body><nav>首页 关于 联系</nav><main><p>主要内容</p></main><footer>版权信息</footer></body>'
    const text = htmlToPlainText(html)
    expect(text).toContain('主要内容')
    expect(text).not.toContain('版权信息')
    expect(text).not.toContain('首页 关于')
  })

  test('Given 列表 When 转换 Then 每项带列表标记', () => {
    const text = htmlToPlainText('<ul><li>项目 A</li><li>项目 B</li></ul>')
    expect(text).toContain('- 项目 A')
    expect(text).toContain('- 项目 B')
  })

  test('Given 链接 When 转换 Then 保留为 Markdown 链接', () => {
    const text = htmlToPlainText('<p>详见 <a href="https://a.example/doc">官方文档</a>。</p>')
    expect(text).toContain('[官方文档](https://a.example/doc)')
  })

  test('Given HTML 实体 When 转换 Then 正确解码', () => {
    const text = htmlToPlainText('<p>A &amp; B &lt;tag&gt; &#x4F60;&#x597D;</p>')
    expect(text).toContain('A & B <tag>')
    expect(text).toContain('你好')
  })

  test('Given 连续空行 When 转换 Then 压缩为空行分隔', () => {
    const text = htmlToPlainText('<p>一</p>\n\n\n\n<p>二</p>')
    expect(text).toBe('一\n\n二')
  })
})

describe('长度截断', () => {
  test('Given 未超限 When 截断 Then 原样返回', () => {
    const result = truncateForModel('短文本', 100)
    expect(result.text).toBe('短文本')
    expect(result.truncated).toBe(false)
  })

  test('Given 超限 When 截断 Then 截到上限并加说明', () => {
    const result = truncateForModel('x'.repeat(200), 50)
    expect(result.truncated).toBe(true)
    expect(result.text.startsWith('x'.repeat(50))).toBe(true)
    expect(result.text).toContain('内容已截断')
  })
})

describe('搜索结果解析', () => {
  test('Given Bing 结构 When 解析 Then 抽取标题、链接与摘要', () => {
    const html = `<ol id="b_results">
      <li class="b_algo"><h2><a href="https://one.example/a">第一条结果</a></h2><div><p>这是第一条的摘要。</p></div></li>
      <li class="b_algo"><h2><a href="https://two.example/b">第二条结果</a></h2><div><p>这是第二条的摘要。</p></div></li>
    </ol>`
    const results = parseSearchResults(html)
    expect(results).toHaveLength(2)
    expect(results[0]).toEqual({ title: '第一条结果', url: 'https://one.example/a', snippet: '这是第一条的摘要。' })
  })

  test('Given DuckDuckGo 重定向链接 When 解析 Then 还原真实地址', () => {
    const html = `<div class="result__body"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fddg.example%2Fx">DDG 结果</a><a class="result__snippet">DDG 摘要</a></div>`
    const results = parseSearchResults(html)
    expect(results).toHaveLength(1)
    expect(results[0]!.url).toBe('https://ddg.example/x')
    expect(results[0]!.snippet).toBe('DDG 摘要')
  })

  test('Given 只有普通标题链接 When 解析 Then 走兜底抽取', () => {
    const html = '<div><h3><a href="http://fallback.example/p">兜底标题</a></h3></div>'
    const results = parseSearchResults(html)
    expect(results).toHaveLength(1)
    expect(results[0]!.title).toBe('兜底标题')
  })

  test('Given 空结果页 When 解析 Then 返回空数组', () => {
    expect(parseSearchResults('<html><body>没有结果</body></html>')).toEqual([])
  })

  test('Given 重复 URL When 解析 Then 去重', () => {
    const html = '<li class="b_algo"><h2><a href="https://dup.example">A</a></h2><p>x</p></li><li class="b_algo"><h2><a href="https://dup.example">B</a></h2><p>y</p></li>'
    expect(parseSearchResults(html)).toHaveLength(1)
  })
})

describe('检索结果格式化', () => {
  test('Given 有结果 When 格式化 Then 含编号与来源链接', () => {
    const text = formatSearchResults('测试词', [
      { title: '标题一', url: 'https://a.example', snippet: '摘要一' },
      { title: '标题二', url: 'https://b.example', snippet: '' },
    ])
    expect(text).toContain('1. 标题一')
    expect(text).toContain('https://a.example')
    expect(text).toContain('摘要一')
    expect(text).toContain('共 2 条')
  })

  test('Given 无结果 When 格式化 Then 提示换词或改用抓取', () => {
    const text = formatSearchResults('测试词', [])
    expect(text).toContain('没有检索到')
    expect(text).toContain('WebFetch')
  })
})

describe('抓取安全边界', () => {
  test('Given 内网地址 When 抓取 Then 在发请求前拒绝', async () => {
    await expect(fetchWebPage('http://127.0.0.1:9/admin')).rejects.toThrow('拒绝访问内网地址')
  })

  test('Given 非 http 协议 When 抓取 Then 拒绝', async () => {
    await expect(fetchWebPage('file:///etc/passwd')).rejects.toThrow('不支持的协议')
  })
})
