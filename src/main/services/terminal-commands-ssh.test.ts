import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Terminal } from '@xterm/xterm'
import type { BrowserWindow } from 'electron'
import { Server } from 'ssh2'
import { generateVerifiedPair } from './public-key'
import { expect, it, vi } from 'vitest'
import { createTerminalWriteQueue } from '../../renderer/src/components/Terminal/terminal-write-queue'
import { writeKnownHosts } from './known-hosts'
import { SSHService } from './ssh.service'
import { bashStartup } from './terminal-commands'
import type { TerminalOutputFrame } from '../../shared/terminal'

const windows = process.platform === 'win32'
const useWsl = windows && process.env.MESSH_TEST_WSL === 'Ubuntu'
const gitHome = join(process.env.ProgramFiles || 'C:\\Program Files', 'Git')
const binary = windows ? join(gitHome, 'bin', 'bash.exe') : '/bin/bash'
const realPty = useWsl || (process.platform === 'linux' && existsSync('/usr/bin/script'))

/** Linux 使用真实 PTY，Windows 可通过 MESSH_TEST_WSL=Ubuntu 运行同样的测试。
 * Git Bash 默认通过管道运行交互模式，仍由 ssh2 申请 PTY 并复用实际终端收发代码。
 */
function bash(startup: string, cwd: string): ChildProcessWithoutNullStreams {
  const env = {
    PATH: '/usr/bin:/bin',
    SHELL: '/bin/bash',
    HOME: useWsl ? '/nonexistent' : cwd,
    HISTFILE: '/dev/null',
    INPUTRC: '/dev/null',
    LANG: 'C.UTF-8',
    TERM: 'xterm-256color'
  }
  const script = ['-qfec', startup, '/dev/null']
  if (useWsl) {
    return spawn(
      'wsl.exe',
      [
        '-d',
        'Ubuntu',
        '--cd',
        '/tmp',
        '--exec',
        '/usr/bin/env',
        '-i',
        ...Object.entries(env).map(([key, value]) => key + '=' + value),
        '/usr/bin/script',
        ...script
      ],
      { cwd, windowsHide: true }
    )
  }
  if (realPty) return spawn('/usr/bin/script', script, { cwd, env })
  const options = windows
    ? {
        ...env,
        SystemRoot: process.env.SystemRoot,
        PATH: [join(gitHome, 'usr', 'bin'), join(gitHome, 'bin')].join(';')
      }
    : env
  return spawn(binary, ['--noprofile', '--norc', '-c', startup + ' 2>&1'], {
    cwd,
    env: options,
    windowsHide: true
  })
}

