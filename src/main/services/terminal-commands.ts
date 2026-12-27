import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { stripVTControlCharacters } from 'node:util'

export type TerminalCommandState = 'starting' | 'ready' | 'queued' | 'running' | 'manual' | 'closed'

interface WaitOptions {
  timeoutMs?: number
  signal?: AbortSignal
}

export interface TerminalCommandOptions extends WaitOptions {
  /** 仅限制本地观察副本。终端仍收到完整的 SSH 输出。 */
  outputLimit?: number
}

export interface TerminalCommandResult {
  status: 'ok' | 'failed' | 'cancelled' | 'unknown'
  commandRef: string
  exitCode?: number
  /** 本机原始输出。向模型分享前须另外过滤、脱敏并核对读取范围。 */
  output: string
  truncated: boolean
  errorCode?:
    | 'INVALID_ARGUMENT'
    | 'TERMINAL_NOT_READY'
    | 'TERMINAL_BUSY'
    | 'INPUT_REJECTED'
    | 'INPUT_ERROR'
    | 'COMMAND_FAILED'
    | 'INTERRUPTED'
    | 'CANCELLED'
    | 'TIMEOUT'
    | 'TAKEN_OVER'
    | 'USER_INPUT_REQUIRED'
    | 'INVALID_BOUNDARY'
    | 'CONNECTION_CLOSED'
}

type Failure = NonNullable<TerminalCommandResult['errorCode']>

const MAX_OUTPUT = 256 * 1024
const MAX_LINE = 4095
const MAX_MARKER_LENGTH = 48

/**
 * 专用可见 PTY 仅启动一次交互 Bash。引导程序只有本机生成的 UUID，不插入业务命令。
 * PS0 在回显完成、执行前发出开始标记。PROMPT_COMMAND 在下个提示前采集上一条退出码。
 * 不修改远端配置，标记也不传给下一级 shell。序号用于关联输出，不能充当授权凭据。
 */
export function bashStartup(id: string): string {
  if (!/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(id))
    throw new Error('无效的终端绑定标识')
  const marker = `\\033]633;M;MeSSH=${id};`
  const prompt = [
    '__messh_rc=$?',
    'if (( BASH_VERSINFO[0] > 4 || (BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] >= 4) )); then',
    '  set +H',
    '  if [[ ! -v __messh_n ]]; then',
    '    export -n PROMPT_COMMAND PS0 PS1 INPUTRC',
    '    __messh_n=1',
    `    builtin printf "${marker}ready\\007"`,
    '  else',
    `    builtin printf "${marker}end;%d;%d\\007" "$__messh_n" "$__messh_rc"`,
    '    ((__messh_n+=1))',
    '  fi',
    `  builtin printf -v PS0 "${marker}start;%d\\007" "$__messh_n"`,
    'else',
    `  builtin printf "${marker}unsupported\\007"`,
    '  unset PROMPT_COMMAND',
    'fi'
  ].join('\n')
  return `exec env INPUTRC=/dev/null 'PS1=\\u@\\h:\\w\\$ ' 'PROMPT_COMMAND=${prompt}' /bin/bash --noprofile --norc -i`
}

/** 保留首部，后半段使用环形缓冲。大量输出不会反复复制或保留原帧。 */
class CommandOutput {
  private readonly data: Buffer
  private readonly middle: number
  private cursor = 0
  truncated = false

  constructor(limit: number) {
    this.data = Buffer.alloc(limit)
    this.middle = Math.floor(limit / 2)
  }

  append(text: string): void {
    const bytes = Buffer.from(text)
    const { data, middle } = this
    const copied = bytes.copy(data, this.cursor)
    this.cursor += copied
    if (copied === bytes.length) return
    this.truncated = true
    const from = Math.max(copied, bytes.length - (data.length - middle))
    this.cursor = middle + bytes.copy(data, middle, from)
  }

