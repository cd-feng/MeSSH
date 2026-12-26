/**
 * 配置持久化服务
 * 使用 Node.js 原生 fs 加密存储连接配置，避免 electron-store ESM 兼容问题
 */
import { app } from 'electron'
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, unlinkSync } from 'fs'
import { join } from 'path'
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'crypto'

export interface StoredConnection {
  id: string
  name: string
  host: string
  port: number
  username: string
  authType: 'password' | 'key'
  password?: string
  keyId?: string // 替代老的 privateKeyPath
  passphrase?: string
  groupId?: string
  color?: string
  lastConnectedAt?: number
  createdAt: number
}

export interface KeyEntity {
  id: string
  name: string
  type: 'RSA' | 'ED25519'
  publicKey: string
  privateKeyRaw: string // 已经在整体 store 文件加密中保证安全
  remark?: string
  createdAt: number
}

export interface KeyInfo {
  id: string
  name: string
  type: 'RSA' | 'ED25519'
  publicKey: string
  remark?: string
  createdAt: number
}

export interface StoredGroup {
  id: string
  name: string
  order: number
}

export interface AppSettings {
  fontSize: number
  scrollback: number
  cursorBlink: boolean
  connectionTimeout: number
  keepaliveInterval: number
  rememberWindowSize?: boolean
  windowWidth?: number
  windowHeight?: number
}

interface StoreData {
  connections: StoredConnection[]
  groups: StoredGroup[]
  keys?: KeyEntity[]
  settings?: AppSettings
}

// AES-256-CBC 加密/解密工具
const ENCRYPTION_KEY = 'messh-encryption-key-v1'
const ALGORITHM = 'aes-256-cbc'

function deriveKey(password: string): Buffer {
  return scryptSync(password, 'messh-salt', 32)
}

function encrypt(text: string): string {
  const key = deriveKey(ENCRYPTION_KEY)
  const iv = randomBytes(16)
  const cipher = createCipheriv(ALGORITHM, key, iv)
  let encrypted = cipher.update(text, 'utf8', 'hex')
  encrypted += cipher.final('hex')
  return iv.toString('hex') + ':' + encrypted
}

function decrypt(encryptedText: string): string {
  const key = deriveKey(ENCRYPTION_KEY)
  const [ivHex, encrypted] = encryptedText.split(':')
  const iv = Buffer.from(ivHex, 'hex')
  const decipher = createDecipheriv(ALGORITHM, key, iv)
  let decrypted = decipher.update(encrypted, 'hex', 'utf8')
  decrypted += decipher.final('utf8')
  return decrypted
}

export function toKeyInfo(key: KeyEntity): KeyInfo {
  return {
    id: key.id,
    name: key.name,
    type: key.type,
    publicKey: key.publicKey,
    ...(key.remark === undefined ? {} : { remark: key.remark }),
    createdAt: key.createdAt
  }
}

class StoreService {
  private filePath: string
  private data: StoreData

  constructor() {
    const userDataPath = app.getPath('userData')
    // 确保目录存在
    if (!existsSync(userDataPath)) {
      mkdirSync(userDataPath, { recursive: true })
    }
    this.filePath = join(userDataPath, 'messh-config.enc')
    this.data = this.loadFromDisk()
  }

  private getDefaultData(): StoreData {
    return {
      connections: [],
      groups: [{ id: 'default', name: '默认分组', order: 0 }],
      keys: []
    }
  }

  private loadFromDisk(): StoreData {
    try {
      if (existsSync(this.filePath)) {
        const encrypted = readFileSync(this.filePath, 'utf8')
        const decrypted = decrypt(encrypted)
        return JSON.parse(decrypted)
      }
    } catch (err) {
      console.error('加载配置文件失败，使用默认配置:', err)
    }
    return this.getDefaultData()
  }

  private saveToDisk(data: StoreData): void {
    const tempPath = `${this.filePath}.tmp`
    try {
      const json = JSON.stringify(data, null, 2)
      const encrypted = encrypt(json)
      writeFileSync(tempPath, encrypted, { encoding: 'utf8', mode: 0o600 })
      renameSync(tempPath, this.filePath)
    } catch (err) {
      try {
        if (existsSync(tempPath)) unlinkSync(tempPath)
      } catch (cleanupError) {
        console.error('清理临时配置文件失败:', cleanupError)
      }
      console.error('保存配置文件失败:', err)
      throw err
    }
  }

