/** 默认在完全控制模式下仍需用户确认的命令列表。 */
export const DEFAULT_AI_CONFIRM_COMMANDS = [
  'rm',
  'sudo',
  'mkdir',
  'rmdir',
  'dd',
  'mkfs',
  'reboot',
  'shutdown'
] as const

export const MAX_CONFIRM_COMMANDS = 100

/** 只读权限从已实现参数校验的命令中选择，不能把任意本地程序声明成只读。 */
export const READ_ONLY_COMMANDS = {
  cd: '切换当前终端目录',
  pwd: '显示工作目录',
  ls: '列出文件和目录',
  cat: '读取文件内容',
  head: '查看文件开头',
  tail: '查看文件末尾',
  grep: '查找文件中的文本',
  wc: '统计行数、字数和字节数',
  stat: '查看文件属性',
  df: '查看磁盘空间',
  du: '统计目录大小',
  free: '查看内存使用量',
  ps: '查看进程',
  uptime: '查看运行时间与负载',
  uname: '查看系统信息',
  whoami: '显示当前用户',
  id: '查看用户和组标识',
  hostname: '查看主机名',
  date: '查看系统时间',
  lsblk: '列出块设备',
  lscpu: '查看处理器信息',
  nproc: '查看处理器数量',
  readlink: '查看符号链接',
  realpath: '查看绝对路径',
  basename: '提取文件名',
  dirname: '提取目录名'
} as const

export type ReadOnlyCommand = keyof typeof READ_ONLY_COMMANDS

export const DEFAULT_AI_READ_ONLY_COMMANDS: ReadOnlyCommand[] = [
  'cd',
  'pwd',
  'ls',
  'cat',
  'head',
  'tail',
  'grep',
  'wc',
  'stat',
  'df',
  'du',
  'free',
  'ps',
  'uptime',
  'uname',
  'whoami',
  'id',
  'hostname',
  'date'
]

export function normalizeReadOnlyCommands(input: unknown): ReadOnlyCommand[] | undefined {
  if (!Array.isArray(input) || input.length > Object.keys(READ_ONLY_COMMANDS).length) return
  const commands = new Set<ReadOnlyCommand>()
  for (const name of input) {
    if (typeof name !== 'string' || !Object.hasOwn(READ_ONLY_COMMANDS, name)) return
    commands.add(name as ReadOnlyCommand)
  }
  return [...commands]
}

const COMMAND_NAME = /^[a-zA-Z0-9._+-]{1,64}$/
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/

export function isValidConfirmCommand(value: unknown): value is string {
  return typeof value === 'string' && COMMAND_NAME.test(value.trim())
}

/** 校验并规范化受限命令列表（小写、去重、保序）。无效输入返回 undefined。 */
export function normalizeConfirmCommands(input: unknown): string[] | undefined {
  if (!Array.isArray(input) || input.length > MAX_CONFIRM_COMMANDS) return undefined
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of input) {
    if (typeof item !== 'string') return undefined
    const normalized = item.trim().toLowerCase()
    if (!COMMAND_NAME.test(normalized)) return undefined
    if (!seen.has(normalized)) {
      seen.add(normalized)
      result.push(normalized)
    }
  }
  return result
}

/** 从用户输入的自由文本（逗号/空格/换行分隔）拆分命令名。 */
export function parseConfirmCommandsInput(text: string): {
  commands: string[]
  invalid: string[]
} {
  const seen = new Set<string>()
  const commands: string[] = []
  const invalid: string[] = []
  for (const raw of text.split(/[\s,，;；]+/)) {
    const token = raw.trim().toLowerCase()
    if (!token) continue
    if (!COMMAND_NAME.test(token)) {
      invalid.push(raw.trim())
      continue
    }
    if (!seen.has(token)) {
      seen.add(token)
      commands.push(token)
    }
  }
  return { commands, invalid }
}

interface ParsedSegments {
  segments: string[][]
  nested: string[]
  compound: boolean
  opaque: boolean
}

