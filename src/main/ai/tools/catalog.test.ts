import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { beforeEach, afterEach, describe, it, vi, expect } from 'vitest'
import type { StoredConnection } from '../../../shared/store'
import { StoreService } from '../../services/store.service'
import { DATABASE_FILENAME } from '../../services/store-database'
import { ConversationRefs } from '../references'
import { catalogTools } from './catalog'
import {
  ToolRegistry,
  fail,
  ok,
  type ActionContext,
  type ActionResult,
  type Args
} from './registry'

const group = { id: 'ops-id', name: '运维', order: 1 }
const first: StoredConnection = {
  id: 'internal-1',
  name: 'xxx',
  host: 'one.test',
  port: 22,
  username: 'alice',
  password: 'fixture-password',
  authType: 'password',
  groupId: 'default',
  lastConnectedAt: 1,
  createdAt: 1
}
const second: StoredConnection = {
  ...first,
  id: 'internal-2',
  host: 'two.test',
  port: 2222,
  username: 'bob',
  groupId: group.id,
  lastConnectedAt: 3
}
const third: StoredConnection = {
  ...first,
  id: 'internal-3',
  name: 'archive',
  host: 'three.test',
  groupId: group.id,
  lastConnectedAt: undefined
}
const notify = vi.fn()
const connect = vi.fn<(ctx: ActionContext, id: string) => Promise<ActionResult>>()
const ask = vi.fn<ActionContext['ask']>()
const authorize = vi.fn()
const vault = {
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => 'gnome_libsecret' as const,
  encryptString: vi.fn(() => Buffer.from('fixture-reference')),
  decryptString: vi.fn(() => first.password!)
}
let directory: string
let store: StoreService
let ctx: ActionContext
let abort: AbortController
let registry: ToolRegistry
let a: string, b: string, c: string, ops: string, base: string

async function call(name: string, params: Args = {}): Promise<ActionResult> {
  const [tool, action] = name.split('.')
  const args = { ...params, action }
  const spec = registry.lookup(tool, args)
  if (!spec) return fail('测试参数无效', 'INVALID_ARGUMENT')
  return spec.run(ctx, args)
}

function idOf(ref: unknown): string {
  const id = ctx.refs.resolve('session', ref)
  if (!id) throw new Error('引用未生效')
  return id
}

beforeEach(() => {
  vi.resetAllMocks()
  directory = mkdtempSync(join(tmpdir(), 'messh-catalog-'))
  store = new StoreService(directory, vault)
  store.saveGroup(group)
  for (const item of [first, second, third]) store.saveConnection(item)
  vault.encryptString.mockClear()
  registry = new ToolRegistry(catalogTools({ store, notify, connect }))
  abort = new AbortController()
  ask.mockResolvedValue([])
  connect.mockResolvedValue(ok('连接成功', { tabRef: 't_1' }))
  ctx = {
    signal: abort.signal,
    runId: 'r',
    operationId: 'op',
    mode: 'confirm',
    prompt: '整理会话',
    ask,
    authorize,
    checkpoint: async () => {},
    progress: vi.fn(),
    ui: vi.fn(async () =>
      ['tab1', 'tab2'].map((id) => ({
        id,
        title: 'fixture-tab',
        connectionId: second.id,
        sessionId: 'runtime-' + id,
        status: 'connected',
        active: id === 'tab1'
      }))
    ),
    isAuthorized: () => false,
    onFinish: vi.fn(),
    refs: new ConversationRefs((kind, id) => {
      if (kind !== 'session') return
      const session = store.getConnectionSummary(id)
      return session && JSON.stringify([session.host, session.port, session.username])
    })
  }
  a = ctx.refs.bind('session', first.id)
  b = ctx.refs.bind('session', second.id)
  c = ctx.refs.bind('session', third.id)
  ops = ctx.refs.bind('group', group.id)
  base = ctx.refs.bind('group', 'default')
})

afterEach(() => {
  store.close()
  rmSync(directory, { recursive: true, force: true })
})

