/* eslint-disable @typescript-eslint/explicit-function-return-type -- 临时回环测试服务。 */
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import ssh from 'ssh2'

/** 只接受回环连接，永远不在本机执行收到的文本。 */
export async function startSsh(onShell) {
  const host = '127.0.0.1'
  const username = 'messh-test'
  const password = randomBytes(16).toString('hex')
  const key = ssh.utils.generateKeyPairSync('ed25519')
  const encoded = key.public.split(' ')[1]
  const digest = createHash('sha256').update(Buffer.from(encoded, 'base64')).digest('base64')
  const fingerprint = 'SHA256:' + digest.replace(/=+$/, '')
  const clients = new Set()
  const counts = { auth: 0, shell: 0, pty: 0 }
  const server = new ssh.Server({ hostKeys: [key.private] }, (client, info) => {
    client.on('error', () => client.end())
    if (info.ip !== host) return client.end()
    clients.add(client)
    client.once('close', () => clients.delete(client))
    client.on('authentication', (request) => {
      if (
        request.method === 'password' &&
        request.username === username &&
        request.password === password
      ) {
        counts.auth++
        request.accept()
      } else request.reject(['password'])
    })
    client.on('session', (accept) => {
      const session = accept()
      session.on('exec', (_, reject) => reject())
      session.on('pty', (allow) => {
        counts.pty++
        allow()
      })
      session.on('shell', (allow) => {
        counts.shell++
        const stream = allow()
        stream.on('error', () => client.end())
        onShell(stream)
      })
    })
  })
  server.listen(0, host)
  await once(server, 'listening')
  const { port, address } = server.address()
  assert.equal(address, host)
  return {
    host,
    port,
    username,
    password,
    counts,
    clients,
    fingerprint,
    hostLine: `[${host}]:${port} ssh-ed25519 ${encoded}`,
    async close() {
      for (const client of clients) client.end()
      await new Promise((resolve) => server.close(resolve))
    }
  }
}

/** 使用实际会话编辑器和登录界面，不向数据库注入已认证状态。 */
export async function createSession({ app, page }, server, name, connect = true) {
  const [editor] = await Promise.all([
    app.waitForEvent('window', { timeout: 10000 }),
    page
      .getByRole('group', { name: '会话工具栏' })
      .getByRole('button', { name: '新建会话' })
      .click()
  ])
  await editor.getByLabel('会话名称').fill(name)
  await editor.getByLabel('主机地址').fill(server.host)
  await editor.getByRole('spinbutton', { name: '端口' }).fill(String(server.port))
  const button = editor.locator(
    connect ? '.form-footer .ant-btn-primary' : '.form-footer .ant-btn-default'
  )
  await Promise.all([editor.waitForEvent('close'), button.click()])
}

export async function login({ page, knownHosts }, server, { trust = true } = {}) {
  const login = page.locator('.login-dialog')
  await login.getByPlaceholder('服务器登录用户名').fill(server.username)
  await login.locator('.ant-btn-primary').click()
  if (trust) {
    const prompt = page.locator('.hostkey-modal')
    await prompt.waitFor()
    assert.equal(
      await prompt.locator('.hostkey-target').innerText(),
      `${server.host}:${server.port}`
    )
    assert.equal(await prompt.locator('.hostkey-hint code').textContent(), knownHosts)
    assert.equal(
      await prompt.locator('.hostkey-fingerprint').last().textContent(),
      server.fingerprint
    )
    await prompt.locator('.ant-btn-primary').click()
  }
  await login.locator('input[type=password]').fill(server.password)
  assert.ok(readFileSync(knownHosts, 'utf8').split(/\r?\n/).includes(server.hostLine))
  await login.locator('.ant-btn-primary').click()
  await page.locator('.status-connected').waitFor()
  await page.locator('.terminal-view-active .xterm-screen').waitFor()
}

/** WebGL 画布没有可检索的 DOM 文字。通过现有 xterm 搜索确认回显真正被解析。 */
export async function assertTerminalContains(page, text) {
  await page.getByRole('button', { name: '搜索终端内容' }).click()
  const input = page.getByRole('textbox', { name: '搜索终端内容' })
  await input.fill(text)
  await page
    .locator('.terminal-search-result')
    .filter({ hasText: /^\d+\/[1-9]\d*$/ })
    .waitFor()
  await input.press('Escape')
}
