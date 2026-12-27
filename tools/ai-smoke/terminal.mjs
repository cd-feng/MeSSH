/* eslint-disable @typescript-eslint/explicit-function-return-type -- 第 3 阶段可见终端验收。 */
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { ptyMode, samples, startTerminal } from './bash-fixture.mjs'
import { withDesktop } from './desktop.mjs'
import { call, withAssistant } from './scenario.mjs'
import { assertTerminalContains, createSession, login } from './ssh.mjs'

const { values } = parseArgs({
  options: { executable: { type: 'string' }, screenshots: { type: 'string' } }
})
const primaryName = '杭州开发机'
const otherName = '杭州测试机'
const terminal = (terminalRef, action, args = {}, status = 'ok') =>
  call('terminal_view', action, { terminalRef, ...args }, status)
const execute = (terminalRef, command, args = {}, status = 'ok') =>
  call('terminal_input', 'run', { terminalRef, command, ...args }, status)
const activeTab = (page, name) => page.locator('.tab-active').filter({ hasText: name })

async function picture(page, name) {
  if (!values.screenshots) return
  mkdirSync(values.screenshots, { recursive: true })
  await page.mouse.move(180, 16)
  await page
    .locator('.ant-tooltip:visible, .ant-message-notice:visible')
    .first()
    .waitFor({ state: 'hidden' })
  await page.screenshot({
    path: join(values.screenshots, 'terminal-' + name + '.png'),
    animations: 'disabled',
    omitBackground: true
  })
}

async function commandApproval(ai, command, { accept = true, share = false } = {}) {
  const checkbox = ai.card.getByRole('checkbox', { name: /分享本次命令输出/ })
  await checkbox.waitFor()
  assert.equal(await ai.card.locator('pre').innerText(), command)
  assert.equal(await checkbox.isChecked(), false)
  assert.ok(await ai.card.locator('.ai-primary').isEnabled())
  if (share) await checkbox.check()
  await ai.decide(/执行终端命令/, { accept })
}

async function ready(desktop, ai, server, name, old) {
  const { page } = desktop
  let tab
  if (!old) await createSession(desktop, server, name, false)
  const verb = old ? '重新连接' : '登录'
  await ai.send(verb + name + '，确认终端就绪。', function* () {
    if (old) {
      const result = yield call('tabs', 'reconnect', { tabRef: old.tabRef })
      tab = result.data
      assert.equal(tab.tabRef, old.tabRef)
      assert.notEqual(tab.terminalRef, old.terminalRef)
    } else {
      const found = yield call('sessions', 'find', { query: name })
      assert.equal(found.data.sessions.length, 1)
      const result = yield call('tabs', 'open', { sessionRef: found.data.sessions[0].sessionRef })
      tab = result.data
    }
    const { data } = yield terminal(tab.terminalRef, 'status')
    assert.equal(data.shellState, 'ready')
    assert.ok(data.rows > 0 && data.cols > 0 && data.active)
    return name + ' 已可输入'
  })
  await login(desktop, server, { trust: !old })
  await ai.finish()
  await activeTab(page, name).waitFor()
  return tab
}

async function reconnect(desktop, ai, server, old) {
  const [peer] = server.clients
  peer.end()
  await desktop.page.locator('.status-disconnected').waitFor()
  return ready(desktop, ai, server, primaryName, old)
}

