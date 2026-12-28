export const TERMINAL_KEYS = [
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Tab',
  'Escape',
  'Ctrl+R',
  'Enter'
] as const
export type TerminalKey = (typeof TERMINAL_KEYS)[number]

/** 主进程解析 terminalRef 后提供实际标签与连接，模型不能指定原始 ID。 */
export type AiTerminalUiCommand = {
  type: 'terminal'
  tabId: string
  sessionId: string
  runId?: string
} & (
  | { action: 'status'; include?: string[] }
  | { action: 'scroll'; to: 'top' | 'bottom' | 'relative' | 'line'; value?: number }
  | {
      action: 'select'
      mode: 'current' | 'all' | 'clear' | 'range'
      range?: { start: number; end: number }
    }
  | { action: 'clear' }
  | { action: 'retry'; component: 'gpu' | 'renderer' }
  | { action: 'link'; selectionId: string }
  | { action: 'copy'; selectionId: string; label: string }
  | { action: 'prepare_paste'; selectionId?: string; label: string }
  | { action: 'paste'; pasteId: string }
  | {
      action: 'read'
      source: 'screen' | 'tail' | 'selection' | 'range' | 'since'
      lines?: number
      /** 以当前连接的可见范围起算，物理行号从 1 开始，包含两端。 */
      range?: { start: number; end: number }
      cursor?: string
      maxBytes?: number
    }
  | {
      action: 'search'
      query?: string
      direction?: 'first' | 'next' | 'previous' | 'close'
      limit?: number
      reveal?: boolean
    }
  | {
      action: 'wait'
      until: 'new_output' | 'text'
      cursor?: string
      text?: string
      timeoutMs: number
    }
)

export interface AiTerminalUiResult {
  ok: boolean
  error?: string
  errorCode?: string
  text?: string
  truncated?: boolean
  cursor?: string
  source?: string
  buffer?: 'normal' | 'alternate'
  start?: number
  end?: number
  count?: number
  matches?: Array<{ line: number; column: number }>
  index?: number
  matched?: boolean
  active?: boolean
  status?: string
  rows?: number
  cols?: number
  hasSelection?: boolean
  selectionId?: string
  hasLink?: boolean
  pasteId?: string
  url?: string
  viewportLine?: number
  sensitive?: boolean
  inputRequired?: boolean
  atShellPrompt?: boolean
  gpu?: string
  network?: { scope: 'application'; rxSpeed: number; txSpeed: number }
}
