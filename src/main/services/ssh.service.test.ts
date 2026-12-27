import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { BrowserWindow } from 'electron'
import type { Client, ClientChannel, SFTPWrapper } from 'ssh2'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_TERMINAL_PASTE_BYTES, type TerminalOutputFrame } from '../../shared/terminal'
import { sshService, type SSHSessionInfo } from './ssh.service'
import type { TerminalCommands } from './terminal-commands'
import {
  TERMINAL_OUTPUT_HIGH_WATER_BYTES,
  TERMINAL_OUTPUT_MAX_BATCH_BYTES,
  TERMINAL_OUTPUT_RESUME_SAFETY_MS
} from './terminal-output-flow'

type ShellCallback = (error: Error | undefined, stream: ClientChannel) => void
type SftpCallback = (error: Error | undefined, sftp: SFTPWrapper) => void

class FakeStderr extends EventEmitter {
  readonly pause = vi.fn()
  readonly resume = vi.fn()
}

class FakeShell extends EventEmitter {
  readonly stderr = new FakeStderr()
  readonly close = vi.fn()
  readonly setWindow = vi.fn()
  readonly write = vi.fn()
  readonly pause = vi.fn()
  readonly resume = vi.fn()
}

class FakeClient extends EventEmitter {
  readonly shellCallbacks: ShellCallback[] = []
  readonly execCallbacks: ShellCallback[] = []
  readonly sftpCallbacks: SftpCallback[] = []
  readonly end = vi.fn()
  readonly exec = vi.fn((_command: string, _options: unknown, callback: ShellCallback) => {
    this.execCallbacks.push(callback)
  })
  readonly shell = vi.fn((_options: unknown, callback: ShellCallback) => {
    this.shellCallbacks.push(callback)
  })
  readonly sftp = vi.fn((callback: SftpCallback) => {
    this.sftpCallbacks.push(callback)
  })
}

interface SSHServiceInternals {
  sessions: Map<string, SSHSessionInfo>
  outputs: Map<string, unknown>
  pendingTerminalSizes: Map<string, { cols: number; rows: number }>
}

function getInternals(): SSHServiceInternals {
  return sshService as unknown as SSHServiceInternals
}

function addConnectedSession(sessionId: string, client: FakeClient): void {
  getInternals().sessions.set(sessionId, {
    id: sessionId,
    target: { connectionId: 'saved', host: 'example.com', port: 2222, username: 'temporary' },
    client: client as unknown as Client,
    shell: null,
    connected: true
  })
}

function frames(send: ReturnType<typeof vi.fn>): TerminalOutputFrame[] {
  return send.mock.calls
    .filter(([channel]) => channel.startsWith('ssh:data:'))
    .map(([, frame]) => frame)
}

