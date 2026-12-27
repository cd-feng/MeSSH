import type { Terminal } from '@xterm/xterm'
import { MAX_TERMINAL_PASTE_BYTES } from '../../../../shared/terminal'
import type { AiTerminalUiCommand, AiTerminalUiResult } from '../../../../shared/ai-terminal'
import { utf8ByteLength } from '../../utils/utf8ByteLength'
import { error, lastLine } from './terminal-observer-buffer'
import { pasteTerminalText } from './terminal-paste'

export interface ClipboardPreview {
  mode: 'copy' | 'paste'
  text: string
  label: string
  lines: number
}
export interface LocalClipboard {
  read: () => Promise<string>
  write: (text: string) => Promise<void>
  confirm: (preview: ClipboardPreview, signal: AbortSignal) => Promise<boolean>
  paste: (text: string) => void
  focused: () => boolean
  generation: () => number
}
type TerminalRequest<A> = Extract<AiTerminalUiCommand, { action: A }>
interface Selection {
  id: string
  range: string
  text: string
  url?: string
}
interface PendingPaste {
  id: string
  runId: string
  text: string
  lines: number
  current: () => boolean
  timer: ReturnType<typeof setTimeout>
}

const invalid = (): AiTerminalUiResult => error('INVALID_ARGUMENT', '操作范围无效')
const expired = (): AiTerminalUiResult => error('BINDING_EXPIRED', '目标已失效，请重新确认')
const missing = (): AiTerminalUiResult => error('NO_SELECTION', '请重新选中文字')
const cancelled = (): AiTerminalUiResult => error('CANCELLED', '本机操作已取消')

function webLink(text: string): string | undefined {
  const value = text.trim()
  if (
    value.length > 2048 ||
    !/^https?:\/\//i.test(value) ||
    /[\s\p{Cc}\p{Bidi_Control}\\]/u.test(value)
  )
    return
  const parsed = URL.parse(value)
  return parsed && !parsed.username && !parsed.password ? parsed.href : undefined
}

/** 以下对象只存在于当前标签、当前连接的渲染器内存，普通工具回执只携带临时引用。 */
export class TerminalLocal {
  private selection?: Selection
  private readonly changes
  private approval?: { runId: string; controller: AbortController }
  private paste?: PendingPaste
  private disposed = false
  constructor(
    private readonly terminal: Terminal,
    private readonly clipboard?: LocalClipboard
  ) {
    this.changes = terminal.onSelectionChange(() => {
      this.selection = undefined
    })
  }

  dispose(): void {
    this.disposed = true
    this.cancel()
    this.selection = undefined
    this.changes.dispose()
  }

  cancel(runId?: string): void {
    if (this.approval && (!runId || this.approval.runId === runId)) {
      this.approval.controller.abort()
      this.approval = undefined
    }
    if (this.paste && (!runId || this.paste.runId === runId)) {
      clearTimeout(this.paste.timer)
      this.paste = undefined
    }
  }

  private snapshot(floor: number): Selection | undefined {
    const position = this.terminal.getSelectionPosition()
    if (!position || position.start.y < floor) return
    if ((position.end.y - position.start.y + 1) * this.terminal.cols > MAX_TERMINAL_PASTE_BYTES)
      return
    const text = this.terminal.getSelection()
    if (!text || utf8ByteLength(text) > MAX_TERMINAL_PASTE_BYTES) return
    const range = JSON.stringify(position)
    if (this.selection?.range !== range || this.selection.text !== text)
      this.selection = { id: crypto.randomUUID(), range, text, url: webLink(text) }
    return this.selection
  }

  metadata(floor: number): Pick<AiTerminalUiResult, 'selectionId' | 'hasLink'> {
    const selected = this.snapshot(floor)
    return selected ? { selectionId: selected.id, hasLink: !!selected.url } : {}
  }

  link(floor: number, selectionId: string): AiTerminalUiResult {
    const selected = this.snapshot(floor)
    return selected?.id === selectionId && selected.url
      ? { ok: true, url: selected.url }
      : missing()
  }

  select({ mode, range }: TerminalRequest<'select'>, floor: number): AiTerminalUiResult {
    const { terminal } = this
    const buffer = terminal.buffer.active
    if ((mode === 'range') !== !!range) return invalid()
    if (mode === 'clear') {
      terminal.clearSelection()
      return { ok: true, hasSelection: false }
    }
    if (mode === 'range' || mode === 'all') {
      const end = lastLine(buffer)
      const first = range ? floor + range.start - 1 : floor
      const last = range ? floor + range.end - 1 : end
      if (
        !Number.isSafeInteger(first) ||
        !Number.isSafeInteger(last) ||
        first < floor ||
        first > last ||
        last > end
      )
        return invalid()
      terminal.selectLines(first, last)
    } else if (mode !== 'current') return invalid()
    if (!terminal.hasSelection()) return missing()
    const meta = this.metadata(floor)
    if (!meta.selectionId) return error('SELECTION_TOO_LARGE', '请缩小选区或重新选择本次连接的内容')
    return { ok: true, active: true, buffer: 'normal', hasSelection: true, ...meta }
  }

