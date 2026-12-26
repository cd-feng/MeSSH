import type { TerminalOutputFrame } from '../../../../shared/terminal'
import { utf8ByteLength } from '../../utils/utf8ByteLength'

export interface TerminalWriteQueue {
  bindSession(sessionId: string): void
  /** 本地提示只参与排队，不占远端流控额度。 */
  write(data: string): void
  writeFrame(sessionId: string, frame: TerminalOutputFrame): void
  dispose(): void
}

type WriteToTerminal = (data: string, done: () => void) => void
type Acknowledge = (sessionId: string, generation: number, seq: number) => void

interface PendingWrite {
  data: string
  bytes: number
  generation?: number
  seq?: number
  next?: PendingWrite
}

/** 只在单帧比整批预算还大时拆分；已知是 ASCII 则无需逐个码点扫描。 */
function takePrefix(item: PendingWrite, limit: number): string {
  let end = limit
  let bytes = limit
  if (item.data.length !== item.bytes) {
    end = 0
    bytes = 0
    while (end < item.data.length) {
      const code = item.data.codePointAt(end)!
      const size = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
      if (bytes + size > limit) break
      bytes += size
      end += code < 0x10000 ? 1 : 2
    }
  }

  const prefix = item.data.slice(0, end)
  item.data = item.data.slice(end)
  item.bytes -= bytes
  return prefix
}

/**
 * 首批由微任务启动，后续只在上一批解析完成后提交。整个链条不依赖绘制帧。
 */
export function createTerminalWriteQueue(
  writeToTerminal: WriteToTerminal,
  acknowledge: Acknowledge,
  maxBatchBytes = 128 * 1024
): TerminalWriteQueue {
  if (!Number.isSafeInteger(maxBatchBytes) || maxBatchBytes < 4) {
    throw new RangeError('终端写入批上限至少为 4 字节')
  }

  let head: PendingWrite | undefined
  let tail: PendingWrite | undefined
  let sessionId: string | undefined
  let owner: { sessionId: string; generation: number; acknowledged: number } | undefined
  let busy = false
  let disposed = false

  const scheduleFlush = (): void => {
    if (disposed || busy || !head) return

    busy = true
    queueMicrotask(flush)
  }

  const flush = (): void => {
    if (!head) {
      busy = false
      return
    }

    const batchOwner = owner
    let seq = batchOwner?.acknowledged ?? 0
    const chunks: string[] = []
    let remaining = maxBatchBytes
    // 整帧放不下时先提交前面的数据，避免为填满每批而扫描本可直接写入的帧。
    while (head && head.bytes <= remaining) {
      chunks.push(head.data)
      remaining -= head.bytes
      if (head.generation === batchOwner?.generation && head.seq === seq + 1) seq++
      head = head.next
    }
    if (!head) tail = undefined
    else if (chunks.length === 0) chunks.push(takePrefix(head, maxBatchBytes))

    let synchronous = true
    let completed = false
    writeToTerminal(chunks.join(''), () => {
      if (completed) return
      completed = true
      if (batchOwner && batchOwner === owner && seq > batchOwner.acknowledged) {
        batchOwner.acknowledged = seq
        acknowledge(batchOwner.sessionId, batchOwner.generation, seq)
      }
      // 在异步解析回调内续上积压，让 xterm 按自己的时间预算让出主线程。
      // 每批都重新排微任务会让 xterm 清空写缓冲、反复创建嵌套定时器。
      // 输入后的首笔可能同步完成，此时必须退回微任务，避免递归写入。
      if (!synchronous && head && !disposed) flush()
      else {
        busy = false
        scheduleFlush()
      }
    })
    synchronous = false
  }

  const enqueue = (item: PendingWrite): void => {
    if (tail) tail.next = item
    else head = item
    tail = item
    scheduleFlush()
  }

  return {
    bindSession(id): void {
      if (disposed || sessionId === id) return
      sessionId = id
      owner = head = tail = undefined
    },
    write(data: string): void {
      if (disposed || !data) return
      enqueue({ data, bytes: utf8ByteLength(data) })
    },
    writeFrame(id, frame): void {
      if (disposed || id !== sessionId || !frame.data) return
      // 兜底恢复只更新 ACK 归属；已抵达的旧代帧仍要按顺序解析。
      if (!owner || frame.generation > owner.generation) {
        owner = { sessionId: id, generation: frame.generation, acknowledged: 0 }
      }
      enqueue({ ...frame })
    },
    dispose(): void {
      disposed = true
      owner = head = tail = undefined
    }
  }
}
