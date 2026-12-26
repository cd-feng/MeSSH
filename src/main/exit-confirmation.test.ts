import { EventEmitter } from 'node:events'
import type { BrowserWindow, MessageBoxOptions } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { createExitConfirmation } from './exit-confirmation'

const { app, powerMonitor, showMessageBox } = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events')
  return {
    app: Object.assign(new EventEmitter(), { quit: vi.fn() }),
    powerMonitor: new EventEmitter(),
    showMessageBox:
      vi.fn<
        (
          parentOrOptions: BrowserWindow | MessageBoxOptions,
          options?: MessageBoxOptions
        ) => Promise<{ response: number }>
      >()
  }
})

vi.mock('electron', () => ({ app, powerMonitor, dialog: { showMessageBox } }))

function dispatch(target: EventEmitter, name: string): boolean {
  const preventDefault = vi.fn()
  target.emit(name, { preventDefault })
  return preventDefault.mock.calls.length > 0
}

class TestWindow extends EventEmitter {
  private destroyed = false
  focus = vi.fn()
  restore = vi.fn()
  show = vi.fn()
  isMinimized = vi.fn(() => false)
  isVisible = vi.fn(() => true)
  isDestroyed = (): boolean => this.destroyed
  destroy(): void {
    this.destroyed = true
    this.emit('closed')
  }
  close = vi.fn(() => {
    if (!dispatch(this, 'close')) this.destroy()
  })
}

interface Fixture {
  guard: ReturnType<typeof createExitConfirmation>
  window: TestWindow
  attach(): void
  reopen(): TestWindow
  getConnectionCount: Mock<() => number>
  saveWindowSize: Mock
  disconnectAll: Mock
}

function setup(platform: NodeJS.Platform, connections = 0): Fixture {
  const getConnectionCount = vi.fn(() => connections)
  const saveWindowSize = vi.fn()
  const disconnectAll = vi.fn()
  const guard = createExitConfirmation({
    platform,
    getConnectionCount,
    saveWindowSize,
    disconnectAll
  })
  guard.registerApp()
  let window = new TestWindow()
  const attach = (): void => guard.guardWindow(window as unknown as BrowserWindow)
  attach()
  const reopen = (): TestWindow => {
    window = new TestWindow()
    attach()
    return window
  }
  // 模拟 Electron：app.quit() 先发 before-quit，再触发窗口 close。
  app.quit.mockImplementation(() => {
    if (!dispatch(app, 'before-quit') && !window.isDestroyed()) window.close()
  })
  return { guard, window, attach, reopen, getConnectionCount, saveWindowSize, disconnectAll }
}

function holdPrompt(): (response: number) => void {
  let reply!: (response: number) => void
  showMessageBox.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        reply = (response) => resolve({ response })
      })
  )
  return (response) => reply(response)
}

beforeEach(() => {
  showMessageBox.mockReset().mockResolvedValue({ response: 0 })
  app.quit.mockReset()
})

afterEach(() => {
  app.removeAllListeners()
  powerMonitor.removeAllListeners()
  vi.restoreAllMocks()
})

