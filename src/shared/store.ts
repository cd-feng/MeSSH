import type { ServerMonitorInterval } from './server-metrics'

/** 主进程、preload 和界面共用的配置契约。私钥原文仅在主进程使用。 */
export interface StoredConnection {
  id: string
  name: string
  host: string
  port: number
  username: string
  authType: 'password' | 'key'
  password?: string
  keyId?: string
  passphrase?: string
  groupId?: string
  color?: string
  lastConnectedAt?: number
  createdAt: number
}

/** 连接列表只展示元数据。发起连接时主进程按 ID 读取最新凭据。 */
export type ConnectionSummary = Omit<StoredConnection, 'password' | 'passphrase'>
export interface SessionRequest {
  connectionId: string
  sessionId: string
  timeout?: number
  keepaliveInterval?: number
}

export type LoginMethod = 'password' | 'key'
export interface LoginPrompt {
  requestId: string
  host: string
  port: number
  name: string
  username: string
  rememberUsername: boolean
  methods: LoginMethod[]
  oneTime?: boolean
  keyId?: string
  hint?: string
}
export interface LoginAnswer {
  username: string
  rememberUsername: boolean
  method?: LoginMethod
  password?: string
  keyId?: string
  passphrase?: string
  rememberCredential?: boolean
  rememberPassphrase?: boolean
}
export interface ConnectResult {
  success: boolean
  error?: string
  warning?: string
  cancelled?: boolean
}

export type WindowRole = 'main' | 'manager' | 'files' | 'editor' | 'keys'
export interface SessionEditorTarget {
  groupId?: string
  editingId?: string
}

export type StoreChange = 'connections' | 'keys' | 'theme'

export interface SessionManagerView {
  mode: 'list' | 'cards'
  collapsed: string[]
}

export type ConnectionPosition = Pick<StoredConnection, 'id' | 'groupId'>

export interface StoredGroup {
  id: string
  name: string
  order: number
}

export interface KeyInfo {
  id: string
  name: string
  type: 'RSA' | 'ED25519'
  publicKey: string
  remark?: string
  createdAt: number
}

/** 主题循环和设置页展示共用此顺序。 */
export const THEME_CYCLE = ['light', 'dark', 'cyberpunk', 'sakura'] as const
export type ThemeMode = (typeof THEME_CYCLE)[number]

export function isThemeMode(value: unknown): value is ThemeMode {
  return THEME_CYCLE.some((mode) => mode === value)
}

export interface AppSettings {
  fontSize: number
  scrollback: number
  cursorBlink: boolean
  connectionTimeout: number
  keepaliveInterval: number
  rememberWindowSize?: boolean
  windowX?: number
  windowY?: number
  windowMaximized?: boolean
  windowWidth?: number
  windowHeight?: number
  theme?: ThemeMode
  autoCheckUpdates?: boolean
  skippedUpdateVersion?: string
  serverMonitorEnabled?: boolean
  serverMonitorInterval?: ServerMonitorInterval
}

export const DEFAULT_SETTINGS: AppSettings = {
  fontSize: 14,
  scrollback: 10000,
  cursorBlink: true,
  connectionTimeout: 20,
  keepaliveInterval: 30,
  rememberWindowSize: true,
  autoCheckUpdates: true,
  serverMonitorEnabled: true,
  serverMonitorInterval: 1
}