describe('会话工具的范围与查询', () => {
  it('唯一的历史会话在改名和删除声明中都使用确切引用，实际执行仍验证绑定', async () => {
    const update = registry.tools('confirm', vi.fn(), false, false, () => ['update'], a)[0]
    const remove = registry.tools('confirm', vi.fn(), false, false, () => ['delete'], a)[0]
    expect(update.present?.()?.parameters.properties).toMatchObject({ sessionRef: { enum: [a] } })
    expect(remove.present?.()?.parameters.properties).toMatchObject({
      sessionRefs: { items: { enum: [a] }, maxItems: 1 }
    })
    ctx.refs.revoke('session', first.id)
    expect(
      (await call('sessions.update', { sessionRef: a, patch: { name: 'changed' } })).status
    ).toBe('denied')
    expect(ask).not.toHaveBeenCalled()
  })
  it('聚焦单动作时只呈现该动作的参数，展开后可继续使用同一工具的其它动作', () => {
    const focus = vi.fn<() => string[] | undefined>(() => ['create'])
    const [tool] = registry.tools('confirm', vi.fn(), false, false, focus)
    expect(tool.present?.()?.parameters).toMatchObject({
      properties: { action: { enum: ['create'] }, host: { type: 'string' } },
      required: ['action', 'host']
    })
    expect(tool.present?.()?.parameters.properties).not.toHaveProperty('sessionRefs')
    focus.mockReturnValue(undefined)
    expect(tool.present?.()).toBeUndefined()
    expect(tool.parameters.properties).toHaveProperty('sessionRefs')
    const [readonly] = registry.tools('preview', vi.fn(), false, false, () => ['delete'])
    expect(readonly.present?.()).toBeUndefined()
    expect(readonly.parameters.properties).toMatchObject({ action: { enum: ['find', 'get'] } })
  })
  it('模型把只保存误解为保存并连接时，拒绝整个调用且不写入', async () => {
    ctx.prompt = '新建会话只保存，不要连接'
    const old = store.getConnections()
    const result = await call('sessions.create', { host: 'new.test', afterSave: 'connect' })
    expect(result.status).toBe('failed')
    expect(ask).not.toHaveBeenCalled()
    expect(connect).not.toHaveBeenCalled()
    expect(store.getConnections()).toEqual(old)
  })
  it('注册 11 项，预览模式只声明 3 个查询', () => {
    const tools = registry.tools('confirm', vi.fn())
    expect(tools.map((t) => t.name)).toEqual(['sessions', 'groups'])
    const count = (mode: 'preview' | 'confirm'): number =>
      registry
        .tools(mode, vi.fn())
        .reduce(
          (n, t) =>
            n + (t.parameters.properties as { action: { enum: string[] } }).action.enum.length,
          0
        )
    expect(count('confirm')).toBe(11)
    expect(count('preview')).toBe(3)
  })

  it('按分组、端口、用户名和地址筛选，默认仅返回名称及作用域引用', async () => {
    const res = await call('sessions.find', {
      groupRef: ops,
      host: 'TWO.test',
      port: 2222,
      user: 'bob'
    })
    expect(res.data).toEqual({
      sessions: [{ name: 'xxx', sessionRef: b, groupRef: ops }],
      total: 1
    })
    const detail = await call('sessions.get', { sessionRef: b })
    expect(detail.data).toMatchObject({
      sessionRef: b,
      name: 'xxx',
      authType: 'password',
      lastConnectedAt: 3
    })
    expect(JSON.stringify(detail)).not.toMatch(/internal|bob|two.test|fixture-password/)
    expect(ask).not.toHaveBeenCalled()
    expect(vault.decryptString).not.toHaveBeenCalled()
  })

  it('最近会话只含成功记录，支持分页', async () => {
    const page = await call('sessions.find', { order: 'recent', limit: 1 })
    expect(page.data).toMatchObject({ sessions: [{ sessionRef: b }], total: 2, nextCursor: 1 })
    const next = await call('sessions.find', { order: 'recent', limit: 1, cursor: 1 })
    expect(next.data).toMatchObject({ sessions: [{ sessionRef: a }], total: 2 })
    expect(next.data).not.toHaveProperty('nextCursor')
  })

  it('多个同名匹配项只把用户选中的目标交给模型，未经用户选择不授权其他条目', async () => {
    ask.mockResolvedValueOnce(['1'])
    const res = await call('sessions.find', { query: 'XXX' })
    expect(ask).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'select',
        items: [
          expect.objectContaining({ label: expect.stringContaining('alice@one.test:22') }),
          expect.objectContaining({ label: expect.stringContaining('bob@two.test:2222') })
        ]
      })
    )
    expect(res.data).toEqual({
      sessions: [{ name: 'xxx', sessionRef: b, groupRef: ops }],
      total: 1
    })
    expect(authorize).toHaveBeenCalledExactlyOnceWith('session', second.id)
    expect(JSON.stringify(res)).not.toContain('two.test')
  })

  it('用户选中期间目标更改，拒绝使用旧选择与旧会话引用', async () => {
    ask.mockImplementationOnce(async () => {
      store.saveConnection({ ...first, username: 'other' })
      return ['0']
    })
    expect(await call('sessions.find', { query: 'xxx' })).toMatchObject({ status: 'denied' })
    expect(await call('sessions.get', { sessionRef: a })).toMatchObject({
      errorCode: 'BINDING_EXPIRED'
    })
    expect(authorize).not.toHaveBeenCalled()
  })

  it('分享主机名与用户需要本地确认，仅返回请求字段', async () => {
    const res = await call('sessions.get', { sessionRef: a, fields: ['host', 'user'] })
    expect(res.data).toEqual({ sessionRef: a, host: first.host, user: first.username })
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ kind: 'approve' }))
    expect(vault.decryptString).not.toHaveBeenCalled()
  })

  it.each([
    ['sessions.get', { sessionRef: 'internal-1' }],
    ['sessions.get', { sessionRef: 'x', fields: ['password'] }],
    ['sessions.find', { groupRef: 'ops-id' }],
    ['sessions.create', { host: 'new.test', password: 'credential' }],
    ['sessions.create', { host: 'user@example.test' }],
    ['sessions.create', { host: '*.example.test' }],
    ['sessions.create', { host: 'example.test\nother.test' }],
    ['sessions.create', { host: 'new.test', name: 'bad\nlabel' }],
    ['sessions.create', { host: 'new.test', port: 65536 }],
    ['sessions.create', { host: 'new.test', color: 'var(--unexpected)' }],
    ['sessions.update', { sessionRef: 'x', patch: {} }],
    ['sessions.update', { sessionRef: 'x', patch: { username: 'other' } }],
    ['sessions.delete', { sessionRefs: ['x', 'x'] }],
    ['groups.create', { name: '\u202Ebad' }],
    ['groups.move', { groupRef: 'default', anchorRef: 'ops-id', position: 'after' }]
  ] as const)('拒绝裸 ID、越权字段或非法参数 %s #%#', async (name, input) => {
    expect((await call(name, input)).status).not.toBe('ok')
    expect(ask).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
  })
})

