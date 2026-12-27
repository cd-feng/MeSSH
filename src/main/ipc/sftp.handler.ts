/**
 * SFTP IPC 处理器
 * 暴露 SFTP 相关功能给渲染进程
 */
import { ipcMain, dialog, BrowserWindow } from 'electron'
import type { SessionService } from './ssh.handler'
import { getLocalFileName } from './sftp-path'

export function registerSftpHandlers(serviceFor: SessionService): void {
  // 列出目录
  ipcMain.handle('sftp:list', async (_event, sessionId: string, remotePath: string) => {
    return serviceFor(_event.sender).sftpList(sessionId, remotePath)
  })

  // 起始目录（登录用户主目录），失败时由主进程回退为根目录
  ipcMain.handle('sftp:home', async (_event, sessionId: string) => {
    return serviceFor(_event.sender).sftpHome(sessionId)
  })

  // 下载文件（带进度回调）
  ipcMain.handle(
    'sftp:download',
    async (_event, sessionId: string, remotePath: string, fileName: string) => {
      // 弹出保存对话框
      const result = await dialog.showSaveDialog(BrowserWindow.fromWebContents(_event.sender)!, {
        title: '保存文件',
        defaultPath: fileName
      })
      if (result.canceled || !result.filePath) {
        return { success: false, error: '已取消' }
      }
      return serviceFor(_event.sender).sftpDownload(
        sessionId,
        remotePath,
        result.filePath,
        fileName
      )
    }
  )

  // 上传文件（带进度回调）
  ipcMain.handle('sftp:upload', async (_event, sessionId: string, remotePath: string) => {
    // 弹出文件选择对话框
    const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(_event.sender)!, {
      title: '选择要上传的文件',
      properties: ['openFile', 'multiSelections']
    })
    if (result.canceled || result.filePaths.length === 0) {
      return { success: false, error: '已取消' }
    }

    const results: { file: string; success: boolean; error?: string }[] = []
    for (const localPath of result.filePaths) {
      const fileName = getLocalFileName(localPath)
      const targetPath = remotePath === '/' ? `/${fileName}` : `${remotePath}/${fileName}`
      const r = await serviceFor(_event.sender).sftpUpload(
        sessionId,
        localPath,
        targetPath,
        fileName
      )
      results.push({ file: fileName, ...r })
    }
    const failed = results.filter((r) => !r.success)
    if (failed.length === 0) {
      return { success: true, count: results.length }
    }
    return {
      success: false,
      error: `${failed.length} 个文件上传失败: ${failed.map((f) => f.file).join(', ')}`
    }
  })

  // 创建目录
  ipcMain.handle('sftp:mkdir', async (_event, sessionId: string, remotePath: string) => {
    return serviceFor(_event.sender).sftpMkdir(sessionId, remotePath)
  })

  // 删除文件或空目录
  ipcMain.handle(
    'sftp:delete',
    async (_event, sessionId: string, remotePath: string, isDirectory: boolean) => {
      return serviceFor(_event.sender).sftpDelete(sessionId, remotePath, isDirectory)
    }
  )

  // 断开 SFTP 子系统（保留 SSH 连接）
  ipcMain.on('sftp:disconnect', (_event, sessionId: string) => {
    serviceFor(_event.sender).sftpDisconnect(sessionId)
  })
}
