/* eslint-disable @typescript-eslint/explicit-function-return-type -- 独立的 Windows + WSL 验收。 */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { withDesktop } from './desktop.mjs'
import { startDockerSandbox } from './docker-sandbox.mjs'
import { loadProtocol } from './protocol.mjs'
import { preparePty } from './bash-fixture.mjs'
import { call, waitForState, withAssistant } from './scenario.mjs'
import { withLiveModel } from './live-model.mjs'
import { startSsh, createSession, login, assertTerminalContains } from './ssh.mjs'

const { values } = parseArgs({
  options: {
    executable: { type: 'string' },
    screenshots: { type: 'string' },
    live: { type: 'boolean' }
  }
})
const protocol = await loadProtocol('docker')
const useAssistant = values.live ? withLiveModel : withAssistant

async function testSandbox(box) {
  const target = {
    name: 'default',
    endpoint: box.host,
    daemonId: await box.docker('info', '--format', '{{.ID}}')
  }
  const running = box.containers.filter((c) => c.state === 'running')
  assert.equal(running.length, 2)
  assert.ok(box.containers.some((c) => c.state === 'exited'))
  // 独立白名单仅能操作刚创建的两个测试容器。已停止的容器永远不在写入清单中。
  const queries = new Set([
    protocol.DOCKER_CONTEXT,
    protocol.dockerDaemon(target),
    protocol.dockerList(target)
  ])
  const mutations = new Map()
  for (const item of running) {
    queries.add(protocol.dockerInspect(target, item.id))
    mutations.set(protocol.dockerRestart(target, item.id), item.name)
  }
  const errors = []
  const children = []
  const applied = []
  let approved = false
  const ssh = await startSsh(
    undefined,
    undefined,
    preparePty(({ channel, startup }) => {
      const child = box.spawnPty(startup)
      children.push(once(child, 'close'))
      child.stdout.pipe(channel, { end: false })
      child.stderr.resume()
      child.once('error', (error) => errors.push(error))
      child.stdin.on('error', (error) => {
        if (!channel.destroyed) errors.push(error)
      })
      child.once('close', () => {
        if (!channel.destroyed) channel.close()
      })
      channel.once('close', () => {
        if (child.exitCode !== null) return
        child.stdin.end('exit\r')
        const stop = setTimeout(() => child.kill(), 3500)
        child.once('close', () => clearTimeout(stop))
      })
      let bytes = ''
      channel.on('data', (data) => {
        try {
          bytes += data.toString('latin1')
          if (!bytes.endsWith('\r')) {
            assert.ok(
              [...queries, ...mutations.keys()].some((command) => command.startsWith(bytes))
            )
            return
          }
          const command = bytes.slice(0, -1)
          bytes = ''
          const name = mutations.get(command)
          if (name) {
            assert.ok(approved, '未经批准不能重启容器')
            assert.ok(!applied.includes(name), '禁止重复操作')
            applied.push(name)
          } else assert.ok(queries.has(command), '拒绝非预期的测试命令')
          child.stdin.write(command + '\r')
        } catch (error) {
          errors.push(error)
          channel.close()
        }
      })
    })
  )
  try {
    await withDesktop(values.executable, async (desktop) =>
      useAssistant(desktop, async (ai) => {
        const { page } = desktop
        const name = '容器测试机'
        await createSession(desktop, ssh, name, false)
        await ai.send('登录' + name + '，逐个重启运行中的 Docker 容器，并复核状态。', function* () {
          const found = yield call('sessions', 'find', { query: name })
          const tab = yield call('tabs', 'open', { sessionRef: found.data.sessions[0].sessionRef })
          assert.equal(tab.data.automated, true)
          const { data } = yield call('docker', 'list', { terminalRef: tab.data.terminalRef })
          assert.deepEqual(data.containers.map((c) => c.name).sort(), ['demo-api', 'demo-worker'])
          assert.deepEqual(data.skipped, [{ name: 'demo-stopped', state: 'exited' }])
          const result = yield call('docker', 'restart', {
            snapshotRef: data.snapshotRef,
            containerRefs: data.containers.map((c) => c.containerRef)
          })
          assert.equal(result.data.results.length, 2)
          assert.ok(result.data.results.every((item) => item.status === 'ok'))
          const verify = yield call('docker', 'verify', { snapshotRef: data.snapshotRef })
          assert.equal(
            verify.data.results.find((item) => item.name === 'demo-api').health,
            'healthy'
          )
          assert.equal(
            verify.data.results.find((item) => item.name === 'demo-worker').health,
            'none'
          )
          return '两个容器已重新运行。demo-api 健康检查通过，demo-worker 未配置健康检查。demo-stopped 保持停止。'
        })
        if (values.live) {
          const state = await waitForState(
            page,
            (s) =>
              !s.run ||
              s.run.approval ||
              s.conversations[0].entries.some(
                (entry) => entry.kind === 'step' && entry.tool === 'tabs' && entry.action === 'open'
              ),
            ai.timeout
          )
          assert.ok(state.run && !state.run.approval, '模型没有定位唯一测试会话并提出登录')
        }
        await login(desktop, ssh)
        await ai.decide(/读取 Docker 容器/, { title: '读取 Docker 容器', step: 'docker.list' })
        await ai.card
          .filter({ hasText: '重启 Docker 容器' })
          .waitFor({ timeout: ai.timeout ?? 30000 })
        assert.equal(await ai.card.getByRole('checkbox').count(), 2)
        assert.equal(applied.length, 0)
        for (const item of running) assert.ok((await ai.card.innerText()).includes(item.id))
        if (values.screenshots) {
          mkdirSync(values.screenshots, { recursive: true })
          await page.screenshot({ path: join(values.screenshots, 'docker-review.png') })
        }
        approved = true
        await ai.decide(/demo-stopped/, { title: '重启 Docker 容器', step: 'docker.restart' })
        await waitForState(page, (s) => !s.run || s.run.approval, ai.timeout ?? 95000)
        await ai.finish(['sessions.find', 'tabs.open', 'docker.list', 'docker.restart'])
        assert.deepEqual([...applied].sort(), ['demo-api', 'demo-worker'])
        const sent = JSON.stringify(ai.requests)
        for (const secret of [
          box.host,
          ssh.password,
          target.daemonId,
          ...box.containers.map((c) => c.id)
        ])
          assert.ok(!sent.includes(secret))
        await assertTerminalContains(page, 'container restart')
        if (values.screenshots)
          await page.screenshot({ path: join(values.screenshots, 'docker-result.png') })
      })
    )
    const inspected = JSON.parse(await box.docker('inspect', ...box.containers.map((c) => c.id)))
    for (const before of box.containers) {
      const actual = inspected.find((c) => c.Id === before.id)
      assert.ok(actual)
      assert.equal(actual.State.Status, before.state)
      assert.equal(actual.State.StartedAt !== before.startedAt, before.state === 'running')
      assert.equal(actual.State.Health?.Status ?? 'none', before.health)
      console.log(
        '[docker-real]',
        before.name,
        actual.State.Status,
        before.health,
        actual.State.StartedAt === before.startedAt ? 'unchanged' : 'restarted'
      )
    }
  } finally {
    await ssh.close()
    await Promise.all(children)
  }
  if (errors.length) throw errors[0]
}

const sandbox = await startDockerSandbox()
try {
  await testSandbox(sandbox)
} finally {
  await sandbox.close()
}
