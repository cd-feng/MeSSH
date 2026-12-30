/**
 * SSH IPC 处理器
 * 处理渲染进程发来的 SSH 相关请求
 */
import { ipcMain, type BrowserWindow, type WebContents } from 'electron'
import type { SessionRequest, LoginAnswer, ConnectResult } from '../../shared/store'
import { sshService, type SSHService } from '../services/ssh.service'
import type { ServerMetricsService } from '../services/server-metrics.service'
import { connectStored, type LoginStore } from '../services/connection-coordinator'
import { answerLogin, cancelLogin } from './login-prompts'

export type SessionService = (sender: WebContents) => SSHService

export function registerSSHHandlers(
  storeService: LoginStore,
  onConnected: () => void,
  serviceFor: SessionService = () => sshService,
  mainWindow?: () => BrowserWindow | null,
  serverMetrics?: ServerMetricsService
): void {
  ipcMain.on('ssh:loginAnswer', (event, requestId: string, answer: LoginAnswer | null) => {
    if (event.sender.mainFrame === event.senderFrame) answerLogin(event.sender, requestId, answer)
  })
  ipcMain.handle(
    'ssh:connect',
    async ({ sender, senderFrame }, request: SessionRequest): Promise<ConnectResult> => {
      if (!senderFrame || sender.mainFrame !== senderFrame)
        return { success: false, error: '该窗口不能发起登录' }
      return connectStored({
        service: serviceFor(sender),
        store: storeService,
        sender,
        request,
        notify: onConnected
      })
    }
  )

  // 打开 Shell
  ipcMain.handle(
    'ssh:openShell',
    async (
      _event,
      sessionId: string,
      cols: number,
      rows: number
    ): Promise<{ success: boolean; error?: string }> => {
      return sshService.openShell(sessionId, cols, rows)
    }
  )

  // 发送数据到 Shell
  ipcMain.on(
    'ssh:sendData',
    (event, sessionId: string, data: string, source?: 'input' | 'reply', inputId?: string) => {
      if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) return
      if (typeof sessionId !== 'string' || typeof data !== 'string' || !data) return
      if (inputId !== undefined && (typeof inputId !== 'string' || !inputId || inputId.length > 64))
        return
      // 单向 IPC 没有接收异常的调用方。窗口已经关闭或不属于 SSH 服务时丢弃迟到输入。
      try {
        if (serviceFor(event.sender) !== sshService) return
      } catch {
        return
      }
      sshService.sendData(sessionId, data, source === 'reply' ? 'reply' : 'input', inputId)
    }
  )

  // 调整终端大小
  ipcMain.on('ssh:resize', (_event, sessionId: string, cols: number, rows: number) => {
    sshService.resize(sessionId, cols, rows)
  })

  // 断开连接
  ipcMain.on('ssh:disconnect', (_event, sessionId: string) => {
    cancelLogin(_event.sender, sessionId)
    serviceFor(_event.sender).disconnect(sessionId)
  })

  // 渲染进程确认一批终端输出已解析，用于主进程输出流控
  ipcMain.on('ssh:ackOutput', (_event, sessionId: string, generation: number, seq: number) => {
    if (
      typeof sessionId !== 'string' ||
      !Number.isSafeInteger(generation) ||
      generation < 1 ||
      !Number.isSafeInteger(seq) ||
      seq < 1
    ) {
      return
    }
    sshService.ackOutput(sessionId, generation, seq)
  })

  // 渲染进程对主机密钥确认弹窗的回应（接受 / 拒绝）
  ipcMain.on('ssh:hostKeyDecision', (event, requestId: string, decision: 'accept' | 'reject') => {
    if (!event.senderFrame || event.sender.mainFrame !== event.senderFrame) return
    if (typeof requestId !== 'string' || !requestId) return
    try {
      serviceFor(event.sender).respondHostKey(requestId, decision)
    } catch {
      // 忽略来自非会话窗口的迟到或无效回应
    }
  })

  // 仅主窗口主框架可指定当前需要实时监控服务器资源的活动会话
  ipcMain.on('ssh:setMetricsSession', (event, sessionId: unknown) => {
    const win = mainWindow?.()
    if (
      !win ||
      win.isDestroyed() ||
      event.sender !== win.webContents ||
      !event.senderFrame ||
      event.senderFrame !== win.webContents.mainFrame
    ) {
      return
    }
    if (sessionId !== null && (typeof sessionId !== 'string' || sessionId.length > 128)) return
    serverMetrics?.setActiveSession(sessionId)
  })
}
