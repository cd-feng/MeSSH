/* eslint-disable @typescript-eslint/explicit-function-return-type -- 第 2 阶段桌面操作回归。 */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { withDesktop } from './desktop.mjs'
import { call, withAssistant } from './scenario.mjs'
import { assertTerminalContains, login, startSsh } from './ssh.mjs'

const { values } = parseArgs({
  options: { executable: { type: 'string' }, screenshots: { type: 'string' } }
})
const stored = (page) => page.evaluate(() => window.api.store.getConnections())
const testGroup = '杭州测试组'
const archiveGroup = '备用组'
const initialName = '杭州测试机'
const finalName = '杭州开发机'
const backupName = '备用测试机'
const sessionData = (server, name, groupRef) => ({
  host: server.host,
  port: server.port,
  name,
  groupRef
})

async function shot(page, name) {
  if (!values.screenshots) return
  mkdirSync(values.screenshots, { recursive: true })
  await page.mouse.move(180, 16)
  await page.screenshot({
    path: join(values.screenshots, 'catalog-' + name + '.png'),
    animations: 'disabled',
    omitBackground: true
  })
}

async function prepareGroups(ai) {
  let primaryGroup
  let secondaryGroup
  await ai.send(
    '新建杭州测试组和归档组，再将归档组改名为备用组，放到杭州测试组前面。',
    function* () {
      const initial = yield call('groups', 'list', { includeCounts: true })
      assert.equal(initial.data.groups.length, 1)
      assert.equal(initial.data.groups[0].isDefault, true)
      assert.equal(initial.data.groups[0].count, 0)
      const primary = yield call('groups', 'create', { name: testGroup })
      const archive = yield call('groups', 'create', { name: '归档组' })
      const renamed = yield call('groups', 'rename', {
        groupRef: archive.data.groupRef,
        name: archiveGroup
      })
      yield call('groups', 'move', {
        groupRef: renamed.data.groupRef,
        anchorRef: primary.data.groupRef,
        position: 'before'
      })
      const { data } = yield call('groups', 'list')
      assert.deepEqual(
        data.groups.map((group) => group.name),
        ['默认分组', archiveGroup, testGroup]
      )
      primaryGroup = data.groups[2].groupRef
      secondaryGroup = data.groups[1].groupRef
      return '分组新建、改名与排序完成'
    }
  )
  await ai.decide(/杭州测试组/)
  await ai.decide(/归档组/)
  await ai.decide(/备用组/)
  await ai.decide(/杭州测试组/)
  await ai.finish()
  return { primaryGroup, secondaryGroup }
}

async function connectPrimary(desktop, ai, server, groupRef) {
  const { page, app } = desktop
  const params = { ...sessionData(server, initialName, groupRef), afterSave: 'connect' }
  await ai.send('帮我添加杭州测试机并连接，先让我核对地址。', function* () {
    yield call('sessions', 'create', params, 'denied')
    return '未批准，本次没有新增会话'
  })
  await ai.decide(/杭州测试机/, { accept: false })
  await ai.finish()
  assert.deepEqual(await stored(page), [])
  assert.equal(server.clients.size, 0)
  assert.equal(await page.locator('.login-dialog').count(), 0)

  let opened
  const remember = await app.evaluate(
    ({ safeStorage }) =>
      safeStorage.isEncryptionAvailable() &&
      (process.platform !== 'linux' ||
        !['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend()))
  )
  await ai.send(
    `新建会话“${initialName}”，地址 ${server.host}:${server.port}，加入${testGroup}，保存并连接。`,
    function* () {
      const result = yield call('sessions', 'create', params)
      opened = result.data
      assert.ok(opened.sessionRef && opened.tabRef && opened.terminalRef)
      return '会话已保存，终端已打开'
    }
  )
  await ai.card.waitFor()
  await shot(page, 'create')
  await ai.decide(new RegExp(String(server.port)))
  await login(desktop, server, { remember })
  await ai.finish()
  await assertTerminalContains(page, 'PRIMARY-1')
  const rows = await stored(page)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].port, server.port)
  assert.equal(rows[0].name, initialName)
  assert.ok(rows[0].lastConnectedAt)
  assert.equal(rows[0].username, remember ? server.username : '')
  console.log('[catalog] 拒绝不写入、确认保存并登录、真实终端通过')
  return { opened, remember }
}

