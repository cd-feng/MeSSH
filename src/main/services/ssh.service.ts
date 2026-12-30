/**
 * SSH 连接管理服务
 * 负责在主进程中管理 SSH 连接的生命周期
 */
import { Client, ClientChannel, ConnectConfig, SFTPWrapper } from 'ssh2'
import type { AnyAuthMethod, AuthenticationType, ClientCallback, PseudoTtyOptions } from 'ssh2'
import type { BrowserWindow } from 'electron'
import { createConnection, Socket } from 'net'
import { randomUUID } from 'node:crypto'
import type { HostKeyDecision, HostKeyPromptPayload } from '../../shared/host-key'
import type { ConnectResult } from '../../shared/store'
import {
  describeLocalNetworkFailure,
  isLikelyLocalNetworkHost,
  triggerLocalNetworkPrivacyAlert
} from './local-network-privacy'
import { TerminalInputFlow } from './terminal-input-flow'
import {
  isTerminalCommand,
  resolveTerminalKey,
  returnedToShell,
  VisibleTerminalRunner,
  type TerminalCommandOptions,
  type TerminalCommandResult
} from './terminal-commands'
import { isTerminalReply } from '../../shared/terminal-replies'
import { isTerminalAnswer } from '../../shared/terminal'
import { TerminalOutputPump } from './terminal-output-pump'
import { SFTP_FALLBACK_PATH, resolveSftpHomePath } from '../ipc/sftp-home'
import { resolveKnownHostsPath } from './known-hosts'
import { verifyHostKey, type VerifyHostKeyOutcome } from './host-key-verification'

export interface SftpFileItem {
  name: string
  path: string
  isDirectory: boolean
  size: number
  modifyTime: number
  permissions: number | undefined
}

interface SessionTarget {
  connectionId?: string
  host: string
  port: number
  username: string
}

interface SessionDescription extends SessionTarget {
  connected: boolean
  shellReady: boolean
  inputRevision: number
  pendingInput: boolean
}

interface TerminalOwner {
  runId: string
  commandRef?: string
  onCommandChange: (ref?: string) => void
  /** 仅在当前人工提示仍有效时返回标识，不接收输入内容。 */
  inputId: () => string | undefined
  onDisconnect: () => void
}

interface SSHSessionInfo {
  id: string
  client: Client
  shell: ClientChannel | null
  connected: boolean
  input?: TerminalInputFlow
  target: SessionTarget
  owner?: symbol
  terminalOwner?: TerminalOwner
  activeCommand?: VisibleTerminalRunner
  inputRevision?: number
  pendingInput?: boolean
}

// 扩展接口：挂载 SFTP 对象
interface SSHSessionInfoExt extends SSHSessionInfo {
  sftp?: SFTPWrapper
  sftpToken?: symbol
  sftpOpenPromise?: Promise<SFTPWrapper>
  sftpOpenId?: symbol
}

interface SSHConnectionAttempt {
  socket?: Socket
  client?: Client
  cancelled: boolean
  owner?: symbol
}

/** 等待用户确认主机密钥的请求 */
interface PendingHostKeyPrompt {
  sessionId: string
  timer: NodeJS.Timeout
  settle: (decision: HostKeyDecision) => void
}

export type { HostKeyDecision, HostKeyPromptPayload } from '../../shared/host-key'

/**
 * 主机密钥确认的等待上限。
 *
 * 超时按"拒绝"处理（失败关闭）：既避免连接悬挂，也避免用户离开后连接悄悄建立。
 * 注意 ssh2 的 `readyTimeout` 覆盖整个握手，因此连接时会把它加上这个时长，
 * 否则默认 20 秒会在用户读完指纹之前就把连接掐断。
 */
const HOST_KEY_PROMPT_TIMEOUT_MS = 90_000

const TCP_TRANSIENT_RETRY_DELAYS_MS = [250, 750]
const MACOS_LOCAL_NETWORK_RETRY_DELAYS_MS = [250, 750, 1500, 2500, 4000]
const TCP_TRANSIENT_ERROR_CODES = new Set(['EHOSTUNREACH', 'ENETUNREACH', 'EADDRNOTAVAIL'])

interface SSHConnectParams extends SessionTarget {
  sessionId: string
  /** 由主进程指定，仅可撤销该次登录拥有的资源。 */
  owner?: symbol
  onStage?: (text: string) => void
  authType: 'password' | 'key'
  password?: string
  keyId?: string
  /** 交互模式仅在服务器返回支持的认证方式后按需取凭据。 */
  login?: (methods: AuthenticationType[], partial: boolean) => Promise<AnyAuthMethod>
  privateKey?: string // For internally passing down to ssh2
  passphrase?: string
  timeout?: number
  keepaliveInterval?: number
}

export class SSHService {
  constructor(private readonly knownHostsPath = resolveKnownHostsPath()) {}

  private sessions: Map<string, SSHSessionInfo> = new Map()
  private mainWindow: BrowserWindow | null = null
  /** 远端关闭后网络资源立即释放，尚未送完的屏幕输出仍按原会话接收 ACK。 */
  private readonly outputs = new Map<string, TerminalOutputPump>()
  private shellOpenPromises: Map<string, Promise<{ success: boolean; error?: string }>> = new Map()
  private readonly shellWaiters = new WeakMap<SSHSessionInfo, Set<(ready: boolean) => void>>()
  private connectionAttempts: Map<string, SSHConnectionAttempt> = new Map()
  /** 等待用户确认主机密钥的请求，按 requestId 索引 */
  private pendingHostKeyPrompts: Map<string, PendingHostKeyPrompt> = new Map()
  private pendingTerminalSizes: Map<string, { cols: number; rows: number }> = new Map()

  private readonly sessionEndedListeners = new Set<(sessionId: string) => void>()

  onSessionEnded(listener: (sessionId: string) => void): () => void {
    this.sessionEndedListeners.add(listener)
    return () => this.sessionEndedListeners.delete(listener)
  }

