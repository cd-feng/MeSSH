/* eslint-disable @typescript-eslint/explicit-function-return-type -- 独立的桌面集成测试。 */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { memory, withDesktop } from './desktop.mjs'
import { startModel } from './model.mjs'
import { waitForState } from './scenario.mjs'
import {
  assertTerminalContains,
  createSession,
  login,
  readOnlyDirectory,
  startSsh
} from './ssh.mjs'

const { values } = parseArgs({
  options: {
    executable: { type: 'string' },
    screenshots: { type: 'string' },
    keyless: { type: 'boolean' }
  }
})
const button = (scope, label) => scope.getByRole('button', { name: label, exact: true })
const panel = (page) => page.locator('.ai-panel')
const assistant = (page, text) =>
  panel(page).locator('.ai-message-assistant').filter({ hasText: text })
const getConfig = (page) => page.evaluate(() => window.api.ai.getConfig())
const idle = (page) => waitForState(page, (state) => !state.run)

async function picture(page, name) {
  if (!values.screenshots) return
  mkdirSync(values.screenshots, { recursive: true })
  await page.mouse.move(182, 16)
  await page
    .locator('.ant-tooltip:visible, .ant-message-notice:visible')
    .first()
    .waitFor({ state: 'hidden' })
  await page.screenshot({
    path: join(values.screenshots, name + '.png'),
    animations: 'disabled',
    omitBackground: true
  })
}

// 只有断言第一段文字已出现或服务端收到取消时，才允许发送后一段。
function heldReply(first, last) {
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const cancelled = Promise.withResolvers()
  return {
    async *stream(_request, signal) {
      signal.addEventListener('abort', () => cancelled.resolve(true), { once: true })
      started.resolve(true)
      yield first
      await Promise.race([release.promise, cancelled.promise])
      if (!signal.aborted) yield last
    },
    finish: release.resolve,
    async waitForStart() {
      assert.equal(
        await Promise.race([started.promise, delay(10000, false, { ref: false })]),
        true,
        '模拟网关没有收到请求'
      )
    },
    async expectCancelled() {
      assert.equal(
        await Promise.race([cancelled.promise, delay(5000, false, { ref: false })]),
        true,
        '模拟网关仍在等待，本次模型请求没有中止'
      )
    }
  }
}

async function openSettings(page) {
  await button(page.locator('.header-actions'), '设置').click()
  const modal = page.locator('.settings-modal')
  await modal.locator('.settings-nav-item').filter({ hasText: 'AI 助手' }).click()
  await modal.locator('.ai-settings').waitFor()
  return modal
}

async function dismissSettings(page, save) {
  const modal = page.locator('.settings-modal')
  await modal
    .locator('.settings-modal-footer-actions ' + (save ? '.ant-btn-primary' : '.ant-btn-default'))
    .click()
  await modal.waitFor({ state: 'hidden' })
}

