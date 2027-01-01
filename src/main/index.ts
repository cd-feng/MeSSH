import {
  app,
  shell,
  BrowserWindow,
  dialog,
  ipcMain,
  nativeTheme,
  safeStorage,
  screen
} from 'electron'
import { release } from 'node:os'
import { join } from 'path'
import { electronApp, is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import { sshService, SSHService } from './services/ssh.service'
import { ServerMetricsService } from './services/server-metrics.service'
import { StoreService } from './services/store.service'
import type { StoreChange, SessionEditorTarget, WindowRole } from '../shared/store'
import { focusWindow, registerWindowHandlers } from './ipc/window.handler'
import { registerSSHHandlers } from './ipc/ssh.handler'
import { registerStoreHandlers } from './ipc/store.handler'
import { registerSftpHandlers } from './ipc/sftp.handler'
import { registerClipboardHandlers } from './ipc/clipboard.handler'
import { registerAiHandlers } from './ipc/ai.handler'
import { registerUpdateHandlers } from './ipc/update.handler'
import { installApplicationMenu } from './menu'
import { createExitConfirmation } from './exit-confirmation'
import { centeredBounds, managerMinimum, mainMinimum, restoreMainBounds } from './window-bounds'
import { registerGpuStatus } from './gpu-status'

let mainWindow: BrowserWindow | null = null
const editors = new Map<BrowserWindow, SessionEditorTarget>()
const editorParents = new Map<BrowserWindow, 'main' | 'manager'>()
let filesWindow: BrowserWindow | null = null
const filesService = new SSHService()
let managerWindow: BrowserWindow | null = null
let keysWindow: BrowserWindow | null = null
let mainModalOpen = false
let windowBoundsTimer: NodeJS.Timeout | null = null
let storeService: StoreService
let serverMetricsService: ServerMetricsService | null = null
let resetAssistant: () => void
// macOS 在 Electron 44 / Chromium 152 下启用 under-window vibrancy + #00000000 透明底
// 会导致合成器局部重绘不清空旧帧，开关侧栏或切换皮肤时出现重影与背景断层。
// 改用不透明原生窗口基底并由应用内四套液态玻璃渐变与卡片毛玻璃渲染，可根除合成残影。
const macVibrancy = false
const windowsAcrylic = process.platform === 'win32' && Number(release().split('.')[2]) >= 22621

const exitConfirmation = createExitConfirmation({
  getConnectionCount: () => sshService.getConnectionCount() + filesService.getConnectionCount(),
  saveWindowSize: flushWindowBounds,
  disconnectAll: () => {
    sshService.disconnectAll()
    filesService.disconnectAll()
  }
})

/** 使用系统合成的窗口背景，避免透明窗导致的边缘缩放、最大化和阴影问题。 */
function configureWindowMaterial(win: BrowserWindow): void {
  let native = false
  let reduced = false
  const publish = (): void => {
    if (!win.isDestroyed()) win.webContents.send('theme:material', { native, reduced })
  }
  const update = (): void => {
    reduced = nativeTheme.prefersReducedTransparency || nativeTheme.shouldUseHighContrastColors
    const enable = !reduced && (macVibrancy || windowsAcrylic)
    if (enable !== native) {
      try {
        if (macVibrancy) win.setVibrancy(enable ? 'under-window' : null)
        if (windowsAcrylic) win.setBackgroundMaterial(enable ? 'acrylic' : 'none')
        if (enable) win.setBackgroundColor('#00000000')
        native = enable
      } catch (error) {
        native = false
        console.warn('[MeSSH] 系统材质不可用，使用应用内衬底', error)
      }
    }
    publish()
  }
  update()
  win.webContents.on('dom-ready', publish)
  nativeTheme.on('updated', update)
  win.once('closed', () => nativeTheme.removeListener('updated', update))
}

function flushWindowBounds(): void {
  if (windowBoundsTimer) {
    clearTimeout(windowBoundsTimer)
    windowBoundsTimer = null
  }
  if (!mainWindow || mainWindow.isDestroyed()) return
  const settings = storeService.getSettings()
  if (settings?.rememberWindowSize === false) return
  // 全屏和最小化只是临时状态，普通尺寸使用最大化之前的边界。
  const bounds = mainWindow.getNormalBounds()
  if (bounds.width <= 0 || bounds.height <= 0) return
  const maximized =
    mainWindow.isMinimized() || mainWindow.isFullScreen()
      ? settings?.windowMaximized
      : mainWindow.isMaximized()
  storeService.updateSettings({
    windowX: bounds.x,
    windowY: bounds.y,
    windowWidth: bounds.width,
    windowHeight: bounds.height,
    windowMaximized: maximized
  })
}

function managerBounds(owner: BrowserWindow, size?: Electron.Size): Electron.Rectangle {
  const bounds = owner.getBounds()
  return centeredBounds(bounds, screen.getDisplayMatching(bounds).workArea, size)
}

function isAllowedExternalUrl(rawUrl: string): boolean {
  try {
    const { protocol } = new URL(rawUrl)
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

function createAppWindow(
  role: WindowRole = 'main',
  owner?: BrowserWindow,
  editing = false
): BrowserWindow {
  const isMac = process.platform === 'darwin'
  const settings = owner ? null : storeService.getSettings()
  const sizes = {
    manager: { width: 720, height: 640 },
    files: { width: 820, height: 580 },
    editor: { width: 494, height: editing ? 490 : 354 },
    keys: { width: 680, height: 480 },
    main: undefined
  }
  const titles = {
    main: 'MeSSH',
    manager: '会话管理 · MeSSH',
    files: '文件管理 · MeSSH',
    editor: editing ? '编辑会话 · MeSSH' : '新建会话 · MeSSH',
    keys: '密钥管理器 · MeSSH'
  }
  const bounds = owner
    ? managerBounds(owner, sizes[role])
    : restoreMainBounds(
        settings,
        screen.getPrimaryDisplay().workArea,
        (rect) => screen.getDisplayMatching(rect).workArea
      )
  const minimum =
    role === 'editor'
      ? { width: 410, height: 306 }
      : role === 'keys'
        ? { width: 560, height: 360 }
        : owner
          ? managerMinimum
          : mainMinimum
  const attachParent =
    (role === 'manager' || role === 'editor' || role === 'keys') &&
    !mainModalOpen &&
    owner &&
    !owner.isDestroyed()
      ? owner
      : undefined
  const win = new BrowserWindow({
    ...bounds,
    ...(attachParent ? { parent: attachParent } : {}),
    minWidth: Math.min(minimum.width, bounds.width),
    minHeight: Math.min(minimum.height, bounds.height),
    show: false,
    // 从首帧就为系统材质保留透明背景，仍使用普通的可缩放窗口。
    ...((macVibrancy || windowsAcrylic) && { backgroundColor: '#00000000' }),
    autoHideMenuBar: true,
    ...(isMac
      ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 12, y: 8 } }
      : { frame: false }),
    title: titles[role],
    icon,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      additionalArguments: ['--messh-window=' + role],
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false
    }
  })
  configureWindowMaterial(win)
  if (!is.dev && !isMac) win.removeMenu()
  if (!is.dev && isMac) {
    win.webContents.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && input.meta && input.key.toLowerCase() === 'r') {
        event.preventDefault()
      }
    })
  }
  const devUrl =
    is.dev && process.env['ELECTRON_RENDERER_URL']
      ? URL.parse(process.env['ELECTRON_RENDERER_URL'])
      : null
  const devEntry = devUrl?.href
  const devOrigin = devUrl?.origin
  win.webContents.setWindowOpenHandler((details) => {
    if (
      (!devOrigin || URL.parse(details.url)?.origin !== devOrigin) &&
      isAllowedExternalUrl(details.url)
    ) {
      void shell.openExternal(details.url)
    }
    return { action: 'deny' }
  })

  win.webContents.on('will-navigate', (event, url) => {
    // Vite 更新依赖后会刷新当前入口。不能把刷新当作外链，也不能丢失已连接的终端。
    if (devOrigin && URL.parse(url)?.origin === devOrigin) {
      const connected =
        (role === 'main' && sshService.getConnectionCount() > 0) ||
        (role === 'files' && filesService.getConnectionCount() > 0)
      if (url !== devEntry || connected || win.webContents.getURL() !== devEntry) {
        event.preventDefault()
      }
      return
    }
    event.preventDefault()
    if (isAllowedExternalUrl(url)) {
      void shell.openExternal(url)
    }
  })

  win.on('maximize', () => win.webContents.send('window:maximized', true))
  win.on('unmaximize', () => win.webContents.send('window:maximized', false))
  win.on('enter-full-screen', () => win.webContents.send('window:fullScreen', true))
  win.on('leave-full-screen', () => win.webContents.send('window:fullScreen', false))
  win.once('ready-to-show', () => {
    if (settings?.rememberWindowSize && settings.windowMaximized) win.maximize()
    win.show()
  })
  if (devEntry) {
    void win.loadURL(devEntry)
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'))
  }
  return win
}

