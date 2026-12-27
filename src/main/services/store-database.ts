import { closeSync, mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const DATABASE_FILENAME = 'messh.sqlite3'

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
    theme TEXT
  ) STRICT;
  PRAGMA user_version = 2;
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
      transaction(db, () => db.exec(schema))
    } else if (version === 1) {
      // v1 的窗口记忆默认关闭。升级后一次性启用，后续遵循用户的开关。
      transaction(db, () =>
        db.exec(`
        ALTER TABLE settings ADD COLUMN window_x INTEGER;
        ALTER TABLE settings ADD COLUMN window_y INTEGER;
        ALTER TABLE settings ADD COLUMN window_maximized INTEGER NOT NULL DEFAULT 0 CHECK (window_maximized IN (0, 1));
        UPDATE settings SET remember_window_size = 1;
        PRAGMA user_version = 2;
      `)
      )
    } else if (version !== 2) {
      throw new Error('当前程序不支持该配置数据库版本，请使用匹配的 MeSSH 版本。')
    }
    return db
  } catch (error) {
    db.close()
    throw error
  }
}
