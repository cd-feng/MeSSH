import { randomUUID } from 'node:crypto'
import { stripVTControlCharacters } from 'node:util'

const MAX_COMMAND_LENGTH = 4096
const MAX_OUTPUT_BYTES = 64 * 1024
const DEFAULT_OUTPUT_BYTES = 32 * 1024
const DEFAULT_TIMEOUT_MS = 15_000
const MAX_TIMEOUT_MS = 60_000
const DEFAULT_SETTLE_MS = 350
const DEFAULT_INTERACTIVE_SETTLE_MS = 450
const MAX_INTERACTIVE_WAIT_MS = 1200
// eslint-disable-next-line no-control-regex
const OSC_SEQUENCE_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
// eslint-disable-next-line no-control-regex
const ALTERNATE_SCREEN_RE = /\x1b\[\?(?:\d+;)*(?:1049|1047|47)(?:;\d+)*h/

function stripTerminalEscapes(text: string): string {
  return stripVTControlCharacters(text.replace(OSC_SEQUENCE_RE, ''))
}

export const TERMINAL_KEY_SEQUENCES = {
  Enter: '\r',
  Escape: '\x1b',
  Tab: '\t',
  Space: ' ',
  Backspace: '\x7f',
  'Ctrl+C': '\x03',
  'Ctrl+D': '\x04',
  'Ctrl+Z': '\x1a',
  'Ctrl+L': '\x0c',
  'Ctrl+R': '\x12',
  'Ctrl+U': '\x15',
  ArrowUp: '\x1b[A',
  ArrowDown: '\x1b[B',
  ArrowRight: '\x1b[C',
  ArrowLeft: '\x1b[D',
  PageUp: '\x1b[5~',
  PageDown: '\x1b[6~',
  q: 'q'
} as const

export type TerminalKeyName = keyof typeof TERMINAL_KEY_SEQUENCES

export type TerminalRunState =
  | 'completed'
  | 'interactive'
  | 'waiting_input'
  | 'running'
  | 'interrupted'
  | 'taken_over'
  | 'closed'
  | 'rejected'

export interface TerminalCommandOptions {
  signal?: AbortSignal
  timeoutMs?: number
  settleMs?: number
  interactiveSettleMs?: number
  outputLimit?: number
}

export interface TerminalCommandResult {
  status: 'ok' | 'cancelled' | 'failed'
  state: TerminalRunState
  commandRef: string
  output: string
  truncated: boolean
  errorCode?: string
}

/** 校验待发送的单行终端命令或文本，拒绝换行与非法控制字符。 */
export function isTerminalCommand(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_COMMAND_LENGTH &&
    !/[\r\n]/.test(value) &&
    !/(?!\t)[\p{Cc}\p{Bidi_Control}]/u.test(value)
  )
}

export function resolveTerminalKey(key: string, repeat = 1): string | undefined {
  if (!Object.hasOwn(TERMINAL_KEY_SEQUENCES, key)) return undefined
  if (!Number.isSafeInteger(repeat) || repeat < 1 || repeat > 10) return undefined
  const seq = TERMINAL_KEY_SEQUENCES[key as TerminalKeyName]
  return seq.repeat(repeat)
}