async function configure({ page, userData }, gateway, key, enqueue) {
  const tools = page.locator('.session-tools')
  const ai = button(tools, 'AI 助手')
  await ai.waitFor()
  const order = await tools
    .locator(':scope > *')
    .evaluateAll((elements) =>
      elements.map((node) =>
        node.classList.contains('tool-divider') ? '|' : node.getAttribute('aria-label')
      )
    )
  assert.deepEqual(order.slice(-5), ['文件管理', '|', 'AI 助手', '|', '全屏'])
  assert.equal((await getConfig(page)).enabled, false)
  await ai.click()
  await button(panel(page), '配置 AI').click()
  const settings = page.locator('.ai-settings')
  const result = settings.locator('.ai-settings-result[role=status]')
  await settings.waitFor()
  assert.equal(gateway.requests.length + gateway.lists, 0)
  await settings.getByLabel('接口地址', { exact: true }).fill(gateway.baseUrl)
  if (key) await settings.getByLabel('API Key', { exact: true }).fill(key)
  else await settings.getByLabel('无密钥', { exact: true }).check()
  await button(settings, '获取模型列表').click()
  await result.filter({ hasText: '已获取' }).waitFor()
  assert.equal(gateway.lists, 1)
  const modelInput = settings.getByRole('combobox', { name: '模型 ID', exact: true })
  await modelInput.fill(gateway.model)
  await modelInput.press('Tab')
  await settings.locator('.ant-select:has(#settings-ai-reasoning)').click()
  await page
    .locator('.ant-select-dropdown:visible .ant-select-item-option-content')
    .filter({ hasText: /^中$/ })
    .click()

  const pending = heldReply('测试中', '迟到的测试回复')
  enqueue(pending.stream)
  await button(settings, '测试连接').click()
  await pending.waitForStart()
  await button(settings, '取消测试').click()
  await result.filter({ hasText: '已取消' }).waitFor()
  await pending.expectCancelled()
  enqueue('OK', { tool: 'check_connection', args: { action: 'ping' } }, 'OK')
  await button(settings, '测试连接').click()
  await result.filter({ hasText: '工具调用可用' }).waitFor()
  assert.match(await result.innerText(), /连接成功/)
  assert.match(JSON.stringify(gateway.requests.at(-1).messages.at(-1)), /pong/)
  assert.equal(gateway.requests.at(-1).reasoning_effort, 'medium')
  const enabled = settings.locator('#settings-ai-enabled')
  await button(settings, '启用 AI').click()
  assert.equal(await enabled.getAttribute('aria-checked'), 'true')
  assert.equal((await getConfig(page)).enabled, false, '尚未保存的设置不应生效')
  await dismissSettings(page, true)
  const saved = await getConfig(page)
  assert.equal(saved.baseUrl, gateway.baseUrl)
  assert.equal(saved.model, gateway.model)
  assert.equal(saved.enabled, true)
  assert.equal(saved.hasKey, Boolean(key))
  assert.equal(saved.reasoning, 'medium')
  assert.ok(!Object.hasOwn(saved, 'apiKey'))
  const general = await page.evaluate(() => window.api.store.getSettings())
  assert.ok(!JSON.stringify(general).includes(gateway.baseUrl))
  if (key) {
    assert.ok(!JSON.stringify([saved, general]).includes(key))
    assert.ok(!readFileSync(join(userData, 'messh.sqlite3')).includes(key), '测试密钥被明文保存')
  }
  await openSettings(page)
  const keyInput = settings.getByLabel('API Key', { exact: true })
  if (key) {
    assert.equal(await keyInput.inputValue(), '')
    assert.match(await keyInput.getAttribute('placeholder'), /已设置/)
  }
  await picture(page, 'ai-settings')
  if (key) {
    await settings.locator('#settings-ai-endpoint').fill(gateway.baseUrl + '/other')
    await button(settings, '获取模型列表').click()
    await result.filter({ hasText: /请.*API Key/ }).waitFor()
    assert.equal(gateway.lists, 1)
  }
  await modelInput.fill('discard-me')
  await dismissSettings(page, false)
  assert.deepEqual(await getConfig(page), saved)
  console.log('[ai] 未配置、模型列表、取消测试、工具往返、保存与取消通过')
}

async function send(page, text) {
  const input = panel(page).locator('textarea[aria-label="发给 AI 助手"]')
  await input.fill(text)
  await button(panel(page), '发送').click()
  await panel(page).locator('.ai-message-user').filter({ hasText: text }).waitFor()
}

function checkedResult(check, next) {
  return (body) => {
    const toolResult = body.messages.at(-1)
    assert.equal(toolResult.role, 'tool')
    const result = JSON.parse(toolResult.content)
    assert.equal(result.status, 'ok')
    check(result)
    return next
  }
}

