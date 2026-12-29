/* eslint-disable @typescript-eslint/no-require-imports -- Electron 的 CommonJS 测试入口需要在 ready 前同步隔离用户目录。 */
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { mkdtempSync, rmSync } = require('node:fs')
const { createServer } = require('node:net')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { setTimeout: wait } = require('node:timers/promises')
if (!process.versions.electron) {
  const { spawnSync } = require('node:child_process')
  const tempRoot = mkdtempSync(join(tmpdir(), 'messh-browser-'))
  const env = { ...process.env, HOME: tempRoot, MESSH_BROWSER_TEMP: tempRoot }
  delete env.ELECTRON_RUN_AS_NODE
  let status = 1
  try {
    const result = spawnSync(require('electron'), [__filename], { env, stdio: 'inherit' })
    if (result.error) throw result.error
    status = result.status ?? 1
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
  process.exit(status)
}
const { app, net, session, webContents } = require('electron')
/* eslint-enable @typescript-eslint/no-require-imports */

// 使用真正的沙箱渲染器，不启用 MeSSH 入口，不接触默认用户目录或外网。
const home = process.env.MESSH_BROWSER_TEMP || mkdtempSync(join(tmpdir(), 'messh-browser-'))
for (const key of ['home', 'userData', 'sessionData', 'logs', 'crashDumps']) app.setPath(key, home)
app.commandLine.appendSwitch('disable-background-networking')
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1')
app.dock?.hide()

const url = (path) => new URL(path, 'https://docs.example.com')
const signal = new AbortController().signal
const response = (target, text, contentType = 'text/html; charset=utf-8') => ({
  url: target,
  status: 200,
  body: Buffer.from(text),
  contentType,
  headers: {}
})

async function checkBrowser(WebBrowser) {
  // 单独监听临时回环端口，确保包括 preconnect 在内的请求都没有直连本机。
  let connections = 0
  const server = createServer((socket) => {
    connections++
    socket.destroy()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const local = `https://127.0.0.1:${server.address().port}`
  const html = `<!doctype html><link rel="preconnect" href="${local}">
    <link rel="stylesheet" href="/style.css"><h1>等待渲染</h1>
    <details><summary>文档</summary><p>更多</p></details>
    <button type="button" aria-expanded="false" aria-controls="section">展开</button>
    <section id="section" hidden aria-hidden="true">内容</section>
    <form action="/submit"><button aria-expanded="false" aria-controls="form-content">提交</button></form>
    <div id="form-content" hidden>表单</div><a href="/download" download>附件</a>
    <output>0</output><iframe src="/frame"></iframe><script src="${local}/script.js"></script>
    <script src="https://external.example.com/script.js"></script><script src="/app.js"></script>`
  const script = `
    const blocked = [window.api, window.require, window.process, window.Worker, window.SharedWorker,
      window.WebSocket, window.WebTransport, window.RTCPeerConnection, navigator.serviceWorker,
      navigator.sendBeacon, window.showOpenFilePicker].every(x => x === undefined)
    document.body.dataset.sandbox = String(blocked)
    document.cookie = 'isolated=test'
    localStorage.setItem('isolated', 'test')
    document.querySelector('button').addEventListener('click', () => fetch('/click'))
    window.addEventListener('scroll', () => { document.querySelector('output').textContent = String(scrollY) })
    navigator.permissions.query({name: 'geolocation'}).then(p => document.body.dataset.permission = p.state)
    let n = 0
    setInterval(() => { document.title = '计时' + n++ }, 50)
    fetch('/article.json', {headers: {'X-Local':'untrusted'}}).then(r => r.json()).then(data => {
      document.querySelector('h1').textContent = data.title
    })
    fetch('/redirect').then(() => document.body.dataset.redirect = 'bad').catch(() => {})
    fetch('/post', {method: 'POST', body: 'test'}).catch(() => {})
    fetch('/sensitive?token=fake').catch(() => {})
    fetch('${local}/private').catch(() => {})
    fetch('file:///messh-not-a-real-file').catch(() => {})
    setTimeout(() => {
      document.querySelector('form').submit()
      document.querySelector('a').click()
      window.open('/popup')
      location.assign('/navigate')
    }, 10)
  `
  const requests = []
  const browser = new WebBrowser(async (target, opts) => {
    requests.push({ target, opts })
    switch (target.pathname) {
      case '/start':
        await opts.onRedirect(target, url('/guide'))
        return response(url('/guide'), html)
      case '/style.css':
        return response(target, 'body { height: 4800px }', 'text/css')
      case '/app.js':
        return response(target, script, 'application/javascript')
      case '/article.json':
        await wait(550)
        return response(target, '{"title":"动态文档"}', 'application/json')
      case '/sensitive':
        assert.equal(target.search, '?token=fake')
        return response(target, 'ok', 'text/plain')
      case '/redirect':
        await opts.onRedirect(target, url('https://other.example.com/'))
        return response(target, 'blocked', 'text/plain')
      default:
        throw new Error('未授权的请求')
    }
  })
  const page = url('/guide')
  await assert.rejects(browser.browse(page, 'scroll', signal), { code: 'INVALID_ARGUMENT' })
  await assert.rejects(browser.browse(page, 'evaluate', signal), { code: 'INVALID_ARGUMENT' })
  const result = await browser.browse(url('/start'), 'open', signal)
  assert.equal(result.url.href, page.href)
  assert.equal(result.contentType, 'text/html; charset=utf-8')
  const text = result.body.toString()
  assert.match(text, /<h1>动态文档<\/h1>/)
  assert.match(text, /data-sandbox="true"/)
  assert.match(text, /data-permission="denied"/)
  assert.doesNotMatch(text, /data-redirect|<details open/)
  const [wc] = webContents.getAllWebContents()
  assert.equal(wc.getURL(), page.href)
  const ses = wc.session
  assert.notEqual(ses, session.defaultSession)
  assert.equal(ses.isPersistent(), false)
  assert.deepEqual(ses.getPreloadScripts(), [])
  assert.equal(await ses.resolveProxy(local), 'PROXY 127.0.0.1:0')
  assert.equal(wc.getWebRTCIPHandlingPolicy(), 'disable_non_proxied_udp')
  await wait(100)
  const title = wc.getTitle()
  assert.match(title, /^计时\d+$/)
  await wait(1300)
  assert.equal(wc.getTitle(), title, '两次调用间应冻结后台计时器')
  await assert.rejects(browser.browse(url('/different'), 'scroll', signal), {
    code: 'INVALID_ARGUMENT'
  })
  const expanded = (await browser.browse(page, 'expand', signal)).body.toString()
  assert.match(expanded, /<details open/)
  assert.match(expanded, /<section id="section">内容/)
  assert.match(expanded, /<div id="form-content" hidden/)
  const scrolled = (await browser.browse(page, 'scroll', signal)).body.toString()
  assert.match(scrolled, /<output>[1-9]\d*<\/output>/)
  assert.match(scrolled, /<details open/)
  assert.deepEqual(requests.map(({ target }) => target.pathname).sort(), [
    '/app.js',
    '/article.json',
    '/redirect',
    '/sensitive',
    '/start',
    '/style.css'
  ])
  for (const { target, opts } of requests) {
    assert.equal(target.origin, page.origin)
    assert.equal(opts.signal.aborted, true)
    assert.deepEqual(Object.keys(opts).sort(), ['maxBytes', 'onRedirect', 'signal', 'timeoutMs'])
  }
  assert.equal(connections, 0)
  server.close()
  assert.equal(webContents.getAllWebContents().length, 1)
  const other = new WebBrowser(async (target) =>
    response(
      target,
      `<body><script>
    document.body.dataset.clean = String(!localStorage.getItem('isolated') && !document.cookie)
  </script>`
    )
  )
  assert.match((await other.browse(page, 'open', signal)).body.toString(), /data-clean="true"/)
  const second = webContents.getAllWebContents().find((item) => item !== wc)
  assert.notEqual(second.session, ses)
  const closed = Promise.all([once(wc, 'destroyed'), once(second, 'destroyed')])
  browser.close()
  browser.close()
  other.close()
  await closed
  assert.equal(ses.protocol.isProtocolHandled('https'), false)
  await assert.rejects(browser.browse(page, 'open', signal), { code: 'WEB_CANCELLED' })
}

async function checkLimits(WebBrowser) {
  let resources = 0
  let size = 0
  const browser = new WebBrowser(async (target, opts) => {
    switch (target.pathname) {
      case '/redirect':
        await opts.onRedirect(target, url('https://external.example.com/'))
        throw new Error('不应允许跨源跳转')
      case '/pdf':
        return response(target, '%PDF', 'application/pdf')
      case '/large':
        return response(target, Buffer.alloc(opts.maxBytes + 1))
      case '/expanded':
        return response(
          target,
          `<body><script>document.body.textContent = '文'.repeat(720000)</script>`
        )
      case '/scripts':
        return response(
          target,
          Array.from({ length: 40 }, (_, n) => `<script src="/chunk-${n}.js"></script>`).join('')
        )
      default:
        resources++
        return response(target, Buffer.alloc(size, 32), 'application/javascript')
    }
  })
  for (const [path, code] of [
    ['https://127.0.0.1/', 'URL_BLOCKED'],
    ['file:///messh', 'URL_INVALID'],
    ['http://docs.example.com/', 'URL_INVALID'],
    ['/redirect', 'WEB_REDIRECT'],
    ['/pdf', 'WEB_UNSUPPORTED'],
    ['/large', 'WEB_LIMIT'],
    ['/expanded', 'WEB_LIMIT']
  ])
    await assert.rejects(browser.browse(url(path), 'open', signal), { code })
  await browser.browse(url('/scripts'), 'open', signal)
  assert.equal(resources, 24)
  resources = 0
  size = 1024 * 1024
  await browser.browse(url('/scripts'), 'open', signal)
  assert.equal(resources, 8)
  const done = once(webContents.getAllWebContents()[0], 'destroyed')
  browser.close()
  await done
  const failed = new WebBrowser(async () => {
    throw new Error('https://docs.example.com/?private=hidden')
  })
  await assert.rejects(failed.browse(url('/'), 'open', signal), (error) => {
    assert.equal(error.code, 'WEB_BROWSE')
    assert.doesNotMatch(error.message, /example\.com|private|hidden/)
    return true
  })
  failed.close()
}

async function checkCancel(WebBrowser, close) {
  const ready = Promise.withResolvers()
  const controller = new AbortController()
  const browser = new WebBrowser(async (target, opts) => {
    if (target.pathname === '/') return response(target, '<script src="/waiting.js"></script>')
    ready.resolve(opts.signal)
    await once(opts.signal, 'abort')
    throw opts.signal.reason
  })
  const pending = browser.browse(url('/'), 'open', controller.signal)
  const network = await ready.promise
  const destroyed = once(webContents.getAllWebContents()[0], 'destroyed')
  await assert.rejects(browser.browse(url('/'), 'open', signal), { code: 'WEB_BUSY' })
  if (close) browser.close()
  else controller.abort()
  await assert.rejects(pending, { code: 'WEB_CANCELLED' })
  assert.equal(network.aborted, true)
  await destroyed
  browser.close()
}

async function checkProxy(createWebRequest) {
  // 本机 DNS 已通过 host-resolver-rules 禁用。仅接收 CONNECT 首行，不建隧道、不连接外部网站。
  const tunnels = []
  const proxy = createServer((socket) => {
    socket.once('data', (chunk) => {
      tunnels.push(chunk.toString('latin1').split('\r\n')[0])
      socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
    })
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  const ses = session.fromPartition('test-web-transport', { cache: false })
  try {
    await ses.setProxy({ mode: 'fixed_servers', proxyRules: `127.0.0.1:${proxy.address().port}` })
    const request = createWebRequest(ses, net)
    await assert.rejects(request(new URL('https://127.0.0.1'), { signal }), { code: 'URL_BLOCKED' })
    assert.equal(tunnels.length, 0)
    await assert.rejects(request(url('/guide?lang=en'), { signal, timeoutMs: 3500 }), {
      code: 'WEB_NETWORK'
    })
    assert.equal(tunnels[0], 'CONNECT docs.example.com:443 HTTP/1.1')
    await ses.setProxy({ mode: 'direct' })
    const count = tunnels.length
    await assert.rejects(request(url('/guide'), { signal, timeoutMs: 3500 }), {
      code: 'URL_BLOCKED'
    })
    assert.equal(tunnels.length, count)
  } finally {
    await ses.closeAllConnections()
    proxy.close()
  }
}

async function run() {
  const { loadWeb } = await import('./load-web.mjs')
  const { WebBrowser } = loadWeb('src/main/ai/web/browser.ts')
  const { createWebRequest } = loadWeb('src/main/ai/web/network.ts')
  const stalled = new WebBrowser(() => new Promise(() => {}))
  const deadline = assert.rejects(stalled.browse(url('/'), 'open', signal), { code: 'WEB_TIMEOUT' })
  await checkProxy(createWebRequest)
  await checkBrowser(WebBrowser)
  await checkLimits(WebBrowser)
  await checkCancel(WebBrowser, false)
  await checkCancel(WebBrowser, true)
  await deadline
  stalled.close()
  assert.equal(webContents.getAllWebContents().length, 0)
  console.log('Electron 代理分流、动态浏览、隔离、冻结、资源限制、取消及超时测试通过')
}

const watchdog = setTimeout(() => {
  console.error('Electron 测试超时')
  app.exit(1)
}, 30000)
app
  .whenReady()
  .then(run)
  .then(
    () => {
      clearTimeout(watchdog)
      app.exit(0)
    },
    (error) => {
      console.error(error)
      app.exit(1)
    }
  )
