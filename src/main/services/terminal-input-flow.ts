import type { ClientChannel } from 'ssh2'
import { MAX_TERMINAL_PASTE_BYTES } from '../../shared/terminal'
import { TerminalDataQueue } from './terminal-output-flow'

const INPUT_BATCH_BYTES = 32 * 1024
const PASTE_START = '\x1b[200~'
const PASTE_END = '\x1b[201~'
const MAX_PENDING_BYTES = MAX_TERMINAL_PASTE_BYTES + PASTE_START.length + PASTE_END.length

/** 每个 Channel 独占输入队列。普通按键同步提交，不等待输出或 IPC 回执。 */
export class TerminalInputFlow {
  private readonly pending = new TerminalDataQueue()
  private next?: NodeJS.Immediate
  private blocked = false
  private disposed = false

  constructor(
    private readonly stream: ClientChannel,
    private readonly report: (message: string) => void
  ) {
    stream.on('error', this.fail)
  }

  send(data: string): void {
    if (this.disposed || !data) return
    const bytes = Buffer.byteLength(data)
    const bracketed = data.startsWith(PASTE_START) && data.endsWith(PASTE_END)
    if (bytes > (bracketed ? MAX_PENDING_BYTES : MAX_TERMINAL_PASTE_BYTES)) {
      this.report('单次终端输入不能超过 1 MiB，请分段粘贴')
      return
    }
    // 在写入首段前整次拒绝，不把截断的命令或未闭合的粘贴标记送到远端。
    if (this.pending.bytes + bytes > MAX_PENDING_BYTES || this.pending.length >= 1024) {
      this.report('终端输入队列已满，本次输入未发送，请稍后重试')
      return
    }
    this.pending.push(data, bytes)
    if (!this.blocked && !this.next) this.flush()
  }

  /** 任务命令只能整次写入空闲通道，不可排队等待 drain，否则接管后仍可能被发出。 */
  sendTask(data: string): boolean {
    if (
      this.disposed ||
      this.blocked ||
      this.next ||
      this.pending.length ||
      !data ||
      Buffer.byteLength(data) > INPUT_BATCH_BYTES ||
      this.stream.destroyed ||
      this.stream.writable === false
    )
      return false
    return this.write(data)
  }

  private readonly flush = (): void => {
    this.next = undefined
    this.blocked = false
    if (this.disposed || !this.pending.bytes) return
    if (this.stream.destroyed || this.stream.writable === false) {
      this.fail()
      return
    }
    this.write(this.pending.take(INPUT_BATCH_BYTES).data)
  }

  private write(data: string): boolean {
    try {
      // false 表示本段已进入流的内部缓存，drain 后只能继续写下一段。
      if (this.stream.write(data) === false) {
        this.blocked = true
        this.stream.once('drain', this.flush)
      } else if (this.pending.bytes) {
        this.next = setImmediate(this.flush)
      }
      return true
    } catch {
      this.fail()
      return false
    }
  }

  private readonly fail = (): void => {
    if (this.disposed) return
    this.clear()
    this.report('终端输入发送失败，已停止发送剩余内容，请检查远端状态')
  }

  private clear(): void {
    if (this.next) clearImmediate(this.next)
    this.next = undefined
    this.stream.removeListener('drain', this.flush)
    this.blocked = false
    this.pending.clear()
  }

  dispose(): void {
    this.disposed = true
    this.stream.removeListener('error', this.fail)
    this.clear()
  }
}
