import assert from 'node:assert/strict'
import test from 'node:test'
import { loadWeb } from './load-web.mjs'

const { extractPage } = loadWeb('src/main/ai/web/extract.ts')
const { extractSearch } = loadWeb('src/main/ai/web/search.ts')
const { searchUrl } = loadWeb('src/main/ai/web/links.ts')

function response(
  body,
  contentType = 'text/html; charset=UTF-8',
  url = 'https://example.com/docs/page'
) {
  return { body: Buffer.from(body), contentType, url: new URL(url), headers: {}, status: 200 }
}

test('仅在本机转 Markdown，保留标题、代码、表格和正文链接，不执行脚本或改写全局对象', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('解析期间不应请求网络'))
  const globals = () =>
    ['getComputedStyle', 'window', 'document', 'Node', 'DOMParser'].map((name) =>
      Object.getOwnPropertyDescriptor(globalThis, name)
    )
  const before = globals()
  const page = await extractPage(
    response(`<!doctype html>
    <html><head><title>开发指南</title><base href="/manual/">
      <link rel="stylesheet" href="https://example.org/theme.css">
      <script src="https://example.org/remote.js"></script></head>
    <body onload="fetch('/onload')">
      <nav><a href="/home">主站导航</a></nav>
      <article><h1>开发指南</h1>
        <h2>示例</h2><p>下面是帮助理解参数的一个例子，请参考 <a href="./intro">安装说明</a>。</p>
        <pre><code class="language-js">if (n &lt; 5) {\n  return 10\n}</code></pre>
        <table><thead><tr><th>参数</th><th>含义</th></tr></thead><tbody><tr><td>mode</td><td>模式</td></tr></tbody></table>
        <a href="./intro#again">重复链接</a><a href="#local">页内链接</a>
        <a href="javascript:fetch('/js')">脚本链接</a><a href="https://127.0.0.1/">私有地址</a>
        <a href="https://name:sample-secret@example.com/read">登录链接</a>
        <span hidden>不可见内容</span><script>fetch('/inline')</script>
        <img src="https://example.org/image.png" onerror="fetch('/image')">
        <iframe src="https://example.org/frame">框架内文字</iframe>
      </article><footer><a href="/contact">底部导航</a></footer>
    </body></html>`)
  )
  assert.equal(page.title, '开发指南')
  assert.match(page.content, /## 示例/)
  assert.ok(page.content.includes('```js\nif (n < 5) {\n  return 10\n}\n```'))
  assert.match(page.content, /\| mode \| 模式 \|/)
  assert.match(page.content, /\[安装说明\]\(https:\/\/example\.com\/manual\/intro\)/)
  assert.doesNotMatch(
    page.content,
    /主站导航|底部导航|不可见内容|框架内文字|fetch\(|image\.png|127\.0\.0\.1|sample-secret/
  )
  assert.deepEqual(page.links, [{ title: '安装说明', url: 'https://example.com/manual/intro' }])
  await extractPage(
    response(
      '<main><p>只有本地的文字。</p></main>',
      'text/html',
      'https://www.youtube.com/watch?v=example'
    )
  )
  assert.equal(fetch.mock.callCount(), 0)
  assert.deepEqual(globals(), before)
})

test('HTML 片段和已渲染的 DOM 均可读，正文链接去重并且最多保留三十条', async () => {
  const fragment = await extractPage(
    response('<main><p>渲染后的正文含有<a href="../more">后续内容</a>。</p></main>')
  )
  assert.match(fragment.content, /渲染后的正文/)
  assert.deepEqual(fragment.links, [{ title: '后续内容', url: 'https://example.com/more' }])
  const links = Array.from(
    { length: 35 },
    (_, i) => `<p>参阅本章节的每项说明和完整的用法示例：<a href="./${i}">第 ${i} 节</a>。</p>`
  ).join('')
  const page = await extractPage(response(`<html><body><main>${links}</main></body></html>`))
  assert.equal(page.links.length, 30)
  assert.equal(page.links[29].url, 'https://example.com/docs/29')
})

test('文本、代码、JSON、YAML 和 Markdown 保持缩进及原始内容，按字符集解码', async () => {
  for (const mime of [
    'text/plain',
    'application/javascript',
    'application/json',
    'application/yaml',
    'text/x-python'
  ]) {
    const text = '  {\n    "key": "<code>正文</code>"\n  }\n'
    assert.equal((await extractPage(response(text, mime))).content, text)
  }
  const md = '# 手册\n\n[简介](./intro) [无效](file:///tmp/a)\n\n```ts\n  return 42\n```'
  const page = await extractPage(response(md, 'text/markdown'))
  assert.equal(page.title, '手册')
  assert.equal(page.content, md)
  assert.deepEqual(page.links, [{ title: '简介', url: 'https://example.com/docs/intro' }])
  const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4])
  assert.equal((await extractPage(response(gbk, 'text/plain; charset=gbk'))).content, '中文')
  const html = Buffer.concat([
    Buffer.from('<html><head><meta charset=gbk></head><body><p>'),
    gbk,
    Buffer.from('</p></body></html>')
  ])
  assert.match((await extractPage(response(html, 'text/html'))).content, /中文/)
})

