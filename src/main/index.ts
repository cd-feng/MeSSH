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
import { StoreService } from './services/store.service'
import type { StoreChange, SessionEditorTarget, WindowRole } from '../shared/store'
import { focusWindow, registerWindowHandlers } from './ipc/window.handler'
import { registerSSHHandlers } from './ipc/ssh.handler'
import { registerStoreHandlers } from './ipc/store.handler'
import { registerSftpHandlers } from './ipc/sftp.handler'
import { registerClipboardHandlers } from './ipc/clipboard.handler'
import { registerAiHandlers } from './ipc/ai.handler'
import { installApplicationMenu } from './menu'
import { createExitConfirmation } from './exit-confirmation'
import { centeredBounds, managerMinimum, mainMinimum, restoreMainBounds } from './window-bounds'
import { registerGpuStatus } from './gpu-status'

let mainWindow: BrowserWindow | null = null
const editors = new Map<BrowserWindow, SessionEditorTarget>()
let filesWindow: BrowserWindow | null = null
const filesService = new SSHService()
let managerWindow: BrowserWindow | null = null
let windowBoundsTimer: NodeJS.Timeout | null = null
let storeService: StoreService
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
    manager: { width: 720, height: 540 },
    files: { width: 820, height: 580 },
    editor: { width: 494, height: editing ? 490 : 354 },
    main: undefined
  }
  const titles = {
    main: 'MeSSH',
    manager: '会话管理 · MeSSH',
    files: '文件管理 · MeSSH',
    editor: editing ? '编辑会话 · MeSSH' : '新建会话 · MeSSH'
  }
  const bounds = owner
    ? managerBounds(owner, sizes[role])
    : restoreMainBounds(
        settings,
        screen.getPrimaryDisplay().workArea,
        (rect) => screen.getDisplayMatching(rect).workArea
      )
  const minimum =
    role === 'editor' ? { width: 410, height: 306 } : owner ? managerMinimum : mainMinimum
  const win = new BrowserWindow({
    ...bounds,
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
  win.webContents.setWindowOpenHandler((details) => {
    if (isAllowedExternalUrl(details.url)) {
      void shell.openExternal(details.url)
    }
    return { action: 'deny' }
  })

  win.webContents.on('will-navigate', (event, url) => {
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
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    void win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'))
  }
  return win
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
  // 独立非模态窗口，切回终端时不遮挡主窗口。
  managerWindow = createAppWindow('manager', mainWindow)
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
  editor.once('closed', () => editors.delete(editor))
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

function sessionService(sender: Electron.WebContents): SSHService {
  if (filesWindow?.webContents === sender) return filesService
  if (mainWindow?.webContents === sender) return sshService
  throw new Error('该窗口不能直接操作 SSH 会话')
}

function notifyChange(change: StoreChange): void {
  for (const win of [mainWindow, managerWindow, filesWindow, ...editors.keys()]) {
    if (win && !win.isDestroyed()) win.webContents.send('store:changed', change)
  }
}

function createWindow(): void {
  mainWindow = createAppWindow()
  exitConfirmation.guardWindow(mainWindow)
  mainWindow.webContents.on('render-process-gone', resetAssistant)
  mainWindow.webContents.on('did-start-navigation', (_, _url, inPlace, mainFrame) => {
    if (mainFrame && !inPlace) resetAssistant()
  })
  mainWindow.once('closed', () => {
    if (windowBoundsTimer) clearTimeout(windowBoundsTimer)
    windowBoundsTimer = null
    mainWindow = null
    resetAssistant()
    for (const editor of editors.keys()) editor.destroy()
    managerWindow?.destroy()
    filesWindow?.destroy()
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

    // macOS 应用菜单：显式使用中文，不依赖系统语言（见 menu-template.ts）
    installApplicationMenu()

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

    // 注册 IPC 处理器
    registerSSHHandlers(storeService, () => notifyChange('connections'), sessionService)
    registerStoreHandlers(
      storeService,
      notifyChange,
      () => managerWindow,
      (win) => editors.get(win)?.editingId
    )
    registerSftpHandlers(sessionService)
    registerClipboardHandlers(() => mainWindow)
    resetAssistant = registerAiHandlers(storeService, () => mainWindow, {
      filesService,
      window: (role) => {
        if (role === 'main') return mainWindow
        if (role === 'manager') return managerWindow
        if (role === 'files') return filesWindow
        return editors.size === 1 ? (editors.keys().next().value ?? null) : null
      },
      notify: notifyChange,
      openManager: openSessionManager,
      openFiles: openFilesWindow,
      editSession: (target) => {
        if (
          !mainWindow ||
          (target.editingId && !storeService.getConnectionSummary(target.editingId)) ||
          (target.groupId && !storeService.getGroups().some((g) => g.id === target.groupId))
        )
          return false
        openSessionEditor(mainWindow, target)
        return true
      },
      openExternal: async (url) => {
        if (!isAllowedExternalUrl(url)) throw new Error('仅支持 HTTP 或 HTTPS 链接')
        await shell.openExternal(url)
      },
      quit: () => app.quit()
    })

    registerWindowHandlers({
      main: () => mainWindow,
      manager: () => managerWindow,
      files: () => filesWindow,
      editors,
      openEditor: openSessionEditor,
      openManager: openSessionManager,
      openFiles: openFilesWindow
    })

    // IPC: 主题相关
    ipcMain.handle('theme:getSystem', () => {
      return nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
    })

    // IPC: 平台信息
    ipcMain.handle('app:getPlatform', () => {
      return process.platform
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