describe('会话增改排序和删除', () => {
  it('保存并连接复用已确认的会话，默认 22、名称取地址，新的登录信息绑定最新引用', async () => {
    connect.mockImplementationOnce(async (_ctx, id) => {
      expect(authorize).toHaveBeenCalledExactlyOnceWith('session', id)
      const current = store.getConnectionSummary(id)!
      store.saveConnection({ ...current, username: 'after-login' })
      return ok('已连接', { tabRef: 'active' })
    })
    const result = await call('sessions.create', { host: 'demo.test', afterSave: 'connect' })
    expect(result).toMatchObject({
      status: 'ok',
      data: { name: 'demo.test', groupRef: base, tabRef: 'active', saved: true }
    })
    const id = idOf((result.data as Args).sessionRef)
    expect(store.getConnectionSummary(id)).toMatchObject({
      host: 'demo.test',
      port: 22,
      username: 'after-login'
    })
    expect(ask.mock.calls[0][0]).toMatchObject({
      kind: 'approve',
      confirmText: '保存并连接',
      detail: expect.stringContaining('demo.test')
    })
    expect(connect).toHaveBeenCalledOnce()
    expect(notify).toHaveBeenCalledOnce()
  })

  it('登录失败后报告部分完成，新增记录保留', async () => {
    connect.mockRejectedValueOnce(new Error('cancel'))
    const result = await call('sessions.create', {
      name: 'demo',
      host: '[::1]',
      groupRef: ops,
      afterSave: 'connect'
    })
    expect(result).toMatchObject({
      status: 'partial',
      data: { name: 'demo', groupRef: ops, saved: true }
    })
    expect(store.getConnections().filter((s) => s.host === '::1')).toHaveLength(1)
    expect(connect).toHaveBeenCalledOnce()
  })

  it('保存后发布通知期间若目标被修改，不能向新地址转移登录授权', async () => {
    notify.mockImplementationOnce(() => store.saveConnection({ ...first, host: 'elsewhere.test' }))
    const result = await call('sessions.update', {
      sessionRef: a,
      patch: { name: '批准的会话' },
      afterSave: 'connect'
    })
    expect(result).toMatchObject({
      status: 'partial',
      errorCode: 'BINDING_EXPIRED',
      data: { saved: true }
    })
    expect(connect).not.toHaveBeenCalled()
    expect(authorize).not.toHaveBeenCalled()
  })

  it('改名、设色和移组不解密、不重写密码，保留最近连接与创建时间', async () => {
    const res = await call('sessions.update', {
      sessionRef: a,
      patch: { name: 'new', color: '#abcdef', groupRef: ops }
    })
    expect(res).toMatchObject({ status: 'ok', data: { name: 'new', sessionRef: a, groupRef: ops } })
    expect(ask.mock.calls[0][0].detail).toContain('xxx → new')
    expect(vault.encryptString).not.toHaveBeenCalled()
    expect(vault.decryptString).not.toHaveBeenCalled()
    expect(store.getConnection(first.id)).toEqual({
      ...first,
      name: 'new',
      groupId: group.id,
      color: '#abcdef'
    })
    expect(await call('sessions.update', { sessionRef: a, patch: { color: null } })).toMatchObject({
      status: 'ok'
    })
    expect(store.getConnectionSummary(first.id)).not.toHaveProperty('color')
  })

  it.each([{ host: 'new.test' }, { port: 23 }])(
    '更换目标要预告清除旧身份，失效旧引用且保留托管密钥本身 %#',
    async (patch) => {
      store.saveKey({
        id: 'k',
        name: 'fixture',
        type: 'ED25519',
        publicKey: 'pub',
        privateKeyRaw: 'priv',
        createdAt: 1
      })
      store.saveConnection({
        ...first,
        authType: 'key',
        keyId: 'k',
        password: undefined,
        passphrase: 'phrase'
      })
      const res = await call('sessions.update', { sessionRef: a, patch })
      expect(res.status).toBe('ok')
      expect(ask.mock.calls[0][0].detail).toContain('清除已记住')
      expect(ctx.refs.resolve('session', a)).toBeUndefined()
      expect(idOf((res.data as Args).sessionRef)).toBe(first.id)
      expect(store.getConnection(first.id)).toMatchObject({
        ...patch,
        username: '',
        authType: 'password'
      })
      expect(store.getConnection(first.id)).not.toHaveProperty('keyId')
      expect(store.getConnection(first.id)).not.toHaveProperty('passphrase')
      expect(store.getKeys()).toHaveLength(1)
      expect(vault.decryptString).not.toHaveBeenCalled()
    }
  )

  it('有序批量跨组拖动支持锚点和末尾，拒绝自锚点和无效组合', async () => {
    expect(
      await call('sessions.move', { sessionRefs: [c, b], position: 'before', anchorRef: a })
    ).toMatchObject({ status: 'ok' })
    expect(store.getConnections().map((s) => s.id)).toEqual([third.id, second.id, first.id])
    expect(store.getConnections().every((s) => s.groupId === 'default')).toBe(true)
    expect(
      await call('sessions.move', { sessionRefs: [a, b], position: 'end', groupRef: ops })
    ).toMatchObject({ status: 'ok' })
    expect(store.getConnections().map((s) => s.id)).toEqual([third.id, first.id, second.id])
    expect(
      (await call('sessions.move', { sessionRefs: [a], position: 'before', anchorRef: a })).status
    ).toBe('failed')
    expect(
      (await call('sessions.move', { sessionRefs: [a], position: 'end', anchorRef: b })).status
    ).toBe('failed')
    expect(
      (
        await call('sessions.move', {
          sessionRefs: [a],
          position: 'after',
          anchorRef: b,
          groupRef: base
        })
      ).status
    ).toBe('failed')
    expect(notify).toHaveBeenCalledTimes(2)
    expect(vault.decryptString).not.toHaveBeenCalled()
  })

  it('批量删除仅处理勾选项，展示活动标签，不触发断连或密钥解密', async () => {
    ask.mockResolvedValueOnce(['1'])
    const result = await call('sessions.delete', { sessionRefs: [a, b] })
    expect(ask.mock.calls[0][0].items?.[1].label).toContain('2 个打开的标签')
    expect(result).toMatchObject({ status: 'ok', data: { deleted: [b], skipped: 1 } })
    expect(ctx.refs.resolve('session', b)).toBeUndefined()
    expect(store.getConnectionSummary(first.id)).toBeDefined()
    expect(store.getConnectionSummary(second.id)).toBeUndefined()
    expect(vault.decryptString).not.toHaveBeenCalled()
    expect(ctx.ui).toHaveBeenCalledExactlyOnceWith({ type: 'tabs' })
  })

  it('若删除第二个目标失败，先前删除也回滚', async () => {
    const db = new DatabaseSync(join(directory, DATABASE_FILENAME))
    db.exec(`CREATE TRIGGER keep_fixture BEFORE DELETE ON connections
      WHEN OLD.id='internal-2' BEGIN SELECT RAISE(ABORT,'模拟写入失败'); END;`)
    db.close()
    ask.mockResolvedValueOnce(['0', '1'])
    await expect(call('sessions.delete', { sessionRefs: [a, b] })).rejects.toThrow('模拟写入失败')
    expect(store.getConnections()).toHaveLength(3)
    expect(notify).not.toHaveBeenCalled()
  })
})

