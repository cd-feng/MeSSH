import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { session, WebContentsView } from 'electron'
import { fetchPublic, publicUrl } from './network'
import { WebError, type WebRequestOptions, type WebResponse } from './types'

const PAGE_BYTES = 2 * 1024 * 1024
const RESOURCE_BYTES = 1024 * 1024
const RESOURCE_COUNT = 24
const TOTAL_BYTES = 8 * RESOURCE_BYTES
const TIMEOUT = 12_000
const HTML = 'text/html; charset=utf-8'
const RESOURCE_TYPE =
  /^(?:text\/(?:css|javascript|ecmascript|plain|html|markdown)|application\/(?:javascript|x-javascript|ecmascript|(?:[\w.-]+\+)?json))(?:;|$)/i

// 固定脚本先于每个文档执行。网络边界仍由独立分区和主进程控制，不依赖网页遵守约定。
const RESTRICT_APIS = `(() => {
  const deny = (target, name) => Object.defineProperty(target, name, {
    value: undefined, writable: false, configurable: false
  })
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'WebTransport',
    'WebSocket', 'WebSocketStream', 'EventSource', 'Worker', 'SharedWorker',
    'showOpenFilePicker', 'showSaveFilePicker', 'showDirectoryPicker']) deny(window, name)
  for (const name of ['sendBeacon', 'serviceWorker', 'storage']) deny(Navigator.prototype, name)
})()`

// 不点击按钮，不派发用户手势，只改变明确关联的文档内容的展示状态。
const EXPAND = `(() => {
  for (const item of document.querySelectorAll('details:not([open])')) {
    if (!item.closest('form')) item.open = true
  }
  for (const button of document.querySelectorAll('button[aria-expanded="false"][aria-controls]')) {
    if (button.form || button.closest('form,a') || button.matches('[type]:not([type=button])')) continue
    const panel = document.getElementById(button.getAttribute('aria-controls'))
    if (!panel?.matches('div,section,article,p,ul,ol,dl,pre') || panel.closest('form')) continue
    if (!panel.hidden && panel.getAttribute('aria-hidden') !== 'true') continue
    button.setAttribute('aria-expanded', 'true')
    panel.hidden = false
    panel.removeAttribute('aria-hidden')
  }
})()`
const SCROLL = `window.scrollBy({top: Math.max(innerHeight * 0.9, 600), behavior: 'instant'})`
const SNAPSHOT = `(() => {
  const html = document.documentElement?.outerHTML
  return html?.length <= ${PAGE_BYTES} ? html : null
})()`

interface Budget {
  signal: AbortSignal
  bytes: number
  count: number
  pending: number
}

interface Page {
  view: WebContentsView
  url: URL
  status: number
  budget?: Budget
}

function sameOrigin(origin: string, url: URL): void {
  if (publicUrl(url.href).origin !== origin) {
    throw new WebError('WEB_REDIRECT', '动态浏览不允许跨站跳转，请单独打开目标网页。')
  }
}

function options(
  url: URL,
  signal: AbortSignal,
  maxBytes: number,
  timeoutMs: number
): WebRequestOptions {
  return { signal, maxBytes, timeoutMs, onRedirect: async (_, to) => sameOrigin(url.origin, to) }
}

function documentResponse(doc: WebResponse): Response {
  const policy = [
    'sandbox allow-scripts allow-same-origin',
    "default-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "worker-src 'none'",
    "script-src 'self'",
    "script-src-elem 'self' 'unsafe-inline'",
    "script-src-attr 'none'",
    "style-src 'self' 'unsafe-inline'",
    `connect-src ${doc.url.origin}`
  ].join('; ')
  return new Response(new Uint8Array(doc.body), {
    headers: {
      'content-type': doc.contentType,
      'content-security-policy': [policy, doc.headers['content-security-policy']]
        .filter(Boolean)
        .join(', '),
      'referrer-policy': 'no-referrer',
      'x-dns-prefetch-control': 'off',
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store'
    }
  })
}

async function resource(request: typeof fetchPublic, url: URL, budget: Budget): Promise<Response> {
  if (++budget.count > RESOURCE_COUNT || budget.bytes <= 0) return Response.error()
  // 发请求前预留整个单次额度，防止并发的脚本请求共同越过总量上限。
  const limit = Math.min(RESOURCE_BYTES, budget.bytes)
  budget.bytes -= limit
  budget.pending++
  try {
    const result = await request(url, options(url, budget.signal, limit, 3500))
    budget.signal.throwIfAborted()
    sameOrigin(url.origin, result.url)
    if (result.body.byteLength > limit || !RESOURCE_TYPE.test(result.contentType))
      return Response.error()
    budget.bytes += limit - result.body.byteLength
    return new Response(new Uint8Array(result.body), {
      headers: {
        'content-type': result.contentType,
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store'
      }
    })
  } catch {
    // 可选资源被拦截或读取失败时，只让该资源失败，不放行 Chromium 直连。
    return Response.error()
  } finally {
    budget.pending--
  }
}