  private notifySessionEnded(sessionId: string): void {
    for (const listener of this.sessionEndedListeners) {
      try {
        listener(sessionId)
      } catch {
        // 单个监听异常不影响会话清理
      }
    }
  }

  isSessionConnected(sessionId: string): boolean {
    return !!this.sessions.get(sessionId)?.connected
  }

  /** 在既有 SSH 连接上打开独立非 PTY exec 通道，仅用于服务器资源监控，不干扰交互终端。 */
  openMonitorExec(sessionId: string, command: string): Promise<ClientChannel | null> {
    const session = this.sessions.get(sessionId)
    if (!session || !session.connected) return Promise.resolve(null)
    return new Promise((resolve) => {
      let settled = false
      const done = (channel: ClientChannel | null): void => {
        if (settled) return
        settled = true
        resolve(channel)
      }
      try {
        session.client.exec(command, { pty: false }, (err, channel) => {
          if (err || !channel || !session.connected || this.sessions.get(sessionId) !== session) {
            if (channel) {
              try {
                channel.close()
                channel.destroy()
              } catch {
                // 忽略清理失败
              }
            }
            done(null)
            return
          }
          done(channel)
        })
      } catch {
        done(null)
      }
    })
  }

  setMainWindow(window: BrowserWindow): void {
    this.mainWindow = window
  }

  /**
   * 创建一个开启了 TCP keepalive 的 Socket，防止 NAT/防火墙回收空闲连接
   */
  private connectKeepAliveSocketOnce(
    host: string,
    port: number,
    timeoutMs: number,
    onCreated: (socket: Socket) => void
  ): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const socket = createConnection({ host, port })
      let settled = false

      socket.setTimeout(timeoutMs)
      socket.on('timeout', () => {
        socket.destroy(new Error(`TCP 连接超时 (${timeoutMs}ms)`))
      })

      socket.on('connect', () => {
        if (settled) return
        settled = true
        socket.setTimeout(0) // 连接成功后清除超时
        socket.setKeepAlive(true, 10000) // 每 10 秒发一次 TCP keepalive
        socket.setNoDelay(true)
        resolve(socket)
      })

      socket.on('error', (err) => {
        if (settled) return
        settled = true
        socket.setTimeout(0)
        reject(err)
      })

