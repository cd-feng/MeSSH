import { randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, openSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  DEFAULT_AI_CONFIRM_COMMANDS,
  DEFAULT_AI_READ_ONLY_COMMANDS
} from '../../shared/ai-commands'
import {
  DEFAULT_MAX_CONTEXT_TOKENS,
  DEFAULT_MAX_TOOL_CALLS,
  DEFAULT_STREAM_RETRIES,
  MAX_MAX_CONTEXT_TOKENS,
  MAX_MAX_TOOL_CALLS,
  MAX_STREAM_RETRIES,
  MIN_MAX_CONTEXT_TOKENS,
  MIN_MAX_TOOL_CALLS
} from '../../shared/ai'

const DATABASE_FILENAME = 'messh.sqlite3'
const DEFAULT_CONFIRM_COMMANDS_SQL = JSON.stringify(DEFAULT_AI_CONFIRM_COMMANDS)
const readOnlyColumn = `read_only_commands TEXT NOT NULL DEFAULT '${JSON.stringify(DEFAULT_AI_READ_ONLY_COMMANDS)}'`
const retriesColumn = `stream_retries INTEGER NOT NULL DEFAULT ${DEFAULT_STREAM_RETRIES}
  CHECK (stream_retries BETWEEN 0 AND ${MAX_STREAM_RETRIES})`
const maxContextColumn = `max_context_tokens INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_CONTEXT_TOKENS}
  CHECK (max_context_tokens BETWEEN ${MIN_MAX_CONTEXT_TOKENS} AND ${MAX_MAX_CONTEXT_TOKENS})`
const maxToolCallsColumn = `max_tool_calls INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_TOOL_CALLS}
  CHECK (max_tool_calls BETWEEN ${MIN_MAX_TOOL_CALLS} AND ${MAX_MAX_TOOL_CALLS})`

// 只在空库中初始化，建表、默认分组和版本号一起提交。
const schema = `
  CREATE TABLE connection_groups (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    sort_order INTEGER NOT NULL
  ) STRICT;
  INSERT INTO connection_groups VALUES ('default', '默认分组', 0);

  CREATE TABLE ssh_keys (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('RSA', 'ED25519')),
    public_key TEXT NOT NULL,
    private_key BLOB NOT NULL,
    remark TEXT,
    created_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE connections (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    host TEXT NOT NULL,
    port INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
    username TEXT NOT NULL,
    auth_type TEXT NOT NULL CHECK (auth_type IN ('password', 'key')),
    password BLOB,
    key_id TEXT REFERENCES ssh_keys(id) ON DELETE RESTRICT,
    passphrase BLOB,
    group_id TEXT NOT NULL DEFAULT 'default' REFERENCES connection_groups(id) ON DELETE SET DEFAULT,
    color TEXT,
    last_connected_at INTEGER,
    created_at INTEGER NOT NULL,
    sort_order INTEGER NOT NULL,
    CHECK ((auth_type = 'key' AND key_id IS NOT NULL AND password IS NULL)
        OR (auth_type = 'password' AND key_id IS NULL AND passphrase IS NULL))
  ) STRICT;
  CREATE INDEX connections_order ON connections(sort_order);
  CREATE INDEX connections_target ON connections(host, port, username);

  CREATE TABLE settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    font_size REAL NOT NULL,
    scrollback INTEGER NOT NULL,
    cursor_blink INTEGER NOT NULL CHECK (cursor_blink IN (0, 1)),
    connection_timeout REAL NOT NULL,
    keepalive_interval REAL NOT NULL,
    remember_window_size INTEGER NOT NULL CHECK (remember_window_size IN (0, 1)),
    window_width INTEGER,
    window_height INTEGER,
    window_x INTEGER,
    window_y INTEGER,
    window_maximized INTEGER NOT NULL DEFAULT 0 CHECK (window_maximized IN (0, 1)),
    theme TEXT,
    auto_check_updates INTEGER NOT NULL DEFAULT 1 CHECK (auto_check_updates IN (0, 1)),
    skipped_update_version TEXT,
    server_monitor_enabled INTEGER NOT NULL DEFAULT 1 CHECK (server_monitor_enabled IN (0, 1)),
    server_monitor_interval INTEGER NOT NULL DEFAULT 1 CHECK (server_monitor_interval IN (1, 2, 5))
  ) STRICT;
`

