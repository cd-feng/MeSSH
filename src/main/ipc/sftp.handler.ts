/**
 * SFTP IPC 处理器
 * 暴露 SFTP 相关功能给渲染进程
 */
import { ipcMain, dialog, BrowserWindow } from 'electron'
import type { SessionService } from './ssh.handler'
import { getLocalFileName } from './sftp-path'
import {
  cancelTransfer,
  finishTransfer,
  onProgress,
  reserveTransfer,
  transferBusy,
  type Transfer
} from '../services/sftp-transfer'

export async function selectSftpSources(owner: BrowserWindow): Promise<string[]> {
  const result = await dialog.showOpenDialog(owner, {
    title: '选择要上传的文件',
    properties: ['openFile', 'multiSelections']
  })
  return result.canceled ? [] : result.filePaths
}

export async function selectSftpDestination(
  owner: BrowserWindow,
  fileName: string
): Promise<string | undefined> {
  // 远端名称只能作为文件名提示，不能决定本机目标目录。
  const name = getLocalFileName(fileName)
  const defaultPath =
    /[\p{Cc}\p{Bidi_Control}<>:"|?*]/u.test(name) || name === '.' || name === '..'
      ? 'download'
      : name
  const result = await dialog.showSaveDialog(owner, { title: '保存文件', defaultPath })
  return result.canceled ? undefined : result.filePath
}

const occupied = { success: false, error: '此连接已有文件传输，请等待完成。' }
const cancelled = { success: false, error: '已取消' }

async function manualTransfer(
  owner: object,
  id: string,
  direction: Transfer['direction'],
  run: (transfer: Transfer) => Promise<{ success: boolean; error?: string; count?: number }>
): Promise<{ success: boolean; error?: string; count?: number }> {
  const transfer = reserveTransfer(owner, id, direction)
  if (!transfer) return occupied
  try {
    const result = await run(transfer)
    finishTransfer(
      transfer,
      result.success
        ? 'ok'
        : transfer.completed
          ? 'partial'
          : result.error === '已取消'
            ? 'cancelled'
            : 'failed'
    )
    return result
  } catch {
    finishTransfer(transfer, 'failed')
    return { success: false, error: '文件传输未完成，请检查连接和文件权限。' }
  }
}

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
      const service = serviceFor(_event.sender)
      const token = service.sftpToken(sessionId)
      return manualTransfer(service, sessionId, 'download', async (transfer) => {
        const destination = await selectSftpDestination(
          BrowserWindow.fromWebContents(_event.sender)!,
          fileName
        )
        if (
          !destination ||
          transfer.abort.signal.aborted ||
          !token ||
          token !== service.sftpToken(sessionId)
        )
          return cancelled
        return service.sftpDownload(
          sessionId,
          remotePath,
          destination,
          fileName,
          onProgress(transfer)
        )
      })
    }
  )

  // 上传文件（带进度回调）
  ipcMain.handle('sftp:upload', async (_event, sessionId: string, remotePath: string) => {
    const service = serviceFor(_event.sender)
    const token = service.sftpToken(sessionId)
    return manualTransfer(service, sessionId, 'upload', async (transfer) => {
      const paths = await selectSftpSources(BrowserWindow.fromWebContents(_event.sender)!)
      if (!paths.length) return cancelled
      transfer.count = paths.length
      const failed: string[] = []
      for (const localPath of paths) {
        if (transfer.abort.signal.aborted || !token || token !== service.sftpToken(sessionId))
          return cancelled
        const fileName = getLocalFileName(localPath)
        const targetPath = remotePath === '/' ? `/${fileName}` : `${remotePath}/${fileName}`
        const r = await service.sftpUpload(
          sessionId,
          localPath,
          targetPath,
          fileName,
          onProgress(transfer)
        )
        if (r.success) transfer.completed++
        else failed.push(fileName)
      }
      if (!failed.length) return { success: true, count: paths.length }
      return { success: false, error: `${failed.length} 个文件上传失败: ${failed.join(', ')}` }
    })
  })

  // 创建目录
  ipcMain.handle('sftp:mkdir', async (_event, sessionId: string, remotePath: string) => {
    const service = serviceFor(_event.sender)
    return transferBusy(service, sessionId) ? occupied : service.sftpMkdir(sessionId, remotePath)
  })

  // 删除文件或空目录
  ipcMain.handle(
    'sftp:delete',
    async (_event, sessionId: string, remotePath: string, isDirectory: boolean) => {
      const service = serviceFor(_event.sender)
      return transferBusy(service, sessionId)
        ? occupied
        : service.sftpDelete(sessionId, remotePath, isDirectory)
    }
  )

  // 断开 SFTP 子系统（保留 SSH 连接）
  ipcMain.on('sftp:disconnect', (_event, sessionId: string) => {
    const service = serviceFor(_event.sender)
    cancelTransfer(service, sessionId)
    service.sftpDisconnect(sessionId)
  })
}