it.runIf(realPty || (process.platform !== 'darwin' && existsSync(binary)))(
  '回环 SSH 只启动一次可见交互 Bash，验证实时输入、命令退出码和 xterm 输出',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'messh-visible-bash-'))
    const host = '127.0.0.1'
    const pair = generateVerifiedPair('ED25519')
    const password = randomUUID()
    const cases = [
      [`printf '%s' '你好!$'`, 0, '你好!$'],
      ['true', 0, ''],
      ['false', 1, ''],
      ['(exit 7)', 7, ''],
      [`printf 'sample-error' >&2`, 0, 'sample-error'],
      ['sample_value=preserved', 0, ''],
      [`printf '%s' "$sample_value"`, 0, 'preserved']
    ] as const
    const blocked = 'read -r sample_response'
    const allowed = [
      ...cases.map(([line]) => line + '\r'),
      ...(realPty ? [blocked + '\r', '\x03'] : []),
      'exit\r'
    ]
    let shell: ChildProcessWithoutNullStreams | undefined
    let launched = 0
    let received = 0
    const hosts = join(dir, 'known_hosts')
    const service = new SSHService(hosts)
    const id = 'fixture'
    const manual: string[] = []
    const server = new Server({ hostKeys: [pair.private] }, (connection) => {
      connection.on('error', () => connection.end())
      connection.on('authentication', (ctx) => {
        if (ctx.method === 'password' && ctx.password === password) ctx.accept()
        else ctx.reject(['password'])
      })
      connection.on('session', (accept) => {
        const session = accept()
        let pty = false
        session.on('pty', (allow) => {
          pty = true
          allow()
        })
        session.on('exec', (allow, reject, { command }) => {
          const token = /MeSSH=([a-f\d-]+);/.exec(command)?.[1]
          if (!pty || launched > 0 || !token || command !== bashStartup(token)) return reject()
          launched++
          const channel = allow()
          const child = bash(bashStartup(token), dir)
          shell = child
          child.stdout.pipe(channel, { end: false })
          child.stderr.resume()
          child.on('close', () => channel.end())
          channel.on('error', () => connection.end())
          // 只接受本次固定测试序列，永远不执行来自网络的任意内容。
          channel.on('data', (data: Buffer) => {
            const line = allowed[received++]
            if (!line || !data.equals(Buffer.from(line))) return channel.close()
            child.stdin.write(realPty ? line : line.replace('\r', '\n'))
          })
        })
        session.on('shell', (allow) => {
          const channel = allow()
          channel.on('error', () => connection.end())
          channel.on('data', (chunk: Buffer) => manual.push(chunk.toString()))
        })
      })
    })
    const term = new Terminal({ cols: 160, rows: 32, logLevel: 'off' })
    const queue = createTerminalWriteQueue(
      (data, done) => term.write(data, done),
      (owner, generation, seq) => service.ackOutput(owner, generation, seq)
    )
    queue.bindSession(id)
    const report = vi.fn()
    service.setMainWindow({
      isDestroyed: () => false,
      webContents: {
        send: (channel: string, data: TerminalOutputFrame) => {
          if (channel === 'ssh:data:' + id) queue.writeFrame(id, data)
          else if (channel !== 'ssh:closed:' + id) report(channel)
        }
      }
    } as unknown as BrowserWindow)
    try {
      server.listen(0, host)
      await once(server, 'listening')
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('本地 SSH 监听失败')
      await writeKnownHosts(
        hosts,
        `[${host}]:${address.port} ssh-ed25519 ${pair.public.split(' ')[1]}\n`
      )
      await expect(
        service.connect({
          sessionId: id,
          host,
          port: address.port,
          username: 'tester',
          authType: 'password',
          password
        })
      ).resolves.toEqual({ success: true })
      expect(service.prepareTaskShell(id)).toBe(true)
      const shellReady = service.waitForShell(id)
      await expect(service.openShell(id, 160, 32)).resolves.toEqual({ success: true })
      await expect(shellReady).resolves.toBe(true)
      const commands = service.commandsFor(id)!
      expect(await commands.waitReady({ timeoutMs: 10_000 })).toBe(true)
      for (const [line, exitCode, output] of cases) {
        await expect(commands.run(line, { timeoutMs: 3000 })).resolves.toMatchObject({
          exitCode,
          output
        })
      }
      await vi.waitFor(() => {
        const lines = Array.from({ length: term.buffer.active.length }, (_, index) =>
          term.buffer.active.getLine(index)?.translateToString(true)
        ).join('\n')
        expect(lines).toContain(cases[0][0])
        expect(lines).toContain('sample-error')
        expect(lines).not.toContain('MeSSH=')
      })
      if (realPty) {
        const read = commands.run(blocked, { timeoutMs: 3000 })
        await vi.waitFor(() => expect(commands.state).toBe('running'))
        expect(commands.interrupt(commands.commandRef!)).toBe(true)
        await expect(read).resolves.toMatchObject({ status: 'cancelled', exitCode: 130 })
      }
      await expect(commands.run('exit', { timeoutMs: 3000 })).resolves.toMatchObject({
        status: 'unknown',
        errorCode: 'CONNECTION_CLOSED'
      })
      expect(launched).toBe(1)
      expect(received).toBe(allowed.length)
      expect(report).not.toHaveBeenCalled()

      // 该服务只允许一次 exec，第二次会走真实的 ssh2 拒绝回调，回退通道只接受人工输入。
      const fallback = 'manual-only'
      await expect(
        service.connect({
          sessionId: fallback,
          host,
          port: address.port,
          username: 'tester',
          authType: 'password',
          password
        })
      ).resolves.toEqual({ success: true })
      expect(service.prepareTaskShell(fallback)).toBe(true)
      await expect(service.openShell(fallback, 160, 32)).resolves.toEqual({ success: true })
      expect(service.commandsFor(fallback)).toBeUndefined()
      expect(service.typeTaskText(fallback, 'ignored')).toBe(false)
      service.sendData(fallback, 'manual')
      await vi.waitFor(() => expect(manual).toEqual(['manual']))
      expect(launched).toBe(1)
    } finally {
      queue.dispose()
      term.dispose()
      service.disconnectAll()
      if (shell && shell.exitCode === null) shell.kill()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  },
  20_000
)
