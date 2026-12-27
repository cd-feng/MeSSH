import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { describe, expect, it, vi, type Mock, type Mocked } from 'vitest'
import type { ConnectResult, LoginAnswer, LoginPrompt, StoredConnection } from '../../shared/store'
import { answerLogin } from '../ipc/login-prompts'
import { connectStored, type LoginStore, type StoredLoginRequest } from './connection-coordinator'
import type { SSHService } from './ssh.service'

class TestWindow extends EventEmitter {
  destroyed = false
  prompts: LoginPrompt[] = []
  closed: string[] = []
  isDestroyed(): boolean {
    return this.destroyed
  }
  send(channel: string, payload: LoginPrompt | string): void {
    if (channel === 'ssh:loginPrompt') this.prompts.push(payload as LoginPrompt)
    if (channel === 'ssh:loginClosed') this.closed.push(payload as string)
  }
  get sender(): WebContents {
    return this as unknown as WebContents
  }
  answer(index: number, answer: LoginAnswer | null): void {
    answerLogin(this.sender, this.prompts[index].requestId, answer)
  }
}

const saved: StoredConnection = {
  id: 'stored',
  name: '测试',
  host: 'fixture.example',
  port: 2222,
  username: 'tester',
  authType: 'password',
  password: 'not-real',
  createdAt: 1
}

function setup(change: Partial<StoredConnection> = {}): {
  window: TestWindow
  abort: AbortController
  options: StoredLoginRequest & { onStage: Mock }
  service: Mocked<StoredLoginRequest['service']>
  store: LoginStore
  current: StoredConnection
} {
  const current = { ...saved, ...change }
  const { id, host, port, username, authType, keyId, createdAt } = current
  const expected = { id, host, port, username, authType, keyId, createdAt }
  const window = new TestWindow()
  const abort = new AbortController()
  const service = {
    connect: vi.fn<SSHService['connect']>().mockResolvedValue({ success: true }),
    disconnect: vi.fn<SSHService['disconnect']>()
  }
  const store = {
    getConnection: vi.fn(() => ({ ...current })),
    getConnectionSummary: vi.fn(() => ({ ...current, password: undefined, passphrase: undefined })),
    saveLogin: vi.fn(),
    getKeyWithPrivate: vi.fn(),
    updateLastConnected: vi.fn()
  } satisfies LoginStore
  const options = {
    service,
    store,
    sender: window.sender,
    expected,
    signal: abort.signal,
    request: { sessionId: 'runtime', connectionId: current.id },
    notify: vi.fn(),
    onStage: vi.fn()
  }
  return { window, abort, options, service, store, current }
}

