import type { IBuffer, IBufferLine } from '@xterm/xterm'
import type { AiTerminalUiResult } from '../../../../shared/ai-terminal'
import { isSensitivePrompt } from '../../../../shared/terminal-replies'
import { utf8ByteLength } from '../../utils/utf8ByteLength'

export const MAX_BYTES = 16 * 1024
const SEARCH_CHARACTERS = 256 * 1024
const SEARCH_LINES = 4096
const SEARCH_RESULTS = 1000

export function lastLine(buffer: IBuffer): number {
  const cursor = buffer.baseY + buffer.cursorY
  // 普通屏幕常有许多未写入的空行。只需向上检查光标以下的部分。
  let end = buffer.length - 1
  while (end > cursor && !buffer.getLine(end)?.translateToString(true)) end--
  return end
}

export function sensitiveLine(buffer: IBuffer, matches = isSensitivePrompt): boolean {
  let row = buffer.baseY + buffer.cursorY
  let line = buffer.getLine(row)
  if (!line) return true
  const visible = line.translateToString(true)
  let text = line.translateToString(true, 0, buffer.cursorX)
  let prefix = ''
  while (row > 0 && line?.isWrapped && text.length < 512) {
    line = buffer.getLine(--row)
    const part = line?.translateToString(true) ?? ''
    prefix = part + prefix
    text = part + text
  }
  // 部分程序写出提示后用回车把光标移回行首。
  return matches(text) || matches(prefix + visible)
}

/** 只读查询要求光标位于普通 Shell 提示符末尾，不把交互解释器的 > 当成空闲终端。 */
export function atShellPrompt(buffer: IBuffer): boolean {
  if (buffer.type !== 'normal') return false
  const row = buffer.getLine(buffer.baseY + buffer.cursorY)
  if (!row || row.translateToString(true, buffer.cursorX).trim()) return false
  return /[$#%❯➜λ»]$/u.test(row.translateToString(true, 0, buffer.cursorX).trimEnd())
}

/** 每次只取预算内的完整 Unicode 码点。尾部读取优先返回最近内容。 */
export function clipText(text: string, bytes: number, tail = false): string {
  if (utf8ByteLength(text) <= bytes) return text
  let start = 0,
    end = text.length
  if (tail) {
    start = text.length
    while (start > 0) {
      let previous = start - 1
      if (
        previous > 0 &&
        text.charCodeAt(previous - 1) >= 0xd800 &&
        text.charCodeAt(previous - 1) <= 0xdbff &&
        text.charCodeAt(previous) >= 0xdc00 &&
        text.charCodeAt(previous) <= 0xdfff
      )
        previous--
      if ((bytes -= utf8ByteLength(text.slice(previous, start))) < 0) break
      start = previous
    }
  } else {
    end = 0
    for (const point of text) {
      if ((bytes -= utf8ByteLength(point)) < 0) break
      end += point.length
    }
  }
  return text.slice(start, end)
}

export interface BufferExcerpt {
  text: string
  truncated: boolean
  first: number
  last: number
  /** 前向截断时，下一次 since 从最后返回的行内继续。 */
  resume?: { line: number; prefix: string }
}

export function excerpt(
  buffer: IBuffer,
  first: number,
  last: number,
  maxBytes: number,
  tail = false,
  prefix = ''
): BufferExcerpt {
  const parts: string[] = []
  const result: BufferExcerpt = { text: '', truncated: false, first, last }
  let remaining = maxBytes
  for (let i = tail ? last : first; i <= last && i >= first; i += tail ? -1 : 1) {
    const line = buffer.getLine(i)
    if (!line) break
    const raw = line.translateToString(true)
    const skip = i === first && raw.startsWith(prefix) ? prefix.length : 0
    const separator = tail
      ? i < last && !buffer.getLine(i + 1)?.isWrapped
      : i > first && !line.isWrapped
    const value = raw.slice(skip)
    const chunk = separator ? (tail ? value + '\n' : '\n' + value) : value
    const bytes = utf8ByteLength(chunk)
    if (bytes > remaining) {
      const clipped = clipText(chunk, remaining, tail)
      parts.push(clipped)
      result.truncated = true
      if (tail) result.first = i
      else {
        result.last = i
        // 未取到下一行的换行符时，保留上一行尾部游标。
        if (separator && !clipped) {
          result.last = i - 1
          result.resume = {
            line: i - 1,
            prefix: buffer.getLine(i - 1)?.translateToString(true) ?? ''
          }
        } else
          result.resume = {
            line: i,
            prefix: raw.slice(0, skip + clipped.length - Number(separator))
          }
      }
      break
    }
    remaining -= bytes
    parts.push(chunk)
  }
  result.text = (tail ? parts.reverse() : parts).join('')
  return result
}

export interface SearchLocation {
  line: number
  column: number
  length: number
}

/** 将字符串下标映射到 xterm 单元格。全角字符占两格，组合字符可能包含多个码点。 */
function columnOf(line: IBufferLine, offset: number): number {
  let column = 0
  while (column < line.length && offset > 0) {
    const cell = line.getCell(column)
    if (!cell) break
    offset -= cell.getChars().length || 1
    column += cell.getWidth() || 1
  }
  return column
}

/** 只做字面量检索，跨自动折行但不跨显式换行。返回命中位置而不泄露上下文。 */
export function searchBuffer(
  buffer: IBuffer,
  floor: number,
  query: string
): {
  matches: SearchLocation[]
  truncated: boolean
} {
  const last = lastLine(buffer)
  let first = last
  let budget = SEARCH_CHARACTERS
  const lines: string[] = []
  for (; first >= floor && lines.length < SEARCH_LINES; first--) {
    const line = buffer.getLine(first)?.translateToString(true) ?? ''
    if (line.length > budget) break
    budget -= line.length
    lines.push(line)
  }
  const truncated = first >= floor
  first++
  lines.reverse()
  const scan = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu')
  const matches: SearchLocation[] = []
  for (let i = 0; i < lines.length; ) {
    const start = i
    let text = lines[i++]
    while (i < lines.length && buffer.getLine(first + i)?.isWrapped) text += lines[i++]
    let row = start
    let offset = 0
    for (const hit of text.matchAll(scan)) {
      if (matches.length >= SEARCH_RESULTS) return { matches, truncated: true }
      while (row + 1 < i && hit.index >= offset + lines[row].length) offset += lines[row++].length
      const line = buffer.getLine(first + row)!
      const column = columnOf(line, hit.index - offset)
      let end = row
      let endOffset = hit.index - offset + hit[0].length
      while (end + 1 < i && endOffset > lines[end].length) endOffset -= lines[end++].length
      const endCol = columnOf(buffer.getLine(first + end)!, endOffset)
      matches.push({
        line: first + row,
        column,
        length: (end - row) * line.length + endCol - column
      })
    }
  }
  return { matches, truncated }
}

export function error(errorCode: string, error: string): AiTerminalUiResult {
  return { ok: false, errorCode, error }
}
