import type { AiRun, AiTerminalControl } from '../../../../shared/ai'
import { isTerminalAnswer } from '../../../../shared/terminal'
import { isTerminalReply } from '../../../../shared/terminal-replies'

export function getTerminalControl(
  run: AiRun | undefined,
  tabId: string,
  sessionId: string
): AiTerminalControl | undefined {
  return run?.terminalControls?.find((item) => item.tabId === tabId && item.sessionId === sessionId)
}

export function getTerminalAnswerId(run: AiRun | undefined, sessionId: string): string | undefined {
  const input = run?.terminalInput
  if (
    !input ||
    input.sessionId !== sessionId ||
    input.stage !== 'waiting' ||
    run.phase === 'paused' ||
    run.phase === 'stopping'
  )
    return
  return input.inputId || undefined
}

/** 粘贴和输入法只能提供正文；退格、回车和 bracketed paste 标记必须由终端生成。 */
export function isTerminalAnswerText(text: string): boolean {
  return !/\p{Cc}/u.test(text) && isTerminalAnswer(text)
}

interface TerminalWrite {
  source: 'input' | 'reply'
  inputId?: string
}

/** 每个 xterm 只记控制权和应答代次，不缓存用户输入。 */
export class TerminalOwnership {
  private runId?: string
  private inputId?: string
  private submittedId?: string

  get controlled(): boolean {
    return this.runId !== undefined
  }

  get blocked(): boolean {
    return this.controlled && (!this.inputId || this.inputId === this.submittedId)
  }

  /** 只在权限切换时让异步粘贴失效，不受模型流式消息影响。 */
  update(run: AiRun | undefined, tabId: string, sessionId: string): boolean {
    const runId = getTerminalControl(run, tabId, sessionId) ? run?.id : undefined
    const inputId = runId ? getTerminalAnswerId(run, sessionId) : undefined
    if (runId === this.runId && inputId === this.inputId) return false
    if (runId !== this.runId) this.submittedId = undefined
    this.runId = runId
    this.inputId = inputId
    return true
  }

  accept(data: string, manual: boolean): TerminalWrite | undefined {
    // Shift+F3 等按键与光标查询回复可能完全相同，不能只根据字节串识别回复。
    if (!manual && isTerminalReply(data)) return { source: 'reply' }
    if (!this.controlled) return { source: 'input' }
    if (this.blocked || !isTerminalAnswer(data)) return
    // 不等主进程广播 submitted，避免连续回车或下一段输入越过本次应答。
    if (data.endsWith('\r') || data.endsWith('\n')) this.submittedId = this.inputId
    return { source: 'input', inputId: this.inputId }
  }
}