describe('共享已存会话登录流程', () => {
  it.each([
    { host: 'other.example' },
    { port: 22 },
    { username: 'someone' },
    { createdAt: 2 },
    { authType: 'key', keyId: 'new' }
  ])('目标变化时在读取凭据前终止 %o', async (newTarget) => {
    const { options, store, current, service } = setup()
    Object.assign(current, newTarget)
    await expect(connectStored(options)).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining('目标已变化')
    })
    expect(store.getConnection).not.toHaveBeenCalled()
    expect(service.connect).not.toHaveBeenCalled()
  })

  it('改名和调整分组不影响用户确认的身份，保存凭据只供认证服务使用', async () => {
    const { options, current, service, store, window } = setup()
    Object.assign(current, { name: '新名称', groupId: 'new-group' })
    service.connect.mockImplementation(async (params) => {
      expect(params).toMatchObject({
        connectionId: saved.id,
        username: saved.username,
        port: saved.port
      })
      const method = await params.login!(['password'], false)
      expect(method).toEqual({
        type: 'password',
        username: saved.username,
        password: saved.password
      })
      return { success: true }
    })
    await expect(connectStored(options)).resolves.toEqual({ success: true })
    expect(store.saveLogin).not.toHaveBeenCalled()
    expect(store.updateLastConnected).toHaveBeenCalledExactlyOnceWith(saved.id)
    expect(options.notify).toHaveBeenCalledOnce()
    expect(window.prompts).toHaveLength(0)
    expect(window.listenerCount('destroyed')).toBe(0)
    expect(JSON.stringify(options.onStage.mock.calls)).not.toContain(saved.password)
  })

  it('用户名留空时由用户补充临时身份和密码，支持不记住任何登录数据', async () => {
    const { options, window, service, store } = setup({ username: '', password: undefined })
    service.connect.mockImplementation(async (params) => {
      expect(params.username).toBe('temporary')
      const method = await params.login!(['password'], false)
      expect(method).toEqual({ type: 'password', username: 'temporary', password: 'fixture' })
      return { success: true }
    })
    const result = connectStored(options)
    expect(window.prompts[0]?.methods).toEqual([])
    window.answer(0, { username: 'temporary', rememberUsername: false })
    await vi.waitFor(() => expect(window.prompts[1]?.methods).toEqual(['password']))
    window.answer(1, {
      username: 'temporary',
      method: 'password',
      password: 'fixture',
      rememberUsername: false
    })
    await expect(result).resolves.toEqual({ success: true })
    expect(window.closed).toEqual(window.prompts.map((p) => p.requestId))
    expect(store.saveLogin).not.toHaveBeenCalled()
    expect(options.onStage).toHaveBeenCalledWith('等待登录验证')
    expect(JSON.stringify(options.onStage.mock.calls)).not.toContain('fixture')
  })

  it('在输入用户名期间改址后拒绝连接', async () => {
    const { options, window, service, current } = setup({ username: '', password: undefined })
    const result = connectStored(options)
    current.host = 'changed.example'
    window.answer(0, { username: 'visitor', rememberUsername: false })
    await expect(result).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining('目标已变化')
    })
    expect(service.connect).not.toHaveBeenCalled()
  })

  it('等待密码时目标变化不提交认证，网络建立后变化也不更新最近记录', async () => {
    const { options, service, window, store, current } = setup({ password: undefined })
    const submitted = vi.fn()
    service.connect.mockImplementation(async (params) => {
      submitted(await params.login!(['password'], false))
      return { success: true }
    })
    const result = connectStored(options)
    await vi.waitFor(() => expect(window.prompts).toHaveLength(1))
    current.username = 'changed'
    window.answer(0, {
      username: saved.username,
      method: 'password',
      password: 'fixture',
      rememberUsername: true,
      rememberCredential: true
    })
    await expect(result).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining('目标已变化')
    })
    expect(submitted).not.toHaveBeenCalled()
    expect(store.saveLogin).not.toHaveBeenCalled()
    expect(store.updateLastConnected).not.toHaveBeenCalled()
    current.username = saved.username
    service.connect.mockImplementation(async () => {
      current.port = 2200
      return { success: true }
    })
    await expect(connectStored(options)).resolves.toMatchObject({ success: false })
    expect(service.disconnect).toHaveBeenLastCalledWith(
      'runtime',
      service.connect.mock.calls[1][0].owner
    )
    expect(options.notify).not.toHaveBeenCalled()
  })

  it('取消等待用户名只关闭本次请求，另一个手动会话仍可登录', async () => {
    const { options, abort, window, service } = setup({ username: '', password: undefined })
    const ai = connectStored(options)
    const manual = connectStored({
      ...options,
      signal: undefined,
      expected: undefined,
      request: { ...options.request, sessionId: 'manual' }
    })
    expect(window.prompts).toHaveLength(2)
    abort.abort()
    await expect(ai).resolves.toMatchObject({ success: false, cancelled: true })
    expect(window.closed).toEqual([window.prompts[0].requestId])
    window.answer(0, { username: 'late', rememberUsername: true })
    expect(service.disconnect).not.toHaveBeenCalled()
    window.answer(1, { username: 'manual', rememberUsername: false })
    await expect(manual).resolves.toEqual({ success: true })
    expect(service.connect).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sessionId: 'manual', username: 'manual' })
    )
    expect(window.listenerCount('destroyed')).toBe(0)
  })

  it('取消认证中的登录，立即关闭弹窗并只断开本次连接', async () => {
    const { options, abort, window, service, store } = setup({ password: undefined })
    service.connect.mockImplementation(async (params) => {
      await params.login!(['password'], false)
      return { success: true }
    })
    const result = connectStored(options)
    await vi.waitFor(() => expect(window.prompts).toHaveLength(1))
    abort.abort()
    await expect(result).resolves.toMatchObject({ success: false, cancelled: true })
    expect(service.disconnect).toHaveBeenCalledExactlyOnceWith(
      'runtime',
      service.connect.mock.calls[0][0].owner
    )
    expect(window.closed).toEqual([window.prompts[0].requestId])
    expect(store.updateLastConnected).not.toHaveBeenCalled()
    expect(window.listenerCount('destroyed')).toBe(0)
  })

  it('窗口销毁或握手取消无需等待迟到的连接结果，也不会保存或广播', async () => {
    const { options, window, service, store } = setup()
    const waiting = Promise.withResolvers<ConnectResult>()
    service.connect.mockReturnValue(waiting.promise)
    const result = connectStored(options)
    await vi.waitFor(() => expect(service.connect).toHaveBeenCalledOnce())
    window.destroyed = true
    window.emit('destroyed')
    await expect(result).resolves.toMatchObject({ success: false, cancelled: true })
    waiting.resolve({ success: true })
    await waiting.promise
    expect(options.notify).not.toHaveBeenCalled()
    expect(store.updateLastConnected).not.toHaveBeenCalled()
    expect(service.disconnect).toHaveBeenCalledOnce()
  })
})
