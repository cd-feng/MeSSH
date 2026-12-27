/* eslint-disable @typescript-eslint/explicit-function-return-type -- 只在内存中模拟容器生命周期。 */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { preparePty } from './bash-fixture.mjs'
import { loadProtocol } from './protocol.mjs'
import { startSsh } from './ssh.mjs'

const { DOCKER_CONTEXT, dockerDaemon, dockerList, dockerInspect, dockerRestart } =
  await loadProtocol('docker')

export const target = {
  name: 'default',
  endpoint: 'unix:///run/messh-docker-fixture.sock',
  daemonId: '3fe036f8-4bf4-49ed-8ade-e62bc352ca49'
}
const names = ['api', 'worker', 'web', 'db']
export const ids = Object.fromEntries(
  [...names, 'replacement'].map((name) => [name, randomBytes(32).toString('hex')])
)

/** 内存模拟器。所有输入都与预先生成的完整命令逐字比对，不启动任何 CLI 或子进程。 */
export async function startDockerFixture() {
  const commands = new Map()
  const errors = []
  const events = []
  let context, daemonId, rows, failure, hold
  let epoch = 0
  const startedAt = () => new Date(Date.UTC(2026, 11, 27, 4, 3, epoch++)).toISOString()
  const failed = (message) => ({ code: 1, output: message })
  const reply = (output) => ({ code: 0, output })

  function reset({ stopped = false, failOn, holdOn } = {}) {
    events.length = 0
    failure = failOn
    hold = holdOn
    context = target.name + '|' + target.endpoint
    daemonId = target.daemonId
    rows = names.map((name) => ({
      name,
      id: ids[name],
      state: stopped || name === 'db' ? 'exited' : 'running',
      startedAt: startedAt(),
      health: name === 'api' ? 'healthy' : 'none'
    }))
  }
  reset()
  const record = (kind, id, cmd, run) =>
    commands.set(cmd, () => {
      events.push({ kind, id })
      return run(rows.find((row) => row.id === id))
    })
  record('context', undefined, DOCKER_CONTEXT, () => reply(context))
  record('daemon', undefined, dockerDaemon(target), () => reply(daemonId))
  record('list', undefined, dockerList(target), () =>
    reply(rows.map((row) => [row.id, row.name, row.state].join('|')).join('\r\n'))
  )
  for (const id of Object.values(ids)) {
    record('inspect', id, dockerInspect(target, id), (row) => {
      if (!row) return failed('No such container')
      return reply(
        [
          row.id,
          '/' + row.name,
          row.state,
          row.startedAt,
          row.state === 'running',
          false,
          false,
          row.health
        ].join('|')
      )
    })
    record('restart', id, dockerRestart(target, id), (row) => {
      if (!row || row.state !== 'running') throw new Error('不应向已替换或已停止的容器发出重启指令')
      if (row.name === failure) return failed('permission denied')
      row.startedAt = startedAt()
      if (row.name === hold) return undefined
      return reply(row.id)
    })
  }
  const open = preparePty(({ channel, id }) => {
    const mark = (name) => '\x1b]633;M;MeSSH=' + id + ';' + name + '\x07'
    let seq = 0
    let pending = ''
    channel.write(mark('ready') + 'docker-test:~$ ')
    channel.on('data', (data) => {
      try {
        pending += data.toString('latin1')
        if (!pending.endsWith('\r')) {
          assert.ok(
            [...commands.keys()].some((command) => command.startsWith(pending)),
            '出现不被模拟器接受的输入'
          )
          return
        }
        const command = pending.slice(0, -1)
        pending = ''
        const callback = commands.get(command)
        assert.ok(callback, '出现未定义的 Docker 命令')
        channel.write(command + '\r\n' + mark('start;' + ++seq))
        const result = callback()
        if (result)
          channel.write(
            result.output + '\r\n' + mark('end;' + seq + ';' + result.code) + 'docker-test:~$ '
          )
      } catch (error) {
        errors.push(error)
        channel.close()
      }
    })
  })
  const ssh = await startSsh(undefined, undefined, open)
  return {
    ssh,
    events,
    reset,
    get restarts() {
      return events.filter((event) => event.kind === 'restart').map((event) => event.id)
    },
    changeContext() {
      context = 'other|unix:///run/other-fixture.sock'
    },
    changeDaemon() {
      daemonId = 'abf036f8-4bf4-49ed-8ade-e62bc352ca49'
    },
    replace(name) {
      rows.find((row) => row.name === name).id = ids.replacement
    },
    async close() {
      await ssh.close()
      assert.equal(ssh.rejectedExecs, 0)
      assert.equal(ssh.counts.shell, 0)
      if (errors.length) throw errors[0]
    }
  }
}
