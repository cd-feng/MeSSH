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

/**
 * Electron 的 `net.fetch(..., { redirect: 'manual' })` 遇到 302 会直接抛 "Redirect was cancelled"，
 * 而不是像标准 Fetch 那样返回 302 + Location。下载跳转改用 `net.request` 拦截 `redirect` 事件，
 * 既能跟随系统代理，又能在每一跳校验目标域名。
 */
function fetchForUpdate(url: string, init?: RequestInit): Promise<Response> {
  if (init?.redirect !== 'manual') {
    return net.fetch(url, init)
  }
  return new Promise<Response>((resolve, reject) => {
    const signal = init.signal
    if (signal?.aborted) {
      const err = new Error('已取消下载')
      err.name = 'AbortError'
      reject(err)
      return
    }
    const headers: Record<string, string> = {}
    if (init.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headers[key] = value
      })
    }
    const req = net.request({
      url,
      method: init.method ?? 'GET',
      redirect: 'manual',
      headers
    })

    let settled = false
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined
    let streamClosed = false

    const failStream = (err: Error): void => {
      if (streamClosed) return
      streamClosed = true
      signal?.removeEventListener('abort', onAbort)
      streamController?.error(err)
    }

    const onAbort = (): void => {
      const err = new Error('已取消下载')
      err.name = 'AbortError'
      if (!settled) {
        settled = true
        reject(err)
      } else if (streamController) {
        failStream(err)
      }
      req.abort()
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    req.once('redirect', (status, _method, redirectUrl) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      req.abort()
      resolve(new Response(null, { status, headers: { location: redirectUrl } }))
    })

    req.once('response', (res) => {
      if (settled) return
      settled = true
      const resHeaders = new Headers()
      for (const [key, value] of Object.entries(res.headers)) {
        if (Array.isArray(value)) {
          for (const item of value) resHeaders.append(key, item)
        } else if (typeof value === 'string') {
          resHeaders.set(key, value)
        }
      }
      const isNullBody = res.statusCode === 204 || res.statusCode === 205 || res.statusCode === 304
      if (isNullBody) {
        signal?.removeEventListener('abort', onAbort)
        req.abort()
        resolve(new Response(null, { status: res.statusCode, headers: resHeaders }))
        return
      }
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller
          res.on('data', (chunk: Buffer) => {
            if (!streamClosed) controller.enqueue(new Uint8Array(chunk))
          })
          res.once('end', () => {
            if (streamClosed) return
            streamClosed = true
            signal?.removeEventListener('abort', onAbort)
            controller.close()
          })
          res.once('error', (err) => failStream(err))
          res.once('aborted', () => {
            const err = new Error(signal?.aborted ? '已取消下载' : '下载连接已中断')
            if (signal?.aborted) err.name = 'AbortError'
            failStream(err)
          })
        },
        cancel() {
          streamClosed = true
          signal?.removeEventListener('abort', onAbort)
          req.abort()
        }
      })
      resolve(new Response(stream, { status: res.statusCode, headers: resHeaders }))
    })

    req.on('error', (err) => {
      if (!settled) {
        settled = true
        signal?.removeEventListener('abort', onAbort)
        reject(err)
      } else if (streamController) {
        failStream(err)
      }
    })

    req.end()
  })
}

/** 仅向主窗口主框架开放检查更新与安装包下载控制。 */
export function registerUpdateHandlers(
  storeService: StoreService,
  getWindow: () => BrowserWindow | null
): { dispose: () => void; checkFromMenu: () => void } {
  const service = new UpdateService({
    currentVersion: app.getVersion(),
    fetchImpl: fetchForUpdate,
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

  const checkFromMenu = (): void => {
    const win = getWindow()
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
    const notifyOpen = (): void => {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send('update:openModal')
      }
    }
    if (win.webContents.isLoading()) {
      win.webContents.once('did-finish-load', notifyOpen)
    } else {
      notifyOpen()
    }
    void service.check(true)
  }

  const dispose = (): void => {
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

  return { dispose, checkFromMenu }
}