      onCreated(socket)
    })
  }

  private async createKeepAliveSocket(
    host: string,
    port: number,
    timeoutMs: number,
    onCreated: (socket: Socket) => void,
    isCancelled: () => boolean,
    retryDelaysMs: readonly number[] = TCP_TRANSIENT_RETRY_DELAYS_MS
  ): Promise<Socket> {
    const startedAt = Date.now()

    for (let retryIndex = 0; retryIndex <= retryDelaysMs.length; retryIndex += 1) {
      if (isCancelled()) throw new Error('连接已取消')

      try {
        const remainingTimeoutMs = Math.max(timeoutMs - (Date.now() - startedAt), 1)
        return await this.connectKeepAliveSocketOnce(host, port, remainingTimeoutMs, onCreated)
      } catch (err) {
        const canRetry =
          !isCancelled() &&
          retryIndex < retryDelaysMs.length &&
          this.isTransientTcpConnectError(err)
        if (!canRetry) throw err

        const remainingTimeoutMs = timeoutMs - (Date.now() - startedAt)
        const delayMs = Math.min(retryDelaysMs[retryIndex], remainingTimeoutMs)
        if (delayMs <= 0) throw err
        await this.delay(delayMs)
      }
    }

    throw new Error('TCP 连接失败')
  }

  private isTransientTcpConnectError(err: unknown): boolean {
    const code = (err as NodeJS.ErrnoException).code
    return typeof code === 'string' && TCP_TRANSIENT_ERROR_CODES.has(code)
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }

  private cancelConnectionAttempt(sessionId: string): void {
    const attempt = this.connectionAttempts.get(sessionId)
    if (!attempt) return

    this.connectionAttempts.delete(sessionId)
    attempt.cancelled = true
    attempt.client?.end()
    if (attempt.socket && !attempt.socket.destroyed) {
      attempt.socket.destroy(new Error('连接已取消'))
    }
    // 尝试已取消：关掉可能还开着的确认弹窗，并让挂起的握手明确失败而不是悬挂
    this.dismissHostKeyPrompts(sessionId)
  }

  /**
   * 关闭某个会话下所有待确认的主机密钥弹窗（按"拒绝"结算）。
   * 先快照再遍历：结算过程会从 Map 中删除条目。
   */
  private dismissHostKeyPrompts(sessionId: string): void {
    for (const [requestId, pending] of [...this.pendingHostKeyPrompts]) {
      if (pending.sessionId !== sessionId) continue
      this.sendToRenderer('ssh:hostKeyPromptClosed', requestId)
      pending.settle('reject')
    }
  }

  /** 渲染进程对主机密钥确认弹窗的回应 */
  respondHostKey(requestId: string, decision: HostKeyDecision): void {
    const pending = this.pendingHostKeyPrompts.get(requestId)
    if (!pending) return
    pending.settle(decision === 'accept' ? 'accept' : 'reject')
  }

  /** 把确认请求发给渲染进程并等待回应；超时或尝试取消都按"拒绝"结算 */
  private requestHostKeyDecision(
    input: Omit<HostKeyPromptPayload, 'requestId'> & { sessionId: string }
  ): Promise<HostKeyDecision> {
    const requestId = randomUUID()
    const { sessionId, ...payload } = input

    return new Promise<HostKeyDecision>((resolve) => {
      let settled = false

      const settle = (decision: HostKeyDecision): void => {
        if (settled) return
        settled = true
        const pending = this.pendingHostKeyPrompts.get(requestId)
        if (pending) clearTimeout(pending.timer)
        this.pendingHostKeyPrompts.delete(requestId)
        resolve(decision)
      }

      const timer = setTimeout(() => {
        this.sendToRenderer('ssh:hostKeyPromptClosed', requestId)
        console.warn(
          `[MeSSH] 主机密钥确认超时（${HOST_KEY_PROMPT_TIMEOUT_MS}ms），按拒绝处理: ${input.host}`
        )
        settle('reject')
      }, HOST_KEY_PROMPT_TIMEOUT_MS)

      this.pendingHostKeyPrompts.set(requestId, { sessionId, timer, settle })
      const sent = this.sendToRenderer('ssh:hostKeyPrompt', {
        ...payload,
        requestId
      } satisfies HostKeyPromptPayload)
      if (!sent) settle('reject')
    })
  }

  /**
   * 创建 SSH 连接
   */
  connect(params: SSHConnectParams): Promise<ConnectResult> {
    return this.connectOnce(params, () => this.connectOnce(params))
  }

  private async connectOnce(
    params: SSHConnectParams,
    retryAfterTrust?: () => Promise<ConnectResult>
  ): Promise<ConnectResult> {
    const {
      sessionId,
      host,
      port,
      username,
      authType,
      password,
      privateKey,
      passphrase,
      timeout,
      keepaliveInterval
    } = params

    if (!params.login && authType === 'password' && !password) {
      return { success: false, error: '当前连接为密码认证，但未提供密码' }
    }
    if (!params.login && authType === 'key' && !privateKey) {
      return { success: false, error: '当前连接为密钥认证，但未找到对应的有效私钥密文' }
    }
    if (authType !== 'password' && authType !== 'key') {
      return { success: false, error: '不支持的认证方式' }
    }

    // 应用发起的登录使用独立 ID。重复请求不能抢占已有的手动连接。
    if (
      params.owner &&
      (this.sessions.has(sessionId) ||
        this.outputs.has(sessionId) ||
        this.connectionAttempts.has(sessionId))
    ) {
      return { success: false, error: '连接标识已在使用，请重新连接' }
    }
    this.cancelConnectionAttempt(sessionId)
    if (this.sessions.has(sessionId) || this.outputs.has(sessionId)) {
      this.disconnect(sessionId)
    }
    this.pendingTerminalSizes.delete(sessionId)

    const readyTimeoutMs = timeout ? timeout * 1000 : 20000
    const attempt: SSHConnectionAttempt = { cancelled: false, owner: params.owner }
    this.connectionAttempts.set(sessionId, attempt)
    const isMacOSLocalNetworkTarget =
      process.platform === 'darwin' && isLikelyLocalNetworkHost(host)

    if (isMacOSLocalNetworkTarget) {
      // 主进程日志会进入 `npm run dev` 的终端，便于区分「未触发授权」与「已触发但被拒」。
      console.log(`[MeSSH] 目标是局域网地址，先触发 macOS 本地网络权限预检: ${host}`)
      await triggerLocalNetworkPrivacyAlert(host)
    }

    // 先建立带 TCP keepalive 的底层连接
    let socket: Socket
    try {
      socket = await this.createKeepAliveSocket(
        host,
        port,
        readyTimeoutMs,
        (createdSocket) => {
          attempt.socket = createdSocket
        },
        () => attempt.cancelled || this.connectionAttempts.get(sessionId) !== attempt,
        isMacOSLocalNetworkTarget
          ? MACOS_LOCAL_NETWORK_RETRY_DELAYS_MS
          : TCP_TRANSIENT_RETRY_DELAYS_MS
      )
    } catch (err) {
      const wasCancelled = attempt.cancelled || this.connectionAttempts.get(sessionId) !== attempt
      if (this.connectionAttempts.get(sessionId) === attempt) {
        this.connectionAttempts.delete(sessionId)
      }
      if (wasCancelled) {
        return { success: false, error: '连接已取消' }
      }

      if (isMacOSLocalNetworkTarget) {
        console.warn(
          `[MeSSH] 局域网连接失败 [${host}]:`,
          (err as NodeJS.ErrnoException).code ?? (err as Error).message
        )
      }

      // 局域网目标在 macOS 上多半是「本地网络」权限被拒，给出可执行指引而非裸 errno。
      const localNetworkHint = isMacOSLocalNetworkTarget ? describeLocalNetworkFailure(err) : null

      return { success: false, error: localNetworkHint ?? (err as Error).message }
    }

    if (attempt.cancelled || this.connectionAttempts.get(sessionId) !== attempt) {
      socket.destroy()
      return { success: false, error: '连接已取消' }
    }

    return new Promise((resolve) => {
      const client = new Client()
      attempt.client = client
      let settled = false
      let onStage = params.onStage

      const settle = (result: ConnectResult | Promise<ConnectResult>): void => {
        if (settled) return
        settled = true
        onStage = undefined
        login = undefined
        retryAfterTrust = undefined
        if (this.connectionAttempts.get(sessionId) === attempt) {
          this.dismissHostKeyPrompts(sessionId)
          this.connectionAttempts.delete(sessionId)
        }
        resolve(result)
      }

      let checkingKey = false
      let closedDuringCheck: string | undefined
      let rejection: string | undefined
      let warning: string | undefined
      const ownsAttempt = (): boolean =>
        !attempt.cancelled && this.connectionAttempts.get(sessionId) === attempt
      const failBeforeReady = (error: string): void => {
        if (settled) return
        // 服务器的登录等待期可能比确认框短。保留正在核对的指纹，不能在这里撤掉弹窗。
        if (checkingKey && ownsAttempt()) {
          closedDuringCheck ??= error
          return
        }
        settle({ success: false, error: attempt.cancelled ? '连接已取消' : (rejection ?? error) })
      }

      const checkHostKey = async (
        hostKey: Buffer,
        verify: (permitted: boolean) => void
      ): Promise<void> => {
        checkingKey = true
        let prompted = false
        // 首次握手由连接尝试持有，已连接后的密钥重协商由当前 client 持有。
        const isCurrent = (): boolean =>
          ownsAttempt() || this.sessions.get(sessionId)?.client === client
        const outcome: VerifyHostKeyOutcome = await verifyHostKey({
          knownHostsPath: this.knownHostsPath,
          host,
          port,
          hostKey,
          askUser: (prompt) => {
            if (!isCurrent()) return Promise.resolve('reject')
            onStage?.('等待核对服务器主机指纹')
            if (!isCurrent()) return Promise.resolve('reject')
            prompted = true
            return this.requestHostKeyDecision({ sessionId, ...prompt })
          },
          warn: (message) => console.warn('[MeSSH] ' + message)
        }).catch(() => ({ permitted: false, reason: '主机密钥验证失败，连接已中止' }))
        checkingKey = false
        if (!isCurrent()) {
          failBeforeReady('连接已取消')
          return
        }
        if (!outcome.permitted) rejection = outcome.reason ?? '主机密钥未通过验证'
        if (outcome.saveError) warning = '未能保存主机密钥，下次连接时需要再次核对指纹。'
        if (!closedDuringCheck) {
          verify(outcome.permitted)
          return
        }

        socket.destroy()
        if (retryAfterTrust && prompted && outcome.permitted && !outcome.saveError) {
          // 只在确认并写入后重连一次。新握手仍须核对 known_hosts，不能复用上次的裁决。
          this.connectionAttempts.delete(sessionId)
          settle(retryAfterTrust())
        } else {
          failBeforeReady(warning ?? closedDuringCheck)
        }
      }

      const connectConfig: ConnectConfig = {
        // 通过预创建的 socket 连接，实现 TCP keepalive + SSH keepalive 双层保活
        sock: socket,
        username,
        // 连接超时。额外加上主机密钥确认的等待时间：ssh2 的 readyTimeout 覆盖整个握手，
        // 否则用户还没读完指纹，连接就会被默认 20 秒的超时掐断。
        readyTimeout: readyTimeoutMs + HOST_KEY_PROMPT_TIMEOUT_MS + (params.login ? 180000 : 0),
        // SSH 层心跳保活
        keepaliveInterval: keepaliveInterval ? keepaliveInterval * 1000 : 30000,
        keepaliveCountMax: 3,
        // 主机密钥校验：命中 known_hosts 直接放行，未知或已变更才询问用户。
        // 返回 undefined 表示异步校验，由 verify 回调给出结论。
        hostVerifier: (hostKey: Buffer, verify: (permitted: boolean) => void): void => {
          void checkHostKey(hostKey, verify)
        }
      }

      let login = params.login
      if (login) {
        // 首次由 ssh2 发出标准 none 请求，服务器为这个用户返回可用认证方式。
        connectConfig.authHandler = (methods, partial, next) => {
          if (!login || settled || attempt.cancelled) return
          if (!methods) {
            next('none')
            return
          }
          void login(methods, partial)
            .then((method) => {
              if (!settled && !attempt.cancelled) next(method)
            })
            .catch((error: unknown) => {
              if (settled || attempt.cancelled) return
              settle({
                success: false,
                error: error instanceof Error ? error.message : '登录已取消'
              })
              client.end()
              socket.destroy()
            })
        }
      } else if (authType === 'password') {
        connectConfig.password = password
      } else {
        connectConfig.privateKey = privateKey
        if (passphrase) {
          connectConfig.passphrase = passphrase
        }
      }

      const sessionInfo: SSHSessionInfo = {
        id: sessionId,
        target: { connectionId: params.connectionId, host, port, username },
        owner: params.owner,
        client,
        shell: null,
        connected: false
      }

      client.on('ready', () => {
        if (attempt.cancelled || this.connectionAttempts.get(sessionId) !== attempt) {
          client.end()
          settle({ success: false, error: '连接已取消' })
          return
        }
        sessionInfo.connected = true
        this.sessions.set(sessionId, sessionInfo)
        settle(warning ? { success: true, warning } : { success: true })
      })

      client.on('error', (err) => {
        // 用户拒绝或密钥被吊销时，ssh2 只给出 "Host denied (verification failed)"，
        // 这里换成能说明原因的中文文案。
        const message = rejection ?? err.message

        if (!attempt.cancelled) {
          console.error(`SSH 连接错误 [${sessionId}]:`, err.message)
        }
        if (this.sessions.get(sessionId) === sessionInfo) {
          this.closeTerminal(sessionInfo)
          this.sendToRenderer(`ssh:error:${sessionId}`, message)
          this.notifyShell(sessionInfo, false)
        }
        if (!sessionInfo.connected) {
          failBeforeReady(message)
        }
      })

      client.on('close', () => {
        if (this.sessions.get(sessionId) === sessionInfo) {
          this.finishSession(sessionInfo)
          return
        }
        if (!sessionInfo.connected) {
          failBeforeReady('SSH 连接在握手完成前关闭')
        }
      })

      client.on('end', () => {
        if (!sessionInfo.connected) {
          failBeforeReady('SSH 连接在握手完成前结束')
          return
        }
        sessionInfo.connected = false
        if (this.sessions.get(sessionId) === sessionInfo) {
          this.closeTerminal(sessionInfo)
          this.notifyShell(sessionInfo, false)
          this.pendingTerminalSizes.delete(sessionId)
        }
      })

      try {
        client.connect(connectConfig)
      } catch (err) {
        socket.destroy()
        settle({ success: false, error: (err as Error).message })
      }
    })
  }

  /** 真实登录时的目标快照，不包含口令、密码、私钥或运行对象。 */
  describeSession(sessionId: string): SessionDescription | undefined {
    const session = this.sessions.get(sessionId)
    if (!session) return undefined
    return {
      ...session.target,
      connected: session.connected,
      shellReady: this.hasShell(session),
      inputRevision: session.inputRevision ?? 0,
      pendingInput: !!session.pendingInput
    }
  }

  private hasShell(session: SSHSessionInfo): boolean {
    return (
      session.connected &&
      !!session.input &&
      !!session.shell &&
      !session.shell.destroyed &&
      session.shell.writable !== false
    )
  }

  /** 只观察渲染端触发的 openShell。按已认证连接对象等待，ID 被复用也不会绑定到新 Shell。 */
  waitForShell(sessionId: string, signal?: AbortSignal, timeoutMs = 15_000): Promise<boolean> {
    const session = this.sessions.get(sessionId)
    if (!session?.connected || signal?.aborted) return Promise.resolve(false)
    if (this.hasShell(session)) return Promise.resolve(true)
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647)
      return Promise.resolve(false)
    return new Promise((resolve) => {
      const waiters = this.shellWaiters.get(session) ?? new Set<(ready: boolean) => void>()
      const cancel = (): void => finish(false)
      const timer = setTimeout(cancel, timeoutMs)
      const finish = (ready: boolean): void => {
        if (!waiters.delete(finish)) return
        if (!waiters.size) this.shellWaiters.delete(session)
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
        resolve(ready && this.sessions.get(sessionId) === session && this.hasShell(session))
      }
      waiters.add(finish)
      this.shellWaiters.set(session, waiters)
      signal?.addEventListener('abort', cancel, { once: true })
    })
  }

  private notifyShell(session: SSHSessionInfo, ready: boolean): void {
    const waiters = this.shellWaiters.get(session)
    if (waiters) for (const finish of waiters) finish(ready)
  }

  canRunVisibleCommand(sessionId: string): boolean {
    const session = this.sessions.get(sessionId)
    return !!session && this.hasShell(session) && !!session.input && !session.activeCommand?.active
  }

  hasForegroundCommand(sessionId: string, runId: string): boolean {
    const session = this.sessions.get(sessionId)
    return (
      !!session &&
      session.terminalOwner?.runId === runId &&
      (!!session.terminalOwner.commandRef || !!session.activeCommand?.active)
    )
  }

  /** 控制权长于单条命令：思考、暂停及等待下一步期间都不能混入人工按键。 */
  claimTerminal(sessionId: string, owner: TerminalOwner, allowPending: boolean): boolean {
    const session = this.sessions.get(sessionId)
    if (!session || !this.hasShell(session) || !owner.runId) return false
    if (session.terminalOwner) return session.terminalOwner.runId === owner.runId
    if (session.activeCommand?.active || (!allowPending && session.pendingInput)) return false
    session.terminalOwner = owner
    return true
  }

  releaseTerminal(sessionId: string, runId: string, takenOver: boolean): void {
    const session = this.sessions.get(sessionId)
    if (!session?.terminalOwner || session.terminalOwner.runId !== runId) return
    session.terminalOwner = undefined
    // 模型也可能先于等待输入的工具异常结束，不能遗留仍在吞键的观察器。
    const runner = session.activeCommand
    session.activeCommand = undefined
    if (takenOver) runner?.takeOver()
    else runner?.cancel()
  }

  private closeTerminal(session: SSHSessionInfo): void {
    const owner = session.terminalOwner
    session.terminalOwner = undefined
    session.activeCommand?.dispose()
    session.activeCommand = undefined
    owner?.onDisconnect()
  }

  private setForeground(session: SSHSessionInfo, ref?: string): void {
    const owner = session.terminalOwner
    if (!owner || owner.commandRef === ref) return
    owner.commandRef = ref
    owner.onCommandChange(ref)
  }

  interruptTerminal(sessionId: string, runId: string, commandRef: string): boolean {
    const session = this.sessions.get(sessionId)
    const owner = session?.terminalOwner
    if (
      !session ||
      !owner ||
      owner.runId !== runId ||
      !commandRef ||
      owner.commandRef !== commandRef
    )
      return false
    const runner = session.activeCommand
    // 工具已经返回 running / interactive 时不再收集输出，但仍可中断原前台程序。
    const sent = runner
      ? runner.commandRef === commandRef && runner.interrupt()
      : this.writeTask(session, runId, '\x03')
    if (sent) {
      session.pendingInput = false
      this.setForeground(session)
    }
    return sent
  }

  /**
   * 直接在当前已连接的原生可见终端 PTY 中发送干净命令，命令与实时输出均完整呈现在终端画面上。
   * 同一终端一次只运行一条命令。传入 null 时只等待已有的人工输入提示。
   */
  runVisibleCommand(
    sessionId: string,
    command: string | null,
    options: TerminalCommandOptions & { runId: string }
  ): { done: Promise<TerminalCommandResult> } | undefined {
    const session = this.sessions.get(sessionId)
    if (
      !session?.terminalOwner ||
      session.terminalOwner.runId !== options.runId ||
      session.activeCommand?.active ||
      !this.hasShell(session)
    )
      return
    const runner = new VisibleTerminalRunner(
      command,
      (text) => this.writeTask(session, options.runId, text),
      options
    )
    if (!runner.active) return
    session.activeCommand = runner
    this.setForeground(session, runner.commandRef)
    void runner.done.then(({ state }) => {
      if (session.activeCommand !== runner) return
      session.activeCommand = undefined
      if (
        session.terminalOwner?.commandRef === runner.commandRef &&
        state !== 'running' &&
        state !== 'interactive'
      )
        this.setForeground(session)
    })
    return { done: runner.done }
  }

  /** 持续等待当前可见终端中已启动的前台命令完成或输出增量，不发送任何输入。 */
  waitVisibleCommand(
    sessionId: string,
    options: TerminalCommandOptions & { runId: string }
  ): { done: Promise<TerminalCommandResult> } | undefined {
    const session = this.sessions.get(sessionId)
    if (
      !session?.terminalOwner ||
      session.terminalOwner.runId !== options.runId ||
      session.activeCommand?.active ||
      !this.hasShell(session)
    )
      return
    const runner = new VisibleTerminalRunner(
      null,
      (text) => this.writeTask(session, options.runId, text),
      { ...options, mode: 'observe' }
    )
    if (!runner.active) return
    session.activeCommand = runner
    this.setForeground(session, runner.commandRef)
    void runner.done.then(({ state }) => {
      if (session.activeCommand !== runner) return
      session.activeCommand = undefined
      if (
        session.terminalOwner?.commandRef === runner.commandRef &&
        state !== 'running' &&
        state !== 'interactive'
      )
        this.setForeground(session)
    })
    return { done: runner.done }
  }

  /** 向当前可见终端的前台命令发送单个 Ctrl+C，并等待其退出回到提示符。 */
  interruptVisibleCommand(
    sessionId: string,
    options: TerminalCommandOptions & { runId: string }
  ): { done: Promise<TerminalCommandResult> } | undefined {
    const session = this.sessions.get(sessionId)
    if (
      !session?.terminalOwner ||
      session.terminalOwner.runId !== options.runId ||
      session.activeCommand?.active ||
      !this.hasShell(session)
    )
      return
    const runner = new VisibleTerminalRunner(
      null,
      (text) => this.writeTask(session, options.runId, text),
      { ...options, mode: 'interrupt' }
    )
    if (!runner.active) return
    session.pendingInput = false
    session.activeCommand = runner
    this.setForeground(session, runner.commandRef)
    void runner.done.then(({ state }) => {
      if (session.activeCommand !== runner) return
      session.activeCommand = undefined
      if (session.terminalOwner?.commandRef === runner.commandRef && state !== 'running')
        this.setForeground(session)
    })
    return { done: runner.done }
  }

  /** 向可见终端写入单行文本（不自动回车），用于预填或交互输入。 */
  sendTerminalText(sessionId: string, runId: string, text: string): boolean {
    const session = this.sessions.get(sessionId)
    if (
      !session ||
      !this.hasShell(session) ||
      !session.input ||
      session.activeCommand?.active ||
      !isTerminalCommand(text)
    )
      return false
    if (!this.writeTask(session, runId, text)) return false
    this.setForeground(session)
    session.pendingInput = true
    return true
  }

  /** 向可见终端发送按键或控制序列（如 Ctrl+C、q、Enter、方向键等）。 */
  sendTerminalKey(
    sessionId: string,
    runId: string,
    key: string,
    repeat = 1,
    alternate = false
  ): boolean {
    const session = this.sessions.get(sessionId)
    if (!session || !this.hasShell(session) || !session.input || session.activeCommand?.active)
      return false
    const seq = resolveTerminalKey(key, repeat)
    if (!seq) return false
    if (!this.writeTask(session, runId, seq)) return false
    this.setForeground(session)
    session.pendingInput = !alternate && key !== 'Enter' && key !== 'Ctrl+C'
    return true
  }

  private writeTask(session: SSHSessionInfo, runId: string, text: string): boolean {
    if (
      !session.terminalOwner ||
      session.terminalOwner.runId !== runId ||
      this.sessions.get(session.id) !== session ||
      !this.hasShell(session) ||
      !session.input
    )
      return false
    this.outputs.get(session.id)?.noteInput()
    return session.input.sendTask(text)
  }

  /**
   * 打开 Shell 会话
   */
  async openShell(
    sessionId: string,
    cols: number,
    rows: number
  ): Promise<{ success: boolean; error?: string }> {
    const session = this.sessions.get(sessionId)
    if (!session || !session.connected) {
      return { success: false, error: '未连接' }
    }

    if (session.shell) {
      return { success: true }
    }

    const pendingOpen = this.shellOpenPromises.get(sessionId)
    if (pendingOpen) {
      return pendingOpen
    }

    const openPromise = new Promise<{ success: boolean; error?: string }>((resolve) => {
      const pty: PseudoTtyOptions = {
        cols,
        rows,
        term: 'xterm-256color',
        modes: { OPOST: 1, ONLCR: 1 }
      }
      const attach: ClientCallback = (err, stream) => {
        if (err) {
          if (this.sessions.get(sessionId) === session) {
            this.disconnect(sessionId)
          }
          resolve({ success: false, error: err.message })
          return
        }

        if (this.sessions.get(sessionId) !== session || !session.connected) {
          stream.close()
          resolve({ success: false, error: '连接已关闭' })
          return
        }

        session.shell = stream
        const pendingTerminalSize = this.pendingTerminalSizes.get(sessionId)
        if (pendingTerminalSize) {
          this.pendingTerminalSizes.delete(sessionId)
          stream.setWindow(pendingTerminalSize.rows, pendingTerminalSize.cols, 0, 0)
        }
        const report = (message: string): void => {
          this.sendToRenderer(`ssh:inputError:${sessionId}`, message)
        }
        session.input = new TerminalInputFlow(stream, (message) => {
          session.activeCommand?.inputFailed()
          report(message)
        })
        const output = new TerminalOutputPump(
          stream,
          (frame) => {
            if (
              !session.activeCommand &&
              session.terminalOwner?.commandRef &&
              returnedToShell(frame.data)
            )
              this.setForeground(session)
            session.activeCommand?.observe(frame.data)
            if (!this.sendToRenderer(`ssh:data:${sessionId}`, frame)) this.disconnect(sessionId)
          },
          report,
          () => {
            if (this.outputs.get(sessionId) !== output) return
            this.outputs.delete(sessionId)
            this.sendToRenderer(`ssh:closed:${sessionId}`, null)
          }
        )
        this.outputs.set(sessionId, output)
        stream.once('close', () => {
          if (this.sessions.get(sessionId) !== session) return
          this.finishSession(session)
          session.client.end()
        })

        this.notifyShell(session, true)
        resolve({ success: true })
      }

      // 默认附带 C.UTF-8，避免最小化 Linux/Debian 服务端回落到 LANG=C 导致 nano 等交互编辑器粘贴中文乱码；
      // ssh2 的 env 请求为单向发送，服务端未开启 AcceptEnv 时会静默忽略，不影响建连。
      session.client.shell(pty, { env: { LANG: 'C.UTF-8' } }, attach)
    }).catch((error: unknown) => {
      if (this.sessions.get(sessionId) === session) this.disconnect(sessionId)
      return { success: false, error: error instanceof Error ? error.message : '打开 Shell 失败' }
    })

    this.shellOpenPromises.set(sessionId, openPromise)
    void openPromise.finally(() => {
      if (this.shellOpenPromises.get(sessionId) === openPromise) {
        this.shellOpenPromises.delete(sessionId)
      }
    })
    return openPromise
  }

  /**
   * 向 Shell 发送数据（用户输入）
   */
  sendData(
    sessionId: string,
    data: string,
    source: 'input' | 'reply' = 'input',
    inputId?: string
  ): void {
    const session = this.sessions.get(sessionId)
    if (!session?.connected || !session.input || typeof data !== 'string' || !data) return
    if (source !== 'reply' || !isTerminalReply(data)) {
      const owner = session.terminalOwner
      const command = session.activeCommand
      if (owner) {
        // 锁内按键直接丢弃，不触发接管、递增输入代次或排队。旧的应答不能进入下一轮提示。
        if (
          !inputId ||
          inputId !== owner.inputId() ||
          !command?.waitingForInput ||
          !isTerminalAnswer(data)
        )
          return
        // PTY 可能把 CR 和 LF 分别解析为回车，一轮应答只能提交一次。
        if (data === '\r\n') data = '\r'
        if (data === '\r' || data === '\n') command.submitted()
      } else if (inputId !== undefined || command?.active) return
      // 只保留输入代次和提交状态，防止异步核对期间将查询拼进用户未提交的命令。
      session.inputRevision = (session.inputRevision ?? 0) + 1
      session.pendingInput = !data.endsWith('\r') && !data.endsWith('\n') && !data.endsWith('\x03')
    }
    this.outputs.get(sessionId)?.noteInput()
    session.input.send(data)
  }

  ackOutput(sessionId: string, generation: number, seq: number): void {
    this.outputs.get(sessionId)?.acknowledge(generation, seq)
  }

  getConnectionCount(): number {
    let count = 0
    for (const session of this.sessions.values()) {
      if (session.connected) count++
    }
    return count
  }

  private finishSession(session: SSHSessionInfo): void {
    const sessionId = session.id
    this.closeTerminal(session)
    this.notifyShell(session, false)
    this.dismissHostKeyPrompts(sessionId)
    this.sessions.delete(sessionId)
    this.notifySessionEnded(sessionId)
    this.pendingTerminalSizes.delete(sessionId)
    this.shellOpenPromises.delete(sessionId)
    session.connected = false
    session.input?.dispose()
    session.shell = null
    const output = this.outputs.get(sessionId)
    if (output) output.finish()
    else this.sendToRenderer(`ssh:closed:${sessionId}`, null)
  }

  /**
   * 调整终端大小
   */
  resize(sessionId: string, cols: number, rows: number): void {
    const session = this.sessions.get(sessionId)
    if (!session || !session.connected) return

    if (session.shell) {
      session.shell.setWindow(rows, cols, 0, 0)
      return
    }

    this.pendingTerminalSizes.set(sessionId, { cols, rows })
  }

  /**
   * 断开连接
   */
  disconnect(sessionId: string, owner?: symbol): void {
    if (
      owner &&
      this.connectionAttempts.get(sessionId)?.owner !== owner &&
      this.sessions.get(sessionId)?.owner !== owner
    )
      return
    this.cancelConnectionAttempt(sessionId)
    this.dismissHostKeyPrompts(sessionId)
    this.pendingTerminalSizes.delete(sessionId)
    this.shellOpenPromises.delete(sessionId)
    this.outputs.get(sessionId)?.dispose()
    this.outputs.delete(sessionId)
    const session = this.sessions.get(sessionId)
    if (session) {
      this.notifyShell(session, false)
      session.connected = false
      this.sessions.delete(sessionId)
      this.notifySessionEnded(sessionId)
      this.closeTerminal(session)
      session.input?.dispose()
      // 先关闭 SFTP 子系统
      const ext = session as SSHSessionInfoExt
      ext.sftpOpenId = undefined
      ext.sftpOpenPromise = undefined
      if (ext.sftp) {
        ext.sftp.end()
        ext.sftp = undefined
      }
      if (session.shell) {
        session.shell.close()
        session.shell = null
      }
      session.client.end()
    }
  }

  /**
   * 断开所有连接
   */
  disconnectAll(): void {
    for (const sessionId of [...this.connectionAttempts.keys()]) {
      this.cancelConnectionAttempt(sessionId)
    }
    for (const sessionId of this.sessions.keys()) {
      this.disconnect(sessionId)
    }
    for (const output of this.outputs.values()) output.dispose()
    this.outputs.clear()
    this.pendingTerminalSizes.clear()
  }

  /**
   * 仅断开 SFTP 子系统（保留 SSH 连接和 Shell）
   */
  sftpDisconnect(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (session) {
      const ext = session as SSHSessionInfoExt
      ext.sftpOpenId = undefined
      ext.sftpOpenPromise = undefined
      if (ext.sftp) {
        ext.sftp.end()
        ext.sftp = undefined
      }
    }
  }

  // ===== SFTP 功能 =====

  /**
   * 获取 SFTP 对象（懒初始化，挂在 session 上复用）
   */
  private getSftp(sessionId: string): Promise<SFTPWrapper> {
    const session = this.sessions.get(sessionId)
    if (!session || !session.connected) {
      return Promise.reject(new Error('未连接'))
    }

    const ext = session as SSHSessionInfoExt

    // 已有 SFTP 对象或正在初始化的 Channel 直接复用。
    if (ext.sftp) {
      return Promise.resolve(ext.sftp)
    }
    if (ext.sftpOpenPromise) {
      return ext.sftpOpenPromise
    }

    const openId = Symbol(sessionId)
    const openPromise = new Promise<SFTPWrapper>((resolve, reject) => {
      session.client.sftp((err, sftp) => {
        if (err) {
          reject(err)
          return
        }

        if (
          this.sessions.get(sessionId) !== session ||
          !session.connected ||
          ext.sftpOpenId !== openId
        ) {
          sftp.end()
          reject(new Error('连接已关闭'))
          return
        }

        ext.sftp = sftp
        ext.sftpToken = Symbol(sessionId)
        // SFTP 子系统可能独立于 SSH 终端关闭，旧 Channel 的迟到 close 不得清理新连接。
        sftp.once?.('close', () => {
          if (ext.sftp === sftp) {
            ext.sftp = undefined
            ext.sftpToken = undefined
          }
        })
        resolve(sftp)
      })
    })

    ext.sftpOpenId = openId
    ext.sftpOpenPromise = openPromise
    const clearPending = (): void => {
      if (ext.sftpOpenId === openId) {
        ext.sftpOpenId = undefined
        ext.sftpOpenPromise = undefined
      }
    }
    void openPromise.then(clearPending, clearPending)
    return openPromise
  }

  /**
   * 解析文件管理的起始目录：登录用户的主目录。
   *
   * 用 SFTP 服务端的 `realpath('.')`：sshd 启动子系统前会 chdir 到用户主目录
   * （chroot 场景则是 chroot 根），因此 `.` 的绝对路径即该用户可见的主目录。
   * 任何异常都退回根目录，文件管理仍可用。
   */
  async sftpHome(sessionId: string): Promise<string> {
    try {
      const sftp = await this.getSftp(sessionId)
      const realPath = await new Promise<string>((resolve, reject) => {
        sftp.realpath('.', (err, absPath) => {
          if (err) reject(err)
          else resolve(absPath)
        })
      })
      return resolveSftpHomePath(realPath)
    } catch (err) {
      console.warn('[MeSSH] 无法解析远端主目录，回退到根目录:', (err as Error).message)
      return SFTP_FALLBACK_PATH
    }
  }

  /** 绑定已打开的 SFTP 通道。重连或关闭后同名的 SSH 会话也不能继承原文件操作。 */
  sftpToken(sessionId: string): symbol | undefined {
    const session = this.sessions.get(sessionId) as SSHSessionInfoExt | undefined
    return session?.connected && session.sftp ? session.sftpToken : undefined
  }

  /**
   * 列出远端目录
   */
  async sftpList(
    sessionId: string,
    remotePath: string
  ): Promise<{ success: boolean; data?: SftpFileItem[]; error?: string }> {
    try {
      const sftp = await this.getSftp(sessionId)
      return new Promise((resolve) => {
        sftp.readdir(remotePath, (err, list) => {
          if (err) {
            resolve({ success: false, error: err.message })
            return
          }
          const items: SftpFileItem[] = list.map((item) => ({
            name: item.filename,
            path: remotePath === '/' ? `/${item.filename}` : `${remotePath}/${item.filename}`,
            isDirectory: item.attrs.isDirectory(),
            size: item.attrs.size,
            modifyTime: item.attrs.mtime * 1000,
            permissions: item.attrs.mode
          }))
          // 目录在前、文件在后，同类按名称排序
          items.sort((a, b) => {
            if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
            return a.name.localeCompare(b.name)
          })
          resolve({ success: true, data: items })
        })
      })
    } catch (err) {
      return { success: false, error: (err as Error).message }
    }
  }

  /**
   * 下载远端文件到本地（带进度回调）
   */
  async sftpDownload(
    sessionId: string,
    remotePath: string,
    localPath: string,
    fileName: string,
    progress?: (transferred: number, total: number) => void
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const sftp = await this.getSftp(sessionId)
      // 先获取文件大小用于计算百分比
      const stats = await new Promise<{ size: number }>((resolve, reject) => {
        sftp.stat(remotePath, (err, s) => {
          if (err) reject(err)
          else resolve({ size: s.size })
        })
      })
      const totalSize = stats.size

      return new Promise((resolve) => {
        sftp.fastGet(
          remotePath,
          localPath,
          {
            step: (transferred: number, _chunk: number, total: number) => {
              progress?.(transferred, total)
              const percent = totalSize > 0 ? Math.round((transferred / total) * 100) : 0
              this.sendToRenderer('sftp:progress', {
                sessionId,
                fileName,
                type: 'download',
                percent,
                transferred,
                total
              })
            }
          },
          (err) => {
            if (err) {
              resolve({ success: false, error: err.message })
            } else {
              resolve({ success: true })
            }
          }
        )
      })
    } catch (err) {
      return { success: false, error: (err as Error).message }
    }
  }

  /**
   * 上传本地文件到远端（带进度回调）
   */
  async sftpUpload(
    sessionId: string,
    localPath: string,
    remotePath: string,
    fileName: string,
    progress?: (transferred: number, total: number) => void
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const sftp = await this.getSftp(sessionId)
      return new Promise((resolve) => {
        sftp.fastPut(
          localPath,
          remotePath,
          {
            step: (transferred: number, _chunk: number, total: number) => {
              progress?.(transferred, total)
              const percent = total > 0 ? Math.round((transferred / total) * 100) : 0
              this.sendToRenderer('sftp:progress', {
                sessionId,
                fileName,
                type: 'upload',
                percent,
                transferred,
                total
              })
            }
          },
          (err) => {
            if (err) {
              resolve({ success: false, error: err.message })
            } else {
              resolve({ success: true })
            }
          }
        )
      })
    } catch (err) {
      return { success: false, error: (err as Error).message }
    }
  }

  /**
   * 创建远端目录
   */
  async sftpMkdir(
    sessionId: string,
    remotePath: string
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const sftp = await this.getSftp(sessionId)
      return new Promise((resolve) => {
        sftp.mkdir(remotePath, (err) => {
          if (err) {
            resolve({ success: false, error: err.message })
          } else {
            resolve({ success: true })
          }
        })
      })
    } catch (err) {
      return { success: false, error: (err as Error).message }
    }
  }

  /**
   * 删除远端文件
   */
  async sftpDelete(
    sessionId: string,
    remotePath: string,
    isDirectory: boolean
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const sftp = await this.getSftp(sessionId)
      return new Promise((resolve) => {
        const cb = (err?: Error | null): void => {
          if (err) {
            resolve({ success: false, error: err.message })
          } else {
            resolve({ success: true })
          }
        }
        if (isDirectory) {
          sftp.rmdir(remotePath, cb)
        } else {
          sftp.unlink(remotePath, cb)
        }
      })
    } catch (err) {
      return { success: false, error: (err as Error).message }
    }
  }

  /**
   * 向渲染进程发送消息
   */
  private sendToRenderer(channel: string, data: unknown): boolean {
    const window = this.mainWindow
    if (!window || window.isDestroyed() || window.webContents.isDestroyed?.()) return false
    window.webContents.send(channel, data)
    return true
  }
}

// 单例导出
export const sshService = new SSHService()
