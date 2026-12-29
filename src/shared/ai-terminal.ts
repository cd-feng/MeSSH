/** 主进程解析后提供实际标签与连接，模型不能指定原始会话 ID。 */
export type AiTerminalUiCommand = {
  type: 'terminal'
  tabId: string
  sessionId: string
  runId?: string
} & (
  | { action: 'status' }
  | {
      action: 'read'
      source: 'screen' | 'tail'
      lines?: number
      maxBytes?: number
    }
)

export interface AiTerminalUiResult {
  ok: boolean
  error?: string
  errorCode?: string
  text?: string
  truncated?: boolean
  source?: 'screen' | 'tail'
  buffer?: 'normal' | 'alternate'
  active?: boolean
  sensitive?: boolean
  inputRequired?: boolean
  atShellPrompt?: boolean
}
