import { describe, expect, it } from 'vitest'
import { isTerminalCommand, type TerminalCommandResult } from '../../services/terminal-commands'
import {
  DOCKER_CONTEXT,
  dockerDaemon,
  dockerInspect,
  dockerList,
  DockerProtocolError,
  dockerRestart,
  parseDockerContext,
  parseDockerDaemon,
  parseDockerInspect,
  parseDockerList,
  parseDockerRestart,
  sameDockerTarget
} from './docker-protocol'

// 纯协议夹具。绝不查找 Docker 可执行文件、访问用户上下文或真实套接字。
const context = { name: 'default', endpoint: 'unix:///var/run/docker.sock' }
const target = { ...context, daemonId: '3fe036f8-4bf4-49ed-8ade-e62bc352ca49' }
const id = 'da'.repeat(32)
const other = 'be'.repeat(32)
const started = '2026-12-27T04:03:02.001234567Z'
const info = [id, '/api', 'running', started, 'true', 'false', 'false', 'healthy'].join('|')
const row = id + '|api|running'

function result(
  output: string,
  changes: Partial<TerminalCommandResult> = {}
): TerminalCommandResult {
  return { output, status: 'ok', commandRef: 'fixture', exitCode: 0, truncated: false, ...changes }
}

function rejects(code: string, action: () => unknown): void {
  let actual: unknown
  try {
    action()
  } catch (error) {
    actual = error
  }
  expect(actual).toBeInstanceOf(DockerProtocolError)
  expect(actual).toMatchObject({ code })
  expect(String(actual)).not.toMatch(/fixture-private|untrusted-host|access_token/)
}

