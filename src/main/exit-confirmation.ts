import { app, dialog, powerMonitor, type BrowserWindow, type MessageBoxOptions } from 'electron'

interface ExitOptions {
  getConnectionCount: () => number
  saveWindowSize: () => void
  disconnectAll: () => void
  platform?: NodeJS.Platform
}

interface ExitConfirmation {
  /** 仅由取得单实例锁的进程在 app ready 后注册。 */
  registerApp(): void
  /** 每次创建主窗口时调用，包括 macOS 在 Dock 中重新打开。 */
  guardWindow(window: BrowserWindow): void
}

type Action = 'close' | 'quit'

function messageOptions(action: Action, count: number, signal: AbortSignal): MessageBoxOptions {
  const quit = action === 'quit'
  const verb = quit ? '退出' : '关闭窗口'
  return {
    type: count > 0 ? 'warning' : 'question',
    title: 'MeSSH',
    message: quit ? '确定退出 MeSSH 吗？' : '确定关闭窗口吗？',
    detail: count > 0 ? `将断开 ${count} 个 SSH 连接，正在进行的文件传输可能中断。` : undefined,
    buttons: ['取消', count > 0 ? `断开并${verb}` : verb],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    signal
  }
}

/** 统一处理原生关窗和应用退出；无需渲染进程在线或响应 IPC。 */
export function createExitConfirmation(options: ExitOptions): ExitConfirmation {
  const platform = options.platform ?? process.platform
  let registered = false
  let current: BrowserWindow | null = null
  let pending: AbortController | null = null
  let approved: Action | null = null
  let cleaned = false

  function cleanup(): void {
    if (cleaned) return
    cleaned = true
    // closed 时窗口已被销毁，正常路径必须在重新发出 close / quit 前保存尺寸。
    try {
      if (current && !current.isDestroyed()) options.saveWindowSize()
    } catch (error) {
      console.error('[MeSSH] 退出时保存窗口尺寸失败:', error)
    }
    try {
      options.disconnectAll()
    } catch (error) {
      console.error('[MeSSH] 退出时清理连接失败:', error)
    }
  }

  function cancelPrompt(): void {
    pending?.abort()
    pending = null
  }

  async function confirm(action: Action): Promise<void> {
    const request = new AbortController()
    pending = request
    const owner = current
    try {
      if (owner?.isMinimized()) owner.restore()
      if (owner && !owner.isVisible()) owner.show()
      const prompt = messageOptions(action, options.getConnectionCount(), request.signal)
      const result = await (owner
        ? dialog.showMessageBox(owner, prompt)
        : dialog.showMessageBox(prompt))
      // 原生弹框可能在窗口已被替换或系统已要求关机后才返回。
      if (request.signal.aborted || owner !== current || owner?.isDestroyed()) return
      if (result.response !== 1) {
        owner?.focus()
        return
      }
      approved = action
      cleanup()
      if (action === 'quit') app.quit()
      else owner?.close()
    } catch (error) {
      if (request.signal.aborted) return
      approved = null
      console.error('[MeSSH] 关闭或退出确认失败:', error)
      if (owner && !owner.isDestroyed()) owner.focus()
    } finally {
      if (pending === request) pending = null
    }
  }

  function intercept(event: { preventDefault(): void }, action: Action): void {
    // quit 会重新触发 before-quit 和 close；仅批准关窗不能顺带授权退出应用。
    if (approved === 'quit' || approved === action) return
    event.preventDefault()
    if (!pending && !approved) void confirm(action)
  }

  function onShutdown(): void {
    approved = 'quit'
    cancelPrompt()
    cleanup()
  }

  return {
    registerApp(): void {
      if (registered) return
      registered = true
      app.on('before-quit', (event) => intercept(event, 'quit'))
      app.on('window-all-closed', () => {
        // 正常关窗已经通过 app.quit() 退出；这里只有意外销毁时才需要补退出。
        if (platform !== 'darwin' && !approved) {
          onShutdown()
          app.quit()
        }
      })
      if (platform !== 'win32') powerMonitor.on('shutdown', onShutdown)
    },
    guardWindow(window): void {
      if (window === current) return
      cancelPrompt()
      current = window
      approved = null
      cleaned = false
      window.on('close', (event) => {
        if (window === current) intercept(event, platform === 'darwin' ? 'close' : 'quit')
      })
      if (platform === 'win32') {
        // query-session-end 仍可能被其他应用取消，只在确定注销时清理。
        window.once('session-end', () => {
          if (window === current) onShutdown()
        })
      }
      window.once('closed', () => {
        if (window !== current) return
        cancelPrompt()
        cleanup()
        current = null
        if (approved === 'close') approved = null
      })
    }
  }
}
