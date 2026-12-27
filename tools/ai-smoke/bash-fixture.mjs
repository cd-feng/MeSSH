/* eslint-disable @typescript-eslint/explicit-function-return-type -- 隔离 PTY 场景。 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import ts from 'typescript'
import { startSsh } from './ssh.mjs'

const useWsl = process.platform === 'win32' && process.env.MESSH_TEST_WSL === 'Ubuntu'
const useLinux = process.platform === 'linux' && existsSync('/usr/bin/script')
export const ptyMode = useWsl ? 'WSL Ubuntu' : useLinux ? 'Linux' : '模拟终端'

// 只拉取项目本身的 Bash 引导函数。实际启动使用本机生成的模板，不执行请求中的脚本。
const source = new URL('../../src/main/services/terminal-commands.ts', import.meta.url)
const { outputText } = ts.transpileModule(readFileSync(source, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 }
})
const { bashStartup } = await import(
  'data:text/javascript;base64,' + Buffer.from(outputText).toString('base64')
)

export const samples = Object.freeze({
  visible: "printf '%s-%s\\n' 'VISIBLE' 'CHECK'",
  private: "printf '%s-%s\\n' 'PRIVATE' 'OUTPUT'",
  reject: "printf '%s\\n' 'NEVER-RUN'",
  silent: 'true',
  fail: 'false',
  read: 'read -r smoke_value',
  type: 'preview-only'
})
const accepted = [
  ...Object.entries(samples).map(([name, text]) => ({
    name,
    wire: name === 'type' ? text : text + '\r'
  })),
  { name: 'interrupt', wire: '\x03' },
  { name: 'manual', wire: 'X' }
]

function script(cwd, startup) {
  const env = {
    PATH: '/usr/bin:/bin',
    SHELL: '/bin/bash',
    HOME: cwd,
    HISTFILE: '/dev/null',
    INPUTRC: '/dev/null',
    LANG: 'C.UTF-8',
    TERM: 'xterm-256color'
  }
  const args = ['-qfec', startup, '/dev/null']
  if (useWsl) {
    // WSL 在新建的临时目录启动。Linux 侧以这个目录为 HOME，不读用户启动文件。
    return spawn(
      'wsl.exe',
      [
        '-d',
        'Ubuntu',
        '--cd',
        cwd,
        '--exec',
        '/usr/bin/env',
        '-i',
        ...Object.entries(env)
          .filter(([key]) => key !== 'HOME')
          .map(([key, value]) => key + '=' + value),
        '/bin/bash',
        '--noprofile',
        '--norc',
        '-c',
        'export HOME="$PWD"; exec /usr/bin/script -qfec "$1" /dev/null',
        'messh-visible-pty',
        startup
      ],
      { cwd, windowsHide: true }
    )
  }
  return spawn('/usr/bin/script', args, { cwd, env })
}

function localPty(cwd, startup, channel, children, fail) {
  const child = script(cwd, startup)
  const end = Promise.withResolvers()
  children.push(end.promise)
  child.stdout.pipe(channel, { end: false })
  child.stderr.resume()
  child.stdin.on('error', () => {
    if (!channel.destroyed) fail()
  })
  child.on('error', fail)
  child.once('close', () => {
    end.resolve()
    if (!channel.destroyed) channel.close()
  })
  channel.once('close', () => {
    if (child.exitCode !== null || child.signalCode !== null) return
    child.stdin.end('\x03\rexit\r')
    const timer = setTimeout(() => child.kill(), 3500)
    void end.promise.then(() => clearTimeout(timer))
  })
  return (sample) => child.stdin.write(sample.wire)
}

function simulatedPty(id, channel) {
  const mark = (name) => '\x1b]633;M;MeSSH=' + id + ';' + name + '\x07'
  let seq = 1
  channel.write(mark('ready') + '$ ')
  return ({ name, wire }) => {
    if (name === 'type' || name === 'manual') return channel.write(wire)
    if (name !== 'interrupt') channel.write(wire + '\n' + mark('start;' + seq))
    if (name === 'read') return
    if (name === 'visible') channel.write('VISIBLE-CHECK\r\n')
    if (name === 'private') channel.write('PRIVATE-OUTPUT\r\n')
    const code = name === 'interrupt' ? 130 : name === 'fail' ? 1 : 0
    channel.write(mark('end;' + seq++ + ';' + code) + '$ ')
  }
}

/** 只接受列出的固定输入。任意其它字节均关闭测试 Channel，绝不向本机进程转发。 */
export async function startTerminal(root) {
  const logs = []
  const children = []
  const errors = []
  const prepare = (command) => {
    const id = /MeSSH=([a-f0-9-]{36});/.exec(command)?.[1]
    if (!id) return
    let startup
    try {
      startup = bashStartup(id)
    } catch {
      return
    }
    if (command !== startup) return
    return (channel) => {
      const log = []
      logs.push(log)
      const fail = () => {
        errors.push(new Error('终端夹具拒绝未知输入或本机 PTY 启动失败'))
        channel.close()
      }
      const write =
        useLinux || useWsl
          ? localPty(root, startup, channel, children, fail)
          : simulatedPty(id, channel)
      let pending = ''
      channel.on('data', (data) => {
        pending += data.toString('latin1')
        while (pending) {
          const input = accepted.find((item) => pending.startsWith(item.wire))
          if (!input) {
            if (!accepted.some((item) => item.wire.startsWith(pending))) fail()
            return
          }
          pending = pending.slice(input.wire.length)
          log.push(input.name)
          write(input)
        }
      })
    }
  }
  const service = await startSsh(undefined, undefined, prepare)
  return Object.assign(service, {
    logs,
    async shutdown() {
      await service.close()
      await Promise.all(children)
      assert.equal(service.rejectedExecs, 0, '应用发送的启动模板与本机测试模板不匹配')
      assert.equal(service.counts.shell, 0, '不应回退普通 Shell')
      if (errors.length) throw errors[0]
    }
  })
}
