import { createSocket } from 'dgram'
import { isIP } from 'net'

const DISCARD_PORT = 9
const PRIVACY_TRIGGER_TIMEOUT_MS = 250
const PRIVACY_TRIGGER_PAYLOAD = Buffer.from([0])

function normalizeHost(host: string): string {
  const trimmed = host.trim()
  return trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed
}

function isPrivateIpv4Address(host: string): boolean {
  const octets = host.split('.').map(Number)
  if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet))) return false

  const [first, second] = octets
  return (
    first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    (first === 169 && second === 254) ||
    first >= 224
  )
}

function isLocalIpv6Address(host: string): boolean {
  const address = host.split('%', 1)[0].toLowerCase()
  const firstGroup = Number.parseInt(address.split(':', 1)[0], 16)
  if (!Number.isFinite(firstGroup)) return false

  return (
    (firstGroup & 0xffc0) === 0xfe80 || (firstGroup & 0xfe00) === 0xfc00 || firstGroup >= 0xff00
  )
}

/**
 * 此判断只决定是否做权限预检，不代替系统路由判断；无法识别的主机仍由实际 TCP 连接处理。
 */
export function isLikelyLocalNetworkHost(host: string): boolean {
  const normalizedHost = normalizeHost(host)
  const family = isIP(normalizedHost.split('%', 1)[0])
  if (family === 4) return isPrivateIpv4Address(normalizedHost)
  if (family === 6) return isLocalIpv6Address(normalizedHost)
  return normalizedHost.toLowerCase().endsWith('.local')
}

/**
 * Apple 没有显式请求本地网络权限的 API。仅连接 UDP socket 不会产生网络流量，
 * 因此向 discard 端口发送一个字节，触发系统的本地网络授权流程而不影响 SSH 服务。
 */
export function triggerLocalNetworkPrivacyAlert(
  host: string,
  platform: NodeJS.Platform = process.platform
): Promise<void> {
  if (platform !== 'darwin' || !isLikelyLocalNetworkHost(host)) return Promise.resolve()

  const normalizedHost = normalizeHost(host)
  const socketType = isIP(normalizedHost.split('%', 1)[0]) === 6 ? 'udp6' : 'udp4'

  return new Promise((resolve) => {
    let socket
    try {
      socket = createSocket(socketType)
    } catch {
      resolve()
      return
    }

    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      socket.removeListener('error', finish)
      try {
        socket.close()
      } catch {
        // 权限拒绝或底层套接字未初始化时，预检仍必须保持 best effort。
      }
      resolve()
    }
    const timeout = setTimeout(finish, PRIVACY_TRIGGER_TIMEOUT_MS)

    socket.once('error', finish)
    try {
      socket.connect(DISCARD_PORT, normalizedHost, () => {
        try {
          socket.send(PRIVACY_TRIGGER_PAYLOAD, (error) => {
            if (error) finish()
          })
        } catch {
          finish()
        }
      })
    } catch {
      finish()
    }
  })
}

/**
 * 与「macOS 本地网络授权被拒」表现一致的 errno。
 *
 * 刻意不含 `ECONNREFUSED`：收到 RST 说明主机可达、只是 SSH 端口没在监听，属于另一类问题。
 */
const LOCAL_NETWORK_PERMISSION_CODES = new Set([
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EADDRNOTAVAIL',
  'ETIMEDOUT'
])

/**
 * 把局域网连接失败转成可执行的提示；非权限类错误返回 `null`，由调用方使用原始信息。
 *
 * `EHOSTUNREACH` 有两类成因，不能只归咎于权限：
 * ① 目标主机或链路本身就不可达（例如主机没开机、换了网段、USB 网卡异常）；
 * ② macOS 15 起的「本地网络」属于 TCC 权限，被拒时同样表现为 `EHOSTUNREACH`，
 *    而应用无法自行重置或重新申请（见 `.agent/AGENTS.md` 历史经验 #12）。
 * 因此提示里给出区分方法，而不是断言某一种原因。
 */
export function describeLocalNetworkFailure(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null

  const { message, code } = error as { message?: unknown; code?: unknown }
  if (typeof message !== 'string') return null
  if (typeof code !== 'string' || !LOCAL_NETWORK_PERMISSION_CODES.has(code)) return null

  return (
    `${message}。局域网连接失败常见两类原因：` +
    '① 目标主机或链路不可达（先在系统终端用 ping / nc 验证，若也不通则与本应用无关）；' +
    '② macOS 未授予「本地网络」权限（「系统设置 → 隐私与安全性 → 本地网络」，开发模式下显示为 Electron）。'
  )
}
