import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { isTerminalCommand, TerminalCommands } from './terminal-commands'

function fixture(): {
  channel: TerminalCommands
  send: Mock<(line: string) => boolean>
  marker: (payload: string) => string
} {
  const send = vi.fn<(line: string) => boolean>(() => true)
  const channel = new TerminalCommands(send)
  const id = /MeSSH=([0-9a-f-]+);/.exec(channel.startupCommand)?.[1]
  if (!id) throw new Error('缺少 Shell 绑定 ID')
  const marker = (payload: string): string => `\x1b]633;M;MeSSH=${id};${payload}\x07`
  return { channel, send, marker }
}

describe('可见 Bash 终端的命令边界', () => {
  afterEach(() => vi.useRealTimers())

  it('只认本次 Shell 的就绪标记，登录横幅、提示符和其它连接都不能提前放行', async () => {
    const { channel, send, marker } = fixture()
    const ready = channel.waitReady()
    channel.observe('Welcome! root@local:~$ ' + fixture().marker('ready'))
    await expect(channel.run('true')).resolves.toMatchObject({ errorCode: 'TERMINAL_NOT_READY' })
    expect(send).not.toHaveBeenCalled()
    for (const text of marker('ready')) channel.observe(text)
    await expect(ready).resolves.toBe(true)
    await expect(channel.waitReady()).resolves.toBe(true)
    expect(channel.state).toBe('ready')
  })

  it('等待就绪超时或遇到不支持的 Shell 时交还用户，迟到的标记不能恢复自动输入', async () => {
    vi.useFakeTimers()
    for (const failure of ['timeout', 'unsupported', 'abort', 'disconnect']) {
      const { channel, marker, send } = fixture()
      const abort = new AbortController()
      const ready = channel.waitReady({ timeoutMs: 100, signal: abort.signal })
      if (failure === 'timeout') vi.advanceTimersByTime(100)
      if (failure === 'abort') abort.abort()
      if (failure === 'disconnect') channel.dispose()
      if (failure === 'unsupported') channel.observe(marker('unsupported'))
      await expect(ready).resolves.toBe(false)
      channel.observe(marker('ready'))
      await expect(channel.run('true')).resolves.toMatchObject({ errorCode: 'TERMINAL_NOT_READY' })
      expect(send).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    }
  })

  it('单行原样输入一次，回显、首尾分片和下一次提示均不混入结果', async () => {
    const { channel, send, marker } = fixture()
    channel.observe(marker('ready'))
    const command = `printf '%s' '中文$'`
    const pending = channel.run(command)
    expect(send).toHaveBeenCalledExactlyOnceWith(command + '\r')
    expect(channel.state).toBe('queued')
    expect(channel.interrupt(channel.commandRef!)).toBe(false)
    await expect(channel.run('false')).resolves.toMatchObject({ errorCode: 'TERMINAL_BUSY' })
    channel.observe(command.slice(-4) + '\r\n\x1b[?2004l\r')
    for (const text of marker('start;1') + '中文$' + marker('end;1;0') + 'next$ ')
      channel.observe(text)
    await expect(pending).resolves.toEqual({
      status: 'ok',
      commandRef: expect.any(String),
      exitCode: 0,
      output: '中文$',
      truncated: false
    })
    expect(channel.state).toBe('ready')
    const next = channel.run('false')
    channel.observe(marker('start;2') + marker('end;2;1'))
    await expect(next).resolves.toMatchObject({ status: 'failed', exitCode: 1, output: '' })
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('只允许绑定到当前运行命令的一次中断，收到远端确认才结束', async () => {
    const { channel, send, marker } = fixture()
    channel.observe(marker('ready'))
    const pending = channel.run('read -r reply')
    channel.observe(marker('start;1'))
    const ref = channel.commandRef!
    expect(channel.interrupt('other')).toBe(false)
    expect(channel.interrupt(ref)).toBe(true)
    expect(channel.interrupt(ref)).toBe(false)
    expect(channel.state).toBe('running')
    expect(send.mock.calls).toEqual([['read -r reply\r'], ['\x03']])
    channel.observe(marker('end;1;130'))
    await expect(pending).resolves.toMatchObject({
      status: 'cancelled',
      exitCode: 130,
      errorCode: 'INTERRUPTED',
      commandRef: ref
    })
    expect(channel.interrupt(ref)).toBe(false)
  })

  it('结束标记缺失、旧序号、重复开始或非法退出码均不会判定成功', async () => {
    for (const payload of [
      'end;1;0',
      'start;3',
      'start;1|start;1',
      'start;1|end;2;0',
      'start;1|end;1;256',
      'bad'.repeat(32)
    ]) {
      const { channel, marker } = fixture()
      channel.observe(marker('ready'))
      const pending = channel.run('false')
      channel.observe(payload.split('|').map(marker).join(''))
      await expect(pending).resolves.toMatchObject({
        status: 'unknown',
        errorCode: 'INVALID_BOUNDARY'
      })
      expect(channel.state).toBe('manual')
    }
  })

  it('拒绝多行、控制字符、双向文本覆盖、超长文本和非法输出预算', async () => {
    const { channel, send, marker } = fixture()
    channel.observe(marker('ready'))
    for (const text of [
      '',
      '  ',
      'true\nfalse',
      'true\r',
      '\x1b[0m',
      'a\tb',
      'abc\u202e',
      '\ud800',
      '中'.repeat(1366)
    ]) {
      expect(isTerminalCommand(text)).toBe(false)
      await expect(channel.run(text)).resolves.toMatchObject({ errorCode: 'INVALID_ARGUMENT' })
    }
    await expect(channel.run('true', { outputLimit: 256 * 1024 + 1 })).resolves.toMatchObject({
      errorCode: 'INVALID_ARGUMENT'
    })
    expect(send).not.toHaveBeenCalled()
    expect(channel.state).toBe('ready')
  })

  it('大量中文输出只保留完整码点的首尾，截断与命令结束各自独立', async () => {
    const data = '开头' + '文字😀'.repeat(30000) + '结尾'
    for (const limit of [1, 9, 51, 512, 256 * 1024]) {
      for (const chunkSize of [383, 32768]) {
        const { channel, marker } = fixture()
        channel.observe(marker('ready'))
        const pending = channel.run('true', { outputLimit: limit })
        channel.observe(marker('start;1'))
        for (let p = 0; p < data.length; ) {
          let end = p + chunkSize
          if (data.charCodeAt(end) >= 0xdc00 && data.charCodeAt(end) <= 0xdfff) end++
          channel.observe(data.slice(p, end))
          p = end
        }
        channel.observe(marker('end;1;7'))
        const result = await pending
        expect(result.exitCode).toBe(7)
        expect(result.truncated).toBe(true)
        expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(limit)
        expect(result.output).not.toContain('\ufffd')
        if (limit > 12) {
          const [head, tail] = result.output.split('\n…\n')
          expect(data.startsWith(head)).toBe(true)
          expect(data.endsWith(tail)).toBe(true)
          expect(tail).toContain('结尾')
        }
      }
    }
  })

  it('超时、主动取消、人工接管、输出边界失联或断线后结果未知，不补发也不自动中断', async () => {
    vi.useFakeTimers()
    for (const cause of ['TIMEOUT', 'CANCELLED', 'TAKEN_OVER', 'CONNECTION_CLOSED']) {
      const { channel, send, marker } = fixture()
      const abort = new AbortController()
      channel.observe(marker('ready'))
      const pending = channel.run('read -r reply', { timeoutMs: 80, signal: abort.signal })
      if (cause !== 'CANCELLED') channel.observe(marker('start;1') + 'waiting$ ')
      if (cause === 'TIMEOUT') vi.advanceTimersByTime(80)
      if (cause === 'CANCELLED') abort.abort()
      if (cause === 'TAKEN_OVER') channel.takeOver()
      if (cause === 'CONNECTION_CLOSED') channel.dispose()
      channel.observe(marker('end;1;0'))
      await expect(pending).resolves.toMatchObject({ status: 'unknown', errorCode: cause })
      await expect(channel.run('true')).resolves.toMatchObject({ errorCode: 'TERMINAL_NOT_READY' })
      expect(send).toHaveBeenCalledExactlyOnceWith('read -r reply\r')
      expect(vi.getTimerCount()).toBe(0)
    }
  })

  it('预先取消时不发送，输入被整次拒绝时明确区分未执行和结果未知', async () => {
    const { channel, send, marker } = fixture()
    channel.observe(marker('ready'))
    await expect(channel.run('true', { signal: AbortSignal.abort() })).resolves.toMatchObject({
      status: 'cancelled'
    })
    expect(send).not.toHaveBeenCalled()
    send.mockReturnValueOnce(false)
    await expect(channel.run('false')).resolves.toMatchObject({
      status: 'failed',
      errorCode: 'INPUT_REJECTED'
    })
    expect(channel.state).toBe('manual')
  })
})
