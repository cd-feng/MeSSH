import type { SessionEditorTarget } from '../../shared/store'
import { ipcMain, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'

export function focusWindow(win: BrowserWindow): void {
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

/** 窗口按钮只控制发出请求的主框架，管理窗口把会话 ID 交给主窗口打开。 */
interface WindowActions {
  main: () => BrowserWindow | null
  manager: () => BrowserWindow | null
  files: () => BrowserWindow | null
  editors: Map<BrowserWindow, SessionEditorTarget>
  openEditor: (owner: BrowserWindow, target: SessionEditorTarget) => void
  openManager: () => void
  openFiles: () => void
  setKeysOpen?: (open: boolean) => void
}

export function registerWindowHandlers({
  main,
  manager,
  files,
  editors,
  openEditor,
  openFiles,
  openManager,
  setKeysOpen
}: WindowActions): void {
  function owner(event: IpcMainEvent | IpcMainInvokeEvent): BrowserWindow | undefined {
    return [main(), manager(), files(), ...editors.keys()].find(
      (win): win is BrowserWindow =>
        !!win &&
        !win.isDestroyed() &&
        win.webContents === event.sender &&
        win.webContents.mainFrame === event.senderFrame
    )
  }

  ipcMain.on('window:minimize', (event) => owner(event)?.minimize())
  ipcMain.on('window:maximize', (event) => {
    const win = owner(event)
    if (win?.isMaximized()) win.unmaximize()
    else win?.maximize()
  })
  ipcMain.on('window:close', (event) => owner(event)?.close())
  ipcMain.handle('window:isMaximized', (event) => owner(event)?.isMaximized() ?? false)
  ipcMain.handle('window:isFullScreen', (event) => owner(event)?.isFullScreen() ?? false)
  ipcMain.on('window:toggleFullScreen', (event) => {
    const win = owner(event)
    if (win && win === main()) win.setFullScreen(!win.isFullScreen())
  })
  ipcMain.on('window:openManager', (event) => {
    if (owner(event) === main()) openManager()
  })
  ipcMain.on('window:openFiles', (event) => {
    if (owner(event) === main()) openFiles()
  })
  ipcMain.on('window:openEditor', (event, target: SessionEditorTarget) => {
    const source = owner(event)
    if (!source || (source !== main() && source !== manager())) return
    const editingId = typeof target?.editingId === 'string' ? target.editingId : undefined
    if (editingId && source !== manager()) return
    const groupId = typeof target?.groupId === 'string' ? target.groupId : undefined
    openEditor(source, { editingId, groupId })
  })
  ipcMain.handle('window:editorTarget', (event) => {
    const source = owner(event)
    if (!source || !editors.has(source)) throw new Error('找不到会话编辑窗口')
    return editors.get(source)
  })
  ipcMain.on('window:connectSession', (event, id: unknown) => {
    const win = main()
    const source = owner(event)
    if (
      !win ||
      !source ||
      (source !== manager() && !editors.has(source)) ||
      typeof id !== 'string' ||
      !id
    )
      return
    if (source === manager()) source.close()
    focusWindow(win)
    win.webContents.send('window:connectSession', id)
  })
  ipcMain.on('window:openKeys', (event) => {
    const win = main()
    const source = owner(event)
    if (!win || !source || (source !== manager() && source !== files() && !editors.has(source)))
      return
    setKeysOpen?.(true)
    focusWindow(win)
    win.webContents.send('window:openKeys')
  })
  ipcMain.on('window:setKeysOpen', (event, open: unknown) => {
    if (owner(event) !== main() || typeof open !== 'boolean') return
    setKeysOpen?.(open)
  })
}
