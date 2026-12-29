import type { AiSftpUiCommand, AiSftpView } from '../../../../shared/ai-sftp'

interface Dock {
  open: () => void
  current: () => boolean
}

interface Panel {
  snapshot: () => AiSftpView | undefined
  navigate: (path: string) => Promise<boolean>
}

// 在主窗口渲染进程内按连接和面板实例路由，从不根据窗口焦点猜测目标。
const docks = new Map<string, Dock>()
const panels = new Map<string, Panel>()
const pending = new Map<string, Set<(value: AiSftpView | null) => void>>()

export const sftpPaths = new Map<string, string>()

export function registerSftpDock(sessionId: string, dock: Dock): () => void {
  docks.set(sessionId, dock)
  return () => {
    if (docks.get(sessionId) !== dock) return
    docks.delete(sessionId)
    sftpPaths.delete(sessionId)
    for (const finish of pending.get(sessionId) ?? []) finish(null)
  }
}

export function registerSftpPanel(sessionId: string, panel: Panel): () => void {
  panels.set(sessionId, panel)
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
  const id = command.action === 'dock' ? command.sessionId : command.view.sessionId
  const dock = docks.get(id)
  if (!dock?.current()) return false
  if (command.action === 'dock') {
    dock.open()
    return ready(id, signal)
  }
  const panel = panels.get(id)
  const snapshot = panel?.snapshot()
  const { view } = command
  if (
    !panel ||
    !snapshot ||
    snapshot.busy ||
    snapshot.viewId !== view.viewId ||
    snapshot.path !== view.path ||
    snapshot.revision !== view.revision
  )
    return false
  if (!(await panel.navigate(command.path)) || signal?.aborted || panels.get(id) !== panel)
    return false
  return panel.snapshot() ?? false
}
