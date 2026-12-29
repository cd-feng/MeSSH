import { isIP } from 'node:net'
import ipaddr from 'ipaddr.js'
import { redactSecrets } from '../privacy'
import { WebError, type WebResponse, type WebRequestOptions } from './types'

const GLOBAL_V6 = ipaddr.parse('2000::')
const TEXT_TYPE =
  /^(?:text\/[\w.+-]+|application\/(?:[\w.-]+\+(?:json|xml)|(?:x-)?(?:json|ndjson|xml|ya?ml|javascript|ecmascript|typescript|sh|shellscript|python|toml|markdown|sql)))$/i
const LOCAL_SUFFIX =
  /\.(?:localhost|local|localdomain|internal|intranet|lan|home|corp|private|arpa|onion|test|invalid|example|alt)$/
const SAFE_HEADERS = [
  'access-control-allow-origin',
  'content-security-policy',
  'cross-origin-embedder-policy',
  'cross-origin-opener-policy',
  'cross-origin-resource-policy',
  'permissions-policy',
  'referrer-policy',
  'x-content-type-options',
  'x-frame-options'
]

export function isWebTextType(contentType: string): boolean {
  return TEXT_TYPE.test(contentType.split(';')[0].trim())
}

function isPublicIp(address: string): boolean {
  // 云平台内部服务地址在通用 IP 库中仍被归入普通单播。
  if (!isIP(address) || address.includes('%') || address === '168.63.129.16') return false
  const ip = ipaddr.parse(address)
  return ip.range() === 'unicast' && (ip.kind() === 'ipv4' || ip.match(GLOBAL_V6, 3))
}

export function hasUrlCredentials(url: URL): boolean {
  if (url.username || url.password) return true
  let text: string
  try {
    text = decodeURIComponent((url.search + url.hash).replaceAll('+', ' '))
    const path = decodeURIComponent(url.pathname)
    if (redactSecrets(path) !== path) return true
  } catch {
    return true
  }
  if (redactSecrets(text) !== text) return true
  return text.split(/[?&#;]/).some((param) => {
    if (!param.includes('=')) return false
    const name = param.slice(0, param.indexOf('=')).replace(/[^a-z0-9]/gi, '')
    return /(?:token|secret|password|passwd|passphrase|apikey|accesskey|privatekey|signature|credential|authorization|sessionid|cookie)$|^(?:key|sig|sign|session|sid|pwd|pass|auth|authkey|user|username|jwt|code|keypairid)$/i.test(
      name
    )
  })
}

