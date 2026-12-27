/* eslint-disable @typescript-eslint/explicit-function-return-type -- 临时回环测试服务。 */
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import ssh from 'ssh2'

// ssh2 偶尔不能重新解析自己生成的临时 OpenSSH 文件。建服前先检查，避免误报为 UI 回归。
function fixtureKey() {
  for (let i = 0; i < 3; i++) {
    const key = ssh.utils.generateKeyPairSync('ed25519')
    if (!(ssh.utils.parseKey(key.private) instanceof Error)) return key
  }
  throw new Error('无法生成回环 SSH 测试主机密钥')
}

/** 只接受回环连接。默认拒绝 exec，可选协议适配器只允许预先核对的本机测试模板。 */
export async function startSsh(onShell, onSftp, preparePty) {
  const host = '127.0.0.1'
  const username = 'messh-test'
  const password = randomBytes(16).toString('hex')
  const key = fixtureKey()
  const encoded = key.public.split(' ')[1]
  const digest = createHash('sha256').update(Buffer.from(encoded, 'base64')).digest('base64')
  const fingerprint = 'SHA256:' + digest.replace(/=+$/, '')
  const clients = new Set()
  const counts = { auth: 0, shell: 0, pty: 0 }
  let rejectedExecs = 0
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
      let hasPty = false
      session.on('exec', (allow, reject, { command }) => {
        const open = hasPty && preparePty?.(command)
        if (!open) {
          rejectedExecs++
          return reject()
        }
        const channel = allow()
        channel.on('error', () => client.end())
        open(channel)
      })
      session.on('sftp', (allow, reject) => {
        if (!onSftp) return reject()
        const sftp = allow()
        sftp.on('error', () => client.end())
        onSftp(sftp)
      })
      session.on('pty', (allow) => {
        hasPty = true
        counts.pty++
        allow()
      })
      session.on('shell', (allow) => {
        counts.shell++
        const stream = allow()
        stream.on('error', () => client.end())
        if (onShell) onShell(stream)
        else stream.close()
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
    get rejectedExecs() {
      return rejectedExecs
    },
    fingerprint,
    hostLine: `[${host}]:${port} ssh-ed25519 ${encoded}`,
    async close() {
      for (const client of clients) client.end()
      await new Promise((resolve) => server.close(resolve))
    }
  }
}

/** 两级内存目录。用子目录证明切换侧栏后保持了文件视图和 SFTP Channel。 */
export function readOnlyDirectory() {
  const home = '/home/tester'
  const timestamp = Math.floor(Date.now() / 1000)
  const state = { opened: 0, closed: 0, paths: [] }
  function serve(sftp) {
    state.opened++
    const directory = (path) => path === home || path === home + '/demo'
    const handles = new Map()
    let next = 0
    sftp.once('close', () => state.closed++)
    sftp.on('REALPATH', (id) => sftp.name(id, [{ filename: home, longname: '', attrs: {} }]))
    sftp.on('OPENDIR', (id, path) => {
      if (!directory(path)) return sftp.status(id, 2)
      state.paths.push(path)
      const handle = Buffer.from(String(++next))
      handles.set(handle.toString(), path)
      sftp.handle(id, handle)
    })
    sftp.on('READDIR', (id, handle) => {
      const path = handles.get(handle.toString())
      if (!path) return sftp.status(id, 1)
      handles.delete(handle.toString())
      const filename = path === home ? 'demo' : 'preview.log'
      const attrs = {
        mode: path === home ? 0o40755 : 0o100644,
        size: 64,
        atime: timestamp,
        mtime: timestamp
      }
      sftp.name(id, [{ filename, longname: filename, attrs }])
    })
    sftp.on('CLOSE', (id) => sftp.status(id, 0))
  }
  return { serve, state }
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
  const button = editor.getByRole('button', { name: connect ? '保存并连接' : /^保\s*存$/ })
  await Promise.all([editor.waitForEvent('close'), button.click()])
}

export async function login({ page, knownHosts }, server, { trust = true, remember = false } = {}) {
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
  if (remember) await login.getByRole('checkbox', { name: '记住密码' }).check()
  assert.ok(readFileSync(knownHosts, 'utf8').split(/\r?\n/).includes(server.hostLine))
  await login.locator('.ant-btn-primary').click()
  await page.locator('.status-connected').waitFor()
  await page.locator('.terminal-view-active .xterm-screen').waitFor()
}

/** WebGL 画布没有可检索的 DOM 文字。通过现有 xterm 搜索确认回显真正被解析。 */
export async function assertTerminalContains(page, text) {
  await page.getByRole('button', { name: '搜索终端内容' }).click()
  const input = page.getByRole('textbox', { name: '搜索终端内容' })
  // 每个标签保留上次搜索字串。先清空，保证反复核对同一标记也触发检索。
  await input.clear()
  await input.fill(text)
  await page
    .locator('.terminal-search-result')
    .filter({ hasText: /^\d+\/[1-9]\d*$/ })
    .waitFor()
  await input.press('Escape')
  // 终端搜索在下一帧交还焦点，等待它完成后再开始填写下一条对话。
  await page.waitForFunction(() =>
    document.activeElement?.classList.contains('xterm-helper-textarea')
  )
}
