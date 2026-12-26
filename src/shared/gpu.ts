/** Electron 的加速能力，不等同于当前终端使用了硬件。IPC 不传显卡、驱动等设备信息。 */
export type GpuStatus =
  | 'checking'
  | 'enabled'
  | 'acceleration-disabled'
  | 'webgl-disabled'
  | 'compositing-disabled'
  | 'unknown'
