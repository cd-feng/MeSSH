import { stripVTControlCharacters } from 'node:util'
import type { TerminalCommandResult } from '../../services/terminal-commands'

export interface DockerContext {
  name: string
  endpoint: string
}
export interface DockerTarget extends DockerContext {
  daemonId: string
}
const states = ['running', 'exited', 'paused', 'restarting', 'dead', 'created', 'removing'] as const
const healthStates = ['none', 'starting', 'healthy', 'unhealthy'] as const
export interface DockerContainer {
  id: string
  name: string
  state: (typeof states)[number]
}
export interface DockerState extends DockerContainer {
  startedAt: string
  running: boolean
  paused: boolean
  restarting: boolean
  health: (typeof healthStates)[number]
}

/** 仅提供可向用户或模型展示的固定文案，禁止拼入终端原文。 */
const messages = {
  DOCKER_REMOTE: '当前 Docker 上下文没有使用本机 Unix 套接字，已停止。',
  DOCKER_UNAVAILABLE: 'Docker 命令不可用或无法连接 Docker 服务。',
  DOCKER_DENIED: '当前用户没有访问 Docker 服务的权限。',
  DOCKER_NOT_FOUND: '目标容器已不存在，请重新盘点。',
  DOCKER_OUTPUT: '无法核对 Docker 返回的信息，已停止。',
  DOCKER_TRUNCATED: 'Docker 返回的信息不完整，请缩小范围后重新盘点。',
  DOCKER_CHANGED: 'Docker 上下文、服务或容器已发生变化，请重新盘点。',
  DOCKER_FAILED: 'Docker 操作失败，请在终端核对原因。',
  DOCKER_UNKNOWN: '无法确认 Docker 操作结果，请先检查状态，不要重复提交。',
  CANCELLED: 'Docker 操作已取消。'
}

export class DockerProtocolError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code])
    this.name = 'DockerProtocolError'
  }
}

const containerId = /^[0-9a-f]{64}$/
const resourceName = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/
// 当前 Engine 使用 UUID，旧版使用分组 ID。仅接受完整且能安全嵌入固定命令的形式。
const daemonId =
  /^(?:[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}|[a-f\d]{64}|(?:[A-Z0-9]{4}:){11}[A-Z0-9]{4})$/

function checkContext(context: DockerContext): void {
  const { name, endpoint } = context
  if (typeof name !== 'string' || !resourceName.test(name))
    throw new DockerProtocolError('DOCKER_OUTPUT')
  if (
    typeof endpoint !== 'string' ||
    !/^unix:\/\/\/[A-Za-z0-9_./-]{1,511}$/.test(endpoint) ||
    endpoint
      .slice('unix:///'.length)
      .split('/')
      .some((part) => !part || part === '.' || part === '..')
  ) {
    throw new DockerProtocolError('DOCKER_REMOTE')
  }
}

function checkTarget(target: DockerTarget): void {
  checkContext(target)
  if (typeof target.daemonId !== 'string' || !daemonId.test(target.daemonId)) {
    throw new DockerProtocolError('DOCKER_OUTPUT')
  }
}

function checkId(id: string): void {
  if (typeof id !== 'string' || !containerId.test(id))
    throw new DockerProtocolError('DOCKER_OUTPUT')
}

/** 先读取 Docker CLI 解析的当前上下文，仅查询本地元数据。后续命令显式绑定批准的 Unix socket。 */
export const DOCKER_CONTEXT =
  "command docker context inspect --format '{{.Name}}|{{.Endpoints.docker.Host}}'"

function cli(context: DockerContext): string {
  checkContext(context)
  return "command docker -H '" + context.endpoint + "'"
}

export function dockerDaemon(context: DockerContext): string {
  return cli(context) + " info --format '{{.ID}}'"
}

export function dockerList(target: DockerTarget): string {
  checkTarget(target)
  return cli(target) + " ps --all --no-trunc --format '{{.ID}}|{{.Names}}|{{.State}}'"
}

export function dockerInspect(target: DockerTarget, id: string): string {
  checkTarget(target)
  checkId(id)
  // 使用 Go 结构体的 .ID，否则 Docker 可能回退到原始 JSON 并在无 Health 字段时失败。
  return (
    cli(target) +
    " container inspect --format '{{.ID}}|{{.Name}}|{{.State.Status}}|{{.State.StartedAt}}|{{.State.Running}}|{{.State.Paused}}|{{.State.Restarting}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' " +
    id
  )
}

export function dockerRestart(target: DockerTarget, id: string): string {
  checkTarget(target)
  checkId(id)
  // 盘点后仍可能切换引擎或由第三方停机。尽量贴近写入再次确认完整 ID 和运行状态。
  const context = `"$(${DOCKER_CONTEXT})" == '${target.name}|${target.endpoint}'`
  const daemon = `"$(${dockerDaemon(target)})" == '${target.daemonId}'`
  const running = `"$(${cli(target)} container inspect -f '{{.ID}}|{{.State.Status}}' ${id})" == '${id}|running'`
  return `[[ ${context} && ${daemon} && ${running} ]] && ${cli(target)} container restart ${id}`
}

export function sameDockerTarget(a: DockerTarget, b: DockerTarget): boolean {
  return a.name === b.name && a.endpoint === b.endpoint && a.daemonId === b.daemonId
}

