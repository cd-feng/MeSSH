export interface QuickConnectTarget {
  username: string
  host: string
  port: number
}

const DEFAULT_SSH_PORT = 22

function parsePort(rawPort: string): number {
  if (!/^\d+$/.test(rawPort)) {
    throw new Error('端口必须是数字')
  }

  const port = Number(rawPort)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('端口必须在 1 到 65535 之间')
  }
  return port
}

export function parseQuickConnect(rawValue: string): QuickConnectTarget {
  const value = rawValue.trim()
  const separatorIndex = value.indexOf('@')
  if (separatorIndex <= 0 || separatorIndex !== value.lastIndexOf('@')) {
    throw new Error('请输入 user@host[:port]')
  }

  const username = value.slice(0, separatorIndex)
  const destination = value.slice(separatorIndex + 1)
  if (!username || /\s/.test(username) || !destination || /\s/.test(destination)) {
    throw new Error('请输入有效的用户名和主机地址')
  }

  if (destination.startsWith('[')) {
    const bracketEnd = destination.indexOf(']')
    if (bracketEnd <= 1) {
      throw new Error('IPv6 地址必须使用完整方括号')
    }

    const host = destination.slice(1, bracketEnd)
    const remainder = destination.slice(bracketEnd + 1)
    if (!remainder) return { username, host, port: DEFAULT_SSH_PORT }
    if (!remainder.startsWith(':') || remainder.length === 1) {
      throw new Error('请输入 user@[IPv6]:port')
    }
    return { username, host, port: parsePort(remainder.slice(1)) }
  }

  const colonCount = [...destination].filter((character) => character === ':').length
  if (colonCount === 0 || colonCount > 1) {
    return { username, host: destination, port: DEFAULT_SSH_PORT }
  }

  const separator = destination.lastIndexOf(':')
  const host = destination.slice(0, separator)
  const rawPort = destination.slice(separator + 1)
  if (!host || !rawPort) {
    throw new Error('请输入有效的主机地址和端口')
  }
  return { username, host, port: parsePort(rawPort) }
}
