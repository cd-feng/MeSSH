import { EventEmitter } from 'node:events'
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
    getConnection: vi.fn(),
    saveLogin: vi.fn(),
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

import { registerSSHHandlers } from './ssh.handler'

describe('ssh:connect handler', () => {
  const mainFrame = {}
  const event = {
    sender: Object.assign(new EventEmitter(), { mainFrame, isDestroyed: () => false }),
    senderFrame: mainFrame
  }
  const notify = vi.fn()
  const request = { sessionId: 'session-1', connectionId: 'saved' }
  const saved = {
    id: 'saved',
    host: 'example.com',
    port: 22,
    username: 'deploy',
    authType: 'password',
    password: 'secret'
  }
  beforeEach(() => {
    handlers.clear()
    vi.resetAllMocks()
    storeServiceMock.getConnection.mockReturnValue(saved)
    registerSSHHandlers(storeServiceMock, notify)
  })

  it('登录仅允许来自同一窗口主框架', async () => {
    for (const senderFrame of [null, {}]) {
      await expect(
        handlers.get('ssh:connect')?.({ ...event, senderFrame }, request)
      ).resolves.toMatchObject({ success: false })
    }
    expect(storeServiceMock.getConnection).not.toHaveBeenCalled()
    expect(sshServiceMock.connect).not.toHaveBeenCalled()
  })

  it('按键默认归属用户，只有明确的 reply 标记传到服务进行二次校验', () => {
    const send = handlers.get('ssh:sendData')!
    send({ ...event, senderFrame: {} }, 'runtime', 'blocked')
    send(event, 'runtime', '')
    send(event, 'runtime', 'typed')
    send(event, 'runtime', 'more', 'unknown')
    send(event, 'runtime', '\x1b[0n', 'reply')
    expect(sshServiceMock.sendData.mock.calls).toEqual([
      ['runtime', 'typed', 'input'],
      ['runtime', 'more', 'input'],
      ['runtime', '\x1b[0n', 'reply']
    ])
    registerSSHHandlers(storeServiceMock, notify, () => {
      throw new Error('窗口已销毁')
    })
    expect(() => handlers.get('ssh:sendData')?.(event, 'runtime', 'stale')).not.toThrow()
    expect(sshServiceMock.sendData).toHaveBeenCalledTimes(3)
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

  it('按会话 ID 读取凭据，成功后通知两个窗口刷新最近会话', async () => {
    sshServiceMock.connect.mockResolvedValue({ success: true })
    await handlers.get('ssh:connect')?.(event, request)
    expect(storeServiceMock.getConnection).toHaveBeenCalledWith('saved')
    expect(sshServiceMock.connect).toHaveBeenCalledWith(
      expect.objectContaining({
        host: saved.host,
        login: expect.any(Function),
        sessionId: request.sessionId
      })
    )
    expect(storeServiceMock.updateLastConnected).toHaveBeenCalledWith('saved')
    expect(notify).toHaveBeenCalledOnce()
  })
  it('密钥会话按当前保存的引用读取，交给 SSH 服务并保留超时设置', async () => {
    storeServiceMock.getConnection.mockReturnValue({
      ...saved,
      authType: 'key',
      password: undefined,
      keyId: 'key',
      passphrase: 'sample'
    })
    storeServiceMock.getKeyWithPrivate.mockReturnValue({ privateKeyRaw: 'test-key' })
    sshServiceMock.connect.mockImplementation(async ({ login }) => {
      const method = await login(['publickey'], false)
      expect(method).toMatchObject({ type: 'publickey', key: 'test-key', passphrase: 'sample' })
      return { success: true }
    })
    await handlers.get('ssh:connect')?.(event, { ...request, timeout: 12, keepaliveInterval: 20 })
    expect(storeServiceMock.getKeyWithPrivate).toHaveBeenCalledWith('key')
    expect(sshServiceMock.connect).toHaveBeenCalledWith(
      expect.objectContaining({
        login: expect.any(Function),
        timeout: 12,
        keepaliveInterval: 20
      })
    )
  })

  it('缺失的会话不发起连接，连接失败也不能写入最近会话', async () => {
    storeServiceMock.getConnection.mockReturnValueOnce(undefined)
    expect(await handlers.get('ssh:connect')?.(event, request)).toMatchObject({ success: false })
    expect(sshServiceMock.connect).not.toHaveBeenCalled()
    sshServiceMock.connect.mockResolvedValue({ success: false })
    await handlers.get('ssh:connect')?.(event, request)
    expect(storeServiceMock.updateLastConnected).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
  })
  it('最后连接时间写盘失败时仍返回已建立的 SSH 连接', async () => {
    sshServiceMock.connect.mockResolvedValue({ success: true })
    storeServiceMock.updateLastConnected.mockImplementation(() => {
      throw new Error('disk full')
    })
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    const connectHandler = handlers.get('ssh:connect')
    await expect(connectHandler?.(event, request)).resolves.toEqual({ success: true })
    expect(storeServiceMock.updateLastConnected).toHaveBeenCalledWith('saved')
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      '更新最后连接时间失败:',
      expect.objectContaining({ message: 'disk full' })
    )
  })

  it('使用已存凭据时仍传递主机密钥的保存警告', async () => {
    sshServiceMock.connect.mockImplementation(async ({ login }) => {
      await login(['password'], false)
      return { success: true, warning: '未能保存主机密钥' }
    })
    // 登录阶段使用已存凭据，无需再次询问或写入。
    await expect(handlers.get('ssh:connect')?.(event, request)).resolves.toEqual({
      success: true,
      warning: '未能保存主机密钥'
    })
  })
})
