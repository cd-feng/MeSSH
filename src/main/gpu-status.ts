import { app, ipcMain, type BrowserWindow } from 'electron'
import type { GpuStatus } from '../shared/gpu'

const ENABLED = new Set([
  'enabled',
  'enabled_on',
  'enabled_force',
  'enabled_force_on',
  'enabled_readback'
])

function readGpuStatus(): GpuStatus {
  try {
    const acceleration = app.isHardwareAccelerationEnabled()
    if (acceleration === false) return 'acceleration-disabled'
    if (acceleration !== true) return 'unknown'

    const { webgl, webgl2, gpu_compositing: compositing } = app.getGPUFeatureStatus()
    // Electron 44 实机只报告 webgl，WebGL2 还需在终端的实际画布上确认。
    const features = webgl2 === undefined ? [webgl] : [webgl, webgl2]
    const unavailable = (status: string): boolean => /^(disabled|unavailable)_/.test(status)
    if (features.some(unavailable)) return 'webgl-disabled'
    if (unavailable(compositing)) return 'compositing-disabled'
    return features.every((status) => ENABLED.has(status)) && ENABLED.has(compositing)
      ? 'enabled'
      : 'unknown'
  } catch {
    // 诊断失败不阻止终端尝试 WebGL，等下一次 gpu-info-update 再判断。
    return 'unknown'
  }
}

/** 在 ready 之前注册；第一次 gpu-info-update 前，Electron 的加速开关及特性表均不可靠。 */
export function registerGpuStatus(getWindow: () => BrowserWindow | null): () => void {
  let status: GpuStatus = 'checking'

  function update(): void {
    const next = readGpuStatus()
    if (status === next) return
    status = next

    const win = getWindow()
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
    win.webContents.send('gpu:status', status)
  }

  const onChildProcessGone = (_event: Electron.Event, details: Electron.Details): void => {
    if (details.type !== 'GPU') return
    console.warn('[MeSSH] GPU 进程异常退出:', details.reason, details.exitCode)
    update()
  }

  app.on('gpu-info-update', update)
  app.on('child-process-gone', onChildProcessGone)
  ipcMain.handle('gpu:getStatus', (event): GpuStatus => {
    const win = getWindow()
    if (
      !win ||
      win.isDestroyed() ||
      win.webContents.isDestroyed() ||
      event.sender !== win.webContents ||
      !event.senderFrame ||
      event.senderFrame !== win.webContents.mainFrame
    ) {
      throw new Error('GPU 状态请求来源无效')
    }
    return status
  })

  return () => {
    app.off('gpu-info-update', update)
    app.off('child-process-gone', onChildProcessGone)
    ipcMain.removeHandler('gpu:getStatus')
  }
}
