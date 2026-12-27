import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AiTab } from '../../../shared/ai'
import type { ConnectionSummary } from '../../../shared/store'
import { ConversationRefs } from '../references'
import { ToolRegistry, type ActionContext } from './registry'
import { connectionBinding, tabTools, type TabsAccess } from './tabs'

const session: ConnectionSummary = {
  id: 's',
  host: '127.0.0.1',
  port: 2201,
  name: 'db-1',
  username: 'tester',
  authType: 'password',
  createdAt: 10
}
const tab: AiTab = {
  id: 't',
  sessionId: 'l',
  connectionId: 's',
  title: 'db-1',
  status: 'connected',
  active: true
}

describe('会话引用、登录和标签操作', () => {
  const service = {
    describeSession: vi.fn(() => ({
      ...session,
      connectionId: session.id,
      connected: true,
      shellReady: true
    })),
    waitForShell: vi.fn(async () => true),
    disconnect: vi.fn()
  }
  const target = { ...session }
  const login = vi.fn<TabsAccess['login']>(async () => ({ success: true }))
  const access = {
    service,
    login,
    get: (id: string) => (id === target.id ? target : undefined),
    all: () => [target]
  }
  const tools = tabTools(access)
  const registry = new ToolRegistry({ tabs: tools.tabs })
  const ctx: ActionContext = {
    mode: 'confirm',
    signal: new AbortController().signal,
    runId: 'case',
    operationId: 'step',
    prompt: '',
    refs: new ConversationRefs(),
    authorize: vi.fn(),
    isAuthorized: () => false,
    onFinish: vi.fn(),
    checkpoint: async () => {},
    progress: vi.fn(),
    ask: vi.fn(async () => []),
    ui: vi.fn(async (cmd) => (cmd.type === 'tabs' ? [tab] : true))
  }
  beforeEach(() => {
    vi.clearAllMocks()
    Object.assign(target, session)
    ctx.refs = new ConversationRefs((kind, id) =>
      kind === 'session' ? connectionBinding(access.get(id)) : undefined
    )
    ctx.prompt = '请登录 db-1'
  })
  it('控制引用的对话、种类、目标版本和历史提示', () => {
    const ref = ctx.refs.bind('session', 's')
    const other = new ConversationRefs()
    expect(other.resolve('session', ref)).toBeUndefined()
    expect(ctx.refs.resolve('session', session.id)).toBeUndefined()
    expect(ctx.refs.resolve('key', ref)).toBeUndefined()
    expect(ctx.refs.bind('session', 's')).toBe(ref)
    const refs = ctx.refs as ConversationRefs
    refs.remember({ sessionRef: ref, output: '不可外发', name: '私有' })
    expect(refs.hints()).toContain(ref)
    expect(refs.hints()).not.toMatch(/不可外发|私有/)
    target.username = 'other'
    expect(ctx.refs.resolve('session', ref)).toBeUndefined()
    expect(refs.hints()).toBe('')
    expect(ctx.refs.bind('session', 's')).not.toBe(ref)
  })
  it('拒绝模型自填的授权及跨操作参数', () => {
    for (const args of [
      { action: 'open', sessionRef: 'fake', approved: true },
      { action: 'list', tabRef: 'fake' },
      { action: 'open' },
      { action: 'move', position: 'center' },
      { action: 'close', tabRefs: ['one', 'one'] }
    ])
      expect(registry.lookup('tabs', args)).toBeUndefined()
  })
  it('只有正在工作的实例能被列为终端，不向模型披露登录字段或底层 ID', async () => {
    const result = await tools.tabs.actions.list.run(ctx, {})
    expect(result.data).toMatchObject({
      tabs: [
        {
          tabRef: expect.any(String),
          terminalRef: expect.any(String),
          sessionRef: expect.any(String)
        }
      ]
    })
    expect(JSON.stringify(result.data)).not.toMatch(/127\.0\.0\.1|tester|sessionId|connectionId/)
  })
  it('目标在确认期间变化，拒绝连接', async () => {
    ctx.prompt = '连接 db-10'
    vi.mocked(ctx.ask).mockImplementationOnce(async () => {
      target.port = 2202
      return []
    })
    const result = await tools.tabs.actions.open.run(ctx, {
      sessionRef: ctx.refs.bind('session', 's')
    })
    expect(result.status).toBe('failed')
    expect(login).not.toHaveBeenCalled()
  })
  it.each(['只保存 db-1，不连接。', '不要登录 db-1。', 'Save db-1 without connecting.'])(
    '明确拒绝登录时不发起连接 %s',
    async (prompt) => {
      ctx.prompt = prompt
      const sessionRef = ctx.refs.bind('session', 's')
      await tools.tabs.actions.open.run(ctx, { sessionRef })
      expect(login).not.toHaveBeenCalled()
      expect(ctx.ask).not.toHaveBeenCalled()
    }
  )
  it('只有明确指定名称的唯一目标才自动登录', async () => {
    const call = tools.tabs.actions.open.run
    login.mockResolvedValue({ success: false, cancelled: true })
    const sessionRef = ctx.refs.bind('session', 's')
    expect((await call(ctx, { sessionRef })).status).toBe('cancelled')
    expect(ctx.ask).not.toHaveBeenCalled()
    ctx.prompt = '请登录 db-10'
    await call(ctx, { sessionRef })
    expect(ctx.ask).toHaveBeenCalledOnce()
  })
  it('终端挂载失败只释放本任务的未交付连接', async () => {
    login.mockResolvedValue({ success: true })
    vi.mocked(ctx.ui).mockResolvedValueOnce(false)
    const sessionRef = ctx.refs.bind('session', 's')
    const result = await tools.tabs.actions.open.run(ctx, { sessionRef })
    expect(result.status).toBe('failed')
    expect(service.disconnect).toHaveBeenCalledWith(login.mock.calls[0][1])
    expect(service.waitForShell).not.toHaveBeenCalled()
  })
  it('活动标签不接受重复重连', async () => {
    const result = await tools.tabs.actions.reconnect.run(ctx, {
      tabRef: ctx.refs.bind('tab', 't')
    })
    expect(result.errorCode).toBe('TERMINAL_BUSY')
    expect(login).not.toHaveBeenCalled()
  })
  it('取消操作不能指向其它任务的登录', async () => {
    const cancel = vi.fn()
    login.mockImplementationOnce(
      async (_target, _id, signal) =>
        new Promise((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              cancel()
              resolve({ success: false, cancelled: true })
            },
            { once: true }
          )
        })
    )
    const start = await tools.tabs.actions.open.run(ctx, {
      sessionRef: ctx.refs.bind('session', 's'),
      wait: false
    })
    const cancelOpen = tools.tabs.actions.cancel_open.run
    const params = start.data as { attemptRef: string }
    expect((await cancelOpen({ ...ctx, runId: 'other' }, params)).status).toBe('failed')
    expect(cancel).not.toHaveBeenCalled()
    expect((await cancelOpen(ctx, params)).status).toBe('ok')
    expect(cancel).toHaveBeenCalledOnce()
  })
  it('关闭时带上确认过的连接实例，界面报告已更换时视为过期', async () => {
    vi.mocked(ctx.ui).mockResolvedValueOnce([tab]).mockResolvedValueOnce(false)
    const result = await tools.tabs.actions.close.run(ctx, { tabRefs: [ctx.refs.bind('tab', 't')] })
    expect(ctx.ui).toHaveBeenCalledWith({
      type: 'close',
      targets: [{ tabId: tab.id, sessionId: tab.sessionId, status: tab.status }]
    })
    expect(result.errorCode).toBe('BINDING_EXPIRED')
    expect(service.disconnect).not.toHaveBeenCalled()
  })
})
