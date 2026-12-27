/* eslint-disable @typescript-eslint/explicit-function-return-type -- 第 5 阶段应用和偏好桌面回归。 */
import assert from 'node:assert/strict'
import { parseArgs } from 'node:util'
import { withDesktop } from './desktop.mjs'
import { call, withAssistant } from './scenario.mjs'
import { assertTerminalContains, createSession, login, startSsh } from './ssh.mjs'

const { values } = parseArgs({ options: { executable: { type: 'string' } } })
const settings = (page) => page.evaluate(() => window.api.store.getSettings())
const theme = (page) => page.locator('html').getAttribute('data-theme')

async function preferences(page, ai) {
  const original = await theme(page)
  let draftRef
  await ai.send('预览樱花粉和 17 号字。', function* () {
    const { data } = yield call('settings', 'preview', { patch: { theme: 'sakura', fontSize: 17 } })
    draftRef = data.draftRef
    return '已预览'
  })
  await ai.finish()
  await page.locator('.ai-preference-notice').waitFor()
  assert.equal(await theme(page), 'sakura')
  assert.notEqual((await settings(page))?.theme, 'sakura')
  await ai.send('还原预览。', function* () {
    yield call('settings', 'cancel', { draftRef })
    return '已取消预览'
  })
  await ai.finish()
  await page.locator('.ai-preference-notice').waitFor({ state: 'hidden' })
  assert.equal(await theme(page), original)
  await ai.send('把字号改为 18。', function* () {
    yield call('settings', 'save', { patch: { fontSize: 18 } }, 'denied')
    return '没有改动'
  })
  await ai.decide(/18/, { accept: false })
  await ai.finish()
  assert.notEqual((await settings(page))?.fontSize, 18)
  await ai.send('预览后保存樱花粉、17 号字和 40 秒保活。', function* () {
    const draft = yield call('settings', 'preview', {
      patch: { theme: 'sakura', fontSize: 17, keepaliveInterval: 40 }
    })
    yield call('settings', 'save', { draftRef: draft.data.draftRef })
    return '已保存三项偏好'
  })
  await ai.decide(/保活/)
  await ai.finish()
  const saved = await settings(page)
  assert.equal(saved.fontSize, 17)
  assert.equal(saved.keepaliveInterval, 40)
  assert.equal(saved.theme, 'sakura')
  assert.equal(await theme(page), 'sakura')
  await ai.send('切换到下一套主题。', function* () {
    yield call('settings', 'cycle_theme')
    return '切换完成'
  })
  await ai.decide(/浅色模式/)
  await ai.finish()
  assert.equal(await theme(page), 'light')
  assert.equal((await settings(page)).theme, 'light')
  console.log('[app] 预览、还原、拒绝、按差异保存和切换主题通过')
}

async function windows({ app }, ai) {
  const managerReady = app.waitForEvent('window', { timeout: 10000 })
  let windowRef, fieldRef
  await ai.send('打开会话管理，查看可编辑区域。', function* () {
    const opened = yield call('app', 'open', { page: 'manager' })
    windowRef = opened.data.windowRef
    const { data } = yield call('app', 'state', { include: ['windows', 'fields'] })
    assert.equal(data.windows.find((w) => w.role === 'manager').windowRef, windowRef)
    fieldRef = data.fields.find((f) => f.windowRef === windowRef).fieldRef
    return '已找到搜索框'
  })
  const manager = await managerReady
  await ai.finish()
  const field = manager.getByRole('textbox', { name: '搜索会话、主机或分组' })
  const privateText = '只留在本地的搜索文本'
  await field.fill(privateText)
  await ai.send('调整管理窗口并全选搜索框中的文字。', function* () {
    yield call('app', 'window', {
      windowRef,
      operation: 'resize',
      bounds: { width: 660, height: 520 }
    })
    yield call('app', 'window', { windowRef, operation: 'move', bounds: { x: 40, y: 50 } })
    yield call('app', 'edit', { fieldRef, operation: 'select_all' })
    return '已选中'
  })
  await ai.finish()
  await manager.waitForFunction(() => innerWidth === 660 && innerHeight === 520)
  assert.equal(
    await field.evaluate((el) => el.selectionEnd - el.selectionStart),
    privateText.length
  )
  assert.ok(!JSON.stringify(ai.requests).includes(privateText))
  await ai.send('关闭会话管理窗口。', function* () {
    yield call('app', 'window', { windowRef, operation: 'close' })
    return '已请求关闭'
  })
  await Promise.all([manager.waitForEvent('close'), ai.decide(/关闭会话管理/)])
  await ai.finish()
  await ai.send('再次检查刚关闭的窗口。', function* () {
    yield call('app', 'window', { windowRef, operation: 'show' }, 'denied')
    return '旧窗口已失效'
  })
  await ai.finish()
  assert.equal(app.windows().length, 1)
  console.log('[app] 窗口定位、移动、缩放、字段全选、隐私与关闭后拒绝通过')
}

