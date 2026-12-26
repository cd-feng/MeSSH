import { clipboard, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'

/** Electron 44 的剪贴板只在主进程可用；不向子框架和其他窗口授予读写权。 */
export function registerClipboardHandlers(getWindow: () => BrowserWindow | null): void {
  const requireMainFrame = (event: IpcMainInvokeEvent): void => {
    const win = getWindow()
    if (
      !win ||
      win.isDestroyed() ||
      event.sender !== win.webContents ||
      !event.senderFrame ||
      event.senderFrame !== win.webContents.mainFrame
    ) {
      throw new Error('剪贴板请求来源无效')
    }
  }

  ipcMain.handle('clipboard:readText', async (event): Promise<string> => {
    requireMainFrame(event)
    return clipboard.readText()
  })
  ipcMain.handle('clipboard:writeText', async (event, text: unknown): Promise<void> => {
    requireMainFrame(event)
    if (typeof text !== 'string') throw new TypeError('剪贴板仅支持纯文本')
    await clipboard.writeText(text)
  })
}
