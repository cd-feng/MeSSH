import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { TerminalOutputFrame } from '../shared/terminal'
import type { GpuStatus } from '../shared/gpu'
import type {
  AppSettings,
  ConnectionPosition,
  KeyInfo,
  StoredConnection,
  StoredGroup
} from '../shared/store'

// 主进程在 dom-ready 和系统辅助功能变化时发来材质状态；不开放任意通道给页面。
ipcRenderer.on('theme:material', (_event, state: { native: boolean; reduced: boolean }) => {
  const root = document.documentElement
  if (!root) return
  root.dataset.nativeMaterial = String(state.native)
  root.dataset.reducedTransparency = String(state.reduced)
})

// 暴露给渲染进程的自定义 API
const api = {
  // 窗口控制
  window: {
    minimize: (): void => ipcRenderer.send('window:minimize'),
    maximize: (): void => ipcRenderer.send('window:maximize'),
    close: (): void => ipcRenderer.send('window:close'),
    isMaximized: (): Promise<boolean> => ipcRenderer.invoke('window:isMaximized'),
    onMaximizedChange: (callback: (maximized: boolean) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, maximized: boolean): void => callback(maximized)
      ipcRenderer.on('window:maximized', listener)
      return () => ipcRenderer.removeListener('window:maximized', listener)
    }
  },

  // 主题相关
  theme: {
    getSystem: (): Promise<'dark' | 'light'> => ipcRenderer.invoke('theme:getSystem')
  },

  gpu: {
    getStatus: (): Promise<GpuStatus> => ipcRenderer.invoke('gpu:getStatus'),
    onStatus: (callback: (status: GpuStatus) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, status: GpuStatus): void => callback(status)
      ipcRenderer.on('gpu:status', listener)
      return () => ipcRenderer.removeListener('gpu:status', listener)
    }
  },

  // 平台信息
  app: {
    getPlatform: (): Promise<string> => ipcRenderer.invoke('app:getPlatform'),
    getVersion: (): Promise<string> => ipcRenderer.invoke('app:getVersion')
  },

  // 剪贴板
  clipboard: {
    readText: (): Promise<string> => ipcRenderer.invoke('clipboard:readText'),
    writeText: (text: string): Promise<void> => ipcRenderer.invoke('clipboard:writeText', text)
  },

  // SSH 连接
  ssh: {
    connect: (params: {
      sessionId: string
      host: string
      port: number
      username: string
      authType: 'password' | 'key'
      password?: string
      keyId?: string
      passphrase?: string
      timeout?: number
      keepaliveInterval?: number
    }): Promise<{ success: boolean; error?: string }> => ipcRenderer.invoke('ssh:connect', params),

    openShell: (
      sessionId: string,
      cols: number,
      rows: number
    ): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke('ssh:openShell', sessionId, cols, rows),

    sendData: (sessionId: string, data: string): void =>
      ipcRenderer.send('ssh:sendData', sessionId, data),

    resize: (sessionId: string, cols: number, rows: number): void =>
      ipcRenderer.send('ssh:resize', sessionId, cols, rows),

    disconnect: (sessionId: string): void => ipcRenderer.send('ssh:disconnect', sessionId),

    // 确认一批终端输出已被解析，驱动主进程的输出流控
    ackOutput: (sessionId: string, generation: number, seq: number): void =>
      ipcRenderer.send('ssh:ackOutput', sessionId, generation, seq),

    isConnected: (sessionId: string): Promise<boolean> =>
      ipcRenderer.invoke('ssh:isConnected', sessionId),

    // 监听 SSH 数据
    onData: (sessionId: string, callback: (frame: TerminalOutputFrame) => void): (() => void) => {
      const channel = `ssh:data:${sessionId}`
      const listener = (_event: IpcRendererEvent, frame: TerminalOutputFrame): void =>
        callback(frame)
      ipcRenderer.on(channel, listener)
      return () => ipcRenderer.removeListener(channel, listener)
    },

    onInputError: (sessionId: string, callback: (error: string) => void): (() => void) => {
      const channel = `ssh:inputError:${sessionId}`
      const listener = (_event: IpcRendererEvent, error: string): void => callback(error)
      ipcRenderer.on(channel, listener)
      return () => ipcRenderer.removeListener(channel, listener)
    },

    // 监听 SSH 关闭
    onClosed: (sessionId: string, callback: () => void): (() => void) => {
      const channel = `ssh:closed:${sessionId}`
      const listener = (): void => callback()
      ipcRenderer.on(channel, listener)
      return () => ipcRenderer.removeListener(channel, listener)
    },

    // 监听 SSH 错误
    onError: (sessionId: string, callback: (error: string) => void): (() => void) => {
      const channel = `ssh:error:${sessionId}`
      const listener = (_event: IpcRendererEvent, error: string): void => callback(error)
      ipcRenderer.on(channel, listener)
      return () => ipcRenderer.removeListener(channel, listener)
    },

    // 主机密钥需要用户确认（首次连接某主机，或密钥与 known_hosts 不一致）
    onHostKeyPrompt: (
      callback: (data: {
        requestId: string
        host: string
        port: number
        keyType: string
        fingerprint: string
        status: 'unknown' | 'changed'
        previousFingerprint?: string
        knownHostsPath: string
      }) => void
    ): (() => void) => {
      const listener = (_event: IpcRendererEvent, data: Parameters<typeof callback>[0]): void =>
        callback(data)
      ipcRenderer.on('ssh:hostKeyPrompt', listener)
      return () => ipcRenderer.removeListener('ssh:hostKeyPrompt', listener)
    },

    // 待确认请求被取消（连接中止或超时），渲染进程需要关闭对应弹窗
    onHostKeyPromptClosed: (callback: (requestId: string) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, requestId: string): void => callback(requestId)
      ipcRenderer.on('ssh:hostKeyPromptClosed', listener)
      return () => ipcRenderer.removeListener('ssh:hostKeyPromptClosed', listener)
    },

    // 回应主机密钥的处理决定
    respondHostKey: (requestId: string, decision: 'accept' | 'reject'): void => {
      ipcRenderer.send('ssh:hostKeyDecision', requestId, decision)
    }
  },

  // 连接配置存储
  store: {
    getConnections: (): Promise<StoredConnection[]> => ipcRenderer.invoke('store:getConnections'),
    getConnection: (id: string): Promise<StoredConnection | undefined> =>
      ipcRenderer.invoke('store:getConnection', id),
    saveConnection: (conn: StoredConnection): Promise<void> =>
      ipcRenderer.invoke('store:saveConnection', conn),
    saveConnectionOrder: (items: ConnectionPosition[]): Promise<void> =>
      ipcRenderer.invoke('store:saveConnectionOrder', items),
    deleteConnection: (id: string): Promise<void> =>
      ipcRenderer.invoke('store:deleteConnection', id),
    getGroups: (): Promise<StoredGroup[]> => ipcRenderer.invoke('store:getGroups'),
    saveGroup: (group: StoredGroup): Promise<void> => ipcRenderer.invoke('store:saveGroup', group),
    saveGroupOrder: (ids: string[]): Promise<void> =>
      ipcRenderer.invoke('store:saveGroupOrder', ids),
    deleteGroup: (id: string): Promise<void> => ipcRenderer.invoke('store:deleteGroup', id),
    getSettings: (): Promise<AppSettings | null> => ipcRenderer.invoke('store:getSettings'),
    saveSettings: (settings: Partial<AppSettings>): Promise<void> =>
      ipcRenderer.invoke('store:saveSettings', settings),
    getKeys: (): Promise<KeyInfo[]> => ipcRenderer.invoke('store:getKeys'),
    deleteKey: (id: string): Promise<void> => ipcRenderer.invoke('store:deleteKey', id),
    generateKeyPair: (type: 'RSA' | 'ED25519', name: string): Promise<KeyInfo> =>
      ipcRenderer.invoke('store:generateKeyPair', type, name),
    importKey: (filePath: string, name: string): Promise<KeyInfo> =>
      ipcRenderer.invoke('store:importKey', filePath, name)
  },

  // 文件对话框
  dialog: {
    selectPrivateKey: (): Promise<string | null> => ipcRenderer.invoke('dialog:selectPrivateKey')
  },

  // SFTP 文件管理
  sftp: {
    list: (sessionId: string, remotePath: string): Promise<unknown> =>
      ipcRenderer.invoke('sftp:list', sessionId, remotePath),
    // 起始目录（登录用户主目录），主进程失败时回退为根目录
    home: (sessionId: string): Promise<string> => ipcRenderer.invoke('sftp:home', sessionId),
    download: (sessionId: string, remotePath: string, fileName: string): Promise<unknown> =>
      ipcRenderer.invoke('sftp:download', sessionId, remotePath, fileName),
    upload: (sessionId: string, remotePath: string): Promise<unknown> =>
      ipcRenderer.invoke('sftp:upload', sessionId, remotePath),
    mkdir: (sessionId: string, remotePath: string): Promise<unknown> =>
      ipcRenderer.invoke('sftp:mkdir', sessionId, remotePath),
    delete: (sessionId: string, remotePath: string, isDirectory: boolean): Promise<unknown> =>
      ipcRenderer.invoke('sftp:delete', sessionId, remotePath, isDirectory),

    // 监听传输进度
    onProgress: (
      callback: (data: {
        sessionId: string
        fileName: string
        type: 'upload' | 'download'
        percent: number
        transferred: number
        total: number
      }) => void
    ): (() => void) => {
      const listener = (_event: IpcRendererEvent, data: Parameters<typeof callback>[0]): void => {
        callback(data)
      }
      ipcRenderer.on('sftp:progress', listener)
      return () => ipcRenderer.removeListener('sftp:progress', listener)
    },

    // 断开 SFTP 子系统（保留 SSH 连接）
    disconnect: (sessionId: string): void => ipcRenderer.send('sftp:disconnect', sessionId)
  }
}

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-ignore (define in dts)
  window.api = api
}