async function renameAndReconnect(desktop, ai, server, { opened, remember }) {
  const { page } = desktop
  await ai.send('把刚才的杭州测试机改名为杭州开发机，标识色改成绿色，别改登录信息。', function* () {
    const found = yield call('sessions', 'find', { query: initialName })
    assert.equal(found.data.sessions.length, 1)
    const { sessionRef } = found.data.sessions[0]
    const detail = yield call('sessions', 'get', { sessionRef })
    assert.equal(detail.data.name, initialName)
    yield call('sessions', 'update', { sessionRef, patch: { name: finalName, color: '#198754' } })
    return '会话已改名'
  })
  await ai.decide(/杭州开发机/)
  await ai.finish()
  const [row] = await stored(page)
  assert.equal(row.name, finalName)
  assert.equal(row.color, '#198754')
  assert.equal(row.username, remember ? server.username : '')

  const [peer] = server.clients
  peer.end()
  await page.locator('.status-disconnected').waitFor()
  await ai.send('重新连接刚才断开的杭州开发机标签。', function* () {
    const before = yield call('tabs', 'list')
    assert.equal(before.data.tabs.length, 1)
    const [tab] = before.data.tabs
    assert.equal(tab.tabRef, opened.tabRef)
    assert.equal(tab.status, 'disconnected')
    const result = yield call('tabs', 'reconnect', { tabRef: tab.tabRef })
    assert.equal(result.data.tabRef, opened.tabRef)
    assert.ok(result.data.terminalRef)
    assert.notEqual(result.data.terminalRef, opened.terminalRef)
    const after = yield call('tabs', 'list')
    assert.equal(after.data.tabs.length, 1)
    assert.equal(after.data.tabs[0].terminalRef, result.data.terminalRef)
    return '已在原标签重新连接'
  })
  await page.waitForFunction(
    () => !!document.querySelector('.ai-approval, .login-dialog, .status-connected')
  )
  if (await ai.card.isVisible()) await ai.decide(/杭州|重连/)
  if (!remember) await login(desktop, server, { trust: false })
  await ai.finish()
  await assertTerminalContains(page, 'PRIMARY-2')
  // 此服务只支持普通 Shell，两次 AI 连接都须从受限 exec 安全回退。
  assert.equal(server.rejectedExecs, 2)
  assert.deepEqual(server.counts, { auth: 2, pty: 4, shell: 2 })
  assert.equal(await page.locator('.tab-item').count(), 1)
  console.log('[catalog] 读取与更新元数据、保留登录方式、同标签重连通过')
}

async function openSecond(desktop, ai, server, groupRef) {
  const { page } = desktop
  let backup
  await ai.send(
    `新建${backupName}，地址 ${server.host}:${server.port}，放在${archiveGroup}。先不连接。`,
    function* () {
      const result = yield call('sessions', 'create', sessionData(server, backupName, groupRef))
      backup = result.data.sessionRef
      return '备用会话已保存'
    }
  )
  await ai.decide(/备用测试机/)
  await ai.finish()
  assert.equal(server.clients.size, 0)

  await ai.send('开始连接备用测试机，随后取消这一次登录。', function* () {
    const pending = yield call('tabs', 'open', { sessionRef: backup, wait: false })
    assert.ok(pending.data.attemptRef)
    yield call('tabs', 'cancel_open', { attemptRef: pending.data.attemptRef })
    return '已取消待登录连接'
  })
  await ai.finish()
  await page.locator('.login-dialog').waitFor({ state: 'hidden' })
  assert.equal(server.counts.auth, 0)
  assert.equal(await page.locator('.tab-item').count(), 1)

  await ai.send('把备用测试机改名为杭州开发机。', function* () {
    const result = yield call('sessions', 'update', {
      sessionRef: backup,
      patch: { name: finalName }
    })
    backup = result.data.sessionRef
    return '备用会话已改名'
  })
  await ai.decide(/杭州开发机/)
  await ai.finish()

  let target
  await ai.send('登录杭州开发机。若有重名，请让我选择。', function* () {
    const match = yield call('sessions', 'find', { query: finalName })
    assert.equal(match.data.sessions.length, 1)
    assert.equal(match.data.sessions[0].sessionRef, backup)
    const opened = yield call('tabs', 'open', { sessionRef: backup })
    target = opened.data.tabRef
    assert.ok(target)
    return '已打开所选服务器'
  })
  await ai.card.getByRole('radio').first().waitFor()
  assert.equal(await ai.card.getByRole('radio').count(), 2)
  assert.equal(server.counts.auth, 0)
  await shot(page, 'choose')
  await ai.decide(/杭州开发机/, { choose: String(server.port) })
  await login(desktop, server)
  await ai.finish()
  await assertTerminalContains(page, 'BACKUP-1')
  assert.equal(await page.locator('.tab-item').count(), 2)
  console.log('[catalog] 取消待登录尝试、同名会话点选及第二终端通过')
  return target
}