  value(): string {
    if (!this.truncated) return this.data.toString('utf8', 0, this.cursor)
    const { data, cursor, middle } = this
    // 截断点落在码点中间时，两边都丢掉残缺的字节。
    const head = new StringDecoder('utf8').write(data.subarray(0, middle))
    const tail = Buffer.concat([data.subarray(cursor), data.subarray(middle, cursor)])
    const gap = '\n…\n'
    let start = Buffer.byteLength(gap)
    if (start >= tail.length) return head
    while (start < tail.length && (tail[start] & 0xc0) === 0x80) start++
    return head + gap + tail.toString('utf8', start)
  }
}

interface PendingCommand {
  ref: string
  output: CommandOutput
  interrupted: boolean
  tail: string
  finish: (result: TerminalCommandResult) => void
}

function validTimeout(timeoutMs: number): boolean {
  return Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 600_000
}

export function isTerminalCommand(command: unknown): command is string {
  return (
    typeof command === 'string' &&
    command.trim().length > 0 &&
    Buffer.byteLength(command) <= MAX_LINE &&
    command.isWellFormed() &&
    !/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(command)
  )
}

/**
 * 每条专用 SSH Channel 独占一个实例。仅旁观已解码的输出，不修改终端帧和 ACK。
 * 调用方负责校验目标、用户授权和终端绑定，人工输入前先调用 takeOver()。
 * send 必须同步整行受理或整行拒绝，false 表示没有任何字节进入输入队列。
 */
export class TerminalCommands {
  private readonly id = randomUUID()
  private readonly prefix = `\x1b]633;M;MeSSH=${this.id};`
  readonly startupCommand = bashStartup(this.id)
  private phase: TerminalCommandState = 'starting'
  private readonly waiting = new Set<(ready: boolean) => void>()
  private seq = 1
  private partial = ''
  private pending?: PendingCommand

  constructor(
    private readonly send: (text: string) => boolean,
    private readonly sensitivePrompt?: (text: string) => boolean
  ) {}

  get state(): TerminalCommandState {
    return this.phase
  }

  get commandRef(): string | undefined {
    return this.pending?.ref
  }

