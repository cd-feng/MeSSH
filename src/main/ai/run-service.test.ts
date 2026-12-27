import { describe, it, expect, vi } from 'vitest'
import { DEFAULT_AI_CONFIG, type AiAuditEntry } from '../../shared/ai'
import { DEFAULT_SETTINGS } from '../../shared/store'
import { AiRunService } from './run-service'
import { ToolRegistry } from './tools/registry'
import { applicationTools } from './tools/application'
import type { PiRunOptions } from './pi-adapter'

function setup(handler: (opts: PiRunOptions) => Promise<void>): {
  service: AiRunService
  idle: () => Promise<void>
  tools: ToolRegistry
  ui: () => Promise<boolean>
  test: () => Promise<unknown>
  audit: AiAuditEntry[]
  config: typeof DEFAULT_AI_CONFIG
} {
  const audit: AiAuditEntry[] = []
  const ui = vi.fn(async () => true)
  const test = vi.fn(async () => ({ text: true as const, tools: true, reasoning: null }))
  const config = {
    ...DEFAULT_AI_CONFIG,
    enabled: true,
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'test',
    apiKey: 'fixture-key'
  }
  const tools: ToolRegistry = new ToolRegistry(
    applicationTools({
      platform: 'win32',
      version: '5.0.2',
      test,
      config: () => config,
      settings: () => DEFAULT_SETTINGS,
      describe: (name, action) => tools.describe(name, action)
    })
  )
  const service = new AiRunService({
    config: () => config,
    tools,
    ui,
    audit: (entry) => audit.push(entry),
    publish: () => {},
    invoke: async (options) => {
      await handler(options)
      return { text: '完成', turns: 1, toolCalls: 0 }
    }
  })
  const idle = (): Promise<void> => vi.waitFor(() => expect(service.state().run).toBeUndefined())
  return { service, idle, tools, ui, test, audit, config }
}
function call(
  opts: PiRunOptions,
  tool: string,
  args: Record<string, unknown>,
  id = '1'
): Promise<unknown> {
  const target = opts.tools!.find((t) => t.name === tool)!
  return target.execute(args, opts.signal!, id).then((data) => JSON.parse(data))
}

