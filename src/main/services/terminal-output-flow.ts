/**
 * 终端输出流的批大小与水位策略，以及按 UTF-8 字节预算切分字符串的纯函数。
 *
 * 抽成独立模块的原因：这些规则与 ssh2 无关，却决定了高吞吐输出时是否会出现
 * 界面冻结或输入延迟，因此需要能脱离真实 SSH 连接做回归测试。
 */

/** 单条 IPC / 单次 xterm.write 的字节上限，保证主线程能在批次之间处理输入。 */
export const TERMINAL_OUTPUT_MAX_BATCH_BYTES = 128 * 1024

/** 已发送但未被渲染进程确认的字节达到该值就暂停 SSH stream。 */
export const TERMINAL_OUTPUT_HIGH_WATER_BYTES = 1024 * 1024

/** 未确认字节降到该值以下才恢复 SSH stream。 */
export const TERMINAL_OUTPUT_LOW_WATER_BYTES = 256 * 1024

/** 暂停后长时间收不到 ACK 的兜底恢复时间，避免渲染进程异常导致输出永久停滞。 */
export const TERMINAL_OUTPUT_RESUME_SAFETY_MS = 5000

interface CodePointMetrics {
  /** 占用的 UTF-16 码元数：代理对为 2，其余为 1。 */
  units: number
  /** 编码为 UTF-8 的字节数。 */
  bytes: number
}

function measureCodePoint(text: string, index: number): CodePointMetrics {
  const code = text.charCodeAt(index)

  if (code < 0x80) return { units: 1, bytes: 1 }
  if (code < 0x800) return { units: 1, bytes: 2 }

  if (code >= 0xd800 && code <= 0xdbff) {
    const next = text.charCodeAt(index + 1)
    if (next >= 0xdc00 && next <= 0xdfff) return { units: 2, bytes: 4 }
  }

  return { units: 1, bytes: 3 }
}

/**
 * 按 UTF-8 字节预算取字符串前缀，绝不切断代理对。
 *
 * 至少会取走一个码点（即使它本身超过预算），因此当 `tail` 非空时必然已经前进，
 * 调用方可以放心循环而不会死循环。
 */
export function takeUtf8Prefix(text: string, maxBytes: number): { head: string; tail: string } {
  let bytes = 0
  let index = 0

  while (index < text.length) {
    const metrics = measureCodePoint(text, index)
    if (index > 0 && bytes + metrics.bytes > maxBytes) break
    bytes += metrics.bytes
    index += metrics.units
  }

  return { head: text.slice(0, index), tail: text.slice(index) }
}

interface TextChunk {
  data: string
  bytes: number
}

/** 保存每块的字节数，只拼接本批实际发出的内容，避免反复复制、扫描整个积压。 */
export class TerminalDataQueue {
  private readonly chunks: TextChunk[] = []
  bytes = 0

  get length(): number {
    return this.chunks.length
  }

  push(data: string, bytes = Buffer.byteLength(data)): void {
    if (!data) return
    this.chunks.push({ data, bytes })
    this.bytes += bytes
  }

  /** 预算至少 4 字节才能保证任意码点都能完整取出。 */
  take(maxBytes: number): TextChunk {
    if (this.chunks.length === 1 && this.bytes <= maxBytes) {
      const chunk = this.chunks[0]
      this.clear()
      return chunk
    }
    const parts: string[] = []
    let bytes = 0
    let count = 0
    while (count < this.chunks.length) {
      const chunk = this.chunks[count]
      const remaining = maxBytes - bytes
      if (chunk.bytes > remaining) {
        if (remaining < 4) break
        // ASCII 的字节数等于码元数，可以直接切分；其余仅扫描待切块的前缀。
        const head =
          chunk.bytes === chunk.data.length
            ? chunk.data.slice(0, remaining)
            : takeUtf8Prefix(chunk.data, remaining).head
        const headBytes = Buffer.byteLength(head)
        parts.push(head)
        bytes += headBytes
        chunk.data = chunk.data.slice(head.length)
        chunk.bytes -= headBytes
        break
      }
      parts.push(chunk.data)
      bytes += chunk.bytes
      count++
    }
    if (count) this.chunks.splice(0, count)
    this.bytes -= bytes
    return { data: parts.length === 1 ? parts[0] : parts.join(''), bytes }
  }

  clear(): void {
    this.chunks.length = 0
    this.bytes = 0
  }
}

/** 未确认字节是否已达高水位，需要暂停 SSH stream。 */
export function shouldPauseOutput(unackedBytes: number): boolean {
  return unackedBytes >= TERMINAL_OUTPUT_HIGH_WATER_BYTES
}

/**
 * 未确认字节是否已降到低水位，可以恢复 SSH stream。
 *
 * 与 `shouldPauseOutput` 之间存在一段迟滞区间，避免在阈值附近反复 pause/resume。
 */
export function shouldResumeOutput(unackedBytes: number): boolean {
  return unackedBytes <= TERMINAL_OUTPUT_LOW_WATER_BYTES
}