/** 判断最后一行未换行内容是否像交互式 Shell/REPL 提示符。 */
export function looksLikeShellPrompt(line: string): boolean {
  const trimmedEnd = line.replace(/[ \t]+$/, '')
  if (!trimmedEnd || trimmedEnd.length > 200) return false
  // 常见 bash/zsh/sh/fish/root/PowerShell/MySQL/Python/网络设备提示符结尾
  return /[$#%>\u276f\u279c\u03bb\u00bb]$/.test(trimmedEnd)
}

/** 清理命令原始输出：去 ANSI、去首行命令回显与末行提示符。 */
export function cleanCommandOutput(raw: string, command: string): string {
  if (!raw) return ''
  const stripped = stripTerminalEscapes(raw).replace(/\r\n/g, '\n')
  const lines = stripped.split('\n').map((line) => {
    // 处理仅使用 \r 覆盖同一行的进度输出
    if (!line.includes('\r')) return line
    const parts = line.split('\r')
    for (let i = parts.length - 1; i >= 0; i--) {
      if (parts[i]) return parts[i]
    }
    return ''
  })
  const trimmedCmd = command.trim()
  if (lines.length > 0) {
    const first = lines[0].trim()
    if (first === trimmedCmd || (trimmedCmd.length > 0 && first.endsWith(trimmedCmd))) {
      lines.shift()
    }
  }
  if (lines.length > 0 && looksLikeShellPrompt(lines[lines.length - 1])) {
    lines.pop()
  }
  while (lines.length > 0 && !lines[0].trim()) lines.shift()
  while (lines.length > 0 && !lines[lines.length - 1].trim()) lines.pop()
  return lines.join('\n')
}

function validTimeout(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1 && value <= MAX_TIMEOUT_MS
}

class BoundedBuffer {
  private readonly chunks: Buffer[] = []
  private size = 0
  truncated = false

  constructor(private readonly limit: number) {}

  append(text: string): void {
    const chunk = Buffer.from(text)
    if (this.size + chunk.length <= this.limit) {
      this.chunks.push(chunk)
      this.size += chunk.length
      return
    }
    this.truncated = true
    const remaining = this.limit - this.size
    if (remaining <= 0) return
    let end = remaining
    while (end > 0 && (chunk[end] & 0xc0) === 0x80) end--
    if (end > 0) {
      this.chunks.push(chunk.subarray(0, end))
      this.size += end
    }
  }

  value(): string {
    return Buffer.concat(this.chunks, this.size).toString('utf8')
  }
}

/**
 * 直接向已连接的原生可见 PTY 发送干净命令并观察输出，不注入任何 rcfile 或 OSC 包装。
 * - 普通命令：检测到提示符回显且输出静默后自动结束
 * - 全屏交互程序（htop/vim/less 等）：检测到进入备用屏幕并短暂停稳后返回 interactive
 * - 密码/敏感提示：立即返回 waiting_input 交由用户手动输入
 * - 长运行命令（tail -f/ping 等）：超时后返回当前已捕获输出与 running 状态
 */
export class VisibleTerminalRunner {
  readonly commandRef = randomUUID()
  private phase: 'running' | 'done' = 'running'
  private sawNewline = false
  private enteredAlternate = false
  private interrupted = false
  private tailRaw = ''
  private readonly output: BoundedBuffer
  private readonly settleMs: number
  private readonly interactiveSettleMs: number
  private timeoutTimer?: NodeJS.Timeout
  private settleTimer?: NodeJS.Timeout
  private interactiveMaxTimer?: NodeJS.Timeout
  private onAbort?: () => void
  private readonly signal?: AbortSignal
  private resolve!: (result: TerminalCommandResult) => void
  readonly done: Promise<TerminalCommandResult>

  constructor(
    private readonly command: string,
    private readonly send: (text: string) => boolean,
    options: TerminalCommandOptions = {},
    private readonly sensitivePrompt?: (text: string) => boolean
  ) {
    const {
      signal,
      timeoutMs = DEFAULT_TIMEOUT_MS,
      settleMs = DEFAULT_SETTLE_MS,
      interactiveSettleMs = DEFAULT_INTERACTIVE_SETTLE_MS,
      outputLimit = DEFAULT_OUTPUT_BYTES
    } = options
    this.signal = signal
    this.settleMs = settleMs
    this.interactiveSettleMs = interactiveSettleMs
    this.output = new BoundedBuffer(
      Number.isSafeInteger(outputLimit) && outputLimit >= 1 && outputLimit <= MAX_OUTPUT_BYTES
        ? outputLimit
        : DEFAULT_OUTPUT_BYTES
    )
    this.done = new Promise<TerminalCommandResult>((resolve) => {
      this.resolve = resolve
    })
    if (signal?.aborted) {
      this.finish('cancelled', 'closed', 'CANCELLED')
      return
    }
    if (
      !isTerminalCommand(command) ||
      !validTimeout(timeoutMs) ||
      !Number.isSafeInteger(outputLimit) ||
      outputLimit < 1 ||
      outputLimit > MAX_OUTPUT_BYTES
    ) {
      this.finish('failed', 'rejected', 'INVALID_ARGUMENT')
      return
    }
    this.onAbort = () => this.finish('cancelled', 'closed', 'CANCELLED')
    this.timeoutTimer = setTimeout(() => {
      this.finish('ok', this.enteredAlternate ? 'interactive' : 'running')
    }, timeoutMs)
    signal?.addEventListener('abort', this.onAbort, { once: true })
    try {
      if (!this.send(command + '\r')) {
        this.finish('failed', 'rejected', 'INPUT_REJECTED')
      }
    } catch {
      this.finish('failed', 'rejected', 'INPUT_ERROR')
    }
  }

  get active(): boolean {
    return this.phase === 'running'
  }

  interrupt(): boolean {
    if (this.phase !== 'running' || this.interrupted) return false
    this.interrupted = true
    try {
      return this.send('\x03')
    } catch {
      this.finish('failed', 'closed', 'INPUT_ERROR')
      return false
    }
  }

  observe(data: string): void {
    if (!data || this.phase !== 'running') return
    const combined = this.tailRaw + data
    this.tailRaw = combined.slice(-2048)

    if (data.includes('\n')) this.sawNewline = true

    if (!this.enteredAlternate && ALTERNATE_SCREEN_RE.test(combined)) {
      this.enteredAlternate = true
      this.clearSettle()
      this.interactiveMaxTimer = setTimeout(() => {
        this.finish('ok', 'interactive')
      }, MAX_INTERACTIVE_WAIT_MS)
      this.scheduleInteractiveSettle()
      return
    }

    if (this.enteredAlternate) {
      this.scheduleInteractiveSettle()
      return
    }

    this.output.append(data)

    if (!this.sawNewline) return

    const strippedTail = stripTerminalEscapes(this.tailRaw)
    if (this.sensitivePrompt?.(strippedTail)) {
      this.finish('ok', 'waiting_input')
      return
    }

    const lastNewline = strippedTail.lastIndexOf('\n')
    const currentLine = lastNewline >= 0 ? strippedTail.slice(lastNewline + 1) : strippedTail
    const oscPrompt = data.includes('\x1b]133;A') || data.includes('\x1b]633;A')
    if (oscPrompt || looksLikeShellPrompt(currentLine)) {
      this.schedulePromptSettle()
    } else {
      this.clearSettle()
    }
  }

  takeOver(): void {
    this.finish('ok', 'taken_over')
  }

  inputFailed(): void {
    this.finish('failed', 'closed', 'INPUT_ERROR')
  }

  dispose(): void {
    this.finish('failed', 'closed', 'CONNECTION_CLOSED')
  }

  private schedulePromptSettle(): void {
    this.clearSettle()
    this.settleTimer = setTimeout(() => {
      this.finish('ok', this.interrupted ? 'interrupted' : 'completed')
    }, this.settleMs)
  }

  private scheduleInteractiveSettle(): void {
    this.clearSettle()
    this.settleTimer = setTimeout(() => {
      this.finish('ok', 'interactive')
    }, this.interactiveSettleMs)
  }

  private clearSettle(): void {
    if (this.settleTimer) clearTimeout(this.settleTimer)
    this.settleTimer = undefined
  }

  private finish(
    status: TerminalCommandResult['status'],
    state: TerminalRunState,
    errorCode?: string
  ): void {
    if (this.phase === 'done') return
    this.phase = 'done'
    if (this.timeoutTimer) clearTimeout(this.timeoutTimer)
    this.timeoutTimer = undefined
    this.clearSettle()
    if (this.interactiveMaxTimer) clearTimeout(this.interactiveMaxTimer)
    this.interactiveMaxTimer = undefined
    if (this.onAbort) this.signal?.removeEventListener('abort', this.onAbort)
    const raw = state === 'interactive' ? '' : this.output.value()
    const output = cleanCommandOutput(raw, this.command)
    this.resolve({
      status,
      state,
      commandRef: this.commandRef,
      output,
      truncated: this.output.truncated,
      ...(errorCode ? { errorCode } : {})
    })
  }
}
