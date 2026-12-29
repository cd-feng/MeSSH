import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { loadWeb } from './load-web.mjs'

const { createWebRequest, publicUrl, hasUrlCredentials, isWebTextType } = loadWeb(
  'src/main/ai/web/network.ts'
)
const origin = 'https://www.example.com'
const ipv4 = { address: '8.8.8.8', family: 4 }
const ipv6 = { address: '2606:4700:4700::1111', family: 6 }

// 模拟 Chromium 会话的路由、请求和响应事件。实际系统代理的 CONNECT 握手另用 Electron 验证。
function offline(t, replies = [], peer = ipv4.address) {
  const hooks = {}
  const lookup = t.mock.fn(async () => ({ endpoints: [ipv4, ipv6] }))
  const route = t.mock.fn(async () => 'DIRECT')
  const session = {
    resolveProxy: route,
    resolveHost: lookup,
    webRequest: {
      onBeforeRequest: (fn) => {
        hooks.before = fn
      },
      onHeadersReceived: (fn) => {
        hooks.headers = fn
      },
      onErrorOccurred: (fn) => {
        hooks.error = fn
      }
    }
  }
  const calls = []
  const sent = Promise.withResolvers()
  let nextId = 0
  const fetch = createWebRequest(session, {
    request(options) {
      const req = new EventEmitter()
      const id = ++nextId
      const fail = () => req.emit('error', new Error('net::ERR_BLOCKED_BY_CLIENT'))
      req.abort = () => {
        req.aborted = true
        hooks.error({ id })
        req.emit('abort')
      }
      req.end = () =>
        hooks.before({ id, url: options.url }, ({ cancel }) => {
          if (req.aborted) return
          if (cancel) return fail()
          calls.push({ options, req })
          const {
            status = 200,
            headers = {},
            body = 'ok',
            pending = false,
            ip = peer
          } = replies.shift() ?? {}
          hooks.headers({ id, ip }, ({ cancel }) => {
            if (cancel) return fail()
            if (headers.location) {
              req.emit('redirect', status, 'GET', new URL(headers.location, options.url).href, {})
              req.emit('error', new Error('Redirect was cancelled'))
              return
            }
            const res = new EventEmitter()
            res.statusCode = status
            res.headers = { 'content-type': 'text/html; charset=utf-8', ...headers }
            req.emit('response', res)
            for (const chunk of Array.isArray(body) ? body : [body])
              res.emit('data', Buffer.from(chunk))
            if (!pending) res.emit('end')
            sent.resolve()
          })
        })
      return req
    }
  })
  const fetchPage = (path = '/', options = {}) =>
    fetch(new URL(path, origin), { signal: new AbortController().signal, ...options })
  return { fetchPage, route, lookup, calls, session, sent: sent.promise }
}

test('规范化公开 HTTPS、相对链接和普通搜索词，仅去除锚点', () => {
  assert.equal(publicUrl('../i#anchor', origin + '/a/b').href, origin + '/i')
  assert.equal(
    publicUrl('https://EXAMPLE.com:443/a?q=api+key').href,
    'https://example.com/a?q=api+key'
  )
  assert.equal(publicUrl('https://例子.com/').hostname, 'xn--fsqu00a.com')
  assert.equal(publicUrl('https://[2606:4700:4700::1111]/').hostname, `[${ipv6.address}]`)
  for (const url of [
    'https://www.bing.com/search?q=ssh+key',
    'https://html.duckduckgo.com/html/?q=API%20token'
  ]) {
    assert.equal(publicUrl(url).href, url)
  }
})

