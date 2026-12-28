import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_AI_CONFIG, type AiConfig, type AiState } from '../../shared/ai'
import type { PiRunOptions, PiRunResult } from './pi-adapter'
import { AiRunService } from './run-service'
import { ok, str, ToolRegistry } from './tools/registry'

function makeService(
  invoke: (options: PiRunOptions) => Promise<PiRunResult>,
  configPatch: Partial<AiConfig & { apiKey?: string }> = {}
): { service: AiRunService; states: AiState[]; audits: unknown[] } {
  const states: AiState[] = []
  const audits: unknown[] = []
  const registry = new ToolRegistry({
    terminal: {
      description: '终端测试工具',
      actions: {
        read: {
          title: '读取终端内容',
          access: 'read',
          run: () => ok('已读取终端内容', { text: 'htop live screen' })
        },
        run: {
          title: '执行终端命令',
          access: 'write',
          fields: { command: str(256) },
          required: ['command'],
          run: async (ctx, args) => {
            const command = String(args.command)
            if (command.startsWith('rm ')) {
              await ctx.ask(
                { kind: 'approve', title: '受限命令确认', description: command },
                { forceConfirm: true }
              )
            }
            return ok('已执行', {
              command,
              state: command === 'htop' ? 'interactive' : 'completed'
            })
          }
        }
      }
    }
  })

  const config: AiConfig & { apiKey?: string } = {
    ...DEFAULT_AI_CONFIG,
    enabled: true,
    mode: 'full',
    baseUrl: 'https://example.invalid/v1',
    model: 'test-model',
    ...configPatch
  }

  const service = new AiRunService({
    config: () => config,
    tools: registry,
    publish: (state) => states.push(structuredClone(state)),
    ui: vi.fn(async () => true),
    audit: (entry) => audits.push(entry),
    invoke
  })

  return { service, states, audits }
}

