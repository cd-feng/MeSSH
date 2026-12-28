import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import type {
  AiAuditEntry,
  AiConfig,
  AiConfigChange,
  AiConfigView,
  AiConversation,
  AiQuickPatch
} from '../../shared/ai'
import { AiStore } from './ai-store'
import {
  DEFAULT_SETTINGS,
  isThemeMode,
  type AppSettings,
  type ConnectionPosition,
  type ConnectionSummary,
  type KeyInfo,
  type SessionManagerView,
  type StoredConnection,
  type StoredGroup
} from '../../shared/store'
import { openStoreDatabase, transaction } from './store-database'

export interface KeyEntity extends KeyInfo {
  privateKeyRaw: string
}

type SecretStorage = Pick<
  Electron.SafeStorage,
  'isEncryptionAvailable' | 'getSelectedStorageBackend' | 'encryptString' | 'decryptString'
>

type Row = Record<string, SQLOutputValue>
const CONNECTION_COLUMNS = `id, name, host, port, username, auth_type, key_id, group_id, color,
  last_connected_at, created_at`

export type ConnectionMetadata = Pick<
  StoredConnection,
  'name' | 'host' | 'port' | 'groupId' | 'color'
>

export function toKeyInfo(key: KeyEntity): KeyInfo {
  const { id, name, type, publicKey, remark, createdAt } = key
  return { id, name, type, publicKey, ...(remark === undefined ? {} : { remark }), createdAt }
}

function readKeyInfo(row: Row): KeyInfo {
  return {
    id: row.id as string,
    name: row.name as string,
    type: row.type as KeyInfo['type'],
    publicKey: row.public_key as string,
    ...(row.remark === null ? {} : { remark: row.remark as string }),
    createdAt: row.created_at as number
  }
}

export class StoreService {
  private readonly db: DatabaseSync
  private readonly ai: AiStore
  private closed = false
  private catalogVersion = 0

