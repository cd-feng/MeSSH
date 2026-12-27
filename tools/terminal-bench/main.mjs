/* eslint-disable @typescript-eslint/explicit-function-return-type */
/* global __BENCH_FRAMES__ */
import { app, BrowserWindow, ipcMain, session, powerMonitor } from 'electron'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { readFileSync, realpathSync, lstatSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { resolveKnownHostsPath } from '@app/main/services/known-hosts'
import { sshService } from '@app/main/services/ssh.service'
import { summary } from './stats.mjs'

const { config, home, port, password, hostLine, preload } = JSON.parse(
  readFileSync(join(__dirname, 'config.json'), 'utf8')
)
const profile = join(home, 'profile')
const hostFile = join(home, '.ssh', 'known_hosts')
const sessionId = 'terminal-bench'
let win
let finished = false

function isolate() {
  assert.equal(home, __dirname)
  assert.equal(homedir(), home)
  assert.equal(process.env.HOME, home)
  assert.equal(process.env.USERPROFILE, home)
  assert.equal(app.getPath('userData'), profile)
  assert.equal(app.getPath('sessionData'), profile)
  assert.equal(resolveKnownHostsPath(), hostFile)
  for (const path of [home, profile, hostFile]) assert.equal(realpathSync(path), path)
  assert.equal(lstatSync(hostFile).nlink, 1)
  assert.equal(readFileSync(hostFile, 'utf8'), hostLine)
  assert.ok(port > 0 && port <= 65535 && hostLine.startsWith(`[127.0.0.1]:${port} ssh-ed25519 `))
}

function finish(error, report) {
  if (finished) return
  finished = true
  sshService.disconnectAll()
  if (error) {
    if (app.isReady() && win && !win.isDestroyed())
      console.error('显示诊断', {
        visible: win.isVisible(),
        minimized: win.isMinimized(),
        focused: win.isFocused(),
        desktop: powerMonitor.getSystemIdleState(30)
      })
    console.error('测量中止：', error.message)
    app.exit(1)
  } else process.stdout.write('MESSH_BENCH:' + JSON.stringify(report) + '\n', () => app.exit(0))
}

function cpuMeter() {
  const initial = new Map()
  let complete = true
  const peakMiB = {}
  const totals = {}
  function poll(first = false) {
    const live = new Set()
    for (const item of app.getAppMetrics()) {
      const key = `${item.pid}:${item.creationTime}`
      const { type, memory, cpu } = item
      live.add(key)
      if (first) initial.set(key, cpu.cumulativeCPUUsage)
      const before = initial.get(key)
      if (!Number.isFinite(before) || !Number.isFinite(cpu.cumulativeCPUUsage)) complete = false
      else totals[key] = { type, seconds: cpu.cumulativeCPUUsage - before }
      peakMiB[type] = Math.max(peakMiB[type] ?? 0, Math.round(memory.workingSetSize / 1024))
    }
    for (const key of initial.keys()) if (!live.has(key)) complete = false
  }
  poll(true)
  const started = performance.now()
  const timer = setInterval(poll, 1000)
  return (bytes) => {
    clearInterval(timer)
    poll()
    const byType = {}
    let total = 0
    for (const { type, seconds } of Object.values(totals)) {
      const ms = Math.round(seconds * 1000)
      byType[type] = (byType[type] ?? 0) + ms
      total += ms
    }
    return {
      wallMs: Math.round(performance.now() - started),
      peakProcessMiB: peakMiB,
      cpuMs: complete ? byType : null,
      totalCpuMs: complete ? total : null,
      cpuMsPerMiB:
        complete && bytes >= 1048576 ? Number(((total * 1048576) / bytes).toFixed(2)) : null
    }
  }
}

async function run() {
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
  isolate()
  await app.whenReady()
  isolate()
  session.defaultSession.webRequest.onBeforeRequest((details, done) =>
    done({ cancel: !details.url.startsWith('file:') && !details.url.startsWith('data:') })
  )
  win = new BrowserWindow({
    width: 1180,
    height: 700,
    useContentSize: true,
    show: false,
    focusable: config.pin && process.platform === 'win32',
    alwaysOnTop: config.pin,
    title: 'MeSSH — 仅回环测试',
    webPreferences: {
      preload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: false
    }
  })
  win.setMenu(null)
  if (config.pin && process.platform === 'darwin')
    win.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true
    })
  // Windows 的非聚焦置顶窗口仍可能被 Chromium 视为 hidden，保留默认后台节流。
  if (config.pin && process.platform === 'win32') win.show()
  else win.showInactive()
  const wc = win.webContents
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
  wc.on('will-navigate', (event) => event.preventDefault())
  wc.on('render-process-gone', () => finish(new Error('渲染进程终止')))
  win.on('closed', () => finish(new Error('测试窗口被关闭')))
  const inputTime = [],
    queueTime = [],
    inputArrivals = [],
    sshWrites = [],
    echoArrivals = [],
    echoDispatch = []
  let received = 0,
    forwarded = 0,
    meter,
    inputs = 0
  let maxPendingBytes = 0,
    maxIpcBytes = 0,
    echoTail = ''
  const arrivals = []
  const forwardedData = createHash('sha256')
  // 用开始累计字节位置匹配 SSH 分片与发出的 IPC 批次，不修改业务调度逻辑。
  sshService.setMainWindow({
    isDestroyed: () => win.isDestroyed(),
    webContents: {
      send(channel, payload) {
        if (channel === `ssh:data:${sessionId}`) {
          const now = performance.now()
          forwardedData.update(__BENCH_FRAMES__ ? payload.data : payload)
          const size = __BENCH_FRAMES__ ? payload.bytes : Buffer.byteLength(payload)
          forwarded += size
          maxIpcBytes = Math.max(maxIpcBytes, size)
          while (arrivals.length && arrivals[0].offset < forwarded)
            queueTime.push(now - arrivals.shift().time)
          while (
            echoDispatch.length < echoArrivals.length &&
            echoArrivals[echoDispatch.length].end <= forwarded
          )
            echoDispatch.push(now)
        } else if (channel !== `ssh:closed:${sessionId}`) {
          finish(new Error(`意外 SSH 事件：${channel}`))
          return
        }
        wc.send(channel, payload)
      }
    }
  })
  const isBench = (event) => event.sender === wc && event.senderFrame === wc.mainFrame
  ipcMain.handle('bench:open', async (event) => {
    assert.ok(isBench(event))
    isolate()
    const connection = await sshService.connect({
      sessionId,
      host: '127.0.0.1',
      port,
      username: 'bench',
      authType: 'password',
      password,
      timeout: 5
    })
    if (!connection.success) throw new Error(connection.error)
    const result = await sshService.openShell(sessionId, 110, 28)
    if (!result.success) throw new Error(result.error)
    const stream = sshService.sessions.get(sessionId).shell
    // 实测 ssh2.write 入口，而非把 sendData 返回误作实际提交时刻。
    const write = stream.write.bind(stream)
    stream.write = (data, ...args) => {
      if (data !== 'START') {
        assert.ok(data === `P${sshWrites.length};`, 'SSH 测试输入与预定标记不符')
        sshWrites.push(performance.now())
      }
      return write(data, ...args)
    }
    stream.prependListener('data', (buffer) => {
      const time = performance.now()
      arrivals.push({ offset: received, time })
      // 测试标记全是 ASCII；latin1 只用于按字节索引，不参与业务 UTF-8 解码。
      if (echoArrivals.length < sshWrites.length) {
        const text = echoTail + buffer.toString('latin1')
        for (const match of text.matchAll(/P(\d+);/g)) {
          const end = received + match.index + match[0].length - echoTail.length
          if (end <= received) continue
          assert.equal(Number(match[1]), echoArrivals.length)
          echoArrivals.push({ time, end })
        }
        echoTail = text.slice(-6)
      } else echoTail = ''
      received += buffer.length
      maxPendingBytes = Math.max(maxPendingBytes, received - forwarded)
    })
    return config
  })
  ipcMain.on('ssh:sendData', (event, data) => {
    assert.ok(isBench(event))
    if (!meter) {
      assert.ok(data === 'START', '只允许合成测试输入')
      meter = cpuMeter()
    } else {
      assert.ok(inputs < config.samples)
      assert.ok(data === `P${inputs++};`, '只允许按序合成测试输入')
      inputArrivals.push(performance.now())
    }
    const before = performance.now()
    sshService.sendData(sessionId, data)
    if (data !== 'START') inputTime.push(performance.now() - before)
  })
  ipcMain.on('ssh:ackOutput', (event, ...args) => {
    assert.ok(isBench(event))
    sshService.ackOutput(sessionId, ...args)
  })
  ipcMain.once('bench:fail', (event, message) => {
    if (isBench(event)) finish(new Error(message))
  })
  ipcMain.once('bench:finish', (event, result) => {
    assert.ok(isBench(event))
    const measurements = meter(received)
    isolate()
    assert.equal(inputs, config.samples)
    assert.equal(sshWrites.length, inputs)
    assert.equal(echoDispatch.length, inputs)
    assert.equal(received, forwarded)
    assert.equal(received, result.bytes)
    assert.equal(arrivals.length, 0)
    const { webgl, webgl2, gpu_compositing: compositing } = app.getGPUFeatureStatus()
    finish(null, {
      electron: process.versions.electron,
      chromium: process.versions.chrome,
      platform: process.platform,
      arch: process.arch,
      config,
      isolated: true,
      hardwareEnabled: app.isHardwareAccelerationEnabled(),
      webgl,
      webgl2,
      compositing,
      ...result,
      ...measurements,
      sha256: forwardedData.digest('hex'),
      maxPendingBytes,
      maxIpcBytes,
      sshWriteMs: summary(inputTime),
      sshToIpcMs: summary(queueTime),
      inputToSshWriteMs: summary(sshWrites.map((time, i) => time - inputArrivals[i])),
      sshWriteToEchoMs: summary(echoArrivals.map(({ time }, i) => time - sshWrites[i])),
      echoToIpcMs: summary(echoDispatch.map((time, i) => time - echoArrivals[i].time))
    })
  })
  await win.loadFile(join(home, 'index.html'))
}

process.on('uncaughtException', finish)
process.on('unhandledRejection', finish)
run().catch(finish)
