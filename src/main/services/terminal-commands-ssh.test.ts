import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Terminal } from '@xterm/xterm'
import { Client, Server, utils, type ClientChannel } from 'ssh2'
import { expect, it, vi } from 'vitest'
import { createTerminalWriteQueue } from '../../renderer/src/components/Terminal/terminal-write-queue'
import { TerminalCommands } from './terminal-commands'
import { TerminalInputFlow } from './terminal-input-flow'
import { TerminalOutputPump } from './terminal-output-pump'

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
    const pair = utils.generateKeyPairSync('ed25519')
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
    let input: TerminalInputFlow | undefined
    let pump: TerminalOutputPump | undefined
    let shell: ChildProcessWithoutNullStreams | undefined
    let launched = 0
    let received = 0
    const commands = new TerminalCommands((data) => {
      if (!input) return false
      input.send(data)
      return true
    })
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
          if (!pty || command !== commands.startupCommand || launched > 0) return reject()
          launched++
          const channel = allow()
          const child = bash(commands.startupCommand, dir)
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
      })
    })
    const client = new Client()
    const term = new Terminal({ cols: 160, rows: 32, logLevel: 'off' })
    const queue = createTerminalWriteQueue(
      (data, done) => term.write(data, done),
      (_owner, generation, seq) => pump?.acknowledge(generation, seq)
    )
    queue.bindSession('fixture')
    try {
      server.listen(0, host)
      await once(server, 'listening')
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('本地 SSH 监听失败')
      client.connect({
        host,
        port: address.port,
        username: 'tester',
        password,
        hostVerifier: (key: Buffer) => key.equals(Buffer.from(pair.public.split(' ')[1], 'base64'))
      })
      await once(client, 'ready')
      const stream = await new Promise<ClientChannel>((resolve, reject) =>
        client.exec(
          commands.startupCommand,
          { pty: { term: 'xterm-256color', cols: 160, rows: 32 } },
          (error, channel) => (error ? reject(error) : resolve(channel))
        )
      )
      const report = vi.fn()
      input = new TerminalInputFlow(stream, report)
      pump = new TerminalOutputPump(
        stream,
        (frame) => {
          commands.observe(frame.data)
          queue.writeFrame('fixture', frame)
        },
        report,
        () => commands.dispose()
      )
      stream.once('close', () => pump?.finish())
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
    } finally {
      commands.dispose()
      queue.dispose()
      input?.dispose()
      pump?.dispose()
      term.dispose()
      client.end()
      if (shell && shell.exitCode === null) shell.kill()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  },
  20_000
)