  waitReady({ signal, timeoutMs = 15_000 }: WaitOptions = {}): Promise<boolean> {
    if (signal?.aborted || !validTimeout(timeoutMs)) return Promise.resolve(false)
    if (this.phase !== 'starting') return Promise.resolve(this.phase === 'ready')
    return new Promise((resolve) => {
      const stop = (): void => this.takeOver()
      const timer = setTimeout(stop, timeoutMs)
      signal?.addEventListener('abort', stop, { once: true })
      this.waiting.add((ready) => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', stop)
        resolve(ready)
      })
    })
  }

  run(command: string, options: TerminalCommandOptions = {}): Promise<TerminalCommandResult> {
    const { signal, timeoutMs = 60_000, outputLimit = 16 * 1024 } = options
    const ref = randomUUID()
    const reject = (errorCode: Failure): Promise<TerminalCommandResult> =>
      Promise.resolve({
        status: errorCode === 'CANCELLED' ? 'cancelled' : 'failed',
        commandRef: ref,
        output: '',
        truncated: false,
        errorCode
      })
    if (signal?.aborted) return reject('CANCELLED')
    if (this.pending) return reject('TERMINAL_BUSY')
    if (this.phase !== 'ready') return reject('TERMINAL_NOT_READY')
    if (
      !isTerminalCommand(command) ||
      !validTimeout(timeoutMs) ||
      !Number.isSafeInteger(outputLimit) ||
      outputLimit < 1 ||
      outputLimit > MAX_OUTPUT
    )
      return reject('INVALID_ARGUMENT')

    return new Promise((resolve) => {
      const stop = (): void => this.detach('CANCELLED')
      const timer = setTimeout(() => this.detach('TIMEOUT'), timeoutMs)
      signal?.addEventListener('abort', stop, { once: true })
      this.pending = {
        ref,
        output: new CommandOutput(outputLimit),
        interrupted: false,
        tail: '',
        finish: (result) => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', stop)
          resolve(result)
        }
      }
      this.phase = 'queued'
      try {
        if (!this.send(command + '\r')) this.detach('INPUT_REJECTED')
      } catch {
        this.detach('INPUT_ERROR')
      }
    })
  }

  /** 取消任务不主动向远端发信号。只有另一次明确的中断请求才会发送 Ctrl+C。 */
  interrupt(commandRef: string): boolean {
    const current = this.pending
    if (this.phase !== 'running' || !current || current.ref !== commandRef || current.interrupted)
      return false
    current.interrupted = true
    try {
      return this.send('\x03')
    } catch {
      this.detach('INPUT_ERROR')
      return false
    }
  }

  observe(data: string): void {
    if (!data || this.phase === 'closed' || this.phase === 'manual') return
    const text = this.partial + data
    this.partial = ''
    let offset = 0
    while (offset < text.length) {
      const marker = text.indexOf(this.prefix, offset)
      if (marker === -1) {
        const esc = text.lastIndexOf('\x1b')
        if (esc >= offset && this.prefix.startsWith(text.slice(esc))) this.partial = text.slice(esc)
        this.capture(text.slice(offset, text.length - this.partial.length))
        return
      }
      this.capture(text.slice(offset, marker))
      const start = marker + this.prefix.length
      const end = text.indexOf('\x07', start)
      if (end === -1 && text.length - start <= MAX_MARKER_LENGTH) {
        this.partial = text.slice(marker)
        return
      }
      if (end < 0 || end - start > MAX_MARKER_LENGTH || !this.boundary(text.slice(start, end))) {
        this.detach('INVALID_BOUNDARY')
        return
      }
      offset = end + 1
    }
  }

  private capture(text: string): void {
    const pending = this.pending
    if (this.phase !== 'running' || !pending || !text) return
    // 备用屏幕可能代表全屏程序，密码提示也可能跨帧。均停止自动写入和结果分享。
    const suffix = pending.tail + text
    const tail = suffix.slice(-1024)
    if (
      suffix.includes('\x1b[?1049h') ||
      suffix.includes('\x1b[?1047h') ||
      suffix.includes('\x1b[?47h') ||
      this.sensitivePrompt?.(stripVTControlCharacters(tail))
    ) {
      this.detach('USER_INPUT_REQUIRED')
      return
    }
    pending.tail = tail
    pending.output.append(text)
  }

  private boundary(marker: string): boolean {
    if (marker === 'ready' && this.phase === 'starting') {
      this.phase = 'ready'
      for (const ready of this.waiting) ready(true)
      this.waiting.clear()
      return true
    }
    if (marker === `start;${this.seq}` && this.phase === 'queued') {
      this.phase = 'running'
      return true
    }
    const end = /^end;(\d+);(\d{1,3})$/.exec(marker)
    if (!end || this.phase !== 'running' || end[1] !== String(this.seq)) return false
    const exitCode = Number(end[2])
    if (exitCode > 255) return false
    this.seq++
    this.phase = 'ready'
    const interrupted = this.pending?.interrupted && exitCode === 130
    this.finish(
      interrupted ? 'INTERRUPTED' : exitCode === 0 ? undefined : 'COMMAND_FAILED',
      exitCode
    )
    return true
  }

  private finish(errorCode: Failure | undefined, exitCode?: number): void {
    const command = this.pending
    this.pending = undefined
    if (!command) return
    command.finish({
      status: !errorCode
        ? 'ok'
        : errorCode === 'INTERRUPTED'
          ? 'cancelled'
          : exitCode !== undefined || errorCode === 'INPUT_REJECTED'
            ? 'failed'
            : 'unknown',
      commandRef: command.ref,
      output: errorCode === 'USER_INPUT_REQUIRED' ? '' : command.output.value(),
      truncated: command.output.truncated,
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(errorCode ? { errorCode } : {})
    })
  }

  private detach(reason: Failure): void {
    if (this.phase === 'closed') return
    this.phase = reason === 'CONNECTION_CLOSED' ? 'closed' : 'manual'
    this.partial = ''
    for (const ready of this.waiting) ready(false)
    this.waiting.clear()
    this.finish(reason)
  }

  takeOver(): void {
    this.detach('TAKEN_OVER')
  }

  inputFailed(): void {
    this.detach('INPUT_ERROR')
  }

  dispose(): void {
    this.detach('CONNECTION_CLOSED')
  }
}
