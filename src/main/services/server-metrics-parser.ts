import { StringDecoder } from 'node:string_decoder'
import type { ServerMetricsSnapshot, ServerMonitorInterval } from '../../shared/server-metrics'

export const METRICS_BEGIN_MARKER = '__MESSH_BEGIN__'
export const METRICS_MEM_MARKER = '__MESSH_MEM__'
export const METRICS_NET_MARKER = '__MESSH_NET__'
export const METRICS_LOAD_MARKER = '__MESSH_LOAD__'
export const METRICS_END_MARKER = '__MESSH_END__'
export const METRICS_UNSUPPORTED_MARKER = '__MESSH_UNSUPPORTED__'

const MAX_BUFFER_CHARS = 64 * 1024

/**
 * 过滤回环与常见容器/虚拟桥接网卡，避免 Docker 或虚拟化宿主机重复计算同一份流量。
 * 若主机上所有非 lo 网卡均命中该规则，则自动回退为统计全部非 lo 网卡。
 */
const VIRTUAL_INTERFACE_RE =
  /^(?:lo|docker\d*|br-[0-9a-f]+|veth[\w.-]*|virbr[\w.-]*|vnet\d+|cni[\w.-]*|flannel[\w.-]*|cali[\w.-]*|kube[\w.-]*|cilium[\w.-]*|weave[\w.-]*|podman\d*|sit\d+|ip6tnl\d+|gre\d+|tunl\d+|dummy\d+)$/i

export interface CpuSample {
  total: number
  idle: number
  cores: number
}

export interface MemSample {
  totalBytes: number
  usedBytes: number
  percent: number
}

export interface NetInterfaceSample {
  rxBytes: number
  txBytes: number
}

export interface RawMetricsFrame {
  cpu?: CpuSample
  mem?: MemSample
  net: Map<string, NetInterfaceSample>
  loadAvg?: [number, number, number]
}

/**
 * 生成纯 POSIX sh 的轻量长驻采集命令：
 * 通过 sh -c 强制在 POSIX sh 中执行（兼容用户默认登录 Shell 为 fish/csh/zsh 的主机），
 * 仅使用 shell 内建 read 读取 Linux /proc 内核虚拟文件，不依赖 awk/grep/top/free，
 * 在 Debian/Ubuntu/CentOS/Alpine/BusyBox 上均可零外部进程开销运行。
 */
export function buildServerMetricsCommand(intervalSec: ServerMonitorInterval): string {
  const step = intervalSec === 2 || intervalSec === 5 ? intervalSec : 1
  const script = [
    `[ -r /proc/stat ] && [ -r /proc/meminfo ] && [ -r /proc/net/dev ] || { echo ${METRICS_UNSUPPORTED_MARKER}; exit 0; }`,
    'while :; do',
    `  echo ${METRICS_BEGIN_MARKER}`,
    '  while IFS= read -r l || [ -n "$l" ]; do case "$l" in cpu*) echo "$l";; *) break;; esac; done < /proc/stat',
    `  echo ${METRICS_MEM_MARKER}`,
    '  while IFS= read -r l || [ -n "$l" ]; do case "$l" in MemTotal:*|MemFree:*|MemAvailable:*|Buffers:*|Cached:*|SReclaimable:*) echo "$l";; esac; done < /proc/meminfo',
    `  echo ${METRICS_NET_MARKER}`,
    '  while IFS= read -r l || [ -n "$l" ]; do echo "$l"; done < /proc/net/dev',
    `  echo ${METRICS_LOAD_MARKER}`,
    '  if [ -r /proc/loadavg ]; then IFS= read -r l < /proc/loadavg || :; echo "$l"; fi',
    `  echo ${METRICS_END_MARKER}`,
    `  sleep ${step}`,
    'done'
  ].join('\n')
  return `sh -c '${script}'`
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return round1(Math.min(100, Math.max(0, value)))
}

export function isVirtualInterface(name: string): boolean {
  return VIRTUAL_INTERFACE_RE.test(name)
}

function parseCpuSection(lines: string[]): CpuSample | undefined {
  let total = 0
  let idle = 0
  let hasAggregate = false
  let cores = 0

  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    if (/^cpu\d+\s/.test(line)) {
      cores++
      continue
    }
    if (/^cpu\s+/.test(line)) {
      // Linux /proc/stat 前 8 列为 user nice system idle iowait irq softirq steal；
      // 第 9/10 列 guest/guest_nice 已计入 user/nice，不可重复累加。
      const parts = line.split(/\s+/).slice(1, 9).map(Number)
      if (parts.length < 4 || parts.some((n) => !Number.isFinite(n) || n < 0)) continue
      const idleTime = parts[3] + (parts[4] ?? 0)
      total = parts.reduce((sum, n) => sum + n, 0)
      idle = idleTime
      hasAggregate = true
    }
  }

  if (!hasAggregate) return undefined
  return { total, idle, cores }
}

