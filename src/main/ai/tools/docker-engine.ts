import { setTimeout as delay } from 'node:timers/promises'
import type { TerminalCommandResult } from '../../services/terminal-commands'
import {
  DOCKER_CONTEXT,
  dockerDaemon,
  dockerList,
  dockerInspect,
  dockerRestart,
  parseDockerContext,
  parseDockerDaemon,
  parseDockerList,
  parseDockerInspect,
  parseDockerRestart,
  sameDockerTarget,
  DockerProtocolError,
  type DockerContainer,
  type DockerTarget,
  type DockerState
} from './docker-protocol'
import { canWrite, type BoundTerminal } from './terminal-target'
import type { ActionContext } from './registry'

export class DockerStop extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
  }
}

export function dockerError(error: unknown): DockerStop {
  if (error instanceof DockerStop) return error
  if (error instanceof DockerProtocolError) return new DockerStop(error.code, error.message)
  return new DockerStop('DOCKER_UNKNOWN', '无法确认 Docker 返回结果。请在终端核对。')
}

export function isRestartable(state: DockerState): boolean {
  return state.state === 'running' && state.running && !state.paused && !state.restarting
}

export interface Verification {
  status: 'ok' | 'failed' | 'unknown'
  summary: string
  state?: string
  health?: string
  startedAt?: string
}

/** 仅通过已批准的可见 PTY 调用本模块生成的固定命令。业务操作禁止自动重发。 */
export class DockerEngine {
  constructor(
    readonly ctx: ActionContext,
    readonly terminal: BoundTerminal
  ) {}

  private async send(command: string, timeoutMs = 15_000): Promise<TerminalCommandResult> {
    const { ctx, terminal } = this
    if (!terminal.shell || !(await canWrite(ctx, terminal)))
      throw new DockerStop('TERMINAL_BUSY', '终端已切换、被接管或不再空闲。')
    ctx.signal.throwIfAborted()
    const pending = terminal.shell.run(command, {
      signal: ctx.signal,
      timeoutMs,
      outputLimit: 256 * 1024
    })
    const ref = terminal.shell.commandRef
    if (ref) ctx.interrupt?.(() => terminal.shell?.interrupt(ref) ?? false)
    try {
      return await pending
    } finally {
      if (ref) ctx.interrupt?.()
    }
  }

  async target(expected?: DockerTarget): Promise<DockerTarget> {
    const context = parseDockerContext(await this.send(DOCKER_CONTEXT))
    if (expected && (context.endpoint !== expected.endpoint || context.name !== expected.name))
      throw new DockerStop('DOCKER_CHANGED', 'Docker 上下文已变化，请重新盘点。')
    const target = parseDockerDaemon(await this.send(dockerDaemon(context)), context)
    if (expected && !sameDockerTarget(expected, target))
      throw new DockerStop('DOCKER_CHANGED', 'Docker 引擎已变化，请重新盘点。')
    return target
  }

  async list(target: DockerTarget): Promise<DockerContainer[]> {
    return parseDockerList(await this.send(dockerList(target)), target)
  }
  async inspect(target: DockerTarget, id: string): Promise<DockerState> {
    return parseDockerInspect(await this.send(dockerInspect(target, id)), target, id)
  }
  async restart(target: DockerTarget, id: string): Promise<void> {
    parseDockerRestart(await this.send(dockerRestart(target, id), 120_000), target, id)
  }

  async unchanged(target: DockerTarget, before: DockerState): Promise<void> {
    const fresh = await this.inspect(target, before.id)
    if (fresh.name !== before.name || fresh.startedAt !== before.startedAt || !isRestartable(fresh))
      throw new DockerStop('DOCKER_CHANGED', '容器已改名、重建、停止或重启。请重新盘点。')
  }

  /** 反复核查只读状态。运行中不等于重启过，更不等于通过健康检查。 */
  async verify(
    target: DockerTarget,
    before: DockerState,
    timeoutMs: number
  ): Promise<Verification> {
    const deadline = Date.now() + timeoutMs
    await this.target(target)
    for (;;) {
      const next = await this.inspect(target, before.id)
      const fields = { state: next.state, health: next.health, startedAt: next.startedAt }
      if (next.name !== before.name)
        return { ...fields, status: 'unknown', summary: '容器身份已变化' }
      if (next.startedAt === before.startedAt)
        return { ...fields, status: 'unknown', summary: '启动时间未变化，无法确认已重启' }
      if (!isRestartable(next)) return { ...fields, status: 'failed', summary: '容器未正常运行' }
      if (next.health === 'healthy')
        return { ...fields, status: 'ok', summary: '已重启，健康检查通过' }
      if (next.health === 'none')
        return { ...fields, status: 'ok', summary: '已重新运行，未配置健康检查，业务健康未验证' }
      if (next.health === 'unhealthy')
        return { ...fields, status: 'failed', summary: '健康检查未通过' }
      const remaining = deadline - Date.now()
      if (remaining <= 0)
        return { ...fields, status: 'unknown', summary: '已重新运行，健康检查等待超时' }
      await delay(Math.min(remaining, 1200), undefined, { signal: this.ctx.signal })
    }
  }
}
