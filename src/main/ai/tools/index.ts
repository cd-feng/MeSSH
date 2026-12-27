import { app, type BrowserWindow } from 'electron'
import {
  DEFAULT_SETTINGS,
  type ConnectionSummary,
  type SessionEditorTarget,
  type StoreChange,
  type WindowRole
} from '../../../shared/store'
import { connectStored } from '../../services/connection-coordinator'
import { sshService, type SSHService } from '../../services/ssh.service'
import type { StoreService } from '../../services/store.service'
import { testPi } from '../pi-adapter'
import { applicationTools } from './application'
import { catalogTools } from './catalog'
import { addCatalogViews } from './catalog-views'
import { dockerTools } from './docker'
import { keyTools } from './keys'
import { sftpTools } from './sftp'
import { tabTools } from './tabs'
import { terminalTools } from './terminal'
import { ToolRegistry } from './registry'

export interface AiDesktop {
  window: (role: WindowRole) => BrowserWindow | null
  filesService: SSHService
  notify: (change: StoreChange) => void
  openManager: () => void
  openFiles: () => void
  editSession: (target: SessionEditorTarget) => boolean
  openExternal: (url: string) => Promise<void>
  quit: () => void
}

/** 工具只持有完成业务所需的依赖。窗口、登录和本机对话框均在运行时再次定位。 */
export function desktopTools(store: StoreService, desktop: AiDesktop): ToolRegistry {
  const notify = (): void => desktop.notify('connections')
  const login =
    (role: 'main' | 'files', service: SSHService) =>
    (
      expected: ConnectionSummary,
      sessionId: string,
      signal: AbortSignal,
      onStage: (line: string) => void
    ) => {
      const win = desktop.window(role)
      if (!win || win.isDestroyed()) return Promise.resolve({ success: false, cancelled: true })
      const { connectionTimeout, keepaliveInterval } = store.getSettings() ?? DEFAULT_SETTINGS
      return connectStored({
        store,
        service,
        sender: win.webContents,
        expected,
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
  const { tabs, connect } = tabTools({
    service: sshService,
    prepare: (id) => sshService.prepareTaskShell(id),
    reusable: (id) => sshService.commandsFor(id)?.state === 'ready',
    ready: async (id, signal) => (await sshService.commandsFor(id)?.waitReady({ signal })) ?? false,
    get: (id) => store.getConnectionSummary(id),
    all: () => store.getConnections(),
    login: login('main', sshService)
  })
  const catalog = catalogTools({ store, notify, connect })
  addCatalogViews(catalog, store, desktop)
  const registry: ToolRegistry = new ToolRegistry({
    ...applicationTools({
      platform: process.platform,
      version: app.getVersion(),
      window: desktop.window,
      editSession: desktop.editSession,
      config: () => store.getAiConfig(),
      settings: () => store.getSettings() ?? DEFAULT_SETTINGS,
      saveSettings: (patch) => {
        store.updateSettings(patch)
        desktop.notify('theme')
      },
      quit: desktop.quit,
      openExternal: desktop.openExternal,
      test: (signal) => testPi(store.resolveAiConfig(), signal),
      describe: (name, action) => registry.describe(name, action)
    }),
    ...catalog,
    tabs,
    ...terminalTools(sshService),
    docker: dockerTools(sshService),
    keys: keyTools(store, desktop),
    sftp: sftpTools({
      store,
      main: sshService,
      files: desktop.filesService,
      window: desktop.window,
      openFiles: async () => desktop.openFiles(),
      login: login('files', desktop.filesService)
    })
  })
  return registry
}
