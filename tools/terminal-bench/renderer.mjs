/* eslint-disable @typescript-eslint/explicit-function-return-type */
/* global __BENCH_GLASS__, __BENCH_FRAMES__ */
import { Terminal } from '@xterm/xterm'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { WebglAddon } from '@xterm/addon-webgl'
import { createTerminalWriteQueue } from '@app/renderer/src/components/Terminal/terminal-write-queue'
import { createTerminalOptions } from '@app/renderer/src/components/Terminal/terminal-options'
import * as palettes from '@palette/styles/theme-palettes'
import { utf8ByteLength } from '@app/renderer/src/utils/utf8ByteLength'
import '@xterm/xterm/css/xterm.css'
import '@palette/styles/index.css'
import '@palette/styles/terminal-fonts.css'
import '@palette/components/Layout/MainContent.css'
import '@palette/components/Terminal/TerminalView.css'
import { summary } from './stats.mjs'

const bench = window.bench
const now = () => performance.now()
function fail(error) {
  bench.fail(error.message ?? String(error))
}
window.addEventListener('error', (event) => fail(event.error ?? event.message))
window.addEventListener('unhandledrejection', (event) => fail(event.reason))

// 只扫描记录边界，保留极短尾部，匹配跨分片标记。禁止用任意一帧替代目标行。
function scanner(callback) {
  let tail = ''
  return (data) => {
    const text = tail + data
    for (const match of text.matchAll(/P(\d+);|batch=(\d{6})\r\n|FINISH;|READY;/g)) {
      if (match.index + match[0].length > tail.length) callback(match)
    }
    tail = text.slice(-16)
  }
}