export function publicUrl(raw: string, base?: string): URL {
  const invalid = new WebError('URL_INVALID', '请输入格式正确、使用标准端口的 HTTPS 网址')
  if (typeof raw !== 'string' || !raw || raw.length > 8192 || /[\s\\\p{Cc}\p{Cf}]/u.test(raw))
    throw invalid
  const url = URL.parse(raw, base)
  if (!url || url.protocol !== 'https:' || url.port || url.href.length > 8192) throw invalid
  const authority = /^(?:https:)?\/\/([^/?#]*)/i.exec(raw)?.[1]
  if (/^(?:https:|\/\/)/i.test(raw) && !authority) throw invalid
  // 查询参数属于目标网站，不能仅凭参数名拒绝访问。浏览器仍不执行 URL 内嵌的登录认证。
  if (authority?.includes('@') || url.username || url.password) throw invalid
  try {
    if (/[\p{Cc}\p{Cf}]/u.test(decodeURIComponent(raw))) throw invalid
  } catch {
    throw invalid
  }
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (
    authority &&
    (authority.includes('%') || (/:\d*$/.test(authority) && !authority.endsWith(':443')))
  )
    throw invalid
  if (isIP(host)) {
    if (!isPublicIp(host)) throw new WebError('URL_BLOCKED', '仅允许访问公网地址')
    if (isIP(host) === 4 && authority && authority.split(':')[0] !== host) throw invalid
  } else {
    if (!host.includes('.') || LOCAL_SUFFIX.test(host)) {
      throw new WebError('URL_BLOCKED', '仅允许访问公网域名')
    }
    if (
      host.length > 253 ||
      host.split('.').some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    )
      throw invalid
  }
  url.hash = ''
  return url
}

type WebRequest = (url: URL, options: WebRequestOptions) => Promise<WebResponse>
type Network = Pick<Electron.Net, 'request'>

/** 不指定代理、DNS 或连接 IP。走代理时，对端是系统代理而非网站，也不应在本机泄漏目标域名。 */
async function directPeers(ses: Electron.Session, url: string): Promise<Set<string> | undefined> {
  const route = await ses.resolveProxy(url)
  if (/^(?:PROXY|HTTPS?|SOCKS[45]?|QUIC)\s/i.test(route.trim())) return
  if (!/^DIRECT(?:;|$)/i.test(route.trim())) throw new Error('系统网络路由不可用')
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '')
  if (isIP(host)) return new Set([ipaddr.parse(host).toString()])
  // 只有直连才用同一 Chromium 会话核对地址。TUN 可给域名分配合成地址，仍须校验原域名的 TLS 证书。
  const { endpoints } = await ses.resolveHost(host)
  const peers = new Set<string>()
  for (const { address } of endpoints) {
    if (!isPublicIp(address) && !(isIP(address) === 4 && /^198\.(?:18|19)\./.test(address))) {
      return new Set()
    }
    peers.add(ipaddr.parse(address).toString())
  }
  return peers
}

/** 只在专属的无缓存会话安装拦截器，不触碰应用窗口或动态渲染器的网络设置。 */
export function createWebRequest(ses: Electron.Session, net: Network): WebRequest {
  const pending = new Map<number, Set<string> | undefined>()
  ses.webRequest.onBeforeRequest(({ id, url }, reply) => {
    pending.set(id, new Set())
    void directPeers(ses, url).then(
      (peers) => {
        if (!pending.has(id) || peers?.size === 0) {
          pending.delete(id)
          return reply({ cancel: true })
        }
        pending.set(id, peers)
        reply({})
      },
      () => {
        pending.delete(id)
        reply({ cancel: true })
      }
    )
  })
  ses.webRequest.onHeadersReceived((details, reply) => {
    if (!pending.has(details.id)) return reply({ cancel: true })
    const peers = pending.get(details.id)
    pending.delete(details.id)
    // Electron 44 的响应事件包含 ip，类型声明暂时只在重定向事件上标注。
    const { ip } = details as Electron.OnHeadersReceivedListenerDetails & { ip?: string }
    const matches = !peers || (ip && isIP(ip) && peers.has(ipaddr.parse(ip).toString()))
    reply({ cancel: !matches })
  })
  ses.webRequest.onErrorOccurred(({ id }) => pending.delete(id))
  return (url, options) => fetchWithSession(ses, net, url, options)
}

function readResponse(
  url: URL,
  res: Electron.IncomingMessage,
  maxBytes: number
): Promise<WebResponse> {
  const status = res.statusCode
  if ([202, 401, 403, 429].includes(status) || res.headers['cf-mitigated'] === 'challenge')
    throw new WebError('WEB_BLOCKED', '网站限制访问或要求验证，已停止读取')
  if (status !== 200) throw new WebError('WEB_STATUS', '网站未返回可读取的正常响应')
  const contentType = String(res.headers['content-type'] ?? '')
  const disposition = String(res.headers['content-disposition'] ?? '')
  if ((disposition && !/^inline(?:\s*;|$)/i.test(disposition)) || !isWebTextType(contentType)) {
    throw new WebError('WEB_DOWNLOAD', '不支持下载附件或读取非文本资源')
  }
  if (Number(res.headers['content-length']) > maxBytes)
    throw new WebError('WEB_TOO_LARGE', '网页内容超过大小限制')
  const encoding = String(res.headers['content-encoding'] ?? 'identity')
  if (!/^(?:identity|gzip|deflate|br|zstd)$/i.test(encoding))
    throw new WebError('WEB_ENCODING', '网页使用了不支持的压缩方式')
  const headers: Record<string, string> = {}
  for (const key of SAFE_HEADERS) {
    const value = res.headers[key]
    if (typeof value === 'string') headers[key] = value
  }
  // Chromium 已解压，不能根据保留的 Content-Encoding 再次解压。流式限制实际交付的数据量。
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    res.once('aborted', () => reject(new WebError('WEB_NETWORK', '网站中断了响应')))
    res.once('error', reject)
    res.once('end', () =>
      resolve({ url, body: Buffer.concat(chunks), contentType, status, headers })
    )
    res.on('data', (chunk) => {
      size += chunk.length
      if (size > maxBytes) return reject(new WebError('WEB_TOO_LARGE', '网页内容超过大小限制'))
      chunks.push(chunk)
    })
  })
}

