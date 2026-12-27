import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AiTab, AiUiCommand } from '../../../shared/ai'
import type { TerminalCommandResult } from '../../services/terminal-commands'
import { ConversationRefs } from '../references'
import { redactSecrets, shareText } from '../privacy'
import { terminalTools } from './terminal'
import { resolveSelectedLink } from './terminal-extra'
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
    typeTaskText: vi.fn(() => true),
    keyTask: vi.fn(() => true)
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
    ui.mockImplementation(async (command) => (command.type === 'tabs' ? [current] : view))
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
    const group = ['run', 'type', 'interrupt', 'key', 'paste'].includes(action)
      ? 'terminal_input'
      : 'terminal_view'
    const args = { action, ...(action === 'retry' ? {} : { terminalRef }), ...params }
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

  it('完整工具描述合并动作参数，拒绝非法按键、重复回车及跨动作参数', async () => {
    const descriptions = tools.tools('confirm', vi.fn())
    expect(descriptions.map((t) => t.name)).toEqual(['terminal_view', 'terminal_input'])
    expect(Object.keys(tools.groups.terminal_view.actions)).toHaveLength(9)
    expect(Object.keys(tools.groups.terminal_input.actions)).toHaveLength(5)
    for (const args of [
      { action: 'key', key: '\r' },
      { action: 'key', key: 'ArrowUp', count: 11 },
      { action: 'key', key: 'Tab', text: 'hidden' },
      { action: 'paste', source: 'local_clipboard', text: 'hidden' }
    ])
      expect(tools.lookup('terminal_input', { ...args, terminalRef })).toBeUndefined()
    expect((await invoke('key', { key: 'Enter' })).status).toBe('denied')
    expect((await invoke('key', { key: 'Tab', count: 2 })).status).toBe('failed')
    expect(service.keyTask).not.toHaveBeenCalled()
    expect(ask).not.toHaveBeenCalled()
  })

  it('仅一批有限方向键经过审批并复核，审批期间发生交互后停止', async () => {
    expect((await invoke('key', { key: 'ArrowUp', count: 3 })).status).toBe('ok')
    expect(ask.mock.calls[0][0].detail).toBe('ArrowUp × 3')
    expect(service.keyTask).toHaveBeenCalledExactlyOnceWith(current.sessionId, 'ArrowUp', 3)
    ask.mockImplementationOnce(async () => {
      view.sensitive = true
      return []
    })
    expect((await invoke('key', { key: 'Escape' })).status).toBe('failed')
    expect(service.keyTask).toHaveBeenCalledOnce()
  })

  it('滚动不读取文字，清屏须本机确认并复核原连接，重试只允许当前活动标签', async () => {
    expect((await invoke('scroll', { to: 'line', value: 0 })).errorCode).toBe('INVALID_ARGUMENT')
    expect((await invoke('scroll', { to: 'bottom', value: 3 })).errorCode).toBe('INVALID_ARGUMENT')
    const scrolled = await invoke('scroll', { to: 'relative', value: -3 })
    expect(scrolled.status).toBe('ok')
    expect(JSON.stringify(scrolled)).not.toContain(view.text)
    const tabRef = ctx.refs.bind('tab', current.id)
    expect((await invoke('retry', { component: 'renderer', tabRef })).status).toBe('ok')
    expect((await invoke('retry', { component: 'gpu', tabRef: 'bad' })).status).toBe('denied')
    expect(ask).not.toHaveBeenCalled()
    ask.mockImplementationOnce(async () => {
      ctx.refs.revoke('terminal', current.sessionId)
      return []
    })
    expect((await invoke('clear')).status).toBe('denied')
    expect(ui.mock.calls.some(([c]) => c.type === 'terminal' && c.action === 'clear')).toBe(false)
  })

  it('选区、复制、网址与粘贴只返回操作结果，禁止不同用途的引用互用', async () => {
    const url = 'https://portal.example/test'
    const response = {
      ...view,
      hasSelection: true,
      selectionId: 'view-local-id',
      url,
      hasLink: true,
      pasteId: 'local-paste'
    }
    ui.mockImplementation(async (c) => (c.type === 'tabs' ? [current] : response))
    const selected = await invoke('select', { mode: 'range', range: { start: 1, end: 2 } })
    const { selectionRef, textRef, linkRef } = selected.data as Args
    expect(selectionRef).toBeTruthy()
    expect(textRef).not.toEqual(selectionRef)
    expect(linkRef).toBeTruthy()
    expect((await invoke('copy', { selectionRef: linkRef })).status).toBe('failed')
    const copied = await invoke('copy', { selectionRef })
    expect(copied.status).toBe('ok')
    expect(ui).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'copy', selectionId: 'view-local-id' }),
      'main',
      125_000
    )
    const link = await resolveSelectedLink(ctx, linkRef)
    expect(link?.url).toBe(url)
    expect(await link?.current()).toBe(true)
    response.url = 'https://other.example'
    expect(await link?.current()).toBe(false)
    response.url = 'file:///private'
    expect(await resolveSelectedLink(ctx, linkRef)).toBeUndefined()
    const pasted = await invoke('paste', { source: 'approved_text', textRef })
    expect(pasted.status).toBe('ok')
    expect(shell.takeOver).toHaveBeenCalledOnce()
    expect(ui).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'paste', pasteId: 'local-paste' })
    )
    for (const item of [selected, copied, pasted]) {
      const encoded = JSON.stringify(item)
      for (const raw of [url, 'view-local-id', 'local-paste', view.text])
        expect(encoded).not.toContain(raw)
    }
    ctx.tabSessionId = 'reconnected'
    expect(await resolveSelectedLink(ctx, linkRef)).toBeUndefined()
  })

  it('剪贴板预览先征得许可，确认期间切换标签不得粘贴', async () => {
    expect((await invoke('paste', { source: 'approved_text' })).errorCode).toBe('INVALID_ARGUMENT')
    ui.mockImplementation(async (c) => {
      if (c.type === 'tabs') return [current]
      if (c.type === 'terminal' && c.action === 'prepare_paste') {
        expect(ask).toHaveBeenCalledOnce()
        view.active = false
        return { ok: true, pasteId: 'temp' }
      }
      return view
    })
    expect((await invoke('paste', { source: 'local_clipboard' })).status).toBe('failed')
    expect(shell.takeOver).not.toHaveBeenCalled()
    expect(ui.mock.calls.some(([c]) => c.type === 'terminal' && c.action === 'paste')).toBe(false)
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
