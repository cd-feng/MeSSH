import type { IBuffer, IMarker, Terminal } from '@xterm/xterm'
import type { AiTerminalUiCommand, AiTerminalUiResult } from '../../../../shared/ai-terminal'
import { isTerminalInputPrompt } from '../../../../shared/terminal-replies'
import {
  MAX_BYTES,
  atShellPrompt,
  error,
  excerpt,
  lastLine,
  sensitiveLine
} from './terminal-observer-buffer'

type ReadCommand = Extract<AiTerminalUiCommand, { action: 'read' }>

interface Binding {
  tabId: string
  sessionId: string
  terminal: Terminal
  reconnect: boolean
  /** 由当前 store 和 terminal 引用实时确认归属。 */
  current: () => { active: boolean } | undefined
}

const bindings = new Map<string, TerminalObserver>()

const expired = (): AiTerminalUiResult => error('BINDING_EXPIRED', '目标终端已断开、关闭或重新连接')
const invalid = (): AiTerminalUiResult => error('INVALID_ARGUMENT', '读取范围或参数无效')
const stale = (): AiTerminalUiResult =>
  error('CURSOR_EXPIRED', '读取位置已失效，请重新读取当前屏幕')
const busy = (): AiTerminalUiResult =>
  error('TERMINAL_BUSY', '终端正在进行敏感输入或全屏交互，请手动接管')
const limited = (value: number, max: number): boolean =>
  Number.isSafeInteger(value) && value > 0 && value <= max

/** 普通收发不复制数据，不参与 ACK。只在工具请求时读取已解析的 xterm 缓冲区。 */
class TerminalObserver {
  private boundary?: IMarker
  private disposed = false

  constructor(private readonly binding: Binding) {
    if (!binding.reconnect) return
    const { terminal } = binding
    terminal.clearSelection()
    // bindSession 已丢弃旧队列，但上一批可能仍在 xterm 内解析。
    // 空写入仅在重连时建立顺序屏障，不产生远端帧，不更动可见滚屏。
    terminal.write('', () => {
      if (this.disposed || terminal.buffer.active.type !== 'normal') return
      const buffer = terminal.buffer.normal
      this.boundary = terminal.registerMarker(lastLine(buffer) - buffer.baseY - buffer.cursorY)
    })
  }

  dispose(): void {
    this.disposed = true
    this.boundary?.dispose()
  }

  focus(sessionId: string): void {
    if (!this.disposed && this.binding.sessionId === sessionId && this.binding.current()?.active)
      this.binding.terminal.focus()
  }

  private floor(): number | undefined {
    if (!this.binding.reconnect) return 0
    if (!this.boundary || this.boundary.isDisposed) return
    return this.boundary.line + 1
  }

  private readAlternate(input: ReadCommand, buffer: IBuffer): AiTerminalUiResult {
    const terminal = this.binding.terminal
    const bytes = input.maxBytes ?? MAX_BYTES
    const lines = input.lines ?? terminal.rows
    if (!limited(bytes, MAX_BYTES) || !limited(lines, 1000)) return invalid()
    const first = Math.max(0, buffer.viewportY)
    const last = Math.min(lastLine(buffer), first + Math.min(terminal.rows, lines) - 1)
    if (first > last) return error('NO_DATA', '当前全屏界面没有可读内容')
    const result = excerpt(buffer, first, last, bytes, false)
    return {
      ok: true,
      text: result.text,
      truncated: result.truncated,
      source: 'screen',
      buffer: 'alternate'
    }
  }

  private read(input: ReadCommand, buffer: IBuffer, floor: number | undefined): AiTerminalUiResult {
    const terminal = this.binding.terminal
    const bytes = input.maxBytes ?? MAX_BYTES
    const lines = input.lines ?? 80
    if (!limited(bytes, MAX_BYTES) || !limited(lines, 1000)) return invalid()
    if (floor === undefined) return stale()
    let first = floor
    let last = lastLine(buffer)
    let incomplete = false
    if (input.source === 'screen') {
      first = Math.max(floor, buffer.viewportY)
      last = Math.min(
        last,
        buffer.viewportY + terminal.rows - 1,
        first + (input.lines ?? terminal.rows) - 1
      )
    } else if (input.source === 'tail') {
      if (last > floor && !buffer.getLine(last)?.translateToString(true)) last--
      first = last
      let logical = 1
      while (first > floor) {
        if (!buffer.getLine(first)?.isWrapped && ++logical > lines) break
        first--
        if (last - first >= 4095) {
          incomplete = first > floor
          break
        }
      }
    } else return invalid()
    if (first < floor || first > last) return error('NO_DATA', '此范围没有当前连接的内容')
    const result = excerpt(buffer, first, last, bytes, input.source === 'tail')
    return {
      ok: true,
      text: result.text,
      truncated: incomplete || result.truncated,
      source: input.source,
      buffer: buffer.type
    }
  }

  execute(command: AiTerminalUiCommand): AiTerminalUiResult {
    if (this.disposed || this.binding.sessionId !== command.sessionId) return expired()
    const state = this.binding.current()
    if (!state) return expired()
    const terminal = this.binding.terminal
    const buffer = terminal.buffer.active
    const sensitive = sensitiveLine(buffer)
    if (command.action === 'status') {
      return {
        ok: true,
        active: state.active,
        sensitive,
        atShellPrompt: atShellPrompt(buffer),
        inputRequired: buffer.type === 'normal' && sensitiveLine(buffer, isTerminalInputPrompt),
        buffer: buffer.type
      }
    }
    if (sensitive) return busy()
    if (buffer.type !== 'normal') return this.readAlternate(command, buffer)
    return this.read(command, buffer, this.floor())
  }
}

export function registerTerminalUi(binding: Binding): () => void {
  const observer = new TerminalObserver(binding)
  bindings.get(binding.tabId)?.dispose()
  bindings.set(binding.tabId, observer)
  return () => {
    if (bindings.get(binding.tabId) === observer) bindings.delete(binding.tabId)
    observer.dispose()
  }
}

export function executeTerminalUi(command: AiTerminalUiCommand): AiTerminalUiResult {
  return bindings.get(command.tabId)?.execute(command) ?? expired()
}

/** 只响应用户点击，远程提示不能主动抢走其它输入框的焦点。 */
export function focusTerminalInput(tabId: string, sessionId: string): void {
  bindings.get(tabId)?.focus(sessionId)
}