function parseMemSection(lines: string[]): MemSample | undefined {
  const values = new Map<string, number>()
  for (const raw of lines) {
    const match = /^([A-Za-z_]+):\s*(\d+)/.exec(raw.trim())
    if (!match) continue
    const kb = Number(match[2])
    if (Number.isFinite(kb) && kb >= 0) values.set(match[1], kb)
  }
  const totalKb = values.get('MemTotal')
  if (!totalKb || totalKb <= 0) return undefined

  let availableKb = values.get('MemAvailable')
  if (availableKb === undefined) {
    const freeKb = values.get('MemFree') ?? 0
    const buffersKb = values.get('Buffers') ?? 0
    const cachedKb = values.get('Cached') ?? 0
    const reclaimableKb = values.get('SReclaimable') ?? 0
    availableKb = Math.min(totalKb, freeKb + buffersKb + cachedKb + reclaimableKb)
  }

  const usedKb = Math.max(0, totalKb - Math.min(totalKb, availableKb))
  return {
    totalBytes: totalKb * 1024,
    usedBytes: usedKb * 1024,
    percent: clampPercent((usedKb / totalKb) * 100)
  }
}

function parseNetSection(lines: string[]): Map<string, NetInterfaceSample> {
  const allNonLoopback = new Map<string, NetInterfaceSample>()
  const physical = new Map<string, NetInterfaceSample>()

  for (const raw of lines) {
    const colon = raw.indexOf(':')
    if (colon === -1) continue
    const name = raw.slice(0, colon).trim()
    if (!name || name === 'lo' || name.includes('|')) continue
    const fields = raw
      .slice(colon + 1)
      .trim()
      .split(/\s+/)
    if (fields.length < 10) continue
    const rxBytes = Number(fields[0])
    const txBytes = Number(fields[8])
    if (!Number.isFinite(rxBytes) || !Number.isFinite(txBytes) || rxBytes < 0 || txBytes < 0) {
      continue
    }
    const sample = { rxBytes, txBytes }
    allNonLoopback.set(name, sample)
    if (!isVirtualInterface(name)) {
      physical.set(name, sample)
    }
  }

  return physical.size > 0 ? physical : allNonLoopback
}

function parseLoadSection(lines: string[]): [number, number, number] | undefined {
  for (const raw of lines) {
    const parts = raw.trim().split(/\s+/)
    if (parts.length < 3) continue
    const l1 = Number(parts[0])
    const l5 = Number(parts[1])
    const l15 = Number(parts[2])
    if ([l1, l5, l15].every((n) => Number.isFinite(n) && n >= 0)) {
      return [l1, l5, l15]
    }
  }
  return undefined
}

export function parseMetricsFrame(body: string): RawMetricsFrame {
  const cpuLines: string[] = []
  const memLines: string[] = []
  const netLines: string[] = []
  const loadLines: string[] = []

  let section: 'cpu' | 'mem' | 'net' | 'load' = 'cpu'
  for (const raw of body.split(/\r?\n/)) {
    const trimmed = raw.trim()
    if (trimmed === METRICS_MEM_MARKER) {
      section = 'mem'
      continue
    }
    if (trimmed === METRICS_NET_MARKER) {
      section = 'net'
      continue
    }
    if (trimmed === METRICS_LOAD_MARKER) {
      section = 'load'
      continue
    }
    if (section === 'cpu') cpuLines.push(raw)
    else if (section === 'mem') memLines.push(raw)
    else if (section === 'net') netLines.push(raw)
    else loadLines.push(raw)
  }

  return {
    cpu: parseCpuSection(cpuLines),
    mem: parseMemSection(memLines),
    net: parseNetSection(netLines),
    loadAvg: parseLoadSection(loadLines)
  }
}

export interface MetricsDeltaState {
  prevCpu?: CpuSample
  prevNet?: Map<string, NetInterfaceSample>
  prevAt?: number
}

