import type { Terminal } from '@xterm/xterm'
import type { GpuStatus } from '../../../../shared/gpu'

/** 与 `@xterm/addon-webgl` 的 `WebglAddon` 对齐的最小结构 */
interface GpuRendererAddon {
  dispose(): void
  onContextLoss(listener: () => void): { dispose(): void }
}

/** 与 xterm `Terminal.loadAddon` 对齐的最小结构 */
interface GpuRendererHost {
  loadAddon(addon: unknown): void
}

interface GpuRendererHandle {
  dispose(): void
}

/** `load-failed`：当前环境无法创建或挂载 GPU 渲染器；`context-lost`：挂载后上下文丢失。 */
type GpuRendererFallbackReason = 'load-failed' | 'context-lost'

function safeDispose(target: { dispose(): void } | undefined | null): void {
  try {
    target?.dispose()
  } catch {
    console.warn('[MeSSH] 终端渲染资源释放失败，保留当前会话')
  }
}

interface AttachedGpuRenderer extends GpuRendererHandle {
  canvas?: HTMLCanvasElement
  gl?: WebGL2RenderingContext | null
}

/**
 * 尝试把 GPU 渲染器挂载到终端。
 *
 * - 返回句柄表示挂载成功，调用方需在失活或卸载时 `dispose()`。
 * - 返回 `null` 表示已回退到内置 DOM 渲染器，原因通过 `onFallback` 给出。
 * - 任何一步失败都不会向上抛出，终端始终可用。
 */
function attachGpuRenderer(
  terminal: GpuRendererHost & Pick<Terminal, 'element'>,
  createAddon: () => GpuRendererAddon,
  onFallback: (reason: GpuRendererFallbackReason) => void
): AttachedGpuRenderer | null {
  let addon: GpuRendererAddon | undefined
  let contextLoss: GpuRendererHandle | undefined
  let gl: WebGL2RenderingContext | null = null
  let disposed = false
  const existingCanvases = new Set(
    terminal.element?.querySelectorAll<HTMLCanvasElement>('.xterm-screen > canvas') ?? []
  )
  const findNewCanvases = (): HTMLCanvasElement[] =>
    Array.from(
      terminal.element?.querySelectorAll<HTMLCanvasElement>('.xterm-screen > canvas') ?? []
    ).filter((node) => !existingCanvases.has(node))

  function releaseContext(): void {
    // WebglAddon.dispose 只移出画布，不调用 WEBGL_lose_context；频繁切标签或隐藏窗口时
    // 旧上下文会滞留到 GC，容易撞上 Chromium 单进程 WebGL 上下文上限。
    // 先等 addon 卸掉事件监听，再主动归还上下文槽位。
    if (!gl) return
    const target = gl
    gl = null
    try {
      if (!target.isContextLost()) {
        target.getExtension('WEBGL_lose_context')?.loseContext()
      }
    } catch {
      // 忽略上下文已被回收的情况
    }
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    safeDispose(contextLoss)
    safeDispose(addon)
    releaseContext()
  }

  try {
    // 构造和 activate 都可能失败；没有丢失通知则无法保证恢复，不能保留半挂载的插件。
    addon = createAddon()
    terminal.loadAddon(addon)
    const canvas = findNewCanvases().find((node) => !node.classList.contains('xterm-link-layer'))
    gl = canvas?.getContext('webgl2') ?? null
    contextLoss = addon.onContextLoss(() => {
      if (disposed) return
      dispose()
      onFallback('context-lost')
    })
    return { dispose, canvas, gl }
  } catch (error) {
    console.warn('[MeSSH] 无法挂载 WebGL2 渲染器:', error)
    dispose()
    // 若 WebglRenderer 在 appendChild 后、注册清理前抛错，清理残留画布避免污染后续挂载。
    for (const orphan of findNewCanvases()) orphan.remove()
    onFallback('load-failed')
    return null
  }
}

export interface GpuDisplay {
  state: 'checking' | 'hardware' | 'compatibility' | 'unknown'
  reason: string
}

export interface GpuRendererController extends GpuRendererHandle {
  retry(): void
}

type RenderingTerminal = GpuRendererHost &
  Pick<Terminal, 'element' | 'onRender' | 'rows' | 'refresh'>
type Backend = 'hardware' | 'software' | 'unknown'
const RETRY_DELAYS = [1000, 4000, 15000]
const CHECK_TIMEOUT = 4000

/** 仅识别实际终端画布的后端，不新建探测画布，不把通用 ANGLE/WebKit 标识当作硬件。 */
function readBackend(gl: WebGL2RenderingContext): Backend {
  try {
    const info = gl.getExtension('WEBGL_debug_renderer_info')
    if (!info) return 'unknown'
    const name: unknown = gl.getParameter(info.UNMASKED_RENDERER_WEBGL)
    if (typeof name !== 'string') return 'unknown'
    if (
      /swiftshader|llvmpipe|softpipe|lavapipe|software|basic render|\bwarp\b|\bcpu\b/i.test(name)
    ) {
      return 'software'
    }
    if (
      /apple [ma]\d|apple gpu|nvidia|geforce|radeon|intel.*(?:graphics|iris|arc)|adreno|mali|powervr|videocore|xclipse/i.test(
        name
      )
    ) {
      return 'hardware'
    }
  } catch {
    // 隐私策略或驱动可能拒绝读取调试扩展，不能据此卸载正常工作的 WebGL。
    return 'unknown'
  }
  return 'unknown'
}

const DISABLED_REASONS = {
  'acceleration-disabled': '应用未启用硬件加速',
  'webgl-disabled': '系统未启用 WebGL 硬件加速',
  'compositing-disabled': '系统未启用 GPU 合成'
}