test('拒绝私网、特殊用途地址、非常规 URL、控制字符及非标准端口', () => {
  for (const host of [
    'localhost',
    'abc.localhost.',
    'host.local',
    'x.internal',
    'router.home.arpa',
    'printer',
    '10.1.1.1',
    '172.16.0.1',
    '192.168.0.1',
    '0x7f000001',
    '127.1',
    '2130706433',
    '100.64.1.1',
    '169.254.169.254',
    '198.18.0.1',
    '192.0.2.1',
    '224.1.2.3',
    '[::1]',
    '[fc00::1]',
    '[fe80::1]',
    '[::ffff:7f00:1]',
    '[64:ff9b::7f00:1]',
    '[2001:db8::1]',
    '[2002:7f00:1::]',
    '[3fff::1]'
  ])
    assert.throws(() => publicUrl(`https://${host}/`), { name: 'WebError' })
  for (const url of [
    'file:///tmp',
    'http://example.com',
    'https:example.com',
    'https:///example.com',
    `${origin}:444`,
    `${origin}/a\rb`,
    `${origin}/%0A`,
    `${origin}/%E2%80%AE`,
    `${origin}\\example.com`,
    `${origin}/` + 'z'.repeat(8192)
  ]) {
    assert.throws(() => publicUrl(url), { name: 'WebError' })
  }
})

test('签名及编码后的参数仅作脱敏标记，不影响请求；不接受内嵌登录认证', () => {
  assert.throws(() => publicUrl('https://user:pass@example.com/'), { code: 'URL_INVALID' })
  for (const value of [
    `${origin}/docs/ghp_1234567890abcdef/page`,
    ...[
      '?X-Amz-Signature=hidden',
      '?a=1&api%5Fkey=hidden',
      '#access_token=hidden',
      '#/path?auth=hidden',
      '?q=1%26password%3Dhidden',
      '?redirect=%3Fsid%3Dhidden'
    ].map((suffix) => origin + suffix)
  ]) {
    assert.equal(hasUrlCredentials(new URL(value)), true)
    assert.equal(publicUrl(value).href, new URL(value).href.split('#')[0])
  }
})

test('拒绝混合解析结果，取消或无效 URL 不发请求', async (t) => {
  const { calls, lookup, fetchPage } = offline(t)
  await assert.rejects(fetchPage('https://127.0.0.1'), { code: 'URL_BLOCKED' })
  await assert.rejects(fetchPage('/', { signal: AbortSignal.abort() }), { name: 'AbortError' })
  assert.equal(lookup.mock.callCount(), 0)
  for (const addresses of [
    [],
    [ipv4, { address: 'fe80::1', family: 6 }],
    [ipv6, { address: '10.0.1.1', family: 4 }]
  ]) {
    lookup.mock.mockImplementation(async () => ({ endpoints: addresses }))
    await assert.rejects(fetchPage(), { code: 'URL_BLOCKED' })
  }
  assert.equal(calls.length, 0)
})

test('系统代理或 PAC 选中代理时，原样传入域名，不进行本机目标解析、不拒绝本地代理', async (t) => {
  const { calls, route, lookup, fetchPage } = offline(t, [], '127.0.0.1')
  const target = 'https://ui-sdk.dev/'
  lookup.mock.mockImplementation(async () => {
    throw new Error('本机无法解析目标')
  })
  for (const rule of [
    'PROXY 127.0.0.1:7890',
    'SOCKS5 localhost:1080',
    'HTTPS proxy.example.com:443; DIRECT'
  ]) {
    route.mock.mockImplementation(async () => rule)
    assert.equal((await fetchPage(target)).status, 200)
    assert.equal(calls.at(-1).options.url, target)
  }
  assert.equal(lookup.mock.callCount(), 0)
  assert.equal(route.mock.callCount(), 3)
  for (const host of ['localhost', '127.0.0.1', '192.168.1.1', '198.18.1.0'])
    await assert.rejects(fetchPage(`https://${host}/`), { code: 'URL_BLOCKED' })
  assert.equal(calls.length, 3)
})

test('透明代理的域名映射可用，不能直接输入合成 IP，也不放宽混合内网解析', async (t) => {
  for (const address of ['198.18.0.1', '198.19.255.254']) {
    const { calls, lookup, fetchPage } = offline(t, [], address)
    lookup.mock.mockImplementation(async () => ({ endpoints: [{ address }] }))
    await fetchPage('https://ui-sdk.dev/')
    assert.equal(calls[0].options.url, 'https://ui-sdk.dev/')
    await assert.rejects(fetchPage(`https://${address}/`), { code: 'URL_BLOCKED' })
    lookup.mock.mockImplementation(async () => ({
      endpoints: [{ address }, { address: '127.0.0.1' }]
    }))
    await assert.rejects(fetchPage(), { code: 'URL_BLOCKED' })
    assert.equal(calls.length, 1)
  }
})

