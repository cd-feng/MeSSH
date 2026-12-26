import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GpuStatus } from '../../../../shared/gpu'
import {
  attachGpuRenderer,
  startGpuRenderer,
  type GpuDisplay,
  type GpuRendererAddon,
  type GpuRendererHost
} from './terminal-renderer'

interface FakeAddon {
  addon: GpuRendererAddon
  dispose: ReturnType<typeof vi.fn>
  contextLossDispose: ReturnType<typeof vi.fn>
  loseContext: () => void
}

function createFakeAddon(): FakeAddon {
  let listener: (() => void) | null = null
  const dispose = vi.fn()
  const contextLossDispose = vi.fn(() => {
    listener = null
  })

  const addon: GpuRendererAddon = {
    dispose,
    onContextLoss: (next) => {
      listener = next
      return { dispose: contextLossDispose }
    }
  }

  return {
    addon,
    dispose,
    contextLossDispose,
    loseContext: () => listener?.()
  }
}

function createHost(loadAddon: (addon: unknown) => void = vi.fn()): GpuRendererHost {
  return { loadAddon }
}

describe('终端 GPU 渲染器挂载', () => {
  it('挂载成功时返回句柄且不触发回退', () => {
    const loadAddon = vi.fn()
    const fake = createFakeAddon()
    const onFallback = vi.fn()

    const handle = attachGpuRenderer(createHost(loadAddon), () => fake.addon, onFallback)

    expect(handle).not.toBeNull()
    expect(loadAddon).toHaveBeenCalledWith(fake.addon)
    expect(onFallback).not.toHaveBeenCalled()
    expect(fake.dispose).not.toHaveBeenCalled()
  })

  it('创建 addon 抛错时回退且不向上抛出', () => {
    const onFallback = vi.fn()

    const handle = attachGpuRenderer(
      createHost(),
      () => {
        throw new Error('Webgl2 is only supported on Safari 16 and above')
      },
      onFallback
    )

    expect(handle).toBeNull()
    expect(onFallback).toHaveBeenCalledWith('load-failed')
  })

  it('loadAddon 抛错时释放 addon 并回退', () => {
    const fake = createFakeAddon()
    const loadAddon = vi.fn(() => {
      throw new Error('无法创建 WebGL2 上下文')
    })
    const onFallback = vi.fn()

    const handle = attachGpuRenderer(createHost(loadAddon), () => fake.addon, onFallback)

    expect(handle).toBeNull()
    expect(fake.dispose).toHaveBeenCalledTimes(1)
    expect(onFallback).toHaveBeenCalledWith('load-failed')
  })

  it('上下文丢失时释放 addon 并回退到内置渲染器', () => {
    const fake = createFakeAddon()
    const onFallback = vi.fn()

    const handle = attachGpuRenderer(createHost(), () => fake.addon, onFallback)
    fake.loseContext()
    fake.loseContext()
    handle?.dispose()

    expect(fake.dispose).toHaveBeenCalledTimes(1)
    expect(fake.contextLossDispose).toHaveBeenCalledOnce()
    expect(onFallback).toHaveBeenCalledOnce()
    expect(onFallback).toHaveBeenCalledWith('context-lost')
  })

  it('句柄释放幂等，只释放一次并解绑上下文丢失事件', () => {
    const fake = createFakeAddon()
    const handle = attachGpuRenderer(createHost(), () => fake.addon, vi.fn())

    handle?.dispose()
    handle?.dispose()

    expect(fake.dispose).toHaveBeenCalledTimes(1)
    expect(fake.contextLossDispose).toHaveBeenCalledTimes(1)
  })

  it('主动释放后再丢失上下文不会误报回退', () => {
    const fake = createFakeAddon()
    const onFallback = vi.fn()
    const handle = attachGpuRenderer(createHost(), () => fake.addon, onFallback)

    handle?.dispose()
    fake.loseContext()

    expect(onFallback).not.toHaveBeenCalled()
  })
})

