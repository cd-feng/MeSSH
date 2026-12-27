import type { AiSftpUiCommand, AiSftpView } from '../../../../shared/ai-sftp'

interface Dock {
  open: () => void
  hide: () => void
  resize: (width: number) => number
  current: () => boolean
}

interface Panel {
  snapshot: () => AiSftpView | undefined
  navigate: (path: string) => Promise<boolean>
  close: () => void
  settled: () => void
}

interface FileWindowController {
  current: () => string | null
  attach: (id: string, label: string) => boolean
  release: (id: string) => void
}

// 在各自渲染进程内独立维护，按连接和面板实例路由，从不根据窗口焦点猜测目标。
const docks = new Map<string, Dock>()
const panels = new Map<string, Panel>()
const hidden = new Map<string, AiSftpView>()
const pending = new Map<string, Set<(value: AiSftpView | null) => void>>()
let fileWindow: FileWindowController | undefined

export const sftpPaths = new Map<string, string>()

export function registerSftpDock(sessionId: string, dock: Dock): () => void {
  docks.set(sessionId, dock)
  return () => {
    if (docks.get(sessionId) !== dock) return
    docks.delete(sessionId)
    hidden.delete(sessionId)
    sftpPaths.delete(sessionId)
    for (const finish of pending.get(sessionId) ?? []) finish(null)
  }
}

export function registerFileWindow(controller: FileWindowController): () => void {
  fileWindow = controller
  return () => {
    if (fileWindow === controller) fileWindow = undefined
  }
}

export function registerSftpPanel(sessionId: string, panel: Panel): () => void {
  panels.set(sessionId, panel)
  hidden.delete(sessionId)
  return () => {
    if (panels.get(sessionId) === panel) panels.delete(sessionId)
  }
}

export function sftpDirectoryLoaded(sessionId: string): void {
  const snapshot = panels.get(sessionId)?.snapshot()
  if (snapshot?.busy) return
  for (const finish of pending.get(sessionId) ?? []) finish(snapshot ?? null)
}

/** 首次打开面板要等真实目录加载结果，不能假设 setState 之后马上就绪。 */
function ready(sessionId: string, signal?: AbortSignal): Promise<AiSftpView | null> {
  const current = panels.get(sessionId)?.snapshot()
  if (current && !current.busy) return Promise.resolve(current)
  return new Promise((resolve) => {
    const requests = pending.get(sessionId) ?? new Set()
    pending.set(sessionId, requests)
    const cancel = (): void => finish(null)
    const timeout = setTimeout(cancel, 12000)
    const finish = (value: AiSftpView | null): void => {
      if (!requests.delete(finish)) return
      clearTimeout(timeout)
      if (!requests.size) pending.delete(sessionId)
      signal?.removeEventListener('abort', cancel)
      resolve(value)
    }
    requests.add(finish)
    signal?.addEventListener('abort', cancel, { once: true })
    if (signal?.aborted) cancel()
  })
}

export async function executeSftpUi(
  command: AiSftpUiCommand,
  signal?: AbortSignal
): Promise<unknown> {
  if (signal?.aborted) return false
  if (command.action === 'state') return fileWindow ? { sessionId: fileWindow.current() } : false
  const id = 'view' in command ? command.view.sessionId : command.sessionId
  const dock = docks.get(id)
  if (command.action === 'attach') {
    const controller = fileWindow
    if (!controller?.attach(id, command.label)) return false
    const view = await ready(id, signal)
    if (!view || signal?.aborted || controller !== fileWindow || controller.current() !== id) {
      if (controller === fileWindow && controller.current() === id) controller.release(id)
      return false
    }
    return view
  }
  if (command.action === 'dock') {
    if (!dock?.current()) return false
    dock.open()
    return ready(id, signal)
  }
  if (!dock?.current() && fileWindow?.current() !== id) return false
  const panel = panels.get(id)
  const snapshot = hidden.get(id) ?? panel?.snapshot()
  if (command.action === 'snapshot') return snapshot ?? false
  if (command.action === 'settled') {
    panel?.settled()
    return true
  }
  const { view } = command
  if (
    !snapshot ||
    snapshot.busy ||
    snapshot.viewId !== view.viewId ||
    snapshot.path !== view.path ||
    snapshot.revision !== view.revision
  )
    return false
  if (command.action === 'close' || command.action === 'release') {
    if (snapshot.hidden && dock) {
      hidden.delete(id)
      sftpPaths.delete(id)
      window.api.sftp.disconnect(id)
    } else if (panel) panel.close()
    else return false
    return true
  }
  if (!panel || snapshot.hidden) return false
  if (command.action === 'navigate') {
    if (!(await panel.navigate(command.path)) || signal?.aborted || panels.get(id) !== panel)
      return false
    return panel.snapshot() ?? false
  }
  if (!dock) return false
  if (command.action === 'resize') return dock.resize(command.width)
  if (command.action === 'hide') {
    hidden.set(id, { ...snapshot, hidden: true })
    dock.hide()
    return true
  }
  return false
}