function syncOwnedWindowParents(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  const liveManager = managerWindow && !managerWindow.isDestroyed() ? managerWindow : null
  if (mainModalOpen) {
    // 主窗口展示主机密钥确认、登录验证、密钥管理或设置等弹窗时，临时解除子窗口附着，避免会话管理或编辑窗遮挡弹窗。
    for (const editor of editors.keys()) {
      if (!editor.isDestroyed()) editor.setParentWindow(null)
    }
    if (liveManager) liveManager.setParentWindow(null)
    return
  }
  if (liveManager) liveManager.setParentWindow(mainWindow)
  for (const editor of editors.keys()) {
    if (editor.isDestroyed()) continue
    const preferred =
      editorParents.get(editor) === 'manager' && liveManager ? liveManager : mainWindow
    editor.setParentWindow(preferred)
  }
}

function setMainModalActive(active: boolean): void {
  if (mainModalOpen === active) return
  mainModalOpen = active
  syncOwnedWindowParents()
  if (active && mainWindow && !mainWindow.isDestroyed()) {
    focusWindow(mainWindow)
  }
}

function openSessionManager(): void {
  if (!mainWindow) return
  if (managerWindow) {
    if (managerWindow.isMinimized()) managerWindow.restore()
    if (!managerWindow.isMaximized() && !managerWindow.isFullScreen()) {
      const { width, height } = managerWindow.getBounds()
      managerWindow.setBounds(managerBounds(mainWindow, { width, height }))
    }
    focusWindow(managerWindow)
    return
  }
  // 附着于主窗口的非模态子窗口，点击主窗口时保持置顶于主应用之上而不遮挡其他桌面软件。
  managerWindow = createAppWindow('manager', mainWindow)
  managerWindow.on('close', () => {
    // 关闭会话管理前，将归属其下的编辑窗改挂到主窗口，避免连带关闭未保存的会话表单。
    for (const [editor, kind] of editorParents) {
      if (kind !== 'manager' || editor.isDestroyed()) continue
      editorParents.set(editor, 'main')
      if (!mainModalOpen && mainWindow && !mainWindow.isDestroyed()) {
        editor.setParentWindow(mainWindow)
      } else {
        editor.setParentWindow(null)
      }
    }
  })
  managerWindow.once('closed', () => {
    managerWindow = null
  })
}

