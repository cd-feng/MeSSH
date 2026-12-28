import type { IBuffer, IMarker, Terminal } from '@xterm/xterm'
import type { AiTerminalUiCommand, AiTerminalUiResult } from '../../../../shared/ai-terminal'
import { isTerminalInputPrompt } from '../../../../shared/terminal-replies'
import { TerminalLocal, type LocalClipboard } from './terminal-local'
import {
  MAX_BYTES,
  atShellPrompt,
  clipText,
  error,
  excerpt,
  lastLine,
  searchBuffer,
  sensitiveLine,
  type SearchLocation
} from './terminal-observer-buffer'

type ReadCommand = Extract<AiTerminalUiCommand, { action: 'read' }>
type SearchCommand = Extract<AiTerminalUiCommand, { action: 'search' }>
type WaitCommand = Extract<AiTerminalUiCommand, { action: 'wait' }>

interface Binding {
  tabId: string
  sessionId: string
  terminal: Terminal
  reconnect: boolean
  clipboard?: LocalClipboard
  retryGpu?: () => boolean
  /** 由当前 store 和 terminal 引用实时确认归属。 */
  current: () =>
    | { active: boolean; gpu: string; network: AiTerminalUiResult['network'] }
    | undefined
  reveal: (
    query: string,
    direction: SearchCommand['direction'],
    match: SearchLocation | undefined,
    index: number,
    count: number,
    useAddon: boolean
  ) => void
}

interface Cursor {
  marker: IMarker
  prefix: string
  cols: number
}

const bindings = new Map<string, TerminalObserver>()
const retries = new Map<string, { sessionId: string; retry: () => boolean }>()

/** 初始化失败时 TerminalView 已卸载，只能由仍挂载的错误边界发起重试。 */
export function registerRendererRetry(
  tabId: string,
  sessionId: string,
  retry: () => boolean
): () => void {
  const entry = { sessionId, retry }
  retries.set(tabId, entry)
  return () => {
    if (retries.get(tabId) === entry) retries.delete(tabId)
  }
}
const expired = (): AiTerminalUiResult => error('BINDING_EXPIRED', '目标终端已断开、关闭或重新连接')
const invalid = (): AiTerminalUiResult => error('INVALID_ARGUMENT', '读取范围或检索参数无效')
const stale = (): AiTerminalUiResult =>
  error('CURSOR_EXPIRED', '读取位置已失效，请重新读取当前屏幕')
const cancelled = (): AiTerminalUiResult => error('CANCELLED', '已停止等待终端输出')
const busy = (): AiTerminalUiResult =>
  error('TERMINAL_BUSY', '终端正在进行敏感输入或全屏交互，请手动接管')
const limited = (value: number, max: number): boolean =>
  Number.isSafeInteger(value) && value > 0 && value <= max

/** 普通收发不复制数据，不参与 ACK。只在工具请求时读取已解析的 xterm 缓冲区。 */
class TerminalObserver {
  private readonly local: TerminalLocal
  private cleared = false
  private boundary?: IMarker
  private readonly cursors = new Map<string, Cursor>()
  private readonly waiting = new Map<string, (result: AiTerminalUiResult) => void>()
  private searchState?: { query: string; index: number }
  private disposed = false

  constructor(private readonly binding: Binding) {
    this.local = new TerminalLocal(binding.terminal, binding.clipboard)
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
    this.local.dispose()
    for (const finish of this.waiting.values()) finish(expired())
    this.boundary?.dispose()
    for (const cursor of this.cursors.values()) cursor.marker.dispose()
    this.cursors.clear()
  }

  cancel(id: string): void {
    this.local.cancel(id)
    this.waiting.get(id)?.(cancelled())
  }

  focus(sessionId: string): void {
    if (!this.disposed && this.binding.sessionId === sessionId && this.binding.current()?.active)
      this.binding.terminal.focus()
  }

  private floor(): number | undefined {
    if (!this.binding.reconnect || this.cleared) return 0
    if (!this.boundary || this.boundary.isDisposed) return
    return this.boundary.line + 1
  }

