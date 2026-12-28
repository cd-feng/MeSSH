import { posix } from 'node:path'
import { READ_ONLY_COMMANDS, type ReadOnlyCommand } from '../../shared/ai-commands'
import { isCredentialPath } from './privacy'

type Check = (args: string[]) => boolean

/** 只接受独立的字面量参数。引号可包含空格，但不能夹带替换、重定向或其它 Shell 语法。 */
function parseQuery(text: string): { name: ReadOnlyCommand; args: string[] } | undefined {
  const words: string[] = []
  const token = / *("[^"]+"|'[^']+'|[^ "'\t\n\r]+)(?= |$)/gy
  const source = text.replace(/^ +| +$/g, '')
  while (token.lastIndex < source.length) {
    const word = token.exec(source)?.[1]
    if (!word) return
    if (!words.length && !Object.hasOwn(READ_ONLY_COMMANDS, word)) return
    const literal = word.startsWith('"') || word.startsWith("'") ? word.slice(1, -1) : word
    if (!/^(?:~(?:\/|$))?[\p{L}\p{M}\p{N}._/:@,+% -]*$/u.test(literal)) return
    words.push(literal)
  }
  const [name, ...args] = words
  if (name) return { name: name as ReadOnlyCommand, args }
  return
}

/** 单独校验各命令的选项及操作数。文件查询不能缺少路径或从终端标准输入读取。 */
function operands(flags: RegExp, minimum = 0, maximum = Infinity): Check {
  return (args) => {
    let count = 0
    for (const arg of args) {
      if (arg.startsWith('-')) {
        if (arg !== '--' && !flags.test(arg)) return false
      } else count++
    }
    return count >= minimum && count <= maximum
  }
}

const fileRange: Check = (args) => {
  const [first, count] = args
  let paths = args
  if (first === '-n' || first === '-c') {
    if (!/^\d{1,7}$/.test(count)) return false
    paths = args.slice(2)
  }
  return operands(/^-(?:[nc]?\d{1,7}|[qv])$/, 1)(paths)
}

const noArgs: Check = (args) => args.length === 0
const pathOnly = operands(/^--$/, 1)
const contentReaders = new Set<ReadOnlyCommand>(['cat', 'head', 'tail', 'grep', 'wc'])

const checks: Record<ReadOnlyCommand, Check> = {
  cd: (args) => (args.length === 1 && args[0] === '-') || operands(/^-[LP]$/, 0, 1)(args),
  pwd: operands(/^-[LP]$/, 0, 0),
  ls: operands(/^-[1aAbBcCdDfFgGhHikLlmnopqQrRsStTuUvwxX]+$/),
  cat: operands(/^-[AbEenstTuv]+$/, 1),
  head: fileRange,
  tail: fileRange,
  grep: operands(/^-[EFGinHhoLlsvwx]+$/, 2),
  wc: operands(/^-[clLmw]+$/, 1),
  stat: operands(/^-[fLt]+$/, 1),
  df: operands(/^-[aBhHiklmPTt]+$/),
  du: operands(/^-[abcDhHklmsSx]+$/),
  free: operands(/^-[bgkhmtw]+$/, 0, 0),
  ps: (args) => args.every((arg) => /^(?:aux?|ax|ux|-[aAeflFux]+)$/.test(arg)),
  uptime: operands(/^-[ps]$/, 0, 0),
  uname: operands(/^-[aimnoprsv]+$/, 0, 0),
  whoami: noArgs,
  id: operands(/^-[gGnru]+$/, 0, 1),
  hostname: noArgs,
  date: (args) => !args.length || (args.length === 1 && /^(?:-u|-R|\+%.*)$/.test(args[0])),
  lsblk: operands(/^-[abdfilnpr]+$/, 0, 0),
  lscpu: noArgs,
  nproc: noArgs,
  readlink: operands(/^-[efmnqsv]+$/, 1),
  realpath: operands(/^-[eLmPqs]+$/, 1),
  basename: pathOnly,
  dirname: pathOnly
}

export function readOnlyCommandIssue(
  text: string,
  enabled: readonly ReadOnlyCommand[]
): string | undefined {
  const query = parseQuery(text)
  if (!query)
    return '只读模式仅接受单条查询命令和字面量参数，请分步查询，不使用管道、重定向或 Shell 展开。'
  if (!enabled.includes(query.name)) return '该命令未在只读命令列表中启用。'
  if (!checks[query.name](query.args))
    return '只读模式不支持这些参数。请使用查询选项，读取文件时指定文件路径。'
  if (contentReaders.has(query.name)) {
    const paths = query.args.filter((arg) => !arg.startsWith('-'))
    if (query.name === 'grep') paths.shift()
    if (paths.some((path) => isCredentialPath(path) || posix.normalize(path).startsWith('/dev/')))
      return '只读模式不能读取凭据文件或设备输入。'
  }
  return undefined
}
