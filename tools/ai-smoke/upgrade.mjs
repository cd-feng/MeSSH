/* eslint-disable @typescript-eslint/explicit-function-return-type -- 仅在本次创建的临时目录内模拟配置升级和还原。 */
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import {
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { withDesktopRestarts } from './desktop.mjs'
import { startModel } from './model.mjs'
import {
  assertTerminalContains,
  createSession,
  login,
  readOnlyDirectory,
  startSsh
} from './ssh.mjs'

const { values } = parseArgs({
  options: { executable: { type: 'string' }, previous: { type: 'string' } }
})

// --previous 只接受解包后的旧程序。不启动安装器，也不把同版本号的 AI 构建误作旧版。
async function previousProgram(path) {
  if (path === undefined) return
  assert.ok(path, '请提供 5.0.2 解包程序的路径')
  const program = realpathSync(path)
  assert.match(basename(program), /^messh(?:\.exe)?$/i, '请指定 MeSSH 程序，不要指定安装器')
  if (values.executable) assert.notEqual(program, realpathSync(values.executable), '新旧程序相同')
  const resources =
    process.platform === 'darwin'
      ? join(dirname(program), '..', 'Resources')
      : join(dirname(program), 'resources')
  const archive = join(resources, 'app.asar')
  const { default: asar } = await import('@electron/asar')
  const pkg = JSON.parse(asar.extractFile(archive, 'package.json'))
  assert.equal(pkg.name, 'messh')
  assert.equal(pkg.version, '5.0.2')
  const main = asar.extractFile(archive, join('out', 'main', 'index.js')).toString('utf8')
  assert.ok(
    /PRAGMA user_version\s*=\s*2/.test(main) && !main.includes('ai_config'),
    '需要创建 v2 数据库的旧版 MeSSH'
  )
  return program
}

const previous = await previousProgram(values.previous)
const expectedLogins = previous ? 3 : 2
const session = '旧版回环会话'
const added = '升级后新增会话'
const keyName = '旧版临时密钥'
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const getConfig = (page) => page.evaluate(() => window.api.ai.getConfig())
const button = (scope, name) => scope.getByRole('button', { name, exact: true })

function snapshots(profile) {
  return readdirSync(profile)
    .filter((name) => name.endsWith('.bak'))
    .map((name) => {
      assert.match(name, /^messh\.sqlite3-before-v3-from-v2-\d+-[\da-f-]{36}\.bak$/)
      return join(profile, name)
    })
    .sort()
}

function withDb(path, readOnly, inspect) {
  assert.equal(realpathSync(path), path)
  const db = new DatabaseSync(path, { readOnly })
  try {
    return inspect(db)
  } finally {
    db.close()
  }
}

// 没有旧程序时，仅在测试进程退出后构造 v2。表和索引与发布提交 8c03aef 核对。
function makeLegacy(path) {
  withDb(path, false, (db) => {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3)
    assert.equal(db.prepare('SELECT COUNT(*) n FROM ai_config').get().n, 0)
    db.exec('DROP TABLE ai_config; DROP TABLE ai_operations; PRAGMA user_version = 2; VACUUM;')
  })
}

function inspectStore(path, version, secrets, expectedLogin) {
  return withDb(path, true, (db) => {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, version)
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok')
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
    if (version === 2) {
      const sql = db
        .prepare('SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name')
        .all()
        .map((row) => row.sql.replace(/\s+/g, ' '))
        .join('\n')
      assert.equal(sha256(sql), '01331cb398099186bd2bc8db6f892ca47c1aa3842e5556ace79ed1ae096c3a74')
    } else {
      for (const name of ['ai_config', 'ai_operations'])
        assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name))
    }
    const bytes = readFileSync(path)
    for (const text of secrets) assert.ok(!bytes.includes(text), '数据库或快照出现合成凭据明文')
    // 直接核对所有旧表的内容（包括顺序、外键、密文和设置），断言失败时只打印摘要。
    return ['settings', 'connection_groups', 'connections', 'ssh_keys'].map((name) => {
      const rows = db.prepare('SELECT * FROM ' + name + ' ORDER BY id').all()
      // 旧版回退后成功登录会更新最近登录时间。仅调整内存中的期望值，快照仍保持只读。
      if (name === 'connections' && expectedLogin !== undefined) {
        const session = rows.find((row) => row.id === 'legacy')
        assert.ok(expectedLogin > session.last_connected_at, '旧版登录后未更新最近连接时间')
        session.last_connected_at = expectedLogin
      }
      return { name, rows: rows.length, digest: sha256(JSON.stringify(rows)) }
    })
  })
}

