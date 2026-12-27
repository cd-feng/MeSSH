/**
 * SSH IPC 处理器
 * 处理渲染进程发来的 SSH 相关请求
 */
import { ipcMain, type WebContents } from 'electron'
import type { SessionRequest, LoginAnswer, ConnectResult } from '../../shared/store'
import { sshService, type SSHService } from '../services/ssh.service'
import type { StoreService } from '../services/store.service'
import { prepareLogin, CANCEL_LOGIN } from '../services/session-login'
import { askLogin, answerLogin, cancelLogin } from './login-prompts'

export type SessionService = (sender: WebContents) => SSHService

export function registerSSHHandlers(
  storeService: Pick<
    StoreService,
    'getConnection' | 'getKeyWithPrivate' | 'updateLastConnected' | 'saveLogin'
  >,
  onConnected: () => void,
  serviceFor: SessionService = () => sshService
): void {
  ipcMain.on('ssh:loginAnswer', (event, requestId: string, answer: LoginAnswer | null) => {
    if (event.sender.mainFrame === event.senderFrame) answerLogin(event.sender, requestId, answer)
  })
  ipcMain.handle(
    'ssh:connect',
    async ({ sender }, request: SessionRequest): Promise<ConnectResult> => {
      const { connectionId, sessionId, timeout, keepaliveInterval } = request
      const service = serviceFor(sender)
      try {
        const connection = storeService.getConnection(connectionId)
        if (!connection) return { success: false, error: '会话已删除，请重新选择' }
        const auth = await prepareLogin(connection, storeService, (prompt) =>
          askLogin(sender, sessionId, prompt)
        )
        const result = await service.connect({
          sessionId,
          host: connection.host,
          port: connection.port,
          authType: connection.authType,
          username: auth.username,
          login: auth.login,
          timeout,
          keepaliveInterval
        })
        if (!result.success) return { ...result, cancelled: result.error === CANCEL_LOGIN }
        let warning = result.warning
        try {
          auth.save()
        } catch {
          warning = [warning, '已连接，但登录信息未能保存。请检查会话和系统密钥库。']
            .filter(Boolean)
            .join(' ')
        }
        try {
          storeService.updateLastConnected(connectionId)
        } catch (error) {
          console.error('更新最后连接时间失败:', error)
        }
        onConnected()
        return warning ? { ...result, warning } : result
      } catch (error) {
        const reason = error instanceof Error ? error.message : '无法读取会话'
        return { success: false, error: reason, cancelled: reason === CANCEL_LOGIN }
      } finally {
        cancelLogin(sender, sessionId)
      }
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
  ipcMain.on('ssh:sendData', (_event, sessionId: string, data: string) => {
    if (typeof sessionId !== 'string' || typeof data !== 'string' || !data) return
    sshService.sendData(sessionId, data)
  })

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
  ipcMain.on('ssh:hostKeyDecision', (_event, requestId: string, decision: 'accept' | 'reject') => {
    serviceFor(_event.sender).respondHostKey(requestId, decision)
  })

  // 检查连接状态
  ipcMain.handle('ssh:isConnected', (_event, sessionId: string): boolean => {
    return serviceFor(_event.sender).isConnected(sessionId)
  })
}
