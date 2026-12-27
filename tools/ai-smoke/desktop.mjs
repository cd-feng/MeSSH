/* eslint-disable @typescript-eslint/explicit-function-return-type -- Playwright 独立验证入口，直接由 Node 运行。 */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  statSync
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import electron from 'electron'
import { _electron as electronDriver } from 'playwright-core'

const project = fileURLToPath(new URL('../../', import.meta.url))
const prefix = 'messh-ai-smoke-'

function environment(root) {
  // 不继承用户的模型凭据、代理、调试配置、Vite URL 或 SSH agent。
  const allow =
    /^(PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|LANG|LC_ALL|DISPLAY|XAUTHORITY|WAYLAND_DISPLAY|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS)$/i
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => allow.test(key)))
  const subdir = (name) => {
    const dir = join(root, name)
    mkdirSync(dir, { mode: 0o700 })
    return dir
  }
  return {
    ...env,
    HOME: root,
    USERPROFILE: root,
    APPDATA: subdir('Roaming'),
    LOCALAPPDATA: subdir('Local'),
    XDG_CONFIG_HOME: subdir('config'),
    XDG_CACHE_HOME: subdir('cache'),
    XDG_DATA_HOME: subdir('data'),
    TMPDIR: root,
    TEMP: root,
    TMP: root
  }
}

function treeBytes(path) {
  const stat = lstatSync(path)
  if (stat.isSymbolicLink()) return 0
  if (!stat.isDirectory()) return stat.size
  return readdirSync(path).reduce((sum, file) => sum + treeBytes(join(path, file)), 0)
}

async function removeProfile(temp, root, failed) {
  if (dirname(root) !== temp || !basename(root).startsWith(prefix) || realpathSync(root) !== root) {
    throw new Error('临时目录校验失败，已跳过清理')
  }
  try {
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 })
  } catch (error) {
    if (!failed) throw error
    // 保留最早失败的步骤，避免 Windows 文件占用错误掩盖业务断言。
    console.warn('无法清理本次测试目录', root, error.code)
  }
}

export async function memory(app) {
  return app.evaluate(({ app }) => {
    const metrics = app.getAppMetrics()
    const sum = metrics.reduce((total, item) => total + item.memory.workingSetSize, 0)
    return { processCount: metrics.length, workingSetSumMiB: Math.round(sum / 102.4) / 10 }
  })
}

// 只替换当前测试进程一次原生退出选择。退出过程仍经过 before-quit、保存和断开清理。
async function quit(app) {
  const prompt = await app.evaluate(({ app, dialog }) => {
    const previous = dialog.showMessageBox
    let options
    dialog.showMessageBox = async (...args) => {
      dialog.showMessageBox = previous
      const { title, message, cancelId, defaultId } = args.at(-1)
      options = { title, message, cancelId, defaultId }
      return { response: 0 }
    }
    app.quit()
    return options
  })
  assert.deepEqual(prompt, {
    title: 'MeSSH',
    message: '确定退出 MeSSH 吗？',
    cancelId: 0,
    defaultId: 0
  })
  const exit = once(app.process(), 'exit', { signal: AbortSignal.timeout(10000) })
  await app.evaluate(({ app, dialog }) => {
    dialog.showMessageBox = async () => ({ response: 1 })
    setImmediate(() => app.quit())
  })
  const [code] = await exit
  assert.equal(code, 0)
}

/** 使用全新 HOME 和 Chromium profile，验证路径后才允许测试创建会话。 */
export async function withDesktop(executable, test) {
  return withDesktopRestarts(executable, ({ launch }) => launch(test))
}

function desktopTarget(executable) {
  const packaged = Boolean(executable)
  const executablePath = packaged ? resolve(executable) : electron
  assert.ok(
    existsSync(executablePath) && statSync(executablePath).isFile(),
    '找不到 Electron 或 MeSSH 程序'
  )
  if (!packaged) {
    for (const file of ['main/index.js', 'preload/index.js', 'renderer/index.html']) {
      assert.ok(existsSync(join(project, 'out', file)), '请先运行 npm run build')
    }
  }
  return { executablePath, packaged }
}