async function checkPreviousProgram({ app, page, userData }) {
  const actual = await app.evaluate(({ app }) => ({
    packaged: app.isPackaged,
    version: app.getVersion(),
    path: process.execPath
  }))
  assert.ok(actual.packaged)
  assert.equal(actual.version, '5.0.2')
  assert.equal(realpathSync(actual.path), previous)
  assert.ok(await page.evaluate(() => window.api.ai === undefined))
  withDb(join(userData, 'messh.sqlite3'), true, (db) => {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2)
  })
}

async function seed({ page, app, knownHosts }, peer, passphrase) {
  const secure = await app.evaluate(
    ({ safeStorage }) =>
      safeStorage.isEncryptionAvailable() &&
      (process.platform !== 'linux' ||
        !['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend()))
  )
  if (process.platform === 'win32') assert.ok(secure, 'Windows 必须能加密本次临时凭据')
  const { host, port, username, password } = peer
  const connection = {
    id: 'legacy',
    groupId: 'old',
    name: session,
    host,
    port,
    authType: 'password',
    username: secure ? username : '',
    ...(secure ? { password } : {}),
    createdAt: Date.now() - 60000,
    lastConnectedAt: Date.now() - 30000
  }
  await page.evaluate(
    async ({ connection, keyName, secure, passphrase }) => {
      const store = window.api.store
      await store.saveSettings({
        theme: 'sakura',
        fontSize: 17,
        scrollback: 6000,
        rememberWindowSize: false
      })
      await store.saveGroup({ id: 'old', name: '旧版分组', order: 1 })
      await store.saveConnection(connection)
      if (!secure) return
      const key = await store.generateKeyPair('ED25519', keyName)
      await store.saveConnection({
        ...connection,
        id: 'legacy-key',
        name: '旧版密钥会话',
        authType: 'key',
        password: undefined,
        keyId: key.id,
        passphrase,
        lastConnectedAt: undefined
      })
    },
    { connection, keyName, secure, passphrase }
  )
  // 已信任的主机也是本次启动的临时回环服务器。只写全新 HOME 中尚不存在的文件。
  mkdirSync(dirname(knownHosts), { recursive: true, mode: 0o700 })
  writeFileSync(knownHosts, peer.hostLine + '\n', { flag: 'wx', mode: 0o600 })
  console.log(
    '[upgrade]',
    secure ? '已保存系统加密的合成 SSH 密码、口令和私钥' : '无系统密钥库，验证手动登录和无密钥模型'
  )
  return secure
}

async function checkLegacy({ page, knownHosts }, peer, secure) {
  await page.locator('html[data-theme=sakura]').waitFor()
  await page.locator('.recent-card').filter({ hasText: session }).waitFor()
  const { connections, groups, keys, settings } = await page.evaluate(async () => ({
    connections: await window.api.store.getConnections(),
    groups: await window.api.store.getGroups(),
    keys: await window.api.store.getKeys(),
    settings: await window.api.store.getSettings()
  }))
  assert.deepEqual(
    groups.map((item) => item.name),
    ['默认分组', '旧版分组']
  )
  assert.deepEqual(
    keys.map((item) => item.name),
    secure ? [keyName] : []
  )
  assert.equal(connections.length, secure ? 2 : 1)
  assert.equal(connections[0].name, session)
  assert.equal(connections[0].groupId, 'old')
  if (secure) assert.equal(connections[1].keyId, keys[0].id)
  assert.ok(connections.every((item) => !('password' in item || 'passphrase' in item)))
  assert.equal(settings.fontSize, 17)
  assert.equal(settings.scrollback, 6000)
  assert.equal(settings.rememberWindowSize, false)
  assert.equal(readFileSync(knownHosts, 'utf8'), peer.hostLine + '\n')
}

async function disabled(page) {
  assert.equal((await getConfig(page)).enabled, false)
  await assert.rejects(
    page.evaluate(() => window.api.ai.start({ text: '验证停用状态' })),
    /请在设置中启用 AI 助手/
  )
  const state = await page.evaluate(() => window.api.ai.getState())
  assert.equal(state.run, undefined)
  assert.deepEqual(state.conversations, [])
}

async function manual(desktop, peer, secure, count) {
  const { page } = desktop
  await page.locator('.recent-card').filter({ hasText: session }).click()
  if (!secure) await login(desktop, peer, { trust: false })
  await page.locator('.status-connected').waitFor()
  await assertTerminalContains(page, 'UPGRADE-READY')
  await page.keyboard.type('ping')
  await page.keyboard.press('Enter')
  await assertTerminalContains(page, 'UPGRADE-PONG-' + count)
  assert.deepEqual(peer.counts, { auth: count, pty: count, shell: count })
  await button(page, '打开文件管理').click()
  const files = page.locator('.sftp-dock')
  await files.locator('.file-name').filter({ hasText: 'demo' }).click()
  await files.locator('.file-name').filter({ hasText: 'preview.log' }).waitFor()
}

async function disableWhileStreaming(page, cancelled) {
  await button(page.locator('.session-tools'), 'AI 助手').click()
  const panel = page.locator('.ai-panel')
  await panel.getByRole('textbox', { name: '发给 AI 助手' }).fill('检查升级后的助手')
  await button(panel, '发送').click()
  await panel.locator('.ai-message-assistant').filter({ hasText: '流式请求正在进行' }).waitFor()
  assert.ok(await page.evaluate(async () => (await window.api.ai.getState()).run?.id))
  await button(panel, 'AI 设置').click()
  const modal = page.locator('.settings-modal')
  const enabled = modal.locator('#settings-ai-enabled')
  assert.equal(await enabled.getAttribute('aria-checked'), 'true')
  await enabled.click()
  await modal.locator('.settings-modal-footer-actions .ant-btn-primary').click()
  await modal.waitFor({ state: 'hidden' })
  assert.equal(
    await Promise.race([cancelled, delay(5000, false, { ref: false })]),
    true,
    '停用助手未中止正在进行的模型请求'
  )
  await disabled(page)
}

async function upgrade({ root, userData, launch }, peer) {
  const db = join(userData, 'messh.sqlite3')
  const passphrase = randomBytes(16).toString('hex')
  let secure
  await launch(async (desktop) => {
    if (previous) await checkPreviousProgram(desktop)
    secure = await seed(desktop, peer, passphrase)
  }, previous)
  const apiKey = secure ? 'fixture-' + randomBytes(16).toString('hex') : undefined
  const secrets = [peer.password, passphrase, '-----BEGIN OPENSSH PRIVATE KEY-----']
  if (apiKey) secrets.push(apiKey)
  if (!previous) makeLegacy(db)
  const original = inspectStore(db, 2, secrets)
  console.log(
    '[upgrade]',
    previous ? '已由真实 5.0.2 创建 v2 数据库' : '已构造与 5.0.2 结构相同的 v2 测试库'
  )
  assert.deepEqual(snapshots(userData), [])
  if (secure) {
    withDb(db, true, (db) => {
      for (const [table, field] of [
        ['connections', 'password'],
        ['connections', 'passphrase'],
        ['ssh_keys', 'private_key']
      ]) {
        const sql = 'SELECT COUNT(*) n FROM ' + table + ' WHERE typeof(' + field + ")='blob'"
        assert.equal(db.prepare(sql).get().n, 1, field)
      }
    })
  }

  const cancelled = Promise.withResolvers()
  const gateway = await startModel(
    async function* (body, index, signal) {
      assert.equal(index, 0, '发生了计划外的模型调用')
      const raw = JSON.stringify(body)
      for (const text of secrets) assert.ok(!raw.includes(text))
      const aborted = once(signal, 'abort')
      yield '流式请求正在进行'
      await aborted
      cancelled.resolve(true)
    },
    { apiKey }
  )
  try {
    let defaults
    let enabled
    await launch(async (desktop) => {
      const { page } = desktop
      await checkLegacy(desktop, peer, secure)
      await disabled(page)
      defaults = await getConfig(page)
      assert.equal(defaults.revision, 0)
      assert.equal(defaults.baseUrl, '')
      assert.equal(defaults.hasKey, false)
      assert.deepEqual(inspectStore(db, 3, secrets), original)
      enabled = await page.evaluate((input) => window.api.ai.saveConfig(input), {
        ...defaults,
        enabled: true,
        baseUrl: gateway.baseUrl,
        model: gateway.model,
        auth: secure ? 'key' : 'none',
        apiKey
      })
      assert.ok(enabled.enabled)
      assert.equal(enabled.hasKey, secure)
      assert.equal(enabled.revision, 1)
      assert.ok(!Object.hasOwn(enabled, 'apiKey'))
    })
    const backups = snapshots(userData)
    assert.equal(backups.length, 1)
    const [snapshot] = backups
    const digest = sha256(readFileSync(snapshot))
    assert.deepEqual(inspectStore(snapshot, 2, secrets), original)
    assert.deepEqual(inspectStore(db, 3, secrets), original)
    console.log('[upgrade] v2 → v3 旧数据、升级前快照和 AI 默认停用通过')

    const off = { ...enabled, enabled: false, revision: 2 }
    await launch(async (desktop) => {
      await checkLegacy(desktop, peer, secure)
      assert.deepEqual(await getConfig(desktop.page), enabled)
      assert.equal(gateway.requests.length + gateway.lists, 0, '未发指令即访问了模型服务')
      await disableWhileStreaming(desktop.page, cancelled.promise)
      assert.deepEqual(await getConfig(desktop.page), off)
    })
    assert.deepEqual(inspectStore(db, 3, secrets), original)
    console.log('[upgrade] 重启保留配置、停用中止流式请求并清空内存对话通过')

    await launch(async (desktop) => {
      const { page } = desktop
      await disabled(page)
      assert.deepEqual(await getConfig(page), off)
      await checkLegacy(desktop, peer, secure)
      await manual(desktop, peer, secure, 1)
      await createSession(desktop, peer, added, false)
      const names = await page.evaluate(async () =>
        (await window.api.store.getConnections()).map((item) => item.name)
      )
      assert.ok(names.includes(added))
    })
    assert.deepEqual(snapshots(userData), backups)
    assert.equal(sha256(readFileSync(snapshot)), digest)
    assert.notDeepEqual(inspectStore(db, 3, secrets), original)
    console.log('[upgrade] 重启后仍禁用 AI，手动登录、终端、SFTP 和新建会话通过')

    // 等所有写入进程退出后另存 v3，恢复快照副本，不以旧程序打开 v3，也不覆盖原快照。
    for (const suffix of ['-wal', '-shm', '-journal']) assert.ok(!existsSync(db + suffix))
    const saved = join(root, 'saved-v3.sqlite3')
    assert.ok(!existsSync(saved))
    renameSync(db, saved)
    copyFileSync(snapshot, db, constants.COPYFILE_EXCL)
    assert.equal(sha256(readFileSync(db)), digest)
    assert.deepEqual(inspectStore(db, 2, secrets), original)
    let restored = original
    if (previous) {
      await launch(async (desktop) => {
        await checkPreviousProgram(desktop)
        await checkLegacy(desktop, peer, secure)
        assert.deepEqual(inspectStore(db, 2, secrets), original)
        await manual(desktop, peer, secure, 2)
      }, previous)
      assert.deepEqual(snapshots(userData), backups)
      const loginAt = withDb(
        db,
        true,
        (db) =>
          db.prepare("SELECT last_connected_at FROM connections WHERE id='legacy'").get()
            .last_connected_at
      )
      restored = inspectStore(snapshot, 2, secrets, loginAt)
      assert.deepEqual(inspectStore(db, 2, secrets), restored)
      console.log('[upgrade] 真实 5.0.2 读取已还原的快照，登录、终端收发、SFTP 和最近连接时间通过')
    }
    await launch(async (desktop) => {
      await checkLegacy(desktop, peer, secure)
      assert.deepEqual(await getConfig(desktop.page), defaults)
      await disabled(desktop.page)
      assert.deepEqual(inspectStore(db, 3, secrets), restored)
      await manual(desktop, peer, secure, expectedLogins)
    })
    const after = snapshots(userData)
    assert.equal(after.length, 2)
    assert.ok(after.includes(snapshot))
    assert.equal(sha256(readFileSync(snapshot)), digest)
    for (const path of after)
      assert.deepEqual(inspectStore(path, 2, secrets), path === snapshot ? original : restored)
    assert.equal(gateway.requests.length, 1)
    assert.equal(gateway.lists, 0)
    console.log(
      '[upgrade] v2 快照恢复、再次升级和回环登录通过',
      previous ? '（真实旧版）' : '（模拟旧库）'
    )
  } finally {
    await gateway.close()
  }
}

const files = readOnlyDirectory()
let replies = 0
const peer = await startSsh((stream) => {
  let pending = ''
  stream.write('UPGRADE-READY\r\n$ ')
  stream.on('data', (chunk) => {
    pending += chunk.toString('utf8')
    if (pending === 'ping\r') stream.write('UPGRADE-PONG-' + ++replies + '\r\n$ ')
  })
}, files.serve)
try {
  await withDesktopRestarts(values.executable, (profile) => upgrade(profile, peer))
  assert.equal(replies, expectedLogins)
  assert.equal(files.state.opened, expectedLogins)
} finally {
  await peer.close()
}
