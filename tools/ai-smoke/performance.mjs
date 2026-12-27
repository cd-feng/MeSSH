/* eslint-disable @typescript-eslint/explicit-function-return-type -- Windows 生产应用隔离回环性能验收。 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { block } from '../terminal-bench/fixture.mjs'
import { withDesktop } from './desktop.mjs'
import { startModel } from './model.mjs'
import { waitForState } from './scenario.mjs'
import { createSession, login, startSsh } from './ssh.mjs'
import {
  startMainMeter,
  finishMainMeter,
  startRendererMeter,
  finishRendererMeter,
  summarize
} from './performance-monitor.mjs'

const { values } = parseArgs({
  options: {
    executable: { type: 'string' },
    output: { type: 'string' },
    rounds: { type: 'string', default: '1' },
    mode: { type: 'string', default: 'all' },
    smoke: { type: 'boolean' },
    'diagnostic-unthrottled': { type: 'boolean' }
  }
})
const rounds = Number(values.rounds)
const modes = ['disabled', 'open', 'stream']
assert.ok(Number.isInteger(rounds) && rounds > 0 && rounds <= 5)
assert.ok(values.mode === 'all' || modes.includes(values.mode))
const unthrottled = Boolean(values['diagnostic-unthrottled'])
const scenarios = values.smoke
  ? [
      ['idle', 6, 75, 0],
      ['mixed', 6, 130, 5],
      ['burst', 0, 0, 2]
    ]
  : [
      ['idle', 80, 75, 0],
      ['mixed', 80, 147, 60],
      ['burst', 0, 0, 50]
    ]
if (values.output) mkdirSync(values.output, { recursive: true })
const wait = async (check, maxMs, message) => {
  const expires = performance.now() + maxMs
  while (!check()) {
    if (performance.now() > expires) throw new Error(message)
    await delay(10)
  }
}

// 固定首行显示回显。DSR 光标报告编码样本序号，只有 xterm 真正解析到该标记才会返回。
function loop(channel) {
  let active
  channel.on('data', (raw) => {
    if (!active) return
    const text = raw.toString()
    const state = active
    const time = performance.now()
    const match = /^P(\d+);$/.exec(text)
    const cursor = text[0] === '\x1b' && /^\[(\d+);(\d+)R$/.exec(text.slice(1))
    if (match) {
      const index = Number(match[1])
      if (index !== state.echoes++ || !state.samples[index])
        return (state.error = '非预期的键盘输入')
      state.samples[index].echo = time
      const y = 1 + Math.floor(index / 32),
        x = 1 + (index % 32)
      state.write('\x1b7\x1b[1;1H\x1b[2K' + text + '\x1b[' + y + ';' + x + 'H\x1b[6n\x1b8')
    } else if (cursor) {
      const index = (Number(cursor[1]) - 1) * 32 + Number(cursor[2]) - 1
      if (index !== state.replies++ || !state.samples[index])
        return (state.error = '非预期的终端光标回复')
      state.samples[index].reply = time
    } else state.error = '收到测试协议外的输入'
  })
  return async (page, scenario, samples, interval, mib) => {
    const digest = createHash('sha256')
    const events = []
    let total = 0
    function write(data) {
      total += Buffer.byteLength(data)
      digest.update(data)
      return channel.write(data)
    }
    const state = { samples: events, echoes: 0, replies: 0, write, error: null }
    active = state
    const deadline = AbortSignal.timeout(35000)
    try {
      write('\x1b[2;28r\x1b[2;1HREADY;\r\n')
      const start = performance.now()
      async function logs() {
        for (let index = 0; index < mib * 64; index++) {
          deadline.throwIfAborted()
          if (!write(block(index))) await once(channel, 'drain', { signal: deadline })
          if (scenario === 'mixed') {
            const ms = start + ((index + 1) * 1000) / (64 * 5) - performance.now()
            if (ms > 0) await delay(ms)
          }
        }
      }
      async function keyboard() {
        for (let index = 0; index < samples; index++) {
          deadline.throwIfAborted()
          if (state.error) throw Error(state.error)
          const due = start + 40 + index * interval
          const ms = due - performance.now()
          if (ms > 0) await delay(ms)
          events.push({ due, start: performance.now() })
          await page.keyboard.insertText('P' + index + ';')
        }
      }
      await Promise.all([logs(), keyboard()])
      await wait(() => state.error || state.replies === samples, 10000, '回显或 DSR 应答未全部到达')
      if (state.error) throw Error(state.error)
      assert.equal(state.echoes, samples)
      write('FINISH;\r\n')
      return { sha256: digest.digest('hex'), total, events }
    } finally {
      active = undefined
    }
  }
}

async function measure({ page, app }, drive, scenario, model) {
  const [name, samples, interval, mib] = scenario
  const modelStart = model.chunks
  await page.locator('.terminal-view-active .xterm-helper-textarea').focus()
  await page.evaluate(startRendererMeter)
  await app.evaluate(startMainMeter)
  const driver = await drive(page, name, samples, interval, mib)
  const main = await app.evaluate(finishMainMeter)
  const renderer = await page.evaluate(finishRendererMeter)
  assert.deepEqual(main.faults, [])
  assert.equal(main.ended, true)
  assert.equal(main.received, 1)
  assert.equal(main.byteCount, driver.total)
  assert.equal(main.sha256, driver.sha256)
  assert.equal(main.acknowledged, samples)
  assert.equal(main.probes.length, samples)
  assert.equal(main.blocks, mib * 64)
  assert.equal(main.outstanding, 0)
  assert.ok(main.maxAckBytes <= 1048576)
  assert.ok(main.maxFrameBytes <= 131072)
  assert.equal(renderer.hidden, false, '页面不可见，本轮不能作为前台结果')
  assert.ok(renderer.samples.length > 0, '采样窗口无绘制调度')
  const result = {
    scenario: name,
    samples,
    interval,
    logMiB: mib,
    digestMatched: true,
    streamChunks: model.chunks - modelStart,
    ...summarize(main, renderer, driver.events)
  }
  if (model.streaming) assert.ok(result.streamChunks > 0, '任务期间流式模型没有输出')
  console.log(
    name,
    JSON.stringify({
      ms: main.elapsedMs,
      received: main.byteCount,
      responded: main.acknowledged,
      p95: result.inputIpcToAckMs?.p95,
      mibps: result.logMiBps,
      peakMiB: result.peakWorkingSetMiB
    })
  )
  return result
}

async function run(desktop, mode, iteration) {
  const { page, app } = desktop
  const model = { streaming: mode === 'stream', chunks: 0, end: false }
  const gateway = await startModel(async function* (_body, _index, signal) {
    while (!model.end && !signal.aborted && model.chunks < 1200) {
      model.chunks++
      yield '回环数据处理 ' + model.chunks + '。\n'
      await delay(40)
    }
  })
  let drive
  const server = await startSsh((channel) => {
    for (const client of server.clients) client.setNoDelay(true)
    drive = loop(channel)
  })
  try {
    const desktopInfo = await app.evaluate(({ BrowserWindow, powerMonitor, app }, diagnostic) => {
      const win = BrowserWindow.getAllWindows()[0]
      const blocked = powerMonitor.getSystemIdleState(30) === 'locked'
      win.setAlwaysOnTop(true)
      win.setSize(1340, 730)
      win.center()
      win.show()
      win.focus()
      if (diagnostic) win.webContents.setBackgroundThrottling(false)
      return {
        version: app.getVersion(),
        packaged: app.isPackaged,
        electron: process.versions.electron,
        platform: process.platform,
        arch: process.arch,
        locked: blocked,
        backgroundThrottling: win.webContents.getBackgroundThrottling()
      }
    }, unthrottled)
    const header = page.locator('.header-actions button').first()
    for (
      let i = 0;
      i < 4 && (await page.locator('html').getAttribute('data-theme')) !== 'dark';
      i++
    )
      await header.click()
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark')
    await createSession(desktop, server, '性能回环')
    await login(desktop, server)
    await wait(() => drive, 5000, '测试终端未连接')
    const panel = page.locator('.ai-panel')
    if (mode !== 'disabled') {
      await page.evaluate(
        async ({ baseUrl, model }) => {
          const { revision } = await window.api.ai.getConfig()
          await window.api.ai.saveConfig({
            revision,
            baseUrl,
            model,
            protocol: 'openai-completions',
            auth: 'none',
            enabled: true,
            mode: 'confirm',
            reasoning: 'default',
            allowInsecureHttp: false
          })
        },
        { baseUrl: gateway.baseUrl, model: gateway.model }
      )
      await page
        .locator('.session-tools')
        .getByRole('button', { name: 'AI 助手', exact: true })
        .click()
      await panel.waitFor()
    } else {
      assert.equal(
        await page.evaluate(async () => (await window.api.ai.getConfig()).enabled),
        false
      )
      assert.equal(await panel.isVisible(), false)
    }
    // 调整外窗使三组的实际终端网格一致，避免把列数减少误当成性能提升。
    await delay(250)
    const dimensions = () =>
      page.evaluate(() => {
        const view = document.querySelector('.terminal-view-active .terminal-container')
        const screen = view.querySelector('.xterm-screen')
        return {
          width: view.clientWidth,
          height: view.clientHeight,
          screenWidth: screen.clientWidth,
          screenHeight: screen.clientHeight,
          gpu: document.querySelector('.gpu-status')?.dataset.state,
          hidden: document.hidden,
          dpr: devicePixelRatio
        }
      })
    const before = await dimensions()
    await app.evaluate(({ BrowserWindow }, delta) => {
      const win = BrowserWindow.getAllWindows()[0]
      const [width, height] = win.getSize()
      win.setSize(width + delta, height)
      win.center()
      win.focus()
    }, 920 - before.width)
    await delay(1200)
    const grid = await dimensions()
    assert.equal(grid.width, 920, '终端宽度不一致')
    assert.equal(grid.hidden, false, '窗口被遮挡或系统锁屏，请恢复显示后重新测量')
    assert.ok(grid.screenHeight >= 450 && grid.screenWidth >= 700)
    if (model.streaming) {
      await panel.getByRole('textbox', { name: '发给 AI 助手' }).fill('运行本地数据流测试')
      await panel.getByRole('button', { name: '发送', exact: true }).click()
      await panel
        .locator('.ai-message-assistant')
        .filter({ hasText: '回环数据处理' })
        .first()
        .waitFor()
      await wait(() => model.chunks >= 6, 3000, '模拟模型流未正常输出')
    }
    await page.mouse.move(160, 18)
    console.log('mode', mode, iteration, JSON.stringify({ ...desktopInfo, ...grid }))
    const results = []
    for (const scenario of scenarios) {
      if (model.streaming && scenario[0] === 'mixed' && values.output)
        await page.screenshot({
          path: join(values.output, 'stream-' + iteration + '.png'),
          animations: 'disabled'
        })
      const result = await measure(desktop, drive, scenario, model)
      results.push(result)
      if (model.streaming)
        assert.ok(await panel.locator('.ai-message-assistant').last().isVisible())
      await delay(250)
    }
    model.end = true
    if (model.streaming) await waitForState(page, (s) => !s.run)
    assert.equal(gateway.requests.length, model.streaming ? 1 : 0)
    assert.equal(gateway.lists, 0)
    assert.deepEqual(server.counts, { auth: 1, pty: 1, shell: 1 })
    const record = {
      mode,
      iteration,
      desktopInfo,
      grid,
      unthrottled,
      smoke: !!values.smoke,
      results,
      streamChunks: model.chunks
    }
    if (values.output)
      writeFileSync(
        join(values.output, mode + '-' + iteration + '.json'),
        JSON.stringify(record, null, 2) + '\n'
      )
    else console.log(JSON.stringify(record))
    return record
  } finally {
    model.end = true
    await server.close()
    await gateway.close()
    await page
      .locator('.status-disconnected')
      .waitFor({ timeout: 4000 })
      .catch(() => {})
  }
}

const records = []
for (let iteration = 1; iteration <= rounds; iteration++) {
  const ordered =
    values.mode === 'all'
      ? [...modes.slice((iteration - 1) % 3), ...modes.slice(0, (iteration - 1) % 3)]
      : [values.mode]
  for (const mode of ordered) {
    await withDesktop(values.executable, async (desktop) => {
      const child = desktop.app.process()
      const safety = setTimeout(() => child.kill('SIGKILL'), 110_000)
      try {
        const result = await run(desktop, mode, iteration)
        for (const key of ['width', 'height', 'screenWidth', 'screenHeight', 'dpr', 'gpu'])
          if (records.length) assert.equal(result.grid[key], records[0].grid[key], key)
        records.push(result)
      } finally {
        clearTimeout(safety)
      }
    })
  }
}
console.log('[performance] 全部场景通过', records.length * scenarios.length)