  constructor(
    userData: string,
    private readonly storage: SecretStorage
  ) {
    this.db = openStoreDatabase(userData)
    try {
      this.ai = new AiStore(this.db, {
        encrypt: (value) => this.encrypt(value),
        decrypt: (blob) => this.decrypt(blob)
      })
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  close(): void {
    if (this.closed) return
    this.db.close()
    this.closed = true
  }

  // Linux 的 basic_text 不能提供系统凭据保护。失败时阻止写入，禁止回退明文。
  private checkStorage(): void {
    if (
      !this.storage.isEncryptionAvailable() ||
      (process.platform === 'linux' &&
        ['basic_text', 'unknown'].includes(this.storage.getSelectedStorageBackend()))
    ) {
      throw new Error('系统密钥库不可用，请先启用并解锁系统密钥库。')
    }
  }

  private encrypt(value: string): Buffer {
    this.checkStorage()
    return this.storage.encryptString(value)
  }

  private decrypt(value: SQLOutputValue): string {
    if (!(value instanceof Uint8Array)) throw new Error('凭据格式错误')
    this.checkStorage()
    return this.storage.decryptString(Buffer.from(value))
  }

  getAiConfig(): AiConfigView {
    return this.ai.config()
  }

  resolveAiConfig(input?: AiConfigChange): AiConfig & { apiKey?: string } {
    return this.ai.resolve(input)
  }

  saveAiConfig(input: AiConfigChange): AiConfigView {
    return this.ai.save(input)
  }

  saveAiMode(mode: AiConfig['mode']): AiConfigView {
    return this.ai.saveMode(mode)
  }

  saveAiQuick(patch: AiQuickPatch): AiConfigView {
    return this.ai.saveQuick(patch)
  }

  saveAiOperation(entry: AiAuditEntry): void {
    this.ai.saveOperation(entry)
  }

  listAiOperations(limit?: number): AiAuditEntry[] {
    return this.ai.operations(limit)
  }

  listAiConversations(limit?: number): AiConversation[] {
    return this.ai.listConversations(limit)
  }

  saveAiConversation(conversation: AiConversation): void {
    this.ai.saveConversation(conversation)
  }

  deleteAiConversation(id: string): void {
    this.ai.deleteConversation(id)
  }

  clearAiConversations(): void {
    this.ai.clearConversations()
  }

  private readConnection(row: Row): StoredConnection {
    return {
      id: row.id as string,
      name: row.name as string,
      host: row.host as string,
      port: row.port as number,
      username: row.username as string,
      authType: row.auth_type as StoredConnection['authType'],
      groupId: row.group_id as string,
      createdAt: row.created_at as number,
      ...(row.password == null ? {} : { password: this.decrypt(row.password) }),
      ...(row.passphrase == null ? {} : { passphrase: this.decrypt(row.passphrase) }),
      ...(row.key_id === null ? {} : { keyId: row.key_id as string }),
      ...(row.color === null ? {} : { color: row.color as string }),
      ...(row.last_connected_at === null
        ? {}
        : { lastConnectedAt: row.last_connected_at as number })
    }
  }

  getConnections(): ConnectionSummary[] {
    return this.db
      .prepare(`SELECT ${CONNECTION_COLUMNS} FROM connections ORDER BY sort_order, rowid`)
      .all()
      .map((row) => this.readConnection(row))
  }

  getConnectionSummary(id: string): ConnectionSummary | undefined {
    const row = this.db.prepare(`SELECT ${CONNECTION_COLUMNS} FROM connections WHERE id=?`).get(id)
    return row && this.readConnection(row)
  }

  /** 用户确认期间不持有数据库锁。应用内修改看目录版本，外部连接修改看 SQLite 的版本。 */
  catalogRevision(): string {
    return (
      this.catalogVersion + ':' + String(this.db.prepare('PRAGMA data_version').get()?.data_version)
    )
  }

  /** 在同一写事务内复核预览版本，并把本批修改一起提交或回滚。 */
  applyCatalogChange(revision: string, change: () => void): boolean {
    let applied = false
    transaction(this.db, () => {
      if (this.catalogRevision() !== revision) return
      change()
      applied = true
    })
    return applied
  }

  /** 普通编辑不读写密文。只有预览中明确改了服务器或端口时才清除身份与凭据。 */
  updateConnectionMetadata(id: string, fields: ConnectionMetadata): void {
    const current = this.getConnectionSummary(id)
    if (!current) throw new Error('会话不存在')
    const changed =
      current.host.toLowerCase() !== fields.host.toLowerCase() || current.port !== fields.port
    const reset = changed
      ? ",username='',auth_type='password',password=NULL,key_id=NULL,passphrase=NULL"
      : ''
    this.db
      .prepare(`UPDATE connections SET name=?,host=?,port=?,group_id=?,color=? ${reset} WHERE id=?`)
      .run(
        fields.name,
        fields.host,
        fields.port,
        fields.groupId ?? 'default',
        fields.color ?? null,
        id
      )
    this.catalogVersion++
  }

  getConnection(id: string): StoredConnection | undefined {
    const row = this.db.prepare('SELECT * FROM connections WHERE id = ?').get(id)
    return row && this.readConnection(row)
  }

  /** 仅在用户明确选择“连接时询问”后调用。不需要先解密旧凭据。 */
  forgetLogin(id: string, username: string): void {
    const update = this.db
      .prepare(
        `UPDATE connections SET username=?, auth_type='password',
      password=NULL, key_id=NULL, passphrase=NULL WHERE id=?`
      )
      .run(username, id)
    if (!update.changes) throw new Error('会话已经删除')
    this.catalogVersion++
  }

  saveConnection(conn: StoredConnection): void {
    const keyAuth = conn.authType === 'key'
    const password = !keyAuth && conn.password !== undefined ? this.encrypt(conn.password) : null
    const passphrase =
      keyAuth && conn.passphrase !== undefined ? this.encrypt(conn.passphrase) : null
    // 编辑不改变位置、创建时间或主进程记录的最近连接时间。
    this.db
      .prepare(
        `
      INSERT INTO connections (
        id, name, host, port, username, auth_type, password, key_id, passphrase, group_id,
        color, last_connected_at, created_at, sort_order
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM connections))
      ON CONFLICT(id) DO UPDATE SET
        name=excluded.name, host=excluded.host, port=excluded.port, username=excluded.username,
        auth_type=excluded.auth_type, password=excluded.password, key_id=excluded.key_id,
        passphrase=excluded.passphrase, group_id=excluded.group_id, color=excluded.color
    `
      )
      .run(
        conn.id,
        conn.name,
        conn.host,
        conn.port,
        conn.username,
        conn.authType,
        password,
        keyAuth ? (conn.keyId ?? null) : null,
        passphrase,
        conn.groupId ?? 'default',
        conn.color ?? null,
        conn.lastConnectedAt ?? null,
        conn.createdAt
      )
    this.catalogVersion++
  }

  deleteConnection(id: string): void {
    this.db.prepare('DELETE FROM connections WHERE id = ?').run(id)
    this.catalogVersion++
  }

  // 登录期间另一窗口可以改名、移动或删除会话；避免旧请求覆盖新配置。
  saveLogin(
    original: StoredConnection,
    login: Pick<StoredConnection, 'username' | 'authType' | 'keyId' | 'password' | 'passphrase'>
  ): void {
    const current = this.getConnection(original.id)
    if (
      !current ||
      current.host !== original.host ||
      current.port !== original.port ||
      current.username !== original.username ||
      current.keyId !== original.keyId ||
      current.password !== original.password ||
      current.passphrase !== original.passphrase
    ) {
      throw new Error('会话已修改，未保存登录信息')
    }
    this.saveConnection({ ...current, ...login })
  }

  updateLastConnected(id: string): void {
    this.db.prepare('UPDATE connections SET last_connected_at = ? WHERE id = ?').run(Date.now(), id)
    this.catalogVersion++
  }

  private reorder(write: () => void): void {
    // AI 的变更已由 applyCatalogChange 开事务，手动拖动仍单独提交。
    if (this.db.isTransaction) write()
    else transaction(this.db, write)
    this.catalogVersion++
  }

  // 拖拽只更新位置和分组，不接收或重写任何凭据。旧快照、重复 ID 均回滚。
  saveConnectionOrder(items: ConnectionPosition[]): void {
    this.reorder(() => {
      const count = this.db.prepare('SELECT COUNT(*) AS n FROM connections').get()?.n
      if (count !== items.length || new Set(items.map((item) => item.id)).size !== count) {
        throw new Error('连接列表已变化，请重新加载。')
      }
      const update = this.db.prepare(
        'UPDATE connections SET group_id = ?, sort_order = ? WHERE id = ?'
      )
      items.forEach(({ id, groupId }, index) => {
        if (!update.run(groupId ?? 'default', index, id).changes) throw new Error('连接不存在')
      })
    })
  }

  private managerView(value: SessionManagerView): SessionManagerView {
    if (
      (value?.mode !== 'list' && value?.mode !== 'cards') ||
      !Array.isArray(value.collapsed) ||
      value.collapsed.some((id) => typeof id !== 'string')
    )
      throw new Error('会话视图设置无效')
    const ids = new Set(value.collapsed)
    return {
      mode: value.mode,
      collapsed: this.getGroups()
        .filter((group) => ids.has(group.id))
        .map((group) => group.id)
    }
  }

  getManagerView(): SessionManagerView {
    const row = this.db
      .prepare('SELECT mode, collapsed FROM session_manager_view WHERE id = 1')
      .get()
    if (!row) return { mode: 'list', collapsed: [] }
    return this.managerView({
      mode: row.mode as SessionManagerView['mode'],
      collapsed: JSON.parse(row.collapsed as string)
    })
  }

  saveManagerView(value: SessionManagerView): void {
    const { mode, collapsed } = this.managerView(value)
    this.db
      .prepare(
        `
      INSERT INTO session_manager_view (id, mode, collapsed) VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET mode=excluded.mode, collapsed=excluded.collapsed
    `
      )
      .run(mode, JSON.stringify(collapsed))
  }

  getGroups(): StoredGroup[] {
    return this.db
      .prepare('SELECT id, name, sort_order FROM connection_groups ORDER BY sort_order, rowid')
      .all()
      .map((row) => ({
        id: row.id as string,
        name: row.name as string,
        order: row.sort_order as number
      }))
  }

  saveGroup(group: StoredGroup): void {
    this.db
      .prepare(
        `
      INSERT INTO connection_groups (id, name, sort_order) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, sort_order=excluded.sort_order
    `
      )
      .run(group.id, group.name, group.id === 'default' ? 0 : group.order)
    this.catalogVersion++
  }

  saveGroupOrder(ids: string[]): void {
    this.reorder(() => {
      const count = this.db.prepare('SELECT COUNT(*) AS n FROM connection_groups').get()?.n
      if (ids[0] !== 'default' || count !== ids.length || new Set(ids).size !== count) {
        throw new Error('分组列表已变化，请重新加载。')
      }
      const update = this.db.prepare('UPDATE connection_groups SET sort_order = ? WHERE id = ?')
      ids.forEach((id, index) => {
        if (!update.run(index, id).changes) throw new Error('分组不存在')
      })
    })
  }

  deleteGroup(id: string): void {
    // 外键的 ON DELETE SET DEFAULT 在同一条语句中完成连接归组。
    if (id !== 'default') this.db.prepare('DELETE FROM connection_groups WHERE id = ?').run(id)
    this.catalogVersion++
  }

  getSettings(): AppSettings | null {
    const row = this.db.prepare('SELECT * FROM settings WHERE id = 1').get()
    if (!row) return null
    // 旧配色按明暗回退。下次保存设置会写入现行主题 ID。
    let theme = row.theme
    if (theme === 'rose-pine-dawn') theme = 'sakura'
    else if (theme === 'solarized-light') theme = 'light'
    else if (['dracula', 'gruvbox', 'nord'].includes(String(theme))) theme = 'dark'
    return {
      fontSize: row.font_size as number,
      scrollback: row.scrollback as number,
      cursorBlink: Boolean(row.cursor_blink),
      connectionTimeout: row.connection_timeout as number,
      keepaliveInterval: row.keepalive_interval as number,
      rememberWindowSize: Boolean(row.remember_window_size),
      ...(row.window_x === null ? {} : { windowX: row.window_x as number }),
      ...(row.window_y === null ? {} : { windowY: row.window_y as number }),
      ...(row.window_maximized ? { windowMaximized: true } : {}),
      ...(row.window_width === null ? {} : { windowWidth: row.window_width as number }),
      ...(row.window_height === null ? {} : { windowHeight: row.window_height as number }),
      ...(isThemeMode(theme) ? { theme } : {})
    }
  }

  updateSettings(partial: Partial<AppSettings>): void {
    const settings = { ...DEFAULT_SETTINGS, ...this.getSettings(), ...partial }
    if (settings.theme !== undefined && !isThemeMode(settings.theme)) throw new Error('未知的主题')
    this.db
      .prepare(
        `
      INSERT OR REPLACE INTO settings (
        id, font_size, scrollback, cursor_blink, connection_timeout, keepalive_interval,
        remember_window_size, window_width, window_height, window_x, window_y, window_maximized, theme
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `
      )
      .run(
        settings.fontSize,
        settings.scrollback,
        Number(settings.cursorBlink),
        settings.connectionTimeout,
        settings.keepaliveInterval,
        Number(settings.rememberWindowSize ?? true),
        settings.windowWidth ?? null,
        settings.windowHeight ?? null,
        settings.windowX ?? null,
        settings.windowY ?? null,
        Number(settings.windowMaximized ?? false),
        settings.theme ?? null
      )
  }

  /** 供 AI 选择托管密钥。查询本身就不包含公私钥、备注或密文。 */
  getKeyReferences(): Pick<KeyInfo, 'id' | 'name' | 'type' | 'createdAt'>[] {
    return this.db
      .prepare('SELECT id, name, type, created_at FROM ssh_keys ORDER BY rowid')
      .all()
      .map((row) => ({
        id: row.id as string,
        name: row.name as string,
        type: row.type as KeyInfo['type'],
        createdAt: row.created_at as number
      }))
  }

  getKeys(): KeyInfo[] {
    return this.db
      .prepare('SELECT id, name, type, public_key, remark, created_at FROM ssh_keys ORDER BY rowid')
      .all()
      .map(readKeyInfo)
  }

  getKeyWithPrivate(id: string): KeyEntity | undefined {
    const row = this.db.prepare('SELECT * FROM ssh_keys WHERE id = ?').get(id)
    return row && { ...readKeyInfo(row), privateKeyRaw: this.decrypt(row.private_key) }
  }

  saveKey(key: KeyEntity): void {
    this.db
      .prepare(
        `
      INSERT INTO ssh_keys (id, name, type, public_key, private_key, remark, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, type=excluded.type,
        public_key=excluded.public_key, private_key=excluded.private_key, remark=excluded.remark
    `
      )
      .run(
        key.id,
        key.name,
        key.type,
        key.publicKey,
        this.encrypt(key.privateKeyRaw),
        key.remark ?? null,
        key.createdAt
      )
  }

  renameKey(id: string, name: string): void {
    if (!name.trim()) throw new Error('密钥名称不能为空')
    if (!this.db.prepare('UPDATE ssh_keys SET name = ? WHERE id = ?').run(name.trim(), id).changes)
      throw new Error('密钥不存在')
  }

  deleteKey(id: string): void {
    if (this.db.prepare('SELECT 1 FROM connections WHERE key_id = ? LIMIT 1').get(id)) {
      throw new Error('密钥正在使用，请先修改关联的连接。')
    }
    this.db.prepare('DELETE FROM ssh_keys WHERE id = ?').run(id)
  }
}
