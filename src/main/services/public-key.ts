import { utils } from 'ssh2'
import type { KeyInfo } from '../../shared/store'

/** 保存或导出前用实际登录库回读，保证新密钥可以使用且公私钥匹配。 */
export function generateVerifiedPair(type: KeyInfo['type']): { public: string; private: string } {
  for (let attempt = 0; attempt < 3; attempt++) {
    const pair =
      type === 'RSA'
        ? utils.generateKeyPairSync('rsa', { bits: 2048 })
        : utils.generateKeyPairSync('ed25519')
    const key = utils.parseKey(pair.private)
    if (
      !(key instanceof Error) &&
      key.isPrivateKey() &&
      key.getPublicSSH().toString('base64') === pair.public.split(' ')[1]
    )
      return pair
  }
  throw new Error('生成的密钥无法回读，未写入密钥库')
}

export function createKeyPair(type: KeyInfo['type']): { publicKey: string; privateKeyRaw: string } {
  const pair = generateVerifiedPair(type)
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
