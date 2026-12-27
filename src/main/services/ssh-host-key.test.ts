import type { BrowserWindow, WebContents } from 'electron'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Server, type Connection } from 'ssh2'
import { generateVerifiedPair } from './public-key'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fingerprintSha256, readKnownHosts } from './known-hosts'
import { SSHService, type HostKeyPromptPayload } from './ssh.service'
import { connectStored } from './connection-coordinator'

// 走真实的 SSHService 和交互认证，所有主机密钥、文件和监听端口都只用于本次测试。
describe('同一地址重装服务器后重新信任', () => {
  const host = '127.0.0.1'
  const sessionId = 'local-test'
  let directory: string
  let file: string
  let service: SSHService
  let server: Server
  let peer: Connection
  let port: number
  let prompts: HostKeyPromptPayload[]
  let closed: string[]
  const login = vi.fn(async () => ({
    type: 'password' as const,
    username: 'tester',
    password: 'fixture'
  }))

  async function startServer(listenPort: number): Promise<string> {
    const pair = generateVerifiedPair('ED25519')
    server = new Server({ hostKeys: [pair.private] }, (client) => {
      peer = client
      client.on('error', () => undefined)
      client.on('authentication', (ctx) => {
        if (ctx.method === 'password' && ctx.password === 'fixture') ctx.accept()
        else ctx.reject(['password'])
      })
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(listenPort, host, resolve)
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('本地 SSH 服务未就绪')
    port = address.port
    return fingerprintSha256(pair.public.split(' ')[1])
  }

  async function stopServer(): Promise<void> {
    service.disconnectAll()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  function connect(): ReturnType<SSHService['connect']> {
    return service.connect({
      host,
      port,
      sessionId,
      username: 'tester',
      authType: 'password',
      login
    })
  }

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'messh-host-'))
    file = join(directory, 'known_hosts')
    service = new SSHService(file)
    prompts = []
    closed = []
    login.mockClear()
    service.setMainWindow({
      isDestroyed: () => false,
      webContents: {
        send: (channel: string, payload: HostKeyPromptPayload | string) => {
          if (channel === 'ssh:hostKeyPrompt') prompts.push(payload as HostKeyPromptPayload)
          if (channel === 'ssh:hostKeyPromptClosed') closed.push(String(payload))
        }
      }
    } as unknown as BrowserWindow)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(async () => {
    await stopServer()
    vi.restoreAllMocks()
    await rm(directory, { recursive: true, force: true })
  })

  async function reinstall(): Promise<void> {
    const previousFingerprint = await startServer(0)
    const first = connect()
    await vi.waitFor(() => expect(prompts[0]?.status).toBe('unknown'))
    service.respondHostKey(prompts[0].requestId, 'accept')
    await expect(first).resolves.toEqual({ success: true })
    await stopServer()
    login.mockClear()
    const fingerprint = await startServer(port)
    const next = connect()
    await vi.waitFor(() =>
      expect(prompts[1]).toMatchObject({
        status: 'changed',
        host,
        port,
        previousFingerprint,
        fingerprint
      })
    )
    expect(login).not.toHaveBeenCalled()
    service.respondHostKey(prompts[1].requestId, 'reject')
    await expect(next).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining('拒绝')
    })
    expect(login).not.toHaveBeenCalled()
    expect(fingerprintSha256((await readKnownHosts(file)).trim().split(' ')[2])).toBe(
      previousFingerprint
    )
  }

  it('拒绝不改写记录，再次登录时重新询问，接受后继续认证，以后免询问', async () => {
    await reinstall()
    const pending = connect()
    await vi.waitFor(() => expect(prompts[2]?.status).toBe('changed'))
    service.respondHostKey(prompts[2].requestId, 'accept')
    await expect(pending).resolves.toEqual({ success: true })
    expect(login).toHaveBeenCalledOnce()
    service.disconnect(sessionId)
    await expect(connect()).resolves.toEqual({ success: true })
    expect(prompts).toHaveLength(3)
  })

  it('核对指纹期间服务器断开，仍可确认，并用新连接复核已保存的密钥后登录', async () => {
    await reinstall()
    const pending = connect()
    await vi.waitFor(() => expect(prompts[2]?.status).toBe('changed'))
    await new Promise<void>((resolve) => {
      peer.once('close', resolve)
      peer.end()
    })
    expect(closed).not.toContain(prompts[2].requestId)
    service.respondHostKey(prompts[2].requestId, 'accept')
    await expect(pending).resolves.toEqual({ success: true })
    expect(prompts).toHaveLength(3)
    expect(login).toHaveBeenCalledOnce()
  })

  it('重试连接若又换了密钥，要再次确认，不能沿用上次的裁决', async () => {
    await reinstall()
    const pending = connect()
    await vi.waitFor(() => expect(prompts[2]?.status).toBe('changed'))
    peer.end()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    const fingerprint = await startServer(port)
    service.respondHostKey(prompts[2].requestId, 'accept')
    await vi.waitFor(() =>
      expect(prompts[3]).toMatchObject({
        status: 'changed',
        previousFingerprint: prompts[2].fingerprint,
        fingerprint
      })
    )
    service.respondHostKey(prompts[3].requestId, 'reject')
    await expect(pending).resolves.toMatchObject({ success: false })
    expect(login).not.toHaveBeenCalled()
  })

  it('共享登录在等待核对指纹时中止，迟到确认不写入且不影响下一次正常登录', async () => {
    await startServer(0)
    const abort = new AbortController()
    const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false })
    const target = {
      id: 'fixture',
      name: 'local',
      host,
      port,
      username: 'tester',
      authType: 'password' as const,
      createdAt: 1
    }
    const options = {
      service,
      sender: sender as unknown as WebContents,
      store: {
        getConnection: () => ({ ...target, password: 'fixture' }),
        getConnectionSummary: () => target,
        updateLastConnected: vi.fn(),
        saveLogin: vi.fn(),
        getKeyWithPrivate: vi.fn()
      },
      request: { connectionId: target.id, sessionId },
      expected: target,
      notify: vi.fn(),
      onStage: vi.fn()
    }
    const pending = connectStored({ ...options, signal: abort.signal })
    await vi.waitFor(() => expect(prompts).toHaveLength(1))
    expect(options.onStage).toHaveBeenCalledWith('等待核对服务器主机指纹')
    abort.abort()
    await expect(pending).resolves.toMatchObject({ success: false, cancelled: true })
    expect(closed).toContain(prompts[0].requestId)
    expect(options.notify).not.toHaveBeenCalled()
    service.respondHostKey(prompts[0].requestId, 'accept')
    expect(await readKnownHosts(file)).toBe('')
    const second = connectStored(options)
    await vi.waitFor(() => expect(prompts).toHaveLength(2))
    service.respondHostKey(prompts[1].requestId, 'accept')
    await expect(second).resolves.toEqual({ success: true })
    expect(service.describeSession(sessionId)).toEqual({
      host,
      port,
      username: 'tester',
      connectionId: target.id,
      connected: true,
      shellReady: false
    })
    expect(options.notify).toHaveBeenCalledOnce()
    expect(sender.listenerCount('destroyed')).toBe(0)
  })

  it('主动取消后关闭提示并忽略迟到的确认', async () => {
    await reinstall()
    const before = await readKnownHosts(file)
    const pending = connect()
    await vi.waitFor(() => expect(prompts[2]?.status).toBe('changed'))
    service.disconnect(sessionId)
    expect(closed).toContain(prompts[2].requestId)
    service.respondHostKey(prompts[2].requestId, 'accept')
    await expect(pending).resolves.toMatchObject({ success: false })
    expect(await readKnownHosts(file)).toBe(before)
    expect(login).not.toHaveBeenCalled()
  })
})