describe('应用助手与任务生命周期', () => {
  it.each([
    ['新建一个会话', '本轮没有更改会话'],
    ['帮我重启 Docker 容器', '本轮没有执行容器重启']
  ])('没有对应的实际工具调用时，在模型回复后给出本机提示 %s', async (text, note) => {
    const { service, idle } = setup(async (opts) => {
      opts.onText?.('已经完成')
    })
    service.start({ text })
    await idle()
    expect(service.state().conversations[0].entries.at(-1)).toMatchObject({
      role: 'notice',
      text: expect.stringContaining(note)
    })
  })
  it('字段混用时只返回对应动作的合法定义，既不执行也不复述模型填写的内容', async () => {
    const { tools } = setup(async () => {})
    const rejected = tools.invalidArguments('app', {
      action: 'state',
      page: 'sensitive-input'
    })
    expect(rejected).toMatchObject({
      status: 'failed',
      errorCode: 'INVALID_ARGUMENT',
      data: { action: 'state', fields: { include: { type: 'array' } } }
    })
    expect(JSON.stringify(rejected)).not.toContain('sensitive-input')
    expect(tools.invalidArguments('app', { action: 'constructor' })).not.toHaveProperty('data')
    expect(tools.invalidArguments('constructor', { action: 'state' })).not.toHaveProperty('data')
  })
  it('按任务裁剪模型工具，查询帮助后才能在该轮发现其它类别', async () => {
    const shown: boolean[] = []
    const { service, idle } = setup(async (opts) => {
      shown.push(opts.showTool!('sftp'), opts.showTool!('docker'))
      await call(opts, 'app', { action: 'help', tool: 'sftp' })
      shown.push(opts.showTool!('sftp'))
    })
    service.start({ text: '查看已保存的会话' })
    await idle()
    service.start({ text: '登录演示机重启 Docker 容器' })
    await idle()
    expect(shown).toEqual([false, false, true, false, false, true])
  })
  it('未启用、已关闭对话、过长消息及已保存的密钥均不会触发网络请求', () => {
    const invoke = vi.fn()
    const { service, config } = setup(invoke)
    expect(() => service.start({ text: ' fixture-key ' })).toThrow(/API Key/)
    expect(() => service.start({ text: 'hi', conversationId: '不存在' })).toThrow(/已关闭/)
    expect(() => service.start({ text: 'x'.repeat(8001) })).toThrow()
    config.enabled = false
    expect(() => service.start({ text: 'hi' })).toThrow(/启用/)
    expect(invoke).not.toHaveBeenCalled()
  })
  it('按动作拒绝多余字段、缺少必填项和类型转换', () => {
    const { tools } = setup(async () => {})
    expect(tools.lookup('app', { action: 'state', include: ['version'] })).toBeTruthy()
    for (const args of [
      { action: 'open' },
      { action: 'state', page: 'editor' },
      { action: 'state', approved: true },
      { action: 'state', include: 'version' },
      { action: 'state', include: ['unknown'] },
      { action: 'toString' },
      { action: 'constructor' },
      { action: '__proto__' }
    ])
      expect(tools.lookup('app', args)).toBeUndefined()
    expect(tools.lookup('toString', { action: 'state' })).toBeUndefined()
  })
  it('预览裁剪工具声明，执行前再次检查动作，不返回 AI 密钥和地址', async () => {
    const replies: unknown[] = []
    const { service, idle, ui } = setup(async (opts) => {
      replies.push(opts.tools)
      replies.push(await call(opts, 'app', { action: 'open', page: 'editor' }))
      replies.push(await call(opts, 'settings', { action: 'read', section: 'ai' }, '2'))
    })
    service.start({ text: '偏好', mode: 'preview' })
    await idle()
    expect(replies[1]).toMatchObject({ status: 'denied' })
    expect(replies[2]).toMatchObject({ status: 'ok', data: { model: 'test' } })
    expect(JSON.stringify(replies)).not.toMatch(/fixture-key|127\.0\.0\.1|test_ai/)
    expect(ui).not.toHaveBeenCalled()
  })
  it('新对话不继承先前的上下文，应用动作保持当前窗口绑定', async () => {
    const history: unknown[] = []
    const { service, idle, ui } = setup(async (opts) => {
      history.push(opts.history)
      await call(opts, 'app', { action: 'open', page: 'manager' })
      opts.onText?.('已')
      opts.onText?.('打开')
    })
    const id = service.start({ text: '打开会话管理' })
    await idle()
    service.start({ conversationId: id, text: '再打开' })
    await idle()
    service.start({ text: '新任务' })
    await idle()
    expect(history).toEqual([
      [],
      [
        { role: 'user', text: '打开会话管理' },
        { role: 'step', tool: 'app', action: 'open', status: 'ok' },
        { role: 'assistant', text: '已打开' }
      ],
      []
    ])
    expect(ui).toHaveBeenCalledTimes(3)
    service.forget(id)
    expect(service.state().conversations).toHaveLength(1)
  })
  it('批准绑定请求及任务，只消费一次并保留最少记录', async () => {
    const { service, idle, test, audit } = setup(async (opts) => {
      await call(opts, 'settings', { action: 'test_ai' })
    })
    const thread = service.start({ text: '测试模型' })
    expect(() => service.start({ text: '重复' })).toThrow()
    expect(() => service.forget(thread)).toThrow()
    await vi.waitFor(() => expect(service.state().run?.approval).toBeDefined())
    const run = service.state().run!
    const input = { runId: run.id, approvalId: run.approval!.id, accept: true }
    expect(() => service.decide({ ...input, runId: 'other' })).toThrow()
    expect(() => service.decide({ ...input, selected: ['no'] })).toThrow()
    expect(test).not.toHaveBeenCalled()
    service.decide(input)
    expect(() => service.decide(input)).toThrow()
    await idle()
    expect(test).toHaveBeenCalledOnce()
    expect(audit.map((entry) => entry.status)).toEqual(['running', 'ok'])
    expect(audit[0].operationId).toBe(audit[1].operationId)
    expect(JSON.stringify(audit)).not.toMatch(/fixture-key|测试模型/)
  })
  it('拒绝之后同一模型轮次内不能继续执行下一项变更', async () => {
    const replies: unknown[] = []
    const { service, idle, test, ui } = setup(async (opts) => {
      replies.push(await call(opts, 'settings', { action: 'test_ai' }))
      replies.push(await call(opts, 'app', { action: 'open', page: 'files' }, '2'))
    })
    service.start({ text: '检查配置' })
    await vi.waitFor(() => expect(service.state().run?.approval).toBeTruthy())
    const run = service.state().run!
    service.decide({ runId: run.id, approvalId: run.approval!.id, accept: false })
    await idle()
    expect(replies).toMatchObject([{ status: 'denied' }, { status: 'denied' }])
    expect(test).not.toHaveBeenCalled()
    expect(ui).not.toHaveBeenCalled()
  })
  it.each(['resume', 'cancel', 'takeOver'] as const)(
    '暂停后 %s 控制下一次工具调用',
    async (command) => {
      const { service, idle, ui } = setup(async (opts) => {
        await Promise.resolve()
        await call(opts, 'app', { action: 'open', page: 'manager' })
      })
      service.start({ text: '打开管理器' })
      const id = service.state().run!.id
      service.control(id, 'pause')
      await new Promise((r) => setImmediate(r))
      expect(ui).not.toHaveBeenCalled()
      service.control(id, command)
      await idle()
      expect(ui).toHaveBeenCalledTimes(command === 'resume' ? 1 : 0)
    }
  )
  it('窗口重建时撤销待审批和对话，丢弃旧模型回复', async () => {
    const { service, test } = setup(async (opts) => {
      await call(opts, 'settings', { action: 'test_ai' })
      opts.onText?.('迟到回复')
    })
    service.start({ text: '测试' })
    await vi.waitFor(() => expect(service.state().run?.approval).toBeTruthy())
    service.reset()
    await new Promise((r) => setImmediate(r))
    expect(test).not.toHaveBeenCalled()
    expect(service.state().conversations).toHaveLength(0)
  })
})