describe('分组管理', () => {
  it('分组清单只返回分组引用和可选数量。重复名称不再新增', async () => {
    const list = await call('groups.list', { query: '运维', includeCounts: true })
    expect(list.data).toEqual({
      groups: [{ groupRef: ops, name: group.name, isDefault: false, count: 2 }],
      total: 1
    })
    const same = await call('groups.create', { name: '运维' })
    expect(same).toMatchObject({
      status: 'failed',
      errorCode: 'ALREADY_EXISTS',
      data: { groups: [{ groupRef: ops }] }
    })
    expect(ask).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
  })

  it('用户可以重命名默认组并移动其它组，默认组始终居首', async () => {
    expect((await call('groups.rename', { groupRef: base, name: '常用' })).status).toBe('ok')
    const result = await call('groups.create', { name: '测试' })
    const groupRef = (result.data as Args).groupRef
    expect(groupRef).toEqual(expect.any(String))
    expect(
      (await call('groups.move', { groupRef, anchorRef: ops, position: 'before' })).status
    ).toBe('ok')
    expect(store.getGroups().map((g) => g.name)).toEqual(['常用', '测试', '运维'])
    expect(
      (await call('groups.move', { groupRef, anchorRef: base, position: 'before' })).status
    ).toBe('failed')
    expect(
      (await call('groups.move', { groupRef: base, anchorRef: ops, position: 'after' })).status
    ).toBe('failed')
    expect((await call('groups.delete', { groupRef: base })).status).toBe('failed')
    expect(store.getGroups()[0]).toEqual({ id: 'default', name: '常用', order: 0 })
    expect(notify).toHaveBeenCalledTimes(3)
  })

  it('删除非空分组前告知数量和实际默认组名称，保留会话和密文', async () => {
    store.saveGroup({ id: 'default', name: '工作区', order: 0 })
    const result = await call('groups.delete', { groupRef: ops })
    expect(result).toMatchObject({ status: 'ok', data: { moved: 2, groupRef: base } })
    expect(ask.mock.calls[0][0].description).toMatch(/2 个会话.+工作区/)
    expect(store.getConnections().every((s) => s.groupId === 'default')).toBe(true)
    expect(store.getConnections()).toHaveLength(3)
    expect(vault.decryptString).not.toHaveBeenCalled()
    expect(ctx.refs.resolve('group', ops)).toBeUndefined()
  })
})

