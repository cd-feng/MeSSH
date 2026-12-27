import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SSHService } from './ssh.service'
import { registerSftpHandlers } from '../ipc/sftp.handler'
import {
  finishTransfer,
  latestTransfer,
  onProgress,
  reserveTransfer,
  transferBusy
} from './sftp-transfer'

type Handler = (event: unknown, ...args: unknown[]) => unknown
const { handlers, open, save } = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  open: vi.fn(),
  save: vi.fn()
}))
vi.mock('electron', () => ({
  ipcMain: {
    handle: (name: string, fn: Handler) => handlers.set(name, fn),
    on: (name: string, fn: Handler) => handlers.set(name, fn)
  },
  BrowserWindow: { fromWebContents: (sender: unknown) => sender },
  dialog: { showOpenDialog: open, showSaveDialog: save }
}))

describe('SFTP 手动与助手共用传输状态', () => {
  const event = { sender: { id: 'window' } }
  const id = 'session'
  let token: symbol
  let service: SSHService
  beforeEach(() => {
    vi.resetAllMocks()
    handlers.clear()
    token = Symbol('sftp')
    service = {
      sftpToken: () => token,
      sftpUpload: vi.fn(async () => ({ success: true })),
      sftpDownload: vi.fn(async () => ({ success: true })),
      sftpDisconnect: vi.fn(),
      sftpDelete: vi.fn(),
      sftpMkdir: vi.fn()
    } as unknown as SSHService
    registerSftpHandlers(() => service)
  })

  it('同一连接禁止并发传输和目录变更，不同窗口服务独立', async () => {
    const transfer = reserveTransfer(service, id, 'upload')!
    const elsewhere = {}
    expect(reserveTransfer(elsewhere, id, 'download')).toBeDefined()
    expect(reserveTransfer(service, id, 'download')).toBeUndefined()
    for (const action of ['upload', 'download', 'mkdir', 'delete']) {
      expect(
        await handlers.get('sftp:' + action)!(event, id, '/demo', 'example.txt')
      ).toMatchObject({ success: false })
    }
    expect(open).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
    expect(service.sftpDelete).not.toHaveBeenCalled()
    expect(service.sftpMkdir).not.toHaveBeenCalled()
    finishTransfer(transfer, 'ok')
    expect(transferBusy(service, id)).toBe(false)
    expect(transferBusy(elsewhere, id)).toBe(true)
  })

  it('用户手工上传支持多个平台的文件名，并在完成后释放排他状态', async () => {
    open.mockResolvedValue({ canceled: false, filePaths: ['C:\\fixture\\a.txt', '/fixture/b.txt'] })
    const result = await handlers.get('sftp:upload')!(event, id, '/')
    expect(open).toHaveBeenCalledExactlyOnceWith(event.sender, expect.anything())
    expect(result).toEqual({ success: true, count: 2 })
    expect(vi.mocked(service.sftpUpload).mock.calls.map((call) => call[2])).toEqual([
      '/a.txt',
      '/b.txt'
    ])
    expect(latestTransfer(service, id)).toMatchObject({ state: 'ok', completed: 2, percent: 100 })
  })

  it('原生保存对话框期间切换通道不得用旧请求下载，相对路径不会成为本地目录', async () => {
    save.mockImplementationOnce(async () => {
      token = Symbol('replacement')
      return { canceled: false, filePath: 'selected-destination' }
    })
    const result = await handlers.get('sftp:download')!(event, id, '/x', '../fixture/x')
    expect(save).toHaveBeenCalledExactlyOnceWith(
      event.sender,
      expect.objectContaining({ defaultPath: 'x' })
    )
    expect(result).toMatchObject({ success: false, error: '已取消' })
    expect(service.sftpDownload).not.toHaveBeenCalled()
    expect(transferBusy(service, id)).toBe(false)
  })

  it('跨文件的迟到回调不能修改当前进度，断开该子系统会请求停止在途任务', () => {
    const transaction = reserveTransfer(service, id, 'upload')!
    transaction.count = 2
    const older = onProgress(transaction)
    older(10, 10)
    expect(transaction.percent).toBe(50)
    transaction.completed++
    const next = onProgress(transaction)
    next(5, 10)
    older(3, 10)
    expect(transaction.percent).toBe(75)
    handlers.get('sftp:disconnect')!(event, id)
    expect(transaction.abort.signal.aborted).toBe(true)
    expect(service.sftpDisconnect).toHaveBeenCalledExactlyOnceWith(id)
  })
})
