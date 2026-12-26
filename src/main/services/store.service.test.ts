import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DEFAULT_SETTINGS, type StoredConnection } from '../../shared/store'
import { DATABASE_FILENAME } from './store-database'
import { StoreService, toKeyInfo, type KeyEntity } from './store.service'

const group = { id: 'ops', name: '运维', order: 1 }
const connection: StoredConnection = {
  id: 'c1',
  name: "演示 ' 主机",
  host: 'example.test',
  port: 22,
  username: 'demo',
  authType: 'password',
  password: 'test-password-仅用于测试',
  groupId: 'default',
  color: '#aabbcc',
  createdAt: 10
}
const key: KeyEntity = {
  id: 'k1',
  name: '部署密钥',
  type: 'ED25519',
  publicKey: 'public',
  privateKeyRaw: 'test-private-key-仅用于测试',
  remark: '备注',
  createdAt: 3
}

// 隔离系统密钥库，测试只把不透明的引用交给 SQLite。
function testStorage(): {
  isEncryptionAvailable: Mock<() => boolean>
  getSelectedStorageBackend: () => 'gnome_libsecret'
  encryptString: Mock<(value: string) => Buffer>
  decryptString: Mock<(buffer: Buffer) => string>
} {
  const values = new Map<string, string>()
  return {
    isEncryptionAvailable: vi.fn(() => true),
    getSelectedStorageBackend: () => 'gnome_libsecret' as const,
    encryptString: vi.fn((value: string) => {
      const id = 'test-reference-' + values.size
      values.set(id, value)
      return Buffer.from(id)
    }),
    decryptString: vi.fn((buffer: Buffer) => {
      const value = values.get(buffer.toString())
      if (value === undefined) throw new Error('未知的测试凭据')
      return value
    })
  }
}