class GpuFixture {
  readonly gl = {
    getParameter: vi.fn(() => 'ANGLE (Apple, ANGLE Metal Renderer: Apple M3, Unspecified Version)'),
    getExtension: vi.fn((id: string) =>
      id === 'WEBGL_debug_renderer_info' ? { UNMASKED_RENDERER_WEBGL: 37446 } : null
    ),
    drawingBufferWidth: 960,
    drawingBufferHeight: 540,
    isContextLost: vi.fn(() => false)
  }
  readonly canvas = Object.assign(new EventTarget(), { getContext: vi.fn(() => this.gl) })
  private frame?: () => void
  readonly terminal = {
    element: { querySelector: () => this.canvas } as unknown as HTMLElement,
    rows: 30,
    refresh: vi.fn(),
    loadAddon: vi.fn(),
    onRender: (callback: (range: { start: number; end: number }) => void) => {
      this.frame = () => callback({ start: 0, end: 29 })
      return {
        dispose: () => {
          this.frame = undefined
        }
      }
    }
  }
  private onStatus?: (status: GpuStatus) => void
  readonly unsubscribe = vi.fn(() => {
    this.onStatus = undefined
  })
  readonly gpu = {
    getStatus: vi.fn<() => Promise<GpuStatus>>().mockResolvedValue('enabled'),
    onStatus: (listener: (status: GpuStatus) => void) => {
      this.onStatus = listener
      return this.unsubscribe
    }
  }
  readonly addons: FakeAddon[] = []
  readonly createAddon = vi.fn(() => {
    const addon = createFakeAddon()
    this.addons.push(addon)
    return addon.addon
  })
  readonly publish = vi.fn<(display: GpuDisplay) => void>()

  start(): ReturnType<typeof startGpuRenderer> {
    return startGpuRenderer(this.terminal, this.createAddon, this.gpu, this.publish)
  }
  push(status: GpuStatus): void {
    this.onStatus?.(status)
  }
  render(): void {
    this.frame?.()
  }
  display(): GpuDisplay | undefined {
    return this.publish.mock.calls.at(-1)?.[0]
  }
}

