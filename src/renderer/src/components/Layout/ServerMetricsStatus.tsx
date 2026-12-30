import { memo, useEffect, useState, type JSX } from 'react'
import { Tooltip } from 'antd'
import { ArrowDownOutlined, ArrowUpOutlined } from '@ant-design/icons'
import type { ServerMetricsSnapshot } from '../../../../shared/server-metrics'
import { formatSpeed, useNetworkStore } from '../../stores/networkStore'

function formatPercent(value?: number): string {
  if (value === undefined || !Number.isFinite(value)) return '--%'
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)}%`
}

function formatDetailPercent(value?: number): string {
  if (value === undefined || !Number.isFinite(value)) return '--'
  return `${value.toFixed(1)}%`
}

function formatMemoryAmount(usedBytes: number, totalBytes: number): string {
  const gib = 1024 ** 3
  const mib = 1024 ** 2
  if (totalBytes >= gib) {
    const usedGb = usedBytes / gib
    const totalGb = totalBytes / gib
    const digits = totalGb >= 100 ? 1 : 2
    return `${usedGb.toFixed(digits)} / ${totalGb.toFixed(digits)} GB`
  }
  return `${Math.round(usedBytes / mib)} / ${Math.round(totalBytes / mib)} MB`
}

function formatInterfaces(interfaces?: string[]): string {
  if (!interfaces?.length) return '无活动网卡'
  if (interfaces.length <= 3) return interfaces.join(', ')
  return `${interfaces.slice(0, 3).join(', ')} 等 ${interfaces.length} 个`
}

function usageLevelClass(percent?: number): string {
  if (percent === undefined) return ''
  if (percent >= 90) return ' metric-danger'
  if (percent >= 75) return ' metric-warning'
  return ''
}

// 仅在服务器监控关闭或主机不支持 /proc 时挂载，避免在常规 Linux 监控模式下订阅本地网速。
function LocalTerminalSpeed({ reason }: { reason: string }): JSX.Element {
  const rxSpeed = useNetworkStore((state) => state.rxSpeed)
  const txSpeed = useNetworkStore((state) => state.txSpeed)
  return (
    <Tooltip title={reason} placement="topRight">
      <div className="status-right">
        <span className="speed-item">
          <ArrowUpOutlined className="speed-icon-tx" />
          <span className="speed-value">{formatSpeed(txSpeed)}</span>
        </span>
        <span className="speed-item">
          <ArrowDownOutlined className="speed-icon-rx" />
          <span className="speed-value">{formatSpeed(rxSpeed)}</span>
        </span>
      </div>
    </Tooltip>
  )
}

function MetricsTooltipContent({ snapshot }: { snapshot: ServerMetricsSnapshot }): JSX.Element {
  const hasMemBytes =
    snapshot.memUsedBytes !== undefined &&
    snapshot.memTotalBytes !== undefined &&
    snapshot.memTotalBytes > 0
  return (
    <div className="server-metrics-tooltip">
      <div className="server-metrics-tip-row">
        <span className="server-metrics-tip-label">CPU 占用</span>
        <span className="server-metrics-tip-value">
          {formatDetailPercent(snapshot.cpuPercent)}
          {snapshot.cpuCores ? `（${snapshot.cpuCores} 核）` : ''}
        </span>
      </div>
      {snapshot.loadAvg && (
        <div className="server-metrics-tip-row">
          <span className="server-metrics-tip-label">系统负载</span>
          <span className="server-metrics-tip-value">
            {snapshot.loadAvg.map((v) => v.toFixed(2)).join(' / ')}
          </span>
        </div>
      )}
      <div className="server-metrics-tip-row">
        <span className="server-metrics-tip-label">内存用量</span>
        <span className="server-metrics-tip-value">
          {formatDetailPercent(snapshot.memPercent)}
          {hasMemBytes
            ? `（${formatMemoryAmount(snapshot.memUsedBytes!, snapshot.memTotalBytes!)}）`
            : ''}
        </span>
      </div>
      <div className="server-metrics-tip-row">
        <span className="server-metrics-tip-label">服务器网络</span>
        <span className="server-metrics-tip-value">
          ↑ {snapshot.txBytesPerSec !== undefined ? formatSpeed(snapshot.txBytesPerSec) : '--'}
          {' · '}↓{' '}
          {snapshot.rxBytesPerSec !== undefined ? formatSpeed(snapshot.rxBytesPerSec) : '--'}
        </span>
      </div>
      <div className="server-metrics-tip-row">
        <span className="server-metrics-tip-label">统计网卡</span>
        <span className="server-metrics-tip-value">{formatInterfaces(snapshot.interfaces)}</span>
      </div>
    </div>
  )
}

/**
 * 底部状态栏右侧：统一展示当前活动标签对应服务器的 CPU、内存与实时上传/下载速度。
 * 独立订阅监控推送，每秒更新绝不触发终端或文件面板重渲染。
 */
export const ServerMetricsStatus = memo(function ServerMetricsStatus({
  sessionId,
  connected
}: {
  sessionId?: string
  connected: boolean
}): JSX.Element | null {
  const targetSessionId = connected && sessionId ? sessionId : null
  const [snapshot, setSnapshot] = useState<ServerMetricsSnapshot | null>(null)
  const currentSnapshot =
    snapshot && targetSessionId && snapshot.sessionId === targetSessionId ? snapshot : null

  useEffect(() => {
    const dispose = window.api?.ssh?.onServerMetrics?.((next) => {
      if (!targetSessionId || next.sessionId !== targetSessionId) return
      setSnapshot(next)
    })
    return () => dispose?.()
  }, [targetSessionId])

  useEffect(() => {
    const sync = (): void => {
      window.api?.ssh?.setMetricsSession?.(document.hidden ? null : targetSessionId)
    }
    sync()
    document.addEventListener('visibilitychange', sync)
    return () => {
      document.removeEventListener('visibilitychange', sync)
    }
  }, [targetSessionId])

  useEffect(() => {
    return () => {
      window.api?.ssh?.setMetricsSession?.(null)
    }
  }, [])

  if (!targetSessionId) return null

  if (currentSnapshot?.status === 'disabled') {
    return (
      <LocalTerminalSpeed reason="服务器资源监控已关闭（可在设置 → 终端中开启），当前显示本机终端流量" />
    )
  }

  if (currentSnapshot?.status === 'unsupported') {
    return (
      <LocalTerminalSpeed reason="当前主机不支持 Linux /proc 资源监控，已回退显示本机终端流量" />
    )
  }

  const ready = currentSnapshot?.status === 'ready'
  const cpuText = ready ? formatPercent(currentSnapshot.cpuPercent) : '--%'
  const memText = ready ? formatPercent(currentSnapshot.memPercent) : '--%'
  const txText =
    ready && currentSnapshot.txBytesPerSec !== undefined
      ? formatSpeed(currentSnapshot.txBytesPerSec)
      : '--'
  const rxText =
    ready && currentSnapshot.rxBytesPerSec !== undefined
      ? formatSpeed(currentSnapshot.rxBytesPerSec)
      : '--'

  return (
    <Tooltip
      title={
        ready ? <MetricsTooltipContent snapshot={currentSnapshot} /> : '正在采集当前服务器资源状态…'
      }
      placement="topRight"
    >
      <div className="status-right server-metrics" aria-label="服务器资源监控">
        <span
          className={`metric-item${usageLevelClass(ready ? currentSnapshot.cpuPercent : undefined)}`}
        >
          <span className="metric-label">CPU</span>
          <span className="metric-value">{cpuText}</span>
        </span>
        <span className="metric-sep" aria-hidden="true" />
        <span
          className={`metric-item${usageLevelClass(ready ? currentSnapshot.memPercent : undefined)}`}
        >
          <span className="metric-label">内存</span>
          <span className="metric-value">{memText}</span>
        </span>
        <span className="metric-sep" aria-hidden="true" />
        <span className="speed-item">
          <ArrowUpOutlined className="speed-icon-tx" />
          <span className="speed-value">{txText}</span>
        </span>
        <span className="speed-item">
          <ArrowDownOutlined className="speed-icon-rx" />
          <span className="speed-value">{rxText}</span>
        </span>
      </div>
    </Tooltip>
  )
})