/** 将 shell 命令行按控制操作符切分为简单命令词组，并提取嵌套命令替换。 */
function tokenizeShell(command: string): ParsedSegments {
  const segments: string[][] = []
  const nested: string[] = []
  let words: string[] = []
  let current = ''
  let hasToken = false
  let quote: "'" | '"' | null = null
  let compound = false
  let opaque = false
  let redirect = false

  const pushWord = (): void => {
    if (hasToken) {
      if (redirect) redirect = false
      else words.push(current)
      current = ''
      hasToken = false
    }
  }
  const pushSegment = (): void => {
    pushWord()
    if (words.length) {
      segments.push(words)
      words = []
    }
  }

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (quote === "'") {
      if (ch === "'") quote = null
      else current += ch
      continue
    }
    if (ch === '\\' && i + 1 < command.length) {
      hasToken = true
      current += command[++i]
      continue
    }
    if (ch === '$' || ch === '`') compound = true
    if (ch === '$' && command[i + 1] === '(') {
      let depth = 1
      let innerQuote: "'" | '"' | null = null
      const start = i + 2
      i += 2
      while (i < command.length && depth > 0) {
        const c = command[i]
        if (innerQuote === "'") {
          if (c === "'") innerQuote = null
        } else if (c === '\\' && i + 1 < command.length) {
          i++
        } else if (innerQuote === '"') {
          if (c === '"') innerQuote = null
        } else if (c === "'" || c === '"') {
          innerQuote = c
        } else if (c === '(') {
          depth++
        } else if (c === ')') {
          depth--
        }
        if (depth > 0) i++
      }
      nested.push(command.slice(start, i))
      if (depth) opaque = true
      // 保留动态词的位置，命令名由替换结果生成时不能当成空命令跳过。
      current += '$()'
      hasToken = true
      continue
    }
    if (ch === '`') {
      const start = i + 1
      i++
      while (i < command.length) {
        if (command[i] === '\\' && i + 1 < command.length) {
          i += 2
          continue
        }
        if (command[i] === '`') break
        i++
      }
      nested.push(command.slice(start, i))
      if (i >= command.length) opaque = true
      current += '$()'
      hasToken = true
      continue
    }
    if (quote === '"') {
      if (ch === '"') quote = null
      else current += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      hasToken = true
      continue
    }
    if (ch === '#') {
      if (!hasToken) {
        // 部分交互 Shell 未启用注释，不能据此忽略行尾的其它操作。
        if (/[;&|()<>$`]/.test(command.slice(i + 1))) opaque = true
        break
      }
      current += ch
      continue
    }
    if (ch === '<' || ch === '>') {
      compound = true
      // 前置重定向和文件描述符不是命令名，跳过目标后继续寻找实际命令。
      if (hasToken && /^\d+$/.test(current)) {
        current = ''
        hasToken = false
      }
      pushWord()
      if (command[i + 1] === ch) i++
      if (command[i + 1] === '&') i++
      if (command[i + 1] === '(' || ch === '<') opaque = true
      redirect = true
      continue
    }
    if (/\s/.test(ch)) {
      if (ch === '\n' || ch === '\r') pushSegment()
      else pushWord()
      continue
    }
    if (ch === ';' || ch === '(' || ch === ')' || ch === '{' || ch === '}') {
      compound = true
      pushSegment()
      continue
    }
    if (ch === '|' || ch === '&') {
      compound = true
      pushSegment()
      if (command[i + 1] === ch || (ch === '|' && command[i + 1] === '&')) i++
      continue
    }
    hasToken = true
    current += ch
  }
  pushSegment()
  return { segments, nested, compound, opaque: opaque || !!quote || redirect }
}

function commandBasename(word: string): string {
  const cleaned = word.replace(/^.*[/\\]/, '').toLowerCase()
  return cleaned
}

const SUDO_ARG_FLAGS = new Set(['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-T', '-U'])
const ENV_ARG_FLAGS = new Set(['-u', '-C', '-S'])
const XARGS_ARG_FLAGS = new Set(['-I', '-L', '-l', '-n', '-P', '-d', '-E', '-e', '-s', '-a'])
const SHELL_NAMES = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ash',
  'ksh',
  'fish',
  'csh',
  'tcsh',
  'busybox'
])
const COMMAND_PREFIXES = new Set([
  '!',
  'if',
  'then',
  'elif',
  'else',
  'while',
  'until',
  'do',
  'coproc'
])

function collectSegmentCommands(words: string[], out: string[], nestedScripts: string[]): void {
  let idx = 0
  // 条件和循环的判断位置本身可以执行命令，不能把 if 等保留字当成可执行文件。
  while (idx < words.length && (ENV_ASSIGN.test(words[idx]) || COMMAND_PREFIXES.has(words[idx])))
    idx++
  if (idx >= words.length) return

  const raw = words[idx]
  const name = commandBasename(raw)
  if (!name) return
  out.push(name)

  const rest = words.slice(idx + 1)
  if (name === 'eval') {
    nestedScripts.push(rest.join(' '))
    return
  }
  if (name === 'sudo') {
    let i = 0
    while (i < rest.length) {
      const token = rest[i]
      if (token === '--') {
        i++
        break
      }
      if (SUDO_ARG_FLAGS.has(token)) {
        i += 2
        continue
      }
      if (token.startsWith('-') && token.length > 1) {
        i++
        continue
      }
      if (ENV_ASSIGN.test(token)) {
        i++
        continue
      }
      break
    }
    if (i < rest.length) collectSegmentCommands(rest.slice(i), out, nestedScripts)
    return
  }

  if (name === 'env') {
    let i = 0
    while (i < rest.length) {
      const token = rest[i]
      if (token === '--') {
        i++
        break
      }
      if (ENV_ARG_FLAGS.has(token)) {
        i += 2
        continue
      }
      if (token.startsWith('-') && token.length > 1) {
        i++
        continue
      }
      if (ENV_ASSIGN.test(token)) {
        i++
        continue
      }
      break
    }
    if (i < rest.length) collectSegmentCommands(rest.slice(i), out, nestedScripts)
    return
  }

  if (['command', 'builtin', 'exec', 'nohup', 'time', 'setsid'].includes(name)) {
    let i = 0
    while (i < rest.length && rest[i].startsWith('-') && rest[i] !== '--') i++
    if (rest[i] === '--') i++
    if (i < rest.length) collectSegmentCommands(rest.slice(i), out, nestedScripts)
    return
  }

  if (name === 'nice' || name === 'timeout') {
    let i = 0
    while (i < rest.length && rest[i].startsWith('-') && rest[i] !== '--') {
      const flag = rest[i]
      i++
      if (
        (name === 'nice' && flag === '-n') ||
        (name === 'timeout' && (flag === '-s' || flag === '-k' || flag === '--signal'))
      ) {
        i++
      }
    }
    if (rest[i] === '--') i++
    if (name === 'timeout' && i < rest.length) i++
    if (i < rest.length) collectSegmentCommands(rest.slice(i), out, nestedScripts)
    return
  }

  if (name === 'xargs') {
    let i = 0
    while (i < rest.length) {
      const token = rest[i]
      if (token === '--') {
        i++
        break
      }
      if (XARGS_ARG_FLAGS.has(token)) {
        i += 2
        continue
      }
      if (token.startsWith('-') && token.length > 1) {
        i++
        continue
      }
      break
    }
    if (i < rest.length) collectSegmentCommands(rest.slice(i), out, nestedScripts)
    return
  }

  if (SHELL_NAMES.has(name)) {
    for (let i = 0; i < rest.length - 1; i++) {
      const token = rest[i]
      if (token === '--') break
      if (token === '-c' || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(token)) {
        nestedScripts.push(rest[i + 1])
        break
      }
    }
    return
  }

  if (name === 'find') {
    for (let i = 0; i < rest.length - 1; i++) {
      if (['-exec', '-execdir', '-ok', '-okdir'].includes(rest[i])) {
        const end = rest.findIndex((t, pos) => pos > i && (t === ';' || t === '+'))
        const sub = rest.slice(i + 1, end === -1 ? rest.length : end)
        if (sub.length) collectSegmentCommands(sub, out, nestedScripts)
      }
    }
  }
}

export interface CommandReview {
  matched: string[]
  decision: 'allow' | 'confirm' | 'separate'
}

const INDIRECT = new Set([
  'eval',
  'source',
  '.',
  'trap',
  'alias',
  'xargs',
  'parallel',
  'exec',
  'coproc',
  'powershell',
  'powershell.exe',
  'pwsh',
  'cmd',
  'cmd.exe',
  'cscript',
  'wscript',
  'node',
  'nodejs',
  'deno',
  'bun',
  'php',
  'ruby',
  'perl',
  'lua',
  'tclsh',
  'osascript'
])

function cannotVerifyInvocation(
  words: string[],
  names: string[],
  protectsRemoval: boolean
): boolean {
  if (names.some((name) => name !== '[' && name !== '[[' && !COMMAND_NAME.test(name))) return true
  if (words.length === 2 && words[1] === '--version' && /^[\w-]+$/.test(words[0])) return false
  if (
    names.some(
      (name) =>
        SHELL_NAMES.has(name) ||
        INDIRECT.has(name) ||
        /^(?:python|pypy|lua|perl|ruby|php)[\d.]*$/.test(name) ||
        /\.(?:sh|bash|zsh|ksh|py|rb|pl|js|ps1|bat|cmd)$/.test(name)
    )
  )
    return true
  if (names.includes('env') && words.some((word) => /^(-S|--split-string)/.test(word))) return true
  if (
    names.some((name) => /^(?:g|m|n)?awk$/.test(name)) &&
    words.some((word) => /system\s*\(|\||^-f|@(?:load|include)/.test(word))
  )
    return true
  if (
    names.includes('sed') &&
    words.some((word) => /^-f|(?:^|[;{}\s])e(?:\s|$)|\/e\w*$/.test(word))
  )
    return true
  if (names.includes('find') && words.some((word) => /^-(?:exec|ok)(?:dir)?$/.test(word)))
    return true
  return (
    protectsRemoval &&
    (names.some((name) => ['unlink', 'shred', 'trash', 'remove-item', 'del'].includes(name)) ||
      (names.includes('find') && words.includes('-delete')) ||
      (names.includes('git') && words.includes('rm')))
  )
}

/** 命中规则时仅允许独立的字面量调用进入确认框。解析不完整或代码运行时才能确定时不放行。 */
export function reviewTerminalCommand(
  command: string,
  restricted: readonly string[]
): CommandReview {
  const ruleSet = new Set(restricted.map((item) => item.trim().toLowerCase()).filter(Boolean))
  if (!ruleSet.size) return { matched: [], decision: 'allow' }

  const invoked: string[] = []
  const queue = [command]
  let compound = false
  let opaque = /[\t\n\r]/.test(command) || command.endsWith('\\')
  let scanned = 0
  while (queue.length && scanned < 32) {
    scanned++
    const current = queue.shift()!
    const parsed = tokenizeShell(current)
    compound ||= parsed.compound || parsed.segments.length !== 1
    opaque ||= parsed.opaque
    for (const sub of parsed.nested) queue.push(sub)
    const nestedScripts: string[] = []
    for (const words of parsed.segments) {
      const start = invoked.length
      collectSegmentCommands(words, invoked, nestedScripts)
      opaque ||= cannotVerifyInvocation(words, invoked.slice(start), ruleSet.has('rm'))
    }
    if (nestedScripts.length) compound = true
    for (const sub of nestedScripts) queue.push(sub)
  }

  const matched: string[] = []
  const seen = new Set<string>()
  for (const name of invoked) {
    if (ruleSet.has(name) && !seen.has(name)) {
      seen.add(name)
      matched.push(name)
    }
  }
  const first = command.trimStart().split(/\s+/, 1)[0]
  const direct = /^[\w./+-]+$/.test(first) && ruleSet.has(commandBasename(first))
  if (opaque || queue.length || (matched.length && (compound || !direct)))
    return { matched, decision: 'separate' }
  return { matched, decision: matched.length ? 'confirm' : 'allow' }
}

/** 按出现顺序返回命中的命令名。执行前还须检查是否允许作为单条命令确认。 */
export function matchRestrictedCommands(command: string, restricted: readonly string[]): string[] {
  return reviewTerminalCommand(command, restricted).matched
}
