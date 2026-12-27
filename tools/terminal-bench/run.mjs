/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  lstatSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { listen } from './fixture.mjs'
import { summary } from './stats.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const { values } = parseArgs({
  options: {
    pin: { type: 'boolean' },
    opaque: { type: 'boolean' },
    ...Object.fromEntries(
      [
        'root',
        'palette-root',
        'protocol',
        'scenario',
        'samples',
        'interval',
        'seconds',
        'rate',
        'delay',
        'mib',
        'warmup',
        'theme',
        'renderer'
      ].map((name) => [name, { type: 'string' }])
    )
  }
})
const root = realpathSync(values.root ?? resolve(here, '../..'))
if (values['palette-root'] && !values.opaque) throw new Error('--palette-root 仅配合 --opaque 使用')
const paletteRoot = realpathSync(values['palette-root'] ?? root)
const fromRoot = createRequire(join(root, 'package.json'))
const local = (name) => fromRoot(join(root, 'node_modules', name))

function number(name, fallback, min, max) {
  const result = Number(values[name] ?? fallback)
  if (!Number.isSafeInteger(result) || result < min || result > max)
    throw new Error(`--${name} 需在 ${min} 至 ${max} 之间`)
  return result
}

function choice(name, choices) {
  const result = values[name] ?? choices[0]
  if (!choices.includes(result)) throw new Error(`--${name} 需是 ${choices.join(' / ')}`)
  return result
}

const scenario = choice('scenario', ['idle', 'mixed', 'burst'])
const seconds = number('seconds', 5, 1, 1800)
const rate = number('rate', 1, 1, 5)
const mib = number('mib', 5, 1, 100)
const config = {
  protocol: choice('protocol', ['frames', 'legacy']),
  opaque: values.opaque ?? false,
  alternatePalette: paletteRoot !== root,
  pin: values.pin ?? false,
  renderer: choice('renderer', ['webgl', 'dom']),
  theme: choice('theme', [
    'dark',
    'light',
    'cyberpunk',
    'sakura',
    'nord',
    'dracula',
    'gruvbox',
    'solarized-light',
    'rose-pine-dawn'
  ]),
  scenario,
  samples: scenario === 'burst' ? 0 : number('samples', 20, 1, 2000),
  interval: number('interval', 75, 16, 2000),
  delay: number('delay', 0, 0, 500),
  warmup: number('warmup', 1, 0, 60),
  rate,
  blocks: scenario === 'idle' ? 0 : 64 * (scenario === 'burst' ? mib : seconds * rate)
}
if (
  scenario === 'mixed' &&
  40 + (config.samples - 1) * config.interval + config.delay >= seconds * 1000
)
  throw new Error('输入时间超过混合输出时间，增加 --seconds 或减少样本数')
