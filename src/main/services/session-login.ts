import type { AnyAuthMethod, AuthenticationType } from 'ssh2'
import type { LoginAnswer, LoginMethod, LoginPrompt, StoredConnection } from '../../shared/store'
import type { StoreService } from './store.service'

export type AskLogin = (prompt: Omit<LoginPrompt, 'requestId'>) => Promise<LoginAnswer>
type LoginStore = Pick<StoreService, 'saveLogin' | 'getKeyWithPrivate'>
export const CANCEL_LOGIN = '已取消登录'

/** 一次握手只自动使用已记住的凭据一次。新的选择在 ready 之后才写入。 */
export async function prepareLogin(
  connection: StoredConnection,
  store: LoginStore,
  ask: AskLogin,
  suggestedKeyId?: string
): Promise<{
  username: string
  login: (methods: AuthenticationType[], partial: boolean) => Promise<AnyAuthMethod>
  save: () => void
}> {
  const { name, host, port, keyId } = connection
  let username = connection.username
  let rememberUsername = !!username
  if (!username) {
    const identity = await ask({
      name,
      host,
      port,
      username: '',
      rememberUsername: false,
      oneTime: !!suggestedKeyId,
      methods: []
    })
    username = identity.username?.trim()
    rememberUsername = identity.rememberUsername === true
    if (!username) throw new Error('请输入用户名')
  }

  let submitted = false
  let answer: LoginAnswer | undefined
  async function login(allowed: AuthenticationType[], partial: boolean): Promise<AnyAuthMethod> {
    const methods: LoginMethod[] = []
    if (allowed.includes('password')) methods.push('password')
    if (allowed.includes('publickey')) methods.push('key')
    if (!methods.length) throw new Error('服务器未提供密码或公钥登录方式')
    const previous = submitted
    submitted = true
    if (suggestedKeyId && !previous && !methods.includes('key'))
      throw new Error('服务器不支持所选的密钥登录方式')
    if (
      !suggestedKeyId &&
      !previous &&
      connection.username &&
      methods.includes(connection.authType)
    ) {
      if (connection.authType === 'password' && connection.password)
        return { type: 'password', username, password: connection.password }
      if (connection.authType === 'key' && keyId) {
        const key = store.getKeyWithPrivate(keyId)
        if (key)
          return {
            type: 'publickey',
            username,
            key: key.privateKeyRaw,
            passphrase: connection.passphrase
          }
      }
    }
    const hint = partial
      ? '服务器还需要另一种认证方式。'
      : previous
        ? '认证未通过，请检查登录信息或切换认证方式。'
        : undefined
    const choice = await ask({
      name,
      host,
      port,
      username,
      rememberUsername,
      methods,
      keyId: answer?.keyId ?? suggestedKeyId ?? keyId,
      oneTime: !!suggestedKeyId,
      hint: hint ?? (suggestedKeyId ? '请核对主机和 AI 预选的密钥，仅本次有效。' : undefined)
    })
    if (!choice.method || !methods.includes(choice.method)) throw new Error('所选认证方式不可用')
    rememberUsername = choice.rememberUsername === true
    answer = choice
    if (choice.method === 'password') {
      if (!choice.password) throw new Error('请输入密码')
      return { type: 'password', username, password: choice.password }
    }
    const key = choice.keyId && store.getKeyWithPrivate(choice.keyId)
    if (!key) throw new Error('请先在密钥管理器中添加密钥')
    return {
      type: 'publickey',
      username,
      key: key.privateKeyRaw,
      passphrase: choice.passphrase || undefined
    }
  }

  function save(): void {
    if (suggestedKeyId) return
    if (!answer && (connection.username || !rememberUsername)) return
    if (!rememberUsername && !connection.username && !connection.keyId && !connection.password)
      return
    if (
      rememberUsername &&
      !answer?.rememberCredential &&
      connection.username === username &&
      !connection.keyId &&
      !connection.password
    )
      return
    const remember = rememberUsername && answer?.rememberCredential === true
    const useKey = remember && answer?.method === 'key'
    store.saveLogin(connection, {
      username: rememberUsername ? username : '',
      authType: useKey ? 'key' : 'password',
      keyId: useKey ? answer?.keyId : undefined,
      password: remember && !useKey ? answer?.password : undefined,
      passphrase: useKey && answer?.rememberPassphrase ? answer.passphrase : undefined
    })
  }
  return { username, login, save }
}
