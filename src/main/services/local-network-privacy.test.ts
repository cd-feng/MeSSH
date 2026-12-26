import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fakes = vi.hoisted(() => ({
  sockets: [] as Array<{ connect: unknown; send: unknown; close: unknown }>,
  createSocket: vi.fn()
}))

vi.mock('dgram', async () => {
  const { EventEmitter } = await vi.importActual<typeof import('node:events')>('node:events')

  class FakeSocket extends EventEmitter {
    readonly connect = vi.fn((_port: number, _host: string, callback?: () => void) => callback?.())
    readonly send = vi.fn((_data: Buffer, callback?: (error: Error | null) => void) =>
      callback?.(null)
    )
    readonly close = vi.fn()
  }

  fakes.createSocket.mockImplementation(() => {
    const socket = new FakeSocket()
    fakes.sockets.push(socket as unknown as { connect: unknown; send: unknown; close: unknown })
    return socket
  })

  return { createSocket: fakes.createSocket }
})

import {
  describeLocalNetworkFailure,
  isLikelyLocalNetworkHost,
  triggerLocalNetworkPrivacyAlert
} from './local-network-privacy'

describe('macOS 本地网络权限预检', () => {
  beforeEach(() => {
    fakes.sockets.length = 0
    fakes.createSocket.mockClear()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([
    ['10.0.0.8', true],
    ['172.16.108.129', true],
    ['172.31.255.254', true],
    ['192.168.1.10', true],
    ['server.local', true],
    ['203.0.113.20', false],
    ['example.com', false]
  ])('正确识别 %s 是否可能是局域网地址', (host, expected) => {
    expect(isLikelyLocalNetworkHost(host)).toBe(expected)
  })

  it('在 macOS 连接局域网 IPv4 前发送最小 UDP discard 报文以触发系统授权', async () => {
    await triggerLocalNetworkPrivacyAlert('172.16.108.129', 'darwin')

    expect(fakes.createSocket).toHaveBeenCalledWith('udp4')
    expect(fakes.sockets[0].connect).toHaveBeenCalledWith(9, '172.16.108.129', expect.any(Function))
    expect(fakes.sockets[0].send).toHaveBeenCalledWith(Buffer.from([0]), expect.any(Function))
    expect(fakes.sockets[0].close).toHaveBeenCalledTimes(1)
  })

  it('不会为公网地址或非 macOS 平台触发本地网络权限预检', async () => {
    await triggerLocalNetworkPrivacyAlert('203.0.113.20', 'darwin')
    await triggerLocalNetworkPrivacyAlert('172.16.108.129', 'win32')

    expect(fakes.createSocket).not.toHaveBeenCalled()
  })
})

describe('macOS 局域网连接失败提示', () => {
  it.each(['EHOSTUNREACH', 'ENETUNREACH', 'EADDRNOTAVAIL', 'ETIMEDOUT'])(
    '把 %s 转成可执行的排查指引（两类成因都要提到）',
    (code) => {
      const error = Object.assign(new Error(`connect ${code} 192.168.1.9:22`), { code })
      const description = describeLocalNetworkFailure(error)

      expect(description).toContain(code)
      // ① 主机/链路不可达 —— 不能只把用户引向权限设置
      expect(description).toContain('ping')
      // ② macOS 本地网络权限
      expect(description).toContain('本地网络')
      expect(description).toContain('系统设置')
    }
  )

  it('与权限无关的失败不附加指引', () => {
    // 收到 RST 说明主机可达、只是 SSH 未监听，属于另一类问题。
    const refused = Object.assign(new Error('connect ECONNREFUSED 192.168.1.9:22'), {
      code: 'ECONNREFUSED'
    })

    expect(describeLocalNetworkFailure(refused)).toBeNull()
    expect(describeLocalNetworkFailure(new Error('boom'))).toBeNull()
    expect(describeLocalNetworkFailure('not-an-error')).toBeNull()
    expect(describeLocalNetworkFailure(null)).toBeNull()
  })
})