describe('SSHService 专用可见任务终端', () => {
  const id = 'task-terminal'
  const takeOver = vi.fn()
  let client: FakeClient
  let release: () => void
  beforeEach(() => {
    vi.useFakeTimers()
    sshService.disconnectAll()
    client = new FakeClient()
    addConnectedSession(id, client)
    sshService.setMainWindow({
      isDestroyed: () => false,
      webContents: { send: vi.fn() }
    } as unknown as BrowserWindow)
    takeOver.mockClear()
    release = sshService.onTaskTakeOver(takeOver)
  })
  afterEach(() => {
    release()
    sshService.disconnectAll()
    vi.useRealTimers()
  })

  async function ready(): Promise<{
    shell: FakeShell
    commands: TerminalCommands
    emit: (payload: string) => Promise<void>
    marker: (tag: string) => string
  }> {
    expect(sshService.prepareTaskShell(id)).toBe(true)
    const opening = sshService.openShell(id, 80, 24)
    const shell = new FakeShell()
    client.execCallbacks[0](undefined, shell as unknown as ClientChannel)
    await opening
    const commands = sshService.commandsFor(id)!
    const token = /MeSSH=([a-f\d-]+);/.exec(commands.startupCommand)?.[1]
    const marker = (tag: string): string => `\x1b]633;M;MeSSH=${token};${tag}\x07`
    const emit = async (payload: string): Promise<void> => {
      shell.emit('data', Buffer.from(payload))
      await vi.advanceTimersByTimeAsync(4)
    }
    await emit(marker('ready'))
    expect(commands.state).toBe('ready')
    return { shell, commands, emit, marker }
  }

  it('专用终端复用同一 PTY、尺寸缓存与观察器，不二次启动命令', async () => {
    expect(sshService.prepareTaskShell('absent')).toBe(false)
    expect(sshService.prepareTaskShell(id)).toBe(true)
    const first = sshService.openShell(id, 80, 24)
    const second = sshService.openShell(id, 80, 24)
    expect(sshService.commandsFor(id)).toBeUndefined()
    expect(client.exec).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('PROMPT_COMMAND='),
      { pty: { term: 'xterm-256color', cols: 80, rows: 24, modes: { OPOST: 1, ONLCR: 1 } } },
      expect.any(Function)
    )
    expect(client.shell).not.toHaveBeenCalled()
    sshService.resize(id, 112, 34)
    const shell = new FakeShell()
    client.execCallbacks[0](undefined, shell as unknown as ClientChannel)
    await expect(first).resolves.toEqual({ success: true })
    await expect(second).resolves.toEqual({ success: true })
    expect(shell.setWindow).toHaveBeenCalledWith(34, 112, 0, 0)
    const task = sshService.commandsFor(id)!
    expect(task.state).toBe('starting')
    expect(sshService.typeTaskText(id, 'hello')).toBe(false)
    await expect(task.run('true')).resolves.toMatchObject({ errorCode: 'TERMINAL_NOT_READY' })
    expect(shell.write).not.toHaveBeenCalled()
    expect(sshService.prepareTaskShell(id)).toBe(false)
  })

  it('拒绝 exec 后仅回退普通 Shell，不把引导程序或业务命令输入给用户', async () => {
    sshService.prepareTaskShell(id)
    const opening = sshService.openShell(id, 100, 40)
    client.execCallbacks[0](new Error('Unable to exec'), undefined as unknown as ClientChannel)
    const manual = new FakeShell()
    client.shellCallbacks[0](undefined, manual as unknown as ClientChannel)
    await expect(opening).resolves.toEqual({ success: true })
    expect(sshService.commandsFor(id)).toBeUndefined()
    expect(sshService.prepareTaskShell(id)).toBe(false)
    expect(sshService.typeTaskText(id, 'ignored')).toBe(false)
    expect(manual.write).not.toHaveBeenCalled()
    sshService.sendData(id, 'manual')
    expect(manual.write).toHaveBeenCalledExactlyOnceWith('manual')
    expect(takeOver).not.toHaveBeenCalled()
  })

  it('已断开的 exec 迟到拒绝，不能在同名连接上启动回退 Shell', async () => {
    sshService.prepareTaskShell(id)
    const opening = sshService.openShell(id, 100, 40)
    sshService.disconnect(id)
    const current = new FakeClient()
    addConnectedSession(id, current)
    client.execCallbacks[0](new Error('Unable to exec'), undefined as unknown as ClientChannel)
    await expect(opening).resolves.toMatchObject({ success: false })
    expect(client.shell).not.toHaveBeenCalled()
    expect(current.shell).not.toHaveBeenCalled()
    expect(sshService.isConnected(id)).toBe(true)
  })

  it('真实人工输入先停止在途命令再交还用户，同一条会话只通知一次', async () => {
    const { shell, commands, marker, emit } = await ready()
    const result = commands.run('true')
    await emit(marker('start;1'))
    expect(sshService.typeTaskText(id, 'busy')).toBe(false)
    sshService.sendData(id, '\x1b[1;2R', 'reply')
    expect(takeOver).not.toHaveBeenCalled()
    expect(commands.state).toBe('running')
    // 同一字节也可能由用户键入（Shift+F3），未标记为 reply 时仍需接管。
    sshService.sendData(id, '\x1b[1;2R')
    await emit(marker('end;1;0'))
    await expect(result).resolves.toMatchObject({ status: 'unknown', errorCode: 'TAKEN_OVER' })
    sshService.sendData(id, 'next')
    expect(shell.write.mock.calls).toEqual([['true\r'], ['\x1b[1;2R'], ['\x1b[1;2R'], ['next']])
    expect(takeOver).toHaveBeenCalledExactlyOnceWith(id)
    expect(commands.state).toBe('manual')
  })

  it('伪造回复标记的普通文本、控制序列和粘贴必须接管，取消订阅后不再通知', async () => {
    const { commands } = await ready()
    release()
    sshService.sendData(id, '\x1b[200~human\x1b[201~', 'reply')
    expect(commands.state).toBe('manual')
    expect(takeOver).not.toHaveBeenCalled()
  })

  it('仅填入一行后交还用户，不提交、不触发人工接管通知且不能再追加内容', async () => {
    const { shell, commands } = await ready()
    for (const text of ['\r', 'x\ny', '\x1b[A', '\u202e', ''])
      expect(sshService.typeTaskText(id, text)).toBe(false)
    expect(sshService.typeTaskText(id, '请复核')).toBe(true)
    expect(commands.state).toBe('manual')
    expect(sshService.typeTaskText(id, 'more')).toBe(false)
    await expect(commands.run('true')).resolves.toMatchObject({ errorCode: 'TERMINAL_NOT_READY' })
    expect(shell.write).toHaveBeenCalledExactlyOnceWith('请复核')
    expect(takeOver).not.toHaveBeenCalled()
  })

  it('按键在服务端再次限制键名和次数，方向键发出后不得拼接回车或自动命令', async () => {
    const { shell, commands } = await ready()
    expect(sshService.keyTask(id, 'Enter', 1)).toBe(false)
    expect(sshService.keyTask(id, 'Tab', 2)).toBe(false)
    expect(sshService.keyTask(id, 'ArrowUp', 11)).toBe(false)
    expect(sshService.keyTask(id, 'ArrowLeft', 1.5)).toBe(false)
    expect(sshService.keyTask(id, 'ArrowUp', 2)).toBe(true)
    expect(commands.state).toBe('manual')
    expect(sshService.keyTask(id, 'Enter', 1)).toBe(false)
    expect(sshService.typeTaskText(id, 'text')).toBe(false)
    await expect(commands.run('true')).resolves.toMatchObject({ errorCode: 'TERMINAL_NOT_READY' })
    expect(shell.write).toHaveBeenCalledExactlyOnceWith('\x1b[A\x1b[A')
  })

  it('已有背压时拒绝任务输入，drain 后不会迟发该任务', async () => {
    const { shell, commands } = await ready()
    shell.write.mockReturnValueOnce(false)
    sshService.sendData(id, '\x1b[0n', 'reply')
    expect(sshService.typeTaskText(id, 'later')).toBe(false)
    await expect(commands.run('true')).resolves.toMatchObject({ errorCode: 'INPUT_REJECTED' })
    shell.emit('drain')
    await vi.advanceTimersByTimeAsync(30)
    expect(shell.write).toHaveBeenCalledExactlyOnceWith('\x1b[0n')
  })

  it('已写入且遇到背压时，超时、drain 和新连接均不重发该命令', async () => {
    const { shell, commands } = await ready()
    shell.write.mockReturnValueOnce(false)
    const result = commands.run('true', { timeoutMs: 50 })
    await vi.advanceTimersByTimeAsync(51)
    await expect(result).resolves.toMatchObject({ status: 'unknown', errorCode: 'TIMEOUT' })
    shell.emit('drain')
    sshService.disconnect(id)
    addConnectedSession(id, new FakeClient())
    await expect(commands.run('true')).resolves.toMatchObject({ errorCode: 'TERMINAL_NOT_READY' })
    expect(shell.write).toHaveBeenCalledExactlyOnceWith('true\r')
    expect(sshService.commandsFor(id)).toBeUndefined()
  })

  it.each([
    ['Pass', 'word: '],
    ['\x1b[?10', '49h'],
    ['[sudo] \x1b[1m密码', '：\x1b[0m']
  ])('检测分片交互提示 %s 时只把在途内容交给本地用户', async (prefix, tail) => {
    const { commands, emit, marker } = await ready()
    const result = commands.run('read -r reply')
    await emit(marker('start;1') + 'local-only\r\n' + prefix)
    await emit(tail)
    await expect(result).resolves.toMatchObject({
      status: 'unknown',
      errorCode: 'USER_INPUT_REQUIRED',
      output: ''
    })
    expect(commands.state).toBe('manual')
  })

  it('通道写入异常与断开在途命令均立即停止，不等待超时', async () => {
    const { shell, commands } = await ready()
    shell.write.mockImplementationOnce(() => {
      throw new Error('write failed')
    })
    await expect(commands.run('true')).resolves.toMatchObject({
      status: 'unknown',
      errorCode: 'INPUT_ERROR'
    })
    expect(sshService.isConnected(id)).toBe(true)
  })
})

