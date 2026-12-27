/* eslint-disable @typescript-eslint/explicit-function-return-type -- 第 4 阶段仅用模拟 Docker 数据。 */
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { withDesktop } from './desktop.mjs'
import { ids, startDockerFixture, target } from './docker-fixture.mjs'
import { call, withAssistant } from './scenario.mjs'
import { assertTerminalContains, createSession, login } from './ssh.mjs'

const { values } = parseArgs({
  options: { executable: { type: 'string' }, screenshots: { type: 'string' } }
})
const host = '容器演练机'
const approveList = (ai, accept = true) => ai.decide(/读取 Docker 容器/, { accept })
const batch = (ai) => ai.card.filter({ hasText: '重启 Docker 容器' })
const list = (terminalRef, scope = 'running', status = 'ok') =>
  call('docker', 'list', { terminalRef, scope }, status)
const restart = (inventory, status = 'ok') =>
  call(
    'docker',
    'restart',
    {
      snapshotRef: inventory.snapshotRef,
      containerRefs: inventory.containers.map((row) => row.containerRef),
      strategy: 'serial',
      stopOnFailure: true
    },
    status
  )
const statuses = (result) =>
  Object.fromEntries(result.data.results.map((row) => [row.name, row.status]))

async function picture(page, name) {
  if (!values.screenshots) return
  mkdirSync(values.screenshots, { recursive: true })
  await page.mouse.move(174, 16)
  await page.screenshot({
    path: join(values.screenshots, 'docker-' + name + '.png'),
    animations: 'disabled',
    omitBackground: true
  })
}

async function selectedBatch(desktop, ai, fixture) {
  const { page } = desktop
  const { ssh } = fixture
  let terminalRef
  await createSession(desktop, ssh, host, false)
  await ai.send(
    '帮我登录容器演练机，然后把正在运行的 Docker 容器逐个重启，最后再核对一次。',
    function* () {
      const found = yield call('sessions', 'find', { query: host })
      const connected = yield call('tabs', 'open', {
        sessionRef: found.data.sessions[0].sessionRef
      })
      terminalRef = connected.data.terminalRef
      const { data } = yield list(terminalRef)
      assert.deepEqual(
        data.containers.map((row) => row.name),
        ['api', 'worker', 'web']
      )
      assert.deepEqual(
        data.skipped.map((row) => row.name),
        ['db']
      )
      const changed = yield restart(data)
      assert.deepEqual(statuses(changed), { api: 'ok', worker: 'skipped', web: 'ok' })
      assert.equal(changed.data.results.find((r) => r.name === 'api').health, 'healthy')
      assert.match(
        changed.data.results.find((r) => r.name === 'web').summary,
        /未配置健康检查|业务健康未验证/
      )
      const verified = yield call('docker', 'verify', {
        snapshotRef: data.snapshotRef,
        timeoutMs: 3000
      })
      assert.deepEqual(statuses(verified), { api: 'ok', web: 'ok' })
      // 同一份清单即便换了工具调用编号也不能重复执行。
      yield restart(data, 'denied')
      return 'api 和 web 已重新运行。api 健康检查通过，web 未配置健康检查。worker 未勾选，db 原已停止。'
    }
  )
  await login(desktop, ssh)
  await approveList(ai)
  const card = batch(ai)
  const selections = card.getByRole('checkbox')
  await selections.first().waitFor()
  assert.equal(await selections.count(), 3)
  assert.ok((await card.innerText()).includes(target.endpoint))
  for (const name of ['api', 'worker', 'web']) {
    const row = card.locator('label').filter({ hasText: name })
    assert.ok((await row.innerText()).includes(ids[name]), '审批目标须显示完整 ID')
    assert.ok(await row.getByRole('checkbox').isChecked())
  }
  await selections.nth(1).uncheck()
  assert.match(await card.locator('.ai-primary').innerText(), /2/)
  assert.deepEqual(fixture.restarts, [])
  await picture(page, 'batch')
  await card.locator('details summary').click()
  const commands = await card.locator('details pre').allTextContents()
  assert.equal(commands.length, 2)
  assert.ok(commands[0].endsWith('container restart ' + ids.api))
  assert.ok(commands[1].endsWith('container restart ' + ids.web))
  await ai.decide(/重启 Docker 容器/)
  await ai.finish()
  assert.deepEqual(fixture.restarts, [ids.api, ids.web])
  const first = fixture.events.findIndex((event) => event.kind === 'restart')
  const second = fixture.events.findLastIndex((event) => event.kind === 'restart')
  assert.ok(
    fixture.events.slice(first + 1, second).some((e) => e.kind === 'inspect' && e.id === ids.api),
    '启动下一项之前需验证上一项'
  )
  await assertTerminalContains(page, 'container restart ' + ids.api.slice(0, 12))
  await picture(page, 'summary')
  console.log('[docker] 真实登录、可见命令、剔除目标、串行核对、复核和重复请求拒绝通过')
  return terminalRef
}

