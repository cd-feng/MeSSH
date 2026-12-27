import { utils } from 'ssh2'
import type { KeyInfo } from '../../shared/store'

/** 直接使用 SSH 格式。公钥可作为 authorized_keys 的单行记录。 */
export function createKeyPair(type: KeyInfo['type']): { publicKey: string; privateKeyRaw: string } {
  const pair =
    type === 'RSA'
      ? utils.generateKeyPairSync('rsa', { bits: 2048 })
      : utils.generateKeyPairSync('ed25519')
  return { publicKey: pair.public.trim(), privateKeyRaw: pair.private }
}

export function publicKeyFile(key: KeyInfo): { name: string; content: string } {
  const name =
    key.name
      .trim()
      .replace(/[<>:"/\\|?*]/g, '_')
      .replace(/\.+$/, '') || 'messh'
  const content = key.publicKey.trim()
  // 旧版保存的是 SPKI PEM 公钥，按其真实格式导出。
  if (/^-----BEGIN PUBLIC KEY-----[a-zA-Z0-9+/=\s]+-----END PUBLIC KEY-----$/.test(content)) {
    return { name: name + '.pem', content: content + '\n' }
  }
  if (!/^ssh-(?:rsa|ed25519) [A-Za-z0-9+/=]+(?: [^\r\n]*)?$/.test(content))
    throw new Error('没有可导出的公钥')
  return { name: name + '.pub', content: content + '\n' }
}
