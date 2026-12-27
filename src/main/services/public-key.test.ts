import { describe, it, expect } from 'vitest'
import { utils } from 'ssh2'
import { createKeyPair, publicKeyFile } from './public-key'

describe('生成并单独保存 OpenSSH 公钥', () => {
  it.each(['ED25519', 'RSA'] as const)('%s 公钥可直接读取，导出不含私钥', (type) => {
    const pair = createKeyPair(type)
    const file = publicKeyFile({
      id: 'k',
      name: '本地/测试',
      type,
      publicKey: pair.publicKey,
      createdAt: 1
    })
    expect(file.name).toBe('本地_测试.pub')
    expect(file.content.trim().split('\n')).toHaveLength(1)
    const pub = utils.parseKey(file.content)
    const key = utils.parseKey(pair.privateKeyRaw)
    if (pub instanceof Error || key instanceof Error) throw Error('密钥格式无效')
    expect(key.isPrivateKey()).toBe(true)
    expect(pub.isPrivateKey()).toBe(false)
    expect(pub.getPublicSSH()).toEqual(key.getPublicSSH())
  })
  it('拒绝空内容或意外的私钥内容', () => {
    for (const publicKey of ['', '-----BEGIN OPENSSH PRIVATE KEY-----']) {
      expect(() =>
        publicKeyFile({ id: 'k', name: 'a', type: 'ED25519', publicKey, createdAt: 1 })
      ).toThrow('公钥')
    }
  })
})