async function noWrites(ai, fixture, terminalRef) {
  fixture.reset()
  await ai.send('先核对 Docker 读取权限。', function* () {
    yield list(terminalRef, 'running', 'denied')
    return '没有读取任何信息'
  })
  await approveList(ai, false)
  await ai.finish()
  assert.equal(fixture.events.length, 0)

  await ai.send('只看重启清单，先让我确认。', function* () {
    const { data } = yield list(terminalRef)
    yield restart(data, 'denied')
    return '已取消重启'
  })
  await approveList(ai)
  await batch(ai).getByRole('checkbox').first().waitFor()
  for (const item of await batch(ai).getByRole('checkbox').all()) await item.uncheck()
  assert.ok(await batch(ai).locator('.ai-primary').isDisabled())
  await ai.decide(/重启 Docker 容器/, { accept: false })
  await ai.finish()
  assert.deepEqual(fixture.restarts, [])

  fixture.reset({ stopped: true })
  await ai.send('检查容器，全部停止时不操作。', function* () {
    const running = yield list(terminalRef)
    assert.equal(running.data.containers.length, 0)
    assert.equal(running.data.skipped.length, 4)
    const all = yield list(terminalRef, 'all')
    assert.ok(all.data.containers.every((row) => row.state === 'exited'))
    yield restart(all.data, 'denied')
    return '没有运行中的容器'
  })
  await approveList(ai)
  await ai.finish()
  assert.deepEqual(fixture.restarts, [])
  console.log('[docker] 拒绝读取、取消重启、取消全部勾选、已停止容器保护通过')
}

async function changedTargets(ai, fixture, terminalRef) {
  for (const [label, change] of [
    ['上下文', fixture.changeContext],
    ['引擎', fixture.changeDaemon],
    ['容器替换', () => fixture.replace('web')]
  ]) {
    fixture.reset()
    await ai.send('重启容器前再次核对' + label + '。', function* () {
      const { data } = yield list(terminalRef)
      yield restart(data, 'denied')
      return label + '已变化，未重启'
    })
    await approveList(ai)
    await batch(ai).waitFor()
    change()
    await ai.decide(/重启 Docker 容器/)
    await ai.finish()
    assert.deepEqual(fixture.restarts, [], '整批应在第一项执行前停止')
  }
  console.log('[docker] 上下文变化、引擎变化、同名替换的审批失效通过')
}

async function partialAndStop(desktop, ai, fixture, terminalRef) {
  const { app, page } = desktop
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(900, 600))
  await page.waitForFunction(() => innerWidth === 900 && innerHeight === 600)
  fixture.reset({ failOn: 'worker' })
  await ai.send('逐个重启容器，遇到失败停止。', function* () {
    const { data } = yield list(terminalRef)
    const result = yield restart(data, 'partial')
    assert.deepEqual(statuses(result), { api: 'ok', worker: 'failed', web: 'skipped' })
    return 'api 已恢复，worker 失败，web 已跳过。'
  })
  await approveList(ai)
  await batch(ai).waitFor()
  await picture(page, 'narrow')
  assert.ok(
    await batch(ai).evaluate((el) => {
      const bottom = el.querySelector('.ai-primary').getBoundingClientRect().bottom
      return bottom <= innerHeight && el.scrollWidth <= el.clientWidth + 1
    }),
    '窄窗确认操作不应被裁切'
  )
  await ai.decide(/重启 Docker 容器/)
  await ai.finish()
  assert.deepEqual(fixture.restarts, [ids.api, ids.worker])

  fixture.reset({ holdOn: 'api' })
  let snapshotRef
  await ai.send('逐个重启容器，准备停止任务。', function* () {
    const { data } = yield list(terminalRef)
    snapshotRef = data.snapshotRef
    yield restart(data)
    assert.fail('用户停止后模型不应继续收到请求')
  })
  await approveList(ai)
  await batch(ai).waitFor()
  await ai.decide(/重启 Docker 容器/)
  for (let i = 0; i < 100 && !fixture.restarts.length; i++) await delay(35)
  assert.deepEqual(fixture.restarts, [ids.api])
  await ai.panel.getByRole('button', { name: '停止', exact: true }).click()
  await ai.stopped(/已停止后续步骤/)
  assert.deepEqual(fixture.restarts, [ids.api])
  console.log('[docker] 第二项失败停止后续，以及在途操作停止不重发通过')
  // 首条重启已提交，但模拟器未返回结果。新终端只能复核已发目标，不能再提交一次。
  const [peer] = fixture.ssh.clients
  peer.end()
  await page.locator('.status-disconnected').waitFor()
  await ai.send('重新连接容器演练机，仅复核上次任务的容器状态。', function* () {
    const current = yield call('tabs', 'list')
    const tab = yield call('tabs', 'reconnect', { tabRef: current.data.tabs[0].tabRef })
    assert.notEqual(tab.data.terminalRef, terminalRef)
    const report = yield call('docker', 'verify', {
      snapshotRef,
      terminalRef: tab.data.terminalRef
    })
    assert.deepEqual(statuses(report), { api: 'ok' })
    return '已核对 api 恢复运行，未重复执行重启'
  })
  await login(desktop, fixture.ssh, { trust: false })
  await approveList(ai)
  await ai.finish()
  assert.deepEqual(fixture.restarts, [ids.api])
  console.log('[docker] 重新连接后以只读方式复核已发目标通过')
}

await withDesktop(values.executable, (desktop) =>
  withAssistant(desktop, async (ai) => {
    const fixture = await startDockerFixture()
    try {
      const ref = await selectedBatch(desktop, ai, fixture)
      await noWrites(ai, fixture, ref)
      await changedTargets(ai, fixture, ref)
      await partialAndStop(desktop, ai, fixture, ref)
      const wire = JSON.stringify(ai.requests)
      for (const value of [
        target.endpoint,
        target.daemonId,
        fixture.ssh.password,
        ...Object.values(ids)
      ]) {
        assert.ok(!wire.includes(value), '模型收到完整的 Docker 标识、端点或 SSH 密码')
      }
      assert.equal(fixture.ssh.counts.auth, 2)
      assert.equal([...ai.invoked].filter((k) => k.startsWith('docker.')).length, 3)
      console.log('[docker] 三项工具的纯模拟回归通过，未调用本机 Docker')
    } finally {
      await fixture.close()
    }
  })
)