function commandLines(result: TerminalCommandResult, command: string, mutation = false): string[] {
  if (result.status === 'cancelled') throw new DockerProtocolError('CANCELLED')
  if (result.status === 'unknown' || result.exitCode === undefined)
    throw new DockerProtocolError('DOCKER_UNKNOWN')
  if (result.truncated)
    throw new DockerProtocolError(mutation ? 'DOCKER_UNKNOWN' : 'DOCKER_TRUNCATED')
  const body = stripVTControlCharacters(result.output).replaceAll('\r\n', '\n')
  const lines = body.split('\n').filter((line) => line.length > 0)
  // PS0 一般已隔离终端回显。兼容另有一行完整回显的 PTY，绝不忽略任意前缀或其它输出。
  if (lines[0] === command || lines[0] === '$ ' + command || lines[0] === '# ' + command)
    lines.shift()
  if (result.exitCode !== 0 || result.status !== 'ok') {
    if (
      /permission denied|access denied|not authorized|operation not permitted|权限不足|权限不够|拒绝访问/i.test(
        body
      )
    )
      throw new DockerProtocolError('DOCKER_DENIED')
    if (
      result.exitCode === 127 ||
      /command not found|cannot connect to the docker daemon|failed to connect to the docker|is the docker daemon running|connection refused|找不到命令/i.test(
        body
      )
    ) {
      throw new DockerProtocolError('DOCKER_UNAVAILABLE')
    }
    if (/no such (?:container|object)|container .+ not found|容器不存在/i.test(body))
      throw new DockerProtocolError('DOCKER_NOT_FOUND')
    if (mutation && !lines.length && result.exitCode === 1)
      throw new DockerProtocolError('DOCKER_CHANGED')
    throw new DockerProtocolError('DOCKER_FAILED')
  }
  return lines
}

function single(result: TerminalCommandResult, command: string): string {
  const rows = commandLines(result, command)
  if (rows.length !== 1) throw new DockerProtocolError('DOCKER_OUTPUT')
  return rows[0]
}

export function parseDockerContext(result: TerminalCommandResult): DockerContext {
  const fields = single(result, DOCKER_CONTEXT).split('|')
  if (fields.length !== 2) throw new DockerProtocolError('DOCKER_OUTPUT')
  const context = { name: fields[0], endpoint: fields[1] }
  checkContext(context)
  return context
}

export function parseDockerDaemon(
  result: TerminalCommandResult,
  context: DockerContext
): DockerTarget {
  const target = { ...context, daemonId: single(result, dockerDaemon(context)) }
  checkTarget(target)
  return target
}

function container(id: string, name: string, state: string): DockerContainer {
  if (
    !containerId.test(id) ||
    !resourceName.test(name) ||
    !states.some((value) => value === state)
  ) {
    throw new DockerProtocolError('DOCKER_OUTPUT')
  }
  return { id, name, state: state as DockerContainer['state'] }
}

/** --no-trunc 还会列出旧式链接，例如 api,db/api。只取唯一的顶层名字。 */
function containerName(value: string): string {
  const names = value.split(',')
  const primary = names.filter((name) => !name.includes('/'))
  if (
    primary.length !== 1 ||
    names.some((name) => name.split('/').some((part) => !resourceName.test(part)))
  ) {
    throw new DockerProtocolError('DOCKER_OUTPUT')
  }
  return primary[0]
}

export function parseDockerList(
  result: TerminalCommandResult,
  target: DockerTarget
): DockerContainer[] {
  const ids = new Set<string>()
  const names = new Set<string>()
  return commandLines(result, dockerList(target)).map((row) => {
    const fields = row.split('|')
    if (fields.length !== 3) throw new DockerProtocolError('DOCKER_OUTPUT')
    const item = container(fields[0], containerName(fields[1]), fields[2])
    if (ids.has(item.id) || names.has(item.name)) throw new DockerProtocolError('DOCKER_OUTPUT')
    ids.add(item.id)
    names.add(item.name)
    return item
  })
}

function timestamp(value: string): boolean {
  // 保留 RFC3339Nano 原文，启动时间可能只有纳秒部分不同。
  if (
    !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(
      value
    ) ||
    !Number.isFinite(Date.parse(value))
  )
    return false
  const date = value.slice(0, 10)
  return new Date(date).toISOString().slice(0, 10) === date
}

export function parseDockerInspect(
  result: TerminalCommandResult,
  target: DockerTarget,
  id: string
): DockerState {
  const fields = single(result, dockerInspect(target, id)).split('|')
  if (fields.length !== 8) throw new DockerProtocolError('DOCKER_OUTPUT')
  const [actual, name, state, startedAt, running, paused, restarting, health] = fields
  const metadata = container(actual, name.replace(/^\//, ''), state)
  if (actual !== id) throw new DockerProtocolError('DOCKER_CHANGED')
  if (
    !timestamp(startedAt) ||
    !healthStates.some((h) => h === health) ||
    ![running, paused, restarting].every((value) => value === 'true' || value === 'false') ||
    (running === 'true' && !['running', 'paused', 'restarting'].includes(state)) ||
    (state === 'running' && (running !== 'true' || startedAt.startsWith('0001-'))) ||
    (paused === 'true') !== (state === 'paused') ||
    (restarting === 'true') !== (state === 'restarting')
  ) {
    throw new DockerProtocolError('DOCKER_OUTPUT')
  }
  return {
    ...metadata,
    startedAt,
    running: running === 'true',
    paused: paused === 'true',
    restarting: restarting === 'true',
    health: health as DockerState['health']
  }
}

export function parseDockerRestart(
  result: TerminalCommandResult,
  target: DockerTarget,
  id: string
): void {
  const rows = commandLines(result, dockerRestart(target, id), true)
  if (rows.length !== 1 || rows[0] !== id) throw new DockerProtocolError('DOCKER_UNKNOWN')
}
