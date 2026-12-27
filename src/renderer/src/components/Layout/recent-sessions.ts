import type { ConnectionConfig } from '../../stores/connectionStore'

type RecentSession = ConnectionConfig & { lastConnectedAt: number }

export function recentSessions(list: readonly ConnectionConfig[]): RecentSession[] {
  return list
    .filter(
      (item): item is RecentSession =>
        typeof item.lastConnectedAt === 'number' &&
        Number.isFinite(new Date(item.lastConnectedAt).getTime()) &&
        item.lastConnectedAt > 0
    )
    .sort((a, b) => b.lastConnectedAt - a.lastConnectedAt)
}

export function sessionHost({ username, host }: ConnectionConfig): string {
  const address = host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host
  return username ? username + '@' + address : address
}

export function sessionAddress(session: ConnectionConfig): string {
  return sessionHost(session) + (session.port === 22 ? '' : ':' + session.port)
}

export function sessionTime(timestamp: number, now = new Date()): string {
  const date = new Date(timestamp)
  const pad = (v: number): string => String(v).padStart(2, '0')
  const time = pad(date.getHours()) + ':' + pad(date.getMinutes())
  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  if (date.toDateString() === now.toDateString()) return '今天 ' + time
  if (date.toDateString() === yesterday.toDateString()) return '昨天 ' + time
  const year = date.getFullYear() === now.getFullYear() ? '' : date.getFullYear() + '/'
  return year + pad(date.getMonth() + 1) + '/' + pad(date.getDate()) + ' ' + time
}
