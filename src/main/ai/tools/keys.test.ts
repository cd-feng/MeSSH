import type { BrowserWindow } from 'electron'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, describe, afterEach, beforeEach, vi } from 'vitest'
import { StoreService } from '../../services/store.service'
import { createKeyPair } from '../../services/public-key'
import { ConversationRefs } from '../references'
import { keyTools } from './keys'
import { ToolRegistry, type ActionContext, type ActionResult, type Args } from './registry'
import { addCatalogViews } from './catalog-views'
import type { AiDesktop } from './index'

const native = vi.hoisted(() => ({ choose: vi.fn(), save: vi.fn(), write: vi.fn() }))
vi.mock('electron', () => ({
  dialog: { showOpenDialog: native.choose, showSaveDialog: native.save },
  clipboard: { writeText: native.write }
}))

describe('密钥、凭据选择和辅助窗口动作', () => {
  let root: string
  let store: StoreService
  let ctx: ActionContext
  let tools: ToolRegistry
  let keyRef: string
  let sessionRef: string
  const mockWindow = {
    id: 1,
    isDestroyed: () => false,
    isMinimized: () => false,
    show: vi.fn(),
    focus: vi.fn()
  } as unknown as BrowserWindow
  const desktop = {
    notify: vi.fn(),
    window: () => mockWindow,
    openManager: vi.fn(),
    editSession: vi.fn(() => true)
  } as unknown as AiDesktop
  const original = {
    id: 'key',
    name: '图形测试',
    privateKeyRaw: 'fixture-not-shared',
    publicKey: 'ssh-ed25519 abc',
    type: 'ED25519' as const,
    createdAt: 1
  }
  const record = {
    id: 'conn',
    groupId: 'default',
    name: 'demo',
    authType: 'password' as const,
    host: '127.0.0.1',
    port: 22,
    username: 'user',
    password: 'private-test',
    createdAt: 1
  }
  const decrypt = vi.fn(() => {
    throw Error('不得读出明文')
  })
  beforeEach(() => {
    vi.resetAllMocks()
    root = mkdtempSync(join(tmpdir(), 'messh-key-tools-'))
    store = new StoreService(root, {
      isEncryptionAvailable: () => true,
      encryptString: () => Buffer.from('fixture-reference'),
      decryptString: decrypt,
      getSelectedStorageBackend: () => 'gnome_libsecret'
    })
    store.saveKey(original)
    store.saveConnection(record)
    ctx = {
      signal: new AbortController().signal,
      mode: 'confirm',
      operationId: 'x',
      runId: 'r',
      prompt: 'fixture',
      authorize: vi.fn(),
      isAuthorized: () => false,
      onFinish: vi.fn(),
      progress: vi.fn(),
      refs: new ConversationRefs(),
      ui: vi.fn(async () => true),
      checkpoint: async () => {},
      ask: vi.fn(async (req) => req.items?.map((item) => item.id) ?? [])
    }
    const groups = {
      keys: keyTools(store, desktop),
      groups: { description: '', actions: {} },
      sessions: { description: '', actions: {} }
    }
    addCatalogViews(groups, store, desktop)
    tools = new ToolRegistry(groups)
    keyRef = ctx.refs.bind('key', 'key')
    sessionRef = ctx.refs.bind('session', 'conn')
  })
  afterEach(() => {
    store.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })

  async function use(action: string, params: Args = {}, tool = 'keys'): Promise<ActionResult> {
    const args = { action, ...params }
    const spec = tools.lookup(tool, args)
    if (!spec) throw Error('错误测试输入')
    return spec.run(ctx, args)
  }
  it('列表不暴露公私钥，重命名保持引用', async () => {
    const result = await use('list', { includeUsage: true })
    expect(result.data).toMatchObject({ keys: [{ keyRef, name: original.name, usage: 0 }] })
    expect(JSON.stringify(result)).not.toMatch(/fixture-not-shared|ssh-ed25519/)
    expect((await use('rename', { keyRef, name: 'renamed' })).status).toBe('ok')
    expect(store.getKeys()[0].name).toBe('renamed')
    expect(decrypt).not.toHaveBeenCalled()
  })
  it('生成后取消保存公钥保留密钥，支持再次下载', async () => {
    native.save.mockResolvedValueOnce({ canceled: true })
    const created = await use('generate', { name: 'temporary', algorithm: 'ED25519' })
    expect(created.data).toMatchObject({ publicKeySaved: false })
    expect(store.getKeys()).toHaveLength(2)
    const filePath = join(root, 'example.pub')
    native.save.mockResolvedValueOnce({ filePath })
    const saved = await use('public_key', {
      keyRef: (created.data as Args).keyRef,
      destination: 'file'
    })
    expect(saved.status).toBe('ok')
    expect(readFileSync(filePath, 'utf8')).toMatch(/^ssh-ed25519 /)
    expect(JSON.stringify([created, saved])).not.toMatch(/example.pub|ssh-ed25519|PRIVATE KEY/)
  })
  it('本机复制只回传结果', async () => {
    const copied = await use('public_key', { keyRef, destination: 'clipboard' })
    expect(copied.status).toBe('ok')
    expect(native.write).toHaveBeenCalledExactlyOnceWith(original.publicKey)
    expect(JSON.stringify(copied)).not.toContain(original.publicKey)
  })
  it('禁止模型指定导入路径或秘密，只接受本机选择器的文件', async () => {
    expect(tools.lookup('keys', { action: 'import', path: 'other' })).toBeUndefined()
    expect(
      tools.lookup('sessions', {
        action: 'login_options',
        sessionRef,
        mode: 'password_form',
        password: 'anything'
      })
    ).toBeUndefined()
    native.choose.mockResolvedValueOnce({ canceled: true })
    expect((await use('import')).status).toBe('cancelled')
    const file = join(root, 'fixture-name-not-for-model')
    writeFileSync(file, createKeyPair('ED25519').privateKeyRaw)
    native.choose.mockResolvedValueOnce({ filePaths: [file] })
    const result = await use('import')
    expect(result.status).toBe('ok')
    expect(JSON.stringify(result)).not.toMatch(/fixture-name-not-for-model|PRIVATE KEY|ssh-ed25519/)
  })
  it('有引用的密钥禁止删除，取消关联后可以删除', async () => {
    store.saveConnection({ ...record, authType: 'key', password: undefined, keyId: original.id })
    expect((await use('delete', { keyRefs: [keyRef] })).status).toBe('denied')
    expect((await use('login_options', { sessionRef, mode: 'ask' }, 'sessions')).status).toBe('ok')
    expect(decrypt).not.toHaveBeenCalled()
    expect(store.getConnectionSummary(record.id)?.keyId).toBeUndefined()
    expect((await use('delete', { keyRefs: [keyRef] })).status).toBe('ok')
    expect(store.getKeys()).toHaveLength(0)
    expect(ctx.refs.resolve('key', keyRef)).toBeUndefined()
  })
  it('审批期间发生编辑，阻止删除或覆盖', async () => {
    ctx.ask = async () => {
      store.renameKey(original.id, 'different')
      return ['0']
    }
    expect((await use('delete', { keyRefs: [keyRef] })).status).toBe('denied')
    expect(store.getKeys()[0].name).toBe('different')
  })
  it('访问无效窗口引用时不回退到当前窗口', async () => {
    const groupRef = ctx.refs.bind('group', 'default')
    expect((await use('select', { sessionRef }, 'sessions')).status).toBe('ok')
    expect((await use('expand', { groupRefs: [groupRef], expanded: false }, 'groups')).status).toBe(
      'ok'
    )
    expect((await use('refresh', { windowRef: 'stale' }, 'sessions')).status).toBe('denied')
    expect(ctx.ui).toHaveBeenCalledTimes(2)
  })
})
