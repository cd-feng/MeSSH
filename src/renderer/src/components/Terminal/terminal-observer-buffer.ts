import type { IBuffer } from '@xterm/xterm'
import type { AiTerminalUiResult } from '../../../../shared/ai-terminal'
import { isSensitivePrompt } from '../../../../shared/terminal-replies'
import { utf8ByteLength } from '../../utils/utf8ByteLength'

export const MAX_BYTES = 16 * 1024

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
  if (!row) return false
  const afterCursor = row.translateToString(true, buffer.cursorX)
  // 兼容 zsh / powerlevel10k 等右侧提示符（RPROMPT）：光标后以至少两个空格隔开的右对齐文本不是用户输入。
  if (afterCursor.trim() && !/^[ \t]{2,}/.test(afterCursor)) return false
  return /[$#%❯➜λ»]$/u.test(row.translateToString(true, 0, buffer.cursorX).trimEnd())
}

/** 每次只取预算内的完整 Unicode 码点。尾部读取优先返回最近内容。 */
function clipText(text: string, bytes: number, tail = false): string {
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

interface BufferExcerpt {
  text: string
  truncated: boolean
}

export function excerpt(
  buffer: IBuffer,
  first: number,
  last: number,
  maxBytes: number,
  tail = false
): BufferExcerpt {
  const parts: string[] = []
  const result: BufferExcerpt = { text: '', truncated: false }
  let remaining = maxBytes
  for (let i = tail ? last : first; i <= last && i >= first; i += tail ? -1 : 1) {
    const line = buffer.getLine(i)
    if (!line) break
    const raw = line.translateToString(true)
    const separator = tail
      ? i < last && !buffer.getLine(i + 1)?.isWrapped
      : i > first && !line.isWrapped
    const chunk = separator ? (tail ? raw + '\n' : '\n' + raw) : raw
    const bytes = utf8ByteLength(chunk)
    if (bytes > remaining) {
      parts.push(clipText(chunk, remaining, tail))
      result.truncated = true
      break
    }
    remaining -= bytes
    parts.push(chunk)
  }
  result.text = (tail ? parts.reverse() : parts).join('')
  return result
}

export function error(errorCode: string, error: string): AiTerminalUiResult {
  return { ok: false, errorCode, error }
}
