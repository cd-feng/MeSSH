import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isSensitivePrompt } from '../../shared/terminal-replies'
import {
  cleanCommandOutput,
  isTerminalCommand,
  looksLikeShellPrompt,
  resolveTerminalKey,
  VisibleTerminalRunner
} from './terminal-commands'

describe('VisibleTerminalRunner 与终端命令工具', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('校验单行命令文本并解析受控按键序列', () => {
    expect(isTerminalCommand('docker ps -a')).toBe(true)
    expect(isTerminalCommand('htop')).toBe(true)
    expect(isTerminalCommand('')).toBe(false)
    expect(isTerminalCommand('a\nb')).toBe(false)
    expect(isTerminalCommand('a\rb')).toBe(false)
    expect(isTerminalCommand('\x1b[A')).toBe(false)
    expect(isTerminalCommand('bad\u202etext')).toBe(false)

    expect(resolveTerminalKey('Ctrl+C')).toBe('\x03')
    expect(resolveTerminalKey('q')).toBe('q')
    expect(resolveTerminalKey('ArrowUp', 3)).toBe('\x1b[A\x1b[A\x1b[A')
    expect(resolveTerminalKey('ArrowUp', 11)).toBeUndefined()
    expect(resolveTerminalKey('NonExistent')).toBeUndefined()
  })

  it('识别常见 Shell/REPL 提示符并清理命令回显与尾提示符', () => {
    expect(looksLikeShellPrompt('mdias@mdias-PC:~$ ')).toBe(true)
    expect(looksLikeShellPrompt('root@mdias-PC:~# ')).toBe(true)
    expect(looksLikeShellPrompt('[root@node01 /var]# ')).toBe(true)
    expect(looksLikeShellPrompt('~ ❯ ')).toBe(true)
    expect(looksLikeShellPrompt('>>> ')).toBe(true)
    expect(looksLikeShellPrompt('normal output line')).toBe(false)

    expect(
      cleanCommandOutput(
        'uname -a\r\n\x1b[32mLinux mdias 6.12\x1b[0m\r\n\x1b]0;mdias@mdias-PC: ~\x07\x1b[01;32mmdias@mdias-PC\x1b[00m:\x1b[01;34m~\x1b[00m$ \x1b[?2004h',
        'uname -a'
      )
    ).toBe('Linux mdias 6.12')
  })

  it('普通命令直接发送干净命令文本，检测到提示符静默后返回清理后的输出', async () => {
    const sent: string[] = []
    const runner = new VisibleTerminalRunner(
      'docker ps -a',
      (text) => {
        sent.push(text)
        return true
      },
      { settleMs: 300 },
      isSensitivePrompt
    )
    expect(sent).toEqual(['docker ps -a\r'])
    runner.observe('docker ps -a\r\nCONTAINER ID   IMAGE\r\n123456   nginx\r\n')
    await vi.advanceTimersByTimeAsync(500)
    // 未见提示符前不会提前结束
    expect(runner.active).toBe(true)

    runner.observe('root@mdias-PC:~# ')
    await vi.advanceTimersByTimeAsync(350)
    await expect(runner.done).resolves.toMatchObject({
      status: 'ok',
      state: 'completed',
      output: 'CONTAINER ID   IMAGE\n123456   nginx'
    })
  })

  it('命令行自身包含 $ 时不会在回显阶段误判完成', async () => {
    const runner = new VisibleTerminalRunner('echo $HOME', () => true, { settleMs: 200 })
    runner.observe('echo $HOME')
    await vi.advanceTimersByTimeAsync(500)
    expect(runner.active).toBe(true)
    runner.observe('\r\n/home/mdias\r\nmdias@mdias-PC:~$ ')
    await vi.advanceTimersByTimeAsync(250)
    await expect(runner.done).resolves.toMatchObject({
      status: 'ok',
      state: 'completed',
      output: '/home/mdias'
    })
  })

  it('进入全屏备用屏幕（如 htop/vim）短暂停稳后返回 interactive 状态', async () => {
    const runner = new VisibleTerminalRunner(
      'htop',
      () => true,
      { interactiveSettleMs: 300 },
      isSensitivePrompt
    )
    runner.observe('htop\r\n\x1b[?1049h\x1b[HCPU 10%')
    await vi.advanceTimersByTimeAsync(350)
    await expect(runner.done).resolves.toMatchObject({
      status: 'ok',
      state: 'interactive',
      output: ''
    })
  })

  it('遇到密码提示立即返回 waiting_input 交由用户输入', async () => {
    const runner = new VisibleTerminalRunner('sudo ls', () => true, {}, isSensitivePrompt)
    runner.observe('sudo ls\r\n[sudo] password for mdias: ')
    await expect(runner.done).resolves.toMatchObject({
      status: 'ok',
      state: 'waiting_input'
    })
  })

  it('长运行命令超时后返回 running 状态与已采集输出，支持 Ctrl+C 中断与人工接管', async () => {
    const sent: string[] = []
    const running = new VisibleTerminalRunner(
      'tail -f /var/log/syslog',
      (t) => {
        sent.push(t)
        return true
      },
      { timeoutMs: 2000 }
    )
    running.observe('tail -f /var/log/syslog\r\nline 1\r\nline 2\r\n')
    await vi.advanceTimersByTimeAsync(2050)
    await expect(running.done).resolves.toMatchObject({
      status: 'ok',
      state: 'running',
      output: 'line 1\nline 2'
    })

    const interrupted = new VisibleTerminalRunner(
      'ping 127.0.0.1',
      (t) => {
        sent.push(t)
        return true
      },
      { settleMs: 100 }
    )
    expect(interrupted.interrupt()).toBe(true)
    expect(sent.at(-1)).toBe('\x03')
    interrupted.observe('ping 127.0.0.1\r\n^C\r\nmdias@mdias-PC:~$ ')
    await vi.advanceTimersByTimeAsync(150)
    await expect(interrupted.done).resolves.toMatchObject({
      status: 'ok',
      state: 'interrupted'
    })

    const taken = new VisibleTerminalRunner('sleep 5', () => true)
    taken.takeOver()
    await expect(taken.done).resolves.toMatchObject({
      status: 'ok',
      state: 'taken_over'
    })
  })
})