async function load(
  page: Page,
  doc: WebResponse,
  request: typeof fetchPublic,
  signal: AbortSignal
): Promise<void> {
  const wc = page.view.webContents
  const ses = wc.session
  const { origin, href } = page.url
  let first = true
  ses.setPermissionCheckHandler(() => false)
  ses.setPermissionRequestHandler((_wc, _permission, reply) => reply(false))
  ses.setDevicePermissionHandler(() => false)
  ses.setDisplayMediaRequestHandler((_request, reply) => reply(null))
  ses.on('will-download', (event) => event.preventDefault())
  ses.on('preconnect', (event) => event.preventDefault())
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
  wc.on('will-frame-navigate', (event) => event.preventDefault())
  wc.on('will-navigate', (event) => event.preventDefault())
  wc.on('will-redirect', (event) => event.preventDefault())
  wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
  wc.setAudioMuted(true)

  // 仅封闭不可信渲染器的网络旁路。获准的请求通过另一个跟随系统代理的会话发送。
  ses.enableNetworkEmulation({ offline: true })
  ses.webRequest.onBeforeSendHeaders((_details, reply) => reply({ cancel: true }))
  ses.webRequest.onBeforeRequest((info, reply) => {
    const allowed =
      page.budget &&
      info.webContentsId === wc.id &&
      info.method === 'GET' &&
      (info.resourceType === 'mainFrame'
        ? first && info.url === href && !info.initiatorOrigin
        : ['script', 'stylesheet', 'xhr'].includes(info.resourceType) &&
          info.initiatorOrigin === origin &&
          info.url.startsWith(origin + '/'))
    reply({ cancel: !allowed })
  })
  ses.protocol.handle('https', (req: Request & { initiatorOrigin?: string }) => {
    const budget = page.budget
    if (!budget || budget.signal.aborted || req.method !== 'GET') return Response.error()
    if (first && req.url === href && !req.initiatorOrigin) {
      first = false
      return documentResponse(doc)
    }
    if (req.initiatorOrigin !== origin) return Response.error()
    try {
      const url = publicUrl(req.url)
      return url.origin === origin ? resource(request, url, budget) : Response.error()
    } catch {
      return Response.error()
    }
  })
  wc.once('destroyed', () => {
    ses.webRequest.onBeforeRequest(null)
    ses.protocol.unhandle('https')
    void ses.clearData().catch(() => console.warn('动态浏览临时分区清理失败。'))
  })
  await ses.setProxy({
    mode: 'fixed_servers',
    proxyRules: '127.0.0.1:0',
    proxyBypassRules: '<-loopback>'
  })
  if ((await ses.resolveProxy('https://127.0.0.1/')) !== 'PROXY 127.0.0.1:0') {
    throw new WebError('WEB_BLOCKED', '无法隔离浏览器网络。')
  }
  signal.throwIfAborted()
  // 先启动空白渲染器，否则首次 CDP 命令没有接收端。只注册固定的禁用脚本。
  await wc.loadURL('about:blank')
  wc.debugger.attach('1.3')
  await wc.debugger.sendCommand('Page.enable')
  await wc.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: RESTRICT_APIS })
  signal.throwIfAborted()
  await wc.loadURL(href)
  if (first) throw new WebError('WEB_BLOCKED', '无法安全拦截网页请求。')
}

function cancelled(): WebError {
  return new WebError('WEB_CANCELLED', '动态浏览已取消。')
}

export class WebBrowser {
  private page?: Page
  private running?: AbortController
  private closed = false

  constructor(private readonly request: typeof fetchPublic = fetchPublic) {}