describe('AiRunService 重构核心流程', () => {
  it('只读模式在工具声明与执行层同时硬拦截写操作', async () => {
    let seenTools: string[] = []
    let writeResult = ''
    const { service } = makeService(
      async (options) => {
        seenTools = (options.tools ?? []).map((t) =>
          JSON.stringify((t.parameters.properties as Record<string, unknown>).action)
        )
        const terminal = options.tools![0]
        writeResult = await terminal.execute(
          { action: 'run', command: 'ls' },
          options.signal!,
          'c1'
        )
        return { text: '当前为只读模式', turns: 1, toolCalls: 1 }
      },
      { mode: 'readonly' }
    )

    service.start({ text: '执行 ls' })
    await vi.waitFor(() => expect(service.state().run).toBeUndefined())
    expect(seenTools).toEqual([JSON.stringify({ type: 'string', enum: ['read'] })])
    expect(JSON.parse(writeResult)).toMatchObject({ status: 'denied', errorCode: 'NOT_AUTHORIZED' })
  })

  it('完全控制下受限命令拒批不会连坐锁死后续只读调用，htop 后读屏正常放行', async () => {
    const results: unknown[] = []
    const { service } = makeService(async (options) => {
      const terminal = options.tools![0]
      results.push(
        JSON.parse(
          await terminal.execute({ action: 'run', command: 'htop' }, options.signal!, 'c1')
        )
      )
      results.push(JSON.parse(await terminal.execute({ action: 'read' }, options.signal!, 'c2')))
      results.push(
        JSON.parse(
          await terminal.execute({ action: 'run', command: 'rm -rf /tmp/x' }, options.signal!, 'c3')
        )
      )
      // 即使上一条受限命令被用户拒绝，后续只读读屏仍应正常放行，不再报错 NOT_AUTHORIZED
      results.push(JSON.parse(await terminal.execute({ action: 'read' }, options.signal!, 'c4')))
      return { text: '全部汇报完成', turns: 2, toolCalls: 4 }
    })

    service.start({ text: '打开 htop 再测试受限确认' })
    await vi.waitFor(() => expect(service.state().run?.approval).toBeDefined())
    const run = service.state().run!
    service.decide({ runId: run.id, approvalId: run.approval!.id, accept: false })
    await vi.waitFor(() => expect(service.state().run).toBeUndefined())

    expect(results).toEqual([
      expect.objectContaining({ status: 'ok', data: { command: 'htop', state: 'interactive' } }),
      expect.objectContaining({ status: 'ok', data: { text: 'htop live screen' } }),
      expect.objectContaining({ status: 'denied', errorCode: 'NOT_AUTHORIZED' }),
      expect.objectContaining({ status: 'ok', data: { text: 'htop live screen' } })
    ])
  })

  it('多轮对话保留步骤摘要，并拦截消息中包含的敏感凭据', async () => {
    let secondHistory: PiRunOptions['history']
    let calls = 0
    const { service } = makeService(async (options) => {
      calls++
      if (calls === 1) {
        await options.tools![0].execute({ action: 'run', command: 'htop' }, options.signal!, 'c1')
        return { text: 'htop 已打开', turns: 1, toolCalls: 1 }
      }
      secondHistory = options.history
      return { text: '收到后续指令', turns: 1, toolCalls: 0 }
    })

    expect(() => service.start({ text: 'password: my-secret-password' })).toThrow(/凭据/)
    const cid = service.start({ text: '打开 htop' })
    await vi.waitFor(() => expect(service.state().run).toBeUndefined())

    service.start({ conversationId: cid, text: '退出它' })
    await vi.waitFor(() => expect(service.state().run).toBeUndefined())
    expect(secondHistory).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'step',
          tool: 'terminal',
          action: 'run',
          summary: '已执行'
        })
      ])
    )
  })

  it('拖拽附加本地文件时校验真实文件、向模型注入 attachmentId，且仅在当前对话内可解析', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'messh-ai-attach-'))
    const file = join(dir, 'app.conf')
    writeFileSync(file, 'server_name demo;')
    try {
      let seenPrompt = ''
      const { service } = makeService(async (options) => {
        seenPrompt = options.prompt
        return { text: '收到文件', turns: 1, toolCalls: 0 }
      })
      expect(() =>
        service.start({ text: '上传文件夹', attachments: [{ path: dir, name: 'dir' }] })
      ).toThrow(/文件夹/)

      service.start({ text: '帮我传到 /etc/nginx', attachments: [{ path: file }] })
      await vi.waitFor(() => expect(service.state().run).toBeUndefined())
      expect(seenPrompt).toContain('attachmentId=att_')
      expect(seenPrompt).toContain('app.conf')
      const userEntry = service.state().conversations[0].entries[0]
      expect(userEntry.kind === 'message' && userEntry.attachments).toEqual([
        expect.objectContaining({ name: 'app.conf', size: 17 })
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('启动时恢复持久化对话，执行过程落盘，reset 保留历史，forget 同步删除', async () => {
    const persisted = new Map<string, ReturnType<AiRunService['state']>['conversations'][number]>()
    const existing = {
      id: 'old-conv',
      title: '历史排查',
      updatedAt: 1000,
      entries: [
        {
          kind: 'message' as const,
          role: 'user' as const,
          id: 'u1',
          text: '上次查过什么',
          at: 1000
        }
      ]
    }
    persisted.set(existing.id, existing)

    const registry = new ToolRegistry({
      terminal: {
        description: '终端测试工具',
        actions: {
          read: {
            title: '读取终端内容',
            access: 'read',
            run: () => ok('已读取', { text: 'ok' })
          }
        }
      }
    })
    const service = new AiRunService({
      config: () => ({
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        mode: 'full',
        baseUrl: 'https://example.invalid/v1',
        model: 'test-model'
      }),
      tools: registry,
      publish: vi.fn(),
      ui: vi.fn(async () => true),
      audit: vi.fn(),
      loadConversations: () => Array.from(persisted.values()),
      saveConversation: (conv) => persisted.set(conv.id, structuredClone(conv)),
      deleteConversation: (id) => persisted.delete(id),
      clearConversations: () => persisted.clear(),
      invoke: async (options) => {
        await options.tools![0].execute({ action: 'read' }, options.signal!, 'c1')
        return { text: '已保存回答', turns: 1, toolCalls: 1 }
      }
    })

    expect(service.state().conversations.map((c) => c.id)).toEqual(['old-conv'])
    const newId = service.start({ text: '检查当前状态' })
    await vi.waitFor(() => expect(service.state().run).toBeUndefined())
    expect(
      persisted.get(newId)?.entries.some((e) => e.kind === 'message' && e.role === 'assistant')
    ).toBe(true)

    // 窗口重载或配置变更触发 reset 不应清空已保存的历史对话
    service.reset()
    expect(service.state().conversations.map((c) => c.id)).toEqual([newId, 'old-conv'])

    service.forget('old-conv')
    expect(persisted.has('old-conv')).toBe(false)
    expect(service.state().conversations.map((c) => c.id)).toEqual([newId])

    service.forgetAll()
    expect(persisted.size).toBe(0)
    expect(service.state().conversations).toEqual([])
  })
})
