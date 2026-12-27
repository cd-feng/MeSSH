import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import { registerWindowHandlers } from './window.handler'

type Listener = (event: unknown, id?: unknown) => void
const { handlers } = vi.hoisted(() => ({ handlers: new Map<string, Listener>() }))
vi.mock('electron', () => ({
  ipcMain: {
    on: (channel: string, listener: Listener) => handlers.set(channel, listener),
    handle: (channel: string, listener: Listener) => handlers.set(channel, listener)
  }
}))

function testWindow(): BrowserWindow {
  return {
    webContents: { mainFrame: {}, send: vi.fn() },
    isDestroyed: () => false,
    isMinimized: () => true,
    restore: vi.fn(),
    focus: vi.fn(),
    show: vi.fn(),
    close: vi.fn(),
    minimize: vi.fn(),
    isFullScreen: vi.fn(() => false),
    setFullScreen: vi.fn()
  } as unknown as BrowserWindow
}

function send(win: BrowserWindow, channel: string, value?: unknown): void {
  handlers.get('window:' + channel)!(
    { sender: win.webContents, senderFrame: win.webContents.mainFrame },
    value
  )
}

describe('会话管理窗口', () => {
  let main: BrowserWindow
  let manager: BrowserWindow
  const openEditor = vi.fn()
  let editor: BrowserWindow
  let files: BrowserWindow
  const openFiles = vi.fn()
  const open = vi.fn()
  beforeEach(() => {
    main = testWindow()
    manager = testWindow()
    files = testWindow()
    openFiles.mockClear()
    open.mockClear()
    editor = testWindow()
    openEditor.mockClear()
    registerWindowHandlers({
      main: () => main,
      manager: () => manager,
      files: () => files,
      editors: new Map([[editor, { groupId: 'dev' }]]),
      openEditor,
      openFiles,
      openManager: open
    })
  })

  it('最小化或关闭管理窗口不影响主窗口', () => {
    send(manager, 'minimize')
    send(manager, 'close')
    expect(manager.minimize).toHaveBeenCalledOnce()
    expect(manager.close).toHaveBeenCalledOnce()
    expect(main.minimize).not.toHaveBeenCalled()
    expect(main.close).not.toHaveBeenCalled()
  })

  it('只允许主窗口打开管理窗口、切换和退出全屏', () => {
    send(manager, 'openManager')
    send(manager, 'toggleFullScreen')
    send(main, 'openManager')
    expect(open).toHaveBeenCalledOnce()
    send(main, 'toggleFullScreen')
    vi.mocked(main.isFullScreen).mockReturnValue(true)
    send(main, 'toggleFullScreen')
    expect(vi.mocked(main.setFullScreen).mock.calls).toEqual([[true], [false]])
    expect(manager.setFullScreen).not.toHaveBeenCalled()
  })

  it('只将选中的会话 ID 发送到恢复后的主窗口，保留管理窗口', () => {
    send(manager, 'connectSession', 'a')
    expect(main.restore).toHaveBeenCalledOnce()
    expect(main.focus).toHaveBeenCalledOnce()
    expect(main.webContents.send).toHaveBeenCalledExactlyOnceWith('window:connectSession', 'a')
    expect(manager.close).not.toHaveBeenCalled()
    send(manager, 'openKeys')
    expect(main.webContents.send).toHaveBeenLastCalledWith('window:openKeys')
  })

  it('文件管理只从主窗口打开，关闭文件窗口不影响终端', () => {
    send(main, 'openFiles')
    send(manager, 'openFiles')
    expect(openFiles).toHaveBeenCalledOnce()
    send(files, 'close')
    expect(files.close).toHaveBeenCalledOnce()
    expect(main.close).not.toHaveBeenCalled()
    send(files, 'openKeys')
    expect(main.webContents.send).toHaveBeenCalledWith('window:openKeys')
  })

  it('新建窗口可由主窗口或分组打开，返回选中的会话且单独关闭', () => {
    send(main, 'openEditor', {})
    send(manager, 'openEditor', { groupId: 'dev' })
    send(files, 'openEditor', {})
    expect(openEditor).toHaveBeenCalledTimes(2)
    send(editor, 'connectSession', 'created')
    expect(main.webContents.send).toHaveBeenCalledWith('window:connectSession', 'created')
    send(editor, 'close')
    expect(editor.close).toHaveBeenCalledOnce()
    expect(main.close).not.toHaveBeenCalled()
  })
  it('拒绝其他窗口、子框架和无效会话参数', () => {
    send(testWindow(), 'openManager')
    handlers.get('window:close')!({ sender: main.webContents, senderFrame: {} })
    handlers.get('window:connectSession')!({ sender: manager.webContents, senderFrame: {} }, 'a')
    send(manager, 'connectSession', {})
    send(manager, 'connectSession', '')
    send(main, 'connectSession', 'a')
    expect(open).not.toHaveBeenCalled()
    expect(main.close).not.toHaveBeenCalled()
    expect(main.webContents.send).not.toHaveBeenCalled()
  })
})
