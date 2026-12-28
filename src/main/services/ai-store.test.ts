import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import {
  DEFAULT_AI_CONFIG,
  type AiAuditEntry,
  type AiConfigChange,
  type AiConversation
} from '../../shared/ai'
import { DATABASE_FILENAME } from './store-database'
import { StoreService } from './store.service'

// 所有数据库和密钥均为一次性测试数据。系统密钥库仅用内存表模拟。
const key = 'fixture-key-123'
const profile: AiConfigChange = {
  ...DEFAULT_AI_CONFIG,
  enabled: true,
  model: 'local-fixture',
  baseUrl: 'https://gateway.test/v1',
  apiKey: key
}

function testVault(): {
  isEncryptionAvailable: Mock<() => boolean>
  getSelectedStorageBackend: () => 'gnome_libsecret'
  encryptString: Mock<(value: string) => Buffer>
  decryptString: Mock<(value: Buffer) => string>
} {
  const references = new Map<string, string>()
  return {
    isEncryptionAvailable: vi.fn(() => true),
    getSelectedStorageBackend: () => 'gnome_libsecret' as const,
    encryptString: vi.fn((value: string) => {
      const ref = 'fixture-' + references.size
      references.set(ref, value)
      return Buffer.from(ref)
    }),
    decryptString: vi.fn((value: Buffer) => {
      const secret = references.get(value.toString())
      if (!secret) throw new Error('无法解密测试数据')
      return secret
    })
  }
}

let dir: string
let path: string
let store: StoreService
let vault: ReturnType<typeof testVault>

function restart(): void {
  store.close()
  store = new StoreService(dir, vault)
}

function withDb(fn: (db: DatabaseSync) => void, file = path): void {
  const db = new DatabaseSync(file, { readOnly: file !== path })
  try {
    fn(db)
  } finally {
    db.close()
  }
}

function backups(): string[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.bak'))
    .map((name) => join(dir, name))
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'messh-ai-store-'))
  path = join(dir, DATABASE_FILENAME)
  vault = testVault()
  store = new StoreService(dir, vault)
})

