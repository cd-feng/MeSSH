import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ConversationRefs } from '../references'
import { dockerTools } from './docker'
import {
  DOCKER_CONTEXT,
  dockerDaemon,
  dockerInspect,
  dockerList,
  dockerRestart
} from './docker-protocol'
import { ToolRegistry, type ActionContext, type ActionResult, type Args } from './registry'
import type { Shell, TerminalAccess } from './terminal-target'
import type { TerminalCommandResult } from '../../services/terminal-commands'

const target = { name: 'default', endpoint: 'unix:///run/docker.sock', daemonId: 'a'.repeat(64) }
const tab = {
  id: 'a',
  connectionId: 'config',
  sessionId: 'one',
  status: 'connected',
  title: 'test',
  active: true
}
const ids = ['1'.repeat(64), '2'.repeat(64), '3'.repeat(64)]
const names = ['api', 'worker', 'stopped']
type Batch = { snapshotRef: string; containers: Array<{ containerRef: string; name: string }> }
const response = (output: string, exitCode = 0): TerminalCommandResult => ({
  commandRef: 'command',
  output,
  status: exitCode === 0 ? 'ok' : 'failed',
  truncated: false,
  exitCode
})

describe('可见 Docker 工作流', () => {
  let calls: string[]
  let health: string
  let failure: string
  let choose: (items: string[]) => string[]
  let changed: boolean
  let ctx: ActionContext
  let registry: ToolRegistry
  let terminalRef: string
  let operations: string[]
  beforeEach(() => {
    calls = []
    health = 'healthy'
    failure = ''
    choose = (items) => items
    changed = false
    operations = []
    const run = async (command: string): Promise<TerminalCommandResult> => {
      calls.push(command)
      if (command === DOCKER_CONTEXT) return response(target.name + '|' + target.endpoint)
      if (command === dockerDaemon(target)) return response(target.daemonId)
      if (command === dockerList(target))
        return response(
          ids
            .map((id, index) => [id, names[index], index === 2 ? 'exited' : 'running'].join('|'))
            .join('\r\n')
        )
      for (const [index, id] of ids.entries()) {
        if (command === dockerInspect(target, id)) {
          const stamp = changed || (operations.includes(id) && failure !== 'stale') ? '02' : '01'
          return response(
            [
              id,
              '/' + names[index],
              'running',
              '2026-12-27T00:00:' + stamp + 'Z',
              'true',
              'false',
              'false',
              index === 1 ? 'none' : health
            ].join('|')
          )
        }
        if (command === dockerRestart(target, id)) {
          operations.push(id)
          if (failure === 'disconnect')
            return { ...response(''), status: 'unknown', exitCode: undefined }
          if (failure === 'denied') return response('permission denied', 1)
          return response(id)
        }
      }
      throw Error('unexpected command')
    }
    const shell: Shell = {
      state: 'ready',
      run,
      interrupt: vi.fn(),
      waitReady: vi.fn(),
      commandRef: undefined,
      takeOver: vi.fn()
    }
    const service: TerminalAccess = {
      commandsFor: () => shell,
      typeTaskText: vi.fn(),
      describeSession: () => ({
        connectionId: 'config',
        host: '127.0.0.1',
        username: 'example',
        port: 22,
        connected: true,
        shellReady: true
      })
    }
    registry = new ToolRegistry({ docker: dockerTools(service) })
    const authorized = new Set<string>()
    ctx = {
      mode: 'confirm',
      runId: '1',
      operationId: '2',
      signal: new AbortController().signal,
      prompt: '重启容器',
      refs: new ConversationRefs(),
      progress: vi.fn(),
      checkpoint: async () => {},
      onFinish: vi.fn(),
      authorize: (kind, id) => authorized.add(kind + id),
      isAuthorized: (kind, id) => authorized.has(kind + id),
      ask: vi.fn(async (req) => (req.items ? choose(req.items.map((i) => i.id)) : [])),
      ui: async (cmd) =>
        cmd.type === 'tabs' ? [tab] : { ok: true, active: true, buffer: 'normal' }
    }
    terminalRef = ctx.refs.bind('terminal', tab.sessionId)
  })
  async function invoke(action: string, args: Args): Promise<ActionResult> {
    const input = { ...args, action }
    const tool = registry.lookup('docker', input)
    if (!tool) throw Error('missing action')
    return tool.run(ctx, input)
  }
  async function inventory(): Promise<Batch> {
    const listResult = await invoke('list', { terminalRef })
    expect(listResult.status).toBe('ok')
    const model = JSON.stringify(listResult.data)
    for (const raw of [target.daemonId, target.endpoint, ...ids]) expect(model).not.toContain(raw)
    expect(listResult.data).toMatchObject({ skipped: [{ name: 'stopped', state: 'exited' }] })
    return listResult.data as Batch
  }
  const restart = (batch: Batch): Promise<ActionResult> =>
    invoke('restart', {
      snapshotRef: batch.snapshotRef,
      containerRefs: batch.containers.map((c) => c.containerRef)
    })
  it('逐项重启并复核，不把未配置健康检查当成已通过检查', async () => {
    const snap = await inventory()
    const result = await restart(snap)
    expect(result.status).toBe('ok')
    expect(operations).toEqual(ids.slice(0, 2))
    expect(result.detail).toContain('未配置健康检查')
    expect(JSON.stringify(result)).not.toContain(target.endpoint)
    expect((await invoke('verify', { snapshotRef: snap.snapshotRef })).status).toBe('ok')
    expect((await restart(snap)).status).toBe('denied')
    expect((await restart(await inventory())).status).toBe('denied')
    expect(operations).toHaveLength(2)
  })
  it('用户可以从确认清单去除个别容器', async () => {
    choose = (items) => items.slice(1)
    const result = await restart(await inventory())
    expect(result.status).toBe('ok')
    expect(operations).toEqual([ids[1]])
    expect(result.data).toMatchObject({ results: [{ status: 'skipped' }, { status: 'ok' }] })
  })
  it('从未批准的目标或已停止目标构造的请求一律拒绝', async () => {
    const { data } = await invoke('list', { terminalRef, scope: 'all' })
    expect((await restart(data as Batch)).status).toBe('denied')
    expect(
      (
        await invoke('restart', {
          snapshotRef: (data as Batch).snapshotRef,
          containerRefs: ['fake']
        })
      ).status
    ).toBe('denied')
    expect(operations).toEqual([])
  })
  it('名称过滤无匹配时不发出任何重启指令', async () => {
    const result = await invoke('list', { terminalRef, names: ['missing'] })
    expect(result.data).toMatchObject({ notFound: ['missing'], containers: [] })
    expect(operations).toEqual([])
  })
  it('审批时目标已经被管理员重启，禁止再次提交', async () => {
    choose = (items) => {
      changed = true
      return items
    }
    expect((await restart(await inventory())).status).toBe('denied')
    expect(operations).toHaveLength(0)
  })
  it.each(['disconnect', 'stale', 'denied', 'unhealthy'])(
    '首项出现 %s 停止余下容器',
    async (kind) => {
      failure = kind
      if (kind === 'unhealthy') health = 'unhealthy'
      const result = await restart(await inventory())
      expect(result.status).toBe(['disconnect', 'stale'].includes(kind) ? 'unknown' : 'failed')
      expect(operations).toEqual([ids[0]])
      expect(result.data).toMatchObject({ results: [{}, { status: 'skipped' }] })
    }
  )
  it('健康检查一直未完成，记录未确认且不再次重启', async () => {
    const snap = await inventory()
    choose = (items) => items.slice(0, 1)
    await restart(snap)
    health = 'starting'
    const result = await invoke('verify', { snapshotRef: snap.snapshotRef, timeoutMs: 1 })
    expect(result.status).toBe('unknown')
    expect(result.detail).toMatch(/超时/)
    expect(operations).toHaveLength(1)
  })
  it('清单期限届满或来自另一对话，不能重启', async () => {
    const snap = await inventory()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600001)
    try {
      expect((await restart(snap)).status).toBe('denied')
    } finally {
      clock.mockRestore()
    }
    ctx.refs = new ConversationRefs()
    expect((await restart(snap)).status).toBe('denied')
    expect(operations).toEqual([])
  })
  it('授权自动模式仅在目标和 Docker 任务明确时跳过盘点提醒，仍需确认重启', async () => {
    ctx.mode = 'auto'
    ctx.tabSessionId = tab.sessionId
    await restart(await inventory())
    expect(ctx.ask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'batch' }))
  })
})