async function conversation({ app, page }, gateway, enqueue) {
  const chat = panel(page)
  const title = '查看应用版本、AI 设置与操作帮助'
  if (!(await chat.isVisible())) await button(page.locator('.session-tools'), 'AI 助手').click()
  const version = await app.evaluate(({ app }) => app.getVersion())
  const draft = chat.getByRole('textbox', { name: '发给 AI 助手' })
  await draft.fill('拼音组词')
  await draft.dispatchEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true })
  await draft.press('Shift+Enter')
  assert.equal(await draft.inputValue(), '拼音组词\n')
  assert.equal((await page.evaluate(() => window.api.ai.getState())).conversations.length, 0)
  enqueue(
    { tool: 'app', args: { action: 'state', include: ['version'] } },
    checkedResult(({ data }) => assert.equal(data.version, version), {
      tool: 'settings',
      args: { action: 'read', section: 'ai' }
    }),
    checkedResult(
      ({ data }) => {
        assert.equal(data.model, gateway.model)
        assert.ok(!JSON.stringify(data).includes(gateway.baseUrl))
      },
      { tool: 'app', args: { action: 'help', tool: 'app' } }
    ),
    checkedResult(({ data }) => assert.ok(data.app?.state), '已核对应用版本')
  )
  await send(page, title)
  await chat.locator('.ai-step').first().waitFor()
  await assistant(page, '已核对应用版本').waitFor()
  await idle(page)
  assert.equal(await chat.locator('.ai-step').count(), 3)

  const before = gateway.requests.length
  enqueue(
    { tool: 'settings', args: { action: 'test_ai' } },
    'OK',
    { tool: 'check_connection', args: { action: 'ping' } },
    'OK',
    checkedResult(({ data }) => assert.ok(data.text && data.tools), '本次测试已完成')
  )
  await send(page, '测试当前模型连接')
  await button(chat, '开始测试').waitFor()
  assert.equal(gateway.requests.length, before + 1, '模型在用户确认之前开始调用测试服务')
  await picture(page, 'ai-confirm')
  await button(chat, '开始测试').click()
  await assistant(page, '本次测试已完成').waitFor()
  await idle(page)
  assert.equal(gateway.requests.length, before + 5)

  const streaming = heldReply('第一段内容', '，第二段内容。')
  enqueue(streaming.stream)
  await send(page, '分段输出')
  await assistant(page, '第一段内容').waitFor()
  assert.equal(await assistant(page, '第二段内容').count(), 0)
  await button(chat, '暂停').click()
  await button(chat, '继续').waitFor()
  await button(chat, '收起 AI 助手').click()
  await chat.waitFor({ state: 'hidden' })
  await button(page.locator('.session-tools'), '停止任务').waitFor()
  await button(page.locator('.session-tools'), 'AI 助手').click()
  await button(chat, '继续').click()
  streaming.finish()
  await assistant(page, '第一段内容，第二段内容。').waitFor()
  await idle(page)
  console.log('[ai] 应用工具、分段输出、暂停收起和继续通过', await memory(app))

  await button(chat, '新对话').click()
  await assistant(page, '第二段内容').waitFor({ state: 'hidden' })
  enqueue((body) => {
    assert.ok(!JSON.stringify(body.messages).includes(title), '新对话包含上次任务历史')
    return '独立回复'
  })
  await send(page, '第二次对话')
  await assistant(page, '独立回复').waitFor()
  await idle(page)
  await button(chat, '对话记录').click()
  await chat.locator('.ai-audit').filter({ hasText: 'settings.test_ai' }).first().waitFor()
  await page.locator('.ai-thread-item').filter({ hasText: title }).click()
  await assistant(page, '第二段内容').waitFor()
  assert.equal(await assistant(page, '独立回复').count(), 0)

  const stopped = heldReply('正在生成', '不应出现的迟到回复')
  enqueue(stopped.stream)
  await send(page, '停止测试')
  await assistant(page, '正在生成').waitFor()
  await button(chat, '停止').click()
  await stopped.expectCancelled()
  await idle(page)
  assert.equal(await assistant(page, '不应出现的迟到回复').count(), 0)
  console.log('[ai] 对话切换、上下文隔离、停止与取消远端请求通过')
}