// v1 的窗口记忆默认关闭。升级后一次性启用，后续遵循用户的开关。
const migrateWindows = `
  ALTER TABLE settings ADD COLUMN window_x INTEGER;
  ALTER TABLE settings ADD COLUMN window_y INTEGER;
  ALTER TABLE settings ADD COLUMN window_maximized INTEGER NOT NULL DEFAULT 0 CHECK (window_maximized IN (0, 1));
  UPDATE settings SET remember_window_size = 1;
`

const aiConversationsSchema = `
  CREATE TABLE IF NOT EXISTS ai_conversations (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    entries TEXT NOT NULL,
    context TEXT,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS ai_conversations_updated ON ai_conversations(updated_at DESC);
`

const aiSchema = `
  CREATE TABLE ai_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    protocol TEXT NOT NULL DEFAULT 'openai-completions',
    base_url TEXT NOT NULL,
    model TEXT NOT NULL,
    reasoning TEXT NOT NULL,
    mode TEXT NOT NULL,
    confirm_commands TEXT NOT NULL DEFAULT '${DEFAULT_CONFIRM_COMMANDS_SQL}',
    ${readOnlyColumn},
    ${retriesColumn},
    ${maxContextColumn},
    ${maxToolCallsColumn},
    auth TEXT NOT NULL CHECK (auth IN ('none', 'key')),
    allow_insecure_http INTEGER NOT NULL CHECK (allow_insecure_http IN (0, 1)),
    api_key BLOB,
    revision INTEGER NOT NULL CHECK (revision > 0)
  ) STRICT;

  CREATE TABLE ai_operations (
    operation_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    tool TEXT NOT NULL,
    action TEXT NOT NULL,
    target_ref TEXT,
    status TEXT NOT NULL CHECK (status IN ('running','ok','partial','denied','failed','cancelled','unknown')),
    at INTEGER NOT NULL,
    exit_code INTEGER
  ) STRICT;
  CREATE INDEX ai_operations_time ON ai_operations(at DESC);
${aiConversationsSchema}
  PRAGMA user_version = 3;
`

export function transaction(db: DatabaseSync, write: () => void): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    write()
    db.exec('COMMIT')
  } catch (error) {
    // SQLite 在磁盘已满等情况下可能已经自动回滚。
    // 较早的 Node 22 未暴露 isTransaction。
    if (db.isTransaction !== false) db.exec('ROLLBACK')
    throw error
  }
}

/** 旧版程序不能直接打开 v3。由 SQLite 生成一致快照，凭据始终是原密文，不导出明文。 */
function backupBeforeUpgrade(db: DatabaseSync, path: string, version: 1 | 2): void {
  const backup = `${path}-before-v3-from-v${version}-${Date.now()}-${randomUUID()}.bak`
  closeSync(openSync(backup, 'wx', 0o600))
  try {
    // VACUUM INTO 会包含 WAL 上已提交的数据，不复制已删除的内容，也不能在事务内调用。
    db.prepare('VACUUM main INTO ?').run(backup)
    const check = new DatabaseSync(backup, { readOnly: true })
    try {
      if (
        check.prepare('PRAGMA user_version').get()?.user_version !== version ||
        check.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok'
      )
        throw new Error('升级前数据库备份校验失败，原文件已保留。')
    } finally {
      check.close()
    }
  } catch (error) {
    unlinkSync(backup)
    throw error
  }
}