async function run() {
  const config = await bench.open()
  // 遮挡导致后台定时器和 rAF 节流，必须失败而不是把无绘制样本记作低延迟。
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () =>
        reject(
          new Error(
            `基准窗口未获得可见绘制帧（hidden=${document.hidden}），保持窗口可见或使用 --pin`
          )
        ),
      5000
    )
    let frames = 0
    function waitVisible() {
      frames = document.hidden ? 0 : frames + 1
      if (frames < 2) requestAnimationFrame(waitVisible)
      else {
        clearTimeout(timer)
        resolve()
      }
    }
    requestAnimationFrame(waitVisible)
  })
  document.documentElement.dataset.theme = config.theme
  const palette = palettes.THEME_PALETTES[config.theme]
  const theme = __BENCH_GLASS__ ? palettes.getTerminalTheme(config.theme) : palette.xterm
  const typography = palette.terminalTypography
  await Promise.all(
    [typography.fontWeight, typography.fontWeightBold].map((weight) =>
      document.fonts.load(`${weight} 14px ${typography.fontFamily}`)
    )
  )
  const options = createTerminalOptions({
    fontSize: 14,
    cursorBlink: true,
    scrollback: 10000,
    theme
  })
  if (config.opaque) options.allowTransparency = false
  const terminal = new Terminal({ cols: 110, rows: 28, ...options, ...typography })
  terminal.loadAddon(new Unicode11Addon())
  terminal.unicode.activeVersion = '11'
  terminal.open(document.querySelector('.terminal-container'))
  let backend = 'DOM'
  if (config.renderer === 'webgl') {
    const addon = new WebglAddon()
    terminal.loadAddon(addon)
    addon.onContextLoss(() => fail(new Error('WebGL 上下文丢失')))
    const gl = Array.from(document.querySelectorAll('.xterm-screen canvas'))
      .map((canvas) => canvas.getContext('webgl2'))
      .find(Boolean)
    if (!gl) throw new Error('WebGL2 未挂载，不允许静默退回 DOM')
    const debug = gl.getExtension('WEBGL_debug_renderer_info')
    backend = debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : 'unconfirmed'
  }
  terminal.attachCustomKeyEventHandler(() => false)
  window.addEventListener(
    'paste',
    (event) => {
      event.preventDefault()
      event.stopImmediatePropagation()
    },
    true
  )
  const samples = [],
    writeTime = [],
    frames = [],
    longTasks = []
  let bytes = 0,
    parsed = 0,
    expectedBytes = 0,
    ipc = 0,
    writes = 0,
    maxWriteBytes = 0,
    maxQueueBytes = 0
  let blocks = 0,
    receivedMarkers = 0,
    parsedMarkers = 0,
    rendered = 0,
    started = 0,
    previous = 0
  let finished = false,
    closed = false,
    submitted = false,
    ready = false
  function diagnostic(reason) {
    if (!submitted)
      fail(
        new Error(
          `${reason}：${JSON.stringify({ bytes, parsed, expectedBytes, blocks, receivedMarkers, parsedMarkers, rendered, ready, finished, closed, hidden: document.hidden })}`
        )
      )
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) diagnostic('基准窗口被遮挡或最小化；请保持可见或使用 --pin')
  })
  const longObserver = new PerformanceObserver((list) => {
    for (const entry of list.getEntries())
      if (started && entry.startTime >= started) longTasks.push(entry.duration)
  })
  longObserver.observe({ type: 'longtask' })
  function frame(t) {
    if (started && previous) frames.push(t - previous)
    if (started) previous = t
    if (!submitted) requestAnimationFrame(frame)
  }
  requestAnimationFrame(frame)

  function probe() {
    const id = samples.length
    const marker = `P${id};`
    expectedBytes += `\x1b7\x1b[1;1H\x1b[2K${marker}\x1b8`.length
    samples.push({ start: now() })
    inject(marker)
    if (samples.length < config.samples)
      setTimeout(probe, Math.max(0, started + 40 + samples.length * config.interval - now()))
  }

  let receivedAt, writingAt, parsedAt
  const receive = scanner(([, marker]) => {
    if (!marker) return
    if (Number(marker) !== receivedMarkers++ || !samples[marker]) throw new Error('回显序号不正确')
    samples[marker].receive = receivedAt
    samples[marker].enqueue = now()
  })
  const parse = scanner(([token, marker, batch]) => {
    if (marker) {
      if (Number(marker) !== parsedMarkers++) throw new Error('解析序号不正确')
      samples[marker].write = writingAt
      samples[marker].parse = parsedAt
    } else if (batch) {
      if (Number(batch) !== blocks++) throw new Error('日志块乱序或遗漏')
    } else if (token === 'FINISH;') finished = true
    else if (token === 'READY;') ready = true
  })

  function check() {
    if (submitted || !ready || !finished || bytes !== parsed || parsedMarkers !== config.samples)
      return
    if (config.scenario === 'burst' && !closed) return
    if (config.samples && !samples.at(-1)?.render) return
    if (blocks !== config.blocks || parsed !== expectedBytes || receivedMarkers !== config.samples)
      throw new Error('输出计数与预定负载不符')
    submitted = true
    const timings = (a, b) =>
      summary(samples.filter((s) => s[b] !== undefined).map((s) => s[b] - s[a]))
    bench.finish({
      backend,
      dpr: window.devicePixelRatio,
      transparency: terminal.options.allowTransparency,
      bytes,
      blocks,
      ipc,
      writes,
      maxWriteBytes,
      maxQueueBytes,
      closed,
      samples: samples.length,
      rendered,
      unobserved: config.samples - rendered,
      rxToQueueMs: timings('receive', 'enqueue'),
      queueToWriteMs: timings('enqueue', 'write'),
      writeToParsedMs: timings('write', 'parse'),
      parsedToRenderMs: timings('parse', 'render'),
      inputToDataMs: timings('start', 'data'),
      inputToRxMs: timings('start', 'receive'),
      rxToParsedMs: timings('receive', 'parse'),
      inputToParsedMs: timings('start', 'parse'),
      inputToRenderMs: timings('start', 'render'),
      writeMs: summary(writeTime),
      rafIntervalMs: summary(frames),
      longTasksMs: summary(longTasks),
      durationMs: Math.round(now() - started)
    })
  }

  terminal.onRender(({ start }) => {
    if (start !== 0 || !parsedMarkers) return
    const displayed = terminal.buffer.active
      .getLine(terminal.buffer.active.viewportY)
      ?.translateToString(true)
    const id = parsedMarkers - 1
    if (displayed !== `P${id};` || samples[id].render !== undefined) return
    samples[id].render = now()
    rendered++
    check()
  })
  let pendingInput
  function inject(value) {
    pendingInput = value
    terminal.input(value, true)
    pendingInput = undefined
  }
  terminal.onData((data) => {
    if (data !== pendingInput) throw new Error('仅允许合成测试输入')
    if (data !== 'START') samples.at(-1).data = now()
    bench.send(data)
  })
  const queue = createTerminalWriteQueue(
    (data, done) => {
      const length = utf8ByteLength(data)
      maxWriteBytes = Math.max(maxWriteBytes, length)
      writes++
      writingAt = now()
      terminal.write(data, () => {
        parsedAt = now()
        writeTime.push(parsedAt - writingAt)
        parsed += length
        parse(data)
        if (!__BENCH_FRAMES__) bench.ack(length)
        done()
        check()
      })
    },
    (_session, generation, seq) => bench.ack(generation, seq)
  )
  if (__BENCH_FRAMES__) queue.bindSession('terminal-bench')
  bench.onData((payload) => {
    receivedAt = now()
    const data = __BENCH_FRAMES__ ? payload.data : payload
    if (typeof data !== 'string') throw new Error('数据协议不匹配，请检查 --protocol')
    bytes += __BENCH_FRAMES__ ? payload.bytes : utf8ByteLength(data)
    ipc++
    maxQueueBytes = Math.max(maxQueueBytes, bytes - parsed)
    receive(data)
    if (__BENCH_FRAMES__) queue.writeFrame('terminal-bench', payload)
    else queue.write(data)
  })
  bench.onClose(() => {
    closed = true
    if (config.scenario !== 'burst' || bytes !== expectedBytes)
      throw new Error(`提前关闭：${bytes} / ${expectedBytes} bytes`)
    check()
  })
  await new Promise((resolve) => setTimeout(resolve, config.warmup * 1000))
  expectedBytes = '\x1b[2;28r\x1b[2;1HREADY;\r\nFINISH;\r\n'.length + config.blocks * 16384
  started = now()
  const planned = Math.max(
    config.samples * config.interval,
    config.scenario === 'mixed' ? (config.blocks * 1000) / (64 * config.rate) : 0
  )
  setTimeout(() => diagnostic('等待输出或匹配绘制超时'), planned + 10000)
  inject('START')
  if (config.samples) setTimeout(probe, 40)
}
run().catch(fail)