async function resize({ app, page }, width, height) {
  await app.evaluate(
    ({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setSize(w, h),
    [width, height]
  )
  await page.waitForFunction(([w, h]) => innerWidth === w && innerHeight === h, [width, height])
}

async function checkLayout(desktop) {
  const { page } = desktop
  const html = page.locator('html')
  const handle = page.getByRole('separator', { name: '调整 AI 侧栏宽度' })
  const before = await panel(page).boundingBox()
  await handle.press('ArrowLeft')
  assert.equal((await panel(page).boundingBox()).width, before.width + 16)
  await handle.press('ArrowRight')
  assert.equal((await panel(page).boundingBox()).width, before.width)
  for (const [width, height] of [
    [900, 600],
    [1300, 840]
  ]) {
    await resize(desktop, width, height)
    const themes = new Set()
    for (let i = 0; i < 4; i++) {
      const theme = await html.getAttribute('data-theme')
      themes.add(theme)
      await page.evaluate(async () => {
        await document.fonts.ready
      })
      await page.waitForFunction(() => {
        const panel = document.querySelector('.ai-panel')
        const text = panel.querySelector('textarea')
        const term = document.querySelector('.terminal-view-active .terminal-container')
        const screen = term.querySelector('.xterm-screen').getBoundingClientRect()
        const box = term.getBoundingClientRect()
        const side = panel.getBoundingClientRect()
        const input = text.getBoundingClientRect()
        return (
          box.width >= 280 &&
          screen.width > 0 &&
          screen.height > 0 &&
          screen.right <= box.right + 1 &&
          screen.bottom <= box.bottom + 1 &&
          side.left >= box.right - 1 &&
          side.right <= innerWidth + 1 &&
          panel.scrollWidth <= panel.clientWidth + 1 &&
          input.width > 0 &&
          input.bottom <= innerHeight + 1
        )
      })
      await picture(page, 'ai-' + theme + '-' + width)
      await page.getByRole('button', { name: /点击切换/ }).click()
      await page.waitForFunction((value) => document.documentElement.dataset.theme !== value, theme)
    }
    assert.deepEqual(themes, new Set(['light', 'dark', 'cyberpunk', 'sakura']))
  }
  console.log('[ai] 四套主题 × 900×600 与 1300×840 布局通过')
}

async function checkSftp(desktop, files) {
  const { page } = desktop
  const dock = page.locator('.sftp-dock')
  const inner = dock.locator('.file-name').filter({ hasText: 'preview.log' })
  await button(page, '打开文件管理').click()
  await dock.locator('.file-name').filter({ hasText: 'demo' }).click()
  await inner.waitFor()
  assert.doesNotMatch(await dock.innerText(), /NaN/)
  await page.waitForFunction(() => {
    const box = document
      .querySelector('.terminal-view-active .terminal-container')
      .getBoundingClientRect()
    const dock = document.querySelector('.sftp-dock').getBoundingClientRect()
    const ai = document.querySelector('.ai-panel').getBoundingClientRect()
    return (
      box.width >= 280 &&
      box.right <= dock.left + 1 &&
      dock.width >= 400 &&
      dock.right <= ai.left + 1 &&
      ai.width >= 280
    )
  })
  await picture(page, 'ai-files-wide')
  await resize(desktop, 900, 600)
  await page.waitForFunction(() => {
    const visible = (selector) => !!document.querySelector(selector)?.getBoundingClientRect().width
    return visible('.ai-panel') !== visible('.sftp-dock')
  })
  const switchPanel = button(page.locator('.session-tools'), 'AI 助手')
  if (await panel(page).isVisible()) await switchPanel.click()
  await inner.waitFor()
  await picture(page, 'ai-files-narrow')
  await switchPanel.click()
  await panel(page).waitFor()
  await dock.waitFor({ state: 'hidden' })
  assert.equal(await dock.count(), 1)
  await switchPanel.click()
  await inner.waitFor()
  assert.equal(files.opened, 1)
  assert.equal(files.closed, 0)
  assert.equal(files.paths.at(-1), '/home/tester/demo')
  await button(dock, '关闭文件管理').click()
  await dock.waitFor({ state: 'detached' })
  if (!(await panel(page).isVisible())) await switchPanel.click()
  await panel(page).waitFor()
  console.log('[ai] 宽窗三栏、窄窗切换、保留 SFTP 子目录和连接通过')
}

async function manualConnection(desktop, gateway, enqueue) {
  const { app, page } = desktop
  const secret = 'demo-build-' + randomBytes(6).toString('hex')
  const files = readOnlyDirectory()
  let pending = ''
  const server = await startSsh((stream) => {
    stream.write('MeSSH · SSH 回环测试\r\n' + secret + '  ready\r\n$ ')
    stream.on('data', (bytes) => {
      pending += bytes.toString('utf8')
      if (pending === 'ping\r') stream.write('pong-private\r\n')
    })
  }, files.serve)
  try {
    await createSession(desktop, server, '手动 SSH')
    await login(desktop, server)
    await assertTerminalContains(page, secret)
    enqueue(
      { tool: 'app', args: { action: 'open', page: 'home' } },
      checkedResult(() => {}, '已打开会话选择器')
    )
    const [manager] = await Promise.all([
      app.waitForEvent('window', { timeout: 10000 }),
      send(page, '打开最近会话')
    ])
    await manager.locator('.session-manager').waitFor()
    assert.equal(await manager.evaluate(() => window.api.ai), undefined)
    await manager.close()
    await assistant(page, '已打开会话选择器').waitFor()
    await idle(page)
    console.log('[ai] 手动登录、打开最近会话和管理窗口隔离通过')
    await checkLayout(desktop)
    await checkSftp(desktop, files.state)
    enqueue('对话仍正常')
    await send(page, '确认当前对话状态')
    await assistant(page, '对话仍正常').waitFor()
    await idle(page)
    const body = JSON.stringify(gateway.requests)
    assert.ok(!body.includes(secret) && !body.includes(server.password), '自动上传了终端输出或密码')
    assert.equal(pending, '', '聊天时意外发送了远程输入')
    const calls = gateway.requests.length
    await openSettings(page)
    await page.locator('#settings-ai-enabled').click()
    await dismissSettings(page, true)
    assert.equal((await getConfig(page)).enabled, false)
    await page.locator('.terminal-view-active .xterm-helper-textarea').focus()
    await page.keyboard.type('ping')
    await page.keyboard.press('Enter')
    await assertTerminalContains(page, 'pong-private')
    assert.equal(pending, 'ping\r')
    assert.equal(gateway.requests.length, calls)
    assert.equal(server.counts.shell, 1)
    console.log('[ai] 管理窗口隔离、手动 SSH 与 AI 并用、停用后终端收发通过')
  } finally {
    await server.close()
  }
}

await withDesktop(values.executable, async (desktop) => {
  const canEncrypt = await desktop.app.evaluate(
    ({ safeStorage }) =>
      safeStorage.isEncryptionAvailable() &&
      (process.platform !== 'linux' ||
        !['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend()))
  )
  const key = canEncrypt && !values.keyless ? 'smoke-' + randomBytes(14).toString('hex') : undefined
  console.log('[ai] 回环认证', key ? '临时密钥' : '无密钥')
  const sequence = []
  const enqueue = (...replies) => sequence.push(...replies)
  const gateway = await startModel(
    (body, _index, signal) => {
      assert.equal(body.model, gateway.model)
      const next = sequence.shift()
      assert.ok(next, '模拟网关收到了预期外请求')
      return typeof next === 'function' ? next(body, signal) : next
    },
    { apiKey: key }
  )
  try {
    await configure(desktop, gateway, key, enqueue)
    await conversation(desktop, gateway, enqueue)
    await manualConnection(desktop, gateway, enqueue)
    assert.equal(sequence.length, 0)
  } finally {
    await gateway.close()
  }
})
