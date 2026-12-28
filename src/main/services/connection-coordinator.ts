import type { WebContents } from 'electron'
import type { ConnectionSummary, ConnectResult, SessionRequest } from '../../shared/store'
import { askLogin, cancelLogin } from '../ipc/login-prompts'
import { prepareLogin, CANCEL_LOGIN } from './session-login'
import type { SSHService } from './ssh.service'
import type { StoreService } from './store.service'

type ConnectionTarget = Pick<ConnectionSummary, 'host' | 'port' | 'username'> &
  Partial<Pick<ConnectionSummary, 'id' | 'createdAt' | 'authType' | 'keyId'>>

export type LoginStore = Pick<
  StoreService,
  | 'getConnection'
  | 'getConnectionSummary'
  | 'getKeyWithPrivate'
  | 'updateLastConnected'
  | 'saveLogin'
>

export interface StoredLoginRequest {
  service: Pick<SSHService, 'connect' | 'disconnect'>
  store: LoginStore
  sender: WebContents
  request: SessionRequest
  notify: () => void
  /** 仅由主进程指定，不能从渲染进程的会话请求中直接展开。 */
  expected?: ConnectionTarget
  /** 仅由本机登录框预选，不能代替用户确认。 */
  suggestedKeyId?: string
  signal?: AbortSignal
  onStage?: (text: string) => void
}

function sameTarget(confirmed: ConnectionTarget, actual: ConnectionSummary): boolean {
  return (
    confirmed.host === actual.host &&
    confirmed.port === actual.port &&
    confirmed.username === actual.username &&
    (confirmed.id === undefined || confirmed.id === actual.id) &&
    (confirmed.createdAt === undefined || confirmed.createdAt === actual.createdAt) &&
    (confirmed.authType === undefined || confirmed.authType === actual.authType) &&
    (confirmed.keyId === undefined || confirmed.keyId === actual.keyId)
  )
}

/**
 * 主窗口、文件窗口和助手共用同一登录路径。AI 不接收认证数据，也不处理任何信任决定。
 * 用户确认期间可能从另一窗口修改配置。每次异步交互之后只复核绑定身份，允许正常改名和移动。
 */
export async function connectStored({
  service,
  store,
  sender,
  request,
  notify,
  expected,
  suggestedKeyId,
  signal,
  onStage
}: StoredLoginRequest): Promise<ConnectResult> {
  const { connectionId, sessionId, timeout, keepaliveInterval } = request
  const target = expected && { ...expected }
  const owner = Symbol('stored-login')
  const cancellation: ConnectResult = { success: false, cancelled: true, error: CANCEL_LOGIN }
  if (signal?.aborted || sender.isDestroyed()) return cancellation
  let cancelled = false
  let connecting = false
  const stopped = Promise.withResolvers<ConnectResult>()
  const cancel = (): void => {
    if (cancelled) return
    cancelled = true
    cancelLogin(sender, sessionId, owner)
    if (connecting) service.disconnect(sessionId, owner)
    stopped.resolve(cancellation)
  }
  const check = (snapshot?: ConnectionSummary): void => {
    if (cancelled || signal?.aborted) throw new Error(CANCEL_LOGIN)
    if (!target) return
    const current = snapshot ?? store.getConnectionSummary(connectionId)
    if (!current || !sameTarget(target, current))
      throw new Error('会话目标已变化，请重新选择并确认地址和账号')
  }

  signal?.addEventListener('abort', cancel, { once: true })
  sender.once('destroyed', cancel)
  try {
    check()
    // 临时选用密钥时不加载原会话的密码或私钥口令。
    const connection = suggestedKeyId
      ? store.getConnectionSummary(connectionId)
      : store.getConnection(connectionId)
    if (!connection) return { success: false, error: '会话已删除，请重新选择' }
    check(connection)
    const auth = await prepareLogin(
      connection,
      store,
      async (prompt) => {
        onStage?.(prompt.username ? '等待登录验证' : '等待输入用户名')
        check()
        const answer = await askLogin(sender, sessionId, prompt, owner)
        check()
        return answer
      },
      suggestedKeyId
    )
    onStage?.('正在连接服务器')
    check()
    connecting = true
    const login = service.connect({
      sessionId,
      connectionId,
      owner,
      onStage,
      host: connection.host,
      port: connection.port,
      authType: suggestedKeyId ? 'key' : connection.authType,
      username: auth.username,
      timeout,
      keepaliveInterval,
      login: async (methods, partial) => {
        onStage?.('正在验证身份')
        check()
        const method = await auth.login(methods, partial)
        check()
        return method
      }
    })
    const result = await Promise.race([login, stopped.promise])
    if (cancelled) return cancellation
    if (!result.success) return { ...result, cancelled: result.error === CANCEL_LOGIN }
    check()
    let warning = result.warning
    try {
      auth.save()
    } catch {
      warning = [warning, '已连接，但登录信息未能保存。请检查会话和系统密钥库。']
        .filter(Boolean)
        .join(' ')
    }
    try {
      store.updateLastConnected(connectionId)
    } catch (error) {
      console.error('更新最后连接时间失败:', error)
    }
    notify()
    return warning ? { ...result, warning } : result
  } catch (error) {
    if (cancelled) return cancellation
    if (connecting) service.disconnect(sessionId, owner)
    const reason = error instanceof Error ? error.message : '无法读取会话'
    return { success: false, error: reason, cancelled: reason === CANCEL_LOGIN }
  } finally {
    signal?.removeEventListener('abort', cancel)
    sender.removeListener('destroyed', cancel)
    cancelLogin(sender, sessionId, owner)
  }
}
