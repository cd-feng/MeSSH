import { describe, it, expect, vi } from 'vitest'
import type { StoredConnection } from '../../shared/store'
import { prepareLogin, type AskLogin } from './session-login'

const server: StoredConnection = {
  id: 'new',
  name: 'demo',
  host: 'host.test',
  port: 22,
  username: '',
  createdAt: 100,
  authType: 'password'
}
type TestStore = Parameters<typeof prepareLogin>[1]
const store = (): TestStore => ({
  saveLogin: vi.fn(),
  getKeyWithPrivate: vi.fn(() => ({
    id: 'key',
    type: 'ED25519' as const,
    name: 'test',
    publicKey: 'public',
    privateKeyRaw: 'fixture',
    createdAt: 1
  }))
})

describe('按服务器声明的认证方式交互登录', () => {
  it('未保存的用户名、密码仅本次使用，不会自动持久化', async () => {
    const service = store()
    const ask = vi
      .fn<AskLogin>()
      .mockResolvedValueOnce({ username: 'demo', rememberUsername: false })
      .mockResolvedValueOnce({
        username: 'demo',
        rememberUsername: false,
        method: 'password',
        password: 'fixture'
      })
    const auth = await prepareLogin(server, service, ask)
    expect(ask.mock.calls[0][0].methods).toEqual([])
    expect(await auth.login(['password'], false)).toEqual({
      type: 'password',
      username: 'demo',
      password: 'fixture'
    })
    expect(ask.mock.calls[1][0].methods).toEqual(['password'])
    auth.save()
    expect(service.saveLogin).not.toHaveBeenCalled()
  })
  it('服务器返回双选，勾选只记住用户名时，成功后仅保存用户名', async () => {
    const service = store()
    const ask = vi
      .fn<AskLogin>()
      .mockResolvedValueOnce({ username: 'ops', rememberUsername: true })
      .mockResolvedValueOnce({
        username: 'ops',
        rememberUsername: true,
        method: 'password',
        password: 'sample'
      })
    const auth = await prepareLogin(server, service, ask)
    await auth.login(['password', 'publickey'], false)
    expect(ask.mock.calls[1][0].methods).toEqual(['password', 'key'])
    expect(service.saveLogin).not.toHaveBeenCalled()
    auth.save()
    expect(service.saveLogin).toHaveBeenCalledWith(
      server,
      expect.objectContaining({ username: 'ops', password: undefined })
    )
  })
  it('密钥服务器不会接收已保存的密码，私钥仅在主进程读取，默认不保存口令', async () => {
    const service = store()
    const saved = { ...server, username: 'ops', password: 'old' }
    const ask = vi.fn<AskLogin>().mockResolvedValue({
      username: 'ops',
      rememberUsername: true,
      method: 'key',
      keyId: 'key',
      passphrase: 'sample',
      rememberCredential: true
    })
    const auth = await prepareLogin(saved, service, ask)
    expect(await auth.login(['publickey'], false)).toEqual({
      type: 'publickey',
      username: 'ops',
      key: 'fixture',
      passphrase: 'sample'
    })
    expect(ask.mock.calls[0][0].methods).toEqual(['key'])
    expect(ask.mock.calls[0][0]).not.toHaveProperty('password')
    auth.save()
    expect(service.saveLogin).toHaveBeenCalledWith(
      saved,
      expect.objectContaining({ keyId: 'key', password: undefined, passphrase: undefined })
    )
  })
  it('已记住的密码只自动提交一次，认证失败后由用户重填，取消不写数据库', async () => {
    const service = store()
    const ask = vi.fn<AskLogin>().mockRejectedValue(new Error('取消'))
    const auth = await prepareLogin({ ...server, username: 'ops', password: 'old' }, service, ask)
    expect(await auth.login(['password'], false)).toMatchObject({
      type: 'password',
      password: 'old'
    })
    expect(ask).not.toHaveBeenCalled()
    await expect(auth.login(['password'], false)).rejects.toThrow('取消')
    expect(ask).toHaveBeenCalledOnce()
    expect(service.saveLogin).not.toHaveBeenCalled()
  })
  it('无兼容方式时明确结束，不发送已保存密码', async () => {
    const ask = vi.fn<AskLogin>()
    const auth = await prepareLogin({ ...server, username: 'ops', password: 'old' }, store(), ask)
    await expect(auth.login(['hostbased'], false)).rejects.toThrow('未提供')
    expect(ask).not.toHaveBeenCalled()
  })
})
