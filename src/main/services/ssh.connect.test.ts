import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fakes = vi.hoisted(() => ({
  sockets: [] as Array<{
    emit: (event: string, ...args: unknown[]) => boolean
    destroy: ReturnType<typeof vi.fn>
  }>,
  clients: [] as Array<{
    emit: (event: string, ...args: unknown[]) => boolean
    end: ReturnType<typeof vi.fn>
  }>
}))

vi.mock('net', async () => {
  const actual = await vi.importActual<typeof import('net')>('net')
  const { EventEmitter } = await vi.importActual<typeof import('node:events')>('node:events')

  class FakeSocket extends EventEmitter {
    readonly setTimeout = vi.fn()
    readonly setKeepAlive = vi.fn()
    readonly setNoDelay = vi.fn()
    readonly destroy = vi.fn((error?: Error) => {
      queueMicrotask(() => this.emit(error ? 'error' : 'close', error))
    })
  }

  return {
    ...actual,
    Socket: FakeSocket,
    createConnection: vi.fn(() => {
      const socket = new FakeSocket()
      fakes.sockets.push(socket)
      return socket
    })
  }
})

vi.mock('ssh2', async () => {
  const { EventEmitter } = await vi.importActual<typeof import('node:events')>('node:events')

  class FakeClient extends EventEmitter {
    readonly connect = vi.fn()
    readonly end = vi.fn(() => queueMicrotask(() => this.emit('close')))
    readonly shell = vi.fn()
    readonly sftp = vi.fn()

    constructor() {
      super()
      fakes.clients.push(this)
    }
  }

  return { Client: FakeClient }
})

import { sshService } from './ssh.service'

const connectParams = {
  sessionId: 'shared-session',
  host: 'example.com',
  port: 22,
  username: 'deploy',
  authType: 'password' as const,
  password: 'secret'
}

async function emitSocketConnected(socketIndex: number, clientCount: number): Promise<void> {
  fakes.sockets[socketIndex].emit('connect')
  await vi.waitFor(() => expect(fakes.clients).toHaveLength(clientCount))
}

describe('SSHService.connect pending 生命周期', () => {
  beforeEach(() => {
    fakes.sockets.length = 0
    fakes.clients.length = 0
  })

  afterEach(() => {
    sshService.disconnect(connectParams.sessionId)
  })

  it('协作登录不能抢占已有连接，过期取消请求不影响同 ID 的新连接', async () => {
    const id = connectParams.sessionId
    const owner = Symbol()
    const first = sshService.connect({ ...connectParams, owner, connectionId: 'saved' })
    await emitSocketConnected(0, 1)
    sshService.disconnect(id, Symbol())
    expect(fakes.clients[0].end).not.toHaveBeenCalled()
    fakes.clients[0].emit('ready')
    await expect(first).resolves.toEqual({ success: true })
    expect(sshService.describeSession(id)).toEqual({
      connectionId: 'saved',
      host: connectParams.host,
      port: 22,
      username: 'deploy',
      connected: true,
      shellReady: false
    })
    await expect(sshService.connect({ ...connectParams, owner: Symbol() })).resolves.toMatchObject({
      success: false
    })
    expect(sshService.isConnected(id)).toBe(true)
    sshService.disconnect(id, owner)
    const replacement = sshService.connect({ ...connectParams, username: 'manual' })
    await emitSocketConnected(1, 2)
    fakes.clients[1].emit('ready')
    await replacement
    sshService.disconnect(id, owner)
    expect(fakes.clients[1].end).not.toHaveBeenCalled()
    expect(sshService.describeSession(id)?.username).toBe('manual')
  })

  it('握手完成前收到 close 时结算失败而不是永久挂起', async () => {
    const connectPromise = sshService.connect(connectParams)
    await emitSocketConnected(0, 1)

    fakes.clients[0].emit('close')

    await expect(connectPromise).resolves.toEqual({
      success: false,
      error: 'SSH 连接在握手完成前关闭'
    })
  })

  it('TCP 建连前的新尝试会销毁同 ID 的旧 socket', async () => {
    const firstConnect = sshService.connect(connectParams)
    const secondConnect = sshService.connect(connectParams)

    expect(fakes.sockets[0].destroy).toHaveBeenCalledWith(
      expect.objectContaining({ message: '连接已取消' })
    )
    await emitSocketConnected(1, 1)
    fakes.clients[0].emit('ready')

    await expect(firstConnect).resolves.toEqual({ success: false, error: '连接已取消' })
    await expect(secondConnect).resolves.toEqual({ success: true })
  })

  it('TCP 遇到瞬时 EHOSTUNREACH 时会短重试一次并继续 SSH 握手', async () => {
    const connectPromise = sshService.connect(connectParams)

    const transientError = Object.assign(new Error('connect EHOSTUNREACH 172.16.108.129:22'), {
      code: 'EHOSTUNREACH'
    })
    fakes.sockets[0].emit('error', transientError)

    await vi.waitFor(() => expect(fakes.sockets).toHaveLength(2))
    await emitSocketConnected(1, 1)
    fakes.clients[0].emit('ready')

    await expect(connectPromise).resolves.toEqual({ success: true })
  })

  it('相同 sessionId 的新连接会取消旧尝试并拒绝迟到的 ready', async () => {
    const firstConnect = sshService.connect(connectParams)
    await emitSocketConnected(0, 1)

    const secondConnect = sshService.connect(connectParams)
    await emitSocketConnected(1, 2)
    fakes.clients[0].emit('ready')
    fakes.clients[1].emit('ready')

    await expect(firstConnect).resolves.toEqual({ success: false, error: '连接已取消' })
    await expect(secondConnect).resolves.toEqual({ success: true })
    expect(fakes.clients[0].end).toHaveBeenCalled()
    expect(sshService.isConnected(connectParams.sessionId)).toBe(true)
  })
})