describe('Docker CLI 固定命令', () => {
  it('先看本地元数据，再固定套接字。读取仅包含必要字段，重启命令再次检查上下文和引擎', () => {
    expect(DOCKER_CONTEXT).toBe(
      "command docker context inspect --format '{{.Name}}|{{.Endpoints.docker.Host}}'"
    )
    const prefix = "command docker -H 'unix:///var/run/docker.sock'"
    expect(dockerDaemon(context)).toBe(prefix + " info --format '{{.ID}}'")
    expect(dockerList(target)).toBe(
      prefix + " ps --all --no-trunc --format '{{.ID}}|{{.Names}}|{{.State}}'"
    )
    const inspect = dockerInspect(target, id)
    expect(inspect).toContain(prefix + ' container inspect --format ')
    for (const field of [
      '.ID',
      '.Name',
      '.State.Status',
      '.State.StartedAt',
      '.State.Running',
      '.State.Paused',
      '.State.Restarting',
      '.State.Health.Status'
    ]) {
      expect(inspect).toContain('{{' + field + '}}')
    }
    for (const query of [DOCKER_CONTEXT, dockerDaemon(context), dockerList(target), inspect]) {
      expect(isTerminalCommand(query)).toBe(true)
      expect(query).not.toMatch(/restart |\.Env|\.Config|json |\.Log|sudo|\r|\n/)
    }
    const restart = dockerRestart(target, id)
    expect(restart).toContain('$(command docker context inspect')
    expect(restart).toContain('default|' + context.endpoint)
    expect(restart).toContain('$(' + dockerDaemon(target) + ')')
    expect(restart).toContain(target.daemonId)
    expect(restart).toContain("container inspect -f '{{.ID}}|{{.State.Status}}' " + id)
    expect(restart).toContain("== '" + id + "|running'")
    expect(restart.endsWith(']] && ' + prefix + ' container restart ' + id)).toBe(true)
    expect(isTerminalCommand(restart)).toBe(true)
  })

  it.each([
    'unix:///tmp/messh/engine.sock',
    'unix:///run/user/1000/docker.sock',
    'unix:///home/test/.docker/desktop/docker.sock'
  ])('允许用户显式指定的本机 Unix 套接字 %s', (endpoint) => {
    const parsed = parseDockerContext(result('desktop-linux|' + endpoint + '\r\n'))
    const actual = parseDockerDaemon(result(target.daemonId), parsed)
    expect(actual).toEqual({ ...target, name: 'desktop-linux', endpoint })
    expect(dockerRestart(actual, id)).toContain("docker -H '" + endpoint + "'")
    expect(sameDockerTarget(target, actual)).toBe(false)
  })
  it.each([
    'tcp://untrusted-host:2376',
    'ssh://untrusted-host',
    'npipe:////./pipe/docker_engine',
    'unix://tmp/remote.sock',
    'unix:///tmp/a/../docker.sock',
    "unix:///tmp/a'b",
    'unix:///tmp/$(invalid)',
    'unix:///tmp/socket?access_token=fixture-private',
    'unix:///tmp/a b.sock',
    ''
  ])('拒绝非本机端点或有歧义的路径 %#', (endpoint) => {
    rejects('DOCKER_REMOTE', () => parseDockerContext(result('default|' + endpoint)))
    rejects('DOCKER_REMOTE', () => dockerDaemon({ ...target, endpoint }))
    rejects('DOCKER_REMOTE', () => dockerRestart({ ...target, endpoint }, id))
  })
  it.each([
    'fixture-private',
    'api',
    id.slice(1),
    id + '0',
    id + '\n',
    id.toUpperCase(),
    id + ';echo test',
    '-v',
    undefined
  ])('禁止按名称、截断或非规范 ID 生成命令 %#', (candidate) => {
    rejects('DOCKER_OUTPUT', () => dockerInspect(target, candidate as string))
    rejects('DOCKER_OUTPUT', () => dockerRestart(target, candidate as string))
  })
  it('校验 daemon 的 UUID、旧分组 ID 和 Docker Engine 完整标识，拒绝缺失及混合输出', () => {
    for (const daemonId of [target.daemonId, 'AABC:'.repeat(11) + 'F123', 'f'.repeat(64)]) {
      expect(parseDockerDaemon(result(daemonId + '\r\n'), context)).toEqual({ ...target, daemonId })
    }
    for (const value of [
      '',
      'none',
      '<no value>',
      'fixture-private',
      'id;cmd',
      target.daemonId + '\r\n' + id
    ]) {
      rejects('DOCKER_OUTPUT', () => parseDockerDaemon(result(value), context))
      rejects('DOCKER_OUTPUT', () => dockerRestart({ ...target, daemonId: value }, id))
    }
    rejects('DOCKER_OUTPUT', () => dockerRestart({ ...target, name: 'wrong\nname' }, id))
    expect(sameDockerTarget(target, { ...target })).toBe(true)
    expect(sameDockerTarget(target, { ...target, name: 'another' })).toBe(false)
    expect(sameDockerTarget(target, { ...target, daemonId: 'f'.repeat(64) })).toBe(false)
  })
})