test('系统解析或路由出错时不泄露地址，也不改用其他网络', async (t) => {
  const { calls, lookup, route, fetchPage } = offline(t)
  lookup.mock.mockImplementation(async () => {
    throw new Error('ENOTFOUND www.example.com')
  })
  await assert.rejects(fetchPage(), (error) => {
    assert.equal(error.code, 'URL_BLOCKED')
    assert.doesNotMatch(error.message, /ENOTFOUND|example/)
    return true
  })
  route.mock.mockImplementation(async () => {
    throw new Error('proxy.example.com')
  })
  await assert.rejects(fetchPage(), { code: 'URL_BLOCKED' })
  assert.equal(calls.length, 0)
})

test('正文和动态脚本共用文本类型判断，拒绝伪装的二进制类型', () => {
  for (const type of [
    'text/html;charset=UTF-8',
    'application/X-YAML',
    'application/vnd.app+json',
    'application/x-sh',
    'application/typescript'
  ]) {
    assert.equal(isWebTextType(type), true)
  }
  for (const type of ['', 'application/json-zip', 'application/octet-stream', 'image/png']) {
    assert.equal(isWebTextType(type), false)
  }
})

test('直连时复核双栈结果，用原始 HTTPS 网址，不携带凭据，仅保留安全头', async (t) => {
  const safe = {
    'content-security-policy': "default-src 'self'",
    'access-control-allow-origin': '*'
  }
  const { lookup, calls, fetchPage, session } = offline(
    t,
    [{ headers: { ...safe, 'set-cookie': 'x=y', 'x-secret': 'private' } }],
    ipv6.address
  )
  const res = await fetchPage('/a?q=yes#ignored')
  const { options } = calls[0]
  assert.equal(lookup.mock.callCount(), 1)
  assert.equal(lookup.mock.calls[0].arguments[0], 'www.example.com')
  assert.equal(options.session, session)
  assert.equal(options.method, 'GET')
  assert.equal(options.url, origin + '/a?q=yes')
  assert.equal(options.redirect, 'manual')
  assert.equal(options.credentials, 'omit')
  assert.equal(options.cache, 'no-store')
  assert.equal(options.referrerPolicy, 'no-referrer')
  assert.doesNotMatch(JSON.stringify(options.headers), /cookie|authorization|referer|ignored/i)
  assert.deepEqual(res.headers, safe)
  assert.equal(res.status, 200)
  assert.equal(res.contentType, 'text/html; charset=utf-8')
  assert.equal(res.body.toString(), 'ok')
})

test('直连响应的地址与同一会话解析结果不一致时拒收', async (t) => {
  const { calls, fetchPage } = offline(t, [], '1.1.1.1')
  await assert.rejects(fetchPage(), { code: 'URL_BLOCKED' })
  assert.equal(calls[0].req.aborted, true)
})

test('每次跳转先授权再解析，回调不能改写目的地址', async (t) => {
  const { calls, lookup, fetchPage } = offline(t, [
    { status: 301, headers: { location: '/next' } },
    { status: 307, headers: { location: 'https://other.example.com/' } }
  ])
  const observed = []
  const res = await fetchPage('/', {
    async onRedirect(from, to) {
      observed.push([from.href, to.href, lookup.mock.callCount(), calls.length])
      to.hostname = 'localhost'
    }
  })
  assert.deepEqual(observed, [
    [origin + '/', origin + '/next', 1, 1],
    [origin + '/next', 'https://other.example.com/', 2, 2]
  ])
  assert.equal(res.url.href, 'https://other.example.com/')
})

test('跨站跳转重新套用系统分流规则，不继承前一站的代理选择', async (t) => {
  const { route, lookup, fetchPage } = offline(t, [
    { status: 302, headers: { location: 'https://other.example.com/next' }, ip: '127.0.0.1' }
  ])
  route.mock.mockImplementation(async (url) =>
    url.startsWith(origin) ? 'PROXY localhost:9000' : 'DIRECT'
  )
  assert.equal((await fetchPage('/', { onRedirect: async () => {} })).status, 200)
  assert.equal(route.mock.callCount(), 2)
  assert.equal(lookup.mock.callCount(), 1)
  assert.equal(lookup.mock.calls[0].arguments[0], 'other.example.com')
})

