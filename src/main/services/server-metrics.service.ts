import type { ClientChannel } from 'ssh2'
import type { ServerMetricsSnapshot, ServerMonitorInterval } from '../../shared/server-metrics'
import { ServerMetricsStreamParser, buildServerMetricsCommand } from './server-metrics-parser'

const FIRST_FRAME_TIMEOUT_MS = 8_000

export interface ServerMetricsTransport {
  isConnected: (sessionId: string) => boolean
  openMonitorExec: (sessionId: string, command: string) => Promise<ClientChannel | null>
}

export interface ServerMetricsServiceOptions {
  transport: ServerMetricsTransport
  emit: (snapshot: ServerMetricsSnapshot) => void
  enabled?: boolean
  intervalSec?: ServerMonitorInterval
  firstFrameTimeoutMs?: number
}

function closeChannel(channel: ClientChannel): void {
  try {
    channel.signal('TERM')
  } catch {
    // 部分 SSH 服务端不支持 signal 请求，忽略后直接关闭通道。
  }
  try {
    channel.close()
  } catch {
    // 忽略已关闭通道
  }
  try {
    channel.destroy()
  } catch {
    // 忽略已销毁通道
  }
}

/**
 * 服务器资源监控调度器：
 * - 始终仅对当前活动且可见的 1 个已连接标签开启单条独立 exec 采集通道；
 * - 切换标签、最小化/隐藏窗口、断开连接或关闭设置时立即释放远端通道，后台标签零开销；
 * - 非 Linux 或禁止 exec 的主机探测失败后静默标记为不支持，避免重复重试干扰终端。
 */
export class ServerMetricsService {
  private activeSessionId: string | null = null
  private enabled: boolean
  private intervalSec: ServerMonitorInterval
  private windowVisible = true
  private disposed = false
  private runToken = 0
  private activeChannel: ClientChannel | null = null
  private runningSessionId: string | null = null
  private firstFrameTimer: NodeJS.Timeout | null = null
  private readonly unsupportedSessions = new Set<string>()
  private readonly firstFrameTimeoutMs: number

  constructor(private readonly options: ServerMetricsServiceOptions) {
    this.enabled = options.enabled ?? true
    this.intervalSec = options.intervalSec ?? 1
    this.firstFrameTimeoutMs = options.firstFrameTimeoutMs ?? FIRST_FRAME_TIMEOUT_MS
  }

  setActiveSession(sessionId: string | null): void {
    if (this.disposed) return
    const next = typeof sessionId === 'string' && sessionId ? sessionId : null
    if (next === this.activeSessionId && next === this.runningSessionId) return
    this.activeSessionId = next
    this.reconcile()
  }

  setWindowVisible(visible: boolean): void {
    if (this.disposed || this.windowVisible === visible) return
    this.windowVisible = visible
    this.reconcile()
  }

  updateConfig(enabled: boolean, intervalSec: ServerMonitorInterval): void {
    if (this.disposed) return
    const changed = this.enabled !== enabled || this.intervalSec !== intervalSec
    this.enabled = enabled
    this.intervalSec = intervalSec
    if (!changed) return
    this.reconcile(true)
  }

  /** 会话断开或重建时调用，清理对应通道与不支持缓存。 */
  handleSessionEnded(sessionId: string): void {
    this.unsupportedSessions.delete(sessionId)
    if (this.activeSessionId === sessionId) {
      this.stopChannel()
      this.activeSessionId = null
    }
  }

  dispose(): void {
    this.disposed = true
    this.activeSessionId = null
    this.unsupportedSessions.clear()
    this.stopChannel()
  }

  private clearFirstFrameTimer(): void {
    if (this.firstFrameTimer) {
      clearTimeout(this.firstFrameTimer)
      this.firstFrameTimer = null
    }
  }

  private stopChannel(): void {
    this.runToken++
    this.runningSessionId = null
    this.clearFirstFrameTimer()
    const ch = this.activeChannel
    this.activeChannel = null
    if (ch) closeChannel(ch)
  }

  private emitStatus(sessionId: string, status: ServerMetricsSnapshot['status']): void {
    if (this.disposed) return
    this.options.emit({
      sessionId,
      status,
      updatedAt: Date.now()
    })
  }

  private reconcile(forceRestart = false): void {
    const sessionId = this.activeSessionId
    if (!sessionId) {
      this.stopChannel()
      return
    }
    if (!this.enabled) {
      this.stopChannel()
      this.emitStatus(sessionId, 'disabled')
      return
    }
    if (!this.windowVisible) {
      this.stopChannel()
      return
    }
    if (this.unsupportedSessions.has(sessionId)) {
      this.stopChannel()
      this.emitStatus(sessionId, 'unsupported')
      return
    }
    if (!this.options.transport.isConnected(sessionId)) {
      this.stopChannel()
      return
    }
    if (!forceRestart && this.runningSessionId === sessionId) return

    this.startChannel(sessionId)
  }

  private startChannel(sessionId: string): void {
    this.stopChannel()
    const token = this.runToken
    this.runningSessionId = sessionId
    const command = buildServerMetricsCommand(this.intervalSec)
    this.emitStatus(sessionId, 'collecting')

    void this.options.transport.openMonitorExec(sessionId, command).then((channel) => {
      if (this.disposed || token !== this.runToken) {
        if (channel) closeChannel(channel)
        return
      }
      if (!channel) {
        if (this.options.transport.isConnected(sessionId)) {
          this.unsupportedSessions.add(sessionId)
          this.emitStatus(sessionId, 'unsupported')
        }
        return
      }

      this.activeChannel = channel
      let gotValidFrame = false

      const markUnsupported = (): void => {
        if (this.disposed || token !== this.runToken) return
        this.unsupportedSessions.add(sessionId)
        this.stopChannel()
        this.emitStatus(sessionId, 'unsupported')
      }

      this.firstFrameTimer = setTimeout(() => {
        if (!gotValidFrame) markUnsupported()
      }, this.firstFrameTimeoutMs)

      const parser = new ServerMetricsStreamParser(sessionId, {
        onSnapshot: (snapshot) => {
          if (this.disposed || token !== this.runToken) return
          if (!gotValidFrame) {
            gotValidFrame = true
            this.clearFirstFrameTimer()
          }
          this.options.emit(snapshot)
        },
        onUnsupported: () => {
          markUnsupported()
        }
      })

      channel.on('data', (chunk: Buffer) => {
        if (this.disposed || token !== this.runToken) return
        parser.push(chunk)
      })
      channel.stderr?.on('data', () => {
        // 丢弃远端标准错误，避免背压阻塞通道。
      })
      channel.on('error', () => {
        if (this.disposed || token !== this.runToken) return
        if (!gotValidFrame) markUnsupported()
        else this.stopChannel()
      })
      channel.on('close', () => {
        if (this.disposed || token !== this.runToken) return
        parser.end()
        this.clearFirstFrameTimer()
        if (this.activeChannel === channel) this.activeChannel = null
        if (this.runningSessionId === sessionId) this.runningSessionId = null
        if (!gotValidFrame && this.options.transport.isConnected(sessionId)) {
          this.unsupportedSessions.add(sessionId)
          this.emitStatus(sessionId, 'unsupported')
        }
      })
    })
  }
}
