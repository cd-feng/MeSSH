import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AiTab, AiUiCommand } from '../../../shared/ai'
import type { TerminalCommandResult } from '../../services/terminal-commands'
import { ConversationRefs } from '../references'
import { redactSecrets, shareText } from '../privacy'
import { terminalTools } from './terminal'
import { ToolRegistry, type ActionContext, type ActionResult, type Args } from './registry'
import type { TerminalAccess, Shell } from './terminal-target'

describe('终端数据范围与控制权', () => {
  const current: AiTab = {
    id: 'tab',
    sessionId: 'test-session',
    connectionId: 'test-config',
    active: true,
    status: 'connected',
    title: '回环'
  }
  const result: TerminalCommandResult = {
    status: 'ok',
    exitCode: 0,
    output: 'hello\nAPI_KEY=do-not-share',
    commandRef: 'original',
    truncated: false
  }
  const run = vi.fn<Shell['run']>()
  const shell: Shell = {
    state: 'ready',
    run,
    commandRef: 'original',
    interrupt: vi.fn(() => true),
    takeOver: vi.fn(),
    waitReady: async () => true
  }
  const service: TerminalAccess = {
    describeSession: vi.fn(() => ({
      host: '127.0.0.1',
      port: 2222,
      username: 'tester',
      connectionId: current.connectionId,
      connected: true,
      shellReady: true
    })),
    commandsFor: vi.fn(() => shell),
    typeTaskText: vi.fn(() => true)
  }
  const view = {
    ok: true,
    active: true,
    buffer: 'normal',
    sensitive: false,
    text: '经用户确认的片段',
    count: 2,
    matched: true
  }
  const ask = vi.fn<ActionContext['ask']>()
  const ui = vi.fn(
    async (command: AiUiCommand): Promise<unknown> => (command.type === 'tabs' ? [current] : view)
  )
  const tools = new ToolRegistry(terminalTools(service))
  let ctx: ActionContext
  let terminalRef: string
  let clean: Array<() => void>
  beforeEach(() => {
    vi.clearAllMocks()
    ask.mockResolvedValue([])
    run.mockResolvedValue(result)
    view.active = true
    view.sensitive = false
    view.text = '经用户确认的片段'
    clean = []
    ctx = {
      mode: 'confirm',
      signal: new AbortController().signal,
      runId: 'run1',
      operationId: 'step',
      prompt: '操作当前终端',
      tabId: current.id,
      tabSessionId: current.sessionId,
      refs: new ConversationRefs(),
      authorize: vi.fn(),
      isAuthorized: () => false,
      onFinish: (fn) => clean.push(fn),
      ask,
      ui,
      progress: vi.fn(),
      checkpoint: async () => {}
    }
    terminalRef = ctx.refs.bind('terminal', current.sessionId)
  })
  async function invoke(action: string, params: Args = {}): Promise<ActionResult> {
    const group = ['run', 'type', 'interrupt'].includes(action) ? 'terminal_input' : 'terminal_view'
    const args = { action, terminalRef, ...params }
    const spec = tools.lookup(group, args)
    if (!spec) throw Error('无效的测试用例')
    return spec.run(ctx, args)
  }
  it('预览与只读意图不提供任何终端写入工具', () => {
    for (const [mode, readOnly] of [
      ['preview', false],
      ['confirm', true],
      ['auto', true]
    ] as const) {
      const names = tools.tools(mode, vi.fn(), readOnly).map((t) => t.name)
      expect(names).toEqual(['terminal_view'])
    }
  })
  it.each(['tabId', 'tabSessionId', 'connectionId'] as const)('锁定原始 %s', async (field) => {
    ctx[field] = 'other'
    expect(await invoke('run', { command: 'true' })).toMatchObject({
      status: 'denied',
      errorCode: 'BINDING_EXPIRED'
    })
    expect(ask).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
  })
  it('查询状态限定字段，正文与地址绝不混入', async () => {
    const status = await invoke('status', { include: ['canInput', 'encoding', 'protocol'] })
    expect(status.data).toEqual({ canInput: true, encoding: 'UTF-8', protocol: 'SSH2' })
    expect(JSON.stringify(status.data)).not.toContain('tester')
    expect(await invoke('status', { include: ['text'] })).toMatchObject({ status: 'failed' })
  })
  it('确认后屏幕内容变化只返回审批时的快照', async () => {
    const before = view.text
    ask.mockImplementationOnce(async () => {
      view.text = '另一条新日志'
      return []
    })
    const value = await invoke('read', { source: 'tail', lines: 50 })
    expect(value.data).toMatchObject({ text: before })
    expect(ask.mock.calls[0][0].detail).toBe(before)
    expect(ui.mock.calls.filter(([c]) => c.type === 'terminal')).toHaveLength(1)
  })
  it('只授权检索和等待提示词时不回传正文', async () => {
    for (const task of [
      invoke('search', { query: 'hello' }),
      invoke('wait', { until: 'text', text: 'hello' })
    ]) {
      const response = await task
      expect(response.status).toBe('ok')
      expect(JSON.stringify(response)).not.toContain(view.text)
    }
  })
  it('密码提示、隐藏的控制符和多行命令均不会执行', async () => {
    view.sensitive = true
    expect((await invoke('read', { source: 'screen' })).status).toBe('failed')
    expect((await invoke('run', { command: 'true' })).status).toBe('failed')
    view.sensitive = false
    for (const command of ['true\nfalse', '\x1b[3~', 'x\u202e', 'token=not-public', '  '])
      expect((await invoke('run', { command })).status).toBe('failed')
    expect(ask).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
  })
  it('确认期间切换标签或目标失效均拒绝写入', async () => {
    ask.mockImplementationOnce(async () => {
      view.active = false
      return []
    })
    expect((await invoke('run', { command: 'true' })).status).toBe('failed')
    view.active = true
    ask.mockImplementationOnce(async () => {
      ctx.refs.revoke('terminal', current.sessionId)
      return []
    })
    expect((await invoke('type', { text: 'hello' })).status).toBe('failed')
    expect(service.typeTaskText).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
  })
  it('输入命令默认只返回结果，显式分享后也会在本地脱敏', async () => {
    const first = await invoke('run', { command: 'true' })
    expect(first.data).toMatchObject({ exitCode: 0 })
    expect(first.data).not.toHaveProperty('output')
    ask.mockResolvedValueOnce(['share'])
    const shared = await invoke('run', { command: 'true' })
    expect(shared.data).toMatchObject({ output: 'hello\nAPI_KEY=[已隐藏]' })
    expect(JSON.stringify(shared)).not.toContain('do-not-share')
    expect(run).toHaveBeenCalledTimes(2)
  })
  it('wait 和 interrupt 绑定原命令，结束清理后不能重用引用', async () => {
    const delayed = Promise.withResolvers<TerminalCommandResult>()
    run.mockReturnValueOnce(delayed.promise)
    const started = await invoke('run', { command: 'true', wait: false })
    const { commandRef } = started.data as Args
    expect((await invoke('interrupt', { commandRef: 'unknown' })).status).toBe('denied')
    expect((await invoke('interrupt', { commandRef })).status).toBe('ok')
    expect(shell.interrupt).toHaveBeenCalledWith(result.commandRef)
    delayed.resolve(result)
    expect((await invoke('wait', { until: 'command_end', commandRef })).exitCode).toBe(0)
    clean.forEach((fn) => fn())
    expect((await invoke('wait', { until: 'command_end', commandRef })).status).toBe('denied')
    expect(run).toHaveBeenCalledOnce()
  })
  it('已发出但超时只报告未知，禁止自动恢复或回传内容', async () => {
    ask.mockResolvedValueOnce(['share'])
    run.mockResolvedValueOnce({
      ...result,
      status: 'unknown',
      exitCode: undefined,
      errorCode: 'TIMEOUT'
    })
    const response = await invoke('run', { command: 'true' })
    expect(response.status).toBe('unknown')
    expect(response.data).not.toHaveProperty('output')
    expect(run).toHaveBeenCalledOnce()
  })
})

describe('出站文字过滤', () => {
  it.each([
    'Authorization: Bearer sample-secret',
    'api_key=sample-secret',
    'password: sample-secret',
    'https://tester:sample-secret@example.invalid',
    '-----BEGIN OPENSSH PRIVATE KEY-----\nsample-secret'
  ])('过滤 %s', (text) => {
    expect(redactSecrets(text)).not.toContain('sample-secret')
  })
  it('移除 ANSI 及双向控制符，按 UTF-8 完整码点裁剪', () => {
    expect(shareText('\x1b[32m中文\u202e\x1b[0m', 5)).toEqual({ text: '中', truncated: true })
  })
})