describe('主进程退出确认', () => {
  it('第二实例未注册保护时可以直接让位', () => {
    createExitConfirmation({
      getConnectionCount: () => 0,
      saveWindowSize: vi.fn(),
      disconnectAll: vi.fn()
    })
    expect(dispatch(app, 'before-quit')).toBe(false)
    expect(showMessageBox).not.toHaveBeenCalled()
  })

  it('未连接也同步阻止退出，默认和 Esc 均取消，取消后仍可再问', async () => {
    const { window, getConnectionCount, disconnectAll, saveWindowSize } = setup('darwin')
    expect(dispatch(app, 'before-quit')).toBe(true)
    expect(showMessageBox).toHaveBeenCalledWith(
      window,
      expect.objectContaining({
        message: '确定退出 MeSSH 吗？',
        buttons: ['取消', '退出'],
        defaultId: 0,
        cancelId: 0
      })
    )
    await Promise.resolve()
    expect(window.focus).toHaveBeenCalledOnce()
    expect(saveWindowSize).not.toHaveBeenCalled()
    expect(disconnectAll).not.toHaveBeenCalled()
    getConnectionCount.mockReturnValue(3)
    expect(dispatch(app, 'before-quit')).toBe(true)
    expect(showMessageBox.mock.calls[1][1]).toMatchObject({
      buttons: ['取消', '断开并退出'],
      detail: '将断开 3 个 SSH 连接，正在进行的文件传输可能中断。'
    })
    await Promise.resolve()
    expect(app.quit).not.toHaveBeenCalled()
  })

  it.each(['win32', 'linux'] as const)(
    '%s 关闭窗口复用退出流程，重入不会重复询问或清理',
    async (platform) => {
      const { window, guard, attach, saveWindowSize, disconnectAll } = setup(platform, 2)
      guard.registerApp()
      attach()
      const reply = holdPrompt()
      for (let i = 0; i < 10; i++) {
        expect(dispatch(window, 'close')).toBe(true)
        expect(dispatch(app, 'before-quit')).toBe(true)
      }
      expect(showMessageBox).toHaveBeenCalledOnce()
      expect(saveWindowSize).not.toHaveBeenCalled()
      expect(disconnectAll).not.toHaveBeenCalled()
      reply(1)
      await Promise.resolve()
      expect(window.isDestroyed()).toBe(true)
      app.emit('window-all-closed')
      expect(showMessageBox).toHaveBeenCalledOnce()
      expect(saveWindowSize).toHaveBeenCalledOnce()
      expect(disconnectAll).toHaveBeenCalledOnce()
      expect(app.quit).toHaveBeenCalledOnce()
      expect(saveWindowSize).toHaveBeenCalledBefore(disconnectAll)
      expect(disconnectAll).toHaveBeenCalledBefore(app.quit)
    }
  )

  it('macOS 只批准关窗不自动批准后来的退出，重新激活后保护重置', async () => {
    const { window, reopen, saveWindowSize, disconnectAll } = setup('darwin', 1)
    const reply = holdPrompt()
    expect(dispatch(window, 'close')).toBe(true)
    expect(dispatch(app, 'before-quit')).toBe(true)
    expect(showMessageBox.mock.calls[0][1]).toMatchObject({
      message: '确定关闭窗口吗？',
      buttons: ['取消', '断开并关闭窗口']
    })
    reply(1)
    await Promise.resolve()
    app.emit('window-all-closed')
    expect(window.isDestroyed()).toBe(true)
    expect(app.quit).not.toHaveBeenCalled()
    expect(disconnectAll).toHaveBeenCalledOnce()
    const next = reopen()
    expect(dispatch(next, 'close')).toBe(true)
    await Promise.resolve()
    expect(next.isDestroyed()).toBe(false)
    expect(disconnectAll).toHaveBeenCalledOnce()
    showMessageBox.mockResolvedValueOnce({ response: 1 })
    expect(dispatch(app, 'before-quit')).toBe(true)
    await Promise.resolve()
    expect(next.isDestroyed()).toBe(true)
    expect(showMessageBox).toHaveBeenCalledTimes(3)
    expect(app.quit).toHaveBeenCalledOnce()
    expect(saveWindowSize).toHaveBeenCalledTimes(2)
    expect(disconnectAll).toHaveBeenCalledTimes(2)
  })

  it('macOS 无窗口时仍用无父窗口确认框退出，不重复清理已关闭窗口', async () => {
    const { window, disconnectAll } = setup('darwin')
    showMessageBox.mockResolvedValue({ response: 1 })
    window.close()
    await Promise.resolve()
    expect(dispatch(app, 'before-quit')).toBe(true)
    expect(showMessageBox.mock.calls[1]).toEqual([
      expect.objectContaining({ buttons: ['取消', '退出'] })
    ])
    await Promise.resolve()
    expect(app.quit).toHaveBeenCalledOnce()
    expect(disconnectAll).toHaveBeenCalledOnce()
  })

  it('无窗口时取消退出不释放连接，确认时不再尝试读取窗口尺寸', async () => {
    const saveWindowSize = vi.fn()
    const disconnectAll = vi.fn()
    createExitConfirmation({
      getConnectionCount: () => 0,
      saveWindowSize,
      disconnectAll,
      platform: 'darwin'
    }).registerApp()
    expect(dispatch(app, 'before-quit')).toBe(true)
    await Promise.resolve()
    expect(disconnectAll).not.toHaveBeenCalled()
    expect(app.quit).not.toHaveBeenCalled()
    showMessageBox.mockResolvedValueOnce({ response: 1 })
    expect(dispatch(app, 'before-quit')).toBe(true)
    await Promise.resolve()
    expect(saveWindowSize).not.toHaveBeenCalled()
    expect(disconnectAll).toHaveBeenCalledOnce()
    expect(app.quit).toHaveBeenCalledOnce()
  })

  it('Windows 主窗口被直接销毁时仍清理资源，后续退出不重复弹框', () => {
    const { window, disconnectAll, saveWindowSize } = setup('win32', 2)
    window.destroy()
    app.emit('window-all-closed')
    expect(showMessageBox).not.toHaveBeenCalled()
    expect(saveWindowSize).not.toHaveBeenCalled()
    expect(disconnectAll).toHaveBeenCalledOnce()
    expect(app.quit).toHaveBeenCalledOnce()
  })

  it('旧窗口弹框迟到时不得批准新窗口的退出请求', async () => {
    const { window, reopen, disconnectAll } = setup('darwin')
    const replyOld = holdPrompt()
    window.close()
    window.destroy()
    const next = reopen()
    const replyNew = holdPrompt()
    expect(dispatch(app, 'before-quit')).toBe(true)
    replyOld(1)
    await Promise.resolve()
    expect(dispatch(app, 'before-quit')).toBe(true)
    expect(showMessageBox).toHaveBeenCalledTimes(2)
    replyNew(0)
    await Promise.resolve()
    expect(app.quit).not.toHaveBeenCalled()
    expect(disconnectAll).toHaveBeenCalledOnce()
    expect(next.isDestroyed()).toBe(false)
  })

  it('对话框出错时保留连接并恢复焦点，下一次仍需确认', async () => {
    const { window, disconnectAll } = setup('linux', 1)
    window.isMinimized.mockReturnValue(true)
    window.isVisible.mockReturnValue(false)
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    showMessageBox.mockRejectedValueOnce(new Error('native dialog error'))
    window.close()
    await Promise.resolve()
    expect(window.restore).toHaveBeenCalledOnce()
    expect(window.show).toHaveBeenCalledOnce()
    expect(log).toHaveBeenCalledOnce()
    expect(window.focus).toHaveBeenCalledOnce()
    expect(dispatch(app, 'before-quit')).toBe(true)
    await Promise.resolve()
    expect(showMessageBox).toHaveBeenCalledTimes(2)
    expect(disconnectAll).not.toHaveBeenCalled()
  })

  it.each(['darwin', 'linux', 'win32'] as const)(
    '%s 确定关机后取消询问并尽力清理，不能阻塞系统',
    async (platform) => {
      const { window, disconnectAll, saveWindowSize } = setup(platform, 1)
      const reply = holdPrompt()
      window.close()
      if (platform === 'win32') {
        expect(dispatch(window, 'query-session-end')).toBe(false)
        expect(disconnectAll).not.toHaveBeenCalled()
        expect(dispatch(window, 'session-end')).toBe(false)
      } else {
        expect(dispatch(powerMonitor, 'shutdown')).toBe(false)
      }
      expect(showMessageBox.mock.calls[0][1]?.signal?.aborted).toBe(true)
      expect(dispatch(app, 'before-quit')).toBe(false)
      expect(dispatch(window, 'close')).toBe(false)
      reply(1)
      await Promise.resolve()
      expect(showMessageBox).toHaveBeenCalledOnce()
      expect(saveWindowSize).toHaveBeenCalledOnce()
      expect(disconnectAll).toHaveBeenCalledOnce()
      expect(app.quit).not.toHaveBeenCalled()
    }
  )

  it('保存窗口尺寸失败不能跳过资源清理', async () => {
    const { saveWindowSize, disconnectAll } = setup('linux')
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    saveWindowSize.mockImplementation(() => {
      throw new Error('write failed')
    })
    showMessageBox.mockResolvedValueOnce({ response: 1 })
    expect(dispatch(app, 'before-quit')).toBe(true)
    await Promise.resolve()
    expect(log).toHaveBeenCalledOnce()
    expect(disconnectAll).toHaveBeenCalledOnce()
    expect(app.quit).toHaveBeenCalledOnce()
  })
})
