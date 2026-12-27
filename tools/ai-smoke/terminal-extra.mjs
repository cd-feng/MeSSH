/* eslint-disable @typescript-eslint/explicit-function-return-type -- 第 5 阶段终端界面验收。 */
import assert from 'node:assert/strict'
import { parseArgs } from 'node:util'
import { preparePty } from './bash-fixture.mjs'
import { withDesktop } from './desktop.mjs'
import { call, withAssistant, waitForState } from './scenario.mjs'
import { createSession, login, startSsh } from './ssh.mjs'

const { values } = parseArgs({ options: { executable: { type: 'string' } } })
const name = '终端扩展测试机'
const url = 'https://portal.example/selected-private-link'
const local = 'clipboard-one\nclipboard-two\nclipboard-three'

/** 只替换隔离实例的纯文本通道。读取和写入都不经过系统剪贴板。 */
async function stubClipboard(app) {
  await app.evaluate(({ ipcMain, app }, value) => {
    const state = { reads: 0, writes: [], value }
    app[Symbol.for('messh.test.clipboard')] = state
    ipcMain.removeHandler('clipboard:readText')
    ipcMain.removeHandler('clipboard:writeText')
    ipcMain.handle('clipboard:readText', () => {
      state.reads++
      return state.value
    })
    ipcMain.handle('clipboard:writeText', (_event, text) => {
      state.writes.push(text)
    })
  }, local)
  return () => app.evaluate(({ app }) => app[Symbol.for('messh.test.clipboard')])
}

async function open(desktop, ai, server, first) {
  let tab
  if (first) await createSession(desktop, server, name, false)
  await ai.send('登录' + name + '，新建任务标签。', function* () {
    const found = yield call('sessions', 'find', { query: name })
    const opened = yield call('tabs', 'open', {
      sessionRef: found.data.sessions[0].sessionRef,
      mode: 'new'
    })
    tab = opened.data
    assert.ok(tab.terminalRef)
    return '终端扩展测试已就绪'
  })
  await login(desktop, server, { trust: first })
  await ai.finish()
  return tab
}

const view = (terminalRef, action, args = {}, expected) =>
  call('terminal_view', action, { terminalRef, ...args }, expected)
const input = (terminalRef, action, args = {}, expected) =>
  call('terminal_input', action, { terminalRef, ...args }, expected)

async function exercise(desktop, ai, server, writes, clipboard) {
  const { page } = desktop
  const { terminalRef: ref, tabRef } = await open(desktop, ai, server, true)
  const preview = page.locator('.terminal-local-confirm')
  await ai.send('在当前终端滚动到顶部，定位标记并复制下一行到本机。', function* () {
    const top = yield view(ref, 'scroll', { to: 'top' })
    assert.equal(top.data.viewportLine, 1)
    yield view(ref, 'scroll', { to: 'bottom' })
    const found = yield view(ref, 'search', { query: 'marker-anchor', reveal: false })
    const line = found.data.matches[0].line + 1
    const selected = yield view(ref, 'select', { mode: 'range', range: { start: line, end: line } })
    assert.ok(selected.data.linkRef && selected.data.textRef && selected.data.selectionRef)
    yield view(ref, 'copy', { selectionRef: selected.data.selectionRef })
    yield view(ref, 'select', { mode: 'clear' })
    yield view(ref, 'copy', { selectionRef: selected.data.selectionRef }, 'failed')
    return '已按用户核对的内容复制选区'
  })
  await ai.decide(/允许查找终端内容/)
  await preview.waitFor()
  assert.equal((await preview.locator('pre').textContent()).trim(), url)
  assert.deepEqual((await clipboard()).writes, [])
  await preview.getByText('确认复制', { exact: true }).click()
  await ai.finish()
  assert.deepEqual(
    (await clipboard()).writes.map((text) => text.trim()),
    [url]
  )

  await ai.send('核对当前终端的渲染状态并清除滚屏记录。', function* () {
    const result = yield call('terminal_view', 'retry', { component: 'renderer', tabRef }, 'failed')
    assert.equal(result.errorCode, 'NOT_APPLICABLE')
    yield view(ref, 'clear')
    return '终端无渲染故障，已按授权清屏'
  })
  await ai.decide(/清除终端滚屏记录/)
  await ai.finish()
  assert.deepEqual(writes[0], [])

  await ai.send('在当前终端按两次左方向键，之后交给我。', function* () {
    yield input(ref, 'key', { key: 'ArrowLeft', count: 2 })
    const status = yield view(ref, 'status')
    assert.equal(status.data.shellState, 'manual')
    yield input(ref, 'key', { key: 'Enter' }, 'denied')
    return '只发送了已批准的两个方向键'
  })
  await ai.decide(/发送终端按键/)
  await ai.finish()
  await waitForState(page, () => writes[0].length > 0)
  assert.equal(writes[0].join(''), '\x1b[D\x1b[D')

  const second = await open(desktop, ai, server, false)
  assert.notEqual(ref, second.terminalRef)
  for (const accept of [false, true]) {
    await ai.send('在当前终端预览剪贴板并由我决定是否粘贴。', function* () {
      yield input(
        second.terminalRef,
        'paste',
        { source: 'local_clipboard' },
        accept ? 'ok' : 'cancelled'
      )
      return accept ? '已根据确认提交到终端' : '已放弃本次粘贴'
    })
    await ai.decide(/在本机预览剪贴板/)
    await preview.waitFor()
    assert.equal(await preview.locator('pre').textContent(), local)
    assert.match(await preview.innerText(), /3 行/)
    assert.deepEqual(writes[1], [])
    await preview.getByText(accept ? '继续粘贴' : /^取\s*消$/).click()
    await ai.finish()
    if (!accept) assert.deepEqual(writes[1], [])
  }
  await waitForState(page, () => writes[1].length > 0)
  assert.equal(writes[1].join(''), local.replaceAll('\n', '\r'))
  assert.equal((await clipboard()).reads, 2)
  const wire = JSON.stringify(ai.requests)
  for (const privateText of [url, 'clipboard-one', 'clipboard-two', 'clipboard-three'])
    assert.ok(!wire.includes(privateText))
  for (const action of [
    'terminal_view.select',
    'terminal_view.scroll',
    'terminal_view.copy',
    'terminal_view.clear',
    'terminal_view.retry',
    'terminal_input.key',
    'terminal_input.paste'
  ])
    assert.ok(ai.invoked.has(action), action)
  console.log('[terminal-extra] 7 个终端操作已覆盖，选区与模拟剪贴板内容未发给模型')
}

await withDesktop(values.executable, async (desktop) => {
  const clipboard = await stubClipboard(desktop.app)
  await withAssistant(desktop, async (ai) => {
    const writes = []
    const server = await startSsh(
      undefined,
      undefined,
      preparePty(({ channel, id }) => {
        const log = []
        writes.push(log)
        // 全程模拟，无任何输入交给本机 Shell。
        channel.on('data', (data) => log.push(data.toString('utf8')))
        const lines = Array.from({ length: 70 }, (_, i) => 'line-' + i)
        channel.write(
          '\x1b]633;M;MeSSH=' +
            id +
            ';ready\x07' +
            lines.join('\r\n') +
            '\r\nmarker-anchor\r\n' +
            url +
            '\r\n$ '
        )
      })
    )
    try {
      await exercise(desktop, ai, server, writes, clipboard)
    } finally {
      await server.close()
    }
  })
})
