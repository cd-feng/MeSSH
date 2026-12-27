import { describe, expect, it } from 'vitest'
import { recentSessions, sessionAddress, sessionTime } from './recent-sessions'

const base = {
  name: '服务器',
  host: 'demo.test',
  port: 22,
  username: 'ops',
  authType: 'password' as const,
  createdAt: 100
}
describe('最近会话', () => {
  it('只显示曾经连接成功的会话，按时间倒序且保留原排序', () => {
    const data = [
      { ...base, id: 'a', lastConnectedAt: 100 },
      { ...base, id: 'b' },
      { ...base, id: 'c', lastConnectedAt: 200 }
    ]
    expect(recentSessions(data).map((s) => s.id)).toEqual(['c', 'a'])
    expect(data.map((s) => s.id)).toEqual(['a', 'b', 'c'])
  })
  it('不展示无效的连接时间', () => {
    expect(
      recentSessions(
        [0, Number.NaN, Infinity, 1e19].map((t) => ({ ...base, id: String(t), lastConnectedAt: t }))
      )
    ).toEqual([])
  })
  it('主机地址区分不同端口并保留 IPv6 边界', () => {
    expect(sessionAddress({ ...base, id: 'empty', username: '' })).toBe('demo.test')
    expect(sessionAddress({ ...base, id: 'a' })).toBe('ops@demo.test')
    expect(sessionAddress({ ...base, id: 'v6', host: '::1', port: 2222 })).toBe('ops@[::1]:2222')
  })
  it('最近时间用当地日历区分今天、昨天与跨年日期', () => {
    const now = new Date(2026, 0, 1, 1, 9)
    expect(sessionTime(now.getTime(), now)).toBe('今天 01:09')
    expect(sessionTime(new Date(2025, 11, 31, 23, 2).getTime(), now)).toBe('昨天 23:02')
    expect(sessionTime(new Date(2025, 8, 8, 8, 55).getTime(), now)).toBe('2025/09/08 08:55')
  })
})