test('拒绝未授权跨域、私网跳转和超过三跳的重定向', async (t) => {
  const redirect = (location) => ({ status: 302, headers: { location } })
  const { calls, fetchPage } = offline(t, [
    redirect('https://other.example.com'),
    redirect('https://127.1/'),
    ...Array(4).fill(redirect('/again'))
  ])
  await assert.rejects(fetchPage(), { code: 'WEB_REDIRECT' })
  await assert.rejects(fetchPage(), { code: 'URL_BLOCKED' })
  await assert.rejects(fetchPage(), { code: 'WEB_REDIRECT' })
  assert.equal(calls.length, 6)
})

test('保留 Chromium 解压后的数据，不二次解压，限制流式交付的字节总量', async (t) => {
  const encoded = (name, body) => ({ headers: { 'content-encoding': name }, body })
  const { calls, fetchPage } = offline(t, [
    encoded('gzip', '正文'),
    encoded('deflate', '正文'),
    encoded('br', '正文'),
    encoded('gzip', [Buffer.alloc(2 * 1024 * 1024), 'a']),
    { body: '超限', pending: true }
  ])
  for (let i = 0; i < 3; i++) assert.equal((await fetchPage()).body.toString(), '正文')
  await assert.rejects(fetchPage(), { code: 'WEB_TOO_LARGE' })
  await assert.rejects(fetchPage('/', { maxBytes: 5 }), { code: 'WEB_TOO_LARGE' })
  assert.equal(calls.at(-1).req.aborted, true)
})

test('服务端声明的编码前传输长度也受限', async (t) => {
  const { calls, fetchPage } = offline(t, [
    { headers: { 'content-encoding': 'gzip', 'content-length': '50' }, body: 'ok', pending: true }
  ])
  await assert.rejects(fetchPage('/', { maxBytes: 5 }), { code: 'WEB_TOO_LARGE' })
  assert.equal(calls[0].req.aborted, true)
})

test('拒绝异常状态、验证页、附件、二进制及不支持的编码', async (t) => {
  const { fetchPage } = offline(t, [
    { status: 500 },
    { status: 429 },
    { headers: { 'cf-mitigated': 'challenge' } },
    { headers: { 'content-disposition': 'attachment; filename=a.txt' } },
    { headers: { 'content-type': 'application/octet-stream' } },
    { headers: { 'content-encoding': 'unknown' } }
  ])
  for (const code of [
    'WEB_STATUS',
    'WEB_BLOCKED',
    'WEB_BLOCKED',
    'WEB_DOWNLOAD',
    'WEB_DOWNLOAD',
    'WEB_ENCODING'
  ]) {
    await assert.rejects(fetchPage(), { code })
  }
})

test('读取期间取消立即断开，不回传原始取消原因', async (t) => {
  const { sent, calls, fetchPage } = offline(t, [{ pending: true }])
  const controller = new AbortController()
  const result = fetchPage('/', { signal: controller.signal })
  await sent
  controller.abort(new Error('private'))
  await assert.rejects(result, { name: 'AbortError', message: '网页请求已取消' })
  assert.equal(calls[0].req.aborted, true)
})

test('总超时覆盖 DNS 和跳转授权，延迟返回不会再发请求', async (t) => {
  const { calls, lookup, fetchPage } = offline(t, [{ status: 302, headers: { location: '/next' } }])
  const gate = Promise.withResolvers()
  await assert.rejects(fetchPage('/', { timeoutMs: 50, onRedirect: () => gate.promise }), {
    code: 'WEB_TIMEOUT'
  })
  lookup.mock.mockImplementation(() => gate.promise)
  await assert.rejects(fetchPage('/', { timeoutMs: 10 }), { code: 'WEB_TIMEOUT' })
  gate.resolve({ endpoints: [ipv4] })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls.length, 1)
})