function openSessionEditor(owner: BrowserWindow, target: SessionEditorTarget): void {
  for (const [win, current] of editors) {
    if (current.editingId === target.editingId && current.groupId === target.groupId) {
      focusWindow(win)
      return
    }
  }
  const editor = createAppWindow('editor', owner, !!target.editingId)
  editors.set(editor, target)
  editorParents.set(editor, owner === managerWindow ? 'manager' : 'main')
  editor.once('closed', () => {
    editors.delete(editor)
    editorParents.delete(editor)
  })
}

function openFilesWindow(): void {
  if (!mainWindow) return
  if (filesWindow) {
    focusWindow(filesWindow)
    return
  }
  filesWindow = createAppWindow('files', mainWindow)
  filesService.setMainWindow(filesWindow)
  filesWindow.webContents.on('render-process-gone', () => filesService.disconnectAll())
  filesWindow.once('closed', () => {
    filesService.disconnectAll()
    filesWindow = null
  })
}

function openKeysWindow(owner?: BrowserWindow): void {
  const anchor =
    owner && !owner.isDestroyed()
      ? owner
      : mainWindow && !mainWindow.isDestroyed()
        ? mainWindow
        : undefined
  if (keysWindow && !keysWindow.isDestroyed()) {
    if (keysWindow.isMinimized()) keysWindow.restore()
    if (anchor && !keysWindow.isMaximized() && !keysWindow.isFullScreen()) {
      const { width, height } = keysWindow.getBounds()
      keysWindow.setBounds(managerBounds(anchor, { width, height }))
    }
    focusWindow(keysWindow)
    return
  }
  keysWindow = createAppWindow('keys', anchor)
  keysWindow.once('closed', () => {
    keysWindow = null
  })
}