function isDisabledStatus(status: GpuStatus): status is keyof typeof DISABLED_REASONS {
  return status in DISABLED_REASONS
}

/** 生命周期对应一次活跃且可见的终端展示，不接管 xterm 或 Shell 的生命周期。 */
export function startGpuRenderer(
  terminal: RenderingTerminal,
  createAddon: () => GpuRendererAddon,
  gpu: Window['api']['gpu'] | undefined,
  publish: (display: GpuDisplay) => void
): GpuRendererController {
  let disposed = false
  let retries = 0
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let statusTimer: ReturnType<typeof setTimeout> | undefined
  let status: GpuStatus = 'checking'
  let request = 0
  let backend: Backend | undefined
  let loadFailed = false
  let renderer: AttachedGpuRenderer | null = null
  let stopFrameCheck: (() => void) | undefined

  function report(): void {
    if (disposed) return
    if (loadFailed && isDisabledStatus(status)) {
      clearTimeout(retryTimer)
      publish({ state: 'compatibility', reason: DISABLED_REASONS[status] })
      return
    }
    if (!backend) return
    if (status === 'checking') {
      publish({ state: 'checking', reason: '正在获取系统硬件加速状态' })
    } else if (status === 'unknown' || backend === 'unknown') {
      publish({ state: 'unknown', reason: 'WebGL2 已绘制，无法确认硬件加速路径' })
    } else if (status !== 'enabled') {
      publish({ state: 'compatibility', reason: DISABLED_REASONS[status] })
    } else {
      publish({ state: 'hardware', reason: '终端已通过硬件 WebGL2 绘制，GPU 合成已启用' })
    }
  }

  function updateStatus(next: GpuStatus): void {
    if (disposed) return
    request++
    status = next
    if (next !== 'checking') clearTimeout(statusTimer)
    report()
  }

  function queryStatus(): void {
    if (!gpu) return updateStatus('unknown')
    const id = ++request
    clearTimeout(statusTimer)
    status = 'checking'
    statusTimer = setTimeout(() => {
      status = 'unknown'
      report()
    }, CHECK_TIMEOUT)
    // 订阅先于快照，避免迟到的查询覆盖更晚的推送。
    gpu.getStatus().then(
      (next) => {
        if (id === request) updateStatus(next)
      },
      () => {
        if (id === request) updateStatus('unknown')
      }
    )
  }

  function release(): void {
    clearTimeout(retryTimer)
    stopFrameCheck?.()
    stopFrameCheck = undefined
    backend = undefined
    renderer?.dispose()
    renderer = null
  }

  function fallback(reason: string, allowAutoRetry = true): void {
    release()
    const delay = allowAutoRetry ? RETRY_DELAYS[retries++] : undefined
    if (delay) {
      retryTimer = setTimeout(mount, delay)
      reason += `，${delay / 1000} 秒后自动重试`
    } else if (allowAutoRetry) {
      reason += '，已停止自动重试'
    }
    publish({ state: 'compatibility', reason })
  }

  function mount(): void {
    if (disposed) return
    loadFailed = false
    publish({ state: 'checking', reason: '正在验证终端 WebGL2 首帧' })
    renderer = attachGpuRenderer(terminal, createAddon, (reason) => {
      if (reason === 'load-failed') {
        loadFailed = true
        if (isDisabledStatus(status)) {
          fallback(DISABLED_REASONS[status], false)
          return
        }
      }
      fallback(reason === 'context-lost' ? 'WebGL2 上下文恢复失败' : '无法挂载 WebGL2 渲染器')
    })
    if (!renderer) return

    // 只复用本次 WebglAddon 新创建的绘制画布，避免命中历史残留节点。
    const canvas =
      renderer.canvas ??
      terminal.element?.querySelector<HTMLCanvasElement>(
        '.xterm-screen > canvas:not(.xterm-link-layer)'
      )
    const gl = renderer.gl ?? canvas?.getContext('webgl2') ?? null
    let frame: GpuRendererHandle | undefined
    let frameTimer: ReturnType<typeof setTimeout> | undefined
    const cancelFrame = (): void => {
      clearTimeout(frameTimer)
      safeDispose(frame)
      frame = undefined
    }
    const onLoss = (): void => {
      // WebglAddon 会自行等 3 秒恢复；只有它最终通知 onContextLoss 才切换 DOM。
      cancelFrame()
      backend = undefined
      publish({ state: 'checking', reason: '正在恢复 WebGL2 上下文' })
    }
    const checkFrame = (): void => {
      cancelFrame()
      frameTimer = setTimeout(() => fallback('未收到终端 WebGL2 首帧'), CHECK_TIMEOUT)
      frame = terminal.onRender(() => {
        if (gl && (gl.isContextLost() || !gl.drawingBufferWidth || !gl.drawingBufferHeight)) return
        cancelFrame()
        backend = gl ? readBackend(gl) : 'unknown'
        if (backend === 'software') return fallback('检测到软件模拟的 WebGL2')
        report()
      })
      terminal.refresh(0, terminal.rows - 1)
    }
    canvas?.addEventListener('webglcontextlost', onLoss)
    canvas?.addEventListener('webglcontextrestored', checkFrame)
    stopFrameCheck = () => {
      cancelFrame()
      canvas?.removeEventListener('webglcontextlost', onLoss)
      canvas?.removeEventListener('webglcontextrestored', checkFrame)
    }
    checkFrame()
  }

  const unsubscribe = gpu?.onStatus(updateStatus)
  queryStatus()
  mount()
  return {
    retry(): void {
      if (disposed) return
      release()
      retries = 0
      queryStatus()
      mount()
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      clearTimeout(statusTimer)
      unsubscribe?.()
      release()
    }
  }
}
