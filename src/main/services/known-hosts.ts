/**
 * OpenSSH `known_hosts` 解析、匹配与写回。
 *
 * 目标是**与系统标准 `~/.ssh/known_hosts` 完全互通**：既读得懂系统 `ssh` 写下的条目
 * （含 `HashKnownHosts yes` 生成的 `|1|salt|hash` 条目、通配符、`@revoked` 标记），
 * 也把用户确认过的主机密钥按同样格式写回去，让系统 `ssh` 也能直接复用这份信任。
 *
 * 本模块只做纯逻辑与文件读写，不依赖 Electron，便于回归测试。
 * 决策语义（何时询问用户、如何呈现）由 `ssh.service.ts` 与渲染进程负责。
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** 主机密钥与已记录条目的关系 */
export type HostKeyStatus =
  /** 已记录且一致，可直接放行 */
  | 'match'
  /** 同一算法已有记录但密钥不同 —— 必须警告用户 */
  | 'changed'
  /** 该算法没有记录（可能是全新主机，也可能是服务器新增了算法） */
  | 'unknown'
  /** 命中 `@revoked`，任何情况下都不放行 */
  | 'revoked'

export interface KnownHostsEntry {
  /** 原始行（不含换行），写回时用于定位 */
  raw: string
  /** `@cert-authority` / `@revoked` 标记；普通条目为 undefined */
  marker?: string
  /** 逗号分隔的主机模式，可能包含 `*` `?` 通配符与 `!` 取反 */
  hostPatterns: string[]
  keyType: string
  keyBase64: string
}

export interface HostKeyLookup {
  status: HostKeyStatus
  /** 该地址仅有其它算法的密钥时，提示用户核对新增类型，不能将其当作首次连接。 */
  previousKeyType?: string
  /** 已记录的主机公钥（base64），仅用于计算对比指纹。 */
  previousKeyBase64?: string
}

/** 私钥/已知主机文件的默认权限 */
const FILE_MODE = 0o600
/** `~/.ssh` 目录的默认权限 */
const DIR_MODE = 0o700

/**
 * 系统标准 known_hosts 路径。
 *
 * 用 `homedir()` 而不是自行拼 `HOME`：在 Windows 上它会解析 `USERPROFILE`，
 * 三平台都能得到与系统 `ssh` 一致的位置。
 */
export function resolveKnownHostsPath(): string {
  return join(homedir(), '.ssh', 'known_hosts')
}

/**
 * 从线上格式的主机公钥块中取出算法名与 base64。
 *
 * 公钥块是 SSH 字符串序列：首个 uint32 长度 + 算法名，其后才是密钥material。
 * 这一整个块 base64 后**正是 known_hosts 的第三个字段**，所以可以逐字节比对。
 * 解析失败时不抛错：算法名留空，仍用 base64 参与比对（宁可多问一次用户，也不要静默放行）。
 */
export function parseHostKeyBlob(blob: Buffer): { keyType: string; keyBase64: string } {
  const keyBase64 = blob.toString('base64')
  if (blob.length < 4) return { keyType: '', keyBase64 }

  const nameLength = blob.readUInt32BE(0)
  const nameStart = 4
  const nameEnd = nameStart + nameLength
  if (nameLength === 0 || nameEnd > blob.length) return { keyType: '', keyBase64 }

  const keyType = blob.subarray(nameStart, nameEnd).toString('ascii')
  // 算法名应当是可打印 ASCII；出现异常字节说明不是我们预期的结构
  if (!/^[\x21-\x7e]+$/.test(keyType)) return { keyType: '', keyBase64 }

  return { keyType, keyBase64 }
}

/**
 * OpenSSH 风格的 SHA256 指纹：`SHA256:<base64 无填充>`。
 * 与 `ssh-keygen -lf`、`ssh -o FingerprintHash=sha256` 的输出一致，便于用户交叉核对。
 */
export function fingerprintSha256(keyBase64: string): string {
  const digest = createHash('sha256').update(Buffer.from(keyBase64, 'base64')).digest('base64')
  return `SHA256:${digest.replace(/=+$/, '')}`
}

/**
 * known_hosts 第一字段里的主机写法：非 22 端口写成 `[host]:port`。
 * 主机名大小写不敏感，统一小写。
 */
export function formatKnownHostsHost(host: string, port: number): string {
  const normalized = host.trim().toLowerCase()
  return port === 22 ? normalized : `[${normalized}]:${port}`
}

/**
 * 把主机模式转成正则。
 * OpenSSH 在主机名位置支持 `*`（任意串）与 `?`（单个字符）。
 */
function patternToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  const source = escaped.replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp(`^${source}$`, 'i')
}

/** `HashKnownHosts yes` 生成的 `|1|<salt>|<hmac>` 条目：HMAC-SHA1(hostToken, salt) */
function hashedPatternMatches(pattern: string, hostToken: string): boolean {
  if (!pattern.startsWith('|1|')) return false

  const parts = pattern.split('|')
  if (parts.length < 4) return false

  let salt: Buffer
  let expected: Buffer
  try {
    salt = Buffer.from(parts[2], 'base64')
    expected = Buffer.from(parts[3], 'base64')
  } catch {
    return false
  }
  if (salt.length === 0 || expected.length === 0) return false

  const candidate = createHmac('sha1', salt).update(hostToken).digest()
  if (candidate.length !== expected.length) return false
  return timingSafeEqual(candidate, expected)
}

/** 单个模式是否命中；自动区分明文模式与 hashed 模式 */
export function hostPatternMatches(pattern: string, hostToken: string): boolean {
  if (pattern.startsWith('|')) return hashedPatternMatches(pattern, hostToken)
  return patternToRegExp(pattern.toLowerCase()).test(hostToken.toLowerCase())
}

/**
 * 条目是否命中该主机。
 *
 * 遵循 OpenSSH 语义：任一 `!` 取反模式命中则该条目整体不适用；
 * 否则任一普通模式命中即算命中。
 */
export function entryMatchesHost(entry: KnownHostsEntry, hostToken: string): boolean {
  let matched = false

  for (const pattern of entry.hostPatterns) {
    if (pattern.startsWith('!')) {
      if (hostPatternMatches(pattern.slice(1), hostToken)) return false
      continue
    }
    if (hostPatternMatches(pattern, hostToken)) matched = true
  }

  return matched
}

/** 解析 known_hosts 文本；跳过空行与注释，容忍多余空白与行尾注释 */
export function parseKnownHosts(content: string): KnownHostsEntry[] {
  const entries: KnownHostsEntry[] = []

  for (const rawLine of content.split('\n')) {
    const raw = rawLine.replace(/\r$/, '')
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('#')) continue

    const fields = trimmed.split(/\s+/)
    let index = 0
    let marker: string | undefined

    if (fields[0]?.startsWith('@')) {
      marker = fields[0].slice(1)
      index = 1
    }

    const hostField = fields[index]
    const keyType = fields[index + 1]
    const keyBase64 = fields[index + 2]
    if (!hostField || !keyType || !keyBase64) continue

    entries.push({
      raw,
      marker,
      hostPatterns: hostField.split(',').filter(Boolean),
      keyType,
      keyBase64
    })
  }

  return entries
}

/**
 * 查找该主机密钥的信任状态。
 *
 * 先整体扫一遍 `@revoked`：吊销优先于一切，命中即拒绝，不给用户"接受"的机会。
 * 再按**同一算法**比对：算法不同不算冲突（服务器新增算法时不应报"密钥已变更"）。
 */
export function lookupHostKey(
  entries: KnownHostsEntry[],
  host: string,
  port: number,
  keyType: string,
  keyBase64: string
): HostKeyLookup {
  const hostToken = formatKnownHostsHost(host, port)
  const atAddress = entries.filter((entry) => entryMatchesHost(entry, hostToken))
  const relevant = atAddress.filter((entry) => !keyType || entry.keyType === keyType)

  if (relevant.some((entry) => entry.marker === 'revoked')) {
    return { status: 'revoked' }
  }

  // `@cert-authority` 用于证书认证；本应用不做证书校验，跳过而不是误判为已信任
  const plain = relevant.filter((entry) => !entry.marker)

  if (plain.some((entry) => entry.keyBase64 === keyBase64)) {
    return { status: 'match' }
  }

  const previous = plain[0]
  if (previous) {
    return { status: 'changed', previousKeyBase64: previous.keyBase64 }
  }

  const other = atAddress.find((entry) => !entry.marker)
  return other
    ? { status: 'unknown', previousKeyType: other.keyType, previousKeyBase64: other.keyBase64 }
    : { status: 'unknown' }
}

/**
 * 把某一行里的目标主机摘掉，返回剩余行内容；整行都指向该主机时返回 null（表示删除该行）。
 *
 * 一条记录可以同时信任多个主机（`a.com,b.com`）。直接删整行会连带丢掉其它主机的信任，
 * 所以这里只摘掉命中的那一个模式，其余原样保留。
 */
