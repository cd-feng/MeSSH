/** 当前活动 SSH 会话的服务器资源监控契约。 */

export const SERVER_MONITOR_INTERVALS = [1, 2, 5] as const
export type ServerMonitorInterval = (typeof SERVER_MONITOR_INTERVALS)[number]

export function isServerMonitorInterval(value: unknown): value is ServerMonitorInterval {
  return (
    typeof value === 'number' && SERVER_MONITOR_INTERVALS.includes(value as ServerMonitorInterval)
  )
}

export type ServerMetricsStatus = 'collecting' | 'ready' | 'unsupported' | 'disabled'

export interface ServerMetricsSnapshot {
  sessionId: string
  status: ServerMetricsStatus
  /** 采集完成时间戳（ms） */
  updatedAt: number
  /** CPU 总占用率（0–100，保留 1 位小数） */
  cpuPercent?: number
  /** CPU 逻辑核心数 */
  cpuCores?: number
  /** 1 / 5 / 15 分钟系统负载 */
  loadAvg?: [number, number, number]
  /** 内存占用率（0–100，保留 1 位小数） */
  memPercent?: number
  /** 已用内存（字节） */
  memUsedBytes?: number
  /** 总内存（字节） */
  memTotalBytes?: number
  /** 服务器网卡实时上传速率（字节/秒） */
  txBytesPerSec?: number
  /** 服务器网卡实时下载速率（字节/秒） */
  rxBytesPerSec?: number
  /** 参与速率汇总的网卡名列表 */
  interfaces?: string[]
}