function sessionService(sender: Electron.WebContents): SSHService {
  if (filesWindow?.webContents === sender) return filesService
  if (mainWindow?.webContents === sender) return sshService
  throw new Error('该窗口不能直接操作 SSH 会话')
}

function notifyChange(change: StoreChange): void {
  for (const win of [mainWindow, managerWindow, filesWindow, keysWindow, ...editors.keys()]) {
    if (win && !win.isDestroyed()) win.webContents.send('store:changed', change)
  }
}

function createWindow(): void {
  mainWindow = createAppWindow()
  exitConfirmation.guardWindow(mainWindow)
  mainWindow.webContents.on('render-process-gone', () => {
    setMainModalActive(false)
    serverMetricsService?.setActiveSession(null)
    resetAssistant()
  })
  mainWindow.webContents.on('did-start-navigation', (_, _url, inPlace, mainFrame) => {
    if (mainFrame && !inPlace) {
      setMainModalActive(false)
      serverMetricsService?.setActiveSession(null)
      resetAssistant()
    }
  })
  mainWindow.on('minimize', () => serverMetricsService?.setWindowVisible(false))
  mainWindow.on('hide', () => serverMetricsService?.setWindowVisible(false))
  mainWindow.on('restore', () => serverMetricsService?.setWindowVisible(true))
  mainWindow.on('show', () => serverMetricsService?.setWindowVisible(true))
  mainWindow.once('closed', () => {
    if (windowBoundsTimer) clearTimeout(windowBoundsTimer)
    windowBoundsTimer = null
    mainWindow = null
    mainModalOpen = false
    serverMetricsService?.setActiveSession(null)
    serverMetricsService?.setWindowVisible(false)
    resetAssistant()
    for (const editor of editors.keys()) editor.destroy()
    editorParents.clear()
    managerWindow?.destroy()
    filesWindow?.destroy()
    keysWindow?.destroy()
  })

  const scheduleBoundsSave = (): void => {
    if (windowBoundsTimer) {
      clearTimeout(windowBoundsTimer)
    }
    windowBoundsTimer = setTimeout(() => {
      try {
        flushWindowBounds()
      } catch (error) {
        console.error('保存窗口位置和大小失败', error)
      }
    }, 300)
  }
  mainWindow.on('move', scheduleBoundsSave)
  mainWindow.on('resize', scheduleBoundsSave)
  mainWindow.on('maximize', scheduleBoundsSave)
  mainWindow.on('unmaximize', scheduleBoundsSave)

  // 将主窗口引用传给 SSH 服务，用于数据转发
  sshService.setMainWindow(mainWindow)
}

const gotTheLock = app.requestSingleInstanceLock()

