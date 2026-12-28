import { describe, expect, it, vi } from 'vitest'
import type { ConnectionSummary, StoredGroup } from '../../../shared/store'
import { ToolRegistry, type ActionContext, type ActionResult } from './registry'
import { sessionsTool } from './sessions'

interface SessionsTestFixture {
  registry: ToolRegistry
  notify: ReturnType<typeof vi.fn>
  ask: ReturnType<typeof vi.fn>
  call: (args: Record<string, unknown>) => ActionResult | Promise<ActionResult>
}

function setup(): SessionsTestFixture {
  const sessions: ConnectionSummary[] = [
    {
      id: 'c1',
      name: '生产主机',
      host: '10.0.0.10',
      port: 22,
      username: 'ops',
      authType: 'password',
      groupId: 'default',
      createdAt: 1,
      lastConnectedAt: 200
    }
  ]
  const groups: StoredGroup[] = [{ id: 'default', name: '默认分组', order: 0 }]
  const notify = vi.fn()
  const store = {
    getConnections: vi.fn(() => sessions),
    getConnectionSummary: vi.fn((id: string) => sessions.find((s) => s.id === id)),
    saveConnection: vi.fn((conn) => sessions.push(conn)),
    updateConnectionMetadata: vi.fn((id, patch) => {
      const target = sessions.find((s) => s.id === id)
      if (target) Object.assign(target, patch)
    }),
    deleteConnection: vi.fn((id) => {
      const idx = sessions.findIndex((s) => s.id === id)
      if (idx >= 0) sessions.splice(idx, 1)
    }),
    getGroups: vi.fn(() => groups),
    saveGroup: vi.fn((g) => {
      const idx = groups.findIndex((x) => x.id === g.id)
      if (idx >= 0) groups[idx] = g
      else groups.push(g)
    }),
    deleteGroup: vi.fn((id) => {
      const idx = groups.findIndex((x) => x.id === id)
      if (idx >= 0) groups.splice(idx, 1)
    })
  }
  const registry = new ToolRegistry({ sessions: sessionsTool({ store, notify }) })
  const ask = vi.fn(async () => [])
  const ctx: ActionContext = {
    mode: 'full',
    confirmCommands: [],
    signal: new AbortController().signal,
    runId: 'r1',
    operationId: 'o1',
    prompt: 'test',
    checkpoint: async () => {},
    ask,
    progress: vi.fn(),
    trackTerminal: vi.fn(),
    setInterrupt: vi.fn(),
    ui: vi.fn()
  }
  const call = (args: Record<string, unknown>): ActionResult | Promise<ActionResult> =>
    registry.lookup('sessions', args)!.run(ctx, args)
  return { registry, notify, ask, call }
}

describe('sessions 工具', () => {
  it('只读模式仅暴露 list、get、list_groups，完全控制模式暴露全部动作且参数无冲突', () => {
    const { registry } = setup()
    const ro = registry.tools('readonly', async () => '')
    expect((ro[0].parameters.properties as Record<string, { enum: string[] }>).action.enum).toEqual(
      ['list', 'get', 'list_groups']
    )
    const full = registry.tools('full', async () => '')
    expect(
      (full[0].parameters.properties as Record<string, { enum: string[] }>).action.enum
    ).toEqual([
      'list',
      'get',
      'create',
      'update',
      'delete',
      'list_groups',
      'create_group',
      'rename_group',
      'delete_group'
    ])
  })

  it('支持会话与分组增删改查，删除强制确认且拒绝非法主机地址', async () => {
    const { call, ask, notify } = setup()
    const listed = await call({ action: 'list', query: '生产' })
    expect(listed.status).toBe('ok')
    expect((listed.data as { total: number }).total).toBe(1)

    const bad = await call({ action: 'create', name: '坏', host: 'user@10.0.0.1:22' })
    expect(bad.status).toBe('failed')

    const created = await call({ action: 'create', name: '测试机', host: '10.0.0.20', port: 2222 })
    expect(created.status).toBe('ok')
    const newId = (created.data as { id: string }).id

    const updated = await call({ action: 'update', id: newId, name: '测试机-改' })
    expect(updated.status).toBe('ok')

    const deleted = await call({ action: 'delete', id: newId })
    expect(deleted.status).toBe('ok')
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ title: '确认删除会话' }), {
      forceConfirm: true
    })
    expect(notify).toHaveBeenCalledTimes(3)

    const group = await call({ action: 'create_group', name: '业务线A' })
    expect(group.status).toBe('ok')
    const gid = (group.data as { id: string }).id
    expect((await call({ action: 'rename_group', id: gid, name: '业务线B' })).status).toBe('ok')
    expect((await call({ action: 'delete_group', id: 'default' })).status).toBe('failed')
    expect((await call({ action: 'delete_group', id: gid })).status).toBe('ok')
  })
})
