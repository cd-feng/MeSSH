import { beforeEach, describe, expect, it, vi } from 'vitest'

type Handler = (event: unknown, ...args: unknown[]) => unknown

const { handlers, sshServiceMock, storeServiceMock } = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  sshServiceMock: {
    connect: vi.fn(),
    openShell: vi.fn(),
    sendData: vi.fn(),
    resize: vi.fn(),
    ackOutput: vi.fn(),
    disconnect: vi.fn(),
    isConnected: vi.fn()
  },
  storeServiceMock: {
    getConnections: vi.fn(),
    getKeyWithPrivate: vi.fn(),
    updateLastConnected: vi.fn()
  }
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: Handler) => handlers.set(channel, handler)),
    on: vi.fn((channel: string, handler: Handler) => handlers.set(channel, handler))
  }
}))

vi.mock('../services/ssh.service', () => ({ sshService: sshServiceMock }))
vi.mock('../services/store.service', () => ({ storeService: storeServiceMock }))

import { registerSSHHandlers } from './ssh.handler'

describe('ssh:connect handler', () => {
  beforeEach(() => {
    handlers.clear()
    vi.clearAllMocks()
    registerSSHHandlers()
  })

  it('确认帧只接受正整数代次与序号，不再接收旧的字节 ACK', () => {
    const ack = handlers.get('ssh:ackOutput')!
    ack({}, 'a', 1024)
    ack({}, 'a', -1, 1)
    ack({}, 'a', 2, 0)
    ack({}, 'a', 2, NaN)
    ack({}, 'a', 2, 3)
    expect(sshServiceMock.ackOutput).toHaveBeenCalledExactlyOnceWith('a', 2, 3)
  })

  it('最后连接时间写盘失败时仍返回已建立的 SSH 连接', async () => {
    const params = {
      sessionId: 'session-1',
      host: 'example.com',
      port: 22,
      username: 'deploy',
      authType: 'password' as const,
      password: 'secret'
    }
    sshServiceMock.connect.mockResolvedValue({ success: true })
    storeServiceMock.getConnections.mockReturnValue([{ id: 'connection-1', ...params }])
    storeServiceMock.updateLastConnected.mockImplementation(() => {
      throw new Error('disk full')
    })
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    const connectHandler = handlers.get('ssh:connect')
    await expect(connectHandler?.({}, params)).resolves.toEqual({ success: true })
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      '更新最后连接时间失败:',
      expect.objectContaining({ message: 'disk full' })
    )
  })
})