/** 根据前后两帧原始计数计算瞬时 CPU 占用率与服务器网卡实时速率。 */
export function computeMetricsSnapshot(
  sessionId: string,
  frame: RawMetricsFrame,
  state: MetricsDeltaState,
  nowMs: number
): ServerMetricsSnapshot {
  let cpuPercent: number | undefined
  if (frame.cpu && state.prevCpu) {
    const totalDelta = frame.cpu.total - state.prevCpu.total
    const idleDelta = frame.cpu.idle - state.prevCpu.idle
    if (totalDelta > 0 && idleDelta >= 0 && idleDelta <= totalDelta) {
      cpuPercent = clampPercent(((totalDelta - idleDelta) / totalDelta) * 100)
    }
  }

  let rxBytesPerSec: number | undefined
  let txBytesPerSec: number | undefined
  if (state.prevNet && state.prevAt !== undefined) {
    const elapsedSec = (nowMs - state.prevAt) / 1000
    if (elapsedSec >= 0.2) {
      let rxDelta = 0
      let txDelta = 0
      let matched = 0
      for (const [iface, curr] of frame.net) {
        const prev = state.prevNet.get(iface)
        if (!prev) continue
        matched++
        if (curr.rxBytes >= prev.rxBytes) rxDelta += curr.rxBytes - prev.rxBytes
        if (curr.txBytes >= prev.txBytes) txDelta += curr.txBytes - prev.txBytes
      }
      if (matched > 0 || frame.net.size === 0) {
        rxBytesPerSec = Math.round(rxDelta / elapsedSec)
        txBytesPerSec = Math.round(txDelta / elapsedSec)
      }
    }
  }

  state.prevCpu = frame.cpu
  state.prevNet = frame.net
  state.prevAt = nowMs

  const interfaces = [...frame.net.keys()]
  return {
    sessionId,
    status: 'ready',
    updatedAt: nowMs,
    ...(cpuPercent !== undefined ? { cpuPercent } : {}),
    ...(frame.cpu?.cores ? { cpuCores: frame.cpu.cores } : {}),
    ...(frame.loadAvg ? { loadAvg: frame.loadAvg } : {}),
    ...(frame.mem
      ? {
          memPercent: frame.mem.percent,
          memUsedBytes: frame.mem.usedBytes,
          memTotalBytes: frame.mem.totalBytes
        }
      : {}),
    ...(rxBytesPerSec !== undefined ? { rxBytesPerSec } : {}),
    ...(txBytesPerSec !== undefined ? { txBytesPerSec } : {}),
    ...(interfaces.length ? { interfaces } : {})
  }
}

export interface ServerMetricsStreamCallbacks {
  onSnapshot: (snapshot: ServerMetricsSnapshot) => void
  onUnsupported: () => void
  now?: () => number
}

/** 增量切分 SSH exec stdout 流中的采集帧，防止半包与缓冲区无限增长。 */
export class ServerMetricsStreamParser {
  private readonly decoder = new StringDecoder('utf8')
  private readonly deltaState: MetricsDeltaState = {}
  private buffer = ''
  private stopped = false

  constructor(
    private readonly sessionId: string,
    private readonly callbacks: ServerMetricsStreamCallbacks
  ) {}

  push(chunk: Buffer | string): void {
    if (this.stopped) return
    const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk)
    if (!text) return
    this.buffer += text
    if (this.buffer.length > MAX_BUFFER_CHARS) {
      this.buffer = this.buffer.slice(-MAX_BUFFER_CHARS)
    }
    this.drain()
  }

  end(): void {
    if (this.stopped) return
    const tail = this.decoder.end()
    if (tail) {
      this.buffer += tail
      this.drain()
    }
  }

  private drain(): void {
    while (!this.stopped) {
      if (this.buffer.includes(METRICS_UNSUPPORTED_MARKER)) {
        this.stopped = true
        this.buffer = ''
        this.callbacks.onUnsupported()
        return
      }
      const startIdx = this.buffer.indexOf(METRICS_BEGIN_MARKER)
      if (startIdx === -1) {
        // 只保留可能匹配标记前缀的尾部，丢弃无关登录横幅输出。
        const keep = Math.max(METRICS_BEGIN_MARKER.length, METRICS_UNSUPPORTED_MARKER.length)
        if (this.buffer.length > keep) this.buffer = this.buffer.slice(-keep)
        return
      }
      if (startIdx > 0) {
        this.buffer = this.buffer.slice(startIdx)
      }
      const endIdx = this.buffer.indexOf(METRICS_END_MARKER, METRICS_BEGIN_MARKER.length)
      if (endIdx === -1) return

      const body = this.buffer.slice(METRICS_BEGIN_MARKER.length, endIdx)
      this.buffer = this.buffer.slice(endIdx + METRICS_END_MARKER.length)

      const frame = parseMetricsFrame(body)
      if (!frame.cpu && !frame.mem) continue
      const now = this.callbacks.now ? this.callbacks.now() : Date.now()
      const snapshot = computeMetricsSnapshot(this.sessionId, frame, this.deltaState, now)
      this.callbacks.onSnapshot(snapshot)
    }
  }
}
