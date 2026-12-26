import { StringDecoder } from 'node:string_decoder'
import type { ClientChannel } from 'ssh2'
import type { TerminalOutputFrame } from '../../shared/terminal'
import {
  TERMINAL_OUTPUT_HIGH_WATER_BYTES,
  TERMINAL_OUTPUT_MAX_BATCH_BYTES,
  TERMINAL_OUTPUT_RESUME_SAFETY_MS,
  TerminalDataQueue,
  shouldPauseOutput,
  shouldResumeOutput
} from './terminal-output-flow'

const SMALL_OUTPUT_BYTES = 4 * 1024
const COALESCE_MS = 2
// 连续日志按吞吐合并，满 128 KiB 提前发。首次输出和交互不承担整个批量窗口。
const BULK_COALESCE_MS = 24
const INPUT_WINDOW_MS = 150
// 即使都是单字节输入，也要限制待发块数量和 ACK 账本大小。
const MAX_CHUNKS = 4096
const MAX_FRAMES = 1024
let nextGeneration = 0

/** 单个 Shell 的有序输出。暂停 SSH 读取与等待 IPC 额度是两个不同的状态。 */
export class TerminalOutputPump {
  private readonly pending = new TerminalDataQueue()
  private readonly stdout = new StringDecoder('utf8')
  private readonly stderr = new StringDecoder('utf8')
  private readonly ledger = new Map<number, number>()
  private generation = ++nextGeneration
  private seq = 0
  private unacked = 0
  private lastSent = -Infinity
  private inputUntil = -Infinity
  private delayed?: NodeJS.Timeout
  private next?: NodeJS.Immediate
  private watchdog?: NodeJS.Timeout
  private paused = false
  private retried = false
  private ended = false
  private tailIndex = 0
  private disposed = false

  constructor(
    private readonly stream: ClientChannel,
    private readonly send: (frame: TerminalOutputFrame) => void,
    private readonly report: (message: string) => void,
    private readonly onFinish: () => void
  ) {
    stream.on('data', this.readStdout)
    stream.stderr.on('data', this.readStderr)
  }

  private readonly readStdout = (data: Buffer): void => this.push(this.stdout.write(data))
  private readonly readStderr = (data: Buffer): void => this.push(this.stderr.write(data))

  /** 输入后的下一小块可以提前结算整批，不分析内容，也不挪动字节的相对顺序。 */
  noteInput(): void {
    this.inputUntil = performance.now() + INPUT_WINDOW_MS
  }

  private push(data: string): void {
    if (this.disposed || this.ended || !data) return
    const bytes = Buffer.byteLength(data)
    const now = performance.now()
    const idle = !this.pending.bytes && now - this.lastSent >= COALESCE_MS
    this.pending.push(data, bytes)
    if (
      (idle || now <= this.inputUntil) &&
      bytes <= SMALL_OUTPUT_BYTES &&
      !this.watchdog &&
      !this.next
    ) {
      this.inputUntil = -Infinity
      if (this.delayed) clearTimeout(this.delayed)
      this.flush()
    } else {
      this.schedule()
    }
  }

  private schedule(): void {
    if (this.disposed) return
    if (this.ended && !this.pending.bytes) {
      this.readTail()
      if (!this.pending.bytes) {
        this.dispose()
        this.onFinish()
        return
      }
    }
    // 不足 4 字节时等 ACK，不切断下一码点，也不临时透支在途额度。
    const full =
      TERMINAL_OUTPUT_HIGH_WATER_BYTES - this.unacked < 4 || this.ledger.size >= MAX_FRAMES
    if (!this.ended) {
      if (full || shouldPauseOutput(this.pending.bytes) || this.pending.length >= MAX_CHUNKS) {
        this.setPaused(true)
      } else if (
        shouldResumeOutput(this.unacked) &&
        shouldResumeOutput(this.pending.bytes) &&
        this.pending.length < MAX_CHUNKS / 2 &&
        this.ledger.size < MAX_FRAMES / 2
      ) {
        this.setPaused(false)
      }
    }
    // 若由大量碎片先触发暂停，排空待发后也可能只差一个 ACK 才能恢复。
    if (!this.watchdog && (full || (this.paused && !this.pending.bytes))) {
      this.watchdog = setTimeout(this.recover, TERMINAL_OUTPUT_RESUME_SAFETY_MS)
    }
    if (full || this.watchdog || this.next || !this.pending.bytes) return
    if (this.ended || this.pending.bytes >= TERMINAL_OUTPUT_MAX_BATCH_BYTES || this.paused) {
      if (this.delayed) clearTimeout(this.delayed)
      this.delayed = undefined
      this.next = setImmediate(this.flush)
    } else if (!this.delayed) {
      const bulk =
        this.pending.bytes > SMALL_OUTPUT_BYTES &&
        performance.now() - this.lastSent < BULK_COALESCE_MS
      this.delayed = setTimeout(this.flush, bulk ? BULK_COALESCE_MS : COALESCE_MS)
    }
  }