export function openStoreDatabase(userData: string): DatabaseSync {
  mkdirSync(userData, { recursive: true, mode: 0o700 })
  const path = join(userData, DATABASE_FILENAME)
  // 创建时限定权限，已有文件保持原样。
  closeSync(openSync(path, 'a', 0o600))
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true })
  try {
    db.exec('PRAGMA trusted_schema = OFF')
    const version = db.prepare('PRAGMA user_version').get()?.user_version
    if (version === 0) {
      transaction(db, () => db.exec(schema + aiSchema))
    } else if (version === 1 || version === 2) {
      const before = db.prepare('PRAGMA data_version').get()?.data_version
      backupBeforeUpgrade(db, path, version)
      transaction(db, () => {
        if (db.prepare('PRAGMA data_version').get()?.data_version !== before)
          throw new Error('备份期间配置数据库已变更，请退出其他实例后重试。')
        if (version === 1) db.exec(migrateWindows)
        db.exec(aiSchema)
      })
    } else if (version === 3) {
      const columns = new Set(
        db
          .prepare("PRAGMA table_info('ai_config')")
          .all()
          .map((row) => row.name)
      )
      if (
        !columns.has('read_only_commands') ||
        !columns.has('stream_retries') ||
        !columns.has('max_context_tokens') ||
        !columns.has('max_tool_calls')
      ) {
        transaction(db, () => {
          if (!columns.has('read_only_commands'))
            db.exec(`ALTER TABLE ai_config ADD COLUMN ${readOnlyColumn}`)
          if (!columns.has('stream_retries'))
            db.exec(`ALTER TABLE ai_config ADD COLUMN ${retriesColumn}`)
          if (!columns.has('max_context_tokens'))
            db.exec(`ALTER TABLE ai_config ADD COLUMN ${maxContextColumn}`)
          if (!columns.has('max_tool_calls'))
            db.exec(`ALTER TABLE ai_config ADD COLUMN ${maxToolCallsColumn}`)
        })
      }
      // 早期助手预览库仅有 Chat Completions。新增列有默认值，不修改密文或现有偏好。
      if (!columns.has('protocol')) {
        transaction(db, () =>
          db.exec(
            "ALTER TABLE ai_config ADD COLUMN protocol TEXT NOT NULL DEFAULT 'openai-completions'"
          )
        )
      }
      if (!columns.has('confirm_commands')) {
        transaction(db, () =>
          db.exec(
            `ALTER TABLE ai_config ADD COLUMN confirm_commands TEXT NOT NULL DEFAULT '${DEFAULT_CONFIRM_COMMANDS_SQL}'`
          )
        )
      }
      if (
        !db
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ai_conversations'")
          .get()
      ) {
        transaction(db, () => db.exec(aiConversationsSchema))
      } else {
        const convColumns = new Set(
          db
            .prepare("PRAGMA table_info('ai_conversations')")
            .all()
            .map((row) => row.name)
        )
        if (!convColumns.has('context')) {
          transaction(db, () => db.exec('ALTER TABLE ai_conversations ADD COLUMN context TEXT'))
        }
      }
    } else {
      throw new Error('当前程序不支持该配置数据库版本，请使用匹配的 MeSSH 版本。')
    }
    // 补齐 settings 表后续新增的更新与服务器监控偏好列，不改动 user_version，兼容已有 v3 库。
    const settingColumns = new Set(
      db
        .prepare("PRAGMA table_info('settings')")
        .all()
        .map((row) => row.name)
    )
    if (
      !settingColumns.has('auto_check_updates') ||
      !settingColumns.has('skipped_update_version') ||
      !settingColumns.has('server_monitor_enabled') ||
      !settingColumns.has('server_monitor_interval')
    ) {
      transaction(db, () => {
        if (!settingColumns.has('auto_check_updates'))
          db.exec(
            'ALTER TABLE settings ADD COLUMN auto_check_updates INTEGER NOT NULL DEFAULT 1 CHECK (auto_check_updates IN (0, 1))'
          )
        if (!settingColumns.has('skipped_update_version'))
          db.exec('ALTER TABLE settings ADD COLUMN skipped_update_version TEXT')
        if (!settingColumns.has('server_monitor_enabled'))
          db.exec(
            'ALTER TABLE settings ADD COLUMN server_monitor_enabled INTEGER NOT NULL DEFAULT 1 CHECK (server_monitor_enabled IN (0, 1))'
          )
        if (!settingColumns.has('server_monitor_interval'))
          db.exec(
            'ALTER TABLE settings ADD COLUMN server_monitor_interval INTEGER NOT NULL DEFAULT 1 CHECK (server_monitor_interval IN (1, 2, 5))'
          )
      })
    }
    // 独立保存联网偏好，不改动已有 v3 库中含密钥的 ai_config 表。
    db.exec(`
      CREATE TABLE IF NOT EXISTS ai_web_config (
        id INTEGER PRIMARY KEY REFERENCES ai_config(id) ON DELETE CASCADE CHECK (id = 1),
        web_enabled INTEGER NOT NULL CHECK (web_enabled IN (0, 1)),
        web_search_engine TEXT NOT NULL CHECK (web_search_engine IN ('bing', 'duckduckgo'))
      ) STRICT;
    `)
    // 窗口尺寸和通用设置会整行替换。单独保存会话管理偏好，避免被其它窗口的写入覆盖。
    db.exec(`
      CREATE TABLE IF NOT EXISTS session_manager_view (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        mode TEXT NOT NULL CHECK (mode IN ('list', 'cards')),
        collapsed TEXT NOT NULL
      ) STRICT;
    `)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}
