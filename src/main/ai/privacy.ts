import { stripVTControlCharacters } from 'node:util'
import { StringDecoder } from 'node:string_decoder'
import { posix } from 'node:path'
import { maskTerminalAnswers } from '../../shared/terminal-replies'

export const MAX_SHARED_BYTES = 16 * 1024

/** 提前拒绝常见凭据路径。文件别名及自定义路径仍须在输出和传输边界检查。 */
export function isCredentialPath(value: string): boolean {
  const path = posix.normalize(value.replaceAll('\\', '/')).toLowerCase()
  const name = posix.basename(path)
  if (name.endsWith('.pub')) return false
  return (
    /(?:^|\/)\.(?:ssh|gnupg)\//.test(path) ||
    /^(?:\.env(?:\..*)?|\.netrc|\.npmrc|\.git-credentials|id_(?:rsa|dsa|ed25519|ecdsa)(?:_sk)?|ssh_host_(?:rsa|dsa|ed25519|ecdsa)_key|shadow|gshadow|credentials|environ|messh\.sqlite3.*|messh-config\.enc)$/.test(
      name
    ) ||
    /\.(?:pem|p12|pfx|key|ppk)$/.test(name)
  )
}

export function referencesCredentialFile(command: string): boolean {
  return command
    .replace(/['"]/g, '')
    .split(/[\s=;|&()<>`]+/)
    .some(
      (word) =>
        isCredentialPath(word) ||
        (word.includes('\\') && isCredentialPath(word.replaceAll('\\', '')))
    )
}

// eslint-disable-next-line no-control-regex
const OSC_SEQUENCE_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g

const PRIVATE_KEY_RE =
  /-----\s*(?:BEGIN|END) [^-]*PRIVATE KEY\s*-----|PuTTY-User-Key-File-\d+:|Private-Lines:\s*\d+/i

const KNOWN_SECRET_TOKEN_RE =
  /\b(?:sk-[\w-]{12,}|gh[pousr]_[\w-]{12,}|github_pat_[\w-]{12,}|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/

/** 用户批准的内容仍在本地过滤。控制序列绝不能混入模型请求或本机确认控件。 */
export function cleanText(input: string): string {
  return stripVTControlCharacters(input.replace(OSC_SEQUENCE_RE, ''))
    .replace(/\r\n?/g, '\n')
    .replace(/(?![\n\t])[\p{Cc}\p{Bidi_Control}]/gu, '')
}

/** 用户消息仅拦截高置信度凭据（私钥块与固定前缀密钥/JWT），避免误伤日常讨论中的 password= / 密码：等文本。 */
export function hasPromptSecret(text: string): boolean {
  const plain = cleanText(text)
  return PRIVATE_KEY_RE.test(plain) || KNOWN_SECRET_TOKEN_RE.test(plain)
}

export function redactSecrets(text: string): string {
  const plain = cleanText(text)
  if (PRIVATE_KEY_RE.test(plain)) return '[含私钥片段，已阻止分享整段内容]'
  return plain
    .replace(/\b(password|passphrase) for [^\n:：]{1,256}[:：][^\n]+/gi, '$1: [已隐藏]')
    .replace(/\b(authorization|proxy-authorization|cookie|set-cookie)\s*:[^\n]*/gi, '$1: [已隐藏]')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{5,}/gi, '$1 [已隐藏]')
    .replace(
      /((?:(?<![\w-])[\w-]{0,96}(?:api[_-]?key|password|passphrase|passwd|secret|token|access[_-]?key)|密码|密钥|口令)["']?\s*[:=：]\s*)[^\n]+/gi,
      '$1[已隐藏]'
    )
    .replace(new RegExp(KNOWN_SECRET_TOKEN_RE.source, 'g'), '[已隐藏]')
    .replace(/\b(\w+:\/\/)[^/\s@]+:[^/\s@]+@/g, '$1[已隐藏]@')
}

export function shareText(
  text: string,
  limit = MAX_SHARED_BYTES
): { text: string; truncated: boolean } {
  const value = maskTerminalAnswers(redactSecrets(text))
  const bytes = Buffer.from(value)
  return bytes.length <= limit
    ? { text: value, truncated: false }
    : {
        text: new StringDecoder('utf8').write(bytes.subarray(0, limit)),
        truncated: true
      }
}