afterEach(() => {
  vi.restoreAllMocks()
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('AI 配置与密钥', () => {
  it('升级协议列保留旧配置并默认 Chat Completions', () => {
    store.saveAiConfig(profile)
    store.close()
    withDb((db) => db.exec('ALTER TABLE ai_config DROP COLUMN protocol'))
    restart()
    expect(store.resolveAiConfig()).toMatchObject({ protocol: 'openai-completions', apiKey: key })
    expect(backups()).toEqual([])
  })
  it('相同地址可切换两种 OpenAI 协议，切换鉴权协议时必须重新绑定密钥', () => {
    const config = store.saveAiConfig(profile)
    const next = store.saveAiConfig({ ...config, protocol: 'openai-responses' })
    restart()
    expect(store.resolveAiConfig()).toMatchObject({ protocol: 'openai-responses', apiKey: key })
    expect(() => store.resolveAiConfig({ ...next, protocol: 'google-vertex' })).toThrow()
    expect(() => store.saveAiConfig({ ...next, protocol: 'anthropic-messages' })).toThrow()
    const updated = store.saveAiConfig({
      ...next,
      protocol: 'anthropic-messages',
      apiKey: 'another-synthetic'
    })
    expect(updated).not.toHaveProperty('apiKey')
    expect(store.resolveAiConfig().apiKey).toBe('another-synthetic')
    withDb((db) => db.exec("UPDATE ai_config SET protocol='pi-messages'"))
    expect(() => store.resolveAiConfig()).toThrow(/密钥|Key/)
  })
  it('拒绝不认识的协议，兼容旧版未指定协议的请求', () => {
    const legacy = { ...profile } as Partial<AiConfigChange>
    delete legacy.protocol
    expect(store.resolveAiConfig(legacy as AiConfigChange).protocol).toBe('openai-completions')
    expect(() =>
      store.saveAiConfig({ ...profile, protocol: 'custom' as AiConfigChange['protocol'] })
    ).toThrow(/协议/)
  })
  it('新库默认关闭，普通偏好、配置摘要和备份都不泄露凭据', () => {
    expect(store.getAiConfig()).toEqual(DEFAULT_AI_CONFIG)
    expect(store.resolveAiConfig()).not.toHaveProperty('apiKey')
    expect(backups()).toEqual([])
    store.updateSettings({ theme: 'sakura' })
    expect(store.saveAiConfig(profile)).toMatchObject({ enabled: true, hasKey: true, revision: 1 })
    restart()
    expect(store.getAiConfig()).not.toHaveProperty('apiKey')
    expect(JSON.stringify(store.getSettings())).not.toContain('ai')
    expect(store.getSettings()?.theme).toBe('sakura')
    expect(vault.decryptString).not.toHaveBeenCalled()
    expect(readFileSync(path).includes(Buffer.from(key))).toBe(false)
    expect(store.resolveAiConfig()).toMatchObject({ model: 'local-fixture', apiKey: key })
    expect(store.resolveAiConfig()).not.toHaveProperty('revision')
    expect(backups()).toEqual([])
  })

  it('在同一规范地址保留密文，无需解密即可切换模式或修改模型', () => {
    const first = store.saveAiConfig(profile)
    vault.isEncryptionAvailable.mockReturnValue(false)
    const next = store.saveAiConfig({
      ...first,
      model: 'other',
      mode: 'full',
      confirmCommands: ['rm', 'sudo', 'mkdir'],
      baseUrl: first.baseUrl + '/chat/completions/'
    })
    expect(next).toMatchObject({
      revision: 2,
      hasKey: true,
      model: 'other',
      baseUrl: first.baseUrl,
      mode: 'full',
      confirmCommands: ['rm', 'sudo', 'mkdir']
    })
    expect(vault.decryptString).not.toHaveBeenCalled()
    expect(vault.encryptString).toHaveBeenCalledTimes(1)
    expect(() => store.resolveAiConfig()).toThrow('密钥库')
    vault.isEncryptionAvailable.mockReturnValue(true)
    expect(store.resolveAiConfig().apiKey).toBe(key)
    expect(() => store.saveAiConfig(first)).toThrow('已变化')
    expect(() => store.resolveAiConfig(first)).toThrow('已变化')

    const quick = store.saveAiQuick({ model: 'gpt-5', reasoning: 'high', mode: 'readonly' })
    expect(quick).toMatchObject({
      model: 'gpt-5',
      reasoning: 'high',
      mode: 'readonly',
      hasKey: true,
      revision: 3
    })
    expect(() => store.saveAiQuick({ model: '   ' })).toThrow()
    expect(() => store.saveAiQuick({ reasoning: 'invalid' as never })).toThrow()
  })

  it('临时列表和连接测试可使用禁用状态、新 Key 或未选模型的草稿，不持久化', () => {
    expect(store.resolveAiConfig({ ...profile, enabled: false, model: '' })).toMatchObject({
      apiKey: key,
      model: ''
    })
    expect(store.getAiConfig()).toEqual(DEFAULT_AI_CONFIG)
    expect(vault.encryptString).not.toHaveBeenCalled()
    const saved = store.saveAiConfig(profile)
    expect(
      store.resolveAiConfig({ ...saved, baseUrl: 'https://elsewhere.test/v1', apiKey: 'other' })
        .apiKey
    ).toBe('other')
    expect(store.resolveAiConfig({ ...saved, enabled: false })).toMatchObject({ apiKey: key })
    expect(store.getAiConfig()).toEqual(saved)
  })

  it('无密钥模式不解密，替换与清除均为显式操作', () => {
    const saved = store.saveAiConfig(profile)
    const disabled = store.saveAiConfig({ ...saved, enabled: false })
    expect(store.resolveAiConfig()).not.toHaveProperty('apiKey')
    expect(store.resolveAiConfig({ ...disabled, auth: 'none' })).not.toHaveProperty('apiKey')
    expect(vault.decryptString).not.toHaveBeenCalled()
    const replaced = store.saveAiConfig({ ...disabled, enabled: true, apiKey: 'new-test-key' })
    expect(store.resolveAiConfig().apiKey).toBe('new-test-key')
    const cleared = store.saveAiConfig({
      ...replaced,
      baseUrl: 'http://localhost:11434/v1',
      auth: 'none',
      apiKey: null
    })
    expect(cleared.hasKey).toBe(false)
    restart()
    expect(store.resolveAiConfig()).not.toHaveProperty('apiKey')
    withDb((db) => expect(db.prepare('SELECT api_key FROM ai_config').get()?.api_key).toBeNull())
  })

  it.each(['https://elsewhere.test/v1', 'https://gateway.test/v2', 'https://gateway.test:4000/v1'])(
    '草稿与保存均禁止旧密钥跟随地址变化至 %s',
    (baseUrl) => {
      const saved = store.saveAiConfig(profile)
      expect(() => store.resolveAiConfig({ ...saved, baseUrl })).toThrow('接口地址已变化')
      expect(() => store.saveAiConfig({ ...saved, baseUrl })).toThrow('接口地址已变化')
      expect(store.getAiConfig()).toEqual(saved)
      expect(vault.decryptString).not.toHaveBeenCalled()
    }
  )

  it('更改公开地址不能重新绑定密文，接口和密钥库报错不包含敏感原文', () => {
    const original = store.saveAiConfig(profile)
    vault.encryptString.mockImplementationOnce(() => {
      throw new Error(key)
    })
    expect(() => store.saveAiConfig({ ...original, apiKey: 'replacement' })).toThrow(
      '系统密钥库不可用，未保存 AI 配置。'
    )
    expect(store.resolveAiConfig().apiKey).toBe(key)
    withDb((db) => db.exec("UPDATE ai_config SET base_url='https://elsewhere.test/v1'"))
    expect(() => store.resolveAiConfig()).toThrow('无法读取此地址')
    vault.decryptString.mockImplementationOnce(() => {
      throw new Error(key)
    })
    expect(() => store.resolveAiConfig()).toThrow(
      '无法读取此地址的 API Key，请检查系统密钥库或重新输入。'
    )
  })

  it('saveAiMode 可单独切换模式并保留加密密钥，拒绝非法模式', () => {
    store.saveAiConfig(profile)
    vault.isEncryptionAvailable.mockReturnValue(false)
    const full = store.saveAiMode('full')
    expect(full).toMatchObject({ mode: 'full', hasKey: true, revision: 2 })
    expect(vault.decryptString).not.toHaveBeenCalled()
    expect(() => store.saveAiMode('other' as 'full')).toThrow(/执行模式/)
    vault.isEncryptionAvailable.mockReturnValue(true)
    expect(store.resolveAiConfig().apiKey).toBe(key)
  })

  it('升级受限命令列并兼容旧版执行模式值', () => {
    store.saveAiConfig({ ...profile, mode: 'full', confirmCommands: ['rm', 'sudo'] })
    store.close()
    withDb((db) => {
      db.exec('ALTER TABLE ai_config DROP COLUMN confirm_commands')
      db.exec("UPDATE ai_config SET mode='confirm'")
    })
    restart()
    expect(store.getAiConfig()).toMatchObject({
      mode: 'readonly',
      confirmCommands: DEFAULT_AI_CONFIG.confirmCommands
    })
    withDb((db) => db.exec("UPDATE ai_config SET mode='auto'"))
    expect(store.getAiConfig().mode).toBe('full')
    withDb((db) => db.exec("UPDATE ai_config SET mode='preview'"))
    expect(store.getAiConfig().mode).toBe('readonly')
  })

  it.each([
    { baseUrl: 'https://operator@api.test/v1' },
    { baseUrl: 'https://api.test/v1?token=fixture' },
    { baseUrl: 'http://private.test/v1' },
    { baseUrl: '' },
    { model: '  ' },
    { mode: 'other' },
    { confirmCommands: ['rm -rf'] },
    { confirmCommands: 'rm' },
    { reasoning: 'bad' },
    { auth: 'password' },
    { apiKey: null },
    { apiKey: '' },
    { apiKey: 'bad\nkey' },
    { enabled: 1 },
    { allowInsecureHttp: 'yes' }
  ])('拒绝无效参数且不落盘（%#）', (patch) => {
    expect(() => store.saveAiConfig({ ...profile, ...patch } as AiConfigChange)).toThrow()
    expect(store.getAiConfig()).toEqual(DEFAULT_AI_CONFIG)
    expect(vault.encryptString).not.toHaveBeenCalled()
  })
})

describe('AI 最小操作记录', () => {
  const item: AiAuditEntry = {
    operationId: 'op-1',
    runId: 'r-1',
    tool: 'terminal_input',
    action: 'run',
    targetRef: 't_1',
    status: 'running',
    at: Date.now()
  }

  it('只保存允许字段并幂等结算，迟到的旧事件不能覆盖终态', () => {
    const withExtra = {
      ...item,
      command: 'fixture-sensitive-command',
      output: 'fixture-sensitive-output'
    }
    store.saveAiOperation(withExtra)
    store.saveAiOperation({ ...item, runId: 'other', status: 'ok' })
    expect(store.listAiOperations()).toEqual([item])
    const done: AiAuditEntry = { ...item, status: 'failed', exitCode: 2 }
    store.saveAiOperation(done)
    store.saveAiOperation(item)
    store.saveAiOperation({ ...item, status: 'ok' })
    restart()
    expect(store.listAiOperations()).toEqual([done])
    expect(readFileSync(path).includes(Buffer.from('fixture-sensitive'))).toBe(false)
    expect(() => store.saveAiOperation({ ...item, targetRef: 'user@host.test' })).toThrow()
    expect(() => store.saveAiOperation({ ...item, action: 'echo sample' })).toThrow()
  })

  it('取消与拒绝不会被重放，异常退出后仅将悬挂的动作标为未知', () => {
    store.saveAiOperation(item)
    store.saveAiOperation({ ...item, operationId: 'op-2', status: 'cancelled' })
    store.saveAiOperation({ ...item, operationId: 'op-3', status: 'denied' })
    restart()
    expect(store.listAiOperations(2).map((row) => row.status)).toEqual(['denied', 'cancelled'])
    expect(store.listAiOperations()[2].status).toBe('unknown')
    expect(store.listAiOperations(0)).toEqual([])
    expect(() => store.listAiOperations(-1)).toThrow('条数')
  })

  it('自动清除超过 7 天记录，同一毫秒也仅保留最近 1000 条', () => {
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    withDb((db) =>
      db
        .prepare(
          `
      WITH RECURSIVE seq(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM seq WHERE n<1008)
      INSERT INTO ai_operations (operation_id,run_id,tool,action,status,at)
      SELECT 'record-'||n,'r','app','open','ok',? FROM seq
    `
        )
        .run(now)
    )
    store.saveAiOperation({ ...item, at: now })
    expect(store.listAiOperations(1500)).toHaveLength(1000)
    expect(store.listAiOperations(1500).at(-1)?.operationId).toBe('record-10')
    clock.mockReturnValue(now + 7 * 24 * 60 * 60 * 1000)
    expect(store.listAiOperations()).toEqual([])
    withDb((db) => expect(db.prepare('SELECT COUNT(*) AS n FROM ai_operations').get()?.n).toBe(0))
  })
})

describe('AI 对话记录 SQLite 持久化', () => {
  const sample: AiConversation = {
    id: 'conv-1',
    title: '排查 Docker 状态',
    updatedAt: 1_700_000_000_000,
    entries: [
      {
        kind: 'message',
        role: 'user',
        id: 'm1',
        text: '帮我看下 Docker 状态',
        attachments: [{ id: 'att_1', name: 'nginx.conf', size: 128 }],
        at: 1_700_000_000_001
      },
      {
        kind: 'step',
        operationId: 'op-1',
        runId: 'run-1',
        tool: 'terminal',
        action: 'run',
        title: '执行终端命令',
        status: 'ok',
        summary: '已执行',
        exitCode: 0,
        at: 1_700_000_000_002
      },
      {
        kind: 'message',
        role: 'assistant',
        id: 'm2',
        text: '### 容器状态\n- **nginx**：运行中',
        at: 1_700_000_000_003
      }
    ]
  }

  it('保存、更新与删除对话均持久化到 SQLite，重启后完整恢复且可继续追加', () => {
    store.saveAiConversation(sample)
    restart()
    expect(store.listAiConversations()).toEqual([sample])

    const updated: AiConversation = {
      ...sample,
      updatedAt: sample.updatedAt + 1000,
      entries: [
        ...sample.entries,
        {
          kind: 'message',
          role: 'user',
          id: 'm3',
          text: '再看看磁盘空间',
          at: sample.updatedAt + 1000
        }
      ]
    }
    store.saveAiConversation(updated)
    restart()
    expect(store.listAiConversations()).toEqual([updated])

    store.deleteAiConversation(sample.id)
    restart()
    expect(store.listAiConversations()).toEqual([])

    store.saveAiConversation(sample)
    store.saveAiConversation({ ...sample, id: 'conv-2', updatedAt: sample.updatedAt + 2000 })
    store.clearAiConversations()
    restart()
    expect(store.listAiConversations()).toEqual([])
  })

  it('升级旧版 v3 库自动补建 ai_conversations 表，不生成备份快照', () => {
    store.close()
    withDb((db) => db.exec('DROP TABLE ai_conversations'))
    restart()
    expect(backups()).toEqual([])
    store.saveAiConversation(sample)
    restart()
    expect(store.listAiConversations()).toEqual([sample])
  })

  it('重启后自动将未结算的 running 步骤转为 unknown，并跳过损坏行', () => {
    store.saveAiConversation({
      ...sample,
      entries: [
        {
          kind: 'step',
          operationId: 'op-stuck',
          runId: 'run-2',
          tool: 'terminal',
          action: 'run',
          title: '执行终端命令',
          status: 'running',
          summary: '正在处理',
          at: 1_700_000_000_100
        }
      ]
    })
    withDb((db) =>
      db
        .prepare(
          "INSERT INTO ai_conversations (id, title, entries, updated_at) VALUES ('corrupt', '坏数据', '{bad-json', 1700000000200)"
        )
        .run()
    )
    restart()
    const list = store.listAiConversations()
    expect(list).toHaveLength(1)
    expect(list[0].id).toBe('conv-1')
    expect(list[0].entries[0]).toMatchObject({
      kind: 'step',
      status: 'unknown',
      summary: '上次会话异常中断'
    })
  })

  it('超过 50 条对话时按最近更新时间自动裁剪旧记录', () => {
    for (let i = 0; i < 55; i++) {
      store.saveAiConversation({
        id: `conv-${i}`,
        title: `对话 ${i}`,
        updatedAt: 1_700_000_000_000 + i,
        entries: []
      })
    }
    restart()
    const list = store.listAiConversations()
    expect(list).toHaveLength(50)
    expect(list[0].id).toBe('conv-54')
    expect(list.at(-1)?.id).toBe('conv-5')
  })
})

describe('版本 3 迁移与回退快照', () => {
  it('备份失败时不迁移或遗留空快照，修复后可以重试', () => {
    store.updateSettings({ fontSize: 19 })
    store.close()
    withDb((db) =>
      db.exec('DROP TABLE ai_config; DROP TABLE ai_operations; PRAGMA user_version=2;')
    )
    const prepare = DatabaseSync.prototype.prepare
    const intercept = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (
      this: DatabaseSync,
      sql: string
    ) {
      if (sql.startsWith('VACUUM')) throw new Error('模拟备份失败')
      return prepare.call(this, sql)
    })
    expect(() => restart()).toThrow('模拟备份失败')
    intercept.mockRestore()
    expect(backups()).toEqual([])
    withDb((db) => expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(2))
    restart()
    expect(store.getSettings()?.fontSize).toBe(19)
    expect(backups()).toHaveLength(1)
  })

  it.each([1, 2])(
    'v%i → v3 统一事务迁移。WAL 中已提交的设置与凭据可从原版本快照恢复',
    (version) => {
      store.saveConnection({
        id: 'saved',
        name: 'fixture',
        username: 'demo',
        host: 'unit.test',
        port: 22,
        createdAt: 1,
        authType: 'password',
        password: key
      })
      store.updateSettings({ theme: 'sakura', rememberWindowSize: false, fontSize: 17 })
      store.close()
      withDb((db) => {
        db.exec('DROP TABLE ai_config; DROP TABLE ai_operations;')
        if (version === 1)
          db.exec(
            'ALTER TABLE settings DROP COLUMN window_x;ALTER TABLE settings DROP COLUMN window_y;ALTER TABLE settings DROP COLUMN window_maximized;'
          )
        db.exec(
          'PRAGMA user_version=' +
            version +
            ';PRAGMA journal_mode=WAL;UPDATE settings SET font_size=18;'
        )
        restart()
        expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(3)
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      })
      const [backup] = backups()
      expect(backup).toContain('before-v3-from-v' + version)
      expect(vault.decryptString).not.toHaveBeenCalled()
      if (process.platform !== 'win32') expect(statSync(backup).mode & 0o077).toBe(0)
      expect(readFileSync(backup).includes(Buffer.from(key))).toBe(false)
      withDb((db) => {
        expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(version)
        expect(db.prepare('SELECT font_size FROM settings').get()?.font_size).toBe(18)
        expect(db.prepare('SELECT password FROM connections').get()?.password).toBeInstanceOf(
          Uint8Array
        )
        expect(
          db.prepare("SELECT name FROM sqlite_master WHERE name='ai_config'").get()
        ).toBeUndefined()
      }, backup)
      expect(store.getSettings()).toMatchObject({ fontSize: 18, rememberWindowSize: version === 1 })
      expect(store.getConnection('saved')?.password).toBe(key)
      expect(store.getAiConfig()).toEqual(DEFAULT_AI_CONFIG)
      restart()
      expect(backups()).toEqual([backup])
    }
  )

  it('建表中途失败整笔回滚，v1 原表未变且保留可用备份', () => {
    store.updateSettings({ rememberWindowSize: false })
    store.close()
    withDb((db) =>
      db.exec(`
      DROP TABLE ai_config;
      ALTER TABLE settings DROP COLUMN window_x;
      ALTER TABLE settings DROP COLUMN window_y;
      ALTER TABLE settings DROP COLUMN window_maximized;
      PRAGMA user_version = 1;
    `)
    )
    expect(() => restart()).toThrow()
    expect(backups()).toHaveLength(1)
    withDb((db) => {
      expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(1)
      expect(db.prepare('SELECT * FROM settings').get()).not.toHaveProperty('window_x')
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE name='ai_config'").get()
      ).toBeUndefined()
    })
  })
})