const timeout = 30000 + (config.warmup + seconds + mib) * 1000 + config.samples * config.interval
const binary = {
  darwin: 'Electron.app/Contents/MacOS/Electron',
  win32: 'electron.exe',
  linux: 'electron'
}[process.platform]
// 只复用已安装的运行时，避免调用 Electron 42+ 的自动下载入口。
const runtime = join(root, 'node_modules/electron')
const redirect = join(runtime, 'path.txt')
const executable = existsSync(redirect) ? readFileSync(redirect, 'utf8').trim() : binary
const exe = realpathSync(
  join(process.env.ELECTRON_OVERRIDE_DIST_PATH || join(runtime, 'dist'), executable)
)
const tempBase = realpathSync(tmpdir())
const home = mkdtempSync(join(tempBase, 'messh-loop-'))
const profile = join(home, 'profile')
const homeStat = lstatSync(home)
let fixture
let electron
let timer
try {
  mkdirSync(join(home, '.ssh'), { mode: 0o700 })
  mkdirSync(profile, { mode: 0o700 })
  const build = local('esbuild').build
  const common = {
    absWorkingDir: root,
    bundle: true,
    nodePaths: [join(root, 'node_modules')],
    alias: {
      '@app': join(root, 'src'),
      '@palette': join(paletteRoot, 'src/renderer/src'),
      '@xterm': join(root, 'node_modules/@xterm')
    },
    define: {
      __BENCH_FRAMES__: String(config.protocol === 'frames'),
      __BENCH_GLASS__: String(config.protocol === 'frames' && !config.opaque)
    },
    minify: true
  }
  // Windows 上 esbuild 子进程可能无法写入临时目录。由创建本轮目录的 Node 写入构建结果。
  async function bundle(options) {
    const { outputFiles } = await build({ ...options, write: false })
    for (const file of outputFiles) {
      if (dirname(file.path) !== home) throw new Error('基准资源超出临时目录')
      writeFileSync(file.path, file.contents, { flag: 'wx', mode: 0o600 })
    }
  }
  await bundle({
    ...common,
    entryPoints: [join(here, 'main.mjs')],
    outfile: join(home, 'main.cjs'),
    platform: 'node',
    format: 'cjs',
    external: ['electron'],
    plugins: [
      {
        name: 'ssh2-native',
        setup(builder) {
          builder.onResolve({ filter: /^ssh2$/ }, () => ({
            path: fromRoot.resolve('ssh2'),
            external: true
          }))
        }
      }
    ]
  })
  await bundle({
    ...common,
    entryPoints: [join(here, 'renderer.mjs')],
    outfile: join(home, 'terminal.js'),
    platform: 'browser',
    format: 'iife',
    loader: { '.ttf': 'file' }
  })
  fixture = await listen(local('ssh2'), config)
  writeFileSync(join(home, '.ssh', 'known_hosts'), fixture.hostLine, { flag: 'wx', mode: 0o600 })
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({
      config,
      home,
      port: fixture.port,
      password: fixture.password,
      hostLine: fixture.hostLine,
      preload: join(here, 'preload.cjs')
    }),
    { flag: 'wx', mode: 0o600 }
  )
  writeFileSync(
    join(home, 'index.html'),
    `<!doctype html><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none';script-src 'self';style-src 'self' 'unsafe-inline';font-src 'self';img-src 'self' data:"><link href="terminal.css" rel="stylesheet"><div id="root"><div class="app-layout"><div class="app-body"><div class="main-content"><div class="terminal-area"><div class="terminal-view terminal-view-active"><div class="terminal-container-wrapper"><div class="terminal-container"></div></div></div></div></div></div></div></div><script src="terminal.js"></script>`,
    { flag: 'wx' }
  )
  const env = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    TMPDIR: home,
    TEMP: home,
    TMP: home,
    XDG_CONFIG_HOME: home,
    XDG_CACHE_HOME: home,
    XDG_DATA_HOME: home
  }
  for (const key of [
    'PATH',
    'PATHEXT',
    'SystemDrive',
    'ComSpec',
    'LANG',
    'LC_ALL',
    'DISPLAY',
    'XAUTHORITY',
    'DBUS_SESSION_BUS_ADDRESS',
    'WAYLAND_DISPLAY',
    'XDG_RUNTIME_DIR',
    'SystemRoot',
    'WINDIR'
  ]) {
    if (process.env[key]) env[key] = process.env[key]
  }
  electron = spawn(
    exe,
    [
      `--user-data-dir=${profile}`,
      '--disable-background-networking',
      '--no-first-run',
      '--disable-sync',
      join(home, 'main.cjs')
    ],
    { cwd: home, env, stdio: ['ignore', 'pipe', 'inherit'] }
  )
  timer = setTimeout(() => electron.kill('SIGKILL'), timeout)
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => electron.kill(signal))
  }
  let output = ''
  electron.stdout.setEncoding('utf8').on('data', (data) => {
    output += data
  })
  const [code, signal] = await once(electron, 'close')
  const result = output.split('\n').find((line) => line.startsWith('MESSH_BENCH:'))
  if (code !== 0 || !result) throw new Error(`Electron 测试未完成，退出码 ${code ?? signal}`)
  const report = JSON.parse(result.slice('MESSH_BENCH:'.length))
  if (report.sha256 !== fixture.digest()) throw new Error('从回环夹具到 IPC 的字节内容或顺序不同')
  if (
    config.protocol === 'frames' &&
    (report.maxIpcBytes > 131072 || report.maxWriteBytes > 131072)
  )
    throw new Error('单批次超过 128 KiB')
  if (fixture.delays.length !== config.samples) throw new Error('夹具发送的回显数与采样数不符')
  console.log(
    JSON.stringify(
      { ...report, digestMatched: true, fixtureEchoDelayMs: summary(fixture.delays) },
      null,
      2
    )
  )
} finally {
  clearTimeout(timer)
  fixture?.close()
  cleanup()
}

function cleanup() {
  // 只允许清除本次创建且身份未改变的临时根，不跟随替换后的目录。
  const current = lstatSync(home)
  if (
    dirname(home) !== tempBase ||
    !/^messh-loop-[a-zA-Z0-9]{6}$/.test(basename(home)) ||
    current.dev !== homeStat.dev ||
    current.ino !== homeStat.ino ||
    realpathSync(home) !== home
  )
    throw new Error('拒绝清理未知目录')
  rmSync(home, { recursive: true, force: false, maxRetries: 3 })
}