describe('SSHService.openShell', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    sshService.disconnectAll()
  })

  afterEach(() => {
    sshService.disconnectAll()
    vi.useRealTimers()
  })

  it('只观察已认证连接，收到通道就绪才返回，提前等待不会创建第二个 Shell', async () => {
    const id = 'attach-observer'
    const client = new FakeClient()
    addConnectedSession(id, client)
    expect(sshService.describeSession(id)).toEqual({
      connectionId: 'saved',
      host: 'example.com',
      port: 2222,
      username: 'temporary',
      connected: true,
      shellReady: false
    })
    const delivered = vi.fn()
    const waiting = sshService.waitForShell(id).then(delivered)
    vi.advanceTimersByTime(400)
    expect(client.shell).not.toHaveBeenCalled()
    const opening = sshService.openShell(id, 80, 24)
    const concurrent = sshService.waitForShell(id)
    await Promise.resolve()
    expect(delivered).not.toHaveBeenCalled()
    client.shellCallbacks[0](undefined, new FakeShell() as unknown as ClientChannel)
    await opening
    await waiting
    expect(delivered).toHaveBeenCalledExactlyOnceWith(true)
    await expect(concurrent).resolves.toBe(true)
    await expect(sshService.waitForShell(id)).resolves.toBe(true)
    expect(sshService.describeSession(id)?.shellReady).toBe(true)
    expect(client.shell).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('超时和取消只撤销对应观察器，不断开手动连接或影响其它观察器', async () => {
    const id = 'wait-signal'
    const client = new FakeClient()
    addConnectedSession(id, client)
    const abort = new AbortController()
    const cancelled = sshService.waitForShell(id, abort.signal)
    const timeout = sshService.waitForShell(id, undefined, 50)
    const survivor = sshService.waitForShell(id)
    abort.abort()
    await expect(cancelled).resolves.toBe(false)
    vi.advanceTimersByTime(51)
    await expect(timeout).resolves.toBe(false)
    expect(sshService.isConnected(id)).toBe(true)
    const opening = sshService.openShell(id, 80, 24)
    client.shellCallbacks[0](undefined, new FakeShell() as unknown as ClientChannel)
    await opening
    await expect(survivor).resolves.toBe(true)
    await expect(sshService.waitForShell(id, abort.signal)).resolves.toBe(false)
    expect(client.end).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('断开后相同 ID 的迟到 Channel 只关闭旧通道，不会使新标签提前就绪', async () => {
    const id = 'reused-wait'
    const first = new FakeClient()
    addConnectedSession(id, first)
    const oldOpen = sshService.openShell(id, 80, 24)
    const prior = sshService.waitForShell(id)
    sshService.disconnect(id)
    await expect(prior).resolves.toBe(false)
    expect(sshService.describeSession(id)).toBeUndefined()
    const second = new FakeClient()
    addConnectedSession(id, second)
    const nextOpen = sshService.openShell(id, 80, 24)
    const current = sshService.waitForShell(id)
    const late = new FakeShell()
    first.shellCallbacks[0](undefined, late as unknown as ClientChannel)
    await expect(oldOpen).resolves.toMatchObject({ success: false })
    expect(late.close).toHaveBeenCalledOnce()
    expect(sshService.describeSession(id)?.shellReady).toBe(false)
    second.shellCallbacks[0](undefined, new FakeShell() as unknown as ClientChannel)
    await nextOpen
    await expect(current).resolves.toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('Shell 打开失败立即结束等待，服务同步抛错也能清理', async () => {
    for (const immediate of [false, true]) {
      const id = 'failed-wait'
      const client = new FakeClient()
      addConnectedSession(id, client)
      if (immediate)
        client.shell.mockImplementationOnce(() => {
          throw new Error('failed')
        })
      const waiting = sshService.waitForShell(id)
      const opening = sshService.openShell(id, 80, 24)
      if (!immediate)
        client.shellCallbacks[0](new Error('failed'), undefined as unknown as ClientChannel)
      await expect(opening).resolves.toMatchObject({ success: false })
      await expect(waiting).resolves.toBe(false)
      expect(sshService.isConnected(id)).toBe(false)
    }
    expect(vi.getTimerCount()).toBe(0)
  })

  it('复用正在打开的 Shell，避免 StrictMode 创建两个 Channel', async () => {
    const sessionId = 'strict-mode-session'
    const client = new FakeClient()
    const shell = new FakeShell()
    addConnectedSession(sessionId, client)

    const firstOpen = sshService.openShell(sessionId, 120, 30)
    const secondOpen = sshService.openShell(sessionId, 120, 30)

    expect(client.shell).toHaveBeenCalledTimes(1)
    client.shellCallbacks[0](undefined, shell as unknown as ClientChannel)

    await expect(firstOpen).resolves.toEqual({ success: true })
    await expect(secondOpen).resolves.toEqual({ success: true })
  })

  it('请求 PTY 将换行映射为 CRLF，避免异步输出覆盖当前输入列', async () => {
    const sessionId = 'terminal-eol-session'
    const client = new FakeClient()
    addConnectedSession(sessionId, client)

    const openResult = sshService.openShell(sessionId, 80, 24)

    expect(client.shell).toHaveBeenCalledWith(
      expect.objectContaining({
        modes: { OPOST: 1, ONLCR: 1 }
      }),
      expect.any(Function)
    )

    client.shellCallbacks[0](undefined, new FakeShell() as unknown as ClientChannel)
    await expect(openResult).resolves.toEqual({ success: true })
  })

  it('Shell 就绪前收到的最新终端尺寸会在 Channel 建立后应用，避免 readline 按旧列数重绘', async () => {
    const sessionId = 'pending-terminal-size-session'
    const client = new FakeClient()
    const shell = new FakeShell()
    addConnectedSession(sessionId, client)

    sshService.resize(sessionId, 132, 42)
    sshService.resize(sessionId, 140, 44)
    const openResult = sshService.openShell(sessionId, 80, 24)
    client.shellCallbacks[0](undefined, shell as unknown as ClientChannel)

    await expect(openResult).resolves.toEqual({ success: true })
    expect(shell.setWindow).toHaveBeenCalledWith(44, 140, 0, 0)
  })

  it('断开连接时丢弃待应用尺寸，避免复用 session ID 后污染下一次连接', async () => {
    const sessionId = 'reused-terminal-size-session'
    const oldClient = new FakeClient()
    addConnectedSession(sessionId, oldClient)
    sshService.resize(sessionId, 132, 42)
    sshService.disconnect(sessionId)

    const newClient = new FakeClient()
    const newShell = new FakeShell()
    addConnectedSession(sessionId, newClient)

    const openResult = sshService.openShell(sessionId, 80, 24)
    newClient.shellCallbacks[0](undefined, newShell as unknown as ClientChannel)

    await expect(openResult).resolves.toEqual({ success: true })
    expect(newShell.setWindow).not.toHaveBeenCalled()
  })

  it('远端 Shell 关闭后结束底层 SSH transport 并移除 session', async () => {
    const sessionId = 'closed-shell-session'
    const client = new FakeClient()
    const shell = new FakeShell()
    addConnectedSession(sessionId, client)

    const openResult = sshService.openShell(sessionId, 80, 24)
    client.shellCallbacks[0](undefined, shell as unknown as ClientChannel)
    await openResult

    shell.emit('close')

    expect(client.end).toHaveBeenCalledTimes(1)
    expect(sshService.isConnected(sessionId)).toBe(false)
  })

  it('正确拼接跨 Buffer 边界的 UTF-8 多字节字符', async () => {
    const sessionId = 'utf8-session'
    const client = new FakeClient()
    const shell = new FakeShell()
    const send = vi.fn()
    addConnectedSession(sessionId, client)
    sshService.setMainWindow({
      isDestroyed: () => false,
      webContents: { send }
    } as unknown as BrowserWindow)

    const openResult = sshService.openShell(sessionId, 80, 24)
    client.shellCallbacks[0](undefined, shell as unknown as ClientChannel)
    await openResult

    const output = Buffer.from('中文与 emoji: 😀')
    shell.emit('data', output.subarray(0, 2))
    shell.emit('data', output.subarray(2, 7))
    shell.emit('data', output.subarray(7, output.length - 2))
    shell.emit('data', output.subarray(output.length - 2))
    await vi.advanceTimersByTimeAsync(8)

    expect(
      frames(send)
        .map((frame) => frame.data)
        .join('')
    ).toBe('中文与 emoji: 😀')
  })
})

describe('SSHService SFTP 初始化', () => {
  beforeEach(() => {
    getInternals().sessions.clear()
  })

  afterEach(() => {
    sshService.disconnectAll()
  })

  it('复用正在初始化的 SFTP Channel', async () => {
    const sessionId = 'sftp-pending-session'
    const client = new FakeClient()
    const readdir = vi.fn((_path: string, callback: (error: undefined, list: []) => void) => {
      callback(undefined, [])
    })
    const sftp = { readdir, end: vi.fn() } as unknown as SFTPWrapper
    addConnectedSession(sessionId, client)

    const firstList = sshService.sftpList(sessionId, '/')
    const secondList = sshService.sftpList(sessionId, '/')

    expect(client.sftp).toHaveBeenCalledTimes(1)
    client.sftpCallbacks[0](undefined, sftp)
    await expect(firstList).resolves.toEqual({ success: true, data: [] })
    await expect(secondList).resolves.toEqual({ success: true, data: [] })
  })

  it('关闭期间迟到的 SFTP Channel 不覆盖同 ID 的新 session', async () => {
    const sessionId = 'reused-sftp-session'
    const oldClient = new FakeClient()
    const newClient = new FakeClient()
    const oldSftp = { end: vi.fn() } as unknown as SFTPWrapper
    const newSftp = {
      end: vi.fn(),
      readdir: vi.fn((_path: string, callback: (error: undefined, list: []) => void) => {
        callback(undefined, [])
      })
    } as unknown as SFTPWrapper
    addConnectedSession(sessionId, oldClient)

    const staleList = sshService.sftpList(sessionId, '/')
    sshService.disconnect(sessionId)
    addConnectedSession(sessionId, newClient)
    const currentList = sshService.sftpList(sessionId, '/')

    oldClient.sftpCallbacks[0](undefined, oldSftp)
    newClient.sftpCallbacks[0](undefined, newSftp)

    await expect(staleList).resolves.toEqual({ success: false, error: '连接已关闭' })
    await expect(currentList).resolves.toEqual({ success: true, data: [] })
    expect(oldSftp.end).toHaveBeenCalledTimes(1)
  })
})

describe('SSHService 终端输出流控', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    sshService.disconnectAll()
  })

  afterEach(() => {
    sshService.disconnectAll()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  interface Recorder {
    shell: FakeShell
    send: ReturnType<typeof vi.fn>
  }

  async function openRecordingShell(sessionId: string): Promise<Recorder> {
    const client = new FakeClient()
    const shell = new FakeShell()
    const send = vi.fn()
    addConnectedSession(sessionId, client)
    sshService.setMainWindow({
      isDestroyed: () => false,
      webContents: { send }
    } as unknown as BrowserWindow)

    const openResult = sshService.openShell(sessionId, 80, 24)
    client.shellCallbacks[0](undefined, shell as unknown as ClientChannel)
    await openResult

    return { shell, send }
  }

  const pushedPayload = (shell: FakeShell, size: number): string => {
    const payload = 'a'.repeat(size)
    shell.emit('data', Buffer.from(payload))
    return payload
  }

  it('空闲首个回显同步发 IPC，连续小包短时合并且序号连续', async () => {
    const id = 'echo'
    const { shell, send } = await openRecordingShell(id)
    shell.emit('data', Buffer.from('好'))
    const first = frames(send)[0]
    expect(first).toEqual({ generation: expect.any(Number), seq: 1, bytes: 3, data: '好' })
    shell.stderr.emit('data', Buffer.from('2'))
    shell.emit('data', Buffer.from('3'))
    expect(send).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(2)
    expect(frames(send)[1]).toEqual({ generation: first.generation, seq: 2, bytes: 2, data: '23' })
    await vi.advanceTimersByTimeAsync(3)
    shell.emit('data', Buffer.from('4'))
    expect(frames(send)[2].data).toBe('4')
  })

  it('连续日志延长合并，键入后首个小块带上积压一起发，不能越过旧输出或重复触发旧定时器', async () => {
    const id = 'mixed'
    const { shell, send } = await openRecordingShell(id)
    pushedPayload(shell, 8192)
    await vi.advanceTimersByTimeAsync(2)
    expect(frames(send)).toHaveLength(1)
    const body = pushedPayload(shell, 8192)
    await vi.advanceTimersByTimeAsync(10)
    expect(frames(send)).toHaveLength(1)
    sshService.sendData(id, 'x')
    shell.emit('data', Buffer.from('回显'))
    expect(frames(send)[1].data).toBe(body + '回显')
    const more = pushedPayload(shell, 8192)
    shell.emit('data', Buffer.from('!'))
    await vi.advanceTimersByTimeAsync(23)
    expect(frames(send)).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(frames(send)[2].data).toBe(more + '!')
  })

  it('单批输出不超过批上限，剩余数据继续分批发送且内容无损', async () => {
    const sessionId = 'batch-cap-session'
    const { shell, send } = await openRecordingShell(sessionId)

    const payload = pushedPayload(shell, TERMINAL_OUTPUT_MAX_BATCH_BYTES * 2 + 100)
    await vi.advanceTimersByTimeAsync(20)
    expect(frames(send)).toHaveLength(3)
    for (const frame of frames(send)) {
      expect(frame.bytes).toBe(Buffer.byteLength(frame.data))
      expect(frame.bytes).toBeLessThanOrEqual(TERMINAL_OUTPUT_MAX_BATCH_BYTES)
    }
    const delivered = frames(send)
      .map((frame) => frame.data)
      .join('')
    expect(delivered).toBe(payload)
  })

  it('未确认字节达到高水位时暂停 SSH stream，暂停期间不再发送且不丢数据', async () => {
    const sessionId = 'pause-session'
    const { shell, send } = await openRecordingShell(sessionId)

    pushedPayload(shell, TERMINAL_OUTPUT_HIGH_WATER_BYTES + TERMINAL_OUTPUT_MAX_BATCH_BYTES * 2)
    // 开始限流的原因是主进程待发量，不能因此停掉已入队数据的排空。
    expect(shell.pause).toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(24)

    expect(shell.pause).toHaveBeenCalled()
    expect(shell.stderr.pause).toHaveBeenCalled()
    expect(frames(send).reduce((sum, f) => sum + f.bytes, 0)).toBe(TERMINAL_OUTPUT_HIGH_WATER_BYTES)

    const sentCount = send.mock.calls.length
    await vi.advanceTimersByTimeAsync(40)
    expect(send.mock.calls.length).toBe(sentCount)

    const { generation } = frames(send)[0]
    sshService.ackOutput(sessionId, generation, sentCount)
    await vi.advanceTimersByTimeAsync(10)
    expect(frames(send)).toHaveLength(sentCount + 2)
  })

  it('ACK 使未确认字节降到低水位后恢复 SSH stream 并继续发送', async () => {
    const sessionId = 'resume-session'
    const { shell, send } = await openRecordingShell(sessionId)

    pushedPayload(shell, TERMINAL_OUTPUT_HIGH_WATER_BYTES + TERMINAL_OUTPUT_MAX_BATCH_BYTES * 2)
    await vi.advanceTimersByTimeAsync(20)
    const sentBeforeAck = send.mock.calls.length
    const { generation } = frames(send)[0]
    sshService.ackOutput(sessionId, generation, 4)
    sshService.ackOutput(sessionId, generation, 4)
    sshService.ackOutput(sessionId, generation, 2)
    sshService.ackOutput(sessionId, generation, 9)
    sshService.ackOutput(sessionId, generation, 6.5)
    sshService.ackOutput(sessionId, generation + 1, 8)
    sshService.ackOutput('other', generation, 8)
    expect(shell.resume).not.toHaveBeenCalled()
    sshService.ackOutput(sessionId, generation, 6)
    expect(shell.resume).toHaveBeenCalled()
    expect(shell.stderr.resume).toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(10)
    expect(send.mock.calls.length).toBeGreaterThan(sentBeforeAck)
  })

  it('暂停后长时间没有 ACK 会兜底恢复并继续发送，避免输出永久停滞', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const sessionId = 'resume-safety-session'
    const { shell, send } = await openRecordingShell(sessionId)

    pushedPayload(shell, TERMINAL_OUTPUT_HIGH_WATER_BYTES + TERMINAL_OUTPUT_MAX_BATCH_BYTES * 2)
    await vi.advanceTimersByTimeAsync(20)
    expect(shell.resume).not.toHaveBeenCalled()
    const sentWhilePaused = send.mock.calls.length

    // 推进到兜底定时器之后：即使收不到 ACK，也必须恢复输出，否则会永久停滞。
    await vi.advanceTimersByTimeAsync(TERMINAL_OUTPUT_RESUME_SAFETY_MS + 10)

    expect(warn).toHaveBeenCalled()
    expect(shell.resume).toHaveBeenCalled()
    expect(send.mock.calls.length).toBeGreaterThan(sentWhilePaused)
    const [first] = frames(send)
    const reset = frames(send)[sentWhilePaused]
    expect(reset.generation).toBeGreaterThan(first.generation)
    expect(reset.seq).toBe(1)
    pushedPayload(shell, TERMINAL_OUTPUT_HIGH_WATER_BYTES)
    await vi.advanceTimersByTimeAsync(30)
    sshService.ackOutput(sessionId, first.generation, 8)
    await vi.advanceTimersByTimeAsync(TERMINAL_OUTPUT_RESUME_SAFETY_MS * 3)
    expect(frames(send)).toHaveLength(16)
    expect(send).toHaveBeenCalledWith(
      `ssh:inputError:${sessionId}`,
      expect.stringContaining('未能确认')
    )
    expect(warn).toHaveBeenCalledTimes(1)
    sshService.ackOutput(sessionId, reset.generation, 8)
    await vi.advanceTimersByTimeAsync(10)
    expect(frames(send)).toHaveLength(18)
    expect(sshService.isConnected(sessionId)).toBe(true)
  })

  it('断开连接时清理输出流控状态，避免复用 session ID 后污染新连接', async () => {
    const sessionId = 'cleanup-flow-session'
    const { shell, send } = await openRecordingShell(sessionId)

    pushedPayload(shell, TERMINAL_OUTPUT_HIGH_WATER_BYTES + TERMINAL_OUTPUT_MAX_BATCH_BYTES)
    await vi.advanceTimersByTimeAsync(30)
    const stale = frames(send)[0]

    sshService.disconnect(sessionId)
    expect(getInternals().outputs.has(sessionId)).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
    const current = await openRecordingShell(sessionId)
    shell.emit('data', Buffer.from('stale'))
    shell.emit('close')
    pushedPayload(current.shell, TERMINAL_OUTPUT_HIGH_WATER_BYTES)
    await vi.advanceTimersByTimeAsync(20)
    expect(frames(current.send)[0].generation).toBeGreaterThan(stale.generation)
    sshService.ackOutput(sessionId, stale.generation, 8)
    expect(current.shell.resume).not.toHaveBeenCalled()
    expect(current.send).toHaveBeenCalledTimes(8)
  })

  it('待发碎片触发暂停且在途量介于两水位之间时，无确认也能兜底恢复', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { shell, send } = await openRecordingShell('tiny-burst')
    for (let n = 0; n < 4100; n++) pushedPayload(shell, 96)
    await vi.advanceTimersByTimeAsync(20)
    expect(frames(send).reduce((total, frame) => total + frame.bytes, 0)).toBe(4100 * 96)
    expect(shell.pause).toHaveBeenCalled()
    expect(shell.resume).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(TERMINAL_OUTPUT_RESUME_SAFETY_MS)
    expect(shell.resume).toHaveBeenCalledTimes(1)
  })

  it('远端关闭立即释放连接，尾包分批等待 ACK，关闭标记恰好在末帧后发出', async () => {
    const id = 'tail'
    const { shell, send } = await openRecordingShell(id)
    expect(sshService.getConnectionCount()).toBe(1)
    const body = '中文🙂'.repeat(160000)
    const text = Buffer.from('尾')
    shell.emit('data', Buffer.from(body))
    shell.emit('data', text.subarray(0, 2))
    shell.stderr.emit('data', Buffer.from('错误'))
    shell.emit('close')
    expect(sshService.getConnectionCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(30)
    expect(send).not.toHaveBeenCalledWith(`ssh:closed:${id}`, null)
    const sent = frames(send)
    const last = sent[sent.length - 1]
    sshService.ackOutput(id, last.generation, last.seq)
    await vi.advanceTimersByTimeAsync(30)
    expect(send).toHaveBeenLastCalledWith(`ssh:closed:${id}`, null)
    expect(
      frames(send)
        .map((frame) => frame.data)
        .join('')
    ).toBe(body + '错误�')
    expect(
      frames(send).every(
        ({ data, bytes }) =>
          bytes === Buffer.byteLength(data) && bytes <= TERMINAL_OUTPUT_MAX_BATCH_BYTES
      )
    ).toBe(true)
    expect(getInternals().outputs.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('无接收方时取消待发工作；主动退出也取消离线尾包', async () => {
    const { shell, send } = await openRecordingShell('pending-tail')
    pushedPayload(shell, TERMINAL_OUTPUT_HIGH_WATER_BYTES + 10)
    shell.emit('close')
    sshService.disconnectAll()
    await vi.advanceTimersByTimeAsync(20)
    expect(send).not.toHaveBeenCalled()
    const next = await openRecordingShell('dead-window')
    sshService.setMainWindow({ isDestroyed: () => true } as BrowserWindow)
    pushedPayload(next.shell, 1)
    expect(getInternals().outputs.size).toBe(0)
    expect(sshService.getConnectionCount()).toBe(0)
    expect(next.shell.close).toHaveBeenCalledTimes(1)
  })

  it('SSH 读取暂停时远端断开，两个原生 Readable 中尚未触发 data 的尾包也按上限排空', async () => {
    const id = 'readable-tail'
    const client = new FakeClient()
    const shell = Object.assign(new PassThrough(), { stderr: new PassThrough(), close: vi.fn() })
    const send = vi.fn()
    sshService.setMainWindow({
      isDestroyed: () => false,
      webContents: { send }
    } as unknown as BrowserWindow)
    addConnectedSession(id, client)
    const opened = sshService.openShell(id, 80, 24)
    client.shellCallbacks[0](undefined, shell as unknown as ClientChannel)
    await opened
    const prefix = 'p'.repeat(TERMINAL_OUTPUT_HIGH_WATER_BYTES)
    shell.push(Buffer.from(prefix))
    await vi.advanceTimersByTimeAsync(20)
    expect(shell.isPaused()).toBe(true)
    const tail = '中🙂'.repeat(48000)
    shell.push(Buffer.from(tail))
    shell.stderr.push(Buffer.from('stderr'))
    shell.emit('close')
    const first = frames(send)[0]
    sshService.ackOutput(id, first.generation, 8)
    await vi.advanceTimersByTimeAsync(20)
    const received = frames(send)
    expect(received.every((frame) => frame.bytes <= TERMINAL_OUTPUT_MAX_BATCH_BYTES)).toBe(true)
    expect(received.map((frame) => frame.data).join('')).toBe(prefix + tail + 'stderr')
    expect(send).toHaveBeenLastCalledWith(`ssh:closed:${id}`, null)
    expect(getInternals().outputs.size).toBe(0)
  })

  it('远端已关闭且接收方持续无 ACK 时只恢复一代，报告异常并回收', async () => {
    const id = 'unresponsive'
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { shell, send } = await openRecordingShell(id)
    pushedPayload(shell, 3 * TERMINAL_OUTPUT_HIGH_WATER_BYTES)
    shell.emit('close')
    await vi.advanceTimersByTimeAsync(3 * TERMINAL_OUTPUT_RESUME_SAFETY_MS)
    expect(frames(send)).toHaveLength(16)
    expect(send).toHaveBeenCalledWith(
      `ssh:inputError:${id}`,
      expect.stringContaining('未能发送剩余输出')
    )
    expect(send).toHaveBeenLastCalledWith(`ssh:closed:${id}`, null)
    expect(getInternals().outputs.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('同一 ID 重建连接时不复用还未就绪的旧 Shell，新连接也不被迟到回调清理', async () => {
    const id = 'handoff'
    const oldClient = new FakeClient()
    addConnectedSession(id, oldClient)
    const oldOpen = sshService.openShell(id, 80, 24)
    sshService.disconnect(id)
    const { shell, send } = await openRecordingShell(id)
    const stale = new FakeShell()
    oldClient.shellCallbacks[0](undefined, stale as unknown as ClientChannel)
    expect((await oldOpen).success).toBe(false)
    expect(stale.close).toHaveBeenCalledTimes(1)
    expect(sshService.getConnectionCount()).toBe(1)
    pushedPayload(shell, 1)
    expect(frames(send)).toHaveLength(1)
  })

  it('输入遇到背压后仅续发剩余 UTF-8 安全分段，后续按键不会插队', async () => {
    const id = 'paste'
    const { shell, send } = await openRecordingShell(id)
    sshService.sendData(id, 'a')
    expect(shell.write).toHaveBeenCalledWith('a')
    shell.write.mockReturnValueOnce(false)
    const paste = '\x1b[200~' + '中文🙂'.repeat(90000) + '\x1b[201~'
    sshService.sendData(id, paste)
    sshService.sendData(id, '\x03')
    await vi.advanceTimersByTimeAsync(80)
    expect(shell.write).toHaveBeenCalledTimes(2)
    shell.emit('drain')
    await vi.advanceTimersByTimeAsync(80)
    const pieces = shell.write.mock.calls.map(([text]) => text as string)
    expect(
      pieces.every(
        (piece) => Buffer.byteLength(piece) <= 32768 && Buffer.from(piece).toString() === piece
      )
    ).toBe(true)
    expect(pieces.join('')).toBe('a' + paste + '\x03')
    expect(send).not.toHaveBeenCalled()
  })

  it('大粘贴按完整输入拒绝，允许 1 MiB 原文加标记；断连不重发未完成输入', async () => {
    const id = 'limit'
    const { shell, send } = await openRecordingShell(id)
    const full = 'x'.repeat(MAX_TERMINAL_PASTE_BYTES)
    sshService.sendData(id, full + 'a')
    expect(shell.write).not.toHaveBeenCalled()
    shell.write.mockReturnValueOnce(false)
    sshService.sendData(id, '\x1b[200~' + full + '\x1b[201~')
    sshService.sendData(id, full)
    expect(send).toHaveBeenCalledTimes(2)
    expect(send).toHaveBeenCalledWith(`ssh:inputError:${id}`, expect.stringContaining('队列已满'))
    expect(sshService.isConnected(id)).toBe(true)
    sshService.disconnect(id)
    shell.emit('drain')
    expect(shell.write).toHaveBeenCalledTimes(1)
    expect(shell.listenerCount('drain')).toBe(0)
  })

  it('写入异常只反馈输入失败，不抛出或误断会话', async () => {
    const id = 'write-failure'
    const { shell, send } = await openRecordingShell(id)
    shell.write.mockImplementationOnce(() => {
      throw new Error('failure')
    })
    sshService.sendData(id, 'text')
    expect(send).toHaveBeenCalledWith(`ssh:inputError:${id}`, expect.stringContaining('发送失败'))
    expect(sshService.isConnected(id)).toBe(true)
    expect(shell.close).not.toHaveBeenCalled()
  })
})
