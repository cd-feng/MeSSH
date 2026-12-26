/**
 * SSH IPC 处理器
 * 处理渲染进程发来的 SSH 相关请求
 */
import { ipcMain } from 'electron'
import { sshService, SSHConnectParams } from '../services/ssh.service'
import { storeService } from '../services/store.service'

export function registerSSHHandlers(): void {
  // 建立 SSH 连接
  ipcMain.handle(
    'ssh:connect',
    async (_event, params: SSHConnectParams): Promise<{ success: boolean; error?: string }> => {
      // 如果认证方式为密钥，从管理器中取出私钥
      if (params.authType === 'key' && params.keyId) {
        try {
          const keyEntity = storeService.getKeyWithPrivate(params.keyId)
          if (!keyEntity) {
            return { success: false, error: `找不到在此系统中托管的密钥 (ID: ${params.keyId})` }
          }
          // 在实际给 SSH2 用的时候，把私钥解出放到 params.privateKey 中传给 ssh.service
          params.privateKey = keyEntity.privateKeyRaw
        } catch (err) {
          return { success: false, error: `密钥解析失败: ${(err as Error).message}` }
        }
      }

      const result = await sshService.connect(params)

      // 连接成功后更新最后连接时间
      if (result.success) {
        const connections = storeService.getConnections()
        const conn = connections.find(
          (c) => c.host === params.host && c.port === params.port && c.username === params.username
        )
        if (conn) {
          try {
            storeService.updateLastConnected(conn.id)
          } catch (error) {
            // SSH 已建立，辅助元数据写入失败不能把活跃 session 伪装成连接失败。
            console.error('更新最后连接时间失败:', error)
          }
        }
      }

      return result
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
    sshService.disconnect(sessionId)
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
    sshService.respondHostKey(requestId, decision)
  })

  // 检查连接状态
  ipcMain.handle('ssh:isConnected', (_event, sessionId: string): boolean => {
    return sshService.isConnected(sessionId)
  })
}