describe('Docker 盘点与复核', () => {
  it('解析 CRLF、ANSI 样式及完整终端回显，不把空清单误当成失败', () => {
    const contextual =
      '$ ' + DOCKER_CONTEXT + '\r\n\x1b[32mdefault|' + context.endpoint + '\x1b[0m\r\n'
    expect(parseDockerContext(result(contextual))).toEqual(context)
    expect(parseDockerList(result(''), target)).toEqual([])
    expect(parseDockerList(result(dockerList(target) + '\r\n'), target)).toEqual([])
    expect(
      parseDockerList(
        result(
          '# ' +
            dockerList(target) +
            '\r\n' +
            row +
            '\r\n' +
            other +
            '|worker,api/worker|paused\r\n'
        ),
        target
      )
    ).toEqual([
      { id, name: 'api', state: 'running' },
      { id: other, name: 'worker', state: 'paused' }
    ])
    expect(parseDockerInspect(result(info + '\n'), target, id)).toEqual({
      id,
      name: 'api',
      state: 'running',
      startedAt: started,
      running: true,
      paused: false,
      restarting: false,
      health: 'healthy'
    })
  })
  it.each(['created', 'exited', 'dead', 'running', 'paused', 'restarting', 'removing'])(
    '状态 %s 保留独立的运行、暂停、重启标志',
    (state) => {
      const running = ['running', 'paused', 'restarting'].includes(state)
      const stamp = state === 'created' ? '0001-01-01T00:00:00Z' : started
      const output = [
        id,
        '/app_1-v1.0',
        state,
        stamp,
        running,
        state === 'paused',
        state === 'restarting',
        'none'
      ].join('|')
      expect(parseDockerInspect(result(output), target, id)).toMatchObject({
        state,
        running,
        startedAt: stamp,
        health: 'none'
      })
      expect(parseDockerList(result([id, 'app_1-v1.0', state].join('|')), target)).toMatchObject([
        { state }
      ])
    }
  )
  it.each(['healthy', 'unhealthy', 'starting', 'none'])('健康状态 %s', (health) => {
    expect(parseDockerInspect(result(info.replace('healthy', health)), target, id).health).toBe(
      health
    )
  })
  it.each([
    row + '\n' + row,
    row + '|other',
    row + '\nextra',
    row + '\n' + other + '|api|running',
    row.replace('api', 'api,worker'),
    row.replace('api', 'api;echo fixture-private'),
    row.replace('api', '-other'),
    row.replace('api', 'api\rhidden'),
    row.replace('api', 'api\u202edef'),
    row.replace('running', 'unknown'),
    row.slice(1)
  ])('拒绝不可信、重复、截断或附带额外信息的盘点 %#', (text) => {
    rejects('DOCKER_OUTPUT', () => parseDockerList(result(text), target))
  })
  it.each([
    info + '|fixture-private',
    info + '\n' + info,
    info.replace('healthy', 'other'),
    info.replace(started, 'never'),
    info.replace(started, '2025-02-29T00:00:00Z'),
    info.replace(started, '0001-01-01T00:00:00Z'),
    info.replace('true', '1'),
    info.replace('true', 'false'),
    info.replace('false', 'true'),
    info.replace('/api', '/api/other')
  ])('拒绝不一致的容器状态或含混的日期 %#', (text) => {
    rejects('DOCKER_OUTPUT', () => parseDockerInspect(result(text), target, id))
  })
  it('单次检查明确绑定完整 ID，重启只认可预期 ID 的完整回执', () => {
    rejects('DOCKER_CHANGED', () => parseDockerInspect(result(info.replace(id, other)), target, id))
    expect(parseDockerRestart(result(id + '\r\n'), target, id)).toBeUndefined()
    for (const text of ['', other, id + '\n' + id, 'api', id.slice(0, 12)]) {
      rejects('DOCKER_UNKNOWN', () => parseDockerRestart(result(text), target, id))
    }
    rejects('DOCKER_CHANGED', () =>
      parseDockerRestart(result('', { status: 'failed', exitCode: 1 }), target, id)
    )
  })
  it('读操作截断需重新盘点，写操作截断和断线一律返回结果未知', () => {
    const cut = { truncated: true }
    rejects('DOCKER_TRUNCATED', () => parseDockerList(result(row, cut), target))
    rejects('DOCKER_TRUNCATED', () => parseDockerInspect(result(info, cut), target, id))
    rejects('DOCKER_UNKNOWN', () => parseDockerRestart(result(id, cut), target, id))
    rejects('DOCKER_UNKNOWN', () =>
      parseDockerRestart(result(id, { status: 'unknown', exitCode: undefined }), target, id)
    )
    rejects('CANCELLED', () =>
      parseDockerList(result(row, { status: 'cancelled', exitCode: undefined }), target)
    )
  })
  it.each([
    ['permission denied while trying to connect to the Docker daemon', 'DOCKER_DENIED'],
    ['Cannot connect to the Docker daemon at unix:///var/run/docker.sock', 'DOCKER_UNAVAILABLE'],
    ['bash: docker: command not found', 'DOCKER_UNAVAILABLE'],
    ['No such container: test', 'DOCKER_NOT_FOUND'],
    ['Error response from daemon: unavailable', 'DOCKER_FAILED']
  ])('错误只返回分类，原文留在终端 %#', (text, code) => {
    rejects(code, () =>
      parseDockerList(result(text + ' fixture-private', { status: 'failed', exitCode: 1 }), target)
    )
  })
})