/** 复用本次创建的隔离目录。可切换测试程序，须等待上一次进程正常退出。 */
export async function withDesktopRestarts(executable, test) {
  const current = desktopTarget(executable)
  const temp = realpathSync(tmpdir())
  const root = mkdtempSync(join(temp, prefix))
  const userData = join(root, 'profile')
  const knownHosts = join(root, '.ssh', 'known_hosts')
  let failed = false
  try {
    const env = environment(root)
    mkdirSync(userData, { mode: 0o700 })
    const profile = { root, userData, knownHosts }
    let fresh = true
    let running = false
    const launch = async (inspect, alternate) => {
      assert.ok(!running, '不能并发启动同一份配置')
      const target = alternate === undefined ? current : desktopTarget(alternate)
      running = true
      await runDesktop({ ...target, env, ...profile }, fresh, inspect)
      running = false
      fresh = false
    }
    return await test({ ...profile, launch })
  } catch (error) {
    failed = true
    throw error
  } finally {
    await removeProfile(temp, root, failed)
  }
}

async function runDesktop(
  { executablePath, packaged, env, root, userData, knownHosts },
  fresh,
  test
) {
  const errors = []
  let app
  let child
  try {
    const started = performance.now()
    app = await electronDriver.launch({
      executablePath,
      cwd: project,
      env,
      args: [
        '--user-data-dir=' + userData,
        '--disable-background-networking',
        ...(packaged ? [] : ['.'])
      ],
      timeout: 20000
    })
    // Playwright 清理已退出程序的调度器后不能再调 app.process()。
    child = app.process()
    const paths = await app.evaluate(({ app }) => ({
      home: process.getBuiltinModule('node:os').homedir(),
      data: app.getPath('userData'),
      packaged: app.isPackaged,
      appPath: app.getAppPath(),
      version: app.getVersion(),
      electron: process.versions.electron
    }))
    assert.equal(realpathSync(paths.home), root, 'HOME 未隔离，停止测试')
    assert.equal(realpathSync(paths.data), userData, 'userData 未隔离，停止测试')
    assert.equal(paths.packaged, packaged)
    const context = app.context()
    context.setDefaultTimeout(10000)
    context.on('weberror', (event) => errors.push(event.error().message))
    context.on('page', (page) => page.on('crash', () => errors.push('渲染进程崩溃')))
    const page = await app.firstWindow({ timeout: 15000 })
    await page.locator(fresh ? '.home-welcome' : '.session-home').waitFor()
    assert.equal(new URL(page.url()).protocol, 'file:')
    if (fresh) {
      assert.equal(await page.locator('.recent-card').count(), 0)
      assert.ok(!existsSync(knownHosts))
    }
    assert.ok(existsSync(join(userData, 'messh.sqlite3')))
    const readyMs = Math.round(performance.now() - started)
    // 固定采样间隔便于每阶段对比，业务动作只等实际 UI 或协议事件。
    await delay(1000)
    const stats = {
      version: paths.version,
      electron: paths.electron,
      packaged,
      readyMs,
      ...(await memory(app))
    }
    if (packaged) {
      stats.asarBytes = statSync(paths.appPath).size
      stats.resourcesBytes = treeBytes(dirname(paths.appPath))
    } else {
      stats.outBytes = treeBytes(join(project, 'out'))
    }
    console.log('[desktop]', JSON.stringify(stats))
    await test({ app, page, root, userData, knownHosts })
    assert.deepEqual(errors, [], '桌面测试出现未捕获异常')
    await quit(app)
    console.log('[desktop] 取消退出、确认退出均通过')
  } finally {
    if (child?.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit', { signal: AbortSignal.timeout(5000) }).catch(() => {})
      await app
        .evaluate(({ app }) => {
          setImmediate(() => app.exit(1))
        })
        .catch(() => {})
      await exit
    }
  }
}