async function commandCycle({ page }, ai, server, ref) {
  await ai.send('准备输出测试标记，先让我核对。', function* () {
    yield execute(ref, samples.reject, {}, 'denied')
    return '未获批准，没有执行'
  })
  await commandApproval(ai, samples.reject, { accept: false })
  await ai.finish()
  assert.deepEqual(server.logs[0], [])

  await ai.send('在杭州开发机打印标记并检查实际执行结果。', function* () {
    const result = yield execute(ref, samples.visible)
    assert.equal(result.exitCode, 0)
    assert.equal(result.data.output.trim(), 'VISIBLE-CHECK')
    const read = yield terminal(ref, 'read', {
      source: 'command',
      commandRef: result.data.commandRef
    })
    assert.equal(read.data.text.trim(), 'VISIBLE-CHECK')
    return '已验证输出和退出状态'
  })
  await ai.card.waitFor()
  await picture(page, 'command')
  await commandApproval(ai, samples.visible, { share: true })
  await ai.decide(/VISIBLE-CHECK/)
  await ai.finish()
  await assertTerminalContains(page, samples.visible)
  await assertTerminalContains(page, 'VISIBLE-CHECK')

  await ai.send('读取当前屏幕，查找刚才的标记。', function* () {
    const read = yield terminal(ref, 'read', { source: 'screen' })
    assert.match(read.data.text, /VISIBLE-CHECK/)
    assert.ok(!read.data.text.includes('MeSSH=') && !read.data.text.includes('\x1b'))
    const search = yield terminal(ref, 'search', { query: 'VISIBLE-CHECK', reveal: false })
    assert.ok(search.data.count >= 1)
    return '已定位标记'
  })
  await ai.card.waitFor()
  await picture(page, 'share')
  await ai.decide(/VISIBLE-CHECK/)
  await ai.decide(/允许查找/)
  await ai.finish()

  await ai.send('输出仅保留在本机，再用无输出命令和非零退出测试。', function* () {
    const local = yield execute(ref, samples.private)
    assert.equal(local.data.exitCode, 0)
    assert.ok(!Object.hasOwn(local.data, 'output'))
    const running = yield execute(ref, samples.silent, { wait: false })
    assert.equal(running.data.state, 'running')
    const completed = yield terminal(ref, 'wait', {
      commandRef: running.data.commandRef,
      until: 'command_end'
    })
    assert.equal(completed.data.exitCode, 0)
    const failed = yield execute(ref, samples.fail, {}, 'failed')
    assert.equal(failed.exitCode, 1)
    return '无输出命令正常，最后一条命令退出码为 1'
  })
  for (const name of ['private', 'silent', 'fail']) await commandApproval(ai, samples[name])
  await ai.finish()
  await assertTerminalContains(page, 'PRIVATE-OUTPUT')
  await ai.send('先在本地预览最近输出。', function* () {
    yield terminal(ref, 'read', { source: 'tail', lines: 8 }, 'denied')
    return '本次预览未分享'
  })
  await ai.decide(/PRIVATE-OUTPUT/, { accept: false })
  await ai.finish()
  assert.deepEqual(server.logs[0], ['visible', 'private', 'silent', 'fail'])
  console.log('[terminal] 就绪、拒绝、可见键入、输出授权、读屏、搜索、等待和非零退出通过')
}

async function interrupt({ page }, ai, server, ref) {
  await ai.send('启动等待输入的测试，随后中断这条命令。', function* () {
    const started = yield execute(ref, samples.read, { wait: false })
    const result = yield call('terminal_input', 'interrupt', {
      terminalRef: ref,
      commandRef: started.data.commandRef
    })
    assert.equal(result.data.commandRef, started.data.commandRef)
    return '已发送中断'
  })
  await commandApproval(ai, samples.read)
  await ai.card.filter({ hasText: '中断当前命令' }).waitFor()
  await picture(page, 'interrupt')
  await ai.decide(/中断当前命令/)
  await ai.finish()
  const audit = await page.evaluate(() => window.api.ai.operations())
  assert.ok(
    audit.some(
      (a) =>
        a.tool === 'terminal_input' &&
        a.action === 'run' &&
        a.status === 'cancelled' &&
        a.exitCode === 130
    )
  )
  assert.deepEqual(server.logs[0].slice(-2), ['read', 'interrupt'])
  console.log('[terminal] 明确批准中断一次并复核 130 回执通过')
}

async function chooseTarget(page, pattern) {
  await page.locator('.ai-target').click()
  await page
    .locator('.ant-select-dropdown:visible .ant-select-item-option-content')
    .filter({ hasText: pattern })
    .click()
}

async function switchedTab({ page }, ai, primary, other, first, second) {
  await chooseTarget(page, /终端 1.*杭州开发机/)
  const before = primary.logs[0].length
  await ai.send('仅查看指定终端。', function* () {
    const result = yield terminal(second.terminalRef, 'status', {}, 'denied')
    assert.equal(result.errorCode, 'BINDING_EXPIRED')
    return '未进入其他终端'
  })
  await ai.finish()
  await ai.send('仅对选中的开发机运行无输出检查。', function* () {
    const result = yield execute(first.terminalRef, samples.silent, {}, 'failed')
    assert.equal(result.errorCode, 'TERMINAL_BUSY')
    return '切换后没有执行'
  })
  await ai.card.waitFor()
  await activeTab(page, primaryName).waitFor()
  await page.locator('.tab-item').filter({ hasText: otherName }).click()
  await activeTab(page, otherName).waitFor()
  await commandApproval(ai, samples.silent)
  await ai.finish()
  assert.equal(primary.logs[0].length, before)
  assert.deepEqual(other.logs[0], [])
  await chooseTarget(page, /应用 · MeSSH/)

  await ai.send('在测试机填入示例文字，不提交。', function* () {
    const result = yield call('terminal_input', 'type', {
      terminalRef: second.terminalRef,
      text: samples.type
    })
    assert.equal(result.data.submitted, false)
    const status = yield terminal(second.terminalRef, 'status')
    assert.equal(status.data.shellState, 'manual')
    return '已填入，请手动核对'
  })
  await ai.decide(/preview-only/)
  await ai.finish()
  await assertTerminalContains(page, samples.type)
  assert.deepEqual(other.logs[0], ['type'])
  await page.locator('.tab-item').filter({ hasText: primaryName }).click()
  console.log('[terminal] 目标隔离、确认期间切标签不写入与仅键入不提交通过')
}