  private updateData(update: (data: StoreData) => void): void {
    const nextData: StoreData = {
      connections: this.data.connections.map((connection) => ({ ...connection })),
      groups: this.data.groups.map((group) => ({ ...group })),
      ...(this.data.keys ? { keys: this.data.keys.map((key) => ({ ...key })) } : {}),
      ...(this.data.settings ? { settings: { ...this.data.settings } } : {})
    }
    update(nextData)
    this.saveToDisk(nextData)
    this.data = nextData
  }

  // ===== 连接管理 =====

  getConnections(): StoredConnection[] {
    return this.data.connections
  }

  getConnection(id: string): StoredConnection | undefined {
    return this.data.connections.find((c) => c.id === id)
  }

  saveConnection(conn: StoredConnection): void {
    this.updateData((data) => {
      const index = data.connections.findIndex((connection) => connection.id === conn.id)
      if (index >= 0) {
        data.connections[index] = { ...conn }
      } else {
        data.connections.push({ ...conn })
      }
    })
  }

  saveConnections(connections: StoredConnection[]): void {
    this.updateData((data) => {
      data.connections = connections.map((connection) => ({ ...connection }))
    })
  }

  deleteConnection(id: string): void {
    this.updateData((data) => {
      data.connections = data.connections.filter((connection) => connection.id !== id)
    })
  }

  updateLastConnected(id: string): void {
    if (!this.data.connections.some((connection) => connection.id === id)) return
    this.updateData((data) => {
      const connection = data.connections.find((item) => item.id === id)
      if (connection) connection.lastConnectedAt = Date.now()
    })
  }

  // ===== 分组管理 =====

  getGroups(): StoredGroup[] {
    return this.data.groups
  }

  saveGroup(group: StoredGroup): void {
    this.updateData((data) => {
      const index = data.groups.findIndex((item) => item.id === group.id)
      if (index >= 0) {
        data.groups[index] = { ...group }
      } else {
        data.groups.push({ ...group })
      }
    })
  }

  saveGroups(groups: StoredGroup[]): void {
    this.updateData((data) => {
      data.groups = groups.map((group) => ({ ...group }))
    })
  }

  deleteGroup(id: string): void {
    if (id === 'default') return
    this.updateData((data) => {
      data.groups = data.groups.filter((group) => group.id !== id)
      data.connections = data.connections.map((connection) =>
        connection.groupId === id ? { ...connection, groupId: 'default' } : connection
      )
    })
  }

  // ===== 设置管理 =====

  getSettings(): AppSettings | null {
    return this.data.settings || null
  }

  saveSettings(settings: AppSettings): void {
    this.updateData((data) => {
      data.settings = { ...settings }
    })
  }

  updateSettings(partial: Partial<AppSettings>): void {
    this.updateData((data) => {
      data.settings = {
        fontSize: 14,
        scrollback: 10000,
        cursorBlink: true,
        connectionTimeout: 20,
        keepaliveInterval: 30,
        rememberWindowSize: false,
        ...data.settings,
        ...partial
      }
    })
  }

  // ===== 密钥管理 =====

  getKeys(): KeyInfo[] {
    return (this.data.keys || []).map(toKeyInfo)
  }

  getKeyWithPrivate(id: string): KeyEntity | undefined {
    return (this.data.keys || []).find((k) => k.id === id)
  }

  saveKey(key: KeyEntity): void {
    this.updateData((data) => {
      if (!data.keys) data.keys = []
      const index = data.keys.findIndex((item) => item.id === key.id)
      if (index >= 0) {
        data.keys[index] = { ...key }
      } else {
        data.keys.push({ ...key })
      }
    })
  }

  deleteKey(id: string): void {
    if (!this.data.keys) return
    this.updateData((data) => {
      data.keys = (data.keys || []).filter((key) => key.id !== id)
    })
  }
}

export const storeService = new StoreService()