async function dialogs(page, ai) {
  await ai.send('打开终端设置，移动到左上方，然后关闭。', function* () {
    const { data } = yield call('app', 'open', { page: 'settings', section: 'terminal' })
    const dialogRef = data.dialogRef
    assert.ok(dialogRef)
    const records = yield call('app', 'state', { include: ['dialogs'] })
    assert.equal(records.data.dialogs[0].dialogRef, dialogRef)
    yield call('app', 'dialog', { dialogRef, operation: 'focus' })
    yield call('app', 'dialog', { dialogRef, operation: 'move', position: { x: 15, y: 15 } })
    yield call('app', 'dialog', { dialogRef, operation: 'cancel' })
    return '已取消设置'
  })
  await ai.finish()
  await page.locator('.settings-modal').waitFor({ state: 'hidden' })
  console.log('[app] 仅限本任务的普通弹窗聚焦、移动和取消通过')
}

async function linksAndExit(desktop, ai) {
  const { page, app } = desktop
  // 原生命令只记录调用，不允许测试实际打开网页或替用户退出其它进程。
  await app.evaluate(({ shell, dialog }) => {
    const audit = { opened: [], quit: [] }
    globalThis.applicationTest = audit
    shell.openExternal = async (url) => {
      audit.opened.push(url)
    }
    dialog.showMessageBox = async (...args) => {
      const { message, defaultId, cancelId } = args.at(-1)
      audit.quit.push({ message, defaultId, cancelId })
      return { response: 0 }
    }
  })
  const url = 'http://127.0.0.1:65534/link-test'
  const server = await startSsh((stream) => stream.write(url + '\r\n$ '))
  try {
    await createSession(desktop, server, '选区演练')
    await login(desktop, server)
    await assertTerminalContains(page, url)
    for (const accept of [false, true]) {
      await ai.send(accept ? '请再打开选中的网页。' : '打开选区中的网页。', function* () {
        const tabs = yield call('tabs', 'list')
        const terminalRef = tabs.data.tabs[0].terminalRef
        const result = yield call('terminal_view', 'select', {
          terminalRef,
          mode: 'range',
          range: { start: 2, end: 2 }
        })
        assert.ok(result.data.linkRef)
        yield call('app', 'open_link', { linkRef: result.data.linkRef }, accept ? 'ok' : 'denied')
        return accept ? '已交给系统处理' : '已取消打开'
      })
      await ai.decide(/link-test/, { accept })
      await ai.finish()
      const opened = await app.evaluate(() => globalThis.applicationTest.opened)
      assert.deepEqual(opened, accept ? [url] : [])
      assert.ok(!JSON.stringify(ai.requests).includes(url))
    }
    await ai.send('申请退出应用。', function* () {
      yield call('app', 'quit')
      return '退出由系统对话框确认'
    })
    await ai.finish()
    const count = await app.evaluate(() => globalThis.applicationTest.quit)
    assert.deepEqual(count, [{ message: '确定退出 MeSSH 吗？', defaultId: 0, cancelId: 0 }])
    assert.equal(server.clients.size, 1)
    console.log('[app] 终端选区链接取消与确认、原生退出取消保留连接通过')
  } finally {
    await server.close()
  }
}

await withDesktop(values.executable, (desktop) =>
  withAssistant(desktop, async (ai) => {
    await preferences(desktop.page, ai)
    await windows(desktop, ai)
    await dialogs(desktop.page, ai)
    await linksAndExit(desktop, ai)
    console.log('[app] 应用与设置的 9 项新增动作通过')
  })
)
