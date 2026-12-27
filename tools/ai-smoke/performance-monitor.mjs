/* eslint-disable @typescript-eslint/explicit-function-return-type -- 仅由 Playwright 加载到隔离实例。 */
import { summary } from '../terminal-bench/stats.mjs'

/** 观察正式应用的发送与累计 ACK。只用主进程自己的单调时钟计算差值，不把 ACK 当作屏幕点亮。 */
export function startMainMeter({ app, BrowserWindow, ipcMain }) {
  const windows = BrowserWindow.getAllWindows()
  if (windows.length !== 1) throw Error('性能验收只允许一个可见主窗口')
  const wc = windows[0].webContents
  const send = wc.send
  const clock = () => performance.now()
  const hash = process.getBuiltinModule('node:crypto').createHash('sha256')
  const bytes = process.getBuiltinModule('node:buffer').Buffer.byteLength
  const start = clock()
  const initial = new Map()
  const sample = { peakWorkingSetMiB: 0, peakByProcessMiB: {} }
  const memory = []
  let cpuMs = 0
  function poll() {
    const metrics = app.getAppMetrics()
    const point = {}
    let rss = 0,
      total = 0
    for (const m of metrics) {
      const id = m.pid + ':' + m.creationTime
      if (!memory.length) initial.set(id, m.cpu.cumulativeCPUUsage)
      total += m.cpu.cumulativeCPUUsage - initial.get(id)
      rss += m.memory.workingSetSize
      point[m.type] = (point[m.type] ?? 0) + m.memory.workingSetSize / 1024
    }
    for (const [type, mib] of Object.entries(point)) {
      sample.peakByProcessMiB[type] = Math.max(
        sample.peakByProcessMiB[type] ?? 0,
        Math.round(mib * 10) / 10
      )
    }
    const sum = Math.round(rss / 102.4) / 10
    sample.peakWorkingSetMiB = Math.max(sample.peakWorkingSetMiB, sum)
    memory.push({ ms: Math.round(clock() - start), mib: sum })
    cpuMs =
      Number.isFinite(total) && metrics.length === initial.size && cpuMs !== null
        ? Math.round(total * 1000)
        : null
  }
  poll()
  const timer = setInterval(poll, 500)
  const probes = []
  const ledger = new Map()
  const faults = []
  let maxAckBytes = 0,
    maxFrameBytes = 0,
    outstanding = 0,
    frames = 0,
    byteCount = 0
  let blocks = 0,
    received = 0,
    acknowledged = 0,
    echoes = 0,
    nextSeq,
    gen,
    sessionId,
    tail = '',
    lastAck
  let ended = false,
    finishedAt
  function check(ok, description) {
    if (!ok && faults.length < 10) faults.push(description)
  }
  function input(event, id, data, source) {
    if (event.sender !== wc) return
    check(id === sessionId, '输入目标不匹配')
    if (source === 'reply') {
      check(data[0] === '\x1b' && /^\[\d+;\d+R$/.test(data.slice(1)), '意外的终端自动回复')
      return
    }
    check(data === 'P' + probes.length + ';', '用户输入标记乱序')
    probes.push({ input: clock() })
  }
  function ack(event, id, generation, seq) {
    if (event.sender !== wc) return
    const time = clock()
    check(id === sessionId && generation === gen && ledger.has(seq), '累计确认与发送序号不符')
    for (const [n, size] of ledger) {
      if (n > seq) break
      outstanding -= size
      ledger.delete(n)
    }
    while (acknowledged < echoes && probes[acknowledged]?.seq <= seq)
      probes[acknowledged++].ack = time
    lastAck = seq
    if (ended && !ledger.size) finishedAt = time
  }
  ipcMain.prependListener('ssh:sendData', input)
  ipcMain.prependListener('ssh:ackOutput', ack)
  wc.send = function (channel, ...args) {
    if (channel.startsWith('ssh:data:')) {
      const time = clock()
      const frame = args[0]
      sessionId ??= channel.slice('ssh:data:'.length)
      gen ??= frame.generation
      nextSeq ??= frame.seq
      check(
        channel === 'ssh:data:' + sessionId && frame.generation === gen && frame.seq === nextSeq++,
        '会话、代次或帧序号变化'
      )
      check(frame.bytes === bytes(frame.data) && frame.bytes <= 131072, '单帧长度异常')
      frames++
      byteCount += frame.bytes
      outstanding += frame.bytes
      maxAckBytes = Math.max(maxAckBytes, outstanding)
      maxFrameBytes = Math.max(maxFrameBytes, frame.bytes)
      ledger.set(frame.seq, frame.bytes)
      hash.update(frame.data)
      const text = tail + frame.data
      for (const match of text.matchAll(/P(\d+);|batch=(\d{6})\r\n|FINISH;|READY;/g)) {
        if (match.index + match[0].length <= tail.length) continue
        if (match[1]) {
          const probe = probes[echoes]
          check(Number(match[1]) === echoes++ && !!probe, '回显顺序异常')
          if (probe) {
            probe.send = time
            probe.seq = frame.seq
          }
        } else if (match[2]) check(Number(match[2]) === blocks++, '日志顺序异常')
        else if (match[0] === 'READY;') received++
        else ended = true
      }
      tail = text.slice(-16)
    }
    return send.call(this, channel, ...args)
  }
  function stop() {
    clearInterval(timer)
    poll()
    wc.send = send
    ipcMain.removeListener('ssh:sendData', input)
    ipcMain.removeListener('ssh:ackOutput', ack)
    delete app[Symbol.for('messh.terminal.meter')]
    return {
      ...sample,
      cpuMs,
      memory,
      byteCount,
      frames,
      maxFrameBytes,
      maxAckBytes,
      blocks,
      outstanding,
      received,
      echoes,
      acknowledged,
      lastAck,
      ended,
      sha256: hash.digest('hex'),
      elapsedMs: Math.round((finishedAt ?? clock()) - start),
      probes,
      faults
    }
  }
  app[Symbol.for('messh.terminal.meter')] = { check: () => finishedAt != null, stop }
}

export async function finishMainMeter({ app }) {
  const meter = app[Symbol.for('messh.terminal.meter')]
  const until = performance.now() + 12000
  while (!meter.check() && performance.now() < until)
    await new Promise((resolve) => setTimeout(resolve, 10))
  return meter.stop()
}

/** 只统计渲染调度，不能据此判断某个字符已经显示。 */
export function startRendererMeter() {
  const samples = [],
    longTasks = []
  const started = performance.now()
  let previous = 0,
    raf,
    hidden = document.hidden
  const visibility = () => {
    if (document.hidden) hidden = true
  }
  const observer = new PerformanceObserver((entries) => {
    for (const item of entries.getEntries())
      if (item.startTime >= started) longTasks.push(item.duration)
  })
  observer.observe({ type: 'longtask' })
  const frame = (t) => {
    if (previous) samples.push(t - previous)
    previous = t
    raf = requestAnimationFrame(frame)
  }
  raf = requestAnimationFrame(frame)
  document.addEventListener('visibilitychange', visibility)
  window[Symbol.for('messh.renderer.meter')] = () => {
    cancelAnimationFrame(raf)
    document.removeEventListener('visibilitychange', visibility)
    for (const item of observer.takeRecords())
      if (item.startTime >= started) longTasks.push(item.duration)
    observer.disconnect()
    return { samples, longTasks, hidden }
  }
}

export function finishRendererMeter() {
  const key = Symbol.for('messh.renderer.meter')
  const report = window[key]()
  delete window[key]
  return report
}

export function summarize(main, renderer, driver) {
  const { memory, probes, ...result } = main
  return {
    ...result,
    firstWorkingSetMiB: memory[0].mib,
    lastWorkingSetMiB: memory.at(-1).mib,
    scheduledInputDelayMs: summary(driver.map((s) => s.start - s.due)),
    driverToLoopbackMs: summary(driver.map((s) => s.echo - s.start)),
    driverToCursorReplyMs: summary(driver.map((s) => s.reply - s.start)),
    inputIpcToEchoIpcMs: summary(probes.map((s) => s.send - s.input)),
    inputIpcToAckMs: summary(probes.map((s) => s.ack - s.input)),
    echoIpcToAckMs: summary(probes.map((s) => s.ack - s.send)),
    rafIntervalMs: summary(renderer.samples),
    longTasksMs: summary(renderer.longTasks),
    hidden: renderer.hidden,
    logMiBps: main.blocks ? Number((((main.blocks / 64) * 1000) / main.elapsedMs).toFixed(3)) : null
  }
}