  private readonly flush = (): void => {
    this.delayed = undefined
    this.next = undefined
    if (this.disposed || this.watchdog || !this.pending.bytes) return
    const { data, bytes } = this.pending.take(
      Math.min(TERMINAL_OUTPUT_MAX_BATCH_BYTES, TERMINAL_OUTPUT_HIGH_WATER_BYTES - this.unacked)
    )
    this.lastSent = performance.now()
    this.ledger.set(++this.seq, bytes)
    this.unacked += bytes
    this.send({ generation: this.generation, seq: this.seq, bytes, data })
    this.schedule()
  }

  acknowledge(generation: number, seq: number): void {
    if (this.disposed || generation !== this.generation || !this.ledger.has(seq)) return
    // 按主进程实际发出的帧核销；未知、重复、越界或旧代的确认不影响额度。
    for (const [key, bytes] of this.ledger) {
      this.unacked -= bytes
      this.ledger.delete(key)
      if (key === seq) break
    }
    this.retried = false
    if (this.watchdog) {
      if (shouldResumeOutput(this.unacked) && this.ledger.size < MAX_FRAMES / 2) {
        clearTimeout(this.watchdog)
        this.watchdog = undefined
      } else {
        // 有效确认说明仍在推进，超时是从最后一次进展开始计算。
        this.watchdog.refresh()
      }
    }
    this.schedule()
  }

  private readonly recover = (): void => {
    if (this.disposed) return
    if (this.retried) {
      this.report(
        this.ended
          ? '终端已断开，接收端持续未响应，未能发送剩余输出'
          : '终端未能确认输出，已暂停继续发送，请检查终端状态'
      )
      // 活跃会话保留等待有效确认；已离线时不能让无人接收的尾部无限占用内存。
      if (this.ended) {
        this.dispose()
        this.onFinish()
      }
      return
    }
    console.warn('[MeSSH] 终端长时间未确认输出，切换代次并恢复一次发送额度')
    this.retried = true
    this.watchdog = undefined
    this.generation = ++nextGeneration
    this.seq = 0
    this.ledger.clear()
    this.unacked = 0
    this.schedule()
  }

  private setPaused(paused: boolean): void {
    if (this.paused === paused) return
    this.paused = paused
    const action = paused ? 'pause' : 'resume'
    this.stream[action]()
    this.stream.stderr[action]()
  }

  /** 不等待退出后再也不会触发的 drain，按 IPC 预算逐轮读取两个已关闭流的剩余数据。 */
  private readTail(): void {
    while (this.tailIndex < 2 && !this.pending.bytes) {
      const source = this.tailIndex === 0 ? this.stream : this.stream.stderr
      const decoder = this.tailIndex === 0 ? this.stdout : this.stderr
      if (source.readableLength > 0) {
        const chunk = source.read(
          Math.min(source.readableLength, TERMINAL_OUTPUT_MAX_BATCH_BYTES)
        ) as Buffer | null
        if (chunk) {
          this.pending.push(decoder.write(chunk))
          continue
        }
      }
      this.pending.push(decoder.end())
      this.tailIndex++
    }
  }

  /** ssh2 的 transport close 可能先于 Channel close；此时两个 Readable 里仍可能有尾包。 */
  finish(): void {
    if (this.ended || this.disposed) return
    this.ended = true
    this.detach()
    if (this.watchdog) this.watchdog.refresh()
    this.schedule()
  }

  private detach(): void {
    this.stream.removeListener('data', this.readStdout)
    this.stream.stderr.removeListener('data', this.readStderr)
  }

  dispose(): void {
    this.disposed = true
    this.detach()
    if (this.delayed) clearTimeout(this.delayed)
    if (this.next) clearImmediate(this.next)
    if (this.watchdog) clearTimeout(this.watchdog)
    this.ledger.clear()
    this.pending.clear()
  }
}
