import { app, type BrowserWindow } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerGpuStatus } from './gpu-status'

type Handler = (event: unknown) => unknown
const { handlers, acceleration, features } = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  acceleration: vi.fn(),
  features: vi.fn()
}))

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events')
  return {
    app: Object.assign(new EventEmitter(), {
      isHardwareAccelerationEnabled: acceleration,
      getGPUFeatureStatus: features
    }),
    ipcMain: {
      handle: (channel: string, handler: Handler) => handlers.set(channel, handler),
      removeHandler: (channel: string) => handlers.delete(channel)
    }
  }
})

describe('GPU 状态 IPC', () => {
  const sender = { mainFrame: {}, send: vi.fn(), isDestroyed: vi.fn() }
  const main = { sender, senderFrame: sender.mainFrame }
  const win = { webContents: sender, isDestroyed: vi.fn() }
  const get = (event: unknown = main): unknown => handlers.get('gpu:getStatus')!(event)
  const update = (): boolean => app.emit('gpu-info-update')
  let window: BrowserWindow | null
  let dispose: () => void

  beforeEach(() => {
    vi.resetAllMocks()
    window = win as unknown as BrowserWindow
    acceleration.mockReturnValue(true)
    features.mockReturnValue({ webgl: 'enabled', gpu_compositing: 'enabled' })
    dispose = registerGpuStatus(() => window)
  })
  afterEach(() => dispose())

  it('等待首次事件；兼容 44 无 webgl2 字段，变化才推送，窗口重建可取得缓存', () => {
    expect(get()).toBe('checking')
    expect(acceleration).not.toHaveBeenCalled()
    expect(features).not.toHaveBeenCalled()
    update()
    update()
    expect(get()).toBe('enabled')
    expect(sender.send).toHaveBeenCalledTimes(1)
    expect(sender.send).toHaveBeenCalledWith('gpu:status', 'enabled')
    window = null
    acceleration.mockReturnValue(false)
    update()
    expect(sender.send).toHaveBeenCalledTimes(1)
    window = win as unknown as BrowserWindow
    expect(get()).toBe('acceleration-disabled')
  })

  it.each([
    ['enabled', 'enabled', 'enabled_readback', 'enabled'],
    ['enabled', 'unavailable_software', 'enabled', 'webgl-disabled'],
    ['disabled_off', 'enabled', 'enabled', 'webgl-disabled'],
    ['enabled', 'enabled', 'disabled_software', 'compositing-disabled'],
    ['enabled', 'enabled', undefined, 'unknown'],
    ['enabled', 'enabled_unknown', 'enabled', 'unknown'],
    [undefined, undefined, 'enabled', 'unknown']
  ])('WebGL %s / WebGL2 %s / 合成 %s → %s', (webgl, webgl2, gpu_compositing, status) => {
    features.mockReturnValue({ webgl, webgl2, gpu_compositing })
    update()
    expect(get()).toBe(status)
  })

  it('特性读取失败不抛出也不泄露错误，后续更新可恢复', () => {
    features.mockImplementationOnce(() => {
      throw new Error('设备细节')
    })
    update()
    expect(get()).toBe('unknown')
    update()
    expect(get()).toBe('enabled')
  })

  it('拒绝子框架、其他窗口和已销毁窗口，不对已销毁的 webContents 发送消息', () => {
    expect(() => get({ ...main, sender: {} })).toThrow('来源无效')
    expect(() => get({ ...main, senderFrame: {} })).toThrow('来源无效')
    expect(() => get({ ...main, senderFrame: null })).toThrow('来源无效')
    sender.isDestroyed.mockReturnValue(true)
    update()
    expect(sender.send).not.toHaveBeenCalled()
    expect(() => get()).toThrow('来源无效')
    sender.isDestroyed.mockReturnValue(false)
    win.isDestroyed.mockReturnValue(true)
    expect(() => get()).toThrow('来源无效')
    window = null
    expect(() => get()).toThrow('来源无效')
  })

  it('释放只移除自有监听与 IPC', () => {
    const other = vi.fn()
    app.once('gpu-info-update', other)
    dispose()
    update()
    expect(other).toHaveBeenCalledOnce()
    expect(features).not.toHaveBeenCalled()
    expect(handlers.has('gpu:getStatus')).toBe(false)
  })
})