  private capture(buffer: IBuffer, line = buffer.baseY + buffer.cursorY, prefix?: string): Cursor {
    const terminal = this.binding.terminal
    return {
      marker: terminal.registerMarker(line - buffer.baseY - buffer.cursorY),
      prefix: prefix ?? buffer.getLine(line)?.translateToString(true) ?? '',
      cols: terminal.cols
    }
  }

  private remember(buffer: IBuffer, resume?: { line: number; prefix: string }): string {
    // 只为实际读取创建标记，最多保留八个，旧游标不能跨标签或跨连接使用。
    if (this.cursors.size >= 8) {
      const [old, cursor] = this.cursors.entries().next().value!
      cursor.marker.dispose()
      this.cursors.delete(old)
    }
    const id = crypto.randomUUID()
    this.cursors.set(id, this.capture(buffer, resume?.line, resume?.prefix))
    return id
  }

  private incremental(
    buffer: IBuffer,
    floor: number,
    cursor: Cursor | undefined,
    bytes: number,
    issueCursor = true
  ): AiTerminalUiResult {
    if (
      !cursor ||
      cursor.marker.isDisposed ||
      cursor.cols !== this.binding.terminal.cols ||
      cursor.marker.line < floor
    )
      return stale()
    const end = lastLine(buffer)
    if (cursor.marker.line > end) return stale()
    const result = excerpt(buffer, cursor.marker.line, end, bytes, false, cursor.prefix)
    return {
      ok: true,
      text: result.text,
      truncated: result.truncated,
      source: 'since',
      buffer: buffer.type,
      start: result.first - floor + 1,
      end: result.last - floor + 1,
      ...(issueCursor && result.text ? { cursor: this.remember(buffer, result.resume) } : {})
    }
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
      buffer: 'alternate',
      start: 1,
      end: Math.max(1, result.last - first + 1)
    }
  }

  private read(input: ReadCommand, buffer: IBuffer, floor: number | undefined): AiTerminalUiResult {
    const terminal = this.binding.terminal
    const bytes = input.maxBytes ?? MAX_BYTES
    const lines = input.lines ?? 80
    if (!limited(bytes, MAX_BYTES) || !limited(lines, 1000)) return invalid()
    if (input.source === 'selection') {
      // 旧选区在重连时已清除。只有用户主动划定的文本可在缺失缓冲区边界时读取。
      const selection = terminal.getSelectionPosition()
      if (!selection) return error('NO_SELECTION', '请先在目标终端中选中文字')
      if (floor !== undefined && selection.start.y < floor)
        return error('NO_SELECTION', '选区包含当前连接之前的记录，请重新选择')
      if ((selection.end.y - selection.start.y + 1) * terminal.cols > 256 * 1024)
        return error('SELECTION_TOO_LARGE', '选区较大，请缩小范围后重试')
      const value = terminal.getSelection()
      const text = clipText(value, bytes)
      return {
        ok: true,
        text,
        truncated: text.length < value.length,
        source: input.source,
        buffer: buffer.type,
        ...(floor === undefined ? {} : { cursor: this.remember(buffer) })
      }
    }
    if (floor === undefined) return stale()
    if (input.source === 'since') {
      if (!input.cursor) return invalid()
      const result = this.incremental(buffer, floor, this.cursors.get(input.cursor), bytes)
      if (result.ok && !result.cursor) result.cursor = input.cursor
      return result
    }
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
    } else if (input.source === 'range') {
      const range = input.range
      if (
        !range ||
        !limited(range.start, buffer.length) ||
        !limited(range.end, buffer.length) ||
        range.end < range.start ||
        range.end - range.start >= 1000
      )
        return invalid()
      first = floor + range.start - 1
      last = Math.min(last, floor + range.end - 1)
    } else return invalid()
    if (first < floor || first > last) return error('NO_DATA', '此范围没有当前连接的内容')
    const result = excerpt(buffer, first, last, bytes, input.source === 'tail')
    return {
      ok: true,
      text: result.text,
      truncated: incomplete || result.truncated,
      source: input.source,
      buffer: buffer.type,
      start: result.first - floor + 1,
      end: result.last - floor + 1,
      cursor: this.remember(buffer, result.resume)
    }
  }

  private search(
    input: SearchCommand,
    buffer: IBuffer,
    floor: number,
    active: boolean
  ): AiTerminalUiResult {
    const direction = input.direction ?? 'first'
    if (direction === 'close') {
      this.searchState = undefined
      this.binding.reveal('', direction, undefined, -1, 0, false)
      return { ok: true, count: 0, index: -1, matches: [] }
    }
    const query = input.query ?? this.searchState?.query
    const limit = input.limit ?? 10
    if (!query || query.length > 256 || !limited(limit, 50)) return invalid()
    if (input.reveal && !active) return error('INACTIVE_TAB', '请先激活目标终端以定位匹配项')
    const { matches, truncated } = searchBuffer(buffer, floor, query)
    const count = matches.length
    const previous = this.searchState?.query === query ? this.searchState.index : -1
    let index = 0
    if (!count) index = -1
    else if (direction === 'next') index = (previous + 1) % count
    else if (direction === 'previous') index = ((previous < 0 ? 0 : previous) + count - 1) % count
    this.searchState = { query, index }
    const resultOffset = Math.max(0, index - limit + 1)
    if (input.reveal)
      this.binding.reveal(
        query,
        direction,
        matches[index],
        index,
        count,
        !truncated && !this.binding.reconnect
      )
    return {
      ok: true,
      count,
      index,
      matched: count > 0,
      buffer: buffer.type,
      truncated: truncated || count > limit,
      matches: matches
        .slice(resultOffset, resultOffset + limit)
        .map((hit) => ({ line: hit.line - floor + 1, column: hit.column + 1 }))
    }
  }

  private wait(input: WaitCommand, buffer: IBuffer, floor: number): Promise<AiTerminalUiResult> {
    const { terminal } = this.binding
    const id = input.runId ?? crypto.randomUUID()
    const start = input.cursor ? this.cursors.get(input.cursor) : this.capture(buffer)
    if (!start) return Promise.resolve(stale())
    this.cancel(id)
    return new Promise((resolve) => {
      let scheduled: ReturnType<typeof setTimeout> | undefined
      const timeout = setTimeout(
        () => finish(error('TIMEOUT', '等待终端输出超时')),
        input.timeoutMs
      )
      const finish = (result: AiTerminalUiResult): void => {
        if (!this.waiting.delete(id)) return
        clearTimeout(timeout)
        clearTimeout(scheduled)
        changes.dispose()
        switchBuffer.dispose()
        if (!input.cursor) start.marker.dispose()
        resolve(result)
      }
      const check = (): void => {
        scheduled = undefined
        if (this.disposed || !this.binding.current()) return finish(expired())
        const live = terminal.buffer.active
        if (live.type !== 'normal' || sensitiveLine(live)) return finish(busy())
        const boundary = this.floor()
        if (boundary === undefined) return finish(stale())
        const result = this.incremental(live, boundary, start, MAX_BYTES, false)
        if (!result.ok) return finish(result)
        if (!result.text) return
        if (input.until === 'new_output' || result.text.includes(input.text!))
          // 等待只报告是否命中，原文必须另走读取和本机二次确认。
          finish({ ok: true, matched: true, cursor: this.remember(live) })
        else if (result.truncated)
          finish(error('OUTPUT_LIMIT', '等待范围已超过读取上限，请重新定位'))
      }
      const changes = terminal.onWriteParsed(() => {
        // 合并连续日志，不在 xterm 解析回调中同步扫描内容。
        scheduled ??= setTimeout(check, 32)
      })
      const switchBuffer = terminal.buffer.onBufferChange(() => finish(busy()))
      this.waiting.set(id, finish)
      if (input.cursor || start.marker.line < floor) check()
    })
  }

  async execute(command: AiTerminalUiCommand): Promise<AiTerminalUiResult> {
    if (this.disposed || this.binding.sessionId !== command.sessionId) return expired()
    const state = this.binding.current()
    if (!state) return expired()
    const terminal = this.binding.terminal
    const buffer = terminal.buffer.active
    const sensitive = sensitiveLine(buffer)
    const floor = this.floor()
    if (command.action === 'status') {
      const hasSelection = terminal.hasSelection()
      return {
        ok: true,
        ...state,
        status: 'connected',
        sensitive,
        atShellPrompt: atShellPrompt(buffer),
        inputRequired: buffer.type === 'normal' && sensitiveLine(buffer, isTerminalInputPrompt),
        buffer: buffer.type,
        cols: terminal.cols,
        rows: terminal.rows,
        hasSelection,
        ...(hasSelection &&
        state.active &&
        !sensitive &&
        buffer.type === 'normal' &&
        floor !== undefined
          ? this.local.metadata(floor)
          : {})
      }
    }
    if (sensitive) return busy()
    if (command.action === 'read') {
      if (buffer.type !== 'normal') {
        if (command.source !== 'screen' && command.source !== 'tail') return busy()
        return this.readAlternate(command, buffer)
      }
      return this.read(command, buffer, floor)
    }
    if (buffer.type !== 'normal') return busy()
    if (floor === undefined) return stale()
    if (command.action === 'search') return this.search(command, buffer, floor, state.active)
    if (
      command.action === 'wait' &&
      limited(command.timeoutMs, 60_000) &&
      (command.until === 'new_output' ||
        (command.until === 'text' && command.text && command.text.length <= 256))
    ) {
      return this.wait(command, buffer, floor)
    }
    if (!state.active) return error('INACTIVE_TAB', '请先激活目标终端')
    switch (command.action) {
      case 'scroll':
        return this.local.scroll(command, floor)
      case 'select':
        return this.local.select(command, floor)
      case 'link':
        return this.local.link(floor, command.selectionId)
      case 'copy':
      case 'prepare_paste':
        return this.local.preview(command, floor, () => {
          const live = terminal.buffer.active
          return (
            !!this.binding.current()?.active &&
            live.type === 'normal' &&
            !sensitiveLine(live) &&
            this.floor() === floor
          )
        })
      case 'paste':
        return this.local.commit(command)
      case 'clear':
        if (buffer.baseY + buffer.cursorY < floor) return stale()
        this.local.cancel()
        for (const finish of this.waiting.values()) finish(stale())
        for (const cursor of this.cursors.values()) cursor.marker.dispose()
        this.cursors.clear()
        this.searchState = undefined
        this.binding.reveal('', 'close', undefined, -1, 0, false)
        terminal.clearSelection()
        terminal.clear()
        this.boundary?.dispose()
        this.cleared = true
        return { ok: true }
      case 'retry':
        return command.component === 'gpu' &&
          ['unknown', 'compatibility'].includes(state.gpu) &&
          this.binding.retryGpu?.()
          ? { ok: true }
          : error('NOT_APPLICABLE', '当前无需重试')
    }
    return invalid()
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

export async function executeTerminalUi(command: AiTerminalUiCommand): Promise<AiTerminalUiResult> {
  if (command.action === 'retry' && command.component === 'renderer') {
    const entry = retries.get(command.tabId)
    return entry?.sessionId === command.sessionId && entry.retry()
      ? { ok: true }
      : error('NOT_APPLICABLE', '当前无需重试')
  }
  return bindings.get(command.tabId)?.execute(command) ?? expired()
}

export function cancelTerminalUi(runId: string): void {
  for (const observer of bindings.values()) observer.cancel(runId)
}

/** 只响应用户点击，远程提示不能主动抢走其它输入框的焦点。 */
export function focusTerminalInput(tabId: string, sessionId: string): void {
  bindings.get(tabId)?.focus(sessionId)
}
