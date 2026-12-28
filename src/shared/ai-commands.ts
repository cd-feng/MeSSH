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
}

/** 将 shell 命令行按控制操作符切分为简单命令词组，并提取嵌套命令替换。 */
function tokenizeShell(command: string): ParsedSegments {
  const segments: string[][] = []
  const nested: string[] = []
  let words: string[] = []
  let current = ''
  let hasToken = false
  let quote: "'" | '"' | null = null

  const pushWord = (): void => {
    if (hasToken) {
      words.push(current)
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
      if (!hasToken) break
      current += ch
      continue
    }
    if (/\s/.test(ch)) {
      if (ch === '\n' || ch === '\r') pushSegment()
      else pushWord()
      continue
    }
    if (ch === ';' || ch === '(' || ch === ')' || ch === '{' || ch === '}') {
      pushSegment()
      continue
    }
    if (ch === '|' || ch === '&') {
      pushSegment()
      if (command[i + 1] === ch || (ch === '|' && command[i + 1] === '&')) i++
      continue
    }
    hasToken = true
    current += ch
  }
  pushSegment()
  return { segments, nested }
}

function commandBasename(word: string): string {
  const cleaned = word.replace(/^.*[/\\]/, '').toLowerCase()
  return cleaned
}

const SUDO_ARG_FLAGS = new Set(['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-T', '-U'])
const ENV_ARG_FLAGS = new Set(['-u', '-C', '-S'])
const XARGS_ARG_FLAGS = new Set(['-I', '-L', '-l', '-n', '-P', '-d', '-E', '-e', '-s', '-a'])
const SHELL_NAMES = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh'])

function collectSegmentCommands(words: string[], out: string[], nestedScripts: string[]): void {
  let idx = 0
  while (idx < words.length && ENV_ASSIGN.test(words[idx])) idx++
  if (idx >= words.length) return

  const raw = words[idx]
  if (raw === '!' || raw === 'then' || raw === 'do' || raw === 'else' || raw === 'elif') {
    collectSegmentCommands(words.slice(idx + 1), out, nestedScripts)
    return
  }

  const name = commandBasename(raw)
  if (!name) return
  out.push(name)

  const rest = words.slice(idx + 1)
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

/** 扫描命令中实际调用的命令名，返回命中受限列表的命令（按出现顺序去重）。 */
export function matchRestrictedCommands(command: string, restricted: readonly string[]): string[] {
  if (!command.trim() || !restricted.length) return []
  const ruleSet = new Set(restricted.map((item) => item.trim().toLowerCase()).filter(Boolean))
  if (!ruleSet.size) return []

  const invoked: string[] = []
  const queue = [command]
  let scanned = 0
  while (queue.length && scanned < 32) {
    scanned++
    const current = queue.shift()!
    const { segments, nested } = tokenizeShell(current)
    for (const sub of nested) queue.push(sub)
    const nestedScripts: string[] = []
    for (const words of segments) collectSegmentCommands(words, invoked, nestedScripts)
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
  return matched
}
