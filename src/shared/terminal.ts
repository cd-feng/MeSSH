/** 只给远端数据分配序号。累计确认仅对同一会话、同一代的连续帧有效。 */
export interface TerminalOutputFrame {
  readonly generation: number
  readonly seq: number
  readonly bytes: number
  readonly data: string
}

/** 不含 xterm 根据远端模式添加的 bracketed-paste 标记。 */
export const MAX_TERMINAL_PASTE_BYTES = 1024 * 1024

export type TerminalInputStage = 'waiting' | 'submitted'

/** 人工应答只允许单行正文、退格和单独提交。粘贴不能夹带回车或远程控制序列。 */
export function isTerminalAnswer(data: string): boolean {
  if (data === '\r' || data === '\n' || data === '\r\n' || data === '\b' || data === '\x7f')
    return true
  const text = data.startsWith('\x1b[200~') && data.endsWith('\x1b[201~') ? data.slice(6, -6) : data
  return text.length > 0 && !/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(text)
}
