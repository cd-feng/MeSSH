/* eslint-disable @typescript-eslint/explicit-function-return-type -- 独立桌面测试。 */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { parseArgs } from 'node:util'
import { memory, withDesktop } from './desktop.mjs'
import { assertTerminalContains, createSession, login, startSsh } from './ssh.mjs'

async function baseline(desktop) {
  const { app, page } = desktop
  const name = 'SSH 回环测试'
  const token = 'smoke-' + randomBytes(6).toString('hex')
  let replies = 0
  const server = await startSsh((stream) => {
    let pending = ''
    stream.write('MeSSH loopback\r\n$ ')
    stream.on('data', (data) => {
      pending += data.toString('utf8')
      if (pending === 'ping\r') {
        replies++
        pending = ''
        stream.write('ping\r\n' + token + '\r\n$ ')
      }
    })
  })
  try {
    await createSession(desktop, server, name)
    await login(desktop, server)
    // 服务端接受 Shell 的时刻可能早于客户端输入队列建立。等待真实终端收到第一屏。
    await assertTerminalContains(page, 'MeSSH loopback')
    await page.locator('.terminal-view-active .xterm-helper-textarea').focus()
    await page.keyboard.type('ping')
    await page.keyboard.press('Enter')
    await assertTerminalContains(page, token)
    assert.deepEqual(server.counts, { auth: 1, pty: 1, shell: 1 })
    assert.equal(replies, 1)
    assert.equal(await page.locator('.tab-item').count(), 1)
    console.log('[ssh] 新建、主机信任、登录、可见终端收发通过', await memory(app))

    const closeTab = page.getByRole('button', { name: '关闭 ' + name })
    const confirm = page.locator('.confirm-close-tab')
    await closeTab.click()
    await confirm.locator('.ant-btn-default').click()
    await confirm.waitFor({ state: 'detached' })
    assert.equal(server.clients.size, 1)
    await closeTab.click()
    const [client] = server.clients
    await Promise.all([
      once(client, 'close', { signal: AbortSignal.timeout(10000) }),
      confirm.locator('.disconnect-confirm').click()
    ])
    await page.locator('.recent-card').filter({ hasText: name }).waitFor()
    assert.equal(server.clients.size, 0)
    console.log('[ssh] 取消关闭保持连接、确认关闭清理连接通过')
  } finally {
    await server.close()
  }
}

const { values } = parseArgs({ options: { executable: { type: 'string' } } })
await withDesktop(values.executable, baseline)
