import { describe, expect, it, vi } from 'vitest'
import type { AiTab } from '../../../shared/ai'
import type { TerminalCommandResult } from '../../services/terminal-commands'
import { ToolRegistry, type ActionContext, type ActionResult } from './registry'
import { terminalTool, type TerminalToolAccess } from './terminal'

interface TerminalTestFixture {
  registry: ToolRegistry
  service: TerminalToolAccess['service']
  tabs: AiTab[]
  uiState: { buffer: 'normal' | 'alternate'; sensitive: boolean; screen: string }
  runResults: TerminalCommandResult[]
  ask: ReturnType<typeof vi.fn>
  ui: ReturnType<typeof vi.fn>
  ctx: ActionContext
  call: (args: Record<string, unknown>) => ActionResult | Promise<ActionResult>
}

function setup(): TerminalTestFixture {
  const tabs: AiTab[] = [
    {
      id: 'tab-1',
      connectionId: 'conn-1',
      sessionId: 'sess-1',
      title: '室内MDIAS冗余A',
      status: 'connected',
      active: true
    }
  ]
  const uiState = {
    buffer: 'normal' as 'normal' | 'alternate',
    sensitive: false,
    screen: 'mdias@mdias-PC:~$ '
  }
  const runResults: TerminalCommandResult[] = []
  const service = {
    describeSession: vi.fn((id: string) =>
      id === 'sess-1' || id === 'sess-new'
        ? {
            connectionId: 'conn-1',
            host: '172.16.108.237',
            port: 22,
            username: 'mdias',
            connected: true,
            shellReady: true
          }
        : undefined
    ),
    disconnect: vi.fn(),
    waitForShell: vi.fn(async () => true),
    canRunVisibleCommand: vi.fn(() => true),
    runVisibleCommand: vi.fn(() => ({
      commandRef: 'cmd-1',
      done: Promise.resolve<TerminalCommandResult>(
        runResults.shift() ?? {
          status: 'ok' as const,
          state: 'completed' as const,
          commandRef: 'cmd-1',
          output: 'Linux mdias-PC 6.12',
          truncated: false
        }
      ),
      interrupt: vi.fn(() => true)
    })),
    sendTerminalKey: vi.fn(() => true),
    sendTerminalText: vi.fn(() => true)
  } satisfies TerminalToolAccess['service']

  const access: TerminalToolAccess = {
    service,
    getConnection: vi.fn(() => ({
      id: 'conn-1',
      name: '室内MDIAS冗余A',
      host: '172.16.108.237',
      port: 22,
      username: 'mdias',
      authType: 'password' as const,
      createdAt: 1
    })),
    login: vi.fn(async () => ({ success: true }))
  }

  const registry = new ToolRegistry({ terminal: terminalTool(access) })
  const ask = vi.fn(async () => [])
  const ui = vi.fn(async (cmd: Record<string, unknown>) => {
    if (cmd.type === 'tabs') return tabs
    if (cmd.type === 'activate') return true
    if (cmd.type === 'attach') return true
    if (cmd.type === 'close') return true
    if (cmd.type === 'terminal' && cmd.action === 'status') {
      return { ok: true, buffer: uiState.buffer, sensitive: uiState.sensitive, active: true }
    }
    if (cmd.type === 'terminal' && cmd.action === 'read') {
      if (uiState.sensitive) return { ok: false, sensitive: true, errorCode: 'TERMINAL_BUSY' }
      return {
        ok: true,
        buffer: uiState.buffer,
        source: cmd.source,
        text: uiState.screen,
        truncated: false
      }
    }
    return { ok: false }
  })

  const ctx: ActionContext = {
    mode: 'full',
    confirmCommands: ['rm', 'sudo', 'mkdir'],
    signal: new AbortController().signal,
    runId: 'run-1',
    operationId: 'op-1',
    prompt: 'test',
    checkpoint: async () => {},
    ask,
    progress: vi.fn(),
    trackTerminal: vi.fn(),
    setInterrupt: vi.fn(),
    ui
  }

  const call = (args: Record<string, unknown>): ActionResult | Promise<ActionResult> => {
    const action = registry.lookup('terminal', args)
    if (!action) throw new Error('invalid args: ' + JSON.stringify(args))
    return action.run(ctx, args)
  }

  return { registry, service, tabs, uiState, runResults, ask, ui, ctx, call }
}

