import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'
import type { HostKeyPromptPayload } from '../shared/host-key'
import type { ServerMetricsSnapshot } from '../shared/server-metrics'
import type { TerminalOutputFrame } from '../shared/terminal'
import type { AiApi, AiViewApi } from '../shared/ai'
import type { GpuStatus } from '../shared/gpu'
import type { UpdateApi } from '../shared/update'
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
  SessionManagerView,
  WindowRole,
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

function subscribe<T>(channel: string, callback: (value: T) => void): () => void {
  const listener = (_event: IpcRendererEvent, value: T): void => callback(value)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const role: WindowRole = process.argv.includes('--messh-window=files')
  ? 'files'
  : process.argv.includes('--messh-window=manager')
    ? 'manager'
    : process.argv.includes('--messh-window=editor')
      ? 'editor'
      : process.argv.includes('--messh-window=keys')
        ? 'keys'
        : 'main'

const ai: AiApi = {
  getConfig: () => ipcRenderer.invoke('ai:getConfig'),
  saveConfig: (input) => ipcRenderer.invoke('ai:saveConfig', input),
  updateQuick: (patch) => ipcRenderer.invoke('ai:updateQuick', patch),
  getFilePath: (file) => webUtils.getPathForFile(file),
  selectFiles: () => ipcRenderer.invoke('ai:selectFiles'),
  listModels: (input) => ipcRenderer.invoke('ai:listModels', input),
  modelCapabilities: (protocol, model) =>
    ipcRenderer.invoke('ai:modelCapabilities', protocol, model),
  testConfig: (input) => ipcRenderer.invoke('ai:testConfig', input),
  cancelTest: () => ipcRenderer.invoke('ai:cancelTest'),
  onConfigChanged: (cb) => subscribe('ai:configChanged', cb),
  getState: () => ipcRenderer.invoke('ai:getState'),
  start: (input) => ipcRenderer.invoke('ai:start', input),
  compact: (conversationId) => ipcRenderer.invoke('ai:compact', conversationId),
  control: (id, command, target) => ipcRenderer.invoke('ai:control', id, command, target),
  decide: (input) => ipcRenderer.invoke('ai:decide', input),
  forget: (id) => ipcRenderer.invoke('ai:forget', id),
  forgetAll: () => ipcRenderer.invoke('ai:forgetAll'),
  onState: (cb) => subscribe('ai:state', cb)
}
const aiView: AiViewApi = {
  onUi: (cb) => subscribe('ai:ui', cb),
  onCancel: (cb) => subscribe('ai:cancelUi', cb),
  ready: () => ipcRenderer.send('ai:uiReady'),
  reply: (id, value) => ipcRenderer.send('ai:reply', id, value)
}

const api = {
  ai,
  // 窗口控制
  window: {
    aiView,
    role,
    openEditor: (target: SessionEditorTarget): void =>
      ipcRenderer.send('window:openEditor', target),
    editorTarget: (): Promise<SessionEditorTarget> => ipcRenderer.invoke('window:editorTarget'),
    openFiles: (): void => ipcRenderer.send('window:openFiles'),
    isFullScreen: (): Promise<boolean> => ipcRenderer.invoke('window:isFullScreen'),
    toggleFullScreen: (): void => ipcRenderer.send('window:toggleFullScreen'),
    onFullScreenChange: (callback: (fullScreen: boolean) => void): (() => void) =>
      subscribe('window:fullScreen', callback),
    openManager: (): void => ipcRenderer.send('window:openManager'),
    connectSession: (id: string): void => ipcRenderer.send('window:connectSession', id),
    onConnectSession: (callback: (id: string) => void): (() => void) =>
      subscribe('window:connectSession', callback),
    openKeys: (): void => ipcRenderer.send('window:openKeys'),
    onOpenSettings: (callback: () => void): (() => void) =>
      subscribe('window:openSettings', callback),
    setMainModalOpen: (open: boolean): void => ipcRenderer.send('window:setMainModalOpen', open),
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

  // 应用信息
  app: {
    getVersion: (): Promise<string> => ipcRenderer.invoke('app:getVersion')
  },

  // 检查更新（仅主窗口暴露）
  update: {
    getState: () => ipcRenderer.invoke('update:getState'),
    check: () => ipcRenderer.invoke('update:check'),
    download: () => ipcRenderer.invoke('update:download'),
    cancelDownload: () => ipcRenderer.invoke('update:cancelDownload'),
    openDownloaded: () => ipcRenderer.invoke('update:openDownloaded'),
    revealDownloaded: () => ipcRenderer.invoke('update:revealDownloaded'),
    openReleasePage: () => ipcRenderer.invoke('update:openReleasePage'),
    skipVersion: (version) => ipcRenderer.invoke('update:skipVersion', version),
    onState: (cb) => subscribe('update:state', cb),
    onOpenModal: (cb) => subscribe('update:openModal', cb)
  } satisfies UpdateApi,

  // 剪贴板
  clipboard: {
    readText: (): Promise<string> => ipcRenderer.invoke('clipboard:readText'),
    writeText: (text: string): Promise<void> => ipcRenderer.invoke('clipboard:writeText', text)
  },

  // SSH 连接
  ssh: {
    onLoginPrompt: (callback: (data: LoginPrompt) => void): (() => void) =>
      subscribe('ssh:loginPrompt', callback),
    onLoginClosed: (callback: (id: string) => void): (() => void) =>
      subscribe('ssh:loginClosed', callback),
    answerLogin: (id: string, answer: LoginAnswer | null): void =>
      ipcRenderer.send('ssh:loginAnswer', id, answer),
    connect: (params: SessionRequest): Promise<ConnectResult> =>
      ipcRenderer.invoke('ssh:connect', params),

    openShell: (
      sessionId: string,
      cols: number,
      rows: number
    ): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke('ssh:openShell', sessionId, cols, rows),

    sendData: (
      sessionId: string,
      data: string,
      source?: 'input' | 'reply',
      inputId?: string
    ): void => ipcRenderer.send('ssh:sendData', sessionId, data, source, inputId),

    resize: (sessionId: string, cols: number, rows: number): void =>
      ipcRenderer.send('ssh:resize', sessionId, cols, rows),

    disconnect: (sessionId: string): void => ipcRenderer.send('ssh:disconnect', sessionId),

    // 确认一批终端输出已被解析，驱动主进程的输出流控
    ackOutput: (sessionId: string, generation: number, seq: number): void =>
      ipcRenderer.send('ssh:ackOutput', sessionId, generation, seq),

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
    onHostKeyPrompt: (callback: (data: HostKeyPromptPayload) => void): (() => void) => {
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
    },

    // 设置需要实时监控服务器资源的活动会话（仅主窗口）
    setMetricsSession: (sessionId: string | null): void => {
      ipcRenderer.send('ssh:setMetricsSession', sessionId)
    },

    // 监听服务器资源监控快照（仅主窗口）
    onServerMetrics: (callback: (snapshot: ServerMetricsSnapshot) => void): (() => void) =>
      subscribe('ssh:serverMetrics', callback)
  },

  // 连接配置存储
  store: {
    onChanged: (callback: (change: StoreChange) => void): (() => void) =>
      subscribe('store:changed', callback),
    getConnections: (): Promise<ConnectionSummary[]> => ipcRenderer.invoke('store:getConnections'),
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
    exportPublicKey: (id: string): Promise<string | null> =>
      ipcRenderer.invoke('store:exportPublicKey', id),
    copyPublicKey: (id: string): Promise<void> => ipcRenderer.invoke('store:copyPublicKey', id),
    getKeys: (): Promise<KeyInfo[]> => ipcRenderer.invoke('store:getKeys'),
    renameKey: (id: string, name: string): Promise<void> =>
      ipcRenderer.invoke('store:renameKey', id, name),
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

// 辅助窗口不接收 AI 助手、终端、剪贴板或私钥文件接口。
const { aiView: _omitAiView, setMainModalOpen: _omitSetMainModalOpen, ...auxWindowApi } = api.window
void _omitAiView
void _omitSetMainModalOpen

const exposed =
  role === 'files'
    ? {
        window: auxWindowApi,
        app: api.app,
        theme: api.theme,
        store: {
          getConnections: api.store.getConnections,
          getGroups: api.store.getGroups,
          getKeys: api.store.getKeys,
          getSettings: api.store.getSettings,
          onChanged: api.store.onChanged
        },
        ssh: {
          connect: api.ssh.connect,
          disconnect: api.ssh.disconnect,
          onError: api.ssh.onError,
          onClosed: api.ssh.onClosed,
          onHostKeyPrompt: api.ssh.onHostKeyPrompt,
          onHostKeyPromptClosed: api.ssh.onHostKeyPromptClosed,
          respondHostKey: api.ssh.respondHostKey,
          onLoginPrompt: api.ssh.onLoginPrompt,
          onLoginClosed: api.ssh.onLoginClosed,
          answerLogin: api.ssh.answerLogin
        },
        sftp: api.sftp
      }
    : role === 'keys'
      ? {
          window: auxWindowApi,
          app: api.app,
          theme: api.theme,
          dialog: {
            selectPrivateKey: api.dialog.selectPrivateKey
          },
          store: {
            onChanged: api.store.onChanged,
            getSettings: api.store.getSettings,
            getKeys: api.store.getKeys,
            renameKey: api.store.renameKey,
            deleteKey: api.store.deleteKey,
            generateKeyPair: api.store.generateKeyPair,
            exportPublicKey: api.store.exportPublicKey,
            copyPublicKey: api.store.copyPublicKey,
            importKey: api.store.importKey
          }
        }
      : role === 'manager' || role === 'editor'
        ? {
            window: auxWindowApi,
            app: api.app,
            theme: api.theme,
            store: {
              ...(role === 'manager' && {
                getManagerView: (): Promise<SessionManagerView> =>
                  ipcRenderer.invoke('store:getManagerView'),
                saveManagerView: (view: SessionManagerView): Promise<void> =>
                  ipcRenderer.invoke('store:saveManagerView', view)
              }),
              onChanged: api.store.onChanged,
              getConnections: api.store.getConnections,
              ...(role === 'editor' && {
                getConnection: (id: string): Promise<StoredConnection | undefined> =>
                  ipcRenderer.invoke('store:getConnection', id)
              }),
              saveConnection: api.store.saveConnection,
              deleteConnection: api.store.deleteConnection,
              saveConnectionOrder: api.store.saveConnectionOrder,
              getGroups: api.store.getGroups,
              saveGroup: api.store.saveGroup,
              deleteGroup: api.store.deleteGroup,
              saveGroupOrder: api.store.saveGroupOrder,
              getSettings: api.store.getSettings,
              getKeys: api.store.getKeys
            }
          }
        : api

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('api', exposed)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-ignore (define in dts)
  window.api = exposed
}
