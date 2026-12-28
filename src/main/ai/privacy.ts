import { stripVTControlCharacters } from 'node:util'
import { StringDecoder } from 'node:string_decoder'

export const MAX_SHARED_BYTES = 16 * 1024

// eslint-disable-next-line no-control-regex
const OSC_SEQUENCE_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g

/** 用户批准的内容仍在本地过滤。控制序列绝不能混入模型请求或本机确认控件。 */
export function cleanText(input: string): string {
  return stripVTControlCharacters(input.replace(OSC_SEQUENCE_RE, ''))
    .replace(/\r\n?/g, '\n')
    .replace(/(?![\n\t])[\p{Cc}\p{Bidi_Control}]/gu, '')
}

export function redactSecrets(text: string): string {
  const plain = cleanText(text)
  if (/-----\s*(?:BEGIN|END) [^-]*PRIVATE KEY\s*-----/i.test(plain))
    return '[含私钥片段，已阻止分享整段内容]'
  return plain
    .replace(/\b(authorization|proxy-authorization|cookie|set-cookie)\s*:[^\n]*/gi, '$1: [已隐藏]')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{5,}/gi, '$1 [已隐藏]')
    .replace(
      /((?:(?<![\w-])[\w-]{0,96}(?:api[_-]?key|password|passphrase|passwd|secret|token|access[_-]?key)|密码|密钥|口令)["']?\s*[:=：]\s*)[^\n]+/gi,
      '$1[已隐藏]'
    )
    .replace(
      /\b(?:sk-[\w-]{12,}|gh[pousr]_[\w-]{12,}|github_pat_[\w-]{12,}|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g,
      '[已隐藏]'
    )
    .replace(/(\w+:\/\/)[^/\s@]+:[^/\s@]+@/g, '$1[已隐藏]@')
}

export function shareText(
  text: string,
  limit = MAX_SHARED_BYTES
): { text: string; truncated: boolean } {
  const value = redactSecrets(text)
  const bytes = Buffer.from(value)
  return bytes.length <= limit
    ? { text: value, truncated: false }
    : {
        text: new StringDecoder('utf8').write(bytes.subarray(0, limit)),
        truncated: true
      }
}