  async browse(
    url: URL,
    action: 'open' | 'scroll' | 'expand',
    signal: AbortSignal
  ): Promise<WebResponse> {
    if (this.closed || signal.aborted) throw cancelled()
    if (this.running) throw new WebError('WEB_BUSY', '动态浏览正在执行，请稍后再试。')
    const target = publicUrl(url.href)
    if (
      action !== 'open' &&
      (!['scroll', 'expand'].includes(action) || this.page?.url.href !== target.href)
    ) {
      throw new WebError('INVALID_ARGUMENT', '请先打开此网页，再滚动或展开文档。')
    }
    const run = new AbortController()
    this.running = run
    const cancel = (): void => run.abort(cancelled())
    signal.addEventListener('abort', cancel, { once: true })
    const timeout = setTimeout(
      () => run.abort(new WebError('WEB_TIMEOUT', '动态浏览超时。')),
      TIMEOUT
    )
    const stopped = new Promise<never>((_, reject) => {
      run.signal.addEventListener('abort', () => reject(run.signal.reason), { once: true })
    })
    try {
      return await Promise.race([this.render(target, action, run.signal), stopped])
    } catch (error) {
      this.destroyPage()
      if (error instanceof WebError) throw error
      throw new WebError('WEB_BROWSE', '无法安全渲染该网页，请尝试静态阅读。')
    } finally {
      if (this.page) this.page.budget = undefined
      clearTimeout(timeout)
      signal.removeEventListener('abort', cancel)
      run.abort()
      this.running = undefined
    }
  }

  private async render(
    url: URL,
    action: 'open' | 'scroll' | 'expand',
    signal: AbortSignal
  ): Promise<WebResponse> {
    const budget = { signal, count: 0, bytes: TOTAL_BYTES, pending: 0 }
    if (action === 'open') {
      this.destroyPage()
      const doc = await this.request(url, options(url, signal, PAGE_BYTES, 9000))
      signal.throwIfAborted()
      sameOrigin(url.origin, doc.url)
      if (doc.body.byteLength > PAGE_BYTES) throw new WebError('WEB_LIMIT', '网页内容过大。')
      if (!/^text\/html(?:;|$)/i.test(doc.contentType))
        throw new WebError('WEB_UNSUPPORTED', '动态浏览仅支持 HTML 网页。')
      const view = new WebContentsView({
        webPreferences: {
          session: session.fromPartition(`web-${randomUUID()}`, { cache: false }),
          sandbox: true,
          nodeIntegration: false,
          contextIsolation: true,
          webSecurity: true,
          webviewTag: false,
          devTools: false,
          disableDialogs: true,
          spellcheck: false,
          images: false,
          webgl: false,
          backgroundThrottling: false,
          defaultEncoding: 'UTF-8'
        }
      })
      this.page = { view, url: doc.url, status: doc.status, budget }
      view.setBounds({ x: 0, y: 0, width: 1280, height: 800 })
      await load(this.page, doc, this.request, signal)
    } else if (this.page) {
      this.page.budget = budget
      const wc = this.page.view.webContents
      await wc.debugger.sendCommand('Page.setWebLifecycleState', { state: 'active' })
      wc.setBackgroundThrottling(false)
      await wc.executeJavaScriptInIsolatedWorld(42, [
        { code: action === 'scroll' ? SCROLL : EXPAND }
      ])
    }
    const page = this.page
    if (!page || signal.aborted) throw cancelled()
    const wc = page.view.webContents
    await delay(400, undefined, { signal })
    for (let i = 0; budget.pending && i < 20; i++) await delay(100, undefined, { signal })
    // 最后一个请求结束后给渲染器一个更新 DOM 的机会。
    await delay(100, undefined, { signal })
    const html: unknown = await wc.executeJavaScriptInIsolatedWorld(42, [{ code: SNAPSHOT }])
    if (typeof html !== 'string' || Buffer.byteLength(html) > PAGE_BYTES) {
      throw new WebError('WEB_LIMIT', '渲染后的网页内容过大。')
    }
    if (publicUrl(wc.getURL()).href !== page.url.href)
      throw new WebError('WEB_BLOCKED', '已阻止网页自行导航。')
    // Chromium 只冻结隐藏页面，先恢复后台节流，否则页面定时器仍在运行。
    wc.setBackgroundThrottling(true)
    await wc.debugger.sendCommand('Page.setWebLifecycleState', { state: 'frozen' })
    return {
      url: new URL(page.url),
      body: Buffer.from(html),
      status: page.status,
      contentType: HTML,
      headers: {}
    }
  }

  private destroyPage(): void {
    const page = this.page
    if (!page) return
    this.page = undefined
    page.budget = undefined
    const wc = page.view.webContents
    if (!wc.isDestroyed()) wc.close({ waitForBeforeUnload: false })
  }

  close(): void {
    this.closed = true
    this.running?.abort(cancelled())
    this.destroyPage()
  }
}