async function arrangeTabs(desktop, ai, firstTab, otherTab, secondary) {
  const { page } = desktop
  await ai.send('切换回第一台，把它的标签移至第二台右侧。', function* () {
    yield call('tabs', 'activate', { tabRef: firstTab })
    yield call('tabs', 'move', { tabRef: firstTab, anchorRef: otherTab, position: 'after' })
    const { data } = yield call('tabs', 'list')
    assert.deepEqual(
      data.tabs.map((tab) => tab.tabRef),
      [otherTab, firstTab]
    )
    assert.equal(data.tabs[1].active, true)
    return '标签已切换、移动'
  })
  await ai.finish()
  await assertTerminalContains(page, 'PRIMARY-2')
  await ai.send('断开并关闭备用服务器的标签，保留会话配置。', function* () {
    yield call('tabs', 'close', { tabRefs: [otherTab] })
    return '已关闭备用标签'
  })
  const [peer] = secondary.clients
  await Promise.all([
    once(peer, 'close', { signal: AbortSignal.timeout(10000) }),
    ai.decide(/关闭/)
  ])
  await ai.finish()
  assert.equal(await page.locator('.tab-item').count(), 1)
  assert.equal((await stored(page)).length, 2)
  console.log('[catalog] 标签激活、排序、关闭后保留配置通过')
}

async function archiveAndDelete(desktop, ai, primary, secondary) {
  const { page } = desktop
  await ai.send('把备用会话移到杭州测试组首位，删除该分组并保留两条会话。', function* () {
    const a = yield call('sessions', 'find', { port: primary.port })
    const b = yield call('sessions', 'find', { port: secondary.port })
    const [target] = a.data.sessions
    const [source] = b.data.sessions
    assert.notEqual(target.groupRef, source.groupRef)
    yield call('sessions', 'move', {
      sessionRefs: [source.sessionRef],
      groupRef: target.groupRef,
      anchorRef: target.sessionRef,
      position: 'before'
    })
    yield call('groups', 'delete', { groupRef: target.groupRef })
    return '两条会话已回到默认分组'
  })
  await ai.decide(/杭州测试组/)
  await ai.decide(/删除分组/)
  await ai.finish()
  const current = await stored(page)
  assert.deepEqual(
    current.map((row) => row.port),
    [secondary.port, primary.port]
  )
  assert.ok(current.every((row) => row.groupId === 'default'))

  await ai.send(`删除本地会话 ${primary.host}:${primary.port}，保留在线终端。`, function* () {
    const found = yield call('sessions', 'find', { port: primary.port })
    yield call('sessions', 'delete', { sessionRefs: [found.data.sessions[0].sessionRef] })
    return '删除本地配置完成，保留在线终端'
  })
  await ai.card.waitFor()
  await shot(page, 'delete')
  await ai.decide(new RegExp(String(primary.port)))
  await ai.finish()
  assert.deepEqual(
    (await stored(page)).map((row) => row.port),
    [secondary.port]
  )
  assert.equal(primary.clients.size, 1)
  await page.locator('.terminal-view-active .xterm-helper-textarea').focus()
  await page.keyboard.type('ping')
  await page.keyboard.press('Enter')
  await assertTerminalContains(page, 'STILL-ONLINE')
  console.log('[catalog] 跨组移动、分组删除归默认、删除配置保留真实连接通过')
}

