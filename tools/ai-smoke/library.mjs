/* eslint-disable @typescript-eslint/explicit-function-return-type -- 隔离窗口、测试密钥和本机对话框替身。 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import ssh from 'ssh2'
import { withDesktop } from './desktop.mjs'
import { createSession } from './ssh.mjs'
import { withAssistant, call } from './scenario.mjs'

const { values } = parseArgs({ options: { executable: { type: 'string' } } })
const name = '密钥测试会话'

async function localFiles({ root, app }) {
  const input = join(root, 'fixture-only-' + randomUUID())
  const output = join(root, 'export-' + randomUUID() + '.pub')
  const pair = ssh.utils.generateKeyPairSync('rsa', { bits: 2048 })
  writeFileSync(input, pair.private, { mode: 0o600 })
  const stub = await app.evaluate(
    ({ app, dialog, clipboard }, { input, output }) => {
      const state = { copied: '', exports: 0, imports: 0 }
      app[Symbol.for('messh.test.library')] = state
      const write = async (text) => {
        state.copied = text
      }
      Object.defineProperty(clipboard, 'writeText', { configurable: true, value: write })
      const choose = async () => {
        state.imports++
        return { canceled: false, filePaths: [input] }
      }
      const save = async () => {
        state.exports++
        return { canceled: false, filePath: output }
      }
      dialog.showOpenDialog = choose
      dialog.showSaveDialog = save
      return (
        clipboard.writeText === write &&
        dialog.showOpenDialog === choose &&
        dialog.showSaveDialog === save
      )
    },
    { input, output }
  )
  assert.ok(stub, '未能隔离剪贴板和文件选择器')
  return { input, output }
}

async function navigation(desktop, ai) {
  const { app, page } = desktop
  await createSession(desktop, { host: '127.0.0.1', port: 2022 }, name, false)
  const waiting = app.waitForEvent('window', { timeout: 15000 })
  await ai.send('新建一个终端标签。', function* () {
    yield call('tabs', 'new')
    return '请选择会话'
  })
  const manager = await waiting
  await manager.locator('.session-manager .connection-item').first().waitFor()
  assert.equal(await manager.evaluate(() => typeof window.api.ai), 'undefined')
  await ai.finish()
  let sessionRef, windowRef, groupRef
  await page.bringToFront()
  await ai.send('刷新目录，定位密钥测试会话。', function* () {
    const state = yield call('app', 'state', { include: ['windows'] })
    windowRef = state.data.windows.find((w) => w.role === 'manager').windowRef
    const found = yield call('sessions', 'find', { query: name })
    ;({ sessionRef, groupRef } = found.data.sessions[0])
    yield call('sessions', 'refresh', { windowRef })
    yield call('sessions', 'select', { windowRef, sessionRef })
    return '已找到会话'
  })
  await ai.finish()
  await manager.locator('.connection-item[aria-selected="true"]').waitFor()
  for (const expanded of [false, true]) {
    await page.bringToFront()
    await ai.send(expanded ? '展开默认分组' : '折叠默认分组', function* () {
      yield call('groups', 'expand', { windowRef, groupRefs: [groupRef], expanded })
      return expanded ? '已展开' : '已折叠'
    })
    await ai.finish()
    await manager.locator('.connection-item').waitFor({ state: expanded ? 'visible' : 'hidden' })
  }
  await manager.close()
  await page.bringToFront()
  console.log('[library] 标签入口、跨窗口选择、刷新与展开折叠通过')
  return sessionRef
}

async function keyActions(desktop, ai, files) {
  const { app, page } = desktop
  let keyRef, extra
  await ai.send('创建测试密钥并导出公钥，再导入本地示例。', function* () {
    const generated = yield call('keys', 'generate', { name: '仅供测试', algorithm: 'ED25519' })
    assert.ok(generated.data.publicKeySaved)
    keyRef = generated.data.keyRef
    yield call('keys', 'rename', { keyRef, name: '测试密钥' })
    const imported = yield call('keys', 'import', { name: '临时导入' })
    extra = imported.data.keyRef
    yield call('keys', 'public_key', { keyRef, destination: 'clipboard' })
    const entries = yield call('keys', 'list', { includeUsage: true })
    assert.equal(entries.data.keys.length, 2)
    for (const key of entries.data.keys) assert.ok(!key.publicKey && !key.privateKeyRaw)
    return '已创建两项记录'
  })
  for (const match of [/生成 SSH 密钥/, /重命名密钥/, /导入 SSH 私钥/, /复制公钥到本机剪贴板/])
    await ai.decide(match)
  await ai.finish()
  const publicKey = readFileSync(files.output, 'utf8').trim()
  const stats = await app.evaluate(({ app }) => app[Symbol.for('messh.test.library')])
  assert.equal(stats.copied.trim(), publicKey)
  assert.equal(stats.imports, 1)
  assert.equal(stats.exports, 1)
  assert.match(publicKey, /^ssh-ed25519 /)
  const keys = await page.evaluate(() => window.api.store.getKeys())
  assert.deepEqual(
    keys.map((k) => k.name),
    ['测试密钥', '临时导入']
  )
  assert.ok(!JSON.stringify(ai.requests).includes(publicKey))
  console.log('[library] 隔离生成、导入、重命名、查询及模拟剪贴板通过')
  return { keyRef, extra }
}

async function configureLogin(desktop, ai, sessionRef, keys) {
  const { page, app } = desktop
  const secret = 'synthetic-' + randomUUID()
  for (const mode of ['password_form', 'key']) {
    const waiter = app.waitForEvent('window', { timeout: 18000 })
    await ai.send('在本机编辑登录方式 ' + mode, function* () {
      const updated = yield call('sessions', 'login_options', {
        sessionRef,
        mode,
        user: 'fixture',
        ...(mode === 'key' ? { keyRef: keys.keyRef } : {})
      })
      sessionRef = updated.data.sessionRef
      return '已处理 ' + mode
    })
    await ai.decide(/本机凭据编辑器/)
    const editor = await waiter
    await editor.locator('.session-editor').waitFor()
    await editor.waitForFunction(() => document.querySelector('#username')?.value === 'fixture')
    if (mode === 'password_form') await editor.locator('#password').fill(secret)
    else await editor.getByText('测试密钥', { exact: true }).first().waitFor()
    await Promise.all([
      editor.waitForEvent('close'),
      editor.locator('.form-footer .ant-btn-default').last().click()
    ])
    await ai.finish()
    const [summary] = await page.evaluate(() => window.api.store.getConnections())
    assert.equal(summary.authType, mode === 'key' ? 'key' : 'password')
    assert.equal(summary.username, 'fixture')
  }
  await ai.send('删除仍在使用的密钥。', function* () {
    yield call('keys', 'delete', { keyRefs: [keys.keyRef] }, 'denied')
    return '已阻止删除'
  })
  await ai.finish()
  await ai.send('改为连接时询问，然后删除两个测试密钥。', function* () {
    yield call('sessions', 'login_options', { sessionRef, mode: 'ask' })
    yield call('keys', 'delete', { keyRefs: [keys.keyRef, keys.extra] })
    return '已移除密钥'
  })
  await ai.decide(/改为连接时询问/)
  await ai.decide(/删除本机密钥/)
  await ai.finish()
  assert.equal(await page.evaluate(async () => (await window.api.store.getKeys()).length), 0)
  assert.ok(!JSON.stringify(ai.requests).includes(secret))
  assert.ok(!readFileSync(join(desktop.userData, 'messh.sqlite3')).includes(secret))
  console.log('[library] 本机凭据表单、口令隔离、关联保护、批量删除通过')
}

await withDesktop(values.executable, (desktop) =>
  withAssistant(desktop, async (ai) => {
    const files = await localFiles(desktop)
    const sessionRef = await navigation(desktop, ai)
    const keys = await keyActions(desktop, ai, files)
    await configureLogin(desktop, ai, sessionRef, keys)
    const model = JSON.stringify(ai.requests)
    for (const secret of [
      files.input,
      files.output,
      'BEGIN OPENSSH PRIVATE KEY',
      'BEGIN RSA PRIVATE KEY'
    ])
      assert.ok(!model.includes(secret))
    assert.equal(
      [...ai.invoked].filter((s) => !['sessions.find', 'app.state'].includes(s)).length,
      11
    )
    console.log('[library] 11 项操作通过')
  })
)