  scroll({ to, value }: TerminalRequest<'scroll'>, floor: number): AiTerminalUiResult {
    const { terminal } = this
    const buffer = terminal.buffer.active
    if ((to === 'line' || to === 'relative') !== (value !== undefined)) return invalid()
    if (value !== undefined && (!Number.isSafeInteger(value) || Math.abs(value) > 1_000_000))
      return invalid()
    let line: number
    if (to === 'bottom') line = buffer.baseY
    else if (to === 'top') line = floor
    else if (to === 'relative') line = buffer.viewportY + Number(value)
    else if (to === 'line' && Number(value) >= 1 && floor + Number(value) - 1 <= lastLine(buffer))
      line = floor + Number(value) - 1
    else return invalid()
    // 交互滚轮仍保留原来的平滑动画。工具定位时需立即更新视窗，避免向下一步返回动画起点。
    const duration = terminal.options.smoothScrollDuration
    try {
      if (duration) terminal.options.smoothScrollDuration = 0
      terminal.scrollToLine(Math.min(buffer.baseY, Math.max(floor, line)))
    } finally {
      if (duration) terminal.options.smoothScrollDuration = duration
    }
    return { ok: true, viewportLine: Math.max(1, buffer.viewportY - floor + 1) }
  }

  async preview(
    command: TerminalRequest<'copy' | 'prepare_paste'>,
    floor: number,
    eligible: () => boolean
  ): Promise<AiTerminalUiResult> {
    const clip = this.clipboard
    const { runId, selectionId } = command
    if (!runId || !clip || this.approval) return expired()
    const generation = clip.generation()
    const controller = new AbortController()
    const current = (): boolean =>
      !this.disposed &&
      !controller.signal.aborted &&
      clip.focused() &&
      generation === clip.generation() &&
      eligible() &&
      (!selectionId || this.snapshot(floor)?.id === selectionId)
    if (!current()) return selectionId ? missing() : expired()
    this.cancel()
    this.approval = { runId, controller }
    const timer = setTimeout(() => controller.abort(), 120_000)
    try {
      const copying = command.action === 'copy'
      if (copying && !selectionId) return missing()
      const text = selectionId ? this.selection?.text : await clip.read()
      if (!current()) return expired()
      if (!text) return error('EMPTY', '没有可用的纯文本')
      if (text.length > MAX_TERMINAL_PASTE_BYTES || utf8ByteLength(text) > MAX_TERMINAL_PASTE_BYTES)
        return error('TOO_LARGE', '内容超过 1 MiB')
      if (!copying && /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(text.replace(/[\r\n\t]/g, '')))
        return invalid()
      const lines = (text.match(/\r\n|[\r\n]/g)?.length ?? 0) + 1
      if (
        !(await clip.confirm(
          { mode: copying ? 'copy' : 'paste', label: command.label, text, lines },
          controller.signal
        ))
      )
        return cancelled()
      if (!current()) return expired()
      if (copying) {
        await clip.write(text)
        return { ok: true }
      }
      // 用户确认后，主进程还要核对 SSH 连接和输入状态。只允许按原字节和引用提交一次。
      const id = crypto.randomUUID()
      this.paste = {
        id,
        runId,
        text,
        lines,
        current,
        timer: setTimeout(() => this.cancel(runId), 5000)
      }
      return { ok: true, pasteId: id }
    } catch {
      return error('CLIPBOARD_FAILED', '本机剪贴板不可用')
    } finally {
      clearTimeout(timer)
      if (this.approval?.controller === controller) this.approval = undefined
    }
  }

  async commit(command: TerminalRequest<'paste'>): Promise<AiTerminalUiResult> {
    const paste = this.paste
    const clip = this.clipboard
    if (!paste || !clip || paste.id !== command.pasteId || paste.runId !== command.runId)
      return expired()
    paste.id = ''
    try {
      const result = await pasteTerminalText({
        read: async () => paste.text,
        isCurrent: () => this.paste === paste && paste.current(),
        // preview 已显示完整文本、行数和风险，禁止提交与用户实际核对的行数不同的内容。
        confirm: async (lines) => lines === paste.lines,
        paste: clip.paste
      })
      return result === 'sent' ? { ok: true } : expired()
    } finally {
      if (this.paste === paste) this.cancel(paste.runId)
    }
  }
}
