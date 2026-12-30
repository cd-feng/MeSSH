import { app, ipcMain, net, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { existsSync } from 'node:fs'
import { UPDATE_RELEASES_URL, isAllowedUpdateUrl, type UpdateState } from '../../shared/update'
import type { StoreService } from '../services/store.service'
import { UpdateService } from '../services/update.service'

function assertMainWindow(
  event: IpcMainInvokeEvent,
  getWindow: () => BrowserWindow | null
): BrowserWindow {
  const win = getWindow()
  if (
    !win ||
    win.isDestroyed() ||
    win.webContents.isDestroyed() ||
    event.sender !== win.webContents ||
    !event.senderFrame ||
    event.senderFrame !== win.webContents.mainFrame
  ) {
    throw new Error('更新请求来源无效')
  }
  return win
}

/** 仅向主窗口主框架开放检查更新与安装包下载控制。 */
export function registerUpdateHandlers(
  storeService: StoreService,
  getWindow: () => BrowserWindow | null
): () => void {
  const service = new UpdateService({
    currentVersion: app.getVersion(),
    fetchImpl: net.fetch.bind(net),
    getDownloadsDir: () => app.getPath('downloads'),
    isAutoCheckEnabled: () => storeService.getSettings()?.autoCheckUpdates !== false,
    getSkippedVersion: () => storeService.getSettings()?.skippedUpdateVersion,
    saveSkippedVersion: (version) =>
      storeService.updateSettings({ skippedUpdateVersion: version ?? '' }),
    onStateChange: (state: UpdateState) => {
      const win = getWindow()
      if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
      win.webContents.send('update:state', state)
    }
  })

  service.startSchedule()

  ipcMain.handle('update:getState', (event): UpdateState => {
    assertMainWindow(event, getWindow)
    return service.getState()
  })

  ipcMain.handle('update:check', (event): Promise<UpdateState> => {
    assertMainWindow(event, getWindow)
    return service.check(true)
  })

  ipcMain.handle('update:download', (event): Promise<UpdateState> => {
    assertMainWindow(event, getWindow)
    return service.download()
  })

  ipcMain.handle('update:cancelDownload', (event): void => {
    assertMainWindow(event, getWindow)
    service.cancelDownload()
  })

  ipcMain.handle('update:openDownloaded', async (event): Promise<boolean> => {
    assertMainWindow(event, getWindow)
    const filePath = service.getState().downloadedPath
    if (!filePath || !existsSync(filePath)) {
      service.invalidateDownloaded()
      return false
    }
    const err = await shell.openPath(filePath)
    if (err) throw new Error(err)
    return true
  })

  ipcMain.handle('update:revealDownloaded', (event): void => {
    assertMainWindow(event, getWindow)
    const filePath = service.getState().downloadedPath
    if (!filePath || !existsSync(filePath)) {
      service.invalidateDownloaded()
      return
    }
    shell.showItemInFolder(filePath)
  })

  ipcMain.handle('update:openReleasePage', async (event): Promise<void> => {
    assertMainWindow(event, getWindow)
    const url = service.getState().release?.releaseUrl ?? UPDATE_RELEASES_URL
    if (!isAllowedUpdateUrl(url)) throw new Error('无效的发布页地址')
    await shell.openExternal(url)
  })

  ipcMain.handle('update:skipVersion', (event, version: unknown): void => {
    assertMainWindow(event, getWindow)
    if (typeof version !== 'string') throw new Error('无效的版本号')
    service.skipVersion(version)
  })

  return () => {
    service.dispose()
    ipcMain.removeHandler('update:getState')
    ipcMain.removeHandler('update:check')
    ipcMain.removeHandler('update:download')
    ipcMain.removeHandler('update:cancelDownload')
    ipcMain.removeHandler('update:openDownloaded')
    ipcMain.removeHandler('update:revealDownloaded')
    ipcMain.removeHandler('update:openReleasePage')
    ipcMain.removeHandler('update:skipVersion')
  }
}