async function staleApproval({ app, page }, ai, server) {
  const draft = sessionData(server, '临时回环会话')
  const attempted = { ...draft, afterSave: 'connect' }
  let sessionRef
  await ai.send('保存并登录临时回环会话。', function* () {
    const result = yield call('sessions', 'create', attempted, 'partial')
    assert.equal(result.data.saved, true)
    sessionRef = result.data.sessionRef
    assert.ok(sessionRef)
    // 模拟模型在收到部分成功后重复提交，不能再建同一条会话或重复登录。
    yield call('sessions', 'create', attempted, 'denied')
    return '连接已取消，已保存的会话保留一份'
  })
  await ai.decide(/临时回环会话/)
  const login = page.locator('.login-dialog')
  await login.getByPlaceholder('服务器登录用户名').waitFor()
  await login.locator('.ant-btn-default').click()
  await ai.finish()
  assert.equal((await stored(page)).filter((c) => c.name === draft.name).length, 1)
  assert.equal(server.counts.auth, 2)
  assert.equal(await page.locator('.tab-item').count(), 1)

  await ai.send('把临时回环会话改名为新名称。', function* () {
    const result = yield call(
      'sessions',
      'update',
      { sessionRef, patch: { name: '新名称' } },
      'denied'
    )
    assert.equal(result.errorCode, 'BINDING_EXPIRED')
    return '记录已变更，没有覆盖用户修改'
  })
  await ai.card.waitFor()
  const [manager] = await Promise.all([
    app.waitForEvent('window', { timeout: 10000 }),
    page.getByRole('button', { name: '打开会话管理', exact: true }).click()
  ])
  const [editor] = await Promise.all([
    app.waitForEvent('window', { timeout: 10000 }),
    manager.getByRole('button', { name: '编辑 ' + draft.name, exact: true }).click()
  ])
  assert.equal(await editor.evaluate(() => window.api.ai), undefined)
  await editor.getByLabel('会话名称').fill('手动更新')
  await Promise.all([
    editor.waitForEvent('close'),
    editor.getByRole('button', { name: /^保\s*存$/ }).click()
  ])
  await manager.getByText('手动更新', { exact: true }).waitFor()
  await manager.close()
  await ai.decide(/新名称/)
  await ai.finish()
  assert.equal((await stored(page)).find((c) => c.port === server.port)?.name, '手动更新')

  await ai.panel.getByRole('button', { name: '新对话' }).click()
  await ai.send('查看上次对话中的会话。', function* () {
    const result = yield call('sessions', 'get', { sessionRef }, 'denied')
    assert.equal(result.errorCode, 'BINDING_EXPIRED')
    return '请在当前对话重新选择'
  })
  await ai.finish()
  console.log('[catalog] 保存后取消登录、阻止重复提交、跨窗口更新冲突与跨对话拒绝通过')
}

await withDesktop(values.executable, (desktop) =>
  withAssistant(desktop, async (ai) => {
    let serial = 0
    const primary = await startSsh((stream) => {
      stream.write('PRIMARY-' + ++serial + '\r\n$ ')
      let input = ''
      stream.on('data', (data) => {
        input += data.toString('utf8')
        if (input === 'ping\r') stream.write('STILL-ONLINE\r\n')
      })
    })
    const secondary = await startSsh((stream) => stream.write('BACKUP-1\r\n$ '))
    try {
      const { primaryGroup, secondaryGroup } = await prepareGroups(ai)
      const first = await connectPrimary(desktop, ai, primary, primaryGroup)
      await renameAndReconnect(desktop, ai, primary, first)
      const second = await openSecond(desktop, ai, secondary, secondaryGroup)
      await arrangeTabs(desktop, ai, first.opened.tabRef, second, secondary)
      await archiveAndDelete(desktop, ai, primary, secondary)
      await staleApproval(desktop, ai, primary)
      const traffic = JSON.stringify(ai.requests)
      for (const value of [
        primary.password,
        secondary.password,
        'PRIMARY-1',
        'BACKUP-1',
        'STILL-ONLINE'
      ]) {
        assert.ok(!traffic.includes(value), '模型收到了未授权的 SSH 数据')
      }
      assert.equal(ai.invoked.size, 18)
      console.log('[catalog] 18 个动作全部完成。登录密码和终端输出未传给模型。')
    } finally {
      await Promise.all([primary.close(), secondary.close()])
    }
  })
)
