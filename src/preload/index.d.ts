import type { TerminalOutputFrame } from '../shared/terminal'
import type { GpuStatus } from '../shared/gpu'
import type {
  AppSettings,
  ConnectResult,
  LoginPrompt,
  LoginAnswer,
  ConnectionPosition,
  ConnectionSummary,
  SessionRequest,
  StoreChange,
  SessionEditorTarget,
  WindowRole,
  KeyInfo,
  StoredConnection,
  StoredGroup
} from '../shared/store'

interface WindowAPI {
  role: WindowRole
  openEditor: (target: SessionEditorTarget) => void
  editorTarget: () => Promise<SessionEditorTarget>
  openFiles: () => void
  isFullScreen: () => Promise<boolean>
  toggleFullScreen: () => void
  onFullScreenChange: (callback: (fullScreen: boolean) => void) => () => void
  openManager: () => void
  connectSession: (id: string) => void
  onConnectSession: (callback: (id: string) => void) => () => void
  openKeys: () => void
  onOpenKeys: (callback: () => void) => () => void
  minimize: () => void
  maximize: () => void
  close: () => void
  isMaximized: () => Promise<boolean>
  onMaximizedChange: (callback: (maximized: boolean) => void) => () => void
}

interface ThemeAPI {
  getSystem: () => Promise<'dark' | 'light'>
}

interface AppAPI {
  getPlatform: () => Promise<string>
  getVersion: () => Promise<string>
}

interface ClipboardAPI {
  readText: () => Promise<string>
  writeText: (text: string) => Promise<void>
}

/** 主机密钥确认弹窗的展示信息（与主进程 HostKeyPromptPayload 保持一致） */
interface HostKeyPromptData {
  requestId: string
  host: string
  port: number
  keyType: string
  /** `SHA256:` 开头的指纹，与 `ssh-keygen -lf` 输出一致 */
  fingerprint: string
  /** unknown = 首次见到该主机；changed = 密钥与 known_hosts 记录不一致 */
  status: 'unknown' | 'changed'
  /** changed 时给出已记录的旧指纹，用于前后对比 */
  previousFingerprint?: string
  knownHostsPath: string
}

interface SSHAPI {
  onLoginPrompt: (callback: (data: LoginPrompt) => void) => () => void
  onLoginClosed: (callback: (id: string) => void) => () => void
  answerLogin: (id: string, answer: LoginAnswer | null) => void
  connect: (params: SessionRequest) => Promise<ConnectResult>
  openShell: (
    sessionId: string,
    cols: number,
    rows: number
  ) => Promise<{ success: boolean; error?: string }>
  sendData: (sessionId: string, data: string) => void
  resize: (sessionId: string, cols: number, rows: number) => void
  disconnect: (sessionId: string) => void
  isConnected: (sessionId: string) => Promise<boolean>
  ackOutput: (sessionId: string, generation: number, seq: number) => void
  onData: (sessionId: string, callback: (frame: TerminalOutputFrame) => void) => () => void
  onInputError: (sessionId: string, callback: (error: string) => void) => () => void
  onClosed: (sessionId: string, callback: () => void) => () => void
  onError: (sessionId: string, callback: (error: string) => void) => () => void
  /** 主进程需要用户确认主机密钥时触发 */
  onHostKeyPrompt: (callback: (data: HostKeyPromptData) => void) => () => void
  /** 某个待确认请求被取消（连接中止或超时），渲染进程应关闭对应弹窗 */
  onHostKeyPromptClosed: (callback: (requestId: string) => void) => () => void
  /** 回应对主机密钥的处理决定 */
  respondHostKey: (requestId: string, decision: 'accept' | 'reject') => void
}

interface StoreAPI {
  onChanged: (callback: (change: StoreChange) => void) => () => void
  getConnections: () => Promise<ConnectionSummary[]>
  getConnection: (id: string) => Promise<StoredConnection | undefined>
  saveConnection: (conn: StoredConnection) => Promise<void>
  saveConnectionOrder: (items: ConnectionPosition[]) => Promise<void>
  deleteConnection: (id: string) => Promise<void>
  getGroups: () => Promise<StoredGroup[]>
  saveGroup: (group: StoredGroup) => Promise<void>
  saveGroupOrder: (ids: string[]) => Promise<void>
  deleteGroup: (id: string) => Promise<void>
  getSettings: () => Promise<AppSettings | null>
  saveSettings: (settings: Partial<AppSettings>) => Promise<void>
  exportPublicKey: (id: string) => Promise<string | null>
  getKeys: () => Promise<KeyInfo[]>
  renameKey: (id: string, name: string) => Promise<void>
  deleteKey: (id: string) => Promise<void>
  generateKeyPair: (type: 'RSA' | 'ED25519', name: string) => Promise<KeyInfo>
  importKey: (filePath: string, name: string) => Promise<KeyInfo>
}

interface DialogAPI {
  selectPrivateKey: () => Promise<string | null>
}

interface SftpFileItem {
  name: string
  path: string
  isDirectory: boolean
  size: number
  modifyTime: number
  permissions: number | undefined
}

interface SftpProgressData {
  sessionId: string
  fileName: string
  type: 'upload' | 'download'
  percent: number
  transferred: number
  total: number
}

interface SftpAPI {
  list: (
    sessionId: string,
    remotePath: string
  ) => Promise<{ success: boolean; data?: SftpFileItem[]; error?: string }>
  /** 起始目录：登录用户主目录（主进程失败时回退为根目录） */
  home: (sessionId: string) => Promise<string>
  download: (
    sessionId: string,
    remotePath: string,
    fileName: string
  ) => Promise<{ success: boolean; error?: string }>
  upload: (
    sessionId: string,
    remotePath: string
  ) => Promise<{ success: boolean; count?: number; error?: string }>
  mkdir: (sessionId: string, remotePath: string) => Promise<{ success: boolean; error?: string }>
  delete: (
    sessionId: string,
    remotePath: string,
    isDirectory: boolean
  ) => Promise<{ success: boolean; error?: string }>
  onProgress: (callback: (data: SftpProgressData) => void) => () => void
  disconnect: (sessionId: string) => void
}

interface CustomAPI {
  window: WindowAPI
  gpu: {
    getStatus: () => Promise<GpuStatus>
    onStatus: (callback: (status: GpuStatus) => void) => () => void
  }
  theme: ThemeAPI
  app: AppAPI
  clipboard: ClipboardAPI
  ssh: SSHAPI
  store: StoreAPI
  dialog: DialogAPI
  sftp: SftpAPI
}

declare global {
  interface Window {
    api: CustomAPI
  }
}
