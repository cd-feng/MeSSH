import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import { registerClipboardHandlers } from './clipboard.handler'

type Handler = (event: unknown, text?: unknown) => Promise<unknown>
const { handlers, clipboard } = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  clipboard: { readText: vi.fn(), writeText: vi.fn() }
}))
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: Handler) => handlers.set(channel, handler) },
  clipboard
}))

describe('主窗口剪贴板', () => {
  const sender = { mainFrame: {} }
  const main = { sender, senderFrame: sender.mainFrame }
  const read = (event: unknown): Promise<unknown> => handlers.get('clipboard:readText')!(event)
  const write = (text: unknown): Promise<unknown> =>
    handlers.get('clipboard:writeText')!(main, text)

  beforeEach(() => {
    vi.resetAllMocks()
    registerClipboardHandlers(
      () => ({ webContents: sender, isDestroyed: () => false }) as BrowserWindow
    )
  })

  it('异步读写文本，失败不得报成功', async () => {
    clipboard.readText.mockResolvedValue('中文\n第二行')
    expect(await read(main)).toBe('中文\n第二行')
    clipboard.writeText.mockRejectedValue(new Error('拒绝访问'))
    await expect(write('复制')).rejects.toThrow('拒绝访问')
    expect(clipboard.writeText).toHaveBeenCalledWith('复制')
  })

  it('拒绝已销毁窗口、非主框架、非字符串参数和无窗口请求', async () => {
    await expect(read({ sender, senderFrame: {} })).rejects.toThrow('来源无效')
    await expect(read({ ...main, sender: {} })).rejects.toThrow('来源无效')
    await expect(write(123)).rejects.toThrow('纯文本')
    registerClipboardHandlers(() => ({ isDestroyed: () => true }) as BrowserWindow)
    await expect(read(main)).rejects.toThrow('来源无效')
    registerClipboardHandlers(() => null)
    await expect(read(main)).rejects.toThrow('来源无效')
    expect(clipboard.readText).not.toHaveBeenCalled()
    expect(clipboard.writeText).not.toHaveBeenCalled()
  })
})