async function holdForUser({ page }, ai, server, ref, takeOver) {
  const before = server.logs.at(-1).length
  await ai.send(takeOver ? '等待我接管终端。' : '启动等待命令，稍后停止助手。', function* () {
    yield execute(ref, samples.read)
    assert.fail('停止后不应继续执行任务')
  })
  await commandApproval(ai, samples.read)
  for (let i = 0; i < 100 && server.logs.at(-1).length === before; i++) await delay(20)
  assert.equal(server.logs.at(-1).at(-1), 'read')
  if (takeOver) {
    await page.locator('.terminal-view-active .xterm-helper-textarea').focus()
    await page.keyboard.type('X')
    await ai.stopped(/已交还终端控制权/)
    for (let i = 0; i < 100 && server.logs.at(-1).at(-1) !== 'manual'; i++) await delay(20)
  } else {
    await ai.panel.getByRole('button', { name: '停止', exact: true }).click()
    await ai.stopped(/已停止后续步骤/)
  }
  assert.deepEqual(server.logs.at(-1).slice(before), takeOver ? ['read', 'manual'] : ['read'])
}

async function recovery(desktop, ai, primary, first) {
  await holdForUser(desktop, ai, primary, first.terminalRef, true)
  const next = await reconnect(desktop, ai, primary, first)
  await ai.send('仅查看重连后的新终端内容。', function* () {
    const response = yield terminal(next.terminalRef, 'read', { source: 'tail', lines: 80 })
    assert.doesNotMatch(response.data.text, /PRIVATE-OUTPUT|VISIBLE-CHECK/)
    return '新连接未分享之前的滚屏内容'
  })
  await ai.card.waitFor()
  assert.doesNotMatch(await ai.card.innerText(), /PRIVATE-OUTPUT|VISIBLE-CHECK/)
  await ai.decide(/分享终端内容/)
  await ai.finish()
  await ai.send('检查上次任务里的终端引用。', function* () {
    const result = yield terminal(first.terminalRef, 'status', {}, 'denied')
    assert.equal(result.errorCode, 'BINDING_EXPIRED')
    return '旧引用已经失效'
  })
  await ai.finish()
  await holdForUser(desktop, ai, primary, next.terminalRef, false)
  const latest = await reconnect(desktop, ai, primary, next)
  await ai.send('在新终端检查超时状态。', function* () {
    const result = yield execute(latest.terminalRef, samples.read, { timeoutMs: 400 }, 'unknown')
    assert.equal(result.errorCode, 'TIMEOUT')
    yield execute(latest.terminalRef, samples.read, {}, 'denied')
    return '未收到命令结果，没有重复执行'
  })
  await commandApproval(ai, samples.read)
  await ai.finish()
  assert.deepEqual(primary.logs.at(-1), ['read'])
  console.log('[terminal] 人工接管、停止不暗发中断、失效引用和超时不重放通过')
}

await withDesktop(values.executable, (desktop) =>
  withAssistant(desktop, async (ai) => {
    console.log('[terminal] 运行环境', ptyMode)
    const primary = await startTerminal(desktop.root)
    const other = await startTerminal(desktop.root)
    try {
      const first = await ready(desktop, ai, primary, primaryName)
      await commandCycle(desktop, ai, primary, first.terminalRef)
      await interrupt(desktop, ai, primary, first.terminalRef)
      const second = await ready(desktop, ai, other, otherName)
      await switchedTab(desktop, ai, primary, other, first, second)
      await recovery(desktop, ai, primary, first)
      const wire = JSON.stringify(ai.requests)
      for (const sample of ['PRIVATE-OUTPUT', primary.password, other.password, 'MeSSH=']) {
        assert.ok(!wire.includes(sample), '模型收到了未授权内容')
      }
      assert.equal([...ai.invoked].filter((k) => k.startsWith('terminal_')).length, 7)
      console.log('[terminal] 7 个动作通过，未泄露未授权输出')
    } finally {
      await Promise.all([primary.shutdown(), other.shutdown()])
    }
  })
)
