import { app, type BrowserWindow } from 'electron'
import {
  DEFAULT_SETTINGS,
  type ConnectionSummary,
  type ConnectResult,
  type StoreChange
} from '../../../shared/store'
import { connectStored } from '../../services/connection-coordinator'
import { sshService } from '../../services/ssh.service'
import type { StoreService } from '../../services/store.service'
import { appTool } from './app'
import { ToolRegistry } from './registry'
import { sessionsTool } from './sessions'
import { sftpTool } from './sftp'
import { terminalTool } from './terminal'

export interface AiDesktop {
  notify: (change: StoreChange) => void
  openManager: () => void
  openFiles: () => void
}

/** 将精简后的 4 组工具（terminal / sessions / sftp / app）注册到统一 ToolRegistry。 */
export function desktopTools(
  store: StoreService,
  owner: () => BrowserWindow | null,
  desktop: AiDesktop
): ToolRegistry {
  const notify = (): void => desktop.notify('connections')
  const login = (
    expected: ConnectionSummary,
    sessionId: string,
    signal: AbortSignal,
    onStage: (line: string) => void,
    suggestedKeyId?: string
  ): Promise<ConnectResult> => {
    const win = owner()
    if (!win || win.isDestroyed()) return Promise.resolve({ success: false, cancelled: true })
    if (suggestedKeyId && !store.getKeyReferences().some((key) => key.id === suggestedKeyId))
      return Promise.resolve({ success: false, error: '选择的托管密钥不存在' })
    const { connectionTimeout, keepaliveInterval } = store.getSettings() ?? DEFAULT_SETTINGS
    return connectStored({
      store,
      service: sshService,
      sender: win.webContents,
      expected,
      suggestedKeyId,
      signal,
      onStage,
      notify,
      request: {
        connectionId: expected.id,
        sessionId,
        timeout: connectionTimeout,
        keepaliveInterval
      }
    })
  }

  return new ToolRegistry({
    terminal: terminalTool({
      service: sshService,
      getConnection: (id) => store.getConnectionSummary(id),
      login
    }),
    sessions: sessionsTool({
      store,
      notify
    }),
    sftp: sftpTool({
      service: sshService,
      openFiles: desktop.openFiles
    }),
    app: appTool({
      platform: process.platform,
      version: app.getVersion(),
      config: () => store.getAiConfig(),
      settings: () => store.getSettings() ?? DEFAULT_SETTINGS,
      saveSettings: (patch) => {
        store.updateSettings(patch)
        desktop.notify('theme')
      },
      keys: () => store.getKeyReferences(),
      openManager: desktop.openManager,
      openFiles: desktop.openFiles
    })
  })
}