test('拒绝二进制、错误编码、空响应和待加载页面，验证码与空正文分开提示', async () => {
  for (const fixture of [
    response('binary', 'application/octet-stream'),
    response('%PDF-1.5', 'text/plain'),
    response(Buffer.from([1, 0, 2]), 'text/plain'),
    response('abc', 'text/plain; charset=unknown')
  ])
    await assert.rejects(extractPage(fixture), { name: 'WebError', code: 'WEB_UNSUPPORTED' })
  for (const html of [
    '',
    '<script>fetch("/run")</script><div id="root"></div>',
    '<main>正在加载…</main>',
    '<div id="app">You need to enable JavaScript to run this app.</div><script src="/app.js"></script>'
  ])
    await assert.rejects(extractPage(response(html)), { code: 'WEB_EMPTY' })
  for (const html of [
    '<title>Just a moment...</title><p>检查中</p>',
    '<div class="g-recaptcha"></div>',
    '<p>请完成以下人机验证</p>'
  ])
    await assert.rejects(extractPage(response(html)), { code: 'WEB_BLOCKED' })
  const page = await extractPage(
    response('<article><h1>关于 CAPTCHA</h1><p>如何给网站增加验证码功能？</p></article>')
  )
  assert.match(page.content, /如何给网站增加验证码功能/)
})

test('搜索词作为单个查询参数传给选定的公开 HTML 端点', () => {
  for (const [engine, endpoint] of [
    ['bing', 'https://www.bing.com/search'],
    ['duckduckgo', 'https://html.duckduckgo.com/html/']
  ]) {
    const query = '文档 & ! # C++ / 版本?'
    const url = searchUrl(engine, query)
    assert.equal(url.origin + url.pathname, endpoint)
    assert.deepEqual([...url.searchParams], [['q', query]])
    assert.equal(url.hash, '')
  }
})

test('Bing 提取真实目标与摘要，忽略重复、不可公开和无效的跳转地址', () => {
  const wrapped = (url) => `/ck/a?!&amp;u=a1${Buffer.from(url).toString('base64url')}&amp;ntb=1`
  const hit = (url) =>
    `<li class="b_algo"><h2><a href="${url}">Node.js <b>文档</b></a></h2><div class="b_caption"><p>开发    参考</p></div></li>`
  const target = 'https://nodejs.org/en/docs?lang=en&tab=dev'
  const html = `<ol id="b_results">${hit(wrapped(target))}${hit(target)}${hit(wrapped('http://127.0.0.1/'))}${hit('/ck/a?u=a1!')}${hit('https://example.com/next')}</ol>`
  const result = extractSearch(
    'bing',
    response(html, 'text/html', searchUrl('bing', 'Node.js 文档'))
  )
  assert.deepEqual(result, [
    { title: 'Node.js 文档', url: target, snippet: '开发 参考' },
    { title: 'Node.js 文档', url: 'https://example.com/next', snippet: '开发 参考' }
  ])
})

test('DuckDuckGo HTML 还原 uddg，过滤广告、重复项和非公开网址，结果最多十条', () => {
  const hit = (href, extra = '') =>
    `<div class="result web-result ${extra}"><a class="result__a" href="${href}">资料 &amp; 示例</a><a class="result__snippet">摘要</a></div>`
  const wrapped = (url) => `//duckduckgo.com/l/?uddg=${encodeURIComponent(url)}&amp;rut=abc`
  const target = 'https://example.org/guide?a=1&b=2'
  const html =
    hit('https://example.org/ad', 'result--ad') +
    hit(wrapped(target)) +
    hit(target) +
    hit(wrapped('file:///tmp/a')) +
    Array.from({ length: 15 }, (_, i) => hit(`https://example.org/result/${i}`)).join('')
  const result = extractSearch(
    'duckduckgo',
    response(html, 'text/html', searchUrl('duckduckgo', '文档'))
  )
  assert.equal(result.length, 10)
  assert.deepEqual(result[0], { title: '资料 & 示例', url: target, snippet: '摘要' })
  assert.equal(result[9].url, 'https://example.org/result/8')
})

test('明确区分无匹配、验证码、访问限制与无法识别的页面，不以空数组掩盖异常', () => {
  assert.deepEqual(extractSearch('bing', response('<li class="b_no">没有匹配的结果</li>')), [])
  assert.deepEqual(
    extractSearch(
      'duckduckgo',
      response('<div class="no-results">No results found for this query</div>')
    ),
    []
  )
  for (const fixture of [
    response('<div id="b_captcha"></div>'),
    response('<form id="challenge-form"></form>'),
    response('<p>Please solve the challenge below to continue.</p>'),
    { ...response(''), status: 429 }
  ])
    assert.throws(() => extractSearch('bing', fixture), { code: 'WEB_BLOCKED' })
  assert.throws(() => extractSearch('duckduckgo', response('<p>未知页面</p>')), {
    code: 'SEARCH_PARSE'
  })
})