describe('SQLite 配置存储', () => {
  let dir: string
  let store: StoreService
  let storage: ReturnType<typeof testStorage>
  const restart = (): void => {
    store.close()
    store = new StoreService(dir, storage)
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'messh-store-'))
    storage = testStorage()
    store = new StoreService(dir, storage)
  })
  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('旧配置不参与新库初始化，重开不会覆盖默认分组的改名', () => {
    store.close()
    rmSync(join(dir, DATABASE_FILENAME))
    const legacy = join(dir, 'messh-config.enc')
    writeFileSync(legacy, 'untouched')
    store = new StoreService(dir, storage)
    expect(store.getGroups()).toEqual([{ id: 'default', name: '默认分组', order: 0 }])
    expect(store.getConnections()).toEqual([])
    expect(store.getSettings()).toBeNull()
    store.saveGroup({ id: 'default', name: '常用', order: 9 })
    store.deleteGroup('default')
    restart()
    expect(store.getGroups()).toEqual([{ id: 'default', name: '常用', order: 0 }])
    expect(readFileSync(legacy, 'utf8')).toBe('untouched')
  })

  it('密码与私钥连接、密钥及偏好可重开，数据库不会写入任何凭据原文', () => {
    const viaKey: StoredConnection = {
      ...connection,
      id: 'c2',
      password: undefined,
      authType: 'key',
      keyId: key.id,
      passphrase: 'passphrase-for-test'
    }
    store.saveKey(key)
    store.saveConnection(connection)
    store.saveConnection(viaKey)
    store.updateSettings({
      theme: 'nord',
      rememberWindowSize: true,
      cursorBlink: false,
      fontSize: 17
    })
    store.updateSettings({ windowWidth: 1280, windowHeight: 900 })
    store.updateSettings({ scrollback: 20000 })
    restart()
    expect(store.getConnections()).toEqual([connection, viaKey])
    expect(store.getKeyWithPrivate(key.id)).toEqual(key)
    expect(store.getSettings()).toEqual({
      ...DEFAULT_SETTINGS,
      theme: 'nord',
      rememberWindowSize: true,
      fontSize: 17,
      cursorBlink: false,
      windowWidth: 1280,
      windowHeight: 900,
      scrollback: 20000
    })
    const raw = readFileSync(join(dir, DATABASE_FILENAME))
    expect(raw.subarray(0, 15).toString()).toBe('SQLite format 3')
    for (const secret of [connection.password!, viaKey.passphrase!, key.privateKeyRaw]) {
      expect(raw.includes(Buffer.from(secret))).toBe(false)
    }
  })

  it('编辑、拖拽跨组、删除分组均保留最近连接时间，拖拽不触碰密文', () => {
    store.saveGroup(group)
    store.saveConnection(connection)
    store.saveConnection({ ...connection, id: 'c2', host: 'second.test' })
    store.updateLastConnected(connection.host, connection.port, connection.username)
    store.saveConnection({ ...connection, name: '修改名称' })
    const calls = storage.encryptString.mock.calls.length
    store.saveConnectionOrder([{ id: 'c2' }, { id: 'c1', groupId: 'ops' }])
    expect(storage.encryptString).toHaveBeenCalledTimes(calls)
    expect(storage.decryptString).not.toHaveBeenCalled()
    restart()
    expect(store.getConnections().map((c) => c.id)).toEqual(['c2', 'c1'])
    expect(store.getConnection('c1')).toMatchObject({
      name: '修改名称',
      groupId: 'ops',
      lastConnectedAt: expect.any(Number)
    })
    expect(store.getConnection('c2')?.lastConnectedAt).toBeUndefined()
    store.deleteGroup(group.id)
    expect(store.getConnection('c1')?.groupId).toBe('default')
    store.deleteConnection('c1')
    expect(store.getConnection('c1')).toBeUndefined()
  })

  it('批量排序中途外键失败时回滚全部修改，拒绝重复或过期快照', () => {
    store.saveGroup(group)
    store.saveConnection(connection)
    store.saveConnection({ ...connection, id: 'c2' })
    expect(() =>
      store.saveConnectionOrder([
        { id: 'c2', groupId: 'ops' },
        { id: 'c1', groupId: 'missing' }
      ])
    ).toThrow()
    expect(() => store.saveConnectionOrder([{ id: 'c1' }, { id: 'c1' }])).toThrow()
    expect(() => store.saveConnectionOrder([{ id: 'c1' }])).toThrow()
    expect(() => store.saveConnectionOrder([{ id: 'c2' }, { id: 'missing' }])).toThrow()
    restart()
    expect(store.getConnections()).toEqual([connection, { ...connection, id: 'c2' }])
  })

  it('分组排序只修改顺序，默认分组固定在首位', () => {
    store.saveGroup(group)
    store.saveGroup({ id: 'other', name: '其他', order: 2 })
    store.saveGroupOrder(['default', 'other', 'ops'])
    expect(() => store.saveGroupOrder(['other', 'default', 'ops'])).toThrow()
    expect(() => store.saveGroupOrder(['default', 'ops', 'missing'])).toThrow()
    restart()
    expect(store.getGroups().map((g) => [g.id, g.order])).toEqual([
      ['default', 0],
      ['other', 1],
      ['ops', 2]
    ])
  })

  it('密钥列表不查询私钥，引用中的密钥不会被删除，切换认证后清除旧凭据', () => {
    store.saveKey(key)
    expect(store.getKeys()).toEqual([toKeyInfo(key)])
    expect(store.getKeys()[0]).not.toHaveProperty('privateKeyRaw')
    expect(storage.decryptString).not.toHaveBeenCalled()
    store.saveConnection({
      ...connection,
      authType: 'key',
      keyId: key.id,
      passphrase: 'test phrase'
    })
    expect(store.getConnection(connection.id)).not.toHaveProperty('password')
    expect(() => store.deleteKey(key.id)).toThrow('密钥正在使用')
    store.saveConnection(connection)
    expect(store.getConnection(connection.id)).toEqual(connection)
    store.deleteKey(key.id)
    expect(store.getKeyWithPrivate(key.id)).toBeUndefined()
  })

  it('系统加密不可用时拒绝保存凭据，原值不变，非敏感偏好仍可写入', () => {
    store.saveConnection(connection)
    storage.isEncryptionAvailable.mockReturnValue(false)
    expect(() => store.saveConnection({ ...connection, password: 'replacement' })).toThrow(
      '系统密钥库'
    )
    expect(() => store.saveKey(key)).toThrow('系统密钥库')
    expect(() => store.getConnection(connection.id)).toThrow('系统密钥库')
    store.updateSettings({ theme: 'light' })
    storage.isEncryptionAvailable.mockReturnValue(true)
    expect(store.getConnection(connection.id)).toEqual(connection)
    expect(store.getKeys()).toEqual([])
    expect(store.getSettings()?.theme).toBe('light')
  })

  it('约束错误不会覆盖有效设置，参数绑定保留带引号的主机名', () => {
    store.updateSettings({ theme: 'dark' })
    expect(() => store.updateSettings({ scrollback: 1.5 })).toThrow()
    expect(store.getSettings()).toEqual({ ...DEFAULT_SETTINGS, theme: 'dark' })
    store.saveConnection(connection)
    expect(() => store.saveConnection({ ...connection, port: 65536 })).toThrow()
    expect(store.getConnection('c1')).toEqual(connection)
  })

  it('遇到更高版本的数据库停止打开并保留原数据', () => {
    store.saveGroup(group)
    store.close()
    const path = join(dir, DATABASE_FILENAME)
    const db = new DatabaseSync(path)
    db.exec('PRAGMA user_version = 99')
    db.close()
    expect(() => new StoreService(dir, storage)).toThrow('数据库版本')
    const check = new DatabaseSync(path, { readOnly: true })
    try {
      expect(check.prepare('PRAGMA user_version').get()?.user_version).toBe(99)
      expect(
        check.prepare('SELECT name FROM connection_groups WHERE id=?').get(group.id)?.name
      ).toBe(group.name)
    } finally {
      check.close()
    }
  })
})
