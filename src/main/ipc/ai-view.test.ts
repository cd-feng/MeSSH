import { EventEmitter } from 'node:events'
import type { BrowserWindow, IpcMainEvent } from 'electron'
import { describe, it, expect, vi } from 'vitest'
import { AiViewRouter } from './ai-view'

function mockWin(): { win: BrowserWindow; event: IpcMainEvent; send: ReturnType<typeof vi.fn> } {
  const send = vi.fn()
  const mainFrame = {}
  const sender = Object.assign(new EventEmitter(), { mainFrame, send, isDestroyed: () => false })
  const win = Object.assign(new EventEmitter(), {
    webContents: sender,
    isDestroyed: () => false
  }) as unknown as BrowserWindow
  return { win, event: { sender, senderFrame: mainFrame } as unknown as IpcMainEvent, send }
}
describe('AI 辅助窗口路由', () => {
  it('等目标窗口挂载，仅发一次，忽略其它窗口、子框架或过期回执', async () => {
    const main = mockWin(),
      manager = mockWin()
    const router = new AiViewRouter((role) => (role === 'manager' ? manager.win : main.win))
    const signal = new AbortController().signal
    const job = router.request({ type: 'catalog', action: 'refresh' }, signal, 'manager')
    router.mounted(main.event)
    expect(manager.send).not.toHaveBeenCalled()
    router.mounted(manager.event)
    router.mounted(manager.event)
    expect(manager.send).toHaveBeenCalledOnce()
    const { id } = manager.send.mock.calls[0][1]
    router.reply(main.event, id, 'wrong')
    router.reply({ ...manager.event, senderFrame: main.event.senderFrame }, id, 'wrong frame')
    router.reply(manager.event, id, true)
    router.reply(manager.event, id, 'replay')
    await expect(job).resolves.toBe(true)
  })
  it('禁止向非主窗口转发终端操作及传递其它角色专属请求', async () => {
    const { win, send } = mockWin()
    const router = new AiViewRouter(() => win)
    const signal = new AbortController().signal
    await expect(router.request({ type: 'tabs' }, signal, 'files')).rejects.toThrow()
    await expect(
      router.request({ type: 'sftp', action: 'state' }, signal, 'manager')
    ).rejects.toThrow()
    await expect(
      router.request(
        { type: 'catalog', action: 'login_form', sessionId: 'x', mode: 'key' },
        signal,
        'files'
      )
    ).rejects.toThrow()
    expect(send).not.toHaveBeenCalled()
  })
  it.each(['cancel', 'destroy', 'reload', 'timeout', 'reset'])(
    '主动结束 %s 会回收等待器',
    async (kind) => {
      const { win, event, send } = mockWin()
      const router = new AiViewRouter(() => win)
      router.mounted(event)
      const controller = new AbortController()
      const job = router.request(
        { type: 'tabs' },
        controller.signal,
        'main',
        kind === 'timeout' ? 5 : 5000
      )
      if (kind === 'cancel') controller.abort()
      if (kind === 'destroy') win.emit('closed')
      if (kind === 'reload') win.webContents.emit('did-start-loading')
      if (kind === 'reset') router.clear()
      await expect(job).rejects.toThrow()
      expect(send).toHaveBeenCalledWith('ai:cancelUi', expect.any(String))
      expect(win.listenerCount('closed')).toBe(0)
      expect(win.webContents.listenerCount('render-process-gone')).toBe(0)
    }
  )
})