if (!gotTheLock) {
  app.quit()
} else {
  const disposeGpu = registerGpuStatus(() => mainWindow)
  app.once('will-quit', disposeGpu)

  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })

  app.whenReady().then(() => {
    electronApp.setAppUserModelId('com.funenc.messh')
    // 只允许持有单实例锁的主进程建库，safeStorage 也需要在 ready 后使用。
    try {
      storeService = new StoreService(app.getPath('userData'), safeStorage)
    } catch (error) {
      console.error('打开配置数据库失败', error)
      dialog.showErrorBox(
        'MeSSH 无法打开配置数据库',
        '请检查用户数据目录的读写权限、磁盘空间和数据库版本。原文件已保留。'
      )
      app.quit()
      return
    }
    app.once('will-quit', () => storeService.close())
    exitConfirmation.registerApp()

    const updateHandler = registerUpdateHandlers(storeService, () => mainWindow)
    app.once('will-quit', updateHandler.dispose)

    // macOS 应用菜单：显式使用中文，不依赖系统语言（见 menu-template.ts）
    installApplicationMenu({
      onCheckUpdates: () => {
        if (!mainWindow || mainWindow.isDestroyed()) createWindow()
        if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isLoading()) {
          setMainModalActive(true)
        }
        updateHandler.checkFromMenu()
      },
      onOpenSettings: () => {
        if (!mainWindow || mainWindow.isDestroyed()) createWindow()
        const win = mainWindow
        if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
        if (!win.webContents.isLoading()) setMainModalActive(true)
        focusWindow(win)
        const notifyOpen = (): void => {
          if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
            win.webContents.send('window:openSettings')
          }
        }
        if (win.webContents.isLoading()) {
          win.webContents.once('did-finish-load', notifyOpen)
        } else {
          notifyOpen()
        }
      }
    })

    app.on('browser-window-created', (_, window) => {
      // 移除 optimizer.watchWindowShortcuts(window) 防止其在生产环境中拦截 Ctrl+R
      // 从而导致终端内无法使用 reverse-i-search (Ctrl+R)
      if (is.dev) {
        window.webContents.on('before-input-event', (_event, input) => {
          if (input.type === 'keyDown') {
            if (input.code === 'F12') {
              window.webContents.toggleDevTools()
            }
          }
        })
      } else {
        // 生产环境中，我们拦截 Cmd/Ctrl+R 避免整个应用刷新，
        // 但对于终端内的 Ctrl+R 我们希望保留。
        // 注意：直接在主进程 preventDefault 会导致 renderer 连 keydown 都收不到。
        // 我们选择在 renderer 进程中去 preventDefault (xterm 默认会 preventDefault，应用层我们也可以加一层全局拦截)
      }
    })

    const initialSettings = storeService.getSettings()
    serverMetricsService = new ServerMetricsService({
      transport: {
        isConnected: (sessionId) => sshService.isSessionConnected(sessionId),
        openMonitorExec: (sessionId, command) => sshService.openMonitorExec(sessionId, command)
      },
      emit: (snapshot) => {
        if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
          mainWindow.webContents.send('ssh:serverMetrics', snapshot)
        }
      },
      enabled: initialSettings?.serverMonitorEnabled ?? true,
      intervalSec: initialSettings?.serverMonitorInterval ?? 1
    })
    const disposeMetricsEnd = sshService.onSessionEnded((sessionId) => {
      serverMetricsService?.handleSessionEnded(sessionId)
    })
    app.once('will-quit', () => {
      disposeMetricsEnd()
      serverMetricsService?.dispose()
      serverMetricsService = null
    })

    // 注册 IPC 处理器
    registerSSHHandlers(
      storeService,
      () => notifyChange('connections'),
      sessionService,
      () => mainWindow,
      serverMetricsService
    )
    registerStoreHandlers(
      storeService,
      notifyChange,
      () => managerWindow,
      (win) => editors.get(win)?.editingId,
      (latest) => {
        serverMetricsService?.updateConfig(
          latest.serverMonitorEnabled ?? true,
          latest.serverMonitorInterval ?? 1
        )
      },
      () => mainWindow,
      () => keysWindow
    )
    registerSftpHandlers(sessionService)
    registerClipboardHandlers(() => mainWindow)
    resetAssistant = registerAiHandlers(storeService, () => mainWindow, {
      notify: notifyChange,
      openManager: openSessionManager,
      openFiles: openFilesWindow
    })

    registerWindowHandlers({
      main: () => mainWindow,
      manager: () => managerWindow,
      files: () => filesWindow,
      keys: () => keysWindow,
      editors,
      openEditor: openSessionEditor,
      openManager: openSessionManager,
      openFiles: openFilesWindow,
      openKeys: openKeysWindow,
      setMainModalOpen: setMainModalActive
    })

    // IPC: 主题相关
    ipcMain.handle('theme:getSystem', () => {
      return nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
    })

    // IPC: 版本号
    ipcMain.handle('app:getVersion', () => {
      return app.getVersion()
    })

    createWindow()

    app.on('activate', function () {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })
}