describe('terminal 统一工具', () => {
  it('只读模式仅暴露 list 与 read，隐藏所有写与控制动作', () => {
    const { registry } = setup()
    const readonlyTools = registry.tools('readonly', async () => '')
    expect(readonlyTools).toHaveLength(1)
    expect(readonlyTools[0].parameters.properties).toMatchObject({
      action: { enum: ['list', 'read'] }
    })
    const fullTools = registry.tools('full', async () => '')
    expect(
      (fullTools[0].parameters.properties as Record<string, { enum: string[] }>).action.enum
    ).toEqual(['list', 'read', 'run', 'send', 'open', 'activate', 'close'])
  })

  it('可自动定位活动已连接终端执行普通命令，并在命中受限命令时强制确认', async () => {
    const { call, ask, service } = setup()
    const listed = await call({ action: 'list' })
    expect(listed.status).toBe('ok')
    expect((listed.data as { tabs: unknown[] }).tabs).toHaveLength(1)

    const normal = await call({ action: 'run', command: 'uname -a' })
    expect(normal).toMatchObject({
      status: 'ok',
      data: { tabId: 'tab-1', state: 'completed', output: 'Linux mdias-PC 6.12' }
    })
    expect(ask).not.toHaveBeenCalled()
    expect(service.runVisibleCommand).toHaveBeenCalledWith('sess-1', 'uname -a', expect.any(Object))

    await call({ action: 'run', command: 'sudo docker ps -a' })
    expect(ask).toHaveBeenCalledWith(
      expect.objectContaining({ title: '受限命令确认', detail: 'sudo docker ps -a' }),
      { forceConfirm: true }
    )
  })

  it('运行 htop 进入全屏交互界面时自动抓屏返回，并允许用 send(q) 退出', async () => {
    const { call, runResults, uiState, service } = setup()
    runResults.push({
      status: 'ok',
      state: 'interactive',
      commandRef: 'cmd-htop',
      output: '',
      truncated: false
    })
    uiState.screen = '1  [|||| 12.0%]  Mem[1.9G/3.8G]\nPID USER  COMMAND\n100 root  htop'
    const res = await call({ action: 'run', command: 'htop' })
    expect(res).toMatchObject({
      status: 'ok',
      data: {
        tabId: 'tab-1',
        state: 'interactive',
        buffer: 'alternate',
        screen: expect.stringContaining('Mem[1.9G/3.8G]')
      }
    })

    // 全屏模式下再次调用 run 给出明确引导而不是乱敲命令
    uiState.buffer = 'alternate'
    const blocked = await call({ action: 'run', command: 'ls' })
    expect(blocked).toMatchObject({ status: 'failed', errorCode: 'ALTERNATE_SCREEN' })

    // 但可以读屏，也可以用 send 发 q 退出
    const screen = await call({ action: 'read', source: 'screen' })
    expect(screen).toMatchObject({ status: 'ok', data: { buffer: 'alternate' } })
    const sent = await call({ action: 'send', key: 'q' })
    expect(sent.status).toBe('ok')
    expect(service.sendTerminalKey).toHaveBeenCalledWith('sess-1', 'q', 1)
  })

  it('密码敏感提示期间跳过读屏并拒绝自动发送文本，但允许 Ctrl+C 取消', async () => {
    const { call, uiState, service } = setup()
    uiState.sensitive = true
    const readRes = await call({ action: 'read' })
    expect(readRes).toMatchObject({ status: 'ok', data: { sensitive: true } })

    const sendText = await call({ action: 'send', text: '123456' })
    expect(sendText).toMatchObject({ status: 'failed', errorCode: 'SENSITIVE_PROMPT' })
    expect(service.sendTerminalText).not.toHaveBeenCalled()

    const ctrlC = await call({ action: 'send', key: 'Ctrl+C' })
    expect(ctrlC.status).toBe('ok')
    expect(service.sendTerminalKey).toHaveBeenCalledWith('sess-1', 'Ctrl+C', 1)
  })

  it('关闭已连接终端前强制请求确认', async () => {
    const { call, ask } = setup()
    const res = await call({ action: 'close', tabId: 'tab-1' })
    expect(res.status).toBe('ok')
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ title: '确认关闭终端' }), {
      forceConfirm: true
    })
  })
})