describe('活动终端的 GPU 验证与恢复', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('只在实际 WebGL2 首帧、明确的硬件后端和系统状态齐备时报告 GPU', async () => {
    const t = new GpuFixture()
    const session = t.start()
    await Promise.resolve()
    expect(t.display()?.state).toBe('checking')
    expect(t.terminal.refresh).toHaveBeenCalledWith(0, 29)
    t.gl.drawingBufferHeight = 0
    t.render()
    expect(t.display()?.state).toBe('checking')
    t.gl.drawingBufferHeight = 540
    t.render()
    expect(t.canvas.getContext).toHaveBeenCalledWith('webgl2')
    expect(t.display()?.state).toBe('hardware')
    t.render()
    expect(t.gl.getParameter).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
    t.push('compositing-disabled')
    expect(t.display()?.state).toBe('compatibility')
    t.push('enabled')
    expect(t.display()?.state).toBe('hardware')
    expect(t.terminal.loadAddon).toHaveBeenCalledOnce()
    session.dispose()
  })

  it.each([
    'SwiftShader Device (Subzero)',
    'Mesa llvmpipe',
    'softpipe',
    'Microsoft Basic Render Driver',
    'ANGLE (NVIDIA, Software)'
  ])('软件后端 %s 不能标为硬件，应释放插件回到 DOM', async (name) => {
    const t = new GpuFixture()
    t.gl.getParameter.mockReturnValue(name)
    const session = t.start()
    t.render()
    await Promise.resolve()
    expect(t.display()?.state).toBe('compatibility')
    expect(t.display()?.reason).not.toContain(name)
    expect(t.addons[0].dispose).toHaveBeenCalledOnce()
    session.dispose()
  })

  it.each(['ANGLE', 'WebKit WebGL', 'unknown', ''])(
    '无法识别的后端 %s 不计为硬件，也不卸载正常插件',
    async (name) => {
      const t = new GpuFixture()
      t.gl.getParameter.mockReturnValue(name)
      const session = t.start()
      t.render()
      await Promise.resolve()
      expect(t.display()?.state).toBe('unknown')
      expect(t.addons[0].dispose).not.toHaveBeenCalled()
      session.dispose()
    }
  )

  it('推送先于初始快照时以推送为准；诊断长期未就绪时显示未确认，迟到推送仍能恢复', async () => {
    const t = new GpuFixture()
    const session = t.start()
    t.render()
    t.push('webgl-disabled')
    await Promise.resolve()
    expect(t.display()?.state).toBe('compatibility')
    t.gpu.getStatus.mockResolvedValue('checking')
    session.retry()
    t.render()
    await vi.advanceTimersByTimeAsync(4000)
    expect(t.display()?.state).toBe('unknown')
    t.push('enabled')
    expect(t.display()?.state).toBe('hardware')
    session.dispose()
  })

  it('查询失败或调试扩展不可用时仍保留会话，且不暴露出错细节', async () => {
    const t = new GpuFixture()
    t.gpu.getStatus.mockRejectedValue(new Error('IPC 细节'))
    const session = t.start()
    t.render()
    await Promise.resolve()
    expect(t.display()?.state).toBe('unknown')
    expect(t.display()?.reason).not.toContain('IPC 细节')
    t.gl.getExtension.mockImplementation(() => {
      throw new Error('驱动细节')
    })
    session.retry()
    t.push('enabled')
    t.render()
    expect(t.display()?.state).toBe('unknown')
    expect(t.display()?.reason).not.toContain('驱动细节')
    session.dispose()
  })

  it('插件自身恢复前不卸载；恢复后必须重新验证首帧', async () => {
    const t = new GpuFixture()
    const session = t.start()
    t.render()
    await Promise.resolve()
    t.canvas.dispatchEvent(new Event('webglcontextlost'))
    vi.advanceTimersByTime(2500)
    expect(t.addons[0].dispose).not.toHaveBeenCalled()
    expect(t.display()?.state).toBe('checking')
    t.canvas.dispatchEvent(new Event('webglcontextrestored'))
    expect(t.display()?.state).toBe('checking')
    t.render()
    expect(t.display()?.state).toBe('hardware')
    expect(t.createAddon).toHaveBeenCalledOnce()
    session.dispose()
  })

  it('插件通知恢复失败后 1 秒重挂，新首帧前保持检测中；新插件无首帧时再次回退', async () => {
    const t = new GpuFixture()
    const session = t.start()
    t.render()
    await Promise.resolve()
    t.addons[0].loseContext()
    expect(t.display()?.state).toBe('compatibility')
    vi.advanceTimersByTime(999)
    expect(t.createAddon).toHaveBeenCalledOnce()
    vi.advanceTimersByTime(1)
    expect(t.createAddon).toHaveBeenCalledTimes(2)
    expect(t.display()?.state).toBe('checking')
    vi.advanceTimersByTime(4000)
    expect(t.addons[1].dispose).toHaveBeenCalledOnce()
    expect(t.display()?.state).toBe('compatibility')
    vi.advanceTimersByTime(4000)
    t.render()
    expect(t.display()?.state).toBe('hardware')
    session.dispose()
  })

  it('按 1/4/15 秒退避，三次后停止；手动重试可恢复，不重建终端', async () => {
    const t = new GpuFixture()
    t.terminal.loadAddon.mockImplementation(() => {
      throw new Error('WebGL 不可用')
    })
    const session = t.start()
    for (const [index, delay] of [1000, 4000, 15000].entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(t.createAddon).toHaveBeenCalledTimes(index + 1)
      vi.advanceTimersByTime(1)
      expect(t.createAddon).toHaveBeenCalledTimes(index + 2)
    }
    expect(vi.getTimerCount()).toBe(0)
    expect(t.display()?.reason).toContain('已停止')
    t.terminal.loadAddon.mockReset()
    session.retry()
    t.render()
    await Promise.resolve()
    expect(t.display()?.state).toBe('hardware')
    expect(t.createAddon).toHaveBeenCalledTimes(5)
    session.dispose()
  })

  it('切走或卸载取消旧重试和订阅，迟到事件和旧按钮不影响新实例', async () => {
    const t = new GpuFixture()
    const old = t.start()
    t.addons[0].loseContext()
    old.dispose()
    old.dispose()
    expect(t.unsubscribe).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
    const current = t.start()
    old.retry()
    t.addons[0].loseContext()
    t.render()
    await vi.advanceTimersByTimeAsync(30000)
    expect(t.createAddon).toHaveBeenCalledTimes(2)
    expect(t.display()?.state).toBe('hardware')
    current.dispose()
    t.publish.mockClear()
    t.canvas.dispatchEvent(new Event('webglcontextlost'))
    t.canvas.dispatchEvent(new Event('webglcontextrestored'))
    t.push('webgl-disabled')
    expect(t.publish).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
})