async function requestOnce(
  ses: Electron.Session,
  net: Network,
  url: URL,
  maxBytes: number,
  signal: AbortSignal
): Promise<WebResponse | URL> {
  const req = net.request({
    session: ses,
    url: url.href,
    method: 'GET',
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'manual',
    referrerPolicy: 'no-referrer',
    bypassCustomProtocolHandlers: true,
    headers: {
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8'
    }
  })
  const result = Promise.withResolvers<WebResponse | URL>()
  const cancel = (): void => result.reject(signal.reason)
  signal.addEventListener('abort', cancel, { once: true })
  req.once('abort', () => result.reject(new WebError('WEB_NETWORK', '网站连接已中止')))
  req.on('error', result.reject)
  // net.fetch 的 manual 模式会丢弃 Location；用 request 截住每一次跳转，绝不自动跟随。
  req.once('redirect', (status, _method, target) => {
    try {
      if (![301, 302, 303, 307, 308].includes(status))
        throw new WebError('WEB_REDIRECT', '网站跳转无效')
      result.resolve(publicUrl(target, url.href))
    } catch (error) {
      result.reject(error)
    }
  })
  req.once('response', (res) => {
    try {
      void readResponse(url, res, maxBytes).then(result.resolve, result.reject)
    } catch (error) {
      result.reject(error)
    }
  })
  try {
    req.end()
    return await result.promise
  } finally {
    signal.removeEventListener('abort', cancel)
    req.abort()
  }
}

async function follow(
  ses: Electron.Session,
  net: Network,
  url: URL,
  options: WebRequestOptions,
  signal: AbortSignal
): Promise<WebResponse> {
  for (let hop = 0; ; hop++) {
    signal.throwIfAborted()
    const next = await requestOnce(ses, net, url, options.maxBytes ?? 2 * 1024 * 1024, signal)
    if (!(next instanceof URL)) return next
    if (hop >= 3) throw new WebError('WEB_REDIRECT', '网页跳转次数过多')
    if (options.onRedirect) await options.onRedirect(new URL(url), new URL(next))
    else if (url.origin !== next.origin) throw new WebError('WEB_REDIRECT', '未获准跳转到其他网站')
    url = next
  }
}

async function fetchWithSession(
  ses: Electron.Session,
  net: Network,
  url: URL,
  options: WebRequestOptions
): Promise<WebResponse> {
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(), options.timeoutMs ?? 15_000)
  const signal = AbortSignal.any([options.signal, deadline.signal])
  // 系统 DNS 查询和跳转授权并不接受 AbortSignal，仍须受同一个总时限约束。
  const cancelled = Promise.withResolvers<never>()
  const abort = (): void => cancelled.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  try {
    signal.throwIfAborted()
    return await Promise.race([
      follow(ses, net, publicUrl(url.href), options, signal),
      cancelled.promise
    ])
  } catch (error) {
    if (deadline.signal.aborted) throw new WebError('WEB_TIMEOUT', '网页请求超时')
    if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
      throw new DOMException('网页请求已取消', 'AbortError')
    }
    if (error instanceof WebError) throw error
    if (error instanceof Error && error.message.includes('ERR_BLOCKED_BY_CLIENT'))
      throw new WebError('URL_BLOCKED', '无法确认网站的公网地址或系统网络策略不允许访问')
    throw new WebError('WEB_NETWORK', '网页连接或读取失败，请检查网络和网站可用性')
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
  }
}

let systemRequest: WebRequest | undefined

export async function fetchPublic(url: URL, options: WebRequestOptions): Promise<WebResponse> {
  if (!systemRequest) {
    // 解析工作线程也使用 URL 校验，只有主进程实际联网时才加载 Electron。
    const { net, session } = await import('electron')
    systemRequest ??= createWebRequest(
      session.fromPartition('messh-web-network', { cache: false }),
      net
    )
  }
  return systemRequest(url, options)
}
