import { useCallback, useEffect, useRef, type RefObject } from 'react'
import { create } from 'zustand'
import { WebglAddon } from '@xterm/addon-webgl'
import type { Terminal } from '@xterm/xterm'
import { startGpuRenderer, type GpuDisplay, type GpuRendererController } from './terminal-renderer'

interface IndicatorState extends GpuDisplay {
  retry?: () => void
}

const idle: IndicatorState = { state: 'checking', reason: '等待终端可见' }
export const useGpuIndicator = create<IndicatorState>(() => idle)

const MOUNT_DELAY_MS = 60

/** 初始化 Effect 只依赖两个稳定回调；失活、最小化和切换实例均终止旧的重试链。 */
export function useTerminalGpu(
  xtermRef: RefObject<Terminal | null>,
  active: boolean
): { syncGpuRenderer(): void; releaseGpuRenderer(): void } {
  const activeRef = useRef(active)
  const mountTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const current = useRef<{ terminal: Terminal; controller: GpuRendererController } | null>(null)

  const cancelPendingMount = useCallback((): void => {
    if (mountTimerRef.current !== null) {
      clearTimeout(mountTimerRef.current)
      mountTimerRef.current = null
    }
  }, [])

  const releaseGpuRenderer = useCallback((): void => {
    cancelPendingMount()
    const entry = current.current
    if (!entry) return
    current.current = null
    entry.controller.dispose()
    // 旧标签晚于新标签清理时不能覆盖新的状态栏和重试入口。
    if (useGpuIndicator.getState().retry === entry.controller.retry) {
      useGpuIndicator.setState(idle, true)
    }
  }, [cancelPendingMount])

  const syncGpuRenderer = useCallback((): void => {
    const terminal = xtermRef.current
    if (!activeRef.current || !terminal || document.hidden) {
      releaseGpuRenderer()
      return
    }
    if (current.current?.terminal === terminal) return
    releaseGpuRenderer()
    // 延后到切标签首帧与布局完成之后再挂载 WebGL2，避免同步编译着色器阻塞点击切换，
    // 也能过滤快速连切标签和休眠唤醒瞬间的无效拆建。
    mountTimerRef.current = setTimeout(() => {
      mountTimerRef.current = null
      if (!activeRef.current || document.hidden || xtermRef.current !== terminal) return
      if (current.current?.terminal === terminal) return
      const controller = startGpuRenderer(
        terminal,
        () => new WebglAddon(),
        window.api?.gpu,
        (display) => {
          useGpuIndicator.setState(display)
        }
      )
      current.current = { terminal, controller }
      useGpuIndicator.setState({ retry: controller.retry })
    }, MOUNT_DELAY_MS)
  }, [releaseGpuRenderer, xtermRef])

  useEffect(() => {
    activeRef.current = active
    if (!active) return
    syncGpuRenderer()
    document.addEventListener('visibilitychange', syncGpuRenderer)
    return () => {
      document.removeEventListener('visibilitychange', syncGpuRenderer)
      releaseGpuRenderer()
    }
  }, [active, syncGpuRenderer, releaseGpuRenderer])

  return { syncGpuRenderer, releaseGpuRenderer }
}
