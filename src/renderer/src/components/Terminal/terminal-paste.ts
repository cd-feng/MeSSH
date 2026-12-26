import { MAX_TERMINAL_PASTE_BYTES } from '../../../../shared/terminal'
import { utf8ByteLength } from '../../utils/utf8ByteLength'

interface PasteRequest {
  read: () => Promise<string>
  isCurrent: () => boolean
  confirm: (lines: number) => Promise<boolean>
  paste: (text: string) => void
}

/** 剪贴板和多行确认都可能跨过切换、重连或关窗，不能把旧操作发给新会话。 */
export async function pasteTerminalText({
  read,
  isCurrent,
  confirm,
  paste
}: PasteRequest): Promise<'sent' | 'cancelled' | 'stale' | 'empty' | 'too-large'> {
  if (!isCurrent()) return 'stale'
  const text = await read()
  if (!isCurrent()) return 'stale'
  if (!text) return 'empty'
  if (text.length > MAX_TERMINAL_PASTE_BYTES || utf8ByteLength(text) > MAX_TERMINAL_PASTE_BYTES) {
    return 'too-large'
  }
  const lines = (text.match(/\r\n|[\n\r]/g)?.length ?? 0) + 1
  if (lines >= 3 && !(await confirm(lines))) return 'cancelled'
  if (!isCurrent()) return 'stale'
  // 交给 xterm 处理 PTY 换行和 bracketed paste，不能直接 sendData。
  paste(text)
  return 'sent'
}
