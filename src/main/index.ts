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
import { sshService } from './services/ssh.service'
import { StoreService } from './services/store.service'
import { registerSSHHandlers } from './ipc/ssh.handler'
import { registerStoreHandlers } from './ipc/store.handler'
import { registerSftpHandlers } from './ipc/sftp.handler'
import { registerClipboardHandlers } from './ipc/clipboard.handler'
import { installApplicationMenu } from './menu'
import { createExitConfirmation } from './exit-confirmation'
import { registerGpuStatus } from './gpu-status'

let mainWindow: BrowserWindow | null = null
let windowResizeTimer: NodeJS.Timeout | null = null
let storeService: StoreService

const exitConfirmation = createExitConfirmation({
  getConnectionCount: () => sshService.getConnectionCount(),
  saveWindowSize: flushWindowSizeSave,
  disconnectAll: () => sshService.disconnectAll()
})

/** 使用系统合成的窗口背景，避免透明窗导致的边缘缩放、最大化和阴影问题。 */
function configureWindowMaterial(win: BrowserWindow): void {
  const mac = process.platform === 'darwin'
  const acrylic = process.platform === 'win32' && Number(release().split('.')[2]) >= 22621
  let native = false
  let reduced = false
  const publish = (): void => {
    if (!win.isDestroyed()) win.webContents.send('theme:material', { native, reduced })
  }
  const update = (): void => {
    reduced = nativeTheme.prefersReducedTransparency || nativeTheme.shouldUseHighContrastColors
    const enable = !reduced && (mac || acrylic)
    if (enable !== native) {
      try {
        if (mac) win.setVibrancy(enable ? 'under-window' : null)
        if (acrylic) win.setBackgroundMaterial(enable ? 'acrylic' : 'none')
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

function flushWindowSizeSave(): void {
  if (windowResizeTimer) {
    clearTimeout(windowResizeTimer)
    windowResizeTimer = null
  }
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (mainWindow.isMaximized() || mainWindow.isFullScreen()) return

  const settings = storeService.getSettings()
  if (!settings?.rememberWindowSize) return

  const [width, height] = mainWindow.getSize()
  storeService.updateSettings({ windowWidth: width, windowHeight: height })
}

function getInitialWindowSize(): { width: number; height: number } {
  const DEFAULT_WIDTH = 1200
  const DEFAULT_HEIGHT = 800
  const MIN_WIDTH = 900
  const MIN_HEIGHT = 600

  const settings = storeService.getSettings()
  if (!settings?.rememberWindowSize || !settings.windowWidth || !settings.windowHeight) {
    return { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT }
  }

  // 避免上次记录的分辨率在当前屏幕上超界
  const primaryDisplay = screen.getPrimaryDisplay()
  const { width: maxScreenWidth, height: maxScreenHeight } = primaryDisplay.workAreaSize

  const clampedWidth = Math.max(MIN_WIDTH, Math.min(settings.windowWidth, maxScreenWidth))
  const clampedHeight = Math.max(MIN_HEIGHT, Math.min(settings.windowHeight, maxScreenHeight))

  return { width: clampedWidth, height: clampedHeight }
}

function isAllowedExternalUrl(rawUrl: string): boolean {
  try {
    const { protocol } = new URL(rawUrl)
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

function createWindow(): void {
  const isMac = process.platform === 'darwin'
  const initialSize = getInitialWindowSize()

  mainWindow = new BrowserWindow({
    width: initialSize.width,
    height: initialSize.height,
    minWidth: 900,
    minHeight: 600,
    show: false,
    autoHideMenuBar: true,
    ...(isMac
      ? {
          titleBarStyle: 'hiddenInset' as const,
          trafficLightPosition: { x: 12, y: 10 }
        }
      : {
          // Windows/Linux 使用无边框窗口，避免系统按钮与自定义按钮重复
          frame: false
        }),
    title: 'MeSSH',
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  exitConfirmation.guardWindow(mainWindow)
  configureWindowMaterial(mainWindow)

  if (!is.dev) {
    if (isMac) {
      mainWindow.webContents.on('before-input-event', (event, input) => {
        if (input.type === 'keyDown' && input.meta && input.key.toLowerCase() === 'r') {
          event.preventDefault()
        }
      })
    } else {
      mainWindow.removeMenu()
    }
  }

  mainWindow.on('ready-to-show', () => {
    mainWindow?.show()
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    if (isAllowedExternalUrl(details.url)) {
      void shell.openExternal(details.url)
    }
    return { action: 'deny' }
  })

  mainWindow.webContents.on('will-navigate', (event, url) => {
    event.preventDefault()
    if (isAllowedExternalUrl(url)) {
      void shell.openExternal(url)
    }
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })

  // 监听窗口调整并防抖持久化
  mainWindow.on('resize', () => {
    if (windowResizeTimer) {
      clearTimeout(windowResizeTimer)
    }
    windowResizeTimer = setTimeout(() => {
      try {
        flushWindowSizeSave()
      } catch (error) {
        console.error('保存窗口尺寸失败', error)
      }
    }, 400)
  })

  // 将主窗口引用传给 SSH 服务，用于数据转发
  sshService.setMainWindow(mainWindow)

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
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
    registerSSHHandlers(storeService)
    registerStoreHandlers(storeService)
    registerSftpHandlers()
    registerClipboardHandlers(() => mainWindow)

    // IPC: 窗口控制
    ipcMain.on('window:minimize', () => {
      mainWindow?.minimize()
    })

    ipcMain.on('window:maximize', () => {
      if (mainWindow?.isMaximized()) {
        mainWindow.unmaximize()
      } else {
        mainWindow?.maximize()
      }
    })

    ipcMain.on('window:close', () => {
      mainWindow?.close()
    })

    ipcMain.handle('window:isMaximized', () => {
      return mainWindow?.isMaximized() ?? false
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

    mainWindow?.on('maximize', () => {
      mainWindow?.webContents.send('window:maximized', true)
    })

    mainWindow?.on('unmaximize', () => {
      mainWindow?.webContents.send('window:maximized', false)
    })

    app.on('activate', function () {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })
}
