import { randomUUID } from 'node:crypto'
import { stripVTControlCharacters } from 'node:util'
import type { TerminalInputStage } from '../../shared/terminal'
import { isTerminalInputPrompt } from '../../shared/terminal-replies'

const MAX_COMMAND_LENGTH = 4096
const MAX_OUTPUT_BYTES = 64 * 1024
const DEFAULT_OUTPUT_BYTES = 32 * 1024
const DEFAULT_TIMEOUT_MS = 15_000
const MAX_TIMEOUT_MS = 120_000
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

type TerminalKeyName = keyof typeof TERMINAL_KEY_SEQUENCES

type TerminalRunState =
  | 'completed'
  | 'interactive'
  | 'running'
  | 'interrupted'
  | 'taken_over'
  | 'closed'
  | 'rejected'

export type TerminalRunnerMode = 'command' | 'input' | 'observe' | 'interrupt'

export interface TerminalCommandOptions {
  signal?: AbortSignal
  onInputStage?: (stage: TerminalInputStage | undefined) => void
  mode?: TerminalRunnerMode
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
  hasNewOutput?: boolean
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
function looksLikeShellPrompt(line: string): boolean {
  const trimmedEnd = line.replace(/[ \t]+$/, '')
  if (!trimmedEnd || trimmedEnd.length > 200) return false
  // 常见 bash/zsh/sh/fish/root/PowerShell/MySQL/Python/网络设备提示符结尾
  return /[$#%>\u276f\u279c\u03bb\u00bb]$/.test(trimmedEnd)
}

/** 工具超时或进入全屏后仍可能有前台程序；一旦返回提示符或退出全屏，旧中断按钮即失效。 */
export function returnedToShell(data: string): boolean {
  // eslint-disable-next-line no-control-regex
  if (/\x1b(?:\[\?(?:\d+;)*(?:1049|1047|47)(?:;\d+)*l|\](?:133|633);A)/.test(data)) return true
  const tail = data.slice(-2048)
  return looksLikeShellPrompt(stripTerminalEscapes(tail.slice(tail.lastIndexOf('\n') + 1)))
}

/** 清理命令原始输出：去 ANSI、去首行命令回显与末行提示符。 */
function cleanCommandOutput(raw: string, command: string): string {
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

  /** 提示可能被拆成多帧，连同之前收到的半行一起丢弃，避免与后续结果拼接。 */
  discardPromptLine(): void {
    if (this.truncated || !this.size) return
    const data = Buffer.concat(this.chunks, this.size)
    this.size = data.lastIndexOf(0x0a) + 1
    this.chunks.length = 0
    if (this.size) this.chunks.push(data.subarray(0, this.size))
  }
}

/**
 * 直接向已连接的原生可见 PTY 发送干净命令并观察输出，不注入任何 rcfile 或 OSC 包装。
 * - 普通命令：检测到提示符回显且输出静默后自动结束
 * - 全屏交互程序（htop/vim/less 等）：检测到进入备用屏幕并短暂停稳后返回 interactive
 * - 人工输入提示：挂起命令计时，用户提交后继续观察同一个 PTY，不重发命令
 * - 长运行命令（tail -f/ping 等）：超时后返回当前已捕获输出与 running 状态
 */
export class VisibleTerminalRunner {
  readonly commandRef = randomUUID()
  private phase: 'running' | 'done' = 'running'
  private sawNewline = false
  private hasNewOutput = false
  private enteredAlternate = false
  private interrupted = false
  private readonly mode: TerminalRunnerMode
  private inputStage?: TerminalInputStage
  private readonly timeoutMs: number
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
    private readonly command: string | null,
    private readonly send: (text: string) => boolean,
    private readonly options: TerminalCommandOptions = {}
  ) {
    const {
      signal,
      mode = command === null ? 'input' : 'command',
      timeoutMs = DEFAULT_TIMEOUT_MS,
      settleMs = DEFAULT_SETTLE_MS,
      interactiveSettleMs = DEFAULT_INTERACTIVE_SETTLE_MS,
      outputLimit = DEFAULT_OUTPUT_BYTES
    } = options
    this.mode = mode
    this.signal = signal
    this.timeoutMs = timeoutMs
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
      (mode === 'command' && !isTerminalCommand(command)) ||
      !validTimeout(timeoutMs) ||
      !Number.isSafeInteger(outputLimit) ||
      outputLimit < 1 ||
      outputLimit > MAX_OUTPUT_BYTES
    ) {
      this.finish('failed', 'rejected', 'INVALID_ARGUMENT')
      return
    }
    this.onAbort = () => this.cancel()
    signal?.addEventListener('abort', this.onAbort, { once: true })
    // 已有提示时只观察当前终端，不能把下一条命令当作用户的回答发送。
    if (mode === 'input') {
      this.waitForInput()
      return
    }
    if (mode === 'observe') {
      // 持续观察已运行中的命令，不发送任何输入；允许直接匹配当前行提示符。
      this.sawNewline = true
      this.startTimeout()
      return
    }
    if (mode === 'interrupt') {
      this.sawNewline = true
      this.interrupted = true
      this.startTimeout()
      try {
        if (!this.send('\x03')) {
          this.finish('failed', 'rejected', 'INPUT_REJECTED')
        }
      } catch {
        this.finish('failed', 'rejected', 'INPUT_ERROR')
      }
      return
    }
    this.startTimeout()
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

  get waitingForInput(): boolean {
    return this.active && this.inputStage === 'waiting'
  }

  private startTimeout(): void {
    clearTimeout(this.timeoutTimer)
    this.timeoutTimer = setTimeout(() => {
      this.finish('ok', this.enteredAlternate ? 'interactive' : 'running')
    }, this.timeoutMs)
  }

  private waitForInput(): void {
    this.clearSettle()
    clearTimeout(this.timeoutTimer)
    this.tailRaw = ''
    this.inputStage = 'waiting'
    this.options.onInputStage?.('waiting')
  }

  /** SSH 输入通路只通知提交事件，不传递用户输入的内容。 */
  submitted(): void {
    if (!this.waitingForInput) return
    this.inputStage = 'submitted'
    this.tailRaw = ''
    this.options.onInputStage?.('submitted')
  }

  interrupt(): boolean {
    if (this.phase !== 'running' || this.interrupted) return false
    try {
      const sent = this.send('\x03')
      this.interrupted = sent
      if (sent && this.inputStage) this.finish('ok', 'interrupted')
      return sent
    } catch {
      this.finish('failed', 'closed', 'INPUT_ERROR')
      return false
    }
  }

  observe(data: string): void {
    if (!data || this.phase !== 'running') return
    if (this.inputStage) {
      // 等待时的回显只显示在终端。提交后的第一个换行前也可能有延迟回显。
      const lineBreak = data.indexOf('\n')
      if (this.inputStage === 'waiting') {
        if (
          lineBreak >= 0 &&
          looksLikeShellPrompt(stripTerminalEscapes(data.slice(data.lastIndexOf('\n') + 1)))
        ) {
          this.finish('failed', 'closed', 'INPUT_EXPIRED')
        }
        return
      }
      if (lineBreak < 0) {
        const line = stripTerminalEscapes(data)
        if (isTerminalInputPrompt(line)) this.waitForInput()
        else if (looksLikeShellPrompt(line)) this.schedulePromptSettle()
        return
      }
      data = data.slice(lineBreak + 1)
      this.sawNewline = true
      this.inputStage = undefined
      this.options.onInputStage?.(undefined)
      this.startTimeout()
      if (!data) return
    }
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
    const strippedChunk = stripTerminalEscapes(data).trim()
    if (strippedChunk) this.hasNewOutput = true
    const strippedTail = stripTerminalEscapes(this.tailRaw)
    if (!this.interrupted && isTerminalInputPrompt(strippedTail)) {
      this.output.discardPromptLine()
      this.waitForInput()
      return
    }
    if (!this.sawNewline) return

    const lastNewline = strippedTail.lastIndexOf('\n')
    const currentLine = lastNewline >= 0 ? strippedTail.slice(lastNewline + 1) : strippedTail
    const oscPrompt = data.includes('\x1b]133;A') || data.includes('\x1b]633;A')
    if (
      oscPrompt ||
      (this.mode === 'interrupt' && returnedToShell(data)) ||
      looksLikeShellPrompt(currentLine)
    ) {
      this.schedulePromptSettle()
    } else {
      this.clearSettle()
    }
  }

  takeOver(): void {
    this.finish('ok', 'taken_over')
  }

  cancel(): void {
    this.finish('cancelled', 'closed', 'CANCELLED')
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
    if (this.inputStage) this.options.onInputStage?.(undefined)
    this.inputStage = undefined
    if (this.timeoutTimer) clearTimeout(this.timeoutTimer)
    this.timeoutTimer = undefined
    this.clearSettle()
    if (this.interactiveMaxTimer) clearTimeout(this.interactiveMaxTimer)
    this.interactiveMaxTimer = undefined
    if (this.onAbort) this.signal?.removeEventListener('abort', this.onAbort)
    const raw = state === 'interactive' ? '' : this.output.value()
    const output = cleanCommandOutput(raw, this.command ?? '')
    this.resolve({
      status,
      state,
      commandRef: this.commandRef,
      output,
      truncated: this.output.truncated,
      hasNewOutput: this.hasNewOutput,
      ...(errorCode ? { errorCode } : {})
    })
  }
}
