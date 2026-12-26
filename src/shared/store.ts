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
export const THEME_CYCLE = [
  'light',
  'dark',
  'cyberpunk',
  'nord',
  'dracula',
  'gruvbox',
  'solarized-light',
  'rose-pine-dawn'
] as const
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
  windowWidth?: number
  windowHeight?: number
  theme?: ThemeMode
}

export const DEFAULT_SETTINGS: AppSettings = {
  fontSize: 14,
  scrollback: 10000,
  cursorBlink: true,
  connectionTimeout: 20,
  keepaliveInterval: 30,
  rememberWindowSize: false
}
