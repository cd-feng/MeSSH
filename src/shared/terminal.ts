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
