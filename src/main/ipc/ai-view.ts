import { randomUUID } from 'node:crypto'
import type { BrowserWindow, IpcMainEvent } from 'electron'
import type { AiUiRequest, AiUiCommand } from '../../shared/ai'

type MainWindowLookup = () => BrowserWindow | null | undefined

interface Pending {
  window: BrowserWindow
  send: () => void
  finish: (response?: unknown) => void
}

function live(win: BrowserWindow | null | undefined): win is BrowserWindow {
  return !!win && !win.isDestroyed() && !win.webContents.isDestroyed()
}

/** 处理主窗口初始化与第一次渲染的时间差。不依赖定时等待，不接受子框架或旧窗口的回执。 */
export class AiViewRouter {
  private readonly ready = new WeakSet<BrowserWindow>()
  private readonly pending = new Map<string, Pending>()
  constructor(private readonly owner: MainWindowLookup) {}

  private fromSender(event: IpcMainEvent): BrowserWindow | undefined {
    if (!event.senderFrame || event.sender.mainFrame !== event.senderFrame) return
    const win = this.owner()
    return live(win) && win.webContents === event.sender ? win : undefined
  }

  mounted(event: IpcMainEvent): void {
    const win = this.fromSender(event)
    if (!win) return
    if (!this.ready.has(win)) {
      this.ready.add(win)
      win.webContents.once('did-start-loading', () => {
        this.ready.delete(win)
        for (const waiting of this.pending.values()) if (waiting.window === win) waiting.finish()
      })
    }
    for (const waiting of this.pending.values()) if (waiting.window === win) waiting.send()
  }

  reply(event: IpcMainEvent, id: string, value: unknown): void {
    const waiting = this.pending.get(id)
    if (waiting && this.fromSender(event) === waiting.window) waiting.finish(value)
  }

  clear(): void {
    for (const request of this.pending.values()) request.finish()
  }

  request(command: AiUiCommand, signal: AbortSignal, timeoutMs = 15_000): Promise<unknown> {
    signal.throwIfAborted()
    const win = this.owner()
    if (!live(win)) return Promise.reject(new Error('找不到目标窗口或不允许该操作'))
    const contents = win.webContents
    const id = randomUUID()
    return new Promise((resolve, reject) => {
      let sent = false
      const cancel = (): void => finish()
      const timer = setTimeout(cancel, Math.min(timeoutMs, 600_000))
      const finish = (response?: unknown): void => {
        if (!this.pending.delete(id)) return
        clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
        win.removeListener('closed', cancel)
        contents.removeListener('render-process-gone', cancel)
        if (response === undefined) {
          if (sent && live(win)) win.webContents.send('ai:cancelUi', id)
          reject(new Error('界面操作已取消或未收到回执'))
        } else resolve(response)
      }
      const send = (): void => {
        if (sent) return
        if (!live(win) || signal.aborted || win !== this.owner()) return cancel()
        sent = true
        win.webContents.send('ai:ui', { id, command } satisfies AiUiRequest)
      }
      this.pending.set(id, { window: win, send, finish })
      win.once('closed', cancel)
      win.webContents.once('render-process-gone', cancel)
      signal.addEventListener('abort', cancel, { once: true })
      if (this.ready.has(win)) send()
    })
  }
}
