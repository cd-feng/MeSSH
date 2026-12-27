/* eslint-disable @typescript-eslint/explicit-function-return-type -- 独立的 Darwin 物料及宿主验收。 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  accessSync,
  closeSync,
  constants,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync
} from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import asar from '@electron/asar'
import plist from 'plist'

const { values } = parseArgs({
  options: {
    app: { type: 'string' },
    arch: { type: 'string' },
    static: { type: 'boolean' }
  }
})
assert.ok(
  values.app && ['arm64', 'x64'].includes(values.arch),
  '用法 node tools/ai-smoke/macos.mjs --app /path/to/MeSSH.app --arch arm64|x64 [--static]'
)
if (!values.static) {
  assert.equal(
    process.platform,
    'darwin',
    '桌面验收只可在 macOS 上运行，交叉构建请显式使用 --static'
  )
  assert.equal(process.arch, values.arch, '应使用与待验证应用架构一致的 Node')
}

const root = fileURLToPath(new URL('../../', import.meta.url))
const source = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const contents = realpathSync(resolve(values.app, 'Contents'))
const main = join(contents, 'MacOS', 'MeSSH')
const resources = join(contents, 'Resources')
const frameworks = join(contents, 'Frameworks')
const appId = 'com.funenc.messh'
// 与项目原有 UUID 生成逻辑独立的预期值，保证重装后应用身份稳定。
const appUuid = '68484487ac9148b8909db7c1f2dfbfd4'
const sha256 = (data) => createHash('sha256').update(data).digest('hex')
const info = (directory) => plist.parse(readFileSync(join(directory, 'Info.plist'), 'utf8'))

function checkMachO(file, expectedType) {
  // 两种架构各自打包为薄 Mach-O。只读文件头和加载指令，不把整个框架载入内存。
  accessSync(file, constants.X_OK)
  const handle = openSync(file, 'r')
  try {
    const header = Buffer.alloc(32)
    assert.equal(readSync(handle, header), header.length, file)
    assert.equal(header.readUInt32LE(0), 0xfeedfacf, file)
    assert.equal(header.readUInt32LE(4), values.arch === 'arm64' ? 0x100000c : 0x1000007, file)
    assert.equal(header.readUInt32LE(12), expectedType, file)
    const length = header.readUInt32LE(20)
    assert.ok(length > 0 && length < 1024 * 1024, file)
    const commands = Buffer.alloc(length)
    assert.equal(readSync(handle, commands), length, file)
    let offset = 0
    let uuid
    let minimum
    for (let i = 0; i < header.readUInt32LE(16); i++) {
      const command = commands.readUInt32LE(offset)
      const size = commands.readUInt32LE(offset + 4)
      assert.ok(size >= 8 && offset + size <= length, file)
      if (command === 0x1b) {
        assert.equal(uuid, undefined, file)
        assert.ok(size >= 24, file)
        uuid = commands.toString('hex', offset + 8, offset + 24)
      }
      if (command === 0x32) {
        assert.equal(commands.readUInt32LE(offset + 8), 1, 'LC_BUILD_VERSION 必须为 macOS')
        minimum = commands.readUInt32LE(offset + 12)
      }
      offset += size
    }
    assert.equal(offset, length, file)
    assert.ok(uuid, file)
    assert.equal(minimum, 13 << 16, file)
    return uuid
  } finally {
    closeSync(handle)
  }
}

function checkLinks(dir) {
  let count = 0
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, item.name)
    if (item.isSymbolicLink()) {
      assert.ok(realpathSync(path).startsWith(contents + sep), '框架链接指向包外 ' + item.name)
      count++
    } else if (item.isDirectory()) count += checkLinks(path)
  }
  return count
}

function bundle() {
  const meta = info(contents)
  assert.equal(meta.CFBundleIdentifier, appId)
  assert.equal(meta.CFBundleExecutable, 'MeSSH')
  assert.equal(meta.CFBundleDisplayName, source.productName)
  assert.equal(meta.CFBundlePackageType, 'APPL')
  assert.equal(meta.CFBundleShortVersionString, source.version)
  assert.equal(meta.LSMinimumSystemVersion, '13.0.0')
  assert.match(meta.NSLocalNetworkUsageDescription, /MeSSH.*SSH/)
  assert.ok(meta.NSDownloadsFolderUsageDescription && meta.NSDocumentsFolderUsageDescription)
  assert.equal(readFileSync(join(resources, meta.CFBundleIconFile)).toString('ascii', 0, 4), 'icns')
  const policy = plist.parse(readFileSync(join(root, 'build', 'entitlements.mac.plist'), 'utf8'))
  assert.equal(policy['com.apple.security.network.client'], true)
  assert.equal(policy['com.apple.security.cs.allow-jit'], true)
  const uuid = checkMachO(main, 2)
  assert.equal(uuid, appUuid)
  const symlinks = checkLinks(frameworks)
  assert.ok(symlinks > 0, 'Electron Framework 需要保留符号链接')
  const framework = join(frameworks, 'Electron Framework.framework')
  assert.notEqual(checkMachO(join(framework, 'Electron Framework'), 6), uuid)
  assert.equal(info(join(framework, 'Resources')).CFBundleVersion, source.devDependencies.electron)
  for (const suffix of ['', ' (GPU)', ' (Plugin)', ' (Renderer)']) {
    const helper = 'MeSSH Helper' + suffix
    const dir = join(frameworks, helper + '.app', 'Contents')
    const config = info(dir)
    assert.ok(config.CFBundleIdentifier.startsWith(appId + '.helper'))
    assert.equal(config.CFBundleExecutable, helper)
    assert.notEqual(checkMachO(join(dir, 'MacOS', helper), 2), uuid)
  }
  console.log(
    '[darwin:static]',
    JSON.stringify({ arch: values.arch, version: source.version, uuid, symlinks, helpers: 4 })
  )
  return meta.ElectronAsarIntegrity['Resources/app.asar']
}

function verifyAsar(integrity) {
  const archive = join(resources, 'app.asar')
  const raw = asar.getRawHeader(archive)
  assert.equal(integrity.algorithm, 'SHA256')
  assert.equal(integrity.hash, sha256(raw.headerString))
  const items = asar.listPackage(archive).map((item) => item.slice(1))
  const roots = [...new Set(items.map((item) => item.split('/')[0]))].sort()
  assert.deepEqual(roots, ['node_modules', 'out', 'package.json', 'resources'])
  let checked = 0
  for (const item of items) {
    const data = asar.statFile(archive, item, false)
    if (data.size === undefined) continue
    assert.doesNotMatch(item, /\.(?:exe|dmg|zip|sqlite3|pem|p12|pfx|key)$/i)
    assert.equal(data.integrity?.algorithm, 'SHA256', item)
    assert.equal(sha256(asar.extractFile(archive, item)), data.integrity.hash, item)
    checked++
  }
  const text = (path) => asar.extractFile(archive, path).toString('utf8')
  const manifest = JSON.parse(text('package.json'))
  assert.equal(manifest.version, source.version)
  assert.equal(manifest.main, source.main)
  assert.equal(manifest.productName, source.productName)
  for (const path of [
    'out/main/index.js',
    'out/main/pi-adapter.js',
    'out/preload/index.js',
    'node_modules/ssh2/lib/client.js',
    'out/renderer/licenses/pi-MIT.txt'
  ]) {
    assert.ok(items.includes(path), path)
  }
  assert.ok(items.some((item) => item.startsWith('out/main/chunks/openai-completions-')))
  assert.match(text('out/main/bundled-licenses.md'), /@earendil-works\/pi-agent-core/)
  assert.match(text('out/main/bundled-licenses.md'), /@earendil-works\/pi-ai/)
  const html = text('out/renderer/index.html')
  const assets = [...html.matchAll(/(?:src|href)="\.\/(assets\/[^"]+)"/g)]
  assert.ok(assets.length >= 2)
  for (const [, asset] of assets) assert.ok(items.includes('out/renderer/' + asset), asset)
  assert.equal(items.filter((f) => /^out\/renderer\/assets\/.+\.ttf$/.test(f)).length, 5)
  assert.equal(
    items.filter((f) => /^out\/renderer\/licenses\/fonts\/.+OFL\.txt$/.test(f)).length,
    3
  )
  console.log(
    '[darwin:static]',
    JSON.stringify({
      files: checked,
      entries: items.length,
      bytes: statSync(archive).size,
      sha256: sha256(readFileSync(archive))
    })
  )
}

async function nativeSmoke() {
  const { withDesktop } = await import('./desktop.mjs')
  const { createSession, login, startSsh, assertTerminalContains } = await import('./ssh.mjs')
  await withDesktop(main, async (desktop) => {
    const { app, page } = desktop
    const actual = await app.evaluate(({ Menu, app }) => {
      const items = Menu.getApplicationMenu()?.items ?? []
      return {
        platform: process.platform,
        arch: process.arch,
        packaged: app.isPackaged,
        labels: items.map((item) => item.label),
        roles: items.flatMap(
          (item) => item.submenu?.items.map((child) => child.role?.toLowerCase()) ?? []
        )
      }
    })
    assert.equal(actual.platform, 'darwin')
    assert.equal(actual.arch, values.arch)
    assert.ok(actual.packaged)
    assert.deepEqual(actual.labels.slice(1), ['编辑', '显示', '窗口'])
    for (const role of ['quit', 'togglefullscreen', 'minimize'])
      assert.ok(actual.roles.includes(role))
    for (const role of [
      'reload',
      'forcereload',
      'close',
      'toggledevtools',
      'zoomin',
      'zoomout',
      'resetzoom'
    ])
      assert.ok(!actual.roles.includes(role))
    await page.locator('.traffic-light-spacer').waitFor()
    assert.equal(await page.locator('.window-controls').count(), 0)
    const peer = await startSsh((channel) => {
      channel.write('MAC-READY\r\n$ ')
      channel.on('data', (data) => {
        if (data.equals(Buffer.from([18]))) channel.write('CTRL-R-OK\r\n$ ')
      })
    })
    try {
      await createSession(desktop, peer, 'Mac 回环')
      await login(desktop, peer)
      await assertTerminalContains(page, 'MAC-READY')
      await page.keyboard.press('Control+r')
      await assertTerminalContains(page, 'CTRL-R-OK')
      await page.keyboard.press('Meta+Shift+f')
      await page.getByRole('search').waitFor()
      await page.getByRole('textbox', { name: '搜索终端内容' }).press('Escape')
      await page.waitForFunction(() =>
        document.activeElement?.classList.contains('xterm-helper-textarea')
      )
      await page.keyboard.press('Meta+w')
      await page.locator('.confirm-close-tab .ant-btn-default').click()
      await page.locator('.confirm-close-tab').waitFor({ state: 'detached' })
      assert.equal(peer.clients.size, 1)
      assert.equal(peer.counts.shell, 1)
    } finally {
      await peer.close()
    }
  })
  console.log('[darwin:host] 实机菜单、终端按键和关闭确认通过')
}

verifyAsar(bundle())
if (values.static) console.log('[darwin:static] 仅验证物料，未验证签名、启动或原生界面。')
else await nativeSmoke()