function stripHostFromLine(entry: KnownHostsEntry, hostToken: string): string | null {
  // 通配符还可能保护其它主机。只为本次变更的主机增加排除项。
  const remaining = entry.hostPatterns.filter(
    (pattern) =>
      pattern.startsWith('!') || /[*?]/.test(pattern) || !hostPatternMatches(pattern, hostToken)
  )
  if (
    remaining.some((pattern) => !pattern.startsWith('!') && hostPatternMatches(pattern, hostToken))
  ) {
    remaining.unshift('!' + hostToken)
  }

  if (!remaining.some((pattern) => !pattern.startsWith('!'))) return null

  return entry.raw.replace(/\S+/, () => remaining.join(','))
}

/**
 * 生成写入 known_hosts 的新内容。
 *
 * 只替换**同一算法**的旧条目：
 * - 全新主机 → 直接追加；
 * - 密钥变更（同算法）→ 覆盖旧记录，避免留下互相冲突的两行让系统 `ssh` 报错；
 * - 服务器新增算法 → 追加，保留其它算法的既有信任。
 */
export function upsertKnownHostsEntry(
  content: string,
  host: string,
  port: number,
  keyType: string,
  keyBase64: string
): string {
  const hostToken = formatKnownHostsHost(host, port)
  const kept: string[] = []

  for (const rawLine of content.split('\n')) {
    const raw = rawLine.replace(/\r$/, '')
    const [entry] = parseKnownHosts(raw)
    if (
      !entry ||
      entry.marker ||
      (keyType && entry.keyType !== keyType) ||
      !entryMatchesHost(entry, hostToken)
    ) {
      kept.push(raw)
      continue
    }

    const stripped = stripHostFromLine(entry, hostToken)
    if (stripped !== null) kept.push(stripped)
  }

  // 去掉尾部空行后再追加，避免文件中出现连续空行
  while (kept.length > 0 && kept[kept.length - 1].trim() === '') kept.pop()
  kept.push(`${hostToken} ${keyType} ${keyBase64}`)

  return `${kept.join('\n')}\n`
}

/** 读取 known_hosts；文件不存在时返回空串（首次使用是正常情况） */
export async function readKnownHosts(filePath: string): Promise<string> {
  try {
    return await fs.readFile(filePath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw err
  }
}

/**
 * 原子写回 known_hosts。
 *
 * 同目录临时文件 + rename：写到一半被中断也不会留下半截文件，
 * 否则系统 `ssh` 可能因为一行损坏而拒绝整个文件。
 * 已存在的文件保留原有权限，不会因为重写而放宽。
 */
export async function writeKnownHosts(filePath: string, content: string): Promise<void> {
  const directory = dirname(filePath)
  await fs.mkdir(directory, { recursive: true, mode: DIR_MODE })

  let mode = FILE_MODE
  try {
    const stats = await fs.stat(filePath)
    mode = stats.mode & 0o777
  } catch {
    // 文件不存在，使用默认权限
  }

  const temporaryPath = `${filePath}.messh-${process.pid}-${Date.now()}.tmp`
  try {
    await fs.writeFile(temporaryPath, content, { mode })
    await fs.chmod(temporaryPath, mode)
    await fs.rename(temporaryPath, filePath)
  } catch (err) {
    await fs.rm(temporaryPath, { force: true }).catch(() => undefined)
    throw err
  }
}

// 终端和文件窗口共用同一个文件。串行化读取、合并和替换，避免同时确认时丢掉一方。
let trustWrite = Promise.resolve()

/** 写入前复核最新记录，以免覆盖弹窗展示后新增的吊销标记或其它窗口的信任决定。 */
export async function trustHostKey(
  filePath: string,
  host: string,
  port: number,
  keyType: string,
  keyBase64: string,
  expected?: HostKeyLookup
): Promise<'saved' | 'revoked' | 'conflict'> {
  const write = trustWrite.then(async () => {
    const content = await readKnownHosts(filePath)
    const latest = lookupHostKey(parseKnownHosts(content), host, port, keyType, keyBase64)
    if (latest.status === 'revoked') return 'revoked'
    if (latest.status === 'match') return 'saved'
    if (
      expected &&
      latest.status === 'changed' &&
      latest.previousKeyBase64 !== expected.previousKeyBase64
    ) {
      return 'conflict'
    }
    await writeKnownHosts(filePath, upsertKnownHostsEntry(content, host, port, keyType, keyBase64))
    return 'saved'
  })
  trustWrite = write.then(
    () => undefined,
    () => undefined
  )
  return write
}