describe('审批、停用和并发', () => {
  it('预览模式下即使直接分发也不允许写入', async () => {
    ctx.mode = 'preview'
    expect((await call('sessions.delete', { sessionRefs: [a] })).status).toBe('denied')
    expect((await call('groups.rename', { groupRef: ops, name: 'other' })).status).toBe('denied')
    expect(ask).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
  })

  it('确认后若任务已被取消，不能继续保存或连接', async () => {
    ctx.checkpoint = async () => abort.abort()
    await expect(
      call('sessions.create', { host: 'new.test', afterSave: 'connect' })
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(store.getConnections()).toHaveLength(3)
    expect(connect).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
  })

  it.each(['app', 'external'] as const)(
    '等待期间 %s 修改了目录，拒绝已过期的更新',
    async (source) => {
      ask.mockImplementationOnce(async () => {
        if (source === 'app') store.saveConnection({ ...first, name: 'other' })
        else {
          const db = new DatabaseSync(join(directory, DATABASE_FILENAME))
          db.prepare('UPDATE connections SET name=? WHERE id=?').run('other', first.id)
          db.close()
        }
        return []
      })
      const result = await call('sessions.update', { sessionRef: a, patch: { name: 'stale' } })
      expect(result).toMatchObject({ status: 'denied', errorCode: 'BINDING_EXPIRED' })
      expect(store.getConnectionSummary(first.id)?.name).toBe('other')
      expect(notify).not.toHaveBeenCalled()
    }
  )

  it('其它窗口只改变凭据也要撤销原审批，不影响正常窗口尺寸记忆', async () => {
    ask.mockImplementationOnce(async () => {
      store.saveConnection({ ...first, password: 'changed-fixture' })
      return []
    })
    expect((await call('sessions.delete', { sessionRefs: [a] })).status).toBe('denied')
    ask.mockImplementationOnce(async () => {
      store.updateSettings({ windowWidth: 999 })
      return []
    })
    expect(
      (await call('sessions.update', { sessionRef: a, patch: { name: 'renamed' } })).status
    ).toBe('ok')
    expect(store.getSettings()?.windowWidth).toBe(999)
    expect(store.getConnectionSummary(first.id)?.name).toBe('renamed')
  })
})
